import { BadRequestException, Body, Controller, Post } from '@nestjs/common';
import { parseIds } from './chat.controller.js';
import { ClipService } from './clip.service.js';
import { OllamaService } from './ollama.service.js';
import { RagDataService } from './rag-data.service.js';

type Scored = { filename: string; kind: string; content?: string; distance: number };

// Retrieval only, no LLM: see exactly which chunks a question pulls in and how close they are.
@Controller('debug')
export class DebugController {
  constructor(
    private readonly rag: RagDataService,
    private readonly ollama: OllamaService,
    private readonly clip: ClipService,
  ) {}

  // space "text" (default): bge-m3 over text chunks + image captions. space "clip": CLIP text encoder over image pixels.
  @Post('search')
  async search(@Body() body: { text?: string; topK?: number; space?: 'text' | 'clip'; documentIds?: string[] }) {
    if (!body?.text?.trim()) throw new BadRequestException('"text" is required');
    const space = body.space ?? 'text';
    if (space !== 'text' && space !== 'clip') throw new BadRequestException('"space" must be text or clip');
    const t0 = Date.now();
    // Embed the query with the SAME model that embedded what we search, or the vectors live in different spaces.
    const [embedding] = space === 'clip' ? await this.clip.embedText([body.text]) : await this.ollama.embed([body.text]);
    const t1 = Date.now();
    const { chunks } = await this.rag.call<{ chunks: Scored[] }>('searchChunks', {
      embedding, topK: body.topK ?? 5, kinds: [], space, documentIds: parseIds(body.documentIds),
    });
    return {
      query: body.text,
      ms: { embed: t1 - t0, search: Date.now() - t1 },
      results: chunks.map((c, i) => ({
        rank: i + 1,
        distance: +c.distance.toFixed(4),
        similarity: +(1 - c.distance).toFixed(4),
        filename: c.filename,
        preview: c.content?.replace(/\s+/g, ' ').slice(0, 90),
      })),
    };
  }
}
