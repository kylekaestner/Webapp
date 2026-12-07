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
const { getDB, generateToken, pruneFlightLog } = require('./db');
const { DEMO_PILOTS, buildDemoSegments } = require('./demo-data');
const swim = require('./swim');
const stdds = require('./stdds');
const tfms = require('./tfms');
const tfdm = require('./tfdm');
// Test mode (CREWSYNC_TEST=1, set only by tests/): loading this file starts nothing. No port, no timers,
// no cache files, and db.js uses the CREWSYNC_DB scratch database. Tests read functions from module.exports.
const TEST = process.env.CREWSYNC_TEST === '1';
// Admin dashboard: the Schedaero session's last check, and console.error calls in the last 24h.
let _schedaeroStatus = null;
const _errorTimes = [];
{
    const _origError = console.error.bind(console);
    console.error = (...args) => {
        const t = Date.now();
        _errorTimes.push(t);
        while (_errorTimes.length && _errorTimes[0] < t - 86400000) _errorTimes.shift();
        _origError(...args);
    };
}
const navdata = require('./navdata');
const vnas = require('./vnas');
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
    parseICS, parseRosterBusterICS, parseDeltaMiCrewICS, parseAmericanICS, parseSouthwestICS, parseECrewICS, ECREW_IATA_ALIASES,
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
const netjets = require('./netjets');
const {
    ejaFlightNumber, _seamKey, _lastFridayOfMonth, _computeSeamWindow, _seamDayValue, routeDest,
    _resolveRotationAtServer, _netjetsTourStartServer, _netjetsTourStartFromScheduleServer, _tourStartDateForServer, _findNearestAirportCode, _tfmsLegArrived,
    _tfmsLegFlown, _tfmsLegCancelled, _tfmsLegFlownNear, _tfmsPlanFor, NJ_CALLSIGN_RE, NJ_ETA_GRACE_MS,
    NJ_SILENT_MS, NJ_LEG_MATCH_MS, _njLegDone, _njFlyingLeg, _njLegFor, _njLegGate,
    _njRouteOnly, _pilotArrival, _njDepartedMs, _tfmsOnlyFlownLegs, _netjetsUpcomingChain, _netjetsTailElsewhere,
    NETJETS_DISPLAY_SAME_DEPARTURE_TOLERANCE_MS, resolveNetjetsLegsForDisplay, NETJETS_LEG_MATCH_TOLERANCE_MS, NETJETS_SAME_DEPARTURE_TOLERANCE_MS, NETJETS_PLACEHOLDER_APT_RE, _collapseSameDepartureLegs,
} = netjets;
netjets.setRouteResolver(resolveRouteWaypoints);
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
        } else if (/^(OFD|OFFICE|FH|FHOL|FLOATING)\b/.test(text) || text.startsWith('SOFT')) {
            // Office days count as training, and a floating holiday as vacation. A soft day is a tentative day off around peak travel:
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

    return events;
}

