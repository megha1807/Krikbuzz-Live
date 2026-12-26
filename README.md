# Krikbuzz Live 🏏

**Live Deployment:** https://krikbuzzserver-production-6b5fc9f7.up.railway.app  
**Health Check:** https://krikbuzzserver-production-6b5fc9f7.up.railway.app/api/health

A real-time, mobile-first cricket match centre with AI commentary, grounded Q&A, over-by-over predictions, live leaderboard, moderated fan chat, and race-free WebSocket replay.

## Screenshots

| Desktop (`1280×800`) | Mobile (`360×780`) |
| --- | --- |
| ![Krikbuzz Live desktop scoreboard and two-column match centre](docs/screenshots/desktop.png) | ![Krikbuzz Live mobile view with full header and chat tab](docs/screenshots/mobile.png) |

## Features Implemented

- **M1 · Auth & Roles**: Signup / login with bcrypt password hashing, JWT Bearer tokens, and server-enforced `fan` / `admin` roles (`POST /api/matches/:id/simulate` is admin-only; public signup always assigns `fan`).
- **M2 · Live Feed & Scorecard**: Every delivery is stored with a strictly increasing `seq` per match and a `game_no` so the looping `demo` match never collides. Scoreboard runs, wickets, overs (legal balls only), run rate, batters, bowlers, and chase equations are derived deterministically from persisted ball rows via shared logic (`@krikbuzz/shared`).
- **M3 · Realtime & Replay**: WebSocket hub at `/ws?matchId=<id>&since=<seq>` fans out every ball immediately. Reconnecting clients use a **subscribe → buffer → replay → flush & dedupe** flow so zero balls are dropped or duplicated.
- **M4 · Predictions & Leaderboard**: Fans predict the next over's runs bucket (`0-5`, `6-10`, `11+`). Locked server-side once the over starts, unique per fan per over, scored after the over (**+10 exact**, **+3 adjacent**), and pushed live to the leaderboard.
- **M5 · Fan Chat**: Realtime chat per match with a sliding-window rate limit (**5 messages / 10 seconds → HTTP 429**) and AI/rule-based abuse moderation (**HTTP 422**).
- **M6 · Grounded AI**:
  - **Instant + batched one-line ball commentary**: emits grounded template commentary immediately on every delivery (zero `"Generating…"` placeholders), then replaces it with Gemini output in batches of 5 balls when viewers are connected, with separate `commentary` vs `interactive` 429 backoff lanes.
  - **Ask the match** uses the flow **`question → safety guard → intent (Gemini classifier + regex fallback) → deterministic query → numeric check → answer`**. Supports English and Hinglish phrasing, per-player stats (`player_stats`, honest `"hasn't batted or bowled yet"`), `"No wickets have fallen to a bowler yet"` when all bowlers have 0 wickets, ambiguous surname prompts, and hard refusal for predictions/opinions/out-of-scope questions.
- **M7 · Product Quality**: Broadcast-style mobile-first UI with zero-dependency routing (`/` home, `/match/:id` live match centre, `/leaderboard/:id` leaderboard), deep green stadium header with both scores + gold chase progress bar, two-column desktop layout, mobile bottom tab bar + compact scroll header, `FOUR`/`SIX`/`WICKET` banner (`prefers-reduced-motion` respected), loading/empty/error states, live connection indicator, offline scorecard caching in `localStorage`, and keyboard/ARIA accessibility.
- **G1 · Redis Pub/Sub (demonstrated locally, not deployed)**: Optional `RedisPubSubAdapter` (`server/src/redisPubSub.ts`, behind `REDIS_URL`) verified across 2 local instances with `redis:7-alpine` (`ball` and `chat` crossing `:4000 → Redis → :4001`; see [`docs/redis-demo.md`](docs/redis-demo.md)). Left `REDIS_URL` unset on Railway (single instance). Known limits: the chat rate limiter is still per-instance, and both local demo instances shared one SQLite file (separate servers would use Postgres).
- **G2 · AI Innings Summary**: 3 grounded highlights automatically generated and broadcast when an innings concludes (uses grounded template with 0 Gemini calls when no viewers are connected).
- **Bonus · PWA (Offline Scorecard)**: Web manifest, WebP assets (`header.webp`, `empty.webp`, `pattern.webp`), and service worker (`krikbuzz-live-v5`, network-first for HTML navigations so deploys load immediately) caching the app shell and latest scorecard reads (`/ws` bypassed).
- **Bonus · Voice "Ask the match"**: Browser Web Speech API (`en-IN`) mic button with graceful fallback to the text box.

