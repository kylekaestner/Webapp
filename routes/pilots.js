// pilots endpoints, moved out of server.js unchanged (2026-12-06). server.js calls this once, after
// everything it hands over exists, in the same spot the routes used to be registered from.
module.exports = function register(app, deps) {
    const {
        getDB, _resolvePilotToken, _canViewPilot, getParserForPilot, requireCanViewPilot, _airportCities,
        upload, _handlePilotUpload, norm3Airport, cleanText, cleanAirport, _computeSeamWindow,
        ejaFlightNumber, _closeOutTourLegs, generateToken, requireAdmin, syncPilotICS, requireKyle,
        isSchedaeroUrl, fetchSchedaeroMonth, importSchedaeroEvents, getSchedaeroCreds, SCHEDAERO_SAVED, schedaeroSyncMonths,
    } = deps;

// Enforce account capabilities after JSON parsing (or multer for schedule uploads).
function requireScheduleWrite(req, res, next) {
    const token = req.body?.token || req.query.token;
    _resolvePilotToken(token, getDB(), (status, msg, key, role) => {
        if (status) return res.status(status).json({ error: msg });
        if (key === 'admin') return next();
        if (role === 'viewer') return res.status(403).json({ error: 'View-only accounts cannot edit schedules' });
        const manualPath = /^\/segments\/[^/]+$/.test(req.path);
        if (role === 'traveler' && !(
            (req.method === 'POST' && req.path === '/add-segment') ||
            (['PUT', 'DELETE'].includes(req.method) && manualPath) ||
            (req.method === 'PUT' && req.path === '/')
        )) return res.status(403).json({ error: 'Travelers add flights manually' });
        next();
    });
}
app.use('/api/pilots/:pilotKey', (req, res, next) => {
    if (!['POST', 'PUT', 'DELETE'].includes(req.method) || req.path === '/upload') return next();
    requireScheduleWrite(req, res, next);
});

// Admin-only: full pilot rows including the login token (used by the admin panel to show/copy
// each pilot's personal link). Gated on admin specifically -- this used to be wide open to any
// unauthenticated caller, which leaked every pilot's token to anyone who found the URL.
app.get('/api/pilots', (req, res) => {
    const db = getDB();
    _resolvePilotToken(req.query.token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin') return res.status(403).json({ error: 'Admin access required' });
        // last_upload: the pilot's last schedule upload (file or NetJets CC text), from usage_events. Synced pilots have none.
        db.all(`SELECT p.*, (SELECT MAX(created_at) FROM usage_events u WHERE u.pilot_key = p.pilot_key AND u.event IN ('upload:schedule','upload:cc-schedule')) AS last_upload
                FROM pilots p WHERE p.pilot_key != 'admin' ORDER BY p.name`, (err, rows) => {
            if (err) {
                return res.status(500).json({ error: err.message });
            }
            res.json(rows);
        });
    });
});

// Non-sensitive roster for any authenticated user -- enough to search for someone to friend,
// and (via _syncPilotRoster() in app.html) for every pilot's own app to discover newly-joined
// crew members and register them in PILOT_KEYS/PILOT_NAMES/etc, same as it always has. Never
// includes the `token` column (unlike the admin-only GET /api/pilots above) -- base/home_airport/
// role aren't secrets, they're the same profile info every pilot's schedule view already shows.
app.get('/api/pilots-directory', (req, res) => {
    const db = getDB();
    _resolvePilotToken(req.query.token, db, (status, msg, callerKey, callerRole) => {
        if (status) return res.status(status).json({ error: msg });
        // A viewer (a family share link, say) only learns about the pilots they can see, not the crew.
        const viewerOnly = callerRole === 'viewer'
            ? ` AND pilot_key IN (SELECT CASE WHEN requester_key=$me THEN recipient_key ELSE requester_key END FROM friend_requests WHERE status='accepted' AND (requester_key=$me OR recipient_key=$me))`
            : '';
        db.all(
            // ORDER BY name -- this feeds _syncPilotRoster() in app.html, which builds the pill
            // bar/sidebar roster in whatever order rows come back. Alphabetical by name here,
            // combined with _reorderPilotPills() always pinning the signed-in pilot's own pill
            // to the front afterward, gives "you first, then the rest of your crew A-Z" with no
            // hardcoded ordering anywhere.
            `SELECT pilot_key, name, base, home_airport, role, color FROM pilots WHERE pilot_key != 'admin' AND (role IS NULL OR role != 'viewer')${viewerOnly} ORDER BY name`,
            viewerOnly ? { $me: callerKey } : {},
            (err, rows) => {
                if (err) return res.status(500).json({ error: err.message });
                res.json(rows);
            }
        );
    });
});

// GET pilot details with segments -- requires the caller to be that pilot, admin, a viewer, or
// an accepted friend. Previously open to anyone who knew a pilot_key, no token required at all.
app.get('/api/pilots/:pilotKey', (req, res) => {
    const db = getDB();
    const { pilotKey } = req.params;

    _resolvePilotToken(req.query.token, db, (status, msg, viewerKey, viewerRole) => {
        if (status) return res.status(status).json({ error: msg });

        db.get('SELECT id, pilot_key, name, base, home_airport, role, parser_type, airline_code, cc_variant FROM pilots WHERE pilot_key = ?', [pilotKey], (err, pilot) => {
            if (err) {
                return res.status(500).json({ error: err.message });
            }
            if (!pilot) {
                return res.status(404).json({ error: 'Pilot not found' });
            }

            _canViewPilot(db, viewerKey, viewerRole, pilotKey, allowed => {
                if (!allowed) {
                    // Enough for the frontend to offer "Send Friend Request" without leaking the schedule itself.
                    return res.status(403).json({ error: 'not_friends', pilotKey: pilot.pilot_key, name: pilot.name });
                }
                db.all('SELECT * FROM segments WHERE pilot_id = ? ORDER BY departure_time', [pilot.id], (err, segments) => {
                    if (err) {
                        return res.status(500).json({ error: err.message });
                    }
                    // Ascending by effective_from so the frontend can walk forward and take the
                    // last entry still <= a given date (resolveBaseAt in app.html). Empty for any
                    // pilot who's never had a recorded base change -- the normal case.
                    db.all('SELECT base, effective_from FROM pilot_base_history WHERE pilot_id = ? ORDER BY effective_from ASC', [pilot.id], (err2, baseHistory) => {
                        if (err2) {
                            return res.status(500).json({ error: err2.message });
                        }
                        // Cheap even for non-NetJets pilots -- these two tables are only ever
                        // populated for parser_type 'manual_netjets', empty otherwise.
                        db.all('SELECT anchor_date, days_on, days_off, effective_from FROM pilot_duty_rotation WHERE pilot_id = ? ORDER BY effective_from ASC, id ASC', [pilot.id], (err3, rotationHistory) => {
                            if (err3) return res.status(500).json({ error: err3.message });
                            db.all('SELECT tour_start_date, tail, start_airport, last_leg_id, next_tail FROM pilot_tour_tail WHERE pilot_id = ? ORDER BY tour_start_date ASC', [pilot.id], (err4, tourTails) => {
                                if (err4) return res.status(500).json({ error: err4.message });
                                db.all('SELECT window_start_date, from_key, to_key, table_letter FROM pilot_duty_rotation_seam WHERE pilot_id = ? ORDER BY window_start_date ASC', [pilot.id], (err5, rotationSeams) => {
                                    if (err5) return res.status(500).json({ error: err5.message });
                                    db.all('SELECT date, status FROM pilot_cc_schedule_day WHERE pilot_id = ? ORDER BY date ASC', [pilot.id], (err6, ccDays) => {
                                        if (err6) return res.status(500).json({ error: err6.message });
                                        db.all('SELECT date, tour_start_date FROM pilot_tour_extension WHERE pilot_id = ? ORDER BY date ASC', [pilot.id], (err7, tourExtensions) => {
                                            if (err7) return res.status(500).json({ error: err7.message });
                                            const resolvedParser = getParserForPilot(pilotKey, pilot);
                                            res.json({ ...pilot, parser_type: resolvedParser, airline_code: pilot.airline_code || '', segments, base_history: baseHistory || [], rotation_history: rotationHistory || [], tour_tails: tourTails || [], rotation_seams: rotationSeams || [], cc_schedule_days: ccDays || [], tour_extensions: tourExtensions || [] });
                                        });
                                    });
                                });
                            });
                        });
                    });
                });
            });
        });
    });
});

