import { produce, type Draft } from 'immer'
import {
  emptyProject,
  hasUnsavedChanges,
  mediaById,
  useEditor,
  type Dialog,
  type DockTab,
  type EditorOptions,
  type EditorState,
  type EditTool,
  type EventAttribute,
  type RippleMode,
  type TimeRange,
  type ViewState
} from './store'
import type { MediaItem, Project, ProjectSettings, TimelineEvent, Track, TrackKind, VolumePoint } from './types'
import { uid } from './ids'
import {
  type Flicks,
  FLICKS_PER_SECOND,
  floorToFrame,
  fps,
  frameFlicks,
  nearestStandardRate,
  quantizeToFrame,
  secondsToFlicks
} from './time'
import { editPoints, envelopeAt, eventEnd, eventsOnTrack, isGenerated, projectEnd, sourceLength, sourceTime } from './timeline'
import { DEFAULT_FADE_CURVE, type FadeCurve, clampRate, formatRate } from './fades'
import { MAX_EVENT_GAIN, clampEnvelopeGain, formatLevel } from './volume'
import { type PanCropKey, DEFAULT_PANCROP, framingZoom, normalizeAngle, turnState } from './pancrop'
import { type TextContent, presetById, retimeWords } from './text'
import { type ShapeContent, type ShapeKind, convertShape, shapeForFrame, shapePresetById, shapeStyle, turnShape } from './shapes'
import type { CaptionChunk } from './captions'
import { DEFAULT_MASK, type EventMask } from './mask'
import { type FxKind, cloneFx, createFx, fxDef } from './fx'
import {
  type EventTransition,
  type TransitionMode,
  type TransitionSide,
  type TransitionSlot,
  type TransitionSpan,
  TRANSITIONS,
  defaultTransitionLength,
  previewSpan,
  slotTransition,
  transitionLabel,
  transitionSlot
} from './transitions'
import { type MediaTranscript, type TimelineWord, editTranscriptWords, rangesForWords } from './transcript'
import { addEmoji, emphasizeKeywords } from './captionStyle'
import type { ShortCandidate } from './shorts'
import { type Corner, cornerFrame, coverFrame, halfFrame, placedFrame } from './layouts'
import { dropMediaCache } from '../media/cache'
import { followClips, followTranscriptEdit } from './linkedCaptions'
import { type EventClipboard, makeClipboard, mapTracks, planMedia, plannedEvents } from './clipboard'
import { mediaItemFromSaved } from './projectFile'
import { bridge, mediaPathUrl } from '../platform'
import { type ChapterList, youtubeChapters } from './chapters'

const HISTORY_LIMIT = 200
const get = useEditor.getState
const set = useEditor.setState

export const TRACK_COLORS = ['#5b8fd9', '#5fb36f', '#d9a03f', '#a56fd6', '#d65f5f', '#43b5ad', '#c9c24a', '#d9793f']
export const IMAGE_DEFAULT_LENGTH = secondsToFlicks(5)

// History

function withHistory(previous: Project, next: Project): Partial<EditorState> {
  const past = get().past
  const trimmed = past.length >= HISTORY_LIMIT ? past.slice(past.length - HISTORY_LIMIT + 1) : past
  return { project: next, past: [...trimmed, previous], future: [] }
}

function validSelection(project: Project, selection: string[]): string[] {
  const ids = new Set(project.events.map((e) => e.id))
  return selection.filter((id) => ids.has(id))
}

/**
 * Every undoable change goes through here: with Captions Follow Clip Edits on,
 * captions made from a transcript move with the clips the change edited.
 */
function change(base: Project, recipe: (draft: Draft<Project>) => void): Project {
  const next = produce(base, recipe)
  const { options, transcripts } = get()
  return options.linkedCaptions ? followClips(base, next, transcripts, options.quantize) : next
}

/** Applies an undoable change to the project. */
export function commit(recipe: (draft: Draft<Project>) => void): boolean {
  lastCoalesced = null
  const { project } = get()
  const next = change(project, recipe)
  if (next === project) return false
  set(withHistory(project, next))
  return true
}

let lastCoalesced: { key: string; at: number } | null = null

/**
 * Like commit(), but rapid changes with the same key (typing, color pickers)
 * merge into one undo step.
 */
export function commitCoalesced(key: string, recipe: (draft: Draft<Project>) => void): void {
  const now = performance.now()
  const previous = lastCoalesced
  if (previous && previous.key === key && now - previous.at < 1200 && get().past.length > 0) {
    const { project } = get()
    const next = change(project, recipe)
    if (next !== project) set({ project: next, future: [] })
  } else {
    commit(recipe)
  }
  lastCoalesced = { key, at: now }
}

// Gestures (drags, slider moves) recompute every update from the project as it
// was when the gesture started, and end up as a single undo step.
let gestureBase: Project | null = null

export const gestureActive = (): boolean => gestureBase !== null

export function beginGesture(): void {
  gestureBase = get().project
}

export function updateGesture(recipe: (draft: Draft<Project>) => void): void {
  if (!gestureBase) return
  set({ project: change(gestureBase, recipe) })
}

export function endGesture(): void {
  const base = gestureBase
  gestureBase = null
  set({ snapLine: null })
  if (!base) return
  const { project } = get()
  if (project !== base) set(withHistory(base, project))
}

export function cancelGesture(): void {
  if (gestureBase) set({ project: gestureBase, snapLine: null })
  gestureBase = null
}

export function undo(): void {
  const { past, project, future, selection } = get()
  if (gestureBase || past.length === 0) return
  const previous = past[past.length - 1]
  set({
    project: previous,
    past: past.slice(0, -1),
    future: [project, ...future],
    selection: validSelection(previous, selection),
    ...transcriptAt(project, 'before')
  })
  setStatus('Undo')
}

export function redo(): void {
  const { past, project, future, selection } = get()
  if (gestureBase || future.length === 0) return
  const next = future[0]
  set({
    project: next,
    past: [...past, project],
    future: future.slice(1),
    selection: validSelection(next, selection),
    ...transcriptAt(next, 'after')
  })
  setStatus('Redo')
}

// Transcripts live outside the project, but a corrected word is an undo step
// with the captions it changed: the step's project remembers the transcript
// before and after it.
const transcriptEdits = new WeakMap<Project, { mediaId: string; before: MediaTranscript; after: MediaTranscript }>()

/** Undoing (`before`) or redoing (`after`) the step that made `step`: its transcript, unless the file was transcribed again since. */
function transcriptAt(step: Project, side: 'before' | 'after'): Partial<EditorState> {
  const edit = transcriptEdits.get(step)
  const { transcripts, savedTranscripts } = get()
  if (!edit || transcripts[edit.mediaId] !== edit[side === 'before' ? 'after' : 'before']) return {}
  const next = { ...transcripts, [edit.mediaId]: edit[side] }
  // Back to what was saved: no unsaved transcript change left.
  const keys = Object.keys(next)
  const saved = keys.length === Object.keys(savedTranscripts).length && keys.every((k) => next[k] === savedTranscripts[k])
  return { transcripts: saved ? savedTranscripts : next }
}

// Ui state

export function setStatus(status: string): void {
  set({ status })
}

export const openDialog = (dialog: Dialog): void => set({ dialog })
export const closeDialog = (): void => set({ dialog: null })
export const setDockTab = (dockTab: DockTab): void => set({ dockTab })

export function setView(patch: Partial<ViewState>): void {
  set((s) => ({ view: { ...s.view, ...patch } }))
}

export function setOption<K extends keyof EditorOptions>(key: K, value: EditorOptions[K]): void {
  set((s) => ({ options: { ...s.options, [key]: value } }))
}

/** Turns the optional Download from Link feature on (after the user agrees) or off. */
export function toggleLinkDownloads(): void {
  if (get().options.linkDownloads) {
    setOption('linkDownloads', false)
    return
  }
  const ok = window.confirm(
    'Download from Link uses yt-dlp, a separate open source tool that is downloaded the first time you use it.\n\n' +
      'Only download videos you have the rights to use: the terms of many sites do not allow downloading.\n\nEnable it?'
  )
  if (ok) setOption('linkDownloads', true)
}

const OPTION_LABELS = {
  snapping: 'Snapping',
  autoCrossfade: 'Automatic crossfades',
  quantize: 'Quantize to frames',
  loop: 'Loop playback',
  autoRipple: 'Auto Ripple',
  checkUpdates: 'Check for updates at startup',
  proxies: 'Proxies for videos that are slow to seek',
  spaceReturns: 'Space returns to the start position',
  linkedCaptions: 'Captions follow clip edits',
  celebrations: 'Celebrate finished tasks'
} as const

export function toggleOption(key: keyof typeof OPTION_LABELS): void {
  const value = !get().options[key]
  setOption(key, value)
  const detail = key === 'autoRipple' && value ? ` (${RIPPLE_LABELS[get().options.rippleMode]})` : ''
  setStatus(`${OPTION_LABELS[key]}: ${value ? 'on' : 'off'}${detail}`)
}

/** Size of the visible track area, kept current by the timeline component. */
export const timelineViewport = { width: 800, height: 300 }

export const MIN_PX_PER_SECOND = 0.2
export const MAX_PX_PER_SECOND = 4000

export function zoomAround(factor: number, anchorPx: number): void {
  const { view } = get()
  const pxPerSecond = Math.min(MAX_PX_PER_SECOND, Math.max(MIN_PX_PER_SECOND, view.pxPerSecond * factor))
  const anchorSeconds = (view.scrollX + anchorPx) / view.pxPerSecond
  setView({ pxPerSecond, scrollX: Math.max(0, anchorSeconds * pxPerSecond - anchorPx) })
}

/** Zoom keeping the cursor in place when it is visible, else the view center. */
export function zoomStep(direction: 1 | -1): void {
  const { view, cursor } = get()
  const cursorPx = (cursor / FLICKS_PER_SECOND) * view.pxPerSecond - view.scrollX
  const anchor = cursorPx >= 0 && cursorPx <= timelineViewport.width ? cursorPx : timelineViewport.width / 2
  zoomAround(direction > 0 ? 1.5 : 1 / 1.5, anchor)
}

export function zoomToFit(): void {
  const seconds = Math.max(10, projectEnd(get().project) / FLICKS_PER_SECOND)
  const pxPerSecond = Math.min(
    MAX_PX_PER_SECOND,
    Math.max(MIN_PX_PER_SECOND, (timelineViewport.width - 40) / seconds)
  )
  setView({ pxPerSecond, scrollX: 0 })
}

// Cursor

const seekListeners = new Set<(t: Flicks) => void>()

/** Called whenever the user moves the cursor (not during playback updates). */
export function onUserSeek(listener: (t: Flicks) => void): () => void {
  seekListeners.add(listener)
  return () => seekListeners.delete(listener)
}

export function setCursor(t: Flicks): void {
  const { project, options } = get()
  let next = Math.max(0, t)
  if (options.quantize) next = quantizeToFrame(next, project.settings.frameRate)
  set({ cursor: next })
  for (const listener of seekListeners) listener(next)
}

export function stepFrames(count: number): void {
  const { cursor, project } = get()
  setCursor(cursor + count * frameFlicks(project.settings.frameRate))
}

/** How far the Left / Right arrows jump while playing, where a single frame would go unnoticed. */
export const PLAYING_ARROW_JUMP = 5

/** Moves the cursor by `seconds`, never past the end of the project. */
export function jumpSeconds(seconds: number): void {
  const { cursor, project } = get()
  setCursor(Math.min(Math.max(cursor, projectEnd(project)), cursor + secondsToFlicks(seconds)))
}

/** Left / Right arrow: one frame when stopped, a few seconds while playing. */
export function arrowStep(direction: 1 | -1): void {
  if (get().playing) jumpSeconds(direction * PLAYING_ARROW_JUMP)
  else stepFrames(direction)
}

export function jumpToEditPoint(direction: 1 | -1): void {
  const { cursor, project } = get()
  const points = editPoints(project)
  const target =
    direction > 0 ? points.find((p) => p > cursor) : [...points].reverse().find((p) => p < cursor)
  if (target !== undefined) setCursor(target)
}

export const goToStart = (): void => setCursor(0)
export const goToEnd = (): void => setCursor(projectEnd(get().project))

// Media

export function addMediaItem(item: MediaItem): void {
  set((s) => ({ media: [...s.media, item] }))
}

export function updateMedia(id: string, patch: Partial<MediaItem>): void {
  set((s) => ({ media: s.media.map((m) => (m.id === id ? { ...m, ...patch } : m)) }))
}

/** Removes media not used on the timeline. Returns how many were removed. */
export function removeUnusedMedia(ids: string[]): number {
  const used = new Set(get().project.events.map((e) => e.mediaId))
  const removable = new Set(ids.filter((id) => !used.has(id)))
  if (removable.size === 0) {
    setStatus('Media in use on the timeline cannot be removed')
    return 0
  }
  for (const m of get().media) {
    if (!removable.has(m.id)) continue
    URL.revokeObjectURL(m.url)
    if (m.poster.startsWith('blob:') && m.poster !== m.url) URL.revokeObjectURL(m.poster)
    dropMediaCache(m.id)
  }
  set((s) => ({ media: s.media.filter((m) => !removable.has(m.id)) }))
  setStatus(`Removed ${removable.size} media file${removable.size > 1 ? 's' : ''}`)
  return removable.size
}

// Tracks

function makeTrack(kind: TrackKind, existing: readonly Track[], id = uid()): Track {
  return {
    id,
    kind,
    name: '',
    color: existing.length % TRACK_COLORS.length,
    muted: false,
    solo: false,
    level: 1,
    volumeDb: 0,
    pan: 0,
    height: kind === 'video' ? 86 : 76
  }
}

/**
 * Video tracks go after the last video track, audio tracks at the bottom.
 * `id`: a fixed id, so a drag can add the same track at every update of its gesture.
 */
export function insertTrack(d: Draft<Project>, kind: TrackKind, index?: number, id?: string): Track {
  const track = makeTrack(kind, d.tracks, id)
  let at = index
  if (at === undefined) {
    if (kind === 'video') {
      let lastVideo = -1
      d.tracks.forEach((t, i) => {
        if (t.kind === 'video') lastVideo = i
      })
      at = lastVideo + 1
    } else {
      at = d.tracks.length
    }
  }
  d.tracks.splice(at, 0, track)
  return track
}

