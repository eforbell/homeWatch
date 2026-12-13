'use strict';

// Home Watch: phase 1 slice 1. Runs the ping sender and answers Home Base's health probe. Storage, the
// classifier and the page arrive in later slices (docs/plan-phase-1.md, "Build slices").

const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { DEFAULT_SETTINGS } = require('./lib/classify');
const { createWanLoad, POLL_S } = require('./lib/wan-load');
const { createCollector } = require('./lib/collector');
const { createCompactor } = require('./lib/compact');
const { createDnsProbe, createWebProbe } = require('./lib/dns-web');
const { createFirstHop } = require('./lib/first-hop');
const { createPublisher } = require('./lib/publish');
const { createApi } = require('./lib/api');
const crypto = require('crypto');
const { createNotes } = require('./lib/notes');
const { ReportError, createReports } = require('./lib/report');
const { createSettings } = require('./lib/settings');
const { createTopology } = require('./lib/topology');
const { createProbeIngest } = require('./lib/probe-ingest');
const { WINDOW_S: ROOMS_WINDOW_S, internetFrom, roomHistory, roomsView } = require('./lib/rooms');
const { DEFAULTS: STATUS_DEFAULTS, createStatusTracker } = require('./lib/status');
const { createSuiteIdentity } = require('./lib/suite-identity');
const { createPingProbe } = require('./lib/ping-probe');
const { createStore } = require('./lib/store');

const DEFAULT_PORT = 3014;
const DEFAULT_INTERNET_TARGETS = '1.1.1.1,8.8.8.8,9.9.9.9';
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

// Apps load their own .env under Home Base (the executor never exports it into the unit).
function loadEnvFile(file = '.env') {
  if (fs.existsSync(file)) process.loadEnvFile(file);
}

// `ip -4 route show default` on Linux: "default via 192.168.1.1 dev eno1 proto dhcp metric 100".
// `route -n get default` on macOS (development only): "    gateway: 192.168.1.1".
function parseDefaultGateway(output) {
  const text = String(output || '');
  const linux = /^default via (\S+)/m.exec(text);
  const mac = /^\s*gateway:\s*(\S+)/m.exec(text);
  const candidate = (linux || mac || [])[1];
  return candidate && IPV4.test(candidate) ? candidate : null;
}

function detectDefaultGateway() {
  const attempts = process.platform === 'darwin'
    ? [['/sbin/route', ['-n', 'get', 'default']]]
    : [['ip', ['-4', 'route', 'show', 'default']]];
  for (const [command, args] of attempts) {
    try {
      const found = parseDefaultGateway(execFileSync(command, args, { encoding: 'utf8', timeout: 3000 }));
      if (found) return found;
    } catch { /* not available here */ }
  }
  return null;
}

// LAN_GATEWAY: 'auto' (default) or an IPv4 address. INTERNET_TARGETS: comma-separated IPv4 addresses, each
// probed under its own address as its label. The ISP first hop joins in slice 6 (discovery via tracepath).
function probeTargets(env = process.env, detectGateway = detectDefaultGateway) {
  const targets = [];
  const gatewaySetting = String(env.LAN_GATEWAY || 'auto').trim();
  const gateway = gatewaySetting === 'auto' ? detectGateway() : gatewaySetting;
  if (gateway && !IPV4.test(gateway)) throw new Error(`LAN_GATEWAY must be 'auto' or an IPv4 address, not '${gateway}'`);
  if (gateway) targets.push({ label: 'lan-gateway', address: gateway });
  const internet = String(env.INTERNET_TARGETS ?? DEFAULT_INTERNET_TARGETS).split(',').map((s) => s.trim()).filter(Boolean);
  for (const address of internet) {
    if (!IPV4.test(address)) throw new Error(`INTERNET_TARGETS must list IPv4 addresses, not '${address}'`);
    targets.push({ label: address, address });
  }
  if (!targets.length) throw new Error('no ping targets: set INTERNET_TARGETS or LAN_GATEWAY');
  return targets;
}

// Under Home Base, SOVEREIGN_LISTEN=unix:<path> names the socket nginx proxies to; without it, loopback TCP.
// Set at all, even blank, it must name a socket. Same contract as Remind Me's lib/listen.js.
function listenTarget(env = process.env) {
  if (env.SOVEREIGN_LISTEN !== undefined) {
    const value = String(env.SOVEREIGN_LISTEN).trim();
    const match = /^unix:(\/[^\0]+\.sock)$/.exec(value);
    if (!match) throw new Error(`SOVEREIGN_LISTEN must look like unix:/path/app.sock, not '${value}'`);
    return { socket: match[1] };
  }
  return { host: env.HOST || '127.0.0.1', port: Number(env.PORT) || DEFAULT_PORT };
}

const PUBLIC_DIR = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json; charset=utf-8' };
const DEFAULT_FONT_SANS = 'https://fonts.googleapis.com/css2?family=Source+Sans+3:wght@400;500;600;700&display=swap';
const DEFAULT_FONT_MONO = 'https://fonts.googleapis.com/css2?family=JetBrains+Mono:wght@400;500;600&display=swap';

