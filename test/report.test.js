'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { createCollector } = require('../lib/collector');
const X = require('../lib/export');
const { createNotes } = require('../lib/notes');
const { createReports } = require('../lib/report');
const { createStore } = require('../lib/store');
const { createSuiteIdentity } = require('../lib/suite-identity');
const { createServer } = require('../server');

const made = [];
const stores = [];
test.after(async () => {
  await Promise.all(stores.map((s) => s.close().catch(() => {})));
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});

const T0 = 1_800_000_000;
// Addresses that must never reach a report (the LAN gateway, the ISP first hop, a configured non-well-known
// internet target, the egress IP unless ip=1).
const GATEWAY = '192.168.1.1';
const FIRST_HOP = '198.51.100.9';
const CUSTOM = '192.0.2.44';
const EGRESS = '203.0.113.5';
const INTERNET = ['1.1.1.1', '8.8.8.8', CUSTOM];
const TARGETS = [{ label: 'lan-gateway', address: GATEWAY }, { label: 'isp-first-hop', address: FIRST_HOP }, ...INTERNET.map((a) => ({ label: a, address: a }))];
const CONFIG = { node: 'n1', targets: { gateway: 'lan-gateway', firstHop: 'isp-first-hop', internet: INTERNET } };

// A real store filled through the collector: 15 minutes of pings with a 20 s internet stall, plus events and notes.
async function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-report-'));
  made.push(dir);
  const clock = { now: T0 };
  const store = createStore({ dir, timezone: 'America/New_York', node: 'n1', flushMs: 0, syncMs: 0 });
  stores.push(store);
  const probe = new EventEmitter();
  probe.health = () => ({ alive: true, lastSampleAgeS: 0 });
  probe.targets = () => TARGETS;
  probe.outstanding = () => [];
  const collector = createCollector({ store, probe, config: CONFIG, now: () => clock.now, timers: { setInterval: () => 0, clearInterval: () => {} } });
  await collector.start();
  const end = T0 + 900;
  for (let t = T0; t < end; t += 1) {
    clock.now = t;
    TARGETS.forEach(({ label }, ti) => {
      const sendWall = t + ti * 0.05;
      probe.emit('record', { type: 'sent', session: 's', target: label, seq: t, sendWall, ok: true });
      const stalled = INTERNET.includes(label) && t >= T0 + 300 && t < T0 + 320;
      probe.emit('record', stalled ? { type: 'final', session: 's', target: label, seq: t, sendWall, outcome: 'lost' }
        : { type: 'final', session: 's', target: label, seq: t, sendWall, outcome: 'on_time', rttMs: 20, replyWall: sendWall + 0.02 });
    });
    if ([290, 295, 310].includes(t - T0)) {
      const before = t <= T0 + 295;
      collector.record({ type: 'wan_load', from: t - 5, wall: t, upMbps: before ? 19 : 0, downMbps: 15,
        upPct: before ? 95 : 0, downPct: 3 });
    }
    if (t === T0 + 310) {
      collector.record({ type: 'attempt', probe: 'dns', wall: t, resolver: 'router', ok: true, ms: 3 });
      collector.record({ type: 'attempt', probe: 'dns', wall: t, resolver: CUSTOM, ok: false, step: 'dns' });
      collector.record({ type: 'attempt', probe: 'web', wall: t, endpoint: CUSTOM, ok: false, step: 'connect', code: FIRST_HOP });
    }
    if ((t - T0) % 2 === 0) collector.evaluate();
    if ((t - T0) % 10 === 0) collector.writeMinutes();
  }
  clock.now = end;
  store.appendRaw({ type: 'egress', wall: T0 + 100, ip: EGRESS, previous: null });
  store.appendRaw({ type: 'first_hop', wall: T0 + 200, address: FIRST_HOP, route: `default via ${GATEWAY}`, previous: null, reason: 'changed' });
  store.appendRaw({ type: 'settings', wall: T0 + 250, by: 'Parent', changed: { lateMs: [2000, 3000] } });
  await store.flush();
  const notes = createNotes({ file: path.join(dir, 'live', 'notes.json'), now: () => end });
  notes.add({ at: T0 + 310, text: '=HYPERLINK("x") stall, café' }, { by: 'Parent' });
  notes.add({ at: T0 + 400, text: '-2 bars on the modem' }, { by: 'Parent' });
  const reports = createReports({ store, notes, timezone: 'America/New_York', now: () => end });
  return { dir, store, notes, reports, end };
}

