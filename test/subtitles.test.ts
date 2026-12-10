import { describe, expect, test } from 'vitest'
import * as A from '@/core/actions'
import { captionCues, formatSrt, formatVtt, importedTrackName, isSubtitleFile, parseSubtitles } from '@/core/srt'
import type { TimelineEvent } from '@/core/types'
import { clip, load, project, s, sec, state, track } from './helpers'

const caption = (id: string, start: number, length: number, text: string, extra: Partial<NonNullable<TimelineEvent['text']>> = {}): TimelineEvent =>
  clip(id, 'c', start, length, { mediaId: '', text: { ...({} as NonNullable<TimelineEvent['text']>), text, words: null, ...extra } })

describe('subtitle files', () => {
  test('SubRip with markup, a byte order mark and no indexes', () => {
    const srt = '﻿1\r\n00:00:01,000 --> 00:00:02,500\r\n<i>Hello</i> {\\an8}there\r\n\r\n00:00:03,000 --> 00:00:04,000\r\nTwo\r\nlines\r\n'
    expect(parseSubtitles(srt)).toEqual([
      { start: 1, end: 2.5, text: 'Hello there' },
      { start: 3, end: 4, text: 'Two\nlines' }
    ])
  })

  test('WebVTT: header, notes, cue ids and settings, short times, voices and entities', () => {
    const vtt = [
      'WEBVTT - made somewhere',
      '',
      'NOTE this is not a cue --> really',
      '',
      'intro',
      '00:01.000 --> 00:02.000 align:start position:10%',
      '<v Anna>Fish &amp; chips</v>',
      '',
      '01:00:00.500 --> 01:00:01.000',
      '<c.loud>Late</c> <00:00:00.700>word &lt;3',
      ''
    ].join('\n')
    expect(parseSubtitles(vtt)).toEqual([
      { start: 1, end: 2, text: 'Fish & chips' },
      { start: 3600.5, end: 3601, text: 'Late word <3' }
    ])
  })

  test('cues without text or with the end before the start are left out', () => {
    expect(parseSubtitles('1\n00:00:05,000 --> 00:00:04,000\nBackwards\n\n2\n00:00:06,000 --> 00:00:07,000\n\n')).toEqual([])
  })

  test('WebVTT is written with its header, dots and escaped markup', () => {
    const text = formatVtt([{ start: 61.25, end: 62, text: 'Tom & Jerry <3\n--> next' }])
    expect(text).toBe('WEBVTT\n\n00:01:01.250 --> 00:01:02.000\nTom &amp; Jerry &lt;3\n-&gt; next\n')
    expect(parseSubtitles(text)).toEqual([{ start: 61.25, end: 62, text: 'Tom & Jerry <3\n-> next' }])
  })

  test('an empty line inside a caption would end the cue: it is dropped', () => {
    expect(formatSrt([{ start: 0, end: 1, text: 'One\n\nTwo' }])).toBe('1\n00:00:00,000 --> 00:00:01,000\nOne\nTwo\n')
  })

  test('file names', () => {
    expect(isSubtitleFile('a.SRT')).toBe(true)
    expect(isSubtitleFile('a.ass')).toBe(false)
    expect(importedTrackName('My video.en.srt')).toBe('Captions (EN)')
    expect(importedTrackName('clip.pt-BR.vtt')).toBe('Captions (PT)')
    expect(importedTrackName('final cut.srt')).toBe('Captions')
  })
})

describe('captions to cues', () => {
  const events = [
    caption('b', 5, 2, 'The *best* part\nof  it'),
    caption('a', 1, 2, 'First'),
    caption('bar', 0, 10, 'progress', { progressBar: true } as Partial<NonNullable<TimelineEvent['text']>>),
    caption('empty', 8, 1, '  ')
  ]

  test('timeline seconds in time order, without emphasis marks or progress bars', () => {
    expect(captionCues(events)).toEqual([
      { start: 1, end: 3, text: 'First' },
      { start: 5, end: 7, text: 'The best part\nof it' }
    ])
  })

  test('the time selection only, timed from its start', () => {
    expect(captionCues(events, { start: s(2), end: s(6) })).toEqual([
      { start: 0, end: 1, text: 'First' },
      { start: 3, end: 4, text: 'The best part\nof it' }
    ])
  })
})

describe('importing subtitles', () => {
  test('keeps the times exactly on a track of its own, as one undo step', () => {
    load(project([track('v')], [clip('v1', 'v', 0, 20)]))
    const cues = parseSubtitles('00:00:01,000 --> 00:00:02,000\nOne\n\n00:00:02,200 --> 00:00:03,000\nTwo\n')
    expect(A.addCaptionEvents(cues.map((c) => ({ ...c, words: [] })), 0, 'subtitle', { exact: true, trackName: 'Captions (EN)' })).toBe(2)
    const { tracks, events } = state().project
    const captions = events.filter((e) => e.text)
    expect(tracks[0].name).toBe('Captions (EN)')
    // Not bridged over the 0.2 s pause, as generated captions would be.
    expect(captions.map((e) => [sec(e.start), sec(e.start + e.length), e.text?.text])).toEqual([
      [1, 2, 'One'],
      [2.2, 3, 'Two']
    ])
    A.undo()
    expect(state().project.events.filter((e) => e.text)).toEqual([])
  })
})
