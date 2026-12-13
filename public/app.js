'use strict';

// Home Watch page: the household answer every 2 s, the strips, heatmap and incidents every minute. Every request
// is relative, so the page works under its mount path (/watch/). Data only ever reaches the DOM as text.

(function () {
  const $ = (id) => document.getElementById(id);
  const SVG = 'http://www.w3.org/2000/svg';
  let timezone = undefined;
  let hours = 24;
  let lastSeries = null; // the house strip's data, for the room detail's shared time axis

  const LABELS = { 'lan-gateway': 'Router', 'isp-first-hop': 'ISP first hop', dns: 'DNS', web: 'Websites' };
  const VERDICTS = {
    home_network: 'Home network', beyond_router: 'Router answered locally', locality_undetermined: 'Locality undetermined',
    one_provider: 'One provider', dns: 'DNS', router_dns: 'Router DNS', web: 'Websites', slow: 'Slow',
  };
  const FIRST_HOP = {
    also_silent: 'ISP first hop also silent', also_delayed: 'ISP first hop also delayed', answering: 'ISP first hop answering',
    undetermined: 'ISP first hop: undetermined',
  };

  function el(tag, attrs = {}, text) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (k === 'class') node.className = v;
      else node.setAttribute(k, v);
    }
    if (text != null) node.textContent = text;
    return node;
  }
  function svg(tag, attrs = {}) {
    const node = document.createElementNS(SVG, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  }

  const timeFmt = () => new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: 'numeric', minute: '2-digit' });
  const dayFmt = () => new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short', month: 'short', day: 'numeric' });
  const clock = (t) => timeFmt().format(new Date(t * 1000)).replace(' AM', ' am').replace(' PM', ' pm');
  const when = (t) => `${dayFmt().format(new Date(t * 1000))}, ${clock(t)}`;
  function ms(x) {
    if (x == null) return '—';
    if (x >= 1000) return `${(x / 1000).toFixed(x >= 10000 ? 0 : 1)} s`;
    return `${x >= 10 ? Math.round(x) : x.toFixed(1)} ms`;
  }
  function secs(s) {
    if (s == null) return '';
    const r = Math.round(s);
    return r < 90 ? `${r} s` : `${Math.round(r / 60)} min`;
  }

  // Writes: JSON from this page (same origin), which the sign-in gate requires.
  async function sendJson(method, url, body) {
    const res = await fetch(url, { method, credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: body == null ? undefined : JSON.stringify(body) });
    let data = {};
    try { data = await res.json(); } catch { /* empty */ }
    if (!res.ok) throw Object.assign(new Error(data.error || `${res.status}`), { status: res.status, body: data });
    return data;
  }

  async function getJson(url) {
    const res = await fetch(url, { cache: 'no-store', credentials: 'same-origin' });
    if (!res.ok) {
      const error = new Error(`${url}: ${res.status}`);
      try { error.body = await res.json(); } catch { /* not JSON */ }
      error.status = res.status;
      throw error;
    }
    return res.json();
  }

  // ── The answer and the tiles ─────────────────────────────────────────────────────────────────────────
  function renderStatus(body) {
    if (!body.ready) {
      $('answer').className = 'answer tone-unknown';
      $('headline').textContent = body.restoring ? 'Restoring' : 'Checking…';
      $('sentence').textContent = body.restoring ? 'Home Watch is rebuilding its history after a restore.' : 'Home Watch is starting up.';
      return;
    }
    timezone = body.timezone;
    const s = body.status;
    $('answer').className = `answer tone-${s.tone}`;
    $('headline').textContent = s.headline;
    $('sentence').textContent = s.sentence;
    const tech = [];
    if (s.technical) {
      tech.push(`${VERDICTS[s.technical.verdict] || s.technical.verdict} since ${clock(s.technical.since)}`);
      if (s.technical.firstHop) tech.push(FIRST_HOP[s.technical.firstHop] || s.technical.firstHop);
    }
    $('technical').textContent = tech.join(' · ');

    const tiles = $('tiles');
    tiles.replaceChildren(...body.tiles.map(tile));
    if (body.wan) tiles.append(wanTile(body.wan));
    const n = body.outstanding;
    $('updated').textContent = `Updated ${clock(body.generatedAt)}${n ? ` · ${n} ${n === 1 ? 'reply' : 'replies'} awaited` : ''}`;
  }

  function wanTile(w) {
    const node = el('div', { class: 'tile wan-tile' });
    node.append(el('div', { class: 'tile-label' }, 'WAN load'));
    if (w.unchanged) {
      node.append(el('div', { class: 'fine' }, 'Counters unchanged: idle or cached'));
    } else if (w.state === 'ok') {
      const row = (label, speed, percent) => el('div', {}, `${label} ${speed.toFixed(1)} · ${Math.round(percent)}%`);
      node.append(row('Up', w.upMbps, w.upPct), row('Down', w.downMbps, w.downPct),
        el('div', { class: 'fine' }, 'Mbps · % of plan'));
    } else {
      const message = { configuration: 'Check WAN configuration', missing: 'snmpget not installed',
        inconsistent: 'Inconsistent counters. Check router uptime and interface.',
        warming: 'Waiting for two readings', interface: 'Check WAN interface and counters' };
      node.append(el('div', { class: 'fine' }, message[w.state] || 'Router counters unavailable'));
    }
    return node;
  }

  function tile(t) {
    const node = el('div', { class: 'tile' });
    const name = LABELS[t.label] || t.label;
    node.append(el('div', { class: 'tile-label', title: t.address || name }, t.address && t.kind !== 'internet' ? `${name} · ${t.address}` : name));
    let value;
    let sub;
    if (t.kind === 'dns' || t.kind === 'web') {
      value = !t.measuring ? '—' : t.status === 'ok' ? 'OK' : t.status === 'router_fail' ? 'Router failing' : 'Failing';
      sub = t.ageS != null ? `checked ${secs(t.ageS)} ago` : 'not checked yet';
      if (t.measuring && t.status !== 'ok') node.classList.add('is-bad');
      if (!t.measuring) node.classList.add('is-off');
      node.append(el('div', { class: 'tile-value' }, value), el('div', { class: 'tile-sub' }, sub));
      return node;
    }
    if (!t.measuring) {
      value = 'not measured';
      node.classList.add('is-off');
    } else if (t.silentS != null && t.silentS >= 2) {
      value = `silent ${secs(t.silentS)}`;
      node.classList.add('is-bad');
    } else {
      value = ms(t.lastRttMs);
      if (t.lastRttMs > (t.kind === 'gateway' ? 50 : 500)) node.classList.add('is-warn');
    }
    sub = t.lossLastMinute == null ? '' : `${(t.lossLastMinute * 100).toFixed(t.lossLastMinute && t.lossLastMinute < 0.1 ? 1 : 0)}% lost, last minute`;
    node.append(el('div', { class: 'tile-value' }, value), el('div', { class: 'tile-sub' }, sub), spark(t.spark || [], t.kind));
    return node;
  }

  // 30 bars, 10 s each: height on a log scale (1 ms to 60 s); red where a reply was lost, gray where unmeasured.
  function spark(points, kind) {
    const W = 120;
    const H = 26;
    const node = svg('svg', { class: 'spark', viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'none', 'aria-hidden': 'true' });
    const bw = W / Math.max(points.length, 1);
    const slow = kind === 'gateway' ? 50 : 500;
    points.forEach((p, i) => {
      let cls = 'ok';
      let h;
      if (!p.known) { cls = 'none'; h = 3; }
      else if (p.lost) { cls = 'lost'; h = H; }
      else if (p.maxMs == null) { cls = 'none'; h = 3; }
      else {
        h = Math.max(2, Math.min(H, (Math.log10(Math.max(p.maxMs, 1)) / Math.log10(60000)) * H));
        if (p.maxMs > slow) cls = 'slow';
      }
      node.append(svg('rect', { class: cls, x: (i * bw + 0.5).toFixed(2), y: (H - h).toFixed(2), width: Math.max(bw - 1, 0.5).toFixed(2), height: h.toFixed(2), rx: 1 }));
    });
    return node;
  }

  // ── The latency strip ────────────────────────────────────────────────────────────────────────────────
  function renderStrip(body) {
    lastSeries = body;
    // Drawn at the element's own width, so the axis text is never stretched.
    const W = Math.max(280, Math.round($('strip').clientWidth || 600));
    const H = 160;
    const pad = { l: 34, r: 6, t: 8, b: 18 };
    const node = svg('svg', { viewBox: `0 0 ${W} ${H}`, width: W, height: H });
    const x = (t) => pad.l + ((t - body.from) / (body.to - body.from)) * (W - pad.l - pad.r);
    const maxMs = 60000;
    const y = (v) => pad.t + (1 - Math.log10(Math.max(v, 1)) / Math.log10(maxMs)) * (H - pad.t - pad.b);
    for (const v of [1, 10, 100, 1000, 10000]) {
      node.append(svg('line', { class: 'grid', x1: pad.l, x2: W - pad.r, y1: y(v), y2: y(v) }));
      const label = svg('text', { class: 'axis', x: pad.l - 4, y: y(v) + 3, 'text-anchor': 'end' });
      label.textContent = v >= 1000 ? `${v / 1000}s` : `${v}ms`;
      node.append(label);
    }
    const byT = new Map(body.points.map((p) => [p.t, p]));
    const step = 60;
    // The line breaks wherever nothing was measured.
    const segments = [];
    let current = [];
    for (let t = Math.ceil(body.from / step) * step; t < body.to; t += step) {
      const p = byT.get(t);
      const x0 = x(t);
      const w = Math.max(x(t + step) - x0, 0.6);
      if (!p || p.knownS < 1) {
        node.append(svg('rect', { class: 'gap', x: x0, y: pad.t, width: w, height: H - pad.t - pad.b }));
        if (current.length) segments.push(current);
        current = [];
        continue;
      }
      if (p.impairedS > 0) {
        const share = Math.min(1, p.impairedS / 60);
        node.append(svg('rect', { class: 'stall', x: x0, y: pad.t, width: w, height: (H - pad.t - pad.b), opacity: (0.25 + 0.75 * share).toFixed(2) }));
      }
      if (p.p95Ms != null) current.push(`${(x0 + w / 2).toFixed(1)},${y(p.p95Ms).toFixed(1)}`);
    }
    if (current.length) segments.push(current);
    node.append(svg('path', { class: 'line', d: segments.map((seg) => `M${seg.join('L')}`).join(' ') }));
    for (const note of notesCache.filter((n) => n.at >= body.from && n.at <= body.to)) {
      const mark = svg('line', { class: 'note-mark', x1: x(note.at), x2: x(note.at), y1: pad.t, y2: H - pad.b });
      const title = svg('title');
      title.textContent = `${clock(note.at)}: ${note.text}`;
      mark.append(title);
      node.append(mark);
    }
    const ticks = W < 420 ? (hours <= 1 ? 3 : 4) : (hours <= 1 ? 4 : 6);
    for (let i = 0; i <= ticks; i += 1) {
      const t = body.from + ((body.to - body.from) * i) / ticks;
      const label = svg('text', { class: 'axis', x: Math.min(Math.max(x(t), pad.l + 14), W - 20), y: H - 4, 'text-anchor': 'middle' });
      label.textContent = clock(t);
      node.append(label);
    }
    $('strip').replaceChildren(node);
    const box = $('load-comparison');
    box.classList.toggle('hidden', !body.load);
    if (body.load) {
      const { threshold, highS, highBadS, lowerS, lowerBadS, unclassifiedBadS } = body.load;
      const share = (bad, known) => known ? `${(100 * bad / known).toFixed(2)}% impaired over ${ago(known)}` : 'No readings';
      box.replaceChildren(el('h3', {}, 'WAN load and stalls'),
        el('p', {}, `After high load: ${share(highBadS, highS)}`),
        el('p', {}, `After lower load: ${share(lowerBadS, lowerS)}`),
        el('p', { class: 'fine' }, `Each reading is compared with the next 5 seconds. High means at least ${threshold}% of upload or download capacity.`));
      if (unclassifiedBadS) box.append(el('p', { class: 'fine' },
        `Excluded: ${unclassifiedBadS.toFixed(1)} s of impairment without a reliable preceding reading.`));
    }
  }

  // ── The heatmap ──────────────────────────────────────────────────────────────────────────────────────
  function renderHeatmap(body) {
    const table = el('table');
    const head = el('tr');
    head.append(el('th'));
    for (let h = 0; h < 24; h += 1) head.append(el('th', {}, h % 6 === 0 ? String(h) : ''));
    const thead = el('thead');
    thead.append(head);
    table.append(thead);
    const tbody = el('tbody');
    const maxMin = Math.max(1, ...body.days.flatMap((d) => d.hours.map((h) => h.impairedMin)));
    for (const day of body.days.slice(-14)) {
      const row = el('tr');
      const [yy, mm, dd] = day.day.split('-').map(Number);
      row.append(el('th', {}, new Date(Date.UTC(yy, mm - 1, dd, 12)).toLocaleDateString('en-US', { weekday: 'short', day: 'numeric', timeZone: 'UTC' })));
      day.hours.forEach((h, hour) => {
        const cell = el('td', { class: 'cell', title: `${hour}:00 — ${h.knownMin ? `${h.impairedMin} stall minute${h.impairedMin === 1 ? '' : 's'}` : 'not measured'}` });
        if (!h.knownMin) cell.style.opacity = '0.25';
        else if (h.impairedMin > 0) cell.style.background = `color-mix(in srgb, var(--bad) ${Math.round(20 + 80 * Math.min(1, h.impairedMin / maxMin))}%, var(--border-subtle))`;
        row.append(cell);
      });
      tbody.append(row);
    }
    table.append(tbody);
    $('heatmap').replaceChildren(body.days.length ? table : el('p', { class: 'fine' }, 'Nothing measured yet.'));
  }

  // ── Incidents ────────────────────────────────────────────────────────────────────────────────────────
  function renderIncidents(body) {
    const list = body.incidents;
    if (!list.length) {
      $('incidents').replaceChildren(el('p', { class: 'fine' }, 'No incidents in the last 7 days.'));
      return;
    }
    // The newest 15; the rest behind one tap (a phone shouldn't scroll through a week of stalls to reach the end).
    const first = list.slice(0, 15).map(incident);
    if (list.length <= 15 || showAll) {
      $('incidents').replaceChildren(...(showAll ? list.map(incident) : first));
      return;
    }
    const more = el('button', { type: 'button', class: 'more' }, `Show all ${list.length}`);
    more.addEventListener('click', () => { showAll = true; renderIncidents(body); });
    $('incidents').replaceChildren(...first, more);
  }
  let showAll = false;

  // Incidents someone has opened stay open across the minutely refresh.
  const opened = new Set();

  function incident(inc) {
    const node = el('div', { class: 'incident' });
    const button = el('button', { type: 'button', 'aria-expanded': 'false' });
    const open = inc.closedAt == null;
    button.append(
      el('span', { class: 'incident-when' }, `${when(inc.start)}${open ? ' · ongoing' : ''}`),
      el('span', { class: 'incident-len' }, inc.impairedS != null ? `${secs(inc.impairedS)} of ${secs(inc.spanS)}` : secs(inc.spanS)),
    );
    const chips = el('span', { class: 'chips' });
    const tone = inc.type === 'internet' ? (inc.verdict === 'home_network' ? 'warn' : 'bad') : 'warn';
    chips.append(el('span', { class: `chip-s ${tone}` }, VERDICTS[inc.verdict] || inc.verdict));
    // "Undetermined" because there was no first hop to compare says nothing: only real findings get a chip.
    if (inc.verdict === 'beyond_router' && inc.firstHop?.finding && inc.firstHop.reason !== 'no_first_hop') chips.append(el('span', { class: 'chip-s info' }, FIRST_HOP[inc.firstHop.finding] || inc.firstHop.finding));
    if (inc.lateBursts?.length) chips.append(el('span', { class: 'chip-s' }, `held replies up to ${ms(Math.max(...inc.lateBursts.map((b) => b.maxRttMs)))}`));
    if (inc.target) chips.append(el('span', { class: 'chip-s' }, inc.target));
    if (inc.status === 'closed_at_restart' || inc.closedAtRestart) chips.append(el('span', { class: 'chip-s' }, 'ended at a restart'));
    if (inc.rebuilt) chips.append(el('span', { class: 'chip-s' }, 'rebuilt after restore'));
    button.append(chips);
    const detail = el('div', { class: 'incident-detail hidden' });
    const toggle = (show) => {
      if (show && !detail.childElementCount) detail.append(...details(inc));
      detail.classList.toggle('hidden', !show);
      button.setAttribute('aria-expanded', String(show));
      if (show) opened.add(inc.id); else opened.delete(inc.id);
    };
    button.addEventListener('click', () => toggle(detail.classList.contains('hidden')));
    if (opened.has(inc.id)) toggle(true);
    node.append(button, detail);
    return node;
  }

  function details(inc) {
    const out = [];
    if (inc.verdict === 'beyond_router' && inc.firstHop?.evidence?.impairedS && Number.isFinite(inc.firstHop.evidence.knownS)) {
      const e = inc.firstHop.evidence;
      out.push(el('p', {}, `ISP first hop: measured for ${Math.round(e.knownS)} of ${Math.round(e.impairedS)} s; lost ${Math.round(e.lostS)} s, late ${Math.round(e.lateS)} s, answering ${Math.round(e.okS)} s. In the 10 minutes before: ${Math.round(e.baselineOkS)} of ${Math.round(e.baselineKnownS)} s answered.`));
    }
    if (inc.wanLoad) {
      const rate = (mbps, percent) => `${mbps.toFixed(1)}\u00a0Mbps · ${Math.round(percent)}%`;
      const line = (label, w, span) => {
        if (!w) return el('div', {}, `${label}: not measured`);
        const peak = w.upMbps == null ? 'no complete reading'
          : `↑ ${rate(w.upMbps, w.upPct)} · ↓ ${rate(w.downMbps, w.downPct)}`;
        return el('div', {}, `${label}: ${peak} (measured ${w.knownS.toFixed(1)} of ${span.toFixed(1)} s)`);
      };
      out.push(el('strong', {}, 'Peak WAN load · about 5 s per reading'),
        line('30 s before', inc.wanLoad.before, 30), line('During stalls', inc.wanLoad.during, inc.impairedS));
    }
    if (inc.stallChecks) {
      const { routerDns, publicDns, web } = inc.stallChecks;
      const result = (label, c) => {
        if (!c.attempts) return `${label}: not sampled`;
        const timing = c.maxOkMs == null ? '' : `, slowest success ${ms(c.maxOkMs)}`;
        const steps = c.steps?.length ? ` at ${c.steps.join(', ')}` : '';
        return `${label}: ${c.failed} of ${c.attempts} failed${steps}${timing}`;
      };
      out.push(el('strong', {}, 'Checks started during stalls'),
        el('div', {}, result('Router DNS', routerDns)), el('div', {}, result('Public DNS', publicDns)), el('div', {}, result('HTTPS', web)));
    }
    if (inc.probes) {
      const table = el('table');
      const head = el('tr');
      for (const h of ['', 'sent', 'on time', 'late', 'lost', 'worst']) head.append(el('th', {}, h));
      table.append(head);
      for (const [label, p] of Object.entries(inc.probes)) {
        const row = el('tr');
        row.append(el('td', {}, LABELS[label] || label));
        for (const v of [p.sent, p.on_time, p.late, p.lost, ms(p.worstRttMs)]) row.append(el('td', {}, String(v)));
        table.append(row);
      }
      out.push(table);
    }
    if (!out.length) out.push(el('p', {}, inc.steps?.length ? `Failing step: ${inc.steps.join(', ')}` : 'No further detail.'));
    return out;
  }

  // ── Notes and settings ───────────────────────────────────────────────────────────────────────────────
  let me = { canWrite: false };
  let notesCache = [];
  function say(id, text, bad = false) {
    $(id).textContent = text;
    $(id).classList.toggle('bad', bad);
  }
  // Note times are household time, like everything else on the page (not the viewing device's zone).
  function wallParts(t) {
    const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    return Object.fromEntries(fmt.formatToParts(new Date(t * 1000)).map((p) => [p.type, p.value]));
  }
  function localInputValue(t) {
    const p = wallParts(t);
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
  }
  // "YYYY-MM-DDTHH:MM" in household time -> epoch seconds: guess it as UTC, then correct by the zone's offset there
  // (twice, so a guess on the other side of a DST change settles).
  function householdEpoch(value) {
    const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value || '');
    if (!m) return NaN;
    const wanted = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) / 1000;
    let t = wanted;
    for (let i = 0; i < 2; i += 1) {
      const p = wallParts(t);
      const shown = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) / 1000;
      t += wanted - shown;
    }
    return t;
  }

  function renderNotes() {
    if (!notesCache.length) {
      $('notes').replaceChildren(el('p', { class: 'fine' }, 'No notes yet.'));
      return;
    }
    $('notes').replaceChildren(...notesCache.map((n) => {
      const row = el('div', { class: 'note' });
      row.append(el('span', { class: 'note-when' }, when(n.at)), el('span', { class: 'note-text' }, n.text));
      if (me.canWrite) {
        const del = el('button', { type: 'button', class: 'btn-text', 'aria-label': `Delete the note from ${when(n.at)}` }, 'Delete');
        del.addEventListener('click', async () => {
          if (!window.confirm('Delete this note?')) return;
          try { await sendJson('DELETE', `api/notes/${encodeURIComponent(n.id)}`); await loadNotes(); } catch (error) { say('note-msg', error.message, true); }
        });
        row.append(del);
      } else {
        row.append(el('span'));
      }
      return row;
    }));
  }
  async function loadNotes() {
    try {
      notesCache = (await getJson('api/notes')).notes;
      renderNotes();
      renderReports();
    } catch { /* next pass */ }
  }

  async function loadSettings({ quiet = false } = {}) {
    let body;
    try { body = await getJson('api/settings'); } catch { return; }
    const form = $('settings-form');
    const fields = body.tunables.map((t) => {
      const label = el('label', { class: 'field' });
      const input = el('input', { type: 'number', name: t.key, min: String(t.min), max: String(t.max), step: 'any', value: String(t.value), required: '' });
      label.append(el('span', {}, `${t.label} (${t.unit})`), input, el('small', {}, `Default ${t.default} ${t.unit}; ${t.min} to ${t.max}`));
      return label;
    });
    const pin = el('label', { class: 'field' });
    const select = el('select', { name: 'firstHopPin' });
    select.append(el('option', { value: '' }, 'Automatic (the hop answering at TTL 2)'));
    for (const address of new Set([...(body.firstHop?.seen || []), ...(body.firstHopPin ? [body.firstHopPin] : [])])) {
      const option = el('option', { value: address }, `Pin ${address}`);
      if (address === body.firstHopPin) option.selected = true;
      select.append(option);
    }
    pin.append(el('span', {}, 'ISP first hop'), select, el('small', {}, body.firstHop?.address ? `In use: ${body.firstHop.address}` : 'None found yet'));
    const lanFields = [];
    const lanInputs = {};
    if (body.lanTargets) {
      const pending = Object.values(body.lanTargets).some((target) => target.restartRequired);
      const section = el('div', { class: 'settings-section' });
      section.append(el('h3', {}, 'LAN probe targets'), el('p', { class: 'fine' },
        pending
          ? 'LAN changes saved. Restart Home Watch in Home Base to apply them.'
          : 'These addresses affect what Home Watch measures, not your network settings. Leave blank to use deployment settings or automatic detection.'));
      lanFields.push(section);
      for (const [key, caption, missing] of [
        ['gateway', 'LAN gateway', 'Not detected. Stalls cannot be localized using the router.'],
        ['homeServer', 'Home server on the LAN', 'Not detected. Room probes cannot measure their path to this server.'],
      ]) {
        const target = body.lanTargets[key];
        const source = { auto: 'automatic', deployment: 'deployment setting', pin: 'pinned' }[target.source];
        const label = el('label', { class: 'field' });
        const input = el('input', { type: 'text', name: `lan-${key}`, inputmode: 'decimal', maxlength: '15',
          spellcheck: 'false', autocomplete: 'off', placeholder: 'No override', value: target.pin || '' });
        lanInputs[key] = input;
        label.append(el('span', {}, caption), input,
          el('small', {}, target.address ? `In use: ${target.address} (${source})` : missing));
        lanFields.push(label);
      }
    }
    const actions = el('div', { class: 'actions' });
    const save = el('button', { type: 'submit', class: 'btn-primary' }, 'Save settings');
    actions.append(save);
    form.replaceChildren(...fields, pin, ...lanFields, actions);
    form.onsubmit = async (event) => {
      event.preventDefault();
      const values = {};
      for (const t of body.tunables) {
        const v = Number(form.elements[t.key].value);
        if (v !== t.value) values[t.key] = v;
      }
      const pinChoice = form.elements.firstHopPin.value || null;
      const change = { values };
      if (pinChoice !== (body.firstHopPin || null)) change.firstHopPin = pinChoice;
      const lanPins = {};
      for (const [key, input] of Object.entries(lanInputs)) {
        const value = input.value.trim() || null;
        if (value !== body.lanTargets[key].pin) lanPins[key] = value;
      }
      if (Object.keys(lanPins).length) change.lanPins = lanPins;
      try {
        const result = await sendJson('PUT', 'api/settings', change);
        const n = Object.keys(result.changed || {}).length;
        say('settings-msg', n ? `Saved ${n} change${n === 1 ? '' : 's'}.` : 'Nothing changed.');
        loadSettings({ quiet: true });
      } catch (error) { say('settings-msg', error.message, true); }
    };
    if (body.updatedAt && !quiet) say('settings-msg', `Last changed ${when(body.updatedAt)}${body.by ? ` by ${body.by}` : ''}.`);
  }

  // ── Rooms and devices (parents) ──────────────────────────────────────────────────────────────────────
  // An editable copy of the layout: rooms, access points and devices' names and rooms change here and are saved
  // together, with the revision read, so a second parent's edit isn't overwritten. A new room has no id yet: access
  // points and devices point at rooms by their place in the list until it's saved. Enrolling a device (on another
  // computer) changes the revision too, so the device list is refreshed while a code is out and whenever the page
  // comes back into view, keeping unsaved edits as long as nobody else changed the rooms meanwhile.
  let layout = null;
  let loadedRooms = '';   // the rooms and access points as last read from Home Watch, to tell whose change a new revision is
  const PLATFORMS = { macos: 'Mac', linux: 'Linux', windows: 'Windows', 'home-watch': 'Home Watch server' };
  const STATUS = { active: 'Enrolled', removed: 'Removed', needs_enrollment: 'Needs enrolling again' };

  const roomName = (i) => (layout.rooms[i]?.name || `Room ${i + 1}`);
  function roomSelect(selected, { none = 'No room', label } = {}) {
    const select = el('select', label ? { 'aria-label': label } : {});
    select.append(el('option', { value: '' }, none));
    layout.rooms.forEach((r, i) => {
      const option = el('option', { value: String(i) }, roomName(i));
      if (selected === i) option.selected = true;
      select.append(option);
    });
    return select;
  }
  function field(label, input) {
    const wrap = el('label', { class: 'field' });
    wrap.append(el('span', {}, label), input);
    return wrap;
  }
  // Renaming a room updates the menus that name it, in place: rebuilding the panel would swallow the next tap.
  function renameRoomEverywhere(i) {
    document.querySelectorAll(`#layout-card select option[value="${i}"]`).forEach((o) => { o.textContent = roomName(i); });
    const del = $('rooms-edit').querySelectorAll('.layout-row')[i]?.querySelector('button');
    if (del) del.setAttribute('aria-label', `Remove ${roomName(i)}`);
  }

  function renderLayout() {
    $('rooms-edit').replaceChildren(...layout.rooms.map((r, i) => {
      const row = el('div', { class: 'layout-row' });
      const name = el('input', { type: 'text', maxlength: '40', value: r.name, placeholder: 'Living room' });
      name.addEventListener('input', () => { r.name = name.value; renameRoomEverywhere(i); });
      const del = el('button', { type: 'button', class: 'btn-text', 'aria-label': `Remove ${roomName(i)}` }, 'Remove');
      del.addEventListener('click', () => {
        layout.rooms.splice(i, 1);
        for (const x of [...layout.aps, ...layout.devices]) {
          if (x.room === i) { x.room = -1; x.changed = true; } else if (x.room > i) x.room -= 1;
        }
        renderLayout();
      });
      row.append(field(`Room ${i + 1}`, name), del);
      return row;
    }));
    if (!layout.rooms.length) $('rooms-edit').append(el('p', { class: 'fine' }, 'No rooms yet.'));

    $('aps-edit').replaceChildren(...layout.aps.map((a, i) => {
      const row = el('div', { class: 'layout-row' });
      const n = `Access point ${i + 1}`;
      const name = el('input', { type: 'text', maxlength: '40', value: a.name, placeholder: 'Hallway mesh' });
      name.addEventListener('input', () => { a.name = name.value; });
      const room = roomSelect(a.room);
      room.addEventListener('change', () => { a.room = room.value === '' ? -1 : Number(room.value); });
      const channels = el('input', { type: 'text', value: a.channelsText, placeholder: '149/5, 6/2.4', autocapitalize: 'off', spellcheck: 'false' });
      channels.addEventListener('input', () => { a.channelsText = channels.value; });
      const bssids = el('input', { type: 'text', value: a.bssidsText, placeholder: 'optional', autocapitalize: 'off', spellcheck: 'false' });
      bssids.addEventListener('input', () => { a.bssidsText = bssids.value; });
      const del = el('button', { type: 'button', class: 'btn-text row-end', 'aria-label': `Remove ${a.name || n}` }, 'Remove access point');
      del.addEventListener('click', () => { layout.aps.splice(i, 1); renderLayout(); });
      row.append(field(n, name), field(`${n}: room`, room), field(`${n}: channels`, channels), field(`${n}: radio ids`, bssids), del);
      return row;
    }));
    if (!layout.aps.length) $('aps-edit').append(el('p', { class: 'fine' }, 'No access points yet.'));

    $('devices-list').replaceChildren(...layout.devices.map((d, i) => {
      const row = el('div', { class: 'layout-row' });
      const name = el('input', { type: 'text', maxlength: '40', value: d.name });
      name.addEventListener('input', () => { d.name = name.value; d.changed = true; });
      const room = roomSelect(d.room);
      room.addEventListener('change', () => { d.room = room.value === '' ? -1 : Number(room.value); d.changed = true; });
      row.append(field(`Device ${i + 1}`, name), field(`Device ${i + 1}: room`, room));
      if (d.status !== 'removed') {
        const del = el('button', { type: 'button', class: 'btn-text', 'aria-label': `Remove the device ${d.name}` }, 'Remove');
        del.addEventListener('click', async () => {
          if (!window.confirm(`Remove ${d.name}? It stops reporting at once; its history stays.`)) return;
          del.disabled = true;
          try { await sendJson('DELETE', `api/devices/${encodeURIComponent(d.id)}`); await refreshDevices(); } catch (error) { say('layout-msg', error.message, true); del.disabled = false; }
        });
        row.append(del);
      }
      const bits = [d.kind === 'monitor' ? 'Second monitor' : 'Room probe', PLATFORMS[d.platform] || '', d.enrolledAt ? `added ${when(d.enrolledAt)}${d.addedBy ? ` by ${d.addedBy}` : ''}` : ''];
      const meta = el('span', { class: 'meta' }, `${bits.filter(Boolean).join(' · ')} · `);
      meta.append(el('span', { class: `status-${d.status}` }, STATUS[d.status] || d.status));
      if (d.restored) meta.append(document.createTextNode(' · restored from a backup: name it and pick its room'));
      row.append(meta);
      return row;
    }));
    if (!layout.devices.length) $('devices-list').append(el('p', { class: 'fine' }, 'No devices yet. Add one under Add a device.'));

    const fp = layout.fingerprint;
    $('fingerprint').textContent = fp
      ? `Probes measure only on the network whose router is ${fp.router} (subnet ${fp.subnet}). Set by the first probe enrolled.`
      : 'Not set yet: the first room probe enrolled records the home network it sees.';
  }

  const roomsSnapshot = (body) => JSON.stringify([body.rooms, body.accessPoints]);
  function fromServer(body) {
    generation += 1;
    const roomOf = (id) => body.rooms.findIndex((r) => r.id === id);
    loadedRooms = roomsSnapshot(body);
    layout = {
      revision: body.revision,
      fingerprint: body.fingerprint || null,
      rooms: body.rooms.map((r) => ({ id: r.id, name: r.name })),
      aps: body.accessPoints.map((a) => ({ id: a.id, name: a.name, room: roomOf(a.roomId),
        channelsText: (a.channels || []).map((c) => `${c.channel}/${c.band}`).join(', '), bssidsText: (a.bssids || []).join(', ') })),
      devices: body.devices.map((d) => ({ ...d, room: roomOf(d.homeRoomId), changed: false })),
    };
    renderLayout();
    renderDeviceRooms(body.rooms);
  }

  async function loadLayout() {
    try {
      fromServer(await getJson('api/topology'));
      say('layout-msg', '');
    } catch {
      say('layout-msg', "Couldn't load the rooms and devices; reopen the page to try again.", true);
    }
  }

  // Takes in what changed elsewhere (devices enrolled or removed) without losing unsaved edits, as long as nobody
  // changed the rooms or access points meanwhile; if they did, offers to load the latest instead.
  let generation = 0; // bumped by every load and save: a refresh that started before one is stale
  async function refreshDevices() {
    if (!layout) return loadLayout();
    const started = generation;
    let body;
    try { body = await getJson('api/topology'); } catch { return undefined; }
    if (started !== generation || body.revision === layout.revision) return undefined;
    if (roomsSnapshot(body) !== loadedRooms) { offerLatest(); return undefined; }
    const edits = new Map(layout.devices.filter((d) => d.changed).map((d) => [d.id, d]));
    // Rooms are positions in this page's list, which may hold unsaved edits: look each room up there.
    const roomOf = (id) => (id ? layout.rooms.findIndex((r) => r.id === id) : -1);
    layout.revision = body.revision;
    layout.fingerprint = body.fingerprint || null;
    layout.devices = body.devices.map((d) => {
      const mine = edits.get(d.id);
      return mine ? { ...d, name: mine.name, room: mine.room, changed: true } : { ...d, room: roomOf(d.homeRoomId), changed: false };
    });
    renderLayout();
    return undefined;
  }
  function offerLatest() {
    const msg = $('layout-msg');
    msg.textContent = 'The rooms changed on Home Watch since this page loaded them. ';
    msg.classList.add('bad');
    const btn = el('button', { type: 'button', class: 'btn-text add' }, 'Load the latest (your unsaved changes here are dropped)');
    btn.addEventListener('click', loadLayout);
    msg.append(btn);
  }

  // "149/5, 6/2.4" -> [{ channel: 149, band: '5' }, ...], or null when something doesn't read.
  function parseChannels(text) {
    const out = [];
    for (const p of text.split(/[\s,]+/).filter(Boolean)) {
      const m = /^(\d{1,3})\/(2\.4|5|6)$/.exec(p);
      if (!m) return null;
      out.push({ channel: Number(m[1]), band: m[2] });
    }
    return out;
  }
  const roomRef = (i) => {
    const room = i >= 0 ? layout.rooms[i] : null;
    if (!room) return { roomId: null };
    return room.id ? { roomId: room.id } : { roomIndex: i };
  };

  $('layout-card').addEventListener('input', () => { if ($('layout-msg').textContent === 'Saved.') say('layout-msg', ''); });
  $('add-room').addEventListener('click', () => {
    if (!layout) return;
    layout.rooms.push({ name: '' });
    renderLayout();
    $('rooms-edit').querySelector('.layout-row:last-child input')?.focus();
  });
  $('add-ap').addEventListener('click', () => {
    if (!layout) return;
    layout.aps.push({ name: '', room: -1, channelsText: '', bssidsText: '' });
    renderLayout();
  });
  $('layout-save').addEventListener('click', async () => {
    if (!layout) return;
    const accessPoints = [];
    for (const a of layout.aps) {
      const channels = parseChannels(a.channelsText);
      if (!channels) { say('layout-msg', `${a.name || 'An access point'}: write channels like 149/5 or 6/2.4.`, true); return; }
      const bssids = a.bssidsText.split(/[\s,]+/).filter(Boolean);
      accessPoints.push({ ...(a.id ? { id: a.id } : {}), name: a.name, ...roomRef(a.room), channels, bssids });
    }
    const body = {
      revision: layout.revision,
      rooms: layout.rooms.map((r) => ({ ...(r.id ? { id: r.id } : {}), name: r.name })),
      accessPoints,
      devices: layout.devices.filter((d) => d.changed).map((d) => ({ id: d.id, name: d.name, ...roomRef(d.room) })),
    };
    const save = $('layout-save');
    save.disabled = true;
    try {
      const result = await sendJson('PUT', 'api/topology', body);
      fromServer(result.topology);
      say('layout-msg', 'Saved.');
    } catch (error) {
      if (error.status === 409) offerLatest(); else say('layout-msg', error.message, true);
    } finally { save.disabled = false; }
  });

  // The page's own address, which is also the address probes report to (only a plain https or local address is
  // ever put in a command).
  function homeWatchUrl() {
    const url = new URL('.', window.location.href).href.replace(/\/$/, '');
    return /^(https:\/\/[A-Za-z0-9.-]+(:\d+)?|http:\/\/127\.0\.0\.1:\d+)(\/[A-Za-z0-9._~-]+)*$/.test(url) ? url : null;
  }
  function installSteps(kind, platform, code) {
    const url = homeWatchUrl();
    if (kind !== 'room' || platform !== 'macos' || !url) return null;
    return [`curl -fsSLO '${url}/probe/macos/install.sh'`, 'less install.sh', `zsh install.sh '${url}' ${code}`].join('\n');
  }
  // ── Add a device (anyone in the household: a kid adds their own computer) ──────────────────────────
  // The room menu lists saved rooms only, by id. A parent's saved layout refreshes it.
  function renderDeviceRooms(rooms) {
    const select = $('device-room');
    const picked = select.value;
    select.replaceChildren(el('option', { value: '' }, 'Pick later'), ...rooms.map((r) => el('option', { value: r.id }, r.name)));
    if (rooms.some((r) => r.id === picked)) select.value = picked;
  }
  async function loadDeviceRooms() {
    try { renderDeviceRooms((await getJson('api/topology')).rooms); } catch { /* "Pick later" still works */ }
  }
  let codeTimer = null;
  $('device-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const kind = $('device-kind').value;
    const platform = $('device-platform').value;
    const submit = $('device-form').querySelector('button[type=submit]');
    submit.disabled = true;
    try {
      const made = await sendJson('POST', 'api/devices/code', { kind, name: $('device-name').value, platform,
        homeRoomId: $('device-room').value || null });
      const steps = installSteps(kind, platform, made.code);
      const box = el('div', { class: 'device-code' });
      box.append(el('div', {}, `Code for ${made.name}:`), el('div', { class: 'code' }, made.code),
        el('div', { class: 'fine' }, `Works once, until ${clock(made.expiresAt)}. Once it's installed, it shows under Rooms.`));
      if (steps) box.append(el('div', { class: 'fine' }, 'On that Mac, in Terminal (read install.sh before running it):'), el('pre', {}, steps));
      else if (kind === 'room' && platform === 'macos') box.append(el('div', { class: 'fine' }, 'Open Home Watch at its https address to see the install commands (this address can\'t be used by the installer).'));
      $('device-code').replaceChildren(box);
      say('device-msg', '');
      $('device-name').value = '';
      // Watch for it to enroll (every 10 s while the code lasts).
      clearInterval(codeTimer);
      codeTimer = setInterval(() => {
        if (Date.now() / 1000 > made.expiresAt) { clearInterval(codeTimer); return; }
        if (document.hidden) return;
        if (layout) refreshDevices();
        refreshRooms();
      }, 10000);
    } catch (error) { say('device-msg', error.message, true); } finally { submit.disabled = false; }
  });
  // Coming back from the Mac where the probe was installed: pick up the new device.
  document.addEventListener('visibilitychange', () => { if (!document.hidden && layout && !$('layout-card').classList.contains('hidden')) refreshDevices(); });

  // ── Reports ──────────────────────────────────────────────────────────────────────────────────────────
  // Each download is a plain link (the browser streams the file to disk); its query is the range and the opt-ins.
  const REPORTS = [
    { kind: 'pdf', label: 'Report for your provider', format: 'PDF', primary: true },
    { kind: 'incidents', label: 'Incidents' },
    { kind: 'summary', label: 'Per-minute summary' },
    { kind: 'events', label: 'Events' },
    { kind: 'notes', label: 'Notes', needsNotes: true },
    { kind: 'samples', label: 'Every ping', maxDays: 7 },
  ];
  let coverage = { raw: null };
  async function loadCoverage() {
    try { coverage = await getJson('api/report/coverage'); renderReports(); } catch { /* the server says so on download */ }
  }
  function dateInputValue(t) {
    const p = wallParts(t);
    return `${p.year}-${p.month}-${p.day}`;
  }
  function reportRange() {
    const choice = $('report-range').value;
    // Whole seconds, so "7 days" is exactly 7 days, as the server counts it.
    const to = Math.floor(Date.now() / 1000);
    if (choice !== 'custom') return { from: to - Number(choice) * 86400, to };
    const from = householdEpoch(`${$('report-from').value}T00:00`);
    const through = householdEpoch(`${$('report-to').value}T00:00`);
    // "Through" the end date: the next household midnight (a DST day's length is settled by householdEpoch).
    const next = Number.isFinite(through) ? householdEpoch(`${dateInputValue(through + 36 * 3600)}T00:00`) : NaN;
    return { from, to: Math.min(next, to) };
  }
  function renderReports() {
    const custom = $('report-range').value === 'custom';
    $('report-from-field').classList.toggle('hidden', !custom);
    $('report-to-field').classList.toggle('hidden', !custom);
    const { from, to } = reportRange();
    const withNotes = $('report-notes').checked;
    const inRange = notesCache.filter((n) => n.at >= from && n.at < to);
    $('report-notes-count').textContent = `(${inRange.length} in range)`;
    $('report-notes-list').classList.toggle('hidden', !withNotes || !inRange.length);
    $('report-notes-list').replaceChildren(...inRange.slice().reverse().map((n) => el('li', {}, `${when(n.at)}: ${n.text}`)));
    const valid = Number.isFinite(from) && Number.isFinite(to) && from < to;
    const reasons = [];
    if (!valid) reasons.push('Choose a start date before the end date.');
    const days = (to - from) / 86400;
    // Raw samples are kept for 30 days: the household day the range starts on must be one of them.
    const rawShort = valid && (!coverage.raw || dateInputValue(from) < coverage.raw);
    if (valid && days > 7) reasons.push('Every ping: at most 7 days.');
    else if (rawShort) reasons.push(coverage.raw ? `Every ping: kept from ${coverage.raw} on.` : 'Every ping: none kept yet.');
    if (valid && coverage.minutes && dateInputValue(from) < coverage.minutes) reasons.push(`Summary: hourly, since minute rows start ${coverage.minutes} (they're kept 90 days).`);
    if (!withNotes) reasons.push('Notes: tick "Include notes" first.');
    say('report-msg', reasons.join(' '), !valid);
    $('downloads').replaceChildren(...REPORTS.map((r) => {
      const blocked = !valid || (r.needsNotes && !withNotes) || (r.maxDays && (days > r.maxDays || rawShort));
      const q = r.kind === 'pdf' ? new URLSearchParams({ from: String(Math.floor(from)), to: String(Math.floor(to)) })
        : new URLSearchParams({ kind: r.kind, from: String(Math.floor(from)), to: String(Math.floor(to)) });
      if ($('report-ip').checked) q.set('ip', '1');
      if (withNotes) q.set('notes', '1');
      const text = `${r.label} (${r.format || 'CSV'})`;
      const cls = `download${r.primary ? ' primary' : ''}`;
      const a = blocked ? el('a', { class: cls, 'aria-disabled': 'true' }, text)
        : el('a', { class: cls, href: `api/report.${r.kind === 'pdf' ? 'pdf' : 'csv'}?${q}`, download: '' }, text);
      return a;
    }));
  }
  for (const id of ['report-range', 'report-from', 'report-to', 'report-ip', 'report-notes']) $(id).addEventListener('change', renderReports);

  async function loadMe() {
    try { me = await getJson('api/me'); } catch { me = { canWrite: false }; }
    if (!timezone) { try { timezone = (await getJson('api/status')).timezone; } catch { /* the device's zone until then */ } }
    const today = Date.now() / 1000;
    $('report-from').value = dateInputValue(today - 7 * 86400);
    $('report-to').value = dateInputValue(today);
    renderReports();
    loadCoverage();
    $('note-form').classList.toggle('hidden', !me.canWrite);
    $('settings-card').classList.toggle('hidden', !me.canWrite);
    $('layout-card').classList.toggle('hidden', !me.canWrite);
    $('add-device-card').classList.toggle('hidden', !me.canAddDevice);
    if (me.canAddDevice && !me.canWrite) loadDeviceRooms(); // a parent's loadLayout fills the menu
    if (me.canWrite) {
      $('note-at').value = localInputValue(Date.now() / 1000);
      loadSettings();
      loadLayout();
    }
    renderNotes();
  }
  $('note-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const at = householdEpoch($('note-at').value);
    try {
      await sendJson('POST', 'api/notes', { at, text: $('note-text').value });
      $('note-text').value = '';
      $('note-at').value = localInputValue(Date.now() / 1000);
      say('note-msg', 'Note added.');
      await loadNotes();
      getJson(`api/series?hours=${hours}`).then(renderStrip).catch(() => {});
    } catch (error) { say('note-msg', error.message, true); }
  });

  // ── Rooms ────────────────────────────────────────────────────────────────────────────────────────────
  const ROOM_WORDS = { smooth: 'Good local connection', spiky: 'Local lag', internet: 'Slow internet', quiet: 'Probe offline', few: 'Not enough data', empty: 'No probe' };
  const ROOM_TONES = { smooth: 'ok', spiky: 'warn', internet: 'warn', spiky_internet: 'bad', quiet: 'off', few: 'off', empty: 'off' };
  const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  // Measured long enough in the window to be judged (the server's rule: a Mac waking for a moment isn't).
  const judged = (d, body) => Boolean(d.reporting && d.house && d.house.minutes >= (body.minMinutes ?? 0));
  const pct = (share) => `${(share * 100).toFixed(share > 0 && share < 0.1 ? 1 : 0)}%`;
  // How long ago, in the unit that reads best (a probe may have been off for days).
  function ago(s) {
    if (s < 90) return `${Math.max(0, Math.round(s))} s`;
    if (s < 90 * 60) return `${Math.round(s / 60)} min`;
    if (s < 48 * 3600) return `${Math.round(s / 3600)} h`;
    return `${Math.round(s / 86400)} days`;
  }

  // What made a connection not clean, worst first, in words.
  function troubles(h, body) {
    const out = [];
    const lost = h.sends - h.answered;
    if (h.spikeShare >= body.clean.spikeShare) out.push(`${h.spikes} of ${h.answered} replies took over ${body.spikeMs} ms (usually ${ms(h.medianMs)})`);
    if (h.gapS >= body.clean.gapS) out.push(`no replies at all for ${secs(h.gapS)}`);
    if (lost && h.lossShare >= body.clean.lossShare) out.push(`${lost} of ${h.sends} checks lost`);
    if (h.jitterMs != null && h.jitterMs >= body.clean.jitterMs) out.push(`reply times jumping by ${ms(h.jitterMs)} on average`);
    return out;
  }

  // What a room's not-clean connection is, in the household's words: "laggy" for slow or jumpy replies, "dropouts"
  // for lost ones and gaps. Both the radio and the backhaul may be on this path.
  function worstOf(room, body) {
    return room.devices.filter((d) => judged(d, body) && !d.house.clean).sort((a, b) => b.house.spikeShare - a.house.spikeShare)[0] || null;
  }
  function troubleWords(d, body) {
    const h = d.house;
    const laggy = h.spikeShare >= body.clean.spikeShare || (h.jitterMs != null && h.jitterMs >= body.clean.jitterMs);
    return laggy ? 'Local lag' : 'Local dropouts';
  }
  // The pills on a room card: one per trouble, so the room's own Wi-Fi and the house internet read apart
  // ("Local lag", "Slow internet", or both), else one word for how it is.
  function roomPills(room, body) {
    const worst = (room.status === 'spiky' || room.status === 'spiky_internet') ? worstOf(room, body) : null;
    const pills = [];
    if (room.status === 'spiky' || room.status === 'spiky_internet') pills.push({ text: worst ? troubleWords(worst, body) : ROOM_WORDS.spiky, tone: 'warn' });
    if (room.status === 'internet' || room.status === 'spiky_internet') pills.push({ text: ROOM_WORDS.internet, tone: 'warn' });
    if (pills.length) return pills;
    // The house internet is known whatever this room's probes did: a quiet room or one without enough data still
    // gets its pill when the internet stalled.
    const own = { text: ROOM_WORDS[room.status] || room.status, tone: ROOM_TONES[room.status] || 'off' };
    const stalled = (room.status === 'few' || room.status === 'quiet') && body.internet?.impairedS > 0;
    return stalled ? [own, { text: ROOM_WORDS.internet, tone: 'warn' }] : [own];
  }

  function roomSentence(room, body) {
    const stalled = body.internet ? `the house internet stalled for ${secs(body.internet.impairedS)}` : '';
    // Without the internet's own readings yet, nothing is claimed about it.
    const steadyInternet = body.internet?.knownS > 0
      ? `. No house internet stalls detected (monitored ${body.internet.knownS} of ${body.windowS} seconds)`
      : '. No house internet readings available';
    const worst = worstOf(room, body);
    const why = worst ? troubles(worst.house, body).join('; ') : '';
    const who = worst && room.devices.filter((d) => judged(d, body)).length > 1 ? ` on ${worst.name}` : '';
    const wifi = worst ? troubleWords(worst, body) : ROOM_WORDS.spiky;
    const few = room.devices.filter((d) => d.reporting && d.house);
    switch (room.status) {
      case 'smooth': return 'Steady connection to the house.';
      case 'spiky': return `${wifi}${who}${why ? `: ${why}` : ''}${steadyInternet}.`;
      case 'internet': return `The connection to the house was steady, but ${stalled}.`;
      // Two troubles, two pills, two sentences: the room's Wi-Fi, then the house internet.
      case 'spiky_internet': return `${wifi}${who}${why ? `: ${why}` : ''}. Separately, ${stalled}.`;
      case 'quiet': return `No probe here has reported in the last ${secs(body.quietS)} (off, asleep or away)${body.internet?.impairedS > 0 ? `. Meanwhile ${stalled}` : ''}.`;
      // Why it measured so little isn't known (asleep, just woken, or off the network part of the time): not guessed.
      case 'few': if (!few.length) {
        // Reporting, but nothing measured to the house: Home Watch hasn't told it what to measure, or it just started.
        return `${body.homeServerKnown === false
          ? 'The probe here is working, but Home Watch can\'t find its own address on the home network, so there is nothing to measure against. A parent can set it in Settings'
          : 'The probe here is reporting, but hasn\'t measured its connection to the house in this time'}${body.internet?.impairedS > 0 ? `. Meanwhile ${stalled}` : ''}.`;
      }
      return `In the last ${secs(body.windowS)}, ${few.map((d) => `${d.name} measured for only ${plural(d.house.minutes, 'minute')}`).join(' and ')}: `
        + `not enough to judge${body.internet?.impairedS > 0 ? `. Meanwhile ${stalled}` : ''}.`;
      default: {
        // Its probe is measuring from another room right now (a laptop carried downstairs).
        const away = room.elsewhere || [];
        if (away.length) return `No probe here right now: ${away.map((d) => `${d.name} is measuring from ${d.room || 'another room'}`).join('; ')}.`;
        return me.canAddDevice ? 'No probe in this room yet: add one under Add a device.' : 'No probe in this room yet.';
      }
    }
  }

  // A connection in words: the typical round trip, the slow replies, the lost ones; jitter only when it's the trouble.
  function connectionLine(h, body) {
    if (!h) return 'nothing measured yet';
    const lost = h.sends - h.answered;
    const parts = [`usually ${ms(h.medianMs)}`, plural(h.spikes, 'slow reply', 'slow replies'), lost ? `${lost} lost` : 'none lost'];
    if (h.jitterMs != null && h.jitterMs >= body.clean.jitterMs) parts.push(`reply times jumping by ${ms(h.jitterMs)}`);
    if (h.minutes < (body.minMinutes ?? 0)) parts.push(`only ${plural(h.minutes, 'minute')} measured`);
    return parts.join(' · ');
  }

  // One probe, three independent paths. A single public destination is not the house quorum.
  function pathComparison(d, body) {
    const box = el('details', { class: 'room-paths', 'data-device': d.id });
    const summary = el('summary', { 'aria-label': `Compare paths for ${d.name}` }, 'Compare paths');
    const table = el('table', { 'aria-label': `Round trips from ${d.name} in this room over the last ${secs(body.windowS)}` });
    const head = el('tr');
    for (const label of ['To', 'Server', 'Router', 'Public']) head.append(el('th', { scope: 'col' }, label));
    table.append(head);
    const row = (name, value) => {
      const tr = el('tr');
      tr.append(el('th', { scope: 'row' }, name));
      for (const path of [d.house, d.router, d.internet]) tr.append(el('td', {}, path ? value(path) : '—'));
      table.append(tr);
    };
    row('Minutes', (p) => p.minutes);
    row('Sent', (p) => p.sends);
    row('Median', (p) => ms(p.medianMs));
    row('95th pct', (p) => ms(p.p95Ms));
    row('Worst', (p) => ms(p.maxMs));
    row('Jitter', (p) => ms(p.jitterMs));
    row(`Over ${body.spikeMs} ms`, (p) => p.spikes);
    row('Lost', (p) => p.sends - p.answered);
    row('Longest gap', (p) => `${p.gapS} s`);
    box.append(summary, table);
    const radio = [];
    if (d.snrDb != null) radio.push(`signal-to-noise ${d.snrDb} dB`);
    if (d.txRateMbps != null) radio.push(`transmit link rate ${d.txRateMbps} Mbps`);
    if (radio.length) box.append(el('p', { class: 'fine' }, `Latest Wi-Fi: ${radio.join(' · ')}.`));
    box.append(el('p', { class: 'fine' }, 'Public is one internet target, not the game server. Median and 95th percentile are estimates. Jitter is the average change between consecutive replies. A dash means no reading.'));
    return box;
  }

  function roomDevice(d, body) {
    const node = el('li', { class: 'room-device' });
    node.append(el('span', { class: 'room-device-name' }, d.usuallyIn ? `${d.name} (usually in ${d.usuallyIn})` : d.name));
    const parts = [];
    // Times against the server's clock, not this device's.
    const heard = d.lastHeard ? `last heard ${ago(body.generatedAt - d.lastHeard)} ago` : 'not heard from yet';
    if (!d.reporting) {
      parts.push(d.state === 'away' ? `away from home, ${heard}` : d.state === 'new_router' ? 'sees a different router' : heard);
    } else {
      if (d.link === 'wired') parts.push('wired');
      else if (d.link === 'wifi') {
        parts.push(['Wi-Fi', d.band ? `${d.band} GHz` : null, d.signal ? `${d.signal.toLowerCase()} signal` : null].filter(Boolean).join(', '));
      }
      if (d.accessPoint) parts.push(`near ${d.accessPoint}`);
      parts.push(connectionLine(d.house, body));
      if (judged(d, body) && !d.house.clean) node.classList.add('is-warn');
    }
    node.append(el('span', { class: 'room-device-detail' }, parts.join(' · ')));
    if (d.reporting && (d.house || d.router || d.internet)) node.append(pathComparison(d, body));
    return node;
  }

  // Rooms with something to show come first, as cards; rooms with no probe at all (none here, none living here)
  // share one line at the end.
  const bare = (room) => Boolean(room.id && room.status === 'empty' && !(room.elsewhere || []).length && !room.homed);
  function renderRooms(body) {
    const card = $('rooms-card');
    if (!body.ready || !body.rooms.length) { card.classList.add('hidden'); return; }
    card.classList.remove('hidden');
    // Preserve disclosures and keyboard focus when either polling timer rebuilds the cards.
    const expanded = [...card.querySelectorAll('.room-paths[open]')].map((box) => box.dataset.device);
    const focusedPath = document.activeElement?.closest('.room-paths')?.dataset.device;
    const focused = document.activeElement?.classList?.contains('room-more') ? document.activeElement.dataset.room : null;
    const shown = body.rooms.filter((room) => !bare(room));
    const empty = body.rooms.filter(bare);
    $('rooms').replaceChildren(...shown.map((room) => {
      const node = el('article', { class: `room tone-${ROOM_TONES[room.status] || 'off'}` });
      const head = el('div', { class: 'room-head' });
      // A list, so a screen reader says the pills apart ("Laggy Wi-Fi", "Slow internet").
      const pills = el('div', { class: 'room-pills', role: 'list', 'aria-label': 'Status' });
      pills.append(...roomPills(room, body).map((p) => el('span', { class: `room-word is-${p.tone}`, role: 'listitem' }, p.text)));
      head.append(el('h3', { class: 'room-name' }, room.name ?? 'No room set'), pills);
      node.append(head, el('p', { class: 'room-sentence' }, roomSentence(room, body)));
      // The room's own totals only when they add up more than one device (otherwise the device line says it).
      if (room.house && room.status !== 'quiet' && room.devices.filter((d) => judged(d, body)).length > 1) {
        node.append(el('p', { class: 'room-numbers' }, `All together: ${connectionLine(room.house, body)}`));
      }
      if (room.devices.length) {
        const list = el('ul', { class: 'room-devices' });
        list.append(...room.devices.map((d) => roomDevice(d, body)));
        node.append(list);
      }
      // A history only where there's one to show: a probe lives here or is measuring here.
      if (room.id && (room.devices.length || room.homed)) {
        const open = openRoom === room.id;
        const more = el('button', { type: 'button', class: 'btn-text room-more', 'data-room': room.id, 'aria-expanded': String(open), 'aria-controls': 'room-history' },
          open ? 'Hide the history' : `History, ${rangeWords()}`);
        more.addEventListener('click', () => toggleRoom(room.id));
        node.append(more);
        if (open) {
          node.classList.add('is-open');
          const box = el('div', { id: 'room-history', 'aria-live': 'polite' });
          box.append(historyNode || el('p', { class: 'fine room-history' }, 'Loading…'));
          node.append(box);
        }
      }
      return node;
    }));
    if (empty.length) {
      const names = empty.map((room) => room.name).join(', ');
      $('rooms').append(el('p', { class: 'fine rooms-empty' },
        `No probe yet: ${names}.${me.canAddDevice ? ' Add one under Add a device.' : ''}`));
    }
    for (const box of card.querySelectorAll('.room-paths')) {
      box.open = expanded.includes(box.dataset.device);
      if (focusedPath === box.dataset.device) box.querySelector('summary').focus({ preventScroll: true });
    }
    if (focused) $('rooms').querySelector(`.room-more[data-room="${CSS.escape(focused)}"]`)?.focus();
  }

  // ── A room's history (tap a room) ────────────────────────────────────────────────────────────────────
  // Each probe's connection to the house over the house strip's own span, under a thin copy of the house internet
  // strip, so a spike in a room can be lined up with a stall of the house's. One room open at a time; it stays open
  // across the 30 s refreshes and is fetched again with the charts (every minute) or when the range changes.
  let openRoom = null;
  let historyNode = null;
  let historyAsked = 0;
  const rangeWords = () => (hours <= 1 ? 'last hour' : 'last 24 hours');
  function toggleRoom(id) {
    openRoom = openRoom === id ? null : id;
    historyNode = null;
    if (lastRooms) renderRooms(lastRooms);
    if (openRoom) loadHistory();
  }
  // The span is the house strip's: until its data is here, the strip's own load calls this again.
  async function loadHistory() {
    const id = openRoom;
    if (!id || !lastSeries) return;
    const asked = ++historyAsked;
    const series = lastSeries;
    let body = null;
    let failed = false;
    try { body = await getJson(`api/rooms/${encodeURIComponent(id)}/history?from=${series.from}&to=${series.to}`); } catch { failed = true; }
    if (asked !== historyAsked || openRoom !== id) return; // a newer request, or the room was closed
    // A failed refresh keeps the chart already drawn (it tries again in a minute).
    if (failed && historyNode && !historyNode.classList.contains('fine')) return;
    historyNode = failed ? el('p', { class: 'fine room-history' }, "Couldn't load this room's history; it will try again in a minute.")
      : body.ready ? renderHistory(body, series)
        : el('p', { class: 'fine room-history' }, 'Home Watch is restoring a backup; the history is back in a minute.');
    if (lastRooms) renderRooms(lastRooms);
  }

  const W_HIST = 1000; // the strips are drawn in a fixed box and stretched to the card's width (text stays in HTML)
  function historyStrip(height, label) {
    return svg('svg', { class: 'hist-strip', viewBox: `0 0 ${W_HIST} ${height}`, preserveAspectRatio: 'none', role: 'img', 'aria-label': label, height });
  }
  function moveWords(m, here) {
    // A change from another day (the 24 h view crosses midnight) says which.
    const day = (t) => dayFmt().format(new Date(t * 1000));
    const at = day(m.t) === day(Date.now() / 1000) ? clock(m.t) : when(m.t);
    if (m.kind === 'away') return `left home at ${at}`;
    if (m.kind === 'wired') return `plugged in (wired) at ${at}`;
    if (!m.accessPoint) return `moved to an access point that isn't in the list at ${at}`;
    return `moved to ${m.accessPoint}${m.room && m.room !== here ? ` (${m.room})` : ''} at ${at}`;
  }
  function renderHistory(body, series) {
    const wrap = el('div', { class: 'room-history' });
    const span = body.to - body.from;
    const x = (t) => ((t - body.from) / span) * W_HIST;
    const bw = (body.binS / span) * W_HIST;

    // The house internet, from the strip above (only when it covers the same span).
    if (series && Math.abs(series.from - body.from) < 60 && Math.abs(series.to - body.to) < 60) {
      const H = 12;
      const stalls = series.points.filter((p) => p.impairedS > 0).length;
      const measured = series.points.some((p) => p.knownS >= 1);
      const house = historyStrip(H, stalls ? `House internet: stalled in ${stalls} minutes`
        : measured ? 'House internet: no stalls in measured time' : 'House internet: not measured');
      house.append(svg('rect', { class: 'hist-none', x: 0, y: 0, width: W_HIST, height: H }));
      const w = (60 / span) * W_HIST;
      for (const p of series.points) {
        if (p.knownS < 1) continue;
        const cls = p.impairedS > 0 ? 'hist-stall' : 'hist-ok';
        house.append(svg('rect', { class: cls, x: x(p.t).toFixed(2), y: 0, width: (w + 0.5).toFixed(2), height: H }));
      }
      const row = el('div', { class: 'hist-row' });
      row.append(el('div', { class: 'hist-label' }, 'House internet'), house);
      wrap.append(row);
    }

    // Each probe: the typical round trip to the house (log scale, 1 ms to 1 s), spikes on top, loss underneath,
    // hatched where it was measuring from another room, empty where it wasn't measuring.
    const H = 44;
    const y = (v) => H - 4 - (Math.log10(Math.min(Math.max(v, 1), 1000)) / 3) * (H - 10);
    if (!body.devices.length) wrap.append(el('p', { class: 'fine' }, `No probe measured from here in the ${rangeWords()}.`));
    for (const d of body.devices) {
      // A bin with all sends lost was measured, even though it has no median to plot.
      const here = d.points.filter((p) => !p.elsewhere && p.lossShare != null);
      // A stretch is laggy when its slow replies cross the line, not for one slow reply in a thousand.
      const laggy = (p) => (p.spikeShare ?? 0) >= body.clean.spikeShare;
      const spiky = here.filter(laggy).length;
      const lossy = here.filter((p) => p.lossShare >= body.clean.lossShare || p.gapS >= body.clean.gapS).length;
      const summary = here.length
        ? `${d.name}: measured here for ${ago(here.length * body.binS)}${spiky ? `, laggy for ${ago(spiky * body.binS)} of it` : ''}${lossy ? `, losses in ${ago(lossy * body.binS)}` : ''}`
        : `${d.name}: nothing measured here`;
      const strip = historyStrip(H, summary);
      strip.append(svg('rect', { class: 'hist-none', x: 0, y: 0, width: W_HIST, height: H }));
      for (const g of [1, 10, 100]) strip.append(svg('line', { class: 'hist-grid', x1: 0, x2: W_HIST, y1: y(g), y2: y(g) }));
      const segments = [];
      let current = [];
      let prevT = null;
      for (const p of d.points) {
        const x0 = x(p.t);
        if (p.elsewhere) strip.append(svg('rect', { class: 'hist-elsewhere', x: x0.toFixed(2), y: 0, width: (bw + 1).toFixed(2), height: H }));
        if (p.elsewhere || p.medianMs == null || (prevT != null && p.t - prevT > body.binS)) { if (current.length) segments.push(current); current = []; }
        if (!p.elsewhere && p.lossShare != null) {
          strip.append(svg('rect', { class: 'hist-measured', x: x0.toFixed(2), y: 0, width: (bw + 1).toFixed(2), height: H })); // + 1: no seams between bins
          if (laggy(p)) strip.append(svg('rect', { class: 'hist-spike', x: x0.toFixed(2), y: 0, width: Math.max(bw, 1.5).toFixed(2), height: 5 }));
          if (p.lossShare >= body.clean.lossShare || p.gapS >= body.clean.gapS) {
            strip.append(svg('rect', { class: 'hist-loss', x: x0.toFixed(2), y: H - 4, width: Math.max(bw, 1.5).toFixed(2), height: 4 }));
          }
          if (p.medianMs != null) current.push([x0, y(p.medianMs)]);
        }
        prevT = p.t;
      }
      if (current.length) segments.push(current);
      // A lone bin is a short dash, so it still shows.
      // Each point at its bin's centre; a lone bin is a dash across the bin, so it still shows.
      const pt = ([px, py]) => `${(px + bw / 2).toFixed(1)},${py.toFixed(1)}`;
      strip.append(svg('path', { class: 'hist-line', d: segments.map((seg) => (seg.length === 1
        ? `M${seg[0][0].toFixed(1)},${seg[0][1].toFixed(1)}h${Math.max(bw, 3).toFixed(1)}` : `M${seg.map(pt).join('L')}`)).join(' ') }));
      for (const m of d.moves) {
        const line = svg('line', { class: 'hist-move', x1: x(m.t), x2: x(m.t), y1: 0, y2: H });
        const title = svg('title');
        title.textContent = moveWords(m, body.room.name);
        line.append(title);
        strip.append(line);
      }
      const name = `${d.name}${d.removed ? ' (removed)' : d.usuallyHere ? '' : ' (visiting)'}`;
      const row = el('div', { class: 'hist-row' });
      row.append(el('div', { class: 'hist-label' }, name), strip);
      if (d.moves.length) {
        const shown = d.moves.slice(-4).map((m) => moveWords(m, body.room.name));
        const more = d.moves.length > 4 ? `${d.moves.length - 4} earlier changes; ` : '';
        row.append(el('p', { class: 'hist-moves' }, `${more}${shown.join('; ')}.`));
      }
      wrap.append(row);
    }

    // The shared time axis.
    const axis = el('div', { class: 'hist-axis', 'aria-hidden': 'true' });
    const ticks = 4;
    for (let i = 0; i <= ticks; i += 1) {
      const tick = el('span', {}, clock(body.from + (span * i) / ticks));
      tick.style.left = `${(i / ticks) * 100}%`;
      axis.append(tick);
    }
    wrap.append(axis);
    wrap.append(el('p', { class: 'fine hist-legend' },
      `Line: typical round trip to the house (1 ms to 1 s). Orange: laggy (${Math.round(body.clean.spikeShare * 100)}% or more of replies took over ${body.spikeMs} ms). Red: lost replies. Gray band: measuring from another room. Pale: off, asleep or away.`));
    return wrap;
  }

  let lastRooms = null;
  async function refreshRooms() {
    try {
      lastRooms = await getJson('api/rooms');
      // The open room was deleted, or has no card any more: close it rather than keep asking for it.
      if (openRoom && lastRooms.ready && !lastRooms.rooms.some((r) => r.id === openRoom && !bare(r))) { openRoom = null; historyNode = null; }
      renderRooms(lastRooms);
    } catch (error) {
      console.warn('Home Watch: refreshing the rooms failed; the next pass will try again.', error);
    }
  }

  // ── Refresh ──────────────────────────────────────────────────────────────────────────────────────────
  async function refreshStatus() {
    try { renderStatus(await getJson('api/status')); } catch (error) {
      $('answer').className = 'answer tone-unknown';
      // The sign-in gate's own refusals say what they are; anything else is lost contact.
      if (error.status === 403 && error.body?.error) {
        $('headline').textContent = 'No access';
        $('sentence').textContent = `${error.body.error} Ask whoever runs Home Base to give you access to Home Watch.`;
      } else if (error.status === 503 && error.body?.error) {
        $('headline').textContent = "Can't check who you are";
        $('sentence').textContent = `${error.body.error} It will keep trying.`;
      } else {
        $('headline').textContent = "Can't reach Home Watch";
        $('sentence').textContent = 'The page lost contact with Home Watch. It will keep trying.';
      }
    }
  }
  async function refreshSlow() {
    try {
      await loadNotes();
      const [series, heat, incidents] = await Promise.all([getJson(`api/series?hours=${hours}`), getJson('api/heatmap?days=14'), getJson('api/incidents?days=7')]);
      timezone = timezone || series.timezone;
      renderStrip(series);
      renderHeatmap(heat);
      renderIncidents(incidents);
      loadHistory();
    } catch (error) {
      console.warn('Home Watch: refreshing the charts failed; the next pass will try again.', error);
    }
  }

  document.querySelectorAll('.segmented button').forEach((b) => b.addEventListener('click', () => {
    hours = Number(b.dataset.hours);
    document.querySelectorAll('.segmented button').forEach((o) => o.setAttribute('aria-selected', String(o === b)));
    getJson(`api/series?hours=${hours}`).then((series) => {
      renderStrip(series);
      if (lastRooms) renderRooms(lastRooms); // the History buttons name the range
      loadHistory();
    }).catch(() => {});
  }));

  // One pair of timers at most, running only while the page is visible (a preloaded or background tab doesn't poll).
  let fast = null;
  let slow = null;
  let roomsTimer = null;
  function stop() {
    clearInterval(fast);
    clearInterval(slow);
    clearInterval(roomsTimer);
    fast = null;
    slow = null;
    roomsTimer = null;
  }
  function start() {
    stop();
    // The internet section first; the rooms load after it and never delay it.
    refreshStatus().then(refreshRooms);
    refreshSlow();
    fast = setInterval(refreshStatus, 2000);
    slow = setInterval(refreshSlow, 60000);
    roomsTimer = setInterval(refreshRooms, 30000);
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) stop(); else start(); });
  loadMe();
  if (!document.hidden) start();
}());
