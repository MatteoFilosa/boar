import { afterEach, beforeEach, describe, expect, test } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { type WantedMedia, findMoved, movedPath, relativeMediaPath, resolveMedia, searchMedia } from '../src/main/mediaFinder'
import { commonTail, folderOf, portableName } from '../src/shared/paths'
import { packProject, parseProject } from '@/core/projectFile'
import { canReplace, eventsPastEnd, missingInRange, missingMatch, missingMedia, placeSaved, relinkPatch } from '@/core/relink'
import { hasUnsavedChanges, mediaKey, useEditor } from '@/core/store'
import { clip, load, media, project, s, state, track } from './helpers'

let dir = ''
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'boar-relink-'))
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** Writes a file of `size` bytes below the test folder. */
function file(path: string, size: number): string {
  const full = join(dir, ...path.split('/'))
  mkdirSync(dirname(full), { recursive: true })
  writeFileSync(full, Buffer.alloc(size))
  return full
}
const want = (id: string, path: string, size = 0, patch: Partial<WantedMedia> = {}): WantedMedia => ({
  id,
  name: path.split(/[\\/]/).at(-1) as string,
  path,
  size,
  ...patch
})

describe('paths from another PC', () => {
  test('names shared at the end, whatever the system', () => {
    expect(commonTail('C:\\Users\\a\\takes\\clip.mp4', '/home/b/Takes/CLIP.mp4')).toBe(2)
    expect(commonTail('C:/a/x.mp4', 'D:/b/y.mp4')).toBe(0)
    expect(folderOf('C:\\Users\\a\\clip.mp4')).toBe('C:\\Users\\a')
    expect(folderOf('clip.mp4')).toBe('')
  })

  test('names every system accepts', () => {
    expect(portableName('what: "this"?.mp4')).toBe('what_ _this__.mp4')
    expect(portableName('nul.txt')).toBe('_nul.txt')
    expect(portableName('dots...')).toBe('dots')
  })

  test('where a file went when its folders moved together', () => {
    const to = join(dir, 'Trip', 'video', 'a.mp4')
    expect(movedPath('C:\\Trip\\video\\a.mp4', to, 'C:\\Trip\\sound\\b.wav')).toBe(join(dir, 'Trip', 'sound', 'b.wav'))
    expect(movedPath('C:\\Trip\\video\\a.mp4', join(dir, 'a.mp4'), 'C:\\Trip\\video\\b.mp4')).toBe(join(dir, 'b.mp4'))
    expect(movedPath('C:\\Trip\\video\\a.mp4', join(dir, 'a.mp4'), 'E:\\other\\b.mp4')).toBeNull()
  })

  test('the path from the project file', () => {
    expect(relativeMediaPath(join(dir, 'p.boar'), join(dir, 'Media', 'a.mp4'))).toBe('Media/a.mp4')
    expect(relativeMediaPath(join(dir, 'p', 'p.boar'), join(dir, 'a.mp4'))).toBe('../a.mp4')
    expect(relativeMediaPath(join(dir, 'p.boar'), '')).toBeUndefined()
  })
})

describe('looking for media in a folder', () => {
  test('same name in two folders: the folder it was in decides', async () => {
    const wide = file('new/video/wide/clip.mp4', 10)
    const tall = file('new/video/tall/clip.mp4', 20)
    const { found, ambiguous } = await searchMedia(dir, [want('a', 'C:/v/video/wide/clip.mp4'), want('b', 'C:/v/video/tall/clip.mp4')])
    expect(found).toEqual({ a: { path: wide, size: 10 }, b: { path: tall, size: 20 } })
    expect(ambiguous).toEqual({})
  })

  test('a known size decides; a file of another size says so', async () => {
    file('one/clip.mp4', 10)
    const right = file('two/clip.mp4', 20)
    const only = file('two/other.mp4', 5)
    const { found } = await searchMedia(dir, [want('a', 'C:/x/clip.mp4', 20), want('b', 'C:/x/other.mp4', 7)])
    expect(found).toEqual({ a: { path: right, size: 20 }, b: { path: only, size: 5, otherSize: true } })
  })

  test('different files nothing tells apart are left to the user', async () => {
    const one = file('one/clip.mp4', 10)
    const two = file('two/clip.mp4', 20)
    const { found, ambiguous } = await searchMedia(dir, [want('a', 'C:/x/clip.mp4')])
    expect(found).toEqual({})
    expect(ambiguous.a.toSorted()).toEqual([one, two])
  })

  test('a camcorder file is found when the copy made of it is not', async () => {
    const tape = file('M2U1.MPG', 300)
    const { found } = await searchMedia(dir, [want('a', 'C:/Converted Media/1/M2U1.mp4', 300, { name: 'M2U1.MPG', convertedFrom: 'C:/cam/M2U1.MPG' })])
    expect(found).toEqual({ a: { path: tape, size: 300, original: true } })
  })

  test('one file found brings the ones that moved with it', async () => {
    const a = file('Trip/video/a.mp4', 10)
    const b = file('Trip/sound/b.wav', 20)
    file('Trip/sound/c.wav', 21)
    const found = await findMoved(want('a', 'C:/Trip/video/a.mp4'), a, [want('b', 'C:/Trip/sound/b.wav', 20), want('c', 'C:/Trip/sound/c.wav', 99), want('d', 'C:/Trip/d.wav')])
    expect(found).toEqual({ b: { path: b, size: 20 } })
  })
})

