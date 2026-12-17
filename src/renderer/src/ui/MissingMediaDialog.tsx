import { useEffect, useRef, useState } from 'react'
import { Check, FileSearch, Folder, FolderSearch, LoaderCircle, RotateCcw, Save, Trash2, TriangleAlert } from 'lucide-react'
import * as A from '../core/actions'
import { saveProject } from '../core/session'
import { useEditor } from '../core/store'
import type { MediaItem } from '../core/types'
import { missingMedia } from '../core/relink'
import { remakeReversed, reversedOriginal } from '../engine/reverse'
import { chooseFileFor, chooseFolderFor } from '../media/relink'
import { clearPortableProgress, usePortableProgress } from '../media/package'
import { bridge } from '../platform'
import { folderOf } from '../../../shared/paths'
import { FloatingWindow } from './FloatingWindow'

const plural = (n: number, word: string): string => `${n} ${word}${n === 1 ? '' : 's'}`

/** A project opened straight from inside a zip: Windows unpacks only the project file, into a temporary folder. */
const insideZip = (path: string | null): boolean => !!path && /\.zip(\.[^\\/]*)?[\\/]/i.test(path)

/**
 * Missing Media: files that are not where the project remembers them, grouped
 * by the folder they were in. A folder (for one group or for all of them) or a
 * single file says where they are now; the edit stays as it is.
 */
