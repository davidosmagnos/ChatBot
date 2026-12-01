"""Phase 4 test data: a narrated slideshow video with known content at known times.
Usage: python3 scripts/make-tour-video.py   -> samples/video/tour.mp4 + tour.json (ground truth)
Narration via macOS `say`; the video is assembled with ffmpeg inside the embedder container (the host has no ffmpeg).
Some facts are only SPOKEN (needs the audio pipeline), the last slide's zebra is only SEEN (needs the frame pipeline).
"""
import json
import shutil
import subprocess
import wave
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SLIDES = [
    ("sunflower", "Welcome to the Nimbus spring campaign. Our new seasonal drink is the honey lavender latte, launching on March third."),
    ("turntable", "Every Thursday, the Harrow Lane store hosts a vinyl listening night, from six to nine in the evening."),
    ("penguin", "Our winter mascot, Pip, returns next year for the cold brew promotion."),
    ("piano", "Live piano music comes back to the riverside store on Saturday mornings."),
    ("target", "This quarter, our goal is to grow Cloud Card sign-ups by fifteen percent."),
    ("zebra", "Thanks for watching, and see you at the counter."),  # the zebra itself is never mentioned
]
PAUSE_S, RATE = 1.0, 22050
OUT = ROOT / "samples" / "video"
WORK = OUT / ".work"  # inside the project so Docker can mount it
shutil.rmtree(WORK, ignore_errors=True)
WORK.mkdir(parents=True)

frames, truth, concat, t = b"", [], [], 0.0
for i, (image, text) in enumerate(SLIDES):
    wav = WORK / f"{i}.wav"
    subprocess.run(["say", "-v", "Daniel", "--file-format=WAVE", f"--data-format=LEI16@{RATE}", "-o", str(wav), text], check=True)
    with wave.open(str(wav)) as w:
        frames += w.readframes(w.getnframes())
    frames += b"\x00\x00" * int(PAUSE_S * RATE)
    length = len(frames) / 2 / RATE - t  # this slide stays on screen for its narration + pause
    truth.append({"image": image, "text": text, "start_ms": int(t * 1000), "end_ms": int((t + length) * 1000)})
    concat += [f"file '/samples/images/{image}.jpg'", f"duration {length:.3f}"]
    t += length
concat.append(f"file '/samples/images/{SLIDES[-1][0]}.jpg'")  # concat demuxer quirk: repeat the last file

with wave.open(str(WORK / "narration.wav"), "wb") as w:
    w.setnchannels(1), w.setsampwidth(2), w.setframerate(RATE)
    w.writeframes(frames)
(WORK / "slides.txt").write_text("\n".join(concat) + "\n")

subprocess.run([
    "docker", "compose", "run", "--rm", "--no-deps",
    "-v", f"{ROOT / 'samples'}:/samples", "embedder",
    "ffmpeg", "-y", "-v", "error", "-f", "concat", "-safe", "0", "-i", "/samples/video/.work/slides.txt",
    "-i", "/samples/video/.work/narration.wav", "-vf", "fps=25,format=yuv420p", "-c:v", "libx264", "-c:a", "aac",
    "-shortest", "/samples/video/tour.mp4",
], check=True, cwd=ROOT)
shutil.rmtree(WORK)
(OUT / "tour.json").write_text(json.dumps(truth, indent=2))
for s in truth:
    print(f"{s['start_ms'] / 1000:5.1f}-{s['end_ms'] / 1000:5.1f}s  [{s['image']:9}] {s['text'][:60]}")
