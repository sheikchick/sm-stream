function msToHHmmss(ms) {
	let seconds = parseInt(ms / 1000);

	const minutes = parseInt(seconds / 60);
	seconds = seconds % 60;

	const hours = parseInt(seconds / 3600);
	seconds = seconds % 3600;

	return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(ms % 1000).padStart(3, '0')}`;
};

function HHmmssToMs(input) {
	let raw = input.split(".")

	let hhmmss = raw[0].split(":")

	let ms = parseInt(raw[1])

	ms += parseInt(hhmmss[0]) * 60 * 60 * 1000
	ms += parseInt(hhmmss[1]) * 60 * 1000
	ms += parseInt(hhmmss[2]) * 1000

	return ms;
};

function extractSlug(slug) {
    try {
        if (!["http://", "https://"].some((word) => slug.startsWith(word))) {
            return (slug)
        }
        let splitUrl = slug.split("/")
        if (splitUrl[3] === "tournament") {
            return (splitUrl[4])
        } else {
            return (splitUrl[3])
        }
    } catch (e) {
        logging.outputError("Malformed tournament slug: '" + slug + "'")
        logging.outputError(e)
        return ("")
    }
}

/*
	Grand Final rounds, as start.gg names them or as typed by hand: "Grand Final(s)", "Grands",
	"GF", "GFs", and the reset as "... Reset", "GFR" or "GF2". src/util.js has the same regexes
	for the server: keep them in step.
*/
const GRAND_FINAL_REGEX = /\b(grand\s*finals?|grands|gfs?|gfr|gf2)\b/i
const GRAND_FINAL_RESET_REGEX = /\b(reset|gfr|gf2)\b/i

/** A Grand Final or its reset: the only rounds a team can be marked as from losers */
const isGrandFinalRound = (round) => GRAND_FINAL_REGEX.test(String(round ?? ""))

/** A Grand Final's reset, where both teams come from losers */
const isGrandFinalReset = (round) => isGrandFinalRound(round) && GRAND_FINAL_RESET_REGEX.test(String(round ?? ""))

function getDefaultIcon(character) {
	switch (character) {
		case "bowser":
		case "link":
		case "luigi":
		case "yoshi":
		case "younglink":
			return `${character}/green.png`
		case "iceclimbers":
		case "marth":
			return `${character}/blue.png`
		case "kirby":
		case "mario":
		case "ness":
		case "peach":
		case "samus":
			return `${character}/red.png`
		default:
			return `${character}/original.png`
	}
}

function getStageShort(stage) {
	switch (stage) {
		case "Yoshi's Story":
		case "Yoshis Story":
			return "YS"
		case "Fountain of Dreams":
			return "FoD"
		case "Pokemon Stadium":
		case "Pokémon Stadium":
			return "PS"
		case "Battlefield":
			return "BF"
		case "Final Destination":
			return "FD"
		case "Dream Land":
		case "Dream Land 64":
		case "Dream Land N64":
			return "DL"
		default:
			return "VS"
	}
}
/**
 * Show a temporary status on an element (button feedback) by setting
 * data-state, which the stylesheet colours. Clears itself after `ms`.
 * @param {jQuery|string} el element or selector
 * @param {"ok"|"err"|"warn"|"busy"|""} state
 * @param {number} [ms] 0 keeps the state until the next call
 */
function flashState(el, state, ms = 2000) {
	const $el = $(el)
	clearTimeout($el.data("flashTimer"))
	if (state) {
		$el.attr("data-state", state)
	} else {
		$el.removeAttr("data-state")
	}
	if (state && ms > 0) {
		$el.data("flashTimer", setTimeout(() => $el.removeAttr("data-state"), ms))
	}
}

/* start.gg: every request goes through the server (/startgg), which spaces
   them out to stay under start.gg's rate limit. Lower priority runs first. */
const STARTGG_PRIORITY_BULK = 7

/**
 * Send a GraphQL query or mutation to start.gg.
 * @returns {Promise<object>} the response; a failure the server couldn't get
 *   past comes back as `{ errors: [{ message }] }`, like start.gg's own errors
 */
function startggQuery(query, variables = {}, priority = 3, signal = undefined) {
	return fetch("/startgg", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ query, variables, priority }),
		signal,
	}).then((res) => res.json())
}