function get(base, p, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get(`${base}${p}`, { headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    }).on('error', reject);
  });
}
async function serve(opts, fn) {
  const server = createServer({ probe: { health: () => ({ alive: true, lastSampleAgeS: 0 }) }, ...opts });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const call = (p, h) => get(`http://127.0.0.1:${server.address().port}`, p, h);
  call.port = server.address().port;
  try { await fn(call); } finally { server.close(); }
}

// Parses RFC 4180 (quotes, doubled quotes, CRLF, line breaks inside quotes).
function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i += 1; } else if (c === '"') quoted = false; else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; } else if (c === '\r' && text[i + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i += 1; } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

test('cell: formula prefix, quoting, numbers stay numbers', () => {
  assert.equal(X.cell('=1+1'), "'=1+1");
  assert.equal(X.cell('+x'), "'+x");
  assert.equal(X.cell('@x'), "'@x");
  assert.equal(X.cell('a,"b"\nc'), '"a,""b""\nc"');
  assert.equal(X.cell(-2.5), '-2.5', 'a negative number is not a formula');
  assert.equal(X.cell(null), '');
  assert.equal(X.cell(Infinity), '');
  const label = X.labeler();
  assert.deepEqual(['lan-gateway', 'isp-first-hop', '1.1.1.1', CUSTOM, '10.0.0.7', CUSTOM].map(label),
    ['LAN gateway', 'ISP first hop', '1.1.1.1', 'Internet target 1', 'Internet target 2', 'Internet target 1']);
  const time = X.timeFormatter('America/New_York');
  assert.equal(time.utc(T0), '2027-01-15T08:00:00.000Z');
  assert.equal(time.local(T0), '2027-01-15 03:00:00 -05:00');
  assert.equal(time.local(1_815_000_000), '2027-07-07 18:40:00 -04:00', 'DST offset');
});

test('every kind with the opt-ins missing, 0, false and 1: no address outside the allowlist; ip and notes only on exactly 1', async () => {
  const { reports, end } = await world();
  await serve({ reports }, async (call) => {
    for (const kind of ['incidents', 'summary', 'events', 'notes', 'samples']) {
      for (const flag of [null, '0', 'false', 'yes', '1']) {
        const q = new URLSearchParams({ kind, from: String(T0), to: String(end) });
        if (flag != null) { q.set('ip', flag); q.set('notes', flag); }
        const res = await call(`/api/report.csv?${q}`);
        if (kind === 'notes' && flag !== '1') {
          assert.equal(res.status, 400, `notes.csv needs notes=1 (flag ${flag})`);
          continue;
        }
        assert.equal(res.status, 200, `${kind} ${flag}: ${res.text.slice(0, 120)}`);
        assert.ok(res.text.startsWith('﻿'), 'UTF-8 BOM');
        assert.match(res.headers['content-type'], /^text\/csv/);
        for (const address of [GATEWAY, FIRST_HOP, CUSTOM]) assert.ok(!res.text.includes(address), `${kind} ${flag} leaks ${address}`);
        assert.equal(res.text.includes(EGRESS), kind === 'events' && flag === '1', `${kind} ${flag}: egress IP only with ip=1`);
        assert.ok(!res.text.includes('Parent'), 'who wrote a note or changed a setting is never exported');
      }
    }
  });
});

test('the reports themselves: incidents, the tier, events, notes verbatim, samples', async () => {
  const { reports, end } = await world();
  await serve({ reports }, async (call) => {
    const q = (kind, extra = {}) => `/api/report.csv?${new URLSearchParams({ kind, from: String(T0), to: String(end), ...extra })}`;

    const inc = parseCsv((await call(q('incidents'))).text.slice(1));
    const head = inc[0];
    const internet = inc.slice(1).filter((r) => r[head.indexOf('type')] === 'internet');
    assert.equal(internet.length, 1, 'the 20 s stall');
    const start = Date.parse(internet[0][head.indexOf('start_utc')]) / 1000;
    assert.ok(start >= T0 + 298 && start <= T0 + 301, `starts at the stall (${start - T0})`);
    assert.match(internet[0][head.indexOf('start_local')], /^2027-01-15 03:0[45]:\d\d -05:00$/);
    assert.ok(head.includes('Internet target 1 lost') && head.includes('LAN gateway sent'));

    const value = (name) => internet[0][head.indexOf(name)];
    assert.equal(internet[0].length, head.length);
    assert.equal(value('router_responsive_s'), value('impaired_s'));
    assert.equal(value('first_hop_known_s'), value('impaired_s'));
    assert.equal(value('router_dns_max_success_ms'), '3');
    assert.equal(value('public_dns_failed'), '1');
    assert.equal(value('https_attempts'), '1');
    assert.equal(value('https_max_success_ms'), '');
    assert.equal(value('https_failure_steps'), 'connect');
    assert.equal(value('wan_before_30s_peak_up_pct'), '95');
    assert.equal(value('wan_during_peak_up_mbps'), '0');
    assert.equal(value('wan_during_known_s'), '5');
    const summary = await call(q('summary'));
    assert.equal(summary.headers['x-home-watch-tier'], 'minutes');
    assert.match(summary.headers['content-disposition'], /home-watch-minutes-/);
    const rows = parseCsv(summary.text.slice(1));
    assert.equal(rows[0][2], 'probe');
    assert.ok(rows.length > 10 * 5, 'a row per probe per minute');

    const events = parseCsv((await call(q('events', { ip: '1' }))).text.slice(1)).slice(1).map((r) => r[2]);
    assert.deepEqual(events.filter((e) => e !== 'Home Watch restarted'), ['Egress IP changed', 'Observed first hop changed', 'Settings changed']);

    const notes = parseCsv((await call(q('notes', { notes: '1' }))).text.slice(1));
    assert.deepEqual(notes.slice(1).map((r) => r[2]), ["'=HYPERLINK(\"x\") stall, café", "'-2 bars on the modem"], 'verbatim, formula-safe, accents kept');

    const samples = await call(q('samples'));
    assert.equal(samples.headers['x-home-watch-tier'], 'raw');
    const s = parseCsv(samples.text.slice(1));
    assert.equal(s.length - 1, 900 * TARGETS.length, 'one row per final outcome');
    assert.equal(s.filter((r) => r[4] === 'lost').length, 20 * INTERNET.length);
  });
});

test('limits: bad kind or range, samples at most 7 days and only within raw retention, one report at a time', async () => {
  const { reports, end, store, notes } = await world();
  await serve({ reports }, async (call) => {
    assert.equal((await call('/api/report.csv?kind=everything')).status, 400);
    assert.equal((await call(`/api/report.csv?kind=events&from=${end}&to=${T0}`)).status, 400);
    assert.equal((await call(`/api/report.csv?kind=events&from=${end - 400 * 86400}&to=${end}`)).status, 400);
    assert.equal((await call(`/api/report.csv?kind=samples&from=${end - 8 * 86400}&to=${end}`)).status, 400);
    assert.equal((await call(`/api/report.csv?kind=samples&from=${T0 - 3 * 86400}&to=${end}`)).status, 404, 'before raw retention');
    const summary = await call(`/api/report.csv?kind=summary&from=${T0 - 3 * 86400}&to=${end}`);
    assert.equal(summary.headers['x-home-watch-tier'], 'hours', 'minutes don\'t reach back: hours');
  });
  // One at a time: a second request while the first is streaming is told to wait.
  const slow = createReports({ store, notes, now: () => end });
  const res = new (require('stream').Writable)({ highWaterMark: 1, write(chunk, enc, cb) { setTimeout(cb, 5); } });
  res.writeHead = () => {};
  const first = slow.csv(res, new URLSearchParams({ kind: 'samples', from: String(T0), to: String(end) }));
  await assert.rejects(slow.csv(res, new URLSearchParams({ kind: 'events' })), (e) => e.status === 429);
  res.destroy();
  await first;
  const after = new (require('stream').PassThrough)();
  after.writeHead = () => {};
  after.resume();
  await slow.csv(after, new URLSearchParams({ kind: 'events', from: String(T0), to: String(end) }));
});

test('the gate lets a report download through only when it comes from Home Watch\'s own page', async () => {
  const { reports, end } = await world();
  const ORIGIN = 'https://smith-home.example-tailnet.ts.net';
  const env = { SOVEREIGN_AUTH_MODE: 'tailnet', SOVEREIGN_LISTEN: 'unix:/run/sovereign-apps/home-watch/app.sock', SOVEREIGN_HOMEBASE_UID: '998', APP_PUBLIC_URL: `${ORIGIN}/watch/` };
  const kid = { userId: 'u-k', memberId: 'm_k', login: 'k@example.com', name: 'Kid', role: 'kid', status: 'active', epoch: 1, apps: ['home-watch'] };
  const reader = { current: () => ({ ok: true, snapshot: { members: [kid], byUserId: new Map([[kid.userId, kid]]) } }) };
  const who = { 'x-sovereign-user-id': 'u-k', 'x-sovereign-login': 'k@example.com' };
  await serve({ reports, suite: createSuiteIdentity(env, { reader }) }, async (call) => {
    const p = `/api/report.csv?kind=events&from=${T0}&to=${end}`;
    assert.equal((await call(p, { ...who, 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'same-origin' })).status, 200, 'a kid downloads from the page');
    assert.equal((await call(p, { ...who, 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'same-site' })).status, 403, 'not from a sibling app');
    assert.equal((await call(p, { ...who, 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'none' })).status, 403, 'not typed in');
    assert.equal((await call(`/api/status`, { ...who, 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'same-origin' })).status, 403, 'other API paths stay refused');
    assert.equal((await call(p, { 'sec-fetch-mode': 'navigate', 'sec-fetch-site': 'same-origin' })).status, 403, 'still signed in');
  });
});

test('review fixes: exact 7-day limit, a future range, restoring, a stopped reader, stable target numbers, contiguous raw days', async () => {
  const { reports, end, store, notes, dir } = await world();
  await serve({ reports }, async (call) => {
    const T = Math.floor(end);
    // The page sends whole seconds: exactly 7 days is allowed, a second more isn't.
    assert.equal((await call(`/api/report.csv?kind=samples&from=${T - 7 * 86400}&to=${T}`)).status, 404, 'allowed by length (raw starts later: no data)');
    assert.equal((await call(`/api/report.csv?kind=samples&from=${T - 7 * 86400 - 1}&to=${T}`)).status, 400);
    assert.equal((await call(`/api/report.csv?kind=events&from=${T + 3600}&to=${T + 7200}`)).status, 404, 'a range in the future has no data');
  });
  // Restoring: 503, like writes, over HTTP too.
  const restoring = createReports({ store, notes, state: { restoring: true }, now: () => end });
  await assert.rejects(restoring.csv(null, new URLSearchParams({ kind: 'events' })), (e) => e.status === 503);
  await serve({ reports: restoring }, async (call) => {
    const res = await call(`/api/report.csv?kind=events&from=${T0}&to=${end}`);
    assert.equal(res.status, 503);
    assert.equal(JSON.parse(res.text).code, 'restoring');
  });
  // "Internet target 1" is the same host in incidents and samples (numbered from the configured list).
  const numbered = createReports({ store, notes, internet: ['10.9.9.9', CUSTOM], now: () => end });
  const sink = () => { const s = new (require('stream').PassThrough)(); s.writeHead = () => {}; let text = ''; s.on('data', (c) => { text += c; }); s.text = () => text; return s; };
  const a = sink();
  await numbered.csv(a, new URLSearchParams({ kind: 'samples', from: String(T0), to: String(end) }));
  assert.ok(a.text().includes('Internet target 2') && !a.text().includes('Internet target 1,'), `${CUSTOM} is target 2 by the configured order`);
  // Contiguous raw days: an old day kept only for a clip doesn't make coverage reach back to it.
  fs.mkdirSync(path.join(dir, 'raw', '2026-01-01'), { recursive: true });
  assert.equal(numbered.coverage().raw, store.dayOf(T0));
});

test('a reader that stops reading is cut off, freeing the report slot', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { store, notes, end } = await world();
  const reports = createReports({ store, notes, now: () => end });
  const stuck = new (require('stream').Writable)({ highWaterMark: 16, write() { /* never calls back */ } });
  stuck.writeHead = () => {};
  const first = reports.csv(stuck, new URLSearchParams({ kind: 'samples', from: String(T0), to: String(end) }));
  await new Promise((resolve) => setImmediate(resolve));
  await assert.rejects(reports.csv(stuck, new URLSearchParams({ kind: 'events' })), (e) => e.status === 429);
  t.mock.timers.tick(60000);
  await first;
  assert.ok(stuck.destroyed);
  const ok = new (require('stream').PassThrough)();
  ok.writeHead = () => {};
  ok.resume();
  await reports.csv(ok, new URLSearchParams({ kind: 'events', from: String(T0), to: String(end) }));
});

