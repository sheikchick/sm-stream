const path = require("path");
const { access } = require("fs/promises");
const { randomUUID } = require("crypto");

const slpTools = require("./slpTools.js");
const logging = require("./logging.js");
const { SlippiGame } = require("@slippi/slippi-js");
const { readData, writeData, updateData, updateTournamentSets, tournamentFolder, DIRECTORY, MELEE, CREWS, CREWS_MODE, MATCHRESULT, CURRENTSET } = require("./data.js");
const { getTimecode, getDirectory } = require("./obs.js");
const recordLive = require("./recordLive.js");
const startgg = require("./startgg.js")
const { changeScene } = require('./obs.js');

const { delayPromiseStart, isGrandFinalRound, isGrandFinalReset } = require("./util.js")


const getFirstTo = (bestOf) => Math.ceil((bestOf || 3) / 2);

// "Grand Final(s)", "Grands", "GF"..., but not its reset
const isGrandFinal = (round) => isGrandFinalRound(round) && !isGrandFinalReset(round);

// A Grand Final or its reset
const isGrandFinalOrReset = isGrandFinalRound;

/** The set's players, sorted: a Grand Final and its reset have the same ones */
const setPlayers = (info) => [info.team1, info.team2]
    .flatMap((team) => team.players.slice(0, info.isDoubles ? 2 : 1))
    .map((player) => String(player?.name ?? "").trim())
    .sort();

const samePlayers = (a, b) => a.length === b.length && a.every((name, i) => name === b[i]);

/** A team of a set as saved and reported: entrant 1 is start.gg's first slot, swapped onto team 2 when startggSwapped */
const setTeam = (info, n) => {
    const team = info[`team${n}`];
    const [first, second] = info.startgg.startggSwapped
        ? [info.startgg.entrant2, info.startgg.entrant1]
        : [info.startgg.entrant1, info.startgg.entrant2];
    const entrant = n === 1 ? first : second;
    return {
        losers: team.losers,
        entrantId: entrant.id,
        names: [team.players[0].name, team.players[1].name]
    };
};

/** The set's start.gg side: what startgg.js reports, and the start of what checkSetEnd saves */
const startggSetData = (info, games) => ({
    team1: setTeam(info, 1),
    team2: setTeam(info, 2),
    round: info.round,
    setId: info.startgg.setId,
    games
});

/** Games are reported to start.gg as they end ("Report games in progress", which needs "Auto-submit sets") */
const reportsInProgress = () => config["start.gg"]["Auto-submit sets"] === "true"
    && config["start.gg"]["Report games in progress"] === "true";

/** Whether the round is a set checkSetStart tracks (not friendlies, crews or a bestOf of 0) */
const tracksSet = (info) => {
    const round = String(info.round ?? "").toLowerCase();
    return !round.includes("friendlies") && !round.includes("crews") && info.bestOf !== 0;
};

/**
 * The set being played lives in memory (global.currentSet, global.timecode) and in
 * current-set.json, so restarting the app mid-set keeps its games and VOD start.
 * `setRecording` is the recording the set started in, to spot OBS starting a new one.
 * `setInProgress` is true from the set's start until it's saved.
 * `heldVod` is a Grand Final the losers-side player won ({ group, folder, tournamentName, players }):
 * its VOD isn't cut when it ends but with its reset, as one VOD. See releaseHeldVod.
 */
let setRecording = "";
let setInProgress = false;
let heldVod = null;
// When the Melee game being played started (Date.now()), for a set started by an Update during it
let gameStartedAt = 0;

const saveCurrentSet = () => writeData(CURRENTSET, {
    inProgress: setInProgress,
    games: currentSet,
    timecode: global.timecode,
    recording: setRecording,
    heldVod
}).catch((e) => logging.error(`Failed to save current-set.json - ${e?.message ?? e}`));

/**
 * Cut a set's VOD after the 15s the recording runs on past its end ("Auto-output VODs"), or
 * write its .bat line straight away when that's off
 */
const outputVod = (set, tournamentName) => {
    const autoOutputVods = config["OBS"]["Output"]["Auto-output VODs"] === "true";
    if (autoOutputVods) logging.log("Saving VOD in 20s");
    setTimeout(() => { recordLive.createVod(set, tournamentName) }, autoOutputVods ? 20000 : 0);
};

/**
 * No reset is coming for the held Grand Final (start.gg has none, or another set started):
 * unlink it and cut its VOD on its own.
 */
