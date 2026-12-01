'use strict';

// The Rooms section (docs/plan-phase-2.md, "The page"): one card per room, from its probes' last 15 minutes.
//
//   Smooth            every reporting device's connection to the house is clean
//   Spiky             a device's isn't (spikes, jitter, gaps or loss over the defaults), while the house internet is clean
//   Internet          the house internet was impaired in the window; the room's connections are clean
//   Spiky + internet  both
//   Quiet             none of the room's probes has reported in the last 5 minutes (off, asleep or away)
//
// "The connection to the house" is the probe's home-server target. Minutes merge the way phase 2's hours will:
// exact counts, the 48-bucket histogram, jitter as a sum and a pair count, and loss runs joined across a minute
// boundary only between consecutive slots of the same clock epoch.

const iv = require('./intervals');
const { percentile } = require('./summary');

const WINDOW_S = 15 * 60;
const QUIET_S = 5 * 60;
// "Clean" (the plan's starting defaults; they join the tunable settings later): no gap of a second or more, spikes
// under 2% of answered round trips, jitter under 10 ms, and under 2% of sends lost.
const CLEAN = Object.freeze({ gapS: 1, spikeShare: 0.02, jitterMs: 10, lossShare: 0.02 });
const SIGNAL = [[-60, 'Strong'], [-70, 'Fair']]; // dBm at or above; anything weaker is Weak
const WIFI_FRESH_S = 5 * 60;

// Adds one device's minute rows for one target. Rows are ordered by epoch and first slot; a pair (jitter) or a run
// (loss) crosses a minute boundary only when the earlier minute's last slot and the later one's first are
// consecutive in the same epoch.
function mergeProbeMinutes(rows) {
  const out = { minutes: 0, scheduled: 0, answered: 0, timedOut: 0, missed: 0, notMeasuring: 0, spikes: 0,
    jitterSum: 0, jitterPairs: 0, hist: {}, minRtt: null, maxRtt: null, lossRunMax: 0 };
  // Within an epoch the probe's own minute start is always in time order (slot numbers of two runs needn't be).
  const sorted = [...rows].sort((a, b) => a.epoch - b.epoch || (a.probeT ?? a.t) - (b.probeT ?? b.t));
  let prev = null;
  let carry = 0; // timeouts running into the end of the previous minute
  for (const r of sorted) {
    out.minutes += 1;
    for (const k of ['scheduled', 'answered', 'timedOut', 'missed', 'notMeasuring', 'spikes', 'jitterPairs']) out[k] += r[k] || 0;
    out.jitterSum += r.jitterSum || 0;
    for (const [b, n] of Object.entries(r.hist || {})) out.hist[b] = (out.hist[b] || 0) + n;
    if (r.minRtt != null) out.minRtt = out.minRtt == null ? r.minRtt : Math.min(out.minRtt, r.minRtt);
    if (r.maxRtt != null) out.maxRtt = out.maxRtt == null ? r.maxRtt : Math.max(out.maxRtt, r.maxRtt);
    const joined = prev && prev.epoch === r.epoch && prev.last && r.first && r.first.slot === prev.last.slot + 1;
    if (joined && prev.last.outcome === 'answered' && r.first.outcome === 'answered'
      && Number.isFinite(prev.last.rttMs) && Number.isFinite(r.first.rttMs)) {
      out.jitterSum += Math.abs(r.first.rttMs - prev.last.rttMs);
      out.jitterPairs += 1;
    }
    const start = (joined ? carry : 0) + (r.lossRunStart || 0);
    out.lossRunMax = Math.max(out.lossRunMax, r.lossRunMax || 0, start);
    // A minute that timed out from end to end carries the run on; otherwise its own tail does.
    carry = (r.lossRunStart || 0) === (r.scheduled || 0) && r.scheduled ? start : (r.lossRunEnd || 0);
    prev = r;
  }
  out.jitterSum = Math.round(out.jitterSum * 1000) / 1000;
  return out;
}

