// Subtitle files: SubRip (.srt) and WebVTT (.vtt), read and written. Both are
// lists of cues, a time range and one or more lines of text; WebVTT has a
// header, optional hours and its own markup, which is dropped on import.

import { FLICKS_PER_SECOND, type Flicks } from './time'
import type { TimelineEvent } from './types'

export interface Caption {
  /** Seconds. */
  start: number
  end: number
  text: string
}

export type SubtitleFormat = 'srt' | 'vtt'

/** h:mm:ss,ttt (SubRip) or [h:]mm:ss.ttt (WebVTT). */
const TIME = /(?:(\d+):)?(\d{1,2}):(\d{2})[,.](\d{1,3})/

function seconds(value: string): number {
  const m = TIME.exec(value)
  if (!m) return NaN
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4].padEnd(3, '0')) / 1000
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', nbsp: ' ', quot: '"', apos: "'", lrm: '', rlm: '' }

/** Cue text without markup: <i>, <b>, <font>, WebVTT voice and timestamp tags, {\an8}-style tags; entities decoded. */
function plainCueText(lines: string[]): string {
  return lines
    .map((l) =>
      l
        .replace(/<[^>]*>/g, '')
        .replace(/\{\\[^}]*\}/g, '')
        .replace(/&(#\d+|#x[0-9a-f]+|[a-z]+);/gi, (all, name: string) => {
          if (name[0] === '#') {
            const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
            return Number.isFinite(code) ? String.fromCodePoint(code) : all
          }
          return ENTITIES[name.toLowerCase()] ?? all
        })
        .replace(/[ \t]+/g, ' ')
        .trim()
    )
    .filter(Boolean)
    .join('\n')
}

/**
 * Parses SubRip or WebVTT text (told apart by the WEBVTT header). Tolerates
 * missing indexes, Windows line endings, a byte order mark, cue settings and
 * markup; cues without text or with an end before the start are left out.
 */
export function parseSubtitles(source: string): Caption[] {
  const out: Caption[] = []
  const text = source.replace(/^﻿/, '').replace(/\r\n?/g, '\n')
  const vtt = /^WEBVTT(?:[ \t].*)?(?:\n|$)/.test(text)
  for (const block of text.split(/\n[ \t]*\n/)) {
    const lines = block.split('\n').filter((l) => l.trim() !== '')
    const timeLine = lines.findIndex((l) => l.includes('-->'))
    if (timeLine < 0) continue
    // WebVTT notes, styles and regions are not cues.
    if (vtt && /^(NOTE|STYLE|REGION)\b/.test(lines[0])) continue
    const [from, rest = ''] = lines[timeLine].split('-->')
    const start = seconds(from)
    const end = seconds(rest)
    const body = plainCueText(lines.slice(timeLine + 1))
    if (Number.isFinite(start) && Number.isFinite(end) && end > start && body) out.push({ start, end, text: body })
  }
  return out.sort((a, b) => a.start - b.start)
}

/** Parses SubRip text (WebVTT too). */
export const parseSrt = parseSubtitles

const pad = (n: number, width = 2): string => String(n).padStart(width, '0')

function stamp(s: number, separator: ',' | '.'): string {
  const ms = Math.max(0, Math.round(s * 1000))
  return `${pad(Math.floor(ms / 3_600_000))}:${pad(Math.floor(ms / 60_000) % 60)}:${pad(Math.floor(ms / 1000) % 60)}${separator}${pad(ms % 1000, 3)}`
}

/** A cue's text cannot hold an empty line (it would end the cue) nor the arrow. */
const cueLines = (text: string): string =>
  text
    .split('\n')
    .map((l) => l.replace(/-->/g, '->').trim())
    .filter(Boolean)
    .join('\n')

export function formatSrt(captions: Caption[]): string {
  return captions.map((c, i) => `${i + 1}\n${stamp(c.start, ',')} --> ${stamp(c.end, ',')}\n${cueLines(c.text)}\n`).join('\n')
}

const escapeVtt = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

export function formatVtt(captions: Caption[]): string {
  const cues = captions.map((c) => `${stamp(c.start, '.')} --> ${stamp(c.end, '.')}\n${escapeVtt(cueLines(c.text))}\n`)
  return ['WEBVTT\n', ...cues].join('\n')
}

export const formatSubtitles = (captions: Caption[], format: SubtitleFormat): string =>
  format === 'vtt' ? formatVtt(captions) : formatSrt(captions)

/**
 * The cues of caption events (text events; progress bars left out) in time
 * order: timeline seconds, the text without emphasis marks (*word*). With a
 * `range` only what plays inside it, timed from its start (like a render of
 * the time selection).
 */
export function captionCues(events: readonly TimelineEvent[], range?: { start: Flicks; end: Flicks } | null): Caption[] {
  const from = range?.start ?? 0
  const cues: Caption[] = []
  for (const e of events.toSorted((a, b) => a.start - b.start)) {
    if (!e.text || e.text.progressBar) continue
    const start = range ? Math.max(e.start, range.start) : e.start
    const end = range ? Math.min(e.start + e.length, range.end) : e.start + e.length
    if (end <= start) continue
    const text = e.text.text
      .replace(/\*/g, '')
      .split('\n')
      .map((l) => l.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .join('\n')
    if (text) cues.push({ start: (start - from) / FLICKS_PER_SECOND, end: (end - from) / FLICKS_PER_SECOND, text })
  }
  return cues
}

/** A subtitle file by its name. */
export const isSubtitleFile = (name: string): boolean => /\.(srt|vtt)$/i.test(name)

/** "video.en.srt" (or "video.pt-BR.vtt") goes on "Captions (EN)", other files on "Captions". */
export function importedTrackName(fileName: string): string {
  const language = /\.([a-z]{2,3})(?:-[a-z0-9]+)?\.(?:srt|vtt)$/i.exec(fileName)
  return language ? `Captions (${language[1].toUpperCase()})` : 'Captions'
}
