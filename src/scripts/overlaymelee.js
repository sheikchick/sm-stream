const GAME = "melee"

function update() {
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
	}, 5000);
	fetch("/update-melee", {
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
			casters: [
				{
					name: $("#caster1-name").val(),
					pronouns: $("#caster1-pronouns").val()
				},
				{
					name: $("#caster2-name").val(),
					pronouns: $("#caster2-pronouns").val()
				}
			],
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
			base: slippiBase()
		}),
		signal: updateController.signal
	}).then((response) => {
		if (!response.ok) {
			throw new Error(`Update failed: HTTP ${response.status}`)
		}
		clearTimeout(updateTimeout)
		showUpdateResult("ok", "Updated")
	}).catch((e) => {
		if (updateController.signal.aborted) {
			return // the timeout already showed the error
		}
		clearTimeout(updateTimeout)
		console.error(e)
		showUpdateError()
	})
}


/**
 * The values Slippi sets (scores, characters, singles/doubles) as this page last read them, which its
 * fields were filled from. The server keeps its own value for any field still equal to its base, so an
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
		isDoubles: serverIsDoubles ?? null
	}
}

// The start.gg set in melee.json when the page last read it, to spot the server changing it
let serverSetId
// isDoubles in melee.json when the page last read it, to spot the server changing it
let serverIsDoubles
// team1/team2 losers in melee.json when the page last read them, to spot the server changing them
let serverLosers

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

			//casters
			$("#caster1-name").attr("value", info.casters[0].name)
			$("#caster1-pronouns").attr("value", info.casters[0].pronouns)
			$("#caster2-name").attr("value", info.casters[1].name)
			$("#caster2-pronouns").attr("value", info.casters[1].pronouns)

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
				if (info.startgg.setId) {
					getSetProgress(info.startgg.setId)
				}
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
		"casters": [
			{
				"name": info?.casters?.[0]?.name || "",
				"pronouns": info?.casters?.[0]?.pronouns || "",
			},
			{
				"name": info?.casters?.[1]?.name || "",
				"pronouns": info?.casters?.[1]?.pronouns || "",
			}
		],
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