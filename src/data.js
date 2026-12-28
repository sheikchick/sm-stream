const path = require("path");
const os = require('os');
const { readFile, writeFile, rename, unlink, stat, mkdir } = require("fs/promises");
const logging = require("./logging");
const { isGrandFinalRound } = require("./util.js");

exports.MELEE = 'melee.json';
exports.CREWS = 'crews.json';
exports.CURRENTSET = 'current-set.json';
exports.MODE = 'mode.json';
exports.MATCHRESULT = 'match-result.json';
exports.DOLPHIN = 'dolphin.json';
exports.REPLAYQUEUE = 'replay-queue.json';
exports.TOP8 = 'top8.json';
exports.TOURNAMENTSETS = 'tournament-sets.json';
exports.STARTGGSTREAMS = 'startgg-streams.json';
exports.CASTERS = 'casters.json';
exports.PLAYERSBRACKET = 'players-bracket.json';

exports.DATAFILES = [
    this.MELEE,
    this.CREWS,
    this.CASTERS,
    this.CURRENTSET,
    this.MODE,
    this.MATCHRESULT,
    this.DOLPHIN,
    this.REPLAYQUEUE,
    this.TOP8,
    exports.TOURNAMENTSETS,
    exports.STARTGGSTREAMS,
    exports.PLAYERSBRACKET
];

exports.DIRECTORY = "data/json/";

const FORMAT = "utf8";

// Writes to each data file run one at a time, in order. Without this, a read-modify-write (e.g. gameMid
// setting characters) could interleave with another write (e.g. the UI's Update) and undo it.
const queues = {};
// casters.json's casters once loadCasters has run (null before)
let sharedCasters = null;
const enqueue = (file, task) => {
    const run = (queues[file] ?? Promise.resolve()).then(task);
    queues[file] = run.catch(() => { });
    return run;
};

// melee.json and crews.json always carry casters.json's casters (see loadCasters)
const withCasters = (data) => sharedCasters ? { ...data, casters: sharedCasters } : data;

const normalise = (file, data) => file === this.MELEE ? this.fixMeleeJSON(withCasters(data))
    : file === this.CREWS ? this.fixCrewsJSON(withCasters(data))
    : file === this.CASTERS ? this.fixCastersJSON(data)
    : file === this.CURRENTSET ? this.fixCurrentSet(data)
    : file === this.MODE ? this.fixMode(data)
    : file === this.STARTGGSTREAMS ? this.fixStartggStreams(data)
    : file === this.PLAYERSBRACKET ? this.fixPlayersBracket(data)
    : data;

const serialize = (file, data) => JSON.stringify(normalise(file, data));

/** A data file's data as it is written and read (normalised, melee.json and crews.json with casters.json's casters) */
exports.normaliseData = normalise;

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

/**
 * mode.json: which page is in use, so Slippi knows what a game counts towards. "melee" scores the
 * Melee set (melee.json, set tracking, VODs, start.gg); "crews" updates the crew battle (crews.json)
 * and leaves the Melee set alone. The last page to Update sets it (server.js).
 */
exports.MELEE_MODE = "melee";
exports.CREWS_MODE = "crews";
exports.fixMode = (json) => ({ mode: json?.mode === this.CREWS_MODE ? this.CREWS_MODE : this.MELEE_MODE });

/* ---------- Casters: casters.json, shared by the Melee and Crews pages ---------- */

exports.CASTERS_MIN = 1;
exports.CASTERS_MAX = 4;
const CASTER_FIELDS = ["name", "pronouns"];

const caster = (c) => Object.fromEntries(CASTER_FIELDS.map((f) => [f, String(c?.[f] ?? "")]));

/** A list of 1 to 4 casters ({ name, pronouns }); anything else reads as two empty ones */
const casterList = (list) => Array.isArray(list) && list.length >= this.CASTERS_MIN
    ? list.slice(0, this.CASTERS_MAX).map(caster)
    : [caster(), caster()];

/** casters.json: { casters: [{ name, pronouns }] }, 1 to 4 of them */
exports.fixCastersJSON = (json) => ({ casters: casterList(Array.isArray(json) ? json : json?.casters) });

