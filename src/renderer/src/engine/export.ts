import {
  ALL_FORMATS,
  AudioBufferSink,
  AudioBufferSource,
  BufferSource,
  BufferTarget,
  CanvasSink,
  CanvasSource,
  Input,
  Mp4OutputFormat,
  Output,
  Quality,
  QUALITY_HIGH,
  QUALITY_MEDIUM,
  QUALITY_VERY_HIGH,
  type Target,
  type WrappedCanvas,
  canEncodeAudio,
  canEncodeVideo
} from 'mediabunny'
import { mediaById } from '../core/store'
import { type Flicks, flicksToSeconds, fps, frameFlicks } from '../core/time'
import { audioGain, eventsByTrack, isGenerated, mixedTracks, projectEnd, sourceTime } from '../core/timeline'
import type { MediaItem, Project, TimelineEvent } from '../core/types'
import { composeFrame } from './compose'
import { inputSource } from '../media/source'
import { type AudioFxChain, buildAudioFxChain, prepareAudioFx } from './audioFx'
import { activeFx } from '../core/fx'
import { loadFonts } from '../core/fonts'
import { prepareSegmenter } from './vision'
import { timeStretch } from './stretch'
import { type LoudnessResult, normalizeLoudness } from './loudness'
import { logLine } from '../log'
import { ExportCancelled, type RenderStage, RenderStalled, STALL_SECONDS, atMost, guarded } from './stall'
import { type EncoderSupport, VIDEO_CODECS, codecSupport, tellRate } from './encoders'

export { ExportCancelled, RenderStalled, guarded } from './stall'
export type { EncoderSupport } from './encoders'

export type ExportCodec = 'avc' | 'hevc' | 'av1' | 'vp9'
export type ExportQuality = 'medium' | 'high' | 'veryHigh'
/** Who encodes the video: the graphics card's encoder, the software one on the processor, or the best available. */
export type ExportEncoder = 'auto' | 'gpu' | 'cpu'
export type ExportAudioCodec = 'aac' | 'opus'

export interface ExportSettings {
  codec: ExportCodec
  quality: ExportQuality
  /** Default 'auto'. */
  encoder?: ExportEncoder
  includeAudio: boolean
  /** Default 'aac' (Opus when this system has no AAC encoder). */
  audioCodec?: ExportAudioCodec
  masterDb: number
  autoCrossfade: boolean
  /** Integrated loudness target in LUFS for the audio (null or absent = leave the mix as is). */
  loudness?: number | null
  /**
   * Bitrate rate control even where the encoder offers constant quality
   * (quantizer): some hardware encoders stop answering in that mode.
   */
  preferBitrate?: boolean
  /** Decode the media with the processor (a hardware decoder stopped answering). */
  softwareDecode?: boolean
  /**
   * Frame rate the video encoder is told instead of the project's: the
   * graphics card's encoder takes the size only at this rate (`encoders.ts`).
   */
  encoderRate?: number
}

export interface ExportResult {
  /** Set when the audio was normalized. */
  loudness: LoudnessResult | null
  /** The sound's codec and the encoder delay taken out of it, in samples (null without sound). */
  audio: { codec: ExportAudioCodec; encoderDelay: number } | null
}

export interface ExportProgress {
  phase: 'audio' | 'video' | 'finalizing'
  /** 0..1 */
  progress: number
  frame?: number
  frames?: number
  /** Something the user should know about this render (a fallback after a stall). */
  note?: string
}

export const CODEC_LABELS: Record<ExportCodec, string> = {
  avc: 'H.264 / AVC (most compatible)',
  hevc: 'H.265 / HEVC (smaller files)',
  av1: 'AV1 (smallest files)',
  vp9: 'VP9 (open format)'
}

/** Whether the graphics card and the processor can encode `codec` at this size and frame rate. */
export const videoEncoderSupport = (codec: ExportCodec, width: number, height: number, rate: number): Promise<EncoderSupport> =>
  codecSupport(rate, (hardwareAcceleration, frameRate) =>
    canEncodeVideo(codec, { width, height, hardwareAcceleration, frameRate }).catch(() => false)
  )

