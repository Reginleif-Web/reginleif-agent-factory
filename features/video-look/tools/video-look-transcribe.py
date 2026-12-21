"""Transcription worker of video-look. It runs in the tool's own environment (~/.raf/video-look/venv, built by
`video-look.py setup`), never in the caller's Python: it imports faster-whisper.

    python -I video-look-transcribe.py --audio A.wav --out R.json --device cuda|cpu --compute-type T --model M
                                       --models-dir DIR [--lang CODE] [--cpu-threads N]
    python -I video-look-transcribe.py --fetch-model M --models-dir DIR
    python -I video-look-transcribe.py --probe-cuda

It runs exactly the device it is told to; a failure (CUDA library missing, no kernel for the GPU, out of memory) exits
non-zero with the reason on stderr, and video-look.py decides on the CPU fallback and reports it.
"""
import argparse
import json
import os
import sys
import time
from pathlib import Path


def add_cuda_library_paths():
    """ctranslate2 loads cublas/cudnn by name; the pip packages nvidia-cublas-cu12 and nvidia-cudnn-cu12 keep their DLLs
    (or .so files) under site-packages/nvidia/<lib>/bin|lib, which no loader searches by default."""
    import site
    roots = list(site.getsitepackages())
    found = []
    for root in roots:
        base = Path(root) / "nvidia"
        if not base.is_dir():
            continue
        for sub in sorted(base.iterdir()):
            for folder in ("bin", "lib"):
                candidate = sub / folder
                if candidate.is_dir():
                    found.append(str(candidate))
    for folder in found:
        if os.name == "nt":
            os.add_dll_directory(folder)
    if found:
        variable = "PATH" if os.name == "nt" else "LD_LIBRARY_PATH"
        os.environ[variable] = os.pathsep.join(found + [os.environ.get(variable, "")])


def probe_cuda():
    add_cuda_library_paths()
    import ctranslate2
    count = ctranslate2.get_cuda_device_count()
    types = sorted(ctranslate2.get_supported_compute_types("cuda")) if count else []
    print("ctranslate2 %s, %d CUDA device(s), compute types: %s" % (ctranslate2.__version__, count, ", ".join(types) or "none"))
    return 0 if count else 1


def fetch_model(name, models_dir):
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
    from faster_whisper.utils import download_model
    path = download_model(name, cache_dir=str(models_dir))
    print("model %s: %s" % (name, path))
    return 0


def read_wav(path):
    """The 16 kHz mono 16-bit wav video-look.py wrote, as the float32 array Whisper takes. Read here instead of letting
    faster-whisper decode the file: its decoder (PyAV) changes its open() signature between releases and broke on a
    newer PyAV, while a plain wav needs nothing but numpy."""
    import wave
    import numpy
    with wave.open(str(path), "rb") as handle:
        if handle.getnchannels() != 1 or handle.getsampwidth() != 2 or handle.getframerate() != 16000:
            raise ValueError("expected 16 kHz mono 16-bit wav, got %d ch, %d bytes, %d Hz"
                             % (handle.getnchannels(), handle.getsampwidth(), handle.getframerate()))
        data = handle.readframes(handle.getnframes())
    return numpy.frombuffer(data, dtype="<i2").astype(numpy.float32) / 32768.0


def transcribe(args):
    add_cuda_library_paths()
    os.environ.setdefault("HF_HUB_DISABLE_SYMLINKS_WARNING", "1")
    from faster_whisper import WhisperModel
    started = time.time()
    model = WhisperModel(args.model, device=args.device, compute_type=args.compute_type, download_root=args.models_dir,
                         cpu_threads=args.cpu_threads if args.device == "cpu" else 0)
    # vad_filter drops silence and music, where Whisper otherwise invents text; beam 5 is faster-whisper's default quality.
    segments, info = model.transcribe(read_wav(args.audio), language=args.lang, beam_size=5, vad_filter=True)
    result = []
    for segment in segments:  # a generator: the decoding happens here, so CUDA failures surface here
        text = segment.text.strip()
        if text:
            result.append({"start": round(segment.start, 2), "end": round(segment.end, 2), "text": text})
    payload = {"language": info.language, "language_probability": round(info.language_probability, 3),
               "duration": round(info.duration, 2), "model": args.model, "device": args.device,
               "compute_type": args.compute_type, "seconds": round(time.time() - started, 2), "segments": result}
    Path(args.out).write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--audio")
    parser.add_argument("--out")
    parser.add_argument("--device", choices=("cuda", "cpu"))
    parser.add_argument("--compute-type")
    parser.add_argument("--model")
    parser.add_argument("--models-dir")
    parser.add_argument("--lang")
    parser.add_argument("--cpu-threads", type=int, default=4)
    parser.add_argument("--fetch-model")
    parser.add_argument("--probe-cuda", action="store_true")
    args = parser.parse_args(argv)
    try:
        if args.probe_cuda:
            return probe_cuda()
        if args.fetch_model:
            return fetch_model(args.fetch_model, args.models_dir)
        return transcribe(args)
    except Exception as failure:  # the caller reads stderr; keep it to one readable line
        print("%s: %s" % (type(failure).__name__, failure), file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
