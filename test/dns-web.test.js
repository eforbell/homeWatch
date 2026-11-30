'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const dgram = require('dgram');
const http = require('http');

const { createDnsProbe, createWebProbe, egressFrom, fetchOnce, resolveOnce } = require('../lib/dns-web');

// A one-question DNS server on localhost: answers every A query with 192.0.2.10, or never answers.
async function fakeDns({ silent = false } = {}) {
  const socket = dgram.createSocket('udp4');
  socket.on('message', (msg, rinfo) => {
    if (silent) return;
    let end = 12;
    while (msg[end] !== 0) end += msg[end] + 1;
    const question = msg.subarray(12, end + 5);
    const header = Buffer.from([msg[0], msg[1], 0x81, 0x80, 0, 1, 0, 1, 0, 0, 0, 0]);
    const answer = Buffer.from([0xc0, 0x0c, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, 192, 0, 2, 10]);
    socket.send(Buffer.concat([header, question, answer]), rinfo.port, rinfo.address);
  });
  await new Promise((resolve) => socket.bind(0, '127.0.0.1', resolve));
  return { server: `127.0.0.1:${socket.address().port}`, close: () => socket.close() };
}

test('a DNS lookup that is answered succeeds; one that never is fails within its total deadline', async () => {
  const good = await fakeDns();
  const silent = await fakeDns({ silent: true });
  try {
    const ok = await resolveOnce(good.server, 'one.one.one.one', 2000);
    assert.equal(ok.ok, true);
    const started = Date.now();
    const timedOut = await resolveOnce(silent.server, 'one.one.one.one', 500);
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.code, 'ETIMEOUT');
    assert.ok(Date.now() - started < 1500, 'the deadline is total, not per retry');
  } finally {
    good.close();
    silent.close();
  }
});

test('a DNS round: one attempt per resolver, the router\'s resolver at the gateway, names alternating', async () => {
  const records = [];
  const asked = [];
  const probe = createDnsProbe({
    routerAddress: '192.168.1.1',
    now: () => 1000,
    record: (r) => records.push(r),
    resolve: async (server, name) => { asked.push(`${server} ${name}`); return server === '8.8.8.8' ? { ok: false, ms: 2000, code: 'ETIMEOUT' } : { ok: true, ms: 12 }; },
  });
  await probe.runRound();
  await probe.runRound();
  assert.deepEqual(asked, ['192.168.1.1 one.one.one.one', '1.1.1.1 one.one.one.one', '8.8.8.8 one.one.one.one',
    '192.168.1.1 dns.google', '1.1.1.1 dns.google', '8.8.8.8 dns.google']);
  assert.deepEqual(records.slice(0, 3).map((r) => [r.type, r.probe, r.resolver, r.ok, r.step ?? null]),
    [['attempt', 'dns', 'router', true, null], ['attempt', 'dns', '1.1.1.1', true, null], ['attempt', 'dns', '8.8.8.8', false, 'dns']]);
  assert.equal(new Set(records.slice(0, 3).map((r) => r.round)).size, 1, 'one round id per round');
  // No gateway known: the router's resolver is left out rather than guessed.
  const none = createDnsProbe({ resolve: async () => ({ ok: true, ms: 1 }), record: () => {} });
  assert.equal((await none.runRound()).length, 2);
});

test('a web request: the expected status succeeds; others fail at the step they reached', async () => {
  const server = http.createServer((req, res) => {
    if (req.url === '/204') { res.writeHead(204); res.end(); }
    else if (req.url === '/500') { res.writeHead(500); res.end('no'); }
    else if (req.url === '/big') { res.writeHead(200); res.end('x'.repeat(10000)); }
    else if (req.url === '/wide') { res.writeHead(200); res.end('€'.repeat(2000)); } // 2000 characters, 6000 bytes
    else if (req.url === '/hang') { /* never answers */ }
    else { res.writeHead(200); res.end('fl=1\nip=203.0.113.7\nts=1\n'); }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetchOnce(`${base}/204`, { expect: [204] })).ok, true);
    const trace = await fetchOnce(`${base}/trace`, { expect: [200] });
    assert.equal(egressFrom(trace.body), '203.0.113.7');
    assert.deepEqual(pick(await fetchOnce(`${base}/500`, { expect: [200] })), { ok: false, step: 'http', code: 'HTTP_500' });
    assert.deepEqual(pick(await fetchOnce(`${base}/big`, { expect: [200] })), { ok: false, step: 'http', code: 'EBODYTOOLARGE' });
    assert.deepEqual(pick(await fetchOnce(`${base}/wide`, { expect: [200] })), { ok: false, step: 'http', code: 'EBODYTOOLARGE' }, 'the cap is in bytes');
    assert.deepEqual(pick(await fetchOnce(`${base}/hang`, { expect: [200], timeoutMs: 300 })), { ok: false, step: 'http', code: 'ETIMEOUT' });
  } finally {
    server.close();
    server.closeAllConnections?.();
  }
  const refused = await fetchOnce(`${base}/204`, { expect: [204] });
  assert.deepEqual([refused.ok, refused.step], [false, 'connect']);
  const named = await fetchOnce('http://home-watch-test.invalid/', { expect: [200], timeoutMs: 3000 });
  assert.deepEqual([named.ok, named.step], [false, 'dns'], 'a name that doesn\'t resolve fails at dns');
});

function pick(r) { return { ok: r.ok, step: r.step, code: r.code }; }

test('the web probe records each endpoint and the egress address only when it changes', async () => {
  const records = [];
  let ip = '203.0.113.7';
  const probe = createWebProbe({
    now: () => 1000,
    record: (r) => records.push(r),
    fetch: async (url) => (url.includes('trace') ? { ok: true, ms: 30, status: 200, body: `ip=${ip}\n` } : { ok: false, ms: 5000, step: 'tls', code: 'ETIMEOUT' }),
  });
  await probe.runRound();
  await probe.runRound();
  ip = '203.0.113.8';
  await probe.runRound();
  const attempts = records.filter((r) => r.type === 'attempt');
  assert.equal(attempts.length, 6);
  assert.deepEqual(attempts.slice(0, 2).map((r) => [r.endpoint, r.ok, r.step ?? null]), [['cloudflare', true, null], ['google', false, 'tls']]);
  assert.deepEqual(records.filter((r) => r.type === 'egress').map((r) => [r.ip, r.previous]), [['203.0.113.7', null], ['203.0.113.8', '203.0.113.7']]);
});

test('after a restart, the egress address last recorded is not a change', async () => {
  const records = [];
  const probe = createWebProbe({
    initialEgress: '203.0.113.7',
    record: (r) => records.push(r),
    fetch: async () => ({ ok: true, ms: 1, status: 200, body: 'ip=203.0.113.7\n' }),
  });
  await probe.runRound();
  assert.equal(records.filter((r) => r.type === 'egress').length, 0);
});