**Not implemented / not merged:** Wicket push notifications. (`feat/idle-ai-commentary` is also kept unmerged to protect free-tier Gemini quota for moderation and Ask.)

**Credits:** Built with AI coding tools; the stadium header, background pattern, and empty-state fan illustrations (`web/public/*.webp`) were generated with Gemini.

## Architecture

```mermaid
flowchart LR
  Sim["Ball Simulator (3s loop)"] --> DB[("SQLite (node:sqlite, WAL)")]
  Sim --> Hub["WebSocket Hub (/ws)"]
  Sim -.->|"Async (non-blocking)"| AI["AI Service (Gemini + Guarded Templates)"]
  AI -.->|"commentary / innings_summary"| Hub
  API["Express REST API (/api/*)"] --> DB
  API --> Hub
  Hub <-->|"JSON frames + replay"| Web["React + Vite Mobile-First Client"]
```

## Repo Structure

```text
├── shared/   # Canonical TS types, pure scorecard & prediction scoring + unit tests
├── server/   # Express API, SQLite DB, auth, WS hub, simulator, AI service, contract tests, 50-client load test
└── web/      # React + Vite + Tailwind mobile-first match centre
```

## Required Contract

| Endpoint | Description |
| --- | --- |
| `GET /api/health` | `{ "status": "ok" }` |
| `POST /api/auth/signup` | `{ email, password, name }` → `{ token, user }` |
| `POST /api/auth/login` | `{ email, password }` → `{ token, user }` |
| `GET /api/matches` | List matches including always-live `demo` |
| `GET /api/matches/:id/balls?since=<seq>` | Returns `{ balls: [...] }` strictly after `seq` |
| `WS /ws?matchId=<id>&since=<seq>` | Streams `{ type: "ball", seq, ball, scorecard }` with replay |
| `POST /api/matches/:id/predictions` | `{ innings, over, bucket }` (`0-5`, `6-10`, `11+`) |
| `GET /api/matches/:id/leaderboard` | Live sorted prediction leaderboard |
| `POST /api/matches/:id/chat` | `{ text }` (429 on >5/10s, 422 on abuse) |
| `POST /api/matches/:id/ask` | `{ question }` → `{ answer, grounded, intent, facts }` |
| `POST /api/matches/:id/simulate` | Admin-only manual delivery trigger |

## Benchmarks

### Live Production (GitHub Actions → Railway Singapore, 50 Concurrent Clients)

Measured via the manual [`Live 50-Client WS Load Test`](.github/workflows/loadtest.yml) workflow (`READ_ONLY=true`, `FORCE_IPV4=true`, `batchSize=10`) against `wss://krikbuzzserver-production-6b5fc9f7.up.railway.app/ws?matchId=demo`:

| Metric | Live Result | Target |
| --- | --- | --- |
| Connected | **50 / 50** in `4808 ms` (min `321 ms`, p50 `794 ms`, max `854 ms`) | 50 / 50 |
| `ball seq=1453` | **50 / 50** delivered, spread **26.3 ms** | < 1,000 ms |
| `ball seq=1454` | **50 / 50** delivered, spread **33.2 ms** | < 1,000 ms |
| `ball seq=1455` | **50 / 50** delivered, spread **33.5 ms** | < 1,000 ms |
| Overall | **PASS** — all 50 clients got all 3 consecutive live balls (max spread **33.5 ms**) | < 1,000 ms |

> **Note:** `spread` measures the time gap between the **first** and **last** client receiving the same ball — it is **not** end-to-end delivery latency from server write to client receive.

### Live Chat, Moderation & Ask Verification (GitHub Actions → Railway)

Measured via the manual [`Live Chat & Ask Check`](.github/workflows/live-checks.yml) workflow and direct production checks:

- `POST /api/auth/signup` → `201` (`role=fan`)
- `POST /api/matches/demo/chat` (6 simultaneous harmless messages) → **`[201, 201, 201, 201, 201, 429]`**
- `POST /api/matches/demo/chat` (Hinglish abuse) → **`422`**
- Live predictions (`0-5`, `6-10`, `11+`) settled after OV 2 (`actualRuns=5`, `actualBucket=0-5`) → **`10 pts` / `3 pts` / `0 pts`** on live leaderboard
- Live Ask checks (9 English + Hinglish questions) → **9/9 grounded answers or clean refusals** (including `who's scoring the most?`, `sabse zyada run kisne banaye?`, `Kohli ka strike rate kya hai?`, `Bumrah ne kitne wicket liye?`, `what will Kohli score?` refused, `who will win?` refused)
- Automated test suite: **`21/21` passed** (`shared`: 8/8, `server`: 13/13, including multi-instance `PubSubAdapter` fan-out and idle template summary tests)

