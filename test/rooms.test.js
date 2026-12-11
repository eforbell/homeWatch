'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const { accessPointFor, internetFrom, judge, mergeProbeMinutes, roomHistory, roomsView, signalWord } = require('../lib/rooms');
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
  // Quiet: last heard over 5 minutes ago, or away from home.
  assert.equal(status({ live: heard({ lastHeard: NOW - 301 }) }), 'quiet');
  assert.equal(status({ live: heard({ state: 'away' }) }), 'quiet');
  assert.equal(status({ live: heard({ state: 'new_router' }) }), 'quiet');
  // "unknown" is a few seconds of re-checking after a network change: it still counts, with its minutes.
  assert.equal(status({ live: heard({ state: 'unknown' }), minutes: fifteen({ spikes: 30 }) }), 'spiky');
  assert.equal(status({ live: () => null }), 'quiet');
  // Reporting with no readings of the house (Home Watch has no LAN address to give it): not offline, nothing to judge.
  assert.equal(status({ minutes: [] }), 'few');
  assert.equal(status({ minutes: [], live: heard({ lastHeard: NOW - 301 }) }), 'quiet');
  assert.equal(view().homeServerKnown, true);
  assert.equal(view({ homeServerKnown: false }).homeServerKnown, false);
  // Under 5 minutes measured in the window (a Mac waking for its mail, or going to sleep): too little to judge,
  // however laggy those few minutes were.
  const brief = fifteen({ spikes: 30 }).slice(-4);
  assert.equal(status({ minutes: brief }), 'few');
  assert.equal(status({ minutes: fifteen({ spikes: 30 }).slice(-5) }), 'spiky', 'five minutes is enough');
  assert.equal(view().minMinutes, 5);
  // Too little to say the connection was steady, even while the internet stalled (the page adds the stall).
  assert.equal(status({ minutes: brief, internet: { impaired: [[NOW - 100, NOW - 60]], known: steady.known } }), 'few');
  // A room with no probe.
  assert.equal(view({ layout: layout({ devices: [] }) }).rooms[0].status, 'empty');
  // No analysis yet: the internet half is unknown, not impaired.
  const v = view({ internet: null });
  assert.equal(v.internet, null);
  assert.equal(v.rooms[0].status, 'smooth');
});

