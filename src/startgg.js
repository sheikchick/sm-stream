const Bottleneck = require("bottleneck");
const logging = require("./logging.js");
const streams = require("./streams.js");

const GQL_URL = 'https://api.start.gg/gql/alpha';
const GQL_TIMEOUT = 30000;

/*
    Every start.gg request in the app goes through startggFetch: the server's own
    (auto-submit) and the browser's, which come in through the /startgg route.
    start.gg allows 80 requests in any rolling 60s per API key, so requests start
    at least 800ms apart (at most 75 a minute).
*/
const MIN_TIME = 800;
const PAUSE_MS = 60000;         // start.gg sends no Retry-After; a full window clears our own requests
const MAX_PAUSES = 3;           // a request fails after this many 429s
const RETRY_DELAYS = [1000, 2000, 4000];

const limiter = new Bottleneck({ minTime: MIN_TIME, maxConcurrent: 4 });

let pausedUntil = 0;
let lastSent = 0;

const REPORTED_SET_FIELDS = "id round fullRoundText state slots { entrant { id name } }";
// Also what the Current start.gg set card shows (toStatus): the set's state and each entrant's game
// wins, and the stream it's on
const SET_FIELDS = `${REPORTED_SET_FIELDS} games { winnerId } stream { id }`;
// A tournament's streams, as streams.js matches and keeps them
const STREAM_FIELDS = "id enabled streamName streamSource streamId";
exports.STREAM_FIELDS = STREAM_FIELDS;

// start.gg set states (Set.state; not in the schema)
const SET_STATE = { NOT_STARTED: 1, IN_PROGRESS: 2, COMPLETED: 3, CALLED: 6 };
exports.SET_STATE = SET_STATE;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class StartggError extends Error {
    constructor(message, { status = 0, retry = false } = {}) {
        super(message);
        this.status = status;
        this.retry = retry;
    }
}

// One HTTP request. Resolves with the parsed JSON, GraphQL errors included
const sendOnce = async (body) => {
    const key = config?.["start.gg"]?.["API key"];
    if (!key) {
        throw new StartggError("No start.gg API key set in the config");
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), GQL_TIMEOUT);
    try {
        const res = await fetch(GQL_URL, {
            method: 'POST',
            headers: {
                'Authorization': 'Bearer ' + key,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
            signal: controller.signal,
        });
        if (res.status === 429) {
            throw new StartggError("start.gg rate limit (HTTP 429)", { status: 429 });
        }
        const text = await res.text();
        let result;
        try {
            result = JSON.parse(text);
        } catch {
            throw new StartggError(`start.gg returned HTTP ${res.status} with a response that is not JSON`,
                { status: res.status, retry: res.status >= 500 });
        }
        // A 4xx with GraphQL errors says more than its status: give it to the caller
        if (!res.ok && !result?.errors) {
            throw new StartggError(`start.gg returned HTTP ${res.status} ${res.statusText}`,
                { status: res.status, retry: res.status >= 500 });
        }
        if (res.status >= 500) {
            throw new StartggError(`start.gg returned HTTP ${res.status}: ${JSON.stringify(result.errors)}`,
                { status: res.status, retry: true });
        }
        return result;
    } catch (e) {
        if (e instanceof StartggError) {
            throw e;
        }
        if (e.name === 'AbortError') {
            throw new StartggError(`start.gg did not respond within ${GQL_TIMEOUT / 1000}s`, { retry: true });
        }
        throw new StartggError(`Couldn't reach start.gg - ${e?.cause?.code || e?.message || e}`, { retry: true });
    } finally {
        clearTimeout(timeout);
    }
};

// Runs in a limiter slot: waits out a 429 pause while holding the slot, so
// nothing else is sent during it either
const attempt = async (body) => {
    for (;;) {
        const at = Math.max(pausedUntil, lastSent + MIN_TIME);
        if (Date.now() >= at) {
            break;
        }
        await sleep(at - Date.now());
    }
    lastSent = Date.now();
    try {
        return await sendOnce(body);
    } catch (e) {
        if (e.status === 429 && Date.now() >= pausedUntil) {
            pausedUntil = Date.now() + PAUSE_MS;
            logging.warn(`start.gg rate limit hit - pausing all start.gg requests for ${PAUSE_MS / 1000}s`);
        }
        throw e;
    }
};

