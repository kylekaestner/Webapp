// Fake demo crew for /demo: no real crew data. Five pilots: four airline pilots (a major, a
// second major with red-eyes, Southwest, a regional) and a NetJets pilot, whose tours work
// differently from airline trips and are the part most worth showing.
//
// Each pilot repeats a fixed cycle of trips and days off, counted from a fixed EPOCH, so the
// schedule stays the same from one visit to the next and never goes stale: every request
// builds the window from a week before last month to a week after next month (wide enough
// that the server's and the visitor's "today" can disagree near a month boundary).
//
// Days off are just days with nothing on them, like every real airline schedule. 'hard'/'soft'
// off-day segments are Schedaero-only types and never appear here.
//
// The trips are invented. They're modeled on how each operation's real exports look (legs a
// day, report times, red-eyes, reserve blocks, what the tail field holds), but no flight
// number, routing or date comes from a real schedule.
//
// Times follow the real data: local airport time, no zone. Arrival times are worked out from
// the departure time, the block time and both airports' time zones, so overnight and
// date-line legs land on the right local day.

const EPOCH = '2026-01-05';

// Local testing only: shift the demo clock (ms) to a chosen moment. lib/demo-live.js uses it too.
const CLOCK_SHIFT = parseInt(process.env.DEMO_CLOCK_SHIFT_MS, 10) || 0;
const demoNow = () => new Date(Date.now() + CLOCK_SHIFT);

// NetJets legs show up about a day ahead, so a real NetJets pilot never sees the rest of a tour.
// The demo pilot has legs from two weeks back through tomorrow; later tour days have none and
// read ON TOUR.
const NETJETS_PAST_DAYS = 14, NETJETS_AHEAD_DAYS = 1;

const TZ = {
    ORD: 'America/Chicago', MDW: 'America/Chicago', STL: 'America/Chicago', DFW: 'America/Chicago',
    DAL: 'America/Chicago', IAH: 'America/Chicago', HOU: 'America/Chicago', AUS: 'America/Chicago',
    MSP: 'America/Chicago', DSM: 'America/Chicago', MSY: 'America/Chicago', BNA: 'America/Chicago',
    MSN: 'America/Chicago', LIT: 'America/Chicago', MOB: 'America/Chicago',
    ATL: 'America/New_York', JFK: 'America/New_York', LGA: 'America/New_York', EWR: 'America/New_York',
    BOS: 'America/New_York', DCA: 'America/New_York', MIA: 'America/New_York', MCO: 'America/New_York',
    RSW: 'America/New_York', PBI: 'America/New_York', TEB: 'America/New_York', HPN: 'America/New_York',
    PIT: 'America/New_York', CMH: 'America/New_York', RDU: 'America/New_York', DTW: 'America/Detroit',
    GRR: 'America/Detroit', IND: 'America/Indiana/Indianapolis', CVG: 'America/New_York',
    ROC: 'America/New_York',
    DEN: 'America/Denver', SLC: 'America/Denver', COS: 'America/Denver', BZN: 'America/Denver',
    JAC: 'America/Boise', ASE: 'America/Denver', SUN: 'America/Boise', BOI: 'America/Boise',
    PHX: 'America/Phoenix', SDL: 'America/Phoenix',
    LAX: 'America/Los_Angeles', SFO: 'America/Los_Angeles', SEA: 'America/Los_Angeles',
    LAS: 'America/Los_Angeles', SAN: 'America/Los_Angeles', OAK: 'America/Los_Angeles',
    SMF: 'America/Los_Angeles', BUR: 'America/Los_Angeles', PDX: 'America/Los_Angeles',
    VNY: 'America/Los_Angeles',
    PHL: 'America/New_York', CLT: 'America/New_York', BWI: 'America/New_York', TPA: 'America/New_York',
    SAV: 'America/New_York', RIC: 'America/New_York', IAD: 'America/New_York', SYR: 'America/New_York',
    BUF: 'America/New_York', PWM: 'America/New_York', ALB: 'America/New_York', PDK: 'America/New_York',
    KHXD: 'America/New_York', MVY: 'America/New_York', APF: 'America/New_York',
    SAT: 'America/Chicago', MCI: 'America/Chicago', CID: 'America/Chicago', SHV: 'America/Chicago',
    MFE: 'America/Chicago', CRP: 'America/Chicago',
    ELP: 'America/Denver', ABQ: 'America/Denver', MSO: 'America/Denver',
    SJC: 'America/Los_Angeles', RNO: 'America/Los_Angeles', SBA: 'America/Los_Angeles',
    ANC: 'America/Anchorage', CUN: 'America/Cancun', MBJ: 'America/Jamaica',
    LHR: 'Europe/London', GRU: 'America/Sao_Paulo', SCL: 'America/Santiago', ICN: 'Asia/Seoul',
};

