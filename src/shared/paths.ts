// File names and paths of projects that travel between systems, used by the
// main process (looking for media, zip files) and by the editor.

/** Folder and file names of a path from any system (a project may come from another one). */
export const pathParts = (path: string): string[] => path.split(/[\\/]+/).filter(Boolean)

export const baseName = (path: string): string => pathParts(path).at(-1) ?? ''

/** The path up to its last name, as written ("C:\Videos" of "C:\Videos\clip.mp4"); '' for a bare name. */
export const folderOf = (path: string): string => path.replace(/[\\/]*[^\\/]*$/, '')

/** A file or folder name every system accepts. */
export function portableName(name: string): string {
  const clean = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '') || '_'
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(clean) ? `_${clean}` : clean
}

/** Names compare without case and accent encoding (macOS splits accents), as unpacked zips write them. */
export const nameKey = (name: string): string => portableName(name.normalize('NFC')).toLowerCase()

/** The same for every way of writing a path: Windows takes both slashes and any case. */
export const pathKey = (path: string): string => (/^([a-z]:|\\\\)/i.test(path) ? path.replace(/\\/g, '/').toLowerCase() : path)

/** How many names two paths share at the end: 1 = the file name, 2 = its folder too... */
export function commonTail(a: string, b: string): number {
  const x = pathParts(a)
  const y = pathParts(b)
  let n = 0
  while (n < x.length && n < y.length && nameKey(x[x.length - 1 - n]) === nameKey(y[y.length - 1 - n])) n++
  return n
}
