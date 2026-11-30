'use strict';

// Compaction (docs/plan-phase-1.md, "Compaction: keep the shape of history"):
//
//   - Closing a day, at 00:05 household time plus the horizon, in this order (each step safe to repeat):
//       1. the day's hours, from its final minutes (UTC hours; an hour straddling two household days takes
//          minutes from both);
//       2. gzip the day's raw files and its minute file;
//       3. delete what has aged out: raw after RAW_RETENTION_DAYS (30), minutes after MINUTE_RETENTION_DAYS (90),
//          except raw that a pending clip job still needs. Hours, clips and the journal are kept forever.
//     A day whose close didn't finish is closed again: live/compaction.json lists the days fully closed.
//   - Clip jobs (journaled when an incident is finalized) run once due: the raw records of every probe from 10
//     minutes before to 10 minutes after the incident go to live/clips/<id>.csv.gz. A job whose raw data is gone
//     is journaled as clip_unavailable.
//
// Everything that writes runs through the store's queue, so it never interleaves with appends.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const { mergeRows } = require('./summary');
const { parseJsonLines, rawLine, readLines } = require('./store');

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// Writes a file by temp + fsync + rename, then fsyncs its directory.
function writeAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w', 0o640);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  syncDir(path.dirname(file));
}

function syncDir(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch { /* not every platform can fsync a directory */ } finally {
    if (fd != null) fs.closeSync(fd);
  }
}

// plain + any existing .gz → one .gz holding both (gz first: it was written earlier), then the plain is removed.
// Safe to repeat, including after a crash between the two steps: a .gz that already ends with the plain file's
// bytes was written by the interrupted fold, so the plain file is only removed.
function gzipInPlace(plain) {
  const gz = `${plain}.gz`;
  if (!fs.existsSync(plain)) return false;
  const tail = fs.readFileSync(plain);
  const head = fs.existsSync(gz) ? zlib.gunzipSync(fs.readFileSync(gz)) : Buffer.alloc(0);
  const folded = tail.length > 0 && head.length >= tail.length && head.subarray(head.length - tail.length).equals(tail);
  if (!folded) writeAtomic(gz, zlib.gzipSync(Buffer.concat([head, tail])));
  fs.unlinkSync(plain);
  syncDir(path.dirname(plain));
  return true;
}

const utcMonth = (t) => new Date(t * 1000).toISOString().slice(0, 7);

