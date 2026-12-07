/**
 * Crews GUI (/crews).
 *
 * crews.json holds two crews (team1 / team2). Each has its main members
 * (3 to 20, the same number in both: the crew size), then its reserves, and
 * `active`, the main member playing now.
 * A main member with 0 stocks is eliminated. The server normalises the file
 * (data.fixCrewsJSON), so this page only ever sees that shape.
 *
 * The page keeps a draft of both crews in `crews`. The "Playing now" editor
 * (#p1-* / #p2-*, the same ids as the Melee page so autocomplete, the flag
 * picker and the character picker work unchanged) always shows the active
 * member, and readEditor() copies it back into the draft. Everything else
 * (round, casters, seats, start.gg set) is read from its field on Update.
 */

const GAME = "melee"
const CREW_MIN = 3
const CREW_MAX = 20
const MEMBER_FIELDS = ["slug", "name", "prefix", "pronouns", "country", "character", "colour", "stocks"]

// The data as last saved / polled (server shape); match.js reads info.tournament for clips
var info;
var pendingCount = 0;

// Used by startgg.js
var tournamentName = ""
var sets = [];
var setPage = 0;
var isDoubles = false;
var startggSwapped = false;

// Draft and saved crews: { 1: { name, active, main: [member], reserves: [member] }, 2: ... }
let crews = null
let savedCrews = null

$(document).ready(function () {
	populateFlags();
	obsConnect();
	autocompleteListneners();
	getDBAutocomplete();
	toggleLiveStrip(localStorage.getItem("liveStripCollapsed") === "1");
	$("#tournament-slug").val(localStorage.getItem("startggSlug") || "")
	rosterListeners();
	loadInitialChanges();
	// Any edit, click or programmatic change re-reads the editors and re-checks what's unsent
	$(document).on("input change click", () => setTimeout(refresh, 0));
	$(window).on("beforeunload", (e) => {
		if (pendingCount) {
			e.preventDefault()
			return ""
		}
	});
});

/* ---------- Data ---------- */

const clone = (value) => JSON.parse(JSON.stringify(value))

/** Max stocks: what each member starts with and the most any member can have, for both crews (2-4, as the server keeps it) */
const stocksPerPlayer = () => {
	const n = parseInt($("#stocks-per-player").text())
	return Number.isFinite(n) ? Math.min(Math.max(n, 2), 4) : info?.stocksPerPlayer || 4
}

function clampStocks(value, fallback = 0) {
	const n = parseInt(value)
	return Number.isFinite(n) ? Math.min(Math.max(n, 0), stocksPerPlayer()) : fallback
}

function blankMember(n, stocks = stocksPerPlayer()) {
	return { slug: "", name: "", prefix: "", pronouns: "", country: "", character: "", colour: "", port: n, stocks }
}

/** Server team → page crew */
function fromServer(team) {
	const players = clone(team.players)
	return {
		name: team.name,
		active: team.active,
		main: players.filter((p) => !p.reserve),
		reserves: players.filter((p) => p.reserve)
	}
}

/** Page crew → server team */
function toServer(crew) {
	return {
		name: crew.name,
		active: crew.active,
		players: [
			...crew.main.map((p) => ({ ...p, reserve: false })),
			...crew.reserves.map((p) => ({ ...p, reserve: true }))
		]
	}
}

const crewTotal = (crew) => crew.main.reduce((sum, p) => sum + p.stocks, 0)
const activeMember = (n) => crews[n].main[crews[n].active]

function buildPayload() {
	readEditors()
	return {
		team1: toServer(crews[1]),
		team2: toServer(crews[2]),
		casters: [1, 2].map((c) => ({
			name: $(`#caster${c}-name`).val(),
			pronouns: $(`#caster${c}-pronouns`).val()
		})),
		startgg: {
			entrant1: { id: $("#startgg-p1-entrant").text(), name: $("#startgg-p1-name").text(), score: "" },
			entrant2: { id: $("#startgg-p2-entrant").text(), name: $("#startgg-p2-name").text(), score: "" },
			round: $("#startgg-set-round").text(),
			setId: $("#startgg-set-id").text(),
			startggSwapped: startggSwapped
		},
		seatOrdering: [$("#p1-left-seat").attr("index"), $("#p2-left-seat").attr("index")],
		round: $("#round-change").val(),
		tournament: $("#tournament-change").val(),
		stocksPerPlayer: stocksPerPlayer()
	}
}

/* ---------- Load and save ---------- */

