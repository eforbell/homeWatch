'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const { createCollector } = require('../lib/collector');
const { createCompactor, gzipInPlace } = require('../lib/compact');
const { createStore, readLines } = require('../lib/store');

// Every temporary directory a test makes is removed when the file's tests finish.
const made = [];
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const mkdtemp = (prefix) => { const d = fs.mkdtempSync(prefix); made.push(d); return d; };

const DAY0 = Date.UTC(2027, 0, 15) / 1000; // 2027-01-15 00:00 UTC
const INTERNET = ['1.1.1.1', '8.8.8.8', '9.9.9.9'];
const CONFIG = { node: 'n1', targets: { gateway: 'lan-gateway', internet: INTERNET } };
const noTimers = { setInterval: () => 0, clearInterval: () => {} };

function fakeProbe() {
  const probe = new EventEmitter();
  probe.health = () => ({ alive: true, lastSampleAgeS: 0 });
  return probe;
}

// Runs a collector over [start, end) seconds of synthetic pings (an outage where `lost` says), so raw/, minutes and
// the journal hold real data.
async function collect(dir, { start, end, lost = () => false, withLoad = false, timezone = 'UTC' }) {
  const clock = { now: start };
  const store = createStore({ dir, timezone, node: 'n1', flushMs: 0, syncMs: 0 });
  const probe = fakeProbe();
  const collector = createCollector({ store, probe, config: CONFIG, now: () => clock.now, timers: noTimers });
  await collector.start();
  for (let t = start; t < end; t += 1) {
    clock.now = t;
    ['lan-gateway', ...INTERNET].forEach((target, ti) => {
      const sendWall = t + ti * 0.05;
      const seq = t - start + 1;
      probe.emit('record', { type: 'sent', session: 's1', target, seq, sendWall, ok: true });
      probe.emit('record', lost(target, t) ? { type: 'final', session: 's1', target, seq, sendWall, outcome: 'lost' }
        : { type: 'final', session: 's1', target, seq, sendWall, outcome: 'on_time', rttMs: 20, replyWall: sendWall + 0.02 });
    });
    if (withLoad && t > start && (t - start) % 5 === 0) {
      collector.record({ type: 'wan_load', from: t - 5, wall: t, upMbps: 18, downMbps: 0, upPct: 90, downPct: 0 });
    }
    if ((t - start) % 2 === 0) collector.evaluate();
    if ((t - start) % 10 === 0) collector.writeMinutes();
  }
  await collector.stop();
  return clock;
}

const tmp = () => mkdtemp(path.join(os.tmpdir(), 'hw-compact-'));

test('closing a day: hours from its minutes, the day gzipped, readable as before, and closed only once', async () => {
  const dir = tmp();
  // 23:50 to 00:10 across midnight, so the 15th has data and the 16th starts.
  await collect(dir, { start: DAY0 + 86400 - 600, end: DAY0 + 86400 + 600, withLoad: true, lost: (t, s) => INTERNET.includes(t) && s >= DAY0 + 86400 - 300 && s < DAY0 + 86400 - 290 });
  const store = createStore({ dir, timezone: 'UTC', flushMs: 0, syncMs: 0 });
  const before = store.readRaw(DAY0 + 86400 - 600, DAY0 + 86400).length;
  const minutesBefore = store.readMinutes('2027-01-15');
  assert.ok(before > 0 && minutesBefore.length > 0);

  let clock = DAY0 + 86400 + 60; // 00:01: not yet closable (00:05 + horizon)
  const compactor = createCompactor({ store, now: () => clock });
  assert.deepEqual(compactor.dueDays(clock), []);
  clock = DAY0 + 86400 + 7 * 60;
  const { closed } = await compactor.closeDueDays();
  assert.deepEqual(closed.map((c) => c.day), ['2027-01-15']);

  const dayDir = path.join(dir, 'raw', '2027-01-15');
  assert.ok(fs.readdirSync(dayDir).every((n) => n.endsWith('.gz')), fs.readdirSync(dayDir).join(' '));
  assert.ok(fs.existsSync(`${store.paths.minutes('2027-01-15')}.gz`));
  assert.equal(store.readRaw(DAY0 + 86400 - 600, DAY0 + 86400).length, before, 'the same records, read from the .gz');
  assert.deepEqual(store.readMinutes('2027-01-15'), minutesBefore);

  const hours = store.readHours('2027-01');
  const h23 = hours.find((h) => h.t === DAY0 + 23 * 3600);
  assert.ok(h23);
  assert.equal(h23.minutes, minutesBefore.length);
  assert.equal(h23.probes['1.1.1.1'].sent, minutesBefore.reduce((n, m) => n + m.probes['1.1.1.1'].sent, 0), 'hours add minutes exactly');
  assert.ok(h23.quorum.impairedS >= 10);
  assert.ok(h23.load.highBadS > 0 && h23.load.unclassifiedBadS > 0);
  assert.equal(h23.load.lowerS, 0);
  assert.ok(Math.abs(h23.load.highBadS + h23.load.unclassifiedBadS - h23.quorum.impairedS) < 0.01);

  const again = await compactor.closeDueDays();
  assert.deepEqual(again.closed, [], 'closed once');
  assert.deepEqual(JSON.parse(fs.readFileSync(store.paths.compaction, 'utf8')).closedDays, ['2027-01-15']);
  await store.close();
});

