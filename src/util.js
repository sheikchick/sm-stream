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
