import type { MediaItem, MediaKind, Project, ReverseLink, TimelineEvent } from './types'
import type { MediaTranscript } from './transcript'
import type { ShortCandidate } from './shorts'
import { emptyProject } from './store'
import { normalizeText } from './text'
import { normalizeShape } from './shapes'
import { normalizeMask } from './mask'
import { DEFAULT_FADE_CURVE, clampRate, isFadeCurve } from './fades'
import { upgradeFx } from './fx'
import { baseName, pathKey, portableName } from '../../../shared/paths'
import type { PackedFile } from '../platform'

/** On-disk format of a .boar project. Media are referenced by absolute path (relative to the project file in a package). */
export interface ProjectFileV1 {
  app: 'Boar'
  version: 1
  savedAt: string
  project: Project
  media: SavedMedia[]
  /** Word-level transcripts by media id (Transcript tab). */
  transcripts?: Record<string, MediaTranscript>
  /** Short-form candidates (Shorts tab). */
  shorts?: ShortCandidate[]
}

export interface SavedMedia {
  id: string
  name: string
  kind: MediaKind
  path: string
  size: number
  /** Its path from the project file, written by the main process on save (src/main/portable.ts). */
  relativePath?: string
  /** Reversed copy of another media file (Reverse). */
  reverseOf?: ReverseLink
  /** Converted copy of this camcorder file. */
  convertedFrom?: string
}

const isReverseLink = (r: unknown): r is ReverseLink => {
  const l = r as ReverseLink | null
  return !!l && typeof l.mediaId === 'string' && Number.isFinite(l.start) && Number.isFinite(l.end) && l.end > l.start
}

/** A media item read from a project file (or pasted from another window), still to be analyzed. */
export const mediaItemFromSaved = (saved: SavedMedia, url: string): MediaItem => ({
  id: saved.id,
  name: saved.name,
  kind: saved.kind,
  file: null,
  url,
  path: saved.path,
  size: saved.size,
  status: 'analyzing',
  error: '',
  duration: 0,
  hasVideo: saved.kind !== 'audio',
  hasAudio: false,
  width: 0,
  height: 0,
  fps: 0,
  videoCodec: '',
  audioCodec: '',
  sampleRate: 0,
  channels: 0,
  poster: '',
  reverseOf: saved.reverseOf,
  convertedFrom: saved.convertedFrom
})

/** How a project file (and the event clipboard shared between windows) lists a media file. */
export const savedMedia = (m: MediaItem): SavedMedia => ({
  id: m.id,
  name: m.name,
  kind: m.kind,
  path: m.path,
  size: m.size,
  ...(m.reverseOf ? { reverseOf: m.reverseOf } : {}),
  ...(m.convertedFrom ? { convertedFrom: m.convertedFrom } : {})
})

export function serializeProject(
  project: Project,
  media: readonly MediaItem[],
  transcripts: Record<string, MediaTranscript> = {},
  shorts: ShortCandidate[] = []
): string {
  const used = new Set(project.events.map((e) => e.mediaId))
  // Missing files stay listed: they may be there on the PC the project came from.
  const saved = media.filter((m) => m.status !== 'error' || m.missing || used.has(m.id))
  const file: ProjectFileV1 = {
    app: 'Boar',
    version: 1,
    savedAt: new Date().toISOString(),
    project,
    // Keep everything in Project Media, used or not.
    media: saved.map(savedMedia),
    transcripts: Object.fromEntries(saved.filter((m) => transcripts[m.id]).map((m) => [m.id, transcripts[m.id]])),
    shorts
  }
  return JSON.stringify(file, null, 1)
}

/** Ids of the media the timeline plays. */
export const usedMediaIds = (project: Project): Set<string> => new Set(project.events.map((e) => e.mediaId).filter(Boolean))

/** Folder of the media inside a package. */
const PACKAGE_FOLDER = 'Media'

export interface PackedProject {
  json: string
  /** Files to put in the package, by name inside it. */
  files: PackedFile[]
  /** Names of media that have no file to pack. */
  leftOut: string[]
}

/**
 * The project as it goes in a package (Export Project with Media): its media
 * are named by their place in the package, so it opens wherever it is unpacked.
 */
