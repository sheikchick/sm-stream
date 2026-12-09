/*
	Set History page (/set-history): the sets saved for each tournament in
	data/json/tournaments/<folder>/, their games, timecodes and recordings.
	Fix a set's start/end or recording, re-link moved recordings, cut VODs
	again with ffmpeg, delete sets. Server side: src/set-history.js.

	Each set is addressed by its index in the file and sent along as the
	page last saw it (`original`); the server refuses a change when the file
	no longer matches, so the page reloads instead of hitting the wrong set.

	Sets sharing a `vodGroup` (a Grand Final and its reset, in one recording)
	are cut as one VOD, from the first one's start to the last one's end. They
	share one card: one Start, End and recording, and Unlink instead of Delete.
	Two Grand Final sets of the same players in the same recording that aren't
	linked get a button between them to link them.
*/

const API = "/set-history/tournaments"

let tournaments = []	// [{ folder, file, tournamentName, setCount, modified }]
let current = null		// { folder, file, tournamentName, outputDir, recordings }
let batch = null		// Output all in progress: { stop: boolean }

$(document).ready(() => {
	$("#tournament-select").on("change", function () {
		if (!confirmDiscard()) {
			$(this).val(current?.folder)
			return
		}
		loadTournament($(this).val())
	})
	$("#tournament-name").on("input", () => {
		const changed = $("#tournament-name").val().trim() !== (current?.tournamentName ?? "")
		$("#tournament-name").toggleClass("is-dirty", changed)
		$("#tournament-name-save").prop("disabled", !changed || !$("#tournament-name").val().trim())
	}).on("keydown", (e) => {
		if (e.key === "Enter") saveTournamentName()
	})
	$("#tournament-name-save").on("click", saveTournamentName)
	confirmTwice($("#output-all"), outputAll)
	$("#output-stop").on("click", () => {
		if (batch) {
			batch.stop = true
			$("#output-stop").prop("disabled", true)
			setStatus("#tournament-status", "Stopping after the set being cut now…")
		}
	})
	$("#set-search").on("input", applySearch)

	$("#set-list")
		.on("input", "input", function () {
			const time = $(this).is(".set__timecode")
			// Timecodes take only digits and colons; they are filled out to HH:MM:SS on leaving the field
			if (time && /[^\d:]/.test(this.value)) {
				const caret = this.selectionStart - (this.value.slice(0, this.selectionStart).match(/[^\d:]/g)?.length ?? 0)
				this.value = this.value.replace(/[^\d:]/g, "")
				this.setSelectionRange(caret, caret)
			}
			markSet($(this).closest(".set-card"), time)
		})
		.on("change", ".set__timecode", function () {
			fillTime($(this))
			markSet($(this).closest(".set-card"))
		})
		.on("keydown", ".set__timecode", function (e) {
			// Up/Down nudge by a second, Shift by 10
			if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return
			const ms = parseTime($(this).val())
			if (ms === null) return
			e.preventDefault()
			const step = (e.shiftKey ? 10000 : 1000) * (e.key === "ArrowUp" ? 1 : -1)
			$(this).val(formatTime(Math.max(0, ms + step), Math.floor))
			markSet($(this).closest(".set-card"))
		})
		.on("keydown", ".set-card input", function (e) {
			if (e.key !== "Enter") return
			if ($(this).is(".set__timecode")) fillTime($(this))
			markSet($(this).closest(".set-card"))
			saveSet($(this).closest(".set-card"))
		})
		.on("click", ".set__save", function () { saveSet($(this).closest(".set-card")) })
		.on("click", ".set__output", function () { outputSet($(this).closest(".set-card")) })
		.on("click", ".set-link__link", function () { linkSets($(this).closest(".set-link")) })
		.on("click", ".set__unlink", function () { unlinkSets($(this).closest(".set-card")) })

	$("#recording-list")
		.on("input", "input", function () {
			const row = $(this).closest(".recording")
			const changed = $(this).val().trim() !== row.data("recording").path
			$(this).toggleClass("is-dirty", changed)
			row.find(".recording__save").prop("disabled", !changed || !$(this).val().trim())
		})
		.on("keydown", "input", function (e) {
			if (e.key === "Enter") relinkRecording($(this).closest(".recording"))
		})
		.on("click", ".recording__save", function () { relinkRecording($(this).closest(".recording")) })
	$("#relink-folder").on("submit", (e) => {
		e.preventDefault()
		relinkFolder()
	})

	// A tournament picked through the address (#Folder, back/forward)
	window.addEventListener("hashchange", () => {
		const folder = decodeURIComponent(location.hash.slice(1))
		if (folder === current?.folder || !tournaments.some((t) => t.folder === folder)) return
		if (batch || !confirmDiscard()) {
			history.replaceState(null, "", `#${encodeURIComponent(current.folder)}`)
			return
		}
		$("#tournament-select").val(folder)
		loadTournament(folder)
	})

	// Leaving with unsaved edits, or during Output all, asks first
	window.addEventListener("beforeunload", (e) => {
		if (dirtyCards().length || batch) {
			e.preventDefault()
			e.returnValue = ""
		}
	})

	loadTournaments()
})

