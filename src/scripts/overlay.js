var info;
var obs;
var ip;

var tournamentName = ""
var sets = [];
var setPage = 0;

var isDoubles = false;

var startggSwapped = false;

// Raw /melee.json as last polled; compared with the editor by markPendingChanges()
var infoRaw;
var pendingCount = 0;

function isMelee() {
	return GAME === "melee"
}

$(document).ready(function () {
	populateFlags();
	obsConnect();
	loadInitialChanges();
	loadChanges();
	updateSeatsLoop();
	changeBestOf(bestOfValue);
	toggleDoubles();
	hoverListeners();
	autocompleteListneners();
	getDBAutocomplete();
	toggleLiveStrip(localStorage.getItem("liveStripCollapsed") === "1");
	// Any edit, click or programmatic change re-checks what's unsent
	$(document).on("input change click", () => setTimeout(markPendingChanges, 0));
});

/**
 * Highlight the fields a swap button will change while it's hovered.
 * The classes are styled in melee.css.
 */
function hoverListeners() {
	const highlight = (cls, $targets) => [
		() => $targets.addClass(cls),
		() => $targets.removeClass(cls)
	]
	const $cards = $(".team-card")
	$("#swap-info").hover(...highlight("hl-info", $cards))
	if (!hideSwapAll) {
		$("#swap-chars").hover(...highlight("hl-chars", $cards))
		$("#swap-all").hover(...highlight("hl-info hl-chars", $cards))
	} else {
		$("#swap-all, #swap-chars").prop("hidden", true).prop("disabled", true)
	}
	$("#team1-swap").hover(...highlight("hl-info", $("#p1-info-change")))
	$("#team2-swap").hover(...highlight("hl-info", $("#p2-info-change")))
}

function obsConnect() {
	obs = new OBSWebSocket();

	ip = window.location.href.split(":")[1].substring(2);
	obsUrl = "ws://" + ip + ":" + obsPort;

	obs.connect(obsUrl, obsPassword)
		.then(() => {
			$("#obs-wrapper").prop("hidden", false);
			obs.call('GetSceneList')
				.then(function (value) {
					$("#scene-box").css('display', 'flex')
					value["scenes"].forEach(function (scene) {
						$("#scenes").append(new Option(scene["sceneName"], scene["sceneName"]));
					})
					$("#scenes").val(value["current-scene"])
				})
		})
		.catch(err => {
		});
}

function hideColour(player, slot) {
	$(`p${player}-colour${slot}`).attr("src", "");
	$(`p${player}-colour${slot}`).hide();
	$(`p${player}-stock${slot}`).attr("src", "");
	$(`p${player}-stock${slot}` + slot).hide();
};

function resetBackground(player) {
	$(".css" + player).css("background-color", "transparent");
}

const portColours = [
	"red",
	"blue",
	"yellow",
	"green"
]

function resolveTeamColour(colour) {
	switch (colour) {
		case "red":
		case "blue":
		case "green":
			return colour
		default:
			return "yellow";
	}
}

function fixPlayerColours() {
	if (!info) {
		return
	}
	let p1colour, p2colour
	if (isDoubles) {
		p1colour = resolveTeamColour(info.team1.players[0].colour)
		p2colour = resolveTeamColour(info.team2.players[0].colour)
	} else {
		p1colour = portColours[Math.min(info.team1.players[0].port - 1, 3)]
		p2colour = portColours[Math.min(info.team2.players[0].port - 1, 3)]
	}
	// melee.css turns these into the --team1 / --team2 colours
	const $main = $("#main")
	if ($main.attr("data-team1") !== p1colour) {
		$main.attr("data-team1", p1colour)
	}
	if ($main.attr("data-team2") !== p2colour) {
		$main.attr("data-team2", p2colour)
	}
}

function updateSeatsLoop() {
	localStorage.setItem("startggSlug", $("#tournament-slug").val())
	$(".seat").each((key, seat) => {
		const index = parseInt($(seat).attr("index"))
		const player = getSeatPlayer(index)
		const src = `static/img/${GAME}/stock_icons/${player.character.character || "empty"}/${player.character.colour || "red"}.png`
		const $icon = $(seat).find(".stock-icon")
		$(seat).find(".name").text(player.name)
		if ($icon.attr("src") !== src) {
			$icon.attr("src", src)
		}
		// Seats 1-2 belong to the left team and 3-4 to the right
		$(seat).attr("data-team", index <= 2 ? "1" : "2")
	})
	fixPlayerColours()
	setTimeout(updateSeatsLoop, 50)
}

