/*
    The start.gg stream a set is put on when the app marks it in progress (startgg.js
    markSetInProgress), and the settings behind it, kept in data/json/startgg-streams.json
    (fixStartggStreams in data.js):

    - preferred: the channel in Settings → start.gg → Preferred stream, resolved from its URL.
      A tournament with no stream chosen uses its stream on that channel.
    - tournaments: the stream chosen on the Melee page's Current start.gg set card, by
      tournament ID ({ id: "" } is None).
    - assigned: sets the app put on a stream ([{ setId, streamId }]), so Clear set only takes
      a set off a stream the app put it on.

    A start.gg stream is matched to the preferred channel by platform, then on Twitch by its
    streamName (the channel's login, unique on Twitch) and on YouTube by its streamId (the
    channel's UC… ID: YouTube's streamName is the display name, which isn't unique).
*/
const logging = require("./logging.js");
const { readData, updateData, STARTGGSTREAMS } = require("./data.js");

exports.TWITCH = "TWITCH";
exports.YOUTUBE = "YOUTUBE";

const FETCH_TIMEOUT = 10000;

class StreamUrlError extends Error { }
exports.StreamUrlError = StreamUrlError;

// twitch.tv/<path> pages that aren't channels
const TWITCH_RESERVED = new Set(["directory", "videos", "settings", "subscriptions", "inventory", "wallet",
    "drops", "search", "downloads", "jobs", "p", "products", "prime", "turbo", "friends", "messages",
    "moderator", "popout", "embed", "u", "following"]);

const parseUrl = (text) => {
    const trimmed = String(text ?? "").trim();
    try {
        return new URL(/^[a-z]+:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
    } catch {
        throw new StreamUrlError("That isn't a URL. Paste the address of a Twitch or YouTube channel.");
    }
};

const hostIs = (url, domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`);

/**
 * What a Twitch or YouTube channel URL points at, without asking the site.
 * @returns {{source: string, login?: string, handle?: string, channelId?: string, path?: string}}
 */
const channelOfUrl = (text) => {
    const url = parseUrl(text);
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    if (hostIs(url, "twitch.tv")) {
        const login = parts[0]?.toLowerCase();
        if (!login || TWITCH_RESERVED.has(login) || !/^[a-z0-9_]{1,25}$/.test(login)) {
            throw new StreamUrlError("That Twitch address isn't a channel. It should look like twitch.tv/<channel>.");
        }
        return { source: exports.TWITCH, login };
    }
    if (hostIs(url, "youtube.com")) {
        const [first, second] = parts;
        if (first?.startsWith("@") && first.length > 1) {
            return { source: exports.YOUTUBE, handle: first, path: `/${encodeURIComponent(first)}` };
        }
        if (first === "channel" && /^UC[\w-]{22}$/.test(second ?? "")) {
            return { source: exports.YOUTUBE, channelId: second, path: `/channel/${second}` };
        }
        if ((first === "c" || first === "user") && second) {
            return { source: exports.YOUTUBE, path: `/${first}/${encodeURIComponent(second)}` };
        }
        throw new StreamUrlError("That YouTube address isn't a channel. It should look like youtube.com/@<channel>.");
    }
    throw new StreamUrlError("Only Twitch and YouTube channels can be used.");
};

/**
 * Read a YouTube channel's ID and @handle from its page (YouTube's API needs a key; the page
 * names the channel in its canonical link). Works the same in the EU, where YouTube adds its
 * cookie banner to the page.
 */
const fetchYoutubeChannel = async (path) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
    let res, html;
    try {
        res = await fetch(`https://www.youtube.com${path}`, {
            headers: { "Accept-Language": "en" },
            signal: controller.signal,
        });
        html = await res.text();
    } catch (e) {
        throw new StreamUrlError(`Couldn't reach YouTube (${e.name === "AbortError" ? "no answer" : e?.cause?.code || e.message}). `
            + "Try again, or use the channel's youtube.com/channel/UC… address.");
    } finally {
        clearTimeout(timeout);
    }
    if (res.status === 404) {
        throw new StreamUrlError("YouTube has no channel at that address.");
    }
    const channelId = html.match(/<link rel="canonical" href="https?:\/\/www\.youtube\.com\/channel\/(UC[\w-]{22})"/)?.[1]
        ?? html.match(/<meta itemprop="identifier" content="(UC[\w-]{22})"/)?.[1];
    if (!res.ok || !channelId) {
        throw new StreamUrlError(`Couldn't read the channel from YouTube (HTTP ${res.status}). `
            + "Try again, or use the channel's youtube.com/channel/UC… address.");
    }
    const handle = html.match(/"vanityChannelUrl":"https?:\/\/www\.youtube\.com\/(@[^"\/]+)"/)?.[1];
    return { channelId, handle: handle ? decodeURIComponent(handle) : undefined };
};

