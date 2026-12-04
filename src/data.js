const path = require("path");
const os = require('os');
const { readFile, writeFile, rename, unlink } = require("fs/promises");
const logging = require("./logging");

exports.MELEE = 'melee.json';
exports.CREWS = 'crews.json';
exports.CURRENTSET = 'current-set.json';
exports.MATCHRESULT = 'match-result.json';
exports.DOLPHIN = 'dolphin.json';
exports.REPLAYQUEUE = 'replay-queue.json';
exports.TOP8 = 'top8.json';
exports.TOURNAMENTSETS = 'tournament-sets.json';

exports.DATAFILES = [
    this.MELEE,
    this.CREWS,
    this.CURRENTSET,
    this.MATCHRESULT,
    this.DOLPHIN,
    this.REPLAYQUEUE,
    this.TOP8,
    exports.TOURNAMENTSETS
];

exports.DIRECTORY = "data/json/";

const FORMAT = "utf8";

// Writes to each data file run one at a time, in order. Without this, a read-modify-write (e.g. gameMid
// setting characters) could interleave with another write (e.g. the UI's Update) and undo it.
const queues = {};
const enqueue = (file, task) => {
    const run = (queues[file] ?? Promise.resolve()).then(task);
    queues[file] = run.catch(() => { });
    return run;
};

const serialize = (file, data) => JSON.stringify(file === this.MELEE ? this.fixMeleeJSON(data) : data);

/**
 * Write via a temp file and rename, so overlays polling the file never see it empty or half-written.
 * On Windows the rename fails (EPERM) while anything has the file open, including this server sending
 * it to an overlay, so keep retrying for up to ~1.5s. Only then fall back to writing the file directly
 * (not atomic, but better than losing the write).
 */
const writeFileAtomic = async (filePath, text) => {
    const tmp = filePath + ".tmp";
    await writeFile(tmp, text, FORMAT);
    for (let attempt = 1; ; attempt++) {
        try {
            return await rename(tmp, filePath);
        } catch (e) {
            if (!["EPERM", "EACCES", "EBUSY"].includes(e.code)) {
                throw e;
            }
            if (attempt === 20) {
                await writeFile(filePath, text, FORMAT);
                await unlink(tmp).catch(() => { });
                return;
            }
            await new Promise((resolve) => setTimeout(resolve, Math.min(attempt * 10, 100)));
        }
    }
};

exports.writeData = async (file, data) => this.DATAFILES.includes(file) &&
    enqueue(file, () => writeFileAtomic(this.DIRECTORY + file, serialize(file, data)));

/**
 * Read a data file, change it and write it back, with no other write to that file in between.
 * @param {string} file         one of DATAFILES
 * @param {function} change     receives the current data and returns the new data (may modify it in place
 *                              and return it); returning undefined leaves the file untouched
 * @returns {Promise}           resolves to the data as written (or as read, if unchanged)
 */
exports.updateData = async (file, change) => {
    if (!this.DATAFILES.includes(file)) {
        throw new Error(`${file} is not a data file`);
    }
    return enqueue(file, async () => {
        const current = await this.readData(file);
        const next = await change(current);
        if (next === undefined) {
            return current;
        }
        await writeFileAtomic(this.DIRECTORY + file, serialize(file, next));
        return next;
    });
};

exports.readData = async (file) => this.DATAFILES.includes(file)
    ? readFile(this.DIRECTORY + file, FORMAT)
        .then((data) => JSON.parse(data))
        .catch((e) => {
            logging.error(`Failed to open ${file} - ${e}`)
            return {};
        })
        .then((json) => file === this.MELEE ? this.fixMeleeJSON(json) : json)
    : {};

/**
 * Replace one set in a tournament's tournament-sets.json
 * @param {*} data                      the set, in the shape slpprocess checkSetEnd writes
 * @param {number} index                position of the set in the file
 * @param {string} tournamentName       tournament name; made folder-safe the same way checkSetEnd does
 * @returns {Promise}                   rejects if the file is missing/unreadable, the index is out of range, or the write fails
 */
exports.updateTournament = async (data, index, tournamentName) => {
    const tournamentFolder = tournamentName ? String(tournamentName).replace(/[^a-z0-9]/gi, "-") : "default";
    const jsonFile = path.join(this.DIRECTORY, "tournaments", tournamentFolder, this.TOURNAMENTSETS);

    let sets;
    try {
        sets = JSON.parse(await readFile(jsonFile, FORMAT));
    } catch (e) {
        throw new Error(`Could not read ${jsonFile} - ${e.message}`);
    }
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0 || i >= sets.length) {
        throw new Error(`Set index ${index} is out of range for ${jsonFile} (${sets.length} sets)`);
    }
    sets[i] = data;
    await writeFile(jsonFile, JSON.stringify(sets), FORMAT);
    logging.log(`Modified match data "${data?.team1?.names?.[0]} vs ${data?.team2?.names?.[0]}" in /${tournamentFolder}/`);
};

/**
 * Check Slippi directory vs. what directory the program is pointing to.Returns
 * 0: Invalid directory
 * 1: Valid Spectator directory
 * 2: Valid Root directory
 */
