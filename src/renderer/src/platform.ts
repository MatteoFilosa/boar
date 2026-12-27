import type { Transcript } from './core/captions'
import type { EventClipboard } from './core/clipboard'
import type { Flicks } from './core/time'

/**
 * What a drag between editor windows carries: a Project Media drag id
 * ('path:…', 'text:…', 'fx:…' work in any window) or 'clip' with events or
 * files of the source project, and the length the drop preview shows.
 */
export interface WindowDragItem {
  id: string
  clip?: EventClipboard
  length: Flicks
  /** Events: the grabbed event's track in the clipboard, which goes to the track under the pointer. */
  anchorTrackId?: string
  /** Events: from their earliest start to the point grabbed (they land that much before the pointer). */
  grab?: Flicks
}

/** API exposed by src/preload/index.ts. Absent when the UI runs in a plain browser. */
export interface BoarBridge {
  platform: string
  pathForFile(file: File): string
  /** Zoom of the whole interface (1 = 100%). */
  setZoomFactor(factor: number): void
  /** Shows a save dialog; only paths returned here can be written. */
  pickExportPath(suggestedName: string): Promise<string | null>
  /** Whether writing to a chosen path is slow (NTFS through ntfs-3g on Linux). */
  slowDisk(path: string): Promise<boolean>
  openFile(path: string): Promise<number>
  writeFile(id: number, position: number, data: Uint8Array): Promise<void>
  closeFile(id: number): Promise<void>
  discardFile(path: string): Promise<void>
  revealFile(path: string): Promise<void>
  /** Writes a project, asking for a path when there is none (or saveAs). Null if cancelled. */
  saveProject(json: string, currentPath: string | null, saveAs: boolean): Promise<string | null>
  /** The project the user picked, or a zip file to unpack (unpackProject). Null if cancelled. */
  openProject(): Promise<OpenedProject | { archive: string } | null>
  /** Asks where to unpack a zip the user opened and reads the project in it. Null if cancelled. Progress: onPortableProgress. */
  unpackProject(archive: string): Promise<OpenedProject | null>
  /** Asks where to save, then writes a zip with the project and its media (name inside it, path on disk). Null if cancelled. */
  packProject(name: string, json: string, files: PackedFile[], projectPath: string | null): Promise<{ path: string; size: number } | null>
  /** Sizes of files on disk; null for the ones that are not there. */
  mediaSizes(paths: string[]): Promise<(number | null)[]>
  /** The user points at the file of a media item; `found`: `others` that moved along with it. */
  chooseMediaFile(
    wanted: WantedMedia,
    others: WantedMedia[],
    extensions: string[],
    projectPath: string | null,
    /** The file is there: another one takes its place. */
    replace: boolean
  ): Promise<{ path: string; size: number; found: Record<string, FoundMedia> } | null>
  /** The user points at a folder to look for media in (subfolders too); `others` are found when they moved along. */
  chooseMediaFolder(wanted: WantedMedia[], others: WantedMedia[], projectPath: string | null): Promise<(MediaSearch & { folder: string }) | null>
  /** The same search in a folder an agent named. */
  searchMediaFolder(folder: string, wanted: WantedMedia[]): Promise<MediaSearch>
  /** Stops packing, unpacking or searching. */
  cancelPortable(): Promise<void>
  onPortableProgress(callback: (progress: PortableProgress) => void): () => void
  /** Writes a theme file where the user picks. Null if cancelled. */
  saveTheme(json: string, name: string): Promise<string | null>
  /** The project this window was opened for, by the file manager or at start (taken once). */
  takeLaunchProject(): Promise<OpenedProject | null>
  /** Opens another editor window (same process, shared settings). */
  newWindow(): void
  /** Reads a .boar file dropped on the window (a zip file comes back to be unpacked). */
  openDroppedProject(path: string): Promise<OpenedProject | { archive: string }>
  /** File › Open Recent, newest first (src/main/recent.ts). */
  recentProjects(): Promise<{ path: string; missing: boolean }[]>
  /** Reads a project on the recent list. */
  openRecentProject(path: string): Promise<OpenedProject>
  clearRecentProjects(): Promise<void>
  /**
   * Starts this page's autosave session and offers the copy a crash left behind
   * (the main process asks the user); null when there is none or it was declined.
   */
  recoverAutosave(): Promise<{ path: string | null; json: string; savedAt: number; media: ResolvedMedia | null } | null>
  /** Keeps a copy of the project with unsaved changes for crash recovery (src/main/autosave.ts). */
  writeAutosave(json: string, projectPath: string | null): Promise<void>
  /** Nothing unsaved any more: deletes the copy. */
  clearAutosave(): Promise<void>
  /** Called when the file manager sends a project to this window (it shows an empty untitled one). */
  onLaunchProject(callback: () => void): () => void
  captionsStatus(): Promise<CaptionStatus>
  downloadModel(id: string): Promise<void>
  /**
   * The bundled speech engine: start it, stream 16-bit 16 kHz mono samples,
   * then get phrases and token-level times (see engine/transcribe.ts).
   */
  startTranscription(request: TranscribeRequest): Promise<number>
  sendTranscriptionAudio(id: number, data: Uint8Array): Promise<void>
  finishTranscription(id: number): Promise<Transcript>
  cancelTranscription(id: number): Promise<void>
  onCaptionProgress(callback: (progress: CaptionProgress) => void): () => void
  /** System and app versions for problem reports (Help › Report a Problem). */
  systemInfo(): Promise<SystemInfo>
  /** A line for the problem log (src/main/log.ts). */
  log(level: 'info' | 'warn' | 'error', message: string): void
  /** The end of the problem log, for Help › Problem Log. */
  readLog(): Promise<{ text: string; path: string }>
  revealLog(): Promise<void>
  /** Why the last session or this page ended badly (taken once); null when nothing went wrong. */
  takeCrashNotice(): Promise<string | null>
  /** Problems the main process sees while Boar runs (the graphics process stopped). */
  onProblem(callback: (message: string) => void): () => void
  /** Bytes of a bundled file:// asset (packaged app). */
  readAsset(url: string): Promise<Uint8Array>
  /** Proxies of slow-to-seek videos, kept by the main process (path of the source file). */
  findProxy(source: string): Promise<string | null>
  createProxy(source: string): Promise<number>
  writeProxy(id: number, position: number, data: Uint8Array): Promise<void>
  finishProxy(id: number): Promise<string>
  abortProxy(id: number): Promise<void>
  deleteProxy(source: string): Promise<void>
  /** Reversed copies (Reverse) of a range of a source file in the app's folder, written with writeProxy / finishProxy / abortProxy. */
  findReversed(source: string, range: string, name: string): Promise<string | null>
  createReversed(source: string, range: string, name: string): Promise<number>
  /** Converted copies of camcorder files (media/convert.ts) in the app's folder, written like proxies. */
  findConverted(source: string): Promise<string | null>
  createConverted(source: string): Promise<number>
  /** Starts a voice-over take in the app's Recordings folder (`name` without extension); written with writeProxy, finished with finishProxy (returns its path). */
  createRecording(name: string): Promise<number>
  /** Progress on the taskbar button: 0..1, above 1 indeterminate, below 0 hidden. */
  setProgress(value: number): void
  /** Media library folders picked by the user (Explorer tab). */
  libraryFolders(): Promise<LibraryFolder[]>
  addLibraryFolder(): Promise<string | null>
  removeLibraryFolder(path: string): Promise<void>
  listLibrary(dir: string): Promise<LibraryEntry[]>
  revealInLibrary(path: string): Promise<void>
  /** Writes a new file into a library folder (never overwrites); returns its path. */
  saveToLibrary(dir: string, name: string, ext: string, data: Uint8Array): Promise<string>
  /** Saves the clipboard image as a PNG file; null when the clipboard has no image. */
  clipboardImage(): Promise<string | null>
  /** Puts a PNG image on the system clipboard (Copy Snapshot). */
  copyImage(png: Uint8Array): Promise<void>
  /** Puts plain text on the system clipboard (works while the window is not focused, unlike navigator.clipboard). */
  copyText(text: string): Promise<void>
  /** Writes a dropped file that has no path (dragged out of a web page) to the app's media folder; returns its path. */
  keepMediaFile(name: string, data: Uint8Array): Promise<string>
  /** Caption translation models (src/main/translate.ts): language pairs like 'it-en' and whether they are on disk. */
  translateStatus(): Promise<{ pair: string; sizeMB: number; installed: boolean }[]>
  downloadTranslateModel(pair: string): Promise<void>
  readTranslateModel(pair: string, file: string): Promise<Uint8Array>
  onTranslateProgress(callback: (progress: { pair: string; progress: number }) => void): () => void
  /** Copied events, for every editor window (also replaces an image on the system clipboard). */
  shareEvents(clip: EventClipboard): Promise<void>
  /** Events copied last in any window (null when none). */
  sharedEvents(): Promise<EventClipboard | null>
  onSharedEvents(callback: (clip: EventClipboard) => void): () => void
  /**
   * A drag left this window (`item` on the first call, then null): the main
   * process shows it to the editor window under the pointer.
   */
  dragOutside(item: WindowDragItem | null): void
  /** The pointer came back in or the drag was cancelled. */
  endDragOutside(): void
  /** Released outside the window: true when another editor window took it. */
  dropOutside(): Promise<boolean>
  /** A drag from another window over this one (client coordinates; null when it left). */
  onWindowDrag(callback: (drag: { x: number; y: number; item?: WindowDragItem } | null) => void): () => void
  onWindowDrop(callback: (drop: { x: number; y: number; item: WindowDragItem }) => void): () => void
  youtubeStatus(): Promise<YoutubeStatus>
  installYtDlp(): Promise<void>
  updateYtDlp(): Promise<string>
  downloadYoutube(request: YoutubeRequest): Promise<string>
  cancelYoutube(): Promise<void>
  onYoutubeProgress(callback: (progress: YoutubeProgress) => void): () => void
  /** Requests from AI agents through the MCP server (src/main/mcp.ts). */
  onAgentRequest(callback: (request: AgentRequest) => void): () => void
  agentRespond(id: number, ok: boolean, value: unknown): void
  agentStatus(): Promise<AgentStatus>
  agentSetEnabled(enabled: boolean): Promise<AgentStatus>
  agentNewToken(): Promise<AgentStatus>
  /** Writes Boar.mcpb (the bridge as an MCP bundle) and opens it, or shows it in its folder. */
  agentBundle(open: boolean): Promise<{ path: string; opened: boolean; error: string }>
  /** Latest release on GitHub compared with this version; null when running from the sources. */
  checkUpdate(): Promise<UpdateInfo | null>
  downloadUpdate(): Promise<void>
  cancelUpdate(): Promise<void>
  /** now: install and restart; otherwise when Boar closes. A dmg, deb or rpm is opened instead. */
  installUpdate(now: boolean): Promise<void>
  openUpdatePage(): Promise<void>
  onUpdateProgress(callback: (progress: number) => void): () => void
  /** What an NVIDIA card lacks to decode H.265 on Linux; null when nothing, or on other systems. */
  videoDriver(): Promise<VideoDriver | null>
  /** Installs it with the system's package manager; false when the user closes the password window. */
  installVideoDriver(): Promise<boolean>
  /** Closes Boar (unsaved changes are asked about) and starts it again. */
  restart(): Promise<void>
}

