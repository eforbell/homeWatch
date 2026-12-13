'use strict';

// The classifier (docs/plan-phase-1.md, "Where does it break?"): from the ledger's records, each probe's
// timeline as millisecond intervals, the internet quorum by sweeping those intervals, and the incidents with
// their verdicts and evidence.
//
// analyze() is pure: records in, timelines and incidents out, for one window ending at `now`. The service
// re-runs it as records arrive (createClassifier, below, turns successive results into journal events); the
// replay tool runs it once over a whole log.
//
// Records read (everything else is ignored):
//   sent / final            the ping ledger (lib/ping-probe.js)
//   attempt                 { probe: 'dns'|'web', round, resolver|endpoint, wall, ok, step? }  (slice 6)
//   first_hop               { wall, address, route }: a validated first hop, or address null    (slice 6)

const iv = require('./intervals');
const { rateIntervals, incidentLoad, beforeOnly } = require('./wan-load');

const DEFAULT_SETTINGS = Object.freeze({
  intervalS: 1,
  lateMs: 2000,
  // The worst held reply seen so far was 76 s (Nov 30): a send waits two minutes before it counts as lost.
  horizonS: 120,
  slowMsGateway: 50,
  slowMsBeyond: 500,
  incidentMinS: 5,
  incidentMergeS: 30,
  incidentCloseS: 30,
  oneProviderMinS: 30,
  slowPeriodS: 120,
  dnsIntervalS: 10,
  webIntervalS: 30,
  freshnessFactor: 2,
  firstHopBaselineS: 600,
  firstHopCoverage: 0.9,
  firstHopShare: 0.8,
  firstHopBaselineOk: 0.99,
  lateBurstMs: 10000,
  lateBurstCount: 5,
  lateBurstWithinS: 10,
  clipTailS: 600,
  slowBridgeS: 10,
  maxLookbackS: 6 * 3600,
});

const VERDICT_ORDER = ['home_network', 'beyond_router', 'locality_undetermined'];

// ---------------------------------------------------------------------------------------------- ping timelines

function collectSends(records) {
  const sends = new Map();
  for (const rec of records) {
    if (rec.type !== 'sent' && rec.type !== 'final') continue;
    const key = `${rec.session}|${rec.target}|${rec.seq}`;
    const entry = sends.get(key) || { target: rec.target, seq: rec.seq, session: rec.session, sendWall: rec.sendWall, ok: true };
    if (rec.type === 'sent') entry.ok = rec.ok !== false;
    if (rec.type === 'final') {
      entry.outcome = rec.outcome;
      if (rec.rttMs != null) entry.rttMs = rec.rttMs;
      if (rec.replyWall != null) entry.replyWall = rec.replyWall;
    }
    sends.set(key, entry);
  }
  const byTarget = new Map();
  for (const entry of sends.values()) {
    if (!byTarget.has(entry.target)) byTarget.set(entry.target, []);
    byTarget.get(entry.target).push(entry);
  }
  for (const list of byTarget.values()) list.sort((a, b) => a.sendWall - b.sendWall);
  return byTarget;
}

// A send's outcome as of `now`: final if known, otherwise provisional.
// On time or late is judged here, from the reply's RTT against the current late threshold (a tunable setting), not
// taken from the ledger's label, which used the sender's fixed default.
function outcomeAt(send, now, lateS) {
  if ((send.outcome === 'on_time' || send.outcome === 'late') && Number.isFinite(send.rttMs)) {
    return send.rttMs / 1000 > lateS ? 'late' : 'on_time';
  }
  if (send.outcome) return send.outcome;
  if (send.ok === false) return 'error';
  return now - send.sendWall > lateS ? 'outstanding_late' : 'pending';
}