test('a probe with too little data neither makes a room laggy nor counts in its totals', () => {
  const devices = [{ id: 'aaaaaaaaaaaa', name: 'Mac mini', kind: 'room', platform: 'macos', homeRoomId: 'r1', status: 'active' },
    { id: 'bbbbbbbbbbbb', name: 'MacBook Air', kind: 'room', platform: 'macos', homeRoomId: 'r1', status: 'active' }];
  const v = view({ layout: layout({ devices }), minutes: [...fifteen(), ...fifteen({ device: 'bbbbbbbbbbbb', spikes: 30 }).slice(-2)] });
  assert.equal(v.rooms[0].status, 'smooth');
  assert.equal(v.rooms[0].house.minutes, 15, 'the brief probe is left out of the room\'s totals');
  assert.equal(v.rooms[0].devices[1].house.minutes, 2, 'its own numbers are still shown');
  // The same when the brief one is a visitor from another room (placed here by its access point).
  const rooms = [{ id: 'r1', name: 'Upstairs' }, { id: 'r2', name: 'Main floor' }];
  const aps = [{ id: 'a1', name: 'Hallway mesh', roomId: 'r1', bssids: [], channels: [{ channel: 149, band: '5' }] }];
  const visitor = [devices[0], { ...devices[1], homeRoomId: 'r2' }];
  const live = (id) => ({ state: 'home', lastHeard: NOW - 30, wifi: id === 'bbbbbbbbbbbb' ? { t: NOW - 20, link: 'wifi', channel: 149, band: '5' } : null });
  const w = view({ layout: layout({ devices: visitor, rooms, accessPoints: aps }), live, minutes: [...fifteen(), ...fifteen({ device: 'bbbbbbbbbbbb', spikes: 30 }).slice(-2)] });
  assert.deepEqual([w.rooms[0].status, w.rooms[0].devices.map((d) => d.name)], ['smooth', ['Mac mini', 'MacBook Air']]);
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
  assert.equal(unplaced.status, 'few'); // reporting, nothing measured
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
  // The room it usually lives in says where it is, instead of "no probe yet".
  assert.deepEqual(moved.rooms[0].elsewhere, [{ name: 'Mac mini', room: 'Main floor' }]);
  assert.deepEqual(moved.rooms[1].elsewhere, []);
  // Whether a room has a history to show: a probe lives there, wherever it is now.
  assert.deepEqual(moved.rooms.map((r) => r.homed), [1, 0]);
  assert.equal('homeRoomId' in moved.rooms[1].devices[0], false);
  // Re-checking the network (state unknown): no channel match, so its home room.
  const unsure = view({ layout: layout({ rooms, accessPoints: aps }), live: heard({ state: 'unknown', wifi: { t: NOW - 20, link: 'wifi', channel: 36, band: '5' } }) });
  assert.deepEqual(unsure.rooms[0].devices.map((d) => [d.name, d.accessPoint]), [['Mac mini', null]]);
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

test('the house internet for the rooms: impaired time inside internet incidents only, an open one to now', () => {
  assert.equal(internetFrom(null), null);
  const result = { from: T, now: T + 600, quorum: { impaired: [[T + 10, T + 14], [T + 100, T + 200]], unknown: [[T + 500, T + 520]] },
    incidents: [{ type: 'internet', start: T + 90, closedAt: null }, { type: 'lan', start: T, closedAt: T + 20 }] };
  const got = internetFrom(result);
  assert.deepEqual(got.impaired, [[T + 100, T + 200]], 'the 4 s blip outside an incident marks nothing');
  assert.deepEqual(got.known, [[T, T + 500], [T + 520, T + 600]]);
});

test("a room's history: each device's bins here or elsewhere, its access-point changes, names only", () => {
  const rooms = [{ id: 'r1', name: 'Upstairs' }, { id: 'r2', name: 'Main floor' }];
  const aps = [{ id: 'a1', name: 'Hallway mesh', roomId: 'r1', bssids: ['02:00:5e:10:00:01'], channels: [{ channel: 149, band: '5' }] },
    { id: 'a2', name: 'Kitchen mesh', roomId: 'r2', bssids: [], channels: [{ channel: 36, band: '5' }] }];
  const devices = [
    { id: 'aaaaaaaaaaaa', name: 'MacBook Air', kind: 'room', platform: 'macos', homeRoomId: 'r1', status: 'active' },
    { id: 'bbbbbbbbbbbb', name: 'Mac mini', kind: 'room', platform: 'macos', homeRoomId: 'r2', status: 'active' },
    { id: 'cccccccccccc', name: 'Old PC', kind: 'room', platform: 'windows', homeRoomId: 'r1', status: 'removed' },
  ];
  // The laptop: 20 minutes upstairs (by radio id), then carried to the kitchen (by channel) for 10.
  const air = Array.from({ length: 30 }, (_, i) => minute(i, { spikes: i === 3 ? 30 : 0 }));
  const mini = Array.from({ length: 30 }, (_, i) => minute(i, { device: 'bbbbbbbbbbbb' }));
  const wifiAt = (i, w) => ({ t: T + i * 60 + 62, state: 'home', wifi: { link: 'wifi', band: '5', rssiDbm: -60, bssid: null, channel: null, ...w } });
  const readings = new Map([
    ['aaaaaaaaaaaa', [...Array.from({ length: 20 }, (_, i) => wifiAt(i, { bssid: '02:00:5e:10:00:01', channel: 149 })),
      ...Array.from({ length: 10 }, (_, i) => wifiAt(20 + i, { channel: 36 }))]],
    ['bbbbbbbbbbbb', [{ t: T + 62, state: 'home', wifi: { link: 'wired' } }]],
  ]);
  const args = { layout: layout({ rooms, accessPoints: aps, devices }), minutes: [...air, ...mini, minute(0, { target: 'internet' })], readings,
    from: T, to: T + 1800, binS: 300, intervalsS: INTERVALS, spikeMs: 100 };

  const up = roomHistory({ ...args, roomId: 'r1' });
  assert.deepEqual(up.room, { id: 'r1', name: 'Upstairs' });
  assert.deepEqual(up.devices.map((d) => [d.name, d.usuallyHere, d.removed]), [['MacBook Air', true, false]], 'a removed device with nothing in the span has no row');
  const [laptop] = up.devices;
  assert.deepEqual(laptop.points.map((p) => (p.elsewhere ? 'elsewhere' : p.clean ? 'clean' : 'spiky')),
    ['spiky', 'clean', 'clean', 'clean', 'elsewhere', 'elsewhere']);
  assert.equal(laptop.points[0].spikes, 30);
  assert.equal(laptop.points[0].spikeShare, 0.02, 'the page marks a stretch laggy by its share, not by one slow reply');
  assert.equal(laptop.points[1].medianMs > 0, true);
  assert.deepEqual(laptop.moves, [{ t: T + 20 * 60 + 62, kind: 'wifi', accessPoint: 'Kitchen mesh', room: 'Main floor' }]);
  // Removed, but it measured here in the span: its row stays.
  const kept = roomHistory({ ...args, minutes: [...args.minutes, minute(2, { device: 'cccccccccccc' })], roomId: 'r1' });
  assert.deepEqual(kept.devices.map((d) => [d.name, d.removed, d.points.length]), [['MacBook Air', false, 6], ['Old PC', true, 1]]);

  const down = roomHistory({ ...args, roomId: 'r2' });
  assert.deepEqual(down.devices.map((d) => [d.name, d.usuallyHere]), [['MacBook Air', false], ['Mac mini', true]]);
  assert.deepEqual(down.devices[0].points.map((p) => p.elsewhere ? 'elsewhere' : 'here'), ['elsewhere', 'elsewhere', 'elsewhere', 'elsewhere', 'here', 'here']);
  assert.equal(down.devices[1].points.length, 6, 'wired, in its home room the whole time');
  assert.deepEqual(down.devices[1].moves, []);

  const json = JSON.stringify([up, down]);
  for (const secret of ['02:00:5e', 'bssid', 'channel', 'rssi']) assert.equal(json.includes(secret), false, secret);
  assert.equal(roomHistory({ ...args, roomId: 'nope' }), null);
  // While re-checking the network, a channel says nothing: the laptop stays in its home room.
  const unsure = new Map([['aaaaaaaaaaaa', readings.get('aaaaaaaaaaaa').map((r) => ({ ...r, state: 'unknown' }))]]);
  const stay = roomHistory({ ...args, readings: unsure, roomId: 'r1' });
  assert.equal(stay.devices[0].points.every((p) => !p.elsewhere), true);
});

test('GET api/rooms/:id/history: the span asked for, 404 for no such room, and restores', async () => {
  const state = { restoring: false };
  const asked = [];
  const probes = { rooms: () => ({}), roomHistory: (q) => {
    asked.push(q);
    if (q.id === 'eeeeeeeeeeee') throw new RangeError('Invalid time value');
    return q.id === 'abcdefabcdef' ? { room: { id: q.id }, devices: [] } : null;
  } };
  const server = createServer({ probe: { health: () => ({ alive: true }) }, state, probes });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const get = (p) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path: p }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
    }).on('error', reject);
  });
  try {
    const ok = await get(`/api/rooms/abcdefabcdef/history?from=${T}&to=${T + 3600}`);
    assert.equal(ok.status, 200);
    assert.equal(ok.body.ready, true);
    assert.deepEqual(asked[0], { id: 'abcdefabcdef', from: T, to: T + 3600 });
    assert.equal((await get('/api/rooms/123456789012/history')).status, 404);
    assert.equal((await get('/api/rooms/ABC/history')).status, 404, 'not a room id: not this route');
    assert.equal((await get('/api/rooms/eeeeeeeeeeee/history')).status, 500, 'a failure is an answer, not a crash');
    state.restoring = true;
    assert.deepEqual((await get('/api/rooms/abcdefabcdef/history')).body, { ready: false, restoring: true });
  } finally { server.close(); }
});

