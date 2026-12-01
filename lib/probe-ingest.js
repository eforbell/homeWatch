'use strict';

// Receiving probe reports (docs/plan-phase-2.md, "Reporting" and "Storage"): the commit point, applying, and
// recovery. Phase 1 rebuilds its own data from a wall-time watermark; batches from devices arrive late and out of
// order, so they have their own contract:
//
// 1. Commit. A batch is appended to raw/probes/<device>/<day>.ndjson with its batch id, the receive time and the
//    decisions made on arrival (which minutes were admitted, and the clock offsets applied), and fsynced. Then an
//    entry naming that exact record (file, offset, length, SHA-256) is appended to raw/probes/received.ndjson and
//    fsynced. That entry is the commit; only then is the batch acknowledged. A raw record with no entry (a crash
//    between the two appends) is never read, and a resent batch whose id is already logged is acknowledged and
//    ignored.
// 2. Apply. Committed entries are applied in log order to the derived files (live/probe-minutes/<day>.ndjson).
//    Each write is appended and fsynced directly (not through the store's buffered appender, which logs a failed
//    write rather than failing), and live/probe-applied.json (the applied cursor) advances only after every write
//    for the entries it covers has reached disk. A failure leaves the cursor where it was; applying retries later.
//    Applying is idempotent: readers keep one row per device, target, probe minute and clock epoch (the last).
// 3. Recover. On start, every entry after the cursor is applied again, with the decisions recorded at commit.
//
// Live readings (last heard from, the Wi-Fi link, home state, clock offset, version) are kept in memory and rebuilt
// from each device's last record on start: they change every minute and never touch topology.json.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { syncDir, writeAtomic } = require('./compact');
const { BUCKETS } = require('./summary');

const TARGETS = ['home-server', 'lan-gateway', 'internet'];
const STATES = ['home', 'away', 'unknown', 'new_router'];
const SLOT_OUTCOMES = ['answered', 'timed_out', 'missed', 'not_measuring'];
const MAX_MINUTES = 3 * 1500;       // a day's backlog for three targets, with room to spare
const ACCEPT_PAST_S = 24 * 3600;    // minutes older than this are refused (plan: the 24-hour rule)
const ACCEPT_FUTURE_S = 60;
const MAX_UNCERTAINTY_S = 1;        // an exchange looser than this calibrates nothing
const DEVICE = /^[0-9a-f]{12}$/;

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const count = (v, max = 100000) => Number.isInteger(v) && v >= 0 && v <= max;
const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const rttOk = (v) => v === null || (finite(v) && v >= 0 && v < 600000);
const epochOk = (v) => Number.isInteger(v) && v >= 0;

// Appends one line and fsyncs it, returning { offset, length } of the line's bytes. A file whose last line was torn
// by a crash gets a newline first, so the new line starts clean.
function appendDurable(file, text) {
  const dir = path.dirname(file);
  const fresh = !fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true });
  if (fresh) syncDir(path.dirname(dir));
  const fd = fs.openSync(file, 'a+', 0o640);
  try {
    let { size } = fs.fstatSync(fd);
    if (size > 0) {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) { fs.writeSync(fd, '\n'); size += 1; }
    }
    const bytes = Buffer.from(`${text}\n`);
    fs.writeSync(fd, bytes);
    fs.fsyncSync(fd);
    return { offset: size, length: bytes.length - 1 };
  } finally {
    fs.closeSync(fd);
    if (fresh) syncDir(dir);
  }
}

