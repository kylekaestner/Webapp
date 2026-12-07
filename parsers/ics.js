// Calendar feed (.ics) parsers: generic ICS, RosterBuster (GoJet), Delta MiCrew, American MobileCCI, Southwest CrewHub, AIMS eCrew (Sun Country, Atlas).
// Moved out of server.js unchanged (2026-12-06); tests/parsers.test.js pins the output.
const { _aptTimezone } = require('../lib/airports');
const { formatICSDatetime, localTZToUTC } = require('./time');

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

// Operating code aliases for eCrew airlines, keyed by main ICAO code.
// Each alias maps a prefix found in the schedule → the ICAO prefix to store.
// Numeric-only codes always get the main ICAO prefix.
const ECREW_IATA_ALIASES = {
    'SCX': { 'SY': 'SCX' },                         // Sun Country: SY → SCX
    'GTI': { 'PAC': 'PAC', '5Y': 'GTI', 'PO': 'PAC' }, // Atlas: PAC stays PAC, 5Y→GTI, PO (Polar IATA)→PAC
};

// United Airlines CCS+ calendar sharing -- parser_type: 'ics_united'. The pilot sets a calendar password in
// CCS+ (Calendar -> ... -> Calendar Sharing) and the server fetches
// https://ccsplus.ual.com/calendarsyncapi/api/Calendar/GetCalendar with HTTP Basic (employee ID + that password).
// Built from one real feed (2026-12-07) that held only absence events, one per code covering a date range:
//   SUMMARY:TRP  DESCRIPTION:TRP - TRN PAID 3:07 HRS  LOCATION:SFO
//   DTSTART;TZID=America/Los_Angeles:20261130T000100  DTEND;TZID=...:20261229T235959
//   UID:<employee id>-20261130-20261229-TRP-TRP-CalendarAbsences::<n>-<description>
// No trips were in it yet, so any event that isn't a CalendarAbsences one is reported as a warning (shown in the
// admin panel) and skipped, until a real trip shows how they look. Don't guess the trip format.
const UNITED_ABSENCE = {
    TRP: 'training',   // "TRN PAID": training
    NHBT: null,        // "NEWHIRE DAYS BTN TR": new-hire days between training, off
    RTLV: null,        // "RETURN FROM LEAVE": off
};
function parseUnitedCCSICS(text) {
    const events = [], warnings = [];
    const unfolded = text.replace(/\r?\n[ \t]/g, '');
    const blocks = unfolded.split(/BEGIN:VEVENT/gi).slice(1);
    for (const b of blocks) {
        const lines = b.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
        const getField = prefix => {
            const up = prefix.toUpperCase();
            const ln = lines.find(l => { const u = l.toUpperCase(); return u.startsWith(up + ':') || u.startsWith(up + ';'); });
            if (!ln) return '';
            const ci = ln.indexOf(':');
            return ci >= 0 ? ln.slice(ci + 1).replace(/\\,/g, ',').replace(/\\n/g, '\n').trim() : '';
        };
        const uid = getField('UID'), summary = getField('SUMMARY').toUpperCase(), description = getField('DESCRIPTION');
        const start = getField('DTSTART'), end = getField('DTEND');
        if (!/-CalendarAbsences::/i.test(uid)) {
            warnings.push(`Unrecognized United event "${summary || '?'}" (${description || 'no description'}) starting ${start.slice(0, 8)}: not built yet, send it to Kyle.`);
            continue;
        }
        if (!/^\d{8}/.test(start) || !/^\d{8}/.test(end)) {
            warnings.push(`United absence "${summary}" has an unrecognized date format.`);
            continue;
        }
        if (!(summary in UNITED_ABSENCE)) {
            warnings.push(`Unrecognized United absence code "${summary}" (${description}): skipped, shown as off.`);
            continue;
        }
        const type = UNITED_ABSENCE[summary];
        if (!type) continue;
        // One segment per calendar day, like the other parsers' training/vacation days. DTEND is 23:59:59 on the
        // last day, so the range is inclusive.
        const day = new Date(Date.UTC(+start.slice(0, 4), +start.slice(4, 6) - 1, +start.slice(6, 8)));
        const last = Date.UTC(+end.slice(0, 4), +end.slice(4, 6) - 1, +end.slice(6, 8));
        for (let n = 0; day.getTime() <= last && n < 400; n++, day.setUTCDate(day.getUTCDate() + 1)) {
            events.push({ type, departureTime: `${day.toISOString().slice(0, 10)}T00:00:00` });
        }
    }
    return { events, warnings };
}

module.exports = { parseICS, parseRosterBusterICS, parseDeltaMiCrewICS, parseAmericanICS, parseSouthwestICS, parseECrewICS, parseUnitedCCSICS, ECREW_IATA_ALIASES };
