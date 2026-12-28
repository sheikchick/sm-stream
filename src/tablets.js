/*
 * Player tablets' access (the sm-stream-players app).
 *
 * A tablet is paired once with a 6-digit code shown under Player tablets on the Settings page, and
 * gets a random token that it sends with every request as `Authorization: Bearer <token>`. The token
 * reaches only the routes the tablets use (TABLET_ROUTES), from any machine, whether or not a remote
 * password is set, and lasts a year. Settings lists the paired tablets and can remove them.
 *
 * Tokens are kept as SHA-256 hashes in data/tablets.json, outside data/json/ so it is never served.
 */
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const logging = require("./logging.js");
const { createLockout } = require("./lockout.js");

const FILE = path.join("data", "tablets.json");
const TOKEN_MS = 365 * 24 * 60 * 60 * 1000;   // a year
const CODE_MS = 5 * 60 * 1000;
const CODE_MAX_FAILURES = 10;                 // wrong tries in all before the code is dropped
const LAST_SEEN_SAVE_MS = 10 * 60 * 1000;     // lastSeen is saved at most this often
const NAME_MAX = 40;

/** The routes a tablet's token reaches, by method */
const TABLET_ROUTES = {
    GET: ["/melee.json", "/status", "/mode.json", "/players/sets"],
    POST: ["/handwarmers", "/players/set", "/players/seats", "/players/port"],
};

const lockout = createLockout("Tablet pairing");

/** The pairing code being shown: { code, expiresAt (ms), failures }, or null */
let pairing = null;

/** { tablets: [{ id, name, tokenHash, pairedAt, expiresAt, lastSeen }] } (ISO times), read on first use */
let store = null;
let lastSeenSavedAt = 0;
let lastSeenTimer = null;

const hash = (token) => crypto.createHash("sha256").update(token).digest("hex");

const load = () => {
    if (store) {
        return store;
    }
    try {
        const json = JSON.parse(fs.readFileSync(FILE, "utf8"));
        store = { tablets: Array.isArray(json?.tablets) ? json.tablets.filter((t) => t?.id && t?.tokenHash) : [] };
    } catch (e) {
        if (e.code !== "ENOENT") {
            logging.error(`Failed to read ${FILE}, no tablets are paired - ${e?.message ?? e}`);
        }
        store = { tablets: [] };
    }
    return store;
};

/** Writes run one at a time, via a temp file, so the file is never left half-written */
let saving = Promise.resolve();
const save = () => {
    const text = JSON.stringify(load());
    saving = saving.then(async () => {
        await fs.promises.mkdir(path.dirname(FILE), { recursive: true });
        await fs.promises.writeFile(FILE + ".tmp", text, "utf8");
        await fs.promises.rename(FILE + ".tmp", FILE);
    }).catch((e) => logging.error(`Failed to save ${FILE} - ${e?.message ?? e}`));
    return saving;
};

const isCurrent = (tablet) => Date.parse(tablet.expiresAt) > Date.now();

/** A tablet as the Settings page shows it (no token hash) */
const summary = ({ id, name, pairedAt, expiresAt, lastSeen }) => ({ id, name, pairedAt, expiresAt, lastSeen });

/** The token in an `Authorization: Bearer` header, or null when there is none */
exports.bearerToken = (req) => {
    const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
    return match ? match[1].trim() : null;
};

/** The paired tablet with this token, or null (unknown, expired or removed) */
exports.verify = (token) => {
    const tokenHash = hash(token);
    const tablet = load().tablets.find((t) => t.tokenHash === tokenHash);
    if (!tablet || !isCurrent(tablet)) {
        return null;
    }
    tablet.lastSeen = new Date().toISOString();
    if (!lastSeenTimer) {
        lastSeenTimer = setTimeout(() => {
            lastSeenTimer = null;
            lastSeenSavedAt = Date.now();
            save();
        }, Math.max(0, lastSeenSavedAt + LAST_SEEN_SAVE_MS - Date.now()));
        lastSeenTimer.unref?.();
    }
    return tablet;
};

