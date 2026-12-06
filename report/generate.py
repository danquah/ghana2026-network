#!/usr/bin/env python3
"""Build a private-telemetry -> public-aggregate dashboard. Standard library only."""
from __future__ import annotations

import argparse
import csv
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from html import escape
import io
import json
import math
from pathlib import Path
import statistics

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
    """Linearly interpolated percentile of sample-average RTTs, not packet RTTs."""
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
    stats, maps = [], {}
    for probe, target, name, detail, cadence in TARGETS:
        rr = [s for s in rows if s.key == (probe, target)]
        usable = [s for s in rr if s.usable]
        slot = slots(rr)
        maps[(probe, target)] = slot
        latencies = [s.latency for s in usable if s.latency is not None and (s.received is None or s.received > 0)]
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
        reachable += int(g.reachable or b.reachable)
        if not g.reachable and not b.reachable:
            if local and local.usable:
                kind = 'upstream' if local.reachable else 'local'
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


def fmt(value, digits=1, suffix=''):
    return '—' if value is None else f'{value:,.{digits}f}{suffix}'


def when(value, short=False):
    dt = timestamp(value) if isinstance(value, str) else value
    return dt.strftime('%d %b %H:%M' if short else '%d %b %Y · %H:%M UTC') if dt else 'Unknown time'


def duration(minutes):
    if minutes < 60:
        return f'{minutes}m'
    h, m = divmod(minutes, 60)
    return f'{h}h {m:02d}m' if h < 24 else f'{h // 24}d {h % 24}h'


def latency_chart(maps, first, end):
    width, height, left, right, top, bottom = 640, 210, 45, 12, 14, 35
    start_m, end_m = minute(first), minute(end)
    span = max(1, end_m - start_m + 1)
    step = max(1, math.ceil(span / 48))
    series = []
    for key in KEYS[1:3]:
        bins = []
        for m in range(start_m, end_m + 1, step):
            values = [maps[key][n].latency for n in range(m, min(m + step, end_m + 1))
                      if n in maps[key] and maps[key][n].usable and maps[key][n].received > 0 and maps[key][n].latency is not None]
            bins.append((m, statistics.median(values) if values else None))
        series.append(bins)
    values = [v for ss in series for _, v in ss if v is not None]
    ymax = max(100, math.ceil(max(values, default=100) / 100) * 100)
    plot_w, plot_h = width - left - right, height - top - bottom
    svg = [f'<svg class="latency-chart" viewBox="0 0 {width} {height}" role="img" aria-label="Median round-trip latency for Google and Bodil; breaks indicate missing or unanswered samples.">']
    for i in range(4):
        y = top + plot_h * i / 3
        svg.append(f'<line class="grid-line" x1="{left}" x2="{width-right}" y1="{y}" y2="{y}"/><text x="{left-9}" y="{y+4}" text-anchor="end">{ymax*(3-i)/3:.0f}</text>')
    for i in range(4):
        t = first + (end - first) * i / 3
        x = left + plot_w * i / 3
        svg.append(f'<text x="{x}" y="{height-7}" text-anchor="{"start" if i == 0 else "end" if i == 3 else "middle"}">{t:%H:%M}</text>')
    for idx, ss in enumerate(series):
        parts = []
        drawing = False
        for m, value in ss:
            if value is None:
                drawing = False
                continue
            x = left + ((m - start_m + min(step, end_m - m + 1) / 2) / span) * plot_w
            y = top + plot_h * (1 - value / ymax)
            parts.append(f'{"L" if drawing else "M"}{x:.1f},{y:.1f}')
            drawing = True
        svg.append(f'<path class="series series-{idx}" d="{" ".join(parts)}"/>')
        for j, (m, value) in enumerate(ss):
            if value is not None and (j == 0 or ss[j-1][1] is None) and (j == len(ss)-1 or ss[j+1][1] is None):
                x = left + ((m - start_m + min(step, end_m - m + 1) / 2) / span) * plot_w
                svg.append(f'<circle class="point-{idx}" cx="{x:.1f}" cy="{top+plot_h*(1-value/ymax):.1f}" r="3"/>')
    svg.append('</svg>')
    return ''.join(svg), step


EVENTS = {
    'path': ('Public-path degradation', 'Packet loss or an unanswered target; the other public path still replied.'),
    'upstream': ('Possible upstream interruption', 'Both public paths stopped replying; the local gateway still replied.'),
    'local': ('Possible local-link interruption', 'The gateway and both public paths stopped replying. Power loss is not established.'),
    'unclassified': ('Public connectivity interruption', 'Both public paths stopped replying; gateway evidence is unavailable.'),
    'gap': ('Monitoring gap', 'No usable ping samples. Connectivity and power state are unknown.'),
    'dns': ('DNS lookup failed', 'The configured resolver did not return a successful lookup.'),
    'https': ('Website check failed', 'An HTTPS check failed. This alone is not evidence of an internet outage.'),
}


