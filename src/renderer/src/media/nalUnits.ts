/**
 * Reads the NAL units of H.264 and H.265 packets and decoder configurations:
 * what a render without re-encoding has to know to tell whether two files can
 * be joined.
 */

export type NalCodec = 'avc' | 'hevc'

/** Units that follow their length, written in `size` bytes. */
function lengthPrefixed(data: Uint8Array, size: number): Uint8Array[] {
  const units: Uint8Array[] = []
  let at = 0
  while (at + size <= data.length) {
    let length = 0
    for (let i = 0; i < size; i++) length = length * 256 + data[at + i]
    at += size
    if (at + length > data.length) break
    if (length > 0) units.push(data.subarray(at, at + length))
    at += length
  }
  return units
}

/** Units that follow a start code (Annex B). */
function annexB(data: Uint8Array): Uint8Array[] {
  const starts: number[] = []
  for (let i = 0; i + 2 < data.length; i++) {
    if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1) {
      starts.push(i + 3)
      i += 2
    }
  }
  return starts.flatMap((start, i) => {
    let end = i + 1 < starts.length ? starts[i + 1] - 3 : data.length
    // Zeros at the end belong to the next start code or are padding.
    while (end > start && data[end - 1] === 0) end--
    return end > start ? [data.subarray(start, end)] : []
  })
}

/** The NAL units of a packet: length prefixed with a `description` (avcC or hvcC), Annex B without. */
export function nalUnits(data: Uint8Array, codec: NalCodec, description?: Uint8Array): Uint8Array[] {
  if (!description) return annexB(data)
  return lengthPrefixed(data, (description[codec === 'avc' ? 4 : 21] & 3) + 1)
}

export const nalType = (unit: Uint8Array, codec: NalCodec): number => (codec === 'avc' ? unit[0] & 0x1f : (unit[0] >> 1) & 0x3f)

const hex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

/** SPS and PPS types of H.264; VPS, SPS and PPS types of H.265. */
const PARAMETER_TYPES: Record<NalCodec, number[]> = { avc: [7, 8], hevc: [32, 33, 34] }

/** A fingerprint of what a decoder has to know before the first picture, to compare two files. */
export function parameterSets(codec: NalCodec, description: Uint8Array | undefined, keyPacket: Uint8Array): string {
  if (!description) {
    const units = nalUnits(keyPacket, codec).filter((unit) => PARAMETER_TYPES[codec].includes(nalType(unit, codec)))
    return `annexb:${units.map(hex).join(',')}`
  }
  if (codec === 'hevc') return hex(Uint8Array.of(description[21] & 3)) + hex(description.subarray(22))
  // avcC: the SPS list, then the PPS list. The extensions after them are left
  // out: some muxers do not write them.
  let at = 5
  for (const mask of [0x1f, 0xff]) {
    for (let count = description[at++] & mask; count > 0; count--) at += 2 + ((description[at] << 8) | description[at + 1])
  }
  return hex(Uint8Array.of(description[4] & 3)) + hex(description.subarray(5, at))
}

/** H.265 only: the keyframe is a CRA, so pictures that use those before it may follow. */
export function needsEarlierFrames(packet: Uint8Array, description?: Uint8Array): boolean {
  const first = nalUnits(packet, 'hevc', description).find((unit) => nalType(unit, 'hevc') < 32)
  return first !== undefined && nalType(first, 'hevc') === 21
}
