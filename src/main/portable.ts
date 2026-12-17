import { app, BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent, type OpenDialogOptions } from 'electron'
import { existsSync } from 'node:fs'
import { rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join } from 'node:path'
import { formatBytes } from '../shared/bytes'
import { portableName } from '../shared/paths'
import { ArchiveCancelled, entryParts, extractArchive, listArchive, writeArchive } from './archive'
import { allowMediaPaths } from './media-protocol'
import { type FoundMedia, type ResolvedMedia, type SearchResult, type WantedMedia, fileSize, findMoved, relativeMediaPath, searchMedia } from './mediaFinder'

// Projects that travel: a project and its media packed in one zip file,
// unpacked and opened on another PC, and media that are not where the project
// remembers them pointed at their new place (File › Missing Media).

/** A project file as the editor gets it, with where its media are now. */
export interface OpenedProject {
  path: string
  json: string
  media: ResolvedMedia | null
}

interface PackedFile {
  /** "Media/clip.mp4" */
  name: string
  path: string
}

interface PortableOptions {
  /** Reads a project the user opened; media that moved are looked for in `searchRoot`. */
  readProject(path: string, searchRoot?: string): Promise<OpenedProject>
  /** Project files the user opened or saved. */
  projectPaths: ReadonlySet<string>
  /** Files the user picked to be written (they can be shown in their folder). */
  chosenPaths: Set<string>
}

const isArchive = (path: string): boolean => extname(path).toLowerCase() === '.zip'

/** Zip files the user picked or dropped: only these are unpacked. */
const archives = new Set<string>()
/** Folders an agent named (the MCP server checked its token). */
const agentFolders = new Set<string>()

export function allowArchive(path: string): boolean {
  if (!isArchive(path) || !isAbsolute(path) || !existsSync(path)) return false
  archives.add(path)
  return true
}

export function allowSearchFolder(path: string): void {
  if (isAbsolute(path)) agentFolders.add(path)
}

/**
 * A project file's text as saved at `projectPath`: each media file also gets
 * its path from there, so a project moved together with its media finds them,
 * and its size when it was not known.
 */
export async function withRelativePaths(json: string, projectPath: string): Promise<string> {
  let data: { media?: (Partial<WantedMedia> | null)[] }
  try {
    data = JSON.parse(json) as typeof data
  } catch {
    return json
  }
  if (!Array.isArray(data.media)) return json
  await Promise.all(
    data.media.map(async (m) => {
      if (!m || typeof m.path !== 'string') return
      const rel = relativeMediaPath(projectPath, m.path)
      if (rel) m.relativePath = rel
      else delete m.relativePath
      if (!m.size) m.size = (await fileSize(m.convertedFrom || m.path)) ?? 0
    })
  )
  return JSON.stringify(data, null, 1)
}

const asWanted = (value: unknown): WantedMedia[] =>
  (Array.isArray(value) ? value : []).flatMap((v: Partial<WantedMedia> | null) =>
    v && typeof v.id === 'string' && typeof v.name === 'string'
      ? [
          {
            id: v.id,
            name: v.name,
            path: typeof v.path === 'string' ? v.path : '',
            size: typeof v.size === 'number' ? v.size : 0,
            ...(typeof v.convertedFrom === 'string' && v.convertedFrom ? { convertedFrom: v.convertedFrom } : {})
          }
        ]
      : []
  )

/** A job per window (packing, unpacking, searching): a new one stops the one before. */
const running = new Map<number, AbortController>()

async function job<T>(event: IpcMainInvokeEvent, run: (signal: AbortSignal, progress: (done: number, total: number, label: string) => void) => Promise<T>): Promise<T> {
  const { sender } = event
  running.get(sender.id)?.abort()
  const controller = new AbortController()
  running.set(sender.id, controller)
  const stop = (): void => controller.abort()
  sender.once('destroyed', stop)
  let last = 0
  try {
    return await run(controller.signal, (done, total, label) => {
      const now = Date.now()
      if (done > 0 && done < total && now - last < 100) return
      last = now
      if (!sender.isDestroyed()) sender.send('portable:progress', { done, total, label })
    })
  } finally {
    if (!sender.isDestroyed()) sender.removeListener('destroyed', stop)
    if (running.get(sender.id) === controller) running.delete(sender.id)
  }
}

