//and here we go...
const express = require("express");
var favicon = require('serve-favicon');

const hbs = require("hbs");
const path = require("path");
const fs = require("fs/promises");

const logging = require("./logging.js");
const auth = require("./auth.js");
const serverConfig = require("./config.js");
const playerDB = require("./database.js")
const { loadObs } = require("./obs.js");
const recordLive = require("./recordLive.js");
const charInfo = require("./charInfo.js");
const startgg = require("./startgg.js");
const streams = require("./streams.js");
const setHistory = require("./set-history.js");
const tablets = require("./tablets.js");
const players = require("./players.js");
const { readData, writeData, updateData, normaliseData, loadCasters, updateCasters, MELEE, CREWS, CASTERS, MODE, MELEE_MODE, CREWS_MODE, DATAFILES, REPLAYQUEUE, DIRECTORY } = require("./data.js");
const { checkSetStart, test, loadCurrentSet, setHandwarmers, replaceSet, afterSetReplaced } = require("./slpprocess.js");
//const { recordReplays } = require("./recordReplays.js");

let server;

global.app = express();
global.config;

// Preview mode (`npm run preview`, see scripts/preview.js): a second copy of the app for checking
// page changes next to the live one. It doesn't connect to OBS (server or browser), and only listens
// on this PC and doesn't watch the Slippi folder unless started with --lan / --slippi <folder>.
global.preview = process.env.SM_STREAM_PREVIEW === "1";
const previewLan = preview && process.env.SM_STREAM_PREVIEW_LAN === "1";
const previewSlippi = preview && process.env.SM_STREAM_PREVIEW_SLIPPI === "1";

// The OBS connection (obs.js), null while there is none
global.obs = null;

global.gameInProgress = false;
// The game being played is handwarmers: not scored (see slpprocess.setHandwarmers)
global.handwarmers = false;
global.timecode = "";
global.currentSet = [];

global.mode = MELEE_MODE; // Which page is in use, "melee" or "crews" (mode.json, see data.fixMode)
global.gameMode = MELEE_MODE;

const layoutsDir = path.join(__dirname, 'views/layouts');
const partialsDir = path.join(__dirname, 'views/partials');

app.set('views', layoutsDir);
app.set('view engine', 'hbs');
hbs.registerPartials(partialsDir);

/** {{{json value}}}: a value as a JavaScript literal inside a page's <script>. {{value}} escapes it for
  * HTML instead, which inside a script mangles characters such as & " ' = (an OBS password with them
  * then fails). "<" is escaped too, so the value can't close the script tag.
  */
hbs.registerHelper("json", (value) => JSON.stringify(value ?? "").replace(/</g, "\\u003c"));

if (preview) {
    // Partials are otherwise read once at startup: re-read them so template edits show on refresh
    app.disable('view cache');
    app.use((req, res, next) => req.method === "GET" && !path.extname(req.path)
        ? hbs.registerPartials(partialsDir, () => next())
        : next());
}

app.use(favicon(path.join(__dirname, '../static/favicon.ico')));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Remote access control: this PC needs no password, other machines must log in (see auth.js).
// Registered before every other route so nothing is served without it.
app.use(auth.checkOrigin);
auth.routes(app);
app.use(auth.requireAuth);
// The Settings page's Player tablets panel (pairing codes, paired tablets)
tablets.managementRoutes(app);

app.use("/static", express.static(path.join(__dirname, "../static")));
app.use("/scripts", express.static(path.join(__dirname, "scripts")));
app.use("/css", express.static(path.join(__dirname, "css")));

app.get("/", (req, res) => {
    res.redirect('/melee');
});

/**
 * Fields Slippi writes (scores, characters, singles/doubles) that the Melee page didn't change keep
 * their value on the server. `base` is each field as the page last read it: a sent value still equal to
 * it wasn't edited, so whatever Slippi wrote since (e.g. a point for the game that just ended) stays.
 * A value that differs was edited on purpose and wins. Requests without `base` replace everything.
 */
