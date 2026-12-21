"""video-look: frame budget, sheet layout, timestamp math, subtitle preference, GPU/CPU choice and fallback, and the whole
`look` / `frame` flow on a small synthetic video made with ffmpeg (no network, no real model: the transcription worker is
replaced by a fake)."""
import contextlib
import importlib.util
import io
import json
import os
import shutil
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parent.parent / "video-look.py"
spec = importlib.util.spec_from_file_location("video_look", SCRIPT)
vl = importlib.util.module_from_spec(spec)
spec.loader.exec_module(vl)

HAS_FFMPEG = vl.find_program("ffmpeg", "VIDEO_LOOK_FFMPEG") is not None and vl.find_program("ffprobe", "VIDEO_LOOK_FFPROBE") is not None

# Invented subtitle text (never taken from a real video).
SUBTITLE_SRT = "1\n00:00:01,000 --> 00:00:03,500\nThe <i>blue</i> kettle sings.\n\n2\n00:00:04,000 --> 00:00:06,000\nSecond cue here.\n"


def run_main(argv):
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        code = vl.main(argv)
    return code, out.getvalue(), err.getvalue()


class FrameBudgetTest(unittest.TestCase):
    def test_short_clip_gets_the_floor(self):
        self.assertEqual(vl.frame_budget(20), 9)
        self.assertEqual(vl.frame_budget(3), 9)

    def test_budget_follows_duration_one_frame_per_five_seconds(self):
        self.assertEqual(vl.frame_budget(100), 20)
        self.assertEqual(vl.frame_budget(101), 21)

    def test_cap_for_long_video(self):
        self.assertEqual(vl.frame_budget(3600), vl.MAX_FRAMES)
        self.assertEqual(vl.frame_budget(10 * 3600), vl.MAX_FRAMES)

    def test_zero_duration_is_one_frame_and_low_fps_clip_cannot_exceed_its_frames(self):
        self.assertEqual(vl.frame_budget(0), 1)
        self.assertEqual(vl.frame_budget(2, fps=1), 2)  # two frames exist in a 2 s clip at 1 fps

    def test_grid_times_are_slice_midpoints(self):
        self.assertEqual(vl.grid_times(10, 5), [1.0, 3.0, 5.0, 7.0, 9.0])
        self.assertEqual(vl.grid_times(10, 0), [])


class PlanFramesTest(unittest.TestCase):
    def test_never_more_than_the_budget_and_sorted(self):
        scenes = [(t, 0.5 + t / 1000) for t in range(2, 300, 3)]
        for duration, budget in ((300, 60), (20, 9), (3600, 72)):
            frames = vl.plan_frames(duration, scenes, budget)
            self.assertLessEqual(len(frames), budget)
            self.assertEqual(frames, sorted(frames))
            self.assertTrue(all(0 <= t <= duration for t, _ in frames))

    def test_scene_frames_take_at_most_half_and_strongest_win(self):
        scenes = [(10, 0.9), (20, 0.4), (30, 0.8), (40, 0.35), (50, 0.7), (60, 0.31)]
        frames = vl.plan_frames(100, scenes, 6)
        picked = sorted(round(t - vl.SCENE_FRAME_OFFSET) for t, kind in frames if kind == "scene")
        self.assertEqual(picked, [10, 30, 50])  # 3 slots, the three highest scores

    def test_no_scenes_means_an_even_grid_of_the_whole_budget(self):
        frames = vl.plan_frames(90, [], 9)
        self.assertEqual([kind for _, kind in frames], ["grid"] * 9)
        self.assertEqual([t for t, _ in frames], vl.grid_times(90, 9))

    def test_grid_point_next_to_a_scene_frame_is_dropped(self):
        frames = vl.plan_frames(100, [(5.0, 0.9)], 4)  # scene frame at 5.15; no grid frame within 100/4/4 s of it
        self.assertEqual(sum(1 for _, kind in frames if kind == "scene"), 1)
        near = [t for t, kind in frames if kind == "grid" and abs(t - 5.15) < 100 / 4 / 4]
        self.assertEqual(near, [])

    def test_dropped_grid_points_are_replaced_so_the_budget_is_still_filled(self):
        # 20 s, budget 9: cuts at 7 and 14 swallow two of the seven grid points; the grid is made finer.
        frames = vl.plan_frames(20, [(7.0, 0.9), (14.0, 0.8)], 9)
        self.assertEqual(len(frames), 9)
        self.assertEqual(sum(1 for _, kind in frames if kind == "scene"), 2)
        self.assertEqual(len({t for t, _ in frames}), 9)

    def test_zero_duration_is_a_single_frame(self):
        self.assertEqual(vl.plan_frames(0, [], 1), [(0.0, "grid")])

    def test_scene_frame_is_clamped_inside_the_video(self):
        frames = vl.plan_frames(10, [(9.99, 0.9)], 4)
        self.assertTrue(all(t <= 10 for t, _ in frames))


