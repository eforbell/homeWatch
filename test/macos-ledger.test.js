'use strict';

// The macOS probe's slot ledger (probes/macos/ledger.awk), fed synthetic ping output. It runs under the system awk:
// BWK awk on macOS, mawk or gawk on Linux, so it stays POSIX.

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');

const { invalid } = require('../lib/probe-ingest');
const { bucketOf } = require('../lib/summary');

const LEDGER = path.join(__dirname, '..', 'probes', 'macos', 'ledger.awk');
const DAY = 1_800_000_000 - (1_800_000_000 % 86400); // a UTC midnight
const BOOT = DAY - 3 * 86400 + 0.25;                  // booted three days ago, a quarter second past the second

const stamp = (wall) => {
  const s = ((wall - DAY) % 86400 + 86400) % 86400;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = (s % 60).toFixed(6).padStart(9, '0');
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${sec}`;
};

// A ping run from `start` for `seconds`: one request every `interval`, replied after rtt(i) ms (null: no reply).
// `skip(i)` leaves a send out entirely (ping stalled). Lines come out in time order.
function pingRun({ start, seconds, interval = 0.2, rtt = () => 5, skip = () => false, address = '192.168.1.20' }) {
  const events = [];
  let seq = 0;
  for (let i = 0; i * interval < seconds; i += 1) {
    if (skip(i)) continue;
    const at = start + i * interval;
    const q = seq++ % 65536;
    events.push([at, `${stamp(at)} 64 bytes to ${address}: icmp_seq=${q}`]);
    const r = rtt(i);
    if (r != null) events.push([at + r / 1000, `${stamp(at + r / 1000)} 64 bytes from ${address}: icmp_seq=${q} ttl=64 time=${r.toFixed(3)} ms`]);
  }
  events.sort((a, b) => a[0] - b[0]);
  return `PING ${address} (${address}): 56 data bytes\n${events.map((e) => e[1]).join('\n')}\n`;
}

function ledger(input, { interval = 0.2, target = 'home-server', epoch = 3, day = DAY } = {}) {
  const out = spawnSync('awk', ['-v', `target=${target}`, '-v', `interval=${interval}`, '-v', `boot=${BOOT}`, '-v', `epoch=${epoch}`, '-v', `day=${day}`, '-f', LEDGER], { input, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  return out.stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// A start time that falls exactly on a slot (boot + n * interval) at a minute boundary's neighbourhood.
const onSlot = (t, interval = 0.2) => BOOT + Math.round((t - BOOT) / interval) * interval;

test('whole minutes: 300 answered slots each, valid for the server, written only once over', () => {
  const start = onSlot(DAY + 3600);
  const minutes = ledger(pingRun({ start, seconds: 190, rtt: (i) => (i % 2 ? 4 : 6) }));
  assert.ok(minutes.length >= 2);
  for (const m of minutes) assert.equal(invalid({ v: 1, seq: 1, state: 'home', minutes: [m] }), null, JSON.stringify(m).slice(0, 200));
  const full = minutes.find((m) => m.scheduled === 300);
  assert.ok(full, 'a whole minute has 300 slots');
  assert.equal(full.answered, 300);
  assert.equal(full.jitterPairs, 299);
  assert.equal(full.jitterSum, 299 * 2, 'alternating 4 and 6 ms: 2 ms per pair');
  assert.equal(full.t % 60, 0);
  assert.equal(full.epoch, 3);
  assert.deepEqual(Object.keys(full.hist).map(Number).sort((a, b) => a - b), [bucketOf(4), bucketOf(6)].sort((a, b) => a - b));
  // The last minute isn't 4 s past its end when the run stops: it's never written.
  const last = minutes[minutes.length - 1];
  assert.ok(last.t + 64 <= start + 190 + 2);
});

test('timeouts are loss, a stall is missed, a late reply is too late, and loss runs touch the edges', () => {
  const start = onSlot(DAY + 7200 - 1); // a second before a minute boundary
  const minutes = ledger(pingRun({
    start,
    seconds: 140,
    // Slots 5..9 of the run: silent (timed out). Slot 20: answered after 2.5 s (too late). Slots 100..109: never sent.
    rtt: (i) => (i >= 5 && i <= 9 ? null : i === 20 ? 2500 : 3),
    skip: (i) => i >= 100 && i <= 109,
  }));
  const first = minutes[0];
  assert.equal(first.scheduled, 5, 'the run started a second before the boundary: a five-slot minute');
  const second = minutes[1];
  assert.equal(second.timedOut, 6, 'five silent slots and one late reply');
  assert.equal(second.missed, 10, 'the stall: not loss');
  assert.equal(second.answered + second.timedOut + second.missed, second.scheduled);
  assert.equal(second.lossRunStart, 5, 'the silent run opens the minute');
  assert.equal(second.lossRunMax, 5);
  assert.equal(second.first.outcome, 'timed_out');
});

test('spikes, min and max, and the edges carry round trips', () => {
  const start = onSlot(DAY + 10800);
  const minutes = ledger(pingRun({ start, seconds: 130, rtt: (i) => (i % 50 === 0 ? 150 : 2.5) }));
  const full = minutes.find((m) => m.scheduled === 300);
  assert.equal(full.spikes, 6);
  assert.equal(full.maxRtt, 150);
  assert.equal(full.minRtt, 2.5);
  assert.equal(full.first.outcome, 'answered');
  assert.ok(Number.isFinite(full.first.rttMs));
  assert.ok(full.last.slot - full.first.slot === 299, 'slots are consecutive numbers across the minute');
});

test('a run across UTC midnight keeps counting; a 1 s target works too', () => {
  const start = onSlot(DAY + 86400 - 70, 1);
  const minutes = ledger(pingRun({ start, seconds: 200, interval: 1 }), { interval: 1, target: 'lan-gateway' });
  const ts = minutes.map((m) => m.t);
  assert.ok(ts.includes(DAY + 86400), 'the minute after midnight');
  assert.ok(ts.every((t, i) => i === 0 || t === ts[i - 1] + 60), 'consecutive minutes');
  assert.ok(minutes.some((m) => m.scheduled === 60));
});

test("ping's slow timer (0.2027 s for 0.2 s) isn't counted as missed; a real stall still is", () => {
  const start = onSlot(DAY + 14400);
  const minutes = ledger(pingRun({ start, seconds: 200, interval: 0.2027, skip: (i) => i >= 400 && i < 405 }));
  const whole = minutes.filter((m) => m.scheduled > 250);
  assert.ok(whole.length >= 2);
  assert.equal(whole[0].missed, 0, 'drift alone: nothing missed');
  assert.equal(minutes.reduce((n, m) => n + m.missed, 0), 5, 'the five-send stall');
});
