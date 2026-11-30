'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const { createSuiteIdentity } = require('../lib/suite-identity');
const { createServer } = require('../server');

const SOCKET = '/run/sovereign-apps/home-watch/app.sock';
const ORIGIN = 'https://smith-home.example-tailnet.ts.net';
const TAILNET = { SOVEREIGN_AUTH_MODE: 'tailnet', SOVEREIGN_LISTEN: `unix:${SOCKET}`, SOVEREIGN_HOMEBASE_UID: '998', APP_PUBLIC_URL: `${ORIGIN}/watch/` };
const noSnapshot = { current: () => ({ ok: false, reason: 'missing', message: 'no snapshot' }) };

// A directory snapshot as the library hands it over: members by stable user ID.
function snapshotOf(members) {
  const list = members.map((member) => ({ status: 'active', epoch: 1, apps: ['home-watch'], role: 'parent', ...member }));
  return { current: () => ({ ok: true, snapshot: { members: list, byUserId: new Map(list.map((member) => [member.userId, member])) } }) };
}
const as = (userId, login) => ({ 'x-sovereign-user-id': userId, 'x-sovereign-login': login });
const PARENT = { userId: 'u-parent', memberId: 'm_parent', login: 'parent@example.com', name: 'Parent' };
const KID = { userId: 'u-kid', memberId: 'm_kid', login: 'kid@example.com', name: 'Kid', role: 'kid' };
const OTHER_APPS = { userId: 'u-guest', memberId: 'm_guest', login: 'guest@example.com', name: 'Guest', apps: ['remind-me'] };

const api = { status: () => ({ ready: true, status: { status: 'working' } }), history: () => ({ minutes: [] }), series: () => ({}), heatmap: () => ({}), incidents: () => ({}) };
const probe = { health: () => ({ alive: true, lastSampleAgeS: 0 }) };

// A request with exactly these headers (fetch would add its own Sec-Fetch and Origin).
function send(base, method, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`${base}${path}`, { method, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function withServer(suite, fn) {
  const server = createServer({ probe, api, suite });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    await fn((method, path, headers) => send(`http://127.0.0.1:${server.address().port}`, method, path, headers));
  } finally {
    server.close();
  }
}

test('a bad identity configuration refuses to start, never starts open', () => {
  assert.equal(createSuiteIdentity({}).mode, 'local');
  assert.throws(() => createSuiteIdentity({ ...TAILNET, SOVEREIGN_AUTH_MODE: 'on' }), /SOVEREIGN_AUTH_MODE/);
  assert.throws(() => createSuiteIdentity({ ...TAILNET, SOVEREIGN_LISTEN: undefined }, { reader: noSnapshot }));
  assert.throws(() => createSuiteIdentity({ ...TAILNET, SOVEREIGN_HOMEBASE_UID: '0' }), /SOVEREIGN_HOMEBASE_UID/);
  assert.throws(() => createSuiteIdentity({ ...TAILNET, APP_PUBLIC_URL: 'http://plain.example/watch/' }, { reader: noSnapshot }), /APP_PUBLIC_URL/);
});

test('local mode: everyone who can reach it reads, identity headers or not', async () => {
  await withServer(createSuiteIdentity({}), async (call) => {
    assert.equal((await call('GET', '/api/status')).status, 200);
    assert.equal((await call('GET', '/')).status, 200);
  });
});

test('tailnet mode: every household member with access reads, kids included; the probe and static files are open', async () => {
  await withServer(createSuiteIdentity(TAILNET, { reader: snapshotOf([PARENT, KID, OTHER_APPS]) }), async (call) => {
    assert.equal((await call('GET', '/api/health')).status, 200, 'Home Base probes without identity');
    assert.equal((await call('GET', '/app.js')).status, 200, 'assets carry no data');
    for (const headers of [as('u-parent', 'parent@example.com'), as('u-kid', 'kid@example.com')]) {
      assert.equal((await call('GET', '/api/status', headers)).status, 200);
      assert.equal((await call('GET', '/', headers)).status, 200);
    }
  });
});

test('tailnet mode refuses strangers, members without access, and a navigation straight to the API', async () => {
  await withServer(createSuiteIdentity(TAILNET, { reader: snapshotOf([PARENT, OTHER_APPS]) }), async (call) => {
    const anonymous = await call('GET', '/api/status');
    assert.equal(anonymous.status, 403);
    assert.equal(anonymous.headers['cache-control'], 'no-store');
    const page = await call('GET', '/');
    assert.equal(page.status, 403);
    assert.match(page.headers['content-type'], /text\/html/);
    assert.match(page.text, /Home Watch doesn&#39;t know you yet/);
    assert.equal((await call('GET', '/api/status', as('u-guest', 'guest@example.com'))).status, 403, 'an explicit app list without Home Watch');
    assert.equal((await call('GET', '/api/status', as('u-parent', 'someone-else@example.com'))).status, 403, 'login must match');
    const navigated = await call('GET', '/api/status', { ...as('u-parent', 'parent@example.com'), 'sec-fetch-mode': 'navigate' });
    assert.equal(navigated.status, 403);
    assert.match(navigated.text, /not_a_page/);
  });
});

test('without the directory snapshot nobody is a member, and the page says it isn\'t the asker\'s doing', async () => {
  await withServer(createSuiteIdentity(TAILNET, { reader: noSnapshot }), async (call) => {
    const res = await call('GET', '/', as('u-parent', 'parent@example.com'));
    assert.equal(res.status, 503);
    assert.match(res.text, /can&#39;t check who you are right now/);
  });
});

test('tailnet mode takes writes only as JSON from its own origin, and only from a parent', async () => {
  await withServer(createSuiteIdentity(TAILNET, { reader: snapshotOf([PARENT, KID]) }), async (call) => {
    const json = { origin: ORIGIN, 'content-type': 'application/json', 'content-length': '0' };
    assert.equal((await call('POST', '/api/notes', { ...as('u-parent', 'parent@example.com') })).status, 403, 'no origin');
    assert.equal((await call('POST', '/api/notes', { ...as('u-parent', 'parent@example.com'), origin: 'https://evil.example', 'content-type': 'application/json' })).status, 403);
    const kid = await call('POST', '/api/notes', { ...as('u-kid', 'kid@example.com'), ...json });
    assert.equal(kid.status, 403);
    assert.match(kid.text, /parent_only/);
    assert.equal((await call('POST', '/api/notes', { ...as('u-parent', 'parent@example.com'), ...json })).status, 404, 'a parent gets through the gate (no such route yet)');
  });
});

test('other spellings of an API path never get past the gate or reach a route; POST to the probe is no exception', async () => {
  await withServer(createSuiteIdentity(TAILNET, { reader: snapshotOf([PARENT]) }), async (call) => {
    for (const path of ['/API/status', '/api/status/', '/%61pi/status', '/api/%2e%2e/api/status', '//api/status']) {
      const res = await call('GET', path);
      assert.ok([403, 404].includes(res.status), `${path}: ${res.status}`);
      assert.doesNotMatch(res.text, /"ready":true/, path);
    }
    const posted = await call('POST', '/api/health');
    assert.equal(posted.status, 403, 'a POST to the probe goes through the gate (and its mutation guard)');
  });
});
