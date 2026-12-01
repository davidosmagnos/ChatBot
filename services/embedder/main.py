"""Model service for what Ollama can't do:
- CLIP: text and images in ONE shared 512-d vector space.
- Whisper (faster-whisper): speech -> text with segment timestamps.
- Video frames: ffmpeg samples keyframes (the audio track goes through /transcribe, which also accepts video).
"""
import base64
import glob
import io
import os
import subprocess
import tempfile

import numpy as np
from fastapi import FastAPI, HTTPException, UploadFile
from faster_whisper import WhisperModel
from PIL import Image
from pydantic import BaseModel
from sentence_transformers import SentenceTransformer

MODEL = "clip-ViT-B-32"  # two encoders (text + image) trained so matching pairs land close together
model = SentenceTransformer(MODEL)  # downloaded once into HF_HOME, then loaded from the volume
DIMS = len(model.encode(["probe"])[0])

# "small" is multilingual and a good speed/accuracy balance on CPU; int8 quantization makes it ~2x faster.
WHISPER = "small"
whisper = WhisperModel(WHISPER, device="cpu", compute_type="int8")

app = FastAPI()


class Texts(BaseModel):
    texts: list[str]


class Images(BaseModel):
    images_b64: list[str]


@app.get("/health")
def health():
    return {"model": MODEL, "dims": DIMS, "whisper": WHISPER}


@app.post("/embed/text")
def embed_text(req: Texts):
    # CLIP's text encoder reads at most 77 tokens; longer text is truncated.
    return {"embeddings": model.encode(req.texts, normalize_embeddings=True).tolist()}


@app.post("/embed/image")
def embed_image(req: Images):
    try:
        images = [Image.open(io.BytesIO(base64.b64decode(b))).convert("RGB") for b in req.images_b64]
    except Exception as e:  # untrusted input: reject anything that isn't a decodable image
        raise HTTPException(status_code=400, detail=f"not a valid image: {e}")
    return {"embeddings": model.encode(images, normalize_embeddings=True).tolist()}


SAMPLE_RATE = 16_000  # Whisper was trained on 16 kHz mono audio; everything gets resampled to that


def decode_audio(path: str) -> np.ndarray:
    """Any audio/video file -> mono 16 kHz float samples in [-1, 1], via ffmpeg."""
    pcm = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-i", path, "-f", "s16le", "-ac", "1", "-ar", str(SAMPLE_RATE), "-"],
        capture_output=True, check=True,
    ).stdout
    return np.frombuffer(pcm, np.int16).astype(np.float32) / 32768.0


@app.post("/video/frames")
def video_frames(file: UploadFile, every_s: float = 5.0, max_frames: int = 60):
    """One JPEG every `every_s` seconds (512 px wide). Long videos spread `max_frames` evenly instead,
    because every frame later costs a vision-model caption call."""
    with tempfile.TemporaryDirectory() as d:
        src = os.path.join(d, "video")
        with open(src, "wb") as f:
            f.write(file.file.read())
        try:
            duration = float(subprocess.run(
                ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", src],
                capture_output=True, check=True, text=True,
            ).stdout.strip())
            every = max(every_s, duration / max_frames)
            # select = "the first frame at least N s after the last one picked", so frame i really is at i*N s.
            # (fps=1/N looked equivalent but took each frame from the MIDDLE of its window: labels were N/2 s early.)
            pick = f"select='isnan(prev_selected_t)+gte(t-prev_selected_t,{every})',scale=512:-2"
            subprocess.run(
                ["ffmpeg", "-nostdin", "-v", "error", "-i", src, "-vf", pick, "-fps_mode", "vfr", "-q:v", "3",
                 os.path.join(d, "f_%05d.jpg")],
                capture_output=True, check=True,
            )
        except (subprocess.CalledProcessError, ValueError) as e:  # untrusted input: not a decodable video
            detail = e.stderr.decode(errors="replace")[:300] if isinstance(e, subprocess.CalledProcessError) else str(e)
            raise HTTPException(status_code=400, detail=f"not a decodable video: {detail}")
        frames = []
        for i, path in enumerate(sorted(glob.glob(os.path.join(d, "f_*.jpg")))):
            with open(path, "rb") as f:
                frames.append({"ms": int(i * every * 1000), "image_b64": base64.b64encode(f.read()).decode()})
    return {"duration_ms": int(duration * 1000), "every_ms": int(every * 1000), "frames": frames}


@app.post("/transcribe")
def transcribe(file: UploadFile):
    with tempfile.NamedTemporaryFile() as tmp:
        tmp.write(file.file.read())
        tmp.flush()
        try:
            audio = decode_audio(tmp.name)
        except subprocess.CalledProcessError as e:  # untrusted input: not decodable audio
            raise HTTPException(status_code=400, detail=f"not decodable audio: {e.stderr.decode(errors='replace')[:300]}")
    # vad_filter skips silence, which also stops Whisper from "hearing" words in quiet gaps.
    segments, info = whisper.transcribe(audio, vad_filter=True)
    out = [{"start_ms": int(s.start * 1000), "end_ms": int(s.end * 1000), "text": s.text.strip()} for s in segments]
    return {"language": info.language, "duration_ms": int(len(audio) / SAMPLE_RATE * 1000), "segments": out}