export function packProject(
  project: Project,
  media: readonly MediaItem[],
  transcripts: Record<string, MediaTranscript> = {},
  shorts: ShortCandidate[] = [],
  onlyUsed = false
): PackedProject {
  const used = usedMediaIds(project)
  const files: PackedFile[] = []
  const leftOut: string[] = []
  const names = new Set<string>()
  const byPath = new Map<string, string>()
  const packed = media
    .filter((m) => (onlyUsed ? used.has(m.id) : m.status !== 'error' || m.missing || used.has(m.id)))
    .map((m): MediaItem => {
      if (!m.path || m.missing) {
        leftOut.push(m.name)
        return m
      }
      let name = byPath.get(pathKey(m.path))
      if (!name) {
        const file = portableName(baseName(m.path))
        const dot = file.lastIndexOf('.')
        const [stem, ext] = dot > 0 ? [file.slice(0, dot), file.slice(dot)] : [file, '']
        let free = file
        for (let n = 2; names.has(free.toLowerCase()); n++) free = `${stem} (${n})${ext}`
        names.add(free.toLowerCase())
        name = `${PACKAGE_FOLDER}/${free}`
        byPath.set(pathKey(m.path), name)
        files.push({ name, path: m.path })
      }
      // The camcorder file behind a copy stays home: only its name goes along.
      return { ...m, path: name, ...(m.convertedFrom ? { convertedFrom: baseName(m.convertedFrom) } : {}) }
    })
  return { json: serializeProject(project, packed, transcripts, shorts), files, leftOut }
}

/** Parses and normalizes a project file, filling fields added after it was saved. */
export function parseProject(json: string): {
  project: Project
  media: SavedMedia[]
  transcripts: Record<string, MediaTranscript>
  shorts: ShortCandidate[]
} {
  let data: Partial<ProjectFileV1>
  try {
    data = JSON.parse(json) as Partial<ProjectFileV1>
  } catch {
    throw new Error('not a valid project file')
  }
  // Projects are recognized by their layout.
  if (!data.project || !Array.isArray(data.project.tracks)) throw new Error('not a Boar project')
  if ((data.version ?? 0) > 1) throw new Error('project saved by a newer Boar')
  const base = emptyProject()
  const p = data.project
  const project: Project = {
    settings: { ...base.settings, ...p.settings, frameRate: { ...base.settings.frameRate, ...p.settings?.frameRate } },
    tracks: (p.tracks ?? []).map((t) => ({ ...t })),
    events: (p.events ?? []).map(
      (e): TimelineEvent => ({
        ...e,
        fadeIn: e.fadeIn ?? 0,
        fadeOut: e.fadeOut ?? 0,
        fadeInCurve: isFadeCurve(e.fadeInCurve) ? e.fadeInCurve : DEFAULT_FADE_CURVE,
        fadeOutCurve: isFadeCurve(e.fadeOutCurve) ? e.fadeOutCurve : DEFAULT_FADE_CURVE,
        rate: typeof e.rate === 'number' && e.rate > 0 && !e.text ? clampRate(e.rate) : 1,
        gain: e.gain ?? 1,
        groupId: e.groupId ?? null,
        panCrop: (e.panCrop ?? []).map((k) => ({ ...k, stretch: typeof k.stretch === 'number' && k.stretch > 0 ? k.stretch : 1 })),
        text: e.text ? normalizeText(e.text) : null,
        shape: e.shape ? normalizeShape(e.shape) : null,
        mask: e.mask ? normalizeMask(e.mask) : null,
        fx: Array.isArray(e.fx) ? e.fx.map(upgradeFx) : [],
        envelope: Array.isArray(e.envelope) ? e.envelope : [],
        transition: e.transition ?? null,
        transitionOut: e.transitionOut ?? null
      })
    ),
    markers: (p.markers ?? []).map((m) => ({ ...m }))
  }
  const transcripts: Record<string, MediaTranscript> = {}
  for (const [id, t] of Object.entries(data.transcripts ?? {})) {
    if (!t || !Array.isArray(t.words)) continue
    const words = t.words.filter((w) => w && typeof w.text === 'string' && Number.isFinite(w.start) && Number.isFinite(w.end))
    transcripts[id] = { language: String(t.language ?? ''), model: String(t.model ?? ''), words }
  }
  const shorts = (Array.isArray(data.shorts) ? data.shorts : []).filter(
    (c) => c && typeof c.id === 'string' && Array.isArray(c.ranges) && c.ranges.every((r) => Number.isFinite(r?.start) && Number.isFinite(r?.end))
  )
  const media = (data.media ?? [])
    .filter((m) => m && m.id && m.name)
    .map(({ reverseOf, convertedFrom, ...m }) => ({
      ...m,
      ...(isReverseLink(reverseOf) ? { reverseOf } : {}),
      ...(typeof convertedFrom === 'string' && convertedFrom ? { convertedFrom } : {})
    }))
  return { project, media, transcripts, shorts }
}
