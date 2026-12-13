'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { DEFAULT_SETTINGS, analyze, createClassifier } = require('../lib/classify');
const iv = require('../lib/intervals');

const T0 = 1_800_000_000;
const INTERNET = ['1.1.1.1', '8.8.8.8', '9.9.9.9'];
const CONFIG = { targets: { gateway: 'lan-gateway', firstHop: 'isp-first-hop', internet: INTERNET } };

// Synthetic ledger: one send per target per second for seconds [from, to). `outcome(target, k)` returns
// 'ok' (20 ms), a number (an RTT in ms), 'lost', 'error', 'unmeasured', or null (no send: the sender was down).
function ledger({ targets = ['lan-gateway', ...INTERNET], from = 0, to, outcome = () => 'ok', session = 's1' }) {
  const records = [];
  targets.forEach((target, ti) => {
    for (let k = from; k < to; k += 1) {
      const o = outcome(target, k);
      if (o == null) continue;
      const sendWall = T0 + k + ti * 0.05;
      records.push({ type: 'sent', session, target, seq: k + 1, sendWall, ok: o !== 'error' });
      const final = { type: 'final', session, target, seq: k + 1, sendWall };
      if (o === 'ok' || typeof o === 'number') {
        const rttMs = o === 'ok' ? 20 : o;
        Object.assign(final, { outcome: rttMs > 2000 ? 'late' : 'on_time', rttMs, replyWall: sendWall + rttMs / 1000 });
      } else {
        final.outcome = o;
      }
      records.push(final);
    }
  });
  return records;
}

const run = (records, now, config = CONFIG) => analyze(records, { from: T0, now: T0 + now, config });
const internetIncidents = (result) => result.incidents.filter((i) => i.type === 'internet');
const between = (k, a, b) => k >= a && k < b;

test('the quorum: two internet targets impaired at once is an incident, beyond the router while the gateway answers', () => {
  const records = ledger({ to: 200, outcome: (t, k) => (['1.1.1.1', '8.8.8.8'].includes(t) && between(k, 100, 110) ? 'lost' : 'ok') });
  const [inc, ...rest] = internetIncidents(run(records, 200));
  assert.equal(rest.length, 0);
  assert.equal(inc.verdict, 'beyond_router');
  assert.ok(Math.abs(inc.start - (T0 + 99.07)) < 0.1, 'it starts at the last reply before the silence');
  assert.ok(inc.impairedS > 10 && inc.impairedS < 11.2);
  assert.equal(inc.probes['1.1.1.1'].lost, 10);
  assert.equal(inc.probes['9.9.9.9'].lost, 0);
});

test('one target alone failing is never the quorum; the gateway failing alone is never an incident', () => {
  let result = run(ledger({ to: 200, outcome: (t, k) => (t === '1.1.1.1' && between(k, 100, 110) ? 'lost' : 'ok') }), 200);
  assert.equal(internetIncidents(result).length, 0);
  result = run(ledger({ to: 200, outcome: (t, k) => (t === 'lan-gateway' && between(k, 50, 150) ? 'lost' : 'ok') }), 200);
  assert.equal(result.incidents.length, 0, 'the router answering pings slowly is shown on its tile only');
});

test('the gateway and the quorum impaired together is the home network', () => {
  const records = ledger({ to: 200, outcome: (t, k) => (t !== '9.9.9.9' && between(k, 100, 120) ? 'lost' : 'ok') });
  const [inc] = internetIncidents(run(records, 200));
  assert.equal(inc.verdict, 'home_network');
  assert.equal(inc.firstHop, undefined, 'first-hop findings are for beyond-the-router incidents');
});

test('with the gateway unmeasured, the locality is undetermined', () => {
  const records = ledger({ to: 200, outcome: (t, k) => {
    if (t === 'lan-gateway') return between(k, 90, 130) ? null : 'ok';
    return t !== '9.9.9.9' && between(k, 100, 120) ? 'lost' : 'ok';
  } });
  assert.equal(internetIncidents(run(records, 200))[0].verdict, 'locality_undetermined');
});