const releaseHeldVod = (reason) => {
    const held = heldVod;
    if (!held) {
        return;
    }
    heldVod = null;
    saveCurrentSet();
    logging.log(`${reason}: saving the Grand Final's VOD on its own`);
    let grandFinal;
    updateTournamentSets(held.folder, (tournament) => {
        grandFinal = tournament.sets.find((set) => set.vodGroup === held.group);
        if (!grandFinal) {
            return undefined;
        }
        delete grandFinal.vodGroup;
        return tournament;
    })
        .then(() => {
            if (grandFinal && recordLive.hasTimecodes(grandFinal)) {
                outputVod(grandFinal, held.tournamentName);
            }
        })
        .catch((e) => logging.error(`Failed to save the Grand Final's VOD - ${e?.message ?? e}`));
};

/** The set being tracked: whether it has started and not been saved yet, and how many games it has counted */
exports.setTracking = () => ({ inProgress: setInProgress, games: currentSet.length });

/** Pick up the set that was being played when the app last stopped */
exports.loadCurrentSet = async () => {
    // No file yet: nothing to carry on (readData would log a missing file as an error)
    if (!(await access(DIRECTORY + CURRENTSET).then(() => true, () => false))) {
        return;
    }
    const saved = await readData(CURRENTSET);
    global.currentSet = saved.games;
    global.timecode = saved.timecode;
    setRecording = saved.recording;
    setInProgress = saved.inProgress;
    heldVod = saved.heldVod;
    if (saved.games.length && saved.timecode !== "") {
        logging.log(`Carrying on the current set: ${saved.games.length} game(s) already played`);
    }
};

/** Full path of the recording OBS is writing to, or "" */
const currentRecording = async () => {
    const directory = await getDirectory();
    if (!directory) {
        return "";
    }
    const file = await recordLive.getLatestRecordingFile(directory, { create: false });
    return file === recordLive.FILENOTFOUND ? "" : path.join(directory, file);
};

/**
 * Check if a new set has started and set up the info.json file appropriately
 */
exports.checkSetStart = (() => {
    const FRIENDLIES = 'friendlies';
    const CREWS = 'crews';

    return (info, isGameStart) => {
        const round = info.round?.toLowerCase();
        // A held Grand Final VOD waits for the reset: anything else means there isn't one
        if (heldVod && !(isGrandFinalOrReset(round) && tournamentFolder(info.tournament) === heldVod.folder
            && samePlayers(setPlayers(info), heldVod.players))) {
            releaseHeldVod("Another set started after the Grand Final");
        }
        if (round.includes(CREWS)) {
            currentSet = []; //clear set
            setInProgress = false;
            saveCurrentSet();
        } else if (!round.includes(FRIENDLIES) && info.bestOf !== 0) {
            const firstTo = getFirstTo(info.bestOf);
            const p1Score = info.team1.score;
            const p2Score = info.team2.score;
            const totalScore = p1Score + p2Score;

            if (p1Score >= firstTo || p2Score >= firstTo || totalScore === 0 || (p1Score == 0 && p2Score == 0)) {
                logging.log('New set detected');
                if (isGrandFinalRound(round) && totalScore) {
                    logging.log('Grand Final reset detected. Both players now in losers')
                    info.team1.losers = true;
                    info.team2.losers = true;
                }

                info.team1.score = 0;
                info.team2.score = 0;
                currentSet = [];
                setInProgress = true;
                saveCurrentSet();

                if (isGameStart || !global.timecode) {
                    // An Update during a game starts the set at that game's start
                    const sinceGameStart = !isGameStart && gameStartedAt ? Date.now() - gameStartedAt : 0;
                    getTimecode().then(async (timecode) => {
                        global.timecode = recordLive.timecodeOffset(timecode, -5000 - sinceGameStart); //start the auto recording 5 seconds earlier
                        setRecording = await currentRecording();
                        saveCurrentSet();
                    });
                }
            }
        }
    };
})();

/** A game as saved, with its teams the other way round */
const swapGameTeams = (game) => ({ ...game, team1: game.team2, team2: game.team1, winner: 3 - game.winner });

/** Whether a Melee game that counts is being played (not a crews game or handwarmers) */
const meleeGameCounting = () => global.gameInProgress && global.gameMode !== CREWS_MODE && !global.handwarmers;