function getSeatPlayer(index) {
	sign = ["p1", "p1d", "p2", "p2d"]
	return ({
		name: $(`#${sign[index - 1]}-name`).val(),
		character: {
			character: $(`#${sign[index - 1]}-character-change`).attr("character"),
			colour: $(`#${sign[index - 1]}-character-change`).attr("colour")
		}
	})
}

function resetSeats() {
	$(`#p1-left-seat`).attr("index", "1")
	$(`#p1-right-seat`).attr("index", "2")
	$(`#p2-left-seat`).attr("index", "3")
	$(`#p2-right-seat`).attr("index", "4")
}

function swapSeatTeam(i) {
	index1 = $(`#p${i}-left-seat`).attr("index")
	index2 = $(`#p${i}-right-seat`).attr("index")
	$(`#p${i}-left-seat`).attr("index", index2)
	$(`#p${i}-right-seat`).attr("index", index1)
}

function swapSeatSides() {
	index1 = $(`#p1-left-seat`).attr("index")
	index2 = $(`#p1-right-seat`).attr("index")
	index3 = $(`#p2-left-seat`).attr("index")
	index4 = $(`#p2-right-seat`).attr("index")
	$(`#p1-left-seat`).attr("index", index3)
	$(`#p1-right-seat`).attr("index", index4)
	$(`#p2-left-seat`).attr("index", index1)
	$(`#p2-right-seat`).attr("index", index2)
}

function submitNewPlayer(index) {
	if (!isMelee()) {
		return
	}
	let request = {
		"slug": $(`#p${index}-slug`).val(),
		"name": $(`#p${index}-name`).val().replace(" (L)", ""),
		"country": $(`#p${index}-flag`).val(),
		"pronouns": $(`#p${index}-pronouns`).val(),
		"character": $(`#p${index}-character-change`).attr("character"),
		"colour": $(`#p${index}-character-change`).attr("colour")
	}
	submitPlayer(request)
}

function resetScores() {
	$(`#p1-score-change`).val(0)
	$(`#p2-score-change`).val(0)
}

function changeScore(value, player) {
	initialScore = $(`#p${player}-score-change`).val()
	if ((parseInt(initialScore) <= 0 && value <= -1) || (parseInt(initialScore) >= 99 && value >= 1)) {
		return
	}
	$(`#p${player}-score-change`).val(parseInt(initialScore) + value)
}

