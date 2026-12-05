//and here we go...
const express = require("express");
var favicon = require('serve-favicon');

const hbs = require("hbs");
const path = require("path");
const fs = require("fs/promises");

//const { Ports } = require('@slippi/slippi-js')

const logging = require("./logging.js");
const auth = require("./auth.js");
const serverConfig = require("./config.js");
const playerDB = require("./database.js")
const { loadObs } = require("./obs.js");
const recordLive = require("./recordlive.js");
const charInfo = require("./charinfo.js");
const startgg = require("./startgg.js");
const { readData, writeData, updateTournament, MELEE, CREWS, DATAFILES, REPLAYQUEUE, DIRECTORY } = require("./data.js");
const { watch } = require("./slpwatch.js");
const { checkSetStart, test } = require("./slpprocess.js");
//const realtime = require("./realtime.js")
//const { recordReplays } = require("./recordreplays.js");
//const { msToHHmmss } = require("./util.js")

let server;

global.app = express();
global.config;
global.livestream;
global.realtime;

// Preview mode (`npm run preview`, see scripts/preview.js): a second copy of the app for checking
// page changes next to the live one. It doesn't connect to OBS (server or browser), doesn't watch
// the Slippi folder and only listens on this PC.
global.preview = process.env.SM_STREAM_PREVIEW === "1";

global.gameInProgress = false;
global.timecode = "";
global.currentSet = [];

const layoutsDir = path.join(__dirname, 'views/layouts');

app.set('views', layoutsDir);
app.set('view engine', 'hbs');
const partialsDir = path.join(__dirname, 'views/partials');
hbs.registerPartials(partialsDir);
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

app.use("/static", express.static(path.join(__dirname, "../static")));
app.use("/scripts", express.static(path.join(__dirname, "scripts")));
app.use("/css", express.static(path.join(__dirname, "css")));

app.get("/", (req, res) => {
    res.redirect('/melee');
});

app.post("/update-melee", (req, res) => {
    let info = req.body;
    if (gameInProgress) {
        checkSetStart(info);
    }
    writeData(MELEE, info)
        .then(() => {
            logging.log("Updated melee.json")
            res.sendStatus(200);
        })
        .catch(() => {
            res.sendStatus(500);
        });
});

// Replies with crews.json as saved (normalised by fixCrewsJSON), so the page can show exactly that
app.post("/update-crews", (req, res) => {
    writeData(CREWS, req.body)
        .then(() => readData(CREWS))
        .then((data) => {
            logging.log("Updated crews.json")
            res.json(data);
        })
        .catch(() => {
            res.sendStatus(500);
        });
});

app.all("/status", (req, res) => {
    res.send({
        "slpFolderStatus": ""
    })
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
                case "tools":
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
        hideSwapAll: config["Web"]["Hide 'Swap All'"],
        // Port 0 can't be connected to, so the preview's pages never reach the live OBS
        obsPort: preview ? "0" : config["OBS"]["Websocket"]["Port"],
        obsPassword: config["OBS"]["Websocket"]["Password"],
    })

}

// endpoints for overlays in /views/overlay

const overlayDir = path.join(__dirname, '..', 'tournaments');
fs.readdir(overlayDir, {withFileTypes: true}).then((overlays) => {
    const html = '.html'
    overlays
        .filter((f) => f.isDirectory())
        .forEach(({name}) => {
            const currentOverlay = `overlay/${name}`;
            const currentDir = path.join(overlayDir, name);
            fs.readdir(currentDir, {withFileTypes: true}).then((f) => {
                f
                    .filter((f) => f.isFile() && f.name.endsWith(html))
                    .forEach((f) => {
                        const name = f.name.replace(html, '');
                        const filePath = path.join(currentDir, f.name);
                        app.get(`/${currentOverlay}/${name}`, (req, res) => {
                            res.sendFile(filePath);
                        });
                    });
                
                const static = f.find((f) => f.isDirectory() && f.name === 'static');
                if (static) {
                    app.use(`/${currentOverlay}/static`, express.static(path.join(currentDir, static.name)));
                }
            });
})});

// endpoints for data in /data/json

DATAFILES.forEach((f) => {
    // crews.json is always served normalised, so a missing or old-format file still reads as valid crews
    if (f === CREWS) {
        app.all(`/${f}`, (req, res) => {
            readData(CREWS).then((data) => res.json(data));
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

app.all("/write-config", (req, res) => {
    serverConfig.write(req.body)
        .then(() => {
            res.sendStatus(200);
        }).catch(() => {
            res.sendStatus(500);
        });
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
    // The vertical clip only exists if OBS also records into '<record directory>ertical'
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

/* START.GG SETS */

app.all("/update-set", (req, res) => {
    updateTournament(req.body.data, req.body.index, req.body.tournament)
        .then(() => {
            res.sendStatus(200);
        }).catch((e) => {
            logging.error(`Failed to update set - ${e}`)
            res.sendStatus(500);
        })
});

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
    const { query: { character, colour, overlay } } = req;
    res.sendFile(charInfo.getStock(character, colour, overlay));
});

//fete stock icons
app.get(`/fete`, (req, res) => {
    const { query: { character, colour, overlay } } = req;
    res.sendFile(charInfo.getFeteStock(character, colour, overlay));
});

app.get(`/vs`, (req, res) => {
    const { query: { character, colour, side } } = req;
    res.sendFile(charInfo.getVs(character, colour, side));
});

/* START APP */

async function startApp() {
    logging.log("Starting app")
    server?.close();
    if (preview) {
        const port = process.env.PORT || 5001;
        server = app.listen(port, "127.0.0.1", () => {
            logging.log(`Preview listening on http://127.0.0.1:${port} (no OBS, no Slippi watcher)`)
        });
        return;
    }
    await loadObs()
    server = app.listen(config.Web.Port, () => {
        logging.log("Web application listening on port " + config.Web.Port)
        auth.logRemoteAccess(config.Web.Port)
    });
    //file read (watch() also checks the directory against Slippi Launcher's settings)
    watch(config['Slippi']['Directory'], true);
    //realtime
    //realtime.start("127.0.0.1", Ports.DEFAULT);

}

process.on('exit', function () {
    logging.error("Exiting program...")
});

if (require.main == module) {
    serverConfig.read(startApp);
}