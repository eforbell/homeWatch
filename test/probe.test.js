'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

const { createPingProbe } = require('../lib/ping-probe');
const { createServer, listenTarget, parseDefaultGateway, probeTargets } = require('../server');

// A scripted stand-in for the Python sender: tests write its stdout lines and decide when it exits.
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.signals = [];
  child.kill = (signal) => { child.signals.push(signal); return true; };
  child.exit = (code, signal = null) => {
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
  };
  return child;
}

// Timers the test fires by hand, and a monotonic clock it moves by hand.
function harness(overrides = {}) {
  const pending = new Map();
  let nextId = 1;
  const timers = {
    setTimeout(fn, ms) { const id = nextId++; pending.set(id, { fn, ms, repeat: false }); return id; },
    clearTimeout(id) { pending.delete(id); },
    setInterval(fn, ms) { const id = nextId++; pending.set(id, { fn, ms, repeat: true }); return id; },
    clearInterval(id) { pending.delete(id); },
  };
  const clock = { now: 0 };
  const children = [];
  const spawnCalls = [];
  const records = [];
  const probe = createPingProbe({
    targets: [{ label: 'lan-gateway', address: '192.168.1.1' }, { label: '1.1.1.1', address: '1.1.1.1' }],
    spawn: (cmd, args) => { spawnCalls.push({ cmd, args }); const c = fakeChild(); children.push(c); return c; },
    monoNow: () => clock.now,
    timers,
    horizonS: 90,
    lateMs: 2000,
    stallMs: 3000,
    ...overrides,
  });
  probe.on('record', (r) => records.push(r));
  return {
    probe, clock, children, spawnCalls, records,
    child: () => children[children.length - 1],
    timeouts: () => [...pending.entries()].filter(([, t]) => !t.repeat).map(([id, t]) => ({ id, ms: t.ms })),
    fireTimeout(ms) {
      const found = [...pending.entries()].find(([, t]) => !t.repeat && t.ms === ms);
      assert.ok(found, `no pending ${ms} ms timeout`);
      pending.delete(found[0]);
      found[1].fn();
    },
    fireIntervals() { for (const [, t] of pending) if (t.repeat) t.fn(); },
    of: (type) => records.filter((r) => r.type === type),
  };
}

