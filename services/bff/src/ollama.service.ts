import { Injectable } from '@nestjs/common';

const OLLAMA = 'http://localhost:11434';
export const EMBED_MODEL = 'bge-m3'; // 1024 dims, must match vector(1024) in the DB
export const CHAT_MODEL = 'gemma3:4b'; // vision-capable: messages may carry base64 images
// Captions get indexed as facts, so forbid guessing: an earlier prompt invented "GIBSON" text on an unbranded guitar.
export const CAPTION_PROMPT =
  'Describe this image for a search index in 2-4 factual sentences: main subject, notable objects, setting and colors. ' +
  'Only state what is clearly visible. Do not guess brands, models, sex, age or locations. ' +
  'Quote text only if it is legible in the image; otherwise do not mention text. No preamble.';

export type ChatMessage = { role: string; content: string; images?: string[] };

// One line of Ollama's NDJSON chat stream. The final line has done=true plus token counts.
export type ChatPart = {
  message?: { content: string };
  done?: boolean;
  prompt_eval_count?: number;
  eval_count?: number;
  error?: string;
};

@Injectable()
export class OllamaService {
  // One call embeds many texts; vectors come back in input order.
  async embed(input: string[]): Promise<number[][]> {
    const res = await fetch(`${OLLAMA}/api/embed`, {
      method: 'POST',
      body: JSON.stringify({ model: EMBED_MODEL, input }),
    });
    if (!res.ok) throw new Error(`Ollama embed ${res.status}: ${await res.text()}`);
    return (await res.json()).embeddings;
  }

  // Streams the answer token by token. Ollama sends NDJSON: one JSON object per line, split across arbitrary byte chunks.
  // Image -> searchable text. The caption is what gets embedded, so it decides what can be found later.
  async describeImage(imageB64: string): Promise<string> {
    const res = await fetch(`${OLLAMA}/api/chat`, {
      method: 'POST',
      body: JSON.stringify({
        model: CHAT_MODEL,
        stream: false,
        options: { temperature: 0.2 },
        messages: [{ role: 'user', content: CAPTION_PROMPT, images: [imageB64] }],
      }),
    });
    if (!res.ok) throw new Error(`Ollama caption ${res.status}: ${await res.text()}`);
    return (await res.json()).message.content.trim();
  }

  // Query rewriting: turn the user's message (+ recent history) into a short standalone SEARCH query.
  // Fixes both follow-ups ("and on weekends?") and meta-heavy questions ("what picture is shown when they talk about X?")
  // whose few topic words get averaged away in the embedding.
  async rewriteQuery(question: string, history: { role: string; content: string }[]): Promise<string> {
    // Only the user's turns: they carry the topic. Answers leaked details ("raincloud2024 weekend opening hours").
    const convo = history.filter((m) => m.role === 'user').map((m) => `user: ${m.content.slice(0, 300)}`).join('\n');
    const res = await fetch(`${OLLAMA}/api/chat`, {
      method: 'POST',
      body: JSON.stringify({
        model: CHAT_MODEL,
        stream: false,
        options: { temperature: 0, num_predict: 32 },
        messages: [{
          role: 'user',
          content:
            'Rewrite the LAST user message as a short standalone search query: only the topic words and names needed to ' +
            'find the answer. Resolve references using the conversation, but keep only the CURRENT topic. ' +
            'Drop words about the form of the answer (picture, video, screen, show me, talk about). Reply with the query only.\n\n' +
            // Few-shot with <placeholders>: concrete examples (a bike shop) leaked into real queries ("cycling mascot").
            'Patterns:\n' +
            'Last user message: What is shown on screen when they talk about <topic>?\nQuery: <topic>\n' +
            'Conversation: user: When does <place> open on weekdays?\nLast user message: and on weekends?\nQuery: <place> weekend opening hours\n' +
            'Conversation: user: Tell me about <product>.\nLast user message: how much does it cost?\nQuery: <product> price\n' +
            'Conversation: user: Where is <place>?\nuser: What is <thing>?\nLast user message: What is the <other> policy?\nQuery: <other> policy\n' +
            'Conversation: user: When does <place> open on weekdays?\nuser: What is the <other> policy?\nLast user message: and on weekends?\nQuery: <place> weekend opening hours\n\n' +
            `Conversation:\n${convo || '(none)'}\nLast user message: ${question}\nQuery:`,
        }],
      }),
    });
    if (!res.ok) throw new Error(`Ollama rewrite ${res.status}: ${await res.text()}`);
    // The 4B model resolves references well but won't reliably drop format words, so code does that part.
    const query = (await res.json()).message.content
      .replace(/^["'\s]+|["'\s]+$/g, '')
      .replace(/\b(pictures?|photos?|photographs?|images?|videos?|screen|shown?|showing)\b/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return query || question;
  }

  async *chat(messages: ChatMessage[], signal?: AbortSignal): AsyncGenerator<ChatPart> {
    const res = await fetch(`${OLLAMA}/api/chat`, {
      method: 'POST',
      signal,
      body: JSON.stringify({
        model: CHAT_MODEL,
        messages,
        stream: true,
        // num_ctx: Ollama's default window is small and overflow is cut from the START (the system rules) silently.
        options: { temperature: 0.2, num_ctx: 8192 },
      }),
    });
    if (!res.ok || !res.body) throw new Error(`Ollama chat ${res.status}: ${await res.text()}`);
    const decoder = new TextDecoder();
    let buf = '';
    for await (const bytes of res.body) {
      buf += decoder.decode(bytes, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const part: ChatPart = JSON.parse(line);
        if (part.error) throw new Error(`Ollama chat: ${part.error}`);
        yield part;
      }
    }
  }
}
