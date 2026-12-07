// swim.js — FAA SWIM (SFDPS) live position feed.
//
// Replaces ADS-B as the primary source for live position lookups on domestic flights;
// server.js falls back to the existing ADS-B sources whenever this has no fresh data for
// a callsign (SWIM connection down, international leg SFDPS doesn't cover, or a flight
// SFDPS simply hasn't published a position for recently).
//
// SFDPS delivers en-route position reports as FIXM XML over a Solace-brokered queue — a
// message stream, not a request/response API, so this module stays connected and maintains
// state itself rather than being polled per lookup.
//
// FIXM field extraction below is a first pass, written without the ability to test against
// a live feed. It WILL need correction once connected to the real stream — every ICS/CSV
// parser already in this codebase was built the same way: assume a shape, then diff against
// real messages and fix what's wrong. Treat this the same way.

const solace = require('solclientjs');
const { createFeedQueue } = require('./feed-queue');
const { XMLParser } = require('fast-xml-parser');
const fs = require('fs');
const path = require('path');

const SFDPS_HOST  = process.env.SFDPS_HOST;
const SFDPS_VPN   = process.env.SFDPS_VPN;
const SFDPS_USER  = process.env.SFDPS_USER;
const SFDPS_PASS  = process.env.SFDPS_PASS;
const SFDPS_QUEUE = process.env.SFDPS_QUEUE;

const SWIM_ENABLED = !!(SFDPS_HOST && SFDPS_VPN && SFDPS_USER && SFDPS_PASS && SFDPS_QUEUE);

// Confirmed against real captured messages (2026-10-02): SFDPS has no literal radio frequency
// anywhere, but it does carry real ATC sector handoff events -- <enRoute><boundaryCrossings>
// <handoff><receivingUnit unitIdentifier="SDA" sectorIdentifier="1D"/>
// <transferringUnit unitIdentifier="ZID" sectorIdentifier="21"/></handoff> -- fired each time the
// aircraft crosses a sector boundary. This module only exposes that raw unit+sector identifier
// (entry.sector = { unit, sectorId }); resolving it to a real tunable frequency is vnas.js's job,
// wired together in server.js's fetchLivePosition() -- see vnas.js's own header for how and why.

const STALE_MS  = 10 * 60 * 1000; // a position older than this isn't offered as a fresh hit
const PURGE_MS  = 60 * 60 * 1000; // drop a watched flight's trail after this long with no update
const LATEST_PURGE_MS = 2 * 60 * 60 * 1000; // cheap latest-position-only entries live longer

// Two tiers, since SFDPS covers the whole country's en-route traffic and CrewSync only
// cares about a handful of callsigns at any given time:
//   _latest  — lat/lon/altitude only, kept for every callsign the feed mentions (cheap)
//   _watched — full trail history, built for every scheduled-relevant callsign automatically
//              (see setRelevantCallsigns() below) from ~30min before departure, not just
//              whichever ones a client happens to have looked at. Confirmed live this
//              distinction mattered: a flight (SWA133) added to CrewSync mid-flight had a real
//              gap back to departure in its SWIM trail, because the only thing that used to set
//              _watched was a client actually hitting /api/live-position for that callsign --
//              being in _relevantCallsigns (i.e. "CrewSync knows about this flight and SWIM is
//              already receiving its position") did NOT by itself mean its trail was being kept.
const _latest  = {};  // callsign -> { lat, lon, altFt, heading, onGround, lastMsg, gufi, origin, dest }
const _watched = new Set();

// NetJets files multiple legs concurrently under one callsign (confirmed extensively in
// tfdm.js/tfms.js's own per-leg stores) -- but _latest[cs]'s route/origin/dest fields are a flat,
// single-slot-per-callsign cache with no leg awareness at all, unconditionally overwritten by
// whichever message arrives last. Confirmed live on EJA492: a later-received 27K->LBE route
// amendment clobbered _latest['EJA492'].route/.routeParsed while the aircraft was still actually
// flying RDU->27K -- origin/dest self-correct on every subsequent position-only message (which
// carries its own departurePoint/arrivalPoint), but route/routeParsed only change when another
// route-bearing message happens to arrive, so a wrong leg's route can sit there clobbered for the
// rest of that flight. This additive per-leg store (never replaces the flat one above, so every
// other pilot's tracking is unaffected) lets server.js's fetchLivePosition() pick the right leg's
// route for a leg already on the schedule. Keyed origin>dest: keyed by origin alone, a later filing
// from that airport replaced the one before it, so SAT->PEQ could be drawn on the SAT->E38 leg.
const NETJETS_RESEARCH_MODE = true;
// See tfdm.js's identical change for the full reasoning -- outside the lower 48 + Canada,
// NetJets flies/files under the bare tail number (always ending "QS") instead of EJA####.
function _isResearchRelevant(cs) { return NETJETS_RESEARCH_MODE && (/^EJA\d+$/.test(cs) || /^N\d+QS$/.test(cs)); }
const _legRoutes = {}; // callsign -> Map("ORIGIN>DEST" -> {origin, dest, route, routeParsed, sid, star, gufi, lastMsg})
let _acTypeLogged = 0;
function _normApt(a) { return a ? String(a).toUpperCase().replace(/^K/, '') : null; }
function _legRouteKey(origin, dest) { return `${_normApt(origin)}>${_normApt(dest)}`; }
// A filed route is matched to a scheduled leg, never the other way round: same origin, same
// destination, and sent around that flight's time, since the same city pair recurs on other days.
// No match means no route for this leg yet.
function getRouteForLeg(callsign, origin, dest, arrMs) {
    const cs = String(callsign || '').trim().toUpperCase();
    if (!origin || !dest) return null;
    const r = _legRoutes[cs]?.get(_legRouteKey(origin, dest));
    if (!r) return null;
    if (arrMs && r.lastMsg && (r.lastMsg > arrMs + 6 * 3600000 || r.lastMsg < arrMs - 48 * 3600000)) return null;
    return r;
}

