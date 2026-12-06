# Connection journal

A static, self-contained report generated from the private `telemetry` branch. No Python packages, chart CDNs, web fonts, analytics, server, or router changes are required. The published output is only `index.html`, `summary.json`, and `.nojekyll`; it contains aggregates and boot dates, **not raw samples, boot IDs, client information, or deploy keys**.

## Design

A calm, dark field journal rather than a green/red uptime scoreboard:

1. Reachability, public packet loss, observed restarts, and paired sample coverage.
2. A five-lane check timeline. Color shows the worst observed result in each bin, not its duration; stripes flag incomplete ping coverage.
3. Google and Bodil latency trends, plus median and P95 for every probe.
4. Consecutive affected sampling minutes grouped into evidence-led episodes.
5. A full-history boot panel, explicitly separated from confirmed power outages.

Last 24h / 7 days / all-records tabs work locally with JavaScript. The default 24h view and all explanatory text work without it. The layout supports phones, keyboard-operated tabs, reduced dependencies, and print. Tooltips supplement—not replace—visible explanations. An aggregate JSON download includes all detected episodes, not just the six most recent shown in each view.

## Analysis contract

- Windows end at the latest timestamped sample. Each 24h/7d window covers at most 1,440/10,080 UTC minute buckets. The page shows the exact last-sample and build times. Data over two hours old **at build time** is flagged; a published build older than six hours gets an additional warning in the browser. The report never pretends to be live.
- Coverage starts at the first network measurement, not the earliest boot. Time before installation is excluded. A short dataset cannot establish weekday/hour patterns or a long-term SLA.
- Internet reachability requires usable measurements from **both** public ping targets in the same UTC minute. A paired minute is reachable if either target receives at least one reply. This is sampled reachability, not continuous uptime. `probe_error`, missing rows, and unsynced HTTPS skips are unknown, not failures.
- Packet loss is weighted by actual packets sent, not by an average of percentages. Partial loss remains reachable and is also surfaced as degradation.
- Both public targets unanswered + responsive gateway: possible upstream interruption. All three unanswered: possible local-link interruption. Missing gateway evidence: unclassified. Neither establishes the failure's exact cause. A single target failing is a path/target issue, not a whole-internet outage.
- DNS and HTTPS failures are separate service episodes. Bodil and `danquah.dk` share a host and are not independent providers. ICMP may be filtered or deprioritized.
- Consecutive affected UTC minutes of the same kind form an episode. A one-minute timestamp is a sampling bucket, **not an outage start/end measurement**. Gaps with no usable ICMP samples form monitoring-gap episodes. Partial coverage is shown separately.
- Latency is the median/P95 of recorded probe-average RTTs (ICMP), or elapsed request durations (DNS/HTTPS), not individual-packet quantiles. The trend chart uses time-bin medians; missing/unanswered bins break the line. Successful replies from partially lossy ping probes are included. Failed DNS/HTTPS attempts with a recorded duration are included in those duration statistics.
- Boots are deduplicated by ID; `unsynced` plus a dated record is one boot. The first dated boot is treated as a baseline, later dated boots as observed restarts. Unknown-time boots remain visible as a count but are not assigned to a window. No power outage duration or confirmed mains outage count is calculated.
- Unsynced network rows are dated only when a matching boot ID has a known boot time, using boot time + monotonic uptime, and are explicitly counted as estimated. Unresolvable rows are excluded and disclosed. CSV headers, numeric fields, packet counts, results, timestamps, duplicates, and complete final lines are checked. Invalid-row counts are visible.

Minute alignment is deliberately conservative, but sequential probes around a UTC minute boundary can land in different buckets. Poor alignment lowers paired coverage rather than manufacturing a network outage. A future collector cycle ID would improve this (see below).

## Local build

Keep raw telemetry outside the source checkout. This does not switch branches or write to `telemetry`:

```sh
git fetch origin telemetry
data=$(mktemp -d)
git archive origin/telemetry | tar -x -C "$data"
python3 -m unittest discover -s tests -v
python3 report/generate.py --data "$data" --output _site
# Open _site/index.html directly; no server needed.
```

For reproducible output, add `--now 2026-12-06T10:00:00Z`. Don't check `_site` or the raw data into `main`.

## GitHub Pages: one-time setup