// One ping target's timeline over [from, now].
//   known     time the target was being measured: each send's slot, up to the next send (at most 2 intervals)
//   impaired  bad slots (lost, late, error, or outstanding past the late threshold) plus reply silences
//   lost      slots with no reply at all (lost, error, or still outstanding past the late threshold)
//   late      slots whose reply came late
//   slow      on-time slots over the slow threshold, outside impaired time
function pingTimeline(sends, { from, now, settings, slowMs, unmeasured = [] }) {
  const lateS = settings.lateMs / 1000;
  const cap = 2 * settings.intervalS;
  const known = [];
  const bad = [];
  const lost = [];
  const late = [];
  const slow = [];
  const replies = [];
  for (let i = 0; i < sends.length; i += 1) {
    const send = sends[i];
    const next = i + 1 < sends.length ? sends[i + 1].sendWall : Infinity;
    const start = Math.max(send.sendWall, from);
    const end = Math.min(next, send.sendWall + cap, now);
    const outcome = outcomeAt(send, now, lateS);
    if (send.replyWall != null && (outcome === 'on_time' || outcome === 'late')) replies.push({ wall: send.replyWall, rttMs: send.rttMs });
    if (end <= start || outcome === 'unmeasured') continue;
    const slot = [start, end];
    known.push(slot);
    if (outcome === 'lost' || outcome === 'error' || outcome === 'outstanding_late') { bad.push(slot); lost.push(slot); }
    else if (outcome === 'late') { bad.push(slot); late.push(slot); }
    else if (outcome === 'on_time' && send.rttMs > slowMs) slow.push(slot);
  }
  // Time the ledger says nobody was measuring (sender gaps, skipped slots) is never known, even inside a
  // slot's two-interval cap.
  const knownSet = iv.subtract(iv.normalize(known), unmeasured);
  replies.sort((a, b) => a.wall - b.wall);

  // Reply silence, within each measured stretch: the time from the last reply (or from the stretch's start)
  // to the next reply (or the stretch's end) is impaired once it reaches the late threshold. It counts from the
  // last reply, so it reaches back at most that far, and it stops where measurement stops: time on both sides of
  // a gap never adds up.
  const silence = [];
  let r = 0;
  for (const [a, b] of knownSet) {
    let prev = a;
    while (r < replies.length && replies[r].wall < a) r += 1;
    while (r < replies.length && replies[r].wall < b) {
      if (replies[r].wall - prev >= lateS) silence.push([prev, replies[r].wall]);
      prev = replies[r].wall;
      r += 1;
    }
    if (b - prev >= lateS) silence.push([prev, b]);
  }

  const impaired = iv.intersect(iv.union(bad, silence), knownSet);
  return {
    known: knownSet,
    impaired,
    lost: iv.normalize(lost),
    late: iv.normalize(late),
    slow: iv.subtract(iv.normalize(slow), impaired),
    replies: replies.filter((r) => r.wall >= from && r.wall <= now),
    sends,
  };
}

// ----------------------------------------------------------------------------------------------- DNS and Web

// Attempts grouped into rounds (one round queries every resolver, or every endpoint). A round's span runs to
// the next round, within the freshness limit.
function rounds(records, probe, intervalS, freshnessFactor, now) {
  const byRound = new Map();
  for (const rec of records) {
    if (rec.type !== 'attempt' || rec.probe !== probe || !Number.isFinite(rec.wall)) continue;
    const id = rec.round ?? rec.wall;
    if (!byRound.has(id)) byRound.set(id, { wall: rec.wall, attempts: [] });
    const round = byRound.get(id);
    round.wall = Math.min(round.wall, rec.wall);
    round.attempts.push(rec);
  }
  const list = [...byRound.values()].sort((a, b) => a.wall - b.wall);
  list.forEach((round, i) => {
    const next = i + 1 < list.length ? list[i + 1].wall : Infinity;
    round.end = Math.min(next, round.wall + freshnessFactor * intervalS, now);
  });
  return list;
}

// DNS round status: 'fail' (every resolver failed), 'router_fail' (only the router's resolver failed), 'ok'.
function dnsStatus(round) {
  const failed = round.attempts.filter((a) => !a.ok);
  if (failed.length === 0) return 'ok';
  if (failed.length === round.attempts.length) return 'fail';
  if (failed.every((a) => a.resolver === 'router')) return 'router_fail';
  return 'ok';
}

// Web round status: 'fail' when every endpoint failed.
function webStatus(round) {
  return round.attempts.length && round.attempts.every((a) => !a.ok) ? 'fail' : 'ok';
}

