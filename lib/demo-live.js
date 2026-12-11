// Simulated live tracking for /demo. The demo crew is fake, so no feed has their flights; this
// answers the same live endpoints the app uses (/flight-status, /live-position, /early-landings)
// from the demo schedule instead, so the map, grid and list show legs taxiing, flying and parked
// on time, the way they would for a real pilot.
//
// Every leg flies exactly on schedule: taxi out at departure, airborne along the great circle,
// taxi in, parked at the scheduled arrival. Legs are matched by departure airport and time (and
// NetJets legs by departure airport and arrival), never by callsign alone, because one callsign
// can fly several legs a day.

const { _aptCoords } = require('./airports');
const { DEMO_PILOTS, buildDemoSegments, localToMs } = require('./demo-data');

const MIN = 60000;
// Local testing only: shift the demo clock (ms) to a moment when legs are flying.
const CLOCK_SHIFT = parseInt(process.env.DEMO_CLOCK_SHIFT_MS, 10) || 0;
const clock = () => Date.now() + CLOCK_SHIFT;
const REGIONAL = new Set(['SKW', 'RPA', 'GJS']);

let _legs = null, _legsAt = 0;
function demoLegs(now = clock()) {
    if (_legs && now - _legsAt < 5 * MIN) return _legs;
    const segs = buildDemoSegments(new Date(now));
    const keys = Object.keys(DEMO_PILOTS);
    _legs = [];
    for (const key of keys) {
        const carrier = DEMO_PILOTS[key].airline_code;
        for (const s of segs[key]) {
            if (s.type !== 'flight') continue;
            const depMs = localToMs(s.departure_time.slice(0, 10), s.departure_time.slice(11, 16), s.departure_airport);
            const arrMs = depMs + s.block_minutes * MIN;
            _legs.push({ origin: s.departure_airport, dest: s.arrival_airport, depMs, arrMs, blk: s.block_minutes,
                carrier: s.trip === 'COMMUTE' ? 'AIRLINE' : carrier, tail: s.tail });
        }
    }
    _legsAt = now;
    return _legs;
}

const norm = a => String(a || '').toUpperCase().replace(/^K(?=[A-Z]{3}$)/, '');
function findLeg({ origin, depMs, arrMs }, now = clock()) {
    const o = norm(origin);
    return demoLegs(now).find(l => norm(l.origin) === o
        && (depMs ? Math.abs(l.depMs - depMs) <= 2 * MIN : true)
        && (arrMs ? Math.abs(l.arrMs - arrMs) <= 2 * MIN : true)
        && (depMs || arrMs)) || null;
}

