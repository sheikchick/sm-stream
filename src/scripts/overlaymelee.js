const GAME = "melee"

/**
 * Send the page to melee.json (the Update button).
 * @param {object} [options]
 * @param {{setId: string, carry: boolean, swap: boolean}} [options.replace]  the set this replaces, in
 *   progress on start.gg (confirmSetReplace): the server resets it there before replying
 * @returns {Promise<object|null>} with replace, the server's reply ({ replaced, resetError }); rejects if
 *   the Update failed. Without, null.
 */
function update({ replace } = {}) {
	const updateController = new AbortController()
	// Show "Updated" / "Error" for 2s, then the pending-changes label again
	const showUpdateResult = (state, text) => {
		flashState(".update", state, 2000)
		$(".update .update__label").text(text)
		setTimeout(renderUpdateButton, 2050)
	}
	const showUpdateError = () => showUpdateResult("err", "Error")
	const updateTimeout = setTimeout(() => {
		updateController.abort()
		showUpdateError()
	}, replace ? REPLACE_TIMEOUT_MS : 5000);
	return fetch("/update-melee", {
		method: 'POST',
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			team1: {
				players: [
					{
						slug: $("#p1-slug").val(),
						name: $("#p1-name").val(),
						character: $("#p1-character-change").attr("character"),
						colour: $("#p1-character-change").attr("colour"),
						prefix: $("#p1-prefix").val(),
						pronouns: $("#p1-pronouns").val(),
						country: $("#p1-flag").find(":selected").val(),
						port: info.team1.players[0].port || 1
					},
					{
						slug: $("#p1d-slug").val(),
						name: $("#p1d-name").val(),
						character: $("#p1d-character-change").attr("character"),
						colour: $("#p1d-character-change").attr("colour"),
						prefix: $("#p1d-prefix").val(),
						pronouns: $("#p1d-pronouns").val(),
						country: $("#p1d-flag").find(":selected").val(),
						port: info.team1.players[1].port || 2
					}
				],
				score: parseInt($("#p1-score-change").val()),
				losers: $("#p1-losers").prop("checked")
			},
			team2: {
				players: [
					{
						slug: $("#p2-slug").val(),
						name: $("#p2-name").val(),
						character: $("#p2-character-change").attr("character"),
						colour: $("#p2-character-change").attr("colour"),
						prefix: $("#p2-prefix").val(),
						pronouns: $("#p2-pronouns").val(),
						country: $("#p2-flag").find(":selected").val(),
						port: info.team2.players[0].port || 3
					},
					{
						slug: $("#p2d-slug").val(),
						name: $("#p2d-name").val(),
						character: $("#p2d-character-change").attr("character"),
						colour: $("#p2d-character-change").attr("colour"),
						prefix: $("#p2d-prefix").val(),
						pronouns: $("#p2d-pronouns").val(),
						country: $("#p2d-flag").find(":selected").val(),
						port: info.team2.players[1].port || 4
					},
				],
				score: parseInt($("#p2-score-change").val()),
				losers: $("#p2-losers").prop("checked")
			},
			...castersForUpdate(),
			startgg: {
				entrant1: {
					id: $("#startgg-p1-entrant").text(),
					name: $("#startgg-p1-name").text(),
					score: ""
				},
				entrant2: {
					id: $("#startgg-p2-entrant").text(),
					name: $("#startgg-p2-name").text(),
					score: ""
				},
				round: $("#startgg-set-round").text(),
				setId: $("#startgg-set-id").text(),
				startggSwapped: startggSwapped
			},
			seatOrdering: [
				$("#p1-left-seat").attr("index"),
				$("#p1-right-seat").attr("index"),
				$("#p2-left-seat").attr("index"),
				$("#p2-right-seat").attr("index"),
			],
			round: $("#round-change").val(),
			tournament: $("#tournament-change").val(),
			isDoubles,
			bestOf: bestOfValue,
			base: slippiBase(),
			replace
		}),
		signal: updateController.signal
	}).then((response) => {
		if (!response.ok) {
			throw new Error(`Update failed: HTTP ${response.status}`)
		}
		clearTimeout(updateTimeout)
		showUpdateResult("ok", "Updated")
		loadCasters().catch(() => { })
		return replace ? response.json() : null
	}).catch((e) => {
		// The timeout already showed the error
		if (!updateController.signal.aborted) {
			clearTimeout(updateTimeout)
			console.error(e)
			showUpdateError()
		}
		if (replace) {
			throw updateController.signal.aborted ? Object.assign(new Error("The app didn't answer in time"), { timedOut: true }) : e
		}
		return null
	})
}