### Local Loopback Benchmark (50 Concurrent WebSocket Clients)

Measured locally on `127.0.0.1` via `node server/dist/loadtest.js` triggering `POST /api/matches/demo/simulate`:

| Metric | Local Result | Target |
| --- | --- | --- |
| Delivered | **50 / 50** | 50 / 50 |
| p50 latency | **34.0 ms** | < 1,000 ms |
| p95 latency | **38.1 ms** | < 1,000 ms |
| max latency | **38.4 ms** | < 1,000 ms |

## Local Development

```bash
cp .env.example .env
# Fill in JWT_SECRET (min 16 chars), ADMIN_EMAIL, ADMIN_PASSWORD, and GEMINI_API_KEY
npm install
npm run build
npm test
```

Run server and web client in separate terminals:

```bash
npm run dev:server   # http://localhost:4000 (ws://localhost:4000/ws)
npm run dev:web      # http://localhost:5173
```

### Required Environment Variables
- `JWT_SECRET` (required, minimum 16 chars — server refuses to start without it)
- `ADMIN_EMAIL` & `ADMIN_PASSWORD` (required to seed the admin account on first start; no defaults)
- `GEMINI_API_KEY` (required for live LLM commentary, Q&A intent classification & phrasing, and moderation; template/rule fallbacks exist so the live feed never blocks if a quota limit is hit)
- `GEMINI_MODEL` (optional; defaults to `gemini-3.5-flash-lite`)
- `DATABASE_PATH` (SQLite via built-in `node:sqlite`, **requires Node >= 22.13.0**). On hosts with ephemeral disks, mount a persistent volume for `DATABASE_PATH` or swap `server/src/db.ts` to Postgres.

## Design Notes

### How reconnecting fans never miss a ball
1. On `/ws?matchId=demo&since=N`, the server **registers the socket in the match room first** with `replaying = true` so any live ball arriving during replay goes into the client's buffer.
2. It reads all rows with `seq > N` from SQLite in ascending order and sends them.
3. It flushes the buffered live frames, skipping any `seq <= lastSentSeq`, and sends `replay_complete`.

### How we stop the AI from inventing stats
`POST /api/matches/:id/ask` follows a strict pipeline:
**`question → safety guard → intent → deterministic query → numeric check → answer`**.
1. Hard `out_of_scope` regex refuses predictions (`who will win?`, `what will Kohli score?`), opinions, weather, odds, and tickets before any LLM call.
2. Gemini classifies English or Hinglish questions into a fixed JSON intent allow-list plus optional `player` name (with an extended regex fallback when Gemini is unavailable). **The LLM never calculates numbers.**
3. Deterministic code queries the scorecard and stored balls (`top_scorer`, `top_bowler`, `player_stats`, `boundaries`, `chase_equation`, `last_ball`, `score_summary`), handling players who haven't batted/bowled yet, 0-wicket bowling attacks, and ambiguous surnames honestly.
4. Every numeric token in any optional Gemini-phrased answer is checked against the query's `facts` JSON — falling back to the exact deterministic sentence if any number doesn't match.

### What breaks first at 100,000 fans
1. **Single-process WebSocket fan-out & memory**: 100k concurrent TLS WebSockets exceed a single Node process's CPU/FD budget and event loop serialization time. Fix: run N stateless WS gateway nodes behind a load balancer connected via **Redis pub/sub** (plugs into `PubSubAdapter` in `server/src/wsHub.ts`) and pre-serialize each broadcast once per node.
2. **SQLite write lock & replay reads**: A thundering herd of reconnects after a mobile tower blip hits the DB with `balls?since=` queries. Fix: move to **Postgres** with a read replica plus an in-memory/Redis ring buffer holding the last ~200 balls per match.
3. **LLM rate limits**: Unconditional per-ball calls would hit 28,800/day on a 3s simulator. We already batch commentary (1 Gemini call per 5 balls), gate on active viewers, and isolate `commentary` vs `interactive` 429 backoff lanes; at 100k fans, a single shared commentary call per batch serves all 100k fans rather than scaling with viewer count.
4. **In-memory rate limiter**: `SlidingWindowRateLimiter` is per-process. Fix: move chat rate limiting to Redis (`INCR` + `EXPIRE` or Lua sliding window).