// SFDPS can't be filtered server-side — the queue delivers every en-route flight in the
// country regardless of what CrewSync actually wants. This is the client-side equivalent:
// server.js refreshes this with the set of callsigns actually scheduled on CrewSync (same
// derivation as the existing ADS-B background poller), and anything not in it is dropped
// before any state is stored or any field is parsed — no reason to retain or process data
// for flights no CrewSync pilot is on. null (the startup default, before the first refresh)
// means "no filter yet" — fail open to tracking everything rather than silently tracking
// nothing if this is ever misconfigured.
let _relevantCallsigns = new Set(); // never null: no filter means parsing all nationwide traffic
function setRelevantCallsigns(set) {
    _relevantCallsigns = set instanceof Set ? set : new Set(set || []);
    // Actively prune, don't just gate future entries. Messages can (and do, in a brief window
    // right after connecting, before this has been called even once) arrive before a filter is
    // set — those create real _latest entries that a gate-only filter would never retroactively
    // clean up, since it only blocks *new* writes. Confirmed live: without this, callsigns seen
    // in the first second or two after connecting kept answering queries indefinitely.
    for (const cs of Object.keys(_latest)) {
        if (!_relevantCallsigns.has(cs)) { delete _latest[cs]; _watched.delete(cs); }
    }
    // Start trail recording the moment a flight becomes relevant (runActiveFlightPoller refreshes
    // this every 15s off the real -8h/+30min schedule window), not only once a client happens to
    // open the live map for it — see _watched's declaration comment above for the real SWA133 gap
    // this closes. getSwimPosition() below still does its own _watched.add() too, as a harmless
    // fallback for any callsign asked about that isn't (yet, or for some edge case) relevant.
    for (const cs of _relevantCallsigns) _watched.add(cs);
}

// Persists across a server restart: the trail (original purpose) AND the last-parsed route/
// sector too -- requested directly, confirmed live that a restart wiped a route that had already
// been resolved and was actively being displayed on the map (SWA3492), forcing a wait for SFDPS
// to happen to re-send a route-bearing message, which (per the file-level gotcha above) can take
// a while for a field that doesn't change every message. Covers every relevant callsign currently
// in _latest with something worth saving, not just _watched ones -- route data is useful even for
// a flight nobody's live-tracking the trail of yet (e.g. the preflight route display, which can
// run up to 4h before departure, well before any trail exists to watch).
const STATE_CACHE_FILE = require('./paths').cachePath('swim-state.json', '.swim_state_cache.json');
let _saveTimer = null;
function scheduleSave() {
    if (_saveTimer) return;
    _saveTimer = setTimeout(() => {
        _saveTimer = null;
        const data = {};
        for (const cs of Object.keys(_latest)) {
            const f = _latest[cs];
            const hasTrail = _watched.has(cs) && f.trail?.length;
            const hasRoute = !!f.route;
            const hasTypes = !!(f.acTypes && Object.keys(f.acTypes).length);
            if (!hasTrail && !hasRoute && !hasTypes) continue;
            data[cs] = {
                ts: Date.now(),
                ...(hasTypes ? { acTypes: f.acTypes } : {}),
                ...(hasTrail ? { trail: f.trail, trailGufi: f.trailGufi } : {}),
                // routeParsed may already carry a resolved resolvedPath (server.js's
                // resolveRouteWaypoints mutates the same object in place) -- saving it as-is means
                // a restart doesn't even need to wait for a fresh resolve, not just a fresh route.
                ...(hasRoute ? {
                    route: f.route, originalRoute: f.originalRoute, routeParsed: f.routeParsed,
                    sid: f.sid, star: f.star, origin: f.origin, dest: f.dest,
                } : {}),
            };
        }
        // Additive per-leg overlay, same TTL/shape reasoning as the flat cache above --
        // see _legRoutes's header comment.
        const legRoutesOut = {};
        for (const cs of Object.keys(_legRoutes)) legRoutesOut[cs] = [..._legRoutes[cs].entries()];
        if (Object.keys(legRoutesOut).length) data.__legRoutes = { ts: Date.now(), legRoutesOut };
        try { fs.writeFileSync(STATE_CACHE_FILE, JSON.stringify(data)); } catch (_) {}
    }, 5000); // batch writes, same pattern as the ADS-B trail cache
}
function loadStateCache() {
    try {
        const data = JSON.parse(fs.readFileSync(STATE_CACHE_FILE, 'utf8'));
        if (data.__legRoutes && Date.now() - data.__legRoutes.ts <= 24 * 60 * 60 * 1000) {
            for (const [cs, entries] of Object.entries(data.__legRoutes.legRoutesOut || {})) {
                _legRoutes[cs] = new Map(entries.map(([, r]) => [_legRouteKey(r.origin, r.dest), r])); // re-keys older saves
            }
        }
        const cutoff = Date.now() - 24 * 60 * 60 * 1000; // same reuse-the-next-day concern trail already had
        for (const [cs, entry] of Object.entries(data)) {
            if (cs === '__legRoutes') continue;
            if (entry.ts <= cutoff) continue;
            _latest[cs] = _latest[cs] || {};
            if (Array.isArray(entry.trail) && entry.trail.length) {
                // Saved before trails were kept per leg (no trailGufi): keep the part after the last gap of 45+ min.
                if (!entry.trailGufi) { let i = entry.trail.length - 1; while (i > 0 && entry.trail[i][2] - entry.trail[i - 1][2] < 45 * 60 * 1000) i--; entry.trail = entry.trail.slice(i); }
                _latest[cs].trail = entry.trail;
                if (entry.trailGufi) _latest[cs].trailGufi = entry.trailGufi;
                _watched.add(cs);
            }
            if (entry.acTypes && typeof entry.acTypes === 'object') _latest[cs].acTypes = entry.acTypes;
            if (entry.route) {
                _latest[cs].route = entry.route;
                _latest[cs].originalRoute = entry.originalRoute;
                _latest[cs].routeParsed = entry.routeParsed;
                _latest[cs].sid = entry.sid;
                _latest[cs].star = entry.star;
                _latest[cs].origin = entry.origin;
                _latest[cs].dest = entry.dest;
            }
        }
    } catch (_) {}
}

const xmlParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', removeNSPrefix: true });

// Depth-first search for the first value under a given (namespace-stripped) tag name.
// FIXM messages nest deeply and inconsistently across message types; searching by bare tag
// name rather than hardcoding an exact path is more resilient to that than it is a hack —
// same reasoning the project's other parsers use a loose match before tightening later.
// Confirmed against a real message: the first <position> hit this way is the aircraft's
// actual reported position (nested enRoute > position > position > location > pos), ahead
// of the predicted <targetPosition> that carries the same <pos> shape later in the same
// message — so searching for the leaf tag 'pos' directly (rather than walking the position/
// position/location chain) naturally prefers actual over predicted, matching document order.
function findDeep(obj, tagName) {
    if (obj == null || typeof obj !== 'object') return undefined;
    if (tagName in obj) return obj[tagName];
    for (const key of Object.keys(obj)) {
        const v = obj[key];
        if (v && typeof v === 'object') {
            const found = findDeep(Array.isArray(v) ? v[0] : v, tagName);
            if (found !== undefined) return found;
        }
    }
    return undefined;
}

// Same deep search, but for an XML attribute (fast-xml-parser prefixes attribute keys with
// "@_"). Confirmed against a real message: callsign (aircraftIdentification) and the
// departure/arrival airports (departurePoint/arrivalPoint) are all attributes, not elements.
function findAttr(obj, attrName) {
    return findDeep(obj, '@_' + attrName);
}

// fast-xml-parser gives a leaf element with both text and attributes as {"#text": "...", ...}
// but a plain leaf with no attributes comes through as a bare string — normalize both.
function textOf(val) {
    if (val == null) return undefined;
    if (typeof val === 'object') return val['#text'];
    return val;
}

