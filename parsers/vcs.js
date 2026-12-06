// SkyWest SkedPlus+ .vcs parser (parser_type vcs_skywest).
// Moved out of server.js unchanged (2026-12-06); tests/parsers.test.js pins the output.

// SkyWest SkedPlus+ VCS parser (.vcs file from SkyWest scheduling)
function parseVCS_skywest(text) {
    // Decode a quoted-printable field value (handles soft line breaks and =XX escapes)
    function decodeQP(raw) {
        return raw
            .replace(/=\r?\n/g, '')                                          // soft line breaks
            .replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
    }

    // Extract a single-line property value, joining QP-folded continuation lines
    function extractProp(block, key) {
        const re = new RegExp(`^${key}[^\r\n]*:([^\r\n]*)(\r?\n[ \t][^\r\n]*)*`, 'm');
        const m = block.match(re);
        if (!m) return '';
        return m[0].split(/\r?\n/).map((l, i) => i === 0 ? l.replace(/^[^:]+:/, '') : l.replace(/^[ \t]/, '')).join('');
    }

    // Extract DESCRIPTION, which uses ENCODING=QUOTED-PRINTABLE with physical line soft-wraps.
    // Lines MUST be joined with \n preserved so decodeQP can match =\n soft-break sequences.
    // VCS property keys are ALL_CAPS before the colon — use that to detect next-property lines.
    function extractDesc(block) {
        const start = block.search(/^DESCRIPTION/m);
        if (start < 0) return '';
        const chunk = block.slice(start);
        const lines = chunk.split(/\r?\n/);
        const rawLines = [lines[0].replace(/^DESCRIPTION[^:]*:/, '')];
        for (let i = 1; i < lines.length; i++) {
            if (/^[A-Z]+[;:]/.test(lines[i])) break;  // start of next VCS property (ALL_CAPS:)
            rawLines.push(lines[i]);
        }
        return decodeQP(rawLines.join('\n'));
    }

    const events = [];
    const seenUIDs = new Set();
    const blocks = text.split(/BEGIN:VEVENT/);

    for (const block of blocks.slice(1)) {
        const summary  = extractProp(block, 'SUMMARY').trim();
        const uid      = extractProp(block, 'UID').trim();
        const dtstart  = extractProp(block, 'DTSTART').trim();
        const dtend    = extractProp(block, 'DTEND').trim();

        if (summary === 'OFF') continue;
        if (summary.includes('(cont)')) continue;
        if (seenUIDs.has(uid)) continue;
        seenUIDs.add(uid);

        // RE2 / RE3 etc — reserve on-call window (floating local time, SFO base)
        if (/^RE\d*$/.test(summary)) {
            const parseLocal = s => s && s.length >= 13
                ? `${s.slice(0,4)}-${s.slice(4,6)}-${s.slice(6,8)}T${s.slice(9,11)}:${s.slice(11,13)}:00`
                : null;
            const dep = parseLocal(dtstart);
            const arr = parseLocal(dtend);
            if (dep) {
                events.push({
                    type: 'reserve',
                    departureTime:   dep,
                    arrivalTime:     arr || dep,
                    departureAirport: '',
                    arrivalAirport:   '',
                    flightNumber:    summary,
                    tail: '', trip: '', dh: false, blockMinutes: null
                });
            }
            continue;
        }

        // Pairing event — any "PREFIX PAIRING_CODE [AIRCRAFT]" summary (ADD, TRN, IOE, etc.)
        // Single-word events (NJM, MOV, PDS, PDE…) fall through here since they have no second token.
        const pairingM = summary.match(/^\S+\s+(\S+)(?:\s+(\S+))?/);
        if (!pairingM) continue;
        const tripName   = pairingM[1] || '';
        const defaultTail = pairingM[2] || '';

        const desc  = extractDesc(block);
        const lines = desc.split(/\n/);
        let currentDate = null;
        let prevDepMin = null;  // tracks last dep time (minutes) to detect midnight crossings within a day header

        for (const line of lines) {
            // Day header: "Tuesday 06-02-2026   Report: 17:52"
            const dayM = line.match(/(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\w*\s+(\d{2})-(\d{2})-(\d{4})/);
            if (dayM) {
                currentDate = `${dayM[3]}-${dayM[1]}-${dayM[2]}`;
                prevDepMin = null;  // reset on each new day header
                continue;
            }

            // New format (with tail#): "2. 5508  ER7  N84378  SFO  CLD  18:28  21:07  Block: 2:39"
            // acType identified by containing a digit (e.g. ER7); tail follows before airports
            const fullLegM = line.match(/^\s*\d+\.\s+(\*?\S+)\s+\S*\d\S*\s+(\S+)\s+([A-Z]{3,4})\s+([A-Z]{3,4})\s+(\d{1,2}:\d{2})\s+(\d{1,2}:\d{2})(?:.*?Block:\s*([\d:]+))?/);
            // Old format (no tail#): "2. 5508  ER7    SFO  CLD  18:37  20:27  Block: 1:50"
            const midLegM = !fullLegM && line.match(/^\s*\d+\.\s+(\*?\S+)\s+\S*\d\S*\s+([A-Z]{3,4})\s+([A-Z]{3,4})\s+(\d{1,2}:\d{2})\s+(\d{1,2}:\d{2})(?:.*?Block:\s*([\d:]+))?/);
            // DH/codeshare (no acType/tail): "3. 469  LAX  SFO  13:25  14:53"
            const shortLegM = !fullLegM && !midLegM && line.match(/^\s*\d+\.\s+(\S+)\s+([A-Z]{3,4})\s+([A-Z]{3,4})\s+(\d{1,2}:\d{2})\s+(\d{1,2}:\d{2})(?:.*?Block:\s*([\d:]+))?/);
            if ((!fullLegM && !midLegM && !shortLegM) || !currentDate) continue;

            let fltNum, tail, dep, arr, depT, arrT, blockStr;
            if (fullLegM) {
                [, fltNum, tail, dep, arr, depT, arrT, blockStr] = fullLegM;
            } else if (midLegM) {
                [, fltNum, dep, arr, depT, arrT, blockStr] = midLegM;
                tail = defaultTail;
            } else {
                [, fltNum, dep, arr, depT, arrT, blockStr] = shortLegM;
                tail = defaultTail;
            }
            fltNum = fltNum.replace(/^\*/, '');  // strip asterisk from amended flights
            if (dep === arr) continue;  // skip LCO/SHO/SBY/ground events

            const toMin = t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
            const depMin = toMin(depT);
            const arrMin = toMin(arrT);

            // Stand-up trip detection: if this leg departs earlier (in minutes) than the previous
            // leg under the same day header, it crossed midnight — advance currentDate by one day.
            if (prevDepMin !== null && depMin < prevDepMin) {
                const d = new Date(currentDate + 'T12:00:00Z');
                d.setUTCDate(d.getUTCDate() + 1);
                currentDate = d.toISOString().slice(0, 10);
            }
            prevDepMin = depMin;

            let arrDate = currentDate;
            if (arrMin < depMin) {
                const d = new Date(currentDate + 'T12:00:00Z');
                d.setUTCDate(d.getUTCDate() + 1);
                arrDate = d.toISOString().slice(0, 10);
            }
            const blockMinutes = blockStr
                ? parseInt(blockStr.split(':')[0]) * 60 + parseInt(blockStr.split(':')[1])
                : null;

            events.push({
                type: 'flight',
                departureTime:    `${currentDate}T${depT.padStart(5,'0')}:00`,
                arrivalTime:      `${arrDate}T${arrT.padStart(5,'0')}:00`,
                departureAirport: dep,
                arrivalAirport:   arr,
                flightNumber:     fltNum,
                tail:             tail || defaultTail,
                trip:             tripName,
                dh:               false,
                blockMinutes
            });
        }
    }

    events.sort((a, b) => (a.departureTime || '').localeCompare(b.departureTime || ''));
    return events;
}

module.exports = { parseVCS_skywest };
