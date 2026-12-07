/**
 * Runs a second copy of the app at http://127.0.0.1:5001 (or $PORT) for checking page changes
 * while the live one keeps running.
 *
 * It runs from .preview/, which gets a fresh copy of config.json and data/ on every start, so
 * nothing saved in the preview reaches the live data or overlays. In this mode the server skips
 * OBS, the Slippi watcher and remote access (see global.preview in src/server.js).
 *
 * A dev tool: kept out of src/ so `npm run package` doesn't bundle it.
 */
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const root = path.join(__dirname, "..");
const dir = path.join(root, ".preview");

fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir);
// Without one the preview server creates it from src/config.default.json
if (fs.existsSync(path.join(root, "config.json"))) {
    fs.cpSync(path.join(root, "config.json"), path.join(dir, "config.json"));
}
// Keep modification times: Set History lists tournaments by when their file last changed
fs.cpSync(path.join(root, "data"), path.join(dir, "data"), { recursive: true, preserveTimestamps: true });

const server = spawn(process.execPath, [path.join(root, "src", "server.js")], {
    cwd: dir,
    stdio: "inherit",
    env: { ...process.env, SM_STREAM_PREVIEW: "1", PORT: process.env.PORT || "5001" },
});
server.on("exit", (code) => process.exit(code ?? 0));