/**
 * Where Insert Track puts a new track: video tracks go above the selected track
 * (or the track of the selected event) and at the top otherwise, so the new
 * track is in front; audio tracks go below the selected audio track, else last.
 */
function newTrackIndex(tracks: readonly Track[], kind: TrackKind): number {
  const { selectedTrackId, selection, project } = get()
  const refId = selectedTrackId ?? project.events.find((e) => selection.includes(e.id) && e.kind === kind)?.trackId
  const ref = tracks.findIndex((t) => t.id === refId && t.kind === kind)
  if (kind === 'video') return ref >= 0 ? ref : Math.max(0, tracks.findIndex((t) => t.kind === 'video'))
  return ref >= 0 ? ref + 1 : tracks.length
}

export function addTrack(kind: TrackKind): void {
  let id = ''
  commit((d) => {
    id = insertTrack(d, kind, newTrackIndex(d.tracks, kind)).id
  })
  set({ selectedTrackId: id })
  setStatus(kind === 'video' ? 'Video track added' : 'Audio track added')
}

/** Moves a track to another position (dragging its header, or Move Track Up/Down). */
export function moveTrack(trackId: string, toIndex: number): void {
  commit((d) => {
    const from = d.tracks.findIndex((t) => t.id === trackId)
    if (from < 0) return
    const to = Math.max(0, Math.min(d.tracks.length - 1, toIndex))
    if (to === from) return
    const [track] = d.tracks.splice(from, 1)
    d.tracks.splice(to, 0, track)
  })
  set({ selectedTrackId: trackId })
}

export function removeTrack(trackId: string): void {
  commit((d) => {
    d.tracks = d.tracks.filter((t) => t.id !== trackId)
    d.events = d.events.filter((e) => e.trackId !== trackId)
  })
  set((s) => ({ selectedTrackId: null, selection: validSelection(s.project, s.selection) }))
}

export function updateTrack(trackId: string, patch: Partial<Track>): void {
  const apply = (d: Draft<Project>): void => {
    const track = d.tracks.find((t) => t.id === trackId)
    if (track) Object.assign(track, patch)
  }
  if (gestureBase) updateGesture(apply)
  else commit(apply)
}

export const MIN_TRACK_HEIGHT = 44
export const MAX_TRACK_HEIGHT = 260

/** Ctrl+Shift++ / Ctrl+Shift+-: every track taller or shorter (repeated presses are one undo step). */
export function resizeTracks(direction: 1 | -1): void {
  const { tracks } = get().project
  if (tracks.length === 0) return
  const factor = direction > 0 ? 1.25 : 0.8
  const atLimit = tracks.every((t) => (direction > 0 ? t.height >= MAX_TRACK_HEIGHT : t.height <= MIN_TRACK_HEIGHT))
  if (atLimit) {
    setStatus(direction > 0 ? 'Tracks are as tall as they get' : 'Tracks are as short as they get')
    return
  }
  commitCoalesced('trackHeights', (d) => {
    for (const t of d.tracks) t.height = Math.round(Math.min(MAX_TRACK_HEIGHT, Math.max(MIN_TRACK_HEIGHT, t.height * factor)))
  })
  setStatus(direction > 0 ? 'Taller tracks' : 'Shorter tracks')
}

export const selectTrack = (trackId: string | null): void => set({ selectedTrackId: trackId })

// Events

export function expandGroups(ids: Iterable<string>, events: readonly TimelineEvent[]): string[] {
  const out = new Set(ids)
  const groups = new Set<string>()
  for (const e of events) if (out.has(e.id) && e.groupId) groups.add(e.groupId)
  if (groups.size) for (const e of events) if (e.groupId && groups.has(e.groupId)) out.add(e.id)
  return [...out]
}

export function selectEvents(ids: string[], mode: 'replace' | 'toggle' | 'add' = 'replace'): void {
  const { project, selection } = get()
  const expanded = expandGroups(ids, project.events)
  let next: string[]
  if (mode === 'replace') next = expanded
  else if (mode === 'add') next = [...new Set([...selection, ...expanded])]
  else {
    const current = new Set(selection)
    const allSelected = expanded.every((id) => current.has(id))
    for (const id of expanded) {
      if (allSelected) current.delete(id)
      else current.add(id)
    }
    next = [...current]
  }
  set({ selection: next, selectedTrackId: null })
}

export const clearSelection = (): void => set({ selection: [] })

export function selectAll(): void {
  set((s) => ({ selection: s.project.events.map((e) => e.id) }))
}

function differsFromProject(m: MediaItem, settings: ProjectSettings): boolean {
  return (
    m.width !== settings.width ||
    m.height !== settings.height ||
    (m.fps > 0 && Math.abs(m.fps - fps(settings.frameRate)) > 0.05)
  )
}

/**
 * Places media on the timeline at `at`. Video files become a grouped pair of
 * video and audio events. Missing tracks are created; `'new'` always creates
 * fresh tracks at the bottom (drop below the last track), `'top'`
 * a new video track in front of the others (pasted images).
 */
export interface PlaceOptions {
  /** Only these parts of the file (e.g. ['audio'] for the sound of a video). */
  kinds?: TrackKind[]
  /** Last changes to each new event (length, framing, volume…), in the same undo step. */
  shape?: (event: Draft<TimelineEvent>) => void
  /** Track for each part: an existing track id, or a new track at this index with this name. */
  targets?: Partial<Record<TrackKind, string | { index: number; name: string }>>
  /** Several pieces of the file on the same tracks (a timelapse), instead of one event at `at`. */
  pieces?: { start: Flicks; length: Flicks; offset: Flicks }[]
}

export function addMediaToTimeline(
  mediaId: string,
  at: Flicks,
  trackId?: string | 'new' | 'top' | null,
  place: PlaceOptions = {}
): string[] {
  const media = mediaById(mediaId)
  if (!media) return []
  if (media.status !== 'ready') {
    setStatus(media.status === 'error' ? `Cannot use ${media.name}: ${media.error}` : `${media.name} is still being analyzed`)
    return []
  }
  const { project, options } = get()
  const rate = project.settings.frameRate
  const start = Math.max(0, options.quantize ? quantizeToFrame(at, rate) : at)
  const length =
    media.kind === 'image'
      ? IMAGE_DEFAULT_LENGTH
      : Math.max(frameFlicks(rate), options.quantize ? floorToFrame(media.duration, rate) : media.duration)
  const wasEmpty = project.events.length === 0
  const created: string[] = []

  commit((d) => {
    const pick = (kind: TrackKind, below: number): Track => {
      const target = place.targets?.[kind]
      if (typeof target === 'string') {
        const track = d.tracks.find((t) => t.id === target && t.kind === kind)
        if (track) return track
      } else if (target) {
        const track = insertTrack(d, kind, target.index)
        track.name = target.name
        return track
      }
      if (trackId === 'new') return insertTrack(d, kind, d.tracks.length)
      if (trackId === 'top' && kind === 'video') return insertTrack(d, kind, Math.max(0, d.tracks.findIndex((t) => t.kind === 'video')))
      if (trackId) {
        const preferred = d.tracks.find((t) => t.id === trackId && t.kind === kind)
        if (preferred) return preferred
      }
      return d.tracks.find((t, i) => t.kind === kind && i > below) ?? insertTrack(d, kind)
    }
    const wanted = (kind: TrackKind): boolean => !place.kinds || place.kinds.includes(kind)
    const videoTrack = media.hasVideo && wanted('video') ? pick('video', -1) : null
    const audioTrack = media.hasAudio && wanted('audio') ? pick('audio', videoTrack ? d.tracks.findIndex((t) => t.id === videoTrack.id) : -1) : null
    const add = (event: TimelineEvent): void => {
      d.events.push(event)
      place.shape?.(d.events[d.events.length - 1])
      created.push(event.id)
    }
    for (const piece of place.pieces ?? [{ start, length, offset: 0 }]) {
      const groupId = videoTrack && audioTrack ? uid() : null
      const base = { mediaId, ...piece, fadeIn: 0, fadeOut: 0, fadeInCurve: DEFAULT_FADE_CURVE, fadeOutCurve: DEFAULT_FADE_CURVE, rate: 1, groupId, gain: 1, panCrop: [], text: null, shape: null, mask: null, fx: [], envelope: [], transition: null, transitionOut: null }
      if (videoTrack) add({ ...base, id: uid(), trackId: videoTrack.id, kind: 'video' })
      if (audioTrack) add({ ...base, id: uid(), trackId: audioTrack.id, kind: 'audio' })
    }
    // A single part of a video file is not grouped with anything.
    if (place.kinds?.length === 1) for (const e of d.events) if (created.includes(e.id)) e.groupId = null
  })
  set({ selection: created, selectedTrackId: null })
  setStatus(`Added ${media.name}`)
  if (wasEmpty && media.kind === 'video' && differsFromProject(media, project.settings)) {
    openDialog({ kind: 'matchMedia', mediaId })
  }
  return created
}

export function deleteSelection(): void {
  const { selection, selectedTrackId } = get()
  if (selection.length > 0) {
    const ids = new Set(selection)
    commit((d) => {
      d.events = d.events.filter((e) => !ids.has(e.id))
    })
    set({ selection: [] })
    setStatus(`Deleted ${ids.size} event${ids.size > 1 ? 's' : ''}`)
    return
  }
  if (selectedTrackId) {
    removeTrack(selectedTrackId)
    setStatus('Track deleted')
  }
}

/**
 * Splits the events in `ids` that span time t (strictly inside). Right halves
 * get new ids (returned) and, for grouped events, a new shared group.
 */
function splitInDraft(d: Draft<Project>, ids: Set<string>, t: Flicks): string[] {
  const groupMap = new Map<string, string>()
  const added: TimelineEvent[] = []
  for (const e of d.events) {
    if (!ids.has(e.id) || !(e.start < t && t < e.start + e.length)) continue
    const cut = t - e.start
    let groupId = e.groupId
    if (groupId) {
      if (!groupMap.has(groupId)) groupMap.set(groupId, uid())
      groupId = groupMap.get(groupId) ?? null
    }
    const rightLength = e.length - cut
    added.push({
      ...e,
      id: uid(),
      start: t,
      // Text events advance too: caption word timings are relative to start - offset.
      offset: e.offset + Math.round(cut * e.rate),
      length: rightLength,
      fadeIn: 0,
      fadeOut: Math.min(e.fadeOut, rightLength),
      groupId,
      // Keyframes use source time, so both halves keep the same motion.
      panCrop: e.panCrop.map((k) => ({ ...k })),
      text: e.text ? { ...e.text } : null,
      shape: e.shape ? { ...e.shape } : null,
      mask: e.mask ? { ...e.mask } : null,
      fx: cloneFx(e.fx),
      envelope: e.envelope.map((p) => ({ ...p })),
      // The new cut inside the event is a plain cut; the end keeps its transition.
      transition: null
    })
    e.length = cut
    e.fadeIn = Math.min(e.fadeIn, cut)
    e.fadeOut = 0
    e.transitionOut = null
  }
  d.events.push(...added)
  return added.map((e) => e.id)
}

/** Splits selected events at the cursor, or every event under it when nothing is selected (key S). */
export function splitAtCursor(): void {
  const { project, selection, cursor } = get()
  const under = project.events.filter((e) => e.start < cursor && cursor < eventEnd(e))
  const selected = new Set(selection)
  const targets = selection.length > 0 ? under.filter((e) => selected.has(e.id)) : under
  if (targets.length === 0) {
    setStatus('Nothing to split at the cursor')
    return
  }
  commit((d) => {
    splitInDraft(d, new Set(targets.map((e) => e.id)), cursor)
  })
  setStatus(`Split ${targets.length} event${targets.length > 1 ? 's' : ''}`)
}

// Clipboard and ripple

// The copied events are shared by every editor window: copying sends them to
// the main process, which hands them to the other windows (receiveClipboard).
let clipboard: EventClipboard | null = null

export function copySelection(): number {
  const { project, selection, media, transcripts } = get()
  const clip = makeClipboard(project, media, transcripts, selection)
  const count = clip.events.length
  if (count) {
    clipboard = clip
    setStatus(`Copied ${count} event${count > 1 ? 's' : ''}`)
    // Also replaces an image copied earlier, so the next Ctrl+V pastes these events.
    void window.boar?.shareEvents(clip)
  }
  return count
}

/** Events copied in another window. */
export function receiveClipboard(clip: EventClipboard | null): void {
  if (clip && Array.isArray(clip.events) && Array.isArray(clip.tracks) && Array.isArray(clip.media)) clipboard = clip
}

export const clipboardContent = (): EventClipboard | null => clipboard

export const hasCopiedEvents = (): boolean => !!clipboard?.events.length

/** The copied events (Selectively Paste Event Attributes shows what they carry). */
export const copiedEvents = (): readonly TimelineEvent[] => clipboard?.events ?? []

export const EVENT_ATTRIBUTES: { key: EventAttribute; label: string; short: string }[] = [
  { key: 'fx', label: 'Video FX / Audio FX', short: 'FX' },
  { key: 'panCrop', label: 'Event Pan/Crop (framing, zoom, rotation)', short: 'Pan/Crop' },
  { key: 'mask', label: 'Mask', short: 'mask' },
  { key: 'gain', label: 'Level (video) / volume (audio)', short: 'level' },
  { key: 'textStyle', label: 'Text style and position (text events), shape look (shape events)', short: 'text or shape style' }
]

const ALL_ATTRIBUTES = EVENT_ATTRIBUTES.map((a) => a.key)

/** Which copied event gives its attributes to `target`: same kind, text for text, a shape for a shape, media for media. */
function attributeSource(target: TimelineEvent, sources: readonly TimelineEvent[]): TimelineEvent | undefined {
  const sameKind = sources.filter((s) => s.kind === target.kind)
  return sameKind.find((s) => !!s.text === !!target.text && !!s.shape === !!target.shape) ?? sameKind[0]
}

/** A source time of `from` moved to the same moment of `to`, counted from each in-point through each playback rate. */
const mapSourceTime = (t: Flicks, from: TimelineEvent, to: TimelineEvent): Flicks =>
  Math.round(to.offset + ((t - from.offset) / from.rate) * to.rate)