def render_window(key, summary, maps):
    s = summary
    first, end = timestamp(s['first']), timestamp(s['end'])
    if not s['rows']:
        return f'<section id="panel-{key}" role="tabpanel" aria-labelledby="tab-{key}" {"hidden" if key != "day" else ""}><div class="card empty">No timestamped measurements in this window. Check telemetry uploads and the router clock.</div></section>'
    if s['failed_minutes']:
        headline = 'Some interruptions. A little more context.'
        insight = f'Both public paths were unanswered in {s["failed_minutes"]} paired sampling minutes. See the evidence below; this does not establish a power outage.'
    elif s['coverage'] is not None and s['coverage'] < 95:
        headline = 'Some of the picture is missing.'
        insight = f'Only {s["paired_minutes"]:,} of {s["eligible_minutes"]:,} eligible minutes have paired public-path measurements. Reachability describes those observations only; the rest is unknown.'
    elif s['impaired_minutes']:
        headline = 'Connected, with a few rough edges.'
        insight = f'At least one public path replied in every paired minute. {s["impaired_minutes"]} minutes showed public-path loss or a target timeout.'
    elif s['paired_minutes']:
        headline = 'A quiet stretch on the connection.'
        insight = 'Both public paths replied without recorded loss in every paired minute. Missing measurements, if any, are excluded.'
    else:
        headline, insight = 'Not enough paired evidence yet.', 'Both public probes must have usable measurements in the same UTC minute to assess reachability.'
    reach_tone = '' if s['reachability'] is None else 'success' if s['reachability'] == 100 else 'warning' if s['reachability'] > 0 else 'danger'
    cards = [
        ('Internet reachability', fmt(s['reachability'], 1, '%'), f'{s["reachable_minutes"]:,} / {s["paired_minutes"]:,} paired minutes', 'At least one of two public targets replied. Not a measurement of continuous uptime.', reach_tone),
        ('Public packet loss', fmt(s['loss'], 2, '%'), f'{int(s["lost_packets"]):,} lost / {int(s["sent_packets"]):,} packets sent', 'Combined ICMP packet loss across Google and Bodil.', 'warning' if s['loss'] else ''),
        ('Observed restarts', str(s['restarts']), 'Boot transitions in this window', 'The first recorded boot is a baseline. A restart is not proof of mains power loss.', 'warning' if s['restarts'] else ''),
        ('Paired coverage', fmt(s['coverage'], 1, '%'), f'{duration(s["eligible_minutes"])} since collection began' if first > timestamp(s['start']) else f'{duration(s["eligible_minutes"])} eligible in this window', 'Minutes with usable samples from both public targets / eligible minutes. Time before installation is excluded.', 'warning' if s['coverage'] is not None and s['coverage'] < 95 else ''),
    ]
    metrics = ''.join(f'<article class="card metric {tone}"><div class="eyebrow">{name}</div><div class="metric-value">{value}</div><p>{detail}</p><span class="help">{hint}</span></article>' for name, value, detail, hint, tone in cards)
    chart, step = latency_chart(maps, first, end)
    lanes = []
    start_m, end_m = minute(first), minute(end)
    bin_size = max(1, math.ceil((end_m - start_m + 1) / 48))
    for probe, target, name, _, cadence in TARGETS:
        mapping = maps[(probe, target)]
        cells = []
        for m in range(start_m, end_m + 1, bin_size):
            stop = min(end_m + 1, m + bin_size)
            observed = [mapping[n] for n in range(m, stop) if n in mapping]
            states = [r.state for r in observed]
            state = 'bad' if 'bad' in states else 'warn' if 'warn' in states else 'good' if 'good' in states else 'unknown'
            expected = stop - m if cadence == 60 else None
            partial = expected is not None and sum(r.usable for r in observed) < expected
            counts = ', '.join(f'{states.count(k)} {v}' for k, v in [('good', 'OK'), ('warn', 'degraded'), ('bad', 'no reply'), ('unknown', 'unusable')] if states.count(k)) or 'no samples'
            title = f'{name} · {datetime.fromtimestamp(m*60, UTC):%d %b %H:%M} UTC · {stop-m}m bin · {counts}'
            if partial:
                title += ' · incomplete coverage'
            cells.append(f'<span class="cell {state}{" partial" if partial else ""}" title="{escape(title)}"></span>')
        lanes.append(f'<div class="lane"><span>{name}</span><div class="cells" role="img" aria-label="{name}: {len(mapping)} sampled minutes; colors summarize the worst observed result in each bin.">{"".join(cells)}</div></div>')
    rows = []
    for p in s['probes']:
        rows.append(f'<tr><th scope="row">{p["name"]}<small>{p["detail"]}</small></th><td>{fmt(p["reachable"], 1, "%")}</td><td>{fmt(p["loss"], 2, "%")}</td><td>{fmt(p["median"], 0, " ms")}</td><td>{fmt(p["p95"], 0, " ms")}</td><td>{p["valid"]:,}<small>of {p["samples"]:,} recorded</small></td></tr>')
    incidents = []
    for event in s['incidents'][:6]:
        title, description = EVENTS[event['kind']]
        time = datetime.fromtimestamp(event['first_minute'] * 60, UTC)
        last = datetime.fromtimestamp(event['last_minute'] * 60, UTC)
        dates = f'{time:%d %b · %H:%M}' + (f'–{last:%H:%M}' if last != time else '')
        severity = 'bad' if event['kind'] in ('local', 'upstream', 'unclassified') else 'unknown' if event['kind'] == 'gap' else 'warn'
        incidents.append(f'<li><span class="event-dot {severity}"></span><div><div class="event-heading"><strong>{title}</strong><time>{dates} UTC</time></div><p>{description}</p><span class="mono muted">{event["affected_minutes"]} affected sampling minute{"s" if event["affected_minutes"] != 1 else ""} · not a measured outage duration</span></div></li>')
    if not incidents:
        incidents.append('<li><span class="event-dot good"></span><div><strong>No incidents in the available evidence.</strong><p>This is a statement about recorded probes, not a guarantee of uninterrupted service.</p></div></li>')
    incident_count = f'Latest {min(6, len(s["incidents"]))} of {len(s["incidents"])} episodes' if s['incidents'] else 'No recorded incidents'
    return f'''<section id="panel-{key}" role="tabpanel" aria-labelledby="tab-{key}" {"hidden" if key != "day" else ""}>
      <div class="overview"><div><h2>{headline}</h2><p>{insight}</p></div><div class="window-label mono">{when(first, True)} → {when(end, True)} UTC<br><span class="muted">Available measurements · not a live feed</span></div></div>
      <div class="metrics">{metrics}</div>
      <div class="card timeline"><div class="section-heading"><div><span class="eyebrow">01 / THE SIGNAL</span><h3>Every check leaves a trace.</h3></div><div class="legend"><span><i class="good"></i>OK</span><span><i class="warn"></i>Degraded</span><span><i class="bad"></i>No reply</span><span><i class="unknown"></i>Unknown</span></div></div>
      <div class="lanes">{''.join(lanes)}</div><div class="timeline-axis mono"><span>{first:%d %b %H:%M}</span><span>{end:%d %b %H:%M} UTC</span></div><p class="footnote">Each block summarizes up to {bin_size} minutes, showing the worst observed result—not an outage lasting the whole block. Stripes indicate incomplete ping coverage. DNS and HTTPS run every five minutes; hover for counts.</p></div>
      <div class="card latency"><div class="section-heading"><div><span class="eyebrow">02 / THE PACE</span><h3>How far away does the internet feel?</h3></div><div class="legend"><span><i class="google"></i>Google</span><span><i class="bodil"></i>Bodil</span></div></div>{chart}<p class="footnote">Round-trip time in ms · {step}-minute medians of probe-average RTTs · unanswered bins break the line. Lower is faster.</p></div>
      <div class="card paths"><div class="section-heading"><div><span class="eyebrow">03 / THE DETAIL</span><h3>One connection. Different paths.</h3></div><span class="pill">{s['rows']:,} measurements</span></div><div class="table-scroll"><table><thead><tr><th>Probe</th><th>Reachable / OK</th><th>Packet loss</th><th>Median</th><th>P95</th><th>Usable samples</th></tr></thead><tbody>{''.join(rows)}</tbody></table></div><p class="footnote">Ping: received at least one reply; latency is the mean RTT per probe. DNS/HTTPS: successful checks and elapsed request time. P95 is across those recorded values, not individual packets. Bodil and the website share a host.</p></div>
      <div class="card incidents"><div class="section-heading"><div><span class="eyebrow">04 / THE EXCEPTIONS</span><h3>What deserves a closer look.</h3></div><span class="muted small">{incident_count}</span></div><ul class="events">{''.join(incidents)}</ul></div>
    </section>'''


