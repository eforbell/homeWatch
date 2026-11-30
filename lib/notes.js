'use strict';

// Notes (docs/plan-phase-1.md, "The page", 6): a dated timeline the operator keeps ("New modem installed", "ISP
// chat: notated, tech visit if it continues"). Parents add and delete; everyone reads. Stored in live/notes.json
// (temp file and rename) and published with the next snapshot. A note is the operator's own words: reports include
// notes only when asked, and then verbatim.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const { writeAtomic } = require('./compact');

const MAX_TEXT = 500;
const MAX_NOTES = 2000;

function createNotes({ file, now = () => Date.now() / 1000 }) {
  let notes = [];
  // Reads live/notes.json (again after a restore replaces it).
  function reload() {
    notes = [];
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      notes = Array.isArray(raw.notes) ? raw.notes.filter((n) => n && typeof n.id === 'string' && Number.isFinite(n.at) && typeof n.text === 'string') : [];
    } catch { /* none yet */ }
  }
  reload();

  function save() {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeAtomic(file, `${JSON.stringify({ notes }, null, 1)}\n`);
  }

  return {
    reload,
    // Newest first; within [from, to] when given.
    list({ from = -Infinity, to = Infinity } = {}) {
      return notes.filter((n) => n.at >= from && n.at <= to).sort((a, b) => b.at - a.at);
    },
    // at: epoch seconds (default now), at most a day ahead and within the last ten years. Returns { note } or
    // { error }.
    add({ at, text } = {}, { by = null } = {}) {
      const t = now();
      const when = at == null ? t : Number(at);
      const body = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : '';
      if (!body) return { error: 'A note needs some text' };
      if (body.length > MAX_TEXT) return { error: `A note is at most ${MAX_TEXT} characters` };
      if (!Number.isFinite(when) || when > t + 86400 || when < t - 10 * 365 * 86400) return { error: 'A note needs a time within the last ten years' };
      if (notes.length >= MAX_NOTES) return { error: `At most ${MAX_NOTES} notes` };
      const note = { id: crypto.randomBytes(6).toString('hex'), at: when, text: body, by, createdAt: t };
      notes.push(note);
      save();
      return { note };
    },
    remove(id) {
      const before = notes.length;
      notes = notes.filter((n) => n.id !== id);
      if (notes.length === before) return { error: 'No such note' };
      save();
      return { removed: id };
    },
  };
}

module.exports = { MAX_TEXT, createNotes };