/** For each codec, whether the graphics card and the processor can encode it at the project size and frame rate. */
export async function encoderSupport(width: number, height: number, rate: number): Promise<Record<ExportCodec, EncoderSupport>> {
  const entries = await Promise.all(VIDEO_CODECS.map(async (codec) => [codec, await videoEncoderSupport(codec, width, height, rate)] as const))
  return Object.fromEntries(entries) as Record<ExportCodec, EncoderSupport>
}

/** Audio codecs this system can encode for the render. */
export async function audioSupport(): Promise<Record<ExportAudioCodec, boolean>> {
  const check = (codec: ExportAudioCodec): Promise<boolean> =>
    canEncodeAudio(codec, { numberOfChannels: 2, sampleRate: 48000 }).catch(() => false)
  const [aac, opus] = await Promise.all([check('aac'), check('opus')])
  return { aac, opus }
}

const encoderDelays = new Map<string, Promise<number>>()

/**
 * Samples an audio encoder puts before the sound without moving the packet
 * times back (some AAC encoders start with 2112 samples of priming at time 0,
 * so every player hears the sound that much late). Measured once per codec
 * and sample rate; 0 when the encoder marks its delay itself or has none.
 */
export function encoderDelay(codec: ExportAudioCodec, sampleRate: number): Promise<number> {
  const key = `${codec}/${sampleRate}`
  let delay = encoderDelays.get(key)
  if (!delay) {
    delay = measureEncoderDelay(codec, sampleRate).catch(() => 0)
    encoderDelays.set(key, delay)
  }
  return delay
}

/** 0.1 s chirp from 200 Hz to 8 kHz with a Hann window, at `rate`. */
function chirp(rate: number): Float32Array {
  const out = new Float32Array(Math.round(rate * 0.1))
  const seconds = out.length / rate
  for (let n = 0; n < out.length; n++) {
    const t = n / rate
    const phase = 2 * Math.PI * (200 * t + ((8000 - 200) * t * t) / (2 * seconds))
    out[n] = 0.5 * Math.sin(phase) * (0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (out.length - 1)))
  }
  return out
}

/**
 * Encodes a chirp 50 ms in, decodes it and finds where it came out by
 * cross-correlation (at the decoded rate: Opus always decodes at 48 kHz).
 */
async function measureEncoderDelay(codec: ExportAudioCodec, rate: number): Promise<number> {
  const sound = new AudioBuffer({ length: Math.round(rate * 0.4), numberOfChannels: 2, sampleRate: rate })
  for (let c = 0; c < 2; c++) sound.getChannelData(c).set(chirp(rate), Math.round(rate * 0.05))
  const target = new BufferTarget()
  const output = new Output({ format: new Mp4OutputFormat(), target })
  const source = new AudioBufferSource({ codec, quality: QUALITY_HIGH })
  output.addAudioTrack(source)
  await output.start()
  await source.add(sound)
  await output.finalize()
  if (!target.buffer) return 0

  const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(target.buffer) })
  let pcm: Float32Array
  let decodedRate: number
  try {
    const track = await input.getPrimaryAudioTrack()
    if (!track) return 0
    decodedRate = track.sampleRate
    pcm = new Float32Array(Math.round(decodedRate * 0.5))
    for await (const { buffer, timestamp } of new AudioBufferSink(track).buffers()) {
      const at = Math.round(timestamp * decodedRate)
      const data = buffer.getChannelData(0)
      const from = Math.max(0, -at)
      const to = Math.min(data.length, pcm.length - at)
      if (to > from) pcm.set(data.subarray(from, to), at + from)
    }
  } finally {
    input.dispose()
  }

  const reference = chirp(decodedRate)
  const lead = Math.round(decodedRate * 0.05)
  const maxLag = Math.round(decodedRate * 0.1)
  let energy = 0
  for (const v of reference) energy += v * v
  let best = 0
  let bestScore = 0
  for (let lag = -lead; lag <= maxLag; lag++) {
    let sum = 0
    for (let n = 0; n < reference.length; n++) sum += reference[n] * pcm[lead + lag + n]
    if (sum > bestScore) {
      bestScore = sum
      best = lag
    }
  }
  // A weak match is no measurement; under a millisecond is no delay.
  if (bestScore < energy * 0.5 || best < decodedRate / 1000) return 0
  return Math.round((best * rate) / decodedRate)
}