// Airport database and code helpers (airports.js)
const {
    _aptCoords, _aptTimezone, _iataToIcaoApt, _icaoToIataApt, _aptRegion, _AIRPORT_RENAMES,
    iataToIcaoAirport, icaoToIataAirport, _kCodeCollides, norm3Airport, aptKey, sameAirport,
} = require('./airports');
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
        if (creds[k] == null || creds[k] === '') continue;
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
            if (parserType === 'other') {
                const detected = autoDetectParser(filename, fileContent);
                if (!detected.parser) {
                    db.run('UPDATE pilots SET parser_type = ? WHERE pilot_key = ?', ['pending', pilotKey]);
                    return res.status(422).json({ error: 'Unrecognized schedule format. Your account was created — contact your admin to get your format supported.', pending: true });
                }
                events = detected.events;
                parserType = detected.parser;
                db.run('UPDATE pilots SET parser_type = ? WHERE pilot_key = ?', [parserType, pilotKey]);
            } else if (filename.endsWith('.ics')) {
                if (parserType === 'ics_american') {
                    ({ events, warnings } = parseAmericanICS(fileContent));
                } else if (parserType === 'ics_southwest') {
                    ({ events, warnings } = parseSouthwestICS(fileContent));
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
    const fetchUrl = url.replace(/^webcal:\/\//i, 'https://');

    const resp = await fetch(fetchUrl, { signal: AbortSignal.timeout(15000) });
    if (!resp.ok) throw Object.assign(new Error(`ICS fetch returned ${resp.status}`), { status: resp.status });
    const icsText = await resp.text();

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
    } else {
        events = resolvedParser === 'ics_rosterbuster'
            ? parseRosterBusterICS(icsText)
            : resolvedParser === 'ics_delta_micrew'
            ? parseDeltaMiCrewICS(icsText)
            : (resolvedParser === 'ics_scx' || resolvedParser === 'ics_ecrew')
            ? parseECrewICS(icsText, resolvedCode, ECREW_IATA_ALIASES[resolvedCode] || [])
            : parseICS(icsText);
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

    const existingMap = {};
    // Fallback match for when a feed updates a flight's departure time after the fact (scheduled
    // -> actual, once a leg lands and the carrier's system finalizes real block times -- normal,
    // not an error condition). The exact-key match above would miss it entirely: the incoming
    // event's new departureTime no longer matches the stored one, so it looked like a brand new
    // segment -- and since stale-segment cleanup below deliberately only touches FUTURE segments
    // (never deletes past history), the old scheduled-time row was never removed either, leaving
    // both the stale scheduled row and the freshly-inserted actual-time row side by side. Keyed by
    // flight number + departure airport + the *date* portion of departure time only (not the exact
    // time), so a same-day actual-time update still resolves to the same real-world flight; the
    // date keeps this from colliding with a later recurrence of the same flight number.
    const existingByFlightDay = {};
    existing.forEach(s => {
        existingMap[`${s.type}|${s.departure_time || ''}|${s.departure_airport || ''}`] = s.id;
        if (s.type === 'flight' && s.flight_number && s.departure_time) {
            existingByFlightDay[`${s.flight_number}|${s.departure_airport || ''}|${s.departure_time.slice(0, 10)}`] = s.id;
        }
    });

    const incomingKeys = new Set(events.map(ev => `${ev.type}|${ev.departureTime || ''}|${ev.departureAirport || ''}`));
    const matchedIds = new Set();
    existing.forEach(s => {
        const key = `${s.type}|${s.departure_time || ''}|${s.departure_airport || ''}`;
        if (incomingKeys.has(key)) matchedIds.add(s.id);
    });
    // Also protect any existing row the fallback below will update from being swept up as stale.
    events.forEach(ev => {
        if (ev.type !== 'flight' || !ev.flightNumber || !ev.departureTime) return;
        const fallbackId = existingByFlightDay[`${ev.flightNumber}|${ev.departureAirport || ''}|${ev.departureTime.slice(0, 10)}`];
        if (fallbackId) matchedIds.add(fallbackId);
    });

    const staleIds = existing
        // A reserve window that has started but not ended can still be replaced by the feed.
        .filter(s => !matchedIds.has(s.id) && ((s.departure_time || '') >= nowIso || (s.type === 'reserve' && (s.arrival_time || '') >= nowIso)))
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
        const key = `${ev.type}|${ev.departureTime || ''}|${ev.departureAirport || ''}`;
        const existingId = existingMap[key] || (ev.type === 'flight' && ev.flightNumber && ev.departureTime
            ? existingByFlightDay[`${ev.flightNumber}|${ev.departureAirport || ''}|${ev.departureTime.slice(0, 10)}`]
            : undefined);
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

function importSchedaeroEvents(db, pilotId, events, month, year) {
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




// Live flight tracking — position + accumulated trail
const _liveCache = {};
const LIVE_TTL = 5000; // 5s cache; client polls every 8s
// ADS-B is the one real external, rate-limited round trip in this whole pipeline (fetchAdsbPosition
// races adsb.lol/airplanes.live, up to 7s each) — runActiveFlightPoller() already refreshes it for
// every active flight every 15s specifically so a client poll can reuse that instead of redoing the
// same slow call itself (see its own comment at the _liveCache write site), but the flat 5s LIVE_TTL
// above undercut that: it's shorter than the poller's own 15s cadence, so a client poll landing in
// the 10-of-every-15s gap found the cache "stale" and triggered its own redundant ADS-B race anyway,
// exposing that same multi-second latency on effectively every page load/poll instead of just once
// per poller cycle. SWIM/STDDS reads cost nothing extra either way (in-memory, no network round
// trip) so they're unaffected — this only widens the window for already-ADS-B-sourced cache entries.
const ADSB_CACHE_TTL = 16000;

const _posTrail = {};  // hex → [[lat, lon, tsMs], ...]
const _trailLastTime = {}; // hex → Date.now() of last appended trail point
const _trailSeeded = new Set(); // hexes whose adsb.lol/OpenSky history has been fetched
const _trailSeedTime = {}; // hex → timestamp of last adsb.lol fetch
const _trailSeedPromise = {}; // hex → in-flight seed Promise (so API endpoint can await first seed)
const TRAIL_RESEED_MS = 90 * 1000; // re-fetch adsb.lol trace every 90 s (CDN updates ~1–2 min)

// Trail persistence — survives server restarts so the full flight path accumulates
const TRAIL_CACHE_FILE = path.join(__dirname, '.trail_cache.json');

function loadTrailCache() {
    try {
        const data = JSON.parse(fs.readFileSync(TRAIL_CACHE_FILE, 'utf8'));
        const cutoff = Date.now() - 24 * 60 * 60 * 1000; // drop entries older than 24h
        for (const [hex, entry] of Object.entries(data)) {
            if (entry.ts > cutoff && Array.isArray(entry.coords) && entry.coords.length >= 2) {
                _posTrail[hex] = entry.coords;
                // Trail coords prove this aircraft was airborne — parked detection can fire immediately on next ground reading
                _flightState[hex] = { hasBeenAirborne: true, groundStillCount: 0 };
                // Don't mark as seeded — let the adsb.lol fetch run and prepend denser historical points
            }
        }
        const n = Object.keys(_posTrail).length;
        if (n > 0) console.log(`Trail cache loaded: ${n} aircraft`);
    } catch (_) {} // file missing or corrupt — start fresh
}

let _saveTrailTimer = null;
function scheduleTrailSave() {
    if (TEST) return;
    clearTimeout(_saveTrailTimer);
    _saveTrailTimer = setTimeout(() => {
        const data = {};
        for (const [hex, coords] of Object.entries(_posTrail)) {
            data[hex] = { ts: Date.now(), coords };
        }
        try { fs.writeFileSync(TRAIL_CACHE_FILE, JSON.stringify(data)); } catch (_) {}
    }, 5000); // batch writes — save 5s after the last update
}

loadTrailCache();

function seedTrailFromOpenSky(hex, sinceUnixSec = null) {
    const now = Date.now();
    const alreadySeeded = _trailSeeded.has(hex);
    const lastSeed = _trailSeedTime[hex] || 0;
    // If rate-limited, return the in-flight promise (if any) so callers can await current seed
    if (alreadySeeded && (now - lastSeed) < TRAIL_RESEED_MS) return _trailSeedPromise[hex] || Promise.resolve();
    const wasSeeded = alreadySeeded; // capture before mutating set
    _trailSeeded.add(hex);
    _trailSeedTime[hex] = now;
    const promise = _doSeedTrail(hex, sinceUnixSec, wasSeeded);
    _trailSeedPromise[hex] = promise;
    promise.finally(() => { if (_trailSeedPromise[hex] === promise) delete _trailSeedPromise[hex]; });
    return promise;
}

async function _doSeedTrail(hex, sinceUnixSec, alreadySeeded) {
    try {
        let coords = null; // will be [lat, lon, tsMs] triples

        // On re-seeds prefer trace_recent (smaller, updates faster on adsb.lol CDN).
        // On first seed prefer trace_full (complete leg history from departure).
        const zz = hex.slice(-2).toLowerCase();
        const h  = hex.toLowerCase();
        const traceUrls = alreadySeeded
            ? [`https://globe.adsb.lol/data/traces/${zz}/trace_recent_${h}.json`,
               `https://globe.adsb.lol/data/traces/${zz}/trace_full_${h}.json`]
            : [`https://globe.adsb.lol/data/traces/${zz}/trace_full_${h}.json`,
               `https://globe.adsb.lol/data/traces/${zz}/trace_recent_${h}.json`];

        for (const traceUrl of traceUrls) {
            if (coords) break;
            try {
                const tr = await fetch(traceUrl, { signal: AbortSignal.timeout(5000) });
                if (!tr.ok) continue;
                const tj = await tr.json();
                if (tj?.trace && tj.trace.length >= 2) {
                    const baseTs = tj.timestamp || 0; // UNIX seconds of trace epoch
                    // Only filter by time if baseTs looks like a real epoch (post-2001)
                    const cutoffSec = (sinceUnixSec && baseTs > 1000000000) ? sinceUnixSec - 15 * 60 : null;
                    const pts = tj.trace
                        .filter(p => p[1] != null && p[2] != null &&
                                     (!cutoffSec || (baseTs + p[0]) >= cutoffSec))
                        .map(p => [p[1], p[2], (baseTs + p[0]) * 1000]); // [lat, lon, tsMs]
                    if (pts.length >= 2) {
                        coords = pts;
                        const src = traceUrl.includes('recent') ? 'trace_recent' : 'trace_full';
                        console.log(`${alreadySeeded ? 'Refreshed' : 'Seeded'} trail for ${hex}: ${coords.length} pts (${src}${cutoffSec ? ', since dep' : ''})`);
                    }
                }
            } catch (_) {}
        }

        // Fall back to OpenSky on first seed only
        if (!coords && !alreadySeeded) {
            const osUser = process.env.OPENSKY_USER, osPass = process.env.OPENSKY_PASS;
            const headers = osUser ? { Authorization: 'Basic ' + Buffer.from(`${osUser}:${osPass}`).toString('base64') } : {};
            const resp = await fetch(`https://opensky-network.org/api/tracks/all?icao24=${hex}&time=0`,
                { headers, signal: AbortSignal.timeout(10000) });
            if (resp.ok) {
                const json = await resp.json();
                const path = json?.path;
                if (path && path.length >= 2) {
                    const raw = path.filter(p => p[1] != null && p[2] != null && !p[5])
                                    .map(p => [p[1], p[2], p[0] * 1000]); // p[0] is UNIX s
                    if (raw.length >= 2) { coords = raw; console.log(`Seeded trail for ${hex}: ${coords.length} OpenSky pts`); }
                }
            }
        }

        if (!coords) { if (!alreadySeeded) _trailSeeded.delete(hex); return; }

        // Merge adsb.lol points with ALL local polling points chronologically.
        // Previously we only kept local points newer than the last adsb.lol timestamp,
        // which discarded locally-polled points that filled adsb.lol coverage gaps mid-flight.
        const existing = _posTrail[hex] || [];
        const combined = [...coords, ...existing];
        combined.sort((a, b) => (a[2] || 0) - (b[2] || 0));
        // Deduplicate: drop any point within 4s of the previous one (adsb.lol preferred since coords comes first)
        const merged = [combined[0]];
        for (let i = 1; i < combined.length; i++) {
            if ((combined[i][2] || 0) - (merged[merged.length - 1][2] || 0) >= 4000) {
                merged.push(combined[i]);
            }
        }

        const currentLen = existing.length;
        if (merged.length > currentLen) {
            _posTrail[hex] = merged;
            if (_posTrail[hex].length > 4000) _posTrail[hex].splice(0, _posTrail[hex].length - 4000);
            scheduleTrailSave();
        }
    } catch (e) {
        if (!alreadySeeded) _trailSeeded.delete(hex);
        console.warn(`Trail seed error for ${hex}:`, e.message);
    }
}

// Per-hex flight phase tracking for parked detection
const _flightState = {}; // hex → { hasBeenAirborne, groundStillCount }
const _callsignToHex = {}; // callsign → last-known hex (survives cache expiry)
const _hexToCallsign = {}; // hex → last-known callsign, used to detect a new leg on the same airframe
const _parkedCallsigns = new Set(); // suppress background polling after flight completes
const _parkedAt = {}; // callsign -> ms when marked parked; entries expire so a recurring flight number isn't blocked forever
const _parkedOrigin = {}; // callsign -> origin airport of the leg that parked, so a new leg of the same flight number can recover
const PARKED_TTL_MS = 6 * 60 * 60 * 1000;
const PARKED_CACHE_PATH = path.join(__dirname, '.parked_cache.json');
try {
    const saved = JSON.parse(fs.readFileSync(PARKED_CACHE_PATH, 'utf8'));
    for (const [cs, ts] of Object.entries(saved)) {
        if (Date.now() - ts <= PARKED_TTL_MS) { _parkedCallsigns.add(cs); _parkedAt[cs] = ts; }
    }
} catch (_) {}
let _parkedSaveTimer = null;
function scheduleParkedSave() {
    if (TEST) return;
    if (_parkedSaveTimer) return;
    _parkedSaveTimer = setTimeout(() => {
        _parkedSaveTimer = null;
        try { fs.writeFileSync(PARKED_CACHE_PATH, JSON.stringify(_parkedAt)); } catch (_) {}
    }, 1000);
}
function markParked(cs, origin) {
    _parkedCallsigns.add(cs); _parkedAt[cs] = Date.now();
    if (origin) _parkedOrigin[cs] = origin;
    scheduleParkedSave();
    logFlightEvent(cs, 'parked_at');
    noteLegEvent(cs, origin || _everAirborneOrigin[cs], 'parked_at');
}
// What each leg of a flight number did, by origin. The airborne and parked state above holds one leg
// per callsign and the next leg clears it, so a finished leg lost its history once the number moved on
// (Drew's GJS4601 STL-ORD read "departure due" once it was filed ORD-COU).
const _legHistory = {}; // callsign -> origin -> { airborneAt, parkedAt }
const LEG_REPEAT_MS = 6 * 60 * 60 * 1000; // a later airborne sighting from one origin is the same flight within this
function noteLegEvent(cs, origin, field) {
    const o = aptKey(origin);
    if (!cs || !o) return;
    const now = Date.now();
    const leg = (_legHistory[cs] = _legHistory[cs] || {})[o] = _legHistory[cs]?.[o] || {};
    if (field === 'airborne_at') {
        if (leg.airborneAt && now - leg.airborneAt < LEG_REPEAT_MS) return;
        leg.airborneAt = now;
    } else leg.parkedAt = now;
    getDB().run(`INSERT INTO flight_leg_log (callsign, origin, day, airborne_at, parked_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(callsign, origin, day) DO UPDATE SET
            airborne_at = COALESCE(excluded.airborne_at, airborne_at),
            parked_at = COALESCE(excluded.parked_at, parked_at),
            updated_at = excluded.updated_at`,
        [cs, o, new Date(now).toISOString().slice(0, 10), field === 'airborne_at' ? now : null, field === 'parked_at' ? now : null, now], () => {});
}
// Did the leg from this origin, due in at arrMs, really fly? arrMs is what separates it from the same
// flight number from the same airport on another day.
function legFlewFrom(cs, origin, arrMs) {
    const at = _legHistory[cs]?.[aptKey(origin)]?.airborneAt;
    return !!(at && arrMs && at >= arrMs - 8 * 60 * 60 * 1000 && at <= arrMs + 12 * 60 * 60 * 1000);
}
// Flew and is over: parked after it took off, or well past its arrival. TFMS shows a number's next
// plan before the current leg lands (SKW3716 SAN-LAX while LAX-SAN was in the air).
function legOverFrom(cs, origin, arrMs, now = Date.now()) {
    if (!legFlewFrom(cs, origin, arrMs)) return false;
    const leg = _legHistory[cs][aptKey(origin)];
    return (leg.parkedAt != null && leg.parkedAt >= leg.airborneAt) || now > arrMs + 90 * 60 * 1000;
}
function restoreLegHistory() {
    getDB().all('SELECT callsign, origin, airborne_at, parked_at FROM flight_leg_log WHERE updated_at >= ? ORDER BY updated_at ASC',
        [Date.now() - 2 * 24 * 60 * 60 * 1000], (err, rows) => {
            if (err || !rows) return;
            for (const r of rows) {
                const leg = (_legHistory[r.callsign] = _legHistory[r.callsign] || {})[r.origin] = _legHistory[r.callsign]?.[r.origin] || {};
                if (r.airborne_at) leg.airborneAt = r.airborne_at;
                if (r.parked_at) leg.parkedAt = r.parked_at;
            }
        });
}
// On startup, restore recent airborne and parked events from the flight log, so a missing or damaged
// state file doesn't reset a flight that already landed.
function restoreFromFlightLog() {
    const now = Date.now();
    getDB().all(`SELECT callsign, origin, airborne_at, parked_at FROM flight_log WHERE airborne_at >= ? OR parked_at >= ?`,
        [now - AIRBORNE_TTL_MS, now - PARKED_TTL_MS], (err, rows) => {
            if (err || !rows) return;
            // flight_log has one row per callsign per UTC day, so a flight number flown on two legs that
            // straddle 00Z has two rows. The newest airborne and the newest parked each win, with their own
            // row's origin. It used to keep the first row read: after a restart on 12/6, Logan's SKW6497 had
            // the landed SAT->LAX parked flag under the morning LAX->SAT's origin, so the map never saw it.
            // A time already loaded from the JSON disk cache (no origin) is kept unless a row is as new.
            for (const r of rows) {
                const cs = r.callsign;
                if (r.airborne_at && now - r.airborne_at <= AIRBORNE_TTL_MS && r.airborne_at >= (_everAirborneAt[cs] || 0) - 60000) {
                    _everAirborneCallsigns.add(cs); _everAirborneAt[cs] = Math.max(r.airborne_at, _everAirborneAt[cs] || 0);
                    if (r.origin) _everAirborneOrigin[cs] = r.origin;
                }
                if (r.parked_at && now - r.parked_at <= PARKED_TTL_MS && r.parked_at >= (_parkedAt[cs] || 0) - 60000) {
                    _parkedCallsigns.add(cs); _parkedAt[cs] = Math.max(r.parked_at, _parkedAt[cs] || 0);
                    if (r.origin) _parkedOrigin[cs] = r.origin;
                }
            }
        });
}
if (!TEST) setTimeout(() => { restoreFromFlightLog(); restoreLegHistory(); pruneFlightLog(); }, 1500);
if (!TEST) setInterval(pruneFlightLog, 6 * 60 * 60 * 1000);
function unpark(cs) {
    _parkedCallsigns.delete(cs); delete _parkedAt[cs]; delete _parkedOrigin[cs];
    scheduleParkedSave();
}
// A flight number commonly flies several legs in one rotation. If the route now starts somewhere else
// than the leg that parked, this is a new leg, so the parked flag no longer applies.
// Compared as airports, not strings: the schedule says TUS and the feeds say KTUS, and the raw
// compare unparked every landed flight on the next 15s poll, leaving it "departure due".
// depMs: that leg's scheduled departure. Only a leg leaving after the parked flight landed (45 min slack
// for an early push) is a new one. An earlier leg of a reused flight number isn't: Logan's SKW6497 flew
// LAX->SAT then SAT->LAX on 12/5, and every poll the morning LAX->SAT row cleared the evening leg's
// parked flag, so the map read the landed SAT->LAX as "departure due".
// A leg scheduled after the aircraft parked, and about to leave (30 min), is a new flight even from the
// same airport: a turn day SUS->STL->SUS->STL on one number, where only the origin used to decide.
function unparkIfNewLeg(cs, origin, depMs = null) {
    if (depMs != null && _parkedAt[cs] && depMs > _parkedAt[cs] + 5 * 60000 && depMs - Date.now() <= 30 * 60000) { unpark(cs); return; }
    if (!origin || !_parkedOrigin[cs] || sameAirport(origin, _parkedOrigin[cs])) return;
    if (depMs != null && _parkedAt[cs] && depMs < _parkedAt[cs] - 45 * 60000) return;
    unpark(cs);
}
// Is the callsign's evidence about THIS leg? A park counts only if it came after the leg's departure (a
// park always follows its own flight's departure), and an airborne sighting only if it's no earlier than
// 90 min before it (_everAirborneAt is the last sighting). The per-callsign state holds the latest
// flight, so on a day with the same number and the same origin twice, the earlier flight's park or
// sighting can't make the later leg look done or flown. No departure given = no check, as before.
function parkedForLeg(cs, depMs) { return depMs == null || (_parkedAt[cs] || 0) >= depMs - 5 * 60000; }
function airborneForLeg(cs, depMs) { return depMs == null || (_everAirborneAt[cs] || 0) >= depMs - 90 * 60000; }
function isParked(cs) {
    if (!_parkedCallsigns.has(cs)) return false;
    if (Date.now() - (_parkedAt[cs] || 0) > PARKED_TTL_MS) { _parkedCallsigns.delete(cs); return false; }
    return true;
}
// Origin-aware variant, for a caller asking "is the leg AT THIS ORIGIN parked" rather than "is
// this callsign parked at all." Confirmed live 2026-10-30: _pollNetjetsLegCreation() calling bare
// isParked(cs) let a stale parked flag from an EARLIER, already-landed leg under the same
// NetJets callsign incorrectly mark a still-open LATER leg complete the moment a restart cleared
// the per-leg TFDM/TFMS state that would otherwise have caught the mismatch. _parkedOrigin[cs]
// already records which leg's origin the parked evidence actually belongs to (see
// unpark()/unparkIfNewLeg() above) -- this checks it before trusting the flag, same discipline
// matchesExpectedOrigin() already applies to live position data generally.
function isParkedForOrigin(cs, expectedOrigin) {
    if (!isParked(cs)) return false;
    if (!expectedOrigin) return true; // nothing to compare against -- permissive, same posture as matchesExpectedOrigin()
    const recordedOrigin = _parkedOrigin[cs];
    if (!recordedOrigin) return true; // no recorded origin for the parked evidence -- can't disprove it, trust it
    return sameAirport(recordedOrigin, expectedOrigin);
}
// Callsigns whose SWIM/STDDS trail has already had its missing head backfilled from ADS-B
// history (see the live-position handler below) -- done once per flight instance, not every
// 8s poll, since it costs a real ADS-B API call. Cleared whenever that callsign is confirmed
// parked so the same flight NUMBER's next day's flight (a different physical flight reusing
// the same callsign) gets backfilled fresh instead of being silently skipped forever.
const _swimTrailBackfilled = new Set();
const _earlyLandings = {}; // date (YYYY-MM-DD) → Set<callsign> — flights that landed before scheduled arrival
// Real bug, confirmed live (GJS4576): `_flightState`'s hasBeenAirborne above is hex-keyed and
// only ever set inside processPositionUpdate() -- which is a no-op for STDDS/SWIM-sourced
// results (they have no .hex). STDDS is the PREFERRED source near an airport (see
// fetchLivePosition() below), so the exact moment this flag matters most -- a fresh map load
// right as a flight lands and starts taxiing in -- was the one case where it was never actually
// populated, misclassifying a just-landed flight as "taxiing for departure" (or, once a later
// poll happened to fall back to a source still reporting a stale airborne state, flipping all the
// way to "IN THE AIR" for an aircraft already on the ground). Tracked here by callsign instead,
// independent of source or hex, and merged into every fetchLivePosition() return path via
// withEverAirborne() below. Cleared at both real parked-confirmation sites (ADS-B ground-still
// detection and STDDS's "spotin" event) alongside the existing _parkedCallsigns bookkeeping, so
// the same callsign's next day's physical flight isn't permanently misclassified as already
// having flown.
const _everAirborneCallsigns = new Set();
// Airborne evidence is saved to disk, like parked flags: a restart otherwise erases the only record that a flight
// flew, and its status falls back to "due" even though it landed hours ago.
const AIRBORNE_CACHE_PATH = path.join(__dirname, '.airborne_cache.json');
const AIRBORNE_TTL_MS = 12 * 60 * 60 * 1000;
const _everAirborneAt = {};
try {
    const savedAir = JSON.parse(fs.readFileSync(AIRBORNE_CACHE_PATH, 'utf8'));
    for (const [cs, ts] of Object.entries(savedAir)) {
        if (Date.now() - ts <= AIRBORNE_TTL_MS) { _everAirborneCallsigns.add(cs); _everAirborneAt[cs] = ts; }
    }
} catch (_) {}
let _airSaveTimer = null;
function scheduleAirborneSave() {
    if (TEST) return;
    if (_airSaveTimer) return;
    _airSaveTimer = setTimeout(() => {
        _airSaveTimer = null;
        try { fs.writeFileSync(AIRBORNE_CACHE_PATH, JSON.stringify(_everAirborneAt)); } catch (_) {}
    }, 1000);
}
// Writes one flight-log event. Failures are ignored: the JSON state files still hold the live status.
function logFlightEvent(cs, field) {
    const now = Date.now();
    const day = new Date(now).toISOString().slice(0, 10);
    const origin = _everAirborneOrigin[cs] || null;
    const airborneAt = field === 'airborne_at' ? now : null;
    const parkedAt = field === 'parked_at' ? now : null;
    getDB().run(`INSERT INTO flight_log (callsign, day, origin, airborne_at, parked_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(callsign, day) DO UPDATE SET
            origin = COALESCE(excluded.origin, origin),
            airborne_at = COALESCE(airborne_at, excluded.airborne_at),
            parked_at = COALESCE(excluded.parked_at, parked_at),
            updated_at = excluded.updated_at`,
        [cs, day, origin, airborneAt, parkedAt, now], () => {});
}
function markAirborne(cs) {
    _everAirborneCallsigns.add(cs);
    _everAirborneAt[cs] = Date.now();
    scheduleAirborneSave();
    logFlightEvent(cs, 'airborne_at');
}
function clearAirborne(cs) {
    _everAirborneCallsigns.delete(cs);
    delete _everAirborneAt[cs];
    scheduleAirborneSave();
}
const _everAirborneOrigin = {}; // callsign -> origin of the leg that was seen airborne

function parseAdsbAircraft(s, callsign) {
    const onGround = s.alt_baro === 'ground' || (typeof s.alt_baro === 'number' && s.alt_baro < 200);
    return s.lat != null && s.lon != null
        ? { found: true, lat: s.lat, lon: s.lon,
            altFt: typeof s.alt_baro === 'number' ? s.alt_baro : null,
            onGround, speedKts: s.gs ?? null, heading: s.track ?? null,
            callsign: (s.flight || callsign).trim(), type: s.t ?? null, hex: s.hex ?? null }
        : null;
}

// Shared position processing — called by both the API endpoint and background poller.
// Mutates `data` to attach `trail` and `parked` fields.
function processPositionUpdate(data, sinceUnixSec = null) {
    if (!data.found || data.lat == null || !data.hex) return;
    const hex = data.hex;
    if (data.callsign) { _callsignToHex[data.callsign] = hex; _parkedCallsigns.delete(data.callsign); }
    // A regional aircraft flies several legs (different callsigns) a day on the same airframe
    // (same hex). The background poller tracks flights by scheduled callsign, not by hex, so if
    // an earlier leg's ground-stop was ever missed by the "3 consecutive still readings" parked
    // check (a brief poll gap, a quick turnaround, etc.), its trail never got cleared -- and the
    // next leg's flownPath would silently inherit stale points from a completely different flight,
    // visibly disconnected from the live position. A changed callsign on the same hex is an
    // unambiguous "this is a new leg" signal regardless of whether parked-detection caught it, so
    // use it to force a clean trail reset rather than relying solely on ground-contact detection.
    if (data.callsign && _hexToCallsign[hex] && _hexToCallsign[hex] !== data.callsign) {
        delete _posTrail[hex];
        delete _flightState[hex];
        delete _trailLastTime[hex];
        delete _trailSeedTime[hex];
        _trailSeeded.delete(hex);
    }
    if (data.callsign) _hexToCallsign[hex] = data.callsign;
    if (!_flightState[hex]) _flightState[hex] = { hasBeenAirborne: false, groundStillCount: 0 };
    const state = _flightState[hex];
    const moving = (data.speedKts ?? 0) > 5;

    if (!data.onGround) {
        // Airborne
        state.hasBeenAirborne = true;
        state.groundStillCount = 0;
        if (!_posTrail[hex]) _posTrail[hex] = [];
        seedTrailFromOpenSky(hex, sinceUnixSec); // async, fire-and-forget — rate-limited to TRAIL_RESEED_MS
    } else if (state.hasBeenAirborne) {
        // On ground after being airborne — taxiing in or parked
        if (moving) {
            state.groundStillCount = 0; // rolling — not parked yet
        } else {
            state.groundStillCount++;
            if (state.groundStillCount >= 3) {
                // Three consecutive slow/stopped ground readings → parked
                data.parked = true;
                delete _posTrail[hex];
                delete _flightState[hex];
                delete _trailLastTime[hex];
                delete _trailSeedTime[hex];
                _trailSeeded.delete(hex);
                if (data.callsign) { markParked(data.callsign); _swimTrailBackfilled.delete(data.callsign); clearAirborne(data.callsign); }
                scheduleTrailSave();
                return; // no trail to attach
            }
        }
    } else if (data.onGround && moving && _posTrail[hex] === undefined) {
        // Taxi-out: plane is rolling before first takeoff — start breadcrumb trail now
        _posTrail[hex] = [];
    }

    // Accumulate trail when airborne OR rolling on ground (taxi-out/taxi-in breadcrumbs)
    if (_posTrail[hex] !== undefined && (!data.onGround || moving)) {
        const trail = _posTrail[hex];
        const last = trail[trail.length - 1];
        const now = Date.now();
        if (!last || (now - (_trailLastTime[hex] || 0)) >= 5000) {
            trail.push([data.lat, data.lon, now]); // [lat, lon, tsMs]
            _trailLastTime[hex] = now;
            if (trail.length > 3000) trail.splice(0, trail.length - 3000);
            scheduleTrailSave();
        }
        data.trail = [...trail];
    }
    // Tell the client whether this aircraft has ever been airborne this session.
    // Needed so a fresh map load while the plane is taxiing post-landing can still
    // remove the planned-route arc and show correct state.
    if (_flightState[data.hex]) data.hasBeenAirborne = _flightState[data.hex].hasBeenAirborne;
}

// Fetch live position from ADS-B sources, racing for the fastest response.
async function fetchAdsbPosition(callsign) {
    // airplanes.live now 403s every request until a project registers by email (2,780 failures
    // in the log by 2026-11-03); adsb.fi's open API is the same readsb v2 format, keyless.
    const ADSB_SOURCES = [
        `https://api.adsb.lol/v2/callsign/${encodeURIComponent(callsign)}`,
        `https://opendata.adsb.fi/api/v2/callsign/${encodeURIComponent(callsign)}`
    ];
    const trySource = async (url) => {
        const resp = await fetch(url, { signal: AbortSignal.timeout(7000) });
        if (!resp.ok) throw new Error(`HTTP ${resp.status} from ${new URL(url).hostname}`);
        const json = await resp.json();
        const aircraft = json?.ac;
        if (!aircraft || aircraft.length === 0) throw new Error(`no aircraft at ${new URL(url).hostname}`);
        const s = aircraft.sort((a, b) => (a.seen_pos ?? 999) - (b.seen_pos ?? 999))[0];
        const parsed = parseAdsbAircraft(s, callsign);
        if (!parsed) throw new Error(`no position at ${new URL(url).hostname}`);
        return parsed;
    };
    return Promise.any(ADSB_SOURCES.map(trySource));
}

// Live position lookup, SWIM-first: SFDPS (domestic en-route only) is checked first since it's
// a maintained in-memory stream (no network round-trip), falling back to the ADS-B race above
// whenever SWIM has nothing fresh for this callsign — SWIM connection down, an international
// leg SFDPS doesn't cover, or no recent SFDPS message for this specific flight. Kept as a
// separate wrapper rather than folded into fetchAdsbPosition so "which source answered" stays
// easy to tell apart when debugging a live-tracking issue.
// Resolves what we actually can without NASR/CIFP data: airports (via the existing airports.json
// lookup already used elsewhere in this app) and raw lat/lon route tokens (already decimal from
// parseRouteString). Named fixes/navaids/SID/STAR/airways stay unresolved — that needs FAA NASR
// data, not wired up yet. Mutates the waypoint objects in place (they're the same array cached
// inside swim.js's _latest, so this also saves the resolution for next time, not just this call).
// Resolves what every waypoint type actually needs, then hands off to navdata.js (FAA NASR
// data) for named fixes/navaids/SID/STAR/airways/radial-distance points, which airports.json
// alone can't do. Produces routeParsed.resolvedPath — a flat, plottable {name,lat,lon}[] with
// procedures/airways expanded into their real constituent fixes — separate from
// routeParsed.waypoints, which stays the original simple token list (still useful for a
// readable "filed route" text display, e.g. showing "FORPE1" as one name rather than its
// five-fix expansion).
// TFMS's trajectory is the better line but has no names, so its routes showed no fixes (Drew's
// ORD-OMA). Puts our own named fixes onto it: a fix within 2 nm of a sample names that sample (and
// snaps it to the fix), within 5 nm is inserted beside it, further off is left out, since then our
// procedure guess isn't the path TFMS has. Airports stay as TFMS has them.
function _withNamedFixes(path, named) {
    const out = path.map(p => ({ ...p }));
    const nm = (a, b) => Math.hypot(a.lat - b.lat, (a.lon - b.lon) * Math.cos(a.lat * Math.PI / 180)) * 60;
    const inserts = [];
    for (const f of named || []) {
        if (!f?.name || !f.symbol || f.symbol === 'airport' || f.symbol === 'latlon' || f.lat == null || f.lon == null) continue;
        if (out.some(p => p.name === f.name)) continue;
        let bi = -1, bd = Infinity;
        out.forEach((p, i) => { const d = nm(p, f); if (d < bd) { bd = d; bi = i; } });
        if (bi < 0 || bd > 5) continue;
        if (bd <= 2 && !out[bi].name) { out[bi] = { name: f.name, lat: f.lat, lon: f.lon, symbol: f.symbol }; continue; }
        inserts.push({ bi, f });
    }
    inserts.sort((a, b) => b.bi - a.bi).forEach(({ bi, f }) => {
        const prev = out[bi - 1], next = out[bi + 1];
        const after = !prev || (!!next && nm(next, f) < nm(prev, f));
        out.splice(after ? bi + 1 : bi, 0, { name: f.name, lat: f.lat, lon: f.lon, symbol: f.symbol });
    });
    return out;
}

function resolveRouteWaypoints(routeParsed, callsign) {
    if (!routeParsed?.waypoints) return;
    for (const wp of routeParsed.waypoints) {
        if (wp.lat != null && wp.lon != null) continue; // latlon-type tokens already have it
        if (wp.type === 'airport') {
            const coords = _aptCoords[wp.name] || (wp.name.length === 3 ? _aptCoords['K' + wp.name] : null);
            if (coords) { wp.lat = coords[0]; wp.lon = coords[1]; }
        }
    }

    // Prefer TFMS's own trajectory when available: a dense, already-computed lat/lon sequence
    // specific to this exact flight's real routing (correct runway/SID-STAR variant included) —
    // confirmed live (a real KFB909 flight) to need zero NASR/procedure guessing at all. Falls
    // back to our own NASR-based resolution (navdata.js) only when TFMS has nothing for this
    // callsign — e.g. TFMS hasn't sent a fresh flightPlanInformation message yet, or doesn't
    // cover this flight for some other reason.
    const originWp = routeParsed.waypoints.find(wp => wp.type === 'airport');
    const destWp = [...routeParsed.waypoints].reverse().find(wp => wp.type === 'airport');
    // TFMS's and TFDM's flat records are per callsign, so they can be a different leg of a NetJets
    // tail. Used on this route only when they aren't known to be for somewhere else.
    const sameApt = (a, b) => !a || !b || norm3Airport(a) === norm3Airport(b);
    const sameLeg = d => !!d && sameApt(d.origin, originWp?.name) && sameApt(d.dest, destWp?.name);
    const tfmsData = callsign ? tfms.getFlightData(callsign) : null;
    const tfmsPath = tfmsData?.trajectory?.length && sameLeg(tfmsData)
        ? tfmsData.trajectory
            .slice().sort((a, b) => a.seq - b.seq)
            // TFMS trajectory points are dense, unnamed lat/lon samples along the path; names and
            // symbols come from our own fixes below (_withNamedFixes).
            .map(w => ({ name: null, lat: w.lat, lon: w.lon, symbol: null }))
        : null;

    // Real per-flight assigned runway (TFDM) lets navdata.js pick the correct SID/STAR body
    // instead of its old "always bodies[0]" guess — see navdata.js's pickBody(). `null` fields
    // (TFDM hasn't reported a runway for this flight yet) are handled there as "no preference,
    // fall back to the old deterministic guess", not an error.
    //
    // A NetJets tail's own leg record comes first. The flat record loses its runways whenever a
    // message for another leg arrives, and a tail always has several legs updating at once, so
    // EJA23's TRM->LAS drew the RNDRZ4 19/26 branch while TFDM had the leg on 01L. Airlines have no
    // per-leg records, so they stay on the flat one. A leg record gone quiet for 6h is an earlier
    // flight of the same city pair.
    const originApt = norm3Airport(originWp?.name), destApt = norm3Airport(destWp?.name);
    const legInfo = callsign && originApt && destApt ? tfdm.getAllLegs(callsign).find(l =>
        norm3Airport(l.origin) === originApt && norm3Airport(l.dest) === destApt
        && Date.now() - (l.lastMsg || 0) <= 6 * 3600000) : null;
    const tfdmInfo = callsign ? tfdm.getFlightInfo(callsign) : null;
    const runwayInfo = legInfo || (sameLeg(tfdmInfo) ? tfdmInfo : null);

    // When TFDM has nothing for this flight yet, fall back to TFMS's airport-configuration feed
    // (tfms.js's getAirportConfig(), msgType="APTC") — the airport's actual current runway flow,
    // not an arbitrary bodies[0] guess. Still just "what the airport's generally running," not a
    // per-flight assignment, so TFDM's real value always wins when it has one. Each field falls
    // back independently (e.g. TFDM might know the departure runway but not arrival yet).
    const depRunway = runwayInfo?.depRunway || tfms.splitRunwayConf(tfms.getAirportConfig(originWp?.name)?.depRunwayConf);
    // Requested directly: when the DESTINATION airport has no arrival-runway broadcast of its own
    // (TFDM hasn't assigned one for this flight, and TFMS's APTC feed hasn't sent an arrival
    // config recently either -- confirmed live for DTW: depRunwayConf populated, arrRunwayConf
    // null), fall back to that SAME airport's own current DEPARTURE config as a proxy. An
    // airport's active configuration is driven by wind and ties arrivals and departures to the
    // same general flow direction together (e.g. "22 operations" vs "4 operations") even though
    // the specific runway numbers for each aren't simply identical -- so this doesn't claim to
    // know the exact landing runway, but for pickBody()'s purpose (which runway-specific STAR
    // body to use, usually split by flow direction, not exact runway) it's a meaningfully better
    // signal than falling all the way to bodies[0]'s arbitrary CSV-order guess with zero live
    // data behind it at all.
    const arrRunway = runwayInfo?.arrRunway
        || tfms.splitRunwayConf(tfms.getAirportConfig(destWp?.name)?.arrRunwayConf)
        || tfms.splitRunwayConf(tfms.getAirportConfig(destWp?.name)?.depRunwayConf);

    const resolveNamed = () => navdata.resolveWaypoints(
        routeParsed.waypoints,
        originWp?.lat != null ? originWp : null,
        (depRunway || arrRunway) ? { depRunway, arrRunway } : null
    );
    if (tfmsPath) {
        let named = null;
        try { named = resolveNamed(); } catch (_) {} // without names it's the bare TFMS line, as before
        routeParsed.resolvedPath = named ? _withNamedFixes(tfmsPath, named) : tfmsPath;
        routeParsed.source = 'tfms';
        return;
    }
    routeParsed.resolvedPath = resolveNamed();
    routeParsed.source = 'navdata';
}

// Resolves swim.js's raw { unit, sectorId } into a real frequency via vnas.js, once, here --
// not inside swim.js itself, since vnas.js's data source (VATSIM's public API) is unrelated to
// the SFDPS feed and resolving it only matters once per poll, not per raw message. Returns a new
// object rather than mutating in place so a cache hit on swim.js's own _latest[cs].sector isn't
// silently rewritten with a frequency that's only valid for whichever caller asked first.
function withResolvedFrequency(sector) {
    if (!sector) return sector;
    const resolved = vnas.getFrequency(sector.unit, sector.sectorId);
    return resolved ? { ...sector, frequency: resolved.frequency, callsign: resolved.callsign } : sector;
}

// Attaches TFDM's real flight-phase/delay insight to a live-position response, regardless of
// which source (STDDS/SWIM/ADS-B) actually answered -- TFDM is a separate, independent FAA feed
// (terminal/surface management), not tied to any one of the others. Requested directly: the
// uploaded schedule stays the source of truth for when a flight is SUPPOSED to depart/land (never
// overwritten with real times here or anywhere), but the frontend's own "is this flight actually
// still going" classification needs a real signal better than "did the scheduled arrival time
// pass" -- a flight delayed on the ground (e.g. a long ORD taxi-out) can still be genuinely
// EN_ROUTE well after its original scheduled arrival. `tfdmState` is TFDM's own authoritative
// phase (FILED/SCHEDULED/AT_STAND/RAMP_TAXI_OUT/AMA_TAXI_OUT/DEPARTED/EN_ROUTE/ON_FINAL/ARRIVAL/
// AMA_TAXI_IN/RAMP_TAXI_IN/LUAW); `departureDelayMin` is TFDM's own measured/estimated departure
// delay in minutes (prefers confirmed `actualDelay` over the live `currentDelay` estimate -- see
// tfdm.js). Both are simply omitted when TFDM has nothing for this callsign (not every flight is
// necessarily covered, and this never blocks or alters the position data itself either way).
// Merged SWIM/STDDS trails can interleave a second source's stale fixes (repeated far-off points with
// timestamps out of order), which draws as fans of lines. Keep points in time order, drop exact repeats,
// and drop single points that jump far from both neighbours.
function cleanTrail(trail) {
    if (!Array.isArray(trail) || trail.length < 3) return trail;
    const pts = trail.slice().filter(p => Array.isArray(p) && p.length >= 3).sort((a, b) => a[2] - b[2]);
    const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    const out = [];
    for (let i = 0; i < pts.length; i++) {
        const p = pts[i];
        const prev = out[out.length - 1];
        if (prev && dist(prev, p) < 0.00001) continue;
        const next = pts[i + 1];
        if (prev && next && dist(prev, p) > 0.5 && dist(prev, next) < 0.5) continue;
        out.push(p);
    }
    return out;
}

function withTfdmInfo(data, callsign, expectedOrigin) {
    if (data && Array.isArray(data.trail)) data.trail = cleanTrail(data.trail);
    // Aircraft type for the map's plane icon. ADS-B results carry their own (`type`); SWIM/STDDS
    // positions don't, so the leg's filed type fills in: TFMS <aircraftModel>, else SFDPS
    // <icaoModelIdentifier>, both kept per departure airport.
    if (data && data.found && !data.type && callsign) {
        const m = tfms.getAircraftModel(callsign, expectedOrigin);
        if (m) { data.type = m; data.typeSource = 'tfms'; }
        else {
            const s = expectedOrigin ? swim.getAircraftType(callsign, expectedOrigin) : null;
            if (s) { data.type = s; data.typeSource = 'sfdps'; }
        }
    }
    let info = callsign ? tfdm.getFlightInfo(callsign) : null;
    if (callsign && expectedOrigin) {
        // Same leg-matching discipline as _pollNetjetsLegCreation() (see CLAUDE.md's NetJets
        // section) -- a callsign that's concurrently filing multiple legs (confirmed common for
        // NetJets: 29% of the active fleet has legs filed across today AND tomorrow at once)
        // means the flat tfdm.getFlightInfo() above can reflect a DIFFERENT leg than the one
        // actually being displayed here, misattributing its delay/phase -- e.g. showing a
        // corporate flight's genuine late-passenger delay against the wrong leg entirely. Prefer
        // the per-leg entry matching THIS leg's known origin when one exists; fall back to the
        // flat cache otherwise (a normal pilot's legs are sequential, never concurrent, so the
        // flat cache was never wrong for them to begin with).
        const matched = tfdm.getAllLegs(callsign).find(l => sameAirport(l.origin, expectedOrigin));
        if (matched) info = matched;
    }
    if (info?.flightState) data.tfdmState = info.flightState;
    if (info?.departureDelayMin != null) data.departureDelayMin = Math.round(info.departureDelayMin);
    if (info?.isDiversion) data.isDiversion = true;
    // Estimated/airline times from TFMS (ETD/ETA, gate, runway, OOOI). Display-only: the uploaded
    // schedule is never changed from these.
    const tt = callsign ? tfms.getFlightTimes(callsign) : null;
    if (tt) {
        const present = Object.fromEntries(Object.entries(tt).filter(([, v]) => v));
        if (Object.keys(present).length) data.tfmsTimes = present;
    }
    return data;
}

// SWIM positions never carry onGround (swim.js hardcodes false), so ground/parked state is derived
// here from altitude for that source, and parked is confirmed after several consecutive
// stationary ground readings for a flight already seen airborne. Without this, a flight whose
// SWIM track lingers after landing never reaches processPositionUpdate()'s ADS-B-only parked check.
// Parked = continuously stationary on the ground for this long after being seen airborne. Counting
// readings instead let a few quick polls (client + background) satisfy it in seconds at a taxi hold.
const PARK_STILL_MS = 3 * 60 * 1000;
const _groundStillSince = {};
// Airborne means clearly off the field, not just a low altitude reading: terminal tracks report
// altitude relative to a field that can sit over 1000 ft up (e.g. PIT), so ~1150 ft at the gate isn't flight.
function isClearlyAirborne(data) {
    return data?.found && data.onGround === false && ((data.altFt ?? 0) > 2000 || (data.speedKts ?? 0) > 100);
}
// At the field by position. Altitude can't say so: it's above sea level, and a field can sit at 8,000 ft.
function nearAirport(lat, lon, code) {
    const at = code ? _aptCoords[String(code).toUpperCase()] || _aptCoords[norm3Airport(code)] : null;
    if (!at || lat == null || lon == null) return false;
    return Math.hypot(at[0] - lat, (at[1] - lon) * Math.cos(lat * Math.PI / 180)) * 60 <= 5; // nm
}
function applyCallsignGroundState(data, callsign, source) {
    if (!data?.found || !callsign) return data;
    const cs = String(callsign).toUpperCase().trim();
    // swim.js/stdds.js already stamp their own `source` on the object they return; parseAdsbAircraft()
    // (server.js) doesn't, so this is the only place the ADS-B path ever gets one. Needed so the
    // /api/live-position cache (ADSB_CACHE_TTL vs LIVE_TTL, see its own comment) can tell which TTL
    // applies — harmless to (re)stamp it here for every source, since it's always this call's own
    // `source` argument restating what the data already carries for swim/stdds anyway.
    data.source = source;
    if (source === 'swim' && data.altFt != null) {
        const slowAtField = data.speedKts != null && data.speedKts < 50 && (nearAirport(data.lat, data.lon, data.origin) || nearAirport(data.lat, data.lon, data.dest));
        data.onGround = data.altFt < 200 || slowAtField;
    }
    if (!data.onGround || !_everAirborneCallsigns.has(cs) || (data.speedKts ?? 0) > 5) {
        delete _groundStillSince[cs];
        return data;
    }
    const nowMs = Date.now();
    if (!_groundStillSince[cs]) _groundStillSince[cs] = nowMs;
    if (nowMs - _groundStillSince[cs] >= PARK_STILL_MS) {
        data.parked = true;
        markParked(cs, data.origin || null);
        _swimTrailBackfilled.delete(cs);
        clearAirborne(cs);
        delete _groundStillSince[cs];
    }
    return data;
}

// Merges in the callsign-keyed "has this flight ever been seen airborne" signal (see
// _everAirborneCallsigns's declaration comment) regardless of which source answered this poll —
// unlike processPositionUpdate()'s hex-keyed version, which only ever runs for ADS-B results.
// Records a new airborne sighting first (so an ADS-B result's own hex-based `data.hasBeenAirborne`
// -- already set by processPositionUpdate before this runs -- is preserved, not overwritten) then
// ORs in whatever this callsign-keyed record already knows.
function withEverAirborne(data, callsign) {
    if (!data || !callsign) return data;
    const cs = String(callsign).toUpperCase().trim();
    // A flight number flies several legs a day. If this leg starts somewhere else than the one that was
    // seen airborne, the earlier history doesn't apply to it.
    if (data.origin && _everAirborneOrigin[cs] && !sameAirport(data.origin, _everAirborneOrigin[cs])) {
        clearAirborne(cs);
        delete _everAirborneOrigin[cs];
    }
    if (isClearlyAirborne(data)) {
        markAirborne(cs);
        if (data.origin) { _everAirborneOrigin[cs] = data.origin; noteLegEvent(cs, data.origin, 'airborne_at'); }
    }
    if (_everAirborneCallsigns.has(cs)) data.hasBeenAirborne = true;
    return data;
}

// Logs when no source (SWIM, STDDS or ADS-B) has a position for a flight. A quiet feed and an empty ADS-B
// answer otherwise look identical to "not flying", which hid a two-hour gap in tracking. Throttled per flight.
const _noPositionLogged = {};
function noteNoPosition(callsign) {
    const now = Date.now();
    if (_noPositionLogged[callsign] && now - _noPositionLogged[callsign] < 10 * 60 * 1000) return;
    _noPositionLogged[callsign] = now;
    console.log(`[live] no position from SWIM, STDDS or ADS-B for ${callsign}`);
}

// expectedOrigin (optional): the CALLER's own known scheduled departure airport for the specific
// leg it's asking about. A regional flight number is routinely reused the SAME day for the
// return/opposite-direction leg (confirmed live: Republic's RPA4605 flies LGA-TUL, then the same
// number flies TUL-LGA back later that day) -- unlike every earlier same-callsign fix (all
// timing-based: "has enough schedule time passed that stale evidence can't still be the old
// leg"), this is genuinely fresh, real, currently-active position data, just for a DIFFERENT
// physical leg than the one being asked about. Without this check a poll for Sam's own LGA-TUL
// leg returned the real TUL-LGA return flight's position, showing "in the air" for a leg that
// had actually landed hours earlier. Only checked when both sides are actually known (ADS-B-
// sourced hits carry no route data at all, so this can't apply there) -- a real mismatch means
// "not found FOR THIS LEG", not "not found at all", so the data is dropped before it can
// contaminate any trail/state tracking, not just hidden from the response.
function matchesExpectedOrigin(data, expectedOrigin) {
    if (!expectedOrigin || !data?.origin) return true;
    return sameAirport(data.origin, expectedOrigin);
}

async function fetchLivePosition(callsign, expectedOrigin, arrMs, expectedDest) {
    const cs = String(callsign || '').toUpperCase();
    if (!NJ_CALLSIGN_RE.test(cs)) return _fetchLivePositionRaw(callsign, expectedOrigin);
    const nowMs = Date.now();
    if (expectedOrigin) {
        const gate = _njLegGate(cs, expectedOrigin, arrMs, nowMs, expectedDest);
        if (gate) return gate;
    }
    // No leg named (the background poller): answer for the leg being flown, never the flat record,
    // whose origin and route can be two different legs (origin CQF, route HOT->CLT).
    const flyingNow = expectedOrigin ? null : _njFlyingLeg(cs, nowMs);
    const origin = expectedOrigin || flyingNow?.origin || null;
    const leg = flyingNow || (origin ? _njLegFor(cs, origin, arrMs, expectedDest) : null);
    const dest = expectedDest || leg?.dest || null;
    let data;
    try {
        data = await _fetchLivePositionRaw(callsign, origin, dest, arrMs);
    } catch (e) {
        const routeOnly = _njRouteOnly(cs, origin, dest, arrMs);
        if (!routeOnly.hasRoute) throw e;
        return routeOnly;
    }
    if (!leg) return data;
    // On the ramp for a leg that hasn't moved: that position, and any parked flag, belong to the leg
    // before it. Rolling on the ground counts as this leg (taxi out).
    if (!_tfmsLegFlown(leg) && (data.parked || (data.found && data.onGround && (data.speedKts ?? 0) < 5))) {
        return _njRouteOnly(cs, origin, dest, arrMs);
    }
    // Last fix low, old and near the ETA: it landed where coverage ends (EJA492 froze at 200 ft, 117 kts).
    if (data.found && _tfmsLegFlown(leg)) {
        const fixMs = data.positionMs || data.trail?.[data.trail.length - 1]?.[2] || 0;
        const etaMs = Date.parse(leg.eta || leg.routeEta || '') || 0;
        const lowOrAtField = (data.altFt ?? 0) < 1500 || nearAirport(data.lat, data.lon, dest);
        if (fixMs && nowMs - fixMs > 120000 && lowOrAtField && etaMs && nowMs >= etaMs - 20 * 60000) {
            return { found: false, parked: true, notThisLeg: true };
        }
    }
    return data;
}

async function _fetchLivePositionRaw(callsign, expectedOrigin, expectedDest, arrMs) {
    const swimHit = swim.getSwimPosition(callsign);
    const isNetjets = NJ_CALLSIGN_RE.test(String(callsign).toUpperCase());
    // NetJets concurrent-leg route-clobber fix -- see swim.js's _legRoutes header comment.
    // Confirmed live on EJA492: a later-received 27K->LBE route amendment clobbered the flat
    // per-callsign cache while the aircraft was still actually flying RDU->27K, so the map drew
    // the wrong leg's route (and the real position then failed isPositionOnRoute() against it,
    // falling back to a plain straight line). expectedOrigin is already threaded through from
    // the segment's own departure_airport at every call site -- when it tells us which leg this
    // actually is, prefer that leg's own stored route over whichever one most recently clobbered
    // the flat cache. Scoped to EJA callsigns only; every other pilot's flow is untouched.
    // Whether the aircraft is on this leg at all is _njLegGate()'s call, made before this runs.
    if (swimHit && isNetjets) {
        const legRoute = swim.getRouteForLeg(callsign, expectedOrigin, expectedDest, arrMs);
        // No route matched to this leg means none to show: the flat one is some other leg's.
        swimHit.route = legRoute?.route || null;
        swimHit.originalRoute = null;
        swimHit.routeParsed = legRoute?.routeParsed || null;
        swimHit.sid = legRoute?.sid || null;
        swimHit.star = legRoute?.star || null;
        swimHit.origin = legRoute?.origin || expectedOrigin || null;
        swimHit.dest = legRoute?.dest || expectedDest || null;
        swimHit.hasRoute = !!legRoute?.route;
    }
    if (swimHit?.sector) swimHit.sector = withResolvedFrequency(swimHit.sector);
    const stddsHit = stdds.getGroundPosition(callsign);
    // STDDS (airport-vicinity surveillance — TAIS terminal tracks + ASDE-X surface contacts)
    // is preferred whenever present: it only ever has data near an airport in the first place,
    // where it's at least as accurate as SFDPS's en-route tracking and often more specific
    // (runway/ground status). SFDPS naturally goes quiet once a flight drops off ERAM's active
    // track near landing, which is exactly when STDDS picks up — so this also covers the
    // handoff near touchdown, not just a straight either/or.
    // ...unless SFDPS has a clearly newer fix. STDDS holds an airborne position up to 10 minutes,
    // so once a departure climbs out of the terminal area its last TAIS fix stayed "preferred"
    // while SFDPS tracked it live -- EJA492 out of KDJT: the icon sat ~25 mi behind its own trail.
    const swimFixMs = swimHit?.found && swimHit.trail?.length ? swimHit.trail[swimHit.trail.length - 1][2] : null;
    const stddsStale = stddsHit && swimFixMs && stddsHit.positionMs && swimFixMs - stddsHit.positionMs > 30000;
    if (stddsHit && !stddsStale) {
        // Keep the trail continuous across that handoff — without this, a plane landing would
        // visually reset to an empty trail right at touchdown, the one moment that matters most.
        if (swimHit?.trail?.length) stddsHit.trail = [...swimHit.trail, ...stddsHit.trail];
        stddsHit.hadTrail = stddsHit.hadTrail || !!swimHit?.hadTrail;
        // Route/SID/STAR is SFDPS-specific (filed flight-plan data) — STDDS has no equivalent,
        // so carry it forward whenever SFDPS has it, regardless of which source answers position.
        if (swimHit?.route) {
            stddsHit.route = swimHit.route; stddsHit.originalRoute = swimHit.originalRoute;
            stddsHit.routeParsed = swimHit.routeParsed; stddsHit.sid = swimHit.sid; stddsHit.star = swimHit.star;
            stddsHit.origin = swimHit.origin; stddsHit.dest = swimHit.dest;
            resolveRouteWaypoints(stddsHit.routeParsed, callsign);
        }
        // Same idea for the ATC sector handoff -- SFDPS-only, carry it forward so a flight that's
        // handed off to STDDS near the airport doesn't lose its last known controlling sector.
        if (swimHit?.sector) stddsHit.sector = swimHit.sector;
        // "spotin" is STDDS's own confirmed-arrived-at-gate event — a real FAA-reported signal,
        // not the inferred "stopped moving for a few readings" heuristic the ADS-B path below
        // uses. Feed it into the same _parkedCallsigns mechanism so the frontend's existing
        // completion/cleanup handling (built for the ADS-B parked signal) fires identically
        // regardless of which source actually detected the arrival.
        // At the leg's own origin with no sign of flight, it's a delayed flight at a gate, not an arrival.
        const cs = String(callsign).toUpperCase().trim();
        const atOriginUnflown = expectedOrigin && stddsHit.airport && !_everAirborneCallsigns.has(cs)
            && sameAirport(stddsHit.airport, expectedOrigin);
        if (stddsHit.event === 'spotin' && !atOriginUnflown) {
            stddsHit.parked = true;
            markParked(cs, stddsHit.origin || null);
            _swimTrailBackfilled.delete(cs);
            clearAirborne(cs);
        }
        if (!matchesExpectedOrigin(stddsHit, expectedOrigin)) return { found: false };
        return withTfdmInfo(withEverAirborne(applyCallsignGroundState(stddsHit, callsign, 'stdds'), callsign), callsign, expectedOrigin);
    }
    if (swimHit?.found) {
        resolveRouteWaypoints(swimHit.routeParsed, callsign);
        if (!matchesExpectedOrigin(swimHit, expectedOrigin)) return { found: false };
        return withTfdmInfo(withEverAirborne(applyCallsignGroundState(swimHit, callsign, 'swim'), callsign), callsign, expectedOrigin);
    }
    // SWIM has no LIVE position right now (either genuinely preflight, or SFDPS's radar-based
    // tracking has gone stale -- confirmed real-world relevance: NetJets' FAA flight plan still
    // gets filed whenever either endpoint is in the US, even for an otherwise-international leg,
    // but SFDPS itself has nothing once the aircraft is out over open water, well short of the
    // destination). Previously this was gated on a bare `if (swimHit)` truthiness check, which
    // meant ANY cached route -- even with zero live position -- returned right here and never
    // even attempted ADS-B, for the rest of that flight. ADS-B (satellite-covered in many such
    // regions) can still have a real position SWIM doesn't.
    // fetchAdsbPosition() rejects when no source has the aircraft, which is the normal state before
    // departure. Held until below so the filed route still gets returned: an unguarded await skipped
    // it, and a leg waiting to depart showed no route (EJA492 HOT->CLT).
    let adsbHit = null, adsbErr = null;
    try { adsbHit = await fetchAdsbPosition(callsign); } catch (e) { adsbErr = e; }
    // Carry the filed route forward regardless of which source answers position -- the flight
    // plan doesn't change just because live tracking source did. Same pattern STDDS's own branch
    // above already uses when carrying SWIM's route forward.
    if (swimHit?.route) {
        const target = adsbHit?.found ? adsbHit : swimHit;
        target.route = swimHit.route; target.originalRoute = swimHit.originalRoute;
        target.routeParsed = swimHit.routeParsed; target.sid = swimHit.sid; target.star = swimHit.star;
        target.origin = swimHit.origin || target.origin; target.dest = swimHit.dest || target.dest;
        target.hasRoute = true;
        resolveRouteWaypoints(target.routeParsed, callsign);
    }
    if (adsbHit?.found) {
        if (!matchesExpectedOrigin(adsbHit, expectedOrigin)) return { found: false };
        return withTfdmInfo(withEverAirborne(applyCallsignGroundState(adsbHit, callsign, 'adsb'), callsign), callsign, expectedOrigin);
    }
    // No live position anywhere (ADS-B included) -- same preflight/no-position response SWIM
    // alone would have given, just reached via a real ADS-B attempt first instead of skipping it.
    // Once this flight has flown, no position means landed or out of coverage, not "waiting to depart":
    // that goes through the error path, which tells the app it flew. NetJets legs are already gated.
    if (swimHit?.hasRoute && matchesExpectedOrigin(swimHit, expectedOrigin)
        && (isNetjets || !_everAirborneCallsigns.has(String(callsign).toUpperCase()))) return swimHit;
    if (adsbErr) throw adsbErr;
    noteNoPosition(callsign);
    return withTfdmInfo(withEverAirborne(applyCallsignGroundState(adsbHit, callsign, 'adsb'), callsign), callsign, expectedOrigin);
}



// All /api/debug/* endpoints below are admin-gated (2026-10-31) -- found open with no auth at
// all while reviewing them for exactly this: anyone who found/guessed a URL could read live
// nationwide aircraft tracking data, and the two POST endpoints let anyone inject fake
// position/route data into a real pilot's live map. Same `_resolvePilotToken` + `callerKey!=='admin'`
// pattern already used throughout this file (e.g. `GET /api/pilots`) -- see that endpoint's own
// comment for the original unauthenticated-endpoint incident this mirrors.

// Stuck "departure due" reports (docs/live-tracking.md). The app decides "due", so it reports the leg;
// the server records everything it knows about that callsign right then. Read-only otherwise.
function _stuckDueSnapshot(cs) {
    const live = _liveCache[cs];
    const flat = tfms.getFlightData(cs);
    return {
        at: new Date().toISOString(),
        parked: isParked(cs), parkedAt: _parkedAt[cs] || null, parkedOrigin: _parkedOrigin[cs] || null,
        everAirborne: _everAirborneCallsigns.has(cs), everAirborneAt: _everAirborneAt[cs] || null, everAirborneOrigin: _everAirborneOrigin[cs] || null,
        legHistory: _legHistory[cs] || null,
        tfmsFlat: flat ? { origin: flat.origin || null, dest: flat.dest || null, route: flat.route || null, lastMsg: flat.lastMsg || null } : null,
        tfmsTimes: tfms.getFlightTimes(cs) || null,
        tfmsLegs: NJ_CALLSIGN_RE.test(cs) ? tfms.getAllLegTimes(cs).slice(-8) : undefined,
        tfdm: tfdm.getFlightInfo(cs) || null,
        live: live ? {
            ageS: Math.round((Date.now() - live.ts) / 1000), found: !!live.data?.found, source: live.data?.source || null,
            altFt: live.data?.altFt ?? null, speedKts: live.data?.speedKts ?? null, onGround: live.data?.onGround ?? null,
            origin: live.data?.origin || null, dest: live.data?.dest || null, parked: !!live.data?.parked,
        } : null,
    };
}




// Server-side mirror of app.html's IATA_TO_CALLSIGN/normalizeFlightNum — kept in sync manually
// since browser code can't be required here. Needed because runActiveFlightPoller was building
// _relevantCallsigns (what swim.js/stdds.js/tfms.js actually filter nationwide SWIM traffic down
// to) with a naive `pilot.airline_code + flightNumber` concatenation and no IATA→ICAO awareness
// at all. That's silently wrong for any flight whose flight_number already carries a DIFFERENT
// airline's IATA prefix than the pilot's own airline_code -- the exact shape of a personal trip,
// deadhead, or commute logged on another carrier (e.g. a GJS-flying pilot's personal ride on
// United, flight_number "UA2042"). The old code produced "GJS" + "UA2042" = "GJSUA2042", a
// callsign matching nothing real -- meaning that flight got ZERO SFDPS/STDDS/TFMS coverage,
// silently falling back to ADS-B-only for position and never getting route data at all. Found
// live on prod: a pilot's real UA2042 flight had no route and the poller's own log showed it
// repeatedly hitting ADS-B for a callsign that could never resolve.
const IATA_TO_CALLSIGN = {
    G7: 'GJS', OO: 'SKW', YX: 'RPA', '9E': 'FLG',
    UA: 'UAL', DL: 'DAL', AA: 'AAL', WN: 'SWA', AS: 'ASA',
    B6: 'JBU', F9: 'FFT', NK: 'NKS', G4: 'AAY', SY: 'SCX',
    HA: 'HAL', MX: 'MXY', VX: 'VRD',
    AC: 'ACA', WS: 'WJA', WE: 'SWG',
};
const IATA_TO_CALLSIGN_ENTRIES = Object.entries(IATA_TO_CALLSIGN);
function normalizeFlightNum(fn, carrier) {
    if (!fn) return '';
    for (const [iata, icao] of IATA_TO_CALLSIGN_ENTRIES) {
        if (fn.startsWith(iata) && /^\d+$/.test(fn.slice(iata.length))) return icao + fn.slice(iata.length);
    }
    if (carrier && /^\d+$/.test(fn)) return carrier + fn;
    return fn;
}

// Server-side mirror of app.html's deriveCallsign() -- Kyle's corporate (Part 91/135, SJJ)
// legs never carry a real flight_number, so the client falls back to a tail-derived callsign
// (SJJ + digits of the tail number) instead. The background poller used to only ever build a
// callsign from flight_number, meaning it silently skipped every one of Kyle's flights outright
// -- no server-side tracking, trail, or parked/airborne evidence ever existed for him unless a
// client happened to be actively polling /api/live-position itself at that moment. Mirrored here
// so the poller covers the same flights the frontend already draws live tracking for.
function deriveServerCallsign(row, airlineCode) {
    const rawFlightNum = (row.flight_number || '').replace(/\s/g, '').toUpperCase();
    if (rawFlightNum) return normalizeFlightNum(rawFlightNum, airlineCode);
    if (airlineCode === 'SJJ') return sjjFlightNumber(row.tail);
    if (airlineCode === 'EJA') return ejaFlightNumber(row.tail);
    return null;
}

// ── Background flight poller ────────────────────────────────────────────
// Polls ADS-B every 45 s for any scheduled flight whose departure window is
// active. Builds the trail whether or not any client is connected.
// How far before scheduled departure each feed is told a flight is "relevant":
//   ADS_B — an aircraft can't plausibly be squawking/detectable before this, and every check
//           costs a real, rate-limited external API call, so keep it tight.
//   SWIM  — SFDPS/STDDS/TFMS/TFDM are push streams, not a per-call API — there's no cost to
//           widening this. A flight plan is commonly filed/activated in the NAS well before an
//           aircraft is actually airborne, so a narrow window here would silently drop early
//           route/SID/STAR data that's already available — requested directly after noticing
//           route data could plausibly arrive "preflight."
const ADSB_LOOKAHEAD_MS = 30 * 60 * 1000;
const SWIM_LOOKAHEAD_MS = 4 * 60 * 60 * 1000;
const POLLER_LOOKBACK_MS = 8 * 60 * 60 * 1000; // both feeds: how long after departure to keep caring

// Real observed flight durations per route, NetJets-WIDE (not per-tail -- different tails fly
// the same city pairs, and the point is to borrow from the whole fleet's real history, not just
// one tail's). Built only from CONFIRMED completed legs (never from an estimate -- that would
// compound guesses on guesses), so a later leg on the same city pair gets a genuine duration
// instead of the same-instant placeholder sitting there indefinitely. Persisted to disk, same
// debounced-write pattern as the other caches in this file.
const ROUTE_DURATIONS_PATH = path.join(__dirname, '.netjets_route_durations_v2.json');
const _routeDurations = {}; // "origin>dest" -> { count, totalMinutes }
try {
    Object.assign(_routeDurations, JSON.parse(fs.readFileSync(ROUTE_DURATIONS_PATH, 'utf8')));
} catch (_) {}
let _routeDurationsSaveTimer = null;
const _routeDurationRecorded = new Set(); // segment ids already counted
function _recordRouteDuration(origin, dest, minutes) {
    if (!origin || !dest || !isFinite(minutes) || minutes <= 0 || minutes > 12 * 60) return; // sanity bound -- no real NetJets leg runs 12+ hours
    const key = `${origin}>${dest}`;
    const rec = _routeDurations[key] || (_routeDurations[key] = { count: 0, totalMinutes: 0 });
    rec.count++;
    rec.totalMinutes += minutes;
    if (!_routeDurationsSaveTimer && !TEST) {
        _routeDurationsSaveTimer = setTimeout(() => {
            _routeDurationsSaveTimer = null;
            try { fs.writeFileSync(ROUTE_DURATIONS_PATH, JSON.stringify(_routeDurations)); } catch (_) {}
        }, 2000);
    }
}
// Cross-operator fallback -- raised directly: "we could also use other airline flight's block
// time as historical information between airport pairs." ANY tracked pilot's real
// segments.block_minutes for this exact city pair is already computed at parse time from a real
// published schedule (better-grounded than anything derived from live tracking), so it's a much
// closer stand-in than a generic distance/cruise-speed guess when NetJets itself has never flown
// a route yet. Pure read against existing data -- no new table, no write path, scoped narrowly to
// this one NetJets estimate fallback, not exposed or used anywhere else. Cached per route for an
// hour since this is a rare path (only consulted once NetJets' own history has nothing), not a
// hot one.
const _crossOpRouteCache = {}; // "origin>dest" -> { minutes, ts }
const CROSS_OP_CACHE_TTL_MS = 60 * 60 * 1000;
function _crossOperatorRouteDurationMin(db, origin, dest) {
    return new Promise(resolve => {
        const key = `${origin}>${dest}`;
        const cached = _crossOpRouteCache[key];
        if (cached && Date.now() - cached.ts < CROSS_OP_CACHE_TTL_MS) return resolve(cached.minutes);
        db.all(
            // Real schedules only -- a NetJets auto leg's block time can itself have come from an
            // estimate, and feeding it back in made a bad guess (EJA492 CQF->HOT 593min) self-reinforcing.
            `SELECT block_minutes FROM segments WHERE departure_airport=? AND arrival_airport=? AND type='flight' AND block_minutes IS NOT NULL AND block_minutes > 0 AND block_minutes < 720 AND auto_leg_key IS NULL LIMIT 50`,
            [origin, dest],
            (err, rows) => {
                const minutes = (!err && rows && rows.length) ? rows.reduce((s, r) => s + r.block_minutes, 0) / rows.length : null;
                _crossOpRouteCache[key] = { minutes, ts: Date.now() };
                resolve(minutes);
            }
        );
    });
}
// NetJets leg creation (netjets-legs.js). It reads server state, handed over here.
const {
    NETJETS_CRUISE_KTS, NETJETS_ROUTE_PAD_MIN, _estimatedRouteDurationMin, _getOnDutyNetjetsPilots, NETJETS_REPLAN_MS, _netjetsRowTimes,
    _localAptMs, _pilotReachedAircraftMs, NETJETS_SWAP_GRACE_MS, _njHandover, NETJETS_MOVED_RE, _njLastMoved,
    _njPositionsSince, _saveNetjetsTailPositions, _njChainStart, _njHiddenReason, _isLastLegRefile, _findExistingNetjetsLeg,
    _netjetsLegPassRunning, _njFilterLogged, _pollNetjetsLegCreation, _netjetsLegCreationPass, checkNetjetsTourReminders,
} = require('./netjets-legs').init({ getDB, TEST, _routeDurations, _routeDurationRecorded, _liveCache, _crossOperatorRouteDurationMin, _closeOutTourLegs, _recordRouteDuration, isParkedForOrigin, _notifyPilot, _lookupTzForAirport });
if (!TEST) setTimeout(checkNetjetsTourReminders, 10000);
if (!TEST) setInterval(checkNetjetsTourReminders, 6 * 60 * 60 * 1000);

async function runActiveFlightPoller() {
    const db = getDB();
    const now = new Date();
    // SQL-level prefilter only — deliberately widened well beyond either real window above to
    // compensate for comparing local-time strings against a UTC cutoff (SQLite can't do
    // per-row timezone conversion; departure_airport isn't known until the row comes back).
    // This widened window exists purely so the query doesn't scan the whole segments table —
    // it is NOT the real relevance decision. The accurate, timezone-correct check happens
    // per-row in JS below using the same localTZToUTC/_aptTimezone helpers the ICS parsers
    // already use elsewhere in this file. Read-only SELECT — never touches stored times.
    const prefilterPast   = new Date(now.getTime() - 18 * 60 * 60 * 1000).toISOString().slice(0, 16);
    const prefilterFuture = new Date(now.getTime() + (SWIM_LOOKAHEAD_MS + 6.5 * 60 * 60 * 1000)).toISOString().slice(0, 16);

    db.all(
        `SELECT s.flight_number, s.departure_time, s.departure_airport, s.pilot_id, s.tail,
                COALESCE(p.airline_code, '') AS airline_code, p.pilot_key
         FROM segments s
         JOIN pilots p ON s.pilot_id = p.id
         WHERE s.type = 'flight'
           AND ((s.flight_number IS NOT NULL AND trim(s.flight_number) != '')
                OR (s.tail IS NOT NULL AND trim(s.tail) != ''))
           AND s.departure_time >= ? AND s.departure_time <= ?`,
        [prefilterPast, prefilterFuture],
        async (err, rows) => {
            if (err) return;
            const polled = new Set();       // drives real fetchAdsbPosition() calls — narrow window
            const swimRelevant = new Set(); // drives swim/stdds/tfms/tfdm — wider window, no API cost
            // callsign -> Set<scheduledDepUTCms> — feeds tfms.js/tfdm.js's own day-check so a
            // recurring flight number's NEXT calendar day's pre-departure record (same flight
            // number flown again tomorrow, which every scheduled airline does) never gets mistaken
            // for today's already-completed flight. Confirmed live: Sam's RPA4492 (ORD-SDF-ORD,
            // flown today) showed a bogus "delayed" status because tomorrow's unrelated RPA4492
            // instance's flight-plan data silently overwrote today's in tfms.js/tfdm.js, both of
            // which keyed their caches by bare callsign with no date of their own to check against.
            // swim.js/stdds.js don't get this treatment — they're live-position-only feeds, and a
            // real position report is self-evidently "right now," immune to this failure mode.
            const swimDepTimes = new Map();
            // callsign -> Set<departureAirport> — same day-check idea as swimDepTimes, but for the
            // one TFMS field that has no reliable date to check at all: estimated/airline times
            // (_flightTimes in tfms.js). Confirmed live: Sam's RPA4605 (LGA-TUL) showed Republic's
            // real, unrelated same-day TUL-LGA return flight's estimated/actual times, because
            // _flightTimes is keyed by bare callsign with nothing distinguishing "today's 2nd leg,
            // opposite direction" from "today's 1st leg" the way a date check could. tfms.js now
            // checks each incoming message's own filed-route origin (when present) against this set
            // via setRelevantOrigins()/isExpectedOrigin() before merging anything from it.
            const swimOrigins = new Map();
            const toPoll = [];   // position lookups, run once the feed filters below are set
            const njToPoll = [];
            for (const row of (rows || [])) {
                // Real, timezone-correct relevance check, now actually measured in true elapsed
                // time rather than a same-looking-but-different-timezone string comparison.
                // No known timezone for this airport → treat as "in both windows" rather than
                // silently dropping a flight we can't accurately check.
                let inAdsbWindow = true, inSwimWindow = true, depUTC = null;
                if (row.departure_time && row.departure_airport) {
                    const tz = _aptTimezone[row.departure_airport];
                    // A Z time is already UTC (RosterBuster, Schedaero, SCX, NetJets auto legs).
                    // localTZToUTC ignores the Z and shifts it again, which opened the feeds' window
                    // up to 6h late: a short leg had landed before anything started listening for it.
                    const isUtc = /Z$/.test(row.departure_time);
                    if (tz || isUtc) {
                        depUTC = isUtc ? new Date(row.departure_time) : new Date(localTZToUTC(row.departure_time.replace(/[-:]/g, ''), tz));
                        const diffMs = now.getTime() - depUTC.getTime();
                        inAdsbWindow = diffMs <= POLLER_LOOKBACK_MS && diffMs >= -ADSB_LOOKAHEAD_MS;
                        inSwimWindow = diffMs <= POLLER_LOOKBACK_MS && diffMs >= -SWIM_LOOKAHEAD_MS;
                    }
                }
                if (!inAdsbWindow && !inSwimWindow) continue;

                const airlineCode = (row.airline_code || '').toUpperCase();
                // normalizeFlightNum handles both shapes: a bare number ("2042") combined with the
                // pilot's own airline_code, AND a flight_number that already carries a DIFFERENT
                // airline's IATA prefix (e.g. "UA2042" on a personal/deadhead ride) converted to
                // its real ICAO callsign regardless of the pilot's own carrier -- see its header
                // comment above for why the old naive concatenation here was a real, live bug.
                // Falls back to a tail-derived callsign for flight_number-less corporate legs --
                // see deriveServerCallsign()'s own comment.
                const callsign = deriveServerCallsign(row, airlineCode);
                if (!callsign) continue;
                if (isParked(callsign)) {
                    // A parked flight is only re-checked against in-memory SWIM/STDDS data (no ADS-B
                    // call). Unpark it for a new leg, or once it's clearly off the field again.
                    // Prefers THIS row's own known scheduled departure_airport over whatever SWIM/
                    // STDDS currently reports as the live-feed origin -- CrewSync's own schedule is
                    // trustworthy immediately, where a fresh live-feed origin for a brand new leg
                    // may not arrive for a while (or ever, at a quieter airport). Without this, a
                    // callsign reused across same-day legs on the same tail (every one of Kyle's
                    // corporate flights -- see deriveServerCallsign()) could stay incorrectly
                    // "parked" from the previous leg for the entire duration of the next one.
                    if (inSwimWindow) {
                        swimRelevant.add(callsign);
                        // Every relevant callsign needs a key here even with no known depUTC (an
                        // empty Set), so tfms.js/tfdm.js's own _relevantCallsigns — derived from
                        // this map's keys — doesn't silently drop a callsign just because its
                        // departure airport's timezone wasn't resolvable; isExpectedDay() already
                        // treats an empty/missing time set as permissive for exactly this reason.
                        if (!swimDepTimes.has(callsign)) swimDepTimes.set(callsign, new Set());
                        if (depUTC) swimDepTimes.get(callsign).add(depUTC.getTime());
                        if (row.departure_airport) {
                            if (!swimOrigins.has(callsign)) swimOrigins.set(callsign, new Set());
                            swimOrigins.get(callsign).add(row.departure_airport);
                        }
                    }
                    const sw = swim.getSwimPosition(callsign);
                    unparkIfNewLeg(callsign, row.departure_airport || sw?.origin, depUTC ? depUTC.getTime() : null);
                    const hit = stdds.getGroundPosition(callsign) || sw;
                    // Same origin cross-check as /api/live-position's own parked-recovery branch
                    // (see its comment) -- this is the poller's copy of the identical unguarded
                    // call, and confirmed live as the actual, repeating source of the
                    // contamination: THIS branch runs every 15s regardless of any client request,
                    // so it kept re-confirming Republic's real TUL-LGA return flight as "airborne"
                    // under Sam's own RPA4605 row (origin LGA) and re-persisting its KTUL origin
                    // via logFlightEvent on every tick, long after the one-off fix to
                    // fetchLivePosition()'s own return paths.
                    if (isParked(callsign) && hit?.found && (hit.altFt ?? 0) > 2000 && matchesExpectedOrigin(hit, row.departure_airport)) {
                        unpark(callsign);
                        markAirborne(callsign);
                    }
                    continue;
                }
                if (inSwimWindow) {
                    swimRelevant.add(callsign);
                    if (!swimDepTimes.has(callsign)) swimDepTimes.set(callsign, new Set());
                    if (depUTC) swimDepTimes.get(callsign).add(depUTC.getTime());
                    if (row.departure_airport) {
                        if (!swimOrigins.has(callsign)) swimOrigins.set(callsign, new Set());
                        swimOrigins.get(callsign).add(row.departure_airport);
                    }
                }
                if (!inAdsbWindow || polled.has(callsign)) continue;
                polled.add(callsign);
                toPoll.push({ callsign, row });
            }
            // NetJets manual-tracking: merge in whoever's currently on-duty with a tour tail set.
            // These have no scheduled departure_time at all (the whole point -- nothing's logged
            // ahead of time), so they're kept out of the main query/loop above entirely and
            // layered in here instead, right before the one call site that actually sets
            // relevance -- merging anywhere else would risk the per-row loop's scheduled-flight
            // assumptions (unparkIfNewLeg/matchesExpectedOrigin using a known departure_airport,
            // which isn't meaningful for a tour that's already past its first leg). An empty
            // swimDepTimes entry is deliberately permissive (see that Map's own header comment
            // above) -- there's no "day" to check a NetJets leg against either.
            let onDutyNetjets = [];
            try {
                onDutyNetjets = await new Promise(resolve => _getOnDutyNetjetsPilots(db, now.toISOString().slice(0, 10), resolve));
            } catch (_) {}
            for (const nj of onDutyNetjets) {
                swimRelevant.add(nj.callsign);
                if (nj.tailCallsign) { // international legs, see _pollNetjetsLegCreation
                    swimRelevant.add(nj.tailCallsign);
                    if (!swimDepTimes.has(nj.tailCallsign)) swimDepTimes.set(nj.tailCallsign, new Set());
                }
                if (!swimDepTimes.has(nj.callsign)) swimDepTimes.set(nj.callsign, new Set());
                if (!polled.has(nj.callsign)) {
                    polled.add(nj.callsign);
                    njToPoll.push(nj.callsign);
                }
            }
            // Wider swimRelevant set, refreshed every 15s — SWIM only needs to retain state for
            // these, not every callsign nationwide. Deliberately NOT the same set `polled` drives
            // (see ADSB_LOOKAHEAD_MS/SWIM_LOOKAHEAD_MS above).
            swim.setRelevantCallsigns(swimRelevant);
            stdds.setRelevantCallsigns(swimRelevant);
            // tfms.js/tfdm.js get the richer Map (callsign -> known departure times) so they can
            // reject a different calendar day's recurrence of the same flight number — see
            // swimDepTimes's own header comment above for why swim.js/stdds.js don't need this.
            tfms.setRelevantCallsigns(swimDepTimes);
            tfdm.setRelevantCallsigns(swimDepTimes);
            // tfms.js-only: real per-leg origin check for its estimated/airline times cache — see
            // swimOrigins's own header comment above for why this isn't shared with tfdm.js (its
            // existing per-message origin/dest reset already covers its own exposure to this bug).
            tfms.setRelevantOrigins(swimOrigins);
            // Lookups come after the filters are set. Until then every feed parses all of its
            // nationwide traffic, and one slow ADS-B lookup at a time held that open for minutes
            // after each restart, pinning the CPU.
            for (const { callsign, row } of toPoll) {
                const depUnixSec = row.departure_time ? Math.floor(new Date(row.departure_time).getTime() / 1000) : null;
                try {
                    // fetchLivePosition() (not fetchAdsbPosition() directly) -- checks STDDS/SWIM
                    // first and only falls through to a real ADS-B HTTP call when neither already
                    // has this flight. Most of CrewSync's traffic is domestic and SWIM-covered now
                    // (widened relevance window + always-watched trail, both added earlier today),
                    // so calling ADS-B unconditionally here was a real, avoidable cost: a redundant
                    // rate-limited third-party HTTP request every 15s per active flight, AND a risk
                    // of this cache write clobbering a fresher SWIM-sourced _liveCache entry with a
                    // stale ADS-B one for up to LIVE_TTL. processPositionUpdate() is a no-op for a
                    // SWIM/STDDS-sourced result (no .hex), same as before for those sources.
                    // Passes this row's own known scheduled departure airport so a same-day
                    // reused flight number's opposite-direction/return leg (see
                    // fetchLivePosition()'s own matchesExpectedOrigin() comment) never gets
                    // written into the shared _liveCache in the first place -- confirmed live as
                    // the actual source of the contamination on Sam's RPA4605: this poller's own
                    // unguarded write cached the wrong leg's real position well before any client
                    // ever polled for it.
                    const data = await fetchLivePosition(callsign, row.departure_airport, Date.parse(row.arrival_time || '') || null, row.arrival_airport);
                    processPositionUpdate(data, depUnixSec);
                    // Update the live cache so the next client poll gets pre-built data (never a
                    // leg-specific "not this leg" answer -- see /api/live-position's own write)
                    if (!data?.notThisLeg) _liveCache[callsign] = { ts: Date.now(), data };
                    if (data.found && !data.parked) console.log(`Poller: ${callsign} ${data.onGround ? (data.speedKts > 5 ? 'taxiing' : 'ground') : `${data.altFt ? Math.round(data.altFt) + 'ft' : 'airborne'}`} trail=${_posTrail[data.hex]?.length ?? 0}pts${data.source ? ` [${data.source}]` : ''}`);
                } catch (_) {} // flight not yet airborne or no source available
            }
            for (const callsign of njToPoll) {
                try {
                    const data = await fetchLivePosition(callsign); // answers for the leg being flown, see fetchLivePosition()
                    processPositionUpdate(data);
                    if (!data?.notThisLeg) _liveCache[callsign] = { ts: Date.now(), data };
                } catch (_) {}
            }
            // Not until the feed leg stores are restored from feed-cache.db (a second or two after a
            // restart): a pass on half-loaded legs could hide or cancel legs it just can't see yet.
            if (onDutyNetjets.length && tfms.legsReady() && tfdm.legsReady()) {
                try { await _pollNetjetsLegCreation(db, onDutyNetjets); } catch (e) { console.error('[NetJets] leg-creation poll failed:', e.message); }
            }
        }
    );
}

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
const { computeWrappedStats, percentiles: wrappedPercentiles, crossings: wrappedCrossings } = require('./wrapped-stats.js');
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
require('./routes/pilots')(app, { getDB, _resolvePilotToken, _canViewPilot, getParserForPilot, requireCanViewPilot, _airportCities, upload, _handlePilotUpload, norm3Airport, cleanText, cleanAirport, _computeSeamWindow, ejaFlightNumber, _closeOutTourLegs, generateToken, requireAdmin, syncPilotICS, requireKyle, isSchedaeroUrl, fetchSchedaeroMonth, importSchedaeroEvents, getSchedaeroCreds });
require('./routes/social')(app, { getDB, _resolvePilotToken, _getFriendsData, VIEWER_PENDING_LIMIT, _unhideFromEachOther, _notifyPilot, pushToAll, requireKyle, getSchedaeroCreds, isSchedaeroUrl, saveSchedaeroCreds, requireSettingsAccess, _resolveIntelAuthor, WRAPPED_OPENS, WRAPPED_PREVIEW, _wrappedAll, wrappedCrossings, _wrappedHelpers, _airportCities, wrappedPercentiles, _shareLinkOwner, _shareLinkJson, cleanText, SHARE_LINK_LIMIT, generateToken, logEvent });
require('./routes/admin')(app, { getDB, _resolvePilotToken, _getFriendsData, _unhideFromEachOther, _notifyPilot, express, _stuckDueSnapshot, tfms, netjets, _getOnDutyNetjetsPilots, tfdm, _liveCache, rosterPwOk, ROSTER_COOKIE, rosterAuth, cleanText, generateToken, rosterCookieOk, path, ejaFlightNumber, norm3Airport, _tfmsLegCancelled, _tfmsLegArrived, _tfmsLegFlown, _lookupTzForAirport, resolveNetjetsLegsForDisplay, _tfmsOnlyFlownLegs, _collapseSameDepartureLegs, localTZToUTC, _njLegFor, _njLegDone, _njFlyingLeg, _njHiddenReason, PORT, escHtml, upload, requireAdmin, _netjetsTourStartServer, getSchedaeroStatus: () => _schedaeroStatus, swim, stdds, fs, _errorTimes });
require('./routes/live')(app, { express, _resolvePilotToken, getDB, _earlyLandings, sameAirport, isParked, parkedForLeg, _liveCache, tfms, tfdm, _everAirborneOrigin, _parkedOrigin, _njLegFor, NJ_CALLSIGN_RE, legOverFrom, _tfmsLegFlown, _everAirborneCallsigns, airborneForLeg, _njLegDone, _njFlyingLeg, _njLegGate, swim, unparkIfNewLeg, stdds, matchesExpectedOrigin, unpark, markAirborne, norm3Airport, ADSB_CACHE_TTL, LIVE_TTL, fetchLivePosition, _callsignToHex, _posTrail, _flightState, processPositionUpdate, _trailSeedPromise, _swimTrailBackfilled, fetchAdsbPosition, _airportCities, _aptCoords });
require('./routes/pages')(app, { path, sendAppHtml, DEMO_PILOTS, buildDemoSegments, getDB, cleanText, generateToken, cleanAirport });

// Start server
// Malformed JSON: log who sent it, since the default handler prints only a stack with no request
// details, and it sends that stack back to the caller. Token values are masked in the logged body.
app.use((err, req, res, next) => {
    if (err.type !== 'entity.parse.failed') return next(err);
    const body = String(err.body || '').slice(0, 200).replace(/(token"?\s*[:=]\s*"?)[^"&\s,}]+/gi, '$1***');
    console.error(`[bad-json] ${new Date().toISOString()} ${req.ip} ${req.method} ${req.path} ua=${String(req.get('user-agent') || '').slice(0, 80)} body=${JSON.stringify(body)}`);
    res.status(400).json({ error: 'Invalid JSON' });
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
    const now = new Date();
    const back  = parseInt(creds.monthsBack)  || 0;
    const ahead = parseInt(creds.monthsAhead) || 3;
    const pilot = await new Promise((resolve, reject) => {
        db.get('SELECT id FROM pilots WHERE pilot_key=?', ['kyle'], (err, row) => {
            if (err) return reject(err); resolve(row);
        });
    });
    if (!pilot) return;
    let totalAdded = 0;
    for (let i = -back; i < ahead; i++) {
        const d = new Date(now.getFullYear(), now.getMonth() + i, 1);
        try {
            const events = await fetchSchedaeroMonth(creds.cookie, creds.url, creds.apiToken, d.getMonth() + 1, d.getFullYear());
            totalAdded += await importSchedaeroEvents(db, pilot.id, events, d.getMonth() + 1, d.getFullYear());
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
    const { getFeedDepths } = require('./feed-queue');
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
    app,
    norm3Airport, sameAirport, aptKey,
    parseICS, parseRosterBusterICS, parseDeltaMiCrewICS, parseAmericanICS, parseSouthwestICS, parseECrewICS,
    parseCSV, parseVCS_skywest, parseCcScheduleText, parseSchedaeroData, autoDetectParser,
    normalizeTime, parseBlockToMinutes, formatICSDatetime, localTZToUTC, _reservesToBaseTime, ECREW_IATA_ALIASES,
    unparkIfNewLeg, parkedForLeg, airborneForLeg, isParked, markParked, unpark,
    _njDepartedMs, _tfmsLegFlown, _tfmsLegFlownNear, _tfmsLegCancelled, _tfmsPlanFor,
    _netjetsTailElsewhere, _netjetsUpcomingChain, _tfmsOnlyFlownLegs, _findExistingNetjetsLeg, _njChainStart,
    _njLegDone, _netjetsRowTimes, _njHiddenReason, _isLastLegRefile, _tfmsLegArrived, _tourStartDateForServer, _resolveRotationAtServer,
    state: { _parkedAt, _parkedOrigin, _parkedCallsigns, _everAirborneAt, _everAirborneOrigin, _everAirborneCallsigns },
};
