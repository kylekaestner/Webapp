// NetJets leg creation: the per-poll pass that turns the TFMS/TFDM feeds into a pilot's NetJets rows
// (create, update times, close out, hide off-chain legs), row times, the handover to a new tail, the
// Lookup's hidden-reason notes, tail positions, and tour reminders. Moved out of server.js unchanged
// (2026-12-06). It reads server state (database, live cache, parked state, route durations,
// notifications), so server.js calls init(deps) once and gets the functions back. See docs/netjets.md.
const path = require('path');
const tfms = require('./tfms');
const tfdm = require('./tfdm');
const { _aptCoords, sameAirport, norm3Airport } = require('./airports');
const { localTZToUTC } = require('../parsers');
const {
    ejaFlightNumber,
    _netjetsTourStartServer,
    _tfmsLegFlown,
    _tfmsLegCancelled,
    _tfmsPlanFor,
    _tfmsLegFlownNear,
    _tfmsLegArrived,
    NETJETS_PLACEHOLDER_APT_RE,
    NJ_CALLSIGN_RE,
    NETJETS_LEG_MATCH_TOLERANCE_MS,
    NETJETS_SAME_DEPARTURE_TOLERANCE_MS,
    _collapseSameDepartureLegs,
    _tfmsOnlyFlownLegs,
    _netjetsUpcomingChain,
    _netjetsTailElsewhere,
    _findNearestAirportCode,
} = require('./netjets');

function init({ getDB, TEST, _routeDurations, _routeDurationRecorded, _liveCache, _crossOperatorRouteDurationMin, _closeOutTourLegs, _recordRouteDuration, isParkedForOrigin, _notifyPilot, _lookupTzForAirport }) {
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

    return { NETJETS_CRUISE_KTS, NETJETS_ROUTE_PAD_MIN, _estimatedRouteDurationMin, _getOnDutyNetjetsPilots, NETJETS_REPLAN_MS, _netjetsRowTimes, _localAptMs, _pilotReachedAircraftMs, NETJETS_SWAP_GRACE_MS, _njHandover, NETJETS_MOVED_RE, _njLastMoved, _njPositionsSince, _saveNetjetsTailPositions, _njChainStart, _njHiddenReason, _isLastLegRefile, _findExistingNetjetsLeg, _netjetsLegPassRunning, _njFilterLogged, _pollNetjetsLegCreation, _netjetsLegCreationPass, checkNetjetsTourReminders };
}

module.exports = { init };
