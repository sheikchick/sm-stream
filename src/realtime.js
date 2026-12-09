const {
    SlippiGame, SlpStream, SlpStreamEvent, SlpParser, SlpParserEvent, Command,
    DolphinConnection, ConsoleConnection, ConnectionEvent, ConnectionStatus
} = require("@slippi/slippi-js");
const processSlp = require("./slpprocess.js");
const logging = require("./logging.js");

/*
 * Realtime: read games from a live connection to Dolphin or a console, instead of watching the replay
 * folder (slpwatch.js; only one of the two runs, see startSlippi in config.js). Each game is handed to
 * slpprocess.js exactly as a replay file would be:
 * - gameStart gets a SlippiGame of the game so far;
 * - gameMid gets the game's SlpParser, fed as the data arrives (gameMid only needs getLatestFrame()):
 *   re-reading the whole game every 500ms would take too long late in a game;
 * - gameEnd gets a SlippiGame of the whole game, so isValidGame and the winner checks run unchanged.
 * The bytes received for a game are kept and wrapped as a .slp file for those SlippiGames.
 */

const DOLPHIN = "dolphin";
const CONSOLE = "console";
// The values Slippi → Realtime Connection → Type can take (config.js keeps the setting to one of them)
exports.TYPES = [DOLPHIN, CONSOLE];

// While disconnected, try connecting again this often
const RETRY_DELAY = 10000;

// A running game with no new frames for this long clears global.gameInProgress (as in slpwatch.js)
const STALE_MS = 15000;

// gameMid runs at most this often
const MID_DELAY = 500;

// Per-game states. A game is only processed while "running".
const WAITING = 'waiting';   // data arriving, settings not complete yet (they are after the first frame)
const STARTING = 'starting'; // gameStart() in progress
const RUNNING = 'running';   // gameMid()/gameEnd() active
const ENDED = 'ended';       // gameEnd() handled, or the game was cut off

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// The start of a .slp file up to its raw data: {"raw":[$U#l then the data's length (UBJSON)
const SLP_HEADER = Buffer.from([0x7b, 0x55, 0x03, 0x72, 0x61, 0x77, 0x5b, 0x24, 0x55, 0x23, 0x6c]);

/** The data received for a game, as a .slp file SlippiGame can read (no metadata) */
const toSlp = (chunks) => {
    const raw = Buffer.concat(chunks);
    const length = Buffer.alloc(4);
    length.writeUInt32BE(raw.length);
    return Buffer.concat([SLP_HEADER, length, raw, Buffer.from([0x7d])]);
};

/** Tells a game apart from another: the same game sent again after a reconnect has the same key */
const gameKey = (settings) => JSON.stringify([
    settings?.randomSeed,
    settings?.stageId,
    (settings?.players ?? []).map((p) => [p.port, p.characterId, p.characterColor])
]);

let session = null;

/**
 * Connect and read games from the connection until stop()
 * @param {object} options  config.Slippi["Realtime Connection"]: Type (dolphin/console), Address, Port
 */
exports.start = (options = {}) => {
    exports.stop();
    const type = String(options["Type"] ?? "").trim().toLowerCase();
    const address = String(options["Address"] ?? "").trim();
    const port = Number(options["Port"]);
    if (type !== DOLPHIN && type !== CONSOLE) {
        logging.warn(`Realtime: Type must be "${DOLPHIN}" or "${CONSOLE}", not "${options["Type"]}". Not connecting.`);
        return;
    }
    if (!address || !Number.isInteger(port) || port < 1 || port > 65535) {
        logging.warn(`Realtime: invalid address or port ("${options["Address"]}", "${options["Port"]}"). Not connecting.`);
        return;
    }
    const s = {
        type, address, port,
        name: `${type === DOLPHIN ? "Dolphin" : "the console"} at ${address}:${port}`,
        connection: null,
        host: null,          // Dolphin's enet socket, closed on each retry
        retryTimer: null,
        connected: false,
        failing: false,      // the connection has failed and hasn't worked since: log the failure once
        reconnecting: false, // trying straight away after losing a working connection: log only how it went
        stopped: false,
        game: null,          // the game being received
        interrupted: null,   // a running game cut off by a disconnect, to carry on if it's sent again
    };
    session = s;
    s.staleTimer = setInterval(() => {
        const live = s.game;
        if (global.gameInProgress && live?.state === RUNNING && Date.now() - live.lastChange > STALE_MS) {
            global.gameInProgress = false;
            logging.warn(`Realtime: no new game data for ${STALE_MS / 1000}s: treating the game as stopped (console reset, disconnected or paused?)`);
        }
    }, 5000);
    logging.log(`Realtime: connecting to ${s.name}`);
    connect(s);
};

