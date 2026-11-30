'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const { createStore, parseRawLine, rawLine } = require('../lib/store');
const { EDGES, bucketOf, mergeRows, percentile, summarizeMinute } = require('../lib/summary');
const { analyze } = require('../lib/classify');

// Every temporary directory a test makes is removed when the file's tests finish.
const made = [];
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const mkdtemp = (prefix) => { const d = fs.mkdtempSync(prefix); made.push(d); return d; };

const tmp = () => mkdtemp(path.join(os.tmpdir(), 'hw-store-'));
const NY_MIDNIGHT = Date.UTC(2026, 10, 29, 5, 0, 0) / 1000; // 2026-11-29 00:00 in America/New_York (EST)

test('raw lines round-trip, including failed sends and finals without replies', () => {
  const recs = [
    { type: 'sent', session: '42', target: '1.1.1.1', seq: 7, sendWall: 1800000000.123456, ok: true },
    { type: 'sent', session: '42', target: '1.1.1.1', seq: 8, sendWall: 1800000001.1, ok: false, errno: 'ENETUNREACH' },
    { type: 'final', session: '42', target: '1.1.1.1', seq: 7, sendWall: 1800000000.123456, outcome: 'late', rttMs: 12500.5, replyWall: 1800000012.62 },
    { type: 'final', session: '42', target: '1.1.1.1', seq: 9, sendWall: 1800000002, outcome: 'lost' },
  ];
  for (const rec of recs) assert.deepEqual(parseRawLine(rawLine(rec), '1.1.1.1'), rec);
  assert.equal(parseRawLine('f,42,7,18000', '1.1.1.1'), null, 'a torn line parses to nothing');
  assert.equal(parseRawLine('s,1,2,3,', '1.1.1.1'), null, 'a send cut before its errno field');
  assert.equal(parseRawLine('f,1,2,3,on_time,20,', '1.1.1.1'), null, 'a reply cut before its arrival time');
  assert.equal(parseRawLine('f,1,2,3,on_ti,,', '1.1.1.1'), null, 'a cut-off outcome');
});

test('sends are filed by household day, a late final joins its send\'s day, and each day starts with a checkpoint', async () => {
  const dir = tmp();
  const store = createStore({ dir, timezone: 'America/New_York', node: 'n1', flushMs: 0, syncMs: 0 });
  store.setCheckpoint(() => ({ settings: { lateMs: 2000 } }));
  const sendWall = NY_MIDNIGHT - 0.5; // 23:59:59.5 on Nov 28
  store.appendRaw({ type: 'sent', session: '1', target: '1.1.1.1', seq: 1, sendWall, ok: true });
  store.appendRaw({ type: 'session', session: '1', wall: NY_MIDNIGHT + 1 });
  store.appendRaw({ type: 'final', session: '1', target: '1.1.1.1', seq: 1, sendWall, outcome: 'late', rttMs: 3000, replyWall: sendWall + 3 });
  store.appendRaw({ type: 'unmeasured', from: NY_MIDNIGHT + 10, to: NY_MIDNIGHT + 20, reason: 'exit' });
  store.appendRaw({ type: 'sent', session: '1', target: '../evil', seq: 1, sendWall, ok: true });
  await store.close();
  const nov28 = fs.readFileSync(path.join(dir, 'raw', '2026-11-28', '1.1.1.1.csv'), 'utf8').trim().split('\n');
  assert.equal(nov28.length, 2, 'the sent and its late final, both on the send\'s day');
  const context = fs.readFileSync(path.join(dir, 'raw', '2026-11-29', '_context.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.deepEqual(context.map((c) => c.type), ['checkpoint', 'session', 'unmeasured']);
  assert.deepEqual(context[0].settings, { lateMs: 2000 });
  assert.ok(context.every((c) => c.node === 'n1'));
  const events = fs.readFileSync(path.join(dir, 'live', 'events.ndjson'), 'utf8').trim().split('\n');
  assert.equal(events.length, 1, 'gaps are kept forever in events too');
  assert.equal(fs.existsSync(path.join(dir, 'raw', '2026-11-28', '..')), true);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'raw', '2026-11-28')), ['1.1.1.1.csv'], 'an unsafe target name is never a file');
});

test('readers skip a torn last line, and read gzipped days the same way', async () => {
  const dir = tmp();
  const store = createStore({ dir, timezone: 'UTC', flushMs: 0, syncMs: 0 });
  store.appendJournal({ event: 'open', id: 'a' });
  store.appendRaw({ type: 'sent', session: '1', target: '8.8.8.8', seq: 1, sendWall: 1800000000, ok: true });
  await store.flush();
  fs.appendFileSync(store.paths.journal, '{"event":"upd');
  const day = store.dayOf(1800000000);
  fs.appendFileSync(store.paths.raw(day, '8.8.8.8.csv'), 'f,1,1,180000');
  assert.deepEqual(store.readJournal().map((e) => e.id), ['a']);
  // A new store (after a crash) appends on a fresh line, never glued to the fragment.
  const reopened = createStore({ dir, timezone: 'UTC', flushMs: 0, syncMs: 0 });
  reopened.appendJournal({ event: 'closed_at_restart', id: 'a' });
  await reopened.close();
  assert.deepEqual(store.readJournal().map((e) => e.event), ['open', 'closed_at_restart']);
  assert.equal(store.readRaw(1799999990, 1800000010).length, 1);
  // A compacted day: only the .gz remains.
  const plain = store.paths.raw(day, '8.8.8.8.csv');
  fs.writeFileSync(`${plain}.gz`, zlib.gzipSync(fs.readFileSync(plain)));
  fs.unlinkSync(plain);
  assert.equal(store.readRaw(1799999990, 1800000010).length, 1);
  await store.close();
});