/** Keep in sync with src/main/mediaFinder.ts and src/main/portable.ts. */
export interface WantedMedia {
  id: string
  name: string
  path: string
  /** Bytes; 0 = not known. */
  size: number
  convertedFrom?: string
}

export interface FoundMedia {
  path: string
  size: number
  /** Same name, but not the size the project remembers. */
  otherSize?: boolean
  /** The camcorder file itself, not the copy made of it. */
  original?: boolean
}

export interface MediaSearch {
  found: Record<string, FoundMedia>
  /** Several different files with that name. */
  ambiguous: Record<string, string[]>
}

/** Where the media of a project being opened are. */
export interface ResolvedMedia {
  moved: Record<string, FoundMedia>
  missing: string[]
  sizes: Record<string, number>
}

export interface OpenedProject {
  path: string
  json: string
  media: ResolvedMedia | null
}

export interface PackedFile {
  name: string
  path: string
}

/** Bytes done of packing or unpacking; total 0 while searching (no end known). */
export interface PortableProgress {
  done: number
  total: number
  label: string
}

export interface SystemInfo {
  /** Operating system, version and processor architecture. */
  os: string
  electron: string
  chrome: string
  /** Installed app (false: running from the sources). */
  packaged: boolean
}

/** Keep in sync with src/main/videoDriver.ts. */
export interface VideoDriver {
  state: 'missing' | 'restart'
  command: string | null
}

