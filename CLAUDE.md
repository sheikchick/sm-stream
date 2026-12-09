# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Stay out of `tournaments/`

`tournaments/` holds per-event overlay content that has nothing to do with developing this application. It is in the repo only because the server has to serve those files to OBS (see Architecture). To keep focus on the application and avoid filling context with irrelevant material:

- Never modify anything inside it.
- Listing, globbing or grepping it to learn its directory structure (folder names, which `.html` files and `static/` dirs exist) is fine.
- Don't open or read its files. Work on overlay serving only through the routing code in `src/server.js`.

## What this is

A local Node.js/Express app for running Super Smash Bros. Melee tournament streams. It watches a Slippi replay folder, auto-updates scores/characters as games are played, switches OBS scenes over obs-websocket, cuts clips/VODs with ffmpeg, and integrates with start.gg. Developed for Windows only (reads `%APPDATA%\Slippi Launcher\Settings`, Windows paths in config).

## Commands

- `npm install` then `npm start` (runs `node src/server.js`); UI at `http://127.0.0.1:5000` (port from `config.json` → `Web.Port`).
- `npm run preview` starts a second copy at `http://127.0.0.1:5001` (`PORT` overrides) for checking page changes while the live app runs. It runs from `.preview/` (gitignored), which gets a fresh copy of `config.json` and `data/` on every start, so its saves never reach the live data or overlays. It skips OBS, the Slippi watcher and remote access, and re-reads partials on each page load, so template edits show on refresh. Use it to check UI changes; don't restart the user's live server.
- `npm run package` builds a standalone Windows exe (Node 22, Brotli-compressed) into `dist/` with `scripts/package.js`, which sets the icon (`static/icons/256.ico`) and version details on a temp copy of pkg's base Node binary with `rcedit` and builds on it through `PKG_NODE_PATH` (editing the finished exe strips the app). `@yao-pkg/pkg` and `rcedit` are dev dependencies. The exe must sit next to `config.json`, `data/` and `tournaments/` (overlays are read from disk, not bundled). Bundled assets are listed in `package.json` → `pkg.assets`: add any new folder that `src/` serves from `__dirname`.
- No test suite, linter, or build step for front-end code.
- Requires ffmpeg on PATH (or `ffmpeg Path` set in config) for clips/VODs.
- `npm run schema` re-fetches the start.gg GraphQL schema into `docs/startgg-schema.graphql` (`scripts/fetchSchema.js`, a dev tool kept out of `src/` so `npm run package` doesn't bundle it; needs a start.gg API key in `config.json`).

## Architecture

**Single process, global state.** `src/server.js` is the entry point. It sets `global.app`, `global.config`, `global.gameInProgress`, `global.timecode`, etc., and other modules read these globals directly rather than receiving them as arguments. `src/config.js` reads/writes `./config.json` (relative to CWD; gitignored, and created from `src/config.default.json` when missing, so add new settings there as well as to `migrate`) and, on write, reconnects OBS and restarts the Slippi watcher.

**JSON files are the shared state bus.** `src/data.js` owns `data/json/*.json` (`melee.json`, `crews.json`, `match-result.json`, etc.). Only filenames listed in `DATAFILES` can be read/written, and each is also served as a URL at `/<filename>`. `melee.json` always passes through `fixMeleeJSON()` on read and write, which normalizes it to the fixed shape (team1/team2 × 2 players, casters, startgg entrants, …) and fills defaults — **any new field in melee.json must be added to `fixMeleeJSON` or it will be stripped** (see `USEFUL-INFO.md` for the other places that depend on its shape: `src/scripts/overlaymelee.js`). A Grand Final's losers side is `team1.losers` / `team2.losers` (the Melee page's Losers boxes), which `fixMeleeJSON` keeps true only while `round` is a Grand Final or its reset (`isGrandFinalRound` in `src/util.js`, mirrored in `src/scripts/common.js`, which also accept hand-typed "Grands", "GF", "GFs", "GF2"). Player names never carry " (L)": overlays add it from the flag. Sets saved before this can still have " (L)" in their names, so readers of `tournament-sets.json` strip it. `crews.json` likewise always passes through `fixCrewsJSON()` (two crews, each with 3–20 main members then reserves, an `active` index and per-member `stocks`; `score` is recomputed as stocks left). It is served through that normaliser too, so a missing or old-format file still reads as valid crews. New member fields go in `crewMember()` in `src/data.js`.

