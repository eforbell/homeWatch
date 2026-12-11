'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { DEFAULT_SETTINGS, analyze } = require('../lib/classify');
const { createStatusTracker, liveSilence } = require('../lib/status');
const { duration, statusText } = require('../lib/status-text');

const T0 = 1_800_000_000; // 2027-01-15 08:00 UTC
const INTERNET = ['1.1.1.1', '8.8.8.8', '9.9.9.9'];
const CONFIG = { targets: { gateway: 'lan-gateway', internet: INTERNET } };
const H = DEFAULT_SETTINGS.horizonS;

// One send per target per second. outcome(target, k): 'ok', a late RTT in ms, 'lost', or null (not measured).
// records(now) gives only what would be known live at `now`: a reply once it has arrived, a loss once the
// horizon has passed.
function world({ to, outcome = () => 'ok', dns = null }) {
  const all = [];
  ['lan-gateway', ...INTERNET].forEach((target, ti) => {
    for (let k = 0; k < to; k += 1) {
      const o = outcome(target, k);
      if (o == null) continue;
      const sendWall = T0 + k + ti * 0.05;
      all.push({ known: sendWall, rec: { type: 'sent', session: 's', target, seq: k, sendWall, ok: true } });
      if (o === 'lost') all.push({ known: sendWall + H + 1, rec: { type: 'final', session: 's', target, seq: k, sendWall, outcome: 'lost' } });
      else {
        const rttMs = o === 'ok' ? 20 : o;
        all.push({ known: sendWall + rttMs / 1000, rec: { type: 'final', session: 's', target, seq: k, sendWall, outcome: rttMs > 2000 ? 'late' : 'on_time', rttMs, replyWall: sendWall + rttMs / 1000 } });
      }
    }
  });
  if (dns) {
    for (let r = 0; r * 10 < to; r += 1) {
      const wall = T0 + r * 10;
      for (const resolver of ['router', '1.1.1.1', '8.8.8.8']) all.push({ known: wall + 0.1, rec: { type: 'attempt', probe: 'dns', round: r, resolver, wall, ok: dns(r, resolver) } });
    }
  }
  return (now) => all.filter((x) => x.known <= now).map((x) => x.rec);
}

// Steps a tracker through the world every 2 s from `from` to `to`; returns the status at each step.
function walk(w, from, to, { tracker = createStatusTracker({ internet: INTERNET }), lastProblem = null } = {}) {
  const seen = [];
  for (let t = from; t <= to; t += 2) {
    const now = T0 + t;
    const result = analyze(w(now), { from: Math.max(T0, now - 1800), now, config: CONFIG });
    seen.push({ t, ...tracker.update(result, now, { lastProblem }) });
  }
  return seen;
}
const at = (seen, t) => seen.find((s) => s.t === t);

test('working: everything answering', () => {
  const seen = walk(world({ to: 200 }), 30, 120);
  assert.ok(seen.every((s) => s.status === 'working'));
});

test('a 20 s stall is "stalling now", never "down"; a stall past 30 s of silence is down, then a recovery line', () => {
  const short = walk(world({ to: 400, outcome: (t, k) => (INTERNET.includes(t) && k >= 100 && k < 120 ? 'lost' : 'ok') }), 60, 200);
  assert.ok(short.some((s) => s.status === 'unreliable' && s.mode === 'stalling_now'));
  assert.ok(!short.some((s) => s.status === 'down'), 'never down for a 20 s stall');

  const long = walk(world({ to: 400, outcome: (t, k) => (INTERNET.includes(t) && k >= 100 && k < 160 ? 'lost' : 'ok') }), 60, 240);
  assert.equal(at(long, 120).status, 'unreliable', '20 s in: stalling');
  const down = at(long, 140);
  assert.deepEqual([down.status, down.locality], ['down', 'beyond_router']);
  assert.ok(Math.abs(down.since - (T0 + 99)) < 1, 'it seems to have started at the last reply');
  const after = long.find((s) => s.t > 160 && s.status !== 'down');
  assert.ok(after);
  // Once the run's triggers settle it shows the recovery or stays unreliable (the stall counts as an incident).
  assert.ok(['working', 'unreliable'].includes(after.status));
});

