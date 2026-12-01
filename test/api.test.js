'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createApi } = require('../lib/api');
const { createCollector } = require('../lib/collector');
const { createStatusTracker } = require('../lib/status');
const { createStore } = require('../lib/store');
const { createServer } = require('../server');

const made = [];
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });

const T0 = 1_800_000_000;
const INTERNET = ['1.1.1.1', '8.8.8.8', '9.9.9.9'];
const TARGETS = [{ label: 'lan-gateway', address: '192.168.1.1' }, ...INTERNET.map((a) => ({ label: a, address: a }))];
const CONFIG = { node: 'n1', targets: { gateway: 'lan-gateway', internet: INTERNET } };

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-api-'));
  made.push(dir);
  const clock = { now: T0 };
  const store = createStore({ dir, timezone: 'UTC', node: 'n1', flushMs: 0, syncMs: 0 });
  const probe = new EventEmitter();
  probe.health = () => ({ alive: true, lastSampleAgeS: 0 });
  probe.targets = () => TARGETS;
  probe.outstanding = () => [];
  const tracker = createStatusTracker({ internet: INTERNET });
  let api = null;
  const collector = createCollector({ store, probe, config: CONFIG, now: () => clock.now, timers: { setInterval: () => 0, clearInterval: () => {} },
    onEvaluate: (result, at) => tracker.update(result, at, { lastProblem: api ? api.lastProblem() : null }) });
  api = createApi({ collector, tracker, store, probe, timezone: 'America/New_York', now: () => clock.now });
  await collector.start();
  const advance = (until, lost = () => false) => {
    for (let t = clock.now; t < until; t += 1) {
      clock.now = t;
      TARGETS.forEach(({ label }, ti) => {
        const sendWall = t + ti * 0.05;
        probe.emit('record', { type: 'sent', session: 's', target: label, seq: t, sendWall, ok: true });
        probe.emit('record', lost(label, t) ? { type: 'final', session: 's', target: label, seq: t, sendWall, outcome: 'lost' }
          : { type: 'final', session: 's', target: label, seq: t, sendWall, outcome: 'on_time', rttMs: 20, replyWall: sendWall + 0.02 });
      });
      if ((t - T0) % 2 === 0) collector.evaluate();
      if ((t - T0) % 10 === 0) collector.writeMinutes();
    }
    clock.now = until;
  };
  return { clock, store, collector, api, advance };
}

test('api/status: the household answer with its sentence, one tile per probe plus DNS and Web, addresses shown', async () => {
  const { api, advance, collector } = await setup();
  advance(T0 + 400, (label, t) => INTERNET.includes(label) && t >= T0 + 100 && t < T0 + 110);
  const body = api.status();
  assert.equal(body.ready, true);
  assert.equal(body.timezone, 'America/New_York');
  assert.equal(body.status.status, 'unreliable', 'one 10 s stall a few minutes ago: still within its run');
  assert.ok(body.status.sentence && body.status.headline && body.status.tone);
  assert.deepEqual(body.tiles.map((t) => t.kind), ['gateway', 'internet', 'internet', 'internet', 'dns', 'web']);
  const gw = body.tiles[0];
  assert.equal(gw.address, '192.168.1.1');
  assert.equal(gw.spark.length, 30);
  assert.equal(gw.lossLastMinute, 0);
  assert.ok(gw.lastRttMs > 0);
  await collector.stop();
});

test('api/history: minute rows, the incidents (latest state per id) and the events in a range', async () => {
  const { api, advance, collector, store } = await setup();
  advance(T0 + 700, (label, t) => INTERNET.includes(label) && t >= T0 + 100 && t < T0 + 110);
  await store.flush();
  const body = api.history({ from: T0, to: T0 + 700 });
  assert.ok(body.minutes.length >= 5);
  assert.ok(body.minutes.every((m) => m.t >= T0 && m.t < T0 + 700));
  const [inc] = body.incidents;
  assert.equal(inc.type, 'internet');
  assert.equal(inc.status, 'finalized');
  assert.equal(inc.settings, undefined, "thresholds stay out of the page's payload");
  assert.ok(Array.isArray(body.events));
  assert.ok(api.history({ from: T0 + 10, to: T0 }).error);
  // A date a Date can't hold, or far in the future, is refused rather than thrown on.
  for (const to of [-1e13, 1e13, 0, T0 + 30 * 86400]) assert.equal(api.history({ to }).error, 'to is out of range', String(to));
  await collector.stop();
});

