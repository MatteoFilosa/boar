import { baseName, commonTail, nameKey } from '../../../shared/paths'
import type { FoundMedia, ResolvedMedia, WantedMedia } from '../platform'
import type { SavedMedia } from './projectFile'
import { usedMediaIds } from './projectFile'
import type { Flicks } from './time'
import { sourceLength } from './timeline'
import type { MediaItem, MediaKind, Project } from './types'

// Media that are not where the project remembers them (it came from another
// PC, or its files were moved) and media the user replaces with another file.
// The events keep the media item, so the edit stays as it is. The search is
// in src/main/mediaFinder.ts, the actions in media/relink.ts.

export const NOT_FOUND = 'file not found'

/** A media item as the main process looks for it. */
export const wantedMedia = (m: MediaItem): WantedMedia => ({
  id: m.id,
  name: m.name,
  path: m.path,
  size: m.size,
  ...(m.convertedFrom ? { convertedFrom: m.convertedFrom } : {})
})

/** A media file of a project being opened, at the place it was found. */
export function placeSaved(saved: SavedMedia, media: ResolvedMedia | null | undefined): SavedMedia {
  const moved = media?.moved[saved.id]
  const { convertedFrom, ...rest } = saved
  return {
    ...rest,
    path: moved?.path ?? saved.path,
    size: media?.sizes[saved.id] ?? moved?.size ?? saved.size,
    // The camcorder file itself was found: its copy is made (or found) again on import.
    ...(convertedFrom && !moved?.original ? { convertedFrom } : {})
  }
}

/** What changes in a media item pointed at another file; it is analyzed again afterwards. */
export function relinkPatch(media: MediaItem, to: FoundMedia, url: string): Partial<MediaItem> {
  const name = baseName(to.path)
  // The same file in another place, or a different one?
  const same = nameKey(name) === nameKey(baseName(media.path) || media.name)
  return {
    path: to.path,
    size: to.size,
    url,
    file: null,
    name: same || to.original ? media.name : name,
    status: 'analyzing',
    error: '',
    missing: undefined,
    poster: media.kind === 'image' ? url : '',
    convertedFrom: same && !to.original ? media.convertedFrom : undefined,
    reverseOf: same ? media.reverseOf : undefined,
    convertProgress: undefined,
    proxyUrl: undefined,
    proxyProgress: undefined,
    slowSeek: undefined
  }
}

/** A file of kind `found` can stand in for a `media` one (null: not a media file). */
export const canReplace = (media: MediaKind, found: MediaKind | null): boolean => found === media || (media === 'audio' && found === 'video')

/** Events that play past the end of a media file (it was replaced by a shorter one). */
export function eventsPastEnd(project: Project, media: MediaItem): number {
  if (media.kind === 'image' || media.status !== 'ready' || !media.duration) return 0
  // A frame or so of difference is how files are cut, not a shorter file.
  const slack = 705_600_000 / 10
  return project.events.filter((e) => e.mediaId === media.id && e.offset + sourceLength(e) > media.duration + slack).length
}

/** Missing media, the ones the timeline plays first. */
export function missingMedia(media: readonly MediaItem[], project: Project): MediaItem[] {
  const used = usedMediaIds(project)
  const missing = media.filter((m) => m.missing)
  return [...missing.filter((m) => used.has(m.id)), ...missing.filter((m) => !used.has(m.id))]
}

/** Missing media whose events fall in a range: a render goes without them. */
export function missingInRange(media: readonly MediaItem[], project: Project, start: Flicks, end: Flicks): MediaItem[] {
  return media.filter((m) => m.missing && project.events.some((e) => e.mediaId === m.id && e.start < end && e.start + e.length > start))
}

/** The missing media item an imported file is: same name and size, in the folder it was in when several match. */
export function missingMatch(media: readonly MediaItem[], file: { name: string; size: number; path: string }): MediaItem | undefined {
  const matches = media.filter(
    (m) => (m.missing || (!m.file && !m.path)) && nameKey(m.name) === nameKey(file.name) && (m.size === 0 || m.size === file.size)
  )
  const tail = (m: MediaItem): number => commonTail(m.path, file.path)
  return matches.reduce<MediaItem | undefined>((best, m) => (!best || tail(m) > tail(best) ? m : best), undefined)
}
