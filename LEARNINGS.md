# Learning notes: building a multimodal RAG chatbot

A record of everything covered while building this project, from Phase 0 (foundations) to Phase 4 (video). It has the jargon, the decisions with their reasons, every quiz with model answers, the numbers we measured, the mistakes we hit, and where to go next.

**How to use it**
- **§3 Glossary** explains every term. If a later section uses a word you don't know, look it up there.
- **§4 Quizzes** is self-testing material. Cover the answers and try them yourself first.
- **§8 Research next** has search terms you can paste straight into a search engine.

Contents
0. [Run it](#0-run-it)
1. [The system at a glance](#1-the-system-at-a-glance)
2. [Decisions log](#2-decisions-log)
3. [Glossary](#3-glossary)
4. [Quizzes with model answers](#4-quizzes-with-model-answers)
5. [Numbers we measured](#5-numbers-we-measured)
6. [Gotchas we hit](#6-gotchas-we-hit)
7. [Known limitations and open items](#7-known-limitations-and-open-items)
8. [What to research next](#8-what-to-research-next)

---

## 0. Run it

Six processes make up the app. Start them **in this order**: each one depends on the ones above it.

| # | Process | Runs in | Port | Needs |
|---|---|---|---|---|
| 1 | Ollama: `bge-m3` (text vectors) + `gemma3:4b` (chat, vision) | native macOS (for the Metal GPU) | 11434 | n/a |
| 2 | Postgres + pgvector | Docker | 5433 | n/a |
| 3 | embedder (CLIP, Whisper, ffmpeg frames) | Docker | 8001 | n/a |
| 4 | data-service (gRPC, the only process that talks to Postgres) | `npm` | 50051 | Postgres |
| 5 | BFF (REST + SSE for the app) | `npm` | 3000 | data-service, Ollama, embedder |
| 6 | Flutter web app | `flutter` | 8080 | BFF |

### First time only
```bash
# Ollama + the two models
brew install ollama
brew services start ollama          # runs in the background and starts again at login
ollama pull bge-m3
ollama pull gemma3:4b

# Postgres + embedder images (the embedder build downloads torch: several minutes the first time)
docker compose up -d --build

# Node dependencies, Prisma client and database tables
cd services/data
npm install
npx prisma generate                 # writes the typed client from prisma/schema.prisma
npx prisma migrate deploy           # creates the tables + HNSW indexes (never `migrate dev`: see §6)
cd ../bff && npm install

# Flutter packages
cd ../../app && flutter pub get
```
`services/data/.env` holds `DATABASE_URL="postgresql://rag:rag@localhost:5433/rag"`. It matches `docker-compose.yml`.

### Every day: one terminal per service
From the repo root:
```bash
# Terminal 1: infrastructure (runs in the background, so this terminal is free again)
brew services start ollama          # skip if it's already running
docker compose up -d                # postgres + embedder

# Terminal 2: data-service (gRPC :50051). Wait for "data-service gRPC listening on :50051"
cd services/data && npm run start:dev

# Terminal 3: BFF (REST :3000). Wait for "BFF listening on http://localhost:3000"
cd services/bff && npm run start:dev

# Terminal 4: the web app, then open http://localhost:8080
cd app && flutter run -d web-server --web-port 8080
#   or: flutter run -d chrome        (opens Chrome for you; press r to hot reload, R to restart)
```
`npm run start:dev` is `nest start --watch`: it rebuilds and restarts when you save a `.ts` file. Without watch mode: `npm run build && npm start`.

### Is everything up?
```bash
ollama list                                       # bge-m3 and gemma3:4b listed
docker compose ps                                 # postgres "Up (healthy)", embedder "Up"
curl -s localhost:8001/health                     # embedder: {"model":"clip-ViT-B-32","dims":512,"whisper":"small"}
curl -s localhost:3000/documents | head -c 200    # BFF → data-service → Postgres, all reachable
```

### Stop everything
- Terminals 2–4: `Ctrl+C` (Flutter: `q`).
- `docker compose stop` stops the containers but keeps your data. `docker compose down` removes the containers (data stays in the `pgdata` volume). `docker compose down -v` **deletes the database and the cached model weights**.
- `brew services stop ollama`.
- Uploaded files live in `./storage` on disk. Database rows and files are kept separately, so delete documents through the app, not by hand.

### Tests and evals
```bash
cd services/bff && npm test                 # unit tests (chunker, prompt, scope)
node services/data/test/smoke.mjs           # data-service against the real DB (needs terminal 2)
cd app && flutter test && flutter analyze   # Flutter
node scripts/eval.mjs                       # retrieval quality: hit@k / MRR (needs everything running)
```

### When something doesn't start
- **BFF says `ECONNREFUSED 127.0.0.1:50051`:** the data-service isn't up yet. Start terminal 2 first.
- **data-service can't reach the database:** `docker compose ps`. Postgres is on **5433**, not 5432 (5432 is Homebrew's own Postgres).
- **Chat hangs at "Searching…" or errors on embed:** Ollama isn't running (`brew services start ollama`), or a model is missing (`ollama list`).
- **Image or video uploads fail:** the embedder isn't up yet. Its first start loads CLIP and Whisper, which takes ~30 s; check `docker compose logs embedder`.
- **An edit doesn't take effect:** watch mode keeps the old build after a compile error. Read that terminal, fix the error, or restart with `Ctrl+C` and `npm run start:dev` (§6).
- **Port already in use:** `lsof -i :3000` (or 50051, 8080) shows which process holds it. Stop that one first.

---

## 1. The system at a glance

```
Flutter web app ──REST + SSE──▶ BFF (NestJS :3000) ──gRPC──▶ data-service (NestJS :50051) ──▶ Postgres + pgvector (:5433)
                                  │   │   │                          (Prisma; the ONLY process touching the DB)
                                  │   │   └─HTTP─▶ Ollama (:11434, native): bge-m3 (embeddings), gemma3:4b (chat + vision)
                                  │   └─────HTTP─▶ embedder (:8001, Docker): CLIP, Whisper, ffmpeg
                                  └── storage/ (uploaded files, video frames), served at /files/*
```

**Ingestion (uploading a file)**
| Upload | Pipeline | Becomes |
|---|---|---|
| `.txt/.md/.pdf` | extract text → structure-aware chunks (500 chars / 75 overlap) → bge-m3 | text chunks |
| `.png/.jpg` | gemma3 caption → bge-m3, plus CLIP on the pixels | 1 image chunk with **two** vectors |
| `.mp3/.m4a/.wav/.ogg/.webm` | ffmpeg → 16 kHz mono → Whisper segments → windows (250 chars / 15 s) → bge-m3 | timed text chunks |
| `.mp4/.mov/.mkv` | audio track → the audio pipeline; a frame every 5 s → drop repeated shots (CLIP) → the image pipeline | timed text chunks + timed image chunks |

**Chat (asking a question)**
1. *(optional)* A voice note is transcribed with Whisper, and an attached image is captioned with gemma3.
2. **Query rewriting:** gemma3 turns the message plus recent history into a short standalone search query.
3. **Search in two vector spaces:** bge-m3 (text and captions), CLIP text→image, and CLIP image→image. Each has its own cutoff.
4. **RRF fusion** merges the three result lists by rank, and keeps the top 5.
5. **Same-moment linking:** if the #1 hit comes from a video, the other channel at that time is added too.
6. **Prompt:** system rules + numbered passages + up to 3 images + history + the question.
7. **Streaming:** gemma3 → NDJSON → SSE to the app. `[n]` markers in the answer become citations, which can show the picture, play audio from a time, or seek the video.

Key code: [chat.controller.ts](services/bff/src/chat.controller.ts) · [ingest.service.ts](services/bff/src/ingest.service.ts) · [prompt.ts](services/bff/src/prompt.ts) · [chunk.ts](services/bff/src/chunk.ts) · [rag.controller.ts](services/data/src/rag.controller.ts) · [embedder/main.py](services/embedder/main.py) · [rag.proto](proto/rag.proto)
Evals: [eval.mjs](scripts/eval.mjs) (text chunking) · [eval-images.mjs](scripts/eval-images.mjs) (images, cutoffs) · [eval-rewrite.mjs](scripts/eval-rewrite.mjs) (query rewriting)

---

## 2. Decisions log

Each row says what was chosen, what the alternative was, and why.

### Foundations (Phase 0)
| Decision | Instead of | Why |
|---|---|---|
| Flutter → **BFF** (REST) → **data-service** (gRPC, the only process that touches the DB) | One backend | Your design: one database layer reused by every modality, with a single owner of the schema. |
| **Prisma** ORM, with **raw SQL for vectors** | Plain `pg` | Your choice. Prisma has no vector type, so the column is `Unsupported("vector(…)")` and is read and written with `$queryRaw` / `$executeRaw`. |
| Postgres + pgvector **in Docker on port 5433** | Homebrew Postgres 18 | pgvector comes preinstalled in the image; 5433 avoids a clash with the local Postgres on 5432. |
| **Ollama runs natively** | Ollama in Docker | Docker on macOS has no access to the Mac's GPU (Metal), so models would run on the CPU only and be much slower. |
| **Ponytail** = a coding-agent skill (AGENTS.md) | An app library | It's a prompt that makes AI coding agents write minimal code. It isn't part of the chatbot. |
| **NestJS 12 with ESM** | CommonJS | NestJS 12 only ships ES modules. |
| No authentication | JWT auth | A local learning project. |

### Phase 1: text
| Decision | Instead of | Why |
|---|---|---|
| **Ollama `bge-m3`** for embeddings (1024-d) | A Python embedder | It's already installed, it's multilingual, it accepts 8192 tokens, and its 1024 dimensions match `vector(1024)`. |
| **`gemma3:4b`** for chat | A larger model | Small enough to run locally, and it can see images, so the same model handles Phase 2. |
| `temperature 0.2`, **`num_ctx 8192`** | Ollama's defaults | Low randomness for factual answers. Ollama's default context window is small, and overflow silently cuts the *start* of the prompt, which is where the system rules are. |
| **Structure-aware chunker, 500 chars / 75 overlap, cut before headings** | 1000/150, or fixed token windows | It won the eval (hit@1 15/15, cheapest prompt). Cutting before headings stopped headings from being stranded at the end of the previous chunk. |
| **A similarity cutoff (0.50)** | Always passing the top-k | Lets the bot say "I couldn't find that". The value was measured: on-topic ≥ 0.555, off-topic ≤ 0.445. |
| Retrieved passages go **in the last user turn**, numbered `[n]` | In the system prompt | Stored history stays small, every turn gets fresh passages, and the numbers map back to citations. |
| **SSE over POST**, written with `res.write` | Nest's `@Sse()` | `@Sse()` only supports GET, and chat needs a request body. |
| Every SSE payload is JSON-encoded | Raw text | A token containing `\n\n` would otherwise end the event early. |
| Upload returns **202 + `pending`**, and indexing runs in the background | Waiting until it's indexed | Embedding takes seconds. *Shortcut:* if the BFF crashes mid-way, the document stays pending forever. |
| **Batches of 32** chunks per embed and insert call | One call per chunk, or one for everything | Fewer round trips, and each message stays under gRPC's 4 MB limit. |
| Search **only `ready` documents** | Searching everything | Half-indexed or failed documents never show up in answers. |
| **Flutter web only** | macOS desktop | Your choice. Full Xcode wasn't installed, and the web works today. |
| `app.enableCors()` (any origin) | Allowing only the app's origin | *Shortcut* for local use. Any website you visit could read the BFF while it's running. |

### Phase 2: images
| Decision | Instead of | Why |
|---|---|---|
| **A then B:** captions first, then CLIP, then **both fused** | Only one approach | They fail on *different* queries (§5), so fusing them gets the best of each. |
| A caption prompt that **forbids guessing** (brands, sex, age…) | A free-form caption | The first prompt invented "GIBSON" text on a guitar with no brand. Captions get indexed as facts. |
| **CLIP ViT-B-32** (512-d), via sentence-transformers, in a Python container | jina-clip-v2, or Ollama | Ollama can't embed images. ViT-B-32 is small and fast on a CPU. |
| A **separate `clip_embedding vector(512)` column** with its own HNSW index | One shared column | It's a different vector space with a different size; the two can't be compared. |
| **RRF** (k = 60) to merge results | Sorting by similarity | Scores from different spaces aren't comparable; positions in each list are. |
| **One cutoff per space:** caption 0.58, CLIP text 0.26, CLIP image 0.80 | One shared cutoff | Each was measured with full-pipeline sweeps in `eval-images.mjs` (§5). |
| At most **3 images** in the prompt | Unlimited | Each image costs about 256 tokens, adds delay, and confuses a small model. |
| **No example sentences** in the system prompt | Examples | The 4B model copied "Yes, there is a photo of…" word for word into unrelated answers. |
| **Edit migrations by hand** (`--create-only`) | `prisma migrate dev` as-is | Prisma generates `DROP INDEX` for the HNSW indexes it can't describe. |

### Phase 3: audio
| Decision | Instead of | Why |
|---|---|---|
| **faster-whisper `small` (int8, CPU)** in the embedder container | Handy | Handy is a desktop dictation app: no file input, no API, no timestamps. (It can still dictate into the chat box.) |
| **Decode with ffmpeg → 16 kHz mono**, and hand Whisper the samples | faster-whisper's own decoder | The latest PyAV broke that decoder, and the older PyAV had no prebuilt package for the container. |
| **Pin every Python package version** | Unpinned | That breakage came from an unpinned update. |
| **Timestamped windows** cut only between segments, with a one-segment overlap | Fixed character windows | Sentences are never split, and every chunk keeps its time range. |
| Browser voice notes recorded as **16 kHz mono WAV** | webm/opus | It's what Whisper uses internally, and every browser records it the same way. |
| Whisper vocabulary prompt (`initial_prompt`): **tested, not wired in** | n/a | It fixed "Aerolane" → "Harrow Lane" and "matches" → "mocha", but needs a vocabulary source (open item §7). |

### Phase 4: video
| Decision | Instead of | Why |
|---|---|---|
| **ffmpeg `select`**: the first frame at least 5 s after the last one picked; at most 60 frames | `fps=1/5` | `fps` took frames from the middle of each window, so every label was 2.5 s early. Caught against the ground truth. |
| **Drop repeated shots** with CLIP: similarity ≥ 0.92 to the last *kept* frame | Captioning every frame | Each caption costs ~5 s. Different photos peaked at 0.897, so 0.92 means "same shot". |
| Transcript windows **250 chars / 15 s** (for audio too) | 500 / 30 s | Narration changes topic every ~6 s, and 30 s windows blurred about 4 topics together (2 of 5 test questions missed). 150 / 10 s scored higher still, but loses context. |
| **Same-moment linking**, from the **#1 hit only**, at most 3 extras | No linking | "What's on screen when they talk about X?" needs the frame shown *while* X is said. Lower-ranked hits dragged in junk. |
| **Query rewriting** (an LLM call + a regex that strips format words + user turns only + `<placeholder>` examples) | Previous question + this question | Handles follow-ups from any number of turns back, and questions full of meta words. 4/5 on `eval-rewrite.mjs`. |
| `.webm` uploads are treated as **audio** | Video | That's what browsers record. *Shortcut:* a `.webm` video loses its frames. |

### Extra: ask about chosen documents (scoping)
| Decision | Instead of | Why |
|---|---|---|
| **Filter in SQL** (`c.document_id = ANY($ids)`) on every search: text, captions, CLIP | Search everything, then drop other documents in the BFF | Other documents never compete for the top-k slots. Dropping afterwards can leave nothing if all k slots went to unchosen documents. |
| **`SET LOCAL hnsw.iterative_scan = strict_order`** on every search | Trust the index | Forced HNSW + a one-document filter returned **0 of 5** rows (`ef_search=10`), and iterative scan returned 5. Our status/kind filters had the same latent bug. |
| **Keep the similarity cutoffs inside the scope** | Accept any chunk from the chosen document | Scope says *where* to look, not that everything there is relevant. Meeting-only "wifi password" → best 0.463 → "couldn't find that" (correct). |
| Scope lives in the **app's state** and is sent with each message | Saved on the conversation | Smallest change. Reloading the page forgets it. |
| UUIDs **validated** in the BFF *and* the data-service | Let Postgres fail the cast | Validate at each trust boundary, with a clear 400 instead of a database error. |

---

## 3. Glossary

### 3.1 RAG fundamentals
- **RAG (Retrieval-Augmented Generation):** first *retrieve* relevant passages from your own data, then *generate* an answer with an LLM that reads them. The model only "knows" what you put in the prompt.
- **LLM (Large Language Model):** a model that predicts the next token. Here that's gemma3:4b.
- **Ingestion / indexing:** turning files into searchable chunks with vectors (extract → chunk → embed → store).
- **Retrieval:** finding the chunks most relevant to a question.
- **Generation:** the LLM writing the answer from the retrieved passages.
- **Grounding:** keeping the answer tied to the provided passages ("answer ONLY from the context").
- **Citation:** a `[n]` marker linking a claim to the passage it came from.
- **Knowledge base:** the collection of indexed documents.
- **Context:** the passages pasted into the prompt for one question.
- **Hallucination:** confident output that isn't supported by the input. We saw it in captions ("GIBSON", song titles) and answers.
- **Faithfulness:** whether the answer matches the passages it was given. The Christmas mistake was a faithfulness failure.
- **Retrieval failure vs generation failure:** the right passage wasn't found (follow-up, vinyl night) vs it was found but misread (Christmas, mocha after a misheard word). Diagnose which one before fixing.

### 3.2 Vectors and similarity
- **Embedding:** a fixed-length list of numbers representing meaning; a point in high-dimensional space. Similar meaning gives a similar direction.
- **Vector / dimension:** the list of numbers / its length (bge-m3: 1024, CLIP: 512).
- **Embedding model:** a model trained so that similar meanings land close together (bge-m3, CLIP). This is different from a chat model, which is trained to predict the next word.
- **Contrastive training:** pull matching pairs together and push non-matching pairs apart. It's how embedding models and CLIP learn.
- **Vector space:** all vectors from one model. **Vectors from different models can't be compared** (bge-m3 vs CLIP).
- **Dot product:** multiply matching positions and add them up.
- **L2 norm (length):** `√(dot(v, v))`. bge-m3 and CLIP vectors are **normalized**: their length is 1.
- **Cosine similarity:** `dot(a, b) / (|a| × |b|)`, the cosine of the angle between two vectors. For normalized vectors it's just the dot product.
- **Cosine distance:** `1 − cosine similarity`. It ranges from 0 (same direction) through 1 (perpendicular, unrelated) to 2 (opposite). It's pgvector's `<=>`.
- **L2 (Euclidean) distance:** straight-line distance, `<->` in pgvector. For normalized vectors it ranks results the same way as cosine.
- **Inner product:** `<#>` in pgvector (negative dot product).
- **Semantic search:** search by meaning, not keywords. "animals" found the zebra though no caption said "animal".
- **Keyword search:** matching exact words, e.g. `LIKE '%animal%'` or full-text search.
- **Similarity floor:** unrelated texts still score well above 0 (~0.4 with bge-m3), because of shared "outlier" dimensions and the overall geometry. Read scores relative to each other.
- **Outlier dimensions:** a few positions that are large for almost any input (0.26, −0.14…). They push every pair toward a positive similarity.
- **Negation blindness:** embeddings capture *topic*, not logic. "I love dogs" vs "I hate dogs" = 0.81; "a bird that cannot fly" matches every bird.
- **Dilution / averaging:** a vector is roughly the average meaning of its text. Mixed topics or filler words blur it, whether that's a chunk, a caption or a query.
- **Matryoshka embeddings:** models trained so that a prefix of the vector (e.g. the first 256 of 1024 numbers) still works; a size vs quality trade-off.

### 3.3 Tokenization
- **Token:** the unit a model actually reads. It can be a word, a piece of a word, or a symbol, each mapped to an integer **token ID**.
- **Tokenizer:** the algorithm and vocabulary that convert text to token IDs and back.
- **Vocabulary:** the fixed set of known tokens (bge-m3 has about 250k).
- **Subword tokenization:** common words stay whole and rare ones split into pieces (`unbelievable` → `un|beli|ev|able`). Pieces are picked by frequency, not grammar.
- **BPE (Byte-Pair Encoding) / SentencePiece:** algorithms that build subword vocabularies. bge-m3 uses SentencePiece (XLM-RoBERTa).
- **`▁` marker:** "a space came before this piece", which is how decoding puts the spaces back.
- **Special tokens:** `<s>` (ID 0) and `</s>` (ID 2) wrap every input. That's why 7 sentences cost 14 extra tokens.
- **OOV / `[UNK]`:** "out of vocabulary". A whole-word vocabulary maps unknown words to `[UNK]` and the information is lost. Subword vocabularies can spell anything (`Zor|bla|x|ify`).
- **Token limit / context window:** the most tokens a model can read at once (bge-m3: 8192, gemma3:4b: 128k, but we run it at `num_ctx` 8192).
- **Truncation:** text past the limit is silently dropped. Ollama drops it from the **start** of the prompt.
- **`prompt_eval_count` / `eval_count`:** Ollama's counts of prompt tokens and generated tokens.
- **Image tokens:** gemma3 turns one image into about 256 tokens (measured: 312 = image + instruction).
- **Different models have different tokenizers:** bge-m3's and gemma3's counts differ for the same text.

### 3.4 Chunking
- **Chunk:** a piece of a document that is embedded and retrieved as one unit.
- **Chunk size:** how much text goes in each chunk. Bigger means more context but a blurrier vector; smaller means focused but can lose context.
- **Overlap:** repeating the end of one chunk at the start of the next, so a sentence crossing the boundary isn't lost.
- **Structure-aware chunking:** cut at natural boundaries (heading > paragraph > sentence > word), and **before** a heading, never after.
- **Fixed token windows:** cut every N tokens regardless of structure. It lost our eval because it cuts mid-sentence.
- **Character vs token sizing:** 1000 characters is ~250 tokens of prose but ~500 of code or URLs. Token sizing is consistent for the model; character sizing is simpler.
- **Transcript windows:** grouping Whisper segments into chunks of up to N characters / T seconds, cut only *between* segments, overlapping by one segment.

### 3.5 Vector search and databases
- **pgvector:** the Postgres extension that adds the `vector(n)` type, distance operators and vector indexes.
- **`<=>` / `<->` / `<#>`:** cosine distance / L2 distance / negative inner product.
- **ANN (Approximate Nearest Neighbour):** finding *nearly* the closest vectors much faster than checking them all.
- **HNSW (Hierarchical Navigable Small World):** a layered graph index. Searches jump through sparse upper layers, then refine in the dense bottom layer.
- **Recall:** the fraction of true nearest neighbours an index actually returns. HNSW is *approximate*, so recall is just under 100%.
- **`hnsw.ef_search`:** how many candidates HNSW explores per query. Higher means better recall but slower (default 40).
- **`m`, `ef_construction`:** HNSW build settings: links per node, and how much effort to spend building.
- **Operator class (`vector_cosine_ops`):** which distance an index serves. A cosine index only helps `<=>` queries.
- **Index-friendly query shape:** `ORDER BY embedding <=> $q LIMIT k`. Without `ORDER BY … LIMIT`, the index can't help.
- **Sequential scan (seq scan):** reading every row. With 7 rows it was faster than the index.
- **Query planner / `EXPLAIN ANALYZE`:** Postgres picks the cheapest plan; `EXPLAIN ANALYZE` shows which one it chose and the real time taken.
- **Post-filtering:** a `WHERE` condition applied *after* the index scan can return fewer than k rows (pgvector 0.8 adds "iterative scans" to fix this).
- **Metadata filtering / scoping:** narrowing vector search with ordinary columns (document, type, date, user). In production this is how one tenant never sees another tenant's chunks.
- **Pre-filtering:** filter first, then rank only what's left (exact search over a subset). It's what a B-tree on `document_id` gives the planner when the filter is selective.
- **`hnsw.iterative_scan` (pgvector 0.8):** if filtering leaves fewer than k rows, keep scanning the graph. `strict_order` keeps exact distance order; `relaxed_order` is faster but may be slightly out of order.
- **`SET LOCAL`:** a setting that lasts only until the end of the current transaction, so it can't leak into other queries sharing the connection pool.
- **ORM (Object-Relational Mapper):** Prisma; typed database access from code.
- **`Unsupported("vector(1024)")`:** how Prisma describes a column type it doesn't understand. It can only be used through raw SQL.
- **Migration:** a versioned SQL change to the schema. **Drift:** the database differs from what the migration history expects.
- **`$queryRaw` / `$executeRaw`:** Prisma's raw SQL calls. `${}` values become *parameters*, which prevents SQL injection; **identifiers** (column names) must come from a whitelist (`Prisma.raw`).
- **Cascade delete:** deleting a document deletes its chunks automatically.

### 3.6 Retrieval quality and evaluation
- **top-k:** how many results to retrieve (5 here).
- **Threshold / cutoff:** the minimum similarity to accept a result. It's **specific to each model and each kind of content**, and must be **measured**.
- **Calibration:** measuring the score ranges of on-topic vs off-topic queries to choose a cutoff.
- **Precision vs recall:** returning only relevant things vs not missing relevant things. Cutoffs trade one for the other.
- **False positive / false negative:** junk let through / a correct result rejected.
- **Eval set:** fixed questions, each with a known correct answer location.
- **Ground truth:** the known correct answer (`meeting.json`, `tour.json`, the handbook phrases).
- **hit@k:** the share of questions whose correct item is in the top k. **hit@1** means it's ranked first.
- **MRR (Mean Reciprocal Rank):** the average of 1/rank (1st → 1.0, 2nd → 0.5, missing → 0).
- **Sweep:** trying a range of settings and measuring each (chunk sizes, cutoffs).
- **Statistical noise:** differences of 1–2 questions out of 15–31 aren't reliable conclusions.
- **Saturated metric:** a score that can't fail, e.g. hit@3 when there are only 3 chunks in total.
- **Query rewriting (query transformation):** an LLM turns the user's message into a standalone search query, resolving "it" and "and on weekends?" and dropping meta words.
- **Follow-up problem:** "What about on weekends?" embeds as almost nothing. It needs the conversation's context.
- **Multi-query retrieval:** searching with several versions of the query and merging the results (`mergeBest`).
- **Reranker (not built):** a second model that reads the query and each candidate *together* and re-scores them. More accurate than vector similarity alone.
- **Hybrid search (not built):** combining keyword search (e.g. BM25) and vector search, usually with RRF.

### 3.7 Generation and prompting
- **System prompt:** standing instructions (answer only from passages, cite `[n]`, say when it isn't found).
- **Context window budget:** rules + passages + images + history + question must fit in `num_ctx`.
- **Temperature:** randomness. Low (0–0.2) is for factual answers and rewriting.
- **`num_predict`:** the maximum number of output tokens (32 for the rewriter).
- **Few-shot prompting:** including examples. Small models **copy** them: good for format, but content leaks ("cycling mascot"). Placeholder examples (`<topic>`) avoid that.
- **Prompt copying:** a 4B model repeated an example sentence word for word in unrelated answers.
- **Distractor:** a relevant-looking but wrong sentence near the right one (the 24 Dec early close next to "closed 25 Dec").
- **Streaming:** sending tokens as they're generated.
- **NDJSON (newline-delimited JSON):** one JSON object per line. Ollama's streaming format.
- **Stateless vs stored history:** the BFF reloads the last 6 messages from the database on each request.
- **Small-model limits:** a 4B model follows most instructions, not all ("male" despite "don't guess sex"). Fix problems *upstream* (better retrieval, fewer distractors) when you can.

### 3.8 Multimodal: images
- **Multimodal:** handling more than one kind of data (text, image, audio, video).
- **Vision LLM / VLM:** an LLM that also reads images (gemma3). Images become tokens in the prompt.
- **Base64:** encoding binary data as text so it fits in JSON. That's how images are sent to Ollama.
- **Captioning:** a VLM describes an image, and the caption is embedded as text (Approach A).
- **CLIP (Contrastive Language-Image Pre-training):** two encoders (image and text) trained on image-caption pairs so they share one vector space (Approach B).
- **Text→image search:** a CLIP text vector against image vectors. **Image→image search:** an image vector against image vectors ("find similar photos").
- **Shared vs separate spaces:** CLIP text and images share one space; bge-m3 is a different one.
- **RRF (Reciprocal Rank Fusion):** each list gives an item `1/(k + rank)` and the points are added. Agreement between lists wins, and the scales don't matter. k = 60 is the standard damping constant.
- **Near-duplicate:** two images that look the same (high CLIP similarity, ~1.0 for the same picture).
- **Caption hallucination:** made-up details (brands, song titles) become indexed "facts" that persist for every future question.

### 3.9 Multimodal: audio
- **ASR (Automatic Speech Recognition) / STT (speech-to-text):** turning speech into text.
- **Whisper:** OpenAI's speech model. **faster-whisper** is a faster reimplementation (CTranslate2).
- **Segment:** a roughly sentence-long piece of transcript with start and end times.
- **VAD (Voice Activity Detection):** skips silence, so Whisper doesn't "hear" words in quiet gaps.
- **`initial_prompt` / vocabulary prompt:** text that primes Whisper toward the right spellings of names and jargon.
- **Sample rate:** samples per second. Whisper uses **16 kHz**.
- **Nyquist frequency:** the highest pitch a recording can capture is half its sample rate. At 16 kHz that's 8 kHz, which covers speech.
- **Mono / stereo:** 1 or 2 channels. Speech recognition only needs mono.
- **PCM / WAV:** raw audio samples / a simple container for them. **AAC / m4a, opus / webm:** compressed formats.
- **int8 quantization:** storing model weights as 8-bit integers. Smaller and faster, with slight accuracy loss.
- **Error propagation:** a transcription mistake ("matches" for "mocha") flows into the index and then into answers. Later stages can't undo it.
- **Diarization (not built):** working out *who* spoke when.

### 3.10 Multimodal: video
- **Keyframe sampling:** picking frames at intervals, because captioning all 30 per second is impossible.
- **ffmpeg / ffprobe:** the universal tool for converting audio and video, and its companion for reading metadata (duration).
- **`select` vs `fps` filter:** `select` picks frames by their *source* time (exact labels); `fps` resamples, and labelled frames 2.5 s early in our case.
- **Shot / scene change:** where the picture changes substantially. We detect repeats with CLIP similarity; scene-detection tools are the more advanced option.
- **Temporal alignment / same-moment linking:** joining the two channels by time ("what was on screen while X was said").
- **Byte-range request / HTTP 206 Partial Content:** fetching part of a file. Needed so players can seek without downloading everything.

### 3.11 Architecture and protocols
- **BFF (Backend for Frontend):** the server the app talks to. It shapes data for the UI and coordinates the other services.
- **Microservice:** a small service with one responsibility (the data-service owns Postgres).
- **REST:** JSON over HTTP resources (`GET /documents`). Works everywhere, including browsers and curl.
- **gRPC:** typed remote function calls over HTTP/2 with **protobuf** binary encoding.
- **Protobuf (`.proto`):** the schema for gRPC messages. **Field numbers** are the field's identity on the wire; names are never sent.
- **Schema evolution:** old readers skip unknown fields and new readers use defaults, so services can be deployed one at a time. Never reuse or renumber fields; mark retired numbers as `reserved`.
- **Stub:** the generated client object whose methods call the remote service.
- **Observable vs Promise:** Nest's gRPC client returns RxJS Observables; `firstValueFrom` turns one into a Promise.
- **HTTP/2:** the newer HTTP version gRPC requires. Browser JavaScript can't use its low-level features, so browsers need gRPC-Web.
- **SSE (Server-Sent Events):** a one-way server→client stream over HTTP, made of `event:`/`data:` lines ended by a blank line.
- **WebSocket:** a two-way persistent connection. **Webhook:** a *server-to-server* HTTP callback; browsers can't receive them.
- **Polling:** asking repeatedly ("ready yet?"). Fine when it's cheap and short-lived.
- **CORS (Cross-Origin Resource Sharing) / same-origin policy:** browsers block a page from reading responses from other origins unless the server allows it. It protects *users* from malicious sites using their browser.
- **Origin:** scheme + host + port (`http://localhost:8080` ≠ `http://localhost:3000`).
- **Multipart/form-data:** the HTTP body format for file uploads.
- **HTTP 202 Accepted / 400 / 404 / 415:** accepted for processing / bad request / not found / unsupported media type.
- **Path traversal:** using `../` to escape a folder. `express.static` blocks it (we got a 404).
- **Trust boundary:** where untrusted input enters, such as uploads and request bodies. Validate type, size and format there.
- **Job queue (not built):** durable background work (BullMQ, pg-boss) that survives crashes.

### 3.12 Tooling and engineering
- **Ollama:** runs LLMs and embedding models locally behind an HTTP API (`/api/embed`, `/api/chat`).
- **Docker Compose:** defines and runs several containers (Postgres, the embedder).
- **ESM vs CommonJS:** JavaScript's modern `import` modules vs the older `require`. NestJS 12 is ESM-only.
- **Decorator metadata (`emitDecoratorMetadata`):** how NestJS dependency injection learns constructor types. It needs `tsc`, and it breaks on circular imports under ESM.
- **Watch mode:** automatic rebuild and restart on file changes. It kept serving a stale build after a compile error.
- **Smoke test:** a quick end-to-end check that the basics work.
- **Unit test:** tests a pure function in isolation (the chunker, `rrf`, `groupSegments`, `distinctFrames`).
- **Pinning versions:** fixing exact dependency versions so an update can't break the build.
- **Headless browser:** Chrome without a window, used for screenshots. Flutter needed a release build and software WebGL (SwiftShader).
- **UTF-8 multibyte characters:** "é" is 2 bytes. Decoding network chunks separately turns a split character into `��`; a streaming decoder holds the partial bytes.
- **Mojibake:** garbled text from decoding with the wrong encoding (`Ã©`).
- **Blob URL:** a browser URL pointing at in-memory data (how browser recordings are returned).
- **Shortcut comment:** `// shortcut: <limit>, <when to upgrade>`, Ponytail's way of recording known compromises.

---

## 4. Quizzes with model answers

### Phase 0: foundations
**Q1. The smoke test returned distances 0, 0.29 and 1 for east, north-east and north, searching with "east". Why? What would west and south be?**
Cosine distance = 1 − cos(angle from the query). East is 0° → 0. North-east is 45° → 1 − 0.707 = 0.29. North is 90° → 1. West is 180° → **2**. South is 90° (the other way) → **1**, not 3. The range is 0–2, the angle *between* the vectors, and length is ignored.

**Q2. Why do vectors need raw SQL with Prisma, and which two migration lines were added by hand?**
Prisma has no vector type, so the column is `Unsupported(…)` and can't be read or written through the typed client. The two hand-added lines were `CREATE EXTENSION IF NOT EXISTS vector;` (without it the `vector` type doesn't exist) and `CREATE INDEX … USING hnsw (embedding vector_cosine_ops);` (Prisma can't express vector indexes).

**Q3. What does `<=>` compute? Why `ORDER BY … LIMIT`? What is HNSW?**
`<=>` is cosine distance. `ORDER BY distance LIMIT k` is the query shape a vector index can speed up: return the nearest first, and stop after k. HNSW is a layered graph that finds *approximately* the nearest vectors by greedy jumps, so it checks hundreds of vectors instead of millions. The operator must match the index's operator class (`vector_cosine_ops` ↔ `<=>`).

### 1.1: embeddings
**Q1. Every vector's length is 1.0. Why does that make cosine equal to the dot product? Why might a database care?**
`a·b = |a||b|cos θ`; with both lengths 1, `a·b = cos θ`. There's no square root or division, so it's cheaper, and pgvector can use the inner product (`<#>`) directly.

**Q2. "I love dogs" vs "I hate dogs" = 0.81, higher than vs "Puppies are great" (0.77). What's captured and what's missed? What goes wrong for "downsides of remote work"?**
The embedding captures **topic** (dogs, first person, the "I [feeling] dogs" structure). "love" and "hate" appear in similar contexts, so their difference barely moves the vector, and **stance** is lost. Retrieval for "downsides" will also bring back the *benefits* passages. Retrieval finds the topic; the LLM (or a reranker) has to handle stance.

**Q3. The lowest score was 0.38, never near 0. What does that mean for an "I don't know" cutoff?**
Unrelated pairs score about 0.4–0.55 and related ones 0.65+. The gap is narrow, and different for every model. A cutoff has to be **measured on your own data** for your model; it can't be guessed.

**Q4. 7 sentences (~28 words) cost 51 tokens. Two reasons?**
(1) **Subword splitting:** some words take several tokens (`dog|s`, `encanta|n`, `per|ros`). (2) **Special tokens:** `<s> … </s>` wrap every input, 2 × 7 = 14. In total: 51 = 14 special + 37 text tokens.

### 1.2: tokenization
**Q1. A URL is 1 "word" but 24 tokens; a line of code is 8 words but 20 tokens. Why are 1000-character chunks inconsistent, and what should be measured instead?**
1000 characters is ~250 tokens of prose but ~500+ of code or URLs, so the model sees very different amounts. Limits, context windows and prompt budgets are all in **tokens**, so size chunks in tokens (or at least know the ratio for your content).

**Q2. Embedding a whole 20-page PDF as one vector: two problems?**
(1) **Truncation:** everything past 8192 tokens is silently dropped. (2) **Averaging:** a vector is always 1024 numbers, so 20 pages become one blurry average that matches no specific question strongly, and you can't cite a passage. That's why we chunk.

**Q3. Why is a subword vocabulary better than whole words, for typos and new names?**
No unknown words. A whole-word vocabulary maps "dgos" and every new product name to the same `[UNK]`, and the information is gone. Subwords can spell anything from pieces (`d|gos`, `Zor|bla|x|ify`), keeping some signal (`-ify` says "verb").

### 1.3: BFF and gRPC
**Q1. Why REST for Flutter → BFF but gRPC for BFF → data-service?**
Browsers and simple tools speak HTTP+JSON. gRPC needs HTTP/2 features browser JavaScript can't use (it would need gRPC-Web and a proxy). Between services, gRPC gives a typed contract and **compact binary**: a protobuf float is 4 bytes vs ~13 bytes as JSON text, so a 1024-d vector is ~4 KB instead of ~13 KB, and faster to parse. Separating the data layer also lets every modality reuse it.

**Q2. You add `string language = 9;` and restart only the data-service. Does the BFF crash? Why do the numbers matter?**
No. Old readers **skip unknown fields**, and new readers fill in defaults. That's how protobuf supports independent deploys. Field **numbers** are the identity on the wire (names are never sent), so renaming is safe, but changing or reusing a number silently corrupts data. Use `reserved`.

### 1.4: ingestion
**Q1. Chunk 1 ended with `## Refunds and exchanges` while the refund text was in chunk 2. Why is that bad, and what's the fix?**
It's not about overlap. The chunker cut *after* the heading because `\n\n` follows every heading and looks like a good boundary. A heading is the strongest topic signal in a section, so chunk 1's vector gets pulled toward a topic it doesn't contain, and chunk 2 loses its label. Fix: **cut before headings**, and skip overlap there, since no sentence crosses a heading.

**Q2. Why 202 + `pending`? What happens if the BFF crashes mid-ingest?**
Indexing takes seconds, so the server accepts the upload immediately and works in the background. A crash leaves the document `pending` **forever**, because the in-process job is gone and nothing retries it. Real fixes: a durable job queue (BullMQ, pg-boss), or marking stale pending documents as failed on startup.

**Q3. Batches of 32: why not one call per chunk, or one call for all of them?**
One call per chunk: thousands of round trips, and no batched processing in the model. All at once: 2000 chunks × 1024 floats × 4 bytes ≈ 8 MB, over **gRPC's 4 MB limit**, and one error loses everything. 32 × ~5 KB ≈ 160 KB per message is safe.

### 1.5: retrieval
**Q1. The "Cloud Card + Pets" chunk only scored 0.51–0.57 for pet questions. Why?**
A chunk's vector is roughly the **average** meaning of its text. Half of it was about loyalty cards, which pulled the vector away from "pets". It's the 20-page-PDF problem at a smaller scale. One topic per chunk fixes it, and with 500-character chunks the pets score rose to 0.657.

**Q2. On-topic scores were 0.51–0.60, off-topic 0.32–0.40. Where to cut? What about 0.55 or 0.35?**
In the gap, around 0.45. A cutoff of 0.55 rejects real questions (pets 0.513, wifi 0.525) as false negatives. 0.35 lets "bike tire" (0.402) through, giving the LLM irrelevant context to bluff from.

**Q3. Why did Postgres scan all 7 rows instead of using HNSW? When does the index pay off, and what do you give up?**
With 7 rows, computing 7 distances is cheaper than walking a graph, and the planner chooses the cheaper plan. HNSW pays off at roughly tens of thousands of rows. The cost is **exactness** (approximate, recall < 100%, tuned with `ef_search`), plus memory and slower inserts.

### 1.6: generation
**Q1. "What about on weekends?" got "I couldn't find that", even though the LLM saw the history. Retrieval or generation? Fix?**
**Retrieval.** Only the follow-up text was embedded, and it contains nothing about opening hours, so the hours chunk ranked #5 at 0.441, below the cutoff. Fix: give retrieval the context, by combining it with the previous question (what we did first) or by **query rewriting** (what we did in Phase 4).

**Q2. The right chunk was in the prompt, but the model said stores "close early on Christmas Day". Which step failed? Two mitigations?**
**Generation:** a faithfulness error. "25 December" ≠ "Christmas" literally, and the next sentence about the 24th was a distractor. Mitigations: a stronger model, asking it to quote the supporting sentence first, **fewer and cleaner passages** (smaller chunks fixed it here), or a verification pass.

**Q3. France cost 262 prompt tokens, others ~1000. Why does limiting `TOP_K` and history matter?**
France retrieved zero chunks; the other ~750 tokens were the pasted chunks. Limits matter for (1) the **context window**: overflow silently drops the start, where the rules are; (2) **speed**: the whole prompt is read before the first token; and (3) **quality**: more passages mean more distractors.

### 1.6 follow-up fix
**Q1. Break the "previous question + this one" trick with 3 messages.**
Set a topic, change to another, then refer back to the first: "When do stores open on weekdays?" → "What's the wifi password?" → "And on weekends?". The previous question is about Wi-Fi, so the hours context is lost. (It passed once by luck, at 0.454. Phase 4's query rewriting handles it properly.)

**Q2. Why combine with the previous *question* rather than the previous *answer*? When is the answer better?**
The question carries the topic. Answers can be "I couldn't find that", long (blurry), or wrong. The answer is better when the follow-up refers to something **only the answer introduced**: "Who handles safety?" → "Priya Raman" → "What else is *she* responsible for?"

### 1.7: evaluation
**Q1. `tokens 512/64` scored hit@3 = 15/15 with only 3 chunks. Why is that meaningless?**
The top 3 of 3 chunks is the whole document, so the answer is always "found": a **saturated metric**. hit@k only means something when k is much smaller than the number of chunks. Look at hit@1 and MRR, and test on more documents.

**Q2. No overlap (256/0) beat overlap (256/32), 15 vs 13. Does overlap hurt?**
You can't conclude that. Two questions out of 15 is **noise**: where the boundaries happened to fall decided it. Overlap only helps when a fact straddles a boundary. You'd need many more questions and documents, and a consistent result, before believing it.

**Q3. "Lasagna" scored 0.445 in debug search but retrieved chunks at 0.556 and 0.502 in chat. Why, and why was the answer still right?**
The chat's second query was "previous question + lasagna", and the previous question was about store hours, so the **old topic leaked in** and matched the hours chunks. The answer was still right because the **LLM is a second safety net**: it found nothing about lasagna and followed the "I couldn't find that" rule.

### 1.8: Flutter
**Q1. curl worked without CORS, but the browser didn't. Why does the browser enforce it, and who does it protect?**
It protects **the user**. Without the same-origin policy, any website you visit could use *your* browser (your cookies, your localhost, your company network) to read data from other sites. CORS is the server opting in to being read by certain origins. curl runs no stranger's code, so there's nothing to protect. (Our "allow any origin" setting means any site could read the BFF while it runs.)

**Q2. "é" (2 bytes, `C3 A9`) is split across two network chunks. What happens if each chunk is decoded separately?**
`C3` alone is incomplete → `�`, and `A9` alone is invalid → another `�`, so the user sees `caf��`. A streaming decoder holds the partial byte until the rest arrives. (`Ã©` is a different bug: mojibake from decoding with the wrong encoding.)

**Q3. The Documents tab polls every second. What's the push alternative, and why is polling fine here?**
Push: **SSE** (the same mechanism as chat) or a WebSocket. Webhooks don't work, because they're server-to-server and browsers can't receive them. Polling is fine because it only runs while something is pending, indexing takes seconds, each poll is tiny, and it needs no long-lived connection.

### 2A: image captions
**Q1. Why is a hallucinated *caption* worse than a hallucinated *answer*?**
A caption is **stored in the index**, so it contaminates every future question until re-indexed, and it comes back with a citation that makes it look authoritative. A wrong answer is wrong once.

**Q2. "Photos of animals?" found the zebra and penguin, though no caption said "animal". Which component did that?**
The **embedding model (bge-m3)**. It learned that zebras and penguins are animals, so those captions sit near "animals" in meaning-space. pgvector only measured distances, and the vision model only wrote "zebra"/"penguin". Keyword search would have found nothing.

**Q3. The attached-sunflower question used 1553 tokens vs ~600 for text. Why? Why cap at 3 images?**
Each image is about 256 tokens (measured: 312 = image + instruction). Four images (yours + 3 retrieved) ≈ 1024, plus rules, captions and question ≈ 530. The cap protects the context window, keeps the first token fast, and stops a small model losing track of which image is which.

### 2B: CLIP and fusion
**Q1. CLIP gave the eagle 0.278; text hits were 0.52–0.54. Why not sort everything by similarity? What does RRF use?**
Scores only mean something **within their own space**. CLIP's scores cluster low (~0.29 is a great match), so a mixed sort would always bury CLIP's results. RRF uses **ranks**: each list gives `1/(60 + rank)`. An item found by two lists gets ~2× the points of one list's #1, because agreement is strong evidence.

**Q2. The target's caption contains "target", yet captions ranked it 8th for "a bullseye". Why? Fix?**
**Dilution.** About 50 words of the caption were colours and "black background", so its vector says "colourful object on black", like every ball photo. "target" and "arrow" were 2 words, and "bullseye" never appeared. Fix: make the caption **lead with the subject and its common names or uses**, and mention colours only when distinctive.

**Q3. Both failed "a bird that cannot fly". Which earlier result does this repeat? What *can* handle it?**
Negation blindness, as in "I love dogs" vs "I hate dogs" (1.1). Embeddings match the topic ("bird"). The **LLM** handles the logic at generation time: retrieval returned four birds, and gemma3 picked the penguin as "flightless". Retrieve broadly, and let the LLM filter.

### Phase 3: audio
**Q1. Whisper heard "peppermint matches retired", and the bot said the mocha *is* on the menu. Where was the real error? Why couldn't later stages fix it?**
At **transcription (ingestion)**. Retrieval did its job and found the right window, but the text inside was wrong, and the LLM can't recover a word it never received. This is **error propagation**: fix it at the source (a vocabulary `initial_prompt`, a bigger Whisper model), or flag low-confidence segments (Whisper reports a log-probability per segment).

**Q2. The party citation said @ 0:47, but the line was at 1:00. Why? Two fixes and their costs?**
A citation uses its **window's start**, and the window spanned 0:47–1:14. Fixes: (1) **smaller windows** (we went to 15 s and it now says @ 1:00); the cost is less context per chunk. (2) **Keep segment timestamps inside the chunk** and cite the best-matching segment; the cost is more storage and an extra matching step.

**Q3. Why record voice notes at 16 kHz mono, not CD-quality 44.1 kHz?**
Whisper resamples everything to **16 kHz mono** anyway, so extra samples are just wasted upload. By **Nyquist**, 16 kHz captures sound up to 8 kHz, which covers speech (telephones only carry ~300–3400 Hz). 44.1 kHz exists for music, up to the limit of human hearing (~20 kHz). Stereo adds nothing for recognition.

### Phase 4: video (new quiz, with answers)
**Q1. With `fps=1/5`, the frame labelled 20 s showed the piano, but the penguin was on screen until 20.7 s. What happened, and how was it caught?**
The `fps` filter took each frame from the **middle** of its 5 s window (≈ 22.5 s) and labelled it with the window start, so every label was 2.5 s early. It was caught by checking the output against a **ground-truth file** (`tour.json`). `select` picks frames by true source time.

**Q2. Why drop repeated frames, and why compare with the last *kept* frame rather than the previous one?**
Each frame costs a ~5 s caption call and adds a near-identical chunk (wasted tokens, duplicate results). Comparing with the last *kept* frame stops a **slow camera pan** from keeping every frame (each step is similar to the one before, but far from the last kept frame).

**Q3. Why couldn't plain vector search answer "What picture is on screen when the video talks about the mascot?"**
Two reasons. (1) **Query dilution:** the query was mostly meta words ("picture", "screen", "video", "talks about"), so it scored 0.484, under the cutoff. That's fixed by query rewriting → "mascot". (2) **The answer lives in a different channel at the same time:** the mascot is *said* in the audio, and the penguin is *shown* in a frame. Vector similarity can't join them by time, so **same-moment linking** fetches the frame shown while it was said.

**Q4. The rewriter turned "mascot" into "cycling mascot" after we added bike-shop examples. Why, and what fixed it?**
A 4B model **blends few-shot example content** into its output. Fixes: **placeholder examples** (`<topic>`, `<place>`) that teach the pattern with no content to copy, a **regex** that strips format words (deterministic beats asking nicely), and passing **only user turns** (answers leaked "raincloud2024").

### Extra: document scoping
**Q1. Why filter in SQL instead of searching everything and dropping other documents in the BFF?**
Search returns only the top k (5). If the 5 nearest chunks all come from unchosen documents, filtering afterwards leaves **zero**, even though the chosen document had relevant chunks at rank 6–20. Filtering in SQL makes the database rank *only* the chosen documents, so all k slots go to them.

**Q2. With HNSW forced and `ef_search=10`, the meeting-only search returned 0 rows. Why, and why does `iterative_scan` fix it?**
HNSW first collects its ~`ef_search` nearest candidates from *all* chunks, then applies `WHERE`. The query (a zebra photo) is near images, not meeting transcripts, so none of the 10 candidates survived. That's **post-filtering**. `iterative_scan` keeps walking the graph until LIMIT rows pass the filter. (Today Postgres uses a sequential scan, since there are only 80 rows, so this is insurance for when the data grows.)

**Q3. Scoped to `tour.mp4` + `penguin.jpg`, "Which animals are shown?" cited only the zebra. Is scoping broken?**
No: scoping decides *where* to look, and the **cutoffs** still decide what's relevant. The penguin caption didn't reach 0.58 for that wording. If you scope to a document, you're saying "it's in here", so a looser cutoff inside the scope is reasonable (open item). Questions like "summarize this document" are a different problem: similarity search returns *pieces*, not the whole document. That needs a **whole-document mode** (send every chunk if it fits in `num_ctx`, or **map-reduce** summarization).

---

## 5. Numbers we measured

| What | Value | Source |
|---|---|---|
| bge-m3 dimensions / token limit | 1024 / 8192 | Phase 1.1, 1.2 |
| gemma3 tokens per image | ~256 (312 with instruction) | Phase 2A |
| Text cutoff (bge-m3, 500-char chunks) | **0.50**: on-topic ≥ 0.555, off-topic ≤ 0.445 | 1.7 recalibration |
| Caption cutoff (bge-m3) | **0.58**: wrong images avg 0.565 on image questions | `eval-images.mjs` sweep |
| CLIP text→image cutoff | **0.26**: correct 0.194–0.40 (avg 0.29), off-topic ≤ 0.244 | 2D sweep |
| CLIP image→image cutoff | **0.80**: unrelated pairs avg 0.62, nearest neighbour avg 0.78 | `eval-images.mjs` |
| "Same shot" frame dedupe | **0.92**: different photos peaked at 0.897 | `eval-images.mjs` |
| Chunking eval (handbook, 15 Qs) | 500/75 chars: hit@1 15/15, MRR 1.0, ~250 prompt tokens for the top 3 | `eval.mjs` |
| Image eval (43 images, 31 Qs) | captions 26/31 · CLIP 27/31 · fused 28/31 (hit@1) | `eval-images.mjs` |
| Transcript windows (tour video) | 500/30 s: 2 of 5 missed · 250/15 s: all pass · 150/10 s: highest scores | Phase 4 |
| Query rewriter | 4/5 (hard case: a topic two turns back) | `eval-rewrite.mjs` |
| Whisper speed (CPU, `small`, int8) | 74 s of audio in ~9 s | Phase 3 |
| Indexing times | handbook ~2 s · 43 images ~222 s · 36 s video ~28 s | logs |

---

## 6. Gotchas we hit

1. **NestJS 12 is ESM-only:** use `"type": "module"`, `module: nodenext`, and `.js` in import paths.
2. **ESM + decorators + circular imports** break dependency injection, so `PrismaService` got its own file.
3. **TypeScript 6 doesn't load `@types/*` automatically:** add `"types": ["node"]`.
4. **`findLast` needs `target: ES2023`.**
5. **`nest start --watch` keeps serving a stale build** after a compile error and never reloads `tsconfig.json`. If a change "does nothing", check the log.
6. **`prisma migrate dev` can hang** on an interactive "reset?" prompt, and **adds `DROP INDEX` for HNSW indexes**. Use `--create-only`, edit the SQL, then `migrate deploy`.
7. **Prisma identifiers** can't be `${}` parameters; use `Prisma.raw` with a whitelist.
8. **`node --test <folder>`** doesn't work on Node 22.11; use a glob (`test/*.test.mjs`).
9. **A smoke test that assumed an empty database** broke once real data existed.
10. **Flutter `setState` callbacks must be synchronous.** Do the `await` first.
11. **`flutter run` in the background doesn't hot-reload**, and new plugins need a full restart.
12. **Headless screenshots of Flutter web** need a release build plus software WebGL (`--use-angle=swiftshader`).
13. **The latest PyAV broke faster-whisper's decoder.** Decode with ffmpeg and pin versions.
14. **The ffmpeg `fps` filter mislabels frame times.** Use `select`.
15. **Small models copy prompt examples**, both sentences and content. Use no examples, or `<placeholder>` examples.
16. **Whisper mangles names** (Harrow Lane → "Aerolane").
17. **"Ignore irrelevant passages" doesn't work once the pixels are in the prompt.** Fix it upstream with a cutoff.

---

## 7. Known limitations and open items

- **Whisper vocabulary prompt isn't wired in.** Names are still misheard. Idea: build the vocabulary automatically from names in your indexed documents.
- **Caption hallucinations remain:** "male" penguin, made-up song titles on the record.
- **The 4B model sometimes cites the wrong `[n]`,** or the standalone image instead of the video frame.
- **The query rewriter loses a topic from two turns back** when an unrelated question sits in between (4/5).
- **Ingestion runs in-process:** a crash leaves documents `pending` forever.
- **CORS allows any origin**, and there's no authentication.
- **PDF page numbers are dropped**, so citations can't say "page 3".
- **Eval sets are small** (15 + 31 + 5 questions), so treat small differences as noise.
- **A `.webm` video is treated as audio**, and browser blob URLs are never revoked.
- **The UI has no conversation list.** History is stored but only the current chat is shown.
- **Citation timestamps** are the window or frame start, accurate to within ~15 s or 5 s.
- **Document scope** uses the normal cutoffs, so weaker but on-topic chunks inside the chosen documents can still be dropped. "Summarize this document" isn't supported (it would need a whole-document mode). The scope is forgotten on page reload.

---

## 8. What to research next

Search terms in **bold**.

**Retrieval quality**
- **Rerankers / cross-encoders** (e.g. *bge-reranker-v2-m3*). A second-stage model that reads the query and passage together. Usually the single biggest accuracy gain.
- **Hybrid search: BM25 + vectors**, using Postgres **full-text search (`tsvector`)** fused with RRF. Exact names, codes and IDs match better.
- **Query transformation:** *HyDE*, *multi-query retrieval*, *step-back prompting*, *query decomposition*.
- **Contextual retrieval / contextual chunk headers:** prepend the document and section title to each chunk before embedding.
- **Small-to-big / parent-document retrieval:** search small chunks, return the larger section around them.
- **Semantic chunking** and **late chunking**.
- **ColBERT / late interaction**, a token-level matching alternative to single vectors.

**Vector databases**
- **HNSW tuning** (`m`, `ef_construction`, `ef_search`) vs **IVFFlat**.
- **pgvector iterative index scans** and filtered vector search.
- **Vector quantization:** `halfvec`, binary quantization, **Matryoshka** truncation (smaller and faster indexes).

**Evaluation**
- **RAGAS**, **faithfulness / answer relevance / context precision** metrics.
- **LLM-as-a-judge** for grading answers automatically.
- **Golden datasets** and regression testing for prompts.

**Multimodal**
- Newer image-text embedders: **SigLIP 2**, **jina-clip-v2**, multimodal embedding APIs.
- **ColPali**: retrieving PDF pages as *images* (tables, charts, scans).
- **Whisper large-v3 / turbo**, **NVIDIA Parakeet**, **word-level timestamps**, **speaker diarization (pyannote)**.
- **Scene detection (PySceneDetect)** and **video-language models**.
- **OCR** for text inside images and scanned PDFs.

**Generation and safety**
- **Prompt injection in RAG**: documents that contain instructions.
- **Citation verification / attribution**, and **guardrails**.
- **Agentic RAG / tool calling**: letting the model decide when and what to search.
- **GraphRAG**: knowledge graphs plus retrieval.

**Engineering**
- **Durable job queues** (*BullMQ*, *pg-boss*) for ingestion.
- **Observability for LLM apps** (*Langfuse*, *OpenTelemetry*): tracing prompts, latency and tokens.
- **Auth + per-user data isolation** (row-level security in Postgres).
