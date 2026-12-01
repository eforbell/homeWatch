'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { createSuiteIdentity } = require('../lib/suite-identity');
const { CODE_TTL_S, createTopology, normalizeFingerprint, normalizeMac } = require('../lib/topology');
const { createServer } = require('../server');

const made = [];
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-topo-')); made.push(d); return d; };
const T = 1_800_000_000;
// Documentation-range and private placeholders only.
const HOME = { router: '192.168.1.1', mac: '2:0:5e:10:0:1', subnet: '192.168.1.0/24' };

function make(dir = tmp(), clock = { t: T }) {
  const topo = createTopology({ file: path.join(dir, 'topology.json'), credentialsFile: path.join(dir, 'devices.json'), now: () => clock.t });
  return { topo, dir, clock };
}

test('normalizeMac pads macOS and Windows spellings', () => {
  assert.equal(normalizeMac('2:0:5e:10:0:1'), '02:00:5e:10:00:01');
  assert.equal(normalizeMac('02-00-5E-10-00-01'), '02:00:5e:10:00:01');
  assert.equal(normalizeMac('02:00:5e:10:00'), null);
  assert.equal(normalizeMac('zz:00:5e:10:00:01'), null);
});

test('layout: rooms and access points get stable ids; renames keep them; revisions guard concurrent edits', () => {
  const { topo } = make();
  const r0 = topo.describe().revision;
  const first = topo.update({ revision: r0, rooms: [{ name: 'Main floor' }, { name: 'Upstairs' }],
    accessPoints: [{ name: 'Router', roomIndex: 0, channels: [{ channel: 149, band: '5' }] }, { name: 'Hallway mesh', roomIndex: 1, bssids: ['2:0:5e:10:0:2'] }] });
  assert.ifError(first.error);
  const [main, up] = first.topology.rooms;
  assert.equal(first.topology.accessPoints[0].roomId, main.id);
  assert.deepEqual(first.topology.accessPoints[1].bssids, ['02:00:5e:10:00:02']);
  assert.equal(topo.update({ revision: r0, rooms: [] }).code, 'stale', 'a second editor with an old revision is told to reload');
  const renamed = topo.update({ revision: first.topology.revision, rooms: [{ id: main.id, name: 'Living room' }, { id: up.id, name: 'Upstairs' }],
    accessPoints: first.topology.accessPoints.map((a) => ({ ...a })) });
  assert.equal(renamed.topology.rooms[0].id, main.id, 'a rename keeps the id (and so the history)');
  assert.equal(renamed.topology.rooms[0].name, 'Living room');
  // Readers see names only; parents see radio ids, channels and the fingerprint.
  assert.equal('bssids' in topo.describe().accessPoints[1], false);
  assert.equal('fingerprint' in topo.describe(), false);
  assert.deepEqual(topo.describe({ full: true }).accessPoints[1].bssids, ['02:00:5e:10:00:02']);
});

