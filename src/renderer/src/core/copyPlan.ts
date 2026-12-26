/**
 * Render without re-encoding: clips in a row on the timeline are joined by
 * copying their video packets. This module decides whether the timeline can be
 * copied that way, says why when it cannot, and lists what to copy.
 */

import { activeFx } from './fx'
import { DEFAULT_PANCROP, type PanCropKey } from './pancrop'
import { type Flicks, formatTimecode, frameFlicks } from './time'
import { eventEnd, eventsOnTrack, mixedTracks } from './timeline'
import type { MediaItem, Project, TimelineEvent, Track } from './types'

export interface CopyPiece {
  mediaId: string
  /** Timeline times. */
  start: Flicks
  end: Flicks
  /** Source time shown at `start`. */
  offset: Flicks
}

export interface CopyPlan {
  /** What to copy, in order, one right after the other. */
  pieces: CopyPiece[]
  /** Why the picture cannot be copied, for the user (empty = it can). */
  problems: string[]
  /** Something is heard in the range. */
  hasSound: boolean
  /** Why the sound has to be mixed and encoded instead of copied, null when it can be copied. */
  soundProblem: string | null
}

type Range = { start: Flicks; end: Flicks }
type MediaOf = (id: string) => MediaItem | undefined | null

/** An event of the range, with its track. */
interface Placed {
  ev: TimelineEvent
  track: Track
}

/** The events of these tracks that are in the range for more than `half`, sorted by start. */
function eventsIn(project: Project, tracks: Track[], range: Range, half: Flicks): Placed[] {
  return tracks
    .flatMap((track) => eventsOnTrack(project, track.id).map((ev) => ({ ev, track })))
    .filter(({ ev }) => Math.min(eventEnd(ev), range.end) - Math.max(ev.start, range.start) > half)
    .sort((a, b) => a.ev.start - b.ev.start)
}

/** The video tracks that show in the picture, as the compositor picks them. */
function visibleTracks(project: Project): Track[] {
  const video = project.tracks.filter((t) => t.kind === 'video')
  const anySolo = video.some((t) => t.solo)
  return video.filter((t) => !t.muted && (!anySolo || t.solo) && t.level > 0)
}

/** The events cut to the range. A clip that goes on where the one before stops is one piece with it. */
function piecesOf(events: Placed[], range: Range, half: Flicks): CopyPiece[] {
  const pieces: CopyPiece[] = []
  for (const { ev } of events) {
    const start = Math.max(ev.start, range.start)
    const end = Math.min(eventEnd(ev), range.end)
    const offset = ev.offset + (start - ev.start)
    const last = pieces[pieces.length - 1]
    if (last && last.mediaId === ev.mediaId && Math.abs(start - last.end) <= half && Math.abs(offset - (last.offset + last.end - last.start)) <= half) {
      last.end = end
    } else {
      pieces.push({ mediaId: ev.mediaId, start, end, offset })
    }
  }
  return pieces
}

const reframes = (key: PanCropKey): boolean =>
  (['cx', 'cy', 'zoom', 'rotation', 'stretch'] as const).some((p) => Math.abs(key[p] - DEFAULT_PANCROP[p]) > 1e-6)

const nameOf = (ev: TimelineEvent, mediaOf: MediaOf): string =>
  ev.text ? 'A title' : ev.shape ? 'A shape' : (mediaOf(ev.mediaId)?.name ?? 'A file')

/** Why the picture of one event has to be encoded, null when it can be copied. */
function pictureProblem({ ev, track }: Placed, mediaOf: MediaOf, tc: string): string | null {
  if (ev.text) return `The title at ${tc} has to be drawn on the picture`
  if (ev.shape) return `The shape at ${tc} has to be drawn on the picture`
  const media = mediaOf(ev.mediaId)
  const at = `${nameOf(ev, mediaOf)} at ${tc}`
  if (!media || media.status !== 'ready') return `${at} is missing`
  if (media.kind !== 'video') return `${at} is not a video`
  if (ev.rate !== 1) return `${at} has another speed`
  if (ev.gain !== 1 || track.level !== 1) return `${at} is not fully opaque`
  if (ev.fadeIn > 0 || ev.fadeOut > 0) return `${at} has a fade`
  if (ev.transition || ev.transitionOut) return `${at} has a transition`
  if (ev.panCrop.some(reframes)) return `${at} has Pan/Crop`
  if (ev.mask) return `${at} has a mask`
  if (activeFx(ev.fx, 'video').length > 0) return `${at} has Video FX`
  return null
}

