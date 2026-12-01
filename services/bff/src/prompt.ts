import type { ChatMessage } from './ollama.service.js';

// imageB64 is set for retrieved image chunks we send to the vision model alongside their caption.
// startMs/endMs are set for audio/video transcript windows and video frames; modality is the whole document's.
export type ContextChunk = {
  filename: string; kind?: string; content?: string; imageB64?: string; startMs?: number | null; endMs?: number | null;
  modality?: string;
};

// 83500 -> "1:23"
export const formatMs = (ms: number) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`;
export type Turn = { role: string; content: string };

export const SYSTEM_PROMPT = `You answer questions using ONLY the numbered context passages from the user's documents, plus any image the user attached.
- Image passages (photos and video frames) are pictures: their description and the attached picture are both evidence.
- Recording and video transcripts are automatic speech recognition: names may be misspelled. For audio and video, say when it was said or shown (e.g. "at 1:00").
- Search is fuzzy, so some passages may be unrelated: use only the ones that answer the question and never mention the others.
- Cite each fact from a passage with its number in square brackets, like [1] or [2][3].
- If neither the passages nor the user's image contain the answer, reply exactly: "I couldn't find that in your documents." Never use outside knowledge or guess.
- Answer in one to three full sentences that say what you found, then cite it; never reply with citations alone. When an image answers the question, describe what it shows.`;
// No example sentences above: the 4B model copied "Yes, there is a photo of ..." verbatim into unrelated answers.

// How a passage introduces itself to the model: what kind of source, and when (for audio/video).
function label(c: ContextChunk): string {
  const span = c.startMs != null ? `${formatMs(c.startMs)}–${formatMs(c.endMs ?? c.startMs)}` : '';
  if (c.kind === 'image' && c.modality === 'video') return `(video "${c.filename}", frame shown at ${span}) Description: ${c.content}`;
  if (c.kind === 'image') return `(image "${c.filename}") Description: ${c.content}`;
  if (span) return `(${c.modality === 'video' ? 'video' : 'recording'} "${c.filename}", ${span}) Transcript: ${c.content}`;
  return `(from ${c.filename})\n${c.content}`;
}

// Context goes in the latest user turn only, so stored history stays small and each turn gets fresh passages.
// Images ride on that same turn in a fixed order (user's image first), and the text says which is which.
export function buildMessages(question: string, context: ContextChunk[], history: Turn[], userImageB64?: string): ChatMessage[] {
  const passages = context.length ? context.map((c, i) => `[${i + 1}] ${label(c)}`).join('\n\n') : '(no relevant passages found)';

  const images: string[] = [];
  const labels: string[] = [];
  if (userImageB64) { images.push(userImageB64); labels.push("the user's image"); }
  context.forEach((c, i) => { if (c.imageB64) { images.push(c.imageB64); labels.push(`passage [${i + 1}]`); } });

  const attached = labels.length ? `Attached images, in order: ${labels.join(', ')}.\n\n` : '';
  return [
    { role: 'system', content: SYSTEM_PROMPT },
    ...history,
    { role: 'user', content: `Context:\n${passages}\n\n${attached}Question: ${question}`, ...(images.length ? { images } : {}) },
  ];
}

// Combine several search result lists: one entry per chunk, keeping its best (smallest) distance, nearest first.
export function mergeBest<T extends { id: string; distance: number }>(lists: T[][]): T[] {
  const best = new Map<string, T>();
  for (const c of lists.flat()) if (!best.has(c.id) || c.distance < best.get(c.id)!.distance) best.set(c.id, c);
  return [...best.values()].sort((a, b) => a.distance - b.distance);
}

// Reciprocal Rank Fusion: merge ranked lists whose SCORES aren't comparable (bge-m3 ~0.6 vs CLIP ~0.29 for a good
// match) by using RANKS instead. Each list gives an item 1/(k + rank); items several lists agree on rise to the top.
// k = 60 is the standard damping constant from the original RRF paper.
export function rrf<T extends { id: string }>(lists: T[][], k = 60): T[] {
  const score = new Map<string, number>();
  const item = new Map<string, T>();
  for (const list of lists)
    list.forEach((c, i) => {
      score.set(c.id, (score.get(c.id) ?? 0) + 1 / (k + i + 1));
      if (!item.has(c.id)) item.set(c.id, c);
    });
  return [...item.values()].sort((a, b) => score.get(b.id)! - score.get(a.id)!);
}

// Passage numbers the answer cites: "[1]", "[2][3]" and "[1, 3]" all count.
export function citedNumbers(answer: string): Set<number> {
  const nums = [...answer.matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)].flatMap((m) => m[1].split(',').map(Number));
  return new Set(nums);
}