// Find a pilot by their exact first and last name, for a view-only account adding a friend. Viewers
// can't browse the crew (see /api/pilots-directory), so this answers only a full, exact name.
app.get('/api/pilots-lookup', (req, res) => {
    const db = getDB();
    _resolvePilotToken(req.query.token, db, (status, msg) => {
        if (status) return res.status(status).json({ error: msg });
        const name = String(req.query.name || '').replace(/\s+/g, ' ').trim().toLowerCase();
        if (name.split(' ').length < 2) return res.json([]);
        db.all(`SELECT pilot_key, name FROM pilots WHERE lower(trim(name))=? AND pilot_key != 'admin' AND (role IS NULL OR role != 'viewer')`, [name],
            (err, rows) => err ? res.status(500).json({ error: err.message }) : res.json(rows || []));
    });
});

// ── Crew visibility ─────────────────────────────────────────────────────────
// Which of this pilot's visible crew (self + friends, or everyone for admin/viewer) they've
// explicitly hidden from their map/pill-bar/legend display -- replaces the old localStorage-only
// crewVisible_<pilot> preference, which was per-browser and caused the same person to show
// different visibility on desktop vs mobile. Default is "visible" for anyone not in this list,
// matching the friends model: befriending someone should show them immediately.
app.get('/api/crew-visibility', (req, res) => {
    const db = getDB();
    _resolvePilotToken(req.query.token, db, (status, msg, myKey) => {
        if (status) return res.status(status).json({ error: msg });
        db.get(`SELECT hidden_crew FROM pilots WHERE pilot_key=?`, [myKey], (err, row) => {
            if (err) return res.status(500).json({ error: err.message });
            let hidden = [];
            try { hidden = row?.hidden_crew ? JSON.parse(row.hidden_crew) : []; } catch { hidden = []; }
            res.json({ hidden });
        });
    });
});

app.put('/api/crew-visibility', (req, res) => {
    const db = getDB();
    const { token, hidden } = req.body;
    _resolvePilotToken(token, db, (status, msg, myKey) => {
        if (status) return res.status(status).json({ error: msg });
        const arr = Array.isArray(hidden) ? hidden.filter(k => typeof k === 'string') : [];
        // Hiding is "stay friends, turn their view off": only a friend can be hidden. Admin sees everyone, so
        // admin's list isn't limited.
        const save = list => db.run(`UPDATE pilots SET hidden_crew=? WHERE pilot_key=?`, [JSON.stringify(list), myKey], err => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
        });
        if (myKey === 'admin') return save(arr);
        db.all(`SELECT requester_key, recipient_key FROM friend_requests WHERE status='accepted' AND (requester_key=? OR recipient_key=?)`, [myKey, myKey], (e, rows) => {
            if (e) return res.status(500).json({ error: e.message });
            const friends = new Set((rows || []).map(r => r.requester_key === myKey ? r.recipient_key : r.requester_key));
            save(arr.filter(k => friends.has(k)));
        });
    });
});

// GET /api/pilots/:pilotKey/here-now — debug endpoint showing where the HERE-NOW pin resolves to and why
app.get('/api/pilots/:pilotKey/here-now', requireCanViewPilot, (req, res) => {
    const db = getDB();
    const { pilotKey } = req.params;

    db.get('SELECT id, name, base, home_airport FROM pilots WHERE pilot_key = ?', [pilotKey], (err, pilot) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!pilot) return res.status(404).json({ error: 'Pilot not found' });

        db.all('SELECT * FROM segments WHERE pilot_id = ? ORDER BY departure_time', [pilot.id], (err, segs) => {
            if (err) return res.status(500).json({ error: err.message });

            const now = new Date();
            const nowISO = now.toISOString();

            // Detect UTC pilot by Z suffix on first flight's departure_time
            const firstFlight = segs.find(s => s.type === 'flight' && s.departure_time);
            const isUTCPilot = !!(firstFlight && firstFlight.departure_time.endsWith('Z'));

            // Convert a stored time string to UTC Date. UTC pilots use Z times; others use local
            // stored times (no TZ suffix). For local times we use Intl to convert via airport tz.
            const aptTzCache = {};
            function aptTz(code) {
                if (!code) return null;
                if (aptTzCache[code]) return aptTzCache[code];
                const coords = _airportCities[code.toUpperCase()];
                if (!coords) return null;
                try {
                    // Use Intl to probe timezone from coordinates via a known-offset trick
                    // We can't map lat/lon → IANA tz server-side without a library, so fall back
                    // to null and use raw string comparison for non-UTC pilots.
                } catch(e) {}
                return null;
            }

            function toUTCDate(isoStr) {
                if (!isoStr) return null;
                if (isoStr.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(isoStr)) return new Date(isoStr);
                // For local-time strings, treat as UTC for comparison purposes in this debug endpoint.
                // This gives slight drift (hours) but is sufficient to identify which flight is "last completed".
                return new Date(isoStr + 'Z');
            }

            const flights = segs
                .filter(s => s.type === 'flight' && s.departure_time && s.arrival_time)
                .map(s => ({
                    id: s.id,
                    type: s.type,
                    trip: s.trip,
                    dep_airport: s.departure_airport,
                    arr_airport: s.arrival_airport,
                    dep_time: s.departure_time,
                    arr_time: s.arrival_time,
                    flight_number: s.flight_number,
                    dep_utc: toUTCDate(s.departure_time)?.toISOString() || null,
                    arr_utc: toUTCDate(s.arrival_time)?.toISOString() || null,
                    dep_past: toUTCDate(s.departure_time) ? toUTCDate(s.departure_time) <= now : null,
                    arr_past: toUTCDate(s.arrival_time) ? toUTCDate(s.arrival_time) <= now : null,
                    is_manual: !!s.is_manual,
                }))
                .sort((a, b) => a.dep_time.localeCompare(b.dep_time));

            // Completed = departure AND arrival both in the past
            const completedFlights = flights.filter(f => f.dep_past && f.arr_past);
            const lastFlight = completedFlights.length > 0 ? completedFlights[completedFlights.length - 1] : null;
            const lastArrival = lastFlight ? lastFlight.arr_airport : null;

            // Strip a leading K/C from a 4-char code so KSUS === SUS -- mirrors app.html's
            // normApt()/sameApt(). Needed because a pilot's stored flight segments can be in a
            // different airport-code format than their profile's base/home_airport (e.g. Kyle's
            // Schedaero feed uses full ICAO on every leg, independent of whichever format his
            // profile fields happen to be saved in) -- this endpoint used to compare them raw,
            // which could report atHome/atBase false for a real match.
            const normApt = code => {
                if (!code) return '';
                const u = code.toUpperCase().trim();
                return (u.length === 4 && (u[0] === 'K' || u[0] === 'C')) ? u.slice(1) : u;
            };
            const home = pilot.home_airport || null;
            const base = pilot.base || null;
            const atHome = !!(lastArrival && home && normApt(lastArrival) === normApt(home));
            const atBase = !!(lastArrival && base && normApt(lastArrival) === normApt(base));

            // Active flights (dep past, arr future)
            const activeFlights = flights.filter(f => f.dep_past && f.arr_past === false);

            // Reserve segments
            const reserves = segs.filter(s => s.type === 'reserve' && s.departure_airport);

            let location, label, stepFired, stepDetail;

            if (activeFlights.length > 0) {
                stepFired = '1_airborne';
                const f = activeFlights[0];
                location = f.dep_airport;
                label = 'Airborne (pin at dep airport until ADS-B overrides)';
                stepDetail = { active_leg: f };
            } else if (!lastArrival) {
                stepFired = '5b_no_completed_flights';
                location = home;
                label = 'Home (no completed flights)';
                stepDetail = { note: 'No completed flights found. Pilot shown at home.' };
            } else if (!atHome) {
                stepFired = '5_mid_trip';
                location = lastArrival;
                label = `Overnight at ${lastArrival}`;
                stepDetail = { last_arrival: lastArrival, at_home: atHome, at_base: atBase };
            } else {
                stepFired = '6_at_home';
                location = home;
                label = 'Home';
                stepDetail = { last_arrival: lastArrival };
            }

            res.json({
                pilot: pilotKey,
                name: pilot.name,
                home,
                base,
                now: nowISO,
                is_utc_pilot: isUTCPilot,
                location,
                label,
                step_fired: stepFired,
                step_detail: stepDetail,
                debug: {
                    note: 'dep_utc/arr_utc use raw string + Z suffix for local-time pilots (approximate; actual app uses airport timezone). dep_past/arr_past are based on this approximation.',
                    total_flights: flights.length,
                    completed_count: completedFlights.length,
                    active_count: activeFlights.length,
                    last_flight: lastFlight,
                    reserve_count: reserves.length,
                },
                flights,
            });
        });
    });
});

