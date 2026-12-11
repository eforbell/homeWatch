'use strict';

// The household answer: "Is the internet down?" (docs/plan-phase-1.md, "The household answer").
//
// createStatusTracker() is updated with every classifier result (every 2 s) and keeps what one result alone can't:
// the Unreliable run, and the recovery line shown for 30 minutes after a problem ends. Every status says only what
// its evidence shows, and that evidence must be fresh now. The first row whose evidence holds wins:
//
//   home_network   an open Internet incident; the gateway silent while no internet target replies, or the gateway
//                  answering late
//   down           an open Internet incident, with at least 2 internet targets silent (no reply arriving at all)
//                  for downSilenceS (30 s; shorter stalls are "stalling now", under Unreliable)
//   websites       an open DNS / Router DNS incident whose latest round failed and is fresh; or an open Web
//                  incident whose latest round failed and is fresh, with pings and DNS fine
//   unreliable     an active Unreliable run, with the internet quorum known now
//   slow           an open Slow period
//   not_measuring  the internet quorum is unknown now
//   working        none of the above (with the last problem of the day, or a recovery line)

const iv = require('./intervals');

const DEFAULTS = Object.freeze({
  downSilenceS: 30,       // silence before "down" (before it: "stalling now")
  degradedMs: 10000,      // a reply this late is a degraded-reply trigger
  windowS: 900,           // the Unreliable look-back, and its measured quiet before a run ends
  lossShare: 0.05,        // quorum-impaired share of known time that triggers Unreliable
  recoveryShowS: 1800,    // how long a recovery line is shown
});

const EPS = 0.001;

// Seconds since the last reply arrived from a target, while it is being measured now; null when it isn't. Only
// measured time counts: after a sender gap, silence starts again at the start of the current measured stretch.
function liveSilence(timeline, now) {
  if (!timeline) return null;
  const span = timeline.known.find(([s, e]) => s <= now - EPS && now - EPS < e);
  if (!span) return null;
  const last = timeline.replies.length ? timeline.replies[timeline.replies.length - 1].wall : -Infinity;
  return Math.max(0, now - Math.max(last, span[0]));
}

function lastRttMs(timeline) {
  return timeline && timeline.replies.length ? timeline.replies[timeline.replies.length - 1].rttMs : null;
}