test('a day of raw samples streams without holding up the event loop', async () => {
  const { monitorEventLoopDelay } = require('perf_hooks');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-load-'));
  made.push(dir);
  const store = createStore({ dir, timezone: 'UTC', node: 'n1', flushMs: 0, syncMs: 0 });
  stores.push(store);
  const D0 = 1_800_000_000 - (1_800_000_000 % 86400);
  const labels = ['lan-gateway', 'isp-first-hop', '1.1.1.1', '8.8.8.8', '9.9.9.9'];
  for (let k = 0; k < 86400; k += 1) {
    for (const target of labels) {
      store.appendRaw({ type: 'sent', session: 's', target, seq: k, sendWall: D0 + k, ok: true });
      store.appendRaw({ type: 'final', session: 's', target, seq: k, sendWall: D0 + k, outcome: 'on_time', rttMs: 12.3, replyWall: D0 + k + 0.0123 });
    }
    if (k % 3600 === 0) await store.flush();
  }
  await store.flush();
  const reports = createReports({ store, notes: createNotes({ file: path.join(dir, 'n.json') }), now: () => D0 + 86400 });
  let rows = 0;
  const res = new (require('stream').Writable)({ highWaterMark: 65536, write(chunk, enc, cb) { rows += chunk.toString().split('\r\n').length - 1; setImmediate(cb); } });
  res.writeHead = () => {};
  const h = monitorEventLoopDelay({ resolution: 5 });
  h.enable();
  await reports.csv(res, new URLSearchParams({ kind: 'samples', from: String(D0), to: String(D0 + 86400) }));
  await new Promise((resolve) => res.end(resolve));
  h.disable();
  assert.equal(rows, 1 + 86400 * labels.length);
  assert.ok(h.max / 1e6 < 60, `the event loop was held up ${Math.round(h.max / 1e6)} ms`);
});