// The suite's font stylesheet, from the SOVEREIGN_FONT_* settings Home Base writes (as Remind Me serves it).
function fontsCss(env = process.env) {
  const source = String(env.SOVEREIGN_FONT_SOURCE || 'google').trim().toLowerCase();
  if (source === 'off') return '/* Sovereign fonts disabled via SOVEREIGN_FONT_SOURCE=off */\n';
  const local = source === 'local';
  const sans = (local ? env.SOVEREIGN_FONT_SANS_CSS_URL_LOCAL : env.SOVEREIGN_FONT_SANS_CSS_URL) || DEFAULT_FONT_SANS;
  const mono = (local ? env.SOVEREIGN_FONT_MONO_CSS_URL_LOCAL : env.SOVEREIGN_FONT_MONO_CSS_URL) || DEFAULT_FONT_MONO;
  const safe = (u) => String(u).replace(/['\\\n\r]/g, '');
  return `/* Generated from environment */\n@import url('${safe(sans)}');\n@import url('${safe(mono)}');\n`;
}

// A file under public/ for a request path ("/" is the page), or null. Plain names only: no dot-files, no "..",
// nothing outside public/.
function staticFile(pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  if (!/^[A-Za-z0-9_-]+(\.[A-Za-z0-9]+)+$/.test(rel)) return null;
  const file = path.join(PUBLIC_DIR, rel);
  if (path.dirname(file) !== PUBLIC_DIR || !TYPES[path.extname(file)]) return null;
  try { return fs.statSync(file).isFile() ? file : null; } catch { return null; }
}

function sendFile(res, file) {
  const body = fs.readFileSync(file);
  // Never served stale: the files are small and on the LAN, and an update must reach every phone at once.
  res.writeHead(200, { 'content-type': TYPES[path.extname(file)], 'cache-control': 'no-cache', 'content-length': body.length,
    'x-content-type-options': 'nosniff' });
  res.end(body);
}

function sendText(res, status, type, text) {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'public, max-age=300', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

// /api/health is open (Home Base probes it over the socket without identity) and minimal: whether the
// collector is running, never addresses or verdicts. It is healthy whatever the WAN is doing, and while a
// restore is being rebuilt (state.restoring): the app is working, and Home Base's restore waits for readiness.
// A JSON request body, at most `limit` bytes. Rejects with { status, message } on anything else.
function readJson(req, limit = 8192) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) { reject({ status: 415, message: 'Send JSON.' }); return; }
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (tooLarge) return; // drained, not kept, so the 413 still reaches the client
      if (size > limit) { tooLarge = true; chunks.length = 0; reject({ status: 413, message: 'Too large.' }); return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject({ status: 400, message: 'Not valid JSON.' }); }
    });
    req.on('error', () => reject({ status: 400, message: 'The request broke off.' }));
  });
}

// In local mode nobody is signed in, so a write needs ADMIN_TOKEN (at least 16 characters, sent as X-Admin-Token);
// without one configured, local mode is read-only. Tailnet mode's gate has already checked the origin, and the parent
// role for every write but a room probe's code (handleWrite limits that one). The comparison is of SHA-256 digests:
// equal lengths whatever was sent, so timingSafeEqual never throws.
const MIN_ADMIN_TOKEN = 16;
function localWriteAllowed(req, env = process.env) {
  const expected = String(env.ADMIN_TOKEN || '');
  if (expected.length < MIN_ADMIN_TOKEN) return false;
  const digest = (v) => crypto.createHash('sha256').update(String(v)).digest();
  return crypto.timingSafeEqual(digest(req.headers['x-admin-token'] || ''), digest(expected));
}

