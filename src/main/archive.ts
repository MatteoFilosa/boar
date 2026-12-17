import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, open, rm, stat, statfs, type FileHandle } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32, createInflateRaw, deflateRawSync } from 'node:zlib'
import { formatBytes } from '../shared/bytes'
import { portableName } from '../shared/paths'

// Zip files of any size (zip64), read and written piece by piece: projects
// packed with their media (src/main/portable.ts). Media are stored as they are
// (they do not get smaller), so packing runs at the speed of the disk. The
// small in-memory archives are made by zip.ts.

/** Sizes and offsets from here on go in zip64 fields. */
const LIMIT_32 = 0xffffffff
const LIMIT_16 = 0xffff
const CHUNK = 4 * 1024 * 1024
/** A list of files longer than this is not a project (bytes). */
const MAX_DIRECTORY = 256 * 1024 * 1024

export interface ArchiveInput {
  /** Path inside the archive, with forward slashes. */
  name: string
  /** A file on disk, stored as it is... */
  path?: string
  /** ...or its content, compressed. */
  data?: string | Uint8Array
}

export class ArchiveCancelled extends Error {
  constructor() {
    super('cancelled')
  }
}

/** DOS date and time (local time, two-second steps). */
function dosTime(date: Date): { time: number; day: number } {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()))
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    day: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()
  }
}

/** A zip64 extra field with these 64-bit values. */
function zip64Extra(values: number[]): Buffer {
  const extra = Buffer.alloc(4 + values.length * 8)
  extra.writeUInt16LE(1, 0)
  extra.writeUInt16LE(values.length * 8, 2)
  values.forEach((v, i) => extra.writeBigUInt64LE(BigInt(v), 4 + i * 8))
  return extra
}

/**
 * Writes a zip file. `onProgress` gets the bytes of content written so far.
 * `limit` is where 64-bit fields start (tests lower it).
 */
export async function writeArchive(
  target: string,
  inputs: readonly ArchiveInput[],
  onProgress: (bytes: number) => void = () => undefined,
  signal?: AbortSignal,
  limit = LIMIT_32
): Promise<void> {
  const out = await open(target, 'w')
  const centrals: Buffer[] = []
  let position = 0
  let done = 0
  const write = async (data: Uint8Array): Promise<void> => {
    await writeFully(out, data, position)
    position += data.byteLength
  }
  try {
    const buffer = Buffer.allocUnsafe(CHUNK)
    for (const input of inputs) {
      if (signal?.aborted) throw new ArchiveCancelled()
      const name = Buffer.from(input.name, 'utf8')
      const at = position
      const raw = input.path === undefined ? Buffer.from(input.data ?? '') : null
      const packed = raw ? deflateRawSync(raw) : null
      const source = raw ? null : await open(input.path!, 'r')
      try {
        const info = source ? await source.stat() : null
        const size = raw ? raw.length : info!.size
        const stored = packed ? packed.length : size
        const { time, day } = dosTime(info?.mtime ?? new Date())
        const large = size >= limit || stored >= limit
        const extra = large ? zip64Extra([size, stored]) : Buffer.alloc(0)

        const local = Buffer.alloc(30)
        local.writeUInt32LE(0x04034b50, 0)
        local.writeUInt16LE(large ? 45 : 20, 4)
        local.writeUInt16LE(0x0800, 6) // names are UTF-8
        local.writeUInt16LE(packed ? 8 : 0, 8)
        local.writeUInt16LE(time, 10)
        local.writeUInt16LE(day, 12)
        local.writeUInt32LE(large ? LIMIT_32 : stored, 18)
        local.writeUInt32LE(large ? LIMIT_32 : size, 22)
        local.writeUInt16LE(name.length, 26)
        local.writeUInt16LE(extra.length, 28)
        await write(Buffer.concat([local, name, extra]))

        let crc = 0
        if (raw && packed) {
          crc = crc32(raw)
          await write(packed)
          done += raw.length
          onProgress(done)
        } else if (source) {
          let read = 0
          while (read < size) {
            if (signal?.aborted) throw new ArchiveCancelled()
            const { bytesRead } = await source.read(buffer, 0, Math.min(CHUNK, size - read), read)
            if (bytesRead === 0) throw new Error(`${input.path} changed while it was being packed`)
            const piece = buffer.subarray(0, bytesRead)
            crc = crc32(piece, crc)
            await write(piece)
            read += bytesRead
            done += bytesRead
            onProgress(done)
          }
        }
        // The checksum is known only now.
        const sum = Buffer.alloc(4)
        sum.writeUInt32LE(crc, 0)
        await writeFully(out, sum, at + 14)

        const wide = [...(large ? [size, stored] : []), ...(at >= limit ? [at] : [])]
        const centralExtra = wide.length ? zip64Extra(wide) : Buffer.alloc(0)
        const central = Buffer.alloc(46)
        central.writeUInt32LE(0x02014b50, 0)
        central.writeUInt16LE(45, 4)
        central.writeUInt16LE(wide.length ? 45 : 20, 6)
        central.writeUInt16LE(0x0800, 8)
        central.writeUInt16LE(packed ? 8 : 0, 10)
        central.writeUInt16LE(time, 12)
        central.writeUInt16LE(day, 14)
        central.writeUInt32LE(crc, 16)
        central.writeUInt32LE(large ? LIMIT_32 : stored, 20)
        central.writeUInt32LE(large ? LIMIT_32 : size, 24)
        central.writeUInt16LE(name.length, 28)
        central.writeUInt16LE(centralExtra.length, 30)
        central.writeUInt32LE(at >= limit ? LIMIT_32 : at, 42)
        centrals.push(Buffer.concat([central, name, centralExtra]))
      } finally {
        await source?.close()
      }
    }

    const directory = Buffer.concat(centrals)
    const start = position
    await write(directory)
    const count = inputs.length
    if (count >= LIMIT_16 || start >= limit || directory.length >= limit) {
      const end64 = Buffer.alloc(56)
      end64.writeUInt32LE(0x06064b50, 0)
      end64.writeBigUInt64LE(44n, 4)
      end64.writeUInt16LE(45, 12)
      end64.writeUInt16LE(45, 14)
      end64.writeBigUInt64LE(BigInt(count), 24)
      end64.writeBigUInt64LE(BigInt(count), 32)
      end64.writeBigUInt64LE(BigInt(directory.length), 40)
      end64.writeBigUInt64LE(BigInt(start), 48)
      const locator = Buffer.alloc(20)
      locator.writeUInt32LE(0x07064b50, 0)
      locator.writeBigUInt64LE(BigInt(position), 8)
      locator.writeUInt32LE(1, 16)
      await write(Buffer.concat([end64, locator]))
    }
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(Math.min(count, LIMIT_16), 8)
    end.writeUInt16LE(Math.min(count, LIMIT_16), 10)
    end.writeUInt32LE(directory.length >= limit ? LIMIT_32 : directory.length, 12)
    end.writeUInt32LE(start >= limit ? LIMIT_32 : start, 16)
    await write(end)
  } finally {
    await out.close()
  }
}

