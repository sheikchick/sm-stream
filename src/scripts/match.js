/**
 * Shared by the match editors (Melee and Crews): OBS connection, scenes,
 * clips and the output badge, the narrow-screen tabs, the on-stream strip
 * and the Update button label. Pages define obsPort / obsPassword, `info`
 * (the data as last saved) and `pendingCount`, and load this first.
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
					$("#scenes").val(value["current-scene"])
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
