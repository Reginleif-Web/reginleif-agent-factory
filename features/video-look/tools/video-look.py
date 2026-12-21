#!/usr/bin/env python3
"""Turn a video into what an agent can read: contact sheets, a timestamped transcript and exact frames.

    python -I video-look.py <file|url> [options]       sheets + transcript + summary (the default command)
    python -I video-look.py look <file|url> [options]  the same, explicit
    python -I video-look.py frame <file|url> <time> [--out DIR]   one full-resolution frame at <time>
    python -I video-look.py setup [--model NAME]       create the transcription environment and fetch the model
    python -I video-look.py doctor                     show what is installed and whether the GPU path works

Agents see images and read text, not video. `look` samples frames (scene changes plus an even time grid, capped by the
duration), stamps each tile with its timestamp, packs the tiles into contact sheets sized for an image reader, and
transcribes the speech (existing subtitles of a URL first, otherwise faster-whisper on the GPU with a CPU fallback that
is always reported). Everything lands in one fresh folder; the printed summary names the files to open.

Standard library only: transcription runs in the tool's own environment (~/.raf/video-look/venv, built by `setup`)
through video-look-transcribe.py, so this file runs under `python -I` anywhere.
"""
import argparse
import concurrent.futures
import importlib.util
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

# Every process goes through the shared hidden-window, ledgered starter (no console windows on Windows).
_spawn_spec = importlib.util.spec_from_file_location(
    "process_spawn", Path(__file__).resolve().parents[3] / "base" / "tools" / "process-spawn.py")
process_spawn = importlib.util.module_from_spec(_spawn_spec)
_spawn_spec.loader.exec_module(process_spawn)

# ---------------------------------------------------------------------------------------------------------------------
# Numbers and where they come from

# Frame budget. One frame per 5 s of video is the densest sampling that keeps a 10-minute video at 120 frames before
# the cap: dense enough that an event lasting a few seconds shows up in a tile, sparse enough that reading it all stays
# affordable. The floor of 9 fills one 3x3 sheet even for a clip of a few seconds; the cap of 72 is 8 sheets of 3x3,
# the most an agent should be asked to open for one video (longer videos are covered coarsely; use `frame` or a
# narrower look for detail).
SECONDS_PER_FRAME = 5.0
MIN_FRAMES = 9
MAX_FRAMES = 72
# Scene frames take at most half the budget so the even grid always covers the whole timeline (a talk with one slide
# change an hour still gets spread frames). With no scene changes the grid takes the whole budget.
SCENE_SHARE = 0.5
# ffmpeg's `scene` score is 0..1; its documentation calls 0.3-0.5 reasonable for real cuts. 0.30 is the sensitive end
# so slide changes and screen recordings (small whole-frame differences) still count.
SCENE_THRESHOLD = 0.30
# Scene detection samples 3 frames/s at 320 px wide: cheap on long videos, enough resolution to see a cut, a cut is
# located to within 1/3 s.
SCENE_SAMPLE_FPS = 3
SCENE_WIDTH = 320
# A scene frame is taken this long after the detected cut so it shows the new shot, not the last frame of the old one.
SCENE_FRAME_OFFSET = 0.15
# Contact sheet size. Image readers resize what they receive (Claude: long edge over 1568 px, or more than about
# 1.15 megapixels); a sheet inside both limits reaches the agent unresampled, so tile text stays as sharp as the tile
# allows. A 3x3 sheet of 16:9 tiles comes out near 1400x800.
SHEET_MAX_LONG_EDGE = 1568
SHEET_MAX_PIXELS = 1_150_000
TILE_GAP = 4
DEFAULT_GRID = (3, 3)
MAX_GRID_SIDE = 6
# Tile stamp: font height as a share of the tile height, never smaller than a legible 12 px.
STAMP_HEIGHT_SHARE = 0.075
STAMP_MIN_PX = 12
JPEG_QUALITY = 2  # ffmpeg mjpeg -q:v scale 2 (best) .. 31; 2 keeps text edges clean at ~300-500 KB per sheet.
# Frame extraction runs in a small pool; one core stays free for the rest of the machine.
FRAME_WORKERS_CAP = 4

# Transcription. large-v3 is the most accurate Whisper model. float16 is the GPU compute type: measured on the
# RTX 5060 Ti (Blackwell, sm_120, ctranslate2 4.9.4, CUDA 12.9 libraries) a 189 s clip took 9.4 s in float16 and 34 s in
# int8_float16 (the int8 kernels are slow on this architecture), with the same 35 segments. The float16 run peaked at
# 3.84 GiB of VRAM above the idle level (nvidia-smi sampled every 0.4 s); the owner runs heavy 3D jobs on the same GPU,
# so a GPU with less than GPU_MIN_FREE_MIB free is not used: the peak plus a quarter of headroom, rounded up to 5 GiB.
GPU_MODEL = "large-v3"
GPU_COMPUTE = "float16"
GPU_MIN_FREE_MIB = 5120
# On the CPU large-v3 is far slower than the GPU path; small (int8) transcribed the same 189 s clip in 39 s on a
# 24-thread desktop CPU (about 5x real time) with usable accuracy (a few misheard words), the largest size that stays
# comfortably faster than playback.
CPU_MODEL = "small"
CPU_COMPUTE = "int8"
AUDIO_SAMPLE_RATE = 16000  # what Whisper expects
# Preferred subtitle language order when neither --lang nor the video's own language is known.
SUBTITLE_FALLBACK_LANGS = ("en", "ru")
DEFAULT_MAX_HEIGHT = 1080  # URL downloads: a sheet tile never shows more than this, so more only costs time.

