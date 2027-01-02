#!/usr/bin/env python3
"""Build a public historical dashboard from router telemetry. Standard library only."""
from __future__ import annotations

import argparse
import csv
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
import io
import json
import math
from pathlib import Path
import re

UTC = timezone.utc
HEADER = 'utc,boot_id,uptime_s,probe,target,address,result,sent,received,rtt_avg_ms,duration_ms,http_status'
TARGETS = (
    ('icmp', '192.168.0.1', 'Local gateway', 'Beryl → MTN', 60),
    ('icmp', '8.8.8.8', 'Google', 'Independent public path', 60),
    ('icmp', 'bodil.flab.dk', 'Bodil', 'Hetzner public path', 60),
    ('dns', 'danquah.dk', 'DNS lookup', 'Configured router resolver', 300),
    ('https', 'danquah.dk', 'Website', 'HTTPS HEAD · shares Bodil’s host', 300),
)
KEYS = [(p, t) for p, t, *_ in TARGETS]
VALID_RESULTS = {'ok', 'loss', 'timeout', 'dns_error', 'tls_error', 'http_error', 'request_error', 'probe_error', 'clock_unsynced'}


def timestamp(value):
    try:
        return datetime.strptime(value, '%Y-%m-%dT%H:%M:%SZ').replace(tzinfo=UTC)
    except (ValueError, TypeError):
        return None


def iso(value):
    return value.astimezone(UTC).strftime('%Y-%m-%dT%H:%M:%SZ') if value else None


def minute(value):
    return int(value.timestamp()) // 60


def number(value):
    if not value:
        return None
    n = float(value)
    if not math.isfinite(n) or n < 0:
        raise ValueError('invalid measurement')
    return n


def complete_lines(path):
    """Never interpret the in-progress final row of a router snapshot."""
    text = path.read_text(encoding='utf-8', errors='replace')
    return text[:text.rfind('\n') + 1] if '\n' in text else ''


@dataclass
class Sample:
    time: datetime
    key: tuple[str, str]
    result: str
    sent: float | None
    received: float | None
    latency: float | None
    estimated: bool = False

    @property
    def usable(self):
        return self.result not in ('probe_error', 'clock_unsynced')

    @property
    def reachable(self):
        return self.received > 0 if self.key[0] == 'icmp' else self.result == 'ok'

    @property
    def state(self):
        if not self.usable:
            return 'unknown'
        if self.result == 'timeout' and self.key[0] == 'icmp':
            return 'bad'
        return 'good' if self.result == 'ok' else 'warn'


@dataclass
class Heartbeat:
    time: datetime | None
    boot_id: str
    estimated: bool = False


