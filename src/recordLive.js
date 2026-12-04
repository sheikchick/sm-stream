const path = require("path");
const fs = require("fs/promises");
const ffmpeg = require("fluent-ffmpeg")

const logging = require("./logging.js");

const { msToHHmmss: msToHHmmss, replaceIllegal } = require("./util.js")

const FILENOTFOUND = "FILE NOT FOUND";

const createFfmpeg = () => {
    let path = config?.["OBS"]?.["ffmpeg Path"]
    let ffmpegInstance = new ffmpeg()
    logging.debugLog(path)
    if (typeof path !== "undefined") {
        if (path !== "") {
            logging.debugLog("Using custom ffmpeg path")
            ffmpegInstance.setFfmpegPath(path)
        }
    }
    return ffmpegInstance
}

exports.createVod = (data, tournamentName) => {
    try {
        const outputPath = config?.["OBS"]?.["VODs"]?.["Output path"] || path.join(process.cwd(), "vods")
        const tournamentFolder = tournamentName ? tournamentName.replace(/[^a-z0-9]/gi, "-") : 'default'
        const tournamentDir = path.join(outputPath, tournamentFolder)
        const p1Name = `${data.team1.names[0]}${data.isDoubles || false ? ` & ${data.team1.names[1]}` : ""}`
        const p2Name = `${data.team2.names[0]}${data.isDoubles || false ? ` & ${data.team2.names[1]}` : ""}`
        const setName = `${replaceIllegal(p1Name).trim()} vs ${replaceIllegal(p2Name).trim()} – ${replaceIllegal(tournamentName).trim()} – ${data.round.startsWith("Pools") ? "Pools" : replaceIllegal(data.round).trim()}.mp4`
        const startTimestamp = msToHHmmss(data.timecodes[0])
        const endTimestamp = msToHHmmss(data.timecodes[1])
        const command = `ffmpeg -ss ${startTimestamp} -to ${endTimestamp} -i "${data.vod}" -c copy -avoid_negative_ts make_zero "${setName}"\n`; //put -ss before -i to speed up ffmpeg
        const batFile = path.join(tournamentDir, `${tournamentFolder}_vods.bat`);

        fs.mkdir(tournamentDir, { recursive: true })
            //ensure bat is processed using utf8, repeated codes don't matter
            .then(() => fs.appendFile(batFile, "chcp 65001\n", "utf8"))
            .then(() => fs.appendFile(batFile, command, "utf8"))
            .then(() => saveVodFile(data.vod, startTimestamp, msToHHmmss(data.timecodes[1] - data.timecodes[0]), path.join(tournamentDir, setName)))
            .catch((e) => logging.error(`Cannot create VOD - ${e?.message ?? e}`))
    } catch (e) {
        logging.error("Cannot create VOD - " + e)
    }
}

const saveVodFile = (vod, startTimestamp, videoLength, outputPath) => new Promise((resolve, reject) => {
    if (config["OBS"]["VODs"]["Auto-record"] !== "true") {
        logging.debugLog(`Auto-record disabled, not saving VOD`);
        resolve();
    }
    var command = createFfmpeg();
    command
        .input(vod)
        .setStartTime(startTimestamp)
        .setDuration(videoLength)
        .outputOptions(
            [
                '-c copy',
                '-avoid_negative_ts make_zero'
            ]
        )
        .on("start", function (commandLine) {
            logging.log(`Creating VOD output for '${path.basename(outputPath)}'`);
            logging.debugLog(commandLine)
        })
        .on("error", function (e) {
            logging.error(e)
            reject(e)
        })
        .on('end', function () {
            logging.log(`VOD output completed, saved to '${outputPath}'`)
            resolve()
        })
        .saveToFile(outputPath)
});

/**
 * Cut the last "Clip Length" seconds before `timecode` out of the latest OBS recording.
 * Rejects (rather than hanging) if OBS is not connected or not recording, or the recording file can't be found.
 */