test('the server routes api/status and api/history; history refuses a backwards range', async () => {
  const api = { status: () => ({ ready: true, status: { status: 'working' } }), history: ({ from, to }) => (from >= to ? { error: 'from must be before to' } : { from, to }) };
  const server = createServer({ probe: { health: () => ({ alive: true, lastSampleAgeS: 0 }) }, api });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await (await fetch(`${base}/api/status`)).json()).status.status, 'working');
    assert.deepEqual(await (await fetch(`${base}/api/history?from=10&to=20`)).json(), { from: 10, to: 20 });
    assert.equal((await fetch(`${base}/api/history?from=20&to=10`)).status, 400);
    assert.equal((await fetch(`${base}/api/status`, { method: 'POST' })).status, 404);
  } finally {
    server.close();
  }
});

test('a read that throws answers 500, and the server keeps serving', async () => {
  let fail = true;
  const api = { status: () => { if (fail) throw new RangeError('Invalid time value'); return { ready: true }; } };
  const server = createServer({ probe: { health: () => ({ alive: true, lastSampleAgeS: 0 }) }, api });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const warn = console.warn;
  console.warn = () => {};
  try {
    const res = await fetch(`${base}/api/status`);
    assert.equal(res.status, 500);
    // A malformed address is the asker's mistake: 400, before anything else runs.
    const bad = await new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: server.address().port, path: '//[' }, (r) => { r.resume(); resolve(r.statusCode); }).on('error', reject);
    });
    assert.equal(bad, 400);
    assert.doesNotMatch(await res.text(), /Invalid time value/, 'no internals in the answer');
    fail = false;
    assert.equal((await fetch(`${base}/api/status`)).status, 200);
  } finally {
    console.warn = warn;
    server.close();
  }
});

test('the page\'s compact reads: per-minute series, the hour-by-day heatmap, the incident list newest first', async () => {
  const { api, advance, collector, store } = await setup();
  advance(T0 + 900, (label, t) => INTERNET.includes(label) && ((t >= T0 + 100 && t < T0 + 110) || (t >= T0 + 400 && t < T0 + 420)));
  await store.flush();
  const series = api.series({ hours: 1 });
  assert.ok(series.points.length >= 5);
  const stalled = series.points.filter((p) => p.impairedS > 0);
  assert.ok(stalled.length >= 2);
  assert.ok(series.points.every((p) => p.loss == null || (p.loss >= 0 && p.loss <= 1)));
  assert.equal(api.series({ hours: 999 }).to - api.series({ hours: 999 }).from, 48 * 3600, 'capped at 48 hours');
  const heat = api.heatmap({ days: 14 });
  assert.equal(heat.timezone, 'America/New_York');
  assert.equal(heat.days[0].hours.length, 24);
  const total = heat.days.flatMap((d) => d.hours).reduce((n, h) => n + h.impairedMin, 0);
  assert.ok(total > 0.4, `${total} impaired minutes`);
  const list = api.incidents({ days: 7 }).incidents;
  assert.equal(list.length, 2);
  assert.ok(list[0].start > list[1].start, 'newest first');
  await collector.stop();
});

test('static files: the page and its assets; nothing outside public/, no dot-files, no traversal', async () => {
  const server = createServer({ probe: { health: () => ({ alive: true, lastSampleAgeS: 0 }) }, api: null });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type'), /text\/html/);
    assert.equal(page.headers.get('cache-control'), 'no-cache');
    assert.match(await page.text(), /<title>Home Watch<\/title>/);
    for (const [file, type] of [['app.js', /javascript/], ['watch-skin.css', /text\/css/], ['favicon.svg', /svg/]]) {
      const res = await fetch(`${base}/${file}`);
      assert.equal(res.status, 200, file);
      assert.match(res.headers.get('content-type'), type);
    }
    for (const bad of ['/../server.js', '/%2e%2e/server.js', '/.env', '/lib/api.js', '/public/app.js', '/app.js/', '/nope.js', '/package.json']) {
      assert.equal((await fetch(`${base}${bad}`)).status, 404, bad);
    }
    const fonts = await fetch(`${base}/sovereign-fonts.css`);
    assert.equal(fonts.status, 200);
    assert.match(await fonts.text(), /@import url\('https:\/\/fonts\.googleapis\.com/);
  } finally {
    server.close();
  }
});