/**
 * Paste Event Attributes: the copied event's effects, framing, mask, level and
 * text style go to the target events (one undo step). Keyframes keep their
 * place counted from the start of each event. Returns how many events changed.
 */
export function pasteEventAttributes(
  attributes: readonly EventAttribute[] = ALL_ATTRIBUTES,
  targetIds: readonly string[] = get().selection,
  sources: readonly TimelineEvent[] = copiedEvents()
): number {
  if (sources.length === 0) {
    setStatus('Copy an event first (Ctrl+C), then select the events that get its attributes')
    return 0
  }
  if (targetIds.length === 0) {
    setStatus('Select the events that get the copied attributes')
    return 0
  }
  const want = new Set(attributes)
  const ids = new Set(targetIds)
  const pasted = new Set<EventAttribute>()
  let changed = 0
  commit((d) => {
    for (const ev of d.events) {
      if (!ids.has(ev.id)) continue
      const src = attributeSource(ev, sources)
      if (!src || src.id === ev.id) continue
      const done: EventAttribute[] = []
      if (want.has('fx')) {
        ev.fx = cloneFx(src.fx).map((f) => ({ ...f, id: uid() }))
        done.push('fx')
      }
      if (want.has('panCrop') && ev.kind === 'video' && !isGenerated(ev) && !isGenerated(src)) {
        ev.panCrop = src.panCrop.map((k) => ({ ...k, time: mapSourceTime(k.time, src, ev) }))
        done.push('panCrop')
      }
      if (want.has('mask') && ev.kind === 'video') {
        const mask = src.mask ? structuredClone(src.mask) : null
        if (mask) {
          mask.path = mask.path.map((k) => ({ ...k, time: mapSourceTime(k.time, src, ev) }))
          if (mask.smart) mask.smart.time = mapSourceTime(mask.smart.time, src, ev)
        }
        ev.mask = mask
        done.push('mask')
      }
      if (want.has('gain')) {
        ev.gain = src.gain
        done.push('gain')
      }
      if (want.has('textStyle') && ev.text && src.text) {
        // Everything but the words themselves (and their timing) and the progress bar mode.
        ev.text = { ...structuredClone(src.text), text: ev.text.text, words: ev.text.words, progressBar: ev.text.progressBar }
        done.push('textStyle')
      }
      if (want.has('textStyle') && ev.shape && src.shape) {
        // The look, not the place.
        Object.assign(ev.shape, shapeStyle(src.shape))
        done.push('textStyle')
      }
      for (const a of done) pasted.add(a)
      if (done.length > 0) changed++
    }
  })
  if (changed === 0) {
    setStatus('The copied events have nothing to paste onto the selected ones (video goes to video, audio to audio)')
    return 0
  }
  const names = EVENT_ATTRIBUTES.filter((a) => pasted.has(a.key)).map((a) => a.short)
  setStatus(`Pasted ${names.join(', ')} onto ${changed} event${changed > 1 ? 's' : ''}`)
  return changed
}

/** Normal edit tool or selection tool (Ctrl+D switches). */
export function setEditTool(tool: EditTool): void {
  set({ editTool: tool })
  setStatus(tool === 'select' ? 'Selection tool: drag a rectangle anywhere to select events (Ctrl+D: back to the normal tool)' : 'Normal edit tool')
}

export function cutSelection(): void {
  if (copySelection() > 0) deleteCommand(false)
}

/** Where pasted events go: their earliest start lands on `at` (default: the cursor). */
export interface PastePlace {
  at?: Flicks
  /** Dropped on a track: the grabbed event's track (`trackId` in the clipboard) goes to track `to`. */
  anchor?: { trackId: string; to: string }
}

/**
 * Pastes copied events, from this window or another one (one undo step). In
 * the same project they go back to their own tracks; elsewhere to tracks of
 * the same kind that are free there, or to new ones (see `mapTracks`). Files
 * the project lacks are added to Project Media (`added`: the caller analyzes
 * them) and their transcripts come along. With Auto Ripple, later events
 * move right to make room.
 */
export function pasteClipboard(place: PastePlace = {}, clip: EventClipboard | null = clipboard): { ids: string[]; added: MediaItem[] } {
  if (!clip || clip.events.length === 0) {
    setStatus('Nothing to paste')
    return { ids: [], added: [] }
  }
  const { media, transcripts, options } = get()
  const plan = planMedia(clip, media, transcripts, uid)
  const { events, skipped } = plannedEvents(clip, plan)
  if (events.length === 0) {
    setStatus('Nothing to paste: the copied events play files this project cannot open')
    return { ids: [], added: [] }
  }
  const at = Math.max(0, place.at ?? get().cursor)
  const earliest = Math.min(...events.map((e) => e.start))
  const span = Math.max(...events.map(eventEnd)) - earliest
  const added = plan.add.map((saved) => mediaItemFromSaved(saved, saved.path && window.boar ? mediaPathUrl(saved.path) : ''))
  if (added.length) set((s) => ({ media: [...s.media, ...added] }))
  if (Object.keys(plan.transcripts).length) set((s) => ({ transcripts: { ...s.transcripts, ...plan.transcripts } }))
  const usedTracks = clip.tracks.filter((t) => events.some((e) => e.trackId === t.id))
  const groupMap = new Map<string, string>()
  const ids: string[] = []
  commit((d) => {
    // A track is free where nothing plays over the pasted span (with Auto Ripple, what starts later moves away).
    const isClear = (trackId: string): boolean =>
      d.events.every((e) => e.trackId !== trackId || eventEnd(e) <= at || e.start >= at + span || (options.autoRipple && e.start >= at))
    const newTrack = (kind: TrackKind, name: string): Track => ({ ...makeTrack(kind, d.tracks), name })
    const trackOf = mapTracks(usedTracks, d.tracks, newTrack, isClear, place.anchor)
    if (options.autoRipple) {
      const mode = options.rippleMode
      const tracks = new Set(trackOf.values())
      for (const e of d.events) if (e.start >= at && (mode === 'all' || tracks.has(e.trackId))) e.start += span
      if (mode !== 'tracks') for (const m of d.markers) if (m.time >= at) m.time += span
    }
    for (const e of events) {
      let groupId = e.groupId
      if (groupId) {
        if (!groupMap.has(groupId)) groupMap.set(groupId, uid())
        groupId = groupMap.get(groupId) ?? null
      }
      const id = uid()
      ids.push(id)
      d.events.push({ ...e, id, trackId: trackOf.get(e.trackId) ?? e.trackId, groupId, start: at + (e.start - earliest) })
    }
  })
  set({ selection: ids })
  const notes = [
    options.autoRipple ? 'ripple insert' : '',
    added.length ? `${added.length} file${added.length > 1 ? 's' : ''} added to Project Media` : '',
    skipped ? `${skipped} left out: their files are not on disk` : ''
  ].filter(Boolean)
  setStatus(`Pasted ${ids.length} event${ids.length > 1 ? 's' : ''}${notes.length ? ` (${notes.join('; ')})` : ''}`)
  return { ids, added }
}

type Interval = { start: Flicks; end: Flicks }

function mergeIntervals(list: Interval[]): Interval[] {
  const sorted = [...list].sort((a, b) => a.start - b.start)
  const merged: Interval[] = []
  for (const r of sorted) {
    const last = merged[merged.length - 1]
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end)
    else merged.push({ ...r })
  }
  return merged
}

/** Total length of the removed intervals that end at or before t. */
const shiftBefore = (removed: Interval[], t: Flicks): Flicks =>
  removed.reduce((sum, r) => (r.end <= t ? sum + r.end - r.start : sum), 0)

/**
 * Deletes the selected events and closes the gaps they leave. `mode`: only
 * the affected tracks, affected tracks plus markers, or everything.
 */
export function rippleDeleteSelection(mode?: RippleMode): void {
  const { project, selection, options } = get()
  if (selection.length === 0) return
  const scope = mode ?? (options.autoRipple ? options.rippleMode : 'tracks')
  const ids = new Set(selection)
  const removed = project.events.filter((e) => ids.has(e.id))
  const byTrack = new Map<string, Interval[]>()
  for (const e of removed) byTrack.set(e.trackId, [...(byTrack.get(e.trackId) ?? []), { start: e.start, end: eventEnd(e) }])
  for (const [trackId, list] of byTrack) byTrack.set(trackId, mergeIntervals(list))
  const everywhere = mergeIntervals(removed.map((e) => ({ start: e.start, end: eventEnd(e) })))
  commit((d) => {
    d.events = d.events.filter((e) => !ids.has(e.id))
    for (const e of d.events) {
      const gaps = scope === 'all' ? everywhere : byTrack.get(e.trackId)
      if (gaps) e.start -= shiftBefore(gaps, e.start)
    }
    if (scope !== 'tracks') for (const m of d.markers) m.time -= shiftBefore(everywhere, m.time)
  })
  set({ selection: [] })
  setStatus(`Ripple deleted ${ids.size} event${ids.size > 1 ? 's' : ''}`)
}

/**
 * Delete key: removes the time-selection portion or the selected events (or
 * the selected track). Ripples when Auto Ripple is on or `forceRipple` is set.
 */
export function deleteCommand(forceRipple: boolean): void {
  const { options, selection } = get()
  const ripple = forceRipple || options.autoRipple
  if (timeSelectionActive()) deleteTimeSelection(ripple)
  else if (ripple && selection.length > 0) rippleDeleteSelection()
  else deleteSelection()
}

export function setRippleMode(rippleMode: RippleMode): void {
  set((s) => ({ options: { ...s.options, rippleMode, autoRipple: true } }))
  setStatus(`Auto Ripple: ${RIPPLE_LABELS[rippleMode]}`)
}

export const RIPPLE_LABELS: Record<RippleMode, string> = {
  tracks: 'Affected tracks',
  tracksMarkers: 'Affected tracks and markers',
  all: 'All tracks and markers'
}

// Time selection (loop region): not part of the undoable project, like the cursor.

export function setTimeSelection(range: TimeRange | null): void {
  set({ timeSelection: range && range.end > range.start ? range : null })
}

export const clearTimeSelection = (): void => set({ timeSelection: null })

/**
 * Events a time-selection edit applies to: the selected events that overlap
 * the range, or every overlapping event when none of the selected ones do.
 */
function rangeTargets(range: TimeRange): TimelineEvent[] {
  const { project, selection } = get()
  const inRange = project.events.filter((e) => e.start < range.end && eventEnd(e) > range.start)
  const selected = new Set(selection)
  const chosen = inRange.filter((e) => selected.has(e.id))
  return chosen.length > 0 ? chosen : inRange
}

/** True when Delete/S should act on the time selection rather than on whole events. */
export function timeSelectionActive(): boolean {
  const { timeSelection, selection, project } = get()
  if (!timeSelection) return false
  if (selection.length === 0) return true
  const selected = new Set(selection)
  return project.events.some(
    (e) => selected.has(e.id) && e.start < timeSelection.end && eventEnd(e) > timeSelection.start
  )
}

/** Splits events at both edges of the time selection. */
export function splitAtTimeSelection(): void {
  const range = get().timeSelection
  if (!range) return
  const targets = rangeTargets(range)
  if (targets.length === 0) {
    setStatus('No events in the time selection')
    return
  }
  commit((d) => {
    const ids = new Set(targets.map((e) => e.id))
    const right = splitInDraft(d, ids, range.start)
    splitInDraft(d, new Set([...ids, ...right]), range.end)
  })
  setStatus(`Split ${targets.length} event${targets.length > 1 ? 's' : ''} at the selection edges`)
}

/**
 * Removes the part of the events inside the time selection. With ripple, later
 * events move left to close the gap: per the Auto Ripple mode when it is on;
 * otherwise every track when the whole range was cut, or only the tracks of
 * the selected events.
 */
export function deleteTimeSelection(ripple: boolean): void {
  const range = get().timeSelection
  if (!range) return
  const targets = rangeTargets(range)
  if (targets.length === 0 && !ripple) {
    setStatus('No events in the time selection')
    return
  }
  const { selection, options } = get()
  const wholeRange = !targets.some((e) => selection.includes(e.id))
  const scope: RippleMode = options.autoRipple ? options.rippleMode : wholeRange ? 'all' : 'tracks'
  const tracks = new Set(targets.map((e) => e.trackId))
  const gap = range.end - range.start
  commit((d) => {
    const ids = new Set(targets.map((e) => e.id))
    const right = splitInDraft(d, ids, range.start)
    const pieces = new Set([...ids, ...right])
    splitInDraft(d, pieces, range.end)
    d.events = d.events.filter((e) => !(pieces.has(e.id) && e.start >= range.start && e.start + e.length <= range.end))
    if (!ripple) return
    for (const e of d.events) {
      if (e.start >= range.end && (scope === 'all' || tracks.has(e.trackId))) e.start -= gap
    }
    if (scope !== 'tracks') {
      d.markers = d.markers.filter((m) => m.time < range.start || m.time >= range.end)
      for (const m of d.markers) if (m.time >= range.end) m.time -= gap
    }
  })
  if (ripple) {
    set({ selection: [], timeSelection: null })
    setCursor(range.start)
  } else {
    set({ selection: [] })
  }
  setStatus(ripple ? 'Ripple deleted the time selection' : 'Deleted the time selection')
}

/** Keeps only the part of the events inside the time selection (Trim to Time Selection). */
export function trimToTimeSelection(): void {
  const range = get().timeSelection
  if (!range) return
  const targets = new Set(rangeTargets(range).map((e) => e.id))
  if (targets.size === 0) return
  commit((d) => {
    for (const e of d.events) {
      if (!targets.has(e.id)) continue
      const start = Math.max(e.start, range.start)
      const end = Math.min(e.start + e.length, range.end)
      const media = mediaById(e.mediaId)
      if ((media && media.kind !== 'image') || e.text) e.offset += Math.round((start - e.start) * e.rate)
      e.start = start
      e.length = end - start
      e.fadeIn = Math.min(e.fadeIn, e.length)
      e.fadeOut = Math.min(e.fadeOut, e.length - e.fadeIn)
    }
  })
  setStatus(`Trimmed ${targets.size} event${targets.size > 1 ? 's' : ''} to the selection`)
}

export function selectEventsInTimeSelection(): void {
  const range = get().timeSelection
  if (!range) return
  const ids = get()
    .project.events.filter((e) => e.start < range.end && eventEnd(e) > range.start)
    .map((e) => e.id)
  set({ selection: ids, selectedTrackId: null })
}

