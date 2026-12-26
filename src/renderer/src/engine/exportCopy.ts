import {
  ALL_FORMATS,
  AudioBufferSource,
  EncodedAudioPacketSource,
  type EncodedPacket,
  EncodedPacketSink,
  EncodedVideoPacketSource,
  Input,
  type InputAudioTrack,
  type InputVideoTrack,
  Mp4OutputFormat,
  Output,
  QUALITY_HIGH,
  type Target,
  type VideoCodec,
  canEncodeAudio
} from 'mediabunny'
import { type CopyPiece, copyPlan, soundShift, squeezeTail } from '../core/copyPlan'
import { mediaById } from '../core/store'
import { type Flicks, flicksToSeconds, formatTimecode, frameFlicks, secondsToFlicks } from '../core/time'
import type { MediaItem, Project } from '../core/types'
import { logLine } from '../log'
import { needsEarlierFrames, parameterSets } from '../media/nalUnits'
import { inputSource } from '../media/source'
import { type ExportProgress, encoderDelay } from './export'
import type { LoudnessResult } from './loudness'
import { Mixer, SoundReader, renderSound } from './mix'
import { ExportCancelled, RenderStalled, STALL_SECONDS, atMost, guarded } from './stall'

// Render without re-encoding: opens the files of the copy plan, checks that
// their packets can go into one MP4 track and copies them there. The data of a
// packet never changes, only its time.

export type CopySound = 'copy' | 'aac' | 'opus' | 'none'

export interface CopySettings {
  sound: CopySound
  masterDb: number
  autoCrossfade: boolean
  /** Integrated loudness target in LUFS, only with 'aac' and 'opus'. */
  loudness?: number | null
}

export interface CopyReport {
  /** Why the picture cannot be copied (empty = it can). */
  problems: string[]
  hasSound: boolean
  /** Why the sound cannot be copied, null when it can. */
  soundProblem: string | null
  /** Files copied, in order of use, once each. */
  files: number
  /** Codec of the video, null with problems. */
  codec: string | null
}

type Range = { start: Flicks; end: Flicks }

interface OpenFile {
  media: MediaItem
  /** Time of the source's zero. */
  first: number
  video: InputVideoTrack
  /** The picture is mirrored when shown. */
  flip: boolean
  videoSink: EncodedPacketSink
  videoConfig: VideoDecoderConfig | null
  /** The first keyframe (null when the format is unknown). */
  firstKey: EncodedPacket | null
  audio: InputAudioTrack | null
  audioConfig: AudioDecoderConfig | null
}

/** A piece of the plan, ready to copy. Times in seconds. */
interface ReadyPiece {
  file: OpenFile
  /** Source time shown at the start of the piece. */
  src: number
  /** Added to a source time to get the output time. */
  shift: number
  key: EncodedPacket
  startOut: number
  /** Where the clip ends on the timeline: the sound is cut here. */
  soundEnd: number
  /** No picture from here on is shown (Infinity: nothing is cut). */
  limit: number
  /** Where an output time of the video really goes (see `squeezeTail`). */
  map: (t: number) => number
}

interface Prepared {
  files: OpenFile[]
  pieces: ReadyPiece[]
  problems: string[]
  hasSound: boolean
  soundProblem: string | null
  dispose: () => void
}

const CODEC_NAMES: Partial<Record<VideoCodec, string>> = { avc: 'H.264', hevc: 'H.265', vp9: 'VP9', av1: 'AV1' }
const codecName = (codec: VideoCodec): string => CODEC_NAMES[codec] ?? codec.toUpperCase()

/** Codecs whose last packet in a file can say it has fewer samples than it decodes to. */
const TRIMMED_CODECS = ['aac', 'mp3', 'opus', 'ac3', 'eac3']

/** Seconds of sound read before a cut: decoders need some packets before the first one they play. */
const PREROLL = 0.08

/** How far packet times can be from their frame (Matroska rounds them to the millisecond): a frame this close to a cut is after it. */
const TIME_ERROR = 0.002

/** Most packets a decoder can need ahead of their turn: the deepest reordering of the codecs copied. */
const REORDER_DEPTH = 16

const bytesOf = (data: VideoDecoderConfig['description']): Uint8Array | undefined =>
  data === undefined ? undefined : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data)

const sameBytes = (a: VideoDecoderConfig['description'], b: VideoDecoderConfig['description']): boolean => {
  const x = bytesOf(a)
  const y = bytesOf(b)
  if (!x || !y) return !x && !y
  return x.length === y.length && x.every((v, i) => v === y[i])
}