test('a day whose close was interrupted is closed again; a late plain file is folded into the .gz', async () => {
  const dir = tmp();
  await collect(dir, { start: DAY0 + 86400 - 300, end: DAY0 + 86400 + 60 });
  const store = createStore({ dir, timezone: 'UTC', flushMs: 0, syncMs: 0 });
  const clock = DAY0 + 86400 + 10 * 60;
  const compactor = createCompactor({ store, now: () => clock });
  // Interrupted after gzipping one file, before compaction.json was written.
  const csv = path.join(dir, 'raw', '2027-01-15', '1.1.1.1.csv');
  fs.writeFileSync(`${csv}.gz`, zlib.gzipSync(fs.readFileSync(csv)));
  fs.unlinkSync(csv);
  const count = store.readRaw(DAY0, DAY0 + 86400).length;
  await compactor.closeDueDays();
  assert.equal(store.readRaw(DAY0, DAY0 + 86400).length, count);
  // A late line reaches the closed day: the next pass folds it in.
  fs.appendFileSync(csv, `f,s1,999,${DAY0 + 86399},lost,,\n`);
  assert.equal(store.readRaw(DAY0, DAY0 + 86400).length, count + 1, 'read alongside the .gz meanwhile');
  const { refolded } = await compactor.closeDueDays();
  assert.equal(refolded, 1);
  assert.equal(fs.existsSync(csv), false);
  assert.equal(store.readRaw(DAY0, DAY0 + 86400).length, count + 1);
  await store.close();
});

test('retention: raw after 30 days and minutes after 90 are deleted, except raw a pending clip job needs', async () => {
  const dir = tmp();
  const store = createStore({ dir, timezone: 'UTC', flushMs: 0, syncMs: 0 });
  const mk = (day, file) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, zlib.gzipSync('')); return day; };
  for (const d of ['2026-11-01', '2026-11-02', '2026-12-31']) mk(d, store.paths.raw(d, '1.1.1.1.csv.gz'));
  for (const d of ['2026-09-01', '2026-12-31']) mk(d, `${store.paths.minutes(d)}.gz`);
  const pinnedFrom = Date.UTC(2026, 10, 2, 12) / 1000;
  store.appendJournal({ event: 'clip_job', id: 'internet:1', dueAt: DAY0 + 999999, from: pinnedFrom, to: pinnedFrom + 1200 });
  await store.flush();
  const compactor = createCompactor({ store, now: () => DAY0 });
  const { removed } = await compactor.closeDueDays();
  assert.deepEqual(removed.raw, ['2026-11-01']);
  assert.deepEqual(removed.minutes, ['2026-09-01']);
  assert.ok(fs.existsSync(path.join(dir, 'raw', '2026-11-02')), 'pinned by a pending clip job');
  assert.ok(fs.existsSync(path.join(dir, 'raw', '2026-12-31')));
  await store.close();
});

test('clip jobs run once due: raw records of every probe around the incident, journaled once; gone raw is unavailable', async () => {
  const dir = tmp();
  const clock = await collect(dir, { start: DAY0, end: DAY0 + 1500, lost: (t, s) => INTERNET.includes(t) && s >= DAY0 + 100 && s < DAY0 + 110 });
  const store = createStore({ dir, timezone: 'UTC', flushMs: 0, syncMs: 0 });
  const job = store.readJournal().find((e) => e.event === 'clip_job');
  assert.ok(job);
  store.appendJournal({ event: 'clip_job', id: 'internet:gone', dueAt: DAY0, from: DAY0 - 90000, to: DAY0 - 89000 });
  await store.flush();
  let now = job.dueAt - 1;
  const compactor = createCompactor({ store, now: () => now });
  assert.deepEqual((await compactor.runClipJobs()).map((r) => r.id), ['internet:gone'], 'the real one is not due yet');
  now = Math.max(job.dueAt, clock.now);
  const results = await compactor.runClipJobs();
  assert.deepEqual(results.map((r) => [r.id, r.available]), [[job.id, true]]);
  const clip = compactor.readClip(job.id).trim().split('\n');
  assert.match(clip[0], /^target,kind,/);
  const targets = new Set(clip.slice(1).map((l) => l.split(',')[0]));
  assert.deepEqual([...targets].sort(), ['1.1.1.1', '8.8.8.8', '9.9.9.9', 'lan-gateway']);
  const sends = clip.slice(1).filter((l) => l.split(',')[1] === 's').map((l) => Number(l.split(',')[4]));
  assert.ok(Math.min(...sends) >= job.from && Math.max(...sends) <= job.to);
  assert.deepEqual(await compactor.runClipJobs(), [], 'never cut twice');
  await store.flush();
  const settled = store.readJournal().filter((e) => e.event === 'clip_done' || e.event === 'clip_unavailable').map((e) => `${e.event}:${e.id}`);
  assert.deepEqual(settled.sort(), [`clip_done:${job.id}`, 'clip_unavailable:internet:gone']);
  await store.close();
});

