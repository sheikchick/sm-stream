/*
 * The player tablets' routes (sm-stream-players, docs/players-app-handoff.md):
 *   GET  /players/sets                          sets to load (player-sets.js)
 *   POST /players/set   { setId }               load a set
 *   POST /players/seats { setId, seat, players } who sits at a tablet
 *   POST /players/port  { setId, seat, port }    a player's port
 *   POST /players/bracket { phaseGroupId }       the Melee page's Phase choice (not a tablet route)
 *
 * Each POST says what should be true afterwards, so a repeat changes nothing and still answers 200.
 * They run in melee.json's write queue, Slippi's too, and answer once melee.json is written. They
 * are refused (409) in Crews mode, for a set other than the one loaded, and while the set is
 * locked (isLocked: from its first counted game until it ends), which /status serves as playersLocked.
 *
 * Seats are numbered 1 to 4 left to right as the camera sees them, as in seatOrdering. Each tablet
 * has two: 1-2 and 3-4. A "place" is where one player sits: in doubles places 0-3 are seats 1-4, in
 * singles place 0 is the seats 1-2 tablet and place 1 the seats 3-4 one. melee.json keeps players in
 * port order (team1 has the lowest port), so a new port can move a player to another slot, with
 * their team's score, losers flag and startggSwapped, without moving their seat. This mirrors
 * Match.kt and SmStreamJson.kt in sm-stream-players.
 */
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const logging = require("./logging.js");
const startgg = require("./startgg.js");
const playerSets = require("./player-sets.js");
const playerDB = require("./database.js");
const { readData, updateData, MELEE, CREWS_MODE, MELEE_MODE } = require("./data.js");
const { checkSetStart, afterSetReplaced, setTracking } = require("./slpprocess.js");
const { isGrandFinalRound, isGrandFinalReset } = require("./util.js");

/** The Melee page's country fixer (flags.js), so a country is stored as the page would store it */
const fixCountry = (() => {
    try {
        return vm.runInNewContext(`${fs.readFileSync(path.join(__dirname, "scripts", "flags.js"), "utf8")}\n;fixCountry`, {});
    } catch (e) {
        logging.error(`Couldn't load the country list, countries from start.gg are kept as they are - ${e?.message ?? e}`);
        return (country) => country || "United Kingdom";
    }
})();

/** A character's default colour, as the Melee page picks it (getDefaultColour in overlaymelee.js) */
const defaultColour = (character) => ({
    marth: "blue", iceclimbers: "blue",
    yoshi: "green", luigi: "green", link: "green", younglink: "green", bowser: "green",
    peach: "red", samus: "red", mario: "red", ness: "red",
})[character] ?? "default";

const firstTo = (bestOf) => Math.ceil((bestOf || 3) / 2);

/* --- the match as places --- */

/** melee.json's slots in use, as [team, index]: four in doubles, team1's and team2's first in singles */
const slotsOf = (info) => info.isDoubles
    ? [["team1", 0], ["team1", 1], ["team2", 0], ["team2", 1]]
    : [["team1", 0], ["team2", 0]];

const perTeam = (info) => info.isDoubles ? 2 : 1;

const slotPlayer = (info, [team, i]) => info[team].players[i];

/** What requests call a player: their slug, or their name without one */
const playerKey = (player) => String(player?.slug || player?.name || "");

/**
 * Who sits at each place (a slot index) and each place's port, from seatOrdering and the ports, read
 * the way the tablets read melee.json (matchFrom). Seating that isn't valid counts as slot order.
 */
const places = (info) => {
    const n = slotsOf(info).length;
    const per = perTeam(info);
    const step = 3 - per; // seatOrdering has 4 entries; in singles only seats 1 and 3 count
    const order = Array.isArray(info.seatOrdering) ? info.seatOrdering : [];
    const read = Array.from({ length: n }, (_, place) => Math.floor((Number(order[place * step]) - 1) / step));
    const valid = [...read].sort().every((slot, i) => slot === i)
        && Math.floor(read[0] / per) === Math.floor(read[per - 1] / per);
    const seating = valid ? read : Array.from({ length: n }, (_, i) => i);
    let slotPorts = slotsOf(info).map((slot) => Number(slotPlayer(info, slot).port));
    if (!info.isDoubles || [...slotPorts].sort().join() !== "1,2,3,4") {
        slotPorts = slotsOf(info).map((_, i) => i + 1);
    }
    return { seating, ports: seating.map((slot) => slotPorts[slot]) };
};

/**
 * melee.json with the players at their places and ports: re-slotted by port, team1 holding the
 * lowest. Teams that change sides take their score and losers flag, and startggSwapped flips.
 * Characters move with the player, except while a game is played: Slippi set them by port.
 */