test("placement: by its own batch after an outage; a reading that can't tell keeps the place; away and wired", () => {
  const rooms = [{ id: 'r1', name: 'Upstairs' }, { id: 'r2', name: 'Main floor' }];
  const aps = [{ id: 'a1', name: 'Hallway mesh', roomId: 'r1', bssids: [], channels: [{ channel: 149, band: '5' }] },
    { id: 'a2', name: 'Kitchen mesh', roomId: 'r2', bssids: [], channels: [{ channel: 36, band: '5' }] }];
  const devices = [{ id: 'aaaaaaaaaaaa', name: 'MacBook Air', kind: 'room', platform: 'macos', homeRoomId: 'r1', status: 'active' }];
  const base = { layout: layout({ rooms, accessPoints: aps, devices }), from: T, to: T + 1800, binS: 300, intervalsS: INTERVALS, spikeMs: 100 };
  const wifi = (channel) => ({ link: 'wifi', band: '5', channel, bssid: null, rssiDbm: -60 });

  // 20 minutes in the kitchen with no reading near them in time, only their own batches' (a backlog's readings are
  // timed by their minutes, but a minute row is placed by its batch even without that).
  const rows = Array.from({ length: 30 }, (_, i) => minute(i, { batch: `aaaaaaaaaaaa:${i}` }));
  const readings = new Map([['aaaaaaaaaaaa', rows.map((r, i) => ({ t: T + 5000 + i, batch: r.batch, state: 'home', wifi: wifi(i < 10 || i >= 20 ? 149 : 36) }))]]);
  const kitchen = roomHistory({ ...base, roomId: 'r2', minutes: rows, readings });
  assert.deepEqual(kitchen.devices[0].points.map((p) => (p.elsewhere ? 'elsewhere' : 'here')), ['elsewhere', 'elsewhere', 'here', 'here', 'elsewhere', 'elsewhere']);

  // In the kitchen, then a minute re-checking the network (state unknown, channel only) and one with no Wi-Fi
  // reading: still the kitchen, and no change listed. Then away, then back on the wire.
  const seq = [['home', wifi(36)], ['unknown', wifi(36)], ['home', null], ['home', wifi(36)], ['away', wifi(36)], ['home', { link: 'wired' }]];
  const rows2 = seq.map((_, i) => minute(i, { batch: `aaaaaaaaaaaa:${100 + i}` }));
  const readings2 = new Map([['aaaaaaaaaaaa', seq.map(([state, w], i) => ({ t: T + i * 60 + 60, batch: rows2[i].batch, state, wifi: w }))]]);
  const h = roomHistory({ ...base, binS: 60, roomId: 'r2', minutes: rows2, readings: readings2 });
  assert.deepEqual(h.devices[0].points.map((p) => (p.elsewhere ? 'elsewhere' : 'here')), ['here', 'here', 'here', 'here', 'elsewhere', 'elsewhere']);
  assert.deepEqual(h.devices[0].moves.map((m) => [m.t - T, m.kind, m.accessPoint ?? null]), [[300, 'away', null], [360, 'wired', null]]);

  // From home on an access point that isn't in the list: its home room, like the live card, and listed as a change.
  const seq3 = [['home', wifi(36)], ['home', wifi(11)]];
  const rows3 = seq3.map((_, i) => minute(i, { batch: `aaaaaaaaaaaa:${200 + i}` }));
  const readings3 = new Map([['aaaaaaaaaaaa', seq3.map(([state, w], i) => ({ t: T + i * 60 + 60, batch: rows3[i].batch, state, wifi: w }))]]);
  const up = roomHistory({ ...base, binS: 60, roomId: 'r1', minutes: rows3, readings: readings3 });
  assert.deepEqual(up.devices[0].points.map((p) => (p.elsewhere ? 'elsewhere' : 'here')), ['elsewhere', 'here']);
  assert.deepEqual(up.devices[0].moves.map((m) => [m.kind, m.accessPoint, m.room]), [['wifi', null, 'Upstairs']]);
});

