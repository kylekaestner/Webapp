# CrewSync: Backend and admin

Current behavior only. Past bugs and why things were built this way: `CLAUDE_HISTORY.md`.

## Friends system

A real pilot can only see another real pilot's schedule once an **accepted, mutual** friendship exists between them (`friend_requests` table). **Admin alone is exempt** — sees every pilot unconditionally. Viewers are friend-gated too, same as real pilots, just admin-assigned instead of self-service (no self-service Friends UI for a viewer). This is a flat social graph, not org/tenant isolation — any pilot can send anyone a friend request; a pair counts as friends once an accepted row exists in either direction.

**Data model:** `friend_requests(requester_key, recipient_key, status)` — `UNIQUE` on the ordered pair, `status` is `'pending'` or `'accepted'` (no `'declined'` — a decline deletes the row). `pilots.friends_seeded` (one-time migration flag), `pilots.hidden_crew` (per-pilot explicit-hide list).

**Server-side (`server.js`):**
- `_resolvePilotToken(token, db, cb)` → `(pilot_key, role)`.
- `_canViewPilot(db, viewerKey, viewerRole, targetKey, cb)` — `true` if `viewerKey === 'admin'`, self, or an accepted friendship exists in either direction.
- `GET /api/pilots/:pilotKey` requires `?token=`; denied → `403 { error: 'not_friends', pilotKey, name }`.
- `GET /api/pilots` (admin user list) is admin-gated; returns `token` column, so admin-only matters.
- `GET /api/pilots-directory` — non-admin-gated, token-required listing (`pilot_key, name, base, home_airport, role, color`, no token) — used by the friends search UI and `_syncPilotRoster()`.
- Friend endpoints: `GET /api/friends`, `POST /api/friends/request` (auto-accepts on mutual-simultaneous-request), `POST /api/friends/respond`, `DELETE /api/friends/:key`, `POST /api/friends/seed` (one-time migration).
- `_unhideFromEachOther(db, keyA, keyB)` — called whenever a friendship newly becomes accepted, so a past unfriend's hide-flag doesn't persist across a later re-friend. Also called when a friendship is removed (`DELETE /api/friends/:key`, `DELETE /api/admin/friends`), since hiding a non-friend changes nothing and would only sit there as a leftover. `PUT /api/crew-visibility` keeps only accepted friends (admin excepted): hiding means "stay friends, turn their view off", so a non-friend can't be hidden.
- `_getFriendsData` tags each entry with `isViewer` so the UI can label/filter viewer friends separately.
- Admin override endpoints: `GET /api/admin/friends/:pilotKey`, `POST /api/admin/friends`, `DELETE /api/admin/friends` (all admin-token-gated) — directly assign/remove friendships without request/accept.
- **Year in Review**: `GET /api/wrapped?token=[&year=][&pilot= admin only]` → `{ stats, ranks, places, crewSize, preview, opensOn }`, pilots only (403 `not_open` before `WRAPPED_OPENS` unless admin or `WRAPPED_PREVIEW`). `wrapped-stats.js` computes every pilot (`computeWrappedStats()`, pure; server.js passes `localMs`/`localParts`/`coords`), one pilot per event-loop turn, cached 30 minutes per year. `ranks` = `percentiles()`: the share of other pilots with 10+ legs this pilot beats (ties half), null under 4 pilots; nobody else's values are sent. `places` = short city names for every airport code in the stats. Stats rules: flights that have happened only (a scheduled leg can still be cancelled, so the numbers grow through December); worked legs only (no deadheads, commutes, personal, cancelled, or same-airport legs); busiest day and month = most block time, ties broken by legs (the busiest-day slide needs 2+ legs; the month bars show block time); duplicates (same flight number and route that local day, or same route within 10 min) count once, newest row kept; an airport within 35 nm of home or base is home; nights away = local midnights between an arrival and the next departure from there; a crash pad (15+ nights and 30%+ of nights at one airport) is reported apart and kept out of the layover rankings, as are all bases in `pilot_base_history`; a tail field that isn't a registration (CR7, 321) counts as an aircraft type.
- **Share links** (Profile → Share My Schedule, real pilots only): `GET/POST /api/share-links`, `DELETE /api/share-links/:key`. A link is a viewer account (`role='viewer'`, `pilots.shared_by` = the pilot) named "Linda (Mack's Mom)" from a first name and a relationship (one per name per pilot), already friends with that pilot, so `_canViewPilot()` limits it to their schedule until other pilots accept it too. Whose link it is is in the name and in `shared_by` (the admin panel also says "via Mack"). Up to 10 per pilot. Revoking deletes the account and its friendship, push subscriptions and notifications, so the link dies at once. The pilot's own links show in that section, not under Friends' View Only.
- **What any viewer can't do**: browse the crew (`/api/pilots-directory` lists only the pilots a viewer is friends with), or add to or vote on Crew Intel (reading is fine). A viewer can ask more pilots to share: the Friends panel's "+ Add" looks up an exact first and last name (`GET /api/pilots-lookup`, names only, never viewers or admin), and the request reads "Linda (Mack's Mom) wants to see your schedule. View only." At most 5 pending. The pilot accepts or declines as usual and sees the viewer under View Only. A share link can't remove the pilot who made it (`DELETE /api/friends/:key` refuses; `/api/pilots/by-token` returns `sharedBy`).
- `GET /api/crew-visibility` / `PUT /api/crew-visibility` — token-gated, operate on the caller's own `hidden_crew`.