const keepSlippiFields = (info, current, base) => {
    if (!base || typeof base !== "object") {
        return;
    }
    const sameCharacter = (a, b) => a && b && String(a.character ?? "") === String(b.character ?? "")
        && String(a.colour ?? "") === String(b.colour ?? "");
    for (const team of ["team1", "team2"]) {
        const sent = info[team], was = base[team], now = current[team];
        if (!sent || !was) {
            continue;
        }
        if (Number.isFinite(was.score)) {
            if (Number(sent.score) === was.score) {
                sent.score = now.score;
            } else if (now.score !== was.score) {
                logging.log(`${team} score: kept the edit (${sent.score}) over Slippi's ${now.score}`);
            }
        }
        (sent.players ?? []).forEach((player, i) => {
            if (player && sameCharacter(player, was.players?.[i])) {
                player.character = now.players[i].character;
                player.colour = now.players[i].colour;
            }
        });
    }
    if (typeof base.isDoubles === "boolean" && info.isDoubles === base.isDoubles) {
        info.isDoubles = current.isDoubles;
    }
    keepTabletFields(info, current, base.fields);
};

/**
 * keepSlippiFields for what the player tablets change (players.js): names, seats, ports and the
 * set. `fields` is them as the Melee page last read them (tabletFields in overlaymelee.js); any the
 * page sends unchanged take the server's value, so an Update can't undo a tablet's change.
 */
const keepTabletFields = (info, current, fields) => {
    if (!fields || typeof fields !== "object") {
        return;
    }
    const same = (a, b) => String(a ?? "") === String(b ?? "");
    const slots = [["p1", "team1", 0], ["p1d", "team1", 1], ["p2", "team2", 0], ["p2d", "team2", 1]];
    for (const [id, team, i] of slots) {
        const sent = info[team]?.players?.[i], was = fields.players?.[id], now = current[team].players[i];
        if (!sent || !was) {
            continue;
        }
        for (const field of ["slug", "name", "prefix", "pronouns", "country"]) {
            if (same(sent[field], was[field])) {
                sent[field] = now[field];
            }
        }
    }
    if (Array.isArray(info.seatOrdering) && Array.isArray(fields.seatOrdering)) {
        info.seatOrdering = info.seatOrdering.map((seat, i) =>
            same(seat, fields.seatOrdering[i]) ? current.seatOrdering[i] : seat);
    }
    const sentSet = info.startgg, wasSet = fields.startgg;
    if (sentSet && typeof sentSet === "object") {
        if (typeof fields.startggSwapped === "boolean" && sentSet.startggSwapped === fields.startggSwapped) {
            sentSet.startggSwapped = current.startgg.startggSwapped;
        }
        if (wasSet && typeof wasSet === "object") {
            for (const entrant of ["entrant1", "entrant2"]) {
                for (const field of ["id", "name"]) {
                    if (sentSet[entrant] && same(sentSet[entrant][field], wasSet[entrant]?.[field])) {
                        sentSet[entrant][field] = current.startgg[entrant][field];
                    }
                }
            }
            for (const field of ["round", "setId"]) {
                if (same(sentSet[field], wasSet[field])) {
                    sentSet[field] = current.startgg[field];
                }
            }
        }
    }
    for (const field of ["round", "tournament"]) {
        if (same(info[field], fields[field])) {
            info[field] = current[field];
        }
    }
    if (same(info.bestOf, fields.bestOf)) {
        info.bestOf = current.bestOf;
    }
};

/**
 * The Crews page's version of keepSlippiFields: Slippi writes each crew's active member, and the
 * active members' stocks and characters (slpprocess.js). `base` is both crews as the page last read
 * them. A field is only kept from the server when the member at that place is the same person in what
 * was sent, the base and the server (rows can be added, removed or moved between Updates).
 */
