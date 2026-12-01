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