// ── The crew ─────────────────────────────────────────────────────────────────
// parser_type / airline_code are the real values each operation uses, so per-airline behavior
// (NetJets "ON TOUR" days, tail display, callsigns) works in the demo too.
const DEMO_PILOTS = {
    blake:  { pilot_key: 'blake',  name: 'Blake Monroe',  base: 'BNA', home_airport: 'BNA', role: 'NetJets · BNA',     parser_type: 'manual_netjets',   airline_code: 'EJA', color: '#3b82f6' },
    morgan: { pilot_key: 'morgan', name: 'Morgan Tate',   base: 'ATL', home_airport: 'ATL', role: 'Delta · ATL',       parser_type: 'ics_delta_micrew', airline_code: 'DAL', color: '#2dd4bf' },
    jordan: { pilot_key: 'jordan', name: 'Jordan Ellis',  base: 'PHL', home_airport: 'PHL', role: 'American · PHL',    parser_type: 'ics_american',     airline_code: 'AAL', color: '#f472b6' },
    casey:  { pilot_key: 'casey',  name: 'Casey Walsh',   base: 'DAL', home_airport: 'DAL', role: 'Southwest · DAL',   parser_type: 'ics_southwest',    airline_code: 'SWA', color: '#f97316' },
    riley:  { pilot_key: 'riley',  name: 'Riley Brooks',  base: 'SLC', home_airport: 'BOI', role: 'SkyWest · SLC',     parser_type: 'vcs_skywest',      airline_code: 'SKW', color: '#a3e635' },
};

// NetJets: a 7-on/7-off line. Tours are worked out from this the same way the app does it, so
// the demo's tours and its "ON TOUR" days always agree.
const NETJETS_ROTATION = { effective_from: '2026-01-01', anchor_date: '2021-12-30', days_on: 7, days_off: 7 };
const NETJETS_TAILS = ['512', '341', '627', '458'];

