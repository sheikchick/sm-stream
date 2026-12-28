/*
 * The start.gg sets the player tablets can load (GET /players/sets): unfinished sets with both
 * entrants, in the bracket in use, the stream queue first.
 *
 * The bracket in use is the phase group last picked in the Melee page's Phase list
 * (players-bracket.json, POST /players/bracket), or before one is picked, the phase group of the set
 * in melee.json. The stream queue is the one of the stream chosen for the tournament (streams.js),
 * or every queue when none is chosen; its sets come first even from other phase groups.
 *
 * The tablets ask about every 10s, so the list is kept and refreshed through startggFetch at most
 * every REFRESH_MS, and only while they ask. Phase group sets are fetched unfiltered in ROUND order
 * and filtered here: start.gg's filtered set lists lag about a minute (see CLAUDE.md). Each refresh
 * also reads the loaded set's state, which the tablets' lock depends on (players.js).
 */
const logging = require("./logging.js");
const startgg = require("./startgg.js");
const streams = require("./streams.js");
const { readData, updateData, MELEE, PLAYERSBRACKET } = require("./data.js");

const REFRESH_MS = 20000;
const PRIORITY = 5;           // after set reporting (1) and the pages (3), before bulk paging (7)
const SETS_PER_PAGE = 40;
const COMPLETED = startgg.SET_STATE.COMPLETED;

// The fields of each set: enough to list it and to load it into melee.json
const SET_FIELDS = `
    id
    state
    round
    fullRoundText
    bestOf
    phaseGroup { id bracketType displayIdentifier phase { name } }
    slots {
        entrant {
            id
            name
            participants {
                gamerTag
                prefix
                user { discriminator genderPronoun location { country } }
            }
        }
    }`;

const isComplexityError = (result) => result?.errors?.some((e) => /complexity is too high/i.test(e.message || ""));

const gqlError = (result, what) => new Error(result?.errors?.[0]?.message || `start.gg has no ${what}`);

/** Round robin sets are named after their pool, others by their round (as the Melee page names them) */
const setRound = (set) => set.phaseGroup?.bracketType === "ROUND_ROBIN"
    ? `${set.phaseGroup.phase?.name ?? ""} ${set.phaseGroup.displayIdentifier ?? ""}`.trim()
    : set.fullRoundText ?? "";

// Earliest round first, winners side before losers side in the same round, then by set ID
const bracketOrder = (a, b) => Math.abs(a.round) - Math.abs(b.round)
    || Math.sign(b.round) - Math.sign(a.round)
    || a.id - b.id;

/** A participant as melee.json keeps a player (country as start.gg gives it; players.js fixes it) */
const player = (participant) => ({
    slug: participant.user?.discriminator || "",
    name: participant.gamerTag || "",
    prefix: participant.prefix || "",
    pronouns: participant.user?.genderPronoun || "",
    country: participant.user?.location?.country || "",
});

/**
 * A start.gg set as the tablets list it and players.js loads it, or null if it can't be loaded:
 * completed, waiting for an entrant, or not 1v1 or 2v2.
 * @returns {{ id, round, bestOf, stream, tournament, entrants: { id, name, players }[] }|null}
 */
const toSet = (set, { stream = false, tournament = "" } = {}) => {
    const slots = set?.slots ?? [];
    if (set?.state === COMPLETED || slots.length !== 2 || !slots.every((slot) => slot?.entrant)) {
        return null;
    }
    const entrants = slots.map(({ entrant }) => {
        const players = (entrant.participants ?? []).filter(Boolean).map(player);
        // Named as the Melee page's set list shows them
        return { id: String(entrant.id), name: players.map((p) => p.name).join(" / "), players };
    });
    const size = entrants[0].players.length;
    if (size < 1 || size > 2 || entrants[1].players.length !== size) {
        return null;
    }
    return {
        id: String(set.id),
        round: setRound(set),
        roundNumber: set.round ?? 0,
        bestOf: Number.isInteger(set.bestOf) && set.bestOf > 0 ? set.bestOf : null,
        stream,
        tournament,
        entrants,
    };
};

/** Every set of a phase group, with the group's tournament. Pages are halved when start.gg says one is too big. */
const fetchPhaseGroup = async (phaseGroupId) => {
    const query = `
        query PlayerPhaseGroupSets($pgID: ID!, $page: Int!, $perPage: Int!) {
            phaseGroup(id: $pgID) {
                id
                phase { event { tournament { id name } } }
                sets(page: $page, perPage: $perPage, sortType: ROUND) {
                    pageInfo { totalPages }
                    nodes { ${SET_FIELDS} }
                }
            }
        }`;
    let perPage = SETS_PER_PAGE;
    let sets = [];
    let tournament = null;
    for (let page = 1, totalPages = 1; page <= totalPages;) {
        const result = await startgg.startggFetch({ query, variables: { pgID: phaseGroupId, page, perPage } }, { priority: PRIORITY });
        if (isComplexityError(result) && perPage > 1) {
            perPage = Math.floor(perPage / 2);
            sets = [];
            page = 1;
            continue;
        }
        const group = result?.data?.phaseGroup;
        if (!group?.sets) {
            throw gqlError(result, `phase group ${phaseGroupId}`);
        }
        tournament = group.phase?.event?.tournament ?? null;
        sets.push(...(group.sets.nodes ?? []).filter(Boolean));
        totalPages = group.sets.pageInfo?.totalPages || 1;
        page++;
    }
    return { sets, tournament };
};