async function writeFully(file: FileHandle, data: Uint8Array, position: number): Promise<void> {
  let written = 0
  while (written < data.byteLength) {
    const { bytesWritten } = await file.write(data, written, data.byteLength - written, position + written)
    written += bytesWritten
  }
}

// Reading

export interface ArchiveFile {
  /** Path inside the archive as written there, with forward slashes. */
  name: string
  /** Unpacked size in bytes. */
  size: number
  packed: number
  method: number
  crc: number
  /** Where its local header starts. */
  offset: number
  encrypted: boolean
}

/** Upper half of the old IBM character set: names in zips without the UTF-8 mark. */
const CP437 =
  'ÇüéâäàåçêëèïîìÄÅÉæÆôöòûùÿÖÜ¢£¥₧ƒáíóúñÑªº¿⌐¬½¼¡«»░▒▓│┤╡╢╖╕╣║╗╝╜╛┐└┴┬├─┼╞╟╚╔╩╦╠═╬╧╨╤╥╙╘╒╓╫╪┘┌█▄▌▐▀αßΓπΣσµτΦΘΩδ∞φε∩≡±≥≤⌠⌡÷≈°∙·√ⁿ²■\u00a0'

function entryName(bytes: Buffer, utf8: boolean): string {
  let name: string
  try {
    // Several programs write UTF-8 names without saying so.
    name = new TextDecoder('utf-8', { fatal: !utf8 }).decode(bytes)
  } catch {
    name = Array.from(bytes, (b) => (b < 128 ? String.fromCharCode(b) : CP437[b - 128])).join('')
  }
  return name.replace(/\\/g, '/')
}

async function readAt(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const out = Buffer.alloc(length)
  let read = 0
  while (read < length) {
    const { bytesRead } = await file.read(out, read, length - read, position + read)
    if (bytesRead === 0) throw new Error('the zip file is damaged or incomplete')
    read += bytesRead
  }
  return out
}