const ACCELERATION = { auto: 'no-preference', gpu: 'prefer-hardware', cpu: 'prefer-software' } as const

const QUALITIES = { medium: QUALITY_MEDIUM, high: QUALITY_HIGH, veryHigh: QUALITY_VERY_HIGH }
const QUALITY_LEVELS = { medium: 'medium', high: 'high', veryHigh: 'very-high' } as const

const dbToGain = (db: number): number => (db <= -60 ? 0 : Math.pow(10, db / 20))

interface OpenMedia {
  input: Input
  first: number
}

/** Opens each media file once and decodes frames sequentially for every event. */
export class FrameDecoder {
  /** `software`: decode with the processor instead of the graphics card. */
  constructor(private readonly software = false) {}

  private readonly media = new Map<string, Promise<OpenMedia>>()
  private readonly streams = new Map<
    string,
    { iterator: AsyncGenerator<WrappedCanvas, void, unknown>; current: WrappedCanvas | null; next: WrappedCanvas | null }
  >()

  private open(m: MediaItem): Promise<OpenMedia> {
    let pending = this.media.get(m.id)
    if (!pending) {
      pending = (async () => {
        const input = new Input({ formats: ALL_FORMATS, source: inputSource(m) })
        return { input, first: Math.max(0, await input.getFirstTimestamp()) }
      })()
      this.media.set(m.id, pending)
    }
    return pending
  }

  /** Advances every active event's decoder to the frame shown at time t. */
  async prepare(project: Project, t: Flicks): Promise<void> {
    for (const ev of project.events) {
      const end = ev.start + ev.length
      const stream = this.streams.get(ev.id)
      if (t >= end || t < ev.start) {
        if (stream && t >= end) {
          await stream.iterator.return(undefined)
          this.streams.delete(ev.id)
        }
        continue
      }
      if (ev.kind !== 'video' || isGenerated(ev)) continue
      const media = mediaById(ev.mediaId)
      if (!media || media.kind !== 'video' || media.status !== 'ready') continue
      const { input, first } = await this.open(media)
      const src = first + flicksToSeconds(sourceTime(ev, t))
      let s = stream
      if (!s) {
        const track = await input.getPrimaryVideoTrack()
        if (!track) continue
        const sink = new CanvasSink(track, this.software ? { decoderOptions: { hardwareAcceleration: 'prefer-software' } } : {})
        const iterator = sink.canvases(src)
        const firstFrame = await iterator.next()
        s = { iterator, current: null, next: firstFrame.done ? null : firstFrame.value }
        this.streams.set(ev.id, s)
      }
      while (s.next && s.next.timestamp <= src + 1e-6) {
        s.current = s.next
        const result = await s.iterator.next()
        s.next = result.done ? null : result.value
      }
      if (!s.current && s.next) s.current = s.next
    }
  }

  frameFor = (ev: TimelineEvent): { source: CanvasImageSource; width: number; height: number } | null => {
    const current = this.streams.get(ev.id)?.current
    if (!current) return null
    return { source: current.canvas, width: current.canvas.width, height: current.canvas.height }
  }

  async dispose(): Promise<void> {
    for (const stream of this.streams.values()) await atMost(stream.iterator.return(undefined), 2000)
    this.streams.clear()
    for (const pending of this.media.values()) (await atMost(pending, 2000))?.input.dispose()
    this.media.clear()
  }
}

/**
 * The sound of an event between timeline times `from` and `to`, at the event's
 * playback rate (time-stretched, same pitch).
 */
async function decodeEventAudio(media: MediaItem, ev: TimelineEvent, from: Flicks, to: Flicks): Promise<AudioBuffer | null> {
  const seconds = flicksToSeconds(to - from)
  const buffer = await decodeAudio(media, flicksToSeconds(sourceTime(ev, from)), seconds * ev.rate)
  if (!buffer || Math.abs(ev.rate - 1) < 1e-4) return buffer
  return timeStretch(buffer, ev.rate, Math.max(1, Math.ceil(seconds * buffer.sampleRate)))
}

