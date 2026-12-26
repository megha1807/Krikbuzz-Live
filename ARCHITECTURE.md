# Krikbuzz Live — Architecture

This document describes the system **as currently implemented** on `main`.

## System Diagram

```mermaid
flowchart LR
  Sim["Ball Simulator (server/src/simulator.ts)"] -->|"1. Atomic INSERT"| DB[("SQLite via node:sqlite (WAL)")]
  Sim -->|"2. Instant broadcast"| PubSub["PubSubAdapter (Local or optional Redis)"]
  Sim -.->|"3. Async batch (5 balls)"| AI["AI Service (server/src/ai.ts / Gemini)"]
  AI -.->|"4. commentary / innings_summary"| PubSub
  API["Express REST API (server/src/app.ts)"] --> DB
  API --> PubSub
  PubSub --> Hub["MatchWsHub (/ws)"]
  Hub <-->|"JSON frames + replay"| Web["React + Vite Client (web/src/App.tsx)"]
```

## Path of a Ball (Simulator → Screen)

1. **`BallSimulator.step(matchId)`** computes the next delivery using the persisted balls of the current `gameNo` (rolling to `gameNo + 1` after innings 2 finishes or the chase is won, while `seq` keeps increasing across loops).
2. Attaches instant grounded **template commentary** (`templateCommentary(ball)`) so no ball ever waits on an LLM or displays a placeholder.
3. Calls **`db.insertBall(ball)`** inside a SQLite transaction (`BEGIN` → `INSERT INTO balls` → `UPDATE matches` cursor → `COMMIT`).
4. Calls **`computeScorecard()`** from `@krikbuzz/shared` over the current game's persisted balls — guaranteeing the scoreboard can never drift from the feed (legal balls only for overs/run rate; wides/no-balls excluded; byes/leg-byes not charged to the bowler; run-outs not credited to the bowler).
5. Broadcasts `{ type: "ball", seq, ball, scorecard }` immediately through `PubSubAdapter` to every connected client in the match room.
6. If the over or innings just completed, calls **`db.settlePredictionsForOver()`** and broadcasts `{ type: "prediction_update", leaderboard }` when pending predictions are settled.
7. Asynchronously queues the ball for batched Gemini commentary (flushes every **5** balls when viewers are connected, or on innings end; skips Gemini when idle). When Gemini responds, updates `balls.commentary` in SQLite and broadcasts `{ type: "commentary", seq, commentary, source: "llm" }`, which the client replaces in place for matching `seq`.
8. When an innings ends, calls **`generateInningsSummary()`** (uses Gemini only when viewers are connected; otherwise uses the grounded 3-highlight template with 0 Gemini calls), saves it, and broadcasts `{ type: "innings_summary", summary }`.

## Reconnect Replay (`/ws?matchId=<id>&since=<seq>`)

Implemented in `server/src/wsHub.ts` to prevent dropped or duplicated balls during reconnects:

1. **Subscribe & buffer first**: registers the socket in the match room with `replaying = true` and `lastSentSeq = sinceSeq`. Any live `ball` arriving while replay runs is pushed into `client.buffer`.
2. **Replay from DB**: queries `balls` where `match_id = ? AND seq > sinceSeq ORDER BY seq ASC LIMIT 1000`, builds the scorecard snapshot per ball, sends each frame, and advances `client.lastSentSeq`.
3. **Flush & dedupe**: sets `replaying = false`, drains `client.buffer`, skips any `ball` frame with `seq <= client.lastSentSeq`, and emits `{ type: "replay_complete", replayedCount, latestSeq }`.
4. **Client side** (`web/src/App.tsx`): reconnects with exponential backoff passing `?since=<lastSeqRef.current>`, deduplicates incoming balls by `seq`, and shows a brief catch-up notice when `replayedCount > 0`.

## Prediction Locking & Scoring

- Fans predict the runs bucket (`0-5`, `6-10`, or `11+`) for the next open over via `POST /api/matches/:id/predictions`.
- **Game scoping**: every prediction is keyed by `(match_id, game_no, innings, over_num, user_id)` with a SQLite `UNIQUE` constraint — preventing duplicate predictions and isolating looping demo games.
- **Server-side lock**: rejected with **`HTTP 409`** if any ball already exists for `(gameNo, innings, over >= targetOver)` or if `innings < match.currentInnings`.
- **Scoring** (`shared/src/predictions.ts`): exact bucket = **`10 pts`**, adjacent bucket = **`3 pts`**, miss = **`0 pts`**. Settled idempotently (`WHERE settled = 0`) when the over or innings completes.

