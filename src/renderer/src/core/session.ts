import { create } from 'zustand'
import { closeDialog, openDialog, setStatus, updateMedia } from './actions'
import { mediaItemFromSaved, parseProject, serializeProject, usedMediaIds } from './projectFile'
import { NOT_FOUND, placeSaved } from './relink'
import { adoptRecoveredCopy } from './autosave'
import { emptyProject, hasUnsavedChanges, mediaKey, useEditor } from './store'
import type { MediaItem } from './types'
import { dropMediaCache } from '../media/cache'
import { track } from '../media/importer'
import { canRead } from '../media/source'
import { type OpenedProject, type ResolvedMedia, bridge, mediaPathUrl } from '../platform'
import { describeError, logLine } from '../log'
import { baseName } from '../../../shared/paths'
import { getEngine } from '../engine/preview'

const get = useEditor.getState
const set = useEditor.setState

export const isDirty = (): boolean => hasUnsavedChanges(get())

export function projectName(path: string | null): string {
  if (!path) return 'Untitled'
  return (path.split(/[\\/]/).pop() ?? path).replace(/\.boar$/i, '')
}

/** Saves the project (Ctrl+S). In the browser the .boar file is downloaded instead. */
export async function saveProject(saveAs = false): Promise<boolean> {
  const { project, media, projectPath, transcripts, shorts } = get()
  const json = serializeProject(project, media, transcripts, shorts)
  if (bridge) {
    try {
      const path = await bridge.saveProject(json, projectPath, saveAs)
      if (!path) return false
      set({ projectPath: path, savedProject: project, savedTranscripts: transcripts, savedShorts: shorts, savedMediaKey: mediaKey(media) })
      setStatus(`Saved ${path}`)
      void refreshRecentProjects()
      return true
    } catch (err) {
      setStatus(`Save failed: ${err instanceof Error ? err.message : String(err)}`)
      return false
    }
  }
  const name = `${projectName(projectPath)}.boar`
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }))
  const a = document.createElement('a')
  a.href = url
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
  set({ projectPath: name, savedProject: project, savedTranscripts: transcripts, savedShorts: shorts, savedMediaKey: mediaKey(media) })
  setStatus(`Downloaded ${name} (only the desktop app keeps media paths)`)
  return true
}

function pickProjectInBrowser(): Promise<{ path: string; json: string } | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = '.boar,application/json'
    input.onchange = async () => {
      const file = input.files?.[0]
      resolve(file ? { path: file.name, json: await file.text() } : null)
    }
    input.click()
  })
}

/** What opening gave: a project, or a zip file to unpack first. */
async function openResult(opened: OpenedProject | { archive: string } | { path: string; json: string } | null): Promise<void> {
  if (!opened) return
  if ('archive' in opened) await openArchive(opened.archive)
  else loadProject(opened)
}

/** A zip file with a project in it: unpacks it where the user picks and opens the project. */
async function openArchive(archive: string): Promise<void> {
  const b = bridge
  if (!b) return
  const name = baseName(archive)
  openDialog({ kind: 'unpack', archive })
  // Closing the window (Esc too) stops the unpacking.
  const off = useEditor.subscribe((s) => {
    if (s.dialog?.kind === 'unpack') return
    off()
    void b.cancelPortable()
  })
  try {
    const opened = await b.unpackProject(archive)
    off()
    if (get().dialog?.kind === 'unpack') closeDialog()
    if (opened) loadProject(opened)
    else setStatus(`${name} was not unpacked`)
  } catch (err) {
    off()
    if (get().dialog?.kind === 'unpack') closeDialog()
    logLine('error', `Unpacking ${archive} failed: ${describeError(err)}`)
    setStatus(`Cannot open ${name}: ${ipcMessage(err)}`)
    openDialog({ kind: 'unpack', archive, error: ipcMessage(err) })
  }
}

/** What went wrong, without the words Electron puts before errors of the main process. */
export const ipcMessage = (err: unknown): string =>
  err instanceof Error ? err.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') : String(err)

/** Opens a .boar project (Ctrl+O), or a zip file with one, and reconnects its media files. */
export async function openProject(): Promise<void> {
  if (get().playing) return
  if (isDirty() && !window.confirm('The project has unsaved changes. Discard them?')) return
  await openResult(bridge ? await bridge.openProject() : await pickProjectInBrowser())
}

/** A project file (or a zip file with one) dropped on the window. */
export async function openDroppedProject(file: File): Promise<void> {
  const path = bridge?.pathForFile(file)
  if (!bridge && /\.zip$/i.test(file.name)) {
    setStatus('Opening a project from a zip file needs the desktop app')
    return
  }
  getEngine().pause()
  if (isDirty() && !window.confirm(`The project has unsaved changes. Discard them and open ${file.name}?`)) return
  try {
    await openResult(bridge && path ? await bridge.openDroppedProject(path) : { path: file.name, json: await file.text() })
  } catch (err) {
    setStatus(`Cannot open ${file.name}: ${ipcMessage(err)}`)
  }
}

// File › Open Recent (the main process keeps the list)

export interface RecentProject {
  path: string
  /** Shown in the menu: the file name, with its folder when two have the same name. */
  label: string
  missing: boolean
}

export const useRecentProjects = create<{ list: RecentProject[] }>()(() => ({ list: [] }))

