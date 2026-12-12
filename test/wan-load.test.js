'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createWanLoad, rateIntervals, incidentLoad, minuteExposure } = require('../lib/wan-load');
const { mergeRows } = require('../lib/summary');
const { createApi } = require('../lib/api');
const { createClassifier } = require('../lib/classify');

const config = { host: '192.168.1.1', ifIndex: 7, ifName: 'wan0', uploadMbps: 20, downloadMbps: 500 };
function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hw-wan-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const save = (cfg) => fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(cfg));
  const conf = path.join(dir, 'snmp.conf');
  fs.writeFileSync(conf, 'defPassphrase private-test-value', { mode: 0o600 });
  const records = [];
  const calls = [];
  const clock = { at: 100 };
  const make = (run) => createWanLoad({ dir, now: () => clock.at, record: (r) => records.push(r),
    run: async (...args) => { calls.push(args); return run(); } });
  return { dir, save, conf, records, calls, clock, make };
}

test('opt in locally; invalid host, interface, capacity or exposed credential file never starts a poll', (t) => {
  const { save, make, conf, calls } = fixture(t);
  assert.equal(make(), null);
  for (const changes of [{ host: '8.8.8.8' }, { host: 'bad' }, { securityLevel: 'noAuthNoPriv' }, { ifIndex: -1 }, { ifName: '' },
    { uploadMbps: 0 }, { downloadMbps: '500' }]) {
    save({ ...config, ...changes });
    assert.equal(make().status().state, 'configuration');
    assert.equal(make().poll, undefined);
  }
  save(config);
  fs.chmodSync(conf, 0o644);
  assert.equal(make().status().state, 'configuration');
  assert.equal(calls.length, 0);
});

const base = 10000000000000000000n;
function reply(ticks, { name = '"wan0"', reset = 0, rx = base, tx = base } = {}) {
  return { stdout: [name, ticks, reset, rx, tx].join('\n') + '\n' };
}

test('SNMPv3 reads pinned 64-bit counters; output is aggregate rates only, never secrets or old data', async (t) => {
  const { save, dir, make, calls, records, clock } = fixture(t);
  save(config);
  let data = reply(5000);
  const wan = make(() => data);
  await wan.poll();
  assert.equal(wan.status().state, 'warming');
  const [cmd, args, options] = calls[0];
  assert.equal(cmd, '/usr/bin/snmpget');
  assert.deepEqual(args.slice(0, 3), ['-v3', '-l', 'authPriv']);
  assert.deepEqual(args.slice(-5), ['.1.3.6.1.2.1.31.1.1.1.1.7', '.1.3.6.1.2.1.1.3.0',
    '.1.3.6.1.2.1.31.1.1.1.19.7', '.1.3.6.1.2.1.31.1.1.1.6.7', '.1.3.6.1.2.1.31.1.1.1.10.7']);
  assert.equal(options.env.SNMPCONFPATH, dir);
  assert.equal(options.timeout, 3000);
  assert.ok(!JSON.stringify(calls).includes('private-test-value'));
  clock.at += 5;
  data = reply(5500, { name: 'wan0', rx: base + 62500000n, tx: base + 11250000n });
  await wan.poll();
  assert.deepEqual(records, [{ type: 'wan_load', from: 100, wall: 105, downMbps: 100, upMbps: 18, upPct: 90, downPct: 20 }]);
  assert.deepEqual(wan.status(), { state: 'ok', ...records[0] });
  clock.at += 11;
  assert.equal(wan.status().state, 'unavailable');
});

test('authenticated-only v3 requires an explicit choice and never falls back on errors', async (t) => {
  const { save, make, calls } = fixture(t);
  save({ ...config, securityLevel: 'authNoPriv' });
  const wan = make(() => { throw new Error('private-test-value'); });
  await wan.poll();
  assert.deepEqual(wan.status(), { state: 'unavailable' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0][1].slice(0, 3), ['-v3', '-l', 'authNoPriv']);
});