/**
 * The casters as melee.json and crews.json carry them: all of casters.json's, but at least two, since
 * overlays written for the old fixed pair read casters[0] and casters[1].
 */
const castersCopy = (list) => {
    const copy = (Array.isArray(list) ? list : []).slice(0, this.CASTERS_MAX).map(caster);
    while (copy.length < 2) {
        copy.push(caster());
    }
    return copy;
};

const sameCasters = (a, b) => a.length === b.length && a.every((c, i) => CASTER_FIELDS.every((f) => c[f] === b[i][f]));

/**
 * The casters an Update writes. `base` is the casters as the page last read them: a page that changed
 * none of them changes nothing, so a page left open with old casters can't undo another page's edit.
 * With the same number of casters everywhere, each field still equal to its base keeps the server's
 * value; otherwise (casters added or removed here or elsewhere) what was sent wins. No base: sent wins.
 */
exports.mergeCasters = (sent, base, current) => {
    sent = casterList(sent);
    if (!Array.isArray(base)) {
        return sent;
    }
    base = casterList(base);
    if (sameCasters(sent, base)) {
        return current;
    }
    if (sent.length !== base.length || current.length !== base.length) {
        return sent;
    }
    return sent.map((c, i) => Object.fromEntries(CASTER_FIELDS.map((f) => [f, c[f] === base[i][f] ? current[i][f] : c[f]])));
};

const fileExists = (file) => stat(this.DIRECTORY + file).then((s) => s.isFile(), () => false);

/** Rewrite melee.json and crews.json (those that exist, other than `skip`) with the shared casters */
const copyCasters = async (skip) => {
    for (const file of [this.MELEE, this.CREWS]) {
        if (file !== skip && await fileExists(file)) {
            await this.updateData(file, (current) => current);
        }
    }
};

/**
 * Load casters.json at startup and copy its casters into melee.json and crews.json. With no
 * casters.json yet, it starts from melee.json's casters (crews.json's if melee.json has none).
 */
exports.loadCasters = async () => {
    let casters;
    if (await fileExists(this.CASTERS)) {
        casters = (await this.readData(this.CASTERS)).casters;
    } else {
        const named = (json) => Array.isArray(json?.casters) && json.casters.some((c) => String(c?.name ?? "").trim())
            ? json.casters : null;
        const raw = async (file) => readFile(this.DIRECTORY + file, FORMAT).then(JSON.parse, () => null);
        casters = casterList(named(await raw(this.MELEE)) ?? named(await raw(this.CREWS)));
        await this.writeData(this.CASTERS, { casters });
        logging.log("Moved the casters into casters.json");
    }
    sharedCasters = castersCopy(casters);
    await copyCasters();
    return casters;
};

/**
 * An Update's casters (see mergeCasters): writes casters.json and, when they changed, melee.json and
 * crews.json. `skip` is the file the Update writes next anyway (it gets the new casters then).
 * Must not be awaited inside an updateData of melee.json or crews.json (it queues behind it).
 * @returns {Promise<object[]>} the casters as saved
 */
exports.updateCasters = async (sent, base, { skip } = {}) => {
    let changed = false;
    const saved = await this.updateData(this.CASTERS, ({ casters: current }) => {
        const casters = this.mergeCasters(sent, base, current);
        changed = !sameCasters(casters, current);
        return changed ? { casters } : undefined;
    });
    if (changed) {
        sharedCasters = castersCopy(saved.casters);
        await copyCasters(skip);
    }
    return saved.casters;
};

/**
 * current-set.json: the set being played, kept so a restart mid-set doesn't lose it (see
 * slpprocess.js). `games` as checkSetEnd saves them, `timecode` where the set starts in the
 * recording (ms, or "" when unknown) and `recording` the file it was recording to then.
 * `inProgress` is true from a set's start until it's saved (the Melee page warns before
 * swapping characters then). `heldVod` is a Grand Final whose VOD waits for its reset, to be
 * cut as one VOD with it: { group, folder, tournamentName, players, recording }, or null.
 */
