// Startup timing (2026-11-03): restarts had crept up to ~30-45s before the site answered; each stage logs its elapsed time so the slow one is visible in pm2 logs.
const _bootT0 = Date.now();
const _bootMark = label => console.log(`[boot] ${label}: ${((Date.now() - _bootT0) / 1000).toFixed(1)}s`);
require('dotenv').config();
const express = require('express');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const multer = require('multer');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const cors = require('cors');
const bodyParser = require('body-parser');
const { getDB, generateToken, pruneFlightLog } = require('./lib/db');
const { DEMO_PILOTS, buildDemoSegments, demoPilotExtras } = require('./lib/demo-data');
const swim = require('./lib/swim');
const stdds = require('./lib/stdds');
const tfms = require('./lib/tfms');
const tfdm = require('./lib/tfdm');
// Test mode (CREWSYNC_TEST=1, set only by tests/): loading this file starts nothing. No port, no timers,
// no cache files, and db.js uses the CREWSYNC_DB scratch database. Tests read functions from module.exports.
const TEST = process.env.CREWSYNC_TEST === '1';
// Admin dashboard: the Schedaero session's last check, and console.error calls in the last 24h.
let _schedaeroStatus = null;
const _errorTimes = [];
const _recentErrors = []; // last 8 { at, msg } for the Admin Panel's System Health; tokens masked
{
    const _origError = console.error.bind(console);
    console.error = (...args) => {
        const t = Date.now();
        _errorTimes.push(t);
        while (_errorTimes.length && _errorTimes[0] < t - 86400000) _errorTimes.shift();
        try {
            const msg = args.map(a => a instanceof Error ? a.message : typeof a === 'string' ? a : JSON.stringify(a)).join(' ')
                .replace(/(token"?\s*[:=]\s*"?|[?&]u=)[^"&\s,}]+/gi, '$1***').slice(0, 240);
            _recentErrors.push({ at: t, msg });
            if (_recentErrors.length > 8) _recentErrors.shift();
        } catch (_) {}
        _origError(...args);
    };
}
const navdata = require('./lib/navdata');
const vnas = require('./lib/vnas');
_bootMark('modules + feed caches loaded');

const app = express();
const PORT = process.env.PORT || 3000;

// Airport city lookup — loaded once at startup from OurAirports data
let _airportCities = {};
try {
    const raw = fs.readFileSync(path.join(__dirname, 'data', 'airports.json'), 'utf8');
    _airportCities = JSON.parse(raw);
    console.log(`Airport lookup loaded: ${Object.keys(_airportCities).length} entries`);
} catch (e) {
    console.warn('Airport lookup not available — run scripts/fetch-airports.js to enable');
}

// Middleware
const compression = require('compression');
app.use(compression());
app.use(cors());
app.use(bodyParser.json());
// HTML pages: the browser may keep a copy but must check with the server on every load (ETag), so a
// deploy shows up on the next open, including the iOS home-screen app. This replaced `no-store`,
// which forced the full download every time. app.html itself is served by sendAppHtml().
app.use((req, res, next) => {
    if (req.path.endsWith('.html') || req.path === '/' || req.path === '/app' || req.path === '/landing' || req.path === '/join') {
        res.setHeader('Cache-Control', 'no-cache');
    }
    next();
});
// Before the static files: app.js / app.css / airports.json are served pre-compressed and versioned (sendVersionedAsset).
app.get(['/app.js', '/app.css', '/airports.json'], (req, res) => sendVersionedAsset(req, res));
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// Crew Calendar (/crew-calendar): Kyle's company ON/OFF and flying-balance page. A separate tool kept
// outside this repo and database, in its own folder (default ../crew-calendar, i.e. /var/www/crew-calendar
// on the droplet): code, Schedaero data files, its own password. Mounted only if that folder exists, so
// CrewSync runs the same without it. It reads CrewSync's stored Schedaero session read-only, nothing else.
{
    const crewCalDir = process.env.CREW_CALENDAR_DIR || path.join(__dirname, '..', 'crew-calendar');
    try {
        if (fs.existsSync(path.join(crewCalDir, 'router.js'))) {
            app.use('/crew-calendar', require(path.join(crewCalDir, 'router.js'))({ express, webappDir: __dirname }));
            console.log('[crew-calendar] mounted at /crew-calendar from', crewCalDir);
        }
    } catch (e) { console.error('[crew-calendar] not mounted:', e.message); }
}

const upload = multer({ storage: multer.memoryStorage() });

// ===== Schedule parsers (parsers/) =====
const {
    parseICS, parseRosterBusterICS, parseDeltaMiCrewICS, parseAmericanICS, parseSouthwestICS, parseECrewICS, parseUnitedCCSICS, ECREW_IATA_ALIASES,
    parseCSV, normalizeTime, parseBlockToMinutes, parseVCS_skywest, parseCcScheduleText, autoDetectParser,
    formatICSDatetime, _tzFormatter, localTZToUTC, _reservesToBaseTime,
} = require('./parsers');

// Schedaero returns UTC times without a Z — append it so JS parses them as UTC, not local
function asUtcIso(s) {
    if (!s || /Z$|[+-]\d{2}:?\d{2}$/.test(s)) return s;
    return s + 'Z';
}

// Kyle's corporate (Part 91/135, SpiritJets/SJJ) flights don't get a dispatched flight number
// the way an airline leg does -- the real, actually-used flight number is SJJ + the FIRST THREE
// digits of the tail (confirmed directly: N176US -> SJJ176). Previously this wasn't computed at
// all -- parseSchedaeroData() just stored flightNumber: null, so every Schedaero segment ever
// synced has a null flight_number in the DB, and the frontend's own tail-based fallback
// (deriveCallsign()) and the server's mirror of it (deriveServerCallsign()) both took ALL digits
// from the tail rather than just the first three -- harmless for N176US (exactly three digits
// already) but wrong for any tail with more than three, which would derive a callsign that
// doesn't match the real one ADS-B/SWIM/FlightAware actually use for that aircraft.
function sjjFlightNumber(tail) {
    const digits = (tail || '').replace(/\D/g, '').slice(0, 3);
    return digits ? `SJJ${digits}` : null;
}

// NetJets helpers (netjets.js). The leg-creation pass below still lives here.
const netjets = require('./lib/netjets');
const {
    ejaFlightNumber, _seamKey, _lastFridayOfMonth, _computeSeamWindow, _seamDayValue, routeDest,
    _resolveRotationAtServer, _netjetsTourStartServer, _netjetsTourStartFromScheduleServer, _tourStartDateForServer, _findNearestAirportCode, _tfmsLegArrived,
    _tfmsLegFlown, _tfmsLegCancelled, _tfmsLegFlownNear, _tfmsPlanFor, NJ_CALLSIGN_RE, NJ_ETA_GRACE_MS,
    NJ_SILENT_MS, NJ_LEG_MATCH_MS, _njLegDone, _njFlyingLeg, _njLegFor, _njLegGate,
    _njRouteOnly, _pilotArrival, _njDepartedMs, _tfmsOnlyFlownLegs, _netjetsUpcomingChain, _netjetsTailElsewhere,
    NETJETS_DISPLAY_SAME_DEPARTURE_TOLERANCE_MS, resolveNetjetsLegsForDisplay, NETJETS_LEG_MATCH_TOLERANCE_MS, NETJETS_SAME_DEPARTURE_TOLERANCE_MS, NETJETS_PLACEHOLDER_APT_RE, _collapseSameDepartureLegs,
} = netjets;
const { ccNormalizeCode, ccCodeInfo } = require('./frontend/src/netjets/cc-codes.js');
// Real NetJets pilots' only way to export a CC schedule is "Print/Save as PDF" from the Yahoo
// Mail message (confirmed directly against a real sample, 11-2026.pdf) -- but that specific
// driver (Producer: "Microsoft: Print To PDF") produces a PDF with no extractable Unicode text
// layer, confirmed by testing two different pdf-parse versions against the real sample (both
// returned effectively empty text despite the page visually showing crisp real text). The only
// way to get the content back out is OCR: rasterize each page with poppler's `pdftoppm`, then
// recognize each page image with the native `tesseract` CLI (both system packages installed on
// the droplet). Deliberately the CLI, not the `tesseract.js` npm package -- tried that first and
// confirmed live that its worker_threads-based worker doesn't actually exit when
// `worker.terminate()` resolves (a stray test process sat there burning ~70% CPU and 188MB for
// minutes after finishing, on a 1 vCPU/1GB box with ~425MB available -- unacceptable to ship).
// The native CLI is a plain one-shot child process like `pdftoppm` already is: confirmed exit
// code 0 and zero lingering processes after a real run. `timeout`+`killSignal` on both execFile
// calls as a hard backstop against a malformed/huge input hanging either tool.
const _OCR_EXEC_TIMEOUT_MS = 60000;
async function _ocrPdfBuffer(buffer) {
    const tmpDir = path.join(os.tmpdir(), 'cc-pdf-' + crypto.randomBytes(8).toString('hex'));
    fs.mkdirSync(tmpDir, { recursive: true });
    try {
        const pdfPath = path.join(tmpDir, 'input.pdf');
        fs.writeFileSync(pdfPath, buffer);
        const pagePrefix = path.join(tmpDir, 'page');
        await new Promise((resolve, reject) => {
            execFile('pdftoppm', ['-png', '-r', '200', pdfPath, pagePrefix],
                { timeout: _OCR_EXEC_TIMEOUT_MS, killSignal: 'SIGKILL' },
                (err, stdout, stderr) => {
                    if (err) return reject(new Error(`pdftoppm failed: ${stderr || err.message}`));
                    resolve();
                });
        });
        const pageFiles = fs.readdirSync(tmpDir)
            .filter(f => f.startsWith('page') && f.endsWith('.png'))
            .sort((a, b) => {
                // "page-1.png", "page-2.png", ... -- numeric sort, not lexical (avoids "page-10"
                // sorting before "page-2").
                const na = parseInt(a.match(/-(\d+)\.png$/)?.[1] || '0', 10);
                const nb = parseInt(b.match(/-(\d+)\.png$/)?.[1] || '0', 10);
                return na - nb;
            });
        if (!pageFiles.length) throw new Error('pdftoppm produced no page images');

        let text = '';
        for (const f of pageFiles) {
            const outPrefix = path.join(tmpDir, path.basename(f, '.png') + '-ocr');
            await new Promise((resolve, reject) => {
                execFile('tesseract', [path.join(tmpDir, f), outPrefix],
                    { timeout: _OCR_EXEC_TIMEOUT_MS, killSignal: 'SIGKILL' },
                    (err, stdout, stderr) => {
                        if (err) return reject(new Error(`tesseract failed: ${stderr || err.message}`));
                        resolve();
                    });
            });
            text += fs.readFileSync(outPrefix + '.txt', 'utf-8') + '\n';
        }
        return text;
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
}


function parseSchedaeroData(data, filterMonth, filterYear) {
    const crew = Array.isArray(data.crew) ? data.crew[0] : null;
    if (!crew) return [];

    const events = [];

    for (const seg of (crew.segments || [])) {
        if (!seg.departureAirport || !seg.arrivalAirport || !seg.departureTime) continue;
        // Filter uses UTC-aware Date so month boundary near midnight CDT is handled correctly
        if (filterMonth && filterYear) {
            const d = new Date(asUtcIso(seg.departureTime));
            if (d.getMonth() + 1 !== filterMonth || d.getFullYear() !== filterYear) continue;
        }
        events.push({
            type: 'flight',
            departureTime: asUtcIso(seg.departureTime),
            arrivalTime: seg.arrivalTime ? asUtcIso(seg.arrivalTime) : null,
            departureAirport: seg.departureAirport,
            arrivalAirport: seg.arrivalAirport,
            tail: seg.aircraftDescription || null,
            trip: seg.tripName || null,
            flightNumber: sjjFlightNumber(seg.aircraftDescription)
        });
    }

    for (const evt of (crew.events || [])) {
        const text = (evt.text || '').trim().toUpperCase();
        if (text === 'HARD') {
            if (filterMonth && filterYear) {
                const d = new Date(asUtcIso(evt.startDate));
                if (d.getMonth() + 1 !== filterMonth || d.getFullYear() !== filterYear) continue;
            }
            const date = evt.startDate.substring(0, 10);
            events.push({ type: 'hard', departureTime: `${date}T00:00:00` });
        } else if (text.startsWith('VAC')) {
            const start = new Date((evt.startDate || '').substring(0, 10) + 'T12:00:00Z');
            const end   = new Date((evt.endDate || evt.end || evt.startDate || '').substring(0, 10) + 'T12:00:00Z');
            if (isNaN(start)) continue;
            for (let d = new Date(start); d < end; d.setDate(d.getDate() + 1)) {
                if (filterMonth && filterYear) {
                    if (d.getUTCMonth() + 1 !== filterMonth || d.getUTCFullYear() !== filterYear) continue;
                }
                const dateStr = d.toISOString().substring(0, 10);
                events.push({ type: 'vacation', departureTime: `${dateStr}T00:00:00` });
            }
        } else if (/^(OFD|OFFICE|TRNG|TRAV|FH|FHOL|FLOATING)\b/.test(text) || text.startsWith('SOFT')) {
            // Office days, training (TRNG) and training travel (TRAV) count as training, and a floating holiday as
            // vacation. TRNG/TRAV were dropped until 12/9: Kyle's March 2026 (indoc, CTS, Hawker Initial at FSI ICT)
            // came in as its 4 days off only. A soft day is a tentative day off around peak travel:
            // Schedaero itself turns it into HARD or a work day by 5PM the day before, so the next
            // sync replaces it and nothing here has to convert it. Same end-exclusive span as VAC,
            // but always at least the start day.
            const type  = text.startsWith('SOFT') ? 'soft' : /^(FH|FHOL|FLOATING)\b/.test(text) ? 'vacation' : 'training';
            const start = new Date((evt.startDate || '').substring(0, 10) + 'T12:00:00Z');
            const end   = new Date((evt.endDate || evt.end || evt.startDate || '').substring(0, 10) + 'T12:00:00Z');
            if (isNaN(start)) continue;
            const d = new Date(start);
            do {
                if (!filterMonth || !filterYear || (d.getUTCMonth() + 1 === filterMonth && d.getUTCFullYear() === filterYear)) {
                    events.push({ type, departureTime: `${d.toISOString().substring(0, 10)}T00:00:00` });
                }
                d.setUTCDate(d.getUTCDate() + 1);
            } while (d < end);
        }
    }

    // Overlapping entries (a TRAV day inside a TRNG span) would make two rows for one day: keep one per type + date.
    const seenDay = new Set();
    return events.filter(e => {
        if (e.type === 'flight') return true;
        const k = e.type + '|' + e.departureTime;
        if (seenDay.has(k)) return false;
        seenDay.add(k);
        return true;
    });
}

// Airport database and code helpers (airports.js)
const {
    _aptCoords, _aptTimezone, _iataToIcaoApt, _icaoToIataApt, _aptRegion, _AIRPORT_RENAMES,
    iataToIcaoAirport, icaoToIataAirport, _kCodeCollides, norm3Airport, aptKey, sameAirport,
} = require('./lib/airports');
_bootMark('airport tables loaded');


// Every pilot's real parser type and airline code live in the pilots table itself (parser_type,
// airline_code columns) -- this used to be hardcoded here for kyle/adam/sam/logan/drew, silently
// overriding whatever was in their DB row, which went stale (see db.js's one-time
// coreRosterMigrated backfill, which copied the original hardcoded values in before this was
// removed). getParserForPilot stays as a named function (rather than inlining pilotRow.parser_type
// everywhere) so every call site reads it the same way.
function getParserForPilot(pilotKey, pilotRow) {
    // 'other' triggers autoDetectParser() on upload instead of silently assuming any one
    // specific airline's exact column format for a pilot nobody's told the system about yet.
    return pilotRow?.parser_type || 'other';
}

// ===== API Routes =====

// GET all pilots
// Resolve a token to a pilot identity for access checks -- same pattern as _resolveIntelAuthor
// (defined further down, used for Crew Intel writes), kept separate since this one also hands
// back role so callers can recognize a viewer without a second query.
function _resolvePilotToken(token, db, cb) {
    if (!token) return cb(401, 'Authentication required');
    db.get('SELECT pilot_key, role FROM pilots WHERE token=?', [token], (err, row) => {
        if (err) return cb(500, err.message);
        if (!row) return cb(401, 'Invalid token');
        cb(null, null, row.pilot_key, row.role);
    });
}

// Whether `viewerKey` may see `targetKey`'s schedule: admin still sees everyone unconditionally,
// a pilot (or viewer) can always see their own row, and otherwise an accepted friend_requests
// row must exist in either direction (there's no canonical requester/recipient ordering once
// accepted, so this checks both). View-only guests used to be exempt here too (saw every pilot
// no matter what), but that meant a guest account had no real access boundary at all -- a viewer
// now has to be explicitly friended, same as a real pilot, via the admin-only friend toggle (see
// db.js's one-time viewerFriendsSeeded migration for how existing viewers' current access was
// preserved when this changed).
// Route guards. The token comes from the query string, like every other gated read here.
function requireAdmin(req, res, next) {
    _resolvePilotToken(req.query.token, getDB(), (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin') return res.status(403).json({ error: 'Admin access required' });
        next();
    });
}

function requireCanViewPilot(req, res, next) {
    const db = getDB();
    _resolvePilotToken(req.query.token, db, (status, msg, viewerKey, viewerRole) => {
        if (status) return res.status(status).json({ error: msg });
        _canViewPilot(db, viewerKey, viewerRole, req.params.pilotKey, allowed => {
            if (!allowed) return res.status(403).json({ error: 'not_friends' });
            next();
        });
    });
}

// Text people type that other people's pages show (names, role, airports). Cleaned when it's saved, so
// no page can be handed HTML through it: escaping every place a name is shown is easy to miss once.
// Apostrophes stay (O'Brien); the pages that put a name inside a quoted attribute escape it too.
const cleanText = (v, max = 60) => String(v ?? '').replace(/\s+/g, ' ').replace(/[<>"`&\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
const cleanAirport = v => String(v ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
const escHtml = v => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// Settings hold other services' keys and pilots' calendar URLs, so they're admin only. The Schedaero
// session isn't a setting any more: it lives in .env (see getSchedaeroCreds) behind requireKyle.
function requireSettingsAccess(req, res, next) {
    requireAdmin(req, res, next);
}

// Kyle (or admin) only: the Schedaero routes act on Kyle's company login. Token from the query string
// or the JSON body.
function requireKyle(req, res, next) {
    _resolvePilotToken(req.query.token || req.body?.token, getDB(), (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'kyle' && callerKey !== 'admin') return res.status(403).json({ error: 'Kyle only' });
        next();
    });
}

// Kyle's Schedaero session lives in the droplet's .env (SCHEDAERO_*), not the database, so a copy of
// dispatch.db never carries it. The sync form saves a fresh cookie here, which updates process.env and
// rewrites those lines of .env. The crew calendar's fetch.js reads the same variables (it inherits this
// process's environment).
const SCHEDAERO_ENV = { url: 'SCHEDAERO_URL', apiToken: 'SCHEDAERO_API_TOKEN', cookie: 'SCHEDAERO_COOKIE', monthsBack: 'SCHEDAERO_MONTHS_BACK', monthsAhead: 'SCHEDAERO_MONTHS_AHEAD' };
// Stands in for a saved Schedaero API token or cookie in what goes back to the browser (plain http): the
// browser sends it back and the server uses the saved value. See maskedSchedaeroCreds / routes/pilots.js.
const SCHEDAERO_SAVED = '__saved__';
function maskedSchedaeroCreds() {
    const c = getSchedaeroCreds();
    if (c.apiToken) c.apiToken = SCHEDAERO_SAVED;
    if (c.cookie) c.cookie = SCHEDAERO_SAVED;
    return c;
}
function getSchedaeroCreds() {
    const c = {};
    for (const [k, env] of Object.entries(SCHEDAERO_ENV)) if (process.env[env]) c[k] = process.env[env];
    return c;
}
function saveSchedaeroCreds(creds) {
    const envPath = path.join(__dirname, '.env');
    let text = '';
    try { text = fs.readFileSync(envPath, 'utf8'); } catch (_) {}
    for (const [k, env] of Object.entries(SCHEDAERO_ENV)) {
        if (creds[k] == null || creds[k] === '' || creds[k] === SCHEDAERO_SAVED) continue;
        const v = String(creds[k]).trim();
        if (/[\r\n']/.test(v)) throw new Error(`${k} has a character .env can't hold`);
        process.env[env] = v;
        const line = `${env}='${v}'`, re = new RegExp(`^${env}=.*$`, 'm');
        text = re.test(text) ? text.replace(re, () => line) : text.replace(/\n?$/, '\n') + line + '\n';
    }
    const tmp = envPath + '.tmp';
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, envPath);
}
const isSchedaeroUrl = u => { try { const h = new URL(u).hostname; return h === 'avinode.com' || h.endsWith('.avinode.com'); } catch (_) { return false; } };

function _canViewPilot(db, viewerKey, viewerRole, targetKey, cb) {
    if (viewerKey === 'admin' || viewerKey === targetKey) return cb(true);
    db.get(
        `SELECT 1 FROM friend_requests WHERE status='accepted' AND
         ((requester_key=? AND recipient_key=?) OR (requester_key=? AND recipient_key=?))`,
        [viewerKey, targetKey, targetKey, viewerKey],
        (err, row) => cb(!!row)
    );
}




// ── Friends ──────────────────────────────────────────────────────────────
// Replaces the old "everyone sees everyone" model: a pilot (or viewer) only sees another
// pilot's schedule once an accepted friend_requests row exists between them (see _canViewPilot
// above). Admin alone is unaffected -- still sees every pilot, same as before this system existed.

// Creates a notification for `pilotKey` and best-effort pushes it to their subscribed devices
// (pushToAll is a no-op if push isn't configured or they have no subscriptions -- safe to call
// unconditionally). Friend-related notifications don't need crossing_key dedup since each one is
// a natural one-time event (a given request/accept/admin-assign only ever fires once), so it's
// left NULL and the table's UNIQUE constraint on crossing_key (NULLs don't conflict) is a non-issue.
function _notifyPilot(db, pilotKey, title, body, url = '/app') {
    db.run(
        `INSERT INTO notifications (pilot_key, title, body, url) VALUES (?, ?, ?, ?)`,
        [pilotKey, title, body, url],
        function (err) {
            if (err) return;
            db.get('SELECT COUNT(*) as cnt FROM notifications WHERE pilot_key=? AND is_read=0', [pilotKey], (_, row) => {
                pushToAll(pilotKey, { title, body, url, unreadCount: row?.cnt || 1 });
            });
        }
    );
}

// Crew visibility defaults to visible the instant a friendship exists (app.html's
// getCrewVisible() only ever excludes keys explicitly listed in hidden_crew) -- but unfriending
// someone explicitly adds them to hidden_crew (app.html's removeFriend()), and nothing ever
// cleared that out again. Re-friending the same person later left them silently toggled off
// despite being a brand-new friendship, because the stale hidden_crew entry from the earlier
// unfriend was still sitting there. Called for both parties whenever a friendship newly becomes
// accepted, regardless of which of the three paths (request auto-accept, respond-accept,
// admin-assign) created it, and regardless of which side is the one taking the action -- the
// other party's own hidden_crew needs the same cleanup even though they aren't the caller here.
function _unhideFromEachOther(db, keyA, keyB) {
    [[keyA, keyB], [keyB, keyA]].forEach(([self, other]) => {
        db.get(`SELECT hidden_crew FROM pilots WHERE pilot_key=?`, [self], (err, row) => {
            if (err || !row) return;
            let hidden;
            try { hidden = row.hidden_crew ? JSON.parse(row.hidden_crew) : []; } catch { hidden = []; }
            if (!Array.isArray(hidden) || !hidden.includes(other)) return;
            db.run(`UPDATE pilots SET hidden_crew=? WHERE pilot_key=?`, [JSON.stringify(hidden.filter(k => k !== other)), self]);
        });
    });
}

// Shared by GET /api/friends (caller's own list) and GET /api/admin/friends/:pilotKey (admin
// reading any pilot's list) -- same JOIN query, just parameterized by whose rows to pull.
function _getFriendsData(db, targetKey, cb) {
    db.all(
        `SELECT fr.*, p.name AS other_name, p.role AS other_role, p.shared_by AS other_shared_by, o.name AS other_owner FROM friend_requests fr
         JOIN pilots p ON p.pilot_key = CASE WHEN fr.requester_key=? THEN fr.recipient_key ELSE fr.requester_key END
         LEFT JOIN pilots o ON o.pilot_key = p.shared_by
         WHERE fr.requester_key=? OR fr.recipient_key=?`,
        [targetKey, targetKey, targetKey],
        (err, rows) => {
            if (err) return cb(err);
            const friends = [], incoming = [], outgoing = [];
            rows.forEach(r => {
                const otherKey = r.requester_key === targetKey ? r.recipient_key : r.requester_key;
                // isViewer lets the frontend tell the two apart: a real pilot's OWN crew-facing
                // lists (map legend, crew-visibility toggles, pill bar, crossings/off-days prefetch
                // -- everything that reads visiblePilotKeys()) must still exclude a friended
                // viewer, since the client never registers a viewer into PILOT_NAMES/PILOT_COLORS
                // and showing one there renders as a nameless/colorless blank. But the Friends
                // panel itself should keep showing them, just labeled, rather than silently
                // dropping a real connection -- see visiblePilotKeys()'s own filter in app.html.
                const entry = { pilotKey: otherKey, name: r.other_name, since: r.responded_at || r.created_at, isViewer: r.other_role === 'viewer', sharedBy: r.other_shared_by || null, sharedByName: r.other_owner || null };
                if (r.status === 'accepted') friends.push(entry);
                else if (r.requester_key === targetKey) outgoing.push(entry);
                else incoming.push(entry);
            });
            cb(null, { friends, incoming, outgoing });
        }
    );
}


const VIEWER_PENDING_LIMIT = 5;





// ── Admin friend management ────────────────────────────────────────────────
// Lets admin directly assign/remove a friendship between any two pilots, bypassing the
// request/accept flow entirely -- the equivalent of the seed migration's "already accepted,
// no human approval needed" posture, but usable any time from the admin panel instead of only
// once at login. Every endpoint here requires callerKey === 'admin'; viewers don't get this.








async function _handlePilotUpload(req, res, db, pilotKey) {
    let events = [];
    let warnings = [];

    // Get pilot first so we can use their parser_type and airline_code from DB
    db.get('SELECT id, parser_type, airline_code, base, home_airport FROM pilots WHERE pilot_key = ?', [pilotKey], async (err, pilot) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!pilot) return res.status(404).json({ error: 'Pilot not found' });

        // Detect file type and parse using pilot's stored parser_type + airline_code
        const filename = req.file.originalname.toLowerCase();
        let parserType = getParserForPilot(pilotKey, pilot);
        const airlineCode = pilot.airline_code || '';

        // CC52/60/72/76 NetJets pilots upload their monthly schedule email (saved as a plain
        // text file) the exact same way every other pilot uploads their own schedule file --
        // no flight-leg segments come out of this, so it short-circuits before the
        // segments-table-oriented logic below entirely. Safe to attempt regardless of file
        // extension (the parser itself is what decides whether it recognizes the content); a
        // 7&7/8&6 NetJets pilot who has no reason to use this just gets a clean "no recognizable
        // schedule days" error if they ever pick a file here, not a silently-wrong result.
        if (parserType === 'manual_netjets') {
            let fileContent;
            if (filename.endsWith('.pdf')) {
                // The real NetJets export pilots actually have is "Print/Save as PDF" of the
                // Yahoo Mail schedule message via Microsoft's Print-to-PDF driver -- confirmed
                // directly against a real sample (11-2026.pdf) that this driver's output has NO
                // extractable text layer (two different text-extraction libraries both came back
                // empty against the real file, despite the page visually showing crisp text), so
                // OCR via _ocrPdfBuffer() is required, not optional, for this specific case.
                try {
                    fileContent = await _ocrPdfBuffer(req.file.buffer);
                } catch (pdfErr) {
                    return res.status(400).json({ error: `Could not read PDF: ${pdfErr.message}` });
                }
            } else {
                fileContent = req.file.buffer.toString('utf-8');
            }
            const { days, warnings: ccWarnings } = parseCcScheduleText(fileContent);
            db.run('UPDATE pilots SET parser_warnings = ? WHERE id = ?', [ccWarnings.length ? JSON.stringify(ccWarnings) : null, pilot.id]);
            if (!days.length) {
                return res.status(400).json({ error: 'No recognizable schedule days found in that file', warnings: ccWarnings });
            }
            return _saveCcScheduleDays(db, pilot.id, days, err2 => {
                if (err2) return res.status(500).json({ error: err2.message });
                logEvent(pilotKey, 'upload:cc-schedule');
                res.json({ success: true, ccSchedule: true, daysParsed: days.length, warnings: ccWarnings });
            });
        }

        try {
            const fileContent = req.file.buffer.toString('utf-8');
            // 'pending' = an earlier file wasn't recognized either: try again, a new file may be a known format.
            if (parserType === 'other' || parserType === 'pending') {
                const detected = autoDetectParser(filename, fileContent);
                // Not a known format, or read as a calendar with no flights in it: keep the file for admin
                // (a report with it attached) so a parser can be written, and tell the pilot that's what happened.
                if (!detected.parser || !detected.events.length) {
                    db.run('UPDATE pilots SET parser_type = ? WHERE pilot_key = ?', ['pending', pilotKey]);
                    require('./routes/reports').fileUnreadSchedule(db, pilotKey, { source: 'upload', filename: req.file.originalname, buffer: req.file.buffer,
                        reason: detected.parser ? `Read as ${detected.parser}, but no flights came out.` : 'No parser recognized it.' });
                    return res.status(422).json({ error: "CrewSync can't read this schedule format yet. Your file was sent to the admin so support can be added. Your account is all set.", pending: true });
                }
                events = detected.events;
                parserType = detected.parser;
                db.run('UPDATE pilots SET parser_type = ? WHERE pilot_key = ?', [parserType, pilotKey]);
            } else if (filename.endsWith('.ics')) {
                if (parserType === 'ics_american') {
                    ({ events, warnings } = parseAmericanICS(fileContent));
                } else if (parserType === 'ics_southwest') {
                    ({ events, warnings } = parseSouthwestICS(fileContent));
                } else if (parserType === 'ics_united') {
                    ({ events, warnings } = parseUnitedCCSICS(fileContent));
                } else {
                    events = parserType === 'ics_rosterbuster'
                        ? parseRosterBusterICS(fileContent)
                        : parserType === 'ics_delta_micrew'
                        ? parseDeltaMiCrewICS(fileContent)
                        : (parserType === 'ics_scx' || parserType === 'ics_ecrew')
                        ? parseECrewICS(fileContent, airlineCode, ECREW_IATA_ALIASES[airlineCode] || [])
                        : parseICS(fileContent);
                }
            } else if (filename.endsWith('.vcs') || (filename.endsWith('.ics') && fileContent.includes('PRODID:SkyWest Inc SkedPlus+'))) {
                events = parseVCS_skywest(fileContent);
            } else if (filename.endsWith('.csv')) {
                events = parseCSV(fileContent, airlineCode);
            } else {
                return res.status(400).json({ error: 'Unsupported file type. Use .ics, .csv, or .vcs' });
            }
        } catch (parseError) {
            return res.status(400).json({ error: `Parse error: ${parseError.message}` });
        }

        // Fill reserve location from pilot's airline base (where they report for duty)
        const pilotBase = pilot.base || pilot.home_airport || '';
        if (pilotBase) {
            _reservesToBaseTime(events, pilotBase);
            events.forEach(ev => {
                if (ev.type === 'reserve' && !ev.departureAirport) {
                    ev.departureAirport = pilotBase;
                    ev.arrivalAirport   = pilotBase;
                }
            });
        }

        // Persist whatever this parse found unrecognized so it surfaces in the admin panel even
        // if the warnings in this response are never looked at -- overwritten each upload, not
        // accumulated (see db.js).
        db.run('UPDATE pilots SET parser_warnings = ? WHERE id = ?', [warnings.length ? JSON.stringify(warnings) : null, pilot.id]);

        // Replace all non-manual events for the date range covered by this file, then insert fresh.
        // This ensures re-uploading a corrected file removes stale events from a previous broken parse.
        if (events.length === 0) {
            return res.json({ success: true, segmentsAdded: 0, parser: parserType, warnings });
        }

        const allTimes = events.flatMap(e => [e.departureTime, e.arrivalTime]).filter(Boolean).sort();
        const rangeStart = allTimes[0].slice(0, 10);
        const rangeEnd   = allTimes[allTimes.length - 1].slice(0, 10);

        db.run(
            `DELETE FROM segments WHERE pilot_id=? AND (is_manual IS NULL OR is_manual=0) AND departure_time>=? AND departure_time<=?`,
            [pilot.id, rangeStart + 'T00:00:00', rangeEnd + 'T23:59:59'],
            (delErr) => {
                if (delErr) return res.status(500).json({ error: delErr.message });

                let completed = 0;
                const errors = [];
                const done = () => {
                    completed++;
                    if (completed === events.length) {
                        if (errors.length > 0)
                            return res.status(500).json({ error: 'Some segments failed', details: errors });
                        logEvent(pilotKey, 'upload:schedule');
                        res.json({ success: true, segmentsAdded: events.length, parser: parserType, warnings });
                    }
                };

                events.forEach(event => {
                    db.run(
                        `INSERT INTO segments (pilot_id, type, departure_time, arrival_time, departure_airport, arrival_airport, tail, trip, flight_number, is_dh, block_minutes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                        [pilot.id, event.type, event.departureTime || null, event.arrivalTime || null, event.departureAirport || null, event.arrivalAirport || null, event.tail || null, event.trip || null, event.flightNumber || null, event.dh ? 1 : 0, event.blockMinutes || null],
                        err => { if (err) errors.push(err.message); done(); }
                    );
                });
            }
        );
    });
}









// The pilot is leaving this tail: a leg that hasn't departed comes off the schedule, the rest are done.
function _closeOutTourLegs(db, pilotId, keyLike, cb) {
    db.run(`UPDATE segments SET auto_leg_cancelled=1 WHERE pilot_id=? AND auto_leg_key LIKE ? AND auto_leg_complete=0 AND auto_leg_cancelled=0 AND departure_time>?`,
        [pilotId, keyLike, new Date().toISOString()], () => {
            db.run(`UPDATE segments SET auto_leg_complete=1 WHERE pilot_id=? AND auto_leg_key LIKE ? AND auto_leg_complete=0`, [pilotId, keyLike], () => cb());
        });
}



// Used by _handlePilotUpload()'s manual_netjets branch -- upserts one row per day (ON CONFLICT
// so re-uploading the same month, or a corrected re-send, updates in place rather than
// duplicating).
function _saveCcScheduleDays(db, pilotId, days, cb) {
    const stmt = db.prepare(`INSERT INTO pilot_cc_schedule_day (pilot_id, date, status) VALUES (?, ?, ?)
            ON CONFLICT(pilot_id, date) DO UPDATE SET status=excluded.status`);
    for (const d of days) stmt.run(pilotId, d.date, d.status);
    stmt.finalize(cb);
}






// Which stored row each synced event updates. Exact match first (type + departure time + origin). A flight the
// feed now lists at another time (scheduled -> actual once it flies, or a retime) matches the stored row with the
// same flight number and origin departing within 12 h, nearest first, each row used once. This used to require
// the same UTC date: Drew's GJS4398 RIC->EWR (12/7) was scheduled 19:20Z, flew 01:32Z the next UTC day, and got
// a second row while the scheduled one stayed (past rows are never deleted as stale), so his day showed both.
// supersededIds: unmatched flight rows with an incoming flight of the same number and origin within 12 h, i.e.
// duplicates an earlier sync left behind; they're removed even though they're in the past.
const SYNC_RETIME_MS = 12 * 3600000;
function _matchSyncedSegments(existing, events) {
    const ms = t => { if (!t) return NaN; return Date.parse(/[zZ]|[+-]\d\d:\d\d$/.test(t) ? t : t + 'Z'); }; // stored strings of one pilot share a form
    const exact = new Map();
    for (const s of existing) exact.set(`${s.type}|${s.departure_time || ''}|${s.departure_airport || ''}`, s.id);
    const rowFor = new Map(), matchedIds = new Set();
    for (const ev of events) {
        const id = exact.get(`${ev.type}|${ev.departureTime || ''}|${ev.departureAirport || ''}`);
        if (id && !matchedIds.has(id)) { rowFor.set(ev, id); matchedIds.add(id); }
    }
    const flights = existing.filter(s => s.type === 'flight' && s.flight_number && s.departure_time);
    const near = (ev, s) => s.flight_number === ev.flightNumber && (s.departure_airport || '') === (ev.departureAirport || '')
        && Math.abs(ms(s.departure_time) - ms(ev.departureTime)) <= SYNC_RETIME_MS;
    for (const ev of events) {
        if (rowFor.has(ev) || ev.type !== 'flight' || !ev.flightNumber || !ev.departureTime) continue;
        const best = flights.filter(s => !matchedIds.has(s.id) && near(ev, s))
            .sort((a, b) => Math.abs(ms(a.departure_time) - ms(ev.departureTime)) - Math.abs(ms(b.departure_time) - ms(ev.departureTime)))[0];
        if (best) { rowFor.set(ev, best.id); matchedIds.add(best.id); }
    }
    const incomingFlights = events.filter(ev => ev.type === 'flight' && ev.flightNumber && ev.departureTime);
    const supersededIds = new Set(flights.filter(s => !matchedIds.has(s.id) && incomingFlights.some(ev => near(ev, s))).map(s => s.id));
    return { rowFor, matchedIds, supersededIds };
}

// Core ICS sync logic — shared by the HTTP endpoint and the auto-sync scheduler
async function syncPilotICS(pilotKey, urlOverride = null) {
    const db = getDB();

    const url = urlOverride || await new Promise((resolve, reject) => {
        db.get(`SELECT value FROM settings WHERE key=?`, [`${pilotKey}_ics_url`], (err, row) => {
            if (err) return reject(err);
            const data = row ? JSON.parse(row.value) : null;
            resolve(data?.url || null);
        });
    });
    if (!url) throw new Error('No ICS URL configured');
    // Apple/iCloud publishes calendar subscription links as webcal:// -- same protocol as
    // https, just a different scheme name signaling "subscribe" to calendar apps. Node's
    // fetch doesn't know that scheme, so normalize it here (the one place all sync paths
    // funnel through: manual sync, auto-sync scheduler, and upload-triggered resync).
    let fetchUrl = url.replace(/^webcal:\/\//i, 'https://');
    // A link that needs a login carries it as https://USER:PASSWORD@host/... (United CCS+: employee ID and
    // the calendar-sync password, HTTP Basic). fetch() refuses a URL with credentials, so they become the
    // Authorization header. The stored link is a credential either way (see GET /ics-url).
    const headers = {};
    try {
        const u = new URL(fetchUrl);
        if (u.username || u.password) {
            headers.Authorization = 'Basic ' + Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64');
            // United's Akamai front stalls Node's default user agent from the droplet until the request times
            // out (curl and browsers answer in 0.3s; a made-up "CrewSync" agent gets 403), so send a browser's.
            headers['User-Agent'] = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
            headers.Accept = 'text/calendar,*/*';
            u.username = ''; u.password = '';
            fetchUrl = u.toString();
        }
    } catch (_) {}

    const limitMs = 15000; // covers the body too
    let resp, icsText;
    try {
        resp = await fetch(fetchUrl, { headers, signal: AbortSignal.timeout(limitMs) });
        // The airline refusing the login is a bad ID/password, not our own auth failing: say so, and don't pass
        // their 401 on as ours.
        if (resp.status === 401 || resp.status === 403) throw Object.assign(new Error('The calendar login was refused: check the ID and calendar password'), { status: 400 });
        if (!resp.ok) throw Object.assign(new Error(`ICS fetch returned ${resp.status}`), { status: resp.status });
        icsText = await resp.text();
    } catch (e) {
        if (e.name === 'TimeoutError' || e.name === 'AbortError') throw Object.assign(new Error(`The airline's calendar server didn't answer within ${limitMs / 1000} seconds. Try again in a few minutes.`), { status: 504 });
        throw e;
    }

    const pilot = await new Promise((resolve, reject) => {
        db.get('SELECT id, parser_type, airline_code, base, home_airport FROM pilots WHERE pilot_key = ?', [pilotKey], (err, row) => {
            if (err) return reject(err); resolve(row);
        });
    });
    if (!pilot) throw new Error('Pilot not found');

    const resolvedParser = pilot.parser_type || 'ics';
    const resolvedCode = pilot.airline_code || '';
    let events, warnings = [];
    if (resolvedParser === 'ics_american') {
        ({ events, warnings } = parseAmericanICS(icsText));
    } else if (resolvedParser === 'ics_southwest') {
        ({ events, warnings } = parseSouthwestICS(icsText));
    } else if (resolvedParser === 'ics_united') {
        ({ events, warnings } = parseUnitedCCSICS(icsText));
    } else {
        events = resolvedParser === 'ics_rosterbuster'
            ? parseRosterBusterICS(icsText)
            : resolvedParser === 'ics_delta_micrew'
            ? parseDeltaMiCrewICS(icsText)
            : (resolvedParser === 'ics_scx' || resolvedParser === 'ics_ecrew')
            ? parseECrewICS(icsText, resolvedCode, ECREW_IATA_ALIASES[resolvedCode] || [])
            : parseICS(icsText);
    }
    // A link from an airline with no parser of its own (Other) that gave no flights: keep what it returned
    // for admin, at most once a week (routes/reports.js fileUnreadSchedule).
    if (!events.length && ['other', 'pending', 'ics'].includes(resolvedParser)) {
        require('./routes/reports').fileUnreadSchedule(db, pilotKey, { source: 'link', buffer: Buffer.from(icsText || '', 'utf8'),
            reason: 'The calendar link worked, but no flights came out of it.' });
    }
    // Persist whatever this parse found unrecognized so it surfaces in the admin panel even
    // for an unattended auto-sync -- overwritten each run, not accumulated (see db.js).
    db.run('UPDATE pilots SET parser_warnings = ? WHERE id = ?', [warnings.length ? JSON.stringify(warnings) : null, pilot.id]);

    const pilotBase = pilot.base || '';
    if (pilotBase) {
        _reservesToBaseTime(events, pilotBase);
        events.forEach(ev => {
            if (ev.type === 'reserve' && !ev.departureAirport) {
                ev.departureAirport = pilotBase;
                ev.arrivalAirport   = pilotBase;
            }
        });
    }

    const nowIso = new Date().toISOString();

    const existing = await new Promise((resolve, reject) => {
        db.all(
            'SELECT id, type, departure_time, arrival_time, departure_airport, flight_number FROM segments WHERE pilot_id = ? AND (is_manual IS NULL OR is_manual = 0)',
            [pilot.id],
            (err, rows) => { if (err) return reject(err); resolve(rows); }
        );
    });

    const { rowFor, matchedIds, supersededIds } = _matchSyncedSegments(existing, events);

    const staleIds = existing
        // A reserve window that has started but not ended can still be replaced by the feed. Past rows stay
        // (history), except one the feed now lists at a different time (supersededIds).
        .filter(s => !matchedIds.has(s.id) && (supersededIds.has(s.id) || (s.departure_time || '') >= nowIso || (s.type === 'reserve' && (s.arrival_time || '') >= nowIso)))
        .map(s => s.id);

    if (staleIds.length > 0) {
        const placeholders = staleIds.map(() => '?').join(',');
        await new Promise((resolve, reject) => {
            db.run(`DELETE FROM segments WHERE id IN (${placeholders})`, staleIds, err => {
                if (err) return reject(err); resolve();
            });
        });
    }

    if (events.length === 0) return { success: true, segmentsAdded: 0, warnings };

    await Promise.all(events.map(ev => new Promise((resolve, reject) => {
        const existingId = rowFor.get(ev);
        if (existingId) {
            // Includes departure_time/departure_airport now too -- when this row was found via the
            // flight-number/date fallback (not the exact key), those are exactly the fields that
            // changed (scheduled -> actual) and need correcting, not just left at their old values.
            db.run(
                `UPDATE segments SET departure_time=?, departure_airport=?, arrival_time=?, arrival_airport=?, tail=?, trip=?, flight_number=?, is_dh=?, block_minutes=? WHERE id=?`,
                [ev.departureTime||null, ev.departureAirport||null, ev.arrivalTime||null, ev.arrivalAirport||null, ev.tail||null, ev.trip||null, ev.flightNumber||null, ev.dh?1:0, ev.blockMinutes||null, existingId],
                err => { if (err) return reject(err); resolve(); }
            );
        } else {
            db.run(
                `INSERT INTO segments (pilot_id, type, departure_time, arrival_time, departure_airport, arrival_airport, tail, trip, flight_number, is_dh, block_minutes) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
                [pilot.id, ev.type, ev.departureTime||null, ev.arrivalTime||null, ev.departureAirport||null, ev.arrivalAirport||null, ev.tail||null, ev.trip||null, ev.flightNumber||null, ev.dh?1:0, ev.blockMinutes||null],
                err => { if (err) return reject(err); resolve(); }
            );
        }
    })));

    return { success: true, segmentsAdded: events.length, warnings };
}



// ── Schedaero helpers ────────────────────────────────────────────────────────

async function fetchSchedaeroMonth(cookie, schedaeroUrl, apiToken, month, year) {
    const url = `${schedaeroUrl}?month=${month}&year=${year}`;
    const origin = new URL(schedaeroUrl).origin;
    const csrfMatch = cookie.match(/(?:^|;\s*)(?:__Host-)?AviCSRF=([^;]+)/);
    const csrf = csrfMatch ? csrfMatch[1].trim() : null;
    const headers = {
        'Cookie': cookie,
        'Accept': '*/*',
        'Accept-Language': 'en-US,en;q=0.9',
        'Cache-Control': 'no-cache',
        'Content-Type': 'application/json',
        'Origin': origin,
        'Pragma': 'no-cache',
        'Referer': `${origin}/mvc/crewscheduling/calendar`,
        'Sec-Fetch-Dest': 'empty',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Site': 'same-origin',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
        'X-Avinode-SentTimestamp': new Date().toISOString()
    };
    if (csrf)     headers['X-AviCSRF'] = csrf;
    if (apiToken) headers['X-Avinode-ApiToken'] = apiToken;
    const response = await fetch(url, { headers });
    if (!response.ok) {
        const err = new Error(`Schedaero returned ${response.status} — session may be expired`);
        err.status = response.status;
        err.sessionExpired = response.status === 401 || response.status === 403;
        throw err;
    }
    const json = await response.json();
    return parseSchedaeroData(json.data || json, month, year);
}

// The months a Schedaero sync covers: always last month (trips change after they're flown, and a month that has
// passed was never read again: Kyle's March 2026 sat incomplete for 9 months), plus SCHEDAERO_MONTHS_BACK more,
// through SCHEDAERO_MONTHS_AHEAD (default 3) starting with this month.
function schedaeroSyncMonths(creds, now = new Date()) {
    const back  = Math.max(1, parseInt(creds.monthsBack) || 0);
    const ahead = parseInt(creds.monthsAhead) || 3;
    const months = [];
    for (let i = -back; i < ahead; i++) {
        const d = new Date(now.getFullYear(), now.getMonth() + i, 1);
        months.push({ month: d.getMonth() + 1, year: d.getFullYear() });
    }
    return months;
}

function importSchedaeroEvents(db, pilotId, events, month, year) {
    // A past month coming back empty is a hiccup, not a month with nothing in it: keep what's saved.
    const now = new Date();
    if (!events.length && (year < now.getFullYear() || (year === now.getFullYear() && month < now.getMonth() + 1))) return Promise.resolve(0);
    return new Promise((resolve, reject) => {
        const startDate = `${year}-${String(month).padStart(2,'0')}-01T00:00:00`;
        const lastDay   = new Date(year, month, 0).getDate();
        const endDate   = `${year}-${String(month).padStart(2,'0')}-${String(lastDay).padStart(2,'0')}T23:59:59`;
        db.run(
            'DELETE FROM segments WHERE pilot_id=? AND (is_manual IS NULL OR is_manual=0) AND departure_time>=? AND departure_time<=?',
            [pilotId, startDate, endDate],
            (err) => {
                if (err) return reject(err);
                if (events.length === 0) return resolve(0);
                const stmt = db.prepare(`INSERT INTO segments (pilot_id,type,departure_time,arrival_time,departure_airport,arrival_airport,tail,trip,flight_number,is_dh,block_minutes) VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
                let done = 0; const errs = [];
                events.forEach(ev => {
                    // flight_number used to be hardcoded null here regardless of what
                    // parseSchedaeroData() actually computed (see sjjFlightNumber()) -- same bug
                    // class already documented and fixed for syncPilotICS()'s block_minutes: a
                    // parser returning the right value isn't the same as it reaching the DB.
                    stmt.run([pilotId, ev.type, ev.departureTime||null, ev.arrivalTime||null, ev.departureAirport||null, ev.arrivalAirport||null, ev.tail||null, ev.trip||null, ev.flightNumber||null, 0, null], e => {
                        if (e) errs.push(e.message);
                        if (++done === events.length) { stmt.finalize(); errs.length ? reject(new Error(errs.join('; '))) : resolve(events.length); }
                    });
                });
            }
        );
    });
}




// Live flight tracking (live/tracking.js): position cache, trails, parked/airborne state, positions, routes.
const {
    _liveCache, LIVE_TTL, ADSB_CACHE_TTL, _posTrail, _trailSeedPromise, _flightState,
    _callsignToHex, _parkedCallsigns, _parkedAt, _parkedOrigin, markParked, legOverFrom,
    unpark, unparkIfNewLeg, parkedForLeg, airborneForLeg, airborneBeforeArr, isParked, isParkedForOrigin,
    _swimTrailBackfilled, _earlyLandings, _everAirborneCallsigns, _everAirborneAt, markAirborne, _everAirborneOrigin,
    processPositionUpdate, fetchAdsbPosition, adsbStatus, resolveRouteWaypoints, matchesExpectedOrigin, fetchLivePosition, _stuckDueSnapshot,
    deriveServerCallsign, ADSB_LOOKAHEAD_MS, SWIM_LOOKAHEAD_MS, POLLER_LOOKBACK_MS, _routeDurations, _routeDurationRecorded,
    _recordRouteDuration, _crossOperatorRouteDurationMin,
} = require('./live/tracking').init({ TEST, aptKey, getDB, pruneFlightLog, sameAirport, _aptCoords, norm3Airport, tfms, tfdm, navdata, vnas, swim, NJ_CALLSIGN_RE, _njLegGate, _njFlyingLeg, _njLegFor, _njRouteOnly, _tfmsLegFlown, stdds, sjjFlightNumber, ejaFlightNumber });
netjets.setRouteResolver(resolveRouteWaypoints);
// NetJets leg creation (netjets-legs.js). It reads server state, handed over here.
const {
    NETJETS_CRUISE_KTS, NETJETS_ROUTE_PAD_MIN, _estimatedRouteDurationMin, _getOnDutyNetjetsPilots, NETJETS_REPLAN_MS, _netjetsRowTimes,
    _localAptMs, _pilotReachedAircraftMs, NETJETS_SWAP_GRACE_MS, _njHandover, NETJETS_MOVED_RE, _njLastMoved,
    _njPositionsSince, _saveNetjetsTailPositions, _njChainStart, _njHiddenReason, _isLastLegRefile, _findExistingNetjetsLeg,
    _netjetsLegPassRunning, _njFilterLogged, _pollNetjetsLegCreation, _netjetsLegCreationPass, checkNetjetsTourReminders,
} = require('./lib/netjets-legs').init({ getDB, TEST, _routeDurations, _routeDurationRecorded, _liveCache, _crossOperatorRouteDurationMin, _closeOutTourLegs, _recordRouteDuration, isParkedForOrigin, _notifyPilot, _lookupTzForAirport });
if (!TEST) setTimeout(checkNetjetsTourReminders, 10000);
if (!TEST) setInterval(checkNetjetsTourReminders, 6 * 60 * 60 * 1000);

// The active-flight poller (live/poller.js).
const { runActiveFlightPoller, pollerStatus: _pollerStatus } = require('./live/poller').init({ getDB, SWIM_LOOKAHEAD_MS, fetchAdsbPosition, swim, stdds, tfms, tfdm, _aptTimezone, localTZToUTC, POLLER_LOOKBACK_MS, ADSB_LOOKAHEAD_MS, deriveServerCallsign, isParked, unparkIfNewLeg, matchesExpectedOrigin, unpark, markAirborne, _getOnDutyNetjetsPilots, _pollNetjetsLegCreation, fetchLivePosition, processPositionUpdate, _liveCache, _posTrail });

if (!TEST) setInterval(runActiveFlightPoller, 15000);
// Run once at startup so the first client poll already has trail data
if (!TEST) setTimeout(runActiveFlightPoller, 3000);



// ── Page routes ────────────────────────────────────────────────────────
const ROSTER_LOGIN_PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>CrewSync · Roster</title><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="/icon.svg" type="image/svg+xml"><style>*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#09090b;color:#e4e4e7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif}.card{background:#18181b;border:1px solid #27272a;border-radius:16px;padding:32px 28px;width:100%;max-width:340px}h2{margin:0 0 24px;font-size:18px;font-weight:700;text-align:center}input{width:100%;padding:10px 14px;background:#09090b;border:1px solid #3f3f46;border-radius:8px;color:#e4e4e7;font-size:15px;outline:none;margin-bottom:12px}input:focus{border-color:#6366f1}button{width:100%;padding:11px;background:#6366f1;border:none;border-radius:8px;color:#fff;font-size:15px;font-weight:600;cursor:pointer}button:hover{background:#4f46e5}.err{color:#f87171;font-size:13px;text-align:center;margin-bottom:10px;display:none}</style></head><body><div class="card"><h2>CrewSync</h2><form method="POST" action="/crew-roster/login"><p class="err" id="e">Incorrect password</p><input type="password" name="password" placeholder="Password" autofocus><button type="submit">Sign In</button></form></div><script>if(location.search.includes('err'))document.getElementById('e').style.display='block'</script></body></html>`;

// The crew-roster password lives only in .env (ROSTER_PASSWORD). Unset means the roster pages and the
// DB download stay locked. The sign-in cookie holds a hash of it, not the password itself, and
// changing the password signs everyone out.
const ROSTER_PW = process.env.ROSTER_PASSWORD || '';
const ROSTER_COOKIE = ROSTER_PW ? require('crypto').createHash('sha256').update('crewsync-roster:' + ROSTER_PW).digest('hex') : '';
const rosterPwOk = given => {
    if (!ROSTER_PW || typeof given !== 'string') return false;
    const a = Buffer.from(given), b = Buffer.from(ROSTER_PW);
    return a.length === b.length && require('crypto').timingSafeEqual(a, b);
};
const rosterCookieOk = req => !!ROSTER_COOKIE && (req.headers.cookie || '').split(/;\s*/).includes('roster_auth=' + ROSTER_COOKIE);

// Display-only timezone for the NetJets Lookup page: airports.dat lacks many small fields NetJets
// uses (E38, 27K), so fall back to the nearest airport that has one, using coordinates from the
// larger OurAirports file. Cached per code.
const _lookupTzCache = {};
function _lookupTzForAirport(code) {
    if (!code) return null;
    code = String(code).toUpperCase();
    if (code in _lookupTzCache) return _lookupTzCache[code];
    // Coordinates first, US K-code preferred for a 3-letter code: NetJets codes are 3-letter only
    // because norm3Airport() stripped the K, and the bare 3-letter IATA table collides (BKV
    // Brooksville FL resolved to an Asian airport's GMT+8, putting legs under the wrong day).
    const c = (code.length === 3 && (_aptCoords['K' + code] || _airportCities['K' + code]))
        || _aptCoords[code] || _airportCities[code];
    const lat = Array.isArray(c) ? c[0] : c?.lat, lon = Array.isArray(c) ? c[1] : c?.lon;
    let best = null;
    if (isFinite(lat) && isFinite(lon)) best = _nearestTz(lat, lon);
    return (_lookupTzCache[code] = best || _aptTimezone[code] || null);
}
// Nearest airport with a known time zone. Every zone-tagged airport is bucketed by whole degree once (the
// tables load at startup), and a lookup searches outward ring by ring, one ring past the first hit so a
// closer point just over a cell edge still wins. It used to scan every airport on each miss, building a
// 70k-entry list each time: Wrapped's ~260 airports took 27 s on the droplet the first time.
let _tzGrid = null;
function _nearestTz(lat, lon) {
    if (!_tzGrid) {
        _tzGrid = new Map();
        for (const [k, tz] of Object.entries(_aptTimezone)) {
            const p = _aptCoords[k];
            if (!p) continue;
            const key = `${Math.floor(p[0])},${Math.floor(p[1])}`;
            if (!_tzGrid.has(key)) _tzGrid.set(key, []);
            _tzGrid.get(key).push([p[0], p[1], tz]);
        }
    }
    const cosLat = Math.cos(lat * Math.PI / 180), la = Math.floor(lat), lo = Math.floor(lon);
    let best = null, bestD = Infinity, foundAt = null;
    for (let r = 0; r <= 30; r++) {
        for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++) {
            if (Math.max(Math.abs(i), Math.abs(j)) !== r) continue; // this ring only
            const cell = _tzGrid.get(`${la + i},${(((lo + j) + 180) % 360 + 360) % 360 - 180}`);
            if (!cell) continue;
            for (const [plat, plon, tz] of cell) {
                const d = (plat - lat) ** 2 + ((plon - lon) * cosLat) ** 2;
                if (d < bestD) { bestD = d; best = tz; }
            }
        }
        if (best && foundAt === null) foundAt = r;
        if (foundAt !== null && r >= foundAt + 1) break;
    }
    return best;
}

function rosterAuth(req, res, next) {
    if (rosterCookieOk(req)) return next();
    res.send(ROSTER_LOGIN_PAGE);
}








// ── Web Push (VAPID) ────────────────────────────────────────────────────────
let webpush = null;
try {
    webpush = require('web-push');
    if (process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY) {
        webpush.setVapidDetails(
            process.env.VAPID_SUBJECT || 'mailto:admin@crewsync.app',
            process.env.VAPID_PUBLIC_KEY,
            process.env.VAPID_PRIVATE_KEY
        );
    } else {
        console.warn('[Push] VAPID keys not set in .env — push notifications disabled');
        webpush = null;
    }
} catch (e) {
    console.warn('[Push] web-push not available:', e.message);
}

function pushToAll(pilotKey, payload) {
    if (!webpush) return;
    const db = getDB();
    db.all('SELECT endpoint, subscription_json FROM push_subscriptions WHERE pilot_key=?', [pilotKey], (err, subs) => {
        if (err || !subs?.length) return;
        const str = JSON.stringify(payload);
        subs.forEach(row => {
            try {
                webpush.sendNotification(JSON.parse(row.subscription_json), str).catch(e => {
                    if (e.statusCode === 410 || e.statusCode === 404) {
                        db.run('DELETE FROM push_subscriptions WHERE endpoint=?', [row.endpoint]);
                    }
                });
            } catch (_) {}
        });
    });
}








// The built frontend (app.html, app.js, app.css; scripts/build-frontend.js) is compressed once per
// version, not on every request. Files only change on a deploy; each is re-read when its size or mtime
// changes, so a `git pull` needs no restart.
//   app.html: `no-cache` = the browser keeps it but asks every time; unchanged costs a 304 (the old
//     `no-store` re-sent the whole file on every open), and a deploy shows up on the next open.
//   app.js / app.css: the page links them as ?v=<content hash>. When v matches the file the browser
//     may keep it for a year without asking (a new deploy changes the hash, so the URL); any other v
//     (a page loaded just before a deploy) gets the current file with no-cache, never cached under it.
const APP_HTML_PATH = path.join(__dirname, 'public', 'app.html');
const _builtFiles = new Map(); // path -> { mtimeMs, size, version, etag, raw, gzip, br }
function _loadBuilt(file) {
    const st = fs.statSync(file);
    const cur = _builtFiles.get(file);
    if (cur && cur.mtimeMs === st.mtimeMs && cur.size === st.size) return cur;
    const raw = fs.readFileSync(file);
    // Same hash as the build's ?v= (sha256 of the whole file, first 12 hex), CRLF-insensitive like the build.
    const version = crypto.createHash('sha256').update(raw.toString('utf8').replace(/\r\n/g, '\n')).digest('hex').slice(0, 12);
    const entry = { mtimeMs: st.mtimeMs, size: st.size, version, etag: '"' + version + '"', raw, gzip: zlib.gzipSync(raw, { level: 9 }), br: null };
    // Brotli at full strength takes about a second, so it runs off the main thread; gzip serves until then.
    zlib.brotliCompress(raw, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: raw.length } },
        (err, buf) => { if (!err) entry.br = buf; });
    _builtFiles.set(file, entry);
    return entry;
}
function _sendBuilt(req, res, file, contentType, cacheControlFor) {
    let a;
    try { a = _loadBuilt(file); } catch (e) { console.error(path.basename(file) + ' unreadable:', e.message); return res.status(500).send('App unavailable'); }
    res.setHeader('Content-Type', contentType);
    res.setHeader('Cache-Control', cacheControlFor(a));
    res.removeHeader('Pragma');
    res.removeHeader('Expires');
    res.setHeader('ETag', a.etag);
    res.setHeader('Vary', 'Accept-Encoding');
    const inm = (req.headers['if-none-match'] || '').split(',').map(s => s.trim().replace(/^W\//, ''));
    if (inm.includes(a.etag)) return res.status(304).end();
    const ae = req.headers['accept-encoding'] || '';
    let body = a.raw;
    // Setting Content-Encoding here makes the compression middleware leave the response alone.
    if (a.br && /\bbr\b/.test(ae)) { res.setHeader('Content-Encoding', 'br'); body = a.br; }
    else if (/\bgzip\b/.test(ae)) { res.setHeader('Content-Encoding', 'gzip'); body = a.gzip; }
    res.setHeader('Content-Length', body.length);
    res.end(body);
}
function sendAppHtml(req, res) {
    _sendBuilt(req, res, APP_HTML_PATH, 'text/html; charset=utf-8', () => 'no-cache');
}
// airports.json (the app's airport coordinates, ~1.9 MB) is linked from app.js the same way.
const _VERSIONED_ASSETS = {
    '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
    '/app.css': ['app.css', 'text/css; charset=utf-8'],
    '/airports.json': ['airports.json', 'application/json; charset=utf-8'],
};
function sendVersionedAsset(req, res) {
    const [name, type] = _VERSIONED_ASSETS[req.path];
    _sendBuilt(req, res, path.join(__dirname, 'public', name), type,
        a => req.query.v === a.version ? 'public, max-age=31536000, immutable' : 'no-cache');
}









// Keep the process alive — log unhandled errors instead of crashing silently
process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
    console.error('[uncaughtException]', err);
});






// Resolve a token to any authenticated pilot row (viewers included), or return 401
function _resolveIntelAuthor(token, db, cb) {
    if (!token) return cb(401, 'Authentication required');
    db.get(`SELECT pilot_key, role FROM pilots WHERE token=?`, [token], (err, row) => {
        if (err) return cb(500, err.message);
        if (!row) return cb(401, 'Invalid token');
        if (row.role === 'viewer') return cb(403, 'View-only accounts can\'t add or vote on Crew Intel');
        cb(null, null, row.pilot_key);
    });
}

// ── Year in Review (Wrapped) ─────────────────────────────────────────────────
// Stats come from wrapped-stats.js, computed for every pilot on the server so a pilot's numbers and their
// percentiles always agree. A pilot gets only their own stats and where they rank, never anyone else's
// values. Until WRAPPED_OPENS only admin and the WRAPPED_PREVIEW pilots can open it.
const { computeWrappedStats, percentiles: wrappedPercentiles, crossings: wrappedCrossings } = require('./lib/wrapped-stats.js');
const WRAPPED_OPENS = '2026-12-15';
const WRAPPED_PREVIEW = new Set(['kyle']);
const _wrappedCache = new Map(); // year -> { at, all }

const _wrappedHelpers = {
    localMs: (iso, apt) => _localAptMs(iso, apt),
    localParts(ms, apt) {
        const p = {};
        _tzFormatter(_lookupTzForAirport(apt) || 'UTC').formatToParts(new Date(ms)).forEach(x => { if (x.type !== 'literal') p[x.type] = x.value; });
        const date = `${p.year}-${p.month}-${p.day}`;
        return { date, hour: parseInt(p.hour, 10) % 24, minute: parseInt(p.minute, 10), dow: new Date(date + 'T12:00:00Z').getUTCDay() };
    },
    coords(code) {
        const c = String(code || '').toUpperCase();
        if (!c) return null;
        return (c.length === 3 && _aptCoords['K' + c]) || _aptCoords[c] || _aptCoords['K' + c] || null;
    },
    region(code) {
        const c = String(code || '').toUpperCase();
        return (c.length === 3 && _aptRegion['K' + c]) || _aptRegion[c] || _aptRegion['K' + c] || null;
    },
};
function _wrappedAll(db, year, cb) {
    const hit = _wrappedCache.get(year);
    if (hit && Date.now() - hit.at < 30 * 60000) return cb(null, hit.all);
    db.all(`SELECT id, pilot_key, name, home_airport, base, airline_code, (SELECT group_concat(base) FROM pilot_base_history h WHERE h.pilot_id=pilots.id) AS past
            FROM pilots WHERE pilot_key != 'admin' AND (role IS NULL OR role != 'viewer')`, (err, pilots) => {
        if (err) return cb(err);
        db.all(`SELECT pilot_id, type, departure_time, arrival_time, departure_airport, arrival_airport, tail, trip, flight_number, is_dh, block_minutes, auto_leg_cancelled, created_at
                FROM segments WHERE type='flight' AND departure_time >= ?`, [`${year - 1}-12-25`], (err2, segs) => {
            if (err2) return cb(err2);
            db.all(`SELECT pilot_id, departure_airport, arrival_airport, departure_time FROM segments WHERE type='flight' AND departure_time < ?`, [`${year}-01-01`], (err3, older) => {
                const by = {}, hist = {};
                for (const x of segs) (by[x.pilot_id] = by[x.pilot_id] || []).push(x);
                for (const x of older || []) (hist[x.pilot_id] = hist[x.pilot_id] || []).push({ ...x, type: 'flight' });
                // One pilot per turn of the event loop, so live tracking and other requests keep running.
                const all = [], t0 = Date.now();
                let i = 0;
                const next = () => {
                    if (i >= pilots.length) {
                        _wrappedCache.set(year, { at: Date.now(), all });
                        console.log(`[wrapped] ${year}: ${all.length} pilots in ${Date.now() - t0} ms`);
                        return cb(null, all);
                    }
                    const p = pilots[i++];
                    try {
                        all.push(computeWrappedStats({ pilot: { ...p, pastBases: String(p.past || '').split(',').filter(Boolean) },
                            segments: [...(hist[p.id] || []), ...(by[p.id] || [])], year, helpers: _wrappedHelpers }));
                    } catch (e) { console.error(`[wrapped] ${p.pilot_key}:`, e.message); }
                    setImmediate(next);
                };
                next();
            });
        });
    });
}

// ── Share links ───────────────────────────────────────────────────────────────
// A pilot's view-only link for family and friends who aren't crew: a viewer account (role 'viewer',
// shared_by = the pilot) that starts out friends with that pilot, so the normal friend check limits
// it to their schedule until other pilots accept it too. Named "Linda (Mack's Mom)": first name and relationship. Revoking deletes the account,
// which kills the link at once. Real pilots only, up to SHARE_LINK_LIMIT each.
const SHARE_LINK_LIMIT = 10;
function _shareLinkOwner(req, res, cb) {
    const token = req.query.token || req.body?.token;
    _resolvePilotToken(token, getDB(), (status, msg, key, role) => {
        if (status) return res.status(status).json({ error: msg });
        if (key === 'admin' || role === 'viewer') return res.status(403).json({ error: 'Only pilots can share their schedule' });
        cb(key);
    });
}
const _shareLinkJson = r => ({ pilotKey: r.pilot_key, name: r.name, link: `/app?u=${r.token}`, lastActive: r.last_active || null });







// Internal helper — log an event server-side (fire and forget)
function logEvent(pilotKey, event) {
    if (!pilotKey || pilotKey === 'admin') return;
    const db = getDB();
    db.run('INSERT INTO usage_events (pilot_key, event) VALUES (?, ?)', [pilotKey, event], () => {});
}



// Endpoints (routes/). Registered here, after everything they use exists; same-prefix routes keep their order.
require('./routes/pilots')(app, { SCHEDAERO_SAVED, getDB, _resolvePilotToken, _canViewPilot, getParserForPilot, requireCanViewPilot, _airportCities, upload, _handlePilotUpload, norm3Airport, cleanText, cleanAirport, _computeSeamWindow, ejaFlightNumber, _closeOutTourLegs, generateToken, requireAdmin, syncPilotICS, requireKyle, isSchedaeroUrl, fetchSchedaeroMonth, importSchedaeroEvents, getSchedaeroCreds, schedaeroSyncMonths });
require('./routes/social')(app, { maskedSchedaeroCreds, getDB, _resolvePilotToken, _getFriendsData, VIEWER_PENDING_LIMIT, _unhideFromEachOther, _notifyPilot, pushToAll, requireKyle, getSchedaeroCreds, isSchedaeroUrl, saveSchedaeroCreds, requireSettingsAccess, _resolveIntelAuthor, WRAPPED_OPENS, WRAPPED_PREVIEW, _wrappedAll, wrappedCrossings, _wrappedHelpers, _airportCities, wrappedPercentiles, _shareLinkOwner, _shareLinkJson, cleanText, SHARE_LINK_LIMIT, generateToken, logEvent });
require('./routes/reports')(app, { getDB, _resolvePilotToken, requireAdmin, logEvent });
require('./routes/admin')(app, { getDB, _resolvePilotToken, _getFriendsData, _unhideFromEachOther, _notifyPilot, express, _stuckDueSnapshot, tfms, netjets, _getOnDutyNetjetsPilots, tfdm, _liveCache, rosterPwOk, ROSTER_COOKIE, rosterAuth, cleanText, generateToken, rosterCookieOk, path, ejaFlightNumber, norm3Airport, _tfmsLegCancelled, _tfmsLegArrived, _tfmsLegFlown, _lookupTzForAirport, resolveNetjetsLegsForDisplay, _tfmsOnlyFlownLegs, _collapseSameDepartureLegs, localTZToUTC, _njLegFor, _njLegDone, _njFlyingLeg, _njHiddenReason, PORT, escHtml, upload, requireAdmin, _netjetsTourStartServer, getSchedaeroStatus: () => _schedaeroStatus, swim, stdds, fs, _errorTimes, _recentErrors, adsbStatus, pollerStatus: () => _pollerStatus() });
require('./routes/live')(app, { express, _resolvePilotToken, getDB, _earlyLandings, sameAirport, isParked, parkedForLeg, _liveCache, tfms, tfdm, _everAirborneOrigin, _parkedOrigin, _njLegFor, NJ_CALLSIGN_RE, legOverFrom, _tfmsLegFlown, _everAirborneCallsigns, airborneForLeg, _njLegDone, _njFlyingLeg, _njLegGate, swim, unparkIfNewLeg, stdds, matchesExpectedOrigin, unpark, markAirborne, norm3Airport, ADSB_CACHE_TTL, LIVE_TTL, fetchLivePosition, _callsignToHex, _posTrail, _flightState, processPositionUpdate, _trailSeedPromise, _swimTrailBackfilled, fetchAdsbPosition, _airportCities, _aptCoords });
require('./routes/pages')(app, { path, sendAppHtml, DEMO_PILOTS, buildDemoSegments, demoPilotExtras, getDB, cleanText, generateToken, cleanAirport });

// Error pages (lib/error-pages.js). A login link that no longer resolves lands here from the app (core/identity.js).
// Anything no route answered: JSON for /api/, the branded 404 page for everything else.
const { notFoundPage, serverErrorPage, linkInvalidPage } = require('./lib/error-pages');
app.get('/link-invalid', (req, res) => res.status(401).type('html').send(linkInvalidPage()));
app.use((req, res) => {
    if (req.path.startsWith('/api/')) return res.status(404).json({ error: 'Not found' });
    res.status(404).type('html').send(notFoundPage());
});

// Start server
// Malformed JSON: log who sent it, since the default handler prints only a stack with no request
// details, and it sends that stack back to the caller. Token values are masked in the logged body.
app.use((err, req, res, next) => {
    if (err.type !== 'entity.parse.failed') return next(err);
    const body = String(err.body || '').slice(0, 200).replace(/(token"?\s*[:=]\s*"?)[^"&\s,}]+/gi, '$1***');
    console.error(`[bad-json] ${new Date().toISOString()} ${req.ip} ${req.method} ${req.path} ua=${String(req.get('user-agent') || '').slice(0, 80)} body=${JSON.stringify(body)}`);
    res.status(400).json({ error: 'Invalid JSON' });
});
// Everything else that threw: logged here, never sent back. Express's own handler printed the stack trace
// (file paths included) to whoever caused it, since the server doesn't run with NODE_ENV=production.
// A 4xx from a body parser or upload (too large, bad multipart) keeps its code and short message.
app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error(`[error] ${req.method} ${req.path}: ${err.stack || err.message || err}`);
    const api = req.path.startsWith('/api/');
    if (status < 500) return api ? res.status(status).json({ error: err.expose ? err.message : 'Bad request' }) : res.status(status).type('html').send(notFoundPage());
    return api ? res.status(500).json({ error: 'Server error' }) : res.status(500).type('html').send(serverErrorPage());
});

if (!TEST) app.listen(PORT, () => {
    console.log(`Server running on http://localhost:${PORT}`);
    _bootMark('listening');
    // Only the droplet connects. These logins are shared, so a local server on the same .env would
    // take the sessions from prod. Off unless the droplet's .env says otherwise.
    if (process.env.LIVE_FEEDS === '1') {
        swim.connect();
        stdds.connect();
        tfms.connect();
        tfdm.connect();
    } else {
        console.log('[feeds] LIVE_FEEDS not set: SWIM, STDDS, TFMS and TFDM stay off');
    }
    vnas.connect(); // unrelated to the SFDPS/STDDS/TFMS/TFDM Solace sessions above -- a plain
    // HTTPS poll against VATSIM's own public vNAS API, used only to resolve a real frequency
    // for the sector SFDPS hands us (see vnas.js, fetchLivePosition())
    // Print all pilot links on startup so tokens are always recoverable from logs
    const db = getDB();
    db.all(`SELECT pilot_key, name, token FROM pilots ORDER BY pilot_key='admin' DESC, name`, (err, rows) => {
        if (err || !rows) return;
        console.log('  ── Login links ──────────────────────────────');
        rows.forEach(r => {
            if (!r.token) return;
            const label = r.pilot_key === 'admin' ? 'Admin' : r.name;
            console.log(`  ${label.padEnd(20)} http://localhost:${PORT}/app?u=${r.token}`);
        });
        const adminRow = rows.find(r => r.pilot_key === 'admin');
        if (adminRow && adminRow.token)
            console.log(`  Users page: http://localhost:${PORT}/admin/users?token=${adminRow.token}`);
        console.log('  ─────────────────────────────────────────────');
    });
});

// ── Auto-sync scheduler — runs 3x/day at 6 AM, 2 PM, and 10 PM UTC ────────────

async function autoSyncAllICS() {
    const db = getDB();
    const rows = await new Promise((resolve, reject) => {
        db.all(`SELECT key, value FROM settings WHERE key LIKE '%_ics_url'`, (err, rows) => {
            if (err) return reject(err); resolve(rows || []);
        });
    });
    for (const row of rows) {
        const pilotKey = row.key.replace(/_ics_url$/, '');
        if (pilotKey === 'admin') continue;
        try {
            const data = JSON.parse(row.value);
            const result = await syncPilotICS(pilotKey, data.url);
            console.log(`[auto-sync] ${pilotKey} (ICS): ${result.segmentsAdded} segments`);
        } catch (err) {
            console.error(`[auto-sync] ${pilotKey} (ICS) failed:`, err.message);
        }
    }
}

async function autoSyncKyleSchedaero() {
    const db = getDB();
    const creds = getSchedaeroCreds();
    if (!creds.cookie || !creds.url || !creds.apiToken) return;
    const pilot = await new Promise((resolve, reject) => {
        db.get('SELECT id FROM pilots WHERE pilot_key=?', ['kyle'], (err, row) => {
            if (err) return reject(err); resolve(row);
        });
    });
    if (!pilot) return;
    let totalAdded = 0;
    for (const { month, year } of schedaeroSyncMonths(creds)) {
        try {
            const events = await fetchSchedaeroMonth(creds.cookie, creds.url, creds.apiToken, month, year);
            totalAdded += await importSchedaeroEvents(db, pilot.id, events, month, year);
        } catch (e) {
            console.error(`[auto-sync] kyle (Schedaero) failed:`, e.message);
            _schedaeroStatus = { ok: false, at: Date.now(), msg: e.message };
            return;
        }
    }
    console.log(`[auto-sync] kyle (Schedaero): ${totalAdded} segments`);
    _schedaeroStatus = { ok: true, at: Date.now(), msg: `synced, ${totalAdded} segments` };
}

async function autoSyncAll() {
    console.log('[auto-sync] Starting scheduled sync…');
    await autoSyncAllICS();
    await autoSyncKyleSchedaero();
    console.log('[auto-sync] Done.');
}

// Schedule at 06:00, 14:00, 22:00 UTC daily
function scheduleNextSync() {
    const now = new Date();
    const fireHours = [6, 14, 22];
    const candidates = fireHours.map(h => {
        const t = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), h, 0, 0));
        if (t <= now) t.setUTCDate(t.getUTCDate() + 1);
        return t;
    });
    const next = candidates.reduce((a, b) => a < b ? a : b);
    const delay = next - now;
    console.log(`[auto-sync] Next sync scheduled at ${next.toISOString()} (in ${Math.round(delay / 60000)} min)`);
    setTimeout(() => { autoSyncAll(); scheduleNextSync(); }, delay);
}

