# Power outage monitoring

The Beryl records its own boots on its microSD card. A new boot is a sign to investigate, not proof of a power outage. A manual reboot or crash can produce the same record. The log does not show when power failed, how long it was off, or whether the MTN router lost power. To measure outage start and duration, use a UPS that logs mains power events or a power monitor with its own battery.

## Read the history

From the [local network](README.md#beryl-ssh-access):

```sh
ssh -a root@192.168.10.1 'cat /mnt/mmcblk0p1/boot-history.log'
```

Each line contains a UTC boot time and a kernel boot ID. `unsynced` in place of the time means the clock was not ready. If a later line has a UTC time and the same ID, the two lines refer to one boot. If only `unsynced` exists, the boot time is unknown.

The Beryl also pushes `boot-history.log` to the repository's `telemetry` branch each hour. A power cut cannot be logged while the router is off. The next boot and successful upload report the restart, not the start of the outage.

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
