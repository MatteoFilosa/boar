import { ALL_FORMATS, AudioBufferSink, Input, type InputAudioTrack, type WrappedAudioBuffer } from 'mediabunny'
import { type Flicks, flicksToSeconds } from '../core/time'
import { sourceTime } from '../core/timeline'
import type { MediaItem, TimelineEvent } from '../core/types'
import { inputSource } from '../media/source'
import { StretchStream } from './stretch'

// The sound of an event for a render, decoded in order and read window by
// window: only the window is in memory, however long the event is.

/**
 * Seconds decoded before the part of a file a render needs, then dropped: the
 * first frames out of a new decoder are not whole (AAC overlaps each frame
 * with the one before it), and the sound jumped at the cuts of a clip.
 */
const PRE_ROLL = 0.2

interface OpenFile {
  input: Input
  track: InputAudioTrack | null
  /** Where the file's time starts, in seconds. */
  first: number
}

/** The files of a render, each opened once however many events play it. */
export class SoundFiles {
  private readonly files = new Map<string, Promise<OpenFile>>()

  open(media: MediaItem): Promise<OpenFile> {
    let file = this.files.get(media.id)
    if (!file) {
      file = (async () => {
        const input = new Input({ formats: ALL_FORMATS, source: inputSource(media) })
        const track = await input.getPrimaryAudioTrack()
        return { input, track, first: track ? Math.max(0, await input.getFirstTimestamp()) : 0 }
      })()
      this.files.set(media.id, file)
    }
    return file
  }

  async dispose(): Promise<void> {
    const files = [...this.files.values()]
    this.files.clear()
    for (const file of files) (await file.catch(() => null))?.input.dispose()
  }
}

/** Sound from frame `at` on, per channel. */
export interface Piece {
  at: number
  channels: Float32Array[]
}

/** Pieces in order, kept while a window can still need them. */
export class Pieces {
  private held: Piece[] = []
  private end = 0
  private done = false

  constructor(
    private readonly channels: number,
    /** The next piece, or null after the last one. */
    private readonly pull: () => Promise<Piece | null>
  ) {}

  /** Frames [from, to) per channel, silent where there is no sound. `from` never goes back. */
  async window(from: number, to: number): Promise<Float32Array<ArrayBuffer>[]> {
    while (!this.done && this.end < to) {
      const piece = await this.pull()
      if (!piece) {
        this.done = true
        break
      }
      const end = piece.at + piece.channels[0].length
      if (end <= from) continue
      this.held.push(piece)
      this.end = Math.max(this.end, end)
    }
    this.held = this.held.filter((p) => p.at + p.channels[0].length > from)
    const out = Array.from({ length: this.channels }, () => new Float32Array(to - from))
    for (const { at, channels } of this.held) {
      const a = Math.max(from, at)
      const b = Math.min(to, at + channels[0].length)
      if (b > a) for (let c = 0; c < this.channels; c++) out[c].set(channels[c].subarray(a - at, b - at), a - from)
    }
    return out
  }
}

/**
 * An event's sound between timeline times `from` and `to`, at its playback
 * rate (time-stretched, same pitch) and at the file's own sample rate.
 */
export class EventSound {
  private constructor(
    readonly sampleRate: number,
    readonly channels: number,
    /** Frames from `from` to `to`. */
    readonly length: number,
    private readonly pieces: Pieces,
    private readonly buffers: AsyncGenerator<WrappedAudioBuffer, void, unknown>
  ) {}

  /** Null when the file has no sound. */
  static async open(files: SoundFiles, media: MediaItem, ev: TimelineEvent, from: Flicks, to: Flicks): Promise<EventSound | null> {
    const { track, first } = await files.open(media)
    if (!track) return null
    const rate = track.sampleRate
    const channels = Math.min(2, Math.max(1, track.numberOfChannels))
    const seconds = flicksToSeconds(to - from)
    const start = first + flicksToSeconds(sourceTime(ev, from))
    const played = seconds * ev.rate
    const buffers = new AudioBufferSink(track).buffers(Math.max(first, start - PRE_ROLL), start + played)
    const decoded = new Pieces(channels, async () => {
      const next = await buffers.next()
      if (next.done) return null
      const { buffer, timestamp } = next.value
      return {
        at: Math.round((timestamp - start) * rate),
        channels: Array.from({ length: channels }, (_, c) => buffer.getChannelData(Math.min(c, buffer.numberOfChannels - 1)))
      }
    })
    const length = Math.max(1, Math.ceil(seconds * rate))
    if (Math.abs(ev.rate - 1) < 1e-4) return new EventSound(rate, channels, length, decoded, buffers)

    const stretch = new StretchStream(ev.rate, rate, channels)
    const input = Math.max(1, Math.ceil(played * rate))
    let fed = 0
    let at = 0
    const stretched = new Pieces(channels, async () => {
      for (;;) {
        const out = stretch.pull()
        if (out[0].length > 0) {
          const piece = { at, channels: out }
          at += out[0].length
          return piece
        }
        if (fed >= input) return null
        const to = Math.min(input, fed + rate)
        stretch.push(await decoded.window(fed, to))
        fed = to
        if (fed >= input) stretch.end()
      }
    })
    return new EventSound(rate, channels, length, stretched, buffers)
  }

  /** Frames [from, to) of the event (silent past its end). `from` never goes back. */
  async read(from: number, to: number): Promise<AudioBuffer> {
    const buffer = new AudioBuffer({ length: to - from, numberOfChannels: this.channels, sampleRate: this.sampleRate })
    const end = Math.min(to, this.length)
    if (end > from) (await this.pieces.window(from, end)).forEach((channel, c) => buffer.copyToChannel(channel, c))
    return buffer
  }

  async close(): Promise<void> {
    await this.buffers.return(undefined)
  }
}