/**
 * Seconds decoded before the part of a file a render needs, then dropped: the
 * first frames out of a new decoder are not whole (AAC overlaps each frame
 * with the one before it), and the sound jumped at the cuts of a clip.
 */
const PRE_ROLL = 0.2

/** Decodes [offset, offset + length) of a media file's audio into one AudioBuffer. */
async function decodeAudio(media: MediaItem, offset: number, length: number): Promise<AudioBuffer | null> {
  const input = new Input({ formats: ALL_FORMATS, source: inputSource(media) })
  try {
    const track = await input.getPrimaryAudioTrack()
    if (!track) return null
    const first = Math.max(0, await input.getFirstTimestamp())
    const start = first + offset
    const sink = new AudioBufferSink(track)
    const rate = track.sampleRate
    const channels = Math.min(2, Math.max(1, track.numberOfChannels))
    const total = Math.max(1, Math.ceil(length * rate))
    const out = new AudioBuffer({ length: total, numberOfChannels: channels, sampleRate: rate })
    // Frames before `start` (the pre-roll) fall before the buffer and are left out.
    for await (const { buffer, timestamp } of sink.buffers(Math.max(first, start - PRE_ROLL), start + length)) {
      const at = Math.round((timestamp - start) * rate)
      for (let c = 0; c < channels; c++) {
        const src = buffer.getChannelData(Math.min(c, buffer.numberOfChannels - 1))
        const from = Math.max(0, -at)
        const to = Math.min(src.length, total - at)
        if (to > from) out.getChannelData(c).set(src.subarray(from, to), at + from)
      }
    }
    return out
  } finally {
    input.dispose()
  }
}

export interface MixSettings {
  masterDb: number
  autoCrossfade: boolean
  /** Audio tracks to mix whatever their mute and solo (default: the ones that are heard). */
  tracks?: string[]
}

/**
 * The time of the frame nearest to `seconds`, a hair before it. Events that
 * meet then start and stop on the same frame, and none starts a hair after a
 * frame: Chromium plays such a source with a few ms of stale sound after its
 * end (a click at that cut).
 */
const onFrame = (seconds: number, rate: number): number => Math.max(0, Math.round(seconds * rate) / rate - 1e-9)

