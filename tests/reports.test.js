// Problem reports and requests for admin (routes/reports.js): who can send, what gets kept, the daily
// limit, and only admin reading and deleting them.
const test = require('node:test');
const assert = require('node:assert');
const { server } = require('./helpers/load-server');
const { cleanContext, cleanMessage, DAILY_LIMIT } = require('../routes/reports');

let base, http, pilot, other, adminToken;
// The server's own connection: a second one can lock the database while db.js is still migrating.
const q = (sql, p = []) => new Promise((res, rej) => server.getDB().all(sql, p, (e, r) => e ? rej(e) : res(r)));
const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
};
const join = async first => (await call('POST', '/api/join', { firstName: first, lastName: 'Tester', base: 'ATL', homeAirport: 'ATL', role: 'FO', parserType: 'ics_delta_micrew', airlineCode: 'DAL' })).body;

test.before(async () => {
    http = server.app.listen(0);
    await new Promise(r => http.once('listening', r));
    base = `http://127.0.0.1:${http.address().port}`;
    // db.js migrates in the background after load (slower with the other test files running at once):
    // wait until pilots.token is filled and the reports table exists.
    for (let i = 0; i < 300 && !adminToken; i++) {
        try {
            const rows = await q(`SELECT token, (SELECT COUNT(*) FROM sqlite_master WHERE name='reports') AS t FROM pilots WHERE pilot_key='admin'`);
            if (rows[0]?.token && rows[0].t) adminToken = rows[0].token;
        } catch (_) {}
        if (!adminToken) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(adminToken, 'database never finished migrating');
    pilot = await join('Reportone');
    other = await join('Reporttwo');
});
test.after(() => { http.closeAllConnections(); http.close(); });

test('a pilot sends a report with context; tokens in it are masked and unknown keys dropped', async () => {
    const r = await call('POST', '/api/reports', {
        token: pilot.token, message: '  My Tuesday trip\r\nis missing  ',
        context: { view: 'grid', month: '2026-12', url: `/app?u=${pilot.token}`, errors: [`TypeError at /app?u=${pilot.token}`], secret: 'x' },
    });
    assert.strictEqual(r.status, 200);
    const [row] = await q(`SELECT * FROM reports WHERE id=?`, [r.body.id]);
    assert.strictEqual(row.pilot_key, pilot.pilotKey);
    assert.strictEqual(row.message, 'My Tuesday trip\nis missing');
    assert.ok(!row.context.includes(pilot.token), 'login token stored');
    assert.ok(!row.context.includes('secret'));
    assert.strictEqual(JSON.parse(row.context).view, 'grid');
});

test('no token or an empty message', async () => {
    assert.strictEqual((await call('POST', '/api/reports', { message: 'hello there' })).status, 401);
    assert.strictEqual((await call('POST', '/api/reports', { token: pilot.token, message: ' ' })).status, 400);
});

test('only admin reads and deletes reports', async () => {
    const sent = await call('POST', '/api/reports', { token: other.token, message: 'Dark mode for the map' });
    assert.strictEqual((await call('GET', `/api/admin/reports?token=${pilot.token}`)).status, 403);
    const all = await call('GET', `/api/admin/reports?token=${adminToken}`);
    assert.strictEqual(all.status, 200);
    const row = all.body.find(r => r.id === sent.body.id);
    assert.strictEqual(row.message, 'Dark mode for the map');
    assert.strictEqual(row.pilot_name, 'Reporttwo Tester');
    assert.strictEqual((await call('DELETE', `/api/admin/reports/${sent.body.id}?token=${pilot.token}`)).status, 403);
    assert.strictEqual((await call('DELETE', `/api/admin/reports/${sent.body.id}?token=${adminToken}`)).status, 200);
    assert.strictEqual((await q(`SELECT * FROM reports WHERE id=?`, [sent.body.id])).length, 0);
    assert.strictEqual((await call('DELETE', `/api/admin/reports/${sent.body.id}?token=${adminToken}`)).status, 404);
});

test(`at most ${DAILY_LIMIT} reports a day per account`, async () => {
    const third = await join('Reportthree');
    for (let i = 0; i < DAILY_LIMIT; i++) assert.strictEqual((await call('POST', '/api/reports', { token: third.token, message: `report ${i}` })).status, 200);
    assert.strictEqual((await call('POST', '/api/reports', { token: third.token, message: 'one too many' })).status, 429);
});

test('cleaning helpers', () => {
    assert.strictEqual(cleanMessage('a\u0000b\n\n\n\nc'), 'ab\n\nc');
    assert.strictEqual(cleanContext('nope'), null);
    const big = cleanContext({ view: 'map', errors: Array(5).fill('x'.repeat(3000)) });
    assert.ok(big.length <= 8000 && JSON.parse(big).view === 'map');
});
