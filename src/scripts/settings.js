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
	const $panels = $("#settings-panels").empty()

	function fieldElement(key, value, path) {
		const id = "setting-" + inputCount++
		const $input = $("<input type='text' spellcheck='false'>")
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
		success: function () {
			savedSettings = data
			showResult("ok", "Saved", "fa-check")
		},
		error: function (response) {
			showResult("err", "Not saved, try again", "fa-triangle-exclamation")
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