def render_power(boots):
    dated = sorted((t for t in boots.values() if t), reverse=True)
    undated = sum(t is None for t in boots.values())
    items = []
    for i, t in enumerate(dated[:5]):
        baseline = t == min(dated)
        items.append(f'<li><span class="boot-marker">{"○" if baseline else "↻"}</span><div><strong>{when(t)}</strong><p>{"First recorded boot · baseline" if baseline else "Router boot recorded · cause unknown"}</p></div></li>')
    if not dated:
        items.append('<li>No timestamped boot records are available.</li>')
    return f'''<section class="card power"><div class="section-heading"><div><span class="eyebrow">05 / THE POWER CLUES</span><h3>Restarts tell part of the story.</h3></div><span class="pill">Full boot history · {len(boots)} unique boots</span></div><div class="power-grid"><ul class="boots">{''.join(items)}</ul><div class="power-note"><span class="eyebrow">EVIDENCE, NOT ASSUMPTION</span><h4>A reboot is a clue.<br>Not a power meter.</h4><p>A recorded boot may follow a power cut, a manual restart, or a crash. We cannot establish when mains power failed or how long it was off.</p><p>Duplicate “unsynced” and dated entries are merged. {undated} boot(s) still have an unknown time. The first boot is a baseline; only later recorded boots count as observed restarts.</p></div></div></section>'''