/* ---------- Server ---------- */

/** Call the server; rejects with the server's error message */
async function api(method, url, body) {
	const response = await fetch(url, {
		method,
		headers: body ? { "Content-Type": "application/json" } : {},
		body: body ? JSON.stringify(body) : undefined,
	})
	const data = await response.json().catch(() => ({}))
	if (!response.ok) {
		throw Object.assign(new Error(data.error || `${response.status} ${response.statusText}`), { status: response.status })
	}
	return data
}

const tournamentUrl = (folder = current.folder) => `${API}/${encodeURIComponent(folder)}`

async function loadTournaments() {
	try {
		tournaments = await api("GET", API)
	} catch (e) {
		setStatus("#tournament-status", `Couldn't list the tournaments - ${e.message}`, "err")
		return
	}
	const select = $("#tournament-select").empty()
	for (const t of tournaments) {
		select.append($("<option>").val(t.folder).text(tournamentOptionText(t)))
	}
	if (!tournaments.length) {
		setStatus("#tournament-status", "No tournaments yet. A set is saved here when it ends while the app is running.")
		renderSets([])
		return
	}
	// The folder in the address (#Folder) if there is one, otherwise the most recent tournament
	const wanted = decodeURIComponent(location.hash.slice(1))
	const folder = tournaments.some((t) => t.folder === wanted) ? wanted : tournaments[0].folder
	select.val(folder)
	loadTournament(folder)
}

function tournamentOptionText(t) {
	const legacy = t.file !== "tournament-sets.json" ? ` · old file (${t.file})` : ""
	return `${t.tournamentName} · ${t.setCount} set${t.setCount === 1 ? "" : "s"}${legacy}`
}

/** Load a tournament; keepScroll leaves the page where it is (after a re-link) */
async function loadTournament(folder, { keepScroll = false } = {}) {
	const scroll = window.scrollY
	let data
	try {
		data = await api("GET", tournamentUrl(folder))
	} catch (e) {
		setStatus("#tournament-status", `Couldn't load ${folder} - ${e.message}`, "err")
		return
	}
	current = data
	history.replaceState(null, "", `#${encodeURIComponent(folder)}`)
	$("#tournament-name").val(data.tournamentName).removeClass("is-dirty")
	$("#tournament-name-save").prop("disabled", true)
	$("#tournament-file").text(data.file ?? "")
		.attr("title", data.file && data.file !== "tournament-sets.json"
			? `An older file. The first change saves the sets to tournament-sets.json; ${data.file} is kept as it is.`
			: "")
	setStatus("#tournament-status", `VODs are saved to ${data.outputDir}`)
	setStatus("#recordings-status", "")
	renderRecordings(data.recordings)
	renderSets(data.sets)
	showPathEnds($("#main"))
	if (keepScroll) window.scrollTo(0, scroll)
}

/* ---------- Tournament name ---------- */

async function saveTournamentName() {
	const name = $("#tournament-name").val().trim()
	if (!current || !name || name === current.tournamentName) return
	const button = $("#tournament-name-save")
	flashState(button, "busy", 0)
	try {
		const result = await api("POST", `${tournamentUrl()}/name`, { tournamentName: name })
		current.tournamentName = result.tournamentName
		current.file = "tournament-sets.json"
		$("#tournament-name").val(result.tournamentName).removeClass("is-dirty")
		$("#tournament-file").text(current.file).attr("title", "")
		button.prop("disabled", true)
		flashState(button, "ok")
		updateTournamentOption()
	} catch (e) {
		flashState(button, "err")
		setStatus("#tournament-status", `Couldn't save the name - ${e.message}`, "err")
	}
}

/** Refresh the open tournament's entry in the folder list after a change */
function updateTournamentOption() {
	const t = tournaments.find((t) => t.folder === current.folder)
	if (!t) return
	t.tournamentName = current.tournamentName
	t.file = current.file
	t.setCount = setsIn($("#set-list .set-card"))
	$("#tournament-select option").filter((i, o) => o.value === t.folder).text(tournamentOptionText(t))
}

/* ---------- Recordings ---------- */

