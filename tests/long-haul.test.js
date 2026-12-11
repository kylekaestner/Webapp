// Long-haul legs: the server keeps listening for a leg until its own block time plus 2 h, not a flat 8 h.
const test = require('node:test');
const assert = require('node:assert');
const { legLookbackMs } = require('../live/poller.js');
const { server, resetTracking } = require('./helpers/load-server');

const H = 3600000, BASE = 8 * H;
const dep = Date.parse('2026-12-15T06:30:00Z'); // LAX 22:30 PST Dec 14

test('a 15 h LAX->SYD stays watched until 17 h after departure', () => {
    assert.strictEqual(legLookbackMs(dep, dep + 15 * H, BASE), 17 * H);
});

test('a short domestic leg keeps the 8 h window', () => {
    assert.strictEqual(legLookbackMs(dep, dep + 2 * H, BASE), BASE);
});

test('a bad block (arrival before departure, or over 22 h) keeps the 8 h window', () => {
    assert.strictEqual(legLookbackMs(dep, dep - 5 * H, BASE), BASE);
    assert.strictEqual(legLookbackMs(dep, dep + 30 * H, BASE), BASE);
});

test("yesterday's sighting of a daily flight, restored after a restart, doesn't count for today's leg", () => {
    resetTracking();
    const arrToday = Date.parse('2026-12-11T16:00:00Z');
    server.state._everAirborneAt.DAL123 = arrToday - 26 * H; // yesterday's 08:00 departure
    assert.strictEqual(server.airborneBeforeArr('DAL123', arrToday), false);
    server.state._everAirborneAt.DAL123 = arrToday - 15 * H; // a 17 h leg, airborne since takeoff
    assert.strictEqual(server.airborneBeforeArr('DAL123', arrToday), true);
    assert.strictEqual(server.airborneBeforeArr('DAL123', null), true);
});