// api (lib/api.js): status() and history({ from, to }) for the page. suite (lib/suite-identity.js): who may ask;
// every request passes its gate first (local mode lets everything through). writes: notes, settings and the home's
// layout ({ notes(query), addNote(body, who), removeNote(id, who), settings(), lanTargets(), updateSettings(body, who),
// topology({ full }), updateTopology(body, who), setFingerprint(body, who), deviceCode(body, who),
// removeDevice(id, who) }).
// probes: the two machine routes (docs/plan-phase-2.md, "Over the tailnet, and the gate"), handled before the
// household gate: { enroll(body), authenticate(token), report({ device, kind, body, member, t1 }) }.
function createServer({ probe, state = {}, api = null, suite = null, writes = null, reports = null, probes = null }) {
  // A read that throws (a malformed query, a file that can't be read) answers 500 instead of taking Home Watch down.
  // The async routes (writes, probes, reports) catch their own errors.
  return http.createServer((req, res) => {
    try { route(req, res); } catch (error) {
      console.warn(`[home-watch] ${req.method} ${req.url.split('?')[0]} failed: ${error.message}`);
      if (!res.headersSent) sendJson(res, 500, { error: 'Something went wrong reading that; try again.' });
      else res.destroy();
    }
  });
  function route(req, res) {
    let url;
    try { url = new URL(req.url, 'http://home-watch.invalid'); } catch { return sendJson(res, 400, { error: 'A malformed address.' }); }
    const { pathname, searchParams } = url;
    if (probes && PROBE_PATH.test(pathname)) { handleProbe(req, res, pathname, { probes, state, suite }); return; }
    const who = suite ? suite.gate(req, res, pathname) : { local: true };
    if (!who) return;
    const reading = req.method === 'GET' || req.method === 'HEAD';
    if (writes && pathname.startsWith('/api/') && !reading) {
      if (who.local && !localWriteAllowed(req)) {
        return sendJson(res, 403, { error: 'Changes need a household sign-in (or ADMIN_TOKEN in local mode).', code: 'read_only' });
      }
      // While a restore rebuilds, live/ is being replaced: a write now would put the old notes or settings back.
      if (state.restoring) return sendJson(res, 503, { error: 'Home Watch is restoring a backup; try again in a minute.', code: 'restoring' });
      return handleWrite(req, res, pathname, who, writes);
    }
    if (pathname === '/api/me' && reading) {
      return sendJson(res, 200, who.local
        // The page can't know ADMIN_TOKEN (it's for API clients), so in local mode the page never offers changes.
        ? { mode: 'local', canWrite: false, canAddDevice: false, name: null, role: null }
        : { mode: 'tailnet', canWrite: who.role === 'parent', canAddDevice: Boolean(writes && writes.topology), name: who.name ?? null, role: who.role ?? null });
    }
    if (writes && reading && pathname === '/api/notes') {
      const num = (name) => (searchParams.has(name) ? Number(searchParams.get(name)) : undefined);
      return sendJson(res, 200, { notes: writes.notes({ from: num('from'), to: num('to') }) });
    }
    if (writes && reading && pathname === '/api/settings') {
      const canManage = who.local ? localWriteAllowed(req) : who.role === 'parent';
      const settings = writes.settings();
      return sendJson(res, 200, canManage && writes.lanTargets ? { ...settings, lanTargets: writes.lanTargets() } : settings);
    }
    // Everyone sees rooms and device names; a parent also sees radio ids, channels and the home's fingerprint.
    if (writes && writes.topology && reading && pathname === '/api/topology') {
      return sendJson(res, 200, writes.topology({ full: who.local ? localWriteAllowed(req) : who.role === 'parent' }));
    }
    if (reports && req.method === 'GET' && (pathname === '/api/report.csv' || pathname === '/api/report.pdf')) {
      (pathname.endsWith('.pdf') ? reports.pdf(res, searchParams) : reports.csv(res, searchParams)).catch((error) => {
        if (res.headersSent) { res.destroy(); return; }
        const known = error instanceof ReportError;
        sendJson(res, known ? error.status : 500, { error: known ? error.message : 'The report failed.', code: known ? error.code : undefined });
      });
      return;
    }
    if (reports && reading && pathname === '/api/report/coverage') return sendJson(res, 200, reports.coverage());
    if (pathname === '/api/health' && reading) {
      const collector = probe.health();
      if (state.restoring) return sendJson(res, 200, { ok: true, restoring: true, collector });
      return sendJson(res, collector.alive ? 200 : 503, { ok: collector.alive, collector });
    }
    // While a restore is rebuilding, history is being rewritten: every read says so instead of answering half.
    if (api && reading && state.restoring && /^\/api\/(status|history|series|heatmap|incidents)$/.test(pathname)) {
      return sendJson(res, 200, { ready: false, restoring: true });
    }
    if (api && pathname === '/api/status' && reading) return sendJson(res, 200, api.status());
    // The Rooms section: everyone sees it (device names included, docs/plan-phase-2.md, "Decisions").
    if (probes && probes.rooms && reading && pathname === '/api/rooms') {
      return sendJson(res, 200, state.restoring ? { ready: false, restoring: true } : { ready: true, ...probes.rooms() });
    }
    const num = (name) => (searchParams.has(name) ? Number(searchParams.get(name)) : undefined);
    const roomPath = ROOM_HISTORY_PATH.exec(pathname);
    if (probes && probes.roomHistory && reading && roomPath) {
      if (state.restoring) return sendJson(res, 200, { ready: false, restoring: true });
      let body;
      try { body = probes.roomHistory({ id: roomPath[1], from: num('from'), to: num('to') }); } catch (error) {
        console.warn(`[home-watch] a room's history failed: ${error.message}`);
        return sendJson(res, 500, { error: "Couldn't read this room's history." });
      }
      return body ? sendJson(res, 200, { ready: true, ...body }) : sendJson(res, 404, { error: 'No such room.', code: 'no_room' });
    }
    if (api && pathname === '/api/history' && reading) {
      const body = api.history({ from: num('from'), to: num('to') });
      return sendJson(res, body.error ? 400 : 200, body);
    }
    if (api && reading && pathname === '/api/series') return sendJson(res, 200, api.series({ hours: num('hours') }));
    if (api && reading && pathname === '/api/heatmap') return sendJson(res, 200, api.heatmap({ days: num('days') }));
    if (api && reading && pathname === '/api/incidents') return sendJson(res, 200, api.incidents({ days: num('days') }));
    if (reading && pathname === '/sovereign-fonts.css') return sendText(res, 200, 'text/css; charset=utf-8', fontsCss());
    // The probes' scripts and installers (docs/plan-phase-2.md, "Install by download, then run"): plain text, the
    // same files as the repo's probes/ folder, for anyone who can read Home Watch.
    const probeFile = PROBE_FILE.exec(pathname);
    if (reading && probeFile) {
      let body;
      try { body = fs.readFileSync(path.join(__dirname, 'probes', probeFile[1], probeFile[2])); } catch { return sendJson(res, 404, { error: 'not found' }); }
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache', 'content-length': body.length,
        'x-content-type-options': 'nosniff', 'content-disposition': `inline; filename="${probeFile[2]}"` });
      return res.end(body);
    }
    if (reading && !pathname.startsWith('/api/')) {
      const file = staticFile(pathname);
      if (file) return sendFile(res, file);
    }
    return sendJson(res, 404, { error: 'not found' });
  }
}

// 'live' if something accepts connections on the socket path, 'stale' only when the connection is refused
// (a socket file nobody listens on). Any other error is thrown: it proves nothing either way.
function socketState(socketPath) {
  return new Promise((resolve, reject) => {
    const conn = net.connect(socketPath);
    conn.once('connect', () => { conn.destroy(); resolve('live'); });
    conn.once('error', (error) => {
      if (error.code === 'ECONNREFUSED') resolve('stale');
      else if (error.code === 'ENOENT') resolve('absent');
      else reject(error);
    });
  });
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

// One instance per socket: `<socket>.lock` holds the owner's pid, created exclusively. A lock whose pid is no
// longer running, or is this process's own pid (reused after a crash, as in a fresh PID namespace), is stale
// and replaced. (Two instances finding the same stale lock in the same instant could
// still race; Home Base runs one systemd service, so that needs a person starting two by hand at once.)
// Returns a release function.
function acquireLock(lockPath, pid = process.pid) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, `${pid}\n`);
      fs.closeSync(fd);
      return () => {
        try { if (fs.readFileSync(lockPath, 'utf8').trim() === String(pid)) fs.unlinkSync(lockPath); } catch { /* gone */ }
      };
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    let owner;
    try { owner = Number(fs.readFileSync(lockPath, 'utf8').trim()); } catch (error) {
      if (error.code === 'ENOENT') continue; // released in between: try again
      throw error;
    }
    if (Number.isInteger(owner) && owner > 0 && owner !== pid && pidAlive(owner)) {
      throw new Error(`${lockPath}: another instance (pid ${owner}) is running`);
    }
    try { fs.unlinkSync(lockPath); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  throw new Error(`${lockPath}: could not take the instance lock`);
}

