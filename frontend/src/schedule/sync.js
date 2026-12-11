        // ── Schedaero Sync ───────────────────────────────────────────────
        const SCHEDAERO_SAVED = '__saved__'; // stands in for a saved token/cookie (server.js SCHEDAERO_SAVED)
        async function openSchedaeroSync(expired = false) {
            document.getElementById('schedaero-error').classList.add('hidden');
            // Set cookie-only mode when session expired
            document.getElementById('schedaero-expired-banner').classList.toggle('hidden', !expired);
            document.getElementById('schedaero-creds-toggle').classList.toggle('hidden', !expired);
            document.getElementById('schedaero-creds-fields').classList.toggle('hidden', expired);
            document.getElementById('schedaero-month-range').classList.toggle('hidden', expired);
            // Populate from localStorage immediately
            document.getElementById('schedaero-url').value      = localStorage.getItem('schedaero_url')      || '';
            // The token and cookie live only on the server; the server sends a placeholder for saved ones.
            // Older builds kept them in this browser's storage: remove those copies.
            localStorage.removeItem('schedaero_apitoken'); localStorage.removeItem('schedaero_cookie');
            for (const id of ['schedaero-apitoken', 'schedaero-cookie']) {
                const el = document.getElementById(id);
                el.value = ''; el.dataset.saved = ''; el.placeholder = el.dataset.ph ??= el.placeholder;
            }
            const lb = localStorage.getItem('schedaero_months_back');
            const la = localStorage.getItem('schedaero_months_ahead');
            if (lb) document.getElementById('schedaero-months-back').value = lb;
            if (la) document.getElementById('schedaero-months').value = la;
            // Overlay with server-stored creds — synced across all devices
            try {
                const c = await fetch(`${API_BASE}/settings/schedaero-creds?token=${myToken || ''}`).then(r => r.json());
                if (c.url)         document.getElementById('schedaero-url').value         = c.url;
                // A saved token/cookie comes back as SCHEDAERO_SAVED: leave the box empty, blank keeps it.
                for (const [id, v] of [['schedaero-apitoken', c.apiToken], ['schedaero-cookie', c.cookie]]) {
                    if (v !== SCHEDAERO_SAVED) continue;
                    const el = document.getElementById(id);
                    el.dataset.saved = '1'; el.placeholder = '••••••••••••••••••••';
                }
                if (c.monthsBack)  document.getElementById('schedaero-months-back').value = c.monthsBack;
                if (c.monthsAhead) document.getElementById('schedaero-months').value      = c.monthsAhead;
            } catch (_) {}
            document.getElementById('schedaero-modal').classList.remove('hidden');
            if (expired) {
                const cookieEl = document.getElementById('schedaero-cookie');
                cookieEl.focus();
                cookieEl.select();
            }
        }

        function closeSchedaeroModal() {
            document.getElementById('schedaero-modal').classList.add('hidden');
            // Reset to full mode for next open
            document.getElementById('schedaero-expired-banner').classList.add('hidden');
            document.getElementById('schedaero-creds-toggle').classList.add('hidden');
            document.getElementById('schedaero-creds-fields').classList.remove('hidden');
            document.getElementById('schedaero-month-range').classList.remove('hidden');
        }

        async function quickSyncSchedaero() {
            const btn = document.getElementById('mobile-sync-schedaero-btn');
            const orig = btn ? btn.textContent : '';
            if (btn) { btn.textContent = '⟳ Syncing…'; btn.disabled = true; }
            try {
                const resp = await fetch(`${API_BASE}/pilots/kyle/quick-sync-schedaero?token=${myToken || ''}`, { method: 'POST' });
                const data = await resp.json();
                if (data.success) {
                    loadPilot('kyle');
                    showToast(`Schedaero synced — ${data.segmentsAdded} segments updated`);
                } else if (data.sessionExpired) {
                    openSchedaeroSync(true);
                } else {
                    // No creds saved or other error — open full form
                    openSchedaeroSync(false);
                }
            } catch (e) {
                openSchedaeroSync(false);
            }
            if (btn) { btn.textContent = orig; btn.disabled = false; }
        }

        async function syncSchedaero() {
            const url      = document.getElementById('schedaero-url').value.trim();
            const _orSaved = id => { const el = document.getElementById(id); return el.value.trim() || (el.dataset.saved ? SCHEDAERO_SAVED : ''); };
            const apiToken = _orSaved('schedaero-apitoken');
            const cookie   = _orSaved('schedaero-cookie');
            const count    = parseInt(document.getElementById('schedaero-months').value);
            const errEl    = document.getElementById('schedaero-error');
            const btn      = document.getElementById('schedaero-sync-btn');

            errEl.classList.add('hidden');

            if (!url || !apiToken || !cookie) {
                errEl.textContent = 'URL, API token, and cookie are all required.';
                errEl.classList.remove('hidden');
                return;
            }

            const monthsBack  = document.getElementById('schedaero-months-back').value;
            const monthsAhead = document.getElementById('schedaero-months').value;

            btn.textContent = 'Syncing…';
            btn.disabled = true;

            const now = new Date();
            const back = parseInt(monthsBack);
            let totalAdded = 0;
            const errors = [];

            for (let i = -back; i < count; i++) {
                const d     = new Date(now.getFullYear(), now.getMonth() + i, 1);
                const month = d.getMonth() + 1;
                const year  = d.getFullYear();
                try {
                    const resp = await fetch(`${API_BASE}/pilots/kyle/sync-schedaero?token=${myToken || ''}`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ cookie, schedaeroUrl: url, apiToken, month, year })
                    });
                    const result = await resp.json();
                    if (result.success) {
                        totalAdded += result.segmentsAdded;
                    } else {
                        errors.push(`${year}-${String(month).padStart(2,'0')}: ${result.error}`);
                    }
                } catch (err) {
                    errors.push(`${year}-${String(month).padStart(2,'0')}: ${err.message}`);
                }
            }

            btn.textContent = 'Sync';
            btn.disabled = false;

            if (errors.length > 0) {
                errEl.textContent = errors.join(' | ');
                errEl.classList.remove('hidden');
            } else {
                // Persist creds only after a fully successful sync
                localStorage.setItem('schedaero_url',          url);
                localStorage.setItem('schedaero_months_back',  monthsBack);
                localStorage.setItem('schedaero_months_ahead', monthsAhead);
                fetch(`${API_BASE}/settings/schedaero-creds?token=${myToken || ''}`, {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ url, apiToken, cookie, monthsBack, monthsAhead })
                }).catch(() => {});
                closeSchedaeroModal();
                showToast(`Schedaero synced — ${totalAdded} segments updated`);
                loadPilot('kyle');
            }
        }
        // ─────────────────────────────────────────────────────────────────

        function updateUploadSyncButtons(pilot) {
            const parser      = pilotsCache[pilot]?.parser_type || '';
            const isSchedaero = parser === 'schedaero';
            const isICS       = parser.startsWith('ics');
            const isSyncOnly  = isSchedaero || isICS;
            // Desktop
            document.getElementById('btn-upload-schedule')?.classList.toggle('hidden', isSyncOnly);
            document.getElementById('btn-sync-schedaero')?.classList.toggle('hidden', !isSchedaero);
            document.getElementById('btn-sync-ics')?.classList.toggle('hidden', !isICS);
            // Mobile
            document.getElementById('mobile-upload-file-btn')?.classList.toggle('hidden', isSyncOnly);
            document.getElementById('mobile-sync-schedaero-btn')?.classList.toggle('hidden', !isSchedaero);
            document.getElementById('mobile-sync-ics-btn')?.classList.toggle('hidden', !isICS);
            // Update mobile nav label
            if (pilot === myPilot) {
                const uploadLabel = document.getElementById('mbtn-upload-label');
                if (uploadLabel) uploadLabel.textContent = isSyncOnly ? 'Sync' : 'Upload';
            }
        }

        // ── Generic ICS Sync (any ICS-based pilot) ────────────────────────
        // How a pilot gets their calendar link, per airline. Same paths as the join page (public/join.html
        // COMPANIES guide): straight from the crew app (RosterBuster), through Apple Calendar (MiCrew, eCrew),
        // or both while unconfirmed (MobileCCI, CrewHub). docs/schedule-logic.md "How a pilot gets their calendar link".
        const _LINK_GUIDES = {
            ics_rosterbuster: ['RosterBuster', 'direct'], ics_delta_micrew: ['MiCrew', 'apple'], ics_ecrew: ['eCrew', 'apple'],
            ics_scx: ['eCrew', 'apple'], ics_american: ['MobileCCI', 'either'], ics_southwest: ['CrewHub', 'either'],
        };
        function _linkGuideHtml(parser) {
            const [app, guide] = _LINK_GUIDES[parser] || ['your crew scheduling app', 'either'];
            const apple = `
                <li>In ${app}, send your schedule to your iPhone's <b>Calendar</b> app (look for export, sync or add to calendar).</li>
                <li>Open the <b>Calendar</b> app → tap <b>Calendars</b> at the bottom → find that calendar → tap the <b>ⓘ</b> next to it.</li>
                <li>Turn on <b>Public Calendar</b>. Don't see it? The calendar is under <b>On My iPhone</b>, and only <b>iCloud</b> calendars can be made public: send the schedule to an iCloud calendar instead.</li>
                <li>Tap <b>Share Link</b>, copy it, and paste it above.</li>`;
            if (guide === 'direct') return { title: 'How to get your link', html: `
                <li>In ${app}, open <b>Settings</b> → <b>Calendar Sync</b>.</li>
                <li>Copy the calendar link it gives you.</li>
                <li>Paste it above.</li>` };
            // start: the unnumbered "If not:" line counts as a list item, so the steps begin at 0 + 1.
            return { title: 'How to get your link · on your iPhone', start: guide === 'apple' ? 1 : 0, html: guide === 'apple' ? apple
                : `<li class="list-none -ml-4">If ${app} gives you a calendar link (calendar sync or subscribe), copy it and paste it above. If not:</li>${apple}` };
        }

        function openGenericICSSync(pilotKey) {
            const modal = document.getElementById('ics-sync-modal');
            modal._pilotKey = pilotKey;
            const name = (pilotsCache[pilotKey]?.name || pilotKey).split(' ')[0];
            document.getElementById('ics-sync-modal-title').textContent = `Sync ${name}'s Schedule`;
            document.getElementById('ics-sync-url').value = '';
            document.getElementById('ics-sync-error').classList.add('hidden');
            // United pilots see "Signed in as <ID>" (the saved link carries their CCS+ password), not the link.
            const isUnited = pilotsCache[pilotKey]?.parser_type === 'ics_united';
            document.getElementById('ics-sync-url-box').classList.toggle('hidden', isUnited);
            document.getElementById('ics-sync-united').classList.toggle('hidden', !isUnited);
            const guide = _linkGuideHtml(pilotsCache[pilotKey]?.parser_type);
            document.getElementById('ics-sync-guide').classList.toggle('hidden', isUnited);
            document.getElementById('ics-sync-guide-title').textContent = guide.title;
            document.getElementById('ics-sync-guide-steps').innerHTML = guide.html;
            document.getElementById('ics-sync-guide-steps').start = guide.start ?? 1;
            _icsSyncUnitedStatus();
            fetch(`${API_BASE}/pilots/${pilotKey}/ics-url${myToken ? `?token=${myToken}` : ''}`)
                .then(r => r.ok ? r.json() : null)
                .then(d => { if (d?.url) document.getElementById('ics-sync-url').value = d.url; _icsSyncUnitedStatus(); })
                .catch(() => {});
            modal.classList.remove('hidden');
        }

        function _icsSyncUnitedStatus() {
            const c = _unitedCreds(document.getElementById('ics-sync-url').value);
            document.getElementById('ics-sync-united-status').textContent = c ? `Signed in as ${c.id}` : 'Not set up yet: tap Change';
        }

        function closeGenericICSModal() {
            document.getElementById('ics-sync-modal').classList.add('hidden');
        }

        async function syncGenericICS() {
            const modal    = document.getElementById('ics-sync-modal');
            const pilotKey = modal._pilotKey;
            const url      = document.getElementById('ics-sync-url').value.trim();
            const btn      = document.getElementById('ics-sync-btn');
            const errEl    = document.getElementById('ics-sync-error');
            if (!url) { errEl.textContent = document.getElementById('ics-sync-url-box').classList.contains('hidden') ? 'Set up your United calendar first' : 'URL required'; errEl.classList.remove('hidden'); return; }
            errEl.classList.add('hidden');
            btn.textContent = 'Syncing…';
            btn.disabled = true;
            try {
                const resp = await fetch(`${API_BASE}/pilots/${pilotKey}/sync-ics`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ url, token: myToken })
                });
                const result = await resp.json();
                if (result.success) {
                    closeGenericICSModal();
                    showToast(`Schedule synced — ${result.segmentsAdded} segments updated`);
                    if (myPilot === null && !myViewer && result.warnings && result.warnings.length) {
                        showToast(`⚠ ${result.warnings.length} unrecognized item${result.warnings.length > 1 ? 's' : ''} in this schedule — see Admin → Manage Users for details.`, 'info', 6000);
                    }
                    loadPilot(pilotKey);
                } else {
                    errEl.textContent = result.error || 'Sync failed';
                    errEl.classList.remove('hidden');
                }
            } catch (err) {
                errEl.textContent = err.message;
                errEl.classList.remove('hidden');
            }
            btn.textContent = 'Sync';
            btn.disabled = false;
        }
        // ─────────────────────────────────────────────────────────────────

