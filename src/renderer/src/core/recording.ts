import type { Flicks } from './time'

// Voice-over recording: where a take goes on the timeline. The microphone's
// first sample was spoken while the user heard some moment of the timeline;
// the take starts there, so the voice lines up with what it answers.

/** Times read when the first sample of a take arrives. */
export interface CaptureTiming {
  /** AudioContext time of the first sample (the frame the worklet saw it at), seconds. */
  frameTime: number
  /** `getOutputTimestamp()` of the same context: context time and when it is heard (performance.now ms). */
  stamp: { contextTime: number; performanceTime: number }
  /** The context's `baseLatency` + `outputLatency`, seconds: how far the audio thread runs ahead of what is heard. */
  outputLatency: number
  /** The microphone's own latency (`MediaTrackSettings.latency`), seconds. */
  inputLatency: number
}

/**
 * When the first sample was spoken (performance.now ms): the audio thread
 * handled it `outputLatency` before its frame time is heard, and the
 * microphone delivered it `inputLatency` after it was spoken.
 */
export function capturedAt(t: CaptureTiming): number {
  const heard = t.stamp.performanceTime + (t.frameTime - t.stamp.contextTime) * 1000
  return heard - (t.outputLatency + t.inputLatency) * 1000
}

/**
 * The event of a take whose first sample belongs at timeline time
 * `firstSampleAt` (it can be before 0 when the cursor was at the start: that
 * part is skipped through the offset). Null when nothing is left.
 */
export function takePlacement(firstSampleAt: Flicks, duration: Flicks): { start: Flicks; offset: Flicks; length: Flicks } | null {
  const start = Math.max(0, Math.round(firstSampleAt))
  const offset = start - Math.round(firstSampleAt)
  const length = Math.round(duration) - offset
  return length > 0 ? { start, offset, length } : null
}

/** "Voice-over 2026-12-10 11-42-05": file name of a take, by the time it was recorded. */
export function takeName(date: Date): string {
  const two = (n: number): string => String(n).padStart(2, '0')
  return `Voice-over ${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}-${two(date.getMinutes())}-${two(date.getSeconds())}`
}