/**
 * The Melee page replaced the set being played, in progress on start.gg, with another start.gg
 * set (/update-melee's `replace`). Runs in that Update's melee.json change, before checkSetStart.
 * Carrying the score keeps the games, swapped with the score when the new set has the teams the
 * other way round. Resetting it drops them and the VOD start, so the new set's is taken when its
 * first game starts (during a game, at that game's start: checkSetStart).
 * @param {object} info     melee.json as the page sent it, changed here
 * @param {object} current  melee.json before the Update
 * @param {{carry: boolean, swap: boolean}} options
 */
exports.replaceSet = (info, current, { carry, swap }) => {
    if (carry) {
        const scores = [current.team1.score, current.team2.score];
        [info.team1.score, info.team2.score] = swap ? scores.reverse() : scores;
        if (swap) {
            currentSet = currentSet.map(swapGameTeams);
        }
    } else {
        info.team1.score = 0;
        info.team2.score = 0;
        currentSet = [];
        global.timecode = "";
        setRecording = "";
        setInProgress = false;
    }
    saveCurrentSet();
};

/**
 * After replaceSet, with "Report games in progress": a set whose score was carried, or whose first
 * game is being played, is marked in progress (and put on the stream) now, as its first game
 * would have; a carried score's games are reported to it. Otherwise its first game does that.
 * @param {object} info  melee.json as written
 */
exports.afterSetReplaced = (info, carry) => {
    if (!reportsInProgress() || !tracksSet(info) || !info.startgg.setId || !(carry || meleeGameCounting())) {
        return;
    }
    startgg.markSetInProgress(info.startgg.setId)
        .catch((e) => logging.error(`Failed to mark start.gg set ${info.startgg.setId} as in progress - ${e?.message ?? e}`));
    if (carry && currentSet.length) {
        startgg.reportGamesInProgress(startggSetData(info, [...currentSet]), info.startgg.startggSwapped)
            .catch((e) => logging.error(`Failed to report the games so far to start.gg - ${e?.message ?? e}`));
    }
};

/**
 * A reported Grand Final that the losers-side player won goes to a reset: load the reset's
 * start.gg set into melee.json (set, entrants, round, both teams from losers), so it is reported
 * when it ends. The scores are left for checkSetStart to reset when its first game starts.
 * @param {object} data           the Grand Final as checkSetEnd saved it
 * @param {object[]} reportedSets the sets start.gg returned for the report
 */
const loadGrandFinalReset = async (data, reportedSets) => {
    const reset = await startgg.findGrandFinalReset(data, reportedSets);
    if (!reset) {
        logging.log("No Grand Final Reset on start.gg: the set is over");
        return;
    }
    const [slot1, slot2] = reset.slots;
    let loaded = false;
    await updateData(MELEE, (info) => {
        // Someone loaded another set in the meantime: leave it
        if (String(info.startgg.setId) !== String(data.setId)) {
            return undefined;
        }
        loaded = true;
        // The reset has the Grand Final's entrants: keep the names the page gave them (gamer tags),
        // as start.gg's entrant name carries a singles player's prefix ("Prefix | Tag")
        const known = [info.startgg.entrant1, info.startgg.entrant2];
        const entrantName = (entrant) =>
            known.find((e) => String(e.id) === String(entrant.id) && e.name)?.name ?? entrant.name;
        info.startgg = {
            ...info.startgg,
            entrant1: { ...info.startgg.entrant1, id: String(slot1.entrant.id), name: entrantName(slot1.entrant) },
            entrant2: { ...info.startgg.entrant2, id: String(slot2.entrant.id), name: entrantName(slot2.entrant) },
            round: reset.fullRoundText,
            setId: String(reset.id),
            // The reset's slots can be the other way round from the Grand Final's
            startggSwapped: String(slot1.entrant.id) === String(data.team2.entrantId)
        };
        info.round = reset.fullRoundText;
        info.team1.losers = true;
        info.team2.losers = true;
        return info;
    });
    if (loaded) {
        logging.log(`Loaded the ${reset.fullRoundText} from start.gg (set ${reset.id})`);
    } else {
        logging.log(`Found the ${reset.fullRoundText} on start.gg (set ${reset.id}), but another set has been loaded since, so it was left alone`);
    }
};

/**
 * Used to ascertain whether or not a set has ended.
 * On a set end will write the set information to match-result.json; to /data/json/{tournamentName}/tournamentSets.json;
 * and if enabled in the config, will create the output .mp4 file corresponding to the set.
 */
