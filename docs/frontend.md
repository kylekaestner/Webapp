# CrewSync: Frontend

Current behavior only. Past bugs and why things were built this way: `CLAUDE_HISTORY.md`.

## Key functions (grep these names)

| Function | File (frontend/src/) | Role |
|---|---|---|
| `initIdentity()` | core/identity.js | Auth check on load; sets myPilot/myViewer; calls `_syncPilotRoster()` before any pilot-dependent UI builds |
| `_applyIdentityUI()` | crew/visibility-and-profile.js | Shows/hides UI sections based on who's logged in |
| `_buildCrewVisibilityUI()` | crew/visibility-and-profile.js | Crew toggle switches — admin/viewer/demo only now |
| `renderFriendsPanel()` | crew/friends.js | Friends list + incoming/outgoing requests; for a real pilot also renders the crew-visibility toggle + Remove inline per row. Six rows, then it scrolls |
| `openFriendsPage()` / `_renderFriendsPage()` | crew/friends.js | Full Friends page from the Profile's "Friends" heading: search, airline, home, friends since, View Schedule |
| `render()` | views/render.js | Main calendar/list render dispatcher |
| `renderMap()` | maps/route-map.js | Single pilot monthly route map |
| `renderAllPilotsMap()` | maps/route-map.js | All-crew monthly map |
| `renderDayMap()` | maps/day-map.js | All-crew single-day map |
| `distanceProportionalArc()` | maps/route-map.js | Bezier-bowed great-circle arc for a single route (no de-overlap; `renderMap()` has no cross-route overlap handling at all) |
| `offsetArc()` | maps/route-map.js | Bezier arc with perpendicular offset — spreads multiple flights sharing an identical city pair (`renderDayMap()` only) |
| `inferAwayLayovers()` | schedule/load-pilot.js | Generates synthetic 'away' events for overnight non-home stays |
| `switchView()` | views/navigation.js | Switches between calendar/list/map/overlap views |
| `switchOverlapTab()` | crew/off-days.js | Crossings ↔ Off Days tab switch |
| `computeOverlap()` | crew/crossings.js | Crossings pipeline (fetch → buildGroundPeriods → classify → render). A card's date and Today/Tomorrow are the date at the crossing's airport (`dateAtAirport()`), not the browser's |
| `buildGroundPeriods()` | crew/crossings.js | Inside computeOverlap; emits ground windows per pilot |
| `computeOffDays()` | crew/off-days.js | Off Days pipeline |
| `renderCommonOffSection()` | crew/off-days.js | Renders off day rows + filter chips |
| `showDayDetail()` | views/day-detail.js | Opens day detail bottom sheet for a date key |
| `handleUpload()` | schedule/parsers-and-upload.js | File upload handler → `uploadPilotSchedule()` |
| `submitAddFlight()` | modals/add-flight.js | Saves manual flight from add-flight modal |
| `flightAwareLink()` | live/flight-helpers.js | Wraps a flight ident in a FlightAware tracking link, gated by `flightAwareEligible()` (departed or within 48h) |
| `startLiveTracking()` | live/live-tracking.js | ADS-B/SWIM poll loop for one callsign; adaptive cadence |
| `startCalListLivePolling()` | live/calendar-list-polling.js | Polls `/api/live-position` for `[data-live-callsign]` elements in cal/list every 15s |
| `setupMobileGestures()` | ui/feedback-and-gestures.js | Registers swipe + pull-to-refresh handlers |
| `renderIntel()` | crew/intel.js | Crew Intel dispatcher → airports / map / detail sub-renders |
| `renderIntelMap()` | crew/intel.js | Leaflet thumbtack-pin map for intel entries |
| `renderIntelAirports()` | crew/intel.js | Airport card list for Crew Intel |
| `renderIntelDetail()` | crew/intel.js | Per-airport intel tip cards |
| `saveIntelTip()` | crew/intel.js | POST/PUT intel entry to `/api/intel` |
| `openAdminPanel()` | admin/admin.js | Admin users panel + dashboard tab |
| `saveUser()` | admin/admin.js | Admin add/edit user → POST/PUT `/api/pilots` |
| `initServiceWorker()` | pwa/notifications.js | Registers `/sw.js`; listens for `OPEN_OVERLAP` message |
| `initPushNotifications()` | pwa/notifications.js | Decides whether to subscribe or show prompt |
| `subscribeToPush()` | pwa/notifications.js | Gets VAPID key, creates push subscription, POSTs to server |
| `updateCrossingAlert()` | pwa/notifications.js | Updates badge count + crossing modal from computed overlaps |
| `loadNotifications()` | pwa/notifications.js | Fetches `/api/notifications` and updates bell badge |
| `_legState()` | maps/day-map.js (inside renderDayMap) | Day map's unified per-flight status resolver (see "Durable flight-tracking evidence" below) |
| `_hasNewerLegStarted()` | live/flight-helpers.js | Shared helper: has this pilot's same callsign already started a later-scheduled leg today |
| `isFlightStillActive()` | core/state.js | Shared grid/list/day-detail/map "is this flight still active" check (90min grace past scheduled arrival, see "TFDM delay insight" below) |

## Core state and identity (frontend/src/core/ and nearby)

