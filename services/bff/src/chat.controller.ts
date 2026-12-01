import { randomUUID } from 'crypto';
import { extname, join } from 'path';
import { readFile, writeFile } from 'fs/promises';
import {
  BadRequestException, Body, Controller, Logger, Post, Res, UnsupportedMediaTypeException, UploadedFiles, UseInterceptors,
} from '@nestjs/common';
import { FileFieldsInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { ClipService } from './clip.service.js';
import { STORAGE } from './ingest.service.js';
import { OllamaService } from './ollama.service.js';
import { buildMessages, citedNumbers, ContextChunk, formatMs, mergeBest, rrf, Turn } from './prompt.js';
import { RagDataService } from './rag-data.service.js';
import { WhisperService } from './whisper.service.js';

const TOP_K = 5;
// One cutoff PER SPACE: each model has its own similarity scale (measured by scripts/eval.mjs and eval-images.mjs).
// bge-m3, 500-char chunks: on-topic >= 0.555, off-topic <= 0.445. Recalibrate whenever the chunker changes.
const MIN_SIMILARITY = 0.5;
// Image captions in that same bge-m3 space: they all share one template, so wrong images score ~0.565 on image
// questions. eval-images.mjs sweep: 0.58 keeps 28/31 right images while cutting wrong ones per answer 3.0 -> 1.9.
const MIN_CAPTION = 0.58;
// CLIP text->image: correct matches 0.19-0.40 but off-topic reaches 0.244, so only trust CLIP when it's confident.
// eval-images.mjs 2-D sweep: 0.26 keeps the same recall as 0.25 with 20% less junk; 0.27 starts losing right images.
const MIN_CLIP_TEXT = 0.26;
// CLIP image->image: unrelated photos already average 0.62; "looks similar" starts around 0.8.
const MIN_CLIP_IMAGE = 0.8;
const HISTORY_MESSAGES = 6; // last 3 user/assistant pairs
const MAX_CONTEXT_IMAGES = 3; // each image costs ~256 prompt tokens
const MAX_COMPANIONS = 3; // "same moment" extras from video, on top of TOP_K (token budget)

type Scored = {
  id: string; documentId: string; filename: string; kind: string; content?: string; mediaPath?: string; startMs?: number; endMs?: number; distance: number;
  documentPath: string; modality: string; // the source file + its type (a video frame's documentPath is the video)
};

// Optional attachments on a chat message: multipart fields "image" and "audio" (a voice note). JSON requests skip
// multer entirely. Checked by extension: browsers often send application/octet-stream as the type.
const ALLOWED: Record<string, string[]> = {
  image: ['.png', '.jpg', '.jpeg'],
  audio: ['.webm', '.m4a', '.mp4', '.mp3', '.wav', '.ogg'], // browsers record webm (Chrome) or mp4 (Safari)
};
const attachments = FileFieldsInterceptor([{ name: 'image', maxCount: 1 }, { name: 'audio', maxCount: 1 }], {
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, f, cb) =>
    ALLOWED[f.fieldname]?.includes(extname(f.originalname).toLowerCase())
      ? cb(null, true)
      : cb(new UnsupportedMediaTypeException(`${f.fieldname} must be one of ${ALLOWED[f.fieldname]?.join(' ') ?? '(image|audio fields only)'}`), false),
});

