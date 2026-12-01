'use strict';

// Receiving probe reports (docs/plan-phase-2.md, "Reporting" and "Storage"): the commit point, applying, and
// recovery. Phase 1 rebuilds its own data from a wall-time watermark; batches from devices arrive late and out of
// order, so they have their own contract:
//
// 1. Commit. A batch is normalized (known fields only), then appended to raw/probes/<device>/<day>.ndjson with its
//    batch id, the sender's kind, the receive time and the decisions made on arrival (which minutes were admitted,
//    the clock offsets applied, the expired ranges), and fsynced. Then an entry naming that exact record (file,
//    offset, length, SHA-256) is appended to raw/probes/received.ndjson and fsynced. That entry is the commit; only
//    then is the batch acknowledged. A raw record with no entry (a crash between the two appends) is never read. A
//    resent batch (same id, same minutes) is acknowledged and ignored; the same id with different minutes is a
//    probe that lost its place, and is refused.
// 2. Apply. Committed entries are applied in log order to the derived files (live/probe-minutes/<day>.ndjson).
//    Each write is appended and fsynced directly (not through the store's buffered appender, which logs a failed
//    write rather than failing), and live/probe-applied.json (the applied cursor) advances only after every write
//    for the entries it covers has reached disk. Any error stops applying, with the cursor where it was; only a
//    record that is definitely damaged (its bytes no longer match the log) is skipped, and that is written down.
//    Applying is idempotent: readers keep one row per device, target, probe minute and clock epoch (the last).
// 3. Recover. On start, every entry after the cursor is applied again, with the decisions recorded at commit. The
//    cursor names the log it counts (an id written as the log's first line) and the batch it stopped at, so a
//    cursor that doesn't match the log (a restored snapshot, a lost log) starts again from the beginning, which is
//    harmless.
//
// Live readings (last heard from, the Wi-Fi link, home state, clock offset, version) are kept in memory and rebuilt
// on start from each device's last record, and clock offsets from the last 25 hours of records: they change every
// minute and never touch topology.json.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { syncDir, writeAtomic } = require('./compact');
const { BUCKETS } = require('./summary');
const { normalizeMac } = require('./topology');

const TARGETS = ['home-server', 'lan-gateway', 'internet'];
const STATES = ['home', 'away', 'unknown', 'new_router'];
const SLOT_OUTCOMES = ['answered', 'timed_out', 'missed', 'not_measuring'];
const COUNTS = ['scheduled', 'answered', 'timedOut', 'missed', 'notMeasuring', 'spikes', 'jitterPairs', 'lossRunMax', 'lossRunStart', 'lossRunEnd'];
const MINUTE_FIELDS = ['target', ...COUNTS, 'minRtt', 'maxRtt', 'hist', 'jitterSum', 'first', 'last'];
const MAX_MINUTES = 3 * 1500;       // a day's backlog for three targets, with room to spare
const ACCEPT_PAST_S = 24 * 3600;    // minutes older than this are refused (plan: the 24-hour rule)
const OFFSET_LIFE_S = 25 * 3600;    // an offset older than this calibrates nothing
const READINGS_LIFE_S = 48 * 3600 + 600; // the room history's longest span, plus its margin
const MAX_UNCERTAINTY_S = 1;        // an exchange looser than this calibrates nothing
const ECHO_TOLERANCE_S = 1e-3;      // a shell probe may print the echoed server times with fewer digits
const ROUNDING_S = 1e-3;            // how far timestamps may be rounded (Date.now() is whole milliseconds)
const RATE = { reports: 300, windowS: 600 }; // per device: a day's backlog catches up in under an hour
const DEVICE = /^[0-9a-f]{12}$/;

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const count = (v, max = 100000) => Number.isInteger(v) && v >= 0 && v <= max;
const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const rttOk = (v) => v === null || (finite(v) && v >= 0 && v < 600000);
const epochOk = (v) => Number.isInteger(v) && v >= 0;
const text = (v, max) => (typeof v === 'string' && /^[\w .,:;()+/-]*$/.test(v) ? v.slice(0, max) : null);

// JSON with object keys sorted at every level, so the same data hashes the same whatever order a probe wrote it in.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isObject(value)) return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonical(value[k])}`).join(',')}}`;
  return JSON.stringify(value);
}