**Game detection pipeline.** Games come from one of two sources, never both: `startSlippi` in `src/config.js` starts one and stops the other, at startup and whenever their settings change.
- Default (`Slippi → Realtime` off): `slpwatch.js` (chokidar, polling) watches `Slippi → File Reading → Directory` for `.slp` changes.
- `Realtime` on: `realtime.js` connects to Dolphin or a console (`Slippi → Realtime Connection`: Type `dolphin`/`console`, Address, Port) with slippi-js's `DolphinConnection` / `ConsoleConnection`. It keeps each game's received bytes and wraps them as a `.slp` in memory.

Both call `slpprocess.js` `gameStart` / `gameMid` (throttled) / `gameEnd` with the same objects:
- `gameStart` takes a path or a `SlippiGame`.
- Realtime's `gameMid` gets an `SlpParser` (only `getLatestFrame()` is used mid-game, so any new mid-game code must work with one).
- `gameEnd` always gets a full `SlippiGame`, so `isValidGame` and the winner checks work the same.

These parse the replay with `@slippi/slippi-js` (helpers + character/stage tables in `slptools.js`), update `melee.json` (characters, colours, scores), switch OBS scenes via `obs.js`, record VOD timecodes via `recordLive.js`, and can auto-submit sets with `startgg.js`. `@vinceau/slp-realtime` and `rxjs` are only used by `recordReplays.js`, a separate post-tournament script that doesn't currently work.

**Melee and Crews mode.** `global.mode` (saved in `data/json/mode.json`, normalised by `fixMode`) is set by whichever page last pressed Update (`/update-melee` or `/update-crews`), or by clicking the orange mode badge at the top of the other page (`POST /mode`, `claimMode` in `match.js`). Each game keeps the mode it started in (`gameObj.mode`, `global.gameMode`). In Melee mode Slippi updates `melee.json` and the set tracking above. In Crews mode it updates only `crews.json` (`crewsGameStart` / `crewsGameMid` / `crewsGameEnd` in `slpprocess.js`): crew 1 is the lower port, each active member's stocks become the stocks left in-game but never more than before nor than Max stocks (`stocksPerPlayer`, 2–4, shared by both crews; `fixCrewsJSON` caps every member at it), and a member on 0 is replaced by the next main member with stocks when the next game starts. No set is saved, no VOD cut and nothing reported to start.gg. In either mode the game being played can be marked as handwarmers from the badge in the pages' live strip (`POST /handwarmers`, `setHandwarmers` in `slpprocess.js`, `global.handwarmers`, served with `gameInProgress` on `/status`). It lasts that game only (cleared at each game start and end), and the game then changes no score, stocks or set and isn't reported. With `Swap scenes on handwarmers`, marking it shows the Game end scene and unmarking it during the game goes back to the Game scene. Both pages send `base` with Update (the Slippi-written fields as last read); the server keeps its own value for any field still equal to its base (`keepSlippiFields` / `keepSlippiCrewFields` in `server.js`), and the pages adopt the server's changes to fields that weren't edited.

