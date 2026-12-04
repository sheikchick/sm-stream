const fs = require("fs/promises");
const logging = require("./logging.js");
const { loadObs } = require("./obs.js");
const { watch } = require("./slpwatch.js");

const configPath = './config.json';
const FORMAT = "utf8";

exports.read = (onConfigRead) => fs.readFile(configPath)
    .then((f) => {
        global.config = JSON.parse(f);
        onConfigRead();
    });

exports.write = (data) => {
    // Read the old values before writing: /saveFilter passes the global config object itself
    const dir = global.config["Slippi"]["Directory"]
    const ws = { ...global.config["OBS"]["Websocket"] }
    return fs.writeFile(configPath, JSON.stringify(data), FORMAT)
        .then(() => {
            logging.log("Config updated")
            global.config = data;
            if(ws["Host"] !== data["OBS"]["Websocket"]["Host"] 
                || ws["Port"] !== data["OBS"]["Websocket"]["Port"] 
                || ws["Password"] !== data["OBS"]["Websocket"]["Password"]) {
                loadObs()
            }
            if(dir !== data['Slippi']['Directory']) {
                watch(data['Slippi']['Directory']);
            }
        })
        .catch((e) => {
            logging.error("Error writing config - " + e)
            throw e
        });
}