async function feed(child, ...messages) {
  for (const m of messages) child.stdout.write(`${typeof m === 'string' ? m : JSON.stringify(m)}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

const start = (wall = 1000, session = 7) => ({ k: 'start', session, wall, mono: 50, targets: [] });
const send = (target, seq, wall, mono, extra = {}) => ({ k: 'send', target, seq, wall, mono, ok: true, ...extra });
const reply = (target, seq, wall, mono, rtt) => ({ k: 'reply', target, seq, wall, mono, rtt_ms: rtt });
const tick = (wall, mono) => ({ k: 'tick', wall, mono });

test('the sender is run isolated, with every target, interval, stagger and horizon', () => {
  const h = harness();
  h.probe.start();
  assert.equal(h.spawnCalls.length, 1);
  const { cmd, args } = h.spawnCalls[0];
  assert.equal(cmd, 'python3');
  assert.equal(args[0], '-I');
  assert.match(args[1], /bin\/icmp-sender\.py$/);
  assert.deepEqual(args.slice(2), ['--target', 'lan-gateway=192.168.1.1', '--target', '1.1.1.1=1.1.1.1',
    '--interval', '1', '--stagger', '0.2', '--horizon', '90']);
});

test('a reply within the late threshold is on time; a slower one is late', async () => {
  const h = harness();
  h.probe.start();
  await feed(h.child(), start(), send('1.1.1.1', 1, 1001, 51), send('1.1.1.1', 2, 1002, 52));
  assert.equal(h.probe.outstanding().length, 2);
  await feed(h.child(), reply('1.1.1.1', 1, 1001.02, 51.02, 24.8), reply('1.1.1.1', 2, 1014.5, 64.5, 12500));
  const finals = h.of('final');
  assert.deepEqual(finals.map((f) => [f.seq, f.outcome, f.rttMs]), [[1, 'on_time', 24.8], [2, 'late', 12500]]);
  assert.equal(finals[0].sendWall, 1001);
  assert.equal(finals[1].replyWall, 1014.5);
  assert.equal(finals[0].session, '7');
  assert.equal(h.probe.outstanding().length, 0);
  assert.equal(h.of('sent').length, 2);
});

test('exactly the late threshold is still on time', async () => {
  const h = harness();
  h.probe.start();
  await feed(h.child(), start(), send('1.1.1.1', 1, 1001, 51), reply('1.1.1.1', 1, 1003, 53, 2000));
  assert.equal(h.of('final')[0].outcome, 'on_time');
});

test('a send with no reply is lost only once the horizon passes on the sender clock', async () => {
  const h = harness();
  h.probe.start();
  await feed(h.child(), start(), send('lan-gateway', 1, 1001, 51), tick(1090, 140));
  assert.equal(h.of('final').length, 0, '89 s: still outstanding');
  await feed(h.child(), tick(1091, 141));
  assert.equal(h.of('final').length, 0, 'exactly 90 s: still outstanding');
  await feed(h.child(), tick(1091.5, 141.5));
  assert.deepEqual(h.of('final').map((f) => [f.target, f.seq, f.outcome]), [['lan-gateway', 1, 'lost']]);
});

test('a local send error is recorded as sent-not-ok and finalized as an error at once', async () => {
  const h = harness();
  h.probe.start();
  await feed(h.child(), start(), send('1.1.1.1', 1, 1001, 51, { ok: false, errno: 'ENETUNREACH' }));
  assert.deepEqual(h.of('sent').map((s) => [s.ok, s.errno]), [[false, 'ENETUNREACH']]);
  assert.deepEqual(h.of('final').map((f) => f.outcome), ['error']);
  assert.equal(h.probe.outstanding().length, 0);
});

test('duplicate and stray replies never change an outcome', async () => {
  const h = harness();
  h.probe.start();
  await feed(h.child(), start(), send('1.1.1.1', 1, 1001, 51), reply('1.1.1.1', 1, 1001.02, 51.02, 20),
    { k: 'reply', target: '1.1.1.1', seq: 1, wall: 1001.03, mono: 51.03, dup: true },
    { k: 'stray', target: '1.1.1.1', wall: 1001.04, mono: 51.04 },
    reply('1.1.1.1', 99, 1001.05, 51.05, 5));
  assert.deepEqual(h.of('final').map((f) => f.outcome), ['on_time']);
  assert.equal(h.of('dup').length, 1);
  assert.equal(h.probe.stats().strays, 2);
});

test('malformed lines are counted and ignored', async () => {
  const h = harness();
  h.probe.start();
  await feed(h.child(), 'not json', '{"k":"send"}', start(), '{"k":"bogus","wall":1,"mono":1}');
  assert.equal(h.probe.stats().malformed, 3);
  assert.equal(h.of('session').length, 1);
});

test('a sender exit abandons outstanding sends as unmeasured, backs off, and records the gap', async () => {
  const h = harness();
  h.probe.start();
  const first = h.child();
  await feed(first, start(1000, 7), send('1.1.1.1', 1, 1001, 51), send('1.1.1.1', 2, 1002, 52),
    reply('1.1.1.1', 1, 1001.02, 51.02, 20), tick(1003, 53));
  first.exit(1);
  assert.deepEqual(h.of('final').map((f) => [f.seq, f.outcome]), [[1, 'on_time'], [2, 'unmeasured']]);
  assert.equal(h.probe.health().alive, false);
  assert.deepEqual(h.timeouts().map((t) => t.ms), [1000]);

  h.fireTimeout(1000);
  assert.equal(h.children.length, 2);
  const second = h.child();
  await feed(second, start(1010, 8));
  assert.deepEqual(h.of('unmeasured'), [{ type: 'unmeasured', from: 1003, to: 1010, reason: 'exit' }]);
  assert.equal(h.of('session')[1].session, '8');

  second.exit(1);
  assert.deepEqual(h.timeouts().map((t) => t.ms), [2000], 'the back-off doubles');
});

test('the back-off resets after a sender has run for a minute', async () => {
  const h = harness();
  h.probe.start();
  h.child().exit(1);
  h.fireTimeout(1000);
  h.child().exit(1);
  h.fireTimeout(2000);
  h.clock.now = 61000;
  await feed(h.child(), start(), tick(1001, 51));
  h.clock.now = 125000;
  h.child().exit(1);
  assert.deepEqual(h.timeouts().map((t) => t.ms), [1000]);
});

test('a silent sender is a stall: it is killed, its sends abandoned, and it is restarted', async () => {
  const h = harness();
  h.probe.start();
  const first = h.child();
  await feed(first, start(), send('1.1.1.1', 1, 1001, 51));
  h.clock.now = 3000;
  h.fireIntervals();
  assert.equal(h.of('sender').some((r) => r.event === 'stall'), false, 'exactly the stall limit is not a stall');
  h.clock.now = 3001;
  h.fireIntervals();
  assert.ok(h.of('sender').some((r) => r.event === 'stall'));
  assert.deepEqual(first.signals, ['SIGTERM']);
  assert.deepEqual(h.of('final').map((f) => f.outcome), ['unmeasured']);
  assert.deepEqual(h.timeouts().map((t) => t.ms).sort((a, b) => a - b), [1000, 2000], 'restart back-off and SIGKILL grace');
  h.fireTimeout(2000);
  assert.deepEqual(first.signals, ['SIGTERM', 'SIGKILL']);
  first.exit(null, 'SIGKILL');
  assert.equal(h.of('sender').filter((r) => r.event === 'exit').length, 0, 'an abandoned sender exiting is not news');
});

test('stopping abandons outstanding sends and never restarts', async () => {
  const h = harness();
  h.probe.start();
  await feed(h.child(), start(), send('1.1.1.1', 1, 1001, 51));
  h.probe.stop();
  assert.deepEqual(h.of('final').map((f) => f.outcome), ['unmeasured']);
  assert.deepEqual(h.child().signals, ['SIGTERM']);
  h.child().exit(0);
  assert.equal(h.timeouts().filter((t) => t.ms === 1000).length, 0);
});

test('health is alive only with a running, talking sender; sample age counts from the last send or reply', async () => {
  const h = harness();
  h.probe.start();
  assert.deepEqual(h.probe.health(), { alive: false, lastSampleAgeS: null }, 'no start line yet');
  await feed(h.child(), start(), send('1.1.1.1', 1, 1001, 51));
  h.clock.now = 2500;
  await feed(h.child(), tick(1003, 53));
  assert.deepEqual(h.probe.health(), { alive: true, lastSampleAgeS: 2.5 });
});

test('the default gateway is read from Linux ip route or macOS route output', () => {
  assert.equal(parseDefaultGateway('default via 192.168.1.1 dev eno1 proto dhcp metric 100 \n'), '192.168.1.1');
  assert.equal(parseDefaultGateway('   route to: default\ndestination: default\n    gateway: 10.0.0.1\n'), '10.0.0.1');
  assert.equal(parseDefaultGateway('default dev wg0 scope link'), null);
  assert.equal(parseDefaultGateway('default via fe80::1 dev eth0'), null);
  assert.equal(parseDefaultGateway(''), null);
});

test('targets: the LAN gateway first, then the internet targets labeled by address', () => {
  assert.deepEqual(probeTargets({}, () => '192.168.1.1').map((t) => t.label), ['lan-gateway', '1.1.1.1', '8.8.8.8', '9.9.9.9']);
  assert.deepEqual(probeTargets({ LAN_GATEWAY: '10.0.0.1', INTERNET_TARGETS: '1.1.1.1' }, () => null),
    [{ label: 'lan-gateway', address: '10.0.0.1' }, { label: '1.1.1.1', address: '1.1.1.1' }]);
  assert.deepEqual(probeTargets({}, () => null).map((t) => t.label), ['1.1.1.1', '8.8.8.8', '9.9.9.9'], 'no gateway found');
  assert.throws(() => probeTargets({ LAN_GATEWAY: 'router.lan' }), /LAN_GATEWAY/);
  assert.throws(() => probeTargets({ INTERNET_TARGETS: '1.1.1.1,one.one' }, () => null), /INTERNET_TARGETS/);
  assert.throws(() => probeTargets({ INTERNET_TARGETS: '' }, () => null), /no ping targets/);
});

test('SOVEREIGN_LISTEN must name a socket when set; otherwise loopback TCP on 3014', () => {
  assert.deepEqual(listenTarget({}), { host: '127.0.0.1', port: 3014 });
  assert.deepEqual(listenTarget({ SOVEREIGN_LISTEN: 'unix:/run/sovereign-apps/home-watch/app.sock' }), { socket: '/run/sovereign-apps/home-watch/app.sock' });
  assert.throws(() => listenTarget({ SOVEREIGN_LISTEN: '' }), /SOVEREIGN_LISTEN/);
  assert.throws(() => listenTarget({ SOVEREIGN_LISTEN: '127.0.0.1:3014' }), /SOVEREIGN_LISTEN/);
});

test('/api/health is minimal: 200 while the collector runs, 503 when it does not; nothing else is served', async () => {
  let health = { alive: true, lastSampleAgeS: 0.4 };
  const server = createServer({ probe: { health: () => health } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let res = await fetch(`${base}/api/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, collector: { alive: true, lastSampleAgeS: 0.4 } });
    health = { alive: false, lastSampleAgeS: 12 };
    res = await fetch(`${base}/api/health`);
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { ok: false, collector: { alive: false, lastSampleAgeS: 12 } });
    res = await fetch(`${base}/api/status`);
    assert.equal(res.status, 404);
    res = await fetch(`${base}/api/health`, { method: 'POST' });
    assert.equal(res.status, 404);
  } finally {
    server.close();
  }
});
