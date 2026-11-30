'use strict';

// The stored history tiers, read for reports (CSV and PDF): minute rows (90 days), hour rows (forever) and raw
// days (30 days). Reports pick the finest tier that fully covers the range (docs/plan-phase-1.md, "Reports").

const fs = require('fs');
const path = require('path');

const { mergeRows } = require('./summary');

const DAY_NAME = /^(\d{4}-\d{2}-\d{2})(?:\.ndjson)?(?:\.gz)?$/;

// The oldest household day of minute rows (null when none).
function minutesFrom(store) {
  let names = [];
  try { names = fs.readdirSync(path.join(store.paths.liveDir, 'minutes'), { withFileTypes: true }); } catch { return null; }
  return names.filter((d) => d.isFile()).map((d) => DAY_NAME.exec(d.name)?.[1]).filter(Boolean).sort()[0] ?? null;
}

// The oldest UTC month of hour rows (null when none).
function hoursFrom(store) {
  let names = [];
  try { names = fs.readdirSync(path.join(store.paths.liveDir, 'hours')); } catch { return null; }
  return names.map((n) => /^(\d{4}-\d{2})\.ndjson/.exec(n)?.[1]).filter(Boolean).sort()[0] ?? null;
}

// Raw days run back contiguously from the newest: an older day kept only for a pending clip doesn't count.
function rawFrom(store) {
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
}

function* minuteRows(store, from, to) {
  const days = new Set([store.dayOf(to)]);
  for (let t = from; t <= to; t += 3600) days.add(store.dayOf(t));
  for (const day of [...days].sort()) yield* store.readMinutes(day).filter((r) => r.t >= from && r.t < to).sort((a, b) => a.t - b.t);
}

// Hour rows for [from, to): the stored hours, then hours merged from minute rows for days not compacted yet.
function* hourRows(store, from, to) {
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

// The finest summary tier that fully covers [from, to): { tier: 'minutes' | 'hours', rows } or null with no data.
function summaryTier(store, from, to) {
  const oldestMinute = minutesFrom(store);
  if (!oldestMinute && !hoursFrom(store)) return null;
  if (oldestMinute && oldestMinute <= store.dayOf(from)) return { tier: 'minutes', rows: minuteRows(store, from, to) };
  return { tier: 'hours', rows: hourRows(store, from, to) };
}

module.exports = { hourRows, hoursFrom, minuteRows, minutesFrom, rawFrom, summaryTier };
