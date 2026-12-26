import { mediaById } from '../core/store'
import { FLICKS_PER_SECOND, type Flicks, flicksToSeconds } from '../core/time'
import { activeFx } from '../core/fx'
import { audioGain, eventsByTrack, mixedTracks } from '../core/timeline'
import type { MediaItem, Project, TimelineEvent, Track } from '../core/types'
import { audioFxNeedWorklets, audioFxRunUp, audioFxStereo, buildAudioFxChain, prepareAudioFx } from './audioFx'
import { EventSound, SoundFiles } from './eventSound'
import { LoudnessMeter, type LoudnessResult, applyLoudness } from './loudness'
import { ExportCancelled } from './stall'

// The sound of a render, mixed block by block: a block is mixed, encoded and
// dropped, so memory does not grow with the length (one buffer for the whole
// mix ended at about 3 hours, the longest AudioBuffer Chromium makes).

export interface MixSettings {
  masterDb: number
  autoCrossfade: boolean
  /** Audio tracks to mix whatever their mute and solo (default: the ones that are heard). */
  tracks?: string[]
}

/** Sound handed over block by block, in order. */
export interface SoundBlocks {
  readonly sampleRate: number
  /** Frames of the whole sound. */
  readonly length: number
  /** The next block, or null after the last one. */
  next(): Promise<AudioBuffer | null>
  dispose(): Promise<void>
}

const BLOCK_SECONDS = 60
/** Noise reduction starts anew in every block (see `adaptive`): fewer, longer ones. */
const ADAPTIVE_BLOCK_SECONDS = 300
/** Blocks grow with the run-up of their effects, up to this. */
const MAX_BLOCK_SECONDS = 600

/**
 * Blocks and their run-up start on multiples of this many frames: the render
 * quantum (128) and the frames of the noise reduction models (480, 256), so
 * every effect cuts the sound up as in one long render.
 */
export const GRID = 3840

/** Volume points per second (fades, crossfades, event gain and envelope). */
const GAIN_POINTS = 200

const dbToGain = (db: number): number => (db <= -60 ? 0 : Math.pow(10, db / 20))

/**
 * The time of a frame, a hair before it. Events that meet then start and stop
 * on the same frame, and none starts a hair after a frame: Chromium plays such
 * a source with a few ms of stale sound after its end (a click at that cut).
 */
const frameTime = (frame: number, rate: number): number => Math.max(0, frame / rate - 1e-9)

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b))

/** Frames two blocks share where noise reduction goes on from one to the next. */
const CROSSFADE = GRID

/** A copy of frames [from, to). */
function cut(buffer: AudioBuffer, from: number, to: number): AudioBuffer {
  const out = new AudioBuffer({ length: to - from, numberOfChannels: buffer.numberOfChannels, sampleRate: buffer.sampleRate })
  for (let c = 0; c < buffer.numberOfChannels; c++) out.copyToChannel(buffer.getChannelData(c).subarray(from, to), c)
  return out
}

/** Fades from `tail` into the start of `block`: two takes of the same sound. */
function fadeInto(block: AudioBuffer, tail: AudioBuffer): void {
  const n = Math.min(tail.length, block.length)
  for (let c = 0; c < block.numberOfChannels; c++) {
    const data = block.getChannelData(c)
    const before = tail.getChannelData(c)
    for (let i = 0; i < n; i++) data[i] += (before[i] - data[i]) * (1 - (i + 0.5) / n)
  }
}

/** Frames of the block that starts at `from`, whose effects need `runUp` frames before it. */
export function blockLength(from: number, total: number, rate: number, runUp: number, adaptive: boolean): number {
  const seconds = Math.min(MAX_BLOCK_SECONDS, Math.max(adaptive ? ADAPTIVE_BLOCK_SECONDS : BLOCK_SECONDS, (4 * runUp) / rate))
  return Math.min(total - from, Math.ceil((seconds * rate) / GRID) * GRID)
}

