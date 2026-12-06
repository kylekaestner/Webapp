// Loads server.js in test mode: no port, no timers, no cache files, scratch databases in the OS temp
// folder. Returns what server.js exports for tests (see the end of server.js).
const os = require('os');
const path = require('path');

process.env.CREWSYNC_TEST = '1';
process.env.CREWSYNC_DB = path.join(os.tmpdir(), `crewsync-test-${process.pid}.db`);
process.env.CREWSYNC_FEED_DB = path.join(os.tmpdir(), `crewsync-test-feed-${process.pid}.db`);
delete process.env.LIVE_FEEDS; // never connect to the FAA feeds from a test

// Quiet: server.js logs a lot at load. Errors still print.
const log = console.log;
console.log = () => {};
const server = require('../../server.js');
console.log = log;

// Clear the per-callsign airborne/parked state between tests.
function resetTracking() {
    const s = server.state;
    for (const k of Object.keys(s._parkedAt)) delete s._parkedAt[k];
    for (const k of Object.keys(s._parkedOrigin)) delete s._parkedOrigin[k];
    for (const k of Object.keys(s._everAirborneAt)) delete s._everAirborneAt[k];
    for (const k of Object.keys(s._everAirborneOrigin)) delete s._everAirborneOrigin[k];
    s._parkedCallsigns.clear();
    s._everAirborneCallsigns.clear();
}

module.exports = { server, resetTracking };
