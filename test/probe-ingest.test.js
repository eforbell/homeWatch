'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { appendDurable, createProbeIngest, invalid, offsetFrom } = require('../lib/probe-ingest');
const { createTopology } = require('../lib/topology');
const { createServer, homeServerLan } = require('../server');

const made = [];
test.after(() => { for (const d of made) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-ingest-')); made.push(d); return d; };
const T = 1_800_000_000; // a minute boundary
const dayOf = (t) => new Date(t * 1000).toISOString().slice(0, 10);
const DEV = 'abcdefabcdef';
const HOME = { router: '192.168.1.1', mac: '02:00:5e:10:00:01', subnet: '192.168.1.0/24' };

// A minute as a probe sends it: 300 slots at 0.2 s, mostly answered.
function minute(t, { target = 'home-server', epoch = 1, answered = 297, timedOut = 2, missed = 1 } = {}) {
  return { t, epoch, target, scheduled: answered + timedOut + missed, answered, timedOut, missed, notMeasuring: 0,
    minRtt: 2.1, maxRtt: 94, hist: { 20: answered - 1, 33: 1 }, jitterSum: 410.5, jitterPairs: answered - 3, spikes: 0,
    lossRunMax: 1, lossRunStart: 0, lossRunEnd: 0,
    first: { slot: 0, outcome: 'answered', rttMs: 3.2 }, last: { slot: 299, outcome: 'missed' } };
}
const report = (seq, minutes, extra = {}) => ({ v: 1, seq, state: 'home', minutes, version: '0.1.0', os: 'macOS 26.7', ...extra });

function make(dir = tmp(), clock = { t: T + 90 }, opts = {}) {
  const raw = path.join(dir, 'raw');
  const live = path.join(dir, 'live');
  return { ingest: createProbeIngest({ rawDir: raw, liveDir: live, dayOf, now: () => clock.t, ...opts }), dir, clock };
}

test('validation refuses malformed batches whole', () => {
  assert.equal(invalid(report(1, [minute(T)])), null);
  assert.match(invalid({ ...report(1, []), v: 2 }), /version/);
  assert.match(invalid(report(0, [])), /sequence/);
  assert.match(invalid(report(1, [{ ...minute(T), t: T + 1 }])), /minute start/);
  assert.match(invalid(report(1, [{ ...minute(T), answered: 5 }])), /add up/);
  assert.match(invalid(report(1, [{ ...minute(T), hist: { 99: 1 } }])), /histogram/);
  assert.match(invalid(report(1, [{ ...minute(T), hist: { 20: 1 } }])), /histogram must hold/);
  assert.match(invalid(report(1, [{ ...minute(T), first: { slot: 0, outcome: 'maybe' } }])), /first or last/);
  assert.match(invalid({ ...report(1, []), state: 'elsewhere' }), /home state/);
});

test('commit, apply and read: a batch is stored once, its minutes once', () => {
  const { ingest, dir } = make();
  const r = ingest.receive({ device: DEV, body: report(1, [minute(T), minute(T, { target: 'lan-gateway' })]) });
  assert.deepEqual(r, { ack: 1, duplicate: false });
  assert.deepEqual(ingest.receive({ device: DEV, body: report(1, [minute(T), minute(T, { target: 'lan-gateway' })]) }), { ack: 1, duplicate: true }, 'a resend is acknowledged, not stored');
  assert.equal(ingest.receive({ device: DEV, body: report(1, [minute(T)]) }).code, 'seq_reused', 'the same number for other data is refused');
  assert.equal(ingest.apply(), 1);
  assert.equal(ingest.apply(), 0, 'nothing new');
  const rows = ingest.minutes({ from: T - 60, to: T + 120 });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].calibrated, false, 'no clock exchange yet');
  assert.equal(ingest.status(DEV).state, 'home');
  assert.equal(ingest.status(DEV).version, '0.1.0');
  // The log names the exact record.
  const [head, entry] = fs.readFileSync(path.join(dir, 'raw', 'probes', 'received.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.match(head.logId, /^[0-9a-f]{16}$/, 'the log names itself first');
  assert.equal(entry.batch, `${DEV}:1`);
  assert.equal(entry.file, path.join(DEV, `${dayOf(T + 90)}.ndjson`));
});

test('the 24-hour rule is decided on arrival and recorded', () => {
  const { ingest, dir } = make(tmp(), { t: T + 2 * 86400 });
  ingest.receive({ device: DEV, body: report(1, [minute(T), minute(T + 2 * 86400 - 60)]) });
  const record = JSON.parse(fs.readFileSync(path.join(dir, 'raw', 'probes', DEV, `${dayOf(T + 2 * 86400)}.ndjson`), 'utf8').trim());
  assert.deepEqual(record.decisions.admitted, [1], 'the two-day-old minute is refused');
  ingest.apply();
  assert.equal(ingest.minutes({ from: T - 86400, to: T + 3 * 86400 }).length, 1);
});

test('the clock exchange calibrates minutes of its own epoch only; a straddled or unknown exchange is ignored', () => {
  const clock = { t: T + 90 };
  const { ingest } = make(tmp(), clock);
  ingest.receive({ device: DEV, body: report(1, []) });
  const issued = ingest.issue(DEV, T + 90, T + 90.004);
  // The probe's clock runs 2 s behind the server's: it sent at (server) T+89.99 = probe T+87.99, got the reply at
  // (server) T+90.014 = probe T+88.014.
  const exchange = { t0: T + 87.99, t1: issued.t1, t2: issued.t2, t3: T + 88.014, epoch0: 1, epoch3: 1 };
  assert.ok(Math.abs(offsetFrom(exchange, issued).offsetS - 2) < 0.01);
  assert.equal(offsetFrom({ ...exchange, epoch3: 2 }, issued), null, 'a step between the two probe timestamps');
  assert.equal(offsetFrom({ ...exchange, t1: T }, issued), null, "server times that aren't the ones issued");
  clock.t = T + 150;
  ingest.receive({ device: DEV, body: report(2, [minute(T + 60, { epoch: 1 }), minute(T + 60, { epoch: 2 })], { clock: exchange }) });
  ingest.apply();
  const rows = ingest.minutes({ from: T, to: T + 200 });
  const e1 = rows.find((r) => r.epoch === 1);
  const e2 = rows.find((r) => r.epoch === 2);
  assert.equal(e1.calibrated, true);
  assert.ok(Math.abs(e1.t - (T + 62)) < 0.01, 'filed at the corrected time');
  assert.equal(e2.calibrated, false, 'another epoch stays uncalibrated');
  assert.ok(Math.abs(ingest.status(DEV).offset.offsetS - 2) < 0.01);
});

test('recovery: a crash between the raw append and the log leaves an orphan that is never read; a retry is stored', () => {
  const dir = tmp();
  const { ingest } = make(dir);
  ingest.receive({ device: DEV, body: report(1, [minute(T)]) });
  // An orphan: a raw record with no log entry (the crash), for batch 2.
  const rawFile = path.join(dir, 'raw', 'probes', DEV, `${dayOf(T + 90)}.ndjson`);
  fs.appendFileSync(rawFile, `${JSON.stringify({ batch: `${DEV}:2`, device: DEV, receivedAt: T + 90, decisions: { admitted: [0], offsets: [] }, body: report(2, [minute(T + 60, { target: 'internet' })]) })}\n`);
  // A torn half-line after it, too.
  fs.appendFileSync(rawFile, '{"batch":"tor');
  const { ingest: again } = make(dir);
  assert.equal(again.apply(), 1, 'only the logged batch');
  assert.equal(again.minutes({ from: T - 60, to: T + 200 }).some((r) => r.target === 'internet'), false, 'the orphan is ignored');
  assert.equal(again.receive({ device: DEV, body: report(2, [minute(T + 60, { target: 'internet' })]) }).duplicate, false, 'the retry commits');
  again.apply();
  assert.equal(again.minutes({ from: T - 60, to: T + 200 }).filter((r) => r.target === 'internet').length, 1);
});

test('recovery: committed but not applied is applied on start; a failed apply leaves the cursor', () => {
  const dir = tmp();
  let fail = false;
  const append = (file, line) => {
    if (fail && file.includes('probe-minutes')) throw new Error('disk full');
    return appendDurable(file, line);
  };
  const { ingest } = make(dir, { t: T + 90 }, { append });
  fail = true;
  ingest.receive({ device: DEV, body: report(1, [minute(T)]) });
  assert.throws(() => ingest.apply(), /disk full/);
  assert.equal(ingest.cursor().n, 0);
  fail = false;
  // A restart: the log is read back, and applying picks up from the cursor.
  const { ingest: again } = make(dir);
  assert.equal(again.cursor().n, 0);
  assert.equal(again.apply(), 1);
  assert.equal(again.minutes({ from: T - 60, to: T + 120 }).length, 1);
  assert.equal(again.status(DEV).state, 'home', 'live readings rebuilt from the records');
  // Applying the same entry twice (a crash after the rows, before the cursor) still reads as one row.
  fs.writeFileSync(path.join(dir, 'live', 'probe-applied.json'), '{"n":0}\n'); // a cursor from no log: starts over
  const { ingest: third } = make(dir);
  third.apply();
  assert.equal(third.minutes({ from: T - 60, to: T + 120 }).length, 1);
});

test('a damaged record is skipped, not applied, and doesn\'t block later ones', () => {
  const dir = tmp();
  const { ingest } = make(dir);
  ingest.receive({ device: DEV, body: report(1, [minute(T)]) });
  const rawFile = path.join(dir, 'raw', 'probes', DEV, `${dayOf(T + 90)}.ndjson`);
  fs.writeFileSync(rawFile, fs.readFileSync(rawFile, 'utf8').replace('"home"', '"away"'));
  const { ingest: again } = make(dir);
  again.receive({ device: DEV, body: report(2, [minute(T + 60)]) });
  assert.equal(again.apply(), 2);
  assert.deepEqual(again.minutes({ from: T - 60, to: T + 200 }).map((r) => r.t), [T + 60]);
});

test('homeServerLan finds the address on the gateway\'s subnet, or takes HOME_SERVER_LAN', () => {
  const interfaces = { lo: [{ family: 'IPv4', internal: true, address: '127.0.0.1', netmask: '255.0.0.0' }],
    eno1: [{ family: 'IPv4', internal: false, address: '192.168.1.20', netmask: '255.255.255.0' }],
    tailscale0: [{ family: 'IPv4', internal: false, address: '100.64.0.5', netmask: '255.255.255.255' }] };
  assert.equal(homeServerLan('192.168.1.1', {}, interfaces), '192.168.1.20');
  assert.equal(homeServerLan('10.0.0.1', {}, interfaces), null);
  assert.equal(homeServerLan('192.168.1.1', { HOME_SERVER_LAN: '192.168.1.30' }, interfaces), '192.168.1.30');
  assert.throws(() => homeServerLan(null, { HOME_SERVER_LAN: 'numenor' }), /IPv4/);
});

// The routes, through a real server.
function send(base, method, p, headers = {}, body) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : (typeof body === 'string' ? body : JSON.stringify(body));
    const req = http.request(`${base}${p}`, { method, headers: { ...headers, ...(data ? { 'content-length': Buffer.byteLength(data) } : {}) } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: () => JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('routes: enroll with a code, report with the token; browsers, bad tokens and restores are refused', async () => {
  const dir = tmp();
  const topo = createTopology({ file: path.join(dir, 'live', 'topology.json'), credentialsFile: path.join(dir, 'live', 'devices.json') });
  const { ingest } = make(dir, { t: Date.now() / 1000 });
  const state = { restoring: false };
  const probes = {
    authenticate: (token) => topo.authenticate(token),
    enroll: async (body) => { const r = topo.enroll(body); return r.error ? r : { ...r, settings: { v: 1 } }; },
    report: async ({ device, body, t1 }) => {
      const r = ingest.receive({ device, body, t1 });
      if (r.error) return { error: r.error, status: r.status };
      ingest.apply();
      return { ack: r.ack, duplicate: r.duplicate, clock: ingest.issue(device, t1, Date.now() / 1000) };
    },
  };
  const server = createServer({ probe: { health: () => ({ alive: true }) }, state, probes });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const call = (...args) => send(`http://127.0.0.1:${server.address().port}`, ...args);
  const json = { 'content-type': 'application/json' };
  try {
    const { code } = topo.createCode({ kind: 'room', name: 'Mac mini', platform: 'macos' });
    assert.equal((await call('POST', '/api/probe/enroll', json, { code: 'AAAA-AAAA', fingerprint: HOME })).status, 403);
    assert.equal((await call('POST', '/api/probe/enroll', { ...json, origin: 'https://evil.example' }, { code, fingerprint: HOME })).status, 403, 'browsers are refused');
    assert.equal((await call('GET', '/api/probe/enroll')).status, 405);
    const enrolled = await call('POST', '/api/probe/enroll', json, { code, fingerprint: HOME });
    assert.equal(enrolled.status, 201);
    const { token } = enrolled.json();
    const auth = { ...json, authorization: `Bearer ${token}` };
    const now = Math.floor(Date.now() / 60000) * 60;
    assert.equal((await call('POST', '/api/probe/report', json, report(1, [minute(now - 60)]))).status, 401, 'no token');
    assert.equal((await call('POST', '/api/probe/report', { ...json, authorization: 'Bearer hwp_nope' }, report(1, []))).status, 401);
    assert.equal((await call('POST', '/api/probe/report', auth, { v: 1 })).status, 400, 'malformed');
    const ok = await call('POST', '/api/probe/report', auth, report(1, [minute(now - 60)]));
    assert.equal(ok.status, 200);
    assert.equal(ok.json().ack, 1);
    assert.ok(ok.json().clock.t2 >= ok.json().clock.t1);
    assert.equal((await call('POST', '/api/probe/report', auth, report(1, [minute(now - 60)]))).json().duplicate, true);
    assert.equal((await call('POST', '/api/probe/report', { ...auth, 'content-type': 'text/plain' }, report(2, []))).status, 415);
    state.restoring = true;
    assert.equal((await call('POST', '/api/probe/report', auth, report(2, []))).status, 503);
    state.restoring = false;
    topo.remove(topo.authenticate(token).id);
    assert.equal((await call('POST', '/api/probe/report', auth, report(2, []))).status, 401, 'removed: refused at once');
    assert.equal(ingest.minutes({ from: now - 120, to: now + 60 }).length, 1);
  } finally {
    server.close();
  }
});

test('a transient read error stops applying (the cursor stays); the batch is applied once it clears', () => {
  const dir = tmp();
  const { ingest } = make(dir);
  ingest.receive({ device: DEV, body: report(1, [minute(T)]) });
  const rawFile = path.join(dir, 'raw', 'probes', DEV, `${dayOf(T + 90)}.ndjson`);
  fs.chmodSync(rawFile, 0o000);
  try { assert.throws(() => ingest.apply(), /EACCES|permission/i); } finally { fs.chmodSync(rawFile, 0o640); }
  assert.equal(ingest.cursor().n, 0, 'not skipped');
  assert.equal(ingest.apply(), 1);
  assert.equal(ingest.minutes({ from: T - 60, to: T + 120 }).length, 1);
});

test('a cursor that belongs to another log (a restored snapshot) starts over instead of skipping new batches', () => {
  const dir = tmp();
  fs.mkdirSync(path.join(dir, 'live'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'live', 'probe-applied.json'), JSON.stringify({ logId: 'elsewhere', n: 5, batch: 'x:5' }));
  const { ingest } = make(dir);
  for (let seq = 1; seq <= 3; seq += 1) ingest.receive({ device: DEV, body: report(seq, [minute(T - 60 * seq)]) });
  assert.equal(ingest.apply(), 3);
  assert.equal(ingest.minutes({ from: T - 600, to: T + 120 }).length, 3);
  assert.equal(ingest.cursor().n, 3);
});

test('offsets older than 25 hours calibrate nothing; seq reuse, wrong kind and the rate limit are refused', () => {
  const clock = { t: T + 90 };
  const { ingest } = make(tmp(), clock);
  ingest.receive({ device: DEV, body: report(1, []) });
  const issued = ingest.issue(DEV, T + 90, T + 90.004);
  ingest.receive({ device: DEV, body: report(2, [], { clock: { t0: T + 89.99, t1: issued.t1, t2: issued.t2, t3: T + 90.02, epoch0: 1, epoch3: 1 } }) });
  clock.t = T + 26 * 3600;
  ingest.receive({ device: DEV, body: report(3, [minute(Math.floor((clock.t - 120) / 60) * 60, { epoch: 1 })]) });
  ingest.apply();
  assert.equal(ingest.minutes({ from: clock.t - 600, to: clock.t }).at(-1).calibrated, false, 'a day-old offset is too old');
  assert.equal(ingest.receive({ device: DEV, body: report(3, [minute(Math.floor((clock.t - 180) / 60) * 60)]) }).code, 'seq_reused');
  assert.equal(ingest.receive({ device: DEV, kind: 'monitor', body: report(4, [minute(Math.floor((clock.t - 120) / 60) * 60)]) }).code, 'wrong_kind');
  let last;
  for (let seq = 10; seq < 400; seq += 1) { last = ingest.receive({ device: DEV, body: report(seq, []) }); if (last.code) break; }
  assert.equal(last.code, 'slow_down');
});

test('an unfinished minute, out-of-range expired records and unknown fields are refused or dropped', () => {
  const clock = { t: T + 30 };
  const { ingest, dir } = make(tmp(), clock);
  // Server time T+30 (uncalibrated: a minute's allowance for the probe's clock): T+60's minute can't be over yet.
  ingest.receive({ device: DEV, body: report(1, [minute(T + 60), minute(T - 60)], { extra: 'x'.repeat(100), wifi: { link: 'wifi', bssid: '02-00-5E-10-00-02', ssid: 'Home' } }) });
  const record = JSON.parse(fs.readFileSync(path.join(dir, 'raw', 'probes', DEV, `${dayOf(T + 30)}.ndjson`), 'utf8').trim());
  assert.deepEqual(record.decisions.admitted, [1], 'a minute that can\'t be over yet is refused');
  assert.equal('extra' in record.body, false);
  assert.equal(record.body.wifi.bssid, '02:00:5e:10:00:02');
  assert.equal('ssid' in record.body.wifi, false, 'only the fields Home Watch shows are kept');
  assert.match(invalid(report(5, [], { expired: [{ fromSeq: 3, toSeq: 5 }] })), /expired/, 'no later than this batch');
  assert.match(invalid(report(5, [], { expired: [{ fromSeq: 0, toSeq: 2 }] })), /expired/);
});

test('the probe files are served as plain text by name only', async () => {
  const server = createServer({ probe: { health: () => ({ alive: true }) } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (p) => new Promise((resolve, reject) => {
    http.get(`${base}${p}`, (res) => { let t = ''; res.on('data', (c) => { t += c; }); res.on('end', () => resolve({ status: res.statusCode, type: res.headers['content-type'], text: t })); }).on('error', reject);
  });
  try {
    const install = await get('/probe/macos/install.sh');
    assert.equal(install.status, 200);
    assert.match(install.type, /^text\/plain/);
    assert.equal(install.text, fs.readFileSync(path.join(__dirname, '..', 'probes', 'macos', 'install.sh'), 'utf8'));
    assert.equal((await get('/probe/macos/ledger.awk')).status, 200);
    assert.equal((await get('/probe/macos/..%2f..%2fserver.js')).status, 404);
    assert.equal((await get('/probe/linux/install.sh')).status, 404);
  } finally {
    server.close();
  }
});

test("readings: each report's state and Wi-Fi link, timed by its minutes (else its receipt), shown fields only, and again after a reload", () => {
  const dir = tmp();
  const clock = { t: T + 90 };
  const { ingest } = make(dir, clock);
  const OTHER = '0123456789ab';
  const wifi = (channel) => ({ t: 1, link: 'wifi', channel, band: '5', rssiDbm: -61, noiseDbm: -90, txRateMbps: 866, phy: '11ax', bssid: '02:00:5e:10:00:09' });
  ingest.receive({ device: DEV, body: report(1, [minute(T)], { wifi: wifi(149) }) });
  clock.t = T + 150;
  ingest.receive({ device: OTHER, body: report(1, [], { wifi: { link: 'wired' } }) });
  clock.t = T + 210;
  ingest.receive({ device: DEV, body: report(2, [], { state: 'unknown', wifi: wifi(36) }) });
  const got = ingest.readings({ from: T, to: T + 300 });
  assert.deepEqual(got.get(DEV), [
    { t: T + 60, batch: `${DEV}:1`, state: 'home', wifi: { link: 'wifi', band: '5', channel: 149, bssid: '02:00:5e:10:00:09', rssiDbm: -61 } },
    { t: T + 210, batch: `${DEV}:2`, state: 'unknown', wifi: { link: 'wifi', band: '5', channel: 36, bssid: '02:00:5e:10:00:09', rssiDbm: -61 } },
  ]);
  assert.equal(got.get(OTHER)[0].wifi.link, 'wired');
  assert.deepEqual(ingest.readings({ from: T + 100, to: T + 200 }).get(DEV), undefined, 'only readings timed in the span');
  assert.equal(ingest.readings({ from: T + 200, to: T + 300 }).get(DEV).length, 1);
  const again = make(dir, clock).ingest;
  assert.deepEqual(again.readings({ from: T, to: T + 300 }).get(DEV), got.get(DEV));
});

test('readings after an outage: a backlog received at once is timed by its own minutes, with its batch', () => {
  const clock = { t: T + 2000 };
  const { ingest } = make(tmp(), clock);
  const wifi = (channel) => ({ link: 'wifi', channel, band: '5' });
  for (let i = 0; i < 3; i += 1) ingest.receive({ device: DEV, body: report(i + 1, [minute(T + i * 60)], { wifi: wifi(36 + i * 4) }) });
  ingest.receive({ device: DEV, body: report(4, []) });
  const got = ingest.readings({ from: T, to: T + 3000 }).get(DEV);
  assert.deepEqual(got.map((r) => [r.t - T, r.batch, r.wifi?.channel ?? null]),
    [[60, `${DEV}:1`, 36], [120, `${DEV}:2`, 40], [180, `${DEV}:3`, 44], [2000, `${DEV}:4`, null]]);
  assert.deepEqual(ingest.readings({ from: T + 100, to: T + 200 }).get(DEV).map((r) => r.t - T), [120, 180], 'by their own time, not receipt');
});
