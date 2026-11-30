'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('events');
const { PassThrough } = require('stream');

const { createPingProbe } = require('../lib/ping-probe');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { acquireLock, createServer, listen, listenTarget, parseDefaultGateway, probeTargets } = require('../server');

// A scripted stand-in for the Python sender: tests write its stdout lines and decide when it exits.
function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.signals = [];
  child.kill = (signal) => { child.signals.push(signal); return true; };
  // 'exit', then 'close' once stdio has drained, as Node does.
  child.exit = (code, signal = null) => {
    child.exitCode = code;
    child.signalCode = signal;
    child.emit('exit', code, signal);
    child.stdout.end();
    child.stderr.end();
    child.emit('close', code, signal);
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
  await feed(first);
  assert.deepEqual(h.of('final').map((f) => [f.seq, f.outcome]), [[1, 'on_time'], [2, 'unmeasured']]);
  assert.equal(h.probe.health().alive, false);
  assert.deepEqual(h.timeouts().map((t) => t.ms), [1000]);

  h.fireTimeout(1000);
  assert.equal(h.children.length, 2);
  const second = h.child();
  h.clock.now = 7000;
  await feed(second, start(1010, 8));
  assert.deepEqual(h.of('unmeasured'), [{ type: 'unmeasured', from: 1003, to: 1010, reason: 'exit' }]);
  assert.equal(h.of('session')[1].session, '8');

  second.exit(1);
  await feed(second);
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
  await feed(h.child());
  assert.deepEqual(h.timeouts().map((t) => t.ms), [1000]);
});

test('lines a sender wrote before exiting are still read: its last reply is not thrown away', async () => {
  const h = harness();
  h.probe.start();
  const c = h.child();
  await feed(c, start(), send('1.1.1.1', 1, 1001, 51));
  c.stdout.write(`${JSON.stringify(reply('1.1.1.1', 1, 1001.02, 51.02, 20))}\n`);
  c.exitCode = 0;
  c.emit('exit', 0, null);
  await feed(c);
  c.stdout.end();
  c.emit('close', 0, null);
  assert.deepEqual(h.of('final').map((f) => f.outcome), ['on_time']);
});

test('a reply past the horizon on the sender clock is a stray; the send is lost at the next tick', async () => {
  const h = harness();
  h.probe.start();
  await feed(h.child(), start(), send('1.1.1.1', 1, 1001, 51), reply('1.1.1.1', 1, 1091.4, 141.4, 90400));
  assert.equal(h.of('final').length, 0);
  assert.equal(h.probe.stats().strays, 1);
  await feed(h.child(), tick(1092, 142));
  assert.deepEqual(h.of('final').map((f) => f.outcome), ['lost']);
});

test('skipped send slots become unmeasured time for that target', async () => {
  const h = harness();
  h.probe.start();
  await feed(h.child(), start(), { k: 'skip', target: '1.1.1.1', missed: 4, from_wall: 1010, to_wall: 1014.2 });
  assert.deepEqual(h.of('unmeasured'), [{ type: 'unmeasured', target: '1.1.1.1', from: 1010, to: 1014.2, reason: 'sender_skipped' }]);
});

test('a wall clock that moves against the monotonic clock is a clock jump, during a run or across a restart', async () => {
  const h = harness();
  h.probe.start();
  const c = h.child();
  await feed(c, start(1000), tick(1001, 51), tick(1002, 52), tick(1010, 53));
  assert.deepEqual(h.of('clock_jump').map((j) => [j.reason, j.deltaS]), [['during_run', 7]]);
  c.exit(1);
  await feed(c);
  h.fireTimeout(1000);
  await feed(h.child(), start(900, 9));
  assert.deepEqual(h.of('clock_jump').map((j) => j.reason), ['during_run', 'across_restart']);
  assert.equal(h.of('unmeasured').length, 0, 'a gap whose end precedes its start is not recorded');
});

test('the first tick is checked against the start line', async () => {
  const h = harness();
  h.probe.start();
  await feed(h.child(), start(1000), tick(1009, 51));
  assert.deepEqual(h.of('clock_jump').map((j) => [j.reason, j.deltaS]), [['during_run', 8]]);
});

test('a wall clock stepping forward across a restart is flagged as a jump, and the whole span stays unmeasured', async () => {
  const h = harness();
  h.probe.start();
  const c = h.child();
  await feed(c, start(1000), tick(1001, 51));
  c.exit(1);
  await feed(c);
  h.clock.now = 5000;
  h.fireTimeout(1000);
  await feed(h.child(), start(4606, 9));
  assert.deepEqual(h.of('clock_jump').map((j) => [j.reason, j.deltaS]), [['across_restart', 3600]]);
  assert.deepEqual(h.of('unmeasured').map((u) => [u.from, u.to]), [[1001, 4606]], 'no hole in the timeline');
});

