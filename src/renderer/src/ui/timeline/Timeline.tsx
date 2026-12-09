import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ArrowDown,
  ArrowUp,
  AudioLines,
  Blend,
  BookmarkPlus,
  CircleDashed,
  Crop,
  RotateCw,
  Gauge,
  History,
  LayoutTemplate,
  Locate,
  MapPin,
  Shapes,
  Sparkles,
  TextCursorInput,
  Trash,
  Type
} from 'lucide-react'
import * as A from '../../core/actions'
import { FADE_CURVES, MAX_RATE, MIN_RATE, RATE_PRESETS, clampRate, formatRate } from '../../core/fades'
import { formatLevel, levelFromLineFraction, levelLineFraction } from '../../core/volume'
import { mediaById, useEditor } from '../../core/store'
import { eventEnd, eventsOnTrack, findSnap, isGenerated, projectEnd, snapPoints } from '../../core/timeline'
import {
  type Flicks,
  FLICKS_PER_SECOND,
  flicksToSeconds,
  formatTimecode,
  frameFlicks,
  quantizeToFrame
} from '../../core/time'
import type { Project, TimelineEvent, TrackKind } from '../../core/types'
import type { Draft } from 'immer'
import { onMediaCacheChange } from '../../media/cache'
import { importFiles, importPaths } from '../../media/importer'
import { type MediaDrag, registerMediaDrop, useMediaDrag } from '../mediaDrag'
import { type MenuEntry, openContextMenu } from '../ContextMenu'
import { fadeCurveIcon } from '../FadeCurveIcon'
import { onThemeChange } from '../themes'
import { bridge, isMac, MOD, type WindowDragItem } from '../../platform'
import { makeClipboard, clipSpan } from '../../core/clipboard'
import { finishOutside, followOutside, incomingDrag, isOutside, pasteEvents } from '../windowLink'
import { uid } from '../../core/ids'
import type { Corner } from '../../core/layouts'
import { TrackHeader, useTrackDrag } from './TrackHeader'
import { type DropPreview, type Rect, drawOverlay, drawRuler, drawTracks, transitionTags } from './draw'
import { type TransitionSide, type TransitionSpan, TRANSITIONS, dropSide, previewSpan, transitionLabel } from '../../core/transitions'
import {
  EDGE_PX,
  FADE_HANDLE_PX,
  FADE_ZONE_H,
  GAIN_GRAB_PX,
  MARKER_BAR_H,
  SNAP_PX,
  TIMELINE_TOP_H,
  TRACKS_TAIL_PX,
  type TrackLayout,
  flicksToPx,
  fxButton,
  gainFractionPerPx,
  levelLineY,
  layoutAt,
  layoutTracks,
  panCropButton,
  pxToFlicks,
  timeToX,
  tracksHeight,
  xToTime
} from './geometry'

type Zone = 'body' | 'trimL' | 'trimR' | 'fadeIn' | 'fadeOut' | 'panCrop' | 'fx' | 'gain'

/** Shift while dragging a level line: it moves this much slower, for small changes. */
const FINE_GAIN = 0.2
const LEVEL_HINTS: Record<TrackKind, string> = {
  audio: 'Volume line: drag down to lower the clip, up to raise it (Shift: fine, double-click: 0 dB)',
  video: 'Opacity line: drag down to make the clip see-through, up to make it solid again (Shift: fine, double-click: 100 %)'
}

type Hit =
  | { kind: 'event'; event: TimelineEvent; zone: Zone; layout: TrackLayout }
  /** The name tag of a transition. */
  | { kind: 'transition'; span: TransitionSpan; layout: TrackLayout }
  | { kind: 'track'; layout: TrackLayout }
  | { kind: 'empty' }

interface MoveItem {
  id: string
  start: Flicks
  end: Flicks
  trackIndex: number
}

interface TrimItem {
  id: string
  start: Flicks
  length: Flicks
  offset: Flicks
  fadeIn: Flicks
  fadeOut: Flicks
  /** Media length, Infinity for stills. */
  limit: Flicks
  rate: number
  /** The source moves with the left edge (media with a duration, and text: caption word timings). */
  slip: boolean
}

/** With Auto Ripple, what moves along with a dragged event or edge: later events and (per the mode) markers. */
interface Followers {
  events: { id: string; start: Flicks }[]
  markers: { id: string; time: Flicks }[]
}

type Drag =
  | {
      kind: 'move'
      x0: number
      y0: number
      moved: boolean
      clickTime: Flicks
      items: MoveItem[]
      anchorIndex: number
      /** Tracks as they were when the drag started (the drag can add one at the bottom). */
      layouts: TrackLayout[]
      /** Id of the track added when the events are dragged below the last track. */
      newTrackId: string
      points: Flicks[]
      ripple: Followers | null
      /** The pointer is outside the window (another editor window may take the events). */
      outside?: boolean
    }
  | {
      kind: 'trim'
      side: 'L' | 'R'
      /** Ctrl+drag: the edge changes the playback rate instead of trimming. */
      stretch: boolean
      x0: number
      y0: number
      moved: boolean
      clickTime: Flicks
      items: TrimItem[]
      edge: Flicks
      points: Flicks[]
      ripple: Followers | null
    }
  | {
      kind: 'fade'
      side: 'in' | 'out'
      x0: number
      y0: number
      moved: boolean
      clickTime: Flicks
      items: TrimItem[]
    }
  | {
      /** The level line of events (volume of sound, opacity of pictures): up and down sets their gain. */
      kind: 'gain'
      /** Sound or picture: the grabbed event's kind, the others follow only if they are the same. */
      level: TrackKind
      x0: number
      y0: number
      moved: boolean
      clickTime: Flicks
      ids: string[]
      /** Where the line is in the event body (0 top = as recorded / opaque, 1 bottom = silent / transparent). */
      fraction: number
      lastY: number
      /** Body fraction per pixel of the grabbed event. */
      perPx: number
    }
  | {
      kind: 'rubber'
      x0: number
      y0: number
      contentY0: number
      moved: boolean
      clickTime: Flicks
      base: string[]
      /** Selection tool: a click without dragging selects this event (null: empty space). */
      click?: { eventId: string | null; mode: 'replace' | 'add' | 'toggle' }
    }
  | {
      /** Dragging out a time selection on empty track space. */
      kind: 'range'
      x0: number
      y0: number
      moved: boolean
      clickTime: Flicks
      anchor: Flicks
      points: Flicks[]
    }

/** Ruler gestures: scrub the cursor handle, draw a time selection, or move one of its edges. */
type RulerDrag =
  | { kind: 'scrub' }
  | { kind: 'select'; x0: number; anchor: Flicks; moved: boolean; points: Flicks[] }
  | { kind: 'edge'; fixed: Flicks; points: Flicks[] }

const get = useEditor.getState

/** Frame-quantized and (when snapping) snapped time for a time-selection edge. */
function selectionTime(t: Flicks, points: Flicks[], freeMove: boolean): { t: Flicks; snapAt: Flicks | null } {
  const s = get()
  let time = Math.max(0, t)
  if (s.options.quantize) time = quantizeToFrame(time, s.project.settings.frameRate)
  if (s.options.snapping && !freeMove) {
    const snap = findSnap([time], points, pxToFlicks(SNAP_PX, s.view))
    if (snap) return { t: snap.at, snapAt: snap.at }
  }
  return { t: time, snapAt: null }
}

/** Menu entries for the time selection (right-click inside it). */
function timeSelectionEntries(): MenuEntry[] {
  return [
    { label: 'Split at Selection Edges', command: 'split' },
    { label: 'Delete Selection', command: 'deleteSelection' },
    { label: 'Ripple Delete Selection', command: 'rippleDelete' },
    { label: 'Trim to Selection', command: 'trimToSelection' },
    'separator',
    { label: 'Play Selection', command: 'playSelection' },
    { label: 'Select Events in Selection', command: 'selectInTimeSelection' },
    { label: 'Zoom to Selection', command: 'zoomToSelection' },
    { label: 'Render Selection...', command: 'render' },
    'separator',
    { label: 'Clear Time Selection', command: 'clearTimeSelection' }
  ]
}
const MAX_CONTENT_PX = 30_000_000

/** Pixels from an edge of the track area where dragging starts to scroll the view. */
const EDGE_ZONE = 40

/** Scroll speed, in px per frame, for a pointer `depth` px into the edge zone (or past the edge). */
const edgeSpeed = (depth: number): number => Math.min(40, 1 + depth * 0.3)

/**
 * Scrolls the timeline while a drag holds the pointer near or past an edge of
 * the track area, so events and media can be dragged to times out of view.
 * After each scroll step `move` runs again so the drag follows the new view.
 */
class EdgeScroller {
  private state: { x: number; y: number; vertical: boolean; move: () => void; until: number } | null = null
  private raf = 0

  constructor(private readonly area: () => HTMLDivElement | null) {}

  /** Pointer at (x, y) in client pixels. `holdMs`: stop unless updated again by then (HTML5 drags). */
  update(x: number, y: number, vertical: boolean, move: () => void, holdMs = Infinity): void {
    this.state = { x, y, vertical, move, until: performance.now() + holdMs }
    if (!this.raf) this.raf = requestAnimationFrame(this.tick)
  }