describe('opening a project from another PC', () => {
  test('files put together in one folder beside the project are found', async () => {
    // As a friend packs it by hand: media of several folders next to the project file.
    const voice = file('Video/Voce 1.m4a', 30)
    const typing = file('Video/Typing [x].m4a', 40)
    const result = await resolveMedia(join(dir, 'Video', 'p.boar'), [
      want('v', 'C:\\Users\\someone\\Desktop\\Voce 1.m4a', 30),
      want('t', 'C:\\Users\\someone\\Downloads\\Typing [x].m4a'),
      want('p', 'C:\\Users\\someone\\AppData\\Roaming\\Boar\\Pasted Media\\Pasted.png')
    ])
    expect(result.moved).toEqual({ v: { path: voice, size: 30 }, t: { path: typing, size: 40 } })
    expect(result.missing).toEqual(['p'])
  })

  test('a file of another size is not taken without asking', async () => {
    file('Video/a.mp4', 31)
    const result = await resolveMedia(join(dir, 'Video', 'p.boar'), [want('a', 'C:\\x\\a.mp4', 30)])
    expect(result.moved).toEqual({})
    expect(result.missing).toEqual(['a'])
  })

  test('the copy inside the project folder wins, files still in place stay', async () => {
    const old = file('old/Media/a.mp4', 10)
    const copy = file('new/Media/a.mp4', 10)
    const apart = file('apart/b.mp4', 10)
    const result = await resolveMedia(join(dir, 'new', 'p.boar'), [
      want('a', old, 10, { relativePath: 'Media/a.mp4' }),
      want('b', apart, 10, { relativePath: '../nowhere/b.mp4' })
    ])
    expect(result.moved).toEqual({ a: { path: copy, size: 10 } })
    expect(result.missing).toEqual([])
    expect(result.sizes).toEqual({ a: 10, b: 10 })
  })

  test('a file that is there is used at its new place, and its size filled in', () => {
    const saved = { id: 'a', name: 'a.mp4', kind: 'video' as const, path: 'C:/x/a.mp4', size: 0 }
    expect(placeSaved(saved, { moved: { a: { path: '/new/a.mp4', size: 12 } }, missing: [], sizes: { a: 12 } })).toEqual({ ...saved, path: '/new/a.mp4', size: 12 })
    const converted = { ...saved, path: 'C:/Converted/a.mp4', convertedFrom: 'C:/cam/a.mpg' }
    expect(placeSaved(converted, { moved: { a: { path: '/cam/a.mpg', size: 9, original: true } }, missing: [], sizes: {} })).not.toHaveProperty('convertedFrom')
  })
})

describe('a project packed with its media', () => {
  const p = project([track('v')], [clip('1', 'v', 0, 4, { mediaId: 'a' }), clip('2', 'v', 4, 4, { mediaId: 'b' }), clip('3', 'v', 8, 4, { mediaId: 'gone' })])
  const files = [
    media('a', { name: 'clip.mp4', path: 'C:\\one\\clip.mp4' }),
    media('b', { name: 'clip.mp4', path: 'D:/two/Clip.mp4' }),
    media('same', { name: 'clip.mp4', path: 'c:/one/clip.mp4' }),
    media('tape', { name: 'tape.mpg', path: '/conv/tape.mp4', convertedFrom: '/home/someone/cam/tape.mpg' }),
    media('gone', { name: 'gone.mp4', status: 'error', missing: true })
  ]

  test('media get one name each, and no path of this PC', () => {
    const pack = packProject(p, files)
    expect(pack.files).toEqual([
      { name: 'Media/clip.mp4', path: 'C:\\one\\clip.mp4' },
      { name: 'Media/Clip (2).mp4', path: 'D:/two/Clip.mp4' },
      { name: 'Media/tape.mp4', path: '/conv/tape.mp4' }
    ])
    expect(pack.leftOut).toEqual(['gone.mp4'])
    const back = parseProject(pack.json)
    expect(back.media.map((m) => m.path).slice(0, 4)).toEqual(['Media/clip.mp4', 'Media/Clip (2).mp4', 'Media/clip.mp4', 'Media/tape.mp4'])
    expect(pack.json).not.toContain('someone')
  })

  test('only what the timeline plays', () => {
    expect(packProject(p, files, {}, [], true).files.map((f) => f.name)).toEqual(['Media/clip.mp4', 'Media/Clip (2).mp4'])
  })

  test('unpacked anywhere, every file is found', async () => {
    const pack = packProject(p, files)
    for (const f of pack.files) file(`there/${f.name}`, 5)
    const result = await resolveMedia(join(dir, 'there', 'p.boar'), parseProject(pack.json).media)
    expect(Object.fromEntries(Object.entries(result.moved).map(([id, m]) => [id, m.path]))).toEqual({
      a: join(dir, 'there', 'Media', 'clip.mp4'),
      b: join(dir, 'there', 'Media', 'Clip (2).mp4'),
      same: join(dir, 'there', 'Media', 'clip.mp4'),
      tape: join(dir, 'there', 'Media', 'tape.mp4')
    })
    expect(result.missing).toEqual(['gone'])
  })
})

