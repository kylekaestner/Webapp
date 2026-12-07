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

const { mergeTrails, legHead } = require('../lib/trail');

test('ERAM and STARS tracking the same moments join point by point, not alternating', () => {
    // Both radars report the aircraft every few seconds on approach; ERAM is a little off the line.
    const t0 = 1_800_000_000_000;
    const stars = [], eram = [];
    for (let i = 0; i < 20; i++) stars.push([25.80 + i * 0.01, -80.30, t0 + 600000 + i * 5000]);
    for (let i = 0; i < 80; i++) eram.push([25.30 + i * 0.008, -80.302, t0 + i * 12000]);
    const out = mergeTrails(stars, eram);
    const inStars = out.filter(p => p[2] >= t0 + 600000 - 30000 && p[2] <= t0 + 600000 + 19 * 5000 + 30000);
    assert.ok(inStars.every(p => p[1] === -80.30), 'only STARS points while STARS covers the aircraft');
    assert.ok(out.some(p => p[1] === -80.302 && p[2] < t0 + 500000), 'ERAM fills before STARS picks it up');
    for (let i = 1; i < out.length; i++) assert.ok(out[i][2] >= out[i - 1][2], 'in time order');
});

test('ADS-B history fills only the unbroken run into this leg, not the leg before', () => {
    const t0 = 1_800_000_000_000;
    const earlier = [[42.37, -70.90, t0], [41.0, -72.0, t0 + 3600000]];          // BOS leg, then parked
    const run = [[25.80, -80.28, t0 + 3 * 3600000], [25.81, -80.27, t0 + 3 * 3600000 + 60000]];
    const head = legHead([...earlier, ...run], t0 + 3 * 3600000 + 120000);
    assert.deepEqual(head, run);
    assert.deepEqual(legHead(run, t0 + 5 * 3600000), [], 'nothing when the run ended long before');
});

test('STDDS starts a new trail when the aircraft parked and then moved again', () => {
    const e = {};
    const t0 = 1_800_000_000_000;
    e.status = 'onsurface'; e.speedKts = 0;
    addTrailPoint(e, { lat: 25.79, lon: -80.29, source: 'asdex', airport: 'MIA' }, t0);
    addTrailPoint(e, { lat: 25.791, lon: -80.29, source: 'asdex', airport: 'MIA' }, t0 + 10000);
    // An hour quiet at the gate, then taxi out for the next leg.
    addTrailPoint(e, { lat: 25.80, lon: -80.28, source: 'asdex', airport: 'MIA' }, t0 + 3600000);
    assert.equal(e.trail.length, 1);
    // Airborne gap (cruise between two terminal areas) keeps the trail.
    e.status = 'airborne'; e.speedKts = 250;
    addTrailPoint(e, { lat: 25.9, lon: -80.2, source: 'tais', airport: 'MIA' }, t0 + 3700000);
    addTrailPoint(e, { lat: 33.6, lon: -84.4, source: 'tais', airport: 'ATL' }, t0 + 9000000);
    assert.equal(e.trail.length, 3);
});