async function openFile(media: MediaItem, inputs: Input[]): Promise<OpenFile> {
  const input = new Input({ formats: ALL_FORMATS, source: inputSource(media) })
  inputs.push(input)
  const first = Math.max(0, await input.getFirstTimestamp())
  const video = await input.getPrimaryVideoTrack()
  if (!video) throw new Error('it has no video')
  const audio = await input.getPrimaryAudioTrack()
  const flip = await video.getFlip()
  const videoConfig = await video.getDecoderConfig()
  const audioConfig = audio ? await audio.getDecoderConfig() : null
  const videoSink = new EncodedPacketSink(video)
  let firstKey: EncodedPacket | null = null
  if (video.codec) {
    firstKey = await videoSink.getFirstKeyPacket({ verifyKeyPackets: true })
    if (!videoConfig || !firstKey) throw new Error('it has no keyframe or its video format is not known')
  }
  return { media, first, video, flip, videoSink, videoConfig, firstKey, audio, audioConfig }
}

/** What the decoder of the first file would not understand of another one. */
function sameSettings(a: OpenFile, b: OpenFile): boolean {
  const x = a.videoConfig as VideoDecoderConfig
  const y = b.videoConfig as VideoDecoderConfig
  if (x.codec !== y.codec) return false
  const codec = a.video.codec
  if (codec !== 'avc' && codec !== 'hevc') return sameBytes(x.description, y.description)
  const sets = (file: OpenFile, config: VideoDecoderConfig): string =>
    parameterSets(codec, bytesOf(config.description), (file.firstKey as EncodedPacket).data)
  return sets(a, x) === sets(b, y)
}

/** Why the video of `file` cannot go into the track of `first`, null when it can. */
function videoProblem(file: OpenFile, first: OpenFile): string | null {
  const { name } = file.media
  const firstName = first.media.name
  const codec = file.video.codec
  if (!codec || !new Mp4OutputFormat().getSupportedCodecs().includes(codec)) return `${name} has a video format that does not go into an MP4 file`
  // The first file has its own problem already when its format is unknown.
  if (file === first || !first.video.codec) return null
  if (codec !== first.video.codec) return `${name} is ${codecName(codec)}, ${firstName} is ${codecName(first.video.codec)}: files with different formats have to be encoded`
  if (file.video.rotation !== first.video.rotation || file.flip !== first.flip) return `${name} is turned another way than ${firstName}`
  const a = first.videoConfig as VideoDecoderConfig
  const b = file.videoConfig as VideoDecoderConfig
  const sizes = ['codedWidth', 'codedHeight', 'displayAspectWidth', 'displayAspectHeight'] as const
  if (sizes.some((key) => a[key] !== b[key])) return `${name} has another picture size than ${firstName}`
  return sameSettings(first, file) ? null : `${name} was encoded with other settings than ${firstName}: joining them needs encoding`
}

/** Why the sound packets of the files cannot go into one track, null when they can. */
function audioProblem(files: OpenFile[]): string | null {
  const supported = new Mp4OutputFormat().getSupportedCodecs()
  const first = files[0]
  for (const file of files) {
    const { name } = file.media
    if (!file.audio) return `${name} has no sound`
    if (!file.audio.codec || !file.audioConfig || !supported.includes(file.audio.codec)) return `the sound of ${name} does not go into an MP4 file`
    const a = first.audioConfig as AudioDecoderConfig
    const b = file.audioConfig
    if (
      file.audio.codec !== first.audio?.codec ||
      a.sampleRate !== b.sampleRate ||
      a.numberOfChannels !== b.numberOfChannels ||
      !sameBytes(a.description, b.description)
    ) {
      return `the sound of ${name} is in another format than the one of ${first.media.name}`
    }
  }
  return null
}