export function zoomToTimeSelection(): void {
  const range = get().timeSelection
  if (!range) return
  const seconds = (range.end - range.start) / FLICKS_PER_SECOND
  const pxPerSecond = Math.min(
    MAX_PX_PER_SECOND,
    Math.max(MIN_PX_PER_SECOND, (timelineViewport.width * 0.9) / Math.max(seconds, 0.1))
  )
  const left = (range.start / FLICKS_PER_SECOND) * pxPerSecond - timelineViewport.width * 0.05
  setView({ pxPerSecond, scrollX: Math.max(0, left) })
}

export function removeFadesFromSelection(): void {
  const ids = new Set(get().selection)
  commit((d) => {
    for (const e of d.events) {
      if (!ids.has(e.id)) continue
      e.fadeIn = 0
      e.fadeOut = 0
    }
  })
}

/** Fade Type: the curve of the fade in or out of the events (and of their groups). */
export function setFadeCurve(eventIds: string[], side: 'in' | 'out', curve: FadeCurve): void {
  const ids = new Set(expandGroups(eventIds, get().project.events))
  if (ids.size === 0) return
  commit((d) => {
    for (const e of d.events) {
      if (!ids.has(e.id)) continue
      if (side === 'in') e.fadeInCurve = curve
      else e.fadeOutCurve = curve
    }
  })
  setStatus(`Fade ${side} curve: ${curve}`)
}

/** The level line of `kind` events among `eventIds` to `gain`, as one undo step; returns how many changed. */
function setEventLevel(eventIds: string[], kind: TrackKind, gain: number, max: number): number {
  const ids = new Set(eventIds)
  const value = Math.min(max, Math.max(0, Number.isFinite(gain) ? gain : 1))
  const targets = get().project.events.filter((e) => ids.has(e.id) && e.kind === kind)
  if (targets.length === 0) return 0
  const target = new Set(targets.map((e) => e.id))
  commit((d) => {
    for (const e of d.events) if (target.has(e.id)) e.gain = value
  })
  const what = kind === 'audio' ? 'Volume' : 'Opacity'
  setStatus(`${what} ${formatLevel(kind, value).replace(/^opacity /, '')} on ${targets.length} event${targets.length === 1 ? '' : 's'}`)
  return targets.length
}

/**
 * Volume of audio events (their level line in the timeline): linear gain, 1 =
 * as recorded, 0 = silent, at most +24 dB. Other events in `eventIds` are left
 * alone. Returns how many events changed.
 */
export const setEventGain = (eventIds: string[], gain: number): number => setEventLevel(eventIds, 'audio', gain, MAX_EVENT_GAIN)

/** Opacity of video events (clips, pictures, text, shapes): 1 = opaque, 0 = transparent. Returns how many changed. */
export const setEventOpacity = (eventIds: string[], opacity: number): number => setEventLevel(eventIds, 'video', opacity, 1)

// Volume envelopes

/** Audio events with a file: those can have a volume envelope. */
export const canHaveEnvelope = (e: TimelineEvent): boolean => e.kind === 'audio' && !isGenerated(e) && !!mediaById(e.mediaId)

/** The audio events a volume envelope command acts on: `eventIds` and the sound grouped with them. */
export function envelopeTargets(eventIds: string[]): TimelineEvent[] {
  const { events } = get().project
  const ids = new Set(expandGroups(eventIds, events))
  return events.filter((e) => ids.has(e.id) && canHaveEnvelope(e))
}

/**
 * Volume Envelope (V): gives the audio events (and the sound of selected
 * clips) a flat 0 dB envelope to shape with points, or removes it when they
 * all have one. Returns true when added, false when removed, null when there
 * was nothing to change.
 */
export function toggleVolumeEnvelope(eventIds: string[]): boolean | null {
  const targets = envelopeTargets(eventIds)
  if (targets.length === 0) {
    setStatus('Select an audio event (or a clip with sound) for its volume envelope')
    return null
  }
  const add = targets.some((e) => e.envelope.length === 0)
  const ids = new Set(targets.map((e) => e.id))
  commit((d) => {
    for (const e of d.events) {
      if (!ids.has(e.id)) continue
      if (!add) e.envelope = []
      else if (e.envelope.length === 0) e.envelope = [{ time: e.offset, gain: 1 }]
    }
  })
  setStatus(
    add
      ? 'Volume envelope added: double-click the yellow line to add points, drag them (Shift: fine), right-click a point to delete it'
      : `Volume envelope removed from ${targets.length} event${targets.length === 1 ? '' : 's'}`
  )
  return add
}

/** Adds a point to an event's envelope at source time `time`, on the line (no change in level). Returns its index, -1 if none. */
export function addEnvelopePoint(eventId: string, time: Flicks): number {
  const event = get().project.events.find((e) => e.id === eventId)
  if (!event || !canHaveEnvelope(event)) return -1
  const t = Math.round(time)
  const existing = event.envelope.findIndex((p) => p.time === t)
  if (existing >= 0) return existing
  const point = { time: t, gain: envelopeAt(event.envelope, t) }
  const index = event.envelope.filter((p) => p.time < t).length
  commit((d) => {
    const e = d.events.find((x) => x.id === eventId)
    if (e) e.envelope.splice(index, 0, point)
  })
  return index
}

/** Removes a point; removing the last one removes the envelope. */
export function removeEnvelopePoint(eventId: string, index: number): void {
  commit((d) => {
    const e = d.events.find((x) => x.id === eventId)
    if (e && index >= 0 && index < e.envelope.length) e.envelope.splice(index, 1)
  })
}

/** Sets the level of one point (0 dB = 1). */
export function setEnvelopePointGain(eventId: string, index: number, gain: number): void {
  commit((d) => {
    const p = d.events.find((x) => x.id === eventId)?.envelope[index]
    if (p) p.gain = clampEnvelopeGain(gain)
  })
}

/** Flat at 0 dB again, one point at the clip's start. */
export function resetEnvelope(eventId: string): void {
  commit((d) => {
    const e = d.events.find((x) => x.id === eventId)
    if (e && e.envelope.length) e.envelope = [{ time: e.offset, gain: 1 }]
  })
}

/**
 * The whole envelope of audio events (and the sound grouped with them) from
 * points at timeline times: each event gets them in its own source time,
 * sorted, levels between silence and +6 dB (several at one time: the last one
 * counts); no points removes it. One undo step. Returns how many events changed.
 */
export function setVolumeEnvelope(eventIds: string[], points: readonly VolumePoint[]): number {
  const targets = envelopeTargets(eventIds)
  const envelopes = new Map<string, VolumePoint[]>()
  for (const e of targets) {
    const byTime = new Map<number, number>()
    for (const p of points) if (Number.isFinite(p.time)) byTime.set(sourceTime(e, Math.round(p.time)), clampEnvelopeGain(p.gain))
    envelopes.set(e.id, [...byTime].map(([time, gain]) => ({ time, gain })).sort((a, b) => a.time - b.time))
  }
  if (envelopes.size === 0) return 0
  commit((d) => {
    for (const e of d.events) {
      const envelope = envelopes.get(e.id)
      if (envelope) e.envelope = envelope
    }
  })
  return envelopes.size
}

/** Events whose speed can change: media with a duration (not stills or text). */
export function canStretch(e: TimelineEvent): boolean {
  if (isGenerated(e)) return false
  const media = mediaById(e.mediaId)
  return !!media && media.kind !== 'image'
}

/** The events a slip moves: `eventIds` and their groups, media with a duration only. */
export function slipTargets(eventIds: string[]): TimelineEvent[] {
  const { events } = get().project
  const ids = new Set(expandGroups(eventIds, events))
  return events.filter((e) => ids.has(e.id) && canStretch(e))
}

/** How far (source time) `events` can slip together: back to the start of their files, on to the end. */
export function slipRange(events: readonly TimelineEvent[]): { lo: Flicks; hi: Flicks } {
  let lo = -Infinity
  let hi = Infinity
  for (const e of events) {
    const media = mediaById(e.mediaId)
    if (!media) continue
    lo = Math.max(lo, -e.offset)
    hi = Math.min(hi, media.duration - e.offset - sourceLength(e))
  }
  // A clip already reaching past its file (a file replaced by a shorter one) can still slip back.
  return { lo: Math.min(0, lo), hi: Math.max(0, hi) }
}

/**
 * Slip: the part of the file an event plays moves under it, while the event
 * keeps its place and length (Alt+drag in the timeline). `delta` is source
 * time: positive plays later material, negative earlier. The grouped events
 * (a clip's sound) slip along; Pan/Crop, mask and envelope keys stay with the
 * picture and sound they belong to. Returns the shift applied (flicks).
 */
export function slipEvents(eventIds: string[], delta: Flicks): Flicks {
  const targets = slipTargets(eventIds)
  if (targets.length === 0) return 0
  const { lo, hi } = slipRange(targets)
  const shift = Math.round(Math.min(hi, Math.max(lo, delta)))
  if (shift === 0) return 0
  const ids = new Set(targets.map((e) => e.id))
  commit((d) => {
    for (const e of d.events) if (ids.has(e.id)) e.offset += shift
  })
  setStatus(`Slipped ${targets.length} event${targets.length === 1 ? '' : 's'} ${shift > 0 ? 'later' : 'earlier'} in the source by ${(Math.abs(shift) / FLICKS_PER_SECOND).toFixed(2)} s`)
  return shift
}

/**
 * Playback rate presets: the events (and their groups) play the same part of
 * the media faster or slower, so they get shorter or longer. With Auto Ripple,
 * later events on the affected tracks follow.
 */
export function setPlaybackRate(eventIds: string[], rate: number): number {
  const { project, options } = get()
  const r = clampRate(rate)
  const ids = new Set(expandGroups(eventIds, project.events).filter((id) => project.events.some((e) => e.id === id && canStretch(e))))
  if (ids.size === 0) {
    setStatus('Select a video or audio clip to change its speed')
    return 0
  }
  const frameRate = project.settings.frameRate
  const frame = frameFlicks(frameRate)
  const before = new Map(project.events.map((e) => [e.id, e.start]))
  const changes: { id: string; trackId: string; end: Flicks; delta: Flicks }[] = []
  commit((d) => {
    for (const e of d.events) {
      if (!ids.has(e.id)) continue
      let length = Math.max(frame, Math.round(sourceLength(e) / r))
      if (options.quantize) length = Math.max(frame, quantizeToFrame(length, frameRate))
      // Rounding to frames must not read past the end of the media.
      const media = mediaById(e.mediaId)
      const available = media && media.duration > 0 ? media.duration - e.offset : Infinity
      if (length * r > available) {
        const fit = Math.floor(available / r)
        length = Math.max(frame, options.quantize ? floorToFrame(fit, frameRate) : fit)
      }
      changes.push({ id: e.id, trackId: e.trackId, end: e.start + e.length, delta: length - e.length })
      e.length = length
      e.rate = r
      e.fadeIn = Math.min(e.fadeIn, e.length)
      e.fadeOut = Math.min(e.fadeOut, e.length - e.fadeIn)
    }
    if (!options.autoRipple) return
    for (const e of d.events) {
      const start = before.get(e.id) ?? e.start
      let shift = 0
      for (const c of changes) if (c.id !== e.id && c.trackId === e.trackId && c.end <= start) shift += c.delta
      e.start = Math.max(0, e.start + shift)
    }
  })
  setStatus(`Playback rate ${formatRate(r)} on ${ids.size} event${ids.size > 1 ? 's' : ''}`)
  return ids.size
}

/**
 * Spotlight: from `from` to `to`, everything but a rectangle of the frame (center
 * x, y and size w, h as fractions) gets darker, to point at a detail. It is a
 * darkened copy of that part of the clip on the track above, with the
 * rectangle cut out of it; it fades in and out. Returns the new event id.
 */
export function addSpotlight(
  eventId: string,
  range: TimeRange,
  rect: { x: number; y: number; w: number; h: number },
  o: { dim: number; feather: number; fade: Flicks }
): string | null {
  const { project } = get()
  const source = project.events.find((e) => e.id === eventId)
  if (!source || source.kind !== 'video') {
    setStatus('Spotlight needs a video, image or text event')
    return null
  }
  const from = Math.max(range.start, source.start)
  const to = Math.min(range.end, eventEnd(source))
  if (to - from < frameFlicks(project.settings.frameRate)) {
    setStatus('The spotlight must be inside the event')
    return null
  }
  const id = uid()
  commit((d) => {
    const index = d.tracks.findIndex((t) => t.id === source.trackId)
    const above = d.tracks[index - 1]
    const free = above?.kind === 'video' && !d.events.some((e) => e.trackId === above.id && e.start < to && eventEnd(e) > from)
    const track = free ? above : insertTrack(d, 'video', index)
    if (!free) track.name = 'Spotlight'
    const darken = createFx('colorCorrector')
    if (darken) darken.params = { ...darken.params, exposure: Math.max(-2, Math.log2(Math.max(0.05, 1 - o.dim))), saturation: -0.3 }
    const length = to - from
    const fade = Math.min(o.fade, length / 2)
    d.events.push({
      ...source,
      id,
      trackId: track.id,
      start: from,
      length,
      offset: sourceTime(source, from),
      groupId: null,
      fadeIn: fade,
      fadeOut: fade,
      panCrop: source.panCrop.map((k) => ({ ...k })),
      text: source.text ? { ...source.text } : null,
      shape: source.shape ? { ...source.shape } : null,
      fx: [...cloneFx(source.fx), ...(darken ? [darken] : [])],
      mask: { ...DEFAULT_MASK, shape: 'rectangle', space: 'frame', cx: rect.x, cy: rect.y, w: rect.w, h: rect.h, feather: o.feather, invert: true },
      envelope: [],
      transition: null,
      transitionOut: null
    })
  })
  setStatus('Spotlight added')
  return id
}

/**
 * The speaker in a corner over what covers them (screen recordings, B-roll)
 * from `range.start` to `range.end`: a silent copy of that part of their clip
 * on a track above every clip there (captions stay on top), framed in a corner
 * as a box or a circle (the middle of the picture). Returns the new event id.
 */