**Frontend (`app.html`):**
- `visiblePilotKeys()` — single source of truth for "which pilots can I actually fetch data for": `[...PILOT_KEYS]` for admin/viewer, or `[myPilot, ...myFriends]` (viewer friends filtered out) for a real pilot. Every bulk-fetch loop (`computeOverlap()`, `computeOffDays()`, grid-view prefetch) uses this, never raw `PILOT_KEYS`.
- `_pilotFetchUrl(key)` — appends `?token=` when `myToken` is set.
- `fetchPilotData()` → on `403 not_friends`, returns `{ __notFriends: true, pilotKey, name }`; `loadPilot()` renders `_renderNotFriendsState()` instead of an empty schedule.
- Friends UI lives in the Profile sheet (`#friends-section`, real-pilot-only): `renderFriendsPanel()` (friends list with inline visibility toggle + Remove, incoming/outgoing requests, viewer friends collapsed under "View Only · N"; the friend rows stop at six and scroll), the "Friends · N" heading opens `#friends-page` (`openFriendsPage()`/`_renderFriendsPage()`: full page with search, airline, home, friends since, View Schedule, show/hide, Remove), `#add-friend-modal` + `renderFriendSearchResults()` (moved to the body on first open so it sits above the Friends page too; the search box only takes focus with a mouse, or for a viewer, so a phone's keyboard doesn't cover the list).
- `_buildCrewVisibilityUI()` renders into `#crew-visibility-section`, shown for admin/viewer/demo only (`!!myPilot` hides it for a real pilot, whose equivalent control is inline in the Friends panel).
- `_hiddenCrew` (Set) loaded via `loadCrewVisibility()` inside `initIdentity()`; `getCrewVisible()` = `visiblePilotKeys().filter(p => p === myPilot || !_hiddenCrew.has(p))`.
- Friend request / accept / admin-connect all trigger notifications via `_notifyPilot()` + `pushToAll()` (badge: `#friend-badge-mobile`/`#friend-badge-desktop`). Not live-pushed to an already-open tab — only on page load or after your own action.

Full build history, every bug found/fixed along the way, and the security holes this uncovered: `CLAUDE_HISTORY.md § Friends system`.

## Crew roster page (`/crew-roster`)