// ── Time helpers ─────────────────────────────────────────────────────────────
const _fmts = {};
function _fmt(tz) {
    return _fmts[tz] || (_fmts[tz] = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }));
}
function _parts(ms, tz) {
    const p = {};
    for (const x of _fmt(tz).formatToParts(new Date(ms))) p[x.type] = x.value;
    return p;
}
function _offsetMs(ms, tz) {
    const p = _parts(ms, tz);
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - Math.floor(ms / 60000) * 60000;
}
function _tz(apt) {
    const tz = TZ[apt];
    if (!tz) throw new Error(`demo-data: no time zone for ${apt}`);
    return tz;
}
// 'YYYY-MM-DD' + 'HH:MM' at an airport -> UTC ms
function localToMs(date, hhmm, apt) {
    const tz = _tz(apt);
    const guess = Date.parse(`${date}T${hhmm}:00Z`);
    let ms = guess - _offsetMs(guess, tz);
    ms = guess - _offsetMs(ms, tz);
    return ms;
}
// UTC ms -> 'YYYY-MM-DDTHH:MM:00' local at an airport
function msToLocal(ms, apt) {
    const p = _parts(ms, _tz(apt));
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00`;
}
function addDays(date, n) {
    const d = new Date(date + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
}
function daysBetween(a, b) {
    return Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 86400000);
}

// ── Schedule shapes ──────────────────────────────────────────────────────────
// A leg: [day of trip, from, to, local departure 'HH:MM', block minutes, flight number, opts]
// opts: dh (deadhead), commute (a ride to/from base on another airline, the way the app stores
// a commute: trip 'COMMUTE', added by hand).
const trip = (days, legs) => ({ kind: 'trip', days, legs });
const off = (days) => ({ kind: 'off', days });
const reserve = (days, from, to) => ({ kind: 'reserve', days, from, to });
// Shown only on every `every`-th pass through the cycle, starting with pass `at`; plain days
// off otherwise, so a week of vacation doesn't come round every month.
const vacation = (days, every, at) => ({ kind: 'vacation', days, every, at });
const training = (days, every, at) => ({ kind: 'training', days, every, at });

// Every airline cycle is 14 days, the same as the NetJets 7-on/7-off line, so the crew's
// pattern repeats every two weeks. The phases are picked (by trying every combination) so at
// least two of the five pilots fly every day, which keeps the demo map from sitting empty.
const CYCLES = {
    // Delta (MiCrew): the tail field carries the aircraft type, the way MiCrew reports it.
    // A red-eye home, an island turn, vacation days.
    morgan: { phase: 5, tails: ['321', '320', '3N1', '319'], trip: 'A', cycle: [
        trip(3, [
            [0, 'ATL', 'BNA', '10:30', 75, 'DL1406'],
            [0, 'BNA', 'ATL', '12:20', 70, 'DL1407'],
            [0, 'ATL', 'AUS', '17:40', 150, 'DL2958'],
            [1, 'AUS', 'MSP', '10:50', 175, 'DL0817'],
            [1, 'MSP', 'SFO', '17:20', 260, 'DL0926'],
            [2, 'SFO', 'ATL', '22:50', 275, 'DL0473'],
        ]),
        off(2),
        trip(1, [
            [0, 'ATL', 'MBJ', '09:45', 125, 'DL1967'],
            [0, 'MBJ', 'ATL', '13:40', 135, 'DL1968'],
        ]),
        off(2),
        trip(2, [
            [0, 'ATL', 'RIC', '13:50', 100, 'DL2203'],
            [0, 'RIC', 'ATL', '16:20', 110, 'DL2204'],
            [0, 'ATL', 'DEN', '20:15', 200, 'DL1149'],
            [1, 'DEN', 'ATL', '13:05', 185, 'DL1150'],
        ]),
        off(2), vacation(2, 3, 2),
    ] },
    // American (MobileCCI): PHL narrowbody lines, three-day trips that often end on a red-eye.
    // MobileCCI gives no tail.
    jordan: { phase: 6, tails: null, trip: '1', cycle: [
        trip(3, [
            [0, 'PHL', 'SAN', '09:30', 345, 'AA1902'],
            [0, 'SAN', 'ORD', '15:10', 235, 'AA2477'],
            [1, 'ORD', 'AUS', '09:50', 160, 'AA1015'],
            [1, 'AUS', 'ORD', '13:20', 165, 'AA1016'],
            [1, 'ORD', 'SLC', '18:00', 210, 'AA2650'],
            [2, 'SLC', 'PHL', '22:40', 260, 'AA0544'],
        ]),
        off(3),
        trip(3, [
            [0, 'PHL', 'MCO', '08:10', 160, 'AA2066'],
            [0, 'MCO', 'PHL', '11:50', 150, 'AA2067'],
            [0, 'PHL', 'DFW', '15:30', 225, 'AA1733'],
            [1, 'DFW', 'RDU', '08:20', 150, 'AA2931'],
            [1, 'RDU', 'PHX', '13:40', 290, 'AA0867'],
            [2, 'PHX', 'PHL', '22:15', 270, 'AA0699'],
        ]),
        off(5),
    ] },
    // Southwest (CrewHub): DAL base, pairings of 2-5 legs a day. No tail.
    casey: { phase: 9, tails: null, trip: 'DA', cycle: [
        trip(3, [
            [0, 'DAL', 'ATL', '07:05', 125, 'WN1309'],
            [0, 'ATL', 'BWI', '10:20', 120, 'WN2716'],
            [1, 'BWI', 'TPA', '06:15', 150, 'WN0452'],
            [1, 'TPA', 'SAT', '10:05', 170, 'WN3388'],
            [1, 'SAT', 'ELP', '14:00', 85, 'WN1871'],
            [2, 'ELP', 'DAL', '07:10', 100, 'WN0627'],
        ]),
        off(3),
        trip(4, [
            [0, 'DAL', 'SAN', '06:20', 185, 'WN0915'],
            [0, 'SAN', 'SJC', '09:10', 80, 'WN2042'],
            [0, 'SJC', 'BOI', '11:20', 105, 'WN1555'],
            [1, 'BOI', 'OAK', '06:40', 95, 'WN0233'],
            [1, 'OAK', 'PHX', '08:55', 110, 'WN1817'],
            [1, 'PHX', 'MCI', '12:30', 150, 'WN2604'],
            [2, 'MCI', 'DEN', '06:30', 115, 'WN0390'],
            [2, 'DEN', 'ABQ', '09:00', 75, 'WN1129'],
            [2, 'ABQ', 'HOU', '11:40', 120, 'WN2470'],
            [2, 'HOU', 'MSY', '15:10', 70, 'WN0718'],
            [3, 'MSY', 'DAL', '07:15', 90, 'WN1046'],
        ]),
        off(4),
    ] },
    // SkyWest (VCS export): flies as United/Delta/Alaska, so the export shows the bare marketed
    // number and the registration. Two-day trips and blocks of reserve; commutes BOI-SLC.
    riley: { phase: 5, tails: ['N441SY', 'N607UX', 'N289SY', 'N751SK'], trip: 'U62', cycle: [
        reserve(4, '08:00', '20:00'),
        off(2),
        trip(2, [
            [0, 'BOI', 'SLC', '05:50', 70, 'DL3601', { commute: true }],
            [0, 'SLC', 'RNO', '08:40', 90, '3944'],
            [0, 'RNO', 'SLC', '10:50', 85, '3945'],
            [0, 'SLC', 'MSO', '14:10', 80, '4161'],
            [1, 'MSO', 'SLC', '07:00', 80, '4162'],
            [1, 'SLC', 'BOI', '13:30', 70, 'DL3624', { commute: true }],
        ]),
        off(2),
        trip(2, [
            [0, 'BOI', 'SLC', '05:50', 70, 'DL3601', { commute: true }],
            [0, 'SLC', 'SJC', '09:10', 120, '5206'],
            [0, 'SJC', 'SLC', '12:05', 110, '5207'],
            [0, 'SLC', 'SUN', '16:00', 60, '4017'],
            [1, 'SUN', 'SLC', '07:00', 60, '4018'],
            [1, 'SLC', 'DEN', '09:30', 95, '5470'],
            [1, 'DEN', 'SLC', '12:20', 100, '5471'],
            [1, 'SLC', 'BOI', '15:20', 70, 'DL3628', { commute: true }],
        ]),
        off(2),
    ] },
};

// NetJets tour: by tour day. Tours run 2-4 short legs a day, often into small airports, with
// an airline commute at each end; some days have no flying (still on tour: "ON TOUR").
const NETJETS_TOUR = [
    [[0, 'BNA', 'ATL', '07:00', 70, 'DL1520', { commute: true }], [0, 'PDK', 'KHXD', '13:00', 70], [0, 'KHXD', 'TEB', '15:45', 120]],
    [[1, 'TEB', 'MVY', '09:00', 60], [1, 'MVY', 'HPN', '11:20', 55], [1, 'HPN', 'PBI', '15:00', 155]],
    [[2, 'PBI', 'APF', '10:00', 50], [2, 'APF', 'MSY', '13:00', 120]],
    [],
    [[4, 'MSY', 'JAC', '08:00', 210], [4, 'JAC', 'SUN', '11:30', 60], [4, 'SUN', 'VNY', '14:00', 120]],
    [[5, 'VNY', 'SBA', '09:15', 35], [5, 'SBA', 'SJC', '11:30', 50], [5, 'SJC', 'MDW', '14:15', 240]],
    [[6, 'MDW', 'BNA', '13:00', 95, 'WN2290', { commute: true }]],
];

// ── Building the window ──────────────────────────────────────────────────────
function demoWindow(now = new Date()) {
    const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, 1));
    const last = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 0));
    return { start: addDays(first.toISOString().slice(0, 10), -7), end: addDays(last.toISOString().slice(0, 10), 7) };
}

function buildDemoSegments(now = demoNow()) {
    const { start, end } = demoWindow(now);
    const out = {};
    let id = 1000;

    const flightSeg = (pilotIdx, tripDay, leg, tail, tripCode) => {
        const [, dep, arr, hhmm, blk, fn, opts = {}] = leg;
        const depMs = localToMs(tripDay, hhmm, dep);
        const commute = !!opts.commute;
        return {
            id: ++id, pilot_id: pilotIdx, type: 'flight',
            departure_time: msToLocal(depMs, dep),
            arrival_time: msToLocal(depMs + blk * 60000, arr),
            departure_airport: dep, arrival_airport: arr,
            flight_number: fn || null,
            tail: commute ? null : tail,
            trip: commute ? 'COMMUTE' : tripCode,
            is_dh: opts.dh ? 1 : 0,
            is_manual: commute ? 1 : 0,
            block_minutes: blk,
        };
    };
    const daySeg = (pilotIdx, type, date) => ({
        id: ++id, pilot_id: pilotIdx, type,
        departure_time: `${date}T00:00:00`, arrival_time: null,
        departure_airport: null, arrival_airport: null,
        flight_number: null, tail: null, trip: null, is_dh: 0, is_manual: 0, block_minutes: null,
    });

    Object.keys(DEMO_PILOTS).forEach((key, i) => {
        const pilotIdx = i + 1;
        const p = DEMO_PILOTS[key];
        const segs = [];

        if (key === 'blake') {
            const period = NETJETS_ROTATION.days_on + NETJETS_ROTATION.days_off;
            for (let d = start; d <= end; d = addDays(d, 1)) {
                const since = daysBetween(NETJETS_ROTATION.anchor_date, d);
                const pos = ((since % period) + period) % period;
                if (pos !== 0) continue; // build each tour from its first day
                const tour = Math.floor(since / period);
                const tail = NETJETS_TAILS[((tour % NETJETS_TAILS.length) + NETJETS_TAILS.length) % NETJETS_TAILS.length];
                for (const dayLegs of NETJETS_TOUR) {
                    for (const leg of dayLegs) {
                        const s = flightSeg(pilotIdx, addDays(d, leg[0]), leg, tail, null);
                        if (!leg[6]?.commute) s.flight_number = null; // NetJets flies on the tail's EJA callsign
                        segs.push(s);
                    }
                }
            }
            const today = msToLocal(now.getTime(), p.base).slice(0, 10);
            const from = addDays(today, -NETJETS_PAST_DAYS), to = addDays(today, NETJETS_AHEAD_DAYS);
            out[key] = segs.filter(s => s.departure_time.slice(0, 10) >= from && s.departure_time.slice(0, 10) <= to);
            return;
        }

        const spec = CYCLES[key];
        const len = spec.cycle.reduce((n, b) => n + b.days, 0);
        const firstPass = Math.floor((daysBetween(EPOCH, start) - spec.phase) / len) - 1;
        const lastPass = Math.ceil((daysBetween(EPOCH, end) - spec.phase) / len) + 1;
        for (let k = firstPass; k <= lastPass; k++) {
            let day = addDays(EPOCH, spec.phase + k * len);
            const tail = spec.tails ? spec.tails[((k % spec.tails.length) + spec.tails.length) % spec.tails.length] : null;
            let tripN = 0;
            for (const b of spec.cycle) {
                if (b.kind === 'trip') {
                    const tripCode = spec.trip == null ? null : `${spec.trip}${String(4000 + ((k * 7 + tripN++ * 3) % 900 + 900) % 900).padStart(4, '0')}`;
                    for (const leg of b.legs) segs.push(flightSeg(pilotIdx, addDays(day, leg[0]), leg, tail, tripCode));
                } else if (b.kind === 'reserve') {
                    for (let n = 0; n < b.days; n++) {
                        const d = addDays(day, n);
                        segs.push({
                            id: ++id, pilot_id: pilotIdx, type: 'reserve',
                            departure_time: `${d}T${b.from}:00`, arrival_time: `${d}T${b.to}:00`,
                            departure_airport: p.base, arrival_airport: p.base,
                            flight_number: null, tail: null, trip: null, is_dh: 0, is_manual: 0, block_minutes: null,
                        });
                    }
                } else if ((b.kind === 'vacation' || b.kind === 'training') && (((k % b.every) + b.every) % b.every) === b.at) {
                    for (let n = 0; n < b.days; n++) segs.push(daySeg(pilotIdx, b.kind, addDays(day, n)));
                }
                day = addDays(day, b.days);
            }
        }
        out[key] = segs.filter(s => s.departure_time.slice(0, 10) >= start && s.departure_time.slice(0, 10) <= end);
    });
    return out;
}

// What the demo pilot API adds beyond the pilot row, matching the real /api/pilots/:key reply.
function demoPilotExtras(key, segments) {
    if (key !== 'blake') return {};
    const period = NETJETS_ROTATION.days_on + NETJETS_ROTATION.days_off;
    const tourTails = [];
    const seen = new Set();
    for (const s of segments) {
        if (s.trip === 'COMMUTE' || !s.tail) continue;
        const d = s.departure_time.slice(0, 10);
        const since = daysBetween(NETJETS_ROTATION.anchor_date, d);
        const startDate = addDays(d, -(((since % period) + period) % period));
        if (seen.has(startDate)) continue;
        seen.add(startDate);
        tourTails.push({ tour_start_date: startDate, tail: s.tail, start_airport: s.departure_airport, last_leg_id: null, next_tail: null });
    }
    return { rotation_history: [NETJETS_ROTATION], tour_tails: tourTails };
}

module.exports = { DEMO_PILOTS, buildDemoSegments, demoPilotExtras, localToMs, demoNow, _demoTz: TZ };