// An Update that replaces a set waits for start.gg to reset it, behind any other start.gg requests
const REPLACE_TIMEOUT_MS = 90000


/**
 * The values Slippi sets (scores, characters, singles/doubles), and those the player tablets set (names,
 * seats, ports, the set), as this page last read them, which its fields were filled from. The server keeps its own value for any field still equal to its base, so an
 * Update sent just after a game can't undo what Slippi wrote in the meantime (see /update-melee).
 */
function slippiBase() {
	const character = (id) => {
		const $actual = $(`#${id}-character-actual`)
		return $actual.attr("character") === undefined ? null
			: { character: $actual.attr("character"), colour: $actual.attr("colour") }
	}
	const score = (n) => {
		const value = parseInt($(`#p${n}-score-actual`).attr("data-score"))
		return Number.isFinite(value) ? value : null
	}
	return {
		team1: { score: score(1), players: [character("p1"), character("p1d")] },
		team2: { score: score(2), players: [character("p2"), character("p2d")] },
		isDoubles: serverIsDoubles ?? null,
		// Names, seats, ports and the set, which the player tablets change (followServerFields)
		fields: serverFields ?? null
	}
}

// The start.gg set in melee.json when the page last read it, to spot the server changing it
let serverSetId
// isDoubles in melee.json when the page last read it, to spot the server changing it
let serverIsDoubles
// team1/team2 losers in melee.json when the page last read them, to spot the server changing them
let serverLosers
// The fields the player tablets change, as melee.json had them when the page last read it (followServerFields)
let serverFields

/* FOLLOWING THE PLAYER TABLETS */

// The player fields of each slot that the tablets change, by field id prefix
const TABLET_SLOTS = [["p1", "team1", 0], ["p1d", "team1", 1], ["p2", "team2", 0], ["p2d", "team2", 1]]
const TABLET_PLAYER_FIELDS = ["slug", "name", "prefix", "pronouns", "country"]
const SEAT_IDS = ["#p1-left-seat", "#p1-right-seat", "#p2-left-seat", "#p2-right-seat"]

/** The fields the player tablets change (src/players.js), from /melee.json as served */
function tabletFields(raw) {
	const text = (value) => String(value ?? "")
	const players = {}
	for (const [id, team, i] of TABLET_SLOTS) {
		const player = raw?.[team]?.players?.[i] ?? {}
		players[id] = Object.fromEntries(TABLET_PLAYER_FIELDS.map((field) => [field, text(player[field])]))
	}
	const startgg = raw?.startgg ?? {}
	return {
		players,
		seatOrdering: [0, 1, 2, 3].map((i) => text(raw?.seatOrdering?.[i])),
		startggSwapped: startgg.startggSwapped === true,
		startgg: {
			entrant1: { id: text(startgg.entrant1?.id), name: text(startgg.entrant1?.name) },
			entrant2: { id: text(startgg.entrant2?.id), name: text(startgg.entrant2?.name) },
			round: text(startgg.round),
			setId: text(startgg.setId)
		},
		round: text(raw?.round),
		tournament: text(raw?.tournament),
		bestOf: text(raw?.bestOf)
	}
}

/** The same fields as the page shows them now */
function pageTabletFields() {
	const players = {}
	for (const [id] of TABLET_SLOTS) {
		players[id] = {
			slug: String($(`#${id}-slug`).val() ?? ""),
			name: String($(`#${id}-name`).val() ?? ""),
			prefix: String($(`#${id}-prefix`).val() ?? ""),
			pronouns: String($(`#${id}-pronouns`).val() ?? ""),
			country: String($(`#${id}-flag`).val() ?? "")
		}
	}
	return {
		players,
		seatOrdering: SEAT_IDS.map((seat) => String($(seat).attr("index") ?? "")),
		startggSwapped: startggSwapped === true,
		startgg: {
			entrant1: { id: $("#startgg-p1-entrant").text(), name: $("#startgg-p1-name").text() },
			entrant2: { id: $("#startgg-p2-entrant").text(), name: $("#startgg-p2-name").text() },
			round: $("#startgg-set-round").text(),
			setId: $("#startgg-set-id").text()
		},
		round: String($("#round-change").val() ?? ""),
		tournament: String($("#tournament-change").val() ?? ""),
		bestOf: String(bestOfValue)
	}
}