async function pick(event: IpcMainInvokeEvent, options: OpenDialogOptions): Promise<string | null> {
  const win = BrowserWindow.fromWebContents(event.sender)
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
  return result.canceled ? null : (result.filePaths[0] ?? null)
}

/** `dir`, or "dir (2)"... when it is taken. */
function freeFolder(dir: string): string {
  if (!existsSync(dir)) return dir
  for (let n = 2; ; n++) if (!existsSync(`${dir} (${n})`)) return `${dir} (${n})`
}

export function registerPortableIpc({ readProject, projectPaths, chosenPaths }: PortableOptions): void {
  /** Where the user looked for media last. */
  let lastFolder = ''
  const startFolder = (projectPath: unknown): string =>
    lastFolder && existsSync(lastFolder) ? lastFolder : typeof projectPath === 'string' && projectPaths.has(projectPath) ? dirname(projectPath) : app.getPath('home')

  ipcMain.handle('portable:cancel', (event) => running.get(event.sender.id)?.abort())

  // Media that are not where the project remembers them

  ipcMain.handle('media:sizes', (_event, paths: unknown) =>
    Promise.all((Array.isArray(paths) ? paths : []).map((p) => (typeof p === 'string' ? fileSize(p) : null)))
  )
  /** The user points at one file (`replace`: to use instead of one that is there); other missing files that moved along with it are found too. */
  ipcMain.handle('media:chooseFile', async (event, wanted: unknown, others: unknown, extensions: unknown, projectPath: unknown, replace: unknown) => {
    const [media] = asWanted([wanted])
    if (!media) throw new Error('No file to look for')
    const known = (Array.isArray(extensions) ? extensions : []).filter((e): e is string => typeof e === 'string' && /^\w+$/.test(e))
    const path = await pick(event, {
      title: replace === true ? `Replace ${media.name} with` : `Where is ${media.name}?`,
      buttonLabel: 'Use This File',
      defaultPath: startFolder(projectPath),
      properties: ['openFile'],
      filters: [...(known.length ? [{ name: 'Media files', extensions: known }] : []), { name: 'All files', extensions: ['*'] }]
    })
    if (!path) return null
    lastFolder = dirname(path)
    const size = (await fileSize(path)) ?? 0
    const found: Record<string, FoundMedia> = await findMoved(media, path, asWanted(others))
    allowMediaPaths([path, ...Object.values(found).map((f) => f.path)])
    return { path, size, found }
  })
  /** The user points at a folder; `wanted` are looked for in it, `others` where they should be if they moved too. */
  ipcMain.handle('media:chooseFolder', async (event, wanted: unknown, others: unknown, projectPath: unknown) => {
    const media = asWanted(wanted)
    const folder = await pick(event, {
      title: media.length === 1 ? `Folder to look for ${media[0].name} in` : `Folder to look for ${media.length} files in`,
      buttonLabel: 'Search Here',
      defaultPath: startFolder(projectPath),
      properties: ['openDirectory']
    })
    if (!folder) return null
    lastFolder = folder
    return job(event, async (signal, progress) => {
      progress(0, 0, folder)
      const result = await searchMedia(folder, media, { signal })
      if (signal.aborted) return null
      const first = media.find((m) => result.found[m.id])
      if (first) {
        const left = asWanted(others).filter((o) => !result.found[o.id] && !result.ambiguous[o.id])
        Object.assign(result.found, await findMoved(first, result.found[first.id].path, left))
      }
      allowMediaPaths(Object.values(result.found).map((f) => f.path))
      return { folder, ...result }
    })
  })
  /** The same search in a folder an agent named. */
  ipcMain.handle('media:searchFolder', async (event, folder: unknown, wanted: unknown) => {
    if (typeof folder !== 'string' || !agentFolders.has(folder)) throw new Error('Not a folder the agent named')
    const info = await stat(folder).catch(() => null)
    if (!info?.isDirectory()) throw new Error(`No such folder: ${folder}`)
    return job(event, async (signal): Promise<SearchResult> => {
      const result = await searchMedia(folder, asWanted(wanted), { signal, maxMs: 120_000 })
      allowMediaPaths(Object.values(result.found).map((f) => f.path))
      return result
    })
  })

  // File › Export Project with Media

  ipcMain.handle('project:pack', async (event, name: unknown, json: unknown, files: unknown, projectPath: unknown) => {
    if (typeof name !== 'string' || typeof json !== 'string' || !Array.isArray(files)) throw new Error('Nothing to pack')
    const media = (files as Partial<PackedFile>[]).map((f) => {
      const parts = typeof f?.name === 'string' ? entryParts(f.name) : null
      if (!parts || parts.length !== 2 || typeof f.path !== 'string' || !isAbsolute(f.path)) throw new Error('Not a media file')
      return { name: parts.join('/'), path: f.path }
    })
    const stem = portableName(name)
    const folder = typeof projectPath === 'string' && projectPaths.has(projectPath) ? dirname(projectPath) : app.getPath('documents')
    const options = {
      title: 'Export Project with Media',
      defaultPath: join(folder, `${stem}.zip`),
      filters: [{ name: 'ZIP file', extensions: ['zip'] }]
    }
    const win = BrowserWindow.fromWebContents(event.sender)
    const picked = win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options)
    if (picked.canceled || !picked.filePath) return null
    const target = picked.filePath
    return job(event, async (signal, progress) => {
      const sizes = await Promise.all(media.map((m) => fileSize(m.path)))
      const gone = media.find((_, i) => sizes[i] === null)
      if (gone) throw new Error(`${gone.path} is not there any more`)
      const total = sizes.reduce<number>((sum, s) => sum + (s ?? 0), Buffer.byteLength(json))
      progress(0, total, target)
      // Written beside and renamed, so a file it replaces is kept until the new one is whole.
      const part = `${target}.part`
      try {
        await writeArchive(part, [{ name: `${stem}.boar`, data: json }, ...media], (done) => progress(done, total, target), signal)
        await rename(part, target)
      } catch (err) {
        await rm(part, { force: true }).catch(() => undefined)
        if (err instanceof ArchiveCancelled) return null
        if ((err as NodeJS.ErrnoException).code === 'ENOSPC') throw new Error(`not enough free space: ${formatBytes(total)} needed`)
        throw err
      }
      chosenPaths.add(target)
      return { path: target, size: total }
    })
  })

  // A zip file with a project in it: unpacked where the user picks, then opened.

  ipcMain.handle('project:unpack', async (event, archive: unknown): Promise<OpenedProject | null> => {
    if (typeof archive !== 'string' || !archives.has(archive)) throw new Error('Not a zip file the user opened')
    const files = (await listArchive(archive)).flatMap((f) => {
      const parts = entryParts(f.name)
      return parts ? [{ ...f, parts }] : []
    })
    const projects = files.filter((f) => /\.boar$/i.test(f.name)).sort((a, b) => a.parts.length - b.parts.length)
    if (projects.length === 0) throw new Error('there is no Boar project (.boar) in this zip file')
    const total = files.reduce((sum, f) => sum + f.size, 0)

    const parent = await pick(event, {
      title: `Where to unpack ${basename(archive)} (${formatBytes(total)})`,
      buttonLabel: 'Unpack Here',
      defaultPath: dirname(archive),
      properties: ['openDirectory', 'createDirectory']
    })
    if (!parent) return null
    // One folder around everything becomes the project's folder, instead of a folder in a folder.
    const top = files[0].parts[0]
    const strip = files.every((f) => f.parts.length > 1 && f.parts[0] === top) ? 1 : 0
    const folder = freeFolder(join(parent, strip ? top : portableName(basename(archive, extname(archive)))))
    const done = await job(event, async (signal, progress) => {
      progress(0, total, folder)
      try {
        await extractArchive(archive, folder, files, strip, (bytes) => progress(bytes, total, folder), signal)
        return true
      } catch (err) {
        if (err instanceof ArchiveCancelled) return false
        throw err
      }
    })
    if (!done) return null
    const project =
      projects.length === 1
        ? join(folder, ...projects[0].parts.slice(strip))
        : await pick(event, {
            title: `Which of the ${projects.length} projects to open?`,
            defaultPath: folder,
            properties: ['openFile'],
            filters: [{ name: 'Boar project', extensions: ['boar'] }]
          })
    return project ? readProject(project, folder) : null
  })
}
