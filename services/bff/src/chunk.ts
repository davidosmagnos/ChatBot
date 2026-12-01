// Split text into overlapping ~size-char windows, cutting at the nicest boundary near the end
// (markdown heading > paragraph > sentence > line > word) so chunks don't end mid-thought.
export type Segment = { startMs: number; endMs: number; text: string };

// Group Whisper segments (~sentences) into windows of up to maxChars / maxMs, cutting only BETWEEN segments so no
// sentence is split. The next window repeats the previous window's last segment: the transcript version of overlap.
// 250 chars / 15 s: narration changes topic every few seconds, so 30 s windows blurred ~4 topics into one vector
// (tour video: 2 of 5 questions fell below the cutoff at 500/30, all passed at 250/15). 150/10 scored even higher,
// but windows of one sentence lose the overlap and split multi-sentence facts.
export function groupSegments(segments: Segment[], maxChars = 250, maxMs = 15_000): Segment[] {
  const out: Segment[] = [];
  let i = 0;
  while (i < segments.length) {
    let j = i;
    let chars = segments[i].text.length;
    while (
      j + 1 < segments.length &&
      chars + 1 + segments[j + 1].text.length <= maxChars &&
      segments[j + 1].endMs - segments[i].startMs <= maxMs
    ) chars += 1 + segments[++j].text.length;
    out.push({ startMs: segments[i].startMs, endMs: segments[j].endMs, text: segments.slice(i, j + 1).map((s) => s.text).join(' ') });
    if (j + 1 >= segments.length) break;
    i = j > i ? j : j + 1; // overlap by one segment, unless the window was a single (huge) segment: then just move on
  }
  return out;
}

// Video keyframes: keep a frame only if it looks different from the last KEPT frame (CLIP image vectors, unit length).
// Comparing to the last kept one (not just the previous frame) stops a slow pan from keeping every frame.
// Returns the indexes to keep; the first frame is always kept.
export function distinctFrames(vectors: number[][], maxSimilarity: number): number[] {
  const kept: number[] = [];
  for (let i = 0; i < vectors.length; i++) {
    const last = kept.at(-1);
    const sim = last == null ? -1 : vectors[i].reduce((s, v, k) => s + v * vectors[last][k], 0);
    if (sim < maxSimilarity) kept.push(i);
  }
  return kept;
}

// 500/75 won scripts/eval.mjs (hit@1 15/15, cheapest prompt) over 1000/150 and naive token windows.
// shortcut: sized in chars; code/URL-heavy docs pack ~2x more tokens per char, so measure in tokens if you ingest those.
export function chunkByChars(text: string, size = 500, overlap = 75): string[] {
  const clean = text.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  const chunks: string[] = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(start + size, clean.length);
    let atHeading = false;
    if (end < clean.length) {
      const earliest = start + Math.floor(size * 0.6); // don't shrink a chunk below 60% just to find a boundary
      // Cut BEFORE a heading so it starts the next chunk with its content, instead of dangling at the end of this one.
      // A heading is a strong topic boundary, so allow cutting there even at 30% (one topic per chunk beats size).
      const heading = clean.lastIndexOf('\n#', end - 1);
      if (heading >= start + Math.floor(size * 0.3)) {
        end = heading + 1;
        atHeading = true;
      } else {
        for (const sep of ['\n\n', '. ', '\n', ' ']) {
          const i = clean.lastIndexOf(sep, end - sep.length);
          if (i >= earliest) { end = i + sep.length; break; }
        }
      }
    }
    const piece = clean.slice(start, end).trim();
    if (piece) chunks.push(piece);
    if (end >= clean.length) break;
    if (atHeading) { start = end; continue; } // no sentence crosses a heading, so no overlap needed
    // Step back by `overlap`, then forward to the next word start so the overlap doesn't begin mid-word.
    const back = end - overlap;
    const space = clean.indexOf(' ', back);
    start = space >= 0 && space < end ? space + 1 : Math.max(back, start + 1);
  }
  return chunks;
}