const rebuild = (info, { seating, ports }) => {
    const per = perTeam(info);
    const slots = slotsOf(info);
    const team = (slot) => Math.floor(slot / per);
    // Old slots in port order, then team1's (the team with port 1) before team2's
    const byPort = seating.map((slot, place) => ({ slot, port: ports[place] })).sort((a, b) => a.port - b.port);
    const firstTeam = team(byPort[0].slot);
    const newSlots = [...byPort.filter((p) => team(p.slot) === firstTeam), ...byPort.filter((p) => team(p.slot) !== firstTeam)];
    const flip = firstTeam === 1;

    const next = structuredClone(info);
    if (flip) {
        [next.team1, next.team2] = [structuredClone(info.team2), structuredClone(info.team1)];
        next.startgg.startggSwapped = !info.startgg.startggSwapped;
    }
    newSlots.forEach(({ slot: from, port }, to) => {
        const [team, i] = slots[to];
        const player = structuredClone(slotPlayer(info, slots[from]));
        const here = slotPlayer(info, slots[to]);
        // Doubles keeps the chosen ports; singles ports are Slippi's, and team1 keeps the lower one
        player.port = info.isDoubles ? port : here.port;
        if (global.gameInProgress) {
            player.character = here.character;
            player.colour = here.colour;
        }
        next[team].players[i] = player;
    });
    const seats = seating.map((slot) => newSlots.findIndex((p) => p.slot === slot));
    next.seatOrdering = (info.isDoubles ? seats.map((s) => s + 1) : seats.flatMap((s) => [s * 2 + 1, s * 2 + 2])).map(String);
    return next;
};

const refused = (status, error) => ({ status, error });

const LOCKED = "The set is locked: a game has counted";

/**
 * Put a team at a tablet (`seat` 1 or 3, its first seat), in the camera's order. If they were at the
 * other tablet, whoever was here goes there. Ports stay with the places.
 * @returns {{info: object}|{status: number, error: string}}  info unchanged (same object) if it's already so
 */
const seatTeam = (info, seat, keys) => {
    const tablet = seat === 1 ? 0 : seat === 3 ? 1 : -1;
    const per = perTeam(info);
    if (tablet < 0 || !Array.isArray(keys)) {
        return refused(400, "seat must be 1 or 3 and players a list");
    }
    const known = slotsOf(info).map((slot) => playerKey(slotPlayer(info, slot)));
    const wanted = keys.map((key) => known.indexOf(String(key)));
    const isOneTeam = wanted.length === per && new Set(wanted).size === per && !wanted.includes(-1)
        && new Set(wanted.map((slot) => Math.floor(slot / per))).size === 1;
    if (!isOneTeam) {
        return refused(409, "Those players aren't one side of the loaded set");
    }
    const { seating, ports } = places(info);
    const pairs = [seating.slice(0, per), seating.slice(per)];
    const here = pairs[tablet];
    if (here.every((slot, i) => slot === wanted[i])) {
        return { info };
    }
    pairs[tablet] = wanted;
    if (Math.floor(here[0] / per) !== Math.floor(wanted[0] / per)) {
        pairs[1 - tablet] = here;
    }
    return { info: rebuild(info, { seating: pairs.flat(), ports }) };
};

/**
 * Give the player at a seat a port, trading with whoever has it. Doubles: seat 1-4, port 1-4.
 * Singles: seat 1 or 3, port 1 (lowest) or 2 (highest).
 */
const choosePort = (info, seat, port) => {
    const place = info.isDoubles ? seat - 1 : seat === 1 ? 0 : seat === 3 ? 1 : -1;
    const { seating, ports } = places(info);
    if (!Number.isInteger(seat) || !Number.isInteger(port) || place < 0 || place >= ports.length) {
        return refused(400, info.isDoubles ? "seat must be 1 to 4" : "seat must be 1 or 3 in singles");
    }
    const holder = ports.indexOf(port);
    if (holder === -1) {
        return refused(400, info.isDoubles ? "port must be 1 to 4" : "port must be 1 or 2 in singles");
    }
    if (holder === place) {
        return { info };
    }
    [ports[place], ports[holder]] = [ports[holder], ports[place]];
    return { info: rebuild(info, { seating, ports }) };
};

/* --- the lock --- */

/**
 * Whether the tablets may not change the set, seats or ports: from the set's first counted game
 * until it's finished. Everything stays open during game 1, even though the app marks the set in
 * progress on start.gg when it starts ("Report games in progress"): that is when players notice a
 * wrong name or port. start.gg already having a game of the set reported also locks it, for a set
 * that was part-played before the app started (games known from setStatuses).
 */
