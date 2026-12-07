// NetJets: callsigns, CC seam tables, tour start dates, and the per-leg reading of the TFMS/TFDM feeds
// (landed, flying, chain, tail elsewhere, display resolution). Moved out of server.js unchanged
// (2026-12-06). The leg-creation pass that writes rows is still in server.js. See docs/netjets.md.
const fs = require('fs');
const path = require('path');
const tfms = require('./tfms');
const tfdm = require('./tfdm');
const swim = require('./swim');
const { ccCodeInfo } = require('../frontend/src/netjets/cc-codes.js');
const { _aptCoords, icaoToIataAirport, norm3Airport } = require('./airports');
// Route display lives in server.js; it hands its resolver over at startup (setRouteResolver).
let resolveRouteWaypoints = () => {};
function setRouteResolver(fn) { resolveRouteWaypoints = fn; }

// NetJets' real ATC callsign is EJA + the FULL numeric run of the tail, no truncation --
// confirmed against 3 real tails: N14QS -> EJA14, N163QS -> EJA163, N22QS -> EJA22. Unlike SJJ's
// first-three-digits rule above, NetJets doesn't truncate, so this must not either.
function ejaFlightNumber(tail) {
    const digits = (tail || '').replace(/\D/g, '');
    return digits ? `EJA${digits}` : null;
}

// NetJets line-switch "seam" transition data -- confirmed directly against the real Seam
// Visualizer tool's own source (see public/seam-tables.json's build script for the full
// reasoning). Loaded once; a missing file degrades to "no seam override available" rather than
// crashing, same posture as every other optional reference dataset in this file.
let _seamTables = null;
try {
    _seamTables = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'public', 'seam-tables.json'), 'utf8'));
} catch (e) { console.warn('seam-tables.json not available:', e.message); }

function _seamKey(family, lineNum) { return `${family}Line${lineNum}`; }

// The last Friday of a given calendar month -- confirmed this is ALL "seamStart" actually is in
// the real tool, despite its code nesting the check inside line-specific iteration; that nesting
// just walks consecutive calendar days for an unrelated purpose (painting work/off cells) and the
// Friday-in-the-last-7-days-of-the-month check fires independent of which line is involved.
function _lastFridayOfMonth(year, monthIdx0) {
    const daysInMonth = new Date(year, monthIdx0 + 1, 0).getDate();
    for (let d = daysInMonth; d > daysInMonth - 7; d--) {
        const dt = new Date(year, monthIdx0, d, 12);
        if (dt.getDay() === 5) return dt;
    }
    return null;
}

// Computes the 28-day seam window for a pilot switching FROM (oldFamily,oldLine) TO
// (newFamily,newLine), anchored off effectiveFromStr (the new rotation's effective date) --
// "firstMonth" (the last month on the old line) is taken as the month immediately before
// effectiveFrom's month, matching the real tool's own month-pair model. Returns null if seam
// data isn't loaded or the month math fails (shouldn't happen).
function _computeSeamWindow(oldFamily, oldLine, newFamily, newLine, effectiveFromStr) {
    if (!_seamTables) return null;
    const effDate = new Date(effectiveFromStr + 'T12:00:00');
    let firstMonthIdx0 = effDate.getMonth() - 1, firstYear = effDate.getFullYear();
    if (firstMonthIdx0 < 0) { firstMonthIdx0 = 11; firstYear -= 1; }
    const seamStart = _lastFridayOfMonth(firstYear, firstMonthIdx0);
    if (!seamStart) return null;
    const seamReferenceDate = new Date('2002-02-01T12:00:00');
    const daysBetween = Math.round((seamStart.getTime() - seamReferenceDate.getTime()) / 86400000);
    const tableLetter = (((daysBetween % 14) + 14) % 14 === 0) ? 'a' : 'b';
    const windowStart = new Date(seamStart.getTime() - 7 * 86400000);
    const pad = n => String(n).padStart(2, '0');
    return {
        windowStartStr: `${windowStart.getFullYear()}-${pad(windowStart.getMonth() + 1)}-${pad(windowStart.getDate())}`,
        fromKey: _seamKey(oldFamily, oldLine), toKey: _seamKey(newFamily, newLine), tableLetter
    };
}

// Given a stored seam row and a target date, returns 1 (on-duty)/0 (off-duty) if the date falls
// within that 28-day window, or null if outside it or the lookup data is missing.
function _seamDayValue(seamRow, dateStr) {
    if (!_seamTables || !seamRow) return null;
    const windowStart = new Date(seamRow.window_start_date + 'T12:00:00');
    const d = new Date(dateStr + 'T12:00:00');
    const dayIndex = Math.round((d - windowStart) / 86400000);
    if (dayIndex < 0 || dayIndex > 27) return null;
    const arr = _seamTables[seamRow.table_letter]?.[seamRow.from_key]?.[seamRow.to_key];
    return arr ? arr[dayIndex] : null;
}


// Mirror of tfms.js's routeOrigin() for the OTHER end of a legacy-format route string
// (e.g. "KJFK./.TEYOU..KP75C..TBC..JASSE.Q90.DNERO.ANJLL4.KLAX/0739" -> "LAX"). Not added to
// tfms.js itself -- that module is already well-tested and this is NetJets-leg-creation-only, so
// keeping it local here avoids touching a feed every other pilot also depends on. Scans from the
// end and skips the trailing altitude suffix (pure digits after the final "/"), same loose,
// no-strict-ICAO-validation style routeOrigin() already uses.
function routeDest(routeStr) {
    if (!routeStr) return null;
    const tokens = String(routeStr).trim().split(/[.\/\s]+/).filter(Boolean);
    for (let i = tokens.length - 1; i >= 0; i--) {
        if (!/^\d+$/.test(tokens[i])) return tokens[i].toUpperCase().replace(/^K/, '');
    }
    return null;
}

