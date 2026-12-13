'use strict';

// The collector joins the probe, the store and the classifier (docs/plan-phase-1.md, "Writing safely"):
//
//   - every ledger and context record goes to raw/ and into the classifier;
//   - the classifier is re-evaluated every 2 s and its events are journaled (open, update, closed, finalized,
//     merged, withdrawn), with a clip job written when an incident is finalized;
//   - a minute is written once it is final: its end plus the horizon has passed;
//   - a heartbeat records, every 10 s, that measuring is happening.
//
// On start it recovers from a crash before taking any new record:
//   1. the journal is replayed; an incident left open is closed at the last heartbeat, marked
//      "closed_at_restart", finalized, and given its clip job;
//   2. the time since the last heartbeat is recorded as unmeasured (a service restart);
//   3. the classifier is rebuilt from raw/ (the look-back window), seeded with the journal's incidents so none is
//      reported twice;
//   4. minutes still owed from before the crash are written from raw/ (up to a day back).

const { DEFAULT_SETTINGS, analyze, createClassifier } = require('./classify');
const { beforeOnly } = require('./wan-load');
const { summarizeMinute } = require('./summary');

const TERMINAL = new Set(['finalized', 'closed_at_restart', 'closed_at_restore', 'withdrawn', 'merged']);
// Settled incidents: their time is accounted for. Withdrawn and merged ones are not (their time belongs to
// another incident, or to none), so they never hide a real one.
const SETTLED = new Set(['finalized', 'closed_at_restart', 'closed_at_restore']);

function warn(what, error) {
  console.warn(`[home-watch] ${what} failed: ${error && error.message}`);
}

function compact(incident, { withSettings = false } = {}) {
  if (!incident) return undefined;
  const { settings, ...rest } = incident;
  return withSettings ? incident : rest;
}