exports.compareDirectory = (dir) => {
    return readFile(path.join(os.homedir(), "AppData", "Roaming", "Slippi Launcher", "Settings"))
        .then((readFile) => {
            var slippiSettings = JSON.parse(readFile)
            var ret = {
                "directoryStatus": 0,
                "rootSlpPath": slippiSettings.settings.rootSlpPath,
                "spectateSlpPath": slippiSettings.settings.spectateSlpPath
            }
            dir = dir.replaceAll("/", "\\")
            if (dir.startsWith(ret.spectateSlpPath) && (ret.rootSlpPath !== ret.spectateSlpPath)) {
                ret.directoryStatus = 1
                return ret
            }
            if ((slippiSettings.connections || []).some((c) => dir.startsWith(c.folderPath))) {
                ret.directoryStatus = 1
                return ret
            }
            if (dir.startsWith(ret.rootSlpPath))
                ret.directoryStatus = 1
            return ret
        })
        .catch((e) => {
            // Missing or unreadable Slippi Launcher settings must not stop the app from starting
            logging.warn(`Could not read Slippi Launcher settings to check the Slippi directory - ${e.message}`)
            return {
                "directoryStatus": 0,
                "rootSlpPath": null,
                "spectateSlpPath": null
            }
        })
}

exports.fixMeleeJSON = (info) => {
    let newInfo = {
        "team1": {
            "players": [
                {
                    "slug": info?.team1?.players?.[0]?.slug || "",
                    "name": info?.team1?.players?.[0]?.name || "Player 1",
                    "character": info?.team1?.players?.[0]?.character || "fox",
                    "colour": info?.team1?.players?.[0]?.colour || "red",
                    "prefix": info?.team1?.players?.[0]?.prefix || "",
                    "pronouns": info?.team1?.players?.[0]?.pronouns || "",
                    "country": info?.team1?.players?.[0]?.country || "EU",
                    "port": info?.team1?.players?.[0]?.port || 1
                },
                {
                    "slug": info?.team1?.players?.[1]?.slug || "",
                    "name": info?.team1?.players?.[1]?.name || "Player 4",
                    "character": info?.team1?.players?.[1]?.character || "falco",
                    "colour": info?.team1?.players?.[1]?.colour || "red",
                    "prefix": info?.team1?.players?.[1]?.prefix || "",
                    "pronouns": info?.team1?.players?.[1]?.pronouns || "",
                    "country": info?.team1?.players?.[1]?.country || "EU",
                    "port": info?.team1?.players?.[1]?.port || 2
                }
            ],
            "score": info?.team1?.score || 0,
        },
        "team2": {
            "players": [
                {
                    "slug": info?.team2?.players?.[0]?.slug || "",
                    "name": info?.team2?.players?.[0]?.name || "Player 2",
                    "character": info?.team2?.players?.[0]?.character || "sheik",
                    "colour": info?.team2?.players?.[0]?.colour || "blue",
                    "prefix": info?.team2?.players?.[0]?.prefix || "",
                    "pronouns": info?.team2?.players?.[0]?.pronouns || "",
                    "country": info?.team2?.players?.[0]?.country || "EU",
                    "port": info?.team2?.players?.[0]?.port || 1
                },
                {
                    "slug": info?.team2?.players?.[1]?.slug || "",
                    "name": info?.team2?.players?.[1]?.name || "Player 3",
                    "character": info?.team2?.players?.[1]?.character || "peach",
                    "colour": info?.team2?.players?.[1]?.colour || "blue",
                    "prefix": info?.team2?.players?.[1]?.prefix || "",
                    "pronouns": info?.team2?.players?.[1]?.pronouns || "",
                    "country": info?.team2?.players?.[1]?.country || "EU",
                    "port": info?.team2?.players?.[1]?.port || 2
                }
            ],
            "score": info?.team2?.score || 0
        },
        "casters": [
            {
                "name": info?.casters?.[0]?.name || "",
                "pronouns": info?.casters?.[0]?.pronouns || "",
            },
            {
                "name": info?.casters?.[1]?.name || "",
                "pronouns": info?.casters?.[1]?.pronouns || "",
            }
        ],
        "startgg": {
            "entrant1": {
                "id": info?.startgg?.entrant1?.id || "",
                "name": info?.startgg?.entrant1?.name || "",
                "score": info?.startgg?.entrant1?.score || ""
            },
            "entrant2": {
                "id": info?.startgg?.entrant2?.id || "",
                "name": info?.startgg?.entrant2?.name || "",
                "score": info?.startgg?.entrant2?.score || ""
            },
            "round": info?.startgg?.round || "",
            "setId": info?.startgg?.setId || "",
            "startggSwapped": info?.startgg?.startggSwapped || false,
        },
        "seatOrdering": info?.seatOrdering || ["1", "2", "3", "4"],
        "round": info?.round || "",
        "tournament": info?.tournament || "",
        "isDoubles": info?.isDoubles || false,
        "bestOf": info?.bestOf || 5,
        "isHandwarmers": info?.isHandwarmers || false
    }
    return newInfo;
}
