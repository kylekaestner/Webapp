// Live-map trail from STDDS: two radar sources reporting one aircraft must not interleave into a
// back-and-forth line (Mack's EJA22 into MIA, 12/6). See docs/live-tracking.md.
const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.CREWSYNC_TEST = '1'; // no cache folder, no moving the live server's files
const { addTrailPoint } = require('../lib/stdds');

test('a second radar source a little behind the first is not mixed into the trail', () => {
    const e = {};
    // terminal radar A every 5 s heading east; radar B reports the same jet ~0.01 deg behind, 2 s later
    for (let i = 0; i < 10; i++) {
        const t = 1e6 + i * 5000;
        addTrailPoint(e, { source: 'tais', airport: 'A', lat: 25.8, lon: -80.5 + i * 0.01 }, t);
        addTrailPoint(e, { source: 'tais', airport: 'B', lat: 25.8, lon: -80.51 + i * 0.01 }, t + 2000);
    }
    const lons = e.trail.map(p => p[1]);
    assert.deepEqual(lons, [...lons].sort((a, b) => a - b), 'always moving east, never back');
    assert.equal(e.trail.length, 10);
});

test('the trail switches to the other source once the first has been quiet 20 s', () => {
    const e = {};
    addTrailPoint(e, { source: 'tais', airport: 'A', lat: 1, lon: 1 }, 0);
    assert.equal(addTrailPoint(e, { source: 'asdex', airport: 'MIA', lat: 1, lon: 1.01 }, 10000), false);
    assert.equal(addTrailPoint(e, { source: 'asdex', airport: 'MIA', lat: 1, lon: 1.02 }, 21000), true);
    assert.equal(e.trailSrc, 'asdex:MIA');
});

test('points from one source closer than 4 s are skipped', () => {
    const e = {};
    addTrailPoint(e, { source: 'tais', airport: 'A', lat: 1, lon: 1 }, 0);
    assert.equal(addTrailPoint(e, { source: 'tais', airport: 'A', lat: 1, lon: 1.001 }, 1500), false);
    assert.equal(addTrailPoint(e, { source: 'tais', airport: 'A', lat: 1, lon: 1.002 }, 4500), true);
});

test('two sensors under one label: late points that send the line backwards are skipped (EJA22/EJA23)', () => {
    const e = {};
    // same source and facility; sensor B is 0.008 deg behind and arrives 5 s after A
    for (let i = 0; i < 12; i++) {
        const t = 1e6 + i * 10000;
        addTrailPoint(e, { source: 'tais', airport: 'MIA', lat: 25.8, lon: -80.5 + i * 0.01 }, t);
        addTrailPoint(e, { source: 'tais', airport: 'MIA', lat: 25.8, lon: -80.508 + i * 0.01 }, t + 5000);
    }
    const lons = e.trail.map(p => p[1]);
    assert.deepEqual(lons, [...lons].sort((a, b) => a - b), 'never goes back');
});

test('a real turn, spread over time, is kept', () => {
    const e = {};
    const pts = [[0, 0], [0, 0.01], [0, 0.02], [0.005, 0.025], [0.01, 0.02], [0.01, 0.01], [0.01, 0]];
    pts.forEach(([la, lo], i) => addTrailPoint(e, { source: 'tais', airport: 'X', lat: la, lon: lo }, i * 6000));
    assert.equal(e.trail.length, pts.length);
});
