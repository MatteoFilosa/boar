import { create } from 'zustand'
import * as A from '../core/actions'
import { capturedAt, takeName, takePlacement } from '../core/recording'
import { useEditor } from '../core/store'
import { type Flicks, FLICKS_PER_SECOND, formatTimecode } from '../core/time'
import { describeError, logLine } from '../log'
import { pcm16, wavHeader } from '../media/wav'
import { importFiles, importPaths } from '../media/importer'
import { bridge } from '../platform'
import { getEngine } from './preview'

// Record Voice-over: the microphone is recorded while the timeline plays from
// the cursor, and the take lands on a "Voice-over" track where the user heard
// what they answered. Takes are 16-bit mono 48 kHz WAV files written by the
// main process into the app's Recordings folder as they are recorded (kept in
// memory in a plain browser).

const RATE = 48000
/** Recorded sound is written to the file about this often (seconds). */
const WRITE_EVERY = 0.5

const WORKLET = `
class BoarTakeRecorder extends AudioWorkletProcessor {
  constructor() {
    super()
    this.on = false
    this.block = new Float32Array(${RATE / 10})
    this.n = 0
    this.port.onmessage = (e) => {
      if (e.data === 'start') this.on = true
      else if (e.data === 'stop') {
        this.flush()
        this.on = false
        this.port.postMessage({ done: true })
      }
    }
  }
  flush() {
    if (this.n === 0) return
    const samples = this.block.slice(0, this.n)
    this.port.postMessage({ samples }, [samples.buffer])
    this.n = 0
  }
  process(inputs) {
    const input = inputs[0]
    if (!this.on || !input || input.length === 0) return true
    if (!this.started) {
      this.started = true
      this.port.postMessage({ first: currentTime })
    }
    const frames = input[0].length
    for (let i = 0; i < frames; i++) {
      let v = 0
      for (let c = 0; c < input.length; c++) v += input[c][i]
      this.block[this.n++] = v / input.length
      if (this.n === this.block.length) this.flush()
    }
    return true
  }
}
registerProcessor('boar-take-recorder', BoarTakeRecorder)
`

export type TakePhase = 'idle' | 'opening' | 'ready' | 'countdown' | 'recording' | 'saving'

interface TakeState {
  phase: TakePhase
  /** Microphones (after the first one was opened, with their names). */
  devices: { id: string; label: string }[]
  /** Seconds left of the count-in, or recorded so far. */
  seconds: number
  /** Why the microphone or the take failed. */
  error: string
}

export const useTake = create<TakeState>(() => ({ phase: 'idle', devices: [], seconds: 0, error: '' }))
const set = (patch: Partial<TakeState>): void => useTake.setState(patch)

interface Mic {
  stream: MediaStream
  ctx: AudioContext
  analyser: AnalyserNode
  node: AudioWorkletNode
  deviceId: string
}

let mic: Mic | null = null
let opening: Promise<Mic | null> | null = null
const meterData = new Float32Array(2048)

/** Peak level of the microphone now (linear, 0-1), for the meter. */
export function micLevel(): number {
  if (!mic) return 0
  mic.analyser.getFloatTimeDomainData(meterData)
  let peak = 0
  for (const v of meterData) peak = Math.max(peak, Math.abs(v))
  return peak
}

function micError(err: unknown): string {
  const name = err instanceof DOMException ? err.name : ''
  if (name === 'NotAllowedError' || name === 'SecurityError') return 'Boar may not use the microphone: allow it in the system privacy settings, then try again.'
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone found: plug one in, or pick another.'
  if (name === 'NotReadableError') return 'The microphone is busy or stopped working (another app may be using it).'
  return `The microphone could not be opened: ${describeError(err)}`
}

async function listDevices(): Promise<void> {
  const all = await navigator.mediaDevices.enumerateDevices().catch(() => [] as MediaDeviceInfo[])
  const inputs = all.filter((d) => d.kind === 'audioinput' && d.deviceId !== 'communications')
  set({ devices: inputs.map((d, i) => ({ id: d.deviceId === 'default' ? '' : d.deviceId, label: d.label || `Microphone ${i + 1}` })) })
}

/**
 * Opens the microphone chosen in the options (the system default when none),
 * for the meter and the next take. Opening it again with the same device does nothing.
 */
