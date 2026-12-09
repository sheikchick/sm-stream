const path = require("path");
const fs = require("fs/promises");
const ffmpeg = require("fluent-ffmpeg")

const logging = require("./logging.js");

const { msToHHmmss: msToHHmmss, replaceIllegal, isDoublesSet } = require("./util.js")

const FILENOTFOUND = "FILE NOT FOUND";
exports.FILENOTFOUND = FILENOTFOUND;

/** What saveClip did */
exports.CLIP = {
    SAVED: "saved",       // ffmpeg cut the clip
    BAT_ONLY: "bat-only", // 'Auto-output clips' is off: only the .bat command was written
    SKIPPED: "skipped",   // optional clip with no recording to cut from: nothing written
};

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

/** Folder VODs and clips are saved in: 'Output path' in the config, or vods/ next to the app */
exports.outputDirectory = () => config?.["OBS"]?.["Output"]?.["Output path"] || path.join(process.cwd(), "vods");

/**
 * A set's VOD file name: "A vs B – Tournament – Round.mp4" (A & B in doubles; every Pools round is
 * "Pools"). Sets saved before teamN.losers can have " (L)" on names: it's dropped, as it would give
 * away a Grand Final's result.
 */
exports.vodFileName = (set, tournamentName) => {
    const doubles = isDoublesSet(set);
    const name = (n) => String(n ?? "").replace(/\s*\(L\)\s*$/, "").trim();
    const team = (t) => replaceIllegal(doubles
        ? `${name(t?.names?.[0])} & ${name(t?.names?.[1])}`
        : name(t?.names?.[0])).trim();
    const round = String(set?.round ?? "");
    return `${team(set?.team1)} vs ${team(set?.team2)} – ${replaceIllegal(String(tournamentName ?? "")).trim()} – ${round.startsWith("Pools") ? "Pools" : replaceIllegal(round).trim()}.mp4`;
};

/** Whether a set's timecodes are a start and a later end, in ms */
exports.hasTimecodes = (set) => Array.isArray(set?.timecodes) && set.timecodes.length === 2
    && set.timecodes.every((t) => Number.isInteger(t) && t >= 0) && set.timecodes[1] > set.timecodes[0];

/**
 * What to cut for a set's VOD. Sets linked by `vodGroup` (a Grand Final and its reset) make one VOD
 * from the first one's start to the last one's end (file order), named after the first (so
 * "– Grand Final"). Sets are only linked within one recording; a group that isn't (edited by hand)
 * counts as unlinked, as it does on the Set History page.
 * @param {object[]} sets the tournament's sets
 * @param {object} set    one of them
 * @returns {{ vod: object, linked: object[] }} `vod` is set-shaped (names, round, recording,
 *          timecodes) for createVod/cutVod; `linked` is every set it covers, in file order.
 *          Check hasTimecodes(vod) before cutting it.
 */
exports.vodOf = (sets, set) => {
    const linked = set?.vodGroup ? sets.filter((s) => s?.vodGroup === set.vodGroup) : [];
    if (linked.length < 2 || linked.some((s) => s.vod !== set.vod)) {
        return { vod: set, linked: [set] };
    }
    const [first, last] = [linked[0], linked.at(-1)];
    return { vod: { ...first, timecodes: [first.timecodes?.[0], last.timecodes?.[1]] }, linked };
};

/** Append the set's ffmpeg command to the tournament's _vods.bat, and cut the VOD if 'Auto-output VODs' is on */
exports.createVod = (data, tournamentName) => {
    try {
        const tournamentFolder = tournamentName ? tournamentName.replace(/[^a-z0-9]/gi, "-") : 'default'
        const tournamentDir = path.join(this.outputDirectory(), tournamentFolder)
        const setName = this.vodFileName(data, tournamentName)
        const startTimestamp = msToHHmmss(data.timecodes[0])
        const endTimestamp = msToHHmmss(data.timecodes[1])
        const command = `ffmpeg -ss ${startTimestamp} -to ${endTimestamp} -i "${data.vod}" -c copy -avoid_negative_ts make_zero "${setName}"\n`; //put -ss before -i to speed up ffmpeg
        const batFile = path.join(tournamentDir, `${tournamentFolder}_vods.bat`);

        fs.mkdir(tournamentDir, { recursive: true })
            //ensure bat is processed using utf8, repeated codes don't matter
            .then(() => fs.appendFile(batFile, "chcp 65001\n", "utf8"))
            .then(() => fs.appendFile(batFile, command, "utf8"))
            .then(() => {
                if (config["OBS"]["Output"]["Auto-output VODs"] !== "true") {
                    logging.debugLog(`Auto-output VODs disabled, not saving VOD`);
                    return;
                }
                return this.cutVod(data.vod, data.timecodes[0], data.timecodes[1], path.join(tournamentDir, setName));
            })
            .catch((e) => logging.error(`Cannot create VOD - ${e?.message ?? e}`))
    } catch (e) {
        logging.error("Cannot create VOD - " + e)
    }
}