// Opens after 2 failing rounds in a row, closes after 2 succeeding rounds in a row. Rounds inside `skip`
// (an Internet incident, folded into it) count as neither.
// Rounds further apart than the freshness limit aren't "in a row": the run starts over.
function roundIncidents(list, statusOf, skip, type, freshS) {
  const incidents = [];
  let run = null;
  let fails = [];
  let oks = 0;
  let prevWall = null;
  for (const round of list) {
    // A folded round still counts as a round for staleness: an Internet incident in the middle of a DNS run
    // doesn't make the next round look stale.
    const stale = prevWall != null && round.wall - prevWall > freshS;
    prevWall = round.wall;
    if (iv.contains(skip, round.wall)) continue;
    if (stale) {
      if (run) { incidents.push(finishRun(run, null, type, true)); run = null; }
      fails = [];
      oks = 0;
    }
    const status = statusOf(round);
    if (status !== 'ok') {
      oks = 0;
      fails.push({ round, status });
      if (!run && fails.length >= 2) run = { rounds: [...fails] };
      else if (run) run.rounds.push({ round, status });
    } else {
      fails = [];
      if (run) {
        oks += 1;
        if (oks >= 2) { incidents.push(finishRun(run, round.wall, type)); run = null; oks = 0; }
      }
    }
  }
  if (run) incidents.push(finishRun(run, null, type));
  return incidents;
}

// interrupted: the rounds stopped (stale), so the run ends where its evidence ends, closed at its last round.
function finishRun(run, closedAt, type, interrupted = false) {
  const first = run.rounds[0].round;
  const last = run.rounds[run.rounds.length - 1].round;
  const routerOnly = run.rounds.every((r) => r.status === 'router_fail');
  const steps = [...new Set(run.rounds.flatMap((r) => r.round.attempts.filter((a) => !a.ok && a.step).map((a) => a.step)))];
  return {
    type,
    verdict: type === 'dns' ? (routerOnly ? 'router_dns' : 'dns') : 'web',
    start: first.wall,
    end: last.end,
    open: closedAt == null && !interrupted,
    closedAt: interrupted ? last.end : closedAt,
    interrupted,
    failedRounds: run.rounds.length,
    steps,
  };
}

// ------------------------------------------------------------------------------------------------- the sweep

// Walks every elementary segment of the internet targets' intervals. Quorum: `need` targets impaired, out of at
// least `need` known (2 live; 1 in replay mode). Also each target's "one provider" time: it alone impaired while
// every other internet target is known.
function sweepQuorum(timelines, from, to, need) {
  const labels = Object.keys(timelines);
  const sets = labels.flatMap((l) => [timelines[l].known, timelines[l].impaired]);
  const points = iv.boundaries(sets, from, to);
  const impaired = [];
  const unknown = [];
  const single = Object.fromEntries(labels.map((l) => [l, []]));
  for (let k = 0; k + 1 < points.length; k += 1) {
    const seg = [points[k], points[k + 1]];
    const mid = (seg[0] + seg[1]) / 2;
    let known = 0;
    const bad = [];
    for (const label of labels) {
      if (!iv.contains(timelines[label].known, mid)) continue;
      known += 1;
      if (iv.contains(timelines[label].impaired, mid)) bad.push(label);
    }
    if (known < need) unknown.push(seg);
    else if (bad.length >= need) impaired.push(seg);
    if (labels.length >= 2 && bad.length === 1 && known === labels.length) single[bad[0]].push(seg);
  }
  return {
    impaired: iv.normalize(impaired),
    unknown: iv.normalize(unknown),
    single: Object.fromEntries(Object.entries(single).map(([l, s]) => [l, iv.normalize(s)])),
  };
}

// The moment `closeS` of clean, known time has passed after `end` (blockers: impaired or unknown time), or null.
function closeTime(end, now, blockers, closeS) {
  let need = closeS;
  for (const [s, e] of iv.subtract([[end, now]], blockers)) {
    if (e - s >= need) return s + need;
    need -= e - s;
  }
  return null;
}

// Candidates of at least minS, merged while the clean known time between them is under mergeS. Clean time
// counts only up to `settled`: the last late-threshold seconds before now are provisional (an unanswered send
// isn't impaired yet, and a silence reaches back to the last reply), so an incident never closes early and
// reopens.
// Hard boundaries (service restarts) are never merged across: an outage that continues through a restart is a
// new incident after it, never hidden inside the one closed at the restart.
function groupCandidates(set, { minS, mergeS, closeS, blockers, now, settled = now, hard = [] }) {
  const groups = [];
  for (const [s, e] of set) {
    if (e - s < minS) continue;
    const last = groups[groups.length - 1];
    const acrossRestart = last && iv.intersect([[last.end, s]], hard).length > 0;
    if (last && !acrossRestart && iv.total(iv.subtract([[last.end, s]], blockers)) < mergeS) last.end = e;
    else groups.push({ start: s, end: e });
  }
  for (const g of groups) g.closedAt = closeTime(g.end, settled, blockers, closeS);
  return groups;
}

