/*
	Player database API, shared by the Melee page (overlay.js saves a
	player card, autocomplete.js narrows players to an event) and the
	Database page (databasepage.js). Needs `apiKey` set by the page.
*/

/**
 * Add or update one player in the database.
 * @returns {jqXHR} rejects when the server can't save the player
 */
function submitPlayer(request) {
	return $.ajax({
		type: 'POST',
		url: "/updatePlayer",
		data: {
			player: request
		},
		timeout: 5000
	}).fail((response) => console.log(response))
}

function startggQuery(query, variables) {
	return fetch('https://api.start.gg/gql/alpha', {
		method: 'POST',
		headers: {
			'Authorization': 'Bearer ' + apiKey,
			'Content-Type': 'application/json',
		},
		body: JSON.stringify({ query, variables }),
	}).then((res) => res.json())
}

const startggError = (result, fallback) => new Error(result?.errors?.[0]?.message || fallback)

/**
 * A tournament's name and its events (any game), for choosing which
 * events to import players from.
 * @returns {Promise<{name: string, events: {id, name, game, entrants}[]}>}
 */
const getTournamentEventList = (tournamentSlug) => startggQuery(`
		query tournamentEvents($name: String!) {
			tournament(slug: $name) {
				name
				events {
					id
					name
					numEntrants
					videogame {
						displayName
					}
				}
			}
		}
	`, { name: tournamentSlug })
	.then((result) => {
		const tournament = result?.data?.tournament
		if (!tournament) {
			throw startggError(result, "Tournament not found")
		}
		return {
			name: tournament.name,
			events: (tournament.events || []).map((event) => ({
				id: event.id,
				name: event.name,
				game: event.videogame?.displayName || "",
				entrants: event.numEntrants || 0
			}))
		}
	})

// Entrants are teams in doubles, so a page of 50 can hold 100+ players;
// this keeps each request well under start.gg's 1000 objects limit
const ENTRANTS_PER_PAGE = 50

/**
 * Every player entered in an event who has a start.gg account, as
 * database players (both players of a doubles team).
 */
const getEventPlayers = async (eventId) => {
	const players = []
	let totalPages = 1
	for (let page = 1; page <= totalPages; page++) {
		const result = await startggQuery(`
			query eventEntrants($id: ID!, $page: Int!, $perPage: Int!) {
				event(id: $id) {
					entrants(query: { page: $page, perPage: $perPage }) {
						pageInfo {
							totalPages
						}
						nodes {
							participants {
								prefix
								gamerTag
								contactInfo {
									country
								}
								user {
									discriminator
									genderPronoun
									location {
										country
									}
								}
							}
						}
					}
				}
			}
		`, { id: eventId, page, perPage: ENTRANTS_PER_PAGE })
		const entrants = result?.data?.event?.entrants
		if (!entrants) {
			throw startggError(result, "Event not found")
		}
		totalPages = entrants.pageInfo?.totalPages || 1
		for (const entrant of entrants.nodes || []) {
			for (const participant of entrant.participants || []) {
				if (participant.user?.discriminator) {
					players.push({
						"slug": participant.user.discriminator,
						"name": participant.gamerTag,
						"prefix": participant.prefix || "",
						"pronouns": participant.user.genderPronoun || "",
						"country": participant.contactInfo?.country || participant.user.location?.country || "",
						"character": "",
						"colour": ""
					})
				}
			}
		}
	}
	return players
}

// Only the slugs of a tournament's participants (autocomplete.js)
const getTournamentPlayersBasic = (tournamentSlug) => startggQuery(`
		query tournamentData($name: String!) {
			tournament(slug: $name) {
				participants(query: { page: 1, perPage: 512 }) {
					nodes {
						user {
							discriminator
						}
					}
				}
			}
		}
	`, { name: tournamentSlug })
	.then((result) => (result?.data?.tournament?.participants?.nodes || [])
		.filter((participant) => participant.user)
		.map((participant) => ({ "slug": participant.user.discriminator })))
