import { describe, expect, test } from 'vitest'
import { onFuseBlock } from '../src/main/slowDisk'

const mounts = [
  '/dev/nvme0n1p3 / ext4 rw,relatime 0 0',
  '/dev/nvme0n1p4 /home ext4 rw,relatime 0 0',
  'gvfsd-fuse /run/user/1000/gvfs fuse.gvfsd-fuse rw,nosuid,nodev 0 0',
  '/dev/sda1 /run/media/me/My\\040Disk fuseblk rw,nosuid,nodev 0 0',
  '/dev/sdb1 /home/me/windows fuseblk rw 0 0',
  '/dev/sdc1 /home/me/windows/linux ext4 rw 0 0',
  '/dev/sdd1 /run/media/a fuseblk rw 0 0',
  ''
].join('\n')

describe('onFuseBlock', () => {
  test('an NTFS disk with a space in its name', () => {
    expect(onFuseBlock(mounts, '/run/media/me/My Disk/Videos/out.mp4')).toBe(true)
  })

  test('a file in /home on ext4', () => {
    expect(onFuseBlock(mounts, '/home/me/out.mp4')).toBe(false)
  })

  test('the innermost mount counts', () => {
    expect(onFuseBlock(mounts, '/home/me/windows/out.mp4')).toBe(true)
    expect(onFuseBlock(mounts, '/home/me/windows/linux/out.mp4')).toBe(false)
  })

  test('a mount point is not a mere prefix of the name', () => {
    expect(onFuseBlock(mounts, '/run/media/a/out.mp4')).toBe(true)
    expect(onFuseBlock(mounts, '/run/media/ab/out.mp4')).toBe(false)
  })

  test('other FUSE file systems do not count', () => {
    expect(onFuseBlock(mounts, '/run/user/1000/gvfs/out.mp4')).toBe(false)
  })

  test('a later mount on the same point covers the earlier one', () => {
    expect(onFuseBlock(`${mounts}tmpfs /run/media/a tmpfs rw 0 0\n`, '/run/media/a/out.mp4')).toBe(false)
  })

  test('no mounts', () => {
    expect(onFuseBlock('', '/home/me/out.mp4')).toBe(false)
  })
})
