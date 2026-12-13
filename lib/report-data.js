'use strict';

// The PDF report's content (docs/plan-phase-1.md, "Reports", PDF 1-5), as plain data: built only from the export
// allowlist (lib/export.js labels and fields), so the PDF can't carry an address or free text the CSVs wouldn't.
// Runs in the report worker (lib/pdf-worker.js), reading the store's files directly.

const X = require('./export');
const { incidentsFromJournal } = require('./api');
const { mergeRows, percentile } = require('./summary');
const T = require('./tiers');
const { HIGH_PCT } = require('./wan-load');

const ORDER = (label) => ({ 'lan-gateway': 0, 'isp-first-hop': 1 }[label] ?? 2);
const FINDING_TEXT = {
  also_silent: 'ISP first hop also silent',
  also_delayed: 'ISP first hop also delayed',
  answering: 'ISP first hop answering',
  undetermined: 'Undetermined',
};
const VERDICT_TEXT = { home_network: 'Home network', beyond_router: 'Router answered locally', locality_undetermined: 'Undetermined' };

function duration(s) {
  const n = Math.round(s);
  if (n < 60) return `${n} s`;
  if (n < 3600) return `${Math.floor(n / 60)} m ${n % 60} s`;
  const h = Math.floor(n / 3600);
  const m = Math.round((n % 3600) / 60);
  return `${h} h ${m} m`;
}
const count = (n) => Math.round(n).toLocaleString('en-US');

