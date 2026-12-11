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
			$("#get-sets").hide()
			if (result?.data?.tournament == null) {
				setTournamentImage(null)
				showTournamentStreams(null)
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
			showTournamentStreams(result.data.tournament.id)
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
// The stream queue is read straight from the tournament, not from start.gg's
// lagging set search (see fetchPhaseGroupSets), so it is always current.
// button: the load button that was clicked. Flashes red if the tournament
// can't be loaded, orange if it has no stream queue.
function getStreamQueues(button = null) {
	const tournamentSlug = extractSlug($("#tournament-slug").val())
	startggQuery(`
				query StreamQueueStreams($tourneySlug: String!) {
					tournament(slug: $tourneySlug) {
						id
						name
						images {
							type
							url
						}
						streamQueue {
							stream {
								streamSource
								streamName
							}
						}
					}
				}
			`, {
				tourneySlug: tournamentSlug
			})
		.then((result) => {
			$("#streams").hide().empty()
			$("#events").hide()
			$("#phases").hide()
			$("#get-sets").hide()
			if (result?.data?.tournament == null) {
				setTournamentImage(null)
				showTournamentStreams(null)
				flashState(button, "err")
				return
			}
			const image = result.data.tournament.images?.find((el) => el.type === "profile")
			setTournamentImage(image?.url)
			showTournamentStreams(result.data.tournament.id)
			tournamentName = result.data.tournament.name
			const streamQueue = result.data.tournament.streamQueue || []
			if (streamQueue.length === 0) {
				flashState(button, "warn")
			} else if (streamQueue.length === 1) {
				getStreamQueue(tournamentSlug, streamQueue[0].stream.streamName)
			} else {
				$("#streams").append(new Option("Select...", 0))
				for (const { stream } of streamQueue) {
					$("#streams").append(new Option(stream.streamName, stream.streamName))
				}
				$("#streams").attr("tournament-slug", tournamentSlug).show()
			}
		})
		.catch((error) => {
			console.error("getStreamQueues:", error)
			flashState(button, "err")
		});
}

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

/*
	Every set in a phase group, as it is now.

	start.gg answers a filtered set list (state, hideEmpty, entrantIds) from a
	search index that lags about a minute behind reports: a set just filled in
	by a report is missing, a finished one is still listed, and a reset can hide
	a set that is being played. Each listed set's own fields (state, slots) are
	always current, so the whole list is fetched and callers filter it
	themselves. Every sort but ROUND (round, then set ID) also follows the
	index, and reshuffles about a minute after a report: a list fetched in
	pages while that happens can miss a set and repeat another.

	Every page is fetched, so the list is complete. The page size starts at
	perPage and is halved whenever start.gg says a page is too big.
*/
const SETS_PER_PAGE = 40

/**
 * @param {string} pgID
 * @param {object} options
 * @param {string} options.setFields   the fields of each set
 * @param {string} [options.groupFields] fields of the phase group itself
 * @param {number} [options.perPage]
 * @param {() => boolean} [options.isCurrent] returns false once the caller no longer wants the result
 * @returns {Promise<{phaseGroup: object, sets: object[]}|null>} null when isCurrent turned false; rejects on errors
 */
async function fetchPhaseGroupSets(pgID, { setFields, groupFields = "", perPage = SETS_PER_PAGE, isCurrent = () => true }) {
	const query = `
				query PhaseGroupSets($pgID:ID!, $page:Int!, $perPage:Int!) {
					phaseGroup(id:$pgID) {
						${groupFields}
						sets(page: $page, perPage: $perPage, sortType: ROUND) {
							pageInfo {
								totalPages
							}
							nodes {
								${setFields}
							}
						}
					}
				}
			`
	let fetched = []
	let phaseGroup
	for (let page = 1, totalPages = 1; page <= totalPages;) {
		const result = await startggQuery(query, { pgID, page, perPage })
		if (!isCurrent()) {
			return null
		}
		if (isComplexityError(result) && perPage > 1) {
			// Too much for one request: start again with smaller pages
			perPage = Math.floor(perPage / 2)
			fetched = []
			page = 1
			continue
		}
		phaseGroup = result?.data?.phaseGroup
		if (!phaseGroup?.sets) {
			throw new Error(result?.errors?.[0]?.message || "Phase group not found")
		}
		fetched.push(...phaseGroup.sets.nodes)
		totalPages = phaseGroup.sets.pageInfo?.totalPages || 1
		page++
	}
	return { phaseGroup, sets: fetched }
}

/** Whether every slot of a set has its entrant */
const setIsFilled = (set) => set.slots?.every((slot) => slot.entrant)

// Earliest round first, winners side before losers side in the same round, then by set ID
const bracketOrder = (a, b) => Math.abs(a.round) - Math.abs(b.round)
	|| Math.sign(b.round) - Math.sign(a.round)
	|| a.id - b.id

/* GET AND LOAD SETS FOR A GIVEN PHASEGROUP */
let getSetsToken = 0

/**
 * @param {number[]|string} stateArray set states to list, e.g. [1,2,4,5,6,7] (everything but completed)
 * @param {boolean} hideEmpty leave out sets still waiting for an entrant
 */
async function getSets(stateArray, hideEmpty, showButtons) {
	const token = ++getSetsToken
	const button = $("#get-sets")
	const pgID = $("#phases :selected").val();
	const states = typeof stateArray === "string" ? JSON.parse(stateArray) : stateArray
	flashState(button, "busy", 0)
	try {
		const result = await fetchPhaseGroupSets(pgID, {
			groupFields: `
				bracketType
				displayIdentifier
				phase {
					name
					${EVENT_ROSTER_FIELDS}
				}`,
			setFields: `
				id
				state
				round
				fullRoundText
				${SET_SLOTS_FIELDS}`,
			isCurrent: () => token === getSetsToken, // a newer Get sets replaces this one
		})
		if (!result) {
			return
		}
		const { phaseGroup } = result
		sets = result.sets
			.filter((set) => states.includes(set.state) && (!hideEmpty || setIsFilled(set)))
			.sort(bracketOrder)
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

// Fields Find set reads of each set
const FIND_SET_FIELDS = `
	id
	state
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
	}`
// Pages of Find set's slimmer sets can be bigger than Get sets' (start.gg allows a complexity of 1000)
const FIND_SETS_PER_PAGE = 60
// Which unfinished set Find set prefers when several match: in progress, called, then not started
const FIND_SET_STATE_ORDER = [2, 6, 1]
// "<eventId>/<slug>" → the player's entrant ID in that event, which never changes
const entrantIdCache = new Map()

/**
 * A player's entrant ID in an event, or null. Read from the player's own sets,
 * which lag behind reports (see fetchPhaseGroupSets), but any set in the event
 * names the entrant.
 */
async function findEntrantId(eventId, slug) {
	const key = `${eventId}/${slug}`
	if (entrantIdCache.has(key)) {
		return entrantIdCache.get(key)
	}
	const result = await startggQuery(`
				query PlayerEntrant($slug: String!, $eventId: ID!) {
					user(slug: $slug) {
						player {
							sets(page: 1, perPage: 1, filters: { eventIds: [$eventId] }) {
								nodes {
									slots {
										entrant {
											id
											participants {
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
			`, { slug: `user/${slug}`, eventId })
	if (result?.errors) {
		throw new Error(result.errors[0]?.message)
	}
	const entrant = result?.data?.user?.player?.sets?.nodes?.[0]?.slots
		?.find((slot) => slot.entrant?.participants?.some((p) => p.user?.discriminator === slug))?.entrant
	if (!entrant) {
		return null
	}
	entrantIdCache.set(key, entrant.id)
	return entrant.id
}

/** IDs of the phase groups an entrant is seeded in */
async function entrantPhaseGroupIds(entrantId) {
	const result = await startggQuery(`
				query EntrantPhaseGroups($id: ID!) {
					entrant(id: $id) {
						seeds {
							phaseGroup {
								id
							}
						}
					}
				}
			`, { id: entrantId })
	if (result?.errors) {
		throw new Error(result.errors[0]?.message)
	}
	return (result?.data?.entrant?.seeds || []).map((seed) => seed.phaseGroup?.id).filter(Boolean)
}

/** IDs of an event's phase groups that aren't completed */
async function unfinishedPhaseGroupIds(eventId) {
	const result = await startggQuery(`
				query EventPhaseGroups($id: ID!) {
					event(id: $id) {
						phases {
							phaseGroups {
								nodes {
									id
									state
								}
							}
						}
					}
				}
			`, { id: eventId })
	if (result?.errors) {
		throw new Error(result.errors[0]?.message)
	}
	return (result?.data?.event?.phases || [])
		.flatMap((phase) => phase.phaseGroups?.nodes || [])
		.filter((group) => group.state !== 3)
		.map((group) => group.id)
}

/**
 * The unfinished set in these phase groups that has every player in it, or null.
 * @param {string} round only take a set with this fullRoundText (empty: any)
 */
async function findSetInPhaseGroups(phaseGroupIds, playerSlugs, round) {
	const hasPlayer = (set, slug) => set.slots.some((slot) =>
		slot.entrant?.participants?.some((participant) => slug === participant.user?.discriminator))
	const rank = (set) => {
		const i = FIND_SET_STATE_ORDER.indexOf(set.state)
		return i === -1 ? FIND_SET_STATE_ORDER.length : i
	}
	let matches = []
	for (const id of phaseGroupIds) {
		const { sets } = await fetchPhaseGroupSets(id, { setFields: FIND_SET_FIELDS, perPage: FIND_SETS_PER_PAGE })
		matches.push(...sets.filter((set) => set.state !== 3
			&& setIsFilled(set)
			&& (!round || set.fullRoundText === round)
			&& playerSlugs.every((slug) => hasPlayer(set, slug))))
	}
	if (matches.length > 1) {
		console.log("Find set: more than one unfinished set has these players, taking the furthest along", matches)
	}
	return matches.sort((a, b) => rank(a) - rank(b))[0] ?? null
}

/**
 * Find the start.gg set of the players on the scoreboard and load it as the
 * current set: the unfinished set every player's slug is in. Looks in the
 * phase groups the first player is seeded in (usually one or two requests),
 * then, if it isn't there, in every unfinished phase group of the event.
 * @param {string} fullRoundTextFilter only take a set with this round, e.g. "Grand Final Reset"
 */
async function findStartGGSet(fullRoundTextFilter = "") {
	const button = $("#startgg-find-set")
	const flash = (state, text) => {
		button.text(text)
		flashState(button, state)
		setTimeout(() => button.text("Find set"), 2000)
	}
	const eventId = $("#events :selected").val()
	if (!eventId || eventId === "0") {
		console.log("Empty events - please select an event on start.gg (e.g. Melee Singles)")
		flash("warn", "No event")
		return
	}
	// A page can define currentPlayerSlugs() (Crews does); otherwise use the Melee page's fields
	const playerSlugs = typeof currentPlayerSlugs === "function"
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
	let foundSet
	try {
		let searched = []
		const entrantId = await findEntrantId(eventId, playerSlugs[0])
		if (entrantId) {
			searched = await entrantPhaseGroupIds(entrantId)
			foundSet = await findSetInPhaseGroups(searched, playerSlugs, fullRoundTextFilter)
		}
		if (!foundSet) {
			// The player's entrant or seeds weren't found: look through the whole event
			const rest = (await unfinishedPhaseGroupIds(eventId)).filter((id) => !searched.includes(id))
			foundSet = await findSetInPhaseGroups(rest, playerSlugs, fullRoundTextFilter)
		}
	} catch (error) {
		console.error("findStartGGSet:", error)
		flash("err", "Error")
		return
	}
	if (foundSet) {
		console.log("Set found", foundSet)
		const apply = () => {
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

			// Tick the Losers boxes for a Grand Final or its reset
			fixLosers(foundSet.fullRoundText)
		}
		// The Melee page asks first if this replaces a set that's in progress on start.gg
		if (typeof confirmSetReplace !== "function") {
			apply()
		} else {
			// The set's players are the ones on the page, on the sides they're on
			const player = (id) => ({ slug: $(`#${id}-slug`).val(), name: $(`#${id}-name`).val() })
			const teams = isDoubles
				? [[player("p1"), player("p1d")], [player("p2"), player("p2d")]]
				: [[player("p1")], [player("p2")]]
			if (!(await confirmSetReplace({ setId: foundSet.id, round: foundSet.fullRoundText, teams }, apply))) {
				flashState(button, "")
				return
			}
		}
		flash("ok", "Set found")
	} else {
		console.log("No set found")
		flash("err", "Not found")
	}
}

/** Empty the Current start.gg set card. Only the page: the set on start.gg is left as it is. */
function clearStartGGSet() {
	$("#startgg-p1-entrant").text("")
	$("#startgg-p1-name").text("")
	$("#startgg-p2-entrant").text("")
	$("#startgg-p2-name").text("")
	$("#startgg-set-round").text("")
	$("#startgg-set-id").text("")
	$("#current-set-wrapper-info>.wrapper").hide()
	$(".no-set").show()
	showSetStatus(null)
}

/**
 * Clear set button. On the Melee page, a set that is in progress on start.gg is reset there
 * first (back to not started, its games removed); if that fails the set stays loaded. The
 * Crews page only empties the card.
 */
async function clearSetClicked() {
	const setId = $("#startgg-set-id").text()
	const isMeleePage = $(".mode-badge").attr("data-page") === "melee"
	if (isMeleePage && setId && shownSetStatus?.state === SET_STATE_IN_PROGRESS) {
		const button = $("#startgg-clear-set")
		flashState(button, "busy", 0)
		try {
			const res = await fetch("/startgg-set/clear", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ setId })
			})
			const status = await res.json().catch(() => null)
			if (!res.ok) {
				throw new Error(status?.error || `HTTP ${res.status}`)
			}
			flashState(button, "")
		} catch (error) {
			console.error("Couldn't reset the set on start.gg:", error)
			flashState(button, "err")
			return
		}
	}
	clearStartGGSet()
}