export function addSpeakerCorner(
  eventId: string,
  range: TimeRange,
  o: { corner: Corner; size: number; shape: 'circle' | 'box'; fade: Flicks }
): string | null {
  const { project } = get()
  const source = project.events.find((e) => e.id === eventId)
  const media = source ? mediaById(source.mediaId) : undefined
  if (!source || source.kind !== 'video' || source.text || !media?.width || !media.height) {
    setStatus('Pick the video clip of the speaker')
    return null
  }
  const from = Math.max(range.start, source.start)
  const to = Math.min(range.end, eventEnd(source))
  if (to - from < frameFlicks(project.settings.frameRate)) {
    setStatus('The time range must be inside the speaker clip')
    return null
  }
  const { width, height } = project.settings
  const overlaps = (e: TimelineEvent): boolean => e.start < to && eventEnd(e) > from
  // The highest clip above the speaker there (captions do not count).
  const own = project.tracks.findIndex((t) => t.id === source.trackId)
  const covering = project.tracks.findIndex(
    (t, i) => i < own && t.kind === 'video' && project.events.some((e) => e.trackId === t.id && !isGenerated(e) && overlaps(e))
  )
  if (covering < 0) {
    setStatus('Nothing covers the speaker there: their face already fills the frame')
    return null
  }
  const id = uid()
  commit((d) => {
    const top = covering
    const above = d.tracks[top - 1]
    const free = above?.kind === 'video' && !d.events.some((e) => e.trackId === above.id && overlaps(e))
    const track = free ? above : insertTrack(d, 'video', top)
    if (!free) track.name = 'Speaker'
    const margin = 0.03 * width
    let panCrop: PanCropKey[]
    let mask: EventMask | null = null
    const at = sourceTime(source, from)
    if (o.shape === 'circle') {
      // A circle `size` wide over the middle of the picture, which is scaled so its height fills it.
      const diameter = o.size * width
      const x = o.corner.endsWith('Right') ? width - margin - diameter / 2 : margin + diameter / 2
      const y = o.corner.startsWith('top') ? margin + diameter / 2 : height - margin - diameter / 2
      const shownWidth = (diameter * media.width) / media.height
      panCrop = [{ time: at, ...placedFrame(media.width, media.height, width, height, x / width, y / height, shownWidth / width), ease: 'smooth' }]
      mask = { ...DEFAULT_MASK, shape: 'ellipse', space: 'frame', cx: x / width, cy: y / height, w: diameter / width, h: diameter / height, feather: 3 }
    } else {
      panCrop = [{ time: at, ...cornerFrame(media.width, media.height, width, height, o.corner, o.size, 0.03), ease: 'smooth' }]
    }
    const length = to - from
    const fade = Math.min(o.fade, length / 2)
    d.events.push({
      ...source,
      id,
      trackId: track.id,
      start: from,
      length,
      offset: at,
      groupId: null,
      fadeIn: fade,
      fadeOut: fade,
      panCrop,
      mask,
      fx: cloneFx(source.fx),
      envelope: [],
      transition: null,
      transitionOut: null
    })
  })
  setStatus('Speaker in the corner')
  return id
}

/** Keyframes in the other direction: source times flipped, each segment keeping its ease. */
function reverseKeys(keys: readonly PanCropKey[], flip: (t: Flicks) => Flicks): PanCropKey[] {
  const n = keys.length
  return keys.map((_, i) => {
    const k = keys[n - 1 - i]
    // A segment's ease is on its first key, which is now at the other end.
    return { ...k, time: flip(k.time), ease: i < n - 1 ? keys[n - 2 - i].ease : k.ease }
  })
}

/**
 * Moves events onto media that plays theirs backwards (Reverse): source time s
 * becomes `end - s`. Place and length stay; Pan/Crop keys, mask shapes and
 * volume points stay on the same picture and sound. Returns the count.
 */
export function reverseEventMedia(swaps: ReadonlyMap<string, { mediaId: string; end: Flicks }>): number {
  let count = 0
  commit((d) => {
    for (const e of d.events) {
      const swap = swaps.get(e.id)
      if (!swap) continue
      const flip = (t: Flicks): Flicks => swap.end - t
      e.offset = Math.max(0, flip(e.offset + sourceLength(e)))
      e.mediaId = swap.mediaId
      e.panCrop = reverseKeys(e.panCrop, flip)
      e.envelope = e.envelope.map((p) => ({ ...p, time: flip(p.time) })).reverse()
      if (e.mask) {
        e.mask.path = e.mask.path.map((k) => ({ time: flip(k.time), points: k.points.map(([x, y]) => [x, y] as [number, number]) })).reverse()
        if (e.mask.smart) e.mask.smart.time = flip(e.mask.smart.time)
      }
      count++
    }
  })
  setStatus(count ? `Reversed ${count} event${count > 1 ? 's' : ''}` : 'Nothing to reverse')
  return count
}

export function groupSelection(): void {
  const selection = new Set(get().selection)
  if (selection.size < 2) {
    setStatus('Select at least two events to group')
    return
  }
  const groupId = uid()
  commit((d) => {
    for (const e of d.events) if (selection.has(e.id)) e.groupId = groupId
  })
  setStatus('Events grouped')
}

export function ungroupSelection(): void {
  const selection = new Set(get().selection)
  if (selection.size === 0) return
  commit((d) => {
    for (const e of d.events) if (selection.has(e.id)) e.groupId = null
  })
  setStatus('Events ungrouped')
}

export function addMarkerAt(time: Flicks): void {
  const { project, options } = get()
  const t = options.quantize ? quantizeToFrame(Math.max(0, time), project.settings.frameRate) : Math.max(0, time)
  if (project.markers.some((m) => m.time === t)) return
  commit((d) => {
    d.markers.push({ id: uid(), time: t, label: String(d.markers.length + 1) })
    d.markers.sort((a, b) => a.time - b.time)
  })
  setStatus('Marker added')
}

export const addMarkerAtCursor = (): void => addMarkerAt(get().cursor)

export function removeMarker(markerId: string): void {
  commit((d) => {
    d.markers = d.markers.filter((m) => m.id !== markerId)
  })
}

/** Names a marker (a chapter title for Copy Markers as YouTube Chapters). An empty name numbers it again. */
export function renameMarker(markerId: string, label: string): void {
  const { markers } = get().project
  const index = markers.findIndex((m) => m.id === markerId)
  if (index < 0) return
  const name = label.replace(/\s+/g, ' ').trim() || String(index + 1)
  if (markers[index].label === name) return
  commit((d) => {
    const m = d.markers.find((x) => x.id === markerId)
    if (m) m.label = name
  })
}

/**
 * Copy Markers as YouTube Chapters: the list for the video description on
 * the clipboard; the status line says what would keep YouTube from showing it.
 */
export async function copyChapters(): Promise<ChapterList> {
  const { project } = get()
  const list = youtubeChapters(project.markers, projectEnd(project))
  if (project.markers.length === 0) {
    setStatus('Add markers where the chapters start (M), name them with a double-click, then copy them again')
    return list
  }
  await (bridge ? bridge.copyText(list.text) : navigator.clipboard.writeText(list.text))
  const count = `${list.chapters.length} chapter${list.chapters.length === 1 ? '' : 's'} copied for the YouTube description`
  setStatus(list.problems.length ? `${count} · ${list.problems.join(' · ')}` : count)
  return list
}

// Project

export function setProjectSettings(settings: ProjectSettings): void {
  commit((d) => {
    d.settings = { ...settings, frameRate: { ...settings.frameRate } }
  })
  setStatus(`Project: ${settings.width}x${settings.height}`)
}

export function setFrameSize(width: number, height: number): void {
  commit((d) => {
    d.settings.width = width
    d.settings.height = height
  })
  setStatus(`Project: ${width}x${height}`)
}

export function matchProjectToMedia(mediaId: string): void {
  const media = mediaById(mediaId)
  if (!media || !media.width || !media.height) return
  const { settings } = get().project
  setProjectSettings({
    ...settings,
    width: media.width,
    height: media.height,
    frameRate: media.fps > 0 ? nearestStandardRate(media.fps) : settings.frameRate
  })
}

// Pan/crop

/** Opens Event Pan/Crop for an event, or for the first selected video event. */
export function openPanCrop(eventId?: string): void {
  const { project, selection } = get()
  const candidates = eventId ? [eventId] : selection
  const event = project.events.find((e) => candidates.includes(e.id) && e.kind === 'video')
  if (!event) {
    setStatus('Select a video event to open Event Pan/Crop')
    return
  }
  // The window works at the cursor: from outside the event it starts at the
  // event's first frame (its start keyframe), not at its last one.
  const { cursor } = get()
  if (cursor < event.start || cursor >= eventEnd(event)) setCursor(event.start)
  set({ dialog: { kind: 'panCrop', eventId: event.id } })
}

/** `coalesce`: changes with the same key in a row (arrow key nudges) are one undo step. */
export function setPanCropKeys(eventId: string, keys: PanCropKey[], coalesce?: string): void {
  const apply = (d: Draft<Project>): void => {
    const event = d.events.find((e) => e.id === eventId)
    if (event) event.panCrop = keys.map((k) => ({ ...k }))
  }
  if (gestureBase) updateGesture(apply)
  else if (coalesce) commitCoalesced(coalesce, apply)
  else commit(apply)
}

/** Replaces the Pan/Crop keyframes of several events in one undo step (Auto Reframe). */
export function setPanCropForEvents(keys: Map<string, PanCropKey[]>): void {
  if (keys.size === 0) return
  commit((d) => {
    for (const e of d.events) {
      const k = keys.get(e.id)
      if (k) e.panCrop = k.map((key) => ({ ...key }))
    }
  })
}

/**
 * Reframes video events to the project frame: `fill` crops so there are no
 * black bars (16:9 footage in a 9:16 project), `fit` restores the default.
 * Both keep a rotation (a quarter turn fits or fills the turned picture).
 * Applies to the selected events, or to every video event when none is selected.
 */
export function reframeVideoEvents(mode: 'fill' | 'fit'): void {
  const { project, selection } = get()
  const { width, height } = project.settings
  const selected = new Set(selection)
  const targets = new Set(
    project.events.filter((e) => e.kind === 'video' && (selected.size === 0 || selected.has(e.id))).map((e) => e.id)
  )
  if (targets.size === 0) {
    setStatus('No video events to reframe')
    return
  }
  commit((d) => {
    for (const event of d.events) {
      if (!targets.has(event.id)) continue
      if (mode === 'fit' && event.panCrop.every((k) => k.rotation === 0 && k.stretch === 1)) {
        event.panCrop = []
        continue
      }
      const media = mediaById(event.mediaId)
      if (!media || !media.width || !media.height) continue
      const zoomFor = (rotation: number, stretch: number): number => framingZoom(mode, rotation, media.width, media.height, width, height, stretch)
      if (event.panCrop.length === 0) {
        event.panCrop = [{ time: event.offset, cx: 0.5, cy: 0.5, zoom: zoomFor(0, 1), rotation: 0, stretch: 1, ease: 'smooth' }]
        continue
      }
      for (const key of event.panCrop) {
        key.zoom = zoomFor(key.rotation, key.stretch)
        if (mode === 'fit') {
          key.cx = 0.5
          key.cy = 0.5
        }
      }
    }
  })
  setStatus(mode === 'fill' ? `Filled frame on ${targets.size} event(s)` : `Reset framing on ${targets.size} event(s)`)
}

/**
 * Turns video, image and text events clockwise on screen by `degrees`, or back
 * upright with 'reset'. Media events turn every Pan/Crop keyframe around the
 * picture's center, so an animation keeps its motion. Returns the count.
 */
export function rotateEvents(ids: readonly string[], degrees: number | 'reset'): number {
  const { project } = get()
  const { width, height } = project.settings
  const wanted = new Set(ids)
  const targets = new Set(
    project.events
      .filter((e) => wanted.has(e.id) && e.kind === 'video')
      .filter((e) => isGenerated(e) || (mediaById(e.mediaId)?.width ?? 0) > 0)
      .map((e) => e.id)
  )
  if (targets.size === 0) {
    setStatus('Select a video, image or text event to rotate')
    return 0
  }
  commit((d) => {
    for (const event of d.events) {
      if (!targets.has(event.id)) continue
      if (event.text) {
        event.text.rotation = degrees === 'reset' ? 0 : normalizeAngle(event.text.rotation + degrees)
        continue
      }
      if (event.shape) {
        // Arrows have no upright: 'reset' leaves them as they point.
        if (degrees === 'reset') event.shape.rotation = 0
        else Object.assign(event.shape, turnShape(event.shape, degrees, width, height))
        if (event.shape.kind !== 'arrow') event.shape.rotation = normalizeAngle(event.shape.rotation)
        continue
      }
      const media = mediaById(event.mediaId) as MediaItem
      if (degrees === 'reset' && event.panCrop.every((k) => k.rotation === 0)) continue
      const keys = event.panCrop.length > 0 ? event.panCrop : [{ time: event.offset, ...DEFAULT_PANCROP, ease: 'smooth' as const }]
      const turned = keys.map((k) => ({
        ...k,
        ...turnState(k, degrees === 'reset' ? k.rotation : degrees, media.width, media.height, width, height)
      }))
      // Whole turns off the first keyframe, the same for all so the interpolation keeps its direction.
      const turns = Math.round(turned[0].rotation / 360) * 360
      event.panCrop = turned.map((k) => ({ ...k, rotation: k.rotation - turns }))
    }
  })
  const label = degrees === 'reset' ? 'upright' : `${degrees > 0 ? '+' : ''}${degrees}°`
  setStatus(`Rotated ${targets.size} event(s) ${label}`)
  return targets.size
}

// Text

export const TEXT_DEFAULT_LENGTH = secondsToFlicks(4)

/**
 * Adds a text event from a preset. Without a target track it goes on a video
 * track at the top that is free at that time (created if needed), so titles
 * stay in front of the footage.
 */
export function addTextEvent(presetId: string, at: Flicks, trackId?: string | 'new' | null): string | null {
  const preset = presetById(presetId)
  if (!preset) return null
  const id = addGeneratedEvent(at, TEXT_DEFAULT_LENGTH, trackId, 'Text', { text: { ...preset.content }, shape: null })
  set({ selection: [id], selectedTrackId: null, dialog: { kind: 'text', eventId: id } })
  setStatus(`Added text: ${preset.label}`)
  return id
}

