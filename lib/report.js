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
const path = require('path');

const X = require('./export');
const { incidentsFromJournal } = require('./api');
const { mergeRows } = require('./summary');
const { parseRawLine, readLines } = require('./store');

const DRAIN_TIMEOUT_MS = 60000;
const PARSE_BATCH = 20000;
const tick = () => new Promise((resolve) => setImmediate(resolve));

const KINDS = ['incidents', 'summary', 'events', 'notes', 'samples'];
const MAX_RANGE_S = 366 * 86400;
const MAX_SAMPLE_S = X.MAX_SAMPLE_DAYS * 86400;
const DAY_NAME = /^(\d{4}-\d{2}-\d{2})(?:\.ndjson)?(?:\.gz)?$/;

// Resolves when `res` drains or closes, removing both listeners either way. A reader that stops reading (a phone
// asleep mid-download) is cut off after a minute, so it can't hold the one report slot.
function drained(res) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { res.destroy(); done(); }, DRAIN_TIMEOUT_MS);
    function done() { clearTimeout(timer); res.off('drain', done); res.off('close', done); resolve(); }
    res.on('drain', done);
    res.on('close', done);
  });
}

class ReportError extends Error {
  constructor(status, message, code) { super(message); this.status = status; this.code = code; }
}

// internet: the configured internet target labels, so "Internet target N" means the same host in every file.
function createReports({ store, notes, timezone = 'UTC', internet = [], state = {}, now = () => Date.now() / 1000 }) {
  let busy = false;
  const time = X.timeFormatter(timezone);
  const knownLabels = [...internet].sort();

  // The oldest household day a tier holds (null when empty).
  function oldestDay(dir, { dirs = false } = {}) {
    let names = [];
    try { names = fs.readdirSync(dir, { withFileTypes: true }); } catch { return null; }
    const days = names.filter((d) => (dirs ? d.isDirectory() : d.isFile())).map((d) => DAY_NAME.exec(d.name)?.[1]).filter(Boolean).sort();
    return days[0] ?? null;
  }
  const minutesFrom = () => oldestDay(`${store.paths.liveDir}/minutes`);
  // Raw days run back contiguously from the newest: an older day kept only for a pending clip doesn't count.
  const rawFrom = () => {
    let names = [];
    try { names = fs.readdirSync(store.paths.rawDir, { withFileTypes: true }); } catch { return null; }
    const days = new Set(names.filter((d) => d.isDirectory() && /^\d{4}-\d{2}-\d{2}$/.test(d.name)).map((d) => d.name));
    if (!days.size) return null;
    let day = [...days].sort().pop();
    for (;;) {
      const prev = new Date(Date.parse(`${day}T12:00:00Z`) - 86400000).toISOString().slice(0, 10);
      if (!days.has(prev)) return day;
      day = prev;
    }
  };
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
    const to = Math.min(end, now());
    if (!(start < to)) throw new ReportError(404, 'No data for this range yet', 'no_data');
    return { kind, from: start, to, ip: query.get('ip') === '1', withNotes: query.get('notes') === '1' };
  }

  // Hour rows for [from, to): the stored hours, then hours merged from minute rows for days not compacted yet.
  function* hourRows(from, to) {
    const months = new Set();
    for (let t = from; t < to + 31 * 86400; t += 28 * 86400) months.add(new Date(Math.min(t, to) * 1000).toISOString().slice(0, 7));
    const stored = [...months].sort().flatMap((m) => store.readHours(m)).filter((r) => r.t >= from && r.t < to);
    yield* stored;
    const after = stored.length ? stored[stored.length - 1].t + 3600 : from;
    const pending = new Map();
    const days = new Set([store.dayOf(to)]);
    for (let t = after; t < to; t += 43200) days.add(store.dayOf(t)); // 12 h steps: no DST day is skipped
    for (const day of [...days].sort()) {
      for (const r of store.readMinutes(day)) {
        if (r.t < after || r.t >= to) continue;
        const h = Math.floor(r.t / 3600) * 3600;
        if (!pending.has(h)) pending.set(h, new Map());
        pending.get(h).set(r.t, r);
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

  // Raw final outcomes, a household day at a time: each probe's file parsed in batches that yield to the event loop
  // (a day is ~86k lines per probe), then the day's finals in [from, to) sorted and handed out in hour-sized chunks.
  // Records live in the file of their send's day, so nothing crosses a day boundary.
  async function* sampleRecords(from, to) {
    const days = new Set([store.dayOf(to - 0.001)]);
    for (let t = from; t < to; t += 43200) days.add(store.dayOf(t));
    for (const day of [...days].sort()) {
      const dayDir = path.join(store.paths.rawDir, day);
      let names = [];
      try { names = fs.readdirSync(dayDir); } catch { continue; }
      const files = [...new Set(names.map((n) => n.replace(/\.gz$/, '')).filter((n) => n.endsWith('.csv')))].sort();
      const byHour = new Map(); // hour -> finals sent in it (sorted when handed out, an hour at a time)
      for (const base of files) {
        const target = base.slice(0, -4);
        const lines = readLines(path.join(dayDir, base));
        for (let i = 0; i < lines.length; i += PARSE_BATCH) {
          for (const line of lines.slice(i, i + PARSE_BATCH)) {
            if (line.charCodeAt(0) !== 102) continue; // 'f': finals only
            const rec = parseRawLine(line, target);
            if (!rec || rec.sendWall < from || rec.sendWall >= to) continue;
            const h = Math.floor(rec.sendWall / 3600);
            if (!byHour.has(h)) byHour.set(h, []);
            byHour.get(h).push(rec);
          }
          await tick();
        }
      }
      for (const h of [...byHour.keys()].sort((a, b) => a - b)) {
        yield byHour.get(h).sort((a, b) => a.sendWall - b.sendWall || (a.target < b.target ? -1 : a.target > b.target ? 1 : 0));
        byHour.delete(h);
      }
    }
  }

  // What to write, as { name, tier, rows: iterable of cell arrays (or arrays of them, for chunked kinds) }.
  function plan({ kind, from, to, ip, withNotes }) {
    const label = X.labeler(knownLabels);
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
    async function* chunked() {
      yield [header];
      for await (const chunk of sampleRecords(from, to)) {
        yield X.sampleRows(chunk, ctx, { header: false }); // lazy: rows are built as they're written
      }
    }
    return { name: 'samples', tier: 'raw', chunks: chunked() };
  }

  // File names carry household dates, the last one being the day the range ends in (its end is exclusive).
  const stamp = (t) => store.dayOf(t);

  // Streams the report to `res`. Throws ReportError (before anything is written) for a bad or uncoverable request.
  async function csv(res, query) {
    if (state.restoring) throw new ReportError(503, 'Home Watch is restoring a backup; try again in a minute', 'restoring');
    if (busy) throw new ReportError(429, 'Another report is being made; try again shortly', 'busy');
    const request = parse(query);
    const out = plan(request);
    busy = true;
    try {
      res.writeHead(200, {
        'content-type': 'text/csv; charset=utf-8',
        'content-disposition': `attachment; filename="home-watch-${out.name}-${stamp(request.from)}-to-${stamp(request.to - 1)}.csv"`,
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
      const rowsOf = out.chunks || [out.rows];
      for await (const rows of rowsOf) {
        // A restore that starts mid-report replaces live/ under it: stop (the download ends short).
        if (state.restoring) throw new ReportError(503, 'a restore started', 'restoring');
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
