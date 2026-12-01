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

// Runs the ledger over `input`. `start` is when the run began (the first line's date is taken from it); `status` is
// the exit expected (3: the run stopped itself at a time jump); `tickFile`, when given, gates what's written.
function ledger(input, { interval = 0.2, target = 'home-server', epoch = 3, start, status = 0, tickFile = '' } = {}) {
  const first = /^(\d\d):(\d\d):(\d\d\.\d+)/m.exec(input);
  const begin = start ?? (DAY + Number(first[1]) * 3600 + Number(first[2]) * 60 + Number(first[3]));
  const out = spawnSync('awk', ['-v', `target=${target}`, '-v', `interval=${interval}`, '-v', `boot=${BOOT}`, '-v', `epoch=${epoch}`,
    '-v', `start=${begin}`, '-v', `tickFile=${tickFile}`, '-f', LEDGER], { input, encoding: 'utf8' });
  assert.equal(out.status, status, out.stderr);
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
  const minutes = ledger(pingRun({ start, seconds: 200, interval: 1 }), { interval: 1, target: 'lan-gateway', start });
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

// A run with a hole in its output: `holeAt` seconds in, everything stops for `holeS` seconds (the Mac slept, or the
// clock jumped forward). A negative hole is the clock stepping back.
function runWithHole({ start, seconds, holeAt, holeS, interval = 0.2 }) {
  const before = pingRun({ start, seconds: holeAt, interval, rtt: (i) => (i === Math.floor(holeAt / interval) - 1 ? null : 4) });
  const after = pingRun({ start: start + holeAt + holeS, seconds: seconds - holeAt, interval });
  return before + after.split('\n').slice(1).join('\n');
}

test('a sleep stops the run: no fake missed minutes, no fake loss, nothing after it', () => {
  const start = onSlot(DAY + 20000);
  const minutes = ledger(runWithHole({ start, seconds: 200, holeAt: 150, holeS: 3600 }), { start, status: 3 });
  assert.ok(minutes.every((m) => m.missed === 0 && m.timedOut === 0), JSON.stringify(minutes.map((m) => [m.missed, m.timedOut])));
  assert.ok(minutes.every((m) => m.t < start + 150), 'nothing from after the gap');
  assert.ok(minutes.length >= 1);
});

test('a forward clock step mid-minute, or a backward one, stops the run before that minute is written', () => {
  const start = onSlot(DAY + 30000 - 125);
  const forward = ledger(runWithHole({ start, seconds: 180, holeAt: 115, holeS: 10 }), { start, status: 3 });
  assert.ok(forward.every((m) => m.missed === 0));
  assert.ok(forward.every((m) => m.t + 60 <= start + 115), 'the minute the step landed in is never written');
  const back = ledger(runWithHole({ start, seconds: 180, holeAt: 115, holeS: -30 }), { start, status: 3 });
  assert.ok(back.every((m) => m.t + 60 <= start + 115));
});

test('minutes wait for the supervisor to vouch for the clock past them', () => {
  const fs = require('fs');
  const os = require('os');
  const start = onSlot(DAY + 40000);
  const tickFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hw-tick-')), 'tick');
  fs.writeFileSync(tickFile, `${start}\n`); // vouched only up to the start: nothing may be written
  assert.equal(ledger(pingRun({ start, seconds: 200 }), { start, tickFile }).length, 0);
  fs.writeFileSync(tickFile, `${start + 1000}\n`);
  assert.ok(ledger(pingRun({ start, seconds: 200 }), { start, tickFile }).length >= 2);
});

test("the first line's date is the one nearest the run's start (a run started just before midnight)", () => {
  const start = onSlot(DAY + 86400 - 0.1, 1);
  const minutes = ledger(pingRun({ start: start + 0.2, seconds: 200, interval: 1 }), { interval: 1, start });
  assert.ok(minutes.every((m) => m.t >= DAY + 86400 - 60), 'filed after midnight, not a day early');
});

test('sends refused once ARP gives up ("sendto: Host is down", no request line) count as loss, not missed', () => {
  const start = onSlot(DAY + 50000, 1);
  const lines = ['PING 192.168.1.20 (192.168.1.20): 56 data bytes'];
  for (let i = 0; i < 200; i += 1) {
    const at = start + i;
    if (i < 20) lines.push(`${stamp(at)} 64 bytes to 192.168.1.20: icmp_seq=${i}`, ...(i < 5 ? [`${stamp(at + 0.003)} 64 bytes from 192.168.1.20: icmp_seq=${i} ttl=64 time=3.000 ms`] : []));
    else lines.push('ping: sendto: Host is down');
    if (i >= 6) lines.push(`${stamp(at + 0.001)} Request timeout for icmp_seq ${i - 1}`);
  }
  const minutes = ledger(`${lines.join('\n')}\n`, { interval: 1, target: 'home-server', start });
  const total = minutes.reduce((a, m) => ({ answered: a.answered + m.answered, timedOut: a.timedOut + m.timedOut, missed: a.missed + m.missed }), { answered: 0, timedOut: 0, missed: 0 });
  assert.equal(total.answered, 5);
  assert.equal(total.missed, 0, 'a host that is down is loss');
  assert.ok(total.timedOut > 100, JSON.stringify(total));
});