test('layout: validation', () => {
  const { topo } = make();
  assert.match(topo.update(null).error, /object/);
  assert.match(topo.createCode(null).error, /object/);
  assert.equal(topo.enroll(null).code, 'bad_request');
  assert.match(topo.update({ revision: '0', rooms: [{ name: 'Den\u202e' }] }).error, /needs a name/, 'no bidi overrides');
  assert.match(topo.update({ revision: '0', rooms: [{ name: 'Den' }], accessPoints: [{ name: 'AP', channels: [{ channel: 149, band: '2.4' }] }] }).error, /band/);
  assert.match(topo.update({ revision: '0', rooms: [{ name: ' ' }] }).error, /needs a name/);
  assert.match(topo.update({ revision: '0', rooms: [{ name: 'Den' }, { name: 'den' }] }).error, /same name/);
  assert.match(topo.update({ revision: '0', rooms: [{ id: 'abcdefabcdef', name: 'Den' }] }).error, /unknown or repeated room id/);
  assert.match(topo.update({ revision: '0', rooms: [{ name: 'Den' }], accessPoints: [{ name: 'AP', roomIndex: 3 }] }).error, /room isn't in the list/);
  assert.match(topo.update({ revision: '0', rooms: [{ name: 'Den' }], accessPoints: [{ name: 'AP', bssids: ['nope'] }] }).error, /radio ids/);
  assert.match(topo.update({ revision: '0', rooms: [{ name: 'Den' }], accessPoints: [{ name: 'AP', channels: [{ channel: 149, band: '7' }] }] }).error, /band/);
  assert.match(topo.update({ revision: '0', rooms: [{ name: 'Den' }], accessPoints: [{ name: 'A', bssids: ['2:0:5e:10:0:2'] }, { name: 'B', bssids: ['02:00:5e:10:00:02'] }] }).error, /two access points/);
  assert.equal(topo.describe().revision, '0', 'nothing saved on a refusal');
});

test('enrollment: a code works once, for 15 minutes; the first device sets the fingerprint, later ones must match', () => {
  const { topo, clock } = make();
  const { topology: { rooms: [den] } } = topo.update({ revision: '0', rooms: [{ name: 'Den' }] });
  assert.match(topo.createCode({ kind: 'room', platform: 'macos' }).error, /needs a name/);
  assert.match(topo.createCode({ kind: 'printer', name: 'x', platform: 'macos' }).error, /kind/);
  const { code, expiresAt } = topo.createCode({ kind: 'room', name: 'Mac mini', platform: 'macos', homeRoomId: den.id });
  assert.match(code, /^[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
  assert.equal(expiresAt, T + CODE_TTL_S);
  assert.equal(topo.enroll({ code }).code, 'bad_fingerprint', 'a room probe must say what network it sees');
  const mini = topo.enroll({ code: code.toLowerCase().replace('-', ' '), fingerprint: HOME });
  assert.ifError(mini.error);
  assert.match(mini.token, /^hwp_/);
  assert.equal(topo.enroll({ code, fingerprint: HOME }).code, 'bad_code', 'once only');
  assert.deepEqual(topo.authenticate(mini.token), { id: mini.id, kind: 'room' });
  assert.equal(topo.describe({ full: true }).fingerprint.mac, '02:00:5e:10:00:01');
  const device = topo.describe().devices.find((d) => d.id === mini.id);
  assert.equal(device.status, 'active');
  assert.equal(device.homeRoomId, den.id);

  const other = topo.createCode({ kind: 'room', name: 'MacBook Air', platform: 'macos' });
  assert.equal(topo.enroll({ code: other.code, fingerprint: { ...HOME, mac: '02:00:5e:99:99:99' } }).code, 'not_home');
  clock.t += CODE_TTL_S + 1;
  assert.equal(topo.enroll({ code: other.code, fingerprint: HOME }).code, 'bad_code', 'expired');
  // A second monitor needs no fingerprint.
  const mon = topo.createCode({ kind: 'monitor', name: 'erebor', platform: 'home-watch' });
  assert.equal(topo.enroll({ code: mon.code }).kind, 'monitor');
});

test('tokens: unknown, malformed and revoked ones are refused; removal keeps the row', () => {
  const { topo } = make();
  topo.update({ revision: '0', rooms: [{ name: 'Den' }] });
  const { token, id } = topo.enroll({ code: topo.createCode({ kind: 'room', name: 'Mac mini', platform: 'macos' }).code, fingerprint: HOME });
  assert.equal(topo.authenticate('hwp_' + 'A'.repeat(43)), null);
  assert.equal(topo.authenticate('nope'), null);
  assert.equal(topo.remove(id).removed, id);
  assert.equal(topo.authenticate(token), null, 'revoked at once');
  assert.equal(topo.describe().devices[0].status, 'removed');
  assert.match(topo.remove('abcdefabcdef').error, /No such device/);
});

test('restore: devices.json wins; enrolled-since devices get a placeholder; removed-since stay revoked; a new machine re-enrolls', () => {
  const { topo, dir } = make();
  topo.update({ revision: '0', rooms: [{ name: 'Den' }] });
  const a = topo.enroll({ code: topo.createCode({ kind: 'room', name: 'Mac mini', platform: 'macos' }).code, fingerprint: HOME });
  const b = topo.enroll({ code: topo.createCode({ kind: 'room', name: 'MacBook Air', platform: 'macos' }).code, fingerprint: HOME });
  const backup = fs.readFileSync(path.join(dir, 'topology.json'));
  // After the backup: a removed, a third device enrolled.
  topo.remove(a.id);
  const c = topo.enroll({ code: topo.createCode({ kind: 'monitor', name: 'erebor', platform: 'home-watch' }).code });
  const pending = topo.createCode({ kind: 'room', name: 'Spare', platform: 'linux' });

  // An older backup restored in place: topology.json goes back, devices.json stays.
  fs.writeFileSync(path.join(dir, 'topology.json'), backup);
  topo.reload();
  const rows = Object.fromEntries(topo.describe().devices.map((d) => [d.id, d]));
  assert.equal(rows[a.id].status, 'removed', 'removed since the backup: still revoked');
  assert.equal(topo.authenticate(a.token), null);
  assert.equal(rows[b.id].status, 'active');
  assert.equal(rows[c.id].name, 'Restored device', 'enrolled since the backup: a placeholder');
  assert.equal(rows[c.id].kind, 'monitor', 'its kind comes from the credential');
  assert.equal(rows[c.id].restored, true);
  assert.deepEqual(topo.authenticate(c.token), { id: c.id, kind: 'monitor' });
  assert.equal(topo.enroll({ code: pending.code, fingerprint: HOME }).code, 'bad_code', 'outstanding codes are discarded');

  // A new machine: the backup's topology, no devices.json.
  const fresh = tmp();
  fs.writeFileSync(path.join(fresh, 'topology.json'), backup);
  const { topo: other } = make(fresh);
  assert.deepEqual(other.describe().devices.map((d) => d.status), ['needs_enrollment', 'needs_enrollment']);
  assert.equal(other.authenticate(b.token), null);
});

// The routes, behind the real gate.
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

test('routes: everyone reads the layout and can add a room probe; only a parent edits it, adds a monitor and removes devices', async () => {
  const ORIGIN = 'https://smith-home.example-tailnet.ts.net';
  const env = { SOVEREIGN_AUTH_MODE: 'tailnet', SOVEREIGN_LISTEN: 'unix:/run/sovereign-apps/home-watch/app.sock', SOVEREIGN_HOMEBASE_UID: '998', APP_PUBLIC_URL: `${ORIGIN}/watch/` };
  const members = [{ userId: 'u-p', memberId: 'm_p', login: 'p@example.com', name: 'Parent' }, { userId: 'u-k', memberId: 'm_k', login: 'k@example.com', name: 'Kid', role: 'kid' }]
    .map((m) => ({ status: 'active', epoch: 1, apps: ['home-watch'], role: 'parent', ...m }));
  const reader = { current: () => ({ ok: true, snapshot: { members, byUserId: new Map(members.map((m) => [m.userId, m])) } }) };
  const json = { 'content-type': 'application/json', origin: ORIGIN };
  const parent = { 'x-sovereign-user-id': 'u-p', 'x-sovereign-login': 'p@example.com', ...json };
  const kid = { 'x-sovereign-user-id': 'u-k', 'x-sovereign-login': 'k@example.com', ...json };
  const { topo } = make();
  const writes = {
    topology: ({ full }) => topo.describe({ full }),
    updateTopology: async (body) => topo.update(body),
    deviceCode: async (body, who) => topo.createCode(body, who),
    removeDevice: async (id) => topo.remove(id),
  };
  const server = createServer({ probe: { health: () => ({ alive: true }) }, suite: createSuiteIdentity(env, { reader }), writes });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const call = (...args) => send(`http://127.0.0.1:${server.address().port}`, ...args);
  try {
    const layout = { revision: '0', rooms: [{ name: 'Main floor' }], accessPoints: [{ name: 'Router', roomIndex: 0, bssids: ['2:0:5e:10:0:2'] }] };
    assert.equal((await call('PUT', '/api/topology', kid, layout)).status, 403);
    const saved = await call('PUT', '/api/topology', parent, layout);
    assert.equal(saved.status, 200);
    assert.equal((await call('PUT', '/api/topology', parent, layout)).status, 409, 'stale revision');
    const forKid = (await call('GET', '/api/topology', kid)).json();
    assert.equal(forKid.rooms[0].name, 'Main floor');
    assert.equal('bssids' in forKid.accessPoints[0], false, 'kids see names, not radio ids');
    assert.deepEqual((await call('GET', '/api/topology', parent)).json().accessPoints[0].bssids, ['02:00:5e:10:00:02']);

    // A parent's probe first: it sets the home network (a member's code never does).
    const made = await call('POST', '/api/devices/code', parent, { kind: 'room', name: 'Mac mini', platform: 'macos' });
    assert.equal(made.status, 201);
    const { id } = topo.enroll({ code: made.json().code, fingerprint: HOME });

    // A kid can add their own computer as a room probe, but not a second monitor, and can't remove anything.
    const kidCode = await call('POST', '/api/devices/code', kid, { kind: 'room', name: "Sam's Mac", platform: 'macos', homeRoomId: saved.json().topology.rooms[0].id });
    assert.equal(kidCode.status, 201);
    const sams = topo.enroll({ code: kidCode.json().code, fingerprint: HOME });
    assert.equal(topo.describe().devices.find((d) => d.id === sams.id).name, "Sam's Mac");
    assert.equal((await call('GET', '/api/me', kid)).json().canAddDevice, true, 'anyone can add their own computer');
    assert.equal(topo.describe({ full: true }).devices.find((d) => d.id === sams.id).addedBy, 'Kid');
    assert.equal('addedBy' in topo.describe().devices[0], false, 'who added it is for parents');
    const room = { kind: 'room', name: 'x', platform: 'macos' };
    assert.equal((await call('POST', '/api/devices/code', { ...kid, origin: 'https://evil.example' }, room)).status, 403, 'own origin only, for kids too');
    assert.equal((await call('PUT', '/api/devices/code', kid, room)).status, 403, 'POST only');
    assert.equal((await call('POST', '/api/devices/code/', kid, room)).status, 403, 'that exact path only');
    for (const body of [null, [], { kind: 'Room', name: 'x', platform: 'macos' }]) {
      assert.equal((await call('POST', '/api/devices/code', kid, body)).status, 403, JSON.stringify(body));
    }
    // Two codes waiting at a time per member; a parent isn't capped.
    assert.equal((await call('POST', '/api/devices/code', kid, room)).status, 201);
    assert.equal((await call('POST', '/api/devices/code', kid, room)).status, 201);
    assert.match((await call('POST', '/api/devices/code', kid, room)).json().error, /2 codes waiting/);
    const monitor = await call('POST', '/api/devices/code', kid, { kind: 'monitor', name: 'x', platform: 'linux' });
    assert.equal(monitor.status, 403);
    assert.equal(monitor.json().code, 'parent_only');
    assert.equal((await call('POST', '/api/devices/code', kid, {})).status, 403, 'no kind, no code');
    assert.equal((await call('DELETE', `/api/devices/${sams.id}`, kid)).status, 403);
    assert.equal((await call('DELETE', `/api/devices/${id}`, kid)).status, 403);
    assert.equal((await call('DELETE', `/api/devices/${id}`, parent)).status, 200);
    assert.equal((await call('DELETE', '/api/devices/abcdefabcdef', parent)).status, 404);
    assert.equal((await call('POST', '/api/devices/code', { ...parent, origin: 'https://evil.example' }, { kind: 'room', name: 'x', platform: 'macos' })).status, 403, 'own origin only');
  } finally {
    server.close();
  }
});

test('layout: repeated ids are refused; fields left out keep their values', () => {
  const { topo } = make();
  const { topology: t } = topo.update({ revision: '0', rooms: [{ name: 'Den' }, { name: 'Office' }],
    accessPoints: [{ name: 'Router', roomIndex: 0, bssids: ['2:0:5e:10:0:2'], channels: [{ channel: 149, band: '5' }, { channel: 149, band: '5' }] }] });
  assert.deepEqual(t.accessPoints[0].channels, [{ channel: 149, band: '5' }], 'duplicate channels kept once');
  const [den, office] = t.rooms;
  assert.match(topo.update({ revision: t.revision, rooms: [den, { ...office, id: den.id }] }).error, /repeated room id/);
  // Rooms only: access points keep everything; an access point sent without radio ids or channels keeps them.
  const r1 = topo.update({ revision: t.revision, rooms: [den, office] }).topology;
  assert.deepEqual(r1.accessPoints[0].bssids, ['02:00:5e:10:00:02']);
  const r2 = topo.update({ revision: r1.revision, rooms: [den, office], accessPoints: [{ id: t.accessPoints[0].id, name: 'Main router' }] }).topology;
  assert.equal(r2.accessPoints[0].name, 'Main router');
  assert.deepEqual(r2.accessPoints[0].bssids, ['02:00:5e:10:00:02']);
  assert.equal(r2.accessPoints[0].roomId, den.id, 'its room is kept too');
  assert.match(topo.update({ revision: r2.revision, rooms: [den, office], accessPoints: [{ id: t.accessPoints[0].id, name: 'A' }, { id: t.accessPoints[0].id, name: 'B' }] }).error, /repeated access point id/);
});

test('a failed save changes nothing, and a retried removal really revokes', () => {
  const { topo, dir } = make();
  topo.update({ revision: '0', rooms: [{ name: 'Den' }] });
  const { token, id } = topo.enroll({ code: topo.createCode({ kind: 'room', name: 'Mac mini', platform: 'macos' }).code, fingerprint: HOME });
  const before = topo.describe().revision;
  // Make the directory unwritable: the temp-file-and-rename save throws.
  fs.chmodSync(dir, 0o500);
  try {
    assert.throws(() => topo.remove(id));
    assert.throws(() => topo.update({ revision: before, rooms: [{ name: 'Office' }] }));
  } finally { fs.chmodSync(dir, 0o700); }
  assert.deepEqual(topo.authenticate(token), { id, kind: 'room' }, 'not revoked in memory either');
  assert.equal(topo.describe().revision, before);
  assert.equal(topo.describe().rooms[0].name, 'Den');
  assert.equal(topo.remove(id).removed, id);
  const { topo: again } = make(dir);
  assert.equal(again.authenticate(token), null, 'the retry reached disk');
});

test('fingerprint: a parent replaces or clears it; codes for a deleted room enroll with no room', () => {
  const { topo } = make();
  const { topology: t } = topo.update({ revision: '0', rooms: [{ name: 'Den' }] });
  const code = topo.createCode({ kind: 'room', name: 'Mac mini', platform: 'macos', homeRoomId: t.rooms[0].id });
  const after = topo.update({ revision: t.revision, rooms: [{ name: 'Office' }] }).topology;
  const mini = topo.enroll({ code: code.code, fingerprint: { ...HOME, router: ' 192.168.1.1 ' } });
  assert.equal(topo.describe().devices.find((d) => d.id === mini.id).homeRoomId, null, 'the room went while the code waited');
  assert.equal(topo.describe({ full: true }).fingerprint.router, '192.168.1.1', 'normalized');
  const NEW = { ...HOME, mac: '02:00:5e:10:00:99' };
  const rev = topo.describe().revision;
  assert.notEqual(rev, after.revision);
  assert.match(topo.setFingerprint({ revision: rev, fingerprint: { router: 'x' } }).error, /fingerprint is/);
  assert.equal(topo.setFingerprint({ revision: 'old', fingerprint: NEW }).code, 'stale');
  assert.equal(topo.setFingerprint({ revision: rev, fingerprint: NEW }).fingerprint.mac, '02:00:5e:10:00:99');
  const air = topo.createCode({ kind: 'room', name: 'MacBook Air', platform: 'macos' });
  assert.equal(topo.enroll({ code: air.code, fingerprint: HOME }).code, 'not_home');
  topo.setFingerprint({ revision: topo.describe().revision, fingerprint: null });
  assert.ifError(topo.enroll({ code: air.code, fingerprint: HOME }).error, 'cleared: the next probe sets it');
});

test('restore: a device enrolled and removed since the backup gets a removed placeholder; kind comes from devices.json', () => {
  const { topo, dir } = make();
  topo.update({ revision: '0', rooms: [{ name: 'Den' }] });
  const snapshot = fs.readFileSync(path.join(dir, 'topology.json'));
  const gone = topo.enroll({ code: topo.createCode({ kind: 'monitor', name: 'erebor', platform: 'home-watch' }).code });
  topo.remove(gone.id);
  fs.writeFileSync(path.join(dir, 'topology.json'), snapshot);
  topo.reload();
  const row = topo.describe().devices.find((d) => d.id === gone.id);
  assert.equal(row.status, 'removed');
  assert.equal(row.kind, 'monitor');
});

test('an unreadable devices.json refuses to start rather than being overwritten', () => {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'devices.json'), '{"credentials": [');
  assert.throws(() => make(dir), /not valid JSON/);
  assert.equal(fs.readFileSync(path.join(dir, 'devices.json'), 'utf8'), '{"credentials": [', 'left alone');
});

test('local mode: read-only without ADMIN_TOKEN; with it, the full layout and the writes', async () => {
  const prior = process.env.ADMIN_TOKEN;
  const { topo } = make();
  const writes = {
    topology: ({ full }) => topo.describe({ full }),
    updateTopology: async (body) => topo.update(body),
    setFingerprint: async (body) => topo.setFingerprint(body),
    deviceCode: async (body, who) => topo.createCode(body, who),
    removeDevice: async (id) => topo.remove(id),
  };
  const run = async (fn) => {
    const server = createServer({ probe: { health: () => ({ alive: true }) }, writes });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try { await fn((...args) => send(`http://127.0.0.1:${server.address().port}`, ...args)); } finally { server.close(); }
  };
  const json = { 'content-type': 'application/json' };
  try {
    delete process.env.ADMIN_TOKEN;
    await run(async (call) => {
      assert.equal((await call('PUT', '/api/topology', json, { revision: '0', rooms: [{ name: 'Den' }] })).status, 403);
      assert.equal('fingerprint' in (await call('GET', '/api/topology')).json(), false);
    });
    process.env.ADMIN_TOKEN = 'a-long-local-token';
    const admin = { ...json, 'x-admin-token': 'a-long-local-token' };
    await run(async (call) => {
      assert.equal((await call('PUT', '/api/topology', admin, { revision: '0', rooms: [{ name: 'Den' }], accessPoints: [{ name: 'AP', bssids: ['2:0:5e:10:0:2'] }] })).status, 200);
      assert.deepEqual((await call('GET', '/api/topology', { 'x-admin-token': 'a-long-local-token' })).json().accessPoints[0].bssids, ['02:00:5e:10:00:02'], 'the admin reads what it writes');
      assert.equal('bssids' in (await call('GET', '/api/topology')).json().accessPoints[0], false);
      assert.equal((await call('POST', '/api/devices/code', admin, { kind: 'room', name: 'Mac mini', platform: 'macos' })).status, 201);
      assert.equal((await call('PUT', '/api/topology', admin, null)).status, 400, 'a non-object body is a 400, not a 500');
    });
  } finally {
    if (prior === undefined) delete process.env.ADMIN_TOKEN; else process.env.ADMIN_TOKEN = prior;
  }
});

test('fingerprint subnets compare as networks; a router outside its subnet is refused; tabs in names collapse', () => {
  assert.deepEqual(normalizeFingerprint({ router: '192.168.1.1', mac: '2:0:5e:10:0:1', subnet: '192.168.1.77/24' }),
    { router: '192.168.1.1', mac: '02:00:5e:10:00:01', subnet: '192.168.1.0/24' });
  assert.equal(normalizeFingerprint({ router: '10.0.0.1', mac: '2:0:5e:10:0:1', subnet: '192.168.1.0/24' }), null);
  const { topo } = make();
  assert.equal(topo.update({ revision: '0', rooms: [{ name: 'Main\tfloor' }] }).topology.rooms[0].name, 'Main floor');
  assert.match(topo.update({ revision: topo.describe().revision, rooms: [{ name: 'Den​' }] }).error, /needs a name/, 'no zero-width characters');
});

test("a member's code can't set the home network; a parent's can, and then the member's works", () => {
  const { topo } = make();
  const kids = topo.createCode({ kind: 'room', name: "Sam's Mac", platform: 'macos' }, { by: 'Sam', member: 'm_k' });
  assert.equal(topo.enroll({ code: kids.code, fingerprint: HOME }).code, 'needs_home');
  assert.equal(topo.createCode({ kind: 'monitor', name: 'x', platform: 'home-watch' }, { member: 'm_k' }).code, 'parent_only');
  topo.enroll({ code: topo.createCode({ kind: 'room', name: 'Mac mini', platform: 'macos' }, { by: 'Parent' }).code, fingerprint: HOME });
  const { id } = topo.enroll({ code: kids.code, fingerprint: HOME });
  assert.equal(topo.describe({ full: true }).devices.find((d) => d.id === id).addedBy, 'Sam', 'the same code works once the home is set');
});
