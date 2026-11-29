'use strict';

// The real sender over real ICMP sockets. Skipped where unprivileged ICMP isn't allowed (for example a CI
// runner whose ping_group_range excludes it). 127.0.0.1 always answers; 192.0.2.1 (TEST-NET-1, reserved for
// documentation) never does.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync, spawn } = require('child_process');

const { createPingProbe, SENDER_PATH } = require('../lib/ping-probe');

const PYTHON = process.env.PYTHON || 'python3';

function icmpAvailable() {
  const probe = spawnSync(PYTHON, ['-I', '-c', 'import socket; socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_ICMP)'], { encoding: 'utf8' });
  return probe.status === 0;
}
const skip = icmpAvailable() ? false : 'unprivileged ICMP sockets are not available here';

function runSender(args, ms) {
  return new Promise((resolve) => {
    const child = spawn(PYTHON, ['-I', SENDER_PATH, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const timer = ms ? setTimeout(() => child.kill('SIGTERM'), ms) : null;
    child.on('exit', (code) => {
      if (timer) clearTimeout(timer);
      resolve({ code, err, lines: out.split('\n').filter(Boolean).map((l) => JSON.parse(l)) });
    });
  });
}

test('bad arguments exit 2 without sending', async () => {
  for (const args of [['--target', 'x=1.2.3'], ['--target', 'x=::1'], ['--target', '1.1.1.1'],
    ['--target', 'a=127.0.0.1', '--target', 'a=127.0.0.2'], ['--target', 'a=127.0.0.1', '--interval', '0.01']]) {
    const { code, lines } = await runSender(args, 0);
    assert.equal(code, 2, args.join(' '));
    assert.equal(lines.length, 0);
  }
});

test('the sender reports every send with its time, replies with an RTT, and ticks', { skip }, async () => {
  const { lines } = await runSender(['--target', 'lo=127.0.0.1', '--target', 'void=192.0.2.1',
    '--interval', '0.25', '--stagger', '0.1', '--horizon', '5'], 1600);
  const [first] = lines;
  assert.equal(first.k, 'start');
  assert.deepEqual(first.targets, [{ label: 'lo', address: '127.0.0.1' }, { label: 'void', address: '192.0.2.1' }]);
  const sends = (label) => lines.filter((l) => l.k === 'send' && l.target === label);
  const replies = (label) => lines.filter((l) => l.k === 'reply' && l.target === label);
  assert.ok(sends('lo').length >= 4, 'about one send per 0.25 s');
  assert.ok(sends('void').length >= 4);
  assert.ok(sends('lo').every((s) => s.ok === true && Number.isFinite(s.wall) && Number.isFinite(s.mono)));
  assert.deepEqual(sends('lo').map((s) => s.seq), sends('lo').map((_, i) => i + 1), 'sequences count up from 1');
  assert.ok(replies('lo').length >= sends('lo').length - 1, 'loopback answers');
  assert.ok(replies('lo').every((r) => r.rtt_ms >= 0 && r.rtt_ms < 1000));
  assert.equal(replies('void').length, 0, 'TEST-NET-1 never answers');
  assert.ok(lines.some((l) => l.k === 'tick'));
});

test('two targets on one address never take each other\'s replies', { skip }, async () => {
  const { lines } = await runSender(['--target', 'a=127.0.0.1', '--target', 'b=127.0.0.1',
    '--interval', '0.25', '--stagger', '0.1', '--horizon', '5'], 1300);
  for (const label of ['a', 'b']) {
    const sent = new Set(lines.filter((l) => l.k === 'send' && l.target === label).map((l) => l.seq));
    const replies = lines.filter((l) => l.k === 'reply' && l.target === label);
    assert.ok(replies.length >= sent.size - 1, `${label} gets its own replies`);
    assert.ok(replies.every((r) => !r.dup && sent.has(r.seq)), `${label}: no duplicates, no foreign sequences`);
    assert.equal(new Set(replies.map((r) => r.seq)).size, replies.length);
  }
});

test('after a pause, skipped slots are reported from the first slot that should have been sent', { skip }, async () => {
  const child = spawn(PYTHON, ['-I', SENDER_PATH, '--target', 'lo=127.0.0.1', '--interval', '0.25', '--stagger', '0', '--horizon', '5'],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await wait(600);
  child.kill('SIGSTOP');
  await wait(1200);
  child.kill('SIGCONT');
  await wait(400);
  child.kill('SIGTERM');
  await new Promise((resolve) => child.once('exit', resolve));
  const lines = out.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const skip = lines.find((l) => l.k === 'skip');
  assert.ok(skip, 'the pause was reported');
  const sends = lines.filter((l) => l.k === 'send');
  const lastBefore = sends.filter((l) => l.wall < skip.from_wall).pop();
  assert.ok(skip.from_wall - lastBefore.wall <= 0.25 + 0.05, 'the span starts one interval after the last on-time send');
  assert.ok(skip.missed >= 3);
});

test('through the probe: loopback sends finish on time, unanswered ones are lost after the horizon', { skip }, async () => {
  const records = [];
  const probe = createPingProbe({
    targets: [{ label: 'lo', address: '127.0.0.1' }, { label: 'void', address: '192.0.2.1' }],
    python: PYTHON, intervalS: 0.5, staggerS: 0.1, horizonS: 1,
  });
  probe.on('record', (r) => records.push(r));
  probe.start();
  await new Promise((resolve) => setTimeout(resolve, 3200));
  assert.equal(probe.health().alive, true);
  await probe.stop();
  const finals = (label, outcome) => records.filter((r) => r.type === 'final' && r.target === label && r.outcome === outcome);
  assert.ok(finals('lo', 'on_time').length >= 4);
  assert.ok(finals('void', 'lost').length >= 2, 'lost after the 1 s horizon');
  assert.equal(finals('lo', 'lost').length, 0);
  assert.ok(finals('void', 'unmeasured').length >= 1, 'stopping abandons what was still waiting');
});
