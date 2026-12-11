const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { server } = require('./helpers/load-server');
const { getDB } = require('../lib/db');
let http, url, db;
const run = (sql, args = []) => new Promise((resolve, reject) => db.run(sql, args, function (err) { err ? reject(err) : resolve(this); }));
const get = (sql, args = []) => new Promise((resolve, reject) => db.get(sql, args, (err, row) => err ? reject(err) : resolve(row)));
async function api(path, method = 'GET', body) {
    const response = await fetch(url + path, { method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, data: await response.json() };
}
const flight = { departure_time: '2026-12-20T10:00:00', arrival_time: '2026-12-20T13:00:00', departure_airport: 'JFK', arrival_airport: 'LAX', flight_number: 'AAL123' };
before(async () => {
    db = getDB();
    // initDB queues migrations and seed callbacks asynchronously. Wait for the last schema fields.
    for (let i = 0; ; i++) {
        try { await get('SELECT shared_by, wrapped_seen FROM pilots LIMIT 1'); break; }
        catch (err) { if (i >= 100) throw err; await new Promise(r => setTimeout(r, 20)); }
    }
    for (const [key, role] of [['ttraveler', 'traveler'], ['tviewer', 'viewer'], ['tpilot', 'Pilot'], ['tstranger', 'Pilot']]) {
        await run("INSERT INTO pilots (pilot_key,name,role,parser_type,base,home_airport,token,friends_seeded) VALUES (?,?,?,'none','JFK','JFK',?,1)", [key, key, role, key + '-token']);
    }
    await run("UPDATE pilots SET token='test-admin-token' WHERE pilot_key='admin'");
    await run("INSERT INTO friend_requests(requester_key,recipient_key,status) VALUES ('ttraveler','tpilot','accepted')");
    http = server.app.listen(0, '127.0.0.1');
    await new Promise(r => http.once('listening', r));
    url = `http://127.0.0.1:${http.address().port}`;
});
after(async () => { if (http) await new Promise(r => http.close(r)); });
test('new accounts and travelers cannot bypass friend approval with legacy seeding', async () => {
    const joined = await api('/api/join', 'POST', { firstName: 'NewTravelerTest', role: 'traveler', homeAirport: 'JFK' });
    assert.equal(joined.status, 200);
    const created = await get('SELECT friends_seeded FROM pilots WHERE pilot_key=?', [joined.data.pilotKey]);
    assert.equal(created.friends_seeded, 1);
    // Even an older unseeded Traveler or Viewer cannot import arbitrary accepted friends.
    for (const key of ['ttraveler', 'tviewer']) {
        await run('UPDATE pilots SET friends_seeded=0 WHERE pilot_key=?', [key]);
        const seeded = await api('/api/friends/seed', 'POST', { token: key + '-token', keys: ['tstranger'] });
        assert.equal(seeded.status, 200);
        assert.equal(seeded.data.seeded, false);
        assert.equal((await api('/api/pilots/tstranger?token=' + key + '-token')).status, 403);
    }
    const pilot = await api('/api/join', 'POST', { firstName: 'NewPilotTest', role: 'Pilot' });
    assert.equal(pilot.status, 200);
    const seeded = await api('/api/friends/seed', 'POST', { token: pilot.data.token, keys: ['tstranger'] });
    assert.equal(seeded.data.seeded, false);
    assert.equal((await api('/api/pilots/tstranger?token=' + pilot.data.token)).status, 403);
});
test('travelers register in the roster while viewers remain friend-gated', async () => {
    const traveler = await api('/api/pilots-directory?token=ttraveler-token');
    assert.equal(traveler.status, 200);
    assert.ok(traveler.data.some(p => p.pilot_key === 'ttraveler'));
    assert.ok(!traveler.data.some(p => p.pilot_key === 'tviewer'));
    const viewer = await api('/api/pilots-directory?token=tviewer-token');
    assert.equal(viewer.status, 200);
    assert.equal(viewer.data.length, 0);
});
test('travelers create, edit and delete personal flights; friends can read them', async () => {
    const identity = await api('/api/pilots/by-token/ttraveler-token');
    assert.equal(identity.data.isTraveler, true);
    const added = await api('/api/pilots/ttraveler/add-segment', 'POST', { ...flight, token: 'ttraveler-token', is_dh: true });
    assert.equal(added.status, 200);
    let row = await get('SELECT * FROM segments WHERE id=?', [added.data.id]);
    assert.equal(row.trip, 'PERSONAL'); assert.equal(row.is_dh, 0); assert.equal(row.is_manual, 1);
    const edit = await api(`/api/pilots/ttraveler/segments/${row.id}`, 'PUT', { ...flight, token: 'ttraveler-token', flight_number: 'AAL456' });
    assert.equal(edit.status, 200);
    const friend = await api('/api/pilots/ttraveler?token=tpilot-token');
    assert.equal(friend.status, 200);
    assert.ok(friend.data.segments.some(s => s.id === row.id && s.flight_number === 'AAL456'));
    assert.equal((await api('/api/pilots/ttraveler?token=tstranger-token')).status, 403);
    assert.equal((await api('/api/pilots/tpilot/add-segment', 'POST', { ...flight, token: 'ttraveler-token' })).status, 403);
    assert.equal((await api(`/api/pilots/ttraveler/segments/${row.id}?token=ttraveler-token`, 'DELETE')).status, 200);
    assert.equal(await get('SELECT * FROM segments WHERE id=?', [row.id]), undefined);
});
test('viewers cannot write and travelers cannot sync or upload', async () => {
    assert.equal((await api('/api/pilots/tviewer/add-segment', 'POST', { ...flight, token: 'tviewer-token' })).status, 403);
    assert.equal((await api('/api/pilots/ttraveler/sync-ics', 'POST', { token: 'ttraveler-token', url: 'https://example.com/calendar.ics' })).status, 403);
    const form = new FormData(); form.set('token', 'ttraveler-token'); form.set('file', new Blob(['DATE,DEP,ARR,DEPTIME,ARRTIME']), 'schedule.csv');
    assert.equal((await fetch(url + '/api/pilots/ttraveler/upload', { method: 'POST', body: form })).status, 403);
    const invalid = await api('/api/pilots/ttraveler/add-segment', 'POST', { token: 'ttraveler-token', departure_time: flight.departure_time, segment_type: 'training' });
    assert.equal(invalid.status, 400);
});
test('admin converts a viewer in place and detaches its share-link ownership', async () => {
    await run("UPDATE pilots SET shared_by='tpilot' WHERE pilot_key='tviewer'");
    await run("INSERT INTO friend_requests(requester_key,recipient_key,status) VALUES ('tviewer','tpilot','accepted')");
    const result = await api('/api/pilots/tviewer', 'PUT', { token: 'test-admin-token', name: 'Test Traveler', role: 'traveler', homeAirport: 'BOS', parserType: 'ics_rosterbuster', airlineCode: 'GJS' });
    assert.equal(result.status, 200);
    const row = await get("SELECT * FROM pilots WHERE pilot_key='tviewer'");
    assert.equal(row.role, 'traveler'); assert.equal(row.token, 'tviewer-token'); assert.equal(row.shared_by, null);
    assert.equal(row.parser_type, 'none'); assert.equal(row.airline_code, ''); assert.equal(row.base, 'BOS');
    assert.equal((await api('/api/pilots/tpilot?token=tviewer-token')).status, 200);
    assert.equal((await api('/api/pilots/tviewer/add-segment', 'POST', { ...flight, token: 'tviewer-token' })).status, 200);
    const selfEdit = await api('/api/pilots/tviewer', 'PUT', { token: 'tviewer-token', name: 'Test Traveler', role: 'Pilot', homeAirport: 'BOS', parserType: 'ics_rosterbuster' });
    assert.equal(selfEdit.status, 200);
    assert.equal((await get("SELECT role FROM pilots WHERE pilot_key='tviewer'")).role, 'traveler');
    assert.equal((await get("SELECT parser_type FROM pilots WHERE pilot_key='tviewer'")).parser_type, 'none');
});
test('pilot multipart uploads still reach their schedule parser', async () => {
    await run("UPDATE pilots SET parser_type='csv_republic' WHERE pilot_key='tpilot'");
    const form = new FormData(); form.set('token', 'tpilot-token');
    form.set('file', new Blob(['DATE,DEP,ARR,DEPTIME,ARRTIME\n12/20/2026,JFK,LAX,1000,1300']), 'schedule.csv');
    const response = await fetch(url + '/api/pilots/tpilot/upload', { method: 'POST', body: form });
    assert.equal(response.status, 200, JSON.stringify(await response.json()));
});
