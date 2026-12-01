// Phase 2B: which finds images better — captions embedded as text (A), CLIP pixels (B), or both fused (C)?
// Usage: node scripts/eval-images.mjs
// Needs Ollama (captions + bge-m3), the CLIP embedder (docker compose up -d embedder), and services/bff built.
import assert from 'node:assert/strict';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { CAPTION_PROMPT } from '../services/bff/dist/ollama.service.js';

const OLLAMA = 'http://localhost:11434';
const CLIP = 'http://localhost:8001';
const DIR = new URL('../samples/images/', import.meta.url);
const CACHE = new URL('captions.json', DIR); // captioning 43 images takes minutes, so do it once

// Query -> the image it should find. Many are about how things LOOK, which captions may not spell out.
const EVAL = [
  ['a bird that cannot fly', 'penguin'],
  ['a bird of prey', 'eagle'],
  ['a colorful tropical bird', 'parrot'],
  ['a bird that hunts at night', 'owl'],
  ['an animal with black and white stripes', 'zebra'],
  ['a red rose', 'red-rose'],
  ['a peach-colored rose', 'whiterose'], // the file says "white" but the photo is peach; ground truth follows the pixels
  ['a fluffy seed head you blow on to make a wish', 'dandelion'],
  ['a flower that grows on water', 'lotus'],
  ['a tall yellow flower', 'sunflower'],
  ['an orange poppy', 'poppy'],
  ['a dessert with a hidden message inside', 'fortune-cookie'],
  ['a cookie shaped like a little man', 'gingerbread-man'],
  ['a prize for first place', 'medal'],
  ['drawing on a blackboard', 'chalk'],
  ['a symbol of balance between opposites', 'yin-yang'],
  ['an instrument with black and white keys', 'piano'],
  ['an instrument you play with a bow', 'violin'],
  ['a ball thrown by a pitcher', 'baseball'],
  ['an orange ball you shoot through a hoop', 'basketball'],
  ['a heavy ball rolled at pins', 'bowling'],
  ['a small dimpled white ball', 'golf'],
  ['a fuzzy yellow-green ball', 'tennis'],
  ['a record player', 'turntable'],
  ['our planet seen from space', 'earth'],
  ['a desert plant with spines', 'cactus'],
  ['a single ice crystal', 'snowflake'],
  ['a bolt of electricity in the sky', 'lightning'],
  ['a bird home made of twigs', 'nest'],
  ['a bullseye', 'target'],
  ['a black ball with the number 8', '8ball'],
];

