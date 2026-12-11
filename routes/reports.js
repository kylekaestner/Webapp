// Problem reports and requests for admin, sent from the profile sheet (frontend/src/profile/report.js) and
// read in the Admin Panel's Reports tab, where admin can delete them. Just a heads-up to admin: no
// status, no reply, nothing sent back to the pilot. server.js registers this with the deps below.
const DAILY_LIMIT = 10;        // per account, a day: enough for real use, a stop for a stuck button or a script
const MESSAGE_MAX = 2000;
const CONTEXT_MAX = 8000;      // bytes of JSON
// What the app may attach. Anything else in the context is dropped.
const CONTEXT_KEYS = ['version', 'build', 'view', 'viewing', 'month', 'day', 'parser', 'device', 'screen', 'standalone', 'errors', 'url'];

// Report text: keep line breaks, drop other control characters, trim, cap.
function cleanMessage(v) {
    return String(v ?? '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
        .replace(/\n{3,}/g, '\n\n').trim().slice(0, MESSAGE_MAX);
}

// The attached context, cut to known keys and a size cap. Returns a JSON string or null.
// Login tokens are masked wherever they appear (a URL or an error message can carry one).
function cleanContext(ctx) {
    if (!ctx || typeof ctx !== 'object' || Array.isArray(ctx)) return null;
    const out = {};
    for (const k of CONTEXT_KEYS) if (ctx[k] !== undefined && ctx[k] !== null) out[k] = ctx[k];
    if (Array.isArray(out.errors)) out.errors = out.errors.slice(-5).map(e => String(e).slice(0, 300));
    else delete out.errors;
    let json = JSON.stringify(out).replace(/([?&](?:u|token)=)[A-Za-z0-9_-]+/g, '$1…');
    if (json.length > CONTEXT_MAX) {
        delete out.errors;
        json = JSON.stringify(out).replace(/([?&](?:u|token)=)[A-Za-z0-9_-]+/g, '$1…').slice(0, CONTEXT_MAX);
    }
    return json;
}

const ATTACH_MAX = 5 * 1024 * 1024; // a schedule file is a few hundred KB at most; a PDF a few MB

// A schedule CrewSync couldn't read (an airline or format with no parser yet): file a report for admin with
// the file kept, so a new parser can be written from it and admin knows who didn't get in. source: 'upload'
// (the pilot's file) or 'link' (what their calendar link returned; never the link itself, it's a login).
// Not repeated: the same file twice is one report, and a link files at most once a week (auto-sync re-reads it).
function fileUnreadSchedule(db, pilotKey, { source, filename, buffer, reason }) {
    const crypto = require('crypto');
    const sha1 = crypto.createHash('sha1').update(buffer).digest('hex');
    const kept = buffer.length <= ATTACH_MAX;
    const name = String(filename || (source === 'link' ? 'calendar-link.ics' : 'schedule')).replace(/[^\w.\- ]/g, '_').slice(0, 120);
    const dupSql = source === 'link'
        ? `SELECT 1 FROM reports WHERE pilot_key=? AND context LIKE '%"auto":"unread-link"%' AND created_at > datetime('now','-7 days')`
        : `SELECT 1 FROM reports WHERE pilot_key=? AND context LIKE ?`;
    const dupArgs = source === 'link' ? [pilotKey] : [pilotKey, `%"sha1":"${sha1}"%`];
    db.get(`SELECT p.name, p.role, p.airline_code, p.parser_type, (${dupSql.replace('SELECT 1', 'SELECT COUNT(*)')}) AS dup
            FROM pilots p WHERE p.pilot_key=?`, [...dupArgs, pilotKey], (err, p) => {
        if (err || !p || p.dup) return;
        const who = [p.role, p.airline_code].filter(Boolean).join(' · ') || 'unknown airline';
        const message = `Schedule CrewSync couldn't read (${source === 'link' ? 'calendar link' : 'uploaded file'}) · ${who}\n`
            + `${reason || 'No parser recognized it.'}${kept ? ' The file is attached.' : ` The file was ${Math.round(buffer.length / 1048576)} MB, too big to keep.`}`;
        const context = JSON.stringify({ auto: source === 'link' ? 'unread-link' : 'unread-upload', parser: p.parser_type, size: buffer.length, sha1 });
        db.run(`INSERT INTO reports (pilot_key, message, context, attachment_name, attachment) VALUES (?,?,?,?,?)`,
            [pilotKey, message, context, kept ? name : null, kept ? buffer : null]);
    });
}

function register(app, deps) {
    const { getDB, _resolvePilotToken, requireAdmin, logEvent } = deps;

    // Send a report. Any signed-in account: pilot, view-only or admin.
    app.post('/api/reports', (req, res) => {
        const db = getDB();
        const { token, message, context } = req.body || {};
        _resolvePilotToken(token, db, (status, msg, myKey) => {
            if (status) return res.status(status).json({ error: msg });
            const text = cleanMessage(message);
            if (text.length < 3) return res.status(400).json({ error: 'Tell us a little about it first' });
            db.get(`SELECT COUNT(*) AS n FROM reports WHERE pilot_key=? AND created_at > datetime('now','-1 day')`, [myKey], (err, row) => {
                if (err) return res.status(500).json({ error: err.message });
                if (row.n >= DAILY_LIMIT) return res.status(429).json({ error: `That's ${DAILY_LIMIT} today. Try again tomorrow.` });
                db.run(`INSERT INTO reports (pilot_key, message, context) VALUES (?,?,?)`,
                    [myKey, text, cleanContext(context)], function (e) {
                        if (e) return res.status(500).json({ error: e.message });
                        logEvent(myKey === 'admin' ? null : myKey, 'report');
                        res.json({ ok: true, id: this.lastID });
                    });
            });
        });
    });

    // Admin: every report, newest first.
    app.get('/api/admin/reports', requireAdmin, (req, res) => {
        getDB().all(`SELECT r.id, r.pilot_key, r.message, r.context, r.created_at, r.attachment_name, length(r.attachment) AS attachment_size,
                            p.name AS pilot_name, p.parser_type FROM reports r LEFT JOIN pilots p ON p.pilot_key=r.pilot_key
                     ORDER BY r.id DESC LIMIT 300`, [], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(rows.map(r => { let context = null; try { context = JSON.parse(r.context); } catch (_) {} return { ...r, context }; }));
        });
    });

    // Admin: download a report's kept file (an unread schedule).
    app.get('/api/admin/reports/:id/attachment', requireAdmin, (req, res) => {
        getDB().get(`SELECT attachment_name, attachment FROM reports WHERE id=?`, [req.params.id], (err, row) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!row?.attachment) return res.status(404).json({ error: 'No file' });
            res.set('Content-Type', 'application/octet-stream');
            res.set('Content-Disposition', `attachment; filename="${String(row.attachment_name || 'schedule').replace(/["\\]/g, '_')}"`);
            res.send(row.attachment);
        });
    });

    // Admin: delete one.
    app.delete('/api/admin/reports/:id', requireAdmin, (req, res) => {
        getDB().run(`DELETE FROM reports WHERE id=?`, [req.params.id], function (err) {
            if (err) return res.status(500).json({ error: err.message });
            if (!this.changes) return res.status(404).json({ error: 'Not found' });
            res.json({ ok: true });
        });
    });
}

module.exports = register;
module.exports.cleanContext = cleanContext;
module.exports.cleanMessage = cleanMessage;
module.exports.DAILY_LIMIT = DAILY_LIMIT;
module.exports.fileUnreadSchedule = fileUnreadSchedule;