const NOTE_PATH = /^\/api\/notes\/([0-9a-f]{12})$/;
const PROBE_PATH = /^\/api\/probe\/(enroll|report)$/;
const PROBE_FILE = /^\/probe\/(macos)\/(install\.sh|uninstall\.sh|home-watch-probe|ledger\.awk)$/;
const PROBE_BODY_LIMIT = 256 * 1024;
// Wall time with sub-millisecond precision, for the clock exchange (Date.now() rounds to whole milliseconds). The
// precise clock is anchored at start and never jumps, so once the system clock is stepped (chrony correcting it at
// boot, say) it no longer agrees: then the system clock wins, as everywhere else in Home Watch.
function preciseNow() {
  const precise = (performance.timeOrigin + performance.now()) / 1000;
  const wall = Date.now() / 1000;
  return Math.abs(precise - wall) < 0.002 ? precise : wall;
}

// The machine routes: a probe (or the second monitor) enrolling with a one-time code, and reporting with its device
// token. Not for browsers: no Origin (a browser always sends one on a POST), no navigation, JSON with a Bearer token
// (or the code); no CORS is ever granted, so another site's page can't even ask. A member's identity is recorded
// when present but isn't needed: tagged devices (a server, a shared PC) carry none. Refused while a restore runs.
// Failed enrollments are limited (a code is ~40 bits and lives 15 minutes). The limit is for everyone at once: anyone
// who can reach Home Watch could hold enrollment off for ten minutes, which is accepted for a household tailnet.
const enrollFailures = [];
async function handleProbe(req, res, pathname, { probes, state, suite }) {
  try {
    if (req.method !== 'POST') { res.setHeader('allow', 'POST'); return sendJson(res, 405, { error: 'POST only.' }); }
    if (req.headers.origin || req.headers['sec-fetch-mode'] === 'navigate') {
      return sendJson(res, 403, { error: "This address is for Home Watch's probes, not browsers.", code: 'not_for_browsers' });
    }
    if (state.restoring) return sendJson(res, 503, { error: 'Home Watch is restoring a backup; try again in a minute.', code: 'restoring' });
    const t1 = preciseNow();
    const member = suite && suite.tailnet ? (suite.identity.identify(req.headers).member?.name ?? null) : null;
    if (pathname === '/api/probe/enroll') {
      const cutoff = t1 - 600;
      while (enrollFailures.length && enrollFailures[0] < cutoff) enrollFailures.shift();
      if (enrollFailures.length >= 20) return sendJson(res, 429, { error: 'Too many wrong codes; wait ten minutes.', code: 'slow_down' });
      // Counted as a failure until it succeeds, so parallel guesses can't all slip under the limit.
      enrollFailures.push(t1);
      const result = await probes.enroll(await readJson(req));
      if (result.error) return sendJson(res, result.code === 'bad_code' ? 403 : 400, result);
      enrollFailures.splice(enrollFailures.lastIndexOf(t1), 1);
      return sendJson(res, 201, result);
    }
    const auth = /^Bearer (\S+)$/.exec(req.headers.authorization || '');
    const device = auth ? probes.authenticate(auth[1]) : null;
    if (!device) return sendJson(res, 401, { error: 'Unknown or removed device; enroll it again.', code: 'unknown_device' });
    const body = await readJson(req, PROBE_BODY_LIMIT);
    const result = await probes.report({ device: device.id, kind: device.kind, token: auth[1], body, member, t1 });
    return sendJson(res, result.status || 200, result);
  } catch (error) {
    if (res.headersSent) { res.destroy(); return undefined; } // nothing more can be said on this response
    if (error && error.status) {
      if (error.status === 413) res.setHeader('connection', 'close');
      return sendJson(res, error.status, { error: error.message });
    }
    console.warn(`[home-watch] ${req.method} ${pathname} failed: ${error.message}`);
    return sendJson(res, 500, { error: 'That failed; try again.' });
  }
}
const DEVICE_PATH = /^\/api\/devices\/([0-9a-f]{12})$/;
const ROOM_HISTORY_PATH = /^\/api\/rooms\/([0-9a-f]{12})\/history$/;

async function handleWrite(req, res, pathname, who, writes) {
  const by = who.local ? 'admin' : (who.name || who.login || null);
  try {
    if (pathname === '/api/notes' && req.method === 'POST') {
      const result = await writes.addNote(await readJson(req), { by });
      return sendJson(res, result.error ? 400 : 201, result);
    }
    const note = NOTE_PATH.exec(pathname);
    if (note && req.method === 'DELETE') {
      const result = await writes.removeNote(note[1], { by });
      return sendJson(res, result.error ? 404 : 200, result);
    }
    if (pathname === '/api/settings' && req.method === 'PUT') {
      if (!who.local && who.role !== 'parent') return sendJson(res, 403, { error: 'Only a parent can change settings.' });
      const result = await writes.updateSettings(await readJson(req), { by });
      return sendJson(res, result.error ? 400 : 200, result);
    }
    if (writes.topology && pathname === '/api/topology' && req.method === 'PUT') {
      const result = await writes.updateTopology(await readJson(req, 64 * 1024), { by });
      return sendJson(res, result.code === 'stale' ? 409 : result.error ? 400 : 200, result);
    }
    if (writes.topology && pathname === '/api/topology/fingerprint' && req.method === 'PUT') {
      const result = await writes.setFingerprint(await readJson(req), { by });
      return sendJson(res, result.code === 'stale' ? 409 : result.error ? 400 : 200, result);
    }
    if (writes.topology && pathname === '/api/devices/code' && req.method === 'POST') {
      const body = await readJson(req);
      // Anyone in the household may add a room probe (their own computer); a second monitor is a parent's.
      const parent = who.local || who.role === 'parent';
      if (!parent && (!body || body.kind !== 'room')) {
        const error = body && body.kind === 'monitor' ? 'A parent adds a second monitor.' : 'Only a room probe can be added here.';
        return sendJson(res, 403, { error, code: 'parent_only' });
      }
      const member = parent ? null : String(who.memberId || who.userId || who.login || by || 'member');
      const result = await writes.deviceCode(body, { by, member });
      return sendJson(res, result.error ? 400 : 201, result);
    }
    const device = DEVICE_PATH.exec(pathname);
    if (writes.topology && device && req.method === 'DELETE') {
      const result = await writes.removeDevice(device[1], { by });
      return sendJson(res, result.error ? 404 : 200, result);
    }
    return sendJson(res, 404, { error: 'not found' });
  } catch (error) {
    if (res.headersSent) { res.destroy(); return undefined; } // nothing more can be said on this response
    if (error && error.status) {
      if (error.status === 413) res.setHeader('connection', 'close');
      return sendJson(res, error.status, { error: error.message });
    }
    console.warn(`[home-watch] ${req.method} ${pathname} failed: ${error.message}`);
    return sendJson(res, 500, { error: 'That failed; nothing was changed.' });
  }
}

