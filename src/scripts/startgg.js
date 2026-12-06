/**
 * STARTGG
 */

/* GET EVENTS IN TOURNAMENT (Melee Singles, Melee Doubles, ...) */
// button: the load button that was clicked, flashed red if the load fails.
// Resolves true when the tournament was found, false otherwise.
const getTournamentEvents = (tournamentSlug = "", button = null) => new Promise((resolve, reject) => {
	if (!tournamentSlug)
		tournamentSlug = extractSlug($("#tournament-slug").val())
	eventId = ""
	startggQuery(`
				query TournamentEvents($name:String!){
					tournament(slug:$name){
						id
						name
						images {
							type
							url
						}
						events{
							id
							name
						}
						streams {
							enabled
							id
							streamName
							streamSource
						}
					}
				}
			`, {
				name: tournamentSlug
			})
		.then((result) => {
			//clear up
			$("#streams").hide()
			$("#events").hide()
			$("#phases").hide()
			$("#phase-groups").hide()
			$("#get-sets").hide()
			if (result?.data?.tournament == null) {
				setTournamentImage(null)
				flashState(button, "err")
				resolve(false)
				return
			}
			//proceed
			//set image
			image = result.data.tournament.images.find((el) => {
				return el.type === "profile";
			})
			setTournamentImage(image?.url)
			tournamentName = result.data.tournament.name
			//add new events
			$("#events").empty()
			$("#events").append(new Option("Select...", 0));
			for (let event of result["data"]["tournament"]["events"]) {
				eventOption = new Option(event["name"], event["id"]);
				$("#events").append(eventOption);
			}
			$("#events").show()
			//set up live streams
			$("#startgg-streams").empty()
			$("#startgg-streams").append(new Option("Select stream...", 0));
			for (let livestream of result["data"]["tournament"]["streams"]) {
				livestreamOption = new Option(`${livestream["streamSource"].toLowerCase()}/${livestream["streamName"]}`, livestream["id"]);
				$("#startgg-streams").append(livestreamOption);
			}
			$("#startgg-streams").show()
			resolve(true)
		})
		.catch((error) => {
			console.error("getTournamentEvents:", error)
			flashState(button, "err")
			resolve(false)
		});
})

/* GET PHASES IN EVENT (Pools, Pro Bracket, ...) */
const getEventPhases = (eventId = "") => new Promise((resolve, reject) => {
	if (!eventId)
		eventId = $("#events :selected").val()
	startggQuery(`
				query EventPhases($id:ID!){
					event(id:$id){
						tournament {
							slug
						}
						phases{
						  	id
						  	name
						  	phaseGroups{
								nodes{
									id
									displayIdentifier
								}
							}
						}
					}
				}
			`, {
				id: eventId
			})
		.then((result) => {
			$("#streams").hide()
			$("#phases").hide()
			$("#phase-groups").hide()
			$("#get-sets").hide()
			if (result["data"]["event"]["phases"] == null) {
				$("#right-wrapper").css("display", "none")
				return
			}
			$("#phases").empty()
			$("#phases").append(new Option("Select...", 0));
			for (let phase of result["data"]["event"]["phases"]) {
				phaseOption = `<option value="${phase.id}" disabled>${phase.name}</option>`;
				$("#phases").append(phaseOption);
				for (let phaseGroup of phase.phaseGroups.nodes) {
					let phaseName = phase.name
					if (phase.phaseGroups.nodes.length > 1)
						phaseName += ` ${phaseGroup.displayIdentifier}`
					phaseGroupOption = `<option value="${phaseGroup.id}">&nbsp;&nbsp;${phaseName}</option>`;
					$("#phases").append(phaseGroupOption);
				}
				$("#phases").attr("tournament-slug", result["data"]["event"]["tournament"]["slug"])
				$("#phases").show()
			}
			resolve()
		});
})