class SheetLayoutTest(unittest.TestCase):
    def check_fits(self, cols, rows, vw, vh):
        tw, th = vl.tile_size(cols, rows, vw, vh)
        sheet_w = cols * tw + vl.TILE_GAP * (cols + 1)
        sheet_h = rows * th + vl.TILE_GAP * (rows + 1)
        self.assertLessEqual(max(sheet_w, sheet_h), vl.SHEET_MAX_LONG_EDGE)
        self.assertLessEqual(sheet_w * sheet_h, vl.SHEET_MAX_PIXELS)
        self.assertEqual((tw % 2, th % 2), (0, 0))
        self.assertAlmostEqual(tw / th, vw / vh, delta=0.03)
        return tw, th

    def test_sheets_of_common_videos_fit_the_reader_limits(self):
        for grid in ((3, 3), (4, 4), (2, 2), (3, 2), (1, 1)):
            for size in ((1920, 1080), (1280, 720), (1080, 1920), (640, 480), (3840, 2160), (2560, 1080)):
                self.check_fits(*grid, *size)

    def test_3x3_of_16_9_is_near_the_stated_1400x800(self):
        tw, th = self.check_fits(3, 3, 1920, 1080)
        self.assertEqual((tw, th), (468, 262))  # sheet 1420x802 = 1.14 MP, just inside the 1.15 MP limit

    def test_never_upscales_a_small_source(self):
        tw, th = self.check_fits(2, 2, 320, 180)
        self.assertEqual((tw, th), (320, 180))

    def test_split_sheets_chunks_in_order(self):
        sheets = vl.split_sheets(list(range(20)), 9)
        self.assertEqual([len(s) for s in sheets], [9, 9, 2])
        self.assertEqual(sheets[2], [18, 19])

    def test_stamp_filter_scales_pads_and_escapes_colons(self):
        graph = vl.stamp_filter(460, 258, "#3 00:01:23.4", "C:\\Windows\\Fonts\\arial.ttf")
        self.assertIn("scale=460:258", graph)
        self.assertIn("pad=460:258", graph)
        self.assertIn("text='#3 00\\:01\\:23.4'", graph)
        self.assertIn("fontfile='C\\:/Windows/Fonts/arial.ttf'", graph)
        self.assertIn("fontsize=19", graph)  # 7.5% of 258

    def test_stamp_font_has_a_legible_floor(self):
        self.assertIn("fontsize=%d" % vl.STAMP_MIN_PX, vl.stamp_filter(100, 60, "x", None))

    def test_parse_grid(self):
        self.assertEqual(vl.parse_grid("4x4"), (4, 4))
        self.assertEqual(vl.parse_grid(" 3 X 2 "), (3, 2))
        for bad in ("3", "0x3", "9x9", "axb"):
            with self.assertRaises(vl.ToolError):
                vl.parse_grid(bad)


