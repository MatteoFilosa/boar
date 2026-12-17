import { setStatus, updateMedia } from '../core/actions'
import { canReplace, eventsPastEnd, missingMedia, relinkPatch, wantedMedia } from '../core/relink'
import { mediaById, useEditor } from '../core/store'
import type { MediaItem } from '../core/types'
import { getEngine } from '../engine/preview'
import { type FoundMedia, type MediaSearch, bridge, mediaPathUrl } from '../platform'
import { baseName } from '../../../shared/paths'
import { dropMediaCache } from './cache'
import { extensionsOf, kindOfName, track } from './importer'
import { cancelProxy } from './proxy'

// Points media at other files: missing ones at their new place (File ›
// Missing Media) and any of them at a replacement (Replace File).

const get = useEditor.getState

/** Points a media item at a file and reads it again; null when the file cannot be used. */
export async function relinkMedia(id: string, to: FoundMedia): Promise<MediaItem | null> {
  const media = mediaById(id)
  if (!media) return null
  // The preview lets go of the old file.
  getEngine().pause()
  cancelProxy(id)
  if (media.url.startsWith('blob:')) URL.revokeObjectURL(media.url)
  if (media.poster.startsWith('blob:') && media.poster !== media.url) URL.revokeObjectURL(media.poster)
  dropMediaCache(id)
  updateMedia(id, relinkPatch(media, to, mediaPathUrl(to.path)))
  const ready = await track(mediaById(id) as MediaItem)
  if (!ready) return null
  const past = eventsPastEnd(get().project, ready)
  const replaced = media.status === 'ready'
  if (past > 0) setStatus(`${ready.name} is shorter than the clips need: ${past} event${past > 1 ? 's reach' : ' reaches'} past its end`)
  else if (replaced && get().transcripts[id] && Math.abs(ready.duration - media.duration) > 705_600_000 / 2)
    setStatus(`Replaced with ${ready.name}. Its transcript is still the old file's: transcribe it again if the words changed`)
  else if (replaced) setStatus(`Replaced with ${ready.name}`)
  return ready
}

/** Relinks the files a search found; resolves with how many could be read. */
export async function relinkFound(found: Record<string, FoundMedia>): Promise<number> {
  const done = await Promise.all(Object.entries(found).map(([id, to]) => relinkMedia(id, to)))
  return done.filter(Boolean).length
}

const missingNow = (): MediaItem[] => missingMedia(get().media, get().project)

/** "Found 5 files" and how many are still missing, in the status bar. */
function report(found: number): void {
  const left = missingNow().length
  setStatus(
    found === 0
      ? `Nothing found there: ${left} file${left === 1 ? ' is' : 's are'} still missing`
      : `Found ${found} file${found === 1 ? '' : 's'}${left ? `, ${left} still missing` : ': save the project to keep their new place'}`
  )
}

/**
 * The user picks the file for a media item: where a missing one is now (others
 * that moved along with it are found too), or a replacement. False when cancelled.
 */
export async function chooseFileFor(id: string): Promise<boolean> {
  const media = mediaById(id)
  if (!bridge || !media || media.status === 'analyzing') return false
  const others = media.missing ? missingNow().filter((m) => m.id !== id) : []
  const picked = await bridge.chooseMediaFile(wantedMedia(media), others.map(wantedMedia), extensionsOf(media.kind), get().projectPath, !media.missing)
  if (!picked) return false
  const name = baseName(picked.path)
  if (!canReplace(media.kind, kindOfName(name))) {
    setStatus(`${name} cannot take the place of ${media.name}: ${media.kind === 'audio' ? 'a sound or video file' : media.kind === 'image' ? 'an image' : 'a video'} is needed`)
    return false
  }
  const ready = await relinkMedia(id, picked)
  const more = await relinkFound(picked.found)
  if (media.missing && ready && eventsPastEnd(get().project, ready) === 0) report(1 + more)
  return true
}

/** The user picks a folder to look for these missing media in (subfolders too). Null when cancelled. */
export async function chooseFolderFor(ids: readonly string[]): Promise<(MediaSearch & { folder: string }) | null> {
  if (!bridge) return null
  const wanted = missingNow().filter((m) => ids.includes(m.id))
  const others = missingNow().filter((m) => !ids.includes(m.id))
  const result = await bridge.chooseMediaFolder(wanted.map(wantedMedia), others.map(wantedMedia), get().projectPath)
  if (!result) return null
  report(await relinkFound(result.found))
  return result
}