```js
PILOT_KEYS / VALID_PILOTS   // same array ref; starts EMPTY for a real session, populated
                             // entirely by _syncPilotRoster() from /api/pilots-directory
                             // (demo mode starts with its 5 fake pilots, _DEMO_ROSTER)
PILOT_HOME   // { [key]: homeAirport } -- populated from DB by _syncPilotRoster()
             // (data.home_airport || PILOT_HOME[key]) is the safe pattern
pilotsCache  // { [pilotKey]: apiResponse } -- populated lazily; persists for session
             // NOT cleared on Refresh button -- only on page reload or upload
METRO_GROUPS // airport -> metro key (LGA/EWR/JFK/TEB -> 'nyc', SUS/STL -> 'stl', etc.)
LAYOVER_MS   // 5 * 3600000 -- threshold for a "real" layover vs transiting
PILOT_HOME_AIRPORTS // kyle: ['SUS','STL'] -- Kyle's dual home-metro exception; everyone
                     // else has exactly one. Deliberately hardcoded (no second-home column).
```

```js
myPilot   // pilot_key of the logged-in pilot, or null
myViewer  // key of view-only user, or null
// Admin: myPilot === null && myViewer === null
```

`getCrewVisible()` → visible pilot keys: `visiblePilotKeys()` (self + friends, or everyone for admin/viewer) minus `_hiddenCrew`. Default is **visible** (docs/backend-admin.md "Friends system"). `_buildCrewVisibilityUI()` builds the "Your Crew" toggles for admin/viewer/demo only; real pilots get the toggle inline in the Friends panel.

## `#view-overlap` layout (important for iOS scroll)

Must be flex column with filter bar OUTSIDE the scroll container:
```
#view-overlap (display:flex; flex-direction:column; overflow:hidden)
  ├── #overlap-header        (shrink-0)  ← sticky header + tabs
  ├── #offday-filter-bar     (shrink-0)  ← pilot chips, Off Days only
  └── .flex-1.overflow-y-auto            ← scrollable content
```
Moving the filter bar inside the scroll container breaks iOS horizontal scroll (snaps back).

## Touch gesture system

Two swipe handlers registered in `setupMobileGestures()` (frontend/src/ui/feedback-and-gestures.js):

**Calendar / List month swipe** — main content element. Horizontal swipe (|dx| > 60, more horizontal than vertical by 1.8×) → changes month. Calendar/list views only.

**Overlap tab swipe** — `#view-overlap`. Same thresholds. Swipe left → Off Days; swipe right → Crossings. **Critical:** ignores touches originating inside `#offday-filter-bar`:

```js
overlapEl.addEventListener('touchstart', e => {
    if (e.target.closest('#offday-filter-bar')) { oxStart = null; return; }
    oxStart = e.touches[0].clientX; oyStart = e.touches[0].clientY;
}, { passive: true });
overlapEl.addEventListener('touchend', e => {
    if (oxStart === null) return;
    const dx = e.changedTouches[0].clientX - oxStart;
    // ...
}, { passive: true });
```

## Splash screen (`#splash-screen`)

