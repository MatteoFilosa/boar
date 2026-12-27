import { contextBridge, ipcRenderer, webFrame, webUtils } from 'electron'

// Keep in sync with BoarBridge in src/renderer/src/platform.ts.
contextBridge.exposeInMainWorld('boar', {
  platform: process.platform,
  pathForFile(file: File): string {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return ''
    }
  },
  setZoomFactor(factor: number): void {
    if (Number.isFinite(factor) && factor >= 0.5 && factor <= 3) webFrame.setZoomFactor(factor)
  },
  pickExportPath: (suggestedName: string): Promise<string | null> => ipcRenderer.invoke('export:pick', suggestedName),
  slowDisk: (path: string): Promise<boolean> => ipcRenderer.invoke('export:slowDisk', path),
  openFile: (path: string): Promise<number> => ipcRenderer.invoke('export:open', path),
  writeFile: (id: number, position: number, data: Uint8Array): Promise<void> =>
    ipcRenderer.invoke('export:write', id, position, data),
  closeFile: (id: number): Promise<void> => ipcRenderer.invoke('export:close', id),
  discardFile: (path: string): Promise<void> => ipcRenderer.invoke('export:discard', path),
  revealFile: (path: string): Promise<void> => ipcRenderer.invoke('shell:reveal', path),
  saveProject: (json: string, currentPath: string | null, saveAs: boolean): Promise<string | null> =>
    ipcRenderer.invoke('project:save', json, currentPath, saveAs),
  openProject: (): Promise<unknown> => ipcRenderer.invoke('project:open'),
  unpackProject: (archive: string): Promise<unknown> => ipcRenderer.invoke('project:unpack', archive),
  packProject: (name: string, json: string, files: unknown, projectPath: string | null): Promise<unknown> =>
    ipcRenderer.invoke('project:pack', name, json, files, projectPath),
  mediaSizes: (paths: string[]): Promise<(number | null)[]> => ipcRenderer.invoke('media:sizes', paths),
  chooseMediaFile: (wanted: unknown, others: unknown, extensions: string[], projectPath: string | null, replace: boolean): Promise<unknown> =>
    ipcRenderer.invoke('media:chooseFile', wanted, others, extensions, projectPath, replace),
  chooseMediaFolder: (wanted: unknown, others: unknown, projectPath: string | null): Promise<unknown> =>
    ipcRenderer.invoke('media:chooseFolder', wanted, others, projectPath),
  searchMediaFolder: (folder: string, wanted: unknown): Promise<unknown> => ipcRenderer.invoke('media:searchFolder', folder, wanted),
  cancelPortable: (): Promise<void> => ipcRenderer.invoke('portable:cancel'),
  onPortableProgress(callback: (progress: unknown) => void): () => void {
    const listener = (_event: unknown, progress: unknown): void => callback(progress)
    ipcRenderer.on('portable:progress', listener)
    return () => ipcRenderer.removeListener('portable:progress', listener)
  },
  saveTheme: (json: string, name: string): Promise<string | null> => ipcRenderer.invoke('theme:save', json, name),
  takeLaunchProject: (): Promise<unknown> => ipcRenderer.invoke('project:takeLaunch'),
  openDroppedProject: (path: string): Promise<unknown> => ipcRenderer.invoke('project:openDropped', path),
  recentProjects: (): Promise<{ path: string; missing: boolean }[]> => ipcRenderer.invoke('project:recent'),
  openRecentProject: (path: string): Promise<unknown> => ipcRenderer.invoke('project:openRecent', path),
  clearRecentProjects: (): Promise<void> => ipcRenderer.invoke('project:clearRecent'),
  recoverAutosave: (): Promise<unknown> => ipcRenderer.invoke('autosave:recover'),
  writeAutosave: (json: string, projectPath: string | null): Promise<void> => ipcRenderer.invoke('autosave:write', json, projectPath),
  clearAutosave: (): Promise<void> => ipcRenderer.invoke('autosave:clear'),
  newWindow: (): void => ipcRenderer.send('app:newWindow'),
  onLaunchProject(callback: () => void): () => void {
    const listener = (): void => callback()
    ipcRenderer.on('project:launch', listener)
    return () => ipcRenderer.removeListener('project:launch', listener)
  },
  captionsStatus: (): Promise<unknown> => ipcRenderer.invoke('captions:status'),
  downloadModel: (id: string): Promise<void> => ipcRenderer.invoke('captions:download', id),
  startTranscription: (request: unknown): Promise<number> => ipcRenderer.invoke('captions:start', request),
  sendTranscriptionAudio: (id: number, data: Uint8Array): Promise<void> => ipcRenderer.invoke('captions:audio', id, data),
  finishTranscription: (id: number): Promise<unknown> => ipcRenderer.invoke('captions:finish', id),
  cancelTranscription: (id: number): Promise<void> => ipcRenderer.invoke('captions:cancel', id),
  onCaptionProgress(callback: (progress: unknown) => void): () => void {
    const listener = (_event: unknown, progress: unknown): void => callback(progress)
    ipcRenderer.on('captions:progress', listener)
    return () => ipcRenderer.removeListener('captions:progress', listener)
  },
  readAsset: (url: string): Promise<Uint8Array> => ipcRenderer.invoke('app:readAsset', url),
  systemInfo: (): Promise<unknown> => ipcRenderer.invoke('app:systemInfo'),
  log: (level: string, message: string): void => ipcRenderer.send('log:write', level, message),
  readLog: (): Promise<unknown> => ipcRenderer.invoke('log:read'),
  revealLog: (): Promise<void> => ipcRenderer.invoke('log:reveal'),
  takeCrashNotice: (): Promise<string | null> => ipcRenderer.invoke('log:crashNotice'),
  onProblem(callback: (message: string) => void): () => void {
    const listener = (_event: unknown, message: string): void => callback(message)
    ipcRenderer.on('log:problem', listener)
    return () => ipcRenderer.removeListener('log:problem', listener)
  },
  findProxy: (source: string): Promise<string | null> => ipcRenderer.invoke('proxy:find', source),
  createProxy: (source: string): Promise<number> => ipcRenderer.invoke('proxy:create', source),
  writeProxy: (id: number, position: number, data: Uint8Array): Promise<void> => ipcRenderer.invoke('proxy:write', id, position, data),
  finishProxy: (id: number): Promise<string> => ipcRenderer.invoke('proxy:finish', id),
  abortProxy: (id: number): Promise<void> => ipcRenderer.invoke('proxy:abort', id),
  deleteProxy: (source: string): Promise<void> => ipcRenderer.invoke('proxy:delete', source),
  findReversed: (source: string, range: string, name: string): Promise<string | null> => ipcRenderer.invoke('reverse:find', source, range, name),
  createReversed: (source: string, range: string, name: string): Promise<number> => ipcRenderer.invoke('reverse:create', source, range, name),
  findConverted: (source: string): Promise<string | null> => ipcRenderer.invoke('convert:find', source),
  createConverted: (source: string): Promise<number> => ipcRenderer.invoke('convert:create', source),
  createRecording: (name: string): Promise<number> => ipcRenderer.invoke('record:create', name),
  setProgress: (value: number): void => ipcRenderer.send('app:progress', value),
  libraryFolders: (): Promise<unknown> => ipcRenderer.invoke('library:folders'),
  addLibraryFolder: (): Promise<string | null> => ipcRenderer.invoke('library:addFolder'),
  removeLibraryFolder: (path: string): Promise<void> => ipcRenderer.invoke('library:removeFolder', path),
  listLibrary: (dir: string): Promise<unknown> => ipcRenderer.invoke('library:list', dir),
  revealInLibrary: (path: string): Promise<void> => ipcRenderer.invoke('library:reveal', path),
  saveToLibrary: (dir: string, name: string, ext: string, data: Uint8Array): Promise<string> =>
    ipcRenderer.invoke('library:save', dir, name, ext, data),
  clipboardImage: (): Promise<string | null> => ipcRenderer.invoke('clipboard:image'),
  copyImage: (png: Uint8Array): Promise<void> => ipcRenderer.invoke('clipboard:writeImage', png),
  copyText: (text: string): Promise<void> => ipcRenderer.invoke('clipboard:writeText', text),
  keepMediaFile: (name: string, data: Uint8Array): Promise<string> => ipcRenderer.invoke('media:keep', name, data),
  shareEvents: (clip: unknown): Promise<void> => ipcRenderer.invoke('clipboard:share', clip),
  sharedEvents: (): Promise<unknown> => ipcRenderer.invoke('clipboard:shared'),
  onSharedEvents(callback: (clip: unknown) => void): () => void {
    const listener = (_event: unknown, clip: unknown): void => callback(clip)
    ipcRenderer.on('clipboard:shared', listener)
    return () => ipcRenderer.removeListener('clipboard:shared', listener)
  },
  translateStatus: (): Promise<unknown> => ipcRenderer.invoke('translate:status'),
  downloadTranslateModel: (pair: string): Promise<void> => ipcRenderer.invoke('translate:download', pair),
  readTranslateModel: (pair: string, file: string): Promise<Uint8Array> => ipcRenderer.invoke('translate:read', pair, file),
  onTranslateProgress(callback: (progress: unknown) => void): () => void {
    const listener = (_event: unknown, progress: unknown): void => callback(progress)
    ipcRenderer.on('translate:progress', listener)
    return () => ipcRenderer.removeListener('translate:progress', listener)
  },
  dragOutside: (item: unknown): void => ipcRenderer.send('drag:outside', item),
  endDragOutside: (): void => ipcRenderer.send('drag:end'),
  dropOutside: (): Promise<boolean> => ipcRenderer.invoke('drag:drop'),
  onWindowDrag(callback: (drag: unknown) => void): () => void {
    const listener = (_event: unknown, drag: unknown): void => callback(drag)
    ipcRenderer.on('drag:over', listener)
    return () => ipcRenderer.removeListener('drag:over', listener)
  },
  onWindowDrop(callback: (drop: unknown) => void): () => void {
    const listener = (_event: unknown, drop: unknown): void => callback(drop)
    ipcRenderer.on('drag:drop', listener)
    return () => ipcRenderer.removeListener('drag:drop', listener)
  },
  youtubeStatus: (): Promise<unknown> => ipcRenderer.invoke('youtube:status'),
  installYtDlp: (): Promise<void> => ipcRenderer.invoke('youtube:install'),
  updateYtDlp: (): Promise<string> => ipcRenderer.invoke('youtube:update'),
  downloadYoutube: (request: unknown): Promise<string> => ipcRenderer.invoke('youtube:download', request),
  cancelYoutube: (): Promise<void> => ipcRenderer.invoke('youtube:cancel'),
  onYoutubeProgress(callback: (progress: unknown) => void): () => void {
    const listener = (_event: unknown, progress: unknown): void => callback(progress)
    ipcRenderer.on('youtube:progress', listener)
    return () => ipcRenderer.removeListener('youtube:progress', listener)
  },
  onAgentRequest(callback: (request: unknown) => void): () => void {
    const listener = (_event: unknown, request: unknown): void => callback(request)
    ipcRenderer.on('agent:request', listener)
    return () => ipcRenderer.removeListener('agent:request', listener)
  },
  agentRespond: (id: number, ok: boolean, value: unknown): void => ipcRenderer.send('agent:response', id, ok, value),
  agentStatus: (): Promise<unknown> => ipcRenderer.invoke('agent:status'),
  agentSetEnabled: (enabled: boolean): Promise<unknown> => ipcRenderer.invoke('agent:setEnabled', enabled),
  agentNewToken: (): Promise<unknown> => ipcRenderer.invoke('agent:newToken'),
  agentBundle: (open: boolean): Promise<unknown> => ipcRenderer.invoke('agent:bundle', open),
  checkUpdate: (): Promise<unknown> => ipcRenderer.invoke('update:check'),
  downloadUpdate: (): Promise<void> => ipcRenderer.invoke('update:download'),
  cancelUpdate: (): Promise<void> => ipcRenderer.invoke('update:cancel'),
  installUpdate: (now: boolean): Promise<void> => ipcRenderer.invoke('update:install', now),
  openUpdatePage: (): Promise<void> => ipcRenderer.invoke('update:page'),
  videoDriver: (): Promise<unknown> => ipcRenderer.invoke('driver:check'),
  installVideoDriver: (): Promise<boolean> => ipcRenderer.invoke('driver:install'),
  restart: (): Promise<void> => ipcRenderer.invoke('app:restart'),
  onUpdateProgress(callback: (progress: number) => void): () => void {
    const listener = (_event: unknown, progress: number): void => callback(progress)
    ipcRenderer.on('update:progress', listener)
    return () => ipcRenderer.removeListener('update:progress', listener)
  }
})
