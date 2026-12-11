'use strict';

// The household answer's words: fixed text with numbers filled in, never generated (docs/plan-phase-1.md, "The
// household answer"). Times are in the household timezone, as people say them ("3:42 pm").

function clock(epochS, timeZone) {
  return new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: '2-digit', hour12: true })
    .format(new Date(epochS * 1000)).replace(' AM', ' am').replace(' PM', ' pm');
}

function sameDay(a, b, timeZone) {
  const day = (t) => new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t * 1000));
  return day(a) === day(b);
}

// "45 s", "12 minutes", "1 hour 5 minutes"
function duration(seconds) {
  const s = Math.max(0, Math.round(seconds));
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} minute${m === 1 ? '' : 's'}`;
  const h = Math.floor(m / 60);
  const rest = m % 60;
  return `${h} hour${h === 1 ? '' : 's'}${rest ? ` ${rest} minute${rest === 1 ? '' : 's'}` : ''}`;
}

function ago(since, now) {
  return duration(now - since);
}

// { headline, sentence, tone } for a status from lib/status.js. tone: ok | warn | bad | unknown.
function statusText(status, { timeZone = 'UTC' } = {}) {
  const now = status.at;
  const at = (t) => clock(t, timeZone);
  switch (status.status) {
    case 'home_network':
      return status.mode === 'silent'
        ? { tone: 'bad', headline: 'Home network problem', sentence: `Our home network can't reach the router, so Home Watch can't check the internet past it. Started about ${at(status.since)}.` }
        : { tone: 'warn', headline: 'Home network slow', sentence: `The connection to our router is very slow, so the internet will seem slow or broken too. Started about ${at(status.since)}.` };
    case 'down':
      return status.locality === 'beyond_router'
        ? { tone: 'bad', headline: 'Down', sentence: `The internet is down. It seems to have started at ${at(status.since)}, ${ago(status.since, now)} ago. The router answers locally. The problem could be at its internet connection or farther out.` }
        : { tone: 'bad', headline: 'Down', sentence: `The internet is down. It seems to have started at ${at(status.since)}. Home Watch can't tell yet whether it's our network or past it.` };
    case 'websites':
      if (status.kind === 'router_dns') return { tone: 'warn', headline: 'Websites not loading', sentence: `Connected, but the router's name lookups are failing. Devices using other DNS may still work. Started at ${at(status.since)}.` };
      if (status.kind === 'web') return { tone: 'warn', headline: 'Websites not loading', sentence: `Connected, and name lookups work, but secure websites aren't loading. Started at ${at(status.since)}.` };
      return { tone: 'warn', headline: 'Websites not loading', sentence: `Connected, but looking up website names is failing, so most websites won't load. Started at ${at(status.since)}.` };
    case 'unreliable': {
      if (status.mode === 'stalling_now') {
        return { tone: 'warn', headline: 'Stalling', sentence: `The internet is stalling right now: replies are taking ${duration(status.replyS || 0)}. It seems to have started at ${at(status.since)}.` };
      }
      const parts = [`The internet is unreliable since ${at(status.since)}.`];
      if (status.stalls) parts.push(`It keeps stalling: ${status.stalls} times in the last 15 minutes${status.longestS ? `, the longest ${duration(status.longestS)}` : ''}.`);
      if (status.worstReplyS) parts.push(`Some replies took over ${Math.floor(status.worstReplyS)} s.`);
      return { tone: 'warn', headline: 'Unreliable', sentence: parts.join(' ') };
    }
    case 'slow':
      return { tone: 'warn', headline: 'Slow', sentence: `The internet is working, but slow.${status.rttMs ? ` Replies take about ${status.rttMs >= 1000 ? `${(status.rttMs / 1000).toFixed(1)} s` : `${Math.round(status.rttMs)} ms`}.` : ''}` };
    case 'not_measuring':
      return { tone: 'unknown', headline: "Can't tell", sentence: "Home Watch can't tell right now. It isn't getting enough measurements." };
    default: {
      const r = status.recovery;
      if (r?.kind === 'down') return { tone: 'ok', headline: 'Working', sentence: `The internet is working. Back since ${at(r.at)}, after ${duration(r.sinceS)} down.` };
      if (r?.kind === 'unreliable') return { tone: 'ok', headline: 'Working', sentence: `The internet is working. Steady again since ${at(r.at)}, after ${duration(r.sinceS)} of stalls.` };
      if (r?.kind === 'websites') return { tone: 'ok', headline: 'Working', sentence: `The internet is working. Websites loading again since ${at(r.at)}.` };
      const p = status.lastProblem;
      if (p) return { tone: 'ok', headline: 'Working', sentence: `The internet is working. Last problem: ${at(p.at)}${sameDay(p.at, now, timeZone) ? ' today' : ' yesterday'}, ${duration(p.durationS)}.` };
      return { tone: 'ok', headline: 'Working', sentence: 'The internet is working.' };
    }
  }
}

module.exports = { clock, duration, statusText };
