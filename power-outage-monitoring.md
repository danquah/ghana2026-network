# Power outage monitoring

The Beryl records its own boots on its microSD card. A new boot is a sign to investigate, not proof of a power outage. A manual reboot or crash can produce the same record. The log does not show when power failed, how long it was off, or whether the MTN router lost power. To measure outage start and duration, use a UPS that logs mains power events or a power monitor with its own battery.

## Read the history

From the [local network](README.md#beryl-ssh-access):

```sh
ssh -a root@192.168.10.1 'cat /mnt/mmcblk0p1/boot-history.log'
```

Each line contains a UTC boot time and a kernel boot ID. `unsynced` in place of the time means the clock was not ready. If a later line has a UTC time and the same ID, the two lines refer to one boot. If only `unsynced` exists, the boot time is unknown.

The Beryl also pushes `boot-history.log` to the repository's `telemetry` branch each hour. A power cut cannot be logged while the router is off. The next boot and successful upload report the restart, not the start of the outage.

## Timeline design

Start with a router timeline. The [network collector](network-quality-monitoring.md) already saves probe rows to microSD about once a minute, even when all probes fail. A complete row is a [router heartbeat](GLOSSARY.md#language). Reuse these rows and keep the hourly upload. A separate flush every minute would add 1,440 flushes per day without improving the first timeline.

Build the timeline from the `network-quality/` CSV files and `boot-history.log` on `telemetry`:

1. Use each complete row's `utc`, `boot_id`, and `uptime_s`. If `utc` is blank, estimate it from the dated boot with the same ID plus uptime. Mark estimates. If no dated boot exists, count the sample but do not place it on the timeline.
2. Group rows into one-minute UTC intervals. Mark an interval green if it has at least one heartbeat, regardless of the probe result. Prefer a logged time over an estimate in the same minute. Mark intervals with no heartbeat gray. Recalculate them when delayed uploads arrive.
3. Place a restart marker at each known boot after the initial boot. Shade the interval from the last heartbeat of the preceding boot to the new boot. Label intervals shorter than two minutes **Short router restart**. Label longer intervals, including exactly two minutes, **Suspected power outage**. A declared service window that covers the gap through the boot makes it a **Planned interruption** instead. None of these labels confirms mains loss or measures downtime.

### Downstream data

Export intervals with `start_utc` (inclusive), `end_utc` (exclusive), `state`, and `evidence`. Use ISO 8601 UTC times. Do not export boot IDs.

| State | Evidence | Display |
| --- | --- | --- |
| `router_seen` | `probe_row` or `estimated_probe_time` | Green on the router track. A heartbeat was recorded; it does not prove the router ran for the full minute. |
| `unknown` | `no_sample` | Gray. Missing data may be a logging failure, delayed upload, or downtime. |
| `restart_window` | `boot_history` | Overlay on the router track, not a power state. |
| `mains_on`, `mains_off` | `mains_monitor` | Green or red on a separate mains track. |

Keep restart markers without a window as UTC point events. Show the latest heartbeat time so a stale upload does not look like a current outage.

The [dashboard](report/README.md#controls) implements this design in **Power & router availability**. Both tracks follow the shared date range and chart zoom; click or keyboard-activate a segment or restart to inspect it. Dotted green distinguishes estimated heartbeat times. The latest heartbeat timestamp is always shown. `summary.json` schema version 3 exports the intervals and point markers in `power_timeline`, without boot IDs. Adjacent minute intervals with the same state and evidence are compressed; this does not change their one-minute evidence semantics. The timeline ends at the latest timestampable observation or known boot, not at the current clock time, so upload lag is not manufactured into a current outage.

There is no mains monitor data source configured. The separate mains track therefore stays gray; support for actual mains events requires a documented monitor format and importer, not interpretation of router restarts.

For a true red/green mains timeline, use a battery-backed monitor or UPS that records both mains loss and restoration during a cut. Build the mains intervals from those events and use gray where the monitor has no coverage. A router restart alone never makes an interval red.

## Check the logger

```sh
ssh -a root@192.168.10.1 '
  /etc/init.d/boot-history enabled && readlink /etc/rc.d/S99boot-history
  grep " /mnt/mmcblk0p1 " /proc/mounts
  ls -l /var/state/dnsmasqsec
  cat /proc/sys/kernel/random/boot_id
'
```

- The expected startup link target is `../init.d/boot-history`. The service starts `/usr/sbin/log-boot-history` through `procd`.
- The log requires `/dev/mmcblk0p1` (FAT32) mounted read-write at `/mnt/mmcblk0p1`. The logger waits for the card and does not write to internal storage if the card is absent.
- `/var/state/dnsmasqsec` is the firmware's clock sync marker. If it is missing, check NTP and upstream internet access. The logger checks again every 15 seconds until it can save a UTC time from `/proc/stat` (`btime`).
- Compare the current boot ID with the second field in the log. A lock prevents concurrent writes. A run does not add a second UTC line for the same ID.

Before a firmware update or reset, copy the log, `/etc/init.d/boot-history`, and `/usr/sbin/log-boot-history` off the router. Afterward, check the startup link and storage before relying on the log again.

## Installation record

On 4 December 2026, the normal system log was in RAM, `wtmp` was empty, and no persistent or remote system log was configured. No earlier boot records were found. The new service saved the active boot time, `2026-12-02T22:39:51Z`, to microSD. A rerun did not add a duplicate. The router was not rebooted to test startup.

The boot-history script source is not yet checked into this repository. Retrieve `/etc/init.d/boot-history` and `/usr/sbin/log-boot-history` from the Beryl before modifying or reinstalling the logger.