// Server-side mirror of app.html's _resolveRotationAt()/_tourStartDateFor() -- same
// history-walk/modular-arithmetic logic, duplicated rather than shared since one side is browser
// JS reading pilotsCache and the other is Node reading SQLite rows directly; keep both in sync if
// either changes. UTC noon anchors keep the day-math stable regardless of host TZ/DST.
function _resolveRotationAtServer(rotationHistory, dateStr) {
    if (!rotationHistory || !rotationHistory.length) return null;
    let resolved = null;
    for (const r of rotationHistory) {
        if (r.effective_from <= dateStr) resolved = r;
        else break;
    }
    // A days_on=0 row = rotation ended from that date (pilot switched onto a CC schedule).
    return resolved && resolved.days_on > 0 ? resolved : null;
}

// CC-aware tour start: an uploaded CC day record wins over the formula, same precedence as
// app.html's _isNetJetsOnDuty(). A CC "tour" is a run of consecutive X days -- its start is the
// first X of the run containing dateStr. No CC record for dateStr -> the rotation formula.
function _netjetsTourStartServer(db, pilotId, dateStr, cb) {
    // A voluntary extension day belongs to the tour it extends -- highest precedence, set explicitly.
    db.get('SELECT tour_start_date FROM pilot_tour_extension WHERE pilot_id=? AND date=?', [pilotId, dateStr], (errExt, ext) => {
        if (!errExt && ext) return cb(ext.tour_start_date);
        _netjetsTourStartFromScheduleServer(db, pilotId, dateStr, cb);
    });
}
function _netjetsTourStartFromScheduleServer(db, pilotId, dateStr, cb) {
    db.all(`SELECT date, status FROM pilot_cc_schedule_day WHERE pilot_id=? AND date BETWEEN date(?, '-40 days') AND ?`, [pilotId, dateStr, dateStr], (errCc, ccRows) => {
        const cc = new Map((errCc ? [] : ccRows || []).map(r => [r.date, r.status]));
        const duty = d => cc.has(d) && ccCodeInfo(cc.get(d)).kind === 'duty';
        if (cc.has(dateStr)) {
            if (!duty(dateStr)) return cb(null);
            let start = dateStr;
            for (;;) {
                const prev = new Date(new Date(start + 'T12:00:00Z').getTime() - 86400000).toISOString().slice(0, 10);
                if (!duty(prev)) break;
                start = prev;
            }
            return cb(start);
        }
        db.all('SELECT anchor_date, days_on, days_off, effective_from FROM pilot_duty_rotation WHERE pilot_id=? ORDER BY effective_from ASC, id ASC', [pilotId], (err2, rotHist) => {
            if (err2) return cb(null);
            cb(_tourStartDateForServer(_resolveRotationAtServer(rotHist || [], dateStr), dateStr));
        });
    });
}
function _tourStartDateForServer(rotation, dateStr) {
    if (!rotation) return null;
    const period = rotation.days_on + rotation.days_off;
    if (period <= 0) return null;
    const anchor = new Date(rotation.anchor_date + 'T12:00:00Z');
    const d = new Date(dateStr + 'T12:00:00Z');
    const daysSince = Math.round((d - anchor) / 86400000);
    const cyclePos = ((daysSince % period) + period) % period;
    if (cyclePos >= rotation.days_on) return null;
    const tourStartOffset = daysSince - cyclePos;
    return new Date(anchor.getTime() + tourStartOffset * 86400000).toISOString().slice(0, 10);
}

// Haversine nearest-airport lookup against the existing _aptCoords table (already loaded for
// timezone/distance purposes elsewhere in this file) -- used only as NetJets auto-leg-creation's
// last-resort fallback when neither TFMS's filed route nor TFDM's parsed origin/dest has anything,
// so a landing position still becomes a real airport code instead of a dead end. Linear scan over
// ~85k entries is fine here -- this only runs once per detected landing, never in a tight loop.
function _findNearestAirportCode(lat, lon) {
    if (!isFinite(lat) || !isFinite(lon)) return null;
    let bestCode = null, bestDist = Infinity;
    const toRad = d => d * Math.PI / 180;
    for (const code in _aptCoords) {
        const [alat, alon] = _aptCoords[code];
        const dLat = toRad(alat - lat), dLon = toRad(alon - lon);
        const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat)) * Math.cos(toRad(alat)) * Math.sin(dLon / 2) ** 2;
        const dist = 2 * Math.asin(Math.min(1, Math.sqrt(a)));
        if (dist < bestDist) { bestDist = dist; bestCode = code; }
    }
    if (!bestCode) return null;
    // Prefer the 3-letter IATA-style form, consistent with how every other parser in this app
    // stores departure_airport/arrival_airport.
    return bestCode.length === 3 ? bestCode : (icaoToIataAirport(bestCode) || bestCode);
}

