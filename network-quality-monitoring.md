# Network quality monitoring

The Beryl collects network quality data through **10 March 2027 inclusive** (Ghana time is UTC). The service has no automatic stop or deletion date. Keep all records until the final export is checked.

## Probes

| Interval  | Target                                           | Record                                                                                                                                                                       |
| --------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1 minute  | MTN gateway `192.168.0.1`                        | ICMP loss and round-trip time. The Beryl reaches the internet through this gateway on `wan`.                                                                                 |
| 1 minute  | Google `8.8.8.8`                                 | ICMP loss and round-trip time.                                                                                                                                               |
| 1 minute  | Hetzner `bodil.flab.dk`                          | ICMP loss and round-trip time to `195.201.171.166`. The collector uses the IP so a DNS failure cannot mask reachability. Update the collector if the server address changes. |
| 5 minutes | `danquah.dk` via the Beryl's configured resolver | DNS result and elapsed time.                                                                                                                                                 |
| 5 minutes | `https://danquah.dk/`                            | HTTPS `HEAD` result, status code, and elapsed time. Certificate checks stay enabled.                                                                                         |

Use three pings per target and time limits on all probes. Bodil also hosts `danquah.dk`, so those two probes do not represent independent providers. Google is the second public path. These probes need no server changes.

## Mobile data cost

The MTN bundle costs GHS 838 for 576.75 GB (about GHS 1.45 per GB).

### MTN balance snapshots

| Date (2026) | Main balance (GB) | Bonus balance (GB) | Bonus valid until |
| ----------- | ----------------: | -----------------: | ----------------- |
| 26 Nov      | 957.92            | 288.38             | 10 Dec 2026       |
| 2 Dec       | 957.92            | 153.51             | 10 Dec 2026       |
| 9 Dec       | 957.92            | 43.96              | 10 Dec 2026       |
| 15 Dec      | 911.24            | Not shown          | —                 |
| 29 Dec      | 751.6             | Not shown          | —                 |

The bonus balance fell by 134.87 GB from 26 Nov to 2 Dec, then by 109.55 GB from 2 to 9 Dec. The main balance did not change during these intervals.

From 9 to 15 Dec, the main balance fell by 46.68 GB. We do not know how much of the 43.96 GB bonus was used before it expired on 10 Dec. The chart excludes this interval. Use later readings to estimate usage for these six days.

From 15 to 29 Dec, the balance fell by 159.64 GB. We used no data while away, from about 09:00 UTC on 17 Dec until we switched the router on at 14:27 UTC on 21 Dec. This absence started before the recorded router service window. Excluding these 4 days, 5 hours and 27 minutes gives about 9.77 days at home, or **16.3 GB/day**.

At 16.3 GB/day, the 751.6 GB left on 29 Dec should last about 46 days at home. If we use no data during the planned trips on 14–18 Jan and 5–9 Feb 2027 (four days each), the balance should last until about **21 Feb 2027**.

### Estimated daily usage

```mermaid
xychart-beta
    x-axis ["26 Nov–2 Dec", "2–9 Dec", "15–29 Dec"]
    y-axis "GB/day" 0 --> 30
    bar [22.5, 15.7, 16.3]
```

Each bar divides the balance drop by the days between snapshots, less any time away with no data use. It is not a daily reading. Omit intervals where a top-up or bonus expiry hides how much data was used.

## Throughput pilot

At `:10` UTC each hour, the Beryl downloads **2 MB** from Bodil, waits three seconds, then uploads **2 MB**. Each transfer has a 20-second timeout. There are no retries or catch-up tests. The probe stops after **8 March 2027 UTC**. The existing checks and their schedule are unchanged.
At less than about 0.8 Mbps, a 2 MB transfer cannot finish within 20 seconds. A timeout is not a speed measurement.

The payload budget is **96 MB/day**, or **2.016 GB (GHS 2.93)** for a three-week pilot, before overhead. At 90 days it is **8.64 GB (GHS 12.55)** before overhead. These are estimates at the paid bundle rate, not carrier billing caps.

### Review after three weeks

**Review on 30 December 2026**, three weeks after the first pair. Compare download and upload by UTC hour, split by weekday/weekend. Count complete, timed-out, failed and missing tests separately. Compare low speeds with the latency/loss charts and known slow periods. Keep hourly tests if they show repeatable slow periods that the old probes missed. Use fewer tests if only broad patterns matter; turn off the cron entry if the results do not add useful evidence.

### Enable and verify

