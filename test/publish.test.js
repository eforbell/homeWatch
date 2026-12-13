'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { DEFAULT_SETTINGS } = require('../lib/classify');
const { createCollector } = require('../lib/collector');
const { createPublisher } = require('../lib/publish');
const { createSettings } = require('../lib/settings');
const { DEFAULTS: STATUS_DEFAULTS } = require('../lib/status');
const { createStore } = require('../lib/store');
const { describeLanTargets, homeServerLan, startupLanTargets } = require('../server');

// Every temporary directory a test makes is removed when the file's tests finish.
const made = [];
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const mkdtemp = (prefix) => { const d = fs.mkdtempSync(prefix); made.push(d); return d; };

const T0 = Date.UTC(2027, 0, 15, 12) / 1000;
const INTERNET = ['1.1.1.1', '8.8.8.8', '9.9.9.9'];
const CONFIG = { node: 'n1', targets: { gateway: 'lan-gateway', internet: INTERNET }, settings: DEFAULT_SETTINGS };
const noTimers = { setInterval: () => 0, clearInterval: () => {} };
const tmp = () => mkdtemp(path.join(os.tmpdir(), 'hw-publish-'));

function fakeProbe() {
  const probe = new EventEmitter();
  probe.health = () => ({ alive: true, lastSampleAgeS: 0 });
  return probe;
}

// A running collector the test advances second by second.
async function running(dir, start) {
  const clock = { now: start };
  const store = createStore({ dir, timezone: 'UTC', node: 'n1', flushMs: 0, syncMs: 0 });
  const probe = fakeProbe();
  const collector = createCollector({ store, probe, config: CONFIG, now: () => clock.now, timers: noTimers });
  await collector.start();
  let seq = 0;
  const advance = (until, lost = () => false) => {
    for (let t = clock.now; t < until; t += 1) {
      clock.now = t;
      seq += 1;
      ['lan-gateway', ...INTERNET].forEach((target, ti) => {
        const sendWall = t + ti * 0.05;
        probe.emit('record', { type: 'sent', session: 's1', target, seq, sendWall, ok: true });
        probe.emit('record', lost(target, t) ? { type: 'final', session: 's1', target, seq, sendWall, outcome: 'lost' }
          : { type: 'final', session: 's1', target, seq, sendWall, outcome: 'on_time', rttMs: 20, replyWall: sendWall + 0.02 });
      });
      if ((t - start) % 2 === 0) collector.evaluate();
      if ((t - start) % 10 === 0) collector.writeMinutes();
    }
    clock.now = until;
  };
  return { clock, store, collector, advance };
}

// What Home Base does: tar the storage path, and later delete it and extract the archive in its place.
function homeBaseBackup(dir) {
  const archive = path.join(dir, 'backup.tgz');
  execFileSync('tar', ['-C', dir, '-czf', archive, 'history']);
  return archive;
}
function homeBaseRestore(dir, archive) {
  fs.rmSync(path.join(dir, 'history'), { recursive: true, force: true });
  execFileSync('tar', ['-C', dir, '-xzf', archive]);
}

const outage = (from, to) => (target, t) => INTERNET.includes(target) && t >= from && t < to;

