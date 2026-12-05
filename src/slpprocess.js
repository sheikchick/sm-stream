const path = require("path");

const slpTools = require("./slptools.js");
const logging = require("./logging.js");
const { SlippiGame } = require("@slippi/slippi-js");
const { readData, writeData, updateData, MELEE, MATCHRESULT, TOURNAMENTSETS } = require("./data.js");
const { appendFile, readFile, writeFile, mkdir } = require("fs/promises");
const { getTimecode, getDirectory } = require("./obs.js");
const recordLive = require("./recordlive.js");
const startgg = require("./startgg.js")
const { changeScene } = require('./obs.js');

const { delayPromiseStart } = require("./util.js")

const FORMAT = "utf8";

const getFirstTo = (bestOf) => Math.ceil((bestOf || 3) / 2);

/**
 * Check if a new set has started and set up the info.json file appropriately
 */
exports.checkSetStart = (() => {
    const FRIENDLIES = 'friendlies';
    const CREWS = 'crews';
    const gf = "grand final";
    const l = " (L)";
    const lRegex = /\s*(?:\(L\))?$/;

    return (info, isGameStart) => {
        const round = info.round?.toLowerCase();
        if (round.includes(CREWS)) {
            currentSet = []; //clear set
        } else if (!round.includes(FRIENDLIES) && info.bestOf !== 0) {
            const firstTo = getFirstTo(info.bestOf);
            const p1Score = info.team1.score;
            const p2Score = info.team2.score;
            const totalScore = p1Score + p2Score;

            if (p1Score >= firstTo || p2Score >= firstTo || totalScore === 0 || (p1Score == 0 && p2Score == 0)) {
                logging.log('New set detected');
                if (round.includes(gf) && totalScore) {
                    logging.log('Grand Final reset detected. Both players now in losers')
                    info.team1.players[0].name = info.team1.players[0].name.replace(lRegex, l);
                    info.team2.players[0].name = info.team2.players[0].name.replace(lRegex, l);
                }

                info.team1.score = 0;
                info.team2.score = 0;
                currentSet = [];

                if (isGameStart || !global.timecode) {
                    getTimecode().then((timecode) => {
                        global.timecode = recordLive.timecodeOffset(timecode, -5000); //start the auto recording 5 seconds earlier
                    });
                }
            }
        }
    };
})();

/**
 * Used to ascertain whether or not a set has ended.
 * On a set end will write the set information to match-result.json; to /data/json/{tournamentName}/tournamentSets.json;
 * and if enabled in the config, will create the output .mp4 file corresponding to the set.
 */
const checkSetEnd = async (info) => {
    const createFile = (jsonFile, data, info, tournamentName) => {
        appendFile(jsonFile, "", FORMAT)
            .then(() => {
                readFile(jsonFile, FORMAT)
                    .then((readFile) => {
                        var parsedFile
                        try {
                            parsedFile = JSON.parse(readFile)
                        } catch (e) {
                            parsedFile = []
                        }
                        parsedFile.push(data)
                        //write to tournament json file
                        writeFile(jsonFile, JSON.stringify(parsedFile), FORMAT)
                            .then(() => {
                                logging.log(`Match data "${info.team1.players[0].name} vs ${info.team2.players[0].name}" written to /${tournamentName}/`)
                                global.timecode = ""
                                //submit data to start.gg
                                if (config["start.gg"]["Auto-submit sets"] === "true") {
                                    startgg.submitStartggSet(data, info.startgg.startggSwapped)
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
                    })
            })
            .catch((e) =>
                logging.error(`Failed to write ${jsonFile}: ${e}`
                ));
    }

    const firstTo = getFirstTo(info.bestOf);
    if (info.team1.score >= firstTo || info.team2.score >= firstTo) {
        getTimecode()
            .then((finalTimecode) => {
                getDirectory()
                    .then((directory) => {
                        recordLive.getLatestRecordingFile(directory)
                            .then((vod) => {
                                const tournamentName = info.tournament ? info.tournament.replace(/[^a-z0-9]/gi, "-") : 'default'
                                const tournamentPath = path.join("data/json/tournaments/", tournamentName);
                                const jsonFile = path.join("data/json/tournaments/", tournamentName, TOURNAMENTSETS);
                                const winner = info.team1.score >= firstTo ? 1 : info.team2.score >= firstTo ? 2 : 0 //0 should never occur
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
                                    vod: directory ? path.join(directory, vod) : vod,
                                    setId: info.startgg.setId,
                                    winner: winner,
                                    timecodes: [timecode, recordLive.timecodeOffset(finalTimecode, 15000)],
                                    isDoubles: info.isDoubles,
                                    games: currentSet
                                }
                                //create the tournament folder (and data/json/tournaments/ if missing); no error if it exists
                                mkdir(tournamentPath, { recursive: true })
                                    .then(() => createFile(jsonFile, data, info, tournamentName))
                                    .catch((e) => logging.error(`Failed to create ${tournamentPath}: ${e}`))
                                // The .bat line is always written, but only if OBS was recording at set end
                                if (finalTimecode) {
                                    const autoOutputVods = config["OBS"]["Output"]["Auto-output VODs"] === "true"
                                    if (autoOutputVods) logging.log("Saving VOD in 20s")
                                    // wait so the recording covers the 15s after the set ends
                                    setTimeout(() => { recordLive.createVod(data, info.tournament) }, autoOutputVods ? 20000 : 0)
                                }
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

    await updateData(MELEE, (info) => {
        // A sudden death continues a drawn game, so it can't start a new set (at 0-0 it would
        // otherwise look like one and move the VOD start past the drawn game)
        if (!slpTools.isSuddenDeath(settings)) {
            this.checkSetStart(info, true);
        }
        if (teams.length === 2) {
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
        }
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
        if (teams?.length === 2) {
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
    //if debug mode disabled and if the game is not valid
    if (config["Slippi"]["Debug Mode"] === "false" && !slpTools.isValidGame(game)) {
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

    // Only 2-sided games can be scored (e.g. not a 4-player free-for-all, possible in Debug Mode)
    if (teams.length !== 2 || (winnerPlayerNumber !== 1 && winnerPlayerNumber !== 2)) {
        logging.warn(`Could not match the winner to one of two teams (${teams.length} teams), game not scored.`);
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

    await checkSetEnd(info);
};