function swapSides(info, characters) {
	if (info) {
		console.log(startggSwapped)
		startggSwapped = !startggSwapped
		console.log(startggSwapped)
		player1slug = $("#p1-slug").val();
		player1dslug = $("#p1d-slug").val();
		player2slug = $("#p2-slug").val();
		player2dslug = $("#p2d-slug").val();

		player1name = $("#p1-name").val();
		player1dname = $("#p1d-name").val();
		player2name = $("#p2-name").val();
		player2dname = $("#p2d-name").val();

		player1prefix = $("#p1-prefix").val();
		player1dprefix = $("#p1d-prefix").val();
		player2prefix = $("#p2-prefix").val();
		player2dprefix = $("#p2d-prefix").val();

		player1pronouns = $("#p1-pronouns").val();
		player1dpronouns = $("#p1d-pronouns").val();
		player2pronouns = $("#p2-pronouns").val();
		player2dpronouns = $("#p2d-pronouns").val();

		player1flag = $("#p1-flag").val();
		player1dflag = $("#p1d-flag").val();
		player2flag = $("#p2-flag").val();
		player2dflag = $("#p2d-flag").val();

		$("#p1-slug").val(player2slug);
		$("#p1d-slug").val(player2dslug);
		$("#p2-slug").val(player1slug);
		$("#p2d-slug").val(player1dslug);

		$("#p1-name").val(player2name);
		$("#p1d-name").val(player2dname);
		$("#p2-name").val(player1name);
		$("#p2d-name").val(player1dname);

		$("#p1-prefix").val(player2prefix);
		$("#p1d-prefix").val(player2dprefix);
		$("#p2-prefix").val(player1prefix);
		$("#p2d-prefix").val(player1dprefix);

		$("#p1-pronouns").val(player2pronouns);
		$("#p1d-pronouns").val(player2dpronouns);
		$("#p2-pronouns").val(player1pronouns);
		$("#p2d-pronouns").val(player1dpronouns);

		$("#p1-flag").val(player2flag).change();
		$("#p1d-flag").val(player2dflag).change();
		$("#p2-flag").val(player1flag).change();
		$("#p2d-flag").val(player1dflag).change();
	}
	if (characters) {
		p1 = {
			character: $("#p1-character-change").attr("character"),
			colour: $("#p1-character-change").attr("colour")
		};
		p1d = {
			character: $("#p1d-character-change").attr("character"),
			colour: $("#p1d-character-change").attr("colour")
		};
		p2 = {
			character: $("#p2-character-change").attr("character"),
			colour: $("#p2-character-change").attr("colour")
		};
		p2d = {
			character: $("#p2d-character-change").attr("character"),
			colour: $("#p2d-character-change").attr("colour")
		};

		$("#p1-character-change").attr("character", p2.character);
		$("#p1-character-change").attr("colour", p2.colour);
		$("#p1-character-change").attr("src", `static/img/${GAME}/csp_icons/${p2.character}/${p2.colour}.png`);

		$("#p1d-character-change").attr("character", p2d.character);
		$("#p1d-character-change").attr("colour", p2d.colour);
		$("#p1d-character-change").attr("src", `static/img/${GAME}/csp_icons/${p2d.character}/${p2d.colour}.png`);

		$("#p2-character-change").attr("character", p1.character);
		$("#p2-character-change").attr("colour", p1.colour);
		$("#p2-character-change").attr("src", `static/img/${GAME}/csp_icons/${p1.character}/${p1.colour}.png`);

		$("#p2d-character-change").attr("character", p1d.character);
		$("#p2d-character-change").attr("colour", p1d.colour);
		$("#p2d-character-change").attr("src", `static/img/${GAME}/csp_icons/${p1d.character}/${p1d.colour}.png`);
	}
}

function swapTeam(n) {
	player1Slug = $(`#p${n}-slug`).val();
	player2Slug = $(`#p${n}d-slug`).val();

	player1Name = $(`#p${n}-name`).val();
	player2Name = $(`#p${n}d-name`).val();

	player1Prefix = $(`#p${n}-prefix`).val();
	player2Prefix = $(`#p${n}d-prefix`).val();

	player1Pronouns = $(`#p${n}-pronouns`).val();
	player2Pronouns = $(`#p${n}d-pronouns`).val();

	player1flag = $(`#p${n}-flag`).val();
	player2flag = $(`#p${n}d-flag`).val();

	$(`#p${n}-slug`).val(player2Slug);
	$(`#p${n}d-slug`).val(player1Slug);

	$(`#p${n}-name`).val(player2Name);
	$(`#p${n}d-name`).val(player1Name);

	$(`#p${n}-prefix`).val(player2Prefix);
	$(`#p${n}d-prefix`).val(player1Prefix);

	$(`#p${n}-pronouns`).val(player2Pronouns);
	$(`#p${n}d-pronouns`).val(player1Pronouns);

	$(`#p${n}-flag`).val(player2flag).change();
	$(`#p${n}d-flag`).val(player1flag).change();
}

function toggleDoubles() {
	// The button's value is "true" while in singles (kept from the original markup)
	const toSingles = $(".toggle-doubles").attr("value") != "true"
	if (toSingles) {
		$(".toggle-doubles").attr("value", "true").html("Singles <i class='fa fa-user'></i>")

		//fix seat orientation so always indices 1 and 3
		const validIndices = ["1", "3"]
		if (!validIndices.includes($("#p1-left-seat").attr("index"))) {
			swapSeatTeam(1);
		}
		if (!validIndices.includes($("#p2-left-seat").attr("index"))) {
			swapSeatTeam(2);
		}
		isDoubles = false;
	} else {
		$(".toggle-doubles").attr("value", "false").html("Doubles <i class='fa fa-user-friends'></i>")
		isDoubles = true;
	}
	// melee.css hides .doubles-only in singles
	$("#main").attr("data-mode", isDoubles ? "doubles" : "singles")
	$("#left-wrapper .doubles-only").find("input, select, button").addBack("input, select, button")
		.prop("disabled", !isDoubles)
}

