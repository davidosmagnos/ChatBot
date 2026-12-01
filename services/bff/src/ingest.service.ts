import { join } from 'path';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { Injectable, Logger } from '@nestjs/common';
import { PDFParse } from 'pdf-parse';
import { chunkByChars, distinctFrames, groupSegments } from './chunk.js';
import { ClipService } from './clip.service.js';
import { VideoService } from './video.service.js';
import { WhisperService } from './whisper.service.js';
import { OllamaService } from './ollama.service.js';
import { RagDataService } from './rag-data.service.js';

export const STORAGE = join(import.meta.dirname, '../../../storage');
// Embed + insert in batches: keeps each Ollama request small and each gRPC message under the 4 MB default.
const BATCH = 32;
// CLIP image->image: different photos reached 0.897 at most (eval-images.mjs), identical frames ~1.0.
const SAME_SHOT = 0.92;

export type Doc = { id: string; filename: string; mime: string; storagePath: string };

@Injectable()
export class IngestService {
  private readonly log = new Logger('Ingest');

  constructor(
    private readonly rag: RagDataService,
    private readonly ollama: OllamaService,
    private readonly clip: ClipService,
    private readonly whisper: WhisperService,
    private readonly video: VideoService,
  ) {}

  // Runs in the background after the upload response; always ends with status ready or failed.
  async ingest(doc: Doc) {
    const t0 = Date.now();
    try {
      if (doc.mime.startsWith('image/')) {
        // One chunk per image, findable two ways: its caption (bge-m3 space) and its pixels (CLIP space).
        const b64 = (await readFile(join(STORAGE, doc.storagePath))).toString('base64');
        const [caption, clipVecs] = await Promise.all([
          this.ollama.describeImage(b64),
          // CLIP down shouldn't lose the upload: the caption path still makes the image searchable.
          this.clip.embedImages([b64]).catch((e: Error) => {
            this.log.warn(`${doc.filename}: no CLIP vector (${e.message})`);
            return [[]];
          }),
        ]);
        const [embedding] = await this.ollama.embed([caption]);
        await this.rag.call('insertChunks', {
          documentId: doc.id,
          chunks: [{ kind: 'image', content: caption, mediaPath: doc.storagePath, embedding, clipEmbedding: clipVecs[0] }],
        });
        await this.rag.call('updateDocumentStatus', { id: doc.id, status: 'ready' });
        this.log.log(`${doc.filename}: captioned in ${Date.now() - t0} ms -> "${caption.slice(0, 80)}..."`);
        return;
      }

      if (doc.mime.startsWith('video/')) {
        await this.ingestVideo(doc);
        await this.rag.call('updateDocumentStatus', { id: doc.id, status: 'ready' });
        this.log.log(`${doc.filename}: video indexed in ${Date.now() - t0} ms`);
        return;
      }

      if (doc.mime.startsWith('audio/')) {
        // Speech -> timestamped segments -> ~30 s windows. From here on it's the text pipeline, plus timestamps.
        const { segments, language } = await this.whisper.transcribe(await readFile(join(STORAGE, doc.storagePath)), doc.storagePath);
        const windows = groupSegments(segments);
        if (!windows.length) throw new Error('no speech found in audio');
        const vectors = await this.ollama.embed(windows.map((w) => w.text));
        await this.rag.call('insertChunks', {
          documentId: doc.id,
          chunks: windows.map((w, i) => ({
            kind: 'text', content: w.text, startMs: w.startMs, endMs: w.endMs, mediaPath: doc.storagePath, embedding: vectors[i],
          })),
        });
        await this.rag.call('updateDocumentStatus', { id: doc.id, status: 'ready' });
        this.log.log(`${doc.filename}: ${language}, ${segments.length} segments -> ${windows.length} windows in ${Date.now() - t0} ms`);
        return;
      }

      const text = await extractText(join(STORAGE, doc.storagePath), doc.mime);
      const pieces = chunkByChars(text);
      if (!pieces.length) throw new Error('no text found in file');

      for (let i = 0; i < pieces.length; i += BATCH) {
        const batch = pieces.slice(i, i + BATCH);
        const vectors = await this.ollama.embed(batch);
        await this.rag.call('insertChunks', {
          documentId: doc.id,
          chunks: batch.map((content, j) => ({ kind: 'text', content, embedding: vectors[j] })),
        });
      }
      await this.rag.call('updateDocumentStatus', { id: doc.id, status: 'ready' });
      this.log.log(`${doc.filename}: ${text.length} chars -> ${pieces.length} chunks in ${Date.now() - t0} ms`);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.log.error(`${doc.filename}: ${error}`);
      await this.rag.call('updateDocumentStatus', { id: doc.id, status: 'failed', error });
    }
  }

