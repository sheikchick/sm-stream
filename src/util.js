const logging = require("./logging.js");

exports.delayPromiseStart = (timeout, fn) => new Promise((resolve, reject) => {
    setTimeout(() => {
        fn().then(resolve).catch(reject);
    }, timeout);
});

exports.msToHHmmss = (ms) => {
    let seconds = parseInt(ms / 1000);
    
    const hours = parseInt(seconds / 3600);
    seconds = seconds % 3600;

    const minutes = parseInt(seconds / 60);
    seconds = seconds % 60;

    return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
};

/**
 * Removes illegal filename characters from a given string
 * @param {string} string   Input string
 * @returns {string}        String with removed characters
 */
exports.replaceIllegal = (string) => {
    return string.replace(/[/\\?%*:|"<>]/g, '');
}

/*
 * Grand Final rounds, as start.gg names them or as typed by hand: "Grand Final(s)", "Grands", "GF",
 * "GFs", and the reset as "... Reset", "GFR" or "GF2". src/scripts/common.js has the same regexes
 * for the pages: keep them in step.
 */
const GRAND_FINAL = /\b(grand\s*finals?|grands|gfs?|gfr|gf2)\b/i;
const RESET = /\b(reset|gfr|gf2)\b/i;

/** A Grand Final or its reset: the only rounds a team can be marked as from losers (teamN.losers) */
exports.isGrandFinalRound = (round) => GRAND_FINAL.test(String(round ?? ""));

/** A Grand Final's reset, where both teams come from losers */
exports.isGrandFinalReset = (round) => this.isGrandFinalRound(round) && RESET.test(String(round ?? ""));

/**
 * Whether a saved set (tournament-sets.json) was doubles. The games decide: each game records a
 * second character per team only when the replay had 4 players. A set's own isDoubles flag is only
 * the overlay's toggle at set end (gameStart sets it from each game), so it's used only for a set
 * with no games.
 */
exports.isDoublesSet = (set) => Array.isArray(set?.games) && set.games.length
    ? set.games.some((game) => [game?.team1, game?.team2]
        .some((team) => Array.isArray(team) && team.filter((player) => player?.character).length > 1))
    : !!set?.isDoubles;
