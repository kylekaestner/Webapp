// NetJets legs: when a leg counts as landed, what times its row shows, why a hidden row is hidden,
// which saved row a feed leg matches, and tour dates. Built from real cases (12/2026). Pins current
// behavior before netjets.js moves out of server.js. See docs/netjets.md.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { server } = require('./helpers/load-server');
const { _njLegDone, _netjetsRowTimes, _njHiddenReason, _isLastLegRefile, _findExistingNetjetsLeg,
    _tourStartDateForServer, _resolveRotationAtServer } = server;

const Z = s => Date.parse(`2026-12-${s}:00Z`);
const iso = s => new Date(Z(s)).toISOString();

test("landed: TFMS arrival counts even while TFDM still says EN_ROUTE (Mack's BOS->HPN 12/5)", () => {
    const t = { key: 'a', departedAt: Z('05T14:00'), arrivedAt: Z('05T14:55') };
    assert.equal(_njLegDone(t, [t], Z('05T15:00')), true);
    const reported = { key: 'a', departedAt: Z('05T14:00'), timeOfArrival: iso('05T14:55'), timeOfArrivalEstimated: false };
    assert.equal(_njLegDone(reported, [reported], Z('05T15:00')), true, 'non-estimated arrival time');
    const estimate = { ...reported, timeOfArrivalEstimated: true, lastMsg: Z('05T14:50') };
    assert.equal(_njLegDone(estimate, [estimate], Z('05T14:51')), false, 'an estimate alone is not a landing');
});

test('landed with no arrival message (EJA23 E38->OKC): a later departure ends it, or the ETA passes in silence', () => {
    const quiet = { key: 'a', departedAt: Z('05T14:00'), eta: iso('05T15:30'), lastMsg: Z('05T14:11') };
    assert.equal(_njLegDone(quiet, [quiet], Z('05T15:45')), false, 'inside the 30 min grace');
    assert.equal(_njLegDone(quiet, [quiet], Z('05T16:05')), true, 'ETA + 30 min passed, quiet 15+ min');
    const next = { key: 'b', departedAt: Z('05T15:40') };
    assert.equal(_njLegDone(quiet, [quiet, next], Z('05T15:41')), true, 'the tail left again');
    assert.equal(_njLegDone({ key: 'c', scheduledDepMs: Z('05T18:00') }, [], Z('05T19:00')), false, 'never moved');
});

test('row times: a flown leg takes its real departure and arrival', () => {
    const row = { departure_time: iso('05T14:00'), arrival_time: iso('05T15:00') };
    const actual = _netjetsRowTimes(row, { departedAt: Z('05T14:12'), etaType: 'ACTUAL', eta: iso('05T15:08') }, true, iso('05T14:00'), iso('05T15:00'));
    assert.deepEqual(actual, { dep: iso('05T14:12'), arr: iso('05T15:08'), real: true });
    const msg = _netjetsRowTimes(row, { departedAt: Z('05T14:12'), arrivedAt: Z('05T15:14') }, true, iso('05T14:00'), iso('05T15:00'));
    assert.deepEqual(msg, { dep: iso('05T14:12'), arr: iso('05T15:14'), real: true });
});

test("row times: an untowered field's estimated arrival can't land after the tail's next departure (EJA492 RDU->27K)", () => {
    const row = { departure_time: iso('05T22:00'), arrival_time: iso('05T23:00') };
    const r = _netjetsRowTimes(row, { departedAt: Z('05T22:05') }, true, iso('05T22:00'), iso('06T00:30'), Z('05T23:28'));
    assert.equal(r.arr, null);
    const ok = _netjetsRowTimes(row, { departedAt: Z('05T22:05') }, true, iso('05T22:00'), iso('05T23:10'), Z('05T23:28'));
    assert.equal(ok.arr, iso('05T23:10'));
});

test('row times before departure: a slip keeps the planned time, a 3h+ change is a re-plan', () => {
    const row = { departure_time: iso('06T15:00'), arrival_time: iso('06T16:00'), block_minutes: 60 };
    assert.deepEqual(_netjetsRowTimes(row, {}, false, iso('06T15:40'), iso('06T16:40')), { dep: iso('06T15:00'), arr: null }, 'shows as delayed');
    assert.deepEqual(_netjetsRowTimes(row, {}, false, iso('06T18:30'), iso('06T19:30')), { dep: iso('06T18:30'), arr: iso('06T19:30') }, 're-plan moves the row');
    const placeholder = { departure_time: iso('06T15:00'), arrival_time: iso('06T15:00') };
    assert.deepEqual(_netjetsRowTimes(placeholder, {}, false, iso('06T15:20'), iso('06T16:20')), { dep: iso('06T15:20'), arr: iso('06T16:20') });
});