const checkSetEnd = async (info) => {
    /** afterSave(tournament) runs once the set is written, with the file's sets (null if writing failed) */
    const saveSet = (tournamentFolder, data, info, afterSave) => {
        updateTournamentSets(tournamentFolder, (tournament) => {
            // Files from before tournament names were stored take the name of the set being added
            if (!tournament.named && info.tournament) {
                tournament.tournamentName = info.tournament;
            }
            tournament.sets.push(data);
            return tournament;
        }, { create: true })
            .then((tournament) => {
                logging.log(`Match data "${info.team1.players[0].name} vs ${info.team2.players[0].name}" written to /${tournamentFolder}/`)
                afterSave(tournament)
                global.timecode = ""
                setInProgress = false
                saveCurrentSet()
                // Submit to start.gg. A set already completed there (e.g. a money match played after
                // Grand Finals without loading its own set) isn't reported: submitStartggSet checks
                if (config["start.gg"]["Auto-submit sets"] === "true") {
                    startgg.submitStartggSet(data, info.startgg.startggSwapped)
                        .then((reportedSets) => {
                            if (reportedSets && isGrandFinal(info.round)) {
                                return loadGrandFinalReset(data, reportedSets)
                            }
                        })
                        .catch((e) => logging.error(`Failed to load the Grand Final Reset - ${e?.message ?? e}`))
                }
                //write to match-result for data purposes
                writeData(MATCHRESULT, data)
                    .then(() => {
                        logging.log(`Wrote match data to match-result.json`)
                    })
                    .catch((e) => {
                        logging.error(`Failed to write match-result.json: ${e}`);
                    });
            })
            .catch((e) => {
                // Log the set itself, so it can be added back by hand
                logging.error(`Failed to save the set to /${tournamentFolder}/ - ${e?.message ?? e}`);
                logging.error(JSON.stringify(data));
                afterSave(null);
                saveCurrentSet();
            });
    }

    const firstTo = getFirstTo(info.bestOf);
    if (info.team1.score >= firstTo || info.team2.score >= firstTo) {
        getTimecode()
            .then((finalTimecode) => {
                getDirectory()
                    .then((directory) => {
                        recordLive.getLatestRecordingFile(directory)
                            .then((vod) => {
                                const recording = directory ? path.join(directory, vod) : vod
                                if (setRecording && recording !== setRecording) {
                                    logging.warn(`OBS started a new recording during this set: it began in "${setRecording}" but is saved with "${recording}". Check its times on the Set History page.`)
                                }
                                const winner = info.team1.score >= firstTo ? 1 : info.team2.score >= firstTo ? 2 : 0 //0 should never occur
                                const folder = tournamentFolder(info.tournament)
                                const players = setPlayers(info)
                                const [winnerTeam, loserTeam] = winner === 2 ? [info.team2, info.team1] : [info.team1, info.team2]
                                // The reset of a held Grand Final shares its VOD, if it's in the same recording
                                // (otherwise the Grand Final is cut on its own). A Grand Final the losers-side
                                // player won goes to a reset, so it holds its VOD for that.
                                const resetOfHeld = !!heldVod && heldVod.folder === folder
                                    && isGrandFinalOrReset(info.round) && samePlayers(players, heldVod.players)
                                const isHeldReset = resetOfHeld && heldVod.recording === recording
                                if (resetOfHeld && !isHeldReset) {
                                    releaseHeldVod("The reset is in a different recording from the Grand Final")
                                }
                                const holdsVod = !isHeldReset && isGrandFinal(info.round)
                                    && winnerTeam.losers && !loserTeam.losers
                                const vodGroup = isHeldReset ? heldVod.group : holdsVod ? randomUUID() : undefined
                                const set = startggSetData(info, currentSet)
                                const data = {
                                    team1: set.team1,
                                    team2: set.team2,
                                    round: set.round,
                                    vod: recording,
                                    setId: set.setId,
                                    winner: winner,
                                    timecodes: [timecode, recordLive.timecodeOffset(finalTimecode, 15000)],
                                    ...(vodGroup ? { vodGroup } : {}),
                                    isDoubles: info.isDoubles,
                                    games: currentSet
                                }
                                saveSet(folder, data, info, (tournament) => {
                                    if (isHeldReset) {
                                        heldVod = null
                                    } else if (holdsVod) {
                                        heldVod = { group: vodGroup, folder, tournamentName: info.tournament ?? "", players, recording }
                                        logging.log("The losers-side player won the Grand Final: its VOD will be saved with the reset, as one VOD")
                                        return
                                    }
                                    // The .bat line is always written, but only if OBS was recording at set end
                                    if (!finalTimecode) {
                                        return
                                    }
                                    if (!isHeldReset || !tournament) {
                                        outputVod(data, info.tournament)
                                        return
                                    }
                                    const { vod, linked } = recordLive.vodOf(tournament.sets, data)
                                    if (recordLive.hasTimecodes(vod)) {
                                        outputVod(vod, info.tournament)
                                    } else {
                                        // The Grand Final has no times (OBS wasn't recording when it ended)
                                        logging.warn("The Grand Final has no times, so the reset's VOD is saved on its own")
                                        linked.filter(recordLive.hasTimecodes).forEach((set) => outputVod(set, info.tournament))
                                    }
                                })
                            })
                    })
            })
    }
};