/**
 * Send a GraphQL request to start.gg through the app's one rate limiter.
 * Queries are retried on network errors, timeouts and 5xx; a mutation only
 * after a 429 (start.gg refuses those before running them), since one that
 * timed out may already have been applied.
 * @param {{query: string, variables?: object}} body
 * @param {{priority?: number, mutation?: boolean}} options  priority 0-9, lower runs first
 * @returns {Promise<object>}  the parsed response, GraphQL errors included; rejects with an Error saying why
 */
exports.startggFetch = async (body, { priority = 5, mutation = false } = {}) => {
    let pauses = 0;
    let retries = 0;
    for (;;) {
        try {
            return await limiter.schedule({ priority }, attempt, body);
        } catch (e) {
            if (e.status === 429) {
                if (++pauses >= MAX_PAUSES) {
                    throw new Error(`start.gg rate limit: still refused after ${MAX_PAUSES} pauses`);
                }
            } else if (e.retry && !mutation && retries < RETRY_DELAYS.length) {
                logging.warn(`start.gg request failed, retrying - ${e.message}`);
                await sleep(RETRY_DELAYS[retries++]);
            } else {
                throw e;
            }
        }
    }
};

/*
    Set states for the pages' Current start.gg set card: the last state and score
    known for the most recent sets, from the server's own reports and the pages'
    refreshes (getSetStatus). Served with /status.
*/
const MAX_STATUSES = 10;
const statuses = new Map();

/** { setId, state, scores: [slot 1's game wins, slot 2's], streamId } of a set with SET_FIELDS */
const toStatus = (set) => ({
    setId: String(set.id),
    state: set.state ?? 0,
    streamId: set.stream?.id ? String(set.stream.id) : "",
    scores: (set.slots ?? []).slice(0, 2).map((slot) => slot?.entrant
        ? (set.games ?? []).filter((game) => String(game?.winnerId) === String(slot.entrant.id)).length
        : 0),
});

const storeStatus = (set) => {
    if (!set?.id) {
        return null;
    }
    const status = toStatus(set);
    statuses.delete(status.setId); // newest last
    statuses.set(status.setId, status);
    while (statuses.size > MAX_STATUSES) {
        statuses.delete(statuses.keys().next().value);
    }
    return status;
};

/** The known set states, by set ID */
exports.setStatuses = () => Object.fromEntries(statuses);

/**
 * Read a set's state and score from start.gg (and keep it for setStatuses).
 * @param {number} priority  1 for the server's reports, 3 for a page's refresh
 * @returns {Promise<{setId: string, state: number, scores: number[]}>}  rejects if start.gg has no such set
 */
exports.getSetStatus = async (setId, priority = 1) => {
    const result = await exports.startggFetch({
        query: `
            query SetStatus($setId: ID!) {
                set(id: $setId) { ${SET_FIELDS} }
            }
        `,
        variables: { setId },
    }, { priority });
    if (result?.errors) {
        throw new Error(`start.gg returned errors: ${JSON.stringify(result.errors)}`);
    }
    const set = result?.data?.set;
    if (!set) {
        throw new Error(`start.gg has no set ${setId}`);
    }
    return storeStatus(set);
};

/*
    Every change the app makes to a set (marking it in progress, reporting its games,
    reporting it finished, resetting it) runs one after another, so a game's report
    can never land after the set's final report.
*/
let setQueue = Promise.resolve();
const queued = (task) => {
    const run = setQueue.then(task, task);
    setQueue = run.catch(() => { });
    return run;
};

const setDescription = (data) => `${data.team1.names[0]} vs ${data.team2.names[0]} - ${data.round}`;

/**
 * The set's state on start.gg before changing it. If start.gg can't be asked, null:
 * the change is sent anyway, as start.gg refuses to report a completed set itself.
 */
const stateBeforeChange = async (setId) => {
    try {
        return (await exports.getSetStatus(setId)).state;
    } catch (e) {
        logging.warn(`Couldn't read set ${setId}'s state from start.gg - ${e?.message ?? e}`);
        return null;
    }
};

/**
 * A set's state, the stream it's on and its tournament's streams, read before marking it in
 * progress (one request, kept for setStatuses like getSetStatus). null if start.gg can't be asked.
 */
