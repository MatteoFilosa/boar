// The level line over events in the timeline, from just under the event
// header (as recorded) to the bottom edge (nothing). On audio events it is the
// volume: 0 dB down to silence (louder goes through Audio FX › Gain or the
// track volume). On video events (clips, pictures, text, shapes) it is the
// opacity: 100 % down to transparent. Both are the event's `gain`.

import type { TrackKind } from './types'

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v))

/** Highest gain an agent can give an event (+24 dB, like add_media's volume_db). */
export const MAX_EVENT_GAIN = Math.pow(10, 24 / 20)

export const gainToDb = (gain: number): number => (gain <= 0 ? -Infinity : 20 * Math.log10(gain))

/** Linear gain of a level in dB; -60 dB and below is silence (like the mixer). */
export const dbToGain = (db: number): number => (db <= -60 ? 0 : Math.pow(10, db / 20))

/**
 * Where the gain line sits in the event body, 0 (top, 0 dB or louder) to 1
 * (bottom, silence). Square law: -6 dB is about 30 % down, -12 dB halfway,
 * -24 dB three quarters down, so the usual levels take most of the height.
 */
export const gainLineFraction = (gain: number): number => 1 - Math.sqrt(clamp01(gain))

/** The gain at a height of the line in the event body (inverse of `gainLineFraction`). */
export const gainFromLineFraction = (fraction: number): number => (1 - clamp01(fraction)) ** 2

/** "-6.0 dB", "+3.5 dB", "0.0 dB", "-inf dB". */
export function formatGain(gain: number): string {
  const db = gainToDb(gain)
  if (!Number.isFinite(db) || db <= -60) return '-inf dB'
  const rounded = Math.round(db * 10) / 10
  return `${rounded > 0 ? '+' : ''}${(rounded === 0 ? 0 : rounded).toFixed(1)} dB`
}

/** "50 %": a video event's opacity. */
export const formatOpacity = (gain: number): string => `${Math.round(clamp01(gain) * 100)} %`

/** Where the level line sits in the event body (0 top, 1 bottom): dB-like for sound, even steps for opacity. */
export const levelLineFraction = (kind: TrackKind, gain: number): number =>
  kind === 'audio' ? gainLineFraction(gain) : 1 - clamp01(gain)

/** The event gain at a height of its level line (inverse of `levelLineFraction`). */
export const levelFromLineFraction = (kind: TrackKind, fraction: number): number =>
  kind === 'audio' ? gainFromLineFraction(fraction) : 1 - clamp01(fraction)

/** The level as the user reads it: "-6.0 dB" for sound, "opacity 50 %" for pictures. */
export const formatLevel = (kind: TrackKind, gain: number): string =>
  kind === 'audio' ? formatGain(gain) : `opacity ${formatOpacity(gain)}`

// Volume envelopes: points on an audio event (source time, linear gain) drawn
// as a yellow line in its body, edited by hand (V or the event menu) or
// written by Auto Ducking. They reach +6 dB, so 0 dB sits below the level line.

/** Highest gain of an envelope point (+6 dB). */
export const ENVELOPE_MAX_GAIN = 2

/** Where an envelope point sits in the event body, 0 (top, +6 dB) to 1 (bottom, silence); 0 dB is about 30 % down. */
export const envelopeFraction = (gain: number): number => 1 - Math.sqrt(clamp01(gain / ENVELOPE_MAX_GAIN))

/** The envelope gain at a height in the event body (inverse of `envelopeFraction`). */
export const envelopeFromFraction = (fraction: number): number => ENVELOPE_MAX_GAIN * (1 - clamp01(fraction)) ** 2

/** An envelope gain kept between silence and +6 dB; levels within 0.05 dB of 0 dB snap to it. */
export function clampEnvelopeGain(gain: number): number {
  const g = Math.min(ENVELOPE_MAX_GAIN, Math.max(0, Number.isFinite(gain) ? gain : 1))
  return Math.abs(gainToDb(g)) < 0.05 ? 1 : g
}
