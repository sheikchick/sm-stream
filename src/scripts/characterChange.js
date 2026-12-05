var shown = false;

function swapCharacter(id, index = 0) {
	shown = true;
	$("#characterSelect").attr("imgId", id)
	$("#characterSelect").attr("index", index)
	for (i = 0; i <= 5; i++) {
		$(`#colour${i + 1}`).attr('src', `static/img/melee/stock_icons/empty.png`)
	}
	$("body").addClass("picker-open")
}


$("body").on("click", function (el) {
	if (!el.target.id.includes('character-change') && !$(el.target).hasClass("css-character")) {
		shown = false;
		$("body").removeClass("picker-open")
	}
});

$(".css-character").on("click", function (el) {
	$(".css-character").removeClass("is-selected")
	$(el.target).addClass("is-selected")
	$.ajax({
		type: 'GET',
		url: "/character/" + el.target.id,
		data: {},
		success: function (response) {
			for (i = 0; i <= 5; i++) {
				let img = ""
				if (i < response.colours.length) {
					img = `${el.target.id}/${response.colours[i]}.png`
					$(`#colour${i + 1}`).attr('character', el.target.id)
					$(`#colour${i + 1}`).attr('colour', response.colours[i])
					$(`#colour${i + 1}`).show()
				} else {
					img = "empty.png"
					$(`#colour${i + 1}`).attr('character', "")
					$(`#colour${i + 1}`).attr('colour', "")
					$(`#colour${i + 1}`).hide()
				}
				$(`#colour${i + 1}`).attr('src', `static/img/melee/stock_icons/${img}`)
			}
		},
		error: function (response) {
			console.log(response)
		},
		timeout: 5000
	})
});

$('.css-character').on('dragstart', function (event) { event.preventDefault(); });

$(".char-colour").on("click", function (el) {
	let iconType = "stock_icons"
	switch (window.location.pathname) {
		case "/database":
			iconType = "stock_icons"
			break;
		default:
			iconType = "csp_icons";
			break;

	}
	imgId = $("#characterSelect").attr("imgId")
	character = $(el.target).attr("character")
	colour = $(el.target).attr("colour")
	$(`#${imgId}`).attr("src", `static/img/melee/${iconType}/${character}/${colour}.png`)
	$(`#${imgId}`).attr("character", character)
	$(`#${imgId}`).attr("colour", colour)
	// Lets a page react to the new character (the Database page marks the row as edited)
	$(`#${imgId}`).trigger("characterchange")
});

$('.char-colour').on('dragstart', function (event) { event.preventDefault(); });