/**
 * A player tablet (or the server) changed names, seats, ports or the set in melee.json: show each
 * changed field that wasn't edited here, as Slippi's changes are shown, so an Update doesn't send
 * the old value back. An edited field keeps the edit (and the Update's `base` tells the server so).
 */
function followServerFields(raw) {
	const now = tabletFields(raw)
	const was = serverFields
	serverFields = now
	if (!was) {
		return
	}
	const page = pageTabletFields()
	const follows = (server, before, shown) => server !== before && shown === before
	for (const [id] of TABLET_SLOTS) {
		for (const field of TABLET_PLAYER_FIELDS) {
			const server = now.players[id][field]
			if (!follows(server, was.players[id][field], page.players[id][field])) {
				continue
			}
			if (field === "country") {
				$(`#${id}-flag`).val(server).change()
			} else {
				$(`#${id}-${field}`).val(server)
			}
		}
	}
	SEAT_IDS.forEach((seat, i) => {
		if (follows(now.seatOrdering[i], was.seatOrdering[i], page.seatOrdering[i])) {
			$(seat).attr("index", now.seatOrdering[i])
		}
	})
	if (follows(now.startggSwapped, was.startggSwapped, page.startggSwapped)) {
		startggSwapped = now.startggSwapped
	}
	if (follows(JSON.stringify(now.startgg), JSON.stringify(was.startgg), JSON.stringify(page.startgg))) {
		showStartggSet(raw.startgg)
	}
	if (follows(now.round, was.round, page.round)) {
		$("#round-change").val(now.round)
		syncLosersEnabled()
	}
	if (follows(now.tournament, was.tournament, page.tournament)) {
		$("#tournament-change").val(now.tournament)
	}
	if (follows(now.bestOf, was.bestOf, page.bestOf)) {
		changeBestOf(now.bestOf)
	}
}

// The Phase list picks the bracket the player tablets list sets from (src/player-sets.js)
$(document).on("change", "#phases", function () {
	const phaseGroupId = $(this).val()
	if (!/^\d+$/.test(String(phaseGroupId ?? "")) || phaseGroupId === "0") {
		return
	}
	fetch("/players/bracket", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ phaseGroupId })
	}).catch((e) => console.error("Couldn't save the bracket for the player tablets:", e))
})

/** A live-strip name, with " (L)" for a team marked as from losers */
const liveName = (team, i) => team.players[i].name + (team.losers ? " (L)" : "")

/** Show a start.gg set (melee.json's startgg) as the current set */
function showStartggSet(startgg) {
	startggSwapped = startgg.startggSwapped
	if (!startgg.setId) {
		clearStartGGSet()
		return
	}
	$(".no-set").hide()
	$("#startgg-p1-entrant").text(startgg.entrant1.id || "")
	$("#startgg-p1-name").text(startgg.entrant1.name || "")
	$("#startgg-p2-entrant").text(startgg.entrant2.id || "")
	$("#startgg-p2-name").text(startgg.entrant2.name || "")
	$("#startgg-set-round").text(startgg.round || "")
	$("#startgg-set-id").text(startgg.setId || "")
	$("#current-set-wrapper-info>.wrapper").show()
}

/* REPLACING A SET IN PROGRESS */

/** A team's names as shown, "A / B" in doubles */
const teamNames = (players) => players.map((p) => p.name).filter(Boolean).join(" / ") || "?"

/** Who a team is: its players' slugs (names for players with none), in any order */
const teamKey = (players) => players.map((p) => String(p?.slug || p?.name || "").trim().toLowerCase()).sort().join("|")

/** A set as a choice of the replace dialog shows it: its round, then its teams with the score between them */
function setOutcome(round, [name1, name2], [score1, score2]) {
	const $line = $('<span class="set-outcome__line"></span>').append(
		$("<span></span>").text(name1),
		$('<span class="set-outcome__score"></span>').text(`${score1}-${score2}`),
		$("<span></span>").text(name2))
	return $('<span class="set-outcome__round"></span>').text(round || " ").add($line)
}

