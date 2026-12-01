'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const { accessPointFor, judge, mergeProbeMinutes, roomsView, signalWord } = require('../lib/rooms');
const { bucketOf } = require('../lib/summary');
const { createServer } = require('../server');

const T = 1_800_000_000; // a minute boundary
const NOW = T + 15 * 60;
const INTERVALS = { homeServer: 0.2, lanGateway: 1, internet: 1, wifi: 60 };

// A clean minute to the home server: 300 slots at 0.2 s, all answered at ~5 ms, steady.
function minute(i, { device = 'aaaaaaaaaaaa', target = 'home-server', epoch = 1, ...over } = {}) {
  const slot0 = i * 300;
  return { device, target, t: T + i * 60, probeT: T + i * 60, epoch, scheduled: 300, answered: 300, timedOut: 0, missed: 0, notMeasuring: 0,
    minRtt: 4, maxRtt: 9, hist: { [bucketOf(5)]: 300 }, jitterSum: 299, jitterPairs: 299, spikes: 0,
    lossRunMax: 0, lossRunStart: 0, lossRunEnd: 0,
    first: { slot: slot0, outcome: 'answered', rttMs: 5 }, last: { slot: slot0 + 299, outcome: 'answered', rttMs: 5 }, ...over };
}
const fifteen = (opts) => Array.from({ length: 15 }, (_, i) => minute(i, opts));

function layout({ devices, rooms = [{ id: 'r1', name: 'Upstairs' }], accessPoints = [] } = {}) {
  return { revision: 'x', rooms, accessPoints,
    devices: devices || [{ id: 'aaaaaaaaaaaa', name: 'Mac mini', kind: 'room', platform: 'macos', homeRoomId: 'r1', status: 'active' }] };
}
const heard = (extra = {}) => () => ({ state: 'home', lastHeard: NOW - 30, wifi: null, ...extra });
const steady = { impaired: [], known: [[T - 600, NOW]] };
const view = (over = {}) => roomsView({ layout: layout(), minutes: fifteen(), live: heard(), internet: steady, now: NOW, intervalsS: INTERVALS, spikeMs: 100, ...over });

test('minutes merge exactly: jitter pairs and loss runs join across a boundary only between consecutive slots', () => {
  const a = minute(0, { lossRunEnd: 3, last: { slot: 299, outcome: 'timed_out' }, timedOut: 3, answered: 297 });
  const b = minute(1, { lossRunStart: 4, timedOut: 4, answered: 296, first: { slot: 300, outcome: 'timed_out' } });
  assert.equal(mergeProbeMinutes([b, a]).lossRunMax, 7); // order doesn't matter
  // Not consecutive (a skipped slot between them): two runs, not one.
  assert.equal(mergeProbeMinutes([a, { ...b, first: { slot: 301, outcome: 'timed_out' } }]).lossRunMax, 4);
  // Another epoch (a clock step between them): never joined.
  assert.equal(mergeProbeMinutes([a, { ...b, epoch: 2 }]).lossRunMax, 4);
  // A whole minute of timeouts carries the run through.
  const all = minute(1, { answered: 0, timedOut: 300, hist: {}, jitterSum: 0, jitterPairs: 0, lossRunMax: 300, lossRunStart: 300, lossRunEnd: 300,
    first: { slot: 300, outcome: 'timed_out' }, last: { slot: 599, outcome: 'timed_out' } });
  const c = minute(2, { lossRunStart: 2, first: { slot: 600, outcome: 'timed_out' } });
  assert.equal(mergeProbeMinutes([a, all, c]).lossRunMax, 305);

  // Jitter: the boundary pair is added when both sides answered.
  const x = minute(0, { last: { slot: 299, outcome: 'answered', rttMs: 5 } });
  const y = minute(1, { first: { slot: 300, outcome: 'answered', rttMs: 25 } });
  const m = mergeProbeMinutes([x, y]);
  assert.equal(m.jitterPairs, 599);
  assert.equal(m.jitterSum, 618);
  assert.equal(mergeProbeMinutes([x, { ...y, first: { slot: 300, outcome: 'timed_out' } }]).jitterPairs, 598);
});