/* GET PHASEGROUPS IN PHASE (Pool A1, Pool A2, ...) */
const getPhaseGroups = (phaseId = "") => new Promise((resolve, reject) => {
	if (!phaseId)
		phaseId = $("#phases :selected").val()
	startggQuery(`
				query PhaseGroups($id:ID!){
					phase(id:$id){
				  		name
				  		phaseGroups{
							nodes{
					  			id
					  			displayIdentifier
							}
				  		}
					}
			  	}
			`, {
				id: phaseId
			})
		.then((result) => {
			$("#streams").hide()
			$("#phase-groups").hide()
			$("#get-sets").hide()
			if (result["data"]["phase"]["phaseGroups"] == null) {
				$("#right-wrapper").css("display", "none")
				return
			}
			$("#phase-groups").empty()
			if (result["data"]["phase"]["phaseGroups"]["nodes"].length > 1) {
				$("#phase-groups").append(new Option("Select...", 0));
			}
			for (let pg of result["data"]["phase"]["phaseGroups"]["nodes"]) {
				pgOption = new Option(pg["displayIdentifier"], pg["id"]);
				$("#phase-groups").append(pgOption);
				$("#phase-groups").attr("tournament-slug", tournamentSlug)
			}
			if (result["data"]["phase"]["phaseGroups"]["nodes"].length > 1) {
				$("#phase-groups").show()
			} else {
				//for overloading - select the only available option and then hide the element for clarity
				$("#phase-groups").val($("#phase-groups option:first").val());
				$("#phase-groups").hide()
				showGetSets()
			}
			resolve()
		});
})

/*
	Entrant fields for a set's slots. A crews set returns about 100 objects
	with these (a singles set about 14), and start.gg refuses any request
	returning more than 1000, so set lists are fetched in pages (getSets).
	Reserves ("alternates") are matched to participants by id.
*/

// The event's team size (players and alternates per team), for Crews
const EVENT_ROSTER_FIELDS = `
	event {
		teamRosterSize {
			maxPlayers
			maxAlternates
		}
	}`

/** { players, alternates } from an event's teamRosterSize, or null when it has none (e.g. singles) */
const rosterSize = (event) => event?.teamRosterSize?.maxPlayers
	? { players: event.teamRosterSize.maxPlayers, alternates: event.teamRosterSize.maxAlternates || 0 }
	: null
const SET_SLOTS_FIELDS = `
	slots {
		entrant {
			id
			name
			team {
				members {
					isAlternate
					participant {
						id
					}
				}
			}
			participants {
				id
				prefix
				gamerTag
				user {
					discriminator
					genderPronoun
					location {
						country
					}
				}
			}
		}
	}`

const isComplexityError = (result) => result?.errors?.some((e) => /complexity is too high/i.test(e.message || ""))

/* GET AND LOAD SETS FROM THE STREAMQUEUE */
// A stream queue can't be paged; it is short enough in practice
function getStreamQueue(tournamentSlug, streamName) {
	tournamentSlug ? "" : tournamentSlug = $("#streams").attr("tournament-slug")
	streamName ? "" : streamName = $("#streams :selected").val()
	startggQuery(`
            query StreamQueueOnTournament($tourneySlug: String!) {
                tournament(slug: $tourneySlug) {
                    id
                    name
                    streamQueue {
                        stream {
                            streamSource
                            streamName
                        }
                        sets {
                            id
                            fullRoundText
							phaseGroup {
								bracketType
								displayIdentifier
								phase {
									name
									${EVENT_ROSTER_FIELDS}
								}
							}
							${SET_SLOTS_FIELDS}
                        }
                    }
                }
            }
			`, {
				tourneySlug: tournamentSlug
			})
		.then((result) => {
			const queue = result?.data?.tournament?.streamQueue?.find((element) => (element.stream.streamName === streamName))
			if (!queue) {
				throw new Error(result?.errors?.[0]?.message || "Stream queue not found")
			}
			sets = []
			for (let set of queue.sets) {
				let newSet = constructSetObject(set, setRound(set, set.phaseGroup), rosterSize(set.phaseGroup?.phase?.event))
				if (newSet !== null) {
					sets.push(newSet)
				}
			}
			setPage = 0;
			showSets(true, false);
		})
		.catch((error) => {
			console.error("getStreamQueue:", error)
			flashState("#load-sets", "err")
		});
}