test("hidden reason: the Lookup says why (Mack's HPN-BOS read 'filtered', a refile names the new airport)", () => {
    const row = { departure_airport: 'XNA', arrival_airport: 'DAL', auto_leg_cancelled: 1 };
    const dep = Z('04T18:00');
    assert.equal(_njHiddenReason(row, [], dep), 'hidden: filtered by CrewSync or a tail swap, no NetJets cancellation on file');
    const plans = [
        { origin: 'KXNA', dest: 'KDAL', scheduledDepMs: dep, cancelled: true },
        { origin: 'KXNA', dest: 'KADS', scheduledDepMs: dep + 10 * 60000 },
    ];
    assert.equal(_njHiddenReason(row, plans, dep), 'hidden: NetJets cancelled the plan · refiled as XNA → ADS');
    assert.equal(_njHiddenReason({ ...row, auto_leg_cancelled: 4 }, plans, dep), 'hidden: CrewSync, tail elsewhere on its chain');
    assert.equal(_njHiddenReason({ ...row, auto_leg_cancelled: 3 }, plans, dep), 'hidden: deleted by the pilot');
});

test('matching a feed leg to a saved row: same leg within 6h, a refiled departure only within 15 min', () => {
    const rows = [
        { id: 1, departure_airport: 'XNA', arrival_airport: 'DAL', departure_time: iso('04T18:00'), auto_leg_cancelled: 1 },
        { id: 2, departure_airport: 'XNA', arrival_airport: 'ADS', departure_time: iso('05T18:00') },
    ];
    assert.equal(_findExistingNetjetsLeg(rows, 'XNA', 'DAL', Z('04T19:30'))?.id, 1, 'same route, slipped 90 min');
    assert.equal(_findExistingNetjetsLeg(rows, 'XNA', 'ADS', Z('04T18:05')), null, 'a cancelled row is not the refile');
    assert.equal(_findExistingNetjetsLeg(rows, 'XNA', 'ADS', Z('05T18:30'))?.id, 2);
    const open = [{ id: 3, departure_airport: 'HPN', arrival_airport: 'BOS', departure_time: iso('05T13:00') }];
    assert.equal(_findExistingNetjetsLeg(open, 'HPN', 'MVY', Z('05T13:10'))?.id, 3, 'new destination, same departure');
    assert.equal(_findExistingNetjetsLeg(open, 'HPN', 'MVY', Z('05T14:00')), null, 'new destination, an hour later: another leg');
});

test("the pilot's picked last leg was cancelled and refiled: the refile is still their last leg (Mack's XNA->DAL, XNA->ADS)", () => {
    const lastLeg = { departure_airport: 'XNA', departure_time: iso('04T18:00'), auto_leg_cancelled: 1 };
    assert.equal(_isLastLegRefile(lastLeg, null, 'XNA', iso('04T18:10'), { cancelled: false }), true);
    assert.equal(_isLastLegRefile(lastLeg, null, 'XNA', iso('04T19:00'), { cancelled: false }), false, 'not the same departure');
    assert.equal(_isLastLegRefile({ ...lastLeg, auto_leg_cancelled: 0 }, null, 'XNA', iso('04T18:10'), {}), false);
});

test('tour start from a 7 & 7 rotation, and a rotation that ended', () => {
    const hist = [
        { anchor_date: '2026-11-02', days_on: 7, days_off: 7, effective_from: '2026-10-01' },
        { anchor_date: '2026-12-20', days_on: 0, days_off: 0, effective_from: '2026-12-20' },
    ];
    const rot = _resolveRotationAtServer(hist, '2026-12-03');
    assert.equal(_tourStartDateForServer(rot, '2026-12-03'), '2026-11-30');
    assert.equal(_tourStartDateForServer(rot, '2026-12-08'), null, 'off week');
    assert.equal(_tourStartDateForServer(rot, '2026-11-02'), '2026-11-02', 'anchor day');
    assert.equal(_resolveRotationAtServer(hist, '2026-12-21'), null, 'moved to a CC schedule');
    assert.equal(_resolveRotationAtServer(hist, '2026-09-01'), null, 'before any rotation');
});
