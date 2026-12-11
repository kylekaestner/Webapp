# CrewSync: Live tracking

Current behavior only. Past bugs and why things were built this way: `CLAUDE_HISTORY.md`.

## ADS-B live tracking

Two parallel systems:

### `startLiveTracking()` (map view only, line 5642)

Polls `/api/live-position?callsign=XX&origin=DEP` — **adaptive cadence**: `_pollDelayMs` is 3000ms ("fast") when `d.onGround` or `d.altFt < 3000` (taxiing, final approach, or initial climb), else 8000ms ("cruise"). Self-scheduling loop (`setTimeout` → `await update()` → `scheduleNextPoll()`), not a fixed `setInterval`, so a phase change takes effect on the next poll. `finishTracking()` sets a `_pollerStopped` flag checked at the top of `scheduleNextPoll()` to actually stop a self-rescheduling loop.

- Called from `renderMap()`/`renderDayMap()` for any active-window flight.
- Draws a real-time GPS trail (solid polyline) + remaining-arc (dashed geodesic to destination).
- Plane icon hidden until ADS-B/SWIM confirms airborne (`hasBeenAirborne` — strictly poller-local, set only by a real `found:true` fix from *this* poller; a separate `serverConfirmedAirborne` absorbs the server's historical hint for miss-handling heuristics only, never near the first-confirmation cleanup path).
- `deoverlapLiveLabels()` runs every 300ms to prevent label collisions; also handles waypoint-tag collisions when Route Detail is on, and puts the plane's own label on the side covering the least of its route near the plane (the line ahead counts double, the flown trail single). Heading only sets the preference order between sides that are about equally clear, and with no route yet it decides alone.
- Parked (`{parked:true}`) → `finishTracking()`; sustained misses (threshold scales with proximity to scheduled arrival: ~5min required while >15min from scheduled arrival, ~40s once close) → `finishTracking()`. **Out of coverage is not landed:** when the flight is confirmed airborne, more than 30 min from its effective arrival, and the last fix this tracker got is over 200 mi from the destination (or it has none: opened or redrawn mid-flight), none of the lost-signal exits fire (the FAA feeds stop at US airspace and ADS-B has no receivers mid-ocean, so LAX→SYD or LAX→HNL goes quiet for hours). The arc stays; the leg ends on a new fix near the destination, the airline's touchdown time, a parked report, or its arrival time. The miss count starts over when the leg comes within 30 min, so hours of ocean misses can't call it landed on the first poll there.
- `_liveLayersByCallsign` (object, keyed by callsign) is the real source of truth for "is something tracking this callsign" — not `_livePollers`, which is cleared on every render.
- World-copy support: markers placed at `lon`, `lon±360`.
- `finishTracking(savedEarly, landed)` ends tracking for *that one flight only* — scoped cleanup, never calls the global `renderMap()`, which would restart every other live flight and refit the map.
- A landed leg (`landed` from the parked and lost-signal-after-airborne exits, and `_sawAirborne`: this tracker saw over 100 kts) is redrawn in place: `_showLegAsFlown()` puts the arc back in the map mode's past style and `_pinLandedPilot()` drops a pin at the arrival airport (day map for today and single-pilot map; the all-pilots map has no pins). The pin is a stand-in, labelled "Landed", replaced by the normal here-now logic on the next full redraw, and removed when that pilot's next tracked flight passes 100 kts. It doesn't cluster with another pilot already pinned at that airport. Every other exit only cleans up.
- Per-call **instance id** (`_liveTrackingInstanceSeq`) — `update()`/`finishTracking()`/`scheduleNextPoll()` all check `_isCurrent()` before touching shared state, so a same-callsign leg superseded mid-flight (see "Same-day round trip sharing one callsign" below) can't arm a stray timer or mark the wrong thing parked.

**Reliability safeguards currently in place** (full discovery history: `CLAUDE_HISTORY.md § ADS-B live tracking`): dashed arc removal requires `missCount >= 3` (not the first miss); stale-trail protection via `_hexToCallsign` (changed callsign on the same hex forces a trail reset); `isPositionOnRoute()` uses a 300mi floor on top of its 25% slack (so a real weather deviation doesn't freeze the live icon).

### `startCalListLivePolling()` (frontend/src/live/calendar-list-polling.js)

Polls every **15 seconds** for `[data-live-callsign]` elements in calendar/list. Per callsign: polls `/api/live-position`, updates `#live-{callsign}` with altitude/speed (`✈ FL340 · 428 kts` or `Taxiing · 15 kts`), appends `· Delayed Nm` when `departureDelayMin >= 10` and not yet en route. `d.parked` populates `_confirmedParked`. Falls back to the `airborne` array + a known past arrival time when the airline's own OOOI field isn't populated (true for non-airline operators like NetJets). Stopped by `stopCalListPollers()` before each re-render.

### Server-side ADS-B proxy (`/api/live-position`)

Proxies to `api.adsb.lol` and `airplanes.live`. Caches trail points per callsign. Returns `{ found, lat, lon, altFt, speedKts, onGround, heading, trail[], parked, hadTrail, tfdmState, departureDelayMin }`. `deriveCallsign()` maps tail/flight-number combos to the correct ADS-B callsign.

### FlightAware links

Every visible flight number/callsign is wrapped by `flightAwareLink(ident, displayHtml, eligible)` → `flightaware.com/live/flight/{ident}`. Gated by `flightAwareEligible(depMs)` (48h window — a dateless FlightAware URL resolves to whichever instance is nearest *now*, which matters for reused flight numbers and for corporate flight plans that aren't filed until close to departure). Recomputed fresh on every render.

### Route overlap on `renderMap()` — known, unfixed

`renderMap()` groups flights into one arc per unique `dep|arr` pair with **no overlap handling between different pairs** (unlike `renderDayMap()`, which uses `offsetArc()`). Two unrelated legs can cross or run close and look like one line. A fix was tried and reverted — see `CLAUDE_HISTORY.md § Route overlap on renderMap()` before attempting this again; don't reuse transitive BFS clustering.

### Plane icon and aircraft type

The live plane icon comes from the position's `type` (ICAO designator). ADS-B results carry their own; SWIM/STDDS positions don't, so `withTfdmInfo()` fills it from TFMS's `<aircraftModel>` (`tfms.getAircraftModel(callsign, origin)`, kept per callsign **and departure airport**, since airlines reuse flight numbers on different equipment; only messages passing TFMS's day/origin checks are recorded; 36 h). Such results get `typeSource: 'tfms'`. TFMS only sends the model in FlightTimes / FlightModify / FlightRoute messages (about 1 in 6, never trackInformation), so the records are saved to `cache/tfms-aircraft-types.json` (60 s debounce, git-ignored, reloaded with the 36 h cutoff) and a restart doesn't put every flight back to the default icon. If TFMS has none, SFDPS's filed type is used (`swim.getAircraftType(callsign, origin)`: FIXM `<aircraftDescription><aircraftType><icaoModelIdentifier>` from flight-plan/amendment messages, kept per callsign and departure airport in `_latest[cs].acTypes`, saved in `cache/swim-state.json`), with `typeSource: 'sfdps'`. swim.js logs `[SWIM] first aircraft type from SFDPS` once per process the first time it sees one. On the map, `startLiveTracking()` keeps the last type it saw per flight (`labelEntry.acType`), so an update without one doesn't flip the icon back to the default.

`getAircraftCategory()` (frontend/src/maps/day-map.js) picks one of four shapes (`_AC_SHAPES`, live/live-tracking.js) by wing and engine layout: **narrowbody** (A320 family, 737/MAX, 757, widebodies), **regional** (E170/175/190/195, A220), **bizjet** (swept wing, rear engines: Hawker, Latitude, Challenger, Gulfstream, Global, CRJ, ERJ-145, MD-80; also unknown types), **lightjet** (straight wing: Citation CJ/CJ1-4/M2/Mustang/Excel, Phenom 100/300, HondaJet, PC-24, and props).

## FAA SWIM integration — real filed-route display on the live map

Three backend modules consume FAA SWIM data via Solace PubSub+ (`solclientjs`), separate from ADS-B polling.

| File | Feed | Gives you |
|---|---|---|
| `swim.js` | SFDPS (en-route) | Live position/altitude/speed/heading **and** filed route string (current + original/as-filed), SID/STAR, parsed waypoints |
| `stdds.js` | STDDS (surface/terminal) | Airport-vicinity position (TAIS + ASDE-X), preferred over SFDPS near the ground; cross-references SFDPS by GUFI |
| `tfms.js` | TFMS (flow/route) | A dense, already-computed lat/lon trajectory when available; also real OOOI times (`etd`/`eta`/`airlineOnTime`/`airlineInTime`), airport-configuration (APTC) runway flow, and real per-flight route origin (`routeOrigin()`) |
| `tfdm.js` | TFDM (per-flight) | Runway assignment, flight phase (`tfdmState`: `FILED`→...→`ARRIVAL`→...→`LUAW`), departure delay, diversion indicator |

**Paced message processing** (`feed-queue.js`): each feed's Solace `MESSAGE` handler enqueues instead of parsing inline. Messages are processed 20 per event-loop turn (`setImmediate` between batches) and acknowledged after handling, so a reconnect backlog can't starve HTTP. Acking late does not slow the broker: its window is `maxWindowSize` minus what's undelivered inside the library, so memory is protected by pausing the consumer (`stop()` above 300 queued, `start()` at 50). Without that, the queue took the whole backlog into RAM. Startup logs `[boot]` stage timings.

All expose `setRelevantCallsigns(swimRelevant)`, fed by `runActiveFlightPoller`, pruning stale callsigns on every call. **Two separate relevance windows**: `ADSB_LOOKAHEAD_MS` (30min, drives real rate-limited ADS-B calls) vs `SWIM_LOOKAHEAD_MS` (4h, drives the free SWIM-family calls) — `POLLER_LOOKBACK_MS` (8h after departure) applies to both, stretched per leg to its own block time + 2 h when longer (`legLookbackMs()` in live/poller.js, `tests/long-haul.test.js`), so a 15 h LAX→SYD is still watched when it comes back into ADS-B coverage. Past the normal 8 h, ADS-B (rate-limited) is asked for such a leg at most every 2 min (`LONG_HAUL_ADSB_EVERY_MS`); the free SWIM feeds keep the normal pace. `tfms.setRelevantOrigins()` feeds a parallel `callsign → Set<departure_airport>` map so a same-day callsign reuse by an unrelated flight (see "Same-day round trip" below) gets rejected at ingestion, not just on read.

### Route resolution pipeline (`resolveRouteWaypoints()` in live/tracking.js)

Filed route string → `swim.js`'s `parseRouteString()` → typed tokens (airport/procedure/fix/airway/radial_fix/latlon) → expanded to coordinates:
1. **TFMS trajectory preferred when available** (`routeParsed.source = 'tfms'`).
2. **Otherwise `navdata.js`** (FAA NASR data, `routeParsed.source = 'navdata'`) — resolves fixes/navaids by name (disambiguated by proximity to the previous point), SID/STAR procedures (runway-specific body segments, see runway fallback below), radial/distance fixes (`projectRadialDistance()`), and airways (sub-sequence between two known points — not yet exercised against a real airway-heavy route).

**Runway-body selection** (`pickBody()` in navdata.js), most-to-least authoritative: TFDM's real per-flight runway assignment (a NetJets tail uses that leg's own record from `tfdm.getAllLegs()`, matched on origin and destination and heard from in the last 6h, because the flat record is wiped by messages for its other legs; a re-filed city pair 6h+ from the stored departure starts with no runways) → TFMS's airport-configuration (APTC) `arrRunwayConf`/`depRunwayConf` for that airport (`splitRunwayConf()`, accepts multiple candidate runways from one config string) → the destination's own current `depRunwayConf` as a wind-direction proxy (when the destination has no arrival config at all) → with none of those, only the fixes every body shares (the start of a STAR, the end of a SID), so the line skips the runway-specific part instead of drawing one side. `bodies[0]` is used only when there is a single body. A STAR joined at a fix already in it (direct PETTI, then AARCH2), or partway down an entry transition, starts after that fix; a SID left at a fix inside it ends before it. Check an airport's current configuration with `GET /api/debug/airport-config/:apt?token=<admin>` (age in minutes; routes use it for 3 hours). Configurations are saved to `cache/tfms-airport-config.json` and reloaded after a restart, since an airport only reports when its flow changes.

**Symbol classification** (`resolveFixOrNavaid()`): `vor`/`ndb` from `NAV_TYPE`, `waypoint`/`fix` from `FIX_USE_CODE`, `airport`/`latlon` for endpoints (no marker), `null` for TFMS's dense unnamed trajectory samples (no marker). A TFMS line still gets our named fixes (`_withNamedFixes()`): within 2 nm of a sample a fix names it, within 5 nm it's inserted, further off it's left out because our procedure guess isn't TFMS's path. Airports aren't added.

### Frontend rendering (`startLiveTracking()` in app.html)

- `computeRouteProgress()` projects live position onto the resolved route to filter to only the remaining portion — not a nearest-point check (would drop an approaching-but-not-yet-passed fix).
- Waypoint symbols follow real FAA chart conventions (`makeWaypointIcon()`): hollow hexagon = `vor`, triangle = `fix`, open four-point star = `waypoint`; all non-compulsory outline style. `ndb` = dashed circle.
- Name tags are managed Leaflet tooltips (`registerWaypointLabel()`), explicitly `openTooltip()`'d after `bindTooltip()` — `permanent:true` with `interactive:false` doesn't reliably auto-open.
- Label collisions handled by `deoverlapLiveLabels()`: plane label places first, route-point tags check against everything already placed and hide outright (not forced into an overlapping stack) if boxed in; symbol stays visible regardless.
- No gap trimmed around symbols — Leaflet's pane order already draws the line under markers for free.
- Zoom-dependent label disclosure: symbols always visible when the ✦ RTE toggle is on, at every zoom; labels gated by `ZOOM_SHOW_ACTIVE_ONLY`/`ZOOM_SHOW_ALL_FIXES` (4/7) — below 4 no labels, 4-7 only the active/next fix, ≥7 every fix.
- **Remaining-route line** (`remainDashedLines`/`remainSolidLines`) is built from exactly three contiguous runs (lead dashed / solid middle / trail dashed), each run keeping **both** endpoints of every leg's arc (no dropped duplicate point) so every run boundary lands exactly on its fix.
- **VCI indicator** (`VCI_ICON_SVG`, inline `<svg>`, never `<img src="data:...">`) shown when a poll's position came from real SWIM data (`source === 'swim'||'stdds'`).
- `#btn-route-detail` ("✦ RTE") sits in its own row next to the Radar button.

### Preflight route display

Shows the planned/filed route up to `PREFLIGHT_ROUTE_MS` (30 minutes) before scheduled departure, only when real FP data exists. `getSwimPosition()` returns `{ found: false, hasRoute: true, routeParsed, route, originalRoute, origin, dest, sid, star, source: 'swim' }` when no live position exists yet but a route has arrived. `startLiveTracking()`'s `update()` branches on `!d.found && d.hasRoute && !hasBeenAirborne` *before* the miss-counting branch: draws one uniform dashed line through the full unfiltered `resolvedPath`, plane icon stays hidden. Each map render function (`renderMap()`, the all-crew month view, `renderDayMap()`) has an `else` branch alongside its active-leg check to find and start-track a departing-soon leg this way.

### Real ATC frequency (vNAS)

`vnas.js` fetches the full vNAS payload every 6h, builds a `facilityId → Map(sectorId → {frequency, callsign})` index, discards the raw payload. Two linkage shapes: **enroute** (ARTCC, numeric sectorId) via `eramConfiguration.sectorId`; **terminal** (TRACON/tower, lettered sectorId) via `starsConfiguration.tcps[]`/`tcpId`. `getFrequency()` returns `null` for anything unresolvable (not every small facility is in VATSIM's model). `swim.js` stores the raw handoff as `entry.sector = {unit, sectorId}`; `live/tracking.js`'s `withResolvedFrequency()` resolves it once per poll onto a new sector object. Frontend: `buildBaseTooltip()` shows the MHz next to the callsign, gated by `_showSectorOn` (persisted `cs_show_sector`, **default ON**), button `#btn-show-sector` ("📻 FREQ"). `_liveLabelRefreshers` (global `callsign → refresh()` registry) lets the toggle repaint every tracked label instantly from cached data instead of waiting for each flight's own next poll.

### One flight number, two legs in the same window

`renderDayMap()` asks `/api/flight-status` with one origin per callsign: the latest leg that has started, or the next one. The server rejects evidence from another origin, so asking with the first leg's origin left a round trip's second leg at DEPARTURE DUE.

### The poller's windows run on true UTC

`runActiveFlightPoller()` decides which callsigns the feeds keep: SWIM/STDDS/TFMS/TFDM from 4 hours before departure, ADS-B from 30 minutes before, both until 8 hours after. A `departure_time` ending in `Z` is already UTC and is used as is. Only a time with no `Z` goes through `localTZToUTC`, which ignores a `Z` and would shift it by the airport's offset. A callsign outside the window gets no feed data at all, so `/api/flight-status` returns empty `times` and the leg shows DEPARTURE DUE.

**The feeds never run unfiltered.** Each feed's relevant-callsign list starts as an empty Set, never `null`, because no filter means parsing all nationwide traffic, which starves the event loop and delays the poller that sets the list. Until the first pass sets it, only NetJets research traffic gets through. The poller still sets the lists before its slow position lookups.

### A later leg can't borrow its callsign's evidence

`startLiveTracking()` re-checks `_isCurrent()` after each position fetch, because a poll already in flight when another leg takes over would otherwise draw a trail and position nothing clears.

On the day map, `_legState()` ignores callsign-level evidence for a leg more than `PREFLIGHT_ROUTE_MS` from departing, for any NetJets leg still ahead of its departure, and for a NetJets leg more than 3 hours past arrival, which has dropped out of the `perLeg` request window. Otherwise today's live flight shows as live on tomorrow's same flight number (Logan's SKW3502).

### Base map

**OpenFreeMap Dark** is the main map everywhere except Wrapped. It's drawn by MapLibre (`L.maplibreGL`), loaded with `defer` in the page head. `_watchBasemap()` falls back to CARTO+ for the session if the style fails to load within 15 seconds or five errors follow once loaded, and `_canDrawVectorMap()` falls back if the script or WebGL is missing. The `.cs-basemap` filter doesn't apply to it. The credit is one small dark line with no Leaflet prefix. It can't be removed, because OpenStreetMap's license requires it. There's no switch in the app. To go back to CARTO+ for everyone, set `_basemapChoice` to `'detail'`.

The backup is CARTO `dark_all` shown as **CARTO+**: the next zoom level's tiles at half size (`tileSize: 128, zoomOffset: 1`), so more cities, roads and rivers show zoomed out. CARTO restyled the plain version, with fewer labels and lighter blue-grey water, and no longer serves the old look anywhere. `addBasemap(map)` sets up every map (route maps, Crew Intel, Wrapped; Wrapped's no-labels map stays on CARTO). A `.cs-basemap` CSS filter (`brightness(0.8) saturate(0.3)`) evens out the land/water contrast and leaves the NEXRAD radar overlay untouched. `BASEMAPS.carto` (standard) is kept as a fallback. Leaflet stays 1.9.4; 2.0 is a beta and a breaking rewrite.

### Debugging NetJets

The one debug source is **`/crew-roster/netjets-lookup`** (Filed / Resolved / On the pilot's schedule per tail), plus the admin-gated `GET /api/debug/netjets/:pilotKey` for on-duty/tour resolution. The research log (`.netjets_research.log`), sample dumps, ETD-drift tracking, the EJA303 poller, the other `/api/debug/*` inspectors and the `seed-route`/`seed-flight` test injectors were all removed 2026-11-03. Research mode itself stays because it feeds the Lookup's fleet-wide data. The flat `cache/tfms-times.json` only stores callsigns CrewSync tracks (research tails live in the per-leg store). Startup logs `[boot]` timings per stage.

### Route/trail persistence across restarts

`cache/swim-state.json` (disk-backed) persists SWIM's trail, route, sid/star, origin/dest, sector — restored on startup via `loadStateCache()`, gated by a 24h freshness cutoff. A saved `routeParsed` may already carry a resolved `resolvedPath`, so a restart doesn't even need a fresh resolve. `scheduleSave()` (5s-debounced) fires on both position updates and route updates. TFMS's and TFDM's **per-leg** stores (`_legTimes`, `_legs`) are persisted in their own SQLite file, `cache/feed-legs.db` (git-ignored), by `feed-leg-store.js`: table `feed_leg(source, callsign, leg_key, data, last_msg)`, one row per leg. Only legs marked changed are written, every 10s in one transaction, on sqlite3's background thread; legs past retention are deleted on the same save. Both stores share one connection, so transactions are queued (`inTx()`). On startup each store restores asynchronously (retried 3 times), and the NetJets leg pass in `runActiveFlightPoller()` waits for `tfms.legsReady()` and `tfdm.legsReady()`, so it never runs on half-loaded legs. A message that arrives before the restore wins over the saved copy of that leg. The first boot after the change imported the old `.tfms_legtimes_cache.json`/`.tfdm_legs_cache.json` and renamed them `.bak`. **Don't go back to rewriting a whole file**: at 13 MB + 3 MB every ~2s that was about a third of the droplet's CPU plus heavy garbage collection (profiled 2026-11-16). TFMS's flat `_flightTimes` (a few tracked callsigns) and APTC still use small JSON files. Other TFMS/TFDM state isn't persisted and refills within a few polls.

### TFMS airport-configuration (APTC)

A second, unrelated `fiOutput`/`msgType="APTC"` message family on the TFMS queue, giving an airport's general current runway flow independent of any one flight:
```xml
<fcm:airport>SMF</fcm:airport> <fcm:arrRunwayConf>35L/35R</fcm:arrRunwayConf>
<fcm:depRunwayConf>35L/35R</fcm:depRunwayConf> <fcm:arrRate>64</fcm:arrRate>
<fcm:depRate>70</fcm:depRate> <fcm:weather>VMC</fcm:weather> <fcm:stratAar>64</fcm:stratAar>
```
`tfms.js` parses this into a flat `_airportConfig` map keyed by bare 3-letter code, unconditionally stored (never gated by relevant-callsigns — only a few hundred towered airports exist). Detected via a cheap substring check on `msgType="APTC"` before the relevant-callsigns gate (APTC messages carry no callsign at all). `getAirportConfig(aptCode)` returns `null` past a 30min staleness window. **Known limit**: airport-wide, not per-flight — a genuinely opposite-direction runway split resolves cleanly, but a finer split within the same flow direction could still land on the wrong body. 

### Trail backfill from ADS-B

`setRelevantCallsigns()` proactively calls `_watched.add()` for every relevant callsign so SWIM trail recording starts ~30min before a scheduled flight departs, independent of any client opening the live map. `/api/live-position` additionally backfills a SWIM/STDDS trail's missing head from ADS-B **once per flight instance that actually succeeds** (`_swimTrailBackfilled` Set, marked only after `fetchAdsbPosition()` resolves, so a transient rate-limit failure retries on the next poll instead of giving up forever). SWIM stays authoritative for any time range it already covers; ADS-B only fills the gap before it. Cleared on confirmed-parked so the next day's physical flight gets backfilled fresh.

### NOTAMs via SWIM — abandoned

Not implemented. SWIM only pushes live deltas with no snapshot/backlog of already-active NOTAMs, which FRAT's actual need (every NOTAM currently in effect) can't be built from alone. If revisited: start from the FAA NOTAM Search API (`api.faa.gov`) as the baseline, SWIM only ever as a live-update layer on top. Full story: `CLAUDE_HISTORY.md § FAA SWIM integration`.

## Airport data — three sources, layered

1. **FAA NASR** (`data/nasr/airports.json`): authoritative for US airports, with current IDs (KPBI → KDJT), exact coordinates, and an IANA timezone computed from coordinates at build time (`tz-lookup` is a devDependency, so the server needs no new package). ICAO IDs always win. A bare FAA ID only fills an empty slot or replaces the **same** airport (within 50 km), never a different one abroad sharing the letters (CQF = Calais, HND = Tokyo). Loaded by `server.js` after OurAirports, and merged into `public/airports.json` by `build-airports.js` as its last pass.
2. **OurAirports** (`data/airports_raw.csv`): worldwide coordinates and city names, no timezones.
3. **OpenFlights** (`data/airports.dat`): unmaintained and ~7,700 airline airports only, but still the server's timezone source outside the US.

NASR has no timezone column (checked against APT_BASE.csv), hence computing zones from coordinates.

**Each FAA 28-day NASR cycle** (next: 2026-12-24, then every 28 days): `node scripts/update-nasr-airports.js` downloads the cycle's airports and fixes/navaids/SIDs/STARs/airways (via `build-navdata.js`) and restores the previous files if anything looks wrong (`--dry-run`, `--airports-only`, `--force`). Then `node scripts/build-airports.js`, commit, deploy with a restart.

**The app's copy, `public/airports.json`** (code → `[lat, lon]`, nothing else; the app gets zones from these coordinates with tz-lookup, and city names from the server). `build-airports.js` leaves out heliports, closed fields, seaplane bases and balloonports, and rounds to 4 decimals (~11 m): 72k entries, 1.9 MB, ~500 KB with Brotli. A left-out code is kept anyway if `resolveAirport()`'s fallbacks (last 3 letters, K + code, punctuation stripped) would otherwise send it to a different airport, so a missing code shows nothing rather than the wrong place. The server's tables (`data/airports.json`, `_aptCoords`) are untouched. It's served versioned like app.js (see docs/frontend.md); after rebuilding it, run `npm run build` so app.js links the new version.

## Resource usage (1 vCPU/1GB droplet)

**Memory**: usually 270-330 MB (up to ~380 MB), peaking over 500 MB during boot, and roughly 300 MB goes to everything else on the box. The feed queue was the source of the 2026-11-03 kills, see "Paced message processing". A 2 GB `/swapfile` (swappiness 10) is the safety net. `[mem]` lines in the pm2 log show rss, heap, feed queue depth and event-loop lag: every 5 minutes, or every 15 seconds above 500 MB. After any restart you didn't do, check `dmesg -T | grep "Killed process"`.

**What the memory is** (2026-11-16: heap snapshot of a local run without feeds, plus prod's /proc): ~80 MB Node, Express and libraries; ~30 MB airport tables (`_aptCoords` 15, `_airportCities` 9, `_aptTimezone` 4); ~17 MB route data (navdata `fixes` 15, procedures 2); the rest, ~150-200 MB, is the live feeds plus allocator memory kept after their churn. Without feeds it settles at ~130 MB. Packing the airport/route tables could save 15-25 MB but touches every lookup, so not done. `MALLOC_ARENA_MAX=2` (often 15-30 MB off Node on Linux) is untried.

**CPU**: ~46% of the one vCPU steady (2026-11-17), nearly all feed processing; pages answer in ~10 ms. Was 80-100% before the feed caches moved to SQLite.

**Logs**: Ubuntu's logrotate (`/etc/logrotate.d/pm2-dispatch`: daily, 7 compressed copies, copytruncate) rotates `/root/.pm2/logs/*.log`. pm2-logrotate was tried and removed: it kept ~72 MB resident. Logs from before 2026-11-17 (including printed login links) are archived in `/root/log-archive/` (root only).

**Server software**: Ubuntu 24.04 LTS (standard support to 2029). 26.04 is deliberately not taken in place; a fresh droplet is the safe route. Node is Ubuntu's `nodejs` 18.19.1: upstream end-of-life since April 2025, patched only through Ubuntu Pro ESM Apps (not attached as of 2026-11-17, 7 pending ESM updates). Planned: attach Ubuntu Pro, then Node 22 LTS from NodeSource (`npm rebuild` for sqlite3). TeamSpeak (`ts3server`) also runs on the droplet. Take a DigitalOcean snapshot before OS or Node changes.

Indexes exist on `segments.pilot_id`, `segments.departure_time`, `pilots.token`, `notifications.pilot_key`, `friend_requests.requester_key`/`.recipient_key`, `segments.route` (NetJets historical-duration lookup) — all `CREATE INDEX IF NOT EXISTS`, purely additive. `runActiveFlightPoller()`'s 15s loop calls `fetchLivePosition()` (checks STDDS/SWIM first) rather than unconditionally hitting the real rate-limited ADS-B API.

**Known, deliberately unbounded**: `GET /api/pilots/:key` returns a pilot's entire segment history with no date bound — the frontend assumes the full list is in `pilotsCache` for historical month navigation. Bounding this needs a paired client-side range-fetch change; not done.

## TFDM delay insight + "don't mark completed while still flying"

**Explicit, standing product principle**: the uploaded schedule is, and stays, the source of truth for when a flight is supposed to depart/land — it is never overwritten with real/estimated times anywhere. Only the *display-layer classification* of whether a flight is still active may use live evidence.

Real TFDM fields: `departureDelay.{predictedDelay,currentDelay,actualDelay}` (ISO-8601 durations, `actualDelay` preferred when populated), `tfdmFlightState` (`FILED`, `SCHEDULED`, `AT_STAND`, `RAMP_TAXI_OUT`, `AMA_TAXI_OUT`, `DEPARTED`, `EN_ROUTE`, `ON_FINAL`, `ARRIVAL`, `AMA_TAXI_IN`, `RAMP_TAXI_IN`, `LUAW`). `getFlightInfo()` (tfdm.js) returns the whole per-callsign entry (phase + delay + runway). `withTfdmInfo()` (live/tracking.js) attaches it to every live-position response regardless of which source actually answered position.

`isFlightStillActive(depMs, arrMs, nowMs, csig)` (app.html) is the single shared check used by grid, list, day-detail sheet, `renderMap()`'s month view + route popup + here-now pin, `renderAllPilotsMap()`, and `renderDayMap()`'s popup + here-now pin. Extends the active window to **`LATE_ARRIVAL_GRACE_MS` (90 minutes)** past the later of the scheduled arrival and TFMS's estimated arrival for that leg (`_legLateEta`, keyed by callsign + the leg's scheduled departure; see "A late leg stays open" below) *unless* a live poll has already confirmed parked (`_confirmedParked` Set — mirror of `_landedEarly`, which tracks landing *before* scheduled arrival). Delay is surfaced (`· Delayed Nm`) when `departureDelayMin >= 10`, only in the pre-cruise phase.

**Showing a leg as live is a separate question from the active window.** `isFlightStillActive()` only says a leg is worth polling and treating as possibly running. The green "In the air" needs a position fix (`_confirmedLive`); otherwise a leg shows `_confirmedDelayed` ("Delayed · ETD") or `_confirmedDue` ("Departure due"), or nothing until the first poll. `_legLiveState(cs, depMs, active)` (core/state.js) returns that answer (`live`/`delayed`/`due`/null) and the day-detail sheet uses it for its header, card colors and badge (`_legStatusBadge()`, element `[data-leg-status]`), which `startCalListLivePolling()` refreshes on every poll while the sheet is open. The grid and list compute the same three sets inline. The sheet used to say "▶ IN THE AIR" whenever the schedule clock was inside the window, so a delayed or departure-due flight read as live there while the grid showed it correctly.

**Deliberately unchanged**: `startLiveTracking()`'s own "give up after sustained misses" threshold is a different, independent heuristic (only fires when the flight genuinely can't be found at all) and was left as-is.

**Late legs on the maps.** Everything that measured from the scheduled arrival measures from the effective one (`Math.max(scheduled, _lateEtaFor(cs, dep))`): the day map's status window (`inWindow`, 4 h after it), and in `startLiveTracking()` the ghost ceiling (90 min after it), the `arrMs=` it sends, the "probably landed" miss threshold and the past-arrival give-up. Each of those ended or skipped Drew's GJS4414 (12/7): the day map never asked about it and its pin went to IAD, the Route Map tracker quit on its first poll, and three missed polls would have marked it parked everywhere.

**Same number, more than one leg: no extension.** `_noteLateEta()` and `_checkLateLegs()` skip NetJets callsigns and any leg whose pilot has another leg on the same callsign within 12 h (`_sameNumberNearby()`), so a turn day on one number can't keep leg 1 open on leg 3's estimate and track leg 3's flight. Those keep the schedule window. On the server, `lateLegTimes()` lets TFMS's `igtd` decide whenever it's present (each leg has its own); the origin match is only the fallback without one.

**An airline ETD is a gate time.** TFMS's `etd` is wheels-off, an airline schedule is gate departure, so `/api/flight-status` sends airline legs' `etd` as the estimated gate departure: TFMS's estimate minus its own planned taxi-out (`originalDeparture` − `igtd`, used when 1–60 min), `gateEtd()` in `lib/late-leg.js`. Before this every on-time flight read late by its taxi (Mark's DAL2403, 12/10: out 18:28, planned off 18:47, shown "Delayed · ETD 18:47"). NetJets legs keep their own times (no schedule). `tfmsDeparted` still reads the raw wheels-off time.

**Every late leg shows its delay.** `_checkLateLegs()` also asks about legs due in the next 12 h; a TFMS estimated departure 10+ min after the scheduled one (and within 12 h of it) goes in `_confirmedDelayed` for that leg, and the grid, list and day-map popup show "Delayed · ETD" on a leg before its scheduled time too (the popup adds the countdown to the ETD instead of "DEPARTS IN"). While any leg is late or in question it re-checks itself every 2 min (one timer per caller: `'cal'` grid/list, `'map'`), so a page left open picks up a server answer that changes. Drew's 12/7 day showed "departs in 27 min" behind a leg six hours late. The server's known origin for `lateLegTimes()` is TFMS's filed route, else TFDM's (GJS4422 RIC->IAD had no TFMS plan yet, only TFDM); with no origin known at all (right after a restart) TFMS's original scheduled departure `igtd` matching the leg's (within 30 min) proves it instead.

**A late leg stays open.** `_noteLateEta(cs, depMs, arrMs, times)` (core/state.js) records TFMS's estimated arrival for a leg when it is later than the scheduled one, unless the airline's touchdown time has passed, and only when the estimated departure falls between 30 min before and 12 h after that leg's scheduled departure (so a later flight on the same number can't hold it open). The grid/list poller feeds it from its `/api/flight-status` call. `_checkLateLegs(pilotKeys, rerender)` (live/flight-helpers.js), called from `render()` and `renderMap()`, catches legs whose window ran out before anything polled them: legs that departed in the last 18 h, past scheduled arrival + 90 min, not parked or landed early, one status call per leg, each leg at most every 2 min, re-rendering only when an answer changes the window. **Server side:** `/api/flight-status` drops a callsign's times once the leg is past its scheduled arrival + 90 min (`notStale`, they're likely a later flight on the same number), so past that point `lateLegTimes()` (lib/late-leg.js, `tests/late-leg.test.js`) decides: TFMS's per-leg record from this origin (NetJets), or an airline's callsign times when TFMS's own filed origin is this leg's origin, and in both cases an estimated departure between 30 min before and 12 h after the leg's `deps=` departure. The first deploy of the frontend half did nothing on prod for exactly this reason: the server sent no times for Drew's late legs (a stubbed local test couldn't show it). Before this, a leg read completed 90 min after its scheduled arrival on the grid, list and maps even when it hadn't left yet (Drew, 12/7: GJS4414 EWR->RIC and GJS4422 RIC->IAD ran 5.5 h and 4 h late).

## Durable flight-tracking evidence + the day map's `_legState()`

**Server-side evidence survives restarts.** `_everAirborneCallsigns`/`_parkedCallsigns` (with `_everAirborneOrigin`/`_parkedOrigin` per-leg origin tracking so a reused flight number's next leg doesn't inherit stale evidence), TTLs 22h/6h respectively (airborne was 12 h, shorter than a JFK→SIN). Since a restart restores sightings up to 22 h old, every use is per leg: `airborneForLeg(cs, depMs)` from the departure, `airborneBeforeArr(cs, arrMs)` from the arrival when that's all that's known (`/api/live-position`'s `hasBeenAirborne` and the filed-route answer). Otherwise yesterday's daily flight read as today's already flown. Persisted to SQLite via `logFlightEvent()` into `flight_log` (`callsign, day, origin, dest, airborne_at, parked_at, updated_at`, one row per callsign per UTC day, 7-day retention). `restoreFromFlightLog()` rehydrates both Sets 1.5s after server startup.

**A spot-in only parks a flight that could have arrived.** STDDS `spotin` is ignored at the leg's own origin when the callsign has no airborne evidence, because a delayed flight returning to a gate sends the same event.

**Parked detection is time-based** (`PARK_STILL_MS = 3 min` continuous stationary on the ground, tracked via `_groundStillSince`), not count-based. `isClearlyAirborne()` requires `onGround===false` AND (`altFt>2000` OR `speedKts>100`) — altitude alone misfires at elevated airports (PIT ~1200ft, DEN ~5400ft).

**ADS-B cache reuse**: `ADSB_CACHE_TTL` (16s, just over the 15s poller cadence) lets a client's own `/api/live-position` poll reuse the poller's own recent ADS-B-sourced result instead of redoing the slow dual-source race.

**Taxi trail**: drawn whenever on the ground with ≥2 points (not gated to "currently moving"), trimmed to the current leg via scheduled departure time, cleaned server-side (`cleanTrail()` — sorts merged SWIM+STDDS points, drops exact duplicates and single-point spikes). Taxi direction prefers TFDM's own phase (`TAXI_IN`/`ARRIVAL` vs `TAXI_OUT`) over the older poller-local fallback.

**`_legState(cs, dMs, aMs, landedEarlyFlag, pilotKey)` rule order** (day map popup + here-now pin, first match wins):
1. `landedEarlyFlag` true → `completed`
2. `_hasNewerLegStarted(pilotKey, cs, dMs)` true → `completed`
3. confirmed parked, gated on `depHasPassed` and not currently `liveSeen` → `completed`
4. `liveSeen` → `active`, unconditionally (authoritative even for a genuinely early departure)
5. airborne evidence exists, gated on `depHasPassed`, not yet past effective (schedule-or-TFMS-estimated) arrival → `active`
6. TFMS's real OOOI `airlineOnTime` has passed → `completed` (checked only after the two `active` rules above)
7. seen flying at all and past effective arrival → `completed`
8. never seen flying at all but 3 hours past effective arrival → `completed`
9. before scheduled departure → `scheduled`
10. departure passed, not seen flying, TFMS estimated departure ≥5min later than scheduled → `delayed`
11. departure passed, not seen flying, no delay estimate → `due`

Evidence (`etd`/`eta`/`airlineOnTime`/`airlineInTime`, confirmed-parked/airborne/live) is fetched in one batched call per render to `GET /api/flight-status?callsigns=...&origins=...`. TFMS's own estimated-times cache is separately disk-persisted (`cache/tfms-times.json`, 6h TTL).

**Same standing principle as above applies here too**: only the display-layer classification uses live evidence; the stored schedule is never changed.

Full discovery narrative for all of the above: `CLAUDE_HISTORY.md § Durable flight-tracking evidence`.

## Same-day round trip sharing one callsign

A callsign does not uniquely identify one leg — Kyle's corporate flights derive a callsign from the tail (identical for every leg on that tail the same day); Delta genuinely files the same real flight number both directions on some real round trips; Republic reuses a flight number the same day for an entirely different, CrewSync-unknown return flight. Current safeguards in place as a result:

- Background poller tracks tail-only (non-flight-number) rows too, filtered to just the relevant `airlineCode`s.
- `unparkIfNewLeg(cs, origin, depMs)` only clears the flag for a leg departing after the parked flight landed (45 min slack for an early push). Before 12/6 an earlier, finished leg of a reused flight number cleared it on every poll (Logan's SKW6497 LAX→SAT then SAT→LAX), so the landed later leg read "departure due". The poller passes each row's departure, and `/api/live-position` passes `depTime`. A leg scheduled after the park and departing within 30 min clears it **whatever its origin**. That's how a turn day (SUS→STL→SUS→STL, jet never shut down) gets a fresh state for each leg.
- **Evidence must be about this leg** (`parkedForLeg()`/`airborneForLeg()`): the parked and airborne flags are per callsign and hold the latest flight. For a given leg, a park counts only if it came after that leg's scheduled departure (5 min slack), and an airborne sighting (`_everAirborneAt` is the last sighting) only if it's no earlier than 90 min before it. The app sends each leg's departure: `deps=` on `/api/flight-status` (day map, grid/list poller) and `depTime` on `/api/live-position` (map tracker, grid/list poller). Without a departure nothing is filtered, as before. Earlier legs whose evidence was replaced fall back to the per-origin history (`legOverFrom`) and the time rules. Checked by replay (12/6): Logan's SKW6497 pair, a three-leg SUS/STL turn day with and without the middle leg seen, an early departure and a 3h delay.
- `unparkIfNewLeg()` prefers CrewSync's **own known scheduled `departure_airport`** over the live feed's own reported origin (which may not have arrived yet) when deciding whether a stale parked flag should clear. `/api/live-position` accepts an optional `?origin=` for this; `startCalListLivePolling()`/`renderDayMap()` always supply it.
- `_legState`'s parked/airborne rules are gated on `depHasPassed` (this leg's own scheduled departure has passed) — only `liveSeen` (rule 4) is intentionally ungated, to support a genuinely early departure.
- `_landedEarly` is keyed by `` `${callsign}|${scheduledArrMs}` `` (`_landedEarlyKey()`/`_isLandedEarly()`), not bare callsign, so two legs sharing a callsign can't contaminate each other's early-landing flag.
- Each `startLiveTracking()` poller carries a per-call instance id (see "ADS-B live tracking" above) so a superseded poller can't arm a stray timer or mark the wrong leg parked.
- `_hasNewerLegStarted(pilotKey, callsign, ownDepMs)` (shared helper) — if this pilot has another segment today sharing this callsign with a later scheduled departure that's already passed, the earlier leg is definitively `completed` and its own poller self-terminates. Pre-filters on the raw ISO date string within a ±48h window before doing any real per-segment work, for performance.
- `/api/flight-status`'s `live` list excludes anything in `parked` (mirroring `airborne`, which already did), so `parked:true` and `live:true` can't both be true for the same stale cache entry.
- **No position at all**: the map's `startLiveTracking()` checks `/api/flight-status` on its 3rd miss, then every 6th. When the airline's touchdown time (`airlineOnTime`, after the departure) has passed, it finishes the leg as landed, early if before the schedule. A never-found flight used to stay green until its scheduled arrival.
- **TFMS actual departure = airborne**: `getFlightTimes()` passes `etdType`. `/api/flight-status` lists a callsign as airborne when TFMS's departure for the leg is ACTUAL, has passed, and is no earlier than 90 min before the leg's `deps=` departure. The grid/list poller then shows an airborne leg with no position as in the air (`_airborneNoPos`), never delayed or due. Logan's SKW6315 LAX→TUS (12/6) read "Delayed · ETD" in the air: the restart had wiped positions and both ADS-B sources returned 429.
- TFMS's real OOOI `airlineOnTime`/`airlineInTime` is used as a last-resort "definitely landed" signal when the position-polling pipeline has nothing (checked after the live-tracking `active` rules so an actively-tracked taxi-in still shows active).
- Day-map popup shows "▶ TAXIING IN" instead of "▶ IN THE AIR" when `onGround` is true for a flight in the `live` list (scoped to the day-map popup only, not grid/list/day-detail).
- `matchesExpectedOrigin(data, expectedOrigin)` (live/tracking.js) — compares a live-feed-reported origin against the caller's own already-known scheduled `departure_airport`, applied at every mutation/read site: `fetchLivePosition()`'s STDDS/SWIM return paths, `/api/live-position`'s cache short-circuit and parked-recovery branch, `runActiveFlightPoller()`'s own parked-recovery branch, `/api/flight-status`'s `live`/`airborne`/`parked` arrays, and `restoreFromFlightLog()`. `isExpectedDay()`/`isExpectedOrigin()` reject a mismatched message's *entire* contents at ingestion in `tfdm.js`/`tfms.js`. `tfms.js` parses the real origin straight out of its own filed-route string (`routeOrigin()`) and caches it on `_latest[cs].origin`.
- The `origin-state` debug endpoint from this investigation was removed 2026-11-03.

Full bug-by-bug discovery narrative (8 distinct findings across 2026-10-09 through 2026-10-20): `CLAUDE_HISTORY.md § Same-day round trip sharing one callsign`.

## Field elevation and leg history

**Altitude is above sea level**, so it can't say a plane is at a field. `nearAirport()` (live/tracking.js, 5 nm) does: a SWIM fix under 50 kts near the leg's origin or destination is on the ground, and the NetJets frozen-landing rule accepts a fix near the destination as well as one under 1,500 ft. The airport data has no elevations.

**Labels**: on the ground at 50 kts or more reads "Landing" or "Taking off", not taxiing. STDDS already calls under 50 kts surface.

**Per-leg history** (`flight_leg_log`, `_legHistory`, one entry per callsign and origin): the airborne and parked state holds one leg per callsign, and the next leg clears it. `/api/flight-status` answers a leg from this history (`flewThenMovedOn`) only when the feeds say the number now departs elsewhere, there's no live position for this leg, and `legOverFrom()` finds it flew (airborne within 8h before to 12h after its arrival) and is over (parked after takeoff, or 90 min past arrival). TFMS shows a number's next plan before the current leg lands. NetJets legs use TFMS's per-leg store instead.

**Feeds only run on the droplet**: SWIM, STDDS, TFMS and TFDM connect only with `LIVE_FEEDS=1` in `.env`, set on the droplet and nowhere else. The logins are shared, so a local server would take the sessions from prod. Without it the app falls back to ADS-B.

**Airport compares**: `unparkIfNewLeg()` and `withEverAirborne()` compare origins with `norm3Airport()`. The schedule has TUS and the feeds KTUS, and a raw compare cleared the parked flag of nearly every landed flight on the next poll.

**Same callsign, later leg** (`_legState()`): a leg that hasn't departed doesn't take the callsign's live position while an earlier leg on it is still open (`_earlierLegOpen()`).

## Stuck "departure due" log

The app decides "departure due", so it reports it: `_reportStuckDue()` sends one report per leg shown due 20+ min after its departure, from the grid/list poller and the day map, with what the server told it. `POST /api/debug/stuck-due` (any login) adds the server's state for that callsign at that moment (`_stuckDueSnapshot()`: parked and airborne flags and their origins, `_legHistory`, TFMS flat and times, TFDM, the live cache, `flight_log` and `flight_leg_log` rows) to `stuck_due_log`, one row per callsign and departure, kept 7 days. Read it with `GET /api/debug/stuck-due?token=<admin>&days=N` (admin only). The pm2 log gets a `[stuck-due]` line per new row.

**Airline codes vs FAA codes**: a schedule can use an airline (IATA) code the feeds don't: SCE is the feeds' KUNV/UNV. Every origin compare goes through `sameAirport()` (airports.js): K stripped, `norm3Airport()`, or `aptKey()` (IATA → ICAO via `_iataToIcaoApt`, then `norm3Airport()`). It only adds matches. Per-leg history is keyed by `aptKey()`. Stored codes are never changed: the schedule feed would write them back.

### Trails: one leg, one radar at a time

**Which source answers** (`_fetchLivePositionRaw()`, live/tracking.js): SWIM first, ADS-B only as the backup. STDDS (STARS terminal radar, ASDE-X surface) when it has a fresh fix, since it is the more precise near an airport; SFDPS (ERAM en-route) once STDDS is 30 s behind it or gone; ADS-B only when SWIM has no live position (out over water, feeds down).

**One trail per leg.** SFDPS keeps a trail per GUFI: a position under a new GUFI starts a new trail (`trailGufi`, saved in `cache/swim-state.json`). STDDS has no GUFI on most reports, so it starts a new trail when the aircraft was last seen on the surface and then went quiet 20+ min (parked). An ADS-B head added in front of a SWIM trail (`/api/live-position`) is only the unbroken run into it, `legHead()`: a 15+ min gap is the aircraft parked between legs. EJA22's trail had run on from the BOS leg before (12/6).

**One radar at a time** (`lib/trail.js addTrailPoint()`). Several radars report one aircraft, each a second or more behind the others: ERAM centers either side of a boundary, terminal radar from more than one facility or sensor, surface radar. The trail follows one (`eram:ZNY`, `tais:MIA`, `asdex:MIA`), switching after it has been quiet 20 s, keeps points 4 s apart, and drops a sharp reversal within 15 s (two sensors under one label): the point nearer where the line came from is the late one. SFDPS points use the radar's `positionTime` when the message has it (the `[SWIM] trail fields` log line at startup says which fields arrive).

**ERAM and STDDS together** (`mergeTrails()`): near an airport both track the aircraft at the same moments, so sorting the two lists together alternated between radars. Terminal/surface points win, and an ERAM point stays only where STDDS has none within 30 s. Done whichever source answers position, so a departure keeps its taxi-out after STDDS goes stale. Before this, the zigzag was a comb of 524 reversals in 1,680 points (EJA22 into MIA). `tests/trail.test.js`.