Markup in `frontend/app.template.html`. Full-screen overlay while the app initializes; fades out once identity is resolved. Logo: `<img class="splash-plane" src="/icon.svg">` (72×72, rounded, floating animation — not an emoji, don't revert). Title "CrewSync", subtitle "Crew Scheduling", three pulsing blue dots. Dismissed via `splash-hide` (fade) then `splash-gone` (display:none). Repurposed for identity-resolution failure: `_showIdentityError()` shows red subtitle text + a Retry button instead of proceeding with an unresolved identity.

## Branding assets

| File | Usage |
|---|---|
| `public/icon.svg` | App icon — dark navy bg, white plane pointing NE. Splash screen, crew roster header, favicon |
| `public/icon-192.png` | PWA manifest icon (192×192) |
| `public/icon-512.png` | PWA manifest icon (512×512) |
| `public/apple-touch-icon.png` | iOS home screen icon |

Use `<img src="/icon.svg">` with `border-radius` to match the rounded-square style for any new logo placement. Don't use emoji or generic plane glyphs.

## Switching crew (`loadPilot()`, schedule/load-pilot.js)

- **Cached first:** if `pilotsCache[pilot]` has a schedule, it's drawn immediately (no loading overlay), then refreshed from the server in the background and drawn again only if it changed, new city names arrived, or the landed-early set grew (a second render would reset list scrolling for nothing).
- **Last tap wins:** each call takes a number (`_loadPilotGen`); a response for an older tap is ignored. Before this, a slow response for an earlier tap could land last and show that schedule under the newer name.
- `_reloadLandedEarly()` runs alongside the schedule fetch, not after it.
- **Crew pre-load:** after the first schedule is up, `_prefetchCrewSchedules()` loads the other visible crew (`getCrewVisible()`) one at a time at idle, with their city names (once per session, never replacing loaded data, skipped with data saver).
- Headless Chrome with 150 ms latency: ~380 ms per switch before, ~20 ms after (first visits included).

## Calendar grid rendering (`render()` → grid branch)

Status pill in the cell header: on phones (below `md`) the long ones show short (TRAINING→TRN, HARD OFF→HARD, SOFT DAY→SOFT, ON TOUR→TOUR, ON CALL→CALL), since an 8-letter pill beside a two-digit day runs past a ~50px cell. Wider screens show the full word.

NetJets tour days with no legs yet: a NetJets pilot usually doesn't know a tour's legs ahead, so a tour day where the pilot is away from home (an 'away' segment) reads `ON TOUR · APT` (grid tag, List row, day-detail "On Tour · APT") instead of AWAY. On tour wins over away only for the ON TOUR label (`_onDutyDefaultLabel`, manual_netjets); airline pilots still get AWAY.

`render()` (frontend/src/views/render.js) rebuilds whichever view is active. It does **not** fetch — call `loadPilot()` first.

**Grid mode logic per calendar cell:**
1. Walks every day in the month; filters `segments[]` by **local** departure/arrival date (`flightLocalDate()`, not raw JS date). Classifies: Hard Off > Vacation > Flying > Reserve > Away (inferAwayLayovers) > personal-away > Off.
2. Border/background: `border-red-600 bg-red-700/80` Hard Off; `border-blue-500/30 bg-blue-500/10` Flying; `border-amber-400/30` Reserve; `border-yellow-500/40 bg-yellow-900/20` Away layover.
3. Flight items sorted chronologically; data attributes `data-dep-time`, `data-arr-time`, `data-tail`, `data-trip`, `data-flight`, `data-live-callsign`.
4. Active flights (`isFlightStillActive()`, see "TFDM delay insight" below): `active-leg` class + `data-live-callsign` for `startCalListLivePolling()`.
5. After render: `attachTooltips()` wires hover tooltips; `startCalListLivePolling()` starts polling.

**Mobile grid:** compact cells (52–96px), text-only flight pills, status pills hidden.

**Perf rule — never accumulate `innerHTML +=` in the day loop.** Build a local string, assign to `innerHTML` once after the loop (history: `CLAUDE_HISTORY.md § Calendar grid rendering`).

**Auto-scroll to a live leg.** Grid branch scrolls any `.flight-item.active-leg` into view (`block: 'nearest'`) after rendering, deferred to `requestAnimationFrame` (must be deferred — see history).

**Overnight/red-eye indicator (grid only).** A flight whose local dep/arr dates differ gets a 🌙 marker on both day cells (and on the date in between for a westbound date-line crossing, marked "arr"), with `data-redeye="dep"`/`"arr"` feeding a custom tooltip explanation. **Never use a native `title=` on `.flight-item`** — it visibly collides with the custom tooltip. Extended to reserve shifts that cross midnight (same marker, worded for an on-call shift). Scoped to the monthly grid only.

**Block totals.** A Block Hours toggle in the profile sheet, off by default and available to everyone but demo (`cs_block_totals`, per device) adds the day's total to the top row of desktop grid cells, between the date and the status tag (they don't fit on a phone), and to the day detail, plus `T` (tour total) on a NetJets tour's last day and on every tour day's detail. Worked legs only: no deadheads, commutes, personal or cancelled legs, and a leg counts on its local departure day. `_blockByDay()` runs once per render. Tour totals only count legs that exist so far, because NetJets legs appear about a day ahead. Airline trips have no tour total.

## List view rendering (`render()` → list branch)

**Room for the bottom nav on the map (phones):** `#view-map`'s bottom padding is `var(--nav-overlap)`, measured by `_syncNavOverlap()` (views/navigation.js) as how far the fixed nav covers `<main>`, never a fixed number: navs differ in height between iPhones. 

**Never use `scrollIntoView()` on the calendar views.** It scrolls every ancestor, and iOS Safari also moves the page itself (nothing overflows, so desktop browsers never show it): the crew names slide under the fixed header and the map mode bar under the bottom nav, and it carries into the next view. The list opens on today by setting `#view-list`'s own scrollTop; grid live legs scroll only their day's list. `_resetPageShift()` (views/navigation.js) puts the page, the column and `<main>` back to 0 on every view switch.

Each NetJets tour day shows its saved tour tail under the status (`_tourTailForDay()`) and has an Edit button, from the same `_tourEditButton()` as the day detail. List days have no tap action of their own.

Iterates every day in the month. Day header block with status badge. Flight rows (`.flight-row`) sorted by departure time: route pair, local dep/arr times with tz abbreviation, block time, tail/flight#, layover duration between consecutive legs. Ground legs (type='ground') appear as subdued `VAN ORD→MDW` rows. Reserve slots appear as amber "ON CALL" rows. Past days get `.list-past` (grayscale + dimmed); today highlighted. `layoverLabel(gapMins, atHome, sameDay)` shows overnight duration if >30 min and not at home; suppresses label if >30h at home. `sameDay` is `!_groundSpansNight(arr, dep, apt)` (views/tooltips.js) everywhere (grid, list, day detail, tooltips, here-now pin): a night is a change of local date, or 8+ h on the ground across 04:00 local. Drew landed RIC 00:45 on 12/7 and left that afternoon, the same date, and it read as a turn. The 8 h floor keeps red-eye style sits (land 01:00, out 05:00) as turns.

## Day detail sheet (`showDayDetail(dateKey)`)

