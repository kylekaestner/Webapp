# CrewSync — Developer Context for Claude

This file is the short core, loaded every session. Detail lives in topic docs, read when the work touches them.

## Read before you change anything

| Doc | Read it for |
|---|---|
| [docs/netjets.md](docs/netjets.md) | Anything NetJets: legs, tours, rotations, CC schedules, the Tail Lookup |
| [docs/live-tracking.md](docs/live-tracking.md) | Live map, ADS-B, SWIM feeds, routes, "is this flight active/parked", callsign reuse, airport data, droplet resources |
| [docs/schedule-logic.md](docs/schedule-logic.md) | Crossings, Off Days, here-now pins, time handling, parsers, uploads, Add Flight, Schedaero, debugging a pilot's data |
| [docs/frontend.md](docs/frontend.md) | Views, layout, gestures, modals, theme, notifications, Crew Intel, PWA, demo mode, function locations |
| [docs/backend-admin.md](docs/backend-admin.md) | API endpoints, auth, friends, admin panel, crew roster page, pilot config, FRAT userscript |
| `CLAUDE_HISTORY.md` | How and why something got built, or a past bug's full story |

- Read the relevant doc **before** changing that area, and more than one if the work crosses areas. A sentence like "see X below" in a doc may point at a section in another doc: search `docs/` for the heading.
- These docs and this file describe **current behavior** only. After a fix, update the relevant doc in the same commit, and put the story in `CLAUDE_HISTORY.md`.
- `server.js` is large. Use Grep for function names, don't read it sequentially. The frontend is split by feature under `frontend/src/` (see [frontend/README.md](frontend/README.md)); Grep there.
- **Run `npm test` before deploying a server change.** `tests/*.test.js` (Node's built-in runner, nothing to install) load `server.js` in test mode (`CREWSYNC_TEST=1`: no port, no timers, no cache files, scratch databases from `CREWSYNC_DB`/`CREWSYNC_FEED_DB`) and call what it exports at the end of the file. They cover airport codes, same-number live-tracking evidence and the NetJets chain, built from real flights. Add a test for each tracking or NetJets bug you fix.
- **`public/app.html` is generated. Never edit it.** Edit `frontend/`, run `npm run build` (or keep `npm run watch` running), and commit the rebuilt `public/app.html` with the source. The build refuses to overwrite a hand-edited app.html.

## Standing rules

- The uploaded schedule is the source of truth for when a flight is supposed to fly. It's never overwritten with live times. Only the display may use live evidence. NetJets legs are the exception: they have no schedule, so a flown leg's row takes its real times (`docs/netjets.md`).
- A callsign doesn't identify a leg. One NetJets callsign flies every leg of a day, and airlines reuse flight numbers. Anything about a leg (live, parked, route, airborne) must be per leg. Check this first on any tracking bug.
- Making schedule legs and displaying routes are separate jobs. A filed route attaches to a leg that already exists, and no match means no route.
- Never build an `Intl.DateTimeFormat` in a loop, and never rescan a pilot's whole history per flight. Segments span their full history.

## What this app is

CrewSync is a private PWA for a group of pilots (Kyle, Adam, Sam, Logan, Drew, plus later joiners) to coordinate schedules. Key views: Calendar, List, Route Map, Crew Planning (Crossings + Off Days). Backend: Node/Express + SQLite. Frontend: one page, `public/app.html`, built from `frontend/` (markup template + the app script split by feature into ~30 files).

Kyle also runs a Tampermonkey userscript (`public/frat-autofill.user.js`) that autofills PRISM SMS flight risk assessments from his CrewSync schedule — see its own section below.

Prod server: `http://167.71.107.245:3000/` (managed via `pm2`, process name `dispatch`). **Deploy is git-based, not scp**: commit locally, `git push origin server`, then on the droplet `cd /var/www/Webapp && git pull origin server`, then `pm2 restart dispatch` after any `server.js`, `lib/`, `routes/`, `live/` or `parsers/` change (`public/app.html` changes don't need a restart, just a browser refresh). The droplet's `/var/www/Webapp` is itself a git clone of this same repo — `scp`-ing files directly onto it bypasses git and causes real drift between the droplet's git history and its running files. Always commit+push *before* deploying, never after — prod should never run code that isn't also on `origin/server`. `bash scripts/deploy.sh` does all of it (refuses uncommitted changes, runs the tests on the droplet, restarts only when server code changed, checks health); it needs `DROPLET_KEY` set to the .ppk key path.

Current version: `1.0.13-beta` (`package.json`/`package-lock.json`). Bump it for the next meaningfully-sized batch of fixes, not every commit — see `CLAUDE_HISTORY.md` for the version-bump log if you need to know what shipped when.

## File map

| File | Role |
|---|---|
| `frontend/` | Frontend source: `app.template.html` (markup, CSS, head scripts) + `src/**` (the app script, split by feature) + `files.json` (join order). Built into `public/app.html` + `public/app.js` + `public/app.css` (Tailwind 3.4.17, `frontend/tailwind.config.js`) by `scripts/build-frontend.js` |
| `public/app.html`, `public/app.js` (+ `.map`), `public/app.css`, `public/pages.css` | **Generated** from `frontend/` (committed, served as-is). Don't edit. Class names must be written out in full or Tailwind won't generate them |
| `server.js` | Startup, shared helpers, auth, Schedaero sync; starts live/ and registers routes/ near the end |
| `routes/` | The 88 endpoints, moved from server.js by area: `pilots.js`, `social.js` (friends, intel, notifications, push, share links, wrapped, settings), `admin.js` (admin, crew roster, Lookup, debug), `live.js` (flight status, live position, early landings, airports), `pages.js` (HTML pages, demo, join). Each exports `register(app, deps)`; server.js hands over what it uses. Paths are built from `ROOT` (the project folder), not the file's own folder |
| `lib/` | The server's helper modules (everything below marked `lib/`, plus `wrapped-stats.js`). `server.js` stays in the project root because pm2 and `npm start` run it there. Modules in `lib/` build file paths from the project root (`path.join(__dirname, '..', ...)`), so `dispatch.db`, `cache/feed-legs.db`, `data/` and the `.…_cache.json` files stay where they were |
| `lib/netjets-legs.js` | NetJets leg creation moved from server.js: the per-poll pass (create/update/close/hide rows), row times, tail handover, hidden-reason notes, tail positions, tour reminders. Reads server state, so server.js calls `init({ getDB, _liveCache, isParkedForOrigin, ... })` once |
| `lib/netjets.js` | NetJets helpers moved from server.js: callsigns, CC seam tables, tour start dates, the per-leg reading of TFMS/TFDM (landed, flying, chain, tail elsewhere), Lookup display resolution. server.js hands it `resolveRouteWaypoints` at startup |
| `live/` | Live tracking moved from server.js. `tracking.js`: position cache, trails (seed/cache), parked/airborne state and leg history, ADS-B/SWIM/STDDS position reading (`fetchLivePosition`), route resolution, frequencies, callsign derivation, NetJets route durations. `poller.js`: `runActiveFlightPoller` (the 15s pass). Both export `init(deps)`; server.js calls them where the code used to sit (poller after the NetJets leg-creation init), and state objects are shared by reference |
| `parsers/` | Schedule parsers (ICS, CSV, VCS, NetJets CC text) and their time helpers, moved from server.js. Which file holds which parser: docs/schedule-logic.md "Where the parsers live" |
| `tests/` | `npm test`: `helpers/load-server.js` loads server.js in test mode; one `*.test.js` per area. `parsers.test.js` compares every parser's output on made-up samples (`fixtures/parsers/`) with `golden.json`. Being split out of server.js step by step (done: tests, airports, parsers, NetJets, routes, live tracking; Schedaero only with Kyle's OK) |
| `lib/airports.js` | Airport database (coordinates, timezones, IATA↔ICAO from `data/`) and code helpers: `norm3Airport`, `aptKey`, `sameAirport` (when TUS=KTUS, SCE=KUNV, and why KCQF keeps its K). Moved from server.js; `tests/airports.test.js` |
| `lib/db.js` | SQLite init + schema migrations |
| `dispatch.db` | SQLite database |
| `cache/` | Server caches, git-ignored, rebuilt automatically (`lib/paths.js` `cachePath()`): `feed-legs.db` (TFMS/TFDM leg history, the NetJets chain depends on it), `swim-state.json` (SWIM routes/positions), `tfms-times.json`, `tfms-airport-config.json`, `tfms-aircraft-types.json`, `trails.json`, `airborne.json`, `parked.json`, `netjets-route-durations.json`. They survive restarts. The old hidden root files (`.swim_state_cache.json`, `feed-cache.db`...) are moved in on first start. Test mode never creates or moves them |
| `lib/feed-leg-store.js` / `cache/feed-legs.db` | TFMS/TFDM per-leg feed history, one SQLite row per leg, changed legs saved every 10s (separate DB file, git-ignored). See docs/live-tracking.md |
| `/var/www/crew-calendar` (droplet only) | Crew Calendar at `/crew-calendar`: separate tool, not in this repo or DB; `server.js` only mounts it if the folder exists. See docs/backend-admin.md |
| `lib/demo-data.js` | Fake data for `/demo` route (read-only preview) |
| `public/join.html` | New pilot onboarding form |
| `public/frat-autofill.user.js` | Tampermonkey userscript — autofills Kyle's PRISM SMS flight risk assessments |
| `lib/swim.js` / `stdds.js` / `tfms.js` / `tfdm.js` (+ `feed-queue.js`) | FAA SWIM feed consumers (SFDPS en-route, STDDS surface/terminal, TFMS flow/route/airport-config, TFDM per-flight runway/phase/delay) — see "FAA SWIM integration" below |
| `lib/vnas.js` | VATSIM vNAS facility/frequency lookup (real ATC sector → frequency, for the live map's FREQ toggle) — unrelated data source from the FAA SWIM feeds above, see "Real ATC frequency" under "FAA SWIM integration" |
| `scripts/update-nasr-airports.js` | **Run each FAA 28-day NASR cycle** (next: 2026-11-26): downloads the current cycle's airports (`data/nasr/airports.json`, every US airport's FAA/ICAO IDs, coordinates, timezone) and fixes/navaids/SIDs/STARs/airways (via `build-navdata.js`), with checks that restore the previous files on anything suspicious. Then `node scripts/build-airports.js`, commit, deploy with restart. No tokens/Claude needed. `--dry-run`, `--airports-only`, `--force` |
| `lib/navdata.js` / `scripts/build-navdata.js` | FAA NASR data resolution (fixes/navaids/SID/STAR/airways) for the live-map route display, and the script that builds `data/nasr/*.json` from raw NASR CSVs |

## Database schema

### `pilots`
`id, pilot_key, name, base, home_airport, role, parser_type, airline_code, token, last_active, color, hidden_crew, friends_seeded, parser_warnings, wrapped_seen`

- `base` = airline domicile (LGA, STL, PHX, SUS) — where they report for work
- `home_airport` = where they live (TUL, STL, PHX, SUS) — may differ for commuters
- `token` = 12-char URL-safe login token
- `color` = brand hex color; DB-driven for every pilot now (see "Pilot roster is fully DB-driven")
- `hidden_crew` = JSON array of explicitly-hidden pilot keys (crew-visibility storage; see "Friends system")

### `segments`
`id, pilot_id, type, departure_time, arrival_time, departure_airport, arrival_airport, tail, trip, flight_number, is_dh, is_manual, block_minutes, auto_leg_key, auto_leg_edited, auto_leg_complete`

**Segment types:**
- `'flight'` — airline or corporate legs (also used for personal/commute — see `trip` field)
- `'ground'` — van/bus transfer between airports (has both airports)
- `'reserve'` — on-call reserve shift; `departure_airport` = base; `arrival_time` = end of window
- `'hard'` — Kyle's hardcoded off days from ICS (departure_time only, no airports)
- `'soft'` — Kyle's tentative off days from Schedaero (departure_time only). Off, but not certain
- `'vacation'` / `'training'` — from parsers that detect these (e.g. Delta MiCrew)

**Critical:** personal and commute flights are `type='flight'` with `trip='PERSONAL'` or `trip='COMMUTE'` and `is_manual=1`. They are **not** a separate type. This means they land in the `flights` array in `buildGroundPeriods`.

`auto_leg_key`/`auto_leg_edited`/`auto_leg_complete` are NetJets-manual-tracking-specific — see that section below.

**Times:** stored as local airport time, no timezone: `2026-05-26T13:30:00`
- In the **browser**: `new Date('2026-05-26T13:30:00')` → local browser time ✓
- In **Node.js**: `new Date('2026-05-26T13:30:00')` → UTC (5h offset from CDT) — affects debugging scripts
- Exception: Kyle's Schedaero segments and NetJets auto-created legs are stored in real UTC (`...Z` suffix) — `pilotUsesUtc(k)` auto-detects this per pilot.

### Other tables (added over time, see `db.js` for authoritative schema)
`friend_requests`, `intel_votes`, `flight_log`, `pilot_base_history`, `pilot_duty_rotation`, `pilot_duty_rotation_seam`, `pilot_tour_tail`, `pilot_cc_schedule_day`, `pilot_tour_reminder_sent`, `notifications` — each described in context in the relevant section below.

## File map continued — large module notes

- `swim.js`/`stdds.js`/`tfms.js`/`tfdm.js`/`vnas.js`/`navdata.js` are all read fresh when debugging live-tracking issues; none of their internals are duplicated here — check the module directly.
- `server.js` is large; use Grep for function names rather than reading sequentially. Frontend functions: Grep `frontend/src/`.

## Key constants in the frontend (`frontend/src/core/` and nearby)

```js
PILOT_KEYS / VALID_PILOTS   // same array ref; starts EMPTY for a real session, populated
                             // entirely by _syncPilotRoster() from /api/pilots-directory
                             // (demo mode still starts with its 4 fake fixture pilots)

PILOT_HOME   // { [key]: homeAirport } — populated from DB by _syncPilotRoster()
             // (data.home_airport || PILOT_HOME[key]) is the safe pattern

pilotsCache  // { [pilotKey]: apiResponse } — populated lazily; persists for session
             // NOT cleared on Refresh button — only on page reload or upload

METRO_GROUPS // airport → metro key (LGA/EWR/JFK/TEB → 'nyc', SUS/STL → 'stl', etc.)
LAYOVER_MS   // 5 * 3600000 — threshold for a "real" layover vs transiting
PILOT_HOME_AIRPORTS // kyle: ['SUS','STL'] — Kyle's dual home-metro exception; everyone
                     // else has exactly one. Deliberately kept hardcoded (schema has no
                     // second-home-airport column), not the override anti-pattern.
```

## Identity system

```js
myPilot   // pilot_key of the logged-in pilot, or null
myViewer  // key of view-only user, or null
// Admin: myPilot === null && myViewer === null
```

`getCrewVisible()` → array of visible pilot keys: `visiblePilotKeys()` (self + friends, or everyone for admin/viewer) minus whatever's in `_hiddenCrew`. Default is **visible** — see "Friends system" below.
`_buildCrewVisibilityUI()` → builds "Your Crew" toggles; runs for admin/viewer/demo only now (real pilots get the same toggle inline in the Friends panel — see below).

## Pilot roster (prod)

| Key | Name | Base | Home |
|---|---|---|---|
| kyle | Kyle Kaestner | KSUS | SUS (corporate, Part 91/135, SpiritJets/Schedaero) |
| adam | Adam Burke | LGA | TUL (SkyWest regional) |
| sam | Sam Byrne | LGA | STL (SkyWest regional) |
| logan | Logan Hine | SFO | PHX (SkyWest regional) |
| drew | Drew Sinelli | STL | STL (SkyWest regional) |
| mack | Mack Kraus | DFW | DFW (NetJets, manual tracking — see below) |

Additional pilots can join via `/join`. Every pilot's `home_airport`, `base`, `parser_type`, `airline_code`, `role`, and `color` come from the DB (`pilots` table) and are loaded into `PILOT_KEYS`/etc by `_syncPilotRoster()` uniformly — see "Pilot roster is fully DB-driven" below.

## `flightLocalDate` / `flightUTCTime` — when to use each

`flightLocalDate(isoStr, airportCode)` → `'YYYY-MM-DD'` at the airport's local timezone. Use when checking which calendar day an event falls on.

`flightUTCTime(isoStr, airportCode)` → `Date` in true UTC. Use when comparing times across pilots or checking if a flight is currently active (`depMs <= now <= arrMs`).

Never use `new Date(localString) < now` directly for crossings or "currently airborne" checks — local browser time may differ from airport timezone by hours.