const keepSlippiCrewFields = (info, current, base) => {
    if (!base || typeof base !== "object") {
        return;
    }
    const same = (a, b) => String(a ?? "") === String(b ?? "");
    const samePerson = (...members) => members.every((m) => m && typeof m === "object"
        && same(m.slug, members[0].slug) && same(m.name, members[0].name) && !!m.reserve === !!members[0].reserve);
    for (const team of ["team1", "team2"]) {
        const sent = info[team], was = base[team], now = current[team];
        if (!sent || !was || !Array.isArray(sent.players) || !Array.isArray(was.players)) {
            continue;
        }
        sent.players.forEach((member, i) => {
            const before = was.players[i], server = now.players[i];
            if (!samePerson(member, before, server)) {
                return;
            }
            if (same(member.stocks, before.stocks)) {
                member.stocks = server.stocks;
            }
            if (same(member.character, before.character) && same(member.colour, before.colour)) {
                member.character = server.character;
                member.colour = server.colour;
            }
        });
        if (sent.active === was.active && samePerson(sent.players[now.active], was.players[now.active], now.players[now.active])) {
            sent.active = now.active;
        }
    }
};

/**
 * The casters sent with a page's Update, into casters.json (data.updateCasters): only those the page
 * changed. `file` is the page's own file, written next with them. An Update without casters leaves them.
 */
const saveCasters = (casters, castersBase, file) => Array.isArray(casters) && casters.length > 0
    ? updateCasters(casters, castersBase, { skip: file })
        .catch((e) => {
            logging.error(`Failed to save casters.json - ${e?.message ?? e}`);
            throw e;
        })
    : Promise.resolve();

/** mode.json (Melee mode when there's no file yet) */
const readMode = () => readData(MODE);

/** Which page is in use (see data.fixMode): the last one to Update */
const setMode = (mode) => {
    if (global.mode === mode) {
        return;
    }
    global.mode = mode;
    logging.log(`${mode === CREWS_MODE ? "Crews" : "Melee"} mode: Slippi games now count towards the ${mode === CREWS_MODE ? "crew battle" : "Melee set"}`);
    writeData(MODE, { mode }).catch((e) => logging.error(`Failed to save mode.json - ${e?.message ?? e}`));
};

// The mode badge on the Melee and Crews pages: switch what Slippi games count towards without an Update
app.post("/mode", (req, res) => {
    const mode = req.body?.mode;
    if (mode !== MELEE_MODE && mode !== CREWS_MODE) {
        return res.status(400).json({ error: "mode must be melee or crews" });
    }
    setMode(mode);
    res.json({ mode: global.mode });
});

/**
 * /update-melee's `replace` ({ setId, carry, swap }): the page loaded another start.gg set over
 * `setId`, in progress on start.gg, and chose to carry its score or reset it. Only applies while
 * melee.json still has that set and the Update brings another one; otherwise null.
 */
const setReplacement = (replace, current, info) => {
    const setId = String(replace?.setId ?? "");
    if (!/^\d{1,20}$/.test(setId) || String(current.startgg?.setId ?? "") !== setId
        || String(info.startgg?.setId ?? "") === setId) {
        return null;
    }
    return { setId, carry: replace.carry === true, swap: replace.swap === true };
};

// With `replace`, replies { replaced, resetError } once the replaced set is reset on start.gg
app.post("/update-melee", async (req, res) => {
    // melee.json's casters are a copy of casters.json's, written from `casters` (see updateCasters)
    const { base, replace, casters, castersBase, ...info } = req.body ?? {};
    setMode(MELEE_MODE);
    let replaced = null;
    try {
        await saveCasters(casters, castersBase, MELEE);
    } catch {
        return res.sendStatus(500);
    }
    // In the same queue as Slippi's writes, so nothing lands between reading and writing
    updateData(MELEE, (current) => {
        keepSlippiFields(info, current, base);
        replaced = setReplacement(replace, current, info);
        if (replaced) {
            replaceSet(info, current, replaced);
        }
        // Only a Melee game can start a set (a crews game being played finishes as one)
        if (gameInProgress && global.gameMode === MELEE_MODE) {
            checkSetStart(info);
        }
        return info;
    })
        .then(async (written) => {
            logging.log("Updated melee.json")
            if (!replace) {
                return res.sendStatus(200);
            }
            if (!replaced) {
                return res.json({ replaced: false, resetError: null });
            }
            logging.log(`Replaced start.gg set ${replaced.setId} with ${written.startgg.setId}, `
                + (replaced.carry ? "carrying its score" : "from 0-0"));
            // Written first, so a game ending now is reported to the new set, not the old one again
            let resetError = null;
            try {
                await startgg.resetInProgressSet(replaced.setId);
            } catch (e) {
                resetError = e?.message ?? String(e);
                logging.error(`Failed to reset the replaced start.gg set ${replaced.setId}; reset it on start.gg - ${resetError}`);
            }
            afterSetReplaced(written, replaced.carry);
            res.json({ replaced: true, resetError });
        })
        .catch(() => {
            res.sendStatus(500);
        });
});