/** Round robin sets are named after their pool, others by their round */
const setRound = (set, phaseGroup) => phaseGroup?.bracketType === "ROUND_ROBIN"
	? `${phaseGroup.phase.name} ${phaseGroup.displayIdentifier}`
	: set.fullRoundText

/* GET AND LOAD SETS FOR A GIVEN PHASEGROUP */
// Every page is fetched, so the list is complete. The page size starts at
// SETS_PER_PAGE and is halved whenever start.gg says a page is too big.
const SETS_PER_PAGE = 40
let getSetsToken = 0

async function getSets(stateArray, hideEmpty, showButtons) {
	const token = ++getSetsToken
	const button = $("#get-sets")
	const pgID = $("#phases :selected").val();
	const query = `
				query GetSets($pgID:ID!, $page:Int!, $perPage:Int!) {
					phaseGroup(id:$pgID) {
						bracketType
						displayIdentifier
						phase {
							name
							${EVENT_ROSTER_FIELDS}
						}
						sets(
							page: $page
							perPage: $perPage
							sortType: STANDARD
							filters: {
								hideEmpty: ${hideEmpty}
								state: ${stateArray}
							}
						) {
							pageInfo {
								totalPages
							}
							nodes {
								id
								fullRoundText
								${SET_SLOTS_FIELDS}
							}
						}
					}
				}
			`
	flashState(button, "busy", 0)
	try {
		let perPage = SETS_PER_PAGE
		let fetched = []
		let phaseGroup
		for (let page = 1, totalPages = 1; page <= totalPages;) {
			const result = await startggQuery(query, { pgID, page, perPage })
			if (token !== getSetsToken) {
				return // a newer Get sets replaced this one
			}
			if (isComplexityError(result) && perPage > 1) {
				// Too much for one request: start again with smaller pages
				perPage = Math.floor(perPage / 2)
				fetched = []
				page = 1
				continue
			}
			phaseGroup = result?.data?.phaseGroup
			if (!phaseGroup) {
				throw new Error(result?.errors?.[0]?.message || "Phase group not found")
			}
			fetched.push(...phaseGroup.sets.nodes)
			totalPages = phaseGroup.sets.pageInfo?.totalPages || 1
			page++
		}
		sets = fetched
			.map((set) => constructSetObject(set, setRound(set, phaseGroup), rosterSize(phaseGroup.phase?.event)))
			.filter((set) => set !== null)
		setPage = 0;
		showSets(true, showButtons);
		flashState(button, sets.length ? "" : "warn")
	} catch (error) {
		if (token !== getSetsToken) {
			return
		}
		console.error("getSets:", error)
		flashState(button, "err")
	}
}

function constructPlayer(participant) {
	return ({
		"slug": participant.user?.discriminator || "",
		"prefix": participant.prefix || "",
		"name": participant.gamerTag || "",
		"pronouns": participant.user?.genderPronoun || "",
		"country": participant.user?.location?.country || participant.contactInfo?.country || ""
	})
}