def load(data, now):
    boots = {}
    boot_path = data / 'boot-history.log'
    if boot_path.exists():
        for line in complete_lines(boot_path).splitlines():
            fields = line.split()
            if len(fields) != 2:
                continue
            stamp, boot_id = fields
            time = timestamp(stamp)
            if time is None and stamp != 'unsynced':
                continue
            if time and time > now:
                continue
            if time or boot_id not in boots:
                boots[boot_id] = time

    samples, seen, heartbeats = [], set(), {}
    diagnostics = {'invalid_rows': 0, 'unresolved_rows': 0, 'estimated_rows': 0, 'duplicates': 0}
    for path in sorted((data / 'network-quality').glob('*.csv')):
        if path.name.startswith(('throughput-', 'usage-', 'devices-')):
            continue
        text = complete_lines(path)
        reader = csv.DictReader(io.StringIO(text))
        if reader.fieldnames != HEADER.split(','):
            diagnostics['invalid_rows'] += max(1, len(text.splitlines()) - 1)
            continue
        for row in reader:
            try:
                if None in row or any(v is None for v in row.values()):
                    raise ValueError('incomplete row')
                key = (row['probe'], row['target'])
                uptime = number(row['uptime_s'])
                if uptime is None or not row['boot_id']:
                    raise ValueError('missing monotonic timestamp')
                time = timestamp(row['utc'])
                estimated = False
                if row['utc'] and time is None:
                    raise ValueError('invalid UTC timestamp')
                if time is None and boots.get(row['boot_id']):
                    time = boots[row['boot_id']] + timedelta(seconds=uptime)
                    estimated = True
                if time and time > now + timedelta(minutes=5):
                    raise ValueError('future row')
                identity = (row['boot_id'], key, uptime)
                heartbeat = Heartbeat(time, row['boot_id'], estimated)
                previous = heartbeats.get(identity)
                if previous is None or (time is not None and (previous.time is None or (previous.estimated and not estimated))):
                    heartbeats[identity] = heartbeat
                # A durable row is heartbeat evidence even if its probe failed,
                # was skipped, or its measurement fields cannot be imported.
                if key not in KEYS or row['result'] not in VALID_RESULTS:
                    raise ValueError('unknown probe/result')
                sent, received = number(row['sent']), number(row['received'])
                if key[0] == 'icmp' and row['result'] != 'probe_error':
                    if sent is None or received is None or sent < 1 or received > sent or not sent.is_integer() or not received.is_integer():
                        raise ValueError('invalid packet counts')
                    if (row['result'] == 'ok' and received != sent) or (row['result'] == 'timeout' and received != 0) or (row['result'] == 'loss' and not 0 < received < sent):
                        raise ValueError('inconsistent packet result')
                latency = number(row['rtt_avg_ms'] if key[0] == 'icmp' else row['duration_ms'])
                if time is None:
                    diagnostics['unresolved_rows'] += 1
                    continue
                if identity in seen:
                    diagnostics['duplicates'] += 1
                    continue
                seen.add(identity)
                samples.append(Sample(time, key, row['result'], sent, received, latency, estimated))
                diagnostics['estimated_rows'] += int(estimated)
            except (ValueError, TypeError, OverflowError):
                diagnostics['invalid_rows'] += 1
    samples.sort(key=lambda s: s.time)
    return samples, boots, diagnostics, list(heartbeats.values())


def percentile(values, p):
    """Linearly interpolated percentile; inputs are never individual packet RTTs."""
    if not values:
        return None
    values = sorted(values)
    position = (len(values) - 1) * p
    lo = math.floor(position)
    return values[lo] + (values[math.ceil(position)] - values[lo]) * (position - lo)


def percent(n, d):
    return 100 * n / d if d else None


def slots(rows):
    result = {}
    rank = {'unknown': 0, 'good': 1, 'warn': 2, 'bad': 3}
    for row in rows:
        m = minute(row.time)
        if m not in result or rank[row.state] > rank[result[m].state]:
            result[m] = row
    return result


def load_service_windows(path):
    windows = json.loads(path.read_text())
    if not isinstance(windows, list):
        raise ValueError(f'{path}: expected a list of service windows')
    parsed = []
    for index, window in enumerate(windows, 1):
        if not isinstance(window, dict) or window.keys() != {'start_utc', 'end_utc', 'label'}:
            raise ValueError(f'{path}: window {index} needs start_utc, end_utc and label')
        start, end = (timestamp(window[key]) for key in ('start_utc', 'end_utc'))
        if (not start or not end or start >= end or start.second or end.second
                or not isinstance(window['label'], str) or not window['label'].strip()):
            raise ValueError(f'{path}: window {index} needs increasing UTC minute bounds and a nonempty label')
        parsed.append(dict(start_utc=iso(start), end_utc=iso(end), label=window['label'].strip()))
    return sorted(parsed, key=lambda window: window['start_utc'])