// Replies with crews.json as saved (normalised by fixCrewsJSON), so the page can show exactly that
app.post("/update-crews", async (req, res) => {
    const { base, casters, castersBase, ...info } = req.body ?? {};
    setMode(CREWS_MODE);
    try {
        await saveCasters(casters, castersBase, CREWS);
    } catch {
        return res.sendStatus(500);
    }
    updateData(CREWS, (current) => {
        keepSlippiCrewFields(info, current, base);
        return info;
    })
        .then((data) => {
            logging.log("Updated crews.json")
            // updateData returns what was written; send it normalised, as /crews.json serves it
            res.json(normaliseData(CREWS, data));
        })
        .catch(() => {
            res.sendStatus(500);
        });
});

// The game being played, for the Melee and Crews pages, the player tablets (and any overlay that wants it)
app.all("/status", async (req, res) => {
    let playersLocked = true;
    try {
        playersLocked = await players.playersLocked();
    } catch (e) {
        logging.error(`Failed to work out whether the player tablets are locked - ${e?.message ?? e}`);
    }
    res.json({
        gameInProgress: global.gameInProgress,
        handwarmers: global.handwarmers,
        gameMode: global.gameMode,
        // The last known start.gg state and score of recent sets, by set ID, for the Current start.gg set card
        startggSets: startgg.setStatuses(),
        // The player tablets can't load a set or change seats and ports (players.js)
        playersLocked
    });
});

// The player tablets' routes (sm-stream-players): sets, seats and ports
players.routes(app);

// Mark the game being played as handwarmers (not scored or reported), or score it after all
app.post("/handwarmers", (req, res) => {
    const on = req.body?.handwarmers;
    if (typeof on !== "boolean") {
        return res.status(400).json({ error: "handwarmers must be true or false" });
    }
    if (on && !global.gameInProgress) {
        return res.status(409).json({ error: "No game in progress", handwarmers: global.handwarmers });
    }
    setHandwarmers(on);
    res.json({ handwarmers: global.handwarmers });
});

// Endpoints for files in /views/layouts

fs.readdir(layoutsDir, { withFileTypes: true }).then((files) => {
    const hbs = '.hbs';
    files.filter((f) => f.isFile() && f.name.endsWith(hbs)).forEach((f) => {
        const layout = f.name.replace(hbs, '');
        app.get(`/${layout}`, (req, res) => {
            switch (layout) {
                case "melee":
                    readData(MELEE).then((data) => {
                        res.render(layout, guiData(data))
                    });
                    break;
                case "crews":
                    readData(CREWS).then((data) => {
                        res.render(layout, guiData(data))
                    });
                    break;
                case "database":
                case "set-history":
                    res.render(layout, guiData())
                    break;
                default:
                    res.render(layout)
            }
        })
    })
});

function guiData(data) {
    return ({
        ...data,
        // Port 0 can't be connected to, so the preview's pages never reach the live OBS
        obsPort: preview ? "0" : config["OBS"]["Websocket"]["Port"],
        obsPassword: config["OBS"]["Websocket"]["Password"],
    })

}