export function openMic(): Promise<Mic | null> {
  const deviceId = useEditor.getState().options.recordDevice
  if (mic && mic.deviceId === deviceId) return Promise.resolve(mic)
  if (opening) return opening
  const phase = useTake.getState().phase
  if (phase === 'recording' || phase === 'countdown' || phase === 'saving') return Promise.resolve(mic)
  closeMic()
  set({ phase: 'opening', error: '' })
  opening = (async (): Promise<Mic | null> => {
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('This window cannot record sound')
      // The voice as the microphone hears it: no echo cancelling (it would duck the voice
      // under the playback), noise suppression or automatic level. Audio FX can clean it later.
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: deviceId ? { exact: deviceId } : undefined,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: { ideal: 1 },
          sampleRate: { ideal: RATE }
        }
      })
      const ctx = new AudioContext({ sampleRate: RATE, latencyHint: 'interactive' })
      const url = URL.createObjectURL(new Blob([WORKLET], { type: 'text/javascript' }))
      try {
        await ctx.audioWorklet.addModule(url)
      } finally {
        URL.revokeObjectURL(url)
      }
      const source = ctx.createMediaStreamSource(stream)
      const analyser = ctx.createAnalyser()
      analyser.fftSize = 2048
      const node = new AudioWorkletNode(ctx, 'boar-take-recorder', { numberOfOutputs: 1 })
      // Pulled through a silent gain, so the worklet runs and nothing is heard.
      const silent = ctx.createGain()
      silent.gain.value = 0
      source.connect(analyser)
      source.connect(node)
      node.connect(silent)
      silent.connect(ctx.destination)
      await ctx.resume()
      mic = { stream, ctx, analyser, node, deviceId }
      for (const track of stream.getAudioTracks()) track.addEventListener('ended', () => void stopTake())
      set({ phase: 'ready' })
      void listDevices()
      return mic
    } catch (err) {
      set({ phase: 'idle', error: micError(err) })
      logLine('warn', `Microphone: ${describeError(err)}`)
      return null
    } finally {
      opening = null
    }
  })()
  return opening
}

/** Lets the microphone go (the window closed). */
export function closeMic(): void {
  if (!mic) return
  for (const track of mic.stream.getTracks()) track.stop()
  void mic.ctx.close().catch(() => undefined)
  mic = null
  if (useTake.getState().phase === 'ready') set({ phase: 'idle' })
}

/** The take being recorded. */
interface Take {
  name: string
  /** Main-process file id, or null in a browser (chunks kept in memory). */
  fileId: number | null
  chunks: Uint8Array<ArrayBuffer>[]
  pending: Uint8Array<ArrayBuffer>[]
  pendingBytes: number
  written: number
  writes: Promise<void>
  samples: number
  /** Timeline time of the first sample, once it arrived. */
  firstAt: Flicks | null
  done: Promise<void>
  finishDone: () => void
  stopping: boolean
}

let take: Take | null = null
let countdown: { timer: number; resolve: (go: boolean) => void } | null = null

function queueWrite(t: Take, flushAll: boolean): void {
  if (t.pendingBytes === 0 || (!flushAll && t.pendingBytes < RATE * 2 * WRITE_EVERY)) return
  const data = new Uint8Array(t.pendingBytes)
  let at = 0
  for (const part of t.pending) {
    data.set(part, at)
    at += part.length
  }
  t.pending = []
  t.pendingBytes = 0
  if (t.fileId === null || !bridge) {
    t.chunks.push(data)
    return
  }
  const position = 44 + t.written
  t.written += data.length
  const id = t.fileId
  t.writes = t.writes.then(() => bridge?.writeProxy(id, position, data))
}

function onWorkletMessage(t: Take, data: { first?: number; samples?: Float32Array; done?: boolean }): void {
  if (data.first !== undefined && mic) {
    const settings = mic.stream.getAudioTracks()[0]?.getSettings() as MediaTrackSettings & { latency?: number }
    const stamp = mic.ctx.getOutputTimestamp()
    const outputLatency = (mic.ctx.baseLatency || 0) + (mic.ctx.outputLatency || 0)
    const wall =
      stamp.contextTime && stamp.performanceTime
        ? capturedAt({
            frameTime: data.first,
            stamp: { contextTime: stamp.contextTime, performanceTime: stamp.performanceTime },
            outputLatency,
            inputLatency: settings?.latency ?? 0
          })
        : performance.now() - (mic.ctx.currentTime - data.first) * 1000 - (settings?.latency ?? 0) * 1000
    t.firstAt = getEngine().timelineTimeAt(wall)
  }
  if (data.samples) {
    t.samples += data.samples.length
    const bytes = pcm16(data.samples)
    t.pending.push(bytes)
    t.pendingBytes += bytes.length
    queueWrite(t, false)
    set({ seconds: t.samples / RATE })
  }
  if (data.done) t.finishDone()
}

/** Waits `seconds` with the count shown; false when the take was cancelled meanwhile. */
function countIn(seconds: number): Promise<boolean> {
  return new Promise((resolve) => {
    let left = seconds
    set({ phase: 'countdown', seconds: left })
    const timer = window.setInterval(() => {
      left--
      if (left > 0) return set({ seconds: left })
      window.clearInterval(timer)
      countdown = null
      resolve(true)
    }, 1000)
    countdown = { timer, resolve }
  })
}

