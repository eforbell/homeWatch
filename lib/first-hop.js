'use strict';

// Finding the ISP's first hop (docs/plan-phase-1.md, "Finding the ISP's first hop").
//
// The home server's route table only knows the router (NAT), so the first hop is found from the outside:
// `tracepath -n -m 3 1.1.1.1`. TTL 1 must be the LAN gateway; the first hop is whatever answers at TTL 2 and
// nothing else. A silent or ambiguous TTL 2 leaves it undiscovered: a farther router is never substituted.
//
//   - Discovery runs at start, every hour, after an Internet incident closes, and when the default route changes.
//     It is skipped while an Internet incident is open (silence then is what the hop is there to measure).
//   - The last validated hop keeps being probed through silence. It is replaced or dropped only when the
//     default route changes, a different hop is validated at TTL 2, or rediscovery has failed for 7 days in a row
//     outside incidents.
//   - A pinned address (the Settings override) is used only once it has answered at TTL 2 on the current default
//     route; a route change suspends it until it validates again.
//
// Every validation, change and drop is a { type: 'first_hop', wall, address, route } record (address null when
// undiscovered): the classifier treats a different address or route as a change, and replay reads it from
// raw/<day>/_context.ndjson.

const { execFile } = require('child_process');

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

// TTL -> the set of addresses that answered there, from tracepath (" 2:  72.31.136.193   22.853ms") or
// traceroute (" 2  72.31.136.193  11.7 ms", " 2  *") output. "[LOCALHOST]", "no reply" and "*" are not answers.
function parseTrace(output) {
  const hops = new Map();
  for (const line of String(output || '').split('\n')) {
    const m = /^\s*(\d+)\??:?\s+(\S+)/.exec(line);
    if (!m) continue;
    const ttl = Number(m[1]);
    if (!hops.has(ttl)) hops.set(ttl, new Set());
    if (IPV4.test(m[2])) hops.get(ttl).add(m[2]);
  }
  return hops;
}

// The first hop from a trace: TTL 1 must be exactly the gateway, TTL 2 exactly one address. Otherwise null, with
// the reason.
function firstHopFromTrace(hops, gateway) {
  const one = hops.get(1) || new Set();
  if (one.size !== 1 || !one.has(gateway)) return { address: null, reason: 'ttl1_not_gateway' };
  const two = hops.get(2) || new Set();
  if (two.size === 0) return { address: null, reason: 'ttl2_silent' };
  if (two.size > 1) return { address: null, reason: 'ttl2_ambiguous' };
  return { address: [...two][0], reason: null };
}

// `ip -4 route show default` → "via 192.168.1.1 dev eno1": the part that identifies the route.
function parseRoute(output) {
  const m = /^default via (\S+) dev (\S+)/m.exec(String(output || ''));
  return m ? `via ${m[1]} dev ${m[2]}` : null;
}

function run(command, args, timeoutMs) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, encoding: 'utf8' }, (error, stdout) => resolve(error && !stdout ? null : stdout));
  });
}

// 8 s: under the 10 s shutdown limit, so a trace in flight never turns a clean stop into a forced exit.
const defaultTrace = (target) => (process.platform === 'darwin'
  ? run('/usr/sbin/traceroute', ['-n', '-m', '3', '-q', '1', '-w', '2', target], 8000)
  : run('tracepath', ['-n', '-m', '3', target], 8000));
const defaultRoute = () => (process.platform === 'darwin'
  ? run('/sbin/route', ['-n', 'get', 'default'], 3000).then((out) => {
    const gw = /gateway:\s*(\S+)/.exec(out || '');
    const dev = /interface:\s*(\S+)/.exec(out || '');
    return gw && dev ? `via ${gw[1]} dev ${dev[1]}` : null;
  })
  : run('ip', ['-4', 'route', 'show', 'default'], 3000).then(parseRoute));

