import * as A from '../core/actions'
import { projectName } from '../core/session'
import { useEditor } from '../core/store'
import { type Flicks } from '../core/time'
import { type SubtitleFormat, captionCues, formatSubtitles, importedTrackName, parseSubtitles } from '../core/srt'
import { describeError, logLine } from '../log'
import { type FileType, chooseDestination } from './targets'
import { captionLanguage } from './translate'

// Caption files: a caption track saved as SubRip or WebVTT (for YouTube and
// other sites, which show them as switchable subtitles), and subtitle files
// turned into caption events.

export const SUBTITLE_FILES: Record<SubtitleFormat, FileType> = {
  srt: { description: 'SubRip subtitles', mimeType: 'application/x-subrip', extension: 'srt' },
  vtt: { description: 'WebVTT subtitles', mimeType: 'text/vtt', extension: 'vtt' }
}

export { isSubtitleFile } from '../core/srt'

/** The language of a caption track: "(EN)" in its name (Translate Captions), else what Whisper heard. */
export function trackLanguage(trackId: string): string | null {
  const track = useEditor.getState().project.tracks.find((t) => t.id === trackId)
  const named = /\(([A-Za-z]{2,3})\)\s*$/.exec(track?.name ?? '')
  return named ? named[1].toLowerCase() : captionLanguage(trackId)
}

/** "My video.en.srt": the project name, the language when known (players and sites read it), the extension. */
export function captionFileName(trackId: string, format: SubtitleFormat): string {
  const language = trackLanguage(trackId)
  return `${projectName(useEditor.getState().projectPath)}${language ? `.${language}` : ''}.${format}`
}

/** The cues of a caption track, the whole timeline or the time selection (timed from its start). */
export function trackCues(trackId: string, selectionOnly: boolean): ReturnType<typeof captionCues> {
  const range = selectionOnly ? useEditor.getState().timeSelection : null
  return captionCues(A.captionEvents(trackId), range)
}

/**
 * Asks where to save, then writes the captions of a track as a subtitle file.
 * Returns where it went and how many captions, or null when cancelled.
 */
export async function exportCaptions(trackId: string, format: SubtitleFormat, selectionOnly = false): Promise<{ path: string; count: number } | null> {
  const cues = trackCues(trackId, selectionOnly)
  if (cues.length === 0) throw new Error(selectionOnly ? 'No captions of that track play in the time selection' : 'That track has no captions')
  // SubRip with Windows line endings: every player reads those.
  const text = format === 'srt' ? formatSubtitles(cues, format).replace(/\n/g, '\r\n') : formatSubtitles(cues, format)
  const destination = await chooseDestination(captionFileName(trackId, format), SUBTITLE_FILES[format])
  if (!destination) return null
  try {
    await destination.writeAll(new TextEncoder().encode(text))
    await destination.finish()
  } catch (err) {
    await destination.discard().catch(() => undefined)
    logLine('error', `Export captions failed: ${describeError(err)}`)
    throw err
  }
  A.setStatus(`${cues.length} captions saved: ${destination.label}`)
  return { path: destination.label, count: cues.length }
}

/**
 * Subtitle text (SubRip or WebVTT) as caption events on a free caption track,
 * timed from `at` (default: the start of the timeline), keeping the file's
 * times exactly. One undo step. Returns how many captions were added.
 */
export function importCaptionText(text: string, fileName: string, options: { at?: Flicks; style?: string } = {}): number {
  const cues = parseSubtitles(text)
  if (cues.length === 0) throw new Error(`${fileName} has no captions Boar can read (SubRip .srt or WebVTT .vtt)`)
  const count = A.addCaptionEvents(
    cues.map((c) => ({ ...c, words: [] })),
    options.at ?? 0,
    options.style ?? 'subtitle',
    { exact: true, trackName: importedTrackName(fileName) }
  )
  A.setStatus(`Imported ${count} captions from ${fileName} (Subtitles style: change it in Edit Text, or copy another caption's look with Paste Event Attributes)`)
  return count
}

/** A subtitle file dropped or picked in Import Media. */
export async function importCaptionFile(file: File): Promise<number> {
  try {
    return importCaptionText(await file.text(), file.name)
  } catch (err) {
    A.setStatus(describeError(err))
    return 0
  }
}

let captionInput: HTMLInputElement | null = null

/** File › Import Captions: picks a .srt or .vtt file. */
export function openCaptionFileDialog(): void {
  if (!captionInput) {
    captionInput = document.createElement('input')
    captionInput.type = 'file'
    captionInput.accept = '.srt,.vtt'
    captionInput.style.display = 'none'
    document.body.appendChild(captionInput)
  }
  const input = captionInput
  input.value = ''
  input.onchange = () => {
    const file = input.files?.[0]
    if (file) void importCaptionFile(file)
  }
  input.click()
}