/* START.GG SET STATE (the Current start.gg set card) */

const SET_STATE_IN_PROGRESS = 2
// start.gg set states: the badge's text, and data-state for its colours (match.css)
const SET_STATES = {
	1: { label: "Not started", state: "idle" },
	2: { label: "In progress", state: "active" },
	3: { label: "Completed", state: "done" },
	6: { label: "Called", state: "called" }
}
// Re-read the shown set this often, for changes made on start.gg itself (e.g. the TO calling it)
const SET_STATUS_REFRESH_MS = 60000

// The status shown on the card ({ setId, state, scores }), or null
let shownSetStatus = null
// The set the card last asked the server about, and when
let statusSetId = ""
let statusRefreshedAt = 0
let statusRequest = 0

/**
 * Show a set's start.gg state (badge and card colour) and each entrant's game wins, if it
 * is the set on the card; otherwise hide them.
 * @param {{setId: string, state: number, scores: number[]}|null} status
 */
function showSetStatus(status) {
	const setId = $("#startgg-set-id").text()
	const shown = status && setId && String(status.setId) === setId ? status : null
	shownSetStatus = shown
	const known = shown && SET_STATES[shown.state]
	const state = shown ? (known?.state ?? "idle") : null
	$(".current-set-card").attr("data-state", state)
	$("#current-set-wrapper-status").attr("data-state", state).toggle(!!shown)
	$("#startgg-status").text(shown ? (known?.label ?? `State ${shown.state}`) : "")
	;[1, 2].forEach((n) => {
		$(`#startgg-p${n}-score`).text(shown ? (shown.scores?.[n - 1] ?? 0) : "").prop("hidden", !shown)
	})
}