**Typed text is cleaned when it's saved.** Names, role and airline code go through `cleanText()` (it strips < > " & and the backtick, plus control characters, and keeps apostrophes). Base and home airport go through `cleanAirport()` (letters and digits, 4 max). This covers `/api/join`, `PUT /api/pilots/:key`, roster add-viewer and share links, so no page can be handed HTML through a pilot's profile. The server-rendered admin pages also run names through `escHtml()`. In the app, the admin panel, notifications and Crew Intel use `escapeHtml()`, and `showToast()` sets its message as plain text.

Server-side HTML in `server.js` (~line 2068). Protected by `rosterAuth` middleware, admin only. The password is `ROSTER_PASSWORD` in the droplet's `.env` and nowhere in the code (the repo is public). If it isn't set, the roster pages and `/admin/download-db` stay locked. The `roster_auth` cookie holds a SHA-256 of the password rather than the password itself, so changing it signs everyone out. `/admin/download-db?pw=` takes the same password. Per-pilot card: initials avatar (viewers get 👁, blue bg), name/pilot_key/base/home_airport, last-active timestamp + colored dot.

**Last-active color scale:**

| Recency | Color | Label example |
|---|---|---|
| < 1 hour | `#22c55e` green | `3m ago` |
| 1–24 hours | `#84cc16` lime | `5h ago` |
| 1–3 days | `#eab308` yellow | `2d ago · Jun 26` |
| 3–7 days | `#f97316` orange | `5d ago · Jun 23` |
| > 1 week | `#ef4444` red | `Jun 15` |
| Never | `#52525b` gray | `Never` |

`last_active` updates whenever a pilot loads the app. `fmtActive()`/`activeColor()` live inside the route handler.

There's also a NetJets-specific lookup sub-page, `/crew-roster/netjets-lookup` — see "NetJets manual tracking" below.

## Crew Calendar (`/crew-calendar`)

Kyle's company ON/OFF, open-trip and flying-balance calendar (built from the Schedaero company calendar). **A separate tool, not part of CrewSync**: it lives in `/var/www/crew-calendar` on the droplet (source of truth on Kyle's PC in `E:schedaero-export`), outside this repo and its database. That folder holds its code (`router.js`, `fetch.js`, the build scripts, the page template), the weekly Schedaero JSON files and the built page, and its own `.secret`; it has no database. `server.js` mounts its `router.js` at `/crew-calendar` only if the folder exists (`CREW_CALENDAR_DIR`, default `../crew-calendar`), so CrewSync runs the same without it.

- **Password**: set in the calendar's own `router.js` on the droplet (`CREW_CALENDAR_PASSWORD` overrides); Kyle has it. Never write it into this repo. Signing in sets an HttpOnly `crewcal` cookie for 30 days, a keyed hash of the password, so changing it signs everyone out. 5 wrong tries lock that IP out for 15 minutes (in memory, cleared by a restart). Pages are `no-store` and `noindex`. The droplet is plain http, so the password crosses the network unencrypted.
- **Refresh** (`POST /crew-calendar/refresh`, signed in, one at a time): `fetch.js` pulls 3 days back (late flight-time changes) through a month ahead (2-3 weekly 30-day requests, from the Monday on or before 3 days ago; the merge lets the newest fetch win, so older files only fill days outside that window) using CrewSync's Schedaero session (`SCHEDAERO_COOKIE`/`SCHEDAERO_API_TOKEN`, read from the environment CrewSync passes it, else straight from `/var/www/Webapp/.env`; if it's expired, sync once from CrewSync), then the build scripts run as child processes. About 20-30 s.
- **Look up** (`POST /crew-calendar/lookup {date}`): downloads the 30 days from the Monday on or before a date (`FETCH_DATES` for fetch.js) and rebuilds, for dates past Refresh's 90 days. Open trips then reaches the picked Who's on date.
- **New & changed trips**: each build compares trips that haven't ended with the previous build (`trip-snapshot.json`) and logs new, changed (aircraft, crew, route, dates/times) and removed trips to `trip-changes.json`, kept 7 days. Your initials (default KDK) highlight your own.
- **Fleet history**: block hours by month and year per fleet, busiest months, and trips to an airport, from `history-data.json` (`GET /crew-calendar/history.json`, loaded when the section opens). That file is built on Kyle's PC by `build-history.js` from the saved history (`E:\schedaero-export\history`, mid-2023 on, kept off the droplet) and copied up; legs after it come from the calendar's own data.
- **New crew codes**: Roster lists codes that started flying in the last 60 days with no name yet (`newCodes`).
- **Updating its code**: edit in `E:schedaero-export`, then `bash tools/deploy-calendar.sh` (`--history` to also copy history-data.json): copies files that differ, rebuilds, restarts pm2 if `router.js` changed. It isn't in git; this repo only has the mount. `tools/peek.sh <date> [filter]` prints any 30-day Schedaero window without saving it.