**Three kinds of front end, all talking to the same server:**
1. Control panel pages — Handlebars layouts in `src/views/layouts/*.hbs` (auto-routed as `/<layoutName>`, e.g. `/melee`, `/crews`, `/database`, `/set-history`, `/config`) with partials in `src/views/partials/`, and browser JS/CSS in `src/scripts/` and `src/css/` (served at `/scripts` and `/css`). These are plain jQuery scripts, not modules. The Melee and Crews pages share `src/scripts/match.js` (OBS, clips, tabs, live strip, Update label) and `src/css/match.css`. Pages build their start.gg GraphQL queries in the browser (`src/scripts/startgg.js`, `src/scripts/database.js`) but send them with `startggQuery()` (`src/scripts/common.js`) to the server's `POST /startgg`, which forwards them with the API key. Pages never get the key and never call start.gg directly; see "start.gg rate limit" below.
2. Stream overlays: `server.js` serves each `tournaments/<name>/*.html` at `/overlay/<name>/<file>`, plus an optional `static/` dir, looking them up per request so new overlays work without a restart (it creates `tournaments/` if missing; end users add their own). They are served from this app, not opened as local files, because of CORS restrictions in the Chromium build OBS uses. Overlays poll `/melee.json` and the other data endpoints. See the rule below about this folder.
3. Asset endpoints — `/csp`, `/stock`, `/css`, `/fete`, `/saga`, `/character/:name` resolve character/colour names to images in `static/img/` via `charinfo.js`.

**Remote access.** The server listens on all interfaces so the control panel can be used from a phone or laptop. `src/auth.js` is registered in `server.js` before every other route:
- Requests from this PC need no password: loopback socket, loopback `Host`, no proxy headers.
- Other machines must log in with `Web → Remote password`. When that's empty, remote access is off.
- Cross-site writes are refused by an `Origin` check, and there is no CORS.

New routes are protected automatically. Keep them registered after `auth.requireAuth`.

**Player database.** `src/database.js` uses sqlite3 at `data/database.db` (single `players` table keyed by start.gg slug). "Filters" are per-tournament slug lists in `data/database-filters/<slug>.json`; the active one is `config["start.gg"]["Database filter"]`.

**Tournament set data** lives in `data/json/tournaments/<folder>/tournament-sets.json` as `{ tournamentName, sets }`. Older files are a bare array of sets, sometimes named `set-data.json` / `set_data.json`. All of these are read through `readTournamentSets` / `fixTournamentSets` in `src/data.js` (the name falls back to the folder name), and written only through `updateTournamentSets`, which always writes `tournament-sets.json` in the new shape (a legacy file is left as it is). `checkSetEnd` appends each finished set this way. The set being played (its games so far, VOD start timecode and recording) is kept in `data/json/current-set.json` as well as in memory (`global.currentSet`, `global.timecode`), so a restart mid-set carries on with it (`loadCurrentSet` in `slpprocess.js`, run at startup). The Set History page (`/set-history`; routes in `src/set-history.js`) browses them, edits timecodes/recordings, re-links moved recordings and cuts VODs with `recordLive.cutVod`. Whether a set is doubles comes from its games (`isDoublesSet` in `src/util.js`), not its `isDoubles` flag. Friendlies sets are saved but hidden there.

A Grand Final and its reset stay two entries (two start.gg sets) but share a `vodGroup` id, and are cut as one VOD named after the Grand Final (`vodOf` in `src/recordLive.js`, used by both the automatic VOD and Set History). When the losers-side player wins a Grand Final, `checkSetEnd` holds its VOD (`heldVod`, kept in `current-set.json`) until the reset ends. If another set starts first, or the reset is in a different recording, `releaseHeldVod` unlinks the Grand Final and cuts it on its own: linked sets are always in one recording. Set History shows linked sets as one card (the first set's start, the last set's end, one recording), can link and unlink them, and only deletes a set once it's unlinked.

## start.gg rate limit

start.gg allows 80 requests per rolling 60s per API key. Every request, the pages' (through `/startgg`) and the server's own auto-submit, goes through `startggFetch` in `src/startgg.js`, which resolves with the parsed JSON (GraphQL `errors` included). It sends them through one Bottleneck limiter that starts requests at least 800ms apart. Don't switch it to a per-minute reservoir, because the window is rolling. A 429 pauses every request for 60s (start.gg sends no `Retry-After`; a full window clears the app's own requests), and a request fails after 3 such pauses. Queries are retried with backoff on network errors, 30s timeouts and 5xx responses. Mutations are retried only after a 429, since one that timed out may already have been applied. Priority (lower runs first): set reporting 1, page queries 3, bulk paging such as the Database import 7 (`STARTGG_PRIORITY_BULK`), so a big import can't hold up the Melee page. New start.gg calls must use `startggQuery()` in the browser or `startggFetch` on the server, never `fetch` to start.gg.