/** Why the sound has to be mixed, null when the packets of the clips can be copied. */
function soundProblemOf(
  project: Project,
  heard: Placed[],
  video: Placed[],
  videoPieces: CopyPiece[],
  range: Range,
  mediaOf: MediaOf,
  masterDb: number
): string | null {
  const half = frameFlicks(project.settings.frameRate) / 2
  if (masterDb !== 0) return 'the master volume is changed'
  const shown = new Set(video.map(({ ev }) => ev.mediaId))
  for (const { ev, track } of heard) {
    const name = nameOf(ev, mediaOf)
    if (ev.rate !== 1) return `${name} has another speed`
    if (ev.gain !== 1 || track.volumeDb !== 0 || ev.envelope.some((p) => p.gain !== 1)) return `${name} has its volume changed`
    if (track.pan !== 0) return `${name} is panned`
    if (ev.fadeIn > 0 || ev.fadeOut > 0) return `the sound of ${name} has a fade`
    if (activeFx(ev.fx, 'audio').length > 0) return `${name} has Audio FX`
    if (!shown.has(ev.mediaId)) return `${name} plays too`
  }
  let reached = range.start
  for (const { ev } of heard) {
    if (reached - Math.max(ev.start, range.start) > half) return `two sounds overlap at ${formatTimecode(ev.start, project.settings.frameRate)}`
    reached = Math.max(reached, Math.min(eventEnd(ev), range.end))
  }
  for (const piece of videoPieces) {
    const media = mediaOf(piece.mediaId)
    if (media && !media.hasAudio) return `${media.name} has no sound`
  }
  const soundPieces = piecesOf(heard, range, half)
  const sameCuts =
    soundPieces.length === videoPieces.length &&
    soundPieces.every((a, i) => {
      const v = videoPieces[i]
      return a.mediaId === v.mediaId && (['start', 'end', 'offset'] as const).every((k) => Math.abs(a[k] - v[k]) <= half)
    })
  return sameCuts ? null : 'the sound is not cut like the picture'
}

/** What a render of the range without re-encoding would copy, and what stands in its way. */
export function copyPlan(project: Project, range: Range, mediaOf: MediaOf, settings: { masterDb: number }): CopyPlan {
  const { width, height, frameRate } = project.settings
  const half = frameFlicks(frameRate) / 2
  const tc = (t: Flicks): string => formatTimecode(t, frameRate)
  const video = eventsIn(project, visibleTracks(project), range, half)
  const problems: string[] = []

  if (video.length === 0) problems.push('There is no video to copy here')

  for (const placed of video) {
    const problem = pictureProblem(placed, mediaOf, tc(placed.ev.start))
    if (problem) problems.push(problem)
  }

  for (const id of new Set(video.map(({ ev }) => ev.mediaId))) {
    const media = mediaOf(id)
    if (media?.kind !== 'video' || media.status !== 'ready') continue
    if (media.width !== width || media.height !== height) problems.push(`${media.name} is ${media.width}x${media.height}, the project is ${width}x${height}`)
  }

  // The picture has to run through the whole range, one clip at a time.
  let reached = range.start
  let furthest: TimelineEvent | null = null
  for (const { ev } of video) {
    const start = Math.max(ev.start, range.start)
    const end = Math.min(eventEnd(ev), range.end)
    if (start - reached > half) problems.push(`There is a gap at ${tc(reached)}`)
    else if (furthest && reached - start > half) problems.push(`${nameOf(furthest, mediaOf)} and ${nameOf(ev, mediaOf)} overlap at ${tc(ev.start)}`)
    if (!furthest || end > reached) {
      furthest = ev
      reached = end
    }
  }
  if (video.length > 0 && range.end - reached > half) problems.push(`The picture ends at ${tc(reached)}, before the sound`)

  const pieces = piecesOf(video, range, half)
  const heard = eventsIn(project, mixedTracks(project), range, half).filter(({ ev }) => mediaOf(ev.mediaId)?.hasAudio)
  const hasSound = heard.length > 0
  const soundProblem = hasSound ? soundProblemOf(project, heard, video, pieces, range, mediaOf, settings.masterDb) : null
  return { pieces: problems.length > 0 ? [] : pieces, problems, hasSound, soundProblem }
}

/**
 * A clip that reaches the end of its file can stop up to a frame early on the
 * timeline (lengths are rounded to whole frames). The last pictures are then
 * squeezed to fit, so none is lost. Times in seconds: those after `from` are
 * scaled so that `contentEnd` lands on `end`.
 */
export function squeezeTail(from: number, contentEnd: number, end: number): (t: number) => number {
  if (contentEnd <= end || from >= end) return (t) => t
  const scale = (end - from) / (contentEnd - from)
  return (t) => (t <= from ? t : from + (t - from) * scale)
}

/**
 * How far to move the copied sound packets of a clip so that they follow the
 * last one written without gap or overlap. A packet or more apart is a real
 * silence, which stays.
 */
export function soundShift(first: number, lastEnd: number, duration: number): number {
  return Math.abs(first - lastEnd) < duration ? lastEnd - first : 0
}
