'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { createFirstHop, firstHopFromTrace, parseRoute, parseTrace } = require('../lib/first-hop');

// Real outputs, with the ISP's address replaced by a documentation address (198.51.100.0/24).
const TRACEPATH = ` 1?: [LOCALHOST]                      pmtu 1500
 1:  192.168.1.1                                           0.657ms
 1:  192.168.1.1                                           0.471ms
 2:  198.51.100.193                                       22.853ms
 3:  198.51.100.233                                       17.210ms
     Too many hops: pmtu 1500
     Resume: pmtu 1500
`;
const TRACEROUTE_SILENT = `traceroute to 1.1.1.1 (1.1.1.1), 3 hops max, 40 byte packets
 1  192.168.1.1  1.042 ms
 2  *
 3  198.51.100.112  14.941 ms
`;
const ROUTE = 'default via 192.168.1.1 dev eno1 proto dhcp metric 100 \n';

test('traces parse from tracepath and traceroute; TTL 1 must be the gateway and TTL 2 a single answer', () => {
  const hops = parseTrace(TRACEPATH);
  assert.deepEqual([...hops.get(1)], ['192.168.1.1']);
  assert.deepEqual([...hops.get(2)], ['198.51.100.193']);
  assert.deepEqual(firstHopFromTrace(hops, '192.168.1.1'), { address: '198.51.100.193', reason: null });
  assert.equal(firstHopFromTrace(hops, '10.0.0.1').reason, 'ttl1_not_gateway');
  assert.equal(firstHopFromTrace(parseTrace(TRACEROUTE_SILENT), '192.168.1.1').reason, 'ttl2_silent', 'never the farther router');
  const ambiguous = parseTrace(`${TRACEPATH} 2:  198.51.100.194   20ms\n`);
  assert.equal(firstHopFromTrace(ambiguous, '192.168.1.1').reason, 'ttl2_ambiguous');
  assert.equal(parseRoute(ROUTE), 'via 192.168.1.1 dev eno1');
  assert.equal(parseRoute('default dev wg0 scope link'), null);
});

// A discovery with a scripted trace, route, clock and incident state.
function scenario({ pin = null } = {}) {
  const state = { trace: TRACEPATH, route: 'via 192.168.1.1 dev eno1', now: 1_800_000_000, incident: false };
  const records = [];
  const changes = [];
  const hop = createFirstHop({
    gateway: '192.168.1.1',
    trace: async () => state.trace,
    readRoute: async () => state.route,
    now: () => state.now,
    incidentOpen: () => state.incident,
    record: (r) => records.push(r),
    onChange: (a) => changes.push(a),
    pin,
  });
  return { state, records, changes, hop };
}

test('found, revalidated (no change), replaced by a different validated hop', async () => {
  const { state, records, changes, hop } = scenario();
  await hop.discover('start');
  assert.deepEqual(changes, ['198.51.100.193']);
  assert.deepEqual(hop.current(), { address: '198.51.100.193', route: 'via 192.168.1.1 dev eno1', pinned: null });
  await hop.discover('hourly');
  assert.deepEqual(changes, ['198.51.100.193'], 'the same hop again is no change');
  assert.equal(records.length, 2);
  assert.ok(records.every((r) => r.type === 'first_hop' && r.route === 'via 192.168.1.1 dev eno1'));
  state.trace = TRACEPATH.replace('198.51.100.193', '198.51.100.7');
  await hop.discover('hourly');
  assert.deepEqual(changes, ['198.51.100.193', '198.51.100.7']);
  assert.equal(records[2].previous, '198.51.100.193');
});

test('a silent TTL 2 keeps the validated hop for 7 days of failures outside incidents, then drops it', async () => {
  const { state, changes, hop } = scenario();
  await hop.discover('start');
  state.trace = TRACEROUTE_SILENT;
  await hop.discover('hourly');
  state.now += 6 * 86400;
  await hop.discover('hourly');
  assert.equal(hop.current().address, '198.51.100.193', 'kept through silence');
  state.now += 86400;
  await hop.discover('hourly');
  assert.equal(hop.current().address, null);
  assert.deepEqual(changes, ['198.51.100.193', null]);
});