/**
 * Load character into slot
 * @param {String} player 1, 1d, 2, 2d
 * @param {*} character character
 * @param {*} colour colour
 */
function loadCharActual(player, character = "empty", colour) {
	const characterActual = $(`#${player}-character-actual`);
	const characterChange = $(`#${player}-character-change`)
	if (characterActual.attr("character") !== character || characterActual.attr("colour") !== colour) {
		characterActual.attr("character", character);
		characterActual.attr("colour", colour);
		characterActual.attr("src", `static/img/${GAME}/stock_icons/${character}/${colour}.png`);

		characterChange.attr("character", character);
		characterChange.attr("colour", colour);
		characterChange.attr("src", `static/img/${GAME}/csp_icons/${character}/${colour}.png`);
	}
}

/**
 * Load character into slot for changing - use when not updating
 * @param {String} player p1, p1d, p2, p2d
 * @param {*} character character
 * @param {*} colour colour
 */
function loadCharChange(player, character, colour) {
	if (!character) {
		return
	}
	if (!colour) {
		colour = getDefaultColour(character)
	}
	const characterChange = $(`#${player}-character-change`)
	characterChange.attr("character", character);
	characterChange.attr("colour", colour);
	characterChange.attr("src", `static/img/${GAME}/csp_icons/${character}/${colour}.png`);
}

function updateScene() {
	newScene = $("#scenes :selected").text();
	obs.call(
		'SetCurrentProgramScene', { 'sceneName': newScene }
	)
		.then(function (value) {
			console.log("Changed scene to '" + newScene + "'");
		})
}

const OUTPUT_LABELS = { stream: "On stream", vod: "On VOD", overlay: "On overlay" }

/**
 * Show in the live strip whether OBS is streaming, only recording, or
 * neither (or not connected). Styled by data-output in melee.css.
 */
function updateOutputBadge() {
	const active = (request) => obs
		? obs.call(request).then(status => status.outputActive, () => false)
		: Promise.resolve(false)
	Promise.all([active("GetStreamStatus"), active("GetRecordStatus")]).then(([streaming, recording]) => {
		const output = streaming ? "stream" : recording ? "vod" : "overlay"
		const $badge = $(".live-badge")
		if ($badge.attr("data-output") === output) {
			return
		}
		$badge.attr("data-output", output)
		$badge.find(".live-badge__text").text(OUTPUT_LABELS[output])
	})
}

function getRecordStatus() {
	obs.call('GetRecordStatus')
		.catch(() => false)
		.then(({ outputActive }) => {
			$.ajax({
				type: 'GET',
				url: "/recording-status",
				data: {},
				success: function (response) {
					if (outputActive && response.recordingStatus) {
						$("#ffmpeg-record").text("Recording...");
						$("#ffmpeg-record").css("background-color", "#9146FF");
						$("#ffmpeg-record").css("border-bottom", "3px solid #44158a");
					} else {
						$("#ffmpeg-record").text("Record");
						$("#ffmpeg-record").css("background-color", "#FFFFFF");
						$("#ffmpeg-record").css("border-bottom", "3px solid #AAA");
					}
				},
				error: function (response) {
					console.log(response)
				},
				timeout: 5000
			})
			$('#ffmpeg-record').prop('disabled', !outputActive);
			$('#ffmpeg-clip').prop('disabled', !outputActive);
		});
}