function createFirstHop({
  gateway,
  target = '1.1.1.1',
  trace = defaultTrace,
  readRoute = defaultRoute,
  now = () => Date.now() / 1000,
  incidentOpen = () => false,
  onChange = () => {},
  record = () => {},
  pin = null,
  failLimitS = 7 * 86400,
  initial = null,              // { address, route } in force before a restart (the last first_hop event)
} = {}) {
  // A restart keeps the hop it had: the caller starts the probe with it, and discovery revalidates it (or keeps
  // it through silence) like any other.
  let address = initial && IPV4.test(initial.address || '') ? initial.address : null;
  let route = address ? initial.route ?? null : null; // the default route it was validated on
  let failingSince = null;     // first failed rediscovery outside incidents, since the last success
  let pinned = pin && IPV4.test(pin) ? pin : null;
  // route -> Set of addresses that answered at TTL 2 on it. Not kept across restarts: after one, a pin is used
  // again only once it has answered at TTL 2 (the discovered hop is used until then), as the plan allows.
  const seen = new Map();
  let running = null;

  function use(next, reason) {
    const previous = address;
    address = next;
    record({ type: 'first_hop', wall: now(), address: next, route, previous, reason, pinned: Boolean(pinned && next === pinned) });
    if (next !== previous) onChange(next);
  }

  async function discover(reason) {
    if (running) return running;
    running = (async () => {
      const currentRoute = await readRoute();
      // A failed route read is not a route change: keep everything as it is.
      if (currentRoute == null && route != null) return { address, reason: 'route_unreadable' };
      const routeChanged = currentRoute !== route;
      if (routeChanged) {
        // A new route: what was validated on the old one no longer counts, including a pin's earlier answers on
        // the route now in force (A to B and back to A: the pin must answer again).
        route = currentRoute;
        failingSince = null;
        if (route) seen.delete(route);
      } else if (incidentOpen() && reason !== 'start') {
        return { skipped: 'incident_open', address };
      }
      // TTL 1 must be the router the route goes through (a router change brings a new gateway address).
      const via = /^via (\S+)/.exec(route || '');
      const gw = via ? via[1] : gateway;
      if (!gw || !route) {
        if (address != null) use(null, 'no_route');
        return { address, reason: 'no_route' };
      }
      const found = firstHopFromTrace(parseTrace(await trace(target)), gw);
      if (found.address) {
        if (!seen.has(route)) seen.set(route, new Set());
        seen.get(route).add(found.address);
        failingSince = null;
        const choice = pinned && seen.get(route).has(pinned) ? pinned : found.address;
        const why = routeChanged ? 'route_changed' : choice !== address ? (address == null ? 'discovered' : 'changed')
          : choice === found.address ? 'revalidated' : 'pinned';
        use(choice, why); // one change on a route change: the sender restarts once
        return { address, reason: null };
      }
      // Nothing validated on a new route: whatever was validated on the old one is dropped.
      if (routeChanged) {
        if (address != null) use(null, 'route_changed');
        return { address, reason: found.reason };
      }
      // Silent or ambiguous: keep a validated hop through it, for up to failLimitS of failures outside incidents.
      if (!incidentOpen()) failingSince = failingSince ?? now();
      if (address != null && failingSince != null && now() - failingSince >= failLimitS) use(null, 'rediscovery_failed');
      return { address, reason: found.reason };
    })();
    try {
      return await running;
    } finally {
      running = null;
    }
  }

  // Checks the default route; rediscovers at once when it changed.
  async function checkRoute() {
    const currentRoute = await readRoute();
    if (currentRoute != null && currentRoute !== route) return discover('route_change');
    return null;
  }

  return {
    discover,
    checkRoute,
    current: () => ({ address, route, pinned }),
    // The Settings override: an IPv4 address, or null for automatic. Takes effect at the next discovery, and only
    // once it has answered at TTL 2 on the current route.
    setPin(value) {
      if (value != null && !IPV4.test(value)) throw new Error(`a pinned first hop must be an IPv4 address, not '${value}'`);
      pinned = value;
    },
    seenOnRoute: () => [...(seen.get(route) || [])],
  };
}

module.exports = { createFirstHop, firstHopFromTrace, parseRoute, parseTrace };
