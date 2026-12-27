// H.265 on Linux. Chromium cannot decode it by itself: it asks the graphics
// card, through VA-API. NVIDIA cards need a driver for that, which most systems
// do not install, and a Chromium feature that is off. Boar turns the feature on
// when the driver is there, and offers to install it when it is missing.

import type { CommandLine } from 'electron'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

/** Keep in sync with src/renderer/src/platform.ts. */
export interface VideoDriver {
  /** missing: not installed; restart: installed after Boar started. */
  state: 'missing' | 'restart'
  /** What installs it, to show or to type in a terminal; null when Boar does not know this system. */
  command: string | null
}

const FEATURES = ['AcceleratedVideoDecodeLinuxGL', 'VaapiOnNvidiaGPUs']
/**
 * The other formats stay on the processor, which decodes them all: through this
 * driver (0.0.18 and 0.0.19) a few AV1 frames in a thousand come out wrong.
 */
const ON_PROCESSOR = ['h264', 'vp8', 'vp9', 'av1'].map((codec) => `disable_accelerated_${codec}_decode`)
/** Of the 64-bit driver: Fedora and Arch, then Debian and Ubuntu. */
const DRIVERS = ['/usr/lib64/dri/nvidia_drv_video.so', '/usr/lib/x86_64-linux-gnu/dri/nvidia_drv_video.so']

/** NVIDIA's own kernel driver is running (with nouveau, Mesa decodes). */
const hasNvidia = (): boolean => process.platform === 'linux' && existsSync('/proc/driver/nvidia/version')
const hasDriver = (): boolean => DRIVERS.some((path) => existsSync(path))

/** `value` of --enable-features with ours added. */
export function withFeatures(value: string): string {
  const list = value.split(',').filter(Boolean)
  return [...list, ...FEATURES.filter((feature) => !list.includes(feature))].join(',')
}

/** The command that installs the driver on the system described by `osRelease` (the text of /etc/os-release). */
export function installCommand(osRelease: string): string[] | null {
  const field = (name: string): string => new RegExp(`^${name}=(.*)$`, 'm').exec(osRelease)?.[1].replace(/["']/g, '') ?? ''
  const systems = `${field('ID')} ${field('ID_LIKE')}`.split(/\s+/)
  if (systems.includes('fedora')) return ['/usr/bin/dnf', 'install', '-y', 'libva-nvidia-driver']
  if (systems.includes('debian') || systems.includes('ubuntu')) return ['/usr/bin/apt-get', 'install', '-y', 'nvidia-vaapi-driver']
  if (systems.includes('arch')) return ['/usr/bin/pacman', '-S', '--noconfirm', '--needed', 'libva-nvidia-driver']
  return null
}

function systemCommand(): string[] | null {
  // Read-only systems (Silverblue, Bazzite) do not take packages this way.
  if (existsSync('/run/ostree-booted')) return null
  try {
    const command = installCommand(readFileSync('/etc/os-release', 'utf8'))
    return command && existsSync(command[0]) ? command : null
  } catch {
    return null
  }
}

let active = false

/** Before the app is ready. */
export function enableVideoDriver(commandLine: CommandLine): void {
  if (!hasNvidia() || !hasDriver()) return
  commandLine.appendSwitch('enable-features', withFeatures(commandLine.getSwitchValue('enable-features')))
  for (const name of ON_PROCESSOR) commandLine.appendSwitch(name)
  active = true
}

/** What is left to do to decode H.265 on this NVIDIA card; null when there is nothing, or no such card. */
export function videoDriver(): VideoDriver | null {
  if (!hasNvidia() || active) return null
  if (hasDriver()) return { state: 'restart', command: null }
  const command = systemCommand()
  return { state: 'missing', command: command && `sudo ${command[0].split('/').pop()} ${command.slice(1).join(' ')}` }
}

let installing: Promise<boolean> | null = null

/** Installs it with the system's package manager, which asks for the password; false when the user closes that window. */
export function installVideoDriver(): Promise<boolean> {
  installing ??= runInstall().finally(() => (installing = null))
  return installing
}

async function runInstall(): Promise<boolean> {
  const command = systemCommand()
  if (!command) throw new Error('Boar does not know how to install packages on this system')
  let output = ''
  const code = await new Promise<number | null>((resolve, reject) => {
    const child = spawn('/usr/bin/pkexec', command, { stdio: ['ignore', 'pipe', 'pipe'] })
    const keep = (data: Buffer): void => {
      output = (output + data.toString()).slice(-4000)
    }
    child.stdout.on('data', keep)
    child.stderr.on('data', keep)
    child.on('error', reject)
    child.on('close', resolve)
  })
  // pkexec: 126 when the password window was closed.
  if (code === 126) return false
  if (code !== 0) throw new Error(output.trim().split('\n').slice(-4).join('\n') || `The package manager stopped with code ${code}`)
  if (!hasDriver()) throw new Error('The package is installed, but the driver is not where Boar looks for it')
  return true
}