test('the 5 s minimum is on elapsed time: 3 lost sends (4 s of silence) is no incident, 6 lost sends is', () => {
  const lost = (n) => ledger({ to: 200, outcome: (t, k) => (t !== 'lan-gateway' && between(k, 100, 100 + n) ? 'lost' : 'ok') });
  assert.equal(internetIncidents(run(lost(3), 200)).length, 0);
  const [inc] = internetIncidents(run(lost(6), 200));
  assert.ok(inc && inc.impairedS >= 5);
});

test('reply silence counts even when the sends are only late: a stall with three late replies is impaired throughout', () => {
  // Every target's sends at 100..102 come back 3-4 s late, so no reply arrives for about 5.7 s.
  const records = ledger({ to: 200, outcome: (t, k) => (t !== 'lan-gateway' && between(k, 100, 104) ? 4700 - (k - 100) * 1000 : 'ok') });
  const [inc] = internetIncidents(run(records, 200));
  assert.ok(inc, 'an incident');
  assert.ok(inc.impairedS >= 5, `impaired ${inc.impairedS}`);
  assert.equal(inc.probes['1.1.1.1'].late, 3);
});

test('two isolated misses at different moments never add up to an incident', () => {
  const records = ledger({ to: 200, outcome: (t, k) => ((t === '1.1.1.1' && k === 100) || (t === '8.8.8.8' && k === 110) ? 'lost' : 'ok') });
  assert.equal(run(records, 200).incidents.length, 0);
});

test('unknown time counts for nothing: it neither merges, separates, nor closes incidents', () => {
  const records = ledger({ to: 400, outcome: (t, k) => {
    if (between(k, 120, 180)) return null; // the sender was down for a minute
    return t !== 'lan-gateway' && (between(k, 100, 120) || between(k, 180, 190)) ? 'lost' : 'ok';
  } });
  const incs = internetIncidents(run(records, 400));
  assert.equal(incs.length, 1, 'merged across the unmeasured minute: no known clean time between');
  assert.ok(incs[0].unknownS >= 59);
  assert.ok(incs[0].impairedS < 35);
  // Stopped while the sender is still down: no clean time has been measured, so it is still open.
  const open = internetIncidents(run(ledger({ to: 150, outcome: (t, k) => (k >= 120 ? null : t !== 'lan-gateway' && k >= 100 ? 'lost' : 'ok') }), 150));
  assert.equal(open[0].open, true);
});

test('fewer than two internet targets measured: the quorum is unknown, not "one provider"', () => {
  const records = ledger({ to: 200, outcome: (t, k) => {
    if (t === '8.8.8.8' || t === '9.9.9.9') return between(k, 90, 160) ? null : 'ok';
    return t === '1.1.1.1' && between(k, 100, 150) ? 'lost' : 'ok';
  } });
  const result = run(records, 200);
  assert.equal(result.incidents.length, 0);
  assert.ok(iv.overlap(result.quorum.unknown, T0 + 100, T0 + 150) >= 49);
});

test('one provider: a single target down for 30 s with the others fine', () => {
  const short = run(ledger({ to: 300, outcome: (t, k) => (t === '1.1.1.1' && between(k, 100, 120) ? 'lost' : 'ok') }), 300);
  assert.equal(short.incidents.length, 0);
  const long = run(ledger({ to: 300, outcome: (t, k) => (t === '1.1.1.1' && between(k, 100, 145) ? 'lost' : 'ok') }), 300);
  assert.deepEqual(long.incidents.map((i) => [i.type, i.target]), [['one_provider', '1.1.1.1']]);
});

test('a slow period: the internet targets\' median over 500 ms for 2 minutes', () => {
  const slow = (n) => ledger({ to: 400, outcome: (t, k) => (t !== 'lan-gateway' && between(k, 100, 100 + n) ? 800 : 'ok') });
  assert.equal(run(slow(100), 400).incidents.length, 0);
  const result = run(slow(150), 400);
  assert.deepEqual(result.incidents.map((i) => i.type), ['slow']);
  assert.equal(result.incidents[0].open, false);
});