exports.test = async (path) => {
    const game = new SlippiGame(path);
    const settings = game.getSettings();
    const teams = slpTools.getSlippiTeams(settings.players);

    for (let player of settings.players) {
        if (player.connectCode !== "") {
            logging.log(`Port ${player.port} - ${player.displayName} (${player.connectCode})`)
        }
    }
}

/**
 * Mark the game being played as handwarmers, or score it after all. A handwarmer game changes no
 * score, stocks or set and isn't reported; the mark lasts until the game ends (cleared in gameStart
 * and gameEnd). With "Swap scenes on handwarmers", marking shows the Game end scene and unmarking
 * a game still being played goes back to the Game scene.
 * @param {boolean} on
 */
exports.setHandwarmers = (on) => {
    if (global.handwarmers === on) {
        return;
    }
    global.handwarmers = on;
    logging.log(on ? "Game marked as handwarmers: not scored" : "Handwarmers mark removed: the game will be scored");
    const scenes = config["OBS"]["Scenes"];
    if (on) {
        changeScene(scenes["Game end scene"], { handwarmersSwap: true });
    } else if (global.gameInProgress) {
        changeScene(scenes["Game scene"], { handwarmersSwap: true });
    }
};

/* ---------- Crews mode: Slippi updates crews.json instead of the Melee set ---------- */

// Crew 1 is the lower port, as team 1 is in Melee mode
const crewTeams = (info) => [info.team1, info.team2];

/** A crew's main members (fixCrewsJSON puts them before the reserves, so `active` indexes both) */
const crewMain = (team) => team.players.filter((p) => !p.reserve);

const isOneVsOne = (teams) => slpTools.isTwoEvenTeams(teams) && teams[0].length === 1;

/**
 * A crews game starts: a crew whose active member has no stocks left brings in the next main member
 * who has some (the operator usually picks who's next; this only covers it when they haven't), and
 * each active member gets the character and colour they're playing.
 */
const crewsGameStart = async (settings, teams) => {
    if (!isOneVsOne(teams)) {
        logging.log(`Crews: not a 1v1 game (${teams.map((t) => t.length).join("v")}), not tracked.`);
        return;
    }
    await updateData(CREWS, (info) => {
        crewTeams(info).forEach((team, n) => {
            const main = crewMain(team);
            if (main[team.active].stocks === 0) {
                for (let step = 1; step < main.length; step++) {
                    const i = (team.active + step) % main.length;
                    if (main[i].stocks > 0) {
                        logging.log(`Crews: ${team.name} member ${team.active + 1} is out, member ${i + 1} (${main[i].name || "unnamed"}) is playing now`);
                        team.active = i;
                        break;
                    }
                }
            }
            const { character, colour } = slpTools.getCharacter(teams[n][0]);
            if (character) {
                main[team.active].character = character;
                main[team.active].colour = colour || "";
            }
        });
        return info;
    });
};

/** Sheik/Zelda transforms during a crews game: update the active member's character */
const crewsGameMid = async (gameObj) => {
    const { game, teams } = gameObj;
    try {
        if (!isOneVsOne(teams)) {
            return;
        }
        const playersLatestFrame = game.getLatestFrame()?.players;
        if (!playersLatestFrame) {
            return;
        }
        const latest = teams.map(([p]) => slpTools.getLatestCharacter(p, playersLatestFrame));
        const key = JSON.stringify(latest);
        if (key === gameObj.lastCharacters) {
            return;
        }
        await updateData(CREWS, (info) => {
            crewTeams(info).forEach((team, n) => {
                if (latest[n]) {
                    crewMain(team)[team.active].character = latest[n];
                }
            });
            return info;
        });
        gameObj.lastCharacters = key;
    } catch (e) {
        logging.error(e);
    }
};