const readSetAndStreams = async (setId) => {
    try {
        const result = await exports.startggFetch({
            query: `
                query SetAndStreams($setId: ID!) {
                    set(id: $setId) {
                        ${SET_FIELDS}
                        event { tournament { id streams { ${STREAM_FIELDS} } } }
                    }
                }
            `,
            variables: { setId },
        }, { priority: 1 });
        if (result?.errors) {
            throw new Error(`start.gg returned errors: ${JSON.stringify(result.errors)}`);
        }
        const set = result?.data?.set;
        if (!set) {
            throw new Error(`start.gg has no set ${setId}`);
        }
        storeStatus(set);
        return set;
    } catch (e) {
        logging.warn(`Couldn't read set ${setId}'s state from start.gg - ${e?.message ?? e}`);
        return null;
    }
};

/**
 * Mark a set as in progress on start.gg when its first game starts, if it's still
 * not started or called there. A set on no stream is then put on the stream chosen for
 * its tournament (streams.js), if there is one; a set already on a stream stays on it.
 */
exports.markSetInProgress = (setId) => queued(async () => {
    const set = await readSetAndStreams(setId);
    const state = set?.state ?? null;
    if (state === null || state === SET_STATE.NOT_STARTED || state === SET_STATE.CALLED) {
        await setMutation("markSetInProgress", "$setId: ID!", "setId: $setId", { setId });
        logging.log(`Marked start.gg set ${setId} as in progress`);
    }
    if (!set || set.stream?.id || state === SET_STATE.COMPLETED) {
        return;
    }
    const tournament = set.event?.tournament;
    if (!tournament?.id) {
        return;
    }
    let choice;
    try {
        choice = await streams.choose(tournament.id, tournament.streams);
    } catch (e) {
        logging.error(`Couldn't read the stream chosen for start.gg set ${setId} - ${e?.message ?? e}`);
        return;
    }
    if (choice.unavailable) {
        logging.warn(`Not putting start.gg set ${setId} on a stream: ${choice.unavailable.name || choice.unavailable.id} `
            + `is no longer one of the tournament's streams, or is disabled`);
    }
    if (!choice.stream) {
        return;
    }
    try {
        await setMutation("assignStream", "$setId: ID!, $streamId: ID!", "setId: $setId, streamId: $streamId",
            { setId, streamId: choice.stream.id });
        await streams.recordAssigned(setId, choice.stream.id);
        logging.log(`Put start.gg set ${setId} on stream ${choice.stream.name}`);
    } catch (e) {
        logging.error(`Failed to put start.gg set ${setId} on stream ${choice.stream.name} - ${e?.message ?? e}`);
    }
});

/**
 * A tournament's streams and the one its sets go on, for the Current start.gg set card.
 * @returns {Promise<{tournamentId: string, streams: object[], selected: string, saved: boolean,
 *   unavailable: object|null, preferred: object|null}>}  streams: [{ id, name, source, enabled }];
 *   selected: the chosen stream's ID ("" for none)
 */
exports.tournamentStreams = async (tournamentId) => {
    const result = await exports.startggFetch({
        query: `
            query TournamentStreams($id: ID!) {
                tournament(id: $id) { id streams { ${STREAM_FIELDS} } }
            }
        `,
        variables: { id: tournamentId },
    }, { priority: 3 });
    if (result?.errors) {
        throw new Error(`start.gg returned errors: ${JSON.stringify(result.errors)}`);
    }
    const tournament = result?.data?.tournament;
    if (!tournament) {
        throw new Error(`start.gg has no tournament ${tournamentId}`);
    }
    const list = (tournament.streams ?? []).filter(Boolean);
    const choice = await streams.choose(tournament.id, list);
    return {
        tournamentId: String(tournament.id),
        streams: list.map(streams.streamSummary),
        selected: choice.stream?.id ?? "",
        saved: choice.saved,
        unavailable: choice.unavailable,
        preferred: streams.preferredForPage(choice.preferred),
    };
};

/**
 * Send a set's games so far to start.gg without a winner, so the set stays in progress
 * (start.gg only completes a set given its winner). A set completed on start.gg is left alone.
 * @param {object} data  the set as startggSetData (slpprocess.js) builds it
 */
exports.reportGamesInProgress = (data, startggSwapped) => queued(async () => {
    if (!data.setId || !data.team1.entrantId || !data.team2.entrantId) {
        return;
    }
    const state = await stateBeforeChange(data.setId);
    if (state === SET_STATE.COMPLETED) {
        logging.warn(`Not reporting game ${data.games.length} to start.gg: set ${data.setId} is already completed there - ${setDescription(data)}`);
        return;
    }
    try {
        await setMutation("reportBracketSet", "$setId: ID!, $gameData: [BracketSetGameDataInput]",
            "setId: $setId, gameData: $gameData",
            { setId: data.setId, gameData: constructGQLSet(data, startggSwapped) });
        logging.log(`Reported game ${data.games.length} to start.gg (set in progress) - ${setDescription(data)}`);
    } catch (e) {
        logging.error(`Failed to report game ${data.games.length} to start.gg - ${setDescription(data)} - ${e?.message ?? e}`);
    }
});