test('an incident\'s life: closed after 30 s of known clean time, finalized after the horizon, clip due 10 min after that', () => {
  const records = ledger({ to: 400, outcome: (t, k) => (t !== 'lan-gateway' && between(k, 100, 110) ? 'lost' : 'ok') });
  const at = (now) => internetIncidents(run(records.filter((r) => r.sendWall < T0 + now), now))[0];
  const live = at(120);
  assert.equal(live.open, true);
  const closed = at(150);
  assert.equal(closed.open, false);
  assert.ok(Math.abs(closed.closedAt - (closed.end + 30)) < 0.01);
  assert.equal(closed.finalized, false, 'the horizon has not passed for its last packet');
  const H = DEFAULT_SETTINGS.horizonS;
  const final = at(115 + H);
  assert.equal(final.finalized, true);
  assert.ok(Math.abs(final.finalizeAt - (final.end + H)) < 0.01);
  assert.ok(Math.abs(final.clipDueAt - (final.end + 600 + H)) < 0.01);
  assert.deepEqual(final.settings, DEFAULT_SETTINGS, 'each incident keeps the thresholds it was judged with');
});

test('a send still outstanding past the late threshold already counts as impaired', () => {
  const records = ledger({ to: 108, outcome: (t, k) => (t !== 'lan-gateway' && k >= 100 ? null : 'ok') });
  for (const target of INTERNET) {
    for (let k = 100; k < 108; k += 1) records.push({ type: 'sent', session: 's1', target, seq: k + 1, sendWall: T0 + k + 0.05, ok: true });
  }
  const [inc] = internetIncidents(run(records, 108));
  assert.ok(inc && inc.open);
  assert.ok(inc.probes['1.1.1.1'].outstanding >= 5);
});

test('late bursts: 5 replies over 10 s late arriving within 10 s', () => {
  const records = ledger({ to: 300, outcome: (t, k) => (t === '1.1.1.1' && between(k, 100, 106) ? 20000 - (k - 100) * 900 : 'ok') });
  const bursts = run(records, 300).lateBursts;
  assert.equal(bursts.length, 1);
  assert.equal(bursts[0].target, '1.1.1.1');
  assert.ok(bursts[0].count >= 5);
});

// The first hop's own behaviour during a beyond-the-router incident from 700 to 720.
function hopScenario(hop) {
  return ledger({ targets: ['lan-gateway', 'isp-first-hop', ...INTERNET], to: 900, outcome: (t, k) => {
    if (t === 'isp-first-hop') return hop(k);
    return INTERNET.includes(t) && between(k, 700, 720) ? 'lost' : 'ok';
  } });
}

test('first hop findings: also silent, also delayed, answering, each with its evidence', () => {
  const finding = (hop) => internetIncidents(run(hopScenario(hop), 900))[0].firstHop;
  const silent = finding((k) => (between(k, 700, 720) ? 'lost' : 'ok'));
  assert.equal(silent.finding, 'also_silent');
  assert.ok(silent.evidence.baselineKnownS >= 599 && silent.evidence.baselineOkS >= 599);
  assert.equal(finding((k) => (between(k, 700, 720) ? 5000 : 'ok')).finding, 'also_delayed');
  assert.equal(finding(() => 'ok').finding, 'answering');
});