// TFDM only covers towered airports, so a leg into or out of an untowered field (confirmed on
// EJA492 2026-11-02: 27K->LBE) never appears in tfdm.getAllLegs() at all -- and the leg creator
// only ever walked TFDM legs, so it was never created despite TFMS recording a real departure,
// radar track, and arrival. This adds TFMS-only legs in TFDM's own shape, but ONLY with real
// movement evidence (tfms.js's departedAt/arrivedAt/tracked) -- a merely-filed TFMS plan is
// exactly where stale alternates come from, and none of those ever get those messages.
// Proof a TFMS leg really flew: a departure/arrival event, a radar track, or a non-estimated
// arrival time (only arrivalInformation carries that -- covers legs recorded before the
// departedAt/arrivedAt/tracked fields existed, like N22QS ORL->TISX). Proof overrides a
// cancellation: NetJets cancels and re-files the same leg (EJA762 DJT->VDI, cancelled 23:49Z,
// departed 01:04Z) and sends cleanup cancellations after landing (N713QS PHOG->BFI).
function _tfmsLegArrived(t) { return !!(t && (t.arrivedAt || (t.timeOfArrival && t.timeOfArrivalEstimated === false))); }
function _tfmsLegFlown(t) { return !!(t && (t.departedAt || t.tracked || _tfmsLegArrived(t))); }
function _tfmsLegCancelled(t) { return !!(t && t.cancelled && !_tfmsLegFlown(t)); }
// Flown, and the TFMS entry is this leg's own flight: a city pair's entry can hold an older flight for days
// (research retention), and a dead plan today mustn't look flown because the route flew last week.
function _tfmsLegFlownNear(t, depMs) {
    return _tfmsLegFlown(t) && (depMs == null || t.scheduledDepMs == null || Math.abs(t.scheduledDepMs - depMs) <= 6 * 3600000);
}

// The TFMS plan for a leg: same airports, closest departure. A tail can hold one under its EJA
// callsign and one under its N-number. Shared by the leg creator and the Lookup so they agree.
function _tfmsPlanFor(plans, origin, dest, depMs) {
    const same = plans.filter(l => norm3Airport(l.origin) === norm3Airport(origin) && norm3Airport(l.dest) === norm3Airport(dest));
    if (same.length < 2 || depMs == null) return same[0] || null;
    const gap = l => l.scheduledDepMs == null ? Infinity : Math.abs(l.scheduledDepMs - depMs);
    return same.reduce((best, l) => gap(l) < gap(best) ? l : best);
}

// NetJets legs: one callsign flies every leg of the day, so "is it live", "is it parked" and "which
// route" only mean anything per leg. Everything that answers those for a NetJets leg goes through
// these three functions.
const NJ_CALLSIGN_RE = /^(EJA\d+|N\d+QS)$/;
const NJ_ETA_GRACE_MS = 30 * 60 * 1000;   // late or holding, but still believable
const NJ_SILENT_MS = 15 * 60 * 1000;      // TFMS sends track updates all flight; this long quiet means it stopped
const NJ_LEG_MATCH_MS = 12 * 3600000;     // further off than this is a different day's leg from the same airport

// TFMS doesn't always send an arrival (EJA23 E38->OKC: last message 11 minutes after departure, then
// nothing). With no end to that leg it stayed "being flown" for good and blocked every later leg.
function _njLegDone(t, legs, nowMs) {
    if (_tfmsLegArrived(t)) return true;
    if (!(t && (t.departedAt || t.tracked))) return false;
    const depMs = t.departedAt || t.scheduledDepMs || 0;
    if ((legs || []).some(o => o.key !== t.key && (o.departedAt || o.tracked || _tfmsLegArrived(o)) && (o.departedAt || o.scheduledDepMs || 0) > depMs)) return true;
    const etaMs = Date.parse(t.eta || t.routeEta || '') || 0;
    return !!etaMs && nowMs > etaMs + NJ_ETA_GRACE_MS && nowMs - (t.lastMsg || 0) > NJ_SILENT_MS;
}

// The leg the aircraft is on right now, if any.
function _njFlyingLeg(callsign, nowMs) {
    const legs = tfms.getAllLegTimes(callsign);
    return legs.filter(t => (t.departedAt || t.tracked) && !_njLegDone(t, legs, nowMs))
        .sort((a, b) => (b.departedAt || b.scheduledDepMs || 0) - (a.departedAt || a.scheduledDepMs || 0))[0] || null;
}

// TFMS's record of one scheduled leg: same origin, same destination when known (alternates are filed
// from one airport), closest arrival (or closest to now without one). A tail can leave the same
// airport twice in a week, so a far-off match is treated as no match.
function _njLegFor(callsign, origin, arrMs, dest) {
    if (!NJ_CALLSIGN_RE.test(String(callsign || '')) || !origin) return null;
    const exp = norm3Airport(origin);
    const all = tfms.getAllLegTimes(callsign).filter(l => norm3Airport(l.origin) === exp);
    const live = all.filter(l => !_tfmsLegCancelled(l));
    const open = live.length ? live : all;
    const toDest = dest ? open.filter(l => norm3Airport(l.dest) === norm3Airport(dest)) : [];
    const cands = toDest.length ? toDest : open;
    if (!cands.length) return null;
    const arrOf = l => Date.parse(l.eta || l.routeEta || '') || l.scheduledDepMs || 0;
    const depOf = l => l.departedAt || l.scheduledDepMs || Date.parse(l.etd || '') || 0;
    const gap = l => arrMs ? Math.abs(arrOf(l) - arrMs) : Math.abs(depOf(l) - Date.now());
    const best = [...cands].sort((a, b) => gap(a) - gap(b))[0];
    return gap(best) <= NJ_LEG_MATCH_MS ? best : null;
}