/**
 * A preferred stream URL as stored: { url, source, key, label } (plus `input`, the text it was resolved from). `url` is the channel's address,
 * `key` what start.gg streams are matched on and `label` what the pages show
 * (the Twitch login or the YouTube @handle; "" for a YouTube channel without one).
 * @throws {StreamUrlError} with a message for the Settings page
 */
exports.resolvePreferred = async (text) => {
    const channel = channelOfUrl(text);
    if (channel.source === exports.TWITCH) {
        return { url: `https://www.twitch.tv/${channel.login}`, source: exports.TWITCH, key: channel.login, label: channel.login };
    }
    let found;
    try {
        found = await fetchYoutubeChannel(channel.path);
    } catch (e) {
        if (!channel.channelId) {
            throw e;
        }
        // The ID is in the URL, so the channel still works; only its @handle is unknown
        logging.warn(`Couldn't read the @handle of YouTube channel ${channel.channelId} - ${e.message}`);
        found = { channelId: channel.channelId };
    }
    const handle = found.handle ?? channel.handle ?? "";
    return {
        url: handle ? `https://www.youtube.com/${handle}` : `https://www.youtube.com/channel/${found.channelId}`,
        source: exports.YOUTUBE,
        key: found.channelId,
        label: handle,
    };
};

/** The preferred channel as the pages show it: { url, source, label }, or null */
exports.preferredForPage = (preferred) => preferred
    ? { url: preferred.url, source: preferred.source, label: preferred.label }
    : null;

const configuredUrl = () => String(global.config?.["start.gg"]?.["Preferred stream"] ?? "").trim();

/**
 * Before config.json is saved: resolve its Preferred stream (when it changed), store it, and put
 * the channel's own address in the config.
 * @param {object} newConfig  the config about to be written; changed in place
 * @throws {StreamUrlError} when the URL isn't a channel that can be found
 */
exports.applyPreferredSetting = async (newConfig) => {
    const section = newConfig?.["start.gg"];
    if (!section) {
        return;
    }
    const text = String(section["Preferred stream"] ?? "").trim();
    const { preferred } = await readData(STARTGGSTREAMS);
    if (text === "") {
        section["Preferred stream"] = "";
        if (preferred) {
            await updateData(STARTGGSTREAMS, (store) => ({ ...store, preferred: null }));
        }
        return;
    }
    if (resolvedFrom(preferred, text)) {
        section["Preferred stream"] = preferred.url;
        return;
    }
    const resolved = { ...await exports.resolvePreferred(text), input: text };
    failedUrl = "";
    section["Preferred stream"] = resolved.url;
    await updateData(STARTGGSTREAMS, (store) => ({ ...store, preferred: resolved }));
    logging.log(`Preferred stream set to ${resolved.source.toLowerCase()} ${resolved.label || resolved.key}`);
};

/** Whether the stored channel was resolved from this config.json value (tidied by Settings, or as written by hand) */
const resolvedFrom = (preferred, url) => !!preferred && (preferred.url === url || preferred.input === url);

// A config.json value that couldn't be resolved, so it's tried (and warned about) once per run
let failedUrl = "";

/**
 * The preferred channel, or null. If config.json's URL was changed by hand since it was last
 * resolved, it's resolved again (null if that fails).
 */
