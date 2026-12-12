/**
 * Shared by the match editors (Melee and Crews): OBS connection, scenes,
 * clips and the output badge, the narrow-screen tabs, the on-stream strip
 * the Commentary panel (casters.json) and the Update button label. Pages
 * define obsPort / obsPassword, `info` (the data as last saved),
 * `pendingCount` and markPendingChanges() (which adds markPendingCasters()),
 * send castersForUpdate() with Update, and load this first.
 */

var obs;
var ip;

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
					$("#scenes").val(value.currentProgramSceneName)
				})
		})
		.catch(err => {
		});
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

const MODE_LABELS = { melee: "Melee", crews: "Crews" }

/** Show a mode ("melee" / "crews") on the badge */
function showMode(mode) {
	mode = mode === "crews" ? "crews" : "melee"
	const $badge = $(".mode-badge")
	if ($badge.attr("data-mode") === mode && $badge.attr("title")) {
		return
	}
	const other = mode !== $badge.attr("data-page")
	$badge.attr("data-mode", mode).toggleClass("is-other", other)
	$badge.find(".mode-badge__text").text(MODE_LABELS[mode])
	$badge.attr({
		title: other
			? `Slippi games count towards the ${MODE_LABELS[mode]} page, the last one updated. Click to track them on this page.`
			: "Slippi games count towards this page (the last one updated)",
		role: other ? "button" : null,
		tabindex: other ? "0" : null
	})
}

/**
 * Show what Slippi games count towards: the last page to press Update (mode.json). The badge only
 * shows when it's the other page (match.css), since this page's games aren't tracked until its
 * Update is pressed or the badge is clicked.
 */
function updateModeBadge() {
	fetch("/mode.json", { cache: "no-store" })
		.then((r) => r.ok ? r.json() : null)
		.then((data) => data && showMode(data.mode))
		.catch(() => { })
		.finally(() => setTimeout(updateModeBadge, 1000))
}

/** Badge clicked while orange: Slippi games count towards this page from now on */
function claimMode(e) {
	const $badge = $(".mode-badge")
	if (!$badge.hasClass("is-other")) {
		return // a click on the quiet badge folds the strip, like the rest of its header
	}
	// The badge sits in the strip's header button: don't fold the strip as well
	e.preventDefault()
	e.stopPropagation()
	fetch("/mode", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ mode: $badge.attr("data-page") })
	})
		.then((r) => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
		.then((data) => showMode(data.mode))
		.catch((err) => {
			console.error("Couldn't switch the Slippi mode", err)
			flashState($badge, "err")
		})
}

$(() => {
	const $badge = $(".mode-badge")
	if (!$badge.length) {
		return
	}
	$badge.on("click", claimMode).on("keydown", (e) => {
		if ((e.key === "Enter" || e.key === " ") && $badge.hasClass("is-other")) {
			claimMode(e)
		}
	})
	updateModeBadge()
})

// The game being played as /status last said ({ gameInProgress, handwarmers, gameMode })
let gameStatus = { gameInProgress: false, handwarmers: false }

/**
 * Show the handwarmers badge for the game being played: hidden between games, a quiet
 * "Handwarmers?" during one, and a warning (with the whole strip marked) once it's marked.
 */
function showGameStatus(status) {
	gameStatus = { ...gameStatus, ...status }
	const marked = !!gameStatus.handwarmers
	const $badge = $(".hw-badge")
	$badge.prop("hidden", !gameStatus.gameInProgress && !marked)
		.toggleClass("is-marked", marked)
		.attr({
			"aria-pressed": marked ? "true" : "false",
			"aria-label": "Handwarmers",
			title: marked
				? "This game is handwarmers: it won't be scored or reported. Click to score it after all"
				: "Mark this game as handwarmers: it won't be scored or reported"
		})
	$badge.find(".hw-badge__text").text(marked ? "Handwarmers" : "Handwarmers?")
	$("#live-strip").attr("data-handwarmers", marked ? "" : null)
	// The Current start.gg set card (startgg.js); /handwarmers' replies don't carry it
	if ("startggSets" in status && typeof syncSetStatus === "function") {
		syncSetStatus(status.startggSets)
	}
}

function updateGameStatus() {
	fetch("/status", { cache: "no-store" })
		.then((r) => r.ok ? r.json() : null)
		.then((data) => data && showGameStatus(data))
		.catch(() => { })
		.finally(() => setTimeout(updateGameStatus, 1000))
}

/** Badge clicked: mark the game being played as handwarmers, or score it after all */
function toggleHandwarmers(e) {
	// The badge sits in the strip's header button: don't fold the strip as well
	e.preventDefault()
	e.stopPropagation()
	const $badge = $(".hw-badge")
	fetch("/handwarmers", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ handwarmers: !gameStatus.handwarmers })
	})
		.then((r) => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
		.then((data) => showGameStatus(data))
		.catch((err) => {
			console.error("Couldn't change the handwarmers mark", err)
			flashState($badge, "err")
		})
}

$(() => {
	const $badge = $(".hw-badge")
	if (!$badge.length) {
		return
	}
	$badge.on("click", toggleHandwarmers).on("keydown", (e) => {
		if (e.key === "Enter" || e.key === " ") {
			toggleHandwarmers(e)
		}
	})
	updateGameStatus()
})

const OUTPUT_LABELS ={ stream: "On stream", vod: "On VOD", overlay: "On overlay" }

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

