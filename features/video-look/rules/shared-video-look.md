# Watching videos

You see images and read text, not video. To look at a video (a file, a URL, a chat attachment, a GIF), run
`{{PYTHON}} -I "{{CLONE}}/features/video-look/tools/video-look.py" <file|url>`. It writes one fresh folder and prints
the paths to open: contact sheets (3x3 tiles, each stamped `#n HH:MM:SS.d`; tiles are scene changes plus an even time
grid, capped by the duration), a timestamped transcript (existing subtitles of a URL when it has them, otherwise Whisper
on the GPU), and a one-line summary (duration, resolution, fps, audio language, frame count).

- Open every sheet with the image reader and read the transcript before answering. Answer by what you saw and heard,
  with timestamps. Never say you watched a video without having opened its sheets or transcript.
- For a detail a tile is too small for (small text, a face, a number): `... video-look.py" frame <file|url> <HH:MM:SS.s>`
  prints the path of one full-resolution PNG. For small on-screen text a sheet of `--grid 2x2` has larger tiles; `--grid
  4x4` gives a coarse overview of a long video.
- Options: `--lang <code>` (speech language; default auto-detect), `--no-subs` (transcribe even when subtitles exist),
  `--device cpu`, `--out <dir>` (default: a fresh folder under `$TEMP`), `--no-frames` or `--no-transcript`.
- A `NOTE:` line in the output belongs to the result: report it (the GPU was busy or failed and the CPU was used, no audio
  track, transcription failed). A site that asks to sign in needs `--cookies-from-browser <browser>`.
- If the output says the transcription environment is missing, run the same script with `setup` once (it creates the
  environment and downloads the models to `~/.raf/video-look`).