test('first hop findings need coverage, an unchanged hop, and a clean baseline', () => {
  const finding = (hop, extra = []) => internetIncidents(run([...hopScenario(hop), ...extra], 900))[0].firstHop;
  assert.equal(finding((k) => (between(k, 700, 720) && k % 3 ? null : 'lost')).reason, 'coverage');
  assert.equal(finding((k) => (k < 400 ? null : between(k, 700, 720) ? 'lost' : 'ok')).reason, 'baseline_coverage');
  const hop = (wall, address) => ({ type: 'first_hop', wall: T0 + wall, address, route: 'r' });
  assert.equal(finding((k) => (between(k, 700, 720) ? 'lost' : 'ok'), [hop(10, 'a'), hop(500, 'b')]).reason, 'first_hop_changed');
  assert.equal(finding((k) => (between(k, 700, 720) ? 'lost' : 'ok'), [hop(10, 'a'), hop(500, 'a')]).finding, 'also_silent', 'rediscovering the same hop is no change');
  assert.equal(finding((k) => (between(k, 700, 720) || k % 20 === 0 ? 'lost' : 'ok')).reason, 'baseline_flaky');
  assert.equal(finding((k) => (between(k, 700, 720) ? 5000 : k % 20 === 0 ? 'lost' : 'ok')).reason, 'baseline_flaky', 'a flaky baseline blocks "also delayed" too');
  assert.equal(finding((k) => (k % 20 === 0 ? 'lost' : 'ok')).reason, 'baseline_flaky', '...and "answering"');
});

test('DNS: two failing rounds open, two good rounds close; router-only failures are Router DNS', () => {
  const pings = ledger({ to: 300 });
  const dns = (status) => {
    const out = [];
    for (let r = 0; r < 25; r += 1) {
      const wall = T0 + 10 + r * 10;
      const s = status(r);
      for (const resolver of ['router', '1.1.1.1', '8.8.8.8']) {
        out.push({ type: 'attempt', probe: 'dns', round: r, resolver, wall, ok: s === 'ok' || (s === 'router' && resolver !== 'router') });
      }
    }
    return out;
  };
  let result = run([...pings, ...dns((r) => (between(r, 5, 6) ? 'fail' : 'ok'))], 300);
  assert.equal(result.incidents.length, 0, 'one failing round is not enough');
  result = run([...pings, ...dns((r) => (between(r, 5, 9) ? 'fail' : 'ok'))], 300);
  assert.deepEqual(result.incidents.map((i) => [i.type, i.verdict, i.open]), [['dns', 'dns', false]]);
  result = run([...pings, ...dns((r) => (between(r, 5, 9) ? 'router' : 'ok'))], 300);
  assert.deepEqual(result.incidents.map((i) => i.verdict), ['router_dns']);
});

test('DNS failures during an Internet incident are folded into it', () => {
  const pings = ledger({ to: 300, outcome: (t, k) => (INTERNET.includes(t) && between(k, 100, 160) ? 'lost' : 'ok') });
  const dns = [];
  for (let r = 0; r < 25; r += 1) {
    const wall = T0 + 10 + r * 10;
    const ok = !(wall > T0 + 100 && wall < T0 + 160);
    for (const resolver of ['router', '1.1.1.1']) dns.push({ type: 'attempt', probe: 'dns', round: r, resolver, wall, ok });
  }
  const result = run([...pings, ...dns], 300);
  assert.deepEqual(result.incidents.map((i) => i.type), ['internet']);
  assert.ok(result.incidents[0].foldedDnsRounds >= 4);
});

test('Web: every endpoint failing two rounds in a row, with pings and DNS fine', () => {
  const pings = ledger({ to: 400 });
  const web = [];
  for (let r = 0; r < 12; r += 1) {
    const wall = T0 + 10 + r * 30;
    for (const endpoint of ['a', 'b']) web.push({ type: 'attempt', probe: 'web', round: r, endpoint, wall, ok: !between(r, 3, 6), step: 'tls' });
  }
  const [inc] = run([...pings, ...web], 400).incidents;
  assert.equal(inc.verdict, 'web');
  assert.deepEqual(inc.steps, ['tls']);
});

