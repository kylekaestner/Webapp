// NetJets CC schedule text (the pasted or OCR'd monthly email).
// Moved out of server.js unchanged (2026-12-06); tests/parsers.test.js pins the output.
const { ccNormalizeCode, ccCodeInfo } = require('../frontend/src/netjets/cc-codes.js');
// CC52/60/72/76 schedules have no feed at all -- confirmed directly against a real pilot's
// monthly schedule email, which is a literal day-by-day plain-text export the pilot pastes in.
// Format confirmed from that real sample, one line per day:
//   "Sun, Nov 01, 2026 OFF" / "Mon, Nov 02, 2026 X" / "Sat, Nov 14, 2026 P1"
// Status codes: the full NetJets legend lives in frontend/src/netjets/cc-codes.js, shared with the
// app (duty / training / travel / office / leave / off). OCR look-alikes are read as the code they
// match (XI -> X1, 09 -> O9). A code still not in the legend is kept as-is, counted as off, and reported.
const _CC_MONTHS = { jan:0, feb:1, mar:2, apr:3, may:4, jun:5, jul:6, aug:7, sep:8, oct:9, nov:10, dec:11 };
function parseCcScheduleText(text) {
    const days = [];
    const warnings = [];
    const lines = String(text || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const lineRe = /^[A-Za-z]{3},\s*([A-Za-z]{3})\s+(\d{1,2}),\s*(\d{4})\s+(\S.*)$/;
    for (const line of lines) {
        const m = line.match(lineRe);
        if (!m) {
            // The legend lines ("X - Regular duty assignment", etc.) and blank/header lines never
            // match the date pattern at all -- only warn on something that looks date-shaped but
            // still didn't parse, so the legend itself doesn't spam a false "unrecognized" report.
            // The email's own "Date:" header and "subject to change ... 2015 CBA" footer have a
            // year in them too, so they're skipped by name. Kept narrow so a garbled day still warns.
            if (/^Date:\s/i.test(line) || /subject to change/i.test(line)) continue;
            if (/\d{4}/.test(line)) warnings.push(`Line looked like a schedule day but didn't match the expected format: "${line}"`);
            continue;
        }
        const monKey = m[1].toLowerCase();
        const monthIdx0 = _CC_MONTHS[monKey];
        if (monthIdx0 === undefined) { warnings.push(`Unrecognized month abbreviation: "${m[1]}" in "${line}"`); continue; }
        const day = parseInt(m[2], 10), year = parseInt(m[3], 10);
        const raw = m[4].trim().split(/\s+/)[0];
        const pad = n => String(n).padStart(2, '0');
        const dateStr = `${year}-${pad(monthIdx0 + 1)}-${pad(day)}`;
        const prevKind = days.length ? ccCodeInfo(days[days.length - 1].status).kind : null;
        const code = ccNormalizeCode(raw, prevKind);
        if (!code) warnings.push(`Unrecognized status code "${raw}" on ${dateStr} -- treated as off-duty, confirm this is correct`);
        else if (code === 'EXT') warnings.push(`Read "${raw}" on ${dateStr} as an extended day (it follows a duty day)`);
        days.push({ date: dateStr, status: code || raw.toUpperCase() });
    }
    return { days, warnings };
}

module.exports = { parseCcScheduleText };
