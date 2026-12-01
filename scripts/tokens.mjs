// Phase 1.2: see what the embedding model actually reads.
// Usage: node scripts/tokens.mjs                 (built-in examples)
//        node scripts/tokens.mjs "any text" ...
import assert from 'node:assert/strict';
import { AutoTokenizer } from '@huggingface/transformers';

const OLLAMA = 'http://localhost:11434';
// bge-m3's tokenizer (XLM-RoBERTa SentencePiece, ~250k vocab). Downloaded once from Hugging Face, then cached.
const tokenizer = await AutoTokenizer.from_pretrained('BAAI/bge-m3');

const samples = process.argv.length > 2 ? process.argv.slice(2) : [
  'I love dogs',
  'unbelievable',
  'antidisestablishmentarianism',
  'Me encantan los perros',
  '犬が大好きです',
  'const doubled = arr.map((v) => v * 2);',
  'https://example.com/docs/v2/getting-started?ref=nav',
  '🐶🚗',
];

// Ollama's own count for one input, to prove we're looking at the same tokenizer it uses.
async function ollamaCount(text) {
  const r = await fetch(`${OLLAMA}/api/embed`, { method: 'POST', body: JSON.stringify({ model: 'bge-m3', input: text }) });
  return (await r.json()).prompt_eval_count;
}

for (const text of samples) {
  const ids = tokenizer.encode(text); // includes special tokens <s> ... </s>
  const pieces = ids.map((id) => tokenizer.decode([id]));
  const words = text.split(/\s+/).filter(Boolean).length;
  const ollama = await ollamaCount(text);
  console.log(`\n"${text}"`);
  console.log(`  words=${words}  tokens=${ids.length}  ollama=${ollama}`);
  console.log(`  pieces: ${tokenizer.tokenize(text).map((p) => `[${p}]`).join(' ')}`);
  console.log(`  ids:    ${ids.join(' ')}   (decoded: ${pieces.map((p) => JSON.stringify(p)).join(' ')})`);
  if (process.argv.length <= 2) assert.equal(ids.length, ollama, 'our tokenizer should match Ollama\'s count');
}

// Where did 1.1's "51 tokens for ~28 words" come from?
if (process.argv.length <= 2) {
  const s11 = ['I love dogs', 'Puppies are great', 'Me encantan los perros', 'I hate dogs',
    'My car needs new tires', 'The engine makes a strange noise', 'The stock market fell today'];
  const total = s11.reduce((n, s) => n + tokenizer.encode(s).length, 0);
  const special = s11.length * 2;
  console.log(`\n1.1 recap: ${total} tokens = ${special} special (<s> </s> per sentence) + ${total - special} text tokens for ${s11.join(' ').split(' ').length} words`);
  assert.equal(total, 51);
  console.log('self-check passed');
}