// ── Where the airplane is ────────────────────────────────────────────────────
const rad = d => d * Math.PI / 180, deg = r => r * 180 / Math.PI;
function gcPoint(a, b, f) {
    const [la1, lo1, la2, lo2] = [rad(a[0]), rad(a[1]), rad(b[0]), rad(b[1])];
    const d = 2 * Math.asin(Math.sqrt(Math.sin((la2 - la1) / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin((lo2 - lo1) / 2) ** 2));
    if (d === 0) return [a[0], a[1]];
    const A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
    const x = A * Math.cos(la1) * Math.cos(lo1) + B * Math.cos(la2) * Math.cos(lo2);
    const y = A * Math.cos(la1) * Math.sin(lo1) + B * Math.cos(la2) * Math.sin(lo2);
    const z = A * Math.sin(la1) + B * Math.sin(la2);
    return [deg(Math.atan2(z, Math.hypot(x, y))), deg(Math.atan2(y, x))];
}
function bearing(a, b) {
    const [la1, la2, dl] = [rad(a[0]), rad(b[0]), rad(b[1] - a[1])];
    return (deg(Math.atan2(Math.sin(dl) * Math.cos(la2), Math.cos(la1) * Math.sin(la2) - Math.sin(la1) * Math.cos(la2) * Math.cos(dl))) + 360) % 360;
}
function distNm(a, b) {
    const [la1, lo1, la2, lo2] = [rad(a[0]), rad(a[1]), rad(b[0]), rad(b[1])];
    return 3440.1 * 2 * Math.asin(Math.sqrt(Math.sin((la2 - la1) / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin((lo2 - lo1) / 2) ** 2));
}

function phases(l) {
    const taxiOut = l.blk >= 45 ? 12 * MIN : 5 * MIN;
    const taxiIn = l.blk >= 45 ? 7 * MIN : 3 * MIN;
    return { off: l.depMs + taxiOut, on: l.arrMs - taxiIn };
}
function cruiseAlt(l) {
    if (l.carrier === 'EJA') return 43000;
    if (REGIONAL.has(l.carrier)) return 33000;
    return l.blk > 300 ? 38000 : 36000;
}

// Shown speed in cruise. Schedule blocks pad for taxi and traffic, so distance over airborne
// time reads slow on short legs; show a believable cruise speed for the type instead.
function cruiseSpeed(l, gs) {
    const [lo, hi] = REGIONAL.has(l.carrier) ? [380, 470] : [430, 540];
    return Math.max(lo, Math.min(hi, gs));
}

// The leg's state at `now`: 'scheduled' | 'taxi-out' | 'airborne' | 'taxi-in' | 'parked'
function legState(l, now) {
    const { off, on } = phases(l);
    if (now < l.depMs) return 'scheduled';
    if (now < off) return 'taxi-out';
    if (now < on) return 'airborne';
    if (now < l.arrMs) return 'taxi-in';
    return 'parked';
}

function positionAt(l, now, callsign) {
    const a = _aptCoords[l.origin], b = _aptCoords[l.dest];
    if (!a || !b) return null;
    const state = legState(l, now);
    const { off, on } = phases(l);
    const base = { found: true, callsign, origin: l.origin, dest: l.dest, source: 'demo', hex: null, parked: false, type: null };
    if (state === 'taxi-out') return { ...base, lat: a[0], lon: a[1], altFt: 0, onGround: true, speedKts: 12, heading: bearing(a, b), trail: [] };
    if (state === 'taxi-in') return { ...base, lat: b[0], lon: b[1], altFt: 0, onGround: true, speedKts: 10, heading: bearing(a, b), trail: [] };
    if (state !== 'airborne') return null;
    const f = (now - off) / (on - off);
    const p = gcPoint(a, b, f);
    const ahead = gcPoint(a, b, Math.min(1, f + 0.01));
    const climb = 20 * MIN, descent = 25 * MIN, alt = cruiseAlt(l);
    const altFt = Math.round(Math.min(alt, alt * (now - off) / climb, alt * (on - now) / descent) / 100) * 100;
    const gs = Math.round(distNm(a, b) / ((on - off) / 3600000));
    const trail = [];
    for (let t = off; t < now; t += 2 * MIN) {
        const q = gcPoint(a, b, (t - off) / (on - off));
        trail.push([+q[0].toFixed(4), +q[1].toFixed(4), t]);
    }
    trail.push([+p[0].toFixed(4), +p[1].toFixed(4), now]);
    return { ...base, lat: +p[0].toFixed(4), lon: +p[1].toFixed(4), altFt: Math.max(altFt, 1500), onGround: false,
        speedKts: now - off < climb || on - now < descent ? Math.min(gs, 280) : cruiseSpeed(l, gs), heading: Math.round(f < 1 ? bearing(p, ahead) : bearing(a, b)), trail, hadTrail: true };
}

// ── Endpoint answers ─────────────────────────────────────────────────────────
function flightStatus(q, now = clock()) {
    const list = String(q.callsigns || '').split(',').map(s => s.toUpperCase().replace(/\s/g, '')).filter(Boolean).slice(0, 50);
    const origins = String(q.origins || '').split(',');
    const arrivals = String(q.arrivals || '').split(',');
    const deps = String(q.deps || '').split(',');
    const out = { parked: [], live: [], airborne: [], onGround: {}, times: {}, perLeg: {} };
    const add = (arr, cs) => { if (!arr.includes(cs)) arr.push(cs); };
    list.forEach((cs, i) => {
        const l = findLeg({ origin: origins[i], depMs: Date.parse(deps[i] || '') || null, arrMs: Date.parse(arrivals[i] || '') || null }, now);
        if (!l) return;
        const st = legState(l, now);
        out.times[cs] = { etd: new Date(l.depMs).toISOString(), eta: new Date(l.arrMs).toISOString(), airlineOnTime: null, airlineInTime: null };
        if (st === 'parked') { add(out.parked, cs); add(out.airborne, cs); }
        if (st === 'airborne') { add(out.live, cs); add(out.airborne, cs); }
        if (st === 'taxi-out' || st === 'taxi-in') { add(out.live, cs); out.onGround[cs] = true; if (st === 'taxi-in') add(out.airborne, cs); }
    });
    for (const spec of String(q.njlegs || '').split(',').filter(Boolean).slice(0, 60)) {
        const [csRaw, origin, arrIso] = spec.split('~');
        const l = findLeg({ origin, arrMs: Date.parse(arrIso || '') || null }, now);
        if (!l) continue;
        const st = legState(l, now);
        out.perLeg[`${csRaw}~${origin}`] = {
            live: st === 'airborne' || st === 'taxi-out' || st === 'taxi-in',
            airborne: st === 'airborne' || st === 'taxi-in' || st === 'parked',
            parked: st === 'parked',
            onGround: st === 'taxi-out' || st === 'taxi-in',
            times: { etd: new Date(l.depMs).toISOString(), eta: new Date(l.arrMs).toISOString(), airlineOnTime: null, airlineInTime: null },
        };
    }
    return out;
}

function livePosition(q, now = clock()) {
    const callsign = String(q.callsign || '').toUpperCase().replace(/\s/g, '');
    const depMs = q.depTime ? parseInt(q.depTime, 10) * 1000 : null;
    const arrMs = parseInt(q.arrMs, 10) || null;
    const l = findLeg({ origin: q.origin, depMs, arrMs: depMs ? null : arrMs }, now);
    if (!l) return { found: false };
    const st = legState(l, now);
    if (st === 'parked') return { found: false, parked: true, hasBeenAirborne: true };
    if (st === 'scheduled') return { found: false, hadTrail: false, hasBeenAirborne: false };
    return positionAt(l, now, callsign) || { found: false };
}

module.exports = { flightStatus, livePosition, demoLegs, legState, positionAt, findLeg };