export async function refreshRecentProjects(): Promise<void> {
  if (!bridge) return
  const entries = await bridge.recentProjects().catch(() => [])
  const names = entries.map((e) => projectName(e.path))
  const folder = (path: string): string => path.split(/[\\/]/).slice(-2, -1)[0] ?? ''
  useRecentProjects.setState({
    list: entries.map((e, i) => ({
      path: e.path,
      label: names.indexOf(names[i]) !== names.lastIndexOf(names[i]) ? `${names[i]} (${folder(e.path)})` : names[i],
      missing: e.missing
    }))
  })
}

export async function openRecentProject(path: string): Promise<void> {
  if (!bridge || get().playing) return
  if (isDirty() && !window.confirm(`The project has unsaved changes. Discard them and open ${projectName(path)}?`)) return
  try {
    loadProject(await bridge.openRecentProject(path))
  } catch (err) {
    setStatus(`Cannot open ${path}: ${ipcMessage(err)}`)
    void refreshRecentProjects()
  }
}

export async function clearRecentProjects(): Promise<void> {
  await bridge?.clearRecentProjects()
  await refreshRecentProjects()
}

let recovery: Promise<void> | null = null

/** Offers back the project a crash left unsaved (the main process asks); once per page. */
export function recoverAutosave(): Promise<void> {
  if (!bridge) return Promise.resolve()
  recovery ??= bridge
    .recoverAutosave()
    .then((copy) => {
      if (!copy) return
      adoptRecoveredCopy()
      loadProject(copy, copy.savedAt)
    })
    .catch((err: unknown) => setStatus(`Cannot recover the project: ${err instanceof Error ? err.message : String(err)}`))
  return recovery
}

let launchStarted = false

/** Opens the project Boar was started with, and the ones the file manager sends later. */
export function startLaunchProjects(): void {
  if (!bridge || launchStarted) return
  launchStarted = true
  void refreshRecentProjects()
  const take = async (): Promise<void> => {
    const opened = await bridge!.takeLaunchProject().catch((err: unknown) => {
      setStatus(`Cannot open the project: ${err instanceof Error ? err.message : String(err)}`)
      return null
    })
    if (!opened) return
    getEngine().pause()
    if (isDirty() && !window.confirm(`The project has unsaved changes. Discard them and open ${projectName(opened.path)}?`)) return
    loadProject(opened)
  }
  bridge.onLaunchProject(() => void take())
  void take()
}

/** Shows a project file; `recoveredAt` marks an autosaved copy, which opens with unsaved changes. */
function loadProject(opened: { path: string | null; json: string; media?: ResolvedMedia | null }, recoveredAt?: number): void {
  let parsed: ReturnType<typeof parseProject>
  try {
    parsed = parseProject(opened.json)
  } catch (err) {
    setStatus(`Cannot open ${opened.path ?? 'the project'}: ${err instanceof Error ? err.message : String(err)}`)
    return
  }
  for (const m of get().media) {
    if (m.url.startsWith('blob:')) URL.revokeObjectURL(m.url)
    if (m.poster.startsWith('blob:') && m.poster !== m.url) URL.revokeObjectURL(m.poster)
    dropMediaCache(m.id)
  }
  const media: MediaItem[] = parsed.media.map((m) => {
    const saved = placeSaved(m, opened.media)
    return mediaItemFromSaved(saved, saved.path && bridge ? mediaPathUrl(saved.path) : '')
  })
  const missing = new Set(opened.media?.missing)
  const moved = Object.keys(opened.media?.moved ?? {}).length
  const recovered = recoveredAt !== undefined
  set({
    project: parsed.project,
    // A recovered copy differs from its file (or has none): it opens as unsaved.
    savedProject: recovered ? emptyProject() : parsed.project,
    past: [],
    future: [],
    media,
    selection: [],
    selectedTrackId: null,
    timeSelection: null,
    cursor: 0,
    dialog: null,
    projectPath: opened.path,
    transcripts: parsed.transcripts,
    savedTranscripts: parsed.transcripts,
    shorts: parsed.shorts,
    savedShorts: parsed.shorts,
    savedMediaKey: mediaKey(media),
    longVideo: null
  })
  setStatus(
    recovered
      ? `Recovered ${projectName(opened.path)} as autosaved on ${new Date(recoveredAt).toLocaleString()}: save it to keep it`
      : `Opened ${opened.path}`
  )
  if (!recovered) void refreshRecentProjects()
  const reading: Promise<unknown>[] = []
  for (const m of media) {
    if (!canRead(m) || missing.has(m.id)) updateMedia(m.id, { status: 'error', error: NOT_FOUND, missing: true })
    else reading.push(track(m))
  }
  // Only files the timeline plays are worth a window; Project Media marks the others.
  const used = usedMediaIds(parsed.project)
  if (bridge && media.some((m) => missing.has(m.id) && used.has(m.id))) openDialog({ kind: 'missingMedia' })
  if (moved || missing.size) {
    logLine('info', `Opened ${opened.path ?? 'a project'}: ${moved} media found in another place, ${missing.size} missing`)
    const found = moved ? [`${moved} media file${moved > 1 ? 's' : ''} found in ${moved > 1 ? 'their' : 'its'} new place`] : []
    const lost = missing.size ? [`${missing.size} not found (File › Missing Media)`] : []
    const { project } = get()
    // Reading the files writes in the status bar: this goes last.
    void Promise.allSettled(reading).then(() => {
      if (get().project === project) setStatus(`Opened ${projectName(opened.path)}: ${[...found, ...lost].join(', ')}`)
    })
  }
}