def build_window(samples, boots, start, end, label, service_minutes=()):
    rows = [s for s in samples if start <= s.time <= end]
    first = max(start, samples[0].time) if samples else start
    eligible = max(0, minute(end) - minute(first) + 1) if rows else 0
    stats, maps, replies = [], {}, {}
    for probe, target, name, detail, cadence in TARGETS:
        rr = [s for s in rows if s.key == (probe, target)]
        usable = [s for s in rr if s.usable]
        slot = slots(rr)
        maps[(probe, target)] = slot
        replies[(probe, target)] = {minute(s.time) for s in usable if s.reachable}
        latency_bins = {}
        for sample in usable:
            if sample.latency is not None and (sample.received is None or sample.received > 0):
                latency_bins.setdefault(minute(sample.time), []).append(sample.latency)
        latencies = [percentile(values, .5) for values in latency_bins.values()]
        sent = sum(s.sent or 0 for s in usable)
        received = sum(s.received or 0 for s in usable)
        stats.append(dict(name=name, detail=detail, probe=probe, samples=len(rr), valid=len(usable),
                          reachable=percent(sum(s.reachable for s in usable), len(usable)),
                          loss=percent(sent - received, sent), median=percentile(latencies, .5),
                          p95=percentile(latencies, .95),
                          coverage=percent(sum(s.usable for s in slot.values()), eligible) if cadence == 60 else None))

    gateway, google, bodil = [maps[k] for k in KEYS[:3]]
    paired, reachable, impaired, events = 0, 0, 0, []
    # Classifications require both public probes. Missing measurements stay unknown.
    for m in range(minute(first), minute(end) + 1) if eligible else []:
        g, b, local = google.get(m), bodil.get(m), gateway.get(m)
        if not g or not b or not g.usable or not b.usable:
            continue
        paired += 1
        g_replied, b_replied = m in replies[KEYS[1]], m in replies[KEYS[2]]
        reachable += int(g_replied or b_replied)
        if not g_replied and not b_replied:
            if local and local.usable:
                kind = 'upstream' if m in replies[KEYS[0]] else 'local'
            else:
                kind = 'unclassified'
            events.append((m, kind))
        elif g.state != 'good' or b.state != 'good':
            impaired += 1
            events.append((m, 'path'))
    # Planned gaps still count as missing coverage, not internet downtime.
    plans = iter(service_minutes)
    plan = next(plans, None)
    for m in range(minute(first), minute(end) + 1) if eligible else []:
        if not any(m in mapping and mapping[m].usable for mapping in (gateway, google, bodil)):
            while plan and plan[1] <= m:
                plan = next(plans, None)
            events.append((m, 'planned_gap' if plan and plan[0] <= m else 'gap'))
    for sample in rows:
        if sample.key[0] in ('dns', 'https') and sample.usable and sample.result != 'ok':
            events.append((minute(sample.time), sample.key[0]))
    grouped = []
    for kind in sorted({kind for _, kind in events}):
        for m in sorted({m for m, k in events if k == kind}):
            if grouped and grouped[-1]['kind'] == kind and m == grouped[-1]['last_minute'] + 1:
                grouped[-1]['last_minute'] = m
                grouped[-1]['affected_minutes'] += 1
            else:
                grouped.append(dict(kind=kind, first_minute=m, last_minute=m, affected_minutes=1))
    grouped.sort(key=lambda e: e['last_minute'], reverse=True)
    public = [s for s in rows if s.key in KEYS[1:3] and s.usable]
    sent = sum(s.sent or 0 for s in public)
    lost = sum((s.sent or 0) - (s.received or 0) for s in public)
    # The first recorded boot is the baseline even when its time is unknown.
    restarts = sum(start <= t <= end for t in list(boots.values())[1:] if t)
    return dict(label=label, start=iso(start), first=iso(first) if rows else None, end=iso(end),
                rows=len(rows), eligible_minutes=eligible, paired_minutes=paired,
                reachable_minutes=reachable, reachability=percent(reachable, paired),
                coverage=percent(paired, eligible), loss=percent(lost, sent),
                lost_packets=lost, sent_packets=sent, impaired_minutes=impaired,
                failed_minutes=paired - reachable, restarts=restarts, probes=stats,
                incidents=grouped), maps


def build_history(samples):
    """Derived minute-level history, with no addresses, boot IDs or raw CSV rows."""
    grouped = {}
    for sample in samples:
        grouped.setdefault((minute(sample.time), KEYS.index(sample.key)), []).append(sample)
    points = []
    severity = {'unknown': 0, 'good': 1, 'warn': 2, 'bad': 3}
    for (m, probe), rows in sorted(grouped.items()):
        valid = [s for s in rows if s.usable]
        latencies = [s.latency for s in valid if s.latency is not None and (s.received is None or s.received > 0)]
        points.append([m, probe, len(rows), len(valid), sum(s.reachable for s in valid),
                       int(sum(s.sent or 0 for s in valid)), int(sum(s.received or 0 for s in valid)),
                       percentile(latencies, .5), max(severity[s.state] for s in rows)])
    return dict(columns=['minute', 'probe', 'recorded', 'usable', 'reachable_or_ok',
                         'sent', 'received', 'median_latency_ms', 'state'],
                state_codes=['unknown', 'ok', 'degraded', 'no_reply'], points=points,
                probes=[dict(name=name, detail=detail, kind=p, cadence_seconds=cadence)
                        for p, _, name, detail, cadence in TARGETS])