function loadInitialChanges() {
	fetch("/crews.json")
		.then((response) => response.json())
		.then((data) => {
			setSaved(data)
			crews = clone(savedCrews)
			$("#round-change").val(data.round)
			$("#tournament-change").val(data.tournament)
			$("#stocks-per-player").text(data.stocksPerPlayer)
			$("#p1-stocks-change, #p2-stocks-change").attr("max", data.stocksPerPlayer)
			for (const c of [0, 1]) {
				$(`#caster${c + 1}-name`).val(data.casters[c].name)
				$(`#caster${c + 1}-pronouns`).val(data.casters[c].pronouns)
			}
			$("#p1-left-seat").attr("index", data.seatOrdering[0])
			$("#p2-left-seat").attr("index", data.seatOrdering[1])
			startggSwapped = data.startgg.startggSwapped
			if (data.startgg.setId) {
				showStartggSet({
					entrant1: data.startgg.entrant1.id, name1: data.startgg.entrant1.name,
					entrant2: data.startgg.entrant2.id, name2: data.startgg.entrant2.name,
					round: data.startgg.round, setId: data.startgg.setId
				})
				loadInitialStartGG(data)
			}
			renderAll()
			loadChanges()
		})
		.catch((e) => {
			console.error("Couldn't load crews.json", e)
			setTimeout(loadInitialChanges, 2000)
		})
}

function setSaved(data) {
	info = data
	savedCrews = { 1: fromServer(data.team1), 2: fromServer(data.team2) }
}

/* ---------- Slippi (crews mode) ---------- */

const sameValue = (a, b) => String(a ?? "") === String(b ?? "")
const samePerson = (...members) => members.every((m) => m && sameValue(m.slug, members[0].slug) && sameValue(m.name, members[0].name))

/**
 * Both crews as last read from the server, sent with Update: the server keeps its own stocks,
 * characters and active member wherever what's sent still equals these (Slippi changed them since).
 */
function crewsBase() {
	const team = (t) => ({
		active: t.active,
		players: t.players.map(({ slug, name, reserve, stocks, character, colour }) => ({ slug, name, reserve, stocks, character, colour }))
	})
	return { team1: team(info.team1), team2: team(info.team2) }
}

/**
 * Slippi changed the crews on the server (stocks and characters at a game's end or start, the next
 * member when one is out): copy that into the draft wherever the draft still has the old value, so
 * it shows and isn't counted as an unsent change. Edits made here are left alone.
 * @param {object} prev the data as last read
 * @param {object} data the data just read
 */
function followServer(prev, data) {
	if (!prev || !crews) {
		return
	}
	readEditors()
	for (const n of [1, 2]) {
		const was = fromServer(prev[`team${n}`])
		const now = fromServer(data[`team${n}`])
		const draft = crews[n]
		let editor = false
		for (const list of ["main", "reserves"]) {
			draft[list].forEach((member, i) => {
				const before = was[list][i]
				const after = now[list][i]
				if (!samePerson(member, before, after)) {
					return
				}
				const isActive = list === "main" && i === draft.active
				if (sameValue(member.stocks, before.stocks) && !sameValue(after.stocks, before.stocks)) {
					member.stocks = after.stocks
					editor ||= isActive
				}
				const sameCharacter = (a, b) => sameValue(a.character, b.character) && sameValue(a.colour, b.colour)
				if (sameCharacter(member, before) && !sameCharacter(after, before)) {
					member.character = after.character
					member.colour = after.colour
					editor ||= isActive
				}
			})
		}
		if (draft.active === was.active && now.active !== was.active
			&& samePerson(draft.main[now.active], was.main[now.active], now.main[now.active])) {
			draft.active = now.active
			editor = true
		}
		if (editor) {
			fillEditor(n)
		}
	}
}

/** Polls what's saved, for the on-stream strip and the unsent-changes marks */
function loadChanges() {
	fetch("/crews.json")
		.then((response) => response.json())
		.then((data) => {
			followServer(info, data)
			setSaved(data)
			renderLive()
			refresh()
		})
		.catch((e) => console.log(e))
		.finally(() => {
			if (obs && !$("#obs-wrapper").prop("hidden")) {
				getRecordStatus();
			}
			updateOutputBadge();
			setTimeout(loadChanges, 1000)
		})
}