test('a snapshot: built outside history/, complete, with unchanged files hard-linked; two kept', async () => {
  const dir = tmp();
  const { clock, store, collector, advance } = await running(dir, T0);
  advance(T0 + 400, outage(T0 + 100, T0 + 110));
  await store.flush();
  const publisher = createPublisher({ store, config: CONFIG, now: () => clock.now });
  const first = await publisher.publish();
  const snaps = publisher.snapshots();
  assert.equal(snaps.length, 1);
  assert.ok(fs.existsSync(path.join(snaps[0].dir, 'COMPLETE')));
  const manifest = JSON.parse(fs.readFileSync(path.join(snaps[0].dir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.watermark, clock.now);
  assert.ok(manifest.files['incidents.ndjson']);
  assert.ok(Object.keys(manifest.files).some((f) => f.startsWith('minutes/')));
  assert.equal(first.linked, 0);
  assert.deepEqual(fs.readdirSync(store.paths.liveDir).filter((n) => n.startsWith('.staging-')), [], 'staging is gone');

  // Pretend a closed day's file: it doesn't change between publishes, so the next snapshot links it.
  const closed = path.join(store.paths.liveDir, 'hours', '2027-01.ndjson.gz');
  fs.mkdirSync(path.dirname(closed), { recursive: true });
  fs.writeFileSync(closed, 'x');
  clock.now += 1;
  await publisher.publish();
  advance(clock.now + 30);
  clock.now += 1;
  const third = await publisher.publish();
  assert.ok(third.linked >= 1);
  const [a, b] = publisher.snapshots();
  assert.equal(publisher.snapshots().length, 2, 'older snapshots are deleted');
  const ino = (s) => fs.statSync(path.join(s.dir, 'hours', '2027-01.ndjson.gz')).ino;
  assert.equal(ino(a), ino(b), 'the unchanged file is one file, linked');
  const trash = () => fs.readdirSync(store.paths.liveDir).filter((n) => n.startsWith('.trash-'));
  assert.equal(trash().length, 1, 'the retired snapshot waits in live/ (a backup may still be reading it)');
  clock.now += 1;
  await publisher.publish();
  assert.equal(trash().length, 1, 'the earlier one is gone at the next publish; the newly retired one waits');
  assert.equal(publisher.snapshots().length, 2);
  await collector.stop();
});

test('detection: our own snapshot is ok; an interrupted publish is recovered; leftover staging is removed', async () => {
  const dir = tmp();
  const { clock, store, collector, advance } = await running(dir, T0);
  advance(T0 + 60);
  const publisher = createPublisher({ store, config: CONFIG, now: () => clock.now });
  assert.equal(publisher.detect().state, 'none');
  await publisher.publish();
  assert.equal(publisher.detect().state, 'ok');
  // Interrupted between the rename (step 4) and recording the fingerprint (step 5).
  const stateFile = path.join(store.paths.liveDir, 'publish.json');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  fs.writeFileSync(stateFile, JSON.stringify({ intent: state.published, published: 'snap-older' }));
  fs.mkdirSync(path.join(store.paths.liveDir, '.staging-snap-x'));
  const detected = publisher.detect();
  assert.deepEqual([detected.state, detected.recovered], ['ok', true]);
  assert.equal(publisher.detect().state, 'ok', 'and recorded');
  assert.equal(fs.existsSync(path.join(store.paths.liveDir, '.staging-snap-x')), false);
  await collector.stop();
});

test('a Home Base restore is detected even when the snapshot has the same id as the current one', async () => {
  const dir = tmp();
  const { clock, store, collector, advance } = await running(dir, T0);
  advance(T0 + 60);
  const publisher = createPublisher({ store, config: CONFIG, now: () => clock.now });
  await publisher.publish();
  const archive = homeBaseBackup(dir);
  homeBaseRestore(dir, archive);
  const detected = publisher.detect();
  assert.equal(detected.state, 'restored');
  assert.equal(detected.snapshot.id, publisher.snapshots()[0].id);
  await collector.stop();
});

test('backup LAN pins can become the active targets on the same boot as a restore', async () => {
  const dir = tmp();
  const store = createStore({ dir, timezone: 'UTC', flushMs: 0, syncMs: 0 });
  const file = path.join(store.paths.liveDir, 'settings.json');
  const settings = createSettings({ file, defaults: DEFAULT_SETTINGS, statusDefaults: STATUS_DEFAULTS });
  const env = { LAN_GATEWAY: '10.0.0.1', HOME_SERVER_LAN: '10.0.0.2' };
  const saved = { gateway: '192.168.50.1', homeServer: '192.168.50.20' };
  settings.update({ lanPins: saved });
  const publisher = createPublisher({ store, config: CONFIG, now: () => T0 });
  await publisher.publish();
  const archive = homeBaseBackup(dir);
  settings.update({ lanPins: { gateway: '192.168.51.1', homeServer: '192.168.51.20' } });
  assert.equal(startupLanTargets(settings, env).gatewayAddress, '192.168.51.1');
  homeBaseRestore(dir, archive);
  const detected = publisher.detect();
  assert.equal(detected.state, 'restored');
  let active;
  await publisher.restore(detected.snapshot, DEFAULT_SETTINGS, {
    onAdopt: () => {
      assert.equal(publisher.lastRestore().state, 'rebuilding');
      settings.reload();
      active = startupLanTargets(settings, env);
    },
  });
  assert.equal(active.targets.find((t) => t.label === 'lan-gateway').address, saved.gateway);
  const homeServer = homeServerLan(active.gatewayAddress, active.targetEnv, {});
  assert.equal(homeServer, saved.homeServer);
  const diagnostics = describeLanTargets(settings.lanPins(), active.pins, { gateway: active.gatewayAddress, homeServer }, env);
  assert.equal(diagnostics.gateway.restartRequired, false);
  assert.equal(diagnostics.homeServer.restartRequired, false);
  await store.close();
});

test('restoring an older backup: the snapshot becomes live/, everything after it is rebuilt from raw/, once', async () => {
  const dir = tmp();
  let { clock, store, collector, advance } = await running(dir, T0);
  advance(T0 + 400, outage(T0 + 100, T0 + 110));
  const publisher = createPublisher({ store, config: CONFIG, now: () => clock.now });
  await publisher.publish();
  const watermark = clock.now;
  const archive = homeBaseBackup(dir);
  store.appendJournal({ event: 'note-like', id: 'after-watermark' });
  store.appendRaw({ type: 'clock_jump', wall: T0 + 450, deltaS: 5, reason: 'during_run' });
  collector.record({ type: 'wan_load', from: T0 + 490, wall: T0 + 495, upMbps: 19, downMbps: 0, upPct: 95, downPct: 0 });
  collector.record({ type: 'wan_load', from: T0 + 495, wall: T0 + 500, upMbps: 2, downMbps: 0, upPct: 10, downPct: 0 });
  collector.record({ type: 'wan_load', from: T0 + 505, wall: T0 + 510, upMbps: 18, downMbps: 0, upPct: 90, downPct: 0 });
  advance(T0 + 1000, outage(T0 + 500, T0 + 520));
  await publisher.publish();
  await collector.stop();
  const liveLoad = store.readMinutes(store.dayOf(T0)).find((m) => m.t === T0 + 480).load;
  assert.equal(liveLoad.highS, 5);
  assert.equal(liveLoad.unclassifiedBadS, 5);
  const before = store.readJournal().filter((e) => e.event === 'finalized').length;
  assert.equal(before, 2);

  // Home Base stops the app, restores the older backup, starts it again.
  homeBaseRestore(dir, archive);
  clock = { now: T0 + 1100 };
  store = createStore({ dir, timezone: 'UTC', node: 'n1', flushMs: 0, syncMs: 0 });
  const after = createPublisher({ store, config: CONFIG, now: () => clock.now });
  const detected = after.detect();
  assert.equal(detected.state, 'restored');
  const rebuilt = await after.restore(detected.snapshot, DEFAULT_SETTINGS);
  assert.equal(rebuilt.watermark, watermark);
  assert.equal(rebuilt.incidents, 1, 'the outage after the watermark is rebuilt from raw/');
  assert.ok(rebuilt.minutes >= 5);

  const journal = store.readJournal();
  assert.ok(!journal.some((e) => e.id === 'after-watermark'), 'what live/ had after the watermark is discarded');
  const finals = journal.filter((e) => e.event === 'finalized');
  assert.equal(finals.length, 2);
  assert.equal(finals.filter((e) => e.rebuilt).length, 1);
  assert.ok(finals.find((e) => e.rebuilt).incident.start >= watermark);
  assert.equal(finals.find((e) => e.rebuilt).incident.wanLoad.during.upPct, 90);
  assert.deepEqual(store.readMinutes(store.dayOf(T0)).find((m) => m.t === T0 + 480).load, liveLoad);
  assert.equal(journal.filter((e) => e.event === 'clip_job').length, 2);
  assert.equal(after.lastRestore().state, 'done');
  await store.flush();
  assert.ok(store.readEvents().some((e) => e.type === 'clock_jump' && e.wall === T0 + 450), 'events after the watermark are put back');
  const ts = store.readMinutes(store.dayOf(T0)).map((m) => m.t);
  for (let i = 1; i < ts.length; i += 1) assert.equal(ts[i] - ts[i - 1], 60, `no gap in the minutes at ${ts[i - 1] - T0}`);
  assert.ok(ts[ts.length - 1] > watermark, 'minutes continue past the watermark');
  assert.equal(after.detect().state, 'ok', 'detected once');

  // The collector then starts normally on top of it, without reporting either incident again.
  const probe = fakeProbe();
  collector = createCollector({ store, probe, config: CONFIG, now: () => clock.now, timers: noTimers });
  await collector.start();
  collector.evaluate();
  await collector.stop();
  assert.equal(store.readJournal().filter((e) => e.event === 'open').length, 2);
});

test('a crash in the middle of a restore redoes it on the next start', async () => {
  const dir = tmp();
  const { clock, store, collector, advance } = await running(dir, T0);
  advance(T0 + 120);
  const publisher = createPublisher({ store, config: CONFIG, now: () => clock.now });
  await publisher.publish();
  await collector.stop();
  const [snap] = publisher.snapshots();
  fs.writeFileSync(path.join(store.paths.liveDir, 'restore.json'), JSON.stringify({ state: 'rebuilding', snapshot: snap.id }));
  const detected = publisher.detect();
  assert.deepEqual([detected.state, detected.resumed], ['restored', true]);
});

test('publishing refuses to build on a history/ replaced under the running app', async () => {
  const dir = tmp();
  const { clock, store, collector, advance } = await running(dir, T0);
  advance(T0 + 60);
  const publisher = createPublisher({ store, config: CONFIG, now: () => clock.now });
  await publisher.publish();
  homeBaseRestore(dir, homeBaseBackup(dir));
  await assert.rejects(publisher.publish(), /history\/ changed while Home Watch was running/);
  assert.equal(publisher.detect().state, 'restored', 'the next start still sees it');
  await collector.stop();
});

test('a chmod of history/ (a Home Base repair) is not a restore, where the filesystem records birth times', async (t) => {
  const dir = tmp();
  const { clock, store, collector, advance } = await running(dir, T0);
  advance(T0 + 60);
  const publisher = createPublisher({ store, config: CONFIG, now: () => clock.now });
  await publisher.publish();
  const [snap] = publisher.snapshots();
  if (!publisher.fingerprint(snap.dir).birthNs) { t.skip('no birth times on this filesystem'); await collector.stop(); return; }
  fs.chmodSync(snap.dir, 0o750);
  assert.equal(publisher.detect().state, 'ok');
  await collector.stop();
});

test('the rebuild follows an outage across chunks until it ends: one incident, not dropped', async () => {
  const dir = tmp();
  let store = createStore({ dir, timezone: 'UTC', node: 'n1', flushMs: 0, syncMs: 0 });
  const W = T0;
  const publisher = createPublisher({ store, config: CONFIG, now: () => W, rebuildChunkS: 1800 });
  await publisher.publish();
  const archive = homeBaseBackup(dir);
  // 2.5 hours of raw after the watermark, with a 70-minute outage starting 10 minutes in.
  for (let t = W; t < W + 9000; t += 1) {
    ['lan-gateway', ...INTERNET].forEach((target, ti) => {
      const sendWall = t + ti * 0.05;
      const seq = t - W + 1;
      const down = INTERNET.includes(target) && t >= W + 600 && t < W + 4800;
      store.appendRaw({ type: 'sent', session: 's1', target, seq, sendWall, ok: true });
      store.appendRaw(down ? { type: 'final', session: 's1', target, seq, sendWall, outcome: 'lost' }
        : { type: 'final', session: 's1', target, seq, sendWall, outcome: 'on_time', rttMs: 20, replyWall: sendWall + 0.02 });
    });
  }
  await store.close();
  homeBaseRestore(dir, archive);
  store = createStore({ dir, timezone: 'UTC', node: 'n1', flushMs: 0, syncMs: 0 });
  const after = createPublisher({ store, config: CONFIG, now: () => W + 9000, rebuildChunkS: 1800 });
  const detected = after.detect();
  // The rebuild yields to the event loop (the health check must keep answering during a long one).
  let finished = false;
  let ranMeanwhile = false;
  setImmediate(() => { if (!finished) ranMeanwhile = true; });
  const rebuilt = await after.restore(detected.snapshot, DEFAULT_SETTINGS);
  finished = true;
  assert.equal(ranMeanwhile, true, 'other work ran while the rebuild was going');
  assert.equal(rebuilt.incidents, 1);
  const fin = store.readJournal().find((e) => e.event === 'finalized');
  assert.ok(fin.incident.spanS > 4000 && fin.incident.spanS < 4300, `span ${fin.incident.spanS}`);
  await store.close();
});

test('a restore taken during a long outage never counts the outage twice', async () => {
  const dir = tmp();
  // Down from T0 + 100 for 90 minutes; the snapshot is taken an hour in, while it is open.
  const down = outage(T0 + 100, T0 + 100 + 5400);
  let { clock, store, collector, advance } = await running(dir, T0);
  advance(T0 + 100 + 3600, down);
  const publisher = createPublisher({ store, config: CONFIG, now: () => clock.now });
  await publisher.publish();
  const archive = homeBaseBackup(dir);
  advance(T0 + 100 + 5400 + 600, down);
  await collector.stop();

  homeBaseRestore(dir, archive);
  clock = { now: T0 + 100 + 5400 + 700 };
  store = createStore({ dir, timezone: 'UTC', node: 'n1', flushMs: 0, syncMs: 0 });
  const after = createPublisher({ store, config: CONFIG, now: () => clock.now });
  const rebuilt = await after.restore(after.detect().snapshot, DEFAULT_SETTINGS);
  await store.flush();
  const journal = store.readJournal();
  assert.ok(journal.some((e) => e.event === 'closed_at_restore'), 'the open outage is closed at the watermark');
  const rebuiltOpens = journal.filter((e) => e.event === 'open' && e.rebuilt);
  for (const e of rebuiltOpens) assert.ok(e.incident.start >= clock.now - 5400 - 700 + 3600 - 1, `rebuilt incident at ${e.incident.start - T0}`);
  assert.ok(rebuilt.incidents <= 1, 'at most the part after the watermark, as its own incident');
  await store.close();
});

test('truncating an open incident at a restore watermark retains only its lead-in', async () => {
  const dir = tmp();
  const opts = { dir, timezone: 'UTC', flushMs: 0, syncMs: 0 };
  let store = createStore(opts);
  const before = { upMbps: 17, downMbps: 2, upPct: 85, downPct: 2, knownS: 5 };
  store.appendJournal({ event: 'open', id: 'truncated', at: T0 - 20, incident: {
    type: 'internet', start: T0 - 30, end: T0 + 1, wanLoad: { before, during: { ...before, upMbps: 12 } },
  } });
  const publisher = createPublisher({ store, config: CONFIG, now: () => T0 });
  await publisher.publish();
  await store.close();
  homeBaseRestore(dir, homeBaseBackup(dir));
  store = createStore(opts);
  const later = createPublisher({ store, config: CONFIG, now: () => T0 + 60 });
  await later.restore(later.detect().snapshot, DEFAULT_SETTINGS);
  const closed = store.readJournal().find((e) => e.event === 'closed_at_restore');
  assert.equal(closed.incident.end, T0);
  assert.deepEqual(closed.incident.wanLoad, { before, during: null });
  await store.close();
});
