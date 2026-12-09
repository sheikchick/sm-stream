const fs = require("fs/promises");
const path = require("path");
const logging = require("./logging.js");
const { loadObs } = require("./obs.js");
const slpWatch = require("./slpwatch.js");
const realtime = require("./realtime.js");

const configPath = './config.json';
const FORMAT = "utf8";

// Keys moved into OBS.Output (older configs had OBS.VODs, with 'Auto-record', and OBS['Clip Length'])
const MOVED_TO_OUTPUT = ["VODs", "Clip Length", "Auto-output clips"];

/** Insert `key: value` after `afterKey` (or at the end) if `key` is missing; the settings page keeps key order */
const insertAfter = (obj, afterKey, key, value) => {
    if (key in obj) return obj;
    const entries = Object.entries(obj);
    const i = entries.findIndex(([k]) => k === afterKey);
    entries.splice(i < 0 ? entries.length : i + 1, 0, [key, value]);
    return Object.fromEntries(entries);
};

/** Rename `from` to `to` in place (the settings page keeps key order); a value already under `to` wins */
const renameKey = (obj, from, to) => {
    if (!(from in obj)) return obj;
    return Object.fromEntries(Object.entries(obj)
        .filter(([k]) => !(k === to && from in obj))
        .map(([k, v]) => k === from ? [to, obj[to] ?? v] : [k, v]));
};

/** Bring an older config.json up to date. Returns true if anything changed. */
const migrate = (config) => {
    const before = JSON.stringify(config);
    // Empty means remote access is off (see auth.js)
    if (config?.["Web"]) config["Web"] = insertAfter(config["Web"], "Port", "Remote password", "");
    // The Melee page's Swap all button was removed, and with it the setting that hid it
    if (config?.["Web"]) delete config["Web"]["Hide 'Swap All'"];
    migrateOutput(config);
    migrateSlippi(config);
    // Was "Auto-swap Scenes", which obs.js never matched, so scenes were never swapped
    if (config?.["OBS"]?.["Scenes"]) config["OBS"]["Scenes"] = renameKey(config["OBS"]["Scenes"], "Auto-swap Scenes", "Auto-swap scenes");
    // Marking a game as handwarmers (or unmarking it) swaps to the Game end (or Game) scene
    if (config?.["OBS"]?.["Scenes"]) config["OBS"]["Scenes"] = insertAfter(config["OBS"]["Scenes"], "Swap scenes on friendlies", "Swap scenes on handwarmers", "true");
    // Each game of a set is reported to start.gg as it ends (only with "Auto-submit sets" on)
    if (config?.["start.gg"]) config["start.gg"] = insertAfter(config["start.gg"], "Auto-submit sets", "Report games in progress", "false");
    // The stream sets are put on when marked in progress, in tournaments with no stream chosen (streams.js)
    if (config?.["start.gg"]) config["start.gg"] = insertAfter(config["start.gg"], "Report games in progress", "Preferred stream", "");
    return JSON.stringify(config) !== before;
};

const migrateOutput = (config) => {
    const obs = config?.["OBS"];
    if (!obs) return;
    const current = obs["Output"] ?? {};
    const vods = obs["VODs"] ?? {};
    // The settings page shows keys in object order, so build them in the order they should appear
    const output = {
        "Output path": current["Output path"] ?? vods["Output path"] ?? "",
        "Auto-output VODs": current["Auto-output VODs"] ?? vods["Auto-output VODs"] ?? vods["Auto-record"] ?? "false",
        "Auto-output clips": current["Auto-output clips"] ?? obs["Auto-output clips"] ?? "true",
        "Clip Length": current["Clip Length"] ?? obs["Clip Length"] ?? "30",
        ...current,
    };
    // Output takes the place of the first old key it replaces
    const entries = [];
    for (const [key, value] of Object.entries(obs)) {
        if (key === "Output" || MOVED_TO_OUTPUT.includes(key)) {
            if (!entries.some(([k]) => k === "Output")) entries.push(["Output", output]);
        } else {
            entries.push([key, value]);
        }
    }
    if (!entries.some(([k]) => k === "Output")) entries.push(["Output", output]);
    config["OBS"] = Object.fromEntries(entries);
};