/**
 * A crews game ends: each active member keeps the stocks they had left in-game, but never more than
 * they had before (only the operator adds stocks). A member left with none is out; the next one is
 * brought in when the next game starts. A quit-out (LRA+Start) works the same way: stocks lost
 * before it count, and one where no stock was lost changes nothing. No set, VOD or start.gg report.
 */
const crewsGameEnd = async (game, settings, teams, handwarmers) => {
    if (handwarmers) {
        logging.log("Crews: handwarmers, stocks not changed.");
        return;
    }
    const debug = config["Slippi"]["Debug Mode"] === "true";
    const showScene = (scene) => {
        if (!slpTools.hasCPU(settings) || debug) {
            delayPromiseStart(1000, () => changeScene(scene));
        }
    };
    if (!isOneVsOne(teams) || (slpTools.hasCPU(settings) && !debug)) {
        logging.log("Crews: not a 1v1 between players, stocks not changed.");
        showScene(config["OBS"]["Scenes"]["Game end scene"]);
        return;
    }
    if (slpTools.isDraw(game)) {
        logging.log("Crews: draw, stocks not changed. The sudden death decides it.");
        return;
    }
    const playersLatestFrame = game.getLatestFrame()?.players;
    if (!playersLatestFrame) {
        logging.warn("Crews: couldn't read the end of the game, stocks not changed.");
        return;
    }
    const info = await updateData(CREWS, (info) => {
        crewTeams(info).forEach((team, n) => {
            const member = crewMain(team)[team.active];
            const left = playersLatestFrame[teams[n][0].playerIndex]?.post?.stocksRemaining;
            if (Number.isFinite(left)) {
                // Never more than before, nor than Max stocks (a 4-stock game played in a 3-stock crew battle)
                member.stocks = Math.min(member.stocks, left, info.stocksPerPlayer);
            }
        });
        return info;
    });
    const summary = crewTeams(info).map((team) => {
        const member = crewMain(team)[team.active];
        return `${member.name || team.name}: ${member.stocks ? `${member.stocks} stock${member.stocks === 1 ? "" : "s"} left` : "out"}`;
    });
    logging.log(`Crews game over - ${summary.join(", ")}`);
    // A crew with no stocks left has lost the crew battle
    const crewOut = crewTeams(info).some((team) => crewMain(team).every((p) => p.stocks === 0));
    showScene(config["OBS"]["Scenes"][crewOut ? "Set end scene" : "Game end scene"]);
};

/**
 * Executed on game start
 * @param {string|SlippiGame} source  Path to the .slp file, or the game so far from a live connection (realtime.js)
 * @returns         Write output to melee.json; resolves to null if the file does not contain
 *                  the game-start block yet (Slippi is still writing it)
 */
