import { describe, expect, test } from 'vitest'
import { type CopyPlan, copyPlan, soundShift, squeezeTail } from '@/core/copyPlan'
import { DEFAULT_PANCROP } from '@/core/pancrop'
import type { MediaItem, Project, TimelineEvent, Track } from '@/core/types'
import { clip, media, project, s, track } from './helpers'

const files = [media('a', { duration: s(10) }), media('b', { duration: s(10) })]
const tracks = (video: Partial<Track> = {}, audio: Partial<Track> = {}): Track[] => [{ ...track('v'), ...video }, { ...track('au', 'audio'), ...audio }]

type Patch = Parameters<typeof clip>[4]

/** The picture of media `mediaId`, and its sound. */
const pic = (id: string, mediaId: string, start: number, length: number, patch: Patch = {}): TimelineEvent => clip(id, 'v', start, length, { mediaId, ...patch })
const snd = (id: string, mediaId: string, start: number, length: number, patch: Patch = {}): TimelineEvent =>
  clip(id, 'au', start, length, { mediaId, kind: 'audio', ...patch })
const both = (id: string, mediaId: string, start: number, length: number, offsetSeconds = 0): TimelineEvent[] => [
  pic(id, mediaId, start, length, { offsetSeconds }),
  snd(`${id}s`, mediaId, start, length, { offsetSeconds })
]

function plan(p: Project, opts: { from?: number; to?: number; media?: MediaItem[]; masterDb?: number } = {}): CopyPlan {
  const list = opts.media ?? files
  const end = opts.to ?? Math.max(0, ...p.events.map((e) => (e.start + e.length) / s(1)))
  return copyPlan(p, { start: s(opts.from ?? 0), end: s(end) }, (id) => list.find((m) => m.id === id), { masterDb: opts.masterDb ?? 0 })
}

const piece = (mediaId: string, start: number, end: number, offset = 0): object => ({ mediaId, start: s(start), end: s(end), offset: s(offset) })

const fx = (type: string, enabled = true): TimelineEvent['fx'] => [{ id: 'f', type, enabled, params: {} }]
const key = (patch: object): TimelineEvent['panCrop'] => [{ ...DEFAULT_PANCROP, time: 0, ease: 'smooth', ...patch }]

describe('what a render without re-encoding copies', () => {
  test('two whole files in a row, picture and sound', () => {
    const p = project(tracks(), [...both('1', 'a', 0, 10), ...both('2', 'b', 10, 10)])
    expect(plan(p)).toEqual({ pieces: [piece('a', 0, 10), piece('b', 10, 20)], problems: [], hasSound: true, soundProblem: null })
  })

  test('a clip split and not moved is one piece', () => {
    const p = project(tracks(), [...both('1', 'a', 0, 4), ...both('2', 'a', 4, 6, 4)])
    expect(plan(p)).toMatchObject({ pieces: [piece('a', 0, 10)], problems: [], soundProblem: null })
  })

  test('a clip with its middle cut out is two pieces', () => {
    const p = project(tracks(), [...both('1', 'a', 0, 3), ...both('2', 'a', 3, 4, 6)])
    expect(plan(p)).toMatchObject({ pieces: [piece('a', 0, 3), piece('a', 3, 7, 6)], problems: [], soundProblem: null })
  })

  test('part of the timeline', () => {
    const p = project(tracks(), [...both('1', 'a', 0, 10), ...both('2', 'b', 10, 10)])
    expect(plan(p, { from: 4, to: 13 })).toMatchObject({ pieces: [piece('a', 4, 10, 4), piece('b', 10, 13)], problems: [], soundProblem: null })
  })

  test('clips on two video tracks that do not overlap', () => {
    const p = project([track('v'), track('w')], [pic('1', 'a', 0, 5), clip('2', 'w', 5, 5, { mediaId: 'b' })])
    expect(plan(p)).toEqual({ pieces: [piece('a', 0, 5), piece('b', 5, 10)], problems: [], hasSound: false, soundProblem: null })
  })

  test('a neutral Pan/Crop keyframe and a switched off effect change nothing', () => {
    const p = project(tracks(), [pic('1', 'a', 0, 5, { panCrop: key({}), fx: fx('blur', false) })])
    expect(plan(p).problems).toEqual([])
  })

  test('muted tracks are left out, and solo leaves out the others', () => {
    const over = clip('t', 'w', 0, 5, { mediaId: 'b', fadeIn: s(1) })
    expect(plan(project([{ ...track('w'), muted: true }, track('v')], [over, pic('1', 'a', 0, 5)])).problems).toEqual([])
    expect(plan(project([track('w'), { ...track('v'), solo: true }], [over, pic('1', 'a', 0, 5)])).problems).toEqual([])
  })

  test('gaps and overlaps under half a frame do not count', () => {
    const p = project(tracks(), [...both('1', 'a', 0.01, 4.99), ...both('2', 'b', 5.01, 5), ...both('3', 'a', 10, 2)])
    expect(plan(p, { to: 12.01 })).toMatchObject({ problems: [], soundProblem: null })
    expect(plan(p, { to: 12.01 }).pieces).toHaveLength(3)
  })
})

