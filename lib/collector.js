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
const { summarizeMinute } = require('./summary');

const TERMINAL = new Set(['finalized', 'closed_at_restart', 'withdrawn', 'merged']);

function compact(incident, { withSettings = false } = {}) {
  if (!incident) return undefined;
  const { settings, ...rest } = incident;
  return withSettings ? incident : rest;
}

function createCollector({
  store, probe, config,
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

  // Writes every final minute in (lastMinute, upTo], from `result` where it covers them, else from raw/.
  function writeMinutes(upTo, result) {
    const first = lastMinute == null ? null : lastMinute + 60;
    if (first == null || first > upTo) return;
    let t = Math.max(first, Math.floor((now() - recoverS) / 60) * 60);
    while (t <= upTo) {
      let source = result && result.from <= t - keepBeforeS && result.now >= t + 60 + settings.horizonS ? result : null;
      let chunkEnd = upTo;
      if (!source) {
        // Not covered by the live window: analyze raw/ an hour at a time.
        chunkEnd = Math.min(upTo, t + 3600 - 60);
        const from = t - keepBeforeS;
        const to = chunkEnd + 60 + settings.horizonS;
        source = analyze(store.readRaw(from, to), { from, now: Math.min(to, now()), config });
      }
      for (; t <= chunkEnd; t += 60) {
        const row = summarizeMinute(source, t, { node: config.node ?? null });
        if (row) store.appendMinute(row);
        lastMinute = t;
      }
    }
  }

  function finalMinuteBoundary(at) {
    return Math.floor((at - settings.horizonS - 60) / 60) * 60;
  }

  function evaluate() {
    const at = now();
    const { events, result } = classifier.evaluate(at);
    latest = result;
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
    }
    return { events, result };
  }

  function recover(at) {
    journal = replayJournal(store.readJournal());
    const heartbeat = store.readHeartbeat();
    for (const [id, known] of journal) {
      if (known.status !== 'open' && known.status !== 'closed') continue;
      const inc = known.incident || {};
      const closedAt = heartbeat != null ? Math.max(heartbeat, inc.start ?? heartbeat) : inc.end ?? at;
      const closed = { ...inc, end: Math.min(inc.end ?? closedAt, closedAt), closedAt, open: false, closedAtRestart: true };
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
      .filter(([, k]) => k.incident && Number.isFinite(k.incident.start) && (k.incident.end ?? Infinity) >= from - keepBeforeS)
      .map(([id, k]) => ({ id, type: k.incident.type, target: k.incident.target, start: k.incident.start, end: k.incident.end ?? at }));
    classifier = createClassifier({ config, windowS, keepBeforeS, seedDone });
    for (const rec of store.readRaw(from, at)) classifier.ingest(rec);
    if (gap) classifier.ingest(gap);
    lastMinute = store.lastMinute(at);
    if (lastMinute == null) {
      // First run, or minutes never written: start where raw data starts, up to a day back.
      const earliest = store.readRaw(at - recoverS, at).find((r) => r.type === 'sent');
      if (earliest) lastMinute = Math.floor(earliest.sendWall / 60) * 60 - 60;
    }
    writeMinutes(finalMinuteBoundary(at), null);
  }

  return {
    async start() {
      const at = now();
      store.setCheckpoint(() => ({ settings, targets: config.targets }));
      recover(at);
      onRecord = (rec) => {
        store.appendRaw(rec);
        classifier.ingest(rec);
        if (lastMinute == null && rec.type === 'sent') lastMinute = Math.floor(rec.sendWall / 60) * 60 - 60;
      };
      probe.on('record', onRecord);
      intervals.push(timers.setInterval(() => { evaluate(); }, evaluateMs));
      intervals.push(timers.setInterval(() => { if (probe.health().alive) store.writeHeartbeat(now()); }, heartbeatMs));
      intervals.push(timers.setInterval(() => { writeMinutes(finalMinuteBoundary(now()), latest); }, minuteCheckMs));
      await store.flush();
      return this;
    },
    evaluate,
    writeMinutes: () => writeMinutes(finalMinuteBoundary(now()), latest),
    latest: () => latest,
    journalState: () => journal,
    async stop() {
      for (const handle of intervals.splice(0)) timers.clearInterval(handle);
      if (onRecord) probe.off('record', onRecord);
      if (classifier) evaluate();
      // A clean stop: measuring was happening up to now, so the next start's gap begins here.
      await store.writeHeartbeat(now());
      await store.close();
    },
  };
}

module.exports = { createCollector };