## API endpoints (server.js)

```
GET  /api/pilots                          all pilots — admin-gated (token required, pilot_key==='admin')
GET  /api/pilots/:key                     pilot + all segments — token required, friend-gated
GET  /api/pilots-directory                non-admin-gated directory listing (no token column)
GET  /api/pilots/:key/here-now             token required, friend-gated (`requireCanViewPilot`)
GET  /api/segments                         admin only (`requireAdmin`)
GET/POST /api/settings/schedaero-creds     Kyle or admin: reads/saves the Schedaero session in .env (SCHEDAERO_*)
GET/POST /api/settings/:key                admin only
GET  /api/admin/stats                      admin only
GET  /api/admin/attention                  admin only: needs attention, NetJets today, system health
POST /api/early-landing                    token required in the body
POST /api/pilots/:key/upload              upload schedule file — token required, admin-or-self
DELETE /api/pilots/:key/segments          clear all non-manual segments — token required, admin-or-self
POST /api/pilots/:key/add-segment         add manual segment — token required, admin-or-self
PUT  /api/pilots/:key/segments/:id        edit segment — token required, admin-or-self
DELETE /api/pilots/:key/segments/:id      delete segment — token required, admin-or-self
PUT  /api/pilots/:key                     update pilot profile — token required; admin or self only, self can't touch role
DELETE /api/pilots/:key                   delete pilot + segments — token required, admin only
POST /api/pilots/:key/regenerate-token    reissue login token — token required, admin only
POST /api/pilots/:key/sync-ics            trigger ICS sync — token required, admin-or-self
GET  /api/pilots/:key/ics-url             get stored ICS URL — token required, admin-or-self
POST /api/pilots/kyle/sync-schedaero      full Schedaero sync (Kyle or admin token; *.avinode.com URLs only)
POST /api/pilots/kyle/quick-sync-schedaero  quick sync (Kyle or admin token)
GET  /api/kyle/company-crew                captain for a date (Kyle or admin token)
POST /api/early-landing                   report early landing
GET  /api/live-position                   live position for one callsign (SWIM/STDDS/ADS-B, accepts ?origin=)
GET  /api/flight-status                   batched live/airborne/parked/times for several callsigns (accepts ?origins=)
GET  /api/friends                         my friends + pending incoming/outgoing
POST /api/friends/request                 send friend request (auto-accepts on mutual-simultaneous)
POST /api/friends/respond                 accept/decline incoming request
DELETE /api/friends/:key                  unfriend
POST /api/friends/seed                    one-time crew→friends migration
GET  /api/crew-visibility / PUT ...       read/write caller's hidden_crew
GET  /api/admin/friends/:pilotKey         admin: any pilot's friends/incoming/outgoing
GET  /api/admin/friendships               admin: every account (with hidden_crew) and every friend_requests row
POST /api/admin/friends / DELETE ...      admin: directly assign/remove a friendship
GET  /api/intel / POST / PUT /:id / DELETE /:id / POST /:id/vote
GET  /api/notifications / PATCH /read
GET  /api/push/vapid-key / POST /api/push/subscribe
PUT  /api/pilots/:key/rotation            NetJets duty rotation (admin-or-self)
PUT  /api/pilots/:key/tour-tail           NetJets per-tour tail + start airport (admin-or-self)
POST /api/analytics                       usage event — token required, known event names only
POST /api/reports                         send admin a problem report or request — token required (any account)
GET  /api/admin/reports / DELETE /:id     admin only: read all reports / delete one
GET  /api/health                          health check
GET  /admin/users                         admin user management page
GET  /api/pilots/:key/here-now            debug: HERE-NOW priority-chain reimplementation
```

