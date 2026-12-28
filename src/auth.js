/*
 * Remote access control.
 *
 * Requests from this PC (OBS browser sources, the local control panel) need no password.
 * Requests from any other machine need `Web -> Remote password` to be set and a login;
 * with no password set, remote access is off.
 */
const crypto = require("crypto");
const os = require("os");
const path = require("path");

const logging = require("./logging.js");
const { createLockout } = require("./lockout.js");
const tablets = require("./tablets.js");

const COOKIE = "smstream_session";
const SESSION_MS = 6 * 24 * 60 * 60 * 1000; // 6 days

const LOOPBACK_ADDRESSES = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
// Added by proxies and tunnels (ngrok, cloudflared...), which connect from 127.0.0.1 on behalf of someone else
const PROXY_HEADERS = ["x-forwarded-for", "forwarded", "x-real-ip", "cf-connecting-ip"];

const LOGIN_VIEW = path.join(__dirname, "views", "login.hbs");

const remotePassword = () => global.config?.["Web"]?.["Remote password"] || "";

/** Host header without its port, e.g. "127.0.0.1:5000" -> "127.0.0.1", "[::1]:5000" -> "[::1]" */
const hostName = (host = "") => host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0];

/** True only for a request made on this PC, straight to this server, under a loopback host name */
const isLocalRequest = (req) =>
    LOOPBACK_ADDRESSES.includes(req.socket.remoteAddress)
    && LOOPBACK_HOSTS.includes(hostName(req.headers.host).toLowerCase())
    && !PROXY_HEADERS.some((h) => h in req.headers);

/* --- session cookie: "<expiry ms>.<HMAC-SHA256(key = password, expiry)>" --- */

const sign = (expiry, password) => crypto.createHmac("sha256", password).update(String(expiry)).digest("hex");

const safeEqual = (a, b) => {
    // Hash first so values of different lengths can still be compared in constant time
    const ha = crypto.createHash("sha256").update(a).digest();
    const hb = crypto.createHash("sha256").update(b).digest();
    return crypto.timingSafeEqual(ha, hb);
};

const getCookie = (req, name) => {
    for (const part of (req.headers.cookie || "").split(";")) {
        const i = part.indexOf("=");
        if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
    }
    return "";
};

const hasValidSession = (req) => {
    const password = remotePassword();
    const [expiry, signature] = getCookie(req, COOKIE).split(".");
    if (!password || !expiry || !signature || !(Number(expiry) > Date.now())) return false;
    return safeEqual(signature, sign(expiry, password));
};

const setSessionCookie = (res) => {
    const expiry = Date.now() + SESSION_MS;
    res.setHeader("Set-Cookie", `${COOKIE}=${expiry}.${sign(expiry, remotePassword())}; Max-Age=${SESSION_MS / 1000}; Path=/; HttpOnly; SameSite=Strict`);
};

/* --- login rate limiting --- */

const lockout = createLockout("Remote login");

/* --- pages --- */

/** Only same-site paths, so the login page can't be used to redirect somewhere else */
const safeNext = (next) => (typeof next === "string" && next.startsWith("/") && !next.startsWith("//") && !next.startsWith("/\\")) ? next : "/";

const renderLogin = (res, status, { next = "/", message = "" } = {}) =>
    res.status(status).render(LOGIN_VIEW, { layout: false, next, message });

const remoteOff = (res) => res.status(403).render(LOGIN_VIEW, {
    layout: false,
    disabled: true,
    message: "Remote access is off. Set 'Remote password' under Web in the settings on the stream PC.",
});

/* --- middleware and routes --- */

/**
 * Block cross-site writes: a page on another site can still submit a form to this server,
 * so a state-changing request whose Origin isn't this server is refused. Requests without
 * an Origin header (curl, OBS, older tools) are not from a web page and are allowed.
 */
exports.checkOrigin = (req, res, next) => {
    if (req.method === "GET" || req.method === "HEAD" || !req.headers.origin) return next();
    let originHost = "";
    try { originHost = new URL(req.headers.origin).host; } catch { /* "null" or malformed */ }
    if (originHost && originHost === req.headers.host) return next();
    logging.warn(`Refused ${req.method} ${req.path} from another site (Origin: ${req.headers.origin})`);
    res.sendStatus(403);
};

/** Register /login, /logout and the tablets' /players/pair. Must be added before requireAuth. */
exports.routes = (app) => {
    tablets.pairRoute(app);

    app.get("/login", (req, res) => {
        if (isLocalRequest(req) || hasValidSession(req)) return res.redirect(safeNext(req.query.next));
        if (!remotePassword()) return remoteOff(res);
        renderLogin(res, 200, { next: safeNext(req.query.next) });
    });

    app.post("/login", (req, res) => {
        const next = safeNext(req.body?.next);
        if (isLocalRequest(req)) return res.redirect(next);
        const password = remotePassword();
        if (!password) return remoteOff(res);

        const ip = req.socket.remoteAddress;
        if (lockout.isLockedOut(ip)) {
            return renderLogin(res, 429, { next, message: "Too many attempts. Wait a minute and try again." });
        }
        if (typeof req.body?.password === "string" && safeEqual(req.body.password, password)) {
            lockout.clear(ip);
            setSessionCookie(res);
            logging.log(`Remote login from ${ip}`);
            return res.redirect(next);
        }
        lockout.recordFailure(ip);
        logging.warn(`Remote login failed from ${ip}`);
        renderLogin(res, 401, { next, message: "Wrong password." });
    });

    app.all("/logout", (req, res) => {
        res.setHeader("Set-Cookie", `${COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Strict`);
        res.redirect("/login");
    });
};

/**
 * Let through requests from this PC and logged-in remote requests; refuse everything else.
 * A request with a tablet's token (tablets.js) reaches only the tablets' routes, from anywhere,
 * whether or not a remote password is set.
 */
exports.requireAuth = (req, res, next) => {
    const token = tablets.bearerToken(req);
    if (token !== null) {
        const tablet = tablets.verify(token);
        if (!tablet) {
            return res.status(401).json({ error: "This tablet isn't paired with this PC: pair it again" });
        }
        if (!tablets.isTabletRoute(req)) {
            return res.status(403).json({ error: "Tablets can't use this" });
        }
        req.tablet = tablet;
        return next();
    }
    if (isLocalRequest(req) || hasValidSession(req)) return next();
    if (!remotePassword()) return remoteOff(res);
    // Pages get the login form; everything else (fetch, data files, images) just gets 401
    if (req.method === "GET" && (req.headers.accept || "").includes("text/html")) {
        return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
    }
    res.sendStatus(401);
};

/** Log at start-up whether, and where, the app can be reached from other machines */
exports.logRemoteAccess = (port) => {
    const addresses = Object.values(os.networkInterfaces()).flat()
        .filter((a) => a && a.family === "IPv4" && !a.internal)
        .map((a) => `http://${a.address}:${port}`);
    const at = addresses.length ? ` at ${addresses.join(", ")}` : "";
    if (!remotePassword()) {
        logging.log("Remote access: off (set 'Remote password' under Web in the settings to enable)");
    } else {
        logging.log(`Remote access: password required${at}`);
    }
    const paired = tablets.count();
    logging.log(`Player tablets: ${paired} paired${paired ? at : ""} (pair them under Player tablets in the settings)`);
};

exports.isLocalRequest = isLocalRequest;