/** roster: the event's { players, alternates } per team (rosterSize()), or null */
function constructSetObject(set, matchRound, roster = null) {
	console.log(set)
	let valid = !set["slots"].some((slot) => {
		return !slot["entrant"]
	})
	if (valid) {
		//players
		let team1 = set["slots"][0]
		let team2 = set["slots"][1]

		// Split each entrant into players and reserves (start.gg "alternates", e.g. crew reserves)
		const splitEntrant = (entrant) => {
			let players = []
			let reserves = []
			for (let participant of entrant.participants) {
				let isAlternate = entrant.team?.members?.some((e) => {
					return e.isAlternate && e.participant?.id === participant.id
				})
				;(isAlternate ? reserves : players).push(constructPlayer(participant))
			}
			return [players, reserves]
		}
		let [p1Data, p1Reserves] = splitEntrant(team1.entrant)
		let [p2Data, p2Reserves] = splitEntrant(team2.entrant)

		let matchData = {
			"id": set["id"],
			"tournament": tournamentName,
			"round": matchRound,
			"rosterSize": roster,
			"player1": {
				"entrantId": team1["entrant"]["id"],
				"teamName": team1["entrant"]["name"],
				"data": p1Data,
				"reserves": p1Reserves
			},
			"player2": {
				"entrantId": team2["entrant"]["id"],
				"teamName": team2["entrant"]["name"],
				"data": p2Data,
				"reserves": p2Reserves
			}
		}
		console.log(matchData)
		return (matchData)
	}
	return null;
}

/* Submit first, if error try to update, if error give up */
// No client timeout: the server queues the request behind the rate limiter
// and sends it even if the page stops waiting, so wait for its answer
function submitStartggSet(setId, winnerId, gameData) {
	startggQuery(`
				mutation reportSet($setId: ID!, $winnerId: ID!, $gameData: [BracketSetGameDataInput]) {
					reportBracketSet(setId: $setId, winnerId: $winnerId, gameData: $gameData) {
						id
						state
					}
				}
			`, {
				"setId": setId,
				"winnerId": winnerId,
				"gameData": gameData
			})
		.then((result) => {
			if (typeof result.errors !== "undefined") {
				console.error(result.errors[0].message)
				console.error({ setId, winnerId, gameData })
				updateStartggSet(setId, winnerId, gameData)
			} else {
				$("#submit-startgg-set").css("background-color", "#55F76B");
				$("#submit-startgg-set").css("border-bottom", "3px solid #349641");
				$("#submit-startgg-set").text("Submitted ");
				$("#submit-startgg-set").append('<i class="fa-solid fa-thumbs-up"></i>')
				setTimeout(function () {
					$("#submit-startgg-set").css("background-color", "#FFF");
					$("#submit-startgg-set").css("border-bottom", "3px solid #AAA");
					$("#submit-startgg-set").text("Submit start.gg");
				}, 2000);
			}

		})
}

/* Definitely dont need 2 of these but im lazy and in a rush at the point of writing this */
function updateStartggSet(setId, winnerId, gameData) {
	startggQuery(`
				mutation updateSet($setId: ID!, $winnerId: ID!, $gameData: [BracketSetGameDataInput]) {
					updateBracketSet(setId: $setId, winnerId: $winnerId, gameData: $gameData) {
						id
						state
					}
				}
			`, {
				"setId": setId,
				"winnerId": winnerId,
				"gameData": gameData
			})
		.then((result) => {
			if (typeof result.errors !== "undefined") {
				console.error(result.errors[0].message)
				$("#submit-startgg-set").css("background-color", "#F56262");
				$("#submit-startgg-set").css("border-bottom", "3px solid #F53535");
				$("#submit-startgg-set").text("Error ");
				$("#submit-startgg-set").append('<i class="fa-solid fa-triangle-exclamation"></i>')
				setTimeout(function () {
					$("#submit-startgg-set").css("background-color", "#FFF");
					$("#submit-startgg-set").css("border-bottom", "3px solid #AAA");
					$("#submit-startgg-set").text("Submit start.gg");
				}, 2000);
			} else {
				$("#submit-startgg-set").css("background-color", "#55F76B");
				$("#submit-startgg-set").css("border-bottom", "3px solid #349641");
				$("#submit-startgg-set").text("Submitted ");
				$("#submit-startgg-set").append('<i class="fa-solid fa-thumbs-up"></i>')
				setTimeout(function () {
					$("#submit-startgg-set").css("background-color", "#FFF");
					$("#submit-startgg-set").css("border-bottom", "3px solid #AAA");
					$("#submit-startgg-set").text("Submit start.gg");
				}, 2000);
			}

		})
}

