<p align="center"><img src="resources/icon.png" width="120" alt=""></p>

<h1 align="center">Boar</h1>

<p align="center">
  <b>A desktop video editor with a multitrack timeline and AI that runs on your PC.</b><br>
  Classic editing, vertical 9:16, word-by-word captions, text-based editing and Shorts in one click.
</p>

<p align="center">
  <img alt="MIT license" src="https://img.shields.io/badge/license-MIT-3fb950">
  <img alt="Windows, macOS, Linux" src="https://img.shields.io/badge/Windows%20%7C%20macOS%20%7C%20Linux-0078d4">
  <img alt="GPU Intel, NVIDIA, AMD" src="https://img.shields.io/badge/GPU-Intel%20%7C%20NVIDIA%20%7C%20AMD-555">
  <img alt="Version 0.9.8 alpha" src="https://img.shields.io/badge/version-0.9.8%20alpha-f28c28">
</p>

<p align="center">
  <a href="README.md"><img src="docs/flags/gb.svg" height="14" alt=""> <b>English</b></a> · <a href="README.it.md"><img src="docs/flags/it.svg" height="14" alt=""> Italiano</a>
</p>

<p align="center">
  <img src="docs/screenshot.png" alt="Boar: vertical project with blurred background, hook title, karaoke captions and text-based editing">
</p>

> **Alpha.** It is already good for real editing, but it is young: save often and report what goes wrong (*Help › Report a Problem*).

## Why Boar

- **Everything runs locally.** Transcription, face tracking, background removal, object cutouts and noise reduction run on your PC. No account, no subscription, nothing uploaded.
- **No data collection.** No analytics, no usage logs, no telemetry, not even from the libraries inside it: Boar blocks every connection except the downloads you ask for (updates, speech models, yt-dlp). The update check can be turned off in *Options*.
- **Made for today's videos.** Vertical format, animated word-by-word captions, hook titles, zoom on cuts, from a long video to Shorts.
- **Real editing.** Multitrack timeline with events, fades and crossfades, time selection, ripple, keyframes, effects and transitions.
- **Fast on your hardware.** Export with your graphics card's hardware encoder (Intel, NVIDIA or AMD), effects on the GPU. Videos that are slow to seek (screen recordings with keyframes seconds apart, 4K) get a light **proxy** in the background, so scrubbing stays instant; renders always use the original.
- **Your AI agent can edit with you.** If you already use an AI assistant that supports MCP, it can cut, caption and make Shorts inside Boar with your own plan, with no API keys and no extra cost.

## Features

### Editing