**Set reporting** (Melee mode only, never Crews). With `Auto-submit sets` on, `checkSetEnd` reports the finished set with its winner. With `Report games in progress` on as well (the Settings page disables it while Auto-submit is off; `SETTING_REQUIRES` in `src/scripts/settings.js`), `gameStart` marks the set in progress at its first game, and `gameEnd` sends the games so far after each game that doesn't end the set. These go to `reportBracketSet` without a winnerId, which start.gg never completes on its own, even when one side has a majority. Every set change in `src/startgg.js` runs through one queue (`queued`), so a game's report can't land after the final one. Each change first reads the set's state, and a set completed on start.gg is never reported (start.gg would refuse it anyway). The sets mutations return are kept as `{ setId, state, scores }` (`setStatuses`, served as `startggSets` on `/status`) for the pages' Current start.gg set card (`syncSetStatus` in `src/scripts/startgg.js`). The card reads it again through `POST /startgg-set/status` when another set is loaded and every 60s. On the Melee page, Clear set resets a set that is in progress on start.gg (`POST /startgg-set/clear`, `resetSet` without dependent sets); `clearStartGGSet()` itself only empties the card.

## start.gg API reference

[docs/startgg-schema.graphql](docs/startgg-schema.graphql) is the full start.gg GraphQL schema, fetched by introspection. Check it before writing or changing a query instead of relying on memory, especially for:
- field names and which fields can be null (no `!`)
- enum values, e.g. `BracketType`
- filter inputs, e.g. `SetFilters`

**Set lists lag.** start.gg answers a set list from a search index that runs about a minute behind reports whenever the list is filtered (`state`, `hideEmpty`, `entrantIds`, `eventIds`). That covers `user.player.sets` too. A just-filled set is missing, a finished one is still listed, and a reset can hide a live set. Each set's own fields (`state`, `slots`), `set(id)` and `tournament.streamQueue` are current. Every sort except `ROUND` (round, then ID) also follows the index and reshuffles about a minute after a report, so paging can miss a set and repeat another. So fetch `phaseGroup.sets` unfiltered with `sortType: ROUND` and filter and sort in code (`fetchPhaseGroupSets` in `src/scripts/startgg.js`, `findInPhaseGroupSets` in `src/startgg.js`). Ignore the `cacheControl` maxAge hints in responses: measured, they aren't applied.

Search it for the type you need, e.g. `^type Set `, `^input SetFilters`, `^enum BracketType`, and read only that block. The whole file is about 15k tokens, so don't read it all. Values that only exist in the data, such as set `state` codes and ruleset IDs, aren't in the schema; test those with a small query. If a field in the schema seems to be missing or wrong, run `npm run schema` to refresh it (needs a start.gg API key in `config.json`).

## Gotchas

- Filename casing is inconsistent: git tracks `charInfo.js`, `slpTools.js`, `slpWatch.js`, `vodUtils.js`, `recordReplays.js` while the files on disk are lowercase, and `require` calls use yet other spellings (e.g. `./recordlive.js` for `recordLive.js`). Works on Windows' case-insensitive FS but would break on Linux/pkg if casing drifts further — keep `require` paths consistent with the actual file.
- All data paths (`data/json/`, `config.json`, `log.txt`) are relative to the process CWD, so run from the repo root.
- Logging goes through `src/logging.js` (console + `log.txt`, controlled by `File Logging` config), not bare `console.log`.
- Most server modules use `exports.x = ...` and refer to sibling exports via `this.x`.