test('the heartbeat is written by rename and read back', async () => {
  const dir = tmp();
  const store = createStore({ dir, flushMs: 0, syncMs: 0 });
  assert.equal(store.readHeartbeat(), null);
  await store.writeHeartbeat(1800000123.5);
  assert.equal(store.readHeartbeat(), 1800000123.5);
  assert.equal(fs.existsSync(`${store.paths.heartbeat}.tmp`), false);
  await store.close();
});

test('histogram edges: 47 fixed, increasing edges from 0.1 ms to 90 s; 48 buckets with an open last one', () => {
  assert.equal(EDGES.length, 47);
  assert.equal(EDGES[0], 0.1);
  assert.equal(EDGES[46], 90000);
  assert.ok(EDGES.every((e, i) => i === 0 || e > EDGES[i - 1]));
  assert.equal(bucketOf(0.05), 0);
  assert.equal(bucketOf(0.1), 0);
  assert.equal(bucketOf(0.1001), 1);
  assert.equal(bucketOf(EDGES[10]), 10);
  assert.equal(bucketOf(EDGES[10] + 1e-9), 11);
  assert.equal(bucketOf(90000), 46);
  assert.equal(bucketOf(90001), 47);
});

test('percentiles report the bucket\'s upper edge; merged rows add exactly', () => {
  const a = { t: 60, probes: { x: { sent: 3, on_time: 3, late: 0, lost: 0, error: 0, unmeasured: 0, knownS: 3, impairedS: 0, slowS: 0, minRtt: 20, maxRtt: 25, hist: { [bucketOf(20)]: 2, [bucketOf(25)]: 1 } } }, quorum: { impairedS: 0, knownS: 60 }, verdicts: { beyond_router: 0 } };
  const b = { t: 0, probes: { x: { sent: 2, on_time: 1, late: 1, lost: 0, error: 0, unmeasured: 0, knownS: 2, impairedS: 1.5, slowS: 0, minRtt: 18, maxRtt: 55498, hist: { [bucketOf(18)]: 1, [bucketOf(55498)]: 1 } } }, quorum: { impairedS: 1.5, knownS: 60 }, verdicts: { beyond_router: 1.5 } };
  const m = mergeRows([a, b]);
  assert.equal(m.t, 0);
  assert.deepEqual([m.probes.x.sent, m.probes.x.late, m.probes.x.minRtt, m.probes.x.maxRtt], [5, 1, 18, 55498]);
  assert.equal(m.quorum.knownS, 120);
  assert.equal(m.verdicts.beyond_router, 1.5);
  assert.equal(percentile(m.probes.x.hist, 50), EDGES[bucketOf(20)]);
  assert.equal(percentile(m.probes.x.hist, 100), EDGES[bucketOf(55498)]);
  assert.equal(percentile({}, 50), null);
  assert.equal(percentile({ 47: 1 }, 50), Infinity);
});

test('a minute row: counts by send time, histogram of replies, and the classifier\'s own seconds', () => {
  const T = 1800000000;
  const records = [];
  for (const [ti, target] of ['1.1.1.1', '8.8.8.8', '9.9.9.9'].entries()) {
    for (let k = 0; k < 180; k += 1) {
      const sendWall = T + k + ti * 0.05;
      const lost = target !== '9.9.9.9' && k >= 70 && k < 80;
      records.push({ type: 'sent', session: 's', target, seq: k, sendWall, ok: true });
      records.push(lost ? { type: 'final', session: 's', target, seq: k, sendWall, outcome: 'lost' }
        : { type: 'final', session: 's', target, seq: k, sendWall, outcome: 'on_time', rttMs: 20, replyWall: sendWall + 0.02 });
    }
  }
  const result = analyze(records, { from: T, now: T + 180, config: { targets: { internet: ['1.1.1.1', '8.8.8.8', '9.9.9.9'] } } });
  const row = summarizeMinute(result, T + 60, { node: 'n1' });
  assert.equal(row.node, 'n1');
  assert.deepEqual([row.probes['1.1.1.1'].sent, row.probes['1.1.1.1'].lost, row.probes['1.1.1.1'].on_time], [60, 10, 50]);
  assert.equal(row.probes['9.9.9.9'].lost, 0);
  assert.ok(row.quorum.impairedS > 10 && row.quorum.impairedS < 12);
  assert.ok(row.quorum.knownS > 59);
  assert.ok(row.verdicts.locality_undetermined > 10, 'no gateway probe here, so the locality is undetermined');
  assert.equal(summarizeMinute(result, T + 600), null, 'nothing measured');
});

test('files of earlier days are closed when the day rolls over', async () => {
  const dir = tmp();
  const store = createStore({ dir, timezone: 'UTC', flushMs: 0, syncMs: 0 });
  store.appendRaw({ type: 'sent', session: '1', target: '1.1.1.1', seq: 1, sendWall: 1800000000, ok: true });
  store.appendRaw({ type: 'sent', session: '1', target: '1.1.1.1', seq: 2, sendWall: 1800000000 + 86400, ok: true });
  await store.flush();
  assert.equal(store.stats().open, 2);
  await store.closeStale(store.dayOf(1800000000 + 86400));
  assert.equal(store.stats().open, 1);
  await store.close();
});
