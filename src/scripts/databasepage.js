/*
	Database page (/database): edit the player database and import players
	from chosen events of a start.gg tournament. The API calls it shares with the Melee page
	are in database.js.

	Every row keeps the player as loaded (data "original"); an edited field
	gets .is-dirty and the Save bar sends every edited row.
*/

const SCOPE_KEY = "database-scope"
const IMPORT_BATCH = 20

let importPlayers = []
let importSlug = ""
// Players of each event already fetched (event id -> promise), and a
// counter so an older, slower load can't overwrite a newer one
const importEventPlayers = new Map()
let importToken = 0

$(document).ready(function () {
	const scope = localStorage.getItem(SCOPE_KEY) === "all" ? "all" : "filter"
	$("#player-scope").val(scope).on("change", changeScope)
	$("#player-search").on("input", applySearch)

	$("#player-rows")
		.on("input", "input[data-field]", (e) => markRow($(e.target).closest(".player-row")))
		.on("change", "select.flag", (e) => markRow($(e.target).closest(".player-row")))
		.on("characterchange", ".player__character", (e) => markRow($(e.target).closest(".player-row")))
		.on("click", ".player__character", (e) => swapCharacter(e.currentTarget.id))
		.on("keydown", ".player__character", (e) => {
			if (e.key === "Enter" || e.key === " ") {
				e.preventDefault()
				swapCharacter(e.currentTarget.id)
			}
		})
		.on("click", ".player__delete", (e) => deletePlayer($(e.currentTarget)))

	$("#save-players").on("click", saveAll)
	$("#import-load").on("submit", (e) => {
		e.preventDefault()
		loadImport()
	})
	$("#import-events").on("change", "input", loadImportPlayers)
	$("#import-add").on("click", addImport)
	$("#import-filter").on("click", saveImportFilter)

	window.addEventListener("beforeunload", (e) => {
		if (dirtyRows().length) {
			e.preventDefault()
			e.returnValue = ""
		}
	})

	loadPlayers()
})

/* ---------- Player table ---------- */

function loadPlayers() {
	const full = $("#player-scope").val() === "all"
	$("#players-empty").text("Loading players…").prop("hidden", false)
	$.ajax({
		type: 'POST',
		url: "/database.db",
		data: full ? { full: true } : {},
		timeout: 10000
	})
		.done((response) => renderPlayers(response))
		.fail((response) => {
			console.log(response)
			$("#player-rows").empty()
			$("#players-empty").text("Couldn't load the database.").prop("hidden", false)
			updateCount()
		})
}

function changeScope() {
	if (dirtyRows().length && !confirm("Discard your unsaved edits?")) {
		$("#player-scope").val($("#player-scope").val() === "all" ? "filter" : "all")
		return
	}
	localStorage.setItem(SCOPE_KEY, $("#player-scope").val())
	loadPlayers()
}

function renderPlayers(players) {
	players.sort((a, b) => String(a.name).localeCompare(String(b.name), "en", { sensitivity: "base" }))
	const rows = players.map((player, i) => buildRow(normalisePlayer(player), i))
	$("#player-rows").empty().append(rows)
	initFlagPickers()
	updateSaveBar()
	applySearch()
}

function normalisePlayer(player) {
	return {
		slug: String(player.slug || ""),
		prefix: String(player.prefix || ""),
		name: String(player.name || ""),
		country: dbCountry(player.country),
		pronouns: String(player.pronouns || ""),
		character: player.character || "",
		colour: player.colour || ""
	}
}

// start.gg's spelling of a stored country. One we can't match is kept as it
// is rather than replaced (fixCountry() falls back to the United Kingdom)
function dbCountry(country) {
	country = String(country || "").trim()
	if (!country) {
		return ""
	}
	const fixed = fixCountry(country)
	if (fixed !== "United Kingdom") {
		return fixed
	}
	const ukNames = ["united kingdom", ...COUNTRY_ALIASES["United Kingdom"].map((a) => a.toLowerCase())]
	return ukNames.includes(country.toLowerCase()) ? fixed : country
}

