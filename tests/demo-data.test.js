// The /demo crew: NetJets plus four airline pilots, no Schedaero-only off days, and
// every leg's times worked out in the right time zones.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { DEMO_PILOTS, buildDemoSegments, demoPilotExtras } = require('../lib/demo-data');

const now = new Date('2026-12-10T18:00:00Z');
const segs = buildDemoSegments(now);

test('demo pilots use real join-form operations, NetJets included', () => {
    const join = fs.readFileSync(path.join(__dirname, '..', 'public', 'join.html'), 'utf8');
    const parsers = new Set([...join.matchAll(/<option value="([a-z_]+)"/g)].map(m => m[1]));
    for (const p of Object.values(DEMO_PILOTS)) assert.ok(parsers.has(p.parser_type), p.parser_type);
    assert.ok(Object.values(DEMO_PILOTS).some(p => p.parser_type === 'manual_netjets'));
});

test('at least two pilots fly every day', () => {
    const flying = {};
    for (const [k, list] of Object.entries(segs)) for (const s of list) {
        if (s.type === 'flight') (flying[s.departure_time.slice(0, 10)] ||= new Set()).add(k);
    }
    for (let d = '2026-11-01'; d <= '2027-01-31'; d = new Date(Date.parse(d + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10)) {
        assert.ok((flying[d]?.size || 0) >= 2, `${d}: ${flying[d]?.size || 0} flying`);
    }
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

test('arrival times follow block time across zones', () => {
    const all = Object.values(segs).flat().filter(s => s.type === 'flight');
    // Jordan's SLC-PHL red-eye: 22:40 MST + 4 h 20 = 05:00 EST the next morning
    const redeye = all.find(s => s.departure_airport === 'SLC' && s.arrival_airport === 'PHL');
    assert.strictEqual(redeye.arrival_time.slice(11, 16), '05:00');
    assert.strictEqual(Date.parse(redeye.arrival_time.slice(0, 10)) - Date.parse(redeye.departure_time.slice(0, 10)), 86400000);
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
    assert.deepStrictEqual(demoPilotExtras('morgan', segs.morgan), {});
});

// ── Simulated live tracking (lib/demo-live.js) ───────────────────────────────
const demoLive = require('../lib/demo-live');

test('a demo leg is due, taxiing, airborne, then parked on schedule', () => {
    const l = demoLive.demoLegs(now.getTime()).find(x => x.carrier === 'DAL' && x.blk > 120);
    const q = { callsigns: 'DAL1', origins: l.origin, deps: new Date(l.depMs).toISOString(), arrivals: new Date(l.arrMs).toISOString() };
    const at = t => demoLive.flightStatus(q, t);
    assert.deepStrictEqual(at(l.depMs - 60000).live, []);
    assert.ok(at(l.depMs + 60000).onGround.DAL1);
    const mid = (l.depMs + l.arrMs) / 2;
    assert.deepStrictEqual([at(mid).live, at(mid).airborne], [['DAL1'], ['DAL1']]);
    assert.deepStrictEqual(at(l.arrMs + 60000).parked, ['DAL1']);
    const pos = demoLive.livePosition({ callsign: 'DAL1', origin: l.origin, depTime: String(l.depMs / 1000) }, mid);
    assert.ok(pos.found && !pos.onGround && pos.altFt > 20000 && pos.trail.length > 2);
    assert.deepStrictEqual(demoLive.livePosition({ callsign: 'DAL1', origin: l.origin, depTime: String(l.depMs / 1000) }, l.arrMs + 60000), { found: false, parked: true, hasBeenAirborne: true });
});

test('NetJets legs are answered per leg, not per callsign', () => {
    const legs = demoLive.demoLegs(now.getTime()).filter(x => x.carrier === 'EJA');
    const a = legs.find((x, i) => legs[i + 1] && legs[i + 1].depMs - x.arrMs < 6 * 3600000 && legs[i + 1].tail === x.tail);
    const b = legs[legs.indexOf(a) + 1];
    const cs = `EJA${a.tail}`;
    const r = demoLive.flightStatus({ njlegs: [`${cs}~${a.origin}~${new Date(a.arrMs).toISOString()}`, `${cs}~${b.origin}~${new Date(b.arrMs).toISOString()}`].join(',') }, (a.depMs + a.arrMs) / 2);
    assert.strictEqual(r.perLeg[`${cs}~${a.origin}`].live, true);
    assert.strictEqual(r.perLeg[`${cs}~${b.origin}`].live, false);
    assert.strictEqual(r.perLeg[`${cs}~${b.origin}`].airborne, false);
});

test('every demo airport is the airport the app thinks it is (zone and coordinates)', () => {
    // HHI is Wheeler AAF in Hawaii, not Hilton Head (KHXD): the app read a Georgia leg's
    // arrival in Hawaii time and left it on "departure due".
    const { _aptTimezone, _aptCoords } = require('../lib/airports');
    const { _demoTz } = require('../lib/demo-data');
    const off = (tz, iso) => {
        const d = new Date(iso);
        const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(d).map(x => [x.type, x.value]));
        return Date.UTC(+p.year, p.month - 1, +p.day, +p.hour, +p.minute) - d.getTime();
    };
    const used = new Set(Object.values(segs).flat().flatMap(s => [s.departure_airport, s.arrival_airport]).filter(Boolean));
    for (const a of used) {
        assert.ok(_aptCoords[a], `${a}: no coordinates`);
        for (const iso of ['2026-12-15T12:00:00Z', '2027-07-15T12:00:00Z']) {
            assert.strictEqual(off(_aptTimezone[a], iso), off(_demoTz[a], iso), `${a}: app ${_aptTimezone[a]}, demo ${_demoTz[a]}`);
        }
    }
});