/**
 * Reset a set that is in progress on start.gg: back to not started, with no games.
 * Any other set is left as it is.
 * @returns {Promise<object|null>}  the set's status afterwards (setStatuses)
 */
exports.resetInProgressSet = (setId) => queued(async () => {
    const { state, streamId } = await exports.getSetStatus(setId);
    if (state === SET_STATE.IN_PROGRESS) {
        await setMutation("resetSet", "$setId: ID!", "setId: $setId, resetDependentSets: false", { setId });
        logging.log(`Reset start.gg set ${setId}: no longer in progress, its games removed`);
        await takeOffAssignedStream(setId, streamId);
    }
    return statuses.get(String(setId)) ?? null;
});

/**
 * Take a set off the stream the app put it on (resetSet leaves it there). A set the TO put on
 * a stream, or moved to another one, stays. start.gg has no mutation to take a set off a stream:
 * assignStream with stream ID 0 does it (tested; undocumented, so it's checked).
 */
const takeOffAssignedStream = async (setId, streamId) => {
    let assigned;
    try {
        assigned = await streams.assignedStream(setId);
        if (!assigned) {
            return;
        }
        await streams.forgetAssigned(setId);
    } catch (e) {
        logging.error(`Couldn't read whether the app put start.gg set ${setId} on a stream - ${e?.message ?? e}`);
        return;
    }
    if (assigned !== streamId) {
        return;
    }
    try {
        const [set] = await setMutation("assignStream", "$setId: ID!, $streamId: ID!", "setId: $setId, streamId: $streamId",
            { setId, streamId: "0" });
        if (set?.stream?.id) {
            throw new Error(`start.gg still has it on stream ${set.stream.id}`);
        }
        logging.log(`Took start.gg set ${setId} off its stream`);
    } catch (e) {
        logging.warn(`Couldn't take start.gg set ${setId} off its stream; remove it on start.gg - ${e?.message ?? e}`);
    }
};

/**
 * Report a finished set to start.gg. A set already completed there isn't reported.
 * @returns {Promise<object[]|null>}  the sets start.gg says the report changed (the set itself,
 *                                    and e.g. a Grand Final Reset it filled in), [] if the set was
 *                                    already completed on start.gg, or null if it wasn't reported
 */
exports.submitStartggSet = (data, startggSwapped) => queued(async () => {
    const winnerId = data.winner === 1 ? data.team1.entrantId : data.team2.entrantId;
    if (winnerId === "") {
        logging.log(`No start.gg player info provided, not submitting - ${setDescription(data)}`)
        return null
    }
    if (data.setId === "") {
        logging.log(`No start.gg set info provided, not submitting - ${setDescription(data)}`)
        return null
    }
    if (await stateBeforeChange(data.setId) === SET_STATE.COMPLETED) {
        logging.warn(`Not submitting to start.gg: set ${data.setId} is already completed there - ${setDescription(data)}`)
        return []
    }
    logging.log(`Attempting to submit set to start.gg`)
    try {
        const sets = await setMutation("reportBracketSet",
            "$setId: ID!, $winnerId: ID, $gameData: [BracketSetGameDataInput]",
            "setId: $setId, winnerId: $winnerId, gameData: $gameData",
            { setId: data.setId, winnerId, gameData: constructGQLSet(data, startggSwapped) })
        logging.log(`Submitted set to start.gg - ${setDescription(data)}`)
        return sets
    } catch (e) {
        logging.error(`Failed to submit set to start.gg - ${setDescription(data)} - ${e?.message ?? e}`)
        return null
    }
})

// Waits before each start.gg lookup of a Grand Final Reset the report's response didn't include
const RESET_LOOKUP_DELAYS = [0, 2000, 5000, 10000];

/**
 * After a Grand Final is reported, find its reset: the other set in the Grand Final's round and
 * phase group that now has both its entrants (start.gg fills it in only when the losers-side
 * entrant wins). The report's own response normally includes it already. Otherwise, if the
 * winner's team is marked as from losers or the response didn't include the Grand Final, start.gg is asked,
 * a few times in case the reset isn't listed straight after the report.
 * @param {object} data           the saved set (checkSetEnd): setId, winner, team1/team2 entrantId, names and losers
 * @param {object[]} reportedSets the sets submitStartggSet resolved with
 * @returns {Promise<object|null>} the reset ({ id, fullRoundText, slots: [{ entrant: { id, name } }] }), or null
 */
