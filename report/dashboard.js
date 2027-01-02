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
    planned_gap: ['Planned service gap', 'No usable ping samples during a service window. Mains state unknown.', 'planned'],
    service_window: ['Service window', 'Planned work, not a measurement of downtime.', 'planned'],
    dns: ['DNS failure', 'Configured-resolver check failed.', 'service'],
    https: ['HTTPS failure', 'Website check failed; not evidence of a whole-internet outage.', 'service'],
    boot: ['Router boot', 'Cause unknown. A boot does not establish a power outage.', 'boot'],
    baseline: ['First recorded boot', 'Baseline record, not counted as an observed restart.', 'boot'],
    restart_window: ['Restart window', 'Cause unknown.', 'boot'],
    short_restart: ['Short router restart', 'The gap was too short to flag as a power outage.', 'boot'],
    suspected_power_outage: ['Suspected power outage', 'Inferred from the heartbeat gap and router boot. Mains loss not confirmed.', 'power'],
    planned_interruption: ['Planned interruption', 'A service window covers the heartbeat gap through the router boot.', 'planned']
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
    const plans = clipIntervals(data.power_timeline?.service_windows, start, end);
    let plan = 0;
    const ticks = new Map();
    function add(kind, m) { if (!ticks.has(kind)) ticks.set(kind, []); ticks.get(kind).push(m); }
    for (let m = first; m <= end; m++) {
      const local = maps[0].get(m), g = maps[1].get(m), b = maps[2].get(m);
      if (![local, g, b].some(p => p && p[V])) {
        while (plans[plan]?.end <= m) plan++;
        add(plans[plan]?.start <= m ? 'planned_gap' : 'gap', m);
      }
      if (!g || !b || !g[V] || !b[V]) continue;
      paired++;
      if (g[O] || b[O]) {
        reachable++;
        if (g[STATE] > 1 || b[STATE] > 1) { impaired++; add('path', m); }
      } else add(local && local[V] ? (local[O] ? 'upstream' : 'local') : 'unclassified', m);
    }
    [3, 4].forEach(id => rows[id].forEach(p => { if (p[V] && p[O] < p[V]) add(id === 3 ? 'dns' : 'https', p[T]); }));
    const events = plans.map(w => ({kind: 'service_window', start: w.start, end: w.end - 1, count: null, label: w.label}));
    ticks.forEach((minutes, kind) => {
      let last;
      minutes.forEach(m => {
        if (last && m === last.end + 1) { last.end = m; last.count++; }
        else { last = {kind, start: m, end: m, count: 1}; events.push(last); }
      });
    });
    let restarts = 0;
    const restartTimes = data.boots.restart_times ?? data.boots.known_times.slice(1);
    const baseline = data.boots.baseline_at === undefined ? data.boots.known_times[0] : data.boots.baseline_at;
    const restartWindows = data.power_timeline?.restart_windows ?? [];
    const bounded = new Map();
    restartWindows.forEach(w => bounded.set(w.end_utc, 1 + (bounded.get(w.end_utc) ?? 0)));
    const bootEvents = restartTimes.map(time => ({time, kind: 'boot'}));
    if (baseline) bootEvents.push({time: baseline, kind: 'baseline'});
    bootEvents.forEach(({time, kind}) => {
      const m = Math.floor(Date.parse(time) / 60000);
      if (m < start || m > end) return;
      if (kind === 'boot') {
        restarts++;
        const windows = bounded.get(time);
        if (windows) { bounded.set(time, windows - 1); return; }
      }
      events.push({kind, start: m, end: m, count: null});
    });
    restartWindows.forEach(w => {
      const a = Date.parse(w.start_utc) / 60000, b = Date.parse(w.end_utc) / 60000;
      if (a < end + 1 && b >= start) events.push({kind: w.classification ?? 'restart_window',
        start: Math.floor(a), end: Math.floor(b), count: null, gap: restartGap(w)});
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
  function restartGap(w) {
    const seconds = (Date.parse(w.end_utc) - Date.parse(w.start_utc)) / 1000;
    return `${seconds >= 60 ? Math.floor(seconds / 60) + 'm ' : ''}${seconds % 60}s from ${w.heartbeat_evidence === 'estimated_probe_time' ? 'estimated last' : 'last'} heartbeat to boot`;
  }
  function clipIntervals(intervals, start, end) {
    return (intervals ?? []).map(i => ({...i, start: Math.max(start, Date.parse(i.start_utc) / 60000), end: Math.min(end + 1, Date.parse(i.end_utc) / 60000)})).filter(i => i.start < i.end);
  }
  function powerInRange(data, start, end) {
    const timeline = data.power_timeline;
    const clip = intervals => clipIntervals(intervals, start, end);
    const router = clip(timeline?.router_intervals);
    const seen = router.filter(i => i.state === 'router_seen').reduce((n, i) => n + i.end - i.start, 0);
    const estimated = router.filter(i => i.evidence === 'estimated_probe_time').reduce((n, i) => n + i.end - i.start, 0);
    return {router, mains: clip(timeline?.mains_intervals), windows: clip(timeline?.restart_windows),
      plans: clip(timeline?.service_windows),
      markers: (timeline?.restart_markers ?? []).filter(i => { const m = Date.parse(i.utc) / 60000; return m >= start && m < end + 1; }),
      seen, estimated, unknown: end - start + 1 - seen,
      mainsAvailable: timeline?.mains_monitor_available === true};
  }
  const model = {indexData, summarize, buckets, interval, quantile, slice, powerInRange};
  if (typeof module !== 'undefined' && module.exports) module.exports = model;
  if (typeof document === 'undefined') return;

  const data = JSON.parse(document.getElementById('dashboard-data').textContent);
  const $ = id => document.getElementById(id);
  const indexed = indexData(data), meta = data.history.probes;
  const colors = ['var(--chart-3)', 'var(--chart-1)', 'var(--chart-2)', 'var(--chart-4)', 'var(--chart-5)'];
  const transfers = data.throughput ?? [];
  const latest = Math.max(transfers.at(-1)?.[0] ?? -Infinity, Math.floor(Date.parse(data.power_timeline?.latest_observation_at || data.latest_sample_at || data.boots.known_times.at(-1) || data.generated_at) / 60000));
  const firstNetwork = Math.min(transfers[0]?.[0] ?? Infinity, data.collection_started_at ? Math.floor(Date.parse(data.collection_started_at) / 60000) : latest);
  const allStart = Math.min(firstNetwork, ...data.boots.known_times.map(t => Math.floor(Date.parse(t) / 60000)), data.power_timeline?.start_utc ? Math.floor(Date.parse(data.power_timeline.start_utc) / 60000) : firstNetwork);
  const state = {start: Math.max(firstNetwork, latest - 1439), end: latest, metric: 'latency', selected: new Set([1, 2]), resolution: 0, preset: '24', past: [], filter: 'all', search: '', limit: 30, sort: 'id', descending: false};
  let current, series = [], step = 1, cursor = null, active = null, pinned = false;
  const charts = new Map();
  const plot = {w: 0, h: 0, left: 48, right: 12, top: 16, bottom: 32};
  const plotWidth = () => plot.w - plot.left - plot.right;
  const plotHeight = () => plot.h - plot.top - plot.bottom;
  const overviewWidth = 920;
  const escape = s => String(s).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c]));
  const value = (n, digits = 1, suffix = '') => n === null || !Number.isFinite(n) ? '—' : n.toLocaleString('en-GB', {minimumFractionDigits: digits, maximumFractionDigits: digits}) + suffix;
  const date = m => new Date(m * 60000);
  const dateLabel = (m, long = false) => date(m).toLocaleString('en-GB', {timeZone: 'UTC', day: '2-digit', month: 'short', ...(long ? {year: 'numeric'} : {}), hour: '2-digit', minute: '2-digit', hourCycle: 'h23'}).replace(',', '');
  const timeLabel = m => date(m).toISOString().slice(11, 16);
  const inputValue = m => date(m).toISOString().slice(0, 16);
  const span = () => state.end - state.start + 1;
  const x = m => plot.left + (m - state.start) / span() * plotWidth();
  const overviewX = m => (m - allStart) / (latest - allStart + 1) * overviewWidth;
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
    state.start = start; state.end = end; state.preset = preset; state.limit = 30;
    clearCursor();
    $('range-error').textContent = ''; $('to').setCustomValidity('');
    document.querySelectorAll('[data-hours]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.hours === preset)));
    render();
  }
  function render() {
    current = summarize(data, indexed, state.start, state.end);
    $('from').value = inputValue(state.start); $('to').value = inputValue(state.end);
    ['from', 'to'].forEach(id => { $(id).min = inputValue(allStart); $(id).max = inputValue(latest); });
    $('range-label').textContent = `${dateLabel(state.start)} → ${dateLabel(state.end)} UTC`;
    const presetDays = {'24': '24 hours', '168': '7 days', '720': '30 days'};
    $('range-context').textContent = state.preset === 'all' ? 'All available history' : state.preset
      ? `Last ${presetDays[state.preset]}${latest - firstNetwork + 1 < Number(state.preset) * 60 ? ' · Showing all available network history (shorter than this range)' : ''} · Ends at latest data`
      : 'Custom range · UTC';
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
    renderPlots(); renderUsage(); renderAvailability(); renderProbes(); renderAnalysis(); renderEvents();
    try { history.replaceState(null, '', '#' + new URLSearchParams({from: state.start, to: state.end, metric: state.metric, probes: [...state.selected].join(',')})); } catch (_) { /* srcdoc/file previews can disallow history changes */ }
  }
  const deviceDay = $('device-day');
  deviceDay.onchange = renderDevices;
  function renderDevices() {
    const hours = (data.device_hours ?? []).filter(([start]) =>
      start >= state.start && start + 59 <= state.end);
    const dayOf = start => date(start).toISOString().slice(0, 10);
    const days = new Set(hours.map(([start]) => dayOf(start)));
    const selected = deviceDay.value;
    deviceDay.replaceChildren(new Option('Selected range', ''), ...[...days].sort().reverse().map(day => new Option(day, day)));
    if (days.has(selected)) deviceDay.value = selected;
    const totals = new Map();
    let count = 0, wan = 0, total = 0;
    for (const [start, bytes, clients] of hours) {
      if (deviceDay.value && dayOf(start) !== deviceDay.value) continue;
      count++;
      wan += bytes;
      for (const [id, down, up] of clients) {
        const entry = totals.get(id) ?? {id, down: 0, up: 0, sum: 0};
        entry.down += down;
        entry.up += up;
        entry.sum += down + up;
        total += down + up;
        totals.set(id, entry);
      }
    }
    const size = n => n >= 1e9 ? value(n / 1e9, 2, ' GB') : n > 0 && n < 10000 ? '<0.01 MB' : value(n / 1e6, 2, ' MB');
    $('device-summary').textContent = count
      ? `${count} h measured · Devices ${size(total)} · Uplink ${size(wan)}`
      : 'No complete device measurements in this range.';
    $('device-table').hidden = !totals.size;
    $('device-body').replaceChildren(...[...totals.values()].sort((a, b) => b.sum - a.sum).map(entry => {
      const row = document.createElement('tr');
      for (const label of [`Device ${String(entry.id).padStart(2, '0')}`, size(entry.down), size(entry.up),
        size(entry.sum), value(100 * entry.sum / total, 1, '%')]) row.insertCell().textContent = label;
      return row;
    }));
  }
  function renderUsage() {
    renderDevices();
    const days = (data.internet_usage ?? []).filter(([day]) =>
      day >= Math.floor(state.start / 1440) && day <= Math.floor(state.end / 1440));
    $('usage-empty').hidden = days.length > 0;
    $('usage-table').hidden = !days.length;
    const gb = bytes => bytes > 0 && bytes < 1e7 ? '<0.01 GB' : value(bytes / 1e9, 2, ' GB');
    $('usage-body').replaceChildren(...days.reverse().map(([day, down, up, minutes]) => {
      const row = document.createElement('tr');
      for (const label of [date(day * 1440).toISOString().slice(0, 10), gb(down), gb(up), gb(down + up), `${minutes} / 1,440 min`]) {
        row.insertCell().textContent = label;
      }
      return row;
    }));
  }
  function renderPlots() {
    plot.w = $('plot').clientWidth;
    plot.h = $('plot').clientHeight;
    renderPower(); renderChart(); renderThroughput(); renderOverview();
    updateCursor();
  }
  function chartTicks(svg, y, count) {
    for (let i = 0; i <= count; i++) {
      const m = state.start + Math.round((span() - 1) * i / count);
      svgAdd(svg, 'text', {x: plot.left + plotWidth() * i / count, y, 'text-anchor': i === 0 ? 'start' : i === count ? 'end' : 'middle'}, span() > 1440 ? dateLabel(m) : timeLabel(m));
    }
  }
  function markOutages(svg, top, bottom) {
    for (const {kind, start, end} of current.events) {
      if (kind === 'upstream' || kind === 'local' || kind === 'unclassified') {
        const left = Math.min(x(start), x(state.end + 1) - 1);
        svgAdd(svg, 'rect', {class: 'outage-band', x: left, y: top, width: Math.max(1, x(end + 1) - left), height: bottom - top});
      }
    }
  }
  function renderThroughput() {
    const rows = slice(transfers, state.start, state.end);
    const h = $('download').getBoundingClientRect().height;
    const top = 28, baseline = h - plot.bottom, stemWidth = Math.min(4, 60 * plotWidth() / span());
    const plots = [['down', 'download', 'Download', 'var(--chart-1)'], ['up', 'upload', 'Upload', 'var(--chart-2)']]
      .map(([key, id, name, color]) => {
        const samples = rows.filter(row => row[1] === key);
        return {id, name, color, samples, byHour: new Map(samples.map(row => [Math.floor(row[0] / 60), row]))};
      });
    function details(m) {
      const hour = Math.floor(m / 60);
      let html = '';
      for (const {name, color, byHour} of plots) {
        const sample = byHour.get(hour);
        html += sample
          ? tooltipRow(`${name} · ${timeLabel(sample[0])}`, transferDetail(sample[2], sample[3]), color)
          : tooltipRow(name, 'No test result this hour', color);
      }
      const ping = current.maps[2].get(m);
      const rtt = ping?.[L] != null ? value(ping[L], 0, ' ms')
        : ping?.[V] && !ping[O] ? 'No reply' : 'No ping result';
      return html + tooltipRow('Bodil ping', rtt);
    }
    for (const {id, name, color, samples, byHour} of plots) {
      const svg = $(id);
      svg.replaceChildren();
      svg.setAttribute('viewBox', `0 0 ${plot.w} ${h}`);
      const success = samples.filter(row => row[2] === 'ok').length;
      const timeout = samples.filter(row => row[2] === 'timeout').length;
      const max = Math.ceil(samples.reduce((high, row) => Math.max(high, row[3] ?? 0), 0)) || 1;
      const title = `${name} (Mbps): ${success} complete · ${timeout} timed out · ${samples.length - success - timeout} other failures`;
      svg.setAttribute('aria-label', title);
      const heading = plot.w < 520 ? `${name} (Mbps) · ${success} OK · ${samples.length - success} failed` : title;
      svgAdd(svg, 'text', {x: plot.left, y: 14}, heading);
      let next = state.start;
      function missing(until) {
        if (until > next) svgAdd(svg, 'rect', {class: 'missing-band', x: x(next), y: top, width: x(until) - x(next), height: baseline - top});
      }
      for (const hour of byHour.keys()) {
        missing(hour * 60);
        next = (hour + 1) * 60;
      }
      missing(state.end + 1);
      markOutages(svg, top, baseline);
      for (let i = 0; i <= 4; i++) {
        const y = top + (baseline - top) * i / 4;
        svgAdd(svg, 'line', {class: 'grid', x1: plot.left, x2: plot.w - plot.right, y1: y, y2: y});
        svgAdd(svg, 'text', {x: plot.left - 9, y: y + 3, 'text-anchor': 'end'}, value(max * (4 - i) / 4, max < 4 ? 2 : 0));
      }
      const area = svgAdd(svg, 'g', {fill: color, 'fill-opacity': .28, 'pointer-events': 'none', 'aria-hidden': 'true'});
      let path = '', firstX, lastX, lastY, lastHour;
      function finishArea() {
        if (!path) return;
        if (firstX === lastX) {
          svgAdd(area, 'rect', {x: lastX - stemWidth / 2, y: lastY, width: stemWidth, height: baseline - lastY});
        } else {
          svgAdd(area, 'path', {d: `${path}L${lastX},${baseline}Z`});
        }
        path = '';
      }
      for (const [minute, , result, mbps] of samples) {
        const xpos = x(minute + .5);
        const ypos = baseline - mbps / max * (baseline - top);
        const hour = Math.floor(minute / 60);
        if (result !== 'ok' || hour !== lastHour + 1) finishArea();
        if (result === 'ok') {
          if (!path) {
            firstX = xpos;
            path = `M${firstX},${baseline}`;
          }
          path += `L${xpos},${ypos}`;
          lastX = xpos; lastY = ypos; lastHour = hour;
        }
        const mark = result === 'ok'
          ? svgAdd(svg, 'circle', {cx: xpos, cy: ypos, r: 2.6, fill: color})
          : svgAdd(svg, 'text', {class: 'throughput-failure', x: xpos, y: baseline + 14, 'text-anchor': 'middle'}, '×');
        svgAdd(mark, 'title', {}, `${dateLabel(minute)} UTC · ${transferDetail(result, mbps)}`);
      }
      finishArea();
      chartTicks(svg, h - 5, plot.w < 520 ? 2 : 5);
      addCursor(svg, top, baseline + 14, details);
    }
  }
  function transferDetail(result, mbps) {
    return result === 'ok' ? value(mbps, 2, ' Mbps') : result === 'timeout' ? 'Timed out' : result.replaceAll('_', ' ');
  }
  function renderPower() {
    const root = $('power-timeline'), p = powerInRange(data, state.start, state.end);
    root.replaceChildren();
    const left = plot.left, w = plotWidth(), px = x;
    const serviceTrack = p.plans.length > 0;
    root.setAttribute('viewBox', `0 0 ${plot.w} ${serviceTrack ? 182 : 136}`);
    const instant = utc => utc.replace('T', ' ').replace('Z', ' UTC');
    const defs = svgAdd(root, 'defs', {});
    const estimate = svgAdd(defs, 'pattern', {id: 'heartbeat-estimate', width: 7, height: 7, patternUnits: 'userSpaceOnUse'});
    svgAdd(estimate, 'rect', {width: 7, height: 7, fill: 'var(--success)'});
    svgAdd(estimate, 'circle', {cx: 2, cy: 2, r: 1.2, fill: 'var(--card)'});
    const hatchColors = {restart_window: 'var(--warning)', suspected_power_outage: 'var(--destructive)', planned_interruption: 'var(--info)'};
    for (const [kind, color] of Object.entries(hatchColors)) {
      const hatch = svgAdd(defs, 'pattern', {id: `hatch-${kind}`, width: 7, height: 7, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(40)'});
      svgAdd(hatch, 'rect', {width: 7, height: 7, fill: color, 'fill-opacity': '.15'});
      svgAdd(hatch, 'line', {x1: 0, x2: 0, y1: 0, y2: 7, stroke: color, 'stroke-width': 2});
    }
    function segment(i, top, fill, title, extraClass = '') {
      const a = i.start, b = i.end;
      const focusStart = extraClass === 'restart-window' ? Math.floor(Date.parse(i.start_utc) / 60000) - 1 : Math.floor(a);
      const focusEnd = extraClass === 'restart-window' ? Math.floor(Date.parse(i.end_utc) / 60000) + 1 : Math.max(Math.floor(a), Math.ceil(b) - 1);
      const group = svgAdd(root, 'g', {tabindex: 0, role: 'button', class: 'power-segment ' + extraClass,
        'data-start': focusStart, 'data-end': focusEnd, 'aria-label': title});
      group.append(node('title', {}, title));
      svgAdd(group, 'rect', {x: px(a), y: top, width: Math.max(.6, px(b) - px(a)), height: 20, fill});
    }
    svgAdd(root, 'text', {x: left, y: 24, class: 'power-label'}, 'Router heartbeat');
    svgAdd(root, 'text', {x: left, y: 70, class: 'power-label'}, 'Mains power');
    const heartbeatLabel = i => i?.state === 'router_seen'
      ? i.evidence === 'estimated_probe_time' ? 'Estimated heartbeat' : 'Logged heartbeat'
      : 'Unknown';
    const mainsLabel = i => !p.mainsAvailable ? 'Not measured'
      : i?.state === 'mains_on' ? 'On' : i?.state === 'mains_off' ? 'Off' : 'Unknown';
    [30, 76].forEach(y => svgAdd(root, 'rect', {x: left, y, width: w, height: 20, rx: 2, fill: 'var(--secondary)'}));
    p.router.forEach(i => {
      const seen = i.state === 'router_seen', estimated = i.evidence === 'estimated_probe_time';
      const title = `${instant(i.start_utc)} → ${instant(i.end_utc)} (end exclusive) · ${seen ? (estimated ? 'Estimated heartbeat times' : 'Logged heartbeat times') + '; at least one saved row per minute, not continuous uptime' : 'No heartbeat recorded; router state unknown'} · ${i.evidence}`;
      segment(i, 30, seen ? (estimated ? 'url(#heartbeat-estimate)' : 'var(--success)') : 'var(--secondary)', title, seen ? 'heartbeat-seen' : 'heartbeat-unknown');
    });
    p.mains.forEach(i => {
      const fill = i.evidence === 'mains_monitor' && p.mainsAvailable ? (i.state === 'mains_on' ? 'var(--success)' : i.state === 'mains_off' ? 'var(--destructive)' : 'var(--secondary)') : 'var(--secondary)';
      segment(i, 76, fill, `${instant(i.start_utc)} → ${instant(i.end_utc)} (end exclusive) · ${p.mainsAvailable ? i.state : 'Mains not measured — no independent monitor'} · ${i.evidence}`, 'mains-state');
    });
    if (!p.mainsAvailable) svgAdd(root, 'text', {x: left + 9, y: 90, class: 'mains-unmeasured', 'pointer-events': 'none'}, 'Not measured — no mains monitor');
    p.windows.forEach(i => {
      const kind = i.classification ?? 'restart_window';
      const title = `${eventInfo[kind][0]}: ${instant(i.start_utc)} → ${instant(i.end_utc)} · ${restartGap(i)} · not measured downtime`;
      segment(i, 30, `url(#hatch-${kind === 'short_restart' ? 'restart_window' : kind})`, title, 'restart-window');
    });
    p.markers.forEach(marker => {
      const m = Date.parse(marker.utc) / 60000;
      const window = data.power_timeline.restart_windows.find(i => i.end_utc === marker.utc);
      const title = `Router boot recorded ${instant(marker.utc)} · ${window ? eventInfo[window.classification ?? 'restart_window'][0] : 'no bounded restart window'}`;
      const g = svgAdd(root, 'g', {tabindex: 0, role: 'button', class: 'power-restart', 'aria-label': title, 'data-start': Math.floor(m) - 15, 'data-end': Math.floor(m) + 15});
      g.append(node('title', {}, title));
      svgAdd(g, 'line', {class: 'boot-line', x1: px(m), x2: px(m), y1: 16, y2: 53});
      svgAdd(g, 'path', {d: `M${px(m)-4},13 L${px(m)+4},13 L${px(m)},19 Z`, fill: 'var(--warning)'});
      svgAdd(g, 'rect', {x: px(m) - 5, y: 10, width: 10, height: 44, fill: 'transparent'});
    });
    if (serviceTrack) {
      svgAdd(root, 'text', {x: left, y: 116, class: 'power-label'}, 'Service windows');
      p.plans.forEach(i => segment(i, 122, 'var(--info)',
        `Service window: ${i.label} · ${instant(i.start_utc)} → ${instant(i.end_utc)} (end exclusive)`, 'service-window'));
    }
    chartTicks(root, serviceTrack ? 167 : 121, plot.w < 520 ? 2 : 5);
    addCursor(root, 30, serviceTrack ? 142 : 96, m => {
      const at = list => list.find(i => i.start <= m + .5 && m + .5 < i.end);
      const window = at(p.windows);
      return tooltipRow('Router heartbeat', heartbeatLabel(at(p.router))) + tooltipRow('Mains power', mainsLabel(at(p.mains)))
        + (window ? tooltipRow(eventInfo[window.classification ?? 'restart_window'][0], restartGap(window)) : '')
        + p.plans.filter(i => i.start <= m && m < i.end).map(i => tooltipRow('Service window', i.label)).join('');
    });
    $('power-summary').textContent = `${value(p.seen, 0)} heartbeat minutes · ${value(p.unknown, 0)} unknown`;
    const latestHeartbeat = data.power_timeline?.latest_heartbeat_at;
    $('heartbeat-latest').textContent = latestHeartbeat ? `Latest heartbeat: ${instant(latestHeartbeat)}${data.power_timeline.latest_heartbeat_estimated ? ' (estimated)' : ''}` : 'Latest heartbeat: unknown';
    const unplaced = data.power_timeline?.unplaced_heartbeat_count || 0;
    $('power-quality').textContent = `${p.estimated ? value(p.estimated, 0) + ' estimated minute(s) · ' : ''}${unplaced ? unplaced + ' undated row(s) · ' : ''}Double-click a segment or restart to zoom`;
  }
  function renderChart() {
    const svg = $('plot'), height = plotHeight();
    svg.replaceChildren();
    svg.setAttribute('viewBox', `0 0 ${plot.w} ${plot.h}`);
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
    chartTicks(svg, plot.h - 10, plot.w < 520 ? 2 : 5);
    if (state.start < firstNetwork) {
      svgAdd(svg, 'rect', {x: plot.left, y: plot.top, width: Math.min(plotWidth(), x(firstNetwork) - plot.left), height, fill: 'var(--secondary)', opacity: '.45'});
      svgAdd($('plot'), 'text', {x: plot.left + 8, y: plot.top + 13}, 'Before network collection');
    }
    markOutages(svg, plot.top, plot.top + height);
    (data.boots.restart_times ?? data.boots.known_times.slice(1)).forEach(time => {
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
    svgAdd($('plot'), 'rect', {id: 'drag-selection', class: 'selection-fill', x: 0, y: plot.top, width: 0, height, visibility: 'hidden'});
    addCursor(svg, plot.top, plot.top + height, metricDetails);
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
    addCursor($('overview'), 1, 41, m => tooltipRow('Public packet loss', value(bins[Math.floor((m - allStart) / ss)].value, 1, '%')), overviewX);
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
    const power = powerInRange(data, state.start, state.end);
    if (power.unknown > 0) notes.push(['Router history', `<strong>${value(power.seen, 0)} minute slots with a heartbeat; ${value(power.unknown, 0)} unknown.</strong> Missing heartbeats and restart windows are not measured downtime.`]);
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
    const search = state.search.toLowerCase();
    const events = current.events.filter(e => (state.filter === 'all' || eventInfo[e.kind][2] === state.filter)
      && (eventInfo[e.kind].join(' ') + (e.label ?? '')).toLowerCase().includes(search));
    $('event-count').textContent = `${events.length.toLocaleString()} episodes`;
    $('event-empty').hidden = events.length > 0;
    $('event-body').innerHTML = events.slice(0, state.limit).map(e => {
      const [name, detail, category] = eventInfo[e.kind], severity = category === 'power' || ['local', 'upstream', 'unclassified'].includes(e.kind) ? 'outage' : category;
      const evidence = [e.label, e.gap, detail].filter(Boolean).join(' · ');
      return `<tr tabindex="0" data-event-start="${e.start}" data-event-end="${e.end}" aria-label="Inspect ${escape(name)} at ${dateLabel(e.start)} UTC"><td>${dateLabel(e.start)}${e.end !== e.start ? '<br>→ ' + dateLabel(e.end) : ''}</td><td><span class="tag-pill ${severity}">${name}</span></td><td>${escape(evidence)}</td><td>${e.count === null ? '—' : e.count + ' sampling min'}</td><td>↗</td></tr>`;
    }).join('');
    $('more-events').hidden = events.length <= state.limit;
  }
  function tooltipRow(label, detail, color) {
    return `<div class="tooltip-row"><span>${color ? `<i class="swatch" style="--probe-color:${color}"></i>` : ''}${escape(label)}</span><strong>${escape(detail)}</strong></div>`;
  }
  function metricDetails(m) {
    const index = Math.floor((m - state.start) / step);
    const start = state.start + index * step, end = Math.min(state.end, start + step - 1);
    const latency = state.metric === 'latency';
    let html = start === end ? '' : tooltipRow('Bin (UTC)', `${dateLabel(start)} – ${dateLabel(end)}`);
    for (const {id, bins} of series) html += tooltipRow(meta[id].name, value(bins[index].value, latency ? 0 : 1, latency ? ' ms' : '%'), colors[id]);
    const bootCount = data.boots.known_times.filter(t => { const minute = Math.floor(Date.parse(t) / 60000); return minute >= start && minute <= end; }).length;
    if (bootCount) html += tooltipRow('Router boot records', bootCount);
    return html;
  }
  function addCursor(svg, top, bottom, details, scale = x) {
    const line = svgAdd(svg, 'line', {class: 'crosshair', x1: 0, x2: 0, y1: top, y2: bottom, visibility: 'hidden'});
    charts.set(svg, {line, details, scale});
  }
  function updateCursor() {
    for (const {line, scale} of charts.values()) {
      line.setAttribute('visibility', cursor === null ? 'hidden' : 'visible');
      line.toggleAttribute('data-pinned', pinned);
      if (cursor !== null) {
        const xx = scale(cursor + .5);
        line.setAttribute('x1', xx); line.setAttribute('x2', xx);
      }
    }
    const label = cursor === null ? '' : `${dateLabel(cursor)} UTC${pinned ? ' · pinned' : ''}`;
    $('cursor-readout').textContent = label || 'Hover to inspect';
    const tip = $('tooltip');
    tip.hidden = !active || cursor === null;
    if (tip.hidden) return;
    const {scale, details} = charts.get(active);
    const g = current.maps[1].get(cursor), b = current.maps[2].get(cursor);
    const noReply = g?.[V] && b?.[V] && !g[O] && !b[O];
    tip.innerHTML = `<div class="tooltip-title">${label}</div>${details(cursor)}${noReply ? '<div class="tooltip-row negative">Neither public probe replied</div>' : ''}`;
    const wrap = active.parentElement;
    if (tip.parentElement !== wrap) wrap.append(tip);
    const bounds = active.getBoundingClientRect(), tooltipWidth = tip.offsetWidth;
    const xx = scale(cursor + .5) / active.viewBox.baseVal.width * bounds.width + bounds.left - wrap.getBoundingClientRect().left;
    tip.style.left = Math.max(0, Math.min(wrap.clientWidth - tooltipWidth, xx + (xx > bounds.width * .65 ? -tooltipWidth - 12 : 12))) + 'px';
  }
  function clearCursor() {
    cursor = null; active = null; pinned = false;
    updateCursor();
  }
  function leaveChart(svg) {
    if (active !== svg) return;
    active = null;
    if (!pinned) cursor = null;
    updateCursor();
  }
  function inspect(svg, minute, toggle = false) {
    const next = pinned && !toggle ? cursor : minute;
    if (toggle) pinned = !pinned;
    if (!toggle && active === svg && cursor === next) return;
    active = svg; cursor = next;
    updateCursor();
  }
  function bindChart(svg, brush = false) {
    let drag = null;
    const overview = svg === $('overview'), main = svg === $('plot');
    const right = () => overview ? overviewWidth : plot.w - plot.right;
    const left = overview ? 0 : plot.left;
    const asMinute = xx => overview ? allStart + xx / overviewWidth * (latest - allStart + 1) : state.start + (xx - left) / plotWidth() * span();
    const pointerX = e => {
      const rect = svg.getBoundingClientRect();
      return (e.clientX - rect.left) / rect.width * svg.viewBox.baseVal.width;
    };
    function hover(e, toggle = false) {
      const xx = pointerX(e);
      const minute = Math.min(overview ? latest : state.end, Math.floor(asMinute(xx)));
      if (xx >= left && xx <= right() && minute >= state.start && minute <= state.end) inspect(svg, minute, toggle);
      else if (pinned && !toggle) inspect(svg, cursor);
      else if (pinned) clearCursor();
      else leaveChart(svg);
    }
    svg.addEventListener('pointerenter', e => { if (e.pointerType !== 'touch') hover(e); });
    svg.addEventListener('pointermove', e => {
      if (drag === null) {
        if (e.pointerType !== 'touch') hover(e);
      } else if (main) {
        const xx = Math.max(left, Math.min(right(), pointerX(e)));
        const rect = $('drag-selection');
        rect.setAttribute('visibility', 'visible');
        rect.setAttribute('x', Math.min(xx, drag));
        rect.setAttribute('width', Math.abs(xx - drag));
      }
    });
    svg.addEventListener('pointerleave', () => leaveChart(svg));
    svg.addEventListener('blur', () => leaveChart(svg));
    svg.addEventListener('keydown', e => { if (e.key === 'Escape') clearCursor(); });
    if (!brush) {
      svg.addEventListener('click', e => hover(e, true));
      return;
    }
    svg.addEventListener('pointerdown', e => {
      const xx = pointerX(e);
      if (e.button !== 0 || xx < left || xx > right()) return;
      drag = xx; svg.setPointerCapture(e.pointerId);
    });
    svg.addEventListener('pointerup', e => {
      if (drag === null) return;
      const xx = Math.max(left, Math.min(right(), pointerX(e))), from = drag;
      drag = null;
      if (main) $('drag-selection').setAttribute('visibility', 'hidden');
      if (Math.abs(xx - from) / svg.viewBox.baseVal.width * svg.clientWidth > 8) {
        range(asMinute(Math.min(xx, from)), asMinute(Math.max(xx, from)));
      } else hover(e, true);
    });
    svg.addEventListener('pointercancel', () => {
      drag = null;
      if (main) $('drag-selection').setAttribute('visibility', 'hidden');
      leaveChart(svg);
    });
    svg.addEventListener('dblclick', () => range(allStart, latest, true, 'all'));
  }
  document.querySelectorAll('[data-hours]').forEach(b => b.addEventListener('click', () => {
    const hours = b.dataset.hours;
    range(hours === 'all' ? allStart : Math.max(firstNetwork, latest - Number(hours) * 60 + 1), latest, true, hours);
  }));
  function applyDates() {
    const start = Date.parse($('from').value + 'Z') / 60000, end = Date.parse($('to').value + 'Z') / 60000;
    $('to').setCustomValidity('');
    const message = !Number.isFinite(start) || !Number.isFinite(end) ? 'Enter both UTC dates to update the range.'
      : start > end ? 'From must be before or equal to To.'
      : !$('from').validity.valid || !$('to').validity.valid ? 'Choose dates within the available history.' : '';
    $('range-error').textContent = message;
    if (!message && (start !== state.start || end !== state.end)) range(start, end);
  }
  $('range-form').addEventListener('submit', e => { e.preventDefault(); applyDates(); });
  ['from', 'to'].forEach(id => {
    ['input', 'change'].forEach(event => $(id).addEventListener(event, applyDates));
  });
  $('back').addEventListener('click', () => { const previous = state.past.pop(); if (previous) range(...previous, false); });
  $('zoom-out').addEventListener('click', () => range(state.start - span() / 2, state.end + span() / 2));
  ['metric', 'resolution'].forEach(id => $(id).addEventListener('change', () => { state[id] = id === 'resolution' ? Number($(id).value) : $(id).value; render(); }));
  document.addEventListener('click', e => {
    const toggle = e.target.closest('[data-probe]');
    if (toggle && !toggle.disabled) { const id = Number(toggle.dataset.probe); state.selected.has(id) ? state.selected.delete(id) : state.selected.add(id); render(); }
    const cell = e.target.closest('#availability [data-start]'); if (cell) range(Number(cell.dataset.start), Number(cell.dataset.end));
    const sort = e.target.closest('[data-sort]'); if (sort) { state.descending = state.sort === sort.dataset.sort ? !state.descending : false; state.sort = sort.dataset.sort; renderProbes(); }
    const event = e.target.closest('[data-event-start]'); if (event) focusEvent(event);
  });
  function focusEvent(row) {
    range(Number(row.dataset.eventStart) - 15, Number(row.dataset.eventEnd) + 15);
    $('plot').scrollIntoView({block: 'center', behavior: 'smooth'}); $('plot').focus({preventScroll: true});
  }
  $('power-timeline').addEventListener('focusin', e => {
    const segment = e.target.closest('[aria-label][data-start]');
    if (segment) $('power-quality').textContent = segment.getAttribute('aria-label');
  });
  $('power-timeline').addEventListener('keydown', e => {
    const segment = e.target.closest('[data-start]');
    if (segment && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); range(Number(segment.dataset.start), Number(segment.dataset.end)); }
  });
  $('power-timeline').addEventListener('dblclick', e => {
    const segment = e.target.closest('[data-start]');
    if (segment) range(Number(segment.dataset.start), Number(segment.dataset.end));
  });
  $('event-body').addEventListener('keydown', e => { const row = e.target.closest('[data-event-start]'); if (row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); focusEvent(row); } });
  $('event-filter').addEventListener('change', () => { state.filter = $('event-filter').value; state.limit = 30; renderEvents(); });
  $('event-search').addEventListener('input', () => { state.search = $('event-search').value; state.limit = 30; renderEvents(); });
  $('more-events').addEventListener('click', () => { state.limit += 50; renderEvents(); });
  $('show-boots').addEventListener('click', () => { state.filter = 'boot'; state.search = ''; $('event-search').value = ''; $('event-filter').value = 'boot'; range(allStart, latest, true, 'all'); $('events-panel').scrollIntoView({block: 'start', behavior: 'smooth'}); });
  for (const id of ['plot', 'download', 'upload']) {
    $(id).addEventListener('keydown', e => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const jump = (id === 'plot' ? step : 60) * (e.key === 'ArrowRight' ? 1 : -1);
        const minute = cursor === null ? state.start : Math.max(state.start, Math.min(state.end, cursor + jump));
        inspect($(id), minute);
      }
      if (e.key === 'Enter' && cursor !== null) inspect($(id), cursor, true);
    });
  }
  $('overview').addEventListener('keydown', e => { if (e.key === 'Enter') range(allStart, latest, true, 'all'); });
  for (const id of ['power-timeline', 'plot', 'overview', 'download', 'upload']) bindChart($(id), id === 'plot' || id === 'overview');
  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(renderPlots, 100);
  });
  const hash = new URLSearchParams(location.hash.slice(1));
  if (hash.has('from') && hash.has('to')) {
    const start = Number(hash.get('from')), end = Number(hash.get('to'));
    if (Number.isFinite(start) && Number.isFinite(end) && start <= end) { state.start = Math.floor(Math.max(allStart, Math.min(latest, start))); state.end = Math.floor(Math.max(state.start, Math.min(latest, end))); state.preset = null; document.querySelectorAll('[data-hours]').forEach(b => b.setAttribute('aria-pressed', 'false')); }
    if (['latency', 'loss', 'success'].includes(hash.get('metric'))) state.metric = hash.get('metric');
    if (hash.has('probes')) state.selected = new Set(hash.get('probes').split(',').filter(s => /^[0-4]$/.test(s)).map(Number));
  }
  $('metric').value = state.metric;
  $('freshness').textContent = `Data through ${data.latest_sample_at ? dateLabel(Math.floor(Date.parse(data.latest_sample_at) / 60000), true) : 'unavailable'} UTC · Built ${dateLabel(Math.floor(Date.parse(data.generated_at) / 60000), true)} UTC`;
  const usageThrough = data.internet_usage_through;
  $('usage-through').textContent = usageThrough
    ? `Beryl uplink · Published through ${dateLabel(Math.floor(Date.parse(usageThrough) / 60000), true)} UTC`
    : 'Beryl uplink · No usage totals yet';
  $('usage-through').title = 'The router samples every five minutes and uploads hourly. This page updates after publication.';
  const d = data.diagnostics;
  $('definitions').innerHTML = `<p>Reachability: at least one public target replied in a paired UTC minute. Missing measurements are unknown. Packet loss is weighted by packets sent. The chart and probe table use minute-level medians. DNS/HTTPS failures with recorded durations are included in duration statistics.</p><p>Probe history blocks show the worst observed result, not its duration. Stripes indicate incomplete ping coverage. Events count affected sampling minutes, not outage duration. Bodil and the website share a host. Boot records cannot establish mains-power loss. The router track uses every complete timestampable probe row, even failed/skipped probes. Green marks heartbeat minutes, not continuous uptime; dots mark estimated times. Gray is unknown. Hatched restart windows are overlays, not downtime or a mains state. There is no independent mains monitor.</p><p>Collection started: ${data.collection_started_at ? dateLabel(firstNetwork, true) + ' UTC' : 'unknown'}. ${d.invalid_rows} invalid rows excluded; ${d.unresolved_rows} rows with unknown UTC excluded; ${d.estimated_rows} sample times reconstructed from boot time plus uptime; ${d.duplicates} duplicate rows ignored; ${data.boots.unknown_time_count} boots have unknown time.</p><p>GitHub Actions is scheduled to build this report seven minutes past each UTC hour. Runs can be delayed. Published history contains derived per-minute measurements, aggregate statistics, and boot dates; no raw CSV rows, boot identifiers, client details, or credentials.</p>`;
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