// Breaks a raw NAS route string into an ordered list of waypoints. Standard US domestic route
// notation. Verified against a 300-route survey of real nationwide traffic, not just 2-3
// examples — the survey changed a couple of conclusions drawn from the smaller sample:
//
// Single "." separates a structured/published continuation (airport→SID, SID→its transition
// fix, STAR→destination); ".." means "direct" between two otherwise-unconnected points.
// "./." means "direct from present position." Initially read as "this route was just amended by
// ATC" (true of one early example) — the 300-route survey showed it on 70% of all routes, so
// it's really just the normal way an active flight's *current* clearance is expressed, not a
// reroute signal. Treat it as "starting point," not "something changed."
//
// Two real patterns the small sample completely missed:
// - Airways (J217, Q82, V39, M580...) appeared on 25% of surveyed routes — common, not an edge
//   case. Flagged as their own type since resolving one means looking up a published sequence
//   of intermediate fixes along it, not just the two named points around it.
// - International routes (Mexico, Canada, and even one transatlantic business-jet filing to
//   Spain) were 14% of the survey. The airport check below deliberately does NOT use a country
//   regex (e.g. "starts with K") — it checks each token against the message's own known
//   origin/dest instead, which works regardless of country.
// - Raw lat/lon tokens (e.g. "4052N/09119W", degrees+minutes) show up on long-haul/oceanic
//   routes where there's no named fix at a boundary-crossing point. These need zero database
//   lookup — they're already coordinates, just in a different notation — so they're resolved
//   directly here rather than deferred to the NASR-lookup phase everything else needs.
//
// This still does NOT resolve named fixes/navaids/airways/procedures to real coordinates —
// that needs FAA's NASR data (public domain — same category as the OurAirports data already
// used elsewhere in this app, not a licensed product like Navigraph) and, for SID/STAR/airway
// sequences specifically, the published procedure/airway definition (FAA CIFP data). Neither is
// wired up yet. Treat this as "the filed route as a readable, ordered, typed list," not yet "a
// plottable line on the map" — except for the lat/lon tokens, which already are plottable.
const RADIAL_FIX_RE = /^([A-Z]{2,4})(\d{3})(\d{3})$/; // e.g. CKW117042 = radial 117, 42nm from CKW
const AIRWAY_RE = /^[A-Z]{1,2}\d{1,4}$/; // e.g. J217, Q82, V39, M580 — short letter prefix + number, distinct from 5-6 char procedure names
const LATLON_RE = /^(\d{2})(\d{2})([NS])\/(\d{3})(\d{2})([EW])$/; // e.g. 4052N/09119W = 40°52'N 091°19'W
function latLonTokenToDecimal(name) {
    const m = name.match(LATLON_RE);
    if (!m) return null;
    const lat = (parseInt(m[1], 10) + parseInt(m[2], 10) / 60) * (m[3] === 'S' ? -1 : 1);
    const lon = (parseInt(m[4], 10) + parseInt(m[5], 10) / 60) * (m[6] === 'W' ? -1 : 1);
    return [lat, lon];
}
function parseRouteString(routeText, origin, dest) {
    if (!routeText) return null;
    let text = routeText;
    let elapsedTime = null;
    const timeMatch = text.match(/\/(\d{4})$/);
    if (timeMatch) { elapsedTime = timeMatch[1]; text = text.slice(0, timeMatch.index); }
    text = text.replace(/\*$/, ''); // trailing "*" seen on one real example (CYYZ*) — meaning unconfirmed, stripped rather than guessed at

    const directFromPresent = /^[^.]*\.\/\./.test(text) || text.startsWith('./.');
    text = text.replace(/\.\/\./g, '..'); // normalize "direct from present position" to a plain direct separator

    const parts = text.split(/\.+/).filter(Boolean);
    const directFlags = []; // whether each token (after the first) was reached via ".." (direct) vs "." (published)
    for (const m of text.matchAll(/\.+/g)) directFlags.push(m[0].length >= 2);

    const originU = (origin || '').toUpperCase();
    const destU = (dest || '').toUpperCase();

    const waypoints = parts.map((name, i) => {
        const direct = i === 0 ? directFromPresent : directFlags[i - 1];
        const latlon = latLonTokenToDecimal(name);
        if (latlon) return { name, type: 'latlon', lat: latlon[0], lon: latlon[1], direct };

        const radialMatch = name.match(RADIAL_FIX_RE);
        if (radialMatch) {
            return { name, type: 'radial_fix', navaid: radialMatch[1], radial: parseInt(radialMatch[2], 10), distanceNm: parseInt(radialMatch[3], 10), direct };
        }
        // Checked against the message's own known origin/dest rather than a country-prefix
        // regex (e.g. "starts with K") — real routes include Mexico, Canada, and beyond, so a
        // US-only check misclassifies 14% of real traffic (see survey notes above).
        if (name === originU || name === destU) return { name, type: 'airport', direct };
        if (AIRWAY_RE.test(name)) return { name, type: 'airway', direct };
        if (/^[A-Z]+\d$/.test(name) && name.length >= 4 && name.length <= 7) return { name, type: 'procedure', direct }; // heuristic: SID/STAR names end in a single digit
        return { name, type: 'fix', direct };
    });

    return { waypoints, elapsedTime, directFromPresent };
}

let _unmappedWarnings = 0;
let _trailFieldsLogged = 0;
const { addTrailPoint } = require('./trail');
const WARN_CAP = 20; // don't flood the log once we're clearly missing a field mapping

