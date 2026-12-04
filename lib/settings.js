'use strict';

// Settings (docs/plan-phase-1.md, "Tuning"): the thresholds a parent may tune from the page, each within a fixed
// range so a typo can't hide every incident. Stored in live/settings.json (temp file and rename); published with the
// next snapshot. A change applies from that moment on: finalized incidents keep the thresholds they were judged with
// (each incident stores them), while those still open or not yet finalized are judged by the new ones. Each change is
// written to the raw context as a 'settings' record. (A rebuild after a restore still uses the backup's thresholds
// for the whole rebuilt span; the records allow replaying them change by change later.)
//
// The finalization horizon is not here: changing it restarts the sender and re-times every open minute.

const fs = require('fs');
const path = require('path');

const { writeAtomic } = require('./compact');

// key -> { min, max, unit, label, scope }. scope 'classify' goes to the classifier's settings, 'status' to the
// household answer's options.
const TUNABLE = Object.freeze({
  lateMs: { min: 500, max: 10000, unit: 'ms', scope: 'classify', label: 'A reply this late counts as late (and starts a silence)' },
  slowMsGateway: { min: 5, max: 1000, unit: 'ms', scope: 'classify', label: 'The router is slow above' },
  slowMsBeyond: { min: 100, max: 5000, unit: 'ms', scope: 'classify', label: 'The internet is slow above' },
  incidentMinS: { min: 2, max: 60, unit: 's', scope: 'classify', label: 'Shortest stall that counts as an incident' },
  incidentMergeS: { min: 5, max: 300, unit: 's', scope: 'classify', label: 'Stalls closer than this are one incident' },
  incidentCloseS: { min: 5, max: 300, unit: 's', scope: 'classify', label: 'An incident ends after this long clean' },
  oneProviderMinS: { min: 10, max: 600, unit: 's', scope: 'classify', label: 'One provider down this long is an incident' },
  downSilenceS: { min: 10, max: 300, unit: 's', scope: 'status', label: 'Silence before the page says "Down"' },
  degradedMs: { min: 2000, max: 60000, unit: 'ms', scope: 'status', label: 'A reply this late makes the internet "unreliable"' },
});

const IPV4 = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const LAN_LABELS = { gateway: 'LAN gateway', homeServer: 'Home server on the LAN' };
const LAN_KEYS = Object.keys(LAN_LABELS);
const lanAddressOk = (value) => typeof value === 'string' && IPV4.test(value) && !/^(0|127)\./.test(value)
  && Number(value.split('.')[0]) < 224;