exports.fixCurrentSet = (json) => {
    const held = json?.heldVod;
    const validHeld = typeof held?.group === "string" && held.group !== ""
        && this.isValidTournamentFolder(held.folder) && Array.isArray(held.players);
    return {
        inProgress: json?.inProgress === true,
        games: Array.isArray(json?.games) ? json.games : [],
        timecode: Number.isFinite(json?.timecode) ? json.timecode : "",
        recording: typeof json?.recording === "string" ? json.recording : "",
        heldVod: validHeld ? {
            group: held.group,
            folder: held.folder,
            tournamentName: typeof held.tournamentName === "string" ? held.tournamentName : "",
            players: held.players.map(String),
            recording: typeof held.recording === "string" ? held.recording : ""
        } : null
    };
};

// Sets the app put on a stream, kept (newest last) only so Clear set can take them off again
const MAX_ASSIGNED_STREAMS = 50;

/**
 * startgg-streams.json: the start.gg stream sets are put on when marked in progress (see
 * streams.js). `preferred` is Settings' Preferred stream resolved ({ url, input, source, key, label },
 * or null), `tournaments` the stream chosen per tournament ID ({ id, name, source }; id "" is
 * None) and `assigned` the sets the app put on a stream ([{ setId, streamId }], newest last).
 */
exports.fixStartggStreams = (json) => {
    const text = (value) => typeof value === "string" ? value : "";
    const preferred = json?.preferred;
    const validPreferred = preferred && ["TWITCH", "YOUTUBE"].includes(preferred.source)
        && text(preferred.url) !== "" && text(preferred.key) !== "";
    const tournaments = {};
    for (const [id, choice] of Object.entries(json?.tournaments ?? {})) {
        if (choice && typeof choice === "object") {
            tournaments[id] = { id: text(choice.id), name: text(choice.name), source: text(choice.source) };
        }
    }
    const assigned = (Array.isArray(json?.assigned) ? json.assigned : [])
        .filter((entry) => text(entry?.setId) !== "" && text(entry?.streamId) !== "")
        .map((entry) => ({ setId: entry.setId, streamId: entry.streamId }))
        .slice(-MAX_ASSIGNED_STREAMS);
    return {
        preferred: validPreferred
            ? { url: preferred.url, input: text(preferred.input), source: preferred.source, key: preferred.key, label: text(preferred.label) }
            : null,
        tournaments,
        assigned
    };
};

/**
 * players-bracket.json: the phase group picked in the Melee page's Phase list, whose sets the player
 * tablets list (player-sets.js). "" until one is picked.
 */
exports.fixPlayersBracket = (json) => ({
    phaseGroupId: /^\d{1,20}$/.test(String(json?.phaseGroupId ?? "")) ? String(json.phaseGroupId) : ""
});

exports.readData = async (file) => this.DATAFILES.includes(file)
    ? readFile(this.DIRECTORY + file, FORMAT)
        .then((data) => JSON.parse(data))
        .catch((e) => {
            // No crews.json, mode.json, startgg-streams.json, casters.json or players-bracket.json yet is normal: they read as their defaults until first saved
            if (e.code === "ENOENT" && [this.CREWS, this.MODE, this.STARTGGSTREAMS, this.CASTERS, this.PLAYERSBRACKET].includes(file)) {
                file === this.CREWS && logging.debugLog(`No ${file} yet, using its defaults`)
            } else {
                logging.error(`Failed to open ${file} - ${e}`)
            }
            return {};
        })
        .then((json) => normalise(file, json))
    : {};

/* ---------- Tournament set logs: data/json/tournaments/<folder>/tournament-sets.json ---------- */

exports.TOURNAMENTS_DIRECTORY = path.join(this.DIRECTORY, "tournaments");
// Older names of tournament-sets.json. Same sets, read only when the folder has no tournament-sets.json
exports.LEGACY_TOURNAMENTSETS = ["set-data.json", "set_data.json"];

/** The folder a tournament's sets are saved in, from its name (as checkSetEnd has always made it) */
exports.tournamentFolder = (tournamentName) => tournamentName
    ? String(tournamentName).replace(/[^a-z0-9]/gi, "-")
    : "default";

/** Folder names the server accepts from a request (no path tricks) */
exports.isValidTournamentFolder = (folder) => typeof folder === "string" && /^[A-Za-z0-9_-]+$/.test(folder);

/** Name for a tournament whose file doesn't store one: the folder with - and _ as spaces */
exports.folderToTournamentName = (folder) => String(folder).replace(/[-_]+/g, " ").trim();