// One Solace message batches many FIXM <message> entries under <MessageCollection> — a
// real sample came through with 74 — so this updates one single flight's state from one
// already-isolated <message> object, and handleMessage() below calls it once per entry.
function processOneMessage(msgObj) {
    // aircraftIdentification lives on <flightIdentification> as an attribute, e.g.
    // <flightIdentification ... aircraftIdentification="SWA2977"/> — confirmed live.
    const rawCallsign = findAttr(msgObj, 'aircraftIdentification');
    if (!rawCallsign) {
        if (_unmappedWarnings++ < WARN_CAP) {
            console.warn('[SWIM] message had no recognizable callsign field (tried aircraftIdentification attribute) — field mapping needs adjustment for this message type');
        }
        return;
    }
    const cs = String(rawCallsign).trim().toUpperCase();
    if (_relevantCallsigns && !_relevantCallsigns.has(cs)) return; // not a CrewSync-scheduled flight — drop before any further parsing

    // Position is <enRoute><position>...<position xsi:type="...LocationPointType"><location>
    // <pos>LAT LON</pos> — a single space-separated pair, not separate lat/lon tags.
    const posText = textOf(findDeep(msgObj, 'pos'));
    let lat = NaN, lon = NaN;
    if (posText) {
        const parts = String(posText).trim().split(/\s+/).map(Number);
        if (parts.length === 2 && parts.every(n => !isNaN(n))) [lat, lon] = parts;
    }

    const altFt = parseFloat(textOf(findDeep(msgObj, 'altitude')));
    const speedKts = parseFloat(textOf(findDeep(msgObj, 'surveillance'))); // under actualSpeed — first source seen, may need a fallback to other speed-source tags once more message shapes are seen

    // Heading isn't given directly — derived from <trackVelocity><x>/<y> (KNOTS components),
    // seen on a real message. ASSUMED convention (not yet confirmed against the actual map):
    // y = north component, x = east component, giving a standard compass bearing via atan2(x,y).
    // If the plane icon rotates backward/sideways once this is actually on the map, this axis
    // assumption is the first thing to flip.
    let heading = null;
    const trackVel = findDeep(msgObj, 'trackVelocity');
    if (trackVel) {
        const vx = parseFloat(textOf(trackVel.x));
        const vy = parseFloat(textOf(trackVel.y));
        if (!isNaN(vx) && !isNaN(vy) && (vx !== 0 || vy !== 0)) {
            heading = (Math.atan2(vx, vy) * 180 / Math.PI + 360) % 360;
        }
    }

    const gufi = textOf(findDeep(msgObj, 'gufi'));
    const origin = findAttr(msgObj, 'departurePoint');
    const dest   = findAttr(msgObj, 'arrivalPoint');
    const flightStatus = findAttr(msgObj, 'fdpsFlightStatus'); // e.g. ACTIVE, DROPPED — not yet used for onGround, see file header

    // Filed/current route string — confirmed live on FH-type messages, e.g.
    // "KSLC.DEZRT2.BAM..FMG..LEGGS.BDEGA4.KSFO/0142" (SID, fixes, STAR, destination, elapsed
    // time). Lives at <agreed><route nasRouteText="..."> — only present on some message types
    // (flight-plan updates), so most messages simply won't have it; that's expected, not a bug.
    // A later FH message with a changed nasRouteText represents a real reroute/amendment —
    // not yet specifically tested against a real amendment, but this is the same field that
    // would carry one, so overwriting entry.route below should pick it up automatically.
    const route = findAttr(msgObj, 'nasRouteText');
    const sidEl = findDeep(msgObj, 'adaptedDepartureRoute');
    const starEl = findDeep(msgObj, 'nasadaptedArrivalRoute');
    const sid = sidEl ? findAttr(sidEl, 'nasRouteIdentifier') : null;
    const star = starEl ? findAttr(starEl, 'nasRouteIdentifier') : null;

    // ATC sector handoff — <enRoute><boundaryCrossings><handoff><receivingUnit
    // unitIdentifier="SDA" sectorIdentifier="1D"/><transferringUnit unitIdentifier="ZID"
    // sectorIdentifier="21"/></handoff> — fires each time the aircraft crosses a sector
    // boundary. `receivingUnit` is the unit/sector it's being handed INTO (i.e. who's
    // controlling it now), not `transferringUnit` (who just released it) — read directly off
    // the child object rather than a generic findAttr search, since both units carry the same
    // attribute names and a generic deep search would just return whichever happens to come
    // first in parse order. SFDPS itself has no frequency field anywhere (confirmed against real
    // captured messages) -- just this raw unit+sector identifier. Resolving it to a real
    // frequency is vnas.js's job (server.js's fetchLivePosition wires the two together), not
    // this module's -- kept separate since vnas.js's data source (VATSIM's own public API) is
    // completely unrelated to the SFDPS feed itself.
    // Aircraft type (map plane icon): FIXM <aircraftDescription><aircraftType><icaoModelIdentifier>,
    // on flight-plan/amendment messages, not on every track message. Kept per departure airport
    // (like tfms.getAircraftModel), never per callsign alone: a reused callsign's next leg can be
    // another aircraft.
    let acType = textOf(findDeep(msgObj, 'icaoModelIdentifier'));
    acType = acType ? String(acType).trim().toUpperCase() : null;
    if (acType && !/^[A-Z][A-Z0-9]{1,3}$/.test(acType)) acType = null;

    const handoff = findDeep(msgObj, 'handoff');
    const recvUnit = handoff?.receivingUnit;
    const sectorUnit = recvUnit ? (recvUnit['@_unitIdentifier'] ?? null) : null;
    const sectorId = recvUnit ? (recvUnit['@_sectorIdentifier'] ?? null) : null;

    const entry = _latest[cs] || (_latest[cs] = {});
    entry.lastMsg = Date.now();
    if (gufi) entry.gufi = gufi;
    if (origin) entry.origin = origin;
    if (dest) entry.dest = dest;
    if (!isNaN(altFt)) entry.altFt = altFt;
    if (!isNaN(speedKts)) entry.speedKts = speedKts;
    if (heading != null) entry.heading = heading;
    if (flightStatus) entry.flightStatus = flightStatus;
    if (route) {
        // The first nasRouteText ever seen for this flight is the originally filed route;
        // anything after that is the current/amended one. Confirmed this is the right model
        // against a real flight (VXP331): the first message's route was the long SID/airway-heavy
        // path, a later message's was a radial-fix shortcut — exactly what "first seen vs. most
        // recent" should produce. No separate FIXM field exists for this distinction, so deriving
        // it from message order is the only option.
        if (!entry.originalRoute) entry.originalRoute = route;
        entry.route = route;
        entry.routeParsed = parseRouteString(route, origin || entry.origin, dest || entry.dest);
        scheduleSave(); // a route-only message (no position yet) must still persist -- see below

        // Additive per-leg overlay -- see _legRoutes's header comment. Never replaces the flat
        // entry above (every other pilot's tracking stays exactly as it was).
        const legOrigin = _normApt(origin || entry.origin);
        const legDest = _normApt(dest || entry.dest);
        if (_isResearchRelevant(cs) && legOrigin && legDest) {
            const legMap = _legRoutes[cs] || (_legRoutes[cs] = new Map());
            legMap.set(_legRouteKey(legOrigin, legDest), {
                origin: origin || entry.origin, dest: dest || entry.dest, route,
                routeParsed: parseRouteString(route, origin || entry.origin, dest || entry.dest),
                sid, star, gufi: gufi || null, lastMsg: Date.now(),
            });
        }
    }
    if (sid) entry.sid = sid;
    if (star) entry.star = star;
    const typeOrigin = _normApt(origin || entry.origin);
    if (acType && typeOrigin) {
        entry.acTypes = entry.acTypes || {};
        if (entry.acTypes[typeOrigin] !== acType) {
            if (!_acTypeLogged++) console.log(`[SWIM] first aircraft type from SFDPS: ${cs} ${typeOrigin} ${acType}`);
            entry.acTypes[typeOrigin] = acType;
            const keys = Object.keys(entry.acTypes);
            if (keys.length > 6) delete entry.acTypes[keys[0]];
            scheduleSave();
        }
    }
    if (sectorUnit && sectorId) entry.sector = { unit: sectorUnit, sectorId: String(sectorId) };

    if (!isNaN(lat) && !isNaN(lon)) {
        entry.lat = lat;
        entry.lon = lon;

        if (_watched.has(cs)) {
            // One trail per leg: each flight plan has its own GUFI, so a position under a new one is the next
            // leg and its trail starts fresh (EJA22's ran on from the leg before, BOS, 12/6).
            if (gufi && entry.trailGufi && gufi !== entry.trailGufi) { entry.trail = []; entry.trailSrc = null; }
            if (gufi) entry.trailGufi = gufi;
            // The radar's own time when the message has it (a late batch keeps its order), and one ERAM
            // center at a time across a boundary (lib/trail.js).
            const posMs = Date.parse(findAttr(msgObj, 'positionTime') || '');
            const ts = Number.isFinite(posMs) && Math.abs(Date.now() - posMs) < 10 * 60 * 1000 ? posMs : Date.now();
            const centre = findAttr(msgObj, 'centre');
            if (!_trailFieldsLogged++) console.log(`[SWIM] trail fields: positionTime=${Number.isFinite(posMs) ? 'yes' : 'no'} centre=${centre || 'none'} gufi=${gufi ? 'yes' : 'no'}`);
            if (addTrailPoint(entry, lat, lon, centre ? `eram:${centre}` : (entry.trailSrc || 'eram:'), ts)) scheduleSave();
        }
    }
}

