const fs = require("fs/promises");
const path = require("path");
const logging = require("./logging.js");
const { loadObs } = require("./obs.js");
const { watch } = require("./slpwatch.js");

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

/** Bring an older config.json up to date. Returns true if anything changed. */
const migrate = (config) => {
    const before = JSON.stringify(config);
    // Empty means remote access is off (see auth.js)
    if (config?.["Web"]) config["Web"] = insertAfter(config["Web"], "Port", "Remote password", "");
    // The Melee page's Swap all button was removed, and with it the setting that hid it
    if (config?.["Web"]) delete config["Web"]["Hide 'Swap All'"];
    migrateOutput(config);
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
    const dir = global.config["Slippi"]["Directory"]
    const ws = { ...global.config["OBS"]["Websocket"] }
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
            if(dir !== data['Slippi']['Directory']) {
                watch(data['Slippi']['Directory']);
            }
        })
        .catch((e) => {
            logging.error("Error writing config - " + e)
            throw e
        });
}