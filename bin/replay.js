#!/usr/bin/env node
'use strict';

// Replays hand-run `ping` logs (the ping-tail.sh format: each line prefixed with "[epoch]") through the
// classifier, so old evidence reads the same way as Home Watch's own. With a single internet log the quorum is
// that one target ("replay mode"): incidents are marked single-target. Never used by the service.
//
//   node bin/replay.js --internet ping-1.1.1.1.log [--internet ping-8.8.8.8.log] [--gateway ping-192.168.1.1.log]
//                      [--first-hop ping-hop.log] [--interval 1] [--json]

const fs = require('fs');

const { DEFAULT_SETTINGS, analyze } = require('../lib/classify');

const STAMP = /^\[(\d+(?:\.\d+)?)\] /;
const REPLY = /bytes from [^:]+: icmp_seq=(\d+) .*?time[=<]([\d.]+) ms/;
const NO_ANSWER = /no answer yet for icmp_seq=(\d+)/;
const PING = /^PING (\S+) \(([\d.]+)\)/;

// One log → sent/final records, flagged replay. Sends are inferred from sequence numbers: a reply's send time
// is its arrival minus its RTT; a sequence with no reply is placed by the interval from the nearest reply.
// A sequence that never got a reply is lost, unless it was sent within the horizon of its session's end, where
// its reply could still have been coming: that one is unmeasured.
function parseLog(text, { target, intervalS = 1, settings = DEFAULT_SETTINGS, sessionPrefix = target } = {}) {
  const sessions = [];
  let current = null;
  let lastStamp = null;
  const begin = (label) => { current = { label, replies: new Map(), seen: new Set(), maxSeq: 0, lastStamp: null }; sessions.push(current); };
  for (const raw of text.split('\n')) {
    const stamp = STAMP.exec(raw);
    const line = stamp ? raw.slice(stamp[0].length) : raw;
    const ts = stamp ? Number(stamp[1]) : null;
    if (ts != null) lastStamp = ts;
    if (ts != null && current) current.lastStamp = ts;
    const ping = PING.exec(line);
    if (ping) { begin(ping[2]); continue; }
    if (/ping statistics ---/.test(line)) { current = null; continue; }
    if (line.includes('(DUP!)')) continue;
    const reply = REPLY.exec(line);
    const none = NO_ANSWER.exec(line);
    const seq = Number((reply || none || [])[1]);
    if (!Number.isInteger(seq)) continue;
    // ping restarted without a header: a sequence number that has already been answered (DUPs are skipped
    // above), or one far below the highest seen. A late reply comes at most a horizon's worth of sends back.
    const restarted = current && ((reply && current.replies.has(seq)) || seq < current.maxSeq - (settings.horizonS / intervalS + 10));
    if (!current || restarted) begin(current?.label);
    if (ts != null) current.lastStamp = ts;
    current.seen.add(seq);
    current.maxSeq = Math.max(current.maxSeq, seq);
    if (reply && ts != null) current.replies.set(seq, { replyWall: ts, rttMs: Number(reply[2]) });
  }

  const records = [];
  const lateS = settings.lateMs / 1000;
  sessions.forEach((session, index) => {
    const replied = [...session.replies.entries()].sort((a, b) => a[0] - b[0]);
    if (!replied.length) return;
    const sessionId = `${sessionPrefix}#${index + 1}`;
    let first = Infinity;
    for (const seq of session.seen) if (seq < first) first = seq;
    let r = 0;
    for (let seq = first; seq <= session.maxSeq; seq += 1) {
      while (r + 1 < replied.length && replied[r + 1][0] <= seq) r += 1;
      const [anchorSeq, anchor] = replied[r];
      const anchorSend = anchor.replyWall - anchor.rttMs / 1000;
      const got = session.replies.get(seq);
      const sendWall = got ? got.replyWall - got.rttMs / 1000 : anchorSend + (seq - anchorSeq) * intervalS;
      records.push({ type: 'sent', session: sessionId, target, seq, sendWall, ok: true, replay: true });
      let final;
      if (got && got.rttMs <= settings.horizonS * 1000) {
        final = { outcome: got.rttMs / 1000 > lateS ? 'late' : 'on_time', rttMs: got.rttMs, replyWall: got.replyWall };
      } else if (session.lastStamp != null && sendWall > session.lastStamp - settings.horizonS) {
        final = { outcome: 'unmeasured' };
      } else {
        final = { outcome: 'lost' };
      }
      records.push({ type: 'final', session: sessionId, target, seq, sendWall, ...final, replay: true });
    }
  });
  return { records, end: lastStamp };
}