test('an hour straddling two household days (a half-hour time zone) takes minutes from both', async () => {
  const dir = tmp();
  // Asia/Kolkata is UTC+5:30: household midnight is 18:30 UTC, inside the 18:00 UTC hour.
  const midnight = Date.UTC(2027, 0, 15, 18, 30) / 1000;
  await collect(dir, { start: midnight - 1200, end: midnight + 1200, timezone: 'Asia/Kolkata' });
  const store = createStore({ dir, timezone: 'Asia/Kolkata', flushMs: 0, syncMs: 0 });
  let clock = midnight + 7 * 60;
  const compactor = createCompactor({ store, now: () => clock });
  await compactor.closeDueDays();
  const hour = store.readHours('2027-01').find((h) => h.t === Date.UTC(2027, 0, 15, 18) / 1000);
  assert.ok(hour);
  const before = store.readMinutes('2027-01-15').filter((m) => m.t >= hour.t).length;
  const after = store.readMinutes('2027-01-16').filter((m) => m.t < hour.t + 3600).length;
  assert.ok(before > 0 && after > 0);
  assert.equal(hour.minutes, before + after);
  clock += 86400;
  await store.close();
});

test('a corrupt file stops only its own day: the others close, and it is retried', async () => {
  const dir = tmp();
  const store = createStore({ dir, timezone: 'UTC', flushMs: 0, syncMs: 0 });
  fs.mkdirSync(path.dirname(store.paths.minutes('2027-01-10')), { recursive: true });
  fs.writeFileSync(`${store.paths.minutes('2027-01-10')}.gz`, 'not gzip');
  fs.writeFileSync(store.paths.minutes('2027-01-11'), '');
  const warn = console.warn;
  console.warn = () => {};
  try {
    const compactor = createCompactor({ store, now: () => DAY0 });
    const result = await compactor.closeDueDays();
    assert.deepEqual(result.failed.map((f) => f.day), ['2027-01-10']);
    assert.deepEqual(result.closed.map((c) => c.day), ['2027-01-11']);
    assert.deepEqual(compactor.dueDays(DAY0), ['2027-01-10'], 'still due');
  } finally {
    console.warn = warn;
  }
  await store.close();
});

test('a crash between writing a fold\'s .gz and removing its plain file never doubles a line', () => {
  const dir = tmp();
  const plain = path.join(dir, 'x.csv');
  fs.writeFileSync(`${plain}.gz`, zlib.gzipSync('a\nb\n'));
  fs.writeFileSync(plain, 'c\nd\n');
  // The fold wrote its .gz, then the process died before the unlink.
  fs.writeFileSync(`${plain}.gz`, zlib.gzipSync('a\nb\nc\nd\n'));
  assert.deepEqual(readLines(plain), ['a', 'b', 'c', 'd'], 'readers skip a plain file the .gz already ends with');
  assert.equal(gzipInPlace(plain), true);
  assert.equal(fs.existsSync(plain), false);
  assert.deepEqual(readLines(plain), ['a', 'b', 'c', 'd'], 'the retry only removes the plain file');
  // An ordinary fold still appends.
  fs.writeFileSync(plain, 'e\n');
  gzipInPlace(plain);
  assert.deepEqual(readLines(plain), ['a', 'b', 'c', 'd', 'e']);
});

test('temp files a crashed writer left behind are removed, and never counted as days', async () => {
  const dir = tmp();
  const store = createStore({ dir, timezone: 'UTC', flushMs: 0, syncMs: 0 });
  const stray = path.join(store.paths.liveDir, 'minutes', '2027-01-10.ndjson.gz.tmp-99999');
  fs.mkdirSync(path.dirname(stray), { recursive: true });
  fs.writeFileSync(stray, 'x');
  const compactor = createCompactor({ store, now: () => DAY0 });
  assert.deepEqual(compactor.dueDays(DAY0), []);
  await compactor.closeDueDays();
  assert.equal(fs.existsSync(stray), false);
  await store.close();
});
