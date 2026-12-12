'use strict';

// Reports (docs/plan-phase-1.md, "Reports" and "What reports contain"). One export schema, shared by every CSV kind
// and the PDF: rows are built from this allowlist of fields only, never by dumping stored records, so a new stored
// field can't leak into a report by accident.
//
// Never exported: tailnet host names, LAN addresses beyond the LAN gateway's label, the ISP first hop's address, and
// free-text error messages (a failure exports only its step). Probes go out by fixed label; an internet target is
// named by its address only if it is one of the well-known public resolvers. The egress IP only when asked (ip),
// and notes are the operator's own words, exported verbatim (without who wrote them).

const { percentile } = require('./summary');

const KNOWN_PUBLIC = new Set(['1.1.1.1', '8.8.8.8', '9.9.9.9']);
const KINDS = ['incidents', 'minutes', 'hours', 'events', 'notes', 'samples'];
const MAX_SAMPLE_DAYS = 7;
const VERDICTS = { home_network: 'Home network', beyond_router: 'Router answered locally', locality_undetermined: 'Locality undetermined', one_provider: 'One provider', dns: 'DNS', router_dns: 'Router DNS', web: 'Web', slow: 'Slow' };
const FINDINGS = { also_silent: 'ISP first hop also silent', also_delayed: 'ISP first hop also delayed', answering: 'ISP first hop answering', undetermined: 'Undetermined' };

// The export label for a probe. Internet targets that aren't well-known resolvers are numbered "Internet target N":
// first the configured ones (`known`, in a fixed order, so N is the same host in every file), then any others in
// the order they appear.
function labeler(known = []) {
  const others = new Map();
  for (const l of known) if (!KNOWN_PUBLIC.has(l) && !others.has(l)) others.set(l, `Internet target ${others.size + 1}`);
  return (label) => {
    if (label === 'lan-gateway') return 'LAN gateway';
    if (label === 'isp-first-hop') return 'ISP first hop';
    if (label === 'dns') return 'DNS';
    if (label === 'web') return 'Web';
    if (KNOWN_PUBLIC.has(label)) return label;
    if (!others.has(label)) others.set(label, `Internet target ${others.size + 1}`);
    return others.get(label);
  };
}