  // A video = the Phase 3 pipeline on its audio track + the Phase 2 pipeline on sampled frames, on one timeline.
  private async ingestVideo(doc: Doc) {
    const file = await readFile(join(STORAGE, doc.storagePath));
    const [{ segments }, { frames, durationMs }] = await Promise.all([
      this.whisper.transcribe(file, doc.storagePath), // the embedder's ffmpeg pulls the audio track out of the video
      this.video.frames(file, doc.storagePath),
    ]);

    // 1. Speech -> transcript windows. mediaPath = the video, so citations can seek it.
    const windows = groupSegments(segments);
    const winVecs = windows.length ? await this.ollama.embed(windows.map((w) => w.text)) : [];
    const chunks: object[] = windows.map((w, i) => ({
      kind: 'text', content: w.text, startMs: w.startMs, endMs: w.endMs, mediaPath: doc.storagePath, embedding: winVecs[i],
    }));

    // 2. Frames -> drop repeats of the same shot (CLIP image similarity) -> caption + embed each distinct frame.
    const clipVecs = await this.clip.embedImages(frames.map((f) => f.imageB64)).catch((e: Error) => {
      this.log.warn(`${doc.filename}: no CLIP vectors, keeping every frame (${e.message})`);
      return frames.map(() => [] as number[]);
    });
    const kept = clipVecs[0]?.length ? distinctFrames(clipVecs, SAME_SHOT) : frames.map((_, i) => i);
    await mkdir(join(STORAGE, 'frames', doc.id), { recursive: true });
    const frameChunks: { content: string; [k: string]: unknown }[] = [];
    for (const [k, i] of kept.entries()) {
      const f = frames[i];
      const mediaPath = `frames/${doc.id}/${f.ms}.jpg`; // served at /files/frames/... for citation thumbnails
      await writeFile(join(STORAGE, mediaPath), Buffer.from(f.imageB64, 'base64'));
      frameChunks.push({
        kind: 'image', content: await this.ollama.describeImage(f.imageB64), mediaPath,
        startMs: f.ms, endMs: kept[k + 1] != null ? frames[kept[k + 1]].ms : durationMs, clipEmbedding: clipVecs[i],
      });
    }
    const capVecs = frameChunks.length ? await this.ollama.embed(frameChunks.map((c) => c.content)) : [];
    frameChunks.forEach((c, i) => (c.embedding = capVecs[i]));
    chunks.push(...frameChunks);
    if (!chunks.length) throw new Error('no speech or frames found in video');

    for (let i = 0; i < chunks.length; i += BATCH) {
      await this.rag.call('insertChunks', { documentId: doc.id, chunks: chunks.slice(i, i + BATCH) });
    }
    this.log.log(`${doc.filename}: ${windows.length} transcript windows, ${frames.length} frames -> ${kept.length} distinct`);
  }
}

async function extractText(path: string, mime: string): Promise<string> {
  const data = await readFile(path);
  if (mime !== 'application/pdf') return data.toString('utf8');
  // shortcut: page numbers are dropped, add a page column to chunks if you want "see page 3" citations
  const parser = new PDFParse({ data });
  try {
    return (await parser.getText()).text;
  } finally {
    await parser.destroy();
  }
}