test('path comparison keeps the three targets, sample sizes, jitter and tails separate', () => {
  const router = minute(10, { target: 'lan-gateway', scheduled: 60, answered: 59, missed: 1,
    hist: { [bucketOf(2)]: 55, [bucketOf(80)]: 4 }, maxRtt: 80, jitterPairs: 0, jitterSum: 0 });
  const external = minute(10, { target: 'internet', scheduled: 60, answered: 0, timedOut: 60,
    lossRunMax: 60, hist: {}, jitterSum: 0, jitterPairs: 0, minRtt: null, maxRtt: null });
  const d = view({ minutes: [...fifteen(), router, external] }).rooms[0].devices[0];
  assert.equal(d.house.sends, 4500);
  assert.ok(d.house.p95Ms < 7);
  assert.equal(d.router.sends, 59);
  assert.equal(d.router.lossShare, 0);
  assert.equal(d.router.jitterMs, null);
  assert.ok(d.router.p95Ms >= 80);
  assert.deepEqual([d.internet.p95Ms, d.internet.maxMs, d.internet.gapS, d.internet.lossShare], [null, null, 60, 1]);
  assert.equal(view().rooms[0].devices[0].internet, null);
});

test('the overview counts only minutes from this room, including on the other two paths', () => {
  const rooms = [{ id: 'r1', name: 'Office' }, { id: 'r2', name: 'Den' }];
  const accessPoints = [{ name: 'Downstairs', roomId: 'r2', channels: [{ band: '5', channel: 36 }] }];
  const wifi = { t: NOW - 15, link: 'wifi', band: '5', channel: 36 };
  const rows = fifteen().map((m, i) => ({ ...m, batch: 'b' + i, spikes: i < 10 ? 100 : 0 }));
  const readings = new Map([['aaaaaaaaaaaa', rows.map((m, i) => ({ t: m.t + 60, batch: m.batch, state: 'home',
    wifi: i < 10 ? { link: 'wired' } : wifi }))]]);
  const here = (minutes) => view({ minutes, readings, layout: layout({ rooms, accessPoints }), live: heard({ wifi }) }).rooms[1];
  const room = here([...rows, { ...rows[0], target: 'internet' }, { ...rows[14], target: 'lan-gateway' }]);
  const d = room.devices[0];
  assert.equal(room.status, 'smooth');
  assert.deepEqual([d.house.minutes, d.house.spikes, d.router.minutes, d.internet], [5, 0, 1, null]);
  assert.equal(here(rows.slice(0, -1)).status, 'few');
});

