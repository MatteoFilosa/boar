import { useState } from 'react'
import { X } from 'lucide-react'
import * as A from '../core/actions'
import { ipcMessage } from '../core/session'
import { type VideoDriver, bridge } from '../platform'
import { BoarProgress } from './BoarProgress'

type Phase = 'ask' | 'installing' | 'installed'

/** An H.265 file came in without its picture: offers the driver that lets an NVIDIA card decode it (Linux). */
export function VideoDriverDialog({ name, driver }: { name: string; driver: VideoDriver }): React.JSX.Element {
  const [phase, setPhase] = useState<Phase>(driver.state === 'restart' ? 'installed' : 'ask')
  const [failure, setFailure] = useState('')

  const install = async (): Promise<void> => {
    if (!bridge) return
    setPhase('installing')
    setFailure('')
    try {
      setPhase((await bridge.installVideoDriver()) ? 'installed' : 'ask')
    } catch (err) {
      setFailure(ipcMessage(err))
      setPhase('ask')
    }
  }

  return (
    <div className="modal-backdrop">
      <div className="modal" style={{ width: 480 }} role="dialog" aria-label="H.265 video">
        <div className="modal-title">
          <span>H.265 video</span>
          <button className="tool-btn" title="Close (Esc)" onClick={A.closeDialog}>
            <X size={14} />
          </button>
        </div>
        <div className="modal-body">
          <p>
            <b>{name}</b> has no picture here: it is H.265, which on Linux only the graphics card can decode.
          </p>
          {phase === 'ask' && (
            <>
              <p>
                {driver.command
                  ? 'Your NVIDIA card can, with a small driver from the packages of your system. Boar can install it now: your system asks for your password.'
                  : 'Your NVIDIA card can, with a small driver: install libva-nvidia-driver (on some systems nvidia-vaapi-driver) from the packages of your system, then open Boar again.'}
              </p>
              {driver.command && (
                <p className="dim">
                  Or in a terminal: <code>{driver.command}</code>
                </p>
              )}
            </>
          )}
          {phase === 'installing' && <BoarProgress value={null}>Installing the driver…</BoarProgress>}
          {phase === 'installed' && (
            <p>The driver is installed and works from the next start of Boar. Unsaved changes are asked about first.</p>
          )}
          {failure && <div className="render-result error">{failure}</div>}
          <div className="modal-actions">
            {phase === 'ask' && driver.command && (
              <button className="btn primary" onClick={() => void install()}>
                {failure ? 'Try Again' : 'Install Driver'}
              </button>
            )}
            {phase === 'installed' && (
              <button className="btn primary" onClick={() => void bridge?.restart()}>
                Restart Now
              </button>
            )}
            {phase !== 'installing' && (
              <button className="btn" onClick={A.closeDialog}>
                {phase === 'ask' && !driver.command ? 'OK' : 'Later'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