// Answers a NetJets leg without looking at any position, when the leg state already decides it.
// notThisLeg keeps these out of the per-callsign live cache, since they're only true for this leg.
function _njLegGate(callsign, origin, arrMs, nowMs, dest) {
    const leg = _njLegFor(callsign, origin, arrMs, dest);
    if (leg && _njLegDone(leg, tfms.getAllLegTimes(callsign), nowMs)) return { found: false, parked: true, notThisLeg: true };
    const flying = _njFlyingLeg(callsign, nowMs);
    if (flying && (leg ? flying.key !== leg.key : norm3Airport(flying.origin) !== norm3Airport(origin))) {
        return { found: false, notThisLeg: true, origin: flying.origin, dest: flying.dest, source: 'swim' };
    }
    return null;
}

// A leg that hasn't moved yet: its own filed route and no position, whatever the aircraft is doing.
function _njRouteOnly(callsign, origin, dest, arrMs) {
    const r = swim.getRouteForLeg(callsign, origin, dest, arrMs);
    if (!r?.route) return { found: false, source: 'swim' };
    resolveRouteWaypoints(r.routeParsed, callsign);
    return { found: false, hasRoute: true, route: r.route, routeParsed: r.routeParsed, sid: r.sid, star: r.star, origin: r.origin || origin, dest: r.dest || null, source: 'swim' };
}

// Where a pilot corrected a leg's arrival, that's where the tail went, whatever the feeds say. The
// leg key keeps the original departure, since a pilot's edit can rewrite the row's time.
function _pilotArrival(rows, leg) {
    const row = rows.find(r => r.auto_leg_edited && !r.auto_leg_cancelled && r.arrival_airport
        && norm3Airport(r.departure_airport) === norm3Airport(leg.origin)
        && Math.abs(Date.parse(String(r.auto_leg_key || '').split('@')[1]) - leg.scheduledDepMs) <= NETJETS_LEG_MATCH_TOLERANCE_MS);
    return row ? row.arrival_airport : null;
}

// When a leg really left: the TFMS departure message's time when there is one, else its scheduled time.
// TFDM can keep a stale first-plan time: EJA23 RSW->BDL sat at 17:00Z in TFDM but departed 20:06Z, so by
// scheduled time APF->RSW (17:18Z) looked like the last leg that moved, the chain started at RSW, and
// nothing after RSW->BDL (BDL->CHS->PHL->MDT->ERI) was added in advance. Only within 6h of the scheduled
// time, since a city pair's TFMS entry can hold an older flight.
function _njDepartedMs(l, tfmsLegTimes) {
    if (!l || l.scheduledDepMs == null) return l?.scheduledDepMs ?? null;
    const p = _tfmsPlanFor(tfmsLegTimes, l.origin, l.dest, l.scheduledDepMs);
    const dep = l.departedAt ?? p?.departedAt;
    // The real departure itself, not the later of it and the schedule: a stale TFDM time after an early
    // real departure (EJA23 ORF->CHS: TFDM 16:24Z, departed 15:15Z) pushed the chain past CHS->PHL (15:30Z).
    return Number.isFinite(dep) && Math.abs(dep - l.scheduledDepMs) <= 6 * 3600000 ? dep : l.scheduledDepMs;
}

