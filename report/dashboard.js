/* No dependencies or network requests. The same model is exercised by Node tests. */
(() => {
  'use strict';
  // Point columns: UTC minute, probe, recorded, usable, reachable/OK, sent, received, median ms, worst state.
  const T = 0, P = 1, N = 2, V = 3, O = 4, S = 5, R = 6, L = 7, STATE = 8;
  const eventInfo = {
    path: ['Path degradation', 'One or both public paths lost packets; at least one still replied.', 'network'],
    upstream: ['Upstream interruption?', 'Both public paths unanswered; local gateway replied.', 'network'],
    local: ['Local-link interruption?', 'Gateway and both public paths unanswered. Cause unconfirmed.', 'network'],
    unclassified: ['Public paths unanswered', 'Both public paths unanswered; gateway evidence missing.', 'network'],
    gap: ['Missing measurements', 'No usable ping samples. Network and power state unknown.', 'gap'],
    dns: ['DNS failure', 'Configured-resolver check failed.', 'service'],
    https: ['HTTPS failure', 'Website check failed; not evidence of a whole-internet outage.', 'service'],
    boot: ['Router boot', 'Cause unknown. A boot does not establish a power outage.', 'boot'],
    baseline: ['First recorded boot', 'Baseline record, not counted as an observed restart.', 'boot']
  };
  const pct = (n, d) => d ? 100 * n / d : null;
  const sum = (rows, col) => rows.reduce((a, p) => a + p[col], 0);
  function quantile(values, q) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b), pos = (sorted.length - 1) * q;
    return sorted[Math.floor(pos)] + (sorted[Math.ceil(pos)] - sorted[Math.floor(pos)]) * (pos % 1);
  }
  function indexData(data) {
    const byProbe = data.history.probes.map(() => []);
    data.history.points.forEach(p => byProbe[p[P]].push(p));
    byProbe.forEach(rows => rows.sort((a, b) => a[T] - b[T]));
    return byProbe;
  }
  function lowerBound(rows, time) {
    let lo = 0, hi = rows.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (rows[mid][T] < time) lo = mid + 1; else hi = mid; }
    return lo;
  }
  function slice(rows, start, end) { return rows.slice(lowerBound(rows, start), lowerBound(rows, end + 1)); }
  function summarize(data, indexed, start, end) {
    const rows = indexed.map(rr => slice(rr, start, end));
    const maps = rows.map(rr => new Map(rr.map(p => [p[T], p])));
    const first = data.collection_started_at ? Math.max(start, Math.floor(Date.parse(data.collection_started_at) / 60000)) : end + 1;
    const expected = Math.max(0, end - first + 1);
    const probes = rows.map((rr, id) => {
      const valid = rr.filter(p => p[V] > 0);
      const latency = valid.filter(p => p[L] !== null).map(p => p[L]);
      const sent = sum(valid, S), received = sum(valid, R);
      return {id, name: data.history.probes[id].name, samples: sum(rr, N), valid: sum(valid, V),
        success: pct(sum(valid, O), sum(valid, V)), loss: pct(sent - received, sent),
        sent, lost: sent - received, median: quantile(latency, .5), p95: quantile(latency, .95),
        failures: sum(valid, V) - sum(valid, O)};
    });
    let paired = 0, reachable = 0, impaired = 0;
    const ticks = new Map();
    function add(kind, m) { if (!ticks.has(kind)) ticks.set(kind, []); ticks.get(kind).push(m); }
    for (let m = first; m <= end; m++) {
      const local = maps[0].get(m), g = maps[1].get(m), b = maps[2].get(m);
      if (![local, g, b].some(p => p && p[V])) add('gap', m);
      if (!g || !b || !g[V] || !b[V]) continue;
      paired++;
      if (g[O] || b[O]) {
        reachable++;
        if (g[STATE] > 1 || b[STATE] > 1) { impaired++; add('path', m); }
      } else add(local && local[V] ? (local[O] ? 'upstream' : 'local') : 'unclassified', m);
    }
    [3, 4].forEach(id => rows[id].forEach(p => { if (p[V] && p[O] < p[V]) add(id === 3 ? 'dns' : 'https', p[T]); }));
    const events = [];
    ticks.forEach((minutes, kind) => {
      let last;
      minutes.forEach(m => {
        if (last && m === last.end + 1) { last.end = m; last.count++; }
        else { last = {kind, start: m, end: m, count: 1}; events.push(last); }
      });
    });
    const bootTimes = data.boots.known_times.map(t => Math.floor(Date.parse(t) / 60000));
    let restarts = 0;
    bootTimes.forEach((m, i) => {
      if (m >= start && m <= end) { if (i) restarts++; events.push({kind: i ? 'boot' : 'baseline', start: m, end: m, count: null}); }
    });
    events.sort((a, b) => b.start - a.start || a.kind.localeCompare(b.kind));
    const publicStats = probes.slice(1, 3), sent = publicStats.reduce((n, p) => n + p.sent, 0), lost = publicStats.reduce((n, p) => n + p.lost, 0);
    return {rows, maps, probes, first, expected, paired, reachable, impaired, failed: paired - reachable,
      reachability: pct(reachable, paired), coverage: pct(paired, expected), loss: pct(lost, sent), sent, lost, restarts, events};
  }
  function interval(span, requested = 0) {
    const desired = Math.max(requested || Math.ceil(span / 150), Math.ceil(span / 3000), 1);
    return [1, 5, 15, 30, 60, 180, 360, 720, 1440, 10080].find(n => n >= desired) || desired;
  }
  function buckets(rows, start, end, step, metric) {
    const bins = Array.from({length: Math.ceil((end - start + 1) / step)}, (_, i) => ({start: start + i * step, end: Math.min(end, start + (i + 1) * step - 1), values: [], usable: 0, ok: 0, sent: 0, received: 0, value: null}));
    rows.forEach(p => {
      const bin = bins[Math.floor((p[T] - start) / step)];
      if (!bin || !p[V]) return;
      bin.usable += p[V]; bin.ok += p[O]; bin.sent += p[S]; bin.received += p[R];
      if (p[L] !== null) bin.values.push(p[L]);
    });
    bins.forEach(b => b.value = metric === 'latency' ? quantile(b.values, .5) : metric === 'loss' ? pct(b.sent - b.received, b.sent) : pct(b.ok, b.usable));
    return bins;
  }
  const model = {indexData, summarize, buckets, interval, quantile, slice};
  if (typeof module !== 'undefined' && module.exports) module.exports = model;
  if (typeof document === 'undefined') return;

  const data = JSON.parse(document.getElementById('dashboard-data').textContent);
  const $ = id => document.getElementById(id);
  const indexed = indexData(data), meta = data.history.probes;
  const colors = ['var(--chart-3)', 'var(--chart-1)', 'var(--chart-2)', 'var(--chart-4)', 'var(--chart-5)'];
  const latest = Math.floor(Date.parse(data.latest_sample_at || data.generated_at) / 60000);
  const firstNetwork = data.collection_started_at ? Math.floor(Date.parse(data.collection_started_at) / 60000) : latest;
  const allStart = Math.min(firstNetwork, ...data.boots.known_times.map(t => Math.floor(Date.parse(t) / 60000)));
  const state = {start: Math.max(firstNetwork, latest - 1439), end: latest, metric: 'latency', selected: new Set([1, 2]), resolution: 0, past: [], filter: 'all', search: '', limit: 30, sort: 'id', descending: false};
  let current, series = [], step = 1, cursor = -1, pinned = false;
  const plot = {w: 920, h: 280, left: 48, right: 12, top: 16, bottom: 32};
  const width = plot.w - plot.left - plot.right, height = plot.h - plot.top - plot.bottom;
  const escape = s => String(s).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
  const value = (n, digits = 1, suffix = '') => n === null || !Number.isFinite(n) ? '—' : n.toLocaleString('en-GB', {minimumFractionDigits: digits, maximumFractionDigits: digits}) + suffix;
  const date = m => new Date(m * 60000);
  const dateLabel = (m, long = false) => date(m).toLocaleString('en-GB', {timeZone: 'UTC', day: '2-digit', month: 'short', ...(long ? {year: 'numeric'} : {}), hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).replace(',', '');
  const timeLabel = m => date(m).toISOString().slice(11, 16);
  const inputValue = m => date(m).toISOString().slice(0, 16);
  const span = () => state.end - state.start + 1;
  const x = m => plot.left + (m - state.start) / span() * width;
  const node = (tag, attrs = {}, text = null) => {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
    Object.entries(attrs).forEach(([k, v]) => el.setAttribute(k, v));
    if (text !== null) el.textContent = text;
    return el;
  };
  function svgAdd(root, tag, attrs, text) { const el = node(tag, attrs, text); root.append(el); return el; }
  function range(start, end, remember = true, preset = null) {
    start = Math.max(allStart, Math.min(latest, Math.floor(start)));
    end = Math.max(start, Math.min(latest, Math.floor(end)));
    if (remember && (start !== state.start || end !== state.end)) state.past.push([state.start, state.end]);
    state.start = start; state.end = end; pinned = false; state.limit = 30;
    document.querySelectorAll('[data-hours]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.hours === preset)));
    render();
  }
  function render() {
    current = summarize(data, indexed, state.start, state.end);
    $('from').value = inputValue(state.start); $('to').value = inputValue(state.end);
    ['from', 'to'].forEach(id => { $(id).min = inputValue(allStart); $(id).max = inputValue(latest); });
    $('range-label').textContent = `${dateLabel(state.start)} → ${dateLabel(state.end)} UTC`;
    $('back').disabled = !state.past.length;
    const n = current;
    $('reach-value').textContent = value(n.reachability, 1, '%');
    $('reach-value').className = n.reachability === null ? '' : n.reachability === 100 ? 'positive' : n.reachability > 0 ? 'warning' : 'negative';
    $('reach-detail').textContent = `${n.reachable.toLocaleString()} / ${n.paired.toLocaleString()} paired minutes`;
    $('loss-value').textContent = value(n.loss, 2, '%'); $('loss-value').className = n.loss > 0 ? 'warning' : '';
    $('loss-detail').textContent = `${n.lost.toLocaleString()} lost / ${n.sent.toLocaleString()} packets`;
    $('coverage-value').textContent = value(n.coverage, 1, '%'); $('coverage-value').className = n.coverage !== null && n.coverage < 95 ? 'warning' : '';
    $('coverage-detail').textContent = `${n.paired.toLocaleString()} / ${n.expected.toLocaleString()} eligible minutes`;
    $('restart-value').textContent = n.restarts; $('restart-value').className = n.restarts ? 'warning' : '';
    renderChart(); renderOverview(); renderAvailability(); renderProbes(); renderAnalysis(); renderEvents();
    try { history.replaceState(null, '', '#' + new URLSearchParams({from: state.start, to: state.end, metric: state.metric, probes: [...state.selected].join(',')})); } catch (_) { /* srcdoc/file previews can disallow history changes */ }
  }
  function renderChart() {
    $('plot').replaceChildren(); $('tooltip').hidden = true; cursor = -1;
    step = interval(span(), state.resolution);
    const visible = [...state.selected].filter(id => state.metric !== 'loss' || meta[id].kind === 'icmp').sort();
    series = visible.map(id => ({id, bins: buckets(current.rows[id], state.start, state.end, step, state.metric)}));
    const labels = {latency: 'Latency', loss: 'Packet loss', success: 'Reachability / success'};
    $('chart-heading').textContent = labels[state.metric];
    $('chart-resolution').textContent = `${step < 60 ? step + 'm' : value(step / 60, step % 60 ? 1 : 0) + 'h'} bins · ${state.metric === 'latency' ? 'median ms' : '%'}`;
    $('probe-toggles').innerHTML = meta.map((p, id) => `<button class="probe-toggle" data-probe="${id}" aria-pressed="${state.selected.has(id)}" ${state.metric === 'loss' && p.kind !== 'icmp' ? 'disabled' : ''}><i class="swatch" style="--probe-color:${colors[id]}"></i>${escape(p.name)}</button>`).join('');
    let max = state.metric === 'success' ? 100 : state.metric === 'loss' ? 1 : 20;
    series.forEach(s => s.bins.forEach(b => { if (b.value !== null) max = Math.max(max, b.value); }));
    const unit = Math.pow(10, Math.floor(Math.log10(max))), ymax = Math.ceil(max / unit / .5) * unit * .5;
    const y = n => plot.top + height * (1 - n / ymax);
    for (let i = 0; i <= 4; i++) {
      const yy = plot.top + height * i / 4;
      svgAdd($('plot'), 'line', {class: 'grid', x1: plot.left, x2: plot.w - plot.right, y1: yy, y2: yy});
      svgAdd($('plot'), 'text', {x: plot.left - 9, y: yy + 3, 'text-anchor': 'end'}, value(ymax * (4 - i) / 4, ymax < 10 ? 1 : 0));
    }
    for (let i = 0; i <= 5; i++) {
      const m = state.start + Math.round((span() - 1) * i / 5);
      svgAdd($('plot'), 'text', {x: plot.left + width * i / 5, y: plot.h - 10, 'text-anchor': i === 0 ? 'start' : i === 5 ? 'end' : 'middle'}, span() > 1440 ? dateLabel(m) : timeLabel(m));
    }
    if (state.start < firstNetwork) {
      svgAdd($('plot'), 'rect', {x: plot.left, y: plot.top, width: Math.min(width, Math.max(0, x(firstNetwork) - plot.left)), height, fill: 'var(--secondary)', opacity: '.45'});
      svgAdd($('plot'), 'text', {x: plot.left + 8, y: plot.top + 13}, 'Before network collection');
    }
    data.boots.known_times.forEach(time => {
      const m = Math.floor(Date.parse(time) / 60000);
      if (m >= state.start && m <= state.end) {
        const line = svgAdd($('plot'), 'line', {class: 'boot-line', x1: x(m), x2: x(m), y1: plot.top, y2: plot.top + height});
        line.append(node('title', {}, `Router boot · ${dateLabel(m)} UTC · cause unknown`));
        svgAdd($('plot'), 'text', {x: x(m) + 4, y: plot.top + 10, fill: 'var(--warning)'}, '↻');
      }
    });
    let validCount = 0;
    series.forEach(s => {
      let d = '', drawing = false;
      s.bins.forEach((b, i) => {
        if (b.value === null) { drawing = false; return; }
        validCount++;
        const xx = x((b.start + b.end + 1) / 2), yy = y(b.value);
        d += `${drawing ? 'L' : 'M'}${xx.toFixed(2)},${yy.toFixed(2)} `; drawing = true;
        if ((i === 0 || s.bins[i - 1].value === null) && (i === s.bins.length - 1 || s.bins[i + 1].value === null)) svgAdd($('plot'), 'circle', {cx: xx, cy: yy, r: 2.5, fill: colors[s.id]});
      });
      svgAdd($('plot'), 'path', {class: 'plot-line', d, stroke: colors[s.id]});
    });
    if (!validCount) svgAdd($('plot'), 'text', {x: plot.w / 2, y: plot.h / 2, 'text-anchor': 'middle'}, visible.length ? 'No usable measurements in this range' : 'Select a probe above');
    svgAdd($('plot'), 'line', {id: 'crosshair', class: 'crosshair', x1: 0, x2: 0, y1: plot.top, y2: plot.top + height, visibility: 'hidden'});
    svgAdd($('plot'), 'rect', {id: 'drag-selection', class: 'selection-fill', x: 0, y: plot.top, width: 0, height, visibility: 'hidden'});
    $('cursor-readout').textContent = 'Hover to inspect';
  }
  function renderOverview() {
    $('overview').replaceChildren();
    const total = latest - allStart + 1, ss = Math.max(1, Math.ceil(total / 180));
    const rr = indexed[1].concat(indexed[2]);
    const bins = buckets(rr, allStart, latest, ss, 'loss');
    let max = 1; bins.forEach(b => { if (b.value !== null) max = Math.max(max, b.value); });
    let d = '', drawing = false;
    bins.forEach(b => {
      if (b.value === null) { drawing = false; return; }
      d += `${drawing ? 'L' : 'M'}${((b.start - allStart + ss / 2) / total * 920).toFixed(1)},${(35 - b.value / max * 25).toFixed(1)} `; drawing = true;
    });
    svgAdd($('overview'), 'path', {class: 'overview-line', d});
    svgAdd($('overview'), 'rect', {class: 'overview-range', x: (state.start - allStart) / total * 920, y: 1, width: Math.max(2, span() / total * 920), height: 40});
    svgAdd($('overview'), 'text', {x: 7, y: 13}, `All history · ${dateLabel(allStart)} — ${dateLabel(latest)}`);
  }
  function renderAvailability() {
    const binSize = Math.max(1, Math.ceil(span() / 72));
    $('availability').innerHTML = meta.map((p, id) => {
      let cells = '';
      for (let m = state.start; m <= state.end; m += binSize) {
        const end = Math.min(state.end, m + binSize - 1), rows = slice(current.rows[id], m, end);
        let worst = 0; rows.forEach(p => worst = Math.max(worst, p[STATE]));
        const partial = p.cadence_seconds === 60 && rows.filter(p => p[V]).length < end - m + 1;
        const count = sum(rows, N), bad = rows.filter(p => p[STATE] > 1).length;
        const title = `${p.name} · ${dateLabel(m)}–${timeLabel(end)} UTC · ${count} checks · ${bad} degraded/no-reply minutes${partial ? ' · incomplete coverage' : ''}`;
        cells += `<button class="availability-cell state-${worst}${partial ? ' partial' : ''}" data-start="${m}" data-end="${end}" title="${escape(title)}" aria-label="${escape(title)}"></button>`;
      }
      return `<div class="availability-row"><span class="availability-label">${escape(p.name)}</span><div class="availability-cells">${cells}</div><span class="availability-value">${value(current.probes[id].success, 0, '%')}</span></div>`;
    }).join('');
    $('history-start').textContent = dateLabel(state.start); $('history-end').textContent = dateLabel(state.end);
    $('availability-help').textContent = `≤${binSize}m per block · worst result · stripes = incomplete`;
  }
  function renderProbes() {
    const stats = [...current.probes].sort((a, b) => {
      const av = a[state.sort], bv = b[state.sort];
      if (av === null) return 1; if (bv === null) return -1;
      const cmp = typeof av === 'string' ? av.localeCompare(bv) : av - bv;
      return state.descending ? -cmp : cmp;
    });
    $('probe-body').innerHTML = stats.map(p => `<tr><td><div class="probe-name"><i class="swatch" style="--probe-color:${colors[p.id]}"></i><div><button data-probe="${p.id}" title="Toggle in chart">${escape(p.name)}</button><small>${meta[p.id].kind === 'icmp' ? 'ICMP' : meta[p.id].kind.toUpperCase()}</small></div></div></td><td>${value(p.success, 1, '%')}</td><td class="${p.loss > 0 ? 'warning' : ''}">${value(p.loss, 2, '%')}</td><td>${value(p.median, 0, ' ms')}</td><td>${value(p.p95, 0, ' ms')}</td><td title="${p.valid} usable of ${p.samples} recorded">${p.valid.toLocaleString()}</td></tr>`).join('');
    document.querySelectorAll('[data-sort]').forEach(b => { b.parentElement.setAttribute('aria-sort', b.dataset.sort === state.sort ? (state.descending ? 'descending' : 'ascending') : 'none'); });
  }
  function renderAnalysis() {
    const n = current, notes = [];
    if (n.coverage !== null && n.coverage < 95) notes.push(['Coverage', `<strong>${value(n.coverage, 1, '%')} paired coverage.</strong> ${n.expected - n.paired} eligible minutes are unknown, not failed.`]);
    if (!n.paired) notes.push(['Connectivity', 'No paired public-path measurements in this range. Reachability cannot be assessed.']);
    else if (n.failed) notes.push(['Connectivity', `<strong>${n.failed} paired minutes with both public paths unanswered.</strong> Open the corresponding events to compare gateway behaviour.`]);
    else notes.push(['Connectivity', `<strong>At least one public target replied</strong> in all ${n.paired.toLocaleString()} paired sampling minutes.`]);
    if (n.impaired) notes.push(['Packet loss', `<strong>${n.impaired} degraded minutes.</strong> Google: ${value(n.probes[1].loss, 2, '%')} loss; Bodil: ${value(n.probes[2].loss, 2, '%')}. ICMP alone cannot identify the cause.`]);
    const serviceFailures = n.probes[3].failures + n.probes[4].failures;
    if (serviceFailures) notes.push(['Services', `<strong>${n.probes[3].failures} DNS and ${n.probes[4].failures} HTTPS failures.</strong> The website shares Bodil’s host, so those checks are not independent.`]);
    if (n.restarts) notes.push(['Restarts', `<strong>${n.restarts} recorded restart${n.restarts === 1 ? '' : 's'}.</strong> Power cuts, manual reboots, and crashes cannot be distinguished.`]);
    if (!data.collection_started_at) notes.push(['Data', 'No timestamped network history is available.']);
    $('observations').innerHTML = notes.map(([label, text]) => `<li><span class="tag">${label}</span>${text}</li>`).join('');
    $('note-count').textContent = `(${data.analysis_notes.length})`;
    $('notes').replaceChildren();
    [...data.analysis_notes].sort((a, b) => b.time.localeCompare(a.time)).forEach(note => {
      const el = document.createElement('div'); el.className = 'note';
      const time = document.createElement('time'); time.textContent = dateLabel(Math.floor(Date.parse(note.time) / 60000)) + ' UTC';
      const text = document.createElement('p'); text.textContent = note.text; el.append(time, text); $('notes').append(el);
    });
    $('analyst-notes').hidden = !data.analysis_notes.length;
  }
  function renderEvents() {
    const events = current.events.filter(e => (state.filter === 'all' || eventInfo[e.kind][2] === state.filter) && eventInfo[e.kind].join(' ').toLowerCase().includes(state.search.toLowerCase()));
    $('event-count').textContent = `${events.length.toLocaleString()} episodes`;
    $('event-empty').hidden = events.length > 0;
    $('event-body').innerHTML = events.slice(0, state.limit).map(e => {
      const [name, detail, category] = eventInfo[e.kind], severity = ['local', 'upstream', 'unclassified'].includes(e.kind) ? 'outage' : category;
      return `<tr tabindex="0" data-event-start="${e.start}" data-event-end="${e.end}" aria-label="Inspect ${escape(name)} at ${dateLabel(e.start)} UTC"><td>${dateLabel(e.start)}${e.end !== e.start ? '<br>→ ' + dateLabel(e.end) : ''}</td><td><span class="tag-pill ${severity}">${name}</span></td><td>${detail}</td><td>${e.count === null ? '—' : e.count + ' sampling min'}</td><td>↗</td></tr>`;
    }).join('');
    $('more-events').hidden = events.length <= state.limit;
  }
  function inspect(index, pin = false) {
    const bins = series[0]?.bins;
    if (!bins?.length) return;
    cursor = Math.max(0, Math.min(bins.length - 1, index));
    if (pin) pinned = !pinned;
    const b = bins[cursor], xx = x((b.start + b.end + 1) / 2);
    $('crosshair').setAttribute('x1', xx); $('crosshair').setAttribute('x2', xx); $('crosshair').setAttribute('visibility', 'visible');
    const suffix = state.metric === 'latency' ? ' ms' : '%';
    let html = `<div class="tooltip-title">${dateLabel(b.start)}${b.end !== b.start ? '–' + timeLabel(b.end) : ''} UTC${pinned ? ' · pinned' : ''}</div>`;
    series.forEach(s => { const bin = s.bins[cursor]; html += `<div class="tooltip-row"><span><i class="swatch" style="--probe-color:${colors[s.id]}"></i>${meta[s.id].name}</span><strong>${value(bin.value, state.metric === 'latency' ? 0 : 1, suffix)}</strong></div>`; });
    const bootCount = data.boots.known_times.filter(t => { const m = Math.floor(Date.parse(t) / 60000); return m >= b.start && m <= b.end; }).length;
    if (bootCount) html += `<div class="tooltip-row warning">↻ ${bootCount} router boot record(s)</div>`;
    $('tooltip').innerHTML = html; $('tooltip').hidden = false;
    const fraction = xx / plot.w, boxWidth = $('plot-wrap').clientWidth, tooltipWidth = $('tooltip').offsetWidth;
    $('tooltip').style.left = Math.max(0, Math.min(boxWidth - tooltipWidth - 5, fraction * boxWidth + (fraction > .65 ? -tooltipWidth - 12 : 12))) + 'px';
    $('cursor-readout').textContent = `${dateLabel(b.start)} UTC${pinned ? ' · pinned' : ''}`;
  }
  function pointerX(event, element, vbWidth) {
    const rect = element.getBoundingClientRect();
    return Math.max(0, Math.min(vbWidth, (event.clientX - rect.left) / rect.width * vbWidth));
  }
  function bindBrush(element, overview = false) {
    let drag = null;
    const bounds = overview ? [0, 920] : [plot.left, plot.w - plot.right];
    const asMinute = xx => overview ? allStart + xx / 920 * (latest - allStart + 1) : state.start + (xx - plot.left) / width * span();
    element.addEventListener('pointerdown', e => {
      if (e.button !== 0) return;
      const xx = pointerX(e, element, 920);
      if (xx < bounds[0] || xx > bounds[1]) return;
      drag = xx; element.setPointerCapture(e.pointerId);
    });
    element.addEventListener('pointermove', e => {
      const xx = Math.max(bounds[0], Math.min(bounds[1], pointerX(e, element, 920)));
      if (drag !== null && !overview) {
        const rect = $('drag-selection'); rect.setAttribute('visibility', 'visible'); rect.setAttribute('x', Math.min(xx, drag)); rect.setAttribute('width', Math.abs(xx - drag));
      } else if (drag === null && !overview && !pinned) inspect(Math.floor((asMinute(xx) - state.start) / step));
    });
    element.addEventListener('pointerup', e => {
      if (drag === null) return;
      const xx = Math.max(bounds[0], Math.min(bounds[1], pointerX(e, element, 920))), from = drag; drag = null;
      if (Math.abs(xx - from) > 8) range(asMinute(Math.min(xx, from)), asMinute(Math.max(xx, from)));
      else if (!overview) { $('drag-selection').setAttribute('visibility', 'hidden'); inspect(Math.floor((asMinute(xx) - state.start) / step), true); }
    });
    element.addEventListener('pointercancel', () => { drag = null; if (!overview) $('drag-selection').setAttribute('visibility', 'hidden'); });
    element.addEventListener('pointerleave', () => { if (!overview && !pinned && drag === null) { $('tooltip').hidden = true; $('crosshair').setAttribute('visibility', 'hidden'); } });
    element.addEventListener('dblclick', () => range(allStart, latest, true, 'all'));
  }
  document.querySelectorAll('[data-hours]').forEach(b => b.addEventListener('click', () => {
    const hours = b.dataset.hours;
    range(hours === 'all' ? allStart : Math.max(firstNetwork, latest - Number(hours) * 60 + 1), latest, true, hours);
  }));
  $('range-form').addEventListener('submit', e => {
    e.preventDefault();
    const start = Date.parse($('from').value + 'Z') / 60000, end = Date.parse($('to').value + 'Z') / 60000;
    $('to').setCustomValidity(start > end ? 'End must be after start' : '');
    if ($('range-form').reportValidity() && Number.isFinite(start) && Number.isFinite(end)) range(start, end);
  });
  ['from', 'to'].forEach(id => $(id).addEventListener('input', () => $('to').setCustomValidity('')));
  $('back').addEventListener('click', () => { const previous = state.past.pop(); if (previous) range(...previous, false); });
  $('zoom-out').addEventListener('click', () => range(state.start - span() / 2, state.end + span() / 2));
  ['metric', 'resolution'].forEach(id => $(id).addEventListener('change', () => { state[id] = id === 'resolution' ? Number($(id).value) : $(id).value; render(); }));
  document.addEventListener('click', e => {
    const toggle = e.target.closest('[data-probe]');
    if (toggle && !toggle.disabled) { const id = Number(toggle.dataset.probe); state.selected.has(id) ? state.selected.delete(id) : state.selected.add(id); render(); }
    const cell = e.target.closest('[data-start]'); if (cell) range(Number(cell.dataset.start), Number(cell.dataset.end));
    const sort = e.target.closest('[data-sort]'); if (sort) { state.descending = state.sort === sort.dataset.sort ? !state.descending : false; state.sort = sort.dataset.sort; renderProbes(); }
    const event = e.target.closest('[data-event-start]'); if (event) focusEvent(event);
  });
  function focusEvent(row) {
    range(Number(row.dataset.eventStart) - 15, Number(row.dataset.eventEnd) + 15);
    $('plot').scrollIntoView({block: 'center', behavior: 'smooth'}); $('plot').focus({preventScroll: true});
  }
  $('event-body').addEventListener('keydown', e => { const row = e.target.closest('[data-event-start]'); if (row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); focusEvent(row); } });
  $('event-filter').addEventListener('change', () => { state.filter = $('event-filter').value; state.limit = 30; renderEvents(); });
  $('event-search').addEventListener('input', () => { state.search = $('event-search').value; state.limit = 30; renderEvents(); });
  $('more-events').addEventListener('click', () => { state.limit += 50; renderEvents(); });
  $('show-boots').addEventListener('click', () => { state.filter = 'boot'; state.search = ''; $('event-search').value = ''; $('event-filter').value = 'boot'; range(allStart, latest, true, 'all'); $('events-panel').scrollIntoView({block: 'start', behavior: 'smooth'}); });
  $('plot').addEventListener('keydown', e => {
    if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') { e.preventDefault(); inspect(cursor < 0 ? 0 : cursor + (e.key === 'ArrowRight' ? 1 : -1)); }
    if (e.key === 'Escape') { pinned = false; $('tooltip').hidden = true; $('crosshair').setAttribute('visibility', 'hidden'); }
    if (e.key === 'Enter' && cursor >= 0) inspect(cursor, true);
  });
  $('overview').addEventListener('keydown', e => { if (e.key === 'Enter') range(allStart, latest, true, 'all'); });
  bindBrush($('plot')); bindBrush($('overview'), true);
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.has('from') && hash.has('to')) {
    const start = Number(hash.get('from')), end = Number(hash.get('to'));
    if (Number.isFinite(start) && Number.isFinite(end) && start <= end) { state.start = Math.floor(Math.max(allStart, Math.min(latest, start))); state.end = Math.floor(Math.max(state.start, Math.min(latest, end))); document.querySelectorAll('[data-hours]').forEach(b => b.setAttribute('aria-pressed', 'false')); }
    if (['latency', 'loss', 'success'].includes(hash.get('metric'))) state.metric = hash.get('metric');
    if (hash.has('probes')) state.selected = new Set(hash.get('probes').split(',').filter(s => /^[0-4]$/.test(s)).map(Number));
  }
  $('metric').value = state.metric;
  $('freshness').textContent = `Data through ${data.latest_sample_at ? dateLabel(latest, true) : 'unavailable'} UTC · Built ${dateLabel(Math.floor(Date.parse(data.generated_at) / 60000), true)} UTC`;
  const d = data.diagnostics;
  $('definitions').innerHTML = `<p>Reachability: at least one public target replied in a paired UTC minute. Missing measurements are unknown. Packet loss is weighted by packets sent. The chart and probe table use minute-level medians. DNS/HTTPS failures with recorded durations are included in duration statistics.</p><p>Probe history blocks show the worst observed result, not its duration. Stripes indicate incomplete ping coverage. Events count affected sampling minutes, not outage duration. Bodil and the website share a host. Boot records cannot establish mains-power loss.</p><p>Collection started: ${data.collection_started_at ? dateLabel(firstNetwork, true) + ' UTC' : 'unknown'}. ${d.invalid_rows} invalid rows excluded; ${d.unresolved_rows} rows with unknown UTC excluded; ${d.estimated_rows} sample times reconstructed from boot time plus uptime; ${d.duplicates} duplicate rows ignored; ${data.boots.unknown_time_count} boots have unknown time.</p><p>Built every four hours using GitHub Actions (best-effort). Published history contains derived per-minute measurements, aggregate statistics, and boot dates; no raw CSV rows, boot identifiers, client details, or credentials.</p>`;
  function freshness() {
    const messages = [];
    if (!data.latest_sample_at) messages.push('No timestamped network data is available.');
    else if (Date.parse(data.generated_at) - Date.parse(data.latest_sample_at) > 7200000) messages.push('Telemetry was more than two hours behind at build time.');
    if (Date.now() - Date.parse(data.generated_at) > 21600000) messages.push('This dashboard build is over six hours old.');
    if (d.invalid_rows || d.unresolved_rows) messages.push('Some measurements were excluded; see Data quality & definitions.');
    $('alert').hidden = !messages.length; $('alert').textContent = messages.join(' ');
  }
  render(); freshness(); setInterval(freshness, 60000);
})();
