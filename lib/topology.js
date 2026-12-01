'use strict';

// The home's layout and its devices (docs/plan-phase-2.md, "Rooms and access points" and "Enrolling a device").
//
// Two files, on purpose:
// - live/topology.json: rooms, access points, devices' names and home rooms, and the home network's fingerprint.
//   Parents edit it; it is published with every snapshot, so a restore brings it back.
// - live/devices.json: each device's id, kind, token digest and revocation. Never in a snapshot, so restoring an old
//   backup can't bring back a removed device. It is the authority for who may report, and as what.
// After a restore the two are reconciled, devices.json winning on identity, kind and revocation.
//
// Every change is built as a new value, saved, and only then made current: a failed save changes nothing, in memory
// or on disk. Enrollment codes are kept only in memory: a restart or a restore discards any outstanding code.
// Live readings from devices (last heard from, current access point, clock offset) don't belong here: they would
// change the revision every minute. Slice 6 keeps them apart.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { writeAtomic } = require('./compact');

const KINDS = ['room', 'monitor'];
const PLATFORMS = ['macos', 'linux', 'windows', 'home-watch'];
// Channels each band can carry.
const BANDS = { '2.4': [1, 14], 5: [32, 177], 6: [1, 233] };
const LIMITS = { rooms: 30, accessPoints: 30, devices: 50, name: 40, bssids: 8, channels: 8, codes: 10, memberCodes: 2 };
const CODE_TTL_S = 15 * 60;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I: it is read off a screen and typed
const ID = /^[0-9a-f]{12}$/;
const TOKEN = /^hwp_[A-Za-z0-9_-]{43}$/;
const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
// Control, zero-width and bidirectional-override characters: a name is shown to everyone, so it can't hide or reorder
// the page's text. Tabs and newlines are ordinary whitespace and are collapsed first.
const UNSAFE = /[\u0000-\u0008\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;

const newId = () => crypto.randomBytes(6).toString('hex');
const newRevision = () => crypto.randomBytes(6).toString('hex');
const digestOf = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function cleanName(value) {
  if (typeof value !== 'string') return null;
  const name = value.replace(/[\t\n\v\f\r ]+/g, ' ').trim();
  return name && !UNSAFE.test(name) && name.length <= LIMITS.name ? name : null;
}

// "2:0:5e:10:0:1" (macOS drops leading zeros) or "02-00-5E-10-00-01" (Windows) -> "02:00:5e:10:00:01".
function normalizeMac(value) {
  const parts = String(value ?? '').trim().toLowerCase().split(/[:-]/);
  if (parts.length !== 6 || !parts.every((p) => /^[0-9a-f]{1,2}$/.test(p))) return null;
  return parts.map((p) => p.padStart(2, '0')).join(':');
}

// { router, mac, subnet } as a device reports it -> the normalized fingerprint, or null if any part is malformed.
function normalizeFingerprint(value) {
  if (!isObject(value)) return null;
  const router = String(value.router ?? '').trim();
  const mac = normalizeMac(value.mac);
  const [net, bits] = String(value.subnet ?? '').trim().split('/');
  const prefix = Number(bits);
  if (!IPV4.test(router) || !mac || !IPV4.test(net ?? '') || !Number.isInteger(prefix) || prefix < 8 || prefix > 30) return null;
  // One OS reports the network (192.168.1.0/24), another the interface's own address with its prefix: compare
  // networks. The router must be inside it.
  const toInt = (a) => a.split('.').reduce((n, o) => (n * 256) + Number(o), 0);
  const mask = (2 ** 32) - (2 ** (32 - prefix));
  const network = (toInt(net) & mask) >>> 0;
  if (((toInt(router) & mask) >>> 0) !== network) return null;
  const dotted = [24, 16, 8, 0].map((shift) => (network >>> shift) & 255).join('.');
  return { router, mac, subnet: `${dotted}/${prefix}` };
}
const samePrint = (a, b) => a.router === b.router && a.mac === b.mac && a.subnet === b.subnet;

// A missing file is empty; anything else (unreadable, not JSON) refuses to start rather than being overwritten.
function readJsonFile(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error(`${file}: ${error.message}`);
  }
  try { return JSON.parse(text); } catch (error) { throw new Error(`${file} is not valid JSON (${error.message}); fix or move it aside`); }
}

