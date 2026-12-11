'use strict';

// The Rooms section (docs/plan-phase-2.md, "The page"): one card per room, from its probes' last 15 minutes.
//
//   Smooth            every judged device's connection to the house is clean
//   Spiky             a device's isn't (spikes, jitter, gaps or loss over the defaults), while the house internet is clean
//   Internet          the house internet was impaired in the window; the room's connections are clean
//   Spiky + internet  both
//   Quiet             none of the room's probes has reported in the last 5 minutes (off, asleep or away)
//   Few               probes are reporting, but none has measured for MIN_MINUTES of the window (a Mac waking for
//                     a moment to fetch mail, or just dozing off): too little to judge
//
// (The page shows a pill per trouble: Local lag or Local dropouts, and Slow internet; else Good local connection, Probe
// offline, Not enough data or No probe. The status names here are the API's and stay as they are.)
//
// "The connection to the house" is the probe's home-server target. Minutes merge the way phase 2's hours will:
// exact counts, the 48-bucket histogram, jitter as a sum and a pair count, and loss runs joined across a minute
// boundary only between consecutive slots of the same clock epoch.

const iv = require('./intervals');
const { percentile } = require('./summary');

const WINDOW_S = 15 * 60;
const QUIET_S = 5 * 60;
const MIN_MINUTES = 5; // of the 15: less is a Mac waking briefly or going to sleep, not enough to call a room laggy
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
    if (r.answered || r.timedOut) out.minutes += 1;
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
  // The histogram reports an upper edge; never display an estimate above the observed worst.
  const round1 = (x) => (x == null ? null : Math.round(x * 10) / 10);
  const estimate = (p) => {
    const edge = percentile(merged.hist, p);
    return Number.isFinite(edge) ? round1(Math.min(edge, merged.maxRtt ?? Infinity)) : null;
  };
  const jitterMs = merged.jitterPairs ? merged.jitterSum / merged.jitterPairs : null;
  const spikeShare = merged.answered ? merged.spikes / merged.answered : 0;
  const lossShare = merged.timedOut / measured;
  const gapS = merged.lossRunMax * intervalS;
  const clean = gapS < CLEAN.gapS && spikeShare < CLEAN.spikeShare && (jitterMs == null || jitterMs < CLEAN.jitterMs) && lossShare < CLEAN.lossShare;
  return {
    minutes: merged.minutes,
    sends: measured,
    answered: merged.answered,
    medianMs: estimate(50),
    p95Ms: estimate(95),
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
// bands, so a reading without its band matches nothing by channel. byChannel: false while the device isn't known to
// be home (state "unknown", re-checking the network): any network's access point can be on the same channel.
function accessPointFor(wifi, accessPoints, { byChannel = true } = {}) {
  if (!wifi || wifi.link !== 'wifi') return null;
  if (wifi.bssid) {
    const byRadio = accessPoints.find((a) => (a.bssids || []).includes(wifi.bssid));
    if (byRadio) return byRadio;
  }
  if (!byChannel || wifi.channel == null || !wifi.band) return null;
  const onChannel = accessPoints.filter((a) => (a.channels || []).some((c) => c.channel === wifi.channel && c.band === wifi.band));
  return onChannel.length === 1 ? onChannel[0] : null;
}

// The whole section. layout: topology.describe({ full: true }); minutes: probe minute rows in [now - 15 min, now);
// live(id): the ingest's last report for a device; internet: { impaired, known } interval sets from the collector's
// latest analysis (impaired: the quorum's impaired time inside internet incidents, so a blip too short to be an
// incident doesn't mark every room; null when there's no analysis yet); intervalsS: the probes' send intervals.
//
// A device is placed in the room of the access point it's near, when that's known, else in its home room (the
// plan's Topology decision): a laptop carried upstairs measures upstairs. Only what the page shows is returned: no
// addresses, radio ids or channel numbers (an access point's channels are for parents).
function roomsView({ layout, minutes, readings, live, internet, now, intervalsS, spikeMs, homeServerKnown = true }) {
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
    // The Wi-Fi reading, only while reporting from home, and only if recent (its time corrected by the device's
    // clock offset when known).
    const w = reporting && status.wifi ? status.wifi : null;
    const wifiT = w && w.t != null ? w.t + (status.offset?.offsetS ?? 0) : null;
    const wifi = w && (wifiT == null || wifiT >= now - WIFI_FRESH_S) ? w : null;
    const onWifi = Boolean(wifi && wifi.link === 'wifi');
    const ap = accessPointFor(wifi, layout.accessPoints, { byChannel: status?.state === 'home' });
    const homeRoomId = roomIds.has(d.homeRoomId) ? d.homeRoomId : null;
    // Use the same batch placement as History. A laptop arriving here must not bring
    // the old room's slow minutes with it, even when the link is now wired.
    const where = readings && placer(readings.get(d.id) || [], layout, homeRoomId);
    // A recheck or a missing radio reading can leave a visitor without a live AP match.
    // Keep History's last room then, but never revive an old AP name or override a known move.
    const uncertain = reporting && !ap && (!wifi || (onWifi && status.state === 'unknown'));
    const lastRoom = uncertain ? where?.placed.at(-1)?.roomId : null;
    const roomId = ap && roomIds.has(ap.roomId) ? ap.roomId : lastRoom ?? homeRoomId;
    const here = where ? rows.filter((row) => where.at(row) === roomId) : rows;
    const of = (target) => here.filter((r) => r.target === target);
    const merged = mergeProbeMinutes(of('home-server'));
    const radio = onWifi && status.state === 'home' && wifiT != null && wifiT <= now + 5 ? wifi : null;
    return {
      id: d.id,
      roomId,
      name: d.name,
      platform: d.platform,
      homeRoomId,
      reporting,
      state: status ? status.state : null,
      lastHeard: status ? status.lastHeard : null,
      // Set when it's measuring somewhere other than its home room: the home room's name, for "usually in …".
      usuallyIn: roomId !== homeRoomId ? roomName(homeRoomId) ?? 'no room' : null,
      link: wifi ? wifi.link : null,
      band: onWifi ? wifi.band : null,
      signal: onWifi ? signalWord(wifi.rssiDbm) : null,
      // Some Macs report zero when a radio measurement is unavailable.
      snrDb: radio?.rssiDbm < 0 && radio.noiseDbm < 0 ? Math.round(radio.rssiDbm - radio.noiseDbm) : null,
      txRateMbps: radio?.txRateMbps > 0 ? radio.txRateMbps : null,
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
    const reporting = devices.filter((d) => d.reporting && d.house);
    const active = reporting.filter((d) => d.house.minutes >= MIN_MINUTES);
    let status;
    if (!devices.length) status = 'empty';
    // A probe that reports but has no readings of the house yet isn't offline: there's just nothing to judge.
    else if (!devices.some((d) => d.reporting)) status = 'quiet';
    else if (!active.length) status = 'few';
    else {
      const spiky = active.some((d) => !d.house.clean);
      status = spiky && internetImpaired ? 'spiky_internet' : spiky ? 'spiky' : internetImpaired ? 'internet' : 'smooth';
    }
    // The room's connection: every reporting device's minutes added together.
    const together = judge(mergeAll(active.map((d) => d.merged)), intervalsS.homeServer);
    // Probes that usually live here but are measuring from another room right now (so the room isn't "no probe").
    const elsewhere = id == null ? [] : probes.filter((d) => d.reporting && d.roomId !== id && roomIds.has(d.homeRoomId) && d.homeRoomId === id)
      .map((d) => ({ name: d.name, room: roomName(d.roomId) }));
    // Whether the room has a history to show: a probe lives here (wherever it is now) or is measuring here.
    const homed = probes.filter((d) => d.homeRoomId === id).length;
    // (roomId and the merged totals only place and add up the devices; the page doesn't need them.)
    return { id, name, status, house: together, elsewhere, homed, devices: devices.map(({ merged, roomId, homeRoomId, ...rest }) => rest) };
  }
  const rooms = layout.rooms.map((r) => room(r.id, r.name));
  const unplaced = room(null, null);
  if (unplaced.devices.length) rooms.push(unplaced);
  return { generatedAt: now, windowS: WINDOW_S, quietS: QUIET_S, minMinutes: MIN_MINUTES, spikeMs, clean: CLEAN, homeServerKnown, internet: house, rooms };
}

// The house internet as the banner judges it, from the collector's latest analysis: the quorum's impaired time
// inside internet incidents (an incident still open runs to the analysis's end), and the time it was known. null
// before the first analysis.
function internetFrom(result) {
  if (!result) return null;
  const spans = iv.normalize(result.incidents.filter((i) => i.type === 'internet').map((i) => [i.start, i.closedAt ?? result.now]));
  return { impaired: iv.intersect(result.quorum.impaired, spans), known: iv.subtract([[result.from, result.now]], result.quorum.unknown) };
}

// Where a device was, from its reports' readings (ingest.readings, in time order): the room of the access point it
// was near, else its home room (an access point that isn't in the list, as the live card does); nowhere while away
// or behind a different router. A reading that can't tell (no Wi-Fi reading; re-checking the network with no radio
// id to go by) keeps the place before it and is no access-point change: a one-minute "unknown" doesn't flip a
// laptop back to its home room. A minute is placed by its own batch's reading, else by the nearest within
// WIFI_FRESH_S, else its home room.
function placer(readings, layout, homeRoomId) {
  const roomIds = new Set(layout.rooms.map((r) => r.id));
  let room = homeRoomId;
  const placed = readings.map((r) => {
    let label = null;
    if (r.state === 'away') { room = null; label = { kind: 'away' }; }
    else if (r.state === 'new_router') room = null;
    else if (r.wifi && r.wifi.link === 'wired') { room = homeRoomId; label = { kind: 'wired' }; }
    else if (r.wifi) {
      const ap = accessPointFor(r.wifi, layout.accessPoints, { byChannel: r.state === 'home' });
      if (ap) { room = roomIds.has(ap.roomId) ? ap.roomId : homeRoomId; label = { kind: 'wifi', accessPoint: ap.name }; }
      else if (r.state === 'home') { room = homeRoomId; label = { kind: 'wifi', accessPoint: null }; }
      else if (room === null) room = homeRoomId; // re-checking, just back from away: home until a reading says otherwise
    }
    return { t: r.t, batch: r.batch, roomId: room, label };
  });
  const byBatch = new Map(placed.filter((p) => p.batch).map((p) => [p.batch, p]));
  function at(row) {
    const own = row.batch && byBatch.get(row.batch);
    if (own) return own.roomId;
    const t = row.t + 60;
    let lo = 0;
    let hi = placed.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (placed[mid].t < t) lo = mid + 1; else hi = mid; }
    const near = [placed[lo - 1], placed[lo]].filter((p) => p && Math.abs(p.t - t) <= WIFI_FRESH_S)
      .sort((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t))[0];
    return near ? near.roomId : homeRoomId;
  }
  return { at, placed };
}