/** Mixes every audible audio event in [range.start, range.end) offline, with the same gains as the preview. */
export async function mixAudio(
  project: Project,
  settings: MixSettings,
  range: { start: Flicks; end: Flicks },
  onProgress: (fraction: number) => void,
  isCancelled: () => boolean
): Promise<AudioBuffer> {
  const rate = project.settings.sampleRate
  const seconds = flicksToSeconds(range.end - range.start)
  const ctx = new OfflineAudioContext({ numberOfChannels: 2, length: Math.max(1, Math.ceil(seconds * rate)), sampleRate: rate })
  const master = ctx.createGain()
  master.gain.value = dbToGain(settings.masterDb)
  master.connect(ctx.destination)
  const tracks = mixedTracks(project, settings.tracks)
  const byTrack = eventsByTrack(project)
  const events = tracks.flatMap((t) => byTrack.get(t.id) ?? [])
  if (events.some((e) => activeFx(e.fx, 'audio').length > 0)) await prepareAudioFx(ctx)
  const chains: AudioFxChain[] = []
  let done = 0
  for (const track of tracks) {
    const bus = ctx.createGain()
    bus.gain.value = dbToGain(track.volumeDb)
    const pan = ctx.createStereoPanner()
    pan.pan.value = track.pan
    bus.connect(pan)
    pan.connect(master)
    const trackEvents = byTrack.get(track.id) ?? []
    for (const ev of trackEvents) {
      if (isCancelled()) throw new ExportCancelled()
      done++
      onProgress(done / Math.max(1, events.length))
      // Only the part of the event inside the rendered range.
      const from = Math.max(ev.start, range.start)
      const to = Math.min(ev.start + ev.length, range.end)
      if (to <= from) continue
      const media = mediaById(ev.mediaId)
      if (!media || !media.hasAudio) continue
      const buffer = await decodeEventAudio(media, ev, from, to)
      if (!buffer) continue
      const source = ctx.createBufferSource()
      source.buffer = buffer
      const gain = ctx.createGain()
      // Envelope (fades, crossfades, event gain) sampled 200 times per second.
      const startSec = onFrame(flicksToSeconds(from - range.start), rate)
      const durSec = onFrame(flicksToSeconds(to - range.start), rate) - startSec
      // Shorter than a frame: nothing to play.
      if (durSec <= 0) continue
      const points = Math.max(2, Math.ceil(durSec * 200))
      const curve = new Float32Array(points)
      for (let i = 0; i < points; i++) {
        const t = from + ((to - from) * i) / (points - 1)
        curve[i] = audioGain(ev, Math.min(t, ev.start + ev.length - 1), trackEvents, settings.autoCrossfade)
      }
      gain.gain.setValueCurveAtTime(curve, startSec, durSec)
      // Event FX sit before the envelope; like in the preview, tails stop at the event end.
      const chain = buildAudioFxChain(ctx, ev.fx)
      if (chain) {
        chains.push(chain)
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
  if (chains.some((c) => c.warmup)) {
    // Noise reduction models start asynchronously inside the audio thread:
    // hold the render at 0 until they are ready, or the first seconds come out silent.
    void ctx.suspend(0).then(() => setTimeout(() => void ctx.resume(), 400))
  }
  return ctx.startRendering()
}

/**
 * One audio event as it sounds in the project (trim, fades, event gain and,
 * optionally, its Audio FX), without track volume/pan. Used by Save as Sound Effect.
 */
export async function renderEventAudio(ev: TimelineEvent, withFx: boolean, sampleRate = 48000): Promise<AudioBuffer | null> {
  const media = mediaById(ev.mediaId)
  if (!media || !media.hasAudio) return null
  const buffer = await decodeEventAudio(media, ev, ev.start, ev.start + ev.length)
  if (!buffer) return null
  const seconds = flicksToSeconds(ev.length)
  const ctx = new OfflineAudioContext({ numberOfChannels: 2, length: Math.max(1, Math.ceil(seconds * sampleRate)), sampleRate })
  if (withFx && activeFx(ev.fx, 'audio').length > 0) await prepareAudioFx(ctx)
  const source = ctx.createBufferSource()
  source.buffer = buffer
  const gain = ctx.createGain()
  const points = Math.max(2, Math.ceil(seconds * 200))
  const curve = new Float32Array(points)
  for (let i = 0; i < points; i++) {
    const t = ev.start + (ev.length * i) / (points - 1)
    curve[i] = audioGain(ev, Math.min(t, ev.start + ev.length - 1), [ev], false)
  }
  gain.gain.setValueCurveAtTime(curve, 0, seconds)
  const chain = withFx ? buildAudioFxChain(ctx, ev.fx) : null
  if (chain) {
    source.connect(chain.input)
    chain.output.connect(gain)
  } else {
    source.connect(gain)
  }
  gain.connect(ctx.destination)
  source.start(0, 0, seconds)
  if (chain?.warmup) void ctx.suspend(0).then(() => setTimeout(() => void ctx.resume(), 400))
  return ctx.startRendering()
}

/** One frame of the project at time `t`, `width` pixels wide (at most the project width), composed like a render. */
export async function renderStill(
  project: Project,
  t: Flicks,
  width: number,
  autoCrossfade = true,
  type: 'image/jpeg' | 'image/png' = 'image/jpeg'
): Promise<Blob> {
  const scale = Math.min(1, width / project.settings.width)
  const w = Math.max(2, Math.round(project.settings.width * scale))
  const h = Math.max(2, Math.round(project.settings.height * scale))
  await loadFonts(project.events.flatMap((e) => (e.text ? [e.text.font] : [])))
  if (project.events.some((e) => e.fx.some((f) => f.enabled && f.type === 'removeBg'))) await prepareSegmenter()
  const canvas = new OffscreenCanvas(w, h)
  const ctx = canvas.getContext('2d', { alpha: false }) as OffscreenCanvasRenderingContext2D
  const layer = new OffscreenCanvas(w, h)
  const layerCtx = layer.getContext('2d') as OffscreenCanvasRenderingContext2D
  ctx.imageSmoothingQuality = 'high'
  const decoder = new FrameDecoder()
  try {
    await decoder.prepare(project, t)
    composeFrame(ctx, layerCtx, project, autoCrossfade, t, w, h, decoder.frameFor)
  } finally {
    await decoder.dispose()
  }
  return canvas.convertToBlob(type === 'image/png' ? { type } : { type, quality: 0.85 })
}

export function sliceAudio(buffer: AudioBuffer, from: number, to: number): AudioBuffer | null {
  const a = Math.max(0, Math.min(buffer.length, from))
  const b = Math.max(a, Math.min(buffer.length, to))
  if (b <= a) return null
  const out = new AudioBuffer({ length: b - a, numberOfChannels: buffer.numberOfChannels, sampleRate: buffer.sampleRate })
  for (let c = 0; c < buffer.numberOfChannels; c++) out.getChannelData(c).set(buffer.getChannelData(c).subarray(a, b))
  return out
}

/**
 * Renders the project (or `range` of it, e.g. the time selection) to MP4 with
 * the preview's compositor and WebCodecs encoders (hardware when available).
 */
export async function exportProject(
  project: Project,
  target: Target,
  settings: ExportSettings,
  onProgress: (p: ExportProgress) => void,
  isCancelled: () => boolean,
  range?: { start: Flicks; end: Flicks }
): Promise<ExportResult> {
  const { width, height, frameRate } = project.settings
  const span = range ?? { start: 0, end: projectEnd(project) }
  if (span.end - span.start <= 0) throw new Error('Nothing to render: the timeline or the selection is empty')
  const frameDuration = frameFlicks(frameRate)
  const frames = Math.ceil((span.end - span.start) / frameDuration)
  const rate = fps(frameRate)

  const hasAudio =
    settings.includeAudio && project.events.some((e) => e.kind === 'audio' && mediaById(e.mediaId)?.hasAudio)
  let mix: AudioBuffer | null = null
  if (hasAudio) {
    onProgress({ phase: 'audio', progress: 0 })
    mix = await mixAudio(project, settings, span, (f) => onProgress({ phase: 'audio', progress: f }), isCancelled)
  }
  const loudness = mix && settings.loudness != null ? normalizeLoudness(mix, settings.loudness) : null

  // Text fonts and the background removal model must be ready before the first frame.
  await loadFonts(project.events.flatMap((e) => (e.text ? [e.text.font] : [])))
  if (project.events.some((e) => e.fx.some((f) => f.enabled && f.type === 'removeBg'))) await prepareSegmenter()

  const canvas = new OffscreenCanvas(width, height)
  const ctx = canvas.getContext('2d', { alpha: false }) as OffscreenCanvasRenderingContext2D
  const layer = new OffscreenCanvas(width, height)
  const layerCtx = layer.getContext('2d') as OffscreenCanvasRenderingContext2D
  ctx.imageSmoothingQuality = 'high'

  const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target })
  let encoderConfig: VideoEncoderConfig | null = null
  let packets = 0
  const video = new CanvasSource(canvas, {
    codec: settings.codec,
    quality: settings.preferBitrate ? new Quality({ quality: QUALITY_LEVELS[settings.quality], preferBitrate: true }) : QUALITIES[settings.quality],
    keyFrameInterval: 2,
    // Automatic: the graphics card's encoder when it has one for this codec, otherwise software.
    hardwareAcceleration: ACCELERATION[settings.encoder ?? 'auto'],
    // The last config offered is the one the encoder took. Mediabunny checks
    // and configures the object it hands over, so a told frame rate goes in here.
    onEncoderConfig: (config) => {
      if (settings.encoderRate) tellRate(config, rate, settings.encoderRate)
      encoderConfig = config
    },
    onEncodedPacket: () => void packets++
  })
  const describeEncoder = (): string => {
    const c = encoderConfig as VideoEncoderConfig | null
    if (!c) return 'encoder not set up yet'
    const bitrate = c.bitrateMode === 'quantizer' ? 'constant quality' : `${Math.round((c.bitrate ?? 0) / 1000)} kbps ${c.bitrateMode ?? ''}`.trim()
    const told = settings.encoderRate ? `, told ${c.framerate} fps` : ''
    return `${c.codec} ${c.width}x${c.height}, ${bitrate}, ${c.hardwareAcceleration ?? 'no-preference'}${told}`
  }
  output.addVideoTrack(video, { frameRate: rate })
  let audio: AudioBufferSource | null = null
  let audioInfo: ExportResult['audio'] = null
  if (mix) {
    const codec = settings.audioCodec === 'opus' || !(await canEncodeAudio('aac')) ? 'opus' : 'aac'
    // Starting before 0 by the encoder's delay puts the sound under the picture:
    // the muxer writes an edit list, so players skip the priming.
    const delay = await encoderDelay(codec, mix.sampleRate)
    audio = new AudioBufferSource({ codec, quality: QUALITY_HIGH }, { startTimestamp: -delay / mix.sampleRate })
    output.addAudioTrack(audio)
    audioInfo = { codec, encoderDelay: delay }
  }

  const decoder = new FrameDecoder(settings.softwareDecode)
  let finished = false
  let frame = 0
  const stalled = (stage: RenderStage) => (): RenderStalled => {
    const what = stage === 'decoder' ? `decoding ${settings.softwareDecode ? 'in software' : 'the default way'}` : describeEncoder()
    const detail = `${frame} frames sent, ${packets} packets out; ${what}`
    return new RenderStalled(stage, frame, (encoderConfig as VideoEncoderConfig | null)?.bitrateMode === 'quantizer', detail)
  }
  try {
    await output.start()
    let audioWritten = 0
    const audioChunk = project.settings.sampleRate // one second per chunk
    for (let i = 0; i < frames; i++) {
      if (isCancelled()) throw new ExportCancelled()
      frame = i
      const t = span.start + i * frameDuration
      await guarded(decoder.prepare(project, t), STALL_SECONDS.decoder, isCancelled, stalled('decoder'))
      composeFrame(ctx, layerCtx, project, settings.autoCrossfade, t, width, height, decoder.frameFor)
      // The first frame also sets the encoder up.
      await guarded(video.add(i / rate, 1 / rate), i === 0 ? STALL_SECONDS.firstFrame : STALL_SECONDS.frame, isCancelled, stalled('videoEncoder'))
      if (i === 0) logLine('info', `Video encoder: ${describeEncoder()}`)
      // Keep audio slightly ahead of video so the muxer can interleave.
      if (audio && mix) {
        const wanted = Math.min(mix.length, Math.ceil(((i + 1) / rate + 1) * mix.sampleRate))
        while (audioWritten < wanted) {
          const piece = sliceAudio(mix, audioWritten, Math.min(wanted, audioWritten + audioChunk))
          if (!piece) break
          await guarded(audio.add(piece), STALL_SECONDS.frame, isCancelled, stalled('audioEncoder'))
          audioWritten += piece.length
        }
      }
      if (i % 5 === 0) onProgress({ phase: 'video', progress: i / frames, frame: i, frames })
    }
    frame = frames
    if (audio && mix && audioWritten < mix.length) {
      const rest = sliceAudio(mix, audioWritten, mix.length)
      if (rest) await guarded(audio.add(rest), STALL_SECONDS.frame, isCancelled, stalled('audioEncoder'))
    }
    onProgress({ phase: 'finalizing', progress: 1, frame: frames, frames })
    video.close()
    audio?.close()
    // Finishing waits for the encoders to hand over their last frames.
    await guarded(output.finalize(), STALL_SECONDS.finalize, () => false, stalled('videoEncoder'))
    finished = true
  } finally {
    await decoder.dispose()
    if (!finished) await atMost(output.cancel(), 3000)
  }
  return { loudness, audio: audioInfo }
}