// endpoints for overlays in /tournaments
const overlayDir = process.pkg
    ? path.join(process.cwd(), 'tournaments')
    : path.join(__dirname, '..', 'tournaments');
// make sure the folder is there for them
fs.mkdir(overlayDir, { recursive: true })
    .catch((e) => logging.error(`Could not create the overlay folder ${overlayDir} - ${e}`));

const sendOverlayFile = (file, res) => {
    // sendFile's root refuses paths that climb out of the overlay folder.
    res.sendFile(file, { root: overlayDir }, (error) => {
        if (error && !res.headersSent) res.sendStatus(error.status || 404);
    })
};

app.get("/overlay/:name/:file", (req, res) => {
    if (path.extname(req.params.file)) return res.sendStatus(404);
    sendOverlayFile(`${req.params.name}/${req.params.file}.html`, res);
});
app.get("/overlay/:name/static/*", (req, res) => {
    sendOverlayFile(`${req.params.name}/static/${req.params[0]}`, res);
});

// endpoints for data in /data/json

DATAFILES.forEach((f) => {
    // crews.json, mode.json and casters.json are always served normalised, so a missing or old-format
    // file still reads as valid crews / Melee mode / casters
    if (f === CREWS || f === MODE || f === CASTERS) {
        app.all(`/${f}`, (req, res) => {
            readData(f).then((data) => res.json(data));
        });
        return;
    }
    app.all(`/${f}`, (req, res) => {
        res.sendFile(path.join(process.cwd(), DIRECTORY + f), (error) => {
            if (error) {
                if (f === "melee.json") {
                    res.sendFile(path.join(process.cwd(), DIRECTORY + "melee-default.json"), (error) => {
                        if (error) {
                            logging.error(`Error serving melee.json: ${error}`)
                            res.send(`Error serving melee.json`)
                        }
                    })
                } else {
                    res.send(`${req.path} not found`)
                }
            }
        });
    });
});

/* PLAYER DATABASE */

app.post("/database.db", (req, res) => {
    if (!!req.body.full) {
        //override for no filter
        playerDB.getDB((db) => {
            res.json(db)
        })
    } else {
        //will fallback to full DB if filter is incorrect
        playerDB.getFilteredDB((db) => {
            res.json(db)
        })

    }
});

app.post("/getPlayer", (req, res) => {
    if (!!req.body.slug) {
        playerDB.getPlayer(req.body.slug, (db) => {
            res.json(db)
        })
    } else {
        res.sendStatus(400);
    }
});

app.post("/deletePlayer", (req, res) => {
    if (!!req.body.player) {
        playerDB.removePlayer(req.body.player.slug, (err, removed) => {
            if (err) {
                logging.error(`Failed to remove player '${req.body.player.slug}' from database - ${err}`)
                res.sendStatus(500)
            } else {
                // Not found means it is already gone, so the client can still drop the row
                removed
                    ? logging.log(`Removed player '${req.body.player.name}' from database.`)
                    : logging.warn(`Player '${req.body.player.slug}' was not in the database.`)
                res.sendStatus(200)
            }
        })
    } else {
        res.sendStatus(400);
    }
});

app.post("/updatePlayer", (req, res) => {
    if (!!req.body.player) {
        playerDB.addPlayer(req.body.player, (err, data, updated) => {
            if (err) {
                logging.error(`Failed to save player '${req.body.player.slug}' to database - ${err}`)
                res.sendStatus(500)
            } else {
                updated ?
                    logging.log(`Updated player '${data}' in database.`)
                    :
                    logging.log(`Added player '${data}' to database.`)
                res.sendStatus(200)
            }
        })
    } else {
        res.sendStatus(400);
    }
});

