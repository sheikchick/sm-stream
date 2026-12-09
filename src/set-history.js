/*
    Set History page (/set-history): browse and fix the set logs in data/json/tournaments/<folder>/,
    re-link moved recordings and cut VODs again with ffmpeg. Sets linked by `vodGroup` (a Grand
    Final and its reset) are cut as one VOD (recordLive.vodOf), and can be linked or unlinked here.

    Sets are addressed by their index in the file. Every change also sends the set as the page
    last saw it; if the file no longer has that set at that index (changed by a set ending, another
    tab...), the change is refused with 409 instead of hitting the wrong set.
*/
const path = require("path");
const { readdir, stat, mkdir } = require("fs/promises");
const { randomUUID } = require("crypto");

const logging = require("./logging.js");
const recordLive = require("./recordLive.js");
const {
    readTournamentSets, updateTournamentSets, findTournamentSetsFile, isValidTournamentFolder,
    TOURNAMENTS_DIRECTORY,
} = require("./data.js");
const { isDoublesSet } = require("./util.js");

/** "A vs B", or "A & B vs C & D" for doubles, for log lines */
const setPlayers = (set) => {
    const doubles = isDoublesSet(set);
    const team = (t) => {
        const names = t?.names ?? [];
        return doubles ? `${names[0] || "?"} & ${names[1] || "?"}` : names[0] || "?";
    };
    return `${team(set?.team1)} vs ${team(set?.team2)}`;
};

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

const validTimecodes = (timecodes) => recordLive.hasTimecodes({ timecodes });

/**
 * Unlink what's left of a VOD group with only one set in it (after an unlink).
 * Returns the indexes of the sets changed.
 */
const dissolveLoneGroups = (sets) => {
    const counts = new Map();
    sets.forEach((set) => set?.vodGroup && counts.set(set.vodGroup, (counts.get(set.vodGroup) ?? 0) + 1));
    const changed = [];
    sets.forEach((set, index) => {
        if (set?.vodGroup && counts.get(set.vodGroup) < 2) {
            delete set.vodGroup;
            changed.push(index);
        }
    });
    return changed;
};

