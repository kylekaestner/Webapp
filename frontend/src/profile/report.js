        // ── Contact admin: problem reports and requests ─────────────────────────
        // Profile sheet → Feedback (#report-section) → #report-modal → POST /api/reports, with what
        // the pilot was looking at attached, so a report is ready to look into. Admin reads and deletes
        // them in Admin → Reports (loadAdminReports below). No status or reply goes back to the pilot.

        // The last few app errors, attached to a report (the server keeps 5 and masks login tokens).
        const _recentAppErrors = [];
        function _keepAppError(msg) {
            _recentAppErrors.push(`${new Date().toISOString().slice(0, 19)}Z ${String(msg).slice(0, 280)}`);
            if (_recentAppErrors.length > 5) _recentAppErrors.shift();
        }
        window.addEventListener('error', e => _keepAppError(`${e.message || 'error'}${e.filename ? ` (${e.filename.split('/').pop()}:${e.lineno})` : ''}`));
        window.addEventListener('unhandledrejection', e => _keepAppError(`promise: ${e.reason?.message || e.reason || 'rejected'}`));

        function openReportModal() {
            document.getElementById('report-message').value = '';
            const btn = document.getElementById('report-send-btn');
            btn.disabled = false; btn.textContent = 'Send';
            document.getElementById('report-modal').classList.remove('hidden');
            setTimeout(() => document.getElementById('report-message').focus(), 50);
        }
        function closeReportModal() { document.getElementById('report-modal').classList.add('hidden'); }

        function _reportContext() {
            return {
                version: document.getElementById('profile-version')?.textContent || '',
                view: currentView,
                viewing: currentPilot,
                month: `${viewDate.getFullYear()}-${String(viewDate.getMonth() + 1).padStart(2, '0')}`,
                parser: pilotsCache[myPilot]?.parser_type || '',
                device: navigator.userAgent,
                screen: `${window.innerWidth}x${window.innerHeight}`,
                standalone: !!(window.matchMedia?.('(display-mode: standalone)').matches || navigator.standalone),
                url: location.pathname + location.search,
                errors: _recentAppErrors.slice(),
            };
        }

        async function sendReport() {
            const message = document.getElementById('report-message').value.trim();
            if (message.length < 3) { showToast('Tell us a little about it first', 'error'); return; }
            const btn = document.getElementById('report-send-btn');
            btn.disabled = true; btn.textContent = 'Sending…';
            const r = await fetch(`${API_BASE}/reports`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ token: myToken, message, context: _reportContext() }),
            }).catch(() => null);
            if (!r || !r.ok) {
                const err = r ? (await r.json().catch(() => ({}))).error : null;
                showToast(err || 'Couldn\'t send. Check your connection and try again.', 'error');
                btn.disabled = false; btn.textContent = 'Send';
                return;
            }
            closeReportModal();
            showToast('Thanks! Sent to admin.');
        }

        // ── Admin → Reports ─────────────────────────────────────────────────────
        async function loadAdminReports() {
            const pane = document.getElementById('admin-reports-pane');
            pane.innerHTML = '<div class="flex items-center justify-center gap-2 py-8 text-zinc-500 text-xs font-bold"><div class="spinner"></div><span>Loading…</span></div>';
            let rows;
            try {
                const r = await fetch(`${API_BASE}/admin/reports?token=${encodeURIComponent(myToken)}`);
                if (!r.ok) throw new Error();
                rows = await r.json();
            } catch { pane.innerHTML = '<div class="text-red-400 text-xs font-bold py-6 text-center">Failed to load reports</div>'; return; }
            const ctxLine = (label, v) => v === undefined || v === '' || v === null ? '' : `<div><span class="text-zinc-500">${label}</span> ${escapeHtml(String(v))}</div>`;
            pane.innerHTML = `<div class="text-[10px] text-zinc-500 mb-2">${rows.length} report${rows.length === 1 ? '' : 's'}, newest first</div>` + (rows.length ? rows.map(r => {
                const c = r.context || {};
                const at = Date.parse(String(r.created_at || '').replace(' ', 'T') + 'Z');
                const details = [ctxLine('Version', c.version), ctxLine('Screen', [c.view, c.viewing && c.viewing !== r.pilot_key ? `viewing ${PILOT_NAMES[c.viewing] || c.viewing}` : '', c.month].filter(Boolean).join(' · ')),
                    ctxLine('Parser', c.parser || r.parser_type), ctxLine('Device', c.device), ctxLine('Window', c.screen ? `${c.screen}${c.standalone ? ' · home-screen app' : ''}` : ''),
                    ...(c.errors || []).map(e => `<div class="text-red-300/80">${escapeHtml(e)}</div>`)].join('');
                return `<div class="rounded-xl p-3.5 space-y-1.5" style="background:#111113;border:1px solid #1c1c1f">
                    <div class="flex items-center gap-2 text-[10px] font-black uppercase tracking-wide">
                        <span class="text-white normal-case">${escapeHtml(r.pilot_name || r.pilot_key)}</span>
                        <span class="text-zinc-600 normal-case font-bold">${_adminAgo(at)}</span>
                        <span class="flex-1"></span>
                        ${c.auto ? '<span class="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300">Unread schedule</span>' : ''}
                        <button onclick="adminDeleteReport(${Number(r.id)})" class="text-[10px] font-black uppercase text-zinc-500 hover:text-red-400">Delete</button>
                    </div>
                    <div class="text-sm text-zinc-100 whitespace-pre-line">${escapeHtml(r.message)}</div>
                    ${r.attachment_size ? `<a href="${API_BASE}/admin/reports/${Number(r.id)}/attachment?token=${encodeURIComponent(myToken)}" download class="inline-block text-[11px] font-black text-blue-400 hover:text-blue-300">⬇ ${escapeHtml(r.attachment_name || 'file')} · ${Math.max(1, Math.round(r.attachment_size / 1024))} KB</a>` : ''}
                    ${details ? `<details class="text-[10px] text-zinc-400"><summary class="cursor-pointer text-zinc-500 font-bold">Details</summary><div class="mt-1.5 space-y-0.5 break-words">${details}</div></details>` : ''}
                </div>`;
            }).join('') : '<div class="text-xs text-zinc-600 py-6 text-center">No reports yet</div>');
        }

        async function adminDeleteReport(id) {
            const ok = await showConfirm('Delete this report?', 'This can\'t be undone.', { label: 'Delete', danger: true });
            if (!ok) return;
            const r = await fetch(`${API_BASE}/admin/reports/${id}?token=${encodeURIComponent(myToken)}`, { method: 'DELETE' }).catch(() => null);
            if (!r || !r.ok) { showToast('Delete failed', 'error'); return; }
            showToast('Report deleted');
            loadAdminReports();
        }
