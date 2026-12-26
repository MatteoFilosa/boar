import { readFileSync } from 'node:fs'
import { ALL_FORMATS, BufferSource, BufferTarget, type EncodedPacket, EncodedPacketSink, Input } from 'mediabunny'
import { describe, expect, test } from 'vitest'
import type { Project, TimelineEvent } from '@/core/types'
import { type CopyReport, type CopySettings, exportCopy, inspectCopy, lateTime } from '@/engine/exportCopy'
import { ExportCancelled } from '@/engine/stall'
import { needsEarlierFrames, parameterSets } from '@/media/nalUnits'
import { clip, load, media, project, s, track } from './helpers'

// join-a and join-b have the same encoder settings, join-other has others:
// 128x72, 30 fps, 2 s, a keyframe every 0.5 s, AAC 48 kHz stereo.
const bytes = (name: string): Buffer => readFileSync(`test/fixtures/join-${name}.mp4`)
const files = ['a', 'b', 'other'].map((id) =>
  media(id, { file: new File([new Uint8Array(bytes(id))], `${id}.mp4`), width: 128, height: 72, duration: s(2) })
)

/** The picture of media `mediaId` and its sound; times in seconds. */
const both = (id: string, mediaId: string, start: number, length: number, offsetSeconds = 0): TimelineEvent[] => [
  clip(id, 'v', start, length, { mediaId, offsetSeconds }),
  clip(`${id}s`, 'au', start, length, { mediaId, offsetSeconds, kind: 'audio' })
]

function timeline(events: TimelineEvent[]): Project {
  const p = project([track('v'), track('au', 'audio')], events)
  p.settings = { ...p.settings, width: 128, height: 72 }
  load(p, { media: files })
  return p
}

const ab = (): Project => timeline([...both('1', 'a', 0, 2), ...both('2', 'b', 2, 2)])

const rangeOf = (p: Project, from = 0): { start: number; end: number } => ({
  start: s(from),
  end: Math.max(...p.events.map((e) => e.start + e.length))
})

const inspect = (p: Project, from = 0): Promise<CopyReport> => inspectCopy(p, rangeOf(p, from), { masterDb: 0 })

async function render(p: Project, patch: Partial<CopySettings> = {}, isCancelled: () => boolean = () => false, from = 0): Promise<ArrayBuffer> {
  const target = new BufferTarget()
  const settings: CopySettings = { sound: 'copy', masterDb: 0, autoCrossfade: true, ...patch }
  await exportCopy(p, target, settings, () => undefined, isCancelled, rangeOf(p, from))
  return target.buffer as ArrayBuffer
}

interface Read {
  video: EncodedPacket[]
  audio: EncodedPacket[]
  duration: number
}

/** The packets of a file, in decode order. */
async function read(data: ArrayBuffer | Buffer): Promise<Read> {
  const input = new Input({ formats: ALL_FORMATS, source: new BufferSource(data) })
  try {
    const packets = async (kind: 'video' | 'audio'): Promise<EncodedPacket[]> => {
      const t = kind === 'video' ? await input.getPrimaryVideoTrack() : await input.getPrimaryAudioTrack()
      const list: EncodedPacket[] = []
      if (t) for await (const packet of new EncodedPacketSink(t).packets()) list.push(packet)
      return list
    }
    return { video: await packets('video'), audio: await packets('audio'), duration: await input.computeDuration() }
  } finally {
    input.dispose()
  }
}

const data = (packets: EncodedPacket[]): string[] => packets.map((p) => Buffer.from(p.data).toString('base64'))
const times = (packets: EncodedPacket[]): number[] => packets.map((p) => p.timestamp).sort((a, b) => a - b)
const increasing = (list: number[]): boolean => list.every((t, i) => i === 0 || t > list[i - 1])