function update() {
	const updateController = new AbortController()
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
	const payload = buildPayload()
	const sent = JSON.stringify(payload)
	fetch("/update-crews", {
		method: 'POST',
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ ...payload, base: crewsBase() }),
		signal: updateController.signal
	}).then((response) => {
		if (!response.ok) {
			throw new Error(`Update failed: HTTP ${response.status}`)
		}
		return response.json()
	}).then((data) => {
		clearTimeout(updateTimeout)
		setSaved(data)
		// Show what the server kept (it may have clamped something), unless
		// there were more edits while the update was on its way
		if (JSON.stringify(buildPayload()) === sent) {
			crews = clone(savedCrews)
			renderAll()
		}
		renderLive()
		showUpdateResult("ok", "Updated")
		refresh()
	}).catch((e) => {
		if (updateController.signal.aborted) {
			return // the timeout already showed the error
		}
		clearTimeout(updateTimeout)
		console.error(e)
		showUpdateError()
	})
}

/* ---------- Rendering ---------- */

function stockIcon(member) {
	if (!member?.character) {
		return "static/img/melee/stock_icons/smash.png"
	}
	return `static/img/melee/stock_icons/${member.character}/${member.colour || defaultColour(member.character)}.png`
}

function defaultColour(character) {
	return getDefaultIcon(character).split("/")[1].replace(".png", "")
}

function renderAll() {
	for (const n of [1, 2]) {
		$(`#crew${n}-name`).val(crews[n].name)
		renderRoster(n)
		fillEditor(n)
	}
	refresh()
}

/** Rebuild one crew's member and reserve lists from the draft */
function renderRoster(n) {
	const crew = crews[n]
	const $members = $(`#crew${n}-members`).empty()
	crew.main.forEach((member, i) => $members.append(memberRow(n, i, member, false)))
	const $reserves = $(`#crew${n}-reserves`).empty()
	crew.reserves.forEach((member, i) => $reserves.append(memberRow(n, i, member, true)))
	$(`#p${n}-info-change`).toggleClass("has-reserves", crew.reserves.length > 0)
}

function memberRow(n, i, member, reserve) {
	const $row = $(`<li class="member${reserve ? " member--reserve" : ""}">`)
		.attr({ "data-crew": n, "data-index": i })
	if (reserve) {
		$row.append($(`<button type="button" class="btn btn--icon btn--sm btn--ghost member__remove">
			<i class="fa-solid fa-xmark"></i></button>`)
			.attr({ "aria-label": "Remove reserve", title: "Remove reserve" }))
	} else {
		$row.append($(`<button type="button" class="btn btn--icon btn--sm btn--ghost member__play">
			<i class="fa-solid fa-play"></i></button>`)
			.attr("aria-label", `Make member ${i + 1} the player playing now`))
	}
	$row.append($(`<img class="member__icon stock-icon" role="button" tabindex="0" alt="">`)
		.attr({ id: `t${n}${reserve ? "r" : "m"}${i}-character-change`, title: "Change character" }))
	$row.append($(`<input type="text" class="member__name" data-field="name" autocomplete="off" spellcheck="false">`)
		.attr({ placeholder: reserve ? `Reserve ${i + 1}` : `Member ${i + 1}`, "aria-label": "Tag" }))
	if (reserve) {
		// Fills the crew's first empty place (updateRow shows it only when there is one)
		$row.append($(`<button type="button" class="btn btn--icon btn--sm btn--ghost member__up">
			<i class="fa-solid fa-arrow-turn-up"></i></button>`))
	} else {
		$row.append(`<span class="member__pips" aria-hidden="true"></span>`)
		$row.append(`<span class="member__out">Out</span>`)
		$row.append(`<div class="member__stocks" role="group" aria-label="Stocks left">
			<button type="button" class="member__step" data-step="-1" aria-label="One stock fewer">−</button>
			<input type="number" min="0" inputmode="numeric" data-field="stocks" aria-label="Stocks left">
			<button type="button" class="member__step" data-step="1" aria-label="One stock more">+</button>
		</div>`)
		// A member's place stays (the crew size is shared), so they can only step down to the reserves
		$row.append($(`<button type="button" class="btn btn--icon btn--sm btn--ghost member__remove">
			<i class="fa-solid fa-arrow-turn-down"></i></button>`)
			.attr({ "aria-label": "Move to the reserves", title: "Move to the reserves" }))
	}
	updateRow($row, member)
	return $row
}