test('a start requested while the old sender is still exiting spawns once it has', async () => {
  const h = harness();
  h.probe.start();
  const old = h.child();
  await feed(old, start(), tick(1001, 51));
  const stopping = h.probe.stop();
  h.probe.start();
  assert.equal(h.children.length, 1, 'not while the old process is alive');
  old.exit(0);
  await stopping;
  assert.equal(h.children.length, 2);
  await feed(h.child(), start(1005, 9));
  assert.equal(h.probe.health().alive, true);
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
  h.fireTimeout(1000);
  assert.equal(h.children.length, 1, 'no new sender while the old one is still alive');
  h.fireTimeout(2000);
  assert.deepEqual(first.signals, ['SIGTERM', 'SIGKILL']);
  await feed(first, send('1.1.1.1', 2, 1002, 52));
  assert.equal(h.of('sent').length, 1, 'an abandoned sender\'s lines are ignored');
  first.exit(null, 'SIGKILL');
  assert.equal(h.of('sender').filter((r) => r.event === 'exit').length, 0, 'an abandoned sender exiting is not news');
  assert.equal(h.children.length, 2, 'the replacement starts once the old one has exited');
});

test('stopping abandons outstanding sends, resolves once the sender exits, and never restarts', async () => {
  const h = harness();
  h.probe.start();
  await feed(h.child(), start(), send('1.1.1.1', 1, 1001, 51));
  let resolved = false;
  const stopped = h.probe.stop().then(() => { resolved = true; });
  assert.deepEqual(h.of('final').map((f) => f.outcome), ['unmeasured']);
  assert.deepEqual(h.child().signals, ['SIGTERM']);
  await feed(h.child());
  assert.equal(resolved, false, 'still waiting for the sender to exit');
  h.child().exit(0);
  await stopped;
  assert.equal(h.timeouts().filter((t) => t.ms === 1000).length, 0);
  assert.equal(h.children.length, 1);
});

test('a listener that stops the probe mid-tick still gets exactly one final per send', async () => {
  const h = harness();
  h.probe.on('record', (r) => { if (r.type === 'final' && r.outcome === 'lost') h.probe.stop(); });
  h.probe.start();
  await feed(h.child(), start(), send('1.1.1.1', 1, 1001, 51), send('8.8.8.8', 1, 1001.2, 51.2), tick(1100, 150));
  const finals = h.of('final');
  assert.deepEqual(finals.map((f) => [f.target, f.outcome]), [['1.1.1.1', 'lost'], ['8.8.8.8', 'unmeasured']]);
  assert.ok(finals.every((f) => f.session === '7'));
});