describe('why the picture cannot be copied', () => {
  const at = 'a.mp4 at 00:00:00:00'

  test.each<[string, Patch, string]>([
    ['a title', { text: {} as TimelineEvent['text'] }, 'The title at 00:00:00:00 has to be drawn on the picture'],
    ['a shape', { shape: {} as TimelineEvent['shape'] }, 'The shape at 00:00:00:00 has to be drawn on the picture'],
    ['another speed', { rate: 2 }, `${at} has another speed`],
    ['lower opacity', { gain: 0.5 }, `${at} is not fully opaque`],
    ['a fade in', { fadeIn: s(1) }, `${at} has a fade`],
    ['a fade out', { fadeOut: s(1) }, `${at} has a fade`],
    ['a transition', { transition: {} as TimelineEvent['transition'] }, `${at} has a transition`],
    ['a transition out', { transitionOut: {} as TimelineEvent['transition'] }, `${at} has a transition`],
    ['Pan/Crop', { panCrop: key({ zoom: 1.2 }) }, `${at} has Pan/Crop`],
    ['a mask', { mask: {} as TimelineEvent['mask'] }, `${at} has a mask`],
    ['Video FX', { fx: fx('blur') }, `${at} has Video FX`]
  ])('%s', (_, patch, message) => {
    const result = plan(project(tracks(), [pic('1', 'a', 0, 5, patch)]))
    expect(result.problems).toEqual([message])
    expect(result.pieces).toEqual([])
  })

  test('a missing file, a picture, a see-through track', () => {
    const p = project(tracks(), [pic('1', 'a', 0, 5)])
    expect(plan(p, { media: [] }).problems).toEqual(['A file at 00:00:00:00 is missing'])
    expect(plan(p, { media: [media('a', { status: 'error' })] }).problems).toEqual(['a.mp4 at 00:00:00:00 is missing'])
    expect(plan(p, { media: [media('a', { kind: 'image' })] }).problems).toEqual(['a.mp4 at 00:00:00:00 is not a video'])
    expect(plan(project(tracks({ level: 0.5 }), p.events)).problems).toEqual(['a.mp4 at 00:00:00:00 is not fully opaque'])
  })

  test('nothing to copy', () => {
    expect(plan(project(tracks(), []), { to: 5 })).toEqual({ pieces: [], problems: ['There is no video to copy here'], hasSound: false, soundProblem: null })
  })

  test('another size, said once per file', () => {
    const p = project(tracks(), [pic('1', 'a', 0, 3), pic('2', 'a', 3, 3, { offsetSeconds: 5 })])
    expect(plan(p, { media: [media('a', { width: 1280, height: 720 })] }).problems).toEqual(['a.mp4 is 1280x720, the project is 1920x1080'])
  })

  test('a gap, at the start or in the middle', () => {
    expect(plan(project(tracks(), [pic('1', 'a', 2, 3)])).problems).toEqual(['There is a gap at 00:00:00:00'])
    expect(plan(project(tracks(), [pic('1', 'a', 0, 3), pic('2', 'b', 4, 3)])).problems).toEqual(['There is a gap at 00:00:03:00'])
  })

  test('an overlap, also inside a longer clip', () => {
    const p = project([track('v'), track('w')], [pic('1', 'a', 0, 10), clip('2', 'w', 2, 3, { mediaId: 'b' }), clip('3', 'w', 6, 2, { mediaId: 'b' })])
    expect(plan(p).problems).toEqual(['a.mp4 and b.mp4 overlap at 00:00:02:00', 'a.mp4 and b.mp4 overlap at 00:00:06:00'])
  })

  test('the picture ends before the sound', () => {
    const p = project(tracks(), [pic('1', 'a', 0, 5), snd('2', 'a', 0, 8)])
    expect(plan(p).problems).toEqual(['The picture ends at 00:00:05:00, before the sound'])
  })
})

