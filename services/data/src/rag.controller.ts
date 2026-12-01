import { Controller } from '@nestjs/common';
import { GrpcMethod, RpcException } from '@nestjs/microservices';
import { status } from '@grpc/grpc-js';
import { Prisma } from '@prisma/client';
import type { Document, Message, Modality, DocStatus } from '@prisma/client';
import { toSql } from 'pgvector';
import { PrismaService } from './prisma.service.js';

// Each vector space has its own column and dimension. Column names are whitelisted here, never taken from input.
const SPACES = {
  text: { column: Prisma.raw('c.embedding'), dims: 1024 },
  clip: { column: Prisma.raw('c.clip_embedding'), dims: 512 },
} as const;

const toDoc = (d: Document) => ({ ...d, error: d.error ?? '', createdAt: d.createdAt.toISOString() });
const toMsg = (m: Message) => ({
  ...m,
  attachmentsJson: JSON.stringify(m.attachments ?? []),
  citationsJson: JSON.stringify(m.citations ?? []),
  createdAt: m.createdAt.toISOString(),
});
const parseJson = (s?: string) => (s ? JSON.parse(s) : undefined);

// What every chunk query returns (camelCase aliases match the proto loader's field names).
const CHUNK_COLUMNS = Prisma.sql`
  c.id, c.document_id AS "documentId", d.filename, c.kind::text AS kind, c.content,
  c.media_path AS "mediaPath", c.start_ms AS "startMs", c.end_ms AS "endMs",
  d.storage_path AS "documentPath", d.modality::text AS modality`;

// A bad id would otherwise surface as a Postgres cast error.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertVector(v: number[], dims: number) {
  if (v?.length !== dims)
    throw new RpcException({ code: status.INVALID_ARGUMENT, message: `embedding must have ${dims} dims, got ${v?.length ?? 0}` });
}

@Controller()
export class RagController {
  constructor(private readonly db: PrismaService) {}

  // ---------- documents (typed Prisma client) ----------

  @GrpcMethod('RagData')
  async createDocument(req: { filename: string; mime: string; modality: Modality; storagePath: string }) {
    return toDoc(await this.db.document.create({ data: req }));
  }

  @GrpcMethod('RagData')
  async updateDocumentStatus({ id, status: s, error }: { id: string; status: DocStatus; error: string }) {
    return toDoc(await this.db.document.update({ where: { id }, data: { status: s, error: error || null } }));
  }

  @GrpcMethod('RagData')
  async listDocuments() {
    const docs = await this.db.document.findMany({ orderBy: { createdAt: 'desc' } });
    return { documents: docs.map(toDoc) };
  }

  @GrpcMethod('RagData')
  async deleteDocument({ id }: { id: string }) {
    return toDoc(await this.db.document.delete({ where: { id } })); // chunks cascade
  }

  // ---------- vectors (raw SQL: Prisma can't touch the vector column) ----------

  @GrpcMethod('RagData')
  async insertChunks({ documentId, chunks }: { documentId: string; chunks: ChunkInput[] }) {
    chunks.forEach((c) => {
      assertVector(c.embedding, SPACES.text.dims);
      if (c.clipEmbedding?.length) assertVector(c.clipEmbedding, SPACES.clip.dims);
    });
    await this.db.$transaction(
      chunks.map((c) => this.db.$executeRaw`
        INSERT INTO chunks (id, document_id, kind, content, media_path, start_ms, end_ms, embedding, clip_embedding)
        VALUES (gen_random_uuid(), ${documentId}::uuid, ${c.kind}::"ChunkKind",
                ${c.content ?? null}, ${c.mediaPath ?? null}, ${c.startMs ?? null}, ${c.endMs ?? null},
                ${toSql(c.embedding)}::vector,
                ${c.clipEmbedding?.length ? toSql(c.clipEmbedding) : null}::vector)`),
    );
    return { inserted: chunks.length };
  }

