// Schedule parsers against made-up sample files (tests/fixtures/parsers/, no real schedules: the repo is
// public). Each parser's full output is compared with tests/fixtures/parsers/golden.json, recorded from
// the code as it was, so moving or tidying a parser can't quietly change what it produces.
// After an intended parser change, re-record: UPDATE_GOLDEN=1 npm test, then check the golden.json diff.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { server } = require('./helpers/load-server');
const P = server;

const DIR = path.join(__dirname, 'fixtures', 'parsers');
const GOLDEN = path.join(DIR, 'golden.json');
const read = f => fs.readFileSync(path.join(DIR, f), 'utf8');

function outputs() {
    const delta = P.parseDeltaMiCrewICS(read('delta-micrew.ics'));
    const deltaAtBase = JSON.parse(JSON.stringify(delta));
    P._reservesToBaseTime(deltaAtBase, 'ATL');
    const vcs = read('skywest.vcs'), ics = read('rosterbuster.ics'), gcsv = read('republic.csv');
    return {
        ics: P.parseICS(read('generic.ics')),
        rosterbuster: P.parseRosterBusterICS(ics),
        delta, deltaAtBase,
        american: P.parseAmericanICS(read('american.ics')),
        southwest: P.parseSouthwestICS(read('southwest.ics')),
        united: P.parseUnitedCCSICS(read('united-ccs.ics')),
        ecrewSCX: P.parseECrewICS(read('ecrew.ics'), 'SCX', P.ECREW_IATA_ALIASES.SCX),
        ecrewNoCode: P.parseECrewICS(read('ecrew.ics')),
        csv: P.parseCSV(gcsv, 'RPA'),
        csvNoCode: P.parseCSV(gcsv, ''),
        vcs: P.parseVCS_skywest(vcs),
        cc: P.parseCcScheduleText(read('cc-schedule.txt')),
        schedaero: P.parseSchedaeroData(JSON.parse(read('schedaero.json')).data),
        schedaeroMarch: P.parseSchedaeroData(JSON.parse(read('schedaero.json')).data, 3, 2027),
        detect: {
            vcs: P.autoDetectParser('s.vcs', vcs).parser,
            rosterbuster: P.autoDetectParser('s.ics', ics).parser,
            ics: P.autoDetectParser('s.ics', read('generic.ics')).parser,
            csv: P.autoDetectParser('s.csv', gcsv).parser,
            none: P.autoDetectParser('s.txt', 'hello').parser,
        },
        helpers: {
            normalizeTime: ['', '815', '0815', '8:5', '23:59', '"0700"'].map(P.normalizeTime),
            parseBlockToMinutes: ['', '1:15', '0100', '1.5', '2:75', 'abc'].map(P.parseBlockToMinutes),
            formatICSDatetime: ['20270105T140000Z', '20270105T140000', '20270105', 'x'].map(P.formatICSDatetime),
            // DST change days: spring forward and fall back
            localTZToUTC: [['20270314T030000', 'America/Chicago'], ['20261101T030000', 'America/Chicago'],
                ['20261101T013000', 'America/New_York'], ['20270701T120000', 'Asia/Tokyo']].map(([s, tz]) => P.localTZToUTC(s, tz)),
        },
    };
}

const now = JSON.parse(JSON.stringify(outputs()));

if (process.env.UPDATE_GOLDEN === '1') {
    fs.writeFileSync(GOLDEN, JSON.stringify(now, null, 1) + '\n');
}
const golden = JSON.parse(fs.readFileSync(GOLDEN, 'utf8'));

for (const key of Object.keys(golden)) {
    test(`parser output unchanged: ${key}`, () => assert.deepStrictEqual(now[key], golden[key]));
}
test('every parser output has a golden entry', () => assert.deepStrictEqual(Object.keys(now).sort(), Object.keys(golden).sort()));

// A few behaviors spelled out, so the golden file isn't the only record of what's intended
test('Delta: deadhead prefixes, overnight leg, ground transport, New Year', () => {
    const d = now.delta;
    const leg = fn => d.find(e => e.flightNumber === fn);
    assert.equal(leg('DL9002').dh, true, 'D = deadhead');
    assert.equal(leg('DL9010').dh, true, 'DD = deadhead');
    assert.equal(leg('OO9921').dh, true, 'O = deadhead on another carrier');
    assert.equal(leg('DL9011').dh, false, 'I is not deadhead');
    assert.equal(leg('DL9003').arrivalTime, '2027-03-03T05:10:00', 'SLC-ATL lands the next day');
    assert.equal(d.find(e => e.type === 'ground').departureTime, '2027-03-03T06:00:00');
    assert.equal(leg('OO9921').departureTime, '2028-01-01T08:00:00', 'trip crosses New Year');
    assert.equal(leg('DL9001').blockMinutes, 278, 'ATL-LAX block uses both timezones (11:15 ET to 12:53 PT)');
    assert.deepEqual(d.filter(e => e.type === 'vacation' || e.type === 'training').map(e => e.type), ['vacation', 'training']);
});

