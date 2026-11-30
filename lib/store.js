'use strict';

// Files, no database (docs/plan-phase-1.md, "Storage"). This slice writes raw/ and live/:
//
//   raw/YYYY-MM-DD/<probe>.csv        one line per sent record and per final record, filed by send time
//   raw/YYYY-MM-DD/_context.ndjson    a start-of-day checkpoint, then sessions, gaps, clock jumps, sender events,
//                                     first-hop and settings changes: what a replay needs to judge those days
//   live/minutes/YYYY-MM-DD.ndjson    one row per final minute (lib/summary.js)
//   live/incidents.ndjson             the incident journal
//   live/events.ndjson                gaps, clock jumps, restarts, first-hop and egress changes: kept forever
//   live/heartbeat                    the last moment this process knew it was measuring
//
// Days are household-timezone calendar days. Every write goes through one serialized queue. Appends are
// buffered and flushed every second; open files are fsynced every ten seconds and on close. Readers skip any
// line they can't parse, so a torn last line from a crash is harmless. Gzipped (.gz) day files, which
// compaction writes later, are read the same way.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const SAFE_NAME = /^[A-Za-z0-9._-]{1,64}$/;

function dayFormatter(timeZone) {
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (epochS) => fmt.format(new Date(epochS * 1000)); // en-CA formats as YYYY-MM-DD
}

// Raw CSV lines. Sessions are digits and targets come from the file name, so no field needs quoting.
//   s,<session>,<seq>,<sendWall>,<ok 1|0>,<errno>
//   f,<session>,<seq>,<sendWall>,<outcome>,<rttMs>,<replyWall>
function rawLine(rec) {
  if (rec.type === 'sent') return `s,${rec.session},${rec.seq},${rec.sendWall},${rec.ok ? 1 : 0},${rec.errno || ''}`;
  return `f,${rec.session},${rec.seq},${rec.sendWall},${rec.outcome},${rec.rttMs ?? ''},${rec.replyWall ?? ''}`;
}

const OUTCOMES = new Set(['on_time', 'late', 'lost', 'error', 'unmeasured']);

// Exact field counts and known outcomes: a torn line (cut anywhere) parses to nothing rather than to a different
// record.
function parseRawLine(line, target) {
  const f = line.split(',');
  const num = (x) => (x === '' || x == null ? undefined : Number(x));
  if (f[0] === 's' && f.length === 6) {
    const rec = { type: 'sent', session: f[1], target, seq: Number(f[2]), sendWall: Number(f[3]), ok: f[4] === '1' };
    if (f[5]) rec.errno = f[5];
    return Number.isFinite(rec.seq) && Number.isFinite(rec.sendWall) ? rec : null;
  }
  if (f[0] === 'f' && f.length === 7 && OUTCOMES.has(f[4])) {
    const rec = { type: 'final', session: f[1], target, seq: Number(f[2]), sendWall: Number(f[3]), outcome: f[4] };
    const rtt = num(f[5]);
    const reply = num(f[6]);
    const replied = f[4] === 'on_time' || f[4] === 'late';
    if (replied && (!Number.isFinite(rtt) || !Number.isFinite(reply))) return null;
    if (rtt != null) rec.rttMs = rtt;
    if (reply != null) rec.replyWall = reply;
    return Number.isFinite(rec.seq) && Number.isFinite(rec.sendWall) ? rec : null;
  }
  return null;
}

