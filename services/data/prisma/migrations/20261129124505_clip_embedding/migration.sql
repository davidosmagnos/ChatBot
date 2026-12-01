-- Edited by hand: Prisma generated `DROP INDEX "chunks_embedding_hnsw_idx"` because it cannot express vector
-- indexes in schema.prisma and treats ours as drift. Removed it; REVIEW EVERY FUTURE MIGRATION FOR THE SAME LINE.

-- AlterTable
ALTER TABLE "chunks" ADD COLUMN     "clip_embedding" vector(512);

-- CLIP space gets its own HNSW index (rows with NULL clip_embedding, i.e. text chunks, are simply not in it)
CREATE INDEX "chunks_clip_embedding_hnsw_idx" ON "chunks" USING hnsw ("clip_embedding" vector_cosine_ops);
