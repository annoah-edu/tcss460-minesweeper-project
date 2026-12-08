# MineMentor: TCSS 460 Group Project

**The Flaggers (Group 4):** Noah (team leader), Waleid, Harman

MineMentor is a Minesweeper web app that teaches as you play. The **Express server owns the board**:
mine positions never reach the browser, and the server decides wins and losses and times every game.
When a player asks for a hint, a **rule-based solver** on the server finds a square that is provably
safe and explains which numbers prove it. An LLM (Claude Haiku) rewords that explanation for beginners, but
the solver always decides the hint and the LLM's reply is checked against the proof, so hints are never wrong.

**Phase II status:** a working client–server prototype of the core gameplay, the solver-backed hint, and a
leaderboard. User accounts, saved game history, the database and the LLM come in Phase III. The design
documentation (Parts A–D) is in [`docs/phase2_report.pdf`](docs/phase2_report.pdf).
**Phase III Sprint 1 status:** moved score-storing over to SQLite using better-sqlite3. Made small adjustments
to some frontend elements.
**Phase III Sprint 2 status:** added the AI hint explainer (`backend/lib/hintExplainer.js`). See
[AI hint explanations](#ai-hint-explanations).

## Project structure

```
tcss460-minesweeper-project/
├── frontend/                 React + Vite client
│   ├── public/mine.svg
│   ├── src/
│   │   ├── components/       NavBar, NewGameForm, StatusBar, GameBoard, Cell, HintPanel, Leaderboard
│   │   ├── api.js            all fetch() calls to the Web API
│   │   ├── App.jsx
│   │   ├── App.css
│   │   └── main.jsx
│   ├── index.html
│   ├── vite.config.js        proxies /api to the backend in development
│   └── package.json
├── backend/                  Node.js + Express Web API
│   ├── server.js             starts the server
│   ├── app.js                middleware, routes, error handler
│   ├── routes/               games.js, leaderboard.js
│   ├── lib/                  board.js (game rules), solver.js (hints), hintExplainer.js (LLM), validate.js, gameStore.js, scoreStore.js
│   ├── data/sample_scores.json
│   ├── test/                 node:test unit + API tests
│   ├── .env.example
│   └── package.json
├── docs/
│   ├── phase2_report.pdf     Phase II report (Parts A–D)
│   ├── phase2_report.html    source of the PDF
│   └── screenshots/
├── README.md
└── .gitignore
```

## Requirements

- [Node.js](https://nodejs.org/) 22 or newer (tested with Node 24) and npm

## Setup and run

Open **two terminals** from the project root.

**Terminal 1: backend (http://localhost:3001)**

```bash
cd backend
npm install
npm start
```

You should see `Minesweeper API listening on http://localhost:3001`.

**Terminal 2: frontend (http://localhost:5173)**

```bash
cd frontend
npm install
npm run dev
```

Open **http://localhost:5173** in a browser. The Vite dev server forwards every `/api` request to the
backend, so start the backend first.

### Environment variables (optional)

Nothing needs configuring to run the prototype. To change the defaults, copy `backend/.env.example` to
`backend/.env`:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3001` | Port for the Express API |
| `CORS_ORIGIN` | `http://localhost:5173` | Browser origin allowed to call the API directly |
| `DB_FILE` | `backend/data/scores.db` | Where leaderboard scores are saved |
| `HINTS_PER_GAME` | `3` | Hints allowed per game |
| `ANTHROPIC_API_KEY` | *(none)* | Turns on AI hint explanations. Without it, hints use the template text |
| `HINT_MODEL` | `claude-haiku-5-5` | Claude model that rewords hint explanations |
| `AI_MODE` | `live` | `live` uses Claude when a key is set, `mock` builds the AI-style explanation without an API call, `off` always uses the template |

If you change `PORT`, start the frontend with `API_PROXY_TARGET=http://localhost:<port> npm run dev` so the
proxy follows. `frontend/.env.example` documents `VITE_API_URL`, which is only needed if the frontend is
served separately from the API. Never commit a real `.env` file.

## How to test the prototype

### In the browser (User → React → Express → React)

1. Choose a difficulty, type a name (optional, needed to be ranked), and press **New Game**.
2. **Left-click** a cell to reveal it. The first click is always safe and opens an area.
3. **Right-click** a cell to flag it. The 🚩 counter goes down. On a phone, tick **Flag mode** and tap.
4. Press **Get Hint** in the AI Hint panel. A provably safe square turns yellow, and the panel explains
   which numbers prove it. Each game allows 3 hints. Before the first click, the hint is a free tip.
   With `ANTHROPIC_API_KEY` set, the hint shows a one-line explanation, numbered steps and a tip, labelled
   **Explained by AI**. With `AI_MODE=mock`, it shows the same layout labelled **AI mock mode** without calling
   the API. Otherwise it shows the solver's text, labelled **Standard explanation**.
5. Hit a mine to lose (all mines are shown, wrong flags are marked ❌). Clear every safe cell to win.
   A named win is saved and highlighted on the **Leaderboard**, which has a tab for each difficulty.
6. Stop the backend and click a cell: the app shows an error message instead of failing silently.

*My Stats*, *Log in* and *Sign up* in the nav bar are greyed out until user accounts are added in Phase III.

### Automated tests

```bash
cd backend
npm test
```

There are 32 tests:

- **Solver:** plays 300 random games by following hints and checks that no hint ever points at a mine. Also checks
  the proof contents and the "no guaranteed safe move" case.
- **Game rules:** safe first click, flood fill, win/loss, flags, and mines staying hidden during play.
- **API:** status codes, validation, a full game won through the API, the hint limit, and the leaderboard.
- **AI hint explainer:** uses a fake LLM client (no network, no API key). Checks that a valid structured reply
  is used, that the request asks for the JSON schema, that the prompt never contains hidden mines, and that
  `AI_MODE=mock` works without calling the API. In 300 random games, both the solver's own explanation and the
  mock output pass the safety check. Replies that name a wrong or extra cell (in any common format), call a
  deduced mine safe, call the hinted cell a mine, put a cell in the tip, or miss a field, as well as API errors,
  cut-off replies and invalid JSON, all fall back to the template.

### Calling the API directly

```bash
curl http://localhost:3001/api/difficulties

curl -X POST http://localhost:3001/api/games \
  -H "Content-Type: application/json" \
  -d '{"difficulty":"beginner","playerName":"alex"}'

# use the gameId from the previous response
curl -X POST http://localhost:3001/api/games/<gameId>/reveal \
  -H "Content-Type: application/json" \
  -d '{"row":4,"col":4}'

curl -X POST http://localhost:3001/api/games/<gameId>/hint

curl "http://localhost:3001/api/leaderboard?difficulty=beginner&limit=5"
```

## Web API (Phase II)

| Method | Endpoint | Description |
| --- | --- | --- |
| GET | `/api/health` | API is running |
| GET | `/api/difficulties` | Difficulty presets |
| POST | `/api/games` | Start a game: `{ "difficulty", "playerName"? }` → 201 |
| GET | `/api/games/:gameId` | Current game state |
| POST | `/api/games/:gameId/reveal` | Reveal `{ "row", "col" }`; records a score on a named win |
| POST | `/api/games/:gameId/flag` | Toggle a flag `{ "row", "col" }` |
| POST | `/api/games/:gameId/hint` | Solver-backed hint: a safe cell, its proof, and an explanation. AI and mock hints add `steps` and `tip` (`explanationSource`: `ai`, `mock` or `template`) |
| GET | `/api/leaderboard?difficulty=&limit=` | Top times for one difficulty |

Errors always look like `{ "error": { "status": 400, "message": "..." } }`:
**400** for invalid input, **404** for an unknown game or route, **409** for a move after the game is over,
and **429** when the hint limit is reached.

Planned Phase III endpoints (sign up, log in, my stats, game history, post-game review) are listed in the report.

## AI hint explanations

The solver picks every hint; the LLM only rewords the explanation. It answers in **structured JSON** (the API's
structured output feature enforces the schema), which React shows as a short explanation, numbered steps and a tip:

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

`backend/lib/hintExplainer.js`:

1. Sends Claude **only the proof**: the safe cell, the numbers used, the mines the solver deduced (and which
   numbers proved them) and the template explanation. The hidden mine layout is never sent, so the LLM can't
   leak mines.
2. **Checks the reply** before using it. Every cell it mentions must be part of the proof, it must name the
   hinted cell and never call it a mine, and any part of a sentence that names a deduced mine must say it is a
   mine (never "safe"). Cells written in a form the check can't read make the reply fail.
   Every JSON field is checked on its own and together, and the tip may not name any cell.
3. **Falls back to the template** if the check fails, the call errors or takes more than 8 seconds, the reply
   is cut off, or no `ANTHROPIC_API_KEY` is set. The game works the same without a key.

Set `AI_MODE=mock` to see the same structured explanation without an API key: the server builds it from the
solver's proof and runs it through the same safety check. `AI_MODE=off` always uses the template.

Only Express calls the API, so the key never reaches the browser. The 3-hints-per-game limit caps the cost,
and the hint is counted before the LLM call, so parallel requests can't get around it.

## Data storage

- Games in progress are saved to SQLite (`backend/data/minesweeper.db`, or `DB_FILE`), so they survive a
  server restart. Games older than 24 hours are removed.
- Scores are saved to `backend/data/scores.db`. It is created from `sample_scores.json` on first run
  and ignored by git. Delete it to reset the leaderboard.