// Multipart sends "id1,id2"; JSON may send ["id1","id2"]. String([...]) joins with commas, so one path handles both.
export function parseIds(raw: unknown): string[] {
  const ids = String(raw ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  if (ids.some((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)))
    throw new BadRequestException('"documentIds" must be comma-separated document UUIDs');
  return ids;
}

type Uploads ={ image?: Express.Multer.File[]; audio?: Express.Multer.File[] };

@Controller('chat')
export class ChatController {
  private readonly log = new Logger('Chat');

  constructor(
    private readonly rag: RagDataService,
    private readonly ollama: OllamaService,
    private readonly clip: ClipService,
    private readonly whisper: WhisperService,
  ) {}

  // Streams Server-Sent Events: status* -> meta -> token* -> done (or error).
  // @Sse() only supports GET, so we write the event stream to the raw response ourselves.
  @Post()
  @UseInterceptors(attachments)
  async chat(
    @Body() body: { conversationId?: string; text?: string; documentIds?: string | string[] },
    @UploadedFiles() files: Uploads = {},
    @Res() res: Response,
  ) {
    const image = files.image?.[0];
    const audio = files.audio?.[0];
    let question = body?.text?.trim() ?? '';
    if (!question && !image && !audio) throw new BadRequestException('send "text", an "image", an "audio" voice note, or a mix');
    const documentIds = parseIds(body?.documentIds); // empty = search everything

    const title = question || (audio ? 'Voice note' : 'Image question');
    const conversationId = body.conversationId || (await this.rag.call('createConversation', { title: title.slice(0, 60) })).id;
    const { messages: past } = await this.rag.call<{ messages: Turn[] }>('getMessages', { id: conversationId });
    const history = past.slice(-HISTORY_MESSAGES).map(({ role, content }) => ({ role, content }));

    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    // JSON-encode every payload: a raw token containing "\n\n" would otherwise end the SSE event early.
    const send = (event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const abort = new AbortController();
    res.on('close', () => abort.abort()); // client went away -> stop generating
    let answer = '';
    let usage = {};
    try {
      // Attachments are saved so the conversation history can show/play them later.
      const saved: { kind: string; mediaPath: string }[] = [];
      const keep = async (kind: string, f: Express.Multer.File) => {
        const name = `chat-${randomUUID()}${extname(f.originalname).toLowerCase()}`;
        await writeFile(join(STORAGE, name), f.buffer);
        saved.push({ kind, mediaPath: name });
      };

      // 1a. Voice note: speech -> text, which becomes (part of) the question. Sent early so the app can show it.
      if (audio) {
        send('status', { text: 'Listening to your voice note…' });
        await keep('audio', audio);
        const { segments } = await this.whisper.transcribe(audio.buffer, audio.originalname);
        const transcript = segments.map((s) => s.text).join(' ');
        send('transcript', { text: transcript });
        question = [question, transcript].filter(Boolean).join(' ');
      }

      // 1b. Image: caption it so it can steer retrieval.
      let userImageB64: string | undefined;
      let caption: string | undefined;
      if (image) {
        send('status', { text: 'Looking at your image…' });
        userImageB64 = image.buffer.toString('base64');
        await keep('image', image);
        caption = await this.ollama.describeImage(userImageB64);
      }
      if (!question && !image) {
        send('error', { message: "I couldn't hear any speech in that voice note." });
        return; // finally{} still ends the stream
      }
      question ||= 'What is in this image?';

      // 2. Retrieve in two vector spaces, then fuse.
      send('status', { text: 'Searching your documents…' });
      const search = (embedding: number[], space: string) =>
        this.rag.call<{ chunks: Scored[] }>('searchChunks', { embedding, topK: TOP_K, kinds: [], space, documentIds }).then((r) => r.chunks);
      const above = (min: number) => (c: Scored) => 1 - c.distance >= min;

      // 2a. bge-m3 (text chunks + image captions), up to three queries: the question as typed (safety net if the
      // rewrite goes wrong), the rewritten standalone query (follow-ups + meta-heavy questions), and the image caption
      // (a photo of an espresso machine finds that section).
      // Rewriting replaced "previous question + this one", which only looked back one turn and leaked old topics.
      const rewritten = await this.ollama.rewriteQuery(question, history).catch(() => question);
      const queries = [question, ...(rewritten !== question ? [rewritten] : []), ...(caption ? [caption] : [])];
      const vectors = await this.ollama.embed(queries); // one batched call
      const textHits = mergeBest(await Promise.all(vectors.map((v) => search(v, 'text')))).filter((c) =>
        above(c.kind === 'image' ? MIN_CAPTION : MIN_SIMILARITY)(c),
      );

      // 2b. CLIP (image pixels): the question as text -> images, and the attached photo -> similar images.
      // Optional: if the CLIP service is down we still answer from 2a.
      const [clipTextHits, clipImageHits] = await Promise.all([
        // CLIP's text encoder reads only ~77 tokens and prefers short noun phrases: the rewritten query suits it best.
        this.clip.embedText([rewritten]).then(([v]) => search(v, 'clip')).then((r) => r.filter(above(MIN_CLIP_TEXT))),
        userImageB64
          ? this.clip.embedImages([userImageB64]).then(([v]) => search(v, 'clip')).then((r) => r.filter(above(MIN_CLIP_IMAGE)))
          : [],
      ]).catch((e: Error) => (this.log.warn(`CLIP search skipped: ${e.message}`), [[], []] as Scored[][]));

      // 2c. Fuse by rank (the three similarity scales aren't comparable), remembering which space found what.
      const via = new Map<string, string[]>();
      for (const [space, list] of [['text', textHits], ['clip', clipTextHits], ['image', clipImageHits]] as const)
        for (const c of list) via.set(c.id, [...(via.get(c.id) ?? []), `${space} ${(1 - c.distance).toFixed(3)}`]);
      const hits = rrf([textHits, clipTextHits, clipImageHits]).slice(0, TOP_K);

      // 2d. Same moment, other channel (video): a transcript hit brings the frame on screen while it was said, a frame
      // hit brings what was being said. Search alone can't answer "what's shown when they talk about X?".
      const companions: Scored[] = [];
      // Only for the #1 hit: weaker video hits (rank 2-4) dragged unrelated frames into answers.
      for (const h of hits.slice(0, 1).filter((c) => c.modality === 'video' && c.startMs != null)) {
        const { chunks } = await this.rag.call<{ chunks: Scored[] }>('getChunksInRange', {
          documentId: h.documentId, startMs: h.startMs, endMs: h.endMs ?? h.startMs! + 1,
        });
        for (const c of chunks.filter((c) => c.kind !== h.kind).slice(0, 2)) {
          if (hits.some((x) => x.id === c.id) || companions.some((x) => x.id === c.id)) continue;
          companions.push(c);
          via.set(c.id, [`same moment as ${h.kind === 'image' ? 'frame' : 'speech'} @ ${formatMs(h.startMs!)}`]);
        }
      }

      // Retrieved image chunks: send the pixels too, so the model can see details the caption missed.
      let imagesLeft = MAX_CONTEXT_IMAGES;
      const context: (Scored & ContextChunk)[] = [];
      for (const c of [...hits, ...companions.slice(0, MAX_COMPANIONS)]) {
        const attach = c.kind === 'image' && c.mediaPath && imagesLeft-- > 0;
        context.push({ ...c, imageB64: attach ? (await readFile(join(STORAGE, c.mediaPath!))).toString('base64') : undefined });
      }
      send('meta', { conversationId, searchedFor: rewritten, retrieved: context.map((c) => `${c.filename}: ${via.get(c.id)!.join(' + ')}`), caption });

      await this.rag.call('appendMessage', {
        conversationId, role: 'user', content: question, attachmentsJson: JSON.stringify(saved),
      });

      // 3. Generate.
      for await (const part of this.ollama.chat(buildMessages(question, context, history, userImageB64), abort.signal)) {
        if (part.message?.content) {
          answer += part.message.content;
          send('token', { t: part.message.content });
        }
        if (part.done) usage = { promptTokens: part.prompt_eval_count, outputTokens: part.eval_count };
      }
      const cited = citedNumbers(answer);
      const citations = context
        .map((c, i) => ({
          n: i + 1, chunkId: c.id, filename: c.filename, kind: c.kind, mediaPath: c.mediaPath, startMs: c.startMs, endMs: c.endMs,
          documentPath: c.documentPath, modality: c.modality,
          similarity: via.get(c.id)!.join(' + '), snippet: c.content, // e.g. "text 0.612 + clip 0.287"
        }))
        .filter((c) => cited.has(c.n));
      await this.rag.call('appendMessage', { conversationId, role: 'assistant', content: answer, citationsJson: JSON.stringify(citations) });
      send('done', { citations, usage });
    } catch (e) {
      if (!abort.signal.aborted) send('error', { message: e instanceof Error ? e.message : String(e) });
    } finally {
      res.end();
    }
  }
}
