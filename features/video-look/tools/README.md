# video-look

Agents see images and read text, not video. `tools/video-look.py` turns a video (a file or a URL) into things an agent
can open: contact sheets of timestamped frames, a timestamped transcript, and single full-resolution frames. The
feature is off by default (`raf feature video-look enable`); its rule `rules/shared-video-look.md` tells Claude and
Codex agents how to use it.

## Commands

Run with the Python that raf uses, isolated: `python -I "<clone>/features/video-look/tools/video-look.py" ...`

| Command | What it does |
| --- | --- |
| `<file or url> [options]` (same as `look`) | Sheets + transcript + summary, all in one fresh folder. |
| `frame <file or url> <time>` | One full-resolution PNG at `<time>` (seconds, `MM:SS` or `HH:MM:SS.s`). |
| `setup [--model NAME]` | Creates the transcription environment and downloads the Whisper models. Run once. |
| `doctor` | Shows what is installed, free GPU memory and whether CUDA answers. |

`look` options: `--out DIR` (default a fresh `video-look-*` folder under `$TEMP`, which raf points at the project
`.tmp`), `--grid 3x3|2x2|4x4|...`, `--max-frames N`, `--scene-threshold 0..1`, `--format jpg|png`, `--lang CODE`,
`--device auto|cuda|cpu`, `--model NAME`, `--no-subs`, `--no-frames`, `--no-transcript`, `--max-height PX` (URL
download), `--cookies-from-browser BROWSER` (URL download from a site that asks to sign in).

Output, printed at the end: the folder, the sheet paths with the tile range and time range of each, the transcript path
with the engine that made it, `NOTE:` lines (anything an agent must report, such as a CPU fallback), and a one-line
summary: duration, resolution, fps, audio language, frame count. Files: `sheet-NN_<from>_to_<to>.jpg`, `frames.json`
(which tile is which time), `transcript.txt`, `transcript.json`, `summary.json`, and for a URL the downloaded
`source.mp4`.

## How it works

- **Frames.** Frame count is derived from the duration: one per 5 s, at least 9 (one 3x3 sheet), at most 72 (eight
  sheets). Scene changes (ffmpeg `scene` score above 0.30 on a 3 fps, 320 px sample) take up to half of the budget, the
  strongest first; an even time grid fills the rest, so a video with no cuts is still covered end to end.
  Each frame is scaled into a tile, stamped `#n HH:MM:SS.d` and tiled with ffmpeg. A sheet stays inside 1568 px on the
  long edge and 1.15 megapixels, the limits at which image readers start to resample: a 3x3 sheet of 16:9 tiles is
  1420x802. Text too small for a tile: `frame`, or `--grid 2x2`.
- **Speech.** A URL's manually written subtitles are used when there are any (a subtitle file next to a local file as
  well; `--no-subs` skips them); automatic captions are not used. Otherwise the audio is transcribed by faster-whisper
  in the tool's own environment: model `large-v3`, float16, on the GPU, language auto-detected (`--lang` overrides).
  The GPU is used only when `nvidia-smi` reports at least 5 GiB free; if it reports less, or the GPU run fails for any
  reason (missing library, no kernel for the card, out of memory), the tool runs again on the CPU with model `small`
  (int8) and prints a `NOTE:` line saying so and why. `--device cuda` turns the fallback off.
- **Sources.** Local files, or URLs through yt-dlp (video up to 1080 p, one request for the metadata and one for the
  download).

## Installed pieces and where they live

| Piece | Where | Installed by |
| --- | --- | --- |
| ffmpeg, ffprobe | winget `Gyan.FFmpeg` (full build, with the `drawtext` filter the tile stamps need); winget links it into `%LOCALAPPDATA%\Microsoft\WinGet\Links`, which is on the user PATH for new shells. The tool also looks there when a shell started earlier lacks it. | `winget install --id Gyan.FFmpeg --exact` |
| yt-dlp | `uv tool install yt-dlp`, `~/.local/bin` | manifest program `yt-dlp` |
| transcription environment | `~/.raf/video-look/venv` (Python 3.12, uv): faster-whisper, `nvidia-cublas-cu12`, `nvidia-cudnn-cu12` | `video-look.py setup` |
| Whisper models | `~/.raf/video-look/models` (Hugging Face cache layout; `large-v3` about 3 GB, `small` about 0.5 GB) | `video-look.py setup` |

`VIDEO_LOOK_HOME` moves the whole `~/.raf/video-look` folder; `VIDEO_LOOK_FFMPEG`, `VIDEO_LOOK_FFPROBE`,
`VIDEO_LOOK_YTDLP` and `VIDEO_LOOK_FONT` name executables or the stamp font by path.

## Measured on the owner's machine

RTX 5060 Ti 16 GB (Blackwell, sm_120), ctranslate2 4.9.4 with the CUDA 12.9 pip libraries: the CUDA path works. A 189 s
speech clip: GPU large-v3 float16 14.0 s wall (9.4 s of decoding, the rest loading the model), peak 3.84 GiB of VRAM;
int8_float16 took 34 s on the same card (slow int8 kernels on this architecture), so float16 is the GPU setting.
CPU `small` int8 on a 24-thread CPU: 39 s. For a 20 s clip both paths cost 8-10 s, almost all of it loading the model.
