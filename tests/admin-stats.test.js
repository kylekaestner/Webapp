// Usage events need a login and a known event name; Admin → Dashboard stats count real pilots only.
const test = require('node:test');
const assert = require('node:assert');
const { server } = require('./helpers/load-server');

let base, http, adminToken, pilot, viewer;
const q = (sql, p = []) => new Promise((res, rej) => server.getDB().all(sql, p, (e, r) => e ? rej(e) : res(r)));
const call = async (method, path, body) => {
    const r = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json().catch(() => null) };
};
const join = async (first, role = 'FO') => (await call('POST', '/api/join', { firstName: first, lastName: 'Stats', base: 'ATL', homeAirport: 'ATL', role, parserType: role === 'viewer' ? 'none' : 'ics_delta_micrew', airlineCode: 'DAL' })).body;

test.before(async () => {
    http = server.app.listen(0);
    await new Promise(r => http.once('listening', r));
    base = `http://127.0.0.1:${http.address().port}`;
    for (let i = 0; i < 300 && !adminToken; i++) { // db.js migrates in the background after load
        try { const [r] = await q(`SELECT token FROM pilots WHERE pilot_key='admin'`); if (r?.token) adminToken = r.token; } catch (_) {}
        if (!adminToken) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(adminToken, 'database never finished migrating');
    pilot = await join('Statone');
    viewer = await join('Statview', 'viewer');
});
test.after(() => { http.closeAllConnections(); http.close(); });

test('usage events need a valid login and a known event, and are recorded for whoever logged in', async () => {
    assert.strictEqual((await call('POST', '/api/analytics', { pilot_key: pilot.pilotKey, event: 'view:map' })).status, 401);
    assert.strictEqual((await call('POST', '/api/analytics', { token: pilot.token, event: 'anything:else' })).status, 400);
    assert.strictEqual((await call('POST', '/api/analytics', { token: pilot.token, event: 'view:map' })).status, 200);
    const rows = await q(`SELECT pilot_key FROM usage_events WHERE event='view:map'`);
    assert.deepStrictEqual(rows.map(r => r.pilot_key), [pilot.pilotKey]);
});

test('stats count real pilots, not view-only accounts, and report feature reach', async () => {
    await call('POST', '/api/analytics', { token: viewer.token, event: 'view:map' }); // a viewer's use isn't a pilot's
    await call('POST', '/api/analytics', { token: pilot.token, event: 'day:open' });
    assert.strictEqual((await call('GET', `/api/admin/stats?token=${pilot.token}`)).status, 403);
    const { status, body: s } = await call('GET', `/api/admin/stats?token=${adminToken}`);
    assert.strictEqual(status, 200);
    const realPilots = (await q(`SELECT COUNT(*) AS n FROM pilots WHERE pilot_key != 'admin' AND (role IS NULL OR role != 'viewer')`))[0].n;
    assert.strictEqual(s.pilots.total, realPilots);
    assert.ok(s.pilots.viewers >= 1);
    assert.ok(s.pilots.active30 >= 1); // other test files share this database when run in one process
    assert.deepStrictEqual(s.features.map, { event: 'view:map', pilots: 1, uses: 1 }); // the viewer's map open isn't counted
    assert.strictEqual(s.features.dayDetail.pilots, 1);
    assert.strictEqual(s.schedules.total, realPilots);
    assert.ok(s.schedules.noFuture.includes(pilot.pilotKey), 'a pilot with no flights shows as nothing ahead');
});
