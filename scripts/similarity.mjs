// Phase 1.1: embed sentences with Ollama and compare them.
// Usage: node scripts/similarity.mjs                 (built-in examples)
//        node scripts/similarity.mjs "text a" "text b" ...
import assert from 'node:assert/strict';

const OLLAMA = 'http://localhost:11434';
const MODEL = 'bge-m3';

const sentences = process.argv.length > 2 ? process.argv.slice(2) : [
  'I love dogs',
  'Puppies are great',
  'Me encantan los perros', // Spanish: "I love dogs"
  'I hate dogs',
  'My car needs new tires',
  'The engine makes a strange noise',
  'The stock market fell today',
];

// One batched call: input is an array, embeddings come back in the same order.
const res = await fetch(`${OLLAMA}/api/embed`, {
  method: 'POST',
  body: JSON.stringify({ model: MODEL, input: sentences }),
});
if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
const { embeddings, prompt_eval_count } = await res.json();

const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
const norm = (a) => Math.sqrt(dot(a, a));
const cosine = (a, b) => dot(a, b) / (norm(a) * norm(b));

console.log(`model=${MODEL} dims=${embeddings[0].length} tokens(all inputs)=${prompt_eval_count}`);
console.log('norms:', embeddings.map((e) => norm(e).toFixed(4)).join(' '));

// Similarity matrix: rows/cols are sentence numbers.
const label = (i) => `${i}`.padStart(2);
console.log('\ncosine similarity (1 = same direction, 0 = unrelated)');
console.log('    ' + sentences.map((_, j) => label(j).padStart(6)).join(''));
embeddings.forEach((a, i) =>
  console.log(label(i) + '  ' + embeddings.map((b) => cosine(a, b).toFixed(2).padStart(6)).join('')),
);
console.log('\n' + sentences.map((s, i) => `${label(i)}: ${s}`).join('\n'));

// Self-check on the built-in examples: the intuitions this phase is about.
if (process.argv.length <= 2) {
  const s = (i, j) => cosine(embeddings[i], embeddings[j]);
  assert.equal(embeddings[0].length, 1024, 'bge-m3 should return 1024 dims (matches vector(1024) in Postgres)');
  assert.ok(s(0, 1) > s(0, 6), 'dogs~puppies should beat dogs~stocks');
  assert.ok(s(4, 5) > s(4, 1), 'car~engine should beat car~puppies');
  console.log('\nself-check passed');
}