## Admin panel (`openAdminPanel()`, frontend/src/admin/admin.js)

Full-page takeover (`#admin-panel`), header with back arrow/title/"+ Add User", Users/Dashboard/Friends/Intel/Reports tab switcher (`switchAdminTab()`). On a phone the tab row scrolls sideways like the pilot pills, and switching scrolls the chosen tab into view.

**Users tab**: `loadAdminUsers()` → `/api/pilots` → `renderAdminUserList()` as a responsive card grid, search box (`#admin-user-search` → `filterAdminUsers()`). Each pilot who uploads by hand shows "Last upload: <date> (Nd ago)", amber after 35 days or never (`last_upload` = latest `upload:schedule`/`upload:cc-schedule` in `usage_events`). Synced pilots (ICS, Schedaero, NetJets 7&7 with no uploads) show none. No reminders are sent: push needs HTTPS, which the droplet doesn't have.

**Dashboard tab**: `/api/admin/stats` plus `/api/admin/attention` (admin only), fetched together. The three sections at the top come from `/api/admin/attention` (`_renderAdminOps()`). If that request fails, the rest of the dashboard still shows.
- **Needs Attention**:
  - schedules that run out early: the Off Days rule, run server-side over pilots active in the last 60 days
  - unrecognized upload items
  - NetJets pilots on a tour day (UTC date, like the poller) with no tail
  - CC pilots missing this month, or next month from the 23rd
  - a failing Schedaero check
- **NetJets Today**: each on-tour pilot's tail, when the aircraft last moved (TFMS departure or arrival), and their legs from 12h back to 36h ahead, marked flown, due, planned or hidden.
- **System Health**:
  - each FAA feed's session and last message (`feedStatus()` in swim/stdds/tfms/tfdm.js)
  - server start, memory, and `console.error` calls in 24h (counted by a wrapper in server.js)
  - the Schedaero keepalive or auto-sync result (`_schedaeroStatus`, memory only, so it reads "not checked" right after a restart)
  - when the crew calendar page was last built
  - the 15 s live poller's last run (`pollerStatus()` in live/poller.js; red past 60 s)
  - each ADS-B host's last answer, failures and 429s in the last hour (`adsbStatus()` in live/tracking.js; "no aircraft" counts as an answer)
  - the FAA NASR cycle in data/nasr/airports.json and the next one 28 days on (amber 3 days out, red when overdue)
  - version, the deployed commit (`git log -1` read once at startup), Node version
  - the last 8 `console.error` messages, tokens and `u=` values masked (`_recentErrors` in server.js)

Below those, the stats (`GET /api/admin/stats`, `renderAdminDashboard()`). Each section carries a line saying what its numbers mean. Percentages count real pilots only: view-only accounts and admin are left out.
- **Cards**: pilots (and joins this month), active this week, pilots with flights ahead, Crew Intel tips.
- **Feature Usage · Last 30 Days**: for each feature, how many of the pilots active in 30 days used it, and how often. Green = half or more, gray = under 1 in 5. From `usage_events` (app opens, views, `day:open`, `wrapped:open`, uploads, Intel adds, share links, reports), manual segments (Added a flight) and accepted friendships. `day:open` and `wrapped:open` only count from 2026-12-11.
- **Schedules**: how each pilot's schedule gets in (calendar link = a `<key>_ics_url` setting, NetJets, file upload, nothing set up), and who has no flight or reserve ahead.
- **File Uploads**, **Growth** (joins) and **Daily Active Pilots**: weekly or daily bars. Weeks are keyed by their Monday (UTC). Uploads come from `upload:*` events only, so calendar syncs aren't counted.
- **Crew Intel**: tips, contributors, added this month, votes, categories, airports with the most tips. Then **Top Departure Airports**.

