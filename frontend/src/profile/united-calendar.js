        // ── Calendar link per airline, and United's CCS+ sign-in ──────────────
        // Both forms with an airline picker (admin Edit User = 'edit-user', My Info = 'my-info') keep the pilot's
        // calendar link in #<prefix>-ics-url, which the form's Save sends to /sync-ics.
        //
        // Changing airline (Brett, Sun Country to United): the saved link belongs to the old airline, so the field
        // empties when another airline is picked and comes back if the original one is picked again. The server
        // also drops the stored link when the parser changes (PUT /api/pilots/:key).
        //
        // United has no link to paste: CCS+ calendar sharing is one fixed address behind HTTP Basic (United ID +
        // a 15-character calendar password set in CCS+ -> Calendar -> ... -> Calendar Sharing). The modal turns
        // those into https://ID:PASSWORD@ccsplus.ual.com/..., and syncPilotICS() turns that into the login header.
        const UNITED_CAL_HOST = 'ccsplus.ual.com';
        const UNITED_CAL_PATH = '/calendarsyncapi/api/Calendar/GetCalendar';
        const UNITED_SAVED_PASSWORD = '__saved__'; // stands in for a saved password (routes/pilots.js ICS_SAVED_PASSWORD)
        const _calLinkOrig = {}; // prefix -> { airline, url } as loaded
        let _unitedCalFor = null;

        // The link box: #<prefix>-ics-url in the forms, #ics-sync-url in the Sync window.
        const _calUrlInput = prefix => document.getElementById(prefix === 'ics-sync' ? 'ics-sync-url' : `${prefix}-ics-url`);

        function _unitedCreds(url) {
            try {
                const u = new URL(url);
                if (u.host !== UNITED_CAL_HOST || !u.username) return null;
                return { id: decodeURIComponent(u.username), pass: decodeURIComponent(u.password) };
            } catch { return null; }
        }

        // Shows the United sign-in row instead of the link box when United is picked.
        function _applyUnitedMode(prefix) {
            if (prefix === 'ics-sync') return _icsSyncUnitedStatus(); // the Sync window, schedule/sync.js
            const isUnited = document.getElementById(`${prefix}-airline-sel`).value === 'UAL';
            _calUrlInput(prefix).classList.toggle('hidden', isUnited);
            document.getElementById(`${prefix}-united-row`).classList.toggle('hidden', !isUnited);
            if (!isUnited) return;
            document.getElementById(`${prefix}-ics-label`).textContent = 'United CCS+ calendar';
            document.getElementById(`${prefix}-ics-hint`).textContent = 'Uses your United ID and the calendar password from CCS+ Calendar Sharing.';
            const c = _unitedCreds(_calUrlInput(prefix).value);
            document.getElementById(`${prefix}-united-status`).textContent = c ? `Signed in as ${c.id}` : 'Not set up yet';
            document.querySelector(`#${prefix}-united-row button`).textContent = c ? 'Change' : 'Set up';
        }

        // The form loaded this pilot: remember their airline, and their link once it arrives.
        function _calLinkLoaded(prefix, airline, url) {
            _calLinkOrig[prefix] = { airline, url: url || '' };
            if (document.getElementById(`${prefix}-airline-sel`).value === airline) _calUrlInput(prefix).value = url || '';
            _applyUnitedMode(prefix);
        }

        // Called from the forms' airline-change handlers.
        function _calLinkAirlineChanged(prefix) {
            const val = document.getElementById(`${prefix}-airline-sel`).value;
            const orig = _calLinkOrig[prefix] || { airline: '', url: '' };
            _calUrlInput(prefix).value = val === orig.airline ? orig.url : '';
            _applyUnitedMode(prefix);
        }

        function openUnitedCalModal(prefix) {
            _unitedCalFor = prefix;
            const c = _unitedCreds(_calUrlInput(prefix).value);
            document.getElementById('united-cal-id').value = c?.id || '';
            const pass = document.getElementById('united-cal-pass');
            // The server never sends a saved password back (it sends UNITED_SAVED_PASSWORD), so the box stays
            // empty and blank means keep the saved one.
            const saved = c?.pass === UNITED_SAVED_PASSWORD;
            pass.value = saved ? '' : (c?.pass || '');
            pass.placeholder = saved ? 'Saved. Leave blank to keep it' : '15 characters';
            pass.type = 'password';
            document.getElementById('united-cal-error').classList.add('hidden');
            document.getElementById('united-cal-modal').classList.remove('hidden');
            setTimeout(() => document.getElementById(c ? 'united-cal-pass' : 'united-cal-id').focus(), 50);
        }

        function closeUnitedCalModal() {
            document.getElementById('united-cal-modal').classList.add('hidden');
            _unitedCalFor = null;
        }

        function saveUnitedCalModal() {
            const id = document.getElementById('united-cal-id').value.trim().toUpperCase();
            let pass = document.getElementById('united-cal-pass').value.trim();
            const err = document.getElementById('united-cal-error');
            const fail = msg => { err.textContent = msg; err.classList.remove('hidden'); };
            if (!/^[A-Z0-9]{3,12}$/.test(id)) return fail('Enter your United ID, like U123456.');
            if (!_unitedCalFor) return closeUnitedCalModal();
            const cur = _unitedCreds(_calUrlInput(_unitedCalFor).value);
            if (!pass && cur?.pass === UNITED_SAVED_PASSWORD && cur.id.toUpperCase() === id) pass = UNITED_SAVED_PASSWORD;
            if (!pass) return fail(cur?.pass === UNITED_SAVED_PASSWORD ? 'A new United ID needs its calendar password.' : 'Enter the calendar password you set in CCS+.');
            _calUrlInput(_unitedCalFor).value =
                `https://${encodeURIComponent(id)}:${encodeURIComponent(pass)}@${UNITED_CAL_HOST}${UNITED_CAL_PATH}`;
            const prefix = _unitedCalFor;
            _applyUnitedMode(prefix);
            closeUnitedCalModal();
            showToast(prefix === 'ics-sync' ? 'Saved. Press Sync to download the schedule' : 'Saved. Press Save to download the schedule');
        }
