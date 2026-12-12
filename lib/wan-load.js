'use strict';

// Optional router telemetry. Net-SNMP reads its own SNMPv3 credentials; never put a
// password in Home Watch's environment, command arguments, exceptions or raw records.
const fs = require('fs');
const net = require('net');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const iv = require('./intervals');

const POLL_S = 5;
const HIGH_PCT = 85;
const round = (n) => Math.round(n * 1000) / 1000;

function loadConfig(dir) {
  let cfg;
  try { cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8')); }
  catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  const validRate = (n) => Number.isFinite(n) && n >= 0.001 && n <= 100000;
  if (!net.isIPv4(cfg.host) || !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(cfg.host)
    || !['authPriv', 'authNoPriv'].includes(cfg.securityLevel ?? 'authPriv')
    || !Number.isInteger(cfg.ifIndex) || cfg.ifIndex < 1 || cfg.ifIndex > 2147483647
    || typeof cfg.ifName !== 'string' || !/^[a-zA-Z0-9_.:-]{1,64}$/.test(cfg.ifName)
    || !validRate(cfg.uploadMbps) || !validRate(cfg.downloadMbps) || dir.includes(':')) throw new Error('invalid WAN settings');
  const file = fs.lstatSync(path.join(dir, 'snmp.conf'));
  if (!file.isFile() || (file.mode & 0o077)) throw new Error('private snmp.conf required');
  return cfg;
}

// Numeric values only, in request order. ifName guards against a reassigned
// ifIndex; sysUpTime and ifCounterDiscontinuityTime guard against resets (RFC 2863).
function parseCounters(output, name) {
  const values = output.trim().split(/\r?\n/).map((s) => s.trim());
  if (values.length !== 5 || !values.slice(1).every((s) => /^\d{1,20}$/.test(s))) return null;
  if (values[0] !== name && values[0] !== `"${name}"`) return null;
  const [uptime, reset, rx, tx] = values.slice(1).map(BigInt);
  if (uptime > 0xffffffffn || reset > 0xffffffffn || rx > 0xffffffffffffffffn || tx > 0xffffffffffffffffn) return null;
  return { uptime, reset, rx, tx };
}

function createWanLoad({ dir, record, run = promisify(execFile), now = () => Date.now() / 1000 }) {
  let cfg;
  try { cfg = loadConfig(dir); } catch { return { status: () => ({ state: 'configuration' }) }; }
  if (!cfg) return null;
  const oid = (column) => `.1.3.6.1.2.1.31.1.1.1.${column}.${cfg.ifIndex}`;
  const args = ['-v3', '-l', cfg.securityLevel ?? 'authPriv', '-r', '0', '-t', '1', '-Cf', '-Oqvt', cfg.host,
    oid(1), '.1.3.6.1.2.1.1.3.0', oid(19), oid(6), oid(10)];
  let previous = null;
  let live = { state: 'warming' };
  let busy = false;

  async function poll() {
    if (busy) return;
    busy = true;
    const before = previous;
    previous = null;
    try {
      const start = now();
      const { stdout } = await run('/usr/bin/snmpget', args, { timeout: 3000, maxBuffer: 8192,
        env: { LC_ALL: 'C', MIBS: '', SNMPCONFPATH: dir } });
      const end = now();
      const current = parseCounters(stdout, cfg.ifName);
      if (!current) { live = { state: 'interface' }; return; }
      if (end < start || end - start > 2) { live = { state: 'unavailable' }; return; }
      const wall = (start + end) / 2;
      previous = { ...current, wall };
      live = { state: 'warming' };
      if (!before) return;
      const elapsed = wall - before.wall;
      const seconds = Number(current.uptime - before.uptime) / 100;
      if (elapsed < POLL_S / 2 || elapsed > POLL_S * 1.5 || Math.abs(seconds - elapsed) > 1
        || current.reset !== before.reset || current.rx < before.rx || current.tx < before.tx) return;

      // Subtract as BigInts before converting: a busy router can exceed Number.MAX_SAFE_INTEGER.
      const up = Number(current.tx - before.tx) * 8 / seconds / 1e6;
      const down = Number(current.rx - before.rx) * 8 / seconds / 1e6;
      const sample = { type: 'wan_load', from: before.wall, wall, upMbps: round(up), downMbps: round(down),
        upPct: round(100 * up / cfg.uploadMbps), downPct: round(100 * down / cfg.downloadMbps) };
      record(sample);
      live = { state: 'ok', ...sample };
    } catch (error) {
      live = { state: error.code === 'ENOENT' ? 'missing' : 'unavailable' };
    } finally { busy = false; }
  }
  function status() {
    const age = now() - live.wall;
    return live.state === 'ok' && (age < 0 || age > 2 * POLL_S) ? { state: 'unavailable' } : live;
  }
  return { poll, status };
}

// Only rate intervals belong here. A duplicate interval or a clock step must not
// double count time. Sorting also makes replay independent of context file order.
function rateIntervals(records, now) {
  const rows = records.filter((r) => r.type === 'wan_load' && r.wall <= now && r.wall > r.from
    && r.wall - r.from <= POLL_S * 1.5 && [r.wall, r.from, r.upMbps, r.downMbps, r.upPct, r.downPct]
      .every((n) => Number.isFinite(n) && n >= 0)).sort((a, b) => a.from - b.from);
  let end = -Infinity;
  return rows.filter((r) => {
    if (r.from < end) return false;
    end = r.wall;
    return true;
  });
}

// Peak poll averages and covered seconds. A poll straddling onset is not a
// pre-stall observation. During a stall only overlap with actual impairment
// counts toward coverage, not the clean time within the incident envelope.
function incidentLoad(rows, start, impaired) {
  function peaks(set, before) {
    let knownS = 0;
    const out = {};
    if (!set.length) return null;
    for (const r of rows) {
      if (r.wall <= set[0][0]) continue;
      if (r.from >= set.at(-1)[1] || (before && r.wall > start)) break;
      const overlap = iv.overlap(set, r.from, r.wall);
      if (!overlap) continue;
      knownS += overlap;
      for (const k of ['upMbps', 'downMbps', 'upPct', 'downPct']) out[k] = Math.max(out[k] ?? 0, r[k]);
    }
    return knownS ? { ...out, knownS: round(knownS) } : null;
  }
  const before = peaks([[start - 30, start]], true);
  const during = peaks(impaired, false);
  return before || during ? { before, during } : null;
}

// Compare impairment per second of exposure, not the number of incidents in
// two possibly very different amounts of time. Never classify gaps as light load.
function minuteExposure(result, t) {
  const load = { highS: 0, highBadS: 0, lowerS: 0, lowerBadS: 0 };
  for (const r of result.wanRates || []) {
    if (r.wall <= t || r.from >= t + 60) continue;
    const from = Math.max(t, result.from, r.from);
    const to = Math.min(t + 60, result.now, r.wall);
    if (to <= from) continue;
    const level = Math.max(r.upPct, r.downPct) >= HIGH_PCT ? 'high' : 'lower';
    load[level + 'S'] += to - from - iv.overlap(result.quorum.unknown, from, to);
    load[level + 'BadS'] += iv.overlap(result.quorum.impaired, from, to);
  }
  if (!load.highS && !load.lowerS) return null;
  for (const k of Object.keys(load)) load[k] = round(load[k]);
  return load;
}

function mergeExposure(rows) {
  let out = null;
  for (const { load } of rows) {
    if (!load) continue;
    out ??= { highS: 0, highBadS: 0, lowerS: 0, lowerBadS: 0 };
    for (const k of Object.keys(out)) out[k] = round(out[k] + load[k]);
  }
  return out;
}

module.exports = { HIGH_PCT, POLL_S, createWanLoad, rateIntervals, incidentLoad, minuteExposure, mergeExposure };
