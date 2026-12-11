// admin endpoints, moved out of server.js unchanged (2026-12-06). server.js calls this once, after
// everything it hands over exists, in the same spot the routes used to be registered from.
// ROOT: the project folder (server.js's own __dirname); file paths below are relative to it.
const ROOT = require('path').join(__dirname, '..');
// What's deployed, read once at startup: the commit the droplet's checkout is on and when it was made.
let _deployed = null;
try {
    const out = require('child_process').execSync('git log -1 --format=%h%x09%cI%x09%s', { cwd: ROOT, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim().split('\t');
    _deployed = { commit: out[0], at: out[1], subject: (out[2] || '').slice(0, 100) };
} catch (_) {}
// FAA NASR data: the cycle in data/nasr/airports.json; the next one is 28 days later (scripts/update-nasr-airports.js).
function _nasrCycle() {
    try {
        const cycle = JSON.parse(require('fs').readFileSync(require('path').join(ROOT, 'data', 'nasr', 'airports.json'), 'utf8')).cycle;
        const next = new Date(Date.parse(cycle + 'T00:00:00Z') + 28 * 86400000).toISOString().slice(0, 10);
        return { cycle, next };
    } catch (_) { return null; }
}

module.exports = function register(app, deps) {
    const {
        getDB, _resolvePilotToken, _getFriendsData, _unhideFromEachOther, _notifyPilot, express,
        _stuckDueSnapshot, tfms, netjets, _getOnDutyNetjetsPilots, tfdm, _liveCache,
        rosterPwOk, ROSTER_COOKIE, rosterAuth, cleanText, generateToken, rosterCookieOk,
        path, ejaFlightNumber, norm3Airport, _tfmsLegCancelled, _tfmsLegArrived, _tfmsLegFlown,
        _lookupTzForAirport, resolveNetjetsLegsForDisplay, _tfmsOnlyFlownLegs, _collapseSameDepartureLegs, localTZToUTC, _njLegFor,
        _njLegDone, _njFlyingLeg, _njHiddenReason, PORT, escHtml, copyText,
        upload, copy, addViewer, requireAdmin, _netjetsTourStartServer, getSchedaeroStatus,
        swim, stdds, fs, _errorTimes, _recentErrors, adsbStatus, pollerStatus,
    } = deps;

// Any pilot's current friends/incoming/outgoing -- powers the Friends toggle list in the admin
// edit-user modal.
app.get('/api/admin/friends/:pilotKey', (req, res) => {
    const db = getDB();
    _resolvePilotToken(req.query.token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin') return res.status(403).json({ error: 'Admin access required' });
        _getFriendsData(db, req.params.pilotKey, (err, data) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(data);
        });
    });
});

// Every friendship and pending request, plus each account's hidden-crew list, for the admin Friends tab.
app.get('/api/admin/friendships', (req, res) => {
    const db = getDB();
    _resolvePilotToken(req.query.token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin') return res.status(403).json({ error: 'Admin access required' });
        db.all(`SELECT pilot_key, name, role, color, shared_by, hidden_crew FROM pilots WHERE pilot_key != 'admin' ORDER BY name`, (err, pilots) => {
            if (err) return res.status(500).json({ error: err.message });
            db.all(`SELECT requester_key, recipient_key, status, created_at, responded_at FROM friend_requests`, (err2, links) => {
                if (err2) return res.status(500).json({ error: err2.message });
                res.json({
                    pilots: pilots.map(p => {
                        let hidden = [];
                        try { hidden = JSON.parse(p.hidden_crew || '[]'); } catch (_) {}
                        return { pilotKey: p.pilot_key, name: p.name, role: p.role, color: p.color, sharedBy: p.shared_by, hidden: Array.isArray(hidden) ? hidden : [] };
                    }),
                    links,
                });
            });
        });
    });
});

// Directly create an accepted friendship between pilotA and pilotB. If a pending request already
// exists in either direction, upgrade it instead of inserting a conflicting second row.
app.post('/api/admin/friends', (req, res) => {
    const db = getDB();
    const { token, pilotA, pilotB } = req.body;
    _resolvePilotToken(token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin') return res.status(403).json({ error: 'Admin access required' });
        if (!pilotA || !pilotB || pilotA === pilotB) return res.status(400).json({ error: 'Invalid pilots' });
        db.get(
            `SELECT * FROM friend_requests WHERE (requester_key=? AND recipient_key=?) OR (requester_key=? AND recipient_key=?)`,
            [pilotA, pilotB, pilotB, pilotA],
            (err, existing) => {
                if (err) return res.status(500).json({ error: err.message });
                const notifyBoth = () => {
                    _unhideFromEachOther(db, pilotA, pilotB);
                    db.all(`SELECT pilot_key, name FROM pilots WHERE pilot_key IN (?, ?)`, [pilotA, pilotB], (_, rows) => {
                        const nameOf = k => rows?.find(r => r.pilot_key === k)?.name || k;
                        _notifyPilot(db, pilotA, 'New connection', `Your admin connected you with ${nameOf(pilotB)}.`);
                        _notifyPilot(db, pilotB, 'New connection', `Your admin connected you with ${nameOf(pilotA)}.`);
                    });
                };
                if (existing) {
                    if (existing.status === 'accepted') return res.json({ success: true, status: 'accepted' });
                    return db.run(`UPDATE friend_requests SET status='accepted', responded_at=CURRENT_TIMESTAMP WHERE id=?`, [existing.id], err2 => {
                        if (err2) return res.status(500).json({ error: err2.message });
                        res.json({ success: true, status: 'accepted' });
                        notifyBoth();
                    });
                }
                db.run(`INSERT INTO friend_requests (requester_key, recipient_key, status, responded_at) VALUES (?, ?, 'accepted', CURRENT_TIMESTAMP)`,
                    [pilotA, pilotB], err3 => {
                        if (err3) return res.status(500).json({ error: err3.message });
                        res.json({ success: true, status: 'accepted' });
                        notifyBoth();
                    });
            }
        );
    });
});

// Directly remove any friendship (accepted or still-pending) between pilotA and pilotB.
app.delete('/api/admin/friends', (req, res) => {
    const db = getDB();
    const { token, pilotA, pilotB } = req.body;
    _resolvePilotToken(token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin') return res.status(403).json({ error: 'Admin access required' });
        if (!pilotA || !pilotB) return res.status(400).json({ error: 'Invalid pilots' });
        db.run(
            `DELETE FROM friend_requests WHERE (requester_key=? AND recipient_key=?) OR (requester_key=? AND recipient_key=?)`,
            [pilotA, pilotB, pilotB, pilotA],
            function(err) {
                if (err) return res.status(500).json({ error: err.message });
                // Hiding a non-friend changes nothing (nobody sees one), so an unfriend clears both sides' hides
                // of each other; otherwise they'd sit there as leftovers (Brett and Sam/Drew, 2026-12-07).
                _unhideFromEachOther(db, pilotA, pilotB);
                res.json({ success: true, removed: this.changes > 0 });
            }
        );
    });
});