Opens `#day-detail-sheet` (bottom sheet mobile, centered modal desktop). Built from the same `segments[]` slice as the grid: header status (HARD OFF / IN THE AIR / FLYING / ON CALL / DAY OFF) + date; flight cards (route, times, block, tail#, trip#, DH badge, layover to next leg); reserve cards; ground leg cards; training and vacation cards; manual flights and those cards get Edit/Delete (only if `canEdit()`); a day with nothing else shows a centered status, skipped when a training or vacation card already covers it; live flights show `▶ LIVE` + `deriveCallsign()`.

The live leg's card also shows the speed and altitude line. It starts from the grid/list's `live-<callsign>` element, and `startCalListLivePolling()` keeps it updated through `data-live-mirror`.

`canEdit()` → true if `myPilot === currentPilot` or admin.

## Pull-to-refresh (`setupMobileGestures()`)

Registered on `#view-grid`/`#view-list`. `touchstart`: `ptrActive = el.scrollTop === 0`. `touchmove`: scales/rotates `#ptr-indicator`; at 70px pull → `ptrTriggered`. `touchend`: triggered → `loadPilot(currentPilot)` + toast; else horizontal swipe → `changeMonth()`. `#ptr-indicator` is a fixed 36px circle tracking pull distance.

## Notifications system

### Push notifications
Service worker `/sw.js` registered by `initServiceWorker()`. `initPushNotifications()` → `subscribeToPush()` if already granted, else shows `#notif-prompt-sidebar`. Server sends push on crossings via `broadcastCrossingNotifications()`. SW message `{type:'OPEN_OVERLAP'}` → `switchView('overlap')`. `PUSH_ENABLED` gates the feature; `myToken` ties a subscription to a pilot.

### In-app crossing alerts
`updateCrossingAlert(overlaps)` (~8132): filters to overlaps involving `myPilot` within `XALERT_BADGE_WINDOW` (48h), cross-referenced against `localStorage['cs_xacked']` for unread badge count. Within `XALERT_MODAL_WINDOW` (24h) and not yet shown this session → `#crossing-alert-modal` once per session. `ackMyCrossings()` on opening crossings clears the badge.

### Notification panel (`#notif-panel`)
Bell icon → `loadNotifications()` (`/api/notifications?token=…`). Clicking a notification → `switchView('overlap')` + `PATCH /api/notifications/read`. `navigator.setAppBadge()` where supported (iOS 16.4+).

## Crew Intel view (`#view-intel`)

**State**: `_intelAll`, `_intelView` (`'airports'|'map'|'detail'`), `_intelDetailAirport`, `_intelFilter.category`, `_intelSearch`, `_intelMap`.

**Views**: airports list (`renderIntelAirports()`, alphabetical cards, color-accented border), intel map (`renderIntelMap()`, Leaflet thumbtack pins, red = mixed category), detail view (`renderIntelDetail()`, per-airport tip cards with category filter pills).

**Speed**: `loadIntel()` renders what's already in `_intelAll` (startup fills it, city names included), then refetches and redraws only if the data changed. `renderIntelMap()` keeps the live map when `_intelMapKey` matches and its element is still on the page.

**Data flow**: `loadIntelCounts()` → `_intelAll`; `saveIntelTip()` POST/PUT `/api/intel`; `deleteIntelTip()`; `voteIntel(id, vote)`.

**Category colors**: hotel=`#60a5fa`, food=`#fbbf24`, activity=`#4ade80`, tip=`#c4b5fd`; mixed pin=`#ef4444`.

**Clutter filters (both default ON)**, read through `_intelVisible()` everywhere entries are rendered or counted: `_intelHideGeneric` (regex-matches national park/monument/historic-site/seashore/memorial naming), `_intelHideEmptyActivity` (any `activity` entry with a blank body — ~70% of all activity entries have no body). Each persists its own `localStorage` toggle, `'0'` = off.

**Voting** (`intel_votes`, `UNIQUE(intel_id, pilot_key)`, upserted; a cleared vote deletes the row). `GET /api/intel` attaches `score` (SUM) and, with a token, `my_vote`. Sort order is by `score` descending (ties → newest first), not grouped by category — category pills still filter. **Redaction**: entries at or below `INTEL_REDACT_THRESHOLD` (`-3`) collapse to a one-line "Downvoted by the crew (N) — tap to view anyway" placeholder in the detail view only (`_intelExpandedRedacted`, in-memory, not persisted) — doesn't affect `_intelVisible()`, airport totals, or map pin counts.

## PWA / service worker

**tz-lookup loads async** (`<script async>` in the template head, pinned 6.1.25): it used to block the first draw. `airportTz()` returns null until it's in (as before airports.json arrives) and only caches successes; its `onload` calls `_onTzLookup()` (time/airport-time.js), which redraws once if the airport data is already loaded. Headless Chrome with tz.js held back 3 s: calendar drawn at 159 ms instead of 3.6 s, and the same 68 time-zone labels once it loads.

**Map libraries load on first use** (`ensureMapLibs()`, frontend/src/maps/map-core.js): Leaflet 1.9.4, MapLibre GL 4.7.1 and the Leaflet-MapLibre bridge (~950 KB) aren't in the page any more. `initMap()` (Map tab) and `renderIntelMap()` (Crew Intel) wait for them, then draw; every other map function only runs after `initMap()` has created `map`. Their CSS is inserted before the page's own `<style>` so the app's Leaflet overrides still win. MapLibre is optional (raster fallback via `_canDrawVectorMap()`). A failed load shows a toast and retries on the next map open. **Warm-up:** 1.5 s after the page's load event, when the browser is idle, `ensureMapLibs(true)` loads them in the background (quietly; skipped on data-saver connections), so launch stays fast and the first map open usually doesn't wait. **Prewarmed map:** once they're in, `_prewarmMap()` also creates the main map ahead of time in `#view-map.map-prewarm`: **in its real place at its real size** (absolute, `inset:0` over `<main>`, which every view fills; on phones the same flex layout and bottom padding as the active view), invisible, untappable, `z-index:-1`. **Never build it at a different size** (the first version was full screen off to the side): iOS Safari kept that size on the first real open, the map ran down behind the bottom nav and hid the My Routes / Day / Month bar until something re-laid out the page. Chrome and desktop WebKit didn't show it; checked since by asserting the prebuilt `map.getSize()` equals the shown one (iPhone 14 Pro Max, SE, iPad both ways, desktop). The Intel map can't be built in place (its container is replaced by the list), so `_prewarmIntelMap()` skips iOS (`_IS_IOS`). and lets the basemap load (until MapLibre is idle, max 10 s). That's the same state as having opened Map once and gone back. `switchView('map')` removes the class and calls `map.invalidateSize()`. Measured in headless Chrome: first Map open 1,230 ms before, 19 ms after (phone size too); tapping Map before the warm-up finishes still works (300 ms after launch: 1,016 ms; at 1.8 s: 653 ms). **Crew Intel map** (`_ensureIntelMap()`, crew/intel.js): one map for the session, same basemap, US start view (zoom 4) and credit line as the main map. Its element (`#intel-map-el`) persists and is moved into `#intel-content` when the map view shows (list/detail overwrite that container); only the `_intelPins` layer is redrawn when the pins change, and switching to the list no longer destroys it. `_prewarmIntelMap()` creates it off-screen in `#intel-map-holder` after the main map's prewarm. Chrome: first Intel map open 2,567 ms -> 110 ms (including fetching the tips), list -> map 484 -> 92 ms. **New code that uses `L.` outside those paths must call `ensureMapLibs()` first.** The page only has `prefetch` hints for the libraries.

**How app.js, app.css and airports.json are served** (`sendVersionedAsset()`, registered before the static files): pre-compressed once per version like app.html. airports.json is linked from app.js (`loadAirportDB()`, the build fills in `@@AIRPORTS_VERSION@@`), so a returning launch reads it from the browser's disk cache with no request. The page links them as `?v=<content hash>` (sha256 of the file, first 12 hex, computed the same way by the build and the server). When `v` matches the current file: `public, max-age=31536000, immutable`, so the browser never re-asks. Any other `v` (a page loaded just before a deploy) gets the current file with `no-cache`, so a wrong version is never cached under that URL.

**How app.html is served** (`sendAppHtml()` in server.js, for `/app` and `/demo`): `Cache-Control: no-cache` plus a content-hash ETag. The browser keeps its copy but checks on every open, and gets a `304` (no body) when nothing changed, so a deploy shows up on the next open, including the iOS home-screen app. The server compresses the file once per version (gzip right away, Brotli about a second later, off the main thread) and re-reads it when its size or modified time changes, so a `git pull` needs no restart. Other HTML pages get `no-cache` with Express's own ETag. **Don't go back to `no-store`**: it re-sent the whole 1 MB file on every open.

**Service worker `/sw.js`**: registered on every load; handles background push (parses payload, shows system notification); on click sends `{type:'OPEN_OVERLAP'}` → Crossings tab.

**PWA install prompt (`#pwa-prompt`)**: shown on mobile when not in `standalone` mode. iOS: manual "Add to Home Screen" instructions (no native API). Android: `beforeinstallprompt` → `pwaInstall()`. Dismissed state in `localStorage['pwa_dismissed']`, not shown again for 7 days.

**Auto-refresh on resume** (in `<head>`, runs before any scripts):
```js
if (document.visibilityState === 'hidden') hiddenAt = Date.now();
else if (hiddenAt && Date.now() - hiddenAt > 5 * 60 * 1000) window.location.reload();
```
Refreshes after 5 minutes backgrounded.

**Manifest**: served with `?u=TOKEN` from the `<link rel="manifest">` tag injected in `<head>`.

## UI components and modals reference

| Element | Opens via | Purpose |
|---|---|---|
| `#day-detail-sheet` | `showDayDetail(dateKey)` | Day events bottom sheet |
| `#add-flight-modal` | `openAddFlight()` | Add/edit manual flight |
| `#edit-ground-modal` | Edit button on ground leg card | Edit ground transfer |
| `#schedaero-modal` | "Sync Schedaero" button | Kyle's Schedaero sync |
| `#drew-ics-modal` | "Sync Schedule (Drew)" button | Drew's RosterBuster ICS URL |
| `#ics-sync-modal` | "Sync Schedule" button | Generic ICS URL |
| `#mobile-upload-sheet` | Mobile nav Upload button | Mobile upload/sync |
| `#profile-sheet` | Avatar button / sidebar identity row | Identity, link, crew visibility, notifications, Feedback ("Report a Problem or Request", pilots and view-only accounts) |
| `#report-modal` | Profile → Feedback | Contact Admin: one text box, Send (profile/report.js; read in Admin → Reports, docs/backend-admin.md) |
| `#admin-panel` | Profile → "Manage Users" | User list + dashboard |
| `#edit-user-modal` | "+" or Edit in admin panel | Add/edit pilot or viewer |
| `#overlap-detail-modal` | "Also Nearby" row tap | Expanded crossing detail |
| `#crossing-alert-modal` | Auto, once per session if crossing within 24h | Crossing alert |
| `#intel-modal` | "+ Add" in Crew Intel | Add/edit intel tip |
| `#notif-panel` | Bell icon | Notification history |
| `#confirm-modal` | `showConfirm(title, body)` | Destructive action confirmation |
| `#overlap-help-modal` | "?" in Crossings | Crossings type explanation |
| `#intel-help-modal` | "?" in Crew Intel | Crew Intel explanation |
| `#grid-help-modal` | "?" in Calendar | Color coding help |
| `#list-help-modal` | "?" in List | List view explanation |
| `#map-help-modal` | "?" in Map | Map modes explanation |

**Bottom sheet swipe-to-dismiss**: `setupSheetSwipe(panelEl, dismissFn)` — dragging down >80px dismisses with a 220ms slide-out.

## Layout structure

```
body (flex row, 100dvh)
  #sidebar (hidden md:flex, 256px)        ← desktop nav + pilot list + upload section
  div.flex-1 (main content column)
    header (desktop or mobile)
    #empty-schedule-banner                 ← own empty schedule; button → openAddSchedule() (docs/schedule-logic.md "Skipping the schedule step")
    #mobile-pilot-bar                      ← horizontal scroll pill nav (mobile only)
    #mobile-next-trip                      ← next flight strip (signed-in pilots)
    main.flex-1
      #view-grid    .view-section          ← calendar
      #view-list    .view-section          ← list
      #view-map     .view-section          ← map + mobile mode bar
      #view-overlap .view-section          ← crossings + off days
      #view-intel   .view-section          ← crew intel
    nav.mobile-nav                         ← fixed bottom: Grid, List, Map, Overlap, Intel, Upload
```

Only one `.view-section` has `.view-active` (display:block/flex) at a time. `switchView()` swaps the class. View fade-in is a 0.14s CSS animation on `.view-active`.

**Desktop sidebar**: collapsible via hamburger `toggleSidebar()`. `#sidebar.sidebar-hidden` sets width:0, overflow:hidden, opacity:0 with CSS transition.

## Color constants (pilot colors)

Used in Crew Intel, map legend, sidebar avatar circles, mobile pill active state, flight card accents:
```js
PILOT_COLORS = {
  kyle: '#3b82f6',   // blue-500
  adam: '#2dd4bf',   // teal-400
  sam:  '#f97316',   // orange-500
  logan:'#818cf8',   // indigo-400
  drew: '#fb7185',   // rose-400
}
```
These live in the `pilots.color` DB column now (see "Pilot roster is fully DB-driven") — the object above is just the current values. A pilot without one gets the first unused color from `_assignColor()` (core/roster.js), then a hash once those run out. Colors are used as rgba, e.g. `#3b82f6` → `rgba(59,130,246,0.15)` for avatar circle background.

**Per-viewer crew colors** (`_resolveCrewColors()`, core/roster.js, run at the end of every `loadFriends()`). A pilot's color is the same for everyone, so with many pilots two of one viewer's friends can match or nearly match. Each viewer's app fixes it for itself: self first, then friends oldest friendship first (`since`), keep their own color unless it is under 12 apart (OKLab ×100; pairs under ~9 read as the same) from one already kept. The rest take the `_CREW_PALETTE` color (11 colors, every pair ≥12 apart) farthest from everything shown. Replacements are picked after deciding who keeps theirs, so a replacement never pushes out a later friend's own color. A newly added friend is the one that moves. Display only, nothing saved: `_ownColors` holds each pilot's own color, and a pilot always sees their own color for themselves. Pilots don't pick colors. Skipped for admin (sees everyone) and demo (fixed colors).

## UI theme (server branch — aviation boarding pass style)

### Flight cards (day detail sheet + list view)
- `.bp-card` — boarding pass container, `overflow:hidden`, `border-radius:16px`
- `.bp-apt-code` — 38px monospace airport code (30px mobile)
- `.bp-top-bar` — 3px accent gradient bar at card top
- `.bp-tear-line` / `.bp-stub` — dashed separator + stub section with flight meta + barcode decoration
- `accentColor` hierarchy (day detail & list): `isActiveLeg → #22c55e` > `isPersonal → #a78bfa` > `isCommute → #f59e0b` > `PILOT_COLORS[currentPilot]`

### Sidebar pilot buttons (`#sidebar-pilot-list`)
- `.pilot-avatar-btn` — full-width button with colored initials circle (`w-7 h-7 rounded-full`) + name
- Circle uses `PILOT_COLORS[pilot]` rgba (hardcoded in HTML, must match JS constant)
- Active state set by `loadPilot()`: `btn.style.background = pc + '1a'`, `btn.style.borderColor = pc + '55'`

### Mobile top header (`header.md:hidden`)
- Contains identity avatar (`#identity-avatar`), month info (`#mobile-header-month-info`), prev/next month (`#mobile-prev-btn`/`#mobile-next-btn`), bell (`#notif-bell-btn-mobile`), help, add-flight (`#btn-add-flight-mobile`).
- Calendar-specific controls hidden via `style.display='none'` on `overlap`/`intel` views (`switchView()`'s `calView` check) — only avatar/bell/help remain.
- Height: `calc(env(safe-area-inset-top) + 56px)`, `padding-top: calc(env(safe-area-inset-top) + 6px)`. Fully opaque `bg-black`, no `backdrop-blur-md`. Status bar style is solid `black` (`apple-mobile-web-app-status-bar-style`), not translucent. These values are empirically settled, not spec-derived — full iteration history (and the on-screen-readout diagnostic technique worth reusing for future iOS rendering reports) is in `CLAUDE_HISTORY.md § Mobile header padding`.
- No light mode exists anywhere in the app (was built and fully removed).
- `#mobile-header` is `position: fixed` in the installed app, with its parent keeping the same space. iOS 26.1 and later draw a blur over the top of a Home Screen web app, reaching past the status bar. WebKit reportedly skips it for a solid fixed or sticky bar at the top edge, and a normal header doesn't count. A band covering only the status bar stopped the smear there but not the blur below it.
- **iPad / wide screens as a Home Screen app** (768 px and up, landscape or portrait) get the desktop layout, which has no header of its own for the status bar: `html.is-pwa body[data-fullheight]` gets `padding-top: env(safe-area-inset-top)` (frontend/styles.css), pushing the sidebar and header below the clock. Phones keep `#mobile-header`'s fixed bar. Checked in headless Chrome with a simulated 24 px inset (`Emulation.setSafeAreaInsetsOverride`): sidebar and header move from 0 to 24 px, the page still fits the screen exactly.
- `<body style="height: 100dvh" data-fullheight>`, with a `100lvh` override only under `html.is-pwa` so the installed app reaches the true bottom edge. In a browser, `lvh` ignores the bars and pushes the page off screen.
- Bottom nav uses a flat `12px` bottom padding (not `env(safe-area-inset-bottom)`), with matching content-reservation padding below it (grid/list `70px`, map mode bar `68px`).
- `#current-month-display-mobile` must stay `whitespace-nowrap overflow-hidden text-ellipsis` with `min-w-0` on its flex parent — a wrapped long month name pushes its block above the safe-area boundary (looks like a rendering glitch, isn't).

### Mobile nav bar (`.mobile-nav`)
- Each button `56px` tall, `.mbtn-icon-wrap` (38×28px, `border-radius:10px`) wraps the SVG.
- Active: `.mbtn-active .mbtn-icon-wrap` → `background: rgba(59,130,246,0.13)`, icon/label `#3b82f6`.
- Top indicator line (`.mbtn::before`): 2px `#3b82f6`, animates width 0→28px on active.

### Mobile pilot pills (`#mobile-pilot-bar`)
- Active pill uses `PILOT_COLORS[pilot]` (border + color + background) via `loadPilot()` JS.
- Inactive: `border-zinc-700 text-zinc-400`.

## Year in Review / Wrapped (`#view-wrapped`, frontend/src/wrapped/wrapped.js)

Opens for every pilot on `WRAPPED_OPENS` (2026-12-15); before that only admin and `WRAPPED_PREVIEW_PILOTS` (kyle), both in wrapped.js and in server.js (keep the two lists the same). `wrappedAvailable()` gates the Profile button (`#wrapped-profile-section`) and `/app?wrapped`. Viewers and demo never get it.

**"Ready" popup** (`#wrapped-ready-modal`, `maybeShowWrappedPopup()`): shown once per pilot from `WRAPPED_OPENS` on, 1.2 s after the app opens. It shows to real pilots only, not admin, viewers or demo. `WRAPPED_PREVIEW_PILOTS` get it before `WRAPPED_OPENS` too, to try it (still once; to see it again, set their `wrapped_seen` back to NULL). Open or Later (or opening Year in Review any other way once it's live) calls `POST /api/wrapped/seen`, which stores the year in `pilots.wrapped_seen`. `/api/pilots/by-token` returns it as `wrappedSeen`, so the popup doesn't come back on another device. A new year's Year in Review shows it again once `WRAPPED_OPENS` moves to that year.

- **Data**: one `GET /api/wrapped` (docs/backend-admin.md), no stats computed in the browser. Admin views the current pilot with `&pilot=`.
- **Slides** (`_buildWrappedSlides()`): about 19, each skipped when it has nothing to say: intro, block hours, legs, distance (ring of laps around Earth), route map, airports (+ new this year), states and countries (5+ states or 2+ countries; a US map with visited states filling in, from `public/us-states.json`: us-atlas 3.0.1 `states-albers-10m`, ISC, Census data, converted to one SVG path per postal code and fetched on first use), top route, months (bar chart), hour-of-day clock, weekdays, early/late, holidays worked (2+; a worked leg that day or the night away), busiest day (stop chain), streak, nights away (+ crash pad), layover cities, longest layover, crossed paths with friends (top friend 3+ times: same airport, overlapping an hour or more, not both at home; server-side from each pilot's ground timeline, which is never sent), longest/shortest leg, compass extremes map, fleet (tails, or aircraft types), deadheads/commutes, share card. Percentile badges (`_wRank()`) only show when good: "More … than N% of CrewSync pilots" at 50%+, "#1 in CrewSync" at the top.
- **Charts are inline SVG. The two map slides (routes, compass) are Leaflet** (`_wDrawMap()`): the no-labels CARTO tiles from `_basemapLayersFor(true)` (not `addBasemap()`, which would keep each map in `_basemapMaps`), no interaction so taps still change slides, every route as one great-circle line per city pair (`.ws-larc`, drawn in with `stroke-dashoffset`), compass points sharing an airport merged into one label, labels near the right edge flipped left. `_wDropMap()` removes the map on every slide change. Map libraries load via `ensureMapLibs()`. Animations are CSS: `.ws-in` with `--d` delay, `.ws-grow` + `.ws-go` for bars and rings, `data-count` for count-ups.
- **Themes**: `#view-wrapped[data-theme]` = `aurora` (default), `cockpit` (green MFD, monospace) or `pass` (paper, serif, red stamp). Same markup; frontend/styles.css restyles it. The button top-left, below the story bars, cycles them for everyone (`cs_wrapped_theme`, per device). **Every background keeps moving while a slide is up**: Aurora's color fields drift (`::before`, `ws-drift`) and shift hue (`--wd`, a registered `@property`), and a new slide's hue `--wa` blends in over 1.6 s; Cockpit has a turning radar sweep, crawling scanlines and radar targets tagged with the pilot's top airports that light up as the sweep passes them; Boarding Pass has drifting dashed flight paths, a wandering warm glow, paper planes gliding along dashed trails and fading rubber stamps (CLEARED, ON TIME, the year). The targets, planes and stamps are elements in `#wrapped-fx`, filled per theme by `_renderWrappedFx()`. `prefers-reduced-motion` stops them all.
- **Moving between slides**: ‹ and › buttons around the counter at the bottom, tapping the left third (back) or the rest (next), swiping, or the arrow keys (Escape closes).
- **Full screen**: `#view-wrapped.view-active` is `position: fixed` at z-index 9600, over the header, nav and install banner (9500), under toasts.
- **Music**: `public/audio/wrapped.mp3` ("House Dance" by danyvin, Pixabay Content License, no credit required), looped through Web Audio so fades work on iPhone. No file, no music. Opened from a link, it starts on the first tap. Swap the file to change it.

## Demo mode (`/demo` route)

`lib/demo-data.js` has five fake pilots: NetJets (blake, listed first, since tours are what sets CrewSync apart), Delta (morgan), American (jordan), Southwest (casey), SkyWest (riley). Airline schedules look alike in the app, so four is enough; the landing page lists every supported airline. Each carries its real `parser_type`/`airline_code`, so per-airline behavior works (NetJets ON TOUR days, EJA tails). The frontend roster (`_DEMO_ROSTER` in core/state.js) must list the same pilots.

**Invented, modeled on real exports.** The trips copy only the shape of each operation's real schedules: legs a day, report times, red-eyes, reserve blocks, commutes, and what the tail field holds (Delta and GoJet show the aircraft type, American, Southwest and Republic show none). No flight number, routing or date from a real pilot. The repo is public: never paste real schedule data in here.

**No `hard`/`soft` days.** Those are Kyle's Schedaero types. A day off is a day with nothing on it, the same as every real airline schedule.

**Window and stability.** `GET /api/demo/pilots/:key` calls `buildDemoSegments()` on every request. Each airline pilot repeats a fixed 14-day cycle counted from `EPOCH` (14 days to match the NetJets 7-on/7-off line), so the schedule is the same on every visit. The phases were picked by trying every combination so at least two pilots fly every day (tested), and the window runs from a week before last month to a week after next month (covers a server/visitor month-boundary mismatch). Arrival times come from departure + block time through each airport's zone (`TZ` map; a missing airport throws). Every code must be the airport the app thinks it is: `tests/demo-data.test.js` compares each one's zone and coordinates with lib/airports (HHI turned out to be in Hawaii; Hilton Head is KHXD). The NetJets pilot's tours follow `NETJETS_ROTATION` (7 on/7 off). Like a real NetJets pilot, Blake only has legs for the last 14 days through tomorrow (`NETJETS_PAST_DAYS`/`NETJETS_AHEAD_DAYS`); later tour days read ON TOUR. So the "two fly every day" test builds the demo as of each day. `DEMO_CLOCK_SHIFT_MS` (env) shifts `demoNow()` for local recordings, and `demoPilotExtras()` adds the matching `rotation_history` and `tour_tails`.

**Simulated live tracking** (`lib/demo-live.js`): no feed has the fake crew, so `/api/demo/flight-status`, `/api/demo/live-position` and `/api/demo/early-landings` answer from the demo schedule in the real endpoints' shapes, and the app's own live code runs unchanged. Every leg flies on time: taxi out from departure, airborne along the great circle (climb 20 min, descent 25 min, cruise altitude by type), taxi in, parked at the scheduled arrival. Legs are matched by departure airport and time (NetJets by departure airport and arrival, per leg, in `perLeg`), never by callsign alone. `/api/demo/airports/cities|coords` redirect to the real lookups. For local testing, `DEMO_CLOCK_SHIFT_MS` moves the simulator's clock to a moment when legs are flying (shift the browser's clock the same amount).

**Identity display**: no login token, so `myPilot`/`myViewer` are both falsy — same state as admin. `_applyIdentityUI()` checks `isDemo` before falling back to the admin label, showing "Demo" instead. Check `isDemo` the same way for any new identity-driven UI text.

## Offline / connectivity

`#offline-banner` (red bar, top) appears on `window.addEventListener('offline')`, disappears on `'online'`. The service worker does not cache API responses — push-only, no offline data mode; all schedule data requires network.

**Base on the single-pilot route map**: the green base dot is the base in effect for the month shown (`pilotBaseAt()` at each of that month's departures, so a month with a change shows both), not the pilot's current base.
