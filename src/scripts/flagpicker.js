/*
	Searchable country picker, replacing the native flag <select>.

	Each <select class="flag"> stays in the page, hidden, as the source of
	truth: every existing .val(), .change() and :selected call keeps working.
	A button is placed after it that shows the flag and opens one shared
	popover with a search box. Needs flags.js (countries, COMMON_COUNTRIES,
	COUNTRY_ALIASES) and css/flagpicker.css.
*/

// Black flag: shown when no country is set, drawn by the same font as the flags
const FLAG_NONE = "\u{1F3F4}";
const flagByName = new Map(countries.map((c) => [c.name, c]));
const sortedCountries = [...countries].sort((a, b) => a.name.localeCompare(b.name, "en"));

let flagPop = null;
let flagPopSelect = null;
let flagPopButton = null;
let flagPopResults = [];
let flagPopActive = -1;

// Fills every flag select with the country list and adds its picker button
function populateFlags() {
	$("select.flag").each((i, select) => {
		$(select).empty();
		for (const c of sortedCountries) {
			$("<option>").val(c.name).text(c.name).appendTo(select);
		}
	});
	initFlagPickers();
}

function initFlagPickers() {
	$("select.flag").each((i, select) => {
		if ($(select).next(".flag-picker").length) {
			renderFlagPicker(select);
			return;
		}
		select.hidden = true;
		select.tabIndex = -1;
		const button = $(`<button type="button" class="flag-picker" aria-haspopup="dialog">
			<span class="flag-picker__emoji"></span><span class="flag-picker__chevron" aria-hidden="true"></span>
		</button>`);
		button.on("click", () => openFlagPop(select));
		button.on("keydown", (e) => {
			if (e.key === "ArrowDown") {
				e.preventDefault();
				openFlagPop(select);
			} else if (e.key.length === 1 && /\S/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
				// Start typing on the button to search straight away
				e.preventDefault();
				openFlagPop(select, e.key);
			}
		});
		$(select).after(button).on("change", () => renderFlagPicker(select));
		renderFlagPicker(select);
	});
}

function renderFlagPicker(select) {
	const button = $(select).next(".flag-picker");
	if (!button.length) {
		return;
	}
	const country = flagByName.get($(select).val());
	button.find(".flag-picker__emoji").text(country ? country.emoji : FLAG_NONE);
	button.toggleClass("is-empty", !country);
	button.attr({
		title: country ? country.name : "No country",
		"aria-label": "Country: " + (country ? country.name : "none"),
	});
	button.prop("disabled", select.disabled);
}

// Re-render a picker whenever code sets a flag select with .val(x), which
// doesn't fire a change event
(function hookFlagSelectVal() {
	const original = $.valHooks.select;
	$.valHooks.select = {
		get: original.get,
		set(elem, value) {
			const result = original.set(elem, value);
			if (elem.classList.contains("flag")) {
				renderFlagPicker(elem);
			}
			return result;
		},
	};
})();

/* ---------- Popover ---------- */