/**
 * Adds a text or shape event (one undo step). Without a target track it goes
 * on a video track at the top that is free at that time (created if needed,
 * named `trackName`), so it stays in front of the footage.
 */
function addGeneratedEvent(
  at: Flicks,
  length: Flicks,
  trackId: string | 'new' | null | undefined,
  trackName: string,
  content: Pick<TimelineEvent, 'text' | 'shape'>
): string {
  const { project, options } = get()
  const rate = project.settings.frameRate
  const start = Math.max(0, options.quantize ? quantizeToFrame(at, rate) : at)
  const end = start + length
  const id = uid()
  commit((d) => {
    const busy = (t: Track): boolean => d.events.some((e) => e.trackId === t.id && e.start < end && eventEnd(e) > start)
    let track: Track | undefined
    if (trackId && trackId !== 'new') {
      const target = d.tracks.find((t) => t.id === trackId && t.kind === 'video')
      // Dropped on footage: a new track just above instead of crossfading into it.
      if (target && busy(target)) {
        track = insertTrack(d, 'video', d.tracks.indexOf(target))
        track.name = trackName
      } else {
        track = target
      }
    }
    if (!track && trackId !== 'new') {
      const first = d.tracks.findIndex((t) => t.kind === 'video')
      const top = first >= 0 ? d.tracks[first] : undefined
      if (top && !busy(top)) track = top
    }
    if (!track) {
      // New tracks go above the other video tracks so titles and shapes stay in front.
      const firstVideo = d.tracks.findIndex((t) => t.kind === 'video')
      track = insertTrack(d, 'video', Math.max(0, firstVideo))
      track.name = trackName
    }
    d.events.push({
      id,
      trackId: track.id,
      mediaId: '',
      kind: 'video',
      start,
      length,
      offset: 0,
      fadeIn: 0,
      fadeOut: 0,
      fadeInCurve: DEFAULT_FADE_CURVE,
      fadeOutCurve: DEFAULT_FADE_CURVE,
      rate: 1,
      groupId: null,
      gain: 1,
      panCrop: [],
      ...content,
      mask: null,
      fx: [],
      envelope: [],
      transition: null,
      transitionOut: null
    })
  })
  return id
}

// Shapes

export const SHAPE_DEFAULT_LENGTH = secondsToFlicks(4)

/**
 * Adds a shape event from a preset (rectangle, ellipse, arrow, solid), sized
 * for the frame, with `patch` over it (one undo step). It goes on a free track
 * at the top like text, is selected and shows its handles in the preview.
 */
export function addShapeEvent(
  presetId: string,
  at: Flicks,
  trackId?: string | 'new' | null,
  o: { length?: Flicks; patch?: Partial<ShapeContent> } = {}
): string | null {
  const { width, height } = get().project.settings
  const base = shapeForFrame(presetId, width, height)
  const preset = shapePresetById(presetId)
  if (!base || !preset) return null
  const shape = { ...base, ...o.patch }
  const id = addGeneratedEvent(at, o.length ?? SHAPE_DEFAULT_LENGTH, trackId, 'Shapes', { text: null, shape })
  set({ selection: [id], selectedTrackId: null })
  setStatus(`Added ${preset.label.toLowerCase()}: drag its handles in the preview, double-click it for colors and outline`)
  return id
}

/** Changes a shape; changes of the same field in a row are one undo step. */
export function updateShape(eventId: string, patch: Partial<ShapeContent>, field = 'shape'): void {
  commitCoalesced(`shape:${eventId}:${field}`, (d) => {
    const event = d.events.find((e) => e.id === eventId)
    if (event?.shape) Object.assign(event.shape, patch)
  })
}

/** Shows another kind of shape in the same place (a box becomes an arrow along its diagonal). */
export function setShapeKind(eventId: string, kind: ShapeKind): void {
  const { width, height } = get().project.settings
  commit((d) => {
    const event = d.events.find((e) => e.id === eventId)
    if (event?.shape) event.shape = convertShape(event.shape, kind, width, height)
  })
}

export function openShapeEditor(eventId?: string): void {
  const { project, selection } = get()
  const candidates = eventId ? [eventId] : selection
  const event = project.events.find((e) => candidates.includes(e.id) && e.shape)
  if (!event) {
    setStatus('Select a shape event to edit it')
    return
  }
  set({ dialog: { kind: 'shape', eventId: event.id } })
}

/**
 * Adds one text event per caption on a new "Captions" track above the video.
 * Word timings (seconds on the same clock as the captions) are kept on each
 * event for the word-by-word styles. `exact` keeps the times as they are (subtitle
 * files) instead of bridging short pauses; `trackName` names the track (and the
 * free track of that name to reuse).
 */
export function addCaptionEvents(
  captions: CaptionChunk[],
  origin: Flicks,
  presetId: string,
  place: { exact?: boolean; trackName?: string } = {}
): number {
  const preset = presetById(presetId)
  if (!preset || captions.length === 0) return 0
  const { project, options } = get()
  const rate = project.settings.frameRate
  const frame = frameFlicks(rate)
  const sorted = [...captions].sort((a, b) => a.start - b.start)
  const ids: string[] = []
  // A Captions track with room for all of them is reused (captions made a part at a time stay together).
  const name = place.trackName ?? 'Captions'
  const from = origin + secondsToFlicks(sorted[0].start)
  const to = origin + secondsToFlicks(Math.max(...sorted.map((c) => c.end)))
  commit((d) => {
    const firstVideo = d.tracks.findIndex((t) => t.kind === 'video')
    const free = d.tracks.find(
      (t) => t.kind === 'video' && t.name === name && !d.events.some((e) => e.trackId === t.id && e.start < to && e.start + e.length > from)
    )
    const track = free ?? insertTrack(d, 'video', Math.max(0, firstVideo))
    track.name = name
    sorted.forEach((c, i) => {
      // Never overlap the next caption (that would become a crossfade), but
      // bridge short pauses so captions do not flicker off between phrases.
      const next = sorted[i + 1]?.start
      const endSeconds = next === undefined ? c.end : !place.exact && next - c.end < 0.4 ? next : Math.min(c.end, next)
      let start = origin + secondsToFlicks(c.start)
      let end = origin + secondsToFlicks(endSeconds)
      if (options.quantize) {
        start = quantizeToFrame(start, rate)
        end = quantizeToFrame(end, rate)
      }
      if (end - start < frame) end = start + frame
      const toEvent = (seconds: number): number => (origin + secondsToFlicks(seconds) - start) / FLICKS_PER_SECOND
      const id = uid()
      ids.push(id)
      d.events.push({
        id,
        trackId: track.id,
        mediaId: '',
        kind: 'video',
        start,
        length: end - start,
        offset: 0,
        fadeIn: 0,
        fadeOut: 0,
        fadeInCurve: DEFAULT_FADE_CURVE,
        fadeOutCurve: DEFAULT_FADE_CURVE,
        rate: 1,
        groupId: null,
        gain: 1,
        panCrop: [],
        text: {
          ...preset.content,
          text: c.text,
          words: c.words.length
            ? c.words.map((w) => ({ text: w.text, start: toEvent(w.start), end: toEvent(w.end), ...(w.src ? { src: w.src } : {}) }))
            : null
        },
        shape: null,
        mask: null,
        fx: [],
        envelope: [],
        transition: null,
        transitionOut: null
      })
    })
  })
  set({ selection: ids, selectedTrackId: null })
  setStatus(`Added ${ids.length} captions`)
  return ids.length
}

/** Copies a text event's look (not its words, text or timing) to the other text events on its track. */
export function applyTextStyleToTrack(eventId: string): number {
  const source = get().project.events.find((e) => e.id === eventId)
  if (!source?.text) return 0
  const { text: _text, words: _words, ...style } = source.text
  let count = 0
  commit((d) => {
    for (const e of d.events) {
      if (e.id === eventId || e.trackId !== source.trackId || !e.text) continue
      Object.assign(e.text, style)
      count++
    }
  })
  setStatus(`Style applied to ${count} text event${count === 1 ? '' : 's'} on the track`)
  return count
}

export function updateText(eventId: string, patch: Partial<TextContent>, field = 'text'): void {
  commitCoalesced(`text:${eventId}:${field}`, (d) => {
    const event = d.events.find((e) => e.id === eventId)
    if (!event?.text) return
    const words = event.text.words
    Object.assign(event.text, patch)
    // Editing a caption keeps its word timings in step with the new words.
    if (patch.text !== undefined && words && patch.words === undefined) event.text.words = retimeWords(words, patch.text)
  })
}

export function setMask(eventId: string, mask: EventMask | null, field = 'mask'): void {
  commitCoalesced(`mask:${eventId}:${field}`, (d) => {
    const event = d.events.find((e) => e.id === eventId)
    if (event) event.mask = mask ? { ...mask } : null
  })
}

/** Replaces an event's mask in one undo step (custom shape edits, Smart Select, tracking); part of a gesture while one runs. */
export function replaceMask(eventId: string, mask: EventMask | null): void {
  const apply = (d: Draft<Project>): void => {
    const event = d.events.find((e) => e.id === eventId)
    if (event) event.mask = mask
  }
  if (gestureBase) updateGesture(apply)
  else commit(apply)
}

export function openMaskEditor(eventId?: string): void {
  const { project, selection } = get()
  const candidates = eventId ? [eventId] : selection
  const event = project.events.find((e) => candidates.includes(e.id) && e.kind === 'video')
  if (!event) {
    setStatus('Select a video or text event to edit its mask')
    return
  }
  // The window is for masking: an event without a mask gets one at once.
  if (!event.mask) replaceMask(event.id, { ...DEFAULT_MASK })
  set({ dialog: { kind: 'mask', eventId: event.id } })
}

export function openTextEditor(eventId?: string): void {
  const { project, selection } = get()
  const candidates = eventId ? [eventId] : selection
  const event = project.events.find((e) => candidates.includes(e.id) && e.text)
  if (!event) {
    setStatus('Select a text event to edit it')
    return
  }
  set({ dialog: { kind: 'text', eventId: event.id } })
}

/** Opens "Save as Sound Effect" for the selected audio event (or the sound of a selected video). */
export function openSaveSoundEffect(eventId?: string): void {
  const { project, selection } = get()
  const ids = eventId ? [eventId] : selection
  const event = ids.map((id) => fxTarget(project, id, 'audio')).find(Boolean)
  if (!event) {
    setStatus('Select an audio event to save it as a sound effect')
    return
  }
  set({ dialog: { kind: 'saveSfx', eventId: event.id } })
}

// Automatic edits

/**
 * Jump cuts: cuts time ranges (timeline time) out of the given events and
 * their groups. 'remove' deletes what is inside and closes the gaps on the
 * affected tracks (one undo step); 'split' only splits there and selects the
 * pieces inside, to review them. Returns how many ranges were cut.
 */
export function cutRanges(eventIds: string[], ranges: TimeRange[], mode: 'remove' | 'split'): number {
  const { project, options } = get()
  const rate = project.settings.frameRate
  const q = (t: Flicks): Flicks => (options.quantize ? quantizeToFrame(t, rate) : t)
  const sorted = mergeIntervals(ranges.map((r) => ({ start: q(r.start), end: q(r.end) })).filter((r) => r.end > r.start)).sort(
    (a, b) => b.start - a.start
  )
  if (sorted.length === 0) return 0
  const ids = new Set(expandGroups(eventIds, project.events))
  const tracks = new Set(project.events.filter((e) => ids.has(e.id)).map((e) => e.trackId))
  const frame = frameFlicks(rate)
  const inside: string[] = []
  let cuts = 0
  commit((d) => {
    // Right to left, so earlier ranges keep their timeline positions.
    for (const range of sorted) {
      const overlapping = new Set(
        d.events.filter((e) => ids.has(e.id) && e.start < range.end && e.start + e.length > range.start).map((e) => e.id)
      )
      if (overlapping.size === 0) continue
      cuts++
      for (const id of splitInDraft(d, overlapping, range.start)) {
        ids.add(id)
        overlapping.add(id)
      }
      for (const id of splitInDraft(d, overlapping, range.end)) ids.add(id)
      const within = (e: TimelineEvent): boolean => ids.has(e.id) && e.start >= range.start && e.start + e.length <= range.end
      if (mode === 'split') {
        for (const e of d.events) if (within(e)) inside.push(e.id)
        continue
      }
      d.events = d.events.filter((e) => !within(e))
      const gap = range.end - range.start
      for (const e of d.events) if (tracks.has(e.trackId) && e.start >= range.end) e.start -= gap
    }
    // One-frame audio fades at the cuts avoid clicks.
    if (mode === 'remove') {
      for (const e of d.events) {
        if (!ids.has(e.id) || e.kind !== 'audio') continue
        const f = Math.min(frame, Math.floor(e.length / 4))
        if (e.fadeIn === 0) e.fadeIn = f
        if (e.fadeOut === 0) e.fadeOut = f
      }
    }
  })
  set({ selection: mode === 'split' ? inside : [...ids].filter((id) => get().project.events.some((e) => e.id === id)) })
  return cuts
}

/** Name of the tracks that hold Blurred Background copies (left out of automatic framing tools). */
export const BACKGROUND_TRACK = 'Background'

/** Video clips the automatic framing tools work on by default: not text, not background copies. */
export function foregroundVideoEvents(): TimelineEvent[] {
  const { project } = get()
  const background = new Set(project.tracks.filter((t) => t.name === BACKGROUND_TRACK).map((t) => t.id))
  return project.events.filter((e) => e.kind === 'video' && !isGenerated(e) && !background.has(e.trackId))
}

/** Video events showing a picture (not text), with a known size. */
function framedEvents(ids: readonly string[]): TimelineEvent[] {
  return get().project.events.filter((e) => {
    if (!ids.includes(e.id) || e.kind !== 'video' || isGenerated(e)) return false
    const media = mediaById(e.mediaId)
    return !!media && media.kind !== 'audio' && media.width > 0 && media.height > 0
  })
}

/**
 * Blurred background layout: each clip is shown whole over a cropped, blurred
 * and darkened copy of itself on a Background track below.
 */
