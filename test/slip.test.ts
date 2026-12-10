import { beforeEach, describe, expect, test } from 'vitest'
import * as A from '@/core/actions'
import type { TimelineEvent } from '@/core/types'
import { clip, ev, load, media, project, s, sec, state, track } from './helpers'

describe('slip', () => {
  beforeEach(() => {
    // A 60 s file: the clip plays 10-14 s of it at 2-6 s on the timeline, grouped with its sound.
    load(
      project(
        [track('v'), track('a', 'audio')],
        [
          clip('v1', 'v', 2, 4, { offsetSeconds: 10, groupId: 'g' }),
          clip('a1', 'a', 2, 4, { offsetSeconds: 10, groupId: 'g', kind: 'audio' }),
          clip('pic', 'v', 8, 3, { mediaId: 'img' })
        ]
      ),
      { media: [media('m'), media('img', { kind: 'image', hasAudio: false, duration: 0 })] }
    )
  })

  test('moves the source under the clip and its sound, as one undo step', () => {
    expect(sec(A.slipEvents(['v1'], s(5)))).toBe(5)
    for (const id of ['v1', 'a1']) {
      expect(sec(ev(id).offset)).toBe(15)
      expect(sec(ev(id).start)).toBe(2)
      expect(sec(ev(id).length)).toBe(4)
    }
    A.undo()
    expect(sec(ev('v1').offset)).toBe(10)
    expect(sec(ev('a1').offset)).toBe(10)
  })

  test('stops at the start and the end of the file', () => {
    expect(sec(A.slipEvents(['a1'], s(-30)))).toBe(-10)
    expect(sec(ev('v1').offset)).toBe(0)
    // 60 s file, 4 s clip: the last possible in-point is 56 s.
    expect(sec(A.slipEvents(['v1'], s(100)))).toBe(56)
    expect(sec(ev('a1').offset)).toBe(56)
  })

  test('counts in source time on a clip played faster', () => {
    load(project([track('v')], [clip('v1', 'v', 0, 4, { offsetSeconds: 10, rate: 2 })]))
    // 4 s at 2x plays 8 s of the file: in-points from 0 to 52.
    expect(sec(A.slipRange(A.slipTargets(['v1'])).hi)).toBe(42)
    expect(sec(A.slipEvents(['v1'], s(50)))).toBe(42)
  })

  test('pictures, text and shapes have nothing to slip', () => {
    const past = state().past.length
    expect(A.slipTargets(['pic'])).toEqual([])
    expect(A.slipEvents(['pic'], s(1))).toBe(0)
    expect(state().past).toHaveLength(past)
  })

  test('captions linked to the words follow the slipped clip', () => {
    // Words at 11-12 s and 15-16 s of the file; the caption shows the first word at 3-4 s.
    const transcripts = {
      m: {
        words: [
          { text: 'one', start: 11, end: 12 },
          { text: 'two', start: 15, end: 16 }
        ],
        language: 'en',
        model: 'test'
      }
    }
    load(
      project(
        [track('c'), track('v')],
        [
          clip('v1', 'v', 2, 4, { offsetSeconds: 10 }),
          clip('cap', 'c', 3, 1, {
            mediaId: '',
            text: { ...({} as NonNullable<TimelineEvent['text']>), text: 'one', words: [{ text: 'one', start: 0, end: 1, src: ['m', 0] }] }
          })
        ]
      ),
      { transcripts }
    )
    // Slipping by -3 s puts word one (11 s) at 2 + (11 - 7) = 6 s: past the end of the clip, so it leaves.
    A.slipEvents(['v1'], s(-3))
    expect(state().project.events.some((e) => e.id === 'cap')).toBe(false)
  })
})
