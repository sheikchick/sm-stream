Things that affect melee.json
- data.js
    - fixMeleeJSON (normalised on every read and write)
- scripts/overlaymelee.js
    - update, fixInfo, loadChanges
- data/json/melee-default.json (served while there's no melee.json)

Grand Final losers: `team1.losers` / `team2.losers` (true only while `round` is a Grand Final or its
reset: isGrandFinalRound in util.js and scripts/common.js). Names never carry " (L)": overlays add it
from the flag. Set by the Losers boxes on the Melee page (fixLosers ticks them for a start.gg Grand
Final), by slpprocess.js (checkSetStart, loadGrandFinalReset) for a reset, and saved with each set.

Things that affect crews.json
- data.js
    - fixCrewsJSON / crewMember (normalised on every read and write)
- scripts/crews.js
    - buildPayload, fromServer / toServer
    - crewsBase, followServer (Slippi's changes in Crews mode)
- slpprocess.js
    - crewsGameStart / crewsGameMid / crewsGameEnd (Crews mode)
- server.js
    - /update-crews, keepSlippiCrewFields

Casters: casters.json (`{ casters: [{ name, pronouns }] }`, 1 to 4), shared by the Melee and Crews pages
- data.js
    - fixCastersJSON, mergeCasters, updateCasters, loadCasters (startup; creates casters.json from
      melee.json's casters, or crews.json's, when it's missing)
    - normalise: melee.json and crews.json always carry a copy (castersCopy: at least two, for overlays
      that read casters[0] and casters[1]). The pages never send casters in either file
- server.js
    - saveCasters: /update-melee and /update-crews take `casters` and `castersBase` (the casters as the
      page last read them) and write casters.json before the page's own file
- scripts/match.js
    - the Commentary panel: rows, Add / Remove, followCasters (another page's changes),
      markPendingCasters, castersForUpdate
