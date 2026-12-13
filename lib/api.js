'use strict';

// The page's two reads (docs/plan-phase-1.md, "API"):
//
//   GET api/status   the household answer (status + its sentence), the technical line, one tile per probe
//                    (last result, silence, loss over the last minute, a 5-minute sparkline), outstanding sends.
//   GET api/history  ?from&to (epoch seconds; default the last 24 h; at most 14 days; `to` after 1970 and no
//                    later than tomorrow, else 400): minute rows, the incidents
//                    in the range (latest state per id, from the journal and the open ones), and the events.
//
// The live page is for the household only, so it shows addresses; reports (later slices) never do.

const iv = require('./intervals');
const { liveSilence } = require('./status');
const { HIGH_PCT, mergeExposure } = require('./wan-load');
const { percentile } = require('./summary');
const { statusText } = require('./status-text');

const SPARK_STEP_S = 10;
const SPARK_SPAN_S = 300;
const MAX_HISTORY_S = 14 * 86400;
const KIND = (label) => (label === 'lan-gateway' ? 'gateway' : label === 'isp-first-hop' ? 'first_hop' : 'internet');

function tileFor(label, timeline, now, settings, address) {
  const lateS = settings.lateMs / 1000;
  const replies = timeline.replies;
  const last = replies.length ? replies[replies.length - 1] : null;
  const measuring = iv.contains(timeline.known, now - 0.001);
  const silentS = liveSilence(timeline, now); // measured time only, as the household answer counts it
  // Loss over the last minute: sends judged lost (or outstanding past the late threshold) over the sends made.
  const sends = timeline.sends.filter((s) => s.sendWall >= now - 60 - lateS && s.sendWall < now - lateS);
  const lost = sends.filter((s) => s.outcome === 'lost' || s.outcome === 'error' || (!s.outcome && now - s.sendWall > lateS)).length;
  const spark = [];
  // Replies are in arrival order: only the last five minutes' are scanned, once each.
  let first = replies.length;
  while (first > 0 && replies[first - 1].wall >= now - SPARK_SPAN_S) first -= 1;
  const recent = replies.slice(first);
  for (let b = now - SPARK_SPAN_S; b < now; b += SPARK_STEP_S) {
    const inBucket = recent.filter((r) => r.wall >= b && r.wall < b + SPARK_STEP_S);
    spark.push({
      t: Math.round(b),
      maxMs: inBucket.length ? Math.max(...inBucket.map((r) => r.rttMs)) : null,
      lost: iv.overlap(timeline.lost, b, b + SPARK_STEP_S) > 0,
      known: iv.overlap(timeline.known, b, b + SPARK_STEP_S) > 0,
    });
  }
  return {
    label, kind: KIND(label), address: address ?? null, measuring,
    lastRttMs: last ? last.rttMs : null,
    silentS: silentS == null ? null : Math.round(silentS * 10) / 10,
    lossLastMinute: sends.length ? Math.round((lost / sends.length) * 1000) / 1000 : null,
    spark,
  };
}

function roundTile(kind, round, now, intervalS, settings) {
  if (!round) return { label: kind, kind, measuring: false, status: null };
  const fresh = now - round.wall <= settings.freshnessFactor * intervalS;
  return { label: kind, kind, measuring: fresh, status: fresh ? round.status : null, steps: round.steps, ageS: Math.round(now - round.wall) };
}

// The latest state of every incident in the journal, by id.
function incidentsFromJournal(entries) {
  const byId = new Map();
  for (const e of entries) {
    if (!e.id || !e.event || e.event.startsWith('clip_')) continue;
    const known = byId.get(e.id) || { id: e.id, status: 'open', incident: null };
    if (e.incident) known.incident = { ...known.incident, ...e.incident };
    known.status = e.event === 'update' || e.event === 'open' ? known.status : e.event;
    byId.set(e.id, known);
  }
  return [...byId.values()].filter((k) => k.incident && !['withdrawn', 'merged'].includes(k.status));
}

function compactIncident({ id, status, incident }) {
  const { settings, probes, ...rest } = incident;
  return { ...rest, id, status, probes };
}

