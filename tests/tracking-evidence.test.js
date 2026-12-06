// Live-tracking evidence for one leg when a flight number flies several legs (same-number turn days,
// reused airline numbers). The per-callsign parked/airborne state holds the latest flight; these check
// that it's only applied to the leg it belongs to. See docs/live-tracking.md "Same-day round trip".
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { server, resetTracking } = require('./helpers/load-server');
const { unparkIfNewLeg, parkedForLeg, airborneForLeg, isParked, sameAirport, state } = server;

const T = s => Date.parse(`2026-12-07T${s}:00Z`);
const NEXT = s => T(s) + 86400000;
let realNow;
const at = ms => { Date.now = () => ms; };
beforeEach(() => { resetTracking(); realNow = realNow || Date.now; Date.now = realNow; });

// The same rule /api/flight-status applies for one leg (non-NetJets), from the shared state
function status(cs, origin, depIso) {
    const dep = T(depIso);
    const parked = isParked(cs) && parkedForLeg(cs, dep) && (!state._parkedOrigin[cs] || sameAirport(state._parkedOrigin[cs], origin));
    const airborne = !parked && state._everAirborneCallsigns.has(cs) && sameAirport(state._everAirborneOrigin[cs], origin) && airborneForLeg(cs, dep);
    return parked ? 'parked' : airborne ? 'airborne' : 'nothing';
}
function park(cs, ms, origin) { state._parkedCallsigns.add(cs); state._parkedAt[cs] = ms; state._parkedOrigin[cs] = origin; }
function seen(cs, ms, origin) { state._everAirborneCallsigns.add(cs); state._everAirborneAt[cs] = ms; state._everAirborneOrigin[cs] = origin; }

test("Logan's SKW6497: the landed evening leg stays parked after the poller reaches the morning row", () => {
    // LAX->SAT 17:05, SAT->LAX 22:40 (lands ~02:10 next day), parked 02:18 with origin SAT
    park('S', NEXT('02:18'), 'SAT'); seen('S', NEXT('02:10'), 'SAT');
    at(NEXT('03:50'));
    assert.equal(status('S', 'SAT', '22:40'), 'parked');
    unparkIfNewLeg('S', 'LAX', T('17:05'));
    assert.equal(status('S', 'SAT', '22:40'), 'parked');
});

test('turn day SUS-STL, STL-SUS, SUS-STL on one number: each leg gets its own state', () => {
    const J = 'J';
    at(T('14:20')); seen(J, T('14:20'), 'SUS');
    assert.equal(status(J, 'SUS', '14:00'), 'airborne', 'leg 1 in the air');
    at(T('14:50')); park(J, T('14:50'), 'SUS'); state._everAirborneAt[J] = T('14:38');
    assert.equal(status(J, 'SUS', '14:00'), 'parked', 'leg 1 landed');
    assert.equal(status(J, 'SUS', '17:00'), 'nothing', 'leg 3 not borrowed from leg 1');
    at(T('15:05')); unparkIfNewLeg(J, 'STL', T('15:30'));
    assert.equal(isParked(J), false, 'leg 2 about to leave clears leg 1 park');
    at(T('15:45')); seen(J, T('15:45'), 'STL');
    assert.equal(status(J, 'STL', '15:30'), 'airborne', 'leg 2 in the air');
    at(T('16:20')); park(J, T('16:20'), 'STL'); state._everAirborneAt[J] = T('16:08');
    assert.equal(status(J, 'STL', '15:30'), 'parked', 'leg 2 landed');
    at(T('17:02'));
    assert.equal(status(J, 'SUS', '17:00'), 'nothing', 'leg 3 at departure, not yet airborne');
    unparkIfNewLeg(J, 'SUS', T('17:00'));
    assert.equal(isParked(J), false, 'leg 3 departing clears leg 2 park');
});

test('turn day with the middle leg never seen: the first leg cannot make the third look done', () => {
    park('J', T('14:50'), 'SUS'); seen('J', T('14:38'), 'SUS');
    at(T('17:10'));
    assert.equal(status('J', 'SUS', '17:00'), 'nothing');
    seen('J', T('17:12'), 'SUS'); at(T('17:12'));
    assert.equal(status('J', 'SUS', '17:00'), 'airborne');
});

test('a later leg from the same airport clears the park only when it is about to leave', () => {
    park('K', T('14:50'), 'SUS');
    at(T('15:00')); unparkIfNewLeg('K', 'SUS', T('19:00')); // 4h out
    assert.equal(isParked('K'), true, 'not 4 hours ahead');
    at(T('18:35')); unparkIfNewLeg('K', 'SUS', T('19:00')); // 25 min out
    assert.equal(isParked('K'), false, 'cleared 25 min before');
});

test('a next leg from a different airport clears the park right away (readers are leg-aware)', () => {
    park('K', T('14:50'), 'SUS');
    at(T('15:00')); unparkIfNewLeg('K', 'STL', T('19:00'));
    assert.equal(isParked('K'), false);
});

test('early departure and a long delay are still read correctly', () => {
    seen('E', T('09:40'), 'ORD'); at(T('09:45'));
    assert.equal(status('E', 'ORD', '10:00'), 'airborne', 'left 20 min early');
    park('E', T('10:40'), 'ORD'); at(T('10:45'));
    assert.equal(status('E', 'ORD', '10:00'), 'parked');
    resetTracking();
    seen('D', T('13:05'), 'DEN'); at(T('13:10'));
    assert.equal(status('D', 'DEN', '10:00'), 'airborne', '3h late');
    park('D', T('14:30'), 'DEN'); at(T('14:35'));
    assert.equal(status('D', 'DEN', '10:00'), 'parked');
});

test('no departure given: no per-leg filtering (older clients)', () => {
    park('P', T('12:00'), 'TUL');
    assert.equal(parkedForLeg('P', null), true);
    assert.equal(airborneForLeg('P', null), true);
});