/** { index: set } for the given indexes, for the page to update its copies of them */
const setsAt = (sets, indexes) => Object.fromEntries(indexes.map((index) => [index, sets[index]]));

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

    /**
     * Change a set's timecodes and/or recording: body { timecodes, vod, original }. For linked sets
     * (one VOD) the page sends the first one here and the last as `linked: { index, original }`:
     * the start goes to the first set, the end to the last, the recording to both, and the times
     * between them stay. Replies { changed: { index: set }, vodExists }.
     */
    app.post("/set-history/tournaments/:folder/sets/:index", async (req, res) => {
        try {
            const index = setIndex(req);
            const { timecodes, vod, original, linked } = req.body ?? {};
            if (!validTimecodes(timecodes)) {
                throw httpError(400, "The end must be after the start");
            }
            if (typeof vod !== "string" || !vod.trim()) {
                throw httpError(400, "The VOD path can't be empty");
            }
            let changed;
            await updateTournamentSets(req.params.folder, (tournament) => {
                const set = expectedSet(tournament, index, original);
                if (!linked) {
                    set.timecodes = timecodes;
                    set.vod = vod.trim();
                    changed = setsAt(tournament.sets, [index]);
                    return tournament;
                }
                const lastIndex = Number(linked.index);
                const last = expectedSet(tournament, lastIndex, linked.original);
                const group = recordLive.vodOf(tournament.sets, set).linked;
                if (group.length < 2 || group[0] !== set || group.at(-1) !== last) {
                    throw httpError(409, "These sets aren't linked any more. Reload the tournament and try again.");
                }
                const firstTimes = [timecodes[0], set.timecodes?.[1]];
                const lastTimes = [last.timecodes?.[0], timecodes[1]];
                if (!validTimecodes(firstTimes)) {
                    throw httpError(400, `The start must be before the end of the ${set.round || "first set"}. Unlink the sets to change the times between them.`);
                }
                if (!validTimecodes(lastTimes)) {
                    throw httpError(400, `The end must be after the start of the ${last.round || "last set"}. Unlink the sets to change the times between them.`);
                }
                set.timecodes = firstTimes;
                last.timecodes = lastTimes;
                group.forEach((s) => { s.vod = vod.trim(); });
                changed = setsAt(tournament.sets, tournament.sets.flatMap((s, i) => group.includes(s) ? [i] : []));
                return tournament;
            });
            const first = changed[index];
            logging.log(`Set History: edited "${setPlayers(first)}"${linked ? ` (${first.round} and the set linked to it)` : ""} in /${req.params.folder}/`);
            res.json({ changed, vodExists: await isFile(vod.trim()) });
        } catch (e) {
            fail(res, e);
        }
    });

    /** Delete a set. A linked set must be unlinked first. */
    app.delete("/set-history/tournaments/:folder/sets/:index", async (req, res) => {
        try {
            const index = setIndex(req);
            let removed;
            await updateTournamentSets(req.params.folder, (tournament) => {
                removed = expectedSet(tournament, index, req.body?.original);
                if (recordLive.vodOf(tournament.sets, removed).linked.length > 1) {
                    throw httpError(400, "This set is linked to another: unlink it before deleting it");
                }
                tournament.sets.splice(index, 1);
                return tournament;
            });
            logging.log(`Set History: deleted "${setPlayers(removed)}" (${removed.round}) from /${req.params.folder}/`);
            res.json({});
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

    /**
     * Link two sets so they are cut as one VOD (a Grand Final and its reset):
     * body { original, with: { index, original } }. Replies { changed: { index: set } }.
     */
    app.post("/set-history/tournaments/:folder/sets/:index/link", async (req, res) => {
        try {
            const index = setIndex(req);
            const other = Number(req.body?.with?.index);
            if (!Number.isInteger(other) || other < 0 || other === index) {
                throw httpError(400, "Pick another set to link this one to");
            }
            let changed;
            await updateTournamentSets(req.params.folder, (tournament) => {
                const sets = [expectedSet(tournament, index, req.body?.original), expectedSet(tournament, other, req.body.with.original)];
                if (sets.some((set) => recordLive.vodOf(tournament.sets, set).linked.length > 1)) {
                    throw httpError(400, "One of these sets is already linked: unlink it first");
                }
                if (sets[0].vod !== sets[1].vod) {
                    throw httpError(400, "These sets are in different recordings, so they can't be cut as one VOD");
                }
                const group = randomUUID();
                sets.forEach((set) => { set.vodGroup = group; });
                changed = setsAt(tournament.sets, [index, other]);
                return tournament;
            });
            const [a, b] = [Math.min(index, other), Math.max(index, other)].map((i) => changed[i]);
            logging.log(`Set History: linked "${a.round}" and "${b.round}" (${setPlayers(a)}) in /${req.params.folder}/ as one VOD`);
            res.json({ changed });
        } catch (e) {
            fail(res, e);
        }
    });

    /** Unlink a set from the sets it shares a VOD with: body { original }. Replies { changed: { index: set } } */
    app.post("/set-history/tournaments/:folder/sets/:index/unlink", async (req, res) => {
        try {
            const index = setIndex(req);
            let changed;
            await updateTournamentSets(req.params.folder, (tournament) => {
                const set = expectedSet(tournament, index, req.body?.original);
                if (!set.vodGroup) {
                    throw httpError(400, "This set isn't linked to another");
                }
                delete set.vodGroup;
                changed = setsAt(tournament.sets, [index, ...dissolveLoneGroups(tournament.sets)]);
                return tournament;
            });
            logging.log(`Set History: unlinked "${changed[index].round}" (${setPlayers(changed[index])}) in /${req.params.folder}/`);
            res.json({ changed });
        } catch (e) {
            fail(res, e);
        }
    });

    /**
     * Cut one set's VOD to <Output path>/<folder>/; replies when ffmpeg is done. A set linked to
     * others (a Grand Final and its reset) is cut with them as one VOD; `sets` says how many it covers.
     */
    app.post("/set-history/tournaments/:folder/sets/:index/output", async (req, res) => {
        try {
            const index = setIndex(req);
            const tournament = await readTournamentSets(req.params.folder);
            const set = expectedSet(tournament, index, req.body?.original);
            const { vod, linked } = recordLive.vodOf(tournament.sets, set);
            if (!validTimecodes(vod.timecodes)) {
                throw httpError(400, linked.length > 1 ? "The linked sets' end isn't after their start" : "The set's end isn't after its start");
            }
            if (!(await isFile(vod.vod))) {
                throw httpError(400, `Recording not found: ${vod.vod}`);
            }
            const dir = path.join(recordLive.outputDirectory(), req.params.folder);
            await mkdir(dir, { recursive: true });
            const output = path.join(dir, recordLive.vodFileName(vod, tournament.tournamentName));
            try {
                await recordLive.cutVod(vod.vod, vod.timecodes[0], vod.timecodes[1], output);
            } catch (e) {
                throw httpError(502, `ffmpeg failed - ${e?.message ?? e}`);
            }
            res.json({ output, sets: linked.length });
        } catch (e) {
            fail(res, e);
        }
    });
};