export function blurredBackground(eventIds: readonly string[]): number {
  const targets = framedEvents(eventIds)
  if (targets.length === 0) {
    setStatus('Select a video clip for the blurred background')
    return 0
  }
  const { width, height } = get().project.settings
  const byTrack = new Map<string, TimelineEvent[]>()
  for (const t of targets) byTrack.set(t.trackId, [...(byTrack.get(t.trackId) ?? []), t])
  commit((d) => {
    for (const [sourceTrack, clips] of byTrack) {
      // One background track under each track: reused when its time is free.
      const index = d.tracks.findIndex((tr) => tr.id === sourceTrack)
      const below = d.tracks[index + 1]
      const free = (tr: Track): boolean =>
        !d.events.some((e) => e.trackId === tr.id && clips.some((c) => e.start < eventEnd(c) && eventEnd(e) > c.start))
      let track = below && below.kind === 'video' && below.name === BACKGROUND_TRACK && free(below) ? below : null
      if (!track) {
        track = insertTrack(d, 'video', index + 1)
        track.name = BACKGROUND_TRACK
      }
      for (const t of clips) addBackground(d, t, track)
    }
  })
  setStatus(`Blurred background behind ${targets.length} clip${targets.length === 1 ? '' : 's'}`)
  return targets.length

  /** A cropped, blurred and darkened copy of the clip on the background track; the clip itself is shown whole. */
  function addBackground(d: Draft<Project>, t: TimelineEvent, track: Track): void {
    const media = mediaById(t.mediaId) as MediaItem
    const blur = createFx('blur')
    const darken = createFx('colorCorrector')
    if (blur) blur.params.radius = 70
    if (darken) darken.params.brightness = -0.15
    const copy = JSON.parse(JSON.stringify(t)) as TimelineEvent
    d.events.push({
      ...copy,
      id: uid(),
      trackId: track.id,
      groupId: null,
      mask: null,
      transition: null,
      transitionOut: null,
      panCrop: [{ time: t.offset, ...coverFrame(media.width, media.height, width, height), ease: 'smooth' }],
      fx: [blur, darken].filter((f): f is NonNullable<typeof f> => f !== null)
    })
    const original = d.events.find((e) => e.id === t.id)
    if (original) original.panCrop = []
  }
}

/** Layout: split screen. Two clips on two video tracks: the upper one fills the top half, the other the bottom half. */
export function splitScreen(eventIds: readonly string[]): boolean {
  const targets = framedEvents(eventIds)
  const order = get().project.tracks.map((t) => t.id)
  targets.sort((a, b) => order.indexOf(a.trackId) - order.indexOf(b.trackId) || a.start - b.start)
  if (targets.length !== 2 || targets[0].trackId === targets[1].trackId) {
    setStatus('Split screen: select two video clips on two different video tracks (the upper one goes on top)')
    return false
  }
  const { width, height } = get().project.settings
  commit((d) => {
    targets.forEach((t, i) => {
      const media = mediaById(t.mediaId) as MediaItem
      const e = d.events.find((o) => o.id === t.id)
      if (e) e.panCrop = [{ time: t.offset, ...halfFrame(media.width, media.height, width, height, i === 0 ? 'top' : 'bottom'), ease: 'smooth' }]
    })
  })
  setStatus('Split screen: top and bottom halves (fine-tune in Event Pan/Crop)')
  return true
}

/** Layout: picture in picture. The clips shrink into a corner (reaction videos, facecam). */
export function pictureInPicture(eventIds: readonly string[], corner: Corner, size = 0.4): number {
  const targets = framedEvents(eventIds)
  if (targets.length === 0) {
    setStatus('Select the video clip to put in the corner')
    return 0
  }
  const { width, height } = get().project.settings
  commit((d) => {
    for (const t of targets) {
      const media = mediaById(t.mediaId) as MediaItem
      const e = d.events.find((o) => o.id === t.id)
      if (e) e.panCrop = [{ time: t.offset, ...cornerFrame(media.width, media.height, width, height, corner, size, 0.04), ease: 'smooth' }]
    }
  })
  setStatus('Picture in picture: drag it in the preview to move it, corners to resize')
  return targets.length
}

/** Highlights key words (*word*) or adds emoji in the selected captions, or in all of them. */
export function enhanceCaptions(kind: 'emphasis' | 'emoji'): number {
  const { project, selection } = get()
  const captions = project.events.filter((e) => e.text && e.text.words)
  const selected = captions.filter((e) => selection.includes(e.id))
  const targets = new Set((selected.length ? selected : captions).map((e) => e.id))
  if (targets.size === 0) {
    setStatus('No captions yet: Tools › Generate Captions, or Captions in the Transcript tab')
    return 0
  }
  let changed = 0
  commit((d) => {
    for (const e of d.events) {
      if (!targets.has(e.id) || !e.text) continue
      const next = kind === 'emphasis' ? emphasizeKeywords(e.text.text) : addEmoji(e.text.text)
      if (next === e.text.text) continue
      e.text.text = next
      if (e.text.words) e.text.words = retimeWords(e.text.words, next)
      changed++
    }
  })
  setStatus(kind === 'emphasis' ? `Highlighted key words in ${changed} captions (edit with *word*)` : `Added emoji to ${changed} captions`)
  return changed
}

/**
 * Keeps only these timeline ranges, in order, and removes everything else on
 * every track (gaps closed, markers follow). Returns how many parts went away.
 */
export function keepRanges(keep: readonly TimeRange[]): number {
  const sorted = [...keep].sort((a, b) => a.start - b.start)
  const merged: TimeRange[] = []
  for (const r of sorted) {
    const last = merged[merged.length - 1]
    if (last && r.start <= last.end) last.end = Math.max(last.end, r.end)
    else merged.push({ start: r.start, end: r.end })
  }
  const end = projectEnd(get().project)
  const gaps: TimeRange[] = []
  let at = 0
  for (const r of merged) {
    if (r.start > at) gaps.push({ start: at, end: r.start })
    at = Math.max(at, r.end)
  }
  if (end > at) gaps.push({ start: at, end })
  // From the end, so earlier times stay valid.
  for (const g of gaps.reverse()) {
    clearSelection()
    setTimeSelection(g)
    deleteTimeSelection(true)
  }
  clearTimeSelection()
  return gaps.length
}

/**
 * Moves a stretch of the timeline (every track, markers too) to another time:
 * the gap it leaves closes and the destination opens to make room. One undo step.
 */
export function moveRange(range: TimeRange, to: Flicks): boolean {
  const { start, end } = range
  const length = end - start
  if (length <= 0 || (to > start && to < end)) return false
  commit((d) => {
    const all = new Set(d.events.map((e) => e.id))
    for (const t of [start, end, to]) {
      for (const id of splitInDraft(d, all, t)) all.add(id)
    }
    const block = d.events.filter((e) => e.start >= start && e.start + e.length <= end)
    const moving = new Set(block.map((e) => e.id))
    const blockMarkers = d.markers.filter((m) => m.time >= start && m.time < end)
    // Close the gap, then open one at the destination (counted after the gap closed).
    const target = to >= end ? to - length : to
    for (const e of d.events) if (!moving.has(e.id) && e.start >= end) e.start -= length
    for (const m of d.markers) if (!blockMarkers.includes(m) && m.time >= end) m.time -= length
    for (const e of d.events) if (!moving.has(e.id) && e.start >= target) e.start += length
    for (const m of d.markers) if (!blockMarkers.includes(m) && m.time >= target) m.time += length
    for (const e of block) e.start = target + (e.start - start)
    for (const m of blockMarkers) m.time = target + (m.time - start)
  })
  clearTimeSelection()
  return true
}

/** Replaces the Short candidates (Shorts tab). */
export function setShorts(list: ShortCandidate[]): void {
  set({ shorts: list })
}

/** Text events of a track with something written, by start (what Translate Captions works on). */
export function captionEvents(trackId: string): TimelineEvent[] {
  return get()
    .project.events.filter((e) => e.trackId === trackId && e.text && !e.text.progressBar && e.text.text.trim())
    .toSorted((a, b) => a.start - b.start)
}

/** "Captions (EN)" → "Captions": the name translations of a caption track share. */
const captionBase = (name: string): string => name.replace(/ \([A-Z]{2,3}\)$/, '') || 'Captions'

/**
 * Translate Captions: a track named like the caption track plus the
 * language ("Captions (EN)") just above it, with a copy of each caption in
 * `sourceIds` holding the text at the same index of `texts` ('' leaves that
 * caption out) and its timed words shared over the same span. Translating
 * again into a language replaces that track's captions. The caption track
 * and its other translations are muted, so one language shows: unmuting a
 * track switches. One undo step; returns the new track's id.
 */
export function addTranslatedCaptions(sourceTrackId: string, sourceIds: readonly string[], texts: readonly string[], language: string): string | null {
  const { project } = get()
  const source = project.tracks.find((t) => t.id === sourceTrackId)
  if (!source) return null
  const base = captionBase(source.name)
  const name = `${base} (${language.toUpperCase()})`
  const byId = new Map(project.events.map((e) => [e.id, e]))
  let trackId = ''
  let count = 0
  commit((d) => {
    let track = d.tracks.find((t) => t.kind === 'video' && t.name === name && t.id !== sourceTrackId)
    if (track) d.events = d.events.filter((e) => e.trackId !== track!.id)
    else {
      track = { ...makeTrack('video', d.tracks), name }
      d.tracks.splice(Math.max(0, d.tracks.findIndex((t) => t.id === sourceTrackId)), 0, track)
    }
    trackId = track.id
    for (const t of d.tracks) {
      if (t.kind === 'video' && (t.id === sourceTrackId || (t.name !== base && captionBase(t.name) === base))) t.muted = t.id !== track.id
    }
    sourceIds.forEach((id, i) => {
      const from = byId.get(id)
      const text = texts[i]?.trim()
      if (!from?.text || !text) return
      const words = from.text.words?.length ? retimeWords(from.text.words, text).map(({ src: _src, ...w }) => w) : from.text.words
      d.events.push({ ...structuredClone(from), id: uid(), trackId, groupId: null, text: { ...structuredClone(from.text), text, words } })
      count++
    })
  })
  setStatus(`Added ${count} caption${count === 1 ? '' : 's'} on ${name} (the other caption tracks are muted: unmute one to switch language)`)
  return trackId
}

/** Stores the transcript of a media file (null removes it). */
export function setTranscript(mediaId: string, transcript: MediaTranscript | null): void {
  set((s) => {
    const transcripts = { ...s.transcripts }
    if (transcript) transcripts[mediaId] = transcript
    else delete transcripts[mediaId]
    return { transcripts }
  })
}

/**
 * Corrects words `from`..`to` of a file's transcript to `text` (a misheard
 * word, a name, several words or none): captions made from those words show
 * the new text. One undo step, even when no caption shows them.
 */
export function editTranscript(mediaId: string, from: number, to: number, text: string): boolean {
  const { project, transcripts } = get()
  const before = transcripts[mediaId]
  if (!before || from < 0 || to < from || to >= before.words.length) return false
  const after = editTranscriptWords(before, from, to, text)
  const same = after.words.length === before.words.length && after.words.every((w, i) => w.text === before.words[i].text)
  if (same) return false
  lastCoalesced = null
  const edited = produce(project, (d) => followTranscriptEdit(d.events, mediaId, from, to, before, after))
  const next = edited === project ? { ...project } : edited
  transcriptEdits.set(next, { mediaId, before, after })
  set({ ...withHistory(project, next), transcripts: { ...transcripts, [mediaId]: after } })
  set((s) => ({ selection: validSelection(next, s.selection) }))
  const count = to - from + 1
  setStatus(text.trim() ? `Corrected ${count === 1 ? 'a word' : `${count} words`} in the transcript` : `Took ${count === 1 ? 'a word' : `${count} words`} out of the transcript`)
  return true
}

/**
 * Text-based editing: cuts the selected transcript words (each run with the
 * pause after it) out of the events that play them and closes the gaps.
 */
export function deleteWords(words: readonly TimelineWord[], selected: ReadonlySet<number>): number {
  const ranges = rangesForWords(words, selected)
  if (ranges.length === 0) return 0
  const { events } = get().project
  const playing = new Set(words.filter((_, i) => selected.has(i)).map((w) => w.eventId))
  const tracks = new Set(events.filter((e) => playing.has(e.id)).map((e) => e.trackId))
  const ids = events
    .filter((e) => tracks.has(e.trackId) && ranges.some((r) => e.start < r.end && e.start + e.length > r.start))
    .map((e) => e.id)
  const cuts = cutRanges(ids, ranges, 'remove')
  const seconds = ranges.reduce((n, r) => n + r.end - r.start, 0) / FLICKS_PER_SECOND
  setStatus(`Cut ${selected.size} word${selected.size === 1 ? '' : 's'} (${seconds.toFixed(1)} s)`)
  return cuts
}

export interface DuckingOptions {
  /** Level of the music while someone talks. */
  duckDb: number
  /** Seconds to go down before the voice starts, and back up after it stops. */
  attack: number
  release: number
}

/**
 * Auto ducking: writes volume envelopes on the audio events of `trackIds` so
 * they dip while the `voice` ranges (timeline time) play.
 */
export function applyDucking(trackIds: string[], voice: TimeRange[], o: DuckingOptions): number {
  const tracks = new Set(trackIds)
  const duck = Math.pow(10, o.duckDb / 20)
  const attack = Math.max(1, secondsToFlicks(o.attack))
  const release = Math.max(1, secondsToFlicks(o.release))
  // Pauses too short to come back up between them stay ducked.
  const merged = mergeIntervals(voice.map((v) => ({ start: v.start - attack, end: v.end + release }))).map((v) => ({
    start: v.start + attack,
    end: v.end - release
  }))
  const gainAt = (t: Flicks): number => {
    let g = 1
    for (const v of merged) {
      let f = 1
      if (t >= v.start && t <= v.end) f = duck
      else if (t < v.start && t > v.start - attack) f = 1 + ((duck - 1) * (t - (v.start - attack))) / attack
      else if (t > v.end && t < v.end + release) f = duck + ((1 - duck) * (t - v.end)) / release
      if (f < g) g = f
    }
    return g
  }
  let count = 0
  commit((d) => {
    for (const e of d.events) {
      if (!tracks.has(e.trackId) || e.kind !== 'audio') continue
      const from = e.start
      const to = e.start + e.length
      const times = new Set<Flicks>([from, to])
      for (const v of merged) for (const t of [v.start - attack, v.start, v.end, v.end + release]) if (t > from && t < to) times.add(t)
      const points = [...times].sort((a, b) => a - b).map((t) => ({ time: sourceTime(e, t), gain: gainAt(t) }))
      // Drop points in the middle of flat stretches.
      e.envelope = points.filter((p, i) => i === 0 || i === points.length - 1 || !(points[i - 1].gain === p.gain && points[i + 1].gain === p.gain))
      if (e.envelope.every((p) => p.gain === 1)) e.envelope = []
      else count++
    }
  })
  setStatus(count ? `Ducking applied to ${count} event${count > 1 ? 's' : ''}` : 'No music under the voice to duck')
  return count
}