function clip() {
	const $clip = $("#ffmpeg-clip")
	const finish = (state, saved = false) => {
		if (saved) {
			$(".clip").attr("src", "static/img/clip_shut.svg");
		}
		flashState($clip, state, 2000)
		setTimeout(() => $(".clip").attr("src", "static/img/clip.svg"), 2000);
	}
	obs.call(
		'GetRecordStatus'
	)
		.then(function (status) {
			if (!status.outputActive) {
				console.log("OBS not recording")
				finish("err")
				return;
			}

			const recordController = new AbortController()
			const recordTimeout = setTimeout(() => {
				recordController.abort()
				console.log("Horizontal clip: ERROR")
				console.log("Vertical clip  : ERROR")
				finish("err")
			}, 30000); // the server cuts two clips with ffmpeg before answering

			flashState($clip, "busy", 0)

			fetch("/save-clip", {
				method: 'POST',
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					timecode: status.outputDuration,
					tournament: info?.tournament || "default",
				}),
				signal: recordController.signal
			})
				.then((response) => {
					clearTimeout(recordTimeout)
					console.log(response.status)
					if (response.status === 200) {
						console.log("Horizontal clip: SAVED")
						console.log("Vertical clip  : SAVED")
						finish("ok", true)
					} else if (response.status === 207) {
						console.log("Horizontal clip: SAVED")
						console.log("Vertical clip  : ERROR")
						finish("warn", true)
					} else {
						console.log("Horizontal clip: ERROR")
						console.log("Vertical clip  : ERROR")
						finish("err")
					}
				})
				.catch((e) => {
					if (recordController.signal.aborted) {
						return // the timeout already showed the error
					}
					clearTimeout(recordTimeout)
					console.error(e)
					finish("err")
				})
		})

}

function changeBestOf(value) {
	if (!value) {
		value = $("#best-of-change").find(":selected").val()
	}
	switch (value) {
		case "3":
		case "7":
		case "9":
			bestOfValue = parseInt(value);
			$("#best-of-change").val(value)
			break;
		default:
			bestOfValue = 5;
			$("#best-of-change").val("5")
			break;
	}
}

function showGetSets() {
	$("#get-sets").show()
}

/**
 * up : direction of page (true/false)
 */
function showSets(up, showButtons) {
	$("#page-left").attr("onclick", `showSets(false, ${showButtons})`)
	$("#page-right").attr("onclick", `showSets(true, ${showButtons})`)
	if (showButtons) {
		$(".startgg.button.save").show()
	} else {
		$(".startgg.button.save").hide()
	}
	const MAXPERPAGE = 5;
	if (up) {
		//check if going over the amount
		maxIndex = setPage * MAXPERPAGE;
		if (maxIndex < sets.length) {
			setPage++;
		}
		//should never occur but just in case
		else if (setPage > Math.ceil(sets.length / MAXPERPAGE)) {
			setPage = Math.ceil(sets.length / MAXPERPAGE);
		}
	} else {
		//limit to 1
		if (setPage > 1) {
			setPage--;
		}
		//should never occur but just in case
		else {
			setPage = 1;
		}
	}

	for (x = 1; x <= MAXPERPAGE; x++) {
		index = x + ((setPage - 1) * MAXPERPAGE) - 1;
		if (typeof (sets.length) != "undefined") {
			if (sets.length == 0 || index >= sets.length) {
				$(`#set${x}`).css("display", "none");
			} else if (sets?.[index] == undefined) {
				//not ideal
				$(`#set${x}`).css("display", "none");
			} else {
				$(`#set${x}`).css("display", "flex");
				$(`#set${x}`).attr("set-index", index)

				if (sets[index].player1.data.length > 1) {
					$(`#set${x}-name1`).text(`${sets[index].player1.data[0].name} / ${sets[index].player1.data[1].name}`)
				} else {
					$(`#set${x}-name1`).text(sets[index].player1.data[0].name)
				}

				if (sets[index].player2.data.length > 1) {
					$(`#set${x}-name2`).text(`${sets[index].player2.data[0].name} / ${sets[index].player2.data[1].name}`)
				} else {
					$(`#set${x}-name2`).text(sets[index].player2.data[0].name)
				}

				$(`#set${x}-round`).text(sets[index].round)
			}
		} else {
			$(`#set${x}`).css("display", "none");
		}
	}
	if (sets.length == 0) {
		$("#right-wrapper>.set").hide()
		$(".page-button").hide()
	}

	//Hide arrows based on page number
	if (setPage == 1 || setPage == 0) {
		$("#page-left").hide()
	} else {
		$("#page-left").show()
	}
	maxIndex = setPage * MAXPERPAGE;
	if (maxIndex >= sets.length) {
		$("#page-right").hide()
	} else {
		$("#page-right").show()
	}
}