/**
 * Find the start.gg set of the players on the scoreboard and load it as the
 * current set. Asks start.gg for the first player's own sets in the selected
 * event (one small request, whatever the event's size) and picks the one
 * every player's slug is in.
 * @param {string} fullRoundTextFilter only take a set with this round, e.g. "Grand Final Reset"
 */
function findStartGGSet(fullRoundTextFilter = "") {
	const button = $("#startgg-find-set")
	const flash = (state, text) => {
		button.text(text)
		flashState(button, state)
		setTimeout(() => button.text("Find set"), 2000)
	}
	eventId = $("#events :selected").val()
	if (!eventId || eventId === "0") {
		console.log("Empty events - please select an event on start.gg (e.g. Melee Singles)")
		flash("warn", "No event")
		return
	}
	// A page can define currentPlayerSlugs() (Crews does); otherwise use the Melee page's fields
	playerSlugs = typeof currentPlayerSlugs === "function"
		? currentPlayerSlugs()
		: [$("#p1-slug").val(), $("#p2-slug").val()]
	if (isDoubles && typeof currentPlayerSlugs !== "function") {
		playerSlugs.push($("#p1d-slug").val())
		playerSlugs.push($("#p2d-slug").val())
	}
	if (playerSlugs.some((slug) => !slug)) {
		console.log("Every player needs a start.gg slug to find their set")
		flash("warn", "No slug")
		return
	}
	flashState(button, "busy", 0)
	startggQuery(`
				query PlayerEventSets($slug: String!, $eventId: ID!) {
					user(slug: $slug) {
						player {
							sets(
								page: 1,
								perPage: 50,
								filters: {
									eventIds: [$eventId],
									state: [1,2,4,5,6,7]
								}
							) {
								nodes {
									id
									fullRoundText
									slots {
										entrant {
											id
											participants {
												gamerTag
												user {
													discriminator
												}
											}
										}
									}
								}
							}
						}
					}
				}
			`, {
				slug: `user/${playerSlugs[0]}`,
				eventId: eventId
			})
		.then((result) => {
			if (result?.errors) {
				console.error("findStartGGSet:", result.errors[0]?.message)
				flash("err", "Error")
				return
			}
			//check every slug requested matches the player for a given set
			let foundSet = result?.data?.user?.player?.sets?.nodes?.find((set) => {
				if (fullRoundTextFilter && fullRoundTextFilter !== set.fullRoundText) {
					return false;
				}
				return playerSlugs.every((slug) => {
					return set.slots.some((slot) => {
						return slot.entrant?.participants?.some((participant) => {
							return slug === participant.user?.discriminator
						})
					})
				})
			})

			if (foundSet) {
				console.log("Set found", foundSet)
				//if #p2-slug is in slot[0], mark it as swapped for startgg (no need to check for doubles or other slots as should not be needed)
				startggSwapped = foundSet.slots[0].entrant.participants.some((participant) => {
					return playerSlugs[1] === participant.user?.discriminator
				})
				$("#startgg-p1-entrant").text(foundSet.slots[0].entrant.id)
				$("#startgg-p2-entrant").text(foundSet.slots[1].entrant.id)
				$("#startgg-set-id").text(foundSet.id)

				const entrantName = (slot) => slot.entrant.participants.map((p) => p.gamerTag).slice(0, 2).join(" / ")
				$("#startgg-p1-name").text(entrantName(foundSet.slots[0]))
				$("#startgg-p2-name").text(entrantName(foundSet.slots[1]))
				$("#startgg-set-round").text(foundSet.fullRoundText)
				$("#round-change").val(foundSet.fullRoundText)

				$(".no-set").hide()
				$("#current-set-wrapper-info>.wrapper").show()

				flash("ok", "Set found")
				// Fix " (L)"
				fixLosers(foundSet.fullRoundText)
			} else {
				console.log("No set found")
				flash("err", "Not found")
			}
		})
		.catch((error) => {
			console.error("findStartGGSet:", error)
			flash("err", "Error")
		})
}