if (!TEST) scheduleNextSync();

// Keepalive — ping Schedaero every 20 min with stored creds so the session never expires
if (!TEST) setInterval(async () => {
    const creds = getSchedaeroCreds();
    if (!creds.cookie || !creds.url || !creds.apiToken) return;
    const now = new Date();
    try {
        await fetchSchedaeroMonth(creds.cookie, creds.url, creds.apiToken, now.getMonth() + 1, now.getFullYear());
        console.log('[SchedAero keepalive] session still active');
        _schedaeroStatus = { ok: true, at: Date.now(), msg: 'session active' };
    } catch (e) {
        console.log(`[SchedAero keepalive] ${e.message}`);
        _schedaeroStatus = { ok: false, at: Date.now(), msg: e.message };
    }
}, 20 * 60 * 1000);

// Memory log. The droplet has 1 GB and the kernel kills this process with no trace of what filled it
// (2026-11-03: four kills in six minutes, cause never proven). Every 5 minutes normally, every 15
// seconds above 500 MB. heap vs ext/buf separates JS objects from Solace's buffers, feeds shows a
// backlog, and lag shows the event loop being blocked.
if (!TEST) {
    const { getFeedDepths } = require('./lib/feed-queue');
    const TICK_MS = 15000, HIGH_RSS_MB = 500;
    const mb = n => Math.round(n / 1048576);
    let ticks = 0, expected = Date.now() + TICK_MS;
    setInterval(() => {
        const lag = Date.now() - expected;
        expected = Date.now() + TICK_MS;
        const m = process.memoryUsage();
        if (mb(m.rss) < HIGH_RSS_MB && ++ticks % 20 !== 0) return;
        const feeds = Object.entries(getFeedDepths()).map(([k, v]) => `${k}:${v}`).join(' ');
        const trailPts = Object.values(_posTrail).reduce((n, t) => n + t.length, 0);
        console.log(`[mem] rss=${mb(m.rss)} heap=${mb(m.heapUsed)}/${mb(m.heapTotal)} ext=${mb(m.external)} buf=${mb(m.arrayBuffers)} lag=${lag}ms feeds=${feeds} live=${Object.keys(_liveCache).length} trailPts=${trailPts}`);
    }, TICK_MS);
}