function createCompactor({ store, settings = {}, now = () => Date.now() / 1000, rawRetentionDays = 30, minuteRetentionDays = 90 } = {}) {
  const horizonS = settings.horizonS ?? 120;
  const { paths } = store;

  function readState() {
    try { return JSON.parse(fs.readFileSync(paths.compaction, 'utf8')); } catch { return { closedDays: [] }; }
  }
  function writeState(state) { writeAtomic(paths.compaction, `${JSON.stringify(state)}\n`); }

  function listDays(dir) {
    try { return fs.readdirSync(dir).filter((d) => DAY_RE.test(d)).sort(); } catch { return []; }
  }
  function minuteDays() {
    try {
      return [...new Set(fs.readdirSync(path.join(paths.liveDir, 'minutes')).filter((n) => !n.includes('.tmp-'))
        .map((n) => n.slice(0, 10)).filter((d) => DAY_RE.test(d)))].sort();
    } catch { return []; }
  }

  // Temp files a crashed writer (another process id) left behind.
  function removeStrayTemps() {
    const mine = `.tmp-${process.pid}`;
    const dirs = [path.join(paths.liveDir, 'minutes'), path.join(paths.liveDir, 'hours'), path.join(paths.liveDir, 'clips'), paths.liveDir,
      ...listDays(paths.rawDir).map((d) => path.join(paths.rawDir, d))];
    let removed = 0;
    for (const dir of dirs) {
      let names = [];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const n of names) {
        if (n.includes('.tmp-') && !n.endsWith(mine)) { fs.rmSync(path.join(dir, n), { force: true }); removed += 1; }
      }
    }
    return removed;
  }

  // Clip jobs from the journal that are still pending. Jobs settled in this process are remembered too: their
  // journal entries may still be buffered.
  const settledHere = new Set();
  function clipJobs() {
    const jobs = new Map();
    const settled = new Set(settledHere);
    for (const e of store.readJournal()) {
      if (e.event === 'clip_job') jobs.set(e.id, e);
      if (e.event === 'clip_done' || e.event === 'clip_unavailable') settled.add(e.id);
    }
    return [...jobs.values()].filter((j) => !settled.has(j.id));
  }

  // 1. Hours: every UTC hour touching `day`, rebuilt from the minute rows of that day and its neighbours.
  function writeHours(day) {
    const rows = store.readMinutes(day);
    if (!rows.length) return 0;
    const hours = new Set(rows.map((r) => Math.floor(r.t / 3600) * 3600));
    const neighbours = new Set();
    for (const h of hours) for (const t of [h, h + 3599]) neighbours.add(store.dayOf(t));
    const all = [...neighbours].flatMap((d) => (d === day ? rows : store.readMinutes(d)));
    const byMonth = new Map();
    for (const h of hours) {
      const inHour = all.filter((r) => r.t >= h && r.t < h + 3600);
      const merged = { ...mergeRows(inHour), t: h, minutes: inHour.length };
      if (!byMonth.has(utcMonth(h))) byMonth.set(utcMonth(h), []);
      byMonth.get(utcMonth(h)).push(merged);
    }
    for (const [month, fresh] of byMonth) {
      const keep = new Map(store.readHours(month).map((r) => [r.t, r]));
      for (const r of fresh) keep.set(r.t, r);
      const text = [...keep.values()].sort((a, b) => a.t - b.t).map((r) => JSON.stringify(r)).join('\n');
      writeAtomic(paths.hours(month), zlib.gzipSync(`${text}\n`));
    }
    return hours.size;
  }

  // 2. Gzip the day's raw files and minute file.
  function gzipDay(day) {
    let count = 0;
    const dayDir = path.join(paths.rawDir, day);
    for (const name of (fs.existsSync(dayDir) ? fs.readdirSync(dayDir) : [])) {
      if (!name.endsWith('.gz') && !name.includes('.tmp-')) count += gzipInPlace(path.join(dayDir, name)) ? 1 : 0;
    }
    count += gzipInPlace(paths.minutes(day)) ? 1 : 0;
    return count;
  }

  // 3. Retention. Raw days a pending clip job needs are pinned.
  function applyRetention(at) {
    const rawCutoff = store.dayOf(at - rawRetentionDays * 86400);
    const minuteCutoff = store.dayOf(at - minuteRetentionDays * 86400);
    const pinned = new Set();
    for (const job of clipJobs()) {
      for (let t = job.from; t <= job.to + 3600; t += 3600) if (t <= job.to) pinned.add(store.dayOf(t));
      pinned.add(store.dayOf(job.to));
    }
    const removed = { raw: [], minutes: [] };
    for (const day of listDays(paths.rawDir)) {
      if (day < rawCutoff && !pinned.has(day)) {
        fs.rmSync(path.join(paths.rawDir, day), { recursive: true, force: true });
        removed.raw.push(day);
      }
    }
    for (const day of minuteDays()) {
      if (day >= minuteCutoff) continue;
      for (const file of [paths.minutes(day), `${paths.minutes(day)}.gz`]) fs.rmSync(file, { force: true });
      removed.minutes.push(day);
    }
    if (removed.raw.length) syncDir(paths.rawDir);
    return removed;
  }

  // Days before the latest closable one, with data, not yet fully closed. A day is closable at 00:05 the next
  // household day plus the horizon: the day of (now - 5 min - horizon) is after it.
  function dueDays(at) {
    const closableBefore = store.dayOf(at - 5 * 60 - horizonS);
    const closed = new Set(readState().closedDays);
    const days = new Set([...listDays(paths.rawDir), ...minuteDays()]);
    return [...days].filter((d) => d < closableBefore && !closed.has(d)).sort();
  }

  function closeDayNow(day, at) {
    const hours = writeHours(day);
    const gzipped = gzipDay(day);
    const state = readState();
    // Keep the list short: a day older than both retentions has nothing left to close.
    const floor = store.dayOf(at - (Math.max(minuteRetentionDays, rawRetentionDays) + 5) * 86400);
    state.closedDays = [...new Set([...state.closedDays, day])].filter((d) => d >= floor).sort();
    writeState(state);
    return { day, hours, gzipped };
  }

  // Cuts the clip for one job: every probe's raw records in [from, to], plus unmeasured spans, as CSV.
  function cutClip(job) {
    const records = store.readRaw(job.from, job.to);
    const sends = records.filter((r) => r.type === 'sent' || r.type === 'final');
    if (!sends.some((r) => r.type === 'sent')) return null;
    const lines = ['target,kind,session,seq,sendWall,ok_or_outcome,errno_or_rttMs,replyWall'];
    for (const rec of records) {
      if (rec.type === 'sent' || rec.type === 'final') lines.push(`${rec.target},${rawLine(rec)}`);
      else if (rec.type === 'unmeasured') lines.push(`${rec.target || ''},u,,,${rec.from},${rec.to},${rec.reason || ''},`);
    }
    writeAtomic(paths.clip(job.id), zlib.gzipSync(`${lines.join('\n')}\n`));
    return lines.length - 1;
  }

  return {
    dueDays,
    // Closes every due day, then applies retention. Returns what it did.
    // Each day: buffered lines are flushed and the day's files released first (both through the queue), then the
    // day is closed as one queued step.
    async closeDueDays() {
      const at = now();
      const closed = [];
      const failed = [];
      await store.queue(async () => removeStrayTemps());
      for (const day of dueDays(at)) {
        // One queued step: buffered lines written, the day's files released, then the day closed, so nothing can
        // reopen a file between its release and its gzip. One bad file (a corrupt .gz) stops only its own day,
        // which stays unclosed and is retried next pass.
        try {
          closed.push(await store.queue(async () => {
            await store.drain();
            await store.releaseDay(day);
            return closeDayNow(day, at);
          }));
        } catch (error) {
          failed.push({ day, error: error.message });
          console.warn(`[home-watch] closing ${day} failed: ${error.message}`);
        }
      }
      // A write that reached a closed day after its close (it shouldn't, past the horizon) is folded in too.
      const refolded = await store.queue(async () => {
        await store.drain();
        let n = 0;
        for (const day of readState().closedDays) {
          try {
            await store.releaseDay(day);
            n += gzipDay(day);
          } catch (error) { console.warn(`[home-watch] refolding ${day} failed: ${error.message}`); }
        }
        return n;
      });
      const removed = await store.queue(async () => applyRetention(at));
      return { closed, failed, refolded, removed };
    },
    // Runs every clip job that is due; journals clip_done or clip_unavailable.
    runClipJobs() {
      return store.queue(async () => {
        const at = now();
        const results = [];
        for (const job of clipJobs()) {
          if (!(job.dueAt <= at)) continue;
          const lines = cutClip(job);
          settledHere.add(job.id);
          if (lines == null) {
            store.appendJournal({ at, event: 'clip_unavailable', id: job.id, reason: 'raw_gone' });
            results.push({ id: job.id, available: false });
          } else {
            store.appendJournal({ at, event: 'clip_done', id: job.id, file: path.basename(paths.clip(job.id)), lines });
            results.push({ id: job.id, available: true, lines });
          }
        }
        return results;
      });
    },
    readClip(id) {
      try { return zlib.gunzipSync(fs.readFileSync(paths.clip(id))).toString('utf8'); } catch { return null; }
    },
  };
}

module.exports = { createCompactor, gzipInPlace, syncDir, writeAtomic, parseJsonLines, readLines };