app.post("/updatePlayers", (req, res) => {
    if (!!req.body.players) {
        let count = 0;
        let promises = []
        for (let player of req.body.players) {
            promises.push(new Promise((resolve, reject) => {
                playerDB.updatePlayer(player, (err, data) => {
                    if (!err) {
                        count++;
                        resolve()
                    } else {
                        reject(err)
                        logging.error(JSON.stringify(player))
                    }
                })
            }))
        }
        Promise.all(promises)
            .then(() => {
                logging.log(`Added/updated ${count} players in the database.`)
                res.sendStatus(200)
            })
            .catch((e) => {
                logging.error(`Failed to update players in the database - ${e}`)
                res.sendStatus(500)
            })
    } else {
        res.status(400).send("No player data found in request");
    }
});

app.post("/addPlayer", (req, res) => {
    if (!!req.body.player) {
        playerDB.addPlayer(req.body.player, (err, data) => {
            if (err) {
                logging.error(err)
                res.sendStatus(500)
            } else {
                logging.log(`Added player '${data}' to database.`)
                res.sendStatus(200)
            }
        })
    } else {
        res.sendStatus(400);
    }
});

app.post("/saveFilter", (req, res) => {
    if (!playerDB.isValidFilterSlug(req.body.slug)) {
        logging.warn(`Database filter not saved - invalid name '${req.body.slug}'`);
        res.status(400).send("Invalid filter name");
    } else if (!!req.body.players) {
        playerDB.createFilter(req.body.players, req.body.slug, (err) => {
            if (err) {
                logging.error(err)
                res.sendStatus(500)
            } else {
                logging.log(`Filtered database using slug '${req.body.slug}'.`)
                config["start.gg"]["Database filter"] = req.body.slug
                serverConfig.write(config)
                    .catch(() => {
                        logging.error("Error updating config with new database filter.")
                    });
                res.sendStatus(200)
            }
        })
    } else {
        res.sendStatus(400);
    }
});


/* TOURNAMENT SET DATA */

app.get(`/tournaments/*`, (req, res) => {
    res.sendFile(path.join(process.cwd(), DIRECTORY, `${req.path}`), (error) => {
        if (error) {
            res.sendStatus(404);
        }
    });
})

/* CONFIG ENDPOINTS */

app.all("/config.json", (req, res) => {
    res.json(config);
});

// Saves the whole config. A changed Preferred stream is looked up first (streams.js): if it
// isn't a channel, nothing is saved and the Settings page shows why.
app.all("/write-config", async (req, res) => {
    const data = req.body;
    try {
        await streams.applyPreferredSetting(data);
    } catch (e) {
        if (e instanceof streams.StreamUrlError) {
            return res.status(400).json({ error: e.message, path: ["start.gg", "Preferred stream"] });
        }
        logging.error(`Couldn't save the preferred stream - ${e?.message ?? e}`);
        return res.sendStatus(500);
    }
    serverConfig.write(data)
        .then(async () => {
            res.json({ config: data, preferredStream: streams.preferredForPage(await streams.preferred()) });
        }).catch(() => {
            res.sendStatus(500);
        });
});

// The Settings page's Preferred stream: { url, source, label }, or null
app.get("/preferred-stream", async (req, res) => {
    res.json(streams.preferredForPage(await streams.preferred()));
});

/* lIVE-RECORDING ENDPOINTS */
app.post("/save-clip", async (req, res) => {
    const tournament = req.body?.tournament || "default";
    try {
        await recordLive.saveClip("", req.body.timecode, tournament);
    } catch (e) {
        logging.warn(`Clip not saved - ${e?.message ?? e}`);
        return res.sendStatus(500);
    }
    // The vertical clip only exists if OBS also records into '<record directory>/vertical'
    try {
        await recordLive.saveClip("vertical", req.body.timecode, tournament, { optional: true });
        res.sendStatus(200);
    } catch (e) {
        logging.warn(`Vertical clip not saved - ${e?.message ?? e}`);
        res.sendStatus(207);
    }
});

app.get("/recording-status", (req, res) => {
    res.json({ recordingStatus: recordLive.getRecordingStatus() });
});

/* RECORDING SET ENDPOINTS - OUTDATED */