/** Refresh a row's values and state without rebuilding it (keeps focus while typing) */
function updateRow($row, member) {
	const n = Number($row.attr("data-crew"))
	const i = Number($row.attr("data-index"))
	const reserve = $row.hasClass("member--reserve")
	const $name = $row.find(".member__name")
	if (!$name.is(":focus") && $name.val() !== member.name) {
		$name.val(member.name)
	}
	const src = stockIcon(member)
	const $icon = $row.find(".member__icon")
	if ($icon.attr("src") !== src) {
		$icon.attr("src", src)
	}
	$icon.attr({ character: member.character, colour: member.colour })
	if (reserve) {
		const slot = crews[n].main.findIndex(isBlank)
		const label = slot < 0 ? "" : `Move up into the crew, as member ${slot + 1}`
		$row.find(".member__up").prop("disabled", slot < 0).attr({ "aria-label": label || "No empty place in the crew", title: label || null })
		return
	}
	const active = crews[n].active === i
	const out = member.stocks === 0
	$row.toggleClass("is-active", active).toggleClass("is-out", out)
	$row.find(".member__remove").prop("disabled", isBlank(member))
	$row.find(".member__play").attr({
		"aria-pressed": active ? "true" : "false",
		title: active ? "Playing now" : "Make this the player playing now"
	})
	const $stocks = $row.find("input[data-field='stocks']").attr("max", stocksPerPlayer())
	if (!$stocks.is(":focus") && $stocks.val() !== String(member.stocks)) {
		$stocks.val(member.stocks)
	}
	// One stock icon per stock, lost ones faded
	const total = stocksPerPlayer()
	const pipsKey = `${src}|${member.stocks}|${total}`
	const $pips = $row.find(".member__pips")
	if ($pips.attr("data-key") !== pipsKey) {
		$pips.attr("data-key", pipsKey).empty()
		for (let s = 0; s < total; s++) {
			$pips.append($(`<img alt="">`).attr("src", src).toggleClass("is-lost", s >= member.stocks))
		}
	}
}

/** Show the active member in the "Playing now" editor */
function fillEditor(n) {
	const member = activeMember(n)
	$(`#p${n}-name`).val(member.name)
	$(`#p${n}-prefix`).val(member.prefix)
	$(`#p${n}-pronouns`).val(member.pronouns)
	$(`#p${n}-slug`).val(member.slug)
	$(`#p${n}-flag`).val(member.country ? fixCountry(member.country) : null)
	$(`#p${n}-stocks-change`).val(member.stocks)
	setEditorCharacter(n, member.character, member.colour)
}

function setEditorCharacter(n, character, colour) {
	const $csp = $(`#p${n}-character-change`)
	if (!character) {
		$csp.attr({ src: "csp", character: "", colour: "" })
		return
	}
	loadCharChange(`p${n}`, character, colour)
}

/** Copy the "Playing now" editor into the draft's active member */
function readEditor(n) {
	if (!crews) {
		return
	}
	const member = activeMember(n)
	member.name = $(`#p${n}-name`).val()
	member.prefix = $(`#p${n}-prefix`).val()
	member.pronouns = $(`#p${n}-pronouns`).val()
	member.slug = $(`#p${n}-slug`).val()
	// A stored country with no matching option leaves the select empty (null): keep it
	const flag = $(`#p${n}-flag`).val()
	if (flag !== null) {
		member.country = flag
	}
	const $csp = $(`#p${n}-character-change`)
	member.character = $csp.attr("character") || ""
	member.colour = member.character ? $csp.attr("colour") || "" : ""
	member.stocks = clampStocks($(`#p${n}-stocks-change`).val(), member.stocks)
	crews[n].name = $(`#crew${n}-name`).val()
}

function readEditors() {
	readEditor(1)
	readEditor(2)
}

/** After any edit: sync the editors into the draft, then update everything derived from it */
function refresh() {
	if (!crews || !savedCrews) {
		return
	}
	readEditors()
	for (const n of [1, 2]) {
		const crew = crews[n]
		$(`#crew${n}-members .member`).each((i, row) => updateRow($(row), crew.main[i]))
		$(`#crew${n}-reserves .member`).each((i, row) => updateRow($(row), crew.reserves[i]))
		$(`#crew${n}-total`).text(crewTotal(crew))
		const $stocks = $(`#p${n}-stocks-change`)
		if (!$stocks.is(":focus") && $stocks.val() !== String(activeMember(n).stocks)) {
			$stocks.val(activeMember(n).stocks)
		}
		$(`#crew${n}-next`).prop("disabled", !crew.main.some((m, i) => i !== crew.active && m.stocks > 0))
	}
	const size = crewSize()
	$("#crew-size").text(size).toggleClass("is-dirty", size !== Math.max(savedCrews[1].main.length, savedCrews[2].main.length))
	$("#crew-size-down").prop("disabled", size <= CREW_MIN)
		.attr("title", size <= CREW_MIN ? `A crew needs at least ${CREW_MIN} members` : "One member fewer in both crews")
	const maxStocks = stocksPerPlayer()
	$("#max-stocks-down").prop("disabled", maxStocks <= 2)
	$("#max-stocks-up").prop("disabled", maxStocks >= 4)
	$("#crew-size-up").prop("disabled", size >= CREW_MAX)
		.attr("title", size >= CREW_MAX ? `A crew has at most ${CREW_MAX} members` : "One member more in both crews")
	renderSeats()
	markPendingChanges()
}