test('Delta reserve window moves to the base clock', () => {
    const lc = now.deltaAtBase.find(e => e.flightNumber === 'LC');
    assert.equal(lc.departureTime, '2027-03-05T06:00:00', '5:00 Central is 6:00 Atlanta');
    assert.equal(lc.windowTz, undefined);
});

test('eCrew: numeric codes get the airline prefix, other carriers are deadheads', () => {
    const e = now.ecrewSCX.filter(x => x.type === 'flight');
    const by = d => e.find(x => x.departureAirport === d.split('-')[0] && x.arrivalAirport === d.split('-')[1]);
    assert.equal(by('MSP-LAS').flightNumber, 'SCX9030');
    assert.equal(by('MSP-ORD').flightNumber, 'SCX9040', 'SY alias -> SCX');
    assert.equal(by('ORD-MSP').dh, true, 'DL leg is a deadhead');
    assert.equal(by('MSP-DTW').flightNumber, '', 'OWN leg has no flight number');
    assert.equal(by('MSP-DEN').departureTime, '2027-06-03T06:50:00Z', 'day offset already used by DTSTART');
    const res = now.ecrewSCX.find(x => x.flightNumber === 'RESR');
    assert.equal(res.departureTime, '2027-06-01T22:00:00Z');
    assert.equal(res.arrivalTime, '2027-06-02T11:59:00Z');
});

test('Southwest: next-day arrival across zones, bad rows warn', () => {
    const w = now.southwest.events;
    assert.equal(w.find(e => e.flightNumber === 'WN9101').arrivalTime, '2027-04-21T02:45:00');
    assert.equal(w.find(e => e.flightNumber === 'WN9401').departureTime, '2028-01-01T08:00:00');
    assert.ok(!w.some(e => e.flightNumber === 'WN9300'), 'same-airport row skipped');
    assert.ok(now.southwest.warnings.some(x => /XYZ/.test(x)));
    assert.ok(now.southwest.warnings.some(x => /9200/.test(x)));
});

test('SkyWest VCS: duplicate UID, (cont) and OFF skipped; stand-up leg rolls the date', () => {
    const v = now.vcs;
    assert.equal(v.filter(e => e.flightNumber === '5508').length, 1);
    assert.ok(!v.some(e => e.flightNumber === '9999'));
    assert.equal(v.find(e => e.flightNumber === '5509').arrivalTime, '2027-06-02T23:40:00', 'soft line break joined');
    assert.equal(v.find(e => e.flightNumber === '5511').departureTime, '2027-06-03T00:30:00');
    assert.equal(v.find(e => e.flightNumber === 'RE2').type, 'reserve');
});

test('RosterBuster: trip numbers, deadhead, Z suffix dropped, reserve stands alone', () => {
    const r = now.rosterbuster;
    assert.equal(r.find(e => e.flightNumber === 'YY5678').dh, true);
    assert.equal(r.find(e => e.flightNumber === 'YY5678').tail, '');
    assert.equal(r.find(e => e.type === 'reserve').trip, null);
    assert.deepEqual(r.filter(e => e.type === 'flight').map(e => e.trip), ['1', '1', '1', '2', '2', '2', '3']);
});

test('auto-detect sends a RosterBuster feed to RosterBuster, even when the generic parser finds more', () => {
    // The generic parser reads any "XXX - YYY" summary as a flight; on Drew's real feed it found 76 to RosterBuster's 56
    const feed = read('rosterbuster.ics').replace('SUMMARY:Gym', 'SUMMARY:Shuttle STL - ORD hotel');
    assert.ok(P.parseICS(feed).length > P.parseRosterBusterICS(feed).length, 'generic finds more here');
    assert.equal(P.autoDetectParser('d.ics', feed).parser, 'ics_rosterbuster');
    const noLegs = ['BEGIN:VCALENDAR', 'PRODID:-//Someone//RosterBuster Roster Processor//EN', 'END:VCALENDAR'].join('\r\n');
    assert.equal(P.autoDetectParser('d.ics', noLegs).parser, 'ics_rosterbuster', 'a RosterBuster feed with no legs yet');
    assert.equal(P.autoDetectParser('k.ics', read('generic.ics')).parser, 'ics');
});