function buildFlagPop() {
	flagPop = $(`<div class="flag-pop" role="dialog" aria-label="Choose a country" hidden>
		<input type="search" class="flag-pop__search" role="combobox" aria-expanded="true"
			aria-controls="flag-pop-list" aria-autocomplete="list" placeholder="Search countries"
			autocomplete="off" spellcheck="false" inputmode="search">
		<ul class="flag-pop__list" id="flag-pop-list" role="listbox" aria-label="Countries"></ul>
	</div>`).appendTo("body");
	$('<div class="flag-pop-backdrop" hidden></div>').appendTo("body").on("click", () => closeFlagPop(false));

	const search = flagPop.find(".flag-pop__search");
	search.on("input", () => renderFlagList(search.val()));
	search.on("keydown", (e) => {
		switch (e.key) {
			case "ArrowDown":
				e.preventDefault();
				setFlagActive(flagPopActive + 1);
				break;
			case "ArrowUp":
				e.preventDefault();
				setFlagActive(flagPopActive - 1);
				break;
			case "PageDown":
				e.preventDefault();
				setFlagActive(flagPopActive + 8);
				break;
			case "PageUp":
				e.preventDefault();
				setFlagActive(flagPopActive - 8);
				break;
			case "Enter":
				e.preventDefault();
				if (flagPopResults[flagPopActive]) {
					chooseFlag(flagPopResults[flagPopActive].name);
				}
				break;
			case "Escape":
				e.preventDefault();
				closeFlagPop(true);
				break;
			case "Tab":
				closeFlagPop(false);
				break;
		}
	});

	const list = flagPop.find(".flag-pop__list");
	// mousedown so the search box keeps focus until the choice is made
	list.on("mousedown", "[role=option]", (e) => e.preventDefault());
	list.on("click", "[role=option]", (e) => chooseFlag(e.currentTarget.dataset.name));
	list.on("mousemove", "[role=option]", (e) => {
		const index = Number(e.currentTarget.dataset.index);
		if (index !== flagPopActive) {
			setFlagActive(index, false);
		}
	});

	// Close on a press outside, or when the page moves under a dropdown
	document.addEventListener("pointerdown", (e) => {
		if (!flagPop.prop("hidden") && !flagPop[0].contains(e.target) && !flagPopButton?.contains(e.target)
			&& !e.target.classList.contains("flag-pop-backdrop")) {
			closeFlagPop(false);
		}
	}, true);
	const closeIfAnchored = (e) => {
		if (!flagPop.prop("hidden") && !flagPop.hasClass("flag-pop--sheet") && !flagPop[0].contains(e.target)) {
			closeFlagPop(false);
		}
	};
	window.addEventListener("scroll", closeIfAnchored, true);
	window.addEventListener("resize", closeIfAnchored);
}

function openFlagPop(select, initialQuery = "") {
	if (select.disabled) {
		return;
	}
	if (!flagPop) {
		buildFlagPop();
	}
	if (flagPopSelect === select && !flagPop.prop("hidden")) {
		closeFlagPop(true);
		return;
	}
	flagPopSelect = select;
	flagPopButton = $(select).next(".flag-picker")[0];
	$(".flag-picker").removeAttr("aria-expanded");
	flagPopButton.setAttribute("aria-expanded", "true");

	const search = flagPop.find(".flag-pop__search");
	search.val(initialQuery);
	renderFlagList(initialQuery);
	flagPop.prop("hidden", false);
	positionFlagPop();
	search.trigger("focus");
}

function positionFlagPop() {
	const sheet = window.matchMedia("(max-width: 560px)").matches;
	flagPop.toggleClass("flag-pop--sheet", sheet);
	$(".flag-pop-backdrop").prop("hidden", !sheet);
	const style = flagPop[0].style;
	style.top = style.bottom = style.left = style.maxHeight = "";
	if (sheet) {
		return;
	}
	const margin = 8;
	const rect = flagPopButton.getBoundingClientRect();
	const width = flagPop.outerWidth();
	const left = Math.min(Math.max(margin, rect.left), window.innerWidth - width - margin);
	const below = window.innerHeight - rect.bottom - margin;
	const above = rect.top - margin;
	style.left = left + "px";
	if (below >= 260 || below >= above) {
		style.top = rect.bottom + 4 + "px";
		style.maxHeight = Math.min(400, below - 4) + "px";
	} else {
		style.bottom = window.innerHeight - rect.top + 4 + "px";
		style.maxHeight = Math.min(400, above - 4) + "px";
	}
}

function closeFlagPop(returnFocus) {
	if (!flagPop || flagPop.prop("hidden")) {
		return;
	}
	flagPop.prop("hidden", true);
	$(".flag-pop-backdrop").prop("hidden", true);
	flagPopButton?.removeAttribute("aria-expanded");
	if (returnFocus) {
		flagPopButton?.focus();
	}
	flagPopSelect = null;
}