class TimeTest(unittest.TestCase):
    def test_format_time_fixed_width(self):
        self.assertEqual(vl.format_time(0), "00:00:00.0")
        self.assertEqual(vl.format_time(83.46), "00:01:23.5")
        self.assertEqual(vl.format_time(3725.04), "01:02:05.0")
        self.assertEqual(vl.format_time(59.96), "00:01:00.0")  # rounds up across the minute

    def test_stem_time(self):
        self.assertEqual(vl.stem_time(83.4), "00h01m23s")

    def test_parse_time_forms(self):
        self.assertEqual(vl.parse_time("83.5"), 83.5)
        self.assertEqual(vl.parse_time("1:23.5"), 83.5)
        self.assertEqual(vl.parse_time("01:02:03"), 3723)
        for bad in ("", "a:b", "1:2:3:4", "-5"):
            with self.assertRaises(vl.ToolError):
                vl.parse_time(bad)


class SubtitleTest(unittest.TestCase):
    def test_parse_srt_strips_tags_and_joins_lines(self):
        segments = vl.parse_subtitles(SUBTITLE_SRT)
        self.assertEqual(segments, [{"start": 1.0, "end": 3.5, "text": "The blue kettle sings."},
                                    {"start": 4.0, "end": 6.0, "text": "Second cue here."}])

    def test_parse_vtt_with_header_and_cue_ids(self):
        vtt = "WEBVTT\nKind: captions\n\nintro\n00:01.000 --> 00:02.500 align:start\nHello <c.yellow>there</c>\nsecond line\n\n01:00:00.000 --> 01:00:01.000\nLate\n"
        segments = vl.parse_subtitles(vtt)
        self.assertEqual(segments[0], {"start": 1.0, "end": 2.5, "text": "Hello there second line"})
        self.assertEqual(segments[1]["start"], 3600.0)

    def test_choose_language_prefers_request_then_video_language(self):
        manual = ["en", "ru", "de"]
        self.assertEqual(vl.choose_subtitle_language(manual, "de", "en"), "de")
        self.assertEqual(vl.choose_subtitle_language(manual, None, "ru"), "ru")
        self.assertEqual(vl.choose_subtitle_language(["en-US"], None, "en"), "en-US")
        self.assertEqual(vl.choose_subtitle_language(["fr"], None, None), "fr")  # the only one offered
        self.assertIsNone(vl.choose_subtitle_language(["fr", "de"], None, None))
        self.assertIsNone(vl.choose_subtitle_language(["fr"], "ja", None))  # explicit language not offered: Whisper
        self.assertIsNone(vl.choose_subtitle_language([], "en", "en"))


class DeviceChoiceTest(unittest.TestCase):
    def test_gpu_when_enough_memory(self):
        self.assertEqual(vl.choose_device("auto", 8000), ("cuda", vl.GPU_COMPUTE, vl.GPU_MODEL, ""))

    def test_cpu_when_no_gpu_answers_and_the_reason_is_given(self):
        device, compute, model, reason = vl.choose_device("auto", None)
        self.assertEqual((device, compute, model), ("cpu", vl.CPU_COMPUTE, vl.CPU_MODEL))
        self.assertIn("nvidia-smi", reason)

    def test_cpu_when_vram_is_short(self):
        device, _, _, reason = vl.choose_device("auto", vl.GPU_MIN_FREE_MIB - 1)
        self.assertEqual(device, "cpu")
        self.assertIn(str(vl.GPU_MIN_FREE_MIB - 1), reason)

    def test_cpu_requested_has_no_complaint(self):
        self.assertEqual(vl.choose_device("cpu", 16000)[3], "")


