// stdds.js — FAA SWIM STDDS surface/ground-movement feed (ASDE-X and related).
//
// Separate feed from swim.js/SFDPS: different Solace VPN, different message family entirely
// (surface-movement tracks, not FIXM flight messages). Covers aircraft on the ground at
// airports that have ASDE-X (or similar surface surveillance) installed — nothing is
// hardcoded about which airports those are; coverage is just whatever the feed actually
// publishes, same as SFDPS naturally only covers domestic en-route airspace.
//
// Field mapping below is a first pass, unverified against a live feed — same situation swim.js
// started in. Expect this to need correction once connected to real messages.

const solace = require('solclientjs');
const { createFeedQueue } = require('./feed-queue');
const { XMLParser } = require('fast-xml-parser');

const STDDS_HOST  = process.env.SCDSCONNECTION__HOST;
const STDDS_VPN   = process.env.SCDSCONNECTION__MESSAGEVPN;
const STDDS_USER  = process.env.SCDSCONNECTION__USERNAME;
const STDDS_PASS  = process.env.SCDSCONNECTION__PASSWORD;
const STDDS_QUEUE = process.env.SCDSCONNECTION__QUEUENAME;

const STDDS_ENABLED = !!(STDDS_HOST && STDDS_VPN && STDDS_USER && STDDS_PASS && STDDS_QUEUE);

let _connected = false;
let _relevantCallsigns = new Set(); // same pattern as swim.js — set from CrewSync's own scheduled flights

const _latest = {}; // callsign -> { airport, lat, lon, altFt, speedKts, heading, lastMsg, trail }
const _watched = new Set(); // same lazy-trail-start pattern as swim.js

const xmlParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_', removeNSPrefix: true });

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
function findAttr(obj, attrName) { return findDeep(obj, '@_' + attrName); }
function textOf(val) {
    if (val == null) return undefined;
    if (typeof val === 'object') return val['#text'];
    return val;
}

function setRelevantCallsigns(set) {
    _relevantCallsigns = set instanceof Set ? set : new Set(set || []);
    // Start recording ground/taxi trail for relevant flights before anything asks for them, the same
    // way swim.js does -- otherwise a taxiing flight nobody has opened yet has no history at all.
    for (const cs of _relevantCallsigns) _watched.add(cs);
    for (const cs of Object.keys(_latest)) {
        if (!_relevantCallsigns.has(cs)) { delete _latest[cs]; _watched.delete(cs); }
    }
}

let _unmappedWarnings = 0;
const WARN_CAP = 20;

const swim = require('./swim');

// Confirmed against real messages (three message families share this one queue):
//   TATrackAndFlightPlan (TAIS)  — terminal-area radar tracks. Each <record> pairs a <track>
//     (position) with a <flightPlan> (acid = callsign) directly — no GUFI correlation needed.
//   asdexMsg (SMES)              — surface/near-surface contacts, batched many-per-message,
//     two sub-shapes: <adsbReport><report><basicReport> (lean, lat/lon only, no identity) and
//     <positionReport> (richer: speed/heading/status, occasionally <flightId>, often an
//     <enhancedData><eramGufi>). Most reports carry NO usable identity directly — GUFI
//     correlation against swim.js's SFDPS-derived GUFI map is how most of these get attributed
//     to a real CrewSync pilot; anything with neither a real aircraftId nor a resolvable GUFI
//     is simply not attributable and is skipped (not a loss — we only care about our own
//     pilots' flights anyway).
//   SurfaceMovementEventMessage  — rare, event-driven (runway entry/exit etc.), but carries a
//     direct <callsign> and runway/status/event fields. Good supplementary milestone data.
//   SafetyLogicHoldBar           — runway hold-bar light status, not aircraft data. Ignored.