def _restart_kind(last, boot, service_windows):
    if boot - last < timedelta(minutes=2):
        return 'short_restart'
    missing = iso(last.replace(second=0, microsecond=0) + timedelta(minutes=1))
    restored = iso(boot)
    if any(w['start_utc'] <= missing and restored <= w['end_utc'] for w in service_windows):
        return 'planned_interruption'
    return 'suspected_power_outage'


def build_power_timeline(heartbeats, boots, service_windows=()):
    """Export evidence intervals, never inferred mains states or boot IDs."""
    minute_rows, boot_rows = {}, {}
    for heartbeat in heartbeats:
        if heartbeat.time is None:
            continue
        m = minute(heartbeat.time)
        for mapping, key in ((minute_rows, m), (boot_rows, (heartbeat.boot_id, m))):
            previous = mapping.get(key)
            if previous is None or (not heartbeat.estimated, heartbeat.time) > (not previous.estimated, previous.time):
                mapping[key] = heartbeat
    observations = [h.time for h in heartbeats if h.time is not None] + [t for t in boots.values() if t]
    result = dict(start_utc=None, end_utc=None, latest_observation_at=iso(max(observations)) if observations else None,
                  latest_heartbeat_at=None, latest_heartbeat_estimated=False,
                  unplaced_heartbeat_count=sum(h.time is None for h in heartbeats),
                  router_intervals=[], restart_windows=[], restart_markers=[], service_windows=list(service_windows),
                  mains_monitor_available=False, mains_intervals=[])
    if minute_rows:
        latest = minute_rows[max(minute_rows)]
        result.update(latest_heartbeat_at=iso(latest.time), latest_heartbeat_estimated=latest.estimated)

    def append_interval(start_minute, end_minute, state, evidence):
        if start_minute >= end_minute:
            return
        start = iso(datetime.fromtimestamp(start_minute * 60, UTC))
        end = iso(datetime.fromtimestamp(end_minute * 60, UTC))
        intervals = result['router_intervals']
        if intervals and intervals[-1]['end_utc'] == start and intervals[-1]['state'] == state and intervals[-1]['evidence'] == evidence:
            intervals[-1]['end_utc'] = end
        else:
            intervals.append(dict(start_utc=start, end_utc=end, state=state, evidence=evidence))

    if observations:
        start, end = minute(min(observations)), minute(max(observations)) + 1
        result.update(start_utc=iso(datetime.fromtimestamp(start * 60, UTC)), end_utc=iso(datetime.fromtimestamp(end * 60, UTC)))
        cursor = start
        for m, heartbeat in sorted(minute_rows.items()):
            append_interval(cursor, m, 'unknown', 'no_sample')
            append_interval(m, m + 1, 'router_seen', 'estimated_probe_time' if heartbeat.estimated else 'probe_row')
            cursor = m + 1
        append_interval(cursor, end, 'unknown', 'no_sample')
        result['mains_intervals'] = [dict(start_utc=result['start_utc'], end_utc=result['end_utc'], state='unknown', evidence='no_sample')]

    # Boot-log insertion order preserves an intervening undated boot. Never
    # bridge over it by pairing two adjacent *dated* boots instead.
    recorded = list(boots.items())
    per_boot = {}
    for (boot_id, _), heartbeat in boot_rows.items():
        per_boot.setdefault(boot_id, []).append(heartbeat)
    for i, (_, boot_time) in enumerate(recorded):
        if i == 0 or boot_time is None:
            continue
        result['restart_markers'].append(dict(utc=iso(boot_time), evidence='boot_history'))
        previous_id, previous_time = recorded[i - 1]
        if previous_time and previous_time >= boot_time:
            continue
        candidates = [h for h in per_boot.get(previous_id, [])
                      if h.time < boot_time and (previous_time is None or h.time >= previous_time)]
        if candidates:
            last = max(candidates, key=lambda h: h.time)
            result['restart_windows'].append(dict(start_utc=iso(last.time), end_utc=iso(boot_time),
                state='restart_window', classification=_restart_kind(last.time, boot_time, service_windows),
                evidence='boot_history',
                heartbeat_evidence='estimated_probe_time' if last.estimated else 'probe_row'))
    result['restart_markers'].sort(key=lambda marker: marker['utc'])
    result['restart_windows'].sort(key=lambda window: window['start_utc'])
    return result