export function clearEnvelopes(trackIds: string[]): void {
  const tracks = new Set(trackIds)
  commit((d) => {
    for (const e of d.events) if (tracks.has(e.trackId) && e.envelope.length) e.envelope = []
  })
  setStatus('Ducking removed')
}

// Transitions

const transitionAdjacency = (project: Project): Flicks => frameFlicks(project.settings.frameRate) / 2

/** The video event that carries transitions for an event: itself, or the picture of its group. */
function transitionEvent(project: Project, id: string): TimelineEvent | undefined {
  const e = project.events.find((o) => o.id === id)
  if (!e) return undefined
  if (e.kind === 'video') return e
  return e.groupId ? project.events.find((o) => o.groupId === e.groupId && o.kind === 'video') : undefined
}

export interface TransitionPlace {
  slot: TransitionSlot
  /** Where it plays once set (with the current type, or a default one). */
  span: TransitionSpan | null
  current: EventTransition | null
}

/** Where the transition for one side of an event is kept and how it plays. */
export function transitionPlace(project: Project, eventId: string, side: TransitionSide): TransitionPlace | null {
  const e = transitionEvent(project, eventId)
  if (!e) return null
  const list = eventsOnTrack(project, e.trackId)
  const adjacency = transitionAdjacency(project)
  const i = list.indexOf(e)
  const slot = transitionSlot(list, i, side, adjacency)
  const current = slotTransition(slot)
  return { slot, current, span: previewSpan(list, i, side, current?.type ?? TRANSITIONS[0].type, adjacency) }
}

const PLACE_LABELS: Record<TransitionMode, string> = {
  overlap: 'over the overlap',
  cut: 'on the cut',
  in: 'at the start of the clip',
  out: 'at the end of the clip'
}

/**
 * Sets the transition at the start (or the end) of each given video event;
 * null removes it. Grouped audio is ignored: transitions are visual. Between
 * two events it belongs to the start of the second one, whichever side was given.
 */
export function setTransition(eventIds: string[], type: string | null, duration?: Flicks, side: TransitionSide = 'in'): number {
  const { project } = get()
  const places = new Map<string, TransitionPlace>()
  for (const id of eventIds) {
    const place = transitionPlace(project, id, side)
    if (place) places.set(`${place.slot.event.id}:${place.slot.side}`, place)
  }
  if (places.size === 0) {
    setStatus('Select a video or text event for the transition')
    return 0
  }
  commit((d) => {
    const byId = new Map(d.events.map((e) => [e.id, e]))
    for (const { slot, current } of places.values()) {
      const e = byId.get(slot.event.id)
      if (!e) continue
      const next = type ? { type, duration: duration ?? current?.duration ?? defaultTransitionLength(slot) } : null
      if (slot.side === 'out') {
        e.transitionOut = next
        continue
      }
      e.transition = next
      const prev = slot.prev ? byId.get(slot.prev.id) : undefined
      if (prev) prev.transitionOut = null
    }
  })
  const [first] = places.values()
  if (!type) setStatus('Transition removed')
  else if (places.size > 1) setStatus(`${transitionLabel(type)} on ${places.size} events`)
  else setStatus(`${transitionLabel(type)} ${first.span ? PLACE_LABELS[first.span.mode] : ''}`.trim())
  return places.size
}

/**
 * Length of a transition (slider: one undo step). Over an overlap the
 * transition is the whole overlap: both events are trimmed around its middle,
 * with their grouped sound, as far as their media allows.
 */
export function setTransitionLength(eventId: string, side: TransitionSide, length: Flicks): void {
  const { project, options } = get()
  const place = transitionPlace(project, eventId, side)
  if (!place?.current) return
  const { slot } = place
  commitCoalesced(`transition:${slot.event.id}:${slot.side}`, (d) => {
    const e = d.events.find((o) => o.id === slot.event.id)
    if (!e) return
    if (place.span?.mode === 'overlap' && slot.prev) {
      resizeOverlap(d, slot.prev.id, e.id, length, options.quantize)
      return
    }
    const tr = slot.side === 'out' ? e.transitionOut : (e.transition ?? d.events.find((o) => o.id === slot.prev?.id)?.transitionOut)
    if (tr) tr.duration = Math.max(1, Math.round(length))
  })
}

/** How far an event's start (or end) can move out before its media runs out, in timeline time. */
function trimRoom(e: TimelineEvent, edge: 'start' | 'end'): Flicks {
  const media = mediaById(e.mediaId)
  if (e.text || !media || media.kind === 'image' || media.duration <= 0) return Infinity
  if (edge === 'start') return Math.max(0, e.offset / e.rate)
  return Math.max(0, (media.duration - e.offset - sourceLength(e)) / e.rate)
}

function resizeOverlap(d: Draft<Project>, aId: string, bId: string, length: Flicks, quantize: boolean): void {
  const a = d.events.find((e) => e.id === aId)
  const b = d.events.find((e) => e.id === bId)
  if (!a || !b) return
  const rate = d.settings.frameRate
  const frame = frameFlicks(rate)
  const aEnd = eventEnd(a)
  const bEnd = eventEnd(b)
  if (aEnd >= bEnd) return
  const groupA = d.events.filter((e) => e === a || (a.groupId && e.groupId === a.groupId && Math.abs(eventEnd(e) - aEnd) <= frame / 2))
  const groupB = d.events.filter((e) => e === b || (b.groupId && e.groupId === b.groupId && Math.abs(e.start - b.start) <= frame / 2))
  const roomA = Math.min(...groupA.map((e) => trimRoom(e, 'end')))
  const roomB = Math.min(...groupB.map((e) => trimRoom(e, 'start')))
  // Both events stay at least a frame long outside the overlap.
  const target = Math.max(frame, Math.min(length, bEnd - a.start - 2 * frame))
  const delta = target - (aEnd - b.start)
  let growB = delta / 2
  let growA = delta - growB
  if (delta > 0) {
    growB = Math.min(growB, roomB, b.start - a.start - frame)
    growA = Math.min(delta - growB, roomA, bEnd - aEnd - frame)
    growB = Math.min(delta - growA, roomB, b.start - a.start - frame)
  }
  let bStart = b.start - growB
  let newAEnd = aEnd + growA
  if (quantize) {
    bStart = Math.max(b.start - roomB, quantizeToFrame(bStart, rate))
    newAEnd = Math.min(aEnd + roomA, quantizeToFrame(newAEnd, rate))
  }
  bStart = Math.round(bStart)
  newAEnd = Math.round(newAEnd)
  if (newAEnd - bStart <= frame / 2 || bStart <= a.start || newAEnd >= bEnd) return
  for (const e of groupA) {
    e.length = newAEnd - e.start
    e.fadeOut = Math.min(e.fadeOut, e.length)
    e.fadeIn = Math.min(e.fadeIn, e.length - e.fadeOut)
  }
  for (const e of groupB) {
    const move = e.start - bStart
    e.offset -= Math.round(move * e.rate)
    e.length += move
    e.start = bStart
    e.fadeIn = Math.min(e.fadeIn, e.length)
    e.fadeOut = Math.min(e.fadeOut, e.length - e.fadeIn)
  }
  const tr = b.transition ?? a.transitionOut
  if (tr) tr.duration = newAEnd - bStart
}

/** Opens the Transition window for one side of an event (the selection's first one by default). */
export function openTransitionWindow(eventId?: string, side: TransitionSide = 'in'): void {
  const { project, selection } = get()
  const ids = eventId ? [eventId] : selection
  const event = ids.map((id) => transitionEvent(project, id)).find((e) => e !== undefined)
  if (!event) {
    setStatus('Select a video or text event to edit its transition')
    return
  }
  set({ dialog: { kind: 'transition', eventId: event.id, side } })
}

// Event fx

/** The event itself when it has the right kind, else its grouped partner of that kind (video ↔ its sound). */
function fxTarget(project: Project, eventId: string, kind: FxKind): TimelineEvent | undefined {
  const event = project.events.find((e) => e.id === eventId)
  if (!event) return undefined
  if (event.kind === kind) return event
  return event.groupId ? project.events.find((e) => e.groupId === event.groupId && e.kind === kind) : undefined
}

/** Opens the Video FX / Audio FX window for an event, or for the first selected event of that kind. */
export function openFxWindow(kind: FxKind, eventId?: string, focus?: string): void {
  const { project, selection } = get()
  const ids = eventId ? [eventId] : selection
  const event = ids.map((id) => fxTarget(project, id, kind)).find(Boolean)
  if (!event) {
    setStatus(kind === 'video' ? 'Select a video or text event to edit its Video FX' : 'Select an audio event to edit its Audio FX')
    return
  }
  set({ dialog: { kind: 'fx', eventId: event.id, focus } })
}

/** Adds an effect to the given events (their grouped partner when the kind differs). Returns the new effect id of the first one. */
export function addFx(eventIds: string[], type: string, params?: Record<string, number>): string | null {
  const def = fxDef(type)
  if (!def) return null
  const { project } = get()
  const targets = [...new Set(eventIds.map((id) => fxTarget(project, id, def.kind)?.id).filter((id): id is string => !!id))]
  if (targets.length === 0) {
    setStatus(def.kind === 'video' ? `Select a video or text event to add ${def.label}` : `Select an audio event to add ${def.label}`)
    return null
  }
  let first: string | null = null
  commit((d) => {
    for (const id of targets) {
      const event = d.events.find((e) => e.id === id)
      const fx = createFx(type)
      if (!event || !fx) continue
      if (params) Object.assign(fx.params, params)
      event.fx.push(fx)
      first ??= fx.id
    }
  })
  setStatus(`Added ${def.label} to ${targets.length} event${targets.length > 1 ? 's' : ''}`)
  if (first) set({ dialog: { kind: 'fx', eventId: targets[0], focus: first } })
  return first
}

function editFx(eventId: string, recipe: (list: Draft<Project>['events'][number]['fx']) => void): void {
  commit((d) => {
    const event = d.events.find((e) => e.id === eventId)
    if (event) recipe(event.fx)
  })
}

export function removeFx(eventId: string, fxId: string): void {
  editFx(eventId, (list) => {
    const i = list.findIndex((f) => f.id === fxId)
    if (i >= 0) list.splice(i, 1)
  })
}

export function setFxEnabled(eventId: string, fxId: string, enabled: boolean): void {
  editFx(eventId, (list) => {
    const fx = list.find((f) => f.id === fxId)
    if (fx) fx.enabled = enabled
  })
}

export function moveFx(eventId: string, fxId: string, direction: -1 | 1): void {
  editFx(eventId, (list) => {
    const i = list.findIndex((f) => f.id === fxId)
    const j = i + direction
    if (i < 0 || j < 0 || j >= list.length) return
    const [fx] = list.splice(i, 1)
    list.splice(j, 0, fx)
  })
}

export function resetFx(eventId: string, fxId: string): void {
  editFx(eventId, (list) => {
    const fx = list.find((f) => f.id === fxId)
    const fresh = fx ? createFx(fx.type) : null
    if (fx && fresh) fx.params = fresh.params
  })
}

/** Slider moves: rapid changes of one parameter are one undo step. */
export function setFxParam(eventId: string, fxId: string, key: string, value: number): void {
  commitCoalesced(`fx:${eventId}:${fxId}:${key}`, (d) => {
    const fx = d.events.find((e) => e.id === eventId)?.fx.find((f) => f.id === fxId)
    if (fx) fx.params[key] = value
  })
}

/** Eyedropper: the next click in the Video Preview sets this color parameter (Esc cancels). */
export function startColorPick(eventId: string, fxId: string, key: string): void {
  set({ colorPick: { eventId, fxId, key } })
  setStatus('Click the color to pick in the Video Preview (Esc cancels)')
}

export function endColorPick(): void {
  if (get().colorPick) set({ colorPick: null })
}

/** Sets several parameters at once (presets): one undo step. */
export function setFxParams(eventId: string, fxId: string, params: Record<string, number>): void {
  editFx(eventId, (list) => {
    const fx = list.find((f) => f.id === fxId)
    if (fx) Object.assign(fx.params, params)
  })
}

/** Copies an event's FX chain (replacing theirs) to the other selected events of the same kind. */
export function applyFxToSelection(eventId: string): number {
  const { project, selection } = get()
  const source = project.events.find((e) => e.id === eventId)
  if (!source) return 0
  const targets = new Set(
    selection.map((id) => fxTarget(project, id, source.kind)?.id).filter((id): id is string => !!id && id !== eventId)
  )
  if (targets.size === 0) return 0
  commit((d) => {
    for (const e of d.events) if (targets.has(e.id)) e.fx = cloneFx(source.fx).map((f) => ({ ...f, id: uid() }))
  })
  setStatus(`FX chain applied to ${targets.size} event${targets.size > 1 ? 's' : ''}`)
  return targets.size
}

export function newProject(): void {
  if (get().playing) return
  if (hasUnsavedChanges(get()) && !window.confirm('The project has unsaved changes. Discard them?')) return
  for (const m of get().media) {
    if (m.url.startsWith('blob:')) URL.revokeObjectURL(m.url)
    if (m.poster.startsWith('blob:') && m.poster !== m.url) URL.revokeObjectURL(m.poster)
    dropMediaCache(m.id)
  }
  const fresh = emptyProject()
  const transcripts = {}
  const shorts: ShortCandidate[] = []
  set({
    project: fresh,
    savedProject: fresh,
    projectPath: null,
    past: [],
    future: [],
    media: [],
    selection: [],
    selectedTrackId: null,
    timeSelection: null,
    cursor: 0,
    transcripts,
    savedTranscripts: transcripts,
    shorts,
    savedShorts: shorts,
    savedMediaKey: '',
    longVideo: null,
    status: 'New project'
  })
}