export function MissingMediaDialog(): React.JSX.Element {
  const media = useEditor((s) => s.media)
  const project = useEditor((s) => s.project)
  const projectPath = useEditor((s) => s.projectPath)
  const searching = usePortableProgress((s) => s.progress)
  const [busy, setBusy] = useState(false)
  const [notes, setNotes] = useState<Record<string, string>>({})
  // Files stay listed, at the folder they were in, once they are found.
  const listed = useRef(new Map<string, string>())
  const missing = missingMedia(media, project)
  for (const m of missing) if (!listed.current.has(m.id)) listed.current.set(m.id, folderOf(m.path))

  useEffect(
    () =>
      // Closed while searching a folder: the search stops.
      useEditor.subscribe((s, prev) => {
        if (prev.dialog?.kind === 'missingMedia' && s.dialog?.kind !== 'missingMedia') void bridge?.cancelPortable()
      }),
    []
  )

  const uses = new Map<string, number>()
  for (const e of project.events) if (e.mediaId) uses.set(e.mediaId, (uses.get(e.mediaId) ?? 0) + 1)
  const groups = new Map<string, MediaItem[]>()
  for (const [id, folder] of listed.current) {
    const m = media.find((x) => x.id === id)
    if (m) groups.set(folder, [...(groups.get(folder) ?? []), m])
  }
  const unused = missing.filter((m) => !uses.has(m.id))

  const run = async (task: () => Promise<unknown>): Promise<void> => {
    setBusy(true)
    try {
      await task()
    } catch (err) {
      A.setStatus(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
      clearPortableProgress()
    }
  }
  const searchFolder = (ids: string[]): Promise<void> =>
    run(async () => {
      const result = await chooseFolderFor(ids)
      if (!result) return
      const next: Record<string, string> = {}
      for (const id of ids) {
        const several = result.ambiguous[id]
        if (several) next[id] = `${several.length} different files with this name there: choose the right one`
        else if (result.found[id]?.otherSize) next[id] = 'Found by name, with another size: check that it is the right file'
        else if (!result.found[id]) next[id] = `Not in ${result.folder}`
      }
      setNotes((old) => ({ ...old, ...next }))
    })

  const row = (m: MediaItem): React.JSX.Element => {
    const count = uses.get(m.id) ?? 0
    const reading = m.status === 'analyzing' || m.convertProgress !== undefined
    const state = m.convertProgress !== undefined
      ? `${m.missing ? 'Making it again' : 'Converting'} ${Math.round(m.convertProgress * 100)}%`
      : m.missing
        ? (notes[m.id] ?? 'Not found')
        : reading
          ? 'Reading…'
          : m.status === 'error'
            ? m.error
            : [m.path, notes[m.id]].filter(Boolean).join(' · ')
    return (
      <div key={m.id} className={`mm-row${m.status === 'ready' ? ' found' : ''}`}>
        {reading ? <LoaderCircle className="spin" size={14} /> : m.status === 'ready' ? <Check size={14} /> : <TriangleAlert size={14} />}
        <div className="mm-file">
          <div className="mm-name" title={m.name}>
            {m.name}
          </div>
          <div className="dim mm-state" title={state}>
            {count ? plural(count, 'event') : 'Not used on the timeline'} · {state}
          </div>
        </div>
        {reversedOriginal(m) && m.convertProgress === undefined && (
          <button className="btn small" title="This is a reversed copy Boar made: make it again from the original" onClick={() => void remakeReversed(m.id)}>
            <RotateCcw size={12} /> Make Again
          </button>
        )}
        <button className="btn small" disabled={busy || reading} title="Pick the file, or another one to use in its place" onClick={() => void run(() => chooseFileFor(m.id))}>
          <FileSearch size={12} /> Choose File...
        </button>
      </div>
    )
  }

  return (
    <FloatingWindow id="missingMedia" className="missing-window" title="Missing Media">
      <div className="modal-body">
        {missing.length > 0 ? (
          <p className="dim">
            {plural(missing.length, 'file')} of this project {missing.length === 1 ? 'is' : 'are'} not where the project remembers{' '}
            {missing.length === 1 ? 'it' : 'them'}. Choose a folder to look in (its subfolders are searched too) or a single file: the edit stays as it
            is, and files that moved together are found together.
          </p>
        ) : (
          <p className="dim">{groups.size ? 'Every file was found. Save the project to keep their new place.' : 'No media are missing.'}</p>
        )}
        {missing.length > 0 && insideZip(projectPath) && (
          <div className="render-result note">
            This project was opened from inside a zip file, which leaves its media behind. Open the zip file itself instead (File › Open): Boar unpacks
            everything.
          </div>
        )}
        {busy && searching && (
          <div className="render-result note">
            <LoaderCircle className="spin" size={14} /> Searching {searching.label}…
            <button className="btn small" onClick={() => void bridge?.cancelPortable()}>
              Stop
            </button>
          </div>
        )}
        {groups.size > 0 && (
          <div className="mm-list">
            {[...groups].map(([folder, items]) => {
              const lost = items.filter((m) => m.missing)
              return (
                <div key={folder} className="mm-group">
                  <div className="mm-folder">
                    <Folder size={14} />
                    <span title={folder}>{folder || 'Folder not known'}</span>
                    {lost.length > 0 && (
                      <button
                        className="btn small"
                        disabled={busy}
                        title="Pick the folder these files are in now"
                        onClick={() => void searchFolder(lost.map((m) => m.id))}
                      >
                        <FolderSearch size={12} /> Choose Folder ({lost.length})...
                      </button>
                    )}
                  </div>
                  {items.map(row)}
                </div>
              )
            })}
          </div>
        )}
        <div className="modal-actions">
          {unused.length > 0 && (
            <button
              className="btn mm-remove"
              disabled={busy}
              title="Takes the missing files no event plays out of Project Media"
              onClick={() => A.removeUnusedMedia(unused.map((m) => m.id))}
            >
              <Trash2 size={13} /> Remove Unused ({unused.length})
            </button>
          )}
          <button className="btn" onClick={A.closeDialog}>
            Close
          </button>
          {missing.length > 0 ? (
            <button className="btn primary" disabled={busy} onClick={() => void searchFolder(missing.map((m) => m.id))}>
              <FolderSearch size={13} /> Search All in a Folder...
            </button>
          ) : (
            groups.size > 0 && (
              <button className="btn primary" onClick={() => void saveProject(false).then((saved) => saved && A.closeDialog())}>
                <Save size={13} /> Save Project
              </button>
            )
          )}
        </div>
      </div>
    </FloatingWindow>
  )
}
