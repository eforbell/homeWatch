'use strict';

// Runs bin/icmp-sender.py and keeps the ledger: one final outcome per send (docs/plan-phase-1.md, "The sender").
//
// Records, emitted as 'record' events, in the order they become known:
//   { type: 'session', session, wall, targets }                       a sender process started
//   { type: 'sent', session, target, seq, sendWall, ok, errno? }      a send happened (or failed locally)
//   { type: 'final', session, target, seq, sendWall, outcome, rttMs?, replyWall? }
//        outcome: 'on_time' | 'late' | 'lost' | 'error' | 'unmeasured'
//   { type: 'dup', session, target, seq, wall }                       a repeat reply; never changes an outcome
//   { type: 'unmeasured', from, to, reason }                          wall-clock span with no sender running
//   { type: 'sender', event, ... }                                    exit, stall, spawn error, restart
//
// Deadlines run on the sender's own monotonic clock (its tick lines), so "lost" means the horizon passed on
// the clock that stamped the send. Stall detection runs on this process's clock: a sender that stops talking
// can't be trusted to tick.

const { EventEmitter } = require('events');
const path = require('path');
const readline = require('readline');
const { spawn: spawnChild } = require('child_process');
const { performance } = require('perf_hooks');

const SENDER_PATH = path.join(__dirname, '..', 'bin', 'icmp-sender.py');
const STDERR_KEEP = 2048;