/** Disconnect and stop reading games (Realtime was turned off) */
exports.stop = () => {
    const s = session;
    if (!s) {
        return;
    }
    session = null;
    s.stopped = true;
    clearTimeout(s.retryTimer);
    clearInterval(s.staleTimer);
    closeConnection(s);
    s.stream?.destroy();
    if (s.game?.state === RUNNING) {
        global.gameInProgress = false;
    }
    logging.log(`Realtime: disconnected from ${s.name}`);
};

const connect = (s) => {
    if (s.stopped) {
        return;
    }
    // Retries are handled here for both types, so the console connection's own reconnecting is off
    const connection = s.type === DOLPHIN ? new DolphinConnection() : new ConsoleConnection({ autoReconnect: false });
    s.connection = connection;
    // A new stream for each connection: one cut off may have left half a message in the last one.
    // Each connection is sent the current game from its start (cursor 0).
    s.stream?.destroy();
    const stream = exports.createGameStream(s);
    s.stream = stream;
    connection.on(ConnectionEvent.DATA, (data) => {
        if (connection === s.connection) {
            stream.write(data);
        }
    });
    connection.on(ConnectionEvent.ERROR, (e) => logging.debugLog(`Realtime connection error - ${e?.message ?? e}`));
    connection.on(ConnectionEvent.STATUS_CHANGE, (status) => {
        if (connection === s.connection) {
            onStatus(s, status);
        }
    });
    if (s.type === DOLPHIN) {
        loadEnet();
        // DolphinConnection.connect() console.logs "Connecting to: <ip>:<port>" on every attempt,
        // outside logging.js. It does so before its first await, so muting console.log for just
        // this call hides that line and nothing else.
        const log = console.log;
        console.log = () => {};
        let connecting;
        try {
            connecting = connection.connect(s.address, s.port);
        } finally {
            console.log = log;
        }
        connecting
            .then(() => {
                // DolphinConnection.disconnect() leaves its enet socket open: keep it to close (private field)
                s.host = connection.peer?._host ?? null;
            })
            .catch((e) => {
                logging.debugLog(`Realtime connection error - ${e?.message ?? e}`);
                onStatus(s, ConnectionStatus.DISCONNECTED);
            });
    } else {
        connection.connect(s.address, s.port);
    }
};

/**
 * Detach the connection now and close it on the next tick. A disconnect can be reported from inside
 * enet's event loop (Dolphin sends "dolphin_closed" when it closes): destroying the host there frees
 * the event enet is still reading, which throws.
 */
const closeConnection = (s) => {
    const { connection, host } = s;
    s.connection = null;
    s.host = null;
    if (!connection && !host) {
        return;
    }
    setImmediate(() => {
        try {
            connection?.disconnect();
        } catch (e) {
            logging.debugLog(`Realtime: error while disconnecting - ${e?.message ?? e}`);
        }
        try {
            host?.destroy();
        } catch (e) {
            logging.debugLog(`Realtime: error while closing the connection - ${e?.message ?? e}`);
        }
    });
};

let enetLoaded = false;