class FallbackTest(unittest.TestCase):
    def make_runner(self, fail_on=()):
        calls = []

        def run_on(device, compute, model):
            calls.append((device, compute, model))
            if device in fail_on:
                raise vl.ToolError("CUDA failed to initialize")
            return {"device": device, "model": model}
        return run_on, calls

    def test_gpu_failure_falls_back_to_cpu_and_says_so(self):
        run_on, calls = self.make_runner(fail_on=("cuda",))
        result, notes = vl.transcribe_with_fallback(run_on, vl.choose_device("auto", 9000))
        self.assertEqual([c[0] for c in calls], ["cuda", "cpu"])
        self.assertEqual(calls[1][1:], (vl.CPU_COMPUTE, vl.CPU_MODEL))  # the CPU run uses the CPU model
        self.assertEqual(result["device"], "cpu")
        self.assertEqual(len(notes), 1)
        self.assertIn("GPU transcription failed", notes[0])
        self.assertIn("CUDA failed to initialize", notes[0])

    def test_unusable_gpu_goes_straight_to_cpu_with_the_reason(self):
        run_on, calls = self.make_runner()
        result, notes = vl.transcribe_with_fallback(run_on, vl.choose_device("auto", 1000))
        self.assertEqual([c[0] for c in calls], ["cpu"])
        self.assertIn("CPU", notes[0])
        self.assertIn("1000 MiB", notes[0])

    def test_gpu_success_has_no_notes(self):
        run_on, calls = self.make_runner()
        _, notes = vl.transcribe_with_fallback(run_on, vl.choose_device("auto", 9000))
        self.assertEqual((notes, [c[0] for c in calls]), ([], ["cuda"]))

    def test_cpu_failure_is_final(self):
        run_on, calls = self.make_runner(fail_on=("cpu",))
        with self.assertRaises(vl.ToolError):
            vl.transcribe_with_fallback(run_on, vl.choose_device("cpu", None))
        self.assertEqual(len(calls), 1)

    def test_strict_cuda_does_not_fall_back(self):
        run_on, calls = self.make_runner(fail_on=("cuda",))
        with self.assertRaises(vl.ToolError):
            vl.transcribe_with_fallback(run_on, vl.choose_device("cuda", 9000), allow_fallback=False)
        self.assertEqual([c[0] for c in calls], ["cuda"])
        with self.assertRaises(vl.ToolError):
            vl.transcribe_with_fallback(run_on, vl.choose_device("cuda", 100), allow_fallback=False)

    def test_forced_model_is_used_on_both_devices(self):
        run_on, calls = self.make_runner(fail_on=("cuda",))
        vl.transcribe_with_fallback(run_on, vl.choose_device("auto", 9000), forced_model="tiny")
        self.assertEqual([c[2] for c in calls], ["tiny", "tiny"])


class SourceTest(unittest.TestCase):
    def test_is_url_not_a_windows_drive_path(self):
        self.assertTrue(vl.is_url("https://example.org/v.mp4"))
        self.assertFalse(vl.is_url("C:\\videos\\a.mp4"))
        self.assertFalse(vl.is_url("C:/videos/a.mp4"))
        self.assertFalse(vl.is_url("clips/a.mp4"))

    def test_bare_source_means_look(self):
        with mock.patch.object(vl, "command_look", return_value=0) as look:
            self.assertEqual(vl.main(["x.mp4", "--grid", "4x4"]), 0)
        args = look.call_args[0][0]
        self.assertEqual((args.source, args.grid), ("x.mp4", "4x4"))

    def test_explicit_subcommands_are_not_treated_as_sources(self):
        with mock.patch.object(vl, "command_doctor", return_value=0) as doctor:
            self.assertEqual(vl.main(["doctor"]), 0)
        self.assertEqual(doctor.call_count, 1)


