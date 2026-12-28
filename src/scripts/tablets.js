/*
	Settings page: Player tablets. Shows a pairing code for the sm-stream-players app and lists the
	paired tablets, with a button to remove each (routes in src/tablets.js).
*/

$(document).ready(function () {
	const $panel = $("#tablets-panel")
	let expiryTimer = null

	const when = (iso) => iso ? new Date(iso).toLocaleString([], { dateStyle: "medium", timeStyle: "short" }) : "never"

	function show({ tablets, pairing }) {
		clearInterval(expiryTimer)
		const $pairing = $panel.find(".tablets__pairing").prop("hidden", !pairing)
		$panel.find(".tablets__pair span").text(pairing ? "New code" : "Pair a tablet")
		if (pairing) {
			$pairing.find(".tablets__code").text(pairing.code)
			const tick = () => {
				const left = Math.round((Date.parse(pairing.expiresAt) - Date.now()) / 1000)
				if (left <= 0) {
					refresh()
					return
				}
				$pairing.find(".tablets__expiry").text(`Type it on the tablet within ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`)
			}
			tick()
			expiryTimer = setInterval(tick, 1000)
		}
		const $list = $panel.find(".tablets__list").empty()
		if (!tablets.length) {
			$list.append($("<li class='field__hint'></li>").text("No tablets paired."))
		}
		for (const tablet of tablets) {
			const $remove = $("<button type='button' class='btn btn--sm btn--ghost'>Remove</button>")
				.on("click", () => post("/tablets/remove", { id: tablet.id }, $remove))
			$list.append($("<li class='tablets__item'></li>").append(
				$("<span></span>").append(
					$("<span></span>").text(tablet.name),
					$("<span class='tablets__seen'></span>").text(`Paired ${when(tablet.pairedAt)} · last seen ${when(tablet.lastSeen)}`)
				),
				$remove
			))
		}
	}

	function refresh() {
		$.getJSON("/tablets").done(show)
	}

	function post(url, body, $button) {
		return fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body ?? {}) })
			.then((r) => {
				if (!r.ok) {
					throw new Error(`HTTP ${r.status}`)
				}
				return r.json()
			})
			.then((listing) => {
				show(listing)
			})
			.catch((e) => {
				console.error(e)
				flashState($button, "err")
			})
	}

	$panel.find(".tablets__pair").on("click", function () { post("/tablets/code", {}, $(this)) })
	$panel.find(".tablets__cancel").on("click", function () { post("/tablets/code/cancel", {}, $(this)) })
	refresh()
	// Picks up a tablet pairing while the code is shown
	setInterval(() => {
		if (!$panel.find(".tablets__pairing").prop("hidden")) {
			refresh()
		}
	}, 3000)
})