function _tfmsOnlyFlownLegs(tfdmLegs, tfmsLegTimes, minDepMs, rows = [], startFrom = null) {
    const norm = norm3Airport;
    const out = [];
    for (const t of tfmsLegTimes) {
        if (t.scheduledDepMs == null || t.scheduledDepMs < minDepMs) continue;
        if (!_tfmsLegFlown(t)) continue;
        const o = norm(t.origin), d = norm(t.dest);
        // Only fill departures TFDM has no record of at all -- the same physical departure under
        // a different dest (TFDM's can be stale) is already handled by the dest-conflict logic,
        // and adding it twice would have the two fight over one row's arrival_airport.
        if (!o || tfdmLegs.some(l => norm(l.origin) === o && (norm(l.dest) === d
            || (l.scheduledDepMs != null && Math.abs(l.scheduledDepMs - t.scheduledDepMs) <= 60 * 60 * 1000)))) continue;
        out.push({ origin: t.origin, dest: t.dest, scheduledDepMs: t.scheduledDepMs, flightState: _tfmsLegArrived(t) ? 'ARRIVAL' : 'EN_ROUTE', tfmsOnly: true, cs: t.cs });
    }

    // In advance (requested directly): the earliest still-merely-filed plan departing from where
    // the tail is headed -- the dest of the latest leg already on the schedule (any TFDM leg, which
    // is created as soon as it's filed, or a proven TFMS one). Mack's E38->OKC shows once TFDM has
    // SAT->E38; a plan from anywhere else (DJT->CQF while the tail sits at LBE) stays hidden.
    //
    // Followed leg by leg (requested directly): NetJets files a whole day at once, so each added
    // leg's dest becomes the next anchor -- SAT->E38->OKC->TUL shows in full the evening before
    // instead of one leg at a time. Capped at 8 steps; each step must be later than the last.
    // TFDM can keep a plan at SCHEDULED after TFMS cancels it (EJA492's APF->RDU 21:00Z) -- never
    // anchor the chain on one of those, or the in-advance legs follow a plan that isn't happening.
    //
    // Walked one airport at a time from the last leg that really moved, taking the next departure
    // from wherever it's filed -- TFMS or TFDM. Anchoring on the latest TFDM leg instead jumped past
    // TFMS-only legs in between: EJA492's chain started at HOT->CLT (TFDM, 23:18Z) and skipped
    // LBE->DJT->CQF->HOT, so those legs never got their real times.
    const tfmsCancelled = l => tfmsLegTimes.some(t => norm(t.origin) === norm(l.origin) && norm(t.dest) === norm(l.dest) && _tfmsLegCancelled(t));
    const MOVING_RE = /RAMP_TAXI_OUT|AMA_TAXI_OUT|IN_DEPARTURE_QUEUE|DEPARTED|EN_ROUTE|ON_FINAL|ON_RUNWAY|ARRIVAL|TAXI_IN|LUAW/;
    const byTime = (a, b) => a.scheduledDepMs - b.scheduledDepMs;
    const pool = tfdmLegs.filter(l => !tfmsCancelled(l) && l.scheduledDepMs != null && l.dest);
    const byDeparted = (a, b) => _njDepartedMs(a, tfmsLegTimes) - _njDepartedMs(b, tfmsLegTimes);
    let anchor = [...pool.filter(l => MOVING_RE.test(l.flightState || '')), ..._collapseSameDepartureLegs(out, tfmsLegTimes)]
        .filter(l => l.scheduledDepMs != null && l.dest).sort(byDeparted).pop()
        // Nothing has moved this tour: start where the tail is (its last real flight before the tour),
        // not the first filed leg. On Mack's day 1 that was a stale RIC->SDF, and the chain never
        // reached HOU->FTW->COS from Houston, where EJA17 actually sat.
        || startFrom
        || pool.slice().sort(byTime)[0]; // nothing known at all: start from the first filed leg
    for (let step = 0; anchor && anchor.dest && step < 12; step++) {
        const here = norm(_pilotArrival(rows, anchor) || anchor.dest), after = _njDepartedMs(anchor, tfmsLegTimes);
        const fromTfms = tfmsLegTimes
            .filter(t => !t.cancelled && !_tfmsLegFlown(t) && t.scheduledDepMs != null && t.scheduledDepMs > after
                && t.scheduledDepMs >= minDepMs && norm(t.origin) === here && t.dest && !NETJETS_PLACEHOLDER_APT_RE.test(t.dest))
            .map(t => ({ ms: t.scheduledDepMs, tfdm: null, t }));
        const fromTfdm = pool.filter(l => norm(l.origin) === here && l.scheduledDepMs > after)
            .map(l => ({ ms: l.scheduledDepMs, tfdm: l, t: null }));
        // earliest next departure; on a tie TFDM's own leg wins (it's already a candidate)
        // A plan 3h past departure that never moved was dropped, so one still ahead is taken first.
        const options = [...fromTfdm, ...fromTfms].sort((a, b) => (a.ms - b.ms) || (a.tfdm ? -1 : 1));
        const next = options.find(o => o.ms > Date.now() - 3 * 3600000 || (o.tfdm && MOVING_RE.test(o.tfdm.flightState || ''))) || options[0];
        if (!next) break;
        if (next.tfdm) { anchor = next.tfdm; continue; }
        const leg = { origin: next.t.origin, dest: next.t.dest, scheduledDepMs: next.ms, flightState: 'SCHEDULED', tfmsOnly: true, inAdvance: true, cs: next.t.cs };
        // TFDM already has this departure (same origin, within 1h): it's the candidate, not a copy
        if (!pool.some(l => norm(l.origin) === here && Math.abs(l.scheduledDepMs - next.ms) <= 60 * 60 * 1000)) out.push(leg);
        anchor = leg;
    }
    return out;
}

// The legs the tail is set to fly next: from the dest of the last leg that really moved, the
// earliest uncancelled departure from each airport in turn. The chain-consistency filter leaves
// these alone, because a tail often goes back through an airport it left earlier in the tour
// (EJA23 LAS->LAX->LAS). A stale plan from somewhere the tail isn't headed (RSW->APF) isn't on it.
// A leg 3h past departure that never moved is a dropped plan, so the chain doesn't follow it.
function _netjetsUpcomingChain(legs, tfmsLegTimes, movedRe, rows = [], now = Date.now(), startFrom = null) {
    const norm = norm3Airport;
    const planFor = l => {
        const p = _tfmsPlanFor(tfmsLegTimes, l.origin, l.dest, l.scheduledDepMs);
        return p && Math.abs((p.scheduledDepMs ?? Infinity) - l.scheduledDepMs) <= 6 * 3600000 ? p : null;
    };
    const moved = l => movedRe.test(l.flightState || '') || _tfmsLegFlown(planFor(l));
    const byTime = (a, b) => a.scheduledDepMs - b.scheduledDepMs;
    const usable = legs.filter(l => l.scheduledDepMs != null && l.dest);
    // Nothing moved this tour: the tail's last real flight before it (same start as _tfmsOnlyFlownLegs).
    const last = usable.filter(moved).sort((a, b) => _njDepartedMs(a, tfmsLegTimes) - _njDepartedMs(b, tfmsLegTimes)).pop() || startFrom; // by real departure, see _njDepartedMs
    const chain = { legs: new Set(), stops: [] };
    if (!last) return chain;
    let here = norm(_pilotArrival(rows, last) || last.dest), after = _njDepartedMs(last, tfmsLegTimes);
    chain.stops.push({ airport: here, fromMs: after });
    for (let step = 0; step < 12; step++) {
        const next = usable.filter(l => norm(l.origin) === here && l.scheduledDepMs > after && l.scheduledDepMs > now - 3 * 3600000
            && !moved(l) && !_tfmsLegCancelled(planFor(l))).sort(byTime)[0];
        if (!next) break;
        chain.legs.add(next);
        here = norm(next.dest);
        after = next.scheduledDepMs;
        chain.stops.push({ airport: here, fromMs: after });
    }
    return chain;
}

