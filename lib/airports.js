// Airport database and airport-code helpers: coordinates, timezones, IATA<->ICAO, and the rules for when
// two codes are the same airport (TUS/KTUS, SCE/KUNV) and when a K must stay (KCQF is not Calais).
// Loaded once at startup from data/airports.dat (OpenFlights), data/airports_raw.csv (OurAirports) and
// data/nasr/airports.json (FAA NASR, authoritative for the US). Moved out of server.js (2026-12-06);
// tests/airports.test.js pins the behavior.
const fs = require('fs');
const path = require('path');

// ===== Airport coordinate / timezone database =====
// Build airport code → [lat, lon], timezone, and IATA↔ICAO maps.
// Phase 1: airports.dat (OpenFlights) — used for timezone data which OurAirports lacks.
// Phase 2: airports_raw.csv (OurAirports, ~85k) — broader coverage for coords.
const _aptCoords = {};
const _aptTimezone = {};
const _iataToIcaoApt = {};
const _icaoToIataApt = {};
try {
    const lines = fs.readFileSync(path.join(__dirname, '..', 'data', 'airports.dat'), 'utf8').split('\n');
    for (const line of lines) {
        const p = line.split(',').map(s => s.replace(/^"|"$/g, ''));
        const iata = p[4]?.trim(), icao = p[5]?.trim();
        const lat = parseFloat(p[6]), lon = parseFloat(p[7]);
        const tz = p[11]?.trim();
        if (!isFinite(lat) || !isFinite(lon)) continue;
        if (iata && iata !== '\\N' && iata !== 'N/A') {
            _aptCoords[iata.toUpperCase()] = [lat, lon];
            if (tz && tz !== '\\N') _aptTimezone[iata.toUpperCase()] = tz;
        }
        if (icao && icao !== '\\N' && icao !== 'N/A') _aptCoords[icao.toUpperCase()] = [lat, lon];
        if (iata && iata !== '\\N' && icao && icao !== '\\N') {
            _iataToIcaoApt[iata.toUpperCase()] = icao.toUpperCase();
            _icaoToIataApt[icao.toUpperCase()] = iata.toUpperCase();
        }
    }
    console.log(`Airport DB (OpenFlights): ${Object.keys(_aptCoords).length} codes`);
} catch (e) {
    console.error('Could not load airports.dat:', e.message);
}
// Phase 2: supplement with OurAirports full dataset (ident, icao_code, gps_code indexed)
// Country and state for an airport (Year in Review's states-and-countries slide), from the same file.
const _aptRegion = {};
try {
    const rawLines = fs.readFileSync(path.join(__dirname, '..', 'data', 'airports_raw.csv'), 'utf8').split('\n');
    // columns: id,ident,type,name,lat,lon,elev,continent,country,region,muni,sched,icao,iata,gps,local,...
    const localCandidates = []; // local_code entries, applied in a separate pass below -- see why
    for (let i = 1; i < rawLines.length; i++) {
        const cols = rawLines[i].split(',').map(s => s.replace(/^"|"$/g, '').trim());
        const ident = cols[1], icao = cols[12], iata = cols[13], gps = cols[14], local = cols[15];
        const lat = parseFloat(cols[4]), lon = parseFloat(cols[5]);
        if (!isFinite(lat) || !isFinite(lon)) continue;
        // Index by ident and gps_code (these are the ICAO-style identifiers pilots use)
        // ISO region (US-MO, CA-ON) for every code, even one an earlier file already gave coordinates.
        for (const code of [ident, icao, gps, iata]) {
            if (code && code !== 'N/A' && cols[9] && !_aptRegion[code.toUpperCase()]) _aptRegion[code.toUpperCase()] = cols[9];
        }
        for (const code of [ident, icao, gps]) {
            if (code && code !== 'N/A' && !_aptCoords[code.toUpperCase()])
                _aptCoords[code.toUpperCase()] = [lat, lon];
        }
        // Only index by proper iata_code (3-letter), not local_code (avoids PAN→Thailand conflict)
        if (iata && iata !== 'N/A' && iata.length === 3 && !_aptCoords[iata.toUpperCase()])
            _aptCoords[iata.toUpperCase()] = [lat, lon];
        // Build IATA↔ICAO maps where both exist
        if (iata && iata !== 'N/A' && iata.length === 3 && icao && icao !== 'N/A') {
            if (!_iataToIcaoApt[iata.toUpperCase()]) _iataToIcaoApt[iata.toUpperCase()] = icao.toUpperCase();
            if (!_icaoToIataApt[icao.toUpperCase()]) _icaoToIataApt[icao.toUpperCase()] = iata.toUpperCase();
        }
        if (local && local !== 'N/A') localCandidates.push([local.toUpperCase(), lat, lon]);
    }
    // local_code (bare FAA LID, e.g. "F70") pass -- same fix and same reasoning as
    // scripts/build-airports.js's own local_code pass (see its comment for the full story: a
    // NetJets leg into French Valley Airport had no coords anywhere in the app because
    // local_code was parsed but never indexed). Must run strictly AFTER every row's primary
    // fields have already claimed their codes above, never interleaved with that loop --
    // confirmed live the hard way there that an interleaved version let an explicitly
    // "[UNUSABLE]"-marked airstrip in Indonesia (local_code "SUS") clobber Kyle's own home
    // airport (KSUS, whose real code is also "SUS" via iata_code) purely by CSV row-order luck.
    for (const [code, lat, lon] of localCandidates) {
        if (!_aptCoords[code]) _aptCoords[code] = [lat, lon];
    }
    console.log(`Airport DB (OurAirports supplement): ${Object.keys(_aptCoords).length} total codes`);
} catch (e) {
    console.error('Could not load airports_raw.csv:', e.message);
}
// FAA NASR airport base data (data/nasr/airports.json, refreshed each 28-day cycle by
// scripts/update-nasr-airports.js): every US airport's current FAA/ICAO IDs, exact coordinates,
// and a timezone computed from them. Authoritative for US airports -- airports.dat is unmaintained
// and has no small fields (E38, 27K), OurAirports has no timezones. ICAO IDs are US-unique, so they
// always win; a bare FAA ID only fills an empty slot or replaces the same airport (<50 km) --
// never a different one abroad sharing the letters (CQF = Calais, HND = Tokyo).
try {
    const nasr = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'nasr', 'airports.json'), 'utf8'));
    const km = (a, b) => Math.hypot(a[0] - b[0], (a[1] - b[1]) * Math.cos(a[0] * Math.PI / 180)) * 111;
    let n = 0;
    for (const a of nasr.airports) {
        const ll = [a.lat, a.lon];
        if (a.icao) { _aptCoords[a.icao] = ll; if (a.tz) _aptTimezone[a.icao] = a.tz; }
        const existing = _aptCoords[a.faa];
        if (!existing || km(existing, ll) < 50) {
            _aptCoords[a.faa] = ll;
            if (a.tz) _aptTimezone[a.faa] = a.tz;
            if (a.icao) { _icaoToIataApt[a.icao] = _icaoToIataApt[a.icao] || a.faa; _iataToIcaoApt[a.faa] = _iataToIcaoApt[a.faa] || a.icao; }
        }
        n++;
    }
    console.log(`Airport DB (FAA NASR cycle ${nasr.cycle}): ${n} US airports`);
} catch (e) {
    console.error('Could not load data/nasr/airports.json:', e.message);
}
// Renamed airports newer than the bundled data: new code -> old code, copied onto the new one.
// KPBI (Palm Beach Intl) became KDJT -- EJA492 filed out of it on 11/3 with no coords/timezone.
const _AIRPORT_RENAMES = { DJT: 'PBI', KDJT: 'KPBI' };
for (const [neu, old] of Object.entries(_AIRPORT_RENAMES)) {
    if (!_aptCoords[neu] && _aptCoords[old]) _aptCoords[neu] = _aptCoords[old];
    if (!_aptTimezone[neu] && _aptTimezone[old]) _aptTimezone[neu] = _aptTimezone[old];
}