// ------------------------------------------------------------------------------------------- slow and bursts

// Time when the median of the internet targets' latest RTTs (each fresh for two intervals) is over the slow
// threshold, with the quorum not impaired.
function slowCandidates(timelines, from, now, settings, quorumImpaired) {
  const fresh = settings.freshnessFactor * settings.intervalS;
  const steps = Object.values(timelines).map((t) => t.replies.map((r, i) => {
    const next = i + 1 < t.replies.length ? t.replies[i + 1].wall : Infinity;
    return { start: r.wall, end: Math.min(next, r.wall + fresh, now), rtt: r.rttMs };
  }).filter((x) => x.end > x.start));
  const sets = steps.map((list) => list.map((x) => [x.start, x.end]));
  const points = iv.boundaries(sets, from, now);
  const out = [];
  const cursors = steps.map(() => 0);
  for (let k = 0; k + 1 < points.length; k += 1) {
    const mid = (points[k] + points[k + 1]) / 2;
    const values = [];
    steps.forEach((list, idx) => {
      while (cursors[idx] < list.length && list[cursors[idx]].end <= mid) cursors[idx] += 1;
      const x = list[cursors[idx]];
      if (x && x.start <= mid && mid < x.end) values.push(x.rtt);
    });
    if (values.length < 2) continue;
    values.sort((a, b) => a - b);
    const median = values.length % 2 ? values[(values.length - 1) / 2] : (values[values.length / 2 - 1] + values[values.length / 2]) / 2;
    if (median > settings.slowMsBeyond) out.push([points[k], points[k + 1]]);
  }
  // Brief dips (under slowBridgeS) don't break a slow stretch; impaired time is never slow time.
  const bridged = [];
  for (const [s, e] of iv.normalize(out)) {
    const last = bridged[bridged.length - 1];
    if (last && s - last[1] < settings.slowBridgeS) last[1] = e; else bridged.push([s, e]);
  }
  return iv.subtract(bridged, quorumImpaired);
}

// Late bursts: lateBurstCount or more replies over lateBurstMs, arriving within lateBurstWithinS. An
// observation about the replies, never a location.
function lateBursts(label, timeline, settings) {
  const slowReplies = timeline.replies.filter((r) => r.rttMs > settings.lateBurstMs);
  const bursts = [];
  let i = 0;
  while (i < slowReplies.length) {
    let j = i;
    while (j + 1 < slowReplies.length && slowReplies[j + 1].wall - slowReplies[i].wall <= settings.lateBurstWithinS) j += 1;
    const group = slowReplies.slice(i, j + 1);
    if (group.length >= settings.lateBurstCount) {
      bursts.push({ target: label, from: group[0].wall, to: group[group.length - 1].wall, count: group.length,
        maxRttMs: Math.max(...group.map((r) => r.rttMs)) });
      i = j + 1;
    } else {
      i += 1;
    }
  }
  return bursts;
}

// -------------------------------------------------------------------------------------------- incident details

function probeCounts(timeline, start, end, now, lateS) {
  const counts = { sent: 0, on_time: 0, late: 0, lost: 0, error: 0, unmeasured: 0, outstanding: 0, worstRttMs: null };
  for (const send of timeline.sends) {
    if (send.sendWall < start || send.sendWall >= end) continue;
    counts.sent += 1;
    const outcome = outcomeAt(send, now, lateS);
    if (outcome === 'pending' || outcome === 'outstanding_late') counts.outstanding += 1;
    else if (counts[outcome] != null) counts[outcome] += 1;
    if (send.rttMs != null && (counts.worstRttMs == null || send.rttMs > counts.worstRttMs)) counts.worstRttMs = send.rttMs;
  }
  return counts;
}

// Corroboration only: a lookup/request must *start* in actual quorum impairment, not a clean
// gap in a merged incident or its close delay. Count attempts, not rounds; retain no endpoint text.
function stallChecks(impaired, dnsRounds, webRounds) {
  const empty = () => ({ attempts: 0, failed: 0, maxOkMs: null });
  const routerDns = empty();
  const publicDns = empty();
  const web = { ...empty(), steps: [] };
  for (const rounds of [dnsRounds, webRounds]) {
    for (const round of rounds) {
      for (const a of round.attempts) {
        if (!iv.contains(impaired, a.wall)) continue;
        const check = a.probe === 'web' ? web : a.resolver === 'router' ? routerDns : publicDns;
        check.attempts += 1;
        if (!a.ok) {
          check.failed += 1;
          if (check === web && ['dns', 'connect', 'tls', 'http'].includes(a.step) && !web.steps.includes(a.step)) web.steps.push(a.step);
        } else if (Number.isFinite(a.ms)) check.maxOkMs = Math.max(check.maxOkMs ?? 0, a.ms);
      }
    }
  }
  return { routerDns, publicDns, web };
}