// What tests/ use. Only in test mode, so nothing changes for the running server.
if (TEST) module.exports = {
    app, getDB,
    norm3Airport, sameAirport, aptKey,
    parseICS, parseRosterBusterICS, parseDeltaMiCrewICS, parseAmericanICS, parseSouthwestICS, parseECrewICS, parseUnitedCCSICS,
    parseCSV, parseVCS_skywest, parseCcScheduleText, parseSchedaeroData, autoDetectParser,
    normalizeTime, parseBlockToMinutes, formatICSDatetime, localTZToUTC, _reservesToBaseTime, ECREW_IATA_ALIASES, _matchSyncedSegments, schedaeroSyncMonths,
    unparkIfNewLeg, parkedForLeg, airborneForLeg, airborneBeforeArr, isParked, markParked, unpark,
    _njDepartedMs, _tfmsLegFlown, _tfmsLegFlownNear, _tfmsLegCancelled, _tfmsPlanFor,
    _netjetsTailElsewhere, _netjetsUpcomingChain, _tfmsOnlyFlownLegs, _findExistingNetjetsLeg, _njChainStart,
    _njLegDone, _netjetsRowTimes, _njHiddenReason, _isLastLegRefile, _tfmsLegArrived, _tourStartDateForServer, _resolveRotationAtServer,
    state: { _parkedAt, _parkedOrigin, _parkedCallsigns, _everAirborneAt, _everAirborneOrigin, _everAirborneCallsigns },
};
