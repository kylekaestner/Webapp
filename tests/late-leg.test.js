// lib/late-leg.js: which TFMS times still answer for a leg past its scheduled arrival + 90 min.
// Built from Drew's 12/7 day (GJS4414 EWR->RIC, scheduled 22:18Z, estimated off 03:55Z) and Brett's AAL2987.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { lateLegTimes, gateEtd } = require('../lib/late-leg');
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

// Mark's DAL2403 IAH->ATL, 12/10: scheduled out 18:28 CST (00:28Z), TFMS planned off 18:47, etd = the plan.
const mark = { igtd: '2026-12-11T00:28:00.000Z', originalDeparture: '2026-12-11T00:47:00.000Z', etd: '2026-12-11T00:47:00.000Z', etdType: 'SCHEDULED' };
test('gateEtd: an on-time plan reads as the scheduled gate time, not 19 min late', () => {
    assert.equal(gateEtd(mark), '2026-12-11T00:28:00.000Z');
});
test('gateEtd: a real delay keeps its size (off 30 min late -> out 30 min late)', () => {
    assert.equal(gateEtd({ ...mark, etd: '2026-12-11T01:17:00.000Z' }), '2026-12-11T00:58:00.000Z');
});
test('gateEtd: no plan to measure taxi from, or a gap that is no taxi, leaves etd as it is', () => {
    assert.equal(gateEtd({ etd: mark.etd }), mark.etd);
    assert.equal(gateEtd({ ...mark, originalDeparture: '2026-12-11T03:00:00.000Z' }), mark.etd);
    assert.equal(gateEtd({ ...mark, originalDeparture: mark.igtd }), mark.etd);
});