function firstHopFinding(incident, beyond, hop, hopChanges, settings) {
  const impaired = iv.clip(beyond, incident.start, incident.end);
  const impairedS = iv.total(impaired);
  const baselineFrom = incident.start - settings.firstHopBaselineS;
  if (!hop) return { finding: 'undetermined', reason: 'no_first_hop', evidence: { impairedS } };
  const knownImpaired = iv.intersect(impaired, hop.known);
  const baseline = iv.clip(hop.known, baselineFrom, incident.start);
  const evidence = {
    impairedS,
    knownS: iv.total(knownImpaired),
    lostS: iv.total(iv.intersect(knownImpaired, hop.lost)),
    lateS: iv.total(iv.intersect(knownImpaired, hop.late)),
    okS: iv.total(iv.subtract(knownImpaired, hop.impaired)),
    baselineS: settings.firstHopBaselineS,
    baselineKnownS: iv.total(baseline),
    baselineOkS: iv.total(iv.subtract(baseline, hop.impaired)),
  };
  const changed = hopChanges.some((c) => c.wall > baselineFrom && c.wall < incident.end);
  if (changed) return { finding: 'undetermined', reason: 'first_hop_changed', evidence };
  if (impairedS <= 0 || evidence.knownS < settings.firstHopCoverage * impairedS) return { finding: 'undetermined', reason: 'coverage', evidence };
  if (evidence.baselineKnownS < settings.firstHopCoverage * settings.firstHopBaselineS) return { finding: 'undetermined', reason: 'baseline_coverage', evidence };
  // A first hop that was already flaky before the incident says nothing about the incident, either way.
  if (evidence.baselineOkS < settings.firstHopBaselineOk * evidence.baselineKnownS) return { finding: 'undetermined', reason: 'baseline_flaky', evidence };
  const share = settings.firstHopShare * impairedS;
  if (evidence.lostS >= share) return { finding: 'also_silent', evidence };
  if (evidence.lateS >= share) return { finding: 'also_delayed', evidence };
  if (evidence.okS >= share) return { finding: 'answering', evidence };
  return { finding: 'undetermined', reason: 'mixed', evidence };
}

// ---------------------------------------------------------------------------------------------------- analyze

