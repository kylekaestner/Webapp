// The active-flight poller (runActiveFlightPoller), moved out of server.js unchanged (2026-12-06). server.js calls init() once,
// in the spot this code used to sit, and hands over what it uses. State objects are shared by reference.

// How long after departure the feeds keep caring about a leg: 8 h, or the leg's own block time plus 2 h when longer.
// A fixed 8 h dropped a 15 h LAX->SYD before it came back into ADS-B coverage near Sydney. Blocks over 22 h are
// taken as bad data.
function legLookbackMs(depMs, arrMs, base) {
    const block = arrMs - depMs;
    return block > 0 && block <= 22 * 3600000 ? Math.max(base, block + 2 * 3600000) : base;
}
module.exports.legLookbackMs = legLookbackMs;

// Past the normal 8 h, a long-haul leg is mostly over open ocean where ADS-B has nothing: ask the rate-limited
// ADS-B sources at most every 2 min for it, not every 15 s pass.
const LONG_HAUL_ADSB_EVERY_MS = 2 * 60 * 1000;
const _longHaulAdsbAt = {};

module.exports.init = function init(deps) {
const {
    getDB, SWIM_LOOKAHEAD_MS, fetchAdsbPosition, swim, stdds, tfms,
    tfdm, _aptTimezone, localTZToUTC, POLLER_LOOKBACK_MS, ADSB_LOOKAHEAD_MS, deriveServerCallsign,
    isParked, unparkIfNewLeg, matchesExpectedOrigin, unpark, markAirborne, _getOnDutyNetjetsPilots,
    _pollNetjetsLegCreation, fetchLivePosition, processPositionUpdate, _liveCache, _posTrail,
} = deps;

// For the Admin Panel: is the 15 s pass still running.
const _pollStat = { lastAt: null, runs: 0 };
async function runActiveFlightPoller() {
    _pollStat.lastAt = Date.now(); _pollStat.runs++;
    const db = getDB();
    const now = new Date();
    // SQL-level prefilter only — deliberately widened well beyond either real window above to
    // compensate for comparing local-time strings against a UTC cutoff (SQLite can't do
    // per-row timezone conversion; departure_airport isn't known until the row comes back).
    // This widened window exists purely so the query doesn't scan the whole segments table —
    // it is NOT the real relevance decision. The accurate, timezone-correct check happens
    // per-row in JS below using the same localTZToUTC/_aptTimezone helpers the ICS parsers
    // already use elsewhere in this file. Read-only SELECT — never touches stored times.
    const prefilterPast   = new Date(now.getTime() - 30 * 60 * 60 * 1000).toISOString().slice(0, 16);
    const prefilterFuture = new Date(now.getTime() + (SWIM_LOOKAHEAD_MS + 6.5 * 60 * 60 * 1000)).toISOString().slice(0, 16);

    db.all(
        `SELECT s.flight_number, s.departure_time, s.departure_airport, s.arrival_time, s.arrival_airport, s.pilot_id, s.tail,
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
                        let lookback = POLLER_LOOKBACK_MS;
                        const arrTz = row.arrival_airport && _aptTimezone[row.arrival_airport];
                        if (row.arrival_time && (arrTz || /Z$/.test(row.arrival_time))) {
                            const arrUTC = /Z$/.test(row.arrival_time) ? new Date(row.arrival_time) : new Date(localTZToUTC(row.arrival_time.replace(/[-:]/g, ''), arrTz));
                            if (!isNaN(arrUTC)) lookback = legLookbackMs(depUTC.getTime(), arrUTC.getTime(), POLLER_LOOKBACK_MS);
                        }
                        inAdsbWindow = diffMs <= lookback && diffMs >= -ADSB_LOOKAHEAD_MS;
                        if (inAdsbWindow && diffMs > POLLER_LOOKBACK_MS) {
                            const key = row.flight_number + '|' + row.departure_time;
                            if (now.getTime() - (_longHaulAdsbAt[key] || 0) < LONG_HAUL_ADSB_EVERY_MS) inAdsbWindow = false;
                            else _longHaulAdsbAt[key] = now.getTime();
                        }
                        inSwimWindow = diffMs <= lookback && diffMs >= -SWIM_LOOKAHEAD_MS;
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

return {
    runActiveFlightPoller,
    pollerStatus: () => ({ ..._pollStat }),
};
};