test('the router silent and every internet target silent is a home network problem', () => {
  const seen = walk(world({ to: 300, outcome: (t, k) => (k >= 100 && k < 160 ? 'lost' : 'ok') }), 60, 150);
  const s = at(seen, 140);
  assert.deepEqual([s.status, s.mode], ['home_network', 'silent']);
});

test('fewer than two internet targets measured: Home Watch can\'t tell', () => {
  const seen = walk(world({ to: 300, outcome: (t, k) => ((t === '8.8.8.8' || t === '9.9.9.9') && k >= 100 ? null : 'ok') }), 60, 160);
  assert.equal(at(seen, 150).status, 'not_measuring');
});

test('repeated short stalls make an Unreliable run; it ends after 15 minutes of measured quiet with a recovery line', () => {
  const stalls = (t, k) => (INTERNET.includes(t) && ((k >= 100 && k < 108) || (k >= 160 && k < 168)) ? 'lost' : 'ok');
  const tracker = createStatusTracker({ internet: INTERNET });
  const seen = walk(world({ to: 1400, outcome: stalls }), 60, 1300, { tracker });
  const run = at(seen, 240);
  assert.equal(run.status, 'unreliable');
  assert.equal(run.mode, 'run');
  assert.equal(run.stalls, 2);
  const recovered = seen.find((s) => s.t > 240 && s.status === 'working');
  assert.ok(recovered, 'it ends');
  assert.equal(recovered.recovery.kind, 'unreliable');
  assert.ok(recovered.t - 168 >= 900, `only after 15 minutes of quiet (${recovered.t - 168} s)`);
});

test('a sender gap during a run shows "can\'t tell", keeps the run, and doesn\'t count as quiet', () => {
  const outcome = (t, k) => {
    if (INTERNET.includes(t) && ((k >= 100 && k < 108) || (k >= 160 && k < 168))) return 'lost';
    if (k >= 300 && k < 900) return null; // the sender was down for 10 minutes
    return 'ok';
  };
  const tracker = createStatusTracker({ internet: INTERNET });
  const seen = walk(world({ to: 1500, outcome }), 60, 1400, { tracker });
  assert.equal(at(seen, 600).status, 'not_measuring');
  const back = at(seen, 920);
  assert.equal(back.status, 'unreliable', 'the run survives the gap');
  const recovered = seen.find((s) => s.t > 920 && s.status === 'working');
  assert.ok(!recovered || recovered.t >= 900 + 900, 'the gap never counted as quiet');
});

test('websites not loading: every resolver failing, pings fine', () => {
  const seen = walk(world({ to: 300, dns: (r) => !(r >= 10 && r < 20) }), 60, 200);
  const s = at(seen, 160);
  assert.deepEqual([s.status, s.kind], ['websites', 'dns']);
});

test('the words: fixed sentences in the household timezone', () => {
  const tz = 'America/New_York';
  const since = T0 + 3600 * 7 + 42 * 60; // 10:42 am New York
  const now = since + 12 * 60;
  assert.match(statusText({ status: 'down', locality: 'beyond_router', since, at: now }, { timeZone: tz }).sentence,
    /^The internet is down\. It seems to have started at 10:42 am, 12 minutes ago\. The router answers locally/);
  assert.match(statusText({ status: 'unreliable', mode: 'stalling_now', since, replyS: 12, at: now }, { timeZone: tz }).sentence,
    /stalling right now: replies are taking 12 s/);
  assert.match(statusText({ status: 'working', recovery: { kind: 'down', at: now, sinceS: 720 }, at: now }, { timeZone: tz }).sentence,
    /Back since 10:54 am, after 12 minutes down\./);
  assert.match(statusText({ status: 'working', lastProblem: { at: since, durationS: 30 }, at: now }, { timeZone: tz }).sentence,
    /Last problem: 10:42 am today, 30 s\./);
  assert.equal(statusText({ status: 'not_measuring', at: now }).tone, 'unknown');
  assert.deepEqual([duration(45), duration(120), duration(3900)], ['45 s', '2 minutes', '1 hour 5 minutes']);
});

test('after a long outage the page says "Back since ..., after N down", not a run of stalls', () => {
  const seen = walk(world({ to: 900, outcome: (t, k) => (INTERNET.includes(t) && k >= 100 && k < 400 ? 'lost' : 'ok') }), 60, 800);
  assert.ok(seen.some((s) => s.status === 'down'));
  const after = seen.filter((s) => s.t > 410);
  assert.ok(after.every((s) => s.status === 'working'), [...new Set(after.map((s) => s.status))].join(','));
  assert.equal(after[0].recovery.kind, 'down');
  assert.ok(after[0].recovery.sinceS > 280 && after[0].recovery.sinceS < 340, `${after[0].recovery.sinceS}`);
});