  stop(): void {
    this.state = null
    cancelAnimationFrame(this.raf)
    this.raf = 0
  }

  private readonly tick = (): void => {
    this.raf = 0
    const st = this.state
    const el = this.area()
    if (!st || !el) return
    if (performance.now() > st.until) {
      this.state = null
      return
    }
    const r = el.getBoundingClientRect()
    const right = r.left + el.clientWidth
    const bottom = r.top + el.clientHeight
    let dx = 0
    let dy = 0
    if (st.x < r.left + EDGE_ZONE) dx = -edgeSpeed(r.left + EDGE_ZONE - st.x)
    else if (st.x > right - EDGE_ZONE) dx = edgeSpeed(st.x - (right - EDGE_ZONE))
    if (st.vertical) {
      if (st.y < r.top + EDGE_ZONE / 2) dy = -edgeSpeed(r.top + EDGE_ZONE / 2 - st.y)
      else if (st.y > bottom - EDGE_ZONE / 2) dy = edgeSpeed(st.y - (bottom - EDGE_ZONE / 2))
    }
    const { view, project } = get()
    const maxX = MAX_CONTENT_PX - el.clientWidth
    const maxY = Math.max(0, tracksHeight(project.tracks) + TRACKS_TAIL_PX - el.clientHeight)
    const scrollX = Math.min(maxX, Math.max(0, view.scrollX + dx))
    const scrollY = Math.min(maxY, Math.max(0, view.scrollY + dy))
    if (scrollX !== view.scrollX || scrollY !== view.scrollY) {
      A.setView({ scrollX, scrollY })
      st.move()
    }
    this.raf = requestAnimationFrame(this.tick)
  }
}

/** Owns the three timeline canvases and redraws them only when something changed. */
class TimelineCanvases {
  tracksDirty = true
  overlayDirty = true
  rulerDirty = true
  width = 0
  height = 0
  drop: DropPreview | null = null
  rubber: Rect | null = null
  private raf = 0
  private readonly unsubscribe: Array<() => void> = []

  constructor(
    private readonly tracks: HTMLCanvasElement,
    private readonly overlay: HTMLCanvasElement,
    private readonly ruler: HTMLCanvasElement
  ) {
    this.unsubscribe.push(
      useEditor.subscribe((s, p) => {
        if (
          s.project !== p.project ||
          s.media !== p.media ||
          s.selection !== p.selection ||
          s.view !== p.view ||
          s.options !== p.options ||
          s.selectedTrackId !== p.selectedTrackId
        ) {
          this.tracksDirty = true
          this.rulerDirty = true
          this.overlayDirty = true
        }
        if (
          s.cursor !== p.cursor ||
          s.playing !== p.playing ||
          s.snapLine !== p.snapLine ||
          s.timeSelection !== p.timeSelection ||
          s.cutPreview !== p.cutPreview
        ) {
          this.overlayDirty = true
          this.rulerDirty = true
        }
      })
    )
    this.unsubscribe.push(onMediaCacheChange(() => (this.tracksDirty = true)))
    this.unsubscribe.push(onThemeChange(() => (this.tracksDirty = this.overlayDirty = this.rulerDirty = true)))
    this.raf = requestAnimationFrame(this.loop)
  }

  resize(width: number, height: number): void {
    const dpr = window.devicePixelRatio || 1
    this.width = width
    this.height = height
    for (const [canvas, h] of [
      [this.tracks, height],
      [this.overlay, height],
      [this.ruler, TIMELINE_TOP_H]
    ] as const) {
      canvas.width = Math.max(1, Math.round(width * dpr))
      canvas.height = Math.max(1, Math.round(h * dpr))
      canvas.style.width = `${width}px`
      canvas.style.height = `${h}px`
    }
    this.tracksDirty = this.overlayDirty = this.rulerDirty = true
  }

  private context(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D
    const dpr = window.devicePixelRatio || 1
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    return ctx
  }

  private readonly loop = (): void => {
    this.raf = requestAnimationFrame(this.loop)
    if (this.width === 0) return
    const s = get()
    if (this.tracksDirty) {
      this.tracksDirty = false
      drawTracks(this.context(this.tracks), this.width, this.height, s, layoutTracks(s.project.tracks))
    }
    if (this.overlayDirty) {
      this.overlayDirty = false
      drawOverlay(this.context(this.overlay), this.width, this.height, s, this.drop, this.rubber, layoutTracks(s.project.tracks))
    }
    if (this.rulerDirty) {
      this.rulerDirty = false
      drawRuler(this.context(this.ruler), this.width, TIMELINE_TOP_H, s)
    }
  }

  dispose(): void {
    cancelAnimationFrame(this.raf)
    for (const off of this.unsubscribe) off()
  }
}

function hitTest(x: number, y: number): Hit {
  const s = get()
  const { view } = s
  const layouts = layoutTracks(s.project.tracks)
  const contentY = y + view.scrollY
  const layout = layoutAt(layouts, contentY)
  if (!layout) return { kind: 'empty' }
  const events = eventsOnTrack(s.project, layout.track.id)
  const rowY = contentY - layout.top
  for (const tag of transitionTags(s, events, layout.top - view.scrollY, layout.height)) {
    if (x >= tag.x && x <= tag.x + tag.w && y >= tag.y && y <= tag.y + tag.h) return { kind: 'transition', span: tag.span, layout }
  }
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i]
    const ex = timeToX(event.start, view)
    const ew = flicksToPx(event.length, view)
    if (x < ex || x > ex + ew) continue
    if (rowY <= FADE_ZONE_H) {
      const fadeOutX = ex + ew - flicksToPx(event.fadeOut, view)
      const fadeInX = ex + flicksToPx(event.fadeIn, view)
      if (Math.abs(x - fadeOutX) <= FADE_HANDLE_PX) return { kind: 'event', event, zone: 'fadeOut', layout }
      if (Math.abs(x - fadeInX) <= FADE_HANDLE_PX) return { kind: 'event', event, zone: 'fadeIn', layout }
    }
    const mediaVideo = event.kind === 'video' && !isGenerated(event)
    const fx = fxButton(ex, ew, 1, mediaVideo)
    if (fx && x >= fx.x && x <= fx.x + fx.size && rowY >= fx.y && rowY <= fx.y + fx.size) {
      return { kind: 'event', event, zone: 'fx', layout }
    }
    if (mediaVideo) {
      const button = panCropButton(ex, ew, 1)
      if (button && x >= button.x && x <= button.x + button.size && rowY >= button.y && rowY <= button.y + button.size) {
        return { kind: 'event', event, zone: 'panCrop', layout }
      }
    }
    const edge = Math.min(EDGE_PX, ew / 4)
    if (x - ex <= edge) return { kind: 'event', event, zone: 'trimL', layout }
    if (ex + ew - x <= edge) return { kind: 'event', event, zone: 'trimR', layout }
    // The event box starts 1 px into the row and is 3 px shorter (see drawEvent).
    const lineY = levelLineY(layout.height - 3, levelLineFraction(event.kind, event.gain))
    if (hasLevelLine(event) && Math.abs(rowY - 1 - lineY) <= GAIN_GRAB_PX) {
      return { kind: 'event', event, zone: 'gain', layout }
    }
    return { kind: 'event', event, zone: 'body', layout }
  }
  return { kind: 'track', layout }
}

/** Events with a level line to drag: every video event (opacity), audio events with a file (volume). */
const hasLevelLine = (e: TimelineEvent): boolean => e.kind === 'video' || (!isGenerated(e) && !!mediaById(e.mediaId))

interface TransitionDrop {
  event: TimelineEvent
  side: TransitionSide
  /** Where it would play. */
  span: TransitionSpan | null
  layout: TrackLayout
}

/**
 * Where a transition dropped at (x, y) goes: on its tag, the transition there;
 * on a clip, the overlap with the clip before it, else its start or end half.
 */
function transitionDropAt(x: number, y: number, type: string): TransitionDrop | null {
  const hit = hitTest(x, y)
  const { project, view } = get()
  let event: TimelineEvent | undefined
  let side: TransitionSide = 'in'
  if (hit.kind === 'transition') {
    event = project.events.find((e) => e.id === hit.span.eventId)
    side = hit.span.side
  } else if (hit.kind === 'event') {
    const ev = hit.event
    event = ev.kind === 'video' ? ev : ev.groupId ? project.events.find((o) => o.groupId === ev.groupId && o.kind === 'video') : undefined
  }
  if (!event) return null
  const adjacency = frameFlicks(project.settings.frameRate) / 2
  const list = eventsOnTrack(project, event.trackId)
  const i = list.indexOf(event)
  if (hit.kind === 'event') side = dropSide(list, i, xToTime(x, view), adjacency)
  const trackId = event.trackId
  const layout = layoutTracks(project.tracks).find((l) => l.track.id === trackId)
  if (!layout) return null
  return { event, side, span: previewSpan(list, i, side, type, adjacency), layout }
}

