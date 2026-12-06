// Airport code normalization: the same airport under schedule (IATA/3-letter) and feed (ICAO) codes.
// Pins current behavior so moving these helpers out of server.js can't change it.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { server } = require('./helpers/load-server');
const { norm3Airport, aptKey, sameAirport } = server;

test('K is dropped when the 3-letter code is the same airport', () => {
    for (const [icao, bare] of [['KTUS', 'TUS'], ['KSUS', 'SUS'], ['KPBI', 'PBI'], ['KDJT', 'DJT'], ['KUNV', 'UNV']]) {
        assert.equal(norm3Airport(icao), bare, icao);
        assert.equal(norm3Airport(bare), bare, bare);
    }
});

test('K is kept when the 3-letter code is another airport abroad', () => {
    // JWN Zanjan (Iran), CQF Calais, CPP Coposa (Chile), AKR Akure (Nigeria)
    for (const icao of ['KJWN', 'KCQF', 'KCPP', 'KAKR']) assert.equal(norm3Airport(icao), icao, icao);
    assert.equal(norm3Airport('JWN'), 'KJWN');
    assert.equal(norm3Airport('AKR'), 'KAKR');
});

test('non-US ICAO codes become their IATA code', () => {
    assert.equal(norm3Airport('PHOG'), 'OGG');
    assert.equal(norm3Airport('TJSJ'), 'SJU');
});

test('an airline code the feeds do not use maps to the feed airport', () => {
    // SCE (State College, airline code) is KUNV in the FAA feeds
    assert.equal(aptKey('SCE'), 'UNV');
    assert.equal(aptKey('KUNV'), 'UNV');
    assert.ok(sameAirport('SCE', 'KUNV'));
});

test('sameAirport compares across code systems, never across airports', () => {
    assert.ok(sameAirport('TUS', 'KTUS'));
    assert.ok(sameAirport('JWN', 'KJWN'));
    assert.ok(sameAirport('CQF', 'KCQF'));
    assert.ok(!sameAirport('LAX', 'SAT'));
    assert.ok(!sameAirport('', 'LAX'));
    assert.ok(!sameAirport(null, null));
});