// POST upload schedule file
// Was previously callable by anyone with no token at all -- any pilot_key (trivially guessable,
// they're just lowercase first names) let a bare unauthenticated POST overwrite that pilot's
// entire schedule with a crafted file. Now gated the same way as PUT /api/pilots/:pilotKey:
// admin, or the pilot uploading their own schedule.
app.post('/api/pilots/:pilotKey/upload', upload.single('file'), requireScheduleWrite, async (req, res) => {
    const db = getDB();
    const { pilotKey } = req.params;

    if (!req.file) {
        return res.status(400).json({ error: 'No file provided' });
    }

    _resolvePilotToken(req.body.token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin' && callerKey !== pilotKey) return res.status(403).json({ error: 'Not authorized to upload for this pilot' });
        _handlePilotUpload(req, res, db, pilotKey);
    });
});

// DELETE all segments for a pilot -- same previously-missing auth as the write endpoints
// around it (admin, or the pilot clearing their own data); a bare unauthenticated call here
// could wipe any pilot's entire schedule.
app.delete('/api/pilots/:pilotKey/segments', (req, res) => {
    const db = getDB();
    const { pilotKey } = req.params;

    _resolvePilotToken(req.query.token, db, (status, msg, callerKey) => {
    if (status) return res.status(status).json({ error: msg });
    if (callerKey !== 'admin' && callerKey !== pilotKey) return res.status(403).json({ error: 'Not authorized to clear this pilot\'s segments' });

    db.get('SELECT id FROM pilots WHERE pilot_key = ?', [pilotKey], (err, pilot) => {
        if (err) {
            return res.status(500).json({ error: err.message });
        }
        if (!pilot) {
            return res.status(404).json({ error: 'Pilot not found' });
        }

        db.run('DELETE FROM segments WHERE pilot_id = ?', [pilot.id], function (err) {
            if (err) {
                return res.status(500).json({ error: err.message });
            }
            res.json({ success: true, deleted: this.changes });
        });
    });
    });
});

