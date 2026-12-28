/*
 * Lockouts for guessing a secret (the remote password, a tablet pairing code): after too many wrong
 * tries from one IP it is locked out for a minute, and after too many from all IPs in a minute
 * every try pauses for a minute.
 */
const logging = require("./logging.js");

const IP_MAX_FAILURES = 5;        // wrong tries from one IP before it is locked out
const GLOBAL_MAX_FAILURES = 20;   // wrong tries per minute from all IPs before every try pauses
const LOCKOUT_MS = 60 * 1000;

/**
 * @param {string} label  what is being tried, for the log, e.g. "Remote login"
 * @returns {{ isLockedOut: (ip: string) => boolean, recordFailure: (ip: string) => void, clear: (ip: string) => void }}
 */
exports.createLockout = (label) => {
    const failuresByIp = new Map(); // ip -> { count, lockedUntil }
    let recentFailures = [];        // timestamps of wrong tries from any IP
    let globalLockedUntil = 0;

    const isLockedOut = (ip) => Date.now() < globalLockedUntil || Date.now() < (failuresByIp.get(ip)?.lockedUntil ?? 0);

    const recordFailure = (ip) => {
        const now = Date.now();
        const entry = failuresByIp.get(ip) ?? { count: 0, lockedUntil: 0 };
        entry.count++;
        if (entry.count >= IP_MAX_FAILURES) {
            entry.count = 0;
            entry.lockedUntil = now + LOCKOUT_MS;
            logging.warn(`${label}: too many failed attempts from ${ip}, locked out for ${LOCKOUT_MS / 1000}s`);
        }
        failuresByIp.set(ip, entry);

        recentFailures = recentFailures.filter((t) => now - t < 60 * 1000);
        recentFailures.push(now);
        if (recentFailures.length >= GLOBAL_MAX_FAILURES) {
            recentFailures = [];
            globalLockedUntil = now + LOCKOUT_MS;
            logging.warn(`${label}: ${GLOBAL_MAX_FAILURES} failed attempts in a minute, all attempts paused for ${LOCKOUT_MS / 1000}s`);
        }
    };

    return { isLockedOut, recordFailure, clear: (ip) => failuresByIp.delete(ip) };
};
