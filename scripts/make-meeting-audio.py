"""Phase 3 test data: synthesize a fictional Nimbus staff meeting with macOS `say`, recording where each line starts.
Usage: python3 scripts/make-meeting-audio.py   -> samples/audio/meeting.m4a + meeting.json (ground-truth timestamps)
Stdlib only. The facts here are NOT in the handbook, so a correct answer must come from the audio.
"""
import json
import subprocess
import tempfile
import wave
from pathlib import Path

VOICES = {"Priya": "Flo (English (US))", "Marco": "Daniel", "Aisha": "Aman"}
LINES = [
    ("Priya", "Good morning everyone, and welcome to the Nimbus Coffee staff meeting for November. I'm Priya Raman."),
    ("Priya", "First, some good news. The Harrow Lane store won the city's best flat white award last week."),
    ("Marco", "Thanks Priya. On supplies: our oat milk supplier Fieldline is raising prices by eight percent starting in January."),
    ("Marco", "So we will test a new supplier called Greenfold Oats at the airport kiosk for two weeks in December."),
    ("Priya", "Next, the holiday menu. The gingerbread latte comes back on December first, and the peppermint mocha is retired this year."),
    ("Aisha", "A reminder that the new espresso machine for the riverside store arrives on December ninth."),
    ("Aisha", "Training sessions are on the tenth and the eleventh, at three in the afternoon. Please sign up for one session in the ShiftBoard app."),
    ("Priya", "We are also hiring two baristas for the airport kiosk. The referral bonus is one hundred and fifty dollars if your referral stays three months."),
    ("Marco", "One more thing: the staff holiday party is on December nineteenth at the Harrow Lane store, starting at seven in the evening."),
    ("Priya", "That's all for today. Thanks everyone, and see you next month."),
]
PAUSE_S = 0.7
OUT = Path(__file__).resolve().parent.parent / "samples" / "audio"
OUT.mkdir(parents=True, exist_ok=True)

with tempfile.TemporaryDirectory() as tmp:
    parts = []
    for i, (who, text) in enumerate(LINES):
        path = Path(tmp) / f"{i}.wav"
        subprocess.run(["say", "-v", VOICES[who], "--file-format=WAVE", "--data-format=LEI16@22050", "-o", str(path), text], check=True)
        parts.append(path)

    truth, frames, rate = [], b"", 22050
    for (who, text), path in zip(LINES, parts):
        with wave.open(str(path)) as w:
            assert w.getframerate() == rate and w.getnchannels() == 1 and w.getsampwidth() == 2
            start = len(frames) // 2 / rate
            frames += w.readframes(w.getnframes())
            truth.append({"speaker": who, "text": text, "start_ms": int(start * 1000), "end_ms": int(len(frames) // 2 / rate * 1000)})
            frames += b"\x00\x00" * int(PAUSE_S * rate)  # silence between speakers

    joined = Path(tmp) / "meeting.wav"
    with wave.open(str(joined), "wb") as w:
        w.setnchannels(1), w.setsampwidth(2), w.setframerate(rate)
        w.writeframes(frames)
    # Compress to AAC like a real phone recording; the pipeline must decode it.
    subprocess.run(["afconvert", "-f", "m4af", "-d", "aac", str(joined), str(OUT / "meeting.m4a")], check=True)

(OUT / "meeting.json").write_text(json.dumps(truth, indent=2))
for t in truth:
    print(f"{t['start_ms'] / 1000:6.1f}s  {t['speaker']:5}  {t['text'][:70]}")
print(f"total {truth[-1]['end_ms'] / 1000:.1f}s -> {OUT / 'meeting.m4a'}")
