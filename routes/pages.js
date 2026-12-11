// pages endpoints, moved out of server.js unchanged (2026-12-06). server.js calls this once, after
// everything it hands over exists, in the same spot the routes used to be registered from.
// ROOT: the project folder (server.js's own __dirname); file paths below are relative to it.
const ROOT = require('path').join(__dirname, '..');
module.exports = function register(app, deps) {
    const {
        path, sendAppHtml, DEMO_PILOTS, buildDemoSegments, demoPilotExtras, getDB, cleanText,
        generateToken, cleanAirport,
    } = deps;

// Landing page at root (unauthenticated entry point)
app.get('/', (req, res) => {
    res.sendFile(path.join(ROOT, 'public', 'landing.html'));
});

// Dynamic manifest — embeds ?u=TOKEN into start_url so iOS PWA shortcut preserves auth
app.get('/manifest.json', (req, res) => {
    const token = req.query.u;
    const manifest = {
        name: 'CrewSync', short_name: 'CrewSync',
        description: 'Flight crew scheduling and tracking',
        start_url: token ? `/app?u=${encodeURIComponent(token)}` : '/app',
        display: 'standalone',
        background_color: '#000000', theme_color: '#000000',
        orientation: 'portrait-primary',
        icons: [
            { src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' },
            { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
            { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' }
        ]
    };
    res.setHeader('Content-Type', 'application/manifest+json');
    res.json(manifest);
});

// Main app
app.get('/app', sendAppHtml);

// Manual / wiki — public, no auth required
app.get('/manual', (req, res) => {
    res.sendFile(path.join(ROOT, 'public', 'manual.html'));
});

// Join / onboarding
app.get('/join', (req, res) => {
    res.sendFile(path.join(ROOT, 'public', 'join.html'));
});

// Demo — read-only view, no token required
app.get('/demo', sendAppHtml);

// Demo API — returns fake data, never touches the real DB. Segments are built
// fresh per request (anchored to the current month) rather than once at
// server start, so the demo never goes stale no matter how long the server
// has been running -- see demo-data.js for why.
app.get('/api/demo/pilots/:pilotKey', (req, res) => {
    const key = req.params.pilotKey;
    const pilot = DEMO_PILOTS[key];
    if (!pilot) return res.status(404).json({ error: 'Demo pilot not found' });
    const segments = buildDemoSegments()[key] || [];
    res.json({ ...pilot, ...demoPilotExtras(key, segments), segments });
});

// Demo live tracking: simulated from the demo schedule (lib/demo-live.js), same reply shapes
// as the real endpoints, so the map and grid show the fake crew flying on time.
const demoLive = require('../lib/demo-live');
app.get('/api/demo/flight-status', (req, res) => res.json(demoLive.flightStatus(req.query)));
app.get('/api/demo/live-position', (req, res) => res.json(demoLive.livePosition(req.query)));
app.get('/api/demo/early-landings', (req, res) => res.json({ callsigns: [] }));
// Airport names and coordinates aren't crew data: send the demo to the real lookups.
app.get('/api/demo/airports/:what(cities|coords)', (req, res) => {
    const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
    res.redirect(307, `/api/airports/${req.params.what}${qs}`);
});

// Join: create a new pilot
app.post('/api/join', async (req, res) => {
    const { firstName, lastName, base, homeAirport, role, parserType, airlineCode } = req.body;
    if (!firstName) return res.status(400).json({ error: 'Name required' });
    // Airline/operator is required: it picks the parser and how the schedule arrives (viewers send 'none').
    if (!String(parserType || '').trim()) return res.status(400).json({ error: 'Pick your airline or operator' });
    if (parserType === 'other' && !cleanText(role, 40)) return res.status(400).json({ error: 'Enter your airline or operation' });

    const db = getDB();
    const name = cleanText(lastName ? `${cleanText(firstName)} ${cleanText(lastName)}` : firstName);
    if (!name) return res.status(400).json({ error: 'Name required' });
    // Derive a unique pilot_key from first name, add number suffix if collision
    const baseKey = String(firstName).trim().toLowerCase().replace(/[^a-z0-9]/g, '') || 'pilot';
    const token = generateToken();
    const safeRole    = cleanText(role, 40);
    const safeParser  = (String(parserType || 'other').trim().match(/^[a-z0-9_]{1,40}$/) || ['other'])[0];
    const safeCode    = cleanText(airlineCode, 8).toUpperCase();
    const safeHome    = cleanAirport(homeAirport);

    const tryInsert = (key, attempt) => {
        const finalKey = attempt === 0 ? key : `${key}${attempt}`;
        db.run(
            `INSERT INTO pilots (pilot_key, name, base, home_airport, role, parser_type, airline_code, token) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [finalKey, name, cleanAirport(base), safeHome, safeRole, safeParser, safeCode, token],
            function(err) {
                if (err && err.message.includes('UNIQUE')) return tryInsert(key, attempt + 1);
                if (err) return res.status(500).json({ error: err.message });
                res.json({ success: true, pilotKey: finalKey, token, link: `/app?u=${token}` });
            }
        );
    };
    tryInsert(baseKey, 0);
});
};