test('the PDF: built in a worker, same opt-ins and limits; its content carries no address outside the allowlist', async () => {
  const { reports, end, store, notes } = await world();
  const { reportData } = require('../lib/report-data');
  // The PDF renders only this data: check it for every opt-in combination.
  for (const ip of [false, true]) {
    const data = reportData({ store, notes: ip ? notes.list() : null, timezone: 'America/New_York', internet: INTERNET, from: T0, to: end, ip, now: end });
    const text = JSON.stringify(data);
    for (const address of [GATEWAY, FIRST_HOP, CUSTOM]) assert.ok(!text.includes(address), `report data leaks ${address}`);
    assert.equal(text.includes(EGRESS), ip, 'the egress IP only when asked');
    assert.ok(!text.includes('Parent'));
    assert.equal(data.incidents.length, 1);
    assert.deepEqual(data.load, { threshold: 85, highS: 5, highBadS: 0, lowerS: 0, lowerBadS: 0, unclassifiedBadS: 5 });
    assert.match(data.headline, /^LAN gateway: 0 lost of \d+\. Internet: 1 incident, 2\d s impaired, longest 2\d s\. Router answered locally in 1\.$/, 'an undetermined first hop (no 10-minute baseline yet) is not quoted');
    assert.equal(data.incidents[0].checks, 'Router DNS 0/1, public DNS 1/1, HTTPS 1/1 (connect)');
    assert.deepEqual(data.probes.map((p) => p.name), ['LAN gateway', 'ISP first hop', '1.1.1.1', '8.8.8.8', 'Internet target 1']);
  }
  await serve({ reports }, async (call) => {
    const res = await call(`/api/report.pdf?from=${T0}&to=${end}&notes=1`);
    assert.equal(res.status, 200, res.text.slice(0, 200));
    assert.equal(res.headers['content-type'], 'application/pdf');
    assert.match(res.headers['content-disposition'], /home-watch-report-2027-01-15-to-2027-01-15\.pdf/);
    assert.ok(res.text.startsWith('%PDF-'));
    assert.match(res.text, /\/Count 3\b|\/Count [1-4]\b/, 'a few pages, not one per footer');
    assert.equal((await call(`/api/report.pdf?from=${end}&to=${T0}`)).status, 400);
    assert.equal((await call(`/api/report.pdf?from=${T0 - 400 * 86400}&to=${end}`)).status, 400);
  });
  const restoring = createReports({ store, notes, state: { restoring: true }, now: () => end });
  await assert.rejects(restoring.pdf(null, new URLSearchParams()), (e) => e.status === 503);
});

