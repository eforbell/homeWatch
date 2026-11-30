'use strict';

// CSV reports (docs/plan-phase-1.md, "Reports"): GET api/report.csv?kind&from&to&ip&notes.
//
//   kind     incidents | summary | events | notes | samples
//            summary picks the finest tier that fully covers the range: minute rows when minute retention reaches
//            back to `from`, else hour rows (the file is named minutes or hours, and X-Home-Watch-Tier says which).
//            samples is raw outcomes, only for ranges of 7 days or less that raw retention fully covers.
//   from,to  epoch seconds (default: the last 7 days); at most 366 days.
//   ip=1     include the egress IP in events. notes=1 is required for notes.csv. Exactly "1"; anything else is off.
//
// Rows come only from lib/export.js's row builders (the allowlist). The file is streamed with backpressure and
// built in hour-sized chunks that yield to the event loop, so collection never waits on a report; one report runs
// at a time.

const fs = require('fs');

const X = require('./export');
const { incidentsFromJournal } = require('./api');
const { mergeRows } = require('./summary');

const KINDS = ['incidents', 'summary', 'events', 'notes', 'samples'];
const MAX_RANGE_S = 366 * 86400;
const MAX_SAMPLE_S = X.MAX_SAMPLE_DAYS * 86400;
const DAY_NAME = /^(\d{4}-\d{2}-\d{2})(?:\.ndjson)?(?:\.gz)?$/;

// Resolves when `res` drains or closes, removing both listeners either way.
function drained(res) {
  return new Promise((resolve) => {
    const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
    res.on('drain', done);
    res.on('close', done);
  });
}

class ReportError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

