import test from 'node:test';
import assert from 'node:assert/strict';
import { buildMessages, citedNumbers, formatMs, mergeBest, rrf, SYSTEM_PROMPT } from '../dist/prompt.js';

test('rrf: items several lists agree on beat a single list\'s #1; scores are ignored', () => {
  const text = [{ id: 'caption-hit' }, { id: 'zebra' }, { id: 'wifi' }];
  const clip = [{ id: 'zebra' }, { id: 'clip-only' }];
  // zebra: 1/62 + 1/61 beats caption-hit's 1/61 alone
  assert.deepEqual(rrf([text, clip]).map((c) => c.id), ['zebra', 'caption-hit', 'clip-only', 'wifi']);
  assert.deepEqual(rrf([[], text]).map((c) => c.id), ['caption-hit', 'zebra', 'wifi']);
  assert.deepEqual(rrf([]), []);
});

test('mergeBest dedupes by id, keeps the best distance, sorts nearest first', () => {
  const plain = [{ id: 'wifi', distance: 0.4 }, { id: 'hours', distance: 0.6 }];
  const combined = [{ id: 'hours', distance: 0.43 }, { id: 'pay', distance: 0.5 }];
  assert.deepEqual(mergeBest([plain, combined]), [
    { id: 'wifi', distance: 0.4 },
    { id: 'hours', distance: 0.43 },
    { id: 'pay', distance: 0.5 },
  ]);
});

test('numbers passages and puts them in the last user turn, after history', () => {
  const history = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }];
  const msgs = buildMessages('Dogs inside?', [
    { filename: 'a.md', content: 'Dogs on patio only.' },
    { filename: 'b.md', content: 'Wifi is raincloud.' },
  ], history);
  assert.equal(msgs[0].content, SYSTEM_PROMPT);
  assert.deepEqual(msgs.slice(1, 3), history);
  const last = msgs.at(-1);
  assert.equal(last.role, 'user');
  assert.match(last.content, /\[1\] \(from a\.md\)\nDogs on patio only\.\n\n\[2\] \(from b\.md\)/);
  assert.match(last.content, /Question: Dogs inside\?$/);
});

test('image passages: described in text, images attached in a labelled order (user image first)', () => {
  const msgs = buildMessages('Is this a penguin?', [
    { filename: 'notes.md', kind: 'text', content: 'Penguins live south.' },
    { filename: 'penguin.jpg', kind: 'image', content: 'A king penguin.', imageB64: 'IMG2' },
  ], [], 'USERIMG');
  const last = msgs.at(-1);
  assert.match(last.content, /\[2\] \(image "penguin\.jpg"\) Description: A king penguin\./);
  assert.match(last.content, /Attached images, in order: the user's image, passage \[2\]\./);
  assert.deepEqual(last.images, ['USERIMG', 'IMG2']);
});

test('recording passages carry their time range', () => {
  const last = buildMessages('When is the party?', [
    { filename: 'meeting.m4a', kind: 'text', content: 'The party is on December 19.', startMs: 60000, endMs: 68500 },
    { filename: 'notes.md', kind: 'text', content: 'Plain text.', startMs: null },
  ], []).at(-1);
  assert.match(last.content, /\[1\] \(recording "meeting\.m4a", 1:00–1:08\) Transcript: The party is on December 19\./);
  assert.match(last.content, /\[2\] \(from notes\.md\)\nPlain text\./);
  assert.equal(formatMs(0), '0:00');
  assert.equal(formatMs(83500), '1:23');
  assert.equal(formatMs(3_725_000), '62:05');
});

test('video passages: frames say when they were shown, transcripts say video not recording', () => {
  const last = buildMessages('q', [
    { filename: 'tour.mp4', kind: 'image', modality: 'video', content: 'A zebra.', startMs: 30000, endMs: 35000 },
    { filename: 'tour.mp4', kind: 'text', modality: 'video', content: 'Thanks for watching.', startMs: 31800, endMs: 35800 },
    { filename: 'meeting.m4a', kind: 'text', modality: 'audio', content: 'Hi.', startMs: 0, endMs: 5000 },
  ], []).at(-1);
  assert.match(last.content, /\[1\] \(video "tour\.mp4", frame shown at 0:30–0:35\) Description: A zebra\./);
  assert.match(last.content, /\[2\] \(video "tour\.mp4", 0:31–0:35\) Transcript: Thanks for watching\./);
  assert.match(last.content, /\[3\] \(recording "meeting\.m4a", 0:00–0:05\) Transcript: Hi\./);
});

test('no images -> no images field and no attachment note', () => {
  const last = buildMessages('q', [{ filename: 'a.md', content: 'x' }], []).at(-1);
  assert.equal(last.images, undefined);
  assert.doesNotMatch(last.content, /Attached images/);
});

test('says so when nothing was retrieved', () => {
  assert.match(buildMessages('q', [], []).at(-1).content, /no relevant passages found/);
});

test('parses citation styles', () => {
  assert.deepEqual([...citedNumbers('Patio only [1]. Wifi [2][3], hours [1, 4].')].sort(), [1, 2, 3, 4]);
  assert.equal(citedNumbers('No citations here').size, 0);
});