// Manually add a single flight/training/vacation segment -- same previously-missing auth as the
// other segment-write endpoints (admin, or the pilot adding to their own schedule).
app.post('/api/pilots/:pilotKey/add-segment', (req, res) => {
    const db = getDB();
    const { pilotKey } = req.params;
    const { departure_time, arrival_time, departure_airport, arrival_airport, flight_number, tail, is_dh, is_personal, is_commute, block_minutes, segment_type, token } = req.body;

    const dbType = (segment_type === 'vacation' || segment_type === 'training') ? segment_type : 'flight';
    const isDateOnly = dbType === 'vacation' || dbType === 'training';

    if (!departure_time) {
        return res.status(400).json({ error: 'departure_time is required' });
    }
    if (!isDateOnly && (!departure_airport || !arrival_airport)) {
        return res.status(400).json({ error: 'departure_airport and arrival_airport are required' });
    }

    _resolvePilotToken(token, db, (status, msg, callerKey) => {
    if (status) return res.status(status).json({ error: msg });
    if (callerKey !== 'admin' && callerKey !== pilotKey) return res.status(403).json({ error: 'Not authorized to add a segment for this pilot' });

    db.get('SELECT id, parser_type, role FROM pilots WHERE pilot_key = ?', [pilotKey], (err, pilot) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!pilot) return res.status(404).json({ error: 'Pilot not found' });

        if (pilot.role === 'traveler' && (isDateOnly || !arrival_time || !departure_airport || !arrival_airport)) return res.status(400).json({ error: 'Travelers must enter a flight with airports and arrival time' });
        const tripValue = pilot.role === 'traveler' || is_personal ? 'PERSONAL' : is_commute ? 'COMMUTE' : null;
        const blockMin = (block_minutes != null && block_minutes > 0) ? Math.round(block_minutes) : null;
        // A NetJets work leg typed as "CQF" must become KCQF, not Calais. Personal and commute
        // flights are airline tickets with real IATA codes, so PUJ stays Punta Cana, not KPUJ.
        const njWork = pilot.parser_type === 'manual_netjets' && !tripValue;
        const cleanApt = a => !a ? null : njWork ? norm3Airport(a) : a.trim().toUpperCase();

        db.run(
            `INSERT INTO segments (pilot_id, type, departure_time, arrival_time, departure_airport, arrival_airport, flight_number, tail, trip, is_dh, is_manual, block_minutes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
            [pilot.id, pilot.role === 'traveler' ? 'flight' : dbType, departure_time, arrival_time || null,
             cleanApt(departure_airport), cleanApt(arrival_airport),
             flight_number || null, tail || null, tripValue, pilot.role !== 'traveler' && is_dh ? 1 : 0, blockMin],
            function (err) {
                if (err) return res.status(500).json({ error: err.message });
                res.json({ success: true, id: this.lastID });
            }
        );
    });
    });
});

// PUT update a manually-added segment -- same previously-missing auth as the other segment-write
// endpoints (admin, or the pilot editing their own schedule).
app.put('/api/pilots/:pilotKey/segments/:id', (req, res) => {
    const db = getDB();
    const { pilotKey, id } = req.params;
    const { departure_time, arrival_time, departure_airport, arrival_airport, flight_number, tail, is_dh, is_personal, is_commute, block_minutes, segment_type, token } = req.body;

    const dbType = (segment_type === 'vacation' || segment_type === 'training') ? segment_type : 'flight';
    const isDateOnly = dbType === 'vacation' || dbType === 'training';

    if (!departure_time) {
        return res.status(400).json({ error: 'departure_time is required' });
    }
    if (!isDateOnly && (!departure_airport || !arrival_airport)) {
        return res.status(400).json({ error: 'departure_airport and arrival_airport are required' });
    }

    _resolvePilotToken(token, db, (status, msg, callerKey) => {
    if (status) return res.status(status).json({ error: msg });
    if (callerKey !== 'admin' && callerKey !== pilotKey) return res.status(403).json({ error: 'Not authorized to edit this pilot\'s segment' });

    db.get('SELECT id, parser_type, role FROM pilots WHERE pilot_key = ?', [pilotKey], (err, pilot) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!pilot) return res.status(404).json({ error: 'Pilot not found' });

        if (pilot.role === 'traveler' && (isDateOnly || !arrival_time || !departure_airport || !arrival_airport)) return res.status(400).json({ error: 'Travelers must enter a flight with airports and arrival time' });
        const tripValue = pilot.role === 'traveler' || is_personal ? 'PERSONAL' : is_commute ? 'COMMUTE' : null;
        const blockMin = (block_minutes != null && block_minutes > 0) ? Math.round(block_minutes) : null;
        // Normalize to the same 3-letter form _pollNetjetsLegCreation() always uses -- confirmed
        // real bug otherwise: a human typing the 4-letter ICAO form ("KBKV") into this edit form
        // stores a different string than the auto-poller's own "BKV", so the poller never
        // recognizes the two as the same airport and keeps creating duplicate legs for one a
        // human already fixed. Scoped to NetJets only -- every other parser already stores its
        // own consistent convention, not worth touching app-wide.
        const finalDepArpt = (pilot.parser_type === 'manual_netjets' && !tripValue && departure_airport) ? norm3Airport(departure_airport) : departure_airport;
        const finalArrArpt = (pilot.parser_type === 'manual_netjets' && !tripValue && arrival_airport) ? norm3Airport(arrival_airport) : arrival_airport;

        db.run(
            // auto_leg_edited=1 unconditionally -- a no-op for a normal segment that never had an
            // auto_leg_key, but marks a NetJets auto-created row as hands-off from here on the
            // instant a human edits it, so _pollNetjetsLegCreation never silently overwrites a
            // manual correction on its next poll (see that function's own header comment).
            `UPDATE segments SET type=?, departure_time=?, arrival_time=?, departure_airport=?, arrival_airport=?,
             flight_number=?, tail=?, trip=?, is_dh=?, is_manual=1, block_minutes=?, auto_leg_edited=1
             WHERE id=? AND pilot_id=?`,
            [pilot.role === 'traveler' ? 'flight' : dbType, departure_time, arrival_time || null,
             finalDepArpt ? finalDepArpt.trim().toUpperCase() : null,
             finalArrArpt ? finalArrArpt.trim().toUpperCase()   : null,
             flight_number || null, tail || null, tripValue, pilot.role !== 'traveler' && is_dh ? 1 : 0, blockMin,
             id, pilot.id],
            function (err) {
                if (err) return res.status(500).json({ error: err.message });
                if (this.changes === 0) return res.status(404).json({ error: 'Segment not found' });
                res.json({ success: true });
            }
        );
    });
    });
});

// DELETE a single manually-added segment -- same previously-missing auth as the other
// segment-write endpoints (admin, or the pilot deleting their own segment).
app.delete('/api/pilots/:pilotKey/segments/:id', (req, res) => {
    const db = getDB();
    const { pilotKey, id } = req.params;

    _resolvePilotToken(req.query.token, db, (status, msg, callerKey) => {
    if (status) return res.status(status).json({ error: msg });
    if (callerKey !== 'admin' && callerKey !== pilotKey) return res.status(403).json({ error: 'Not authorized to delete this pilot\'s segment' });

    db.get('SELECT id FROM pilots WHERE pilot_key = ?', [pilotKey], (err, pilot) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!pilot) return res.status(404).json({ error: 'Pilot not found' });

        // A deleted NetJets leg still filed on the tail would be rebuilt on the next poll, so it's kept
        // as auto_leg_cancelled=3: hidden, not restored by flying (1) or by "Staying" (2).
        db.run(
            'UPDATE segments SET auto_leg_cancelled=3 WHERE id=? AND pilot_id=? AND auto_leg_key IS NOT NULL',
            [id, pilot.id],
            function (err) {
                if (err) return res.status(500).json({ error: err.message });
                if (this.changes > 0) return res.json({ success: true });
                db.run('DELETE FROM segments WHERE id=? AND pilot_id=?', [id, pilot.id], function (err2) {
                    if (err2) return res.status(500).json({ error: err2.message });
                    if (this.changes === 0) return res.status(404).json({ error: 'Segment not found' });
                    res.json({ success: true });
                });
            }
        );
    });
    });
});

// The name the join page puts in a pilot's description (role) for each airline code. When a pilot changes
// airline and the description is still the old airline's name, it follows to the new one (Brett, Sun Country
// to United); a description someone wrote themselves stays.
const AIRLINE_NAMES = {
    RPA: 'Republic Airways', GJS: 'GoJet Airlines', DAL: 'Delta Air Lines', AAL: 'American Airlines',
    SWA: 'Southwest Airlines', GTI: 'Atlas Air', SCX: 'Sun Country Airlines', UAL: 'United Airlines',
    SKW: 'SkyWest Airlines', EJA: 'NetJets',
};
// Does this description just name the airline (code)? Its full name, short name or code, any case: Hunter's
// "Atlas" stayed when he moved to United, since only "Atlas Air" counted. Anything else is the pilot's own text.
function _roleNamesAirline(role, code) {
    const full = AIRLINE_NAMES[(code || '').toUpperCase()];
    const r = String(role || '').trim().toLowerCase();
    if (!full || !r) return false;
    return r === full.toLowerCase() || r === full.split(' ')[0].toLowerCase() || r === String(code).toLowerCase();
}

// Update pilot info (admin)
// Admin can edit any pilot. A pilot can edit their own profile (base/home/airline/parser) --
// this used to have NO auth check at all, meaning anyone who knew or guessed a pilot_key could
// rewrite that pilot's profile with a plain PUT and no token. Now gated via _resolvePilotToken;
// a self-edit additionally can't touch `role`, since that's a permission level (viewer vs pilot),
// not personal info -- only admin may change it.
app.put('/api/pilots/:pilotKey', (req, res) => {
    const db = getDB();
    const { pilotKey } = req.params;
    if (pilotKey === 'admin') return res.status(400).json({ error: 'Cannot modify admin' });
    const { token, name, base, homeAirport, role, parserType, airlineCode, baseEffectiveFrom } = req.body;
    _resolvePilotToken(token, db, (status, msg, callerKey, callerRole) => {
        if (status) return res.status(status).json({ error: msg });
        const isAdmin = callerKey === 'admin';
        if (!isAdmin && callerKey !== pilotKey) return res.status(403).json({ error: 'Not authorized to edit this pilot' });
        if (!cleanText(name)) return res.status(400).json({ error: 'name required' });
        const traveler = isAdmin ? role === 'traveler' : callerRole === 'traveler';
        const profileParser = traveler ? 'none' : (parserType || 'other').trim();
        const profileAirline = traveler ? '' : cleanText(airlineCode, 8).toUpperCase();
        const newBase = cleanAirport(traveler ? homeAirport : base);

        function applyUpdate() {
            const sql = isAdmin
                ? `UPDATE pilots SET name=?, base=?, home_airport=?, role=?, parser_type=?, airline_code=?, shared_by=CASE WHEN ? THEN NULL ELSE shared_by END WHERE pilot_key=?`
                : `UPDATE pilots SET name=?, base=?, home_airport=?, parser_type=?, airline_code=? WHERE pilot_key=?`;
            const params = isAdmin
                ? [cleanText(name), newBase, cleanAirport(homeAirport),
                   cleanText(role, 40), profileParser, profileAirline, traveler ? 1 : 0, pilotKey]
                : [cleanText(name), newBase, cleanAirport(homeAirport),
                   profileParser, profileAirline, pilotKey];
            // Changing airline (Brett, Sun Country to United): the saved calendar link belongs to the old airline,
            // and the auto-sync would keep fetching it through the new parser. Drop it with the old parser's
            // warnings; the form saves the new airline's link right after this. Past flights stay (a sync only
            // removes future ones missing from the feed).
            const newParser = profileParser;
            db.get('SELECT parser_type, airline_code, role FROM pilots WHERE pilot_key=?', [pilotKey], (e0, before) => {
                db.run(sql, params, function(err) {
                    if (err) return res.status(500).json({ error: err.message });
                    if (this.changes === 0) return res.status(404).json({ error: 'Pilot not found' });
                    const parserChanged = !!before && (before.parser_type || 'other') !== newParser;
                    if (!parserChanged) return res.json({ success: true });
                    const roleNow = isAdmin ? cleanText(role, 40) : before.role;
                    const oldName = AIRLINE_NAMES[(before.airline_code || '').toUpperCase()];
                    const newName = AIRLINE_NAMES[cleanText(airlineCode, 8).toUpperCase()];
                    const roleSql = (oldName && newName && _roleNamesAirline(roleNow, before.airline_code)) ? ', role=?' : '';
                    db.run(`DELETE FROM settings WHERE key=?`, [`${pilotKey}_ics_url`], () => {
                        db.run(`UPDATE pilots SET parser_warnings=NULL${roleSql} WHERE pilot_key=?`, roleSql ? [newName, pilotKey] : [pilotKey], () => res.json({ success: true, parserChanged: true }));
                    });
                });
            });
        }

        // A dated base change (baseEffectiveFrom given, and the base is actually different from
        // what's on file) -- record it in pilot_base_history so past segments still resolve
        // against the OLD base (buildGroundPeriods/inferAwayLayovers in app.html), instead of a
        // reassignment silently applying to the pilot's entire history the moment it's saved.
        if (baseEffectiveFrom && newBase) {
            db.get('SELECT id, base FROM pilots WHERE pilot_key=?', [pilotKey], (err, pilotRow) => {
                if (err || !pilotRow || newBase === (pilotRow.base || '').toUpperCase().trim()) {
                    return applyUpdate();
                }
                db.get('SELECT COUNT(*) as cnt FROM pilot_base_history WHERE pilot_id=?', [pilotRow.id], (err2, cntRow) => {
                    const seedOldBase = (cb) => {
                        if (!err2 && cntRow && cntRow.cnt > 0) return cb();
                        // First-ever recorded change for this pilot: bootstrap a floor row for the
                        // OLD base far enough in the past to cover their entire real history.
                        db.run('INSERT INTO pilot_base_history (pilot_id, base, effective_from) VALUES (?, ?, ?)',
                            [pilotRow.id, pilotRow.base || '', '2000-01-01'], () => cb());
                    };
                    seedOldBase(() => {
                        db.run('INSERT INTO pilot_base_history (pilot_id, base, effective_from) VALUES (?, ?, ?)',
                            [pilotRow.id, newBase, baseEffectiveFrom], () => applyUpdate());
                    });
                });
            });
        } else {
            applyUpdate();
        }
    });
});

// NetJets-style manual tracking: duty rotation + per-tour tail. See the netjets_tracking_plan
// design notes -- this is the "rotation/off-days first" slice of that build order, deliberately
// before any ADS-B-driven auto-leg-creation. Same admin-or-self auth pattern as the profile PUT
// above. History-preserving like pilot_base_history -- a new row is always INSERTed, never
// overwrites a prior one, so a past date keeps resolving against whatever cadence/tail was
// actually true then even if it's since changed.
app.put('/api/pilots/:pilotKey/rotation', (req, res) => {
    const db = getDB();
    const { pilotKey } = req.params;
    const { token, anchorDate, daysOn, daysOff, effectiveFrom, family, lineNum, previousFamily, previousLine, ccVariant } = req.body;
    _resolvePilotToken(token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin' && callerKey !== pilotKey) return res.status(403).json({ error: 'Not authorized' });

        // CC has no anchor-date/days-on-off formula to save -- this just records which program
        // (52/60/72/76) the pilot bids, purely informational/display (pilots.cc_variant). The
        // real on/off-duty truth always comes from pilot_cc_schedule_day's uploaded day records,
        // never computed from this number. Short-circuits before the line-formula validation
        // below, which doesn't apply here at all.
        if (ccVariant) {
            if (!['52', '60', '72', '76'].includes(String(ccVariant))) {
                return res.status(400).json({ error: 'ccVariant must be 52, 60, 72, or 76' });
            }
            return db.run('UPDATE pilots SET cc_variant=? WHERE pilot_key=?', [String(ccVariant), pilotKey], function (err) {
                if (err) return res.status(500).json({ error: err.message });
                if (this.changes === 0) return res.status(404).json({ error: 'Pilot not found' });
                // Switching onto CC ends any 7&7/8&6 formula from effectiveFrom (a days_on=0 row)
                // -- otherwise every day without uploaded CC data kept showing the old rotation.
                // History before it stays intact. Only when a rotation exists to end.
                if (!effectiveFrom) return res.json({ success: true });
                db.run(`INSERT INTO pilot_duty_rotation (pilot_id, anchor_date, days_on, days_off, effective_from)
                        SELECT id, ?, 0, 0, ? FROM pilots WHERE pilot_key=? AND EXISTS (SELECT 1 FROM pilot_duty_rotation r WHERE r.pilot_id=pilots.id)
                        ON CONFLICT(pilot_id, effective_from) DO UPDATE SET anchor_date=excluded.anchor_date, days_on=0, days_off=0`,
                    [effectiveFrom, effectiveFrom, pilotKey], (err2) => err2 ? res.status(500).json({ error: err2.message }) : res.json({ success: true }));
            });
        }

        const on = parseInt(daysOn, 10), off = parseInt(daysOff, 10);
        if (!anchorDate || !effectiveFrom || !Number.isFinite(on) || on <= 0 || !Number.isFinite(off) || off <= 0) {
            return res.status(400).json({ error: 'anchorDate, effectiveFrom, daysOn, daysOff (positive integers) required' });
        }
        db.get('SELECT id FROM pilots WHERE pilot_key=?', [pilotKey], (err, pilotRow) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!pilotRow) return res.status(404).json({ error: 'Pilot not found' });
            // Upsert on (pilot_id, effective_from) -- a repeat save on the same day (testing, or
            // just re-saving the same change) updates that same row instead of piling up
            // duplicates with an identical effective_from and no way to tell which is "latest".
            db.run(`INSERT INTO pilot_duty_rotation (pilot_id, anchor_date, days_on, days_off, effective_from) VALUES (?, ?, ?, ?, ?)
                    ON CONFLICT(pilot_id, effective_from) DO UPDATE SET anchor_date=excluded.anchor_date, days_on=excluded.days_on, days_off=excluded.days_off`,
                [pilotRow.id, anchorDate, on, off, effectiveFrom], function(err2) {
                    if (err2) return res.status(500).json({ error: err2.message });
                    db.run('UPDATE pilots SET cc_variant=NULL WHERE id=?', [pilotRow.id], () => {}); // back on a line formula
                    // A real switch (previousFamily/previousLine given, not a first-time setup)
                    // gets a seam row too -- the 28-day transition isn't a clean cutover, see
                    // _computeSeamWindow()'s own header comment.
                    if (previousFamily && previousLine && family && lineNum) {
                        const seam = _computeSeamWindow(previousFamily, previousLine, family, lineNum, effectiveFrom);
                        if (seam) {
                            db.run(`INSERT INTO pilot_duty_rotation_seam (pilot_id, window_start_date, from_key, to_key, table_letter) VALUES (?, ?, ?, ?, ?)`,
                                [pilotRow.id, seam.windowStartStr, seam.fromKey, seam.toKey, seam.tableLetter], () => res.json({ success: true }));
                            return;
                        }
                    }
                    res.json({ success: true });
                });
        });
    });
});

// Notes.md: "no way currently to get them off of a rotation. For testing purposes while NJ is
// in beta." Wipes the rotation formula entirely (plus any seam row and cc_variant) so
// _isNetJetsOnDuty() falls back to pure segment-based off-day detection for this pilot, same as
// before any rotation was ever configured.
app.delete('/api/pilots/:pilotKey/rotation', (req, res) => {
    const db = getDB();
    const { pilotKey } = req.params;
    const { token } = req.body;
    _resolvePilotToken(token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin' && callerKey !== pilotKey) return res.status(403).json({ error: 'Not authorized' });
        db.get('SELECT id FROM pilots WHERE pilot_key=?', [pilotKey], (err, pilotRow) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!pilotRow) return res.status(404).json({ error: 'Pilot not found' });
            db.run('DELETE FROM pilot_duty_rotation WHERE pilot_id=?', [pilotRow.id], () => {
                db.run('DELETE FROM pilot_duty_rotation_seam WHERE pilot_id=?', [pilotRow.id], () => {
                    db.run('UPDATE pilots SET cc_variant=NULL WHERE id=?', [pilotRow.id], function (err2) {
                        if (err2) return res.status(500).json({ error: err2.message });
                        res.json({ success: true });
                    });
                });
            });
        });
    });
});

// One tail per tour instance, keyed by that tour's own on-duty start date -- upserted via ON
// CONFLICT since a correction or a recorded mid-tour swap should replace the row, not stack one.
app.put('/api/pilots/:pilotKey/tour-tail', (req, res) => {
    const db = getDB();
    const { pilotKey } = req.params;
    const { token, tourStartDate, tail, startAirport } = req.body;
    _resolvePilotToken(token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin' && callerKey !== pilotKey) return res.status(403).json({ error: 'Not authorized' });
        const cleanTail = (tail || '').toUpperCase().trim();
        const cleanStartAirport = (startAirport || '').toUpperCase().trim() || null;
        if (!tourStartDate || !cleanTail) return res.status(400).json({ error: 'tourStartDate and tail required' });
        db.get('SELECT id FROM pilots WHERE pilot_key=?', [pilotKey], (err, pilotRow) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!pilotRow) return res.status(404).json({ error: 'Pilot not found' });
            db.get(`SELECT t.tail, t.last_leg_id, s.auto_leg_complete AS last_leg_done FROM pilot_tour_tail t LEFT JOIN segments s ON s.id=t.last_leg_id WHERE t.pilot_id=? AND t.tour_start_date=?`, [pilotRow.id, tourStartDate], (err1a, priorRow) => {
                if (err1a) return res.status(500).json({ error: err1a.message });
                // Mid-tour tail swap (raised directly: "there also should be able to tail swap it
                // too") -- a real, known gap before this fix: switching the saved tail mid-tour
                // changes which callsign _getOnDutyNetjetsPilots() derives going forward, but
                // whatever was still OPEN under the OLD callsign was simply abandoned -- never
                // marked complete, never touched again, sitting there forever (confirmed live
                // twice this session with Mack's own test tail changes, each requiring a manual
                // SQL cleanup). Finalize it here instead, the moment a genuine tail CHANGE is
                // detected (not a same-tail re-save, which just refreshes start_airport).
                const oldTail = (priorRow?.tail || '').toUpperCase().trim();
                const isSwap = oldTail && oldTail !== cleanTail;
                // Still flying the old tail toward a named last leg: a new tail waits for that leg
                // to land (_netjetsLegCreationPass makes the switch), or swapping now would cancel it.
                if (isSwap && priorRow.last_leg_id && !priorRow.last_leg_done) {
                    return db.run(`UPDATE pilot_tour_tail SET next_tail=?, next_start_airport=?, edited_at=? WHERE pilot_id=? AND tour_start_date=?`, [cleanTail, cleanStartAirport, new Date().toISOString(), pilotRow.id, tourStartDate], err1b => {
                        if (err1b) return res.status(500).json({ error: err1b.message });
                        res.json({ success: true, queued: true });
                    });
                }
                const finalizeOldLeg = (cb) => {
                    if (!isSwap) return cb();
                    const oldCallsign = ejaFlightNumber(oldTail);
                    if (!oldCallsign) return cb();
                    _closeOutTourLegs(db, pilotRow.id, `${oldCallsign}|${tourStartDate}|%`, cb);
                };
                // Reset, then a different tail: no row to compare with, but legs flown on another tail this
                // tour mean it's a swap all the same.
                const ifFlewAnother = cb => priorRow ? cb(false) : db.get(
                    `SELECT 1 FROM segments WHERE pilot_id=? AND auto_leg_key LIKE ? AND auto_leg_key NOT LIKE ? AND auto_leg_complete=1 AND auto_leg_cancelled=0 LIMIT 1`,
                    [pilotRow.id, `EJA%|${tourStartDate}|%`, `${ejaFlightNumber(cleanTail)}|%`], (e, r) => cb(!e && !!r));
                finalizeOldLeg(() => ifFlewAnother(flewAnother => {
                    // COALESCE(excluded.start_airport, start_airport) normally keeps a re-save that
                    // only touches the tail field from blanking an already-saved start airport --
                    // but a genuine swap needs the OPPOSITE: the new tail's start_airport means
                    // "wherever this NEW aircraft is being met," not Day 1's original airport, so a
                    // swap always takes whatever start_airport the client supplies (even if blank,
                    // clearing the stale Day-1 value rather than silently keeping it).
                    const startAirportSql = isSwap
                        ? `start_airport=excluded.start_airport, last_leg_id=NULL, next_tail=NULL, next_start_airport=NULL, start_guess=0, tail_since=excluded.tail_since`
                        : `start_guess=CASE WHEN excluded.start_airport IS NULL OR excluded.start_airport=start_airport THEN start_guess ELSE 0 END, start_airport=COALESCE(excluded.start_airport, start_airport)`;
                    // edited_at: when the tour was last saved (created_at is the first save), for the dashboard and Lookup
                    db.run(`INSERT INTO pilot_tour_tail (pilot_id, tour_start_date, tail, start_airport, tail_since, edited_at) VALUES (?, ?, ?, ?, ?, ?)
                            ON CONFLICT(pilot_id, tour_start_date) DO UPDATE SET tail=excluded.tail, edited_at=excluded.edited_at, ${startAirportSql}`,
                        [pilotRow.id, tourStartDate, cleanTail, cleanStartAirport, isSwap || flewAnother ? new Date().toISOString() : null, new Date().toISOString()], function(err2) {
                            if (err2) return res.status(500).json({ error: err2.message });
                            // Back on a tail closed out earlier this tour (Reset, or a swap away and back): its legs
                            // that haven't departed come back. Only a close-out leaves a row both complete and
                            // cancelled (_closeOutTourLegs), and without this the poller never touches them again
                            // (Brian's EJA23 CHS->PHL and PHL->MDT after a Reset and re-save, 12/6).
                            const cs = ejaFlightNumber(cleanTail);
                            if (!cs) return res.json({ success: true, swapped: isSwap });
                            db.run(`UPDATE segments SET auto_leg_complete=0, auto_leg_cancelled=0 WHERE pilot_id=? AND auto_leg_key LIKE ?
                                    AND auto_leg_complete=1 AND auto_leg_cancelled=1 AND auto_leg_edited=0 AND departure_time > ?`,
                                [pilotRow.id, `${cs}|${tourStartDate}|%`, new Date().toISOString()], function (err3) {
                                    if (!err3 && this.changes) console.log(`[NetJets] ${pilotKey}: ${this.changes} closed-out leg(s) on ${cs} back on the schedule`);
                                    res.json({ success: true, swapped: isSwap });
                                });
                        });
                }));
            });
        });
    });
});

// "Leaving this aircraft": the pilot names their last leg on this tail, ahead of time. Later legs
// come off the schedule as auto_leg_cancelled=2, so a change of plans (segmentId null) restores
// only those. The poller keeps skipping later legs until a new tail is saved.
app.put('/api/pilots/:pilotKey/tour-tail/last-leg', (req, res) => {
    const db = getDB();
    const { pilotKey } = req.params;
    const { token, tourStartDate, segmentId } = req.body;
    _resolvePilotToken(token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin' && callerKey !== pilotKey) return res.status(403).json({ error: 'Not authorized' });
        if (!tourStartDate) return res.status(400).json({ error: 'tourStartDate required' });
        db.get(`SELECT t.tail, p.id AS pilot_id FROM pilot_tour_tail t JOIN pilots p ON p.id=t.pilot_id WHERE p.pilot_key=? AND t.tour_start_date=?`, [pilotKey, tourStartDate], (err, tailRow) => {
            if (err) return res.status(500).json({ error: err.message });
            const cs = tailRow ? ejaFlightNumber(String(tailRow.tail).toUpperCase().trim()) : null;
            if (!cs) return res.status(404).json({ error: 'No tail saved for this tour' });
            const keyLike = `${cs}|${tourStartDate}|%`;
            const restore = cb => db.run(`UPDATE segments SET auto_leg_cancelled=0 WHERE pilot_id=? AND auto_leg_key LIKE ? AND auto_leg_cancelled=2`, [tailRow.pilot_id, keyLike], cb);
            const setLastLeg = (id, cb) => db.run(`UPDATE pilot_tour_tail SET last_leg_id=?, next_tail=CASE WHEN ? IS NULL THEN NULL ELSE next_tail END, edited_at=? WHERE pilot_id=? AND tour_start_date=?`, [id, id, new Date().toISOString(), tailRow.pilot_id, tourStartDate], cb);
            if (!segmentId) return restore(() => setLastLeg(null, () => res.json({ success: true, removed: 0 })));
            db.get(`SELECT id, departure_time FROM segments WHERE id=? AND pilot_id=? AND auto_leg_key LIKE ?`, [segmentId, tailRow.pilot_id, keyLike], (err2, leg) => {
                if (err2) return res.status(500).json({ error: err2.message });
                if (!leg) return res.status(404).json({ error: 'That leg is not on this tail' });
                restore(() => setLastLeg(leg.id, () => {
                    db.run(`UPDATE segments SET auto_leg_cancelled=2 WHERE pilot_id=? AND auto_leg_key LIKE ? AND id!=? AND auto_leg_cancelled=0 AND auto_leg_complete=0 AND departure_time>?`,
                        [tailRow.pilot_id, keyLike, leg.id, leg.departure_time], function (err3) {
                            if (err3) return res.status(500).json({ error: err3.message });
                            res.json({ success: true, removed: this.changes });
                        });
                }));
            });
        });
    });
});

// Clear a tour's saved tail/start_airport entirely (Notes.md: "should be able to remove tail
// for a tour/starting airport"). Same reasoning as the swap path above -- whatever's still OPEN
// under the cleared tail's callsign gets finalized so it doesn't sit abandoned forever.
app.delete('/api/pilots/:pilotKey/tour-tail', (req, res) => {
    const db = getDB();
    const { pilotKey } = req.params;
    const { token, tourStartDate } = req.body;
    _resolvePilotToken(token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin' && callerKey !== pilotKey) return res.status(403).json({ error: 'Not authorized' });
        if (!tourStartDate) return res.status(400).json({ error: 'tourStartDate required' });
        db.get('SELECT id FROM pilots WHERE pilot_key=?', [pilotKey], (err, pilotRow) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!pilotRow) return res.status(404).json({ error: 'Pilot not found' });
            db.get('SELECT tail FROM pilot_tour_tail WHERE pilot_id=? AND tour_start_date=?', [pilotRow.id, tourStartDate], (err1, row) => {
                if (err1) return res.status(500).json({ error: err1.message });
                const finalizeOpenLeg = (cb) => {
                    const cs = row?.tail ? ejaFlightNumber(String(row.tail).toUpperCase().trim()) : null;
                    if (!cs) return cb();
                    _closeOutTourLegs(db, pilotRow.id, `${cs}|${tourStartDate}|%`, cb);
                };
                finalizeOpenLeg(() => {
                    db.run('DELETE FROM pilot_tour_tail WHERE pilot_id=? AND tour_start_date=?', [pilotRow.id, tourStartDate], function (err2) {
                        if (err2) return res.status(500).json({ error: err2.message });
                        res.json({ success: true });
                    });
                });
            });
        });
    });
});

// Notes.md: "Once a month is uploaded for CC schedule no way to revert that." Clears every
// pilot_cc_schedule_day row for the given YYYY-MM so a bad upload (wrong file, wrong month) can
// be wiped and re-uploaded clean instead of being stuck upserted over indefinitely.
app.delete('/api/pilots/:pilotKey/cc-schedule', (req, res) => {
    const db = getDB();
    const { pilotKey } = req.params;
    const { token, month } = req.body;
    if (!/^\d{4}-\d{2}$/.test(month || '')) return res.status(400).json({ error: 'month must be YYYY-MM' });
    _resolvePilotToken(token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin' && callerKey !== pilotKey) return res.status(403).json({ error: 'Not authorized' });
        db.get('SELECT id FROM pilots WHERE pilot_key=?', [pilotKey], (err, pilotRow) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!pilotRow) return res.status(404).json({ error: 'Pilot not found' });
            db.run(`DELETE FROM pilot_cc_schedule_day WHERE pilot_id=? AND date LIKE ?`, [pilotRow.id, `${month}-%`], function (err2) {
                if (err2) return res.status(500).json({ error: err2.message });
                res.json({ success: true, deleted: this.changes });
            });
        });
    });
});

// NetJets voluntary tour extension (requested directly): the pilot stays on past the tour's last
// day instead of airlining home. One row per extra day, keyed to the tour it extends so the tour
// start (and its saved tail) doesn't change. Admin-or-self.
app.put('/api/pilots/:pilotKey/tour-extension', (req, res) => {
    const db = getDB();
    const { pilotKey } = req.params;
    const { token, tourStartDate, date } = req.body;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(tourStartDate || '') || !/^\d{4}-\d{2}-\d{2}$/.test(date || '') || date <= tourStartDate) {
        return res.status(400).json({ error: 'tourStartDate and a later date (YYYY-MM-DD) required' });
    }
    _resolvePilotToken(token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin' && callerKey !== pilotKey) return res.status(403).json({ error: 'Not authorized' });
        db.get('SELECT id FROM pilots WHERE pilot_key=?', [pilotKey], (err, pilotRow) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!pilotRow) return res.status(404).json({ error: 'Pilot not found' });
            db.run(`INSERT INTO pilot_tour_extension (pilot_id, date, tour_start_date) VALUES (?, ?, ?)
                    ON CONFLICT(pilot_id, date) DO UPDATE SET tour_start_date=excluded.tour_start_date`,
                [pilotRow.id, date, tourStartDate], (err2) => err2 ? res.status(500).json({ error: err2.message }) : res.json({ success: true }));
        });
    });
});

app.delete('/api/pilots/:pilotKey/tour-extension', (req, res) => {
    const db = getDB();
    const { pilotKey } = req.params;
    const { token, date } = req.body;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    _resolvePilotToken(token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin' && callerKey !== pilotKey) return res.status(403).json({ error: 'Not authorized' });
        db.get('SELECT id FROM pilots WHERE pilot_key=?', [pilotKey], (err, pilotRow) => {
            if (err) return res.status(500).json({ error: err.message });
            if (!pilotRow) return res.status(404).json({ error: 'Pilot not found' });
            db.run('DELETE FROM pilot_tour_extension WHERE pilot_id=? AND date=?', [pilotRow.id, date], function (err2) {
                if (err2) return res.status(500).json({ error: err2.message });
                res.json({ success: true, deleted: this.changes });
            });
        });
    });
});

// Delete pilot and their segments (admin-only -- was previously callable by anyone with no
// token at all, same gap the PUT endpoint above had).
app.delete('/api/pilots/:pilotKey', (req, res) => {
    const db = getDB();
    const { pilotKey } = req.params;
    if (pilotKey === 'admin') return res.status(400).json({ error: 'Cannot delete admin' });
    _resolvePilotToken(req.query.token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin') return res.status(403).json({ error: 'Admin access required' });
        db.run(`DELETE FROM pilots WHERE pilot_key=?`, [pilotKey], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            if (this.changes === 0) return res.status(404).json({ error: 'Pilot not found' });
            res.json({ success: true });
        });
    });
});

// Regenerate login token (admin-only -- same previously-missing auth as above; this one's
// especially sensitive since it silently invalidates and reissues someone else's login link).
app.post('/api/pilots/:pilotKey/regenerate-token', (req, res) => {
    const db = getDB();
    const { pilotKey } = req.params;
    if (pilotKey === 'admin') return res.status(400).json({ error: 'Cannot modify admin' });
    _resolvePilotToken(req.query.token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin') return res.status(403).json({ error: 'Admin access required' });
        const token = generateToken();
        db.run(`UPDATE pilots SET token=? WHERE pilot_key=?`, [token, pilotKey], function(err) {
            if (err) return res.status(500).json({ error: err.message });
            if (this.changes === 0) return res.status(404).json({ error: 'Pilot not found' });
            res.json({ success: true, token });
        });
    });
});

// GET segments by date range (optional filter)
app.get('/api/segments', requireAdmin, (req, res) => {
    const db = getDB();
    const { pilotKey, startDate, endDate } = req.query;

    let query = 'SELECT s.*, p.name, p.base FROM segments s JOIN pilots p ON s.pilot_id = p.id WHERE 1=1';
    const params = [];

    if (pilotKey) {
        query += ' AND p.pilot_key = ?';
        params.push(pilotKey);
    }

    if (startDate) {
        query += ' AND s.departure_time >= ?';
        params.push(startDate);
    }

    if (endDate) {
        query += ' AND s.departure_time <= ?';
        params.push(endDate);
    }

    query += ' ORDER BY s.departure_time';

    db.all(query, params, (err, rows) => {
        if (err) {
            return res.status(500).json({ error: err.message });
        }
        res.json(rows);
    });
});

// ICS sync endpoint — saves URL then delegates to syncPilotICS. Was previously callable by
// anyone with no token at all -- also let an attacker point any pilot's auto-sync at a URL of
// their choosing (the server fetches it unconditionally), not just overwrite the schedule once.
// Now gated the same as the other pilot-scoped write endpoints (admin, or the pilot syncing
// their own schedule).
// A link with a login in it (United CCS+: https://ID:PASSWORD@ccsplus...) never goes back to the browser with
// the password: GET /ics-url sends ICS_SAVED_PASSWORD in its place (the app is plain http, so this keeps the
// password to the one trip when it's first typed). A sync that sends the placeholder back, with the same
// host and ID, gets the saved password put back in; a different host or ID needs the real password.
const ICS_SAVED_PASSWORD = '__saved__';
function _maskIcsUrl(url) {
    try { const u = new URL(url); if (!u.password) return url; u.password = ICS_SAVED_PASSWORD; return u.toString(); } catch { return url; }
}
function _unmaskIcsUrl(url, storedUrl) {
    let u; try { u = new URL(url); } catch { return { url }; }
    if (decodeURIComponent(u.password) !== ICS_SAVED_PASSWORD) return { url };
    let s; try { s = new URL(storedUrl || ''); } catch { s = null; }
    if (!s || !s.password || s.host !== u.host || decodeURIComponent(s.username).toUpperCase() !== decodeURIComponent(u.username).toUpperCase())
        return { error: 'Enter the calendar password again' };
    u.password = s.password;
    return { url: u.toString() };
}

app.post('/api/pilots/:pilotKey/sync-ics', async (req, res) => {
    const { pilotKey } = req.params;
    if (pilotKey === 'admin') return res.status(403).json({ error: 'Not allowed' });
    const { token } = req.body;
    let { url } = req.body;
    if (!url) return res.status(400).json({ error: 'url is required' });

    const db = getDB();
    _resolvePilotToken(token, db, async (status, msg, callerKey) => {
    if (status) return res.status(status).json({ error: msg });
    if (callerKey !== 'admin' && callerKey !== pilotKey) return res.status(403).json({ error: 'Not authorized to sync this pilot\'s schedule' });

    db.get(`SELECT value FROM settings WHERE key=?`, [`${pilotKey}_ics_url`], async (eS, row) => {
    let stored = null; try { stored = row ? JSON.parse(row.value).url : null; } catch {}
    const un = _unmaskIcsUrl(url, stored);
    if (un.error) return res.status(400).json({ error: un.error });
    url = un.url;

    db.run(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`,
        [`${pilotKey}_ics_url`, JSON.stringify({ url })]);

    try {
        const result = await syncPilotICS(pilotKey, url);
        res.json(result);
    } catch (err) {
        res.status(err.status || 500).json({ error: err.message });
    }
    });
    });
});