exports.gameStart = async (source) => {
    const game = typeof source === "string" ? new SlippiGame(source, { processOnTheFly: true }) : source;
    const settings = game.getSettings();
    if (!settings?.players?.length) {
        return null;
    }
    const teams = slpTools.getSlippiTeams(settings.players);
    // The game counts towards whichever page is in use now, to its end (see data.fixMode)
    const mode = global.mode;
    global.gameMode = mode;
    // A handwarmers mark is for one game only
    global.handwarmers = false;

    //Change scene to GameScene if game has been played for less than 10 seconds to avoid mismatched scenes when streaming Netplay
    const framesPlayed = game.getStats()?.playableFrameCount;
    // Read part-way through (e.g. after a restart), the game started that many frames ago
    gameStartedAt = Date.now() - (framesPlayed ?? 0) * 1000 / 60;
    if (framesPlayed < 600) {
        if (!slpTools.hasCPU(settings) || config["Slippi"]["Debug Mode"] === "true") {
            changeScene(config["OBS"]["Scenes"]["Game scene"])
        }
    }

    //For online sets, log the information of ports
    for (let player of settings.players) {
        if (player.connectCode !== "") {
            logging.log(`Port ${player.port} - ${player.displayName} (${player.connectCode})`)
        }
    }

    // Crews mode: the crew battle is updated instead, and the Melee set (melee.json, set tracking,
    // VODs, start.gg) is left alone
    if (mode === CREWS_MODE) {
        await crewsGameStart(settings, teams);
        return { game, settings, teams, mode };
    }

    // Only 1v1s and 2v2s are tracked (Debug Mode too): a free-for-all, 1v2 or 3-player game
    // leaves the overlay, scores and set alone
    if (!slpTools.isTwoEvenTeams(teams)) {
        logging.log(`Not a 1v1 or 2v2 game (${teams.map((t) => t.length).join("v")}), not tracked.`);
        return { game, settings, teams, mode };
    }

    const info = await updateData(MELEE, (info) => {
        // A sudden death continues a drawn game, so it can't start a new set (at 0-0 it would
        // otherwise look like one and move the VOD start past the drawn game)
        if (!slpTools.isSuddenDeath(settings)) {
            this.checkSetStart(info, true);
        }
        teams.forEach(([p1, p2 = {}], index) => {
            const p1Data = slpTools.getCharacter(p1);
            const p2Data = slpTools.getCharacter(p2);
            info[`team${index + 1}`].players[0] = {
                ...info[`team${index + 1}`].players[0],
                ...p1Data,
                port: p1.port
            };
            if (settings.players.length === 4) {
                info.isDoubles = true
                info[`team${index + 1}`].players[1] = {
                    ...info[`team${index + 1}`].players[1],
                    ...p2Data,
                    port: p2.port
                };
                //TODO: send isDoubles indicator
            } else {
                info.isDoubles = false
                //TODO: send isDoubles indicator
            }
        });
        return info;
    });

    // The set's first game: mark it as in progress on start.gg
    if (!slpTools.isSuddenDeath(settings) && reportsInProgress() && tracksSet(info)
        && info.startgg.setId && currentSet.length === 0) {
        startgg.markSetInProgress(info.startgg.setId)
            .catch((e) => logging.error(`Failed to mark start.gg set ${info.startgg.setId} as in progress - ${e?.message ?? e}`));
    }

    return { game, settings, teams, mode };
};


/**
 * Literally only used so that the overlay updates when Zelda/Sheik transforms mid-game.
 * Character info in game.getSettings() does not update when Zelda/Sheik transforms, so we instead
 * get this info from game.getLatestFrame().
 * @param {SlippiGame} game                 Slippi game object
 * @param {*} settings                      Settings of the slippi game
 * @param {slpTools.getSlippiTeams} teams   Teams in play
 * @returns         Write output to info.json
 */
exports.gameMid = async (gameObj) => {
    const { game, teams } = gameObj;
    if (gameObj.mode === CREWS_MODE) {
        return crewsGameMid(gameObj);
    }
    try {
        if (slpTools.isTwoEvenTeams(teams)) {
            const playersLatestFrame = game.getLatestFrame()?.players;
            if (!playersLatestFrame) {
                logging.warn("Warning in gameMid - game.getLatestFrame() failed")
                return
            }
            const latest = teams.map(([p, pd = {}]) => [
                slpTools.getLatestCharacter(p, playersLatestFrame),
                slpTools.getLatestCharacter(pd, playersLatestFrame)
            ]);
            // Characters only change mid-game on a Sheik/Zelda transform, so only write melee.json when
            // they differ from what this game last wrote. This also leaves UI edits alone the rest of the time.
            const key = JSON.stringify(latest);
            if (key === gameObj.lastCharacters) {
                return;
            }
            await updateData(MELEE, (info) => {
                latest.forEach(([p1char, p2char], index) => {
                    if (p1char) info[`team${index + 1}`].players[0].character = p1char
                    if (p2char) info[`team${index + 1}`].players[1].character = p2char
                });
                return info;
            });
            gameObj.lastCharacters = key;
        }
    } catch (e) {
        logging.error(e)
    }
};

/**
 * Executes on the end of a game
 * @param {SlippiGame} game                 Slippi game object
 * @param {*} settings                      Settings of the slippi game
 * @param {slpTools.getSlippiTeams} teams   Teams in play
 * @returns                                 Promise to write output to info.json
 */
