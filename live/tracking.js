// Live flight tracking: position cache, trails, parked/airborne state, positions, routes, callsigns, route durations, moved out of server.js unchanged (2026-12-06). server.js calls init() once,
// in the spot this code used to sit, and hands over what it uses. State objects are shared by reference.
const path = require('path');
const fs = require('fs');
const { cachePath } = require('../lib/paths');
const { mergeTrails } = require('../lib/trail');

module.exports.init = function init(deps) {
const {
    TEST, aptKey, getDB, pruneFlightLog, sameAirport, _aptCoords,
    norm3Airport, tfms, tfdm, navdata, vnas, swim,
    NJ_CALLSIGN_RE, _njLegGate, _njFlyingLeg, _njLegFor, _njRouteOnly, _tfmsLegFlown,
    stdds, sjjFlightNumber, ejaFlightNumber,
} = deps;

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
const TRAIL_CACHE_FILE = cachePath('trails.json', '.trail_cache.json');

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
const PARKED_CACHE_PATH = cachePath('parked.json', '.parked_cache.json');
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
// Same idea from the arrival end, when only arrMs is known: a sighting more than 22 h before it (the longest blocks)
// is an earlier day's flight on this number, e.g. one restored from disk after a restart.
function airborneBeforeArr(cs, arrMs) { return !arrMs || (_everAirborneAt[cs] || 0) >= arrMs - AIRBORNE_TTL_MS; }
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
const AIRBORNE_CACHE_PATH = cachePath('airborne.json', '.airborne_cache.json');
const AIRBORNE_TTL_MS = 22 * 60 * 60 * 1000; // past the longest flights (JFK-SIN ~19 h); was 12 h. airborneForLeg() keeps an older leg's sighting off a new one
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

// Per ADS-B host, for the Admin Panel's System Health: last answer, last failure, and failures / rate limits in
// the last hour. "No aircraft" is an answer (the host works, the flight isn't up); HTTP errors and timeouts fail.
const _adsbStat = {};
function _noteAdsb(host, err) {
    const s = _adsbStat[host] ||= { okAt: null, errAt: null, err: null, fails: [], limited: [] };
    const now = Date.now();
    if (!err) { s.okAt = now; return; }
    s.errAt = now; s.err = String(err).slice(0, 120); s.fails.push(now);
    if (/HTTP 429/.test(err)) s.limited.push(now);
    for (const k of ['fails', 'limited']) while (s[k].length && s[k][0] < now - 3600000) s[k].shift();
}
function adsbStatus() {
    const now = Date.now(), out = {};
    for (const [h, s] of Object.entries(_adsbStat)) out[h] = { okAt: s.okAt, errAt: s.errAt, err: s.err,
        fails1h: s.fails.filter(t => t > now - 3600000).length, limited1h: s.limited.filter(t => t > now - 3600000).length };
    return out;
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
        const host = new URL(url).hostname;
        let resp;
        try { resp = await fetch(url, { signal: AbortSignal.timeout(7000) }); }
        catch (e) { _noteAdsb(host, e?.name === 'TimeoutError' ? 'timeout' : String(e?.message || e)); throw e; }
        if (!resp.ok) { _noteAdsb(host, `HTTP ${resp.status}`); throw new Error(`HTTP ${resp.status} from ${host}`); }
        _noteAdsb(host, null);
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
        // Point by point: terminal/surface radar where it has a point, ERAM elsewhere (lib/trail.js).
        if (swimHit?.trail?.length) stddsHit.trail = mergeTrails(stddsHit.trail, swimHit.trail);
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
        // STDDS went stale (climbing out of the terminal area): keep its taxi and departure in the trail.
        if (stddsHit?.trail?.length) swimHit.trail = mergeTrails(stddsHit.trail, swimHit.trail);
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
        && (isNetjets || !(_everAirborneCallsigns.has(String(callsign).toUpperCase()) && airborneBeforeArr(String(callsign).toUpperCase(), arrMs)))) return swimHit;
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
const ROUTE_DURATIONS_PATH = cachePath('netjets-route-durations.json', '.netjets_route_durations_v2.json');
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

return {
    _liveCache, LIVE_TTL, ADSB_CACHE_TTL, _posTrail, _trailSeedPromise, _flightState,
    _callsignToHex, _parkedCallsigns, _parkedAt, _parkedOrigin, markParked, legOverFrom,
    unpark, unparkIfNewLeg, parkedForLeg, airborneForLeg, airborneBeforeArr, isParked, isParkedForOrigin,
    _swimTrailBackfilled, _earlyLandings, _everAirborneCallsigns, _everAirborneAt, markAirborne, _everAirborneOrigin,
    processPositionUpdate, fetchAdsbPosition, adsbStatus, resolveRouteWaypoints, matchesExpectedOrigin, fetchLivePosition, _stuckDueSnapshot,
    deriveServerCallsign, ADSB_LOOKAHEAD_MS, SWIM_LOOKAHEAD_MS, POLLER_LOOKBACK_MS, _routeDurations, _routeDurationRecorded,
    _recordRouteDuration, _crossOperatorRouteDurationMin,
};
};
