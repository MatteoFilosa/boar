import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ArchiveCancelled, entryParts, extractArchive, listArchive, writeArchive } from '../src/main/archive'

let dir = ''
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'boar-archive-'))
})
afterAll(() => rmSync(dir, { recursive: true, force: true }))

/** A file with bytes that do not repeat soon. */
function sample(name: string, size: number): { path: string; bytes: Buffer } {
  const bytes = Buffer.alloc(size)
  for (let i = 0; i < size; i++) bytes[i] = (i * 31 + (i >> 8) * 7) & 255
  const path = join(dir, name)
  writeFileSync(path, bytes)
  return { path, bytes }
}

describe('zip files', () => {
  test.each([
    ['as usual', undefined],
    // Every size and offset in 64-bit fields, as past 4 GB.
    ['with zip64 fields', 1]
  ])('unpack to what was packed, %s', async (label, limit) => {
    const big = sample('big.bin', 9 * 1024 * 1024 + 123)
    const empty = sample('empty.bin', 0)
    const zip = join(dir, `${label}.zip`)
    const json = JSON.stringify({ hello: 'perché no' }).repeat(50)
    let packed = 0
    await writeArchive(
      zip,
      [
        { name: 'Progetto è.boar', data: json },
        { name: 'Media/big.bin', path: big.path },
        { name: 'Media/empty.bin', path: empty.path }
      ],
      (bytes) => (packed = bytes),
      undefined,
      limit
    )
    const total = Buffer.byteLength(json) + big.bytes.length
    expect(packed).toBe(total)

    const files = await listArchive(zip)
    expect(files.map((f) => [f.name, f.size])).toEqual([
      ['Progetto è.boar', Buffer.byteLength(json)],
      ['Media/big.bin', big.bytes.length],
      ['Media/empty.bin', 0]
    ])
    const out = join(dir, `${label} unpacked`)
    let unpacked = 0
    await extractArchive(zip, out, files, 0, (bytes) => (unpacked = bytes))
    expect(unpacked).toBe(total)
    expect(readFileSync(join(out, 'Progetto è.boar'), 'utf8')).toBe(json)
    expect(readFileSync(join(out, 'Media', 'big.bin')).equals(big.bytes)).toBe(true)
    expect(readFileSync(join(out, 'Media', 'empty.bin')).length).toBe(0)
  })

  test('the folder around everything can be left out', async () => {
    const zip = join(dir, 'around.zip')
    await writeArchive(zip, [{ name: 'Trip/trip.boar', data: '{}' }, { name: 'Trip/clips/a.mp4', data: 'a' }])
    const out = join(dir, 'around')
    await extractArchive(zip, out, await listArchive(zip), 1)
    expect(readdirSync(out).sort()).toEqual(['clips', 'trip.boar'])
  })

  test('a damaged file is refused and leaves nothing behind', async () => {
    const { path, bytes } = sample('clip.mp4', 5000)
    const zip = join(dir, 'damaged.zip')
    await writeArchive(zip, [{ name: 'clip.mp4', path }])
    const data = readFileSync(zip)
    data[data.indexOf(bytes.subarray(0, 64)) + 100] ^= 255
    writeFileSync(zip, data)
    const out = join(dir, 'damaged')
    await expect(extractArchive(zip, out, await listArchive(zip))).rejects.toThrow('clip.mp4 is damaged')
    expect(existsSync(out)).toBe(false)
  })

  test('a file cut short is recognized', async () => {
    const zip = join(dir, 'short.zip')
    await writeArchive(zip, [{ name: 'a.txt', data: 'a'.repeat(5000) }])
    writeFileSync(zip, readFileSync(zip).subarray(0, 40))
    await expect(listArchive(zip)).rejects.toThrow('not downloaded completely')
  })

  test('cancelling stops both ways; unpacking leaves nothing behind', async () => {
    const { path } = sample('long.bin', 12 * 1024 * 1024)
    const zip = join(dir, 'cancel.zip')
    const packing = new AbortController()
    await expect(writeArchive(zip, [{ name: 'long.bin', path }], () => packing.abort(), packing.signal)).rejects.toThrow(ArchiveCancelled)
    await writeArchive(zip, [{ name: 'long.bin', path }])
    const unpacking = new AbortController()
    const out = join(dir, 'cancel')
    await expect(extractArchive(zip, out, await listArchive(zip), 0, () => unpacking.abort(), unpacking.signal)).rejects.toThrow(ArchiveCancelled)
    expect(existsSync(out)).toBe(false)
  })

  test('names cannot leave the folder', async () => {
    expect(entryParts('a/b.mp4')).toEqual(['a', 'b.mp4'])
    expect(entryParts('../evil.txt')).toBeNull()
    expect(entryParts('a/../../evil.txt')).toBeNull()
    expect(entryParts('/etc/passwd')).toEqual(['etc', 'passwd'])
    expect(entryParts('C:/x.mp4')).toEqual(['C_', 'x.mp4'])
    expect(entryParts('a/con.txt')).toEqual(['a', '_con.txt'])
    expect(entryParts('__MACOSX/a/._b.mp4')).toBeNull()
    expect(entryParts('a/.DS_Store')).toBeNull()

    const zip = join(dir, 'evil.zip')
    await writeArchive(zip, [{ name: '../evil.txt', data: 'x' }, { name: 'fine.txt', data: 'y' }])
    const out = join(dir, 'evil', 'inside')
    mkdirSync(join(dir, 'evil'))
    await extractArchive(zip, out, await listArchive(zip))
    expect(readdirSync(join(dir, 'evil'))).toEqual(['inside'])
    expect(readdirSync(out)).toEqual(['fine.txt'])
  })
})