/** Keep in sync with src/main/updates.ts. */
export interface UpdateInfo {
  current: string
  latest: string
  available: boolean
  page: string
  file: { name: string; size: number } | null
  mode: 'restart' | 'open'
}

export interface AgentRequest {
  id: number
  kind: 'list' | 'call' | 'prompts' | 'prompt'
  payload: unknown
  /** Name of the agent (from its MCP initialize request). */
  client: string
}

export interface AgentStatus {
  enabled: boolean
  listening: boolean
  port: number
  url: string
  token: string
  error: string
  client: string
  bridgePath: string
  bridgeCommand: string
  bridgeEnv: Record<string, string>
  configPath: string
}

export interface LibraryFolder {
  path: string
  name: string
  exists: boolean
}

export interface LibraryEntry {
  name: string
  path: string
  dir: boolean
  size: number
  modified: number
}

export interface YoutubeStatus {
  ytdlp: { path: string; version: string } | null
}

export interface YoutubeRequest {
  url: string
  /** Video with sound (MP4), or the sound alone in its original format. */
  format: 'mp4' | 'audio'
  maxHeight: number
  folder: string
}

export interface YoutubeProgress {
  phase: 'install' | 'download' | 'convert'
  progress: number
  text: string
}

export interface WhisperModelInfo {
  id: string
  file: string
  sizeMB: number
  note: string
  installed: boolean
}