function characterIcon(character, colour) {
	const icon = character
		? colour ? `${character}/${colour}.png` : getDefaultIcon(character)
		: "smash.png"
	return `/static/img/melee/stock_icons/${icon}`
}

function buildRow(player, index) {
	const row = $('<div class="player-row" role="row">').data("original", player)
	const name = player.name || player.slug
	row.attr("title", player.slug ? `start.gg: ${player.slug}` : "")

	const character = $('<img class="player__character" role="button" tabindex="0" alt="">')
		.attr({
			id: `character-change${index}`,
			src: characterIcon(player.character, player.colour),
			character: player.character,
			colour: player.colour,
			title: "Character",
			"aria-label": `Character for ${name}`
		})

	const slug = $('<span class="player__slug" role="cell">').text(player.slug)
	const field = (key, label) => $('<input type="text" spellcheck="false" autocomplete="off">')
		.addClass(`player__${key}`)
		.attr({ "data-field": key, "aria-label": `${label} for ${name}` })
		.val(player[key])

	const flag = $('<select class="flag" data-field="country">').attr("aria-label", `Country for ${name}`)
	if (player.country) {
		$("<option>").val(player.country).text(player.country).appendTo(flag)
		flag.val(player.country)
	}

	const remove = $(`<button type="button" class="btn btn--icon btn--sm btn--ghost player__delete">
		<i class="fa-solid fa-trash"></i></button>`)
		.attr({ title: "Delete", "aria-label": `Delete ${name}` })

	return row.append(
		$('<span role="cell">').append(character),
		slug,
		$('<span role="cell">').append(field("prefix", "Prefix")),
		$('<span role="cell">').append(field("name", "Name")),
		$('<span class="player__flag" role="cell">').append(flag),
		$('<span role="cell">').append(field("pronouns", "Pronouns")),
		$('<span role="cell">').append(remove)
	)
}

function readRow(row) {
	const character = row.find(".player__character")
	return {
		slug: row.data("original").slug,
		prefix: row.find("[data-field=prefix]").val(),
		name: row.find("[data-field=name]").val(),
		country: row.find("select.flag").val() || "",
		pronouns: row.find("[data-field=pronouns]").val(),
		character: character.attr("character") || "",
		colour: character.attr("colour") || ""
	}
}

function markRow(row) {
	const original = row.data("original")
	const current = readRow(row)
	let dirty = false
	for (const key of ["prefix", "name", "pronouns"]) {
		const changed = current[key] !== original[key]
		row.find(`[data-field=${key}]`).toggleClass("is-dirty", changed)
		dirty ||= changed
	}
	const countryChanged = current.country !== original.country
	row.find("select.flag").toggleClass("is-dirty", countryChanged)
	const characterChanged = current.character !== original.character || current.colour !== original.colour
	row.find(".player__character").toggleClass("is-dirty", characterChanged)
	dirty ||= countryChanged || characterChanged
	row.toggleClass("is-edited", dirty)
	updateSaveBar()
}

function dirtyRows() {
	return $("#player-rows > .player-row.is-edited").toArray().map((el) => $(el))
}

function updateSaveBar() {
	const count = dirtyRows().length
	const button = $("#save-players")
	if (!button.attr("data-state")) {
		button.prop("disabled", count === 0)
	}
	button.find(".update__label").text(count ? `Save ${count} ${count === 1 ? "player" : "players"}` : "Save")
	$(".action-bar").attr("data-dirty", count ? "" : null)
}

function saveAll() {
	const rows = dirtyRows()
	if (!rows.length) {
		return
	}
	const button = $("#save-players")
	flashState(button, "busy", 0)
	button.prop("disabled", true)
	Promise.allSettled(rows.map((row) => {
		const player = readRow(row)
		return Promise.resolve(submitPlayer(player)).then(() => {
			row.data("original", player)
			markRow(row)
		})
	})).then((results) => {
		const failed = results.filter((r) => r.status === "rejected").length
		flashState(button, failed ? "err" : "ok")
		if (failed) {
			button.find(".update__label").text(`${failed} not saved`)
		}
		setTimeout(updateSaveBar, 2050)
	})
}