function clearStartGGSet() {
	$("#startgg-p1-entrant").text("")
	$("#startgg-p1-name").text("")
	$("#startgg-p2-entrant").text("")
	$("#startgg-p2-name").text("")
	$("#startgg-set-round").text("")
	$("#startgg-set-id").text("")
	$("#current-set-wrapper-info>.wrapper").hide()
	$(".no-set").show()
}

function getSetProgress(setID) {
	startggQuery(`
				query GetSet($setID:ID!) {
					set(id:$setID) {
						state
						stream {
							enabled
							id
							streamName
							streamSource
						}
					}
				}
			`, {
				setID: setID
			})
		.then((result) => {
			switch (result.data.set.state) {
				case 1:
					//NOT STARTED - 1
					$("#startgg-status").text("Not started")
					$("#current-set-wrapper-status").css({ "background-color": "#68717a" })
					break
				case 2:
					//IN PROGRESS - 2
					$("#startgg-status").text("In progress")
					$("#current-set-wrapper-status").css({ "background-color": "#ff9900" })
					break
				case 3:
					//COMPLETED - 3
					$("#startgg-status").text("Completed")
					$("#current-set-wrapper-status").css({ "background-color": "#0d8225" })
					break
				case 6:
					//CALLED - 6
					$("#startgg-status").text("Called")
					$("#current-set-wrapper-status").css({ "background-color": "#b1a418" })
					break;
				default:
					$("#startgg-status").text(`Unk: ${result.data.set.state}`)
					$("#current-set-wrapper-status").css({ "background-color": "#68717a" })
			}
		});

}

async function loadInitialStartGG(info) {
	let setId = info.startgg.setId
	startggQuery(`
				query GetSet($setId: ID!) {
					set(id:$setId) {
						state
						stream {
							enabled
							id
							streamName
							streamSource
						}
						event {
							id
							tournament {
								slug
							}
						}
						phaseGroup {
							id
							phase {
								id
							}
						}
					}
				}
			`, {
				setId: setId
			})
		.then(async (result) => {
			$("#tournament-slug").val(result.data.set.event.tournament.slug.replace("tournament/", ""))
			await getTournamentEvents(result.data.set.event.tournament.slug.replace("tournament/", ""))
			$("#events").val(result.data.set.event.id)
			await getEventPhases(result.data.set.event.id)
			$("#phases").val(result.data.set.phaseGroup.id).change()
		});
}

/* MISC */

function getCountryInformation() {
	let tournamentSlug = $("#country-tournament").val()
	startggQuery(`
				query tournamentCountry($name:String!){
					tournament(slug: $name){
						participants(
							query:{
								page: 1,
								perPage: 500
							}
						){
							nodes {
								gamerTag
								contactInfo{
									country
								}
								user {
									location {
										country
									}
								}
							}
						}
					}
				}
			`, {
				name: tournamentSlug
			})
		.then((result) => {
			console.log(result)
			let countries = new Map()
			for (let participant of result.data.tournament.participants.nodes) {
				country = participant?.contactInfo?.country || participant?.user?.location?.country || "";
				if (!country) {
					console.log(participant)
				}
				value = countries.has(country) ? countries.get(country) + 1 : 1;
				countries.set(country, value)
			}
			var countriesSorted = new Map([...countries.entries()].sort((a, b) => b[1] - a[1]));
			console.log(countriesSorted)
			$("#country-info").text("")
			for (let [country, amount] of countriesSorted) {
				$("#country-info").append(`${amount} - ${country}<br>`)
			}
		});
}

// Shows the tournament's profile image, or hides the image when it has none
function setTournamentImage(url) {
	$("#tournament-image").attr("src", url || "").prop("hidden", !url)
}