/** An event in the mix; frames count from the start of the render. */
interface MixedEvent {
  ev: TimelineEvent
  media: MediaItem
  /** The part of the event inside the render. */
  from: Flicks
  to: Flicks
  start: number
  end: number
  /** Frames its effects must hear before a point (0 without effects). */
  runUp: number
  effects: boolean
  /** Noise reduction: it learns the noise as it goes, so no run-up brings it exactly to where the last block left it. */
  adaptive: boolean
}

interface MixedTrack {
  track: Track
  /** Every event of the track, for crossfades. */
  all: TimelineEvent[]
  events: MixedEvent[]
  /** Channels of its bus. Fixed: panning a mono bus is 3 dB quieter than a stereo one, and it must not change between blocks. */
  channels: number
}

/** Mixes every audible audio event in [range.start, range.end) offline, with the same gains as the preview. */
export class Mixer implements SoundBlocks {
  readonly sampleRate: number
  readonly length: number
  private readonly tracks: MixedTrack[]
  private readonly files = new SoundFiles()
  /** Sound of the events a block has started and not finished. */
  private readonly open = new Map<MixedEvent, EventSound | null>()
  private at = 0
  /** The last block a little past its end, to fade into the next one. */
  private tail: AudioBuffer | null = null

  constructor(
    project: Project,
    private readonly settings: MixSettings,
    private readonly range: { start: Flicks; end: Flicks },
    private readonly isCancelled: () => boolean,
    /** Block length in seconds, instead of the usual ones (tests). */
    private readonly blockSeconds?: number
  ) {
    const rate = project.settings.sampleRate
    this.sampleRate = rate
    this.length = Math.max(1, Math.ceil(flicksToSeconds(range.end - range.start) * rate))
    const byTrack = eventsByTrack(project)
    this.tracks = mixedTracks(project, settings.tracks).map((track) => {
      const all = byTrack.get(track.id) ?? []
      const events: MixedEvent[] = []
      for (const ev of all) {
        // Only the part of the event inside the rendered range.
        const from = Math.max(ev.start, range.start)
        const to = Math.min(ev.start + ev.length, range.end)
        const media = mediaById(ev.mediaId)
        if (to <= from || !media?.hasAudio) continue
        const start = Math.round(flicksToSeconds(from - range.start) * rate)
        const end = Math.min(this.length, Math.round(flicksToSeconds(to - range.start) * rate))
        // Shorter than a frame: nothing to play.
        if (end <= start) continue
        const fx = activeFx(ev.fx, 'audio')
        events.push({
          ev,
          media,
          from,
          to,
          start,
          end,
          runUp: fx.length > 0 ? Math.ceil(audioFxRunUp(fx) * rate) : 0,
          effects: fx.length > 0,
          adaptive: fx.some((f) => f.type === 'noiseReduction')
        })
      }
      return { track, all, events, channels: events.some((e) => e.media.channels !== 1 || audioFxStereo(e.ev.fx)) ? 2 : 1 }
    })
  }

  async next(): Promise<AudioBuffer | null> {
    if (this.at >= this.length) return null
    const from = this.at
    const running = this.tracks.flatMap((t) => t.events.filter((e) => e.start < from && e.end > from))
    const runUp = Math.max(0, ...running.map((e) => Math.min(e.runUp, from - e.start)))
    const soon = from + BLOCK_SECONDS * this.sampleRate
    const adaptive = this.tracks.some((t) => t.events.some((e) => e.adaptive && e.start < soon && e.end > from))
    const length = this.blockSeconds
      ? Math.min(this.length - from, Math.ceil((this.blockSeconds * this.sampleRate) / GRID) * GRID)
      : blockLength(from, this.length, this.sampleRate, runUp, adaptive)
    const to = from + length
    const crossfade = this.tracks.some((t) => t.events.some((e) => e.adaptive && e.start < to && e.end > to))
    const mixed = await this.mix(from, to, crossfade ? Math.min(CROSSFADE, this.length - to) : 0, running)
    if (this.tail) fadeInto(mixed, this.tail)
    this.at = to
    this.tail = crossfade ? cut(mixed, length, mixed.length) : null
    return crossfade ? cut(mixed, 0, length) : mixed
  }