**Usage events** (`POST /api/analytics`, `trackEvent()` in views/navigation.js): the body carries the login token, and the event is recorded for whoever it belongs to. Only `app:open`, `view:grid|list|map|overlap|intel`, `day:open` and `wrapped:open` are accepted (`ANALYTICS_EVENT`). Admin and demo don't send any. Uploads, Intel adds, share links and reports are logged server-side (`logEvent`). Before 2026-12-11 the endpoint took a bare pilot_key on trust. `tests/admin-stats.test.js`.

**Friends tab** (`loadAdminFriends()`, `GET /api/admin/friendships`, admin only: every account with its `hidden_crew`, and every `friend_requests` row): pending requests across everyone, newest first, each with Accept (`POST /api/admin/friends`, which upgrades the pending row and notifies both) and Cancel (`DELETE /api/admin/friends`); then a card per pilot and per view-only account with their friends, view-only friends, whom they hide from their own view (friends only: a hidden non-friend is a leftover from before friendships and changes nothing), and "No friends yet" outlined. Edit opens the Edit User modal (loading the Users list first if the panel opened on this tab).

**Intel tab** (`loadAdminIntel()`): every Crew Intel entry from `GET /api/intel`, newest first by edit or add time, with airport, category, score, author and Delete (`DELETE /api/intel/:id`, which admin may use on any entry).

**Reports tab** (`loadAdminReports()`, frontend/src/profile/report.js; `GET /api/admin/reports`, admin only): what pilots sent from Profile → Feedback → "Report a Problem or Request" (Contact Admin box), newest first: who, when, the message, and a Details fold with what the app attached (version and build, view, whose schedule and month, parser, device, window size, home-screen app or not, the last few app errors). Delete (`DELETE /api/admin/reports/:id`). That's all it is: a way to reach admin. No status, no reply, nothing goes back to the pilot. `POST /api/reports` (routes/reports.js) takes any signed-in account's token, keeps only known context keys, masks `u=`/`token=` values, caps the message at 2000 characters, and allows 10 a day per account. Table `reports` (lib/db.js). `tests/reports.test.js`.

**Unread schedules** (`fileUnreadSchedule`, routes/reports.js): when an Other / Not Listed pilot's schedule can't be read, the server files a report itself, marked "Unread schedule", with the file kept (`reports.attachment_name`/`attachment`, raw bytes, up to 5 MB) so a parser can be written from it. Admin downloads it from the report (`GET /api/admin/reports/:id/attachment`); the list never sends the bytes.
- **Uploads:** a file `autoDetectParser` doesn't recognize, or reads as a calendar with no flights, sets the pilot's parser to `pending` and answers 422 with `pending: true`. The join page and the app tell the pilot their file went to the admin; it isn't shown as an error. The same file again isn't a second report. A `pending` pilot's next upload is tried again.
- **Links:** a parser `other`/`pending`/`ics` link that returns no flights files the calendar it returned (never the link, which is a login), at most once a week since auto-sync re-reads it.
`tests/unread-schedule.test.js`.

**Edit/Add User modal (`#edit-user-modal`)**: view-only toggle (role='viewer', hides pilot-specific fields); airline selector determines `parser_type` (GoJet→`ics_rosterbuster`, SkyWest→`vcs_skywest`, Republic→`csv`, Sun Country→`ics_scx`, Atlas Air→`ics_ecrew`, Delta→`ics_delta_micrew`, American→`ics_american`, Southwest→`ics_southwest`, United→`ics_united` (United ID + calendar password via the United Calendar modal, see docs/schedule-logic.md), SpiritJets(corporate)→`schedaero`, NetJets(admin-only)→`manual_netjets`, Other→`other`); friends toggle list (`#edit-user-friends-section`), friends first with each friendship's start date, then the rest dimmed, and above it the pilot's pending requests, sent and received, with Accept and Cancel (`#edit-user-requests`); `saveUser()` → POST/PUT `/api/pilots`; after save alerts the generated `?u=TOKEN` personal link.