- Multitrack timeline: drag media from Project Media or from the Explorer; a clip's video and audio stay grouped. Dragging near the left or right edge scrolls the timeline; dragging a clip below the last track adds a new track for it. Images dragged in from a web page are kept with the project; animated GIFs (and animated WebP/PNG) play on the timeline, in a loop. The mouse wheel zooms around the cursor; `Ctrl+Shift++` / `Ctrl+Shift+-` make every track taller or shorter.
- Trim from the edges, **fades from the event's top corners** (Fast, Linear, Slow, Smooth and Sharp curves), automatic crossfades by overlapping two events.
- **Clip volume and opacity**: drag the line just under an event's header down to lower that clip's sound (its waveform shrinks with it) or, on video, pictures, text and shapes, to make it see-through; back up to raise it again. `Shift` for small steps, double-click to reset it (0 dB, 100 %). With several clips selected they all follow.
- **Volume envelope** (`V`, or right-click a clip): a yellow line inside the clip draws its volume over time. Double-click the line to add a point, drag points up and down (up to +6 dB) and along the clip, right-click one to delete it: lower the music under one sentence, swell a sound in, bring a quiet word up. Auto Ducking draws the same line.
- **Slip** (`Alt` + drag a clip): the clip stays where it is and the part of the file it plays slides under it, to pick a better moment of the same length.
- **Time selection**: drag on the ruler to work on a portion: split, delete, trim, play and render just that part.
- **Auto Ripple** (`Ctrl+L`): deleting, cutting or pasting closes the gaps by itself, on the affected tracks or on all of them; moving an event or dragging one of its edges moves what comes after it too.
- **Speed**: `Ctrl` + drag an edge to speed up or slow down (0.25x–4x, audio keeps its pitch).
- **Reverse** (right-click a clip, or *Tools › Reverse*): the clip plays backwards, picture and sound, in the same place. The first time Boar makes a reversed copy on your PC and keeps it with your media, so it is instant afterwards; reversing the clip again plays it forward.
- **Camcorder footage** (.mpg, .mod, .vob from cameras that record standard definition on a DVD, a hard disk or a memory card: MPEG-2 or MPEG-1 video with AC-3 sound): Boar decodes it itself and makes an editable copy when you import it. Each field becomes a whole frame (50 or 60 frames a second, motion as smooth as it was filmed, no combing) and the pixels become square, so 16:9 footage keeps its real proportions. The copy stays on your PC (about half the clip's length to make, on the graphics card) and the project remembers the original file, so a missing copy is made again.
- **Paste Event Attributes** (`Ctrl+Shift+V`): copy an event and give its look to the selected ones: Video and Audio FX, Pan/Crop, mask, level or volume and text style. *Selectively Paste Event Attributes* lets you choose which.
- **Selection edit tool** (toolbar or `Ctrl+D`): drag a dashed rectangle anywhere, over events too, to select many at once without moving them (`Shift` adds, `Ctrl` toggles).
- Split, groups, markers (double-click one to name it), snapping, frame quantization, context menus and 200 undo levels.
- **Autosave**: while there are unsaved changes Boar keeps a copy of the project on your PC. If it closes without saving (a crash, a power cut), it offers the changes back the next time it starts.
- **Take a project to another PC**: *File › Export Project with Media* puts the project and all its media (or only the ones used on the timeline) in one ZIP file. On the other PC, open the ZIP in Boar or drop it on the window: it unpacks and every file is in place. ZIP files made by hand, a project file with its media in a folder, work too.
- **Missing Media**: for files that were moved, renamed folders or a project that comes from someone else's PC. Boar looks near the project by itself; for the rest, point each old folder at the new one, search everything in one folder, or pick single files. *Replace File* (right-click in Project Media) swaps a file for another one and keeps the edit.
- **Full screen preview** (`F`): review the edit without distractions, with a seek bar and markers on the fly (`M`).
- **Command search** (`Ctrl+F`): type what you need ("export", "subtitles", "blur") to find and run any menu command, option, panel, effect or title.
- When a long task is done (render, captions, downloads, Reverse...) the boar of the progress bar crosses the finish line and throws confetti. *Options › Celebrate Finished Tasks* turns it off.

### Vertical and social

- 16:9, **9:16** or 1:1 project in one click. Safe areas for Instagram Reels, TikTok and YouTube Shorts in the preview: texts, shapes and pictures the app's buttons or caption would cover are outlined in red. The gear above the preview opens Project Properties (size, frame rate).
- **Auto Reframe**: finds the face and moves the framing to follow it, smoothly.
- **Layouts**: blurred background (no black bars when 16:9 footage goes vertical), top/bottom split screen, picture in picture.
- **Auto Zoom**: alternating zoom on every cut, a quick punch-in on the strongest moments of the voice, or a slow push-in.
- **From a long video to Shorts** (*Shorts* tab): Boar suggests the moments that work on their own, and *Make Short* builds the vertical video with cuts, framing, captions and a hook title. One click takes you back to the long video to make the next one.

### Captions and text

- **Automatic word-by-word captions** with Whisper, locally: karaoke, box on the spoken word, words popping in, one word at a time, classic subtitles. For the whole timeline (even a clip cut into many pieces), the selected clips or the time selection. Captions follow the edit: cut, trim, move or delete the clips afterwards and they move, shrink or go away with their words (*Options › Captions Follow Clip Edits*).
- **Text-based editing** (*Transcript* tab): speech becomes text; select words, press `Delete` and the video is cut. One button selects ums, uhs and repeated words; another shortens long pauses. Double-click a misheard word (or select words and press `Enter`) to correct it: the captions made from it change too.
- Highlighted keywords (`*word*` in the text, or automatic) and emoji on matching words.
- **Subtitle files**: *File › Export Captions* saves a caption track as SubRip (.srt) or WebVTT (.vtt), to upload with the video so viewers can switch subtitles on (each translated track is one more language). SRT and VTT files you import or drop on the timeline become captions on a track of their own, with their timing.
- **Translate Captions** (*Tools* menu or right-click a caption): English, Italian, French, Spanish and German, on your PC. The translation goes on its own track ("Captions (EN)") with the same style and timing, and the other caption tracks are muted: unmute a track to switch language. An AI agent connected through MCP can write the translation itself.
- 24 text presets, including a hook title at the top and a progress bar; more than 30 bundled fonts; in and out animations.
- **Shapes to point at things** (*Generators* tab or *Insert*): rectangle, ellipse and arrow, red to start with, with outline, fill, rounded corners, shadow and an animation that draws them on screen. Resize them freely from any side or corner; point an arrow by dragging its ends. *Solid Color* fills the frame with one color.
- Handles right in the preview to move, scale, stretch and rotate text, images and video (the side handles of a picture stretch it one way, `Ctrl`+drag on a corner stretches it freely; drag just outside a corner to rotate, Shift for 15° steps).

### Audio

- **Even loudness**: exports are normalized to −14 LUFS (or −16, −23), with a peak limiter.
- **AI noise reduction**, locally; noise gate, 10-band equalizer, compressor, reverb, echo, pitch and more.
- **Remove Silences** (jump cuts): the pauses to cut show in red on the timeline while you adjust. **Auto Ducking**: the music goes down when someone speaks.
- **Record Voice-over** (*Insert › Voice-over*): the timeline plays from the cursor while you speak into the microphone, and the take lands on a "Voice-over" track right where you heard what you were talking over. Count-in, level meter and a choice of microphone; takes are kept on your PC as WAV files.
- Mixer with volume, pan, mute and solo per track, master meters.

### Effects, transitions, export

- 25 GPU video effects: ready-made color looks, brightness and contrast, color correction, chroma key, blur, glow, vignette, grain, VHS, glitch and more. AI **background removal**, no green screen needed.
- **Chroma key with an eyedropper**: click the color to remove in the preview, a green or blue screen or a white or black background. *Background only* removes it just around the subject, so a white logo on a product shot on white stays.
- Transitions: zoom, whip pan, spin, glitch, flash, dip to black, blur, pixelate. Drag one onto the start or the end of a clip, or where two clips overlap: the whole overlap becomes the transition, and its name shows on the timeline. Click the name to change the type or the length.
- Masks: ellipse, rectangle or a custom shape drawn with points and animated with keyframes, all in one window over the picture: drag an ellipse or rectangle into place by its handles, or type its position and size in pixels. The shape is part of the picture, so moving it with Pan/Crop takes the masked part along. **Smart Select** cuts out an object with a click (more clicks add or leave out parts) and *Track Motion* follows it through the clip.
- Event Pan/Crop with keyframes: every clip starts with one at its first frame, so a change further on (a zoom, a pan) animates from the clip's own framing; edit the first keyframe to reframe the whole clip. Click, `Ctrl`+click or `Shift`+click them on the keyframe bar to select, drag to move, `Delete` to remove, `Ctrl+C` / `Ctrl+V` to copy them to the cursor or to another event. The arrow keys move the frame (or, in the preview, the clicked picture) by one pixel, ten with `Shift`; `Shift`+drag moves it slowly.
- **Render As** MP4 (H.264, HEVC, AV1, VP9): you choose who encodes, the graphics card (NVENC, Quick Sync, AMF, VideoToolbox) or the processor, and the audio (AAC or Opus). Preview and export use the same engine: what you see is what you export. If the graphics card's encoder or decoder stops answering in the middle of a render, Boar starts it again another way (another rate control, then the processor) instead of hanging.
- **Join clips without re-encoding** (*Render As › Format › MP4 · No re-encoding*): clips in a row on the timeline are joined by copying their video as it is, with no quality lost and no encoding to wait for: recordings split in several files, or a long one with parts cut out. The files must come from the same kind of recording (same format, size and encoder settings) and each clip must start on a keyframe; Render As says what stands in the way and where the nearest keyframes are. The sound is copied too, or mixed and encoded if you changed it or added music.
- **Sound only** renders to MP3, WAV, FLAC, M4A (AAC) or OGG (Opus): the whole mix or one audio track alone, with the same loudness targets as videos.
- **Animated GIF** renders: size, frame rate and colors to choose, looping; with a time selection it makes a short loop of any moment.
- **YouTube chapters** (*File › Copy Markers as YouTube Chapters*, or right-click the ruler): the markers become the chapter list for the video description, checked against YouTube's rules (first chapter at 0:00, at least three, each 10 seconds or longer).
- **Save Snapshot to File** and **Copy Snapshot to Clipboard** (the buttons next to the gear above the preview, or *File*): the frame at the cursor as a PNG at the full project size, rendered like the export from the original media.

## Installation

### Windows

1. Download `Boar-Setup-x.y.z.exe` from the [Releases](https://github.com/MatteoFilosa/boar/releases) page and run it.
2. The installer is not signed yet: if Windows SmartScreen shows "Windows protected your PC", click *More info › Run anyway*.

### macOS (experimental)

1. Download `Boar-x.y.z-arm64.dmg` (Apple Silicon) or `Boar-x.y.z-x64.dmg` (Intel) from the [Releases](https://github.com/MatteoFilosa/boar/releases) page, open it and drag Boar into Applications.
2. Boar is not signed with an Apple Developer ID, so macOS blocks the first launch: open *System Settings › Privacy & Security* and click *Open Anyway*. Or, in Terminal: `xattr -dr com.apple.quarantine /Applications/Boar.app`.

### Linux (experimental)

- **Debian, Ubuntu and derivatives**: download `Boar-x.y.z-amd64.deb` and install it with `sudo apt install ./Boar-x.y.z-amd64.deb`.
- **Fedora and derivatives**: download `Boar-x.y.z-x86_64.rpm` and install it with `sudo dnf install ./Boar-x.y.z-x86_64.rpm`.
- **Any distribution**: download `Boar-x.y.z-x86_64.AppImage`, make it executable (`chmod +x`) and run it. On Ubuntu 24.04 and later a system restriction can stop AppImages of this kind from starting: use the .deb there.
- **H.265 (HEVC) files with an NVIDIA card** need a small driver, `libva-nvidia-driver` (`nvidia-vaapi-driver` on Debian and Ubuntu): Boar offers to install it the first time you import one.

### Updates

Boar looks for a new release when it starts and offers to install it: on Windows and with the AppImage it updates itself and starts again; on macOS and with the .deb or .rpm it downloads the new file for you to install. *Help › Check for Updates* checks at any time, *Options › Check for Updates at Startup* turns the startup check off.

### Problems and ideas

*Help › Report a Problem* shows the details a report needs (Boar version, system, graphics card and its encoders) to copy, and opens Boar's issue page on GitHub. *Help › Problem Log* shows what Boar wrote down about renders, crashes and errors (graphics driver, encoder settings, where a render stopped); it opens by itself after Boar closed unexpectedly. Copy it into the report: Boar sends nothing by itself.

### Captions and Transcript

Speech recognition ([whisper.cpp](https://github.com/ggml-org/whisper.cpp)) is built into Boar: nothing else to install. The first time, the app downloads the Whisper model you pick (148 MB for the lightest one). Translate Captions downloads an [Opus-MT](https://github.com/Helsinki-NLP/Opus-MT) model the first time it translates from one language into another (about 110-130 MB each; a pair without its own model goes through English).

### From source

You need [Node.js](https://nodejs.org/) 22 or later.

```bash
git clone https://github.com/MatteoFilosa/boar.git
cd boar
npm install
npm run whisper
npm run dev
```

`npm run whisper` puts the speech engine for your system into `resources/whisper`, taken from the latest CI build (it needs the [GitHub CLI](https://cli.github.com/), logged in). Without it, `bash scripts/build-whisper.sh` builds the engine (CMake, a C++ compiler and, on Windows and Linux, the Vulkan SDK). `npm run dist` builds the installer in `dist/`.

## Graphics cards

Boar works with **Intel, NVIDIA and AMD** GPUs: no code is tied to one vendor.

| What | How |
| --- | --- |
| Export | WebCodecs: the graphics card's encoder (NVENC on NVIDIA, Quick Sync on Intel, AMF on AMD, VideoToolbox on Mac) or the software one on the processor, as you choose in *Render As*, which marks for each format what your machine can do. HEVC and AV1 on the card depend on its generation; on Linux export often runs on the processor, slower. |
| Preview and effects | WebGL2, the same on every recent GPU. |
| Face, background and Smart Select (AI) | MediaPipe on the GPU, falling back to the CPU. |
| Transcription | whisper.cpp built into Boar: on the GPU through Vulkan (Windows, Linux) or Metal (macOS), otherwise on the CPU. |
| Noise reduction | On the CPU, identical everywhere. |

Up-to-date graphics drivers make everything work better, especially the hardware encoder.

## AI agents (MCP)

AI assistants and agents that support MCP (desktop apps, coding agents, AI editors) can use Boar with your subscription: Boar asks for no API key and costs nothing extra.

1. In Boar, turn on *Options › AI Agents (MCP)*. The server only listens on this PC and is protected by a token.
2. Desktop assistant apps that install MCP bundles (free plans included): press *Install Boar.mcpb* and confirm in the assistant. Other agents: copy the configuration that fits them, URL with header, command (JSON) or TOML.
3. Ask, for example, "remove the filler words and add captions", or use the ready-made prompts *edit_in_boar*, *make_shorts*, *clean_up_talking_head*, *voiceover_with_broll* and *youtube_chapters*.

The assistant's own app is needed: tools on your PC do not work from a web page. If a new chat answers that it does not know Boar, it looked for tools before they had loaded: send the message again, or start from the *edit_in_boar* prompt. Agents started before Boar still see its tools, and when Boar is closed the first tool they use opens it (installed copies).

The agent reads the timeline and the transcripts, looks at frames and makes the edits: it cuts and reorders the speech, adds captions (and saves them as subtitle files), effects and titles, draws volume envelopes, writes YouTube chapters, pans and zooms inside the picture with Pan/Crop keyframes, plays clips backwards, and puts pictures, videos and sound effects from your library on the timeline (over the speaker with a pop, or full screen). For a voiceover over long recordings it can skim files it has not imported yet (frames spread over the file, lengths), turn hours of screen recording into a few seconds of timelapse, freeze a frame to explain it, spotlight a detail or circle it with a box or an arrow, and keep a face cam in a corner over the B-roll. Each edit can be undone with `Ctrl+Z`, and the window shows everything it did. It can also find media that moved, and render the result (video, GIF or sound only) or export the project with its media: Boar asks you where to save them. Video and audio stay on your PC.

## Themes

*Options › Themes* switches between **Dark**, **Light**, **Galaxy** and **Ember**, and loads themes made by anyone. A theme is a small JSON file: every key in `colors` is one color of the interface (any CSS color, `rgba()` included), and the ones you leave out come from `base`. A see-through color lets the `backdrop` gradient show behind the panels.

```json
{
  "boarTheme": 1,
  "name": "Sunset",
  "author": "Your name",
  "base": "dark",
  "colors": {
    "accent": "#ff6a3d",
    "bg": "#1a1418",
    "panel": "#241c21",
    "timeline-bg": "#1c1619",
    "track-a": "#2a2026",
    "track-b": "#251c21"
  },
  "backdrop": { "gradient": "linear-gradient(160deg, #1a1418, #3a1f2b)", "stars": false }
}
```

The quickest way to make one: pick the theme closest to what you want, press *Export Theme* (the file lists every color with its name), change what you like and load it with *Load Theme File* or by dropping it on the window. Theme files are plain data: they cannot load images, fonts or anything from the internet. An AI agent connected through MCP can also make one for you with the `set_theme` tool.

## What Boar is not

Boar stays small so that it stays fast, stable and free to keep working on. These are not planned:

- Finishing tools for film work: grading with scopes and color pipelines, node compositing, 3D.
- Multicamera editing, nested sequences, several timelines in one project.
- Accounts, cloud sync, online rendering, AI that needs paid API keys (AI agents use your own plan, through MCP).
- Plugins made for other programs.

Ideas that make everyday editing of spoken videos, Shorts and captions quicker fit best: open an *Idea* on the issue page.

## Optional features

**Download from Link (yt-dlp).** Off by default: turn it on in *Options*. It downloads video or audio from the sites supported by [yt-dlp](https://github.com/yt-dlp/yt-dlp), which is not included in Boar and is downloaded on first use. The window stays open beside the timeline: *Download and Add to Timeline* puts the file at the cursor, or drag it from the window. Video and sound come as separate streams from most sites and Boar joins them itself, so FFmpeg is not needed. Only download content you have the right to use: the terms of many sites forbid downloading.

## Keyboard shortcuts

| Key | Action |
| --- | --- |
| `Space` / `Enter` | play and pause (*Options* can make Space return to the start) |
| `F` / `F11` | full screen preview (`Esc` to leave) |
| `S` | split at the cursor or at the edges of the time selection |
| `Delete` / `Shift+Delete` | delete / delete and close the gap |
| `Ctrl+T` | keep only the time selection |
| `Ctrl+L` | Auto Ripple |
| `Ctrl` + drag an edge | change speed |
| `Alt` + drag a clip | slip: the clip stays, its content slides |
| `V` | volume envelope on the selected sound (add / remove) |
| `Ctrl+Z` / `Ctrl+Y` | undo / redo |
| `Ctrl+C` / `Ctrl+X` / `Ctrl+V` | copy / cut / paste (images from the clipboard too); events copied in one window paste into another, with their files. Dragging events or Project Media over another Boar window copies them there |
| `Ctrl+Shift+V` | paste the copied event's attributes (FX, Pan/Crop, mask, level, text style) onto the selected events |
| `Ctrl+D` | switch between the normal edit tool and the selection tool |
| `Ctrl+S` / `Ctrl+O` | save / open project (`.boar`; double-clicking a project file or dropping it on Boar opens it too, and so does a ZIP file with a project inside, dropped or from *File › Open*; *File › Open Recent* lists the last ten) |
| `Ctrl+Shift+N` | new window, to work on another project side by side (starting Boar again opens one too; a project double-clicked in the file manager opens in a new window unless the last one used is empty) |
| `Ctrl+M` | Render As |
| `Ctrl+F` | search commands, options and effects |
| `Ctrl+R` / `Ctrl+Shift+R` | rotate the selected video, image or text 90° clockwise / counterclockwise |
| `M`, `G` / `U`, `F8`, `Q` | marker, group / ungroup, snapping, loop |
| `←` `→` / `↑` `↓` | previous and next frame (5 seconds back or forward while playing) / zoom |
| `Shift+←` `Shift+→` | one second back / forward |
| `Ctrl+Shift++` / `Ctrl+Shift+-` | taller / shorter tracks |
| `Ctrl++` / `Ctrl+-` / `Ctrl+0` | bigger / smaller / normal interface (also in *View*) |
| `Esc` | clear the time selection |
| `F1` | all the shortcuts |

On a Mac, use ⌘ instead of Ctrl and ⌥ instead of Alt. `F1` (or the keyboard button in the toolbar) opens the full list on a keyboard map: hold Ctrl, Shift or Alt to see what they do with each key, and press any shortcut to see its name while it works. The window can stay open while you edit.

## For developers

| Command | What it does |
| --- | --- |
| `npm run dev` | app with hot reload |
| `npm run dev:web` | interface only, in the browser (http://localhost:5180) |
| `npm run samples` | generates test media in `dev-samples/` (needs FFmpeg) |
| `npm run whisper` | downloads the speech engine for your system from the latest CI build |
| `npm run typecheck` | TypeScript check |
| `npm test` | unit tests of the editing logic (`test/`) |
| `npm run smoke` | build and hidden run: errors, hardware encoders, media protocol, and a render check (a generated project rendered and compared with what it must look and sound like) |
| `npm run icons` | regenerates the icons from `resources/icon.svg` |
| `npm run dist` | installer for your system in `dist/` (GitHub Actions builds all three for each release) |
| `npx electron-builder --linux rpm` | rpm in `dist/`, after `npm run build` (needs `rpmbuild`; `scripts/test-rpm.sh` tries it on a clean Fedora) |

Stack: Electron, React, TypeScript, zustand and immer, [Mediabunny](https://github.com/Vanilagy/mediabunny) for decoding, encoding and MP4 with WebCodecs.

- `src/main`: main process (window, files, `boar-media://` protocol, transcription, MCP server)
- `src/renderer/src/core`: project model, undoable actions, text, Pan/Crop, transcripts
- `src/renderer/src/engine`: compositor shared by preview and export, effects, audio, analysis
- `src/renderer/src/ui`: interface and canvas timeline
- `src/renderer/src/agent`: tools and prompts for AI agents

Time is an integer number of *flicks* (1/705,600,000 of a second): every common frame rate, NTSC included, lands on exact values.

## License

[MIT](LICENSE) © Matteo Filosa. The Boar name and logo are not covered by the license. Third-party components: [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