// Where the chain puts the tail when this leg departs, if that isn't the leg's origin. Null before the
// chain starts. Past its last leg the tail is still at the last stop until something new is filed from
// there, so a later plan from another airport makes no sense and is hidden; once a connecting leg is
// filed the chain reaches it and it shows again (decided every poll). It used to be "a gap hides nothing":
// after NetJets cancelled Brian's PHL->MDT (12/6) the chain stopped at PHL and leftover IND->ORD and
// MDT->ERI showed on his schedule. Row times run a few minutes after a plan's scheduled time, hence the
// same-departure tolerance.
function _netjetsTailElsewhere(chain, origin, depMs) {
    const stops = chain.stops;
    // The start is always real: the last leg that flew, the tail's last FAA-seen position, or the start
    // airport the pilot was briefed (used only when something is filed from it, _njChainStart).
    if (!stops.length || depMs < stops[0].fromMs) return null;
    const at = ms => [...stops].reverse().find(s => s.fromMs <= ms)?.airport;
    const where = at(depMs);
    return where === origin || at(depMs - NETJETS_SAME_DEPARTURE_TOLERANCE_MS) === origin ? null : where;
}

// Research/validation tool for /crew-roster/netjets-lookup: a read-only simulation of
// _pollNetjetsLegCreation()'s own chain-consistency filter (same REALLY_DEPARTED_RE /
// confirmedDepartureByOrigin logic, same same-origin/same-departure-instant dest-conflict
// collapse as _findExistingNetjetsLeg), so "what would actually become a real segment" can be
// tested against the whole research-mode fleet, not just the one or two real tours this app
// currently has on duty. Never touches the database -- a pure display-time computation.
const NETJETS_DISPLAY_SAME_DEPARTURE_TOLERANCE_MS = 15 * 60 * 1000;
function resolveNetjetsLegsForDisplay(allLegs, tfmsLegTimes) {
    const norm = norm3Airport;
    const REALLY_DEPARTED_RE = /RAMP_TAXI_OUT|AMA_TAXI_OUT|IN_DEPARTURE_QUEUE|DEPARTED|EN_ROUTE|ON_FINAL|ON_RUNWAY|ARRIVAL|TAXI_IN|LUAW/;
    const confirmedDepartureByOrigin = new Map();
    for (const l of allLegs) {
        const o = norm(l.origin);
        if (!o || !REALLY_DEPARTED_RE.test(l.flightState || '') || l.scheduledDepMs == null) continue;
        const existing = confirmedDepartureByOrigin.get(o);
        if (existing == null || l.scheduledDepMs < existing) confirmedDepartureByOrigin.set(o, l.scheduledDepMs);
    }
    const upcomingChain = _netjetsUpcomingChain(allLegs, tfmsLegTimes, REALLY_DEPARTED_RE);

    const out = [];
    for (const leg of allLegs) {
        const origin = norm(leg.origin);
        if (!origin) continue;
        const flightState = leg.flightState || '';
        // Confirmed real on EJA492: TFDM's own dest can be stale -- it never updated TEB>RSW to
        // TEB>APF even though TFMS's own later, more-confirmed amendment (etaType ACTUAL, a
        // non-estimated timeOfArrival, same GUFI) clearly shows the real destination became APF.
        // Matching tfmsLegTimes by an EXACT dest string to TFDM's possibly-stale dest only ever
        // finds the superseded entry. Instead, gather every TFMS entry for this same origin within
        // the same departure-instant tolerance used for a dest conflict elsewhere, and trust
        // whichever was updated most recently -- that one's own dest is the real current answer,
        // not TFDM's.
        const candidateLegTimes = tfmsLegTimes.filter(l => norm(l.origin) === origin
            && l.scheduledDepMs != null && leg.scheduledDepMs != null
            && Math.abs(l.scheduledDepMs - leg.scheduledDepMs) <= NETJETS_DISPLAY_SAME_DEPARTURE_TOLERANCE_MS);
        const legTimes = candidateLegTimes.length
            ? candidateLegTimes.reduce((best, l) => (l.lastMsg || 0) > (best.lastMsg || 0) ? l : best)
            : (_tfmsPlanFor(tfmsLegTimes, origin, leg.dest, leg.scheduledDepMs) || {});
        const dest = norm(legTimes.dest) || norm(leg.dest);
        const depTime = legTimes.etd || legTimes.airlineOutTime || legTimes.igtd || leg.offBlockTime || null;
        if (!depTime) { out.push({ origin, dest, depTime: null, flightState, status: 'no-time', reason: 'nothing usable to anchor this leg by yet' }); continue; }
        const depMs = new Date(depTime).getTime();

        if (dest) {
            const destDepartedMs = confirmedDepartureByOrigin.get(dest);
            if (destDepartedMs != null && depMs >= destDepartedMs && !REALLY_DEPARTED_RE.test(flightState) && !_tfmsLegFlownNear(legTimes, leg.scheduledDepMs) && !upcomingChain.legs.has(leg)) { // same as the poller's filter
                out.push({ origin, dest, depTime, flightState, status: 'filtered', reason: `tail already really left ${dest} before this` });
                continue;
            }
        }
        if (_tfmsLegCancelled(legTimes)) { out.push({ origin, dest, depTime, flightState, status: 'cancelled', reason: 'NetJets flightPlanCancellation' }); continue; }
        const tailAt = !upcomingChain.legs.has(leg) && !REALLY_DEPARTED_RE.test(flightState) && !_tfmsLegFlown(legTimes) ? _netjetsTailElsewhere(upcomingChain, origin, depMs) : null;
        if (tailAt) { out.push({ origin, dest, depTime, flightState, status: 'filtered', reason: `hidden: its chain has the tail at ${tailAt} then` }); continue; }

        out.push({
            origin, dest, depTime, flightState, status: 'real', reason: null,
            arrTime: legTimes.eta || legTimes.routeEta || legTimes.airlineInTime || legTimes.airlineOnTime || leg.estArrivalTime || null,
            // Raised directly: "resolved" (passed the chain-consistency filter) is not the same
            // claim as "actually confirmed flown" -- confirmed real tail-23 case: 3 legs resolved
            // for 11/1, FlightAware shows nothing flown since 10/31. A leg only ever gets this
            // true once TFDM itself reports real movement (taxi-out or later), never just from
            // surviving the filter.
            confirmed: REALLY_DEPARTED_RE.test(flightState),
        });
    }

    // Collapse same-origin/same-departure-instant dest conflicts down to the latest telling --
    // same reasoning as _findExistingNetjetsLeg's diversion/inserted-stop handling.
    const merged = [];
    for (const r of out) {
        if (r.status !== 'real') { merged.push(r); continue; }
        const dup = merged.find(m => m.status === 'real' && m.origin === r.origin && m.depTime && r.depTime && Math.abs(new Date(m.depTime) - new Date(r.depTime)) <= NETJETS_DISPLAY_SAME_DEPARTURE_TOLERANCE_MS);
        if (dup) { dup.supersededDest = dup.dest; dup.dest = r.dest; dup.arrTime = r.arrTime; continue; }
        merged.push(r);
    }
    merged.sort((a, b) => new Date(a.depTime || 0) - new Date(b.depTime || 0));

    // Raised directly: "if they did TEB-APF then any flight after that which doesn't include
    // APF [as its origin] doesn't make sense." The dest-side filter above only catches a
    // candidate ARRIVING somewhere the tail already left; this is the missing other direction --
    // a candidate DEPARTING from somewhere the tail was never confirmed to be at all (RSW->APF,
    // the exact stale alternate plan from the original report: RSW never appears anywhere in
    // this tail's real confirmed chain at all).
    //
    // First, propagate confirmation backward through the chain -- a leg with no direct TFDM
    // evidence of its own (still just FILED/SCHEDULED) is nonetheless real once the very next
    // leg in sequence is confirmed and chains onto it (its dest matches that next leg's origin):
    // the aircraft had to fly this one to reach the next leg's confirmed position. Confirmed
    // real on EJA492: APF->BKV never shows its own TFDM movement, but BKV->RDU does (EN_ROUTE).
    const realLegs = merged.filter(r => r.status === 'real');
    for (let i = realLegs.length - 2; i >= 0; i--) {
        const cur = realLegs[i], next = realLegs[i + 1];
        if (next.confirmed && !cur.confirmed && cur.dest && cur.dest === next.origin) cur.confirmed = true;
    }

    // Now that confirmation is as complete as the evidence allows, filter any remaining
    // non-confirmed candidate whose own origin was never one of the tail's confirmed airports,
    // as long as a confirmed leg exists at or before its own scheduled departure with a
    // DIFFERENT destination -- the aircraft can't depart from a place it was never confirmed to
    // have reached by then.
    const confirmedAirports = new Set();
    for (const r of realLegs) if (r.confirmed) { if (r.origin) confirmedAirports.add(r.origin); if (r.dest) confirmedAirports.add(r.dest); }
    // Oldest first, and a leg that passes makes its own destination reachable: the second leg of a
    // future day starts where the first one ends, not where the tail was last confirmed (165 PHL->FLL
    // then FLL->TEB, with FLL->TEB flagged because the tail was last confirmed at PHL).
    for (const r of realLegs) {
        if (r.confirmed || !r.origin) continue;
        if (confirmedAirports.has(r.origin)) { if (r.dest) confirmedAirports.add(r.dest); continue; }
        const priorConfirmed = realLegs
            .filter(c => c.confirmed && c.depTime && r.depTime && new Date(c.depTime).getTime() <= new Date(r.depTime).getTime())
            .sort((a, b) => new Date(b.depTime) - new Date(a.depTime))[0];
        if (priorConfirmed && priorConfirmed.dest !== r.origin) {
            r.status = 'filtered';
            r.reason = `origin ${r.origin} never confirmed -- tail was last confirmed at ${priorConfirmed.dest} by then`;
        } else if (r.dest) {
            confirmedAirports.add(r.dest);
        }
    }

    return merged;
}