Changing airline also moves the description (`role`) along when it still just names the old airline: its full name, short name (first word) or code, any case (`AIRLINE_NAMES` + `_roleNamesAirline` in routes/pilots.js, the same names the join page writes). Sun Country Airlines or "Atlas" becomes United Airlines; a description someone wrote stays. Hunter's "Atlas" stayed until 12/8, when only the full name counted.

**`role` field** is optional, cosmetic metadata (Profile sheet subtitle + a small label on Crossings cards) — nothing in parsing/sync/access-control/friends reads it.

Full airline/parser-display-bug narrative: `CLAUDE_HISTORY.md § Admin panel`.

## Pilot roster (prod)

| Key | Name | Base | Home |
|---|---|---|---|
| kyle | Kyle Kaestner | KSUS | SUS (corporate, Part 91/135, SpiritJets/Schedaero) |
| adam | Adam Burke | LGA | TUL (Republic) |
| sam | Sam Byrne | LGA | STL (Republic) |
| logan | Logan Hine | SFO | PHX (SkyWest) |
| drew | Drew Sinelli | STL | STL (GoJet) |
| mack | Mack Kraus | DFW | DFW (NetJets, manual tracking: docs/netjets.md) |

More pilots join via `/join`. Every pilot's base, home, parser, airline and color come from the `pilots` table.

## Pilot roster is fully DB-driven — no hardcoded pilot config anywhere

The `pilots` table (including `color`) is the **only** source of truth for every pilot's config, including the original 5. `server.js` has no hardcoded parser/airline-code maps (`getParserForPilot()` is just `pilotRow?.parser_type || 'csv'`). `app.html`'s `PILOT_KEYS`/`PILOT_COLORS`/`PILOT_NAMES`/`PILOT_ROLES`/`PILOT_HOME` all start **empty** for a real session and are populated entirely by `_syncPilotRoster()` from `/api/pilots-directory`, called inside `initIdentity()` before any pilot-dependent UI builds. Pill bar/sidebar order is alphabetical by name (`ORDER BY name`) with the signed-in pilot's own pill always pinned first via `_reorderPilotPills()` — no insertion-order or hardcoded ordering anywhere. The 5 static sidebar/pill `<button>` elements and the `PILOT_HOMES`/`PILOT_CARRIER` client-side fallback objects were removed outright — every pilot (including the original 5) is rendered/resolved dynamically now. `AIRLINE_OPTIONS` has a real SpiritJets/Schedaero entry for Kyle so his profile has a stable, selectable match (not "Other"). `PILOT_HOME_AIRPORTS` (Kyle's dual SUS/STL) remains a deliberate, scoped hardcoded exception (see "Key constants" above) — the schema has no second-home-airport column.

**Self-service profile editing** (base / home airport / airline): `#my-info-section` (real pilots only) → `#edit-my-info-modal` → `openEditMyInfoModal()`/`_onMyInfoAirlineChange()`/`saveMyInfo()`, PUTs `/api/pilots/:pilotKey` (admin-or-self; a self-edit's SQL `UPDATE` omits the `role` column entirely, so a pilot can't grant themselves a role change through this path), then re-syncs ICS if a new URL was given and refreshes the view.

**Every schedule-mutation endpoint requires auth** (see API list above) — admin, or the pilot acting on their own data, enforced via `_resolvePilotToken`.

**A failed identity lookup never silently becomes admin.** `initIdentity()` retries a failed token lookup up to 3x (network error/5xx only, not a 4xx), and on total failure stops startup and shows `_showIdentityError()` instead of proceeding with `myPilot`/`myToken` left `null` (the same state the app treats as admin everywhere).

**Known, deliberately out-of-scope remainders**: `PILOT_HOME_AIRPORTS` remains hardcoded by design; `join.html`'s own airline list is separate/shorter and untouched (new-pilot signup, not existing-pilot editing).

