/*
	Config page: renders config.json as one panel per top-level section and
	saves it back to /write-config.

	Every setting is a string; "true"/"false" ones are shown as switches.
	Each input keeps its path in config.json (data-path), and saving rebuilds
	the whole object from the loaded copy so key order is kept.
*/

let savedSettings = null

// Header icon per top-level section; anything else gets a cog
const SECTION_ICONS = {
	"Web": '<i class="fa-solid fa-globe"></i>',
	"Slippi": '<span class="panel__icon panel__icon--slippi"></span>',
	"OBS": '<i class="fa-solid fa-video"></i>',
	"start.gg": '<span class="panel__icon panel__icon--startgg"></span>',
	"File Logging": '<i class="fa-solid fa-file-lines"></i>'
}

// Switches that only work with another one on: shown disabled while it's off (the
// server checks the same). Keyed by the dependent setting's path, as data-path holds it
const SETTING_REQUIRES = {
	[JSON.stringify(["start.gg", "Report games in progress"])]: ["start.gg", "Auto-submit sets"]
}

// Settings picked from a list instead of typed: value → label, keyed by path as data-path holds it.
// The server keeps the saved value to one of these (fixRealtimeType in config.js)
const SETTING_CHOICES = {
	[JSON.stringify(["Slippi", "Realtime Connection", "Type"])]: { dolphin: "Dolphin", console: "Console" }
}

// Settings → start.gg → Preferred stream: a channel URL, looked up by the server when saved.
// Shown under it: the channel the saved URL resolved to (/preferred-stream).
const PREFERRED_STREAM_PATH = JSON.stringify(["start.gg", "Preferred stream"])
const STREAM_ICONS = { TWITCH: "static/img/twitch.svg", YOUTUBE: "static/img/youtube.svg" }
let preferredStream = null

const isSection = (value) => value !== null && value !== undefined && value.constructor === Object
const isBoolean = (value) => value === "true" || value === "false"
const isShort = (key) => /\b(port|length)\b/i.test(key)
const isSecret = (key) => /password|api key/i.test(key)

$(document).ready(function () {
	$("#settings").on("submit", function (e) {
		e.preventDefault()
		submitChanges()
	})
	$("#settings").on("input change", "[data-path]", markPendingChanges)
	$("#settings").on("change", "input.switch", syncRequiredSettings)
	$("#settings").on("click", ".secret .btn", toggleSecret)
	$("#settings").on("input", "[data-path]", function () {
		if (this.dataset.path === PREFERRED_STREAM_PATH) {
			showPreferredStream()
		}
	})
	getSettings()
})

function getSettings() {
	$.ajax({
		type: "GET",
		url: "/config.json",
		dataType: "json",
		timeout: 5000,
		success: function (response) {
			savedSettings = response
			renderSettings(response)
			$.getJSON("/preferred-stream").done((stream) => {
				preferredStream = stream
				showPreferredStream()
			})
		},
		error: function (response) {
			$("#settings-panels").empty().append(
				$("<p class='settings__message'></p>").text("Couldn't load config.json. Is the server running?")
			)
			console.log(response)
		}
	})
}

function renderSettings(settings) {
	let inputCount = 0
	// The Player tablets panel (tablets.js) isn't a setting: kept, with its handlers, and put back last
	const $tablets = $("#tablets-panel").detach()
	const $panels = $("#settings-panels").empty()

	function fieldElement(key, value, path) {
		const id = "setting-" + inputCount++
		const choices = SETTING_CHOICES[JSON.stringify(path)]
		const $input = (choices
			? $("<select></select>").append(Object.entries(choices).map(([v, label]) => $("<option></option>").val(v).text(label)))
			: $("<input type='text' spellcheck='false'>"))
			.attr({ id, "data-path": JSON.stringify(path) })
			.val(value)
		const $field = $("<div class='field'></div>")
			.toggleClass("field--short", isShort(key))
			.append($("<label class='field__label'></label>").attr("for", id).text(key))
		if (isSecret(key)) {
			$input.attr("type", "password")
			const $show = $("<button type='button' class='btn btn--icon btn--sm' aria-label='Show'><i class='fa-solid fa-eye'></i></button>")
			$field.append($("<div class='secret'></div>").append($input, $show))
		} else {
			$field.append($input)
		}
		if (JSON.stringify(path) === PREFERRED_STREAM_PATH) {
			$input.attr("placeholder", "twitch.tv/… or youtube.com/@…")
			$field.addClass("preferred-stream").append(
				$("<div class='stream-channel' hidden></div>").append(
					$("<img class='stream-channel__icon' alt=''>"),
					$("<span class='stream-channel__name'></span>")
				),
				$("<p class='field__hint' hidden></p>")
			)
		}
		return $field
	}

	function toggleElement(key, value, path) {
		const $input = $("<input type='checkbox' class='switch'>")
			.attr("data-path", JSON.stringify(path))
			.prop("checked", value === "true")
		return $("<label class='toggle'></label>").append(
			$("<span class='toggle__label'></span>").text(key),
			$input
		)
	}

	// Fields first, then switches, then nested groups, so a setting never
	// looks like it belongs to the group above it
	function fillBody($body, obj, path) {
		const keys = Object.keys(obj)
		const fields = keys.filter(k => !isSection(obj[k]) && !isBoolean(obj[k]))
		const toggles = keys.filter(k => isBoolean(obj[k]))
		const groups = keys.filter(k => isSection(obj[k]))
		if (fields.length) {
			$body.append($("<div class='settings-fields'></div>").append(
				fields.map(k => fieldElement(k, obj[k], [...path, k]))
			))
		}
		if (toggles.length) {
			$body.append($("<div class='toggles'></div>").append(
				toggles.map(k => toggleElement(k, obj[k], [...path, k]))
			))
		}
		for (const k of groups) {
			const $group = $("<section class='settings-group'></section>")
				.append($("<h3 class='settings-group__title'></h3>").text(k))
			fillBody($group, obj[k], [...path, k])
			$body.append($group)
		}
	}

	for (const section of Object.keys(settings)) {
		if (!isSection(settings[section])) {
			continue
		}
		const $title = $("<h2 class='panel__title'></h2>")
			.append(SECTION_ICONS[section] || '<i class="fa-solid fa-gear"></i>')
			.append($("<span></span>").text(section))
		const $body = $("<div class='panel__body'></div>")
		fillBody($body, settings[section], [section])
		$panels.append(
			$("<section class='panel'></section>").append(
				$("<header class='panel__head'></header>").append($title),
				$body
			)
		)
	}
	$panels.append($tablets)
	syncRequiredSettings()
	markPendingChanges()
}

