'use strict';

// DNS and Web probes (docs/plan-phase-1.md, "What it measures").
//
// DNS, every 10 s: one lookup per resolver per round (the router's resolver, 1.1.1.1, 8.8.8.8), alternating
// (the router's resolver is assumed to be at the LAN gateway's address; a separate DNS box such as a Pi-hole would
// need ROUTER_DNS in a later slice),
// between two names that the big resolvers always have cached (one.one.one.one, dns.google), so a failure means
// the resolver didn't answer. Node's resolver with tries: 1, inside a 2 s total deadline.
//
// Web, every 30 s: https://1.1.1.1/cdn-cgi/trace (no DNS needed) and https://www.google.com/generate_204, over
// IPv4 only, on a fresh connection each time, with a 5 s total deadline. Success needs the expected status
// (200 or 204) and a body of at most 4 KB. A failure records the step that failed: dns, connect, tls or http.
// The trace's "ip=" line is the observed egress address; a change is recorded as an event.
//
// Records: { type: 'attempt', probe: 'dns'|'web', round, wall, ok, ms, step?, code?, resolver|endpoint, ... }
// and { type: 'egress', wall, ip, previous }.

const dns = require('dns');
const http = require('http');
const https = require('https');

const DEFAULT_RESOLVERS = [{ label: 'router', server: null }, { label: '1.1.1.1', server: '1.1.1.1' }, { label: '8.8.8.8', server: '8.8.8.8' }];
const DEFAULT_NAMES = ['one.one.one.one', 'dns.google'];
const DEFAULT_ENDPOINTS = [
  { label: 'cloudflare', url: 'https://1.1.1.1/cdn-cgi/trace', expect: [200], egress: true },
  { label: 'google', url: 'https://www.google.com/generate_204', expect: [204] },
];
const MAX_BODY = 4096;

// One DNS lookup with a total deadline. Resolves { ok, ms, code? }.
function resolveOnce(server, name, timeoutMs) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const resolver = new dns.Resolver({ timeout: timeoutMs, tries: 1 });
    try { resolver.setServers([server]); } catch (error) { resolve({ ok: false, ms: 0, code: error.code || 'EBADSERVER' }); return; }
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ ...result, ms: Number(process.hrtime.bigint() - started) / 1e6 });
    };
    const timer = setTimeout(() => { resolver.cancel(); finish({ ok: false, code: 'ETIMEOUT' }); }, timeoutMs);
    resolver.resolve4(name, (error, addresses) => {
      if (error) finish({ ok: false, code: error.code || 'EDNS' });
      else finish({ ok: Array.isArray(addresses) && addresses.length > 0, code: addresses?.length ? undefined : 'ENODATA' });
    });
  });
}

// One request on a fresh IPv4 connection, timed by phase. Resolves { ok, ms, status?, step?, code?, body? }.
// http:// URLs are accepted too (tests use a local server); the "tls" step then never applies.
function fetchOnce(url, { timeoutMs = 5000, expect = [200, 204], lookup } = {}) {
  return new Promise((resolve) => {
    const started = process.hrtime.bigint();
    const target = new URL(url);
    const mod = target.protocol === 'http:' ? http : https;
    let step = target.hostname.match(/^[\d.]+$/) ? 'connect' : 'dns';
    let done = false;
    const chunks = [];
    let bytes = 0;
    let req;
    const finish = (result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (req) req.destroy();
      resolve({ ...result, ms: Number(process.hrtime.bigint() - started) / 1e6 });
    };
    const timer = setTimeout(() => finish({ ok: false, step, code: 'ETIMEOUT' }), timeoutMs);
    req = mod.request(target, { method: 'GET', family: 4, agent: false, lookup, headers: { 'user-agent': 'home-watch', connection: 'close' } }, (res) => {
      step = 'http';
      res.on('data', (chunk) => {
        // Bytes, not characters: the cap holds for any encoding.
        bytes += chunk.length;
        chunks.push(chunk);
        if (bytes > MAX_BODY) finish({ ok: false, step: 'http', code: 'EBODYTOOLARGE', status: res.statusCode });
      });
      res.on('end', () => {
        const ok = expect.includes(res.statusCode);
        const body = Buffer.concat(chunks).toString('utf8');
        finish({ ok, step: ok ? undefined : 'http', code: ok ? undefined : `HTTP_${res.statusCode}`, status: res.statusCode, body });
      });
      res.on('error', (error) => finish({ ok: false, step: 'http', code: error.code || 'EHTTP' }));
    });
    req.on('socket', (socket) => {
      socket.on('lookup', (error) => { if (!error) step = 'connect'; }); // fires on a failed lookup too
      socket.on('connect', () => { step = target.protocol === 'https:' ? 'tls' : 'http'; });
      socket.on('secureConnect', () => { step = 'http'; });
    });
    req.on('error', (error) => finish({ ok: false, step, code: error.code || 'ECONN' }));
    req.end();
  });
}

function egressFrom(body) {
  const m = /^ip=([\d.]+)$/m.exec(body || '');
  return m ? m[1] : null;
}

function createDnsProbe({ resolvers = DEFAULT_RESOLVERS, names = DEFAULT_NAMES, routerAddress = null, timeoutMs = 2000,
  resolve = resolveOnce, now = () => Date.now() / 1000, record = () => {} } = {}) {
  let round = 0;
  return {
    async runRound() {
      round += 1;
      const name = names[(round - 1) % names.length];
      const wall = now();
      const list = resolvers.map((r) => ({ ...r, server: r.server ?? routerAddress })).filter((r) => r.server);
      const results = await Promise.all(list.map(async (r) => ({ r, result: await resolve(r.server, name, timeoutMs) })));
      for (const { r, result } of results) {
        record({ type: 'attempt', probe: 'dns', round: `dns-${wall}`, wall, resolver: r.label, name, family: 4,
          ok: result.ok, ms: Math.round(result.ms * 10) / 10, step: result.ok ? undefined : 'dns', code: result.code });
      }
      return results.map(({ r, result }) => ({ resolver: r.label, ...result }));
    },
  };
}

// initialEgress: the address last recorded (from the events), so a restart isn't a "change".
function createWebProbe({ endpoints = DEFAULT_ENDPOINTS, timeoutMs = 5000, fetch = fetchOnce, now = () => Date.now() / 1000, record = () => {}, initialEgress = null } = {}) {
  let egress = initialEgress;
  return {
    async runRound() {
      const wall = now();
      const results = await Promise.all(endpoints.map(async (e) => ({ e, result: await fetch(e.url, { timeoutMs, expect: e.expect }) })));
      for (const { e, result } of results) {
        record({ type: 'attempt', probe: 'web', round: `web-${wall}`, wall, endpoint: e.label, family: 4,
          ok: result.ok, ms: Math.round(result.ms * 10) / 10, step: result.ok ? undefined : result.step, code: result.code, status: result.status });
        if (e.egress && result.ok) {
          const ip = egressFrom(result.body);
          if (ip && ip !== egress) {
            record({ type: 'egress', wall, ip, previous: egress });
            egress = ip;
          }
        }
      }
      return results.map(({ e, result }) => ({ endpoint: e.label, ok: result.ok, step: result.step, status: result.status }));
    },
    egress: () => egress,
  };
}

module.exports = { DEFAULT_ENDPOINTS, DEFAULT_NAMES, DEFAULT_RESOLVERS, createDnsProbe, createWebProbe, egressFrom, fetchOnce, resolveOnce };