/** The on-stream strip shows what's saved, not the draft */
function renderLive() {
	if (!info) {
		return
	}
	for (const n of [1, 2]) {
		const team = info[`team${n}`]
		const member = team.players[team.active]
		$(`#crew${n}-name-actual`).text(team.name)
		$(`#p${n}-name-actual`).text(member.name)
		const src = stockIcon(member)
		if ($(`#p${n}-character-actual`).attr("src") !== src) {
			$(`#p${n}-character-actual`).attr("src", src)
		}
		$(`#p${n}-score-actual`).text(team.score)
	}
	$("#round-actual").text(info.round)
	const side = (n) => {
		const team = info[`team${n}`]
		return `${team.name}${team.players[team.active].name ? ` (${team.players[team.active].name})` : ""}`
	}
	$("#live-summary").text(`${side(1)}  ${info.team1.score} – ${info.team2.score}  ${side(2)}`)
}

/* ---------- Pending changes ---------- */

/**
 * Mark what differs from what's saved and show the count on the Update
 * button. A changed member counts once, however many of its fields changed.
 */
function markPendingChanges() {
	const same = (a, b) => String(a ?? "") === String(b ?? "")
	const checks = []
	let count = 0
	for (const n of [1, 2]) {
		const crew = crews[n]
		const saved = savedCrews[n]
		const nameChanged = !same(crew.name, saved.name)
		checks.push([`#crew${n}-name`, nameChanged])
		if (nameChanged) {
			count++
		}
		for (const [list, key] of [[crew.main, "main"], [crew.reserves, "reserves"]]) {
			const savedList = saved[key]
			const selector = key === "main" ? `#crew${n}-members` : `#crew${n}-reserves`
			$(`${selector} .member`).each((i, row) => {
				const was = savedList[i]
				const member = list[i]
				const changed = (field) => !was || !same(member[field], was[field])
				$(row).find(".member__name").toggleClass("is-dirty", changed("name"))
				$(row).find("input[data-field='stocks']").toggleClass("is-dirty", changed("stocks"))
				$(row).find(".member__icon").toggleClass("is-dirty", changed("character") || changed("colour"))
				if (MEMBER_FIELDS.some(changed)) {
					count++
				}
			})
			// Removed members
			count += Math.max(savedList.length - list.length, 0)
		}
		const activeChanged = crew.active !== saved.active
		$(`#crew${n}-members .member__play`).each((i, el) => $(el).toggleClass("is-dirty", activeChanged && i === crew.active))
		if (activeChanged) {
			count++
		}
		// The editor against the same member as saved
		const member = activeMember(n)
		const was = saved.main[crew.active]
		const $csp = $(`#p${n}-character-change`)
		checks.push(
			[`#p${n}-name`, !was || !same(member.name, was.name)],
			[`#p${n}-prefix`, !was || !same(member.prefix, was.prefix)],
			[`#p${n}-pronouns`, !was || !same(member.pronouns, was.pronouns)],
			[`#p${n}-slug`, !was || !same(member.slug, was.slug)],
			[`#p${n}-flag`, !was || !same(member.country, was.country)],
			[`#p${n}-stocks-change`, !was || !same(member.stocks, was.stocks)],
			[$csp, !was || !same(member.character, was.character) || !same(member.colour, was.colour)]
		)
	}
	const otherChecks = [
		["#round-change", !same($("#round-change").val(), info.round)],
		["#tournament-change", !same($("#tournament-change").val(), info.tournament)],
		["#stocks-per-player", !same(stocksPerPlayer(), info.stocksPerPlayer)],
		["#caster1-name", !same($("#caster1-name").val(), info.casters[0].name)],
		["#caster1-pronouns", !same($("#caster1-pronouns").val(), info.casters[0].pronouns)],
		["#caster2-name", !same($("#caster2-name").val(), info.casters[1].name)],
		["#caster2-pronouns", !same($("#caster2-pronouns").val(), info.casters[1].pronouns)],
		["#p1-left-seat", !same($("#p1-left-seat").attr("index"), info.seatOrdering[0])],
		["#p2-left-seat", !same($("#p2-left-seat").attr("index"), info.seatOrdering[1])],
		[".current-set-card", !same($("#startgg-set-id").text(), info.startgg.setId) ||
			startggSwapped !== info.startgg.startggSwapped]
	]
	for (const [el, dirty] of [...checks, ...otherChecks]) {
		$(el).toggleClass("is-dirty", dirty)
	}
	// The editor's fields belong to a member already counted above
	count += otherChecks.filter(([, dirty]) => dirty).length
	pendingCount = count
	renderUpdateButton()
}