/**
 * Load enet (which DolphinConnection loads itself on connecting) and remove the uncaughtException
 * listener its emscripten build adds: that listener rethrows every error, so any error anywhere in
 * the app would crash it instead of reaching server.js's handler, which logs it and keeps running.
 */
const loadEnet = () => {
    if (enetLoaded) {
        return;
    }
    enetLoaded = true;
    const before = new Set(process.listeners('uncaughtException'));
    require("enet");
    for (const listener of process.listeners('uncaughtException')) {
        if (!before.has(listener)) {
            process.removeListener('uncaughtException', listener);
        }
    }
};

const onStatus = (s, status) => {
    if (s.stopped) {
        return;
    }
    if (status === ConnectionStatus.CONNECTED) {
        if (!s.connected) {
            s.connected = true;
            s.failing = false;
            if (s.reconnecting) {
                s.reconnecting = false;
                // Dolphin drops the connection whenever emulation stops: that's what this was
                logging.log(s.type === DOLPHIN
                    ? `Realtime: emulation stopped, reconnected to ${s.name}`
                    : `Realtime: reconnected to ${s.name}`);
            } else {
                logging.log(`Realtime: connected to ${s.name}`);
            }
        }
        return;
    }
    if (status !== ConnectionStatus.DISCONNECTED || s.retryTimer) {
        return;
    }
    // After losing a working connection, try once straight away before retrying every RETRY_DELAY:
    // Dolphin drops the connection whenever emulation stops, and accepts a new one at once
    let retryNow = false;
    if (s.connected) {
        s.connected = false;
        // Nothing is logged unless reconnecting straight away fails (below)
        s.reconnecting = true;
        retryNow = true;
        const live = s.game;
        if (live?.state === RUNNING) {
            // Carry the game on if it's sent again from its start after reconnecting
            s.interrupted = live;
            global.gameInProgress = false;
        }
    } else if (s.reconnecting) {
        // Reconnecting straight away failed: Dolphin was closed, not just emulation stopped.
        // Not "couldn't connect" after this, as this message already says what happened.
        s.reconnecting = false;
        s.failing = true;
        const reason = s.type === DOLPHIN ? "emulation stopped or Dolphin closed" : "console turned off or network dropped";
        logging.warn(`Realtime: disconnected from ${s.name} (${reason}), reconnecting every ${RETRY_DELAY / 1000}s`);
    } else if (!s.failing) {
        s.failing = true;
        logging.warn(`Realtime: couldn't connect to ${s.name}, retrying every ${RETRY_DELAY / 1000}s. Is it running, and are Type, Address and Port right?`);
    }
    closeConnection(s);
    const retry = () => {
        s.retryTimer = null;
        connect(s);
    };
    // setImmediate runs after closeConnection's, so the old connection is closed first.
    // stop() can't cancel it, but connect() does nothing once stopped.
    s.retryTimer = retryNow ? setImmediate(retry) : setTimeout(retry, RETRY_DELAY);
};

/**
 * A stream of Slippi data, handing each game in it to slpprocess.js. Exported so the game handling
 * can be tested without a connection, by writing a replay's raw data to it.
 * @param {object} s  holds the game being received (s.game) and an interrupted one (s.interrupted)
 */
exports.createGameStream = (s) => {
    // suppressErrors: a command that can't be parsed is skipped, not thrown
    const stream = new SlpStream({ suppressErrors: true });
    stream.on(SlpStreamEvent.RAW, ({ command, payload }) => {
        if (command === Command.MESSAGE_SIZES) {
            newGame(s);
        }
        s.game?.chunks.push(payload);
    });
    stream.on(SlpStreamEvent.COMMAND, ({ command, payload }) => {
        const live = s.game;
        if (!live || command === Command.MESSAGE_SIZES) {
            return;
        }
        live.parser.handleCommand(command, payload);
        if (command === Command.POST_FRAME_UPDATE) {
            onFrame(live);
        }
    });
    stream.on("error", (e) => logging.error(`Realtime: couldn't read the game data - ${e?.message ?? e}`));
    return stream;
};

