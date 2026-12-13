'use strict';

// Minute rows (docs/plan-phase-1.md, "What a minute or hour stores"): exact counts, exact min and max RTT, and a
// mergeable RTT histogram per probe, plus the classifier's own per-bucket seconds. Hours and report ranges are
// built by adding rows (mergeRows), never by averaging percentiles.

const iv = require('./intervals');
const { minuteExposure, mergeExposure } = require('./wan-load');

// 48 buckets with fixed edges: bucket 0 is RTT <= 0.1 ms; bucket b (1..46) is EDGES[b-1] < RTT <= EDGES[b];
// bucket 47 is RTT > 90 s (open-ended). The edges are log-spaced from 0.1 ms to 90,000 ms.
const EDGES = Array.from({ length: 47 }, (_, i) => Number((0.1 * 900000 ** (i / 46)).toPrecision(6)));
const BUCKETS = EDGES.length + 1;

function bucketOf(rttMs) {
  if (!(rttMs > EDGES[0])) return 0;
  let lo = 1;
  let hi = EDGES.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (rttMs <= EDGES[mid]) hi = mid; else lo = mid + 1;
  }
  return lo; // EDGES.length (47) when above the last edge
}

// The upper edge of the bucket holding the p-th percentile (0 < p <= 100), or Infinity in the open bucket,
// or null with no replies. Reports label these "approx.".
function percentile(hist, p) {
  const entries = Object.entries(hist || {}).map(([b, n]) => [Number(b), n]).sort((a, b) => a[0] - b[0]);
  const total = entries.reduce((sum, [, n]) => sum + n, 0);
  if (!total) return null;
  const rank = Math.ceil((p / 100) * total);
  let seen = 0;
  for (const [b, n] of entries) {
    seen += n;
    if (seen >= rank) return b >= EDGES.length ? Infinity : EDGES[b];
  }
  return Infinity;
}

const OUTCOMES = ['on_time', 'late', 'lost', 'error', 'unmeasured'];
const VERDICTS = ['home_network', 'beyond_router', 'locality_undetermined'];
const round3 = (x) => Math.round(x * 1000) / 1000;

// One minute [t, t + 60) from an analyze() result that covers it. Sends belong to the minute they were sent in;
// a send still without a final outcome counts as unmeasured (by the time a minute is written, its sends are past
// the horizon). Returns null when nothing was measured in the minute.
function summarizeMinute(result, t, { node = null } = {}) {
  const end = t + 60;
  const probes = {};
  let measured = false;
  for (const [label, timeline] of Object.entries(result.timelines)) {
    const row = { sent: 0, on_time: 0, late: 0, lost: 0, error: 0, unmeasured: 0, knownS: 0, impairedS: 0, slowS: 0, minRtt: null, maxRtt: null, hist: {} };
    for (const send of timeline.sends) {
      if (send.sendWall < t || send.sendWall >= end) continue;
      row.sent += 1;
      // On time or late by the reply's RTT against the late threshold in force (a tunable), as the classifier judges.
      const lateMs = result.settings?.lateMs ?? 2000;
      const replied = (send.outcome === 'on_time' || send.outcome === 'late') && Number.isFinite(send.rttMs);
      const outcome = replied ? (send.rttMs > lateMs ? 'late' : 'on_time') : (send.outcome || (send.ok === false ? 'error' : 'unmeasured'));
      row[OUTCOMES.includes(outcome) ? outcome : 'unmeasured'] += 1;
      if ((outcome === 'on_time' || outcome === 'late') && Number.isFinite(send.rttMs)) {
        const b = bucketOf(send.rttMs);
        row.hist[b] = (row.hist[b] || 0) + 1;
        row.minRtt = row.minRtt == null ? send.rttMs : Math.min(row.minRtt, send.rttMs);
        row.maxRtt = row.maxRtt == null ? send.rttMs : Math.max(row.maxRtt, send.rttMs);
      }
    }
    row.knownS = round3(iv.overlap(timeline.known, t, end));
    row.impairedS = round3(iv.overlap(timeline.impaired, t, end));
    row.slowS = round3(iv.overlap(timeline.slow, t, end));
    if (row.sent || row.knownS) measured = true;
    probes[label] = row;
  }
  if (!measured) return null;
  const load = minuteExposure(result, t);
  const analyzed = [[Math.max(t, result.from), Math.min(end, result.now)]];
  return {
    t,
    node,
    probes,
    ...(load ? { load } : {}),
    quorum: {
      impairedS: round3(iv.overlap(result.quorum.impaired, t, end)),
      knownS: round3(iv.total(iv.subtract(analyzed, result.quorum.unknown))),
    },
    verdicts: Object.fromEntries(VERDICTS.map((v) => [v, round3(iv.overlap(result.where[v], t, end))])),
  };
}

// Adds rows (minutes into an hour, or anything into a report range). The result's t is the earliest row's.
function mergeRows(rows) {
  const out = { t: null, node: null, probes: {}, quorum: { impairedS: 0, knownS: 0 }, verdicts: Object.fromEntries(VERDICTS.map((v) => [v, 0])) };
  for (const row of rows) {
    if (out.t == null || row.t < out.t) out.t = row.t;
    out.node = out.node ?? row.node;
    for (const [label, p] of Object.entries(row.probes || {})) {
      const acc = out.probes[label] || (out.probes[label] = { sent: 0, on_time: 0, late: 0, lost: 0, error: 0, unmeasured: 0, knownS: 0, impairedS: 0, slowS: 0, minRtt: null, maxRtt: null, hist: {} });
      for (const k of ['sent', ...OUTCOMES]) acc[k] += p[k] || 0;
      for (const k of ['knownS', 'impairedS', 'slowS']) acc[k] = round3(acc[k] + (p[k] || 0));
      if (p.minRtt != null) acc.minRtt = acc.minRtt == null ? p.minRtt : Math.min(acc.minRtt, p.minRtt);
      if (p.maxRtt != null) acc.maxRtt = acc.maxRtt == null ? p.maxRtt : Math.max(acc.maxRtt, p.maxRtt);
      for (const [b, n] of Object.entries(p.hist || {})) acc.hist[b] = (acc.hist[b] || 0) + n;
    }
    out.quorum.impairedS = round3(out.quorum.impairedS + (row.quorum?.impairedS || 0));
    out.quorum.knownS = round3(out.quorum.knownS + (row.quorum?.knownS || 0));
    for (const v of VERDICTS) out.verdicts[v] = round3(out.verdicts[v] + (row.verdicts?.[v] || 0));
  }
  const load = mergeExposure(rows);
  if (load) out.load = load;
  return out;
}

module.exports = { BUCKETS, EDGES, bucketOf, mergeRows, percentile, summarizeMinute };