test('the PDF renderer: empty ranges draw labeled frames; characters outside the PDF fonts print as "?"', async () => {
  const { render, printable } = require('../lib/pdf');
  assert.equal(printable('café “ok” – 😀 漢'), 'café “ok” – ? ?');
  const empty = {
    range: { from: '2027-01-15 03:00:00 -05:00', to: '2027-01-16 03:00:00 -05:00', fromT: T0, toT: T0 + 86400, timezone: 'America/New_York', days: 1 },
    generated: '2027-01-16 03:00:00 -05:00', tier: null, rows: 0, headline: 'No internet incidents in this range.', probes: [], incidents: [], otherKinds: {},
    daily: [], byHour: Array.from({ length: 24 }, () => ({ impairedMin: 0, knownMin: 0 })), restarts: 0, unmeasured: 0, egress: null, currentEgress: null, notes: [],
  };
  const pdf = await render(empty);
  assert.ok(pdf.subarray(0, 5).toString() === '%PDF-' && pdf.length > 1000);
});

// The text of an uncompressed pdfkit PDF: each TJ array's hex strings, decoded (standard fonts are WinAnsi).
function pdfText(buffer) {
  const raw = buffer.toString('latin1');
  const lines = [];
  for (const m of raw.matchAll(/\[([^\]]*)\]\s*TJ/g)) {
    lines.push([...m[1].matchAll(/<([0-9a-fA-F]*)>/g)].map((h) => Buffer.from(h[1], 'hex').toString('latin1')).join(''));
  }
  return lines.join('\n');
}

