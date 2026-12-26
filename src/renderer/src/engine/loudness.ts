// Loudness per ITU-R BS.1770-4: K-weighted gated integrated loudness, 4x
// oversampled true peak, normalization to a target and a look-ahead limiter.
// The sound comes in blocks and is never whole in memory: a first pass keeps
// its energy and peak every few samples, the gains are worked out from those,
// and a second pass over the same sound applies them.

export interface LoudnessResult {
  /** Integrated loudness before and after, in LUFS (-Infinity for silence). */
  before: number
  after: number
  /** True peak after processing, in dBTP. */
  peak: number
  /** Gain applied before the limiter, in dB. */
  gainDb: number
}

export const LOUDNESS_TARGETS: { lufs: number; label: string }[] = [
  { lufs: -14, label: '−14 LUFS · YouTube, Instagram, TikTok' },
  { lufs: -16, label: '−16 LUFS · podcasts, Apple' },
  { lufs: -23, label: '−23 LUFS · broadcast (EBU R128)' }
]

/** Quiet recordings are not boosted by more than this (it would only raise the noise). */
const MAX_GAIN_DB = 20

const dbToLinear = (db: number): number => Math.pow(10, db / 20)
const linearToDb = (v: number): number => (v > 0 ? 20 * Math.log10(v) : -Infinity)

/** Coefficients of the K weighting: a high shelf (head acoustics), then a high pass (RLB), as in libebur128. */
function kWeighting(sampleRate: number): { pb0: number; pb1: number; pb2: number; pa1: number; pa2: number; ra1: number; ra2: number } {
  let f0 = 1681.974450955533
  const G = 3.999843853973347
  let Q = 0.7071752369554196
  let K = Math.tan((Math.PI * f0) / sampleRate)
  const Vh = Math.pow(10, G / 20)
  const Vb = Math.pow(Vh, 0.4996667741545416)
  const a0 = 1 + K / Q + K * K
  const pb0 = (Vh + (Vb * K) / Q + K * K) / a0
  const pb1 = (2 * (K * K - Vh)) / a0
  const pb2 = (Vh - (Vb * K) / Q + K * K) / a0
  const pa1 = (2 * (K * K - 1)) / a0
  const pa2 = (1 - K / Q + K * K) / a0
  f0 = 38.13547087602444
  Q = 0.5003270373238773
  K = Math.tan((Math.PI * f0) / sampleRate)
  const ra1 = (2 * (K * K - 1)) / (1 + K / Q + K * K)
  const ra2 = (1 - K / Q + K * K) / (1 + K / Q + K * K)
  return { pb0, pb1, pb2, pa1, pa2, ra1, ra2 }
}

const blockLoudness = (meanSquare: number): number => -0.691 + 10 * Math.log10(meanSquare)

/** Gated integrated loudness in LUFS (400 ms blocks, 75 % overlap, -70 LUFS and -10 LU gates) from the energy of each 100 ms. */
function gatedLoudness(sums: Float64Array, hop: number): number {
  const blocks: number[] = []
  for (let j = 0; j + 3 < sums.length; j++) blocks.push((sums[j] + sums[j + 1] + sums[j + 2] + sums[j + 3]) / (4 * hop))
  if (blocks.length === 0) {
    // Shorter than one block: the plain K-weighted mean square.
    let total = 0
    for (const s of sums) total += s
    return sums.length > 0 && total > 0 ? blockLoudness(total / (sums.length * hop)) : -Infinity
  }
  const loud = blocks.filter((ms) => ms > 0 && blockLoudness(ms) > -70)
  if (loud.length === 0) return -Infinity
  const mean = (list: number[]): number => list.reduce((a, b) => a + b, 0) / list.length
  const relativeGate = blockLoudness(mean(loud)) - 10
  const gated = loud.filter((ms) => blockLoudness(ms) > relativeGate)
  return blockLoudness(mean(gated.length > 0 ? gated : loud))
}

// 4x oversampling for the true peak: windowed-sinc interpolation at 1/4, 1/2
// and 3/4 of each sample interval, 12 taps per phase (x[n-5] .. x[n+6]).
const TAPS = 12
const KERNELS = [0.25, 0.5, 0.75].map((frac) => {
  const h = new Float64Array(TAPS)
  let sum = 0
  for (let i = 0; i < TAPS; i++) {
    const t = 5 + frac - i
    const sinc = Math.sin(Math.PI * t) / (Math.PI * t)
    const window = 0.5 + 0.5 * Math.cos((Math.PI * t) / 6)
    h[i] = sinc * window
    sum += h[i]
  }
  for (let i = 0; i < TAPS; i++) h[i] /= sum
  return h
})

/** Samples before and after n that the interpolation between n and n + 1 reads. */
const BEFORE = 5
const AFTER = 6

