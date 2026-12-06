// Schedule parsers, one place to require them from. autoDetectParser picks one for an upload when the pilot's parser_type is "other".
// Moved out of server.js (2026-12-06); tests/parsers.test.js pins the output.
const time = require('./time');
const ics = require('./ics');
const csv = require('./csv');
const vcs = require('./vcs');
const cc = require('./cc');
const { parseICS, parseRosterBusterICS } = ics;
const { parseCSV } = csv;
const { parseVCS_skywest } = vcs;

function autoDetectParser(filename, fileContent) {
    if (filename.endsWith('.vcs') || fileContent.includes('PRODID:SkyWest Inc SkedPlus+')) {
        const events = parseVCS_skywest(fileContent);
        if (events.length > 0) return { parser: 'vcs_skywest', events };
    }
    if (filename.endsWith('.ics')) {
        // A RosterBuster feed always goes to its own parser. The generic one reads any "XXX - YYY"
        // summary as a flight, so on a real RosterBuster feed it found more "flights" (76 vs 56) and won.
        const rbEvents = parseRosterBusterICS(fileContent);
        if (rbEvents.length > 0 || /^PRODID:.*RosterBuster/im.test(fileContent))
            return { parser: 'ics_rosterbuster', events: rbEvents };
        return { parser: 'ics', events: parseICS(fileContent) };
    }
    if (filename.endsWith('.csv')) {
        // Republic's layout. SkyWest pilots upload .vcs (the old SkyWest CSV parser was removed 2026-12-06).
        let csvEvents = [];
        try { csvEvents = parseCSV(fileContent, ''); } catch (_) {}
        if (csvEvents.length > 0) return { parser: 'csv_republic', events: csvEvents };
    }
    return { parser: null, events: [] };
}

module.exports = { ...time, ...ics, ...csv, ...vcs, ...cc, autoDetectParser };