function renderRecordings(recordings) {
	const list = $("#recording-list").empty()
	if (!recordings.length) {
		list.append($("<p class='recordings__empty'>").text("No recordings."))
	}
	for (const recording of recordings) {
		const { name, folder } = splitPath(recording.path)
		const row = $(`
			<div class="recording">
				<div class="recording__head">
					<span class="badge"></span>
					<span class="recording__name"></span>
					<span class="recording__count"></span>
				</div>
				<div class="inline-save">
					<input type="text" class="recording__path" spellcheck="false" aria-label="Recording path">
					<button type="button" class="btn btn--sm recording__save" disabled
						title="Every set using this recording moves to the new path">
						<i class="fa-solid fa-floppy-disk"></i>Save</button>
				</div>
			</div>`)
		row.data("recording", recording).toggleClass("is-missing", !recording.exists)
		setBadge(row.find(".badge"), recording.exists)
		row.find(".recording__name").text(name || "(no file)").attr("title", folder)
		row.find(".recording__count").text(`${recording.setCount} set${recording.setCount === 1 ? "" : "s"}`)
		row.find(".recording__path").val(recording.path)
		list.append(row)
	}
}

function setBadge(badge, exists) {
	badge.toggleClass("badge--ok", exists).toggleClass("badge--err", !exists)
		.html(exists ? "<i class='fa-solid fa-circle-check'></i>Found" : "<i class='fa-solid fa-triangle-exclamation'></i>Missing")
		.attr("title", exists ? "The recording is at this path" : "No recording at this path, so its VODs can't be cut")
}

async function relinkRecording(row) {
	const from = row.data("recording").path
	const to = row.find(".recording__path").val().trim()
	if (!to || to === from || !confirmDiscard()) return
	const button = row.find(".recording__save")
	flashState(button, "busy", 0)
	try {
		const { relinked } = await api("POST", `${tournamentUrl()}/relink`, { from, to })
		const sets = relinked.reduce((n, r) => n + r.sets, 0)
		await loadTournament(current.folder, { keepScroll: true })
		setStatus("#recordings-status", `Moved ${sets} set${sets === 1 ? "" : "s"} to ${splitPath(to).name}.`, "ok")
	} catch (e) {
		flashState(button, "err")
		setStatus("#recordings-status", `Couldn't change the recording - ${e.message}`, "err")
	}
}

async function relinkFolder() {
	const folder = $("#relink-folder-path").val().trim()
	if (!folder || !confirmDiscard()) return
	const button = $("#relink-folder button")
	flashState(button, "busy", 0)
	try {
		const { relinked, notFound } = await api("POST", `${tournamentUrl()}/relink`, { folder })
		flashState(button, "")
		if (relinked.length) {
			await loadTournament(current.folder, { keepScroll: true })
		}
		const total = relinked.length + notFound.length
		if (!total) {
			setStatus("#recordings-status", "No recordings are missing.", "ok")
		} else {
			const missing = notFound.length ? ` Not in that folder: ${notFound.map((p) => splitPath(p).name || p).join(", ")}.` : ""
			setStatus("#recordings-status", `Found ${relinked.length} of ${total} missing recording${total === 1 ? "" : "s"}.${missing}`,
				notFound.length ? "warn" : "ok")
		}
	} catch (e) {
		flashState(button, "err")
		setStatus("#recordings-status", e.message, "err")
	}
}

/* ---------- Sets ---------- */

/**
 * Doubles if any game had two characters on a team. Each game records a second
 * character only when its replay had 4 players, while the set's isDoubles is
 * the overlay toggle at set end, so the flag only counts for a set without games.
 * (The same rule as isDoublesSet in src/util.js, which names the VOD files.)
 */
function isDoublesSet(set) {
	return Array.isArray(set.games) && set.games.length
		? set.games.some((game) => [game?.team1, game?.team2]
			.some((team) => Array.isArray(team) && team.filter((p) => p?.character).length > 1))
		: !!set.isDoubles
}

function teamName(team, doubles) {
	const names = team?.names ?? []
	return doubles
		? `${names[0] || "?"} & ${names[1] || "?"}`
		: names[0] || "?"
}

function renderSets(entries) {
	const list = $("#set-list").empty()
	for (const group of groupEntries(entries)) {
		list.append(buildSet(group))
	}
	renderLinkOffers()
	$("#output-all").prop("disabled", !entries.length)
	applySearch()
}

/* ---------- Linked sets (one VOD) ---------- */

/**
 * Sort the entries into cards: sets linked by `vodGroup` and in the same
 * recording share one card, at the first one's place (as vodOf on the server
 * cuts them); any other set has a card of its own.
 * @returns {object[][]} each card's entries, in file order
 */
function groupEntries(entries) {
	const cards = []
	const placed = new Set()
	for (const entry of entries) {
		if (placed.has(entry)) continue
		const group = entry.set.vodGroup
		const linked = group ? entries.filter((e) => e.set.vodGroup === group) : []
		if (linked.length > 1 && linked.every((e) => e.set.vod === entry.set.vod)) {
			linked.forEach((e) => placed.add(e))
			cards.push(linked)
		} else {
			cards.push([entry])
		}
	}
	return cards
}

