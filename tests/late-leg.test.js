// lib/late-leg.js: which TFMS times still answer for a leg past its scheduled arrival + 90 min.
// Built from Drew's 12/7 day (GJS4414 EWR->RIC, scheduled 22:18Z, estimated off 03:55Z) and Brett's AAL2987.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { lateLegTimes } = require('../lib/late-leg');
const sameAirport = (a, b) => String(a).toUpperCase().replace(/^K/, '') === String(b).toUpperCase().replace(/^K/, '');
const dep = Date.parse('2026-12-07T22:18:00Z');
const drew = { etd: '2026-12-08T03:55:00.000Z', eta: '2026-12-08T05:00:00.000Z' };

test("Drew's GJS4414 EWR->RIC 5.5 h late: TFMS's filed origin is EWR, so its estimate answers", () => {
    assert.equal(lateLegTimes({ flatTimes: drew, filedOrigin: 'KEWR', expectedOrigin: 'EWR', depMs: dep, sameAirport }), drew);
});

test('the same number filed from a different airport (a later flight) does not answer', () => {
    // AAL2987: Brett's PHL-CVG leg, American's CVG-PHL return the same evening
    assert.equal(lateLegTimes({ flatTimes: drew, filedOrigin: 'KRIC', expectedOrigin: 'EWR', depMs: dep, sameAirport }), null);
});

test('no filed origin to check against: not trusted', () => {
    assert.equal(lateLegTimes({ flatTimes: drew, filedOrigin: null, expectedOrigin: 'EWR', depMs: dep, sameAirport }), null);
});

test("tomorrow's flight from the same airport (estimated off 20 h after this leg) does not answer", () => {
    const tomorrow = { etd: '2026-12-08T18:20:00.000Z', eta: '2026-12-08T20:00:00.000Z' };
    assert.equal(lateLegTimes({ flatTimes: tomorrow, filedOrigin: 'KEWR', expectedOrigin: 'EWR', depMs: dep, sameAirport }), null);
});

test("an earlier flight's times (left well before this leg was due) do not answer", () => {
    const earlier = { etd: '2026-12-07T19:20:00.000Z', eta: '2026-12-07T20:59:00.000Z' };
    assert.equal(lateLegTimes({ flatTimes: earlier, filedOrigin: 'KEWR', expectedOrigin: 'EWR', depMs: dep, sameAirport }), null);
});

test('NetJets: the per-leg record from this origin answers without a filed-origin check', () => {
    const leg = { origin: 'KEWR', etd: '2026-12-08T01:00:00.000Z', eta: '2026-12-08T02:30:00.000Z' };
    assert.equal(lateLegTimes({ legMatch: leg, flatTimes: null, filedOrigin: null, expectedOrigin: 'EWR', depMs: dep, sameAirport }), leg);
});

test('no scheduled departure sent (older clients): not trusted past the window', () => {
    assert.equal(lateLegTimes({ flatTimes: drew, filedOrigin: 'KEWR', expectedOrigin: 'EWR', depMs: undefined, sameAirport }), null);
});

test("right after a restart (no origin known): TFMS's original scheduled departure = this leg's proves it (GJS4422)", () => {
    const dep4422 = Date.parse('2026-12-08T00:55:00Z');
    const t = { igtd: '2026-12-08T00:55:00.000Z', etd: '2026-12-08T05:42:00.000Z', eta: '2026-12-08T06:13:00.000Z' };
    assert.equal(lateLegTimes({ flatTimes: t, filedOrigin: null, expectedOrigin: 'RIC', depMs: dep4422, sameAirport }), t);
});

test("a different flight's original schedule (igtd hours off) with no origin known does not answer", () => {
    const t = { igtd: '2026-12-08T03:10:00.000Z', etd: '2026-12-08T05:42:00.000Z', eta: '2026-12-08T06:13:00.000Z' };
    assert.equal(lateLegTimes({ flatTimes: t, filedOrigin: null, expectedOrigin: 'RIC', depMs: Date.parse('2026-12-08T00:55:00Z'), sameAirport }), null);
});

test('same number twice from the same airport (turn day): the later leg plan (its own igtd) does not answer for the first', () => {
    const first = Date.parse('2026-12-07T14:00:00Z'); // SUS-STL, ran late
    const laterPlan = { igtd: '2026-12-07T18:00:00.000Z', etd: '2026-12-07T18:20:00.000Z', eta: '2026-12-07T19:00:00.000Z' }; // SUS-STL again
    assert.equal(lateLegTimes({ flatTimes: laterPlan, filedOrigin: 'KSUS', expectedOrigin: 'SUS', depMs: first, sameAirport }), null);
});
