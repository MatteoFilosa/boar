import * as A from '../core/actions'
import { useEditor } from '../core/store'
import { FLICKS_PER_SECOND } from '../core/time'
import { getEngine } from '../engine/preview'
import { importPaths, loadDemoMedia, openImportDialog } from '../media/importer'
import { openProject, saveProject } from '../core/session'
import { bridge } from '../platform'
import { toggleFullScreenPreview } from './fullScreen'
import { checkForUpdates } from './updates'
import { stepInterfaceScale } from './interfaceScale'
import { reverseEvents } from '../engine/reverse'
import { pasteEvents } from './windowLink'
import { copySnapshot, saveSnapshot } from '../engine/snapshot'
import { openCaptionFileDialog } from '../engine/captionFiles'

/**
 * Ctrl+V: an image on the system clipboard (a screenshot, "Copy image" in the
 * browser) goes on a new video track on top, at the cursor; otherwise the
 * copied events are pasted.
 */
async function paste(): Promise<void> {
  const path = bridge ? await bridge.clipboardImage().catch(() => null) : null
  if (!path) {
    pasteEvents()
    return
  }
  const media = await importPaths([path])[0]
  if (media) A.addMediaToTimeline(media.id, useEditor.getState().cursor, 'top')
}

/** Every user command, shared by menus, toolbar and keyboard shortcuts. */
export const commands = {
  newProject: A.newProject,
  newWindow: (): void => bridge?.newWindow(),
  openProject: (): void => void openProject(),
  saveProject: (): void => void saveProject(false),
  saveProjectAs: (): void => void saveProject(true),
  exportPackage: (): void => {
    if (!bridge) {
      A.setStatus('Exporting a project with its media needs the desktop app')
      return
    }
    getEngine().pause()
    A.openDialog({ kind: 'package' })
  },
  missingMedia: (): void => {
    getEngine().pause()
    A.openDialog({ kind: 'missingMedia' })
  },
  importMedia: (): void => openImportDialog(),
  properties: (): void => A.openDialog({ kind: 'projectProperties' }),
  // The status line says when it fails.
  saveSnapshot: (): void => void saveSnapshot().catch(() => undefined),
  copySnapshot: (): void => void copySnapshot().catch(() => undefined),
  copyChapters: (): void => void A.copyChapters().catch((err: unknown) => A.setStatus(`Copy failed: ${err instanceof Error ? err.message : String(err)}`)),
  render: (): void => {
    getEngine().pause()
    A.openDialog({ kind: 'render' })
  },
  undo: A.undo,
  redo: A.redo,
  // With a time selection, S / Delete / Shift+Delete act on that portion.
  split: (): void => (A.timeSelectionActive() ? A.splitAtTimeSelection() : A.splitAtCursor()),
  deleteSelection: (): void => A.deleteCommand(false),
  rippleDelete: (): void => A.deleteCommand(true),
  toggleRipple: (): void => A.toggleOption('autoRipple'),
  trimToSelection: A.trimToTimeSelection,
  selectInTimeSelection: A.selectEventsInTimeSelection,
  zoomToSelection: A.zoomToTimeSelection,
  clearTimeSelection: A.clearTimeSelection,
  playSelection: (): void => {
    const range = useEditor.getState().timeSelection
    if (!range) return
    getEngine().pause()
    A.setCursor(range.start)
    getEngine().play()
  },
  copy: (): void => void A.copySelection(),
  cut: A.cutSelection,
  paste: (): void => void paste(),
  removeFades: A.removeFadesFromSelection,
  selectAll: A.selectAll,
  group: A.groupSelection,
  ungroup: A.ungroupSelection,
  zoomIn: (): void => A.zoomStep(1),
  zoomOut: (): void => A.zoomStep(-1),
  zoomFit: A.zoomToFit,
  tallerTracks: (): void => A.resizeTracks(1),
  shorterTracks: (): void => A.resizeTracks(-1),
  interfaceBigger: (): void => stepInterfaceScale(1),
  interfaceSmaller: (): void => stepInterfaceScale(-1),
  interfaceReset: (): void => stepInterfaceScale(0),
  addVideoTrack: (): void => A.addTrack('video'),
  addAudioTrack: (): void => A.addTrack('audio'),
  addMarker: A.addMarkerAtCursor,
  volumeEnvelope: (): void => void A.toggleVolumeEnvelope(useEditor.getState().selection),
  panCrop: (): void => A.openPanCrop(),
  insertText: (): void => void A.addTextEvent('title', useEditor.getState().cursor),
  insertRectangle: (): void => void A.addShapeEvent('rectangle', useEditor.getState().cursor),
  insertEllipse: (): void => void A.addShapeEvent('ellipse', useEditor.getState().cursor),
  insertArrow: (): void => void A.addShapeEvent('arrow', useEditor.getState().cursor),
  youtube: (): void => {
    if (!useEditor.getState().options.linkDownloads) {
      A.setStatus('Download from Link is an optional feature: enable it in Options')
      return
    }
    getEngine().pause()
    A.openDialog({ kind: 'youtube' })
  },
  toggleLinkDownloads: A.toggleLinkDownloads,
  saveSoundEffect: (): void => A.openSaveSoundEffect(),
  removeSilences: (): void => {
    getEngine().pause()
    A.openDialog({ kind: 'silence' })
  },
  autoReframe: (): void => {
    getEngine().pause()
    A.openDialog({ kind: 'reframe' })
  },
  blurredBackground: (): void => void A.blurredBackground(useEditor.getState().selection),
  splitScreen: (): void => void A.splitScreen(useEditor.getState().selection),
  pictureInPicture: (): void => void A.pictureInPicture(useEditor.getState().selection, 'topRight'),
  aiAgents: (): void => A.openDialog({ kind: 'agents' }),
  highlightKeywords: (): void => void A.enhanceCaptions('emphasis'),
  addEmoji: (): void => void A.enhanceCaptions('emoji'),
  translateCaptions: (): void => A.openDialog({ kind: 'translate' }),
  exportCaptions: (): void => A.openDialog({ kind: 'exportCaptions' }),
  importCaptions: (): void => openCaptionFileDialog(),
  autoZoom: (): void => {
    getEngine().pause()
    A.openDialog({ kind: 'autoZoom' })
  },
  removeBackground: (): void => void A.addFx(useEditor.getState().selection, 'removeBg'),
  autoDucking: (): void => {
    getEngine().pause()
    A.openDialog({ kind: 'ducking' })
  },
  recordVoice: (): void => A.openDialog({ kind: 'record' }),
  captions: (): void => {
    getEngine().pause()
    A.openDialog({ kind: 'captions' })
  },
  editText: (): void => A.openTextEditor(),
  mask: (): void => A.openMaskEditor(),
  videoFx: (): void => A.openFxWindow('video'),
  audioFx: (): void => A.openFxWindow('audio'),
  fillFrame: (): void => A.reframeVideoEvents('fill'),
  fitFrame: (): void => A.reframeVideoEvents('fit'),
  reverse: (): void => {
    getEngine().pause()
    void reverseEvents(useEditor.getState().selection)
  },
  rotateClockwise: (): void => void A.rotateEvents(useEditor.getState().selection, 90),
  rotateCounterclockwise: (): void => void A.rotateEvents(useEditor.getState().selection, -90),
  resetRotation: (): void => void A.rotateEvents(useEditor.getState().selection, 'reset'),
  toggleSafeAreas: (): void => A.setOption('safeAreas', !useEditor.getState().options.safeAreas),
  fullScreenPreview: toggleFullScreenPreview,
  toggleSnapping: (): void => A.toggleOption('snapping'),
  toggleCrossfades: (): void => A.toggleOption('autoCrossfade'),
  toggleQuantize: (): void => A.toggleOption('quantize'),
  toggleLoop: (): void => A.toggleOption('loop'),
  play: (): void => getEngine().play(),
  pause: (): void => getEngine().pause(),
  stop: (): void => getEngine().stop(),
  // Space: pauses where it is, or (Options) stops back at the start position.
  playStop: (): void => getEngine().togglePlay(useEditor.getState().options.spaceReturns),
  playPause: (): void => getEngine().togglePlay(false),
  playFromStart: (): void => getEngine().playFromStart(),
  previousFrame: (): void => A.arrowStep(-1),
  nextFrame: (): void => A.arrowStep(1),
  forwardOneSecond: (): void => A.jumpSeconds(1),
  previousEditPoint: (): void => A.jumpToEditPoint(-1),
  nextEditPoint: (): void => A.jumpToEditPoint(1),
  goToStart: A.goToStart,
  goToEnd: A.goToEnd,
  backOneSecond: (): void => A.setCursor(useEditor.getState().cursor - FLICKS_PER_SECOND),
  shortcuts: (): void => (useEditor.getState().dialog?.kind === 'shortcuts' ? A.closeDialog() : A.openDialog({ kind: 'shortcuts' })),
  searchCommands: (): void => document.querySelector<HTMLInputElement>('#command-search')?.select(),
  about: (): void => A.openDialog({ kind: 'about' }),
  reportProblem: (): void => A.openDialog({ kind: 'report' }),
  problemLog: (): void => A.openDialog({ kind: 'log' }),
  checkForUpdates: (): void => void checkForUpdates(true),
  toggleUpdateCheck: (): void => A.toggleOption('checkUpdates'),
  toggleProxies: (): void => A.toggleOption('proxies'),
  toggleSpaceReturns: (): void => A.toggleOption('spaceReturns'),
  toggleLinkedCaptions: (): void => A.toggleOption('linkedCaptions'),
  toggleCelebrations: (): void => A.toggleOption('celebrations'),
  themes: (): void => A.openDialog({ kind: 'themes' }),
  pasteAttributes: (): void => void A.pasteEventAttributes(),
  pasteAttributesSelective: (): void => {
    if (!A.hasCopiedEvents()) A.setStatus('Copy an event first (Ctrl+C), then select the events that get its attributes')
    else if (useEditor.getState().selection.length === 0) A.setStatus('Select the events that get the copied attributes')
    else A.openDialog({ kind: 'pasteAttributes' })
  },
  normalTool: (): void => A.setEditTool('normal'),
  selectionTool: (): void => A.setEditTool('select'),
  cycleEditTool: (): void => A.setEditTool(useEditor.getState().editTool === 'normal' ? 'select' : 'normal'),
  loadDemoMedia: (): void => void loadDemoMedia()
}

export type CommandId = keyof typeof commands
