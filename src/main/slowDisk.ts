// Which disks are slow to write to. On Linux, ntfs-3g writes slowly, and a
// render waited for every block: for those the renderer keeps a few blocks queued.

import { readFile } from 'node:fs/promises'

/** The mount table writes space, tab, newline and backslash as \040 and such. */
const unescapeMount = (text: string): string =>
  text.replace(/\\([0-7]{3})/g, (_match, code: string) => String.fromCharCode(parseInt(code, 8)))

/** Whether `path` is on a 'fuseblk' mount. `mounts` is the text of /proc/self/mounts. */
export function onFuseBlock(mounts: string, path: string): boolean {
  let longest = -1
  let type = ''
  for (const line of mounts.split('\n')) {
    const fields = line.split(' ')
    if (fields.length < 3) continue
    const point = unescapeMount(fields[1])
    if (path !== point && !path.startsWith(point === '/' ? '/' : `${point}/`)) continue
    // The same mount point again covers the earlier one.
    if (point.length >= longest) {
      longest = point.length
      type = fields[2]
    }
  }
  return type === 'fuseblk'
}

export async function slowToWrite(path: string): Promise<boolean> {
  if (process.platform !== 'linux') return false
  try {
    return onFuseBlock(await readFile('/proc/self/mounts', 'utf8'), path)
  } catch {
    return false
  }
}