test('PDF requests with the opt-ins missing, 0, false, yes and 1: addresses never; the egress IP and notes only on exactly 1', async () => {
  const { store, notes, end } = await world();
  const reports = createReports({ store, notes, timezone: 'America/New_York', internet: INTERNET, now: () => end, pdfCompress: false });
  await serve({ reports }, async (call) => {
    for (const flag of [null, '0', 'false', 'yes', '1']) {
      const q = new URLSearchParams({ from: String(T0), to: String(end) });
      if (flag != null) { q.set('ip', flag); q.set('notes', flag); }
      const res = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${call.port}/api/report.pdf?${q}`, (r) => { const c = []; r.on('data', (d) => c.push(d)); r.on('end', () => resolve({ status: r.statusCode, body: Buffer.concat(c) })); }).on('error', reject);
      });
      assert.equal(res.status, 200);
      const text = pdfText(res.body);
      assert.match(text, /Home internet report/, 'the text is readable');
      assert.match(text, /Internet target 1/);
      assert.match(text, /WAN load and impairment/);
      assert.match(text, /After high load/);
      assert.match(text, /5 s of impairment/);
      assert.match(text.replace(/\s+/g, ' '), /HTTPS 1\/1 \(connect\)/);
      for (const address of [GATEWAY, FIRST_HOP, CUSTOM]) assert.ok(!text.includes(address), `PDF ${flag} leaks ${address}`);
      assert.equal(text.includes(EGRESS), flag === '1', `PDF ${flag}: the egress IP only with ip=1`);
      assert.equal(text.includes('bars on the modem'), flag === '1', `PDF ${flag}: notes only with notes=1`);
      assert.ok(!text.includes('Parent'), 'no note authors');
    }
  });
});

test('a PDF worker that crashes, exits without a report or hangs releases the slot; CSV and PDF share it', async () => {
  const { store, notes, end, dir } = await world();
  const stub = (name, body) => { const f = path.join(dir, name); fs.writeFileSync(f, body); return f; };
  const quiet = stub('quiet.js', 'process.exit(0);');
  const crash = stub('crash.js', 'throw new Error("boom");');
  const hang = stub('hang.js', 'setInterval(() => {}, 1000);');
  const q = () => new URLSearchParams({ from: String(T0), to: String(end) });
  const sink = () => { const s = new (require('stream').PassThrough)(); s.writeHead = () => {}; s.resume(); return s; };
  const warn = console.warn;
  console.warn = () => {};
  try {
    for (const worker of [quiet, crash]) {
      const reports = createReports({ store, notes, now: () => end, pdfWorker: worker });
      await assert.rejects(reports.pdf(sink(), q()), (e) => e.status === 500);
      await reports.csv(sink(), new URLSearchParams({ kind: 'events', from: String(T0), to: String(end) })); // the slot is free
    }
    const reports = createReports({ store, notes, now: () => end, pdfWorker: hang, pdfTimeoutMs: 300 });
    const pending = reports.pdf(sink(), q());
    await assert.rejects(reports.csv(sink(), new URLSearchParams({ kind: 'events' })), (e) => e.status === 429, 'a CSV waits for the PDF');
    await assert.rejects(pending, (e) => e.status === 500);
    await reports.csv(sink(), new URLSearchParams({ kind: 'events', from: String(T0), to: String(end) }));
  } finally {
    console.warn = warn;
  }
});

test('older incidents have no application evidence; no sample is not a successful check', () => {
  const old = { type: 'internet', start: T0, end: T0 + 10, verdict: 'beyond_router' };
  const current = { ...old, stallChecks: { web: { attempts: 0, failed: 0, steps: [CUSTOM] } } };
  const [head, before, after] = [...X.incidentRows([old, current], { time: X.timeFormatter('UTC'), label: X.labeler() })];
  assert.equal(X.cell(before[head.indexOf('https_attempts')]), '');
  assert.equal(after[head.indexOf('https_attempts')], 0);
  assert.equal(after[head.indexOf('https_failure_steps')], '');
  assert.ok(!X.row(after).includes(CUSTOM));
});

test('a revised home verdict hides a provisional first-hop finding retained by the journal', async () => {
  const { store, end } = await world();
  const entry = { ...store, readJournal: () => [
    { id: 'updated', event: 'open', incident: { type: 'internet', start: T0, end: T0 + 10, verdict: 'beyond_router',
      firstHop: { finding: 'also_delayed', evidence: { knownS: 10, lateS: 9 } } } },
    { id: 'updated', event: 'finalized', incident: { verdict: 'home_network' } },
  ] };
  const { incidentsFromJournal } = require('../lib/api');
  const [{ incident }] = incidentsFromJournal(entry.readJournal());
  assert.equal(incident.firstHop.finding, 'also_delayed');
  const [head, row] = [...X.incidentRows([incident], { time: X.timeFormatter('UTC'), label: X.labeler() })];
  assert.equal(row[head.indexOf('first_hop_finding')], '');
  assert.equal(X.cell(row[head.indexOf('first_hop_late_s')]), '');
  const data = require('../lib/report-data').reportData({ store: entry, from: T0, to: end });
  assert.equal(data.incidents[0].firstHop, 'Not compared');
  assert.equal(data.incidents[0].evidence, '');
});