// config: { targets: { gateway?, firstHop?, internet: [labels] }, settings?, replay? }
function analyze(records, { from, now, config }) {
  const settings = { ...DEFAULT_SETTINGS, ...(config.settings || {}) };
  const { gateway, firstHop, internet = [] } = config.targets || {};
  const lateS = settings.lateMs / 1000;
  const horizon = settings.horizonS;
  let start = from;
  if (!Number.isFinite(start)) {
    start = Infinity;
    for (const r of records) start = Math.min(start, r.sendWall ?? r.wall ?? Infinity);
  }
  const sendsByTarget = collectSends(records);
  const gaps = records.filter((r) => r.type === 'unmeasured' && Number.isFinite(r.from) && Number.isFinite(r.to));
  const unmeasuredFor = (label) => iv.normalize(gaps.filter((g) => g.target == null || g.target === label).map((g) => [g.from, g.to]));
  const timeline = (label, slowMs) => pingTimeline(sendsByTarget.get(label) || [], { from: start, now, settings, slowMs, unmeasured: unmeasuredFor(label) });
  const settled = now - lateS;
  const hard = iv.normalize(gaps.filter((g) => g.reason === 'service_restart' || g.reason === 'restore').map((g) => [g.from, g.to]));

  const internetTimelines = Object.fromEntries(internet.map((l) => [l, timeline(l, settings.slowMsBeyond)]));
  const gatewayTimeline = gateway ? timeline(gateway, settings.slowMsGateway) : null;
  const hopTimeline = firstHop && sendsByTarget.has(firstHop) ? timeline(firstHop, settings.slowMsBeyond) : null;
  const need = config.replay ? 1 : 2;
  const quorum = sweepQuorum(internetTimelines, start, now, need);
  const blockers = iv.union(quorum.impaired, quorum.unknown);

  // Where the quorum was impaired, by what the gateway was doing at the same time.
  const gwKnown = gatewayTimeline ? gatewayTimeline.known : [];
  const gwImpaired = gatewayTimeline ? gatewayTimeline.impaired : [];
  const where = {
    home_network: iv.intersect(quorum.impaired, gwImpaired),
    beyond_router: iv.intersect(quorum.impaired, iv.subtract(gwKnown, gwImpaired)),
    locality_undetermined: iv.subtract(quorum.impaired, gwKnown),
  };

  const allTimelines = { ...internetTimelines };
  if (gatewayTimeline) allTimelines[gateway] = gatewayTimeline;
  if (hopTimeline) allTimelines[firstHop] = hopTimeline;
  const bursts = Object.entries(allTimelines).flatMap(([label, t]) => lateBursts(label, t, settings));
  // A first-hop record is a change only when the address or the route differs from the one before it.
  const hopChanges = [];
  let lastHop = null;
  for (const rec of records.filter((x) => x.type === 'first_hop' && Number.isFinite(x.wall)).sort((a, b) => a.wall - b.wall)) {
    if (lastHop && (rec.address !== lastHop.address || rec.route !== lastHop.route)) hopChanges.push(rec);
    lastHop = rec;
  }

  const finishTimes = (inc) => {
    inc.finalizeAt = inc.closedAt == null ? null : Math.max(inc.closedAt, inc.end + horizon);
    inc.finalized = inc.finalizeAt != null && now >= inc.finalizeAt;
    inc.clipDueAt = inc.end + settings.clipTailS + horizon;
  };
  const details = (inc, labels) => {
    inc.probes = Object.fromEntries(labels.filter((l) => allTimelines[l]).map((l) => [l, probeCounts(allTimelines[l], inc.start, inc.end, now, lateS)]));
    // Held replies are released as the stall ends, often just after the quorum has recovered: a burst arriving
    // within lateBurstWithinS of the end belongs to the incident.
    inc.lateBursts = bursts.filter((b) => b.to >= inc.start && b.from <= inc.end + settings.lateBurstWithinS);
    inc.settings = settings;
  };
  const probeLabels = [gateway, firstHop, ...internet].filter(Boolean);

  // Internet incidents.
  const incidents = [];
  for (const g of groupCandidates(quorum.impaired, { minS: settings.incidentMinS, mergeS: settings.incidentMergeS, closeS: settings.incidentCloseS, blockers, now, settled, hard })) {
    // Per moment, the verdict is the first layer that failed; an incident's verdict is the one that covers most
    // of its impaired time, and verdictSeconds keeps the breakdown.
    const verdictSeconds = Object.fromEntries(VERDICT_ORDER.map((v) => [v, iv.overlap(where[v], g.start, g.end)]));
    const verdict = VERDICT_ORDER.reduce((best, v) => (verdictSeconds[v] > verdictSeconds[best] ? v : best), VERDICT_ORDER[0]);
    const inc = {
      id: `internet:${Math.round(g.start * 1000)}`,
      type: 'internet',
      verdict,
      verdictSeconds,
      start: g.start,
      end: g.end,
      spanS: g.end - g.start,
      impairedS: iv.overlap(quorum.impaired, g.start, g.end),
      unknownS: iv.overlap(quorum.unknown, g.start, g.end),
      open: g.closedAt == null,
      closedAt: g.closedAt,
      singleTarget: Boolean(config.replay),
    };
    finishTimes(inc);
    details(inc, probeLabels);
    if (verdict === 'beyond_router') inc.firstHop = firstHopFinding(inc, where.beyond_router, hopTimeline, hopChanges, settings);
    incidents.push(inc);
  }
  const internetSpans = iv.normalize(incidents.map((i) => [i.start, i.closedAt ?? now]));

  // One provider: a single internet target impaired while the others are known and fine.
  for (const label of internet) {
    const t = internetTimelines[label];
    const own = iv.union(t.impaired, iv.subtract([[start, now]], t.known), quorum.unknown);
    for (const g of groupCandidates(quorum.single[label] || [], { minS: settings.oneProviderMinS, mergeS: settings.incidentMergeS, closeS: settings.incidentCloseS, blockers: own, now, settled, hard })) {
      const inc = { id: `one_provider:${label}:${Math.round(g.start * 1000)}`, type: 'one_provider', verdict: 'one_provider', target: label,
        start: g.start, end: g.end, spanS: g.end - g.start, impairedS: iv.overlap(t.impaired, g.start, g.end), open: g.closedAt == null, closedAt: g.closedAt };
      finishTimes(inc);
      details(inc, [label]);
      incidents.push(inc);
    }
  }

  // DNS and Web, folded into Internet incidents while one is open.
  const dnsRounds = rounds(records, 'dns', settings.dnsIntervalS, settings.freshnessFactor, now);
  const freshS = (intervalS) => settings.freshnessFactor * intervalS;
  const dnsIncidents = roundIncidents(dnsRounds, dnsStatus, internetSpans, 'dns', freshS(settings.dnsIntervalS));
  const webSkip = iv.union(internetSpans, dnsIncidents.map((d) => [d.start, d.closedAt ?? now]));
  const webRounds = rounds(records, 'web', settings.webIntervalS, settings.freshnessFactor, now);
  const webIncidents = roundIncidents(webRounds, webStatus, webSkip, 'web', freshS(settings.webIntervalS));
  for (const inc of [...dnsIncidents, ...webIncidents]) {
    inc.id = `${inc.type}:${Math.round(inc.start * 1000)}`;
    inc.spanS = inc.end - inc.start;
    finishTimes(inc);
    inc.settings = settings;
    incidents.push(inc);
  }
  const wanRates = rateIntervals(records, now);
  for (const inc of incidents.filter((i) => i.type === 'internet')) {
    const impaired = iv.clip(quorum.impaired, inc.start, inc.end);
    inc.stallChecks = stallChecks(impaired, dnsRounds, webRounds);
    inc.wanLoad = incidentLoad(wanRates, inc.start, impaired);
    inc.foldedDnsRounds = dnsRounds.filter((r) => r.wall >= inc.start && r.wall < (inc.closedAt ?? now) && dnsStatus(r) !== 'ok').length;
  }

  // Slow periods: slow for slowPeriodS; merged across, and closed by, slowPeriodS of known time under it.
  const slowSet = slowCandidates(internetTimelines, start, now, settings, quorum.impaired);
  for (const g of groupCandidates(slowSet, { minS: settings.slowPeriodS, mergeS: settings.slowPeriodS, closeS: settings.slowPeriodS, blockers: iv.union(slowSet, quorum.unknown, quorum.impaired), now, settled, hard })) {
    const inc = { id: `slow:${Math.round(g.start * 1000)}`, type: 'slow', verdict: 'slow', start: g.start, end: g.end, spanS: g.end - g.start,
      open: g.closedAt == null, closedAt: g.closedAt };
    finishTimes(inc);
    details(inc, internet);
    incidents.push(inc);
  }

  incidents.sort((a, b) => a.start - b.start);
  return {
    from: start,
    now,
    settings,
    timelines: allTimelines,
    wanRates,
    quorum: { impaired: quorum.impaired, unknown: quorum.unknown },
    where,
    lateBursts: bursts,
    incidents,
    // The newest DNS and Web rounds, for the live status (the household answer needs the latest attempt).
    latest: {
      dns: latestRound(dnsRounds, dnsStatus),
      web: latestRound(webRounds, webStatus),
    },
  };
}