/**
 * Slippi's folder settings moved into "File Reading", beside the "Realtime Connection" used when the
 * "Realtime" switch is on. Built in display order: the switches show above the two groups anyway.
 */
const migrateSlippi = (config) => {
    const slippi = config?.["Slippi"];
    if (!slippi) return;
    const { "Directory": directory, "Spectator Directory": spectator, ...rest } = slippi;
    const fileReading = slippi["File Reading"] ?? {};
    const connection = slippi["Realtime Connection"] ?? {};
    config["Slippi"] = {
        "Realtime": slippi["Realtime"] ?? "false",
        "Debug Mode": slippi["Debug Mode"] ?? "false",
        ...rest,
        "File Reading": {
            "Directory": fileReading["Directory"] ?? directory ?? "",
            "Spectator Directory": fileReading["Spectator Directory"] ?? spectator ?? "",
            ...fileReading,
        },
        "Realtime Connection": {
            "Type": connection["Type"] ?? "dolphin",
            "Address": connection["Address"] ?? "127.0.0.1",
            "Port": connection["Port"] ?? "51441",
            ...connection,
        },
    };
    fixRealtimeType(config);
};

/**
 * Keep Slippi → Realtime Connection → Type to one of realtime.TYPES (the Settings page shows it as a
 * list). A hand-typed value in another case or with spaces is kept as that type; anything else is dolphin.
 */
const fixRealtimeType = (config) => {
    const connection = config?.["Slippi"]?.["Realtime Connection"];
    if (!connection) return;
    const type = String(connection["Type"] ?? "").trim().toLowerCase();
    connection["Type"] = realtime.TYPES.includes(type) ? type : realtime.TYPES[0];
};

/** What Slippi games are read from: the replay folder, or a live connection when "Realtime" is on */
const slippiSource = (config) => {
    const slippi = config["Slippi"];
    return slippi["Realtime"] === "true"
        ? { realtime: true, ...slippi["Realtime Connection"] }
        : { realtime: false, directory: slippi["File Reading"]["Directory"] };
};

/** Start reading Slippi games from the configured source, stopping the other one (only one runs at a time) */
exports.startSlippi = () => {
    const source = slippiSource(global.config);
    if (source.realtime) {
        slpWatch.stop();
        realtime.start(source);
    } else {
        realtime.stop();
        slpWatch.watch(source.directory);
    }
};

/** Read config.json, creating it from the bundled defaults if it doesn't exist (it isn't tracked in git) */
const readOrCreate = () => fs.readFile(configPath).catch(async (e) => {
    if (e.code !== "ENOENT") throw e;
    await fs.copyFile(path.join(__dirname, "config.default.json"), configPath);
    logging.log("No config.json found - created one with the default settings");
    return fs.readFile(configPath);
});

exports.read = (onConfigRead) => readOrCreate()
    .then(async (f) => {
        global.config = JSON.parse(f);
        if (migrate(global.config)) {
            await fs.writeFile(configPath, JSON.stringify(global.config), FORMAT);
            logging.log("Updated config.json to the current settings layout");
        }
        onConfigRead();
    });

exports.write = (data) => {
    // Read the old values before writing: /saveFilter passes the global config object itself
    const source = JSON.stringify(slippiSource(global.config))
    const ws = { ...global.config["OBS"]["Websocket"] }
    fixRealtimeType(data)
    return fs.writeFile(configPath, JSON.stringify(data), FORMAT)
        .then(() => {
            logging.log("Config updated")
            global.config = data;
            if (global.preview) {
                return; // no OBS or Slippi watcher to restart
            }
            if(ws["Host"] !== data["OBS"]["Websocket"]["Host"] 
                || ws["Port"] !== data["OBS"]["Websocket"]["Port"] 
                || ws["Password"] !== data["OBS"]["Websocket"]["Password"]) {
                loadObs()
            }
            if (source !== JSON.stringify(slippiSource(data))) {
                this.startSlippi();
            }
        })
        .catch((e) => {
            logging.error("Error writing config - " + e)
            throw e
        });
}