/** Samples per cell at most: energy, peak and gain are kept per cell. */
const CELL = 32

/** The gains that normalize a sound, for a second pass over it. */
export interface LoudnessGains {
  result: LoudnessResult
  /** Samples per cell. */
  cell: number
  /** Gain of the whole sound. */
  scale: number
  /** The limiter's gain at the start of each cell, and one more at the end (null: nothing to limit). */
  limiter: Float32Array | null
}

/** Listens to a sound block by block and works out the gains that bring it to a loudness. */
export class LoudnessMeter {
  /** Samples per 100 ms, and per cell: a cell never spans two of them. */
  private readonly hop: number
  private readonly cell: number
  /** K-weighted energy (all channels) and true peak (loudest channel) of each cell. */
  private readonly energy: Float32Array
  private readonly peak: Float32Array
  private readonly filters: { x1: number; x2: number; y1: number; y2: number; v1: number; v2: number; w1: number; w2: number }[] = []
  /** The end of the sound heard so far, per channel: the next block's interpolation reads it. */
  private tail: Float32Array[] = []
  private heard = 0

  constructor(
    private readonly sampleRate: number,
    private readonly length: number
  ) {
    this.hop = Math.max(1, Math.round(sampleRate * 0.1))
    this.cell = Math.min(CELL, this.hop)
    while (this.hop % this.cell !== 0) this.cell--
    const cells = Math.ceil(length / this.cell)
    this.energy = new Float32Array(cells)
    this.peak = new Float32Array(cells)
  }

  /** The next samples of the sound, per channel. */
  add(channels: Float32Array[]): void {
    const count = channels[0]?.length ?? 0
    channels.forEach((data, c) => {
      this.addEnergy(data, c)
      this.addPeaks(data, c, this.heard + count >= this.length)
    })
    this.heard += count
  }

  private addEnergy(data: Float32Array, c: number): void {
    const { pb0, pb1, pb2, pa1, pa2, ra1, ra2 } = kWeighting(this.sampleRate)
    const state = (this.filters[c] ??= { x1: 0, x2: 0, y1: 0, y2: 0, v1: 0, v2: 0, w1: 0, w2: 0 })
    let { x1, x2, y1, y2, v1, v2, w1, w2 } = state
    let n = 0
    while (n < data.length) {
      const at = Math.floor((this.heard + n) / this.cell)
      const end = Math.min(data.length, (at + 1) * this.cell - this.heard)
      let sum = 0
      for (; n < end; n++) {
        const x = data[n]
        const y = pb0 * x + pb1 * x1 + pb2 * x2 - pa1 * y1 - pa2 * y2
        x2 = x1
        x1 = x
        y2 = y1
        y1 = y
        const z = y - 2 * v1 + v2 - ra1 * w1 - ra2 * w2
        v2 = v1
        v1 = y
        w2 = w1
        w1 = z
        sum += z * z
      }
      this.energy[at] += sum
    }
    this.filters[c] = { x1, x2, y1, y2, v1, v2, w1, w2 }
  }

  /** Peaks between samples, up to the last ones that still miss the samples after them (all of them at the end). */
  private addPeaks(block: Float32Array, c: number, last: boolean): void {
    const tail = this.tail[c] ?? new Float32Array(0)
    const data = new Float32Array(tail.length + block.length)
    data.set(tail)
    data.set(block, tail.length)
    /** Sample of the sound at data[0]. */
    const base = this.heard - tail.length
    const [h1, h2, h3] = KERNELS
    const { cell, peak } = this
    const from = base === 0 ? 0 : BEFORE
    const to = last ? data.length : data.length - AFTER
    for (let n = from; n < to; n++) {
      const at = Math.floor((base + n) / cell)
      const here = Math.abs(data[n])
      const next = n + 1 < data.length ? Math.abs(data[n + 1]) : 0
      let p = here
      if (base + n < BEFORE || n + AFTER >= data.length) {
        p = Math.max(here, next)
      } else if (Math.max(here, next) >= Math.max(QUIET, peak[at] / 2)) {
        // Interpolated only near loud samples, where the peaks between samples are.
        let a = 0
        let b = 0
        let d = 0
        for (let i = 0; i < TAPS; i++) {
          const v = data[n - BEFORE + i]
          a += v * h1[i]
          b += v * h2[i]
          d += v * h3[i]
        }
        p = Math.max(here, Math.abs(a), Math.abs(b), Math.abs(d))
      }
      if (p > peak[at]) peak[at] = p
    }
    this.tail[c] = data.slice(Math.max(0, to - BEFORE))
  }

  private loudness(): number {
    const { energy, hop, cell } = this
    const per = hop / cell
    const sums = new Float64Array(Math.floor(this.length / hop))
    for (let s = 0; s < sums.length; s++) {
      let sum = 0
      for (let b = s * per; b < (s + 1) * per; b++) sum += energy[b]
      sums[s] = sum
    }
    return gatedLoudness(sums, hop)
  }

