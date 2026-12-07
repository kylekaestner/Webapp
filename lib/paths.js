// Where the server keeps its cache files: cache/ in the project root (CREWSYNC_CACHE_DIR overrides).
// They used to sit in the root as hidden files; cachePath() moves an old one into cache/ the first
// time it's asked for, so a deploy keeps everything the server had learned.
// Test mode (CREWSYNC_TEST=1) never creates the folder or moves anything: tests run on the droplet
// while the live server still has these files open.
const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const CACHE_DIR = process.env.CREWSYNC_CACHE_DIR || path.join(ROOT, 'cache');
const TEST = process.env.CREWSYNC_TEST === '1' || !!process.env.NODE_TEST_CONTEXT; // NODE_TEST_CONTEXT: under node --test

if (!TEST) fs.mkdirSync(CACHE_DIR, { recursive: true });

// name: the file's name in cache/. oldName: what it was called in the project root, if anything.
// A SQLite database moves with its -wal and -shm files.
function cachePath(name, oldName) {
    const p = path.join(CACHE_DIR, name);
    if (!TEST && oldName) {
        const old = path.join(ROOT, oldName);
        if (!fs.existsSync(p) && fs.existsSync(old)) {
            for (const suffix of ['', '-wal', '-shm']) {
                if (suffix && !fs.existsSync(old + suffix)) continue;
                try { fs.renameSync(old + suffix, p + suffix); console.log(`[cache] moved ${oldName}${suffix} to cache/${name}${suffix}`); }
                catch (e) { console.error(`[cache] could not move ${oldName}${suffix}:`, e.message); }
            }
        }
    }
    return p;
}

module.exports = { ROOT, CACHE_DIR, cachePath };