/* ---------- Roster actions ---------- */

function rosterListeners() {
	const $lists = $(".roster__list")
	const rowOf = (el) => {
		const $row = $(el).closest(".member")
		const n = Number($row.attr("data-crew"))
		const i = Number($row.attr("data-index"))
		const reserve = $row.hasClass("member--reserve")
		return { $row, n, i, reserve, member: (reserve ? crews[n].reserves : crews[n].main)[i] }
	}
	$lists.on("click", ".member__play", (e) => {
		const { n, i } = rowOf(e.currentTarget)
		setActive(n, i)
	})
	$lists.on("click", ".member__icon", (e) => swapCharacter(e.currentTarget.id))
	$lists.on("keydown", ".member__icon", (e) => {
		if (e.key === "Enter" || e.key === " ") {
			e.preventDefault()
			e.stopPropagation()
			swapCharacter(e.currentTarget.id)
		}
	})
	// The picker shows a CSP: keep the character, show its stock icon
	$lists.on("characterchange", ".member__icon", (e) => {
		const { $row, n, i, reserve, member } = rowOf(e.currentTarget)
		member.character = $(e.currentTarget).attr("character") || ""
		member.colour = $(e.currentTarget).attr("colour") || ""
		if (!reserve && crews[n].active === i) {
			setEditorCharacter(n, member.character, member.colour)
		}
		$(e.currentTarget).removeAttr("src")
		updateRow($row, member)
		refresh()
	})
	$lists.on("input", ".member__name", (e) => {
		const { n, i, reserve, member } = rowOf(e.currentTarget)
		member.name = e.currentTarget.value
		if (!reserve && crews[n].active === i) {
			$(`#p${n}-name`).val(member.name)
		}
	})
	$lists.on("input change", "input[data-field='stocks']", (e) => {
		const { n, i, member } = rowOf(e.currentTarget)
		setStocks(n, i, clampStocks(e.currentTarget.value, member.stocks), false)
	})
	$lists.on("click", ".member__step", (e) => {
		const { n, i, member } = rowOf(e.currentTarget)
		setStocks(n, i, clampStocks(member.stocks + Number($(e.currentTarget).attr("data-step"))))
	})
	$lists.on("click", ".member__remove", (e) => {
		const { n, i, reserve } = rowOf(e.currentTarget)
		removeMember(n, i, reserve)
	})
	$lists.on("click", ".member__up", (e) => {
		const { n, i } = rowOf(e.currentTarget)
		moveUp(n, i)
	})
}

/** Set a main member's stocks from the roster; the editor follows if it's the active member */
function setStocks(n, i, stocks, updateInput = true) {
	readEditor(n)
	crews[n].main[i].stocks = stocks
	if (crews[n].active === i) {
		$(`#p${n}-stocks-change`).val(stocks)
	}
	if (updateInput) {
		$(`#crew${n}-members .member[data-index="${i}"] input[data-field='stocks']`).val(stocks)
	}
	refresh()
}

function changeActiveStocks(n, delta) {
	const $input = $(`#p${n}-stocks-change`)
	$input.val(clampStocks(clampStocks($input.val()) + delta))
}

function setActive(n, i) {
	readEditor(n)
	crews[n].active = i
	fillEditor(n)
	refresh()
}

/** Eliminate the active member and bring in the next one who still has stocks */
function nextPlayer(n) {
	readEditor(n)
	const crew = crews[n]
	crew.main[crew.active].stocks = 0
	for (let step = 1; step < crew.main.length; step++) {
		const i = (crew.active + step) % crew.main.length
		if (crew.main[i].stocks > 0) {
			crew.active = i
			break
		}
	}
	fillEditor(n)
	refresh()
}

/* Both crews always have the same number of main members: the crew size */

const crewSize = () => Math.max(crews[1].main.length, crews[2].main.length)
const isBlank = (member) => MEMBER_FIELDS.every((field) => field === "stocks" || !member[field])

/**
 * Give both crews `size` main members. Growing adds blank members. Shrinking
 * takes away a blank member where there is one; otherwise the last member
 * steps down to the reserves, so nobody typed in is lost. The member playing
 * now always keeps their place.
 */