function save(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeAtomic(file, `${JSON.stringify(value, null, 1)}\n`);
}

// A formatted code ("K7P3-QX9M") from 8 random letters of the alphabet (256 is a multiple of 32: no bias).
function newCode() {
  const letters = [...crypto.randomBytes(8)].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
  return `${letters.slice(0, 4)}-${letters.slice(4)}`;
}
const canonicalCode = (value) => String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');

function createTopology({ file, credentialsFile, now = () => Date.now() / 1000 }) {
  let layout;      // { revision, rooms, accessPoints, devices, fingerprint }
  let credentials; // [{ id, kind, digest, enrolledAt, revokedAt }]
  let codes = new Map(); // code digest -> { kind, name, platform, homeRoomId, expiresAt }

  const credentialFor = (id) => credentials.find((c) => c.id === id) || null;

  // Saves, then makes current. Each new layout gets a fresh random revision, so a page holding a revision from
  // before a restore can't match the restored history by accident.
  function commitLayout(next) {
    const value = { ...next, revision: newRevision() };
    save(file, value);
    layout = value;
  }
  function commitCredentials(next) {
    save(credentialsFile, { credentials: next });
    credentials = next;
  }

  // A device with a credential but no row (enrolled, and perhaps removed, since a restored backup) gets a
  // placeholder for a parent to name; its kind and removal come from the credential.
  function reconciled(current) {
    const missing = credentials.filter((c) => !current.devices.some((d) => d.id === c.id));
    if (!missing.length) return null;
    return { ...current, devices: [...current.devices, ...missing.map((c) => ({ id: c.id, name: 'Restored device', kind: c.kind,
      platform: null, homeRoomId: null, enrolledAt: c.enrolledAt, removedAt: c.revokedAt ?? null, restored: true }))] };
  }

  // Reads both files (again after a restore replaces topology.json; devices.json is never restored).
  function reload() {
    const raw = readJsonFile(file) || {};
    const creds = readJsonFile(credentialsFile) || {};
    credentials = Array.isArray(creds.credentials)
      ? creds.credentials.filter((c) => c && ID.test(c.id) && KINDS.includes(c.kind) && /^[0-9a-f]{64}$/.test(c.digest))
      : [];
    layout = {
      revision: typeof raw.revision === 'string' ? raw.revision : '0',
      rooms: Array.isArray(raw.rooms) ? raw.rooms.filter((r) => r && ID.test(r.id) && typeof r.name === 'string') : [],
      accessPoints: Array.isArray(raw.accessPoints) ? raw.accessPoints.filter((a) => a && ID.test(a.id) && typeof a.name === 'string') : [],
      devices: Array.isArray(raw.devices) ? raw.devices.filter((d) => d && ID.test(d.id) && KINDS.includes(d.kind)) : [],
      fingerprint: normalizeFingerprint(raw.fingerprint) ? { ...normalizeFingerprint(raw.fingerprint), setAt: raw.fingerprint.setAt ?? null } : null,
    };
    codes = new Map();
    const next = reconciled(layout);
    if (next) commitLayout(next);
  }
  reload();

  // active: a valid credential; removed: revoked (or removed before a backup the credentials don't cover);
  // needs_enrollment: no credential at all (a restore onto a new machine).
  function statusOf(device) {
    const cred = credentialFor(device.id);
    if (cred) return cred.revokedAt ? 'removed' : 'active';
    return device.removedAt ? 'removed' : 'needs_enrollment';
  }

  // What the page shows. Everyone sees rooms, access point names and device names; parents (full) also see the
  // access points' radio ids and channels and the home network's fingerprint.
  function describe({ full = false } = {}) {
    return {
      revision: layout.revision,
      rooms: layout.rooms.map((r) => ({ id: r.id, name: r.name })),
      accessPoints: layout.accessPoints.map((a) => ({ id: a.id, name: a.name, roomId: a.roomId ?? null,
        ...(full ? { bssids: a.bssids || [], channels: a.channels || [] } : {}) })),
      devices: layout.devices.map((d) => ({ id: d.id, name: d.name, kind: credentialFor(d.id)?.kind ?? d.kind, platform: d.platform ?? null,
        homeRoomId: d.homeRoomId ?? null, enrolledAt: d.enrolledAt ?? null, status: statusOf(d), restored: Boolean(d.restored),
        ...(full ? { addedBy: typeof d.addedBy === 'string' ? d.addedBy : null } : {}) })),
      ...(full ? { fingerprint: layout.fingerprint } : {}),
    };
  }

  // Replaces the rooms (required), and the access points and devices' names and home rooms when sent, from the page.
  // `revision` must be the one the page read (two parents editing at once: the second is told to reload). Rooms and
  // access points without an id are new; ids are kept, so renaming keeps a room's history. A field left out of a
  // known item keeps its value. Devices are never added or removed here.
  function update(body) {
    if (!isObject(body)) return { error: 'Send the layout as an object.' };
    if (body.revision !== layout.revision) return { error: 'Someone else changed the layout; reload and try again.', code: 'stale' };
    const { rooms } = body;
    if (!Array.isArray(rooms)) return { error: 'Send the list of rooms.' };
    const aps = body.accessPoints === undefined ? null : body.accessPoints;
    if (aps !== null && !Array.isArray(aps)) return { error: 'Send access points as a list.' };
    const devices = body.devices === undefined ? [] : body.devices;
    if (!Array.isArray(devices)) return { error: 'Send devices as a list.' };
    if (rooms.length > LIMITS.rooms) return { error: `At most ${LIMITS.rooms} rooms.` };
    if (aps && aps.length > LIMITS.accessPoints) return { error: `At most ${LIMITS.accessPoints} access points.` };

    // An id must be known, and appear once.
    const idCheck = (list, seen) => (x) => {
      if (!isObject(x)) return undefined;
      if (x.id == null) return null;
      if (seen.has(x.id) || !list.some((y) => y.id === x.id)) return undefined;
      seen.add(x.id);
      return x.id;
    };
    const roomId = idCheck(layout.rooms, new Set());
    const nextRooms = [];
    for (const r of rooms) {
      const id = roomId(r);
      if (id === undefined) return { error: 'An unknown or repeated room id.' };
      const name = cleanName(r.name);
      if (!name) return { error: `A room needs a name of at most ${LIMITS.name} characters.` };
      nextRooms.push({ id: id || newId(), name });
    }
    if (new Set(nextRooms.map((r) => r.name.toLowerCase())).size !== nextRooms.length) return { error: 'Two rooms have the same name.' };
    // New rooms are referred to by their position in the list (roomIndex) until they have an id. Neither given:
    // `fallback` (the item's current room, or none).
    const roomRef = (x, fallback) => {
      if (Number.isInteger(x.roomIndex)) return nextRooms[x.roomIndex]?.id ?? undefined;
      if (x.roomId === undefined) return fallback && nextRooms.some((r) => r.id === fallback) ? fallback : null;
      if (x.roomId === null) return null;
      return nextRooms.some((r) => r.id === x.roomId) ? x.roomId : undefined;
    };

    let nextAps = layout.accessPoints.map((a) => ({ ...a, roomId: a.roomId && nextRooms.some((r) => r.id === a.roomId) ? a.roomId : null }));
    if (aps) {
      const apId = idCheck(layout.accessPoints, new Set());
      nextAps = [];
      for (const a of aps) {
        const id = apId(a);
        if (id === undefined) return { error: 'An unknown or repeated access point id.' };
        const before = id ? layout.accessPoints.find((x) => x.id === id) : null;
        const name = cleanName(a.name);
        if (!name) return { error: `An access point needs a name of at most ${LIMITS.name} characters.` };
        const room = roomRef(a, before?.roomId);
        if (room === undefined) return { error: `${name}: its room isn't in the list.` };
        let bssids = before?.bssids || [];
        if (a.bssids !== undefined) {
          bssids = Array.isArray(a.bssids) ? a.bssids.map(normalizeMac) : [null];
          if (bssids.includes(null) || bssids.length > LIMITS.bssids) return { error: `${name}: radio ids look like 02:00:5e:10:00:01, at most ${LIMITS.bssids}.` };
        }
        let channels = before?.channels || [];
        if (a.channels !== undefined) {
          const list = Array.isArray(a.channels) ? a.channels : [null];
          const ok = list.length <= LIMITS.channels && list.every((c) => {
            const range = isObject(c) && BANDS[String(c.band)];
            return range && Number.isInteger(c.channel) && c.channel >= range[0] && c.channel <= range[1];
          });
          if (!ok) return { error: `${name}: each channel needs a number that its band (2.4, 5 or 6 GHz) carries.` };
          const seen = new Set();
          channels = list.map((c) => ({ channel: c.channel, band: String(c.band) })).filter((c) => !seen.has(`${c.band}/${c.channel}`) && seen.add(`${c.band}/${c.channel}`));
        }
        nextAps.push({ id: id || newId(), name, roomId: room, bssids: [...new Set(bssids)], channels });
      }
    }
    // A radio id belongs to one access point; a channel and band may be shared (it just stops being a usable hint).
    const allBssids = nextAps.flatMap((a) => a.bssids);
    if (new Set(allBssids).size !== allBssids.length) return { error: 'The same radio id is listed under two access points.' };

    const nextDevices = layout.devices.map((d) => ({ ...d }));
    const deviceSeen = new Set();
    for (const change of devices) {
      const device = isObject(change) && !deviceSeen.has(change.id) ? nextDevices.find((d) => d.id === change.id) : null;
      if (!device) return { error: 'An unknown or repeated device id.' };
      deviceSeen.add(change.id);
      const name = change.name === undefined ? device.name : cleanName(change.name);
      if (!name) return { error: `A device needs a name of at most ${LIMITS.name} characters.` };
      const homeRoomId = roomRef(change, device.homeRoomId);
      if (homeRoomId === undefined) return { error: `${name}: its room isn't in the list.` };
      Object.assign(device, { name, homeRoomId, restored: false });
    }
    // A room that's gone takes its devices' home room with it (they fall back to "no room"), never the devices.
    for (const d of nextDevices) if (d.homeRoomId && !nextRooms.some((r) => r.id === d.homeRoomId)) d.homeRoomId = null;

    commitLayout({ ...layout, rooms: nextRooms, accessPoints: nextAps, devices: nextDevices });
    return { topology: describe({ full: true }) };
  }

  // A parent accepts a new home fingerprint (the router was replaced), or clears it so the next room probe to enroll
  // sets it. Returns { fingerprint } or { error }.
  function setFingerprint(body) {
    if (!isObject(body)) return { error: 'Send the fingerprint as an object.' };
    if (body.revision !== layout.revision) return { error: 'Someone else changed the layout; reload and try again.', code: 'stale' };
    let print = null;
    if (body.fingerprint !== null) {
      print = normalizeFingerprint(body.fingerprint);
      if (!print) return { error: 'A fingerprint is a router address, its MAC, and a subnet like 192.168.1.0/24.' };
    }
    commitLayout({ ...layout, fingerprint: print ? { ...print, setAt: now() } : null });
    return { fingerprint: layout.fingerprint, revision: layout.revision };
  }

  // A one-time enrollment code for a device someone is adding. Returns { code, expiresAt } or { error }.
  // by: who asked (kept on the device as addedBy). member: set when someone other than a parent asked (their stable
  // id): they may add a room probe only, hold at most LIMITS.memberCodes codes at once, and their code can't be the
  // one that sets the home network (a kid's laptop at a friend's house would record the wrong router).
  function createCode(body, { by = null, member = null } = {}) {
    if (!isObject(body)) return { error: 'Send the device as an object.' };
    const { kind, name, platform, homeRoomId = null } = body;
    const t = now();
    for (const [key, c] of codes) if (c.expiresAt <= t) codes.delete(key);
    if (!KINDS.includes(kind)) return { error: 'Pick a kind: a room probe or a second monitor.' };
    if (member != null && kind !== 'room') return { error: 'A parent adds a second monitor.', code: 'parent_only' };
    if (!PLATFORMS.includes(platform)) return { error: 'Pick a platform.' };
    const clean = cleanName(name);
    if (!clean) return { error: `A device needs a name of at most ${LIMITS.name} characters.` };
    if (homeRoomId != null && !layout.rooms.some((r) => r.id === homeRoomId)) return { error: "That room isn't in the list." };
    if (layout.devices.filter((d) => statusOf(d) !== 'removed').length + codes.size >= LIMITS.devices) return { error: `At most ${LIMITS.devices} devices.` };
    if (codes.size >= LIMITS.codes) return { error: 'Too many codes waiting to be used; wait for some to expire.' };
    if (member != null && [...codes.values()].filter((c) => c.member === member).length >= LIMITS.memberCodes) {
      return { error: `You have ${LIMITS.memberCodes} codes waiting to be used; use one or wait for it to expire.` };
    }
    const code = newCode();
    const expiresAt = t + CODE_TTL_S;
    codes.set(digestOf(canonicalCode(code)), { kind, name: clean, platform, homeRoomId, expiresAt,
      by: typeof by === 'string' ? by.slice(0, LIMITS.name) : null, member });
    return { code, expiresAt, kind, name: clean, platform };
  }

  // Uses a code once. `fingerprint` is what the device sees as the home network: { router, mac, subnet }. With no
  // home fingerprint yet, the first room probe sets it; later ones must match. Returns { id, token, kind } or
  // { error, code }.
  function enroll(body) {
    if (!isObject(body)) return { error: 'Send the enrollment as an object.', code: 'bad_request' };
    const key = digestOf(canonicalCode(body.code));
    const entry = codes.get(key);
    const t = now();
    if (!entry || entry.expiresAt <= t) { codes.delete(key); return { error: "That code isn't valid (they last 15 minutes and work once).", code: 'bad_code' }; }
    let print = null;
    if (body.fingerprint != null) {
      print = normalizeFingerprint(body.fingerprint);
      if (!print) return { error: 'The home network fingerprint is incomplete or malformed.', code: 'bad_fingerprint' };
      if (layout.fingerprint && !samePrint(layout.fingerprint, print)) {
        return { error: "This device sees a different router than the home's. Is it on the home network?", code: 'not_home' };
      }
    } else if (entry.kind === 'room') {
      return { error: 'A room probe must send the home network it sees.', code: 'bad_fingerprint' };
    }
    if (!layout.fingerprint && entry.member != null) {
      return { error: "The home network isn't set yet: a parent adds the first probe.", code: 'needs_home' };
    }
    const id = newId();
    const token = `hwp_${crypto.randomBytes(32).toString('base64url')}`;
    // The room may have been deleted while the code waited.
    const homeRoomId = entry.homeRoomId && layout.rooms.some((r) => r.id === entry.homeRoomId) ? entry.homeRoomId : null;
    const before = credentials;
    commitCredentials([...credentials, { id, kind: entry.kind, digest: digestOf(token), enrolledAt: t, revokedAt: null }]);
    try {
      commitLayout({ ...layout,
        devices: [...layout.devices, { id, name: entry.name, kind: entry.kind, platform: entry.platform, homeRoomId, enrolledAt: t, removedAt: null,
          addedBy: entry.by ?? null }],
        fingerprint: layout.fingerprint || (print ? { ...print, setAt: t } : null) });
    } catch (error) {
      // Nobody will hold this credential: take it back, and leave the code usable for a retry.
      try { commitCredentials(before); } catch { /* the restart's reconcile shows it as a placeholder to remove */ }
      throw error;
    }
    codes.delete(key);
    return { id, token, kind: entry.kind };
  }

  // The device a token belongs to, or null (unknown, malformed or revoked).
  function authenticate(token) {
    if (typeof token !== 'string' || !TOKEN.test(token)) return null;
    const digest = digestOf(token);
    const cred = credentials.find((c) => c.digest === digest);
    return cred && !cred.revokedAt ? { id: cred.id, kind: cred.kind } : null;
  }

  // Revokes at once; the device's row and history stay, marked removed. Safe to repeat: whatever isn't yet on disk
  // is saved again.
  function remove(id) {
    const device = layout.devices.find((d) => d.id === id);
    const cred = credentialFor(id);
    if (!device && !cred) return { error: 'No such device.' };
    const t = now();
    if (cred && !cred.revokedAt) commitCredentials(credentials.map((c) => (c.id === id ? { ...c, revokedAt: t } : c)));
    if (device && !device.removedAt) commitLayout({ ...layout, devices: layout.devices.map((d) => (d.id === id ? { ...d, removedAt: t } : d)) });
    return { removed: id };
  }

  return { reload, describe, update, setFingerprint, createCode, enroll, authenticate, remove };
}

module.exports = { CODE_TTL_S, KINDS, LIMITS, PLATFORMS, createTopology, normalizeFingerprint, normalizeMac };