export interface CaptionStatus {
  /** The speech engine is bundled with this build. */
  engine: boolean
  models: WhisperModelInfo[]
}

export interface TranscribeRequest {
  model: string
  language: string
  /** Number of samples that will be sent. */
  samples: number
}

export interface CaptionProgress {
  /** prepare: reading the sound; transcribe: the speech engine at work. */
  phase: 'download' | 'prepare' | 'transcribe'
  progress: number
}

/** Scheme served by the main process for media of opened projects (see src/main/media-protocol.ts). */
export const mediaPathUrl = (path: string): string => `boar-media://local/${encodeURIComponent(path)}`

declare global {
  /** package.json version, set by Vite. */
  const __APP_VERSION__: string
  interface Window {
    boar?: BoarBridge
    /** Set once the UI has mounted; read by the Electron smoke test. */
    __boarReady?: boolean
    /** Name of the project when it has unsaved changes, else null; read by the main process before closing. */
    __boarUnsaved?: string | null
    /** True while the window shows an empty untitled project: the main process opens projects from the file manager in it. */
    __boarIdle?: boolean
    /** Saves the project (asking for a path if it has none); false if cancelled. */
    __boarSave?: () => Promise<boolean>
    /** Renders a project made of generated media and compares it with the expected output (smoke test). */
    __boarRenderCheck?: (codec?: 'avc' | 'vp9', audioCodec?: 'aac' | 'opus') => Promise<import('./renderCheck').RenderCheckResult>
  }
}

export const bridge: BoarBridge | null = window.boar ?? null
export const isElectron = bridge !== null
export const isMac = bridge ? bridge.platform === 'darwin' : /Mac/.test(navigator.platform)
/** Modifier names for help texts: Cmd and Option on a Mac. */
export const MOD = isMac ? '⌘' : 'Ctrl'
export const ALT = isMac ? '⌥' : 'Alt'