/** Finds the keyframe each piece starts with and where it stops; says why when a piece cannot be copied. */
async function readyPieces(project: Project, range: Range, plan: CopyPiece[], files: Map<string, OpenFile>, problems: string[]): Promise<ReadyPiece[]> {
  const rate = project.settings.frameRate
  const frame = flicksToSeconds(frameFlicks(rate))
  const tolerance = frame / 2
  const found: (Pick<ReadyPiece, 'file' | 'src' | 'shift' | 'key' | 'startOut'> & { plannedEnd: number })[] = []

  for (const [i, piece] of plan.entries()) {
    const file = files.get(piece.mediaId) as OpenFile
    // A format that is not known has no packets to look at.
    if (!file.video.codec) continue
    const sink = file.videoSink
    const { name } = file.media
    const src = file.first + flicksToSeconds(piece.offset)
    const shift = flicksToSeconds(piece.start - range.start) - src
    const tc = formatTimecode(piece.start, rate)
    let key = await sink.getKeyPacket(src + tolerance, { verifyKeyPackets: true })
    let fits = key !== null && key.timestamp >= src - tolerance
    // The picture can start a little after the sound.
    if (!key) {
      key = await sink.getFirstKeyPacket({ verifyKeyPackets: true })
      fits = key !== null && Math.abs(key.timestamp - src) < 0.5
    }
    if (!key || !fits) {
      const next = key && key.timestamp <= src ? await sink.getNextKeyPacket(key, { verifyKeyPackets: true }) : null
      const near = [key, next].flatMap((packet) => {
        if (!packet) return []
        const t = piece.start + secondsToFlicks(packet.timestamp - src)
        return t < 0 ? [] : [formatTimecode(t, rate)]
      })
      const where = near.length === 2 ? `: the nearest are at ${near[0]} and ${near[1]}` : near.length === 1 ? `: the nearest is at ${near[0]}` : ''
      problems.push(`${name} does not start on a keyframe at ${tc}${where}`)
      continue
    }
    if (file.video.codec === 'hevc' && i > 0 && needsEarlierFrames(key.data, bytesOf(file.videoConfig?.description))) {
      problems.push(`The keyframe of ${name} at ${tc} needs the pictures before it`)
    }
    found.push({ file, src, shift, key, startOut: Math.max(0, key.timestamp + shift), plannedEnd: flicksToSeconds(piece.end - range.start) })
  }
  if (problems.length > 0) return []

  const pieces: ReadyPiece[] = []
  for (const [i, { plannedEnd, ...piece }] of found.entries()) {
    const isLast = i === found.length - 1
    // The next picture can start after the cut (later than its sound): nothing past the cut is copied for that.
    const videoEnd = isLast ? plannedEnd : Math.min(plannedEnd, found[i + 1].startOut)
    const last = await piece.file.videoSink.getPacket(Infinity, { metadataOnly: true })
    const contentEnd = last ? last.timestamp + last.duration + piece.shift : videoEnd
    // Lengths on the timeline are whole frames, so a whole file can be up to a frame longer.
    const toFileEnd = contentEnd - videoEnd <= frame + TIME_ERROR
    // The last piece, up to the end of its file: nothing is cut.
    const open = isLast && toFileEnd
    const squeeze = !open && toFileEnd && contentEnd > videoEnd
    pieces.push({
      ...piece,
      soundEnd: plannedEnd,
      limit: open || squeeze ? Infinity : videoEnd,
      map: squeeze ? squeezeTail(Math.max(piece.startOut, videoEnd - 0.25), contentEnd, videoEnd) : (t) => t
    })
  }
  return pieces
}