const PLACES: Record<TransitionSpan['mode'], string> = {
  overlap: 'over the overlap (the whole overlap is the transition)',
  cut: 'on the cut (half before, half after)',
  in: 'at the start of the clip',
  out: 'at the end of the clip'
}

const HOVER_CURSORS: Record<Zone, string> = {
  body: 'default',
  trimL: 'col-resize',
  trimR: 'col-resize',
  fadeIn: 'nesw-resize',
  fadeOut: 'nwse-resize',
  panCrop: 'pointer',
  fx: 'pointer',
  gain: 'ns-resize'
}

/** Ctrl over an event edge: time stretch, shown as a double arrow with a wave. */
const STRETCH_CURSOR = ((): string => {
  const path = 'M2 12h4l2-3 2.7 6 2.6-6 2.7 6 2-3h4M6 8l-4 4 4 4M18 8l4 4-4 4'
  const svg =
    "<svg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 24 24' fill='none' stroke-linecap='round' stroke-linejoin='round'>" +
    `<path d='${path}' stroke='white' stroke-width='4'/><path d='${path}' stroke='black' stroke-width='1.5'/></svg>`
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}") 12 12, ew-resize`
})()

/** Ctrl+drag on an edge stretches media events; on stills and text it trims as usual. */
const isStretch = (hit: Hit, ctrl: boolean): boolean =>
  ctrl && hit.kind === 'event' && (hit.zone === 'trimL' || hit.zone === 'trimR') && A.canStretch(hit.event)

function hoverCursor(hit: Hit, ctrl: boolean): string {
  if (hit.kind === 'transition') return 'pointer'
  if (hit.kind !== 'event') return 'default'
  return isStretch(hit, ctrl) ? STRETCH_CURSOR : HOVER_CURSORS[hit.zone]
}

function trimItems(events: TimelineEvent[]): TrimItem[] {
  return events.map((o) => {
    const media = mediaById(o.mediaId)
    return {
      id: o.id,
      start: o.start,
      length: o.length,
      offset: o.offset,
      fadeIn: o.fadeIn,
      fadeOut: o.fadeOut,
      limit: !media || media.kind === 'image' ? Infinity : media.duration,
      rate: o.rate,
      slip: o.text !== null || (!!media && media.kind !== 'image')
    }
  })
}

/** The clicked event plus grouped events whose matching edge lines up with it. */
function alignedGroup(event: TimelineEvent, edge: 'start' | 'end'): TimelineEvent[] {
  const at = edge === 'start' ? event.start : eventEnd(event)
  return get().project.events.filter(
    (o) =>
      o.id === event.id ||
      (event.groupId !== null && o.groupId === event.groupId && (edge === 'start' ? o.start : eventEnd(o)) === at)
  )
}

/**
 * Auto Ripple on a drag: the events not being dragged that start at or after
 * the edit point (on the dragged events' tracks, or on every track) and, per
 * the mode, the markers after it. `points` maps each track to its edit point.
 */
function rippleFollowers(dragged: Set<string>, points: Map<string, Flicks>): Followers | null {
  const { options, project } = get()
  if (!options.autoRipple || points.size === 0) return null
  const everywhere = Math.min(...points.values())
  const all = options.rippleMode === 'all'
  const events = project.events
    .filter((e) => {
      if (dragged.has(e.id)) return false
      const at = all ? everywhere : points.get(e.trackId)
      return at !== undefined && e.start >= at
    })
    .map((e) => ({ id: e.id, start: e.start }))
  const markers =
    options.rippleMode === 'tracks' ? [] : project.markers.filter((m) => m.time >= everywhere).map((m) => ({ id: m.id, time: m.time }))
  return { events, markers }
}

/** Earliest value per track. */
function perTrack(events: TimelineEvent[], value: (e: TimelineEvent) => Flicks): Map<string, Flicks> {
  const out = new Map<string, Flicks>()
  for (const e of events) out.set(e.trackId, Math.min(out.get(e.trackId) ?? Infinity, value(e)))
  return out
}

function shiftFollowers(d: Draft<Project>, ripple: Followers, dt: Flicks): void {
  const events = new Map(ripple.events.map((f) => [f.id, f.start]))
  for (const ev of d.events) {
    const start = events.get(ev.id)
    if (start !== undefined) ev.start = Math.max(0, start + dt)
  }
  const markers = new Map(ripple.markers.map((m) => [m.id, m.time]))
  for (const m of d.markers) {
    const time = markers.get(m.id)
    if (time !== undefined) m.time = Math.max(0, time + dt)
  }
}

function beginEventDrag(
  hit: Extract<Hit, { kind: 'event' }>,
  x: number,
  y: number,
  clickTime: Flicks,
  stretch = false
): Drag | null {
  const s = get()
  const event = hit.event
  if (hit.zone === 'gain') {
    // The selected events of the same kind move together when the grabbed one is among them.
    const ids = new Set(s.selection.includes(event.id) ? s.selection : [event.id])
    return {
      kind: 'gain',
      level: event.kind,
      x0: x,
      y0: y,
      moved: false,
      clickTime,
      ids: s.project.events.filter((o) => ids.has(o.id) && o.kind === event.kind && hasLevelLine(o)).map((o) => o.id),
      fraction: levelLineFraction(event.kind, event.gain),
      lastY: y,
      perPx: gainFractionPerPx(hit.layout.height - 3)
    }
  }
  if (hit.zone === 'body') {
    if (!s.selection.includes(event.id)) return null
    const ids = new Set(s.selection)
    const layouts = layoutTracks(s.project.tracks)
    const dragged = s.project.events.filter((o) => ids.has(o.id))
    // Auto Ripple: what comes after the moved events moves with them.
    const ripple = rippleFollowers(ids, perTrack(dragged, (o) => o.start))
    const items = dragged.map((o) => ({
        id: o.id,
        start: o.start,
        end: eventEnd(o),
        trackIndex: layouts.findIndex((l) => l.track.id === o.trackId)
      }))
    return {
      kind: 'move',
      x0: x,
      y0: y,
      moved: false,
      clickTime,
      items,
      anchorIndex: hit.layout.index,
      layouts,
      newTrackId: uid(),
      points: snapPoints(s.project, s.cursor, new Set([...ids, ...(ripple?.events.map((f) => f.id) ?? [])])),
      ripple
    }
  }
  if (hit.zone === 'trimL' || hit.zone === 'trimR') {
    const side = hit.zone === 'trimL' ? 'L' : 'R'
    const members = alignedGroup(event, side === 'L' ? 'start' : 'end').filter((m) => !stretch || A.canStretch(m))
    // Auto Ripple: the events after the trimmed ones follow the change of length
    // (trimming the start keeps the event in place and pulls the rest).
    const memberIds = new Set(members.map((m) => m.id))
    const ripple = rippleFollowers(memberIds, perTrack(members, eventEnd))
    return {
      kind: 'trim',
      side,
      stretch,
      x0: x,
      y0: y,
      moved: false,
      clickTime,
      items: trimItems(members),
      edge: side === 'L' ? event.start : eventEnd(event),
      points: snapPoints(s.project, s.cursor, new Set([...memberIds, ...(ripple?.events.map((f) => f.id) ?? [])])),
      ripple
    }
  }
  const side = hit.zone === 'fadeIn' ? 'in' : 'out'
  return {
    kind: 'fade',
    side,
    x0: x,
    y0: y,
    moved: false,
    clickTime,
    items: trimItems(alignedGroup(event, side === 'in' ? 'start' : 'end'))
  }
}

/** The moved events as another editor window takes them (a copy; they stay here). */
function eventsDragItem(drag: Extract<Drag, { kind: 'move' }>): WindowDragItem | null {
  const s = get()
  const clip = makeClipboard(s.project, s.media, s.transcripts, drag.items.map((i) => i.id))
  if (clip.events.length === 0) return null
  const { start, length } = clipSpan(clip)
  return { id: 'clip', clip, length, anchorTrackId: drag.layouts[drag.anchorIndex]?.track.id, grab: Math.max(0, drag.clickTime - start) }
}

/** Moves the level line to pointer height `y` (relative to where it was grabbed). */
function applyGainDrag(drag: Extract<Drag, { kind: 'gain' }>, y: number, fine: boolean): void {
  drag.fraction = Math.min(1, Math.max(0, drag.fraction + (y - drag.lastY) * drag.perPx * (fine ? FINE_GAIN : 1)))
  drag.lastY = y
  const gain = levelFromLineFraction(drag.level, drag.fraction)
  const ids = new Set(drag.ids)
  A.updateGesture((d) => {
    for (const ev of d.events) if (ids.has(ev.id)) ev.gain = gain
  })
  const count = drag.ids.length > 1 ? ` on ${drag.ids.length} events` : ''
  const level = drag.level === 'audio' ? `Volume ${formatLevel('audio', gain)}` : `Opacity ${formatLevel('video', gain).replace(/^opacity /, '')}`
  A.setStatus(`${level}${count} · Shift: fine · double-click: ${drag.level === 'audio' ? '0 dB' : '100 %'}`)
}