function latestRound(list, statusOf) {
  const round = list[list.length - 1];
  if (!round) return null;
  const failed = round.attempts.filter((a) => !a.ok);
  return { wall: round.wall, status: statusOf(round), steps: [...new Set(failed.map((a) => a.step).filter(Boolean))] };
}

// ------------------------------------------------------------------------------------- the running classifier

function recordTime(rec) {
  return rec.sendWall ?? rec.wall ?? rec.to ?? rec.from ?? -Infinity;
}

// Holds the recent records, re-runs analyze() on evaluate(now), and turns the change since the last run into
// journal events: open, update, merged, closed (detected close), finalized. Finalized incidents are frozen; a
// later window that cuts through one never re-reports it.
//
// The look-back is capped at settings.maxLookbackS. An incident still open past that keeps its id and start,
// while its counts cover the look-back only. Updates are throttled: one when the verdict or the closed state
// changes, or the end has moved updateEveryS.
// seedDone: incidents already settled elsewhere (the journal, after a restart), as { id, type, target?, start,
// end }: never reported again, and nothing overlapping them is reported as new.
function createClassifier({ config, windowS = 1800, keepBeforeS = 700, updateEveryS = 30, seedDone = [] } = {}) {
  // Read on every use: config.settings is replaced when a parent tunes a threshold.
  const settings = () => ({ ...DEFAULT_SETTINGS, ...(config.settings || {}) });
  const records = [];
  let live = new Map();     // id -> incident, not yet finalized
  let reported = new Map(); // id -> the incident as last reported in an event
  const done = new Map(seedDone.map((d) => [d.id, { type: d.type, target: d.target, start: d.start, end: d.end }])); // finalized
  let lastFrom = null;

  const sameSubject = (a, b) => a.type === b.type && (a.target ?? null) === (b.target ?? null);
  function overlapsDone(inc) {
    for (const d of done.values()) if (sameSubject(d, inc) && inc.start < d.end && inc.end > d.start) return true;
    return false;
  }
  // An open incident whose start fell out of the look-back comes back starting at the window's edge: keep its id.
  function carried(inc) {
    for (const prev of live.values()) {
      if (sameSubject(prev, inc) && prev.start < inc.start && prev.end > inc.start - settings().incidentMergeS) return prev;
    }
    return null;
  }
  function changed(prev, inc) {
    return prev.verdict !== inc.verdict || (prev.closedAt == null) !== (inc.closedAt == null)
      || Math.abs(inc.end - prev.end) >= updateEveryS
      // A final poll can arrive after the end stops moving, before finalization.
      || (inc.end === prev.end && JSON.stringify(inc.wanLoad) !== JSON.stringify(prev.wanLoad));
  }

  function evaluate(now) {
    const earliestLive = Math.min(...[...live.values()].map((i) => i.start), Infinity);
    const from = Math.max(Math.min(now - windowS, earliestLive) - keepBeforeS, now - settings().maxLookbackS);
    // Drop records nothing will read again (the ledger appends roughly in time order).
    let drop = 0;
    while (drop < records.length && recordTime(records[drop]) < from) drop += 1;
    if (drop) {
      // The first hop in force when the window starts is kept: a later change is judged against it.
      const lastHop = records.slice(0, drop).filter((r) => r.type === 'first_hop').pop();
      records.splice(0, drop);
      if (lastHop) records.unshift(lastHop);
    }
    for (const [id, d] of done) if (d.end < from - keepBeforeS) done.delete(id);
    lastFrom = from;

    const result = analyze(records, { from, now, config });
    const events = [];
    const next = new Map();
    const finalizedNow = [];
    for (const [index, found] of result.incidents.entries()) {
      let inc = found;
      const prior = live.get(inc.id);
      if (!prior) {
        const prev = carried(inc);
        if (prev) inc = { ...inc, id: prev.id, start: prev.start, spanS: inc.end - prev.start, lookbackCapped: true,
          wanLoad: beforeOnly(prev.wanLoad) };
      } else if (prior.wanLoad?.before && from > inc.start - 30) {
        // The lead-in expires before the incident's own start leaves the window.
        inc.wanLoad = { before: prior.wanLoad.before, during: inc.wanLoad?.during ?? null };
      }
      result.incidents[index] = inc;
      if (done.has(inc.id) || overlapsDone(inc)) continue;
      const prev = reported.get(inc.id);
      if (!prev) events.push({ event: 'open', incident: inc });
      else if (changed(prev, inc)) events.push({ event: 'update', incident: inc });
      if (!prev || changed(prev, inc)) reported.set(inc.id, inc);
      if (inc.closedAt != null && (!prev || prev.closedAt == null)) events.push({ event: 'closed', incident: inc });
      if (inc.finalized) {
        events.push({ event: 'finalized', incident: inc });
        done.set(inc.id, { type: inc.type, target: inc.target, start: inc.start, end: inc.end });
        reported.delete(inc.id);
        finalizedNow.push(inc);
      } else {
        next.set(inc.id, inc);
      }
    }
    for (const [id, prev] of live) {
      if (next.has(id) || done.has(id)) continue;
      const into = [...next.values(), ...finalizedNow].find((i) => sameSubject(i, prev) && i.start <= prev.start && i.end >= prev.end);
      events.push(into ? { event: 'merged', id, into: into.id } : { event: 'withdrawn', id });
      reported.delete(id);
    }
    live = next;
    return { events, result };
  }

  return {
    ingest(rec) { records.push(rec); },
    evaluate,
    open() { return [...live.values()]; },
    window() { return lastFrom; },
  };
}

module.exports = { DEFAULT_SETTINGS, analyze, createClassifier, pingTimeline, sweepQuorum };
