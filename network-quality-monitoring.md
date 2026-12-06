# Network quality monitoring

The Beryl collects network quality data through **10 March 2027 inclusive** (Ghana time is UTC). The service has no automatic stop or deletion date. Keep all records until the final export is checked.

## Probes

| Interval | Target | Record |
| --- | --- | --- |
| 1 minute | MTN gateway `192.168.0.1` | ICMP loss and round-trip time. The Beryl reaches the internet through this gateway on `wan`. |
| 1 minute | Google `8.8.8.8` | ICMP loss and round-trip time. |
| 1 minute | Hetzner `bodil.flab.dk` | ICMP loss and round-trip time to `195.201.171.166`. The collector uses the IP so a DNS failure cannot mask reachability. Update the collector if the server address changes. |
| 5 minutes | `danquah.dk` via the Beryl's configured resolver | DNS result and elapsed time. |
| 5 minutes | `https://danquah.dk/` | HTTPS `HEAD` result, status code, and elapsed time. Certificate checks stay enabled. |

Use three pings per target and time limits on all probes. Bodil also hosts `danquah.dk`, so those two probes do not represent independent providers. Google is the second public path. Source: [Bodil host notes](../../Flab/flab-control/hosts/bodil.md) and [project register](../../Flab/flab-control/projects.md). No server changes or SSH access to Bodil are needed.

## Collector

The enabled OpenWrt service is `/etc/init.d/network-quality`. It starts `/usr/sbin/log-network-quality` at boot. Local copies: [collector](router/log-network-quality) and [init script](router/network-quality.init).

Check the service and the latest UTC rows:

```sh
ssh -a root@192.168.10.1 '
  ubus call service list '\''{"name":"network-quality"}'\''
  tail /mnt/mmcblk0p1/network-quality/$(date -u +%F).csv
'
```

## Save each result

- Start the collector at boot with OpenWrt `procd`. Schedule it by elapsed time so it can run before NTP syncs. Do not allow overlapping runs.
- Append one CSV row and flush it to microSD as soon as each probe finishes. Do not wait for the other probes or for a network upload. Verify that `/dev/mmcblk0p1` is mounted read-write at `/mnt/mmcblk0p1`. If storage is unavailable, report the error and do not use internal flash. A power cut can still lose a write in progress or damage the card.
- Store one file per UTC day under `/mnt/mmcblk0p1/network-quality/`. Before clock sync, store rows in a separate file named by boot ID. Leave the UTC field blank and keep uptime. Use the [boot history](power-outage-monitoring.md) to estimate the UTC time later if that boot obtains a valid timestamp. Do not count TLS failures before clock sync as network failures.
- Import only complete rows. After a restart, discard a partial final row before appending to that file so a cut does not corrupt the next sample.

Use the same header in each file:

```csv
utc,boot_id,uptime_s,probe,target,address,result,sent,received,rtt_avg_ms,duration_ms,http_status
```

Use empty fields for values that do not apply. Distinguish a timeout, a DNS or TLS error, and an HTTP error. An absent row is missing data, not a failed probe.

## Dashboard

The [network dashboard](report/README.md) builds an interactive historical explorer from the `telemetry` branch every four hours using GitHub Actions. It supports custom time ranges, chart zoom and hover inspection, probe selection, latency/loss/success metrics, searchable events, and range-specific analysis. Only derived per-minute measurements, aggregate statistics, and boot dates go to GitHub Pages; raw CSVs and boot identifiers remain on the `telemetry` branch and are not included in the generated site. That branch may be public if the repository is made public. See the dashboard guide for the one-time Pages setup and metric definitions.

## Export and analysis

The Beryl pushes complete rows to the repository's `telemetry` branch at the start of each UTC hour. The branch contains the daily and unsynced CSVs under `network-quality/` and the [boot history](power-outage-monitoring.md) in `boot-history.log`. The upload does not stop or wait for the collector. If GitHub is unreachable, the next scheduled run retries. The microSD files are the source of record.

The [upload script](router/push-monitoring) runs as `/usr/sbin/push-monitoring` from root's crontab. It uses `/mnt/mmcblk0p1/.monitoring-upload` as a Git work tree. Keep the Beryl's write deploy key in `/root/.ssh` and out of Git and microSD. To check the upload:

```sh
ssh -a root@192.168.10.1 'logread -e monitoring-upload'
git fetch origin telemetry
git ls-tree -r --name-only FETCH_HEAD
```

Do not push to `telemetry` from another clone. Export the remaining data after 10 March and check that the files import before you remove anything from the card. For a direct backup:

  ```sh
  ssh -a root@192.168.10.1 'tar -czf - -C /mnt/mmcblk0p1/network-quality .' \
    > "network-quality-$(date -u +%Y%m%dT%H%M%SZ).tar.gz"
  ```

  The newest file in a direct backup can end with a partial row. Keep only complete rows on import.

- Plot failure rate, packet loss, and median and 95th-percentile latency by weekday and hour. Report sample coverage and mark gaps. Compare the two public ping targets and use the boot log to identify restarts during gaps.
- These probes measure the Beryl's connection, not Wi-Fi reception or download speed. Add a capped throughput test only if the logs do not explain slow downloads.