function applyDrag(drag: Exclude<Drag, { kind: 'rubber' | 'range' | 'gain' }>, x: number, y: number, freeMove: boolean): void {
  const s = get()
  const { view, options } = s
  const frameRate = s.project.settings.frameRate
  const snapThreshold = pxToFlicks(SNAP_PX, view)

  // Deltas are measured in time, not pixels: the view can scroll during the drag.
  if (drag.kind === 'move') {
    let dt = xToTime(x, view) - drag.clickTime
    if (options.quantize) dt = quantizeToFrame(dt, frameRate)
    const minStart = Math.min(...drag.items.map((i) => i.start))
    dt = Math.max(dt, -minStart)
    let snapAt: Flicks | null = null
    if (options.snapping && !freeMove) {
      const edges = drag.items.flatMap((i) => [i.start + dt, i.end + dt])
      const snap = findSnap(edges, drag.points, snapThreshold)
      if (snap && dt + snap.delta >= -minStart) {
        dt += snap.delta
        snapAt = snap.at
      }
    }
    const layouts = drag.layouts
    const contentY = y + view.scrollY
    const over = layoutAt(layouts, contentY)
    const anchor = layouts[drag.anchorIndex]
    // Vertical moves count tracks of the dragged event's kind (video among video
    // tracks, audio among audio tracks); grouped events of the other kind stay
    // on their track, so a clip with its sound can move to another video track.
    // Below the last track a new track of that kind is added for the events.
    const sameKind = anchor ? layouts.filter((l) => l.track.kind === anchor.track.kind) : []
    const ordinal = (index: number): number => sameKind.findIndex((l) => l.index === index)
    const below = !!anchor && layouts.length > 0 && contentY >= tracksHeight(layouts.map((l) => l.track))
    let dOrd = 0
    if (anchor && over && over.track.kind === anchor.track.kind) dOrd = ordinal(over.index) - ordinal(drag.anchorIndex)
    else if (below) dOrd = sameKind.length - ordinal(drag.anchorIndex)
    /** Same-kind track `n` places from the first one; one past the last is the new track. */
    const trackAt = (n: number): string | undefined => (n === sameKind.length && below ? drag.newTrackId : sameKind[n]?.track.id)
    if (
      dOrd !== 0 &&
      !drag.items.every((i) => {
        const from = layouts[i.trackIndex]
        if (!from || from.track.kind !== anchor?.track.kind) return true
        return trackAt(ordinal(i.trackIndex) + dOrd) !== undefined
      })
    ) {
      dOrd = 0
    }
    A.updateGesture((d) => {
      let added = false
      for (const item of drag.items) {
        const ev = d.events.find((o) => o.id === item.id)
        if (!ev) continue
        ev.start = item.start + dt
        const from = layouts[item.trackIndex]
        if (!from) continue
        const target = from.track.kind === anchor?.track.kind ? trackAt(ordinal(item.trackIndex) + dOrd) : from.track.id
        if (target === drag.newTrackId && !added) {
          A.insertTrack(d, from.track.kind, d.tracks.length, drag.newTrackId)
          added = true
        }
        if (target) ev.trackId = target
      }
      if (drag.ripple) shiftFollowers(d, drag.ripple, dt)
    })
    useEditor.setState({ snapLine: snapAt })
    return
  }

  if (drag.kind === 'trim') {
    let dt = xToTime(x, view) - drag.clickTime
    if (options.quantize) dt = quantizeToFrame(dt, frameRate)
    const frame = frameFlicks(frameRate)
    // With ripple the start of a trimmed (or stretched) event stays put.
    const keepStart = drag.side === 'L' && drag.ripple !== null
    let lo = -Infinity
    let hi = Infinity
    for (const i of drag.items) {
      if (drag.stretch) {
        // The event keeps the same source range: its length sets the rate.
        const source = i.length * i.rate
        const minLength = Math.max(frame, source / MAX_RATE)
        const maxLength = source / MIN_RATE
        if (drag.side === 'L') {
          lo = Math.max(lo, keepStart ? -Infinity : -i.start, i.length - maxLength)
          hi = Math.min(hi, i.length - minLength)
        } else {
          lo = Math.max(lo, minLength - i.length)
          hi = Math.min(hi, maxLength - i.length)
        }
        continue
      }
      if (drag.side === 'L') {
        if (!keepStart) lo = Math.max(lo, -i.start)
        if (i.limit !== Infinity) lo = Math.max(lo, -i.offset / i.rate)
        hi = Math.min(hi, i.length - frame)
      } else {
        lo = Math.max(lo, frame - i.length)
        if (i.limit !== Infinity) hi = Math.min(hi, (i.limit - i.offset) / i.rate - i.length)
      }
    }
    lo = Math.ceil(lo)
    hi = Math.floor(hi)
    if (lo > hi) return
    let snapAt: Flicks | null = null
    if (options.snapping && !freeMove) {
      // A ripple trim of the start moves the end of the event instead: that is what snaps.
      const first = drag.items[0]
      const sign = keepStart ? -1 : 1
      const snap = findSnap([keepStart ? first.start + first.length - dt : drag.edge + dt], drag.points, snapThreshold)
      if (snap && dt + sign * snap.delta >= lo && dt + sign * snap.delta <= hi) {
        dt += sign * snap.delta
        snapAt = snap.at
      }
    }
    dt = Math.min(hi, Math.max(lo, dt))
    A.updateGesture((d) => {
      for (const i of drag.items) {
        const ev = d.events.find((o) => o.id === i.id)
        if (!ev) continue
        if (drag.side === 'L') {
          if (!keepStart) ev.start = i.start + dt
          ev.length = i.length - dt
          if (!drag.stretch && i.slip) ev.offset = i.offset + Math.round(dt * i.rate)
        } else {
          ev.length = i.length + dt
        }
        if (drag.stretch) ev.rate = clampRate((i.rate * i.length) / ev.length)
        ev.fadeIn = Math.min(i.fadeIn, ev.length)
        ev.fadeOut = Math.min(i.fadeOut, ev.length - ev.fadeIn)
      }
      if (drag.ripple) shiftFollowers(d, drag.ripple, drag.side === 'L' ? -dt : dt)
    })
    useEditor.setState({ snapLine: snapAt })
    const first = drag.items[0]
    if (drag.stretch && first) {
      const length = drag.side === 'L' ? first.length - dt : first.length + dt
      A.setStatus(`Playback rate ${formatRate((first.rate * first.length) / length)} (${MOD}+drag)`)
    }
    return
  }

  const t = xToTime(x, view)
  A.updateGesture((d) => {
    for (const i of drag.items) {
      const ev = d.events.find((o) => o.id === i.id)
      if (!ev) continue
      if (drag.side === 'in') {
        let f = Math.min(i.length - i.fadeOut, Math.max(0, t - i.start))
        if (options.quantize) f = Math.min(i.length - i.fadeOut, quantizeToFrame(f, frameRate))
        ev.fadeIn = f
      } else {
        let f = Math.min(i.length - i.fadeIn, Math.max(0, i.start + i.length - t))
        if (options.quantize) f = Math.min(i.length - i.fadeIn, quantizeToFrame(f, frameRate))
        ev.fadeOut = f
      }
    }
  })
  const first = drag.items[0]
  const ev = first && get().project.events.find((o) => o.id === first.id)
  if (ev) A.setStatus(`Fade ${drag.side}: ${flicksToSeconds(drag.side === 'in' ? ev.fadeIn : ev.fadeOut).toFixed(2)} s · right-click the fade for its curve`)
}

/** Event-specific tools: text, Pan/Crop, mask and the FX windows (also for a grouped partner). */
function eventToolEntries(ev: TimelineEvent): MenuEntry[] {
  const entries: MenuEntry[] = []
  const partner = (kind: 'video' | 'audio'): boolean =>
    ev.kind === kind || (ev.groupId !== null && get().project.events.some((o) => o.groupId === ev.groupId && o.kind === kind))
  if (ev.text) entries.push({ label: 'Edit Text...', icon: TextCursorInput, run: () => A.openTextEditor(ev.id) })
  if (ev.shape) entries.push({ label: 'Edit Shape...', icon: Shapes, run: () => A.openShapeEditor(ev.id) })
  if (ev.text?.words) {
    entries.push(
      { label: 'Highlight Key Words', command: 'highlightKeywords' },
      { label: 'Add Emoji', command: 'addEmoji' },
      { label: 'Translate Captions...', run: () => A.openDialog({ kind: 'translate', trackId: ev.trackId }) }
    )
  }
  if (ev.kind === 'video' && !isGenerated(ev)) entries.push({ label: 'Event Pan/Crop...', icon: Crop, run: () => A.openPanCrop(ev.id) })
  if (partner('video')) entries.push({ label: 'Video FX...', icon: Sparkles, run: () => A.openFxWindow('video', ev.id) })
  if (partner('audio')) entries.push({ label: 'Audio FX...', icon: AudioLines, run: () => A.openFxWindow('audio', ev.id) })
  if (ev.kind === 'video') entries.push({ label: 'Event Mask...', icon: CircleDashed, run: () => A.openMaskEditor(ev.id) })
  // Also in the time selection's menu: the clip under the pointer is reversed.
  if (A.canStretch(ev)) {
    const reversed = !!mediaById(ev.mediaId)?.reverseOf
    entries.push({ label: reversed ? 'Reverse (play forward again)' : 'Reverse (play backwards)', icon: History, command: 'reverse' })
  }
  if (partner('video')) {
    entries.push(
      { label: 'Transition In...', icon: Blend, run: () => A.openTransitionWindow(ev.id, 'in') },
      { label: 'Transition Out...', icon: Blend, run: () => A.openTransitionWindow(ev.id, 'out') }
    )
  }
  if (partner('audio')) entries.push({ label: 'Remove Silences...', command: 'removeSilences' })
  if (ev.kind === 'audio') entries.push({ label: 'Save as Sound Effect...', icon: BookmarkPlus, run: () => A.openSaveSoundEffect(ev.id) })
  return entries
}