function createSettings({ file, defaults, statusDefaults, now = () => Date.now() / 1000 }) {
  const EMPTY = { values: {}, firstHopPin: null, pinChosen: false, lanPins: {}, updatedAt: null, by: null };
  let saved = EMPTY;
  // Reads live/settings.json (again after a restore replaces it).
  function reload() {
    saved = EMPTY;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const pin = typeof raw.firstHopPin === 'string' && IPV4.test(raw.firstHopPin) ? raw.firstHopPin : null;
      saved = { ...EMPTY, updatedAt: raw.updatedAt ?? null, by: raw.by ?? null, values: sanitize(raw.values || {}), firstHopPin: pin, pinChosen: Boolean(raw.pinChosen) };
      saved.lanPins = Object.fromEntries(LAN_KEYS.filter((key) => lanAddressOk(raw.lanPins?.[key])).map((key) => [key, raw.lanPins[key]]));
    } catch { /* none yet: the defaults */ }
  }

  function sanitize(values) {
    const out = {};
    for (const [key, spec] of Object.entries(TUNABLE)) {
      const v = values[key];
      if (Number.isFinite(v) && v >= spec.min && v <= spec.max) out[key] = v;
    }
    return out;
  }

  const defaultOf = (key) => (TUNABLE[key].scope === 'status' ? statusDefaults[key] : defaults[key]);
  reload();

  return {
    // The classifier's settings and the household answer's options, with the saved values applied.
    classify() {
      const out = { ...defaults };
      for (const [key, v] of Object.entries(saved.values)) if (TUNABLE[key].scope === 'classify') out[key] = v;
      return out;
    },
    status() {
      const out = {};
      for (const [key, v] of Object.entries(saved.values)) if (TUNABLE[key].scope === 'status') out[key] = v;
      return out;
    },
    reload,
    firstHopPin: () => saved.firstHopPin,
    lanPins: () => ({ ...saved.lanPins }),
    // Whether a parent has chosen the pin (an address, or automatic) on the page: that wins over FIRST_HOP_PIN.
    pinChosen: () => saved.pinChosen,
    // What the page shows: every tunable with its value, default and range, and when it last changed.
    describe() {
      return {
        updatedAt: saved.updatedAt,
        by: saved.by,
        firstHopPin: saved.firstHopPin,
        tunables: Object.entries(TUNABLE).map(([key, spec]) => ({
          key, label: spec.label, unit: spec.unit, min: spec.min, max: spec.max,
          default: defaultOf(key), value: saved.values[key] ?? defaultOf(key), changed: key in saved.values,
        })),
      };
    },
    // Validates a whole change, then saves it. values: { key: number | null } (null returns a key to its
    // default). firstHopPin: an IPv4 address, '' or null for automatic; accepted only if `pinAllowed(address)`.
    // lanPins: { gateway?, homeServer? }; null clears a UI pin, falling back to deployment config or detection.
    // Returns { error } or { changed: { key: [from, to] } }.
    update({ values = {}, firstHopPin, lanPins } = {}, { by = null, pinAllowed = () => false } = {}) {
      const next = { ...saved.values };
      const nextLan = { ...saved.lanPins };
      const changed = {};
      for (const [key, v] of Object.entries(values)) {
        const spec = TUNABLE[key];
        if (!spec) return { error: `${key} isn't a setting` };
        if (v === null) {
          if (key in next) { changed[key] = [next[key], defaultOf(key)]; delete next[key]; }
          continue;
        }
        if (!Number.isFinite(v) || v < spec.min || v > spec.max) return { error: `${spec.label}: ${spec.min} to ${spec.max} ${spec.unit}` };
        const from = next[key] ?? defaultOf(key);
        if (from !== v) changed[key] = [from, v];
        if (v === defaultOf(key)) delete next[key]; else next[key] = v;
      }
      let pin = saved.firstHopPin;
      let pinChosen = saved.pinChosen;
      if (firstHopPin !== undefined) {
        const wanted = firstHopPin ? String(firstHopPin).trim() : null;
        // Only a new pin is checked: keeping the saved one (whose hop may have moved since) never blocks a save.
        if (wanted !== pin) {
          if (wanted && (!IPV4.test(wanted) || !pinAllowed(wanted))) {
            return { error: 'A pinned first hop must be an address that has answered at TTL 2 on the current route' };
          }
          changed.firstHopPin = [pin, wanted];
          pin = wanted;
          pinChosen = true;
        }
      }
      if (lanPins !== undefined) {
        if (!lanPins || typeof lanPins !== 'object' || Array.isArray(lanPins)) return { error: 'LAN targets must be an object' };
        for (const [key, value] of Object.entries(lanPins)) {
          if (!Object.hasOwn(LAN_LABELS, key)) return { error: 'Unknown LAN probe target' };
          const address = typeof value === 'string' ? value.trim() || null : value;
          if (address !== null && !lanAddressOk(address)) return { error: `${LAN_LABELS[key]} needs a usable IPv4 address` };
          const before = nextLan[key] ?? null;
          if (address === before) continue;
          changed[`lan.${key}`] = [before, address];
          if (address === null) delete nextLan[key]; else nextLan[key] = address;
        }
      }
      if (!Object.keys(changed).length) return { changed };
      const updated = { values: next, firstHopPin: pin, pinChosen, lanPins: nextLan, updatedAt: now(), by };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeAtomic(file, `${JSON.stringify(updated, null, 1)}\n`);
      saved = updated;
      return { changed };
    },
  };
}

module.exports = { TUNABLE, createSettings };