/*
app.all(`/${REPLAYQUEUE}`, (req, res) => {
    readData(REPLAYQUEUE)
        .then((queue) => res.json(queue))
        .catch(() => res.sendStatus(500));
});

app.post("/replay-queue-update", (req, res) => {
    writeData(REPLAYQUEUE, req.body)
        .then(() => res.sendStatus(200))
        .catch(() => res.sendStatus(500));
});

app.post("/replay-record", (req, res) => {
    readData(REPLAYQUEUE).then((queue) => {
        recordReplays(queue);
        res.sendStatus(200);
    }).catch((e) => {
        logging.error(e)
        res.sendStatus(500)
    });
});*/

/* START.GG */

// The pages' start.gg requests, sent on through the app's one rate limiter (startgg.js).
// Errors come back in GraphQL's shape so pages handle them like start.gg's own.
app.post("/startgg", async (req, res) => {
    const { query, variables } = req.body ?? {};
    if (typeof query !== "string" || !query.trim()) {
        return res.status(400).json({ errors: [{ message: "No query" }] });
    }
    if (!config["start.gg"]["API key"]) {
        return res.status(400).json({ errors: [{ message: "No start.gg API key set in the config" }] });
    }
    const priority = Math.min(9, Math.max(0, parseInt(req.body.priority) || 3));
    const mutation = /^\s*mutation\b/.test(query);
    try {
        res.json(await startgg.startggFetch({ query, variables }, { priority, mutation }));
    } catch (e) {
        logging.warn(`start.gg request failed - ${e?.message ?? e}`);
        res.status(502).json({ errors: [{ message: e?.message ?? String(e) }] });
    }
});

/** A start.gg set route's setId, or null */
const startggSetId = (req) => {
    const setId = String(req.body?.setId ?? "").trim();
    return /^\d{1,20}$/.test(setId) ? setId : null;
};

// Read a start.gg set's state and score again (the Current start.gg set card), and whether it's on
// the stream the app put it on (which resetting it would take it off)
app.post("/startgg-set/status", async (req, res) => {
    const setId = startggSetId(req);
    if (!setId) {
        return res.status(400).json({ error: "No setId" });
    }
    try {
        const status = await startgg.getSetStatus(setId, 3);
        const assigned = await streams.assignedStream(setId).catch(() => null);
        res.json({ ...status, onAppStream: !!status.streamId && assigned === status.streamId });
    } catch (e) {
        res.status(502).json({ error: e?.message ?? String(e) });
    }
});

// The Melee page's Clear set: a set in progress on start.gg goes back to not started, with no games
app.post("/startgg-set/clear", async (req, res) => {
    const setId = startggSetId(req);
    if (!setId) {
        return res.status(400).json({ error: "No setId" });
    }
    try {
        res.json(await startgg.resetInProgressSet(setId));
    } catch (e) {
        logging.error(`Failed to reset start.gg set ${setId} - ${e?.message ?? e}`);
        res.status(502).json({ error: e?.message ?? String(e) });
    }
});

/** A start.gg ID (tournament, stream) from a request, or null */
const startggId = (value) => {
    const id = String(value ?? "").trim();
    return /^\d{1,20}$/.test(id) ? id : null;
};

// The Current start.gg set card's Stream: the tournament's streams and the one its sets go on
app.get("/startgg-streams", async (req, res) => {
    const tournamentId = startggId(req.query.tournamentId);
    if (!tournamentId) {
        return res.status(400).json({ error: "No tournamentId" });
    }
    try {
        // Sets are only put on a stream when they're marked in progress
        const active = config["start.gg"]["Auto-submit sets"] === "true"
            && config["start.gg"]["Report games in progress"] === "true";
        res.json({ ...await startgg.tournamentStreams(tournamentId), active });
    } catch (e) {
        logging.warn(`Couldn't read the streams of start.gg tournament ${tournamentId} - ${e?.message ?? e}`);
        res.status(502).json({ error: e?.message ?? String(e) });
    }
});

