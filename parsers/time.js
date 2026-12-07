// Time helpers shared by the schedule parsers and server.js: ICS date strings, local airport time to UTC, reserve windows to the base clock.
// Moved out of server.js unchanged (2026-12-06); tests/parsers.test.js pins the output.
const { _aptTimezone } = require('../lib/airports');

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

module.exports = { formatICSDatetime, _tzFormatter, localTZToUTC, _reservesToBaseTime };