const isLocked = (info) => {
    const tracking = setTracking();
    const [score1, score2] = [Number(info.team1.score) || 0, Number(info.team2.score) || 0];
    const goal = firstTo(info.bestOf);
    const counted = tracking.inProgress && tracking.games > 0 && score1 + score2 > 0 && score1 < goal && score2 < goal;
    const setId = String(info.startgg.setId || "");
    const status = setId ? startgg.setStatuses()[setId] : null;
    const reported = status?.state === startgg.SET_STATE.IN_PROGRESS
        && (status.scores ?? []).reduce((sum, games) => sum + (Number(games) || 0), 0) > 0;
    return counted || reported;
};

/** For /status: whether the tablets are locked now */
exports.playersLocked = async () => {
    if (global.mode === CREWS_MODE) {
        return true;
    }
    return isLocked(await readData(MELEE));
};

/** Make sure the loaded set's start.gg state is known before deciding on the lock (one request, the first time) */
const knowLoadedSetState = async () => {
    const setId = String((await readData(MELEE)).startgg.setId || "");
    if (setId && !startgg.setStatuses()[setId]) {
        await startgg.getSetStatus(setId, 3)
            .catch((e) => logging.warn(`Couldn't read start.gg set ${setId}'s state - ${e?.message ?? e}`));
    }
};

/* --- loading a set --- */

/** A player's character and colour in the player database, or null */
const savedCharacter = (slug) => new Promise((resolve) => {
    if (!slug) {
        return resolve(null);
    }
    try {
        playerDB.getPlayer(slug, (rows) => {
            const row = rows?.[0];
            resolve(row?.character ? { character: row.character, colour: row.colour || defaultColour(row.character) } : null);
        });
    } catch (e) {
        logging.warn(`Couldn't read ${slug} from the player database - ${e?.message ?? e}`);
        resolve(null);
    }
});

/**
 * melee.json with a start.gg set loaded as the Melee page's Load fills it (applySet in overlay.js),
 * plus what the tablets need: scores 0-0, seats back to 1-4 and, in doubles, ports 1-4 in start.gg's
 * order. Fields start.gg doesn't give (a player's character not in the database, best of) are kept.
 */
const loadSet = (info, set, characters) => {
    const next = structuredClone(info);
    const isDoubles = set.entrants[0].players.length === 2;
    const blank = { slug: "", name: "", prefix: "", pronouns: "", country: "" };
    set.entrants.forEach((entrant, e) => {
        const team = next[`team${e + 1}`];
        [0, 1].forEach((i) => {
            const from = entrant.players[i] ?? blank;
            const player = team.players[i];
            Object.assign(player, {
                slug: from.slug,
                name: from.name,
                prefix: from.prefix,
                pronouns: from.pronouns,
                country: fixCountry(from.country),
                // During a game Slippi has set each slot's character and port: they stay
                ...(global.gameInProgress ? {} : characters[e][i] ?? {}),
            });
            if (isDoubles && !global.gameInProgress) {
                player.port = e * 2 + i + 1;
            }
        });
        team.score = 0;
    });
    const reset = isGrandFinalReset(set.round);
    const grandFinal = isGrandFinalRound(set.round) && !reset;
    next.team1.losers = reset;
    next.team2.losers = reset || grandFinal;
    next.startgg = {
        entrant1: { id: set.entrants[0].id, name: set.entrants[0].name, score: "" },
        entrant2: { id: set.entrants[1].id, name: set.entrants[1].name, score: "" },
        round: set.round,
        setId: set.id,
        startggSwapped: false,
    };
    next.round = set.round;
    next.tournament = set.tournament ? set.tournament.replace(/[^a-z0-9 ]/gi, "-") : next.tournament;
    next.isDoubles = isDoubles;
    next.bestOf = set.bestOf ?? next.bestOf;
    next.seatOrdering = ["1", "2", "3", "4"];
    return next;
};

/* --- routes --- */

const isId = (value) => /^\d{1,20}$/.test(String(value ?? ""));

/**
 * Run a tablet's change in melee.json's queue and answer: 200 {} once written (or when nothing
 * changes), else the refusal.
 * @param {(info: object) => ({info: object}|{status: number, error: string})} change
 */
const answer = async (req, res, what, change) => {
    if (global.mode === CREWS_MODE) {
        return res.status(409).json({ error: "Crews mode: the tablets can't change the set" });
    }
    await knowLoadedSetState();
    let outcome;
    let changed = false;
    try {
        const written = await updateData(MELEE, (info) => {
            outcome = change(info);
            changed = !!outcome.info && outcome.info !== info;
            return changed ? outcome.info : undefined;
        });
        if (!outcome.info) {
            return res.status(outcome.status).json({ error: outcome.error });
        }
        if (changed) {
            logging.log(`${req.tablet ? `Tablet "${req.tablet.name}"` : "Players"}: ${what}`);
            outcome.after?.(written);
        }
        res.json({});
    } catch (e) {
        logging.error(`Failed to save a tablet's change to melee.json - ${e?.message ?? e}`);
        res.status(500).json({ error: "Couldn't save melee.json" });
    }
};