// The numbers a card shows for a merged target, and whether it's clean. intervalS is that target's send interval
// (a gap is that many seconds per consecutive timeout).
function judge(merged, intervalS) {
  const measured = merged.answered + merged.timedOut;
  if (!measured) return null;
  const median = percentile(merged.hist, 50);
  const jitterMs = merged.jitterPairs ? merged.jitterSum / merged.jitterPairs : null;
  const spikeShare = merged.answered ? merged.spikes / merged.answered : 0;
  const lossShare = merged.timedOut / measured;
  const gapS = merged.lossRunMax * intervalS;
  const clean = gapS < CLEAN.gapS && spikeShare < CLEAN.spikeShare && (jitterMs == null || jitterMs < CLEAN.jitterMs) && lossShare < CLEAN.lossShare;
  const round1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
  return {
    minutes: merged.minutes,
    sends: measured,
    answered: merged.answered,
    medianMs: median == null || median === Infinity ? null : round1(median),
    jitterMs: round1(jitterMs),
    maxMs: round1(merged.maxRtt),
    spikes: merged.spikes,
    spikeShare: Math.round(spikeShare * 10000) / 10000,
    lossShare: Math.round(lossShare * 10000) / 10000,
    gapS: Math.round(gapS * 10) / 10,
    clean,
  };
}

function signalWord(rssiDbm) {
  if (rssiDbm == null) return null;
  for (const [floor, word] of SIGNAL) if (rssiDbm >= floor) return word;
  return 'Weak';
}

// The access point a Wi-Fi reading is near: by radio id when the probe could read one, else by channel and band
// when exactly one access point lists them (a Mac can only report the channel). Channel numbers repeat across
// bands, so a reading without its band matches nothing by channel.
function accessPointFor(wifi, accessPoints) {
  if (!wifi || wifi.link !== 'wifi') return null;
  if (wifi.bssid) {
    const byRadio = accessPoints.find((a) => (a.bssids || []).includes(wifi.bssid));
    if (byRadio) return byRadio;
  }
  if (wifi.channel == null || !wifi.band) return null;
  const byChannel = accessPoints.filter((a) => (a.channels || []).some((c) => c.channel === wifi.channel && c.band === wifi.band));
  return byChannel.length === 1 ? byChannel[0] : null;
}