/** The clip button only works while OBS is recording */
function getRecordStatus() {
	obs.call('GetRecordStatus')
		.then(({ outputActive }) => outputActive, () => false)
		.then((outputActive) => $('#ffmpeg-clip').prop('disabled', !outputActive));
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

function showGetSets() {
	$("#get-sets").show()
}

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

/* ---------- Commentary: casters.json, shared by the Melee and Crews pages ---------- */

const CASTERS_MIN = 1
const CASTERS_MAX = 4
const CASTER_FIELDS = ["name", "pronouns"]
// casters.json as last read: what's on stream, sent with Update as `castersBase`
let savedCasters = null

const sameCaster = (a, b) => CASTER_FIELDS.every((f) => String(a?.[f] ?? "") === String(b?.[f] ?? ""))
const sameCasterList = (a, b) => a.length === b.length && a.every((c, i) => sameCaster(c, b[i]))

/** The casters as the Commentary panel shows them */
function readCasters() {
	return $("#casters .caster").map((i, row) => ({
		name: $(row).find(".caster-name").val(),
		pronouns: $(row).find(".pronouns").val()
	})).get()
}

function casterRow(caster = {}) {
	const $row = $('<div class="caster"></div>')
	$row.append($('<input type="text" class="caster-name" autocomplete="off" spellcheck="false">').val(caster.name ?? ""))
	$row.append($('<input type="text" class="pronouns" placeholder="Pronouns" autocomplete="off" spellcheck="false" aria-label="Pronouns">')
		.val(caster.pronouns ?? ""))
	$row.append($(`<button type="button" class="btn btn--icon btn--sm btn--ghost caster__remove">
		<i class="fa-solid fa-xmark"></i></button>`).attr({ title: "Remove caster", "aria-label": "Remove caster" }))
	return $row
}

/** Number the rows and enable Add / Remove for the 1 to 4 casters allowed */
function syncCasterRows() {
	const $rows = $("#casters .caster")
	$rows.each((i, row) => $(row).find(".caster-name").attr({ placeholder: `Caster ${i + 1} name`, "aria-label": `Caster ${i + 1} name` }))
	$rows.find(".caster__remove").prop("disabled", $rows.length <= CASTERS_MIN)
	$("#caster-add").prop("disabled", $rows.length >= CASTERS_MAX)
}

function renderCasters(list) {
	$("#casters").empty().append(list.map(casterRow))
	syncCasterRows()
}

function addCaster() {
	if ($("#casters .caster").length >= CASTERS_MAX) {
		return
	}
	const $row = casterRow()
	$("#casters").append($row)
	syncCasterRows()
	$row.find(".caster-name").trigger("focus")
}

/**
 * casters.json changed (another page's Update, or this one's): show the new casters wherever this
 * page still has the old ones. Rows added or removed here keep this page's casters as they are.
 */
function followCasters(list) {
	const draft = readCasters()
	if (!savedCasters || sameCasterList(draft, savedCasters)) {
		if (!sameCasterList(draft, list)) {
			renderCasters(list)
		}
	} else if (draft.length === savedCasters.length && list.length === draft.length) {
		$("#casters .caster").each((i, row) => {
			for (const [field, selector] of [["name", ".caster-name"], ["pronouns", ".pronouns"]]) {
				if (String(draft[i][field]) === String(savedCasters[i][field])) {
					$(row).find(selector).val(list[i][field])
				}
			}
		})
	}
	savedCasters = list
}

/** Read casters.json once */
function loadCasters() {
	return fetch("/casters.json", { cache: "no-store" })
		.then((r) => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
		.then((data) => {
			const changed = !savedCasters || !sameCasterList(savedCasters, data.casters)
			followCasters(data.casters)
			if (changed) {
				markPendingChanges()
			}
		})
}

function pollCasters() {
	loadCasters()
		.catch((e) => console.log(e))
		.finally(() => setTimeout(pollCasters, 1000))
}

/** For an Update's body: the casters and the base the server merges them against (nothing until they're loaded) */
function castersForUpdate() {
	return savedCasters ? { casters: readCasters(), castersBase: savedCasters } : {}
}

/**
 * Mark the casters that differ from casters.json (for each page's markPendingChanges).
 * @returns {number} how many changed: each caster edited, added or removed counts once
 */
function markPendingCasters() {
	if (!savedCasters) {
		return 0
	}
	const draft = readCasters()
	let count = 0
	$("#casters .caster").each((i, row) => {
		const was = savedCasters[i]
		const name = !was || String(draft[i].name) !== String(was.name)
		const pronouns = !!was && String(draft[i].pronouns) !== String(was.pronouns)
		$(row).find(".caster-name").toggleClass("is-dirty", name)
		$(row).find(".pronouns").toggleClass("is-dirty", pronouns)
		if (name || pronouns) {
			count++
		}
	})
	const removed = Math.max(savedCasters.length - draft.length, 0)
	$("#caster-add").toggleClass("is-dirty", removed > 0)
	return count + removed
}

$(() => {
	if (!$("#casters").length) {
		return
	}
	$("#casters").on("click", ".caster__remove", (e) => {
		if ($("#casters .caster").length > CASTERS_MIN) {
			$(e.currentTarget).closest(".caster").remove()
			syncCasterRows()
		}
	})
	pollCasters()
})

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