// Choose the stream a tournament's sets go on ({ tournamentId, stream: { id, name, source } or null })
app.post("/startgg-streams", async (req, res) => {
    const tournamentId = startggId(req.body?.tournamentId);
    const stream = req.body?.stream;
    const streamId = stream ? startggId(stream.id) : "";
    if (!tournamentId || streamId === null) {
        return res.status(400).json({ error: "No tournamentId, or not a stream" });
    }
    try {
        await streams.saveChoice(tournamentId, stream
            ? { id: streamId, name: String(stream.name ?? ""), source: String(stream.source ?? "") }
            : null);
        res.sendStatus(200);
    } catch (e) {
        logging.error(`Couldn't save the stream for start.gg tournament ${tournamentId} - ${e?.message ?? e}`);
        res.sendStatus(500);
    }
});

/* SET HISTORY PAGE */

setHistory.routes(app);

/* CHARACTER INFO ENDPOINTS */

app.get("/character/:characterName", (req, res) => {
    res.json(charInfo.getCharacterByName(req.params.characterName));
});

app.get("/saga", (req, res) => {
    res.sendFile(charInfo.getSaga(req.query.character));
});

app.get(`/css`, (req, res) => {
    res.sendFile(charInfo.getCss(req.query.character));
});

app.get(`/csp`, (req, res) => {
    const { query: { character, colour } } = req;
    res.sendFile(charInfo.getCsp(character, colour));
});

app.get(`/stock`, (req, res) => {
    const { query: { character, colour } } = req;
    res.sendFile(charInfo.getStock(character, colour));
});

//fete stock icons
app.get(`/fete`, (req, res) => {
    const { query: { character, colour } } = req;
    res.sendFile(charInfo.getFeteStock(character, colour));
});

/* START APP */

async function startApp() {
    logging.log("Starting app")
    server?.close();
    // The mode as it was when the app last stopped (no file yet: Melee)
    global.mode = (await readMode()).mode;
    logging.log(`${global.mode === CREWS_MODE ? "Crews" : "Melee"} mode (the last page updated)`);
    // Before anything writes melee.json or crews.json, so they carry casters.json's casters
    await loadCasters().catch((e) => logging.error(`Failed to load casters.json - ${e?.message ?? e}`));
    if (preview) {
        const port = process.env.PORT || 5001;
        // Read only: the set being played in the preview's copy of current-set.json
        await loadCurrentSet()
        const onListening = () => {
            logging.log(`Preview listening on http://127.0.0.1:${port} (no OBS${previewSlippi ? "" : ", no Slippi watcher"})`)
            if (previewLan) {
                auth.logRemoteAccess(port)
            }
        };
        server = previewLan ? app.listen(port, onListening) : app.listen(port, "127.0.0.1", onListening);
        if (previewSlippi) {
            serverConfig.startSlippi();
        }
        return;
    }
    await loadObs()
    // Before watching Slippi, so a game ending now joins the set that was being played
    await loadCurrentSet()
    server = app.listen(config.Web.Port, () => {
        logging.log("Web application listening on port " + config.Web.Port)
        auth.logRemoteAccess(config.Web.Port)
    });
    // The replay folder, or a live connection when Slippi's "Realtime" setting is on
    serverConfig.startSlippi();

}

process.on('exit', function () {
    logging.error("Exiting program...")
});

// Node exits on an error nothing handles. Mid-stream that loses scores, scenes and VODs, so log it
// and keep running instead: requests and Slippi events are handled independently, so one failing
// rarely leaves the rest in a bad state. Restarting between sets is still the safe thing to do.
const errorText = (e) => e?.stack || e?.message || String(e);
process.on('unhandledRejection', (reason) => {
    logging.error(`Unhandled error (the app keeps running) - ${errorText(reason)}`);
});
process.on('uncaughtException', (e) => {
    // The web server couldn't start: running on would serve nothing
    if (e?.syscall === "listen") {
        logging.error(`Could not start the web server - ${errorText(e)}`);
        process.exit(1);
    }
    logging.error(`Unexpected error (the app keeps running, restart it between sets to be safe) - ${errorText(e)}`);
});

if (require.main == module) {
    serverConfig.read(startApp);
}