Things that affect melee.json
- data.js
    - 63
- scripts/overlaymelee.js
    - 3
    - 242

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
