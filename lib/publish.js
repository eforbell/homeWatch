'use strict';

// The backed-up history/ (docs/plan-phase-1.md, "Backups: a published snapshot").
//
// Publishing never edits a snapshot in place:
//   1. an intent record ("publishing snap-<id>") goes to live/publish.json, fsynced;
//   2. live/.staging-<id>/ is built outside history/: unchanged files are hard links to the previous snapshot's
//      (published files are immutable), changed ones are copies; then manifest.json, then COMPLETE;
//   3. every new file and directory is fsynced;
//   4. the staging directory is renamed to history/snap-<id> (atomic: same filesystem), and history/ fsynced;
//   5. the published id and the snapshot directory's fingerprint (inode + ctime in ns) go to live/publish.json;
//   6. snapshots older than the previous one are deleted.
//
// Restore detection: Home Base restores by deleting history/ and extracting the backup, which re-creates every
// snapshot directory with a new ctime (tar can't set one). On start, the newest valid snapshot is ours if its
// name and fingerprint match live/publish.json, or if it is the intent's snapshot with no fingerprint yet (our
// own publish, interrupted after the rename). Anything else is a restore: the snapshot is copied over live/ and
// everything after its watermark is rebuilt from raw/ (rebuildFromRaw). live/restore.json marks a restore in
// progress, so a crash midway redoes it.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { analyze } = require('./classify');
const { beforeOnly } = require('./wan-load');
const { summarizeMinute } = require('./summary');
const { syncDir, writeAtomic } = require('./compact');

// What a snapshot holds, relative to live/ (directories are taken whole; heartbeat and state files never).
const SNAPSHOT_DIRS = ['minutes', 'hours', 'clips'];
// topology.json (rooms, access points, device names) is backed up; devices.json (device credentials) never is, so a
// restore can't bring back a removed device (docs/plan-phase-2.md, "Rooms and access points").
const SNAPSHOT_FILES = ['incidents.ndjson', 'events.ndjson', 'notes.json', 'settings.json', 'compaction.json', 'topology.json'];
const SNAP_RE = /^snap-(\d{8}T\d{6}Z)-([0-9a-f]{8})$/;

function snapshotId(at) {
  const stamp = new Date(at * 1000).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `snap-${stamp}-${crypto.randomBytes(4).toString('hex')}`;
}

// A snapshot directory's identity: its inode, and its birth time where the filesystem records one (ext4, APFS),
// else its ctime. Neither can be set by tar, so an extracted copy never matches. The birth time is preferred
// because a recursive chmod or chown (a Home Base repair) changes ctime but not birth time.
function fingerprint(dir) {
  const st = fs.statSync(dir, { bigint: true });
  const birth = st.birthtimeNs > 0n ? String(st.birthtimeNs) : null;
  return { ino: String(st.ino), birthNs: birth, ctimeNs: String(st.ctimeNs) };
}

function sameFingerprint(a, b) {
  if (!a || !b || a.ino !== b.ino) return false;
  if (a.birthNs && b.birthNs) return a.birthNs === b.birthNs;
  return a.ctimeNs === b.ctimeNs;
}