test('judge: clean is no gap, spikes and loss under 2%, jitter under 10 ms', () => {
  const ok = judge(mergeProbeMinutes(fifteen()), 0.2);
  assert.equal(ok.clean, true);
  assert.equal(ok.jitterMs, 1);
  assert.ok(ok.medianMs >= 5 && ok.medianMs < 7, `median ${ok.medianMs}`);
  // A 1 s gap: five consecutive timeouts at 0.2 s.
  assert.equal(judge(mergeProbeMinutes([minute(0, { lossRunMax: 5, timedOut: 5, answered: 295 })]), 0.2).clean, false);
  assert.equal(judge(mergeProbeMinutes([minute(0, { lossRunMax: 4, timedOut: 4, answered: 296 })]), 0.2).clean, true);
  // Spikes: 6 of 300 is 2%.
  assert.equal(judge(mergeProbeMinutes([minute(0, { spikes: 5 })]), 0.2).clean, true);
  assert.equal(judge(mergeProbeMinutes([minute(0, { spikes: 6 })]), 0.2).clean, false);
  // Jitter of 10 ms.
  assert.equal(judge(mergeProbeMinutes([minute(0, { jitterSum: 2990 })]), 0.2).clean, false);
  // Nothing measured: no verdict.
  assert.equal(judge(mergeProbeMinutes([]), 0.2), null);
});

test('room status words', () => {
  const status = (over) => view(over).rooms[0].status;
  assert.equal(status(), 'smooth');
  const spiky = fifteen({ spikes: 30 });
  assert.equal(status({ minutes: spiky }), 'spiky');
  const stall = { impaired: [[NOW - 100, NOW - 60]], known: steady.known };
  assert.equal(status({ internet: stall }), 'internet');
  assert.equal(status({ internet: stall, minutes: spiky }), 'spiky_internet');
  // A stall before the window doesn't count.
  assert.equal(status({ internet: { impaired: [[T - 300, T - 200]], known: steady.known } }), 'smooth');
  // Quiet: last heard over 5 minutes ago, or away from home, or no device has measured anything.
  assert.equal(status({ live: heard({ lastHeard: NOW - 301 }) }), 'quiet');
  assert.equal(status({ live: heard({ state: 'away' }) }), 'quiet');
  assert.equal(status({ live: heard({ state: 'new_router' }) }), 'quiet');
  // "unknown" is a few seconds of re-checking after a network change: it still counts, with its minutes.
  assert.equal(status({ live: heard({ state: 'unknown' }), minutes: fifteen({ spikes: 30 }) }), 'spiky');
  assert.equal(status({ live: () => null }), 'quiet');
  assert.equal(status({ minutes: [] }), 'quiet');
  // A room with no probe.
  assert.equal(view({ layout: layout({ devices: [] }) }).rooms[0].status, 'empty');
  // No analysis yet: the internet half is unknown, not impaired.
  const v = view({ internet: null });
  assert.equal(v.internet, null);
  assert.equal(v.rooms[0].status, 'smooth');
});

test('a room adds its devices; one spiky device makes it spiky; devices elsewhere are placed', () => {
  const devices = [
    { id: 'aaaaaaaaaaaa', name: 'Mac mini', kind: 'room', homeRoomId: 'r1', status: 'active' },
    { id: 'bbbbbbbbbbbb', name: 'MacBook Air', kind: 'room', homeRoomId: 'r1', status: 'active' },
    { id: 'cccccccccccc', name: 'Old one', kind: 'room', homeRoomId: 'r1', status: 'removed' },
    { id: 'dddddddddddd', name: 'Nowhere', kind: 'room', homeRoomId: null, status: 'active' },
    { id: 'eeeeeeeeeeee', name: 'Erebor', kind: 'monitor', homeRoomId: 'r1', status: 'active' },
  ];
  const minutes = [...fifteen(), ...fifteen({ device: 'bbbbbbbbbbbb', spikes: 30 })];
  const v = view({ layout: layout({ devices }), minutes });
  const [room, unplaced] = v.rooms;
  assert.deepEqual(room.devices.map((d) => d.name), ['Mac mini', 'MacBook Air']);
  assert.equal(room.status, 'spiky');
  assert.equal(room.house.sends, 9000);
  assert.equal(room.house.spikes, 450);
  assert.deepEqual(room.devices.map((d) => d.house.clean), [true, false]);
  assert.equal(unplaced.id, null);
  assert.deepEqual(unplaced.devices.map((d) => d.name), ['Nowhere']);
  assert.equal(unplaced.status, 'quiet');
  assert.equal('merged' in room.devices[0], false);
});

