// Run: npm test   (builds, then runs against dist/)
import test from 'node:test';
import assert from 'node:assert/strict';
import { chunkByChars, distinctFrames, groupSegments } from '../dist/chunk.js';

test('distinctFrames: drops repeats of the last kept shot, compares against the last KEPT frame', () => {
  const unit = (deg) => [Math.cos((deg * Math.PI) / 180), Math.sin((deg * Math.PI) / 180)];
  // shot A, A again, slow pan (+10° steps, each step similar to the previous), cut to shot B
  const frames = [unit(0), unit(0), unit(10), unit(20), unit(30), unit(90)];
  // cos(10°)=0.985 > 0.95 but cos(20°)=0.94 < 0.95: the pan keeps a frame every ~20°, not every 10°
  assert.deepEqual(distinctFrames(frames, 0.95), [0, 3, 5]);
  assert.deepEqual(distinctFrames([], 0.9), []);
  assert.deepEqual(distinctFrames([unit(0)], 0.9), [0]);
});

// 20 segments of 5 s each, ~60 chars of text
const segs = Array.from({ length: 20 }, (_, i) => ({ startMs: i * 5000, endMs: i * 5000 + 4800, text: `Segment ${i} says something worth remembering here.` }));

test('groupSegments: windows respect char/time limits, keep timestamps, overlap by one segment', () => {
  const w = groupSegments(segs, 200, 30_000);
  assert.ok(w.length > 3);
  for (const x of w) {
    assert.ok(x.text.length <= 200, `window too long: ${x.text.length}`);
    assert.ok(x.endMs - x.startMs <= 30_000);
  }
  assert.equal(w[0].startMs, 0);
  assert.equal(w.at(-1).endMs, segs.at(-1).endMs);
  for (let k = 1; k < w.length; k++) {
    const lastOfPrev = w[k - 1].text.split('. ').at(-1).replace(/\.$/, '');
    assert.ok(w[k].text.startsWith(lastOfPrev), `window ${k} should start with the previous window's last segment`);
  }
  const all = w.map((x) => x.text).join(' ');
  for (let i = 0; i < segs.length; i++) assert.ok(all.includes(`Segment ${i} `), `segment ${i} lost`);
});

test('groupSegments: time limit cuts even when chars allow more; huge single segment still progresses', () => {
  assert.ok(groupSegments(segs, 10_000, 12_000).every((x) => x.endMs - x.startMs <= 12_000));
  const huge = [{ startMs: 0, endMs: 1000, text: 'x'.repeat(900) }, { startMs: 1000, endMs: 2000, text: 'short' }];
  assert.deepEqual(groupSegments(huge, 500).map((x) => x.text.length), [900, 5]);
  assert.deepEqual(groupSegments([]), []);
});

const words = Array.from({ length: 2000 }, (_, i) => `word${i}`);
const long = words.join(' ').replace(/(word\d*9) /g, '$1. '); // a sentence every 10 words

test('empty / whitespace-only text gives no chunks', () => {
  assert.deepEqual(chunkByChars(''), []);
  assert.deepEqual(chunkByChars('  \n\n \t '), []);
});

test('short text is one chunk', () => {
  assert.deepEqual(chunkByChars('Hello   world.\r\n'), ['Hello world.']);
});

test('long text: size limit, overlap, nothing lost', () => {
  const chunks = chunkByChars(long, 1000, 150);
  assert.ok(chunks.length > 10);
  for (const c of chunks) assert.ok(c.length > 0 && c.length <= 1000, `chunk length ${c.length}`);
  for (let i = 1; i < chunks.length; i++) {
    const tail = chunks[i - 1].split(' ').slice(-3).join(' ');
    assert.ok(chunks[i].includes(tail), `chunk ${i} should repeat the end of chunk ${i - 1}`);
  }
  const seen = new Set(chunks.join(' ').split(/[ .]+/));
  assert.ok(words.every((w) => seen.has(w)), 'every word survives chunking');
  assert.ok(chunks.every((c) => /^word\d/.test(c)), 'chunks start at a word boundary');
});

test('markdown: never ends a chunk with an orphaned heading, starts sections cleanly', () => {
  const section = (n) => `## Section ${n}\n\n` + Array.from({ length: 30 }, (_, i) => `Fact ${n}.${i} is true.`).join(' ');
  const md = [1, 2, 3, 4, 5].map(section).join('\n\n');
  const chunks = chunkByChars(md, 1000, 150);
  for (const c of chunks) assert.ok(!/\n#+ [^\n]*$/.test(c), `chunk ends with a heading: ...${c.slice(-40)}`);
  for (const c of chunks.filter((c) => c.startsWith('##'))) {
    const n = c.match(/^## Section (\d)/)[1];
    assert.ok(!c.includes(`Fact ${n - 1}.`), 'a chunk that starts at a heading has no overlap from the previous section');
  }
  assert.ok(chunks.filter((c) => c.startsWith('## Section')).length >= 4, 'most sections start their own chunk');
});

test('prefers to cut at a sentence end', () => {
  const chunks = chunkByChars(long, 1000, 150);
  assert.ok(chunks.slice(0, -1).every((c) => c.endsWith('.')), 'non-final chunks end on a sentence');
});
