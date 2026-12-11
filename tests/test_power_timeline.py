"""Router evidence is independent of network success and never implies mains state."""
import csv
import io
import json
from pathlib import Path
import tempfile
import unittest
from test_report import r, row, NOW, BOOT


class PowerTimelineTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / 'network-quality').mkdir()

    def load(self, rows=(), boots='', partial=''):
        text = io.StringIO()
        writer = csv.writer(text, lineterminator='\n')
        writer.writerow(r.HEADER.split(','))
        writer.writerows(rows)
        (self.root / 'network-quality/day.csv').write_text(text.getvalue() + partial)
        (self.root / 'boot-history.log').write_text(boots)
        return r.load(self.root, NOW)

    def timeline(self, rows=(), boots='', partial=''):
        _, boot_map, _, heartbeats = self.load(rows, boots, partial)
        return r.build_power_timeline(heartbeats, boot_map)

    def test_failed_skipped_and_error_probes_are_heartbeats(self):
        rows = [row(result='timeout', received='0', latency=''),
                row(target='bodil.flab.dk', result='probe_error', sent='', received='', latency=''),
                row(probe='https', target='danquah.dk', result='clock_unsynced', latency='')]
        p = self.timeline(rows)
        self.assertEqual(len(p['router_intervals']), 1)
        self.assertEqual(p['router_intervals'][0]['state'], 'router_seen')
        self.assertEqual(p['router_intervals'][0]['evidence'], 'probe_row')

    def test_invalid_measurement_does_not_erase_valid_heartbeat_metadata(self):
        samples, boots, diagnostics, heartbeats = self.load([row(latency='nan')])
        self.assertFalse(samples)
        self.assertEqual(diagnostics['invalid_rows'], 1)
        self.assertEqual(r.build_power_timeline(heartbeats, boots)['router_intervals'][0]['state'], 'router_seen')

    def test_minute_intervals_are_half_open_and_missing_minute_is_unknown(self):
        p = self.timeline([row(), row(time='2026-12-06T11:02:10Z', uptime='220')])
        intervals = p['router_intervals']
        self.assertEqual([i['state'] for i in intervals], ['router_seen', 'unknown', 'router_seen'])
        self.assertEqual(intervals[0]['start_utc'], '2026-12-06T11:00:00Z')
        self.assertEqual(intervals[0]['end_utc'], '2026-12-06T11:01:00Z')
        self.assertEqual(intervals[1]['end_utc'], intervals[2]['start_utc'])
        self.assertEqual(intervals[2]['end_utc'], '2026-12-06T11:03:00Z')

    def test_logged_time_wins_over_later_estimate_in_same_minute(self):
        p = self.timeline([row(uptime='3610'), row(time='', uptime='3640')], f'2026-12-06T10:00:00Z {BOOT}\n')
        self.assertEqual(p['router_intervals'][-1]['evidence'], 'probe_row')
        self.assertEqual(p['latest_heartbeat_at'], '2026-12-06T11:00:10Z')
        self.assertFalse(p['latest_heartbeat_estimated'])

    def test_estimated_time_is_marked(self):
        p = self.timeline([row(time='', uptime='3600')], f'unsynced {BOOT}\n2026-12-06T10:00:00Z {BOOT}\n')
        self.assertEqual(p['router_intervals'][-1]['evidence'], 'estimated_probe_time')
        self.assertEqual(p['latest_heartbeat_at'], '2026-12-06T11:00:00Z')
        self.assertTrue(p['latest_heartbeat_estimated'])
        self.assertFalse(p['restart_markers'])

    def test_undated_rows_are_counted_not_placed_and_duplicates_are_merged(self):
        p = self.timeline([row(time=''), row(time='')], f'unsynced {BOOT}\n')
        self.assertEqual(p['unplaced_heartbeat_count'], 1)
        self.assertIsNone(p['latest_heartbeat_at'])
        self.assertEqual(p['router_intervals'], [])

    def test_partial_final_row_is_not_a_heartbeat(self):
        p = self.timeline([row()], partial=','.join(row(time='2026-12-06T11:01:10Z', uptime='160')))
        self.assertEqual(p['end_utc'], '2026-12-06T11:01:00Z')
        self.assertEqual(p['latest_heartbeat_at'], '2026-12-06T11:00:10Z')

    def test_restart_window_uses_only_preceding_boots_heartbeat(self):
        boots = '2026-12-06T10:00:00Z first\n2026-12-06T11:01:00Z second\n2026-12-06T11:04:00Z third\n'
        p = self.timeline([row(boot='first'), row(time='2026-12-06T11:00:50Z', uptime='150', boot='unrelated'),
                           row(time='2026-12-06T11:02:05Z', uptime='65', boot='second')], boots)
        self.assertEqual(len(p['restart_markers']), 2)
        self.assertEqual(len(p['restart_windows']), 2)
        self.assertEqual(p['restart_windows'][0]['start_utc'], '2026-12-06T11:00:10Z')
        self.assertEqual(p['restart_windows'][0]['end_utc'], '2026-12-06T11:01:00Z')
        self.assertEqual(p['restart_windows'][1]['start_utc'], '2026-12-06T11:02:05Z')
        self.assertEqual(p['restart_windows'][0]['evidence'], 'boot_history')
        self.assertEqual(p['restart_windows'][0]['state'], 'restart_window')
        self.assertNotIn('downtime', p)

    def test_restart_classification_at_two_minutes(self):
        for boot_time, expected in [('11:02:09', 'short_restart'), ('11:02:10', 'suspected_power_outage')]:
            with self.subTest(boot_time=boot_time):
                p = self.timeline([row(boot='first')],
                                  f'2026-12-06T10:00:00Z first\n2026-12-06T{boot_time}Z second\n')
                self.assertEqual(p['restart_windows'][0]['classification'], expected)
                self.assertEqual(p['mains_intervals'][0]['state'], 'unknown')

    def test_service_window_must_cover_missing_minutes_through_boot(self):
        _, boots, _, heartbeats = self.load([row(boot='first')],
                                           '2026-12-06T10:00:00Z first\n2026-12-06T11:03:00Z second\n')
        for start, end, expected in [
            ('11:01:00', '11:03:00', 'planned_interruption'),
            ('11:02:00', '11:04:00', 'suspected_power_outage'),
            ('11:01:00', '11:02:00', 'suspected_power_outage'),
        ]:
            with self.subTest(start=start, end=end):
                p = r.build_power_timeline(heartbeats, boots, [
                    dict(start_utc=f'2026-12-06T{start}Z', end_utc=f'2026-12-06T{end}Z', label='Electrical work')
                ])
                self.assertEqual(p['restart_windows'][0]['classification'], expected)

    def test_estimated_window_endpoint_is_disclosed(self):
        p = self.timeline([row(time='', boot='first', uptime='3610')], '2026-12-06T10:00:00Z first\n2026-12-06T11:01:00Z second\n')
        self.assertEqual(p['restart_windows'][0]['heartbeat_evidence'], 'estimated_probe_time')

    def test_boot_without_preceding_heartbeat_still_has_marker_not_window(self):
        p = self.timeline(boots='2026-12-06T10:00:00Z first\n2026-12-06T11:00:00Z second\n')
        self.assertEqual(len(p['restart_markers']), 1)
        self.assertFalse(p['restart_windows'])
        self.assertEqual(p['router_intervals'][0]['state'], 'unknown')
        self.assertIsNone(p['latest_heartbeat_at'])

    def test_undated_intervening_boot_prevents_bridging_two_dated_boots(self):
        p = self.timeline([row(time='2026-12-06T10:30:10Z', boot='first')],
                          '2026-12-06T10:00:00Z first\nunsynced second\n2026-12-06T11:00:00Z third\n')
        self.assertEqual(len(p['restart_markers']), 1)
        self.assertFalse(p['restart_windows'])

    def test_undated_preceding_boot_can_supply_a_logged_heartbeat(self):
        p = self.timeline([row(time='2026-12-06T10:45:10Z', boot='second')],
                          '2026-12-06T10:00:00Z first\nunsynced second\n2026-12-06T11:00:00Z third\n')
        self.assertEqual(p['restart_windows'][0]['start_utc'], '2026-12-06T10:45:10Z')
        self.assertEqual(p['restart_windows'][0]['end_utc'], '2026-12-06T11:00:00Z')

    def test_delayed_boot_timestamp_places_previously_undated_rows(self):
        rows = [row(time='', uptime='3600')]
        first = self.timeline(rows, f'unsynced {BOOT}\n')
        self.assertEqual(first['unplaced_heartbeat_count'], 1)
        second = self.timeline(rows, f'unsynced {BOOT}\n2026-12-06T10:00:00Z {BOOT}\n')
        self.assertEqual(second['unplaced_heartbeat_count'], 0)
        self.assertEqual(second['router_intervals'][-1]['state'], 'router_seen')
        self.assertFalse(second['restart_markers'])

    def test_no_window_from_heartbeat_after_next_boot(self):
        p = self.timeline([row(time='2026-12-06T11:02:00Z', boot='first')],
                          '2026-12-06T10:00:00Z first\n2026-12-06T11:01:00Z second\n')
        self.assertFalse(p['restart_windows'])

    def test_unknown_initial_boot_is_still_the_baseline(self):
        self.load(boots='unsynced first\n2026-12-06T11:00:00Z second\n')
        payload = r.generate(self.root, self.root/'site', NOW)
        self.assertIsNone(payload['boots']['baseline_at'])
        self.assertEqual(payload['boots']['restart_times'], ['2026-12-06T11:00:00Z'])
        self.assertEqual(payload['windows']['day']['restarts'], 1)

    def test_boot_history_does_not_fill_pre_collection_minutes_green(self):
        p = self.timeline([row()], f'2026-12-02T10:00:00Z {BOOT}\n')
        self.assertEqual(len(p['router_intervals']), 2)
        self.assertEqual(p['router_intervals'][0]['state'], 'unknown')
        self.assertEqual(p['router_intervals'][0]['end_utc'], '2026-12-06T11:00:00Z')
        self.assertEqual(p['router_intervals'][1]['state'], 'router_seen')

    def test_adjacent_same_evidence_minutes_are_compressed(self):
        p = self.timeline([row(), row(time='2026-12-06T11:01:10Z', uptime='160')])
        self.assertEqual(len(p['router_intervals']), 1)
        self.assertEqual(p['router_intervals'][0]['end_utc'], '2026-12-06T11:02:00Z')

    def test_mains_always_unknown_without_monitor_and_never_derived_from_boots(self):
        p = self.timeline([row(result='timeout', received='0', latency='')],
                          f'2026-12-06T10:00:00Z {BOOT}\n2026-12-06T11:01:00Z next\n')
        self.assertFalse(p['mains_monitor_available'])
        self.assertEqual([i['state'] for i in p['mains_intervals']], ['unknown'])
        self.assertEqual(p['mains_intervals'][0]['evidence'], 'no_sample')
        self.assertNotIn('mains_off', json.dumps(p))
        self.assertNotIn(BOOT, json.dumps(p))
        self.assertNotIn('boot_id', json.dumps(p))

    def test_new_build_keeps_latest_heartbeat_instead_of_manufacturing_an_outage(self):
        self.load([row()])
        payload = r.generate(self.root, self.root/'site', NOW)
        p = payload['power_timeline']
        self.assertEqual(p['latest_heartbeat_at'], '2026-12-06T11:00:10Z')
        self.assertEqual(p['end_utc'], '2026-12-06T11:01:00Z')
        self.assertNotIn('mains_off', json.dumps(p))
        self.assertEqual(payload['schema_version'], 3)


if __name__ == '__main__':
    unittest.main()