/**
 * Ask the server to read a set's state from start.gg again
 * @returns {Promise<{setId: string, state: number, scores: number[], streamId: string, onAppStream: boolean}>}
 */
async function requestSetStatus(setId) {
	const res = await fetch("/startgg-set/status", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ setId })
	})
	const status = await res.json().catch(() => null)
	if (!res.ok) {
		throw new Error(status?.error || `HTTP ${res.status}`)
	}
	return status
}

/** Ask the server to read a set's state from start.gg again, then show it */
async function refreshSetStatus(setId) {
	const request = ++statusRequest
	statusSetId = setId
	statusRefreshedAt = Date.now()
	try {
		const status = await requestSetStatus(setId)
		if (request === statusRequest) {
			showSetStatus(status)
		}
	} catch (error) {
		console.error("Couldn't read the set's state from start.gg:", error)
	}
}

/**
 * Keep the card's state up to date, from each /status (match.js): show the state the server
 * last knew for the set on the card (its own reports update it), read it from start.gg when
 * another set is loaded, and again every SET_STATUS_REFRESH_MS.
 * @param {object} startggSets  /status's startggSets: set ID → { setId, state, scores }
 */
function syncSetStatus(startggSets) {
	const setId = $("#startgg-set-id").text()
	if (!setId) {
		statusSetId = ""
		if (shownSetStatus) {
			showSetStatus(null)
		}
		return
	}
	if (setId !== statusSetId || Date.now() - statusRefreshedAt >= SET_STATUS_REFRESH_MS) {
		showSetStatus(startggSets?.[setId] ?? null)
		refreshSetStatus(setId)
		return
	}
	const known = startggSets?.[setId]
	if (known) {
		showSetStatus(known)
	}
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

/* STREAM (the stream sets go on when the app marks them in progress; Melee page only) */

const STREAM_PLATFORMS = {
	TWITCH: { name: "Twitch", icon: "static/img/twitch.svg" },
	YOUTUBE: { name: "YouTube", icon: "static/img/youtube.svg" }
}
// Option value of a chosen stream the tournament no longer has
const UNAVAILABLE_STREAM = "unavailable"

// The tournament the Stream list is for, and its streams ({ id, name, source, enabled })
let streamTournamentId = ""
let tournamentStreamList = []
let streamRequest = 0

const streamLabel = (stream) => {
	const platform = STREAM_PLATFORMS[stream.source]?.name ?? stream.source?.toLowerCase()
	return platform ? `${stream.name} (${platform})` : stream.name
}

/**
 * Fill the card's Stream list with a tournament's streams and select the one its sets go on:
 * the one chosen for it, or else its stream on Settings' Preferred stream channel.
 * @param {string|number|null} tournamentId  null hides the list
 */
async function showTournamentStreams(tournamentId) {
	const request = ++streamRequest
	const $wrapper = $("#startgg-stream")
	if (!tournamentId || $(".mode-badge").attr("data-page") !== "melee") {
		streamTournamentId = ""
		$wrapper.prop("hidden", true)
		return
	}
	let info
	try {
		const res = await fetch(`/startgg-streams?tournamentId=${encodeURIComponent(tournamentId)}`)
		info = await res.json().catch(() => null)
		if (!res.ok) {
			throw new Error(info?.error || `HTTP ${res.status}`)
		}
	} catch (error) {
		console.error("Couldn't read the tournament's streams:", error)
		if (request === streamRequest) {
			$wrapper.prop("hidden", true)
		}
		return
	}
	if (request !== streamRequest) {
		return
	}
	streamTournamentId = info.tournamentId
	tournamentStreamList = info.streams
	const $select = $("#startgg-streams").empty()
	$select.append(new Option("None", ""))
	for (const stream of info.streams) {
		const option = new Option(stream.enabled ? streamLabel(stream) : `${streamLabel(stream)} - disabled`, stream.id)
		$select.append($(option).prop("disabled", !stream.enabled))
	}
	if (info.unavailable) {
		const option = new Option(`${streamLabel(info.unavailable)} - removed`, UNAVAILABLE_STREAM)
		$select.append($(option).prop("disabled", true))
	}
	$select.val(info.unavailable ? UNAVAILABLE_STREAM : info.selected)
	$select.prop("disabled", !info.active)
	const preferred = info.preferred ? `${info.preferred.label || "YouTube channel"} (${STREAM_PLATFORMS[info.preferred.source]?.name})` : ""
	const title = !info.active
		? "Needs Auto-submit sets and Report games in progress (Settings)"
		: info.unavailable
			? "The stream chosen for this tournament is gone or disabled on start.gg: sets aren't put on a stream"
			: !info.saved && info.selected
				? `Your preferred stream, ${preferred}. Each set goes on it when its first game starts, unless the TO has put it on a stream`
				: "Each set goes on this stream when its first game starts, unless the TO has put it on a stream"
	$wrapper.attr("title", title).prop("hidden", info.streams.length === 0 && !info.unavailable)
	showStreamPlatform()
}

/** The platform icon of the selected stream */
function showStreamPlatform() {
	const stream = tournamentStreamList.find((s) => s.id === $("#startgg-streams").val())
	const icon = STREAM_PLATFORMS[stream?.source]?.icon
	$("#startgg-stream-platform").attr("src", icon ?? "").prop("hidden", !icon)
}

/** Stream list changed: save it as the stream for the tournament's sets */
async function chooseTournamentStream() {
	const $select = $("#startgg-streams")
	const stream = tournamentStreamList.find((s) => s.id === $select.val()) ?? null
	showStreamPlatform()
	try {
		const res = await fetch("/startgg-streams", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ tournamentId: streamTournamentId, stream })
		})
		if (!res.ok) {
			throw new Error(`HTTP ${res.status}`)
		}
		$("#startgg-stream").attr("title", "Each set goes on this stream when its first game starts, unless the TO has put it on a stream")
		flashState($select, "ok")
	} catch (error) {
		console.error("Couldn't save the stream:", error)
		flashState($select, "err")
	}
}

/* MISC */

// Shows the tournament's profile image, or hides the image when it has none
function setTournamentImage(url) {
	$("#tournament-image").attr("src", url || "").prop("hidden", !url)
}
