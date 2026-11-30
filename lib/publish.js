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
const { summarizeMinute } = require('./summary');
const { syncDir, writeAtomic } = require('./compact');

// What a snapshot holds, relative to live/ (directories are taken whole; heartbeat and state files never).
const SNAPSHOT_DIRS = ['minutes', 'hours', 'clips'];
const SNAPSHOT_FILES = ['incidents.ndjson', 'events.ndjson', 'notes.json', 'settings.json', 'compaction.json'];
const SNAP_RE = /^snap-(\d{8}T\d{6}Z)-([0-9a-f]{8})$/;

function snapshotId(at) {
  const stamp = new Date(at * 1000).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  return `snap-${stamp}-${crypto.randomBytes(4).toString('hex')}`;
}

function fingerprint(dir) {
  const st = fs.statSync(dir, { bigint: true });
  return { ino: String(st.ino), ctimeNs: String(st.ctimeNs) };
}

function copyDurable(from, to) {
  fs.copyFileSync(from, to);
  const fd = fs.openSync(to, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

function createPublisher({ store, config = {}, now = () => Date.now() / 1000, keep = 2 } = {}) {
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
    const stale = names.filter((n) => n.startsWith('.staging-'));
    for (const n of stale) fs.rmSync(path.join(paths.liveDir, n), { recursive: true, force: true });
    return stale.length;
  }

  // Steps 1-6. Runs through the store's queue after a flush, so live/ files are complete and nothing appends to
  // them while they are copied.
  async function publish() {
    await store.flush();
    return store.queue(async () => {
      const at = now();
      const id = snapshotId(at);
      const prev = snapshots().pop() || null;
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
        const entry = { size: st.size, mtimeMs: st.mtimeMs };
        const dest = path.join(staging, rel);
        if (!made.has(path.dirname(dest))) { fs.mkdirSync(path.dirname(dest), { recursive: true }); made.add(path.dirname(dest)); }
        const before = prevManifest?.files?.[rel];
        const prevFile = prev ? path.join(prev.dir, rel) : null;
        if (before && before.size === entry.size && before.mtimeMs === entry.mtimeMs && fs.existsSync(prevFile)) {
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

      const all = snapshots();                                                // 6
      for (const old of all.slice(0, Math.max(0, all.length - keep))) fs.rmSync(old.dir, { recursive: true, force: true });
      syncDir(historyDir);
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
    if (state.published === newest.id && state.fingerprint && state.fingerprint.ino === fp.ino && state.fingerprint.ctimeNs === fp.ctimeNs) {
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

  // Replays raw/ from the watermark to now, in 6-hour chunks: finalized incidents are journaled (rebuilt: true,
  // with clip jobs), and minutes written. Incidents still open at the end are left to the live classifier.
  // Incidents the snapshot left open are closed at the watermark, which is a hard boundary like a restart.
  function rebuildFromRaw(manifest, settings, at) {
    const watermark = manifest.watermark;
    const keepBeforeS = 700;
    const horizonS = settings.horizonS;
    const boundary = { type: 'unmeasured', from: watermark, to: watermark + 0.001, reason: 'restore' };
    store.appendRaw(boundary);

    // Close what the snapshot left open.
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
      store.appendJournal({ at: watermark, event: 'closed_at_restore', id, incident: closed });
      store.appendJournal({ at, event: 'clip_job', id, dueAt: closed.end + settings.clipTailS + horizonS, from: closed.start - settings.clipTailS, to: closed.end + settings.clipTailS });
    }

    const finalMinute = Math.floor((at - horizonS - settings.intervalS - 2 - 60) / 60) * 60;
    const firstRaw = store.readRaw(watermark, at).find((r) => r.type === 'sent');
    let incidents = 0;
    let minutes = 0;
    if (firstRaw) {
      const cache = new Map();
      const start = Math.max(watermark, Math.floor(firstRaw.sendWall / 60) * 60);
      let firstMinute = Math.ceil(watermark / 60) * 60;
      for (let c0 = start; c0 < at; c0 += 6 * 3600) {
        const c1 = Math.min(c0 + 6 * 3600, at);
        const from = c0 - keepBeforeS;
        const to = Math.min(c1 + 2 * 3600, at); // long incidents starting in this chunk are seen to their end
        const records = store.readRaw(from, to, { cache });
        records.push(boundary);
        const result = analyze(records, { from, now: to, config: { ...config, settings } });
        for (const inc of result.incidents) {
          if (inc.start < c0 || inc.start >= c1 || inc.start < watermark || !inc.finalized) continue;
          const settled = { ...inc, rebuilt: true };
          store.appendJournal({ at, event: 'open', id: inc.id, incident: settled, rebuilt: true });
          store.appendJournal({ at, event: 'finalized', id: inc.id, incident: settled, rebuilt: true });
          store.appendJournal({ at, event: 'clip_job', id: inc.id, dueAt: inc.clipDueAt, from: inc.start - settings.clipTailS, to: inc.end + settings.clipTailS });
          incidents += 1;
        }
        for (let t = Math.max(firstMinute, Math.floor(c0 / 60) * 60); t < c1 && t <= finalMinute; t += 60) {
          const row = summarizeMinute(result, t, { node: config.node ?? null });
          if (row) { store.appendMinute(row); minutes += 1; }
          firstMinute = t + 60;
        }
      }
    }
    return { incidents, minutes };
  }

  // Makes `snapshot` authoritative and rebuilds after it. Safe to redo after a crash: restore.json says
  // "rebuilding" until it's done.
  async function restore(snapshot, settings) {
    const at = now();
    writeAtomic(restoreFile, `${JSON.stringify({ state: 'rebuilding', snapshot: snapshot.id, startedAt: at })}\n`);
    await store.flush();
    const result = await store.queue(async () => {
      const manifest = adopt(snapshot);
      return { manifest };
    });
    const rebuilt = rebuildFromRaw(result.manifest, settings, at);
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