The repository is private. **The generated Pages site can be public even though the source repository is private.** Publication intentionally exposes aggregate reliability metrics and recorded boot timestamps. Do not copy raw data into the Pages artifact. GitHub Pages for private repositories requires a compatible GitHub plan; public availability and private-site access controls depend on that plan.

1. In [Settings → Pages](https://github.com/danquah/ghana2026-network/settings/pages), set **Build and deployment → Source → GitHub Actions**. Enable Pages first if prompted. If the plan does not support Pages on this private repository, use an eligible plan or a separate public, aggregate-only publishing repository; do **not** make this telemetry repository public as a workaround.
2. Confirm Actions is enabled, and that the `github-pages` deployment environment allows `main` (with no required approval if fully unattended publication is wanted).
3. Open **Actions → Publish connection journal → Run workflow** on `main`.
4. The intended URL is **https://danquah.github.io/ghana2026-network/**. The deployment job's `page_url` is authoritative, particularly if account-level custom domains are configured.

The workflow also runs on report-code changes and at **00:17, 04:17, 08:17, 12:17, 16:17, and 20:17 UTC**. The 17-minute offset leaves time for the hourly router upload and avoids minute-zero scheduling congestion. GitHub schedules are best-effort, not a clockwork SLA. Scheduled runs execute from the default branch. For public repositories, GitHub can disable schedules after 60 days of inactivity; check Actions if moving publication to a public repo.

Each build checks out fresh `main` source and fresh `telemetry`, runs synthetic tests, generates sanitized output, and uploads only `_site`. Deployment uses GitHub's short-lived Pages/OIDC credentials. No personal token or new router secret is required for routine builds. Builds never commit generated files, never push to `telemetry`, and never connect to the router. A failed build leaves the last successful site intact. Review the build timestamp if publication stops.

## Router improvements, in priority order

The current collector is enough for the first report. No live router changes are required to publish it. The router was not reachable from the report development environment, so none of these changes has been installed or asserted to work on its firmware.

1. **Add a cycle ID and probe start time.** Use boot ID + monotonic scheduled tick as a private cycle ID, and record probe start/end uptime. This pairs sequential pings reliably across minute boundaries and shows collector delays. Keep boot IDs out of the public output. Version the CSV schema; retain support for existing files.
2. **Persist a small router-health heartbeat every minute**, separate from network probes. Include boot ID, uptime, clock-synced state, resolved WAN device, carrier/link state, presence of a default route, RX/TX/error/drop counters, available memory, load, and microSD mount/free-space state. Use `ubus call network.interface.wan status` to discover the actual device rather than guessing `eth0`; first confirm operating mode and routing roles. No client MACs, SSIDs, external IPs, credentials, or packet payloads are needed. Reuse the existing microSD-only, complete-row, fsync, locking, and upload safeguards. A heartbeat while public probes fail helps distinguish router-alive/uplink-down from a missing collector. It still cannot record while the router is off or storage is broken. Measure write/CPU overhead before deployment.
3. **Add one independent five-minute HTTPS check** returning a small known response (for example a well-defined HTTP 204 endpoint at another provider), with TLS verification, no body download, explicit status expectations, and strict timeouts. The current sole HTTPS target shares Bodil's server; a second provider makes service-vs-connection failures easier to separate. Also optionally record an explicit query to an independent DNS resolver alongside—not instead of—the configured resolver. Count pre-sync TLS checks as skipped. This adds only hundreds of small requests per day, not speed tests or bulk downloads.
4. **Preserve reboot context.** Copy the installed boot logger and its init script into this repository at the next local session; their source currently lives only on the router/session record. Record an explicit planned-reboot marker before maintenance. Check whether this hardware/firmware exposes a reliable reset reason, but do not assume one exists. If supported by the MTN router's documented local API, modem uptime and radio signal metrics would help distinguish modem restarts and weak cellular service; don't scrape credentials or invent an endpoint.

Before deploying enhancements: back up the card and scripts, test the BusyBox commands on OpenWrt, verify missing-card behavior and timeouts, validate new and old CSV imports, check hourly upload preservation, and perform a **planned**, annotated restart only with permission. Keep the current collection uninterrupted while evaluating changes.

For now, boot history remains our only power evidence. More local software cannot turn it into a mains-power measurement, and the report deliberately does not pretend otherwise.
