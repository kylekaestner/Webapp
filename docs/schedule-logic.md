# CrewSync: Schedule logic

Current behavior only. Past bugs and why things were built this way: `CLAUDE_HISTORY.md`.

## Crossings pipeline (`computeOverlap`)

**Step 1 — `buildGroundPeriods(segments, homeBase, homeCity)`**

Emits `{ airport, start, end, ... }` windows. Key parameters:
- `homeBase` = `data.base` (airline domicile) — arrival here is skipped for commuters (base ≠ home city), who get the separate commute-home branch below instead. Non-commuters fall through to the homeCity branch (`if (home && arr === home && homeC !== home) return`).
- `homeCity` = `data.home_airport || PILOT_HOME[key]` — has special branch.

**Pre-departure period logic (`recentArr` / `useRecentArr`):** finds the most recent arrival at the departure airport; for home base only valid within 24h; for other airports only valid if the pilot hasn't flown from elsewhere since (a departure from elsewhere means they went home and came back — use a fresh 2h window instead). Prevents month-long pre-departure periods when a pilot returns to the same airport weeks later.

**Commuter arriving at base (`commuteStart`/`commuteEnd`):** a commuter (base ≠ home city) is assumed home starting 3 hours after landing at base, until their next departure from either home or base, capped at 7 days if neither is logged. Two base arrivals close together merge into one period instead of two overlapping ones.

**Arrival period logic (`nextFromArr`, non-commuter / non-home-city arrival):**
- Uses `allDeps` (all segment types, including `trip==='PERSONAL'`) so logged commutes/personal flights terminate ground periods immediately.
- If `nextFromArr` is >2 days away, checks `wentHome`: if the pilot flew from any other airport during the gap, caps the ground period at arrival+8h. Otherwise it runs uncapped to `nextFromArr`.
- No later flight logged at all → pilot assumed to stay at that last arrival airport until one is (7-day sanity bound only).
- The home-city arrival branch uses this same no-cap logic (checking both `nextFromArr` and `nextFromBase`, whichever is sooner), not the 8h cap — that only applies in the generic non-home-city branch's `wentHome` case.

**Reserve windows ARE included** — each `type='reserve'` segment is injected directly as its own ground period at the reserve airport.

**Step 2 — cross pilot pairs.** `airportsNear(a, b)`: metro groups first, then haversine ≤50mi. Both pilots at their own homes → skip (line ~4173).

**Step 3 — `classifyOverlap()`**

| Type | Label | Tier | Condition |
|---|---|---|---|
| `SAME_FLIGHT` | Same Flight | 1 | Same flight number on arrival |
| `HOME_VISIT` | Home Turf | 1 | Visitor at other pilot's home metro AND visitor has ≥5h layover |
| `METRO` | City Meetup | 1 | Same metro, both have ≥5h |
| `METRO` | Same Metro | 3 | Same metro, one just transiting |
| `NEARBY` | Nearby | 3 | Haversine-only match |
| `PASSING_THROUGH` | Passing Through | 1 | Same airport, one is connecting |
| `LAYOVER` | Overnight | 1 | Same airport, both have time, spans night or ≥5h |
| `MEETUP` | Meetup | 1 | Same airport, direct overlap |

Tier 1-2 → primary cards; tier 3 → compact "Also Nearby" rows. `adjustedPeriod()` shifts times for UTC-storing pilots (Schedaero/Kyle) to match airport local time before overlap comparisons.

**Perf — full history is the trap.** A pilot's segments span their whole history and this runs at startup in the background, blocking taps. `buildGroundPeriods()` works out dates/airports once up front (`tMs()`, `depTimes`, `depApts`, `latestArrAt`, memoized `baseAt()`); doing it per scan cost 2.6s on a phone. The pair loop checks time before distance and skips pairs where both periods ended over 2 days ago, since ended crossings are dropped anyway.

**Perf note — don't remove the paint-yield.** Both `computeOverlap()`/`computeOffDays()` do `await new Promise(r => setTimeout(r, 0))` right after setting the spinner HTML, forcing a real paint before the heavy pipeline runs. Removing this makes the Overlap view feel like it hangs (history: `CLAUDE_HISTORY.md § Crossings pipeline`).

## Built-in logic reference

This section documents non-obvious behaviors already implemented. Check here before assuming something doesn't exist.

### Time handling — two systems coexist

**Kyle** uses UTC times (Schedaero source, strings end in `Z`). All other pilots use local airport time (no timezone suffix). `pilotUsesUtc(k)` detects which system a pilot uses by inspecting the first flight's departure_time string. `flightUTCTime(isoStr, airportCode)` converts any time string to a real UTC Date (use for cross-pilot comparisons — never compare raw `new Date(localString)` across pilots). `flightLocalDate(isoStr, airportCode)` extracts the local calendar date (YYYY-MM-DD) at the airport. `adjustedPeriod(k, p)` shifts a ground period's start/end by the browser-TZ/airport-TZ difference so UTC comparisons between pilots stay consistent.

