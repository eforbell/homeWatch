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
const { createStore } = require('../lib/store');

const T0 = Date.UTC(2027, 0, 15, 12) / 1000;
const INTERNET = ['1.1.1.1', '8.8.8.8', '9.9.9.9'];
const CONFIG = { node: 'n1', targets: { gateway: 'lan-gateway', internet: INTERNET }, settings: DEFAULT_SETTINGS };
const noTimers = { setInterval: () => 0, clearInterval: () => {} };
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'hw-publish-'));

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

test('restoring an older backup: the snapshot becomes live/, everything after it is rebuilt from raw/, once', async () => {
  const dir = tmp();
  let { clock, store, collector, advance } = await running(dir, T0);
  advance(T0 + 400, outage(T0 + 100, T0 + 110));
  const publisher = createPublisher({ store, config: CONFIG, now: () => clock.now });
  await publisher.publish();
  const watermark = clock.now;
  const archive = homeBaseBackup(dir);
  store.appendJournal({ event: 'note-like', id: 'after-watermark' });
  advance(T0 + 1000, outage(T0 + 500, T0 + 520));
  await publisher.publish();
  await collector.stop();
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
  assert.equal(journal.filter((e) => e.event === 'clip_job').length, 2);
  assert.equal(after.lastRestore().state, 'done');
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