  @GrpcMethod('RagData')
  async searchChunks({ embedding, topK, kinds, space, documentIds }: {
    embedding: number[]; topK: number; kinds: string[]; space: string; documentIds: string[];
  }) {
    const s = SPACES[(space || 'text') as keyof typeof SPACES];
    if (!s) throw new RpcException({ code: status.INVALID_ARGUMENT, message: `unknown space "${space}", use text|clip` });
    assertVector(embedding, s.dims);
    if (documentIds.some((id) => !UUID.test(id)))
      throw new RpcException({ code: status.INVALID_ARGUMENT, message: 'documentIds must be UUIDs' });
    // <=> is pgvector's cosine distance. ORDER BY distance LIMIT k is the shape the HNSW index accelerates.
    // HNSW finds ~ef_search (40) nearest candidates FIRST and applies WHERE afterwards: a narrow filter (one document)
    // can discard all 40 and return nothing. iterative_scan (pgvector 0.8) keeps walking the graph until LIMIT is met.
    const [, rows] = await this.db.$transaction([
      this.db.$executeRaw`SET LOCAL hnsw.iterative_scan = strict_order`,
      this.db.$queryRaw<unknown[]>`
        SELECT ${CHUNK_COLUMNS}, ${s.column} <=> ${toSql(embedding)}::vector AS distance
        FROM chunks c JOIN documents d ON d.id = c.document_id
        WHERE d.status = 'ready' -- hide documents still ingesting or failed halfway
          AND ${s.column} IS NOT NULL -- text chunks have no CLIP vector
          AND (cardinality(${kinds}::text[]) = 0 OR c.kind::text = ANY(${kinds}::text[]))
          AND (cardinality(${documentIds}::uuid[]) = 0 OR c.document_id = ANY(${documentIds}::uuid[]))
        ORDER BY distance
        LIMIT ${topK || 6}`,
    ]);
    return { chunks: rows };
  }

  // No vectors here: plain time overlap. Lets the BFF add "what was on screen / being said at that moment".
  @GrpcMethod('RagData')
  async getChunksInRange({ documentId, startMs, endMs }: { documentId: string; startMs: number; endMs: number }) {
    const rows = await this.db.$queryRaw<unknown[]>`
      SELECT ${CHUNK_COLUMNS}, 0::float8 AS distance
      FROM chunks c JOIN documents d ON d.id = c.document_id
      WHERE c.document_id = ${documentId}::uuid AND c.start_ms IS NOT NULL
        AND c.start_ms < ${endMs} AND COALESCE(c.end_ms, c.start_ms) > ${startMs}
      ORDER BY c.start_ms`;
    return { chunks: rows };
  }

  // ---------- conversations ----------

  @GrpcMethod('RagData')
  async createConversation({ title }: { title: string }) {
    const c = await this.db.conversation.create({ data: { title: title || 'New chat' } });
    return { ...c, createdAt: c.createdAt.toISOString() };
  }

  @GrpcMethod('RagData')
  async listConversations() {
    const cs = await this.db.conversation.findMany({ orderBy: { createdAt: 'desc' } });
    return { conversations: cs.map((c) => ({ ...c, createdAt: c.createdAt.toISOString() })) };
  }

  @GrpcMethod('RagData')
  async appendMessage(req: { conversationId: string; role: string; content: string; attachmentsJson: string; citationsJson: string }) {
    const m = await this.db.message.create({
      data: {
        conversationId: req.conversationId,
        role: req.role,
        content: req.content,
        attachments: parseJson(req.attachmentsJson),
        citations: parseJson(req.citationsJson),
      },
    });
    return toMsg(m);
  }

  @GrpcMethod('RagData')
  async getMessages({ id }: { id: string }) {
    const ms = await this.db.message.findMany({ where: { conversationId: id }, orderBy: { createdAt: 'asc' } });
    return { messages: ms.map(toMsg) };
  }
}

type ChunkInput = {
  kind: string;
  content?: string;
  mediaPath?: string;
  startMs?: number;
  endMs?: number;
  embedding: number[];
  clipEmbedding?: number[];
};
