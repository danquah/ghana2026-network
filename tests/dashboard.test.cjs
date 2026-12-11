const {test} = require('node:test');
const assert = require('node:assert/strict');
const m = require('../report/dashboard.js');
const base = 29942400;
const stamp = t => new Date(t * 60000).toISOString();
const point = (t, p, {received = 3, sent = 3, state = 1, latency = 40, usable = 1, ok = received > 0 ? 1 : 0} = {}) => [t, p, 1, usable, ok, sent, received, latency, state];
function data(points, boots = []) {
  return {collection_started_at: stamp(base), history: {points, probes: ['Gateway', 'Google', 'Bodil', 'DNS', 'HTTPS'].map((name, i) => ({name, kind: i < 3 ? 'icmp' : i === 3 ? 'dns' : 'https'}))}, boots: {known_times: boots.map(stamp)}};
}
function summarize(points, end = base, boots = []) {
  const d = data(points, boots);
  return m.summarize(d, m.indexData(d), base, end);
}
test('partial packet loss stays reachable but degraded, with weighted loss', () => {
  const s = summarize([point(base, 1, {received: 1, state: 2}), point(base, 2)]);
  assert.equal(s.reachability, 100); assert.equal(s.impaired, 1); assert.equal(s.loss, 100 * 2 / 6);
  assert.equal(s.events[0].kind, 'path');
});
test('dual timeout plus gateway reply is an upstream candidate, not confirmed power loss', () => {
  const s = summarize([point(base, 0), point(base, 1, {received: 0, state: 3, latency: null}), point(base, 2, {received: 0, state: 3, latency: null})]);
  assert.equal(s.failed, 1); assert.equal(s.reachability, 0); assert.equal(s.events[0].kind, 'upstream');
});
test('missing data lowers coverage but does not reduce sampled reachability', () => {
  const s = summarize([point(base, 1), point(base, 2), point(base + 2, 1), point(base + 2, 2)], base + 2);
  assert.equal(s.paired, 2); assert.equal(s.coverage, 200 / 3); assert.equal(s.reachability, 100);
  assert.equal(s.events.filter(e => e.kind === 'gap')[0].count, 1);
});
test('service windows split gaps and leave observed failures alone', () => {
  const d = data([point(base, 1), point(base, 2),
    point(base + 3, 0), point(base + 3, 1, {received: 0}), point(base + 3, 2, {received: 0})]);
  d.power_timeline = {service_windows: [{start_utc: stamp(base + 2), end_utc: stamp(base + 4), label: 'Electrical work'}]};
  const s = m.summarize(d, m.indexData(d), base, base + 4);
  assert.deepEqual(s.events.map(e => [e.kind, e.start - base, e.end - base]), [
    ['gap', 4, 4], ['upstream', 3, 3], ['planned_gap', 2, 2], ['service_window', 2, 3], ['gap', 1, 1]
  ]);
  assert.equal(s.coverage, 40);
  assert.equal(s.failed, 1);
});
test('one missing path is neither a success nor a paired failure', () => {
  const s = summarize([point(base, 1)]); assert.equal(s.paired, 0); assert.equal(s.reachability, null); assert.equal(s.failed, 0);
});
test('service errors do not become internet outages; clock skips stay unknown', () => {
  const s = summarize([point(base, 1), point(base, 2), point(base, 3, {sent: 0, received: 0, ok: 0, state: 2}), point(base, 4, {sent: 0, received: 0, ok: 0, usable: 0, state: 0, latency: null})]);
  assert.equal(s.failed, 0); assert.equal(s.probes[3].failures, 1); assert.equal(s.probes[4].failures, 0);
  assert.deepEqual(s.events.map(e => e.kind), ['dns']);
});
test('boot baseline excluded from restarts, retained as an event', () => {
  const s = summarize([], base + 2, [base, base + 1]); assert.equal(s.restarts, 1);
  assert.equal(s.events.filter(e => e.kind === 'boot').length, 1);
  assert.equal(s.events.filter(e => e.kind === 'baseline').length, 1);
});
test('time slicing excludes out-of-range data and retains the final minute', () => {
  const d = data([point(base - 1, 1), point(base, 1), point(base + 1, 1)]);
  assert.equal(m.summarize(d, m.indexData(d), base, base).probes[1].samples, 1);
});
test('pre-installation time is not a gap or coverage denominator', () => {
  const d = data([point(base, 1), point(base, 2)]), s = m.summarize(d, m.indexData(d), base - 500, base);
  assert.equal(s.expected, 1); assert.equal(s.coverage, 100); assert.equal(s.events.length, 0);
});
test('consecutive same-kind minutes form episodes without spanning blind gaps', () => {
  const points = [0, 1, 3].flatMap(n => [point(base + n, 1, {received: 2, state: 2}), point(base + n, 2)]);
  const s = summarize(points, base + 3);
  assert.deepEqual(s.events.filter(e => e.kind === 'path').map(e => e.count), [1, 2]);
});
test('empty network history yields unknown, not zero reachability', () => {
  const d = data([]); d.collection_started_at = null;
  const s = m.summarize(d, m.indexData(d), base, base + 10);
  assert.equal(s.expected, 0); assert.equal(s.reachability, null); assert.equal(s.loss, null); assert.equal(s.coverage, null);
});
test('chart bins preserve null gaps and use packet-weighted loss', () => {
  const rr = [point(base, 1), point(base + 2, 1, {received: 1, state: 2})];
  const bins = m.buckets(rr, base, base + 2, 1, 'latency'); assert.equal(bins[1].value, null);
  const combined = m.buckets(rr, base, base + 2, 5, 'loss'); assert.equal(combined[0].value, 100 * 2 / 6);
});
test('latency percentiles operate on minute medians', () => {
  const s = summarize([point(base, 1, {latency: 10}), point(base + 1, 1, {latency: 20})], base + 1);
  assert.equal(s.probes[1].median, 15); assert.equal(s.probes[1].p95, 19.5);
});
test('mixed results from the same probe-minute retain reachability and worst-state warning', () => {
  const s = summarize([[base, 1, 2, 2, 1, 6, 3, 40, 3], point(base, 2)]);
  assert.equal(s.reachability, 100); assert.equal(s.impaired, 1); assert.equal(s.failed, 0);
});
test('power intervals clip to inclusive selected minutes with exclusive interval ends', () => {
  const d = data([]);
  d.power_timeline = {router_intervals: [{start_utc: stamp(base), end_utc: stamp(base + 3), state: 'router_seen', evidence: 'estimated_probe_time'}],
    restart_windows: [{start_utc: stamp(base + 1.5), end_utc: stamp(base + 2), state: 'restart_window', evidence: 'boot_history'}],
    restart_markers: [{utc: stamp(base + 2)}]};
  const p = m.powerInRange(d, base + 1, base + 1);
  assert.equal(p.seen, 1); assert.equal(p.estimated, 1); assert.equal(p.unknown, 0);
  assert.equal(p.router[0].start, base + 1); assert.equal(p.router[0].end, base + 2);
  assert.equal(p.windows[0].end - p.windows[0].start, .5);
  assert.equal(p.markers.length, 0);
});
test('missing power timeline is unknown, not an inferred mains outage', () => {
  const p = m.powerInRange(data([]), base, base + 2);
  assert.equal(p.seen, 0); assert.equal(p.unknown, 3); assert.equal(p.mainsAvailable, false);
});
test('restart-window events are included on overlap and never have a downtime count', () => {
  const d = data([]);
  d.power_timeline = {restart_windows: [{start_utc: stamp(base), end_utc: stamp(base + 3), state: 'restart_window', evidence: 'boot_history'}]};
  const s = m.summarize(d, m.indexData(d), base + 1, base + 1);
  const events = s.events.filter(e => e.kind === 'restart_window');
  assert.equal(events.length, 1); assert.equal(events[0].count, null);
});
test('classified windows replace duplicate boot rows but keep the boot count', () => {
  const d = data([], [base - 1, base + 1, base + 4, base + 5]);
  d.power_timeline = {restart_windows: [
    {start_utc: stamp(base + .5), end_utc: stamp(base + 1), classification: 'short_restart'},
    {start_utc: stamp(base + 2), end_utc: stamp(base + 4), classification: 'suspected_power_outage'}
  ]};
  const s = m.summarize(d, m.indexData(d), base, base + 5);
  assert.equal(s.restarts, 3);
  assert.deepEqual(s.events.filter(e => e.kind !== 'gap').map(e => [e.kind, e.gap, e.count]), [
    ['boot', undefined, null], ['suspected_power_outage', '2m 0s from last heartbeat to boot', null],
    ['short_restart', '30s from last heartbeat to boot', null]
  ]);
  const edge = m.summarize(d, m.indexData(d), base + 4, base + 4);
  assert.equal(edge.events.find(e => e.kind !== 'gap').kind, 'suspected_power_outage');
});
test('first dated boot after an undated baseline is a restart', () => {
  const d = data([], [base]); d.boots.baseline_at = null; d.boots.restart_times = [stamp(base)];
  const s = m.summarize(d, m.indexData(d), base, base);
  assert.equal(s.restarts, 1); assert.equal(s.events.filter(e => e.kind === 'baseline').length, 0);
});
test('distinct boots in the same minute or same timestamp are counted correctly', () => {
  const d = data([], [base, base]); d.boots.baseline_at = stamp(base); d.boots.restart_times = [stamp(base)];
  const s = m.summarize(d, m.indexData(d), base, base);
  assert.equal(s.restarts, 1); assert.equal(s.events.filter(e => e.kind === 'baseline').length, 1);
});
test('router heartbeat stays present while both public paths fail', () => {
  const d = data([point(base, 1, {received: 0, state: 3, latency: null}), point(base, 2, {received: 0, state: 3, latency: null})]);
  d.power_timeline = {router_intervals: [{start_utc: stamp(base), end_utc: stamp(base + 1), state: 'router_seen', evidence: 'probe_row'}],
    mains_intervals: [{start_utc: stamp(base), end_utc: stamp(base + 1), state: 'unknown', evidence: 'no_sample'}]};
  assert.equal(m.summarize(d, m.indexData(d), base, base).failed, 1);
  const p = m.powerInRange(d, base, base); assert.equal(p.seen, 1); assert.equal(p.mains[0].state, 'unknown');
});
test('aggregation limits huge SVGs and honors explicit fine resolution when safe', () => {
  assert.equal(m.interval(100, 1), 1); assert.equal(m.interval(100000, 1) >= 34, true);
});
