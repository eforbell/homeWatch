'use strict';

// Suite identity (Home Base Feature-10; docs/plan-phase-1.md, "Who can see it"). SOVEREIGN_AUTH_MODE picks how Home
// Watch knows who is asking: 'local' (the default, and every install's start) lets anyone who can reach it read;
// 'tailnet' takes the household member nginx names, looked up in the directory snapshot Home Base publishes.
//
// Home Watch keeps no list of its own people: being an active household member with access to it is enough to read.
// Every member has access by default (its catalog entry doesn't mark it administrator-only), kids included, unless
// Home Base gave a member an explicit app list without it. The directory's role, read on every request, decides
// writes: parents only (notes and settings, a later slice). The app's own state never grants anything.

const { createIdentity, createRequestGuard, createSnapshotReader, guardHttp } = require('sovereign-auth');

const APP_ID = 'home-watch';

// Requests that need no member: Home Base's health probe (it comes over the socket without identity headers) and
// the page's static files (scripts, styles, icons: never data). The page itself and the API go through the gate.
const OPEN_PATHS = new Set(['/api/health']);
const ASSET_PATH = /^\/[\w.-]+\.(?:css|js|svg|png|ico)$/;

// SOVEREIGN_HOMEBASE_UID: the owner Home Base gives its directory snapshot. Never root.
function homeBaseUid(value) {
  const text = String(value ?? '').trim();
  const uid = /^[1-9][0-9]{0,9}$/.test(text) ? Number(text) : NaN;
  if (!(uid < 4294967295)) throw new Error(`SOVEREIGN_HOMEBASE_UID must be the Home Base user's uid, not '${text}'`);
  return uid;
}

// The origin every write must come from in tailnet mode: the address Home Base publishes the app at.
function publicOrigin(value) {
  let url;
  try { url = new URL(String(value ?? '')); } catch { url = null; }
  if (!url || url.protocol !== 'https:') throw new Error(`tailnet mode needs APP_PUBLIC_URL, the app's https address, not '${value ?? ''}'`);
  return url.origin;
}

const REFUSALS = {
  directory: {
    status: 503,
    title: "Home Watch can't check who you are right now",
    text: "It couldn't read the household directory from Home Base. Try again in a minute, and if this keeps happening, tell whoever runs Home Base.",
  },
  not_member: {
    status: 403,
    title: "Home Watch doesn't know you yet",
    text: 'Ask whoever runs Home Base to give you access to Home Watch.',
  },
};

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function askPage({ title, text }) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Home Watch</title>
<style>
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 16px; box-sizing: border-box;
    font: 16px/1.5 system-ui, -apple-system, sans-serif; background: #f6f4ef; color: #22201b; }
  main { max-width: 28rem; }
  h1 { font-size: 1.4rem; margin: 0 0 .5rem; }
  p { margin: 0; color: #5d584e; }
  @media (prefers-color-scheme: dark) { body { background: #141310; color: #ece8df; } p { color: #a39d90; } }
</style>
</head>
<body><main><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></main></body>
</html>
`;
}

function send(res, status, type, body) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

const isApiPath = (pathname) => /^\/api(?:\/|$)/i.test(pathname);

// createSuiteIdentity(env) checks the configuration once, at startup: an unknown mode, or tailnet mode off the app's
// socket or without Home Base's uid and the public address, refuses to start (it never starts open by mistake).
// gate(req, res, pathname) returns the member ({} in local mode), or null after answering the request itself.
function createSuiteIdentity(env = process.env, { reader } = {}) {
  const mode = env.SOVEREIGN_AUTH_MODE === undefined ? 'local' : env.SOVEREIGN_AUTH_MODE;
  const tailnet = String(mode).trim() === 'tailnet';
  const snapshotReader = tailnet ? reader || createSnapshotReader({ homeBaseUid: homeBaseUid(env.SOVEREIGN_HOMEBASE_UID) }) : null;
  const identity = createIdentity({ appId: APP_ID, mode, listen: env.SOVEREIGN_LISTEN, reader: snapshotReader });
  // In tailnet mode a member's identity rides on every request, like a cookie, so a write is accepted only as JSON
  // from Home Watch's own origin (wire contract, section 4.2). Home Watch is a low-friction app on the shared
  // hostname: the mutation guard only, no resource isolation.
  const guardRequest = tailnet
    ? guardHttp(createRequestGuard({ origin: publicOrigin(env.APP_PUBLIC_URL), isolate: false }), { mode: 'enforce' })
    : () => true;

  const REPORT_PATH = /^\/api\/report\.(csv|pdf)$/;
  const MEMBER_WRITE = '/api/devices/code';

  function gate(req, res, pathname) {
    if (!tailnet) return { local: true };
    const reading = req.method === 'GET' || req.method === 'HEAD';
    if (reading && (OPEN_PATHS.has(pathname) || ASSET_PATH.test(pathname))) return { open: true };
    if (!guardRequest(req, res)) return null;
    const isApi = isApiPath(pathname);
    // The API is for Home Watch's own page, which never links to it: a sibling hostname can navigate here with the
    // member's identity, so a navigation to the API is refused.
    // The one exception is a report download, which is a navigation from Home Watch's own page (same origin only).
    const ownDownload = REPORT_PATH.test(pathname) && reading && req.headers['sec-fetch-site'] === 'same-origin';
    if (isApi && req.headers['sec-fetch-mode'] === 'navigate' && !ownDownload) {
      send(res, 403, 'application/json; charset=utf-8', JSON.stringify({ error: "This address is only for Home Watch's own page.", code: 'not_a_page' }));
      return null;
    }
    const { member, reason } = identity.identify(req.headers);
    if (!member) {
      const refusal = REFUSALS[reason === 'no_snapshot' ? 'directory' : 'not_member'];
      if (isApi) send(res, refusal.status, 'application/json; charset=utf-8', JSON.stringify({ error: refusal.title, code: reason }));
      else send(res, refusal.status, 'text/html; charset=utf-8', askPage(refusal));
      return null;
    }
    // Writes (notes, settings, the home's layout and its devices) are a parent's, except a code to add a room probe:
    // anyone in the household can add their own computer (server.js refuses a second-monitor code from anyone else).
    if (!reading && member.role !== 'parent' && !(req.method === 'POST' && pathname === MEMBER_WRITE)) {
      send(res, 403, 'application/json; charset=utf-8', JSON.stringify({ error: 'A parent does that.', code: 'parent_only' }));
      return null;
    }
    return member;
  }

  return { mode: identity.mode, tailnet, identity, gate };
}

module.exports = { APP_ID, createSuiteIdentity, homeBaseUid, publicOrigin };
