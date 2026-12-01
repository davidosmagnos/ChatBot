import { Injectable } from '@nestjs/common';

const EMBEDDER = 'http://localhost:8001'; // services/embedder runs ffmpeg

export type Frame = { ms: number; imageB64: string };

// Video -> sampled keyframes (the audio track goes through WhisperService, which accepts video files too).
@Injectable()
export class VideoService {
  async frames(video: Buffer, filename: string, everyS = 5): Promise<{ durationMs: number; frames: Frame[] }> {
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(video)]), filename);
    const res = await fetch(`${EMBEDDER}/video/frames?every_s=${everyS}`, { method: 'POST', body: form });
    if (!res.ok) throw new Error(`frames ${res.status}: ${await res.text()}`);
    const body: { duration_ms: number; frames: { ms: number; image_b64: string }[] } = await res.json();
    return { durationMs: body.duration_ms, frames: body.frames.map((f) => ({ ms: f.ms, imageB64: f.image_b64 })) };
  }
}