function deletePlayer(button) {
	// The first click arms the button, a second one within 3s deletes
	if (button.attr("data-state") !== "warn") {
		flashState(button, "warn", 3000)
		button.attr("title", "Click again to delete")
		setTimeout(() => button.attr("title", "Delete"), 3000)
		return
	}
	const row = button.closest(".player-row")
	flashState(button, "busy", 0)
	$.ajax({
		type: 'POST',
		url: "/deletePlayer",
		data: { player: row.data("original") },
		timeout: 5000
	})
		.done(() => {
			row.remove()
			updateSaveBar()
			applySearch()
		})
		.fail((response) => {
			console.log(response)
			flashState(button, "err")
		})
}

function applySearch() {
	const query = $("#player-search").val().trim().toLowerCase()
	let shown = 0
	const rows = $("#player-rows > .player-row")
	rows.each((i, el) => {
		const row = $(el)
		const player = readRow(row)
		const match = !query || [player.prefix, player.name, player.slug].some((v) => v.toLowerCase().includes(query))
		el.hidden = !match
		shown += match ? 1 : 0
	})
	let empty = ""
	if (!rows.length) {
		empty = $("#player-scope").val() === "all"
			? "No players in the database yet. Import some from start.gg."
			: "No players in the active filter. Show all players, or import a tournament."
	} else if (!shown) {
		empty = "No players match your search."
	}
	$("#players-empty").text(empty).prop("hidden", !empty)
	updateCount(shown, rows.length)
}

function updateCount(shown = 0, total = 0) {
	$("#player-count").text(shown === total ? `${total}` : `${shown} of ${total}`)
}

/* ---------- start.gg import ---------- */

function setImportStatus(text) {
	$("#import-status").text(text)
}

// Step 1: the tournament's events, any game, to choose from
function loadImport() {
	const button = $("#import-load-button")
	const slug = extractSlug($("#tournament-slug").val().trim())
	if (!slug) {
		flashState(button, "err")
		setImportStatus("Enter a tournament slug or its start.gg URL.")
		return
	}
	importToken++
	importSlug = ""
	importEventPlayers.clear()
	importPlayers = []
	renderImportEvents([])
	renderImportList()
	flashState(button, "busy", 0)
	setImportStatus("Loading events…")
	getTournamentEventList(slug)
		.then((tournament) => {
			importSlug = slug
			flashState(button, "ok")
			renderImportEvents(tournament.events)
			if (!tournament.events.length) {
				setImportStatus(`start.gg lists no events for ${tournament.name}.`)
			} else if (tournament.events.length === 1) {
				// Nothing to choose: load its players straight away
				$("#import-events input").prop("checked", true)
				loadImportPlayers()
			} else {
				setImportStatus(`${tournament.name}: choose the events to import players from.`)
			}
		})
		.catch((e) => {
			console.log(e)
			flashState(button, "err")
			setImportStatus(`Couldn't load ${slug}: ${e.message || "start.gg didn't answer"}.`)
		})
}

function renderImportEvents(events) {
	const list = $("#import-event-list").empty()
	// Biggest first: start.gg's order is arbitrary and the main events are what you usually want
	for (const event of [...events].sort((a, b) => b.entrants - a.entrants)) {
		const detail = [event.game, `${event.entrants} ${event.entrants === 1 ? "entrant" : "entrants"}`]
			.filter(Boolean).join(" · ")
		list.append($('<label class="import__event">').append(
			$('<input type="checkbox">').val(event.id),
			$('<span class="import__event-text">').append(
				$('<span class="import__event-name">').text(event.name),
				$('<span class="import__event-detail">').text(detail)
			)
		))
	}
	$("#import-events").prop("hidden", !events.length)
}