// Takes the instance lock, then replaces a stale socket (never a live one, never another kind of file) and
// listens. Resolves to a release function for the lock.
async function listen(server, target, onListening) {
  if (!target.socket) {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(target.port, target.host, () => { server.off('error', reject); onListening(); resolve(); });
    });
    return () => {};
  }
  const release = acquireLock(`${target.socket}.lock`);
  try {
    let existing = null;
    try { existing = fs.lstatSync(target.socket); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (existing && !existing.isSocket()) throw new Error(`${target.socket} exists and is not a socket`);
    if (existing) {
      if (await socketState(target.socket) === 'live') throw new Error(`${target.socket} is in use by another running instance`);
      fs.unlinkSync(target.socket);
    }
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(target.socket, () => {
        server.off('error', reject);
        try {
          fs.chmodSync(target.socket, 0o660);
        } catch (error) {
          server.close();
          reject(error);
          return;
        }
        onListening();
        resolve();
      });
    });
    return release;
  } catch (error) {
    release();
    throw error;
  }
}

// HOME_WATCH_DATA: where raw/ and live/ live (default: the checkout, as Home Base lays it out).
// HOUSEHOLD_TIMEZONE: the household's calendar days. HOME_WATCH_NODE: this server's name in records.
function storeConfig(env = process.env) {
  return {
    dir: path.resolve(env.HOME_WATCH_DATA || __dirname),
    timezone: env.HOUSEHOLD_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    node: env.HOME_WATCH_NODE || os.hostname(),
  };
}

// The home server's own LAN address, which probes ping as "home-server": HOME_SERVER_LAN, or the IPv4 address of the
// interface on the LAN gateway's subnet.
function homeServerLan(gateway, env = process.env, interfaces = os.networkInterfaces()) {
  const set = String(env.HOME_SERVER_LAN || '').trim();
  if (set) {
    if (!IPV4.test(set)) throw new Error(`HOME_SERVER_LAN must be an IPv4 address, not '${set}'`);
    return set;
  }
  if (!gateway) return null;
  const toInt = (a) => a.split('.').reduce((n, o) => (n * 256) + Number(o), 0);
  for (const list of Object.values(interfaces)) {
    for (const a of list || []) {
      if (a.family !== 'IPv4' || a.internal || !a.netmask) continue;
      const mask = toInt(a.netmask);
      if (((toInt(a.address) & mask) >>> 0) === ((toInt(gateway) & mask) >>> 0)) return a.address;
    }
  }
  return null;
}

function lanTargetConfig(saved, env = process.env) {
  return { ...env,
    LAN_GATEWAY: saved.gateway ?? env.LAN_GATEWAY,
    HOME_SERVER_LAN: saved.homeServer ?? env.HOME_SERVER_LAN,
  };
}

function startupLanTargets(settings, env = process.env, detectGateway = detectDefaultGateway) {
  const pins = settings.lanPins();
  const targetEnv = lanTargetConfig(pins, env);
  const targets = probeTargets(targetEnv, detectGateway);
  return { pins, targetEnv, targets, gatewayAddress: targets.find((t) => t.label === 'lan-gateway')?.address ?? null };
}

// At boot the app can start before the network has an address, and finds no gateway. Looked for again until there is
// one (pins saved meanwhile count): the new targets, or null while there's nothing new. A gateway already in use is
// never replaced here.
function lateLanTargets(active, settings, env = process.env, detectGateway = detectDefaultGateway) {
  if (active.gatewayAddress) return null;
  const next = startupLanTargets(settings, env, detectGateway);
  return next.gatewayAddress ? next : null;
}

function describeLanTargets(saved, active, addresses, env = process.env) {
  const describe = (key, fromEnv) => ({
    pin: saved[key] ?? null,
    address: addresses[key],
    source: active[key] ? 'pin' : fromEnv ? 'deployment' : 'auto',
    restartRequired: saved[key] !== active[key],
  });
  const gateway = String(env.LAN_GATEWAY || '').trim();
  return {
    gateway: describe('gateway', gateway && gateway !== 'auto'),
    homeServer: describe('homeServer', String(env.HOME_SERVER_LAN || '').trim()),
  };
}