describe('joining files by copying their packets', () => {
  test('two whole files: every video packet, unchanged and on time', async () => {
    const [a, b, out] = [await read(bytes('a')), await read(bytes('b')), await read(await render(ab()))]
    expect(await inspect(ab())).toEqual({ problems: [], hasSound: true, soundProblem: null, files: 2, codec: 'avc' })
    expect(out.video).toHaveLength(120)
    expect(data(out.video)).toEqual([...data(a.video), ...data(b.video)])
    times(out.video).forEach((t, i) => expect(Math.abs(t - i / 30)).toBeLessThan(0.001))
    expect(out.duration).toBeCloseTo(4, 1)
  })

  test('two whole files: the sound packets follow each other and stay in their place', async () => {
    const [a, b, out] = [await read(bytes('a')), await read(bytes('b')), await read(await render(ab()))]
    const length = 1024 / 48000
    // The sound of a, up to the cut.
    const fromA = a.audio.filter((p) => p.timestamp + length / 2 < 2)
    expect(data(out.audio.slice(0, fromA.length))).toEqual(data(fromA))
    // Then b, from its first packet that is not covered already.
    const lastEnd = fromA[fromA.length - 1].timestamp + length
    const skipped = b.audio.findIndex((p) => p.timestamp + 2 >= lastEnd - length / 2)
    const fromB = b.audio.slice(skipped)
    expect(data(out.audio.slice(fromA.length))).toEqual(data(fromB))
    const places = [...fromA.map((p) => p.timestamp), ...fromB.map((p) => p.timestamp + 2)]
    out.audio.forEach((p, i) => {
      expect(Math.abs(p.timestamp - places[i])).toBeLessThanOrEqual(length / 2 + 0.001)
      if (i > 0) expect(Math.abs(p.timestamp - out.audio[i - 1].timestamp - length)).toBeLessThan(0.001)
    })
  })

  test('from a keyframe, up to a cut inside the next file', async () => {
    const p = timeline([...both('1', 'a', 0, 1.5, 0.5), ...both('2', 'b', 1.5, 1.2)])
    const [a, out] = [await read(bytes('a')), await read(await render(p))]
    const key = a.video.find((packet) => Math.abs(packet.timestamp - 0.5) < 0.001) as EncodedPacket
    expect(key.type).toBe('key')
    expect(data(out.video.slice(0, 1))).toEqual(data([key]))
    expect(Math.max(...times(out.video))).toBeLessThan(2.7 - 0.001)
    expect(increasing(times(out.video))).toBe(true)
  })

  test.each([0.1, 0.3, 0.7, 1.1])('a cut at %s s before another file keeps every picture before it', async (cut) => {
    const p = timeline([...both('1', 'b', 0, cut), ...both('2', 'a', cut, 2)])
    const [a, b, out] = [await read(bytes('a')), await read(bytes('b')), await read(await render(p))]
    const fromB = out.video.slice(0, -a.video.length)
    const fromA = out.video.slice(-a.video.length)
    const kept = b.video.filter((packet) => packet.timestamp < cut - 0.002)
    expect(kept).toHaveLength(Math.round(cut * 30))
    const written = data(fromB)
    for (const [i, packet] of data(kept).entries()) {
      expect(written).toContain(packet)
      expect(Math.abs(fromB[written.indexOf(packet)].timestamp - kept[i].timestamp)).toBeLessThan(0.001)
    }
    // The others are only there for the decoder: at the very end of the piece.
    const wanted = new Set(data(kept))
    for (const packet of fromB.filter((_, i) => !wanted.has(written[i]))) {
      expect(packet.timestamp).toBeGreaterThan(cut - 0.002)
      expect(packet.timestamp).toBeLessThan(cut)
    }
    expect(data(fromA)).toEqual(data(a.video))
    fromA.forEach((packet, i) => expect(Math.abs(packet.timestamp - cut - a.video[i].timestamp)).toBeLessThan(0.001))
    expect(increasing(times(out.video))).toBe(true)
  })

  test('a cut at the end of the timeline shows no picture past it', async () => {
    const out = await read(await render(timeline(both('1', 'b', 0, 1.1))))
    expect(out.video.length).toBeGreaterThan(0)
    expect(Math.max(...times(out.video))).toBeLessThan(1.1 - 0.002)
  })

  test('a picture that starts after its sound does not lengthen the clip before it', async () => {
    // A negative offset: the second clip is heard from 1.1 s and seen from 1.3 s.
    const p = timeline([...both('1', 'a', 0, 1.1), ...both('2', 'b', 1.1, 2, -0.2)])
    const [a, out] = [await read(bytes('a')), await read(await render(p))]
    const fromA = new Set(data(a.video))
    const copiedA = out.video.filter((_, i) => fromA.has(data(out.video)[i]))
    expect(Math.max(...times(copiedA))).toBeLessThan(1.1)
    const length = 1024 / 48000
    const soundA = a.audio.filter((packet) => packet.timestamp + length / 2 < 1.1)
    expect(data(out.audio.slice(0, soundA.length))).toEqual(data(soundA))
    // The next sound is the one of b, after its silence.
    expect(out.audio[soundA.length].timestamp).toBeGreaterThan(1.25)
  })

  test('the pictures from past a cut keep their order just before it', () => {
    const late = Array.from({ length: 16 }, (_, i) => lateTime(1.098 + i / 30, 1.1))
    expect(increasing(late)).toBe(true)
    expect(Math.min(...late)).toBeGreaterThan(1.1 - 0.002)
    expect(Math.max(...late)).toBeLessThan(1.1)
  })

  test('a cut that is not on a keyframe names the ones around it', async () => {
    const p = timeline([...both('1', 'a', 0, 2), ...both('2', 'b', 2, 1.3, 0.7)])
    const message = 'b.mp4 does not start on a keyframe at 00:00:02:00: the nearest are at 00:00:01:24 and 00:00:02:09'
    expect(await inspect(p)).toMatchObject({ problems: [message], codec: null })
    await expect(render(p)).rejects.toThrow(`Cannot join without re-encoding. ${message}`)
  })

  test('a keyframe before the start of the timeline is not named', async () => {
    const p = timeline(both('1', 'a', 0, 1.3, 0.7))
    expect((await inspect(p)).problems).toEqual(['a.mp4 does not start on a keyframe at 00:00:00:00: the nearest is at 00:00:00:09'])
  })

  test('files encoded with other settings', async () => {
    const p = timeline([...both('1', 'a', 0, 2), ...both('2', 'other', 2, 2)])
    expect((await inspect(p)).problems).toEqual(['other.mp4 was encoded with other settings than a.mp4: joining them needs encoding'])
    await expect(render(p)).rejects.toThrow('was encoded with other settings')
  })

  test('a clip less than a frame short of its file loses no picture', async () => {
    const p = timeline([...both('1', 'a', 0, 1.98), ...both('2', 'b', 1.98, 2)])
    const out = await read(await render(p))
    expect(out.video).toHaveLength(120)
    expect(increasing(times(out.video))).toBe(true)
  })

  test('without sound', async () => {
    const out = await read(await render(ab(), { sound: 'none' }))
    expect(out.video).toHaveLength(120)
    expect(out.audio).toHaveLength(0)
  })

  test('sound that has to be mixed is not copied', async () => {
    await expect(render(ab(), { masterDb: -3 })).rejects.toThrow('The sound cannot be copied: the master volume is changed. Choose AAC or Opus.')
  })

  test('cancelled', async () => {
    let asked = 0
    await expect(render(ab(), {}, () => ++asked > 20)).rejects.toThrow(ExportCancelled)
  })
})

