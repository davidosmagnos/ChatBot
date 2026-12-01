// Phase 4: does query rewriting produce clean, standalone search queries?
// Usage: node scripts/eval-rewrite.mjs   (needs Ollama and services/bff built)
// Each case: what the query MUST contain (the topic) and MUST NOT (format words, old topics, leaked examples).
import { OllamaService } from '../services/bff/dist/ollama.service.js';

const o = new OllamaService();
const u = (content) => ({ role: 'user', content });
const a = (content) => ({ role: 'assistant', content });

const CASES = [
  ['What picture is on screen when the video talks about the mascot?', [], /mascot/i, /picture|video|screen|cycl|bike|<|>/i],
  ['And on weekends?', [u('What time do stores open on weekdays?'), a('6:30 AM [1]'), u('What is the wifi password?'), a('raincloud2024 [1]')], /weekend/i, /wifi|password|raincloud|<|>/i],
  ['What is the wifi password?', [u('What time do stores open on weekdays?'), a('Stores open at 6:30 AM [2].')], /wi-?fi/i, /harrow|open|<|>/i],
  ['how much does it cost?', [u('Tell me about the honey lavender latte')], /lavender|latte/i, /<|>/],
  ['Show me photos of birds', [], /bird/i, /photo|show|<|>/i],
];

let pass = 0;
for (const [q, history, must, mustNot] of CASES) {
  const r = await o.rewriteQuery(q, history);
  const ok = must.test(r) && !mustNot.test(r);
  pass += ok;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${q.padEnd(66)} -> "${r}"`);
}
console.log(`${pass}/${CASES.length} (known hard case: "And on weekends?" two turns after the topic)`);