function mergeEntry(cs, fields) {
    const entry = _latest[cs] || (_latest[cs] = {});
    entry.lastMsg = Date.now();
    for (const [k, v] of Object.entries(fields)) {
        if (v !== undefined && v !== null) entry[k] = v;
    }
    // Trail accumulation only for callsigns someone's actually asked about (getGroundPosition
    // starts watching lazily) — same reasoning as swim.js: don't build deep history for every
    // callsign STDDS happens to mention, only the ones CrewSync actually looks up.
    if (_watched.has(cs) && fields.lat != null && fields.lon != null) addTrailPoint(entry, fields, Date.now());
}

// Several radar sources report one aircraft near a big airport (terminal radar from more than one
// facility, surface radar), each a second or more behind the other. Appending them all as they arrived
// interleaved the tracks: the line jumped back and forth between them (Mack's EJA22 into MIA 12/6:
// 524 reversals in 1,680 points, 1-4 s apart). The trail follows one source and facility at a time,
// switches only after that one has been quiet TRAIL_SOURCE_QUIET_MS, and keeps points TRAIL_MIN_GAP_MS apart.
const TRAIL_SOURCE_QUIET_MS = 20000;
const TRAIL_MIN_GAP_MS = 4000;
const TRAIL_REVERSAL_MS = 15000;
// Change of direction at b, in degrees, going a -> b -> c ([lat, lon] points)
function _turnDeg(a, b, c) {
    const R = Math.PI / 180;
    const brg = (p, q) => Math.atan2(Math.sin((q[1] - p[1]) * R) * Math.cos(q[0] * R),
        Math.cos(p[0] * R) * Math.sin(q[0] * R) - Math.sin(p[0] * R) * Math.cos(q[0] * R) * Math.cos((q[1] - p[1]) * R)) / R;
    if ((a[0] === b[0] && a[1] === b[1]) || (b[0] === c[0] && b[1] === c[1])) return 0;
    const d = Math.abs(brg(a, b) - brg(b, c)) % 360;
    return d > 180 ? 360 - d : d;
}
function addTrailPoint(entry, fields, now) {
    const src = `${fields.source || ''}:${fields.airport || ''}`;
    if (entry.trailSrc && entry.trailSrc !== src && now - (entry.trailSrcAt || 0) < TRAIL_SOURCE_QUIET_MS) return false;
    entry.trailSrc = src;
    entry.trailSrcAt = now;
    entry.trail = entry.trail || [];
    const last = entry.trail[entry.trail.length - 1];
    if (last && now - last[2] < TRAIL_MIN_GAP_MS) return false;
    // The sources can also share one label (two sensors at one facility: EJA22/EJA23 kept reversing
    // after the source pin). A jet can't turn around within seconds, so a point that sends the line back
    // the way it came within TRAIL_REVERSAL_MS is a late report from another sensor and is skipped.
    const prev = entry.trail[entry.trail.length - 2];
    // Of the two, the late one is the point nearer where the line came from: if the new point is further
    // along than the last one, the last one was the late report and is replaced.
    if (prev && last && now - last[2] < TRAIL_REVERSAL_MS && _turnDeg(prev, last, [fields.lat, fields.lon]) > 120) {
        const d2 = (p, q) => (p[0] - q[0]) ** 2 + ((p[1] - q[1]) * Math.cos(p[0] * Math.PI / 180)) ** 2;
        if (d2(prev, [fields.lat, fields.lon]) <= d2(prev, last)) return false;
        entry.trail.pop();
    }
    entry.trail.push([fields.lat, fields.lon, now]);
    if (entry.trail.length > 4000) entry.trail.splice(0, entry.trail.length - 4000);
    return true;
}