/** Disable each switch in SETTING_REQUIRES while the switch it needs is off. Its value is kept. */
function syncRequiredSettings() {
	for (const [path, required] of Object.entries(SETTING_REQUIRES)) {
		const $input = $("#settings [data-path]").filter(function () { return this.dataset.path === path })
		const $required = $("#settings [data-path]").filter(function () { return this.dataset.path === JSON.stringify(required) })
		const off = $required.length > 0 && !$required.prop("checked")
		$input.prop("disabled", off)
			.closest(".toggle").attr("title", off ? `Needs ${required[required.length - 1]}` : null)
	}
}

/**
 * Under Preferred stream: the saved channel (platform icon and name), or, while the URL is
 * being edited, that it's looked up on saving. error: why the last save refused the URL.
 */
function showPreferredStream(error = "") {
	const $field = $("#settings .preferred-stream")
	const $input = $field.find("[data-path]")
	const edited = $input.length > 0 && $input.val().trim() !== String(savedValue(JSON.parse(PREFERRED_STREAM_PATH)) ?? "")
	const shown = !edited && preferredStream && STREAM_ICONS[preferredStream.source] ? preferredStream : null
	$field.find(".stream-channel").prop("hidden", !shown).attr("title", shown?.url ?? null)
	if (shown) {
		$field.find(".stream-channel__icon").attr("src", STREAM_ICONS[shown.source])
		$field.find(".stream-channel__name").text(shown.label || "YouTube channel")
	}
	const hint = error || (edited && $input.val().trim() ? "The channel is looked up when you save" : "")
	$field.find(".field__hint").text(hint).toggleClass("field__hint--err", !!error).prop("hidden", !hint)
}

function inputValue(el) {
	return el.type === "checkbox" ? String(el.checked) : $(el).val()
}

function savedValue(path) {
	return path.reduce((obj, key) => obj?.[key], savedSettings)
}

function markPendingChanges() {
	let pending = 0
	$("#settings [data-path]").each(function () {
		const dirty = inputValue(this) !== String(savedValue(JSON.parse(this.dataset.path)) ?? "")
		$(this).toggleClass("is-dirty", dirty)
		if (dirty) {
			pending++
		}
	})
	$(".action-bar").attr("data-dirty", pending ? "" : null)
	const $button = $(".update")
	if ($button.attr("data-state")) {
		return // showing Saved / Error for a moment
	}
	$button.prop("disabled", !pending)
	$button.find(".update__label").text(
		pending ? `Save · ${pending} change${pending === 1 ? "" : "s"}` : "Save"
	)
}

// The whole config, as loaded, with the page's values written over it
function getSettingsObject() {
	const data = structuredClone(savedSettings)
	$("#settings [data-path]").each(function () {
		const path = JSON.parse(this.dataset.path)
		const parent = path.slice(0, -1).reduce((obj, key) => obj[key], data)
		parent[path[path.length - 1]] = inputValue(this)
	})
	return data
}

function submitChanges() {
	if (!savedSettings) {
		return
	}
	const data = getSettingsObject()
	const $button = $(".update")
	$button.prop("disabled", true)
	$.ajax({
		type: "POST",
		url: "/write-config",
		contentType: "application/json",
		data: JSON.stringify(data),
		timeout: 5000,
		success: function (response) {
			// The server may have changed the Preferred stream to the channel's own address
			savedSettings = response?.config ?? data
			$("#settings [data-path]").filter(function () { return this.dataset.path === PREFERRED_STREAM_PATH })
				.val(savedValue(JSON.parse(PREFERRED_STREAM_PATH)) ?? "")
			preferredStream = response?.preferredStream ?? null
			showPreferredStream()
			showResult("ok", "Saved", "fa-check")
		},
		error: function (response) {
			const refused = response.responseJSON?.error
			if (refused) {
				showPreferredStream(refused)
			}
			showResult("err", refused ? "Not saved" : "Not saved, try again", "fa-triangle-exclamation")
			console.log(response)
		}
	})
}

function showResult(state, label, icon) {
	const $button = $(".update").prop("disabled", false)
	flashState($button, state)
	$button.find("svg, i").first().replaceWith(`<i class="fa-solid ${icon}"></i>`)
	$button.find(".update__label").text(label)
	setTimeout(() => {
		$button.find("svg, i").first().replaceWith('<i class="fa-solid fa-floppy-disk"></i>')
		markPendingChanges()
	}, 2000)
}

function toggleSecret() {
	const $input = $(this).siblings("input")
	const show = $input.attr("type") === "password"
	$input.attr("type", show ? "text" : "password")
	$(this).attr("aria-label", show ? "Hide" : "Show")
		.find("svg, i").first().replaceWith(`<i class="fa-solid ${show ? "fa-eye-slash" : "fa-eye"}"></i>`)
}