/** A new game's data starts (its message sizes come first) */
const newGame = (s) => {
    const previous = s.game;
    if (previous?.state === RUNNING && previous !== s.interrupted) {
        // No game end came for it (e.g. the console was reset): it isn't scored
        previous.state = ENDED;
        global.gameInProgress = false;
        logging.warn("Realtime: a new game started before the last one ended: the last one isn't scored");
    }
    const parser = new SlpParser();
    const live = { chunks: [], parser, state: WAITING, lastChange: Date.now(), lastUpdate: Promise.resolve(), midPending: false };
    parser.on(SlpParserEvent.SETTINGS, (settings) => startGame(s, live, settings));
    parser.on(SlpParserEvent.END, () => endGame(live));
    s.game = live;
};

/** The game's settings are complete (after its first frame) */
const startGame = (s, live, settings) => {
    const key = gameKey(settings);
    const interrupted = s.interrupted;
    s.interrupted = null;
    if (interrupted && interrupted.key === key && interrupted.state === RUNNING) {
        // The same game sent again from its start after a reconnect: carry on with it instead of
        // starting it again (which could start a new set and move the VOD start)
        interrupted.state = ENDED;
        Object.assign(live, { key, gameObj: { ...interrupted.gameObj, game: live.parser }, state: RUNNING });
        global.gameInProgress = true;
        logging.log("Realtime: carrying on with the game after reconnecting");
        return;
    }
    if (interrupted?.state === RUNNING) {
        interrupted.state = ENDED;
        logging.warn("Realtime: the game cut off by the disconnect didn't come back: it isn't scored");
    }
    live.key = key;
    live.state = STARTING;
    processSlp.gameStart(new SlippiGame(toSlp(live.chunks), { processOnTheFly: true }))
        .then((started) => {
            if (!started) {
                live.state = ENDED;
                logging.warn("Realtime: couldn't read the game's settings: it isn't tracked");
                return;
            }
            logging.log("Realtime: new game");
            live.gameObj = { ...started, game: live.parser };
            live.state = RUNNING;
            live.lastChange = Date.now();
            global.gameInProgress = true;
            if (live.endPending) {
                endGame(live);
            }
        })
        .catch((err) => {
            live.state = ENDED;
            logging.error(`Realtime: failed to process game start - ${err}`);
        });
};

/** A frame arrived: run gameMid (Sheik/Zelda transforms), at most every MID_DELAY ms, one at a time */
const onFrame = (live) => {
    live.lastChange = Date.now();
    if (live.state !== RUNNING) {
        return;
    }
    if (!global.gameInProgress) {
        global.gameInProgress = true;
        logging.log("Realtime: game data again");
    }
    if (live.midPending) {
        return;
    }
    live.midPending = true;
    // lastUpdate never rejects (errors are caught), so gameEnd can always wait for it
    live.lastUpdate = delay(MID_DELAY)
        .then(() => live.state === RUNNING && processSlp.gameMid(live.gameObj))
        .catch((err) => logging.error(`Realtime: failed to process mid-game update - ${err}`))
        .finally(() => {
            live.midPending = false;
        });
};

const endGame = (live) => {
    if (live.state === STARTING) {
        // Ended while gameStart was still running (e.g. an instant quit-out): end it after
        live.endPending = true;
        return;
    }
    if (live.state !== RUNNING) {
        return;
    }
    live.state = ENDED;
    logging.log("Realtime: game over");
    live.lastUpdate
        .then(() => processSlp.gameEnd({ ...live.gameObj, game: new SlippiGame(toSlp(live.chunks)) }))
        .catch((err) => logging.error(`Realtime: failed to process game end - ${err}`))
        .finally(() => {
            // The game is done with: free its data
            live.chunks = [];
        });
};
