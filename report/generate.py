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

    samples, seen = [], set()
    diagnostics = {'invalid_rows': 0, 'unresolved_rows': 0, 'estimated_rows': 0, 'duplicates': 0}
    for path in sorted((data / 'network-quality').glob('*.csv')):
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
                if key not in KEYS or row['result'] not in VALID_RESULTS:
                    raise ValueError('unknown probe/result')
                uptime = number(row['uptime_s'])
                if uptime is None or not row['boot_id']:
                    raise ValueError('missing monotonic timestamp')
                sent, received = number(row['sent']), number(row['received'])
                if key[0] == 'icmp' and row['result'] != 'probe_error':
                    if sent is None or received is None or sent < 1 or received > sent or not sent.is_integer() or not received.is_integer():
                        raise ValueError('invalid packet counts')
                    if (row['result'] == 'ok' and received != sent) or (row['result'] == 'timeout' and received != 0) or (row['result'] == 'loss' and not 0 < received < sent):
                        raise ValueError('inconsistent packet result')
                latency = number(row['rtt_avg_ms'] if key[0] == 'icmp' else row['duration_ms'])
                time = timestamp(row['utc'])
                estimated = False
                if row['utc'] and time is None:
                    raise ValueError('invalid UTC timestamp')
                if time is None:
                    boot_time = boots.get(row['boot_id'])
                    if boot_time:
                        time = boot_time + timedelta(seconds=uptime)
                        estimated = True
                    else:
                        diagnostics['unresolved_rows'] += 1
                        continue
                if time > now + timedelta(minutes=5):
                    raise ValueError('future row')
                identity = (row['boot_id'], key, uptime)
                if identity in seen:
                    diagnostics['duplicates'] += 1
                    continue
                seen.add(identity)
                samples.append(Sample(time, key, row['result'], sent, received, latency, estimated))
                diagnostics['estimated_rows'] += int(estimated)
            except (ValueError, TypeError, OverflowError):
                diagnostics['invalid_rows'] += 1
    samples.sort(key=lambda s: s.time)
    return samples, boots, diagnostics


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


def build_window(samples, boots, start, end, label):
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
    # Gaps are measurement gaps, never counted as internet downtime.
    for m in range(minute(first), minute(end) + 1) if eligible else []:
        if not any(m in mapping and mapping[m].usable for mapping in (gateway, google, bodil)):
            events.append((m, 'gap'))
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
    dated = sorted(t for t in boots.values() if t)
    # The first recorded boot is a baseline, not an observed transition/restart.
    restarts = sum(start <= t <= end for t in dated[1:])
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


def generate(data, output, now):
    samples, boots, diagnostics = load(data, now)
    latest = samples[-1].time if samples else None
    end = latest or now
    earliest = min([s.time for s in samples[:1]] + [t for t in boots.values() if t] + [end])
    windows = {}
    boundary = end.replace(second=0, microsecond=0) + timedelta(minutes=1)
    for key, start, label in [('day', boundary - timedelta(hours=24), 'Last 24 hours'),
                               ('week', boundary - timedelta(days=7), 'Last 7 days'),
                               ('all', earliest, 'All records')]:
        windows[key] = build_window(samples, boots, start, end, label)[0]
    notes_path = Path(__file__).with_name('analysis.json')
    notes = json.loads(notes_path.read_text()) if notes_path.exists() else []
    if not isinstance(notes, list) or any(not isinstance(n, dict) or not timestamp(n.get('time')) or not isinstance(n.get('text'), str) for n in notes):
        raise ValueError('analysis.json must contain dated text notes')
    payload = dict(schema_version=2, generated_at=iso(now), latest_sample_at=iso(latest),
                   collection_started_at=iso(samples[0].time) if samples else None,
                   diagnostics=diagnostics, windows=windows, history=build_history(samples),
                   analysis_notes=notes,
                   boots=dict(known_times=[iso(t) for t in sorted(t for t in boots.values() if t)],
                              unknown_time_count=sum(t is None for t in boots.values())),
                   limitations=['Boots do not establish power loss or outage duration.',
                                'Missing probes are unknown, not failures.',
                                'Reachability uses paired minute buckets, not continuous uptime.',
                                'The website and Bodil share a host; ICMP can be filtered or deprioritized.',
                                'Latency percentiles in the explorer are across minute-level medians.',
                                'The router does not measure client Wi-Fi quality or throughput.'])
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
    parser.add_argument('--now', help='Reproducible UTC build time, e.g. 2026-12-06T10:00:00Z')
    args = parser.parse_args()
    now = timestamp(args.now) if args.now else datetime.now(UTC).replace(microsecond=0)
    if now is None:
        parser.error('--now must be YYYY-MM-DDTHH:MM:SSZ')
    if not args.data.is_dir():
        parser.error('--data must exist')
    generate(args.data, args.output, now)


if __name__ == '__main__':
    main()