function replay({ internet = [], gateway = null, firstHop = null, intervalS = 1, settings = {} }) {
  const merged = { ...DEFAULT_SETTINGS, ...settings, intervalS };
  const records = [];
  let end = -Infinity;
  const add = (log, target) => {
    const parsed = parseLog(log.text, { target, intervalS, settings: merged });
    for (const rec of parsed.records) records.push(rec); // a multi-day log holds more records than a spread allows
    if (parsed.end != null) end = Math.max(end, parsed.end);
  };
  internet.forEach((log) => add(log, log.target));
  if (gateway) add(gateway, 'lan-gateway');
  if (firstHop) add(firstHop, 'isp-first-hop');
  const config = {
    targets: { internet: internet.map((l) => l.target), gateway: gateway ? 'lan-gateway' : undefined, firstHop: firstHop ? 'isp-first-hop' : undefined },
    settings: merged,
    replay: internet.length < 2,
  };
  let from = Infinity;
  for (const x of records) if (x.sendWall < from) from = x.sendWall;
  return analyze(records, { from, now: end, config });
}

function targetOf(text, fallback) {
  const m = /^PING \S+ \(([\d.]+)\)/m.exec(text);
  return m ? m[1] : fallback;
}

function main(argv) {
  const opts = { internet: [], gateway: null, firstHop: null, intervalS: 1, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => { if (i + 1 >= argv.length) throw new Error(`${arg} needs a value`); i += 1; return argv[i]; };
    const read = (file) => ({ file, text: fs.readFileSync(file, 'utf8') });
    if (arg === '--internet') { const log = read(next()); log.target = targetOf(log.text, log.file); opts.internet.push(log); }
    else if (arg === '--gateway') opts.gateway = read(next());
    else if (arg === '--first-hop') opts.firstHop = read(next());
    else if (arg === '--interval') opts.intervalS = Number(next());
    else if (arg === '--json') opts.json = true;
    else throw new Error(`unknown argument ${arg}`);
  }
  if (!opts.internet.length) throw new Error('at least one --internet log is needed');
  const result = replay(opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result.incidents.map(({ settings, ...inc }) => inc), null, 2)}\n`);
    return;
  }
  const fmt = (t) => new Date(t * 1000).toLocaleString('en-US', { month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  const internetIncidents = result.incidents.filter((i) => i.type === 'internet');
  console.log(`${internetIncidents.length} internet incident(s)${result.incidents.length > internetIncidents.length ? `, ${result.incidents.length - internetIncidents.length} other` : ''}${opts.internet.length < 2 ? ' (single target: replay mode)' : ''}`);
  for (const inc of result.incidents) {
    const bursts = inc.lateBursts?.length ? `  late burst: ${inc.lateBursts.map((b) => `${b.target}: ${b.count} replies up to ${Math.round(b.maxRttMs / 1000)} s`).join('; ')}` : '';
    console.log(`  ${fmt(inc.start)}  ${inc.spanS.toFixed(1).padStart(6)} s  ${inc.verdict}${inc.impairedS != null ? `  impaired ${inc.impairedS.toFixed(1)} s` : ''}${bursts}`);
  }
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(`replay: ${error.message}`); process.exit(2); }
}

module.exports = { parseLog, replay };
