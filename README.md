# Krikbuzz Live 🏏

**Live Deployment:** https://krikbuzzserver-production-6b5fc9f7.up.railway.app  
**Health Check:** https://krikbuzzserver-production-6b5fc9f7.up.railway.app/api/health

A real-time, mobile-first cricket match centre with AI commentary, grounded Q&A, over-by-over predictions, live leaderboard, moderated fan chat, and race-free WebSocket replay.

## Features Implemented

- **M1 · Auth & Roles**: Signup / login with bcrypt password hashing, JWT Bearer tokens, and server-enforced `fan` / `admin` roles (`POST /api/matches/:id/simulate` is admin-only; public signup always assigns `fan`).
- **M2 · Live Feed & Scorecard**: Every delivery is stored with a strictly increasing `seq` per match and a `game_no` so the looping `demo` match never collides. Scoreboard runs, wickets, overs (legal balls only), run rate, batters, bowlers, and chase equations are derived deterministically from persisted ball rows via shared logic (`@krikbuzz/shared`).
- **M3 · Realtime & Replay**: WebSocket hub at `/ws?matchId=<id>&since=<seq>` fans out every ball immediately. Reconnecting clients use a **subscribe → buffer → replay → flush & dedupe** flow so zero balls are dropped or duplicated.
- **M4 · Predictions & Leaderboard**: Fans predict the next over's runs bucket (`0-5`, `6-10`, `11+`). Locked server-side once the over starts, unique per fan per over, scored after the over (**+10 exact**, **+3 adjacent**), and pushed live to the leaderboard.
- **M5 · Fan Chat**: Realtime chat per match with a sliding-window rate limit (**5 messages / 10 seconds → HTTP 429**) and AI/rule-based abuse moderation (**HTTP 422**).
- **M6 · Grounded AI**:
  - **Batched one-line ball commentary** (one Gemini call per 5 new balls when viewers are connected, never blocks the live feed), with separate `commentary` vs `interactive` 429 backoff lanes and instant template fallback.
  - **Ask the match** routes questions to deterministic scorecard queries and verifies every number in any LLM-phrased response against the returned facts — refusing out-of-scope questions (weather, odds, tickets, etc.) instead of inventing stats.
- **M7 · Product Quality**: Mobile-first responsive UI, loading/empty/error states, live connection indicator, offline scorecard caching in `localStorage`, ARIA labels, and semantic HTML.
- **G2 · AI Innings Summary**: 3 grounded highlights automatically generated and broadcast when an innings concludes.
- **Bonus · PWA (Offline Scorecard)**: Web manifest + service worker caching the app shell and latest scorecard reads (`/ws` bypassed).
- **Bonus · Voice "Ask the match"**: Browser Web Speech API (`en-IN`) mic button with graceful fallback to the text box.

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
- `GEMINI_API_KEY` (required for live LLM commentary, Q&A phrasing, and moderation; template/rule fallbacks exist so the live feed never blocks if a quota limit is hit)
- `DATABASE_PATH` (SQLite via built-in `node:sqlite`, **requires Node >= 22.13.0**). On hosts with ephemeral disks, mount a persistent volume for `DATABASE_PATH` or swap `server/src/db.ts` to Postgres.

## Walkthrough Notes

### How reconnecting fans never miss a ball
1. On `/ws?matchId=demo&since=N`, the server **registers the socket in the match room first** with `replaying = true` so any live ball arriving during replay goes into the client's buffer.
2. It reads all rows with `seq > N` from SQLite in ascending order and sends them.
3. It flushes the buffered live frames, skipping any `seq <= lastSentSeq`, and sends `replay_complete`.

### How we stop the AI from inventing stats
`POST /api/matches/:id/ask` never sends raw conversation history to an LLM and asks it to guess. It maps the question to a fixed set of deterministic queries over the scorecard and persisted balls, refuses out-of-scope topics, and checks that **every numeric token** in any optional Gemini response appears in the query's `facts` object — falling back to the exact deterministic sentence otherwise.

### What breaks first at 100,000 fans
1. **Single-process WebSocket fan-out & memory**: 100k concurrent TLS WebSockets exceed a single Node process's CPU/FD budget and event loop serialization time. Fix: run N stateless WS gateway nodes behind a load balancer connected via **Redis pub/sub** (plugs into `PubSubAdapter` in `server/src/wsHub.ts`) and pre-serialize each broadcast once per node.
2. **SQLite write lock & replay reads**: A thundering herd of reconnects after a mobile tower blip hits the DB with `balls?since=` queries. Fix: move to **Postgres** with a read replica plus an in-memory/Redis ring buffer holding the last ~200 balls per match.
3. **LLM rate limits**: Unconditional per-ball calls would hit 28,800/day on a 3s simulator. We already batch commentary (1 Gemini call per 5 balls), gate on active viewers, and isolate `commentary` vs `interactive` 429 backoff lanes; at 100k fans, a single shared commentary call per batch serves all 100k fans rather than scaling with viewer count.
4. **In-memory rate limiter**: `SlidingWindowRateLimiter` is per-process. Fix: move chat rate limiting to Redis (`INCR` + `EXPIRE` or Lua sliding window).
