'use strict';

// Renders lib/report-data.js's report as a PDF (docs/plan-phase-1.md, "Reports"): a plain summary first, for the
// ISP's support staff, then the incident table, the charts (vectors), the notes and the method. pdfkit with its
// built-in Helvetica: no fonts or images to ship. Runs in the report worker.

const PDFDocument = require('pdfkit');

const { duration } = require('./report-data');

const C = { ink: '#1d1b16', muted: '#6b665c', faint: '#d9d4c7', fill: '#f4f1ea', bad: '#b3412e', ok: '#2f6f62', accent: '#2f6f62' };
const M = 54; // margins (0.75 in)

// The standard fonts are WinAnsi: Latin-1 plus a few typographic marks. Anything else prints as "?" rather than a
// wrong glyph. Notes are otherwise exported verbatim.
const WIN_ANSI_EXTRA = new Set([...'‘’‚“”„–—…•€™‰‹›ŠšŒœŽžŸƒˆ˜†‡']);
// (Narrow no-break spaces, which some ICU versions put before AM/PM, become plain spaces.)
const printable = (s) => [...String(s).replace(/[\u202f\u2009]/g, ' ')].map((c) => (c.charCodeAt(0) <= 0xff || WIN_ANSI_EXTRA.has(c) ? c : '?')).join('');
const KIND_NAMES = { one_provider: ['one-provider outage', 'one-provider outages'], dns: ['DNS failure', 'DNS failures'], router_dns: ['router DNS failure', 'router DNS failures'], web: ['website failure', 'website failures'], slow: ['slow period', 'slow periods'] };
const kindName = (k, n) => (KIND_NAMES[k] ? KIND_NAMES[k][n === 1 ? 0 : 1] : k.replace(/_/g, ' '));

const pct = (x, digits = 2) => (x == null ? '—' : `${(x * 100).toFixed(digits)}%`);
const ms = (x) => (x == null ? '—' : x >= 1000 ? `${(x / 1000).toFixed(1)} s` : `${Math.round(x)} ms`);
const num = (n) => Math.round(n).toLocaleString('en-US');