test('the running classifier reports open, closed and finalized once each, and never re-reports a finalized incident', () => {
  const records = ledger({ to: 3000, outcome: (t, k) => (t !== 'lan-gateway' && between(k, 100, 110) ? 'lost' : 'ok') })
    .sort((a, b) => a.sendWall - b.sendWall);
  const classifier = createClassifier({ config: CONFIG, windowS: 300, keepBeforeS: 60 });
  const seen = [];
  let i = 0;
  for (let now = 10; now <= 3000; now += 10) {
    while (i < records.length && records[i].sendWall < T0 + now) classifier.ingest(records[i++]);
    for (const e of classifier.evaluate(T0 + now).events) seen.push(e.event);
  }
  assert.equal(seen.filter((e) => e === 'open').length, 1);
  assert.equal(seen.filter((e) => e === 'closed').length, 1);
  assert.equal(seen.filter((e) => e === 'finalized').length, 1);
  assert.deepEqual(seen.filter((e) => e === 'withdrawn'), []);
  assert.equal(classifier.open().length, 0);
});

test('a long incident cut by the moving window after it is finalized is never reported again', () => {
  const records = ledger({ to: 1600, outcome: (t, k) => (t !== 'lan-gateway' && between(k, 200, 800) ? 'lost' : 'ok') })
    .sort((a, b) => a.sendWall - b.sendWall);
  const classifier = createClassifier({ config: CONFIG, windowS: 300, keepBeforeS: 60 });
  const seen = [];
  let i = 0;
  for (let now = 10; now <= 1600; now += 10) {
    while (i < records.length && records[i].sendWall < T0 + now) classifier.ingest(records[i++]);
    for (const e of classifier.evaluate(T0 + now).events) seen.push(`${e.event}:${e.incident?.id ?? e.id}`);
  }
  const opens = seen.filter((e) => e.startsWith('open:'));
  assert.equal(opens.length, 1, seen.join(' '));
  assert.ok(seen.some((e) => e.startsWith('finalized:')));
  assert.ok(classifier.window() > T0 + 800, 'the window has moved past the incident\'s start');
});

test('an incident never closes on provisional time and reopens: clean time counts only up to now minus the late threshold', () => {
  // Out at 100-120, fine until 150, out again: 29 s of clean time between, so it's one incident throughout.
  const records = ledger({ to: 200, outcome: (t, k) => (t !== 'lan-gateway' && (between(k, 100, 120) || k >= 150) ? 'lost' : 'ok') })
    .sort((a, b) => a.sendWall - b.sendWall);
  const classifier = createClassifier({ config: CONFIG });
  const seen = [];
  let i = 0;
  for (let now = 100; now <= 200; now += 0.5) {
    while (i < records.length && records[i].sendWall < T0 + now) classifier.ingest(records[i++]);
    for (const e of classifier.evaluate(T0 + now).events) seen.push(e.event);
  }
  assert.equal(seen.filter((e) => e === 'open').length, 1);
  assert.equal(seen.filter((e) => e === 'closed').length, 0, seen.join(' '));
});

test('a reply silence stops where measurement stops: time on both sides of a sender gap never adds up', () => {
  // 1.5 s without replies before a gap, then 0.6 s after it.
  const records = [];
  const add = (seq, sendWall, reply) => {
    records.push({ type: 'sent', session: 's', target: '1.1.1.1', seq, sendWall, ok: true });
    records.push({ type: 'final', session: 's', target: '1.1.1.1', seq, sendWall, ...(reply ? { outcome: 'on_time', rttMs: 10, replyWall: sendWall + 0.01 } : { outcome: 'unmeasured' }) });
  };
  for (let k = 0; k < 50; k += 1) add(k + 1, T0 + k, true);
  add(51, T0 + 50, false);
  records.push({ type: 'unmeasured', from: T0 + 50.5, to: T0 + 100 });
  for (let k = 100; k < 150; k += 1) add(k + 1, T0 + k + 0.6, true);
  const t = analyze(records, { from: T0, now: T0 + 150, config: { targets: { internet: ['1.1.1.1'] }, replay: true } }).timelines['1.1.1.1'];
  assert.equal(t.impaired.length, 0, JSON.stringify(t.impaired));
  assert.equal(iv.overlap(t.known, T0 + 50.5, T0 + 100), 0, 'the ledger\'s unmeasured span is never known');
});