  async dispose(): Promise<void> {
    this.at = this.length
    for (const sound of this.open.values()) await sound?.close().catch(() => undefined)
    this.open.clear()
    await this.files.dispose()
  }

  /** Mixes frames [from, until) and `more` after them; `running` events began before them. */
  private async mix(from: number, until: number, more: number, running: MixedEvent[]): Promise<AudioBuffer> {
    const rate = this.sampleRate
    const to = until + more
    const sounds = new Map<MixedEvent, EventSound>()
    /** Where each event starts to play for this block: earlier than the block for its effects. */
    const starts = new Map<MixedEvent, number>()
    for (const event of this.tracks.flatMap((t) => t.events)) {
      if (event.start >= to || event.end <= from) continue
      const sound = await this.sound(event)
      if (!sound) continue
      // Resampling goes on where the last block left it: from a frame that is a whole frame of the file too.
      const step = rate / gcd(rate, sound.sampleRate)
      const wanted = event.start < from ? Math.max(0, from - event.runUp - event.start) : 0
      sounds.set(event, sound)
      starts.set(event, event.start + Math.floor(wanted / step) * step)
    }
    const first = Math.min(from, ...running.map((e) => starts.get(e) ?? from))
    /** Frame of the render at the context's time 0. */
    const zero = Math.floor(first / GRID) * GRID

    const ctx = new OfflineAudioContext({ numberOfChannels: 2, length: to - zero, sampleRate: rate })
    const master = ctx.createGain()
    master.gain.value = dbToGain(this.settings.masterDb)
    master.connect(ctx.destination)
    // Only when needed: every context with worklets has a thread of its own.
    if ([...sounds.keys()].some((e) => audioFxNeedWorklets(e.ev.fx))) await prepareAudioFx(ctx)
    let warmup = false
    for (const { track, all, events, channels } of this.tracks) {
      const bus = ctx.createGain()
      bus.gain.value = dbToGain(track.volumeDb)
      bus.channelCount = channels
      bus.channelCountMode = 'explicit'
      const pan = ctx.createStereoPanner()
      pan.pan.value = track.pan
      bus.connect(pan)
      pan.connect(master)
      for (const event of events) {
        const sound = sounds.get(event)
        if (!sound) continue
        if (this.isCancelled()) throw new ExportCancelled()
        const start = starts.get(event) as number
        const end = Math.min(event.end, to)
        const ratio = sound.sampleRate / rate
        const read = Math.round((start - event.start) * ratio)
        // Two more frames: between two frames of the file, resampling reads the next one.
        const readTo = Math.max(read + 1, Math.min(sound.length, Math.ceil((end - event.start) * ratio) + 2))
        const source = ctx.createBufferSource()
        source.buffer = await sound.read(read, readTo)
        const gain = ctx.createGain()
        const startSec = frameTime(start - zero, rate)
        const durSec = frameTime(end - zero, rate) - startSec
        gain.gain.setValueCurveAtTime(this.gains(event, all, start, end), startSec, durSec)
        // Event FX sit before the envelope; like in the preview, tails stop at the event end.
        const chain = event.effects ? buildAudioFxChain(ctx, event.ev.fx, zero / rate) : null
        if (chain) {
          warmup ||= chain.warmup
          source.connect(chain.input)
          chain.output.connect(gain)
          gain.gain.setValueAtTime(0, startSec + durSec)
        } else {
          source.connect(gain)
        }
        gain.connect(bus)
        source.start(startSec, 0, durSec)
      }
    }
    for (const event of sounds.keys()) if (event.end <= until) await this.finish(event)
    if (warmup) {
      // Noise reduction models start asynchronously inside the audio thread:
      // hold the render at 0 until they are ready, or the first seconds come out silent.
      void ctx.suspend(0).then(() => setTimeout(() => void ctx.resume(), 400))
    }
    const mixed = await ctx.startRendering()
    if (this.isCancelled()) throw new ExportCancelled()
    return zero === from ? mixed : cut(mixed, from - zero, mixed.length)
  }

