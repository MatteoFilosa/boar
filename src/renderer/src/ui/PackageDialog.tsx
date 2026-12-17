import { useEffect, useRef, useState } from 'react'
import { FolderOpen, Package, X } from 'lucide-react'
import * as A from '../core/actions'
import { useEditor } from '../core/store'
import { type PackageContents, clearPortableProgress, exportPackage, packageContents, usePortableProgress } from '../media/package'
import { type PortableProgress, bridge } from '../platform'
import { formatBytes } from '../../../shared/bytes'
import { baseName } from '../../../shared/paths'
import { BoarProgress } from './BoarProgress'

const part = (p: PortableProgress | null): number | null => (p && p.total > 0 ? p.done / p.total : null)

/** Export Project with Media: the project and its files in one zip, to go on with it on another PC. */
export function PackageDialog(): React.JSX.Element {
  const [onlyUsed, setOnlyUsed] = useState(false)
  const [contents, setContents] = useState<PackageContents | null>(null)
  const [state, setState] = useState<'idle' | 'running' | 'done'>('idle')
  const [result, setResult] = useState<{ path: string; bytes: number } | null>(null)
  const [error, setError] = useState('')
  const progress = usePortableProgress((s) => s.progress)
  const open = useRef(true)

  useEffect(() => {
    let current = true
    void packageContents(onlyUsed).then((c) => current && setContents(c))
    return () => {
      current = false
    }
  }, [onlyUsed])
  useEffect(() => {
    open.current = true
    return () => {
      open.current = false
    }
  }, [])

  const start = async (): Promise<void> => {
    setError('')
    setState('running')
    // Closing the window (Esc too) stops the export.
    const off = useEditor.subscribe((s) => {
      if (s.dialog?.kind !== 'package') void bridge?.cancelPortable()
    })
    try {
      const done = await exportPackage(onlyUsed)
      if (!open.current) return
      setResult(done)
      setState(done ? 'done' : 'idle')
    } catch (err) {
      if (!open.current) return
      setError(err instanceof Error ? err.message : String(err))
      setState('idle')
    } finally {
      off()
    }
  }

  const running = state === 'running'
  const leftOut = contents?.leftOut ?? []
  return (
    <div className="modal-backdrop">
      <div className="modal" style={{ width: 560 }} role="dialog" aria-label="Export project with media">
        <div className="modal-title">
          <span>Export Project with Media</span>
          <button className="tool-btn" title={running ? 'Cancel (Esc)' : 'Close (Esc)'} onClick={A.closeDialog}>
            <X size={14} />
          </button>
        </div>
        <div className="modal-body">
          <p className="dim">
            Puts the project and copies of its media in one ZIP file, to go on with it on another PC or hand it to someone. There, open the ZIP file in Boar
            (File › Open, or drop it on the window): it unpacks and everything is in place.
          </p>
          <label className="te-check">
            <input type="checkbox" checked={onlyUsed} disabled={running} onChange={(e) => setOnlyUsed(e.target.checked)} />
            Only media used on the timeline
          </label>
          <p className="dim mm-summary">
            {contents ? `${contents.files} media file${contents.files === 1 ? '' : 's'}, ${formatBytes(contents.bytes)}` : 'Counting…'}
          </p>
          {leftOut.length > 0 && state !== 'done' && (
            <div className="render-result note">
              <span>
                {leftOut.length === 1 ? 'One file is missing and stays out' : `${leftOut.length} files are missing and stay out`}: {leftOut.slice(0, 4).join(', ')}
                {leftOut.length > 4 ? ` and ${leftOut.length - 4} more` : ''}.
              </span>
              <button className="btn small" disabled={running} onClick={() => A.openDialog({ kind: 'missingMedia' })}>
                Missing Media...
              </button>
            </div>
          )}
          {((running && progress) || state === 'done') && (
            <BoarProgress value={state === 'done' ? 1 : part(progress)} done={state === 'done'}>
              {running && progress && `Copying… ${formatBytes(progress.done)} of ${formatBytes(progress.total)}`}
            </BoarProgress>
          )}
          {state === 'done' && result && (
            <div className="render-result ok">
              {result.path}
              <button className="btn small" onClick={() => void bridge?.revealFile(result.path)}>
                <FolderOpen size={12} /> Show in Folder
              </button>
            </div>
          )}
          {error && <div className="render-result error">{error}</div>}
          <div className="modal-actions">
            <button className="btn" onClick={running ? () => void bridge?.cancelPortable() : A.closeDialog}>
              {running ? 'Cancel' : 'Close'}
            </button>
            {state !== 'done' && (
              <button className="btn primary" disabled={running || !contents} onClick={() => void start()}>
                <Package size={13} /> Export...
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}

/** Progress while a zip file with a project is unpacked (core/session.ts runs it). Closing it stops. */
export function UnpackDialog({ archive, error }: { archive: string; error?: string }): React.JSX.Element {
  const progress = usePortableProgress((s) => s.progress)
  useEffect(() => clearPortableProgress, [])
  return (
    <div className="modal-backdrop">
      <div className="modal" style={{ width: 480 }} role="dialog" aria-label="Open a project from a zip file">
        <div className="modal-title">
          <span>Open {baseName(archive)}</span>
          <button className="tool-btn" title={error ? 'Close (Esc)' : 'Cancel (Esc)'} onClick={A.closeDialog}>
            <X size={14} />
          </button>
        </div>
        <div className="modal-body">
          {error ? (
            <div className="render-result error">{error}</div>
          ) : (
            <>
              <p className="dim">{progress ? `Unpacking the project and its media into ${progress.label}` : 'Choose where to unpack the project and its media.'}</p>
              {progress && (
                <BoarProgress value={part(progress)}>
                  {formatBytes(progress.done)} of {formatBytes(progress.total)}
                </BoarProgress>
              )}
            </>
          )}
          <div className="modal-actions">
            <button className="btn" onClick={A.closeDialog}>
              {error ? 'Close' : 'Cancel'}
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
