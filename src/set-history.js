/*
    Set History page (/set-history): browse and fix the set logs in data/json/tournaments/<folder>/,
    re-link moved recordings and cut VODs again with ffmpeg.

    Sets are addressed by their index in the file. Every change also sends the set as the page
    last saw it; if the file no longer has that set at that index (changed by a set ending, another
    tab...), the change is refused with 409 instead of hitting the wrong set.
*/
const path = require("path");
const { readdir, stat, mkdir } = require("fs/promises");

const logging = require("./logging.js");
const recordLive = require("./recordlive.js");
const {
    readTournamentSets, updateTournamentSets, findTournamentSetsFile, isValidTournamentFolder,
    TOURNAMENTS_DIRECTORY,
} = require("./data.js");

/** Friendlies sets are kept in the file but not shown, counted or output (same test as checkSetStart) */
const isFriendlies = (set) => String(set?.round ?? "").toLowerCase().includes("friendlies");

const isFile = (filePath) => typeof filePath === "string" && filePath !== ""
    ? stat(filePath).then((s) => s.isFile(), () => false)
    : Promise.resolve(false);

const httpError = (status, message) => Object.assign(new Error(message), { status });

/** Send an error: 4xx with its message, anything unexpected as 500 (and logged) */
const fail = (res, e) => {
    const status = e?.status ?? 500;
    if (status >= 500) {
        logging.error(`Set History - ${e?.message ?? e}`);
    }
    res.status(status).json({ error: e?.message ?? String(e) });
};

/** Index from the URL; checked against the file inside the update */
const setIndex = (req) => {
    const index = Number(req.params.index);
    if (!Number.isInteger(index) || index < 0) {
        throw httpError(400, `Bad set index '${req.params.index}'`);
    }
    return index;
};

/** The set at `index`, if it is still the set the page sent as `original`; throws 409 otherwise */
const expectedSet = (tournament, index, original) => {
    const set = tournament.sets[index];
    if (!set || JSON.stringify(set) !== JSON.stringify(original)) {
        throw httpError(409, "This set has changed since the page loaded it. Reload the tournament and try again.");
    }
    return set;
};

const validTimecodes = (timecodes) => Array.isArray(timecodes) && timecodes.length === 2
    && timecodes.every((t) => Number.isInteger(t) && t >= 0) && timecodes[1] > timecodes[0];

/** Every distinct recording used by the shown sets, with whether the file is there */
const recordingsOf = async (sets) => {
    const counts = new Map();
    for (const set of sets) {
        const vod = String(set.vod ?? "");
        counts.set(vod, (counts.get(vod) ?? 0) + 1);
    }
    return Promise.all([...counts].map(async ([vod, setCount]) => ({ path: vod, setCount, exists: await isFile(vod) })));
};

const tournamentSummary = async (folder) => {
    const file = await findTournamentSetsFile(folder);
    if (!file) {
        return null;
    }
    const { mtimeMs } = await stat(path.join(TOURNAMENTS_DIRECTORY, folder, file));
    try {
        const { tournamentName, sets } = await readTournamentSets(folder);
        return { folder, file, tournamentName, setCount: sets.filter((s) => !isFriendlies(s)).length, modified: mtimeMs };
    } catch (e) {
        return { folder, file, tournamentName: folder, setCount: 0, modified: mtimeMs, error: e.message };
    }
};