HOME_ENV = "VIDEO_LOOK_HOME"
SUBCOMMANDS = ("look", "frame", "setup", "doctor")
WORKER_NAME = "video-look-transcribe.py"
IS_WINDOWS = os.name == "nt"
URL_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*://")


class ToolError(Exception):
    """A failure the user must see; main() prints the message and exits 1."""


# ---------------------------------------------------------------------------------------------------------------------
# Pure helpers (tested directly)


def frame_budget(duration, fps=None):
    """Total number of frames to look at for a video of `duration` seconds."""
    if duration <= 0:
        return 1
    budget = min(MAX_FRAMES, max(MIN_FRAMES, math.ceil(duration / SECONDS_PER_FRAME)))
    if fps and fps > 0:
        budget = min(budget, max(1, int(duration * fps)))  # cannot sample more frames than the video has
    return budget


def grid_times(duration, count):
    """`count` evenly spaced timestamps, each at the middle of one of `count` equal slices of the video."""
    if count <= 0:
        return []
    return [round((index + 0.5) * duration / count, 3) for index in range(count)]


def plan_frames(duration, scenes, budget):
    """Choose the frames to show: [(time, kind)] sorted by time, kind 'scene' or 'grid', at most `budget` of them.

    `scenes` is [(time, score)] from the scene detector. The strongest scenes take up to SCENE_SHARE of the budget; the
    even grid fills the rest. A grid point closer than a quarter of the average frame spacing to a scene frame is
    dropped (the scene frame already shows that moment) and the grid is made finer until the budget is reached again;
    if that overshoots, the grid frames with the nearest neighbours go first. The result has exactly `budget` frames
    whenever the video is long enough for that many distinct ones, and never more.
    """
    if duration <= 0:
        return [(0.0, "grid")]
    last = max(0.0, duration - 0.05)
    scene_slots = int(budget * SCENE_SHARE)
    strongest = sorted(scenes, key=lambda item: (-item[1], item[0]))[:scene_slots]
    scene_frames = sorted(set(min(last, round(t + SCENE_FRAME_OFFSET, 3)) for t, _ in strongest))
    min_gap = duration / budget / 4
    frames = [(t, "scene") for t in scene_frames]
    for grid_count in range(max(1, budget - len(scene_frames)), 4 * budget + 1):
        grid = [(t, "grid") for t in grid_times(duration, grid_count)
                if all(abs(t - s) >= min_gap for s in scene_frames)]
        frames = sorted([(t, "scene") for t in scene_frames] + grid)
        if len(frames) >= budget:
            break
    while len(frames) > budget:
        times = [t for t, _ in frames]
        def crowding(index):
            neighbours = [abs(times[index] - times[other]) for other in (index - 1, index + 1) if 0 <= other < len(times)]
            return min(neighbours) if neighbours else duration
        removable = [i for i, (_, kind) in enumerate(frames) if kind == "grid"]
        del frames[min(removable, key=lambda i: (crowding(i), i))]
    return frames


def parse_grid(text):
    match = re.fullmatch(r"\s*(\d+)\s*[xX*]\s*(\d+)\s*", text)
    if not match:
        raise ToolError("--grid must look like 3x3, got %r" % text)
    cols, rows = int(match.group(1)), int(match.group(2))
    if not (1 <= cols <= MAX_GRID_SIDE and 1 <= rows <= MAX_GRID_SIDE):
        raise ToolError("--grid sides must be between 1 and %d, got %r" % (MAX_GRID_SIDE, text))
    return cols, rows