function createReports({ store, notes, timezone = 'UTC', now = () => Date.now() / 1000 }) {
  let busy = false;
  const time = X.timeFormatter(timezone);

  // The oldest household day a tier holds (null when empty).
  function oldestDay(dir, { dirs = false } = {}) {
    let names = [];
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    const days = names.filter((d) => (dirs ? d.isDirectory() : d.isFile())).map((d) => DAY_NAME.exec(d.name)?.[1]).filter(Boolean).sort();
    return days[0] ?? null;
  }
  const minutesFrom = () => oldestDay(`${store.paths.liveDir}/minutes`);
  const rawFrom = () => oldestDay(store.paths.rawDir, { dirs: true });
  const hoursFrom = () => {
    let names = [];
    try { names = fs.readdirSync(`${store.paths.liveDir}/hours`); } catch { return null; }
    const months = names.map((n) => /^(\d{4}-\d{2})\.ndjson/.exec(n)?.[1]).filter(Boolean).sort();
    return months[0] ?? null;
  };

  function parse(query) {
    const kind = query.get('kind');
    if (!KINDS.includes(kind)) throw new ReportError(400, `kind is one of ${KINDS.join(', ')}`, 'bad_kind');
    const end = query.has('to') ? Number(query.get('to')) : now();
    const start = query.has('from') ? Number(query.get('from')) : end - 7 * 86400;
    if (!Number.isFinite(start) || !Number.isFinite(end) || !(start < end)) throw new ReportError(400, 'from must be before to', 'bad_range');
    if (end - start > MAX_RANGE_S) throw new ReportError(400, 'A report covers at most 366 days', 'bad_range');
    return { kind, from: start, to: Math.min(end, now()), ip: query.get('ip') === '1', withNotes: query.get('notes') === '1' };
  }

  // Hour rows for [from, to): the stored hours, then hours merged from minute rows for days not compacted yet.
  function* hourRows(from, to) {
    const months = new Set();
    for (let t = from; t < to + 31 * 86400; t += 28 * 86400) months.add(new Date(Math.min(t, to) * 1000).toISOString().slice(0, 7));
    const stored = [...months].sort().flatMap((m) => store.readHours(m)).filter((r) => r.t >= from && r.t < to);
    yield* stored;
    const after = stored.length ? stored[stored.length - 1].t + 3600 : from;
    const pending = new Map();
    for (let t = after; t < to; t += 86400) {
      for (const day of new Set([store.dayOf(t), store.dayOf(Math.min(t + 86399, to))])) {
        for (const r of store.readMinutes(day)) {
          if (r.t < after || r.t >= to) continue;
          const h = Math.floor(r.t / 3600) * 3600;
          if (!pending.has(h)) pending.set(h, new Map());
          pending.get(h).set(r.t, r);
        }
      }
    }
    for (const h of [...pending.keys()].sort((a, b) => a - b)) {
      const rows = [...pending.get(h).values()];
      yield { ...mergeRows(rows), t: h, minutes: rows.length };
    }
  }

  function* minuteRows(from, to) {
    const days = new Set([store.dayOf(to)]);
    for (let t = from; t <= to; t += 3600) days.add(store.dayOf(t));
    for (const day of [...days].sort()) yield* store.readMinutes(day).filter((r) => r.t >= from && r.t < to).sort((a, b) => a.t - b.t);
  }

  // Raw final outcomes, an hour at a time (each day file parsed once, then dropped).
  function* sampleRecords(from, to) {
    let cache = new Map();
    let cacheDay = null;
    for (let t = from; t < to; t += 3600) {
      const day = store.dayOf(t);
      if (day !== cacheDay) { cache = new Map(); cacheDay = day; }
      const chunk = store.readRaw(t, Math.min(t + 3600, to), { cache })
        .filter((r) => r.type === 'final' && r.sendWall >= t && r.sendWall < Math.min(t + 3600, to))
        .sort((a, b) => a.sendWall - b.sendWall || String(a.target).localeCompare(String(b.target)));
      yield chunk;
    }
  }

  // What to write, as { name, tier, rows: iterable of cell arrays (or arrays of them, for chunked kinds) }.
  function plan({ kind, from, to, ip, withNotes }) {
    const label = X.labeler();
    const ctx = { time, label, ip };
    if (kind === 'incidents') {
      const list = incidentsFromJournal(store.readJournal())
        .map(({ id, status, incident }) => ({ ...incident, id, status }))
        .filter((i) => i.start < to && (i.end ?? i.start) >= from)
        .sort((a, b) => a.start - b.start);
      return { name: 'incidents', rows: X.incidentRows(list, ctx) };
    }
    if (kind === 'events') {
      const events = store.readEvents().filter((e) => { const t = e.wall ?? e.from ?? e.at; return t >= from && t < to; });
      return { name: 'events', rows: X.eventRows(events, ctx) };
    }
    if (kind === 'notes') {
      if (!withNotes) throw new ReportError(400, 'Notes are left out unless asked for (notes=1)', 'notes_off');
      return { name: 'notes', rows: X.noteRows(notes.list({ from, to }), ctx) };
    }
    if (kind === 'summary') {
      const oldestMinute = minutesFrom();
      if (!oldestMinute && !hoursFrom()) throw new ReportError(404, 'No data for this range yet', 'no_data');
      const minutesCover = oldestMinute && oldestMinute <= store.dayOf(from);
      if (minutesCover) return { name: 'minutes', tier: 'minutes', rows: X.summaryRows(minuteRows(from, to), ctx) };
      return { name: 'hours', tier: 'hours', rows: X.summaryRows(hourRows(from, to), ctx) };
    }
    // samples
    if (to - from > MAX_SAMPLE_S) throw new ReportError(400, `Raw samples cover at most ${X.MAX_SAMPLE_DAYS} days`, 'bad_range');
    const oldestRaw = rawFrom();
    if (!oldestRaw || oldestRaw > store.dayOf(from)) throw new ReportError(404, 'Raw samples are kept for 30 days; this range starts before them', 'no_data');
    const header = X.sampleRows([], ctx).next().value;
    function* chunked() {
      yield [header];
      for (const chunk of sampleRecords(from, to)) {
        const rows = [...X.sampleRows(chunk, ctx)];
        rows.shift();
        yield rows;
      }
    }
    return { name: 'samples', tier: 'raw', chunks: chunked() };
  }

  const stamp = (t) => new Date(t * 1000).toISOString().slice(0, 10);

  // Streams the report to `res`. Throws ReportError (before anything is written) for a bad or uncoverable request.
  async function csv(res, query) {
    if (busy) throw new ReportError(429, 'Another report is being made; try again shortly', 'busy');
    const request = parse(query);
    const out = plan(request);
    busy = true;
    try {
      res.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="home-watch-${out.name}-${stamp(request.from)}-to-${stamp(request.to)}.csv"`,
        'cache-control': 'no-store',
        ...(out.tier ? { 'x-home-watch-tier': out.tier } : {}),
      });
      const write = async (text) => {
        if (res.destroyed) throw new ReportError(499, 'the client went away', 'gone');
        if (!res.write(text)) await drained(res);
      };
      await write(X.BOM);
      // Rows are pulled lazily and batched into ~64 KB writes; every 64 KB (and every raw hour) yields to the event
      // loop, so the collector's timers keep running.
      const tick = () => new Promise((resolve) => setImmediate(resolve));
      const rowsOf = out.chunks || [out.rows];
      for (const rows of rowsOf) {
        let buffer = '';
        for (const r of rows) {
          buffer += X.row(r);
          if (buffer.length > 65536) { await write(buffer); buffer = ''; await tick(); }
        }
        if (buffer) await write(buffer);
        await tick();
      }
      res.end();
    } catch (error) {
      if (!(error instanceof ReportError && error.code === 'gone')) console.warn(`[home-watch] report failed: ${error.message}`);
      res.destroy();
    } finally {
      busy = false;
    }
  }

  return { csv, coverage: () => ({ raw: rawFrom(), minutes: minutesFrom(), hours: hoursFrom() }) };
}

module.exports = { KINDS, ReportError, createReports };