// How close two candidate departure times have to be to count as "the same leg" when matching a
// freshly-polled leg against an already-created segment (see _pollNetjetsLegCreation below). Not
// an exact-string key, deliberately -- a leg's own estimated departure time genuinely drifts
// poll to poll as TFMS refines it (confirmed live: EJA742's SGR->DAL leg held the same TFDM
// offBlockTime throughout, but its TFMS igtd moved from 01:18Z to 01:48Z as an earlier leg ran
// long), so keying strictly on that value would mint a duplicate row every time it moved. Six
// hours is generous enough to always catch normal filing/estimate drift while still being tight
// enough that two genuinely different legs on the same origin/dest (a same-day round trip) can't
// collide.
const NETJETS_LEG_MATCH_TOLERANCE_MS = 6 * 60 * 60 * 1000;
// Notes.md (James: "scheduled APF-RDU-27K today, then they added APF-BKV-RDU in the middle --
// need a way to recognize this") -- a dest conflict against an already-open row no longer means
// "different leg" by itself. EJA+tail uniquely identifies ONE aircraft (confirmed elsewhere in
// this app), so two legs sharing the same origin AT ESSENTIALLY THE SAME DEPARTURE INSTANT can
// only be two tellings of the SAME physical departure -- a diversion mid-flight, or NetJets
// inserting/removing an intermediate stop before departure, both change the destination without
// changing when or where the aircraft actually left. A tight tolerance here (not the generous
// 6h one below, meant for the SAME leg's estimate drifting across polls) is what keeps this safe
// against a real quick-turn -- a genuinely separate, later departure from the same airport sits
// well outside this window and correctly becomes its own new leg instead of overwriting the row.
const NETJETS_SAME_DEPARTURE_TOLERANCE_MS = 15 * 60 * 1000;

