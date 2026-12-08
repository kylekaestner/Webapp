// Which TFMS times answer for a leg that is past its scheduled arrival + 90 min (routes/live.js /api/flight-status).
//
// Past that point a callsign's times are usually a later flight on the same number (Brett's AAL2987 PHL-CVG and
// American's CVG-PHL return the same evening), so they used to be dropped. But a leg running hours late needs its
// own estimate, or the app reads it as completed before it flies: Drew's GJS4414 EWR->RIC (12/7), scheduled 22:18Z,
// estimated off at 03:55Z. They still count when they are provably this leg's:
//   - TFMS's per-leg record from this leg's origin (NetJets only keep these), or for an airline the callsign's
//     times when the flight's known origin (TFMS's filed route, else TFDM's; GJS4422 RIC->IAD had only TFDM's)
//     is this leg's origin;
//     or TFMS's original scheduled departure (igtd) being this leg's scheduled departure;
//   - and the estimated departure falls between 30 min before and 12 h after this leg's scheduled departure.
// Returns the times object to use, or null.
const EARLY_MS = 30 * 60000, LATE_MS = 12 * 3600000;
function lateLegTimes({ legMatch, flatTimes, filedOrigin, expectedOrigin, depMs, sameAirport }) {
    // TFMS's own original scheduled departure (igtd) equal to this leg's (within 30 min) also proves it, with no
    // origin needed: right after a restart neither TFMS's route nor TFDM is known yet (GJS4422, 12/7: igtd 00:55Z,
    // Drew's scheduled 00:55Z, no origin anywhere).
    // When TFMS has igtd it decides, origin or not: one number flown twice from the same airport the same day
    // (a turn day, SUS-STL-SUS-STL on one callsign) has the same origin both times but its own igtd each time, so
    // the first leg can't take the later leg's estimate and track that flight.
    const igtd = flatTimes?.igtd ? Date.parse(flatTimes.igtd) : NaN;
    const sameSchedule = !!depMs && Math.abs(igtd - depMs) <= EARLY_MS;
    const sameOrigin = !!(expectedOrigin && filedOrigin && sameAirport(filedOrigin, expectedOrigin));
    const cand = legMatch || ((isNaN(igtd) ? sameOrigin : sameSchedule) ? flatTimes : null);
    const etd = cand?.etd ? Date.parse(cand.etd) : NaN;
    if (!cand || !depMs || !(etd >= depMs - EARLY_MS && etd <= depMs + LATE_MS)) return null;
    return cand;
}
module.exports = { lateLegTimes };
