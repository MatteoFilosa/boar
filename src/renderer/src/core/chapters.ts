// YouTube chapters from the timeline markers: the list of times and titles
// that goes in a video's description. YouTube shows chapters only when the
// list starts at 0:00, has at least three entries and each lasts 10 seconds
// or more; the problems say what is missing.

import { FLICKS_PER_SECOND, type Flicks } from './time'
import type { Marker } from './types'

export const MIN_CHAPTERS = 3
export const MIN_CHAPTER_SECONDS = 10

export interface Chapter {
  /** Whole seconds, as the description shows them. */
  time: number
  title: string
}

export interface ChapterList {
  /** "0:00 Intro" lines, ready to paste. */
  text: string
  chapters: Chapter[]
  /** What would keep YouTube from showing them, in plain words (empty when fine). */
  problems: string[]
}

const two = (n: number): string => String(n).padStart(2, '0')

/** "1:05" or, for videos an hour or longer, "0:01:05". */
export function chapterStamp(seconds: number, hours: boolean): string {
  const s = Math.max(0, Math.floor(seconds))
  return hours ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`
}

/** New markers are numbered ("1", "2"...): those have no title yet. */
export const isUnnamedMarker = (label: string): boolean => /^\s*\d*\s*$/.test(label)

/**
 * The chapters of a video `end` long from its markers. A list that does not
 * start at 0:00 gets an "Intro" there; markers without a name become
 * "Chapter N"; markers at or after the end are left out.
 */
export function youtubeChapters(markers: readonly Marker[], end: Flicks): ChapterList {
  const endSeconds = end / FLICKS_PER_SECOND
  const chapters: Chapter[] = []
  let unnamed = 0
  for (const m of markers.toSorted((a, b) => a.time - b.time)) {
    if (m.time >= end) continue
    const time = Math.floor(m.time / FLICKS_PER_SECOND)
    const title = isUnnamedMarker(m.label) ? '' : m.label.replace(/\s+/g, ' ').trim()
    if (!title) unnamed++
    const last = chapters[chapters.length - 1]
    // Two markers in the same second make one chapter: the named one gives the title.
    if (last && last.time === time) {
      last.title ||= title
      continue
    }
    chapters.push({ time, title })
  }
  if (end > 0 && (chapters.length === 0 || chapters[0].time > 0)) chapters.unshift({ time: 0, title: 'Intro' })
  chapters.forEach((c, i) => {
    if (!c.title) c.title = i === 0 ? 'Intro' : `Chapter ${i + 1}`
  })

  const hours = endSeconds >= 3600
  const problems: string[] = []
  if (end <= 0) problems.push('The timeline is empty')
  else if (chapters.length < MIN_CHAPTERS) {
    const missing = MIN_CHAPTERS - chapters.length
    problems.push(`YouTube needs at least ${MIN_CHAPTERS} chapters: add ${missing} more marker${missing === 1 ? '' : 's'}`)
  }
  chapters.forEach((c, i) => {
    const length = (chapters[i + 1]?.time ?? endSeconds) - c.time
    if (length < MIN_CHAPTER_SECONDS) {
      problems.push(`"${c.title}" at ${chapterStamp(c.time, hours)} lasts ${Math.max(0, Math.floor(length))} s: YouTube wants ${MIN_CHAPTER_SECONDS} s or more`)
    }
  })
  if (unnamed > 0) {
    problems.push(`${unnamed} marker${unnamed === 1 ? ' has' : 's have'} no name (double-click a marker to name it)`)
  }
  return { text: chapters.map((c) => `${chapterStamp(c.time, hours)} ${c.title}`).join('\n'), chapters, problems }
}
