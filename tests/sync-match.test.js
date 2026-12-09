// syncPilotICS(): which stored row each synced event updates (_matchSyncedSegments). Built from Drew's 12/7
// RosterBuster feed, where the airline replaced scheduled times with actual ones after a 6 h delay.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { server } = require('./helpers/load-server');
const { _matchSyncedSegments } = server;

const row = (id, fn, dep, depTime) => ({ id, type: 'flight', flight_number: fn, departure_airport: dep, departure_time: depTime });
const ev = (fn, dep, depTime) => ({ type: 'flight', flightNumber: fn, departureAirport: dep, departureTime: depTime });

test('a leg retimed past midnight UTC updates its row instead of adding one (Drew GJS4398, 12/7)', () => {
    const existing = [row(36606, 'G74398', 'RIC', '2026-12-07T19:20:00Z'), row(36607, 'G74414', 'EWR', '2026-12-07T22:18:00Z')];
    const events = [ev('G74398', 'RIC', '2026-12-08T01:32:00Z'), ev('G74414', 'EWR', '2026-12-08T03:28:00Z')];
    const { rowFor, supersededIds } = _matchSyncedSegments(existing, events);
    assert.equal(rowFor.get(events[0]), 36606);
    assert.equal(rowFor.get(events[1]), 36607);
    assert.equal(supersededIds.size, 0);
});

test('duplicates an earlier sync left behind are cleaned up', () => {
    const existing = [row(36606, 'G74398', 'RIC', '2026-12-07T19:20:00Z'), row(41583, 'G74398', 'RIC', '2026-12-08T01:32:00Z')];
    const events = [ev('G74398', 'RIC', '2026-12-08T01:32:00Z')];
    const { rowFor, supersededIds } = _matchSyncedSegments(existing, events);
    assert.equal(rowFor.get(events[0]), 41583);
    assert.deepEqual([...supersededIds], [36606]);
});

test('the same flight number on the next day stays a separate leg', () => {
    const existing = [row(1, 'G74398', 'RIC', '2026-12-07T19:20:00Z')];
    const events = [ev('G74398', 'RIC', '2026-12-07T19:20:00Z'), ev('G74398', 'RIC', '2026-12-08T19:20:00Z')];
    const { rowFor, supersededIds } = _matchSyncedSegments(existing, events);
    assert.equal(rowFor.get(events[0]), 1);
    assert.equal(rowFor.get(events[1]), undefined);
    assert.equal(supersededIds.size, 0);
});

test('local-time rows (no Z) match the same way', () => {
    const existing = [row(5, 'SKW5555', 'LGA', '2026-12-07T21:00:00')];
    const events = [ev('SKW5555', 'LGA', '2026-12-08T02:15:00')];
    assert.equal(_matchSyncedSegments(existing, events).rowFor.get(events[0]), 5);
});

test('a different origin or flight number never matches', () => {
    const existing = [row(7, 'G74398', 'RIC', '2026-12-07T19:20:00Z')];
    const events = [ev('G74398', 'EWR', '2026-12-07T20:00:00Z'), ev('G74399', 'RIC', '2026-12-07T20:00:00Z')];
    const { rowFor, supersededIds } = _matchSyncedSegments(existing, events);
    assert.equal(rowFor.size, 0);
    assert.equal(supersededIds.size, 0);
});

test('a Schedaero sync always re-reads last month (Kyle March 2026 sat incomplete)', () => {
    const { schedaeroSyncMonths } = server;
    const now = new Date(2026, 11, 9); // Dec 9 2026
    const m = schedaeroSyncMonths({ monthsBack: '0', monthsAhead: '6' }, now).map(x => `${x.year}-${x.month}`);
    assert.deepEqual(m, ['2026-11', '2026-12', '2027-1', '2027-2', '2027-3', '2027-4', '2027-5']);
    assert.equal(schedaeroSyncMonths({ monthsBack: '2' }, now)[0].month, 10);
});