/** Layout submenu for vertical videos: blurred background, split screen, picture in picture. */
function layoutEntry(): MenuEntry {
  const ids = (): string[] => get().selection
  const corner = (label: string, c: Corner): MenuEntry => ({ label, run: () => A.pictureInPicture(ids(), c) })
  return {
    label: 'Layout',
    icon: LayoutTemplate,
    submenu: [
      { label: 'Blurred Background', command: 'blurredBackground' },
      { label: 'Split Screen (select 2 clips)', command: 'splitScreen' },
      'separator',
      { header: 'Picture in picture' },
      corner('Top Right', 'topRight'),
      corner('Top Left', 'topLeft'),
      corner('Bottom Right', 'bottomRight'),
      corner('Bottom Left', 'bottomLeft')
    ]
  }
}

/** Rotate submenu for video, image and text events (the preview also rotates from just outside a corner). */
function rotateEntry(): MenuEntry {
  return {
    label: 'Rotate',
    icon: RotateCw,
    submenu: [
      { label: '90° Clockwise', command: 'rotateClockwise' },
      { label: '90° Counterclockwise', command: 'rotateCounterclockwise' },
      { label: 'Reset Rotation', command: 'resetRotation' },
      'separator',
      { label: 'Tip: drag just outside a corner in the preview', disabled: true }
    ]
  }
}

/** The fade whose region (from the event edge to the fade handle) contains timeline time `at`. */
function fadeSideAt(ev: TimelineEvent, at: Flicks): 'in' | 'out' | null {
  if (ev.fadeIn > 0 && at - ev.start <= ev.fadeIn) return 'in'
  if (ev.fadeOut > 0 && eventEnd(ev) - at <= ev.fadeOut) return 'out'
  return null
}

/** The selected events when `ev` is one of them, else just `ev`. */
function targetIds(ev: TimelineEvent): string[] {
  const selection = get().selection
  return selection.includes(ev.id) ? selection : [ev.id]
}

/** Fade Type submenu: the curve of the fade in or out (Fast, Linear, Slow, Smooth, Sharp). */
function fadeTypeEntry(ev: TimelineEvent, side: 'in' | 'out', label: string): MenuEntry {
  const current = side === 'in' ? ev.fadeInCurve : ev.fadeOutCurve
  return {
    label,
    icon: fadeCurveIcon(current, side),
    submenu: FADE_CURVES.map((c) => ({
      label: c.label,
      icon: fadeCurveIcon(c.id, side),
      selected: c.id === current,
      run: () => A.setFadeCurve(targetIds(ev), side, c.id)
    }))
  }
}

/** Playback Rate submenu: speed presets (Ctrl+drag an edge sets any rate in between). */
function playbackRateEntry(ev: TimelineEvent): MenuEntry {
  const isRate = (r: number): boolean => Math.abs(ev.rate - r) < 1e-3
  const submenu: MenuEntry[] = RATE_PRESETS.map((r) => ({
    label: r === 1 ? `${formatRate(r)} (normal)` : `${formatRate(r)} ${r < 1 ? '(slower)' : '(faster)'}`,
    checked: isRate(r),
    run: () => A.setPlaybackRate(targetIds(ev), r)
  }))
  if (!RATE_PRESETS.some(isRate)) submenu.unshift({ header: `Current ${formatRate(ev.rate)}` }, 'separator')
  submenu.push('separator', { label: `Tip: ${MOD}+drag an edge for any speed`, disabled: true })
  return { label: 'Playback Rate', icon: Gauge, submenu }
}

/** Right-click menu for an event, a track or the empty area. */
function contextEntries(hit: Hit, at: Flicks): MenuEntry[] {
  if (hit.kind === 'transition') {
    const { eventId, side, type } = hit.span
    return [
      { header: transitionLabel(type) },
      { label: 'Transition...', icon: Blend, run: () => A.openTransitionWindow(eventId, side) },
      {
        label: 'Change To',
        submenu: TRANSITIONS.map((t) => ({ label: t.label, disabled: t.type === type, run: () => A.setTransition([eventId], t.type, undefined, side) }))
      },
      'separator',
      { label: 'Remove Transition', icon: Trash, danger: true, run: () => A.setTransition([eventId], null, undefined, side) }
    ]
  }
  const range = get().timeSelection
  if (range && at >= range.start && at <= range.end) {
    // Inside the time selection: on an event the edits apply to that event (and
    // its group), on empty space to every track.
    const entries = timeSelectionEntries()
    if (hit.kind === 'event') {
      const ev = hit.event
      if (!get().selection.includes(ev.id)) A.selectEvents([ev.id], 'replace')
      entries.push('separator', ...eventToolEntries(ev))
    } else {
      A.clearSelection()
    }
    return entries
  }
  if (hit.kind === 'event') {
    const ev = hit.event
    if (!get().selection.includes(ev.id)) A.selectEvents([ev.id], 'replace')
    // Right-click inside a fade: its curve comes first.
    const fadeSide = fadeSideAt(ev, at)
    const entries: MenuEntry[] = fadeSide ? [fadeTypeEntry(ev, fadeSide, 'Fade Type'), 'separator'] : []
    entries.push(
      { label: 'Cut', command: 'cut' },
      { label: 'Copy', command: 'copy' },
      { label: 'Paste', command: 'paste' },
      { label: 'Paste Event Attributes', command: 'pasteAttributes', disabled: !A.hasCopiedEvents() },
      { label: 'Selectively Paste Event Attributes...', command: 'pasteAttributesSelective', disabled: !A.hasCopiedEvents() },
      'separator',
      { label: 'Split', command: 'split' },
      { label: 'Delete', command: 'deleteSelection' },
      { label: 'Ripple Delete', command: 'rippleDelete' },
      'separator',
      ...eventToolEntries(ev)
    )
    if (ev.kind === 'video' && !isGenerated(ev)) {
      entries.push({ label: 'Fill Frame', command: 'fillFrame' }, { label: 'Fit Frame', command: 'fitFrame' }, layoutEntry())
    }
    if (ev.kind === 'video') entries.push(rotateEntry())
    if (A.canStretch(ev)) entries.push(playbackRateEntry(ev))
    entries.push('separator')
    if (!fadeSide && ev.fadeIn > 0) entries.push(fadeTypeEntry(ev, 'in', 'Fade In Type'))
    if (!fadeSide && ev.fadeOut > 0) entries.push(fadeTypeEntry(ev, 'out', 'Fade Out Type'))
    const ids = new Set(get().selection)
    const anyFade = get().project.events.some((o) => ids.has(o.id) && (o.fadeIn > 0 || o.fadeOut > 0))
    entries.push(
      { label: 'Remove Fades', command: 'removeFades', disabled: !anyFade },
      'separator',
      { label: 'Group Selected Events', command: 'group' },
      { label: 'Remove from Group', command: 'ungroup' }
    )
    return entries
  }
  const entries: MenuEntry[] = [
    { label: 'Paste at Cursor', command: 'paste' },
    { label: 'Insert Text Here', icon: Type, run: () => A.addTextEvent('title', at, hit.kind === 'track' ? hit.layout.track.id : null) },
    'separator',
    { label: 'Insert Video Track', command: 'addVideoTrack' },
    { label: 'Insert Audio Track', command: 'addAudioTrack' }
  ]
  if (hit.kind === 'track') {
    const trackId = hit.layout.track.id
    const index = hit.layout.index
    const count = get().project.tracks.length
    entries.push(
      'separator',
      { label: 'Move Track Up', icon: ArrowUp, disabled: index === 0, run: () => A.moveTrack(trackId, index - 1) },
      { label: 'Move Track Down', icon: ArrowDown, disabled: index >= count - 1, run: () => A.moveTrack(trackId, index + 1) },
      { label: 'Delete Track', icon: Trash, danger: true, run: () => A.removeTrack(trackId) }
    )
  }
  return entries
}

function TrackDropLine(): React.JSX.Element | null {
  const lineY = useTrackDrag((s) => s.lineY)
  return lineY === null ? null : <div className="th-drop-line" style={{ top: lineY - 1 }} />
}