exports.preferred = async () => {
    const url = configuredUrl();
    if (!url || url === failedUrl) {
        return null;
    }
    const { preferred } = await readData(STARTGGSTREAMS);
    if (resolvedFrom(preferred, url)) {
        return preferred;
    }
    try {
        const resolved = { ...await exports.resolvePreferred(url), input: url };
        await updateData(STARTGGSTREAMS, (store) => ({ ...store, preferred: resolved }));
        return resolved;
    } catch (e) {
        failedUrl = url;
        logging.warn(`Preferred stream "${url}" in config.json can't be used - ${e.message}`);
        return null;
    }
};

/** Whether a start.gg stream (Streams: streamSource, streamName, streamId) is the preferred channel */
const isPreferred = (stream, preferred) => {
    if (!preferred || stream?.streamSource !== preferred.source) {
        return false;
    }
    return preferred.source === exports.TWITCH
        ? String(stream.streamName ?? "").toLowerCase() === preferred.key
        : String(stream.streamId ?? "") === preferred.key;
};

/** A stream as the pages and the store keep it */
const streamSummary = (stream) => ({
    id: String(stream.id),
    name: stream.streamName ?? "",
    source: stream.streamSource ?? "",
    enabled: stream.enabled !== false,
});

/**
 * The stream a tournament's sets go on.
 * @param {string} tournamentId
 * @param {object[]} streams  the tournament's streams (Streams: id enabled streamName streamSource streamId)
 * @returns {Promise<{stream: object|null, saved: boolean, unavailable: object|null, preferred: object|null}>}
 *   stream: the one to use ({ id, name, source }), or null for none. saved: chosen on the
 *   card (otherwise it's the preferred channel's, if the tournament has it). unavailable: the
 *   chosen stream when the tournament no longer has it, or has disabled it.
 */
exports.choose = async (tournamentId, streams) => {
    const store = await readData(STARTGGSTREAMS);
    const preferred = await exports.preferred();
    const saved = store.tournaments[String(tournamentId)];
    const list = (streams ?? []).filter(Boolean);
    if (saved) {
        if (saved.id === "") {
            return { stream: null, saved: true, unavailable: null, preferred };
        }
        const found = list.find((stream) => String(stream.id) === saved.id);
        if (!found || found.enabled === false) {
            return { stream: null, saved: true, unavailable: saved, preferred };
        }
        return { stream: streamSummary(found), saved: true, unavailable: null, preferred };
    }
    const match = list.find((stream) => stream.enabled !== false && isPreferred(stream, preferred));
    return { stream: match ? streamSummary(match) : null, saved: false, unavailable: null, preferred };
};

exports.streamSummary = streamSummary;

/**
 * Save the stream chosen for a tournament's sets.
 * @param {object|null} stream  { id, name, source }, or null for None
 */
exports.saveChoice = (tournamentId, stream) => updateData(STARTGGSTREAMS, (store) => {
    store.tournaments[String(tournamentId)] = stream
        ? { id: String(stream.id), name: stream.name ?? "", source: stream.source ?? "" }
        : { id: "", name: "", source: "" };
    return store;
});

/** Remember that the app put a set on a stream */
exports.recordAssigned = (setId, streamId) => updateData(STARTGGSTREAMS, (store) => {
    store.assigned = store.assigned.filter((entry) => entry.setId !== String(setId));
    store.assigned.push({ setId: String(setId), streamId: String(streamId) });
    return store;
});

/** The stream the app put a set on, or null */
exports.assignedStream = async (setId) =>
    (await readData(STARTGGSTREAMS)).assigned.find((entry) => entry.setId === String(setId))?.streamId ?? null;

/** Forget that the app put a set on a stream */
exports.forgetAssigned = (setId) => updateData(STARTGGSTREAMS, (store) => {
    if (!store.assigned.some((entry) => entry.setId === String(setId))) {
        return undefined;
    }
    store.assigned = store.assigned.filter((entry) => entry.setId !== String(setId));
    return store;
});