describe('pointing media at other files', () => {
  test('a new place is a change to save, the copy of a camcorder file is not', () => {
    load(project([track('v')], []), { media: [media('a')] })
    useEditor.setState({ savedMediaKey: mediaKey(state().media) })
    expect(hasUnsavedChanges(state())).toBe(false)
    useEditor.setState({ media: [media('a', { path: '/elsewhere/a.mp4' })] })
    expect(hasUnsavedChanges(state())).toBe(true)
    expect(mediaKey([media('t', { path: '/cam/t.mpg' })])).toBe(mediaKey([media('t', { path: '/conv/t.mp4', convertedFrom: '/cam/t.mpg' })]))
  })

  test('the same file keeps its name and links, another one brings its own', () => {
    const m = media('a', { name: 'My clip', path: 'C:/x/a.mp4', missing: true, proxyUrl: 'old', reverseOf: { mediaId: 'b', start: 0, end: 1 } })
    expect(relinkPatch(m, { path: '/new/a.mp4', size: 5 }, 'url')).toMatchObject({ name: 'My clip', path: '/new/a.mp4', size: 5, url: 'url', status: 'analyzing', missing: undefined, proxyUrl: undefined, reverseOf: m.reverseOf })
    expect(relinkPatch(m, { path: '/new/b.mp4', size: 5 }, 'url')).toMatchObject({ name: 'b.mp4', reverseOf: undefined })
  })

  test('which kinds can take the place of which', () => {
    expect(canReplace('video', 'video')).toBe(true)
    expect(canReplace('audio', 'video')).toBe(true)
    expect(canReplace('video', 'audio')).toBe(false)
    expect(canReplace('image', null)).toBe(false)
  })

  test('clips that reach past the end of a shorter file are counted', () => {
    const p = project([track('v')], [clip('1', 'v', 0, 4, { mediaId: 'a' }), clip('2', 'v', 4, 4, { mediaId: 'a', offsetSeconds: 8 })])
    expect(eventsPastEnd(p, media('a', { duration: s(60) }))).toBe(0)
    expect(eventsPastEnd(p, media('a', { duration: s(10) }))).toBe(1)
    expect(eventsPastEnd(p, media('a', { duration: s(11.95) }))).toBe(0)
  })

  test('missing media: the ones in use first, and the ones a render needs', () => {
    const p = project([track('v')], [clip('1', 'v', 0, 4, { mediaId: 'b' })])
    const list = [media('a', { missing: true }), media('b', { missing: true }), media('c')]
    expect(missingMedia(list, p).map((m) => m.id)).toEqual(['b', 'a'])
    expect(missingInRange(list, p, s(0), s(10)).map((m) => m.id)).toEqual(['b'])
    expect(missingInRange(list, p, s(5), s(10))).toEqual([])
  })

  test('an imported file takes the place of the missing one it is', () => {
    const list = [
      media('here', { name: 'clip.mp4', size: 10 }),
      media('wide', { name: 'clip.mp4', path: 'C:/v/wide/clip.mp4', size: 0, missing: true }),
      media('tall', { name: 'clip.mp4', path: 'C:/v/tall/clip.mp4', size: 0, missing: true }),
      media('big', { name: 'big.mp4', size: 99, missing: true })
    ]
    expect(missingMatch(list, { name: 'clip.mp4', size: 10, path: '/new/tall/clip.mp4' })?.id).toBe('tall')
    expect(missingMatch(list, { name: 'big.mp4', size: 98, path: '/new/big.mp4' })).toBeUndefined()
    expect(missingMatch([list[0]], { name: 'clip.mp4', size: 10, path: '/new/clip.mp4' })).toBeUndefined()
  })
})
