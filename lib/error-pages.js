// Branded error pages (404, 500, a login link that no longer works), in the landing page's look: the logo
// floating over the dark background, the CrewSync wordmark, the code, a short line, one button back in.
// Self-contained CSS on purpose: pages.css is Tailwind built from the pages' own markup, and a crashed
// server should still be able to send this. Only for pages; /api/ answers stay JSON (the app reads them).

const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function errorPage({ code, title, message, button = 'Open CrewSync', href = '/app' }) {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="theme-color" content="#09090b">
<meta name="robots" content="noindex">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<title>${esc(title)} · CrewSync</title>
<style>
  html, body { margin: 0; height: 100%; background: #050505; color: #f4f4f5;
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
  body { display: flex; flex-direction: column; min-height: 100dvh; }
  nav { padding: max(20px, env(safe-area-inset-top)) 24px 20px; }
  .brand { color: #3b82f6; font-weight: 900; font-style: italic; font-size: 18px; letter-spacing: -0.05em;
    text-transform: uppercase; text-decoration: none; }
  main { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center;
    text-align: center; padding: 24px 24px max(48px, env(safe-area-inset-bottom)); }
  .logo { width: 88px; height: 88px; border-radius: 24px; box-shadow: 0 0 60px rgba(59,130,246,0.3);
    animation: float 3.5s ease-in-out infinite, fade 0.6s ease both; }
  @keyframes float { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-10px); } }
  @keyframes fade { from { opacity: 0; } to { opacity: 1; } }
  .code { margin: 28px 0 0; font-size: 72px; font-weight: 900; font-style: italic; letter-spacing: -0.05em;
    line-height: 1; color: #27272a; }
  h1 { margin: 6px 0 10px; font-size: 26px; font-weight: 900; font-style: italic; letter-spacing: -0.04em;
    text-transform: uppercase; }
  h1 span { color: #3b82f6; }
  p { margin: 0 0 32px; max-width: 380px; color: #a1a1aa; font-size: 16px; line-height: 1.5; }
  .btn { display: inline-block; padding: 15px 30px; border-radius: 16px; background: #2563eb; color: #fff;
    font-weight: 900; font-size: 13px; letter-spacing: 0.04em; text-transform: uppercase; text-decoration: none;
    box-shadow: 0 0 40px rgba(59,130,246,0.25); }
  .btn:hover { background: #3b82f6; }
</style>
</head>
<body>
<nav><a class="brand" href="/">CrewSync</a></nav>
<main>
  <img class="logo" src="/icon-192.png" alt="CrewSync">
  <div class="code">${esc(code)}</div>
  <h1>${esc(title).replace(/^(\S+)/, '<span>$1</span>')}</h1>
  <p>${esc(message)}</p>
  <a class="btn" href="${esc(href)}">${esc(button)}</a>
</main>
</body>
</html>`;
}

const notFoundPage = () => errorPage({ code: '404', title: 'Page not found',
    message: "This page doesn't exist. The link may have a typo, or the page has moved." });
const serverErrorPage = () => errorPage({ code: '500', title: 'Something went wrong',
    message: "CrewSync hit an error on its end. It's been logged. Try again in a minute." });
const linkInvalidPage = () => errorPage({ code: '401', title: 'Login link not working',
    message: "This login link isn't valid anymore. Ask whoever sent it to you for a new one, then open CrewSync from that.",
    button: 'Back to CrewSync', href: '/' });

module.exports = { errorPage, notFoundPage, serverErrorPage, linkInvalidPage };
