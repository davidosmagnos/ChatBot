import { Injectable } from '@nestjs/common';
import type { Segment } from './chunk.js';

const EMBEDDER = 'http://localhost:8001'; // services/embedder also hosts faster-whisper

// Speech -> text with timestamps. Ollama can't transcribe, so this lives in the Python model service.
@Injectable()
export class WhisperService {
  async transcribe(audio: Buffer, filename: string): Promise<{ language: string; segments: Segment[] }> {
    const form = new FormData();
    form.set('file', new Blob([new Uint8Array(audio)]), filename);
    const res = await fetch(`${EMBEDDER}/transcribe`, { method: 'POST', body: form });
    if (!res.ok) throw new Error(`Whisper ${res.status}: ${await res.text()}`);
    const body: { language: string; segments: { start_ms: number; end_ms: number; text: string }[] } = await res.json();
    return {
      language: body.language,
      segments: body.segments.map((s) => ({ startMs: s.start_ms, endMs: s.end_ms, text: s.text })),
    };
  }
}