test('signal words and the access point a reading is near', () => {
  assert.equal(signalWord(-55), 'Strong');
  assert.equal(signalWord(-60), 'Strong');
  assert.equal(signalWord(-65), 'Fair');
  assert.equal(signalWord(-71), 'Weak');
  assert.equal(signalWord(null), null);
  const aps = [
    { id: 'a1', name: 'Hallway mesh', bssids: ['02:00:5e:10:00:01'], channels: [{ channel: 149, band: '5' }] },
    { id: 'a2', name: 'Office mesh', bssids: [], channels: [{ channel: 36, band: '5' }, { channel: 6, band: '2.4' }] },
    { id: 'a3', name: 'Garage', bssids: [], channels: [{ channel: 6, band: '2.4' }] },
  ];
  assert.equal(accessPointFor({ link: 'wifi', channel: 149, band: '5', bssid: null }, aps).name, 'Hallway mesh');
  assert.equal(accessPointFor({ link: 'wifi', channel: 36, band: '5', bssid: '02:00:5e:10:00:01' }, aps).name, 'Hallway mesh');
  assert.equal(accessPointFor({ link: 'wifi', channel: 6, band: '2.4' }, aps), null); // two share it: unknown
  assert.equal(accessPointFor({ link: 'wifi', channel: 149, band: null }, aps), null); // no band: channels repeat across bands
  assert.equal(accessPointFor({ link: 'wired' }, aps), null);

  const v = view({ layout: layout({ accessPoints: aps }), live: heard({ wifi: { t: NOW - 20, link: 'wifi', channel: 149, band: '5', rssiDbm: -66, bssid: null } }) });
  const d = v.rooms[0].devices[0];
  assert.deepEqual([d.link, d.band, d.signal, d.accessPoint], ['wifi', '5', 'Fair', 'Hallway mesh']);
  // Nothing the page doesn't show: no channel, signal level, radio id or address.
  for (const key of ['channel', 'rssiDbm', 'bssid', 'wifi']) assert.equal(key in d, false, key);
  // A device away from home shows no reading at all.
  const away = view({ layout: layout({ accessPoints: aps }), live: heard({ state: 'away', wifi: { t: NOW - 20, link: 'wifi', channel: 149, band: '5', rssiDbm: -50 } }) });
  assert.deepEqual([away.rooms[0].devices[0].signal, away.rooms[0].devices[0].accessPoint], [null, null]);
  // A stale reading says nothing.
  const old = view({ layout: layout({ accessPoints: aps }), live: heard({ wifi: { t: NOW - 600, link: 'wifi', channel: 149, band: '5', rssiDbm: -50 } }) });
  assert.equal(old.rooms[0].devices[0].signal, null);
});

test('GET api/rooms answers readers, and says when a restore is running', async () => {
  const state = { restoring: false };
  const probes = { rooms: () => ({ windowS: 900, rooms: [{ id: 'r1', name: 'Upstairs', status: 'smooth', devices: [] }] }) };
  const server = createServer({ probe: { health: () => ({ alive: true }) }, state, probes });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const get = () => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path: '/api/rooms' }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    }).on('error', reject);
  });
  try {
    const ok = await get();
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ready, true);
    assert.equal(ok.body.rooms[0].status, 'smooth');
    state.restoring = true;
    assert.deepEqual((await get()).body, { ready: false, restoring: true });
  } finally { server.close(); }
});

test('a device is placed in the room of the access point it is near, else its home room', () => {
  const rooms = [{ id: 'r1', name: 'Upstairs' }, { id: 'r2', name: 'Main floor' }];
  const aps = [{ id: 'a1', name: 'Main floor mesh', roomId: 'r2', bssids: [], channels: [{ channel: 36, band: '5' }] },
    { id: 'a2', name: 'Loose', roomId: null, bssids: [], channels: [{ channel: 149, band: '5' }] }];
  const near = (channel) => heard({ wifi: { t: NOW - 20, link: 'wifi', channel, band: '5', rssiDbm: -55 } });
  const moved = view({ layout: layout({ rooms, accessPoints: aps }), live: near(36) });
  assert.deepEqual(moved.rooms.map((r) => [r.name, r.status, r.devices.map((d) => d.name)]),
    [['Upstairs', 'empty', []], ['Main floor', 'smooth', ['Mac mini']]]);
  assert.equal(moved.rooms[1].devices[0].usuallyIn, 'Upstairs');
  // An access point with no room, or none matched: its home room.
  const home = view({ layout: layout({ rooms, accessPoints: aps }), live: near(149) });
  assert.deepEqual(home.rooms[0].devices.map((d) => [d.name, d.accessPoint, d.usuallyIn]), [['Mac mini', 'Loose', null]]);
});

test('merging tolerates minutes without edge slots and in any order', () => {
  const a = minute(0, { first: undefined, last: undefined, lossRunEnd: 3 });
  const b = minute(1, { first: undefined, lossRunStart: 4 });
  const m = mergeProbeMinutes([b, a]);
  assert.equal(m.lossRunMax, 4); // no slots: never joined
  assert.equal(m.jitterPairs, 598);
  // Order is by the probe's own minute within an epoch, whatever the slot numbers say.
  const late = minute(1, { first: { slot: 5, outcome: 'timed_out' }, lossRunStart: 2 });
  const early = minute(0, { last: { slot: 4, outcome: 'timed_out' }, lossRunEnd: 2 });
  assert.equal(mergeProbeMinutes([late, early]).lossRunMax, 4);
});
