/**
 * Plays a recorded replay into a folder the way Dolphin writes one, for testing the Slippi watcher
 * with `npm run preview -- --slippi <folder>`:
 *
 *   node scripts/feedReplay.js <replay.slp> <folder> [seconds]
 *
 * The file is written in chunks over `seconds` (default 10), with the replay's length in its header
 * left at 0 until the end, as Dolphin does while a game is being played. A file copied in whole
 * isn't picked up: the watcher only follows changes to a file it has already seen.
 *
 * A dev tool: kept out of src/ so `npm run package` doesn't bundle it.
 */
const fs = require("fs");
const path = require("path");

const [source, folder, seconds = "10"] = process.argv.slice(2);
if (!source || !folder) {
    console.error("Usage: node scripts/feedReplay.js <replay.slp> <folder> [seconds]");
    process.exit(1);
}

// UBJSON header: {U\x03raw[$U#l followed by the raw element's length (int32, big-endian)
const LENGTH_OFFSET = 11;
const bytes = fs.readFileSync(source);
if (bytes.toString("latin1", 0, LENGTH_OFFSET) !== "{U\x03raw[$U#l") {
    console.error(`${source} doesn't look like a .slp replay`);
    process.exit(1);
}

const target = path.join(folder, `Game_feed_${new Date().toISOString().replace(/[-:.TZ]/g, "")}.slp`);
const CHUNKS = 40;
const pause = Math.max(50, Number(seconds) * 1000 / CHUNKS);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

(async () => {
    const fd = fs.openSync(target, "w");
    const header = Buffer.from(bytes.subarray(0, LENGTH_OFFSET + 4));
    header.writeInt32BE(0, LENGTH_OFFSET); // still being written
    fs.writeSync(fd, header);
    // Give the watcher time to see the new file before it starts changing
    await sleep(1000);
    const size = Math.ceil((bytes.length - header.length) / CHUNKS);
    for (let at = header.length; at < bytes.length; at += size) {
        fs.writeSync(fd, bytes, at, Math.min(size, bytes.length - at), at);
        await sleep(pause);
    }
    // The finished replay's length, as Dolphin writes it when the game ends
    fs.writeSync(fd, bytes, LENGTH_OFFSET, 4, LENGTH_OFFSET);
    fs.closeSync(fd);
    console.log(`Wrote ${target}`);
})();