app.post('/api/debug/stuck-due', express.json({ limit: '16kb' }), (req, res) => {
    const db = getDB();
    const b = req.body || {};
    const cs = String(b.callsign || '').toUpperCase().trim();
    const depMs = Number(b.depMs);
    if (!/^[A-Z0-9]{2,10}$/.test(cs) || !Number.isFinite(depMs) || Math.abs(Date.now() - depMs) > 2 * 24 * 60 * 60 * 1000) {
        return res.status(400).json({ error: 'bad report' });
    }
    _resolvePilotToken(b.token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        let server;
        try { server = _stuckDueSnapshot(cs); } catch (e) { server = { error: e.message }; }
        const day = new Date(depMs).toISOString().slice(0, 10);
        db.all('SELECT * FROM flight_log WHERE callsign=? AND day>=?', [cs, day], (e1, flightLog) => {
            db.all('SELECT * FROM flight_leg_log WHERE callsign=? AND day>=?', [cs, day], (e2, legLog) => {
                server.flightLog = flightLog || [];
                server.flightLegLog = legLog || [];
                const apt = a => (a == null ? null : String(a).toUpperCase().slice(0, 5));
                db.run(`INSERT OR IGNORE INTO stuck_due_log (callsign, dep_ms, origin, dest, arr_ms, view, reported_by, client_json, server_json, created_at)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                    [cs, depMs, apt(b.origin), apt(b.dest), Number.isFinite(Number(b.arrMs)) ? Number(b.arrMs) : null, String(b.view || '').slice(0, 10),
                     callerKey, JSON.stringify(b.seen ?? null).slice(0, 8000), JSON.stringify(server).slice(0, 16000), Date.now()],
                    function (err) {
                        if (err) return res.status(500).json({ error: err.message });
                        if (this.changes) console.log(`[stuck-due] ${cs} ${apt(b.origin) || '?'}->${apt(b.dest) || '?'} dep ${new Date(depMs).toISOString()} (${b.view || '?'}, ${callerKey})`);
                        res.json({ ok: true });
                    });
            });
        });
    });
});

// Admin: an airport's TFMS runway configuration and how old it is (routes ignore it after 3h).
app.get('/api/debug/airport-config/:apt', (req, res) => {
    _resolvePilotToken(req.query.token, getDB(), (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin') return res.status(403).json({ error: 'Admin access required' });
        const cfg = tfms.getAirportConfigRaw(req.params.apt);
        if (!cfg) return res.json({ airport: req.params.apt, config: null, note: 'No TFMS runway configuration received since the last restart' });
        const ageMin = Math.round((Date.now() - cfg.lastMsg) / 60000);
        res.json({ airport: req.params.apt, ageMin, usedForRoutes: ageMin <= 180, arrRunways: tfms.splitRunwayConf(cfg.arrRunwayConf), depRunways: tfms.splitRunwayConf(cfg.depRunwayConf), config: cfg });
    });
});

app.get('/api/debug/stuck-due', (req, res) => {
    const db = getDB();
    _resolvePilotToken(req.query.token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin') return res.status(403).json({ error: 'Admin access required' });
        const days = Math.min(Math.max(parseInt(req.query.days, 10) || 7, 1), 7);
        db.all('SELECT * FROM stuck_due_log WHERE created_at >= ? ORDER BY created_at DESC', [Date.now() - days * 86400000], (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json((rows || []).map(r => ({ ...r, client_json: undefined, server_json: undefined, seen: JSON.parse(r.client_json || 'null'), server: JSON.parse(r.server_json || 'null') })));
        });
    });
});

// TEMP — read-only inspector for NetJets auto-leg-creation: on-duty/tour-tail resolution, the
// derived callsign, EVERY auto-created segment for this tour (plural now -- _pollNetjetsLegCreation
// materializes every known leg concurrently, not one "current" row, see that function's header
// comment), and whatever TFDM/TFMS currently have cached for it. Same posture as the other debug
// endpoints above -- for verifying this against a real tour without guessing, not yet removed.
app.get('/api/debug/netjets/:pilotKey', (req, res) => {
    const db = getDB();
    _resolvePilotToken(req.query.token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin') return res.status(403).json({ error: 'Admin access required' });
        const todayStr = new Date().toISOString().slice(0, 10);
        _getOnDutyNetjetsPilots(db, todayStr, (onDuty) => {
            const nj = onDuty.find(p => p.pilotKey === req.params.pilotKey);
            if (!nj) return res.json({ onDuty: false });
            db.all(
                `SELECT id, departure_airport, arrival_airport, departure_time, arrival_time, auto_leg_complete, auto_leg_edited, auto_leg_key
                 FROM segments WHERE pilot_id=? AND auto_leg_key LIKE ? ORDER BY departure_time ASC`,
                [nj.pilotId, `${nj.callsign}|${nj.tourStart}|%`],
                (err, legs) => {
                    res.json({
                        onDuty: true, tourStart: nj.tourStart, tail: nj.tail, callsign: nj.callsign, startAirport: nj.startAirport,
                        legs: err ? [] : (legs || []),
                        tfdmLegs: tfdm.getAllLegs(nj.callsign),
                        tfmsLegTimes: tfms.getAllLegTimes(nj.callsign),
                        liveCache: _liveCache[nj.callsign]?.data || null,
                    });
                }
            );
        });
    });
});

// Health check
app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// App version — reads from package.json so only one place to update
app.get('/api/version', (req, res) => {
    res.json({ version: require('../package.json').version });
});

app.post('/crew-roster/login', express.urlencoded({ extended: false }), (req, res) => {
    if (rosterPwOk(req.body.password)) {
        res.setHeader('Set-Cookie', `roster_auth=${ROSTER_COOKIE}; Path=/crew-roster; HttpOnly; SameSite=Lax; Max-Age=2592000`);
        return res.redirect('/crew-roster');
    }
    res.redirect('/crew-roster?err=1');
});

// Add viewer from crew-roster page (form POST, no JS required)
app.post('/crew-roster/add-viewer', rosterAuth, express.urlencoded({ extended: false }), (req, res) => {
    const { firstName, lastName } = req.body;
    if (!firstName || !firstName.trim()) return res.redirect('/crew-roster?err=name');
    const db = getDB();
    const name = cleanText(lastName && lastName.trim() ? `${cleanText(firstName)} ${cleanText(lastName)}` : firstName);
    if (!name) return res.redirect('/crew-roster?err=name');
    const baseKey = firstName.trim().toLowerCase().replace(/[^a-z0-9]/g, '') || 'viewer';
    const token = generateToken();
    const tryInsert = (key, attempt) => {
        const finalKey = attempt === 0 ? key : `${key}${attempt}`;
        db.run(
            `INSERT INTO pilots (pilot_key, name, role, parser_type, token) VALUES (?, ?, 'viewer', 'none', ?)`,
            [finalKey, name, token],
            function(err) {
                if (err && err.message.includes('UNIQUE')) return tryInsert(key, attempt + 1);
                if (err) return res.redirect('/crew-roster?err=db');
                res.redirect(`/crew-roster?added=${encodeURIComponent(token)}`);
            }
        );
    };
    tryInsert(baseKey, 0);
});

// DB download — password-protected, for local dev sync
app.get('/admin/download-db', (req, res) => {
    if (!rosterCookieOk(req) && !rosterPwOk(req.query.pw)) return res.status(401).send('Unauthorized');
    res.download(path.join(ROOT, 'dispatch.db'), 'dispatch.db');
});

// Exploration tool for the NetJets research data -- type a tail (bare digits, e.g. "742") and
// see every leg currently captured for it: real TFDM per-leg data (origin/dest/offBlockTime/
// phase/delay, fully disambiguated per message) merged with the matching TFMS leg-times entry
// (ETD/ETA), sorted chronologically, current and future together. Nested under /crew-roster so
// it inherits that page's existing cookie-based auth without any change to the login/cookie code
// (rosterAuth's cookie is scoped to Path=/crew-roster). Read-only -- same posture as the
// /api/debug/* endpoints this reuses, just a human-readable page instead of raw JSON.
app.get('/crew-roster/netjets-lookup', rosterAuth, async (req, res) => {
    const rawTail = (req.query.tail || '').trim();
    const db = getDB();
    const dbAll = (sql, params) => new Promise(resolve => db.all(sql, params, (err, rows) => resolve(err ? [] : (rows || []))));
    // CrewSync pilots who've saved each tail for a tour (most recent first) -- labels the tail list
    // and, on a tail page, which pilot's real schedule to compare against.
    const tailPilots = new Map(); // digits -> [{ name, pilot_key, pilot_id, tour_start_date }]
    for (const r of await dbAll(`SELECT t.tail, t.tour_start_date, p.id AS pilot_id, p.pilot_key, p.name FROM pilot_tour_tail t JOIN pilots p ON p.id=t.pilot_id ORDER BY t.tour_start_date DESC`, [])) {
        const d = String(r.tail || '').replace(/\D/g, '');
        if (!d) continue;
        if (!tailPilots.has(d)) tailPilots.set(d, []);
        tailPilots.get(d).push(r);
    }
    // Each pilot's current tour = their latest saved tour that has started (rows are newest-first)
    const todayUtc = new Date().toISOString().slice(0, 10);
    const currentTourByPilot = new Map();
    for (const rows of tailPilots.values()) for (const r of rows) {
        if (r.tour_start_date > todayUtc) continue;
        const cur = currentTourByPilot.get(r.pilot_id);
        if (!cur || r.tour_start_date > cur) currentTourByPilot.set(r.pilot_id, r.tour_start_date);
    }
    // A tail flying outside the lower 48 + Canada files/flies under its bare N-number instead of
    // EJA#### (raised directly) -- the tail-list links below pass that literal callsign straight
    // through via ?tail=, so it must be recognized as-is before falling back to the normal
    // digits-only "742" search box input, which would otherwise strip N22QS down to a wrong "22".
    // One page per TAIL, covering both callsigns it flies under (requested directly): EJA#### in
    // the lower 48 + Canada, the bare N####QS anywhere else. "22", "EJA22" and "N22QS" all land here.
    const digits = rawTail.replace(/\D/g, '');
    const cs = digits ? ejaFlightNumber(digits) : null;
    const tailCs = digits ? `N${digits}QS` : null;
    const norm = norm3Airport;
    const nowMs = Date.now();
    const fmtDate = d => `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
    // Default window: 3 days back through 2 days ahead -- wide enough to see a whole tour's worth
    // of filed/flown comparison without the page defaulting to showing nothing.
    const defaultFrom = fmtDate(new Date(nowMs - 3 * 86400000));
    const defaultTo = fmtDate(new Date(nowMs + 2 * 86400000));
    const fromStr = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || '') ? req.query.from : defaultFrom;
    const toStr = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || '') ? req.query.to : defaultTo;
    const fromMs = new Date(fromStr + 'T00:00:00Z').getTime();
    const toMs = new Date(toStr + 'T23:59:59Z').getTime();
    const qs = `from=${fromStr}&to=${toStr}`;

    let bodyHtml = '';
    if (!cs) {
        // No tail picked yet -- list every tail with ANY captured data (research fleet, not just
        // real on-duty pilots) so this can validate leg-creation logic at scale, not just against
        // the one or two real tours this app currently has. Requested directly: "I don't have
        // many NJ users on tour to try."
        const tfdmTails = tfdm.getCallsignsWithLegs();
        const tfmsTails = tfms.getCallsignsWithLegTimes();
        // Grouped by tail digits -- EJA22 and N22QS are the same aircraft, one row.
        const byTail = new Map();
        const add = (t, field) => {
            const d = t.callsign.replace(/\D/g, '');
            const row = byTail.get(d) || { digits: d, callsigns: new Set(), tfdmLegs: 0, tfmsLegs: 0, lastMs: 0 };
            row.callsigns.add(t.callsign); row[field] += t.legCount; row.lastMs = Math.max(row.lastMs, t.lastMs);
            byTail.set(d, row);
        };
        for (const t of tfdmTails) add(t, 'tfdmLegs');
        for (const t of tfmsTails) add(t, 'tfmsLegs');
        const tails = [...byTail.values()].sort((a, b) => b.lastMs - a.lastMs);
        const tailRows = tails.length ? tails.map(t => {
            const ageMin = Math.round((nowMs - t.lastMs) / 60000);
            const intl = t.callsigns.has(`N${t.digits}QS`) ? ` <span style="color:#fbbf24;font-size:10px;font-weight:400">intl legs</span>` : '';
            // Which tour, not just who: a pilot's tail history otherwise labels every tail they've
            // ever saved (Mack's 10/30 test tour on 815 still read as "Mack"). Current = the pilot's
            // latest tour that has started.
            const rowsForTail = tailPilots.get(t.digits) || [];
            const currentHere = new Set(rowsForTail.filter(c => currentTourByPilot.get(c.pilot_id) === c.tour_start_date).map(c => c.pilot_id));
            const crewTag = rowsForTail.filter((c, i, all) => currentHere.has(c.pilot_id)
                    ? currentTourByPilot.get(c.pilot_id) === c.tour_start_date          // current pilot: just the current tag
                    : all.findIndex(x => x.pilot_id === c.pilot_id) === i)             // past pilot: their latest tour only
                .map(c => {
                const name = (c.name || c.pilot_key).split(' ')[0];
                if (currentTourByPilot.get(c.pilot_id) === c.tour_start_date) return ` <span style="color:#a78bfa;font-size:10px;font-weight:700">· ${name} · current</span>`;
                const d = new Date(c.tour_start_date + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
                return ` <span style="color:#52525b;font-size:10px">· ${name} · ${d} tour</span>`;
            }).join('');
            return `<tr style="border-bottom:1px solid #27272a">
                <td style="padding:8px 12px"><a href="?tail=${t.digits}&${qs}" style="color:#60a5fa;font-weight:700;text-decoration:none">N${t.digits}QS · EJA${t.digits}</a>${intl}${crewTag}</td>
                <td style="padding:8px 12px;color:#a1a1aa">${t.tfdmLegs}</td>
                <td style="padding:8px 12px;color:#a1a1aa">${t.tfmsLegs}</td>
                <td style="padding:8px 12px;color:#52525b;font-size:11px">${ageMin < 60 ? ageMin + 'm ago' : Math.round(ageMin/60) + 'h ago'}</td>
            </tr>`;
        }).join('') : `<tr><td colspan="4" style="padding:24px;text-align:center;color:#71717a">No tails captured yet.</td></tr>`;
        bodyHtml = `<div style="color:#71717a;font-size:13px;margin-bottom:12px">${tails.length} tail${tails.length===1?'':'s'} with captured data — pick one, or search a tail's digits above.</div>
        <table><thead><tr><th>Tail · callsign</th><th>TFDM legs</th><th>TFMS legs</th><th>Last seen</th></tr></thead>
        <tbody>${tailRows}</tbody></table>`;
    } else {
        const allLegsRaw = [cs, tailCs].flatMap(c => tfdm.getAllLegs(c).map(l => ({ ...l, cs: c })));
        const legTimesRaw = [cs, tailCs].flatMap(c => tfms.getAllLegTimes(c).map(l => ({ ...l, cs: c })));
        const inRange = ms => ms != null && ms >= fromMs && ms <= toMs;
        const allLegs = allLegsRaw.filter(l => inRange(l.scheduledDepMs));
        const legTimes = legTimesRaw.filter(l => inRange(l.scheduledDepMs));
        const faLink = `https://flightaware.com/live/flight/${cs}`;

        // "Filed" -- every raw entry from both feeds in this window, unfiltered: each TFDM leg (with
        // its matching TFMS times attached), plus every TFMS leg TFDM has no entry for at all
        // (untowered fields, cancelled plans) -- those previously never appeared here.
        const filedDepMs = l => (l.offBlockTime ? Date.parse(l.offBlockTime) : null) ?? l.scheduledDepMs ?? 0;
        const tfmsOnlyPhase = t => _tfmsLegCancelled(t) ? 'CANCELLED' : _tfmsLegArrived(t) ? 'ARRIVED' : _tfmsLegFlown(t) ? 'DEPARTED' : 'FILED';
        const merged = [
            ...allLegs.map(l => {
                const times = legTimes.find(lt => norm(lt.origin) === norm(l.origin) && norm(lt.dest) === norm(l.dest)) || null;
                return { ...l, times, source: times ? 'TFDM + TFMS' : 'TFDM' };
            }),
            ...legTimes.filter(lt => !allLegs.some(l => norm(l.origin) === norm(lt.origin) && norm(l.dest) === norm(lt.dest)))
                .map(lt => ({ origin: lt.origin, dest: lt.dest, scheduledDepMs: lt.scheduledDepMs, flightState: tfmsOnlyPhase(lt), times: lt, source: 'TFMS', cs: lt.cs })),
        ].sort((a, b) => filedDepMs(a) - filedDepMs(b)); // same time the Scheduled column shows

        // Local time at the airport, like FlightAware shows it, with UTC underneath for the raw value.
        const fmtLocal = (t, apt, withDate = true) => {
            if (!t) return '—';
            const d = new Date(t);
            if (isNaN(d)) return '—';
            const tz = _lookupTzForAirport(norm(apt));
            const z = `<div style="font-size:10px;color:#52525b">${d.toISOString().slice(withDate ? 5 : 11, 16).replace('T', ' ')}Z</div>`;
            if (!tz) return d.toISOString().slice(withDate ? 5 : 11, 16).replace('T', ' ') + 'Z';
            const opts = { timeZone: tz, hour: 'numeric', minute: '2-digit', timeZoneName: 'short', ...(withDate ? { month: 'short', day: 'numeric' } : {}) };
            return d.toLocaleString('en-US', opts) + z;
        };
        const localDay = (t, apt) => {
            const tz = _lookupTzForAirport(norm(apt));
            return t ? new Date(t).toLocaleDateString('en-US', { timeZone: tz || 'UTC', weekday: 'short', month: 'short', day: 'numeric' }) : '';
        };
        const dayRow = (label, cols) => `<tr><td colspan="${cols}" style="padding:14px 12px 6px;color:#e4e4e7;font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.06em;border-bottom:1px solid #3f3f46">${label}</td></tr>`;
        // What proves this leg flew: TFMS departure/arrival/radar-track events, TFDM movement.
        const evidence = l => {
            const chips = [];
            const t = l.times || {};
            if (t.departedAt) chips.push('dep');
            if (_tfmsLegArrived(t)) chips.push('arr');
            if (t.tracked) chips.push('radar');
            if (/TAXI_OUT|DEPARTED|TAKEOFF|LUAW|QUEUE|EN_ROUTE|ON_FINAL|ARRIVAL|TAXI_IN/.test(l.source !== 'TFMS' ? (l.flightState || '') : '')) chips.push('TFDM');
            return chips.length ? chips.map(c => `<span style="display:inline-block;padding:1px 6px;margin:1px;border-radius:9px;background:#14532d;color:#86efac;font-size:10px">${c}</span>`).join('')
                : '<span style="color:#52525b;font-size:11px">none</span>';
        };
        let lastFiledDay = null;
        const filedRows = merged.length ? merged.map(l => {
            const dep = l.offBlockTime ? new Date(l.offBlockTime) : (l.scheduledDepMs != null ? new Date(l.scheduledDepMs) : null);
            const dayLabel = dep ? localDay(dep, l.origin) : '';
            const sep = dayLabel && dayLabel !== lastFiledDay ? dayRow(dayLabel, 9) : '';
            lastFiledDay = dayLabel || lastFiledDay;
            const etd = l.times?.etd || l.times?.igtd || null;
            const eta = l.times?.eta || null;
            const etaFallback = !eta && l.estArrivalTime ? l.estArrivalTime : null;
            const isPast = dep && dep.getTime() < nowMs;
            const stateColor = l.flightState === 'CANCELLED' ? '#71717a' : /EN_ROUTE|DEPARTED|ARRIVED|ON_FINAL|TAXI/.test(l.flightState || '') ? '#4ade80' : isPast ? '#71717a' : '#60a5fa';
            const confTag = (type) => type === 'ACTUAL' ? ' <span style="color:#4ade80;font-size:10px">(actual)</span>' : type ? ` <span style="color:#71717a;font-size:10px">(${type.toLowerCase()})</span>` : '';
            const tfmsDiversion = l.times?.diversionIndicator && l.times.diversionIndicator !== 'NO_DIVERSION';
            return `${sep}<tr style="border-bottom:1px solid #27272a">
                <td style="padding:10px 12px;font-weight:700">${l.origin || '?'} → ${l.dest || '?'}${l.times?.gufi ? `<div style="font-size:9px;color:#3f3f46;font-weight:400">${l.times.gufi}</div>` : ''}</td>
                <td style="padding:10px 12px;color:#a1a1aa">${dep ? fmtLocal(dep, l.origin, false) : '—'}</td>
                <td style="padding:10px 12px;color:${stateColor};font-weight:700">${l.flightState || '—'}${l.source !== 'TFMS' && _tfmsLegCancelled(l.times) ? ' <span style="color:#f87171">· CANCELLED (TFMS)</span>' : ''}${(l.isDiversion || tfmsDiversion) ? ' <span style="color:#f87171">⚠ DIVERSION</span>' : ''}</td>
                <td style="padding:10px 12px;color:#a1a1aa">${l.departureDelayMin != null ? l.departureDelayMin + 'm' : '—'}</td>
                <td style="padding:10px 12px;color:#93c5fd">${etd ? fmtLocal(etd, l.origin, false) + confTag(l.times?.etdType) : '—'}</td>
                <td style="padding:10px 12px;color:#93c5fd">${eta ? fmtLocal(eta, l.dest, false) + confTag(l.times?.etaType) : etaFallback ? `${fmtLocal(etaFallback, l.dest, false)} <span style="color:#52525b;font-size:10px">(TFDM)</span>` : '—'}</td>
                <td style="padding:10px 12px">${evidence(l)}</td>
                <td style="padding:10px 12px;color:${/^N/.test(l.cs || '') ? '#fbbf24' : '#a1a1aa'};font-size:11px;white-space:nowrap">${l.cs || '—'}</td>
                <td style="padding:10px 12px;color:#71717a;font-size:11px;white-space:nowrap">${l.source}</td>
            </tr>`;
        }).join('') : `<tr><td colspan="9" style="padding:20px;text-align:center;color:#71717a">No candidates filed in this window.</td></tr>`;

        // "Resolved" -- the same chain-consistency filter _pollNetjetsLegCreation() actually
        // applies, run read-only against this window so leg-creation logic can be validated at
        // fleet scale without a real on-duty pilot tracking this tail.
        const resolved = resolveNetjetsLegsForDisplay([...allLegs, ..._tfmsOnlyFlownLegs(_collapseSameDepartureLegs(allLegs, legTimes), legTimes, -Infinity)].sort((a, b) => (a.scheduledDepMs || 0) - (b.scheduledDepMs || 0)), legTimes);
        const statusColor = { real: '#4ade80', filtered: '#f87171', cancelled: '#71717a', 'no-time': '#52525b' };
        const statusLabel = { real: 'REAL', filtered: 'FILTERED OUT', cancelled: 'CANCELLED', 'no-time': 'NO TIME YET' };
        // Raised directly: "resolved" (survived the chain-consistency filter) isn't the same claim
        // as "actually confirmed flown" -- confirmed real tail-23 case, 3 legs resolved for 11/1
        // with FlightAware showing nothing flown since 10/31. Same 3h grace period as the day
        // map's own "never seen flying" rule (_legState rule 8 in app.html) before calling a
        // still-unconfirmed past-due leg suspicious rather than just "hasn't happened yet."
        const CONFIRM_GRACE_MS = 3 * 60 * 60 * 1000;
        const confirmLabel = (r) => {
            if (r.status !== 'real') return '';
            if (r.confirmed) return '<span style="color:#4ade80;font-weight:700">✓ confirmed flown</span>';
            const depMs = r.depTime ? new Date(r.depTime).getTime() : null;
            if (depMs != null && nowMs - depMs > CONFIRM_GRACE_MS) return '<span style="color:#f87171;font-weight:700">⚠ never confirmed</span>';
            return '<span style="color:#71717a">— upcoming</span>';
        };
        let lastResolvedDay = null;
        const resolvedRows = resolved.length ? resolved.map(r => {
            const dayLabel = r.depTime ? localDay(r.depTime, r.origin) : '';
            const sep = dayLabel && dayLabel !== lastResolvedDay ? dayRow(dayLabel, 6) : '';
            lastResolvedDay = dayLabel || lastResolvedDay;
            return `${sep}<tr style="border-bottom:1px solid #27272a">
                <td style="padding:10px 12px;font-weight:700">${r.origin || '?'} → ${r.dest || '?'}${r.supersededDest ? `<div style="font-size:9px;color:#71717a">superseded: ${r.origin}→${r.supersededDest}</div>` : ''}</td>
                <td style="padding:10px 12px;color:#a1a1aa">${r.depTime ? fmtLocal(r.depTime, r.origin, false) : '—'}</td>
                <td style="padding:10px 12px;color:#93c5fd">${r.arrTime ? fmtLocal(r.arrTime, r.dest, false) : '—'}</td>
                <td style="padding:10px 12px;color:${statusColor[r.status]};font-weight:700">${statusLabel[r.status]}</td>
                <td style="padding:10px 12px;font-size:11px">${confirmLabel(r)}</td>
                <td style="padding:10px 12px;color:#52525b;font-size:11px">${r.reason || ''}</td>
            </tr>`;
        }).join('') : `<tr><td colspan="6" style="padding:20px;text-align:center;color:#71717a">Nothing resolved in this window.</td></tr>`;

        // What actually got created on a CrewSync pilot's schedule for this tail -- the real result
        // to hold against Resolved (the simulation) and FlightAware (the truth).
        const crew = tailPilots.get(digits) || [];
        let scheduleHtml = '';
        if (crew.length) {
            const pilotIds = [...new Set(crew.map(c => c.pilot_id))];
            const segs = await dbAll(
                `SELECT s.departure_time, s.arrival_time, s.departure_airport, s.arrival_airport, s.flight_number, s.auto_leg_key, s.auto_leg_complete, s.auto_leg_cancelled, s.auto_leg_edited, s.is_manual, p.name, p.pilot_key
                 FROM segments s JOIN pilots p ON p.id=s.pilot_id
                 WHERE s.pilot_id IN (${pilotIds.map(() => '?').join(',')}) AND s.type='flight'
                   AND (s.auto_leg_key LIKE ? OR s.flight_number IN (?, ?) OR UPPER(s.tail) IN (?, ?))
                 ORDER BY s.departure_time ASC`,
                [...pilotIds, `${cs}|%`, cs, tailCs, digits, tailCs]);
            // Auto legs are stored in UTC (Z); a pilot-edited row is local airport time with no Z,
            // which new Date() in Node would misread as UTC.
            const realTime = (t, apt) => {
                if (!t) return null;
                if (/Z$|[+-]\d\d:?\d\d$/.test(t)) return new Date(t);
                const tz = _lookupTzForAirport(norm(apt));
                return new Date(tz ? localTZToUTC(t.slice(0, 19).replace(/[-:]/g, ''), tz) : t + 'Z');
            };
            const inWindow = segs
                .map(s => ({ ...s, dep: realTime(s.departure_time, s.departure_airport), arr: realTime(s.arrival_time, s.arrival_airport) }))
                .filter(s => s.dep && s.dep.getTime() >= fromMs && s.dep.getTime() <= toMs)
                .sort((a, b) => a.dep - b.dep);
            let lastSchedDay = null;
            const rows = inWindow.map(s => {
                const dayLabel = localDay(s.dep, s.departure_airport);
                const sep = dayLabel !== lastSchedDay ? dayRow(dayLabel, 5) : '';
                lastSchedDay = dayLabel;
                // Same leg logic as the app. auto_leg_complete is only set on landing, so it can't show airborne.
                const nowMs = Date.now();
                const tfmsLeg = _njLegFor(s.flight_number, s.departure_airport, s.arr?.getTime(), s.arrival_airport);
                const legDone = tfmsLeg && _njLegDone(tfmsLeg, tfms.getAllLegTimes(s.flight_number), nowMs);
                const legFlying = tfmsLeg && !legDone && _njFlyingLeg(s.flight_number, nowMs)?.key === tfmsLeg.key;
                const state = s.auto_leg_cancelled
                    ? `<span style="color:#71717a">${_njHiddenReason(s, [...tfms.getAllLegTimes(cs), ...tfms.getAllLegTimes(tailCs)], s.dep?.getTime())}</span>`
                    : s.auto_leg_complete || legDone ? '<span style="color:#4ade80;font-weight:700">✓ flown</span>'
                    : legFlying ? '<span style="color:#22c55e;font-weight:700">✈ airborne</span>'
                    : '<span style="color:#60a5fa">scheduled</span>';
                const origin = s.auto_leg_edited ? 'edited by pilot' : s.auto_leg_key ? 'auto' : 'manual';
                return `${sep}<tr style="border-bottom:1px solid #27272a">
                    <td style="padding:10px 12px;font-weight:700">${s.departure_airport} → ${s.arrival_airport || '?'}</td>
                    <td style="padding:10px 12px;color:#a1a1aa">${fmtLocal(s.dep, s.departure_airport, false)}</td>
                    <td style="padding:10px 12px;color:#93c5fd">${fmtLocal(s.arr, s.arrival_airport, false)}</td>
                    <td style="padding:10px 12px;font-size:11px">${state}</td>
                    <td style="padding:10px 12px;color:#71717a;font-size:11px">${(s.name || s.pilot_key).split(' ')[0]} · ${origin} · ${s.flight_number || ''}</td>
                </tr>`;
            }).join('') || `<tr><td colspan="5" style="padding:20px;text-align:center;color:#71717a">Nothing on a pilot's schedule in this window.</td></tr>`;
            scheduleHtml = `<h2 style="font-size:14px;margin:24px 0 8px;color:#e4e4e7">On the pilot's schedule — what CrewSync actually created</h2>
            <table><thead><tr><th>Route</th><th>Dep</th><th>Arr</th><th>State</th><th>Pilot · source · callsign</th></tr></thead>
            <tbody>${rows}</tbody></table>`;
        }

        bodyHtml = `<div style="color:#71717a;font-size:13px;margin-bottom:4px">Tail <b style="color:#e4e4e7">${tailCs}</b> · callsigns <b style="color:#e4e4e7">${cs}</b> (lower 48 + Canada) and <b style="color:#fbbf24">${tailCs}</b> (international)
            · FlightAware: <a href="${faLink}" target="_blank" rel="noopener" style="color:#60a5fa">${cs} ↗</a> <a href="https://flightaware.com/live/flight/${tailCs}" target="_blank" rel="noopener" style="color:#60a5fa">${tailCs} ↗</a>
            · <a href="?${qs}" style="color:#60a5fa">← all tails</a></div>
        <h2 style="font-size:14px;margin:20px 0 8px;color:#e4e4e7">Filed — every TFDM and TFMS entry, unfiltered</h2>
        <table><thead><tr><th>Route</th><th>Scheduled</th><th>Phase</th><th>Delay</th><th>ETD</th><th>ETA</th><th>Evidence</th><th>Callsign</th><th>Source</th></tr></thead>
        <tbody>${filedRows}</tbody></table>
        <h2 style="font-size:14px;margin:24px 0 8px;color:#e4e4e7">Resolved — what would make sense on a pilot's schedule with this tail</h2>
        <table><thead><tr><th>Route</th><th>Dep</th><th>Arr</th><th>Status</th><th>Confirmed?</th><th>Why</th></tr></thead>
        <tbody>${resolvedRows}</tbody></table>${scheduleHtml}`;
    }

    res.send(`<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>NetJets Lookup</title>
    <style>
        body{background:#0a0a0b;color:#e4e4e7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;max-width:900px;margin:0 auto;padding:24px 16px}
        h1{font-size:18px;margin-bottom:4px}
        .sub{color:#71717a;font-size:13px;margin-bottom:20px}
        form{display:flex;gap:8px;margin-bottom:24px;flex-wrap:wrap;align-items:center}
        input{background:#18181b;border:1px solid #3f3f46;color:#e4e4e7;padding:10px 12px;border-radius:8px;font-size:14px}
        input[type=text]{flex:1;min-width:120px}
        label{color:#71717a;font-size:11px;text-transform:uppercase;letter-spacing:.04em}
        button{background:#3b82f6;color:#fff;border:none;padding:10px 18px;border-radius:8px;font-weight:700;font-size:15px;cursor:pointer}
        table{width:100%;border-collapse:collapse;font-size:13px}
        th{text-align:left;padding:8px 12px;color:#71717a;font-size:11px;text-transform:uppercase;letter-spacing:.04em;border-bottom:1px solid #3f3f46}
        a{text-decoration:none}
    </style></head><body>
    <h1>NetJets Tail Lookup</h1>
    <div class="sub">Compare what SWIM filed against what leg-creation would actually keep, over any date range — research/validation tool, fleet-wide.</div>
    <form method="GET">
        <input type="text" name="tail" value="${rawTail.replace(/"/g,'')}" placeholder="e.g. 742">
        <label>From</label><input type="date" name="from" value="${fromStr}">
        <label>To</label><input type="date" name="to" value="${toStr}">
        <button type="submit">Search</button>
    </form>
    ${bodyHtml}
    </body></html>`);
});

// Admin user list — password-protected HTML page
app.get('/crew-roster', rosterAuth, (req, res) => {
    const db = getDB();
    const addedToken = req.query.added || '';
    const addErr     = req.query.err   || '';
    db.all(`SELECT pilot_key, name, base, home_airport, role, token, last_active FROM pilots ORDER BY pilot_key='admin' DESC, name`, (err, rows) => {
        if (err) return res.status(500).send(err.message);
        const host   = req.headers.host || `localhost:${PORT}`;
        const proto  = req.headers['x-forwarded-proto'] || req.protocol || 'http';
        const origin = `${proto}://${host}`;
        const fmtActive = (iso) => {
            if (!iso) return 'Never';
            const diff = Date.now() - new Date(iso).getTime();
            const mins = Math.floor(diff / 60000);
            if (mins < 2)   return 'Just now';
            if (mins < 60)  return `${mins}m ago`;
            const hrs = Math.floor(mins / 60);
            if (hrs < 24)   return `${hrs}h ago`;
            const days = Math.floor(hrs / 24);
            const dateStr = new Date(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
            if (days < 7)   return `${days}d ago · ${dateStr}`;
            return dateStr;
        };
        const activeColor = (iso) => {
            if (!iso) return '#52525b';
            const hrs = (Date.now() - new Date(iso).getTime()) / 3600000;
            if (hrs < 1)   return '#22c55e';  // green   — within 1h
            if (hrs < 24)  return '#84cc16';  // lime    — same day
            if (hrs < 72)  return '#eab308';  // yellow  — 1–3 days
            if (hrs < 168) return '#f97316';  // orange  — 3–7 days
            return '#ef4444';                  // red     — over a week
        };
        const cards = rows.map(r => {
            const link = `${origin}/app?u=${r.token}`;
            const isViewer = r.role === 'viewer';
            const initials = isViewer ? '👁' : r.name.split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase();
            const avatarBg = isViewer ? '#064e3b' : '#1e3a5f';
            const avatarColor = isViewer ? '#34d399' : '#60a5fa';
            const sub = isViewer
                ? `${escHtml(r.pilot_key)} · View only`
                : escHtml([r.pilot_key, r.base && `base ${r.base}`, r.home_airport && r.home_airport !== r.base && `home ${r.home_airport}`].filter(Boolean).join(' · '));
            const activeStr = fmtActive(r.last_active);
            const dotColor = activeColor(r.last_active);
            const cardBorder = isViewer ? '#166534' : '#27272a';
            return `<div style="background:#111113;border:1px solid ${cardBorder};border-radius:14px;padding:16px;display:flex;flex-direction:column;gap:12px">
  <div style="display:flex;align-items:center;gap:12px">
    <div style="width:40px;height:40px;border-radius:10px;background:${avatarBg};color:${avatarColor};display:flex;align-items:center;justify-content:center;font-weight:900;font-size:${isViewer?'18':'13'}px;flex-shrink:0">${initials}</div>
    <div style="flex:1">
      <div style="font-weight:800;font-size:15px;color:#fff">${escHtml(r.name)}</div>
      <div style="font-size:11px;color:#52525b;font-weight:600;margin-top:2px">${sub}</div>
    </div>
    <div style="display:flex;align-items:center;gap:5px;flex-shrink:0">
      <div style="width:7px;height:7px;border-radius:50%;background:${dotColor}"></div>
      <span style="font-size:11px;color:${dotColor};white-space:nowrap;font-weight:700">${activeStr}</span>
    </div>
  </div>
  <div style="display:flex;gap:8px;align-items:center;background:#09090b;border:1px solid #1c1c1f;border-radius:8px;padding:8px 10px">
    <span style="flex:1;font-size:11px;color:#71717a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,monospace">${link}</span>
    <button onclick="copyText('${link}',this)" style="flex-shrink:0;background:#1d4ed8;border:none;color:#fff;border-radius:6px;padding:5px 12px;cursor:pointer;font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.04em">Copy</button>
    <a href="${link}" target="_blank" style="flex-shrink:0;background:#18181b;color:#a1a1aa;border:1px solid #27272a;border-radius:6px;padding:5px 12px;font-size:11px;font-weight:800;text-transform:uppercase;letter-spacing:.04em;text-decoration:none">Open</a>
  </div>
</div>`;
        }).join('');
        res.send(`<!DOCTYPE html>
<html lang="en"><head>
<meta charset="utf-8"><title>CrewSync · Roster</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:system-ui,-apple-system,sans-serif;background:#09090b;color:#e4e4e7;min-height:100vh;padding:2rem 1rem}
.wrap{max-width:640px;margin:0 auto}
.header{display:flex;align-items:center;gap:8px;margin-bottom:1.5rem}
.logo{font-size:1.1rem;font-weight:900;color:#3b82f6;text-transform:uppercase;letter-spacing:.05em;font-style:italic}
.header-sub{font-size:.65rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:#52525b;margin-top:2px}
.cards{display:flex;flex-direction:column;gap:10px}
.add-viewer{margin-top:2rem;padding:16px;background:#052e16;border:1px solid #166534;border-radius:14px}
.add-viewer-label{font-size:.7rem;font-weight:800;text-transform:uppercase;letter-spacing:.1em;color:#34d399;margin-bottom:5px}
.add-viewer-desc{font-size:.75rem;color:#6ee7b7;margin-bottom:12px;line-height:1.45}
.add-viewer-row{display:flex;gap:8px;flex-wrap:wrap}
.add-viewer-input{flex:1;min-width:110px;padding:8px 12px;background:#09090b;border:1px solid #166534;border-radius:8px;color:#e4e4e7;font-size:.85rem;outline:none}
.add-viewer-input:focus{border-color:#34d399}
.btn-add{padding:8px 16px;background:#166534;border:none;color:#34d399;border-radius:8px;font-size:.8rem;font-weight:800;text-transform:uppercase;letter-spacing:.05em;cursor:pointer;white-space:nowrap}
.btn-add:hover{background:#15803d}
#v-result{margin-top:10px;font-size:.75rem;color:#34d399;display:none;line-height:1.4}
</style>
</head><body>
<div class="wrap">
  <div class="header">
    <img src="/icon.svg" width="36" height="36" style="border-radius:9px;flex-shrink:0" alt="">
    <div><div class="logo">CrewSync</div><div class="header-sub">Crew Roster</div></div>
  </div>
  <div class="cards">${cards}</div>
  <div class="add-viewer">
    <div class="add-viewer-label">Add View-Only Guest</div>
    <p class="add-viewer-desc">View-only guests can see all crew schedules but cannot upload, edit, or add flights. They get their own "Your Crew" filter to choose who they follow.</p>
    ${addErr ? `<p style="color:#f87171;font-size:.8rem;margin-bottom:8px">Error adding viewer — try again.</p>` : ''}
    ${addedToken ? `<div style="margin-bottom:12px;padding:10px 12px;background:#052e16;border:1px solid #16a34a;border-radius:8px;font-size:.8rem;color:#34d399">
      Viewer added! Link: <strong style="color:#fff;word-break:break-all">${origin}/app?u=${addedToken}</strong>
      <button onclick="copyText('${origin}/app?u=${addedToken}',this)" style="display:block;margin-top:6px;background:#166534;border:none;color:#34d399;border-radius:6px;padding:4px 12px;cursor:pointer;font-size:.75rem;font-weight:800">Copy Link</button>
    </div>` : ''}
    <form method="POST" action="/crew-roster/add-viewer" class="add-viewer-row">
      <input name="firstName" placeholder="First name" class="add-viewer-input" required>
      <input name="lastName" placeholder="Last name (optional)" class="add-viewer-input">
      <button type="submit" class="btn-add">Add Viewer</button>
    </form>
  </div>
</div>
<script>
function copyText(t,btn){
  var prev=btn.textContent;
  if(navigator.clipboard&&location.protocol==='https:'){
    navigator.clipboard.writeText(t).then(()=>{btn.textContent='✓ Copied';setTimeout(()=>btn.textContent=prev,1800);});
  } else {
    var ta=document.createElement('textarea');ta.value=t;ta.style.cssText='position:fixed;opacity:0';
    document.body.appendChild(ta);ta.select();
    try{document.execCommand('copy');btn.textContent='✓ Copied';setTimeout(()=>btn.textContent=prev,1800);}catch(e){}
    document.body.removeChild(ta);
  }
}
</script>
</body></html>`);
    });
});

app.get('/admin/users', (req, res) => {
    const db = getDB();
    const { token } = req.query;
    if (!token) return res.status(401).send('Token required');

    db.get(`SELECT token FROM pilots WHERE pilot_key='admin'`, (err, admin) => {
        if (err || !admin || admin.token !== token) return res.status(403).send('Invalid token');

        db.all(`SELECT pilot_key, name, base, home_airport, role, token FROM pilots WHERE pilot_key != 'admin' ORDER BY name`, (err, rows) => {
            if (err) return res.status(500).send(err.message);

            const host = req.headers.host || `localhost:${PORT}`;
            const proto = req.headers['x-forwarded-proto'] || 'http';
            const origin = `${proto}://${host}`;
            const adminLink = `${origin}/admin/users?token=${token}`;

            const cards = rows.map(u => {
                const link = `${origin}/app?u=${u.token}`;
                const initials = (u.name || '').split(' ').map(w => w[0]).join('').slice(0, 2);
                const isViewer = u.role === 'viewer';
                const sub = isViewer
                    ? `${escHtml(u.pilot_key)} · View only`
                    : escHtml([u.base, u.home_airport && u.home_airport !== u.base ? `home ${u.home_airport}` : null, u.role].filter(Boolean).join(' · '));
                const avatarBg = isViewer ? '#064e3b' : '#1e3a5f';
                const avatarColor = isViewer ? '#34d399' : '#60a5fa';
                return `<div class="card">
  <div class="card-header">
    <div class="avatar" style="background:${avatarBg};color:${avatarColor}">${isViewer ? '👁' : initials}</div>
    <div>
      <div class="name">${escHtml(u.name)}</div>
      <div class="sub">${sub || u.pilot_key}</div>
    </div>
  </div>
  <div class="link-row">
    <div class="link-box" id="link-${u.pilot_key}">${link}</div>
    <button class="btn-copy" onclick="copy('${u.pilot_key}','${link}',this)">Copy</button>
    <a class="btn-open" href="${link}" target="_blank">Open</a>
  </div>
</div>`;
            }).join('');

            res.send(`<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>CrewSync · Users</title>
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:system-ui,-apple-system,sans-serif;background:#09090b;color:#e4e4e7;min-height:100vh;padding:2rem 1rem}
.wrap{max-width:640px;margin:0 auto}
.header{display:flex;align-items:center;gap:12px;margin-bottom:2rem}
.logo{font-size:1.1rem;font-weight:900;color:#3b82f6;text-transform:uppercase;letter-spacing:.05em;font-style:italic}
.header-sub{font-size:.7rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:#52525b;margin-top:2px}
.cards{display:flex;flex-direction:column;gap:12px}
.card{background:#111113;border:1px solid #27272a;border-radius:14px;padding:16px;display:flex;flex-direction:column;gap:12px}
.card-header{display:flex;align-items:center;gap:12px}
.avatar{width:40px;height:40px;border-radius:10px;background:#1e3a5f;color:#60a5fa;display:flex;align-items:center;justify-content:center;font-size:.75rem;font-weight:900;flex-shrink:0}
.name{font-size:.95rem;font-weight:800;color:#fff}
.sub{font-size:.7rem;color:#52525b;font-weight:600;margin-top:2px}
.link-row{display:flex;gap:8px;align-items:center}
.link-box{flex:1;background:#09090b;border:1px solid #1c1c1f;border-radius:8px;padding:8px 10px;font-family:ui-monospace,'SF Mono',monospace;font-size:.7rem;color:#71717a;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.btn-copy,.btn-open{flex-shrink:0;padding:7px 14px;border-radius:8px;font-size:.7rem;font-weight:800;text-transform:uppercase;letter-spacing:.05em;cursor:pointer;border:none;font-family:inherit;text-decoration:none;display:inline-flex;align-items:center;transition:background .15s}
.btn-copy{background:#1d4ed8;color:#fff}.btn-copy:hover{background:#2563eb}
.btn-open{background:#18181b;color:#a1a1aa;border:1px solid #27272a}.btn-open:hover{color:#fff;border-color:#3f3f46}
.my-link{margin-top:1.5rem;padding:14px 16px;background:#111113;border:1px solid #27272a;border-radius:12px}
.my-link-label{font-size:.65rem;font-weight:700;text-transform:uppercase;letter-spacing:.1em;color:#3f3f46;margin-bottom:6px}
.my-link-box{display:flex;gap:8px;align-items:center}
.my-link-url{flex:1;font-family:ui-monospace,monospace;font-size:.65rem;color:#3f3f46;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.add-viewer{margin-top:2.5rem;padding:16px;background:#052e16;border:1px solid #166534;border-radius:12px}
.add-viewer-label{font-size:.7rem;font-weight:800;text-transform:uppercase;letter-spacing:.1em;color:#34d399;margin-bottom:6px}
.add-viewer-desc{font-size:.75rem;color:#6ee7b7;margin-bottom:12px;line-height:1.4}
.add-viewer-row{display:flex;gap:8px;flex-wrap:wrap}
.add-viewer-input{flex:1;min-width:120px;padding:8px 12px;background:#09090b;border:1px solid #166534;border-radius:8px;color:#e4e4e7;font-size:.85rem;outline:none}
.add-viewer-input:focus{border-color:#34d399}
.btn-add-viewer{padding:8px 16px;background:#166534;border:none;color:#34d399;border-radius:8px;font-size:.8rem;font-weight:800;text-transform:uppercase;letter-spacing:.05em;cursor:pointer;white-space:nowrap}
.btn-add-viewer:hover{background:#15803d}
</style>
</head><body>
<div class="wrap">
  <div class="header">
    <div>
      <div class="logo">CrewSync</div>
      <div class="header-sub">User Links</div>
    </div>
  </div>
  <div class="cards">${cards}</div>
  <div class="add-viewer">
    <div class="add-viewer-label">Add View-Only Guest</div>
    <p class="add-viewer-desc">View-only guests can see all crew schedules but cannot upload, edit, or add flights. They get their own "Your Crew" filter.</p>
    <div class="add-viewer-row">
      <input id="v-first" placeholder="First name" class="add-viewer-input">
      <input id="v-last" placeholder="Last name" class="add-viewer-input">
      <button onclick="addViewer()" class="btn-add-viewer">Add Viewer</button>
    </div>
    <div id="v-result" style="margin-top:10px;font-size:.75rem;color:#34d399;display:none"></div>
  </div>
  <div class="my-link">
    <div class="my-link-label">This page (bookmark it)</div>
    <div class="my-link-box">
      <div class="my-link-url">${adminLink}</div>
      <button class="btn-copy" onclick="copyText('${adminLink}',this)">Copy</button>
    </div>
  </div>
</div>
<script>
function copyText(t,btn){if(navigator.clipboard&&location.protocol==='https:'){navigator.clipboard.writeText(t).then(()=>{btn.textContent='Copied!';setTimeout(()=>btn.textContent='Copy',2000)});}else{var ta=document.createElement('textarea');ta.value=t;ta.style.position='fixed';ta.style.opacity='0';document.body.appendChild(ta);ta.select();try{document.execCommand('copy');btn.textContent='Copied!';setTimeout(()=>btn.textContent='Copy',2000);}catch(e){}document.body.removeChild(ta);}}
function copy(key,link,btn){copyText(link,btn);}
async function addViewer(){
  const first=document.getElementById('v-first').value.trim();
  const last=document.getElementById('v-last').value.trim();
  const el=document.getElementById('v-result');
  el.style.display='block';
  if(!first){el.style.color='#f87171';el.textContent='Enter at least a first name.';return;}
  el.style.color='#a1a1aa';el.textContent='Creating…';
  try{
    const res=await fetch('/api/join',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({firstName:first,lastName:last||'',role:'viewer',parserType:'none'})});
    const data=await res.json();
    if(!data.success){el.style.color='#f87171';el.textContent='Error: '+(data.error||'Unknown');return;}
    const link=location.origin+data.link;
    el.style.color='#34d399';
    el.innerHTML='Link created — <strong style="color:#fff">'+link+'</strong> &nbsp;<button onclick="copyText(\''+link+'\',this)" style="background:#27272a;border:none;color:#e4e4e7;border-radius:4px;padding:2px 8px;cursor:pointer;font-size:.7rem">Copy</button>';
    document.getElementById('v-first').value='';
    document.getElementById('v-last').value='';
    setTimeout(()=>location.reload(),4000);
  }catch(e){el.style.color='#f87171';el.textContent='Network error — try again.';}
}
</script>
</body></html>`);
        });
    });
});

// Analytics event ingestion. The login token says who it is (a bare pilot_key used to be taken on
// trust, so anyone could write events for anyone), and only known event names are kept.
const ANALYTICS_EVENT = /^(app:open|view:(grid|list|map|overlap|intel)|day:open|wrapped:open)$/;
app.post('/api/analytics', (req, res) => {
    const { token, event } = req.body || {};
    if (!ANALYTICS_EVENT.test(String(event || ''))) return res.status(400).json({ error: 'Unknown event' });
    const db = getDB();
    _resolvePilotToken(token, db, (status, msg, key) => {
        if (status) return res.status(status).json({ error: msg });
        if (key === 'admin') return res.json({ ok: true });
        db.run('INSERT INTO usage_events (pilot_key, event) VALUES (?, ?)', [key, event], err => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ ok: true });
        });
    });
});

// Admin dashboard stats
// Admin dashboard: what needs attention, NetJets today, and system health. Admin only. Read-only.
app.get('/api/admin/attention', requireAdmin, async (req, res) => {
    const db = getDB();
    const q = (sql, p = []) => new Promise(ok => db.all(sql, p, (e, r) => ok(e ? [] : (r || []))));
    try {
        const now = Date.now(), today = new Date().toISOString().slice(0, 10);
        const pilots = await q(`SELECT id, pilot_key, name, parser_type, parser_warnings, last_active, cc_variant FROM pilots WHERE pilot_key != 'admin' AND (role IS NULL OR role != 'viewer')`);
        const attention = [];

        // 1. Schedules that run out early: same rule as Off Days' warning (docs/schedule-logic.md). A pilot's
        // upload covers to the end of the month of their last working day; flagged more than 7 days short of
        // the median coverage of uploaders whose schedule still reaches today. Pilots active in the last
        // 60 days only; NetJets and Schedaero schedules don't come from uploads.
        const lastWork = await q(`SELECT pilot_id, MAX(substr(departure_time, 1, 10)) AS last FROM segments
            WHERE type IN ('flight','reserve','ground','training') AND COALESCE(trip,'') NOT IN ('PERSONAL','COMMUTE') AND COALESCE(auto_leg_cancelled,0)=0 GROUP BY pilot_id`);
        const lastBy = Object.fromEntries(lastWork.map(r => [r.pilot_id, r.last]));
        const coverEnd = d => { if (!d) return null; const [y, m] = d.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10); };
        const uploaders = pilots.filter(p => !['manual_netjets', 'schedaero'].includes(p.parser_type)
            && p.last_active && now - Date.parse(p.last_active) < 60 * 86400000);
        const ends = uploaders.map(p => coverEnd(lastBy[p.id])).filter(e => e && e >= today).sort();
        const ref = ends.length ? ends[Math.floor((ends.length - 1) / 2)] : null;
        if (ref) for (const p of uploaders) {
            const end = coverEnd(lastBy[p.id]);
            if (!end || (Date.parse(ref) - Date.parse(end)) / 86400000 > 7)
                attention.push({ kind: 'schedule', pilotKey: p.pilot_key, name: p.name, text: end ? `Schedule ends ${end} (crew goes to ${ref})` : 'No schedule uploaded' });
        }

        // 2. Unrecognized items from a pilot's last upload or sync
        for (const p of pilots) {
            let w = []; try { w = p.parser_warnings ? JSON.parse(p.parser_warnings) : []; } catch { w = []; }
            if (w.length) attention.push({ kind: 'parser', pilotKey: p.pilot_key, name: p.name, text: `${w.length} unrecognized item${w.length === 1 ? '' : 's'} in the last upload` });
        }

        // 3 + NetJets today: on a tour today (UTC date, as the poller uses), with or without a tail
        const nj = pilots.filter(p => p.parser_type === 'manual_netjets');
        const netjets = [];
        for (const p of nj) {
            const tourStart = await new Promise(ok => _netjetsTourStartServer(db, p.id, today, ok));
            if (!tourStart) continue;
            const tailRow = (await q(`SELECT tail, start_airport, created_at, edited_at FROM pilot_tour_tail WHERE pilot_id=? AND tour_start_date=?`, [p.id, tourStart]))[0];
            if (!tailRow?.tail) { attention.push({ kind: 'netjets', pilotKey: p.pilot_key, name: p.name, text: `On tour (since ${tourStart}) with no tail saved` }); netjets.push({ pilotKey: p.pilot_key, name: p.name, tourStart, tail: null, legs: [] }); continue; }
            const cs = ejaFlightNumber(String(tailRow.tail).toUpperCase().trim());
            const from = new Date(now - 12 * 3600000).toISOString(), to = new Date(now + 36 * 3600000).toISOString();
            const legs = await q(`SELECT departure_time, arrival_time, departure_airport, arrival_airport, auto_leg_complete, auto_leg_cancelled
                FROM segments WHERE pilot_id=? AND auto_leg_key LIKE ? AND departure_time BETWEEN ? AND ? ORDER BY departure_time`, [p.id, `${cs}|${tourStart}|%`, from, to]);
            const legTimes = cs ? tfms.getAllLegTimes(cs) : [];
            const moved = legTimes.filter(t => t.departedAt || t.arrivedAt).map(t => t.arrivedAt || t.departedAt);
            netjets.push({ pilotKey: p.pilot_key, name: p.name, tourStart, tail: tailRow.tail, callsign: cs, startAirport: tailRow.start_airport || null,
                savedAt: tailRow.created_at ? Date.parse(tailRow.created_at.replace(' ', 'T') + 'Z') : null, editedAt: tailRow.edited_at ? Date.parse(tailRow.edited_at) : null,
                lastMovedAt: moved.length ? Math.max(...moved) : null,
                legs: legs.map(l => ({ dep: l.departure_time, arr: l.arrival_time, from: norm3Airport(l.departure_airport), to: norm3Airport(l.arrival_airport),
                    state: l.auto_leg_cancelled ? 'hidden' : l.auto_leg_complete ? 'flown' : Date.parse(l.departure_time) <= now ? 'due' : 'planned' })) });
        }

        // 4. CC pilots missing a month: next month from the 23rd on, and the current month if never uploaded
        const ym = d => d.toISOString().slice(0, 7);
        const thisM = ym(new Date()), nextD = new Date(); nextD.setUTCDate(1); nextD.setUTCMonth(nextD.getUTCMonth() + 1);
        const nextM = ym(nextD);
        for (const p of nj) {
            const months = new Set((await q(`SELECT DISTINCT substr(date,1,7) AS m FROM pilot_cc_schedule_day WHERE pilot_id=?`, [p.id])).map(r => r.m));
            if (!months.size && !p.cc_variant) continue; // on a 7&7 / 8&6 line, not CC
            if (!months.has(thisM)) attention.push({ kind: 'cc', pilotKey: p.pilot_key, name: p.name, text: `No CC schedule for ${thisM}` });
            else if (new Date().getUTCDate() >= 23 && !months.has(nextM)) attention.push({ kind: 'cc', pilotKey: p.pilot_key, name: p.name, text: `No CC schedule yet for ${nextM}` });
        }

        // 5. Schedaero session (Kyle's company sync)
        if (getSchedaeroStatus() && !getSchedaeroStatus().ok) attention.push({ kind: 'schedaero', text: `Schedaero check failed: ${getSchedaeroStatus().msg}` });

        // System health
        const feeds = {};
        for (const [name, m] of [['SWIM (en route)', swim], ['STDDS (surface)', stdds], ['TFMS (flight plans)', tfms], ['TFDM (towers)', tfdm]])
            feeds[name] = { enabled: typeof m.isEnabled === 'function' ? !!m.isEnabled() : true, ...(typeof m.feedStatus === 'function' ? m.feedStatus() : {}) };
        let crewCalendarBuilt = null;
        try { crewCalendarBuilt = fs.statSync(path.join(process.env.CREW_CALENDAR_DIR || path.join(ROOT, '..', 'crew-calendar'), 'crew-calendar.html')).mtimeMs; } catch (_) {}
        const mem = process.memoryUsage();
        res.json({
            attention, netjets,
            system: { feeds, liveFeeds: process.env.LIVE_FEEDS === '1', startedAt: now - Math.round(process.uptime() * 1000),
                rssMb: Math.round(mem.rss / 1048576), heapMb: Math.round(mem.heapUsed / 1048576),
                errors24h: _errorTimes.filter(t => t > now - 86400000).length, schedaero: getSchedaeroStatus(), crewCalendarBuilt,
                version: require('../package.json').version, deployed: _deployed, node: process.version,
                adsb: adsbStatus ? adsbStatus() : {}, poller: pollerStatus ? pollerStatus() : null,
                recentErrors: (_recentErrors || []).slice().reverse(), nasr: _nasrCycle() },
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/stats', requireAdmin, async (req, res) => {
    const db = getDB();
    const q  = (sql, p = []) => new Promise((ok, fail) => db.all(sql, p, (e, r) => e ? fail(e) : ok(r)));
    const q1 = async (sql, p = []) => (await q(sql, p))[0] || {};
    // Real pilots only: not admin, not view-only family accounts.
    const PILOT = `pilot_key != 'admin' AND (role IS NULL OR role != 'viewer')`;
    const IS_PILOT_EVENT = `pilot_key IN (SELECT pilot_key FROM pilots WHERE ${PILOT})`;
    try {
        const [counts, active, joinsByWeek, featureEvents, manualAdds, friendsMade, methods, uploadsByWeek,
               dailyActive, opensByWeek, intel, intelByCat, intelTopAirports, segTotals, topAirports, uniqueAirports] = await Promise.all([
            q1(`SELECT SUM(${PILOT}) AS pilots, SUM(role = 'viewer') AS viewers,
                       SUM(${PILOT} AND created_at >= datetime('now','-30 days')) AS joined30
                FROM pilots WHERE pilot_key != 'admin'`),
            q1(`SELECT COUNT(DISTINCT CASE WHEN created_at >= datetime('now','-7 days') THEN pilot_key END) AS d7,
                       COUNT(DISTINCT pilot_key) AS d30
                FROM usage_events WHERE created_at >= datetime('now','-30 days') AND ${IS_PILOT_EVENT}`),
            q(`SELECT date(created_at, 'weekday 0', '-6 days') AS week, COUNT(*) AS n
               FROM pilots WHERE ${PILOT} AND created_at >= datetime('now','-56 days') GROUP BY week ORDER BY week`),
            // Each feature: how many pilots used it in 30 days, and how many times
            q(`SELECT event, COUNT(DISTINCT pilot_key) AS pilots, COUNT(*) AS uses FROM usage_events
               WHERE created_at >= datetime('now','-30 days') AND ${IS_PILOT_EVENT} GROUP BY event`),
            q1(`SELECT COUNT(DISTINCT pilot_id) AS pilots, COUNT(*) AS uses FROM segments
                WHERE is_manual = 1 AND created_at >= datetime('now','-30 days')`),
            q1(`SELECT COUNT(*) AS n FROM friend_requests WHERE status = 'accepted' AND COALESCE(responded_at, created_at) >= datetime('now','-30 days')`),
            // How each pilot's schedule gets in, and whether they have anything ahead
            q(`SELECT p.pilot_key, p.parser_type,
                      EXISTS(SELECT 1 FROM settings s WHERE s.key = p.pilot_key || '_ics_url') AS has_link,
                      EXISTS(SELECT 1 FROM segments g WHERE g.pilot_id = p.id AND g.type IN ('flight','reserve') AND g.departure_time >= datetime('now','-1 day')) AS has_future
               FROM pilots p WHERE ${PILOT}`),
            q(`SELECT date(created_at, 'weekday 0', '-6 days') AS week, COUNT(*) AS n, COUNT(DISTINCT pilot_key) AS pilots
               FROM usage_events WHERE event IN ('upload:schedule','upload:cc-schedule') AND created_at >= datetime('now','-56 days')
               GROUP BY week ORDER BY week`),
            q(`SELECT date(created_at) AS day, COUNT(DISTINCT pilot_key) AS pilots FROM usage_events
               WHERE created_at >= datetime('now','-30 days') AND ${IS_PILOT_EVENT} GROUP BY day ORDER BY day`),
            q(`SELECT date(created_at, 'weekday 0', '-6 days') AS week, COUNT(*) AS n
               FROM usage_events WHERE event = 'app:open' AND created_at >= datetime('now','-56 days') AND ${IS_PILOT_EVENT}
               GROUP BY week ORDER BY week`),
            q1(`SELECT COUNT(*) AS total, SUM(created_at >= datetime('now','-30 days')) AS added30,
                       COUNT(DISTINCT added_by) AS contributors, COUNT(DISTINCT airport_code) AS airports,
                       (SELECT COUNT(*) FROM intel_votes) AS votes
                FROM crew_intel`),
            q(`SELECT category, COUNT(*) AS count FROM crew_intel GROUP BY category ORDER BY count DESC`),
            q(`SELECT airport_code AS airport, COUNT(*) AS count FROM crew_intel GROUP BY airport_code ORDER BY count DESC LIMIT 5`),
            q1(`SELECT SUM(type = 'flight') AS flights, SUM(type = 'flight' AND is_manual = 1) AS manual FROM segments`),
            q(`SELECT departure_airport AS airport, COUNT(*) AS count FROM segments WHERE type = 'flight' AND departure_airport != ''
               GROUP BY departure_airport ORDER BY count DESC LIMIT 8`),
            q1(`SELECT COUNT(DISTINCT departure_airport) AS n FROM segments WHERE type = 'flight' AND departure_airport != ''`),
        ]);
        const ev = Object.fromEntries(featureEvents.map(r => [r.event, r]));
        const uploads30 = ['upload:schedule', 'upload:cc-schedule'].reduce((a, k) => ({ pilots: a.pilots + (ev[k]?.pilots || 0), uses: a.uses + (ev[k]?.uses || 0) }), { pilots: 0, uses: 0 });
        const how = { link: 0, netjets: 0, upload: 0, none: 0 }, noFuture = [];
        for (const m of methods) {
            const k = m.parser_type === 'manual_netjets' ? 'netjets' : m.has_link ? 'link' : m.parser_type && m.parser_type !== 'none' ? 'upload' : 'none';
            how[k]++;
            if (!m.has_future) noFuture.push(m.pilot_key);
        }
        res.json({
            pilots: { total: counts.pilots || 0, viewers: counts.viewers || 0, joined30: counts.joined30 || 0, active7: active.d7 || 0, active30: active.d30 || 0, joinsByWeek },
            // Usage events count from when each was added: day:open and wrapped:open from 2026-12-11
            features: {
                calendar: ev['view:grid'] || null, list: ev['view:list'] || null, dayDetail: ev['day:open'] || null,
                map: ev['view:map'] || null, crossings: ev['view:overlap'] || null, intelBrowse: ev['view:intel'] || null,
                intelAdd: ev['intel:add'] || null, wrapped: ev['wrapped:open'] || null, shareLink: ev['share-link:create'] || null,
                report: ev['report'] || null, upload: uploads30, manualFlight: manualAdds, friendsMade: friendsMade.n || 0,
                opens: ev['app:open'] || null,
            },
            schedules: { how, withFuture: methods.length - noFuture.length, total: methods.length, noFuture, uploadsByWeek },
            activity: { dailyActive, opensByWeek },
            intel: { ...intel, byCategory: intelByCat, topAirports: intelTopAirports },
            flights: { total: segTotals.flights || 0, manual: segTotals.manual || 0, uniqueAirports: uniqueAirports.n || 0, topAirports },
        });
    } catch (err) { res.status(500).json({ error: err.message }); }
});
};