// A record whose bytes no longer match its log entry: skipped by apply, unlike any other error.
class DamagedRecord extends Error {}

// Appends one line and fsyncs it, returning { offset, length } of the line's bytes. A file whose last line was torn
// by a crash gets a newline first, so the new line starts clean. A new file's directory entry is fsynced too, and so
// is every directory level created for it.
function appendDurable(file, line) {
  const dir = path.dirname(file);
  const missing = [];
  for (let d = dir; !fs.existsSync(d); d = path.dirname(d)) missing.push(d);
  const created = !fs.existsSync(file);
  fs.mkdirSync(dir, { recursive: true });
  const fd = fs.openSync(file, 'a+', 0o640);
  try {
    let { size } = fs.fstatSync(fd);
    if (size > 0) {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) { fs.writeSync(fd, '\n'); size += 1; }
    }
    const bytes = Buffer.from(`${line}\n`);
    fs.writeSync(fd, bytes);
    fs.fsyncSync(fd);
    return { offset: size, length: bytes.length - 1 };
  } finally {
    fs.closeSync(fd);
    if (created) syncDir(dir);
    for (const d of missing) syncDir(path.dirname(d));
  }
}

function readJsonLines(file) {
  let content;
  try { content = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const out = [];
  for (const line of content.split('\n')) {
    if (!line) continue;
    try { out.push(JSON.parse(line)); } catch { /* a torn line */ }
  }
  return out;
}

// Validates a report body. Returns null when it's well-formed, else what's wrong. A malformed batch is refused as a
// whole: it is a probe bug, and committing half of it would hide that.
function invalid(body) {
  if (!isObject(body) || body.v !== 1) return 'Unknown report version.';
  if (!Number.isInteger(body.seq) || body.seq < 1) return 'A report needs a sequence number.';
  if (!STATES.includes(body.state)) return 'Unknown home state.';
  const minutes = body.minutes ?? [];
  if (!Array.isArray(minutes) || minutes.length > MAX_MINUTES) return 'Too many minutes in one report.';
  for (const m of minutes) {
    if (!isObject(m) || !TARGETS.includes(m.target) || !finite(m.t) || m.t % 60 !== 0 || !epochOk(m.epoch)) return 'A minute needs a target, a minute start and an epoch.';
    if (!COUNTS.every((k) => count(m[k] ?? 0, 600))) return 'A minute has a bad count.';
    if ((m.answered ?? 0) + (m.timedOut ?? 0) + (m.missed ?? 0) + (m.notMeasuring ?? 0) !== m.scheduled) return 'A minute\'s outcomes must add up to its slots.';
    if (!rttOk(m.minRtt ?? null) || !rttOk(m.maxRtt ?? null) || !(finite(m.jitterSum ?? 0) && (m.jitterSum ?? 0) >= 0)) return 'A minute has a bad round trip.';
    const hist = m.hist ?? {};
    if (!isObject(hist) || !Object.entries(hist).every(([b, n]) => /^(0|[1-9]\d*)$/.test(b) && Number(b) < BUCKETS && count(n, 600))) return 'A minute has a bad histogram.';
    if (Object.values(hist).reduce((a, n) => a + n, 0) !== (m.answered ?? 0)) return 'A minute\'s histogram must hold its answered sends.';
    for (const edge of [m.first, m.last]) {
      if (edge == null) continue;
      if (!isObject(edge) || !Number.isInteger(edge.slot) || !SLOT_OUTCOMES.includes(edge.outcome) || !rttOk(edge.rttMs ?? null)) return 'A minute has a bad first or last slot.';
    }
  }
  if (body.clock != null) {
    const c = body.clock;
    if (!isObject(c) || ![c.t0, c.t1, c.t2, c.t3].every(finite) || !epochOk(c.epoch0) || !epochOk(c.epoch3)) return 'A bad clock exchange.';
  }
  if (body.wifi != null && !isObject(body.wifi)) return 'A bad Wi-Fi reading.';
  if (body.expired != null) {
    if (!Array.isArray(body.expired) || body.expired.length > 100) return 'A bad expired record.';
    for (const e of body.expired) {
      if (!isObject(e) || !Number.isInteger(e.fromSeq) || !Number.isInteger(e.toSeq) || e.fromSeq < 1 || e.toSeq < e.fromSeq
        || e.toSeq >= body.seq || e.toSeq - e.fromSeq > 100000) return 'A bad expired record.';
    }
  }
  return null;
}

// Only the Wi-Fi fields Home Watch shows, with their types checked; anything else the probe sent is dropped. An
// unknown link is no reading at all.
function cleanWifi(w) {
  if (!isObject(w) || !['wifi', 'wired'].includes(w.link)) return null;
  const num = (v, lo, hi) => (finite(v) && v >= lo && v <= hi ? v : null);
  return {
    t: num(w.t, 0, 1e11),
    link: w.link,
    channel: num(w.channel, 1, 233),
    band: ['2.4', '5', '6'].includes(String(w.band)) ? String(w.band) : null,
    widthMhz: num(w.widthMhz, 5, 320),
    rssiDbm: num(w.rssiDbm, -120, 0),
    noiseDbm: num(w.noiseDbm, -120, 0),
    txRateMbps: num(w.txRateMbps, 0, 10000),
    phy: text(w.phy, 24),
    bssid: w.bssid == null ? null : normalizeMac(w.bssid),
  };
}

// What is kept of a report: known fields only, the Wi-Fi reading cleaned, strings filtered.
function normalize(body) {
  const minute = (m) => {
    const out = { t: m.t, epoch: m.epoch };
    for (const k of MINUTE_FIELDS) if (m[k] !== undefined) out[k] = m[k];
    return out;
  };
  return {
    v: 1,
    seq: body.seq,
    state: body.state,
    minutes: (body.minutes || []).map(minute),
    wifi: cleanWifi(body.wifi),
    version: text(body.version, 32),
    os: text(body.os, 64),
    vpn: body.vpn === true,
    clock: body.clock ? { t0: body.clock.t0, t1: body.clock.t1, t2: body.clock.t2, t3: body.clock.t3, epoch0: body.clock.epoch0, epoch3: body.clock.epoch3 } : null,
    expired: (body.expired || []).map((e) => ({ fromSeq: e.fromSeq, toSeq: e.toSeq })),
    newRouterMac: isObject(body.newRouter) ? normalizeMac(body.newRouter.mac) : null,
  };
}

// The clock offset (server minus probe) and its uncertainty from an NTP-style exchange, or null if it can't be
// trusted: the probe's two timestamps in different clock epochs (a step between them), the reply's server times
// not the ones Home Watch sent, or too loose.
function offsetFrom(c, issued) {
  if (!c || c.epoch0 !== c.epoch3) return null;
  if (!issued || Math.abs(issued.t1 - c.t1) > ECHO_TOLERANCE_S || Math.abs(issued.t2 - c.t2) > ECHO_TOLERANCE_S) return null;
  // A delay a hair below zero is timestamp rounding on either side, not an impossible exchange: allowed, and the
  // uncertainty widened to cover it.
  const delay = (c.t3 - c.t0) - (issued.t2 - issued.t1);
  if (!(delay >= -ROUNDING_S)) return null;
  const uncertaintyS = Math.max(delay, 0) / 2 + ROUNDING_S;
  if (uncertaintyS > MAX_UNCERTAINTY_S) return null;
  return { epoch: c.epoch3, offsetS: ((issued.t1 - c.t0) + (issued.t2 - c.t3)) / 2, uncertaintyS };
}

function createProbeIngest({ rawDir, liveDir, dayOf, now = () => Date.now() / 1000, append = appendDurable }) {
  const probesDir = path.join(rawDir, 'probes');
  const logFile = path.join(probesDir, 'received.ndjson');
  const cursorFile = path.join(liveDir, 'probe-applied.json');
  const minutesFile = (day) => path.join(liveDir, 'probe-minutes', `${day}.ndjson`);

  let logId;          // the log's identity, its first line
  let log;            // entries, in order of n
  let byBatch;        // batch id -> entry
  let cursor;         // { logId, n, batch }
  let applied;        // index into log of the first entry not yet applied
  const offsets = new Map();  // device -> Map(epoch -> { epoch, offsetS, uncertaintyS, at })
  const issued = new Map();   // device -> { t1, t2 } of the last reply (memory only: a restart skips one exchange)
  const live = new Map();     // device -> { lastHeard, state, wifi, version, os, vpn, offset, member }
  const recent = new Map();   // device -> [receive times], for the rate limit
  const readingsByBatch = new Map(); // batch -> { at, device, state, wifi } (bad: unreadable): see readings()

  function readRecord(entry) {
    let fd;
    try { fd = fs.openSync(path.join(probesDir, entry.file), 'r'); } catch (error) {
      if (error.code === 'ENOENT') throw new DamagedRecord(`probe record ${entry.batch}: its file is gone`);
      throw error;
    }
    try {
      const buf = Buffer.alloc(entry.length);
      const got = fs.readSync(fd, buf, 0, entry.length, entry.offset);
      if (got !== entry.length || sha256(buf) !== entry.sha256) throw new DamagedRecord(`probe record ${entry.batch} doesn't match its log entry`);
      try { return JSON.parse(buf.toString('utf8')); } catch { throw new DamagedRecord(`probe record ${entry.batch} isn't JSON`); }
    } finally { fs.closeSync(fd); }
  }

  function noteOffsets(device, list) {
    for (const o of list) {
      if (!offsets.has(device)) offsets.set(device, new Map());
      offsets.get(device).set(o.epoch, o);
    }
  }

  function noteLive(record) {
    const { device, receivedAt, body, decisions } = record;
    noteOffsets(device, decisions.offsets);
    // The offset shown is the one for the newest epoch this device has used.
    const epochs = [...(offsets.get(device) || new Map()).values()].sort((a, b) => b.epoch - a.epoch);
    live.set(device, { lastHeard: receivedAt, state: body.state, wifi: body.wifi, version: body.version, os: body.os,
      vpn: body.vpn, offset: epochs[0] || null, newRouterMac: body.newRouterMac ?? null, member: record.member ?? null });
  }

  // Reads the log and the cursor, and rebuilds the live readings from each device's last record and the clock
  // offsets from the last 25 hours of records (walking the log backwards).
  function load() {
    const lines = readJsonLines(logFile);
    // The id is the log's first line; a log written before ids existed is given none (it is read from the start).
    const head = lines.find((l) => typeof l.logId === 'string');
    logId = head ? head.logId : null;
    log = lines.filter((e) => Number.isInteger(e.n) && typeof e.batch === 'string');
    byBatch = new Map(log.map((e) => [e.batch, e]));
    let saved = null;
    try { saved = JSON.parse(fs.readFileSync(cursorFile, 'utf8')); } catch { saved = null; }
    const at = saved && saved.logId === logId && Number.isInteger(saved.n) ? log.findIndex((e) => e.n === saved.n) : -1;
    if (at >= 0 && log[at].batch === saved.batch) { cursor = saved; applied = at + 1; } else { cursor = { logId, n: 0, batch: null }; applied = 0; }
    offsets.clear(); live.clear(); readingsByBatch.clear();
    const t = now();
    const seen = new Set();
    for (let i = log.length - 1; i >= 0; i -= 1) {
      const e = log[i];
      const fresh = (e.at ?? 0) >= t - OFFSET_LIFE_S;
      if (seen.has(e.device) && !fresh) continue;
      let record;
      try { record = readRecord(e); } catch (error) { console.warn(`[home-watch] ${error.message}`); continue; }
      if (!seen.has(e.device)) { seen.add(e.device); noteLive(record); }
      if (fresh) for (const o of record.decisions.offsets) {
        const known = offsets.get(e.device)?.get(o.epoch);
        if (!known || known.at < o.at) noteOffsets(e.device, [o]);
      }
    }
  }
  load();

  // The offsets this device may use now: none older than 25 hours.
  function usableOffsets(device, t) {
    const out = new Map();
    for (const [epoch, o] of offsets.get(device) || []) if (o.at >= t - OFFSET_LIFE_S) out.set(epoch, o);
    return out;
  }

  // Commits a batch. Returns { ack, duplicate } once it is durable, or { error, status, code }.
  function receive({ device, kind = 'room', body, member = null, t1 }) {
    if (!DEVICE.test(device)) return { error: 'Unknown device.', status: 401 };
    const problem = invalid(body);
    if (problem) return { error: problem, status: 400 };
    // The second monitor reports intervals (slice 7), never room minutes.
    if (kind !== 'room' && (body.minutes || []).length) return { error: 'This device reports as a second monitor, not a room probe.', status: 403, code: 'wrong_kind' };
    const t = t1 ?? now();
    const clean = normalize(body);
    const batch = `${device}:${body.seq}`;
    const minutesHash = sha256(Buffer.from(canonical(clean.minutes)));
    const prior = byBatch.get(batch);
    if (prior) {
      if (prior.minutesHash && prior.minutesHash !== minutesHash) {
        return { error: 'That sequence number was already used for different data; the probe lost its place.', status: 409, code: 'seq_reused' };
      }
      return { ack: body.seq, duplicate: true };
    }
    const times = (recent.get(device) || []).filter((x) => x > t - RATE.windowS);
    if (times.length >= RATE.reports) return { error: 'Too many reports; slow down.', status: 429, code: 'slow_down' };
    times.push(t);
    recent.set(device, times);

    // The offsets known for this device, plus this batch's own exchange (which may calibrate its own minutes).
    const fresh = offsetFrom(clean.clock, issued.get(device));
    const known = usableOffsets(device, t);
    if (fresh) known.set(fresh.epoch, { ...fresh, at: t });
    const admitted = [];
    clean.minutes.forEach((m, i) => {
      const o = known.get(m.epoch);
      const start = m.t + (o ? o.offsetS : 0);
      // Not older than a day, and over by now give or take a minute (the allowance for a probe's clock).
      if (start >= t - ACCEPT_PAST_S && start <= t) admitted.push(i);
    });
    const usedEpochs = new Set(clean.minutes.map((m) => m.epoch));
    const decisions = {
      admitted,
      offsets: [...known.values()].filter((o) => usedEpochs.has(o.epoch) || (fresh && o.epoch === fresh.epoch)),
      expired: clean.expired,
    };
    const record = { batch, device, kind, receivedAt: t, member, decisions, body: clean };
    const day = dayOf(t);
    const rel = path.join(device, `${day}.ndjson`);
    const line = JSON.stringify(record);
    try {
      if (!logId && !log.length) {
        logId = crypto.randomBytes(8).toString('hex');
        append(logFile, JSON.stringify({ logId, created: t }));
        cursor = { logId, n: 0, batch: null };
      }
      const { offset, length } = append(path.join(probesDir, rel), line);
      const entry = { n: (log.length ? log[log.length - 1].n : 0) + 1, batch, device, at: t, file: rel, offset, length,
        sha256: sha256(Buffer.from(line)), minutesHash };
      append(logFile, JSON.stringify(entry));
      log.push(entry);
      byBatch.set(batch, entry);
    } catch (error) {
      // Whatever reached the disk, memory follows the log as it is now (no reused entry numbers).
      load();
      throw error;
    }
    noteLive(record);
    return { ack: body.seq, duplicate: false };
  }

  // The server times for the reply about to be sent: kept so the next report's exchange can be checked.
  function issue(device, t1, t2) {
    issued.set(device, { t1, t2 });
    return { t1, t2 };
  }

  // Applies every committed entry after the cursor. Rows are grouped per file, appended and fsynced, and only then
  // does the cursor move. Returns the number of entries applied (skipped damaged ones included).
  function apply() {
    if (applied >= log.length) return 0;
    const pending = log.slice(applied);
    const lines = new Map(); // file -> [line]
    const skipped = [];
    for (const entry of pending) {
      let record;
      try { record = readRecord(entry); } catch (error) {
        if (!(error instanceof DamagedRecord)) throw error; // anything else: stop, and retry later
        console.warn(`[home-watch] skipping probe batch: ${error.message}`);
        skipped.push(entry.batch);
        continue;
      }
      const byEpoch = new Map(record.decisions.offsets.map((o) => [o.epoch, o]));
      for (const i of record.decisions.admitted) {
        const m = record.body.minutes[i];
        const o = byEpoch.get(m.epoch) || null;
        const at = Math.round((m.t + (o ? o.offsetS : 0)) * 1000) / 1000; // filed and read by the same value
        const { t: _t, epoch: _e, ...rest } = m;
        const row = { device: record.device, t: at, probeT: m.t, epoch: m.epoch, calibrated: Boolean(o),
          offsetS: o ? o.offsetS : null, uncertaintyS: o ? o.uncertaintyS : null, batch: record.batch, ...rest };
        const file = minutesFile(dayOf(at));
        if (!lines.has(file)) lines.set(file, []);
        lines.get(file).push(JSON.stringify(row));
      }
    }
    for (const [file, rows] of lines) append(file, rows.join('\n'));
    const last = pending[pending.length - 1];
    const next = { logId, n: last.n, batch: last.batch, skipped: [...(cursor.skipped || []), ...skipped].slice(-100) };
    writeAtomic(cursorFile, `${JSON.stringify(next)}\n`);
    cursor = next;
    applied = log.length;
    return pending.length;
  }

  // Probe minutes in [from, to) (server time), one row per device, target, probe minute and epoch (the last
  // written wins, so a re-applied entry is harmless).
  function minutes({ from, to, device = null } = {}) {
    const rows = new Map();
    const days = new Set();
    for (let t = from; t < to; t += 3600) days.add(dayOf(t));
    days.add(dayOf(to - 0.001));
    for (const day of [...days].sort()) {
      for (const row of readJsonLines(minutesFile(day))) {
        if (row.t < from || row.t >= to || (device && row.device !== device)) continue;
        rows.set(`${row.device}|${row.target}|${row.probeT}|${row.epoch}`, row);
      }
    }
    return [...rows.values()].sort((a, b) => a.t - b.t || a.target.localeCompare(b.target));
  }

  // Each report's home state and Wi-Fi link, per device in time order, for the room history (docs/plan-phase-2.md,
  // "The page"). A probe reads its Wi-Fi as it sends a batch, right after the batch's last minute, so a reading is
  // timed by the end of that minute (server time, by the batch's own clock decisions), and carries its batch id:
  // a minute row is placed by its own batch's reading. A batch with no minutes is timed by its receipt. That way a
  // backlog sent after an outage lands where its minutes were, not at the reconnect.
  //
  // Readings timed in [from, to). A batch is received after its minutes (up to the 24-hour rule), so the log is
  // read back to a little before `from` (it's in receive order, give or take the seconds between a request's
  // arrival and its commit). A record never changes once committed: what's read is remembered by batch for two
  // days and ten minutes (the longest span the page asks for).
  function readings({ from, to }) {
    const keep = now() - READINGS_LIFE_S;
    for (const [batch, r] of readingsByBatch) if (r.at < keep) readingsByBatch.delete(batch);
    const out = new Map();
    for (let i = log.length - 1; i >= 0; i -= 1) {
      const e = log[i];
      if (e.at < from - 600) break;
      // Received more than the 24-hour rule after `to`: none of its minutes can be in the span. Not read at all.
      if (e.at >= to + ACCEPT_PAST_S + 600) continue;
      if (!readingsByBatch.has(e.batch)) {
        let r = { at: e.at, device: e.device, bad: true };
        try {
          const record = readRecord(e);
          const w = record.body.wifi;
          const byEpoch = new Map(record.decisions.offsets.map((o) => [o.epoch, o]));
          const ends = record.decisions.admitted.map((k) => {
            const m = record.body.minutes[k];
            return m.t + (byEpoch.get(m.epoch)?.offsetS ?? 0) + 60;
          });
          r = { at: e.at, t: ends.length ? Math.max(...ends) : e.at, batch: e.batch, device: e.device, state: record.body.state,
            wifi: w ? { link: w.link, band: w.band, channel: w.channel, bssid: w.bssid, rssiDbm: w.rssiDbm } : null };
        } catch (error) {
          if (!(error instanceof DamagedRecord)) throw error;
        }
        readingsByBatch.set(e.batch, r);
      }
      const r = readingsByBatch.get(e.batch);
      if (r.bad || r.t < from || r.t >= to) continue;
      if (!out.has(r.device)) out.set(r.device, []);
      out.get(r.device).push({ t: r.t, batch: r.batch, state: r.state, wifi: r.wifi });
    }
    for (const list of out.values()) list.sort((a, b) => a.t - b.t);
    return out;
  }

  return {
    receive,
    issue,
    apply,
    minutes,
    readings,
    cursor: () => cursor,
    status: (device) => live.get(device) || null,
    // Everything re-read from disk (after a restore replaces live/).
    reload: load,
  };
}

module.exports = { ACCEPT_PAST_S, DamagedRecord, TARGETS, appendDurable, createProbeIngest, invalid, offsetFrom };
