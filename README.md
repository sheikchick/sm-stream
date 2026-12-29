# sm-stream
Automatic Super Smash Bros Melee stream application using slippi-js, with startgg integration
| ⚠️ This application was developed for Windows. It has not been tested on Linux / Unix |
|-|
## AI disclaimer
From 2019 until November 2026, this project was untouched by AI. Modern iterations of this project benefit from the use of Claude Code. If you wish to use this project in its original form, before Claude or any AI assisted coding tool has influence, please see the `classic` branch. It will forever be untouched by such tools, however it has a host of issues that have since been fixed on the `main` branch, including crashes, breaking issues, and minor security concerns.
# Running
This application assumes you have a distribution of [ffmpeg](https://www.ffmpeg.org/) available.
| :memo: We recommend adding `.../ffmpeg/bin` to your PATH environment variable on Windows. See [HERE](https://www.architectryan.com/2018/03/17/add-to-the-path-on-windows-10/) if you need assistance |
|-|
1. Download and unzip the latest release from [HERE](https://github.com/sheikchick/sm-stream/releases) into a folder.
2. Run `sm-stream.exe`. The first run creates `config.json` next to it.
    1. If you already have an application running on `:5000`, change `Web` → `Port` in `config.json` and run it again.
3. Navigate to `127.0.0.1:5000` (or whatever port you are using instead)
   1. If you did not set up a PATH variable for ffmpeg, open `⚙️ Settings` on the webpage and set your ffmpeg path to `.../ffmpeg/bin/ffmpeg.exe`

## Setting up
Everything below is set in `⚙️ Settings`.
- **Slippi**: set the folder Slippi saves replays to, or turn on `Realtime` to read games straight from Dolphin or a console.
- **OBS**: turn on the WebSocket server in OBS (`Tools` → `WebSocket Server Settings`) and enter its port and password. Name your scenes to match the Game / Game end / Set end scenes, or change them here.
- **start.gg**: add an API key ([start.gg → Developer Settings](https://developer.start.gg/docs/authentication/)) to load sets, use the player database and report results.
- **VODs and clips**: set the output path (defaults to `vods/` next to the app).

## Overlays
Overlays are HTML files you add yourself, in `tournaments/<name>/<file>.html`, with any images, fonts or scripts in `tournaments/<name>/static/`. Add each one to OBS as a Browser Source with the URL `http://127.0.0.1:5000/overlay/<name>/<file>` (no `.html`). They can read the current match from `/melee.json`, `/crews.json` and `/casters.json`. New overlays work without restarting the app.

## Remote access
The control panel can be used from another device on your network at `http://<this PC's IP>:5000`, once you set a `Remote password` in `⚙️ Settings`. With no password, remote access is off.

# Building and running
| :memo: It is recommended to use [nvm](https://github.com/nvm-sh/nvm) / [nvm-windows](https://github.com/coreybutler/nvm-windows) to manage Node.JS versions |
|-|
- Install Node.js 22 LTS
- Install [ffmpeg](https://www.ffmpeg.org/)

## Building from source (Windows)
1. Download the source code for the latest version
2. Run `npm install` in the root directory
3. Run `npm run package` to build the executable in `dist/`
    1. The executable reads `config.json`, `data/` and `tournaments/` from the folder it runs in (`config.json` and `tournaments/` are created if missing). Your filetree should look like

       ```
        sm-stream
        ├── config.json [created on first run]
        ├── data
        │   ├── database-filters/
        │   └── json/
        │       └── melee.json [optional]
        ├── tournaments/
        └── sm-stream.exe
       ```
4. Run `sm-stream.exe`

## Running from source
1. Download the source code for the latest version
2. Run `npm install` in the root directory, then `npm start` to start the application