exports.findGrandFinalReset = async (data, reportedSets) => {
    const entrants = [String(data.team1.entrantId), String(data.team2.entrantId)];
    const isReset = (round) => (set) => String(set.id) !== String(data.setId)
        && set.round === round
        && set.state !== 3
        && entrants.every((id) => set.slots?.some((slot) => String(slot.entrant?.id) === id));

    const grandFinal = reportedSets.find((set) => String(set.id) === String(data.setId));
    const fromReport = grandFinal && reportedSets.find(isReset(grandFinal.round));
    if (fromReport) {
        return fromReport;
    }
    const winnerTeam = data.winner === 1 ? data.team1 : data.team2;
    if (grandFinal && !winnerTeam.losers) {
        return null; // no reset
    }

    for (const wait of RESET_LOOKUP_DELAYS) {
        await sleep(wait);
        try {
            const reset = await findInPhaseGroupSets(data.setId, isReset);
            if (reset) {
                return reset;
            }
            logging.log(`Grand Final Reset not on start.gg yet${wait === RESET_LOOKUP_DELAYS.at(-1) ? "" : ", trying again"}`);
        } catch (e) {
            logging.error(`Failed to look up the Grand Final Reset on start.gg - ${e?.message ?? e}`);
        }
    }
    return null;
}

// Sets per page of findInPhaseGroupSets (REPORTED_SET_FIELDS cost about 6 each, start.gg allows 1000)
const PHASE_GROUP_SETS_PER_PAGE = 100;

/**
 * Look through every set in a set's phase group. The list is fetched unfiltered
 * and in ROUND order: start.gg answers filtered set lists from a search index
 * that lags about a minute behind reports, and every other order follows that
 * index too, so pages could miss a set while it reshuffles. Each set's own
 * fields are current.
 * @param {string} setId                       a set in the phase group
 * @param {(round: number) => (set) => boolean} matcher  given the set's round, the test for the set wanted
 * @returns {Promise<object|null>}  the first set that passes, with REPORTED_SET_FIELDS
 */
const findInPhaseGroupSets = async (setId, matcher) => {
    for (let page = 1, totalPages = 1; page <= totalPages; page++) {
        const result = await exports.startggFetch({
            query: `
                query PhaseGroupSets($setId: ID!, $page: Int!, $perPage: Int!) {
                    set(id: $setId) {
                        round
                        phaseGroup {
                            sets(page: $page, perPage: $perPage, sortType: ROUND) {
                                pageInfo { totalPages }
                                nodes { ${REPORTED_SET_FIELDS} }
                            }
                        }
                    }
                }
            `,
            variables: { setId, page, perPage: PHASE_GROUP_SETS_PER_PAGE },
        }, { priority: 1 });
        if (result?.errors) {
            throw new Error(JSON.stringify(result.errors));
        }
        const set = result?.data?.set;
        const found = set?.phaseGroup?.sets?.nodes?.find(matcher(set.round));
        if (found) {
            return found;
        }
        totalPages = set?.phaseGroup?.sets?.pageInfo?.totalPages || 1;
    }
    return null;
};

/**
 * Send a mutation that changes a set to start.gg, and keep the states of the sets it returns.
 * @param {string} name       the mutation, e.g. reportBracketSet
 * @param {string} signature  its variable declarations, e.g. "$setId: ID!"
 * @param {string} args       its arguments, e.g. "setId: $setId"
 * @returns {Promise<object[]>}  the sets it returned, with SET_FIELDS; rejects with an Error saying
 *                               why: timeout, network error, HTTP status or GraphQL errors
 */
const setMutation = async (name, signature, args, variables) => {
    try {
        const result = await exports.startggFetch({
            query: `
				mutation ${name}(${signature}) {
					${name}(${args}) {
						${SET_FIELDS}
					}
				}
			`,
            variables,
        }, { priority: 1, mutation: true });
        if (result?.errors) {
            throw new Error(`start.gg returned errors: ${JSON.stringify(result.errors)}`);
        }
        const sets = [].concat(result?.data?.[name] ?? []).filter(Boolean);
        sets.forEach(storeStatus);
        return sets;
    } catch (e) {
        if (e.retry && !e.status) {
            // Timed out or the connection dropped: start.gg may have got it
            throw new Error(`${e.message} (start.gg may still have applied it)`);
        }
        throw e;
    }
};

