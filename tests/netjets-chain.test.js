// NetJets: where the aircraft goes next (the upcoming chain) and which filed legs make no sense.
// Built from real EJA23 / EJA22 feed data (12/5-12/6). See docs/netjets.md.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { server } = require('./helpers/load-server');
const { _netjetsUpcomingChain, _netjetsTailElsewhere, _njDepartedMs, _tfmsLegFlownNear } = server;

const MOVED_RE = /RAMP_TAXI_OUT|AMA_TAXI_OUT|IN_DEPARTURE_QUEUE|DEPARTED|EN_ROUTE|ON_FINAL|ON_RUNWAY|ARRIVAL|TAXI_IN|LUAW/;
const Z = s => Date.parse(`2026-12-${s}:00Z`);

// Brian (EJA23) on 12/6, as the feeds had it at 16:50Z: BDL->CHS rerouted to ORF, then ORF->CHS,
// CHS->PHL next; NetJets cancelled PHL->MDT and ERI->IAD; IND->ORD and MDT->ERI were leftovers.
const brianTfdm = [
    { origin: 'KBDL', dest: 'KORF', scheduledDepMs: Z('06T12:18'), flightState: 'EN_ROUTE' },
    { origin: 'KORF', dest: 'KCHS', scheduledDepMs: Z('06T16:24'), flightState: 'AT_STAND' },
    { origin: 'KCHS', dest: 'KPHL', scheduledDepMs: Z('06T15:30'), flightState: 'SCHEDULED' },
    { origin: 'KPHL', dest: 'KMDT', scheduledDepMs: Z('06T18:00'), flightState: 'SCHEDULED' },
    { origin: 'KIND', dest: 'KORD', scheduledDepMs: Z('06T19:36'), flightState: 'SCHEDULED' },
    { origin: 'KERI', dest: 'KIAD', scheduledDepMs: Z('06T21:54'), flightState: 'SCHEDULED' },
];
const brianTfms = [
    { origin: 'BDL', dest: 'ORF', scheduledDepMs: Z('06T12:18'), departedAt: Z('06T12:34'), tracked: true, arrivedAt: Z('06T13:44') },
    { origin: 'ORF', dest: 'CHS', scheduledDepMs: Z('06T15:24'), departedAt: Z('06T15:15'), arrivedAt: Z('06T16:17') },
    { origin: 'CHS', dest: 'PHL', scheduledDepMs: Z('06T15:30'), etd: '2026-12-06T17:03:00Z' },
    { origin: 'PHL', dest: 'MDT', scheduledDepMs: Z('06T18:00'), cancelled: true },
    { origin: 'IND', dest: 'ORD', scheduledDepMs: Z('06T19:36') },
    { origin: 'MDT', dest: 'ERI', scheduledDepMs: Z('06T20:00') },
    { origin: 'ERI', dest: 'IAD', scheduledDepMs: Z('06T21:54'), cancelled: true },
];

test("Brian 12/6: the chain runs ORF->CHS->PHL and stops at PHL after PHL->MDT was cancelled", () => {
    const chain = _netjetsUpcomingChain(brianTfdm, brianTfms, MOVED_RE, [], Z('06T16:50'));
    const route = chain.stops.map(s => s.airport).join('>');
    assert.ok(route.endsWith('PHL'), `chain stops: ${route}`);
    assert.ok([...chain.legs].some(l => /CHS/.test(l.origin) && /PHL/.test(l.dest)), 'CHS->PHL is on the chain');
});

test("Brian 12/6: leftovers that start elsewhere are hidden, a new PHL leg isn't", () => {
    const chain = _netjetsUpcomingChain(brianTfdm, brianTfms, MOVED_RE, [], Z('06T16:50'));
    assert.equal(_netjetsTailElsewhere(chain, 'IND', Z('06T19:42')), 'PHL', 'IND->ORD hidden, tail at PHL');
    assert.equal(_netjetsTailElsewhere(chain, 'MDT', Z('06T20:06')), 'PHL', 'MDT->ERI hidden, tail at PHL');
    assert.equal(_netjetsTailElsewhere(chain, 'PHL', Z('06T19:00')), null, 'a new leg out of PHL shows');
});

test('a leg before the chain starts, or with no chain at all, is never hidden', () => {
    const chain = { stops: [{ airport: 'CHS', fromMs: Z('06T15:15') }, { airport: 'PHL', fromMs: Z('06T17:36') }] };
    assert.equal(_netjetsTailElsewhere(chain, 'ORF', Z('06T12:00')), null);
    assert.equal(_netjetsTailElsewhere({ stops: [] }, 'IND', Z('06T19:42')), null);
});

test('EJA23 12/5: legs rank by real departure, not a stale TFDM time', () => {
    // TFDM kept RSW->BDL at 17:00Z (its first plan); it really left at 20:06Z, after APF->RSW (17:46Z)
    const tfms = [
        { origin: 'RSW', dest: 'BDL', scheduledDepMs: Z('05T19:06'), departedAt: Z('05T20:06') },
        { origin: 'APF', dest: 'RSW', scheduledDepMs: Z('05T17:18'), departedAt: Z('05T17:46') },
    ];
    const rswBdl = { origin: 'KRSW', dest: 'KBDL', scheduledDepMs: Z('05T17:00') };
    const apfRsw = { origin: 'KAPF', dest: 'KRSW', scheduledDepMs: Z('05T17:18') };
    assert.ok(_njDepartedMs(rswBdl, tfms) > _njDepartedMs(apfRsw, tfms), 'RSW->BDL is the later departure');
});

test("a TFMS entry for the same route days earlier doesn't make today's plan look flown", () => {
    const lastWeek = { origin: 'HOU', dest: 'ADS', scheduledDepMs: Z('01T14:00'), departedAt: Z('01T14:10') };
    assert.equal(_tfmsLegFlownNear(lastWeek, Z('06T14:00')), false);
    assert.equal(_tfmsLegFlownNear(lastWeek, Z('01T14:00')), true);
    assert.equal(_tfmsLegFlownNear({ origin: 'HOU', dest: 'ADS', scheduledDepMs: Z('06T14:00') }, Z('06T14:00')), false, 'not flown at all');
});
