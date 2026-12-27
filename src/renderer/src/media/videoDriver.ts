import { openDialog } from '../core/actions'
import { useEditor } from '../core/store'
import { bridge } from '../platform'

let offered = false

/**
 * The picture of a file was left out. When it is H.265 and an NVIDIA card could
 * decode it with a driver that is missing, offers to install it: once per run,
 * and never over another window.
 */
export async function offerVideoDriver(name: string, codec: string): Promise<void> {
  if (offered || codec !== 'hevc' || !bridge) return
  const driver = await bridge.videoDriver().catch(() => null)
  if (!driver || offered || useEditor.getState().dialog) return
  offered = true
  openDialog({ kind: 'videoDriver', name, driver })
}