**Never build an `Intl.DateTimeFormat` in a loop**: very slow, worst on iPhone. `_tzOffsetFmts`/`_tzDateFmts` hold one per zone, and `localTimeToUTC()` memoizes results (`_utcMemo`, returns a new Date each time).

**Local → UTC conversion** (`localTimeToUTC()` app, `localTZToUTC()` server): the DST rules come from the runtime's IANA database via `Intl`, never hand-coded. Both converters take a second pass, reading the offset at the corrected instant. A single pass read it a few hours from the real moment, so on a DST-change day a time shortly after the switch came out an hour off. Times inside the switch itself are inherently ambiguous (fall) or don't exist (spring).

**ADS-B fallback sources**: `api.adsb.lol` and `opendata.adsb.fi` (same readsb v2 format, no key). `api.airplanes.live` was dropped because it 403s every request until a project registers by email.

### "Here Now" / pilot location pins (`_pilotHereNow`)

One function, `_pilotHereNow(pilotKey, now, segs, isActive)` in frontend/src/maps/day-map.js, places every here-now pin: the day map's crew pins and the Route Map's single-pilot pin. Until 12/6 the Route Map had its own older copy, which sent anyone home 36h after their last landing: James at NetJets training in CMH showed ISP there and CMH on the day map. It returns `{ airborne: true }`, `{ code, label }` or null. `segs` defaults to `_hereNowSegs(pilotKey)` (pilotsCache, cancelled legs dropped, camelCase). `isDone` counts a leg landed before its scheduled arrival: the day map passes `_legState() === 'completed'` and the Route Map passes `_confirmedParked`, so the pin moves on touchdown. Logan's SKW6315 sat at LAX until the 05:36Z schedule after landing at TUS at 05:16Z. `isActive` is the in-the-air test: the day map passes its `_legState` check (it needs that render's live evidence), and the default is `isFlightStillActive()`. The Route Map keeps its own airborne branch (a dot at the departure airport until ADS-B takes over).

Priority order (numbered comments `// ── N. ──` in `_pilotHereNow()`):
1. **Live ADS-B / SWIM / STDDS** — `_legState(...).state === 'active'` for any of the day's flights → in-air, skip everything below.
2. **Active reserve period** — shown at the reserve airport, *unless* a completed flight to a different, non-reserve airport landed after the reserve began (`wentHomeDuringReserve`).
3. **Reserve ended recently (≤36h ago)** — if the next work segment from that airport departs within 30h, stay anchored there; otherwise fall through.
4. **Active manually-entered `away` segment** — trusted as authoritative (corporate multi-day trips).
5. **Infer from flight + reserve history** — `lastArrival`/`lastArrUTC` starts from the last completed flight's arrival, but a reserve shift that *ended* more recently overrides it (a reserve shift is always sat at base, so it's just as valid an anchor).
5b. **Trip not yet started** — no completed flights at all; if a work flight departs within 24h, show at its departure airport.
6. **Commute prediction** (`isCommuter = atBase && !atHome`) — once `commuteWindowPassed` (local date rolled over, or ≥3h since arrival), shows `Home`; before that, `Heading home` still at the base airport. A non-commuter with no later flight logged just stays `Overnight` at their last arrival indefinitely (the "stay until next logged flight" rule from Crossings above).

**Mid-trip "quick turn" at base** is measured from the pilot's last arrival time, not from "now": if the last arrival was at a non-home airport and the pilot's very next flight leaves from there, and (not at base, OR the total ground time between that arrival and the next departure is under 18h), they're shown still there (`Layover` same local day, else `Overnight`) rather than sent home.

**A layover needs the pilot's next leg to leave that airport.** `getNextLegFrom()` (grid, list, day detail, tooltips) and the here-now pin both look at the very next leg, so a later departure from the same airport with other flying in between is not a layover.

**A base change doesn't move a trip already out.** `pilotBaseAt(pilotKey, when)` and `isHomeOrBaseAt()` apply `baseAt()`'s rule outside `buildGroundPeriods`: a trip keeps the base it left from. Layover labels and the here-now pin judge an arrival this way, so a commuter who finishes the old base's last trip after the change still commutes home. Plain `isHomeOrBase()` means today's base.

**`completedFlights` guard**: both `renderMap` and `renderDayMap` require `departureTimeUTC <= now` in addition to `arrivalTimeUTC <= now` before counting a flight as completed, so a flight whose stored arrival is earlier than its departure can never read as completed before it leaves.

