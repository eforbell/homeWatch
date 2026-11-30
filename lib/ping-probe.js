'use strict';

// Runs bin/icmp-sender.py and keeps the ledger: one final outcome per send (docs/plan-phase-1.md, "The sender").
//
// Records, emitted as 'record' events, in the order they become known:
//   { type: 'session', session, wall, targets }                       a sender process started
//   { type: 'sent', session, target, seq, sendWall, ok, errno? }      a send happened (or failed locally)
//   { type: 'final', session, target, seq, sendWall, outcome, rttMs?, replyWall? }
//        outcome: 'on_time' | 'late' | 'lost' | 'error' | 'unmeasured'
//   { type: 'dup', session, target, seq, wall }                       a repeat reply; never changes an outcome
//   { type: 'unmeasured', from, to, reason, target? }                 a span with no measurement (all targets, or one)
//   { type: 'clock_jump', session?, wall, deltaS, reason }            wall clock moved against the monotonic clock
//   { type: 'sender', event, ... }                                    exit, stall, spawn error, restart
//
// Deadlines run on the sender's own monotonic clock: its tick lines are watermarks (every reply before a tick
// has been reported), so "lost" means the horizon passed on the clock that stamped the send. Stall detection
// runs on this process's clock: a sender that stops ticking can't be trusted to say so.
//
// Each sender process is a "run". A run's lines are read until its stdout closes, even after it exits, so a
// reply it already wrote is never thrown away. A run this module gives up on (a stall, or stop()) is
// abandoned: its later lines are ignored. A new run starts only once the previous process has exited.

const { EventEmitter } = require('events');
const path = require('path');
const readline = require('readline');
const { spawn: spawnChild } = require('child_process');
const { performance } = require('perf_hooks');

const SENDER_PATH = path.join(__dirname, '..', 'bin', 'icmp-sender.py');
const STDERR_KEEP = 2048;
const CLOCK_JUMP_S = 2;