function chooseFlag(name) {
	const select = flagPopSelect;
	closeFlagPop(true);
	if (select && $(select).val() !== name) {
		// A select may hold only its current country (the Database page's rows)
		if (![...select.options].some((o) => o.value === name)) {
			$("<option>").val(name).text(name).appendTo(select);
		}
		$(select).val(name).trigger("change");
	}
}

/* ---------- Search and list ---------- */

function foldText(text) {
	return text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
}

const flagSearchIndex = sortedCountries.map((c) => ({
	country: c,
	name: foldText(c.name),
	words: foldText(c.name).split(/[\s\-,()']+/).filter(Boolean),
	aliases: (COUNTRY_ALIASES[c.name] || []).map(foldText),
	code: c.code.toLowerCase(),
}));

// Lower is better; undefined means no match
function flagMatchRank(entry, query) {
	if (entry.aliases.includes(query)) return 0;
	if (entry.name.startsWith(query)) return 1;
	if (entry.words.some((w) => w.startsWith(query))) return 2;
	if (entry.aliases.some((a) => a.startsWith(query))) return 3;
	if (entry.code === query) return 4;
	if (entry.name.includes(query)) return 5;
	return undefined;
}

function renderFlagList(rawQuery) {
	const query = foldText(rawQuery || "");
	const list = flagPop.find(".flag-pop__list").empty();
	const current = $(flagPopSelect).val();
	let groups;

	if (query) {
		const matches = flagSearchIndex
			.map((entry) => ({ entry, rank: flagMatchRank(entry, query) }))
			.filter((m) => m.rank !== undefined)
			.sort((a, b) => a.rank - b.rank)
			.map((m) => m.entry.country);
		groups = [{ label: null, items: matches }];
	} else {
		groups = [
			{ label: "Common", items: COMMON_COUNTRIES.map((n) => flagByName.get(n)) },
			{ label: "All countries", items: sortedCountries },
		];
	}

	flagPopResults = [];
	const fragment = document.createDocumentFragment();
	for (const group of groups) {
		if (group.label) {
			const head = document.createElement("li");
			head.className = "flag-pop__group";
			head.setAttribute("role", "presentation");
			head.textContent = group.label;
			fragment.append(head);
		}
		for (const c of group.items) {
			const index = flagPopResults.length;
			flagPopResults.push(c);
			const li = document.createElement("li");
			li.id = "flag-opt-" + index;
			li.className = "flag-pop__option";
			li.setAttribute("role", "option");
			li.setAttribute("aria-selected", String(c.name === current));
			li.dataset.name = c.name;
			li.dataset.index = index;
			const emoji = document.createElement("span");
			emoji.className = "flag-pop__emoji";
			emoji.textContent = c.emoji;
			const name = document.createElement("span");
			name.textContent = c.name;
			li.append(emoji, name);
			fragment.append(li);
		}
	}
	if (!flagPopResults.length) {
		const empty = document.createElement("li");
		empty.className = "flag-pop__empty";
		empty.setAttribute("role", "presentation");
		empty.textContent = "No matches";
		fragment.append(empty);
	}
	list.append(fragment);

	// Start on the current country when browsing, the best match when searching
	const start = query ? 0 : Math.max(0, flagPopResults.findIndex((c) => c.name === current));
	setFlagActive(flagPopResults.length ? start : -1);
}

function setFlagActive(index, scroll = true) {
	const options = flagPop.find("[role=option]");
	const search = flagPop.find(".flag-pop__search");
	options.removeClass("is-active");
	if (!flagPopResults.length || index < 0) {
		flagPopActive = -1;
		search.removeAttr("aria-activedescendant");
		return;
	}
	flagPopActive = Math.min(Math.max(0, index), flagPopResults.length - 1);
	const option = options.eq(flagPopActive).addClass("is-active");
	search.attr("aria-activedescendant", option.attr("id"));
	if (scroll) {
		option[0].scrollIntoView({ block: "nearest" });
	}
}
