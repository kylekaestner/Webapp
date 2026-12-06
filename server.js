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

// ===== ICS & CSV Parsing Functions =====
function parseICS(text) {
    const events = [];
    const blocks = text.split(/BEGIN:VEVENT/gi).slice(1);
    
    for (const b of blocks) {
        const lines = b.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        
        const getLine = (prefix) => {
            const ln = lines.find(l => l.toUpperCase().startsWith(prefix));
            return ln ? ln.split(/:(.+)/)[1] || '' : '';
        };
        
        const rawDTSTART = lines.find(l => l.toUpperCase().startsWith('DTSTART')) || '';
        const isAllDay = /VALUE=DATE/i.test(rawDTSTART);
        const dtstart = rawDTSTART.split(/:(.+)/)[1] || '';
        const dtend = (lines.find(l => l.toUpperCase().startsWith('DTEND')) || '').split(/:(.+)/)[1] || '';
        const summary = getLine('SUMMARY') || '';
        const desc = getLine('DESCRIPTION') || '';

        if (/^HARD$/i.test(summary) || isAllDay) {
            const date = isAllDay ? dtstart : dtstart.substring(0, 8);
            const y = date.substring(0, 4), m = date.substring(4, 6), d = date.substring(6, 8);
            events.push({ type: 'hard', departureTime: `${y}-${m}-${d}T00:00:00` });
            continue;
        }

        if (/^AWAY$/i.test(summary)) {
            const arrival = (desc.match(/AWAY\s*-\s*(\w+)/i) || [])[1] || null;
            if (dtstart) {
                const isoStart = formatICSDatetime(dtstart);
                const isoEnd = dtend ? formatICSDatetime(dtend) : '';
                events.push({ type: 'away', departureTime: isoStart, arrivalTime: isoEnd, arrivalAirport: arrival });
            }
            continue;
        }

        const flightMatch = summary.match(/(?:✈️|\u2708)?\s*([A-Z0-9]{3,4})\s*(?:->|→|–|—|-|to)\s*([A-Z0-9]{3,4})/i);
        const tailMatch = desc.match(/Tail:\s*([A-Z0-9]+)/i);
        const tripMatch = desc.match(/Trip\s*[:#]?\s*(\d+)/i);
        const flightNumMatch = desc.match(/(?:Flight|Flt|FLT)\s*[:#]?\s*([A-Z]{2,3}\d{1,4})/i) || desc.match(/\b([A-Z]{2,3}\d{1,4})\b/i);

        if (flightMatch) {
            const dep = flightMatch[1];
            const arr = flightMatch[2];
            const isoStart = dtstart ? formatICSDatetime(dtstart) : '';
            const isoEnd = dtend ? formatICSDatetime(dtend) : '';
            events.push({
                type: 'flight',
                departureTime: isoStart,
                arrivalTime: isoEnd,
                departureAirport: dep,
                arrivalAirport: arr,
                tail: tailMatch ? tailMatch[1] : '',
                trip: tripMatch ? tripMatch[1] : '',
                flightNumber: (flightNumMatch && flightNumMatch[1] && !/^N/i.test(flightNumMatch[1])) ? flightNumMatch[1].toUpperCase() : ''
            });
        }
    }
    return events;
}

// Parser for RosterBuster ICS subscription format (Drew)
function parseRosterBusterICS(text) {
    const events = [];
    // Unfold RFC-5545 line continuations (CRLF + space/tab)
    const unfolded = text.replace(/\r?\n[ \t]/g, '');
    const blocks = unfolded.split(/BEGIN:VEVENT/gi).slice(1);

    for (const b of blocks) {
        const lines = b.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const getField = (prefix) => {
            const up = prefix.toUpperCase();
            const ln = lines.find(l => { const u = l.toUpperCase(); return u.startsWith(up + ':') || u.startsWith(up + ';'); });
            if (!ln) return '';
            const colonIdx = ln.indexOf(':');
            return colonIdx >= 0 ? ln.slice(colonIdx + 1).replace(/\\,/g, ',').trim() : '';
        };

        const summary  = getField('SUMMARY');
        const dtstart  = getField('DTSTART');
        const dtend    = getField('DTEND');
        const location = getField('LOCATION');
        const desc     = getField('DESCRIPTION');

        // 🛰 Long Call Reserve - LCR  (also covers Short Call / other "<Name> Reserve - XXX" labels)
        // Unlike eCrew's RESR/RAP, DTSTART/DTEND here ARE the actual on-call window — they match
        // the LOCATION's own "(1100Z-0300Z)" window exactly, so no DESCRIPTION leg parsing needed.
        const resM = summary.match(/🛰.*-\s*([A-Z]{2,6})\s*$/);
        if (resM) {
            const resDep = dtstart ? formatICSDatetime(dtstart) : null;
            const resArr = dtend ? formatICSDatetime(dtend) : null;
            if (resDep) {
                const aptM = location.match(/\)\s*([A-Z]{3})\s*$/);
                const apt  = aptM ? aptM[1].toUpperCase() : '';
                events.push({
                    type: 'reserve', departureTime: resDep, arrivalTime: resArr,
                    departureAirport: apt, arrivalAirport: apt,
                    flightNumber: resM[1].toUpperCase(), tail: '', trip: null, dh: false, blockMinutes: null
                });
            }
            continue;
        }

        // ✈️ STL - ORD  or  ➡️ (DH) ORD - FAR
        const flightM = summary.match(/✈️\s*([A-Z]{3})\s*-\s*([A-Z]{3})/);
        const dhM     = summary.match(/➡️\s*\(DH\)\s*([A-Z]{3})\s*-\s*([A-Z]{3})/);
        const match   = flightM || dhM;
        if (!match) continue;

        const dep  = match[1].toUpperCase();
        const arr  = match[2].toUpperCase();
        const isDH = !!dhM;

        const depTime = dtstart ? formatICSDatetime(dtstart) : null;
        const arrTime = dtend   ? formatICSDatetime(dtend)   : null;
        if (!depTime || !arrTime) continue;

        // Flight number: last space-separated token after the closing paren in LOCATION
        // e.g. "(2010Z-2148Z) G74536"  or  "(2125Z-2341Z) UA5618"
        const flightNumM = location.match(/\)\s+([A-Z0-9]{3,7})\s*$/i);
        // Some feed rows end in Z ("G74519Z"), which can't become a callsign, so the leg never tracks.
        const flightNumber = flightNumM ? flightNumM[1].toUpperCase().replace(/(\d)Z$/, '$1') : '';

        // Aircraft type: first token after local time parens in DESCRIPTION (skip for DH)
        // e.g. "(1510L-1648L) CR7 cockpit ..."
        const acM = !isDH && desc.match(/\(\d{4}L-\d{4}L\)\s+([A-Z0-9]{2,4})\b/i);
        const tail = acM ? acM[1].toUpperCase() : '';

        events.push({ type: 'flight', departureTime: depTime, arrivalTime: arrTime,
            departureAirport: dep, arrivalAirport: arr, flightNumber, tail, trip: null, dh: isDH });
    }

    // Sort by departure time, then assign trip numbers.
    // A new trip starts when departing the home base on a different day — same-day
    // returns (turns) don't end the trip. Reserve blocks stand alone (trip stays null)
    // and are skipped entirely here — otherwise a reserve day between two flight trips
    // would consume a trip-number increment and shift every subsequent trip's number.
    events.sort((a, b) => (a.departureTime || '').localeCompare(b.departureTime || ''));
    let tripNum = 1;
    let lastFlightDay = null;
    for (let i = 0; i < events.length; i++) {
        if (events[i].type === 'reserve') continue;
        if (lastFlightDay !== null && events[i].departureAirport === 'STL') {
            const thisDay = (events[i].departureTime || '').substring(0, 10);
            if (thisDay !== lastFlightDay) tripNum++;
        }
        events[i].trip = String(tripNum);
        lastFlightDay = (events[i].departureTime || '').substring(0, 10);
    }

    return events;
}

// ===== Delta Air Lines "MiCrew" ICS Parser =====
// Each VEVENT is an entire multi-day trip/pairing, not a single flight leg -- confirmed via
// X-APPLE-CREATOR-IDENTITY:com.delta.micrew.prod on a real published calendar. The leg-by-leg
// itinerary lives as free text inside DESCRIPTION, formatted like:
//   Rpt- 1020 01JUL
//   DL673       ATL-LAX     11:15-12:53   3NE
//   LAYOVER   16:37/LAX
//   ...
//   Rpt- 0600 02JUL
//   DL482       LAX-JAX     07:01-15:25   3NE
//   DL482       JAX-MCO     16:26-17:18   3NE
// Deadhead legs are prefixed "D " (single) or "DD " (double) before the flight number --
// note the regex requires mandatory whitespace after the D/DD so it can't accidentally eat
// the leading "D" of "DL" on a normal (non-deadhead) leg; verified against real examples of
// both before shipping. Times are already local to each leg's own departure/arrival airport,
// matching CrewSync's local-time storage convention directly -- no timezone conversion needed.
//
// Non-flying days use short codes (SUMMARY like "XX", "PVAC", "IOE") whose real meaning is
// the LAST line of DESCRIPTION (e.g. "RESERVE DAY OFF", "PRIMARY VACATION DAY", "INITIAL
// OPERATING EXPERIENCE"). Classified by keyword match on that text rather than the cryptic
// code, since the codes aren't documented anywhere accessible and vary a lot (payroll
// adjustments, personal drops, sim periods, etc.). Only vacation/training map to a CrewSync
// segment type; everything else is skipped entirely -- notably including "RESERVE DAY OFF"
// and "RESERVE GOLDEN OFF DAY", which are days OFF from reserve, not on-call. Actual on-call
// reserve days were NOT present in the one real feed this was built against and deliberately
// weren't guessed at -- see CLAUDE.md for what to check before adding that.
function parseDeltaMiCrewICS(text) {
    const events = [];
    const unfolded = text.replace(/\r?\n[ \t]/g, '');
    const blocks = unfolded.split(/BEGIN:VEVENT/gi).slice(1);

    const MONTH_ABBR = { JAN:1, FEB:2, MAR:3, APR:4, MAY:5, JUN:6, JUL:7, AUG:8, SEP:9, OCT:10, NOV:11, DEC:12 };
    const RPT_LINE_RE = /^Rpt-\s*(\d{4})\s+(\d{2})([A-Z]{3})/;
    const HAS_RPT_RE  = /Rpt-\s*\d{4}\s+\d{2}[A-Z]{3}/;
    // Leg-line prefixes seen so far: "D"/"DD" = deadhead on a Delta-numbered flight; "O" =
    // deadhead riding another operator's metal (e.g. "O OO3921" on a SkyWest/Delta Connection
    // leg to reposition — confirmed DH since Delta pilots never crew regional-partner aircraft).
    // "I" = seen on every leg of an entire real multi-day pairing (not an isolated repositioning
    // leg), so it is NOT treated as deadhead here — likely an instructor/IOE-support marker, but
    // unconfirmed. Mandatory whitespace after the prefix keeps it from matching the leading
    // letter of an unprefixed operating-carrier code (e.g. plain "OO3921").
    // Trailing equipment code is optional: a handful of real legs (e.g. an int'l DL156 JFK-ACC)
    // have no equipment field at all — requiring one there silently dropped the whole leg.
    const LEG_RE = /^(?:(DD|D|O|I)\s+)?([A-Z]{2})(\d{2,5})\s+([A-Z]{3})-([A-Z]{3})\s+(\d{2}):(\d{2})-(\d{2}):(\d{2})(?:\s+(\S+))?/;
    // "G 0000  HPN-JFK  14:20-16:20" -- ground transport between a pairing's airports. Unlike
    // D/O/I, "G" isn't a prefix in front of a real carrier code: "0000" is a placeholder flight
    // number standing in for "no flight," so this needs its own pattern rather than fitting LEG_RE.
    const GROUND_RE = /^G\s+0+\s+([A-Z]{3})-([A-Z]{3})\s+(\d{2}):(\d{2})-(\d{2}):(\d{2})/;
    const pad = n => String(n).padStart(2, '0');

    for (const b of blocks) {
        const lines = b.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const getField = (prefix) => {
            const up = prefix.toUpperCase();
            const ln = lines.find(l => { const u = l.toUpperCase(); return u.startsWith(up + ':') || u.startsWith(up + ';'); });
            if (!ln) return '';
            const ci = ln.indexOf(':');
            return ci >= 0 ? ln.slice(ci + 1).replace(/\\,/g, ',').replace(/\\n/g, '\n') : '';
        };

        const summary     = getField('SUMMARY');
        const description = getField('DESCRIPTION');
        const dtstartRaw  = lines.find(l => /^DTSTART/i.test(l)) || '';
        if (!dtstartRaw) continue;
        const dtstartVal = dtstartRaw.split(':').slice(1).join(':'); // YYYYMMDDTHHMMSS
        if (!/^\d{8}/.test(dtstartVal)) continue;
        const eventYear = parseInt(dtstartVal.slice(0, 4), 10);

        if (HAS_RPT_RE.test(description)) {
            const descLines = description.split('\n').map(l => l.trim());
            const tripId = (summary.match(/^\S+/) || [null])[0];
            let curDate = null;   // { y, m, d } -- advances across report days and legs
            let prevMonth = null;

            for (const line of descLines) {
                const rptM = line.match(RPT_LINE_RE);
                if (rptM) {
                    const day = parseInt(rptM[2], 10);
                    const mon = MONTH_ABBR[rptM[3]];
                    if (!mon) continue;
                    let year = eventYear;
                    if (prevMonth !== null && mon < prevMonth) year++; // trip spans New Year's
                    curDate = { y: year, m: mon, d: day };
                    prevMonth = mon;
                    continue;
                }
                // Compute the leg's date range, rolling curDate forward across midnight --
                // shared by both the ground and flight branches below.
                const computeDates = (depHH, depMM, arrHH, arrMM) => {
                    const depDateStr = `${curDate.y}-${pad(curDate.m)}-${pad(curDate.d)}`;
                    const depMin = parseInt(depHH, 10) * 60 + parseInt(depMM, 10);
                    const arrMin = parseInt(arrHH, 10) * 60 + parseInt(arrMM, 10);
                    let arrDate = curDate;
                    if (arrMin < depMin) {
                        const d = new Date(Date.UTC(curDate.y, curDate.m - 1, curDate.d + 1));
                        arrDate = { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
                    }
                    const arrDateStr = `${arrDate.y}-${pad(arrDate.m)}-${pad(arrDate.d)}`;
                    return { depDateStr, arrDateStr, arrDate };
                };

                // Real block time via each airport's own IANA timezone (_aptTimezone, built at
                // module load from the airport DB) -- NOT a naive diff of the stored local-time
                // strings, which would be wrong for any leg that crosses timezones (the frontend's
                // fallback calcBlockMins() only does that naive diff for non-manual segments, so a
                // parser that leaves blockMinutes null is implicitly relying on same-timezone legs
                // only, which is false for most of Delta's network).
                const computeBlockMinutes = (depD, depHH, depMM, depApt, arrD, arrHH, arrMM, arrApt) => {
                    const depTZ = _aptTimezone[depApt];
                    const arrTZ = _aptTimezone[arrApt];
                    if (!depTZ || !arrTZ) return null;
                    try {
                        const depUTC = localTZToUTC(`${depD.y}${pad(depD.m)}${pad(depD.d)}T${depHH}${depMM}00`, depTZ);
                        const arrUTC = localTZToUTC(`${arrD.y}${pad(arrD.m)}${pad(arrD.d)}T${arrHH}${arrMM}00`, arrTZ);
                        const mins = Math.round((new Date(arrUTC) - new Date(depUTC)) / 60000);
                        return mins > 0 ? mins : null;
                    } catch (e) { return null; }
                };

                const groundM = line.match(GROUND_RE);
                if (groundM && curDate) {
                    const [, dep, arr, depHH, depMM, arrHH, arrMM] = groundM;
                    const { depDateStr, arrDateStr, arrDate } = computeDates(depHH, depMM, arrHH, arrMM);
                    events.push({
                        type: 'ground',
                        departureTime: `${depDateStr}T${depHH}:${depMM}:00`,
                        arrivalTime:   `${arrDateStr}T${arrHH}:${arrMM}:00`,
                        departureAirport: dep, arrivalAirport: arr,
                        flightNumber: 'GRND', tail: '', trip: tripId, dh: false, blockMinutes: null,
                    });
                    curDate = arrDate;
                    continue;
                }

                const legM = line.match(LEG_RE);
                if (!legM || !curDate) continue;
                const [, dhFlag, carrier, fltNum, dep, arr, depHH, depMM, arrHH, arrMM, equip] = legM;
                const isDH = dhFlag === 'D' || dhFlag === 'DD' || dhFlag === 'O';
                const depDateForBlock = curDate;
                const { depDateStr, arrDateStr, arrDate } = computeDates(depHH, depMM, arrHH, arrMM);

                events.push({
                    type: 'flight',
                    departureTime: `${depDateStr}T${depHH}:${depMM}:00`,
                    arrivalTime:   `${arrDateStr}T${arrHH}:${arrMM}:00`,
                    departureAirport: dep, arrivalAirport: arr,
                    flightNumber: `${carrier}${fltNum}`,
                    tail: equip ? equip.toUpperCase() : '',
                    trip: tripId, dh: isDH,
                    blockMinutes: computeBlockMinutes(depDateForBlock, depHH, depMM, dep, arrDate, arrHH, arrMM, arr),
                });

                curDate = arrDate; // next leg under the same Rpt- continues from here
            }
            continue;
        }

        const dtendRaw = lines.find(l => /^DTEND/i.test(l)) || '';
        const dtendVal = dtendRaw.split(':').slice(1).join(':');

        // Reserve on-call window: SUMMARY "LC" (Pilot Long Call) / "SC" (Short Call), each
        // with a real DTSTART/DTEND window (not the full-day pattern below) that directly IS
        // the on-call period -- confirmed against a real feed where every LC block is followed,
        // starting the very next minute, by a "Pilot ... Rest" marker once the window lapses.
        // No airport is given here; the upload/sync handler fills departure/arrival from the
        // pilot's base (same fallback the VCS parser's bare "RE" reserve blocks already use).
        if (summary === 'LC' || summary === 'SC') {
            const toLocalIso = v => `${v.slice(0,4)}-${v.slice(4,6)}-${v.slice(6,8)}T${v.slice(9,11)||'00'}:${v.slice(11,13)||'00'}:${v.slice(13,15)||'00'}`;
            events.push({
                type: 'reserve',
                departureTime: toLocalIso(dtstartVal),
                arrivalTime: /^\d{8}/.test(dtendVal) ? toLocalIso(dtendVal) : null,
                departureAirport: '', arrivalAirport: '',
                flightNumber: summary, tail: '', trip: null, dh: false, blockMinutes: null,
                windowTz: dtstartRaw.match(/TZID=([^:;]+)/i)?.[1] || (/Z$/i.test(dtstartVal) ? 'UTC' : null),
            });
            continue;
        }

        // Non-flying day -- classify by the last meaningful line of DESCRIPTION.
        const descLines2 = description.split('\n').map(l => l.trim()).filter(Boolean);
        const label = (descLines2[descLines2.length - 1] || '').toUpperCase();
        if (!label) continue;

        // These full-day markers have no TZID and a "prev-day 23:00 to this-day 22:59" boundary --
        // DTEND's date is the nominal calendar day the marker applies to.
        const dateSrc = /^\d{8}/.test(dtendVal) ? dtendVal : dtstartVal;
        const y = dateSrc.slice(0, 4), m = dateSrc.slice(4, 6), d = dateSrc.slice(6, 8);
        const isoDate = `${y}-${m}-${d}T00:00:00`;

        if (/VACATION/.test(label)) {
            events.push({ type: 'vacation', departureTime: isoDate });
        } else if (/TRAINING|SIMULATOR|OPERATING EXPERIENCE/.test(label)) {
            events.push({ type: 'training', departureTime: isoDate });
        }
        // else: skip -- sick, pay adjustments, reserve-day-off/rest markers, misc admin codes
    }

    return events;
}

// American Airlines "MobileCCI" ICS parser -- parser_type: 'ics_american'
// Added 2026-10-01, built against one real pilot's export. Much simpler shape than the Delta/
// RosterBuster/eCrew formats: one VEVENT per flight LEG (not a whole pairing), plus separate
// "Layover-*" VEVENTs that are purely informational (CrewSync already computes layovers itself
// via buildGroundPeriods/inferAwayLayovers, so these are skipped rather than stored).
//   UID:FLT-1791211500@mobilecci
//   DTSTART:20261005T104500          <- already LOCAL departure-airport time, no Z/TZID
//   DTEND:20261005T130500            <- already LOCAL arrival-airport time
//   SUMMARY:FLT 478
//   DESCRIPTION:SEQ#: 10195\nFlight#: 478\nStations: PHL→PHX\nLocal Time: ...\nUTC Time: ...
// Confirmed DTSTART/DTEND are local (not UTC) by checking they match DESCRIPTION's "Local Time"
// field exactly, not "UTC Time" -- e.g. DTSTART 104500 matches "Local Time: ... 10:45", while
// "UTC Time" for the same leg says 14:45. This means no timezone conversion is needed, same as
// the Delta MiCrew parser.
//
// Not seen in the one feed this was built against, so NOT handled -- don't guess, get a real
// example first (same reasoning as the Delta parser's original reserve deferral):
//   - Deadhead legs (no example had one; unclear what SUMMARY/DESCRIPTION marks it)
//   - Reserve/on-call days
//   - Vacation, training, sick, or any other non-flying day marker
//   - Equipment/tail number (DESCRIPTION never includes one in this feed)
// Returns { events, warnings } -- warnings flags anything this parser doesn't yet recognize
// (new UID prefix, or a "FLT-" event whose shape doesn't match what's expected) so a pilot
// hitting a schedule type this was never built against surfaces instead of silently vanishing.
// See pilots.parser_warnings (db.js) and the admin panel for where these end up.
function parseAmericanICS(text) {
    const events = [];
    const warnings = [];
    const unfolded = text.replace(/\r?\n[ \t]/g, '');
    const blocks = unfolded.split(/BEGIN:VEVENT/gi).slice(1);

    const toLocalIso = v => `${v.slice(0,4)}-${v.slice(4,6)}-${v.slice(6,8)}T${v.slice(9,11)}:${v.slice(11,13)}:${v.slice(13,15) || '00'}`;

    for (const b of blocks) {
        const lines = b.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const getField = (prefix) => {
            const up = prefix.toUpperCase();
            const ln = lines.find(l => { const u = l.toUpperCase(); return u.startsWith(up + ':') || u.startsWith(up + ';'); });
            if (!ln) return '';
            const ci = ln.indexOf(':');
            return ci >= 0 ? ln.slice(ci + 1).replace(/\\,/g, ',').replace(/\\n/g, '\n') : '';
        };

        const uid = getField('UID');
        if (!uid) continue;
        if (uid.startsWith('Layover-')) continue; // known-benign, not a flight
        if (!uid.startsWith('FLT-')) {
            warnings.push(`Unrecognized event type (UID "${uid}") -- not a known FLT-/Layover- event.`);
            continue;
        }

        const dtstartRaw = lines.find(l => /^DTSTART/i.test(l)) || '';
        const dtendRaw   = lines.find(l => /^DTEND/i.test(l)) || '';
        const dtstartVal = dtstartRaw.split(':').slice(1).join(':');
        const dtendVal   = dtendRaw.split(':').slice(1).join(':');
        if (!/^\d{8}T\d{6}/.test(dtstartVal) || !/^\d{8}T\d{6}/.test(dtendVal)) {
            warnings.push(`Flight event "${uid}" has an unrecognized DTSTART/DTEND format.`);
            continue;
        }

        const description = getField('DESCRIPTION');
        const seqM = description.match(/SEQ#:\s*(\S+)/i);
        const fltM = description.match(/Flight#:\s*(\S+)/i);
        const stnM = description.match(/Stations:\s*([A-Z]{3}).*?([A-Z]{3})/i);
        if (!fltM || !stnM) {
            warnings.push(`Flight event "${uid}" (${dtstartVal.slice(0,8)}) didn't match the expected Flight#/Stations format -- schedule may be incomplete.`);
            continue;
        }

        const depApt = stnM[1].toUpperCase();
        const arrApt = stnM[2].toUpperCase();
        // Real block time via each airport's own IANA timezone -- dtstartVal/dtendVal are
        // already "YYYYMMDDTHHMMSS", exactly what localTZToUTC expects, so no reformatting
        // needed. A naive diff of the stored local-time strings (what the frontend's fallback
        // does for any segment with blockMinutes left null) would be wrong for any leg that
        // changes timezone, which is most of this feed (PHL based, flies transcontinental).
        let blockMinutes = null;
        const depTZ = _aptTimezone[depApt], arrTZ = _aptTimezone[arrApt];
        if (depTZ && arrTZ) {
            try {
                const depUTC = localTZToUTC(dtstartVal, depTZ);
                const arrUTC = localTZToUTC(dtendVal, arrTZ);
                const mins = Math.round((new Date(arrUTC) - new Date(depUTC)) / 60000);
                blockMinutes = mins > 0 ? mins : null;
            } catch (e) { /* leave null */ }
        }

        events.push({
            type: 'flight',
            departureTime: toLocalIso(dtstartVal),
            arrivalTime:   toLocalIso(dtendVal),
            departureAirport: depApt,
            arrivalAirport:   arrApt,
            flightNumber: `AA${fltM[1]}`,
            tail: '',
            trip: seqM ? seqM[1] : null,
            dh: false,
            blockMinutes,
        });
    }

    return { events, warnings };
}

// Southwest Airlines "CrewHub BYO" ICS parser -- parser_type: 'ics_southwest'
// Added 2026-10-01, built against one real pilot's export (PRODID: Apple's own, but
// X-APPLE-CREATOR-IDENTITY: com.swalife.crewhub and the DESCRIPTION footer "Synced from
// CrewHub BYO" confirm the source). Structurally like the Delta MiCrew parser -- each VEVENT
// is a whole multi-day trip, not one leg -- but with two differences that matter:
//   1. LOCATION gives the trip number directly ("Trip: DA9X"), no need to pull it from SUMMARY.
//   2. Every leg's dep/arr time carries its OWN timezone abbreviation (CDT/EDT/MDT/...),
//      unlike Delta's bare "HH:MM-HH:MM" with no zone marker. Since Southwest's trips routinely
//      cross multiple zones per leg (e.g. CDT->EDT on a single hop), naive "did the clock go
//      backwards" rollover detection (fine for Delta, where adjacent legs are closer in zone)
//      isn't reliable here -- this parser instead converts each endpoint to real UTC using a
//      fixed abbreviation->offset table (the abbreviation itself already encodes DST, so no
//      IANA/date-math lookup is needed) and compares in UTC to decide if a leg's arrival lands
//      on the next calendar day, then re-localizes to the arrival airport's own date for the
//      next leg's baseline. The times stored are still the given local HH:MM values directly
//      (CrewSync's convention), never the UTC-converted ones -- UTC is only an intermediate
//      used to get the DATE right.
//
// DESCRIPTION shape (unfolded, \n-joined):
//   LOCAL
//   Mon Oct 19
//   Report 06:20 CDT
//   3617 DAL 07:20 CDT   DCA 11:10 EDT
//   1513 DCA 11:50 EDT   MSY 13:40 CDT
//   Duty 7:50 Block 5:40 Credit 6.70
//   Layover 15hr 25m
//   New Orleans Marriott Downtown
//   (504) 581-1000
//   ...
//   Totals: Duty 21:45 Block 15:30 Credit 20.30
//
// DTSTART;VALUE=DATE / DTEND;VALUE=DATE give the trip's overall start/end calendar date
// directly (no time component) -- used as the real anchor for the first day header, removing
// the year-guessing Delta's parser needs (though month-rollover tracking across a long trip
// is kept for safety, same pattern as Delta).
//
// "RPRT TPA 06:30 EDT   TPA 06:30 EDT" and similar same-airport zero-movement rows (seen once,
// alongside a real report-time marker) are skipped: the leading token isn't a real flight
// number (non-numeric), and a numeric-only check on it is enough to filter these out without
// a same-airport special case. A row with blank times (e.g. "4202 MCO  EDT   MCO  EDT",
// immediately followed by a second "4202" row with real times -- apparently an equipment-swap
// artifact) is skipped automatically since the regex requires real HH:MM digits at both ends.
//
// Deadhead detection was NOT built. The per-duty-day summary line sometimes carries a trailing
// letter (D/P/M/A, e.g. "Credit 7.68  D"), and "D" plausibly means deadhead, but it's attached
// to the WHOLE day's duty period (which can span several legs), not to one specific leg --
// marking every leg that day as DH would likely be wrong as often as right. Don't guess here;
// wait for a real example that disambiguates which leg within a "D" day is the deadhead.
//
// GDO ("Guaranteed Day Off") is its own single-day VEVENT (LOCATION:GDO, not "Trip:...") with
// no flight legs. Skipped entirely, same as Delta's "RESERVE DAY OFF" -- the day defaults to
// off via the absence of any segment, no need to store anything.
// Returns { events, warnings } -- warnings flags anything this parser doesn't yet recognize
// (a non-Trip/GDO event type, an unrecognized timezone abbreviation, or a line that looks like
// it's trying to be a flight leg but doesn't match the expected shape) so a pilot hitting a
// schedule type this was never built against surfaces instead of silently vanishing. See
// pilots.parser_warnings (db.js) and the admin panel for where these end up.
function parseSouthwestICS(text) {
    const events = [];
    const warnings = [];
    const unfolded = text.replace(/\r?\n[ \t]/g, '');
    const blocks = unfolded.split(/BEGIN:VEVENT/gi).slice(1);

    const MONTH_ABBR = { JAN:1, FEB:2, MAR:3, APR:4, MAY:5, JUN:6, JUL:7, AUG:8, SEP:9, OCT:10, NOV:11, DEC:12 };
    const DAY_HEADER_RE = /^[A-Za-z]{3}\.?\s+([A-Za-z]{3})\.?\s+(\d{1,2})\b/;
    const LEG_RE = /^(\S+)\s+([A-Z]{3})\s+(\d{2}):(\d{2})\s+([A-Z]{2,4})\s+([A-Z]{3})\s+(\d{2}):(\d{2})\s+([A-Z]{2,4})\s*$/;
    const TZ_OFFSET = { EST:-5, EDT:-4, CST:-6, CDT:-5, MST:-7, MDT:-6, PST:-8, PDT:-7, AKST:-9, AKDT:-8, HST:-10, AST:-4, ADT:-3 };
    const pad = n => String(n).padStart(2, '0');

    for (const b of blocks) {
        const lines = b.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const getField = (prefix) => {
            const up = prefix.toUpperCase();
            const ln = lines.find(l => { const u = l.toUpperCase(); return u.startsWith(up + ':') || u.startsWith(up + ';'); });
            if (!ln) return '';
            const ci = ln.indexOf(':');
            return ci >= 0 ? ln.slice(ci + 1).replace(/\\,/g, ',').replace(/\\n/g, '\n') : '';
        };

        const location = getField('LOCATION');
        if (!location) continue;
        if (location.toUpperCase() === 'GDO') continue; // known-benign, no segment needed
        if (!/^Trip:/i.test(location)) {
            warnings.push(`Unrecognized schedule entry type (LOCATION "${location}") -- not a known Trip:/GDO event.`);
            continue;
        }

        const tripId = location.replace(/^Trip:\s*/i, '').trim();
        const description = getField('DESCRIPTION');
        const dtstartVal = getField('DTSTART'); // VALUE=DATE -> plain YYYYMMDD
        if (!/^\d{8}/.test(dtstartVal)) {
            warnings.push(`Trip "${tripId}" has an unrecognized DTSTART format.`);
            continue;
        }

        let curDate = { y: parseInt(dtstartVal.slice(0,4),10), m: parseInt(dtstartVal.slice(4,6),10), d: parseInt(dtstartVal.slice(6,8),10) };
        let prevMonth = null;

        const descLines = description.split('\n').map(l => l.trim());
        for (const line of descLines) {
            const hdrM = line.match(DAY_HEADER_RE);
            if (hdrM) {
                const mon = MONTH_ABBR[hdrM[1].toUpperCase()];
                const day = parseInt(hdrM[2], 10);
                if (!mon) continue;
                let year = curDate.y;
                if (prevMonth !== null && mon < prevMonth) year++; // trip spans New Year's
                curDate = { y: year, m: mon, d: day };
                prevMonth = mon;
                continue;
            }

            const legM = line.match(LEG_RE);
            if (!legM) {
                // Flag lines that look like they're trying to be a flight leg (start with a
                // flight-number-like token) but don't match the expected shape -- real non-leg
                // lines (Report/Duty/Totals/Layover/hotel/phone) never start this way.
                const firstTok = line.split(/\s+/)[0] || '';
                if (/^\d+$/.test(firstTok) || firstTok === 'RPRT') {
                    warnings.push(`Trip "${tripId}": line looked like a flight leg but didn't match the expected format: "${line}"`);
                }
                continue;
            }
            const [, fltRaw, dep, depHH, depMM, depTz, arr, arrHH, arrMM, arrTz] = legM;
            if (!/^\d+$/.test(fltRaw)) continue; // skips "RPRT ..." show-time pseudo-legs
            if (dep === arr) continue;           // skips same-airport zero-movement rows

            const depOff = TZ_OFFSET[depTz.toUpperCase()];
            const arrOff = TZ_OFFSET[arrTz.toUpperCase()];
            if (depOff === undefined || arrOff === undefined) {
                warnings.push(`Trip "${tripId}": unrecognized timezone abbreviation on flight ${fltRaw} (${depTz}/${arrTz}) -- leg skipped.`);
                continue;
            }

            const depUTC = Date.UTC(curDate.y, curDate.m - 1, curDate.d, parseInt(depHH,10), parseInt(depMM,10)) - depOff * 3600000;
            let arrDate = curDate;
            let arrUTC = Date.UTC(arrDate.y, arrDate.m - 1, arrDate.d, parseInt(arrHH,10), parseInt(arrMM,10)) - arrOff * 3600000;
            if (arrUTC <= depUTC) {
                const d = new Date(Date.UTC(curDate.y, curDate.m - 1, curDate.d + 1));
                arrDate = { y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate() };
                arrUTC = Date.UTC(arrDate.y, arrDate.m - 1, arrDate.d, parseInt(arrHH,10), parseInt(arrMM,10)) - arrOff * 3600000;
            }

            events.push({
                type: 'flight',
                departureTime: `${curDate.y}-${pad(curDate.m)}-${pad(curDate.d)}T${depHH}:${depMM}:00`,
                arrivalTime:   `${arrDate.y}-${pad(arrDate.m)}-${pad(arrDate.d)}T${arrHH}:${arrMM}:00`,
                departureAirport: dep, arrivalAirport: arr,
                flightNumber: `WN${fltRaw}`,
                tail: '',
                trip: tripId, dh: false,
                // depUTC/arrUTC above are already real UTC instants (computed from the TZ_OFFSET
                // abbreviation table for date-rollover purposes) -- reuse them directly rather
                // than letting the frontend fall back to a naive local-string diff, which would
                // be wrong for any leg that changes timezone (common here: CDT/EDT/MDT/PDT all
                // appear in the same trip).
                blockMinutes: Math.round((arrUTC - depUTC) / 60000) || null,
            });

            curDate = arrDate; // next leg (same or next duty day) continues from the arrival date
        }
    }

    return { events, warnings };
}

function formatICSDatetime(s) {
    if (/^\d{8}T\d{6}Z$/.test(s)) {
        const y = s.substring(0, 4), m = s.substring(4, 6), d = s.substring(6, 8);
        const hh = s.substring(9, 11), mm = s.substring(11, 13), ss = s.substring(13, 15);
        return `${y}-${m}-${d}T${hh}:${mm}:${ss}Z`;
    }
    if (/^\d{8}T\d{6}$/.test(s)) {
        // Local time without Z — store as-is in UTC (times in ICS are already UTC for GoJet)
        const y = s.substring(0, 4), m = s.substring(4, 6), d = s.substring(6, 8);
        const hh = s.substring(9, 11), mm = s.substring(11, 13), ss = s.substring(13, 15);
        return `${y}-${m}-${d}T${hh}:${mm}:${ss}Z`;
    }
    if (/^\d{8}$/.test(s)) {
        const y = s.substring(0, 4), m = s.substring(4, 6), d = s.substring(6, 8);
        return `${y}-${m}-${d}T00:00:00`;
    }
    return s;
}

const _tzFormatters = new Map();
function _tzFormatter(tzid) {
    if (!_tzFormatters.has(tzid)) _tzFormatters.set(tzid, new Intl.DateTimeFormat('en-US', {
        timeZone: tzid, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false
    }));
    return _tzFormatters.get(tzid);
}

// Delta's feed writes a reserve window in whatever zone the phone was in when the schedule imported
// (Mark's 6:00 AM Atlanta short call arrived as 5:00 Central). Segments are stored in airport-local
// time, so bring each window to the base's clock.
function _reservesToBaseTime(events, baseAirport) {
    const baseTz = _aptTimezone[baseAirport] || _aptTimezone['K' + baseAirport];
    for (const ev of events) {
        const zone = ev.windowTz;
        delete ev.windowTz;
        if (!zone || !baseTz || zone === baseTz) continue;
        const toBase = iso => {
            const p = {};
            _tzFormatter(baseTz).formatToParts(new Date(localTZToUTC(iso.replace(/[-:]/g, ''), zone)))
                .forEach(pt => { if (pt.type !== 'literal') p[pt.type] = pt.value; });
            return `${p.year}-${p.month}-${p.day}T${p.hour === '24' ? '00' : p.hour}:${p.minute}:${p.second}`;
        };
        ev.departureTime = toBase(ev.departureTime);
        if (ev.arrivalTime) ev.arrivalTime = toBase(ev.arrivalTime);
    }
}

// Convert local datetime (YYYYMMDDTHHMMSS) in a named timezone to UTC ISO string.
// Works via the Intl.DateTimeFormat "TZ-as-display" offset trick — no DST tables needed.
function localTZToUTC(dtStr, tzid) {
    const y = dtStr.slice(0, 4), mo = dtStr.slice(4, 6), d = dtStr.slice(6, 8);
    const h = dtStr.slice(9, 11), mi = dtStr.slice(11, 13), s = dtStr.slice(13, 15) || '00';
    const asUTC = new Date(`${y}-${mo}-${d}T${h}:${mi}:${s}Z`); // treat local as UTC first
    const fmt = _tzFormatter(tzid);
    // UTC-minus-local offset at a given instant
    const offsetAt = inst => {
        const p = {};
        fmt.formatToParts(inst).forEach(pt => { if (pt.type !== 'literal') p[pt.type] = pt.value; });
        const hh = p.hour === '24' ? '00' : p.hour;
        return inst.getTime() - new Date(`${p.year}-${p.month}-${p.day}T${hh}:${p.minute}:${p.second}Z`).getTime();
    };
    // Second pass with the offset at the corrected instant -- the first guess reads it a few hours
    // from the real moment, so on a DST-change day a time shortly after the switch came out an
    // hour off (Nov 1 2026 3:00 AM CST converted as 2:00 AM).
    const first = offsetAt(asUTC);
    const offsetMs = offsetAt(new Date(asUTC.getTime() + first));
    return new Date(asUTC.getTime() + offsetMs).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

// AIMS eCrew ICS parser — works for any airline using AIMS eCrew scheduling
// Each VEVENT is a duty period; individual legs are in the DESCRIPTION.
// airlineCode (ICAO) is used to prefix numeric-only operating flight codes (e.g. '3030' → 'SCX3030')
function parseECrewICS(text, airlineCode = '', iataAliases = []) {
    const events = [];
    const unfolded = text.replace(/\r?\n[ \t]/g, '');
    const blocks = unfolded.split(/BEGIN:VEVENT/gi).slice(1);

    const cleanApt = (a) => /^[A-Z]{3}\d$/.test(a.toUpperCase()) ? a.slice(0, 3).toUpperCase() : a.toUpperCase();

    // Add N calendar days to a YYYYMMDD string
    const addDays = (yyyymmdd, n) => {
        const d = new Date(`${yyyymmdd.slice(0,4)}-${yyyymmdd.slice(4,6)}-${yyyymmdd.slice(6,8)}T12:00:00Z`);
        d.setUTCDate(d.getUTCDate() + n);
        return d.toISOString().slice(0,10).replace(/-/g,'');
    };

    // Parse ⁺¹ / ⁺² day-offset suffix from a time field string (Unicode superscripts)
    const parseDayOffset = (s) => {
        const m = s.match(/[⁺+]([¹²³\d])/);
        if (!m) return 0;
        const sup = { '¹': 1, '²': 2, '³': 3 };
        return sup[m[1]] ?? parseInt(m[1], 10);
    };

    // Leg line: "CODE  - DEP  (HHMM[⁺¹]) - ARR  ([E]HHMM[⁺¹])"
    // The E prefix on arrival time means "estimated" (e.g. "E0237⁺¹")
    const LEG_RE = /^([A-Z0-9]+)\s{1,4}-\s+([A-Z]{3}\d?)\s*\([A-Z]?(\d{4}[^)]*)\)\s+-\s+([A-Z]{3}\d?)\s*\([A-Z]?(\d{4}[^)]*)\)/i;

    for (const b of blocks) {
        const lines = b.split(/\r?\n/).map(l => l.trim()).filter(Boolean);

        const getField = (prefix) => {
            const up = prefix.toUpperCase();
            const ln = lines.find(l => { const u = l.toUpperCase(); return u.startsWith(up + ':') || u.startsWith(up + ';'); });
            if (!ln) return '';
            const ci = ln.indexOf(':');
            return ci >= 0 ? ln.slice(ci + 1) : '';
        };

        const summary  = getField('SUMMARY');
        const location = getField('LOCATION');
        const rawDesc  = getField('DESCRIPTION').replace(/\\n/g, '\n');
        const rawStart = lines.find(l => /^DTSTART/i.test(l)) || '';
        const rawEnd   = lines.find(l => /^DTEND/i.test(l))   || '';

        if (!summary || !rawStart) continue;

        const dtStartVal = rawStart.split(':').slice(1).join(':');
        const dtEndVal   = rawEnd ? rawEnd.split(':').slice(1).join(':') : '';
        const tzMatch    = rawStart.match(/TZID=([^:;]+)/i);
        const tzid       = tzMatch ? tzMatch[1] : 'UTC';

        const toUTC = (val, tz) => tz !== 'UTC' ? localTZToUTC(val, tz) : formatICSDatetime(val);

        // Reserve duty: RESR / RESP / RESA / RAP (Reserve Alert Period) / LCR (Long Call Reserve)
        // DTSTART is the reporting/duty block time, NOT the actual reserve window.
        // Parse actual on-call window times from the DESCRIPTION leg line, e.g.:
        //   "RESR - CVG  (1700) - CVG  (0659⁺¹)" → window 5:00 PM → 6:59 AM
        //   "LCR  - CVG  (0201) - CVG  (0200⁺¹)" → window 2:01 AM → 2:00 AM next day
        const resMatch = summary.match(/^(RES[A-Z]|RAP|LCR)\b/i);
        if (resMatch) {
            const locApt  = cleanApt(location.split(')').pop().trim().replace(/\d+$/, '').trim() || '');
            const baseDate = dtStartVal.slice(0, 8);
            let depTime = toUTC(dtStartVal, tzid); // fallback
            let arrTime = dtEndVal ? toUTC(dtEndVal, tzid) : '';

            const descLines = rawDesc.split('\n').map(l => l.trim()).filter(Boolean);
            for (const line of descLines) {
                const m = line.match(LEG_RE);
                if (!m || !/^(RES|RAP|LCR)/i.test(m[1])) continue;
                const depField = m[3], arrField = m[5];
                const depHHMM  = depField.replace(/\D/g, '').slice(0, 4);
                const arrHHMM  = arrField.replace(/\D/g, '').slice(0, 4);
                const depDateStr = addDays(baseDate, parseDayOffset(depField));
                const arrDateStr = addDays(baseDate, parseDayOffset(arrField));
                const depTZ = _aptTimezone[cleanApt(m[2])] || tzid;
                const arrTZ = _aptTimezone[cleanApt(m[4])] || tzid;
                depTime = toUTC(`${depDateStr}T${depHHMM}00`, depTZ);
                arrTime = toUTC(`${arrDateStr}T${arrHHMM}00`, arrTZ);
                break;
            }

            events.push({
                type: 'reserve',
                departureTime: depTime,
                arrivalTime:   arrTime,
                departureAirport: locApt,
                arrivalAirport:   locApt,
                flightNumber: resMatch[1].toUpperCase(),
                tail: '', trip: null, dh: false, blockMinutes: null
            });
            continue;
        }

        // Trip ID: first word of SUMMARY (skip "RAP" prefix if present)
        const summaryParts = summary.trim().split(/\s+/);
        const tripId = (summaryParts[0].toUpperCase() === 'RAP' ? summaryParts[1] : summaryParts[0]) || summaryParts[0];

        // Base date = local date from DTSTART (e.g. "20260530" from "20260530T223000")
        const baseDate = dtStartVal.slice(0, 8);

        // Parse each individual leg from DESCRIPTION
        const descLines = rawDesc.split('\n').map(l => l.trim()).filter(Boolean);
        for (const line of descLines) {
            const m = line.match(LEG_RE);
            if (!m) continue;

            const code   = m[1].toUpperCase();
            const depApt = cleanApt(m[2]);
            const arrApt = cleanApt(m[4]);

            if (code === 'RAP' || depApt === arrApt) continue; // repositioning pay or same-airport

            const depField = m[3]; // e.g. "2330" or "0150⁺¹"
            const arrField = m[5];
            const depHHMM  = depField.replace(/\D/g, '').slice(0, 4);
            const arrHHMM  = arrField.replace(/\D/g, '').slice(0, 4);

            // Use each airport's own timezone for accurate UTC conversion
            const depTZ = _aptTimezone[depApt] || tzid;
            const arrTZ = _aptTimezone[arrApt] || tzid;

            // eCrew description offsets (⁺¹, ⁺²) are relative to the duty PERIOD start,
            // which may be in a prior VEVENT (e.g. a RAP on the previous day). When the
            // departure airport shares the same timezone as DTSTART AND the HHMM matches,
            // DTSTART is already on the correct calendar day and the offset has been
            // "consumed" — subtract it so we don't overshoot by a day.
            let depOffset = parseDayOffset(depField);
            let arrOffset = parseDayOffset(arrField);
            if (depOffset > 0 && depTZ === tzid) {
                const dtStartHHMM = dtStartVal.slice(9, 13);
                if (dtStartHHMM === depHHMM) { arrOffset -= depOffset; depOffset = 0; }
            }

            const depDateStr = addDays(baseDate, depOffset);
            const arrDateStr = addDays(baseDate, arrOffset);

            const depUTC = toUTC(`${depDateStr}T${depHHMM}00`, depTZ);
            const arrUTC = toUTC(`${arrDateStr}T${arrHHMM}00`, arrTZ);

            if (/^GRND/i.test(code)) {
                // Ground transport (van/bus) — store for map location tracking only
                events.push({
                    type: 'ground',
                    departureTime: depUTC,
                    arrivalTime:   arrUTC,
                    departureAirport: depApt,
                    arrivalAirport:   arrApt,
                    flightNumber: code,
                    tail: '', trip: tripId, dh: false, blockMinutes: null
                });
                continue;
            }

            const isOWN     = /^OWN/i.test(code);
            const isNumeric = /^\d+$/.test(code);
            // Code starts with the pilot's own main ICAO prefix (e.g. GTI789)
            const startsWithMain = !isNumeric && airlineCode &&
                code.toUpperCase().startsWith(airlineCode.toUpperCase()) &&
                /^\d+$/.test(code.slice(airlineCode.length));
            // Code starts with a known alias prefix (iataAliases is a {prefix: icaoPrefix} map)
            const aliasKeys = Object.keys(iataAliases);
            const matchedAlias = !isNumeric && !startsWithMain && aliasKeys.find(p =>
                code.toUpperCase().startsWith(p.toUpperCase()) && /^\d+$/.test(code.slice(p.length))
            );
            const isOperating = isNumeric || startsWithMain || !!matchedAlias;
            const isDH        = !isOperating || isOWN;

            let flightNumber = '';
            if (isOperating && !isOWN) {
                if (isNumeric) {
                    flightNumber = `${airlineCode}${code}`;
                } else if (startsWithMain) {
                    flightNumber = code.toUpperCase();
                } else if (matchedAlias) {
                    const digits = code.slice(matchedAlias.length);
                    const icaoPrefix = iataAliases[matchedAlias]; // mapped ICAO prefix
                    flightNumber = `${icaoPrefix}${digits}`;
                }
            } else if (!isOWN) {
                flightNumber = code;
            }

            const blockMinutes = depUTC && arrUTC
                ? Math.round((new Date(arrUTC) - new Date(depUTC)) / 60000)
                : null;

            events.push({
                type: 'flight',
                departureTime: depUTC,
                arrivalTime:   arrUTC,
                departureAirport: depApt,
                arrivalAirport:   arrApt,
                flightNumber,
                tail: '',
                trip: tripId,
                dh:   isDH,
                blockMinutes: blockMinutes > 0 ? blockMinutes : null
            });
        }
    }

    events.sort((a, b) => (a.departureTime || '').localeCompare(b.departureTime || ''));
    return events;
}

function normalizeTime(time) {
    if (!time) return '00:00';
    const txt = time.trim().replace(/[^\d:]/g, '');
    if (txt.includes(':')) {
        const parts = txt.split(':');
        const hh = String(parts[0] || '00').padStart(2, '0').slice(-2);
        const mm = String(parts[1] || '00').padStart(2, '0').slice(-2);
        return `${hh}:${mm}`;
    }
    const s = txt.padStart(4, '0');
    return `${s.slice(0, 2)}:${s.slice(2, 4)}`;
}

const IATA_TO_ICAO = {
    'AA': 'AAL', 'DL': 'DAL', 'UA': 'UAL', 'WN': 'SWA', 'B6': 'JBU',
    'AS': 'ASA', 'F9': 'FFT', 'NK': 'NKS', 'G4': 'AAY', 'SY': 'SCX',
    'HA': 'HAL', 'OO': 'SKW', 'YV': 'MES', 'OH': 'COM', 'CP': 'GWY',
    'G7': 'GJS', 'YX': 'RPA', 'MQ': 'ENY', 'ZW': 'AWI', 'PT': 'PDT',
    'C5': 'FFT', 'QX': 'QXE', 'KS': 'PGS', 'EM': 'EGF', 'XP': 'CXA',
};

function parseBlockToMinutes(raw) {
    if (!raw) return null;
    const s = raw.trim();
    if (s.includes('.')) {
        const val = parseFloat(s);
        return isNaN(val) ? null : Math.round(val * 60);
    }
    const digits = s.replace(/\D/g, '').padStart(4, '0');
    const h = parseInt(digits.slice(0, -2), 10);
    const m = parseInt(digits.slice(-2), 10);
    if (isNaN(h) || isNaN(m) || m >= 60) return null;
    return h * 60 + m;
}

function parseCSV(text, defaultAirlineCode = '') {
    const lines = text.split(/\r?\n/).filter(l => l.trim());
    const headerRaw = lines.shift();
    const header = headerRaw.split(',').map(h => h.trim().toUpperCase());

    const findIdx = (aliases) => {
        for (const a of aliases) {
            const up = a.toUpperCase();
            const i = header.indexOf(up);
            if (i >= 0) return i;
        }
        return -1;
    };

    const idxDate = findIdx(['DATE', 'FLIGHTDATE', 'SCHEDULEDATE']);
    const idxDep = findIdx(['DEP', 'DEPARTURE', 'ORIG', 'ORIGIN', 'FROM']);
    const idxArr = findIdx(['ARR', 'ARRIVAL', 'DEST', 'DESTINATION', 'TO']);
    const idxDepTime = findIdx(['DEPTIME', 'DEP_TIME', 'DEPARTURETIME', 'DEP TIME', 'DEP/TIME', 'DEPT']);
    const idxArrTime = findIdx(['ARRTIME', 'ARR_TIME', 'ARRIVALTIME', 'ARR TIME', 'ARR/TIME', 'ARRT']);
    const idxTail = findIdx(['FCVTAIL', 'TAIL', 'AIRCRAFT', 'REGISTRATION', 'TAILNUMBER']);
    const idxDh = findIdx(['DH', 'DUTY', 'IS_DH']);
    const idxBlock = findIdx(['BLOCK', 'BLOCK TIME', 'BLOCKTIME', 'BLOCK_TIME']);
    const idxFlightNum = findIdx(['FLIGHT', 'FLT', 'FLIGHT NUMBER', 'FLIGHT#', 'FLT#', 'FLIGHTNUM']);
    const idxRawTail = header.indexOf('TAIL'); // separate from FCVTAIL — holds carrier code on DH rows

    const events = [];

    const toMinutes = (time) => {
        if (!time) return 0;
        const norm = normalizeTime(time.replace(/"/g, '').trim());
        const [hh, mm] = norm.split(':').map(Number);
        return hh * 60 + mm;
    };

    const addDays = (year, month, day, extraDays) => {
        const d = new Date(Number(year), Number(month) - 1, Number(day) + extraDays);
        const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), dd = String(d.getDate()).padStart(2, '0');
        return { y, m, dd };
    };

    for (const row of lines) {
        const cols = row.split(',');
        const date = idxDate >= 0 ? (cols[idxDate] || '').replace(/"/g, '').trim() : '';
        const dep = idxDep >= 0 ? (cols[idxDep] || '').replace(/"/g, '').trim() : '';
        const arr = idxArr >= 0 ? (cols[idxArr] || '').replace(/"/g, '').trim() : '';
        const deptime = idxDepTime >= 0 ? (cols[idxDepTime] || '').replace(/"/g, '').trim() : '';
        const arrtime = idxArrTime >= 0 ? (cols[idxArrTime] || '').replace(/"/g, '').trim() : '';
        const tail = idxTail >= 0 ? (cols[idxTail] || '').replace(/"/g, '').trim() : '';
        const dh = idxDh >= 0 ? (cols[idxDh] || '').replace(/"/g, '').trim() : '';
        const blockRaw = idxBlock >= 0 ? (cols[idxBlock] || '').replace(/"/g, '').trim() : '';
        const blockMinutes = parseBlockToMinutes(blockRaw);
        const rawFlightNum = idxFlightNum >= 0 ? (cols[idxFlightNum] || '').replace(/"/g, '').trim() : '';
        const rawTailCode = idxRawTail >= 0 ? (cols[idxRawTail] || '').replace(/"/g, '').trim() : '';
        const isDH = dh && (dh.toUpperCase() === 'DH' || dh === '1' || dh.toLowerCase() === 'true');
        let flightNum = rawFlightNum;
        if (rawFlightNum && /^\d+$/.test(rawFlightNum)) {
            if (isDH && /^[A-Z]{2,3}$/.test(rawTailCode)) {
                flightNum = (IATA_TO_ICAO[rawTailCode] || rawTailCode) + rawFlightNum;
            } else if (defaultAirlineCode) {
                flightNum = defaultAirlineCode + rawFlightNum;
            }
        }

        if (!date) continue;

        let ym = '', mm = '', dd = '';
        if (/\d{1,2}\/\d{1,2}\/\d{2,4}/.test(date)) {
            const parts = date.split('/');
            mm = String(parts[0]).padStart(2, '0');
            dd = String(parts[1]).padStart(2, '0');
            ym = String(parts[2]).padStart(4, '0');
        } else if (/\d{4}-\d{2}-\d{2}/.test(date)) {
            const parts = date.split('-');
            ym = parts[0];
            mm = parts[1];
            dd = parts[2];
        } else {
            const d = new Date(date);
            if (isNaN(d)) continue;
            ym = d.getFullYear();
            mm = String(d.getMonth() + 1).padStart(2, '0');
            dd = String(d.getDate()).padStart(2, '0');
        }

        if (dep && arr) {
            const dt = normalizeTime(deptime);
            const at = normalizeTime(arrtime);
            let arrivalDate = { y: ym, m: mm, dd: dd };
            const depMinutes = toMinutes(deptime);
            const arrMinutes = toMinutes(arrtime);
            if (arrMinutes <= depMinutes) arrivalDate = addDays(ym, mm, dd, 1);
            const isoStart = `${ym}-${mm}-${dd}T${dt}:00`;
            const isoEnd = `${arrivalDate.y}-${arrivalDate.m}-${arrivalDate.dd}T${at}:00`;
            events.push({ type: 'flight', departureTime: isoStart, arrivalTime: isoEnd, departureAirport: dep, arrivalAirport: arr, tail, flightNumber: flightNum, dh: isDH, blockMinutes });
            continue;
        }

        if (dh && dh.toUpperCase() === 'DH') {
            const isoDate = `${ym}-${mm}-${dd}T00:00:00`;
            events.push({ type: 'hard', departureTime: isoDate });
            continue;
        }
    }

    return events;
}

function parseCSV_skywest(text) {
    const lines = text.split(/\r?\n/).filter(l => l.trim());
    if (lines.length === 0) return [];
    const headerRaw = lines.shift();
    const header = headerRaw.split(',').map(h => h.trim().toUpperCase());

    const findIdx = (aliases) => {
        for (const a of aliases) {
            const i = header.indexOf(a.toUpperCase());
            if (i >= 0) return i;
        }
        return -1;
    };

    const idxDate     = findIdx(['DATE', 'FLIGHTDATE', 'SCHEDULEDATE']);
    const idxDep      = findIdx(['ORIGIN', 'ORIG', 'DEP', 'DEPARTURE', 'FROM']);
    const idxArr      = findIdx(['DEST', 'DESTINATION', 'ARR', 'ARRIVAL', 'TO']);
    const idxDepTime  = findIdx(['DEPART', 'DEPTIME', 'DEP_TIME', 'DEPARTURETIME', 'DEP TIME', 'DEP/TIME', 'DEPT']);
    const idxArrTime  = findIdx(['ARRIVE', 'ARRTIME', 'ARR_TIME', 'ARRIVALTIME', 'ARR TIME', 'ARR/TIME', 'ARRT']);
    const idxTail     = findIdx(['TAIL', 'FCVTAIL', 'AIRCRAFT', 'REGISTRATION']);
    const idxFlightNum = findIdx(['FLIGHT', 'FLT', 'FLIGHT NUMBER', 'FLIGHT#', 'FLT#']);
    const idxDh       = findIdx(['DH', 'DUTY', 'IS_DH']);
    const idxBlock    = findIdx(['BLOCK', 'BLOCK TIME', 'BLOCKTIME', 'BLOCK_TIME']);

    const events = [];

    const toMinutes = (time) => {
        if (!time) return 0;
        const norm = normalizeTime(time.replace(/"/g, '').trim());
        const [hh, mm] = norm.split(':').map(Number);
        return hh * 60 + mm;
    };

    const addDays = (year, month, day, extraDays) => {
        const d = new Date(Number(year), Number(month) - 1, Number(day) + extraDays);
        return { y: d.getFullYear(), m: String(d.getMonth() + 1).padStart(2, '0'), dd: String(d.getDate()).padStart(2, '0') };
    };

    for (const row of lines) {
        const cols = row.split(',');
        const date      = idxDate     >= 0 ? (cols[idxDate]     || '').replace(/"/g, '').trim() : '';
        const dep       = idxDep      >= 0 ? (cols[idxDep]      || '').replace(/"/g, '').trim() : '';
        const arr       = idxArr      >= 0 ? (cols[idxArr]      || '').replace(/"/g, '').trim() : '';
        const deptime   = idxDepTime  >= 0 ? (cols[idxDepTime]  || '').replace(/"/g, '').trim() : '';
        const arrtime   = idxArrTime  >= 0 ? (cols[idxArrTime]  || '').replace(/"/g, '').trim() : '';
        const tail      = idxTail     >= 0 ? (cols[idxTail]     || '').replace(/"/g, '').trim() : '';
        const flightNum = idxFlightNum >= 0 ? (cols[idxFlightNum] || '').replace(/"/g, '').trim() : '';
        const dh        = idxDh       >= 0 ? (cols[idxDh]       || '').replace(/"/g, '').trim() : '';
        const blockRaw  = idxBlock    >= 0 ? (cols[idxBlock]    || '').replace(/"/g, '').trim() : '';
        const blockMinutes = parseBlockToMinutes(blockRaw);

        if (!date) continue;

        let ym = '', mm = '', dd = '';
        if (/\d{1,2}\/\d{1,2}\/\d{2,4}/.test(date)) {
            const parts = date.split('/');
            mm = String(parts[0]).padStart(2, '0');
            dd = String(parts[1]).padStart(2, '0');
            ym = String(parts[2]).padStart(4, '0');
        } else if (/\d{4}-\d{2}-\d{2}/.test(date)) {
            const parts = date.split('-');
            ym = parts[0]; mm = parts[1]; dd = parts[2];
        } else {
            const d = new Date(date);
            if (isNaN(d)) continue;
            ym = String(d.getFullYear());
            mm = String(d.getMonth() + 1).padStart(2, '0');
            dd = String(d.getDate()).padStart(2, '0');
        }

        if (dep && arr) {
            const dt = normalizeTime(deptime);
            const at = normalizeTime(arrtime);
            const depMinutes = toMinutes(deptime);
            const arrMinutes = toMinutes(arrtime);
            let arrivalDate = { y: ym, m: mm, dd };
            if (arrtime && arrMinutes <= depMinutes) arrivalDate = addDays(ym, mm, dd, 1);
            const isoStart = `${ym}-${mm}-${dd}T${dt}:00`;
            const isoEnd   = `${arrivalDate.y}-${arrivalDate.m}-${arrivalDate.dd}T${at}:00`;
            const isDH = dh && (dh.toUpperCase() === 'DH' || dh === '1' || dh.toLowerCase() === 'true');
            events.push({ type: 'flight', departureTime: isoStart, arrivalTime: isoEnd, departureAirport: dep, arrivalAirport: arr, tail, flightNumber: flightNum, dh: isDH, blockMinutes });
            continue;
        }

        if (dh && dh.toUpperCase() === 'DH') {
            events.push({ type: 'hard', departureTime: `${ym}-${mm}-${dd}T00:00:00` });
            continue;
        }
    }

    return events;
}

// SkyWest SkedPlus+ VCS parser (.vcs file from SkyWest scheduling)
function parseVCS_skywest(text) {
    // Decode a quoted-printable field value (handles soft line breaks and =XX escapes)
    function decodeQP(raw) {
        return raw
            .replace(/=\r?\n/g, '')                                          // soft line breaks
            .replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
    }

    // Extract a single-line property value, joining QP-folded continuation lines
    function extractProp(block, key) {
        const re = new RegExp(`^${key}[^\r\n]*:([^\r\n]*)(\r?\n[ \t][^\r\n]*)*`, 'm');
        const m = block.match(re);
        if (!m) return '';
        return m[0].split(/\r?\n/).map((l, i) => i === 0 ? l.replace(/^[^:]+:/, '') : l.replace(/^[ \t]/, '')).join('');
    }

    // Extract DESCRIPTION, which uses ENCODING=QUOTED-PRINTABLE with physical line soft-wraps.
    // Lines MUST be joined with \n preserved so decodeQP can match =\n soft-break sequences.
    // VCS property keys are ALL_CAPS before the colon — use that to detect next-property lines.
    function extractDesc(block) {
        const start = block.search(/^DESCRIPTION/m);
        if (start < 0) return '';
        const chunk = block.slice(start);
        const lines = chunk.split(/\r?\n/);
        const rawLines = [lines[0].replace(/^DESCRIPTION[^:]*:/, '')];
        for (let i = 1; i < lines.length; i++) {
            if (/^[A-Z]+[;:]/.test(lines[i])) break;  // start of next VCS property (ALL_CAPS:)
            rawLines.push(lines[i]);
        }
        return decodeQP(rawLines.join('\n'));
    }

    const events = [];
    const seenUIDs = new Set();
    const blocks = text.split(/BEGIN:VEVENT/);

    for (const block of blocks.slice(1)) {
        const summary  = extractProp(block, 'SUMMARY').trim();
        const uid      = extractProp(block, 'UID').trim();
        const dtstart  = extractProp(block, 'DTSTART').trim();
        const dtend    = extractProp(block, 'DTEND').trim();

        if (summary === 'OFF') continue;
        if (summary.includes('(cont)')) continue;
        if (seenUIDs.has(uid)) continue;
        seenUIDs.add(uid);

        // RE2 / RE3 etc — reserve on-call window (floating local time, SFO base)
        if (/^RE\d*$/.test(summary)) {
            const parseLocal = s => s && s.length >= 13
                ? `${s.slice(0,4)}-${s.slice(4,6)}-${s.slice(6,8)}T${s.slice(9,11)}:${s.slice(11,13)}:00`
                : null;
            const dep = parseLocal(dtstart);
            const arr = parseLocal(dtend);
            if (dep) {
                events.push({
                    type: 'reserve',
                    departureTime:   dep,
                    arrivalTime:     arr || dep,
                    departureAirport: '',
                    arrivalAirport:   '',
                    flightNumber:    summary,
                    tail: '', trip: '', dh: false, blockMinutes: null
                });
            }
            continue;
        }

        // Pairing event — any "PREFIX PAIRING_CODE [AIRCRAFT]" summary (ADD, TRN, IOE, etc.)
        // Single-word events (NJM, MOV, PDS, PDE…) fall through here since they have no second token.
        const pairingM = summary.match(/^\S+\s+(\S+)(?:\s+(\S+))?/);
        if (!pairingM) continue;
        const tripName   = pairingM[1] || '';
        const defaultTail = pairingM[2] || '';

        const desc  = extractDesc(block);
        const lines = desc.split(/\n/);
        let currentDate = null;
        let prevDepMin = null;  // tracks last dep time (minutes) to detect midnight crossings within a day header

        for (const line of lines) {
            // Day header: "Tuesday 06-02-2026   Report: 17:52"
            const dayM = line.match(/(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\w*\s+(\d{2})-(\d{2})-(\d{4})/);
            if (dayM) {
                currentDate = `${dayM[3]}-${dayM[1]}-${dayM[2]}`;
                prevDepMin = null;  // reset on each new day header
                continue;
            }

            // New format (with tail#): "2. 5508  ER7  N84378  SFO  CLD  18:28  21:07  Block: 2:39"
            // acType identified by containing a digit (e.g. ER7); tail follows before airports
            const fullLegM = line.match(/^\s*\d+\.\s+(\*?\S+)\s+\S*\d\S*\s+(\S+)\s+([A-Z]{3,4})\s+([A-Z]{3,4})\s+(\d{1,2}:\d{2})\s+(\d{1,2}:\d{2})(?:.*?Block:\s*([\d:]+))?/);
            // Old format (no tail#): "2. 5508  ER7    SFO  CLD  18:37  20:27  Block: 1:50"
            const midLegM = !fullLegM && line.match(/^\s*\d+\.\s+(\*?\S+)\s+\S*\d\S*\s+([A-Z]{3,4})\s+([A-Z]{3,4})\s+(\d{1,2}:\d{2})\s+(\d{1,2}:\d{2})(?:.*?Block:\s*([\d:]+))?/);
            // DH/codeshare (no acType/tail): "3. 469  LAX  SFO  13:25  14:53"
            const shortLegM = !fullLegM && !midLegM && line.match(/^\s*\d+\.\s+(\S+)\s+([A-Z]{3,4})\s+([A-Z]{3,4})\s+(\d{1,2}:\d{2})\s+(\d{1,2}:\d{2})(?:.*?Block:\s*([\d:]+))?/);
            if ((!fullLegM && !midLegM && !shortLegM) || !currentDate) continue;

            let fltNum, tail, dep, arr, depT, arrT, blockStr;
            if (fullLegM) {
                [, fltNum, tail, dep, arr, depT, arrT, blockStr] = fullLegM;
            } else if (midLegM) {
                [, fltNum, dep, arr, depT, arrT, blockStr] = midLegM;
                tail = defaultTail;
            } else {
                [, fltNum, dep, arr, depT, arrT, blockStr] = shortLegM;
                tail = defaultTail;
            }
            fltNum = fltNum.replace(/^\*/, '');  // strip asterisk from amended flights
            if (dep === arr) continue;  // skip LCO/SHO/SBY/ground events

            const toMin = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
            const depMin = toMin(depT);
            const arrMin = toMin(arrT);

            // Stand-up trip detection: if this leg departs earlier (in minutes) than the previous
            // leg under the same day header, it crossed midnight — advance currentDate by one day.
            if (prevDepMin !== null && depMin < prevDepMin) {
                const d = new Date(currentDate + 'T12:00:00Z');
                d.setUTCDate(d.getUTCDate() + 1);
                currentDate = d.toISOString().slice(0, 10);
            }
            prevDepMin = depMin;

            let arrDate = currentDate;
            if (arrMin < depMin) {
                const d = new Date(currentDate + 'T12:00:00Z');
                d.setUTCDate(d.getUTCDate() + 1);
                arrDate = d.toISOString().slice(0, 10);
            }
            const blockMinutes = blockStr
                ? parseInt(blockStr.split(':')[0]) * 60 + parseInt(blockStr.split(':')[1])
                : null;

            events.push({
                type: 'flight',
                departureTime:    `${currentDate}T${depT.padStart(5,'0')}:00`,
                arrivalTime:      `${arrDate}T${arrT.padStart(5,'0')}:00`,
                departureAirport: dep,
                arrivalAirport:   arr,
                flightNumber:     fltNum,
                tail:             tail || defaultTail,
                trip:             tripName,
                dh:               false,
                blockMinutes
            });
        }
    }

    events.sort((a, b) => (a.departureTime || '').localeCompare(b.departureTime || ''));
    return events;
}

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

// NetJets' real ATC callsign is EJA + the FULL numeric run of the tail, no truncation --
// confirmed against 3 real tails: N14QS -> EJA14, N163QS -> EJA163, N22QS -> EJA22. Unlike SJJ's
// first-three-digits rule above, NetJets doesn't truncate, so this must not either.
function ejaFlightNumber(tail) {
    const digits = (tail || '').replace(/\D/g, '');
    return digits ? `EJA${digits}` : null;
}

// NetJets line-switch "seam" transition data -- confirmed directly against the real Seam
// Visualizer tool's own source (see public/seam-tables.json's build script for the full
// reasoning). Loaded once; a missing file degrades to "no seam override available" rather than
// crashing, same posture as every other optional reference dataset in this file.
let _seamTables = null;
try {
    _seamTables = JSON.parse(fs.readFileSync(path.join(__dirname, 'public', 'seam-tables.json'), 'utf8'));
} catch (e) { console.warn('seam-tables.json not available:', e.message); }

function _seamKey(family, lineNum) { return `${family}Line${lineNum}`; }

// The last Friday of a given calendar month -- confirmed this is ALL "seamStart" actually is in
// the real tool, despite its code nesting the check inside line-specific iteration; that nesting
// just walks consecutive calendar days for an unrelated purpose (painting work/off cells) and the
// Friday-in-the-last-7-days-of-the-month check fires independent of which line is involved.
function _lastFridayOfMonth(year, monthIdx0) {
    const daysInMonth = new Date(year, monthIdx0 + 1, 0).getDate();
    for (let d = daysInMonth; d > daysInMonth - 7; d--) {
        const dt = new Date(year, monthIdx0, d, 12);
        if (dt.getDay() === 5) return dt;
    }
    return null;
}

// Computes the 28-day seam window for a pilot switching FROM (oldFamily,oldLine) TO
// (newFamily,newLine), anchored off effectiveFromStr (the new rotation's effective date) --
// "firstMonth" (the last month on the old line) is taken as the month immediately before
// effectiveFrom's month, matching the real tool's own month-pair model. Returns null if seam
// data isn't loaded or the month math fails (shouldn't happen).
function _computeSeamWindow(oldFamily, oldLine, newFamily, newLine, effectiveFromStr) {
    if (!_seamTables) return null;
    const effDate = new Date(effectiveFromStr + 'T12:00:00');
    let firstMonthIdx0 = effDate.getMonth() - 1, firstYear = effDate.getFullYear();
    if (firstMonthIdx0 < 0) { firstMonthIdx0 = 11; firstYear -= 1; }
    const seamStart = _lastFridayOfMonth(firstYear, firstMonthIdx0);
    if (!seamStart) return null;
    const seamReferenceDate = new Date('2002-02-01T12:00:00');
    const daysBetween = Math.round((seamStart.getTime() - seamReferenceDate.getTime()) / 86400000);
    const tableLetter = (((daysBetween % 14) + 14) % 14 === 0) ? 'a' : 'b';
    const windowStart = new Date(seamStart.getTime() - 7 * 86400000);
    const pad = n => String(n).padStart(2, '0');
    return {
        windowStartStr: `${windowStart.getFullYear()}-${pad(windowStart.getMonth() + 1)}-${pad(windowStart.getDate())}`,
        fromKey: _seamKey(oldFamily, oldLine), toKey: _seamKey(newFamily, newLine), tableLetter
    };
}

// Given a stored seam row and a target date, returns 1 (on-duty)/0 (off-duty) if the date falls
// within that 28-day window, or null if outside it or the lookup data is missing.
function _seamDayValue(seamRow, dateStr) {
    if (!_seamTables || !seamRow) return null;
    const windowStart = new Date(seamRow.window_start_date + 'T12:00:00');
    const d = new Date(dateStr + 'T12:00:00');
    const dayIndex = Math.round((d - windowStart) / 86400000);
    if (dayIndex < 0 || dayIndex > 27) return null;
    const arr = _seamTables[seamRow.table_letter]?.[seamRow.from_key]?.[seamRow.to_key];
    return arr ? arr[dayIndex] : null;
}

// CC52/60/72/76 schedules have no feed at all -- confirmed directly against a real pilot's
// monthly schedule email, which is a literal day-by-day plain-text export the pilot pastes in.
// Format confirmed from that real sample, one line per day:
//   "Sun, Nov 01, 2026 OFF" / "Mon, Nov 02, 2026 X" / "Sat, Nov 14, 2026 P1"
// Status codes: the full NetJets legend lives in frontend/src/netjets/cc-codes.js, shared with the
// app (duty / training / travel / office / leave / off). OCR look-alikes are read as the code they
// match (XI -> X1, 09 -> O9). A code still not in the legend is kept as-is, counted as off, and reported.
const { ccNormalizeCode, ccCodeInfo } = require('./frontend/src/netjets/cc-codes.js');
const _CC_MONTHS = { jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, oct:9, nov:10, dec:11 };
function parseCcScheduleText(text) {
    const days = [];
    const warnings = [];
    const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const lineRe = /^[A-Za-z]{3},\s*([A-Za-z]{3})\s+(\d{1,2}),\s*(\d{4})\s+(\S.*)$/;
    for (const line of lines) {
        const m = line.match(lineRe);
        if (!m) {
            // The legend lines ("X - Regular duty assignment", etc.) and blank/header lines never
            // match the date pattern at all -- only warn on something that looks date-shaped but
            // still didn't parse, so the legend itself doesn't spam a false "unrecognized" report.
            // The email's own "Date:" header and "subject to change ... 2015 CBA" footer have a
            // year in them too, so they're skipped by name. Kept narrow so a garbled day still warns.
            if (/^Date:\s/i.test(line) || /subject to change/i.test(line)) continue;
            if (/\d{4}/.test(line)) warnings.push(`Line looked like a schedule day but didn't match the expected format: "${line}"`);
            continue;
        }
        const monKey = m[1].toLowerCase();
        const monthIdx0 = _CC_MONTHS[monKey];
        if (monthIdx0 === undefined) { warnings.push(`Unrecognized month abbreviation: "${m[1]}" in "${line}"`); continue; }
        const day = parseInt(m[2], 10), year = parseInt(m[3], 10);
        const raw = m[4].trim().split(/\s+/)[0];
        const pad = n => String(n).padStart(2, '0');
        const dateStr = `${year}-${pad(monthIdx0 + 1)}-${pad(day)}`;
        const prevKind = days.length ? ccCodeInfo(days[days.length - 1].status).kind : null;
        const code = ccNormalizeCode(raw, prevKind);
        if (!code) warnings.push(`Unrecognized status code "${raw}" on ${dateStr} -- treated as off-duty, confirm this is correct`);
        else if (code === 'EXT') warnings.push(`Read "${raw}" on ${dateStr} as an extended day (it follows a duty day)`);
        days.push({ date: dateStr, status: code || raw.toUpperCase() });
    }
    return { days, warnings };
}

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

// Mirror of tfms.js's routeOrigin() for the OTHER end of a legacy-format route string
// (e.g. "KJFK./.TEYOU..KP75C..TBC..JASSE.Q90.DNERO.ANJLL4.KLAX/0739" -> "LAX"). Not added to
// tfms.js itself -- that module is already well-tested and this is NetJets-leg-creation-only, so
// keeping it local here avoids touching a feed every other pilot also depends on. Scans from the
// end and skips the trailing altitude suffix (pure digits after the final "/"), same loose,
// no-strict-ICAO-validation style routeOrigin() already uses.
function routeDest(routeStr) {
    if (!routeStr) return null;
    const tokens = String(routeStr).trim().split(/[.\/\s]+/).filter(Boolean);
    for (let i = tokens.length - 1; i >= 0; i--) {
        if (!/^\d+$/.test(tokens[i])) return tokens[i].toUpperCase().replace(/^K/, '');
    }
    return null;
}

// Server-side mirror of app.html's _resolveRotationAt()/_tourStartDateFor() -- same
// history-walk/modular-arithmetic logic, duplicated rather than shared since one side is browser
// JS reading pilotsCache and the other is Node reading SQLite rows directly; keep both in sync if
// either changes. UTC noon anchors keep the day-math stable regardless of host TZ/DST.
function _resolveRotationAtServer(rotationHistory, dateStr) {
    if (!rotationHistory || !rotationHistory.length) return null;
    let resolved = null;
    for (const r of rotationHistory) {
        if (r.effective_from <= dateStr) resolved = r;
        else break;
    }
    // A days_on=0 row = rotation ended from that date (pilot switched onto a CC schedule).
    return resolved && resolved.days_on > 0 ? resolved : null;
}

// CC-aware tour start: an uploaded CC day record wins over the formula, same precedence as
// app.html's _isNetJetsOnDuty(). A CC "tour" is a run of consecutive X days -- its start is the
// first X of the run containing dateStr. No CC record for dateStr -> the rotation formula.
function _netjetsTourStartServer(db, pilotId, dateStr, cb) {
    // A voluntary extension day belongs to the tour it extends -- highest precedence, set explicitly.
    db.get('SELECT tour_start_date FROM pilot_tour_extension WHERE pilot_id=? AND date=?', [pilotId, dateStr], (errExt, ext) => {
        if (!errExt && ext) return cb(ext.tour_start_date);
        _netjetsTourStartFromScheduleServer(db, pilotId, dateStr, cb);
    });
}
function _netjetsTourStartFromScheduleServer(db, pilotId, dateStr, cb) {
    db.all(`SELECT date, status FROM pilot_cc_schedule_day WHERE pilot_id=? AND date BETWEEN date(?, '-40 days') AND ?`, [pilotId, dateStr, dateStr], (errCc, ccRows) => {
        const cc = new Map((errCc ? [] : ccRows || []).map(r => [r.date, r.status]));
        const duty = d => cc.has(d) && ccCodeInfo(cc.get(d)).kind === 'duty';
        if (cc.has(dateStr)) {
            if (!duty(dateStr)) return cb(null);
            let start = dateStr;
            for (;;) {
                const prev = new Date(new Date(start + 'T12:00:00Z').getTime() - 86400000).toISOString().slice(0, 10);
                if (!duty(prev)) break;
                start = prev;
            }
            return cb(start);
        }
        db.all('SELECT anchor_date, days_on, days_off, effective_from FROM pilot_duty_rotation WHERE pilot_id=? ORDER BY effective_from ASC, id ASC', [pilotId], (err2, rotHist) => {
            if (err2) return cb(null);
            cb(_tourStartDateForServer(_resolveRotationAtServer(rotHist || [], dateStr), dateStr));
        });
    });
}
function _tourStartDateForServer(rotation, dateStr) {
    if (!rotation) return null;
    const period = rotation.days_on + rotation.days_off;
    if (period <= 0) return null;
    const anchor = new Date(rotation.anchor_date + 'T12:00:00Z');
    const d = new Date(dateStr + 'T12:00:00Z');
    const daysSince = Math.round((d - anchor) / 86400000);
    const cyclePos = ((daysSince % period) + period) % period;
    if (cyclePos >= rotation.days_on) return null;
    const tourStartOffset = daysSince - cyclePos;
    return new Date(anchor.getTime() + tourStartOffset * 86400000).toISOString().slice(0, 10);
}

// Haversine nearest-airport lookup against the existing _aptCoords table (already loaded for
// timezone/distance purposes elsewhere in this file) -- used only as NetJets auto-leg-creation's
// last-resort fallback when neither TFMS's filed route nor TFDM's parsed origin/dest has anything,
// so a landing position still becomes a real airport code instead of a dead end. Linear scan over
// ~85k entries is fine here -- this only runs once per detected landing, never in a tight loop.
function _findNearestAirportCode(lat, lon) {
    if (!isFinite(lat) || !isFinite(lon)) return null;
    let bestCode = null, bestDist = Infinity;
    const toRad = d => d * Math.PI / 180;
    for (const code in _aptCoords) {
        const [alat, alon] = _aptCoords[code];
        const dLat = toRad(alat - lat), dLon = toRad(alon - lon);
        const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat)) * Math.cos(toRad(alat)) * Math.sin(dLon / 2) ** 2;
        const dist = 2 * Math.asin(Math.min(1, Math.sqrt(a)));
        if (dist < bestDist) { bestDist = dist; bestCode = code; }
    }
    if (!bestCode) return null;
    // Prefer the 3-letter IATA-style form, consistent with how every other parser in this app
    // stores departure_airport/arrival_airport.
    return bestCode.length === 3 ? bestCode : (icaoToIataAirport(bestCode) || bestCode);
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

// ===== Airport coordinate / timezone database =====
// Build airport code → [lat, lon], timezone, and IATA↔ICAO maps.
// Phase 1: airports.dat (OpenFlights) — used for timezone data which OurAirports lacks.
// Phase 2: airports_raw.csv (OurAirports, ~85k) — broader coverage for coords.
const _aptCoords = {};
const _aptTimezone = {};
const _iataToIcaoApt = {};
const _icaoToIataApt = {};
try {
    const lines = fs.readFileSync(path.join(__dirname, 'data', 'airports.dat'), 'utf8').split('\n');
    for (const line of lines) {
        const p = line.split(',').map(s => s.replace(/^"|"$/g, ''));
        const iata = p[4]?.trim(), icao = p[5]?.trim();
        const lat = parseFloat(p[6]), lon = parseFloat(p[7]);
        const tz = p[11]?.trim();
        if (!isFinite(lat) || !isFinite(lon)) continue;
        if (iata && iata !== '\\N' && iata !== 'N/A') {
            _aptCoords[iata.toUpperCase()] = [lat, lon];
            if (tz && tz !== '\\N') _aptTimezone[iata.toUpperCase()] = tz;
        }
        if (icao && icao !== '\\N' && icao !== 'N/A') _aptCoords[icao.toUpperCase()] = [lat, lon];
        if (iata && iata !== '\\N' && icao && icao !== '\\N') {
            _iataToIcaoApt[iata.toUpperCase()] = icao.toUpperCase();
            _icaoToIataApt[icao.toUpperCase()] = iata.toUpperCase();
        }
    }
    console.log(`Airport DB (OpenFlights): ${Object.keys(_aptCoords).length} codes`);
} catch (e) {
    console.error('Could not load airports.dat:', e.message);
}
// Phase 2: supplement with OurAirports full dataset (ident, icao_code, gps_code indexed)
// Country and state for an airport (Year in Review's states-and-countries slide), from the same file.
const _aptRegion = {};
try {
    const rawLines = fs.readFileSync(path.join(__dirname, 'data', 'airports_raw.csv'), 'utf8').split('\n');
    // columns: id,ident,type,name,lat,lon,elev,continent,country,region,muni,sched,icao,iata,gps,local,...
    const localCandidates = []; // local_code entries, applied in a separate pass below -- see why
    for (let i = 1; i < rawLines.length; i++) {
        const cols = rawLines[i].split(',').map(s => s.replace(/^"|"$/g, '').trim());
        const ident = cols[1], icao = cols[12], iata = cols[13], gps = cols[14], local = cols[15];
        const lat = parseFloat(cols[4]), lon = parseFloat(cols[5]);
        if (!isFinite(lat) || !isFinite(lon)) continue;
        // Index by ident and gps_code (these are the ICAO-style identifiers pilots use)
        // ISO region (US-MO, CA-ON) for every code, even one an earlier file already gave coordinates.
        for (const code of [ident, icao, gps, iata]) {
            if (code && code !== 'N/A' && cols[9] && !_aptRegion[code.toUpperCase()]) _aptRegion[code.toUpperCase()] = cols[9];
        }
        for (const code of [ident, icao, gps]) {
            if (code && code !== 'N/A' && !_aptCoords[code.toUpperCase()])
                _aptCoords[code.toUpperCase()] = [lat, lon];
        }
        // Only index by proper iata_code (3-letter), not local_code (avoids PAN→Thailand conflict)
        if (iata && iata !== 'N/A' && iata.length === 3 && !_aptCoords[iata.toUpperCase()])
            _aptCoords[iata.toUpperCase()] = [lat, lon];
        // Build IATA↔ICAO maps where both exist
        if (iata && iata !== 'N/A' && iata.length === 3 && icao && icao !== 'N/A') {
            if (!_iataToIcaoApt[iata.toUpperCase()]) _iataToIcaoApt[iata.toUpperCase()] = icao.toUpperCase();
            if (!_icaoToIataApt[icao.toUpperCase()]) _icaoToIataApt[icao.toUpperCase()] = iata.toUpperCase();
        }
        if (local && local !== 'N/A') localCandidates.push([local.toUpperCase(), lat, lon]);
    }
    // local_code (bare FAA LID, e.g. "F70") pass -- same fix and same reasoning as
    // scripts/build-airports.js's own local_code pass (see its comment for the full story: a
    // NetJets leg into French Valley Airport had no coords anywhere in the app because
    // local_code was parsed but never indexed). Must run strictly AFTER every row's primary
    // fields have already claimed their codes above, never interleaved with that loop --
    // confirmed live the hard way there that an interleaved version let an explicitly
    // "[UNUSABLE]"-marked airstrip in Indonesia (local_code "SUS") clobber Kyle's own home
    // airport (KSUS, whose real code is also "SUS" via iata_code) purely by CSV row-order luck.
    for (const [code, lat, lon] of localCandidates) {
        if (!_aptCoords[code]) _aptCoords[code] = [lat, lon];
    }
    console.log(`Airport DB (OurAirports supplement): ${Object.keys(_aptCoords).length} total codes`);
} catch (e) {
    console.error('Could not load airports_raw.csv:', e.message);
}
// FAA NASR airport base data (data/nasr/airports.json, refreshed each 28-day cycle by
// scripts/update-nasr-airports.js): every US airport's current FAA/ICAO IDs, exact coordinates,
// and a timezone computed from them. Authoritative for US airports -- airports.dat is unmaintained
// and has no small fields (E38, 27K), OurAirports has no timezones. ICAO IDs are US-unique, so they
// always win; a bare FAA ID only fills an empty slot or replaces the same airport (<50 km) --
// never a different one abroad sharing the letters (CQF = Calais, HND = Tokyo).
try {
    const nasr = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', 'nasr', 'airports.json'), 'utf8'));
    const km = (a, b) => Math.hypot(a[0] - b[0], (a[1] - b[1]) * Math.cos(a[0] * Math.PI / 180)) * 111;
    let n = 0;
    for (const a of nasr.airports) {
        const ll = [a.lat, a.lon];
        if (a.icao) { _aptCoords[a.icao] = ll; if (a.tz) _aptTimezone[a.icao] = a.tz; }
        const existing = _aptCoords[a.faa];
        if (!existing || km(existing, ll) < 50) {
            _aptCoords[a.faa] = ll;
            if (a.tz) _aptTimezone[a.faa] = a.tz;
            if (a.icao) { _icaoToIataApt[a.icao] = _icaoToIataApt[a.icao] || a.faa; _iataToIcaoApt[a.faa] = _iataToIcaoApt[a.faa] || a.icao; }
        }
        n++;
    }
    console.log(`Airport DB (FAA NASR cycle ${nasr.cycle}): ${n} US airports`);
    _bootMark('airport tables loaded');
} catch (e) {
    console.error('Could not load data/nasr/airports.json:', e.message);
}
// Renamed airports newer than the bundled data: new code -> old code, copied onto the new one.
// KPBI (Palm Beach Intl) became KDJT -- EJA492 filed out of it on 11/3 with no coords/timezone.
const _AIRPORT_RENAMES = { DJT: 'PBI', KDJT: 'KPBI' };
for (const [neu, old] of Object.entries(_AIRPORT_RENAMES)) {
    if (!_aptCoords[neu] && _aptCoords[old]) _aptCoords[neu] = _aptCoords[old];
    if (!_aptTimezone[neu] && _aptTimezone[old]) _aptTimezone[neu] = _aptTimezone[old];
}

function iataToIcaoAirport(iata) {
    if (!iata) return null;
    const up = iata.toUpperCase();
    return _iataToIcaoApt[up] || (up.length === 3 ? 'K' + up : up);
}
function icaoToIataAirport(icao) {
    if (!icao) return null;
    const up = icao.toUpperCase();
    if (_icaoToIataApt[up]) return _icaoToIataApt[up];
    if (up.length === 4 && up.startsWith('K')) return up.slice(1); // US heuristic
    return up;
}

// Shared with _pollNetjetsLegCreation()'s own local norm3 -- extracted so a human's manual edit
// can be normalized the same way the auto-poller's own leg matching is. Confirmed real bug: a
// human-corrected segment stored "KBKV" (4-letter) while the poller always normalizes to "BKV"
// (3-letter), so _findExistingNetjetsLeg() never recognized the two as the same airport and kept
// creating fresh duplicate legs for a leg a human had already fixed.
// Stripping the K is only safe when the 3-letter code means the same airport. KCQF (Fairhope AL)
// -> "CQF" is Calais's IATA code; KBKV (Brooksville FL) -> "BKV" is in China. Back-to-back days
// of wrong timezones/coordinates (BKV on 11/2, CQF's 593-minute estimate on 11/3) came from that,
// so a colliding code keeps its K. Applies to bare 3-letter input too (TFMS's depArpt is the FAA
// code without the K). A blanket "prefer K" lookup was rejected: HND, PVG, DUB, PUJ and GCM all
// have US K-code namesakes, and airline pilots fly those.
function _kCodeCollides(c3) {
    const k = _aptCoords['K' + c3], bare = _aptCoords[c3];
    if (!k || !bare) return false;
    const dLat = k[0] - bare[0], dLon = (k[1] - bare[1]) * Math.cos(k[0] * Math.PI / 180);
    return Math.sqrt(dLat * dLat + dLon * dLon) * 111 > 50; // km, approx
}
function norm3Airport(a) {
    if (!a) return null;
    const raw = String(a).toUpperCase().trim();
    if (/^[A-Z0-9]{3}$/.test(raw)) return _kCodeCollides(raw) ? 'K' + raw : raw;
    if (/^K[A-Z0-9]{3}$/.test(raw)) { const bare = raw.slice(1); return _kCodeCollides(bare) ? raw : bare; }
    return icaoToIataAirport(raw) || raw;
}
// One key per real airport across code systems: an airline schedule's SCE is the feeds' KUNV/UNV
// (State College). Comparing origins as text threw away every feed answer for Drew's GJS4509
// SCE->ORD, so it read "departure due" in the air. Only for comparing; stored codes stay as the
// schedule has them, since the schedule feed writes them back on every sync.
function aptKey(a) {
    if (!a) return null;
    const raw = String(a).toUpperCase().trim();
    return norm3Airport(/^[A-Z0-9]{3}$/.test(raw) ? (_iataToIcaoApt[raw] || raw) : raw);
}
// True when either older rule (K stripped, or norm3Airport) or the airport key says so: it only ever
// adds matches to what each call site already accepted.
function sameAirport(a, b) {
    if (!a || !b) return false;
    const stripK = x => String(x).toUpperCase().trim().replace(/^K/, '');
    return stripK(a) === stripK(b) || norm3Airport(a) === norm3Airport(b) || aptKey(a) === aptKey(b);
}

// TFDM only covers towered airports, so a leg into or out of an untowered field (confirmed on
// EJA492 2026-11-02: 27K->LBE) never appears in tfdm.getAllLegs() at all -- and the leg creator
// only ever walked TFDM legs, so it was never created despite TFMS recording a real departure,
// radar track, and arrival. This adds TFMS-only legs in TFDM's own shape, but ONLY with real
// movement evidence (tfms.js's departedAt/arrivedAt/tracked) -- a merely-filed TFMS plan is
// exactly where stale alternates come from, and none of those ever get those messages.
// Proof a TFMS leg really flew: a departure/arrival event, a radar track, or a non-estimated
// arrival time (only arrivalInformation carries that -- covers legs recorded before the
// departedAt/arrivedAt/tracked fields existed, like N22QS ORL->TISX). Proof overrides a
// cancellation: NetJets cancels and re-files the same leg (EJA762 DJT->VDI, cancelled 23:49Z,
// departed 01:04Z) and sends cleanup cancellations after landing (N713QS PHOG->BFI).
function _tfmsLegArrived(t) { return !!(t && (t.arrivedAt || (t.timeOfArrival && t.timeOfArrivalEstimated === false))); }
function _tfmsLegFlown(t) { return !!(t && (t.departedAt || t.tracked || _tfmsLegArrived(t))); }
function _tfmsLegCancelled(t) { return !!(t && t.cancelled && !_tfmsLegFlown(t)); }
// Flown, and the TFMS entry is this leg's own flight: a city pair's entry can hold an older flight for days
// (research retention), and a dead plan today mustn't look flown because the route flew last week.
function _tfmsLegFlownNear(t, depMs) {
    return _tfmsLegFlown(t) && (depMs == null || t.scheduledDepMs == null || Math.abs(t.scheduledDepMs - depMs) <= 6 * 3600000);
}

// The TFMS plan for a leg: same airports, closest departure. A tail can hold one under its EJA
// callsign and one under its N-number. Shared by the leg creator and the Lookup so they agree.
function _tfmsPlanFor(plans, origin, dest, depMs) {
    const same = plans.filter(l => norm3Airport(l.origin) === norm3Airport(origin) && norm3Airport(l.dest) === norm3Airport(dest));
    if (same.length < 2 || depMs == null) return same[0] || null;
    const gap = l => l.scheduledDepMs == null ? Infinity : Math.abs(l.scheduledDepMs - depMs);
    return same.reduce((best, l) => gap(l) < gap(best) ? l : best);
}

// NetJets legs: one callsign flies every leg of the day, so "is it live", "is it parked" and "which
// route" only mean anything per leg. Everything that answers those for a NetJets leg goes through
// these three functions.
const NJ_CALLSIGN_RE = /^(EJA\d+|N\d+QS)$/;
const NJ_ETA_GRACE_MS = 30 * 60 * 1000;   // late or holding, but still believable
const NJ_SILENT_MS = 15 * 60 * 1000;      // TFMS sends track updates all flight; this long quiet means it stopped
const NJ_LEG_MATCH_MS = 12 * 3600000;     // further off than this is a different day's leg from the same airport

// TFMS doesn't always send an arrival (EJA23 E38->OKC: last message 11 minutes after departure, then
// nothing). With no end to that leg it stayed "being flown" for good and blocked every later leg.
function _njLegDone(t, legs, nowMs) {
    if (_tfmsLegArrived(t)) return true;
    if (!(t && (t.departedAt || t.tracked))) return false;
    const depMs = t.departedAt || t.scheduledDepMs || 0;
    if ((legs || []).some(o => o.key !== t.key && (o.departedAt || o.tracked || _tfmsLegArrived(o)) && (o.departedAt || o.scheduledDepMs || 0) > depMs)) return true;
    const etaMs = Date.parse(t.eta || t.routeEta || '') || 0;
    return !!etaMs && nowMs > etaMs + NJ_ETA_GRACE_MS && nowMs - (t.lastMsg || 0) > NJ_SILENT_MS;
}

// The leg the aircraft is on right now, if any.
function _njFlyingLeg(callsign, nowMs) {
    const legs = tfms.getAllLegTimes(callsign);
    return legs.filter(t => (t.departedAt || t.tracked) && !_njLegDone(t, legs, nowMs))
        .sort((a, b) => (b.departedAt || b.scheduledDepMs || 0) - (a.departedAt || a.scheduledDepMs || 0))[0] || null;
}

// TFMS's record of one scheduled leg: same origin, same destination when known (alternates are filed
// from one airport), closest arrival (or closest to now without one). A tail can leave the same
// airport twice in a week, so a far-off match is treated as no match.
function _njLegFor(callsign, origin, arrMs, dest) {
    if (!NJ_CALLSIGN_RE.test(String(callsign || '')) || !origin) return null;
    const exp = norm3Airport(origin);
    const all = tfms.getAllLegTimes(callsign).filter(l => norm3Airport(l.origin) === exp);
    const live = all.filter(l => !_tfmsLegCancelled(l));
    const open = live.length ? live : all;
    const toDest = dest ? open.filter(l => norm3Airport(l.dest) === norm3Airport(dest)) : [];
    const cands = toDest.length ? toDest : open;
    if (!cands.length) return null;
    const arrOf = l => Date.parse(l.eta || l.routeEta || '') || l.scheduledDepMs || 0;
    const depOf = l => l.departedAt || l.scheduledDepMs || Date.parse(l.etd || '') || 0;
    const gap = l => arrMs ? Math.abs(arrOf(l) - arrMs) : Math.abs(depOf(l) - Date.now());
    const best = [...cands].sort((a, b) => gap(a) - gap(b))[0];
    return gap(best) <= NJ_LEG_MATCH_MS ? best : null;
}

// Answers a NetJets leg without looking at any position, when the leg state already decides it.
// notThisLeg keeps these out of the per-callsign live cache, since they're only true for this leg.
function _njLegGate(callsign, origin, arrMs, nowMs, dest) {
    const leg = _njLegFor(callsign, origin, arrMs, dest);
    if (leg && _njLegDone(leg, tfms.getAllLegTimes(callsign), nowMs)) return { found: false, parked: true, notThisLeg: true };
    const flying = _njFlyingLeg(callsign, nowMs);
    if (flying && (leg ? flying.key !== leg.key : norm3Airport(flying.origin) !== norm3Airport(origin))) {
        return { found: false, notThisLeg: true, origin: flying.origin, dest: flying.dest, source: 'swim' };
    }
    return null;
}

// A leg that hasn't moved yet: its own filed route and no position, whatever the aircraft is doing.
function _njRouteOnly(callsign, origin, dest, arrMs) {
    const r = swim.getRouteForLeg(callsign, origin, dest, arrMs);
    if (!r?.route) return { found: false, source: 'swim' };
    resolveRouteWaypoints(r.routeParsed, callsign);
    return { found: false, hasRoute: true, route: r.route, routeParsed: r.routeParsed, sid: r.sid, star: r.star, origin: r.origin || origin, dest: r.dest || null, source: 'swim' };
}

// Where a pilot corrected a leg's arrival, that's where the tail went, whatever the feeds say. The
// leg key keeps the original departure, since a pilot's edit can rewrite the row's time.
function _pilotArrival(rows, leg) {
    const row = rows.find(r => r.auto_leg_edited && !r.auto_leg_cancelled && r.arrival_airport
        && norm3Airport(r.departure_airport) === norm3Airport(leg.origin)
        && Math.abs(Date.parse(String(r.auto_leg_key || '').split('@')[1]) - leg.scheduledDepMs) <= NETJETS_LEG_MATCH_TOLERANCE_MS);
    return row ? row.arrival_airport : null;
}

// When a leg really left: the TFMS departure message's time when there is one, else its scheduled time.
// TFDM can keep a stale first-plan time: EJA23 RSW->BDL sat at 17:00Z in TFDM but departed 20:06Z, so by
// scheduled time APF->RSW (17:18Z) looked like the last leg that moved, the chain started at RSW, and
// nothing after RSW->BDL (BDL->CHS->PHL->MDT->ERI) was added in advance. Only within 6h of the scheduled
// time, since a city pair's TFMS entry can hold an older flight.
function _njDepartedMs(l, tfmsLegTimes) {
    if (!l || l.scheduledDepMs == null) return l?.scheduledDepMs ?? null;
    const p = _tfmsPlanFor(tfmsLegTimes, l.origin, l.dest, l.scheduledDepMs);
    const dep = l.departedAt ?? p?.departedAt;
    // The real departure itself, not the later of it and the schedule: a stale TFDM time after an early
    // real departure (EJA23 ORF->CHS: TFDM 16:24Z, departed 15:15Z) pushed the chain past CHS->PHL (15:30Z).
    return Number.isFinite(dep) && Math.abs(dep - l.scheduledDepMs) <= 6 * 3600000 ? dep : l.scheduledDepMs;
}

function _tfmsOnlyFlownLegs(tfdmLegs, tfmsLegTimes, minDepMs, rows = [], startFrom = null) {
    const norm = norm3Airport;
    const out = [];
    for (const t of tfmsLegTimes) {
        if (t.scheduledDepMs == null || t.scheduledDepMs < minDepMs) continue;
        if (!_tfmsLegFlown(t)) continue;
        const o = norm(t.origin), d = norm(t.dest);
        // Only fill departures TFDM has no record of at all -- the same physical departure under
        // a different dest (TFDM's can be stale) is already handled by the dest-conflict logic,
        // and adding it twice would have the two fight over one row's arrival_airport.
        if (!o || tfdmLegs.some(l => norm(l.origin) === o && (norm(l.dest) === d
            || (l.scheduledDepMs != null && Math.abs(l.scheduledDepMs - t.scheduledDepMs) <= 60 * 60 * 1000)))) continue;
        out.push({ origin: t.origin, dest: t.dest, scheduledDepMs: t.scheduledDepMs, flightState: _tfmsLegArrived(t) ? 'ARRIVAL' : 'EN_ROUTE', tfmsOnly: true, cs: t.cs });
    }

    // In advance (requested directly): the earliest still-merely-filed plan departing from where
    // the tail is headed -- the dest of the latest leg already on the schedule (any TFDM leg, which
    // is created as soon as it's filed, or a proven TFMS one). Mack's E38->OKC shows once TFDM has
    // SAT->E38; a plan from anywhere else (DJT->CQF while the tail sits at LBE) stays hidden.
    //
    // Followed leg by leg (requested directly): NetJets files a whole day at once, so each added
    // leg's dest becomes the next anchor -- SAT->E38->OKC->TUL shows in full the evening before
    // instead of one leg at a time. Capped at 8 steps; each step must be later than the last.
    // TFDM can keep a plan at SCHEDULED after TFMS cancels it (EJA492's APF->RDU 21:00Z) -- never
    // anchor the chain on one of those, or the in-advance legs follow a plan that isn't happening.
    //
    // Walked one airport at a time from the last leg that really moved, taking the next departure
    // from wherever it's filed -- TFMS or TFDM. Anchoring on the latest TFDM leg instead jumped past
    // TFMS-only legs in between: EJA492's chain started at HOT->CLT (TFDM, 23:18Z) and skipped
    // LBE->DJT->CQF->HOT, so those legs never got their real times.
    const tfmsCancelled = l => tfmsLegTimes.some(t => norm(t.origin) === norm(l.origin) && norm(t.dest) === norm(l.dest) && _tfmsLegCancelled(t));
    const MOVING_RE = /RAMP_TAXI_OUT|AMA_TAXI_OUT|IN_DEPARTURE_QUEUE|DEPARTED|EN_ROUTE|ON_FINAL|ON_RUNWAY|ARRIVAL|TAXI_IN|LUAW/;
    const byTime = (a, b) => a.scheduledDepMs - b.scheduledDepMs;
    const pool = tfdmLegs.filter(l => !tfmsCancelled(l) && l.scheduledDepMs != null && l.dest);
    const byDeparted = (a, b) => _njDepartedMs(a, tfmsLegTimes) - _njDepartedMs(b, tfmsLegTimes);
    let anchor = [...pool.filter(l => MOVING_RE.test(l.flightState || '')), ..._collapseSameDepartureLegs(out, tfmsLegTimes)]
        .filter(l => l.scheduledDepMs != null && l.dest).sort(byDeparted).pop()
        // Nothing has moved this tour: start where the tail is (its last real flight before the tour),
        // not the first filed leg. On Mack's day 1 that was a stale RIC->SDF, and the chain never
        // reached HOU->FTW->COS from Houston, where EJA17 actually sat.
        || startFrom
        || pool.slice().sort(byTime)[0]; // nothing known at all: start from the first filed leg
    for (let step = 0; anchor && anchor.dest && step < 12; step++) {
        const here = norm(_pilotArrival(rows, anchor) || anchor.dest), after = _njDepartedMs(anchor, tfmsLegTimes);
        const fromTfms = tfmsLegTimes
            .filter(t => !t.cancelled && !_tfmsLegFlown(t) && t.scheduledDepMs != null && t.scheduledDepMs > after
                && t.scheduledDepMs >= minDepMs && norm(t.origin) === here && t.dest && !NETJETS_PLACEHOLDER_APT_RE.test(t.dest))
            .map(t => ({ ms: t.scheduledDepMs, tfdm: null, t }));
        const fromTfdm = pool.filter(l => norm(l.origin) === here && l.scheduledDepMs > after)
            .map(l => ({ ms: l.scheduledDepMs, tfdm: l, t: null }));
        // earliest next departure; on a tie TFDM's own leg wins (it's already a candidate)
        // A plan 3h past departure that never moved was dropped, so one still ahead is taken first.
        const options = [...fromTfdm, ...fromTfms].sort((a, b) => (a.ms - b.ms) || (a.tfdm ? -1 : 1));
        const next = options.find(o => o.ms > Date.now() - 3 * 3600000 || (o.tfdm && MOVING_RE.test(o.tfdm.flightState || ''))) || options[0];
        if (!next) break;
        if (next.tfdm) { anchor = next.tfdm; continue; }
        const leg = { origin: next.t.origin, dest: next.t.dest, scheduledDepMs: next.ms, flightState: 'SCHEDULED', tfmsOnly: true, inAdvance: true, cs: next.t.cs };
        // TFDM already has this departure (same origin, within 1h): it's the candidate, not a copy
        if (!pool.some(l => norm(l.origin) === here && Math.abs(l.scheduledDepMs - next.ms) <= 60 * 60 * 1000)) out.push(leg);
        anchor = leg;
    }
    return out;
}

// The legs the tail is set to fly next: from the dest of the last leg that really moved, the
// earliest uncancelled departure from each airport in turn. The chain-consistency filter leaves
// these alone, because a tail often goes back through an airport it left earlier in the tour
// (EJA23 LAS->LAX->LAS). A stale plan from somewhere the tail isn't headed (RSW->APF) isn't on it.
// A leg 3h past departure that never moved is a dropped plan, so the chain doesn't follow it.
function _netjetsUpcomingChain(legs, tfmsLegTimes, movedRe, rows = [], now = Date.now(), startFrom = null) {
    const norm = norm3Airport;
    const planFor = l => {
        const p = _tfmsPlanFor(tfmsLegTimes, l.origin, l.dest, l.scheduledDepMs);
        return p && Math.abs((p.scheduledDepMs ?? Infinity) - l.scheduledDepMs) <= 6 * 3600000 ? p : null;
    };
    const moved = l => movedRe.test(l.flightState || '') || _tfmsLegFlown(planFor(l));
    const byTime = (a, b) => a.scheduledDepMs - b.scheduledDepMs;
    const usable = legs.filter(l => l.scheduledDepMs != null && l.dest);
    // Nothing moved this tour: the tail's last real flight before it (same start as _tfmsOnlyFlownLegs).
    const last = usable.filter(moved).sort((a, b) => _njDepartedMs(a, tfmsLegTimes) - _njDepartedMs(b, tfmsLegTimes)).pop() || startFrom; // by real departure, see _njDepartedMs
    const chain = { legs: new Set(), stops: [] };
    if (!last) return chain;
    let here = norm(_pilotArrival(rows, last) || last.dest), after = _njDepartedMs(last, tfmsLegTimes);
    chain.stops.push({ airport: here, fromMs: after });
    for (let step = 0; step < 12; step++) {
        const next = usable.filter(l => norm(l.origin) === here && l.scheduledDepMs > after && l.scheduledDepMs > now - 3 * 3600000
            && !moved(l) && !_tfmsLegCancelled(planFor(l))).sort(byTime)[0];
        if (!next) break;
        chain.legs.add(next);
        here = norm(next.dest);
        after = next.scheduledDepMs;
        chain.stops.push({ airport: here, fromMs: after });
    }
    return chain;
}

// Where the chain puts the tail when this leg departs, if that isn't the leg's origin. Null before the
// chain starts. Past its last leg the tail is still at the last stop until something new is filed from
// there, so a later plan from another airport makes no sense and is hidden; once a connecting leg is
// filed the chain reaches it and it shows again (decided every poll). It used to be "a gap hides nothing":
// after NetJets cancelled Brian's PHL->MDT (12/6) the chain stopped at PHL and leftover IND->ORD and
// MDT->ERI showed on his schedule. Row times run a few minutes after a plan's scheduled time, hence the
// same-departure tolerance.
function _netjetsTailElsewhere(chain, origin, depMs) {
    const stops = chain.stops;
    // The start is always real: the last leg that flew, the tail's last FAA-seen position, or the start
    // airport the pilot was briefed (used only when something is filed from it, _njChainStart).
    if (!stops.length || depMs < stops[0].fromMs) return null;
    const at = ms => [...stops].reverse().find(s => s.fromMs <= ms)?.airport;
    const where = at(depMs);
    return where === origin || at(depMs - NETJETS_SAME_DEPARTURE_TOLERANCE_MS) === origin ? null : where;
}

// Research/validation tool for /crew-roster/netjets-lookup: a read-only simulation of
// _pollNetjetsLegCreation()'s own chain-consistency filter (same REALLY_DEPARTED_RE /
// confirmedDepartureByOrigin logic, same same-origin/same-departure-instant dest-conflict
// collapse as _findExistingNetjetsLeg), so "what would actually become a real segment" can be
// tested against the whole research-mode fleet, not just the one or two real tours this app
// currently has on duty. Never touches the database -- a pure display-time computation.
const NETJETS_DISPLAY_SAME_DEPARTURE_TOLERANCE_MS = 15 * 60 * 1000;
function resolveNetjetsLegsForDisplay(allLegs, tfmsLegTimes) {
    const norm = norm3Airport;
    const REALLY_DEPARTED_RE = /RAMP_TAXI_OUT|AMA_TAXI_OUT|IN_DEPARTURE_QUEUE|DEPARTED|EN_ROUTE|ON_FINAL|ON_RUNWAY|ARRIVAL|TAXI_IN|LUAW/;
    const confirmedDepartureByOrigin = new Map();
    for (const l of allLegs) {
        const o = norm(l.origin);
        if (!o || !REALLY_DEPARTED_RE.test(l.flightState || '') || l.scheduledDepMs == null) continue;
        const existing = confirmedDepartureByOrigin.get(o);
        if (existing == null || l.scheduledDepMs < existing) confirmedDepartureByOrigin.set(o, l.scheduledDepMs);
    }
    const upcomingChain = _netjetsUpcomingChain(allLegs, tfmsLegTimes, REALLY_DEPARTED_RE);

    const out = [];
    for (const leg of allLegs) {
        const origin = norm(leg.origin);
        if (!origin) continue;
        const flightState = leg.flightState || '';
        // Confirmed real on EJA492: TFDM's own dest can be stale -- it never updated TEB>RSW to
        // TEB>APF even though TFMS's own later, more-confirmed amendment (etaType ACTUAL, a
        // non-estimated timeOfArrival, same GUFI) clearly shows the real destination became APF.
        // Matching tfmsLegTimes by an EXACT dest string to TFDM's possibly-stale dest only ever
        // finds the superseded entry. Instead, gather every TFMS entry for this same origin within
        // the same departure-instant tolerance used for a dest conflict elsewhere, and trust
        // whichever was updated most recently -- that one's own dest is the real current answer,
        // not TFDM's.
        const candidateLegTimes = tfmsLegTimes.filter(l => norm(l.origin) === origin
            && l.scheduledDepMs != null && leg.scheduledDepMs != null
            && Math.abs(l.scheduledDepMs - leg.scheduledDepMs) <= NETJETS_DISPLAY_SAME_DEPARTURE_TOLERANCE_MS);
        const legTimes = candidateLegTimes.length
            ? candidateLegTimes.reduce((best, l) => (l.lastMsg || 0) > (best.lastMsg || 0) ? l : best)
            : (_tfmsPlanFor(tfmsLegTimes, origin, leg.dest, leg.scheduledDepMs) || {});
        const dest = norm(legTimes.dest) || norm(leg.dest);
        const depTime = legTimes.etd || legTimes.airlineOutTime || legTimes.igtd || leg.offBlockTime || null;
        if (!depTime) { out.push({ origin, dest, depTime: null, flightState, status: 'no-time', reason: 'nothing usable to anchor this leg by yet' }); continue; }
        const depMs = new Date(depTime).getTime();

        if (dest) {
            const destDepartedMs = confirmedDepartureByOrigin.get(dest);
            if (destDepartedMs != null && depMs >= destDepartedMs && !REALLY_DEPARTED_RE.test(flightState) && !_tfmsLegFlownNear(legTimes, leg.scheduledDepMs) && !upcomingChain.legs.has(leg)) { // same as the poller's filter
                out.push({ origin, dest, depTime, flightState, status: 'filtered', reason: `tail already really left ${dest} before this` });
                continue;
            }
        }
        if (_tfmsLegCancelled(legTimes)) { out.push({ origin, dest, depTime, flightState, status: 'cancelled', reason: 'NetJets flightPlanCancellation' }); continue; }
        const tailAt = !upcomingChain.legs.has(leg) && !REALLY_DEPARTED_RE.test(flightState) && !_tfmsLegFlown(legTimes) ? _netjetsTailElsewhere(upcomingChain, origin, depMs) : null;
        if (tailAt) { out.push({ origin, dest, depTime, flightState, status: 'filtered', reason: `hidden: its chain has the tail at ${tailAt} then` }); continue; }

        out.push({
            origin, dest, depTime, flightState, status: 'real', reason: null,
            arrTime: legTimes.eta || legTimes.routeEta || legTimes.airlineInTime || legTimes.airlineOnTime || leg.estArrivalTime || null,
            // Raised directly: "resolved" (passed the chain-consistency filter) is not the same
            // claim as "actually confirmed flown" -- confirmed real tail-23 case: 3 legs resolved
            // for 11/1, FlightAware shows nothing flown since 10/31. A leg only ever gets this
            // true once TFDM itself reports real movement (taxi-out or later), never just from
            // surviving the filter.
            confirmed: REALLY_DEPARTED_RE.test(flightState),
        });
    }

    // Collapse same-origin/same-departure-instant dest conflicts down to the latest telling --
    // same reasoning as _findExistingNetjetsLeg's diversion/inserted-stop handling.
    const merged = [];
    for (const r of out) {
        if (r.status !== 'real') { merged.push(r); continue; }
        const dup = merged.find(m => m.status === 'real' && m.origin === r.origin && m.depTime && r.depTime && Math.abs(new Date(m.depTime) - new Date(r.depTime)) <= NETJETS_DISPLAY_SAME_DEPARTURE_TOLERANCE_MS);
        if (dup) { dup.supersededDest = dup.dest; dup.dest = r.dest; dup.arrTime = r.arrTime; continue; }
        merged.push(r);
    }
    merged.sort((a, b) => new Date(a.depTime || 0) - new Date(b.depTime || 0));

    // Raised directly: "if they did TEB-APF then any flight after that which doesn't include
    // APF [as its origin] doesn't make sense." The dest-side filter above only catches a
    // candidate ARRIVING somewhere the tail already left; this is the missing other direction --
    // a candidate DEPARTING from somewhere the tail was never confirmed to be at all (RSW->APF,
    // the exact stale alternate plan from the original report: RSW never appears anywhere in
    // this tail's real confirmed chain at all).
    //
    // First, propagate confirmation backward through the chain -- a leg with no direct TFDM
    // evidence of its own (still just FILED/SCHEDULED) is nonetheless real once the very next
    // leg in sequence is confirmed and chains onto it (its dest matches that next leg's origin):
    // the aircraft had to fly this one to reach the next leg's confirmed position. Confirmed
    // real on EJA492: APF->BKV never shows its own TFDM movement, but BKV->RDU does (EN_ROUTE).
    const realLegs = merged.filter(r => r.status === 'real');
    for (let i = realLegs.length - 2; i >= 0; i--) {
        const cur = realLegs[i], next = realLegs[i + 1];
        if (next.confirmed && !cur.confirmed && cur.dest && cur.dest === next.origin) cur.confirmed = true;
    }

    // Now that confirmation is as complete as the evidence allows, filter any remaining
    // non-confirmed candidate whose own origin was never one of the tail's confirmed airports,
    // as long as a confirmed leg exists at or before its own scheduled departure with a
    // DIFFERENT destination -- the aircraft can't depart from a place it was never confirmed to
    // have reached by then.
    const confirmedAirports = new Set();
    for (const r of realLegs) if (r.confirmed) { if (r.origin) confirmedAirports.add(r.origin); if (r.dest) confirmedAirports.add(r.dest); }
    // Oldest first, and a leg that passes makes its own destination reachable: the second leg of a
    // future day starts where the first one ends, not where the tail was last confirmed (165 PHL->FLL
    // then FLL->TEB, with FLL->TEB flagged because the tail was last confirmed at PHL).
    for (const r of realLegs) {
        if (r.confirmed || !r.origin) continue;
        if (confirmedAirports.has(r.origin)) { if (r.dest) confirmedAirports.add(r.dest); continue; }
        const priorConfirmed = realLegs
            .filter(c => c.confirmed && c.depTime && r.depTime && new Date(c.depTime).getTime() <= new Date(r.depTime).getTime())
            .sort((a, b) => new Date(b.depTime) - new Date(a.depTime))[0];
        if (priorConfirmed && priorConfirmed.dest !== r.origin) {
            r.status = 'filtered';
            r.reason = `origin ${r.origin} never confirmed -- tail was last confirmed at ${priorConfirmed.dest} by then`;
        } else if (r.dest) {
            confirmedAirports.add(r.dest);
        }
    }

    return merged;
}

// Operating code aliases for eCrew airlines, keyed by main ICAO code.
// Each alias maps a prefix found in the schedule → the ICAO prefix to store.
// Numeric-only codes always get the main ICAO prefix.
const ECREW_IATA_ALIASES = {
    'SCX': { 'SY': 'SCX' },                         // Sun Country: SY → SCX
    'GTI': { 'PAC': 'PAC', '5Y': 'GTI', 'PO': 'PAC' }, // Atlas: PAC stays PAC, 5Y→GTI, PO (Polar IATA)→PAC
};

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

function autoDetectParser(filename, fileContent) {
    if (filename.endsWith('.vcs') || fileContent.includes('PRODID:SkyWest Inc SkedPlus+')) {
        const events = parseVCS_skywest(fileContent);
        if (events.length > 0) return { parser: 'vcs_skywest', events };
    }
    if (filename.endsWith('.ics')) {
        const rbEvents  = parseRosterBusterICS(fileContent);
        const stdEvents = parseICS(fileContent);
        if (rbEvents.length > 0 && rbEvents.length >= stdEvents.length)
            return { parser: 'ics_rosterbuster', events: rbEvents };
        return { parser: 'ics', events: stdEvents };
    }
    if (filename.endsWith('.csv')) {
        let swEvents = [], csvEvents = [];
        try { swEvents  = parseCSV_skywest(fileContent); } catch (_) {}
        try { csvEvents = parseCSV(fileContent, '');     } catch (_) {}
        if (swEvents.length > csvEvents.length) return { parser: 'csv_skywest', events: swEvents };
        if (csvEvents.length > 0)               return { parser: 'csv_republic', events: csvEvents };
    }
    return { parser: null, events: [] };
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

// Admin-only: full pilot rows including the login token (used by the admin panel to show/copy
// each pilot's personal link). Gated on admin specifically -- this used to be wide open to any
// unauthenticated caller, which leaked every pilot's token to anyone who found the URL.
app.get('/api/pilots', (req, res) => {
    const db = getDB();
    _resolvePilotToken(req.query.token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        if (callerKey !== 'admin') return res.status(403).json({ error: 'Admin access required' });
        db.all(`SELECT * FROM pilots WHERE pilot_key != 'admin' ORDER BY name`, (err, rows) => {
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
const VIEWER_PENDING_LIMIT = 5;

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

// ── Admin friend management ────────────────────────────────────────────────
// Lets admin directly assign/remove a friendship between any two pilots, bypassing the
// request/accept flow entirely -- the equivalent of the seed migration's "already accepted,
// no human approval needed" posture, but usable any time from the admin panel instead of only
// once at login. Every endpoint here requires callerKey === 'admin'; viewers don't get this.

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
                res.json({ success: true, removed: this.changes > 0 });
            }
        );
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
        db.run(`UPDATE pilots SET hidden_crew=? WHERE pilot_key=?`, [JSON.stringify(arr), myKey], err => {
            if (err) return res.status(500).json({ error: err.message });
            res.json({ success: true });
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
app.post('/api/pilots/:pilotKey/upload', upload.single('file'), async (req, res) => {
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
                events = parserType === 'csv_skywest'
                    ? parseCSV_skywest(fileContent)
                    : parseCSV(fileContent, airlineCode);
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

    db.get('SELECT id, parser_type FROM pilots WHERE pilot_key = ?', [pilotKey], (err, pilot) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!pilot) return res.status(404).json({ error: 'Pilot not found' });

        const tripValue = is_personal ? 'PERSONAL' : is_commute ? 'COMMUTE' : null;
        const blockMin = (block_minutes != null && block_minutes > 0) ? Math.round(block_minutes) : null;
        // A NetJets work leg typed as "CQF" must become KCQF, not Calais. Personal and commute
        // flights are airline tickets with real IATA codes, so PUJ stays Punta Cana, not KPUJ.
        const njWork = pilot.parser_type === 'manual_netjets' && !tripValue;
        const cleanApt = a => !a ? null : njWork ? norm3Airport(a) : a.trim().toUpperCase();

        db.run(
            `INSERT INTO segments (pilot_id, type, departure_time, arrival_time, departure_airport, arrival_airport, flight_number, tail, trip, is_dh, is_manual, block_minutes)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
            [pilot.id, dbType, departure_time, arrival_time || null,
             cleanApt(departure_airport), cleanApt(arrival_airport),
             flight_number || null, tail || null, tripValue, is_dh ? 1 : 0, blockMin],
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

    db.get('SELECT id, parser_type FROM pilots WHERE pilot_key = ?', [pilotKey], (err, pilot) => {
        if (err) return res.status(500).json({ error: err.message });
        if (!pilot) return res.status(404).json({ error: 'Pilot not found' });

        const tripValue = is_personal ? 'PERSONAL' : is_commute ? 'COMMUTE' : null;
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
            [dbType, departure_time, arrival_time || null,
             finalDepArpt ? finalDepArpt.trim().toUpperCase() : null,
             finalArrArpt ? finalArrArpt.trim().toUpperCase()   : null,
             flight_number || null, tail || null, tripValue, is_dh ? 1 : 0, blockMin,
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
    _resolvePilotToken(token, db, (status, msg, callerKey) => {
        if (status) return res.status(status).json({ error: msg });
        const isAdmin = callerKey === 'admin';
        if (!isAdmin && callerKey !== pilotKey) return res.status(403).json({ error: 'Not authorized to edit this pilot' });
        if (!cleanText(name)) return res.status(400).json({ error: 'name required' });
        const newBase = cleanAirport(base);

        function applyUpdate() {
            const sql = isAdmin
                ? `UPDATE pilots SET name=?, base=?, home_airport=?, role=?, parser_type=?, airline_code=? WHERE pilot_key=?`
                : `UPDATE pilots SET name=?, base=?, home_airport=?, parser_type=?, airline_code=? WHERE pilot_key=?`;
            const params = isAdmin
                ? [cleanText(name), newBase, cleanAirport(homeAirport),
                   cleanText(role, 40), (parserType || 'other').trim(), cleanText(airlineCode, 8).toUpperCase(), pilotKey]
                : [cleanText(name), newBase, cleanAirport(homeAirport),
                   (parserType || 'other').trim(), cleanText(airlineCode, 8).toUpperCase(), pilotKey];
            db.run(sql, params, function(err) {
                if (err) return res.status(500).json({ error: err.message });
                if (this.changes === 0) return res.status(404).json({ error: 'Pilot not found' });
                res.json({ success: true });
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

// The pilot is leaving this tail: a leg that hasn't departed comes off the schedule, the rest are done.
function _closeOutTourLegs(db, pilotId, keyLike, cb) {
    db.run(`UPDATE segments SET auto_leg_cancelled=1 WHERE pilot_id=? AND auto_leg_key LIKE ? AND auto_leg_complete=0 AND auto_leg_cancelled=0 AND departure_time>?`,
        [pilotId, keyLike, new Date().toISOString()], () => {
            db.run(`UPDATE segments SET auto_leg_complete=1 WHERE pilot_id=? AND auto_leg_key LIKE ? AND auto_leg_complete=0`, [pilotId, keyLike], () => cb());
        });
}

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

// Used by _handlePilotUpload()'s manual_netjets branch -- upserts one row per day (ON CONFLICT
// so re-uploading the same month, or a corrected re-send, updates in place rather than
// duplicating).
function _saveCcScheduleDays(db, pilotId, days, cb) {
    const stmt = db.prepare(`INSERT INTO pilot_cc_schedule_day (pilot_id, date, status) VALUES (?, ?, ?)
            ON CONFLICT(pilot_id, date) DO UPDATE SET status=excluded.status`);
    for (const d of days) stmt.run(pilotId, d.date, d.status);
    stmt.finalize(cb);
}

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

// ICS sync endpoint — saves URL then delegates to syncPilotICS. Was previously callable by
// anyone with no token at all -- also let an attacker point any pilot's auto-sync at a URL of
// their choosing (the server fetches it unconditionally), not just overwrite the schedule once.
// Now gated the same as the other pilot-scoped write endpoints (admin, or the pilot syncing
// their own schedule).
app.post('/api/pilots/:pilotKey/sync-ics', async (req, res) => {
    const { pilotKey } = req.params;
    if (pilotKey === 'admin') return res.status(403).json({ error: 'Not allowed' });
    const { url, token } = req.body;
    if (!url) return res.status(400).json({ error: 'url is required' });

    const db = getDB();
    _resolvePilotToken(token, db, async (status, msg, callerKey) => {
    if (status) return res.status(status).json({ error: msg });
    if (callerKey !== 'admin' && callerKey !== pilotKey) return res.status(403).json({ error: 'Not authorized to sync this pilot\'s schedule' });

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
        res.json({ url: data?.url || null });
    });
    });
});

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

// Schedaero sync — fetch one month using credentials from request body
app.post('/api/pilots/kyle/sync-schedaero', requireKyle, async (req, res) => {
    const { cookie, schedaeroUrl, apiToken, month, year } = req.body;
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
        const months = [];
        const back  = parseInt(creds.monthsBack)  || 0;
        const ahead = parseInt(creds.monthsAhead) || 3;
        for (let i = -back; i < ahead; i++) {
            const d = new Date(now.getFullYear(), now.getMonth() + i, 1);
            months.push({ month: d.getMonth() + 1, year: d.getFullYear() });
        }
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

// Stored key is "callsign|scheduledArrMs", not bare callsign -- see app.html's
// _landedEarlyKey()/_isLandedEarly() for why: a same-day round trip can reuse one real flight
// number both directions (confirmed live: Delta's DL2417 both ATL-MDW and MDW-ATL), and a
// bare-callsign key let one leg landing early mark BOTH legs early-landed.
app.post('/api/early-landing', express.json(), (req, res) => {
    const { callsign, date, arrMs, token } = req.body || {};
    if (!callsign || !date) return res.status(400).json({ error: 'missing fields' });
    _resolvePilotToken(token, getDB(), status => {
        if (status) return res.status(status).json({ error: 'Authentication required' });
        const cs = callsign.toUpperCase().trim();
        if (!_earlyLandings[date]) _earlyLandings[date] = new Set();
        _earlyLandings[date].add(`${cs}|${arrMs || ''}`);
        res.json({ ok: true });
    });
});

app.get('/api/early-landings', (req, res) => {
    const { date } = req.query;
    if (!date) return res.json({ callsigns: [] });
    const set = _earlyLandings[date];
    res.json({ callsigns: set ? [...set] : [] });
});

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

// Lets the day map confirm which flights already parked server-side, so a page load mid-grace-window
// doesn't treat a landed flight as still airborne (the client's own _confirmedParked set starts empty).
app.get('/api/flight-status', (req, res) => {
    const list = String(req.query.callsigns || '').split(',')
        .map(s => s.toUpperCase().replace(/\s/g, '')).filter(Boolean).slice(0, 50);
    // Parallel list, same order/length as callsigns -- the caller's own known scheduled
    // departure airport for the SPECIFIC leg it's asking about each callsign for. See
    // matchesExpectedOrigin()'s own comment for the full reasoning (same fix as
    // /api/live-position, applied here too): this endpoint is batched across many callsigns
    // with zero per-leg context otherwise, so a real-world reuse of a flight number that isn't
    // even in CrewSync's own data at all (confirmed live: Republic's real TUL-LGA return under
    // Sam's own RPA4605) had no way to be told apart from the leg actually being asked about --
    // the day map kept showing "in the air" for Sam's already-landed LGA-TUL leg because this
    // endpoint's live/airborne/parked arrays have no concept of "which direction."  Optional and
    // best-effort: a blank or missing entry for a given callsign is permissive (unfiltered),
    // same "fail open on missing data" posture as everywhere else in this file.
    const origins = String(req.query.origins || '').split(',').map(s => s.toUpperCase().trim());
    const expectedOrigin = {};
    list.forEach((cs, i) => { if (origins[i]) expectedOrigin[cs] = origins[i]; });
    const normApt = a => String(a || '').toUpperCase().replace(/^K/, '');
    const originOk = (cs, actualOrigin) => {
        const exp = expectedOrigin[cs];
        if (!exp || !actualOrigin) return true;
        return sameAirport(actualOrigin, exp);
    };
    const now = Date.now();
    // Parallel to origins -- each callsign's own scheduled arrival (ISO), for the SPECIFIC leg
    // being asked about. Confirmed live on Brett's DH on AAL2987 (PHL-CVG): his real leg landed
    // on schedule, but the server's _everAirborneCallsigns/_everAirborneOrigin evidence is a flat
    // 12h TTL with no per-leg expiry, and American reused AAL2987 that same evening for the real
    // CVG-PHL return -- which happens to ALSO touch PHL, so the origin check alone couldn't tell
    // them apart (matchesExpectedOrigin correctly rejects it for /api/live-position's real-time
    // POSITION check, which has no such ambiguity, but this endpoint's airborne/times fields fall
    // back to the stale evidence proxy whenever tfms.js has no route-derived origin cached for
    // the CURRENT message). Once well past the caller's own expected arrival with nothing
    // currently, freshly confirming it (a real live position seen in the last 3 min, itself
    // origin-checked), the old evidence is almost certainly about a later, unrelated flight under
    // the same number and gets excluded rather than left to coast on a flat TTL. Same 90-minute
    // grace as the client's own LATE_ARRIVAL_GRACE_MS, so a genuinely late arrival within that
    // window is unaffected. Optional and permissive like origins -- a missing arrival for a given
    // callsign just skips this check for it.
    const ARRIVAL_STALE_GRACE_MS = 90 * 60 * 1000;
    const arrivals = String(req.query.arrivals || '').split(',');
    const expectedArrival = {};
    list.forEach((cs, i) => { const t = arrivals[i] ? Date.parse(arrivals[i]) : NaN; if (!isNaN(t)) expectedArrival[cs] = t; });
    // Parallel to origins: the leg's scheduled departure (ISO). See parkedForLeg()/airborneForLeg().
    const deps = String(req.query.deps || '').split(',');
    const expectedDep = {};
    list.forEach((cs, i) => { const t = deps[i] ? Date.parse(deps[i]) : NaN; if (!isNaN(t)) expectedDep[cs] = t; });
    const parkedHere = cs => isParked(cs) && parkedForLeg(cs, expectedDep[cs]);
    const notStale = cs => {
        const exp = expectedArrival[cs];
        if (!exp) return true;
        if (now < exp + ARRIVAL_STALE_GRACE_MS) return true;
        const c = _liveCache[cs];
        return !!(c && c.data?.found && now - c.ts < 3 * 60 * 1000 && originOk(cs, c.data?.origin));
    };
    // Excludes anything currently confirmed parked -- airborne (below) already did this, live
    // didn't, which is how a callsign could show up in BOTH parked and live at once: a stale
    // _liveCache entry from just before parked-detection fired (parked flights short-circuit
    // /api/live-position's own handler before it ever writes a fresh cache entry, so the old
    // "found" one just sits there until its own recency window lapses on its own). Confirmed
    // live: _legState()'s parked->completed rule requires !liveSeen specifically so it never
    // overrides a genuinely still-flying aircraft -- but that same guard let a landed flight's
    // stale "live" flag block it from ever being marked completed, showing IN THE AIR instead.
    const live = list.filter(cs => {
        if (parkedHere(cs)) return false;
        const c = _liveCache[cs];
        return c && c.data?.found && now - c.ts < 3 * 60 * 1000 && originOk(cs, c.data?.origin);
    });
    // tfms.js parses the real origin out of its own route string (routeOrigin(), see its own
    // comment) and rejects a mismatched message at ingestion time via
    // setRelevantOrigins()/isExpectedOrigin() -- this is the defense-in-depth check on the way
    // out, for messages that slipped in before the relevant set existed or whatever else.
    // tfdm.getFlightInfo(cs)?.origin is a second, independent real-evidence source (TFDM reports
    // actual origin/dest per flight, separately from TFMS's filed-route parsing) -- confirmed live
    // on Brett's AAL2987 (PHL-CVG DH): TFMS had no route-derived origin cached for the real CVG-PHL
    // return flight reusing that callsign, but TFDM did (origin:"KCVG"), correctly mismatching
    // Brett's expected PHL. Both are tried before falling back to the older _everAirborneOrigin/
    // _parkedOrigin proxy (confirmed, live-evidence-sourced origin of whichever leg this callsign's
    // airborne/parked evidence actually belongs to) -- that fallback is a known false correlation
    // (see "Same-day round trip sharing one callsign" in CLAUDE.md): it's frozen at whichever leg
    // was first confirmed airborne under this callsign and never corrected afterward, so it can
    // coincidentally match a pilot's own expected origin even when current evidence belongs to an
    // entirely different, later flight reusing the same number (exactly what happened here -- the
    // return leg's arrival airport is the same as Brett's own leg's departure airport). Permissive
    // when nothing is known at all -- no data means no way to cross-check, not a reason to hide
    // real TFMS data for a genuinely untracked flight.
    const resolveKnownOrigin = cs => tfms.getFlightData(cs)?.origin || tfdm.getFlightInfo(cs)?.origin || null;
    const originCheckOk = cs => {
        const realOrigin = resolveKnownOrigin(cs);
        if (realOrigin) return originOk(cs, realOrigin);
        return originOk(cs, _everAirborneOrigin[cs]) && originOk(cs, _parkedOrigin[cs]);
    };
    const normApt2 = a => a ? String(a).toUpperCase().replace(/^K/, '') : null;
    // NetJets: one callsign flies every leg of the day, so the per-callsign evidence above (one
    // frozen airborne origin, TFMS's flat times = the latest-filed leg) describes whichever leg
    // happened to write it last. Confirmed 2026-11-03: EJA23 SAT->E38 showed "departure due" on
    // short final -- the airborne evidence said "from E38" and the flat times were E38->OKC's.
    // TFMS's per-leg store knows this exact leg departed / was on radar / arrived, so it answers
    // for that leg directly (closest expected arrival if two legs share the origin).
    const njLeg = cs => _njLegFor(cs, expectedOrigin[cs], expectedArrival[cs]);
    const njLegOf = {};
    for (const cs of list) { const l = njLeg(cs); if (l) njLegOf[cs] = l; }
    const times = {};
    const tfmsDeparted = new Set();
    const airborneSinceDep = (ms, depMs) => depMs == null || ms >= depMs - 90 * 60000;
    for (const cs of list) {
        const nl = njLegOf[cs];
        if (nl) {
            const t = { etd: nl.etd || nl.igtd || null, eta: nl.eta || nl.routeEta || null, airlineOnTime: null, airlineInTime: null };
            if (t.etd || t.eta) times[cs] = t;
            continue;
        }
        if (!originCheckOk(cs) || !notStale(cs)) continue;
        // Leg-matched entry preferred over the flat tfms.getFlightTimes(cs) -- same reasoning as
        // withTfdmInfo()'s own leg-aware delay/phase fix: a callsign with several concurrently
        // filed legs (NetJets) can have the flat cache reflecting a DIFFERENT leg's times than
        // the one this specific expectedOrigin is actually asking about.
        const exp = expectedOrigin[cs];
        const legMatch = exp ? tfms.getAllLegTimes(cs).find(l => sameAirport(l.origin, exp)) : null;
        const t = legMatch || tfms.getFlightTimes(cs);
        // airlineOnTime/airlineInTime are the airline's own real OOOI report (actual touchdown /
        // actual gate arrival) -- confirmed live as a real, authoritative "this flight is
        // definitively done" signal that our own position-polling pipeline can miss entirely if
        // it simply never had an active position fix right at touchdown (a real gap found live:
        // a flight showed DELAYED with a stale ETD well after it had already landed and reached
        // the gate per TFMS's own OOOI times, because parked/live/airborne were all empty -- the
        // event-driven detection never caught this specific landing, but TFMS already knew).
        if (t && (t.etd || t.eta || t.airlineOnTime || t.airlineInTime)) {
            times[cs] = { etd: t.etd || null, eta: t.eta || null, airlineOnTime: t.airlineOnTime || null, airlineInTime: t.airlineInTime || null };
        }
        // TFMS has the real departure for this leg: it left, even with no position yet (feeds catching up
        // after a restart, ADS-B rate-limited). Logan's SKW6315 LAX->TUS read "Delayed · ETD" in the air.
        const etdMs = t?.etd ? Date.parse(t.etd) : NaN;
        if (t?.etdType === 'ACTUAL' && etdMs <= now && airborneSinceDep(etdMs, expectedDep[cs])) tfmsDeparted.add(cs);
    }
    // Split, not a single shared check -- "ever confirmed airborne" is an inherently HISTORICAL
    // fact (the origin it happened at is frozen in _everAirborneOrigin precisely so a later reuse
    // of the callsign can't corrupt it -- see originCheckOk's own comment), permanently true and
    // permanently correct about Brett's own leg regardless of what's happening under this callsign
    // later today -- so it gets ONLY the historical-origin check, no notStale and no current
    // TFDM/TFMS state. notStale guards the CURRENT-evidence branch (a live TFDM phase, which really
    // is about right now), and times below (a single, non-history-aware cache slot that genuinely
    // can go stale once the callsign's current instance is a different, later flight).
    // Confirmed live, in order: (1) judging the historical fact against today's current TFDM
    // state flipped Brett's completed AAL2987 DH to "DEPARTURE DUE" (TFDM's current CVG origin,
    // for the real return flight, doesn't match his PHL leg, even though that has no bearing on
    // whether HIS leg ever flew); (2) applying notStale to the historical fact too then left NO
    // evidence available at all until the separate 3-hour-never-seen-flying fallback caught up --
    // nearly an hour of showing "DEPARTURE DUE" for a flight that had already landed on schedule.
    // This leg flew, and the number has since been filed from somewhere else: the leg is over. Only
    // when the feeds say the number moved on, the one case the checks here otherwise answer with nothing.
    const flewThenMovedOn = cs => !njLegOf[cs] && !NJ_CALLSIGN_RE.test(cs) && !!expectedOrigin[cs]
        && !originCheckOk(cs) && !live.includes(cs) && legOverFrom(cs, expectedOrigin[cs], expectedArrival[cs], now);
    const airborne = [...new Set(list)].filter(cs => {
        const nl = njLegOf[cs];
        // "Ever flew" (historical), not "in the air now" -- the grid marks a leg done on airborne +
        // past arrival, and excluding arrived legs left LBE->DJT stuck on "departure due".
        if (nl) return _tfmsLegFlown(nl);
        if (flewThenMovedOn(cs)) return true;
        return !parkedHere(cs) && (
            (_everAirborneCallsigns.has(cs) && originOk(cs, _everAirborneOrigin[cs]) && airborneForLeg(cs, expectedDep[cs])) ||
            tfmsDeparted.has(cs) ||
            (notStale(cs) && originCheckOk(cs) && /DEPARTED|EN_ROUTE|ON_FINAL/.test(tfdm.getFlightInfo(cs)?.flightState || ''))
        );
    });
    // Ground state for whichever callsigns are currently "live" -- lets the day map's static
    // status line distinguish a flight that's genuinely airborne from one that's landed and
    // taxiing in but not yet confirmed parked, instead of calling both "IN THE AIR".
    const onGround = {};
    for (const cs of live) { if (_liveCache[cs]?.data?.onGround) onGround[cs] = true; }
    const parked = [...new Set(list)].filter(cs => njLegOf[cs] ? _njLegDone(njLegOf[cs], tfms.getAllLegTimes(cs), now) : ((parkedHere(cs) && originCheckOk(cs)) || flewThenMovedOn(cs)));
    // Per-leg answers for NetJets legs (njlegs=callsign~origin~arrival,...), keyed the same way --
    // the day map asks about every leg of the day separately, since one callsign flies them all.
    // "live" belongs only to the leg actually being flown (most recently departed / on radar, not
    // arrived): on the ground at DJT, a fresh position no longer made the 23:24Z HOT->CLT active.
    const perLeg = {};
    for (const spec of String(req.query.njlegs || '').split(',').filter(Boolean).slice(0, 60)) {
        const [csRaw, origin, arrIso] = spec.split('~');
        const cs = (csRaw || '').toUpperCase();
        const l = _njLegFor(cs, origin, Date.parse(arrIso || '') || null);
        if (!l) continue;
        const flying = _njFlyingLeg(cs, now);
        const c = _liveCache[cs];
        const fresh = !!(c && c.data?.found && now - c.ts < 3 * 60 * 1000);
        const isFlying = flying?.key === l.key;
        perLeg[`${csRaw}~${origin}`] = { // same key the app builds: callsign~origin as sent
            live: fresh && !!isFlying,
            airborne: _tfmsLegFlown(l),
            parked: _njLegDone(l, tfms.getAllLegTimes(cs), now),
            onGround: fresh && !!isFlying && !!c.data.onGround,
            times: { etd: l.etd || l.igtd || null, eta: l.eta || l.routeEta || null, airlineOnTime: null, airlineInTime: null },
        };
    }
    res.json({ parked, live, airborne, onGround, times, perLeg });
});

app.get('/api/live-position', async (req, res) => {
    const callsign = (req.query.callsign || '').toUpperCase().replace(/\s/g, '');
    if (!callsign) return res.json({ found: false });
    // Optional: scheduled departure time (Unix seconds) used to filter trail to current leg only
    const sinceUnixSec = req.query.depTime ? parseInt(req.query.depTime, 10) : null;
    // Optional: the CLIENT's own known scheduled departure airport for the leg it's currently
    // asking about -- see the matching comment on the background poller's own unparkIfNewLeg()
    // call for why this is preferred over waiting on a fresh live-feed origin, especially for a
    // reused same-day/same-tail callsign (e.g. Kyle's corporate flights).
    const knownOrigin = (req.query.origin || '').toUpperCase() || null;
    const knownArrMs = parseInt(req.query.arrMs, 10) || null;
    const knownDest = (req.query.dest || '').toUpperCase() || null;

    // NetJets legs are decided per leg, ahead of the per-callsign parked flag and cache below.
    const isNetjetsLeg = !!knownOrigin && NJ_CALLSIGN_RE.test(callsign);
    if (isNetjetsLeg) {
        const gate = _njLegGate(callsign, knownOrigin, knownArrMs, Date.now(), knownDest);
        if (gate) return res.json(gate);
    }

    // If the server already confirmed this callsign parked, tell the client immediately
    // so it can clean up even if the scheduled arrival time hasn't passed yet.
    if (!isNetjetsLeg && isParked(callsign) && parkedForLeg(callsign, sinceUnixSec ? sinceUnixSec * 1000 : null)) {
        const sw = swim.getSwimPosition(callsign);
        unparkIfNewLeg(callsign, knownOrigin || sw?.origin, sinceUnixSec ? sinceUnixSec * 1000 : null);
        if (isParked(callsign)) {
            const hit = stdds.getGroundPosition(callsign) || sw;
            if (!(hit?.found && (hit.altFt ?? 0) > 2000)) return res.json({ found: false, parked: true });
            // Same origin cross-check as fetchLivePosition()'s own matchesExpectedOrigin() --
            // this branch calls swim/stdds directly and used to call markAirborne()
            // unconditionally, bypassing that guard entirely. Confirmed live as a real,
            // separate leak of the same bug: a same-day reused callsign's genuinely-airborne
            // but WRONG-leg hit could still re-confirm this callsign airborne (and persist that
            // wrong leg's origin via logFlightEvent) even after the main return-path check was
            // already fixed, because this one never went through it.
            if (!matchesExpectedOrigin(hit, knownOrigin)) return res.json({ found: false, parked: true });
            unpark(callsign);
            markAirborne(callsign);
        }
    }

    const cached = _liveCache[callsign];
    // A cached NetJets answer has to name its leg: no origin means it could be any of them.
    const cachedIsThisLeg = !isNetjetsLeg || (cached?.data?.origin && (!knownDest || !cached.data.dest || norm3Airport(cached.data.dest) === norm3Airport(knownDest)));
    if (cached && cachedIsThisLeg && matchesExpectedOrigin(cached.data, knownOrigin)) {
        const ttl = cached.data?.source === 'adsb' ? ADSB_CACHE_TTL : LIVE_TTL;
        if (Date.now() - cached.ts < ttl) return res.json(cached.data);
    }

    let data;
    try {
        data = await fetchLivePosition(callsign, knownOrigin, knownArrMs, knownDest);
    } catch (e) {
        const details = e instanceof AggregateError
            ? e.errors.map(err => err.message).join(' | ')
            : e.message;
        // "no aircraft" is normal for landed/pre-departure flights — don't spam the log
        const isNoAircraft = details.includes('no aircraft');
        if (!isNoAircraft) console.warn(`live-position [${callsign}]: all sources failed: ${details}`);
        // Tell the client whether this flight has been tracked (has a trail) even though
        // we can't find it live — this lets the client know the flight already flew.
        const lastHex = _callsignToHex[callsign] || _liveCache[callsign]?.data?.hex;
        const hadTrail = !!(lastHex && Array.isArray(_posTrail[lastHex]) && _posTrail[lastHex].length >= 2);
        // Also tell it whether THIS server process has ever confirmed the aircraft airborne,
        // independent of any single client's own poller lifetime -- a client's local
        // hasBeenAirborne flag resets every time startLiveTracking() restarts (e.g. on a
        // map re-render), so without this a fresh poller that hits a few misses before its
        // first successful fix can't tell "never got airborne, flight's over" apart from
        // "definitely airborne already, just a transient signal gap" and misclassifies a
        // still-in-progress flight as landed early.
        // Checks both the hex-keyed (ADS-B) and callsign-keyed (any source, see
        // _everAirborneCallsigns) records -- same reasoning as withEverAirborne() above applies
        // here too: an all-sources-failed poll right after a STDDS/SWIM-tracked flight lands
        // should still know it already flew.
        const hasBeenAirborne = !!(lastHex && _flightState[lastHex]?.hasBeenAirborne) || _everAirborneCallsigns.has(callsign);
        return res.json({ found: false, hadTrail, hasBeenAirborne });
    }

    processPositionUpdate(data, sinceUnixSec);

    // If the trail is empty (first contact while airborne), await the adsb.lol seed before
    // responding so the client gets trail data on the very first map load, not the second.
    const _hex = data.hex;
    if (_hex && data.found && !data.onGround && (!data.trail || data.trail.length < 2)) {
        await (_trailSeedPromise[_hex] || Promise.resolve());
        if (_posTrail[_hex]?.length >= 2) data.trail = [..._posTrail[_hex]];
    }

    // Backfill a SWIM/STDDS trail's missing head from ADS-B, once per flight instance that
    // actually succeeds. SWIM's own trail only starts accumulating once a client first asks
    // about a callsign (swim.js's "lazy" _watched.add) -- a flight live-tracked well after its
    // actual departure (e.g. added to a pilot's schedule after it was already airborne) has a
    // trail that starts mid-flight, not at the airport. ADS-B's own trail is separately seeded
    // from real flight history on first contact (fetchAdsbPosition's own seeding via adsb.lol/
    // OpenSky) and can often reach back further.
    //
    // _swimTrailBackfilled is only marked AFTER a successful fetchAdsbPosition() call, not
    // before attempting it. Confirmed live this was a real bug: ADS-B rate-limiting (429 from
    // adsb.lol, 403 from airplanes.live) is common enough this session that marking it done
    // unconditionally meant one transient failure permanently skipped the backfill for that
    // flight's entire remaining duration, even though ADS-B often recovers within a poll or two.
    // Retrying every 8s poll during a rate-limited stretch is an acceptable cost -- this call
    // site isn't adding NEW load beyond what other flights are already generating against the
    // same rate-limited services, and a permanently-incomplete trail is the worse outcome.
    if (!_hex && data.found && data.trail && !_swimTrailBackfilled.has(callsign)) {
        try {
            // fetchAdsbPosition() alone returns no trail -- processPositionUpdate() is what
            // starts hex-keyed trail bookkeeping and kicks off the real OpenSky history seed
            // (same two steps the existing adsb.lol-seed block above does for a pure-ADS-B
            // first contact), so both are needed here too.
            const adsbHit = await fetchAdsbPosition(callsign);
            _swimTrailBackfilled.add(callsign); // only now -- the attempt actually succeeded
            if (adsbHit?.hex) {
                processPositionUpdate(adsbHit);
                await (_trailSeedPromise[adsbHit.hex] || Promise.resolve());
                const fullAdsbTrail = _posTrail[adsbHit.hex] || [];
                const cutoffMs = data.trail.length ? data.trail[0][2] : Date.now();
                const headFromAdsb = fullAdsbTrail.filter(pt => pt[2] < cutoffMs);
                if (headFromAdsb.length) data.trail = [...headFromAdsb, ...data.trail];
            }
        } catch (_) {} // best-effort -- the SWIM/STDDS-sourced response is still valid without this
    }

    // A "not this leg" answer is specific to the leg asked about -- caching it per callsign made
    // the real leg's next request read it back as its own (its origin is the real leg's).
    if (!data?.notThisLeg) _liveCache[callsign] = { ts: Date.now(), data };
    res.json(data);
});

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
// Raised directly: "I think we need some sort of ETA though" -- for a leg with no TFMS/TFDM
// estimate at all (confirmed live on EJA815: no flight plan filed yet, so genuinely nothing to
// extract), this is what fills the gap instead of leaving arrival_time at the same-instant
// placeholder. Priority: (1) the real average duration this exact city pair has actually taken
// under NetJets itself (accumulated via _recordRouteDuration above); (2) any other tracked
// pilot's real scheduled block time for the same city pair (_crossOperatorRouteDurationMin
// above); (3) great-circle distance over an assumed cruise speed (420kts, a generic light/
// midsize business-jet figure -- the same kind of physics-based estimate a tool like FlightAware
// leans on for a flight with no active plan either) plus a fixed climb/descent/taxi pad, only
// once neither real source has anything. Always an estimate, never claims to be a filed time.
const NETJETS_CRUISE_KTS = 420;
const NETJETS_ROUTE_PAD_MIN = 20;
async function _estimatedRouteDurationMin(db, origin, dest) {
    const rec = _routeDurations[`${origin}>${dest}`];
    if (rec && rec.count > 0) return rec.totalMinutes / rec.count;
    const crossOp = await _crossOperatorRouteDurationMin(db, origin, dest);
    if (crossOp) return crossOp;
    // US K-code first for a 3-letter code: the bare IATA table collides (CQF Fairhope AL resolved
    // to Calais, France -- a 593-minute "estimate" for a ~1h CQF->HOT leg on EJA492).
    const coords = c => (c && c.length === 3 && _aptCoords['K' + c]) || _aptCoords[c] || _aptCoords['K' + c];
    const a = coords(origin), b = coords(dest);
    if (!a || !b) return null;
    const toRad = d => d * Math.PI / 180;
    const R_NM = 3440.065; // Earth radius in nautical miles
    const dLat = toRad(b[0] - a[0]), dLon = toRad(b[1] - a[1]);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a[0])) * Math.cos(toRad(b[0])) * Math.sin(dLon / 2) ** 2;
    const distNm = 2 * R_NM * Math.asin(Math.min(1, Math.sqrt(h)));
    const min = (distNm / NETJETS_CRUISE_KTS) * 60 + NETJETS_ROUTE_PAD_MIN;
    return min > 12 * 60 ? null : min; // no NetJets leg is 12h+ -- a sign the coordinates are wrong
}

// NetJets manual-tracking: resolves every parser_type='manual_netjets' pilot currently on-duty
// (per their saved rotation) with a tail saved for THIS tour, deriving the EJA+digits callsign
// for each. Returns [] immediately (no query cost beyond the one pilots lookup) for a pilot with
// no rotation configured yet, or one who's off-duty today -- same "degrade to doing nothing"
// posture as every other NetJets piece in this app.
function _getOnDutyNetjetsPilots(db, todayStr, cb) {
    db.all(`SELECT id, pilot_key, base FROM pilots WHERE parser_type='manual_netjets'`, [], (err, pilots) => {
        if (err || !pilots || !pilots.length) return cb([]);
        const results = [];
        let remaining = pilots.length;
        const done = () => { if (--remaining === 0) cb(results); };
        pilots.forEach(p => {
            _netjetsTourStartServer(db, p.id, todayStr, (tourStart) => {
                if (!tourStart) return done();
                db.get(`SELECT tail, start_airport, last_leg_id, next_tail, tail_since, next_start_airport, start_guess FROM pilot_tour_tail WHERE pilot_id=? AND tour_start_date=?`, [p.id, tourStart], (err3, tailRow) => {
                    if (!err3 && tailRow && tailRow.tail) {
                        const callsign = ejaFlightNumber(tailRow.tail);
                        const tailDigits = String(tailRow.tail).replace(/\D/g, '');
                        const tailCallsign = tailDigits ? `N${tailDigits}QS` : null; // outside lower 48 + Canada
                        if (callsign) results.push({ pilotId: p.id, pilotKey: p.pilot_key, base: p.base || '', tail: tailRow.tail, callsign, tailCallsign, tourStart, lastLegId: tailRow.last_leg_id || null, nextTail: tailRow.next_tail || null, nextStartAirport: tailRow.next_start_airport || null, sinceMs: Date.parse(tailRow.tail_since || '') || null, startGuess: !!tailRow.start_guess, startAirport: (tailRow.start_airport || '').toUpperCase().trim() || null });
                    }
                    done();
                });
            });
        });
    });
}

// How close two candidate departure times have to be to count as "the same leg" when matching a
// freshly-polled leg against an already-created segment (see _pollNetjetsLegCreation below). Not
// an exact-string key, deliberately -- a leg's own estimated departure time genuinely drifts
// poll to poll as TFMS refines it (confirmed live: EJA742's SGR->DAL leg held the same TFDM
// offBlockTime throughout, but its TFMS igtd moved from 01:18Z to 01:48Z as an earlier leg ran
// long), so keying strictly on that value would mint a duplicate row every time it moved. Six
// hours is generous enough to always catch normal filing/estimate drift while still being tight
// enough that two genuinely different legs on the same origin/dest (a same-day round trip) can't
// collide.
const NETJETS_LEG_MATCH_TOLERANCE_MS = 6 * 60 * 60 * 1000;
// Notes.md (James: "scheduled APF-RDU-27K today, then they added APF-BKV-RDU in the middle --
// need a way to recognize this") -- a dest conflict against an already-open row no longer means
// "different leg" by itself. EJA+tail uniquely identifies ONE aircraft (confirmed elsewhere in
// this app), so two legs sharing the same origin AT ESSENTIALLY THE SAME DEPARTURE INSTANT can
// only be two tellings of the SAME physical departure -- a diversion mid-flight, or NetJets
// inserting/removing an intermediate stop before departure, both change the destination without
// changing when or where the aircraft actually left. A tight tolerance here (not the generous
// 6h one below, meant for the SAME leg's estimate drifting across polls) is what keeps this safe
// against a real quick-turn -- a genuinely separate, later departure from the same airport sits
// well outside this window and correctly becomes its own new leg instead of overwriting the row.
const NETJETS_SAME_DEPARTURE_TOLERANCE_MS = 15 * 60 * 1000;
// What a NetJets row's times should be. These legs have no fixed schedule, so unlike an airline's
// uploaded times the row itself becomes what really happened. Before departure it keeps the plan, so
// a slipping ETD reads as "DELAYED · ETD" rather than quietly rewriting the plan (a row following the
// ETD could never look late). 3h+ off is a re-plan, not a delay. Once flown it takes the real
// departure, then the real arrival. A null arr means leave the row's arrival as it is.
const NETJETS_REPLAN_MS = 3 * 3600000;
function _netjetsRowTimes(row, legTimes, flown, depTime, arrTime, nextDepMs = null) {
    const iso = ms => new Date(ms).toISOString();
    if (flown) {
        const dep = legTimes.etdType !== 'ACTUAL' && legTimes.departedAt ? iso(legTimes.departedAt) : depTime;
        // etaType ACTUAL means eta is the real arrival, to the second. arrivedAt is only when the arrival
        // message reached us, up to 6 minutes later (CQF->HOT: eta 22:50:20, message 22:56:00).
        if (legTimes.etaType === 'ACTUAL' && legTimes.eta) return { dep, arr: legTimes.eta, real: true };
        const reported = legTimes.timeOfArrivalEstimated === false ? Date.parse(legTimes.timeOfArrival || '') : NaN;
        const real = !isNaN(reported) ? iso(reported) : legTimes.arrivedAt ? iso(legTimes.arrivedAt) : null;
        if (real) return { dep, arr: real, real: true };
        // Only an estimate, the normal end of a leg into an untowered field. It can keep moving after
        // landing, so it stops once the leg is finished, and can't land after the tail's next departure
        // (EJA492 RDU->27K went to 00:30Z after the tail had left 27K at 23:28Z).
        const hasArrival = row.arrival_time && row.arrival_time !== row.departure_time;
        const tooLate = nextDepMs != null && Date.parse(arrTime || '') > nextDepMs;
        return { dep, arr: hasArrival && (row.auto_leg_complete || tooLate) ? null : arrTime };
    }
    const rowDepMs = Date.parse(row.departure_time || ''), depMs = Date.parse(depTime || '');
    const placeholder = row.arrival_time === row.departure_time;
    if (placeholder || isNaN(rowDepMs) || isNaN(depMs) || Math.abs(depMs - rowDepMs) >= NETJETS_REPLAN_MS) return { dep: depTime, arr: arrTime };
    // First real ETA for a row on an estimate: same flight time, from the planned departure.
    const arrMs = Date.parse(arrTime || '');
    return { dep: row.departure_time, arr: row.block_minutes == null && !isNaN(arrMs) ? iso(rowDepMs + (arrMs - depMs)) : null };
}

// The Lookup's note on why a hidden auto leg is off the schedule. Value 1 has several causes and the
// row doesn't record which, so a cancellation is read from TFMS. Values: docs/netjets.md.
function _localAptMs(iso, airport) {
    if (/Z$|[+-]\d\d:?\d\d$/.test(iso)) return Date.parse(iso);
    const tz = _lookupTzForAirport(airport);
    return tz ? new Date(localTZToUTC(iso.slice(0, 19).replace(/[-:]/g, ''), tz)).getTime() : NaN;
}
// When the pilot reaches the aircraft, from a logged commute or deadhead. Null when there's none.
// First tail of a tour: the first landing at the start airport within 48h (no start airport saved: the
// latest landing anywhere on day 1). Swapped tail: the first landing there after their last leg on the
// old one, within a day of the swap. Bounded so the trip home at the end can't count when they start at home.
function _pilotReachedAircraftMs(rows, startAirport, tourStart, sinceMs = null, lastOldLegMs = null) {
    const H = 3600000;
    const dayMs = startAirport ? _localAptMs(`${tourStart}T00:00:00`, startAirport) : NaN;
    const from = sinceMs != null ? Math.max(sinceMs - 24 * H, lastOldLegMs ?? -Infinity) : (Number.isFinite(dayMs) ? dayMs : Date.parse(`${tourStart}T00:00:00Z`));
    const to = sinceMs != null ? sinceMs + 24 * H : from + 48 * H;
    let best = null;
    for (const r of rows || []) {
        if (!r.arrival_time || !r.arrival_airport) continue;
        const ms = _localAptMs(r.arrival_time, r.arrival_airport);
        if (!Number.isFinite(ms)) continue;
        if (!startAirport) {
            if (sinceMs == null && r.arrival_time.startsWith(tourStart) && (best == null || ms > best)) best = ms;
        } else if (sameAirport(r.arrival_airport, startAirport) && ms >= from && ms <= to && (best == null || ms < best)) best = ms;
    }
    return best;
}
// The moment a tail becomes the pilot's: { cutMs, handoverMs }. Legs leaving earlier are another crew's.
// cutMs is firm: when they reached it, or for a swap with no trip logged, an hour before they saved it
// (often entered at the gate). handoverMs also counts the start airport, which only says where the pilot
// is. The aircraft may still be on its way there, so legs before its first departure from there (or
// through its arrival there, if nothing's filed out yet) are the crew bringing it. Only within 36h of the
// tail's first leg since then, and not on a guessed airport, so a wrong one can't hide real flying.
const NETJETS_SWAP_GRACE_MS = 60 * 60 * 1000;
function _njHandover(rows, { startAirport, startGuess, tourStart, reachedMs, sinceMs }) {
    const cutMs = reachedMs ?? (sinceMs != null ? sinceMs - NETJETS_SWAP_GRACE_MS : null);
    if (!startAirport || startGuess) return { cutMs, handoverMs: cutMs };
    const from = cutMs ?? _localAptMs(`${tourStart}T00:00:00`, startAirport);
    if (!Number.isFinite(from)) return { cutMs, handoverMs: cutMs };
    const near = rows.filter(r => [0, 5].includes(r.auto_leg_cancelled || 0))
        .map(r => ({ r, ms: Date.parse(r.departure_time) })).filter(x => x.ms >= from)
        .sort((a, b) => a.ms - b.ms).filter((x, i, list) => x.ms <= list[0].ms + 36 * 3600000);
    const out = near.find(x => sameAirport(x.r.departure_airport, startAirport));
    const inbound = out ? null : near.find(x => sameAirport(x.r.arrival_airport, startAirport));
    const at = out ? out.ms : inbound ? inbound.ms + 1 : null;
    return { cutMs, handoverMs: at ?? cutMs };
}

// Where a tail last flew to, kept for good in nj_tail_position. In-flight counts (it's headed there), and
// a diversion just updates the same departure. Only callsigns heard from since the last pass are read.
const NETJETS_MOVED_RE = /RAMP_TAXI_OUT|AMA_TAXI_OUT|IN_DEPARTURE_QUEUE|DEPARTED|EN_ROUTE|ON_FINAL|ON_RUNWAY|ARRIVAL|TAXI_IN|LUAW/;
function _njLastMoved(csList, beforeMs = Infinity) {
    return [
        ...csList.flatMap(c => tfdm.getAllLegs(c)).filter(l => NETJETS_MOVED_RE.test(l.flightState || '')),
        ...csList.flatMap(c => tfms.getAllLegTimes(c)).filter(_tfmsLegFlown),
    ].filter(l => l.scheduledDepMs != null && l.dest && !NETJETS_PLACEHOLDER_APT_RE.test(l.dest) && l.scheduledDepMs < beforeMs)
        .sort((a, b) => a.scheduledDepMs - b.scheduledDepMs).pop() || null;
}
let _njPositionsSince = 0;
function _saveNetjetsTailPositions() {
    if (!tfms.legsReady() || !tfdm.legsReady()) return;
    const since = _njPositionsSince, startedAt = Date.now();
    const tails = new Set([...tfms.getCallsignsWithLegTimes(), ...tfdm.getCallsignsWithLegs()]
        .filter(c => NJ_CALLSIGN_RE.test(c.callsign) && c.lastMs >= since).map(c => c.callsign.replace(/\D/g, '')));
    const db = getDB();
    for (const t of tails) {
        const last = _njLastMoved([`EJA${t}`, `N${t}QS`], startedAt + 3600000);
        if (!last) continue;
        db.run(`INSERT INTO nj_tail_position (tail, airport, dep_ms) VALUES (?, ?, ?)
                ON CONFLICT(tail) DO UPDATE SET airport=excluded.airport, dep_ms=excluded.dep_ms, updated_at=CURRENT_TIMESTAMP
                WHERE excluded.dep_ms > dep_ms OR (excluded.dep_ms = dep_ms AND excluded.airport <> airport)`,
            [t, norm3Airport(last.dest), last.scheduledDepMs], () => {});
    }
    _njPositionsSince = startedAt - 60000;
}
if (!TEST) setInterval(() => { try { _saveNetjetsTailPositions(); } catch (e) { console.error('[NetJets] tail positions:', e.message); } }, 5 * 60 * 1000);
// Where the chain starts when nothing has moved this tour: the tail's last known position, or the pilot's
// start airport when nothing is filed out of that (a ferry the feeds missed, or no position at all). Never
// the start airport first: the aircraft often hasn't reached it yet (EJA17 at HOU, Mack starting at FTW).
function _njChainStart(lastKnown, startAirport, fromMs, legs, tfmsLegTimes) {
    const dropped = l => _tfmsLegCancelled(_tfmsPlanFor(tfmsLegTimes, l.origin, l.dest, l.scheduledDepMs));
    const filedFrom = (apt, after) => [...legs, ...tfmsLegTimes].some(l => l.scheduledDepMs != null && l.dest
        && l.scheduledDepMs > Math.max(after, Date.now() - 3 * 3600000)
        && sameAirport(l.origin, apt) && !NETJETS_MOVED_RE.test(l.flightState || '') && !_tfmsLegFlown(l) && !dropped(l));
    if (lastKnown && filedFrom(lastKnown.dest, lastKnown.scheduledDepMs)) return lastKnown;
    if (startAirport && filedFrom(startAirport, fromMs)) return { origin: null, dest: startAirport, scheduledDepMs: fromMs };
    return lastKnown;
}

function _njHiddenReason(row, plans, rowDepMs) {
    if (row.auto_leg_cancelled === 5) return 'hidden: before the pilot took over the aircraft';
    if (row.auto_leg_cancelled === 4) return 'hidden: CrewSync, tail elsewhere on its chain';
    if (row.auto_leg_cancelled === 3) return 'hidden: deleted by the pilot';
    if (row.auto_leg_cancelled === 2) return 'hidden: pilot left this aircraft before this leg';
    const origin = norm3Airport(row.departure_airport), dest = norm3Airport(row.arrival_airport);
    const near = (t, ms) => t.scheduledDepMs != null && rowDepMs != null && Math.abs(t.scheduledDepMs - rowDepMs) <= ms;
    const plan = plans.find(t => norm3Airport(t.origin) === origin && norm3Airport(t.dest) === dest
        && near(t, NETJETS_LEG_MATCH_TOLERANCE_MS) && _tfmsLegCancelled(t));
    if (!plan) return 'hidden: filtered by CrewSync or a tail swap, no NetJets cancellation on file';
    const refiled = plans.find(t => norm3Airport(t.origin) === origin && norm3Airport(t.dest) !== dest
        && near(t, 60 * 60 * 1000) && !_tfmsLegCancelled(t) && /^[A-Z0-9]{3,4}$/.test(norm3Airport(t.dest) || '')
        && !NETJETS_PLACEHOLDER_APT_RE.test(t.dest));
    return `hidden: NetJets cancelled the plan${refiled ? ` · refiled as ${origin} → ${norm3Airport(refiled.dest)}` : ''}`;
}

// NetJets cancelled the leg a pilot picked as their last on this aircraft and refiled that departure
// somewhere else (Mack's XNA->DAL, then XNA->ADS). The refile is their last leg now, not another crew's.
function _isLastLegRefile(lastLeg, row, origin, depTime, plan) {
    return !!lastLeg && !row && lastLeg.auto_leg_cancelled === 1 && !_tfmsLegCancelled(plan)
        && norm3Airport(lastLeg.departure_airport) === origin
        && Math.abs(Date.parse(lastLeg.departure_time) - Date.parse(depTime)) <= NETJETS_SAME_DEPARTURE_TOLERANCE_MS;
}

function _findExistingNetjetsLeg(existingRows, origin, dest, depTimeMs) {
    let best = null, bestDiff = Infinity;
    for (const row of existingRows) {
        if (row.departure_airport !== origin) continue;
        const rowMs = row.departure_time ? new Date(row.departure_time).getTime() : null;
        if (rowMs == null) continue;
        const diff = Math.abs(rowMs - depTimeMs);
        const destAgrees = !dest || !row.arrival_airport || row.arrival_airport === dest;
        if (destAgrees) {
            if (diff > NETJETS_LEG_MATCH_TOLERANCE_MS) continue;
        } else {
            // A cancelled row isn't this leg: NetJets refiled the departure somewhere else (EJA23 XNA->DAL, then XNA->ADS).
            if (row.auto_leg_complete || row.auto_leg_cancelled === 1 || diff > NETJETS_SAME_DEPARTURE_TOLERANCE_MS) continue;
        }
        if (diff < bestDiff) { best = row; bestDiff = diff; }
    }
    return best;
}

// Builds/updates real flight segments for on-duty NetJets pilots from live FAA data, materializing
// EVERY leg this exact callsign is currently known to have -- not just whichever one is "current"
// -- which is what actually makes this a forward schedule rather than a reactive one. Rewritten
// 2026-10-30 from a one-leg-at-a-time design (walk forward, advancing exactly one open leg per
// poll) once two things were confirmed: (1) NetJets routinely has several legs, including whole
// days ahead, concurrently filed under one callsign (see the NetJets research log's 29%-of-fleet
// same-day/next-day finding); (2) EJA+tail-digits uniquely identifies ONE physical aircraft, so
// unlike a recurring airline flight number there's no "different flight, same callsign"
// ambiguity to guard against -- every leg TFDM reports for this exact callsign genuinely belongs
// to this one tail's itinerary. That removes the need for the old hard expectedOrigin reject (it
// was guarding against the wrong risk): the real boundary is simply "is this leg part of THIS
// tour," handled below by bounding to legs on/after the tour's own start date.
//
// SWIM-first: TFDM's parsed per-flight origin/dest (most authoritative -- a real field, not a
// route-string parse) anchors each leg; TFMS's leg-matched times refine departure/arrival/block.
// The uploaded-schedule-is-truth principle doesn't apply here the way it does for every other
// pilot (there IS no uploaded schedule) -- these rows are genuinely observed/filed, not scheduled,
// which is why auto_leg_key exists at all: to mark a row as auto-created and let this function
// safely find-and-update only what it made.
//
// Matching "is this leg already a segment" is fuzzy (_findExistingNetjetsLeg, same origin/dest +
// a time-tolerance window), not an exact key lookup -- deliberately, since a leg's own estimated
// time keeps refining poll to poll (confirmed live: EJA742's TFMS igtd moved 01:18Z->01:48Z while
// TFDM's own offBlockTime for that same leg never changed), so an exact-string key would mint a
// duplicate row every time an estimate moved.
// Flight-plan placeholder for a destination with no ICAO code (E38 Alpine) -- not an airport.
const NETJETS_PLACEHOLDER_APT_RE = /^K?(ZZZZ|XXXX|ZZZ)$/i;

// TFDM can carry two versions of one departure at once (EJA23 2026-11-03: SAT>E38 and SAT>KPEQ,
// plus SAT>ZZZZ, same 17:00Z off-block, alternating every few seconds). Each matched the same
// row through _findExistingNetjetsLeg's same-departure tolerance, so whichever ran last each
// poll rewrote arrival_airport -- E38/PEQ/ZZZZ flipped and the map lost the leg on ZZZZ. Keep
// exactly one per origin + departure instant, choosing the dest TFMS proves was flown, else
// TFMS's most recently updated plan (same rule as the Lookup's Resolved table).
function _collapseSameDepartureLegs(legs, tfmsLegTimes) {
    const norm = norm3Airport;
    const MOVING_RE = /RAMP_TAXI_OUT|AMA_TAXI_OUT|IN_DEPARTURE_QUEUE|DEPARTED|EN_ROUTE|ON_FINAL|ON_RUNWAY|ARRIVAL|TAXI_IN|LUAW/;
    const groups = [];
    for (const l of legs) {
        const leg = NETJETS_PLACEHOLDER_APT_RE.test(l.dest || '') ? { ...l, dest: null } : l;
        const g = groups.find(g => norm(g[0].origin) === norm(leg.origin) && g[0].scheduledDepMs != null && leg.scheduledDepMs != null
            && Math.abs(g[0].scheduledDepMs - leg.scheduledDepMs) <= NETJETS_SAME_DEPARTURE_TOLERANCE_MS);
        if (g) g.push(leg); else groups.push([leg]);
    }
    return groups.map(g => {
        const base = g.find(l => MOVING_RE.test(l.flightState || '')) || g.find(l => l.dest) || g[0];
        const candidates = tfmsLegTimes.filter(t => norm(t.origin) === norm(base.origin) && t.scheduledDepMs != null && base.scheduledDepMs != null
            && Math.abs(t.scheduledDepMs - base.scheduledDepMs) <= NETJETS_SAME_DEPARTURE_TOLERANCE_MS && t.dest && !NETJETS_PLACEHOLDER_APT_RE.test(t.dest));
        // A diversion leaves two flown versions of one departure (EJA492 NUQ->TRK filed, NUQ->RNO
        // landed, same GUFI): the one that arrived is where the tail is.
        const latest = list => list.reduce((b, t) => (!b || (t.lastMsg || 0) > (b.lastMsg || 0)) ? t : b, null);
        const flown = candidates.filter(_tfmsLegFlown);
        const best = flown.find(_tfmsLegArrived) || latest(flown) || latest(candidates);
        // TFMS's best telling wins over TFDM's (possibly stale) dest; the more advanced phase is kept
        return best && norm(best.dest) !== norm(base.dest) ? { ...base, dest: best.dest } : base;
    });
}

// One pass at a time. The poller fires every 15s whether or not the last pass finished, and two
// overlapping passes each read the rows, saw no leg, and inserted it (EJA492 BHM->MSL, twice).
let _netjetsLegPassRunning = false;
const _njFilterLogged = new Set(); // one log line per skipped plan, not one per 15s poll
async function _pollNetjetsLegCreation(db, onDutyList) {
    if (_netjetsLegPassRunning) return;
    _netjetsLegPassRunning = true;
    try { await _netjetsLegCreationPass(db, onDutyList); } finally { _netjetsLegPassRunning = false; }
}

async function _netjetsLegCreationPass(db, onDutyList) {
    const norm3 = norm3Airport;
    for (const nj of onDutyList) {
        const cs = nj.callsign;
        const tourStartMs = new Date(`${nj.tourStart}T00:00:00Z`).getTime();
        // EJA#### only covers the lower 48 + Canada; anywhere else NetJets files under the bare
        // tail number (N22QS flew ORL->TISX that way on 2026-11-02, while its EJA22 plans for the
        // same afternoon were cancelled). Same aircraft, so both feed one leg list; each leg keeps
        // the callsign it was filed under (its flight_number, and what live tracking polls).
        const csList = [cs, nj.tailCallsign].filter(Boolean);
        const tfmsLegTimes = csList.flatMap(c => tfms.getAllLegTimes(c).map(l => ({ ...l, cs: c })));
        // Collapsed before the chain is built too -- otherwise it can start from a stale version of
        // a departure (SAT->KPEQ / SAT->ZZZZ instead of SAT->E38) and find nothing filed from there.
        const tfdmLegs = _collapseSameDepartureLegs(csList.flatMap(c => tfdm.getAllLegs(c).map(l => ({ ...l, cs: c })))
            .filter(l => (l.scheduledDepMs || 0) >= tourStartMs), tfmsLegTimes);
        const existingRows = await new Promise(resolve => {
            db.all(
                `SELECT id, auto_leg_key, departure_airport, arrival_airport, departure_time, arrival_time, auto_leg_complete, auto_leg_edited, auto_leg_cancelled, created_at
                 FROM segments WHERE pilot_id=? AND auto_leg_key LIKE ?`,
                // Every row for this callsign, not just this tour's key -- EJA+tail is one aircraft, and
                // a changed tour start (rotation re-saved) otherwise hid already-created rows, so the
                // same leg was created again under the new key (Mack's SAT->E38, 2026-11-02).
                [nj.pilotId, `${cs}|%`],
                (err, rows) => resolve(err ? [] : (rows || []))
            );
        });
        // Where the tail is when the tour starts: its last flight that really moved, from the feeds or,
        // once those have expired, the saved position.
        const saved = await new Promise(done => db.get('SELECT airport, dep_ms FROM nj_tail_position WHERE tail=?', [cs.replace(/\D/g, '')], (e, r) => done(e ? null : r)));
        const feedLast = _njLastMoved(csList, tourStartMs);
        const tailWasAt = saved && saved.dep_ms > (feedLast?.scheduledDepMs ?? -Infinity) ? { origin: null, dest: saved.airport, scheduledDepMs: saved.dep_ms } : feedLast;
        // Commutes and deadheads, and the last leg flown on a tail given up earlier this tour.
        const pilotRows = await new Promise(done => db.all(
            `SELECT arrival_time, arrival_airport, trip, is_dh, tail, auto_leg_key, auto_leg_complete, auto_leg_cancelled FROM segments WHERE pilot_id=? AND type='flight' AND arrival_time>=?`,
            [nj.pilotId, nj.tourStart], (e, rows) => done(e ? [] : rows || [])));
        const lastOldLegMs = pilotRows.reduce((max, r) => {
            const [rcs, rTour] = String(r.auto_leg_key || '').split('|');
            const ms = rTour === nj.tourStart && rcs !== cs && r.auto_leg_complete && !r.auto_leg_cancelled ? Date.parse(r.arrival_time) : NaN;
            return ms > (max ?? -Infinity) ? ms : max;
        }, null);
        const reachedMs = _pilotReachedAircraftMs(pilotRows.filter(r => r.trip === 'COMMUTE' || r.is_dh), nj.startGuess ? null : nj.startAirport, nj.tourStart, nj.sinceMs, lastOldLegMs);
        const handoverOf = () => _njHandover(existingRows.filter(r => Date.parse(r.departure_time) >= tourStartMs && ownRow(r)), { ...nj, reachedMs });
        // Rows this tail already had before a swap onto it are from flying it earlier in the tour.
        const ownRow = r => nj.sinceMs == null || !r.created_at || Date.parse(r.created_at.replace(' ', 'T') + 'Z') >= nj.sinceMs - 60000;
        const swapCutMs = nj.sinceMs != null ? handoverOf().cutMs : null;
        const chainStart = _njChainStart(tailWasAt, nj.startAirport, Math.max(swapCutMs ?? tourStartMs, Date.now() - 3 * 3600000), tfdmLegs, tfmsLegTimes);
        const allLegs = _collapseSameDepartureLegs([...tfdmLegs, ..._tfmsOnlyFlownLegs(tfdmLegs, tfmsLegTimes, tourStartMs, existingRows, chainStart)], tfmsLegTimes)
            .sort((a, b) => (a.scheduledDepMs || 0) - (b.scheduledDepMs || 0));
        if (!allLegs.length) continue; // nothing known yet for this tour -- wait for a real signal

        // A new tail was waiting on the pilot's last leg, and it's landed: switch to it here.
        const landedLastLeg = nj.nextTail && nj.lastLegId ? existingRows.find(r => r.id === nj.lastLegId && r.auto_leg_complete) : null;
        if (landedLastLeg) {
            await new Promise(done => _closeOutTourLegs(db, nj.pilotId, `${cs}|${nj.tourStart}|%`, done));
            await new Promise(done => db.run(`UPDATE pilot_tour_tail SET tail=?, start_airport=?, start_guess=?, tail_since=?, last_leg_id=NULL, next_tail=NULL, next_start_airport=NULL WHERE pilot_id=? AND tour_start_date=?`,
                [nj.nextTail, nj.nextStartAirport || norm3(landedLastLeg.arrival_airport) || null, nj.nextStartAirport ? 0 : 1,
                    new Date().toISOString(), nj.pilotId, nj.tourStart], done));
            console.log(`[NetJets] ${nj.pilotKey}: switched to tail ${nj.nextTail} after their last leg on ${nj.tail}`);
            continue;
        }

        // Notes.md: "If there are a bunch of extra flight plans added for NJs that's fine ... but
        // once the aircraft departs their first flight we should be able to put the dots together
        // and filter out ones that make NO SENSE" -- e.g. once the plane really departs APF for
        // BKV, a separately-filed RSW->APF plan can't also be real (the aircraft isn't at RSW to
        // leave from). "Really departed" means taxi-out or later -- FILED/SCHEDULED/AT_STAND alone
        // could still just be an abandoned plan nobody's flying. Earliest confirmed real departure
        // per origin airport, so a legitimate later round-trip back through the same airport (a
        // real second departure, itself showing real movement) is never the one being compared
        // against here -- only candidates still sitting at FILED/SCHEDULED get filtered.
        const REALLY_DEPARTED_RE = /RAMP_TAXI_OUT|AMA_TAXI_OUT|IN_DEPARTURE_QUEUE|DEPARTED|EN_ROUTE|ON_FINAL|ON_RUNWAY|ARRIVAL|TAXI_IN|LUAW/;
        const confirmedDepartureByOrigin = new Map(); // norm3 origin -> earliest confirmed real departure ms
        for (const l of allLegs) {
            const o = norm3(l.origin);
            if (!o || !REALLY_DEPARTED_RE.test(l.flightState || '') || l.scheduledDepMs == null) continue;
            const existing = confirmedDepartureByOrigin.get(o);
            if (existing == null || l.scheduledDepMs < existing) confirmedDepartureByOrigin.set(o, l.scheduledDepMs);
        }
        const upcomingChain = _netjetsUpcomingChain(allLegs, tfmsLegTimes, REALLY_DEPARTED_RE, existingRows, Date.now(), tailWasAt);

        const touchedRowIds = new Set(); // rows some current candidate matched/created this poll
        for (const leg of allLegs) {
            const origin = norm3(leg.origin);
            if (!origin) continue; // can't key a leg without at least knowing where it starts
            const dest = norm3(leg.dest);
            const flightState = leg.flightState || '';

            const legTimes = _tfmsPlanFor(tfmsLegTimes, origin, dest, leg.scheduledDepMs) || {};
            // etd/eta preferred over airlineOutTime/airlineInTime -- confirmed real and backwards
            // before this fix: James's RDU->27K leg pushed ~2h (etd went ACTUAL 20:00Z -> 22:03Z),
            // but airlineOutTime stayed frozen at the original 20:00Z the whole time (NetJets
            // doesn't feed real OOOI the way a scheduled airline does, so that field just mirrors
            // the original plan and never updates). Being checked first, the stale value always
            // won, so the segment never refreshed even though the real pushed time was sitting
            // right there in etd the whole time.
            const depTime = legTimes.etd || legTimes.airlineOutTime || legTimes.igtd || leg.offBlockTime || null;
            if (!depTime) continue; // nothing usable to anchor/match this leg by yet

            // This candidate's own destination is an airport the tail is confirmed to have
            // already really left, at or before this candidate even departs its own origin, and
            // this candidate itself shows no real movement of its own -- it can't be a real leg.
            if (dest) {
                const destDepartedMs = confirmedDepartureByOrigin.get(dest);
                // A leg TFMS saw really fly (departure, radar track or arrival) is never stale: TFDM can lag
                // at AT_STAND after the jet leaves, and once it moves it's no longer on the upcoming chain.
                // Mack's EJA22 HPN->BOS (12/6, departed 15:56Z, tracked) was hidden as it took off this way.
                if (destDepartedMs != null && new Date(depTime).getTime() >= destDepartedMs && !REALLY_DEPARTED_RE.test(flightState) && !_tfmsLegFlownNear(legTimes, leg.scheduledDepMs) && !upcomingChain.legs.has(leg)) {
                    const skipKey = `${cs}|${origin}>${dest}@${depTime}`;
                    if (!_njFilterLogged.has(skipKey)) {
                        _njFilterLogged.add(skipKey);
                        console.log(`[NetJets] ${nj.pilotKey}: skipped ${skipKey} -- tail already left ${dest}, not on its chain`);
                    }
                    const staleRow = _findExistingNetjetsLeg(existingRows, origin, dest, new Date(depTime).getTime());
                    if (staleRow && !staleRow.auto_leg_edited && !staleRow.auto_leg_cancelled && !staleRow.auto_leg_complete) {
                        db.run('UPDATE segments SET auto_leg_cancelled=1 WHERE id=?', [staleRow.id], () => {});
                        console.log(`[NetJets] ${nj.pilotKey}: leg ${staleRow.auto_leg_key} filtered out -- ${origin}->${dest} makes no sense once this tail really left ${dest}`);
                    }
                    continue;
                }
            }

            // TFMS's leg-matched times preferred (it's the airline/flow-filed estimate), falling
            // back to TFDM's OWN estimated runway arrival time (tfdm.js's extractRunwayTime(),
            // added 2026-10-31) before giving up -- confirmed live on EJA815: TFDM can carry a
            // real arrival estimate for a leg well before TFMS has any filed flight plan for it
            // at all, which is exactly the gap this closes.
            // Same fix as depTime above, same leg confirmed it: eta tracked the real ~2h push
            // (23:14:35Z estimated) while airlineInTime/airlineOnTime stayed frozen near the
            // original 22:12Z/22:06Z.
            const arrTime = legTimes.eta || legTimes.routeEta || legTimes.airlineInTime || legTimes.airlineOnTime || leg.estArrivalTime || null;
            // Last resort when NEITHER feed has anything at all -- confirmed live this is common,
            // not rare: TFDM only ever shows up within ~18h of departure (590-leg fleet-wide
            // check, 2026-10-31, zero exceptions beyond that), and its own estArrivalTime is
            // inconsistent even then (EJA815's own two legs disagreed with each other). Raised
            // directly: "we need a placeholder ETA until the real data comes in." Real average
            // duration for this exact city pair (NetJets-wide, built only from genuinely
            // completed legs -- see _recordRouteDuration() below) when we have one; otherwise
            // great-circle distance over an assumed cruise speed. Deliberately kept SEPARATE from
            // arrTime itself -- never recorded into the duration history, never confused with
            // real evidence -- so a guess can never compound into a worse guess later.
            const estimatedMin = arrTime ? null : await _estimatedRouteDurationMin(db, origin, dest);
            const estimatedArrTime = estimatedMin ? new Date(new Date(depTime).getTime() + estimatedMin * 60000).toISOString() : null;

            const legCs = leg.cs || cs;
            // TFMS's own arrival counts too: TFDM can sit at EN_ROUTE for hours after landing (Mack's EJA22
            // BOS->HPN landed 23:28Z on 12/5 and stayed "due" until this). Only an arrival after this leg's
            // departure, since a city pair's TFMS entry can hold an older flight.
            const tfmsArrMs = legTimes.arrivedAt ?? (legTimes.timeOfArrival ? Date.parse(legTimes.timeOfArrival) : null);
            const tfmsArrived = _tfmsLegArrived(legTimes) && tfmsArrMs != null && tfmsArrMs >= (leg.scheduledDepMs ?? 0) - 3600000;
            const landed = /ARRIVAL|TAXI_IN|LUAW/.test(flightState) || isParkedForOrigin(legCs, origin) || tfmsArrived;
            let finalDest = dest;
            if (landed && !finalDest) {
                // Last resort: neither SWIM feed ever gave a destination for a leg that's
                // genuinely over -- reverse-geocode the last known live position instead of
                // leaving it with no arrival at all.
                const lastPos = _liveCache[legCs]?.data;
                if (lastPos && lastPos.lat != null && lastPos.lon != null) finalDest = _findNearestAirportCode(lastPos.lat, lastPos.lon);
            }

            const row = _findExistingNetjetsLeg(existingRows, origin, dest, new Date(depTime).getTime());
            if (row) touchedRowIds.add(row.id);

            // The pilot left this tail after their last leg: what the aircraft flies next is another crew's.
            const lastLeg = nj.lastLegId ? existingRows.find(r => r.id === nj.lastLegId) : null;
            const lastLegRefile = _isLastLegRefile(lastLeg, row, origin, depTime, legTimes);
            if (lastLeg && !lastLegRefile && row?.id !== lastLeg.id && Date.parse(depTime) > Date.parse(lastLeg.departure_time)) {
                if (row && !row.auto_leg_cancelled && !row.auto_leg_complete) {
                    row.auto_leg_cancelled = 2;
                    db.run('UPDATE segments SET auto_leg_cancelled=2 WHERE id=?', [row.id], () => {});
                }
                continue;
            }

            // After a swap, what the new tail flew before the pilot got to it is another crew's. Every leg
            // since the tour began used to be added (Mack's EJA23 swap, 12 legs back to three days earlier).
            if (!row && swapCutMs != null && Date.parse(depTime) < swapCutMs) continue;

            // Notes.md: "Flightaware/FPs will have some legs that'll drop when NJs decides they
            // aren't doing that flight -- need support for that." A cancelled leg that was never
            // created isn't worth creating at all.
            if (!row && _tfmsLegCancelled(legTimes)) continue;

            // An in-advance leg 3h+ past its departure with still no departure/track/arrival
            // event: NetJets dropped the plan without sending a cancellation (11% of filed plans
            // fleet-wide, research log 2026-10-30..11-03). Never created, or cancelled if it was.
            // Any leg, not only in-advance ones: a TFDM plan that never moved is just as dead. Mack's EJA22
            // HOU->ADS (12/1 14:00Z, never flew) was created on 12/5 from restored TFDM data and showed as
            // his first leg. Real movement on either feed keeps it.
            const neverMoved = !REALLY_DEPARTED_RE.test(flightState) && !_tfmsLegFlownNear(legTimes, leg.scheduledDepMs);
            const staleInAdvance = neverMoved && Date.now() - new Date(depTime).getTime() > 3 * 60 * 60 * 1000;
            if (!row && staleInAdvance) continue;

            if (!row) {
                // New leg -- created outright, future or not. Unlike the old reactive design,
                // TFDM already gives both ends up front for a filed-but-not-yet-departed leg, so
                // a future leg doesn't have to wait with a blank arrival_airport until it happens.
                //
                // arrTime is routinely null here -- TFDM can show a leg (SCHEDULED, a real
                // offBlockTime) well before TFMS has an actual filed flight plan for it, which is
                // the only place a REAL ETA can come from at all (confirmed live on EJA815: three
                // real TFDM legs for tomorrow, zero TFMS data for any of them yet). estimatedArrTime
                // (above) fills that gap with a real average duration for this route if we have
                // one, else a distance/cruise-speed estimate -- falling back to the same-instant
                // placeholder only if even that has nothing to work with (unresolvable airport
                // code). block_minutes is only ever written from REAL evidence (arrTime), never
                // the estimate -- an estimated duration showing up as a precise-looking block time
                // would overstate how certain it is; block_minutes stays unset until a real ETA
                // arrives and overwrites this via the normal refine path.
                const finalArrTime = arrTime || estimatedArrTime || depTime;
                const autoLegKey = `${cs}|${nj.tourStart}|${origin}>${finalDest || '?'}@${depTime}`;
                try {
                    const newId = await new Promise((resolve, reject) => {
                        db.run(
                            // Refuses a key that's already there, so a duplicate can't be written even if passes ever overlap.
                            `INSERT INTO segments (pilot_id, type, departure_time, arrival_time, departure_airport, arrival_airport, tail, flight_number, block_minutes, is_manual, auto_leg_key, auto_leg_complete)
                             SELECT ?, 'flight', ?, ?, ?, ?, ?, ?, ?, 0, ?, ? WHERE NOT EXISTS (SELECT 1 FROM segments WHERE pilot_id=? AND auto_leg_key=?)`,
                            [nj.pilotId, depTime, finalArrTime, origin, finalDest || '', nj.tail, legCs, null, autoLegKey, landed ? 1 : 0, nj.pilotId, autoLegKey],
                            function (err) { err ? reject(err) : resolve(this.changes ? this.lastID : null); }
                        );
                    });
                    if (newId == null) continue; // already there
                    touchedRowIds.add(newId);
                    existingRows.push({ id: newId, auto_leg_key: autoLegKey, departure_airport: origin, arrival_airport: finalDest || '', departure_time: depTime, arrival_time: finalArrTime, auto_leg_complete: landed ? 1 : 0, auto_leg_edited: 0, auto_leg_cancelled: 0 });
                    console.log(`[NetJets] ${nj.pilotKey}: new leg ${autoLegKey} ${origin}->${finalDest || '?'}`);
                    if (lastLegRefile) {
                        db.run('UPDATE pilot_tour_tail SET last_leg_id=? WHERE pilot_id=? AND tour_start_date=? AND last_leg_id=?', [newId, nj.pilotId, nj.tourStart, lastLeg.id], () => {});
                        nj.lastLegId = newId;
                        console.log(`[NetJets] ${nj.pilotKey}: last leg moved to the refile ${autoLegKey}`);
                    }
                } catch (e) { console.error('[NetJets] insert failed:', e.message); }
                continue;
            }

            if (row.auto_leg_edited) continue; // hands-off -- a human already corrected this row

            // Surfaced as a visible "cancelled" state rather than silently deleting the row, so
            // the pilot sees why a flight disappeared from their real plan. Marked once, then left
            // alone -- no further refine makes sense for a leg NetJets says isn't happening.
            if (_tfmsLegCancelled(legTimes) && !row.auto_leg_cancelled) {
                db.run('UPDATE segments SET auto_leg_cancelled=1 WHERE id=?', [row.id], () => {});
                console.log(`[NetJets] ${nj.pilotKey}: leg ${row.auto_leg_key} cancelled (${origin}->${dest || '?'})`);
                continue;
            }
            // A cancelled plan can still fly: real movement brings the leg back. A leg the pilot gave up
            // with "Leaving this aircraft" (2) stays off.
            if (row.auto_leg_cancelled === 1 && _tfmsLegFlown(legTimes)) {
                row.auto_leg_cancelled = 0;
                db.run('UPDATE segments SET auto_leg_cancelled=0 WHERE id=?', [row.id], () => {});
                console.log(`[NetJets] ${nj.pilotKey}: leg ${row.auto_leg_key} restored, it flew after being cancelled`);
            }
            if (row.auto_leg_cancelled) continue;
            if (staleInAdvance && !row.auto_leg_complete) {
                db.run('UPDATE segments SET auto_leg_cancelled=1 WHERE id=?', [row.id], () => {});
                console.log(`[NetJets] ${nj.pilotKey}: leg ${row.auto_leg_key} filtered out -- 3h past departure, never flew (plan dropped)`);
                continue;
            }

            // Refine whatever's newly known about an already-created leg.
            const updates = [], params = [];
            const rowDepMs = Date.parse(row.departure_time);
            const nextDepMs = existingRows.reduce((min, r) => {
                const ms = Date.parse(r.departure_time);
                return r.auto_leg_complete && !r.auto_leg_cancelled && ms > rowDepMs && norm3(r.departure_airport) === norm3(row.arrival_airport) && (min == null || ms < min) ? ms : min;
            }, null);
            const rowTimes = _netjetsRowTimes(row, legTimes, _tfmsLegFlown(legTimes) || REALLY_DEPARTED_RE.test(flightState), depTime, arrTime, nextDepMs);
            if (finalDest && finalDest !== row.arrival_airport) { updates.push('arrival_airport=?'); params.push(finalDest); }
            if (rowTimes.dep && rowTimes.dep !== row.departure_time) { updates.push('departure_time=?'); params.push(rowTimes.dep); }
            if (rowTimes.arr && rowTimes.arr !== row.arrival_time) { updates.push('arrival_time=?'); params.push(rowTimes.arr); }
            // No real evidence yet, but the row is still sitting on its original same-instant
            // placeholder (never refined with anything) -- fill it with the estimate instead of
            // leaving it looking like a zero-length flight. Only when the row is STILL the
            // placeholder, never overwriting a real value that happened to get set earlier --
            // this estimate must never regress something real back into a guess.
            else if (!rowTimes.arr && estimatedArrTime && row.arrival_time === row.departure_time) {
                updates.push('arrival_time=?'); params.push(estimatedArrTime);
            }
            // Both times are always real UTC ISO strings (tfms.js's processFlightTimes() runs
            // every field through .toISOString()), so block time is a plain diff -- no airport-
            // timezone lookup needed the way other parsers require for local-time-stored segments.
            const finalDepTime = rowTimes.dep || row.departure_time;
            const finalArrTime = rowTimes.arr || (row.arrival_time === row.departure_time ? estimatedArrTime : null) || row.arrival_time;
            if (finalDepTime && finalArrTime) {
                const block = Math.round((new Date(finalArrTime) - new Date(finalDepTime)) / 60000);
                if (isFinite(block) && block > 0) {
                    // Block time only from a real arrival time -- otherwise a placeholder estimate
                    // became a precise-looking block time (EJA492 CQF->HOT showed 593 minutes).
                    // Clearing it on an estimate is safe to read: the app works block out from the times.
                    if (rowTimes.real) { updates.push('block_minutes=?'); params.push(block); }
                    else if (rowTimes.arr && rowTimes.arr !== row.arrival_time) updates.push('block_minutes=NULL');
                    // Recorded into the NetJets-wide duration history ONLY from REAL evidence
                    // (arrTime) on a genuinely completed leg -- never from the estimate itself,
                    // so a guess can never compound into a worse guess for a later leg on this
                    // same city pair.
                    // Once per leg: this runs every poll, which had pushed CHS>SDF to 6,794 counts.
                    if (landed && rowTimes.real && !_routeDurationRecorded.has(row.id)) {
                        _routeDurationRecorded.add(row.id);
                        _recordRouteDuration(origin, dest, block);
                    }
                } else if (row.arrival_time || row.block_minutes != null) {
                    // finalArrTime is at or before finalDepTime -- physically impossible.
                    // Confirmed live 2026-10-30: a leg-blind pre-rewrite write left a stale
                    // arrival_time sitting on a row; once departure_time self-corrected to a
                    // real, later value on the next poll, nothing cleared the now-inconsistent
                    // arrival_time since there was no fresh replacement for it yet.
                    //
                    // Originally cleared both fields to NULL here -- confirmed live 2026-10-31
                    // that this broke MORE than it fixed: app.html has several places (the day
                    // map's here-now pin builder's own pilotFlights filter among them) that
                    // assume a type='flight' segment always has BOTH departure_time AND
                    // arrival_time, and silently drop/ignore any segment where that's not true --
                    // every other pilot type's real schedule always has both ends known upfront,
                    // so nothing ever exercised that assumption being false until NetJets. A null
                    // arrival_time made Mack's genuinely-airborne leg invisible to that whole
                    // pipeline, which fell through every rule to the final "show at home"
                    // fallback -- a worse, more confusing bug than the one being fixed. Setting
                    // arrival_time to departure_time instead (same instant -- a neutral "unknown
                    // yet" placeholder, not a fabricated duration) keeps every "has both times"
                    // assumption satisfied while block_minutes stays unset (0 isn't block>0, so
                    // it's never written) until a real, later estimate arrives and overwrites
                    // this placeholder via the normal refine path above.
                    updates.push('arrival_time=?', 'block_minutes=NULL'); params.push(finalDepTime);
                }
            }
            if (landed && !row.auto_leg_complete) updates.push('auto_leg_complete=1');
            if (updates.length) {
                params.push(row.id, row.auto_leg_key);
                db.run(`UPDATE segments SET ${updates.join(', ')} WHERE id=? AND auto_leg_key=?`, params, () => {});
                if (landed && !row.auto_leg_complete) console.log(`[NetJets] ${nj.pilotKey}: leg ${row.auto_leg_key} complete (${origin}->${finalDest || '?'})`);
            }
        }

        // A cancelled plan can drop out of the feeds above while its row is still on the schedule, so
        // the check in the loop never reaches it (James's MAF->FTW, cancelled 15h before departure).
        for (const r of existingRows) {
            if (touchedRowIds.has(r.id) || r.auto_leg_complete || r.auto_leg_cancelled || r.auto_leg_edited) continue;
            const rMs = Date.parse(r.departure_time);
            const plan = tfmsLegTimes.find(t => norm3(t.origin) === norm3(r.departure_airport) && norm3(t.dest) === norm3(r.arrival_airport)
                && t.scheduledDepMs != null && Math.abs(t.scheduledDepMs - rMs) <= NETJETS_LEG_MATCH_TOLERANCE_MS);
            if (plan && _tfmsLegCancelled(plan)) {
                r.auto_leg_cancelled = 1;
                db.run('UPDATE segments SET auto_leg_cancelled=1 WHERE id=? AND auto_leg_cancelled=0', [r.id], () => {});
                console.log(`[NetJets] ${nj.pilotKey}: leg ${r.auto_leg_key} cancelled (plan cancelled, no longer filed)`);
            }
        }

        // Origin-side mirror of the dest filter above, mainly for an in-advance leg
        // (_tfmsOnlyFlownLegs) that never flew: once the tail really departs an airport on a
        // different leg, an unflown row from that same airport that no current candidate matches
        // anymore can't be real. Same 15min same-departure tolerance as _findExistingNetjetsLeg,
        // bounded to 12h so a genuine later return through the same airport isn't touched.
        const confirmedDeps = allLegs
            .filter(l => REALLY_DEPARTED_RE.test(l.flightState || '') && l.scheduledDepMs != null)
            .map(l => ({ origin: norm3(l.origin), ms: l.scheduledDepMs }));
        for (const r of existingRows) {
            if (touchedRowIds.has(r.id) || r.auto_leg_complete || r.auto_leg_cancelled || r.auto_leg_edited) continue;
            const rMs = r.departure_time ? new Date(r.departure_time).getTime() : null;
            if (rMs == null) continue;
            const supersededBy = confirmedDeps.find(c => c.origin === r.departure_airport
                && Math.abs(c.ms - rMs) > NETJETS_SAME_DEPARTURE_TOLERANCE_MS && Math.abs(c.ms - rMs) <= 12 * 60 * 60 * 1000);
            if (!supersededBy) continue;
            db.run('UPDATE segments SET auto_leg_cancelled=1 WHERE id=? AND auto_leg_cancelled=0', [r.id], () => {});
            console.log(`[NetJets] ${nj.pilotKey}: leg ${r.auto_leg_key} filtered out -- tail really left ${r.departure_airport} on a different leg`);
        }

        // Hidden, not cancelled (auto_leg_cancelled=4): a filed leg that can't happen because the
        // chain has the tail somewhere else then (EJA23's EGE->SBA while it flies LAS->XNA). Decided
        // again every poll, so it comes back if the chain reaches it or it moves. Nothing here
        // needs the aircraft to move, or NetJets to cancel the plan.
        for (const r of existingRows) {
            if (r.auto_leg_complete || r.auto_leg_edited || ![0, 4].includes(r.auto_leg_cancelled || 0)) continue;
            const rMs = Date.parse(r.departure_time);
            if (Number.isNaN(rMs)) continue;
            const o = norm3(r.departure_airport), d = norm3(r.arrival_airport);
            const sameLeg = l => norm3(l.origin) === o && norm3(l.dest) === d && l.scheduledDepMs != null
                && Math.abs(l.scheduledDepMs - rMs) <= NETJETS_LEG_MATCH_TOLERANCE_MS;
            const plan = tfmsLegTimes.find(sameLeg);
            const moved = _tfmsLegFlown(plan) || allLegs.some(l => sameLeg(l) && REALLY_DEPARTED_RE.test(l.flightState || ''));
            const onChain = [...upcomingChain.legs].some(sameLeg);
            const tailAt = moved || onChain ? null : _netjetsTailElsewhere(upcomingChain, o, rMs);
            if (tailAt && !r.auto_leg_cancelled) {
                r.auto_leg_cancelled = 4;
                db.run('UPDATE segments SET auto_leg_cancelled=4 WHERE id=? AND auto_leg_cancelled=0', [r.id], () => {});
                console.log(`[NetJets] ${nj.pilotKey}: leg ${r.auto_leg_key} hidden -- its chain has the tail at ${tailAt} then`);
            } else if (!tailAt && r.auto_leg_cancelled === 4 && (moved || onChain || rMs > Date.now())) {
                // Not just "no stop says otherwise": a leg left behind before the chain starts has no
                // stop either, and EJA492's SNA->LAS came back once the tail had flown past it.
                r.auto_leg_cancelled = _tfmsLegCancelled(plan) ? 1 : 0;
                db.run('UPDATE segments SET auto_leg_cancelled=? WHERE id=? AND auto_leg_cancelled=4', [r.auto_leg_cancelled, r.id], () => {});
                console.log(`[NetJets] ${nj.pilotKey}: leg ${r.auto_leg_key} ${r.auto_leg_cancelled ? 'cancelled' : 'back on the schedule'}`);
            }
        }

        // Another crew's legs on this tail (auto_leg_cancelled=5): before the pilot took it over, at the
        // start of a tour or after a swap. Decided again every poll, so a changed commute, start airport
        // or plan brings them back.
        const { handoverMs } = handoverOf();
        for (const r of existingRows) {
            if (r.auto_leg_edited || ![0, 4, 5].includes(r.auto_leg_cancelled || 0)) continue;
            const rDepMs = Date.parse(r.departure_time);
            if (!(rDepMs >= tourStartMs) || !ownRow(r)) continue; // earlier tours and an earlier stint on this tail
            const before = handoverMs != null && rDepMs < handoverMs;
            if (before && r.auto_leg_cancelled !== 5) {
                r.auto_leg_cancelled = 5;
                db.run('UPDATE segments SET auto_leg_cancelled=5 WHERE id=? AND auto_leg_cancelled IN (0, 4)', [r.id], () => {});
                console.log(`[NetJets] ${nj.pilotKey}: leg ${r.auto_leg_key} hidden -- before they took over the aircraft`);
            } else if (!before && r.auto_leg_cancelled === 5) {
                r.auto_leg_cancelled = 0;
                db.run('UPDATE segments SET auto_leg_cancelled=0 WHERE id=? AND auto_leg_cancelled=5', [r.id], () => {});
                console.log(`[NetJets] ${nj.pilotKey}: leg ${r.auto_leg_key} back on the schedule`);
            }
        }
    }
}

// Proactive "add your tail" reminder, one day ahead of each NetJets tour -- requested directly
// after confirming entering the tail late (after the first leg already landed) genuinely loses
// that leg with no way to recover it (SWIM has no backlog/snapshot to replay, see the "NOTAMs via
// SWIM" section in CLAUDE.md for the same limitation hit before). Also nudges logging any
// deadhead/commute to get to the aircraft (the existing manual "Commute" flight type already
// covers this -- no new data model needed, just a reminder to use it) since that leg is invisible
// to tail-based tracking entirely. Deduped via pilot_tour_reminder_sent so a pilot who hasn't
// entered a tail yet isn't renotified every time this runs, only once per tour.
function checkNetjetsTourReminders() {
    const db = getDB();
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    db.all(`SELECT id, pilot_key FROM pilots WHERE parser_type='manual_netjets'`, [], (err, pilots) => {
        if (err || !pilots || !pilots.length) return;
        pilots.forEach(p => {
            _netjetsTourStartServer(db, p.id, tomorrow, (tourStart) => {
                if (tourStart !== tomorrow) return; // tomorrow isn't day 1 of a tour -- nothing to remind about
                db.get(`SELECT tail FROM pilot_tour_tail WHERE pilot_id=? AND tour_start_date=?`, [p.id, tourStart], (err3, tailRow) => {
                    if (!err3 && tailRow && tailRow.tail) return; // already set, nothing to nudge
                    db.run(`INSERT OR IGNORE INTO pilot_tour_reminder_sent (pilot_id, tour_start_date) VALUES (?, ?)`, [p.id, tourStart], function(err4) {
                        if (err4 || this.changes === 0) return; // already sent for this tour
                        _notifyPilot(db, p.pilot_key, 'Tour starts tomorrow',
                            "Add your tail # and starting airport before you depart — a leg flown before it's saved can't be recovered. Also log any deadhead/commute to get to the aircraft.",
                            '/app');
                    });
                });
            });
        });
    });
}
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

// Health check
app.get('/api/health', (req, res) => {
    res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// App version — reads from package.json so only one place to update
app.get('/api/version', (req, res) => {
    res.json({ version: require('./package.json').version });
});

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
    res.download(path.join(__dirname, 'dispatch.db'), 'dispatch.db');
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

// Landing page at root (unauthenticated entry point)
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'landing.html'));
});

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

// Dynamic manifest — embeds ?u=TOKEN into start_url so iOS PWA shortcut preserves auth
app.get('/manifest.json', (req, res) => {
    const token = req.query.u;
    const manifest = {
        name: 'CrewSync', short_name: 'CrewSync',
        description: 'Flight crew scheduling and tracking',
        start_url: token ? `/app?u=${encodeURIComponent(token)}` : '/app',
        display: 'standalone',
        background_color: '#000000', theme_color: '#000000',
        orientation: 'portrait-primary',
        icons: [
            { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
            { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
            { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }
        ]
    };
    res.setHeader('Content-Type', 'application/manifest+json');
    res.json(manifest);
});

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

// Main app
app.get('/app', sendAppHtml);

// Manual / wiki — public, no auth required
app.get('/manual', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'manual.html'));
});

// Join / onboarding
app.get('/join', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'join.html'));
});

// Demo — read-only view, no token required
app.get('/demo', sendAppHtml);

// Demo API — returns fake data, never touches the real DB. Segments are built
// fresh per request (anchored to the current month) rather than once at
// server start, so the demo never goes stale no matter how long the server
// has been running -- see demo-data.js for why.
app.get('/api/demo/pilots/:pilotKey', (req, res) => {
    const key = req.params.pilotKey;
    const pilot = DEMO_PILOTS[key];
    if (!pilot) return res.status(404).json({ error: 'Demo pilot not found' });
    const segments = buildDemoSegments()[key] || [];
    res.json({ ...pilot, segments });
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
        res.json({ pilotKey: row.pilot_key, name: row.name, base: row.base, isViewer: row.role === 'viewer', sharedBy: row.shared_by || null, wrappedSeen: row.wrapped_seen || null });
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

// Join: create a new pilot
app.post('/api/join', async (req, res) => {
    const { firstName, lastName, base, homeAirport, role, parserType, airlineCode } = req.body;
    if (!firstName) return res.status(400).json({ error: 'Name required' });

    const db = getDB();
    const name = cleanText(lastName ? `${cleanText(firstName)} ${cleanText(lastName)}` : firstName);
    if (!name) return res.status(400).json({ error: 'Name required' });
    // Derive a unique pilot_key from first name, add number suffix if collision
    const baseKey = String(firstName).trim().toLowerCase().replace(/[^a-z0-9]/g, '') || 'pilot';
    const token = generateToken();
    const safeRole    = cleanText(role, 40);
    const safeParser  = (String(parserType || 'other').trim().match(/^[a-z0-9_]{1,40}$/) || ['other'])[0];
    const safeCode    = cleanText(airlineCode, 8).toUpperCase();
    const safeHome    = cleanAirport(homeAirport);

    const tryInsert = (key, attempt) => {
        const finalKey = attempt === 0 ? key : `${key}${attempt}`;
        db.run(
            `INSERT INTO pilots (pilot_key, name, base, home_airport, role, parser_type, airline_code, token) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [finalKey, name, cleanAirport(base), safeHome, safeRole, safeParser, safeCode, token],
            function(err) {
                if (err && err.message.includes('UNIQUE')) return tryInsert(key, attempt + 1);
                if (err) return res.status(500).json({ error: err.message });
                res.json({ success: true, pilotKey: finalKey, token, link: `/app?u=${token}` });
            }
        );
    };
    tryInsert(baseKey, 0);
});

// Keep the process alive — log unhandled errors instead of crashing silently
process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection]', reason);
});
process.on('uncaughtException', (err) => {
    console.error('[uncaughtException]', err);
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

// Airport city batch lookup
app.get('/api/airports/cities', (req, res) => {
    const codes = (req.query.codes || '').split(',').map(c => c.trim().toUpperCase()).filter(Boolean).slice(0, 100);
    const result = {};
    codes.forEach(code => {
        const city = _airportCities[code] || _airportCities['K' + code] || null;
        if (city) result[code] = city;
    });
    res.json(result);
});

// Airport coordinate batch lookup — fills gaps when airports aren't in the client's airports.json.
// Uses _aptCoords built from airports.dat (ICAO codes like KSFO, KSTL are included).
app.get('/api/airports/coords', (req, res) => {
    const codes = (req.query.codes || '').split(',').map(c => c.trim().toUpperCase()).filter(Boolean).slice(0, 100);
    const result = {};
    codes.forEach(code => {
        // Try exact code, then K-prefix for 3-letter IATA, then last-3 only for non-K/C ICAO codes
        const coords = _aptCoords[code]
            || (code.length === 3 ? _aptCoords['K' + code] : null)
            || (code.length === 4 && code[0] !== 'K' && code[0] !== 'C' ? _aptCoords[code.slice(1)] : null);
        if (coords) result[code] = coords; // [lat, lon]
    });
    res.json(result);
});

// Analytics event ingestion
app.post('/api/analytics', (req, res) => {
    const { pilot_key, event } = req.body;
    if (!pilot_key || !event) return res.status(400).json({ error: 'Missing fields' });
    const db = getDB();
    db.run('INSERT INTO usage_events (pilot_key, event) VALUES (?, ?)', [pilot_key, event], err => {
        if (err) return res.status(500).json({ error: err.message });
        res.json({ ok: true });
    });
});

// Internal helper — log an event server-side (fire and forget)
function logEvent(pilotKey, event) {
    if (!pilotKey || pilotKey === 'admin') return;
    const db = getDB();
    db.run('INSERT INTO usage_events (pilot_key, event) VALUES (?, ?)', [pilotKey, event], () => {});
}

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
        if (_schedaeroStatus && !_schedaeroStatus.ok) attention.push({ kind: 'schedaero', text: `Schedaero check failed: ${_schedaeroStatus.msg}` });

        // System health
        const feeds = {};
        for (const [name, m] of [['SWIM (en route)', swim], ['STDDS (surface)', stdds], ['TFMS (flight plans)', tfms], ['TFDM (towers)', tfdm]])
            feeds[name] = { enabled: typeof m.isEnabled === 'function' ? !!m.isEnabled() : true, ...(typeof m.feedStatus === 'function' ? m.feedStatus() : {}) };
        let crewCalendarBuilt = null;
        try { crewCalendarBuilt = fs.statSync(path.join(process.env.CREW_CALENDAR_DIR || path.join(__dirname, '..', 'crew-calendar'), 'crew-calendar.html')).mtimeMs; } catch (_) {}
        const mem = process.memoryUsage();
        res.json({
            attention, netjets,
            system: { feeds, liveFeeds: process.env.LIVE_FEEDS === '1', startedAt: now - Math.round(process.uptime() * 1000),
                rssMb: Math.round(mem.rss / 1048576), heapMb: Math.round(mem.heapUsed / 1048576),
                errors24h: _errorTimes.filter(t => t > now - 86400000).length, schedaero: _schedaeroStatus, crewCalendarBuilt },
        });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/admin/stats', requireAdmin, (req, res) => {
    const db = getDB();
    const q  = (sql, p = []) => new Promise((ok, fail) => db.all(sql, p, (e, r) => e ? fail(e) : ok(r)));
    const q1 = (sql, p = []) => new Promise((ok, fail) => db.get(sql, p,  (e, r) => e ? fail(e) : ok(r)));

    Promise.all([
        // Segment counts by type
        q(`SELECT type, COUNT(*) as count FROM segments GROUP BY type ORDER BY count DESC`),
        // Total non-admin pilots
        q1(`SELECT COUNT(*) as count FROM pilots WHERE pilot_key != 'admin'`),
        // Pilots with at least one future flight
        q1(`SELECT COUNT(DISTINCT pilot_id) as count FROM segments WHERE type='flight' AND departure_time >= datetime('now')`),
        // Pilots who uploaded in last 30 days
        q1(`SELECT COUNT(DISTINCT pilot_id) as count FROM segments WHERE created_at >= datetime('now', '-30 days')`),
        // Schedule date range
        q1(`SELECT MIN(departure_time) as earliest, MAX(departure_time) as latest FROM segments WHERE type='flight'`),
        // Unique airports across all flight segments
        q1(`SELECT COUNT(DISTINCT departure_airport) as count FROM segments WHERE type='flight' AND departure_airport != ''`),
        // Top departure airports
        q(`SELECT departure_airport as airport, COUNT(*) as count FROM segments WHERE type='flight' AND departure_airport != '' GROUP BY departure_airport ORDER BY count DESC LIMIT 8`),
        // Manual entries
        q1(`SELECT COUNT(*) as count FROM segments WHERE is_manual = 1`),
        // Crew intel by category
        q(`SELECT category, COUNT(*) as count FROM crew_intel GROUP BY category ORDER BY count DESC`),
        // Pilots who contributed to crew intel
        q1(`SELECT COUNT(DISTINCT added_by) as count FROM crew_intel`),
        // Push subscriptions (distinct pilots)
        q1(`SELECT COUNT(DISTINCT pilot_key) as count FROM push_subscriptions`),
        // Total crossings found (notifications)
        q1(`SELECT COUNT(*) as count FROM notifications`),
        // Upload events last 8 weeks (one "upload" = distinct pilot+day in segments.created_at)
        q(`SELECT strftime('%Y-%W', d) as week, COUNT(*) as uploads FROM (SELECT pilot_id, date(created_at) as d FROM segments GROUP BY pilot_id, date(created_at)) GROUP BY week ORDER BY week DESC LIMIT 8`),
        // View usage — how often each view is opened (last 90 days)
        q(`SELECT event, COUNT(*) as count FROM usage_events WHERE event LIKE 'view:%' AND created_at >= datetime('now', '-90 days') GROUP BY event ORDER BY count DESC`),
        // Daily active usage (distinct pilots with any event per day, last 30 days)
        q(`SELECT date(created_at) as day, COUNT(DISTINCT pilot_key) as pilots FROM usage_events WHERE created_at >= datetime('now', '-30 days') GROUP BY day ORDER BY day`),
        // Total app opens
        q1(`SELECT COUNT(*) as count FROM usage_events WHERE event = 'app:open'`),
        // Active pilots last 7 days
        q1(`SELECT COUNT(DISTINCT pilot_key) as count FROM usage_events WHERE created_at >= datetime('now', '-7 days')`),
    ]).then(([segsByType, totalPilots, pilotsWithFuture, recentUploaders, schedRange, uniqueAirports, topAirports, manualSegs, intelByCat, intelContribs, pushPilots, crossingsFound, weeklyUploads, viewUsage, dailyActive, totalOpens, activeLast7]) => {
        const totalSegs = segsByType.reduce((s, r) => s + r.count, 0);
        const intelTotal = intelByCat.reduce((s, r) => s + r.count, 0);
        res.json({
            pilots:         { total: totalPilots?.count || 0, withFutureSchedule: pilotsWithFuture?.count || 0, recentUploaders: recentUploaders?.count || 0, activeLast7: activeLast7?.count || 0 },
            segments:       { total: totalSegs, byType: segsByType, manual: manualSegs?.count || 0 },
            schedule:       { earliest: schedRange?.earliest, latest: schedRange?.latest, uniqueAirports: uniqueAirports?.count || 0 },
            topAirports,
            intel:          { total: intelTotal, byCategory: intelByCat, contributors: intelContribs?.count || 0 },
            push:           { pilots: pushPilots?.count || 0 },
            crossings:      { total: crossingsFound?.count || 0 },
            weeklyUploads:  weeklyUploads.reverse(),
            usage:          { viewCounts: viewUsage, dailyActive, totalOpens: totalOpens?.count || 0 },
        });
    }).catch(err => res.status(500).json({ error: err.message }));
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
    unparkIfNewLeg, parkedForLeg, airborneForLeg, isParked, markParked, unpark,
    _njDepartedMs, _tfmsLegFlown, _tfmsLegFlownNear, _tfmsLegCancelled, _tfmsPlanFor,
    _netjetsTailElsewhere, _netjetsUpcomingChain, _tfmsOnlyFlownLegs, _findExistingNetjetsLeg, _njChainStart,
    state: { _parkedAt, _parkedOrigin, _parkedCallsigns, _everAirborneAt, _everAirborneOrigin, _everAirborneCallsigns },
};