test('resets, invalid counters, name changes, slow polls and gaps never become idle or spike readings', async (t) => {
  const { save, make, records, clock } = fixture(t);
  save(config);
  for (const bad of [reply(20), reply(6000), reply(5500, { reset: 1 }), reply(5500, { rx: base - 1n }),
    reply(5500, { tx: 'No Such Instance' }), reply(5500, { name: 'lan0' }), reply(5500, { rx: 2n ** 64n })]) {
    let data = reply(5000);
    const wan = make(() => data);
    await wan.poll();
    data = bad;
    clock.at += 5;
    await wan.poll();
    assert.notEqual(wan.status().state, 'ok');
  }
  let data = reply(5000);
  const wan = make(() => data);
  await wan.poll();
  clock.at += 12;
  data = reply(6200);
  await wan.poll();
  assert.equal(records.length, 0);
  clock.at += 5;
  data = reply(6700);
  await wan.poll();
  assert.equal(records[0].upMbps, 0, 'unchanged counters with valid uptime really are idle');
  const slow = make(() => { clock.at += 3; return reply(5000); });
  await slow.poll();
  assert.deepEqual(slow.status(), { state: 'unavailable' });
});

test('poll failures reset baseline, are redacted and do not allow overlapping calls', async (t) => {
  const { save, make, clock, records, calls } = fixture(t);
  save(config);
  let next = reply(5000);
  const wan = make(() => next);
  await wan.poll();
  clock.at += 5;
  let reject;
  next = new Promise((_, fail) => { reject = fail; });
  const pending = wan.poll();
  await wan.poll();
  assert.equal(calls.length, 2);
  reject(Object.assign(new Error('private-test-value'), { code: 'ENOENT' }));
  await pending;
  assert.deepEqual(wan.status(), { state: 'missing' });
  clock.at += 5;
  next = reply(6000);
  await wan.poll();
  assert.equal(wan.status().state, 'warming');
  assert.equal(records.length, 0);
});

function rate(from, up, down = 0) {
  return { type: 'wan_load', from, wall: from + 5, upMbps: up, downMbps: down, upPct: up * 5, downPct: down / 5 };
}

test('before vs during: no onset leakage into before, no merged gaps, no duplicate or missing coverage', () => {
  const rows = rateIntervals([rate(107, 20), rate(90, 12), rate(90, 12), rate(91, 19), rate(75, 4, 50),
    rate(98, 17), rate(113, 1, 100), rate(120, 20), rate(60, 30), rate(80, -1), rate(85, NaN)], 120);
  const result = incidentLoad(rows, 100, [[100, 106], [115, 120]]);
  assert.deepEqual(result.before, { knownS: 10, upMbps: 12, downMbps: 50, upPct: 60, downPct: 10 });
  assert.deepEqual(result.during, { knownS: 6, upMbps: 17, downMbps: 100, upPct: 85, downPct: 20 });
  assert.equal(incidentLoad([], 100, [[100, 106]]), null);
});

test('compare matched seconds across minute boundaries, excluding missing router and quorum time', () => {
  const result = { from: 0, now: 120, wanRates: [rate(58, 17), rate(63, 1), rate(68, 2, 450)],
    quorum: { unknown: [[60, 61], [67, 68]], impaired: [[59, 60], [61, 64], [90, 110]] } };
  const rows = [0, 60].map((t) => ({ t, load: minuteExposure(result, t) }));
  assert.deepEqual(rows[0].load, { highS: 2, highBadS: 1, lowerS: 0, lowerBadS: 0 });
  const expected = { highS: 9, highBadS: 3, lowerS: 4, lowerBadS: 1 };
  assert.deepEqual(mergeRows([...rows, { t: 120 }]).load, expected);
  const store = { dayOf: () => 'day', readMinutes: () => rows };
  const api = createApi({ store, collector: { latest: () => null }, now: () => 300 });
  assert.deepEqual(api.series().load, { ...expected, threshold: 85 });
  assert.equal(minuteExposure({ ...result, wanRates: [] }, 0), null);
});

test('a delayed counter result updates a closed, not yet finalized incident without changing the verdict', () => {
  const classifier = createClassifier({ config: { targets: { gateway: 'router', internet: ['a', 'b'] } } });
  for (let k = 0; k < 180; k++) {
    for (const target of ['a', 'b', 'router']) {
      const lost = target !== 'router' && k >= 100 && k < 110;
      classifier.ingest({ type: 'final', target, session: 's', seq: k, sendWall: k,
        ...(lost ? { outcome: 'lost' } : { outcome: 'on_time', rttMs: 10, replyWall: k + 0.01 }) });
    }
  }
  const first = classifier.evaluate(180).result.incidents[0];
  assert.equal(first.open, false);
  assert.equal(first.wanLoad, null);
  classifier.ingest(rate(105, 18));
  const update = classifier.evaluate(181).events.find((e) => e.event === 'update');
  assert.equal(update.incident.verdict, first.verdict);
  assert.equal(update.incident.wanLoad.during.upPct, 90);
  assert.equal(classifier.evaluate(182).events.length, 0);
});