function CursorTimecode(): React.JSX.Element {
  const cursor = useEditor((s) => s.cursor)
  const rate = useEditor((s) => s.project.settings.frameRate)
  return <div className="tl-timecode">{formatTimecode(cursor, rate)}</div>
}

export function Timeline(): React.JSX.Element {
  const tracks = useEditor((s) => s.project.tracks)
  const view = useEditor((s) => s.view)
  const end = useEditor((s) => projectEnd(s.project))
  const scrollRef = useRef<HTMLDivElement>(null)
  const tracksRef = useRef<HTMLCanvasElement>(null)
  const overlayRef = useRef<HTMLCanvasElement>(null)
  const rulerRef = useRef<HTMLCanvasElement>(null)
  const canvasesRef = useRef<TimelineCanvases | null>(null)
  const dragRef = useRef<Drag | null>(null)
  const rulerDragRef = useRef<RulerDrag | null>(null)
  /** Last pointer position over the tracks (null when outside), for cursor updates on Ctrl. */
  const hoverRef = useRef<{ x: number; y: number } | null>(null)
  /** The pointer is over a volume line (its hint shows once when it gets there). */
  const hoverGainRef = useRef(false)
  const rootRef = useRef<HTMLDivElement>(null)
  const edgeRef = useRef<EdgeScroller | null>(null)
  if (!edgeRef.current) edgeRef.current = new EdgeScroller(() => scrollRef.current)
  const edge = edgeRef.current
  const [size, setSize] = useState({ width: 800, height: 300 })

  useEffect(() => () => edgeRef.current?.stop(), [])

  // Pressing or releasing Ctrl over an event edge switches between the trim and stretch cursors.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const canvas = overlayRef.current
      const at = hoverRef.current
      if ((e.key !== 'Control' && e.key !== 'Meta') || !canvas || !at || dragRef.current) return
      canvas.style.cursor = hoverCursor(hitTest(at.x, at.y), e.type === 'keydown')
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('keyup', onKey)
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKey)
    }
  }, [])

  useEffect(() => {
    const canvases = new TimelineCanvases(tracksRef.current!, overlayRef.current!, rulerRef.current!)
    canvasesRef.current = canvases
    const el = scrollRef.current!
    const observer = new ResizeObserver(() => {
      const width = el.clientWidth
      const height = el.clientHeight
      A.timelineViewport.width = width
      A.timelineViewport.height = height
      setSize({ width, height })
      canvases.resize(width, height)
    })
    observer.observe(el)
    return () => {
      observer.disconnect()
      canvases.dispose()
      canvasesRef.current = null
    }
  }, [])

  // The store owns the scroll position (zoom changes it); mirror it into the DOM.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    if (Math.abs(el.scrollLeft - view.scrollX) > 1) el.scrollLeft = view.scrollX
    if (Math.abs(el.scrollTop - view.scrollY) > 1) el.scrollTop = view.scrollY
  }, [view.scrollX, view.scrollY, view.pxPerSecond])

  // Keep the cursor visible while playing, or when moved off screen by the keyboard.
  useEffect(
    () =>
      useEditor.subscribe((s, p) => {
        if (s.cursor === p.cursor || dragRef.current || rulerDragRef.current) return
        const width = A.timelineViewport.width
        const x = (s.cursor / FLICKS_PER_SECOND) * s.view.pxPerSecond - s.view.scrollX
        if (s.playing ? x > width - 20 || x < 0 : x > width || x < 0) {
          const target = s.playing ? x + s.view.scrollX - 40 : x + s.view.scrollX - width / 2
          A.setView({ scrollX: Math.max(0, target) })
        }
      }),
    []
  )

  // Wheel: zoom (default), Ctrl = horizontal scroll, Shift = vertical scroll.
  // Zooming keeps the cursor where it is; at the mouse when the cursor is out of view.
  useEffect(() => {
    const canvas = overlayRef.current!
    const onWheel = (e: WheelEvent): void => {
      e.preventDefault()
      const el = scrollRef.current
      if (!el) return
      const rect = canvas.getBoundingClientRect()
      const delta = e.deltaMode === 1 ? e.deltaY * 32 : e.deltaY
      const { cursor, view } = get()
      const cursorX = timeToX(cursor, view)
      const anchor = cursorX >= 0 && cursorX <= rect.width ? cursorX : e.clientX - rect.left
      if (isMac && e.ctrlKey) A.zoomAround(Math.exp(-delta / 100), anchor)
      else if (isMac ? e.metaKey : e.ctrlKey) el.scrollLeft += delta
      else if (e.shiftKey) el.scrollTop += delta
      else if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) el.scrollLeft += e.deltaX
      else A.zoomAround(delta < 0 ? 1.25 : 1 / 1.25, anchor)
    }
    canvas.addEventListener('wheel', onWheel, { passive: false })
    return () => canvas.removeEventListener('wheel', onWheel)
  }, [])

  // Media dragged from Project Media.
  useEffect(() => {
    const inside = (cx: number, cy: number): DOMRect | null => {
      const canvas = overlayRef.current
      if (!canvas) return null
      const r = canvas.getBoundingClientRect()
      return cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom ? r : null
    }
    const offDrop = registerMediaDrop((mediaId, cx, cy) => {
      const r = inside(cx, cy)
      if (!r) return false
      const s = get()
      const layout = layoutAt(layoutTracks(s.project.tracks), cy - r.top + s.view.scrollY)
      const at = xToTime(cx - r.left, s.view)
      if (mediaId.startsWith('tr:')) {
        const target = transitionDropAt(cx - r.left, cy - r.top, mediaId.slice(3))
        if (!target) {
          A.setStatus('Drop the transition on a clip: its start, its end, or where two clips overlap')
          return true
        }
        const ids = s.selection.length > 1 && s.selection.includes(target.event.id) ? s.selection : [target.event.id]
        A.setTransition(ids, mediaId.slice(3), undefined, target.side)
        return true
      }
      if (mediaId.startsWith('fx:')) {
        // An effect dropped on an event goes to it (and to the rest of the selection when it is selected).
        const hit = hitTest(cx - r.left, cy - r.top)
        if (hit.kind !== 'event') {
          A.setStatus('Drop the effect on an event')
          return true
        }
        const ids = s.selection.includes(hit.event.id) ? s.selection : [hit.event.id]
        A.addFx(ids, mediaId.slice(3))
        return true
      }
      if (mediaId === 'clip') {
        // Events dragged from another editor window: the grabbed one goes to the track under the pointer.
        const item = incomingDrag()
        if (item?.clip) {
          const anchor = layout && item.anchorTrackId ? { trackId: item.anchorTrackId, to: layout.track.id } : undefined
          pasteEvents({ at: at - (item.grab ?? 0), anchor }, item.clip)
        }
        return true
      }
      if (mediaId.startsWith('path:')) {
        // A file from the Explorer tab: import it, then place it where it was dropped.
        const target = layout ? layout.track.id : 'new'
        void importPaths([mediaId.slice(5)])[0].then((media) => media && A.addMediaToTimeline(media.id, at, target))
        return true
      }
      if (mediaId.startsWith('text:')) A.addTextEvent(mediaId.slice(5), at, layout?.track.id ?? null)
      else if (mediaId.startsWith('shape:')) A.addShapeEvent(mediaId.slice(6), at, layout?.track.id ?? null)
      else A.addMediaToTimeline(mediaId, at, layout ? layout.track.id : 'new')
      return true
    })
    let dropPlace = ''
    const showDrop = (drag: MediaDrag | null): void => {
      const canvases = canvasesRef.current
      if (!canvases) return
      let preview: DropPreview | null = null
      const r = drag ? inside(drag.x, drag.y) : null
      if (drag && r) {
        const s = get()
        const media = mediaById(drag.mediaId)
        const y = drag.y - r.top + s.view.scrollY
        const layout = layoutAt(layoutTracks(s.project.tracks), y)
        if (drag.mediaId.startsWith('tr:')) {
          // The part of the clip the transition would cover.
          const target = transitionDropAt(drag.x - r.left, drag.y - r.top, drag.mediaId.slice(3))
          canvases.drop = target?.span
            ? {
                x: timeToX(target.span.start, s.view),
                width: flicksToPx(target.span.end - target.span.start, s.view),
                rowTop: target.layout.top - s.view.scrollY,
                rowHeight: target.layout.height
              }
            : null
          const place = target?.span ? `${transitionLabel(target.span.type)} ${PLACES[target.span.mode]}` : ''
          if (place && place !== dropPlace) A.setStatus(place)
          dropPlace = place
          canvases.overlayDirty = true
          return
        }
        if (drag.mediaId.startsWith('fx:')) {
          canvases.drop = null
          canvases.overlayDirty = true
          return
        }
        // A drag from another window says how long it is.
        const external = incomingDrag()?.id === drag.mediaId ? incomingDrag() : null
        const length = external
          ? external.length
          : drag.mediaId.startsWith('path:')
          ? 0
          : drag.mediaId.startsWith('text:')
          ? A.TEXT_DEFAULT_LENGTH
          : drag.mediaId.startsWith('shape:')
          ? A.SHAPE_DEFAULT_LENGTH
          : media
            ? media.kind === 'image'
              ? A.IMAGE_DEFAULT_LENGTH
              : media.duration
            : 0
        preview = {
          x: drag.x - r.left - flicksToPx(external?.grab ?? 0, s.view),
          width: flicksToPx(length, s.view),
          rowTop: (layout ? layout.top : tracksHeight(s.project.tracks)) - s.view.scrollY,
          rowHeight: layout ? layout.height : 70
        }
      }
      canvases.drop = preview
      canvases.overlayDirty = true
    }
    // Over the timeline (headers and ruler included), the edges scroll it, once
    // the media has been over the tracks: crossing the headers on the way in does not.
    let armed = false
    const overTimeline = (cx: number, cy: number): boolean => {
      const r = rootRef.current?.getBoundingClientRect()
      return !!r && cx >= r.left && cx <= r.right && cy >= r.top && cy <= r.bottom
    }
    const offPreview = useMediaDrag.subscribe(({ drag }) => {
      showDrop(drag)
      if (!drag) {
        armed = false
        edge.stop()
        return
      }
      if (inside(drag.x, drag.y)) armed = true
      if (armed && overTimeline(drag.x, drag.y)) edge.update(drag.x, drag.y, true, () => showDrop(useMediaDrag.getState().drag))
      else edge.stop()
    })
    return () => {
      offDrop()
      offPreview()
    }
  }, [edge])

  const local = (e: { clientX: number; clientY: number }): { x: number; y: number } => {
    const r = overlayRef.current!.getBoundingClientRect()
    return { x: e.clientX - r.left, y: e.clientY - r.top }
  }

  const onPointerDown = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    if (e.button !== 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const { x, y } = local(e)
    const s = get()
    const clickTime = xToTime(x, s.view)
    const hit = hitTest(x, y)
    const additive = e.ctrlKey || e.metaKey
    if (hit.kind === 'transition') {
      A.selectEvents([hit.span.eventId], 'replace')
      A.openTransitionWindow(hit.span.eventId, hit.span.side)
      return
    }
    if (hit.kind === 'event' && hit.zone === 'panCrop') {
      A.selectEvents([hit.event.id], 'replace')
      A.openPanCrop(hit.event.id)
      return
    }
    if (hit.kind === 'event' && hit.zone === 'fx') {
      A.selectEvents([hit.event.id], 'replace')
      A.openFxWindow(hit.event.kind, hit.event.id)
      return
    }
    if (s.editTool === 'select') {
      // Selection tool: a drag anywhere, events included, draws the selection
      // rectangle; nothing moves or trims. Shift adds, Ctrl toggles.
      A.selectTrack(null)
      const mode = additive ? 'toggle' : e.shiftKey ? 'add' : 'replace'
      dragRef.current = {
        kind: 'rubber',
        x0: x,
        y0: y,
        contentY0: y + s.view.scrollY,
        moved: false,
        clickTime,
        base: mode === 'replace' ? [] : s.selection,
        click: { eventId: hit.kind === 'event' ? hit.event.id : null, mode }
      }
      return
    }
    if (hit.kind === 'event') {
      // Ctrl+drag on an edge: time stretch (the event plays faster or slower).
      const stretch = isStretch(hit, additive)
      if (stretch) {
        if (!s.selection.includes(hit.event.id)) A.selectEvents([hit.event.id], 'replace')
      } else if (additive) A.selectEvents([hit.event.id], 'toggle')
      else if (!s.selection.includes(hit.event.id) || (hit.zone !== 'body' && hit.zone !== 'gain')) A.selectEvents([hit.event.id], 'replace')
      const drag = beginEventDrag(hit, x, y, clickTime, stretch)
      dragRef.current = drag
      if (drag) A.beginGesture()
      return
    }
    A.selectTrack(null)
    if (e.shiftKey || additive) {
      // Shift/Ctrl + drag on empty space: rectangle selection of events.
      if (!additive) A.clearSelection()
      dragRef.current = {
        kind: 'rubber',
        x0: x,
        y0: y,
        contentY0: y + s.view.scrollY,
        moved: false,
        clickTime,
        base: additive ? s.selection : []
      }
      return
    }
    // Plain drag on empty space: time selection across all tracks.
    A.clearSelection()
    const points = snapPoints(s.project, s.cursor, new Set())
    dragRef.current = {
      kind: 'range',
      x0: x,
      y0: y,
      moved: false,
      clickTime,
      anchor: selectionTime(clickTime, points, e.altKey).t,
      points
    }
  }

  const onPointerMove = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    const drag = dragRef.current
    if (!drag) {
      const { x, y } = local(e)
      hoverRef.current = { x, y }
      const hit = hitTest(x, y)
      const button = hit.kind === 'transition' || (hit.kind === 'event' && (hit.zone === 'panCrop' || hit.zone === 'fx'))
      const select = get().editTool === 'select'
      e.currentTarget.style.cursor = select && !button ? 'crosshair' : hoverCursor(hit, e.ctrlKey || e.metaKey)
      // Coming onto a level line says what it does (once, not at every move).
      const onGain = !select && hit.kind === 'event' && hit.zone === 'gain'
      if (onGain && !hoverGainRef.current) A.setStatus(LEVEL_HINTS[hit.event.kind])
      hoverGainRef.current = onGain
      return
    }
    const { clientX, clientY, altKey, shiftKey } = e
    if (drag.kind === 'move' && drag.moved && bridge) {
      // Out of the window the events wait at their place; another editor window can take a copy.
      const out = isOutside(clientX, clientY)
      if (out && !drag.outside) {
        A.updateGesture(() => {})
        useEditor.setState({ snapLine: null })
      }
      drag.outside = out
      if (followOutside(clientX, clientY, () => eventsDragItem(drag))) {
        edge.stop()
        return
      }
    }
    dragTo(clientX, clientY, altKey, shiftKey)
    // Near an edge the view scrolls and the drag follows (not for the volume line, which only goes up and down).
    if (drag.moved && drag.kind !== 'gain') {
      edge.update(clientX, clientY, drag.kind === 'move' || drag.kind === 'rubber', () => dragTo(clientX, clientY, altKey, shiftKey))
    }
  }

  const dragTo = (clientX: number, clientY: number, altKey: boolean, shiftKey = false): void => {
    const drag = dragRef.current
    if (!drag) return
    const { x, y } = local({ clientX, clientY })
    if (!drag.moved) {
      if (Math.abs(x - drag.x0) < 3 && Math.abs(y - drag.y0) < 3) return
      drag.moved = true
    }
    if (drag.kind === 'range') {
      const { t, snapAt } = selectionTime(xToTime(x, get().view), drag.points, altKey)
      A.setTimeSelection({ start: Math.min(drag.anchor, t), end: Math.max(drag.anchor, t) })
      useEditor.setState({ snapLine: snapAt })
      return
    }
    if (drag.kind === 'gain') {
      applyGainDrag(drag, y, shiftKey)
      return
    }
    if (drag.kind !== 'rubber') {
      applyDrag(drag, x, y, altKey)
      return
    }
    const s = get()
    const contentY = y + s.view.scrollY
    const tA = Math.min(drag.clickTime, xToTime(x, s.view))
    const tB = Math.max(drag.clickTime, xToTime(x, s.view))
    const yA = Math.min(drag.contentY0, contentY)
    const yB = Math.max(drag.contentY0, contentY)
    const layouts = new Map(layoutTracks(s.project.tracks).map((l) => [l.track.id, l]))
    const hits = s.project.events
      .filter((ev) => {
        const l = layouts.get(ev.trackId)
        return l && l.top < yB && l.top + l.height > yA && ev.start < tB && eventEnd(ev) > tA
      })
      .map((ev) => ev.id)
    useEditor.setState({ selection: [...new Set([...drag.base, ...hits])] })
    const canvases = canvasesRef.current
    if (canvases) {
      canvases.rubber = { x0: timeToX(drag.clickTime, s.view), y0: drag.contentY0 - s.view.scrollY, x1: x, y1: y }
      canvases.overlayDirty = true
    }
  }

  const finishDrag = (cancelled: boolean): void => {
    const drag = dragRef.current
    dragRef.current = null
    edge.stop()
    if (!drag) return
    if (drag.kind === 'range') {
      useEditor.setState({ snapLine: null })
      if (cancelled) return
      if (!drag.moved) {
        // A plain click on empty space clears the time selection.
        A.clearTimeSelection()
        A.setCursor(drag.clickTime)
        return
      }
      const range = get().timeSelection
      if (range) A.setCursor(range.start)
      return
    }
    if (drag.kind === 'rubber') {
      const canvases = canvasesRef.current
      if (canvases) {
        canvases.rubber = null
        canvases.overlayDirty = true
      }
      if (!drag.moved && !cancelled) {
        if (drag.click?.eventId) A.selectEvents([drag.click.eventId], drag.click.mode)
        else if (drag.click?.mode === 'replace') A.clearSelection()
        A.setCursor(drag.clickTime)
      }
      return
    }
    if (drag.kind === 'move' && finishOutside(cancelled)) {
      A.cancelGesture()
      return
    }
    if (cancelled) A.cancelGesture()
    else A.endGesture()
    if (!drag.moved && !cancelled) A.setCursor(drag.clickTime)
  }

  const onRulerPointerDown = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    const r = e.currentTarget.getBoundingClientRect()
    const x = e.clientX - r.left
    const y = e.clientY - r.top
    const s = get()
    if (y < MARKER_BAR_H) {
      const marker = s.project.markers.find((m) => {
        const mx = timeToX(m.time, s.view)
        return x >= mx - 3 && x <= mx + 28
      })
      if (marker) {
        if (e.button === 2 || e.altKey) A.removeMarker(marker.id)
        else A.setCursor(marker.time)
        return
      }
    }
    if (e.button !== 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    const points = snapPoints(s.project, s.cursor, new Set())
    const range = s.timeSelection
    // Edges of an existing time selection can be dragged.
    if (range && Math.abs(x - timeToX(range.start, s.view)) <= 5) {
      rulerDragRef.current = { kind: 'edge', fixed: range.end, points }
      return
    }
    if (range && Math.abs(x - timeToX(range.end, s.view)) <= 5) {
      rulerDragRef.current = { kind: 'edge', fixed: range.start, points }
      return
    }
    // Grabbing the cursor handle scrubs; anywhere else a drag draws a time selection.
    if (Math.abs(x - timeToX(s.cursor, s.view)) <= 7) {
      rulerDragRef.current = { kind: 'scrub' }
      return
    }
    rulerDragRef.current = {
      kind: 'select',
      x0: x,
      anchor: selectionTime(xToTime(x, s.view), points, e.altKey).t,
      moved: false,
      points
    }
  }

  const onRulerPointerMove = (e: React.PointerEvent<HTMLCanvasElement>): void => {
    const drag = rulerDragRef.current
    if (drag) {
      const { clientX, clientY, altKey } = e
      rulerDragTo(clientX, altKey)
      edge.update(clientX, clientY, false, () => rulerDragTo(clientX, altKey))
      return
    }
    const r = e.currentTarget.getBoundingClientRect()
    const x = e.clientX - r.left
    const s = get()
    const range = s.timeSelection
    const onEdge =
      range && (Math.abs(x - timeToX(range.start, s.view)) <= 5 || Math.abs(x - timeToX(range.end, s.view)) <= 5)
    const onCursor = Math.abs(x - timeToX(s.cursor, s.view)) <= 7
    e.currentTarget.style.cursor = onEdge ? 'ew-resize' : onCursor ? 'grab' : 'text'
  }

  const rulerDragTo = (clientX: number, altKey: boolean): void => {
    const drag = rulerDragRef.current
    const ruler = rulerRef.current
    if (!drag || !ruler) return
    const x = clientX - ruler.getBoundingClientRect().left
    const s = get()
    if (drag.kind === 'scrub') {
      A.setCursor(xToTime(x, s.view))
      return
    }
    if (drag.kind === 'select' && !drag.moved) {
      if (Math.abs(x - drag.x0) < 3) return
      drag.moved = true
    }
    const { t, snapAt } = selectionTime(xToTime(x, s.view), drag.points, altKey)
    const fixed = drag.kind === 'select' ? drag.anchor : drag.fixed
    A.setTimeSelection({ start: Math.min(fixed, t), end: Math.max(fixed, t) })
    useEditor.setState({ snapLine: snapAt })
  }

  const onRulerPointerUp = (cancelled: boolean): void => {
    const drag = rulerDragRef.current
    rulerDragRef.current = null
    edge.stop()
    useEditor.setState({ snapLine: null })
    if (!drag || cancelled || drag.kind !== 'select') return
    if (!drag.moved) {
      // Plain click on the ruler moves the cursor (the time selection stays).
      A.setCursor(xToTime(drag.x0, get().view))
      return
    }
    const range = get().timeSelection
    if (range) A.setCursor(range.start)
  }

  const onRulerContextMenu = (e: React.MouseEvent<HTMLCanvasElement>): void => {
    e.preventDefault()
    const r = e.currentTarget.getBoundingClientRect()
    const at = xToTime(e.clientX - r.left, get().view)
    if (get().timeSelection) {
      openContextMenu(e.clientX, e.clientY, timeSelectionEntries())
      return
    }
    openContextMenu(e.clientX, e.clientY, [
      { label: 'Insert Marker Here', icon: MapPin, run: () => A.addMarkerAt(at) },
      { label: 'Move Cursor Here', icon: Locate, run: () => A.setCursor(at) },
      'separator',
      { label: 'Zoom to Fit Project', command: 'zoomFit' }
    ])
  }

  const onDrop = async (e: React.DragEvent<HTMLDivElement>): Promise<void> => {
    if (e.dataTransfer.files.length === 0) return
    e.preventDefault()
    e.stopPropagation()
    const { x, y } = local(e)
    const s = get()
    const layout = layoutAt(layoutTracks(s.project.tracks), y + s.view.scrollY)
    let at = Math.max(0, xToTime(x, s.view))
    let target: string | 'new' = layout ? layout.track.id : 'new'
    for (const pending of importFiles(Array.from(e.dataTransfer.files))) {
      const media = await pending
      if (!media) continue
      const created = A.addMediaToTimeline(media.id, at, target)
      // Later files of the same drop continue on the tracks the first one used.
      const first = get().project.events.find((ev) => ev.id === created[0])
      if (first) target = first.trackId
      at += media.kind === 'image' ? A.IMAGE_DEFAULT_LENGTH : media.duration
    }
  }

  const contentWidth = Math.min(
    MAX_CONTENT_PX,
    Math.max(flicksToSeconds(end) * view.pxPerSecond + 600, view.scrollX + size.width + 600)
  )
  const contentHeight = Math.max(tracksHeight(tracks) + TRACKS_TAIL_PX, size.height)

  return (
    <div className="timeline" ref={rootRef}>
      <div className="tl-corner">
        <CursorTimecode />
      </div>
      <div className="tl-ruler">
        <canvas
          ref={rulerRef}
          onPointerDown={onRulerPointerDown}
          onPointerMove={onRulerPointerMove}
          onPointerUp={() => onRulerPointerUp(false)}
          onPointerCancel={() => onRulerPointerUp(true)}
          onContextMenu={onRulerContextMenu}
        />
      </div>
      <div
        className="tl-headers"
        onWheel={(e) => {
          if (scrollRef.current) scrollRef.current.scrollTop += e.deltaY
        }}
      >
        <div className="tl-headers-inner" style={{ transform: `translateY(${-view.scrollY}px)` }}>
          {tracks.map((track, index) => (
            <TrackHeader key={track.id} track={track} index={index} />
          ))}
          <TrackDropLine />
        </div>
      </div>
      <div
        className="tl-body"
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault()
            e.dataTransfer.dropEffect = 'copy'
            // Files from the system file manager: the edges scroll too (dragover repeats while held).
            edge.update(e.clientX, e.clientY, true, () => undefined, 250)
          }
        }}
        onDrop={(e) => {
          edge.stop()
          void onDrop(e)
        }}
      >
        <div
          className="tl-scroll"
          ref={scrollRef}
          onScroll={(e) => {
            const el = e.currentTarget
            const v = get().view
            if (el.scrollLeft !== v.scrollX || el.scrollTop !== v.scrollY) {
              A.setView({ scrollX: el.scrollLeft, scrollY: el.scrollTop })
            }
          }}
        >
          <div className="tl-sticky">
            <canvas ref={tracksRef} />
            <canvas
              ref={overlayRef}
              className="tl-overlay"
              data-dropzone="timeline"
              onPointerDown={onPointerDown}
              onPointerMove={onPointerMove}
              onPointerUp={() => finishDrag(false)}
              onPointerCancel={() => finishDrag(true)}
              onPointerLeave={() => (hoverRef.current = null)}
              onDoubleClick={(e) => {
                const { x, y } = local(e)
                const hit = hitTest(x, y)
                if (hit.kind === 'event' && hit.zone === 'gain') {
                  // Back to 0 dB or fully opaque (with the selected events of that kind when the clip is among them).
                  const kind = hit.event.kind
                  const ids = get().selection.includes(hit.event.id) ? get().selection : [hit.event.id]
                  if (get().project.events.some((o) => ids.includes(o.id) && o.kind === kind && o.gain !== 1)) {
                    if (kind === 'audio') A.setEventGain(ids, 1)
                    else A.setEventOpacity(ids, 1)
                  }
                } else if (hit.kind === 'event' && hit.event.text) A.openTextEditor(hit.event.id)
                else if (hit.kind === 'event' && hit.event.shape) A.openShapeEditor(hit.event.id)
                else if (hit.kind === 'event' && hit.event.kind === 'video') A.openPanCrop(hit.event.id)
              }}
              onContextMenu={(e) => {
                e.preventDefault()
                const { x, y } = local(e)
                openContextMenu(e.clientX, e.clientY, contextEntries(hitTest(x, y), xToTime(x, get().view)))
              }}
            />
          </div>
          <div style={{ width: contentWidth, height: contentHeight }} />
        </div>
      </div>
    </div>
  )
}