/** The sets on the tournament's stream queue for the app's stream (every queue when none is chosen), in queue order */
const fetchStreamQueue = async (tournamentId) => {
    const result = await startgg.startggFetch({
        query: `
            query PlayerStreamQueue($id: ID!) {
                tournament(id: $id) {
                    id
                    streams { ${startgg.STREAM_FIELDS} }
                    streamQueue { stream { id } sets { ${SET_FIELDS} } }
                }
            }`,
        variables: { id: tournamentId },
    }, { priority: PRIORITY });
    const tournament = result?.data?.tournament;
    if (!tournament) {
        throw gqlError(result, `tournament ${tournamentId}`);
    }
    const { stream } = await streams.choose(tournament.id, (tournament.streams ?? []).filter(Boolean));
    return (tournament.streamQueue ?? [])
        .filter((queue) => !stream || String(queue?.stream?.id) === stream.id)
        .flatMap((queue) => queue?.sets ?? [])
        .filter(Boolean);
};

/* --- the bracket in use --- */

// The phase group of each set loaded in melee.json, as start.gg said (set ID -> phase group ID)
const setPhaseGroups = new Map();

const loadedSetPhaseGroup = async (setId) => {
    if (setPhaseGroups.has(setId)) {
        return setPhaseGroups.get(setId);
    }
    const result = await startgg.startggFetch({
        query: `query PlayerSetPhaseGroup($id: ID!) { set(id: $id) { phaseGroup { id } } }`,
        variables: { id: setId },
    }, { priority: PRIORITY });
    const id = result?.data?.set?.phaseGroup?.id;
    if (!id) {
        throw gqlError(result, `set ${setId}`);
    }
    setPhaseGroups.set(setId, String(id));
    return String(id);
};

/** The phase group to list, or "" when none is known yet */
const bracketInUse = async (info) => {
    const { phaseGroupId } = await readData(PLAYERSBRACKET);
    if (phaseGroupId) {
        return phaseGroupId;
    }
    const setId = String(info.startgg.setId || "");
    return setId ? loadedSetPhaseGroup(setId) : "";
};

/** Save the phase group picked on the Melee page. A list of another bracket is refreshed at the next ask. */
exports.chooseBracket = async (phaseGroupId) => {
    await updateData(PLAYERSBRACKET, () => ({ phaseGroupId }));
    if (cache && cache.phaseGroupId !== phaseGroupId) {
        cache.fetchedAt = 0;
    }
};

/* --- the cache --- */

/** { phaseGroupId, sets, byId, fetchedAt }: the last list fetched */
let cache = null;
let refreshing = null;

const refresh = async () => {
    const info = await readData(MELEE);
    const setId = String(info.startgg.setId || "");
    // The loaded set's state, for the lock; a failure leaves the last one known
    const status = setId
        ? startgg.getSetStatus(setId, PRIORITY).catch((e) => logging.warn(`Couldn't read start.gg set ${setId}'s state - ${e?.message ?? e}`))
        : Promise.resolve();
    const phaseGroupId = await bracketInUse(info);
    if (!phaseGroupId) {
        await status;
        cache = { phaseGroupId, sets: [], byId: new Map(), fetchedAt: Date.now() };
        return cache;
    }
    const group = await fetchPhaseGroup(phaseGroupId);
    const name = group.tournament?.name ?? "";
    let queued = [];
    if (group.tournament?.id) {
        try {
            queued = await fetchStreamQueue(group.tournament.id);
        } catch (e) {
            logging.warn(`Couldn't read the stream queue for the player tablets - ${e?.message ?? e}`);
        }
    }
    await status;
    const streamSets = queued.map((set) => toSet(set, { stream: true, tournament: name })).filter(Boolean);
    const onStream = new Set(streamSets.map((set) => set.id));
    const others = group.sets
        .map((set) => toSet(set, { tournament: name }))
        .filter((set) => set && !onStream.has(set.id))
        .sort((a, b) => bracketOrder({ round: a.roundNumber, id: a.id }, { round: b.roundNumber, id: b.id }));
    const sets = [...streamSets, ...others];
    cache = { phaseGroupId, sets, byId: new Map(sets.map((set) => [set.id, set])), fetchedAt: Date.now() };
    return cache;
};

const startRefresh = () => {
    refreshing ??= refresh()
        .catch((e) => {
            logging.warn(`Couldn't refresh the player tablets' set list from start.gg - ${e?.message ?? e}`);
            throw e;
        })
        .finally(() => { refreshing = null; });
    return refreshing;
};

/**
 * The sets as cached, refreshed when older than REFRESH_MS. Waits for start.gg only when there is
 * no list yet, or the bracket in use has changed since.
 * @returns {Promise<object[]|null>}  null when start.gg has never answered
 */
exports.list = async () => {
    if (!cache) {
        return (await startRefresh().catch(() => null))?.sets ?? null;
    }
    const wanted = await bracketInUse(await readData(MELEE)).catch(() => cache.phaseGroupId);
    if (wanted !== cache.phaseGroupId) {
        // Another bracket is listed: that list is no use, wait for this one
        return (await startRefresh().catch(() => null))?.sets ?? null;
    }
    if (Date.now() - cache.fetchedAt > REFRESH_MS) {
        startRefresh().catch(() => { });
    }
    return cache.sets;
};

/**
 * A set to load: from the list, or else asked from start.gg.
 * @returns {Promise<object|null>}  null if it can't be loaded (no such set, completed, not 1v1 or 2v2)
 */
exports.find = async (setId) => {
    const listed = cache?.byId.get(setId);
    if (listed) {
        return listed;
    }
    const result = await startgg.startggFetch({
        query: `
            query PlayerSet($id: ID!) {
                set(id: $id) {
                    ${SET_FIELDS}
                    event { tournament { name } }
                }
            }`,
        variables: { id: setId },
    }, { priority: 3 });
    const set = result?.data?.set;
    if (!set) {
        return null;
    }
    return toSet(set, { tournament: set.event?.tournament?.name ?? "" });
};