/** A card's sets: [{ index, set }], two for linked sets */
const entriesOf = (card) => card.data("entries")
const isLinkedCard = (card) => entriesOf(card).length > 1

const isGrandFinalSet = (set) => isGrandFinalRound(set.round)

/** The set's players without the " (L)" of sets saved before teamN.losers, e.g. "c:leo|Rain" */
function playersOf(set) {
	const doubles = isDoublesSet(set)
	return [set.team1, set.team2]
		.flatMap((team) => (team?.names ?? []).slice(0, doubles ? 2 : 1))
		.map((name) => String(name ?? "").replace(/\s*\(L\)\s*$/, "").trim())
		.sort().join("|")
}

/** Two cards in a row that could be a Grand Final and its reset in the same recording */
function canLink(a, b) {
	if (isLinkedCard(a) || isLinkedCard(b)) return false
	const [setA, setB] = [entriesOf(a)[0].set, entriesOf(b)[0].set]
	return setA.vod === setB.vod && isGrandFinalSet(setA) && isGrandFinalSet(setB) && playersOf(setA) === playersOf(setB)
}

/** Put a Link button between each two cards that could be linked */
function renderLinkOffers() {
	const list = $("#set-list")
	list.find(".set-link").remove()
	const cards = list.find(".set-card").toArray().map((c) => $(c))
	for (let i = 1; i < cards.length; i++) {
		if (canLink(cards[i - 1], cards[i])) {
			cards[i].before($(`
				<div class="set-link">
					<button type="button" class="btn btn--sm btn--ghost set-link__link"
						title="A Grand Final and its reset: cut them as one VOD, from the start of the first to the end of the second">
						<i class="fa-solid fa-link"></i>Link as one VOD</button>
				</div>`).data("cards", [cards[i - 1], cards[i]]))
		}
	}
	updateLinkControls()
}

/** Hide a Link button when search hides a set next to it; no linking or unlinking during Output all */
function updateLinkControls() {
	$("#set-list .set-link").each(function () {
		const bar = $(this)
		bar.prop("hidden", bar.data("cards").some((c) => c.prop("hidden")))
		bar.find("button").prop("disabled", !!batch)
	})
	$("#set-list .set__unlink").prop("disabled", !!batch)
}

/** The file has been written: it is tournament-sets.json now, even if it was an older file */
function markFileSaved() {
	current.file = "tournament-sets.json"
	$("#tournament-file").text(current.file).attr("title", "")
}

/** Take the server's copies of the sets a change touched ({ index: set }) */
function applyChanged(changed = {}) {
	$("#set-list .set-card").each(function () {
		for (const entry of entriesOf($(this))) {
			if (entry.index in changed) entry.set = changed[entry.index]
		}
	})
	markFileSaved()
}

/** Replace cards with new ones for the same sets, grouped again (after a link or unlink) */
function regroup(oldCards) {
	const fresh = groupEntries(oldCards.flatMap(entriesOf)).map(buildSet)
	oldCards[0].before(fresh)
	oldCards.forEach((c) => c.remove())
	renderLinkOffers()
	applySearch()
	fresh.forEach(showPathEnds)
	return fresh
}

async function linkSets(bar) {
	const [a, b] = bar.data("cards")
	if (a.hasClass("is-edited") || b.hasClass("is-edited")) {
		setSetStatus(b, "Save or undo your changes before linking", "warn")
		return
	}
	const [first, second] = [entriesOf(a)[0], entriesOf(b)[0]]
	const button = bar.find(".set-link__link")
	flashState(button, "busy", 0)
	try {
		const { changed } = await api("POST", `${tournamentUrl()}/sets/${first.index}/link`, {
			original: first.set,
			with: { index: second.index, original: second.set },
		})
		applyChanged(changed)
		const [card] = regroup([a, b])
		setSetStatus(card, "Linked: Output VOD cuts both sets as one VOD", "ok")
	} catch (e) {
		flashState(button, "err")
		setSetStatus(b, conflictText(e), "err")
	}
}

async function unlinkSets(card) {
	if (card.hasClass("is-edited")) {
		setSetStatus(card, "Save or undo your changes before unlinking", "warn")
		return
	}
	const entry = entriesOf(card)[0]
	const button = card.find(".set__unlink")
	flashState(button, "busy", 0)
	try {
		const { changed } = await api("POST", `${tournamentUrl()}/sets/${entry.index}/unlink`, { original: entry.set })
		applyChanged(changed)
		const fresh = regroup([card])
		setSetStatus(fresh.at(-1), "Unlinked: each set has its own times and VOD again", "ok")
	} catch (e) {
		flashState(button, "err")
		setSetStatus(card, conflictText(e), "err")
	}
}

