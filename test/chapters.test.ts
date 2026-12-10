import { describe, expect, test } from 'vitest'
import * as A from '@/core/actions'
import { chapterStamp, youtubeChapters } from '@/core/chapters'
import type { Marker } from '@/core/types'
import { load, project, s, state, track } from './helpers'

const marker = (time: number, label: string, id = `m${time}`): Marker => ({ id, time: s(time), label })

describe('YouTube chapters', () => {
  test('one line per marker, the first at 0:00', () => {
    const list = youtubeChapters([marker(0, 'Intro'), marker(65.7, 'The setup'), marker(130, 'Results')], s(200))
    expect(list.text).toBe('0:00 Intro\n1:05 The setup\n2:10 Results')
    expect(list.problems).toEqual([])
  })

  test('a list that starts later gets an Intro at 0:00; unnamed markers become Chapter N', () => {
    const list = youtubeChapters([marker(30, '2'), marker(90, 'Ending')], s(150))
    expect(list.text).toBe('0:00 Intro\n0:30 Chapter 2\n1:30 Ending')
    expect(list.problems).toEqual(['1 marker has no name (double-click a marker to name it)'])
  })

  test('says what keeps YouTube from showing them', () => {
    const list = youtubeChapters([marker(0, 'Intro'), marker(5, 'Too soon')], s(60))
    expect(list.problems).toEqual([
      'YouTube needs at least 3 chapters: add 1 more marker',
      '"Intro" at 0:00 lasts 5 s: YouTube wants 10 s or more'
    ])
  })

  test('leaves out markers at or after the end, and joins markers in the same second', () => {
    const list = youtubeChapters([marker(0, '1'), marker(0.4, 'Hello'), marker(20, 'Middle'), marker(40, 'Late'), marker(70, 'After')], s(60))
    expect(list.chapters).toEqual([
      { time: 0, title: 'Hello' },
      { time: 20, title: 'Middle' },
      { time: 40, title: 'Late' }
    ])
  })

  test('videos of an hour or more use hours everywhere', () => {
    expect(chapterStamp(65, true)).toBe('0:01:05')
    expect(chapterStamp(3725, true)).toBe('1:02:05')
    expect(chapterStamp(3725, false)).toBe('62:05')
    expect(youtubeChapters([marker(0, 'A'), marker(1800, 'B'), marker(3700, 'C')], s(4000)).text).toBe('0:00:00 A\n0:30:00 B\n1:01:40 C')
  })

  test('naming a marker is one undo step; an empty name numbers it again', () => {
    load(project([track('v')], [], [marker(1, '1', 'a'), marker(5, '2', 'b')]))
    A.renameMarker('b', '  Main   part ')
    expect(state().project.markers[1].label).toBe('Main part')
    A.undo()
    expect(state().project.markers[1].label).toBe('2')
    A.renameMarker('b', 'X')
    A.renameMarker('b', '')
    expect(state().project.markers[1].label).toBe('2')
  })
})