function createPingProbe(options = {}) {
  const {
    targets,
    python = 'python3',
    senderPath = SENDER_PATH,
    intervalS = 1,
    staggerS = 0.2,
    horizonS = 90,
    lateMs = 2000,
    stallMs = 3000,
    backoffInitialMs = 1000,
    backoffMaxMs = 30000,
    backoffResetAfterMs = 60000,
    killGraceMs = 2000,
    spawn = spawnChild,
    monoNow = () => performance.now(),
    timers = { setTimeout, clearTimeout, setInterval, clearInterval },
  } = options;
  if (!Array.isArray(targets) || targets.length === 0) throw new Error('the ping probe needs at least one target');

  const emitter = new EventEmitter();
  const stats = { malformed: 0, strays: 0, recvErrors: 0, restarts: 0 };

  let child = null;
  let session = null;          // the current sender session id, once its start line arrives
  let ledger = new Map();      // `${target}\0${seq}` -> { target, seq, sendWall, sendMono }
  let lastLineMono = null;     // this process's clock: when the sender last said anything
  let lastSampleMono = null;   // this process's clock: when the sender last reported a send or reply
  let lastLineWall = null;     // the sender's wall clock on its last line: where a gap begins
  let pendingGap = null;       // { from, reason } waiting for the next session's start wall
  let spawnedAtMono = null;
  let backoffMs = backoffInitialMs;
  let restartTimer = null;
  let stallTimer = null;
  let stopped = false;
  let stderrTail = '';

  const record = (rec) => emitter.emit('record', rec);
  const key = (target, seq) => `${target}\0${seq}`;

  function finalize(entry, outcome, extra = {}) {
    ledger.delete(key(entry.target, entry.seq));
    record({ type: 'final', session, target: entry.target, seq: entry.seq, sendWall: entry.sendWall, outcome, ...extra });
  }

  // The sender's process ended or was abandoned: nothing outstanding can be observed any more.
  function abandonOutstanding() {
    for (const entry of [...ledger.values()]) finalize(entry, 'unmeasured');
    ledger = new Map();
  }

  function onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { stats.malformed += 1; return; }
    if (!msg || typeof msg.k !== 'string' || !Number.isFinite(msg.wall) || !Number.isFinite(msg.mono)) {
      stats.malformed += 1;
      return;
    }
    lastLineMono = monoNow();
    lastLineWall = msg.wall;
    switch (msg.k) {
      case 'start': {
        session = String(msg.session);
        if (pendingGap) {
          record({ type: 'unmeasured', from: pendingGap.from, to: msg.wall, reason: pendingGap.reason });
          pendingGap = null;
        }
        record({ type: 'session', session, wall: msg.wall, targets: msg.targets });
        break;
      }
      case 'send': {
        if (session == null) { stats.malformed += 1; return; }
        lastSampleMono = lastLineMono;
        const sent = { type: 'sent', session, target: msg.target, seq: msg.seq, sendWall: msg.wall, ok: msg.ok === true };
        if (!sent.ok) sent.errno = String(msg.errno || 'unknown');
        record(sent);
        const entry = { target: msg.target, seq: msg.seq, sendWall: msg.wall, sendMono: msg.mono };
        if (sent.ok) ledger.set(key(msg.target, msg.seq), entry);
        else record({ type: 'final', session, target: msg.target, seq: msg.seq, sendWall: msg.wall, outcome: 'error' });
        break;
      }
      case 'reply': {
        lastSampleMono = lastLineMono;
        if (msg.dup) { record({ type: 'dup', session, target: msg.target, seq: msg.seq, wall: msg.wall }); break; }
        const entry = ledger.get(key(msg.target, msg.seq));
        // Already final (it can't be: both sides expire at the same tick), or a reply we never saw sent.
        if (!entry || !Number.isFinite(msg.rtt_ms)) { stats.strays += 1; break; }
        finalize(entry, msg.rtt_ms > lateMs ? 'late' : 'on_time', { rttMs: msg.rtt_ms, replyWall: msg.wall });
        break;
      }
      case 'tick': {
        for (const entry of [...ledger.values()]) {
          if (msg.mono - entry.sendMono > horizonS) finalize(entry, 'lost');
        }
        break;
      }
      case 'stray': stats.strays += 1; break;
      case 'recv_error': stats.recvErrors += 1; break;
      default: stats.malformed += 1;
    }
  }

  function start() {
    if (stopped || child) return;
    stderrTail = '';
    spawnedAtMono = monoNow();
    lastLineMono = spawnedAtMono;
    const args = ['-I', senderPath,
      ...targets.flatMap((t) => ['--target', `${t.label}=${t.address}`]),
      '--interval', String(intervalS), '--stagger', String(staggerS), '--horizon', String(horizonS)];
    let proc;
    try {
      proc = spawn(python, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      record({ type: 'sender', event: 'spawn_error', message: error.message });
      scheduleRestart('spawn_error');
      return;
    }
    child = proc;
    readline.createInterface({ input: proc.stdout }).on('line', (line) => { if (child === proc) onLine(line); });
    proc.stderr.on('data', (chunk) => { stderrTail = (stderrTail + chunk).slice(-STDERR_KEEP); });
    proc.on('error', (error) => {
      if (child !== proc) return;
      record({ type: 'sender', event: 'spawn_error', message: error.message });
      ended('spawn_error');
    });
    proc.on('exit', (code, signal) => {
      if (child !== proc) return;
      record({ type: 'sender', event: 'exit', code, signal, stderr: stderrTail.trim() || undefined });
      ended('exit');
    });
  }

  // The current sender is gone (or abandoned): close its session and start another after a back-off.
  function ended(reason) {
    child = null;
    abandonOutstanding();
    if (session != null && lastLineWall != null) pendingGap = { from: lastLineWall, reason };
    session = null;
    if (spawnedAtMono != null && monoNow() - spawnedAtMono >= backoffResetAfterMs) backoffMs = backoffInitialMs;
    scheduleRestart(reason);
  }

  function scheduleRestart(reason) {
    if (stopped || restartTimer) return;
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, backoffMaxMs);
    stats.restarts += 1;
    record({ type: 'sender', event: 'restart_scheduled', reason, delayMs: delay });
    restartTimer = timers.setTimeout(() => { restartTimer = null; start(); }, delay);
  }

  // SIGTERM, then SIGKILL if it hasn't exited within the grace period.
  function kill(proc) {
    if (proc.exitCode != null || proc.signalCode != null) return;
    const timer = timers.setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch { /* already gone */ }
    }, killGraceMs);
    proc.once('exit', () => timers.clearTimeout(timer));
    try { proc.kill('SIGTERM'); } catch { /* already gone */ }
  }

  function checkStall() {
    if (!child || lastLineMono == null) return;
    if (monoNow() - lastLineMono <= stallMs) return;
    const proc = child;
    record({ type: 'sender', event: 'stall', silentMs: Math.round(monoNow() - lastLineMono) });
    ended('stall');
    kill(proc);
  }

  return Object.assign(emitter, {
    start() {
      stopped = false;
      if (!stallTimer) stallTimer = timers.setInterval(checkStall, Math.max(100, Math.floor(stallMs / 3)));
      start();
      return this;
    },
    stop() {
      stopped = true;
      if (restartTimer) { timers.clearTimeout(restartTimer); restartTimer = null; }
      if (stallTimer) { timers.clearInterval(stallTimer); stallTimer = null; }
      const proc = child;
      child = null;
      abandonOutstanding();
      session = null;
      if (proc) kill(proc);
    },
    // Live view: sends still waiting for a reply, oldest first.
    outstanding() {
      return [...ledger.values()].sort((a, b) => a.sendWall - b.sendWall)
        .map(({ target, seq, sendWall }) => ({ target, seq, sendWall }));
    },
    health() {
      const alive = Boolean(child) && session != null && lastLineMono != null && monoNow() - lastLineMono <= stallMs;
      const lastSampleAgeS = lastSampleMono == null ? null : Math.round((monoNow() - lastSampleMono) / 100) / 10;
      return { alive, lastSampleAgeS };
    },
    stats() { return { ...stats, outstanding: ledger.size }; },
  });
}

module.exports = { createPingProbe, SENDER_PATH };