@unittest.skipUnless(HAS_FFMPEG, "ffmpeg and ffprobe are needed for the synthetic video")
class FlowTest(unittest.TestCase):
    """The whole tool on a 20 s synthetic video: three different pictures (two cuts) and a sine tone."""

    @classmethod
    def setUpClass(cls):
        cls.root = Path(tempfile.mkdtemp(prefix="video-look-test-"))
        cls.video = cls.root / "synthetic clip.mp4"
        ffmpeg = vl.ffmpeg_path()
        graph = ("[0:v]trim=duration=7,setpts=PTS-STARTPTS[a];[1:v]trim=duration=7,setpts=PTS-STARTPTS[b];"
                 "[2:v]trim=duration=6,setpts=PTS-STARTPTS[c];[a][b][c]concat=n=3:v=1:a=0[v]")
        done = vl.run_quiet([ffmpeg, "-hide_banner", "-loglevel", "error", "-y",
                             "-f", "lavfi", "-i", "testsrc=size=640x360:rate=25:duration=7",
                             "-f", "lavfi", "-i", "smptebars=size=640x360:rate=25:duration=7",
                             "-f", "lavfi", "-i", "mandelbrot=size=640x360:rate=25",
                             "-f", "lavfi", "-i", "sine=frequency=440:duration=20",
                             "-filter_complex", graph, "-map", "[v]", "-map", "3:a", "-t", "20", "-pix_fmt", "yuv420p",
                             "-c:v", "libx264", "-c:a", "aac", str(cls.video)])
        if done.returncode != 0:
            raise RuntimeError("could not make the synthetic video: " + done.stderr)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.root, ignore_errors=True)

    def setUp(self):
        self.out = self.root / ("out-%d" % len(list(self.root.glob("out-*"))))
        self.home = self.root / "home"
        patcher = mock.patch.dict(os.environ, {vl.HOME_ENV: str(self.home)})
        patcher.start()
        self.addCleanup(patcher.stop)

    def look(self, *extra):
        return run_main(["look", str(self.video), "--out", str(self.out)] + list(extra))

    def test_probe_reads_the_synthetic_video(self):
        info = vl.probe(self.video)
        self.assertAlmostEqual(info["duration"], 20.0, delta=0.2)
        self.assertEqual((info["width"], info["height"]), (640, 360))
        self.assertAlmostEqual(info["fps"], 25.0, delta=0.01)
        self.assertTrue(info["has_audio"])

    def test_scene_detection_finds_the_two_cuts(self):
        times = [t for t, _ in vl.detect_scenes(self.video, vl.SCENE_THRESHOLD)]
        self.assertEqual(len(times), 2, times)
        self.assertAlmostEqual(times[0], 7.0, delta=0.5)
        self.assertAlmostEqual(times[1], 14.0, delta=0.5)

    def test_look_writes_sheets_and_prints_their_paths(self):
        code, out, err = self.look("--no-transcript")
        self.assertEqual(code, 0, err)
        sheets = sorted(self.out.glob("sheet-*.jpg"))
        self.assertEqual(len(sheets), 1)  # 20 s -> 9 frames -> one 3x3 sheet
        self.assertIn(str(sheets[0]), out)
        self.assertIn("duration 00:00:20.0", out)
        self.assertIn("640x360", out)
        self.assertIn("25.00 fps", out)
        self.assertIn("9 frames (2 at scene changes)", out)
        self.assertIn("transcript: none", out)
        width, height = (int(v) for v in vl.run_quiet([vl.ffprobe_path(), "-v", "error", "-show_entries", "stream=width,height",
                                                       "-of", "csv=p=0", str(sheets[0])]).stdout.strip().split(","))
        self.assertEqual((width, height), tuple(json.loads((self.out / "frames.json").read_text())[0]["size"]))
        self.assertLessEqual(max(width, height), vl.SHEET_MAX_LONG_EDGE)
        self.assertEqual(list(self.out.glob("tiles-*")), [])  # scratch tiles are removed
        summary = json.loads((self.out / "summary.json").read_text(encoding="utf-8"))
        self.assertEqual(summary["frames"], 9)
        self.assertEqual(len(summary["sheets"][0]["tiles"]), 9)

    def test_frame_cap_derives_from_duration_and_overrides_lower_it(self):
        code, out, err = self.look("--no-transcript", "--max-frames", "4", "--grid", "2x2")
        self.assertEqual(code, 0, err)
        summary = json.loads((self.out / "summary.json").read_text(encoding="utf-8"))
        self.assertEqual(summary["frames"], 4)
        self.assertEqual(len(summary["sheets"]), 1)

    def test_default_output_folder_is_fresh_under_temp(self):
        code, out, err = run_main(["look", str(self.video), "--no-transcript"])
        self.assertEqual(code, 0, err)
        folder = Path(next(line for line in out.splitlines() if line.startswith("folder: "))[len("folder: "):])
        try:
            self.assertEqual(folder.parent.resolve(), Path(tempfile.gettempdir()).resolve())
            self.assertTrue(folder.name.startswith("video-look-synthetic-clip-"))
            self.assertTrue(list(folder.glob("sheet-*.jpg")))
        finally:
            shutil.rmtree(folder, ignore_errors=True)

    def fake_worker(self, calls, fail_cuda=False):
        def run_worker(audio, result_path, device, compute, model, lang):
            calls.append((device, compute, model, lang))
            self.assertTrue(Path(audio).exists())
            if device == "cuda" and fail_cuda:
                raise vl.ToolError("transcription worker exited with 2: RuntimeError: CUDA out of memory")
            return {"language": "en", "language_probability": 0.97, "model": model, "device": device,
                    "compute_type": compute, "seconds": 1.5,
                    "segments": [{"start": 0.5, "end": 2.0, "text": "A tone plays."}]}
        return run_worker

    def test_transcript_on_gpu_is_reported_with_engine_and_language(self):
        calls = []
        with mock.patch.object(vl, "gpu_free_mib", return_value=9000), \
                mock.patch.object(vl, "run_worker", self.fake_worker(calls)):
            code, out, err = self.look("--no-frames", "--lang", "en")
        self.assertEqual(code, 0, err)
        self.assertEqual(calls, [("cuda", vl.GPU_COMPUTE, vl.GPU_MODEL, "en")])
        text = (self.out / "transcript.txt").read_text(encoding="utf-8")
        self.assertEqual(text, "[00:00:00.5 -> 00:00:02.0] A tone plays.\n")
        self.assertIn(str(self.out / "transcript.txt"), out)
        self.assertIn("faster-whisper %s on CUDA" % vl.GPU_MODEL, out)
        self.assertIn("audio: en (detected, p=0.97)", out)
        self.assertNotIn("NOTE:", out)
        self.assertFalse((self.out / "audio-16k.wav").exists())

    def test_cpu_fallback_when_cuda_fails_is_loud(self):
        calls = []
        with mock.patch.object(vl, "gpu_free_mib", return_value=9000), \
                mock.patch.object(vl, "run_worker", self.fake_worker(calls, fail_cuda=True)):
            code, out, err = self.look("--no-frames")
        self.assertEqual(code, 0, err)
        self.assertEqual([c[0] for c in calls], ["cuda", "cpu"])
        self.assertIn("NOTE: GPU transcription failed", out)
        self.assertIn("CUDA out of memory", out)
        self.assertIn("faster-whisper %s on CPU" % vl.CPU_MODEL, out)

    def test_cpu_when_vram_is_short_is_loud(self):
        calls = []
        with mock.patch.object(vl, "gpu_free_mib", return_value=900), \
                mock.patch.object(vl, "run_worker", self.fake_worker(calls)):
            code, out, err = self.look("--no-frames")
        self.assertEqual([c[0] for c in calls], ["cpu"])
        self.assertIn("NOTE: transcription ran on the CPU: only 900 MiB of GPU memory free", out)

    def test_missing_environment_keeps_the_sheets_and_says_how_to_fix_it(self):
        code, out, err = self.look()
        self.assertEqual(code, 0, err)
        self.assertTrue(list(self.out.glob("sheet-*.jpg")))
        self.assertIn("NOTE: transcription failed", out)
        self.assertIn("setup", out)

    def test_existing_subtitles_beside_a_local_file_replace_whisper(self):
        (self.root / "synthetic clip.en.srt").write_text(SUBTITLE_SRT, encoding="utf-8")
        self.addCleanup(lambda: (self.root / "synthetic clip.en.srt").unlink())
        with mock.patch.object(vl, "run_worker", side_effect=AssertionError("Whisper must not run")):
            code, out, err = self.look("--no-frames")
        self.assertEqual(code, 0, err)
        self.assertIn("existing subtitles (en", out)
        self.assertIn("[00:00:01.0 -> 00:00:03.5] The blue kettle sings.", (self.out / "transcript.txt").read_text(encoding="utf-8"))

    def test_no_subs_flag_forces_whisper(self):
        (self.root / "synthetic clip.srt").write_text(SUBTITLE_SRT, encoding="utf-8")
        self.addCleanup(lambda: (self.root / "synthetic clip.srt").unlink())
        calls = []
        with mock.patch.object(vl, "gpu_free_mib", return_value=9000), mock.patch.object(vl, "run_worker", self.fake_worker(calls)):
            code, out, err = self.look("--no-frames", "--no-subs")
        self.assertEqual(len(calls), 1)

    def make_fake_ytdlp(self, subtitle_languages):
        """A stand-in for yt-dlp: `-J` prints video facts, the download copies the synthetic video and writes subtitles."""
        script = self.root / "fake_ytdlp.py"
        script.write_text(
            "import json, shutil, sys\n"
            "args = sys.argv[1:]\n"
            "if '-J' in args:\n"
            "    print(json.dumps({'title': 'Invented title', 'language': 'en', 'subtitles': %r, 'automatic_captions': {'en': []}}))\n"
            "else:\n"
            "    out = args[args.index('-o') + 1].replace('%%(ext)s', 'mp4')\n"
            "    shutil.copy(%r, out)\n"
            "    if '--write-subs' in args:\n"
            "        lang = args[args.index('--sub-langs') + 1]\n"
            "        open(out[:-4] + '.' + lang + '.srt', 'w', encoding='utf-8').write(%r)\n"
            % ({code: [{"ext": "vtt"}] for code in subtitle_languages}, str(self.video), SUBTITLE_SRT), encoding="utf-8")
        return script  # VIDEO_LOOK_YTDLP may name a .py script

    def test_url_with_manual_subtitles_uses_them_and_never_starts_whisper(self):
        launcher = self.make_fake_ytdlp(["en", "de"])
        with mock.patch.dict(os.environ, {"VIDEO_LOOK_YTDLP": str(launcher)}), \
                mock.patch.object(vl, "run_worker", side_effect=AssertionError("Whisper must not run")):
            code, out, err = run_main(["look", "https://example.invalid/watch/clip", "--out", str(self.out), "--no-frames"])
        self.assertEqual(code, 0, err)
        self.assertIn("title: Invented title", out)
        self.assertIn("existing subtitles (en, written by hand)", out)
        self.assertIn("audio: en", out)
        self.assertNotIn("detected", out)
        self.assertIn("The blue kettle sings.", (self.out / "transcript.txt").read_text(encoding="utf-8"))

    def test_url_without_manual_subtitles_transcribes(self):
        launcher = self.make_fake_ytdlp([])
        calls = []
        with mock.patch.dict(os.environ, {"VIDEO_LOOK_YTDLP": str(launcher)}), \
                mock.patch.object(vl, "gpu_free_mib", return_value=9000), \
                mock.patch.object(vl, "run_worker", self.fake_worker(calls)):
            code, out, err = run_main(["look", "https://example.invalid/watch/clip", "--out", str(self.out), "--no-frames"])
        self.assertEqual(code, 0, err)
        self.assertEqual(len(calls), 1)
        self.assertIn("faster-whisper", out)

    def test_exact_frame_is_full_resolution_and_its_path_is_printed(self):
        code, out, err = run_main(["frame", str(self.video), "00:00:10", "--out", str(self.out)])
        self.assertEqual(code, 0, err)
        path = Path(out.strip().rsplit(": ", 1)[1])
        self.assertTrue(path.exists())
        self.assertEqual(path.suffix, ".png")
        self.assertIn("640x360", out)
        size = vl.run_quiet([vl.ffprobe_path(), "-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", str(path)])
        self.assertEqual(size.stdout.strip(), "640,360")

    def test_frame_past_the_end_is_an_error(self):
        code, out, err = run_main(["frame", str(self.video), "99", "--out", str(self.out)])
        self.assertEqual(code, 1)
        self.assertIn("past the end", err)

    def test_missing_file_is_an_error(self):
        code, out, err = run_main(["look", str(self.root / "absent.mp4"), "--out", str(self.out)])
        self.assertEqual(code, 1)
        self.assertIn("no such file", err)


if __name__ == "__main__":
    unittest.main()
