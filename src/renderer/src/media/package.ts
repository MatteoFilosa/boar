import { create } from 'zustand'
import { setStatus } from '../core/actions'
import { packProject } from '../core/projectFile'
import { ipcMessage, projectName } from '../core/session'
import { useEditor } from '../core/store'
import { describeError, logLine } from '../log'
import { type PortableProgress, bridge } from '../platform'

// Export Project with Media: the project and the files it uses in one zip
// file, to go on with it on another PC. The main process writes it
// (src/main/portable.ts); opening it again is in core/session.ts.

/** Packing, unpacking or searching as the main process reports it (null: nothing running). */
export const usePortableProgress = create<{ progress: PortableProgress | null }>()(() => ({ progress: null }))
bridge?.onPortableProgress((progress) => usePortableProgress.setState({ progress }))

export const clearPortableProgress = (): void => usePortableProgress.setState({ progress: null })

export interface PackageContents {
  files: number
  bytes: number
  /** Media without a file on disk: the package goes without them. */
  leftOut: string[]
}

const current = (onlyUsed: boolean): ReturnType<typeof packProject> => {
  const { project, media, transcripts, shorts } = useEditor.getState()
  return packProject(project, media, transcripts, shorts, onlyUsed)
}

/** What a package of the project would hold. */
export async function packageContents(onlyUsed: boolean): Promise<PackageContents> {
  const { files, leftOut } = current(onlyUsed)
  const sizes = (await bridge?.mediaSizes(files.map((f) => f.path))) ?? []
  return {
    files: sizes.filter((s) => s !== null).length,
    bytes: sizes.reduce<number>((sum, s) => sum + (s ?? 0), 0),
    leftOut: [...leftOut, ...files.filter((_, i) => sizes[i] === null).map((f) => f.name.split('/').pop() as string)]
  }
}

/**
 * Asks where to save, then writes the package. The project as it is now goes
 * in, saved or not. Null when cancelled.
 */
export async function exportPackage(onlyUsed: boolean): Promise<{ path: string; bytes: number; files: number; leftOut: string[] } | null> {
  if (!bridge) throw new Error('Exporting a project with its media needs the desktop app')
  const { projectPath } = useEditor.getState()
  // A file deleted meanwhile is left out like the missing ones, instead of stopping the whole package.
  const { media } = useEditor.getState()
  const sizes = await bridge.mediaSizes(media.map((m) => m.path))
  const gone = new Set(media.filter((m, i) => m.path && sizes[i] === null).map((m) => m.id))
  const { project, transcripts, shorts } = useEditor.getState()
  const pack = packProject(project, media.map((m) => (gone.has(m.id) ? { ...m, missing: true } : m)), transcripts, shorts, onlyUsed)
  try {
    const done = await bridge.packProject(projectName(projectPath), pack.json, pack.files, projectPath)
    if (!done) {
      setStatus('Project not exported')
      return null
    }
    logLine('info', `Exported the project with ${pack.files.length} media files: ${done.path}`)
    setStatus(`Project exported with its media: ${done.path}`)
    return { path: done.path, bytes: done.size, files: pack.files.length, leftOut: pack.leftOut }
  } catch (err) {
    logLine('error', `Exporting the project with its media failed: ${describeError(err)}`)
    setStatus(`Export failed: ${ipcMessage(err)}`)
    throw new Error(ipcMessage(err))
  } finally {
    clearPortableProgress()
  }
}