/**
 * Load a start.gg set (fill the page with it through `apply`). If it replaces the set in melee.json
 * while that set is in progress on start.gg, first ask whether to keep that set, or replace it and
 * carry its score over or reset it. Replacing sends the Update straight away, and the server resets
 * the old set on start.gg as Clear set does, taking it off the stream if the app put it there.
 * @param {{setId: string, round: string, teams: {slug: string, name: string}[][]}} incoming  the set
 *   as it will be loaded, team 1 first
 * @param {() => void} apply
 * @param {jQuery} [$button]  shown as busy while the old set's state is read
 * @returns {Promise<boolean>} whether the set was loaded
 */
async function confirmSetReplace(incoming, apply, $button) {
	const oldSetId = String(info?.startgg?.setId ?? "")
	if (!oldSetId || oldSetId === String(incoming.setId)) {
		apply()
		return true
	}
	let status = null
	if ($button) {
		flashState($button, "busy", 0)
	}
	try {
		status = await requestSetStatus(oldSetId)
	} catch (error) {
		console.error("Couldn't read the current set's state from start.gg:", error)
		// The card's last known state, if it shows that set
		status = String(shownSetStatus?.setId) === oldSetId ? shownSetStatus : null
	}
	if ($button) {
		flashState($button, "")
	}
	if (status?.state !== SET_STATE_IN_PROGRESS || String(info?.startgg?.setId ?? "") !== oldSetId) {
		apply()
		return true
	}

	const oldTeams = [info.team1, info.team2].map((team) => team.players.slice(0, info.isDoubles ? 2 : 1))
	const oldScores = [info.team1.score, info.team2.score]
	const oldNames = oldTeams.map(teamNames)
	const newNames = incoming.teams.map(teamNames)
	// The new set has the same teams the other way round: the score carries over with its players
	const [new1, new2] = incoming.teams.map(teamKey)
	const swap = new1 === teamKey(oldTeams[1]) && new2 === teamKey(oldTeams[0]) && new1 !== new2
	const carried = swap ? [oldScores[1], oldScores[0]] : oldScores
	const oldSet = `${oldNames[0]} vs ${oldNames[1]}`
	const newSet = `${newNames[0]} vs ${newNames[1]}`
	const resetNote = `${oldSet} will be reset on start.gg`
		// A non-breaking hyphen keeps the score on one line
		+ (oldScores[0] + oldScores[1] ? ` (${oldScores[0]}‑${oldScores[1]} removed)` : "")
		+ (status.onAppStream ? " and taken off the stream" : "")

	const choice = await openChoiceDialog({
		title: "Replace the current start.gg set?",
		text: `with ${incoming.round ? `${incoming.round}: ` : ""}${newSet}`,
		choices: [
			{ value: "keep", label: "Keep current set", cancel: true, body: setOutcome(info.round, oldNames, oldScores) },
			{ value: "carry", label: "Replace and carry score", body: setOutcome(incoming.round, newNames, carried), note: resetNote },
			{ value: "reset", label: "Replace and reset score", body: setOutcome(incoming.round, newNames, [0, 0]), note: resetNote }
		],
		onChoose: async (value) => {
			const carry = value === "carry"
			apply()
			const [score1, score2] = carry ? carried : [0, 0]
			$("#p1-score-change").val(score1)
			$("#p2-score-change").val(score2)
			let result
			try {
				result = await update({ replace: { setId: oldSetId, carry, swap } })
			} catch (error) {
				throw new Error(error?.timedOut
					? "The app didn't answer in time. Check its log to see whether the set was replaced."
					: `Couldn't send the Update, so nothing was replaced. ${newSet} is filled in but not sent.`)
			}
			if (!result?.replaced) {
				return `${newSet} is loaded. The app had already moved off ${oldSet}, so it wasn't reset on start.gg.`
			}
			if (result.resetError) {
				return `${newSet} is loaded, but ${oldSet} couldn't be reset on start.gg (${result.resetError}). Reset it there.`
			}
		}
	})
	return choice !== "keep"
}

