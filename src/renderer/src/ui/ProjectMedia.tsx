import { useState } from 'react'
import { AlertTriangle, AudioLines, FileSearch, FolderInput, FolderSearch, Image as ImageIcon, LoaderCircle, Trash2, Zap } from 'lucide-react'
import * as A from '../core/actions'
import { useEditor } from '../core/store'
import { formatDuration, rateLabel, nearestStandardRate } from '../core/time'
import type { MediaItem } from '../core/types'
import { importFiles, openImportDialog } from '../media/importer'
import { startMediaDrag } from './mediaDrag'
import { type MenuEntry, openContextMenu } from './ContextMenu'
import { chooseFileFor } from '../media/relink'
import { getEngine } from '../engine/preview'
import { cancelProxy, createProxy, deleteProxy } from '../media/proxy'
import { bridge } from '../platform'
import { shortcutLabel } from './shortcuts'

function describe(m: MediaItem): string {
  if (m.status === 'error') return m.error
  if (m.convertProgress !== undefined) return `Converting ${Math.round(m.convertProgress * 100)}%`
  if (m.status === 'analyzing') return 'Analyzing…'
  const parts: string[] = []
  if (m.kind !== 'image') parts.push(formatDuration(m.duration))
  if (m.width) parts.push(`${m.width}x${m.height}`)
  if (m.fps) parts.push(`${rateLabel(nearestStandardRate(m.fps))} fps`)
  if (m.kind === 'audio' && m.sampleRate) parts.push(`${(m.sampleRate / 1000).toFixed(1)} kHz`)
  if (m.proxyProgress !== undefined) parts.push(`proxy ${Math.round(m.proxyProgress * 100)}%`)
  return parts.join(' · ')
}

function chooseFile(m: MediaItem): void {
  getEngine().pause()
  void chooseFileFor(m.id).catch((err: unknown) => A.setStatus(err instanceof Error ? err.message : String(err)))
}

/** Right-click: find or replace the file; for a video, make, stop or delete its proxy. */
function mediaMenu(e: React.MouseEvent, m: MediaItem): void {
  e.preventDefault()
  if (!bridge || m.status === 'analyzing') return
  const building = m.proxyProgress !== undefined
  openContextMenu(e.clientX, e.clientY, [
    { label: m.missing ? 'Choose File...' : 'Replace File...', icon: FileSearch, run: () => chooseFile(m) },
    ...(m.missing ? [{ label: 'Missing Media...', icon: FolderSearch, command: 'missingMedia' as const }] : []),
    ...(m.kind === 'video' && m.status === 'ready' && m.path ? ['separator' as const, ...proxyItems(m, building)] : [])
  ])
}

function proxyItems(m: MediaItem, building: boolean): MenuEntry[] {
  return [
    building
      ? { label: 'Stop Making the Proxy', run: () => cancelProxy(m.id) }
      : m.proxyUrl
        ? { label: 'Delete Proxy', run: () => void deleteProxy(m.id) }
        : { label: 'Create Proxy (smooth scrubbing)', icon: Zap, run: () => createProxy(m.id) },
    { label: 'Proxies for Videos Slow to Seek', command: 'toggleProxies', checked: useEditor.getState().options.proxies }
  ]
}

function MediaTile({ media, selected, onSelect }: { media: MediaItem; selected: boolean; onSelect: () => void }): React.JSX.Element {
  const proxies = useEditor((s) => s.options.proxies)
  return (
    <div
      className={`media-tile${selected ? ' selected' : ''}${media.status === 'error' ? ' error' : ''}`}
      title={`${media.name}\n${describe(media)}${media.convertedFrom ? `\n${media.convertedFrom}\nEdited through a copy Boar made of this camcorder file: ${media.path}` : media.path ? `\n${media.path}` : ''}\n${media.missing && bridge ? 'Double-click to choose where it is now.' : 'Drag to the timeline or double-click to add at the cursor.'}`}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        onSelect()
        if (media.status === 'ready') startMediaDrag(media.id, e.clientX, e.clientY)
      }}
      onDoubleClick={() => (media.missing && bridge ? chooseFile(media) : A.addMediaToTimeline(media.id, useEditor.getState().cursor))}
      onContextMenu={(e) => mediaMenu(e, media)}
    >
      <div className="media-thumb">
        {media.poster ? (
          <img src={media.poster} alt="" draggable={false} />
        ) : media.kind === 'audio' ? (
          <AudioLines size={28} />
        ) : media.kind === 'image' ? (
          <ImageIcon size={28} />
        ) : null}
        {media.status === 'analyzing' && <LoaderCircle className="spin media-badge" size={16} />}
        {media.status === 'error' && <AlertTriangle className="media-badge warn" size={16} />}
        {media.convertProgress !== undefined && (
          <div className="media-proxy-bar" title="Making an editable copy of this camcorder file (deinterlaced, square pixels)">
            <div style={{ width: `${Math.round(media.convertProgress * 100)}%` }} />
          </div>
        )}
        {media.proxyProgress !== undefined && (
          <div className="media-proxy-bar" title="Making a proxy for smooth scrubbing">
            <div style={{ width: `${Math.round(media.proxyProgress * 100)}%` }} />
          </div>
        )}
        {media.proxyUrl && proxies && (
          <span className="media-proxy" title="The preview plays a light copy (proxy) for smooth scrubbing; renders use the original">
            <Zap size={10} /> Proxy
          </span>
        )}
      </div>
      <div className="media-name">{media.name}</div>
      <div className="media-info">{describe(media)}</div>
    </div>
  )
}

export function ProjectMedia(): React.JSX.Element {
  const media = useEditor((s) => s.media)
  const [selected, setSelected] = useState<string | null>(null)
  const [dropping, setDropping] = useState(false)
  const missing = media.filter((m) => m.missing).length

  return (
    <div
      className={`project-media${dropping ? ' dropping' : ''}`}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'copy'
        setDropping(true)
      }}
      onDragLeave={() => setDropping(false)}
      onDrop={(e) => {
        e.preventDefault()
        setDropping(false)
        importFiles(Array.from(e.dataTransfer.files))
      }}
    >
      <div className="panel-toolbar">
        <button className="tool-btn" title={`Import media (${shortcutLabel('importMedia')})`} onClick={() => openImportDialog()}>
          <FolderInput size={15} />
        </button>
        <button
          className="tool-btn"
          title="Remove from project (only media not used on the timeline)"
          disabled={!selected}
          onClick={() => {
            if (selected && A.removeUnusedMedia([selected]) > 0) setSelected(null)
          }}
        >
          <Trash2 size={15} />
        </button>
        {missing > 0 && bridge && (
          <button className="btn small mm-chip" title="Files that are not where the project remembers them" onClick={() => A.openDialog({ kind: 'missingMedia' })}>
            <AlertTriangle size={12} /> {missing} missing
          </button>
        )}
        <span className="panel-toolbar-info">
          {media.length} item{media.length === 1 ? '' : 's'}
        </span>
      </div>
      {media.length === 0 ? (
        <div className="empty-hint">
          <p>Drop video, audio or image files here</p>
          <p>
            or use <b>File › Import Media</b> ({shortcutLabel('importMedia')})
          </p>
        </div>
      ) : (
        <div className="media-grid">
          {media.map((m) => (
            <MediaTile key={m.id} media={m} selected={selected === m.id} onSelect={() => setSelected(m.id)} />
          ))}
        </div>
      )}
    </div>
  )
}
