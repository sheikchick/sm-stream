const path = require("path");
const { access } = require("fs/promises");
const { randomUUID } = require("crypto");

const slpTools = require("./slptools.js");
const logging = require("./logging.js");
const { SlippiGame } = require("@slippi/slippi-js");
const { readData, writeData, updateData, updateTournamentSets, tournamentFolder, DIRECTORY, MELEE, MATCHRESULT, CURRENTSET } = require("./data.js");
const { getTimecode, getDirectory } = require("./obs.js");
const recordLive = require("./recordlive.js");
const startgg = require("./startgg.js")
const { changeScene } = require('./obs.js');

const { delayPromiseStart } = require("./util.js")


const getFirstTo = (bestOf) => Math.ceil((bestOf || 3) / 2);

// Marks a Grand Final player as coming from losers: "Name" or "Name (L)" -> "Name (L)"
const markLoser = (name) => name.replace(/\s*(?:\(L\))?$/, " (L)");

const isLoser = (name = "") => /\(L\)\s*$/.test(name);

// "Grand Final(s)", but not its reset
const isGrandFinal = (round = "") => /grand final/i.test(round) && !/reset/i.test(round);

// "Grand Final(s)" or its reset
const isGrandFinalOrReset = (round = "") => /grand final/i.test(round);

/** The set's players without their " (L)" marks, sorted: a Grand Final and its reset have the same ones */
const setPlayers = (info) => [info.team1, info.team2]
    .flatMap((team) => team.players.slice(0, info.isDoubles ? 2 : 1))
    .map((player) => String(player?.name ?? "").replace(/\s*\(L\)\s*$/, "").trim())
    .sort();

const samePlayers = (a, b) => a.length === b.length && a.every((name, i) => name === b[i]);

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
    const gf = "grand final";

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
                if (round.includes(gf) && totalScore) {
                    logging.log('Grand Final reset detected. Both players now in losers')
                    info.team1.players[0].name = markLoser(info.team1.players[0].name);
                    info.team2.players[0].name = markLoser(info.team2.players[0].name);
                }

                info.team1.score = 0;
                info.team2.score = 0;
                currentSet = [];
                setInProgress = true;
                saveCurrentSet();

                if (isGameStart || !global.timecode) {
                    getTimecode().then(async (timecode) => {
                        global.timecode = recordLive.timecodeOffset(timecode, -5000); //start the auto recording 5 seconds earlier
                        setRecording = await currentRecording();
                        saveCurrentSet();
                    });
                }
            }
        }
    };
})();

/**
 * A reported Grand Final that the losers-side player won goes to a reset: load the reset's
 * start.gg set into melee.json (set, entrants, round, both players " (L)"), so it is reported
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
        info.startgg = {
            ...info.startgg,
            entrant1: { ...info.startgg.entrant1, id: String(slot1.entrant.id), name: slot1.entrant.name },
            entrant2: { ...info.startgg.entrant2, id: String(slot2.entrant.id), name: slot2.entrant.name },
            round: reset.fullRoundText,
            setId: String(reset.id),
            // The reset's slots can be the other way round from the Grand Final's
            startggSwapped: String(slot1.entrant.id) === String(data.team2.entrantId)
        };
        info.round = reset.fullRoundText;
        info.team1.players[0].name = markLoser(info.team1.players[0].name);
        info.team2.players[0].name = markLoser(info.team2.players[0].name);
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
                //submit data to start.gg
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
                                    && isLoser(winnerTeam.players[0].name) && !isLoser(loserTeam.players[0].name)
                                const vodGroup = isHeldReset ? heldVod.group : holdsVod ? randomUUID() : undefined
                                const data = {
                                    team1: {
                                        entrantId: info.startgg.startggSwapped ? info.startgg.entrant2.id : info.startgg.entrant1.id,
                                        names: [
                                            info.team1.players[0].name,
                                            info.team1.players[1].name
                                        ]
                                    },
                                    team2: {
                                        entrantId: info.startgg.startggSwapped ? info.startgg.entrant1.id : info.startgg.entrant2.id,
                                        names: [
                                            info.team2.players[0].name,
                                            info.team2.players[1].name
                                        ]
                                    },
                                    round: info.round,
                                    vod: recording,
                                    setId: info.startgg.setId,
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
 * Executed on game start
 * @param {*} path  Path to the .slp file
 * @returns         Write output to melee.json; resolves to null if the file does not contain
 *                  the game-start block yet (Slippi is still writing it)
 */
exports.gameStart = async (path) => {
    const game = new SlippiGame(path, { processOnTheFly: true });
    const settings = game.getSettings();
    if (!settings?.players?.length) {
        return null;
    }
    const teams = slpTools.getSlippiTeams(settings.players);

    //Change scene to GameScene if game has been played for less than 10 seconds to avoid mismatched scenes when streaming Netplay
    if (game.getStats()?.playableFrameCount < 600) {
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

    // Only 1v1s and 2v2s are tracked (Debug Mode too): a free-for-all, 1v2 or 3-player game
    // leaves the overlay, scores and set alone
    if (!slpTools.isTwoEvenTeams(teams)) {
        logging.log(`Not a 1v1 or 2v2 game (${teams.map((t) => t.length).join("v")}), not tracked.`);
        return { game, settings, teams };
    }

    await updateData(MELEE, (info) => {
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

    return { game, settings, teams };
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
exports.gameEnd = async ({ game, settings, teams }) => {
    global.gameInProgress = false;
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

    currentSet.push(gameData);
    saveCurrentSet();

    await checkSetEnd(info);
};