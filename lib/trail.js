// Live-map trails, shared by the SWIM feeds (docs/live-tracking.md "Trails: one leg, one radar at a time").
// A trail point is [lat, lon, ms].
//
// Several radars report one aircraft at once: ERAM centers either side of a boundary (SFDPS), terminal radar
// from more than one facility or sensor, and surface radar (STDDS: STARS and ASDE-X). Each runs a second or
// more behind the others, so appending every report as it arrived drew the line back and forth between them.

const SOURCE_QUIET_MS = 20000; // follow one radar until it has been quiet this long
const MIN_GAP_MS = 4000;       // points at least this far apart
const REVERSAL_MS = 15000;     // a turn-around this soon is a late report, not the aircraft
const NEAR_MS = 30000;         // a terminal point within this of an en-route one replaces it
const HEAD_GAP_MS = 15 * 60 * 1000; // a gap this long before a trail is the aircraft parked between legs

function turnDeg(a, b, c) {
    const R = Math.PI / 180;
    const brg = (p, q) => Math.atan2(Math.sin((q[1] - p[1]) * R) * Math.cos(q[0] * R),
        Math.cos(p[0] * R) * Math.sin(q[0] * R) - Math.sin(p[0] * R) * Math.cos(q[0] * R) * Math.cos((q[1] - p[1]) * R)) / R;
    if ((a[0] === b[0] && a[1] === b[1]) || (b[0] === c[0] && b[1] === c[1])) return 0;
    const d = Math.abs(brg(a, b) - brg(b, c)) % 360;
    return d > 180 ? 360 - d : d;
}

// Adds one report to entry.trail if it belongs there. srcKey names the radar (e.g. 'eram:ZNY', 'tais:MIA');
// ts is the report's time. Returns true when a point was added.
function addTrailPoint(entry, lat, lon, srcKey, ts) {
    if (entry.trailSrc && entry.trailSrc !== srcKey && ts - (entry.trailSrcAt || 0) < SOURCE_QUIET_MS) return false;
    entry.trailSrc = srcKey;
    entry.trailSrcAt = ts;
    entry.trail = entry.trail || [];
    const last = entry.trail[entry.trail.length - 1];
    // Also drops a report older than the last point (late delivery).
    if (last && ts - last[2] < MIN_GAP_MS) return false;
    // One radar can still have two sensors under one label (EJA22/EJA23 kept reversing after the source pin).
    // A jet can't turn around within seconds: of the last point and this one, the one nearer where the line
    // came from is the late report, and it goes.
    const prev = entry.trail[entry.trail.length - 2];
    if (prev && last && ts - last[2] < REVERSAL_MS && turnDeg(prev, last, [lat, lon]) > 120) {
        const d2 = (p, q) => (p[0] - q[0]) ** 2 + ((p[1] - q[1]) * Math.cos(p[0] * Math.PI / 180)) ** 2;
        if (d2(prev, [lat, lon]) <= d2(prev, last)) return false;
        entry.trail.pop();
    }
    entry.trail.push([lat, lon, ts]);
    if (entry.trail.length > 4000) entry.trail.splice(0, entry.trail.length - 4000);
    return true;
}

// One trail from STDDS (terminal + surface) and SFDPS (en-route). Near an airport both track the aircraft at
// the same moments, so the two lists sorted together alternate between radars. Terminal radar is the more
// precise there: its points win, and an en-route point stays only where terminal radar has none within NEAR_MS.
function mergeTrails(terminal, enroute) {
    if (!terminal?.length) return enroute || [];
    if (!enroute?.length) return terminal;
    const times = terminal.map(p => p[2]).sort((a, b) => a - b);
    const covered = ms => {
        let lo = 0, hi = times.length - 1;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (times[mid] < ms) lo = mid + 1; else hi = mid; }
        return Math.abs(times[lo] - ms) <= NEAR_MS || (lo > 0 && Math.abs(times[lo - 1] - ms) <= NEAR_MS);
    };
    return [...terminal, ...enroute.filter(p => !covered(p[2]))].sort((a, b) => a[2] - b[2]);
}

// The part of an older trail (ADS-B history) that leads into a trail starting at beforeMs: the unbroken run
// just before it. A gap of HEAD_GAP_MS or more is the aircraft parked between legs, so anything before that
// belongs to an earlier leg.
function legHead(points, beforeMs) {
    const pts = (points || []).filter(p => p[2] < beforeMs).sort((a, b) => a[2] - b[2]);
    let i = pts.length - 1;
    if (i < 0 || beforeMs - pts[i][2] >= HEAD_GAP_MS) return [];
    while (i > 0 && pts[i][2] - pts[i - 1][2] < HEAD_GAP_MS) i--;
    return pts.slice(i);
}

module.exports = { addTrailPoint, mergeTrails, legHead, turnDeg, SOURCE_QUIET_MS, MIN_GAP_MS, REVERSAL_MS, NEAR_MS, HEAD_GAP_MS };