// For the admin dashboard's system health: is the session up, and when did it last hear anything.
const _feedStat = { up: false, upAt: null, downAt: null, lastMsgAt: null, count: 0, lastError: null };

function handleMessage(xmlText) {
    _feedStat.lastMsgAt = Date.now(); _feedStat.count++;
    // SFDPS is NATIONWIDE en-route traffic -- every IFR flight over the US, not just the handful
    // CrewSync actually cares about. The real per-flight filter below (_relevantCallsigns) only
    // runs AFTER a message is already fully parsed into a JS object tree, so every single batch
    // paid the full xmlParser.parse() cost regardless of whether it contained anything relevant.
    // Confirmed live: this pegged the production droplet's CPU at 100% and made the server unable
    // to service HTTP requests at all (Node has one event loop; a saturated CPU blocks everything,
    // not just this module). A cheap substring scan of the raw text for any watched callsign,
    // before the real parse, skips the expensive path entirely for the overwhelming majority of
    // batches -- only a tiny fraction of nationwide traffic is ever one of our ~10-15 active
    // flights. Only skips once _relevantCallsigns is actually set; null means the startup grace
    // window before the first poller tick, same fail-open posture as the per-flight filter below.
    if (_relevantCallsigns) {
        let hasRelevant = false;
        for (const cs of _relevantCallsigns) {
            if (xmlText.includes(cs)) { hasRelevant = true; break; }
        }
        if (!hasRelevant) return;
    }

    let parsed;
    try {
        parsed = xmlParser.parse(xmlText);
    } catch (e) {
        if (_unmappedWarnings++ < WARN_CAP) console.warn('[SWIM] XML parse failed:', e.message);
        return;
    }

    // SFDPS carries more than one message family on the same queue — confirmed live, besides
    // FIXM flight messages (<MessageCollection>) it also publishes AIXM airspace/sector
    // reference data (<AIXMBasicMessage>), which has no flight/position content at all. That's
    // expected and silently skipped here, not a parsing failure worth warning about — only an
    // actual <MessageCollection> with an unrecognized shape inside it is.
    const rootKey = Object.keys(parsed).find(k => k !== '?xml');
    if (rootKey !== 'MessageCollection') return;

    const rawMessages = parsed.MessageCollection.message;
    if (rawMessages === undefined) {
        if (_unmappedWarnings++ < WARN_CAP) console.warn('[SWIM] MessageCollection had no <message> entries — shape needs adjustment');
        return;
    }
    const messages = Array.isArray(rawMessages) ? rawMessages : [rawMessages];
    for (const msgObj of messages) processOneMessage(msgObj);
}