function processTais(root) {
    const recordsRaw = root.record;
    if (recordsRaw === undefined) return;
    const records = Array.isArray(recordsRaw) ? recordsRaw : [recordsRaw];
    for (const rec of records) {
        const acid = textOf(findDeep(rec, 'acid'));
        if (!acid) continue;
        const cs = String(acid).trim().toUpperCase();
        if (_relevantCallsigns && !_relevantCallsigns.has(cs)) continue;

        const track = rec.track;
        if (!track) continue;
        const lat = parseFloat(textOf(findDeep(track, 'lat')));
        const lon = parseFloat(textOf(findDeep(track, 'lon')));
        if (isNaN(lat) || isNaN(lon)) continue;
        const altFt = parseFloat(textOf(findDeep(track, 'reportedAltitude')));
        const vx = parseFloat(textOf(findDeep(track, 'vx')));
        const vy = parseFloat(textOf(findDeep(track, 'vy')));
        let heading = null, speedKts = null;
        if (!isNaN(vx) && !isNaN(vy) && (vx !== 0 || vy !== 0)) {
            heading = (Math.atan2(vx, vy) * 180 / Math.PI + 360) % 360; // same axis assumption as swim.js, equally unverified
            speedKts = Math.sqrt(vx * vx + vy * vy);
        }
        const airport = textOf(findDeep(rec, 'airport'));

        mergeEntry(cs, { lat, lon, altFt: isNaN(altFt) ? undefined : altFt, heading, speedKts, airport, source: 'tais' });
    }
}

function processAsdex(root) {
    const airport = textOf(findDeep(root, 'airport'));

    // <adsbReport><report><basicReport> — lean shape, position only, no identity ever seen.
    // Kept for completeness but in practice these can't be attributed without a GUFI, which
    // this shape doesn't carry either — so these are read but will almost always be skipped.
    const adsbReportsRaw = root.adsbReport;
    const positionReportsRaw = root.positionReport;
    const allReports = []
        .concat(adsbReportsRaw ? (Array.isArray(adsbReportsRaw) ? adsbReportsRaw : [adsbReportsRaw]).map(r => ({ r, kind: 'adsb' })) : [])
        .concat(positionReportsRaw ? (Array.isArray(positionReportsRaw) ? positionReportsRaw : [positionReportsRaw]).map(r => ({ r, kind: 'position' })) : []);

    for (const { r, kind } of allReports) {
        let lat, lon, altFt, speedKts, heading, aircraftId, gufi;

        if (kind === 'adsb') {
            const basic = findDeep(r, 'basicReport');
            if (!basic) continue;
            const pos = basic.position;
            lat = parseFloat(textOf(findDeep(pos, 'lat')));
            lon = parseFloat(textOf(findDeep(pos, 'lon')));
        } else {
            const pos = r.position;
            lat = parseFloat(textOf(findDeep(pos, 'latitude')));
            lon = parseFloat(textOf(findDeep(pos, 'longitude')));
            altFt = parseFloat(textOf(findDeep(pos, 'altitude')));
            const move = r.movement;
            if (move) {
                speedKts = parseFloat(textOf(findDeep(move, 'speed')));
                heading = parseFloat(textOf(findDeep(move, 'heading')));
            }
            aircraftId = textOf(findDeep(r, 'aircraftId'));
            gufi = textOf(findDeep(r, 'eramGufi'));
        }
        if (isNaN(lat) || isNaN(lon)) continue;

        let cs = null;
        if (aircraftId && aircraftId !== 'UNKN') cs = String(aircraftId).trim().toUpperCase();
        else if (gufi) cs = swim.callsignForGufi(gufi);
        if (!cs) continue; // not attributable to any known CrewSync flight
        if (_relevantCallsigns && !_relevantCallsigns.has(cs)) continue;

        mergeEntry(cs, {
            lat, lon,
            altFt: isNaN(altFt) ? undefined : altFt,
            speedKts: isNaN(speedKts) ? undefined : speedKts,
            heading: isNaN(heading) ? undefined : heading,
            airport, source: 'asdex',
        });
    }
}