/* ---------- Set cards ---------- */

/**
 * A card for one set, or for linked sets cut as one VOD: each set's round,
 * players and games, then one Start (the first set's), End (the last set's)
 * and recording. Linked sets have Unlink instead of Delete.
 */
function buildSet(entries) {
	const linked = entries.length > 1
	const card = $(`
		<article class="set-card">
			<div class="set__edit">
				<label class="field set__time">
					<span class="field__label">Start</span>
					<input type="text" class="set__start set__timecode" inputmode="numeric" maxlength="8" placeholder="HH:MM:SS" spellcheck="false"
						title="Type digits, e.g. 915 for 00:09:15. Up/Down: ±1 s, Shift: ±10 s">
				</label>
				<label class="field set__time">
					<span class="field__label">End</span>
					<input type="text" class="set__end set__timecode" inputmode="numeric" maxlength="8" placeholder="HH:MM:SS" spellcheck="false"
						title="Type digits, e.g. 915 for 00:09:15. Up/Down: ±1 s, Shift: ±10 s">
				</label>
				<span class="set__length" title="Length of the VOD"></span>
				<label class="field set__vod">
					<span class="field__label">Recording <span class="badge"></span></span>
					<input type="text" class="set__vod-path" spellcheck="false">
				</label>
			</div>
			<p class="set__status status" role="status"></p>
		</article>`)
	card.prepend(entries.map(() => $(`
		<section class="set__part">
			<header class="set__head">
				<span class="set__round"></span>
				<span class="set__teams">
					<span class="set__team set__team--1"></span>
					<span class="set__score"></span>
					<span class="set__team set__team--2"></span>
				</span>
				<span class="set__kind"></span>
			</header>
			<ol class="games"></ol>
		</section>`)))
	card.find(".set__head").first().append($(`
		<div class="set__actions">
			<button type="button" class="btn btn--sm set__save" disabled>
				<i class="fa-solid fa-floppy-disk"></i>Save</button>
			<button type="button" class="btn btn--sm btn--ghost set__output">
				<i class="fa-solid fa-scissors"></i>Output VOD</button>
			${linked
				? `<button type="button" class="btn btn--sm btn--ghost set__unlink"
					title="Give each set its own times and VOD again (to delete one, or change the times between them)">
					<i class="fa-solid fa-link-slash"></i>Unlink</button>`
				: `<button type="button" class="btn btn--sm btn--ghost set__delete" title="Delete this set from the file">
					<i class="fa-solid fa-trash"></i><span class="btn__label">Delete</span></button>`}
		</div>`))
	card.data("entries", entries).toggleClass("is-linked", linked)
	if (linked) {
		card.find(".set__start").attr("title", (i, t) => `The ${entries[0].set.round || "first set"}'s start. ${t}`)
		card.find(".set__end").attr("title", (i, t) => `The ${entries.at(-1).set.round || "last set"}'s end. ${t}`)
	} else {
		confirmTwice(card.find(".set__delete"), () => deleteSet(card))
	}
	fillSet(card)
	return card
}

/** The card's saved times: the first set's start and the last set's end (one set: its own) */
function savedTimecodes(card) {
	const entries = entriesOf(card)
	return [entries[0].set.timecodes?.[0], entries.at(-1).set.timecodes?.[1]]
}

/** Show the card's saved values (on build and after a save) */
function fillSet(card) {
	const entries = entriesOf(card)
	card.find(".set__part").each(function (i) {
		const part = $(this)
		const { set } = entries[i]
		const doubles = isDoublesSet(set)
		const games = Array.isArray(set.games) ? set.games : []
		const won = [1, 2].map((team) => games.filter((g) => g?.winner === team).length)
		const winner = set.winner || (won[0] > won[1] ? 1 : won[1] > won[0] ? 2 : 0)

		part.find(".set__round").text(set.round || "No round")
		part.find(".set__team--1").text(teamName(set.team1, doubles)).toggleClass("is-winner", winner === 1)
		part.find(".set__team--2").text(teamName(set.team2, doubles)).toggleClass("is-winner", winner === 2)
		part.find(".set__score").text(games.length ? `${won[0]} – ${won[1]}` : "vs")
		part.find(".set__kind").text(doubles ? "Doubles" : "Singles")
		part.find(".games").empty().append(games.map(buildGame))
	})

	const [start, end] = savedTimecodes(card)
	card.find(".set__start").val(formatTime(start, Math.floor)).data("shown", formatTime(start, Math.floor))
	card.find(".set__end").val(formatTime(end, Math.ceil)).data("shown", formatTime(end, Math.ceil))
	card.find(".set__vod-path").val(entries[0].set.vod ?? "")
	card.find("input").removeClass("is-dirty is-invalid")
	setSetVodFound(card, recordingExists(entries[0].set.vod))
	markSet(card)
}