function setCrewSize(size) {
	readEditors()
	size = Math.min(Math.max(size, CREW_MIN), CREW_MAX)
	for (const n of [1, 2]) {
		const crew = crews[n]
		while (crew.main.length < size) {
			crew.main.push(blankMember(n))
		}
		while (crew.main.length > size) {
			const candidates = crew.main.map((m, i) => i).filter((i) => i !== crew.active)
			const blank = candidates.filter((i) => isBlank(crew.main[i])).pop()
			const i = blank ?? candidates.pop()
			const [member] = crew.main.splice(i, 1)
			if (blank === undefined) {
				crew.reserves.push(member)
			}
			if (i < crew.active) {
				crew.active--
			}
		}
		renderRoster(n)
		fillEditor(n)
	}
	refresh()
}

function changeCrewSize(delta) {
	setCrewSize(crewSize() + delta)
}

function addReserve(n) {
	readEditors()
	crews[n].reserves.push(blankMember(n))
	renderRoster(n)
	refresh()
	$(`#crew${n}-reserves .member:last-child .member__name`).trigger("focus")
}

/** A reserve is removed; a main member steps down to the reserves and leaves a blank place */
function removeMember(n, i, reserve) {
	readEditor(n)
	const crew = crews[n]
	if (reserve) {
		crew.reserves.splice(i, 1)
	} else {
		const member = crew.main[i]
		if (isBlank(member)) {
			return
		}
		crew.main[i] = blankMember(n, member.stocks)
		crew.reserves.push(member)
		fillEditor(n)
	}
	renderRoster(n)
	refresh()
}

/** Move reserve r into the crew's first empty place; they take that place's stocks */
function moveUp(n, r) {
	readEditor(n)
	const crew = crews[n]
	const m = crew.main.findIndex(isBlank)
	if (m < 0) {
		return
	}
	const [incoming] = crew.reserves.splice(r, 1)
	incoming.stocks = crew.main[m].stocks
	crew.main[m] = incoming
	renderRoster(n)
	fillEditor(n)
	refresh()
}

function swapCrews() {
	readEditors();
	[crews[1], crews[2]] = [crews[2], crews[1]]
	for (const field of ["entrant", "name"]) {
		const one = $(`#startgg-p1-${field}`).text()
		$(`#startgg-p1-${field}`).text($(`#startgg-p2-${field}`).text())
		$(`#startgg-p2-${field}`).text(one)
	}
	startggSwapped = !startggSwapped
	renderAll()
}

/**
 * Max stocks changed. Stepping up gives every member still in (stocks above 0) the added stocks;
 * stepping down leaves nobody with more than the new maximum.
 */
function changeMaxStocks(delta) {
	readEditors()
	const before = stocksPerPlayer()
	$("#stocks-per-player").text(Math.min(Math.max(before + delta, 2), 4))
	const max = stocksPerPlayer()
	for (const n of [1, 2]) {
		for (const member of [...crews[n].main, ...crews[n].reserves]) {
			member.stocks = member.stocks > 0 ? Math.min(member.stocks + Math.max(max - before, 0), max) : 0
		}
		$(`#p${n}-stocks-change`).attr("max", max).val(activeMember(n).stocks)
	}
	refresh()
}

function resetStocks() {
	readEditors()
	const stocks = stocksPerPlayer()
	for (const n of [1, 2]) {
		crews[n].main.forEach((m) => m.stocks = stocks)
		$(`#p${n}-stocks-change`).val(stocks)
	}
	refresh()
}

/* ---------- Editor helpers (used by autocomplete.js, the pickers and the database button) ---------- */

/**
 * Show a character in the editor's CSP
 * @param {String} player p1, p2
 */
function loadCharChange(player, character, colour) {
	if (!character) {
		return
	}
	if (!colour) {
		colour = defaultColour(character)
	}
	$(`#${player}-character-change`).attr({
		character, colour,
		src: `static/img/${GAME}/csp_icons/${character}/${colour}.png`
	})
}

function submitNewPlayer(index) {
	submitPlayer({
		"slug": $(`#p${index}-slug`).val(),
		"name": $(`#p${index}-name`).val().replace(" (L)", ""),
		"country": $(`#p${index}-flag`).val(),
		"pronouns": $(`#p${index}-pronouns`).val(),
		"character": $(`#p${index}-character-change`).attr("character"),
		"colour": $(`#p${index}-character-change`).attr("colour")
	})
}

/* ---------- Seats ---------- */
/* Each seat's index is the crew sitting there (1 or 2); it shows that crew's active member */