// Lines of a file and of its gzipped form, gzip first (it holds the earlier lines: a write after compaction
// lands in a new plain file, which the next compaction folds in), or [] if neither exists. Compaction and reads
// run in this one thread, so a read never sees a half-finished fold. A torn gzip (gzips are written by rename,
// so a crash can't produce one) is reported, not hidden.
//
// A crash between writing a fold's .gz and removing its plain file leaves the plain lines in both: a plain file
// the .gz already ends with is skipped here, and removed by the next fold (lib/compact.js gzipInPlace).
function readLines(file) {
  let gzText = '';
  let plainText = null;
  try { gzText = zlib.gunzipSync(fs.readFileSync(`${file}.gz`)).toString('utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  try { plainText = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const alreadyFolded = plainText != null && gzText && plainText.length > 0 && gzText.endsWith(plainText);
  const text = alreadyFolded || plainText == null ? gzText : gzText + plainText;
  return text.split('\n').filter(Boolean);
}

function parseJsonLines(lines) {
  const out = [];
  let skipped = 0;
  for (const line of lines) {
    try { out.push(JSON.parse(line)); } catch { skipped += 1; }
  }
  return { rows: out, skipped };
}

function createStore({ dir, timezone = 'UTC', node = null, flushMs = 1000, syncMs = 10000 } = {}) {
  if (!dir) throw new Error('the store needs a directory');
  const dayOf = dayFormatter(timezone);
  const rawDir = path.join(dir, 'raw');
  const liveDir = path.join(dir, 'live');
  const paths = {
    root: dir,
    rawDir,
    liveDir,
    raw: (day, name) => path.join(rawDir, day, name),
    minutes: (day) => path.join(liveDir, 'minutes', `${day}.ndjson`),
    hours: (month) => path.join(liveDir, 'hours', `${month}.ndjson.gz`),
    clip: (id) => path.join(liveDir, 'clips', `${String(id).replace(/[^A-Za-z0-9._-]/g, '_')}.csv.gz`),
    journal: path.join(liveDir, 'incidents.ndjson'),
    events: path.join(liveDir, 'events.ndjson'),
    heartbeat: path.join(liveDir, 'heartbeat'),
    compaction: path.join(liveDir, 'compaction.json'),
  };

  let chain = Promise.resolve();
  const queue = (fn) => {
    const run = chain.then(fn);
    chain = run.catch(() => {});
    return run;
  };

  const pending = new Map();  // file -> lines waiting for the next flush
  const handles = new Map();  // file -> FileHandle
  const knownDirs = new Set();
  const checkpointed = new Set(); // days whose _context.ndjson has its start-of-day checkpoint
  let checkpoint = () => ({});    // supplies the effective state for a new day's checkpoint
  let failures = 0;

  function enqueueLine(file, line) {
    if (!pending.has(file)) pending.set(file, []);
    pending.get(file).push(line);
  }

  function contextLine(day, rec) {
    const file = paths.raw(day, '_context.ndjson');
    if (!checkpointed.has(day)) {
      checkpointed.add(day);
      if (!fs.existsSync(file)) enqueueLine(file, JSON.stringify({ type: 'checkpoint', day, node, ...checkpoint() }));
    }
    enqueueLine(file, JSON.stringify({ ...rec, node }));
  }

  async function handleFor(file) {
    let handle = handles.get(file);
    if (handle) return handle;
    const parent = path.dirname(file);
    if (!knownDirs.has(parent)) { await fs.promises.mkdir(parent, { recursive: true }); knownDirs.add(parent); }
    handle = await fs.promises.open(file, 'a+', 0o640);
    // A crash can leave a torn last line. Start on a fresh line, so the first record after it isn't glued to
    // the fragment and lost with it.
    const { size } = await handle.stat();
    if (size > 0) {
      const last = Buffer.alloc(1);
      await handle.read(last, 0, 1, size - 1);
      if (last[0] !== 0x0a) await handle.appendFile('\n');
    }
    handles.set(file, handle);
    return handle;
  }

  // drain() and releaseDay() do their work directly: call them only from inside a queued step (compaction and
  // publishing do, so that nothing can slip in between a flush and what follows it). flush() is the queued form.
  async function drain() {
    const batch = [...pending.entries()];
    pending.clear();
    for (const [file, lines] of batch) {
      try {
        const handle = await handleFor(file);
        await handle.appendFile(`${lines.join('\n')}\n`);
      } catch (error) {
        failures += 1;
        console.warn(`[home-watch] write to ${file} failed: ${error.message}`);
      }
    }
  }
  function flush() { return queue(drain); }

  async function releaseDay(day) {
    for (const [file, handle] of [...handles]) {
      if (!file.includes(`${path.sep}${day}`)) continue;
      await handle.sync().catch(() => {});
      await handle.close().catch(() => {});
      handles.delete(file);
    }
  }

  function sync() {
    return queue(async () => {
      for (const handle of handles.values()) await handle.sync().catch(() => {});
    });
  }

  // Closes files of days other than today (and the minute file), so long runs don't hold every day open.
  function closeStale(today) {
    return queue(async () => {
      for (const [file, handle] of [...handles]) {
        if (file.includes(`${path.sep}${today}`)) continue;
        if (file === paths.journal || file === paths.events) continue;
        await handle.sync().catch(() => {});
        await handle.close().catch(() => {});
        handles.delete(file);
      }
    });
  }

  const flushTimer = flushMs ? setInterval(() => { flush(); }, flushMs) : null;
  const syncTimer = syncMs ? setInterval(() => { sync(); }, syncMs) : null;
  flushTimer?.unref?.();
  syncTimer?.unref?.();

  return {
    dayOf,
    paths,
    queue,
    flush,
    sync,
    closeStale,
    stats: () => ({ failures, open: handles.size }),
    setCheckpoint(fn) { checkpoint = fn; },

    // A ledger record from lib/ping-probe.js, or a context record (session, unmeasured, clock_jump, sender,
    // first_hop, settings, restart). Sends are filed by send time, so a late final joins its send's day.
    appendRaw(rec) {
      if (rec.type === 'sent' || rec.type === 'final') {
        if (!SAFE_NAME.test(String(rec.target))) return;
        enqueueLine(paths.raw(dayOf(rec.sendWall), `${rec.target}.csv`), rawLine(rec));
        return;
      }
      if (rec.type === 'dup') return;
      const at = rec.wall ?? rec.from ?? rec.at;
      if (!Number.isFinite(at)) return;
      contextLine(dayOf(at), rec);
      if (rec.type === 'attempt') return; // DNS and Web attempts stay in the raw context: they are not events
      // A first hop answering again as before is raw context only; the events file (kept forever) gets changes.
      if (rec.type === 'first_hop' && rec.reason === 'revalidated') return;
      if (['unmeasured', 'clock_jump', 'restart', 'first_hop', 'egress', 'restore', 'settings'].includes(rec.type)) {
        enqueueLine(paths.events, JSON.stringify({ ...rec, node }));
      }
    },

    appendJournal(entry) { enqueueLine(paths.journal, JSON.stringify({ ...entry, node })); },
    appendMinute(row) { enqueueLine(paths.minutes(dayOf(row.t)), JSON.stringify(row)); },

    writeHeartbeat(epochS) {
      return queue(async () => {
        await fs.promises.mkdir(liveDir, { recursive: true });
        const tmp = `${paths.heartbeat}.tmp`;
        await fs.promises.writeFile(tmp, `${epochS}\n`, { mode: 0o640 });
        const handle = await fs.promises.open(tmp, 'r');
        await handle.sync().catch(() => {});
        await handle.close();
        await fs.promises.rename(tmp, paths.heartbeat);
      });
    },

    readHeartbeat() {
      try {
        const value = Number(fs.readFileSync(paths.heartbeat, 'utf8').trim());
        return Number.isFinite(value) ? value : null;
      } catch { return null; }
    },

    readJournal() { return parseJsonLines(readLines(paths.journal)).rows; },
    readEvents() { return parseJsonLines(readLines(paths.events)).rows; },
    readMinutes(day) { return parseJsonLines(readLines(paths.minutes(day))).rows; },
    readHours(month) { return parseJsonLines(readLines(paths.hours(month).replace(/\.gz$/, ''))).rows; },

    // Releases every open file of `day` (before compaction rewrites them), through the queue.
    closeDay(day) { return queue(() => releaseDay(day)); },
    drain,
    releaseDay,
    // Straight to live/events.ndjson (the rebuild after a restore puts back what the snapshot predates).
    appendEvent(rec) { enqueueLine(paths.events, JSON.stringify({ ...rec, node: rec.node ?? node })); },

    // The latest minute written, scanning back over the last few calendar days' files (stepping by 12 hours, so
    // a 23-hour day is never skipped).
    lastMinute(nowS, days = 3) {
      const seen = [];
      for (let k = 0; k <= days * 2; k += 1) {
        const day = dayOf(nowS - k * 43200);
        if (!seen.includes(day)) seen.push(day);
      }
      for (const day of seen) {
        const rows = this.readMinutes(day);
        if (rows.length) return rows.reduce((max, r) => Math.max(max, r.t), -Infinity);
      }
      return null;
    },

    // Raw and context records for sends (or context moments) in [from, to], from every day file touching it.
    // `cache` (a Map) keeps parsed files across calls, so recovery's hour-by-hour reads parse each file once.
    readRaw(from, to, { cache = null } = {}) {
      const parsed = (file, parse) => {
        if (cache && cache.has(file)) return cache.get(file);
        const value = parse();
        if (cache) cache.set(file, value);
        return value;
      };
      const out = [];
      const days = new Set([dayOf(to)]);
      for (let t = from; t <= to; t += 3600) days.add(dayOf(t));
      for (const day of [...days].sort()) {
        const dayDir = path.join(rawDir, day);
        let names = [];
        try { names = fs.readdirSync(dayDir); } catch { continue; }
        for (const name of names) {
          const base = name.replace(/\.gz$/, '');
          // Both forms are read through the plain name (readLines takes the .gz too): skip the .gz entry if the
          // plain one is also listed.
          if (name !== base && names.includes(base)) continue;
          const file = path.join(dayDir, base);
          if (base === '_context.ndjson') {
            for (const rec of parsed(file, () => parseJsonLines(readLines(file)).rows)) {
              if (rec.type === 'checkpoint') continue;
              const start = rec.wall ?? rec.from ?? rec.at;
              const end = rec.to ?? start;
              if (end >= from && start <= to) out.push(rec);
            }
          } else if (base.endsWith('.csv')) {
            const target = base.slice(0, -4);
            const recs = parsed(file, () => readLines(file).map((line) => parseRawLine(line, target)).filter(Boolean));
            for (const rec of recs) if (rec.sendWall >= from && rec.sendWall <= to) out.push(rec);
          }
        }
      }
      out.sort((a, b) => (a.sendWall ?? a.wall ?? a.from ?? 0) - (b.sendWall ?? b.wall ?? b.from ?? 0));
      return out;
    },

    async close() {
      if (flushTimer) clearInterval(flushTimer);
      if (syncTimer) clearInterval(syncTimer);
      await flush();
      await queue(async () => {
        for (const handle of handles.values()) {
          await handle.sync().catch(() => {});
          await handle.close().catch(() => {});
        }
        handles.clear();
      });
    },
  };
}

module.exports = { createStore, parseJsonLines, parseRawLine, rawLine, readLines };
