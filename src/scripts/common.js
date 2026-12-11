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

/**
 * A dialog over the darkened page offering a few choices, each a card that can show what it leads
 * to. Esc, a click on the darkened page and the `cancel` choice close it without onChoose.
 * @param {object} options
 * @param {string} options.title
 * @param {string} [options.text]  a line under the title
 * @param {{value: string, label: string, body?: (string|Node|jQuery), note?: string, cancel?: boolean}[]} options.choices
 *   `body` shows what the choice leads to (text, or elements) and `note` a warning under it. The
 *   cancel choice has focus when the dialog opens.
 * @param {(value: string) => Promise<string|void>} [options.onChoose]  runs for any other choice,
 *   with that choice shown as busy. Resolving closes the dialog, or, with a string, shows it as a
 *   notice to close; rejecting shows the error and lets a choice be made again.
 * @returns {Promise<string>} the choice made (the cancel choice's value on Esc or a click outside)
 */
function openChoiceDialog({ title, text, choices, onChoose }) {
	return new Promise((resolve) => {
		const opener = document.activeElement
		const cancelChoice = choices.find((choice) => choice.cancel)
		const titleId = `dialog-title-${Date.now()}`
		const $backdrop = $('<div class="dialog-backdrop"></div>')
		const $dialog = $('<div class="dialog" role="dialog" aria-modal="true"></div>')
			.attr("aria-labelledby", titleId).appendTo($backdrop)
		$('<h2 class="dialog__title"></h2>').attr("id", titleId).text(title).appendTo($dialog)
		if (text) {
			$('<p class="dialog__text"></p>').text(text).appendTo($dialog)
		}
		const $choices = $('<div class="dialog__choices"></div>').appendTo($dialog)
		const $message = $('<p class="dialog__message" role="alert" hidden></p>').appendTo($dialog)
		const $footer = $('<div class="dialog__footer" hidden></div>').appendTo($dialog)
		const $close = $('<button type="button" class="btn">Close</button>').appendTo($footer)

		// Everything else on the page can't be clicked or tabbed to while it's open
		const $others = $("body").children().filter((_, el) => !el.inert)
		let busy = false
		let chosen = cancelChoice?.value
		const close = () => {
			$(document).off("keydown.choiceDialog")
			$others.each((_, el) => { el.inert = false })
			$backdrop.remove()
			opener?.focus?.()
			resolve(chosen)
		}

		const choose = async (choice, $card) => {
			if (busy) {
				return
			}
			chosen = choice.value
			if (choice.cancel || !onChoose) {
				close()
				return
			}
			busy = true
			$message.prop("hidden", true)
			$choices.children().prop("disabled", true)
			flashState($card, "busy", 0)
			try {
				const notice = await onChoose(choice.value)
				if (!notice) {
					close()
					return
				}
				$choices.prop("hidden", true)
				$message.removeAttr("data-tone").text(notice).prop("hidden", false)
				$footer.prop("hidden", false)
				$close.trigger("focus")
			} catch (error) {
				chosen = cancelChoice?.value
				$message.attr("data-tone", "err").text(error?.message || String(error)).prop("hidden", false)
				$choices.children().prop("disabled", false)
				flashState($card, "")
				$card.trigger("focus")
			}
			busy = false
		}

		for (const choice of choices) {
			const $card = $('<button type="button" class="dialog__choice"></button>').appendTo($choices)
			$('<span class="dialog__choice-label"></span>').text(choice.label).appendTo($card)
			if (choice.body) {
				$('<span class="dialog__choice-body"></span>')
					.append(typeof choice.body === "string" ? document.createTextNode(choice.body) : choice.body)
					.appendTo($card)
			}
			if (choice.note) {
				$('<span class="dialog__choice-note"></span>').text(choice.note).appendTo($card)
			}
			$card.on("click", () => choose(choice, $card))
		}
		$close.on("click", close)
		$backdrop.on("click", (e) => {
			if (e.target === e.currentTarget && !busy) {
				close()
			}
		})
		$(document).on("keydown.choiceDialog", (e) => {
			if (e.key === "Escape" && !busy) {
				e.preventDefault()
				close()
			}
		})

		$others.each((_, el) => { el.inert = true })
		$backdrop.appendTo("body")
		const focusIndex = Math.max(0, choices.indexOf(cancelChoice))
		$choices.children().eq(focusIndex).trigger("focus")
	})
}