test('rediscovery is skipped while an Internet incident is open, but a route change is acted on at once', async () => {
  const { state, changes, hop } = scenario();
  await hop.discover('start');
  state.incident = true;
  state.trace = TRACEROUTE_SILENT;
  assert.equal((await hop.discover('hourly')).skipped, 'incident_open');
  state.route = 'via 10.0.0.1 dev wlan0';
  await hop.discover('route_change');
  assert.equal(hop.current().address, null, 'what was validated on the old route no longer counts');
  assert.deepEqual(changes, ['198.51.100.193', null]);
});

test('checkRoute rediscovers only when the default route changed', async () => {
  const { state, hop } = scenario();
  await hop.discover('start');
  assert.equal(await hop.checkRoute(), null);
  state.route = 'via 192.168.1.254 dev eno1';
  state.trace = TRACEPATH.replace(/192\.168\.1\.1 /g, '192.168.1.254 ');
  const result = await hop.checkRoute();
  assert.equal(result.address, '198.51.100.193', 'TTL 1 is checked against the new route\'s router');
});

test('a pinned hop is used only once it has answered at TTL 2 on the current route; a new route suspends it', async () => {
  const { state, hop } = scenario({ pin: '198.51.100.7' });
  await hop.discover('start');
  assert.equal(hop.current().address, '198.51.100.193', 'the pin has never answered here: the discovered hop is used');
  state.trace = TRACEPATH.replace('198.51.100.193', '198.51.100.7');
  await hop.discover('hourly');
  state.trace = TRACEPATH;
  await hop.discover('hourly');
  assert.equal(hop.current().address, '198.51.100.7', 'validated once, the pin holds');
  state.route = 'via 192.168.1.1 dev eno2';
  await hop.discover('route_change');
  assert.equal(hop.current().address, '198.51.100.193', 'suspended on the new route until it validates there');
  assert.throws(() => hop.setPin('isp.example'), /IPv4/);
});

test('a failed route read is not a route change: the hop is kept', async () => {
  const { state, changes, hop } = scenario();
  await hop.discover('start');
  state.route = null;
  assert.equal((await hop.discover('hourly')).reason, 'route_unreadable');
  assert.equal(await hop.checkRoute(), null);
  assert.equal(hop.current().address, '198.51.100.193');
  assert.deepEqual(changes, ['198.51.100.193']);
});

test('a route change restarts the sender once: straight to the new hop, or dropped if none answers', async () => {
  const { state, changes, hop } = scenario();
  await hop.discover('start');
  state.route = 'via 192.168.1.1 dev eno2';
  state.trace = TRACEPATH.replace('198.51.100.193', '198.51.100.9');
  await hop.discover('route_change');
  assert.deepEqual(changes, ['198.51.100.193', '198.51.100.9'], 'never a null in between');
  state.route = 'via 192.168.1.1 dev eno3';
  state.trace = TRACEROUTE_SILENT;
  await hop.discover('route_change');
  assert.deepEqual(changes, ['198.51.100.193', '198.51.100.9', null], 'not kept through silence on a new route');
});

test('a pin must answer again after the route goes away and back', async () => {
  const { state, hop } = scenario({ pin: '198.51.100.7' });
  state.trace = TRACEPATH.replace('198.51.100.193', '198.51.100.7');
  await hop.discover('start');
  assert.equal(hop.current().address, '198.51.100.7');
  state.route = 'via 192.168.1.1 dev eno2';
  state.trace = TRACEPATH;
  await hop.discover('route_change');
  state.route = 'via 192.168.1.1 dev eno1';
  await hop.discover('route_change');
  assert.equal(hop.current().address, '198.51.100.193', 'its earlier answers on this route no longer count');
});

test('a restart keeps the hop it had: probed from the start, kept through silence, no change reported', async () => {
  const records = [];
  const changes = [];
  const hop = createFirstHop({
    gateway: '192.168.1.1',
    initial: { address: '198.51.100.193', route: 'via 192.168.1.1 dev eno1' },
    trace: async () => TRACEROUTE_SILENT,
    readRoute: async () => 'via 192.168.1.1 dev eno1',
    record: (r) => records.push(r),
    onChange: (a) => changes.push(a),
  });
  assert.equal(hop.current().address, '198.51.100.193');
  await hop.discover('start');
  assert.equal(hop.current().address, '198.51.100.193');
  assert.deepEqual(changes, []);
});