// GET stored ICS URL for a pilot -- this is a real third-party credential (most ICS subscription
// URLs embed a private per-crew-member auth token), so it needs the same gate as the write
// endpoints above (admin, or the pilot reading their own URL back), not just the write side.
app.get('/api/pilots/:pilotKey/ics-url', (req, res) => {
    const { pilotKey } = req.params;
    const db = getDB();
    _resolvePilotToken(req.query.token, db, (status, msg, callerKey) => {
    if (status) return res.status(status).json({ error: msg });
    if (callerKey !== 'admin' && callerKey !== pilotKey) return res.status(403).json({ error: 'Not authorized to view this pilot\'s ICS URL' });
    db.get(`SELECT value FROM settings WHERE key=?`, [`${pilotKey}_ics_url`], (err, row) => {
        if (err) return res.status(500).json({ error: err.message });
        const data = row ? JSON.parse(row.value) : null;
        res.json({ url: data?.url ? _maskIcsUrl(data.url) : null });
    });
    });
});

// Schedaero sync — fetch one month using credentials from request body
app.post('/api/pilots/kyle/sync-schedaero', requireKyle, async (req, res) => {
    let { cookie, schedaeroUrl, apiToken, month, year } = req.body;
    // The browser only ever has the placeholder for a saved token or cookie: use the saved one.
    const saved = getSchedaeroCreds();
    if (cookie === SCHEDAERO_SAVED) cookie = saved.cookie;
    if (apiToken === SCHEDAERO_SAVED) apiToken = saved.apiToken;
    if (!cookie || !schedaeroUrl || !apiToken) {
        return res.status(400).json({ error: 'cookie, schedaeroUrl, and apiToken are required' });
    }
    if (!isSchedaeroUrl(schedaeroUrl)) return res.status(400).json({ error: 'Not a Schedaero URL' });
    const targetMonth = parseInt(month) || (new Date().getMonth() + 1);
    const targetYear  = parseInt(year)  || new Date().getFullYear();
    let events;
    try {
        events = await fetchSchedaeroMonth(cookie, schedaeroUrl, apiToken, targetMonth, targetYear);
    } catch (err) {
        return res.status(err.status || 500).json({ error: err.message, sessionExpired: err.sessionExpired || false });
    }
    const db = getDB();
    db.get('SELECT id FROM pilots WHERE pilot_key=?', ['kyle'], async (err, pilot) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!pilot) return res.status(404).json({ error: 'Pilot not found' });
        try {
            const added = await importSchedaeroEvents(db, pilot.id, events, targetMonth, targetYear);
            res.json({ success: true, segmentsAdded: added });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });
});

