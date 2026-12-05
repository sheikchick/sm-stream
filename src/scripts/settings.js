$(document).ready(function(){
	getSettings();
});

function getSettings() {
	$.ajax({
		type: 'GET',
		url: "/config.json",
		data: {},
		success: function(response) {
			loadChanges(response)
			//do something
		},
		error: function(response) {
			console.log(response)
		},
		timeout: 5000
	})
}

function loadChanges(settings) {
	for(section in settings) {
		sectionDiv = new sectionElement(section, settings[section], 1)
		$("#left-wrapper").append(sectionDiv)
	}
	$("#left-wrapper").append("<button type='button' class='submit' onclick='submitChanges()'>Submit <i class='fa fa-arrow-up'></i></button>")
}

let inputCount = 0

// Layout contract with getSettingsObject: a section is a div whose child divs are
// its items/subsections; an item div's second child is its input.
function sectionElement(name, obj, depth) {
	let sectionDiv = $(`<div class='section d${depth}'></div>`).attr("id", name)
	sectionDiv.append($(`<span class='title section d${depth}'></span>`).text(name))
	// Plain fields first, then subsections, so a field never looks like it belongs
	// to the subsection rendered above it
	const keys = Object.keys(obj)
	const isSection = (k) => obj[k] !== null && obj[k].constructor == Object
	for(const item of keys.filter(k => !isSection(k))) {
		sectionDiv.append(itemElement(item, obj[item]))
	}
	for(const item of keys.filter(isSection)) {
		sectionDiv.append(sectionElement(item, obj[item], depth+1))
	}
	return sectionDiv
}

function itemElement(name, value) {
	const inputId = "setting-" + (inputCount++)
	let itemDiv = $("<div class='item'></div>").attr("id", name)
	itemDiv.append($("<label class='title item'></label>").attr("for", inputId).text(name))
	let input
	if(value === "true" || value === "false") {
		itemDiv.addClass("checkbox-item")
		input = $("<input type='checkbox' class='input checkbox'>").prop("checked", value === "true")
	} else {
		input = $("<input type='text' class='input'>").val(value)
	}
	itemDiv.append(input.attr("id", inputId))
	return itemDiv
}

function isObject(el) {
    return Object.prototype.toString.call(el) === '[object Object]';
}

function submitChanges(element) {
	let data = getSettingsObject("#left-wrapper")
	console.log(data)
	$.ajax({
		type: 'POST',
		url: "/write-config",
		data: data,
		success: function(response) {
			$(".submit").css("background-color", "#55F76B");
			$(".submit").css("border-bottom", "3px solid #349641");
			$(".submit").text("Submitted ");
			$(".submit").append('<i class="fa-solid fa-thumbs-up"></i>')
			setTimeout(function () {
				$(".submit").css("background-color", "#FFF");
				$(".submit").css("border-bottom", "3px solid #AAA");
				$(".submit").text("Submit ");
				$(".submit").append(`<i class='fa fa-arrow-up'></i>`)
			}, 2000);
			console.log(response)
		},
		error: function(response) {
			$(".submit").css("background-color", "#F56262");
			$(".submit").css("border-bottom", "3px solid #F53535");
			$(".submit").text("Error ");
			$(".submit").append('<i class="fa-solid fa-triangle-exclamation"></i>')
			setTimeout(function () {
				$(".submit").css("background-color", "#FFF");
				$(".submit").css("border-bottom", "3px solid #AAA");
				$(".submit").text("Submit ");
				$(".submit").append(`<i class='fa fa-arrow-up'></i>`)
			}, 2000);
			console.log(response)
		},
		timeout: 5000
	})
}

const containsDiv = (element) => {
	for(let x of element) {
		if($(x).is("div")) {
			return true
		}
	}
	return false;
}

function getSettingsObject(element) {
	let json = {}
	if (!containsDiv($(element).children())) {
		let el = $(element).children()[1]
		switch($(el).attr('type')) {
			case 'checkbox':
				return el.checked;
			default:
				return $(el).val();
		}
		
	}
	$(element).children("div").each((k,v) => {
		json[$(v).attr("id")] = getSettingsObject(v)
	})
	return json;
}