function processSurfaceMovementEvent(root) {
    const callsign = textOf(findDeep(root, 'callsign'));
    if (!callsign) return;
    const cs = String(callsign).trim().toUpperCase();
    if (_relevantCallsigns && !_relevantCallsigns.has(cs)) return;

    const pos = root.position;
    const lat = parseFloat(textOf(findDeep(pos, 'latitude')));
    const lon = parseFloat(textOf(findDeep(pos, 'longitude')));
    const altFt = parseFloat(textOf(findDeep(root, 'altitude')));
    const airport = textOf(findDeep(root, 'airport'));
    const runway = textOf(findDeep(root, 'runway'));
    const status = textOf(findDeep(root, 'status'));
    const event = textOf(findDeep(root, 'event'));

    const fields = { airport, runway, status, event, source: 'smes' };
    if (!isNaN(lat) && !isNaN(lon)) { fields.lat = lat; fields.lon = lon; }
    if (!isNaN(altFt)) fields.altFt = altFt;
    mergeEntry(cs, fields);
}

// For the admin dashboard's system health: is the session up, and when did it last hear anything.
const _feedStat = { up: false, upAt: null, downAt: null, lastMsgAt: null, count: 0, lastError: null };

function handleMessage(xmlText) {
    _feedStat.lastMsgAt = Date.now(); _feedStat.count++;
    // Same fix as swim.js's handleMessage -- see its comment for the full incident writeup (this
    // unfiltered full-parse-per-message pattern pegged the production droplet's CPU at 100% and
    // took the whole server down, not just this feed). Skips the expensive xmlParser.parse() call
    // when the raw text contains none of our watched callsigns as plain text.
    //
    // One real tradeoff accepted here, not present in swim.js: `asdexMsg` surface contacts are
    // sometimes identified only by GUFI (cross-referenced to a callsign via swim.callsignForGufi()
    // AFTER parsing, see processAsdex), not by callsign text directly -- a message like that could
    // in principle be relevant without this substring check ever seeing it. In practice this was
    // already a best-effort path (the existing code comments note these "can't be attributed
    // without a GUFI" and "will almost always be skipped" regardless), so this doesn't meaningfully
    // change what was already a lossy fallback -- but it's a real, conscious tradeoff, not a free one.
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
        if (_unmappedWarnings++ < WARN_CAP) console.warn('[STDDS] XML parse failed:', e.message);
        return;
    }
    const rootKey = Object.keys(parsed).find(k => k !== '?xml');
    const root = parsed[rootKey];
    if (!root) return;

    if (rootKey === 'TATrackAndFlightPlan') processTais(root);
    else if (rootKey === 'asdexMsg') processAsdex(root);
    else if (rootKey === 'SurfaceMovementEventMessage') processSurfaceMovementEvent(root);
    // TAStatus (heartbeat) and SafetyLogicHoldBar (runway light status) carry no aircraft data — ignored.
}

let session = null;
let messageConsumer = null;

function connect() {
    if (!STDDS_ENABLED) {
        console.log('[STDDS] SCDSCONNECTION__* env vars not set — surface/taxi tracking disabled');
        return;
    }

    try {
        const factoryProps = new solace.SolclientFactoryProperties();
        factoryProps.profile = solace.SolclientFactoryProfiles.version10;
        // Only init the factory once — swim.js may have already done this in the same process.
        if (!solace.SolclientFactory._crewsyncInitDone) {
            solace.SolclientFactory.init(factoryProps);
            solace.SolclientFactory.setLogLevel(solace.LogLevel.WARN);
            solace.SolclientFactory._crewsyncInitDone = true;
        }
    } catch (e) {
        console.error('[STDDS] Solace factory init failed:', e.message);
        return;
    }

    try {
        session = solace.SolclientFactory.createSession({
            url: STDDS_HOST,
            vpnName: STDDS_VPN,
            userName: STDDS_USER,
            password: STDDS_PASS,
            connectRetries: 5,
            reconnectRetries: -1,
        });
    } catch (e) {
        console.error('[STDDS] session creation failed:', e.message);
        return;
    }

    session.on(solace.SessionEventCode.UP_NOTICE, () => { _feedStat.up = true; _feedStat.upAt = Date.now();
        console.log('[STDDS] session up, binding to queue', STDDS_QUEUE);
        startConsumer();
    });
    session.on(solace.SessionEventCode.CONNECT_FAILED_ERROR, (e) => { _feedStat.up = false; _feedStat.downAt = Date.now(); _feedStat.lastError = String(e?.message || e || 'connect failed').slice(0, 200);
        console.error('[STDDS] connect failed:', e?.message || e);
    });
    session.on(solace.SessionEventCode.DISCONNECTED, () => { _feedStat.up = false; _feedStat.downAt = Date.now();
        console.warn('[STDDS] session disconnected');
        _connected = false;
    });

    try {
        session.connect();
    } catch (e) {
        console.error('[STDDS] session.connect() threw:', e.message);
    }
}