/** Whether a tablet's token may make this request */
exports.isTabletRoute = (req) => {
    const method = req.method === "HEAD" ? "GET" : req.method;
    return (TABLET_ROUTES[method] ?? []).includes(req.path);
};

/** How many tablets are paired (not expired) */
exports.count = () => load().tablets.filter(isCurrent).length;

const currentCode = () => pairing && pairing.expiresAt > Date.now() ? pairing : null;

/** POST /players/pair { code, name }, the tablets' only route without a token. Registered before requireAuth. */
exports.pairRoute = (app) => {
    app.post("/players/pair", (req, res) => {
        const ip = req.socket.remoteAddress;
        if (lockout.isLockedOut(ip)) {
            return res.status(429).json({ error: "Too many attempts. Wait a minute and try again." });
        }
        const code = String(req.body?.code ?? "").replace(/\s+/g, "");
        const open = currentCode();
        if (!open || !/^\d{6}$/.test(code) || !crypto.timingSafeEqual(Buffer.from(code), Buffer.from(open.code))) {
            lockout.recordFailure(ip);
            if (open && ++open.failures >= CODE_MAX_FAILURES) {
                pairing = null;
                logging.warn(`Tablet pairing: ${CODE_MAX_FAILURES} wrong codes, the code was dropped. Show a new one to pair a tablet.`);
            }
            logging.warn(`Tablet pairing failed from ${ip}`);
            return res.status(401).json({
                error: open ? "Wrong code." : "No pairing code is open. Show one under Player tablets in the settings on the stream PC.",
            });
        }
        pairing = null;
        lockout.clear(ip);
        const token = crypto.randomBytes(32).toString("base64url");
        const now = Date.now();
        const tablet = {
            id: crypto.randomUUID(),
            name: String(req.body?.name ?? "").trim().slice(0, NAME_MAX) || "Tablet",
            tokenHash: hash(token),
            pairedAt: new Date(now).toISOString(),
            expiresAt: new Date(now + TOKEN_MS).toISOString(),
            lastSeen: new Date(now).toISOString(),
        };
        // Expired tablets go when a new one is paired
        load().tablets = load().tablets.filter(isCurrent);
        load().tablets.push(tablet);
        save();
        logging.log(`Paired tablet "${tablet.name}" from ${ip}`);
        res.json({ token, expiresAt: tablet.expiresAt });
    });
};

/** The Settings page's Player tablets panel. Registered after requireAuth, which keeps tablets out. */
exports.managementRoutes = (app) => {
    const listing = () => {
        const open = currentCode();
        return {
            tablets: load().tablets.filter(isCurrent).map(summary),
            pairing: open ? { code: open.code, expiresAt: new Date(open.expiresAt).toISOString() } : null,
        };
    };

    app.get("/tablets", (req, res) => res.json(listing()));

    // A new code replaces any code still open
    app.post("/tablets/code", (req, res) => {
        pairing = {
            code: String(crypto.randomInt(0, 1000000)).padStart(6, "0"),
            expiresAt: Date.now() + CODE_MS,
            failures: 0,
        };
        logging.log("Tablet pairing code shown, open for 5 minutes");
        res.json(listing());
    });

    app.post("/tablets/code/cancel", (req, res) => {
        pairing = null;
        res.json(listing());
    });

    app.post("/tablets/remove", async (req, res) => {
        const id = String(req.body?.id ?? "");
        const tablet = load().tablets.find((t) => t.id === id);
        if (!tablet) {
            return res.status(404).json({ error: "No such tablet" });
        }
        load().tablets = load().tablets.filter((t) => t.id !== id);
        await save();
        logging.log(`Removed tablet "${tablet.name}"`);
        res.json(listing());
    });
};