/**
 * Starts a take: an optional count-in, then the timeline plays from the
 * cursor while the microphone records. It ends with `stopTake`, when playback
 * stops (Space) or when the window closes.
 */
export async function startTake(): Promise<void> {
  if (take || countdown) return
  const m = await openMic()
  if (!m) return
  const { options } = useEditor.getState()
  if (options.recordCountIn && !(await countIn(3))) return
  if (!mic) return
  let done!: () => void
  const t: Take = {
    name: takeName(new Date()),
    fileId: null,
    chunks: [],
    pending: [],
    pendingBytes: 0,
    written: 0,
    writes: Promise.resolve(),
    samples: 0,
    firstAt: null,
    done: new Promise<void>((resolve) => (done = resolve)),
    finishDone: () => done(),
    stopping: false
  }
  try {
    if (bridge) {
      t.fileId = await bridge.createRecording(t.name)
      // "Up to the end of the file" until the take ends: a crash still leaves a take that plays.
      const id = t.fileId
      t.writes = bridge.writeProxy(id, 0, wavHeader(1, RATE, Number.MAX_SAFE_INTEGER))
    }
  } catch (err) {
    set({ phase: 'ready', error: `The take could not be saved: ${describeError(err)}` })
    return
  }
  take = t
  mic.node.port.onmessage = (e: MessageEvent) => onWorkletMessage(t, e.data as never)
  set({ phase: 'recording', seconds: 0, error: '' })
  getEngine().playForTake(options.recordMuted)
  mic.node.port.postMessage('start')
  A.setStatus('Recording: speak along with the timeline. Space or Stop ends the take.')
}

/** Ends the take (or the count-in) and puts it on the timeline. */
export async function stopTake(): Promise<void> {
  if (countdown) {
    window.clearInterval(countdown.timer)
    countdown.resolve(false)
    countdown = null
    set({ phase: mic ? 'ready' : 'idle', seconds: 0 })
    return
  }
  const t = take
  if (!t || t.stopping) return
  t.stopping = true
  set({ phase: 'saving' })
  if (mic) {
    mic.node.port.postMessage('stop')
    // The worklet hands over what it still holds; a closed context never answers.
    await Promise.race([t.done, new Promise((resolve) => setTimeout(resolve, 1000))])
  }
  getEngine().endTake()
  queueWrite(t, true)
  take = null
  try {
    await placeTake(t)
  } catch (err) {
    set({ error: `The take could not be added: ${describeError(err)}` })
    logLine('error', `Voice-over take failed: ${describeError(err)}`)
  }
  set({ phase: mic ? 'ready' : 'idle' })
}

async function placeTake(t: Take): Promise<void> {
  const dataBytes = t.samples * 2
  const duration = Math.round((t.samples / RATE) * FLICKS_PER_SECOND)
  const placement = t.firstAt === null ? null : takePlacement(t.firstAt, duration)
  const tooShort = !placement || t.samples < RATE / 10
  let media: Promise<{ id: string } | null>
  if (t.fileId !== null && bridge) {
    const id = t.fileId
    await t.writes
    if (tooShort) {
      await bridge.abortProxy(id)
      A.setStatus('The take was too short: nothing was added')
      return
    }
    await bridge.writeProxy(id, 0, wavHeader(1, RATE, dataBytes))
    const path = await bridge.finishProxy(id)
    media = importPaths([path])[0]
  } else {
    if (tooShort) {
      A.setStatus('The take was too short: nothing was added')
      return
    }
    const file = new File([wavHeader(1, RATE, dataBytes), ...t.chunks], `${t.name}.wav`, { type: 'audio/wav' })
    media = importFiles([file])[0]
  }
  const item = await media
  if (!item || !placement) throw new Error('the recorded file could not be read')
  const { project, settings } = { project: useEditor.getState().project, settings: useEditor.getState().project.settings }
  const end = placement.start + placement.length
  const free = project.tracks.find(
    (tr) => tr.kind === 'audio' && tr.name === 'Voice-over' && !project.events.some((e) => e.trackId === tr.id && e.start < end && e.start + e.length > placement.start)
  )
  const created = A.addMediaToTimeline(item.id, placement.start, null, {
    kinds: ['audio'],
    targets: { audio: free ? free.id : { index: project.tracks.length, name: 'Voice-over' } },
    pieces: [placement]
  })
  if (created.length) A.selectEvents(created, 'replace')
  A.setStatus(`Voice-over take added at ${formatTimecode(placement.start, settings.frameRate)} (${(placement.length / FLICKS_PER_SECOND).toFixed(1)} s)`)
}

// Playback stopped (Space, Stop) ends the take; closing the window ends it and lets the microphone go.
useEditor.subscribe((s, prev) => {
  if (prev.playing && !s.playing && take && !take.stopping) void stopTake()
  if (prev.dialog?.kind === 'record' && s.dialog?.kind !== 'record') {
    void stopTake().then(() => closeMic())
  }
})