1. On Bodil, copy [the Compose file](server/compose.yml) and [the endpoint](server/throughput.mjs) into a private `network-throughput` directory. Set `THROUGHPUT_TOKEN` to 32 random bytes in hex in its `.env` file (mode `0600`). Run `docker compose up -d` there. Traefik serves only the two test paths on `https://danquah.dk`, with a 2 MB request limit. The container publishes no host port.
2. On the Beryl, verify UTC cron time, working HTTPS validation, and read-write microSD. Install [the probe](router/log-throughput) as executable `/usr/sbin/log-throughput`. Put `Authorization: Bearer ` followed by the same token in `/root/.throughput-headers` (mode `0600`). Do not commit either credential file.
3. Verify one pair with the command below, adding `--now`. It counts against the same UTC hourly limit. Then add this line to root's crontab without replacing the existing entries:

   ```cron
   10 * * * * /usr/sbin/log-throughput https://danquah.dk/network-throughput /root/.throughput-headers
   ```

4. Check `logread -e network-throughput` and the current `throughput-YYYY-MM-DD.csv` after the first slot. Confirm both directions reach the dashboard after the next hourly export and Pages build. To pause, remove only the new cron entry.

The probe reserves the hourly slot on microSD before sending data. A restart in that hour cannot repeat the test. Each finished direction is saved separately to `network-quality/throughput-YYYY-MM-DD.csv`; the existing upload includes it. A missing result is not a timeout.

## Beryl internet usage

All client devices use the Beryl's Wi-Fi. No client connects directly to the MTN router. The Beryl counts IPv4 and IPv6 packets it accepts through the `wan` device, including its own internet traffic and the active tests. Local network transfers, MTN gateway traffic on `192.168.0.0/24`, link-local and multicast traffic are excluded. These IP byte counts can differ from MTN's billing totals.

[The counter service](router/internet-usage.init) loads an independent `inet internet_usage` nftables table. It does not change firewall decisions. Keep software and hardware flow offload disabled while measuring, and update the exclusions if the WAN link or local uplink prefixes change.

Install the service as `/etc/init.d/internet-usage` and [the sampler](router/log-internet-usage) as `/usr/sbin/log-internet-usage`, both executable. Start and enable the service, then add this line to root's crontab:

```cron
*/5 * * * * /usr/sbin/log-internet-usage
```

Samples go to `network-quality/usage-YYYY-MM-DD.csv` on microSD and use the existing hourly upload. The dashboard shows download, upload, total and measured minutes by UTC day. It does not estimate missing intervals or traffic lost across a counter reset. MTN snapshots remain the billing reference.

### Device rankings

Install [device-snapshot](router/device-snapshot) as `/usr/sbin/device-snapshot` (executable). The WAN sampler saves a device reading at each UTC hour. Schedule the hourly upload at `:01` so it includes the reading. Each `devices-YYYY-MM-DDTHH.csv` starts with the WAN epoch, download and upload bytes. Other rows contain the device number, download and upload bytes.

Keep `/mnt/mmcblk0p1/device-aliases.json` private. The array position is the device number, starting at 1. Edit names only. A new MAC address gets a new number. Do not reorder or delete entries.

Select a UTC day or compare complete hours in the selected range. Shares use the sum of device bytes. The WAN total covers the same hours. Router traffic, VPN overhead and differences in what the counters measure can cause a difference. The dashboard skips missing hours, WAN resets and decreasing device counters. It cannot recover traffic before the first reading.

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

The ICMP, DNS, and HTTPS checks use this header:

```csv
utc,boot_id,uptime_s,probe,target,address,result,sent,received,rtt_avg_ms,duration_ms,http_status
```

Use empty fields for values that do not apply. Distinguish a timeout, a DNS or TLS error, and an HTTP error. An absent row is missing data, not a failed probe.

## Dashboard

The [network dashboard](report/README.md) builds an interactive historical explorer from the `telemetry` branch. GitHub Actions is scheduled for seven minutes past each UTC hour, after the Beryl upload. The usage panel shows the latest published usage time. The dashboard supports custom time ranges, chart zoom and hover inspection, probe selection, latency/loss/success metrics, searchable events, and range-specific analysis. Only derived measurements, aggregate statistics, and boot dates go to GitHub Pages; raw CSVs and boot identifiers remain on the `telemetry` branch. That branch may be public if the repository is made public. See the dashboard guide for Pages setup and metric definitions.

## Export and analysis

The Beryl pushes complete rows to the repository's `telemetry` branch at `:01` each UTC hour. The branch contains the daily, hourly and unsynced CSVs under `network-quality/` and the [boot history](power-outage-monitoring.md) in `boot-history.log`. The upload does not stop or wait for the collector. If GitHub is unreachable, the next scheduled run retries. The microSD files are the source of record.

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
- The active tests measure the router's path to Bodil, not client Wi-Fi or peak line speed.