function buildGame(game, i) {
	const row = $(`
		<li class="game">
			<span class="game__number"></span>
			<span class="game__stage"></span>
			<span class="game__team game__team--1"></span>
			<span class="game__team game__team--2"></span>
		</li>`)
	row.find(".game__number").text(`G${i + 1}`)
	row.find(".game__stage").text(game?.stage || "Unknown stage")
	for (const team of [1, 2]) {
		const side = row.find(`.game__team--${team}`).toggleClass("is-winner", game?.winner === team)
		if (game?.winner === team) side.attr("title", "Won this game")
		for (const player of (game?.[`team${team}`] ?? []).filter((p) => p?.character)) {
			const stocks = Number(player.stocks) || 0
			side.append($(`<span class="stock"><img alt=""><span class="stock__count"></span></span>`)
				.toggleClass("is-out", stocks === 0)
				.attr("title", `${player.character} - ${stocks} stock${stocks === 1 ? "" : "s"} left`)
				.find("img").attr("src", `/stock?character=${encodeURIComponent(player.character)}&colour=${encodeURIComponent(player.colour ?? "")}`).end()
				.find(".stock__count").text(stocks).end())
		}
	}
	return row
}

function recordingExists(vod) {
	return !!current?.recordings?.find((r) => r.path === vod)?.exists
}

function setSetVodFound(card, exists) {
	card.data("vodExists", exists)
	setBadge(card.find(".set__vod .badge"), exists)
	card.find(".set__output").prop("disabled", !exists || !!batch)
		.attr("title", !exists ? "The recording is missing: fix its path first"
			: isLinkedCard(card) ? "Cut one VOD of both sets, from the Start to the End"
			: "Cut this set's VOD from the recording")
}

/**
 * The card's timecodes as ms, or an error message. A field still showing what
 * it was filled with keeps the exact saved ms, so saving never rounds them.
 * Linked sets keep the times between them (the first set's end, the last
 * one's start), so the Start and End must stay on the right side of those.
 */
function readTimecodes(card) {
	const saved = savedTimecodes(card)
	const result = []
	for (const [i, selector] of [[0, ".set__start"], [1, ".set__end"]]) {
		const input = card.find(selector)
		if (input.val().trim() === input.data("shown")) {
			result.push(saved[i])
			continue
		}
		const ms = parseTime(input.val())
		if (ms === null) return { error: `${i ? "End" : "Start"} must be HH:MM:SS` }
		result.push(ms)
	}
	if (result[1] <= result[0]) return { error: "The end must be after the start" }
	if (isLinkedCard(card)) {
		const entries = entriesOf(card)
		const [first, last] = [entries[0].set, entries.at(-1).set]
		if (!(result[0] < first.timecodes?.[1])) {
			return { error: `The start must be before the end of the ${first.round || "first set"} (${formatTime(first.timecodes?.[1], Math.ceil)}). Unlink to change the times between the sets.` }
		}
		if (!(result[1] > last.timecodes?.[0])) {
			return { error: `The end must be after the start of the ${last.round || "last set"} (${formatTime(last.timecodes?.[0], Math.floor)}). Unlink to change the times between the sets.` }
		}
	}
	return { timecodes: result }
}

/**
 * Mark changed fields, check the timecodes and show the VOD length. While a
 * timecode is being typed (`typing`) it isn't flagged as wrong yet, as "91" on
 * the way to "915" would be.
 */
function markSet(card, typing = false) {
	const start = card.find(".set__start")
	const end = card.find(".set__end")
	const vod = card.find(".set__vod-path")
	start.toggleClass("is-dirty", start.val().trim() !== start.data("shown"))
	end.toggleClass("is-dirty", end.val().trim() !== end.data("shown"))
	vod.toggleClass("is-dirty", vod.val().trim() !== (entriesOf(card)[0].set.vod ?? ""))
	for (const input of [start, end]) {
		const invalid = input.val().trim() !== input.data("shown") && parseTime(input.val()) === null
		if (!typing || !invalid) input.toggleClass("is-invalid", invalid)
	}

	const { timecodes, error } = readTimecodes(card)
	card.find(".set__length").text(timecodes ? formatTime(timecodes[1] - timecodes[0], Math.round) : "")
	const dirty = card.find("input.is-dirty").length > 0
	card.toggleClass("is-edited", dirty)
	card.find(".set__save").prop("disabled", !dirty || !!error || !vod.val().trim())
	if (!typing || !error) setSetStatus(card, dirty && error ? error : "", dirty && error ? "err" : "")
}

const dirtyCards = () => $("#set-list .set-card.is-edited")

function confirmDiscard() {
	return !dirtyCards().length || confirm("Discard your unsaved set edits?")
}

