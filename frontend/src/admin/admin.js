        // ── Admin Panel ───────────────────────────────────────────────────
        let _adminUsers = [];

async function openAdminPanel(tab = 'users') {
            document.getElementById('admin-panel').classList.remove('hidden');
            await switchAdminTab(tab);
        }

        async function switchAdminTab(tab) {
            const tabs = { users: 'admin-user-list', dashboard: 'admin-dashboard-pane', friends: 'admin-friends-pane', intel: 'admin-intel-pane', reports: 'admin-reports-pane' };
            if (!tabs[tab]) tab = 'users';
            for (const [t, pane] of Object.entries(tabs)) {
                document.getElementById(`admin-tab-${t}`).className = `flex-none px-5 md:px-10 py-2.5 rounded-xl font-black uppercase text-xs tracking-widest whitespace-nowrap transition-colors ${t === tab ? 'bg-indigo-600 text-white' : 'bg-zinc-800/60 text-zinc-400 hover:text-zinc-200'}`;
                document.getElementById(pane).classList.toggle('hidden', t !== tab);
            }
            // On a phone the tab row scrolls sideways: bring the chosen tab into view.
            document.getElementById(`admin-tab-${tab}`).scrollIntoView({ block: 'nearest', inline: 'nearest' });
            document.getElementById('admin-add-user-btn').classList.toggle('hidden', tab !== 'users');
            if (tab === 'users') await loadAdminUsers();
            else if (tab === 'dashboard') await loadAdminDashboard();
            else if (tab === 'friends') await loadAdminFriends();
            else if (tab === 'reports') await loadAdminReports();
            else await loadAdminIntel();
        }

        // Intel tab: every Crew Intel entry, newest first (added or edited), with Delete.
        async function loadAdminIntel() {
            const pane = document.getElementById('admin-intel-pane');
            pane.innerHTML = '<div class="flex items-center justify-center gap-2 py-8 text-zinc-500 text-xs font-bold"><div class="spinner"></div><span>Loading…</span></div>';
            let rows;
            try { rows = await fetch(`${API_BASE}/intel?token=${encodeURIComponent(myToken)}`).then(r => r.json()); }
            catch { pane.innerHTML = '<div class="text-red-400 text-xs font-bold py-6 text-center">Failed to load Crew Intel</div>'; return; }
            const when = r => Date.parse(String(r.updated_at || r.created_at || '').replace(' ', 'T') + 'Z') || 0;
            rows = (rows || []).slice().sort((a, b) => when(b) - when(a));
            const catColor = { hotel: '#3b82f6', food: '#f59e0b', activity: '#22c55e', tip: '#a78bfa' };
            pane.innerHTML = `<div class="text-[10px] text-zinc-500 mb-2">${rows.length} entr${rows.length === 1 ? 'y' : 'ies'}, newest first</div>` + (rows.length ? rows.map(r => {
                const added = Date.parse(String(r.created_at || '').replace(' ', 'T') + 'Z'), edited = when(r) > added + 60000;
                return `<div class="rounded-xl p-3.5 space-y-1" style="background:#111113;border:1px solid #1c1c1f">
                    <div class="flex items-center gap-2 text-[10px] font-black uppercase tracking-wide">
                        <span class="text-white">${escapeHtml(aptLabel(r.airport_code))}</span>
                        <span style="color:${catColor[r.category] || '#a1a1aa'}">${escapeHtml(r.category || '')}</span>
                        <span class="text-zinc-500 normal-case font-bold">${r.score > 0 ? '+' : ''}${r.score || 0}</span>
                        <span class="flex-1"></span>
                        <button onclick="adminDeleteIntel(${Number(r.id)})" class="text-[10px] font-black uppercase text-zinc-500 hover:text-red-400">Delete</button>
                    </div>
                    <div class="text-sm font-black text-zinc-100">${escapeHtml(r.title || '')}</div>
                    ${r.body ? `<div class="text-xs text-zinc-400 whitespace-pre-line">${escapeHtml(r.body)}</div>` : ''}
                    <div class="text-[10px] text-zinc-600">${escapeHtml(r.added_by_name || r.added_by || '')} · ${_adminAgo(added)}${edited ? ` · edited ${_adminAgo(when(r))}` : ''}</div>
                </div>`;
            }).join('') : '<div class="text-xs text-zinc-600 py-6 text-center">No Crew Intel yet</div>');
        }

        async function adminDeleteIntel(id) {
            const ok = await showConfirm('Delete this Crew Intel entry?', 'It comes off the airport for everyone. This can\'t be undone.', { label: 'Delete', danger: true });
            if (!ok) return;
            const r = await fetch(`${API_BASE}/intel/${id}`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: myToken }) }).catch(() => null);
            if (!r || !r.ok) { showToast('Delete failed', 'error'); return; }
            showToast('Entry deleted');
            loadAdminIntel();
        }

        // Edit User reads the Users list, which isn't loaded yet when the panel opened on this tab.
        async function _adminEditFromFriends(pilotKey) {
            if (!_adminUsers.length) await loadAdminUsers();
            openEditUserModal(pilotKey);
        }

        // Friends tab: every pending request (Accept / Cancel), then each account's friends and the crew they hide.
        async function loadAdminFriends() {
            const pane = document.getElementById('admin-friends-pane');
            pane.innerHTML = '<div class="flex items-center justify-center gap-2 py-8 text-zinc-500 text-xs font-bold"><div class="spinner"></div><span>Loading…</span></div>';
            let data;
            try {
                const r = await fetch(`${API_BASE}/admin/friendships?token=${encodeURIComponent(myToken)}`);
                if (!r.ok) throw new Error();
                data = await r.json();
            } catch { pane.innerHTML = '<div class="text-red-400 text-xs font-bold py-6 text-center">Failed to load friendships</div>'; return; }
            const byKey = Object.fromEntries(data.pilots.map(p => [p.pilotKey, p]));
            const nameOf = k => byKey[k]?.name || k;
            const colorOf = k => byKey[k]?.color || PILOT_COLORS[k] || '#6366f1';
            const chip = k => `<span class="inline-block text-[11px] font-bold px-2 py-0.5 rounded-lg" style="background:${colorOf(k)}22;color:${colorOf(k)}">${escapeHtml(nameOf(k))}</span>`;
            const section = (title, body) => `<div class="space-y-2"><p class="text-[9px] font-black text-zinc-500 uppercase tracking-widest">${title}</p>${body}</div>`;

            const pending = data.links.filter(l => l.status !== 'accepted').sort((a, b) => _adminDbMs(b.created_at) - _adminDbMs(a.created_at));
            const pendingHtml = pending.length ? pending.map(l => `
                <div class="flex items-center gap-2 rounded-xl p-3" style="background:#111113;border:1px solid #1c1c1f">
                    <div class="flex-1 min-w-0 text-sm">
                        <div class="flex flex-wrap items-center gap-1.5">${chip(l.requester_key)}<span class="text-zinc-500 text-xs">asked</span>${chip(l.recipient_key)}</div>
                        <div class="text-[10px] text-zinc-600 mt-1">${_adminAgo(_adminDbMs(l.created_at))}, waiting on ${escapeHtml(nameOf(l.recipient_key))}</div>
                    </div>
                    <button onclick="_adminResolveRequest('${l.requester_key}', '${l.recipient_key}', true, 'tab')" class="text-[10px] font-black uppercase px-2.5 py-1.5 rounded-lg bg-emerald-700/40 text-emerald-300 hover:bg-emerald-700/60">Accept</button>
                    <button onclick="_adminResolveRequest('${l.requester_key}', '${l.recipient_key}', false, 'tab')" class="text-[10px] font-black uppercase px-2.5 py-1.5 rounded-lg bg-zinc-800 text-zinc-400 hover:text-red-400">Cancel</button>
                </div>`).join('') : '<div class="text-xs text-zinc-600">No pending requests</div>';

            const friendsOf = {};
            for (const l of data.links) {
                if (l.status !== 'accepted') continue;
                (friendsOf[l.requester_key] = friendsOf[l.requester_key] || []).push(l.recipient_key);
                (friendsOf[l.recipient_key] = friendsOf[l.recipient_key] || []).push(l.requester_key);
            }
            const card = p => {
                const fr = (friendsOf[p.pilotKey] || []).filter(k => byKey[k]).sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
                const pilotsFr = fr.filter(k => byKey[k].role !== 'viewer'), viewersFr = fr.filter(k => byKey[k].role === 'viewer');
                // Only friends: a hidden non-friend is left over from before friendships (Sandy hid four pilots when
                // view-only accounts saw everyone) and changes nothing, since nobody sees a non-friend anyway.
                const hidden = p.hidden.filter(k => byKey[k] && fr.includes(k));
                return `<div class="rounded-xl p-3.5 space-y-2" style="background:#111113;border:1px solid ${fr.length ? '#1c1c1f' : '#78350f'}">
                    <div class="flex items-center gap-2">
                        <span class="text-sm font-black" style="color:${colorOf(p.pilotKey)}">${escapeHtml(p.name || p.pilotKey)}</span>
                        ${p.sharedBy ? `<span class="text-[10px] text-zinc-500">via ${escapeHtml(nameOf(p.sharedBy))}</span>` : ''}
                        <span class="flex-1"></span>
                        <button onclick="_adminEditFromFriends('${p.pilotKey}')" class="text-[10px] font-black uppercase text-zinc-500 hover:text-indigo-400">Edit</button>
                    </div>
                    <div class="flex flex-wrap gap-1.5">${pilotsFr.length ? pilotsFr.map(chip).join('') : `<span class="text-xs ${p.role === 'viewer' ? 'text-zinc-600' : 'text-amber-500'}">${p.role === 'viewer' ? 'Sees nobody' : 'No friends yet'}</span>`}</div>
                    ${viewersFr.length ? `<div class="text-[10px] text-zinc-500">View only: ${viewersFr.map(k => escapeHtml(nameOf(k))).join(', ')}</div>` : ''}
                    ${hidden.length ? `<div class="text-[10px] text-zinc-500">Hides from their view: ${hidden.map(k => escapeHtml(nameOf(k))).join(', ')}</div>` : ''}
                </div>`;
            };
            const pilots = data.pilots.filter(p => p.role !== 'viewer'), viewers = data.pilots.filter(p => p.role === 'viewer');
            pane.innerHTML =
                section(`Pending requests · ${pending.length}`, pendingHtml) +
                section(`Pilots · ${pilots.length}`, `<div class="grid grid-cols-1 sm:grid-cols-2 gap-3">${pilots.map(card).join('')}</div>`) +
                (viewers.length ? section(`View-only accounts · ${viewers.length}`, `<div class="grid grid-cols-1 sm:grid-cols-2 gap-3">${viewers.map(card).join('')}</div>`) : '');
        }

        function closeAdminPanel() {
            document.getElementById('admin-panel').classList.add('hidden');
        }

        let _adminUserFilter = '';

        async function loadAdminUsers() {
            const grid = document.getElementById('admin-user-grid');
            document.getElementById('admin-user-search').value = '';
            _adminUserFilter = '';
            grid.innerHTML = '<div class="col-span-full flex items-center justify-center gap-2 py-10 text-zinc-500 text-xs font-bold"><div class="spinner"></div><span>Loading…</span></div>';
            try {
                const rows = await fetch(`${API_BASE}/pilots?token=${encodeURIComponent(myToken)}`).then(r => r.json());
                _adminUsers = rows;
                renderAdminUserList(rows);
            } catch (e) {
                grid.innerHTML = '<div class="col-span-full text-red-400 text-xs font-bold py-10 text-center">Failed to load users</div>';
            }
        }

        function filterAdminUsers(query) {
            _adminUserFilter = query || '';
            renderAdminUserList(_adminUsers);
        }

        function renderAdminUserList(rows) {
            const grid  = document.getElementById('admin-user-grid');
            const count = document.getElementById('admin-user-count');
            const q = _adminUserFilter.trim().toLowerCase();
            const filtered = q ? rows.filter(u => (u.name || '').toLowerCase().includes(q) || u.pilot_key.toLowerCase().includes(q)) : rows;
            count.textContent = rows.length ? `${filtered.length} of ${rows.length} user${rows.length !== 1 ? 's' : ''}` : '';

            if (!rows.length) {
                grid.innerHTML = '<div class="col-span-full text-zinc-500 text-xs font-bold py-10 text-center">No users found</div>';
                return;
            }
            if (!filtered.length) {
                grid.innerHTML = `<div class="col-span-full text-zinc-500 text-xs font-bold py-10 text-center">No users match "${escapeHtml(_adminUserFilter)}"</div>`;
                return;
            }

            grid.innerHTML = filtered.map(u => {
                const link = `${location.origin}/app?u=${u.token}`;
                const isViewer = u.role === 'viewer';
                const initials = isViewer ? '👁' : escapeHtml((u.name || u.pilot_key).split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase());
                // A name goes into onclick as a JS string: JSON-quote it, then HTML-escape it for the attribute.
                const nameArg = escapeHtml(JSON.stringify(u.name || ''));
                const color = isViewer ? '#10b981' : (PILOT_COLORS[u.pilot_key] || '#6366f1');
                const subtext = isViewer
                    ? `${escapeHtml(u.pilot_key)} · View only${u.shared_by ? ` · via ${escapeHtml(PILOT_NAMES[u.shared_by] || u.shared_by)}` : ''}`
                    : escapeHtml(`${u.pilot_key} · base ${u.base || '—'}${u.home_airport && !sameApt(u.home_airport, u.base) ? ` · home ${u.home_airport}` : ''} · ${u.parser_type || 'other'}`);
                let warnCount = 0;
                try { warnCount = u.parser_warnings ? JSON.parse(u.parser_warnings).length : 0; } catch { warnCount = 0; }
                // Last schedule upload, for pilots who upload by hand (ICS, Schedaero and NetJets 7&7 sync or need none).
                const syncs = /^ics|^schedaero$/.test(u.parser_type || '') || (u.parser_type === 'manual_netjets' && !u.last_upload);
                const lastUp = u.last_upload ? new Date(u.last_upload.replace(' ', 'T') + 'Z') : null;
                const upDays = lastUp ? Math.floor((Date.now() - lastUp) / 86400000) : null;
                const upLine = isViewer || syncs ? '' : `<div class="text-[11px] font-bold ${upDays == null || upDays > 35 ? 'text-amber-400' : 'text-zinc-500'}">Last upload: ${lastUp ? lastUp.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: lastUp.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' }) + ` (${upDays}d ago)` : 'never'}</div>`;
                return `<div class="bg-zinc-900 border border-zinc-800 rounded-2xl p-5 space-y-4 hover:border-zinc-700 transition-colors" style="${isViewer ? 'border-color:#166534' : ''}">
                    <div class="flex items-center gap-3 min-w-0">
                        <div class="w-12 h-12 rounded-2xl flex items-center justify-center text-sm font-black shrink-0" style="background:${color}22;color:${color}">${initials}</div>
                        <div class="min-w-0">
                            <div class="text-base font-black text-white truncate">${escapeHtml(u.name)}</div>
                            <div class="text-[11px] text-zinc-500 font-bold truncate">${subtext}</div>
                            ${upLine}
                        </div>
                    </div>
                    ${warnCount ? `<button onclick="showParserWarnings('${u.pilot_key}')" class="w-full flex items-center gap-1.5 px-3 py-2 rounded-xl bg-amber-950/40 border border-amber-800/50 text-amber-400 text-[11px] font-bold text-left hover:bg-amber-950/60 transition-colors">
                        <span>⚠</span><span>Schedule has ${warnCount} unrecognized item${warnCount > 1 ? 's' : ''} — tap to view</span>
                    </button>` : ''}
                    <div class="flex items-center gap-2 px-3 py-2 rounded-xl bg-zinc-950 border border-zinc-800">
                        <div class="flex-1 text-[11px] font-mono text-zinc-400 overflow-hidden text-ellipsis whitespace-nowrap">${link}</div>
                        <button onclick="copyText('${link}').then(ok=>showToast(ok?'Link copied':'Copy failed','info',2000))" class="w-7 h-7 rounded-lg flex items-center justify-center text-zinc-400 hover:text-blue-400 hover:bg-zinc-800 transition-colors shrink-0" title="Copy link">⧉</button>
                        <button onclick="confirmRegenerateToken('${u.pilot_key}',${nameArg})" class="w-7 h-7 rounded-lg flex items-center justify-center text-zinc-400 hover:text-amber-400 hover:bg-zinc-800 transition-colors shrink-0" title="Generate new link">↺</button>
                    </div>
                    <div class="flex gap-2 pt-1">
                        <button onclick="openEditUserModal('${u.pilot_key}')" class="flex-1 py-2.5 bg-zinc-800 hover:bg-blue-600 text-zinc-200 hover:text-white rounded-xl font-black uppercase text-[11px] tracking-wide transition-colors">✎ Edit</button>
                        <button onclick="confirmDeleteUser('${u.pilot_key}',${nameArg})" class="flex-1 py-2.5 bg-zinc-800 hover:bg-red-600 text-zinc-400 hover:text-white rounded-xl font-black uppercase text-[11px] tracking-wide transition-colors">🗑 Delete</button>
                    </div>
                </div>`;
            }).join('');
        }

        // Shows the raw list of unrecognized schedule items flagged by a pilot's last
        // upload/sync (American/Southwest parsers so far -- see pilots.parser_warnings).
        function showParserWarnings(pilotKey) {
            const u = _adminUsers.find(x => x.pilot_key === pilotKey);
            if (!u || !u.parser_warnings) return;
            let list = [];
            try { list = JSON.parse(u.parser_warnings); } catch { list = []; }
            if (!list.length) return;
            alert(`${u.name} — unrecognized schedule items:\n\n${list.map((w, i) => `${i + 1}. ${w}`).join('\n\n')}`);
        }

        // ── Admin Dashboard ───────────────────────────────────────────────
        async function loadAdminDashboard() {
            const pane = document.getElementById('admin-dashboard-pane');
            pane.innerHTML = '<div class="flex items-center justify-center gap-2 py-8 text-zinc-500 text-xs font-bold"><div class="spinner"></div><span>Loading…</span></div>';
            try {
                const tok = encodeURIComponent(myToken);
                const [s, att] = await Promise.all([
                    fetch(`${API_BASE}/admin/stats?token=${tok}`).then(r => r.json()),
                    // Needs attention / NetJets today / system health: shown when it loads, the rest works without it
                    fetch(`${API_BASE}/admin/attention?token=${tok}`).then(r => r.ok ? r.json() : null).catch(() => null),
                ]);
                renderAdminDashboard(s, att);
            } catch (e) {
                pane.innerHTML = '<div class="text-red-400 text-xs font-bold py-6 text-center">Failed to load stats</div>';
            }
        }

        // "3 min ago" style, for feed messages, last movement and the Schedaero check
        function _adminAgo(ms) {
            if (!ms) return 'never';
            const sec = Math.max(0, Math.round((Date.now() - ms) / 1000));
            if (sec < 90) return `${sec}s ago`;
            if (sec < 5400) return `${Math.round(sec / 60)} min ago`;
            if (sec < 172800) return `${Math.round(sec / 3600)} h ago`;
            return `${Math.round(sec / 86400)} days ago`;
        }

        // Needs attention, NetJets today and system health (GET /api/admin/attention)
        function _renderAdminOps(att) {
            if (!att) return `<div class="rounded-xl p-4 text-[11px] text-zinc-500" style="background:#111113;border:1px solid #1c1c1f">Couldn't load Needs Attention / NetJets / System Health.</div>`;
            const card = (title, body) => `<div class="rounded-xl p-4 space-y-2" style="background:#111113;border:1px solid #1c1c1f">
                <div class="text-[9px] font-black uppercase tracking-widest text-zinc-500 mb-1">${title}</div>${body}</div>`;
            const kindIcon = { schedule: '📅', parser: '⚠', netjets: '✈', cc: '🗓', schedaero: '🔑' };
            const items = att.attention.length
                ? att.attention.map(a => `<div class="flex items-start gap-2 text-[11px] leading-snug">
                    <span class="shrink-0">${kindIcon[a.kind] || '•'}</span>
                    <span>${a.name ? `<b class="text-zinc-200">${escapeHtml(a.name)}</b> · ` : ''}<span class="text-zinc-400">${escapeHtml(a.text)}</span></span>
                  </div>`).join('')
                : '<div class="text-[11px] text-emerald-400 font-bold">✓ Nothing needs attention</div>';
            const stateColor = { flown: '#22c55e', due: '#f59e0b', planned: '#e4e4e7', hidden: '#71717a' };
            const nj = att.netjets.length
                ? att.netjets.map(p => {
                    const head = `<div class="flex items-center justify-between text-[11px]"><b class="text-zinc-200">${escapeHtml(p.name)}</b>
                        <span class="text-zinc-500">${p.tail ? `tail ${escapeHtml(String(p.tail))} · moved ${_adminAgo(p.lastMovedAt)}` : '<span class="text-amber-400">no tail</span>'}</span></div>`;
                    const legs = p.legs.length ? p.legs.map(l => `<div class="flex items-center gap-2 text-[10px] font-mono pl-2">
                        <span style="color:${stateColor[l.state] || '#e4e4e7'}">${escapeHtml(l.from || '?')}→${escapeHtml(l.to || '?')}</span>
                        <span class="text-zinc-500">${formatTimeISO(l.dep, l.from)}</span>
                        <span class="text-zinc-600">${l.state}</span></div>`).join('')
                        : (p.tail ? '<div class="text-[10px] text-zinc-600 pl-2">No legs in the next 36 h</div>' : '');
                    const fmtWhen = ms => new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
                    const saved = p.tail && p.savedAt ? `<div class="text-[10px] text-zinc-600 pl-2">Tour from ${escapeHtml(p.tourStart)}${p.startAirport ? ` at ${escapeHtml(p.startAirport)}` : ''} · tail saved ${fmtWhen(p.savedAt)}${p.editedAt && p.editedAt - p.savedAt > 60000 ? ` · edited ${fmtWhen(p.editedAt)}` : ''}</div>` : '';
                    return `<div class="space-y-1">${head}${saved}${legs}</div>`;
                }).join('<div class="border-t border-zinc-800/60"></div>')
                : '<div class="text-[11px] text-zinc-600">No NetJets pilot on tour today</div>';
            const sys = att.system;
            const feedRows = Object.entries(sys.feeds).map(([name, f]) => {
                const age = f.lastMsgAt ? Date.now() - f.lastMsgAt : Infinity;
                const ok = sys.liveFeeds && f.up && age < 10 * 60000;
                const color = !sys.liveFeeds ? '#71717a' : ok ? '#22c55e' : f.up ? '#f59e0b' : '#ef4444';
                const txt = !sys.liveFeeds ? 'off on this server' : !f.up ? `down${f.lastError ? ': ' + escapeHtml(f.lastError) : ''}` : `last message ${_adminAgo(f.lastMsgAt)}`;
                return `<div class="flex items-center gap-2 text-[11px]"><span class="w-2 h-2 rounded-full shrink-0" style="background:${color}"></span>
                    <span class="text-zinc-300 w-36 shrink-0">${escapeHtml(name)}</span><span class="text-zinc-500 truncate">${txt}</span></div>`;
            }).join('');
            const sa = sys.schedaero;
            const sysRows = `${feedRows}
                <div class="text-[11px] text-zinc-400 pt-1">Server up since ${new Date(sys.startedAt).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })} · ${sys.rssMb} MB memory · ${sys.errors24h} error${sys.errors24h === 1 ? '' : 's'} in 24 h</div>
                <div class="text-[11px] text-zinc-400">Schedaero: ${sa ? `<span style="color:${sa.ok ? '#22c55e' : '#ef4444'}">${sa.ok ? 'OK' : 'failing'}</span> · ${escapeHtml(sa.msg || '')} · ${_adminAgo(sa.at)}` : 'not checked since the last restart'}</div>
                <div class="text-[11px] text-zinc-400">Crew calendar built ${sys.crewCalendarBuilt ? _adminAgo(sys.crewCalendarBuilt) : '—'}</div>
                ${_adminSysExtra(sys)}`;
            return card(`Needs Attention${att.attention.length ? ` · ${att.attention.length}` : ''}`, items)
                + card('NetJets Today', nj)
                + card('System Health', sysRows);
        }

        // The rest of System Health: live poller, ADS-B hosts, FAA data cycle, what's deployed, recent errors.
        function _adminSysExtra(sys) {
            const dot = c => `<span class="w-2 h-2 rounded-full shrink-0" style="background:${c}"></span>`;
            const row = (c, name, txt) => `<div class="flex items-center gap-2 text-[11px]">${dot(c)}<span class="text-zinc-300 w-36 shrink-0">${escapeHtml(name)}</span><span class="text-zinc-500 truncate">${txt}</span></div>`;
            const now = Date.now();
            let html = '<div class="pt-2"></div>';
            const p = sys.poller;
            if (p) html += row(p.lastAt && now - p.lastAt < 60000 ? '#22c55e' : '#ef4444', 'Live poller (15 s)',
                p.lastAt ? `last run ${_adminAgo(p.lastAt)} · ${p.runs.toLocaleString()} runs since restart` : 'not run yet');
            const hosts = Object.entries(sys.adsb || {});
            if (!hosts.length) html += row('#71717a', 'ADS-B', 'no calls since the restart');
            for (const [h, a] of hosts) {
                const fresh = a.okAt && now - a.okAt < 15 * 60000;
                const c = a.limited1h ? '#f59e0b' : fresh && !a.fails1h ? '#22c55e' : fresh ? '#f59e0b' : '#ef4444';
                const bits = [a.okAt ? `answered ${_adminAgo(a.okAt)}` : 'never answered'];
                if (a.fails1h) bits.push(`${a.fails1h} failed in 1 h${a.limited1h ? ` (${a.limited1h} rate-limited)` : ''}`);
                if (a.err && a.errAt && (!a.okAt || a.errAt > a.okAt)) bits.push('last: ' + escapeHtml(a.err));
                html += row(c, 'ADS-B ' + h.replace(/^(api|opendata)\./, ''), bits.join(' · '));
            }
            if (sys.nasr) {
                const days = Math.round((Date.parse(sys.nasr.next + 'T00:00:00Z') - now) / 86400000);
                html += row(days < 0 ? '#ef4444' : days <= 3 ? '#f59e0b' : '#22c55e', 'FAA airport data',
                    `cycle ${sys.nasr.cycle} · next ${sys.nasr.next}${days < 0 ? ` (due ${-days} d ago: run scripts/update-nasr-airports.js)` : days <= 3 ? ` (in ${days} d)` : ''}`);
            }
            const d = sys.deployed;
            html += `<div class="text-[11px] text-zinc-400 pt-1">Version ${escapeHtml(sys.version || '?')}${d ? ` · commit <span class="font-mono text-zinc-300">${escapeHtml(d.commit)}</span> from ${_adminAgo(Date.parse(d.at))} · ${escapeHtml(d.subject)}` : ''} · Node ${escapeHtml(sys.node || '')}</div>`;
            const errs = sys.recentErrors || [];
            html += errs.length
                ? `<details class="text-[11px] pt-1"><summary class="text-zinc-400 cursor-pointer">Last ${errs.length} error${errs.length === 1 ? '' : 's'}</summary>${errs.map(e => `<div class="text-zinc-500 py-0.5 break-all"><span class="text-zinc-400">${_adminAgo(e.at)}</span> · ${escapeHtml(e.msg)}</div>`).join('')}</details>`
                : '<div class="text-[11px] text-zinc-500 pt-1">No errors since the restart</div>';
            return html;
        }

        // Dashboard stats (GET /api/admin/stats). Every section says what its numbers mean, and percentages
        // are out of real pilots (view-only family accounts left out).
        const _statCard = (title, sub, body) => `<div class="rounded-xl p-4 space-y-3" style="background:#111113;border:1px solid #1c1c1f">
            <div><div class="text-[9px] font-black uppercase tracking-widest text-zinc-500">${title}</div>${sub ? `<div class="text-[10px] text-zinc-600 mt-0.5">${sub}</div>` : ''}</div>${body}</div>`;
        const _statBar = (label, n, of, right, color, note) => {
            const pct = of ? Math.round((n / of) * 100) : 0;
            return `<div>
                <div class="flex items-baseline justify-between gap-2 mb-1">
                    <span class="text-[11px] font-black text-zinc-200">${label}</span>
                    <span class="text-[11px] font-black text-zinc-300 whitespace-nowrap">${right}</span>
                </div>
                <div class="h-1.5 rounded-full bg-zinc-800 overflow-hidden"><div class="h-full rounded-full" style="width:${pct}%;background:${color}"></div></div>
                ${note ? `<div class="text-[9px] text-zinc-500 mt-1">${note}</div>` : ''}
            </div>`;
        };
        // Weekly columns, oldest to newest, the count printed on each (8 weeks, empty weeks included)
        function _statWeeks(rows, color, unit) {
            const byStart = {};
            for (const r of rows || []) byStart[r.week] = r;
            const weeks = [];
            // The server labels each week by its Monday (UTC), as YYYY-MM-DD
            const now = new Date(), today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
            const thisMon = today - ((now.getUTCDay() + 6) % 7) * 86400000;
            for (let i = 7; i >= 0; i--) {
                const mon = new Date(thisMon - i * 7 * 86400000);
                weeks.push({ n: byStart[mon.toISOString().slice(0, 10)]?.n || 0, label: `${mon.getUTCMonth() + 1}/${mon.getUTCDate()}` });
            }
            const max = Math.max(1, ...weeks.map(w => w.n));
            return `<div class="flex items-end gap-1.5" style="height:64px">${weeks.map(w => `<div class="flex-1 flex flex-col items-center justify-end h-full" title="Week of ${w.label}: ${w.n} ${unit}">
                    <span class="text-[9px] font-black text-zinc-400 mb-0.5">${w.n || ''}</span>
                    <div class="w-full rounded-t" style="height:${Math.max(2, Math.round(w.n / max * 40))}px;background:${w.n ? color : '#27272a'}"></div>
                </div>`).join('')}</div>
                <div class="flex gap-1.5 mt-1">${weeks.map(w => `<span class="flex-1 text-center text-[8px] text-zinc-600">${w.label}</span>`).join('')}</div>`;
        }

        function renderAdminDashboard(s, att) {
            const pane = document.getElementById('admin-dashboard-pane');
            const P = s.pilots, F = s.features, S = s.schedules, I = s.intel;
            const act = P.active30;

            // ── Top cards
            const cards = [
                { label: 'Pilots', val: P.total, sub: `+${P.joined30} this month${P.viewers ? ` · ${P.viewers} view-only` : ''}`, color: '#3b82f6' },
                { label: 'Active This Week', val: P.active7, sub: `of ${P.total} pilots opened the app (${act} in 30 days)`, color: '#f59e0b' },
                { label: 'Schedules Ahead', val: S.withFuture, sub: `of ${S.total} pilots have flights coming up`, color: '#22c55e' },
                { label: 'Crew Intel Tips', val: I.total || 0, sub: `+${I.added30 || 0} this month at ${I.airports || 0} airports`, color: '#a78bfa' },
            ].map(c => `<div class="rounded-xl p-3.5" style="background:#111113;border:1px solid #1c1c1f">
                <div class="text-[9px] font-black uppercase tracking-widest mb-1" style="color:${c.color}">${c.label}</div>
                <div class="text-2xl font-black text-white leading-none">${c.val}</div>
                <div class="text-[9px] text-zinc-500 mt-1">${c.sub}</div>
            </div>`).join('');

            // ── Feature usage: of the pilots active in 30 days, how many used each feature
            const feats = [
                ['Calendar', F.calendar, 'Month grid. The home screen, so nearly everyone.'],
                ['Day details', F.dayDetail, 'Tapped a day for legs, layovers and live status. Counted from Dec 11, 2026.'],
                ['Live map', F.map, 'Watched crew fly, or looked back at routes.'],
                ['Crossings', F.crossings, 'Checked when they\'ll overlap with friends: the crew-coordination core.'],
                ['List', F.list, 'The list view of their schedule.'],
                ['Crew Intel (read)', F.intelBrowse, 'Opened airport tips.'],
                ['Crew Intel (added)', F.intelAdd, 'Wrote a tip. Contributors keep Intel worth opening.'],
                ['Uploaded a schedule', F.upload, 'Sent a file by hand. Calendar-link and NetJets pilots don\'t need to.'],
                ['Added a flight', F.manualFlight, 'Entered a commute, personal or missing leg themselves.'],
                ['Share link', F.shareLink, 'Made a view-only link for family.'],
                ['Year in Review', F.wrapped, 'Opened their Year in Review. Counted from Dec 11, 2026.'],
                ['Contacted admin', F.report, 'Sent a problem or request.'],
            ].map(([label, f, note]) => ({ label, pilots: f?.pilots || 0, uses: f?.uses || 0, note }))
             .sort((a, b) => b.pilots - a.pilots || b.uses - a.uses);
            const featRows = act ? feats.map(f => {
                const pct = Math.round(f.pilots / act * 100);
                const color = pct >= 50 ? '#22c55e' : pct >= 20 ? '#3b82f6' : '#71717a';
                return _statBar(f.label, f.pilots, act, `${f.pilots} of ${act} · ${f.uses} use${f.uses === 1 ? '' : 's'}`, color, f.note);
            }).join('') : '<div class="text-[10px] text-zinc-600">No activity in the last 30 days yet.</div>';
            const featSub = `Of the ${act} pilot${act === 1 ? '' : 's'} who opened the app in the last 30 days, how many used each feature, and how often. Green: half or more use it. Gray: under 1 in 5. Worth a look, or worth explaining.${F.friendsMade ? ` ${F.friendsMade} new friendship${F.friendsMade === 1 ? '' : 's'} this month.` : ''}`;

            // ── Schedules
            const how = S.how, hTot = S.total || 1;
            const howRows = [
                ['Calendar link', how.link, '#3b82f6', 'Syncs on its own three times a day.'],
                ['NetJets', how.netjets, '#a78bfa', 'Tours from the rotation, legs from live tracking.'],
                ['File upload', how.upload, '#f59e0b', 'Only as current as their last upload.'],
                ['Nothing set up', how.none, '#ef4444', 'No way in yet: likely stuck at signup.'],
            ].filter(r => r[1]).map(([l, n, c, note]) => _statBar(l, n, hTot, `${n} of ${S.total}`, c, note)).join('');
            const noFut = S.noFuture.length
                ? `<div class="text-[10px] text-zinc-400"><span class="font-black text-amber-400">${S.noFuture.length} with nothing ahead:</span> ${S.noFuture.map(k => escapeHtml(PILOT_NAMES[k] || k)).join(', ')}. Their schedule ran out, a sync is failing, or they never added one.</div>`
                : '<div class="text-[10px] text-emerald-400 font-bold">✓ Every pilot has something coming up</div>';

            // ── Crew Intel
            const intelColors = { hotel: '#3b82f6', food: '#f59e0b', activity: '#22c55e', tip: '#a78bfa' };
            const intelRows = (I.byCategory || []).map(c => _statBar(`<span class="capitalize">${escapeHtml(c.category)}</span>`, c.count, I.total, c.count, intelColors[c.category] || '#71717a', '')).join('');
            const intelApts = (I.topAirports || []).map(a => `<span class="px-2 py-1 rounded-lg bg-zinc-800 text-[10px] font-black text-zinc-200">${escapeHtml(aptLabel(a.airport))} <span class="text-zinc-500">${a.count}</span></span>`).join(' ');

            // ── Daily active, last 30 days
            const days = [];
            for (let i = 29; i >= 0; i--) {
                const d = new Date(); d.setDate(d.getDate() - i);
                const key = d.toISOString().slice(0, 10);
                days.push({ key, n: (s.activity.dailyActive.find(r => r.day === key) || {}).pilots || 0 });
            }
            const maxDay = Math.max(1, ...days.map(d => d.n));
            const avgDay = (days.reduce((a, d) => a + d.n, 0) / 30).toFixed(1);
            const dayBars = `<div class="flex items-end gap-0.5" style="height:40px">${days.map(d => `<div class="flex-1 rounded-t" title="${d.key}: ${d.n} pilot${d.n === 1 ? '' : 's'}" style="height:${Math.max(2, Math.round(d.n / maxDay * 40))}px;background:${d.n ? '#3b82f6' : '#27272a'}"></div>`).join('')}</div>`;

            const maxApt = s.flights.topAirports[0]?.count || 1;
            const aptRows = s.flights.topAirports.map(a => _statBar(escapeHtml(aptLabel(a.airport)), a.count, maxApt, a.count, '#3b82f6', '')).join('');

            pane.innerHTML = `
                ${_renderAdminOps(att)}
                <div class="grid grid-cols-2 gap-2.5">${cards}</div>
                ${_statCard('Feature Usage · Last 30 Days', featSub, `<div class="space-y-3">${featRows}</div>`)}
                ${_statCard('Schedules', 'How each pilot\'s schedule gets into CrewSync, and who has nothing coming up.', `<div class="space-y-3">${howRows || '<div class="text-[10px] text-zinc-600">No pilots yet</div>'}</div>${noFut}`)}
                ${_statCard('File Uploads · Last 8 Weeks', 'Schedules sent by hand each week (calendar syncs aren\'t counted). Pilots who upload need one each bid period, so a quiet stretch late in the month means some schedules are about to run out.', _statWeeks(s.schedules.uploadsByWeek, '#f59e0b', 'uploads'))}
                ${_statCard('Growth', `New pilots each week. ${P.joined30} joined in the last 30 days.`, _statWeeks(P.joinsByWeek, '#22c55e', 'joined'))}
                ${_statCard('Daily Active Pilots · Last 30 Days', `Pilots who opened the app each day: ${avgDay} a day on average, ${P.active7} different pilots this week. A pilot checking in most days means CrewSync is part of their routine.`, dayBars)}
                ${_statCard('Crew Intel', `${I.total || 0} tips from ${I.contributors || 0} pilot${I.contributors === 1 ? '' : 's'}, ${I.added30 || 0} added this month, ${I.votes || 0} votes. Tips at the airports crews actually lay over at are what make Intel worth opening.`,
                    `<div class="space-y-2.5">${intelRows || '<div class="text-[10px] text-zinc-600">No tips yet</div>'}</div>${intelApts ? `<div><div class="text-[9px] font-black uppercase tracking-widest text-zinc-600 mb-1.5">Most tips</div><div class="flex flex-wrap gap-1.5">${intelApts}</div></div>` : ''}`)}
                ${aptRows ? _statCard('Top Departure Airports', `${s.flights.total.toLocaleString()} flights across ${s.flights.uniqueAirports} airports (${s.flights.manual} added by hand).`, `<div class="space-y-2.5">${aptRows}</div>`) : ''}
            `;
        }

        let _editUserIsViewer = false;

        // Kept in sync with the company list in join.html's join flow. GoJet is one
        // company with one method (RosterBuster ICS) here now -- it used to be split
        // into a separate "GoJet Services" (csv) and "RosterBuster (subscription)"
        // pseudo-airline entry, which was really just the same airline shown twice.
        // Kept alphabetical by the name shown in the dropdown (matches the <option> order in
        // both the admin edit-user modal and the self-service My Info modal) -- Other stays last
        // as the catch-all, per usual convention.
        const AIRLINE_OPTIONS = [
            { icao: 'AAL',   dbCode: 'AAL', parser: 'ics_american', needsIcs: true,
              icsLabel: 'Calendar Link', icsHint: 'A calendar link from MobileCCI, or the Public Calendar link of the Apple calendar it syncs to.' },
            { icao: 'GTI',   dbCode: 'GTI', parser: 'ics_ecrew',   needsIcs: true,
              icsLabel: 'Calendar Share Link', icsHint: 'The Public Calendar link of the Apple calendar your eCrew schedule goes to (Calendar app → Calendars → ⓘ → Public Calendar → Share Link).' },
            { icao: 'DAL',   dbCode: 'DAL', parser: 'ics_delta_micrew', needsIcs: true,
              icsLabel: 'Calendar Share Link', icsHint: 'The Public Calendar link of the Apple calendar your MiCrew schedule goes to (Calendar app → Calendars → ⓘ → Public Calendar → Share Link).' },
            { icao: 'GJS',   dbCode: 'GJS', parser: 'ics_rosterbuster', needsIcs: true,
              icsLabel: 'RosterBuster Calendar Link',
              icsHint: 'The calendar link from RosterBuster: Settings → Calendar Sync → copy the link.' },
            { icao: 'RPA',   dbCode: 'RPA', parser: 'csv_republic', needsIcs: false },
            { icao: 'SKW',   dbCode: 'SKW', parser: 'vcs_skywest', needsIcs: false },
            { icao: 'SWA',   dbCode: 'SWA', parser: 'ics_southwest', needsIcs: true,
              icsLabel: 'Calendar Link', icsHint: 'A calendar link from CrewHub, or the Public Calendar link of the Apple calendar it syncs to.' },
            // Kyle's private corporate operator -- not a public airline, so there's no ICS URL
            // field for it (sync happens via the separate Schedaero modal/quick-sync buttons,
            // gated elsewhere purely on parser_type === 'schedaero'). This option exists so his
            // profile has a real, selectable match instead of silently falling through to
            // "Other" -- which, now that parser_type/airline_code are plain DB columns with no
            // hardcoded override protecting them, would have actually broken his Schedaero sync
            // if anyone ever saved his profile without it.
            { icao: 'SJJ',   dbCode: 'SJJ', parser: 'schedaero', needsIcs: false },
            { icao: 'SCX',   dbCode: 'SCX', parser: 'ics_scx',     needsIcs: true,
              icsLabel: 'Calendar Share Link', icsHint: 'The Public Calendar link of the Apple calendar your eCrew schedule goes to (Calendar app → Calendars → ⓘ → Public Calendar → Share Link).' },
            // NetJets has no schedule feed, so no upload or sync (needsIcs: false; see
            // updateUploadSyncButtons(), isSyncPilot only matches 'schedaero'/'ics*'). Legs come from
            // the saved tail, tour days from the rotation. Public on /join, labelled Beta.
            // United: CCS+ calendar sharing, United ID + calendar password (profile/united-calendar.js), no link to paste.
            { icao: 'UAL',   dbCode: 'UAL', parser: 'ics_united',  needsIcs: true },
            { icao: 'EJA',   dbCode: 'EJA', parser: 'manual_netjets', needsIcs: false },
            { icao: 'OTHER', dbCode: '',    parser: 'other', needsIcs: false },
        ];

        let _editUserOriginalBase = '';
        function _onEditUserBaseChange() {
            const changed = document.getElementById('edit-user-base').value.trim() !== _editUserOriginalBase;
            document.getElementById('edit-user-base-effective-row').classList.toggle('hidden', !changed);
        }

        function _onAirlineChange() {
            const val = document.getElementById('edit-user-airline-sel').value;
            const opt = AIRLINE_OPTIONS.find(o => o.icao === val);
            document.getElementById('edit-user-ics-row').classList.toggle('hidden', !opt?.needsIcs);
            document.getElementById('edit-user-ics-label').textContent = opt?.icsLabel || 'ICS Calendar URL';
            document.getElementById('edit-user-ics-hint').textContent  = opt?.icsHint
                || "Paste the private subscription link from your airline's scheduling app.";
            // Role/Description is cosmetic-only (never parsed/enforced -- see CLAUDE.md), but
            // NetJets has no feed at all to otherwise signal "this account works differently," so
            // default it in when picking NetJets specifically -- only if nothing's been typed yet,
            // so this never clobbers an existing pilot's own wording.
            const roleEl = document.getElementById('edit-user-role');
            if (val === 'EJA' && roleEl && !roleEl.value.trim()) roleEl.value = 'NetJets · Home-based';
            _calLinkAirlineChanged('edit-user');
        }

        function _airlineSelectValue(airlineCode, parserType) {
            const byParser = AIRLINE_OPTIONS.find(o => o.parser === parserType && o.parser !== 'other');
            if (byParser) return byParser.icao;
            const opt = AIRLINE_OPTIONS.find(o => o.icao === airlineCode);
            return opt ? opt.icao : 'OTHER';
        }

        function _toggleViewerMode(forceTo) {
            _editUserIsViewer = (forceTo !== undefined) ? forceTo : !_editUserIsViewer;
            const knob   = document.getElementById('edit-user-viewer-knob');
            const toggle = document.getElementById('edit-user-viewer-toggle');
            const fields = document.getElementById('edit-user-pilot-fields');
            const row    = document.getElementById('edit-user-viewer-row');
            const friendsSection = document.getElementById('edit-user-friends-section');
            const editingKey = document.getElementById('edit-user-key').value;
            if (_editUserIsViewer) {
                knob.style.transform    = 'translateX(20px)';
                toggle.style.background = '#16a34a';
                row.style.borderColor   = '#16a34a';
                fields.classList.add('hidden');
                // Viewers are friend-gated now too (admin-assigned only, no self-service) --
                // still show the toggle list so admin can actually grant them access to someone.
                if (editingKey && editingKey !== 'admin') friendsSection.classList.remove('hidden');
                else friendsSection.classList.add('hidden');
            } else {
                knob.style.transform    = 'translateX(0px)';
                toggle.style.background = '#3f3f46';
                row.style.borderColor   = '#166534';
                fields.classList.remove('hidden');
                if (editingKey && editingKey !== 'admin') friendsSection.classList.remove('hidden');
            }
        }

        // Admin-only friend management inside the edit-user modal — bypasses the request/accept
        // flow (POST/DELETE /api/admin/friends create or remove an already-accepted row directly).
        let _editUserFriendKeys = new Set(); // accepted friends of the pilot currently being edited
        let _editUserFriendSince = {};      // pilotKey -> when that friendship started

        // Read-only admin view into a NetJets pilot's self-service rotation/tour data (set by the
        // pilot themselves in My Info -- admin has no edit UI for this, just visibility, same
        // reasoning as "Known, deliberately out-of-scope remainders" elsewhere in this app: build
        // the thing that's actually needed, not speculative admin-editing for a one-pilot beta).
        async function _loadEditUserNetjetsStatus(pilotKey) {
            const el = document.getElementById('edit-user-netjets-summary');
            try {
                const data = await fetch(`${API_BASE}/pilots/${pilotKey}?token=${encodeURIComponent(myToken)}`).then(r => r.json());
                pilotsCache[pilotKey] = data;
                const todayStr = _todayLocalDateStr();
                const ccDays = data.cc_schedule_days || [];
                if (ccDays.length) {
                    // CC overrides any Line-based rotation whenever it has data (same precedence
                    // _isNetJetsOnDuty() uses) -- report that, not a possibly-stale rotation row.
                    const todays = ccDays.find(d => d.date === todayStr);
                    const variantLabel = data.cc_variant ? `CC${data.cc_variant}` : 'CC schedule';
                    el.innerHTML = [
                        `${variantLabel} — ${ccDays.length} day${ccDays.length === 1 ? '' : 's'} on file.`,
                        todays ? `Today (${todayStr}): ${todays.status} · ${ccCodeInfo(todays.status).desc}` : `No CC day on file for today (${todayStr}).`,
                    ].map(l => `<span class="block">${l}</span>`).join('');
                    return;
                }
                const rotation = _resolveRotationAt(data.rotation_history, todayStr);
                if (!rotation) { el.textContent = 'No rotation saved yet.'; return; }
                const tourStart = _tourStartDateFor(pilotKey, todayStr);
                const lines = [`Rotation: ${rotation.days_on} on / ${rotation.days_off} off (since ${rotation.effective_from}).`];
                if (tourStart) {
                    const tail = _tourTailFor(pilotKey, tourStart);
                    const startApt = _tourStartAirportFor(pilotKey, tourStart);
                    lines.push(`On duty — tour started ${tourStart}.`);
                    lines.push(tail ? `Tail: ${tail} (${ejaCallsignFor(tail)})` : 'No tail saved for this tour yet.');
                    if (startApt) lines.push(`Starting airport: ${startApt}`);
                } else {
                    lines.push('Currently off-duty.');
                }
                el.innerHTML = lines.map(l => `<span class="block">${l}</span>`).join('');
            } catch {
                el.textContent = 'Failed to load.';
            }
        }
        function ejaCallsignFor(tail) {
            const digits = (tail || '').replace(/\D/g, '');
            return digits ? `EJA${digits}` : '—';
        }

        async function _loadEditUserFriends(pilotKey) {
            const listEl = document.getElementById('edit-user-friends-list');
            listEl.innerHTML = `<p class="text-xs text-zinc-600 py-1">Loading…</p>`;
            let data = {};
            try {
                data = await fetch(`${API_BASE}/admin/friends/${pilotKey}?token=${encodeURIComponent(myToken)}`).then(r => r.json());
            } catch {}
            _editUserFriendKeys = new Set((data.friends || []).map(f => f.pilotKey));
            _editUserFriendSince = Object.fromEntries((data.friends || []).map(f => [f.pilotKey, f.since]));
            _renderEditUserRequests(pilotKey, data.incoming || [], data.outgoing || []);
            _renderEditUserFriendsList(pilotKey);
        }

        // SQLite datetime ('YYYY-MM-DD HH:MM:SS', UTC) to ms.
        const _adminDbMs = s => Date.parse(String(s || '').replace(' ', 'T') + 'Z') || 0;

        // Pending requests for the pilot being edited: theirs waiting on someone, and others' waiting on them.
        function _renderEditUserRequests(pilotKey, incoming, outgoing) {
            const el = document.getElementById('edit-user-requests');
            const rows = [
                ...incoming.map(r => ({ ...r, dir: 'in' })),
                ...outgoing.map(r => ({ ...r, dir: 'out' })),
            ];
            if (!rows.length) { el.innerHTML = ''; el.classList.add('hidden'); return; }
            el.classList.remove('hidden');
            el.innerHTML = `<p class="text-[9px] font-black text-amber-500 uppercase tracking-widest">Pending requests</p>` + rows.map(r => `
                <div class="flex items-center gap-2 py-2 px-3 rounded-xl" style="border:1px solid #3f3f46">
                    <div class="flex-1 min-w-0">
                        <div class="text-sm font-black text-white truncate">${escapeHtml(r.name || r.pilotKey)}</div>
                        <div class="text-[10px] text-zinc-500">${r.dir === 'in' ? 'Sent to this pilot' : 'Sent by this pilot'} · ${_adminAgo(_adminDbMs(r.since))}${r.isViewer ? ' · view only' : ''}</div>
                    </div>
                    <button onclick="_adminResolveRequest('${pilotKey}', '${r.pilotKey}', true, 'edit')" class="text-[10px] font-black uppercase px-2.5 py-1.5 rounded-lg bg-emerald-700/40 text-emerald-300 hover:bg-emerald-700/60">Accept</button>
                    <button onclick="_adminResolveRequest('${pilotKey}', '${r.pilotKey}', false, 'edit')" class="text-[10px] font-black uppercase px-2.5 py-1.5 rounded-lg bg-zinc-800 text-zinc-400 hover:text-red-400">Cancel</button>
                </div>`).join('');
        }

        // Accept a pending request (POST upgrades it to a friendship and notifies both) or cancel it (DELETE).
        async function _adminResolveRequest(pilotA, pilotB, accept, from) {
            try {
                const r = await fetch(`${API_BASE}/admin/friends`, {
                    method: accept ? 'POST' : 'DELETE',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ token: myToken, pilotA, pilotB })
                });
                if (!r.ok) { showToast('Could not update the request', 'error'); return; }
                showToast(accept ? 'Request accepted' : 'Request cancelled');
                if (from === 'edit') _loadEditUserFriends(pilotA); else loadAdminFriends();
            } catch { showToast('Network error', 'error'); }
        }

        function _renderEditUserFriendsList(pilotKey) {
            const listEl = document.getElementById('edit-user-friends-list');
            // Friends first, then everyone else (dimmed); each group keeps the user-list order.
            const candidates = _adminUsers.filter(u => u.pilot_key !== pilotKey && u.pilot_key !== 'admin' && u.role !== 'viewer')
                .sort((a, b) => _editUserFriendKeys.has(b.pilot_key) - _editUserFriendKeys.has(a.pilot_key));
            if (!candidates.length) {
                listEl.innerHTML = `<p class="text-xs text-zinc-600 py-1">No other pilots to friend yet.</p>`;
                return;
            }
            listEl.innerHTML = candidates.map(u => {
                const c  = PILOT_COLORS[u.pilot_key] || '#6366f1';
                const on = _editUserFriendKeys.has(u.pilot_key);
                return `<label class="flex items-center justify-between py-2 px-3 rounded-xl cursor-pointer transition-colors ${on ? '' : 'opacity-50'}" style="background:${on ? c+'14' : 'transparent'};border:1px solid ${on ? c+'50' : '#3f3f46'}">
                    <div class="flex items-center gap-2.5 min-w-0">
                        <div class="w-6 h-6 rounded-lg flex items-center justify-center text-[10px] font-black shrink-0" style="background:${c}22;color:${c}">${(u.name || u.pilot_key)[0].toUpperCase()}</div>
                        <div class="min-w-0"><span class="block text-sm font-black text-white truncate">${escapeHtml(u.name || u.pilot_key)}</span>${on && _editUserFriendSince[u.pilot_key] ? `<span class="block text-[10px] text-zinc-500">friends since ${new Date(_adminDbMs(_editUserFriendSince[u.pilot_key])).toLocaleDateString()}</span>` : ""}</div>
                    </div>
                    <div onclick="_toggleAdminFriend('${pilotKey}', '${u.pilot_key}', ${!on})" class="w-11 h-6 rounded-full flex items-center transition-all cursor-pointer px-0.5 shrink-0" style="background:${on ? c+'cc' : '#3f3f46'}">
                        <div class="w-5 h-5 rounded-full bg-white shadow transition-transform" style="transform:translateX(${on ? '20px' : '0px'})"></div>
                    </div>
                </label>`;
            }).join('');
        }

        async function _toggleAdminFriend(pilotKey, otherKey, makeFriend) {
            try {
                const r = await fetch(`${API_BASE}/admin/friends`, {
                    method: makeFriend ? 'POST' : 'DELETE',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ token: myToken, pilotA: pilotKey, pilotB: otherKey })
                });
                if (!r.ok) { showToast('Could not update friendship', 'error'); return; }
                _loadEditUserFriends(pilotKey); // a new friendship may have been a pending request
            } catch { showToast('Network error', 'error'); }
        }

        function openEditUserModal(pilotKey) {
            const errEl = document.getElementById('edit-user-error');
            errEl.classList.add('hidden');
            document.getElementById('edit-user-key').value = pilotKey || '';
            document.getElementById('edit-user-title').textContent = pilotKey ? 'Edit User' : 'Add User';
            document.getElementById('edit-user-save-btn').textContent = pilotKey ? 'Save' : 'Add User';

            const friendsSection = document.getElementById('edit-user-friends-section');
            if (pilotKey) {
                const u = _adminUsers.find(x => x.pilot_key === pilotKey);
                if (u) {
                    const isViewer = u.role === 'viewer';
                    _toggleViewerMode(isViewer);
                    const nameParts = (u.name || '').split(' ');
                    document.getElementById('edit-user-first').value = nameParts[0] || '';
                    document.getElementById('edit-user-last').value = nameParts.slice(1).join(' ') || '';
                    document.getElementById('edit-user-base').value = u.base || '';
                    _editUserOriginalBase = (u.base || '').toUpperCase().trim();
                    document.getElementById('edit-user-base-effective-row').classList.add('hidden');
                    document.getElementById('edit-user-base-effective').value = new Date().toISOString().slice(0, 10);
                    document.getElementById('edit-user-home').value = u.home_airport || '';
                    const asel = _airlineSelectValue(u.airline_code || '', u.parser_type || '');
                    document.getElementById('edit-user-airline-sel').value = asel;
                    document.getElementById('edit-user-role').value = isViewer ? '' : (u.role || '');
                    _calLinkOrig['edit-user'] = { airline: asel, url: '' };
                    _onAirlineChange();
                    const aopt = AIRLINE_OPTIONS.find(o => o.icao === asel);
                    if (aopt?.needsIcs) {
                        fetch(`${API_BASE}/pilots/${u.pilot_key}/ics-url${myToken ? `?token=${myToken}` : ''}`)
                            .then(r => r.ok ? r.json() : null)
                            .then(d => { if (d?.url) _calLinkLoaded('edit-user', asel, d.url); })
                            .catch(() => {});
                    }
                    const netjetsSection = document.getElementById('edit-user-netjets-section');
                    if (asel === 'EJA') {
                        netjetsSection.classList.remove('hidden');
                        document.getElementById('edit-user-netjets-summary').textContent = 'Loading…';
                        _loadEditUserNetjetsStatus(u.pilot_key);
                    } else {
                        netjetsSection.classList.add('hidden');
                    }
                    if (pilotKey === 'admin') {
                        friendsSection.classList.add('hidden');
                    } else {
                        friendsSection.classList.remove('hidden');
                        _loadEditUserFriends(pilotKey);
                    }
                }
            } else {
                _toggleViewerMode(false);
                ['edit-user-first','edit-user-last','edit-user-base','edit-user-home','edit-user-role'].forEach(id => document.getElementById(id).value = '');
                document.getElementById('edit-user-airline-sel').value = '';
                document.getElementById('edit-user-ics-url').value = '';
                _calLinkOrig['edit-user'] = { airline: '', url: '' };
                document.getElementById('edit-user-ics-row').classList.add('hidden');
                document.getElementById('edit-user-netjets-section').classList.add('hidden');
                // A brand-new pilot has no prior base to protect -- nothing to date.
                _editUserOriginalBase = '';
                document.getElementById('edit-user-base-effective-row').classList.add('hidden');
                friendsSection.classList.add('hidden');
            }
            document.getElementById('edit-user-modal').classList.remove('hidden');
        }

        function closeEditUserModal() {
            document.getElementById('edit-user-modal').classList.add('hidden');
        }

        async function saveUser() {
            const pilotKey = document.getElementById('edit-user-key').value;
            const firstName = document.getElementById('edit-user-first').value.trim();
            const lastName  = document.getElementById('edit-user-last').value.trim();
            const base        = _editUserIsViewer ? '' : document.getElementById('edit-user-base').value.trim();
            const baseChanged  = !_editUserIsViewer && pilotKey && base !== _editUserOriginalBase;
            const baseEffectiveFrom = baseChanged ? (document.getElementById('edit-user-base-effective').value || null) : null;
            const homeAirport = _editUserIsViewer ? '' : document.getElementById('edit-user-home').value.trim();
            const airlineSel  = document.getElementById('edit-user-airline-sel').value;
            const airlineOpt  = AIRLINE_OPTIONS.find(o => o.icao === airlineSel) || { dbCode: '', parser: 'other', needsIcs: false };
            const airline     = _editUserIsViewer ? '' : (airlineOpt.dbCode || '');
            const role        = _editUserIsViewer ? 'viewer' : document.getElementById('edit-user-role').value.trim();
            const parser      = _editUserIsViewer ? 'none' : airlineOpt.parser;
            const icsUrl      = (!_editUserIsViewer && airlineOpt.needsIcs) ? document.getElementById('edit-user-ics-url').value.trim() : '';
            const errEl       = document.getElementById('edit-user-error');
            const saveBtn     = document.getElementById('edit-user-save-btn');

            if (!firstName) { errEl.textContent = 'First name required'; errEl.classList.remove('hidden'); return; }

            errEl.classList.add('hidden');
            saveBtn.textContent = 'Saving…';
            saveBtn.disabled = true;

            try {
                let finalPilotKey = pilotKey;
                if (pilotKey) {
                    const r = await fetch(`${API_BASE}/pilots/${pilotKey}`, {
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ token: myToken, name: `${firstName} ${lastName}`.trim(), base, homeAirport, role, parserType: parser, airlineCode: airline, baseEffectiveFrom })
                    });
                    if (!r.ok) { errEl.textContent = 'Save failed — try again'; errEl.classList.remove('hidden'); return; }
                } else {
                    const r = await fetch(`${API_BASE}/join`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ firstName, lastName, base, homeAirport, role, parserType: parser, airlineCode: airline })
                    });
                    if (!r.ok) { errEl.textContent = 'Save failed — try again'; errEl.classList.remove('hidden'); return; }
                    const data = await r.json();
                    finalPilotKey = data.pilotKey;
                }
                if (icsUrl && finalPilotKey) {
                    saveBtn.textContent = 'Syncing…';
                    const syncR = await fetch(`${API_BASE}/pilots/${finalPilotKey}/sync-ics`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ url: icsUrl, token: myToken })
                    });
                    if (!syncR.ok) {
                        const syncErr = await syncR.json().catch(() => ({}));
                        errEl.textContent = `Saved, but ICS sync failed: ${syncErr.error || 'Unknown'}`;
                        errEl.classList.remove('hidden');
                    }
                }
                closeEditUserModal();
                await loadAdminUsers();
                showToast(pilotKey ? 'User updated' : 'User added');
            } catch { errEl.textContent = 'Network error'; errEl.classList.remove('hidden'); }
            finally { saveBtn.textContent = pilotKey ? 'Save' : 'Add User'; saveBtn.disabled = false; }
        }