/** The files in a zip (folders left out). */
export async function listArchive(path: string): Promise<ArchiveFile[]> {
  const file = await open(path, 'r')
  try {
    const { size } = await file.stat()
    if (size < 22) throw new Error('not a zip file')
    const tailStart = Math.max(0, size - 22 - LIMIT_16)
    const tail = await readAt(file, tailStart, size - tailStart)
    let end = -1
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) <= tail.length) {
        end = i
        break
      }
    }
    if (end < 0) throw new Error('not a zip file, or not downloaded completely')
    let count = tail.readUInt16LE(end + 10)
    let length = tail.readUInt32LE(end + 12)
    let start = tail.readUInt32LE(end + 16)
    const locatorAt = tailStart + end - 20
    if (locatorAt >= 0) {
      const locator = await readAt(file, locatorAt, 20)
      if (locator.readUInt32LE(0) === 0x07064b50) {
        const end64 = await readAt(file, Number(locator.readBigUInt64LE(8)), 56)
        if (end64.readUInt32LE(0) !== 0x06064b50) throw new Error('the zip file is damaged')
        count = Number(end64.readBigUInt64LE(32))
        length = Number(end64.readBigUInt64LE(40))
        start = Number(end64.readBigUInt64LE(48))
      }
    }
    if (length > MAX_DIRECTORY || start + length > size) throw new Error('the zip file is damaged or incomplete')

    const directory = await readAt(file, start, length)
    const files: ArchiveFile[] = []
    let at = 0
    for (let i = 0; i < count; i++) {
      if (at + 46 > directory.length || directory.readUInt32LE(at) !== 0x02014b50) throw new Error('the zip file is damaged')
      const flags = directory.readUInt16LE(at + 8)
      const nameEnd = at + 46 + directory.readUInt16LE(at + 28)
      const extraEnd = nameEnd + directory.readUInt16LE(at + 30)
      const entry: ArchiveFile = {
        name: entryName(directory.subarray(at + 46, nameEnd), (flags & 0x0800) !== 0),
        size: directory.readUInt32LE(at + 24),
        packed: directory.readUInt32LE(at + 20),
        method: directory.readUInt16LE(at + 10),
        crc: directory.readUInt32LE(at + 16),
        offset: directory.readUInt32LE(at + 42),
        encrypted: (flags & 1) !== 0
      }
      // Zip64: the values that did not fit, in this order.
      for (let x = nameEnd; x + 4 <= extraEnd; x += 4 + directory.readUInt16LE(x + 2)) {
        if (directory.readUInt16LE(x) !== 1) continue
        let v = x + 4
        const next = (): number => {
          const value = Number(directory.readBigUInt64LE(v))
          v += 8
          return value
        }
        if (entry.size === LIMIT_32) entry.size = next()
        if (entry.packed === LIMIT_32) entry.packed = next()
        if (entry.offset === LIMIT_32) entry.offset = next()
        break
      }
      if (!entry.name.endsWith('/')) files.push(entry)
      at = extraEnd + directory.readUInt16LE(at + 32)
    }
    return files
  } finally {
    await file.close()
  }
}

/**
 * Where an entry goes below the folder it is unpacked into, as folder and file
 * names; null for entries left out: system leftovers, and names that would
 * leave the folder.
 */
export function entryParts(name: string): string[] | null {
  const parts = name.split('/').filter((p) => p !== '' && p !== '.')
  if (parts.length === 0 || parts.includes('..')) return null
  if (parts[0] === '__MACOSX' || /^(\.DS_Store|Thumbs\.db|desktop\.ini)$/i.test(parts[parts.length - 1])) return null
  return parts.map(portableName)
}

/**
 * Unpacks files into `dir` (a new folder: it is deleted again when this
 * fails or is cancelled). `strip` leading folders are left out.
 */
export async function extractArchive(
  path: string,
  dir: string,
  files: readonly ArchiveFile[],
  strip = 0,
  onProgress: (bytes: number) => void = () => undefined,
  signal?: AbortSignal
): Promise<void> {
  const total = files.reduce((sum, f) => sum + f.size, 0)
  await mkdir(dir, { recursive: true })
  const archive = await open(path, 'r')
  try {
    const space = await statfs(dir).catch(() => null)
    if (space && space.bavail * space.bsize < total) throw new Error(`not enough free space: ${formatBytes(total)} needed`)
    const { size: archiveSize } = await stat(path)
    let done = 0
    for (const f of files) {
      if (signal?.aborted) throw new ArchiveCancelled()
      const parts = entryParts(f.name)?.slice(strip)
      if (!parts?.length) continue
      if (f.encrypted) throw new Error('the zip is protected with a password: unpack it with another program, then open the .boar file inside')
      if (f.method !== 0 && f.method !== 8)
        throw new Error('the zip uses a compression Boar does not read: unpack it with another program, then open the .boar file inside')
      const target = join(dir, ...parts)
      await mkdir(dirname(target), { recursive: true })
      const local = await readAt(archive, f.offset, 30)
      if (local.readUInt32LE(0) !== 0x04034b50) throw new Error('the zip file is damaged')
      const start = f.offset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28)
      if (start + f.packed > archiveSize) throw new Error('the zip file is damaged or incomplete')

      let crc = 0
      let size = 0
      const check = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          size += chunk.length
          // Never more than the list says (the free space was checked against that).
          if (size > f.size) return callback(new Error('the zip file is damaged'))
          crc = crc32(chunk, crc)
          done += chunk.length
          onProgress(done)
          callback(null, chunk)
        }
      })
      const source = f.packed > 0 ? createReadStream(path, { start, end: start + f.packed - 1, highWaterMark: 1024 * 1024 }) : Readable.from([])
      const sink = createWriteStream(target)
      if (f.method === 8) await pipeline(source, createInflateRaw(), check, sink, { signal })
      else await pipeline(source, check, sink, { signal })
      if (size !== f.size || crc !== f.crc) throw new Error(`${f.name} is damaged in the zip file`)
    }
  } catch (err) {
    await archive.close()
    await rm(dir, { recursive: true, force: true }).catch(() => undefined)
    throw signal?.aborted ? new ArchiveCancelled() : err
  }
  await archive.close()
}
