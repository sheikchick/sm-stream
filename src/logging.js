const path = require('path');
const { appendFile } = require("fs/promises");

exports.LOGFILE = "log.txt";

// config is a global set once config.json has been read; until then (or if
// reading it fails) log to the console only, so logging can never throw.
function fileLogging() {
    return global.config?.["File Logging"] ?? {};
}

function debugMode() {
    return global.config?.["Slippi"]?.["Debug Mode"] === "true";
}

exports.log = function (str, tag) {
    console.log(`[${currentTime()}] ${tag ? tag.toUpperCase() : "INFO"}: ${str}`);
    if (fileLogging()["Output to file"] === "true") {
        fileLogging()["All logs"] === "true" && this.output(str)
    }
}

exports.warn = function (str) {
    console.error(`[${currentTime()}] WARN: ${str}`);
    if (fileLogging()["Output to file"] === "true") {
        this.output(str, "WARN")
    }
}

exports.error = function (str, verbose = true) {
    console.error(`[${currentTime()}] ERROR: ${str}`);
    if (fileLogging()["Output to file"] === "true") {
        fileLogging()["Verbose"] === "true" && verbose
            ? this.outputErrorVerbose(str)
            : this.outputError(str)
    };
}

exports.debugLog = function (str) {
    if (debugMode()) {
        console.log(`[${currentTime()}] DEBUG: ${str}`);
    }
}

exports.debug = function (str) {
    if (debugMode()) {
        const e = new Error
        console.log(`[${currentTime()}] DEBUG: ${str}`);
        console.error(e.stack)  //to print the stack trace to get line numbers
    }
}

// log.txt can't be written (locked, read-only folder): the line is already on the console. Never
// let this reject, or server.js's unhandledRejection handler would log it, fail again, and loop.
const ignore = () => { };

exports.output = function (str, tag) {
    appendFile(this.LOGFILE, `[${currentDate()} ${currentTime()}] ${tag ? tag.toUpperCase() : "INFO"}: ${str}\r\n`).catch(ignore)
}

exports.outputError = function (str) {
    appendFile(this.LOGFILE, `[${currentDate()} ${currentTime()}] ERROR: ${str}\r\n`).catch(ignore)
}

exports.outputErrorVerbose = function (str) {
    const e = new Error
    this.outputError(str);
    this.outputError(e.stack)  //to print the stack trace to get line numbers
}

// log.txt lines also carry the date (local, YYYY-MM-DD), as the file spans many days
function currentDate() {
    const date = new Date();
    return `${date.getFullYear()}-${(date.getMonth() + 1).toString().padStart(2, "0")}-${date.getDate().toString().padStart(2, "0")}`;
}

function currentTime() {
    var date = new Date();
    return `${date.getHours().toString().padStart(2, "0")}:${date.getMinutes().toString().padStart(2, "0")}:${date.getSeconds().toString().padStart(2, "0")}.${date.getMilliseconds().toString().padStart(3, "0")}`;
}