## Ask the Match Pipeline (`POST /api/matches/:id/ask`)

```text
question → safety guard → intent classification → deterministic query → numeric check → answer
```

1. **Safety guard**: hard `OUT_OF_SCOPE_PATTERNS` regex refuses predictions (`who will win?`, `what will Kohli score?`), opinions, weather, tickets, and injuries before calling any LLM.
2. **Intent classification** (`classifyQuestionIntent`): asks Gemini (interactive lane, separate from commentary 429 backoff) to classify English or Hinglish questions into a fixed JSON allow-list (`top_scorer`, `top_bowler`, `player_stats`, `boundaries`, `chase_equation`, `last_ball`, `score_summary`, `out_of_scope`, `unsupported`) plus optional `player`. Falls back to extended English/Hinglish regexes when Gemini is unset, fails, or returns invalid JSON.
3. **Deterministic query**: calculates all stats strictly from the scorecard and persisted balls (never the LLM). Handles `player_stats` (batting/bowling, honest *"haven't batted or bowled yet"*, ambiguous surnames), 0-wicket bowling attacks (*"No wickets have fallen to a bowler yet."*), and unsupported questions safely.
4. **Numeric check**: optional Gemini phrasing runs strictly over the returned `facts` JSON. Every numeric token in the LLM output must exist in `facts`; otherwise the server falls back to the exact deterministic sentence.

## Data Tables (`server/src/db.ts`, SQLite WAL)

| Table | Primary Key / Unique Constraints | Purpose |
| --- | --- | --- |
| `users` | `PK (id)`, `UNIQUE (email)` | User accounts with bcrypt `password_hash` and `role` (`fan` \| `admin`) |
| `matches` | `PK (id)` | Match metadata + cursor (`current_seq`, `current_game_no`, `current_innings`) |
| `balls` | `PK (match_id, seq)`, `INDEX (match_id, game_no, seq)` | Append-only delivery log with runs, extras, wicket, commentary |
| `predictions` | `PK (id)`, `UNIQUE (match_id, game_no, innings, over_num, user_id)` | Over bucket picks, settled actual runs/bucket, and points |
| `chat_messages` | `PK (id)`, `INDEX (match_id, created_at)` | Moderated fan chat history per match |
| `innings_summaries` | `PK (match_id, game_no, innings)` | Stored 3-highlight innings summaries |

## Current Production Deployment & Multi-Instance Support

- **Railway (single instance)**: runs one Node process serving both Express REST/WS and the built `web/dist` SPA, with a persistent volume mounted at `/data` (`DATABASE_PATH=/data/krikbuzz.db`). `REDIS_URL` is unset on Railway.
- **Redis Pub/Sub (G1)**: `server/src/redisPubSub.ts` implements `PubSubAdapter` via `ioredis` when `REDIS_URL` is set. Demonstrated locally across 2 instances (`:4000` with `SIMULATOR_ENABLED=true`, `:4001` with `SIMULATOR_ENABLED=false`, sharing one local SQLite file).
- **Client routing**: zero-dependency `history.pushState` / `popstate` router (`web/src/router.ts`) for `/`, `/match/:id`, and `/leaderboard/:id`.
- **PWA**: `web/public/sw.js` (`krikbuzz-live-v5`) uses network-first for HTML navigations and `/api/matches/*` reads with cached fallback for offline scorecard viewing (`/ws` bypassed).

## What Breaks First at 100,000 Fans

1. **Single-node WebSocket fan-out & memory**: one Node process cannot hold 100k TLS WebSockets or serialize per-client frames quickly enough. Scale horizontally across multiple WS gateway nodes using `RedisPubSubAdapter` and pre-serialize broadcast JSON once per node.
2. **SQLite single-writer lock & replay reads**: the current SQLite file only works on one server (both local Redis demo instances shared one file on the same disk). Across separate servers, move to **Postgres** with read replicas plus a Redis/in-memory ring buffer of recent balls for reconnect replay.
3. **Per-instance chat rate limiter**: `SlidingWindowRateLimiter` (`server/src/rateLimit.ts`) keeps counts in process memory, so across N instances a user could send `5 × N` messages per 10 seconds. Move rate limiting to Redis (`INCR` + `EXPIRE` or Lua sliding window).
4. **LLM quotas & latency**: commentary is already batched (5 balls/call), skipped when idle, and isolated from interactive (`ask`/`moderation`) 429 backoff; innings summaries also skip Gemini when idle. At 100k fans, commentary still runs once per batch (not per viewer), though heavy concurrent `ask`/chat traffic would need request queuing or higher API tier quotas.