exports.routes = (app) => {
    /** Every tournament folder with a set log, most recently changed first */
    app.get("/set-history/tournaments", async (req, res) => {
        try {
            const entries = await readdir(TOURNAMENTS_DIRECTORY, { withFileTypes: true }).catch(() => []);
            const folders = entries.filter((e) => e.isDirectory() && isValidTournamentFolder(e.name)).map((e) => e.name);
            const tournaments = (await Promise.all(folders.map(tournamentSummary))).filter(Boolean);
            res.json(tournaments.sort((a, b) => b.modified - a.modified));
        } catch (e) {
            fail(res, e);
        }
    });

    /** One tournament: its name, the shown sets (with their index in the file) and their recordings */
    app.get("/set-history/tournaments/:folder", async (req, res) => {
        try {
            const { file, tournamentName, sets } = await readTournamentSets(req.params.folder);
            const shown = sets.map((set, index) => ({ index, set })).filter(({ set }) => !isFriendlies(set));
            res.json({
                folder: req.params.folder,
                file,
                tournamentName,
                outputDir: path.join(recordLive.outputDirectory(), req.params.folder),
                sets: shown,
                recordings: await recordingsOf(shown.map(({ set }) => set)),
            });
        } catch (e) {
            fail(res, e);
        }
    });

    app.post("/set-history/tournaments/:folder/name", async (req, res) => {
        try {
            const name = typeof req.body?.tournamentName === "string" ? req.body.tournamentName.trim() : "";
            if (!name || name.length > 200) {
                throw httpError(400, "The tournament name can't be empty");
            }
            await updateTournamentSets(req.params.folder, (tournament) => {
                tournament.tournamentName = name;
                return tournament;
            });
            logging.log(`Set History: renamed /${req.params.folder}/ to "${name}"`);
            res.json({ tournamentName: name });
        } catch (e) {
            fail(res, e);
        }
    });

    /** Change one set's timecodes and/or recording */
    app.post("/set-history/tournaments/:folder/sets/:index", async (req, res) => {
        try {
            const index = setIndex(req);
            const { timecodes, vod, original } = req.body ?? {};
            if (!validTimecodes(timecodes)) {
                throw httpError(400, "The end must be after the start");
            }
            if (typeof vod !== "string" || !vod.trim()) {
                throw httpError(400, "The VOD path can't be empty");
            }
            let saved;
            await updateTournamentSets(req.params.folder, (tournament) => {
                const set = expectedSet(tournament, index, original);
                set.timecodes = timecodes;
                set.vod = vod.trim();
                saved = set;
                return tournament;
            });
            logging.log(`Set History: edited "${saved.team1?.names?.[0]} vs ${saved.team2?.names?.[0]}" in /${req.params.folder}/`);
            res.json({ set: saved, vodExists: await isFile(saved.vod) });
        } catch (e) {
            fail(res, e);
        }
    });

    app.delete("/set-history/tournaments/:folder/sets/:index", async (req, res) => {
        try {
            const index = setIndex(req);
            let removed;
            await updateTournamentSets(req.params.folder, (tournament) => {
                removed = expectedSet(tournament, index, req.body?.original);
                tournament.sets.splice(index, 1);
                return tournament;
            });
            logging.log(`Set History: deleted "${removed.team1?.names?.[0]} vs ${removed.team2?.names?.[0]}" (${removed.round}) from /${req.params.folder}/`);
            res.sendStatus(200);
        } catch (e) {
            fail(res, e);
        }
    });

    /**
     * Re-link recordings, for every set in the file (Friendlies included):
     *  { from, to }  every set using recording `from` now uses `to`
     *  { folder }    every recording that is missing and has a file of the same name in `folder` is moved there
     * Replies { relinked: [{ from, to, sets }], notFound: [path] }
     */
    app.post("/set-history/tournaments/:folder/relink", async (req, res) => {
        try {
            const { from, to, folder } = req.body ?? {};
            let moves; // Map from -> to
            if (typeof folder === "string") {
                const dir = folder.trim();
                if (!dir || !(await stat(dir).then((s) => s.isDirectory(), () => false))) {
                    throw httpError(400, `Folder not found: ${dir || "(empty)"}`);
                }
                moves = new Map();
                const { sets } = await readTournamentSets(req.params.folder);
                for (const vod of new Set(sets.map((s) => String(s.vod ?? "")))) {
                    if (vod && !(await isFile(vod))) {
                        const candidate = path.join(dir, path.basename(vod));
                        moves.set(vod, (await isFile(candidate)) ? candidate : null);
                    }
                }
            } else {
                if (typeof from !== "string" || typeof to !== "string" || !to.trim()) {
                    throw httpError(400, "The new path can't be empty");
                }
                moves = new Map([[from, to.trim()]]);
            }

            const relinked = [];
            const notFound = [...moves].filter(([, target]) => !target).map(([vod]) => vod);
            await updateTournamentSets(req.params.folder, (tournament) => {
                for (const [vod, target] of moves) {
                    if (!target || target === vod) continue;
                    const matching = tournament.sets.filter((s) => String(s.vod ?? "") === vod);
                    matching.forEach((s) => { s.vod = target; });
                    if (matching.length) relinked.push({ from: vod, to: target, sets: matching.length });
                }
                return relinked.length ? tournament : undefined;
            });
            relinked.forEach(({ from, to, sets }) => logging.log(`Set History: ${sets} set(s) in /${req.params.folder}/ re-linked from '${from}' to '${to}'`));
            res.json({ relinked, notFound });
        } catch (e) {
            fail(res, e);
        }
    });

    /** Cut one set's VOD to <Output path>/<folder>/; replies when ffmpeg is done */
    app.post("/set-history/tournaments/:folder/sets/:index/output", async (req, res) => {
        try {
            const index = setIndex(req);
            const tournament = await readTournamentSets(req.params.folder);
            const set = expectedSet(tournament, index, req.body?.original);
            if (!validTimecodes(set.timecodes)) {
                throw httpError(400, "The set's end isn't after its start");
            }
            if (!(await isFile(set.vod))) {
                throw httpError(400, `Recording not found: ${set.vod}`);
            }
            const dir = path.join(recordLive.outputDirectory(), req.params.folder);
            await mkdir(dir, { recursive: true });
            const output = path.join(dir, recordLive.vodFileName(set, tournament.tournamentName));
            try {
                await recordLive.cutVod(set.vod, set.timecodes[0], set.timecodes[1], output);
            } catch (e) {
                throw httpError(502, `ffmpeg failed - ${e?.message ?? e}`);
            }
            res.json({ output });
        } catch (e) {
            fail(res, e);
        }
    });
};