def tile_size(cols, rows, video_width, video_height):
    """Largest even tile size with the video's aspect ratio such that the whole sheet stays inside the long-edge and
    pixel limits of an image reader, and no larger than the source frame (never upscale)."""
    aspect = video_width / video_height
    width = video_width
    while width > 16:
        height = round(width / aspect)
        width -= width % 2
        height -= height % 2
        sheet_w = cols * width + TILE_GAP * (cols + 1)
        sheet_h = rows * height + TILE_GAP * (rows + 1)
        if (max(sheet_w, sheet_h) <= SHEET_MAX_LONG_EDGE and sheet_w * sheet_h <= SHEET_MAX_PIXELS):
            return width, height
        width -= 2
    return 16, max(2, int(round(16 / aspect)) // 2 * 2)


def split_sheets(frames, per_sheet):
    return [frames[start:start + per_sheet] for start in range(0, len(frames), per_sheet)]


def format_time(seconds, decimals=1):
    """HH:MM:SS.d, always the same width so tiles and transcripts line up."""
    seconds = max(0.0, float(seconds))
    scale = 10 ** decimals
    total = int(round(seconds * scale))
    whole, fraction = divmod(total, scale)
    hours, rest = divmod(whole, 3600)
    minutes, secs = divmod(rest, 60)
    text = "%02d:%02d:%02d" % (hours, minutes, secs)
    return text + ("." + str(fraction).zfill(decimals) if decimals else "")


def stem_time(seconds):
    """File-name form of a time: 00h01m23s."""
    hours, minutes, secs = format_time(seconds, 0).split(":")
    return "%sh%sm%ss" % (hours, minutes, secs)


def parse_time(text):
    """Seconds from 83.5, 1:23.5 or 01:01:23.5."""
    text = text.strip()
    parts = text.split(":")
    if not 1 <= len(parts) <= 3:
        raise ToolError("cannot read the time %r (use seconds, MM:SS or HH:MM:SS)" % text)
    try:
        values = [float(part) for part in parts]
    except ValueError:
        raise ToolError("cannot read the time %r (use seconds, MM:SS or HH:MM:SS)" % text)
    seconds = 0.0
    for value in values:
        seconds = seconds * 60 + value
    if seconds < 0:
        raise ToolError("the time must not be negative: %r" % text)
    return seconds


def escape_drawtext_font(path):
    """A font path as ffmpeg's filter parser wants it: forward slashes, drive colon escaped."""
    return str(path).replace("\\", "/").replace(":", "\\:")


def stamp_filter(width, height, text, font_path):
    """Scale to the tile, letterbox to its exact size and burn `text` in the bottom-left corner."""
    size = max(STAMP_MIN_PX, int(height * STAMP_HEIGHT_SHARE))
    draw = "drawtext=text='%s':fontsize=%d:fontcolor=white:box=1:boxcolor=black@0.65:boxborderw=3:x=4:y=h-th-4" % (
        text.replace(":", "\\:"), size)
    if font_path:
        draw += ":fontfile='%s'" % escape_drawtext_font(font_path)
    return ("scale=%d:%d:force_original_aspect_ratio=decrease,pad=%d:%d:(ow-iw)/2:(oh-ih)/2,%s"
            % (width, height, width, height, draw))


SRT_TIME_RE = re.compile(r"(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})\s*-->\s*(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})")
TAG_RE = re.compile(r"<[^>]+>|\{\\[^}]*\}")


def _cue_seconds(hours, minutes, seconds, millis):
    return int(hours or 0) * 3600 + int(minutes) * 60 + int(seconds) + int(millis.ljust(3, "0")) / 1000


def parse_subtitles(text):
    """Segments [{start, end, text}] from SRT or WebVTT text."""
    segments = []
    for block in re.split(r"\r?\n\s*\r?\n", text.replace("\ufeff", "")):
        lines = [line for line in block.splitlines() if line.strip()]
        for index, line in enumerate(lines):
            match = SRT_TIME_RE.search(line)
            if not match:
                continue
            groups = match.groups()
            body = " ".join(TAG_RE.sub("", item).strip() for item in lines[index + 1:])
            body = re.sub(r"\s+", " ", body).strip()
            if body:
                segments.append({"start": _cue_seconds(*groups[0:4]), "end": _cue_seconds(*groups[4:8]), "text": body})
            break
    return segments


def choose_subtitle_language(manual, requested, video_language):
    """Pick one of the manually written subtitle languages (`manual`: language codes), or None."""
    if not manual:
        return None
    candidates = [requested, video_language] + list(SUBTITLE_FALLBACK_LANGS)
    for wanted in candidates:
        if not wanted:
            continue
        wanted = wanted.lower()
        for code in manual:
            lowered = code.lower()
            if lowered == wanted or lowered.split("-")[0] == wanted.split("-")[0]:
                return code
    if requested:
        return None  # an explicit language that is not offered: let Whisper transcribe it
    return sorted(manual)[0] if len(manual) == 1 else None


def choose_device(device, free_mib):
    """(device, compute, model, reason) for the transcription start. `free_mib` is None when no NVIDIA GPU answers.
    reason is non-empty when the CPU was chosen although the GPU was wanted (auto) or required (cuda)."""
    if device == "cpu":
        return "cpu", CPU_COMPUTE, CPU_MODEL, ""
    if free_mib is None:
        return "cpu", CPU_COMPUTE, CPU_MODEL, "no NVIDIA GPU answered nvidia-smi"
    if free_mib < GPU_MIN_FREE_MIB:
        return "cpu", CPU_COMPUTE, CPU_MODEL, "only %d MiB of GPU memory free, %s needs %d MiB" % (
            free_mib, GPU_MODEL, GPU_MIN_FREE_MIB)
    return "cuda", GPU_COMPUTE, GPU_MODEL, ""


def transcribe_with_fallback(run_on, device_choice, forced_model=None, allow_fallback=True):
    """Run the transcription with `run_on(device, compute, model)` -> result dict; on a GPU failure run it again on the
    CPU. Returns (result, notes): `notes` are the lines the summary must show (fallback reason), never empty after a
    fallback. `run_on` raises ToolError when its run fails; with allow_fallback=False (--device cuda) that error and
    a CPU choice are final."""
    device, compute, model, reason = device_choice
    notes = []
    if reason:
        if not allow_fallback:
            raise ToolError("--device cuda was asked for but the GPU cannot be used: " + reason)
        notes.append("transcription ran on the CPU: " + reason)
    if forced_model:
        model = forced_model
    try:
        return run_on(device, compute, model), notes
    except ToolError as failure:
        if device == "cpu" or not allow_fallback:
            raise
        notes.append("GPU transcription failed (%s); transcription ran on the CPU instead" % short(str(failure)))
    cpu_model = forced_model or CPU_MODEL
    return run_on("cpu", CPU_COMPUTE, cpu_model), notes


def short(text, limit=300):
    text = " ".join(str(text).split())
    return text if len(text) <= limit else text[:limit - 3] + "..."


def segments_to_text(segments):
    return "".join("[%s -> %s] %s\n" % (format_time(s["start"]), format_time(s["end"]), s["text"]) for s in segments)


# ---------------------------------------------------------------------------------------------------------------------
# Tools and environment


def tool_home():
    override = os.environ.get(HOME_ENV)
    return Path(override) if override else Path.home() / ".raf" / "video-look"


def venv_python(home=None):
    home = home or tool_home()
    return home / "venv" / ("Scripts/python.exe" if IS_WINDOWS else "bin/python")


def models_dir(home=None):
    return (home or tool_home()) / "models"


def find_program(name, override_env):
    """Path of ffmpeg/ffprobe/yt-dlp: override variable, PATH, then the places winget and uv put them (a shell started
    before the install does not have them on PATH yet)."""
    override = os.environ.get(override_env)
    if override and Path(override).exists():
        return override
    found = shutil.which(name)
    if found:
        return found
    exe = name + (".exe" if IS_WINDOWS else "")
    candidates = [Path.home() / ".local" / "bin" / exe]
    if IS_WINDOWS:
        local = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local")) / "Microsoft" / "WinGet"
        candidates.append(local / "Links" / exe)
        candidates.extend(sorted((local / "Packages").glob("Gyan.FFmpeg*/ffmpeg-*/bin/" + exe)))
    for candidate in candidates:
        if candidate.exists():
            return str(candidate)
    return None


def require_program(name, override_env, hint):
    path = find_program(name, override_env)
    if not path:
        raise ToolError("%s was not found. %s" % (name, hint))
    return path


def ffmpeg_path():
    return require_program("ffmpeg", "VIDEO_LOOK_FFMPEG", "Install it: winget install --id Gyan.FFmpeg --exact "
                           "(or set VIDEO_LOOK_FFMPEG to the executable).")


def ffprobe_path():
    return require_program("ffprobe", "VIDEO_LOOK_FFPROBE", "It comes with ffmpeg (winget install --id Gyan.FFmpeg).")


def ytdlp_command():
    """The yt-dlp command as an argument list; VIDEO_LOOK_YTDLP may name a .py script (run with this Python) instead
    of an executable, which is how the tests substitute a fake."""
    path = require_program("yt-dlp", "VIDEO_LOOK_YTDLP", "Install it: uv tool install yt-dlp.")
    return [sys.executable, "-I", path] if path.lower().endswith(".py") else [path]


def find_font():
    override = os.environ.get("VIDEO_LOOK_FONT")
    candidates = [override] if override else []
    candidates += ["C:/Windows/Fonts/consola.ttf", "C:/Windows/Fonts/arial.ttf",
                   "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", "/usr/share/fonts/TTF/DejaVuSansMono.ttf",
                   "/System/Library/Fonts/Menlo.ttc", "/Library/Fonts/Arial.ttf"]
    for candidate in candidates:
        if candidate and Path(candidate).exists():
            return candidate
    return None


def run_quiet(command, timeout=None, **kwargs):
    """Run a command hidden; return CompletedProcess with decoded text output (utf-8, undecodable bytes replaced)."""
    done = process_spawn.run(command, capture_output=True, stdin=subprocess.DEVNULL, timeout=timeout, **kwargs)
    return subprocess.CompletedProcess(done.args, done.returncode,
                                       done.stdout.decode("utf-8", errors="replace"),
                                       done.stderr.decode("utf-8", errors="replace"))


def gpu_free_mib():
    """Free GPU memory (MiB) of the first NVIDIA GPU, or None when there is none or nvidia-smi does not answer."""
    smi = shutil.which("nvidia-smi")
    if not smi:
        return None
    try:
        done = run_quiet([smi, "--query-gpu=memory.free", "--format=csv,noheader,nounits"], timeout=20)
    except (OSError, subprocess.SubprocessError):
        return None
    if done.returncode != 0:
        return None
    match = re.search(r"\d+", done.stdout)
    return int(match.group(0)) if match else None


# ---------------------------------------------------------------------------------------------------------------------
# Probing, sources


def probe(path):
    """Facts about a media file from ffprobe: duration, video size, fps, audio streams."""
    done = run_quiet([ffprobe_path(), "-v", "error", "-print_format", "json", "-show_format", "-show_streams", str(path)])
    if done.returncode != 0:
        raise ToolError("ffprobe could not read %s: %s" % (path, short(done.stderr)))
    data = json.loads(done.stdout or "{}")
    streams = data.get("streams", [])
    video = next((s for s in streams if s.get("codec_type") == "video"
                  and not (s.get("disposition") or {}).get("attached_pic")), None)
    audio = [s for s in streams if s.get("codec_type") == "audio"]
    if video is None:
        raise ToolError("%s has no video stream" % path)
    duration = float((data.get("format") or {}).get("duration") or video.get("duration") or 0)
    numerator, _, denominator = (video.get("avg_frame_rate") or "0/1").partition("/")
    try:
        fps = float(numerator) / float(denominator or 1)
    except (ValueError, ZeroDivisionError):
        fps = 0.0
    rotation = 0
    for side in video.get("side_data_list") or []:
        if "rotation" in side:
            rotation = int(round(float(side["rotation"])))
    width, height = int(video["width"]), int(video["height"])
    if abs(rotation) % 180 == 90:
        width, height = height, width  # ffmpeg autorotates, so frames come out turned
    audio_language = next(((a.get("tags") or {}).get("language") for a in audio if (a.get("tags") or {}).get("language")), None)
    if audio_language in ("und", ""):
        audio_language = None
    return {"duration": duration, "width": width, "height": height, "fps": fps, "has_audio": bool(audio),
            "audio_language": audio_language, "video_codec": video.get("codec_name")}


def is_url(source):
    return bool(URL_RE.match(source)) and not re.match(r"^[a-zA-Z]:[\\/]", source)


def fetch_url(url, out_dir, lang, max_height, want_subs, cookies_browser=None):
    """Download `url` with yt-dlp into out_dir. Returns (video_path, info) where info has title, language and
    subtitles = (path, code) of a manually written subtitle track or None. `cookies_browser` is passed to yt-dlp's
    --cookies-from-browser (sites that ask to sign in or prove the visitor is not a bot)."""
    ytdlp = ytdlp_command()
    if cookies_browser:
        ytdlp += ["--cookies-from-browser", cookies_browser]
    info = {}
    listing = run_quiet(ytdlp + ["-J", "--no-playlist", "--no-warnings", url], timeout=300)
    if listing.returncode == 0:
        try:
            info = json.loads(listing.stdout)
        except ValueError:
            info = {}
    elif "Unsupported URL" in listing.stderr or "ERROR" in listing.stderr:
        raise ToolError("yt-dlp could not read %s: %s" % (url, short(listing.stderr)))
    manual = list((info.get("subtitles") or {}).keys())
    manual = [code for code in manual if code != "live_chat"]
    sub_code = choose_subtitle_language(manual, lang, info.get("language")) if want_subs else None
    command = ytdlp + ["--no-playlist", "--no-warnings", "--newline",
                       "-f", "bv*[height<=%d]+ba/b[height<=%d]/b" % (max_height, max_height),
                       "--merge-output-format", "mp4", "-o", str(out_dir / "source.%(ext)s")]
    if sub_code:
        command += ["--write-subs", "--sub-langs", sub_code, "--sub-format", "vtt/srt/best", "--convert-subs", "srt"]
    command.append(url)
    done = run_quiet(command, timeout=3600)
    if done.returncode != 0:
        raise ToolError("yt-dlp failed for %s: %s" % (url, short(done.stderr or done.stdout)))
    videos = sorted(p for p in out_dir.glob("source.*") if p.suffix.lower() in
                    (".mp4", ".mkv", ".webm", ".mov", ".avi", ".m4v", ".flv", ".ogv", ".ts"))
    if not videos:
        raise ToolError("yt-dlp finished but no video file appeared in %s" % out_dir)
    subtitles = None
    if sub_code:
        files = sorted(out_dir.glob("source.*.srt"))
        if files:
            subtitles = (files[0], sub_code)
    return videos[0], {"title": info.get("title"), "language": info.get("language"), "subtitles": subtitles,
                       "uploader": info.get("uploader"), "url": url, "subtitle_languages": manual}


def sidecar_subtitles(video, lang):
    """A subtitle file next to a local video (name.srt, name.en.srt, name.vtt ...), or None."""
    found = []
    for suffix in (".srt", ".vtt"):
        found += sorted(video.parent.glob(glob_escape(video.stem) + "*" + suffix))
    if not found:
        return None
    if lang:
        for path in found:
            if path.stem.lower().endswith("." + lang.lower()):
                return path, lang
    return found[0], (found[0].stem.rsplit(".", 1)[1] if "." in found[0].stem else None)


def glob_escape(text):
    return re.sub(r"([\[\]*?])", r"[\1]", text)


# ---------------------------------------------------------------------------------------------------------------------
# Frames and sheets


def detect_scenes(video, threshold):
    """[(time, score)] of scene changes, from ffmpeg's scene score on a 3 fps, 320 px sample."""
    threads = str(max(1, (os.cpu_count() or 2) - 1))
    graph = "fps=%d,scale=%d:-2,select=gt(scene\\,%s),metadata=print:file=-" % (SCENE_SAMPLE_FPS, SCENE_WIDTH, threshold)
    done = run_quiet([ffmpeg_path(), "-hide_banner", "-nostats", "-loglevel", "error", "-threads", threads, "-i", str(video),
                      "-an", "-sn", "-vf", graph, "-f", "null", "-"])
    scenes, current = [], None
    for line in done.stdout.splitlines():
        match = re.search(r"pts_time:([0-9.]+)", line)
        if match:
            current = float(match.group(1))
            continue
        match = re.search(r"lavfi\.scene_score=([0-9.]+)", line)
        if match and current is not None:
            scenes.append((current, float(match.group(1))))
            current = None
    return scenes


def extract_tile(video, time_s, width, height, label, font, out_path):
    command = [ffmpeg_path(), "-hide_banner", "-loglevel", "error", "-y", "-ss", "%.3f" % time_s, "-i", str(video),
               "-frames:v", "1", "-an", "-sn", "-vf", stamp_filter(width, height, label, font), str(out_path)]
    done = run_quiet(command, timeout=300)
    if done.returncode != 0 or not out_path.exists():
        raise ToolError("could not extract the frame at %s: %s" % (format_time(time_s), short(done.stderr)))


def build_sheets(video, info, frames, grid, out_dir, image_format):
    """Write the contact sheets; returns [{path, tiles: [{index, time, kind}], ...}] and warnings."""
    cols, rows = grid
    width, height = tile_size(cols, rows, info["width"], info["height"])
    font = find_font()
    warnings = []
    if not font:
        warnings.append("no font file found: tiles are stamped with ffmpeg's default font if it has one "
                        "(set VIDEO_LOOK_FONT to a .ttf)")
    work = Path(tempfile.mkdtemp(prefix="tiles-", dir=str(out_dir)))
    sheets = []
    try:
        numbered = [(index + 1, t, kind) for index, (t, kind) in enumerate(frames)]
        workers = max(1, min(FRAME_WORKERS_CAP, (os.cpu_count() or 2) - 1))
        for sheet_index, group in enumerate(split_sheets(numbered, cols * rows), start=1):
            tile_files = []
            jobs = []
            with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
                for position, (index, t, kind) in enumerate(group):
                    path = work / ("s%02d_%03d.png" % (sheet_index, position))
                    tile_files.append(path)
                    label = "#%d %s" % (index, format_time(t))
                    jobs.append(pool.submit(extract_tile, video, t, width, height, label, font, path))
                for job in jobs:
                    job.result()
            first, last = group[0][1], group[-1][1]
            name = "sheet-%02d_%s_to_%s.%s" % (sheet_index, stem_time(first), stem_time(last), image_format)
            sheet_path = out_dir / name
            quality = ["-q:v", str(JPEG_QUALITY)] if image_format == "jpg" else []
            command = [ffmpeg_path(), "-hide_banner", "-loglevel", "error", "-y", "-framerate", "1",
                       "-i", str(work / ("s%02d_%%03d.png" % sheet_index)),
                       "-vf", "tile=%dx%d:padding=%d:margin=%d:color=black" % (cols, rows, TILE_GAP, TILE_GAP),
                       "-frames:v", "1"] + quality + [str(sheet_path)]
            done = run_quiet(command, timeout=300)
            if done.returncode != 0 or not sheet_path.exists():
                raise ToolError("could not assemble %s: %s" % (name, short(done.stderr)))
            sheets.append({"path": str(sheet_path), "tiles": [{"index": i, "time": t, "kind": k} for i, t, k in group],
                           "size": [cols * width + TILE_GAP * (cols + 1), rows * height + TILE_GAP * (rows + 1)]})
    finally:
        shutil.rmtree(work, ignore_errors=True)
    return sheets, warnings, (width, height)


# ---------------------------------------------------------------------------------------------------------------------
# Transcription


def extract_audio(video, out_path):
    done = run_quiet([ffmpeg_path(), "-hide_banner", "-loglevel", "error", "-y", "-i", str(video), "-vn", "-sn",
                      "-ac", "1", "-ar", str(AUDIO_SAMPLE_RATE), "-c:a", "pcm_s16le", str(out_path)], timeout=3600)
    if done.returncode != 0 or not out_path.exists():
        raise ToolError("could not extract the audio: " + short(done.stderr))


def run_worker(audio_path, result_path, device, compute, model, lang):
    """One transcription run in the tool's own environment; ToolError when it fails (a crash included)."""
    python = venv_python()
    worker = Path(__file__).resolve().with_name(WORKER_NAME)
    if not python.exists():
        raise ToolError("the transcription environment is missing; run: python -I \"%s\" setup (looked for %s)"
                        % (Path(__file__).resolve(), python))
    command = [str(python), "-I", str(worker), "--audio", str(audio_path), "--out", str(result_path), "--device", device,
               "--compute-type", compute, "--model", model, "--models-dir", str(models_dir()),
               "--cpu-threads", str(max(1, (os.cpu_count() or 2) - 2))]
    if lang:
        command += ["--lang", lang]
    if result_path.exists():
        result_path.unlink()
    done = run_quiet(command, timeout=6 * 3600)
    if done.returncode != 0 or not result_path.exists():
        raise ToolError("transcription worker exited with %d: %s" % (done.returncode, short(done.stderr or done.stdout)))
    return json.loads(result_path.read_text(encoding="utf-8"))


def transcribe(video, out_dir, lang, device, forced_model):
    audio = out_dir / "audio-16k.wav"
    result_path = out_dir / "transcript.json"
    extract_audio(video, audio)
    try:
        choice = choose_device(device, gpu_free_mib() if device != "cpu" else None)
        return transcribe_with_fallback(
            lambda dev, compute, model: run_worker(audio, result_path, dev, compute, model, lang), choice, forced_model,
            allow_fallback=device != "cuda")
    finally:
        try:
            audio.unlink()
        except OSError:
            pass


# ---------------------------------------------------------------------------------------------------------------------
# Commands


def fresh_output_dir(out, label):
    if out:
        path = Path(out).expanduser().resolve()
        path.mkdir(parents=True, exist_ok=True)
        return path
    safe = re.sub(r"[^A-Za-z0-9._-]+", "-", label)[:40].strip("-") or "video"
    return Path(tempfile.mkdtemp(prefix="video-look-%s-" % safe)).resolve()


def source_label(source):
    if is_url(source):
        return re.sub(r"^[a-zA-Z][a-zA-Z0-9+.-]*://", "", source).split("?")[0].rstrip("/").split("/")[-1] or "url"
    return Path(source).stem


def resolve_source(source, out_dir, lang, max_height, want_subs, cookies_browser=None):
    """The local video path plus extra facts (title, subtitles) for a file or URL source."""
    if is_url(source):
        return fetch_url(source, out_dir, lang, max_height, want_subs, cookies_browser)
    path = Path(source).expanduser()
    if not path.is_file():
        raise ToolError("no such file: %s" % source)
    extra = {"title": path.name, "language": None, "subtitles": sidecar_subtitles(path, lang) if want_subs else None}
    return path.resolve(), extra


def command_look(args):
    out_dir = fresh_output_dir(args.out, source_label(args.source))
    video, extra = resolve_source(args.source, out_dir, args.lang, args.max_height, not args.no_subs, args.cookies_from_browser)
    info = probe(video)
    lines, notes = [], []
    summary = {"source": args.source, "video": str(video), "out": str(out_dir), "title": extra.get("title"),
               "duration": info["duration"], "width": info["width"], "height": info["height"], "fps": info["fps"],
               "has_audio": info["has_audio"]}

    sheets = []
    if not args.no_frames:
        grid = parse_grid(args.grid)
        budget = min(args.max_frames or MAX_FRAMES, frame_budget(info["duration"], info["fps"]))
        scenes = detect_scenes(video, args.scene_threshold) if info["duration"] > 0 else []
        frames = plan_frames(info["duration"], scenes, budget)
        sheets, warnings, tile = build_sheets(video, info, frames, grid, out_dir, args.format)
        notes += warnings
        summary.update({"frames": len(frames), "scene_frames": sum(1 for _, k in frames if k == "scene"),
                        "grid": "%dx%d" % grid, "tile_size": list(tile), "sheets": sheets})
        (out_dir / "frames.json").write_text(json.dumps(summary["sheets"], indent=2), encoding="utf-8")

    transcript = None
    if not args.no_transcript:
        transcript = produce_transcript(args, video, extra, info, out_dir, notes, summary)

    summary["notes"] = notes
    (out_dir / "summary.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False), encoding="utf-8")
    print_summary(summary, transcript, sheets, out_dir)
    return 0


def produce_transcript(args, video, extra, info, out_dir, notes, summary):
    """Write transcript.txt/json and record how it was made; returns {path, segments, language, engine} or None."""
    segments, language, engine = None, None, None
    subtitles = extra.get("subtitles")
    if subtitles and not args.no_subs:
        path, code = subtitles
        segments = parse_subtitles(Path(path).read_text(encoding="utf-8", errors="replace"))
        if segments:
            language, engine = code, "existing subtitles (%s, written by hand): %s" % (code, Path(path).name)
        else:
            notes.append("the subtitle file %s had no readable cues; the speech was transcribed instead" % Path(path).name)
    if segments is None:
        if not info["has_audio"]:
            notes.append("the video has no audio track: no transcript")
            summary["transcript"] = None
            return None
        try:
            result, extra_notes = transcribe(video, out_dir, args.lang, args.device, args.model)
        except ToolError as failure:
            notes.append("transcription failed: " + short(str(failure), 600))
            summary["transcript"] = None
            return None
        notes += extra_notes
        segments, language = result["segments"], result.get("language")
        probability = result.get("language_probability")
        engine = "faster-whisper %s on %s (%s)" % (result["model"], result["device"].upper(), result["compute_type"])
        summary["transcription_seconds"] = result.get("seconds")
        summary["audio_language_probability"] = probability
        summary["transcription_device"] = result["device"]
    txt = out_dir / "transcript.txt"
    txt.write_text(segments_to_text(segments), encoding="utf-8")
    (out_dir / "transcript.json").write_text(json.dumps(
        {"language": language, "engine": engine, "segments": segments}, indent=2, ensure_ascii=False), encoding="utf-8")
    summary["transcript"] = str(txt)
    summary["audio_language"] = language or info["audio_language"]
    summary["transcript_engine"] = engine
    summary["segments"] = len(segments)
    return {"path": str(txt), "segments": len(segments), "language": language, "engine": engine}


def print_summary(summary, transcript, sheets, out_dir):
    duration = summary["duration"]
    language = summary.get("audio_language") or "unknown"
    if summary.get("audio_language_probability") is not None and not summary.get("transcript_engine", "").startswith("existing"):
        language += " (detected, p=%.2f)" % summary["audio_language_probability"]
    if not summary["has_audio"]:
        audio = "audio: none"
    elif language == "unknown":
        audio = "audio: present (language not determined)"
    else:
        audio = "audio: " + language
    print("video-look: %s" % summary["source"])
    if summary.get("title") and summary["title"] != Path(summary["source"]).name:
        print("title: %s" % summary["title"])
    print("duration %s | %dx%d | %.2f fps | %s%s" % (format_time(duration), summary["width"], summary["height"],
                                                 summary["fps"], audio,
                                                 " | %d frames (%d at scene changes) in %d sheet(s) of %s" % (
                                                     summary["frames"], summary["scene_frames"], len(sheets), summary["grid"])
                                                 if "frames" in summary else ""))
    print("folder: %s" % out_dir)
    if sheets:
        print("sheets (open with the image reader; each tile is stamped '#n HH:MM:SS.d'):")
        for sheet in sheets:
            first, last = sheet["tiles"][0], sheet["tiles"][-1]
            print("  %s  (tiles #%d-#%d, %s - %s)" % (sheet["path"], first["index"], last["index"],
                                                      format_time(first["time"]), format_time(last["time"])))
    if transcript:
        print("transcript: %s  (%d segments, %s)" % (transcript["path"], transcript["segments"], transcript["engine"]))
    else:
        print("transcript: none")
    for note in summary["notes"]:
        print("NOTE: " + note)
    script = Path(__file__).resolve()
    print('exact frame at a time: python -I "%s" frame "%s" <HH:MM:SS.s>' % (script, summary["video"]))


def command_frame(args):
    out_dir = fresh_output_dir(args.out, source_label(args.source))
    video, _ = resolve_source(args.source, out_dir, None, args.max_height, False, args.cookies_from_browser)
    info = probe(video)
    seconds = parse_time(args.time)
    if info["duration"] and seconds > info["duration"]:
        raise ToolError("the time %s is past the end of the video (%s)" % (format_time(seconds), format_time(info["duration"])))
    path = out_dir / ("frame_%s.png" % format_time(seconds, 1).replace(":", "-"))
    command = [ffmpeg_path(), "-hide_banner", "-loglevel", "error", "-y", "-ss", "%.3f" % seconds, "-i", str(video),
               "-frames:v", "1", "-an", "-sn", str(path)]
    done = run_quiet(command, timeout=300)
    if done.returncode != 0 or not path.exists():
        raise ToolError("could not extract the frame: " + short(done.stderr))
    print("frame at %s (%dx%d, full resolution): %s" % (format_time(seconds), info["width"], info["height"], path))
    return 0


def command_setup(args):
    home = tool_home()
    home.mkdir(parents=True, exist_ok=True)
    uv = shutil.which("uv") or str(Path.home() / ".local" / "bin" / ("uv.exe" if IS_WINDOWS else "uv"))
    if not Path(uv).exists() and not shutil.which("uv"):
        raise ToolError("uv was not found. Install it: winget install --id astral-sh.uv --exact (Windows) or see https://docs.astral.sh/uv/.")
    python = venv_python(home)
    if not python.exists():
        print("creating %s" % (home / "venv"))
        done = run_quiet([uv, "venv", str(home / "venv"), "--python", "3.12"], timeout=900)
        if done.returncode != 0:
            raise ToolError("uv venv failed: " + short(done.stderr))
    packages = ["faster-whisper"]
    if sys.platform in ("win32", "linux"):
        packages += ["nvidia-cublas-cu12", "nvidia-cudnn-cu12"]  # CUDA 12 runtime libraries ctranslate2 loads
    print("installing %s" % ", ".join(packages))
    done = run_quiet([uv, "pip", "install", "--python", str(python)] + packages, timeout=3600)
    if done.returncode != 0:
        raise ToolError("uv pip install failed: " + short(done.stderr))
    # Both models are fetched now: the CPU fallback must work offline and without a wait at the moment the GPU fails.
    models = [args.model] if args.model else [GPU_MODEL, CPU_MODEL]
    models_dir(home).mkdir(parents=True, exist_ok=True)
    worker = Path(__file__).resolve().with_name(WORKER_NAME)
    for model in models:
        print("fetching the model %s into %s" % (model, models_dir(home)))
        done = run_quiet([str(python), "-I", str(worker), "--fetch-model", model, "--models-dir", str(models_dir(home))],
                         timeout=3600)
        if done.returncode != 0:
            raise ToolError("model download failed: " + short(done.stderr or done.stdout))
        print(done.stdout.strip())
    print("setup done: %s" % home)
    return 0


def command_doctor(args):
    def line(name, value):
        print("%-14s %s" % (name, value))
    for name, env, in (("ffmpeg", "VIDEO_LOOK_FFMPEG"), ("ffprobe", "VIDEO_LOOK_FFPROBE"), ("yt-dlp", "VIDEO_LOOK_YTDLP")):
        line(name, find_program(name, env) or "MISSING")
    python = venv_python()
    line("venv", str(python) if python.exists() else "MISSING (run setup)")
    line("models dir", str(models_dir()))
    free = gpu_free_mib()
    line("GPU free", "no NVIDIA GPU answered" if free is None else "%d MiB (needs %d for %s)" % (free, GPU_MIN_FREE_MIB, GPU_MODEL))
    line("font", find_font() or "none found")
    if python.exists():
        worker = Path(__file__).resolve().with_name(WORKER_NAME)
        done = run_quiet([str(python), "-I", str(worker), "--probe-cuda"], timeout=120)
        line("CUDA", (done.stdout.strip() or done.stderr.strip() or "no answer").replace("\n", "; "))
    return 0


def build_parser():
    parser = argparse.ArgumentParser(prog="video-look", description=__doc__.split("\n\n")[0])
    sub = parser.add_subparsers(dest="command", required=True)

    look = sub.add_parser("look", help="sheets + transcript + summary (default when only a source is given)")
    look.add_argument("source", help="a video file or a URL (yt-dlp)")
    look.add_argument("--out", help="output folder (default: a fresh folder under $TEMP)")
    look.add_argument("--grid", default="%dx%d" % DEFAULT_GRID, help="tiles per sheet, COLSxROWS (default 3x3; 2x2 for small text, 4x4 for an overview)")
    look.add_argument("--max-frames", type=int, help="lower the frame cap (the cap is derived from the duration)")
    look.add_argument("--scene-threshold", type=float, default=SCENE_THRESHOLD, help="scene-change score 0..1 (default %.2f)" % SCENE_THRESHOLD)
    look.add_argument("--format", choices=("jpg", "png"), default="jpg", help="sheet image format (default jpg; png is lossless and larger)")
    look.add_argument("--lang", help="speech language code (default: auto-detect)")
    look.add_argument("--device", choices=("auto", "cuda", "cpu"), default="auto", help="transcription device (default auto: GPU, CPU fallback is reported)")
    look.add_argument("--model", help="Whisper model name (default: %s on the GPU, %s on the CPU)" % (GPU_MODEL, CPU_MODEL))
    look.add_argument("--no-subs", action="store_true", help="ignore existing subtitles and transcribe the audio")
    look.add_argument("--no-frames", action="store_true", help="transcript only")
    look.add_argument("--no-transcript", action="store_true", help="sheets only")
    look.add_argument("--max-height", type=int, default=DEFAULT_MAX_HEIGHT, help="URL download: largest video height (default %d)" % DEFAULT_MAX_HEIGHT)
    look.add_argument("--cookies-from-browser", metavar="BROWSER", help="URL download: let yt-dlp read this browser's cookies (chrome, firefox, edge ...) for sites that ask to sign in")
    look.set_defaults(handler=command_look)

    frame = sub.add_parser("frame", help="one full-resolution frame")
    frame.add_argument("source", help="a video file or a URL")
    frame.add_argument("time", help="seconds, MM:SS or HH:MM:SS.s")
    frame.add_argument("--out", help="output folder (default: a fresh folder under $TEMP)")
    frame.add_argument("--max-height", type=int, default=DEFAULT_MAX_HEIGHT)
    frame.add_argument("--cookies-from-browser", metavar="BROWSER")
    frame.set_defaults(handler=command_frame)

    setup = sub.add_parser("setup", help="create the transcription environment and download the model")
    setup.add_argument("--model", help="model to download (default %s)" % GPU_MODEL)
    setup.set_defaults(handler=command_setup)

    doctor = sub.add_parser("doctor", help="show installed pieces and the GPU state")
    doctor.set_defaults(handler=command_doctor)
    return parser


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv and argv[0] not in SUBCOMMANDS and argv[0] not in ("-h", "--help"):
        argv.insert(0, "look")
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, ValueError):
            pass
    args = build_parser().parse_args(argv)
    try:
        return args.handler(args)
    except ToolError as failure:
        print("video-look: " + str(failure), file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