function loadInitialChanges() {
	$("#tournament-slug").val(localStorage.getItem("startggSlug") || "")
	$.ajax({
		type: 'GET',
		url: "/melee.json",
		data: {},
		success: function (response) {
			info = fixInfo(response);
			//startgg
			if(info.startgg.setId) {
				showStartggSet(info.startgg)
				loadInitialStartGG(info)
			}
			
			//flags
			$("#p1-flag").val(info.team1.players[0].country)
			$("#p1d-flag").val(info.team1.players[1].country)
			$("#p2-flag").val(info.team2.players[0].country)
			$("#p2d-flag").val(info.team2.players[1].country)
		},
		error: function (response) {
			console.log(response)
		},
		timeout: 5000
	})
}

function loadChanges() {
	$.ajax({
		type: 'GET',
		url: "/melee.json",
		data: {},
		success: function (response) {
			infoRaw = response;
			info = fixInfo(response);
			//load team1 data
			$("#p1-name-actual").text(liveName(info.team1, 0))
			loadCharActual("p1", info.team1.players[0].character, info.team1.players[0].colour)
			if (info.team1.players.length >= 2) {
				$("#p1d-name-actual").text(liveName(info.team1, 1))
				loadCharActual("p1d", info.team1.players[1].character, info.team1.players[1].colour)
			}

			if ($("#p1-score-actual").attr("data-score") != info.team1.score) {
				setLiveScore(1, info.team1.score)
				document.getElementById("p1-score-change").value = info.team1.score
			}

			//load team2 data
			$("#p2-name-actual").text(liveName(info.team2, 0))
			loadCharActual("p2", info.team2.players[0].character, response.team2.players[0].colour)
			if (info.team2.players.length >= 2) {
				$("#p2d-name-actual").text(liveName(info.team2, 1))
				loadCharActual("p2d", info.team2.players[1].character, response.team2.players[1].colour)
			}

			if ($("#p2-score-actual").attr("data-score") != info.team2.score) {
				setLiveScore(2, info.team2.score)
				document.getElementById("p2-score-change").value = info.team2.score
			}


			// Singles/doubles changed on the server (Slippi sets it at each game start): follow it, so
			// it isn't shown as an unsent change or sent back by the next Update
			if (info.isDoubles !== serverIsDoubles && isDoubles !== info.isDoubles) {
				toggleDoubles()
			}
			serverIsDoubles = info.isDoubles

			//load
			$("#round-actual").text(info.round)
			$("#best-of-actual").text("Bo" + info.bestOf)

			// The server moved to another start.gg set (after a Grand Final, its reset): show it,
			// so an Update doesn't send the old one back
			if (serverSetId !== undefined && info.startgg.setId !== serverSetId) {
				showStartggSet(info.startgg)
				$("#round-change").val(info.round)
				syncLosersEnabled()
				$("#p1-losers").prop("checked", info.team1.losers)
				$("#p2-losers").prop("checked", info.team2.losers)
			}
			serverSetId = info.startgg.setId

			// The server marked a team as from losers (Slippi spotting a Grand Final reset): follow it
			// unless that box was edited, so the next Update doesn't send the old value back
			;[1, 2].forEach((n) => {
				const now = info[`team${n}`].losers
				const $box = $(`#p${n}-losers`)
				if (serverLosers && now !== serverLosers[n] && $box.prop("checked") === serverLosers[n]) {
					$box.prop("checked", now)
				}
			})
			serverLosers = { 1: info.team1.losers, 2: info.team2.losers }

			// Names, seats, ports and the set as the player tablets changed them
			followServerFields(response)

			updateLiveSummary()
			markPendingChanges()
		},
		error: function (response) {
			console.log(response)
		},
		timeout: 5000
	})
	if (obs !== null) {
		getRecordStatus();
	}
	updateOutputBadge();
	setTimeout(loadChanges, 1000)
}

/**
 * Set a score in the on-stream strip
 * @param {1|2} team
 * @param {number} score
 */
function setLiveScore(team, score) {
	$(`#p${team}-score-actual`).attr("data-score", score).text(score)
}

/**
 * Tick the Losers boxes for a start.gg set's round, once its players are in the fields: in a Grand
 * Final the losers-side entrant is start.gg's second slot (on the left when startggSwapped), and in
 * the reset both teams are from losers.
 */
