'use strict';

// Interval sets: sorted, disjoint, half-open [start, end) pairs of epoch seconds (fractional, so milliseconds
// survive). Every function returns a new normalized set and never mutates its arguments.

function normalize(list) {
  const sorted = list.filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .map(([s, e]) => [s, e]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

function union(...sets) { return normalize(sets.flat()); }

function intersect(a, b) {
  const out = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const s = Math.max(a[i][0], b[j][0]);
    const e = Math.min(a[i][1], b[j][1]);
    if (e > s) out.push([s, e]);
    if (a[i][1] < b[j][1]) i += 1; else j += 1;
  }
  return out;
}

function subtract(a, b) {
  const out = [];
  let j = 0;
  for (const [s0, e0] of a) {
    let s = s0;
    while (j < b.length && b[j][1] <= s) j += 1;
    let k = j;
    while (k < b.length && b[k][0] < e0) {
      if (b[k][0] > s) out.push([s, b[k][0]]);
      s = Math.max(s, b[k][1]);
      if (s >= e0) break;
      k += 1;
    }
    if (s < e0) out.push([s, e0]);
  }
  return out;
}

function clip(set, from, to) { return intersect(set, [[from, to]]); }

function total(set) { return set.reduce((sum, [s, e]) => sum + (e - s), 0); }

// Overlap of a set with [from, to), in seconds.
function overlap(set, from, to) { return total(clip(set, from, to)); }

// Points where any set starts or ends, within [from, to], sorted and unique: the elementary segments a sweep
// walks over.
function boundaries(sets, from, to) {
  const points = new Set([from, to]);
  for (const set of sets) {
    for (const [s, e] of set) {
      if (s > from && s < to) points.add(s);
      if (e > from && e < to) points.add(e);
    }
  }
  return [...points].sort((x, y) => x - y);
}

function contains(set, t) {
  let lo = 0;
  let hi = set.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (t < set[mid][0]) hi = mid - 1;
    else if (t >= set[mid][1]) lo = mid + 1;
    else return true;
  }
  return false;
}

module.exports = { boundaries, clip, contains, intersect, normalize, overlap, subtract, total, union };