// ── CSV ──────────────────────────────────────────────────────────────────────────────────────────────────────
// RFC 4180: CRLF line ends, fields quoted when they hold a comma, quote or line break, quotes doubled. A text
// cell starting with = + - @ tab or CR gets a leading apostrophe, so a note can never become a spreadsheet formula.
// Numbers are written as numbers (a negative clock jump is not a formula).
function cell(value) {
  if (value == null) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(Math.round(value * 1000) / 1000) : '';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
const row = (values) => `${values.map(cell).join(',')}\r\n`;
const BOM = '﻿';

// ── Time ─────────────────────────────────────────────────────────────────────────────────────────────────────
function timeFormatter(timeZone) {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23', timeZoneName: 'longOffset' });
  let lastSecond = null;
  let lastLocal = '';
  return {
    utc: (t) => (Number.isFinite(t) ? new Date(Math.round(t * 1000)).toISOString() : ''),
    // "2026-11-30 13:05:42 -05:00": household wall time with its UTC offset. The last second is cached: samples
    // come in runs of several probes per second, and Intl formatting dominates a large export.
    local: (t) => {
      if (!Number.isFinite(t)) return '';
      const second = Math.floor(t);
      if (second === lastSecond) return lastLocal;
      const p = Object.fromEntries(fmt.formatToParts(new Date(second * 1000)).map((x) => [x.type, x.value]));
      const offset = (p.timeZoneName || 'GMT').replace('GMT', '') || '+00:00';
      lastSecond = second;
      lastLocal = `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second} ${offset}`;
      return lastLocal;
    },
  };
}

// ── Row builders, one per kind (each yields arrays of cells, the header first) ───────────────────────────────

function webSteps(checks) {
  return ['dns', 'connect', 'tls', 'http'].filter((step) => checks?.web?.steps?.includes(step));
}

function* incidentRows(incidents, { time, label }) {
  const probes = [...new Set(incidents.flatMap((i) => Object.keys(i.probes || {})))];
  const order = (l) => ({ 'lan-gateway': 0, 'isp-first-hop': 1 }[l] ?? 2);
  probes.sort((a, b) => order(a) - order(b) || a.localeCompare(b));
  const head = ['start_utc', 'start_local', 'end_utc', 'end_local', 'span_s', 'impaired_s', 'type', 'target', 'verdict', 'first_hop_finding',
    'single_target', 'ended_at_restart', 'held_replies_max_s', 'failing_steps'];
  for (const p of probes) for (const f of ['sent', 'on_time', 'late', 'lost', 'worst_rtt_ms']) head.push(`${label(p)} ${f}`);
  head.push('router_responsive_s', 'router_impaired_s', 'router_unknown_s', 'first_hop_known_s', 'first_hop_silent_s',
    'first_hop_late_s', 'first_hop_answering_s', 'first_hop_baseline_known_s', 'first_hop_baseline_answering_s');
  for (const name of ['router_dns', 'public_dns', 'https']) head.push(`${name}_attempts`, `${name}_failed`, `${name}_max_success_ms`);
  head.push('https_failure_steps');
  for (const phase of ['before_30s', 'during']) {
    for (const field of ['known_s', 'peak_up_mbps', 'peak_down_mbps', 'peak_up_pct', 'peak_down_pct']) head.push(`wan_${phase}_${field}`);
  }
  yield head;
  for (const i of incidents) {
    const finding = i.verdict === 'beyond_router' && i.firstHop && i.firstHop.reason !== 'no_first_hop' ? FINDINGS[i.firstHop.finding] || i.firstHop.finding : '';
    const burst = i.lateBursts?.length ? Math.max(...i.lateBursts.map((b) => b.maxRttMs)) / 1000 : null;
    const r = [time.utc(i.start), time.local(i.start), time.utc(i.end), time.local(i.end), i.spanS, i.impairedS ?? null, i.type, i.target ? label(i.target) : '',
      VERDICTS[i.verdict] || i.verdict, finding, Boolean(i.singleTarget), Boolean(i.closedAtRestart || i.status === 'closed_at_restart'),
      burst, (i.steps || []).join(' ')];
    for (const p of probes) {
      const c = i.probes?.[p];
      r.push(c?.sent ?? null, c?.on_time ?? null, c?.late ?? null, c?.lost ?? null, c?.worstRttMs ?? null);
    }
    const v = i.verdictSeconds;
    const e = i.verdict === 'beyond_router' ? i.firstHop?.evidence : null;
    r.push(v?.beyond_router, v?.home_network, v?.locality_undetermined, e?.knownS, e?.lostS, e?.lateS,
      e?.okS, e?.baselineKnownS, e?.baselineOkS);
    const checks = i.stallChecks;
    for (const c of [checks?.routerDns, checks?.publicDns, checks?.web]) r.push(c?.attempts, c?.failed, c?.maxOkMs);
    r.push(webSteps(checks).join(' '));
    for (const w of [i.wanLoad?.before, i.wanLoad?.during]) {
      r.push(...[w?.knownS, w?.upMbps, w?.downMbps, w?.upPct, w?.downPct].map((v) => Number.isFinite(v) ? v : null));
    }
    yield r;
  }
}

function* summaryRows(rows, { time, label }) {
  yield ['time_utc', 'time_local', 'probe', 'sent', 'on_time', 'late', 'lost', 'error', 'unmeasured', 'known_s', 'impaired_s', 'slow_s',
    'approx_p50_ms', 'approx_p95_ms', 'min_rtt_ms', 'max_rtt_ms', 'quorum_impaired_s', 'quorum_known_s'];
  const approx = (hist, p) => { const v = percentile(hist, p); return v === Infinity ? null : v; };
  for (const r of rows) {
    for (const [probe, p] of Object.entries(r.probes || {})) {
      yield [time.utc(r.t), time.local(r.t), label(probe), p.sent, p.on_time, p.late, p.lost, p.error, p.unmeasured, p.knownS, p.impairedS, p.slowS,
        approx(p.hist, 50), approx(p.hist, 95), p.minRtt, p.maxRtt, r.quorum?.impairedS ?? null, r.quorum?.knownS ?? null];
    }
  }
}

// Events: what happened, never an address unless asked (ip), never free text.
function eventDetail(e, { ip }) {
  switch (e.type) {
    case 'unmeasured': return { what: 'Not measured', detail: `${e.reason || ''}`.replace(/_/g, ' '), seconds: Number.isFinite(e.to) && Number.isFinite(e.from) ? e.to - e.from : null };
    case 'clock_jump': return { what: 'Clock jump', detail: e.reason === 'across_restart' ? 'across a restart' : 'while running', seconds: e.deltaS };
    case 'restart': return { what: 'Home Watch restarted', detail: '', seconds: null };
    case 'restore': return { what: 'Restored from a backup', detail: '', seconds: null };
    case 'first_hop': return { what: e.address ? 'Observed first hop changed' : 'First hop not found', detail: String(e.reason || '').replace(/_/g, ' '), seconds: null };
    case 'egress': return { what: 'Egress IP changed', detail: ip ? `${e.previous || '?'} -> ${e.ip || '?'}` : '', seconds: null };
    case 'settings': return { what: 'Settings changed', detail: Object.keys(e.changed || {}).filter((k) => k !== 'firstHopPin').concat('firstHopPin' in (e.changed || {}) ? ['first-hop pin'] : []).join(' '), seconds: null };
    default: return null;
  }
}

function* eventRows(events, { time, ip }) {
  yield ['time_utc', 'time_local', 'event', 'detail', 'seconds'];
  for (const e of events) {
    const d = eventDetail(e, { ip });
    if (!d) continue;
    if (e.type === 'first_hop' && e.reason === 'revalidated') continue;
    const t = e.wall ?? e.from ?? e.at;
    yield [time.utc(t), time.local(t), d.what, d.detail, d.seconds];
  }
}

function* noteRows(notes, { time }) {
  yield ['time_utc', 'time_local', 'note'];
  for (const n of [...notes].sort((a, b) => a.at - b.at)) yield [time.utc(n.at), time.local(n.at), n.text];
}

function* sampleRows(records, { time, label }, { header = true } = {}) {
  if (header) yield ['send_utc', 'send_local', 'probe', 'seq', 'outcome', 'rtt_ms', 'reply_utc'];
  for (const r of records) {
    if (r.type !== 'final') continue;
    yield [time.utc(r.sendWall), time.local(r.sendWall), label(r.target), r.seq, r.outcome, r.rttMs ?? null, r.replyWall != null ? time.utc(r.replyWall) : ''];
  }
}

module.exports = {
  BOM, KINDS, KNOWN_PUBLIC, MAX_SAMPLE_DAYS, cell, eventRows, incidentRows, labeler, noteRows, row, sampleRows, summaryRows, timeFormatter, webSteps,
};
