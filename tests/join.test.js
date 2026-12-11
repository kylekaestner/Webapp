// Signing up (POST /api/join): the airline/operator is required, since it decides the parser and how
// the schedule gets in. Admin-added viewers send parserType 'none'.
const test = require('node:test');
const assert = require('node:assert');
const { server } = require('./helpers/load-server');

let base, http;
const join = async body => {
    const r = await fetch(base + '/api/join', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: await r.json().catch(() => null) };
};

test.before(async () => {
    http = server.app.listen(0);
    await new Promise(r => http.once('listening', r));
    base = `http://127.0.0.1:${http.address().port}`;
});
test.after(() => { http.closeAllConnections(); http.close(); });

test('join needs an airline or operator', async () => {
    const r = await join({ firstName: 'Noair', lastName: 'Test', base: 'ATL', homeAirport: 'ATL' });
    assert.strictEqual(r.status, 400);
    assert.match(r.body.error, /airline or operator/);
});

test('"Other" needs the operation named', async () => {
    const r = await join({ firstName: 'Other', lastName: 'Test', parserType: 'other', role: '  ' });
    assert.strictEqual(r.status, 400);
});

test('a picked airline, a named Other and a viewer all get in', async () => {
    for (const body of [{ parserType: 'ics_delta_micrew', role: 'Delta Air Lines', airlineCode: 'DAL' },
                        { parserType: 'other', role: 'Part 91 Corporate' },
                        { parserType: 'none', role: 'viewer' }]) {
        const r = await join({ firstName: 'Joiner', lastName: 'Test', base: 'ATL', homeAirport: 'ATL', ...body });
        assert.strictEqual(r.body?.success, true, JSON.stringify(r.body));
    }
});
