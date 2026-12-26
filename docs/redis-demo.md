# Demo: 2 Local Instances with Redis Pub/Sub (G1)

Without `REDIS_URL`, Krikbuzz Live uses `LocalPubSubAdapter` (single-instance behavior unchanged).

When `REDIS_URL` is set, **only one instance runs the ball simulator** (`SIMULATOR_ENABLED=true`). The second instance runs in relay mode (`SIMULATOR_ENABLED=false`), and Redis pub/sub fans out `ball`, `commentary`, `chat`, `prediction_update`, and `innings_summary` messages to WebSocket clients connected to **both** instances.

## 1. Start Redis locally
```bash
docker run --rm -p 6379:6379 redis:7-alpine
```

## 2. Terminal 1 — Primary instance (runs simulator)
```powershell
$env:PORT="4000"
$env:REDIS_URL="redis://127.0.0.1:6379"
$env:SIMULATOR_ENABLED="true"
$env:DATABASE_PATH="./data/krikbuzz.db"
$env:JWT_SECRET="<your-64-char-secret>"
npm start
```

## 3. Terminal 2 — Secondary instance (relay only, no simulator)
```powershell
$env:PORT="4001"
$env:REDIS_URL="redis://127.0.0.1:6379"
$env:SIMULATOR_ENABLED="false"
$env:DATABASE_PATH="./data/krikbuzz.db"
$env:JWT_SECRET="<your-64-char-secret>"
npm start
```

## 4. Verify fan-out across both instances
Open a WebSocket client to **`ws://127.0.0.1:4001/ws?matchId=demo`** (the secondary instance without the simulator) — it receives every live ball, chat message, and leaderboard update published on instance 1 (`:4000`).