function readJsonLines(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const out = [];
  for (const line of text.split('\n')) {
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
    if (!['scheduled', 'answered', 'timedOut', 'missed', 'notMeasuring', 'spikes', 'jitterPairs', 'lossRunMax', 'lossRunStart', 'lossRunEnd'].every((k) => count(m[k] ?? 0, 600))) return 'A minute has a bad count.';
    if ((m.answered ?? 0) + (m.timedOut ?? 0) + (m.missed ?? 0) + (m.notMeasuring ?? 0) !== m.scheduled) return 'A minute\'s outcomes must add up to its slots.';
    if (!rttOk(m.minRtt ?? null) || !rttOk(m.maxRtt ?? null) || !(finite(m.jitterSum ?? 0) && (m.jitterSum ?? 0) >= 0)) return 'A minute has a bad round trip.';
    const hist = m.hist ?? {};
    if (!isObject(hist) || !Object.entries(hist).every(([b, n]) => /^\d+$/.test(b) && Number(b) < BUCKETS && count(n, 600))) return 'A minute has a bad histogram.';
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
  if (body.expired != null && (!Array.isArray(body.expired) || !body.expired.every((e) => isObject(e) && Number.isInteger(e.fromSeq) && Number.isInteger(e.toSeq) && e.fromSeq <= e.toSeq))) return 'A bad expired record.';
  return null;
}

// Only the Wi-Fi fields Home Watch shows, with their types checked; anything else the probe sent is dropped.
function cleanWifi(w) {
  if (!isObject(w)) return null;
  const num = (v, lo, hi) => (finite(v) && v >= lo && v <= hi ? v : null);
  const str = (v, re) => (typeof v === 'string' && re.test(v) ? v : null);
  return {
    t: num(w.t, 0, 1e11),
    link: w.link === 'wired' ? 'wired' : 'wifi',
    channel: num(w.channel, 1, 233),
    band: ['2.4', '5', '6'].includes(String(w.band)) ? String(w.band) : null,
    widthMhz: num(w.widthMhz, 5, 320),
    rssiDbm: num(w.rssiDbm, -120, 0),
    noiseDbm: num(w.noiseDbm, -120, 0),
    txRateMbps: num(w.txRateMbps, 0, 10000),
    phy: str(w.phy, /^[\w./ -]{1,24}$/),
    bssid: str(w.bssid, /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/),
  };
}

// The clock offset (server minus probe) and its uncertainty from an NTP-style exchange, or null if it can't be
// trusted: the probe's two timestamps in different clock epochs (a step between them), the reply's server times
// not the ones Home Watch sent, or too loose.
function offsetFrom(c, issued) {
  if (!c || c.epoch0 !== c.epoch3) return null;
  if (!issued || issued.t1 !== c.t1 || issued.t2 !== c.t2) return null;
  const delay = (c.t3 - c.t0) - (c.t2 - c.t1);
  if (!(delay >= 0)) return null;
  const uncertaintyS = delay / 2;
  if (uncertaintyS > MAX_UNCERTAINTY_S) return null;
  return { epoch: c.epoch3, offsetS: ((c.t1 - c.t0) + (c.t2 - c.t3)) / 2, uncertaintyS };
}

function createProbeIngest({ rawDir, liveDir, dayOf, now = () => Date.now() / 1000, failApply = null }) {
  const probesDir = path.join(rawDir, 'probes');
  const logFile = path.join(probesDir, 'received.ndjson');
  const cursorFile = path.join(liveDir, 'probe-applied.json');
  const minutesFile = (day) => path.join(liveDir, 'probe-minutes', `${day}.ndjson`);

  let log = readJsonLines(logFile).filter((e) => Number.isInteger(e.n) && typeof e.batch === 'string');
  const batches = new Set(log.map((e) => e.batch));
  const offsets = new Map();  // device -> Map(epoch -> { offsetS, uncertaintyS, at })
  const issued = new Map();   // device -> { t1, t2 } of the last reply (memory only: a restart skips one exchange)
  const live = new Map();     // device -> { lastHeard, state, wifi, version, os, vpn, offset }

  function readCursor() {
    try { const n = JSON.parse(fs.readFileSync(cursorFile, 'utf8')).n; return Number.isInteger(n) ? n : 0; } catch { return 0; }
  }
  let cursor = readCursor();

  function readRecord(entry) {
    const fd = fs.openSync(path.join(probesDir, entry.file), 'r');
    try {
      const buf = Buffer.alloc(entry.length);
      fs.readSync(fd, buf, 0, entry.length, entry.offset);
      if (sha256(buf) !== entry.sha256) throw new Error(`probe record ${entry.batch} doesn't match its log entry`);
      return JSON.parse(buf.toString('utf8'));
    } finally { fs.closeSync(fd); }
  }

  function noteLive(record) {
    const { device, receivedAt, body, decisions } = record;
    const prior = live.get(device) || {};
    const known = decisions.offsets.length ? decisions.offsets[decisions.offsets.length - 1] : prior.offset || null;
    live.set(device, { lastHeard: receivedAt, state: body.state, wifi: cleanWifi(body.wifi) || prior.wifi || null,
      version: typeof body.version === 'string' ? body.version.slice(0, 32) : null, os: typeof body.os === 'string' ? body.os.slice(0, 64) : null,
      vpn: body.vpn === true, offset: known, member: record.member ?? null });
    for (const o of decisions.offsets) {
      if (!offsets.has(device)) offsets.set(device, new Map());
      offsets.get(device).set(o.epoch, o);
    }
  }
  // Rebuilt from the records, in log order (offsets, then each device's latest state).
  for (const entry of log) {
    try { noteLive(readRecord(entry)); } catch (error) { console.warn(`[home-watch] ${error.message}`); }
  }

  // Commits a batch. Returns { ack, duplicate } once it is durable, or { error, status }.
  function receive({ device, body, member = null, t1 }) {
    if (!DEVICE.test(device)) return { error: 'Unknown device.', status: 401 };
    const problem = invalid(body);
    if (problem) return { error: problem, status: 400 };
    const batch = `${device}:${body.seq}`;
    if (batches.has(batch)) return { ack: body.seq, duplicate: true };
    const t = t1 ?? now();
    // The offsets known for this device, plus this batch's own exchange.
    const fresh = offsetFrom(body.clock, issued.get(device));
    const known = new Map(offsets.get(device) || []);
    if (fresh) known.set(fresh.epoch, { ...fresh, at: t });
    const admitted = [];
    (body.minutes || []).forEach((m, i) => {
      const o = known.get(m.epoch);
      const at = m.t + (o ? o.offsetS : 0);
      if (at >= t - ACCEPT_PAST_S && at <= t + ACCEPT_FUTURE_S) admitted.push(i);
    });
    const usedEpochs = new Set((body.minutes || []).map((m) => m.epoch));
    const decisions = { admitted, offsets: [...known.values()].filter((o) => usedEpochs.has(o.epoch) || (fresh && o.epoch === fresh.epoch)) };
    const record = { batch, device, receivedAt: t, member, decisions, body };
    const day = dayOf(t);
    const rel = path.join(device, `${day}.ndjson`);
    const text = JSON.stringify(record);
    const { offset, length } = appendDurable(path.join(probesDir, rel), text);
    const entry = { n: (log.length ? log[log.length - 1].n : 0) + 1, batch, device, file: rel, offset, length, sha256: sha256(Buffer.from(text)) };
    appendDurable(logFile, JSON.stringify(entry));
    log.push(entry);
    batches.add(batch);
    noteLive(record);
    return { ack: body.seq, duplicate: false };
  }

  // The server times for the reply about to be sent: kept so the next report's exchange can be checked.
  function issue(device, t1, t2) {
    issued.set(device, { t1, t2 });
    return { t1, t2 };
  }

  // Applies every committed entry after the cursor. Rows are grouped per file, appended and fsynced, and only then
  // does the cursor move. Returns the number of entries applied.
  function apply() {
    const pending = log.filter((e) => e.n > cursor);
    if (!pending.length) return 0;
    const lines = new Map(); // file -> [line]
    for (const entry of pending) {
      let record;
      // A record that no longer matches its log entry (disk damage, a hand edit) is skipped with a warning rather
      // than blocking every later report for ever.
      try { record = readRecord(entry); } catch (error) {
        console.warn(`[home-watch] skipping probe batch ${entry.batch}: ${error.message}`);
        continue;
      }
      const byEpoch = new Map(record.decisions.offsets.map((o) => [o.epoch, o]));
      for (const i of record.decisions.admitted) {
        const m = record.body.minutes[i];
        const o = byEpoch.get(m.epoch) || null;
        const at = m.t + (o ? o.offsetS : 0);
        const row = { device: record.device, t: Math.round(at * 1000) / 1000, probeT: m.t, epoch: m.epoch, calibrated: Boolean(o),
          offsetS: o ? o.offsetS : null, uncertaintyS: o ? o.uncertaintyS : null, batch: record.batch, ...pick(m) };
        const file = minutesFile(dayOf(at));
        if (!lines.has(file)) lines.set(file, []);
        lines.get(file).push(JSON.stringify(row));
      }
    }
    if (failApply) failApply();
    for (const [file, rows] of lines) appendDurable(file, rows.join('\n'));
    const next = pending[pending.length - 1].n;
    writeAtomic(cursorFile, `${JSON.stringify({ n: next })}\n`);
    cursor = next;
    return pending.length;
  }

  // Probe minutes in [from, to) (server time), one row per device, target, probe minute and epoch (the last
  // written wins, so a re-applied entry is harmless).
  function minutes({ from, to, device = null } = {}) {
    const rows = new Map();
    for (let t = from - 86400; t < to + 86400; t += 43200) {
      for (const row of readJsonLines(minutesFile(dayOf(t)))) {
        if (row.t < from || row.t >= to || (device && row.device !== device)) continue;
        rows.set(`${row.device}|${row.target}|${row.probeT}|${row.epoch}`, row);
      }
    }
    return [...rows.values()].sort((a, b) => a.t - b.t || a.target.localeCompare(b.target));
  }

  return {
    receive,
    issue,
    apply,
    minutes,
    cursor: () => cursor,
    status: (device) => live.get(device) || null,
    // The log, re-read (after a restore or for tests).
    reload() {
      log = readJsonLines(logFile).filter((e) => Number.isInteger(e.n) && typeof e.batch === 'string');
      batches.clear();
      for (const e of log) batches.add(e.batch);
      cursor = readCursor();
    },
  };
}

function pick(m) {
  const out = {};
  for (const k of ['target', 'scheduled', 'answered', 'timedOut', 'missed', 'notMeasuring', 'minRtt', 'maxRtt', 'hist', 'jitterSum', 'jitterPairs', 'first', 'last', 'spikes', 'lossRunMax', 'lossRunStart', 'lossRunEnd']) {
    if (m[k] !== undefined) out[k] = m[k];
  }
  return out;
}

module.exports = { ACCEPT_PAST_S, TARGETS, appendDurable, createProbeIngest, invalid, offsetFrom };