function constructGQLSet(data, startggSwapped) {
    let index = 1;
    let set = []
    for (let game of data.games) {
        set.push(constructGQLGame(index, game, data, startggSwapped))
        index++;
    }
    return set
}

// A team's players in one game: in singles the second slot is {} (no character)
const gamePlayers = (team) => (Array.isArray(team) ? team : []).filter((player) => player?.character);

// Stocks left for the whole team (start.gg's score for Smash)
const teamStocks = (team) => gamePlayers(team).reduce((sum, player) => sum + (player.stocks || 0), 0);

// One selection per player: start.gg takes several per entrant, so doubles reports both characters
const teamSelections = (team, entrantId) => gamePlayers(team)
    .map((player) => ({ entrantId, characterId: resolveStartggCharacter(player.character) }));

function constructGQLGame(index, game, data, startggSwapped) {
    const gameData = {
        "winnerId": game.winner == 1 ? data.team1.entrantId : data.team2.entrantId,
        "gameNum": index,
        "entrant1Score": teamStocks(startggSwapped ? game.team2 : game.team1),
        "entrant2Score": teamStocks(startggSwapped ? game.team1 : game.team2),
        "stageId": resolveStartggStage(game.stage),
        "selections": [
            ...teamSelections(game.team1, data.team1.entrantId),
            ...teamSelections(game.team2, data.team2.entrantId)
        ]
    }
    return gameData
}

/* start.gg has different character indices than we use */
function resolveStartggCharacter(character) {
    switch (character) {
        case "bowser":
            return 1
        case "captainfalcon":
            return 2
        case "donkeykong":
            return 3
        case "drmario":
            return 4
        case "falco":
            return 5
        case "fox":
            return 6
        case "ganondorf":
            return 7
        case "iceclimbers":
            return 8
        case "puff":
        case "jigglypuff":
            return 9
        case "kirby":
            return 10
        case "link":
            return 11
        case "luigi":
            return 12
        case "mario":
            return 13
        case "marth":
            return 14
        case "mewtwo":
            return 15
        case "mrgameandwatch":
        case "gameandwatch": //oops
            return 16
        case "ness":
            return 17
        case "peach":
            return 18
        case "pichu":
            return 19
        case "pikachu":
            return 20
        case "roy":
            return 21
        case "samus":
            return 22
        case "sheik":
            return 23
        case "yoshi":
            return 24
        case "younglink":
            return 25
        case "zelda":
            return 26
        case "empty":
        default:
            return 0
    }
}

/* start.gg has different stage indices than we use */
function resolveStartggStage(stage) {
    switch (stage) {
        case "Mushroom Kingdom":
        case "Mushroom Kingdom I":
            return 1
        case "Princess Peachs Castle":
        case "Princess Peach's Castle":
            return 2
        case "Rainbow Cruise":
            return 3
        case "Yoshis Island":
        case "Yoshi's Island":
            return 4
        case "Yoshi's Story":       //LEGAL
        case "Yoshis Story":
            return 5
        case "Kongo Jungle":
            return 6
        case "Jungle Japes":
            return 7
        case "Great Bay":
            return 8
        case "Temple":
        case "Hyrule Temple":
            return 9
        case "Brinstar":
            return 10
        case "Fountain of Dreams":  //LEGAL
            return 11
        case "Green Greens":
            return 12
        case "Corneria":
            return 13
        case "Venom":
            return 14
        case "Pokemon Stadium":     //LEGAL
        case "Pokémon Stadium":
            return 15
        case "Mute City":
            return 16
        case "Onett":
            return 17
        case "Icicle Mountain":
            return 18
        case "Battlefield":         //LEGAL
            return 19
        case "Final Destination":   //LEGAL
            return 20
        case "Mushroom Kingdom II":
            return 21
        case "Yoshi's Island 64":
            return 22
        case "Kongo Jungle 64":
            return 23
        case "Brinstar Depths":
            return 24
        case "Dream Land":          //LEGAL
        case "Dream Land 64":
        case "Dream Land N64":
            return 25
        case "Poke Floats":
        case "Poké Floats":
            return 26
        case "Big Blue":
            return 27
        case "Fourside":
            return 28
        case "Flat Zone":
            return 29
        case "":
        default:
            return 0
    }
}