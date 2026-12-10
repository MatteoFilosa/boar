import { useMemo, useState } from 'react'
import { X } from 'lucide-react'
import * as A from '../core/actions'
import { useEditor } from '../core/store'
import type { SubtitleFormat } from '../core/srt'
import { captionTracks } from '../engine/translate'
import { captionFileName, exportCaptions, trackCues } from '../engine/captionFiles'

const FORMATS: { id: SubtitleFormat; label: string }[] = [
  { id: 'srt', label: 'SubRip (.srt): YouTube, Facebook, LinkedIn, most players' },
  { id: 'vtt', label: 'WebVTT (.vtt): web pages, Vimeo' }
]

/**
 * Export Captions: a caption track saved as a subtitle file, so sites show
 * it as subtitles viewers switch on (and translations as more languages).
 */
export function ExportCaptionsDialog({ trackId }: { trackId?: string }): React.JSX.Element {
  const project = useEditor((s) => s.project)
  const hasRange = useEditor((s) => s.timeSelection !== null)
  const tracks = useMemo(() => captionTracks(), [project])
  const selected = useEditor((s) => s.project.events.find((e) => s.selection.includes(e.id) && e.text)?.trackId)
  const [track, setTrack] = useState(() => {
    const preferred = trackId ?? selected
    return tracks.find((t) => t.id === preferred)?.id ?? tracks.find((t) => t.name === 'Captions')?.id ?? tracks[0]?.id ?? ''
  })
  const format = useEditor((s) => s.options.captionFormat)
  const [selectionOnly, setSelectionOnly] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const count = useMemo(() => (track ? trackCues(track, selectionOnly && hasRange).length : 0), [track, selectionOnly, hasRange, project])

  const save = async (): Promise<void> => {
    setError('')
    setBusy(true)
    try {
      const done = await exportCaptions(track, format, selectionOnly && hasRange)
      if (done) A.closeDialog()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(false)
    }
  }

  const blocker =
    tracks.length === 0
      ? 'There are no captions to export: make them with Generate Captions, or add text events.'
      : count === 0
        ? 'No captions of this track play in the time selection.'
        : ''
  return (
    <div className="modal-backdrop">
      <div className="modal" style={{ width: 560 }} role="dialog" aria-label="Export captions">
        <div className="modal-title">
          <span>Export Captions</span>
          <button className="tool-btn" title="Close (Esc)" onClick={() => A.closeDialog()}>
            <X size={14} />
          </button>
        </div>
        <div className="modal-body">
          <p className="dim">
            Saves the captions as a subtitle file to upload next to the video: viewers can switch them on and off, and sites
            translate and index them. Upload each translated track ("Captions (EN)") as its own language.
          </p>
          <div className="form">
            <label>Captions</label>
            <select className="select" value={track} disabled={busy} onChange={(e) => setTrack(e.target.value)}>
              {tracks.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name} · {t.count} caption{t.count === 1 ? '' : 's'}
                </option>
              ))}
            </select>
            <label>Format</label>
            <select
              className="select"
              value={format}
              disabled={busy}
              onChange={(e) => A.setOption('captionFormat', e.target.value as SubtitleFormat)}
            >
              {FORMATS.map((f) => (
                <option key={f.id} value={f.id}>
                  {f.label}
                </option>
              ))}
            </select>
            {hasRange && (
              <>
                <label>Range</label>
                <label className="te-check">
                  <input type="checkbox" checked={selectionOnly} disabled={busy} onChange={(e) => setSelectionOnly(e.target.checked)} />
                  Only the time selection, timed from its start (for a render of the selection)
                </label>
              </>
            )}
          </div>
          {track && !blocker && (
            <p className="dim">
              {count} caption{count === 1 ? '' : 's'} as "{captionFileName(track, format)}"
            </p>
          )}
          {(blocker || error) && <div className="render-result error">{error || blocker}</div>}
          <div className="modal-actions">
            <button className="btn" onClick={() => A.closeDialog()}>
              Close
            </button>
            <button className="btn primary" disabled={busy || !!blocker} onClick={() => void save()}>
              Export...
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}