  /** The gains for `targetLufs` integrated loudness with true peaks at or below `ceilingDb` dBTP. Once, after the whole sound. */
  gains(targetLufs: number, ceilingDb = -1): LoudnessGains {
    const { cell, energy, peak } = this
    const loudest = (): number => {
      let max = 0
      for (const p of peak) if (p > max) max = p
      return max
    }
    const before = this.loudness()
    if (!Number.isFinite(before)) return { result: { before, after: before, peak: linearToDb(loudest()), gainDb: 0 }, cell, scale: 1, limiter: null }
    const ceiling = dbToLinear(ceilingDb)
    let scale = 1
    let limiter: Float32Array | null = null
    const apply = (db: number): void => {
      const factor = dbToLinear(db)
      scale *= factor
      for (let b = 0; b < peak.length; b++) {
        peak[b] *= factor
        energy[b] *= factor * factor
      }
      const gain = limit(peak, cell, this.sampleRate, ceiling)
      if (!gain) return
      // The gain goes in a line from each cell to the next.
      for (let b = 0; b < peak.length; b++) {
        const g0 = gain[b]
        const g1 = gain[b + 1]
        if (g0 === 1 && g1 === 1) continue
        peak[b] *= Math.max(g0, g1)
        energy[b] *= (g0 * g0 + g0 * g1 + g1 * g1) / 3
      }
      if (limiter) for (let b = 0; b < gain.length; b++) limiter[b] *= gain[b]
      else limiter = gain
    }
    let gainDb = Math.min(MAX_GAIN_DB, targetLufs - before)
    apply(gainDb)
    // Heavy limiting takes some loudness away with the peaks: make it up (twice at most).
    for (let pass = 0; pass < 2; pass++) {
      const deficit = targetLufs - this.loudness()
      if (deficit < 0.3 || gainDb + deficit > MAX_GAIN_DB) break
      apply(deficit)
      gainDb += deficit
    }
    return { result: { before, after: this.loudness(), peak: linearToDb(loudest()), gainDb }, cell, scale, limiter }
  }
}

/** Sounds quieter than this stay under the ceiling whatever the gain: their peaks between samples do not matter. */
const QUIET = dbToLinear(-MAX_GAIN_DB - 8)

/**
 * Look-ahead peak limiter: the gain at the start of each cell, and at the end
 * of the last one. It reaches the needed reduction 5 ms before each peak and
 * recovers with an 80 ms release, so loud transients are tamed without
 * clicks. Null when no peak is over the ceiling.
 */
function limit(peak: Float32Array, cell: number, sampleRate: number, ceiling: number): Float32Array | null {
  const cells = peak.length
  if (!peak.some((p) => p > ceiling)) return null
  const look = Math.max(1, Math.round((sampleRate * 0.005) / cell))
  const gain = new Float32Array(cells + 1)
  const release = 1 - Math.exp(-cell / (sampleRate * 0.08))
  /** The last look + 1 minimums. */
  const recent = new Float64Array(look + 1)
  let previous = 1
  for (let b = 0; b < cells; b++) {
    // Loudest peak over [b - 1, b + look]: the ramp starts early enough and the
    // cell after a peak never interpolates above the needed gain.
    let loudest = 0
    for (let k = Math.max(0, b - 1); k <= Math.min(cells - 1, b + look); k++) if (peak[k] > loudest) loudest = peak[k]
    recent[b % (look + 1)] = loudest > ceiling ? ceiling / loudest : 1
    const count = Math.min(b, look) + 1
    let sum = 0
    for (let k = 0; k < count; k++) sum += recent[k]
    const target = sum / count
    previous = target < previous ? target : previous + (target - previous) * release
    gain[b] = previous
  }
  gain[cells] = gain[cells - 1]
  return gain
}

/** Applies the gains (in place) to a piece of the sound they were worked out from, that starts at sample `at`. */
export function applyLoudness(channels: Float32Array[], at: number, { cell, scale, limiter }: LoudnessGains): void {
  for (const data of channels) {
    if (!limiter) {
      if (scale !== 1) for (let n = 0; n < data.length; n++) data[n] *= scale
      continue
    }
    for (let n = 0; n < data.length; ) {
      const b = Math.floor((at + n) / cell)
      const start = b * cell - at
      const end = Math.min(data.length, start + cell)
      const g0 = limiter[b] * scale
      const slope = (limiter[b + 1] * scale - g0) / cell
      for (; n < end; n++) data[n] *= g0 + slope * (n - start)
    }
  }
}

export const formatLufs = (v: number): string => (Number.isFinite(v) ? `${v.toFixed(1)} LUFS` : 'silence')
