import { describe, expect, test } from 'vitest'
import { createFx } from '@/core/fx'
import type { EventFx } from '@/core/fx'
import { audioFxRunUp } from '@/engine/audioFx'
import { type Piece, Pieces } from '@/engine/eventSound'
import { LoudnessMeter, applyLoudness } from '@/engine/loudness'
import { GRID, blockLength } from '@/engine/mix'
import { loudnessOf } from './helpers'

const RATE = 48000

/** Short bursts over a quieter tone: made louder, the bursts need the limiter. */
function bursts(seconds: number, rate = RATE): Float32Array[] {
  const make = (tone: number): Float32Array =>
    Float32Array.from({ length: Math.round(seconds * rate) }, (_, n) => {
      const t = n / rate
      return Math.sin(2 * Math.PI * tone * t) * (t % 1.7 < 0.02 ? 0.9 : 0.1)
    })
  return [make(440), make(3100)]
}

/** The sound cut into blocks of these sizes, over and over. */
function* cutUp(channels: Float32Array[], sizes: number[]): Generator<{ at: number; block: Float32Array[] }> {
  for (let at = 0, i = 0; at < channels[0].length; i++) {
    const size = sizes[i % sizes.length]
    yield { at, block: channels.map((c) => c.slice(at, at + size)) }
    at += size
  }
}

describe('loudness block by block', () => {
  const normalize = (sound: Float32Array[], sizes: number[], target: number, rate = RATE): { out: Float32Array[]; result: ReturnType<typeof loudnessOf> } => {
    const meter = new LoudnessMeter(rate, sound[0].length)
    for (const { block } of cutUp(sound, sizes)) meter.add(block)
    const gains = meter.gains(target)
    const out = sound.map((c) => new Float32Array(c.length))
    for (const { at, block } of cutUp(sound, sizes)) {
      applyLoudness(block, at, gains)
      block.forEach((c, i) => out[i].set(c, at))
    }
    return { out, result: gains.result }
  }

  test.each([48000, 44100])('the size of the blocks changes nothing (%i Hz)', (rate) => {
    const sound = bursts(6, rate)
    const whole = normalize(sound, [sound[0].length], -12, rate)
    // Odd sizes, and blocks shorter than what the peaks between samples read.
    const pieces = normalize(sound, [7001, 3, 12000, 1, 5], -12, rate)
    expect(whole.result.peak).toBeCloseTo(-1, 1)
    expect(pieces.result.after).toBeCloseTo(whole.result.after, 4)
    expect(pieces.result.peak).toBeCloseTo(whole.result.peak, 4)
    // Rounding of the energies only: far under what 24-bit sound can hold.
    let difference = 0
    pieces.out.forEach((c, i) => c.forEach((v, n) => (difference = Math.max(difference, Math.abs(v - whole.out[i][n])))))
    expect(difference).toBeLessThan(1e-6)
  })

  test('the sound ends up at the target, with its peaks under the ceiling', () => {
    const { out, result } = normalize(bursts(8), [RATE], -12)
    expect(result.gainDb).toBeGreaterThan(0)
    const after = loudnessOf(out)
    expect(after.before).toBeCloseTo(result.after, 1)
    expect(result.after).toBeCloseTo(-12, 0)
    // The bursts are limited to -1 dBTP.
    expect(result.peak).toBeCloseTo(-1, 1)
    const loudest = Math.max(...out.map((c) => c.reduce((a, v) => Math.max(a, Math.abs(v)), 0)))
    expect(loudest).toBeLessThanOrEqual(Math.pow(10, -1 / 20) + 1e-6)
  })

  test('silence stays as it is', () => {
    const { out, result } = normalize([new Float32Array(RATE)], [1000], -14)
    expect(result.gainDb).toBe(0)
    expect(out[0].every((v) => v === 0)).toBe(true)
  })
})

describe('sound read window by window', () => {
  const pieces = (list: Piece[]): Pieces => {
    const rest = [...list]
    return new Pieces(1, async () => rest.shift() ?? null)
  }
  const ramp = (at: number, length: number): Piece => ({ at, channels: [Float32Array.from({ length }, (_, i) => at + i)] })

  test('windows go on from each other, and may read again what the last one read', async () => {
    const sound = pieces([ramp(-3, 5), ramp(2, 4), ramp(6, 10)])
    expect([...(await sound.window(0, 5))[0]]).toEqual([0, 1, 2, 3, 4])
    expect([...(await sound.window(3, 8))[0]]).toEqual([3, 4, 5, 6, 7])
    expect([...(await sound.window(8, 10))[0]]).toEqual([8, 9])
  })

  test('gaps and the end are silent', async () => {
    const sound = pieces([ramp(1, 2), ramp(5, 1)])
    expect([...(await sound.window(0, 8))[0]]).toEqual([0, 1, 2, 0, 0, 5, 0, 0])
  })
})

describe('blocks of a mix', () => {
  const HOUR = 3600 * RATE

  test('a minute each, on the grid, and the rest at the end', () => {
    const block = blockLength(0, HOUR, RATE, 0, false)
    expect(block / RATE).toBeCloseTo(60, 0)
    expect(block % GRID).toBe(0)
    expect(blockLength(HOUR - 100, HOUR, RATE, 0, false)).toBe(100)
  })

  test('longer when effects need a long run-up, but never huge', () => {
    expect(blockLength(0, HOUR, RATE, 100 * RATE, false) / RATE).toBeCloseTo(400, 0)
    expect(blockLength(0, 9 * HOUR, RATE, 1000 * RATE, false) / RATE).toBeCloseTo(600, 0)
  })

  test('effects ask for what they remember', () => {
    const fx = (type: string, params: Record<string, number> = {}): EventFx => {
      const made = createFx(type) as EventFx
      return { ...made, params: { ...made.params, ...params } }
    }
    expect(audioFxRunUp([])).toBe(0)
    expect(audioFxRunUp([fx('reverb', { decay: 4, preDelay: 100 })])).toBeCloseTo(4.1, 5)
    // Echoes at half the level each: under -100 dB after 17 of them.
    expect(audioFxRunUp([fx('echo', { time: 1000, feedback: 0.5 })])).toBeCloseTo(18, 5)
    // One after the other: the second hears what is left of the first.
    expect(audioFxRunUp([fx('reverb', { decay: 4, preDelay: 0 }), fx('reverb', { decay: 2, preDelay: 0 })])).toBeCloseTo(6, 5)
    expect(audioFxRunUp([{ ...fx('reverb'), enabled: false }])).toBe(0)
  })
})