test('a slow period does not close during an outage', () => {
  const records = ledger({ to: 600, outcome: (t, k) => {
    if (t === 'lan-gateway') return 'ok';
    if (between(k, 100, 250)) return 800;
    if (between(k, 250, 400)) return 'lost';
    return 'ok';
  } });
  const slow = run(records, 330).incidents.find((i) => i.type === 'slow');
  assert.ok(slow);
  assert.equal(slow.open, true, 'outage time is not "under the threshold"');
});

test('DNS rounds separated by stale time are not "in a row"', () => {
  const pings = ledger({ to: 4000 });
  const round = (r, wall, ok) => ['router', '1.1.1.1'].map((resolver) => ({ type: 'attempt', probe: 'dns', round: r, resolver, wall: T0 + wall, ok }));
  const result = run([...pings, ...round(1, 100, false), ...round(2, 3000, false), ...round(3, 3010, true), ...round(4, 3020, true)], 4000);
  assert.equal(result.incidents.length, 0);
});

test('one-provider incidents for different targets never hide each other', () => {
  // One provider needs the others fine, so two can't overlap in time; this checks each is reported on its own.
  const records = ledger({ to: 3000, outcome: (t, k) => ((t === '1.1.1.1' && between(k, 100, 140)) || (t === '9.9.9.9' && between(k, 300, 340)) ? 'lost' : 'ok') })
    .sort((a, b) => a.sendWall - b.sendWall);
  const classifier = createClassifier({ config: CONFIG, windowS: 300, keepBeforeS: 60 });
  const opened = [];
  let i = 0;
  for (let now = 10; now <= 3000; now += 10) {
    while (i < records.length && records[i].sendWall < T0 + now) classifier.ingest(records[i++]);
    for (const e of classifier.evaluate(T0 + now).events) if (e.event === 'open') opened.push(e.incident.target ?? e.incident.type);
  }
  assert.deepEqual(opened, ['1.1.1.1', '9.9.9.9']);
});

test('updates are throttled while an incident stays open', () => {
  const records = ledger({ to: 400, outcome: (t, k) => (t !== 'lan-gateway' && between(k, 100, 300) ? 'lost' : 'ok') })
    .sort((a, b) => a.sendWall - b.sendWall);
  const classifier = createClassifier({ config: CONFIG });
  let updates = 0;
  let i = 0;
  for (let now = 100; now <= 300; now += 2) {
    while (i < records.length && records[i].sendWall < T0 + now) classifier.ingest(records[i++]);
    updates += classifier.evaluate(T0 + now).events.filter((e) => e.event === 'update').length;
  }
  assert.ok(updates <= 25, `${updates} updates over 200 s`);
});

test('an incident open longer than the look-back keeps its id and start', () => {
  const config = { ...CONFIG, settings: { maxLookbackS: 300 } };
  const records = ledger({ to: 1000, outcome: (t, k) => (t !== 'lan-gateway' && k >= 100 ? 'lost' : 'ok') })
    .sort((a, b) => a.sendWall - b.sendWall);
  const classifier = createClassifier({ config, windowS: 120, keepBeforeS: 30 });
  const events = [];
  let i = 0;
  for (let now = 10; now <= 1000; now += 10) {
    while (i < records.length && records[i].sendWall < T0 + now) classifier.ingest(records[i++]);
    if (now === 90) classifier.ingest({ type: 'wan_load', from: T0 + 85, wall: T0 + 90, upMbps: 18, upPct: 90, downMbps: 0, downPct: 0 });
    events.push(...classifier.evaluate(T0 + now).events);
  }
  assert.equal(events.filter((e) => e.event === 'open').length, 1);
  assert.equal(events.filter((e) => e.event === 'withdrawn').length, 0);
  const [open] = classifier.open();
  assert.ok(open.start < T0 + 101 && open.lookbackCapped);
  assert.equal(open.wanLoad.before.upMbps, 18);
  assert.equal(open.wanLoad.during, null);
});

