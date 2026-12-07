// social endpoints, moved out of server.js unchanged (2026-12-06). server.js calls this once, after
// everything it hands over exists, in the same spot the routes used to be registered from.
module.exports = function register(app, deps) {
    const {
        getDB, _resolvePilotToken, _getFriendsData, VIEWER_PENDING_LIMIT, _unhideFromEachOther, _notifyPilot,
        pushToAll, requireKyle, getSchedaeroCreds, isSchedaeroUrl, saveSchedaeroCreds, requireSettingsAccess,
        _resolveIntelAuthor, WRAPPED_OPENS, WRAPPED_PREVIEW, _wrappedAll, wrappedCrossings, _wrappedHelpers,
        _airportCities, wrappedPercentiles, _shareLinkOwner, _shareLinkJson, cleanText, SHARE_LINK_LIMIT,
        generateToken, logEvent,
    } = deps;

    // My friends, plus pending requests in both directions.
    app.get('/api/friends', (req, res) => {
        const db = getDB();
        _resolvePilotToken(req.query.token, db, (status, msg, myKey) => {
            if (status) return res.status(status).json({ error: msg });
            _getFriendsData(db, myKey, (err, data) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json(data);
            });
        });
    });

    // Send a friend request. If the target already sent ME a pending request, accept it instead of
    // creating a second row -- a mutual simultaneous request becomes instant friends.
    app.post('/api/friends/request', (req, res) => {
        const db = getDB();
        const { token, targetKey } = req.body;
        _resolvePilotToken(token, db, (status, msg, myKey, myRole) => {
            if (status) return res.status(status).json({ error: msg });
            if (!targetKey || targetKey === myKey) return res.status(400).json({ error: 'Invalid target' });
            // A view-only account (a family share link) can ask a pilot it found by full name: never another
            // viewer or admin, and at most VIEWER_PENDING_LIMIT open requests at a time.
            const viewerCheck = cb => myRole !== 'viewer' ? cb() : db.get(
                `SELECT (SELECT role FROM pilots WHERE pilot_key=?) AS role, (SELECT COUNT(*) FROM pilots WHERE pilot_key=?) AS found,
                        (SELECT COUNT(*) FROM friend_requests WHERE requester_key=? AND status='pending') AS pending`, [targetKey, targetKey, myKey],
                (e, r) => {
                    if (e) return res.status(500).json({ error: e.message });
                    if (!r.found || r.role === 'viewer' || targetKey === 'admin') return res.status(400).json({ error: 'Invalid target' });
                    if (r.pending >= VIEWER_PENDING_LIMIT) return res.status(400).json({ error: `Up to ${VIEWER_PENDING_LIMIT} requests waiting at a time` });
                    cb();
                });
            viewerCheck(() => db.get(
                `SELECT * FROM friend_requests WHERE (requester_key=? AND recipient_key=?) OR (requester_key=? AND recipient_key=?)`,
                [myKey, targetKey, targetKey, myKey],
                (err, existing) => {
                    if (err) return res.status(500).json({ error: err.message });
                    if (existing) {
                        if (existing.status === 'accepted') return res.json({ success: true, status: 'accepted' });
                        if (existing.requester_key === targetKey) {
                            return db.run(`UPDATE friend_requests SET status='accepted', responded_at=CURRENT_TIMESTAMP WHERE id=?`, [existing.id], err2 => {
                                if (err2) return res.status(500).json({ error: err2.message });
                                res.json({ success: true, status: 'accepted' });
                                _unhideFromEachOther(db, myKey, targetKey);
                                db.get('SELECT name FROM pilots WHERE pilot_key=?', [myKey], (_, row) => {
                                    _notifyPilot(db, targetKey, 'Friend request accepted', `${row?.name || myKey} accepted your friend request.`);
                                });
                            });
                        }
                        return res.json({ success: true, status: 'pending' }); // already requested, no-op
                    }
                    db.run(`INSERT INTO friend_requests (requester_key, recipient_key, status) VALUES (?, ?, 'pending')`,
                        [myKey, targetKey], err3 => {
                            if (err3) return res.status(500).json({ error: err3.message });
                            res.json({ success: true, status: 'pending' });
                            db.get('SELECT p.name, o.name AS owner FROM pilots p LEFT JOIN pilots o ON o.pilot_key=p.shared_by WHERE p.pilot_key=?', [myKey], (_, row) => {
                                if (myRole === 'viewer') _notifyPilot(db, targetKey, 'View-only request', `${row?.name || myKey} wants to see your schedule. View only.`);
                                else _notifyPilot(db, targetKey, 'New friend request', `${row?.name || myKey} sent you a friend request.`);
                            });
                        });
                }
            ));
        });
    });

    // Accept or decline an incoming request.
    app.post('/api/friends/respond', (req, res) => {
        const db = getDB();
        const { token, requesterKey, accept } = req.body;
        _resolvePilotToken(token, db, (status, msg, myKey) => {
            if (status) return res.status(status).json({ error: msg });
            if (accept) {
                db.run(
                    `UPDATE friend_requests SET status='accepted', responded_at=CURRENT_TIMESTAMP WHERE requester_key=? AND recipient_key=? AND status='pending'`,
                    [requesterKey, myKey],
                    function(err) {
                        if (err) return res.status(500).json({ error: err.message });
                        if (this.changes === 0) return res.status(404).json({ error: 'No pending request found' });
                        res.json({ success: true });
                        _unhideFromEachOther(db, myKey, requesterKey);
                        db.get('SELECT name FROM pilots WHERE pilot_key=?', [myKey], (_, row) => {
                            _notifyPilot(db, requesterKey, 'Friend request accepted', `${row?.name || myKey} accepted your friend request.`);
                        });
                    }
                );
            } else {
                db.run(`DELETE FROM friend_requests WHERE requester_key=? AND recipient_key=? AND status='pending'`,
                    [requesterKey, myKey], function(err) {
                        if (err) return res.status(500).json({ error: err.message });
                        res.json({ success: true });
                    });
            }
        });
    });

    // Unfriend -- either side can remove an accepted friendship.
    app.delete('/api/friends/:key', (req, res) => {
        const db = getDB();
        const { token } = req.body;
        const otherKey = req.params.key;
        _resolvePilotToken(token, db, (status, msg, myKey) => {
            if (status) return res.status(status).json({ error: msg });
            db.get('SELECT shared_by FROM pilots WHERE pilot_key=?', [myKey], (eOwn, me) => {
            // A share link always sees the pilot who made it; only they can end it (by revoking).
            if (me?.shared_by && me.shared_by === otherKey) return res.status(403).json({ error: 'This link belongs to them. They can revoke it.' });
            db.run(
                `DELETE FROM friend_requests WHERE status='accepted' AND
                 ((requester_key=? AND recipient_key=?) OR (requester_key=? AND recipient_key=?))`,
                [myKey, otherKey, otherKey, myKey],
                function(err) {
                    if (err) return res.status(500).json({ error: err.message });
                    res.json({ success: true, removed: this.changes > 0 });
                }
            );
            });
        });
    });

    // One-time import of a pilot's pre-existing "Your Crew" visibility toggle (client-side
    // localStorage, never previously synced to the server -- see app.html's getCrewVisible()) as
    // their starting friend list. Guarded by pilots.friends_seeded so it can only ever run once per
    // pilot; otherwise re-opening the app after unfriending someone would silently re-add them.
    // Creates ACCEPTED friendships directly rather than pending requests -- this is a grandfather-in
    // migration for an access model that didn't used to exist, not a new request a human needs to
    // approve.
    app.post('/api/friends/seed', (req, res) => {
        const db = getDB();
        const { token, keys } = req.body;
        _resolvePilotToken(token, db, (status, msg, myKey) => {
            if (status) return res.status(status).json({ error: msg });
            db.get(`SELECT friends_seeded FROM pilots WHERE pilot_key=?`, [myKey], (err, row) => {
                if (err) return res.status(500).json({ error: err.message });
                if (!row || row.friends_seeded) return res.json({ success: true, seeded: false });
                const targets = (Array.isArray(keys) ? keys : []).filter(k => k && k !== myKey);
                const markSeeded = () => db.run(`UPDATE pilots SET friends_seeded=1 WHERE pilot_key=?`, [myKey]);
                if (targets.length === 0) { markSeeded(); return res.json({ success: true, seeded: true, added: 0 }); }
                let done = 0, added = 0;
                targets.forEach(targetKey => {
                    db.get(
                        `SELECT * FROM friend_requests WHERE (requester_key=? AND recipient_key=?) OR (requester_key=? AND recipient_key=?)`,
                        [myKey, targetKey, targetKey, myKey],
                        (errSel, existing) => {
                            const finish = () => { if (++done === targets.length) { markSeeded(); res.json({ success: true, seeded: true, added }); } };
                            if (errSel) return finish();
                            if (existing) {
                                if (existing.status === 'accepted') { added++; return finish(); }
                                return db.run(`UPDATE friend_requests SET status='accepted', responded_at=CURRENT_TIMESTAMP WHERE id=?`, [existing.id], () => { added++; finish(); });
                            }
                            db.run(`INSERT INTO friend_requests (requester_key, recipient_key, status, responded_at) VALUES (?, ?, 'accepted', CURRENT_TIMESTAMP)`,
                                [myKey, targetKey], () => { added++; finish(); });
                        }
                    );
                });
            });
        });
    });

    // GET VAPID public key (needed by frontend to subscribe)
    app.get('/api/push/vapid-key', (req, res) => {
        if (!process.env.VAPID_PUBLIC_KEY) return res.status(503).json({ error: 'Push not configured' });
        res.json({ publicKey: process.env.VAPID_PUBLIC_KEY });
    });

    // POST save a device's push subscription
    app.post('/api/push/subscribe', (req, res) => {
        const db = getDB();
        const { token, subscription } = req.body;
        if (!token || !subscription?.endpoint) return res.status(400).json({ error: 'Missing token or subscription' });
        db.get('SELECT pilot_key FROM pilots WHERE token=?', [token], (err, pilot) => {
            if (err || !pilot) return res.status(401).json({ error: 'Invalid token' });
            db.run(
                `INSERT INTO push_subscriptions (pilot_key, endpoint, subscription_json) VALUES (?, ?, ?)
                 ON CONFLICT(endpoint) DO UPDATE SET subscription_json=excluded.subscription_json, pilot_key=excluded.pilot_key`,
                [pilot.pilot_key, subscription.endpoint, JSON.stringify(subscription)],
                err2 => err2 ? res.status(500).json({ error: err2.message }) : res.json({ ok: true })
            );
        });
    });

    // DELETE remove a push subscription (user turned off notifications)
    app.delete('/api/push/subscribe', (req, res) => {
        const { endpoint } = req.body;
        if (!endpoint) return res.status(400).json({ error: 'Missing endpoint' });
        getDB().run('DELETE FROM push_subscriptions WHERE endpoint=?', [endpoint], () => res.json({ ok: true }));
    });

    // GET notifications for the authed pilot
    app.get('/api/notifications', (req, res) => {
        const db = getDB();
        const token = req.query.token;
        if (!token) return res.status(401).json({ error: 'No token' });
        db.get('SELECT pilot_key FROM pilots WHERE token=?', [token], (err, pilot) => {
            if (err || !pilot) return res.status(401).json({ error: 'Invalid token' });
            db.all(
                'SELECT id, title, body, url, is_read, created_at FROM notifications WHERE pilot_key=? ORDER BY created_at DESC LIMIT 50',
                [pilot.pilot_key],
                (err2, rows) => err2 ? res.status(500).json({ error: err2.message }) : res.json(rows || [])
            );
        });
    });

    // PATCH mark all notifications read for the authed pilot
    app.patch('/api/notifications/read', (req, res) => {
        const db = getDB();
        const token = req.body.token;
        if (!token) return res.status(401).json({ error: 'No token' });
        db.get('SELECT pilot_key FROM pilots WHERE token=?', [token], (err, pilot) => {
            if (err || !pilot) return res.status(401).json({ error: 'Invalid token' });
            db.run('UPDATE notifications SET is_read=1 WHERE pilot_key=?', [pilot.pilot_key], () => {
                res.json({ ok: true });
                // Clear app badge via next push — badge resets when user opens the app (handled client-side)
            });
        });
    });

    // POST broadcast crossing notifications (called by frontend after schedule upload)
    // crossings: [{ kA, kB, airport, directStart, title, body }]
    app.post('/api/notifications/crossing', (req, res) => {
        const db = getDB();
        const { token, crossings } = req.body;
        if (!token || !Array.isArray(crossings)) return res.status(400).json({ error: 'Missing params' });
        db.get('SELECT pilot_key FROM pilots WHERE token=?', [token], (err, sender) => {
            if (err || !sender) return res.status(401).json({ error: 'Invalid token' });
            res.json({ ok: true }); // respond immediately, push in background
            crossings.forEach(c => {
                // A pilot can only send alerts for their own crossings.
                if (sender.pilot_key !== 'admin' && c.kA !== sender.pilot_key && c.kB !== sender.pilot_key) return;
                const key = [c.kA, c.kB, c.airport, (c.directStart || '').slice(0, 10)].sort().join('|');
                [c.kA, c.kB].forEach(pilotKey => {
                    // crossing_key is UNIQUE, so it has to name the pilot or only the first of the two gets
                    // the alert. Alerts stored before that used the bare key, and those pilots aren't re-alerted.
                    db.run(
                        `INSERT OR IGNORE INTO notifications (pilot_key, title, body, url, crossing_key)
                         SELECT ?, ?, ?, '/app?view=overlap', ? WHERE NOT EXISTS (SELECT 1 FROM notifications WHERE crossing_key=? AND pilot_key=?)`,
                        [pilotKey, c.title, c.body, `${key}|${pilotKey}`, key, pilotKey],
                        function() {
                            if (this.changes === 0) return; // duplicate — already notified
                            db.get('SELECT COUNT(*) as cnt FROM notifications WHERE pilot_key=? AND is_read=0', [pilotKey], (__, row) => {
                                pushToAll(pilotKey, { title: c.title, body: c.body, url: '/app?view=overlap', tag: key, unreadCount: row?.cnt || 1 });
                            });
                        }
                    );
                });
            });
        });
    });

    // Kyle's Schedaero session (kept in .env, see getSchedaeroCreds). Declared before the generic
    // settings routes so it never falls through to the settings table.
    app.get('/api/settings/schedaero-creds', requireKyle, (req, res) => res.json(getSchedaeroCreds()));

    app.post('/api/settings/schedaero-creds', requireKyle, (req, res) => {
        const { url, apiToken, cookie, monthsBack, monthsAhead } = req.body || {};
        if (url && !isSchedaeroUrl(url)) return res.status(400).json({ error: 'Not a Schedaero URL' });
        try { saveSchedaeroCreds({ url, apiToken, cookie, monthsBack, monthsAhead }); res.json({ success: true }); }
        catch (e) { res.status(400).json({ error: e.message }); }
    });

    // Settings — generic key/value store for persisting app config across devices
    app.get('/api/settings/:key', requireSettingsAccess, (req, res) => {
        const db = getDB();
        db.get(`SELECT value FROM settings WHERE key=?`, [req.params.key], (err, row) => {
            if (err) return res.status(500).json({ error: err.message });
            res.json(row ? JSON.parse(row.value) : {});
        });
    });

    app.post('/api/settings/:key', requireSettingsAccess, (req, res) => {
        const db = getDB();
        db.run(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT)`);
        db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`,
            [req.params.key, JSON.stringify(req.body)],
            err => err ? res.status(500).json({ error: err.message }) : res.json({ success: true })
        );
    });

    // ── Crew Intel ────────────────────────────────────────────────────────────────
    app.get('/api/intel', (req, res) => {
        const db = getDB();
        const { airport, token } = req.query;
        // score = SUM(vote) across intel_votes, 0 when an entry has none (COALESCE). Sorting by
        // score here is a reasonable default, but the frontend re-sorts within whatever subset
        // it's displaying (e.g. per-airport detail), so this ORDER BY mostly matters for airport
        // groupings staying stable.
        const scoreJoin = `LEFT JOIN (SELECT intel_id, SUM(vote) AS score FROM intel_votes GROUP BY intel_id) v ON v.intel_id = ci.id`;
        const sql = airport
            ? `SELECT ci.*, p.name AS added_by_name, COALESCE(v.score,0) AS score FROM crew_intel ci LEFT JOIN pilots p ON p.pilot_key=ci.added_by ${scoreJoin} WHERE ci.airport_code=? ORDER BY ci.category, score DESC, ci.created_at DESC`
            : `SELECT ci.*, p.name AS added_by_name, COALESCE(v.score,0) AS score FROM crew_intel ci LEFT JOIN pilots p ON p.pilot_key=ci.added_by ${scoreJoin} ORDER BY ci.airport_code, ci.category, score DESC, ci.created_at DESC`;
        const params = airport ? [airport.toUpperCase()] : [];
        db.all(sql, params, (err, rows) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!token) return res.json(rows || []);
            // Merge in the requesting pilot's own vote per entry so the UI can show which
            // arrow (if any) they've already pressed, without a separate round trip.
            db.get(`SELECT pilot_key FROM pilots WHERE token=?`, [token], (e2, prow) => {
                if (e2 || !prow) return res.json(rows || []);
                db.all(`SELECT intel_id, vote FROM intel_votes WHERE pilot_key=?`, [prow.pilot_key], (e3, voteRows) => {
                    const myVotes = {};
                    (voteRows || []).forEach(v => { myVotes[v.intel_id] = v.vote; });
                    (rows || []).forEach(r => { r.my_vote = myVotes[r.id] || 0; });
                    res.json(rows || []);
                });
            });
        });
    });

    // Cast/change/clear a vote on an intel entry. vote: 1 (up), -1 (down), or 0 (remove).
    // One vote per (entry, pilot) -- intel_votes' UNIQUE constraint plus this upsert enforces that
    // changing your mind replaces your vote rather than stacking a second one.
    app.post('/api/intel/:id/vote', (req, res) => {
        const db = getDB();
        const { token, vote } = req.body;
        const intelId = req.params.id;
        if (![1, -1, 0].includes(vote)) return res.status(400).json({ error: 'vote must be 1, -1, or 0' });
        _resolveIntelAuthor(token, db, (status, msg, authorKey) => {
            if (status) return res.status(status).json({ error: msg });
            const respondWithScore = () => {
                db.get(`SELECT COALESCE(SUM(vote),0) AS score FROM intel_votes WHERE intel_id=?`, [intelId], (e, row) => {
                    if (e) return res.status(500).json({ error: e.message });
                    res.json({ success: true, score: row.score, my_vote: vote });
                });
            };
            if (vote === 0) {
                db.run(`DELETE FROM intel_votes WHERE intel_id=? AND pilot_key=?`, [intelId, authorKey], err => {
                    if (err) return res.status(500).json({ error: err.message });
                    respondWithScore();
                });
            } else {
                db.run(
                    `INSERT INTO intel_votes (intel_id, pilot_key, vote) VALUES (?,?,?)
                     ON CONFLICT(intel_id, pilot_key) DO UPDATE SET vote=excluded.vote`,
                    [intelId, authorKey, vote],
                    err => {
                        if (err) return res.status(500).json({ error: err.message });
                        respondWithScore();
                    }
                );
            }
        });
    });

    // The "Year in Review is ready" popup was answered (Open or Later), or the pilot opened Year in Review
    // after it went live: record it so the popup never shows again for this pilot, on any device.
    app.post('/api/wrapped/seen', (req, res) => {
        const token = req.query.token || req.body?.token;
        if (!token) return res.status(401).json({ error: 'Authentication required' });
        getDB().run(`UPDATE pilots SET wrapped_seen=? WHERE token=? AND (role IS NULL OR role != 'viewer') AND pilot_key != 'admin'`,
            [WRAPPED_OPENS.slice(0, 4), token], function (err) {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ ok: this.changes > 0 });
            });
    });

    app.get('/api/wrapped', (req, res) => {
        const db = getDB();
        _resolvePilotToken(req.query.token, db, (status, msg, callerKey, role) => {
            if (status) return res.status(status).json({ error: msg });
            if (role === 'viewer') return res.status(403).json({ error: 'Year in Review is for pilots' });
            const isAdmin = callerKey === 'admin';
            const today = new Date().toISOString().slice(0, 10);
            const open = today >= WRAPPED_OPENS;
            if (!open && !isAdmin && !WRAPPED_PREVIEW.has(callerKey)) return res.status(403).json({ error: 'not_open', opensOn: WRAPPED_OPENS });
            const target = isAdmin && req.query.pilot ? String(req.query.pilot) : callerKey;
            const year = parseInt(req.query.year, 10) || new Date().getUTCFullYear();
            _wrappedAll(db, year, (err, all) => {
                if (err) return res.status(500).json({ error: err.message });
                const me = all.find(s => s.pilotKey === target);
                if (!me) return res.status(404).json({ error: 'No pilot found' });
                // Crossed paths: only with friends (the same people who can already see each other's schedules).
                db.all(`SELECT CASE WHEN requester_key=? THEN recipient_key ELSE requester_key END AS k FROM friend_requests
                        WHERE status='accepted' AND (requester_key=? OR recipient_key=?)`, [target, target, target], (fe, frows) => {
                const friendKeys = new Set((frows || []).map(r => r.k));
                const crossedPaths = all.filter(s => friendKeys.has(s.pilotKey)).map(s => {
                    const x = wrappedCrossings(me._ground, s._ground, _wrappedHelpers);
                    if (!x.length) return null;
                    const at = {};
                    for (const c of x) at[c.airport] = (at[c.airport] || 0) + 1;
                    return { name: s.firstName, count: x.length, hours: Math.round(x.reduce((t, c) => t + c.hours, 0)), topAirport: Object.entries(at).sort((a, b) => b[1] - a[1])[0][0] };
                }).filter(Boolean).sort((a, b) => b.count - a.count).slice(0, 5);
                const { _ground, ...stats } = me;
                stats.crossedPaths = crossedPaths;
                // A short place name for every airport the slides mention ("Nantucket, MA", "San Juan").
                const places = {};
                const add = c => {
                    if (!c || places[c]) return;
                    const raw = _airportCities[c] || (c.length === 3 && _airportCities['K' + c]) || '';
                    const [city, region] = String(raw).split(', ');
                    if (city) places[c] = /^[A-Z]{2}$/.test(region || '') ? `${city}, ${region}` : city;
                };
                const j = JSON.stringify(stats);
                for (const m of j.matchAll(/"([A-Z0-9]{3,4})"/g)) add(m[1]);
                res.json({ stats, ranks: wrappedPercentiles(all, me), crewSize: all.filter(s => s.legs >= 10).length, places, preview: !open, opensOn: WRAPPED_OPENS });
                });
            });
        });
    });

    app.get('/api/share-links', (req, res) => _shareLinkOwner(req, res, owner => {
        getDB().all(`SELECT pilot_key, name, token, last_active FROM pilots WHERE shared_by=? AND role='viewer' ORDER BY name`, [owner],
            (err, rows) => err ? res.status(500).json({ error: err.message }) : res.json((rows || []).map(_shareLinkJson)));
    }));

    app.post('/api/share-links', (req, res) => _shareLinkOwner(req, res, owner => {
        const db = getDB();
        const clean = v => cleanText(v, 30);
        const first = clean(req.body?.firstName), rel = clean(req.body?.relationship);
        if (!first || !rel) return res.status(400).json({ error: 'Enter their first name and how they know you' });
        db.get(`SELECT name, (SELECT COUNT(*) FROM pilots WHERE shared_by=? AND role='viewer') AS n FROM pilots WHERE pilot_key=?`, [owner, owner], (err, me) => {
            if (err || !me) return res.status(500).json({ error: err?.message || 'Pilot not found' });
            if (me.n >= SHARE_LINK_LIMIT) return res.status(400).json({ error: `Up to ${SHARE_LINK_LIMIT} share links. Revoke one first.` });
            // "Linda (Mack's Mom)": who they are and whose they are, for the admin panel and other pilots.
            const name = `${first} (${(me.name || owner).split(' ')[0]}'s ${rel.charAt(0).toUpperCase() + rel.slice(1)})`;
            // One account per person for a pilot.
            db.get(`SELECT 1 FROM pilots WHERE shared_by=? AND role='viewer' AND lower(name)=lower(?)`, [owner, name], (eDup, dup) => {
            if (dup) return res.status(400).json({ error: `You already have a link for ${name}.` });
            const base = (owner + first).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 24) || 'viewer';
            const token = generateToken();
            const tryInsert = attempt => {
                const key = attempt ? `${base}${attempt}` : base;
                db.run(`INSERT INTO pilots (pilot_key, name, role, parser_type, token, shared_by, friends_seeded) VALUES (?, ?, 'viewer', 'none', ?, ?, 1)`,
                    [key, name, token, owner], function (e) {
                        if (e && e.message.includes('UNIQUE') && attempt < 50) return tryInsert(attempt + 1);
                        if (e) return res.status(500).json({ error: e.message });
                        db.run(`INSERT INTO friend_requests (requester_key, recipient_key, status, responded_at) VALUES (?, ?, 'accepted', CURRENT_TIMESTAMP)`, [owner, key], e2 => {
                            if (e2) return db.run('DELETE FROM pilots WHERE pilot_key=?', [key], () => res.status(500).json({ error: e2.message }));
                            logEvent(owner, 'share-link:create');
                            res.json(_shareLinkJson({ pilot_key: key, name, token }));
                        });
                    });
            };
            tryInsert(0);
            });
        });
    }));

    app.delete('/api/share-links/:key', (req, res) => _shareLinkOwner(req, res, owner => {
        const db = getDB(), key = req.params.key;
        db.run(`DELETE FROM pilots WHERE pilot_key=? AND shared_by=? AND role='viewer'`, [key, owner], function (err) {
            if (err) return res.status(500).json({ error: err.message });
            if (!this.changes) return res.status(404).json({ error: 'Share link not found' });
            db.run(`DELETE FROM friend_requests WHERE requester_key=? OR recipient_key=?`, [key, key]);
            db.run(`DELETE FROM push_subscriptions WHERE pilot_key=?`, [key]);
            db.run(`DELETE FROM notifications WHERE pilot_key=?`, [key]);
            logEvent(owner, 'share-link:revoke');
            res.json({ success: true });
        });
    }));

    app.post('/api/intel', (req, res) => {
        const db = getDB();
        const { airport_code, category, title, body, token } = req.body;
        if (!airport_code || !category || !title)
            return res.status(400).json({ error: 'Missing required fields' });
        _resolveIntelAuthor(token, db, (status, msg, authorKey) => {
            if (status) return res.status(status).json({ error: msg });
            db.run(
                `INSERT INTO crew_intel (airport_code, category, title, body, added_by) VALUES (?,?,?,?,?)`,
                [airport_code.toUpperCase(), category, title, body || '', authorKey],
                function(err) {
                    if (err) return res.status(500).json({ error: err.message });
                    logEvent(authorKey === 'admin' ? null : authorKey, 'intel:add');
                    db.get(`SELECT * FROM crew_intel WHERE id=?`, [this.lastID], (e, row) => res.json(row || {}));
                }
            );
        });
    });

    app.put('/api/intel/:id', (req, res) => {
        const db = getDB();
        const { category, title, body, airport_code, token } = req.body;
        _resolveIntelAuthor(token, db, (status, msg, authorKey) => {
            if (status) return res.status(status).json({ error: msg });
            const isAdmin = authorKey === 'admin';
            const sql = isAdmin
                ? `UPDATE crew_intel SET airport_code=?, category=?, title=?, body=?, updated_at=CURRENT_TIMESTAMP WHERE id=?`
                : `UPDATE crew_intel SET airport_code=?, category=?, title=?, body=?, updated_at=CURRENT_TIMESTAMP WHERE id=? AND added_by=?`;
            const params = isAdmin
                ? [airport_code?.toUpperCase() || '', category, title, body || '', req.params.id]
                : [airport_code?.toUpperCase() || '', category, title, body || '', req.params.id, authorKey];
            db.run(sql, params, function(err) {
                if (err) return res.status(500).json({ error: err.message });
                if (this.changes === 0) return res.status(403).json({ error: 'Not authorized' });
                res.json({ success: true });
            });
        });
    });

    app.delete('/api/intel/:id', (req, res) => {
        const db = getDB();
        const { token } = req.body;
        _resolveIntelAuthor(token, db, (status, msg, authorKey) => {
            if (status) return res.status(status).json({ error: msg });
            const isAdmin = authorKey === 'admin';
            const sql = isAdmin ? `DELETE FROM crew_intel WHERE id=?` : `DELETE FROM crew_intel WHERE id=? AND added_by=?`;
            const params = isAdmin ? [req.params.id] : [req.params.id, authorKey];
            db.run(sql, params, function(err) {
                if (err) return res.status(500).json({ error: err.message });
                if (this.changes === 0) return res.status(403).json({ error: 'Not authorized' });
                res.json({ success: true });
            });
        });
    });
};