**Date-line flights.** A local arrival date can be one day before the departure date (AKL 00:30 Tue → HNL 10:30 Mon, SYD→LAX, SIN→SFO) or two days after (LAX 22:30 Mon → SYD 06:30 Wed, SFO→SIN). Add Flight's `inferArrDate` picks the arrival date from day-before to two-days-after that gives the first arrival after departure (UTC through both airports' zones), and labels it "(day before)" / "(next day)" / "(2 days later)". The date in between on a westbound crossing exists at neither airport but is spent in the air: `flightSkippedDates()` (time/airport-time.js) lists it, and the grid, list, Day Detail and Off Days count it as a flying day. Anything comparing a leg's two ends must go through `flightUTCTime`/`flightLocalDate`, never the raw strings. `calcBlockMins()` does that for any leg with no stored block (it used to for hand-added legs only). Checked 12/10 in headless Chrome with the browser in Chicago, Sydney and Honolulu: New Year's crossing (Dec 31 flying, January totals), US and Australian DST change days, +5:30/+5:45/−3:30 offsets and 00:00 departures all come out right. Two known limits: a departure in the repeated hour of a fall-back day (01:30) reads as the first (daylight) one, and an airport the database doesn't know falls back to the browser's own zone.

**A late leg isn't over at its scheduled arrival.** A leg with a TFMS estimated arrival still ahead (`_lateEtaFor`, see docs/live-tracking.md "A late leg stays open") isn't completed until that estimate, or until `isDone` sees it land. While its estimated departure is still ahead (`_lateEtdFor`, stored with the arrival estimate) it isn't airborne either, and it counts as the pilot's next leg, so the pin reads `Layover` at its origin. Drew's GJS4422 RIC->IAD (12/7) was due at 01:50Z and still at RIC at 05:17Z: his pin showed IAD.

**Debug endpoint:** `GET /api/pilots/:key/here-now` returns `{ location, label, step_fired, step_detail, flights }` — a **separate server-side reimplementation** of this same priority chain, not a passthrough of the client's own logic, so the two can drift out of sync — check both when debugging a wrong pin. Uses approximate UTC conversion (raw `isoStr + 'Z'`) for local-time pilots; close enough for debugging, not pixel-perfect.

Full discovery history for the two dated sub-fixes above (reserve fold-in, quick-turn measurement point): `CLAUDE_HISTORY.md § "Here Now" / pilot location pins`.

### `inferAwayLayovers()` — synthetic away events

Runs during `loadPilot()`. Walks all `type='flight'` segments (excluding `trip='PERSONAL'`). Between consecutive flights, if the arrival airport is not the pilot's airline base, not their home airport, and spans a midnight boundary — inserts synthetic `{ type: 'away', arrivalAirport }` events for each day of the layover. These drive calendar "away" coloring but are **not** stored in the DB.

### Off Days detection (`computeOffDays` / `renderCommonOffSection` / `renderOffDayCalendar`)

A pilot is "off" on a date if they have **no** `flight`, `reserve`, or `ground` segments on that calendar date. A flight counts on its local departure date, plus the in-between date of a westbound date-line crossing; layover days away from base count as off. `trip='PERSONAL'` flights are excluded from the "working" set. Kyle's `type='hard'` and `type='vacation'` segments are both confirmed off days. Reserve windows mark every day in the window as "working" (local airport date, so UTC Kyle doesn't mismark). A date is "common off" when all selected pilots are simultaneously off.

