// Schedule parsers, one place to require them from. autoDetectParser picks one for an upload when the pilot's parser_type is "other".
// Moved out of server.js unchanged (2026-12-06); tests/parsers.test.js pins the output.
const time = require('./time');
const ics = require('./ics');
const csv = require('./csv');
const vcs = require('./vcs');
const cc = require('./cc');
const { parseICS, parseRosterBusterICS } = ics;
const { parseCSV, parseCSV_skywest } = csv;
const { parseVCS_skywest } = vcs;

function autoDetectParser(filename, fileContent) {
    if (filename.endsWith('.vcs') || fileContent.includes('PRODID:SkyWest Inc SkedPlus+')) {
        const events = parseVCS_skywest(fileContent);
        if (events.length > 0) return { parser: 'vcs_skywest', events };
    }
    if (filename.endsWith('.ics')) {
        const rbEvents  = parseRosterBusterICS(fileContent);
        const stdEvents = parseICS(fileContent);
        if (rbEvents.length > 0 && rbEvents.length >= stdEvents.length)
            return { parser: 'ics_rosterbuster', events: rbEvents };
        return { parser: 'ics', events: stdEvents };
    }
    if (filename.endsWith('.csv')) {
        let swEvents = [], csvEvents = [];
        try { swEvents  = parseCSV_skywest(fileContent); } catch (_) {}
        try { csvEvents = parseCSV(fileContent, '');     } catch (_) {}
        if (swEvents.length > csvEvents.length) return { parser: 'csv_skywest', events: swEvents };
        if (csvEvents.length > 0)               return { parser: 'csv_republic', events: csvEvents };
    }
    return { parser: null, events: [] };
}

module.exports = { ...time, ...ics, ...csv, ...vcs, ...cc, autoDetectParser };