exports.saveClip = async (folderName, timecode, tournamentName) => {
    await rejectIfObsNotRecording();

    const outputPath = config?.["OBS"]?.["VODs"]?.["Output path"] || path.join(process.cwd(), "vods")
    const tournamentFolder = tournamentName ? tournamentName.replace(/[^a-z0-9]/gi, "-") : 'default'
    const tournamentDir = path.join(outputPath, tournamentFolder)
    const clipDir = path.join(tournamentDir, "clips", folderName)

    const response = await global.obs.call('GetRecordDirectory');
    const recordDirectory = path.join(response.recordDirectory, folderName);
    const vod = await this.getLatestRecordingFile(recordDirectory);

    const clipLength = msToHHmmss(parseInt(config["OBS"]["Clip Length"]) * 1000)
    const startTimestamp = msToHHmmss(this.timecodeOffset(timecode, -(parseInt(config["OBS"]["Clip Length"]) * 1000)));
    const endTimestamp = msToHHmmss(timecode);

    const command = `ffmpeg -ss ${startTimestamp} -to ${endTimestamp} -i "${path.join(recordDirectory, vod)}" -c copy -avoid_negative_ts make_zero "${timecode}.mp4"\n`; //put -ss before -i to speed up ffmpeg
    const batFile = path.join(clipDir, `${tournamentFolder}_clips.bat`);
    await fs.mkdir(clipDir, { recursive: true });
    //ensure bat is processed using utf8, repeated codes don't matter
    await fs.appendFile(batFile, "chcp 65001\n", "utf8");
    await fs.appendFile(batFile, command, "utf8");
    logging.log(`Command to extract clip from vertical VoD saved to ${batFile}`);

    if (vod === FILENOTFOUND) {
        logging.log("Unable to find VoD. Command saved with placeholder filename")
        throw new Error(`No recording found in '${recordDirectory}'`);
    }
    logging.debugLog("Attempting to saveClipFile")
    await saveClipFile(path.join(recordDirectory, vod), startTimestamp, clipLength, path.join(clipDir, `${timecode}.mp4`));
};

const saveClipFile = (vod, startTimestamp, videoLength, outputPath) => new Promise((resolve, reject) => {
    if (config["OBS"]["VODs"]["Auto-record"] !== "true") {
        logging.debugLog(`Auto-record disabled, not saving clip`);
        resolve();
    }
    var command = createFfmpeg();
    command
        .input(vod)
        .setStartTime(startTimestamp)
        .setDuration(videoLength)
        .outputOptions(
            [
                '-c copy',
                '-avoid_negative_ts make_zero'
            ]
        )
        .on("start", function (commandLine) {
            logging.log(`Creating clip...`)
            logging.debugLog(commandLine)
        })
        .on("error", function (e) {
            logging.error(e)
            reject(e)
        })
        .on('end', function () {
            logging.log(`Clip output completed, saved to '${outputPath}'`)
            resolve()
        })
        .saveToFile(outputPath)
});

/** Offset timecode value, capping at 0
 * 
 * @param {*} timecode  timecode value in ms
 * @param {*} value     offset in ms
 * @returns 
 */
exports.timecodeOffset = (timecode, value) => {
    return Math.max(0, timecode + value)
}

const rejectIfObsNotRecording = async () => {
    if (!global.obs) {
        throw new Error("OBS is not connected");
    }
    const { outputActive } = await global.obs.call('GetRecordStatus');
    if (!outputActive) {
        throw new Error("OBS is not recording");
    }
};

exports.getRecordingStatus = () => !!global.timecode;

exports.getLatestRecordingFile = (directory) => new Promise((resolve, reject) => {
    if (directory) {
        fs.mkdir(directory, { recursive: true })
            .then(() => fs.readdir(directory))
            .then((files) => Promise.all(files.map(async (f) => [
                f,
                (await fs.stat(path.join(directory, f))).mtimeMs
            ])))
            .then((files) => {
                const latestFile = files.reduce(
                    (acc, cur) => (cur[0].endsWith('.mkv') && cur[1] > acc[1])
                        ? cur
                        : acc
                    , [FILENOTFOUND, 0]
                )[0];
                resolve(latestFile)
            })
            .catch((e) => {
                // Callers treat FILENOTFOUND as "no recording"; never leave the promise hanging or unhandled
                logging.error(`Could not search for recordings in '${directory}' - ${e.message}`)
                resolve(FILENOTFOUND)
            })
    } else {
        resolve("PLACEHOLDER")
    }
})