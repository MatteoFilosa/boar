import { beforeEach, describe, expect, test } from 'vitest'
import * as A from '@/core/actions'
import { audioGain } from '@/core/timeline'
import { ENVELOPE_MAX_GAIN, clampEnvelopeGain, envelopeFraction, envelopeFromFraction } from '@/core/volume'
import { clip, ev, load, project, s, sec, state, track } from './helpers'

// A video clip with its sound grouped (from 2 s of the file), a sound effect, a title.
beforeEach(() => {
  load(
    project(
      [track('v'), track('a', 'audio'), track('b', 'audio')],
      [
        clip('v1', 'v', 0, 10, { groupId: 'g', offsetSeconds: 2 }),
        clip('a1', 'a', 0, 10, { kind: 'audio', groupId: 'g', offsetSeconds: 2 }),
        clip('a2', 'b', 4, 4, { kind: 'audio', rate: 2 }),
        clip('t1', 'v', 12, 2, { mediaId: '', text: { text: 'Title' } as never })
      ]
    )
  )
})

describe('volume envelope height', () => {
  test('+6 dB at the top, 0 dB about 30 % down, silence at the bottom', () => {
    expect(envelopeFraction(ENVELOPE_MAX_GAIN)).toBe(0)
    expect(envelopeFraction(1)).toBeCloseTo(0.293, 3)
    expect(envelopeFraction(0)).toBe(1)
    for (const g of [0, 0.1, 0.5, 1, 1.7, 2]) expect(envelopeFromFraction(envelopeFraction(g))).toBeCloseTo(g, 9)
  })

  test('levels stay between silence and +6 dB and snap to 0 dB right next to it', () => {
    expect(clampEnvelopeGain(5)).toBe(2)
    expect(clampEnvelopeGain(-1)).toBe(0)
    expect(clampEnvelopeGain(1.004)).toBe(1)
    expect(clampEnvelopeGain(0.9)).toBe(0.9)
  })
})

describe('volume envelope', () => {
  test('V on a clip gives its sound a flat envelope, and again removes it', () => {
    expect(A.toggleVolumeEnvelope(['v1'])).toBe(true)
    expect(ev('a1').envelope).toEqual([{ time: s(2), gain: 1 }])
    expect(ev('v1').envelope).toEqual([])
    expect(A.toggleVolumeEnvelope(['a1'])).toBe(false)
    expect(ev('a1').envelope).toEqual([])
    // Nothing to do for a title.
    expect(A.toggleVolumeEnvelope(['t1'])).toBe(null)
  })

  test('a point added on the line keeps the level there; points can be set, reset and removed', () => {
    A.setVolumeEnvelope(['a1'], [
      { time: s(0), gain: 1 },
      { time: s(10), gain: 0 }
    ])
    // Source 7 s = timeline 5 s: halfway down.
    expect(A.addEnvelopePoint('a1', s(7))).toBe(1)
    expect(ev('a1').envelope[1].gain).toBeCloseTo(0.5)
    A.setEnvelopePointGain('a1', 1, 1.5)
    expect(ev('a1').envelope.map((p) => p.gain)).toEqual([1, 1.5, 0])
    A.removeEnvelopePoint('a1', 0)
    expect(ev('a1').envelope.map((p) => sec(p.time))).toEqual([7, 12])
    A.resetEnvelope('a1')
    expect(ev('a1').envelope).toEqual([{ time: s(2), gain: 1 }])
  })

  test('points at timeline times land in each event\'s own source time, in one undo step', () => {
    const past = state().past.length
    expect(
      A.setVolumeEnvelope(['v1', 'a2'], [
        { time: s(6), gain: 0.25 },
        { time: s(5), gain: 1 },
        { time: s(5), gain: 3 }
      ])
    ).toBe(2)
    expect(state().past).toHaveLength(past + 1)
    // a1 plays from 2 s of its file: timeline 5 s = source 7 s. Sorted; the later point at 5 s wins, held to +6 dB.
    expect(ev('a1').envelope.map((p) => [sec(p.time), p.gain])).toEqual([
      [7, 2],
      [8, 0.25]
    ])
    // a2 starts at 4 s at double speed: timeline 5 s = source 2 s.
    expect(ev('a2').envelope.map((p) => sec(p.time))).toEqual([2, 4])
    A.undo()
    expect(ev('a1').envelope).toEqual([])
  })

  test('the sound follows the envelope', () => {
    A.setVolumeEnvelope(['a1'], [
      { time: s(2), gain: 1 },
      { time: s(4), gain: 0 }
    ])
    const a1 = ev('a1')
    expect(audioGain(a1, s(1), [a1], false)).toBe(1)
    expect(audioGain(a1, s(3), [a1], false)).toBeCloseTo(0.5)
    expect(audioGain(a1, s(6), [a1], false)).toBe(0)
  })

  test('an empty list removes the envelope', () => {
    A.toggleVolumeEnvelope(['a1'])
    expect(A.setVolumeEnvelope(['a1'], [])).toBe(1)
    expect(ev('a1').envelope).toEqual([])
    expect(A.setVolumeEnvelope(['t1'], [{ time: 0, gain: 1 }])).toBe(0)
  })
})
