// Smoke test against a running data-service: `node test/smoke.mjs`
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import grpc from '@grpc/grpc-js';
import loader from '@grpc/proto-loader';

const proto = join(dirname(fileURLToPath(import.meta.url)), '../../../proto/rag.proto');
const def = loader.loadSync(proto, { keepCase: false, longs: Number, enums: String, defaults: true, oneofs: true });
const { RagData } = grpc.loadPackageDefinition(def).rag;
const client = new RagData('localhost:50051', grpc.credentials.createInsecure());
const call = (m, req) => promisify(client[m].bind(client))(req);

// 1024-d vectors that only use the first 2 dims, so the geometry is easy to picture.
const vec = (x, y) => [x, y, ...Array(1022).fill(0)];

const doc = await call('createDocument', { filename: 'smoke.txt', mime: 'text/plain', modality: 'text', storagePath: 'x' });
try {
  await call('insertChunks', {
    documentId: doc.id,
    chunks: [
      { kind: 'text', content: 'east', embedding: vec(1, 0) },
      { kind: 'text', content: 'north-east', embedding: vec(1, 1), startMs: 0 },
      { kind: 'image', mediaPath: 'north.png', embedding: vec(0, 1) },
    ],
  });

  const pending = await call('searchChunks', { embedding: vec(1, 0), topK: 50, kinds: [] });
  assert.ok(!pending.chunks.some((c) => c.documentId === doc.id), 'pending documents are not searchable');
  await call('updateDocumentStatus', { id: doc.id, status: 'ready' });

  // topK well above 3: real documents in the DB compete for the top slots; we filter to ours below.
  const { chunks } = await call('searchChunks', { embedding: vec(1, 0), topK: 100, kinds: [] });
  const mine = chunks.filter((c) => c.documentId === doc.id);
  console.table(mine.map((c) => ({ content: c.content ?? c.mediaPath, distance: c.distance.toFixed(4) })));
  assert.deepEqual(mine.map((c) => c.content ?? c.mediaPath), ['east', 'north-east', 'north.png']);
  assert.ok(Math.abs(mine[1].distance - (1 - Math.SQRT1_2)) < 1e-6); // 45° apart -> 1 - cos45°
  assert.equal(mine[1].startMs, 0); // optional int 0 must survive (presence, not default)

  // Scope: only our document. Real documents can't crowd it out of a topK of 2.
  const scoped = await call('searchChunks', { embedding: vec(0, 1), topK: 2, kinds: [], documentIds: [doc.id] });
  assert.deepEqual(scoped.chunks.map((c) => c.content ?? c.mediaPath), ['north.png', 'north-east']);
  await assert.rejects(call('searchChunks', { embedding: vec(1, 0), topK: 1, kinds: [], documentIds: ['nope'] }), /UUIDs/);

  const images = await call('searchChunks', { embedding: vec(1, 0), topK: 3, kinds: ['image'] });
  assert.ok(images.chunks.every((c) => c.kind === 'image'));

  await assert.rejects(call('searchChunks', { embedding: [1, 2, 3], topK: 1, kinds: [] }), /1024 dims/);

  // CLIP space: a separate 512-d column; only chunks that have a CLIP vector are searchable there.
  const clip = (x, y) => [x, y, ...Array(510).fill(0)];
  await call('insertChunks', { documentId: doc.id, chunks: [{ kind: 'image', mediaPath: 'pic.png', embedding: vec(0, 1), clipEmbedding: clip(1, 0) }] });
  const inClip = (await call('searchChunks', { embedding: clip(1, 0), topK: 50, kinds: [], space: 'clip' })).chunks.filter((c) => c.documentId === doc.id);
  assert.deepEqual(inClip.map((c) => c.mediaPath), ['pic.png'], 'only the chunk with a CLIP vector is in the clip space');
  assert.ok(inClip[0].distance < 1e-6);
  await assert.rejects(call('searchChunks', { embedding: vec(1, 0), topK: 1, kinds: [], space: 'clip' }), /512 dims/);
  await assert.rejects(call('searchChunks', { embedding: vec(1, 0), topK: 1, kinds: [], space: 'nope' }), /unknown space/);

  // Time ranges: a transcript window 10-25 s and a frame 20-30 s overlap at 20-25 s.
  await call('insertChunks', { documentId: doc.id, chunks: [
    { kind: 'text', content: 'said', startMs: 10000, endMs: 25000, embedding: vec(1, 0) },
    { kind: 'image', mediaPath: 'frame.jpg', startMs: 20000, endMs: 30000, embedding: vec(0, 1) },
  ] });
  const range = async (s, e) => (await call('getChunksInRange', { documentId: doc.id, startMs: s, endMs: e })).chunks.map((c) => c.content ?? c.mediaPath);
  assert.deepEqual(await range(21000, 22000), ['said', 'frame.jpg']);
  assert.deepEqual(await range(26000, 28000), ['frame.jpg']);
  assert.deepEqual(await range(30000, 40000), []); // starting exactly where the frame ends is not overlapping
} finally {
  await call('deleteDocument', { id: doc.id });
}
const after = await call('searchChunks', { embedding: vec(1, 0), topK: 50, kinds: [] });
assert.ok(!after.chunks.some((c) => c.documentId === doc.id), 'chunks cascade-deleted');
console.log('data-service smoke test passed');