/** Opens the files of the plan and checks them. `dispose` must always be called. */
async function prepare(project: Project, range: Range, masterDb: number): Promise<Prepared> {
  const plan = copyPlan(project, range, mediaById, { masterDb })
  const inputs: Input[] = []
  const dispose = (): void => inputs.splice(0).forEach((input) => input.dispose())
  const result: Prepared = { files: [], pieces: [], problems: [...plan.problems], hasSound: plan.hasSound, soundProblem: plan.soundProblem, dispose }
  if (result.problems.length > 0) return result

  try {
    const files = new Map<string, OpenFile>()
    for (const id of new Set(plan.pieces.map((p) => p.mediaId))) {
      const media = mediaById(id) as MediaItem
      try {
        files.set(id, await openFile(media, inputs))
      } catch (err) {
        result.problems.push(`${media.name} cannot be read: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    // Without every file there is nothing to compare with.
    if (result.problems.length > 0) return result
    result.files = [...files.values()]
    for (const file of result.files) {
      const problem = videoProblem(file, result.files[0])
      if (problem) result.problems.push(problem)
    }
    result.pieces = await readyPieces(project, range, plan.pieces, files, result.problems)
    if (result.hasSound) result.soundProblem ??= audioProblem(result.files)
    return result
  } catch (err) {
    dispose()
    throw err
  }
}

/** Whether the range can be rendered without re-encoding, and why not. */
export async function inspectCopy(project: Project, range: Range, settings: { masterDb: number }): Promise<CopyReport> {
  const prepared = await prepare(project, range, settings.masterDb)
  try {
    const { problems, hasSound, soundProblem, files } = prepared
    const codec = problems.length > 0 ? null : (files[0]?.video.codec ?? null)
    return { problems, hasSound, soundProblem, files: files.length, codec }
  } finally {
    prepared.dispose()
  }
}

/**
 * The time of a picture from past a cut that is copied only because pictures
 * before the cut are decoded from it: just before `limit`, in the same order,
 * on screen for less than a millisecond.
 */
export function lateTime(t: number, limit: number): number {
  return limit - 0.001 / (1 + 60 * (t - limit + TIME_ERROR))
}

/** The video packets of all pieces, in decode order, at their output times. */
async function* videoPackets(pieces: ReadyPiece[]): AsyncGenerator<EncodedPacket, void, unknown> {
  for (const [i, { file, shift, key, limit, map }] of pieces.entries()) {
    const isLast = i === pieces.length - 1
    // Packets from past the cut, held back until one before the cut needs them.
    const late: EncodedPacket[] = []
    for await (const packet of file.videoSink.packets(key)) {
      // Leading pictures of an open GOP use pictures that are not copied.
      if (packet.timestamp < key.timestamp) continue
      if (packet.timestamp + shift >= limit - TIME_ERROR) {
        // With B-frames, pictures before the cut can still follow in decode order. At the very end of the file
        // they are left out instead: better to end a couple of pictures early than on one that was cut.
        if (isLast) break
        late.push(packet)
        if (late.length >= REORDER_DEPTH) break
        continue
      }
      for (const held of late.splice(0)) yield held.clone({ timestamp: Math.max(0, lateTime(held.timestamp + shift, limit)) })
      yield packet.clone({ timestamp: Math.max(0, map(packet.timestamp + shift)) })
    }
  }
}

/** The sound packets of all pieces, one after the other, at their output times. */
async function* audioPackets(pieces: ReadyPiece[], frame: number): AsyncGenerator<EncodedPacket, void, unknown> {
  let lastEnd = -Infinity
  for (const [i, piece] of pieces.entries()) {
    const track = piece.file.audio as InputAudioTrack
    const sink = new EncodedPacketSink(track)
    const start = (await sink.getPacket(piece.src - PREROLL)) ?? (await sink.getFirstPacket())
    if (!start) continue
    const last = await sink.getPacket(Infinity, { metadataOnly: true })
    const isLast = i === pieces.length - 1
    const trimmed = !isLast && TRIMMED_CODECS.includes(track.codec as string)
    // The sound track can be longer than the picture: it has its own end to compare with.
    const open = isLast && last !== null && last.timestamp + last.duration + piece.shift <= piece.soundEnd + frame + TIME_ERROR
    let moved: number | null = null
    for await (const packet of sink.packets(start)) {
      const t = packet.timestamp + piece.shift
      const isShort = trimmed && last !== null && packet.timestamp >= last.timestamp && packet.duration < start.duration
      const duration = isShort ? start.duration : packet.duration
      if (moved === null) {
        // Already covered by the piece before.
        if (i > 0 && t < lastEnd - duration / 2) continue
        moved = i > 0 ? soundShift(t, lastEnd, duration) : 0
      }
      if (!open && t + duration / 2 >= piece.soundEnd) break
      lastEnd = t + moved + duration
      yield packet.clone({ timestamp: t + moved, duration })
    }
  }
}

/** Renders `range` to MP4 by copying the video packets of its clips; the sound is copied or encoded as asked. */
export async function exportCopy(
  project: Project,
  target: Target,
  settings: CopySettings,
  onProgress: (p: ExportProgress) => void,
  isCancelled: () => boolean,
  range: Range
): Promise<{ loudness: LoudnessResult | null }> {
  const { files, pieces, problems, hasSound, soundProblem, dispose } = await prepare(project, range, settings.masterDb)
  let mixed: Awaited<ReturnType<typeof renderSound>> | null = null
  let output: Output | null = null
  let finished = false
  try {
    if (problems.length > 0) throw new Error(`Cannot join without re-encoding. ${problems.join('. ')}`)
    if (settings.sound === 'copy' && hasSound && soundProblem) throw new Error(`The sound cannot be copied: ${soundProblem}. Choose AAC or Opus.`)
    const first = files[0]
    const codec = first.video.codec as VideoCodec
    logLine('info', `Render without re-encoding: ${codecName(codec)}, ${files.length} files, ${pieces.length} pieces, sound ${hasSound ? settings.sound : 'none'}`)

    if (hasSound && (settings.sound === 'aac' || settings.sound === 'opus')) {
      mixed = await renderSound(() => new Mixer(project, settings, range, isCancelled), settings.loudness, (f) => onProgress({ phase: 'audio', progress: f }))
    }

    output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target })
    const video = new EncodedVideoPacketSource(codec)
    output.addVideoTrack(video, { rotation: first.video.rotation, flip: first.flip })
    let copied: EncodedAudioPacketSource | null = null
    let encoded: AudioBufferSource | null = null
    if (hasSound && settings.sound === 'copy') {
      copied = new EncodedAudioPacketSource((first.audio as InputAudioTrack).codec!)
      output.addAudioTrack(copied)
    } else if (mixed) {
      const { sampleRate } = mixed.sound
      const audioCodec = settings.sound === 'opus' || !(await canEncodeAudio('aac')) ? 'opus' : 'aac'
      // Starting before 0 by the encoder's delay, as in `exportProject`.
      const delay = await encoderDelay(audioCodec, sampleRate)
      encoded = new AudioBufferSource({ codec: audioCodec, quality: QUALITY_HIGH }, { startTimestamp: -delay / sampleRate })
      output.addAudioTrack(encoded)
    }
    await output.start()

    const checkCancelled = (): void => {
      if (isCancelled()) throw new ExportCancelled()
    }
    const sounds = copied ? audioPackets(pieces, flicksToSeconds(frameFlicks(project.settings.frameRate))) : null
    let nextSound = sounds ? await sounds.next() : null
    let firstSound = true
    const reader = mixed && new SoundReader(mixed.sound)
    let audioWritten = 0
    /** Copies or encodes the sound up to `until` seconds. */
    const writeAudio = async (until: number): Promise<void> => {
      while (copied && sounds && nextSound && !nextSound.done && nextSound.value.timestamp < until) {
        checkCancelled()
        await copied.add(nextSound.value, firstSound ? { decoderConfig: first.audioConfig ?? undefined } : undefined)
        firstSound = false
        nextSound = await sounds.next()
      }
      if (!encoded || !mixed || !reader) return
      const { sampleRate, length } = mixed.sound
      const end = Math.min(length, Math.ceil(until * sampleRate))
      // One second at a time.
      while (audioWritten < end) {
        checkCancelled()
        const piece = await reader.read(Math.min(sampleRate, end - audioWritten))
        if (!piece) break
        const stalled = (): RenderStalled => new RenderStalled('audioEncoder', 0, false, `${audioWritten} samples of sound encoded`)
        await guarded(encoded.add(piece), STALL_SECONDS.frame, isCancelled, stalled)
        audioWritten += piece.length
      }
    }

    const total = flicksToSeconds(range.end - range.start)
    let firstPicture = true
    let told = -1
    for await (const packet of videoPackets(pieces)) {
      checkCancelled()
      // Keep the sound slightly ahead of the picture so the muxer can interleave.
      await writeAudio(packet.timestamp + 1)
      await video.add(packet, firstPicture ? { decoderConfig: first.videoConfig ?? undefined } : undefined)
      firstPicture = false
      const progress = Math.min(1, packet.timestamp / total)
      if (progress >= told + 0.01) {
        told = progress
        onProgress({ phase: 'video', progress })
      }
    }
    await writeAudio(Infinity)
    onProgress({ phase: 'finalizing', progress: 1 })
    video.close()
    copied?.close()
    encoded?.close()
    // Only a sound encoder can stop answering here. Without one, a large file on a slow disk can take long.
    if (encoded) {
      const stalled = (): RenderStalled => new RenderStalled('audioEncoder', 0, false, `finalizing after ${audioWritten} samples of sound encoded`)
      await guarded(output.finalize(), STALL_SECONDS.finalize, () => false, stalled)
    } else {
      await output.finalize()
    }
    finished = true
  } finally {
    if (!finished && output) await atMost(output.cancel(), 3000)
    dispose()
    if (mixed) await atMost(mixed.sound.dispose(), 2000)
  }
  return { loudness: mixed?.loudness ?? null }
}