test('a listener that stops the probe on a send leaves nothing outstanding', async () => {
  const h = harness();
  h.probe.on('record', (r) => { if (r.type === 'sent') h.probe.stop(); });
  h.probe.start();
  await feed(h.child(), start(), send('1.1.1.1', 1, 1001, 51), send('1.1.1.1', 2, 1002, 52));
  assert.deepEqual(h.of('final').map((f) => [f.seq, f.outcome]), [[1, 'unmeasured']]);
  assert.equal(h.of('sent').length, 1, 'lines after the stop are ignored');
  assert.equal(h.probe.outstanding().length, 0);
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

test('health follows ticks only: other lines and stray replies keep neither liveness nor sample age fresh', async () => {
  const h = harness();
  h.probe.start();
  await feed(h.child(), start(), send('1.1.1.1', 1, 1001, 51));
  h.clock.now = 4000;
  await feed(h.child(), { k: 'stray', target: '1.1.1.1', wall: 1005, mono: 55 }, reply('9.9.9.9', 5, 1005, 55, 3));
  assert.deepEqual(h.probe.health(), { alive: false, lastSampleAgeS: 4 });
});

test('a failed send still counts as a sample: the collector is working during an outage', async () => {
  const h = harness();
  h.probe.start();
  h.clock.now = 1500;
  await feed(h.child(), start(), send('1.1.1.1', 1, 1001, 51, { ok: false, errno: 'ENETUNREACH' }), tick(1002, 52));
  assert.deepEqual(h.probe.health(), { alive: true, lastSampleAgeS: 0 });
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

test('a TCP port already in use rejects instead of crashing', async () => {
  const taken = net.createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => taken.once('listening', resolve));
  try {
    await assert.rejects(listen(createServer({ probe: { health: () => ({}) } }), { host: '127.0.0.1', port: taken.address().port }, () => {}), /EADDRINUSE/);
  } finally {
    taken.close();
  }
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

test('a socket a running instance still answers on is never taken over; a non-socket file is an error', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-'));
  const socket = path.join(dir, 'app.sock');
  const first = net.createServer().listen(socket);
  await new Promise((resolve) => first.once('listening', resolve));
  try {
    await assert.rejects(listen(createServer({ probe: { health: () => ({}) } }), { socket }, () => {}), /in use by another running instance/);
    const file = path.join(dir, 'file.sock');
    fs.writeFileSync(file, '');
    await assert.rejects(listen(createServer({ probe: { health: () => ({}) } }), { socket: file }, () => {}), /not a socket/);
  } finally {
    first.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a stale socket (nobody listening) is replaced, and the instance lock is released on failure and on request', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-'));
  const socket = path.join(dir, 'app.sock');
  // A process that dies without closing leaves its socket file behind.
  const holder = spawn(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(socket)}, () => console.log('up'))`]);
  await new Promise((resolve) => holder.stdout.once('data', resolve));
  holder.kill('SIGKILL');
  await new Promise((resolve) => holder.once('exit', resolve));
  assert.ok(fs.lstatSync(socket).isSocket(), 'the stale socket file is still there');
  const server = createServer({ probe: { health: () => ({ alive: true, lastSampleAgeS: 0 }) } });
  try {
    const release = await listen(server, { socket }, () => {});
    assert.equal(fs.readFileSync(`${socket}.lock`, 'utf8').trim(), String(process.pid));
    // Same pid, so the lock reads as reused; the live socket still refuses the takeover.
    await assert.rejects(listen(createServer({ probe: { health: () => ({}) } }), { socket }, () => {}), /in use by another running instance/);
    fs.writeFileSync(`${socket}.lock`, `${process.pid}\n`);
    release();
    assert.equal(fs.existsSync(`${socket}.lock`), false);
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the instance lock refuses a live owner, and replaces a dead one or its own reused pid', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-'));
  const lock = path.join(dir, 'app.sock.lock');
  try {
    fs.writeFileSync(lock, `${process.pid}\n`);
    assert.throws(() => acquireLock(lock, 999999), /another instance/);
    const own = acquireLock(lock, process.pid);
    assert.equal(fs.readFileSync(lock, 'utf8').trim(), String(process.pid), 'its own pid in the lock is stale (reused)');
    own();
    fs.writeFileSync(lock, '999999\n');
    const release = acquireLock(lock, 4242);
    assert.equal(fs.readFileSync(lock, 'utf8').trim(), '4242');
    release();
    assert.equal(fs.existsSync(lock), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('setTargets restarts the sender with the new list at once; the same list is a no-op', async () => {
  const h = harness();
  h.probe.start();
  await feed(h.child(), start(), send('1.1.1.1', 1, 1001, 51));
  assert.equal(h.probe.setTargets(h.probe.targets()), false);
  const next = [...h.probe.targets(), { label: 'isp-first-hop', address: '198.51.100.193' }];
  assert.equal(h.probe.setTargets(next), true);
  assert.deepEqual(h.child().signals, ['SIGTERM']);
  assert.deepEqual(h.of('final').map((f) => f.outcome), ['unmeasured']);
  h.child().exit(0);
  assert.equal(h.children.length, 2, 'restarted without a back-off');
  assert.ok(h.spawnCalls[1].args.includes('isp-first-hop=198.51.100.193'));
  await feed(h.child(), start(1010, 9));
  assert.equal(h.of('unmeasured')[0].reason, 'targets_changed');
});

test('a first hop answering again as before stays out of the events file', async () => {
  const { createStore } = require('../lib/store');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-probe-'));
  try {
    const store = createStore({ dir, timezone: 'UTC', flushMs: 0, syncMs: 0 });
    store.appendRaw({ type: 'first_hop', wall: 1800000000, address: '198.51.100.193', route: 'r', reason: 'discovered' });
    store.appendRaw({ type: 'first_hop', wall: 1800003600, address: '198.51.100.193', route: 'r', reason: 'revalidated' });
    await store.close();
    assert.deepEqual(store.readEvents().map((e) => e.reason), ['discovered']);
    assert.equal(store.readRaw(1799999999, 1800003601).filter((r) => r.type === 'first_hop').length, 2, 'both stay in the raw context');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('/api/health answers 200 while a restore is being rebuilt, even before the collector starts', async () => {
  const state = { restoring: true };
  const server = createServer({ probe: { health: () => ({ alive: false, lastSampleAgeS: null }) }, state });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/health`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).restoring, true);
    state.restoring = false;
    assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/api/health`)).status, 503);
  } finally {
    server.close();
  }
});