function renderSeats() {
	$(".seat").each((key, seat) => {
		const n = $(seat).attr("index") === "2" ? 2 : 1
		const member = activeMember(n)
		$(seat).attr("data-team", n)
		$(seat).find(".name").text(member.name || crews[n].name)
		const src = stockIcon(member)
		const $icon = $(seat).find(".stock-icon")
		if ($icon.attr("src") !== src) {
			$icon.attr("src", src)
		}
	})
}

function swapSeatSides() {
	const left = $("#p1-left-seat").attr("index")
	$("#p1-left-seat").attr("index", $("#p2-left-seat").attr("index"))
	$("#p2-left-seat").attr("index", left)
}

function resetSeats() {
	$("#p1-left-seat").attr("index", "1")
	$("#p2-left-seat").attr("index", "2")
}

/* ---------- start.gg ---------- */

/** For findStartGGSet: the two players playing now */
function currentPlayerSlugs() {
	readEditors()
	return [activeMember(1).slug, activeMember(2).slug]
}

// findStartGGSet calls this to mark Grand Final losers; crews don't use "(L)"
function fixLosers() { }

function showStartggSet({ entrant1, name1, entrant2, name2, round, setId }) {
	$("#startgg-p1-entrant").text(entrant1)
	$("#startgg-p1-name").text(name1)
	$("#startgg-p2-entrant").text(entrant2)
	$("#startgg-p2-name").text(name2)
	$("#startgg-set-round").text(round)
	$("#startgg-set-id").text(setId)
	$(".no-set").hide()
	$("#current-set-wrapper-info>.wrapper").show()
}

/**
 * up : direction of page (true/false)
 */
function showSets(up, showButtons) {
	const MAXPERPAGE = 5;
	$("#page-left").attr("onclick", `showSets(false, ${showButtons})`)
	$("#page-right").attr("onclick", `showSets(true, ${showButtons})`)
	const pages = Math.ceil(sets.length / MAXPERPAGE)
	setPage = up ? Math.min(setPage + 1, Math.max(pages, 1)) : Math.max(setPage - 1, 1)
	for (let x = 1; x <= MAXPERPAGE; x++) {
		const index = x + (setPage - 1) * MAXPERPAGE - 1
		const set = sets[index]
		if (!set) {
			$(`#set${x}`).css("display", "none")
			continue
		}
		$(`#set${x}`).css("display", "flex").attr("set-index", index)
		$(`#set${x}-name1`).text(sideName(set.player1))
		$(`#set${x}-name2`).text(sideName(set.player2))
		$(`#set${x}-round`).text(set.round)
	}
	$("#page-left").toggle(setPage > 1)
	$("#page-right").toggle(setPage < pages)
}

const sideName = (side) => side.teamName || side.data.map((p) => p.name).join(" / ")

function loadSet(x) {
	const set = sets[parseInt($(`#set${x}`).attr("set-index"))]
	if (!set) {
		return
	}
	const stocks = stocksPerPlayer()
	const toMember = (n) => (player) => {
		const member = {
			...blankMember(n, stocks),
			slug: player.slug,
			name: player.name,
			prefix: player.prefix,
			pronouns: player.pronouns,
			country: player.country ? fixCountry(player.country) : ""
		}
		const db = getPlayer(player.slug)
		if (db?.character) {
			member.character = db.character
			member.colour = db.colour || defaultColour(db.character)
		}
		return member
	}
	// The event sets the crew size; without one, the larger team does
	const size = Math.min(Math.max(
		set.rosterSize?.players || Math.max(set.player1.data.length, set.player2.data.length),
		CREW_MIN), CREW_MAX)
	for (const n of [1, 2]) {
		const side = set[`player${n}`]
		const main = side.data.map(toMember(n))
		// The team's start.gg alternates are its reserves, and anyone past the crew size joins them
		const reserves = (side.reserves || []).map(toMember(n))
		reserves.unshift(...main.splice(size))
		while (main.length < size) {
			main.push(blankMember(n, stocks))
		}
		crews[n] = { name: sideName(side), active: 0, main, reserves }
	}
	startggSwapped = false
	showStartggSet({
		entrant1: set.player1.entrantId, name1: sideName(set.player1),
		entrant2: set.player2.entrantId, name2: sideName(set.player2),
		round: set.round, setId: set.id
	})
	$("#tournament-change").val(set.tournament.replace(/[^a-z0-9 ]/gi, "-"))
	$("#round-change").val(set.round)
	renderAll()
	showTab("match")
}