/** The checks every change to the loaded set makes first */
const loadedSetChange = (info, setId, change) => {
    if (String(info.startgg.setId || "") !== setId) {
        return refused(409, "Another set is loaded");
    }
    if (isLocked(info)) {
        return refused(409, LOCKED);
    }
    return change();
};

exports.routes = (app) => {
    app.get("/players/sets", async (req, res) => {
        try {
            const [sets, info] = await Promise.all([playerSets.list(), readData(MELEE)]);
            if (!sets) {
                return res.status(503).json({ error: "start.gg hasn't answered yet" });
            }
            res.json({
                sets: sets.map((set) => ({
                    id: set.id,
                    round: set.round,
                    bestOf: set.bestOf ?? info.bestOf,
                    stream: set.stream,
                    entrants: set.entrants.map((entrant) => entrant.players.map(({ name, slug }) => ({ name, slug }))),
                })),
            });
        } catch (e) {
            logging.error(`Failed to list sets for the player tablets - ${e?.message ?? e}`);
            res.status(500).json({ error: "Couldn't list the sets" });
        }
    });

    app.post("/players/set", async (req, res) => {
        const setId = String(req.body?.setId ?? "");
        if (!isId(setId)) {
            return res.status(400).json({ error: "setId must be a start.gg set ID" });
        }
        if (global.mode === CREWS_MODE) {
            return res.status(409).json({ error: "Crews mode: the tablets can't change the set" });
        }
        let set;
        try {
            // Asked before entering the queue, so start.gg's answer doesn't hold up Slippi's writes
            set = String((await readData(MELEE)).startgg.setId || "") === setId ? null : await playerSets.find(setId);
        } catch (e) {
            logging.warn(`Couldn't read start.gg set ${setId} for a tablet - ${e?.message ?? e}`);
            return res.status(502).json({ error: "Couldn't read the set from start.gg" });
        }
        const characters = set
            ? await Promise.all(set.entrants.map((entrant) => Promise.all([0, 1].map((i) => savedCharacter(entrant.players[i]?.slug)))))
            : null;
        await answer(req, res, `loaded start.gg set ${setId}`, (info) => {
            if (String(info.startgg.setId || "") === setId) {
                return { info };
            }
            if (!set) {
                return refused(409, "That set can't be loaded: it's finished, or not a 1v1 or 2v2");
            }
            if (isLocked(info)) {
                return refused(409, LOCKED);
            }
            const next = loadSet(info, set, characters);
            // As /update-melee: a Melee game being played now counts for the new set
            if (global.gameInProgress && global.gameMode === MELEE_MODE) {
                checkSetStart(next);
                const oldSetId = String(info.startgg.setId || "");
                const old = oldSetId ? `; start.gg set ${oldSetId} stays as it is there (reset it on start.gg if it was marked in progress)` : "";
                logging.log(global.handwarmers
                    ? `Start.gg set ${setId} loaded during a game marked as handwarmers: the game isn't scored${old}`
                    : `Start.gg set ${setId} loaded during a game: the game counts for it${old}`);
            }
            // Marks it in progress on start.gg if that game counts ("Report games in progress")
            return { info: next, after: (written) => afterSetReplaced(written, false) };
        });
    });

    app.post("/players/seats", (req, res) => {
        const { setId, seat, players } = req.body ?? {};
        if (!isId(setId) || !Number.isInteger(seat) || !Array.isArray(players)) {
            return res.status(400).json({ error: "Needs setId, seat and players" });
        }
        answer(req, res, `seat ${seat}: ${players.join(", ")}`, (info) =>
            loadedSetChange(info, String(setId), () => seatTeam(info, seat, players)));
    });

    app.post("/players/port", (req, res) => {
        const { setId, seat, port } = req.body ?? {};
        if (!isId(setId) || !Number.isInteger(seat) || !Number.isInteger(port)) {
            return res.status(400).json({ error: "Needs setId, seat and port" });
        }
        answer(req, res, `seat ${seat} on port ${port}`, (info) =>
            loadedSetChange(info, String(setId), () => choosePort(info, seat, port)));
    });

    // The Melee page's Phase list (startgg.js): the bracket the tablets list
    app.post("/players/bracket", async (req, res) => {
        const phaseGroupId = String(req.body?.phaseGroupId ?? "");
        if (!isId(phaseGroupId)) {
            return res.status(400).json({ error: "phaseGroupId must be a start.gg phase group ID" });
        }
        await playerSets.chooseBracket(phaseGroupId);
        res.json({ phaseGroupId });
    });
};

// For checking the slot rules without a server
exports.seatTeam = seatTeam;
exports.choosePort = choosePort;
exports.places = places;
