# Roadmap: multimodal RAG chatbot

Build one modality at a time, each end to end (ingest → embed → store → retrieve → answer → UI).
Every phase has: **Learn** (concepts to understand first), **Tasks** (what to build), **Done when** (how to check it).

```
Flutter ──REST──▶ BFF (Nest :3000) ──gRPC──▶ data-service (Nest :50051) ──▶ Postgres + pgvector (:5433)
                    └──HTTP──▶ Ollama (:11434)   bge-m3 = embeddings, gemma3:4b = chat/vision
```

## Run it
```bash
docker compose up -d                               # Postgres + pgvector (:5433) and the CLIP embedder (:8001). Ollama runs natively (brew services start ollama)
cd services/data && npm run start:dev               # gRPC data-service (:50051)
cd services/bff  && npm run start:dev               # REST BFF (:3000)
cd app && flutter run -d chrome                     # web app (or: flutter run -d web-server --web-port 8080)
```
Tests: `cd services/bff && npm test`, `node services/data/test/smoke.mjs`, `cd app && flutter test`, `node scripts/eval.mjs`.

Gotchas already hit:
- **NestJS 12 is ESM-only.** The package needs `"type": "module"`, tsconfig `module: nodenext`, and imports ending in `.js`. Copy the setup in `services/data`.
- **Prisma can't read or write `vector` columns.** Use `$queryRaw` / `$executeRaw`.
- **`prisma migrate dev` can hang on an interactive prompt.** Use `prisma migrate deploy` to apply migrations.
- **TypeScript 6 no longer loads `@types/*` packages automatically.** Add `"types": ["node"]` to tsconfig.
- **`nest start --watch` keeps serving the old build after a compile error, and never reloads `tsconfig.json`.** If behaviour doesn't change after an edit, check its log and restart it.
- **`prisma migrate dev` adds `DROP INDEX` for our HNSW indexes** (Prisma can't express vector indexes, so it treats them as drift). Always create migrations with `--create-only`, delete those lines, then `prisma migrate deploy`.
- **The newest PyAV broke faster-whisper's own audio decoder.** `services/embedder` decodes with system ffmpeg instead, and all Python packages are pinned in `requirements.txt`.

---

## Phase 0: Foundations ✅ (done, now understand it)

- [ ] `docker compose up -d`, then start the data-service: `cd services/data && npm run build && npm start`
- [ ] Run `node test/smoke.mjs`. It inserts 3 fake vectors and searches them. Explain why the distances are 0, 0.29 and 1.
- [ ] Read `prisma/schema.prisma` and the migration SQL. Find the two lines added by hand, and say why Prisma couldn't generate them.
- [ ] Read `searchChunks` in `src/rag.controller.ts`. What does `<=>` compute? Why `ORDER BY ... LIMIT`?
- [ ] Look up: cosine distance vs L2 distance vs dot product.

---

## Phase 1: Text

### 1.1 Vectorization: what is an embedding?
**Learn:**
- An embedding model maps text to a fixed-length list of numbers, a point in 1024-d space.
- Similar meaning gives a similar direction.
- Embedding models are trained contrastively, unlike chat models.

- [x] `ollama pull bge-m3`
- [x] Call it directly:
  `curl localhost:11434/api/embed -d '{"model":"bge-m3","input":["I love dogs","Puppies are great"]}'`
- [x] Write `scripts/similarity.mjs`:
  - Embed about 8 sentences (some about dogs, some about cars, one in another language).
  - Print a cosine-similarity matrix.
  - Questions to answer: Do the dog sentences cluster? Does translation keep the meaning?
- [x] In the same script, print each vector's **length (L2 norm)**. Is it 1? If so, why does cosine similarity become a plain dot product?
- [x] Note what *doesn't* work: negation ("I love dogs" vs "I hate dogs"). Check how close they are.

**Done when:** you can explain why "car" is far from "puppy" but "puppy" is close to "dog".

### 1.2 Tokenization: what the model actually reads
**Learn:**
- Models read tokens, not words: subword pieces made by BPE or SentencePiece.
- Each model has a token limit (bge-m3: 8192, gemma3:4b: 128k context).
- Text past the limit is silently cut off.

- [x] `/api/embed` returns `prompt_eval_count`. Compare word count with token count for English, code, a long URL, emoji, and non-English text.
- [x] Write `scripts/tokens.mjs` with `@huggingface/transformers`:
  - Load the tokenizer with `AutoTokenizer.from_pretrained('BAAI/bge-m3')`.
  - Print `tokenizer.tokenize("unbelievable")` and a few other words.
  - Look at the encoded IDs too.
- [ ] Note that the chat model (gemma3) uses a *different* tokenizer. In 1.6, read `prompt_eval_count` from `/api/chat` to see your prompt budget.

**Done when:** you can explain why chunk sizes are measured in tokens, not characters.

### 1.3 BFF skeleton
- [x] Create `services/bff` as an ESM Nest 12 app, copying the config from `services/data`.
  - Add `@nestjs/platform-express` for HTTP.
- [x] Connect to the data-service:
  - Use `ClientsModule.register` with `Transport.GRPC`.
  - Use the same proto and the same `loader` options as `services/data/src/main.ts`.
  - Call `client.getService('RagData')`.
- [x] Add `GET /documents`, which proxies `listDocuments`.
  - gRPC client methods return Observables: use `firstValueFrom`.

**Done when:** `curl localhost:3000/documents` returns `{"documents":[]}`.

### 1.4 Ingestion: file → chunks → vectors → DB
- [x] Add `POST /documents` (multipart).
  - Use `FileInterceptor` with multer `diskStorage` to save into `./storage`.
  - Call `createDocument` (`modality: 'text'`).
- [x] Extract text: read `.txt`/`.md` directly, and use `pdf-parse` for `.pdf`.
- [x] Write a **chunker** in `chunk.ts`:
  - Start with characters: about 1000 chars with 150 overlap.
  - Unit-test it with `node --test`: overlap is correct, no empty chunks, short text gives 1 chunk.
- [x] Embed every chunk in one batched `/api/embed` call (`input: [...]`), then call `insertChunks`.
- [x] Set `updateDocumentStatus` to `ready`, or to `failed` with the error.
  - Run ingestion *after* responding to the upload; a fire-and-forget promise is enough.

**Done when:** you upload a PDF, it shows `ready`, and `select count(*), min(length(content)) from chunks` looks sensible.

### 1.5 Retrieval: find the right chunks
- [x] Add `POST /debug/search {text, topK}`.
  - Embed the query, call `searchChunks`, and return the content with its `distance`. No LLM involved yet.
- [x] Experiment:
  - Ask the same question three different ways. How does the distance change?
  - Ask something that isn't in the document. What does the top distance look like? Pick a **cutoff threshold**.
- [x] Look at the index in `psql`:
  - Run `EXPLAIN ANALYZE` on the search query.
  - Run it again after `SET enable_indexscan = off`.
  - Compare exact vs HNSW (approximate) search. With few rows Postgres may skip the index, so find out why.

**Done when:** for 5 questions about your document, the right chunk is in the top 3.

### 1.6 Generation: answer from the chunks
**Learn:**
- RAG is retrieval plus a prompt that says "answer only from this context and cite [n]".
- The model only knows what you put in the prompt.

- [x] Add `POST /chat {conversationId?, text}`:
  1. Retrieve the top-k chunks and drop those above your threshold.
  2. Build the messages: a system rule, then the context as numbered `[1] ...` blocks, then recent history, then the question.
  3. Call Ollama `/api/chat` with `stream: true`. It returns NDJSON lines.
  4. Stream to the client as SSE: set the `text/event-stream` header and `res.write('data: ...\n\n')`.
     - `@Sse` only supports GET, so use `@Res()`.
  5. In the final event, send the citations (chunk id, filename, snippet).
  6. Save the user and assistant messages with `createConversation` and `appendMessage`.
- [x] Log `prompt_eval_count`. How many tokens does your context use? What happens with topK = 20?
- [x] Ask something outside the document. Does it refuse or make things up? Tune the system prompt.

**Done when:** `curl -N -X POST localhost:3000/chat -H 'content-type: application/json' -d '{"text":"..."}'` streams a cited answer.

### 1.7 Evaluate and tune (the real RAG skill)
- [x] Write about 10 question → expected-chunk pairs for your documents in `scripts/eval.mjs`. Measure the **hit rate @3**.
- [x] Switch the chunker to **token-based** chunking:
  - Encode with the 1.2 tokenizer, slide a window over the IDs, and decode each window.
  - Re-ingest and compare the hit rate.
- [x] Try chunk sizes of 128, 256 and 512 tokens, and overlaps of 0 and 15%. Write down which works best and why.
  - Result: structure-aware chars 500/75 won (hit@1 15/15, MRR 1.0, ~250 prompt tokens for the top 3). Naive token windows lost because they cut mid-sentence. The cutoff was recalibrated to 0.50.

### 1.8 Flutter: text UI
- [x] `flutter create app --platforms=web`. Web only, by choice. The BFF enables CORS so the browser may call it.
- [x] Knowledge base screen: pick a file (`file_picker`) → `POST /documents`, then list documents with their status.
- [x] Chat screen:
  - Send a message, then read the SSE stream with `http` (`client.send` → `response.stream`) and append tokens as they arrive.
  - Show citation chips under the answer.

**Done when:** you can upload a PDF and chat with it from the app.

---

## Phase 2: Images
**Decision first.** Pick A or B: **Chosen: A first (built), then B as an experiment.**
- **A. Caption → text (Ollama only).**
  - gemma3 describes the image, and bge-m3 embeds the description.
  - Images then live in the same index as text, with no new service.
- **B. Native image embeddings.**
  - A CLIP/SigLIP model (a small Python service) embeds the image pixels.
  - This is a *different vector space*, so it needs its own column. Text→image search goes through CLIP's text encoder.
- Recommended: build A, then add B as an experiment and compare the results.

- [x] Ingestion: an image upload is stored, captioned with gemma3 (`/api/chat` with `images: [base64]`), and saved as a chunk with `kind: 'image'`, `content: caption` and `mediaPath`.
- [x] Chat attachment: the user's image goes directly to gemma3, and its caption is also used as an extra retrieval query.
- [x] Retrieved image chunks: send the actual images (up to 3) to gemma3, not just the captions.
- [x] Add `GET /files/*` to serve `storage/`. Flutter shows thumbnails in citations and has an attach-image button.

**Done when:** you upload a photo of a cat, ask "do I have any pet photos?", and the answer cites the cat image.

**Phase 2B (CLIP) — built.** `services/embedder` (CLIP ViT-B-32, 512-d) runs in Docker. Every image is stored with a caption vector (bge-m3) and a pixel vector (CLIP, in its own column and HNSW index). Chat searches text, then CLIP text→image, then CLIP image→image, and fuses them with RRF. There is one cutoff per space, all measured by `scripts/eval-images.mjs`: text 0.50, captions 0.58, CLIP text 0.25, CLIP image 0.80.

## Phase 3: Audio
**Learn:** turn speech into timestamped text, then reuse the whole text pipeline.
- [x] Add speech-to-text. Ollama can't do it, so use a `faster-whisper` FastAPI container or a `whisper.cpp` server.
- [x] Ingestion: transcribe to segments `{start_ms, end_ms, text}`, group them into ~30 s windows, then embed as text chunks with `startMs`/`endMs`.
- [x] Voice-note question: transcribe it, then treat it as the text query.
- [x] Flutter: record a voice note (`record`), and make citations play from their timestamp (`just_audio`).

**Done when:** you ask about something said in a podcast, and the citation jumps to the right second.

Notes from building it:
- Handy (cjpais/handy) was evaluated: it's a desktop push-to-talk dictation app with no file input, API or timestamps, so it can't replace server-side Whisper. It can still dictate questions into the chat box.
- Whisper mishears names and jargon ("Harrow Lane" became "Aerolane", "mocha" became "matches"), and those errors flow into answers. A vocabulary `initial_prompt` fixed most of them in a manual test, but it isn't wired in yet: it needs a vocabulary source, such as names taken from your indexed documents.
- A citation timestamp is the start of its ~30 s window, so the cited fact can be up to 30 s later. Shorter windows are more precise but give less context.

## Phase 4: Video
**Learn:** a video is just images plus audio on a shared timeline.
- [x] Use ffmpeg to extract the audio track and run the Phase 3 pipeline on it.
- [x] Use ffmpeg to extract a keyframe every ~5 s and run the Phase 2 pipeline on each, with `startMs` set to the frame time.
- [x] Citations seek the video (`video_player`) to `startMs`.

**Done when:** "when does the speaker show the diagram?" returns a timestamp that lands on it.

Notes from building it:
- Frames are picked with ffmpeg `select` (the first frame at least N s after the last one picked). `fps=1/N` took frames from the middle of each window, so every label was 2.5 s early. This was caught by comparing with the ground truth in `samples/video/tour.json`.
- Repeated shots are dropped with CLIP image→image similarity (≥ 0.92 counts as the same shot). For the 36 s tour video, 8 frames became 6.
- Transcript windows shrank from 500 chars / 30 s to **250 / 15 s**. Narration changes topic every few seconds, and 30 s windows blurred about 4 topics into one vector.
- **Same-moment linking:** the #1 hit, if it comes from a video, also brings in the other channel at that time (a frame for speech, speech for a frame). This answers "what is on screen when they talk about X?".
- **Query rewriting** (an LLM call plus a regex that strips format words) replaced the previous-question-plus-follow-up trick. It scores 4/5 on `scripts/eval-rewrite.mjs`.

## Extra: ask about chosen documents
**Learn:** metadata filtering, and why a filter on top of an approximate (HNSW) index can silently return nothing.
- [x] `SearchChunksRequest.document_ids`: the data-service filters with `c.document_id = ANY(...)` on every vector space.
- [x] `SET LOCAL hnsw.iterative_scan = strict_order`, so filtered HNSW scans keep going until LIMIT is met.
- [x] `/chat` and `/debug/search` accept `documentIds` (comma-separated or a JSON array).
- [x] Flutter: the "Choose which documents to ask about" button opens a checklist, and chips show the scope.

**Done when:** the wifi question scoped to `meeting.m4a` says "couldn't find that", and scoped to the handbook it answers.
