const { readData, MELEE } = require("./data.js");

const OBSWebSocket = require('obs-websocket-js').default;
const logging = require("./logging.js");


const RECONNECT_DELAY = 10000;

// Each loadObs() call starts a new connection attempt; anything belonging to an older attempt
// (its socket, its close handler, its retry timer) is dropped so it cannot interfere.
let attempt = 0;
let socket = null;
let reconnectTimer = null;

/**
 * Connect to OBS with the websocket settings in config, replacing any existing connection.
 * Keeps retrying every RECONNECT_DELAY ms while OBS is unreachable or after it disconnects.
 */
exports.loadObs = async () => {
    const current = ++attempt;
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    await unloadObs();
    return connect(current, true);
};

const connect = async (current, firstTry) => {
    const wsSettings = config["OBS"]["Websocket"];

    //defaults
    const host = wsSettings["Host"] || "127.0.0.1";
    const port = wsSettings["Port"] || "4455";
    // OBS with authentication turned off needs no password
    const pass = wsSettings["Password"] || undefined;

    const _obs = new OBSWebSocket();
    socket = _obs;
    if (firstTry) {
        logging.log(`Connecting to OBS at ${host}:${port}`)
    }
    try {
        await _obs.connect(`ws://${host}:${port}`, pass);
    } catch (e) {
        if (current === attempt) {
            if (firstTry) {
                logging.error(`Failed to connect to OBS (${e.message || e.code}), retrying every ${RECONNECT_DELAY / 1000}s...`, false);
            }
            scheduleReconnect(current);
        }
        return;
    }
    if (current !== attempt) {
        // settings changed while connecting
        _obs.disconnect();
        return;
    }
    logging.log("OBS WebSocket connected");
    global.obs = _obs;
    _obs.on("ConnectionClosed", () => {
        if (current !== attempt) {
            return;
        }
        logging.warn(`OBS WebSocket disconnected, retrying every ${RECONNECT_DELAY / 1000}s...`);
        global.obs = null;
        scheduleReconnect(current);
    });
    /*if (browserTransition) {
        return refreshBrowserTransition(browserTransition);
    }*/
};

const scheduleReconnect = (current) => {
    if (reconnectTimer) {
        return;
    }
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (current === attempt) {
            connect(current, false);
        }
    }, RECONNECT_DELAY);
};


/**
 * If using an obs browser transition served from /static, if OBS is launched before the server
 * (which at the time of writing must be the case since OBS connection is only attempted at server
 * startup) then the browser source cannot load correctly.
 * This function essentially makes OBS refresh the browser source, now that the server is running.
 */
const refreshBrowserTransition = async (configTransition) => {
    const { transitions } = await obs.call('GetSceneTransitionList');
    const transition = transitions
        .find(({ transitionName, transitionKind }) => transitionName === configTransition &&
            transitionKind === 'browserTransition');

    if (transition) {
        const { transitionName } = transition;
        await obs.call('SetCurrentSceneTransition', { transitionName });

        // Ensure "shutdown source when not visible" is ticked.
        await obs.call('SetCurrentSceneTransitionSettings', {
            transitionSettings: {
                audio_fade_style: 0,
                css: '',
                duration: 500,
                fps: 60,
                fps_custom: true,
                restart_when_active: false,
                shutdown: true,
                tp_type: 1,
                transition_point_ms: 350
            }
        });

        await obs.call('SetCurrentSceneTransition', { transitionName: 'Cut' });
        // OBS won't shut down the browser transition if switched back to too soon.
        return new Promise((resolve, reject) => {
            setTimeout(() => {
                obs.call('SetCurrentSceneTransition', { transitionName })
                    .then(resolve)
                    .catch(reject);
            }, 1000);
        });
    }
};

const unloadObs = async () => {
    const old = socket;
    socket = null;
    global.obs = null;
    if (old) {
        await old.disconnect().catch(() => { });
        logging.log('OBS WebSocket unloaded');
    }
};

/**
 * change obs scene using obs-websocket, if "Auto-swap scenes" is on.
 * A handwarmers game (global.handwarmers) gets no automatic swaps, except the ones from marking or
 * unmarking it (`handwarmersSwap`), which need "Swap scenes on handwarmers" as well.
 * @param {string} sceneName
 * @param {{ handwarmersSwap?: boolean }} [options]
 */
exports.changeScene = (() => {
    const setCurrentProgramScene = 'SetCurrentProgramScene';
    return async (sceneName, { handwarmersSwap = false } = {}) => {
        const scenes = config["OBS"]["Scenes"];
        if (scenes["Auto-swap scenes"] !== "true") {
            return;
        }
        if (handwarmersSwap ? scenes["Swap scenes on handwarmers"] !== "true" : global.handwarmers) {
            return;
        }
        // A crews game ignores the Melee page's Friendlies setting
        const crews = global.gameMode === "crews";
        readData(MELEE).then((info) => {
            if (crews || info.round !== "Friendlies" || scenes["Swap scenes on friendlies"] === "true") {
                return obs?.call(setCurrentProgramScene, { sceneName })
                    .then(() => {
                        logging.log(`Changed scene to ${sceneName}.`);
                    }).catch(() => {
                    });
            }
        });
    }
})();

/**
 * get the timecode (in ms since start) of the current recording if it is in progress
 * @param {string} scene 
 * @returns {Promise} resolves to a boolean indicating whether scene was changed.
 */
exports.getTimecode = async () => {
    const getRecordStatus = 'GetRecordStatus';
    return obs?.call(getRecordStatus)
        .then((f) => {
            return f.outputDuration;
        }).catch((e) => {
            logging.error(`Error in getTimecode() - ${e}`)
            return false
        });
};

/**
 * get the timecode (in ms since start) of the current recording if it is in progress
 * @param {string} scene 
 * @returns {Promise} resolves to a boolean indicating whether scene was changed.
 */
exports.getDirectory = async () => {
    const getRecordDirectory = 'GetRecordDirectory';
    return obs?.call(getRecordDirectory)
        .then((f) => {
            return f.recordDirectory;
        }).catch((e) => {
            logging.error(`Error in getDirectory() - ${e}`)
            return false
        });
};