// The whole section. layout: topology.describe({ full: true }); minutes: probe minute rows in [now - 15 min, now);
// live(id): the ingest's last report for a device; internet: { impaired, known } interval sets from the collector's
// latest analysis (impaired: the quorum's impaired time inside internet incidents, so a blip too short to be an
// incident doesn't mark every room; null when there's no analysis yet); intervalsS: the probes' send intervals.
//
// A device is placed in the room of the access point it's near, when that's known, else in its home room (the
// plan's Topology decision): a laptop carried upstairs measures upstairs. Only what the page shows is returned: no
// addresses, radio ids or channel numbers (an access point's channels are for parents).
function roomsView({ layout, minutes, live, internet, now, intervalsS, spikeMs }) {
  const from = now - WINDOW_S;
  const byDevice = new Map();
  for (const row of minutes) {
    if (row.t < from || row.t >= now) continue;
    if (!byDevice.has(row.device)) byDevice.set(row.device, []);
    byDevice.get(row.device).push(row);
  }
  const house = internet
    ? { impairedS: Math.round(iv.overlap(internet.impaired, from, now)), knownS: Math.round(iv.overlap(internet.known, from, now)) }
    : null;
  const internetImpaired = Boolean(house && house.impairedS > 0);
  const roomIds = new Set(layout.rooms.map((r) => r.id));
  const roomName = (id) => layout.rooms.find((r) => r.id === id)?.name ?? null;

  function device(d) {
    const status = live(d.id) || null;
    // Reporting: heard from in the last 5 minutes and not known to be elsewhere. "unknown" (re-checking the network
    // after a change, for a few seconds) still counts: its minutes are from home.
    const reporting = Boolean(status && status.lastHeard >= now - QUIET_S && status.state !== 'away' && status.state !== 'new_router');
    const rows = byDevice.get(d.id) || [];
    const of = (target) => rows.filter((r) => r.target === target);
    // The Wi-Fi reading, only while reporting from home, and only if recent (its time corrected by the device's
    // clock offset when known).
    const w = reporting && status.wifi ? status.wifi : null;
    const wifiT = w && w.t != null ? w.t + (status.offset?.offsetS ?? 0) : null;
    const wifi = w && (wifiT == null || wifiT >= now - WIFI_FRESH_S) ? w : null;
    const onWifi = Boolean(wifi && wifi.link === 'wifi');
    const ap = accessPointFor(wifi, layout.accessPoints);
    const homeRoomId = roomIds.has(d.homeRoomId) ? d.homeRoomId : null;
    const roomId = ap && roomIds.has(ap.roomId) ? ap.roomId : homeRoomId;
    const merged = mergeProbeMinutes(of('home-server'));
    return {
      id: d.id,
      roomId,
      name: d.name,
      platform: d.platform,
      reporting,
      state: status ? status.state : null,
      lastHeard: status ? status.lastHeard : null,
      // Set when it's measuring somewhere other than its home room: the home room's name, for "usually in …".
      usuallyIn: roomId !== homeRoomId ? roomName(homeRoomId) ?? 'no room' : null,
      link: wifi ? wifi.link : null,
      band: onWifi ? wifi.band : null,
      signal: onWifi ? signalWord(wifi.rssiDbm) : null,
      accessPoint: ap ? ap.name : null,
      house: judge(merged, intervalsS.homeServer),
      router: judge(mergeProbeMinutes(of('lan-gateway')), intervalsS.lanGateway),
      internet: judge(mergeProbeMinutes(of('internet')), intervalsS.internet),
      merged,
    };
  }

  const probes = layout.devices.filter((d) => d.kind === 'room' && d.status === 'active').map(device);
  function room(id, name) {
    const devices = probes.filter((d) => d.roomId === id);
    const active = devices.filter((d) => d.reporting && d.house);
    let status;
    if (!devices.length) status = 'empty';
    else if (!active.length) status = 'quiet';
    else {
      const spiky = active.some((d) => !d.house.clean);
      status = spiky && internetImpaired ? 'spiky_internet' : spiky ? 'spiky' : internetImpaired ? 'internet' : 'smooth';
    }
    // The room's connection: every reporting device's minutes added together.
    const together = judge(mergeAll(active.map((d) => d.merged)), intervalsS.homeServer);
    // (roomId and the merged totals only place and add up the devices; the page doesn't need them.)
    return { id, name, status, house: together, devices: devices.map(({ merged, roomId, ...rest }) => rest) };
  }
  const rooms = layout.rooms.map((r) => room(r.id, r.name));
  const unplaced = room(null, null);
  if (unplaced.devices.length) rooms.push(unplaced);
  return { generatedAt: now, windowS: WINDOW_S, quietS: QUIET_S, spikeMs, clean: CLEAN, internet: house, rooms };
}

// Several devices' merged totals added (no boundary pairs between devices).
function mergeAll(list) {
  const out = { minutes: 0, scheduled: 0, answered: 0, timedOut: 0, missed: 0, notMeasuring: 0, spikes: 0,
    jitterSum: 0, jitterPairs: 0, hist: {}, minRtt: null, maxRtt: null, lossRunMax: 0 };
  for (const m of list) {
    for (const k of ['minutes', 'scheduled', 'answered', 'timedOut', 'missed', 'notMeasuring', 'spikes', 'jitterSum', 'jitterPairs']) out[k] += m[k];
    for (const [b, n] of Object.entries(m.hist)) out.hist[b] = (out.hist[b] || 0) + n;
    if (m.minRtt != null) out.minRtt = out.minRtt == null ? m.minRtt : Math.min(out.minRtt, m.minRtt);
    if (m.maxRtt != null) out.maxRtt = out.maxRtt == null ? m.maxRtt : Math.max(out.maxRtt, m.maxRtt);
    out.lossRunMax = Math.max(out.lossRunMax, m.lossRunMax);
  }
  return out;
}

module.exports = { CLEAN, QUIET_S, WINDOW_S, accessPointFor, judge, mergeProbeMinutes, roomsView, signalWord };
