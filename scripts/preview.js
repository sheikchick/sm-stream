/**
 * Runs a second copy of the app at http://127.0.0.1:5001 (or $PORT) for checking page changes
 * while the live one keeps running.
 *
 * It runs from .preview/, which gets a fresh copy of config.json and data/ on every start, so
 * nothing saved in the preview reaches the live data or overlays. In this mode the server skips
 * OBS, the Slippi watcher and remote access (see global.preview in src/server.js).
 *
 * Options:
 *   --lan              listen on every network interface, so other devices (the player tablets) can
 *                      reach the preview. Logins and tablet pairing apply to them as on the live app.
 *   --slippi <folder>  watch this folder for replays (file reading, never Realtime), for testing set
 *                      tracking and start.gg reporting. Never point it at the live replay folder:
 *                      both copies would score and report the same games. See scripts/feedReplay.js.
 *
 * A dev tool: kept out of src/ so `npm run package` doesn't bundle it.
 */
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const root = path.join(__dirname, "..");
const dir = path.join(root, ".preview");

const args = process.argv.slice(2);
const lan = args.includes("--lan");
const slippiIndex = args.indexOf("--slippi");
const slippiDir = slippiIndex >= 0 ? args[slippiIndex + 1] : null;
if (slippiIndex >= 0 && (!slippiDir || slippiDir.startsWith("--"))) {
    console.error("--slippi needs a folder: npm run preview -- --slippi <folder>");
    process.exit(1);
}

fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir);
// Without one the preview server creates it from src/config.default.json
if (fs.existsSync(path.join(root, "config.json"))) {
    fs.cpSync(path.join(root, "config.json"), path.join(dir, "config.json"));
}
// Keep modification times: Set History lists tournaments by when their file last changed
fs.cpSync(path.join(root, "data"), path.join(dir, "data"), { recursive: true, preserveTimestamps: true });

if (slippiDir) {
    const folder = path.resolve(slippiDir);
    fs.mkdirSync(folder, { recursive: true });
    const configPath = path.join(dir, "config.json");
    const config = fs.existsSync(configPath)
        ? JSON.parse(fs.readFileSync(configPath, "utf8"))
        : JSON.parse(fs.readFileSync(path.join(root, "src", "config.default.json"), "utf8"));
    const slippi = config["Slippi"] ?? (config["Slippi"] = {});
    slippi["Realtime"] = "false";
    slippi["File Reading"] = { ...(slippi["File Reading"] ?? {}), "Directory": folder };
    delete slippi["Directory"]; // the old layout's folder, which migrate would otherwise move back
    fs.writeFileSync(configPath, JSON.stringify(config));
}

const server = spawn(process.execPath, [path.join(root, "src", "server.js")], {
    cwd: dir,
    stdio: "inherit",
    env: {
        ...process.env,
        SM_STREAM_PREVIEW: "1",
        PORT: process.env.PORT || "5001",
        ...(lan ? { SM_STREAM_PREVIEW_LAN: "1" } : {}),
        ...(slippiDir ? { SM_STREAM_PREVIEW_SLIPPI: "1" } : {}),
    },
});
server.on("exit", (code) => process.exit(code ?? 0));
