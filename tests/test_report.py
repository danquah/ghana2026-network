"""Synthetic test fixtures only; real router measurements belong on telemetry."""
import csv
from datetime import datetime, timedelta
import importlib.util
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location('report_generator', Path(__file__).parents[1] / 'report/generate.py')
r = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = r
SPEC.loader.exec_module(r)
NOW = r.timestamp('2026-12-06T12:00:00Z')
BOOT = 'private-boot-id-DO-NOT-PUBLISH'


def row(time='2026-12-06T11:00:10Z', probe='icmp', target='8.8.8.8', result='ok', sent='3', received='3', latency='40', uptime='100', boot=BOOT):
    return [time, boot, uptime, probe, target, 'private-address-DO-NOT-PUBLISH', result,
            sent if probe == 'icmp' else '', received if probe == 'icmp' else '',
            latency if probe == 'icmp' else '', latency if probe != 'icmp' else '', '200' if probe == 'https' else '']


class ReportTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / 'network-quality').mkdir()

    def write_rows(self, rows, partial=''):
        text = io.StringIO(newline='')
        writer = csv.writer(text, lineterminator='\n')
        writer.writerow(r.HEADER.split(','))
        writer.writerows(rows)
        (self.root / 'network-quality/2026-12-06.csv').write_text(text.getvalue() + partial)

    def paired(self, time='2026-12-06T11:00:10Z', **kwargs):
        return [row(time, target=k, **kwargs) for k in ('8.8.8.8', 'bodil.flab.dk')]

    def analyze(self):
        samples, boots, _, _ = r.load(self.root, NOW)
        end = samples[-1].time
        start = end.replace(second=0, microsecond=0) + timedelta(minutes=1) - timedelta(days=1)
        return r.build_window(samples, boots, start, end, 'Test')[0]

    def test_partial_loss_is_reachable_but_degraded(self):
        self.write_rows(self.paired(result='loss', received='2'))
        s = self.analyze()
        self.assertEqual(s['reachability'], 100)
        self.assertAlmostEqual(s['loss'], 100/3)
        self.assertEqual(s['impaired_minutes'], 1)
        self.assertEqual(s['incidents'][0]['kind'], 'path')

    def test_single_target_timeout_is_not_internet_outage(self):
        self.write_rows([row(result='timeout', received='0', latency=''), row(target='bodil.flab.dk')])
        s = self.analyze()
        self.assertEqual(s['failed_minutes'], 0)
        self.assertEqual(s['incidents'][0]['kind'], 'path')

    def test_dual_timeout_with_healthy_gateway_is_upstream_candidate(self):
        self.write_rows(self.paired(result='timeout', received='0', latency='') + [row(target='192.168.0.1')])
        s = self.analyze()
        self.assertEqual(s['reachability'], 0)
        self.assertEqual(s['incidents'][0]['kind'], 'upstream')

    def test_gateway_and_public_timeout_is_local_candidate(self):
        self.write_rows(self.paired(result='timeout', received='0', latency='') + [row(target='192.168.0.1', result='timeout', received='0', latency='')])
        self.assertEqual(self.analyze()['incidents'][0]['kind'], 'local')

    def test_dual_timeout_without_gateway_is_unclassified(self):
        self.write_rows(self.paired(result='timeout', received='0', latency=''))
        self.assertEqual(self.analyze()['incidents'][0]['kind'], 'unclassified')

    def test_missing_minute_is_coverage_gap_not_failure(self):
        self.write_rows(self.paired() + self.paired(time='2026-12-06T11:02:10Z', uptime='220'))
        s = self.analyze()
        self.assertEqual(s['eligible_minutes'], 3)
        self.assertEqual(s['paired_minutes'], 2)
        self.assertAlmostEqual(s['coverage'], 200/3)
        self.assertEqual(s['reachability'], 100)
        self.assertEqual(s['incidents'][0]['kind'], 'gap')

    def test_service_window_splits_gap_without_changing_evidence(self):
        self.write_rows(self.paired() + self.paired(time='2026-12-06T11:04:10Z', uptime='340'))
        config = self.root / 'windows.json'
        windows = [dict(start_utc='2026-12-06T11:02:00Z', end_utc='2026-12-06T11:03:00Z', label='Electrical work')]
        config.write_text(json.dumps(windows))
        payload = r.generate(self.root, self.root / 'site', NOW, service_path=config)
        summary = json.loads((self.root / 'site/summary.json').read_text())
        self.assertEqual(summary['power_timeline']['service_windows'], windows)
        self.assertFalse(payload['power_timeline']['mains_monitor_available'])
        day = summary['windows']['day']
        planned = r.minute(r.timestamp(windows[0]['start_utc']))
        self.assertEqual([(e['kind'], e['first_minute'], e['affected_minutes']) for e in day['incidents']],
                         [('gap', planned + 1, 1), ('planned_gap', planned, 1), ('gap', planned - 1, 1)])
        self.assertEqual((day['coverage'], day['reachability'], day['failed_minutes']), (40, 100, 0))

    def test_invalid_service_window_fails_build(self):
        config = self.root / 'windows.json'
        config.write_text(json.dumps([
            dict(start_utc='2026-12-06T11:02:01Z', end_utc='2026-12-06T11:03:00Z', label='Electrical work')
        ]))
        with self.assertRaisesRegex(ValueError, 'UTC minute bounds'):
            r.generate(self.root, self.root / 'site', NOW, service_path=config)

    def test_one_missing_path_does_not_count_as_good_or_failed(self):
        self.write_rows([row()])
        s = self.analyze()
        self.assertIsNone(s['reachability'])
        self.assertEqual(s['coverage'], 0)
        self.assertEqual(s['failed_minutes'], 0)

    def test_unsynced_boot_is_deduplicated_and_sample_time_reconstructed(self):
        (self.root / 'boot-history.log').write_text(f'unsynced {BOOT}\n2026-12-06T10:00:00Z {BOOT}\n')
        self.write_rows([row(time='', uptime='3600')])
        samples, boots, d, _ = r.load(self.root, NOW)
        self.assertEqual(len(boots), 1)
        self.assertEqual(r.iso(samples[0].time), '2026-12-06T11:00:00Z')
        self.assertEqual(d['estimated_rows'], 1)

    def test_unsynced_rows_without_boot_time_are_not_dated(self):
        self.write_rows([row(time='')])
        samples, _, d, _ = r.load(self.root, NOW)
        self.assertFalse(samples)
        self.assertEqual(d['unresolved_rows'], 1)

    def test_partial_row_invalid_numbers_future_and_duplicates(self):
        self.write_rows([row(), row(), row(uptime='101', latency='nan'),
                         row(time='2026-12-07T00:00:00Z', uptime='102'),
                         row(uptime='103', received='5')], partial='2026-12-06T11:01:')
        samples, _, d, _ = r.load(self.root, NOW)
        self.assertEqual(len(samples), 1)
        self.assertEqual(d['invalid_rows'], 3)
        self.assertEqual(d['duplicates'], 1)

    def test_unsynced_tls_skip_is_not_service_failure(self):
        self.write_rows(self.paired() + [row(probe='https', target='danquah.dk', result='clock_unsynced', latency='')])
        s = self.analyze()
        https = s['probes'][-1]
        self.assertEqual(https['valid'], 0)
        self.assertIsNone(https['reachable'])
        self.assertFalse(s['incidents'])

    def test_dns_and_http_errors_are_not_dual_path_outages(self):
        self.write_rows(self.paired() + [row(probe='https', target='danquah.dk', result='http_error', latency='110'),
                                       row(probe='dns', target='danquah.dk', result='dns_error', latency='120')])
        s = self.analyze()
        self.assertEqual({e['kind'] for e in s['incidents']}, {'https', 'dns'})
        self.assertEqual(s['failed_minutes'], 0)

    def test_episodes_group_only_consecutive_minutes_and_same_kind(self):
        rows = self.paired(result='loss', received='2')
        rows += self.paired(time='2026-12-06T11:01:10Z', uptime='160', result='loss', received='2')
        rows += self.paired(time='2026-12-06T11:03:10Z', uptime='280', result='loss', received='2')
        self.write_rows(rows)
        episodes = self.analyze()['incidents']
        self.assertEqual([e['affected_minutes'] for e in episodes if e['kind'] == 'path'], [1, 2])

    def test_first_boot_is_baseline_later_boots_are_restarts(self):
        (self.root / 'boot-history.log').write_text('2026-12-05T13:00:00Z first\nunsynced second\n2026-12-06T10:00:00Z second\n')
        self.write_rows(self.paired())
        self.assertEqual(self.analyze()['restarts'], 1)

    def test_explorer_contains_history_and_no_editorial_report_sections(self):
        self.write_rows(self.paired() + self.paired(time='2026-12-06T11:10:10Z', uptime='700'))
        payload = r.generate(self.root, self.root/'explorer', NOW)
        self.assertEqual(len(payload['history']['points']), 4)
        self.assertEqual(payload['history']['columns'][0], 'minute')
        html = (self.root/'explorer/index.html').read_text()
        for control in ('range-form', 'power-timeline', 'plot', 'overview', 'probe-toggles', 'event-filter', 'event-search'):
            self.assertIn('id="' + control + '"', html)
        self.assertNotIn('FIELD NOTES', html)
        self.assertNotIn('Every check leaves a trace', html)

    def test_throughput_keeps_directions_and_failures_separate(self):
        self.write_rows(self.paired())
        path = self.root / 'network-quality/throughput-2026-12-06.csv'
        path.write_text(
            'utc,direction,result,bytes,duration_ms\n'
            '2026-12-06T09:10:00Z,,started,,\n'
            '2026-12-06T09:10:00Z,down,ok,2000000,500\n'
            '2026-12-06T09:10:00Z,up,ok,2000000,4000\n'
            '2026-12-06T10:10:00Z,down,timeout,1340,20000\n'
            '2026-12-06T10:10:00Z,up,ok,2000000,nan\n'
            '2026-12-06T11:10:00Z,up,ok,2000000,2000'
        )
        payload = r.generate(self.root, self.root / 'explorer', NOW)
        first = r.minute(r.timestamp('2026-12-06T09:10:00Z'))
        self.assertEqual(payload['throughput'], [
            [first, 'down', 'ok', 32],
            [first, 'up', 'ok', 4],
            [first + 60, 'down', 'timeout', None],
        ])
        self.assertEqual(payload['diagnostics']['invalid_rows'], 0)

    def test_device_hours_cross_midnight_but_not_resets_or_gaps(self):
        net = self.root / 'network-quality'
        for hour, epoch, count, rows in [
            ('05T23', 'a', 10, '1,200,10\n2,500,80\n'),
            ('06T00', 'a', 60, '1,230,20\n2,10,0\n3,500,40\n'),
            ('06T01', 'b', 90, '1,250,50\n'),
            ('06T03', 'b', 110, '1,300,60\n'),
        ]:
            (net / f'devices-2026-12-{hour}.csv').write_text(
                f'{epoch * 36},{count},10\n{rows}private-name,30,10\n')
        payload = r.generate(self.root, self.root / 'site', NOW)
        start = r.minute(r.timestamp('2026-12-05T23:00:00Z'))
        self.assertEqual(payload['device_hours'], [[start, 50, [[1, 30, 10]]]])

    def test_daily_usage_excludes_counter_resets_and_missing_intervals(self):
        epoch = '00000000-0000-0000-0000-000000000001'
        new_epoch = '00000000-0000-0000-0000-000000000002'
        net = self.root / 'network-quality'
        header = 'utc,epoch,download_bytes,upload_bytes\n'
        (net / 'usage-2026-12-05.csv').write_text(
            header + f'2026-12-05T23:55:00Z,{epoch},900,200\n')
        (net / 'usage-2026-12-06.csv').write_text(
            header + f'2026-12-06T00:00:00Z,{epoch},1000,220\n'
            f'2026-12-06T00:05:00Z,{epoch},1200,260\n'
            f'2026-12-06T00:10:00Z,{new_epoch},2000,400\n'
            f'2026-12-06T00:20:00Z,{new_epoch},3000,600\n'
            f'2026-12-06T00:25:00Z,{new_epoch},1,2\n'
            f'2026-12-06T00:30:00Z,{new_epoch},51,12\n'
            f'2026-12-06T00:35:00Z,{new_epoch},1000,900')
        payload = r.generate(self.root, self.root / 'site', NOW)
        day = r.minute(r.timestamp('2026-12-06T00:00:00Z')) // 1440
        self.assertEqual(payload['internet_usage'], [[day - 1, 100, 20, 5], [day, 250, 50, 10]])
        self.assertEqual(payload['internet_usage_through'], '2026-12-06T00:30:00Z')
        self.assertEqual(payload['diagnostics']['invalid_rows'], 0)

    def test_history_aggregates_multiple_checks_per_minute(self):
        self.write_rows([row(), row(time='2026-12-06T11:00:40Z', uptime='130', result='loss', received='2', latency='80')])
        samples, _, _, _ = r.load(self.root, NOW)
        points = r.build_history(samples)['points']
        self.assertEqual(len(points), 1)
        self.assertEqual(points[0][2:], [2, 2, 2, 6, 5, 60, 2])

    def test_mixed_results_in_one_minute_do_not_invent_full_outage(self):
        self.write_rows(self.paired() + [row(time='2026-12-06T11:00:40Z', uptime='130', result='timeout', received='0', latency='')])
        summary = self.analyze()
        self.assertEqual(summary['reachability'], 100)
        self.assertEqual(summary['impaired_minutes'], 1)
        self.assertEqual(summary['failed_minutes'], 0)

    def test_exact_24_hour_window_has_1440_minute_slots(self):
        self.write_rows(self.paired(time='2026-12-05T11:00:10Z', uptime='1') + self.paired(uptime='86401'))
        s = self.analyze()
        self.assertEqual(s['rows'], 2)
        self.assertEqual(s['eligible_minutes'], 1440)

    def test_percentiles_interpolate(self):
        self.assertEqual(r.percentile([10, 20], .5), 15)
        self.assertEqual(r.percentile([10, 20], .95), 19.5)
        self.assertIsNone(r.percentile([], .95))

    def test_empty_data_builds_with_unknown_not_zero_or_nan(self):
        payload = r.generate(self.root, self.root/'site', NOW)
        self.assertIsNone(payload['windows']['day']['reachability'])
        self.assertEqual(payload['windows']['day']['eligible_minutes'], 0)
        self.assertIn('No timestamped', (self.root/'site/index.html').read_text())
        json.loads((self.root/'site/summary.json').read_text())

    def test_window_excludes_older_data(self):
        self.write_rows(self.paired(time='2026-12-04T11:00:10Z', uptime='1') + self.paired(uptime='172801'))
        s = self.analyze()
        self.assertEqual(s['rows'], 2)
        # The report deliberately keeps the 24h eligibility interval, including its blind gap.
        self.assertEqual(s['eligible_minutes'], 1440)
        self.assertLess(s['coverage'], 1)

    def test_publish_only_sanitized_artifacts_and_stale_warning(self):
        self.write_rows(self.paired())
        (self.root / 'boot-history.log').write_text(f'2026-12-06T10:00:00Z {BOOT}\n')
        r.generate(self.root, self.root/'site', NOW + timedelta(hours=5))
        output = self.root / 'site'
        self.assertEqual({p.name for p in output.iterdir()}, {'index.html', 'summary.json', '.nojekyll'})
        for p in output.iterdir():
            text = p.read_text()
            self.assertNotIn(BOOT, text)
            self.assertNotIn('private-address-DO-NOT-PUBLISH', text)
            self.assertNotIn('{{', text)
            self.assertNotIn('NaN', text)
        self.assertIn('Telemetry was more than two hours behind', (output/'index.html').read_text())
        payload = json.loads((output/'summary.json').read_text())
        self.assertGreater((r.timestamp(payload['generated_at']) - r.timestamp(payload['latest_sample_at'])).total_seconds(), 7200)


if __name__ == '__main__':
    unittest.main()
