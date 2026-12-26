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
import { audioGain, isGenerated, projectEnd, sourceTime } from '../core/timeline'
import type { MediaItem, Project, TimelineEvent } from '../core/types'
import { composeFrame } from './compose'
import { inputSource } from '../media/source'
import { buildAudioFxChain, prepareAudioFx } from './audioFx'
import { EventSound, SoundFiles } from './eventSound'
import { Mixer, SoundReader, renderSound } from './mix'
import { activeFx } from '../core/fx'
import { loadFonts } from '../core/fonts'
import { prepareSegmenter } from './vision'
import type { LoudnessResult } from './loudness'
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
    // An encoder that never answers counts as one without delay: the render then notices and goes on another way.
    delay = atMost(measureEncoderDelay(codec, sampleRate), 5000).then((samples) => samples ?? 0)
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

async function wholeEventSound(media: MediaItem, ev: TimelineEvent): Promise<AudioBuffer | null> {
  const files = new SoundFiles()
  try {
    const sound = await EventSound.open(files, media, ev, ev.start, ev.start + ev.length)
    if (!sound) return null
    const buffer = await sound.read(0, sound.length)
    await sound.close()
    return buffer
  } finally {
    await files.dispose()
  }
}

/**
 * One audio event as it sounds in the project (trim, fades, event gain and,
 * optionally, its Audio FX), without track volume/pan. Used by Save as Sound Effect.
 */
export async function renderEventAudio(ev: TimelineEvent, withFx: boolean, sampleRate = 48000): Promise<AudioBuffer | null> {
  const media = mediaById(ev.mediaId)
  if (!media || !media.hasAudio) return null
  const buffer = await wholeEventSound(media, ev)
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
  // Mixed block by block as the video goes on; with a loudness target, measured before.
  const mixed = hasAudio
    ? await renderSound(() => new Mixer(project, settings, span, isCancelled), settings.loudness, (f) => onProgress({ phase: 'audio', progress: f }))
    : null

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
  if (mixed) {
    const { sampleRate } = mixed.sound
    const codec = settings.audioCodec === 'opus' || !(await canEncodeAudio('aac')) ? 'opus' : 'aac'
    // Starting before 0 by the encoder's delay puts the sound under the picture:
    // the muxer writes an edit list, so players skip the priming.
    const delay = await encoderDelay(codec, sampleRate)
    audio = new AudioBufferSource({ codec, quality: QUALITY_HIGH }, { startTimestamp: -delay / sampleRate })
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
    const sound = mixed && new SoundReader(mixed.sound)
    let audioWritten = 0
    /** Encodes the sound up to frame `until`, one second at a time. */
    const writeAudio = async (until: number): Promise<void> => {
      if (!audio || !mixed || !sound) return
      const { sampleRate, length } = mixed.sound
      while (audioWritten < Math.min(until, length)) {
        const piece = await sound.read(Math.min(sampleRate, Math.min(until, length) - audioWritten))
        if (!piece) break
        await guarded(audio.add(piece), STALL_SECONDS.frame, isCancelled, stalled('audioEncoder'))
        audioWritten += piece.length
      }
    }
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
      await writeAudio(Math.ceil(((i + 1) / rate + 1) * project.settings.sampleRate))
      if (i % 5 === 0) onProgress({ phase: 'video', progress: i / frames, frame: i, frames })
    }
    frame = frames
    await writeAudio(Infinity)
    onProgress({ phase: 'finalizing', progress: 1, frame: frames, frames })
    video.close()
    audio?.close()
    // Finishing waits for the encoders to hand over their last frames.
    await guarded(output.finalize(), STALL_SECONDS.finalize, () => false, stalled('videoEncoder'))
    finished = true
  } finally {
    await decoder.dispose()
    if (mixed) await atMost(mixed.sound.dispose(), 2000)
    if (!finished) await atMost(output.cancel(), 3000)
  }
  return { loudness: mixed?.loudness ?? null, audio: audioInfo }
}
