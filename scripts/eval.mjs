// Phase 1.7: measure retrieval quality for different chunking strategies, in memory (no DB, no BFF).
// Usage: node scripts/eval.mjs   (needs Ollama running and services/bff built: cd services/bff && npx nest build)
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { AutoTokenizer } from '@huggingface/transformers';
import { chunkByChars } from '../services/bff/dist/chunk.js';

const OLLAMA = 'http://localhost:11434';
const DOC = new URL('../samples/nimbus-handbook.md', import.meta.url);
const tokenizer = await AutoTokenizer.from_pretrained('BAAI/bge-m3');
const countTokens = (s) => tokenizer.encode(s).length;

// Question -> a phrase that only appears where the answer lives. A hit = that phrase is inside a retrieved chunk.
const EVAL = [
  ['When do stores open on weekends?', '7:30 AM on weekends'],
  ['Is the shop open on Christmas Day?', '25 December'],
  ['Can I get my money back for a mug I bought six weeks ago?', 'store credit'],
  ['A customer hates their latte, what should I do?', 'remake it once'],
  ['How many drinks until I get a free one?', 'ninth drink'],
  ['Can customers bring their dog inside?', 'outdoor patio'],
  ['Which milk is risky for someone allergic to sesame?', 'also processes sesame'],
  ['Do we still sell soy milk?', 'Soy milk was discontinued'],
  ['What kind of shoes do I need behind the bar?', 'non-slip'],
  ['How far in advance must I post a shift swap?', '48 hours'],
  ['How long should an espresso shot take?', '27 to 32 seconds'],
  ['Who do I call if the grinder breaks?', '4410'],
  ['What is the guest wifi password?', 'raincloud2024'],
  ['What if the till is off by more than five?', 'area manager the same evening'],
  ['Why is the company called Nimbus?', 'cloud of steam'],
];

// Naive token chunker: slide a fixed window over token ids, ignoring structure (no heading/sentence awareness).
function chunkByTokens(text, size, overlap) {
  const ids = tokenizer.encode(text, { add_special_tokens: false });
  const out = [];
  for (let s = 0; s < ids.length; s += size - overlap) {
    out.push(tokenizer.decode(ids.slice(s, s + size)));
    if (s + size >= ids.length) break;
  }
  return out;
}

const STRATEGIES = {
  'chars 1000/150 (current)': (t) => chunkByChars(t, 1000, 150),
  'chars 500/75': (t) => chunkByChars(t, 500, 75),
  'tokens 128/16': (t) => chunkByTokens(t, 128, 16),
  'tokens 256/32': (t) => chunkByTokens(t, 256, 32),
  'tokens 256/0': (t) => chunkByTokens(t, 256, 0),
  'tokens 512/64': (t) => chunkByTokens(t, 512, 64),
};

async function embed(input) {
  const r = await fetch(`${OLLAMA}/api/embed`, { method: 'POST', body: JSON.stringify({ model: 'bge-m3', input }) });
  if (!r.ok) throw new Error(`Ollama ${r.status}: ${await r.text()}`);
  return (await r.json()).embeddings;
}
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0); // vectors are unit length, so dot = cosine

const text = await readFile(DOC, 'utf8');
const qVecs = await embed(EVAL.map(([q]) => q));
const rows = [];
const misses = {};

for (const [name, chunker] of Object.entries(STRATEGIES)) {
  const chunks = chunker(text);
  const cVecs = await embed(chunks);
  let hit1 = 0, hit3 = 0, rr = 0;
  misses[name] = [];
  EVAL.forEach(([q, answer], qi) => {
    const ranked = cVecs.map((v, ci) => ({ ci, sim: dot(qVecs[qi], v) })).sort((a, b) => b.sim - a.sim);
    const rank = ranked.findIndex((r) => chunks[r.ci].includes(answer)) + 1; // 0 = answer not in any chunk
    if (rank === 1) hit1++;
    if (rank >= 1 && rank <= 3) hit3++;
    if (rank) rr += 1 / rank;
    if (rank !== 1) misses[name].push(`${q}  -> answer at rank ${rank || 'none (split across chunks?)'}`);
  });
  const avgTok = Math.round(chunks.reduce((s, c) => s + countTokens(c), 0) / chunks.length);
  rows.push({ strategy: name, chunks: chunks.length, 'avg tokens': avgTok, 'top-3 prompt tokens': avgTok * 3,
    'hit@1': `${hit1}/${EVAL.length}`, 'hit@3': `${hit3}/${EVAL.length}`, MRR: +(rr / EVAL.length).toFixed(3) });
}

console.table(rows);
for (const [name, list] of Object.entries(misses)) if (list.length) console.log(`\n${name} — not ranked #1:\n  ${list.join('\n  ')}`);

// Self-check: every expected phrase really exists in the document (otherwise the eval itself is broken).
for (const [, answer] of EVAL) assert.ok(text.includes(answer), `eval phrase not in doc: ${answer}`);