function copyDurable(from, to) {
  fs.copyFileSync(from, to);
  const fd = fs.openSync(to, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function createPublisher({ store, config = {}, now = () => Date.now() / 1000, keep = 2, rebuildChunkS = 6 * 3600 } = {}) {
  const { paths } = store;
  const historyDir = path.join(paths.root, 'history');
  const stateFile = path.join(paths.liveDir, 'publish.json');
  const restoreFile = path.join(paths.liveDir, 'restore.json');

  const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
  const readState = () => readJson(stateFile, {});
  const writeState = (state) => writeAtomic(stateFile, `${JSON.stringify(state)}\n`);

  // Valid snapshots (with COMPLETE), oldest first.
  function snapshots() {
    let names = [];
    try { names = fs.readdirSync(historyDir); } catch { return []; }
    return names.filter((n) => SNAP_RE.test(n) && fs.existsSync(path.join(historyDir, n, 'COMPLETE'))).sort()
      .map((id) => ({ id, dir: path.join(historyDir, id) }));
  }

  function readManifest(dir) { return readJson(path.join(dir, 'manifest.json'), null); }

  // live/ files a snapshot takes, as relative paths.
  function liveFiles() {
    const out = [];
    for (const d of SNAPSHOT_DIRS) {
      const dir = path.join(paths.liveDir, d);
      let names = [];
      try { names = fs.readdirSync(dir); } catch { continue; }
      for (const n of names.sort()) if (!n.includes('.tmp-')) out.push(path.join(d, n));
    }
    for (const f of SNAPSHOT_FILES) if (fs.existsSync(path.join(paths.liveDir, f))) out.push(f);
    return out;
  }

  function cleanStaging() {
    let names = [];
    try { names = fs.readdirSync(paths.liveDir); } catch { return 0; }
    const stale = names.filter((n) => n.startsWith('.staging-') || n.startsWith('.trash-'));
    for (const n of stale) fs.rmSync(path.join(paths.liveDir, n), { recursive: true, force: true });
    return stale.length;
  }

  // Steps 1-6. Runs through the store's queue after a flush, so live/ files are complete and nothing appends to
  // them while they are copied.
  async function publish() {
    return store.queue(async () => {
      await store.drain(); // inside the step: no line queued before it can miss the snapshot
      // Snapshots retired by the previous publish, an hour ago: no backup is still reading them.
      let liveNames = [];
      try { liveNames = fs.readdirSync(paths.liveDir); } catch { /* no live/ yet: nothing retired */ }
      for (const n of liveNames.filter((x) => x.startsWith('.trash-'))) {
        fs.rmSync(path.join(paths.liveDir, n), { recursive: true, force: true });
      }
      const at = now();
      const id = snapshotId(at);
      const prev = snapshots().pop() || null;
      // history/ replaced under a running app (a restore that didn't stop it): never build on it. The next start
      // detects the restore and handles it.
      const state = readState();
      if (prev && state.published && !(state.published === prev.id && sameFingerprint(state.fingerprint, fingerprint(prev.dir)))) {
        throw new Error('history/ changed while Home Watch was running; restart it to handle the restore');
      }
      const prevManifest = prev ? readManifest(prev.dir) : null;
      writeState({ ...readState(), intent: id });                            // 1

      const staging = path.join(paths.liveDir, `.staging-${id}`);             // 2
      fs.mkdirSync(staging, { recursive: true });
      const made = new Set([staging]);
      const files = {};
      let linked = 0;
      for (const rel of liveFiles()) {
        const src = path.join(paths.liveDir, rel);
        const st = fs.statSync(src);
        const entry = { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino };
        const dest = path.join(staging, rel);
        if (!made.has(path.dirname(dest))) { fs.mkdirSync(path.dirname(dest), { recursive: true }); made.add(path.dirname(dest)); }
        const before = prevManifest?.files?.[rel];
        const prevFile = prev ? path.join(prev.dir, rel) : null;
        if (before && before.size === entry.size && before.mtimeMs === entry.mtimeMs && before.ino === entry.ino && fs.existsSync(prevFile)) {
          fs.linkSync(prevFile, dest);
          linked += 1;
        } else {
          copyDurable(src, dest);                                             // 3 (files)
        }
        files[rel] = entry;
      }
      const manifest = { id, createdAt: at, watermark: at, node: config.node ?? null, settings: config.settings ?? null,
        targets: config.targets ?? null, files };
      writeAtomic(path.join(staging, 'manifest.json'), `${JSON.stringify(manifest, null, 1)}\n`);
      writeAtomic(path.join(staging, 'COMPLETE'), `${id}\n`);
      for (const dir of [...made].sort((a, b) => b.length - a.length)) syncDir(dir); // 3 (directories)

      fs.mkdirSync(historyDir, { recursive: true });
      const final = path.join(historyDir, id);
      fs.renameSync(staging, final);                                          // 4
      syncDir(historyDir);
      syncDir(paths.liveDir);

      writeState({ intent: id, published: id, fingerprint: fingerprint(final) }); // 5

      // 6. An old snapshot leaves history/ by one rename, and is deleted only at the next publish (an hour on) or
      // the next start: a backup already reading it through an open directory then finishes reading it whole.
      const all = snapshots();
      for (const old of all.slice(0, Math.max(0, all.length - keep))) {
        fs.renameSync(old.dir, path.join(paths.liveDir, `.trash-${old.id}`));
      }
      syncDir(historyDir);
      syncDir(paths.liveDir);
      return { id, files: Object.keys(files).length, linked };
    });
  }

  // On start, before anything else touches live/. Returns { state: 'none' | 'ok' | 'restored', snapshot? }.
  function detect() {
    cleanStaging();
    const pending = readJson(restoreFile, null);
    const all = snapshots();
    if (pending && pending.state === 'rebuilding') {
      const snap = all.find((s) => s.id === pending.snapshot);
      if (snap) return { state: 'restored', snapshot: snap, resumed: true };
    }
    if (!all.length) return { state: 'none' };
    const newest = all[all.length - 1];
    const state = readState();
    const fp = fingerprint(newest.dir);
    if (state.published === newest.id && sameFingerprint(state.fingerprint, fp)) {
      return { state: 'ok', snapshot: newest };
    }
    if (state.intent === newest.id && state.published !== newest.id) {
      writeState({ intent: newest.id, published: newest.id, fingerprint: fp });
      return { state: 'ok', snapshot: newest, recovered: true };
    }
    return { state: 'restored', snapshot: newest };
  }

  // The restored snapshot becomes live/: its directories and files replace live/'s. Raw, the heartbeat and the
  // publish state are untouched.
  function adopt(snapshot) {
    for (const d of SNAPSHOT_DIRS) fs.rmSync(path.join(paths.liveDir, d), { recursive: true, force: true });
    for (const f of SNAPSHOT_FILES) fs.rmSync(path.join(paths.liveDir, f), { force: true });
    const manifest = readManifest(snapshot.dir) || { files: {} };
    for (const rel of Object.keys(manifest.files)) {
      const src = path.join(snapshot.dir, rel);
      if (!fs.existsSync(src)) continue;
      const dest = path.join(paths.liveDir, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      copyDurable(src, dest);
    }
    syncDir(paths.liveDir);
    return manifest;
  }

  // Replays raw/ from the watermark to now, in 6-hour chunks, with the settings the snapshot was taken with:
  //   - finalized incidents not already in the journal are journaled (rebuilt: true) with clip jobs; one still
  //     unfinalized at a chunk's look-ahead is followed further until it finalizes (or reaches now, where the live
  //     classifier takes it over);
  //   - minutes are written from the newest one the snapshot holds;
  //   - events after the watermark (gaps, restarts, clock jumps, first-hop changes) go back into events.ndjson.
  // Incidents the snapshot left open are closed at the watermark, a hard boundary like a restart; so is the old
  // heartbeat, the last moment anything was measured before the app stopped.
  // Yields to the event loop between chunks (and days), so the health check keeps answering during a long rebuild:
  // Home Base waits for readiness after a restore.
  const breathe = () => new Promise((resolve) => setImmediate(resolve));
  async function rebuildFromRaw(manifest, settings, at) {
    const watermark = manifest.watermark;
    const keepBeforeS = 700;
    const horizonS = settings.horizonS;
    const chunkS = rebuildChunkS;
    const boundary = { type: 'unmeasured', from: watermark, to: watermark + 0.001, reason: 'restore' };
    store.appendRaw(boundary);
    const extra = [boundary];
    const heartbeat = store.readHeartbeat();
    if (heartbeat != null && heartbeat > watermark && at - heartbeat > 1) extra.push({ type: 'unmeasured', from: heartbeat, to: at, reason: 'service_restart' });
    const rebuildConfig = { ...config, settings };

    // The journal as the snapshot left it.
    const journal = new Map();
    for (const e of store.readJournal()) {
      if (!e.id) continue;
      const known = journal.get(e.id) || { status: 'open', incident: null };
      if (e.incident) known.incident = { ...known.incident, ...e.incident };
      if (['finalized', 'closed_at_restart', 'closed_at_restore', 'withdrawn', 'merged'].includes(e.event)) known.status = e.event;
      journal.set(e.id, known);
    }
    for (const [id, known] of journal) {
      if (known.status !== 'open' || !known.incident) continue;
      const closed = { ...known.incident, end: Math.min(known.incident.end ?? watermark, watermark), closedAt: watermark, open: false };
      if (closed.wanLoad && closed.end !== known.incident.end) closed.wanLoad = beforeOnly(closed.wanLoad);
      store.appendJournal({ at: watermark, event: 'closed_at_restore', id, incident: closed });
      journal.set(id, { status: 'closed_at_restore', incident: closed });
      store.appendJournal({ at, event: 'clip_job', id, dueAt: closed.end + settings.clipTailS + horizonS, from: closed.start - settings.clipTailS, to: closed.end + settings.clipTailS });
    }

    // The first send after the watermark, a day at a time (never the whole span in memory).
    const cache = new Map();
    const evict = (from, to) => {
      const days = new Set([store.dayOf(from), store.dayOf(to)]);
      for (let t = from; t <= to; t += 3600) days.add(store.dayOf(t));
      for (const file of cache.keys()) if (![...days].some((d) => file.includes(d))) cache.delete(file);
    };
    let firstSend = null;
    for (let t = watermark; t < at && firstSend == null; t += 86400) {
      await breathe();
      evict(t, Math.min(t + 86400, at));
      const found = store.readRaw(t, Math.min(t + 86400, at), { cache }).find((r) => r.type === 'sent');
      if (found) firstSend = found.sendWall;
    }

    // Events after the watermark, from the raw context files.
    for (let t = watermark; t < at; t += 86400) {
      await breathe();
      const to = Math.min(t + 86400, at);
      evict(t, to);
      for (const rec of store.readRaw(t, to, { cache })) {
        // Only records that start in this window: one spanning a window edge is put back once.
        const at0 = rec.wall ?? rec.from;
        if (!(at0 >= t && at0 < to) || at0 <= watermark) continue;
        if (rec.type === 'first_hop' && rec.reason === 'revalidated') continue;
        if (['unmeasured', 'clock_jump', 'restart', 'first_hop', 'egress'].includes(rec.type) && rec.reason !== 'restore') store.appendEvent(rec);
      }
    }

    const finalMinute = Math.floor((at - horizonS - settings.intervalS - 2 - 60) / 60) * 60;
    const adopted = store.lastMinute(watermark, 3);
    let nextMinute = adopted != null ? adopted + 60 : Math.floor(watermark / 60) * 60;
    let incidents = 0;
    let minutes = 0;
    if (firstSend != null) {
      const start = Math.max(Math.floor(watermark / 60) * 60, Math.floor(firstSend / 60) * 60);
      let first = true;
      // Time already settled in the journal: a rebuilt incident overlapping one of the same kind is that one
      // seen again (cut short by the analysis window), never a new incident.
      const settledSpans = [...journal.values()]
        .filter((k) => ['finalized', 'closed_at_restart', 'closed_at_restore'].includes(k.status) && k.incident && Number.isFinite(k.incident.start))
        .map((k) => k.incident);
      const overlapsSettled = (inc) => settledSpans.some((j) => j.type === inc.type && (j.target ?? null) === (inc.target ?? null)
        && inc.start < (j.end ?? watermark) && inc.end > j.start);
      for (let c0 = start; c0 < at; c0 += chunkS) {
        await breathe();
        const c1 = Math.min(c0 + chunkS, at);
        // Minutes in a raw gap have nothing to summarize: never analyze a long empty stretch to reach them.
        if (nextMinute < c0 - keepBeforeS) nextMinute = Math.floor((c0 - keepBeforeS) / 60) * 60;
        const from = Math.min(c0, nextMinute) - keepBeforeS;
        let to = Math.min(c1 + Math.min(2 * 3600, chunkS), at);
        let result;
        // Follow incidents that start in this chunk until they finalize (or until now).
        for (;;) {
          await breathe();
          evict(from, to);
          const records = store.readRaw(from, to, { cache });
          records.push(...extra);
          result = analyze(records, { from, now: to, config: rebuildConfig });
          const pending = result.incidents.some((i) => i.start >= c0 && i.start < c1 && !i.finalized);
          if (!pending || to >= at) break;
          to = Math.min(to + chunkS, at);
        }
        for (const inc of result.incidents) {
          // This chunk owns incidents starting in it; the first chunk also owns any that began just before the
          // watermark but weren't journaled yet.
          // An incident starting right at `from` was cut off by the window: its real start is earlier.
          const owned = (inc.start >= c0 && inc.start < c1) || (first && inc.start < c0 && inc.start > from + 1);
          if (!owned || !inc.finalized || journal.has(inc.id) || overlapsSettled(inc)) continue;
          journal.set(inc.id, { status: 'finalized', incident: inc });
          settledSpans.push(inc);
          const settled = { ...inc, rebuilt: true };
          store.appendJournal({ at, event: 'open', id: inc.id, incident: settled, rebuilt: true });
          store.appendJournal({ at, event: 'finalized', id: inc.id, incident: settled, rebuilt: true });
          store.appendJournal({ at, event: 'clip_job', id: inc.id, dueAt: inc.clipDueAt, from: inc.start - settings.clipTailS, to: inc.end + settings.clipTailS });
          incidents += 1;
        }
        for (let t = nextMinute; t < c1 && t <= finalMinute; t += 60) {
          const row = summarizeMinute(result, t, { node: config.node ?? null });
          if (row) { store.appendMinute(row); minutes += 1; }
          nextMinute = t + 60;
        }
        first = false;
      }
    }
    return { incidents, minutes };
  }

  // Makes `snapshot` authoritative and rebuilds after it. Safe to redo after a crash: restore.json says
  // "rebuilding" until it's done. onAdopt lets the boot path load restored settings before raw replay.
  async function restore(snapshot, defaults, { onAdopt = () => {} } = {}) {
    const at = now();
    writeAtomic(restoreFile, `${JSON.stringify({ state: 'rebuilding', snapshot: snapshot.id, startedAt: at })}\n`);
    const result = await store.queue(async () => {
      await store.drain();
      return { manifest: adopt(snapshot) };
    });
    await onAdopt();
    // The thresholds the snapshot was taken with (settings changes after it are lost with it).
    const settings = { ...defaults, ...(result.manifest.settings || {}) };
    const rebuilt = await rebuildFromRaw(result.manifest, settings, at);
    store.appendRaw({ type: 'restore', wall: at, snapshot: snapshot.id, watermark: result.manifest.watermark, ...rebuilt });
    await store.flush();
    await store.sync();
    writeState({ intent: snapshot.id, published: snapshot.id, fingerprint: fingerprint(snapshot.dir) });
    writeAtomic(restoreFile, `${JSON.stringify({ state: 'done', snapshot: snapshot.id, startedAt: at, finishedAt: now(), watermark: result.manifest.watermark, ...rebuilt })}\n`);
    return { watermark: result.manifest.watermark, ...rebuilt };
  }

  return { publish, detect, restore, snapshots, fingerprint, lastRestore: () => readJson(restoreFile, null) };
}

module.exports = { createPublisher, snapshotId };
