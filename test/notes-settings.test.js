'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { DEFAULT_SETTINGS } = require('../lib/classify');
const { createNotes } = require('../lib/notes');
const { TUNABLE, createSettings } = require('../lib/settings');
const { DEFAULTS: STATUS_DEFAULTS } = require('../lib/status');
const { createSuiteIdentity } = require('../lib/suite-identity');
const { createServer } = require('../server');

const made = [];
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-ns-')); made.push(d); return d; };
const T = 1_800_000_000;

test('settings: tunables within fixed ranges; null restores a default; a pin only once it has answered', () => {
  const file = path.join(tmp(), 'settings.json');
  const settings = createSettings({ file, defaults: DEFAULT_SETTINGS, statusDefaults: STATUS_DEFAULTS, now: () => T });
  assert.equal(settings.classify().lateMs, 2000);
  assert.deepEqual(settings.status(), {});
  assert.match(settings.update({ values: { lateMs: 100 } }).error, /500 to 10000 ms/);
  assert.match(settings.update({ values: { horizonS: 200 } }).error, /isn't a setting/);
  assert.deepEqual(settings.update({ values: { lateMs: 3000, downSilenceS: 45 } }, { by: 'Parent' }).changed, { lateMs: [2000, 3000], downSilenceS: [30, 45] });
  assert.equal(settings.classify().lateMs, 3000);
  assert.deepEqual(settings.status(), { downSilenceS: 45 });
  assert.match(settings.update({ firstHopPin: '198.51.100.9' }, { pinAllowed: () => false }).error, /answered at TTL 2/);
  assert.deepEqual(settings.update({ firstHopPin: '198.51.100.9' }, { by: 'Parent', pinAllowed: (a) => a === '198.51.100.9' }).changed, { firstHopPin: [null, '198.51.100.9'] });
  // A restart reads them back.
  const again = createSettings({ file, defaults: DEFAULT_SETTINGS, statusDefaults: STATUS_DEFAULTS });
  assert.equal(again.classify().lateMs, 3000);
  assert.equal(again.firstHopPin(), '198.51.100.9');
  assert.equal(again.describe().by, 'Parent');
  assert.deepEqual(again.update({ values: { lateMs: null } }).changed, { lateMs: [3000, 2000] });
  assert.equal(again.describe().tunables.find((t) => t.key === 'lateMs').changed, false);
  assert.deepEqual(again.update({ values: { downSilenceS: 45 } }).changed, {}, 'the same value is no change');
  assert.equal(Object.keys(TUNABLE).includes('horizonS'), false, 'the horizon is not tunable');
});

test('notes: dated, newest first, validated, persisted', () => {
  const file = path.join(tmp(), 'notes.json');
  const notes = createNotes({ file, now: () => T });
  assert.match(notes.add({ text: '   ' }).error, /some text/);
  assert.match(notes.add({ text: 'x'.repeat(501) }).error, /500 characters/);
  assert.match(notes.add({ text: 'later', at: T + 2 * 86400 }).error, /time/);
  const { note: a } = notes.add({ text: 'New modem installed', at: T - 3600 }, { by: 'Parent' });
  const { note: b } = notes.add({ text: '  ISP chat:\n  tech visit if it continues ' });
  assert.equal(b.text, 'ISP chat: tech visit if it continues', 'whitespace tidied');
  assert.deepEqual(notes.list().map((n) => n.id), [b.id, a.id]);
  assert.deepEqual(notes.list({ from: T - 1 }).map((n) => n.id), [b.id]);
  assert.deepEqual(createNotes({ file }).list().map((n) => n.text), [b.text, a.text], 'read back after a restart');
  assert.equal(notes.remove(a.id).removed, a.id);
  assert.match(notes.remove(a.id).error, /No such note/);
});

// A server with real notes and settings behind the gate.
function writesFor(dir) {
  const notes = createNotes({ file: path.join(dir, 'notes.json') });
  const settings = createSettings({ file: path.join(dir, 'settings.json'), defaults: DEFAULT_SETTINGS, statusDefaults: STATUS_DEFAULTS });
  return {
    notes: (q) => notes.list(q),
    addNote: async (body, { by }) => notes.add(body, { by }),
    removeNote: async (id) => notes.remove(id),
    settings: () => settings.describe(),
    updateSettings: async (body, { by }) => settings.update(body, { by }),
  };
}
function send(base, method, p, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(`${base}${p}`, { method, headers: { ...headers, ...(data ? { 'content-length': Buffer.byteLength(data) } : {}) } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: () => JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(data);
  });
}
async function withServer(opts, fn) {
  const server = createServer({ probe: { health: () => ({ alive: true, lastSampleAgeS: 0 }) }, ...opts });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (...args) => send(base, ...args);
  call.base = base;
  try { await fn(call); } finally { server.close(); }
}
const JSON_HEADERS = { 'content-type': 'application/json' };

test('local mode is read-only unless ADMIN_TOKEN is set and sent', async () => {
  const prior = process.env.ADMIN_TOKEN;
  try {
    delete process.env.ADMIN_TOKEN;
    await withServer({ writes: writesFor(tmp()) }, async (call) => {
      assert.deepEqual((await call('GET', '/api/me')).json(), { mode: 'local', canWrite: false, canAddDevice: false, name: null, role: null });
      assert.equal((await call('POST', '/api/notes', JSON_HEADERS, { text: 'x' })).status, 403);
    });
    process.env.ADMIN_TOKEN = 'a-long-local-token';
    await withServer({ writes: writesFor(tmp()) }, async (call) => {
      assert.equal((await call('POST', '/api/notes', { ...JSON_HEADERS, 'x-admin-token': 'wrong-token-of-length' }, { text: 'x' })).status, 403);
      const ok = await call('POST', '/api/notes', { ...JSON_HEADERS, 'x-admin-token': 'a-long-local-token' }, { text: 'New modem installed' });
      assert.equal(ok.status, 201);
      assert.equal(ok.json().note.by, 'admin');
      assert.equal((await call('GET', '/api/notes')).json().notes.length, 1);
    });
  } finally {
    if (prior === undefined) delete process.env.ADMIN_TOKEN; else process.env.ADMIN_TOKEN = prior;
  }
});

test("tailnet mode: a parent adds notes and changes settings; a kid reads them and can't", async () => {
  const ORIGIN = 'https://smith-home.example-tailnet.ts.net';
  const env = { SOVEREIGN_AUTH_MODE: 'tailnet', SOVEREIGN_LISTEN: 'unix:/run/sovereign-apps/home-watch/app.sock', SOVEREIGN_HOMEBASE_UID: '998', APP_PUBLIC_URL: `${ORIGIN}/watch/` };
  const members = [{ userId: 'u-p', memberId: 'm_p', login: 'p@example.com', name: 'Parent' }, { userId: 'u-k', memberId: 'm_k', login: 'k@example.com', name: 'Kid', role: 'kid' }]
    .map((m) => ({ status: 'active', epoch: 1, apps: ['home-watch'], role: 'parent', ...m }));
  const reader = { current: () => ({ ok: true, snapshot: { members, byUserId: new Map(members.map((m) => [m.userId, m])) } }) };
  const parent = { 'x-sovereign-user-id': 'u-p', 'x-sovereign-login': 'p@example.com', origin: ORIGIN, ...JSON_HEADERS };
  const kid = { 'x-sovereign-user-id': 'u-k', 'x-sovereign-login': 'k@example.com', origin: ORIGIN, ...JSON_HEADERS };
  await withServer({ suite: createSuiteIdentity(env, { reader }), writes: writesFor(tmp()) }, async (call) => {
    assert.deepEqual((await call('GET', '/api/me', parent)).json(), { mode: 'tailnet', canWrite: true, canAddDevice: true, name: 'Parent', role: 'parent' });
    assert.equal((await call('GET', '/api/me', kid)).json().canWrite, false);
    assert.equal((await call('GET', '/api/me', kid)).json().canAddDevice, true, 'anyone can add their own computer');
    const added = await call('POST', '/api/notes', parent, { text: 'Tech visit booked' });
    assert.equal(added.status, 201);
    assert.equal(added.json().note.by, 'Parent');
    assert.equal((await call('POST', '/api/notes', kid, { text: 'nope' })).status, 403);
    assert.equal((await call('GET', '/api/notes', kid)).json().notes.length, 1, 'kids read notes');
    assert.equal((await call('PUT', '/api/settings', parent, { values: { downSilenceS: 60 } })).status, 200);
    assert.equal((await call('PUT', '/api/settings', parent, { values: { downSilenceS: 1 } })).status, 400);
    assert.equal((await call('PUT', '/api/settings', kid, { values: { downSilenceS: 45 } })).status, 403);
    assert.equal((await call('GET', '/api/settings', kid)).json().tunables.find((t) => t.key === 'downSilenceS').value, 60);
    assert.equal((await call('DELETE', `/api/notes/${added.json().note.id}`, parent)).status, 200);
    assert.equal((await call('POST', '/api/notes', { ...parent, 'content-type': 'text/plain' }, { text: 'x' })).status, 403, 'JSON only (the guard)');
  });
});

test('re-saving with the saved pin never re-checks it; "automatic" is remembered as a choice', () => {
  const file = path.join(tmp(), 'settings.json');
  const settings = createSettings({ file, defaults: DEFAULT_SETTINGS, statusDefaults: STATUS_DEFAULTS });
  assert.equal(settings.pinChosen(), false);
  settings.update({ firstHopPin: '198.51.100.9' }, { pinAllowed: () => true });
  // The route moved: the pinned hop no longer answers, yet a threshold change with the same pin still saves.
  assert.deepEqual(settings.update({ values: { lateMs: 3000 }, firstHopPin: '198.51.100.9' }, { pinAllowed: () => false }).changed, { lateMs: [2000, 3000] });
  assert.deepEqual(settings.update({ firstHopPin: null }).changed, { firstHopPin: ['198.51.100.9', null] });
  const again = createSettings({ file, defaults: DEFAULT_SETTINGS, statusDefaults: STATUS_DEFAULTS });
  assert.equal(again.firstHopPin(), null);
  assert.equal(again.pinChosen(), true, 'automatic was chosen, so FIRST_HOP_PIN no longer applies');
});

test('reload reads a file a restore replaced', () => {
  const dir = tmp();
  const notes = createNotes({ file: path.join(dir, 'notes.json') });
  notes.add({ text: 'before the restore' });
  fs.writeFileSync(path.join(dir, 'notes.json'), JSON.stringify({ notes: [{ id: 'abcdefabcdef', at: T, text: 'from the backup' }] }));
  notes.reload();
  assert.deepEqual(notes.list().map((n) => n.text), ['from the backup']);
  const settingsFile = path.join(dir, 'settings.json');
  const settings = createSettings({ file: settingsFile, defaults: DEFAULT_SETTINGS, statusDefaults: STATUS_DEFAULTS });
  fs.writeFileSync(settingsFile, JSON.stringify({ values: { lateMs: 4000, bogus: 1, downSilenceS: 5 }, firstHopPin: 'not-an-ip', pinChosen: true }));
  settings.reload();
  assert.equal(settings.classify().lateMs, 4000);
  assert.deepEqual(settings.status(), {}, 'an out-of-range value is dropped');
  assert.equal(settings.firstHopPin(), null);
});

test('a token with a different byte length is refused, not a crash; 413 and 415 reach the client', async () => {
  const prior = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = 'abcdefghijklmnop';
  try {
    await withServer({ writes: writesFor(tmp()) }, async (call) => {
      // Same string length, different byte length.
      const odd = await new Promise((resolve, reject) => {
        const req = http.request(`${call.base}/api/notes`, { method: 'POST', headers: { ...JSON_HEADERS, 'x-admin-token': Buffer.from('\u00e9bcdefghijklmno', 'latin1').toString('latin1') } }, (res) => { res.resume(); resolve(res.statusCode); });
        req.on('error', reject);
        req.end('{"text":"x"}');
      });
      assert.equal(odd, 403);
      const admin = { ...JSON_HEADERS, 'x-admin-token': 'abcdefghijklmnop' };
      assert.equal((await call('POST', '/api/notes', admin, { text: 'x'.repeat(9000) })).status, 413);
      assert.equal((await call('POST', '/api/notes', { ...admin, 'content-type': 'text/plain' }, { text: 'x' })).status, 415);
      assert.equal((await call('GET', '/api/health')).status, 200, 'still serving');
    });
    await withServer({ writes: writesFor(tmp()), state: { restoring: true } }, async (call) => {
      assert.equal((await call('POST', '/api/notes', { ...JSON_HEADERS, 'x-admin-token': 'abcdefghijklmnop' }, { text: 'x' })).status, 503, 'no writes while restoring');
    });
    process.env.ADMIN_TOKEN = 'short';
    await withServer({ writes: writesFor(tmp()) }, async (call) => {
      assert.equal((await call('POST', '/api/notes', { ...JSON_HEADERS, 'x-admin-token': 'short' }, { text: 'x' })).status, 403, 'a token under 16 characters is no token');
    });
  } finally {
    if (prior === undefined) delete process.env.ADMIN_TOKEN; else process.env.ADMIN_TOKEN = prior;
  }
});