async function post(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${url} ${r.status}: ${await r.text()}`);
  return r.json();
}
const bge = async (input) => (await post(`${OLLAMA}/api/embed`, { model: 'bge-m3', input })).embeddings;
const clipText = async (texts) => (await post(`${CLIP}/embed/text`, { texts })).embeddings;
const clipImage = async (images_b64) => (await post(`${CLIP}/embed/image`, { images_b64 })).embeddings;
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0); // all vectors are unit length -> dot = cosine

// ---- load images + captions (cached) ----
const names = (await readdir(DIR)).filter((f) => f.endsWith('.jpg')).map((f) => f.replace('.jpg', '')).sort();
const b64 = Object.fromEntries(await Promise.all(names.map(async (n) => [n, (await readFile(new URL(`${n}.jpg`, DIR))).toString('base64')])));
let captions = {};
try { captions = JSON.parse(await readFile(CACHE, 'utf8')); } catch {}
for (const n of names.filter((n) => !captions[n])) {
  process.stdout.write(`captioning ${n}... `);
  const r = await post(`${OLLAMA}/api/chat`, {
    model: 'gemma3:4b', stream: false, options: { temperature: 0.2 },
    messages: [{ role: 'user', content: CAPTION_PROMPT, images: [b64[n]] }],
  });
  captions[n] = r.message.content.trim();
  console.log('ok');
  await writeFile(CACHE, JSON.stringify(captions, null, 2));
}
if (process.argv.includes('--captions')) { for (const n of names) console.log(`${n}: ${captions[n]}`); process.exit(0); }

// ---- embed everything ----
const queries = EVAL.map(([q]) => q);
const [qBge, capBge, qClip, imgClip] = await Promise.all([
  bge(queries), bge(names.map((n) => captions[n])), clipText(queries), clipImage(names.map((n) => b64[n])),
]);

// Rank all images for query i under a scoring function; returns names, best first.
const rankBy = (score) => names.map((n, j) => ({ n, s: score(j) })).sort((a, b) => b.s - a.s);
// Reciprocal Rank Fusion: scores from different models aren't comparable, but ranks are. 60 is the standard damping constant.
const rrf = (...rankings) => {
  const score = {};
  for (const r of rankings) r.forEach(({ n }, i) => (score[n] = (score[n] ?? 0) + 1 / (60 + i + 1)));
  return Object.entries(score).map(([n, s]) => ({ n, s })).sort((a, b) => b.s - a.s);
};

const methods = { 'A caption+bge-m3': [], 'B CLIP': [], 'C fused (RRF)': [] };
const sims = { A: [], B: [] };
const perQuery = [];
EVAL.forEach(([q, want], i) => {
  const A = rankBy((j) => dot(qBge[i], capBge[j]));
  const B = rankBy((j) => dot(qClip[i], imgClip[j]));
  const C = rrf(A, B);
  const rankOf = (r) => r.findIndex((x) => x.n === want) + 1;
  methods['A caption+bge-m3'].push(rankOf(A));
  methods['B CLIP'].push(rankOf(B));
  methods['C fused (RRF)'].push(rankOf(C));
  sims.A.push(A.find((x) => x.n === want).s);
  sims.B.push(B.find((x) => x.n === want).s);
  perQuery.push({ query: q, want, A: `${rankOf(A)} (${A[0].n})`, B: `${rankOf(B)} (${B[0].n})`, C: rankOf(C) });
});

const summary = Object.entries(methods).map(([m, ranks]) => ({
  method: m,
  'hit@1': `${ranks.filter((r) => r === 1).length}/${EVAL.length}`,
  'hit@3': `${ranks.filter((r) => r <= 3).length}/${EVAL.length}`,
  MRR: +(ranks.reduce((s, r) => s + 1 / r, 0) / ranks.length).toFixed(3),
}));
console.log(`\n${names.length} images, ${EVAL.length} queries`);
console.table(summary);
const avg = (xs) => (xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(3);
console.log(`similarity of the CORRECT image, averaged: A (bge-m3 vs caption) = ${avg(sims.A)}, B (CLIP text vs pixels) = ${avg(sims.B)}`);
console.log('\nqueries where A and B disagree on #1 (rank of the right image, and what each put first):');
console.table(perQuery.filter((p) => !p.A.startsWith('1 ') || !p.B.startsWith('1 ')));

// ---- calibration: where do IRRELEVANT queries land in CLIP space? (sets the CLIP cutoff in the chat) ----
const OFF_TOPIC = ['What is the guest wifi password?', 'When do stores open on weekends?', 'What is the capital of France?',
  'How do I fix a flat bike tire?', 'Give me a lasagna recipe', 'How much is overtime pay?'];
const offTop1 = (await clipText(OFF_TOPIC)).map((q) => Math.max(...imgClip.map((v) => dot(q, v))));
const onTop1 = EVAL.map((_, i) => sims.B[i]);
console.log(`\nCLIP text->image: correct image sims min=${Math.min(...onTop1).toFixed(3)} avg=${avg(onTop1)} | off-topic best match max=${Math.max(...offTop1).toFixed(3)} avg=${avg(offTop1)}`);
// captions in bge-m3 space: all captions share one template, so wrong images score high too (sets the caption cutoff)
const wrongBest = EVAL.map(([, want], i) => Math.max(...names.map((n, j) => (n === want ? -1 : dot(qBge[i], capBge[j])))));
console.log(`bge-m3 query->caption: correct image sims min=${Math.min(...sims.A).toFixed(3)} avg=${avg(sims.A)} | best WRONG image avg=${avg(wrongBest)} max=${Math.max(...wrongBest).toFixed(3)}`);
const offCap = (await bge(OFF_TOPIC)).map((q) => Math.max(...capBge.map((v) => dot(q, v))));
console.log(`bge-m3 off-topic query->caption: best match avg=${avg(offCap)} max=${Math.max(...offCap).toFixed(3)}`);
// image->image: nearest OTHER image for each photo (what "find similar photos" would return)
const nn = imgClip.map((a, i) => Math.max(...imgClip.map((b, j) => (i === j ? -1 : dot(a, b)))));
const all = imgClip.flatMap((a, i) => imgClip.slice(i + 1).map((b) => dot(a, b)));
console.log(`CLIP image->image: nearest-neighbour sims min=${Math.min(...nn).toFixed(3)} avg=${avg(nn)} max=${Math.max(...nn).toFixed(3)} | all pairs avg=${avg(all)}`);

// ---- the chat's real pipeline: cutoff each space, fuse with RRF, keep top 5. Sweep both cutoffs. ----
// Off-topic queries count too: any image they retrieve is junk that the LLM may talk about.
const offBge = await bge(OFF_TOPIC);
const offClip = await clipText(OFF_TOPIC);
const sweep = [];
for (const capCut of [0.55, 0.58, 0.6]) for (const clipCut of [0.25, 0.26, 0.27]) {
  let hit1 = 0, found = 0, junk = 0, offJunk = 0;
  const pipeline = (qb, qc) => rrf(
    rankBy((j) => dot(qb, capBge[j])).filter((x) => x.s >= capCut),
    rankBy((j) => dot(qc, imgClip[j])).filter((x) => x.s >= clipCut),
  ).slice(0, 5).map((x) => x.n);
  EVAL.forEach(([, want], i) => {
    const top5 = pipeline(qBge[i], qClip[i]);
    if (top5[0] === want) hit1++;
    if (top5.includes(want)) found++;
    junk += top5.filter((n) => n !== want).length;
  });
  OFF_TOPIC.forEach((_, i) => (offJunk += pipeline(offBge[i], offClip[i]).length));
  sweep.push({ 'caption cut': capCut, 'CLIP cut': clipCut, 'right #1': `${hit1}/${EVAL.length}`, 'right in top 5': `${found}/${EVAL.length}`,
    'wrong per answer': +(junk / EVAL.length).toFixed(2), 'images on off-topic Qs': offJunk });
}
console.log('\nfull pipeline (RRF, top 5): caption cutoff x CLIP cutoff');
console.table(sweep);

for (const [, want] of EVAL) assert.ok(names.includes(want), `eval expects missing image ${want}`);