/**
 * Normalise a tournament's set log to { tournamentName, sets, named }. Old files are a bare array of
 * sets; new ones are { tournamentName, sets }. `named` says whether the file stored a name (it isn't written).
 */
exports.fixTournamentSets = (json, folder) => {
    const sets = Array.isArray(json) ? json : Array.isArray(json?.sets) ? json.sets : [];
    const stored = !Array.isArray(json) && typeof json?.tournamentName === "string" ? json.tournamentName.trim() : "";
    return {
        tournamentName: stored || this.folderToTournamentName(folder),
        sets,
        named: !!stored,
    };
};

const notFound = (message) => Object.assign(new Error(message), { status: 404 });

/** The file holding a folder's sets (tournament-sets.json first, then the legacy names), or null */
exports.findTournamentSetsFile = async (folder) => {
    for (const name of [this.TOURNAMENTSETS, ...this.LEGACY_TOURNAMENTSETS]) {
        try {
            if ((await stat(path.join(this.TOURNAMENTS_DIRECTORY, folder, name))).isFile()) {
                return name;
            }
        } catch { /* not there, try the next name */ }
    }
    return null;
};

/**
 * Read a tournament's sets, normalised by fixTournamentSets, plus `file`: the file they came from
 * (null if the folder has none yet). Rejects for a bad or missing folder (status 404) or invalid JSON.
 */
exports.readTournamentSets = async (folder) => {
    if (!this.isValidTournamentFolder(folder)) {
        throw notFound(`Invalid tournament folder '${folder}'`);
    }
    const dir = path.join(this.TOURNAMENTS_DIRECTORY, folder);
    if (!(await stat(dir).then((s) => s.isDirectory(), () => false))) {
        throw notFound(`No tournament folder '${folder}'`);
    }
    const file = await this.findTournamentSetsFile(folder);
    if (!file) {
        return { file: null, ...this.fixTournamentSets(null, folder) };
    }
    const text = await readFile(path.join(dir, file), FORMAT);
    let json = null;
    if (text.trim()) {
        try {
            json = JSON.parse(text);
        } catch (e) {
            throw new Error(`${folder}/${file} is not valid JSON - ${e.message}`);
        }
    }
    return { file, ...this.fixTournamentSets(json, folder) };
};

/**
 * Read a tournament's sets, change them and write them back as tournament-sets.json in the
 * { tournamentName, sets } format, with no other write to that folder in between. A folder with
 * only a legacy file gets a new tournament-sets.json; the legacy file is left as it was.
 * @param {string} folder           folder under data/json/tournaments/
 * @param {function} change         receives { tournamentName, sets, named, file } and returns it
 *                                  (may modify it in place); returning undefined writes nothing
 * @param {object} [options]
 * @param {boolean} [options.create] create the folder if it doesn't exist (a new tournament)
 * @returns {Promise}               resolves to the data as written (or as read, if unchanged)
 */
exports.updateTournamentSets = (folder, change, { create = false } = {}) => {
    if (!this.isValidTournamentFolder(folder)) {
        return Promise.reject(notFound(`Invalid tournament folder '${folder}'`));
    }
    const dir = path.join(this.TOURNAMENTS_DIRECTORY, folder);
    const target = path.join(dir, this.TOURNAMENTSETS);
    return enqueue(target, async () => {
        if (create) {
            await mkdir(dir, { recursive: true });
        }
        const current = await this.readTournamentSets(folder);
        const next = await change(current);
        if (next === undefined) {
            return current;
        }
        await writeFileAtomic(target, JSON.stringify({ tournamentName: next.tournamentName, sets: next.sets }));
        return { ...next, file: this.TOURNAMENTSETS, named: true };
    });
};

/**
 * Check Slippi directory vs. what directory the program is pointing to.Returns
 * 0: Invalid directory
 * 1: Valid Spectator directory
 * 2: Valid Root directory
 */
/** Folder Electron keeps Slippi Launcher's settings in on this OS */
const slippiLauncherDir = () => {
    switch (process.platform) {
        case "win32": return path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Slippi Launcher");
        case "darwin": return path.join(os.homedir(), "Library", "Application Support", "Slippi Launcher");
        default: return path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"), "Slippi Launcher");
    }
};

