'use strict';

// Replays excerpts of the hand-run Nov 28 logs (09:17-09:23 and 14:38-15:05; only the LAN gateway and 1.1.1.1
// appear in them) with one oracle per detector, as the plan's acceptance checks ask.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { parseLog, replay } = require('../bin/replay');

const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name), 'utf8');
const INTERNET = fixture('ping-1.1.1.1.excerpt.log');
const GATEWAY = fixture('ping-192.168.1.1.excerpt.log');
const result = replay({ internet: [{ text: INTERNET, target: '1.1.1.1' }], gateway: { text: GATEWAY } });
const incidents = result.incidents.filter((i) => i.type === 'internet');

// The report script's measure: gaps of 5 s or more between reply arrivals, within one session.
function replyGaps(text) {
  const gaps = [];
  let prev = null;
  for (const line of text.split('\n')) {
    if (line.startsWith('PING ')) { prev = null; continue; }
    const m = /^\[(\d+\.\d+)\] .*icmp_seq=\d+.*time=[\d.]+ ms/.exec(line);
    if (!m) continue;
    const t = Number(m[1]);
    if (prev != null && t - prev >= 5) gaps.push([prev, t]);
    prev = t;
  }
  return gaps;
}

test('reply silence: every 5 s gap the report script finds is inside a single-target, beyond-the-router incident', () => {
  const gaps = replyGaps(INTERNET);
  assert.equal(gaps.length, 16, 'the excerpt holds 16 such gaps, including the 5.66 s one at 09:19:51');
  for (const [a, b] of gaps) {
    const inc = incidents.find((i) => i.start <= a + 0.001 && i.end >= b - 0.001);
    assert.ok(inc, `gap at ${a} (${(b - a).toFixed(2)} s) is covered`);
    assert.equal(inc.verdict, 'beyond_router');
    assert.equal(inc.singleTarget, true);
    assert.equal(inc.firstHop.finding, 'undetermined', 'the old logs have no first hop');
  }
  assert.ok(gaps.some(([a, b]) => Math.abs(b - a - 5.664) < 0.01));
});

test('per-send outcomes match an independent count over the log\'s sequence numbers', () => {
  let missing = 0;
  let late = 0;
  let prevSeq = null;
  for (const line of INTERNET.split('\n')) {
    if (line.startsWith('PING ')) { prevSeq = null; continue; }
    const m = /icmp_seq=(\d+).*time=([\d.]+) ms/.exec(line);
    if (!m) continue;
    const seq = Number(m[1]);
    if (prevSeq != null && seq > prevSeq + 1) missing += seq - prevSeq - 1;
    if (Number(m[2]) > 2000) late += 1;
    prevSeq = seq;
  }
  const sends = result.timelines['1.1.1.1'].sends;
  assert.equal(sends.filter((s) => s.outcome === 'late').length, late);
  // A missing reply within the horizon of the log's end could still have been coming: unmeasured, not lost.
  const end = Math.max(...sends.map((s) => s.replyWall ?? 0));
  const unmeasured = sends.filter((s) => s.outcome === 'unmeasured');
  assert.ok(unmeasured.every((s) => s.sendWall > end - 90));
  assert.equal(sends.filter((s) => s.outcome === 'lost').length + unmeasured.length, missing);
});

test('late bursts: the 15:01:40-49 burst of replies up to 55 s is observed', () => {
  const burst = result.lateBursts.find((b) => b.maxRttMs > 50000);
  assert.ok(burst);
  assert.equal(burst.count, 10);
  assert.ok(burst.to - burst.from <= 10);
  assert.ok(incidents.some((i) => i.lateBursts.includes(burst)));
});

test('the LAN gateway was never impaired, and nothing is inferred between the two excerpts', () => {
  const gw = result.timelines['lan-gateway'];
  assert.equal(gw.impaired.length, 0);
  // The excerpts are five hours apart; that time is unknown, never an incident.
  assert.ok(incidents.every((i) => i.spanS < 600));
  assert.ok(result.quorum.unknown.some(([s, e]) => e - s > 3600));
});

test('parseLog: no-answer lines, duplicates, sequence resets, and sends too close to the end to judge', () => {
  const text = [
    'PING 1.1.1.1 (1.1.1.1) 56(84) bytes of data.',
    '[1000.000000] 64 bytes from 1.1.1.1: icmp_seq=1 ttl=52 time=20.0 ms',
    '[1001.000000] 64 bytes from 1.1.1.1: icmp_seq=2 ttl=52 time=20.0 ms',
    '[1001.000100] 64 bytes from 1.1.1.1: icmp_seq=2 ttl=52 time=20.1 ms (DUP!)',
    '[1003.000000] no answer yet for icmp_seq=3',
    '[1005.000000] 64 bytes from 1.1.1.1: icmp_seq=3 ttl=52 time=3000 ms',
    '[1005.100000] 64 bytes from 1.1.1.1: icmp_seq=5 ttl=52 time=100 ms',
    '[1200.000000] 64 bytes from 1.1.1.1: icmp_seq=1 ttl=52 time=20.0 ms',
    '[1201.000000] 64 bytes from 1.1.1.1: icmp_seq=2 ttl=52 time=20.0 ms',
  ].join('\n');
  // Session 1 is old enough to judge only with a short horizon, so seq 4 is lost there.
  const { records } = parseLog(text, { target: '1.1.1.1', settings: { lateMs: 2000, horizonS: 60 } });
  const finals = records.filter((r) => r.type === 'final').map((r) => `${r.session}:${r.seq}:${r.outcome}`);
  assert.deepEqual(finals, ['1.1.1.1#1:1:on_time', '1.1.1.1#1:2:on_time', '1.1.1.1#1:3:late', '1.1.1.1#1:4:lost', '1.1.1.1#1:5:on_time',
    '1.1.1.1#2:1:on_time', '1.1.1.1#2:2:on_time']);
  const near = parseLog(text, { target: '1.1.1.1', settings: { lateMs: 2000, horizonS: 300 } }).records
    .filter((r) => r.type === 'final' && r.seq === 4);
  assert.equal(near[0].outcome, 'unmeasured', 'within the horizon of the session\'s end, a missing reply could still have come');
});

test('parseLog: a restart that begins with no-answer lines starts a new session; each session judges its own end', () => {
  const lines = ['PING 1.1.1.1 (1.1.1.1) 56(84) bytes of data.'];
  for (let k = 1; k <= 300; k += 1) if (k !== 150) lines.push(`[${1000 + k}.000000] 64 bytes from 1.1.1.1: icmp_seq=${k} ttl=52 time=20.0 ms`);
  lines.push('[5000.000000] no answer yet for icmp_seq=1');
  lines.push('[5001.000000] 64 bytes from 1.1.1.1: icmp_seq=2 ttl=52 time=20.0 ms');
  const { records } = parseLog(lines.join('\n'), { target: '1.1.1.1', settings: { lateMs: 2000, horizonS: 90 } });
  const sessions = new Set(records.map((r) => r.session));
  assert.equal(sessions.size, 2);
  const lost150 = records.find((r) => r.type === 'final' && r.seq === 150 && r.session === '1.1.1.1#1');
  assert.equal(lost150.outcome, 'lost', 'judged against its own session\'s end, not the file\'s');
  assert.ok(records.filter((r) => r.session === '1.1.1.1#2').every((r) => r.sendWall > 4900));
});