exports.gameEnd = async ({ game, settings, teams, mode }) => {
    global.gameInProgress = false;
    // Marked as handwarmers on the Melee or Crews page while it was played (setHandwarmers)
    const handwarmers = global.handwarmers;
    global.handwarmers = false;
    if (mode === CREWS_MODE) {
        return crewsGameEnd(game, settings, teams, handwarmers);
    }
    // Not scored, not added to the set, no scene change (marking it already showed the Game end scene)
    if (handwarmers) {
        logging.log("Handwarmers: game not scored.");
        return;
    }
    // Not scored: a game that isn't a 1v1 or 2v2 (even in Debug Mode, which only lets through
    // short, low-damage or LRA-Start games), or with Debug Mode off one isValidGame refuses
    if (!slpTools.isTwoEvenTeams(teams)
        || (config["Slippi"]["Debug Mode"] === "false" && !slpTools.isValidGame(game))) {
        if (!slpTools.hasCPU(settings) || config["Slippi"]["Debug Mode"] === "true") {
            changeScene(config["OBS"]["Scenes"]["Game end scene"])
        }
        return;
    }

    // Melee follows a draw with a sudden death, which is scored instead; no scene change,
    // as Melee goes straight into it without a results screen
    if (slpTools.isDraw(game)) {
        logging.log("Draw: every player lost their last stock on the same frame, game not scored. The sudden death decides it.");
        return;
    }

    const winner = slpTools.getWinner(game);

    if (winner.length != Math.floor(settings.players.length / 2)) {
        logging.log("Too many or no winners in game, draw?");
        return;
    }

    const winnerPlayerNumber = teams
        .findIndex((t) => t.find(({ playerIndex }) => playerIndex === winner[0].playerIndex)) + 1;

    if (winnerPlayerNumber !== 1 && winnerPlayerNumber !== 2) {
        logging.warn("Could not match the winner to one of the two teams, game not scored.");
        return;
    }

    logging.log(`Team ${winnerPlayerNumber} wins game.`);

    const winnerKey = `team${winnerPlayerNumber}`;
    const info = await updateData(MELEE, (info) => {
        info[winnerKey].score = (info[winnerKey].score || 0) + 1;
        return info;
    });

    if (info[winnerKey].score === getFirstTo(info.bestOf)) {
        //set ended
        delayPromiseStart(1000, () => changeScene(config["OBS"]["Scenes"]["Set end scene"]))
    } else {
        //game ended
        delayPromiseStart(1000, () => changeScene(config["OBS"]["Scenes"]["Game end scene"]))
    }

    // Update match data and/or match-result.json
    const { players: playersLatestFrame } = game.getLatestFrame();

    const gameData = teams.reduce((acc, [player, playerDoubles], index) => {
        const key = index + 1

        //for Sheik/Zelda, record whichever was played most this game
        const p1Char = slpTools.getCharacter(player)
        let p2Char = ""
        if (p1Char.character === "zelda" || p1Char.character === "sheik") {
            p1Char.character = slpTools.getMostPlayedSheikZelda(game, player.playerIndex) || p1Char.character;
        }
        if (settings.players.length === 4) {
            p2Char = slpTools.getCharacter(playerDoubles)
            if (p2Char.character === "zelda" || p2Char.character === "sheik") {
                p2Char.character = slpTools.getMostPlayedSheikZelda(game, playerDoubles.playerIndex) || p2Char.character;
            }
        }

        acc[`team${key}`] = [
            {
                ...p1Char,
                stocks: playersLatestFrame[player.playerIndex]?.post.stocksRemaining || 0
            },
            (settings.players.length === 4
                ? {
                    ...p2Char,
                    stocks: playersLatestFrame[playerDoubles.playerIndex]?.post.stocksRemaining || 0
                }
                : {})
        ];
        return acc;
    }, {
        stage: slpTools.matchStage(settings.stageId),
        winner: winnerPlayerNumber
    });

    // Friendlies (or any round checkSetStart doesn't track) keep their score only: no set is
    // saved or reported, and their games stay out of the next set's
    if (!tracksSet(info)) {
        return;
    }

    currentSet.push(gameData);
    saveCurrentSet();

    // A game that doesn't end the set goes to start.gg straight away, without a winner so the set
    // stays in progress; the last game is reported with the set (checkSetEnd)
    const firstTo = getFirstTo(info.bestOf);
    const setEnded = info.team1.score >= firstTo || info.team2.score >= firstTo;
    if (!setEnded && reportsInProgress() && info.startgg.setId) {
        startgg.reportGamesInProgress(startggSetData(info, [...currentSet]), info.startgg.startggSwapped)
            .catch((e) => logging.error(`Failed to report the game to start.gg - ${e?.message ?? e}`));
    }

    await checkSetEnd(info);
};