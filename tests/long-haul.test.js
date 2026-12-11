// Long-haul legs: the server keeps listening for a leg until its own block time plus 2 h, not a flat 8 h.
const test = require('node:test');
const assert = require('node:assert');
const { legLookbackMs } = require('../live/poller.js');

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