// Quick sync — uses saved server-side credentials, no body needed (for mobile)
app.post('/api/pilots/kyle/quick-sync-schedaero', requireKyle, async (req, res) => {
    const db = getDB();
    {
        const creds = getSchedaeroCreds();
        if (!creds.cookie || !creds.url || !creds.apiToken) {
            return res.status(400).json({ error: 'Incomplete saved credentials.' });
        }
        const now = new Date();
        const months = schedaeroSyncMonths(creds, now);
        db.get('SELECT id FROM pilots WHERE pilot_key=?', ['kyle'], async (err2, pilot) => {
            if (err2 || !pilot) return res.status(500).json({ error: 'Pilot not found' });
            let totalAdded = 0;
            for (const { month, year } of months) {
                try {
                    const events = await fetchSchedaeroMonth(creds.cookie, creds.url, creds.apiToken, month, year);
                    totalAdded += await importSchedaeroEvents(db, pilot.id, events, month, year);
                } catch (e) {
                    return res.status(e.status || 500).json({ error: e.message, sessionExpired: e.sessionExpired || false });
                }
            }
            res.json({ success: true, segmentsAdded: totalAdded });
        });
    }
});

// Company crew lookup — returns captain for a given date where Kyle is SIC
// Fetches the Schedaero daily calendar using stored credentials and parses
// <BottomLeft>CAPT/KDK</BottomLeft> crew assignments.
app.get('/api/kyle/company-crew', requireKyle, async (req, res) => {
    const { date } = req.query; // YYYY-MM-DD
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date required (YYYY-MM-DD)' });
    const db = getDB();
    (async () => {
        const creds = getSchedaeroCreds();
        if (!creds.cookie || !creds.url) return res.status(400).json({ error: 'Incomplete credentials' });
        const baseUrl = creds.url.split('?')[0]; // strip any existing query params
        const calUrl = `${baseUrl}/${date}?ajax=true&_=${Date.now()}`;
        const origin = new URL(creds.url).origin;
        const csrfMatch = creds.cookie.match(/(?:^|;\s*)(?:__Host-)?AviCSRF=([^;]+)/);
        const csrf = csrfMatch ? csrfMatch[1].trim() : null;
        const headers = {
            'Cookie': creds.cookie,
            'Accept': 'application/json, text/javascript, */*; q=0.01',
            'X-Requested-With': 'XMLHttpRequest',
            'Referer': `${origin}/`,
        };
        if (csrf)          headers['X-AviCSRF'] = csrf;
        if (creds.apiToken) headers['X-Avinode-ApiToken'] = creds.apiToken;
        try {
            const response = await fetch(calUrl, { headers });
            if (!response.ok) {
                return res.status(response.status).json({ error: `Schedaero returned ${response.status}`, sessionExpired: response.status === 302 || response.status === 401 });
            }
            const text = await response.text();
            const CREW = {
                HSB: 'Hans Brosbol', TJB: 'Thomas Bressie', MEV: 'Martin Valla',
                JAL: 'Lonnie Legner', AJB: 'Aleks Biteman', TAJ: 'Tyler Johnson',
                LWK: 'Luke Knudsvig', GWM: 'Greg Medsker',
            };
            const assignments = [];
            const re = /<BottomLeft>([^<]*)<\/BottomLeft>/gi;
            let m;
            while ((m = re.exec(text)) !== null) {
                const crew = m[1].trim();
                if (!crew) continue;
                const parts = crew.split('/');
                if (parts.length >= 2 && parts[1].trim().toUpperCase() === 'KDK') {
                    const captInit = parts[0].trim().toUpperCase();
                    assignments.push({ captainInitials: captInit, captainName: CREW[captInit] || null, raw: crew });
                }
            }
            res.json({ date, assignments });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    })();
});

// ── Token auth API ──────────────────────────────────────────────────────
// Resolve a token → pilot info (used on app load)
app.get('/api/pilots/by-token/:token', (req, res) => {
    const db = getDB();
    const token = req.params.token;
    db.get(`SELECT pilot_key, name, base, role, shared_by, wrapped_seen FROM pilots WHERE token=?`, [token], (err, row) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!row) return res.status(404).json({ error: 'Invalid token' });
        db.run(`UPDATE pilots SET last_active=? WHERE token=?`, [new Date().toISOString(), token]);
        res.json({ pilotKey: row.pilot_key, name: row.name, base: row.base, isViewer: row.role === 'viewer', isTraveler: row.role === 'traveler', sharedBy: row.shared_by || null, wrappedSeen: row.wrapped_seen || null });
    });
});

// Get token for a pilot (admin only) -- labeled admin-only in this comment but had NO actual
// enforcement at all: a bare unauthenticated GET handed back any pilot's real login token
// directly, the literal credential itself (worse than the schedule read/write gaps fixed
// alongside this -- those needed guessing a pilot_key to act on someone's data, this one handed
// out the exact token needed to BE them, fully, everywhere). No client code calls this route
// (looks unused), but it was live on the server regardless. Now actually gated as its comment
// always claimed.
app.get('/api/pilots/:pilotKey/token', (req, res) => {
    const db = getDB();
    _resolvePilotToken(req.query.token, db, (status, msg, callerKey) => {
    if (status) return res.status(status).json({ error: msg });
    if (callerKey !== 'admin') return res.status(403).json({ error: 'Admin access required' });
    db.get(`SELECT token FROM pilots WHERE pilot_key=?`, [req.params.pilotKey], (err, row) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!row) return res.status(404).json({ error: 'Pilot not found' });
        res.json({ token: row.token });
    });
    });
});
};