function fixLosers(round) {
	const reset = isGrandFinalReset(round)
	const grandFinal = isGrandFinalRound(round) && !reset
	$("#p1-losers").prop("checked", reset || (grandFinal && startggSwapped))
	$("#p2-losers").prop("checked", reset || (grandFinal && !startggSwapped))
	syncLosersEnabled()
}

function fixInfo(info) {
	let newInfo = {
		"team1": {
			"players": [
				{
					"slug": info?.team1?.players?.[0]?.slug || "",
					"name": info?.team1?.players?.[0]?.name || "Player 1",
					"character": info?.team1?.players?.[0]?.character || "fox",
					"colour": info?.team1?.players?.[0]?.colour || "red",
					"prefix": info?.team1?.players?.[0]?.prefix || "",
					"pronouns": info?.team1?.players?.[0]?.pronouns || "",
					"country": info?.team1?.players?.[0]?.country || "EU",
					"port": info?.team1?.players?.[0]?.port || 1
				},
				{
					"slug": info?.team1?.players?.[1]?.slug || "",
					"name": info?.team1?.players?.[1]?.name || "Player 4",
					"character": info?.team1?.players?.[1]?.character || "falco",
					"colour": info?.team1?.players?.[1]?.colour || "red",
					"prefix": info?.team1?.players?.[1]?.prefix || "",
					"pronouns": info?.team1?.players?.[1]?.pronouns || "",
					"country": info?.team1?.players?.[1]?.country || "EU",
					"port": info?.team1?.players?.[1]?.port || 2
				}
			],
			"score": info?.team1?.score || 0,
			"losers": info?.team1?.losers === true,
		},
		"team2": {
			"players": [
				{
					"slug": info?.team2?.players?.[0]?.slug || "",
					"name": info?.team2?.players?.[0]?.name || "Player 2",
					"character": info?.team2?.players?.[0]?.character || "sheik",
					"colour": info?.team2?.players?.[0]?.colour || "blue",
					"prefix": info?.team2?.players?.[0]?.prefix || "",
					"pronouns": info?.team2?.players?.[0]?.pronouns || "",
					"country": info?.team2?.players?.[0]?.country || "EU",
					"port": info?.team2?.players?.[0]?.port || 1
				},
				{
					"slug": info?.team2?.players?.[1]?.slug || "",
					"name": info?.team2?.players?.[1]?.name || "Player 3",
					"character": info?.team2?.players?.[1]?.character || "peach",
					"colour": info?.team2?.players?.[1]?.colour || "blue",
					"prefix": info?.team2?.players?.[1]?.prefix || "",
					"pronouns": info?.team2?.players?.[1]?.pronouns || "",
					"country": info?.team2?.players?.[1]?.country || "EU",
					"port": info?.team2?.players?.[1]?.port || 2
				}
			],
			"score": info?.team2?.score || 0,
			"losers": info?.team2?.losers === true,
		},
		"startgg": {
			"entrant1": {
				"id": info?.startgg?.entrant1?.id || "",
				"name": info?.startgg?.entrant1?.name || "",
				"score": info?.startgg?.entrant1?.score || ""
			},
			"entrant2": {
				"id": info?.startgg?.entrant2?.id || "",
				"name": info?.startgg?.entrant2?.name || "",
				"score": info?.startgg?.entrant2?.score || ""
			},
			"round": info?.startgg?.round || "",
			"setId": info?.startgg?.setId || "",
			"startggSwapped": info?.startgg?.startggSwapped || false,
		},
		"seatOrdering": info?.seatOrdering || ["1", "2", "3", "4"],
		"round": info?.round || "",
		"tournament": info?.tournament || "",
		"isDoubles": info?.isDoubles || false,
		"bestOf": info?.bestOf || 5
	}
	return newInfo;
}

function changeTeamColour(index, colour) {
	loadCharChange(`p${index}`, $(`#p${index}-character-change`).attr("character"), colour)
	loadCharChange(`p${index}d`, $(`#p${index}d-character-change`).attr("character"), colour)
}

function getDefaultColour(character) {
	switch (character) {
		case "marth":
		case "iceclimbers":
			return "blue";
		case "yoshi":
		case "luigi":
		case "link":
		case "younglink":
		case "bowser":
			return "green"
		case "peach":
		case "samus":
		case "mario":
		case "ness":
			return "red";
		default:
			return "default";
	}
}