def generate(data, output, now):
    samples, boots, diagnostics = load(data, now)
    latest = samples[-1].time if samples else None
    end = latest or now
    earliest = min([s.time for s in samples[:1]] + [t for t in boots.values() if t] + [end])
    windows, panels = {}, []
    # Use UTC minute slots: 24h means at most 1,440 eligible minutes, not
    # 1,441 buckets caused by including partial minutes at both endpoints.
    boundary = end.replace(second=0, microsecond=0) + timedelta(minutes=1)
    for key, start, label in [('day', boundary - timedelta(hours=24), 'Last 24 hours'),
                               ('week', boundary - timedelta(days=7), 'Last 7 days'),
                               ('all', earliest, 'All records')]:
        summary, maps = build_window(samples, boots, start, end, label)
        windows[key] = summary
        panels.append(render_window(key, summary, maps))
    age = (now - latest).total_seconds() if latest else None
    stale = age is None or age > 7200
    message = 'No timestamped network data is available.' if latest is None else ('Telemetry is delayed: the last recorded sample is more than two hours behind this build.' if stale else 'Telemetry was current at build time. This is a scheduled snapshot, not live monitoring.')
    notices = [message]
    if diagnostics['invalid_rows']:
        notices.append(f'{diagnostics["invalid_rows"]} invalid rows excluded.')
    if diagnostics['unresolved_rows']:
        notices.append(f'{diagnostics["unresolved_rows"]} unsynced rows excluded because their UTC time is unknown.')
    if diagnostics['estimated_rows']:
        notices.append(f'{diagnostics["estimated_rows"]} sample times estimated from boot time plus uptime.')
    template = Path(__file__).with_name('template.html').read_text()
    values = dict(panels=''.join(panels), power=render_power(boots),
                  generated=when(now), generated_iso=iso(now), latest=when(latest),
                  latest_iso=iso(latest) or '', status='Data delayed' if stale else 'Scheduled snapshot',
                  notices=escape(' '.join(notices)), notice_class='notice-warning' if stale else '',
                  rows=f'{len(samples):,}', history_start=when(samples[0].time) if samples else 'No data yet')
    for key, value in values.items():
        template = template.replace('{{' + key + '}}', value)
    output.mkdir(parents=True, exist_ok=True)
    (output / 'index.html').write_text(template)
    (output / '.nojekyll').touch()
    payload = dict(schema_version=1, generated_at=iso(now), latest_sample_at=iso(latest),
                   collection_started_at=iso(samples[0].time) if samples else None,
                   diagnostics=diagnostics, windows=windows,
                   boots=dict(known_times=[iso(t) for t in sorted(t for t in boots.values() if t)],
                              unknown_time_count=sum(t is None for t in boots.values())),
                   limitations=['Boots do not establish power loss or outage duration.',
                                'Missing probes are unknown, not failures.',
                                'Reachability uses paired minute buckets, not continuous uptime.',
                                'The website and Bodil share a host; ICMP can be filtered or deprioritized.',
                                'The router does not measure client Wi-Fi quality or throughput.'])
    (output / 'summary.json').write_text(json.dumps(payload, indent=2, allow_nan=False) + '\n')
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