// { store, notes (list or null), timezone, internet, from, to, ip, now } -> the report.
function reportData({ store, notes = null, timezone = 'UTC', internet = [], from, to, ip = false, now = Date.now() / 1000 }) {
  const label = X.labeler([...internet].sort());
  const time = X.timeFormatter(timezone);
  const hourOf = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: '2-digit', hourCycle: 'h23' });
  const summary = T.summaryTier(store, from, to);

  // 1. Per probe, and the daily and hour-of-day pictures, in one pass over the tier's rows.
  const merged = { probes: {}, quorum: { impairedS: 0, knownS: 0 } };
  const daily = new Map();   // household day -> { impairedS, knownS }
  const byHour = Array.from({ length: 24 }, () => ({ impairedS: 0, knownS: 0 }));
  let rowCount = 0;
  let firstT = null; // the first row with anything measured
  for (const row of summary ? summary.rows : []) {
    rowCount += 1;
    if (firstT == null && Object.values(row.probes || {}).some((p) => p.knownS > 0)) firstT = Math.max(from, row.t);
    const m = mergeRows([merged, row]);
    merged.probes = m.probes;
    merged.quorum = m.quorum;
    merged.load = m.load;
    const day = store.dayOf(row.t);
    const d = daily.get(day) || { impairedS: 0, knownS: 0 };
    d.impairedS += row.quorum?.impairedS || 0;
    d.knownS += row.quorum?.knownS || 0;
    daily.set(day, d);
    const h = Number(hourOf.format(new Date(row.t * 1000))) % 24;
    byHour[h].impairedS += row.quorum?.impairedS || 0;
    byHour[h].knownS += row.quorum?.knownS || 0;
  }
  // Time before Home Watch first measured anything in the range isn't "not measured": it's before the record.
  const span = to - (firstT ?? from);
  const probes = Object.entries(merged.probes)
    // The router, the first hop, then the internet targets in their configured order.
    .sort(([a], [b]) => ORDER(a) - ORDER(b) || ((internet.indexOf(a) + 1 || 99) - (internet.indexOf(b) + 1 || 99)) || a.localeCompare(b))
    .map(([probe, p]) => {
      const p50 = percentile(p.hist, 50);
      const p95 = percentile(p.hist, 95);
      return {
        name: label(probe),
        sent: p.sent,
        lost: p.lost + p.error,
        late: p.late,
        lossShare: p.sent ? (p.lost + p.error) / p.sent : null,
        availability: p.knownS ? 1 - p.impairedS / p.knownS : null,
        p50Ms: p50 === Infinity ? null : p50,
        p95Ms: p95 === Infinity ? null : p95,
        worstMs: p.maxRtt,
        unmeasuredS: Math.max(0, span - p.knownS),
      };
    });

  // 2. Incidents: the internet ones in the table; other kinds counted.
  const all = incidentsFromJournal(store.readJournal())
    .map(({ id, status, incident }) => ({ ...incident, id, status }))
    .filter((i) => i.start < to && (i.end ?? i.start) >= from)
    .sort((a, b) => a.start - b.start);
  const internetIncidents = all.filter((i) => i.type === 'internet').map((i) => {
    const fh = i.verdict === 'beyond_router' && i.firstHop && i.firstHop.reason !== 'no_first_hop' ? i.firstHop : null;
    const ev = fh?.evidence;
    let evidence = '';
    if (fh && ev && Number.isFinite(ev.knownS)) {
      const known = `known for ${Math.round(ev.knownS)} of ${Math.round(ev.impairedS ?? i.impairedS ?? 0)} s`;
      const baseline = Number.isFinite(ev.baselineKnownS) ? `; baseline ${Math.round(ev.baselineOkS ?? 0)} of ${Math.round(ev.baselineKnownS)} s answered` : '';
      evidence = `${known}${baseline}`;
    }
    const checks = i.stallChecks;
    const ratio = (c) => c?.attempts ? `${c.failed}/${c.attempts}` : '—';
    const steps = X.webSteps(checks);
    const held = i.lateBursts?.length ? Math.max(...i.lateBursts.map((b) => b.maxRttMs)) / 1000 : null;
    return {
      start: time.local(i.start),
      startT: i.start,
      impairedS: i.impairedS ?? i.spanS,
      spanS: i.spanS,
      where: VERDICT_TEXT[i.verdict] || 'Undetermined',
      firstHop: fh ? FINDING_TEXT[fh.finding] || 'Undetermined' : i.verdict === 'beyond_router' ? 'No first hop known' : 'Not compared',
      evidence,
      checks: checks ? `Router DNS ${ratio(checks.routerDns)}, public DNS ${ratio(checks.publicDns)}, HTTPS ${ratio(checks.web)}${steps.length ? ' (' + steps.join(', ') + ')' : ''}` : null,
      heldS: held,
      endedAtRestart: Boolean(i.closedAtRestart || i.status === 'closed_at_restart'),
    };
  });
  const otherKinds = {};
  for (const i of all) if (i.type !== 'internet') otherKinds[i.type] = (otherKinds[i.type] || 0) + 1;

  // 3. Events: restarts and unmeasured time, the egress IP when asked.
  const events = store.readEvents().filter((e) => { const t = e.wall ?? e.from ?? e.at; return t >= from && t < to; });
  // Changes only: the first address ever seen (no previous one) isn't a change.
  const egress = ip ? events.filter((e) => e.type === 'egress' && e.ip && e.previous).map((e) => ({ at: time.local(e.wall), ip: e.ip })) : null;
  let currentEgress = null;
  if (ip) {
    for (const e of store.readEvents()) if (e.type === 'egress' && e.ip && (e.wall ?? 0) < to) currentEgress = e.ip;
  }

  // 4. The headline.
  const gateway = probes.find((p) => p.name === 'LAN gateway');
  const beyond = internetIncidents.filter((i) => i.where === VERDICT_TEXT.beyond_router);
  const home = internetIncidents.filter((i) => i.where === VERDICT_TEXT.home_network);
  const silent = beyond.filter((i) => i.firstHop === FINDING_TEXT.also_silent).length;
  const delayed = beyond.filter((i) => i.firstHop === FINDING_TEXT.also_delayed).length;
  // "Measured" means a definite finding; undetermined ones (no coverage, a flaky baseline) don't count.
  const DEFINITE = new Set([FINDING_TEXT.also_silent, FINDING_TEXT.also_delayed, FINDING_TEXT.answering]);
  const hopKnown = beyond.filter((i) => DEFINITE.has(i.firstHop)).length;
  const longest = internetIncidents.reduce((m, i) => Math.max(m, i.impairedS || 0), 0);
  const parts = [];
  if (gateway) parts.push(`LAN gateway: ${count(gateway.lost)} lost of ${count(gateway.sent)}.`);
  if (!internetIncidents.length) parts.push('No internet incidents in this range.');
  else {
    const impaired = internetIncidents.reduce((n, i) => n + (i.impairedS || 0), 0);
    parts.push(`Internet: ${internetIncidents.length} incident${internetIncidents.length === 1 ? '' : 's'}, ${duration(impaired)} impaired, longest ${duration(longest)}.`);
    // The first hop is mentioned only where it was known: "0 of 33" would read as evidence when it is none.
    if (beyond.length) parts.push(`Router answered locally in ${beyond.length}.`);
    if (hopKnown) parts.push(`ISP first hop in ${hopKnown} comparable incidents: ${silent} silent, ${delayed} delayed, ${hopKnown - silent - delayed} answering.`);
    if (home.length) parts.push(`${home.length} with the LAN gateway also impaired.`);
  }

  return {
    range: { from: time.local(from), to: time.local(to), fromT: from, toT: to, timezone, days: (to - from) / 86400 },
    measuredFrom: firstT != null && firstT > from + 3600 ? firstT : null,
    generated: time.local(now),
    tier: summary ? summary.tier : null,
    rows: rowCount,
    headline: parts.join(' '),
    load: merged.load ? { ...merged.load, threshold: HIGH_PCT } : null,
    probes,
    incidents: internetIncidents,
    otherKinds,
    // Every household day from the first measured one to the end, so a day without data shows as such.
    daily: (() => {
      const days = new Set([store.dayOf(to - 1)]);
      for (let t = firstT ?? from; t < to; t += 43200) days.add(store.dayOf(t));
      return [...days].sort().map((day) => {
        const d = daily.get(day) || { impairedS: 0, knownS: 0 };
        return { day, impairedMin: d.impairedS / 60, knownMin: d.knownS / 60 };
      });
    })(),
    byHour: byHour.map((h) => ({ impairedMin: h.impairedS / 60, knownMin: h.knownS / 60 })),
    restarts: events.filter((e) => e.type === 'restart').length,
    unmeasured: store.readEvents().filter((e) => e.type === 'unmeasured' && Number.isFinite(e.from) && Number.isFinite(e.to))
      .reduce((n, e) => n + Math.max(0, Math.min(e.to, to) - Math.max(e.from, from)), 0),
    egress,
    currentEgress,
    notes: notes ? [...notes].sort((a, b) => a.at - b.at).map((n) => ({ at: time.local(n.at), text: n.text })) : null,
  };
}

module.exports = { duration, reportData };
