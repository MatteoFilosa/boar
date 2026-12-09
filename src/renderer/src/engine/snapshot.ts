import { setStatus } from '../core/actions'
import { projectName } from '../core/session'
import { useEditor } from '../core/store'
import { type Flicks, formatTimecode } from '../core/time'
import { describeError, logLine } from '../log'
import { bridge } from '../platform'
import { renderStill } from './export'
import { type FileType, chooseDestination } from './targets'

// Save / Copy Snapshot: the frame at the cursor as a picture, composed like a
// render (full project size, original media rather than proxies, every
// effect, caption and Pan/Crop), saved where the user picks or put on the
// system clipboard.

export const PNG_FILE: FileType = { description: 'PNG image', mimeType: 'image/png', extension: 'png' }

/** "My video 00-01-23-12.png": the project name and the time of the frame. */
export function snapshotName(projectPath: string | null, t: Flicks): string {
  const rate = useEditor.getState().project.settings.frameRate
  return `${projectName(projectPath)} ${formatTimecode(t, rate).replace(/[:;.,]/g, '-')}.${PNG_FILE.extension}`
}

let saving = false

/** The frame at `t` of the project as it is now, as a PNG at the project size. */
function renderSnapshot(t: Flicks): Promise<Blob> {
  const { project, options } = useEditor.getState()
  return renderStill(project, t, project.settings.width, options.autoCrossfade, 'image/png')
}

/** Puts the frame at `time` (default: the cursor) on the system clipboard as a PNG. */
export async function copySnapshot(time?: Flicks): Promise<void> {
  const { project, cursor } = useEditor.getState()
  setStatus('Copying snapshot…')
  try {
    const blob = await renderSnapshot(time ?? cursor)
    if (bridge) await bridge.copyImage(new Uint8Array(await blob.arrayBuffer()))
    else await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])
  } catch (err) {
    logLine('error', `Copy snapshot failed: ${describeError(err)}`)
    setStatus(`Copy snapshot failed: ${describeError(err)}`)
    throw err
  }
  setStatus(`Snapshot copied to the clipboard (${project.settings.width}x${project.settings.height})`)
}

/**
 * Asks where to save, then writes the frame at `time` (default: the cursor)
 * as a PNG. Returns where it went, or null when the user cancelled.
 */
export async function saveSnapshot(time?: Flicks): Promise<string | null> {
  if (saving) return null
  // The frame as it is now: the edit can go on while the dialog is open.
  const { project, cursor, projectPath } = useEditor.getState()
  const t = time ?? cursor
  saving = true
  try {
    const blob = renderSnapshot(t)
    // Nothing unhandled when the user cancels the dialog while it renders.
    blob.catch(() => undefined)
    const destination = await chooseDestination(snapshotName(projectPath, t), PNG_FILE)
    if (!destination) return null
    setStatus('Saving snapshot…')
    try {
      const png = await blob
      await destination.writeAll(new Uint8Array(await png.arrayBuffer()))
      await destination.finish()
    } catch (err) {
      await destination.discard().catch(() => undefined)
      logLine('error', `Snapshot failed: ${describeError(err)}`)
      setStatus(`Snapshot failed: ${describeError(err)}`)
      throw err
    }
    setStatus(`Snapshot saved (${project.settings.width}x${project.settings.height}): ${destination.label}`)
    return destination.label
  } finally {
    saving = false
  }
}
