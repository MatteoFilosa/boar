import { readdir, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { baseName, commonTail, nameKey, pathParts } from '../shared/paths'

// Finds the media files of a project that are not where it remembers them:
// the project came from another PC, or its files were moved. Files are
// recognized by name, size when the project knows it, and the folders they
// were in ("takes/clip.mp4" and "b-roll/clip.mp4" are told apart).

/** A media file as a project lists it. */
export interface WantedMedia {
  id: string
  name: string
  /** Where the project remembers it; relative to the project file in a project packed with its media. */
  path: string
  /** Bytes; 0 = not known. */
  size: number
  /** Where it was from the project file, with forward slashes (src/main/portable.ts writes it on save). */
  relativePath?: string
  /** `path` is a copy Boar made of this camcorder file. */
  convertedFrom?: string
}

export interface FoundMedia {
  path: string
  size: number
  /** Same name, but not the size the project remembers. */
  otherSize?: boolean
  /** The camcorder file itself, not the copy made of it. */
  original?: boolean
}

export interface SearchResult {
  found: Record<string, FoundMedia>
  /** Several different files with that name: the user has to pick one. */
  ambiguous: Record<string, string[]>
}

export interface SearchLimits {
  /** Automatic search: only files that are the right one beyond reasonable doubt. */
  strict?: boolean
  maxEntries?: number
  maxMs?: number
  signal?: AbortSignal
}

/**
 * Where `other` should be now, when the file at `from` was found at `to` and
 * the folders above moved together; null when `other` was elsewhere.
 */
export function movedPath(from: string, to: string, other: string): string | null {
  const old = pathParts(from)
  const shared = Math.min(old.length - 1, pathParts(to).length - 1, Math.max(1, commonTail(from, to)))
  const root = old.slice(0, old.length - shared)
  const rest = pathParts(other)
  if (rest.length <= root.length || root.some((p, i) => nameKey(p) !== nameKey(rest[i]))) return null
  let base = to
  for (let i = 0; i < shared; i++) base = dirname(base)
  return join(base, ...rest.slice(root.length))
}

/** Size of a file, null when there is none (or its drive does not answer). */
export async function fileSize(path: string): Promise<number | null> {
  if (!path || !isAbsolute(path)) return null
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<null>((done) => (timer = setTimeout(() => done(null), 4000)))
  const size = stat(path).then(
    (s) => (s.isFile() ? s.size : null),
    () => null
  )
  return Promise.race([size, late]).finally(() => clearTimeout(timer))
}

/** The names a file may have on disk; `original`: the camcorder file behind a copy. */
function wantedNames(w: WantedMedia): { key: string; path: string; original: boolean }[] {
  const names: { key: string; path: string; original: boolean }[] = []
  const add = (name: string, path: string, original: boolean): void => {
    const key = nameKey(name)
    if (name && !names.some((n) => n.key === key)) names.push({ key, path, original })
  }
  add(baseName(w.path || w.relativePath || ''), w.path || w.relativePath || '', false)
  if (w.convertedFrom) add(baseName(w.convertedFrom), w.convertedFrom, true)
  add(w.name, w.path, !!w.convertedFrom)
  return names
}

interface Candidate {
  path: string
  size: number
  /** Folders below the searched one. */
  depth: number
}

const SKIPPED = new Set(['node_modules', '$recycle.bin', 'system volume information', '__macosx'])

/** Files under `root` with one of the names wanted, nearest folders first. */
async function collect(root: string, names: ReadonlySet<string>, limits: SearchLimits): Promise<Map<string, Candidate[]>> {
  const found = new Map<string, Candidate[]>()
  const started = Date.now()
  const { maxEntries = Infinity, maxMs = Infinity, signal } = limits
  let entries = 0
  let level = [resolve(root)]
  for (let depth = 0; level.length && depth < 32; depth++) {
    const next: string[] = []
    for (let i = 0; i < level.length; i += 16) {
      if (signal?.aborted || entries > maxEntries || Date.now() - started > maxMs) return found
      await Promise.all(
        level.slice(i, i + 16).map(async (dir) => {
          const list = await readdir(dir, { withFileTypes: true }).catch(() => [])
          entries += list.length
          for (const e of list) {
            const path = join(dir, e.name)
            if (e.isDirectory()) {
              if (!e.name.startsWith('.') && !SKIPPED.has(e.name.toLowerCase())) next.push(path)
              continue
            }
            const key = nameKey(e.name)
            if (!names.has(key)) continue
            const size = await fileSize(path)
            if (size === null) continue
            const same = found.get(key)
            if (same) same.push({ path, size, depth })
            else found.set(key, [{ path, size, depth }])
          }
        })
      )
    }
    level = next
  }
  return found
}

/** The candidate that is this file; a list when several could be. */
function choose(w: WantedMedia, from: ReadonlyMap<string, Candidate[]>, strict: boolean): FoundMedia | string[] | null {
  for (const name of wantedNames(w)) {
    // The size a project keeps is the file's as imported: for a converted one, the camcorder file's.
    const known = w.size > 0 && name.original === !!w.convertedFrom
    const all = from.get(name.key) ?? []
    const exact = known ? all.filter((c) => c.size === w.size) : []
    const list = exact.length ? exact : all
    if (list.length === 0 || (strict && known && !exact.length)) continue
    const tail = (c: Candidate): number => commonTail(c.path, name.path)
    const best = Math.max(...list.map(tail))
    const top = list.filter((c) => tail(c) === best)
    // Only a name to go by: its folder must match too, or it must be right beside the project.
    if (strict && !exact.length && best < 2 && top[0].depth > 1) continue
    if (top.some((c) => c.size !== top[0].size)) return top.map((c) => c.path)
    return {
      path: top[0].path,
      size: top[0].size,
      ...(known && !exact.length ? { otherSize: true } : {}),
      ...(name.original ? { original: true } : {})
    }
  }
  return null
}

/** Looks for the files in a folder and the folders inside it. */
export async function searchMedia(root: string, wanted: readonly WantedMedia[], limits: SearchLimits = {}): Promise<SearchResult> {
  const result: SearchResult = { found: {}, ambiguous: {} }
  if (wanted.length === 0) return result
  const candidates = await collect(root, new Set(wanted.flatMap((w) => wantedNames(w).map((n) => n.key))), limits)
  for (const w of wanted) {
    const match = choose(w, candidates, limits.strict === true)
    if (Array.isArray(match)) result.ambiguous[w.id] = match
    else if (match) result.found[w.id] = match
  }
  return result
}

/** One file found again: the others that moved with it, checked on disk. */
export async function findMoved(from: WantedMedia, to: string, others: readonly WantedMedia[]): Promise<Record<string, FoundMedia>> {
  const found: Record<string, FoundMedia> = {}
  if (!from.path) return found
  await Promise.all(
    others.map(async (w) => {
      const path = w.path && movedPath(from.path, to, w.path)
      const size = path ? await fileSize(path) : null
      if (!path || size === null || (w.size > 0 && !w.convertedFrom && size !== w.size)) return
      found[w.id] = { path, size }
    })
  )
  return found
}

/** The path from the project file to a media file, with forward slashes; undefined when they are on different drives. */
export function relativeMediaPath(projectPath: string, mediaPath: string): string | undefined {
  if (!mediaPath || !isAbsolute(mediaPath)) return undefined
  const rel = relative(dirname(resolve(projectPath)), resolve(mediaPath))
  return rel && !isAbsolute(rel) ? rel.replace(/\\/g, '/') : undefined
}

export interface ResolvedMedia {
  /** Files that are not at the path the project has, and where they are. */
  moved: Record<string, FoundMedia>
  /** Files found nowhere. */
  missing: string[]
  /** Sizes of the files found (projects did not always keep them). */
  sizes: Record<string, number>
}

/**
 * Where the media of a project being opened are: a copy inside the project's
 * folder first (a project moved or unpacked with its media), then the path it
 * remembers, then the same place relative to the project, then a short search
 * in the project's folder (`searchRoot`).
 */
export async function resolveMedia(
  projectPath: string | null,
  media: readonly WantedMedia[],
  searchRoot: string | null = projectPath ? dirname(projectPath) : null
): Promise<ResolvedMedia> {
  const result: ResolvedMedia = { moved: {}, missing: [], sizes: {} }
  const lost: WantedMedia[] = []
  await Promise.all(
    media.map(async (w) => {
      const relativePath = w.relativePath || (isAbsolute(w.path) ? '' : w.path)
      const rel = projectPath && relativePath && !isAbsolute(relativePath) ? resolve(dirname(projectPath), relativePath) : ''
      const inside = rel !== '' && !pathParts(relativePath).includes('..')
      for (const path of inside ? [rel, w.path] : [w.path, rel]) {
        const size = await fileSize(path)
        if (size === null) continue
        // The size of a converted file is the camcorder file's, not the copy's.
        if (!w.convertedFrom) result.sizes[w.id] = size
        if (!w.path || resolve(path) !== resolve(w.path)) result.moved[w.id] = { path, size }
        return
      }
      // The copy of a camcorder file is made again from it.
      if (w.convertedFrom && (await fileSize(w.convertedFrom)) !== null) return
      lost.push(w)
    })
  )
  if (lost.length === 0) return result
  const search: SearchResult = searchRoot
    ? await searchMedia(searchRoot, lost, { strict: true, maxEntries: 30_000, maxMs: 4000 })
    : { found: {}, ambiguous: {} }
  for (const w of media) {
    if (!lost.includes(w)) continue
    const hit = search.found[w.id]
    if (hit) result.moved[w.id] = hit
    else result.missing.push(w.id)
  }
  return result
}