**"No upcoming schedule" warning**: a pilot is flagged when their schedule covers (through the end of the month of their last working day) more than 7 days less than the **median** coverage of the pilots whose schedule still reaches today. Kyle and NetJets manual-tracking pilots are never flagged and don't count toward the median. It used to compare against the single furthest date anyone had, so one pilot's far-future or mis-dated rows (Sam's Jan 1-2 legs stored as Feb-May 2027) flagged everyone.

**Off Days tab UI**: List view (default, `renderCommonOffSection()`, chronological rows grouped by date) and Calendar view (`renderOffDayCalendar()`, month grid with colored name pills per off pilot — amber cell = all selected off, green = majority off; independent month nav via `prevOffMonth`/`nextOffMonth`). State: `_offDayView`, `_offDayYear`, `_offDayMonth`, `_offDaySelected`, `_offDayFilter`.

### Auto-sync schedule (server.js)

ICS pilots (Drew, Logan, Sam, Adam) and Kyle's Schedaero sync automatically at **06:00, 14:00, 22:00 UTC** daily — a chained `setTimeout`, not cron. Schedaero keepalive pings every 20 minutes between syncs.

**A synced leg keeps its row when the feed retimes it.** Airline feeds (RosterBuster at least) replace scheduled times with actual ones once a leg flies. `_matchSyncedSegments()` (server.js, `tests/sync-match.test.js`) picks the row each event updates: exact type + departure time + origin first, else the same flight number and origin departing within 12 h, nearest first, each row once. The new times overwrite the row: the feed is the schedule, so this isn't live data overwriting it. Unmatched past flight rows with an incoming flight of the same number and origin within 12 h are leftovers from an older sync and are deleted; other past rows are history and stay.

### `buildGroundPeriods` — home city branch (`homeC`)

When a pilot arrives at their home city (distinct from their airline base): looks for the next departure from the home city (`nextFromArr`) AND the next departure from their airline base (`nextFromBase`, since a commuter flies to base before their next trip, ending the "home" window). `groundEnd` = whichever is earlier, capped at arrival+8h if neither exists. Example: Adam lands TUL → home; his next event is an LGA departure (base), found via `nextFromBase`, not a TUL departure.

### Personal/commute flight behavior

- `inferAwayLayovers`: **excluded** (`trip !== 'PERSONAL'`).
- `buildGroundPeriods` `flights` array: **included** — participates as a normal departure/arrival.
- `buildGroundPeriods` `allDeps`: **included** — terminates ground periods at layover airports.
- `computeOffDays` flying-day detection: **excluded** (`trip === 'PERSONAL'`) — doesn't make a day "working."
- `render()` calendar: rendered as its own color-coded type.

### Where the parsers live (`parsers/`)

| File | Parsers | `parser_type` |
|---|---|---|
| `parsers/ics.js` | `parseICS` (generic), `parseRosterBusterICS`, `parseDeltaMiCrewICS`, `parseAmericanICS`, `parseSouthwestICS`, `parseECrewICS` + `ECREW_IATA_ALIASES`, `parseUnitedCCSICS` | `ics`, `ics_rosterbuster`, `ics_delta_micrew`, `ics_american`, `ics_southwest`, `ics_ecrew` (Atlas), `ics_scx` (Sun Country), `ics_united` |
| `parsers/csv.js` | `parseCSV` (Republic) | `csv_republic` |
| `parsers/vcs.js` | `parseVCS_skywest` | `vcs_skywest` |
| `parsers/cc.js` | `parseCcScheduleText` (NetJets CC month, pasted or OCR'd) | `manual_netjets` |
| `parsers/time.js` | `localTZToUTC`, `_tzFormatter`, `formatICSDatetime`, `_reservesToBaseTime` (also used by server.js) | |
| `parsers/index.js` | `autoDetectParser` (parser_type `other`, or `pending` after a file it couldn't read, which is kept for admin: docs/backend-admin.md "Unread schedules"; a RosterBuster feed always goes to RosterBuster, since the generic ICS parser reads any "XXX - YYY" summary as a flight) and re-exports | |

Schedaero (`parseSchedaeroData`, `importSchedaeroEvents`) is still in server.js. Every parser is pinned by `tests/parsers.test.js`: made-up sample files in `tests/fixtures/parsers/` (never real schedules, the repo is public) with their full output in `golden.json`. After an intended parser change run `UPDATE_GOLDEN=1 npm test` and read the golden.json diff before committing. For a bigger change, also compare a few live feeds before and after (download them on the droplet into a scratch folder, never into the repo).

### RosterBuster ICS parser (`parseRosterBusterICS`, parsers/ics.js) — `parser_type: 'ics_rosterbuster'`

A flight number ending in Z after its digits (`G74519Z`) has the Z stripped, because it can't become a callsign otherwise. Drew's feed uses a consistent emoji prefix per event type in `SUMMARY`: `✈️` = flight, `➡️ (DH)` = deadhead, `🛰` = reserve (e.g. `🛰 Long Call Reserve - LCR`). RosterBuster's `DTSTART`/`DTEND` directly *are* the on-call window for reserve (unlike eCrew's `RESR`/`RAP`, which needs the window parsed out of `DESCRIPTION`). **Any future event type using a new prefix is silently dropped** (`if (!match) continue`) — if a schedule looks like it's missing days, fetch the raw feed (`GET /api/pilots/:key/ics-url`) and check for unmatched `SUMMARY` lines before assuming the data is wrong. The post-parse trip-numbering pass only applies to flights — any new non-flight event type added here must stay excluded from it (`trip` stays `null`), same as reserve already is. History: `CLAUDE_HISTORY.md § RosterBuster ICS parser`.

### Delta "MiCrew" ICS parser (`parseDeltaMiCrewICS`, parsers/ics.js) — `parser_type: 'ics_delta_micrew'`

Each `VEVENT` is an entire multi-day trip/pairing, not one leg — the real itinerary is free text inside `DESCRIPTION`:
```
Rpt- 1020 01JUL
DL673       ATL-LAX     11:15-12:53   3NE
LAYOVER   16:37/LAX
```
Parser tracks a current calendar date that advances on each `Rpt-` line and rolls forward mid-leg on a crossed midnight. Times in `DESCRIPTION` are already local to each leg's airport — no conversion needed for storage, but **`blockMinutes` still needs real timezone math** (computed via `_aptTimezone`/`localTZToUTC`, never left `null` — a naive `new Date(arr)-new Date(dep)` on two local-time strings is silently wrong whenever a leg crosses timezones). Any new local-time-based parser must do the same.

**Leg-line prefix letters** (optional, before the carrier code, mandatory whitespace in the regex so `O` can't consume an unprefixed `OO3921`'s leading letter): `D `/`DD ` = deadhead on a Delta-numbered flight; `O ` = deadhead on another operator's metal (a Delta mainline pilot can never crew a regional partner's aircraft, so any `O`-prefixed leg is necessarily DH); `I ` = parsed as a normal working flight, not DH (likely instructor/IOE marker, unconfirmed — revisit if a report says otherwise); `G 0000` = ground transport (matched by its own `GROUND_RE` before `LEG_RE`, produces `type:'ground'`). Trailing equipment/tail field is optional — `tail` falls back to `''` when absent (some international legs have nothing after the time range).

**Any unrecognized prefix or line shape silently drops that leg** (and anything depending on it, like the following layover) rather than erroring — check the raw feed and diff every leg-shaped `DESCRIPTION` line against the regex, across the pilot's entire feed history, before considering a gap fixed.

**Non-flying days**: `SUMMARY` codes (`XX`, `PVAC`, `IOE`, `20TR`, etc.) are undocumented and vary — classification goes by keyword match on the *last line* of `DESCRIPTION` instead. Only `VACATION`- and `TRAINING`/`SIMULATOR`/`OPERATING EXPERIENCE`-keyword matches produce a segment (`vacation`/`training`); everything else (including `RESERVE DAY OFF`, `SICK`, `REST` variants, `SCC`, `OK TO RETURN TO FLYING`, `P/DR`, `ADJ`, `FULL`) is deliberately skipped, letting the day default to off.

**Reserve** (`SUMMARY` exactly `LC` or `SC`) — identified by the clean code, not keyword match; `DTSTART`/`DTEND` directly *are* the on-call window. Their `TZID` follows the phone that imported the schedule, not the base, so `_reservesToBaseTime()` converts them to the base's local time. No airport given — falls back to `pilot.base` (same fallback the VCS parser's bare `RE` blocks use).