// onEvent(event): every classifier event after it is journaled (the first-hop discovery listens for closes).
// checkpoint(): extra effective state for each day's start-of-day checkpoint (the first hop and route in force).
// onEvaluate(result, at): every fresh classifier result (the live status follows it).
function createCollector({
  store, probe, config, onEvent = () => {}, checkpoint = () => ({}), onEvaluate = () => {},
  now = () => Date.now() / 1000,
  timers = { setInterval, clearInterval },
  evaluateMs = 2000, heartbeatMs = 10000, minuteCheckMs = 10000,
  windowS = 1800, keepBeforeS = 700, recoverS = 86400,
} = {}) {
  const settings = { ...DEFAULT_SETTINGS, ...(config.settings || {}) };
  let classifier = null;
  let latest = null;          // the last analyze() result: the live page reads it (slice 7)
  let lastMinute = null;      // start of the last minute written
  let journal = new Map();    // id -> { status, incident }
  const intervals = [];
  let onRecord = null;
  let lastAlive = null;       // the last moment the probe was seen measuring
  let currentDay = null;
  let closeAgainAt = null;    // after midnight: close yesterday's files again once its late finals are in

  function journalEntry(entry) { store.appendJournal({ at: now(), ...entry }); }

  function clipJob(incident) {
    return {
      event: 'clip_job',
      id: incident.id,
      dueAt: incident.end + settings.clipTailS + settings.horizonS,
      from: incident.start - settings.clipTailS,
      to: incident.end + settings.clipTailS,
    };
  }

  function replayJournal(entries) {
    const map = new Map();
    for (const e of entries) {
      if (!e || !e.id) continue;
      const known = map.get(e.id) || { status: 'open', incident: null };
      if (e.incident) known.incident = { ...known.incident, ...e.incident };
      if (e.event === 'closed') known.status = known.status === 'open' ? 'closed' : known.status;
      else if (TERMINAL.has(e.event)) known.status = e.event;
      else if (e.event === 'clip_job') known.clipJob = e;
      map.set(e.id, known);
    }
    return map;
  }

  // The last minute whose sends are all final as of `at`: its end plus the horizon, plus the probe's tick (an
  // expiry is reported on the tick after the horizon) and a margin, have passed.
  function finalMinuteBoundary(at) {
    return Math.floor((at - settings.horizonS - settings.intervalS - 2 - 60) / 60) * 60;
  }

  function writeRows(source, from, to) {
    for (let t = from; t <= to; t += 60) {
      const row = summarizeMinute(source, t, { node: config.node ?? null });
      if (row) store.appendMinute(row);
      lastMinute = t;
    }
  }

  // Live: every final minute the latest classifier result covers, judged as of that result's own time.
  function writeLiveMinutes() {
    if (!latest || lastMinute == null) return;
    const upTo = finalMinuteBoundary(latest.now);
    const covered = Math.ceil((latest.from + keepBeforeS) / 60) * 60;
    if (lastMinute + 60 < covered) {
      console.warn(`[home-watch] minutes ${new Date((lastMinute + 60) * 1000).toISOString()} to ${new Date(covered * 1000).toISOString()} were not written (minute writing fell behind the window)`);
    }
    const first = Math.max(lastMinute + 60, covered);
    if (first > upTo) return;
    writeRows(latest, first, upTo);
  }

  // Recovery: minutes owed from before the restart, from raw/ an hour at a time (each file parsed once).
  function catchUpMinutes(at, extra) {
    if (lastMinute == null) return;
    const upTo = finalMinuteBoundary(at);
    let t = Math.max(lastMinute + 60, Math.floor((at - recoverS) / 60) * 60);
    const cache = new Map();
    while (t <= upTo) {
      const chunkEnd = Math.min(upTo, t + 3600 - 60);
      const from = t - keepBeforeS;
      const to = Math.min(chunkEnd + 60 + settings.horizonS + settings.intervalS + 2, at);
      // Keep only the days this chunk reads: a long catch-up never holds every day parsed at once.
      const days = new Set([store.dayOf(from), store.dayOf(to)]);
      for (const file of cache.keys()) if (![...days].some((d) => file.includes(d))) cache.delete(file);
      const records = store.readRaw(from, to, { cache });
      for (const rec of extra) records.push(rec);
      writeRows(analyze(records, { from, now: to, config }), t, chunkEnd);
      t = chunkEnd + 60;
    }
  }

  function evaluate() {
    const at = now();
    const { events, result } = classifier.evaluate(at);
    latest = result;
    try { onEvaluate(result, at); } catch (error) { warn('the status', error); }
    for (const e of events) {
      const id = e.incident?.id ?? e.id;
      const withSettings = e.event === 'open' || e.event === 'finalized';
      journalEntry({ event: e.event, id, into: e.into, incident: compact(e.incident, { withSettings }) });
      const known = journal.get(id) || { status: 'open', incident: null };
      if (e.incident) known.incident = e.incident;
      if (e.event === 'closed') known.status = 'closed';
      if (TERMINAL.has(e.event)) known.status = e.event;
      journal.set(id, known);
      if (e.event === 'finalized') journalEntry(clipJob(e.incident));
      try { onEvent(e); } catch (error) { warn('an event listener', error); }
    }
    return { events, result };
  }

  async function recover(at) {
    journal = replayJournal(store.readJournal());
    const heartbeat = store.readHeartbeat();
    for (const [id, known] of journal) {
      if (known.status !== 'open' && known.status !== 'closed') continue;
      const inc = known.incident || {};
      // Already closed (detected) but not yet finalized: its own close stands. Still open: it ends at the last
      // heartbeat, the last moment anything was measured.
      const closedAt = known.status === 'closed' && Number.isFinite(inc.closedAt) ? inc.closedAt
        : heartbeat != null ? Math.max(heartbeat, inc.start ?? heartbeat) : inc.end ?? at;
      // A still-open incident was impaired up to the heartbeat (the journal's last update can be 30 s older).
      const end = known.status === 'closed' ? Math.min(inc.end ?? closedAt, closedAt) : closedAt;
      const closed = { ...inc, end, closedAt, open: false, closedAtRestart: known.status !== 'closed' };
      if (closed.wanLoad && end !== inc.end) closed.wanLoad = beforeOnly(closed.wanLoad);
      store.appendJournal({ at: closedAt, event: 'closed_at_restart', id, incident: compact(closed) });
      store.appendJournal({ at, ...clipJob(closed) });
      journal.set(id, { status: 'closed_at_restart', incident: closed });
    }
    let gap = null;
    if (heartbeat != null && at - heartbeat > 1) {
      gap = { type: 'unmeasured', from: heartbeat, to: at, reason: 'service_restart' };
      store.appendRaw(gap);
      store.appendRaw({ type: 'restart', wall: at, previousHeartbeat: heartbeat });
    }
    const from = at - windowS - keepBeforeS;
    const seedDone = [...journal.entries()]
      .filter(([, k]) => SETTLED.has(k.status) && k.incident && Number.isFinite(k.incident.start) && (k.incident.end ?? Infinity) >= from - keepBeforeS)
      .map(([id, k]) => ({ id, type: k.incident.type, target: k.incident.target, start: k.incident.start, end: k.incident.end ?? at }));
    classifier = createClassifier({ config, windowS, keepBeforeS, seedDone });
    const cache = new Map();
    for (const rec of store.readRaw(from, at, { cache })) classifier.ingest(rec);
    if (gap) classifier.ingest(gap);
    lastMinute = store.lastMinute(at);
    if (lastMinute == null) {
      // First run, or minutes never written: start where raw data starts, up to a day back.
      const earliest = store.readRaw(at - recoverS, at, { cache }).find((r) => r.type === 'sent');
      if (earliest) lastMinute = Math.floor(earliest.sendWall / 60) * 60 - 60;
    }
    // The restart gap goes to disk first, so the catch-up's own reads see it too.
    await store.flush();
    catchUpMinutes(at, gap ? [gap] : []);
  }

  // Timer bodies never throw: a full disk or a bad file is logged, and collecting carries on.
  const guarded = (what, fn) => () => {
    try {
      const out = fn();
      if (out && typeof out.catch === 'function') out.catch((error) => warn(what, error));
    } catch (error) {
      warn(what, error);
    }
  };

  function tick() {
    const at = now();
    if (probe.health().alive) lastAlive = at;
    evaluate();
    // A new household day: close the earlier days' files (a late final reopens its day's file if it must).
    const day = store.dayOf(at);
    if (currentDay && day !== currentDay) {
      store.closeStale(day).catch((error) => warn('closing old files', error));
      closeAgainAt = at + settings.horizonS + 2 * 60;
    } else if (closeAgainAt != null && at >= closeAgainAt) {
      // Late finals and the 23:59 minute row reopened yesterday's files; they are complete now.
      closeAgainAt = null;
      store.closeStale(day).catch((error) => warn('closing old files', error));
    }
    currentDay = day;
  }

  return {
    async start() {
      const at = now();
      // The thresholds in force at each checkpoint (config.settings changes when a parent tunes one).
      store.setCheckpoint(() => ({ settings: { ...DEFAULT_SETTINGS, ...(config.settings || {}) }, targets: config.targets, ...checkpoint() }));
      await recover(at);
      currentDay = store.dayOf(at);
      onRecord = (rec) => {
        store.appendRaw(rec);
        classifier.ingest(rec);
        if (lastMinute == null && rec.type === 'sent') lastMinute = Math.floor(rec.sendWall / 60) * 60 - 60;
      };
      probe.on('record', onRecord);
      intervals.push(timers.setInterval(guarded('evaluating', tick), evaluateMs));
      intervals.push(timers.setInterval(guarded('heartbeat', () => (probe.health().alive ? store.writeHeartbeat(now()) : null)), heartbeatMs));
      intervals.push(timers.setInterval(guarded('writing minutes', writeLiveMinutes), minuteCheckMs));
      await store.flush();
      return this;
    },
    evaluate: tick,
    // A record from another source (first-hop discovery, DNS and Web probes): stored and classified like the
    // probe's own.
    record(rec) { if (onRecord) onRecord(rec); },
    // An Internet incident is open right now (discovery is skipped while one is).
    internetIncidentOpen: () => Boolean(classifier && classifier.open().some((i) => i.type === 'internet' && i.closedAt == null)),
    writeMinutes: writeLiveMinutes,
    latest: () => latest,
    journalState: () => journal,
    async stop() {
      for (const handle of intervals.splice(0)) timers.clearInterval(handle);
      if (onRecord) probe.off('record', onRecord);
      if (classifier) tick();
      // The next start's gap begins at the last moment the probe was seen measuring (the probe has already
      // stopped by now, on a clean shutdown).
      if (lastAlive != null) await store.writeHeartbeat(lastAlive).catch((error) => warn('heartbeat', error));
      await store.close();
    },
  };
}

module.exports = { createCollector };