test('a DNS incident spanning an Internet incident stays one incident: folded rounds still count for staleness', () => {
  const pings = ledger({ to: 600, outcome: (t, k) => (INTERNET.includes(t) && between(k, 200, 300) ? 'lost' : 'ok') });
  const dns = [];
  for (let r = 0; r < 55; r += 1) {
    const wall = T0 + 50 + r * 10;
    const ok = !(wall > T0 + 150 && wall < T0 + 400);
    for (const resolver of ['router', '1.1.1.1']) dns.push({ type: 'attempt', probe: 'dns', round: r, resolver, wall, ok });
  }
  const dnsIncidents = run([...pings, ...dns], 600).incidents.filter((i) => i.type === 'dns');
  assert.equal(dnsIncidents.length, 1, JSON.stringify(dnsIncidents.map((i) => [i.start - T0, i.end - T0, i.interrupted])));
  assert.equal(dnsIncidents[0].interrupted, false);
});

test('a burst of held replies released just after the quorum recovers belongs to the incident', () => {
  // 1.1.1.1 and 8.8.8.8 silent from 100; 8.8.8.8 recovers at 140, 1.1.1.1's held replies all land at about 141.
  const records = ledger({ to: 300, outcome: (t, k) => {
    if (t === '8.8.8.8' && between(k, 100, 140)) return 'lost';
    if (t === '1.1.1.1' && between(k, 100, 140)) return (141 - k) * 1000 + 40;
    return 'ok';
  } });
  const [inc] = internetIncidents(run(records, 300));
  assert.ok(inc);
  assert.ok(inc.lateBursts.some((b) => b.target === '1.1.1.1' && b.count >= 5), JSON.stringify(inc.lateBursts));
});

test('a tuned late threshold judges replies by their RTT, whatever the ledger labelled them', () => {
  // 2.5 s replies on two internet targets for 10 s: late under the 2 s default, on time with lateMs 3000.
  const records = ledger({ to: 200, outcome: (t, k) => (['1.1.1.1', '8.8.8.8'].includes(t) && between(k, 100, 110) ? 2500 : 'ok') });
  assert.equal(internetIncidents(run(records, 200)).length, 1);
  const tuned = { ...CONFIG, settings: { lateMs: 3000 } };
  assert.equal(internetIncidents(run(records, 200, tuned)).length, 0);
});

test('stall checks count attempts started in impaired seconds, not merged gaps or recovery', () => {
  const records = ledger({ to: 320, outcome: (t, k) => INTERNET.includes(t)
    && (between(k, 100, 110) || between(k, 125, 135)) ? 'lost' : 'ok' });
  const check = (k, probe, detail) => records.push({ type: 'attempt', wall: T0 + k, probe, ok: false, ...detail });
  check(105, 'dns', { resolver: 'router', ok: true, ms: 1.2 });
  check(105, 'dns', { resolver: 'private.example', step: 'dns', ms: 2000 });
  check(105, 'dns', { resolver: 'other', ok: true, ms: 31 });
  check(116, 'web', { step: 'tls' }); // healthy gap between two stalls
  check(126, 'web', { step: 'connect', endpoint: 'private.example', code: 'private-error' });
  check(126, 'web', { step: 'private-error' });
  check(132, 'web', { ok: true, ms: 400 });
  check(141, 'dns', { resolver: 'router' }); // closed later, but no longer impaired
  const [inc, ...more] = internetIncidents(run(records, 320));
  assert.equal(more.length, 0);
  assert.deepEqual(inc.stallChecks, {
    routerDns: { attempts: 1, failed: 0, maxOkMs: 1.2 },
    publicDns: { attempts: 2, failed: 1, maxOkMs: 31 },
    web: { attempts: 3, failed: 2, maxOkMs: 400, steps: ['connect'] },
  });
  const [none] = internetIncidents(run(records.filter((r) => r.type !== 'attempt'), 320));
  assert.equal(none.stallChecks.web.attempts, 0);
  assert.equal(none.stallChecks.web.maxOkMs, null);
});