/** Save the card: Start to the first set, End to the last, the recording to all of them */
async function saveSet(card) {
	const entries = entriesOf(card)
	const { timecodes, error } = readTimecodes(card)
	const vod = card.find(".set__vod-path").val().trim()
	if (error || !vod || !card.hasClass("is-edited")) return
	const button = card.find(".set__save")
	const body = { timecodes, vod, original: entries[0].set }
	if (entries.length > 1) body.linked = { index: entries.at(-1).index, original: entries.at(-1).set }
	flashState(button, "busy", 0)
	try {
		const result = await api("POST", `${tournamentUrl()}/sets/${entries[0].index}`, body)
		applyChanged(result.changed)
		addRecording(vod, result.vodExists)
		fillSet(card)
		setSetVodFound(card, result.vodExists)
		showPathEnds(card)
		flashState(button, "ok")
		setSetStatus(card, "Saved", "ok")
	} catch (e) {
		flashState(button, "err")
		setSetStatus(card, conflictText(e), "err")
	}
}

/** A set saved with a recording path no other set uses: show it in the list too */
function addRecording(path, exists) {
	if (current.recordings.some((r) => r.path === path)) return
	current.recordings.push({ path, exists, setCount: 0 })
}

/** Delete a set (linked sets have no Delete: they are unlinked first) */
async function deleteSet(card) {
	const entry = entriesOf(card)[0]
	const button = card.find(".set__delete")
	flashState(button, "busy", 0)
	try {
		await api("DELETE", `${tournamentUrl()}/sets/${entry.index}`, { original: entry.set })
		// Later sets move up one place in the file
		$("#set-list .set-card").each(function () {
			for (const other of entriesOf($(this))) {
				if (other.index > entry.index) other.index--
			}
		})
		card.remove()
		markFileSaved()
		renderLinkOffers()
		updateTournamentOption()
		applySearch()
		$("#output-all").prop("disabled", !$("#set-list .set-card").length || !!batch)
	} catch (e) {
		flashState(button, "err")
		setSetStatus(card, conflictText(e), "err")
	}
}

/** Cut the card's VOD (one VOD for linked sets); resolves true if it worked */
async function outputSet(card) {
	const entry = entriesOf(card)[0]
	const button = card.find(".set__output")
	if (card.hasClass("is-edited")) {
		setSetStatus(card, "Save your changes first", "warn")
		return false
	}
	flashState(button, "busy", 0)
	button.prop("disabled", true)
	setSetStatus(card, isLinkedCard(card) ? "Cutting one VOD of both sets…" : "Cutting VOD…", "busy")
	try {
		const { output } = await api("POST", `${tournamentUrl()}/sets/${entry.index}/output`, { original: entry.set })
		flashState(button, "ok")
		setSetStatus(card, `Saved ${splitPath(output).name}`, "ok")
		return true
	} catch (e) {
		flashState(button, "err")
		setSetStatus(card, conflictText(e), "err")
		return false
	} finally {
		button.prop("disabled", !card.data("vodExists") || !!batch)
	}
}

/** Cut every shown card's VOD, one at a time */
async function outputAll() {
	if (batch || !current) return
	const cards = $("#set-list .set-card").toArray().map((c) => $(c))
	const ready = cards.filter((c) => c.data("vodExists") && !c.hasClass("is-edited"))
	const skipped = cards.length - ready.length
	batch = { stop: false }
	$("#output-all").prop("disabled", true)
	$("#output-stop").prop("hidden", false).prop("disabled", false)
	$("#set-list .set__output").prop("disabled", true)
	updateLinkControls()
	cards.forEach((c) => setSetStatus(c, ready.includes(c) ? "Waiting…" : c.hasClass("is-edited") ? "Skipped: unsaved changes" : "Skipped: recording missing",
		ready.includes(c) ? "" : "warn"))

	let done = 0, failed = 0
	for (const [i, card] of ready.entries()) {
		if (batch.stop) break
		setStatus("#tournament-status", `Cutting VOD ${i + 1} of ${ready.length}…`, "busy")
		card[0].scrollIntoView({ block: "nearest", behavior: "smooth" })
		if (await outputSet(card)) done++
		else failed++
	}
	const stopped = batch.stop
	ready.filter((c) => c.find(".set__status").text() === "Waiting…").forEach((c) => setSetStatus(c, ""))
	batch = null
	$("#output-stop").prop("hidden", true)
	$("#output-all").prop("disabled", !cards.length)
	$("#set-list .set-card").each(function () { setSetVodFound($(this), $(this).data("vodExists")) })
	updateLinkControls()

	const parts = [`${done} VOD${done === 1 ? "" : "s"} saved to ${current.outputDir}`]
	if (failed) parts.push(`${failed} failed`)
	if (skipped) parts.push(`${skipped} skipped`)
	if (stopped) parts.push("stopped early")
	setStatus("#tournament-status", parts.join(", ") + ".", failed ? "err" : skipped || stopped ? "warn" : "ok")
}

