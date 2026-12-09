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