def load_throughput(data, now):
    points = {}
    results = {'ok', 'timeout', 'size_limit', 'response_error', 'request_error'}
    for path in sorted((data / 'network-quality').glob('throughput-????-??-??.csv')):
        reader = csv.DictReader(io.StringIO(complete_lines(path)))
        if reader.fieldnames != ['utc', 'direction', 'result', 'bytes', 'duration_ms']:
            continue
        for row in reader:
            time = timestamp(row['utc'])
            direction, result = row['direction'], row['result']
            if (None in row or None in row.values() or not time or time > now
                    or time.second != 0 or time.microsecond != 0
                    or path.stem != f'throughput-{time:%Y-%m-%d}'
                    or direction not in ('down', 'up') or result not in results):
                continue
            mbps = None
            if result == 'ok':
                try:
                    duration = number(row['duration_ms'])
                except ValueError:
                    continue
                if row['bytes'] != '2000000' or not duration or not .001 <= duration <= 20000:
                    continue
                mbps = round(16000 / duration, 4)
            points.setdefault((minute(time), direction), (result, mbps))
    return [[m, direction, *points[m, direction]] for m, direction in sorted(points)]


def load_usage(data, now):
    samples = {}
    for path in sorted((data / 'network-quality').glob('usage-????-??-??.csv')):
        reader = csv.reader(io.StringIO(complete_lines(path)))
        if next(reader, None) != ['utc', 'epoch', 'download_bytes', 'upload_bytes']:
            continue
        for row in reader:
            if len(row) != 4:
                continue
            stamp, epoch, down, up = row
            time = timestamp(stamp)
            if (not time or time > now or time.second or path.stem != f'usage-{time:%Y-%m-%d}'
                    or not re.fullmatch(r'[a-f0-9-]{36}', epoch)
                    or not all(re.fullmatch(r'[0-9]{1,20}', count) for count in (down, up))):
                continue
            samples[minute(time)] = (epoch, int(down), int(up))

    totals = {}
    previous = None
    last_counted = None
    for end, (epoch, down, up) in sorted(samples.items()):
        if previous is not None:
            start, old_epoch, old_down, old_up = previous
            day = start // 1440
            # No estimates across resets, missing samples or an unobserved midnight.
            if (epoch == old_epoch and down >= old_down and up >= old_up
                    and end - start <= 5 and (end - 1) // 1440 == day):
                total = totals.setdefault(day, [0, 0, 0])
                total[0] += down - old_down
                total[1] += up - old_up
                total[2] += end - start
                last_counted = end
        previous = end, epoch, down, up
    through = iso(datetime.fromtimestamp(last_counted * 60, UTC)) if last_counted is not None else None
    return [[day, *values] for day, values in sorted(totals.items())], through


def load_devices(data, now):
    hours = []
    previous = None
    for path in sorted((data / 'network-quality').glob('devices-????-??-??T??.csv')):
        time = timestamp(path.stem[8:] + ':00:00Z')
        if not time or time > now:
            continue
        rows = csv.reader(io.StringIO(complete_lines(path)))
        wan = next(rows, [])
        if (len(wan) != 3 or not re.fullmatch(r'[a-f0-9-]{36}', wan[0])
                or not all(re.fullmatch('[0-9]{1,20}', v) for v in wan[1:])):
            continue
        clients = {}
        for row in rows:
            if (len(row) != 3 or not re.fullmatch('[1-9][0-9]{0,5}', row[0])
                    or not all(re.fullmatch('[0-9]{1,20}', v) for v in row[1:])):
                continue
            clients[int(row[0])] = (int(row[1]), int(row[2]))
        down, up = map(int, wan[1:])
        if previous and clients:
            start, epoch, rx, tx, old = previous
            if (time - start == timedelta(hours=1) and epoch == wan[0]
                    and down >= rx and up >= tx and old):
                changes = []
                for key in sorted(clients.keys() & old.keys()):
                    a, b = clients[key]
                    x, y = old[key]
                    if a >= x and b >= y and (a != x or b != y):
                        changes.append([key, a - x, b - y])
                hours.append([minute(start), down - rx + up - tx, changes])
        previous = time, wan[0], down, up, clients
    return hours


def generate(data, output, now, *, service_path=None):
    service_windows = load_service_windows(service_path or Path(__file__).with_name('service-windows.json'))
    service_minutes = [(minute(timestamp(w['start_utc'])), minute(timestamp(w['end_utc']))) for w in service_windows]
    samples, boots, diagnostics, heartbeats = load(data, now)
    usage, usage_through = load_usage(data, now)
    power_timeline = build_power_timeline(heartbeats, boots, service_windows)
    latest = samples[-1].time if samples else None
    end = timestamp(power_timeline['latest_observation_at']) or latest or now
    earliest = min([s.time for s in samples[:1]] + [t for t in boots.values() if t] + [end]
                   + ([timestamp(power_timeline['start_utc'])] if power_timeline['start_utc'] else []))
    windows = {}
    boundary = end.replace(second=0, microsecond=0) + timedelta(minutes=1)
    for key, start, label in [('day', boundary - timedelta(hours=24), 'Last 24 hours'),
                               ('week', boundary - timedelta(days=7), 'Last 7 days'),
                               ('all', earliest, 'All records')]:
        windows[key] = build_window(samples, boots, start, end, label, service_minutes)[0]
    notes_path = Path(__file__).with_name('analysis.json')
    notes = json.loads(notes_path.read_text()) if notes_path.exists() else []
    if not isinstance(notes, list) or any(not isinstance(n, dict) or not timestamp(n.get('time')) or not isinstance(n.get('text'), str) for n in notes):
        raise ValueError('analysis.json must contain dated text notes')
    payload = dict(schema_version=3, generated_at=iso(now), latest_sample_at=iso(latest),
                   collection_started_at=iso(samples[0].time) if samples else None,
                   diagnostics=diagnostics, windows=windows, history=build_history(samples),
                   power_timeline=power_timeline, analysis_notes=notes,
                   throughput=load_throughput(data, now),
                   device_hours=load_devices(data, now),
                   internet_usage=usage, internet_usage_through=usage_through,
                   boots=dict(known_times=[iso(t) for t in sorted(t for t in boots.values() if t)],
                              baseline_at=iso(next(iter(boots.values()), None)),
                              restart_times=[marker['utc'] for marker in power_timeline['restart_markers']],
                              unknown_time_count=sum(t is None for t in boots.values())),
                   limitations=['Boots do not establish power loss or outage duration.',
                                'Missing probes are unknown, not failures.',
                                'Reachability uses paired minute buckets, not continuous uptime.',
                                'The website and Bodil share a host; ICMP can be filtered or deprioritized.',
                                'Latency percentiles in the explorer are across minute-level medians.',
                                'Short transfers measure the path to Bodil, not peak line speed or client Wi-Fi.'])
    template = Path(__file__).with_name('template.html').read_text()
    values = dict(payload=json.dumps(payload, separators=(',', ':'), allow_nan=False).replace('<', '\\u003c'),
                  css=Path(__file__).with_name('dashboard.css').read_text(),
                  script=Path(__file__).with_name('dashboard.js').read_text(),
                  generated=iso(now), latest=iso(latest) or 'No data')
    # Single-pass substitution prevents note text that resembles a placeholder
    # from being reinterpreted as template code.
    template = re.sub(r'\{\{(\w+)\}\}', lambda match: values[match.group(1)], template)
    output.mkdir(parents=True, exist_ok=True)
    (output / 'index.html').write_text(template)
    (output / '.nojekyll').touch()
    (output / 'summary.json').write_text(json.dumps(payload, separators=(',', ':'), allow_nan=False) + '\n')
    print(f'Built {output}/index.html: {len(samples)} samples, {len(boots)} unique boots')
    return payload


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--data', type=Path, required=True, help='Telemetry checkout (not the source checkout)')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--service-windows', type=Path, help='Override the public service window file')
    parser.add_argument('--now', help='Reproducible UTC build time, e.g. 2026-12-06T10:00:00Z')
    args = parser.parse_args()
    now = timestamp(args.now) if args.now else datetime.now(UTC).replace(microsecond=0)
    if now is None:
        parser.error('--now must be YYYY-MM-DDTHH:MM:SSZ')
    if not args.data.is_dir():
        parser.error('--data must exist')
    generate(args.data, args.output, now, service_path=args.service_windows)


if __name__ == '__main__':
    main()
