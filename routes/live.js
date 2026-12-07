// live endpoints, moved out of server.js unchanged (2026-12-06). server.js calls this once, after
// everything it hands over exists, in the same spot the routes used to be registered from.
module.exports = function register(app, deps) {
    const {
        express, _resolvePilotToken, getDB, _earlyLandings, sameAirport, isParked,
        parkedForLeg, _liveCache, tfms, tfdm, _everAirborneOrigin, _parkedOrigin,
        _njLegFor, NJ_CALLSIGN_RE, legOverFrom, _tfmsLegFlown, _everAirborneCallsigns, airborneForLeg,
        _njLegDone, _njFlyingLeg, _njLegGate, swim, unparkIfNewLeg, stdds,
        matchesExpectedOrigin, unpark, markAirborne, norm3Airport, ADSB_CACHE_TTL, LIVE_TTL,
        fetchLivePosition, _callsignToHex, _posTrail, _flightState, processPositionUpdate, _trailSeedPromise,
        _swimTrailBackfilled, fetchAdsbPosition, _airportCities, _aptCoords,
    } = deps;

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
};
