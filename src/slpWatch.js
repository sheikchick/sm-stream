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

let watcher;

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

    watcher?.close();
    watcher = chokidar.watch(dir, {
        ignored: ignoredRegex,
        depth: 0,
        persistent: true,
        usePolling: true,
        ignoreInitial: true,
    });

    const games = {};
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
                    games[path] = { ...started, state: RUNNING, lastUpdate: Promise.resolve() };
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