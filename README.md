# MineMentor: TCSS 460 Group Project

**The Flaggers (Group 4):** Noah (team leader), Waleid, Harman

MineMentor is a Minesweeper web app that teaches as you play. The **server owns the board**:
mine positions never reach the browser, and the server decides wins and losses and times every game.
When a player asks for a hint, a **rule-based solver** finds a square that is provably safe and explains
which numbers prove it. An LLM (Claude Haiku) rewords that explanation for beginners, but the solver always
decides the hint and the LLM's reply is checked against the proof, so hints are never wrong. The AI service can
use Claude or, on Groq's free tier, an open model (`AI_PROVIDER`). After a game,
Claude can review it using tool calling, and new best times are posted to a Discord channel.

**Phase II status:** a working client–server prototype of the core gameplay, the solver-backed hint, and a
leaderboard. The design documentation (Parts A–D) is in [`docs/phase2_report.pdf`](docs/phase2_report.pdf).
**Phase III Sprint 1 status:** moved score storage to SQLite using better-sqlite3.
**Phase III Sprint 2 status:** added the AI hint explainer and the post-game AI review.
**Phase III Sprint 3 status:** split the backend into five services behind an API gateway, added the Discord
integration, and cut user accounts and My Stats so the required items came first.

**Final Sprint Status Report:** fully working gameplay along with split backend services, adding discord webhook, AI integration. [Final Sprint Review.pdf](https://github.com/user-attachments/files/36246996/Final.Sprint.Review.pdf)


## Architecture

```
Browser (React, :5173)
   │  /api/*  (Vite dev proxy)
   ▼
API gateway :3000 ── forwards each public route to the service that owns it; never forwards /internal
   │
   ├── /api/games, /api/leaderboard, /api-docs ──► Game service :3001
   │                                                  board rules, solver, hint limit, Swagger docs
   │                                                  │  games + scores ──► Save service :3004 (SQLite)
   │                                                  │  hint wording   ──► AI service :3002
   │                                                  └─ new record     ──► Integration service :3003
   │
   ├── POST /api/games/:id/review ───────────────► AI service :3002 (Claude)
   │                                                  review tools fetch game facts ──► Game service
   │
   └── GET /api/notifications ───────────────────► Integration service :3003 ──► Discord webhook
```

| Service | Port | Owns | Talks to |
| --- | --- | --- | --- |
| **gateway** | 3000 | The only entry point for the browser; CORS; one health check for every service | all four services |
| **game** | 3001 | Game rules, the solver, the hint limit, the public API and its OpenAPI docs | save, ai, integration |
| **ai** | 3002 | Everything that calls an LLM (Claude or Groq): hint wording and the post-game review. The only holder of the API keys | game (review tools) |
| **integration** | 3003 | The external non-AI API: posts new best times to Discord | Discord |
| **save** | 3004 | The SQLite database. The only service that reads or writes games and scores | — |

Services call each other over HTTP on `/internal/...` routes. The gateway never forwards `/internal`, so the
browser can't reach them. Each service has its own `package.json`, `.env.example` and tests.

**When a service is down:** without the AI service, hints use the solver's own text; without the integration
service, records just aren't announced; without the save service, game requests get a 503 with a clear message;
without the game service, the gateway answers 502. `GET /api/health` on the gateway shows which one is down.

## Project structure

```
tcss460-minesweeper-project/
├── package.json              npm run setup / dev / test for everything
├── frontend/                 React + Vite client (proxies /api to the gateway)
│   └── src/components/       NavBar, NewGameForm, StatusBar, GameBoard, Cell, HintPanel, GameReview, Leaderboard
├── services/
│   ├── gateway/              app.js: routing table, health check
│   ├── game/                 lib/board.js, solver.js, reviewData.js, saveClient.js, serviceClients.js
│   │                         routes/games.js, leaderboard.js, internal.js; openapi/
│   ├── ai/                   lib/hintExplainer.js, gameReview.js; routes/review.js, internal.js
│   ├── integration/          lib/discord.js
│   └── save/                 lib/gameStore.js, scoreStore.js; data/sample_scores.json
└── docs/                     Phase II report and screenshots
```

## Requirements

- [Node.js](https://nodejs.org/) 22 or newer (tested with Node 24) and npm

## Setup and run

From the project root:

```bash
npm run setup   # installs every service and the frontend
npm run dev     # starts all five services and the frontend in one terminal
```

Open **http://localhost:5173**. Each line of output is labelled with the service it came from
(`[gateway]`, `[game]`, `[ai]`, `[integ]`, `[save]`, `[web]`). Ctrl+C stops everything.
To check that every service is up: **http://localhost:3000/api/health**.

To run one service on its own: `npm --prefix services/<name> start`. `npm run services` starts the five
services without the frontend.

### Environment variables (optional)

Nothing needs configuring to play. Each service has its own `.env.example`; copy it to `.env` in the same folder.

| Service | Variable | Default | Purpose |
| --- | --- | --- | --- |
| ai | `ANTHROPIC_API_KEY` | *(none)* | Turns on Claude for hints and reviews. Without it, both use template text |
| ai | `AI_MODE` | `live` | For hints and reviews: `live` uses Claude when a key is set, `mock` uses a scripted stand-in with no API call or key, `off` always uses the template |
| ai | `AI_PROVIDER` | `claude` | Which API live mode calls: `claude` or `groq` |
| ai | `GROQ_API_KEY` | *(none)* | Groq key (free tier), used when `AI_PROVIDER=groq` |
| ai | `HINT_MODEL` / `REVIEW_MODEL` | `claude-haiku-5-5` | Claude models |
| ai | `GROQ_MODEL` | `openai/gpt-oss-120b` | Groq model for hints and reviews |
| integration | `DISCORD_WEBHOOK_URL` | *(none)* | Discord webhook for new records. Without it, records are only logged |
| game | `HINTS_PER_GAME` | `3` | Hints allowed per game |
| save | `DB_FILE` | `services/save/data/*.db` | SQLite file |
| gateway | `CORS_ORIGIN` | `http://localhost:5173` | Browser origin allowed to call the gateway directly |
| all | `PORT`, `*_SERVICE_URL` | see the architecture table | Where each service listens and finds the others |

Never commit a real `.env` file. The API keys live only in `services/ai/.env` and the webhook URL only in
`services/integration/.env`.

### Using Groq (free)

1. Create a key at **https://console.groq.com/keys**.
2. In `services/ai/.env`: `GROQ_API_KEY=...`, `AI_PROVIDER=groq`, `AI_MODE=live`, then restart.
3. Hints and reviews are labelled **Explained by AI (Groq)** / **Written by AI (Groq)**.

Hints use Groq's strict JSON schema output and reviews use its tool calling, through the same safety check and
fallbacks as Claude. The free tier is rate limited (about 30 requests a minute); if Groq says no, the solver's text
is used.

### Setting up Discord

1. In a Discord server you manage: **Channel settings → Integrations → Webhooks → New Webhook → Copy Webhook URL**.
2. Put it in `services/integration/.env` as `DISCORD_WEBHOOK_URL=...` and restart.
3. Win a named game faster than the current #1 for that difficulty. The channel gets
   "🏆 New Beginner record in MineMentor! **alex** cleared the board in **9.1s** using no hints."

Player names can't ping anyone (`allowed_mentions` is empty), and only real Discord webhook URLs are accepted.
`GET /api/notifications` lists the latest announcements and whether Discord accepted each one.

## How to test

### In the browser

1. Choose a difficulty, type a name (optional, needed to be ranked), and press **New Game**.
2. **Left-click** a cell to reveal it. The first click is always safe and opens an area.
3. **Right-click** a cell to flag it. The 🚩 counter goes down. On a phone, tick **Flag mode** and tap.
4. Press **Get Hint**. A provably safe square turns yellow, and the panel explains which numbers prove it.
   Each game allows 3 hints. With `ANTHROPIC_API_KEY` set, the hint shows a one-line explanation, numbered
   steps and a tip, labelled **Explained by AI**. With `AI_MODE=mock`, the same layout is labelled
   **AI mock mode**. Otherwise it shows the solver's text, labelled **Standard explanation**.
5. Hit a mine to lose (all mines are shown, wrong flags are marked ❌). Clear every safe cell to win.
   A named win is saved and highlighted on the **Leaderboard**. A new #1 time is posted to Discord.
6. After the game ends, press **🧠 Review my game** for the AI review. It is labelled **Written by AI** with a key,
   **AI mock mode** with `AI_MODE=mock`, or **Standard review** otherwise.
7. Stop a service (for example the AI service) and keep playing: the game falls back as described above.

### Automated tests

```bash
npm test
```

There are 74 tests, run per service:

- **gateway (4):** each public route reaches the right service with its body, `/internal` is never forwarded,
  the health check reports a down service, and a down service gives a 502 in the usual error format.
- **game (29):** the solver plays 300 random games following hints and never points at a mine; game rules; the
  public API end to end; the review data; the clients for the save, AI and integration services (including
  when they are down); and 8 parallel hint requests against a slow store never pass the 3-hint limit.
- **ai (33):** the hint explainer with a fake Claude client (schema, safety check, fallbacks, mock mode, 300
  random games), and the review: tool calls fetch from the game service, its 404/409 errors pass through,
  every AI failure falls back to the template, and mock mode runs the real tool loop end to end. Groq has its own
  tests with a fake client: the strict JSON request, OpenAI-style tool messages, and every fallback.
- **integration (5):** the message text, webhook URL check, mentions turned off, and Discord failures.
- **save (3):** games and scores read and written over HTTP.

Some game and AI tests import another service's code to build realistic test data (for example, real solver
hints). The services themselves only talk over HTTP.

### Calling the API directly (through the gateway)

```bash
curl http://localhost:3000/api/health

curl -X POST http://localhost:3000/api/games \
  -H "Content-Type: application/json" \
  -d '{"difficulty":"beginner","playerName":"alex"}'

# use the gameId from the previous response
curl -X POST http://localhost:3000/api/games/<gameId>/reveal \
  -H "Content-Type: application/json" \
  -d '{"row":4,"col":4}'

curl -X POST http://localhost:3000/api/games/<gameId>/hint
curl -X POST http://localhost:3000/api/games/<gameId>/review   # after the game ends
curl "http://localhost:3000/api/leaderboard?difficulty=beginner&limit=5"
curl http://localhost:3000/api/notifications
```

Interactive docs (Swagger UI): **http://localhost:3000/api-docs**.

## Web API

| Method | Endpoint | Service | Description |
| --- | --- | --- | --- |
| GET | `/api/health` | gateway | Status of every service |
| GET | `/api/difficulties` | game | Difficulty presets |
| POST | `/api/games` | game | Start a game: `{ "difficulty", "playerName"? }` → 201 |
| GET | `/api/games/:gameId` | game | Current game state |
| POST | `/api/games/:gameId/reveal` | game | Reveal `{ "row", "col" }`; records a score on a named win |
| POST | `/api/games/:gameId/flag` | game | Toggle a flag `{ "row", "col" }` |
| POST | `/api/games/:gameId/hint` | game (+ ai) | Solver-backed hint. AI and mock hints add `steps` and `tip` (`explanationSource`: `ai`, `mock` or `template`) |
| POST | `/api/games/:gameId/review` | ai | Post-game review (`source`: `ai`, `mock` or `template`, `toolsUsed`) |
| GET | `/api/leaderboard?difficulty=&limit=` | game | Top times for one difficulty |
| GET | `/api/notifications` | integration | Latest Discord announcements |

Errors always look like `{ "error": { "status": 400, "message": "..." } }`:
**400** invalid input, **404** unknown game or route, **409** a move after the game is over (or a review
before it ends), **429** hint limit reached, **502/503/504** a service is down or too slow.

## AI hint explanations

The solver picks every hint; the AI service only rewords the explanation. Claude answers in **structured JSON**
(the API's structured output feature enforces the schema), which React shows as a short explanation, numbered
steps and a tip:

```json
{
  "explanation": "Row 1, column 2 is safe to reveal.",
  "steps": [
    "The 1 at row 1, column 4 has only one hidden neighbor left, so row 1, column 3 must be a mine.",
    "The 1 at row 2, column 3 already touches that mine, so its other hidden neighbors are safe."
  ],
  "tip": "When a number already touches all of its mines, the rest of its hidden neighbors are safe."
}
```

`services/ai/lib/hintExplainer.js`:

1. Sends Claude **only the proof**: the safe cell, the numbers used, the mines the solver deduced (and which
   numbers proved them) and the template explanation. The hidden mine layout never leaves the game service,
   so the LLM can't leak mines.
2. **Checks the reply** before using it. Every cell it mentions must be part of the proof, it must name the
   hinted cell and never call it a mine, and any part of a sentence that names a deduced mine must say it is a
   mine (never "safe"). Every JSON field is checked on its own and together, and the tip may not name any cell.
3. **Falls back to the template** if the check fails, the call errors or takes more than 8 seconds, the reply
   is cut off, or no `ANTHROPIC_API_KEY` is set. The game service also falls back if the AI service is down,
   and it only takes the wording from the AI service: the cell always comes from the solver.

`AI_MODE=mock` builds the same structured explanation from the proof without an API key, and runs it through
the same safety check. The 3-hints-per-game limit caps the cost; the hint is counted and saved before the AI
call, and requests for the same game are handled one at a time, so parallel requests can't get around it.

## Post-game AI review

`services/ai/lib/gameReview.js` gives Claude two tools and lets it decide which to call:

- `get_game_state`: the final board, result, time, hints and flags
- `get_hint_proof`: whether the solver could prove a safe move just before the losing click

Each tool is an HTTP call to the game service (`GET /internal/games/:id/state` and `/proof`), which only answers
once the game is over, so a review can't be used to cheat. Without a key, or if Claude fails, a template review
built from the same tool data is returned. AI reviews are kept in memory so asking again is free.

`AI_MODE=mock` swaps Claude for a scripted stand-in with the same `messages.create()` shape. It goes through the
real tool-calling loop, so both tools are still real HTTP calls to the game service: it reads the game, asks for
the proof only after a loss, and writes the review from the results. Only the writing is scripted, and no API
key is needed. This is how we demo the review without paying for API usage.

## Data storage

The **save service** is the only service that touches the database:

- Games in progress are saved to SQLite (`services/save/data/minesweeper.db`), so they survive a restart of
  any service. Games older than 24 hours are removed.
- Scores are saved to `services/save/data/scores.db`. It is created from `sample_scores.json` on first run
  and ignored by git. Delete it to reset the leaderboard.