exports.compareDirectory = (dir) => {
    return readFile(path.join(slippiLauncherDir(), "Settings"))
        .then((readFile) => {
            var slippiSettings = JSON.parse(readFile)
            var ret = {
                "directoryStatus": 0,
                "rootSlpPath": slippiSettings.settings.rootSlpPath,
                "spectateSlpPath": slippiSettings.settings.spectateSlpPath
            }
            // Settings paths use the OS's separator ("\" on Windows, where the config may have "/")
            dir = path.normalize(dir)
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

// Before teamN.losers, a Grand Final losers-side player's name ended in " (L)"
const LEGACY_LOSER = /\s*\(L\)\s*$/;
const playerName = (player) => String(player?.name ?? "").replace(LEGACY_LOSER, "");

/** A team is from losers only in a Grand Final round; an old " (L)" name counts too */
const teamLosers = (info, team) => isGrandFinalRound(info?.round) && (info?.[team]?.losers === true
    || (info?.[team]?.players ?? []).some((player) => LEGACY_LOSER.test(String(player?.name ?? ""))));

exports.fixMeleeJSON = (info) => {
    let newInfo = {
        "team1": {
            "players": [
                {
                    "slug": info?.team1?.players?.[0]?.slug || "",
                    "name": playerName(info?.team1?.players?.[0]) || "Player 1",
                    "character": info?.team1?.players?.[0]?.character || "fox",
                    "colour": info?.team1?.players?.[0]?.colour || "red",
                    "prefix": info?.team1?.players?.[0]?.prefix || "",
                    "pronouns": info?.team1?.players?.[0]?.pronouns || "",
                    "country": info?.team1?.players?.[0]?.country || "EU",
                    "port": info?.team1?.players?.[0]?.port || 1
                },
                {
                    "slug": info?.team1?.players?.[1]?.slug || "",
                    "name": playerName(info?.team1?.players?.[1]) || "Player 4",
                    "character": info?.team1?.players?.[1]?.character || "falco",
                    "colour": info?.team1?.players?.[1]?.colour || "red",
                    "prefix": info?.team1?.players?.[1]?.prefix || "",
                    "pronouns": info?.team1?.players?.[1]?.pronouns || "",
                    "country": info?.team1?.players?.[1]?.country || "EU",
                    "port": info?.team1?.players?.[1]?.port || 2
                }
            ],
            "score": info?.team1?.score || 0,
            "losers": teamLosers(info, "team1")
        },
        "team2": {
            "players": [
                {
                    "slug": info?.team2?.players?.[0]?.slug || "",
                    "name": playerName(info?.team2?.players?.[0]) || "Player 2",
                    "character": info?.team2?.players?.[0]?.character || "sheik",
                    "colour": info?.team2?.players?.[0]?.colour || "blue",
                    "prefix": info?.team2?.players?.[0]?.prefix || "",
                    "pronouns": info?.team2?.players?.[0]?.pronouns || "",
                    "country": info?.team2?.players?.[0]?.country || "EU",
                    "port": info?.team2?.players?.[0]?.port || 1
                },
                {
                    "slug": info?.team2?.players?.[1]?.slug || "",
                    "name": playerName(info?.team2?.players?.[1]) || "Player 3",
                    "character": info?.team2?.players?.[1]?.character || "peach",
                    "colour": info?.team2?.players?.[1]?.colour || "blue",
                    "prefix": info?.team2?.players?.[1]?.prefix || "",
                    "pronouns": info?.team2?.players?.[1]?.pronouns || "",
                    "country": info?.team2?.players?.[1]?.country || "EU",
                    "port": info?.team2?.players?.[1]?.port || 2
                }
            ],
            "score": info?.team2?.score || 0,
            "losers": teamLosers(info, "team2")
        },
        // A copy of casters.json's (normalise puts them in)
        "casters": castersCopy(info?.casters),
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
        "bestOf": info?.bestOf || 5
    }
    return newInfo;
}

/* CREWS */

exports.CREW_MIN = 3;
exports.CREW_MAX = 20;
// Max stocks: what each member starts with, and the most a member can have (Slippi or the page can't go past it)
exports.CREW_STOCKS_MIN = 2;
exports.CREW_STOCKS_MAX = 4;

const crewMember = (port, stocks) => ({
    "slug": "",
    "name": "",
    "prefix": "",
    "pronouns": "",
    "country": "",
    "character": "",
    "colour": "",
    "port": port,
    "stocks": stocks,
    "reserve": false
});

const stockCount = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(Math.max(Math.round(n), 0), 99) : fallback;
};

/**
 * Normalise crews.json. Each crew's players list holds its main members (CREW_MIN to CREW_MAX of them,
 * the same number in both crews) followed by its reserves. A main member with 0 stocks is eliminated. `score` is always recomputed as
 * the crew's stocks left, and `active` always points at a main member. `stocksPerPlayer` is the Max stocks setting
 * (CREW_STOCKS_MIN to CREW_STOCKS_MAX, shared by both crews) and no member, main or reserve, has more stocks than it.
 * New member fields go in crewMember(), new top-level fields below.
 */
exports.fixCrewsJSON = (info) => {
    const stocksPerPlayer = Math.min(Math.max(stockCount(info?.stocksPerPlayer, this.CREW_STOCKS_MAX), this.CREW_STOCKS_MIN),
        this.CREW_STOCKS_MAX);
    const mainCount = (crew) => Array.isArray(crew?.players)
        ? Math.min(crew.players.filter((p) => p && typeof p === "object" && p.reserve !== true).length, this.CREW_MAX)
        : 0;
    // The larger crew sets the size; the other one gets blank members
    const size = Math.max(mainCount(info?.team1), mainCount(info?.team2));
    const fixCrew = (crew, number) => {
        const port = number;
        const members = (Array.isArray(crew?.players) ? crew.players : [])
            .filter((p) => p && typeof p === "object")
            .map((p) => {
                const member = { ...crewMember(port, stocksPerPlayer), ...p };
                for (const field of ["slug", "name", "prefix", "pronouns", "country", "character", "colour"]) {
                    member[field] = String(member[field] ?? "");
                }
                member.port = Number(member.port) || port;
                member.stocks = Math.min(stockCount(member.stocks, stocksPerPlayer), stocksPerPlayer);
                member.reserve = member.reserve === true;
                return member;
            });
        let main = members.filter((p) => !p.reserve);
        const reserves = members.filter((p) => p.reserve);
        // Over the maximum: the extra members become reserves, so nobody is lost
        reserves.unshift(...main.splice(this.CREW_MAX).map((p) => ({ ...p, reserve: true })));
        // A new or reset file starts as a 5v5, and both crews always play with the same size
        const minimum = Math.max(Array.isArray(crew?.players) ? this.CREW_MIN : 5, size);
        while (main.length < minimum) {
            main.push(crewMember(port, stocksPerPlayer));
        }
        const active = Number.isInteger(crew?.active) && crew.active >= 0 && crew.active < main.length
            ? crew.active : 0;
        return {
            "name": String(crew?.name ?? `Crew ${number}`),
            "score": main.reduce((sum, p) => sum + p.stocks, 0),
            "active": active,
            "players": [...main, ...reserves]
        };
    };
    const entrant = (e) => ({
        "id": e?.id || "",
        "name": e?.name || "",
        "score": e?.score || ""
    });
    const seats = Array.isArray(info?.seatOrdering) && info.seatOrdering.length === 2 &&
        info.seatOrdering.every((s) => s === "1" || s === "2") && info.seatOrdering[0] !== info.seatOrdering[1]
        ? info.seatOrdering : ["1", "2"];
    return {
        "team1": fixCrew(info?.team1, 1),
        "team2": fixCrew(info?.team2, 2),
        // A copy of casters.json's (normalise puts them in)
        "casters": castersCopy(info?.casters),
        "startgg": {
            "entrant1": entrant(info?.startgg?.entrant1),
            "entrant2": entrant(info?.startgg?.entrant2),
            "round": info?.startgg?.round || "",
            "setId": info?.startgg?.setId || "",
            "startggSwapped": info?.startgg?.startggSwapped === true
        },
        "seatOrdering": seats,
        "round": info?.round || "",
        "tournament": info?.tournament || "",
        "stocksPerPlayer": stocksPerPlayer
    };
}