describe('what the NAL units say', () => {
  // Length size 4, one SPS and one PPS.
  const avcC = [1, 0x64, 0, 0x1f, 0xff, 0xe1, 0, 2, 0x67, 0x11, 1, 0, 2, 0x68, 0x22]

  test('the extensions after the last PPS do not count', () => {
    const none = new Uint8Array()
    const plain = parameterSets('avc', Uint8Array.from(avcC), none)
    expect(parameterSets('avc', Uint8Array.from([...avcC, 0xfd, 0xf8, 0xf8, 0]), none)).toBe(plain)
    expect(parameterSets('avc', Uint8Array.from([...avcC.slice(0, -1), 0x23]), none)).not.toBe(plain)
  })

  test('without a description, the parameter sets of the keyframe', () => {
    const packet = Uint8Array.from([0, 0, 0, 1, 0x67, 0x11, 0, 0, 1, 0x68, 0x22, 0, 0, 1, 0x65, 0x33])
    expect(parameterSets('avc', undefined, packet)).toBe('annexb:6711,6822')
  })

  test('an H.265 keyframe that may be followed by pictures from before it', () => {
    const hvcC = new Uint8Array(23)
    hvcC[21] = 3
    // An SEI, then the first picture unit: CRA (21) or IDR (19).
    const packet = (type: number): Uint8Array => Uint8Array.from([0, 0, 0, 2, 39 << 1, 1, 0, 0, 0, 2, type << 1, 1])
    expect(needsEarlierFrames(packet(21), hvcC)).toBe(true)
    expect(needsEarlierFrames(packet(19), hvcC)).toBe(false)
    expect(needsEarlierFrames(Uint8Array.from([0, 0, 1, 21 << 1, 1]))).toBe(true)
  })
})
