// A schedule CrewSync can't read (Other / Not Listed airline): the file is kept in a report for admin
// (routes/reports.js fileUnreadSchedule) so a parser can be written, once per file, and admin can download it.
const test = require('node:test');
const assert = require('node:assert');
const { server } = require('./helpers/load-server');

let base, http, adminToken, pilot;
const q = (sql, p = []) => new Promise((res, rej) => server.getDB().all(sql, p, (e, r) => e ? rej(e) : res(r)));
const upload = async (name, text) => {
    const fd = new FormData();
    fd.append('token', pilot.token);
    fd.append('file', new Blob([text]), name);
    const r = await fetch(`${base}/api/pilots/${pilot.pilotKey}/upload`, { method: 'POST', body: fd });
    return { status: r.status, body: await r.json().catch(() => null) };
};
const SAMPLE = 'TRIP 4411  MON 14DEC  0715 KXYZ-KABC  ACFT 22\n(an airline format nobody has written a parser for)\n';

test.before(async () => {
    http = server.app.listen(0);
    await new Promise(r => http.once('listening', r));
    base = `http://127.0.0.1:${http.address().port}`;
    for (let i = 0; i < 300 && !adminToken; i++) {
        try {
            const rows = await q(`SELECT token, (SELECT COUNT(*) FROM pragma_table_info('reports') WHERE name='attachment') AS a FROM pilots WHERE pilot_key='admin'`);
            if (rows[0]?.token && rows[0].a) adminToken = rows[0].token;
        } catch (_) {}
        if (!adminToken) await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(adminToken, 'database never finished migrating');
    const r = await fetch(base + '/api/join', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ firstName: 'Unread', lastName: 'Format', base: 'ABC', homeAirport: 'ABC', role: 'Part 135 Charter', parserType: 'other' }) });
    pilot = await r.json();
});
test.after(() => { http.closeAllConnections(); http.close(); });

const reportsFor = () => q(`SELECT * FROM reports WHERE pilot_key=? ORDER BY id`, [pilot.pilotKey]);

test('an unreadable file is kept for admin and the pilot is told so', async () => {
    const r = await upload('roster.txt', SAMPLE);
    assert.strictEqual(r.status, 422);
    assert.strictEqual(r.body.pending, true);
    assert.match(r.body.error, /sent to the admin/);
    await new Promise(res => setTimeout(res, 200)); // the report is written after the reply
    const rows = await reportsFor();
    assert.strictEqual(rows.length, 1);
    assert.match(rows[0].message, /couldn't read.*Part 135 Charter/s);
    assert.strictEqual(rows[0].attachment_name, 'roster.txt');
    assert.strictEqual(Buffer.from(rows[0].attachment).toString(), SAMPLE);
    const [p] = await q(`SELECT parser_type FROM pilots WHERE pilot_key=?`, [pilot.pilotKey]);
    assert.strictEqual(p.parser_type, 'pending');
});

test('the same file again is not a second report; a different one is', async () => {
    await upload('roster.txt', SAMPLE);
    await upload('roster2.txt', SAMPLE + 'next month\n');
    await new Promise(res => setTimeout(res, 200));
    assert.strictEqual((await reportsFor()).length, 2);
});

test('admin lists it without the bytes and downloads the file; a pilot cannot', async () => {
    const list = await (await fetch(`${base}/api/admin/reports?token=${adminToken}`)).json();
    const row = list.find(r => r.pilot_key === pilot.pilotKey);
    assert.ok(row.attachment_size > 0);
    assert.strictEqual(row.attachment, undefined);
    const dl = await fetch(`${base}/api/admin/reports/${row.id}/attachment?token=${adminToken}`);
    assert.strictEqual(dl.status, 200);
    assert.match(dl.headers.get('content-disposition'), /attachment; filename="roster/);
    assert.ok((await dl.text()).startsWith('TRIP 4411'));
    assert.strictEqual((await fetch(`${base}/api/admin/reports/${row.id}/attachment?token=${pilot.token}`)).status, 403);
});