function startConsumer() {
    try {
        messageConsumer = session.createMessageConsumer({
            queueDescriptor: { name: STDDS_QUEUE, type: solace.QueueType.QUEUE },
            acknowledgeMode: solace.MessageConsumerAcknowledgeMode.CLIENT,
        });
    } catch (e) {
        console.error('[STDDS] message consumer creation failed:', e.message);
        return;
    }

    messageConsumer.on(solace.MessageConsumerEventName.UP, () => {
        console.log('[STDDS] message consumer up — live surface messages flowing');
        _connected = true;
    });
    messageConsumer.on(solace.MessageConsumerEventName.CONNECT_FAILED_ERROR, (e) => {
        console.error('[STDDS] consumer connect failed:', e?.message || e);
        _connected = false;
    });
    messageConsumer.on(solace.MessageConsumerEventName.DOWN, () => {
        console.warn('[STDDS] message consumer down');
        _connected = false;
    });

    // Paced + ack-after-processing (feed-queue.js) so a reconnect backlog can't starve HTTP.
    const enqueue = createFeedQueue('STDDS', handleMessage, e => {
        if (_unmappedWarnings++ < WARN_CAP) console.warn('[STDDS] message handling error:', e.message);
    }, messageConsumer);
    messageConsumer.on(solace.MessageConsumerEventName.MESSAGE, enqueue);

    try {
        messageConsumer.connect();
    } catch (e) {
        console.error('[STDDS] messageConsumer.connect() threw:', e.message);
    }
}

// Same response shape swim.js/fetchAdsbPosition already produce, so fetchLivePosition() in
// server.js can treat all three sources interchangeably.
function getGroundPosition(callsign) {
    if (!_connected) return null;
    const cs = String(callsign || '').trim().toUpperCase();
    if (!cs) return null;
    _watched.add(cs); // lazy: begin keeping trail history now that someone's asked

    const f = _latest[cs];
    if (!f || f.lat == null || f.lon == null) return null;
    // A stopped aircraft on the surface can go quiet for a long time while it's still there, and dropping
    // its position also drops its taxi trail. Keep a ground position longer than an airborne one, which
    // goes stale quickly because a moving aircraft keeps reporting.
    const maxAgeMs = f.onGround ? 60 * 60 * 1000 : 10 * 60 * 1000;
    if (Date.now() - (f.lastMsg || 0) > maxAgeMs) return null;

    return {
        found: true,
        lat: f.lat,
        lon: f.lon,
        altFt: f.altFt ?? null,
        speedKts: f.speedKts ?? null,
        heading: f.heading ?? null,
        // Altitude is deliberately not used: it's relative to the field, so a taxiing aircraft at an elevated
        // airport (PIT, DEN) reads far above 100 ft. Speed under 50 kts is what separates surface from flight.
        onGround: f.status === 'onsurface' || (f.speedKts != null && f.speedKts < 50),
        trail: f.trail || [],
        hadTrail: !!(f.trail && f.trail.length),
        parked: false,
        airport: f.airport, runway: f.runway, status: f.status, event: f.event, // STDDS-specific extras, harmless if unused
        positionMs: f.lastMsg || null, // lets server.js prefer SFDPS once this terminal track goes stale
        source: 'stdds',
    };
}

module.exports = { feedStatus: () => ({ ..._feedStat }), connect, getGroundPosition, setRelevantCallsigns, isEnabled: () => STDDS_ENABLED, addTrailPoint };
