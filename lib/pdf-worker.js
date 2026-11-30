'use strict';

// The PDF report's worker thread (docs/plan-phase-1.md, "Report generation doesn't disturb collection"): reads the
// store's files and renders the PDF here, off the collector's event loop. Read-only: it never appends, flushes or
// syncs (the store is created without timers, and nothing is queued).

const path = require('path');
const { parentPort, workerData } = require('worker_threads');

const { createNotes } = require('./notes');
const { render } = require('./pdf');
const { reportData } = require('./report-data');
const { createStore } = require('./store');

(async () => {
  const { dir, timezone, internet, from, to, ip, withNotes, now, compress } = workerData;
  const store = createStore({ dir, timezone, flushMs: 0, syncMs: 0 });
  const notes = withNotes ? createNotes({ file: path.join(store.paths.liveDir, 'notes.json') }).list({ from, to }) : null;
  const data = reportData({ store, notes, timezone, internet, from, to, ip, now });
  const pdf = new Uint8Array(await render(data, { compress })); // its own memory, so it can be transferred (Buffers may be pooled)
  parentPort.postMessage({ ok: true, pdf, incidents: data.incidents.length }, [pdf.buffer]);
})().catch((error) => parentPort.postMessage({ ok: false, error: error.message }));
