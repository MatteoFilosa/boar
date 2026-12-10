import { useEffect, useRef } from 'react'
import { Circle, Square } from 'lucide-react'
import * as A from '../core/actions'
import { useEditor } from '../core/store'
import { formatTimecode } from '../core/time'
import { gainToDb } from '../core/volume'
import { micLevel, openMic, startTake, stopTake, useTake } from '../engine/record'
import { FloatingWindow } from './FloatingWindow'

/** The microphone level as a bar: -60 dB to 0 dB, red near clipping. */
function LevelMeter(): React.JSX.Element {
  const bar = useRef<HTMLDivElement>(null)
  const label = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    let raf = 0
    let shown = 0
    let held = 0
    let heldAt = 0
    const draw = (now: number): void => {
      raf = requestAnimationFrame(draw)
      const peak = micLevel()
      // Falls back slowly so speech reads as a level, not a flicker.
      shown = Math.max(peak, shown * 0.9)
      if (peak >= held || now - heldAt > 1500) {
        held = peak
        heldAt = now
      }
      const db = gainToDb(shown)
      const fraction = Math.max(0, Math.min(1, (db + 60) / 60))
      if (bar.current) {
        bar.current.style.width = `${fraction * 100}%`
        bar.current.classList.toggle('hot', held > 0.89)
      }
      if (label.current) label.current.textContent = held > 0.0001 ? `${Math.max(-60, gainToDb(held)).toFixed(0)} dB` : '-∞ dB'
    }
    raf = requestAnimationFrame(draw)
    return () => cancelAnimationFrame(raf)
  }, [])
  return (
    <div className="rec-meter" title="Speak at a normal voice: the bar should reach the yellow part without turning red">
      <div className="rec-meter-track">
        <div ref={bar} className="rec-meter-bar" />
      </div>
      <span ref={label} className="te-val" />
    </div>
  )
}

/**
 * Record Voice-over: plays the timeline from the cursor and records the
 * microphone onto a "Voice-over" track, lined up with what was heard.
 */
export function RecordWindow(): React.JSX.Element {
  const { phase, devices, seconds, error } = useTake()
  const device = useEditor((s) => s.options.recordDevice)
  const countIn = useEditor((s) => s.options.recordCountIn)
  const muted = useEditor((s) => s.options.recordMuted)
  const cursor = useEditor((s) => s.cursor)
  const rate = useEditor((s) => s.project.settings.frameRate)

  // Opens the microphone for the meter; closing the window lets it go (engine/record.ts).
  useEffect(() => {
    void openMic()
  }, [device])

  const busy = phase === 'recording' || phase === 'countdown' || phase === 'saving'
  const known = devices.some((d) => d.id === device)
  return (
    <FloatingWindow id="record" className="record-window" title="Record Voice-over">
      <div className="modal-body">
        <p className="dim">
          The timeline plays from the cursor while you speak; the take goes on a "Voice-over" track where you heard it. Use headphones, or mute
          the timeline, so the microphone does not record the speakers.
        </p>
        <div className="form">
          <label>Microphone</label>
          <select className="select" value={known ? device : ''} disabled={busy} onChange={(e) => A.setOption('recordDevice', e.target.value)}>
            {!devices.some((d) => d.id === '') && <option value="">System default</option>}
            {devices.map((d) => (
              <option key={d.id || 'default'} value={d.id}>
                {d.id === '' ? `System default${d.label && !/^default$/i.test(d.label) ? ` (${d.label.replace(/^Default - /i, '')})` : ''}` : d.label}
              </option>
            ))}
          </select>
          <label>Level</label>
          <LevelMeter />
          <label>Options</label>
          <div className="te-control rec-options">
            <label className="te-check">
              <input type="checkbox" checked={countIn} disabled={busy} onChange={(e) => A.setOption('recordCountIn', e.target.checked)} />
              Count in (3 s)
            </label>
            <label className="te-check" title="For a microphone near the speakers: you hear nothing while recording">
              <input type="checkbox" checked={muted} disabled={busy} onChange={(e) => A.setOption('recordMuted', e.target.checked)} />
              Mute the timeline while recording
            </label>
          </div>
        </div>
        {error && <div className="render-result error">{error}</div>}
        <div className="rec-transport">
          {phase === 'recording' || phase === 'countdown' ? (
            <button className="btn rec-button recording" onClick={() => void stopTake()} title="End the take (Space)">
              <Square size={13} fill="currentColor" /> Stop
            </button>
          ) : (
            <button
              className="btn rec-button"
              disabled={phase === 'opening' || phase === 'saving'}
              onClick={() => void startTake()}
              title="Play from the cursor and record"
            >
              <Circle size={13} fill="currentColor" /> Record
            </button>
          )}
          <span className="rec-time">
            {phase === 'countdown'
              ? `Starting in ${seconds}…`
              : phase === 'recording'
                ? `● ${Math.floor(seconds / 60)}:${(seconds % 60).toFixed(1).padStart(4, '0')}`
                : phase === 'saving'
                  ? 'Adding the take…'
                  : phase === 'opening'
                    ? 'Opening the microphone…'
                    : `From ${formatTimecode(cursor, rate)}`}
          </span>
        </div>
      </div>
    </FloatingWindow>
  )
}