test('"stalling right now" needs live evidence: never while an incident only waits out its close', () => {
  const seen = walk(world({ to: 400, outcome: (t, k) => (INTERNET.includes(t) && k >= 100 && k < 120 ? 'lost' : 'ok') }), 60, 200);
  const tail = seen.filter((s) => s.t >= 124 && s.t <= 148);
  assert.ok(tail.length > 5);
  assert.ok(tail.every((s) => s.mode !== 'stalling_now'), tail.map((s) => `${s.t}:${s.status}/${s.mode}`).join(' '));
});

test('an Unreliable recovery line shows for 30 minutes after the run ends', () => {
  const stalls = (t, k) => (INTERNET.includes(t) && ((k >= 100 && k < 108) || (k >= 160 && k < 168)) ? 'lost' : 'ok');
  const seen = walk(world({ to: 3400, outcome: stalls }), 60, 3300);
  const firstWorking = seen.find((s) => s.t > 240 && s.status === 'working');
  assert.equal(firstWorking.recovery.kind, 'unreliable');
  const shown = seen.filter((s) => s.status === 'working' && s.recovery);
  const span = shown[shown.length - 1].t - shown[0].t;
  assert.ok(span >= 1790 && span <= 1810, `shown for ${span} s`);
});

test('silence counts measured time only: a sender gap doesn\'t make a target look silent', () => {
  const timeline = { known: [[T0, T0 + 100], [T0 + 500, T0 + 503]], replies: [{ wall: T0 + 99, rttMs: 20 }] };
  // Two seconds into a new measured stretch, the last reply (before the gap) is 403 s old: silence is 2 s.
  assert.ok(Math.abs(liveSilence(timeline, T0 + 502) - 2) < 1e-9);
  assert.equal(liveSilence(timeline, T0 + 300), null, 'not measured now');
  assert.ok(Math.abs(liveSilence(timeline, T0 + 99.5) - 0.5) < 1e-9, 'within a stretch: since the last reply');
});

test('an incident kept open by repeated stalls after a Down is never shown as Working', () => {
  // 100 s of total loss, then a 20 s stall every 35 s for 400 s: the stalls keep merging into the open incident.
  const outcome = (t, k) => {
    if (!INTERNET.includes(t)) return 'ok';
    if (k >= 100 && k < 200) return 'lost';
    if (k >= 200 && k < 600 && (k - 200) % 35 < 20) return 'lost';
    return 'ok';
  };
  const seen = walk(world({ to: 900, outcome }), 60, 600);
  assert.ok(seen.some((s) => s.status === 'down'));
  // The outage ends at 220 and the next stall begins at 235: the healthy seconds between are honestly "working".
  // From the first stall on, a run holds "unreliable" through the healthy gaps between stalls.
  const stalling = seen.filter((s) => s.t >= 240 && s.t <= 590 && s.status === 'working');
  assert.deepEqual(stalling.map((s) => s.t), [], 'never "working" while it keeps stalling');
  assert.ok(seen.filter((s) => s.t >= 240 && s.t <= 590).every((s) => s.status === 'unreliable'));
});

test('tuned "Down" silence applies, and returning it to the default reaches the tracker', () => {
  const w = world({ to: 400, outcome: (t, k) => (INTERNET.includes(t) && k >= 100 && k < 160 ? 'lost' : 'ok') });
  const tracker = createStatusTracker({ internet: INTERNET, options: { downSilenceS: 45 } });
  assert.notEqual(at(walk(w, 60, 136, { tracker }), 136).status, 'down', '36 s silent, 45 s tuned');
  tracker.setOptions({});
  assert.equal(at(walk(w, 138, 138, { tracker }), 138).status, 'down', 'back to the 30 s default');
});

test('a silent gateway and two silent public targets do not establish a responsive router', () => {
  const w = world({ to: 200, outcome: (t, k) => t !== INTERNET[2] && k >= 100 ? 'lost' : 'ok' });
  const [s] = walk(w, 140, 140);
  assert.equal(s.status, 'down');
  assert.equal(s.locality, 'undetermined');
});
