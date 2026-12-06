const Bottleneck = require("bottleneck");
const logging = require("./logging.js");

const GQL_URL = 'https://api.start.gg/gql/alpha';
const GQL_TIMEOUT = 30000;

/*
    Every start.gg request in the app goes through startggFetch: the server's own
    (auto-submit) and the browser's, which come in through the /startgg route.
    start.gg allows 80 requests in any rolling 60s per API key, so requests start
    at least 800ms apart (at most 75 a minute). Don't switch to a per-minute
    reservoir: the window is rolling, so a reservoir can fit 160 in 60s.
*/
const MIN_TIME = 800;
const PAUSE_MS = 60000;         // start.gg sends no Retry-After; a full window clears our own requests
const MAX_PAUSES = 3;           // a request fails after this many 429s
const RETRY_DELAYS = [1000, 2000, 4000];

// maxConcurrent keeps only a few requests waiting in a slot during a 429 pause,
// so the queue's priorities still decide what goes first after it
const limiter = new Bottleneck({ minTime: MIN_TIME, maxConcurrent: 4 });

// Set by a 429: every request waits until then before it is sent
let pausedUntil = 0;
// When the last request was sent. The limiter spaces starts, but requests that
// waited out a pause would all be sent together when it ends without this
let lastSent = 0;

// " (L)" after a Grand Final player's name marks the one who came from losers
const LOSER_REGEX = /\(L\)\s*$/;
// What the app reads of a set start.gg returns after a report
const REPORTED_SET_FIELDS = "id round fullRoundText state slots { entrant { id name } }";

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

/**
 * Report a finished set to start.gg.
 * @returns {Promise<object[]|null>}  the sets start.gg says the report changed (the set itself,
 *                                    and e.g. a Grand Final Reset it filled in), or null if it wasn't reported
 */
exports.submitStartggSet = async (data, startggSwapped) => {
    const setData = constructGQLSet(data, startggSwapped)
    let winnerId = data.winner === 1 ? data.team1.entrantId : data.team2.entrantId;
    if (winnerId === "") {
        logging.log(`No start.gg player info provided, not submitting - ${data.team1.names[0]} vs ${data.team2.names[0]} - ${data.round}`)
        return null
    }
    if (data.setId === "") {
        logging.log(`No start.gg set info provided, not submitting - ${data.team1.names[0]} vs ${data.team2.names[0]} - ${data.round}`)
        return null
    }
    logging.log(`Attempting to submit set to start.gg`)
    try {
        const result = await GQLSubmit("reportBracketSet", data.setId, winnerId, setData)
        logging.log(`Submitted set to start.gg - ${data.team1.names[0]} vs ${data.team2.names[0]} - ${data.round}`)
        return result.data?.reportBracketSet ?? []
    } catch (e) {
        logging.error(`Failed to submit set to start.gg - ${data.team1.names[0]} vs ${data.team2.names[0]} - ${data.round} - ${e?.message ?? e}`)
        return null
    }
}

// Waits before each start.gg lookup of a Grand Final Reset the report's response didn't include
const RESET_LOOKUP_DELAYS = [0, 2000, 5000, 10000];

/**
 * After a Grand Final is reported, find its reset: the other set in the Grand Final's round and
 * phase group that now has both its entrants (start.gg fills it in only when the losers-side
 * entrant wins). The report's own response normally includes it already. Otherwise, if the
 * winner is marked " (L)" or the response didn't include the Grand Final, start.gg is asked,
 * a few times in case the reset isn't listed straight after the report.
 * @param {object} data           the saved set (checkSetEnd): setId, winner, team1/team2 entrantId and names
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
    const winnerName = (data.winner === 1 ? data.team1 : data.team2).names[0] || "";
    if (grandFinal && !LOSER_REGEX.test(winnerName)) {
        return null; // the winners-side player won: no reset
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
 * Send a set-reporting mutation to start.gg.
 * @returns {Promise}   rejects with an Error saying why: timeout, network error, HTTP status or GraphQL errors
 */
const GQLSubmit = async (type, setId, winnerId, gameData) => {
    try {
        const result = await exports.startggFetch({
            query: `
				mutation ${type}($setId: ID!, $winnerId: ID!, $gameData: [BracketSetGameDataInput]) {
					${type}(setId: $setId, winnerId: $winnerId, gameData: $gameData) {
						${REPORTED_SET_FIELDS}
					}
				}
			`,
            variables: {
                "setId": setId,
                "winnerId": winnerId,
                "gameData": gameData
            },
        }, { priority: 1, mutation: true });
        if (result?.errors) {
            throw new Error(`start.gg returned errors: ${JSON.stringify(result.errors)}`);
        }
        return result;
    } catch (e) {
        if (e.retry && !e.status) {
            // Timed out or the connection dropped: start.gg may have got it
            throw new Error(`${e.message} (the set may still have been reported)`);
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

function constructGQLGame(index, game, data, startggSwapped) {
    const gameData = {
        "winnerId": game.winner == 1 ? data.team1.entrantId : data.team2.entrantId,
        "gameNum": index,
        "entrant1Score": startggSwapped ? game.team2[0].stocks : game.team1[0].stocks,
        "entrant2Score": startggSwapped ? game.team1[0].stocks : game.team2[0].stocks,
        "stageId": resolveStartggStage(game.stage),
        "selections": [
            {
                "entrantId": data.team1.entrantId,
                "characterId": resolveStartggCharacter(game.team1[0].character)
            },
            /*data?.isDoubles ? {
                "entrantId": data.team1.entrantId,
                "characterId": resolveStartggCharacter(game.team1[1].character)
            } : [],*/
            {
                "entrantId": data.team2.entrantId,
                "characterId": resolveStartggCharacter(game.team2[0].character)
            }/*,
            data?.isDoubles ? {
                "entrantId": data.team2.entrantId,
                "characterId": resolveStartggCharacter(game.team2[1].character)
            } : []    */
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