function purgeStale() {
    const now = Date.now();
    for (const cs of Object.keys(_latest)) {
        const age = now - (_latest[cs].lastMsg || 0);
        if (_watched.has(cs) && age > PURGE_MS) _watched.delete(cs);
        if (age > LATEST_PURGE_MS) delete _latest[cs];
    }
}
setInterval(purgeStale, 5 * 60 * 1000);

let session = null;
let messageConsumer = null;

// Tracks real connection health, independent of per-callsign staleness. Without this, a
// dropped connection would only be noticed once each cached callsign individually aged past
// STALE_MS (up to 10 minutes) — far too slow for something meant to be live. The moment the
// consumer reports DOWN, every lookup should defer to ADS-B immediately, not wait that out.
let _connected = false;

function connect() {
    if (!SWIM_ENABLED) {
        console.log('[SWIM] SFDPS_* env vars not set — SWIM position feed disabled, ADS-B remains the only live position source');
        return;
    }

    try {
        const factoryProps = new solace.SolclientFactoryProperties();
        factoryProps.profile = solace.SolclientFactoryProfiles.version10;
        solace.SolclientFactory.init(factoryProps);
        solace.SolclientFactory.setLogLevel(solace.LogLevel.WARN);
    } catch (e) {
        console.error('[SWIM] Solace factory init failed — ADS-B remains the live position source:', e.message);
        return;
    }

    try {
        session = solace.SolclientFactory.createSession({
            url: SFDPS_HOST,
            vpnName: SFDPS_VPN,
            userName: SFDPS_USER,
            password: SFDPS_PASS,
            connectRetries: 5,
            reconnectRetries: -1, // keep retrying indefinitely — a dropped session shouldn't need a server restart
        });
    } catch (e) {
        console.error('[SWIM] session creation failed — ADS-B remains the live position source:', e.message);
        return;
    }

    session.on(solace.SessionEventCode.UP_NOTICE, () => { _feedStat.up = true; _feedStat.upAt = Date.now();
        console.log('[SWIM] SFDPS session up, binding to queue', SFDPS_QUEUE);
        startConsumer();
    });
    session.on(solace.SessionEventCode.CONNECT_FAILED_ERROR, (e) => { _feedStat.up = false; _feedStat.downAt = Date.now(); _feedStat.lastError = String(e?.message || e || 'connect failed').slice(0, 200);
        console.error('[SWIM] SFDPS connect failed — ADS-B remains the live position source:', e?.message || e);
    });
    session.on(solace.SessionEventCode.DISCONNECTED, () => { _feedStat.up = false; _feedStat.downAt = Date.now();
        console.warn('[SWIM] SFDPS session disconnected — ADS-B is now the live position source until it recovers');
        _connected = false;
    });

    try {
        session.connect();
    } catch (e) {
        console.error('[SWIM] session.connect() threw — ADS-B remains the live position source:', e.message);
    }
}

