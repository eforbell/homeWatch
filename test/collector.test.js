'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createCollector } = require('../lib/collector');
const { createStore } = require('../lib/store');

const T0 = 1_800_000_000;
const INTERNET = ['1.1.1.1', '8.8.8.8', '9.9.9.9'];
const CONFIG = { node: 'n1', targets: { gateway: 'lan-gateway', internet: INTERNET } };

function fakeProbe() {
  const probe = new EventEmitter();
  probe.health = () => ({ alive: true, lastSampleAgeS: 0 });
  return probe;
}

// Per-second ledger records, in time order, for seconds [from, to).
function ledger({ from = 0, to, lost = () => false }) {
  const out = [];
  for (let k = from; k < to; k += 1) {
    ['lan-gateway', ...INTERNET].forEach((target, ti) => {
      const sendWall = T0 + k + ti * 0.05;
      out.push({ type: 'sent', session: 's1', target, seq: k + 1, sendWall, ok: true });
      out.push(lost(target, k) ? { type: 'final', session: 's1', target, seq: k + 1, sendWall, outcome: 'lost' }
        : { type: 'final', session: 's1', target, seq: k + 1, sendWall, outcome: 'on_time', rttMs: 20, replyWall: sendWall + 0.02 });
    });
  }
  return out;
}

// Drives a collector over the records: emits each when the clock reaches it, evaluates every 2 s, writes minutes.
function drive(collector, probe, records, clock, until) {
  let i = 0;
  for (let t = clock.now; t <= until; t += 1) {
    clock.now = t;
    while (i < records.length && records[i].sendWall < t) probe.emit('record', records[i++]);
    if (Math.round(t - T0) % 2 === 0) collector.evaluate();
    if (Math.round(t - T0) % 10 === 0) collector.writeMinutes();
  }
}

const noTimers = { setInterval: () => 0, clearInterval: () => {} };
const events = (store) => store.readJournal().map((e) => e.event);

test('an incident is journaled once each as open, closed and finalized, with its clip job; minutes are written once final', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-col-'));
  const clock = { now: T0 };
  const store = createStore({ dir, timezone: 'UTC', node: 'n1', flushMs: 0, syncMs: 0 });
  const probe = fakeProbe();
  const collector = createCollector({ store, probe, config: CONFIG, now: () => clock.now, timers: noTimers });
  await collector.start();
  drive(collector, probe, ledger({ to: 400, lost: (t, k) => INTERNET.includes(t) && k >= 100 && k < 110 }), clock, T0 + 400);
  await collector.stop();

  const journal = store.readJournal();
  const ids = new Set(journal.filter((e) => e.event === 'open').map((e) => e.id));
  assert.equal(ids.size, 1);
  for (const event of ['open', 'closed', 'finalized', 'clip_job']) assert.equal(journal.filter((e) => e.event === event).length, 1, event);
  const job = journal.find((e) => e.event === 'clip_job');
  const fin = journal.find((e) => e.event === 'finalized');
  assert.ok(Math.abs(job.dueAt - (fin.incident.end + 690)) < 0.01);
  assert.ok(journal.find((e) => e.event === 'open').incident.settings, 'thresholds kept on open');

  const minutes = store.readMinutes(store.dayOf(T0));
  const ts = minutes.map((m) => m.t);
  assert.deepEqual(ts, [...new Set(ts)].sort((a, b) => a - b), 'each minute once, in order');
  assert.ok(ts.every((t) => t + 60 + 90 <= T0 + 400), 'only final minutes');
  assert.ok(minutes.find((m) => m.t === T0 + 60).quorum.impairedS > 9);
  // Raw data round-trips: every sent and final is there.
  assert.equal(store.readRaw(T0, T0 + 400).filter((r) => r.type === 'sent').length, 400 * 4);
});

test('after a crash: the open incident is closed at the last heartbeat, the gap is recorded, and nothing is reported twice', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-col-'));
  const clock = { now: T0 };
  const lost = (t, k) => INTERNET.includes(t) && k >= 100 && k < 200;
  let store = createStore({ dir, timezone: 'UTC', node: 'n1', flushMs: 0, syncMs: 0 });
  let probe = fakeProbe();
  let collector = createCollector({ store, probe, config: CONFIG, now: () => clock.now, timers: noTimers });
  await collector.start();
  drive(collector, probe, ledger({ to: 150, lost }), clock, T0 + 150);
  await store.writeHeartbeat(T0 + 150);
  await store.flush();
  // Crash: no collector.stop() (no final evaluation, no heartbeat); the files are only released. A torn line is
  // left in the journal.
  fs.appendFileSync(store.paths.journal, '{"event":"upd');
  await store.close();
  assert.ok(events(store).includes('open'));
  assert.ok(!events(store).includes('closed'));

  clock.now = T0 + 400;
  store = createStore({ dir, timezone: 'UTC', node: 'n1', flushMs: 0, syncMs: 0 });
  probe = fakeProbe();
  collector = createCollector({ store, probe, config: CONFIG, now: () => clock.now, timers: noTimers });
  await collector.start();
  drive(collector, probe, ledger({ from: 400, to: 700 }), clock, T0 + 700);
  await collector.stop();

  const journal = store.readJournal();
  const restarted = journal.find((e) => e.event === 'closed_at_restart');
  assert.ok(restarted);
  assert.equal(restarted.at, T0 + 150);
  assert.equal(restarted.incident.closedAt, T0 + 150);
  assert.equal(journal.filter((e) => e.event === 'clip_job').length, 1);
  assert.equal(journal.filter((e) => e.event === 'open').length, 1, 'the rebuilt classifier does not open it again');
  const gap = store.readEvents().find((e) => e.type === 'unmeasured' && e.reason === 'service_restart');
  assert.deepEqual([gap.from, gap.to], [T0 + 150, T0 + 400]);
  // Minutes owed from before the crash were written on recovery, and none from the gap.
  const ts = store.readMinutes(store.dayOf(T0)).map((m) => m.t);
  assert.ok(ts.includes(T0 + 60));
  assert.ok(!ts.some((t) => t >= T0 + 180 && t < T0 + 360), 'nothing was measured in the gap');
  assert.deepEqual(ts, [...new Set(ts)].sort((a, b) => a - b));
});

test('a clean stop writes a heartbeat, so the next start records only the real gap', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-col-'));
  const clock = { now: T0 };
  const store = createStore({ dir, timezone: 'UTC', flushMs: 0, syncMs: 0 });
  const probe = fakeProbe();
  const collector = createCollector({ store, probe, config: CONFIG, now: () => clock.now, timers: noTimers });
  await collector.start();
  drive(collector, probe, ledger({ to: 50 }), clock, T0 + 50);
  await collector.stop();
  assert.equal(store.readHeartbeat(), T0 + 50);
});