function createStatusTracker({ settings = {}, internet = [], gateway = 'lan-gateway', options = {} } = {}) {
  const opt = { ...DEFAULTS, ...options };
  let run = null;          // { since, quietS, quietStart, triggers }
  // The Unreliable triggers look back over [max(now - windowS, floor), now]: what happened before a run ended, or
  // before a Down ended (its own recovery line tells that story), never starts or extends the next run.
  let floor = -Infinity;
  let recovery = null;     // { kind, at, sinceS, endedAt }
  let previous = null;     // the last status computed
  let lastAt = null;

  // Unreliable triggers, each with its own start time (internet quorum only).
  // live: there is live evidence of stalling now (a target silent past the late threshold, or a late reply
  // arriving in the last 10 s), not just an incident waiting out its close.
  function triggers(result, now, { openInternet, isDown, quorumKnownNow, live }) {
    const out = [];
    const from = Math.max(now - opt.windowS, result.from, floor);
    // Live evidence alone decides: an incident still open after a Down (short stalls keep merging into it) is
    // stalling, never Working. Its "since" never reaches back past the floor, into the outage already told.
    if (openInternet && !isDown && quorumKnownNow && live) out.push({ kind: 'stalling_now', start: Math.max(openInternet.start, floor) });
    const recent = result.incidents.filter((i) => i.type === 'internet' && i.start >= from);
    if (recent.length >= 2) out.push({ kind: 'repeated', start: Math.min(...recent.map((i) => i.start)), count: recent.length });
    // At least 2 internet targets with a reply over degradedMs within the same 10 s.
    const late = internet.flatMap((label) => (result.timelines[label]?.replies || [])
      .filter((r) => r.rttMs > opt.degradedMs && r.wall >= from).map((r) => ({ label, wall: r.wall, rttMs: r.rttMs })))
      .sort((a, b) => a.wall - b.wall);
    for (let i = 0; i < late.length; i += 1) {
      const within = late.filter((r) => r.wall >= late[i].wall && r.wall - late[i].wall <= 10);
      if (new Set(within.map((r) => r.label)).size >= 2) {
        out.push({ kind: 'late_replies', start: late[i].wall, worstMs: Math.max(...late.map((r) => r.rttMs)) });
        break;
      }
    }
    // The loss share needs a third of the window measured, so a few seconds after a floor can't make a share.
    const known = iv.total(iv.subtract([[from, now]], result.quorum.unknown));
    const impaired = iv.clip(result.quorum.impaired, from, now);
    if (known >= opt.windowS / 3 && impaired.length && iv.total(impaired) >= opt.lossShare * known) out.push({ kind: 'loss', start: impaired[0][0], share: iv.total(impaired) / known });
    return out;
  }

  function update(result, now, { lastProblem = null } = {}) {
    const lateS = result.settings.lateMs / 1000;
    const tl = result.timelines;
    const silence = Object.fromEntries(internet.map((label) => [label, liveSilence(tl[label], now)]));
    const knownTargets = internet.filter((label) => silence[label] != null);
    const silentFor = (s) => knownTargets.filter((label) => silence[label] >= s);
    const replying = knownTargets.filter((label) => silence[label] < lateS);
    const gwSilence = liveSilence(tl[gateway], now);
    const gwLate = lastRttMs(tl[gateway]) != null && lastRttMs(tl[gateway]) > result.settings.lateMs;
    const quorumKnownNow = !iv.contains(result.quorum.unknown, now - EPS) && knownTargets.length >= 2;
    const open = (type) => result.incidents.filter((i) => i.type === type && i.closedAt == null);
    const openInternet = open('internet').pop() || null;
    const fresh = (round, intervalS) => round && now - round.wall <= result.settings.freshnessFactor * intervalS;

    let status = null;
    // home_network
    if (openInternet && gwSilence != null) {
      if (gwSilence >= lateS && replying.length === 0 && silentFor(lateS).length >= 2) {
        status = { status: 'home_network', mode: 'silent', since: openInternet.start };
      } else if (gwLate && gwSilence < lateS) {
        status = { status: 'home_network', mode: 'slow', since: openInternet.start };
      }
    }
    // down
    const downTargets = silentFor(opt.downSilenceS);
    const isDown = Boolean(openInternet) && downTargets.length >= 2;
    if (!status && isDown) {
      const locality = gwSilence == null || gwSilence >= lateS || lastRttMs(tl[gateway]) == null ? 'undetermined' : 'beyond_router';
      status = { status: 'down', locality, since: openInternet.start };
    }
    // websites
    if (!status) {
      const dns = result.latest?.dns;
      const web = result.latest?.web;
      const dnsInc = [...open('dns')].pop();
      const webInc = [...open('web')].pop();
      if (dnsInc && fresh(dns, result.settings.dnsIntervalS) && dns.status !== 'ok') {
        status = { status: 'websites', kind: dns.status === 'router_fail' ? 'router_dns' : 'dns', since: dnsInc.start };
      } else if (webInc && fresh(web, result.settings.webIntervalS) && web.status !== 'ok'
        && quorumKnownNow && !iv.contains(result.quorum.impaired, now - EPS) && fresh(dns, result.settings.dnsIntervalS) && dns.status === 'ok') {
        status = { status: 'websites', kind: 'web', steps: web.steps, since: webInc.start };
      }
    }

    // The Unreliable run. Windowed triggers start it; only fresh activity keeps it going: an open stall, quorum
    // impairment since the last update, or a reply over degradedMs arriving since then. It ends after windowS of
    // measured quiet (unknown time pauses the count), so it clears about 15 minutes after the last stall rather
    // than 15 minutes after the 15-minute windows have emptied.
    // Down just ended (into a measured state): its recovery line, and a floor under the Unreliable triggers, before
    // they are computed, so the outage's own loss share and closing tail never start a run.
    if (previous?.status === 'down' && !isDown && quorumKnownNow) {
      recovery = { kind: 'down', at: now, sinceS: now - previous.since, endedAt: now };
      floor = now;
      run = null;
    }
    const live = knownTargets.some((label) => silence[label] >= lateS)
      || internet.some((label) => (tl[label]?.replies || []).some((r) => r.wall > now - 10 && r.rttMs > result.settings.lateMs));
    const active = triggers(result, now, { openInternet, isDown, quorumKnownNow, live });
    const step = lastAt == null ? 0 : Math.max(0, now - lastAt);
    const since = lastAt ?? now;
    const freshActivity = Boolean(openInternet)
      || iv.overlap(result.quorum.impaired, since, now) > 0
      || internet.some((label) => (tl[label]?.replies || []).some((r) => r.wall > since && r.wall <= now && r.rttMs > opt.degradedMs));
    if (!run && active.length) {
      run = { since: Math.min(...active.map((t) => t.start)), quietS: 0, quietStart: null, triggers: active };
    } else if (run) {
      run.triggers = active;
      if (active.length) run.since = Math.min(run.since, ...active.map((t) => t.start));
      if (freshActivity) {
        run.quietS = 0;
        run.quietStart = null;
      } else if (quorumKnownNow) {
        // The quiet begins at the first measured moment after the last fresh activity.
        if (run.quietStart == null) run.quietStart = now;
        else run.quietS += step;
        if (run.quietS >= opt.windowS) {
          recovery = { kind: 'unreliable', at: run.quietStart, sinceS: run.quietStart - run.since, endedAt: now };
          floor = now;
          run = null;
        }
      }
    }

    if (!status && run && quorumKnownNow) {
      const stalling = run.triggers?.find((t) => t.kind === 'stalling_now');
      const repeated = run.triggers?.find((t) => t.kind === 'repeated');
      const worstMs = Math.max(0, ...internet.flatMap((l) => (tl[l]?.replies || []).filter((r) => r.wall >= now - opt.windowS).map((r) => r.rttMs)));
      const longest = Math.max(0, ...result.incidents.filter((i) => i.type === 'internet' && (i.closedAt ?? now) >= now - opt.windowS).map((i) => i.impairedS ?? i.spanS));
      status = stalling
        ? { status: 'unreliable', mode: 'stalling_now', since: stalling.start, replyS: Math.max(0, ...knownTargets.map((l) => silence[l])) }
        : { status: 'unreliable', mode: 'run', since: run.since, stalls: repeated ? repeated.count : null, longestS: longest || null, worstReplyS: worstMs > opt.degradedMs ? worstMs / 1000 : null };
    }
    if (!status) {
      const slow = open('slow').pop();
      if (slow && quorumKnownNow) {
        const medians = internet.map((l) => lastRttMs(tl[l])).filter((x) => x != null).sort((a, b) => a - b);
        status = { status: 'slow', since: slow.start, rttMs: medians.length ? medians[Math.floor(medians.length / 2)] : null };
      }
    }
    if (!status && !quorumKnownNow) status = { status: 'not_measuring' };
    if (!status) status = { status: 'working' };

    // A problem that just ended: its recovery line, once.
    // Recovery lines. A problem that ends into a measured status leaves one; a new problem clears it.
    const measured = status.status !== 'not_measuring';
    const problem = !['working', 'not_measuring'].includes(status.status);
    if (previous && previous.status === 'websites' && status.status !== 'websites' && measured) {
      recovery = { kind: 'websites', at: now, sinceS: now - previous.since, endedAt: now };
    }
    if (problem) recovery = null;
    if (status.status === 'working') {
      if (recovery && now - recovery.endedAt <= opt.recoveryShowS) status.recovery = recovery;
      else if (lastProblem && now - lastProblem.at <= 86400) status.lastProblem = lastProblem;
    }

    // The technical line for the operator: the open Internet incident's verdict and first-hop finding.
    if (openInternet) {
      status.technical = { verdict: openInternet.verdict, since: openInternet.start, firstHop: openInternet.firstHop?.finding ?? null };
    }
    status.at = now;
    previous = status;
    lastAt = now;
    return status;
  }

  // Tuned options (lib/settings.js) apply from the next update on; a key left out returns to its default.
  function setOptions(options) { Object.assign(opt, DEFAULTS, options); }

  return { update, setOptions, current: () => previous, run: () => run };
}

module.exports = { DEFAULTS, createStatusTracker, liveSilence };