function createPingProbe(options = {}) {
  const {
    targets,
    python = 'python3',
    senderPath = SENDER_PATH,
    intervalS = 1,
    staggerS = 0.2,
    horizonS = 120,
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
  let currentTargets = targets.slice();

  const emitter = new EventEmitter();
  const stats = { malformed: 0, strays: 0, recvErrors: 0, restarts: 0 };

  // Records leave through one queue, in order. A listener that calls stop() mid-flush only appends to it.
  const queue = [];
  let flushing = false;
  function record(rec) {
    queue.push(rec);
    if (flushing) return;
    flushing = true;
    try {
      while (queue.length) emitter.emit('record', queue.shift());
    } finally {
      flushing = false;
    }
  }

  let run = null;              // the current run, whose lines count
  const exiting = new Set();   // processes asked to terminate that haven't exited yet
  let backoffMs = backoffInitialMs;
  let restartTimer = null;     // the back-off wait; a new run also waits for `exiting` to empty
  let restartDue = false;
  let stallTimer = null;
  let stopped = true;
  let lastSampleMono = null;   // this process's clock: the last accepted send (ok or failed) or matched reply
  let pendingGap = null;       // { from, fromMono, reason }: closed by the next run's start line

  const key = (target, seq) => `${target}\0${seq}`;

  // At most once per send: an entry already finalized (for example by a stop() a listener made mid-tick)
  // is skipped.
  function finalize(r, entry, outcome, extra = {}) {
    const k = key(entry.target, entry.seq);
    if (r.ledger.get(k) !== entry) return;
    r.ledger.delete(k);
    record({ type: 'final', session: r.session, target: entry.target, seq: entry.seq, sendWall: entry.sendWall, outcome, ...extra });
  }

  // Once per run: nothing it still has outstanding can be observed any more.
  function closeRun(r, reason) {
    if (r.closed) return;
    r.closed = true;
    for (const entry of [...r.ledger.values()]) finalize(r, entry, 'unmeasured');
    if (r.session != null && r.lastWall != null) pendingGap = { from: r.lastWall, fromMono: r.lastLineMono, reason };
    if (run === r) run = null;
  }

  function onLine(r, line) {
    if (r.abandoned || r.closed) return;
    let msg;
    try { msg = JSON.parse(line); } catch { stats.malformed += 1; return; }
    if (!msg || typeof msg.k !== 'string') { stats.malformed += 1; return; }
    if (msg.k === 'skip') {
      if (r.session == null || !Number.isFinite(msg.from_wall) || !Number.isFinite(msg.to_wall)) { stats.malformed += 1; return; }
      record({ type: 'unmeasured', target: msg.target, from: msg.from_wall, to: msg.to_wall, reason: 'sender_skipped' });
      return;
    }
    if (!Number.isFinite(msg.wall) || !Number.isFinite(msg.mono)) { stats.malformed += 1; return; }
    if (msg.k !== 'start' && r.session == null) { stats.malformed += 1; return; }
    r.lastWall = msg.wall;
    r.lastLineMono = monoNow();
    switch (msg.k) {
      case 'start': {
        r.session = String(msg.session);
        r.lastTickMono = monoNow();
        r.prevTick = { wall: msg.wall, mono: msg.mono };
        if (pendingGap) {
          // The whole wall-clock span between the runs is unmeasured, so the timeline has no hole. Across a
          // restart the senders' monotonic clocks aren't comparable, so this process's clock measures how long
          // the gap really was; a wall clock that moved differently (a step, or a suspend, which pauses
          // monotonic clocks) is also recorded as a clock jump, so readers know the span's length is suspect.
          // A wall clock that stepped back past the old run's last line leaves nothing to place.
          const gap = pendingGap;
          pendingGap = null;
          const elapsedS = (r.lastLineMono - gap.fromMono) / 1000;
          const deltaS = (msg.wall - gap.from) - elapsedS;
          if (Math.abs(deltaS) > CLOCK_JUMP_S) record({ type: 'clock_jump', wall: msg.wall, deltaS, reason: 'across_restart' });
          if (msg.wall > gap.from) record({ type: 'unmeasured', from: gap.from, to: msg.wall, reason: gap.reason });
        }
        record({ type: 'session', session: r.session, wall: msg.wall, targets: msg.targets });
        break;
      }
      case 'send': {
        lastSampleMono = monoNow();
        const ok = msg.ok === true;
        const entry = { target: msg.target, seq: msg.seq, sendWall: msg.wall, sendMono: msg.mono };
        if (ok) r.ledger.set(key(msg.target, msg.seq), entry);
        const sent = { type: 'sent', session: r.session, target: msg.target, seq: msg.seq, sendWall: msg.wall, ok };
        if (!ok) sent.errno = String(msg.errno || 'unknown');
        record(sent);
        if (!ok) record({ type: 'final', session: r.session, target: msg.target, seq: msg.seq, sendWall: msg.wall, outcome: 'error' });
        break;
      }
      case 'reply': {
        if (msg.dup) { record({ type: 'dup', session: r.session, target: msg.target, seq: msg.seq, wall: msg.wall }); break; }
        const entry = r.ledger.get(key(msg.target, msg.seq));
        // Unknown, or past the horizon on the sender's clock (the sender drops those too; the next tick loses it).
        if (!entry || !Number.isFinite(msg.rtt_ms) || msg.mono - entry.sendMono > horizonS) { stats.strays += 1; break; }
        lastSampleMono = monoNow();
        finalize(r, entry, msg.rtt_ms > lateMs ? 'late' : 'on_time', { rttMs: msg.rtt_ms, replyWall: msg.wall });
        break;
      }
      case 'tick': {
        r.lastTickMono = monoNow();
        if (r.prevTick) {
          const deltaS = (msg.wall - r.prevTick.wall) - (msg.mono - r.prevTick.mono);
          if (Math.abs(deltaS) > CLOCK_JUMP_S) record({ type: 'clock_jump', session: r.session, wall: msg.wall, deltaS, reason: 'during_run' });
        }
        r.prevTick = { wall: msg.wall, mono: msg.mono };
        const expired = [...r.ledger.values()].filter((entry) => msg.mono - entry.sendMono > horizonS);
        for (const entry of expired) finalize(r, entry, 'lost');
        break;
      }
      case 'stray': stats.strays += 1; break;
      case 'recv_error': stats.recvErrors += 1; break;
      default: stats.malformed += 1;
    }
  }

  function spawnRun() {
    if (stopped || run || exiting.size) return;
    const r = { proc: null, session: null, ledger: new Map(), lastWall: null, lastLineMono: monoNow(), lastTickMono: monoNow(),
      prevTick: null, spawnedAtMono: monoNow(), stderr: '', abandoned: false, closed: false };
    const args = ['-I', senderPath,
      ...currentTargets.flatMap((t) => ['--target', `${t.label}=${t.address}`]),
      '--interval', String(intervalS), '--stagger', String(staggerS), '--horizon', String(horizonS)];
    let proc;
    try {
      proc = spawn(python, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      record({ type: 'sender', event: 'spawn_error', message: error.message });
      scheduleRestart('spawn_error');
      return;
    }
    r.proc = proc;
    run = r;
    exiting.add(proc);
    readline.createInterface({ input: proc.stdout }).on('line', (line) => onLine(r, line));
    proc.stderr.on('data', (chunk) => { r.stderr = (r.stderr + chunk).slice(-STDERR_KEEP); });
    proc.on('error', (error) => {
      if (r.abandoned || r.closed) return;
      record({ type: 'sender', event: 'spawn_error', message: error.message });
      runEnded(r, 'spawn_error');
    });
    proc.on('exit', (code, signal) => {
      if (!r.abandoned && !r.closed) record({ type: 'sender', event: 'exit', code, signal, stderr: r.stderr.trim() || undefined });
    });
    // 'close' comes after the process exited and its stdio streams ended: every line it wrote has been read.
    proc.on('close', () => {
      exiting.delete(proc);
      if (!r.abandoned && !r.closed) runEnded(r, 'exit');
      maybeSpawn();
    });
  }

  function runEnded(r, reason) {
    closeRun(r, reason);
    if (monoNow() - r.spawnedAtMono >= backoffResetAfterMs) backoffMs = backoffInitialMs;
    scheduleRestart(reason);
  }

  function scheduleRestart(reason) {
    if (stopped || restartTimer || restartDue) return;
    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, backoffMaxMs);
    stats.restarts += 1;
    record({ type: 'sender', event: 'restart_scheduled', reason, delayMs: delay });
    restartTimer = timers.setTimeout(() => { restartTimer = null; restartDue = true; maybeSpawn(); }, delay);
  }

  // A new run needs both: the back-off has passed, and no earlier process is still alive.
  function maybeSpawn() {
    if (!restartDue || stopped || exiting.size) return;
    restartDue = false;
    spawnRun();
  }

  // SIGTERM, then SIGKILL if it hasn't exited within the grace period. Resolves once it has exited. Once per
  // process: asking again returns the same promise.
  const terminating = new Map();
  function terminate(proc) {
    if (!exiting.has(proc)) return Promise.resolve();
    if (!terminating.has(proc)) {
      terminating.set(proc, new Promise((resolve) => {
        const timer = timers.setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch { /* already gone */ }
        }, killGraceMs);
        proc.once('close', () => { timers.clearTimeout(timer); terminating.delete(proc); resolve(); });
        try { proc.kill('SIGTERM'); } catch { /* already gone */ }
      }));
    }
    return terminating.get(proc);
  }

  function abandon(r, reason) {
    r.abandoned = true;
    closeRun(r, reason);
    return terminate(r.proc);
  }

  function checkStall() {
    const r = run;
    if (!r || r.closed || monoNow() - r.lastTickMono <= stallMs) return;
    record({ type: 'sender', event: 'stall', silentMs: Math.round(monoNow() - r.lastTickMono) });
    abandon(r, 'stall');
    if (monoNow() - r.spawnedAtMono >= backoffResetAfterMs) backoffMs = backoffInitialMs;
    scheduleRestart('stall');
  }

  return Object.assign(emitter, {
    start() {
      if (!stopped) return this;
      stopped = false;
      if (!stallTimer) stallTimer = timers.setInterval(checkStall, Math.max(100, Math.floor(stallMs / 3)));
      // An earlier process may still be exiting (a start right after stop): spawn once it has.
      restartDue = true;
      maybeSpawn();
      return this;
    },
    // Resolves once every sender process has exited.
    stop() {
      stopped = true;
      restartDue = false;
      if (restartTimer) { timers.clearTimeout(restartTimer); restartTimer = null; }
      if (stallTimer) { timers.clearInterval(stallTimer); stallTimer = null; }
      if (run) abandon(run, 'stopped');
      return Promise.all([...exiting].map((proc) => terminate(proc))).then(() => undefined);
    },
    // Changes the target list (the first hop found, changed or dropped): the sender restarts with the new list
    // at once, without a back-off. What was outstanding becomes unmeasured; the time until the new session's
    // first line is an unmeasured gap (reason "targets_changed"). A no-op when nothing changed.
    setTargets(next) {
      const key = (list) => list.map((t) => `${t.label}=${t.address}`).join(',');
      if (!Array.isArray(next) || next.length === 0 || key(next) === key(currentTargets)) return false;
      currentTargets = next.slice();
      if (stopped) return true;
      if (restartTimer) { timers.clearTimeout(restartTimer); restartTimer = null; }
      if (run) abandon(run, 'targets_changed');
      restartDue = true;
      maybeSpawn();
      return true;
    },
    targets: () => currentTargets.slice(),
    // Live view: sends still waiting for a reply, oldest first.
    outstanding() {
      if (!run) return [];
      return [...run.ledger.values()].sort((a, b) => a.sendWall - b.sendWall)
        .map(({ target, seq, sendWall }) => ({ target, seq, sendWall }));
    },
    // Alive: a run with a session whose ticks are on time. Sample age: since the last accepted send (a failed
    // send still counts: the collector is working during a WAN outage) or matched reply.
    health() {
      const alive = Boolean(run) && !run.closed && run.session != null && monoNow() - run.lastTickMono <= stallMs;
      const lastSampleAgeS = lastSampleMono == null ? null : Math.round((monoNow() - lastSampleMono) / 100) / 10;
      return { alive, lastSampleAgeS };
    },
    stats() { return { ...stats, outstanding: run ? run.ledger.size : 0 }; },
  });
}

module.exports = { createPingProbe, SENDER_PATH };
