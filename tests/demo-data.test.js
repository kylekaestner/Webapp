// The /demo crew: one fake pilot per supported operation, no Schedaero-only off days, and
// every leg's times worked out in the right time zones.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { DEMO_PILOTS, buildDemoSegments, demoPilotExtras } = require('../lib/demo-data');

const now = new Date('2026-12-10T18:00:00Z');
const segs = buildDemoSegments(now);

test('every operation on the join form has a demo pilot', () => {
    const join = fs.readFileSync(path.join(__dirname, '..', 'public', 'join.html'), 'utf8');
    const parsers = [...join.matchAll(/<option value="([a-z_]+)"/g)].map(m => m[1]).filter(p => p !== 'other');
    const demo = new Set(Object.values(DEMO_PILOTS).map(p => p.parser_type));
    for (const p of parsers) assert.ok(demo.has(p), `no demo pilot for ${p}`);
});

test('no hard or soft off days (those are Schedaero only)', () => {
    for (const [k, list] of Object.entries(segs)) {
        assert.ok(!list.some(s => s.type === 'hard' || s.type === 'soft'), k);
    }
});

test('the window covers last month through next month for every pilot', () => {
    for (const [k, list] of Object.entries(segs)) {
        const months = new Set(list.map(s => s.departure_time.slice(0, 7)));
        for (const m of ['2026-11', '2026-12', '2027-01']) assert.ok(months.has(m), `${k} has nothing in ${m}`);
    }
});

test('arrival times follow block time across zones and the date line', () => {
    const all = Object.values(segs).flat().filter(s => s.type === 'flight');
    const icn = all.find(s => s.departure_airport === 'ANC' && s.arrival_airport === 'ICN');
    // 01:30 AKST (10:30Z) + 9 h 50 = 20:20Z = 05:20 KST the next day
    assert.strictEqual(icn.arrival_time.slice(11, 16), '05:20');
    assert.strictEqual(Date.parse(icn.arrival_time.slice(0, 10)) - Date.parse(icn.departure_time.slice(0, 10)), 86400000);
    for (const s of all) assert.ok(s.arrival_time && s.arrival_time !== s.departure_time, `${s.departure_airport}-${s.arrival_airport}`);
});

test('the same request twice gives the same schedule', () => {
    assert.deepStrictEqual(buildDemoSegments(now), segs);
});

test('NetJets pilot gets a rotation and tour tails that match its legs', () => {
    const extra = demoPilotExtras('blake', segs.blake);
    assert.strictEqual(extra.rotation_history.length, 1);
    assert.ok(extra.tour_tails.length >= 3);
    const tails = new Set(segs.blake.filter(s => s.trip !== 'COMMUTE').map(s => s.tail));
    for (const t of extra.tour_tails) assert.ok(tails.has(t.tail));
    assert.deepStrictEqual(demoPilotExtras('alex', segs.alex), {});
});