// A room's detail (GET api/rooms/:id/history): each probe's connection to the house in [from, to), in bins of binS,
// on the same time axis as the house internet strip, with its access-point changes. A device appears if it usually
// lives here or measured from here at some point. A bin holds the minutes measured from this room ("here"); a bin it
// spent only in another room is marked elsewhere; a bin with nothing is left out (off, asleep, or not yet enrolled).
// readings: ingest.readings for the same span (a little wider is fine). Only names leave: no radio ids or channels.
function roomHistory({ layout, roomId, minutes, readings, from, to, binS, intervalsS, spikeMs }) {
  const room = layout.rooms.find((r) => r.id === roomId);
  if (!room) return null;
  const roomIds = new Set(layout.rooms.map((r) => r.id));
  const roomName = (id) => layout.rooms.find((r) => r.id === id)?.name ?? null;
  const rows = new Map();
  for (const row of minutes) {
    if (row.target !== 'home-server' || row.t < from || row.t >= to) continue;
    if (!rows.has(row.device)) rows.set(row.device, []);
    rows.get(row.device).push(row);
  }
  const devices = [];
  for (const d of layout.devices.filter((x) => x.kind === 'room')) {
    const homeRoomId = roomIds.has(d.homeRoomId) ? d.homeRoomId : null;
    const own = readings.get(d.id) || [];
    const where = placer(own, layout, homeRoomId);
    const bins = new Map(); // bin start -> { here: [rows], elsewhere: bool }
    for (const row of rows.get(d.id) || []) {
      const b = Math.floor(row.t / binS) * binS;
      if (!bins.has(b)) bins.set(b, { here: [], elsewhere: false });
      if (where.at(row) === roomId) bins.get(b).here.push(row); else bins.get(b).elsewhere = true;
    }
    const measuredHere = [...bins.values()].some((b) => b.here.length);
    // A removed device keeps its row only while it has something in the span.
    if ((homeRoomId !== roomId || d.status === 'removed') && !measuredHere) continue;
    const points = [...bins.entries()].sort((a, b) => a[0] - b[0]).map(([t, b]) => {
      if (!b.here.length) return { t, elsewhere: true };
      const j = judge(mergeProbeMinutes(b.here), intervalsS.homeServer);
      return j ? { t, medianMs: j.medianMs, maxMs: j.maxMs, jitterMs: j.jitterMs, spikes: j.spikes, spikeShare: j.spikeShare, lossShare: j.lossShare, gapS: j.gapS, clean: j.clean }
        : { t, elsewhere: false };
    });
    // Access-point changes inside the span: each time the label (the access point's name, wired, or away) differs
    // from the last one known. The first only sets where it started; a reading that couldn't tell has no label.
    const moves = [];
    let last;
    for (const p of where.placed) {
      if (!p.label) continue;
      const key = JSON.stringify(p.label);
      if (last !== undefined && key !== last && p.t >= from && p.t < to) moves.push({ t: p.t, ...p.label, room: p.roomId ? roomName(p.roomId) : null });
      last = key;
    }
    devices.push({ id: d.id, name: d.name, platform: d.platform ?? null, removed: d.status === 'removed', usuallyHere: homeRoomId === roomId, points, moves });
  }
  return { room: { id: room.id, name: room.name }, from, to, binS, spikeMs, clean: CLEAN, devices };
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

module.exports = { CLEAN, MIN_MINUTES, QUIET_S, WINDOW_S, accessPointFor, internetFrom, judge, mergeProbeMinutes, roomHistory, roomsView, signalWord };