function loadSet(x) {
	const BLANKPLAYER = {
		slug: "",
		name: "",
		prefix: "",

	}
	startggSwapped = false;

	let setID = parseInt($(`#set${x}`).attr("set-index"))
	let set = sets[setID]

	let p1Loser = set.round === "Grand Final Reset" ? " (L)" : "";
	let p2Loser = set.round.startsWith("Grand Final") ? " (L)" : "";

	//if no data
	if (!set.player1.data[0] || !set.player2.data[0]) {
		return
	}

	//p1
	let p1Data = set.player1.data[0]
	$("#p1-slug").val(p1Data.slug)
	$("#p1-name").val(p1Data.name + p1Loser)
	$("#p1-prefix").val(p1Data.prefix)
	$("#p1-pronouns").val(p1Data.pronouns)
	$("#p1-flag").val(fixCountry(p1Data.country)).change();
	if (isMelee()) {
		let p1Db = getPlayer(p1Data.slug)
		if (p1Db) {
			if (p1Db.character !== "") {
				loadCharChange("p1", p1Db.character, p1Db.colour || undefined) //may need to be || ""
			}
		}
	}

	//p1d
	let p1dData = set.player1.data[1] || BLANKPLAYER
	$("#p1d-slug").val(p1dData.slug)
	$("#p1d-name").val(p1dData.name + p1Loser)
	$("#p1d-prefix").val(p1dData.prefix)
	$("#p1d-pronouns").val(p1dData.pronouns)
	$("#p1d-flag").val(fixCountry(p1dData.country)).change();
	if (isMelee()) {
		let p1dDb = getPlayer(p1dData.slug)
		if (p1dDb) {
			if (p1dDb.character !== "") {
				loadCharChange("p1d", p1dDb.character, p1dDb.colour || undefined)
			}
		}
	}

	let p2Data = set.player2.data[0]
	$("#p2-slug").val(p2Data.slug)
	$("#p2-name").val(p2Data.name + p2Loser)
	$("#p2-prefix").val(p2Data.prefix)
	$("#p2-pronouns").val(p2Data.pronouns)
	$("#p2-flag").val(fixCountry(p2Data.country)).change();
	if (isMelee()) {
		let p2Db = getPlayer(p2Data.slug)
		if (p2Db) {
			if (p2Db.character !== "") {
				loadCharChange("p2", p2Db.character, p2Db.colour || undefined)
			}
		}
	}

	//p2d
	let p2dData = set.player2.data[1] || BLANKPLAYER
	$("#p2d-slug").val(p2dData.slug)
	$("#p2d-name").val(p2dData.name + p2Loser)
	$("#p2d-prefix").val(p2dData.prefix)
	$("#p2d-pronouns").val(p2dData.pronouns)
	$("#p2d-flag").val(fixCountry(p2dData.country)).change();
	if (isMelee()) {
		let p2dDb = getPlayer(p2dData.slug)
		if (p2dDb) {
			if (p2dDb.character !== "") {
				loadCharChange("p2d", p2dDb.character, p2dDb.colour || undefined)
			}
		}
	}
	console.log(set)

	$("#startgg-p1-entrant").text(set.player1.entrantId)
	$("#startgg-p2-entrant").text(set.player2.entrantId)
	$("#startgg-set-id").text(set.id)

	$("#startgg-p1-name").text($(`#set${x}-name1`).text())
	$("#startgg-p2-name").text($(`#set${x}-name2`).text())
	$("#startgg-set-round").text(set.round)


	$(".no-set").hide()
	$("#current-set-wrapper-info>.wrapper").show()

	$("#p1-score-change").val(0)
	$("#p2-score-change").val(0)

	$("#tournament-change").val(set.tournament.replace(/[^a-z0-9 ]/gi, "-"))
	$("#round-change").val(set.round)
	//getSetProgress(set.id)
	showTab("match")
}

/* NARROW-SCREEN TABS AND ON-STREAM STRIP */

/**
 * Show the Match editor or the start.gg panel (narrow screens only; wide
 * screens show both and ignore this).
 * @param {"match"|"startgg"} tab
 */
function showTab(tab) {
	$("#main").attr("data-tab", tab)
	$(".tab").each((key, el) => {
		$(el).attr("aria-selected", $(el).attr("data-tab") === tab ? "true" : "false")
	})
}

/**
 * Fold the on-stream strip to one line on narrow screens. Remembered per device.
 * @param {boolean} [collapsed] omit to toggle
 */