test('only a fresh verified home radio reading contributes SNR and negotiated transmit rate', () => {
  const wifi = { t: NOW - 15, link: 'wifi', band: '5', rssiDbm: -60, noiseDbm: -93, txRateMbps: 780, channel: 149 };
  const get = (over, state = 'home') => {
    const d = view({ live: heard({ wifi: { ...wifi, ...over }, state }) }).rooms[0].devices[0];
    for (const field of ['channel', 'rssiDbm', 'noiseDbm', 'bssid']) assert.equal(field in d, false);
    return [d.snrDb, d.txRateMbps];
  };
  assert.deepEqual(get({}), [33, 780]);
  assert.deepEqual(get({ noiseDbm: null }), [null, 780]);
  assert.deepEqual(get({ rssiDbm: 0, txRateMbps: 0 }), [null, null]);
  for (const o of [{ link: 'wired' }, { t: NOW - 400 }, { t: NOW + 600 }, { t: null }]) assert.deepEqual(get(o), [null, null]);
  for (const state of ['unknown', 'away', 'new_router']) assert.deepEqual(get({}, state), [null, null]);
});

test('skipped minutes do not qualify a room; a fully timed-out minute is measured in history', () => {
  const skipped = minute(8, { answered: 0, hist: {}, missed: 300 });
  assert.equal(view({ minutes: [...fifteen().slice(-4), skipped] }).rooms[0].status, 'few');
  const lost = minute(9, { answered: 0, timedOut: 300, lossRunMax: 300, hist: {}, jitterPairs: 0, maxRtt: null });
  const h = roomHistory({ layout: layout(), roomId: 'r1', minutes: [skipped, lost], readings: new Map(),
    from: T, to: NOW, binS: 60, intervalsS: INTERVALS, spikeMs: 100 });
  const [gap, timeout] = h.devices[0].points;
  assert.equal(gap.lossShare, undefined);
  assert.deepEqual([timeout.lossShare, timeout.medianMs, timeout.gapS], [1, null, 60]);
});

test('a network recheck or stale radio snapshot keeps the last placed room without showing stale radio data', () => {
  const rooms = [{ id: 'r1', name: 'Office' }, { id: 'r2', name: 'Den' }];
  const accessPoints = [{ name: 'Den mesh', roomId: 'r2', channels: [{ band: '5', channel: 36 }] }];
  const rows = fifteen().map((m, i) => ({ ...m, batch: 'b' + i }));
  const radio = { link: 'wifi', band: '5', channel: 36, rssiDbm: -60, noiseDbm: -90 };
  for (const latest of [{ state: 'unknown', wifi: { ...radio, t: NOW - 10 } },
    { state: 'home', wifi: { ...radio, t: NOW - 400 } }, { state: 'home', wifi: null }]) {
    const readings = new Map([['aaaaaaaaaaaa', rows.map((m, i) => ({ t: m.t + 60, batch: m.batch,
      ...(i === 14 ? latest : { state: 'home', wifi: radio }) }))]]);
    const args = { layout: layout({ rooms, accessPoints }), minutes: rows, readings };
    const [office, den] = view({ ...args, live: heard(latest) }).rooms;
    assert.equal(office.elsewhere[0]?.room, 'Den');
    assert.equal(den.devices[0].house.minutes, 15);
    assert.equal(den.devices[0].accessPoint, null);
    assert.equal(den.devices[0].snrDb, null);
    // A current, explicit wired reading takes precedence even before there are new minutes.
    assert.equal(view({ ...args, live: heard({ wifi: { link: 'wired', t: NOW - 1 } }) }).rooms[0].status, 'few');
    assert.equal(view({ ...args, live: heard({ state: 'away' }) }).rooms[0].status, 'quiet');
  }
});