/**
 * Cut [startMs, endMs] out of a recording into outputPath (stream copy, no re-encode). Overwrites
 * an existing file. Resolves when ffmpeg finishes; rejects with ffmpeg's error.
 */
exports.cutVod = (vod, startMs, endMs, outputPath) => new Promise((resolve, reject) => {
    var command = createFfmpeg();
    command
        .input(vod)
        .setStartTime(startMs / 1000)
        .setDuration((endMs - startMs) / 1000)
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
 * Cut the last "Clip Length" seconds before `timecode` out of the latest OBS recording, in the
 * OBS record directory or its `folderName` subfolder. The ffmpeg command is always appended to a .bat
 * file; ffmpeg itself only runs when 'Auto-output clips' is on. Resolves with a value from CLIP.
 * Rejects (rather than hanging) if OBS is not connected or not recording, the recording file can't
 * be found, or ffmpeg fails. With `optional`, a missing folder or recording resolves CLIP.SKIPPED instead.
 */
exports.saveClip = async (folderName, timecode, tournamentName, { optional = false } = {}) => {
    await rejectIfObsNotRecording();

    const tournamentFolder = tournamentName ? tournamentName.replace(/[^a-z0-9]/gi, "-") : 'default'
    const tournamentDir = path.join(this.outputDirectory(), tournamentFolder)
    const clipDir = path.join(tournamentDir, "clips", folderName)

    const response = await global.obs.call('GetRecordDirectory');
    const recordDirectory = path.join(response.recordDirectory, folderName);
    // An optional clip's folder is not created: it only exists if OBS records there
    const vod = await this.getLatestRecordingFile(recordDirectory, { create: !optional });
    if (optional && vod === FILENOTFOUND) {
        logging.debugLog(`No recording in '${recordDirectory}', skipping optional clip`);
        return this.CLIP.SKIPPED;
    }

    const clipLength = msToHHmmss(parseInt(config["OBS"]["Output"]["Clip Length"]) * 1000)
    const startTimestamp = msToHHmmss(this.timecodeOffset(timecode, -(parseInt(config["OBS"]["Output"]["Clip Length"]) * 1000)));
    const endTimestamp = msToHHmmss(timecode);

    const command = `ffmpeg -ss ${startTimestamp} -to ${endTimestamp} -i "${path.join(recordDirectory, vod)}" -c copy -avoid_negative_ts make_zero "${timecode}.mp4"\n`; //put -ss before -i to speed up ffmpeg
    const batFile = path.join(clipDir, `${tournamentFolder}_clips.bat`);
    await fs.mkdir(clipDir, { recursive: true });
    //ensure bat is processed using utf8, repeated codes don't matter
    await fs.appendFile(batFile, "chcp 65001\n", "utf8");
    await fs.appendFile(batFile, command, "utf8");
    logging.log(`Command to extract clip saved to ${batFile}`);

    if (vod === FILENOTFOUND) {
        logging.log("Unable to find VoD. Command saved with placeholder filename")
        throw new Error(`No recording found in '${recordDirectory}'`);
    }
    if (config["OBS"]["Output"]["Auto-output clips"] !== "true") {
        logging.debugLog("Auto-output clips disabled, only the .bat command was saved");
        return this.CLIP.BAT_ONLY;
    }
    await saveClipFile(path.join(recordDirectory, vod), startTimestamp, clipLength, path.join(clipDir, `${timecode}.mp4`));
    return this.CLIP.SAVED;
};

const saveClipFile = (vod, startTimestamp, videoLength, outputPath) => new Promise((resolve, reject) => {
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

exports.getLatestRecordingFile = (directory, { create = true } = {}) => new Promise((resolve, reject) => {
    if (directory) {
        (create ? fs.mkdir(directory, { recursive: true }) : Promise.resolve())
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
                if (!create && e.code === "ENOENT") return resolve(FILENOTFOUND)
                logging.error(`Could not search for recordings in '${directory}' - ${e.message}`)
                resolve(FILENOTFOUND)
            })
    } else {
        resolve("PLACEHOLDER")
    }
})