function toggleLiveStrip(collapsed) {
	const $strip = $("#live-strip")
	if (collapsed === undefined) {
		collapsed = !$strip.hasClass("is-collapsed")
	}
	$strip.toggleClass("is-collapsed", collapsed)
	$("#live-toggle").attr("aria-expanded", collapsed ? "false" : "true")
	localStorage.setItem("liveStripCollapsed", collapsed ? "1" : "0")
}

/** One-line summary shown when the on-stream strip is collapsed */
function updateLiveSummary() {
	if (!info) {
		return
	}
	const teamName = (team) => info.isDoubles
		? `${team.players[0].name} / ${team.players[1].name}`
		: team.players[0].name
	$("#live-summary").text(`${teamName(info.team1)}  ${info.team1.score} – ${info.team2.score}  ${teamName(info.team2)}`)
	$("#live-strip").attr("data-mode", info.isDoubles ? "doubles" : "singles")
}

/* PENDING CHANGES */

/**
 * Mark editor fields that differ from what's on stream, and show the count on
 * the Update button. Compares against the last /melee.json poll.
 */
function markPendingChanges() {
	if (!info || !infoRaw) {
		return
	}
	const same = (a, b) => String(a ?? "") === String(b ?? "")
	const checks = []
	const slots = [["p1", "team1", 0], ["p1d", "team1", 1], ["p2", "team2", 0], ["p2d", "team2", 1]]
	for (const [id, team, i] of slots) {
		// The second player of each team only counts in doubles
		const active = i === 0 || isDoubles
		const live = info[team].players[i]
		// fixInfo() puts "Player 1" etc. into empty names, so compare names raw
		const liveName = infoRaw?.[team]?.players?.[i]?.name
		const $csp = $(`#${id}-character-change`)
		// A stored country with no matching option leaves the select empty (null): not an edit
		const flag = $(`#${id}-flag`).val()
		checks.push(
			[`#${id}-name`, active && !same($(`#${id}-name`).val(), liveName)],
			[`#${id}-prefix`, active && !same($(`#${id}-prefix`).val(), live.prefix)],
			[`#${id}-pronouns`, active && !same($(`#${id}-pronouns`).val(), live.pronouns)],
			[`#${id}-slug`, active && !same($(`#${id}-slug`).val(), live.slug)],
			[`#${id}-flag`, active && flag !== null && !same(flag, live.country)],
			[$csp, active && !(same($csp.attr("character"), live.character) && same($csp.attr("colour"), live.colour))]
		)
	}
	checks.push(
		["#p1-score-change", !same($("#p1-score-change").val(), info.team1.score)],
		["#p2-score-change", !same($("#p2-score-change").val(), info.team2.score)],
		["#round-change", !same($("#round-change").val(), info.round)],
		["#tournament-change", !same($("#tournament-change").val(), info.tournament)],
		["#best-of-change", !same(bestOfValue, info.bestOf)],
		[".toggle-doubles", isDoubles !== info.isDoubles],
		["#caster1-name", !same($("#caster1-name").val(), info.casters[0].name)],
		["#caster1-pronouns", !same($("#caster1-pronouns").val(), info.casters[0].pronouns)],
		["#caster2-name", !same($("#caster2-name").val(), info.casters[1].name)],
		["#caster2-pronouns", !same($("#caster2-pronouns").val(), info.casters[1].pronouns)]
	)
	const seats = ["#p1-left-seat", "#p1-right-seat", "#p2-left-seat", "#p2-right-seat"]
	seats.forEach((seat, i) => {
		// In singles only the two visible seats count
		const active = isDoubles || i % 2 === 0
		checks.push([seat, active && !same($(seat).attr("index"), info.seatOrdering[i])])
	})

	pendingCount = 0
	for (const [el, dirty] of checks) {
		$(el).toggleClass("is-dirty", dirty)
		if (dirty) {
			pendingCount++
		}
	}
	renderUpdateButton()
}

function renderUpdateButton() {
	const $button = $(".update")
	$(".action-bar").attr("data-dirty", pendingCount ? "" : null)
	if ($button.attr("data-state")) {
		return // showing Updated / Error for a moment
	}
	const label = pendingCount
		? `Update · ${pendingCount} change${pendingCount === 1 ? "" : "s"}`
		: "Update"
	$button.find(".update__label").text(label)
}