describe('why the sound cannot be copied', () => {
  const problem = (sound: Patch, audio: Partial<Track> = {}, masterDb = 0): string | null => {
    const result = plan(project(tracks({}, audio), [pic('1', 'a', 0, 5), snd('2', 'a', 0, 5, sound)]), { masterDb })
    expect(result.problems).toEqual([])
    return result.soundProblem
  }

  test('volume, pan, speed, fades and effects', () => {
    expect(problem({}, {}, -3)).toBe('the master volume is changed')
    expect(problem({ rate: 2 })).toBe('a.mp4 has another speed')
    expect(problem({ gain: 0.5 })).toBe('a.mp4 has its volume changed')
    expect(problem({}, { volumeDb: -6 })).toBe('a.mp4 has its volume changed')
    expect(problem({ envelope: [{ time: 0, gain: 0.5 }] })).toBe('a.mp4 has its volume changed')
    expect(problem({ envelope: [{ time: 0, gain: 1 }] })).toBeNull()
    expect(problem({}, { pan: 0.5 })).toBe('a.mp4 is panned')
    expect(problem({ fadeIn: s(1) })).toBe('the sound of a.mp4 has a fade')
    expect(problem({ fadeOut: s(1) })).toBe('the sound of a.mp4 has a fade')
    expect(problem({ fx: fx('noiseGate') })).toBe('a.mp4 has Audio FX')
    expect(problem({ fx: fx('noiseGate', false) })).toBeNull()
  })

  test('a sound that is not in the picture', () => {
    const p = project(tracks(), [pic('1', 'a', 0, 5), snd('2', 'b', 0, 5)])
    expect(plan(p).soundProblem).toBe('b.mp4 plays too')
  })

  test('two sounds at once', () => {
    const p = project([...tracks(), track('more', 'audio')], [pic('1', 'a', 0, 5), snd('2', 'a', 0, 5), clip('3', 'more', 2, 3, { mediaId: 'a', kind: 'audio' })])
    expect(plan(p).soundProblem).toBe('two sounds overlap at 00:00:02:00')
  })

  test('a clip without sound among clips with sound', () => {
    const p = project(tracks(), [...both('1', 'a', 0, 5), pic('2', 'b', 5, 5)])
    expect(plan(p, { media: [files[0], media('b', { hasAudio: false })] }).soundProblem).toBe('b.mp4 has no sound')
  })

  test('sound cut in other places than the picture', () => {
    const shifted = project(tracks(), [pic('1', 'a', 0, 5), snd('2', 'a', 0, 5, { offsetSeconds: 1 })])
    expect(plan(shifted).soundProblem).toBe('the sound is not cut like the picture')
    const shorter = project(tracks(), [pic('1', 'a', 0, 5), snd('2', 'a', 0, 4)])
    expect(plan(shorter).soundProblem).toBe('the sound is not cut like the picture')
  })

  test('nothing heard', () => {
    const silent = { hasSound: false, soundProblem: null }
    expect(plan(project(tracks(), [pic('1', 'a', 0, 5)]), { masterDb: -3 })).toMatchObject(silent)
    expect(plan(project(tracks({}, { muted: true }), both('1', 'a', 0, 5)))).toMatchObject(silent)
    expect(plan(project(tracks(), both('1', 'a', 0, 5)), { media: [media('a', { hasAudio: false })] })).toMatchObject(silent)
  })
})

describe('squeezing the last pictures of a file', () => {
  test('times after the start of the tail move closer, in order, and end in time', () => {
    const map = squeezeTail(9, 10, 9.98)
    expect(map(0)).toBe(0)
    expect(map(9)).toBe(9)
    expect(map(10)).toBeCloseTo(9.98, 9)
    const times = [8.9, 9, 9.5, 9.9, 9.967].map(map)
    expect(times.every((t, i) => i === 0 || t > times[i - 1])).toBe(true)
    expect(times[times.length - 1]).toBeLessThan(9.98)
  })

  test('nothing moves when it fits, or when there is no room', () => {
    expect(squeezeTail(9, 9.9, 10)(9.5)).toBe(9.5)
    expect(squeezeTail(9, 10, 10)(9.5)).toBe(9.5)
    expect(squeezeTail(10, 10.5, 10)(10.2)).toBe(10.2)
  })
})

describe('joining the copied sound', () => {
  test('less than a packet apart, the next one follows the last', () => {
    expect(soundShift(10.01, 10, 0.02)).toBeCloseTo(-0.01, 9)
    expect(soundShift(9.99, 10, 0.02)).toBeCloseTo(0.01, 9)
    expect(soundShift(10, 10, 0.02)).toBe(0)
  })

  test('a real silence stays', () => {
    expect(soundShift(12, 10, 0.02)).toBe(0)
    expect(soundShift(10.25, 10, 0.25)).toBe(0)
  })
})
