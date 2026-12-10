import { describe, expect, test } from 'vitest'
import { capturedAt, takeName, takePlacement } from '@/core/recording'
import { pcm16, wavHeader } from '@/media/wav'
import { s, sec } from './helpers'

describe('voice-over takes', () => {
  test('the first sample was spoken before the audio thread saw it', () => {
    // Context time 10 s is heard at 5000 ms; the sample at 10.5 s would be heard at 5500 ms.
    // The thread runs 40 ms ahead of the output and the microphone is 10 ms late.
    expect(capturedAt({ frameTime: 10.5, stamp: { contextTime: 10, performanceTime: 5000 }, outputLatency: 0.04, inputLatency: 0.01 })).toBeCloseTo(5450)
  })

  test('a take goes where its first sample was heard; before 0 the start is skipped', () => {
    expect(takePlacement(s(12), s(3))).toEqual({ start: s(12), offset: 0, length: s(3) })
    const early = takePlacement(-s(0.05), s(3))
    expect(early && [sec(early.start), sec(early.offset), sec(early.length)]).toEqual([0, 0.05, 2.95])
    expect(takePlacement(-s(5), s(3))).toBeNull()
  })

  test('takes are named by when they were recorded', () => {
    expect(takeName(new Date(2026, 11, 10, 9, 5, 7))).toBe('Voice-over 2026-12-10 09-05-07')
  })
})

describe('WAV files', () => {
  test('16-bit mono header', () => {
    const header = new DataView(wavHeader(1, 48000, 960).buffer)
    const text = (at: number): string => String.fromCharCode(...new Uint8Array(header.buffer, at, 4))
    expect([text(0), text(8), text(12), text(36)]).toEqual(['RIFF', 'WAVE', 'fmt ', 'data'])
    expect(header.getUint32(4, true)).toBe(36 + 960)
    expect(header.getUint16(22, true)).toBe(1)
    expect(header.getUint32(24, true)).toBe(48000)
    expect(header.getUint32(28, true)).toBe(96000)
    expect(header.getUint32(40, true)).toBe(960)
  })

  test('a take still being written says "to the end of the file"', () => {
    const header = new DataView(wavHeader(1, 48000, Number.MAX_SAFE_INTEGER).buffer)
    expect(header.getUint32(4, true)).toBe(0xffffffff)
  })

  test('samples become 16-bit, louder ones clipped', () => {
    const view = new DataView(pcm16(new Float32Array([0, 1, -1, 0.5, 2, -3])).buffer)
    expect([0, 1, 2, 3, 4, 5].map((i) => view.getInt16(i * 2, true))).toEqual([0, 32767, -32768, 16383, 32767, -32768])
  })
})