  /** The event's volume between two frames: fades, crossfades, gain and envelope. */
  private gains(event: MixedEvent, trackEvents: TimelineEvent[], start: number, end: number): Float32Array<ArrayBuffer> {
    const { ev } = event
    const time = (frame: number): Flicks => this.range.start + Math.round((frame / this.sampleRate) * FLICKS_PER_SECOND)
    const from = start === event.start ? event.from : time(start)
    const to = end === event.end ? event.to : time(end)
    const points = Math.max(2, Math.ceil(((end - start) / this.sampleRate) * GAIN_POINTS))
    const curve = new Float32Array(points)
    for (let i = 0; i < points; i++) {
      const t = from + ((to - from) * i) / (points - 1)
      curve[i] = audioGain(ev, Math.min(t, ev.start + ev.length - 1), trackEvents, this.settings.autoCrossfade)
    }
    return curve
  }

  private async sound(event: MixedEvent): Promise<EventSound | null> {
    let sound = this.open.get(event)
    if (sound === undefined) {
      if (this.isCancelled()) throw new ExportCancelled()
      sound = await EventSound.open(this.files, event.media, event.ev, event.from, event.to)
      this.open.set(event, sound)
    }
    return sound
  }

  private async finish(event: MixedEvent): Promise<void> {
    await this.open.get(event)?.close()
    this.open.delete(event)
  }
}

/** Reads blocks in pieces of any size. */
export class SoundReader {
  private block: AudioBuffer | null = null
  private offset = 0

  constructor(private readonly blocks: SoundBlocks) {}

  /** The next frames, `max` at most (fewer at the end of a block), or null at the end. */
  async read(max: number): Promise<AudioBuffer | null> {
    if (!this.block || this.offset >= this.block.length) {
      this.block = await this.blocks.next()
      this.offset = 0
    }
    const { block, offset } = this
    if (!block) return null
    const length = Math.min(max, block.length - offset)
    this.offset += length
    return length === block.length ? block : cut(block, offset, offset + length)
  }
}

/** A sound this short is kept in memory while its loudness is measured, instead of being mixed twice. */
const KEEP_SECONDS = 300

/**
 * The sound of a render: the mix, brought to `loudness` LUFS when given. For
 * that the whole mix is measured first, then made again as it is written.
 */
export async function renderSound(
  mix: () => SoundBlocks,
  loudness: number | null | undefined,
  onProgress: (fraction: number) => void
): Promise<{ sound: SoundBlocks; loudness: LoudnessResult | null }> {
  const first = mix()
  if (loudness == null) return { sound: first, loudness: null }
  const { sampleRate, length } = first
  const meter = new LoudnessMeter(sampleRate, length)
  const kept: AudioBuffer[] | null = length <= KEEP_SECONDS * sampleRate ? [] : null
  let heard = 0
  try {
    for (let block = await first.next(); block; block = await first.next()) {
      meter.add(channelsOf(block))
      kept?.push(block)
      heard += block.length
      onProgress(heard / length)
    }
  } finally {
    await first.dispose()
  }
  const gains = meter.gains(loudness)
  const again: Pick<SoundBlocks, 'next' | 'dispose'> = kept ? { next: async () => kept.shift() ?? null, dispose: async () => undefined } : mix()
  let at = 0
  const sound: SoundBlocks = {
    sampleRate,
    length,
    next: async () => {
      const block = await again.next()
      if (block) {
        applyLoudness(channelsOf(block), at, gains)
        at += block.length
      }
      return block
    },
    dispose: () => again.dispose()
  }
  return { sound, loudness: gains.result }
}

const channelsOf = (block: AudioBuffer): Float32Array[] => Array.from({ length: block.numberOfChannels }, (_, c) => block.getChannelData(c))
