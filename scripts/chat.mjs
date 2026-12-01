// Tiny terminal client for POST /chat (SSE). Usage:
//   node scripts/chat.mjs "question" ["follow-up" ...]   (all questions share one conversation)
//   node scripts/chat.mjs "path/to/photo.jpg::what is this?"   (attach an image to that message)
//   node scripts/chat.mjs "path/to/question.m4a::"             (a voice note; the transcript becomes the question)
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';

const BFF = 'http://localhost:3000';
let conversationId;

for (const arg of process.argv.slice(2)) {
  const [imagePath, text] = arg.includes('::') ? arg.split('::') : [null, arg];
  const form = new FormData();
  form.set('text', text);
  if (conversationId) form.set('conversationId', conversationId);
  // .png/.jpg -> "image" field, anything else (m4a, webm, wav...) -> "audio" voice note
  if (imagePath) form.set(/\.(png|jpe?g)$/i.test(imagePath) ? 'image' : 'audio', new Blob([await readFile(imagePath)]), basename(imagePath));
  const res = await fetch(`${BFF}/chat`, { method: 'POST', body: form });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  process.stdout.write(`\n> ${imagePath ? `[image: ${basename(imagePath)}] ` : ''}${text}\n`);

  // SSE parsing: events are separated by a blank line; each has "event:" and "data:" lines.
  let buf = '';
  for await (const bytes of res.body) {
    buf += Buffer.from(bytes).toString();
    let end;
    while ((end = buf.indexOf('\n\n')) >= 0) {
      const raw = buf.slice(0, end);
      buf = buf.slice(end + 2);
      const event = raw.match(/^event: (.*)$/m)?.[1];
      const data = JSON.parse(raw.match(/^data: (.*)$/m)?.[1] ?? 'null');
      if (event === 'status') console.log(`  … ${data.text}`);
      if (event === 'transcript') console.log(`  🎤 heard: "${data.text}"`);
      if (event === 'meta') {
        conversationId = data.conversationId;
        if (data.caption) console.log(`  your image, as gemma3 sees it: ${data.caption}`);
        if (data.searchedFor) console.log(`  searched for: "${data.searchedFor}"`);
        console.log(`  retrieved similarities: [${data.retrieved.join(', ')}]`);
      }
      if (event === 'token') process.stdout.write(data.t);
      if (event === 'done') console.log(`\n  citations: ${data.citations.map((c) => `[${c.n}] ${c.kind === 'image' ? `🖼 ${c.filename}` : c.startMs != null ? `🔊 ${c.filename} @ ${Math.floor(c.startMs / 60000)}:${String(Math.floor(c.startMs / 1000) % 60).padStart(2, '0')}` : c.snippet.split('\n')[0]} (${c.similarity})`).join('; ') || 'none'}\n  tokens: prompt=${data.usage.promptTokens} output=${data.usage.outputTokens}`);
      if (event === 'error') console.log(`\n  ERROR: ${data.message}`);
    }
  }
}