function conflictText(e) {
	return e.status === 409 ? "Changed elsewhere: reload the page" : e.message
}

/* ---------- Search ---------- */

function applySearch() {
	const words = $("#set-search").val().trim().toLowerCase().split(/\s+/).filter(Boolean)
	const cards = $("#set-list .set-card")
	// A card of linked sets is shown if either set matches
	cards.each(function () {
		const card = $(this)
		const text = card.find(".set__round, .set__teams").toArray().map((el) => el.textContent).join(" ").toLowerCase()
		card.prop("hidden", !words.every((w) => text.includes(w)))
	})
	updateLinkControls()
	const total = setsIn(cards)
	const shown = setsIn(cards.not("[hidden]"))
	$("#set-count").text(words.length ? `${shown} of ${total}` : `${total} set${total === 1 ? "" : "s"}`)
	$("#sets-empty").prop("hidden", shown > 0)
		.text(cards.length ? "No sets match your search." : current ? "No sets saved for this tournament." : "")
}

/** How many sets some cards hold (a card of linked sets holds two) */
function setsIn(cards) {
	return cards.toArray().reduce((n, card) => n + entriesOf($(card)).length, 0)
}

/* ---------- Helpers ---------- */

/** HH:MM:SS from ms, whole seconds rounded with `round` (Math.floor for a start, Math.ceil for an end) */
function formatTime(ms, round) {
	const total = round((Number(ms) || 0) / 1000)
	const pad = (n) => String(n).padStart(2, "0")
	return `${pad(Math.floor(total / 3600))}:${pad(Math.floor(total / 60) % 60)}:${pad(total % 60)}`
}

/**
 * Typed text as HH:MM:SS, or null if it can't be one. Digits alone fill from
 * the right (915 → 00:09:15); with colons each part is padded (1:2:3 →
 * 01:02:03). Minutes or seconds over 59 are kept, for parseTime to refuse.
 */
function normaliseTime(text) {
	text = String(text).trim()
	const pad = (n) => n.padStart(2, "0")
	if (/^\d{1,6}$/.test(text)) {
		const d = text.padStart(6, "0")
		return `${d.slice(0, 2)}:${d.slice(2, 4)}:${d.slice(4)}`
	}
	if (/^\d{1,2}(:\d{1,2}){1,2}$/.test(text)) {
		const parts = text.split(":")
		while (parts.length < 3) parts.unshift("0")
		return parts.map(pad).join(":")
	}
	return null
}

/** ms from typed text (see normaliseTime), or null */
function parseTime(text) {
	const match = normaliseTime(text)?.match(/^(\d\d):([0-5]\d):([0-5]\d)$/)
	if (!match) return null
	const [, h, m, s] = match
	return ((Number(h) * 60 + Number(m)) * 60 + Number(s)) * 1000
}

/** Fill out a timecode field to HH:MM:SS, leaving text that can't be one */
function fillTime(input) {
	const time = normaliseTime(input.val())
	if (time) input.val(time)
}

/** File name and folder of a Windows or POSIX path */
function splitPath(path) {
	const i = Math.max(path.lastIndexOf("\\"), path.lastIndexOf("/"))
	return { name: path.slice(i + 1), folder: i >= 0 ? path.slice(0, i) : "" }
}

/** Scroll path fields to their end, so the file name shows rather than the drive */
function showPathEnds(container) {
	container.find(".set__vod-path, .recording__path").each(function () {
		this.scrollLeft = this.scrollWidth
	})
}

function setStatus(el, text, state = "") {
	$(el).text(text).attr("data-state", state || null)
}

function setSetStatus(card, text, state = "") {
	setStatus(card.find(".set__status"), text, state)
}

/**
 * Make a button need three clicks: "Are you sure?", then "Are you really
 * sure?", then it runs `action`. Goes back to normal after 4s or when the
 * button loses focus.
 */
function confirmTwice(button, action) {
	const label = button.find(".btn__label")
	const original = label.text()
	const steps = ["Are you sure?", "Are you really sure?"]
	let step = 0
	let timer
	const reset = () => {
		clearTimeout(timer)
		step = 0
		label.text(original)
		if (["warn", "err"].includes(button.attr("data-state"))) flashState(button, "")
	}
	button.on("click", () => {
		clearTimeout(timer)
		if (step < steps.length) {
			label.text(steps[step])
			flashState(button, step === 0 ? "warn" : "err", 0)
			step++
			timer = setTimeout(reset, 4000)
			return
		}
		reset()
		action()
	})
	button.on("blur", reset)
}