function iataToIcaoAirport(iata) {
    if (!iata) return null;
    const up = iata.toUpperCase();
    return _iataToIcaoApt[up] || (up.length === 3 ? 'K' + up : up);
}
function icaoToIataAirport(icao) {
    if (!icao) return null;
    const up = icao.toUpperCase();
    if (_icaoToIataApt[up]) return _icaoToIataApt[up];
    if (up.length === 4 && up.startsWith('K')) return up.slice(1); // US heuristic
    return up;
}

// Shared with _pollNetjetsLegCreation()'s own local norm3 -- extracted so a human's manual edit
// can be normalized the same way the auto-poller's own leg matching is. Confirmed real bug: a
// human-corrected segment stored "KBKV" (4-letter) while the poller always normalizes to "BKV"
// (3-letter), so _findExistingNetjetsLeg() never recognized the two as the same airport and kept
// creating fresh duplicate legs for a leg a human had already fixed.
// Stripping the K is only safe when the 3-letter code means the same airport. KCQF (Fairhope AL)
// -> "CQF" is Calais's IATA code; KBKV (Brooksville FL) -> "BKV" is in China. Back-to-back days
// of wrong timezones/coordinates (BKV on 11/2, CQF's 593-minute estimate on 11/3) came from that,
// so a colliding code keeps its K. Applies to bare 3-letter input too (TFMS's depArpt is the FAA
// code without the K). A blanket "prefer K" lookup was rejected: HND, PVG, DUB, PUJ and GCM all
// have US K-code namesakes, and airline pilots fly those.
function _kCodeCollides(c3) {
    const k = _aptCoords['K' + c3], bare = _aptCoords[c3];
    if (!k || !bare) return false;
    const dLat = k[0] - bare[0], dLon = (k[1] - bare[1]) * Math.cos(k[0] * Math.PI / 180);
    return Math.sqrt(dLat * dLat + dLon * dLon) * 111 > 50; // km, approx
}
function norm3Airport(a) {
    if (!a) return null;
    const raw = String(a).toUpperCase().trim();
    if (/^[A-Z0-9]{3}$/.test(raw)) return _kCodeCollides(raw) ? 'K' + raw : raw;
    if (/^K[A-Z0-9]{3}$/.test(raw)) { const bare = raw.slice(1); return _kCodeCollides(bare) ? raw : bare; }
    return icaoToIataAirport(raw) || raw;
}
// One key per real airport across code systems: an airline schedule's SCE is the feeds' KUNV/UNV
// (State College). Comparing origins as text threw away every feed answer for Drew's GJS4509
// SCE->ORD, so it read "departure due" in the air. Only for comparing; stored codes stay as the
// schedule has them, since the schedule feed writes them back on every sync.
function aptKey(a) {
    if (!a) return null;
    const raw = String(a).toUpperCase().trim();
    return norm3Airport(/^[A-Z0-9]{3}$/.test(raw) ? (_iataToIcaoApt[raw] || raw) : raw);
}
// True when either older rule (K stripped, or norm3Airport) or the airport key says so: it only ever
// adds matches to what each call site already accepted.
function sameAirport(a, b) {
    if (!a || !b) return false;
    const stripK = x => String(x).toUpperCase().trim().replace(/^K/, '');
    return stripK(a) === stripK(b) || norm3Airport(a) === norm3Airport(b) || aptKey(a) === aptKey(b);
}

module.exports = {
    _aptCoords, _aptTimezone, _iataToIcaoApt, _icaoToIataApt, _aptRegion, _AIRPORT_RENAMES,
    iataToIcaoAirport, icaoToIataAirport, _kCodeCollides, norm3Airport, aptKey, sameAirport,
};