function startConsumer() {
    try {
        messageConsumer = session.createMessageConsumer({
            queueDescriptor: { name: SFDPS_QUEUE, type: solace.QueueType.QUEUE },
            acknowledgeMode: solace.MessageConsumerAcknowledgeMode.CLIENT,
        });
    } catch (e) {
        console.error('[SWIM] message consumer creation failed:', e.message);
        return;
    }

    messageConsumer.on(solace.MessageConsumerEventName.UP, () => {
        console.log('[SWIM] message consumer up — live SFDPS messages flowing');
        _connected = true;
    });
    messageConsumer.on(solace.MessageConsumerEventName.CONNECT_FAILED_ERROR, (e) => {
        console.error('[SWIM] consumer connect failed — ADS-B remains the live position source:', e?.message || e);
        _connected = false;
    });
    messageConsumer.on(solace.MessageConsumerEventName.DOWN, () => {
        console.warn('[SWIM] message consumer down — ADS-B is now the live position source until it recovers');
        _connected = false;
    });

    // Paced + ack-after-processing (feed-queue.js) so a reconnect backlog can't starve HTTP.
    const enqueue = createFeedQueue('SWIM', handleMessage, e => {
        if (_unmappedWarnings++ < WARN_CAP) console.warn('[SWIM] message handling error:', e.message);
    }, messageConsumer);
    messageConsumer.on(solace.MessageConsumerEventName.MESSAGE, enqueue);

    try {
        messageConsumer.connect();
    } catch (e) {
        console.error('[SWIM] messageConsumer.connect() threw:', e.message);
    }
}

// Same response shape fetchAdsbPosition()/parseAdsbAircraft() already produce in server.js,
// so the rest of the live-tracking pipeline doesn't need to know which source answered.
function getSwimPosition(callsign) {
    if (!_connected) return null; // connection down — defer to ADS-B immediately, don't wait for per-callsign staleness
    const cs = String(callsign || '').trim().toUpperCase();
    if (!cs) return null;
    // setRelevantCallsigns() is the real trigger now (trail starts ~30min before departure,
    // whether or not a client ever asks). This is just a fallback for a callsign asked about
    // outside that set for some reason — harmless, Set.add() is idempotent either way.
    _watched.add(cs);

    const f = _latest[cs];
    if (!f) return null;
    const hasPosition = f.lat != null && f.lon != null && (Date.now() - (f.lastMsg || 0) <= STALE_MS);
    if (!hasPosition) {
        // No live position yet -- normal preflight, before an aircraft is airborne/squawking.
        // Still surface a filed route if SFDPS has already sent one (flight-plan messages can
        // arrive well before a position report -- see setRelevantCallsigns()'s widened lookahead
        // window), so the frontend can draw the planned route ahead of departure. `found: false`
        // still correctly tells callers there's no live position to track.
        if (!f.route) return null;
        return {
            found: false,
            hasRoute: true,
            route: f.route ?? null,
            originalRoute: f.originalRoute ?? null,
            origin: f.origin ?? null,
            dest: f.dest ?? null,
            routeParsed: f.routeParsed ?? null,
            sid: f.sid ?? null,
            star: f.star ?? null,
            sector: f.sector ?? null,
            source: 'swim',
        };
    }

    return {
        found: true,
        lat: f.lat,
        lon: f.lon,
        altFt: f.altFt ?? null,
        speedKts: f.speedKts ?? null,
        onGround: false,  // not yet mapped from FIXM — see file header
        heading: f.heading ?? null, // derived from trackVelocity x/y — axis convention unverified, see processOneMessage
        trail: f.trail || [],
        hadTrail: !!(f.trail && f.trail.length),
        parked: false,
        route: f.route ?? null, // current route string (reflects amendments) — e.g. "KSLC.DEZRT2.BAM..FMG..LEGGS.BDEGA4.KSFO/0142"
        originalRoute: f.originalRoute ?? null, // first route string ever seen for this flight — the as-filed route before any amendments
        origin: f.origin ?? null,
        dest: f.dest ?? null,
        routeParsed: f.routeParsed ?? null, // ordered waypoint list with type tags — see parseRouteString(); names only, not yet resolved to coordinates
        sid: f.sid ?? null,
        star: f.star ?? null,
        sector: f.sector ?? null, // "ZID-21" style unit+sector identifier from the most recent handoff — see processOneMessage
        source: 'swim',
    };
}

loadStateCache();

// STDDS surface tracks (stdds.js) often carry a GUFI but no callsign — most ASDE-X surface
// contacts start anonymous until correlated to a flight plan. SFDPS already gives us GUFI per
// callsign, so this reverse lookup is how stdds.js attributes an anonymous surface track back
// to one of CrewSync's own pilots. _latest is already filtered to just relevant callsigns, so
// a linear scan here is cheap — no separate reverse index needed.
// SFDPS's filed aircraft type for this callsign's leg out of `origin` (null if none seen).
function getAircraftType(callsign, origin) {
    const f = _latest[String(callsign || '').trim().toUpperCase()];
    const o = _normApt(origin);
    return (f && f.acTypes && o && f.acTypes[o]) || null;
}

function callsignForGufi(gufi) {
    if (!gufi) return null;
    for (const [cs, f] of Object.entries(_latest)) {
        if (f.gufi === gufi) return cs;
    }
    return null;
}

module.exports = { feedStatus: () => ({ ..._feedStat }), connect, getSwimPosition, setRelevantCallsigns, callsignForGufi, getRouteForLeg, getAircraftType, isEnabled: () => SWIM_ENABLED };