function createApi({ collector, tracker, store, probe, wan = null, timezone = 'UTC', now = () => Date.now() / 1000 }) {
  function status() {
    const result = collector.latest();
    const current = tracker.current();
    const at = now();
    if (!result || !current) return { ready: false, generatedAt: at, timezone };
    const addresses = Object.fromEntries(probe.targets().map((t) => [t.label, t.address]));
    const tiles = Object.entries(result.timelines).map(([label, tl]) => tileFor(label, tl, result.now, result.settings, addresses[label]));
    tiles.push(roundTile('dns', result.latest?.dns, result.now, result.settings.dnsIntervalS, result.settings));
    tiles.push(roundTile('web', result.latest?.web, result.now, result.settings.webIntervalS, result.settings));
    const order = { gateway: 0, first_hop: 1, internet: 2, dns: 3, web: 4 };
    tiles.sort((a, b) => order[a.kind] - order[b.kind]);
    return {
      ready: true,
      generatedAt: at,
      timezone,
      status: { ...current, ...statusText(current, { timeZone: timezone }) },
      tiles,
      ...(wan ? { wan: wan.status() } : {}),
      outstanding: probe.outstanding().length,
      open: result.incidents.filter((i) => i.closedAt == null).map((i) => ({ id: i.id, type: i.type, verdict: i.verdict, start: i.start,
        firstHop: i.firstHop && i.firstHop.reason !== 'no_first_hop' ? i.firstHop.finding : null })),
    };
  }

  function history({ from, to, minutes: withMinutes = true } = {}) {
    const end = Number.isFinite(to) ? to : now();
    // A date can't be outside what a Date holds, or beyond tomorrow (nothing is recorded there).
    if (!(end > 0 && end <= now() + 86400)) return { error: 'to is out of range' };
    const start = Number.isFinite(from) ? Math.max(from, end - MAX_HISTORY_S) : end - 86400;
    if (!(start < end)) return { error: 'from must be before to' };
    const days = new Set();
    for (let t = start; t <= end; t += 3600) days.add(store.dayOf(t));
    days.add(store.dayOf(end));
    const minutes = withMinutes ? [...days].sort().flatMap((d) => store.readMinutes(d)).filter((m) => m.t >= start && m.t < end) : [];
    const journal = incidentsFromJournal(store.readJournal());
    const live = (collector.latest()?.incidents || []).filter((i) => i.closedAt == null)
      .map((i) => ({ id: i.id, status: 'open', incident: i }));
    const byId = new Map(journal.map((k) => [k.id, k]));
    for (const k of live) byId.set(k.id, k);
    const incidents = [...byId.values()]
      .filter((k) => (k.incident.closedAt ?? k.incident.end ?? end) >= start && k.incident.start <= end)
      .map(compactIncident)
      .sort((a, b) => a.start - b.start);
    const events = store.readEvents().filter((e) => {
      const t = e.wall ?? e.from ?? e.at;
      return t >= start && t <= end;
    });
    return { from: start, to: end, timezone, minutes, incidents, events };
  }

  // The last internet incident of the past day, for "Last problem: ...": from the collector's journal state in
  // memory (this runs every 2 s; the journal file only grows).
  function lastProblem() {
    const at = now();
    const done = [...collector.journalState().values()]
      .filter((k) => k.incident && k.incident.type === 'internet' && !['open', 'withdrawn', 'merged'].includes(k.status) && (k.incident.start ?? 0) >= at - 86400)
      .sort((a, b) => b.incident.start - a.incident.start)[0];
    return done ? { at: done.incident.start, durationS: done.incident.impairedS ?? done.incident.spanS ?? 0 } : null;
  }

  // Minute rows for [start, end), from every household day file touching it.
  function minuteRows(start, end) {
    const days = new Set([store.dayOf(end)]);
    for (let t = start; t <= end; t += 3600) days.add(store.dayOf(t));
    return [...days].sort().flatMap((d) => store.readMinutes(d)).filter((m) => m.t >= start && m.t < end).sort((a, b) => a.t - b.t);
  }

  // The page's latency strips: one compact point per minute (the internet targets' worst approx. p95 and worst
  // reply, their loss, the quorum's impaired and known seconds, the gateway's loss). At most 48 hours.
  function series({ hours = 24 } = {}) {
    // The axis ends at the last final minute: later ones aren't written yet, and would look unmeasured.
    const horizonS = collector.latest()?.settings?.horizonS ?? 120;
    const end = Math.floor((now() - horizonS - 3 - 60) / 60) * 60 + 60;
    const span = Math.min(Math.max(Number(hours) || 24, 1), 48) * 3600;
    const internet = (row) => Object.entries(row.probes || {}).filter(([label]) => KIND(label) === 'internet').map(([, p]) => p);
    const rows = minuteRows(end - span, end);
    const points = rows.map((row) => {
      const targets = internet(row);
      const sent = targets.reduce((n, p) => n + p.sent, 0);
      const lost = targets.reduce((n, p) => n + p.lost + p.error, 0);
      const p95s = targets.map((p) => percentile(p.hist, 95)).filter((x) => x != null);
      const gw = row.probes?.['lan-gateway'];
      return {
        t: row.t,
        p95Ms: p95s.length ? Math.max(...p95s.map((x) => (x === Infinity ? 90000 : x))) : null,
        maxMs: targets.reduce((m, p) => (p.maxRtt != null && (m == null || p.maxRtt > m) ? p.maxRtt : m), null),
        loss: sent ? Math.round((lost / sent) * 1000) / 1000 : null,
        impairedS: row.quorum?.impairedS ?? 0,
        knownS: row.quorum?.knownS ?? 0,
        gatewayLoss: gw && gw.sent ? Math.round(((gw.lost + gw.error) / gw.sent) * 1000) / 1000 : null,
      };
    });
    const load = mergeExposure(rows);
    return { from: end - span, to: end, timezone, points, ...(load ? { load: { ...load, threshold: HIGH_PCT } } : {}) };
  }

  // The time-of-day heatmap: impaired and measured minutes by household day and hour, for the last `days` days.
  // Each household day's 24 hours, from that day's own minute file. A day before today never changes again, so it
  // is computed once and kept; only today is read on every poll.
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' });
  const dayCache = new Map();
  const round = (x) => Math.round(x * 10) / 10;
  function hoursOf(day) {
    const hours = Array.from({ length: 24 }, () => ({ impairedMin: 0, knownMin: 0 }));
    for (const row of store.readMinutes(day)) {
      const parts = Object.fromEntries(fmt.formatToParts(new Date(row.t * 1000)).map((p) => [p.type, p.value]));
      if (`${parts.year}-${parts.month}-${parts.day}` !== day) continue;
      const cell = hours[Number(parts.hour) % 24];
      cell.impairedMin += (row.quorum?.impairedS ?? 0) / 60;
      cell.knownMin += (row.quorum?.knownS ?? 0) / 60;
    }
    return hours.map((h) => ({ impairedMin: round(h.impairedMin), knownMin: round(h.knownMin) }));
  }

  // The time-of-day heatmap: impaired and measured minutes by household day and hour, for the last `days` days
  // (at most 14).
  function heatmap({ days = 14 } = {}) {
    const end = now();
    const n = Math.min(Math.max(Number(days) || 14, 1), 14);
    const today = store.dayOf(end);
    const wanted = new Set();
    for (let t = end - (n - 1) * 86400 - 43200; t <= end; t += 43200) wanted.add(store.dayOf(t));
    wanted.add(today);
    for (const key of dayCache.keys()) if (!wanted.has(key)) dayCache.delete(key);
    const out = [];
    for (const day of [...wanted].sort().slice(-n)) {
      let hours = day === today ? null : dayCache.get(day);
      if (!hours) {
        hours = hoursOf(day);
        if (day !== today) dayCache.set(day, hours);
      }
      if (hours.some((h) => h.knownMin > 0)) out.push({ day, hours });
    }
    return { timezone, days: out };
  }

  // The incident list: the last `days` days, newest first, without minute rows.
  function incidents({ days = 7 } = {}) {
    const end = now();
    const n = Math.min(Math.max(Number(days) || 7, 1), 90);
    const { incidents: list } = history({ from: end - n * 86400, to: end, minutes: false });
    return { timezone, incidents: list.slice().reverse() };
  }

  return { status, history, lastProblem, series, heatmap, incidents };
}

module.exports = { createApi, incidentsFromJournal, tileFor };
