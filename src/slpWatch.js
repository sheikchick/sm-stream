const chokidar = require("chokidar");
const processSlp = require("./slpprocess");
const { changeScene } = require("./obs");
const logging = require("./logging");
const { compareDirectory } = require("./data")
const { delayPromiseStart } = require('./util');
const e = require("express");

const ignoredRegex = /^[/\w\.-]+(?<!\.slp)$/;
const pending = 'pending';

// Per-file states in `games`. A file is only processed while "running".
const STARTING = 'starting'; // gameStart() in progress
const RUNNING = 'running';   // game detected, gameMid()/gameEnd() active
const ENDED = 'ended';       // gameEnd() handled; later writes to this file are ignored

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A running game whose replay hasn't changed for this long has stopped being written: the console was
// reset or lost its connection, so no game end will come. Melee writes no frames while paused either,
// so this only clears global.gameInProgress (Update then stops treating a game as on); the game itself
// stays tracked and turns it back on if its replay grows again.
const STALE_MS = 15000;

// After a watcher error (folder deleted or renamed, drive unplugged, no permission), watch again this often
const RETRY_DELAY = 10000;

let watcher;
let staleTimer;
let retryTimer;
let failing = false; // the watcher has failed and hasn't worked since: log the failure once

/**
 * Search for .slp file changes in a directory and track their data
 * @param {string} dir  Directory to search in
 */
exports.watch = (dir) => {
    logging.log(`Searching for files in '${dir}'`)
    compareDirectory(dir).then(({ directoryStatus, rootSlpPath }) => {
        if (directoryStatus === 1) {
            logging.log(`Valid Slippi directory: '${dir}'`)
        } else if (rootSlpPath) {
            logging.warn(`Invalid Slippi directory, make sure it is set to the correct folder: '${dir}'`)
        }
        // no rootSlpPath: Slippi Launcher settings could not be read, compareDirectory already warned
    })
    startWatching(dir, {});
};

/**
 * (Re)start the watcher. `games` is every file seen so far: a retry after an error passes the same
 * object on, so a game being played carries on instead of being taken for a new one.
 */
const startWatching = (dir, games) => {
    watcher?.close();
    clearInterval(staleTimer);
    clearTimeout(retryTimer);
    if (Object.keys(games).length === 0) {
        failing = false; // a new folder (exports.watch), not a retry
    }
    retryTimer = null;
    const current = chokidar.watch(dir, {
        ignored: ignoredRegex,
        depth: 0,
        persistent: true,
        usePolling: true,
        ignoreInitial: true,
    });
    watcher = current;

    // Without a listener, a watcher error would stop the whole app. Retry until watching works again;
    // one retry at a time, and none once the watcher has been replaced (config saved meanwhile).
    current.on("error", (e) => {
        if (retryTimer || watcher !== current) {
            return;
        }
        if (!failing) {
            failing = true;
            logging.error(`Slippi folder watcher failed (${e?.code || e?.message || e}), retrying every ${RETRY_DELAY / 1000}s: '${dir}'`, false);
        }
        retryTimer = setTimeout(() => {
            retryTimer = null;
            if (watcher === current) {
                startWatching(dir, games);
            }
        }, RETRY_DELAY);
    });

    // A retried watcher that has gone RETRY_DELAY without an error is working again
    if (failing) {
        const recovered = setTimeout(() => {
            if (failing && watcher === current && !retryTimer) {
                failing = false;
                logging.log(`Watching the Slippi folder again: '${dir}'`);
            }
        }, RETRY_DELAY);
        current.on("error", () => clearTimeout(recovered));
    }

    staleTimer = setInterval(() => {
        if (!global.gameInProgress) {
            return;
        }
        const now = Date.now();
        const running = Object.values(games).filter((g) => g.state === RUNNING);
        if (running.length && running.every((g) => now - g.lastChange > STALE_MS)) {
            global.gameInProgress = false;
            logging.warn(`No new replay data for ${STALE_MS / 1000}s: treating the game as stopped (console reset, disconnected or paused?)`);
        }
    }, 5000);

    watcher.on("change", (path) => {
        const gameObj = games[path];

        if (!gameObj) {
            // Slippi creates the file before the game-start block is written, so the first change
            // events can arrive while the file is still incomplete. gameStart() resolves to null in
            // that case; forgetting the file means the next change event simply tries again.
            games[path] = { state: STARTING };
            processSlp.gameStart(path)
                .then((started) => {
                    if (!started) {
                        logging.debugLog(`File not ready yet, waiting for game start: ${path}`);
                        delete games[path];
                        return;
                    }
                    logging.log(`New file at: ${path}`);
                    global.gameInProgress = true;
                    games[path] = { ...started, state: RUNNING, lastUpdate: Promise.resolve(), lastChange: Date.now() };
                })
                .catch((err) => {
                    logging.error(`Failed to process game start for ${path} - ${err}`);
                    delete games[path];
                });
            return;
        }

        // Still starting, or already finished: a finished file can receive one more write
        // (Slippi finalising it), which must not be treated as a new game.
        if (gameObj.state !== RUNNING) {
            return;
        }
        gameObj.lastChange = Date.now();
        if (!global.gameInProgress) {
            global.gameInProgress = true;
            logging.log(`Replay data again: ${path}`);
        }

        // Rarely, gameEnd may be true on the second last onChange, as well as the last.
        // Setting the state to ENDED immediately avoids giving GROM 2 for 1 on wins.
        if (gameObj.game.getGameEnd()) {
            logging.log(`Game over: ${path}`);
            gameObj.state = ENDED;
            gameObj.lastUpdate
                .then(() => processSlp.gameEnd(gameObj))
                .catch((err) => logging.error(`Failed to process game end for ${path} - ${err}`))
                .finally(() => {
                    // Keep a small marker (not the parsed game) so later writes are ignored.
                    games[path] = { state: ENDED };
                });
            return;
        }

        // We want to check for gameStart and gameEnd as often as possible, but if we're mid game we only want
        // to process gameMid() every so often; i.e. we want to process gameMid() based on how much time has 
        // passed since the last time we processed gameMid(), rather than every time we reach this line of
        // watcher.on("change").
        // Instead of lastUpdate.then(gameMid), we want to further delay
        // the gameMid() call with setTimeout(), but since lastUpdate could itself be an unfinished gameMid()
        // execution, we would quickly end up with multiple queued gameMid() calls that would all need to 
        // complete one at a time, delaying the eventual gameEnd() call.
        // So unlike usual where we would do lastUpdate = lastUpdate.then(gameMid_delayed), we don't even want to
        // queue the next gameMid_delayed() in the first place if lastUpdate is not complete.
        
        // lastUpdate never rejects (errors are caught below), so this race cannot reject either.
        Promise.race([gameObj.lastUpdate, pending]).then((promise) => {
            if (promise !== pending && gameObj.state === RUNNING) {
                gameObj.lastUpdate = delay(500)
                    .then(() => processSlp.gameMid(gameObj))
                    .catch((err) => logging.error(`Failed to process mid-game update for ${path} - ${err}`));
            }
        });
    });
};