// Flight-plan placeholder for a destination with no ICAO code (E38 Alpine) -- not an airport.
const NETJETS_PLACEHOLDER_APT_RE = /^K?(ZZZZ|XXXX|ZZZ)$/i;

// TFDM can carry two versions of one departure at once (EJA23 2026-11-03: SAT>E38 and SAT>KPEQ,
// plus SAT>ZZZZ, same 17:00Z off-block, alternating every few seconds). Each matched the same
// row through _findExistingNetjetsLeg's same-departure tolerance, so whichever ran last each
// poll rewrote arrival_airport -- E38/PEQ/ZZZZ flipped and the map lost the leg on ZZZZ. Keep
// exactly one per origin + departure instant, choosing the dest TFMS proves was flown, else
// TFMS's most recently updated plan (same rule as the Lookup's Resolved table).
function _collapseSameDepartureLegs(legs, tfmsLegTimes) {
    const norm = norm3Airport;
    const MOVING_RE = /RAMP_TAXI_OUT|AMA_TAXI_OUT|IN_DEPARTURE_QUEUE|DEPARTED|EN_ROUTE|ON_FINAL|ON_RUNWAY|ARRIVAL|TAXI_IN|LUAW/;
    const groups = [];
    for (const l of legs) {
        const leg = NETJETS_PLACEHOLDER_APT_RE.test(l.dest || '') ? { ...l, dest: null } : l;
        const g = groups.find(g => norm(g[0].origin) === norm(leg.origin) && g[0].scheduledDepMs != null && leg.scheduledDepMs != null
            && Math.abs(g[0].scheduledDepMs - leg.scheduledDepMs) <= NETJETS_SAME_DEPARTURE_TOLERANCE_MS);
        if (g) g.push(leg); else groups.push([leg]);
    }
    return groups.map(g => {
        const base = g.find(l => MOVING_RE.test(l.flightState || '')) || g.find(l => l.dest) || g[0];
        const candidates = tfmsLegTimes.filter(t => norm(t.origin) === norm(base.origin) && t.scheduledDepMs != null && base.scheduledDepMs != null
            && Math.abs(t.scheduledDepMs - base.scheduledDepMs) <= NETJETS_SAME_DEPARTURE_TOLERANCE_MS && t.dest && !NETJETS_PLACEHOLDER_APT_RE.test(t.dest));
        // A diversion leaves two flown versions of one departure (EJA492 NUQ->TRK filed, NUQ->RNO
        // landed, same GUFI): the one that arrived is where the tail is.
        const latest = list => list.reduce((b, t) => (!b || (t.lastMsg || 0) > (b.lastMsg || 0)) ? t : b, null);
        const flown = candidates.filter(_tfmsLegFlown);
        const best = flown.find(_tfmsLegArrived) || latest(flown) || latest(candidates);
        // TFMS's best telling wins over TFDM's (possibly stale) dest; the more advanced phase is kept
        return best && norm(best.dest) !== norm(base.dest) ? { ...base, dest: best.dest } : base;
    });
}

module.exports = {
    setRouteResolver,
    ejaFlightNumber,
    _seamTables,
    _seamKey,
    _lastFridayOfMonth,
    _computeSeamWindow,
    _seamDayValue,
    routeDest,
    _resolveRotationAtServer,
    _netjetsTourStartServer,
    _netjetsTourStartFromScheduleServer,
    _tourStartDateForServer,
    _findNearestAirportCode,
    _tfmsLegArrived,
    _tfmsLegFlown,
    _tfmsLegCancelled,
    _tfmsLegFlownNear,
    _tfmsPlanFor,
    NJ_CALLSIGN_RE,
    NJ_ETA_GRACE_MS,
    NJ_SILENT_MS,
    NJ_LEG_MATCH_MS,
    _njLegDone,
    _njFlyingLeg,
    _njLegFor,
    _njLegGate,
    _njRouteOnly,
    _pilotArrival,
    _njDepartedMs,
    _tfmsOnlyFlownLegs,
    _netjetsUpcomingChain,
    _netjetsTailElsewhere,
    NETJETS_DISPLAY_SAME_DEPARTURE_TOLERANCE_MS,
    resolveNetjetsLegsForDisplay,
    NETJETS_LEG_MATCH_TOLERANCE_MS,
    NETJETS_SAME_DEPARTURE_TOLERANCE_MS,
    NETJETS_PLACEHOLDER_APT_RE,
    _collapseSameDepartureLegs,
};