// Step 2: the players of the chosen events, without duplicates (a player
// can enter singles and doubles). Each event is fetched once per load
function loadImportPlayers() {
	const ids = $("#import-events input:checked").toArray().map((el) => el.value)
	const token = ++importToken
	if (!ids.length) {
		importPlayers = []
		renderImportList()
		setImportStatus("Choose the events to import players from.")
		return
	}
	setImportStatus("Loading players…")
	$("#import-add, #import-filter").prop("disabled", true)
	// Pages loaded / total of the events being fetched. start.gg's rate limit
	// spaces requests out, so a big tournament takes minutes: show it moving
	const progress = new Map()
	const onPage = (id) => (page, total) => {
		progress.set(id, { page, total })
		if (token !== importToken) {
			return
		}
		let done = 0
		let all = 0
		for (const p of progress.values()) {
			done += p.page
			all += p.total
		}
		setImportStatus(`Loading players… page ${done} of ${all}`)
	}
	Promise.all(ids.map((id) => {
		if (!importEventPlayers.has(id)) {
			const request = getEventPlayers(id, onPage(id))
			request.catch(() => importEventPlayers.delete(id))
			importEventPlayers.set(id, request)
		}
		return importEventPlayers.get(id)
	}))
		.then((lists) => {
			if (token !== importToken) {
				return
			}
			const bySlug = new Map()
			for (const player of lists.flat()) {
				if (!bySlug.has(player.slug)) {
					bySlug.set(player.slug, player)
				}
			}
			importPlayers = [...bySlug.values()]
				.sort((a, b) => a.name.localeCompare(b.name, "en", { sensitivity: "base" }))
			const events = `${ids.length} ${ids.length === 1 ? "event" : "events"}`
			setImportStatus(`Found ${importPlayers.length} players in ${events}.`)
			renderImportList()
		})
		.catch((e) => {
			if (token !== importToken) {
				return
			}
			console.log(e)
			importPlayers = []
			renderImportList()
			setImportStatus(`Couldn't load the players: ${e.message || "start.gg didn't answer"}.`)
		})
}

function renderImportList() {
	const list = $("#import-list").empty()
	for (const player of importPlayers) {
		const item = $("<li>")
		if (player.prefix) {
			item.append($('<span class="import__prefix">').text(player.prefix + " | "))
		}
		list.append(item.append(document.createTextNode(player.name)))
	}
	list.prop("hidden", !importPlayers.length)
	$("#import-add, #import-filter").prop("disabled", !importPlayers.length)
	$("#import-filter").attr("title", importPlayers.length
		? `Only show these ${importPlayers.length} players here and in Melee autocomplete`
		: "Only show these players here and in Melee autocomplete")
}

function addImport() {
	const button = $("#import-add")
	const players = importPlayers
	let done = 0
	flashState(button, "busy", 0)
	setImportStatus(`Adding ${players.length} players…`)
	const batches = []
	for (let i = 0; i < players.length; i += IMPORT_BATCH) {
		const batch = players.slice(i, i + IMPORT_BATCH)
		batches.push(Promise.resolve($.ajax({
			type: 'POST',
			url: "/updatePlayers",
			data: { players: batch },
			timeout: 30000
		})).then(() => {
			done += batch.length
			setImportStatus(`Adding players: ${done}/${players.length}`)
		}))
	}
	Promise.allSettled(batches).then((results) => {
		const failed = results.some((r) => r.status === "rejected")
		flashState(button, failed ? "err" : "ok")
		setImportStatus(failed
			? `Added or updated ${done} of ${players.length} players. The rest failed, see the log.`
			: `Added or updated all ${players.length} players.`)
		reloadUnlessEdited()
	})
}

function saveImportFilter() {
	const button = $("#import-filter")
	flashState(button, "busy", 0)
	$.ajax({
		type: 'POST',
		url: "/saveFilter",
		data: {
			players: importPlayers.map((player) => player.slug),
			slug: importSlug
		},
		timeout: 5000
	})
		.done(() => {
			flashState(button, "ok")
			setImportStatus(`Saved the filter "${importSlug}": only these ${importPlayers.length} players are shown.`)
			if ($("#player-scope").val() === "filter") {
				reloadUnlessEdited()
			}
		})
		.fail((response) => {
			console.log(response)
			flashState(button, "err")
			setImportStatus(`Couldn't save the filter: ${response.responseText || "the server didn't answer"}.`)
		})
}

// Reload the table to show imported players, but never drop unsaved edits
function reloadUnlessEdited() {
	if (dirtyRows().length) {
		setImportStatus($("#import-status").text() + " Save your edits, then reload the page to see them.")
	} else {
		loadPlayers()
	}
}
