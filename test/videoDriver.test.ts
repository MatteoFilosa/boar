import { describe, expect, test } from 'vitest'
import { installCommand, withFeatures } from '../src/main/videoDriver'

describe('installCommand', () => {
  const program = (osRelease: string): string | undefined => installCommand(osRelease)?.join(' ')

  test('Fedora and its derivatives', () => {
    expect(program('NAME="Fedora Linux"\nID=fedora\n')).toBe('/usr/bin/dnf install -y libva-nvidia-driver')
    expect(program('ID=nobara\nID_LIKE="rhel centos fedora"\n')).toBe('/usr/bin/dnf install -y libva-nvidia-driver')
  })

  test('Debian and its derivatives', () => {
    expect(program('PRETTY_NAME="Debian GNU/Linux 13 (trixie)"\nID=debian\n')).toBe('/usr/bin/apt-get install -y nvidia-vaapi-driver')
    expect(program('ID=linuxmint\nID_LIKE="ubuntu debian"\n')).toBe('/usr/bin/apt-get install -y nvidia-vaapi-driver')
  })

  test('Arch', () => {
    expect(program('ID=arch\n')).toBe('/usr/bin/pacman -S --noconfirm --needed libva-nvidia-driver')
  })

  test('a system it does not know', () => {
    expect(program('ID=opensuse-tumbleweed\nID_LIKE="opensuse suse"\n')).toBeUndefined()
    expect(program('')).toBeUndefined()
  })
})

describe('withFeatures', () => {
  test('keeps the features asked for on the command line', () => {
    expect(withFeatures('')).toBe('AcceleratedVideoDecodeLinuxGL,VaapiOnNvidiaGPUs')
    expect(withFeatures('Vulkan,VaapiOnNvidiaGPUs')).toBe('Vulkan,VaapiOnNvidiaGPUs,AcceleratedVideoDecodeLinuxGL')
  })
})