iCloud publishes these as `webcal://` — `syncPilotICS()` normalizes to `https://` before fetching. Dispatches via `AIRLINE_OPTIONS`'s `icao: 'DAL'` entry. History: `CLAUDE_HISTORY.md § Delta "MiCrew" ICS parser`.

### American Airlines "MobileCCI" ICS parser (`parseAmericanICS`, parsers/ics.js) — `parser_type: 'ics_american'`

One `VEVENT` per flight leg (simpler than Delta/RosterBuster/eCrew):
```
UID:FLT-1791211500@mobilecci
DESCRIPTION:SEQ#: 10195\nFlight#: 478\nStations: PHL→PHX\nLocal Time: ...\nUTC Time: ...
```
`DTSTART`/`DTEND` have no `Z`/`TZID` but are already local (dep-airport-local / arr-airport-local — confirmed against `DESCRIPTION`'s "Local Time" field). A `Layover-*` VEVENT type is purely informational and skipped (CrewSync computes layovers itself). Real legs identified by `UID` starting `FLT-`. `SEQ#`→`trip`, `Flight#`→flight number (prefixed `AA`, since the feed has no carrier letter), `Stations: DEP→ARR` (unicode `→`, matched loosely). `blockMinutes` computed via `_aptTimezone`/`localTZToUTC`, never `null`.

**Not seen in the one feed this was built against, so not handled — get a real example before guessing**: deadhead legs, reserve/vacation/training/sick markers, equipment/tail number. Dispatches via `icao: 'AAL'`. History: `CLAUDE_HISTORY.md § American Airlines "MobileCCI" parser`.

### Southwest Airlines "CrewHub BYO" ICS parser (`parseSouthwestICS`, parsers/ics.js) — `parser_type: 'ics_southwest'`

Like Delta's MiCrew parser (whole multi-day trip per `VEVENT`), but `LOCATION` gives the trip number directly (`Trip: DA9X`), and **every leg's time carries its own timezone abbreviation** (`CDT`/`EDT`/`MDT`/...):
```
3617 DAL 07:20 CDT   DCA 11:10 EDT
1513 DCA 11:50 EDT   MSY 13:40 CDT
```
Because a single leg can cross zones, the parser converts each endpoint to real UTC via a fixed abbreviation→offset table (no IANA lookup needed — the abbreviation already encodes DST) and compares *in UTC* to decide date rollover; stored times remain the given local `HH:MM` values. `DTSTART;VALUE=DATE`/`DTEND;VALUE=DATE` anchor the trip's start/end date directly.

**Two skip cases**: `RPRT ...` (same-airport report marker, filtered by its leading token not being purely numeric — real flight numbers are bare digits) and a blank-time equipment-swap artifact row (skipped automatically since the leg regex requires real `HH:MM` digits; a second, real row for the same flight number follows and parses fine). **Deadhead detection NOT built** — a trailing `D`/`P`/`M`/`A` letter on the duty-day summary line is attached to the whole day, not one leg, so it's ambiguous; don't guess. `GDO` ("Guaranteed Day Off") is its own single-day VEVENT with no legs, skipped entirely. `blockMinutes = Math.round((arrUTC-depUTC)/60000)` using the already-computed UTC instants. Dispatches via `icao: 'SWA'`. History: `CLAUDE_HISTORY.md § Southwest Airlines "CrewHub BYO" parser`.

### United Airlines "CCS+" ICS parser (`parseUnitedCCSICS`, parsers/ics.js) — `parser_type: 'ics_united'`

**Connecting**: there is no link to paste. In CCS+ the pilot opens Calendar → ⋯ (top right) → Calendar Sharing and sets a 15-character Calendar Password (only for sharing, not their United login). The feed is always `https://ccsplus.ual.com/calendarsyncapi/api/Calendar/GetCalendar` behind HTTP Basic: United ID (`U123456`) as user, that password as password. The forms (My Info, admin Edit User: "Set up" opens `#united-cal-modal`, frontend/src/profile/united-calendar.js; the join page: two fields in `#sched-united-section`) store it as the pilot's calendar link in the form `https://ID:PASSWORD@ccsplus.ual.com/...`, and `syncPilotICS()` turns credentials in any link into an `Authorization: Basic` header (fetch refuses them in the URL). It also sends a browser `User-Agent` with a login: United's Akamai front stalls Node's default agent from the droplet until the 15s limit ("The operation was aborted due to timeout"; curl, browsers and Node with a browser agent answer in 0.3s, a made-up agent gets 403; from a home connection Node's default worked, so a local test can't catch it). A timeout now reads "The airline's calendar server didn't answer within 15 seconds". The saved password never goes back to the browser: `GET /api/pilots/:key/ics-url` returns the link with `__saved__` as the password (`_maskIcsUrl`, routes/pilots.js), the sign-in window leaves the password box empty with dots as the placeholder (typing replaces them; Show reveals nothing), and `sync-ics` swaps the saved password back in when the placeholder comes back with the same host and ID (`_unmaskIcsUrl`; a different ID gets "Enter the calendar password again"). So the password crosses the network once, when it is typed. The Sync Schedule window shows a United pilot "Signed in as <ID>" with a Change button (the same sign-in window) instead of the raw link. A refused login (401/403) comes back as "The calendar login was refused: check the ID and calendar password" (status 400, not passed on as our own 401). The stored link is a credential, readable only by admin and the pilot (`GET /api/pilots/:key/ics-url`).

**Format** (one real feed, a new-hire in training, 2026-12-07): only absence events, one `VEVENT` per code over a date range, `DTSTART;TZID=<base tz>:...T000100` to `DTEND;TZID=...:...T235959` (inclusive), `LOCATION` = base, `SUMMARY` = code, `DESCRIPTION` = "CODE - text", `UID` = `<employee id>-<start>-<end>-...-CalendarAbsences::<n>-<text>`. Codes: `TRP` ("TRN PAID") → one `training` segment per day; `NHBT` (new-hire days between training) and `RTLV` (return from leave) → skipped, days default to off. **Not seen yet, so not built: trips.** Any event that isn't a `CalendarAbsences` one, and any unknown absence code, is skipped with a parser warning (admin panel), so the first real trip shows up there; build trip parsing from that event, don't guess. The UID carries the employee ID: never commit a real feed (the fixture uses `U000000`).

### How a pilot gets their calendar link (join page and My Info)

Two ways, set per airline by `guide` in `COMPANIES` (public/join.html). The steps show open on the schedule step, and the "?" hides them.
- **Direct from the crew app** (`guide: 'direct'`): GoJet / RosterBuster. RosterBuster hands out its own private `rb-calendars…/ical/private/…ics` link (Settings → Calendar Sync), with no Apple Calendar step.
- **Through Apple Calendar** (`guide: 'apple'`): Delta / MiCrew and Atlas, Sun Country / eCrew. The crew app sends the schedule to the iPhone's Calendar app. The pilot then makes that calendar public (Calendars → ⓘ → Public Calendar → Share Link), and the link is a `webcal://pNN-caldav.icloud.com/published/…` address. Only iCloud calendars can be public. One under "On My iPhone" has no Public Calendar switch, and the steps say so.
- **Not confirmed yet** (`guide: 'either'`): American / MobileCCI and Southwest / CrewHub. Both ways are shown until a pilot on that airline confirms which one works. The sample files hint MobileCCI gives a link directly, while the Southwest one came from Apple Calendar.
- United has its own CCS+ section (ID plus calendar password). Republic uploads a CSV, and a callout (`fileCallout`) says it must be the Long format.

The admin Edit User and My Info airline list (`AIRLINE_OPTIONS`, admin.js) carries matching labels and hints.
The app's Sync box (`#ics-sync-modal`) and My Info ("Don't have a link? How to get it", closed until tapped) show the same steps per airline (`_linkGuideHtml`, schedule/sync.js). Keep them in step with join.html when a path changes.

### Skipping the schedule step at signup

The airline/operator is required on step 1 (the page and `POST /api/join` both check it; "Other" must name the operation; admin-added viewers send `parserType: 'none'`). NetJets pilots must pick a schedule and line (or CC program) and get no Skip button, since that's what makes their tour days. A CC pilot can leave the monthly schedule file (their CC schedule exported to PDF) for later.

Everyone else can skip. When nothing got added (skipped, left blank or failed), the join page's last screen shows "Next: add your schedule" (`showAddLater`): where to do it on a phone (bottom bar **Sync** / **Upload**, or initials → My Info) and on a computer (sidebar **⟳ Sync Schedule** / **↑ Upload Schedule**, or name → My Info). In the app, the pilot's own empty schedule shows `#empty-schedule-banner`, worded per setup, and its button calls `openAddSchedule()` (app-shell.js):
- Link pilots get the Sync box, which carries the steps.
- NetJets pilots get My Info. The banner shows only while there's no line and no CC schedule, since no legs is normal for NetJets.
- File pilots get the upload sheet on a phone and the file picker on a computer, because the sheet is phone-only (`md:hidden`).

### Changing airline

A pilot changes airline in My Info (or admin in Edit User); past flights stay, since a sync only removes future events missing from the new feed. When the airline changes, the calendar-link field empties (and comes back if the original airline is picked again), and `PUT /api/pilots/:key` deletes the stored `<key>_ics_url` and the old parser's warnings whenever `parser_type` changes, so the auto-sync never fetches the old airline's link through the new parser. The form then saves the new link. Role/description is cosmetic and only admin can edit it.

### Parser warnings (American, Southwest and United, so far)

`parseAmericanICS`/`parseSouthwestICS` return `{ events, warnings }` instead of a bare array — `warnings` is a list of plain-English strings for anything skipped because it didn't match a known shape. Every other parser still returns a bare array; this is deliberately scoped to just these two, not a system-wide refactor (extending it to Delta/RosterBuster/eCrew would be reasonable, not done).

`pilots.parser_warnings` (TEXT, JSON array) stores the most recent parse's warnings — **overwritten every parse, never accumulated** — from both the upload handler and `syncPilotICS()`. Upload/sync responses include `warnings` directly. **Admin-only**: `renderAdminUserList()` shows an amber "⚠ N unrecognized items" badge (`showParserWarnings()` → `alert()`); upload/sync success toasts also surface a count, gated behind `myPilot === null && !myViewer` (true admin, not a viewer, since a viewer also has `myPilot===null`).

**Known, already-understood warning** (not a bug to re-investigate): Southwest's sample feed flags `Trip "DP36": line looked like a flight leg but didn't match...` for the documented blank-time equipment-swap artifact — expected noise. History: `CLAUDE_HISTORY.md § Parser warnings system`.

### `pilotsCache` invalidation

`pilotsCache[key]` is set once per page load (or after upload/sync). Bulk loads go through `_loadPilotOnce(key)`, one request per pilot at a time, since the grid, Crossings, Off Days and maps all load everyone at startup. The Crossings "Refresh" button calls `computeOverlap()` but does **not** clear the cache — it re-runs `buildGroundPeriods` on cached data. A stale cache can make crossings appear wrong even after a schedule fix. To force-refresh: reload the page.

## Common debugging patterns

**Check a pilot's segments on prod:**
```bash
curl http://167.71.107.245:3000/api/pilots/adam | node -e "
const c=[]; process.stdin.on('data',d=>c.push(d));
process.stdin.on('end',()=>{
  const d=JSON.parse(Buffer.concat(c));
  d.segments.filter(s=>s.departure_time>='2026-05-01').forEach(s=>
    console.log(s.departure_time?.slice(0,16), s.type, s.departure_airport,'->',s.arrival_airport, s.trip||'')
  );
});
"
```

**Simulate buildGroundPeriods in Node** (times treated as UTC in Node — offsets cancel in comparisons but absolute values differ from browser): copy the function from app.html, feed it prod segments, look for periods >48h.

**Crossings 1153h-style bugs — common causes:**
1. Old `recentArr` used as groundStart for a new trip — fixed by the `useRecentArr` other-airport check.
2. `nextFromArr` finding next trip from layover airport weeks later when pilot went home without logging commute — fixed by `wentHome` detection.
3. Missing personal/commute in `allDeps` (verify the filter includes all types).

**Map debugging — always identify which render function:** `renderMap()` (single pilot month), `renderDayMap()` (all pilots one day), `renderAllPilotsMap()` (all pilots month).

UTC/local date skew is common: segments stored in local time, `new Date()` in browser uses local time, but comparisons to `new Date()` (now) need care around midnight.

## Upload flow

`handleUpload(input)` (frontend/src/schedule/parsers-and-upload.js): reads the selected file + upload-for pilot (`#upload-pilot-select`), calls `uploadPilotSchedule(pilotKey, file)` → `POST /api/pilots/:key/upload` (multipart). On success: toast with segment count, reload if currently viewed, `computeOverlap()` to refresh crossings, then `updateCrossingAlert()`/`broadcastCrossingNotifications()`.

**Mobile upload**: `#mobile-upload-sheet` with its own pilot-select/file-input, handled by `handleMobileUpload()` (mirrors `handleUpload`).

**Upload reminder**: `checkScheduleUploadReminder()` runs after `loadPilot()` on your own schedule. From the 23rd it checks next month (once per device until the 28th, then every load), otherwise this month (every load). Synced pilots and NetJets 7&7/8&6 pilots are skipped. A NetJets CC pilot is checked against `cc_schedule_days` instead of flights, because their tour days only exist for uploaded months. A pilot counts as CC with `cc_variant` set, or with CC days and no rotation history, so old CC days left after switching to a rotation don't cause reminders.

## Add flight modal (`submitAddFlight()`, frontend/src/modals/add-flight.js)

The header button opens on today. The day detail's **+ Add Flight** opens on that day. The confirmation names the date, because a flight saved on the wrong day looks like it never saved.

4 flight types: **Work** (`trip` = pairing #), **DH** (`is_dh=true`), **Commute** (`trip='COMMUTE'`, `is_manual=1`), **Personal** (`trip='PERSONAL'`, `is_manual=1`). Fields: pilot selector (admin only), date, DEP/ARR airports (auto-uppercased), dep/arr times, block time (auto-calculated via `autoComputeBlockTime()` unless manually edited), flight #, tail #. POSTs to `/api/pilots/:key/add-segment`; edit mode PUTs to `/segments/:id`. The form is always local airport time. When editing a UTC-stored row (NetJets auto legs, Schedaero), `openEditFlight()` converts the `Z` time to airport-local before pre-filling. Slicing the raw string used to shift the leg by the UTC offset on any save. On save, a row that was stored in UTC is converted back to UTC, so a pilot's rows never end up mixed: Crossings reads a UTC pilot's rows as UTC. Separate `#edit-ground-modal` for ground legs.

## Schedaero sync (Kyle)

**Full sync** (`openSchedaeroSync()` → `syncSchedaero()` → `POST /api/pilots/kyle/sync-schedaero`): requires GetMonth URL, API token (x-avinode-apitoken header), full session cookie. Syncs a configurable month range (back 0–6, ahead 1–6 months). After a successful sync the credentials are saved server-side in the droplet's `.env` (`SCHEDAERO_URL`, `SCHEDAERO_API_TOKEN`, `SCHEDAERO_COOKIE`, `SCHEDAERO_MONTHS_BACK`/`_AHEAD`; `saveSchedaeroCreds()` updates `process.env` and rewrites those lines). They're kept out of the database so a copy of `dispatch.db` never carries the session. Every Schedaero route takes Kyle's or admin's token (`requireKyle`), and the sync form sends `myToken`. The token and cookie never go back to the browser (the app is plain http): `GET /api/settings/schedaero-creds` sends `SCHEDAERO_SAVED` (`__saved__`) for each saved one (`maskedSchedaeroCreds()`), the form leaves those boxes empty with dots as the placeholder, a blank box sends the placeholder back, `sync-schedaero` swaps in the saved value, and `saveSchedaeroCreds()` never writes the placeholder. They're no longer kept in the browser's localStorage either; opening the form removes old copies.

**Event types** (`parseSchedaeroData()`): `HARD` → `hard`, `VAC…`/`FH`/`FHOL`/`FLOATING…` → `vacation`, `OFD`/`OFFICE`/`TRNG`/`TRAV` (training and its travel days) → `training`, `SOFT…` → `soft`; one row per type and date when entries overlap. Anything else (`AVAL`, `POS`, `AWAY`...) is skipped. TRNG/TRAV were skipped until 12/9, which left Kyle's March 2026 (indoc, CTS, Hawker Initial at FSI) as its 4 days off; March and April 2026 were re-imported then. Every sync (auto, quick and full) covers last month too, whatever `SCHEDAERO_MONTHS_BACK` says (`schedaeroSyncMonths()`), since trips change after they're flown; older months change only by syncing them on purpose. A past month that comes back empty is left as saved (`importSchedaeroEvents()`), so a Schedaero hiccup can't wipe history. A soft day is a tentative day off around peak travel. Schedaero changes it to HARD or a work day by 5PM the day before, so the next sync replaces it and nothing here converts it. It shows as SOFT DAY, a flight that day takes priority, and Off Days counts Kyle as off but marks the chip "soft" (`certain: false`).

**Quick sync** (`quickSyncSchedaero()` → `POST /api/pilots/kyle/quick-sync-schedaero`): uses saved credentials. Expired session (302/auth error) → opens `#schedaero-modal` in cookie-only mode. Auto-sync runs quick sync at 06:00/14:00/22:00 UTC daily (chained `setTimeout`, not cron); a keepalive ping every 20 minutes keeps the session alive between syncs.

**Kyle's corporate flight number**: real value is `SJJ` + the **first three digits** of the tail (`sjjFlightNumber(tail)`, server.js) — not every digit. Computed by the parser, actually written by `importSchedaeroEvents()`'s INSERT (both manual/quick sync and the 06/14/22 UTC auto-sync share this one import function), and matched by both tail-based callsign fallbacks (`deriveCallsign()` client-side, `deriveServerCallsign()` server-side). Full three-compounding-bugs discovery story: `CLAUDE_HISTORY.md § Schedaero sync`.

**Background poller tracks Kyle's corporate flights** via `deriveServerCallsign(row, airlineCode)` — the poller's query matches tail-only rows too, filtered down to `airlineCode === 'SJJ'` in JS. This was the first instance of the same-day-callsign-reuse problem — see "Same-day round trip sharing one callsign" above.