Full three-places-duplicated-config story and the two security-hole discoveries: `CLAUDE_HISTORY.md § Pilot roster is fully DB-driven`.

## FRAT Autofill userscript (`public/frat-autofill.user.js`)

Tampermonkey userscript (Kyle only) that autofills PRISM SMS (`prismsms.argus.aero`) flight risk assessment reports from his CrewSync schedule: Date, Origin, Dest, Trip ID, PIC, SIC, Aircraft, TSA, and risk questions computed from schedule + `aviationweather.gov` data (PIC is matched by surname; when two people share it, e.g. the Muellers, the `CREW_NAMES` first name picks between them, and if neither fits the PIC is left for a manual pick. NOTAM questions 15-18, 31 and 42 were removed with `/api/notams` on 2026-11-16: the SkyLink key was failing every call; those are answered by hand). Served from `/frat-autofill.user.js` with `@updateURL`/`@downloadURL` pointing at prod for Tampermonkey auto-update. The file is public (GitHub and that URL), so it holds no token: `crewsyncToken()` asks once for Kyle's login link or token and keeps it in Tampermonkey storage (`GM_setValue('crewsyncToken')`), clearing it when the server answers 401/403/404. Never write a token or password into it.

**`@match` covers the whole `prismsms.argus.aero` origin**, not just the report URL — needed because PRISM is an Angular SPA using `history.pushState` navigation (full story: `CLAUDE_HISTORY.md § FRAT Autofill userscript`). The script patches `history.pushState`/`replaceState` + listens for `popstate`, idling via `isFratReportRoute()`/`isFratLandingRoute()` route checks.

**Full automated pipeline** (landing page → filled, saved report):
1. On `/tools/frat-landing`, shows the leg-select panel (`mode:'landing'`).
2. Picking a leg sets `_pendingFlight`; `triggerCreateReport()` clicks "Create Risk Assessment" + the template option in the dropdown.
3. The new report routes via pushState; the SPA-navigation watcher re-runs `main('report')`, finds `_pendingFlight`, fills immediately.
4. `saveReport()` clicks "Save as Pending" → "Yes", routing back to landing.
5. Any failed automated click preserves the pending flight and prompts a manual click — finishing manually still triggers auto-fill once the report opens.

`triggerCreateReport()` prefers the known static `#btn-frat-add` id over generic text search (see history for why). The leg-select panel's "dbg" button calls `debugDump()` — check console output there before assuming a selector is broken.

**Sends Kyle's real CrewSync login token** (hardcoded `const TOKEN`) since `GET /api/pilots/:key` requires `?token=`. **Known, accepted exposure**: the file is both committed to the public GitHub remote and served unauthenticated, so the token is effectively public — anyone who finds it can act as Kyle through the API, though not as admin or any other pilot. Regenerating the token via the admin panel both revokes this and requires updating this constant to match. Don't paste the literal token value anywhere else committed to the repo — reference it by name/location instead.

A non-200 schedule-fetch response logs the actual HTTP status + a response snippet (`@version 3.11`+) rather than failing silently.

## Malformed JSON requests

A request with an unparseable JSON body gets `400 {"error":"Invalid JSON"}` and one `[bad-json]` line in the error log with the time, IP, method, path, user agent and first 200 characters of the body. Token values in that body are masked.

## Error pages (lib/error-pages.js)

Registered last in server.js, after every route. Pages get a branded page (logo, code, one line, a button back in); `/api/` always answers JSON, since the app reads it.
- **404:** no route answered. `/api/...` → `{"error":"Not found"}`, anything else → the 404 page.
- **500:** any error a route throws. Logged as `[error] METHOD path: stack`, never sent back: Express's own handler printed the stack trace with file paths to the caller, because the server doesn't run with `NODE_ENV=production`. `/api/...` → `{"error":"Server error"}`. A 4xx from a body parser or upload keeps its code.
- **`/link-invalid` (401):** where the app sends a login link that no longer resolves (core/identity.js), in place of the landing page with no explanation. It tells the person to ask whoever sent the link for a new one.
