import { FLICKS_PER_SECOND, type Flicks } from '../../core/time'
import type { ViewState } from '../../core/store'
import type { Track } from '../../core/types'
import { envelopeFraction } from '../../core/volume'

export const MARKER_BAR_H = 18
export const RULER_H = 26
export const TIMELINE_TOP_H = MARKER_BAR_H + RULER_H
export const TRACK_HEADER_W = 240
export const EVENT_HEAD_H = 15
/** Grab distance for trim edges, in px. */
export const EDGE_PX = 6
/** Grab distance for fade handles (event top corners), in px. */
export const FADE_HANDLE_PX = 7
export const FADE_ZONE_H = 12
/** Grab distance of the volume line of audio events, in px. */
export const GAIN_GRAB_PX = 4
/** Grab distance of a volume envelope point, in px. */
export const ENVELOPE_POINT_PX = 5
export const SNAP_PX = 8
/** Empty space below the last track (drop target for new tracks). */
export const TRACKS_TAIL_PX = 140

export const timeToX = (t: Flicks, view: ViewState): number =>
  (t / FLICKS_PER_SECOND) * view.pxPerSecond - view.scrollX

export const xToTime = (x: number, view: ViewState): Flicks =>
  Math.round(((x + view.scrollX) / view.pxPerSecond) * FLICKS_PER_SECOND)

export const pxToFlicks = (px: number, view: ViewState): Flicks =>
  Math.round((px / view.pxPerSecond) * FLICKS_PER_SECOND)

export const flicksToPx = (t: Flicks, view: ViewState): number => (t / FLICKS_PER_SECOND) * view.pxPerSecond

/** Header height of an event box `h` px tall. */
export const eventHeadH = (h: number): number => Math.min(EVENT_HEAD_H, Math.floor(h * 0.35))

/** Height of the body under the header, where the volume line moves. */
const gainSpan = (h: number): number => Math.max(1, h - eventHeadH(h) - 2)

/**
 * The level line (volume or opacity) of an event box `h` px tall, `fraction`
 * of the way down its body: y from the box's top edge. 0 lies on the bottom of
 * the header (as recorded, opaque), 1 near the bottom edge (silent, transparent).
 */
export const levelLineY = (h: number, fraction: number): number => eventHeadH(h) + fraction * gainSpan(h)

/**
 * Where the level line is drawn and grabbed: `levelLineY`, but at least 1 px
 * under the header, so at full level it shows just below it instead of on its edge.
 */
export const levelLineShownY = (h: number, fraction: number): number => Math.max(levelLineY(h, fraction), eventHeadH(h) + 1)

/** Height of a volume envelope at `gain` in an event box `h` px tall: y from the box's top edge (0 dB about 30 % down the body). */
export const envelopeY = (h: number, gain: number): number => levelLineY(h, envelopeFraction(gain))

/** Fraction of the body that `dy` px cover (for relative and slowed drags). */
export const gainFractionPerPx = (h: number): number => 1 / gainSpan(h)

/** The Event Pan/Crop button in the top-right corner of video events. */
export function panCropButton(eventX: number, eventW: number, eventTop: number): { x: number; y: number; size: number } | null {
  if (eventW < 64) return null
  const size = EVENT_HEAD_H - 3
  return { x: eventX + eventW - size - 12, y: eventTop + 2, size }
}

/**
 * The Event FX button: left of the Pan/Crop button on media video events, in
 * the corner on text and audio events.
 */
export function fxButton(
  eventX: number,
  eventW: number,
  eventTop: number,
  besidePanCrop: boolean
): { x: number; y: number; size: number } | null {
  if (eventW < (besidePanCrop ? 90 : 64)) return null
  const size = EVENT_HEAD_H - 3
  const right = besidePanCrop ? size + 16 : 0
  return { x: eventX + eventW - size - 12 - right, y: eventTop + 2, size }
}

export interface TrackLayout {
  track: Track
  index: number
  /** Top edge in content coordinates (before vertical scroll). */
  top: number
  height: number
}

export function layoutTracks(tracks: readonly Track[]): TrackLayout[] {
  let top = 0
  return tracks.map((track, index) => {
    const layout = { track, index, top, height: track.height }
    top += track.height
    return layout
  })
}

export const tracksHeight = (tracks: readonly Track[]): number => tracks.reduce((sum, t) => sum + t.height, 0)

export function layoutAt(layouts: TrackLayout[], contentY: number): TrackLayout | null {
  for (const l of layouts) if (contentY >= l.top && contentY < l.top + l.height) return l
  return null
}