// compress: false only for tests (the text can then be read back).
function render(data, { compress = true } = {}) {
  const doc = new PDFDocument({
    size: 'LETTER', margin: M, bufferPages: true, compress,
    info: { Title: `Home Watch internet report, ${data.range.from.slice(0, 10)} to ${data.range.to.slice(0, 10)}`, Author: 'Home Watch', Creator: 'Home Watch' },
  });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));
  const W = doc.page.width - 2 * M;
  const bottom = () => doc.page.height - M - 20;
  const ensure = (h) => { if (doc.y + h > bottom()) doc.addPage(); };
  const fmt = new Intl.DateTimeFormat('en-US', { timeZone: data.range.timezone, weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
  const when = (t) => fmt.format(new Date(t * 1000));
  const dayFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });

  const h1 = (t) => doc.font('Helvetica-Bold').fontSize(20).fillColor(C.ink).text(t);
  // `need`: the height of what follows, so a heading never sits alone at the bottom of a page.
  const h2 = (t, need = 60) => { ensure(need); doc.moveDown(0.8).font('Helvetica-Bold').fontSize(13).fillColor(C.ink).text(t).moveDown(0.3); };
  const body = (t, opts = {}) => doc.font('Helvetica').fontSize(10).fillColor(opts.color || C.ink).text(printable(t), { width: W, ...opts });
  const small = (t, opts = {}) => doc.font('Helvetica').fontSize(8.5).fillColor(C.muted).text(printable(t), { width: W, ...opts });

  // A table: columns [{ title, width, align }], rows of strings. Repeats the header on each new page.
  function table(columns, rows, { size = 9 } = {}) {
    const pad = 4;
    const header = () => {
      ensure(40);
      const y = doc.y;
      doc.rect(M, y, W, size + 2 * pad + 2).fill(C.fill);
      let x = M;
      for (const c of columns) {
        doc.font('Helvetica-Bold').fontSize(size - 0.5).fillColor(C.muted).text(c.title, x + pad, y + pad, { width: c.width - 2 * pad, align: c.align || 'left', lineBreak: false });
        x += c.width;
      }
      doc.y = y + size + 2 * pad + 4;
    };
    header();
    for (const r of rows) {
      doc.font('Helvetica').fontSize(size);
      const heights = r.map((cell, i) => doc.heightOfString(printable(cell), { width: columns[i].width - 2 * pad }));
      const h = Math.max(...heights) + 2 * pad;
      if (doc.y + h > bottom()) { doc.addPage(); header(); }
      const y = doc.y;
      let x = M;
      r.forEach((cell, i) => {
        doc.font('Helvetica').fontSize(size).fillColor(C.ink).text(printable(cell), x + pad, y + pad, { width: columns[i].width - 2 * pad, align: columns[i].align || 'left' });
        x += columns[i].width;
      });
      doc.moveTo(M, y + h).lineTo(M + W, y + h).lineWidth(0.5).strokeColor(C.faint).stroke();
      doc.y = y + h;
    }
    doc.x = M;
  }

  // A bar chart in a frame; an empty frame with a label when there is nothing to draw.
  function bars(values, { height = 110, labels = [], unit = 'min', emptyText = 'No data in this range' } = {}) {
    ensure(height + 30);
    const top = doc.y + 4;
    doc.rect(M, top, W, height).lineWidth(0.5).strokeColor(C.faint).stroke();
    const max = Math.max(0, ...values.map((v) => v.value || 0));
    if (!values.length || !values.some((v) => v.known)) {
      doc.font('Helvetica').fontSize(9).fillColor(C.muted).text(emptyText, M, top + height / 2 - 5, { width: W, align: 'center' });
      doc.y = top + height + 8;
      doc.x = M;
      return;
    }
    const step = W / values.length;
    const scale = max > 0 ? (height - 18) / max : 0;
    values.forEach((v, i) => {
      const x = M + i * step;
      if (!v.known) doc.rect(x + step * 0.1, top + height - 3, step * 0.8, 2).fill(C.faint);
      else if (v.value > 0) doc.rect(x + step * 0.1, top + height - v.value * scale, step * 0.8, v.value * scale).fill(C.bad);
    });
    doc.font('Helvetica').fontSize(7.5).fillColor(C.muted).text(`max ${max.toFixed(max < 10 ? 1 : 0)} ${unit}`, M + 4, top + 3, { lineBreak: false });
    const every = Math.ceil(labels.length / 12) || 1;
    labels.forEach((l, i) => {
      if (i % every === 0) doc.fontSize(7).text(l, M + i * step, top + height + 2, { width: step * every, lineBreak: false });
    });
    doc.y = top + height + 14;
    doc.x = M;
  }

  // ── 1. Summary ───────────────────────────────────────────────────────────────────────────────────────
  h1('Home internet report');
  doc.moveDown(0.2);
  body(`${data.range.from.slice(0, 16)} to ${data.range.to.slice(0, 16)} (${data.range.timezone}), ${duration(data.range.toT - data.range.fromT)}.`, { color: C.muted });
  small(`Generated ${data.generated}. Measured from a wired server on the home LAN, every second. Source: ${data.tier ? `${data.tier} records` : 'no records'}.`);
  if (data.measuredFrom) small(`Home Watch started measuring ${data.tier === 'hours' ? 'around ' : ''}${when(data.measuredFrom)}; the time before that is not counted below.`);
  doc.moveDown(0.8);
  const boxTop = doc.y;
  doc.font('Helvetica-Bold').fontSize(11.5);
  const textH = doc.heightOfString(printable(data.headline), { width: W - 24 });
  doc.rect(M, boxTop, W, textH + 20).fill(C.fill);
  doc.fillColor(C.ink).text(printable(data.headline), M + 12, boxTop + 10, { width: W - 24 });
  doc.y = boxTop + textH + 28;
  doc.x = M;
  if (data.currentEgress || data.egress?.length) {
    body(`Public IP address: ${data.currentEgress || '—'}${data.egress?.length ? ` (changed ${data.egress.length} time${data.egress.length === 1 ? '' : 's'} in this range: ${data.egress.map((e) => `${e.at.slice(0, 16)} -> ${e.ip}`).join('; ')})` : ''}.`);
    doc.moveDown(0.4);
  }

  h2('Each probe');
  table([
    { title: 'Probe', width: W * 0.16 },
    { title: 'Available', width: W * 0.11, align: 'right' },
    { title: 'Lost', width: W * 0.27, align: 'right' },
    { title: 'Median', width: W * 0.11, align: 'right' },
    { title: '95th pct', width: W * 0.11, align: 'right' },
    { title: 'Worst', width: W * 0.1, align: 'right' },
    { title: 'Not measured', width: W * 0.14, align: 'right' },
  ], data.probes.map((p) => [p.name, pct(p.availability, 3), `${num(p.lost)} of ${num(p.sent)} (${pct(p.lossShare)})`, ms(p.p50Ms), ms(p.p95Ms), ms(p.worstMs), p.unmeasuredS >= 1 ? duration(p.unmeasuredS) : '—']));
  if (!data.probes.length) small('No measurements in this range.');
  doc.moveDown(0.3);
  small('Available: the share of measured time without a stall. Median and 95th percentile reply times are approximate (from histograms).');

  if (data.load) {
    const { threshold, highS, highBadS, lowerS, lowerBadS, unclassifiedBadS } = data.load;
    const share = (bad, known) => known ? `${pct(bad / known)} of ${duration(known)}` : 'not measured';
    h2('WAN load and impairment', 120);
    body(`After high load: impaired for ${share(highBadS, highS)}. After lower load: ${share(lowerBadS, lowerS)}.`);
    if (unclassifiedBadS) body(`Excluded: ${duration(unclassifiedBadS)} of impairment without a reliable preceding reading.`);
    small(`High means at least ${threshold}% of the configured upload or download rate. We compare each healthy traffic sample with the following interval (about five seconds). A stall can reduce traffic; this comparison does not prove cause.`);
  }

  // ── 2. Incidents ─────────────────────────────────────────────────────────────────────────────────────
  h2(`Internet incidents (${data.incidents.length})`);
  if (!data.incidents.length) body('None in this range.');
  else {
    if (data.incidents.some((i) => i.checks)) {
      small('Checks below each start: failures / attempts started during impaired seconds only. A dash means no sample. Older incidents have no check breakdown.');
      doc.moveDown(0.3);
    }
    table([
      { title: 'Started', width: W * 0.24 },
      { title: 'Impaired', width: W * 0.1, align: 'right' },
      { title: 'Where', width: W * 0.15 },
      { title: 'ISP first hop', width: W * 0.33 },
      { title: 'Held replies', width: W * 0.18, align: 'right' },
    ], data.incidents.map((i) => [
      i.checks ? `${when(i.startT)}\n${i.checks}` : when(i.startT),
      duration(i.impairedS || 0),
      i.where,
      i.evidence ? `${i.firstHop} (${i.evidence})` : i.firstHop,
      `${i.heldS ? `up to ${i.heldS.toFixed(0)} s` : '—'}${i.endedAtRestart ? '; ended at a restart' : ''}`,
    ]), { size: 8.5 });
  }
  const others = Object.entries(data.otherKinds);
  if (others.length) small(`Also: ${others.map(([k, n]) => `${n} ${kindName(k, n)}`).join(', ')} (in the CSV export).`);

  // ── 3. Charts ────────────────────────────────────────────────────────────────────────────────────────
  h2('Impaired minutes per day', 180);
  bars(data.daily.map((d) => ({ value: d.impairedMin, known: d.knownMin > 0 })), { labels: data.daily.map((d) => dayFmt.format(new Date(`${d.day}T12:00:00Z`))) });
  h2('Impaired minutes by time of day', 180);
  bars(data.byHour.map((h) => ({ value: h.impairedMin, known: h.knownMin > 0 })), { labels: data.byHour.map((_, i) => `${(i % 12) || 12}${i < 12 ? 'a' : 'p'}`) });

  // ── 4. Notes ─────────────────────────────────────────────────────────────────────────────────────────
  if (data.notes) {
    h2('Notes');
    if (!data.notes.length) body('No notes in this range.');
    if (data.notes.some((n) => printable(n.text) !== n.text.replace(/[\u202f\u2009]/g, ' '))) small('Characters this PDF\'s fonts can\'t show (such as emoji) print as "?". The notes CSV has them exactly as written.');
    for (const n of data.notes) {
      ensure(30);
      doc.font('Helvetica-Bold').fontSize(9).fillColor(C.muted).text(n.at.slice(0, 16), { width: W });
      body(n.text);
      doc.moveDown(0.3);
    }
  }

  // ── 5. Method and limits ─────────────────────────────────────────────────────────────────────────────
  h2('How this was measured');
  body('A server wired to the home network sends one ping per second to the home router (LAN gateway), the internet provider\'s first router (ISP first hop) and three public DNS providers, and checks DNS lookups and two websites every 10 and 30 seconds. Internet stalls require overlapping impairment (late or missing replies) at two or more public targets.');
  doc.moveDown(0.4);
  body('Where describes the most common condition during impaired seconds. A local router reply does not test WAN forwarding: the router, modem or provider path could still be responsible. "Home network" means router pings were impaired too.');
  doc.moveDown(0.4);
  body('ISP first hop: whether the provider\'s first router also stopped answering during the same seconds, compared with the 10 minutes before. It is evidence, not proof:');
  doc.moveDown(0.2);
  body('•  Routers can deprioritize pings to themselves while still forwarding traffic.', { indent: 10 });
  body('•  An area outage at that first router looks the same as a fault on this line.', { indent: 10 });
  doc.moveDown(0.4);
  body('Held replies: replies that arrived long after they were sent (up to two minutes later), which suggests traffic was queued somewhere rather than lost.');
  doc.moveDown(0.4);
  body(`Not measured: time when the monitor itself was not running (${data.restarts} restart${data.restarts === 1 ? '' : 's'} in this range${data.unmeasured >= 1 ? `, ${duration(data.unmeasured)} not measured` : ''}). It counts as neither working nor down. The exact times above can be checked against the provider's own records.`);

  // Page numbers.
  const range = doc.bufferedPageRange();
  for (let i = range.start; i < range.start + range.count; i += 1) {
    doc.switchToPage(i);
    doc.page.margins.bottom = 0; // the footer sits below the margin: without this, pdfkit starts a new page for it
    doc.font('Helvetica').fontSize(7.5).fillColor(C.muted).text(`Home Watch  ·  page ${i + 1} of ${range.count}`, M, doc.page.height - M + 10, { width: W, align: 'right', lineBreak: false });
  }
  doc.end();
  return done;
}

module.exports = { printable, render };