async function main() {
  loadEnvFile();
  // Checked first: a bad identity configuration refuses to start rather than starting open.
  const suite = createSuiteIdentity();
  const { dir, timezone, node } = storeConfig();
  const store = createStore({ dir, timezone, node });
  const settings = createSettings({ file: path.join(store.paths.liveDir, 'settings.json'), defaults: DEFAULT_SETTINGS, statusDefaults: STATUS_DEFAULTS });
  // Apply both pins at startup so the ICMP sender, classifier, DNS and room probes share the same gateway.
  let activeLan = startupLanTargets(settings);
  // What the last run knew: its first hop (probed from the start again) and egress address.
  const lastEvent = (type) => store.readEvents().filter((e) => e.type === type).pop() || null;
  const lastHop = lastEvent('first_hop');
  const lastEgress = lastEvent('egress');
  const withHop = (address) => (address ? [...activeLan.targets, { label: 'isp-first-hop', address }] : activeLan.targets);
  const probe = createPingProbe({ targets: withHop(lastHop?.address), python: process.env.PYTHON || 'python3' });
  const internet = activeLan.targets.filter((t) => t.label !== 'lan-gateway').map((t) => t.label);
  const gatewayLabel = () => activeLan.gatewayAddress ? 'lan-gateway' : undefined;
  // Tuned thresholds (live/settings.json) apply over the defaults; the classifier reads config.settings on every
  // pass, so a change applies from the next one.
  const notes = createNotes({ file: path.join(store.paths.liveDir, 'notes.json') });
  // Rooms, access points and devices (backed up), and the devices' credentials (never backed up).
  const topology = createTopology({ file: path.join(store.paths.liveDir, 'topology.json'), credentialsFile: path.join(store.paths.liveDir, 'devices.json') });
  const config = { node, targets: { gateway: gatewayLabel(), firstHop: 'isp-first-hop', internet }, settings: settings.classify() };
  // Discovery passes in flight (and later the upkeep passes): shutdown waits for them before closing the store.
  const running = new Set();
  const track = (promise) => { running.add(promise); promise.finally(() => running.delete(promise)); return promise; };
  // The first hop joins the probe's targets when found, changes with it, and leaves when dropped.
  const record = (rec) => collector.record(rec);
  const makeFirstHop = (initial) => createFirstHop({
    gateway: activeLan.gatewayAddress,
    // A pin (or "automatic") chosen on the page wins over FIRST_HOP_PIN from the environment.
    pin: settings.pinChosen() ? settings.firstHopPin() : (process.env.FIRST_HOP_PIN || null),
    initial,
    incidentOpen: () => collector.internetIncidentOpen(),
    record,
    onChange: (address) => {
      probe.setTargets(withHop(address));
      console.log(`[home-watch] ISP first hop: ${address ? 'found' : 'none'}`);
    },
  });
  let firstHop = makeFirstHop(lastHop);
  const tracker = createStatusTracker({ settings: config.settings, internet, gateway: 'lan-gateway', options: settings.status() });
  let api = null;
  const collector = createCollector({ store, probe, config, checkpoint: () => ({ firstHop: firstHop.current() }),
    onEvaluate: (result, at) => tracker.update(result, at, { lastProblem: api ? api.lastProblem() : null }), onEvent: (e) => {
    // An Internet incident is finalized (every send in it resolved, so a sender restart for a new hop can't
    // erase its end): look again for the first hop. Only Internet incidents: they are what the hop explains.
    if (e.event === 'finalized' && e.incident?.type === 'internet') track(firstHop.discover('incident_closed').catch(() => {}));
  } });
  let dnsProbe = createDnsProbe({ routerAddress: activeLan.gatewayAddress, record });
  const webProbe = createWebProbe({ record, initialEgress: lastEgress?.ip ?? null });
  const retention = (name, fallback) => {
    const value = Number(process.env[name] || fallback);
    if (!Number.isInteger(value) || value < 1) throw new Error(`${name} must be a whole number of days, not '${process.env[name]}'`);
    return value;
  };
  const compactor = createCompactor({ store, settings: DEFAULT_SETTINGS,
    rawRetentionDays: retention('RAW_RETENTION_DAYS', 30), minuteRetentionDays: retention('MINUTE_RETENTION_DAYS', 90) });
  const publisher = createPublisher({ store, config });
  probe.on('record', (rec) => {
    if (rec.type === 'sender' || rec.type === 'unmeasured') console.log(`[home-watch] ${JSON.stringify(rec)}`);
    else if (process.env.HOME_WATCH_LOG_RECORDS === '1') console.log(JSON.stringify(rec));
  });

  const wan = createWanLoad({ dir: path.join(dir, 'wan-snmp'), record });
  api = createApi({ collector, tracker, store, probe, timezone, wan });
  const state = { restoring: false };
  // Notes and settings: every write goes through the store's one queue and is published with a snapshot at once; a
  // settings change is also recorded in the raw context (for a later change-by-change rebuild).
  const publishSoon = () => publisher.publish().catch((error) => console.warn(`[home-watch] publishing after a change failed: ${error.message}`));
  // Applies the saved settings everywhere they're read: the classifier and collector (config.settings, read on every
  // pass), the household answer, and, when asked, the first-hop pin.
  function applySettings({ pin = false } = {}) {
    config.settings = settings.classify();
    tracker.setOptions({ ...STATUS_DEFAULTS, ...settings.status() });
    if (pin) {
      firstHop.setPin(settings.pinChosen() ? settings.firstHopPin() : (process.env.FIRST_HOP_PIN || null));
      track(firstHop.discover('pin').catch(() => {}));
    }
  }
  // The Rooms section's cached view (built below), dropped when the layout changes so a rename shows at once.
  let roomsCache = { at: 0, view: null };
  const historyCache = new Map(); // a room's history per span (see roomHistoryFor)
  const roomsChanged = () => { roomsCache = { at: 0, view: null }; historyCache.clear(); };
  const writes = {
    notes: (query) => notes.list(query),
    addNote: async (body, { by }) => {
      const result = await store.queue(async () => notes.add({ at: body.at, text: body.text }, { by }));
      if (!result.error) publishSoon();
      return result;
    },
    removeNote: async (id) => {
      const result = await store.queue(async () => notes.remove(id));
      if (!result.error) publishSoon();
      return result;
    },
    settings: () => ({ ...settings.describe(), firstHop: { ...firstHop.current(), seen: firstHop.seenOnRoute() } }),
    lanTargets: () => describeLanTargets(settings.lanPins(), activeLan.pins, { gateway: activeLan.gatewayAddress, homeServer: lanAddress() }),
    updateSettings: async (body, { by }) => {
      const result = await store.queue(async () => settings.update({ values: body.values || {}, firstHopPin: body.firstHopPin, lanPins: body.lanPins },
        { by, pinAllowed: (address) => firstHop.seenOnRoute().includes(address) }));
      if (result.error || !Object.keys(result.changed).length) return result;
      applySettings({ pin: 'firstHopPin' in result.changed });
      store.appendRaw({ type: 'settings', wall: Date.now() / 1000, by, changed: result.changed, values: config.settings, status: settings.status(), firstHopPin: settings.firstHopPin() });
      publishSoon();
      return result;
    },
    topology: ({ full }) => topology.describe({ full }),
    updateTopology: async (body) => {
      const result = await store.queue(async () => topology.update(body));
      if (!result.error) { publishSoon(); roomsChanged(); }
      return result;
    },
    setFingerprint: async (body) => {
      const result = await store.queue(async () => topology.setFingerprint(body));
      if (!result.error) publishSoon();
      return result;
    },
    // A code lives only in memory, so nothing is published until a device uses it.
    deviceCode: async (body, who) => store.queue(async () => topology.createCode(body, who)),
    removeDevice: async (id) => {
      const result = await store.queue(async () => topology.remove(id));
      if (!result.error) { publishSoon(); roomsChanged(); }
      return result;
    },
  };
  const reports = createReports({ store, notes, timezone, internet, state });

  // Probes: enrollment and reports (docs/plan-phase-2.md, "Enrolling a device" and "Reporting"). Committed batches
  // are applied right after each report and every minute; a failed apply is retried then.
  const ingest = createProbeIngest({ rawDir: store.paths.rawDir, liveDir: store.paths.liveDir, dayOf: store.dayOf });
  const applyProbes = () => store.queue(async () => ingest.apply()).catch((error) => console.warn(`[home-watch] applying probe reports failed: ${error.message}`));
  // The home server's LAN address, looked up again every minute (DHCP may move it), logged when it changes.
  // It's only data in a reply, sent after a batch is committed, so it never throws: a bad HOME_SERVER_LAN stops the
  // server at start (below), and a failed lookup later keeps the last known address.
  let lan = { address: undefined, at: 0 };
  const lanAddress = () => {
    if (Date.now() - lan.at < 60_000) return lan.address;
    let address;
    try { address = homeServerLan(activeLan.gatewayAddress, activeLan.targetEnv); } catch (error) {
      console.warn(`[home-watch] finding the home server's LAN address failed: ${error.message}`);
      lan.at = Date.now();
      return lan.address ?? null;
    }
    if (address !== lan.address) {
      if (address) console.log(`[home-watch] probes measure the home server at its LAN address ${address}`);
      else console.warn('[home-watch] no LAN address on the gateway\'s subnet: probes have no home server to measure (set HOME_SERVER_LAN)');
    }
    lan = { address, at: Date.now() };
    return address;
  };
  // What a probe measures, sent as data with every reply (a probe never runs code it's sent).
  const probeSettings = () => ({
    v: 1,
    reportS: 60,
    timeoutS: 2,
    spikeMs: 100,
    targets: { homeServer: lanAddress(), internet: internet[0] || null },
    intervalsS: { homeServer: 0.2, lanGateway: 1, internet: 1, wifi: 60 },
    fingerprint: (({ router, mac, subnet } = {}) => (router ? { router, mac, subnet } : null))(topology.describe({ full: true }).fingerprint || {}),
  });
  // The Rooms section's view, built at most every 15 s however many pages ask (it reads the probe minute files).
  const rooms = () => {
    const at = Date.now() / 1000;
    if (roomsCache.view && at - roomsCache.at < 15) return roomsCache.view;
    const { intervalsS, spikeMs } = probeSettings();
    const view = roomsView({ layout: topology.describe({ full: true }), minutes: ingest.minutes({ from: at - ROOMS_WINDOW_S, to: at }),
      readings: ingest.readings({ from: at - ROOMS_WINDOW_S - 600, to: at + 600 }),
      live: (id) => ingest.status(id), internet: internetFrom(collector.latest()), now: at, intervalsS, spikeMs, homeServerKnown: Boolean(lanAddress()) });
    roomsCache = { at, view };
    return view;
  };
  // A room's detail strips. The page asks for the house strip's own span, so the axes match; the answer is kept
  // 30 s per span. Bins are a minute for an hour's view, five minutes for a day's.
  const roomHistoryFor = ({ id, from, to }) => {
    const at = Date.now() / 1000;
    const layout = topology.describe({ full: true });
    if (!layout.rooms.some((r) => r.id === id)) return null;
    // Within the probe data kept (a day's backlog plus phase 2's 30 days of minutes), and never in the future.
    if (!Number.isFinite(to) || to > at + 60 || to < at - 30 * 86400) to = at;
    const span = Number.isFinite(from) && from < to ? Math.min(Math.max(to - from, 600), 48 * 3600) : 24 * 3600;
    from = to - span;
    const key = `${id}|${Math.round(from)}|${Math.round(to)}`;
    const hit = historyCache.get(key);
    if (hit && at - hit.at < 30) return hit.view;
    const { intervalsS, spikeMs } = probeSettings();
    const view = roomHistory({ layout, roomId: id, from, to, binS: span <= 2 * 3600 ? 60 : 300,
      minutes: ingest.minutes({ from, to }), readings: ingest.readings({ from: from - 600, to: to + 600 }), intervalsS, spikeMs });
    for (const [k, v] of historyCache) if (at - v.at >= 30) historyCache.delete(k);
    if (historyCache.size < 50) historyCache.set(key, { at, view });
    return view;
  };
  homeServerLan(activeLan.gatewayAddress, activeLan.targetEnv); // a bad HOME_SERVER_LAN refuses to start
  lanAddress();
  // Puts LAN targets in force everywhere they're used: the classifier, the probes' settings, the DNS probe and the
  // ICMP sender. (The first hop is found from the default route itself.)
  const adoptLan = (next) => {
    activeLan = next;
    config.targets.gateway = gatewayLabel();
    lan = { address: undefined, at: 0 };
    lanAddress();
    roomsChanged();
    dnsProbe = createDnsProbe({ routerAddress: activeLan.gatewayAddress, record });
    probe.setTargets(withHop(firstHop.current().address));
  };
  const probes = {
    rooms,
    roomHistory: roomHistoryFor,
    authenticate: (token) => topology.authenticate(token),
    enroll: async (body) => {
      const result = await store.queue(async () => topology.enroll(body));
      if (result.error) return result;
      publishSoon();
      roomsChanged();
      return { ...result, settings: probeSettings() };
    },
    report: async ({ device, kind, token, body, member, t1 }) => {
      // The token is checked again in the queue: a device removed while this report waited is refused.
      const result = await store.queue(async () => (topology.authenticate(token)
        ? ingest.receive({ device, kind, body, member, t1 })
        : { error: 'Unknown or removed device; enroll it again.', status: 401 }));
      if (result.error) return { error: result.error, status: result.status, code: result.code };
      applyProbes();
      return { ack: result.ack, duplicate: result.duplicate, clock: ingest.issue(device, t1, preciseNow()), settings: probeSettings() };
    },
  };
  const server = createServer({ probe, state, api, suite, writes, reports, probes });
  const target = listenTarget();
  const releaseLock = await listen(server, target, () => {
    const where = target.socket ? `unix:${target.socket}` : `http://${target.host}:${target.port}`;
    console.log(`[home-watch] listening on ${where} (${suite.mode} identity)`);
  });
  // A restore (history/ replaced by Home Base) is handled first: its snapshot becomes live/, and everything after
  // it is rebuilt from raw/. Then the collector's own recovery (journal, restart gap, rebuild of the window) runs,
  // all before the probe produces its first record.
  const detected = publisher.detect();
  if (detected.state === 'restored') {
    console.log(`[home-watch] history/ was restored (${detected.snapshot.id}${detected.resumed ? ', resuming' : ''}); rebuilding from raw/`);
    state.restoring = true;
    const rebuilt = await publisher.restore(detected.snapshot, DEFAULT_SETTINGS, {
      onAdopt: () => {
        // Snapshot pins take effect on this boot, before replay and before any sender starts.
        settings.reload();
        const restored = startupLanTargets(settings);
        homeServerLan(restored.gatewayAddress, restored.targetEnv);
        firstHop = makeFirstHop(lastEvent('first_hop'));
        adoptLan(restored);
        applySettings();
      },
    }).finally(() => { state.restoring = false; });
    console.log(`[home-watch] restore done: ${rebuilt.incidents} incident(s) and ${rebuilt.minutes} minute(s) rebuilt since the snapshot`);
    // live/ now holds the backup's notes and settings: read them again, so nothing older overwrites them.
    notes.reload();
    topology.reload(); // and reconciled with the credentials, which the restore didn't touch
    ingest.reload();
  }
  console.log(`[home-watch] probing ${activeLan.targets.map((t) => t.label).join(', ')}`);
  await collector.start();
  probe.start();
  await applyProbes(); // whatever was committed but not applied before the last stop

  // Upkeep: due days closed every 10 minutes, due clip jobs every minute, a snapshot every hour and after any
  // day close. A failure is logged and retried next time.
  const upkeep = [];
  const every = (ms, what, fn) => {
    const run = () => track(Promise.resolve().then(fn).catch((error) => console.warn(`[home-watch] ${what} failed: ${error.message}`)));
    upkeep.push(setInterval(run, ms));
    return run;
  };
  const closeDays = every(10 * 60 * 1000, 'closing days', async () => {
    const { closed } = await compactor.closeDueDays();
    if (closed.length) await publisher.publish();
  });
  const clips = every(60 * 1000, 'cutting clips', () => compactor.runClipJobs());
  every(10 * 1000, 'finding the LAN gateway', () => {
    const next = lateLanTargets(activeLan, settings);
    if (!next) return;
    adoptLan(next);
    console.log(`[home-watch] LAN gateway found after start; probing ${activeLan.targets.map((t) => t.label).join(', ')}`);
  });
  if (wan?.poll) every(POLL_S * 1000, 'the WAN counters', wan.poll)();
  every(10 * 1000, 'the DNS probe', () => dnsProbe.runRound());
  every(30 * 1000, 'the Web probe', () => webProbe.runRound());
  every(30 * 1000, 'checking the default route', () => firstHop.checkRoute());
  every(60 * 1000, 'applying probe reports', applyProbes);
  every(60 * 60 * 1000, 'finding the first hop', () => firstHop.discover('hourly'));
  track(firstHop.discover('start').catch((error) => console.warn(`[home-watch] finding the first hop failed: ${error.message}`)));
  const snapshot = every(60 * 60 * 1000, 'publishing a snapshot', () => publisher.publish());
  closeDays().then(clips).then(snapshot);

  // Waits for the sender to exit (SIGKILL after its grace period) before the process does, so a stuck
  // sender is never left behind. The outer timer is a last resort beyond that grace.
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    setTimeout(() => process.exit(1), 10000).unref();
    for (const handle of upkeep) clearInterval(handle);
    // The probe first: stopping it emits the final records for whatever was outstanding, which the collector
    // still stores.
    await Promise.all([probe.stop(), new Promise((resolve) => server.close(resolve))]);
    await Promise.allSettled([...running]);
    await collector.stop();
    releaseLock();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[home-watch] ${error.message}`);
    process.exit(1);
  });
}

module.exports = { acquireLock, createServer, describeLanTargets, homeServerLan, lanTargetConfig, lateLanTargets, listen, listenTarget, parseDefaultGateway, probeTargets, startupLanTargets, storeConfig };
