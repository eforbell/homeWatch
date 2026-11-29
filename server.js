'use strict';

// Home Watch: phase 1 slice 1. Runs the ping sender and answers Home Base's health probe. Storage, the
// classifier and the page arrive in later slices (docs/plan-phase-1.md, "Build slices").

const fs = require('fs');
const http = require('http');
const net = require('net');
const { execFileSync } = require('child_process');

const { createPingProbe } = require('./lib/ping-probe');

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

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

// /api/health is open (Home Base probes it over the socket without identity) and minimal: whether the
// collector is running, never addresses or verdicts. It is healthy whatever the WAN is doing.
function createServer({ probe }) {
  return http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://home-watch.invalid');
    if (pathname === '/api/health' && (req.method === 'GET' || req.method === 'HEAD')) {
      const collector = probe.health();
      return sendJson(res, collector.alive ? 200 : 503, { ok: collector.alive, collector });
    }
    return sendJson(res, 404, { error: 'not found' });
  });
}

// Resolves true if something accepts connections on the socket path: a live instance owns it.
function socketInUse(socketPath) {
  return new Promise((resolve) => {
    const conn = net.connect(socketPath);
    conn.once('connect', () => { conn.destroy(); resolve(true); });
    conn.once('error', () => resolve(false));
  });
}

// A socket left by a previous run is replaced; one a running instance still answers on is not, so a second
// instance can't cut the first off. Any other file at the path is an error.
async function listen(server, target, onListening) {
  if (!target.socket) return server.listen(target.port, target.host, onListening);
  let existing = null;
  try { existing = fs.lstatSync(target.socket); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (existing && !existing.isSocket()) throw new Error(`${target.socket} exists and is not a socket`);
  if (existing) {
    if (await socketInUse(target.socket)) throw new Error(`${target.socket} is in use by another running instance`);
    fs.unlinkSync(target.socket);
  }
  return server.listen(target.socket, () => {
    fs.chmodSync(target.socket, 0o660);
    onListening();
  });
}

async function main() {
  loadEnvFile();
  const targets = probeTargets();
  const probe = createPingProbe({ targets, python: process.env.PYTHON || 'python3' });
  probe.on('record', (rec) => {
    if (rec.type === 'sender' || rec.type === 'unmeasured') console.log(`[home-watch] ${JSON.stringify(rec)}`);
    else if (process.env.HOME_WATCH_LOG_RECORDS === '1') console.log(JSON.stringify(rec));
  });

  const server = createServer({ probe });
  const target = listenTarget();
  await listen(server, target, () => {
    const where = target.socket ? `unix:${target.socket}` : `http://${target.host}:${target.port}`;
    console.log(`[home-watch] listening on ${where}; probing ${targets.map((t) => t.label).join(', ')}`);
  });
  probe.start();

  // Waits for the sender to exit (SIGKILL after its grace period) before the process does, so a stuck
  // sender is never left behind. The outer timer is a last resort beyond that grace.
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    setTimeout(() => process.exit(1), 10000).unref();
    await Promise.all([probe.stop(), new Promise((resolve) => server.close(resolve))]);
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

module.exports = { createServer, listen, listenTarget, parseDefaultGateway, probeTargets };
