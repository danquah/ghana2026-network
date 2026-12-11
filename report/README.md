# Network dashboard

An interactive, client-side historical explorer built from the `telemetry` branch. Inspired by monitoring dashboards rather than a narrative report. The generated page is self-contained: no chart service, web fonts, analytics, backend, or browser network requests.

## Controls

- **Time range:** 24h / 7d / 30d / all apply immediately, as do valid UTC start/end edits (no Apply step). Invalid/incomplete dates show an inline message without changing the last valid selection. The active preset and available-history limitation are explicit: if collection is shorter than a preset, several buttons can legitimately show the same data. Presets end at the latest observation, not wall-clock now. Previous-range and zoom-out buttons support investigation.
- **Main chart:** latency, packet loss, or reachability/success. Toggle individual probes; choose automatic, 1m, 5m, 15m, or 1h aggregation. Automatic aggregation targets about 150 points; a 3,000-bin safety limit applies to explicit intervals on long ranges.
- **Throughput:** separate hourly download and upload plots, each 25% shorter than the main chart. Hover on either plot to see both test results for that UTC hour and Bodil's ping time for the selected minute. Fill joins consecutive successful tests. Gray marks hours with no test result; an amber cross marks a failed test. Red bands on throughput and the main chart mark minutes when neither public probe replied. These bands indicate a possible interruption, not confirmed downtime.
- **Investigation:** hover to show a dotted line at the same UTC minute on all charts. Only the chart under the pointer shows details. Click to pin the minute while scrolling, then click again to release it. On the main chart, drag to zoom or double-click to reset. On the main and throughput charts, use arrow keys to move the line and Enter to pin it. Escape clears it.
- **Overview:** full-history context with a selected-range overlay. Hover within the selected range to inspect; drag to select a range or press Enter to show all history. The overview signal is combined public packet loss.
- **Power & router availability:** a router-heartbeat track and a separate mains track, using the same time range as the network charts. Green is a saved heartbeat minute, dotted green is estimated time, and gray is unknown. Hatched restart windows are overlays, not downtime. Double-click a segment or restart to zoom, or focus it and press Enter or Space. The latest heartbeat time stays visible; mains remains gray until an independent monitor supplies data.
- **Probe history:** worst-state blocks, with missing-coverage stripes. Click a block to focus it.
- **Probe table:** sortable statistics, with probe-name buttons to toggle chart visibility.
- **Events:** filter by network/service/boot/gap, search, paginate, and click a row to inspect the surrounding 15 minutes. Keyboard Enter/Space works too. Boot records are also chart annotations; the restart card links to the full boot history.
- **Shareable investigations:** range, chart metric, and selected probes are stored in the URL fragment. All history remains available without another server request.
- **Analysis:** observations recompute for the selected range. Dated, manually maintained notes in `report/analysis.json` remain available in a collapsed section. Notes are not automatically written by an LLM on the router or on GitHub Actions, and do not silently become current facts as new data arrives.

Routine build cadence and methodology are in the footer, not a banner. Warnings appear only for stale/missing data or excluded measurements. The layout adapts to phones. JavaScript is required for the explorer; `summary.json` also supplies static 24h/7d/all statistics.

## Public access policy

The owner explicitly intends the Pages dashboard/report and its published data to be **publicly accessible**. Anyone who knows or discovers the URL may view, download, and share the performance timeline, aggregate statistics, recorded boot dates, and analysis. This is acceptable by design, not an accidental disclosure or a security issue. Do not add authentication or treat public access to these published measurements as a problem.

The URL is not an access-control mechanism: links can be shared and search engines may index the site. The repository and raw monitoring telemetry do not have to remain private; making them public is an owner choice, not a security problem in itself. Credentials, private keys, and client identifiers must still be excluded from public files. The generated site's choice to omit raw CSV rows and boot identifiers is independent of repository visibility. Documentation edits do not change GitHub's visibility setting.

## Data and metric definitions

Published output is `index.html`, `summary.json`, and `.nojekyll`. It exposes **derived per-minute measurements, aggregate statistics, and boot dates**. No raw CSV rows, boot identifiers, addresses from the logs, client details, deploy keys, or credentials are included. A minute containing only one measurement naturally has the same numeric value as that measurement; the performance timeline is intentionally public, not anonymized beyond removing identifiers.

`summary.json` schema version 3 includes compact history rows with the following columns:

```
UTC minute since epoch, probe index, recorded checks, usable checks,
reachable/OK checks, packets sent, packets received, median latency ms, worst state
```

Probe indices refer to the included probe metadata. State codes are unknown / OK / degraded / no reply. A missing row is not a zero-valued measurement.

The `throughput` array contains `[UTC minute since epoch, direction, result, Mbps]`. A recorded failure has `null` Mbps. There is no speed for a missed or interrupted attempt with no result. This series does not change reachability or heartbeat statistics.

The `power_timeline` object adds run-length-compressed `router_intervals`, `restart_windows` overlays, UTC `restart_markers`, `mains_intervals`, `latest_heartbeat_at` with its estimated-time flag, and an `unplaced_heartbeat_count`. All intervals use inclusive `start_utc`, exclusive `end_utc`, `state`, and `evidence` as defined in [the timeline design](../power-outage-monitoring.md#downstream-data). Windows also identify whether their preceding heartbeat time was estimated. Boot IDs are used only during generation, never exported. There is no independent mains monitor input yet: `mains_monitor_available` is false and all mains intervals are unknown. The renderer recognizes future `mains_on`/`mains_off` evidence but does not infer either from router data.

- **Windows:** end at the latest timestampable router observation or known boot, not the current time. The latest network sample is reported separately. A 24h range contains at most 1,440 UTC minute slots. Presets clip to collection start when there is less history; “All” also includes earlier boot records. Pre-installation time is excluded from coverage and monitoring-gap events. Both data time and build time remain visible.
- **Reachability:** a paired minute requires usable measurements from both public ICMP probes. It is reachable if either target had a reply. This is sampled reachability, not continuous uptime. Multiple checks in one minute retain both their packet totals and their worst observed state; a successful reply is not erased by another failed check.
- **Coverage:** paired public-probe minutes divided by eligible minutes. Missing rows, probe execution errors, and pre-clock-sync HTTPS skips are unknown, not failed. Low coverage is surfaced in the analysis even if sampled reachability is 100%.
- **Packet loss:** total lost packets divided by total sent packets. Partial loss remains reachable and is also counted as degradation. Top-line loss combines both public probes independently of chart visibility. Chart toggles affect the chart, not the top-line metrics or event classifications.
- **Latency:** median/P95 across per-minute medians of recorded probe-average RTT (ICMP) or elapsed request duration (DNS/HTTPS). Not individual-packet quantiles. Request failures with durations are included. Chart latency bins take the median of those minute values; loss bins are weighted by sent packets. Empty/unanswered latency bins break the line.
- **Throughput timing:** for a 2 MB download, measure from first response byte to completion. For a 2 MB upload, measure from connection setup completion to Bodil's receipt confirmation; this includes the confirmation delay. Both estimates are for single HTTPS transfers, not peak line speed.
- **Events:** consecutive same-kind affected UTC minutes become an episode. Both public paths unanswered plus a responding gateway suggests upstream trouble; all three unanswered suggests local-link trouble; a missing gateway leaves the cause unclassified. Neither proves a power cut. A single target failing remains a path issue. DNS/HTTPS failures are separate. A missing-data event means no usable ICMP observations, not internet downtime. Counts are affected sampling minutes, not outage start/end measurements.
- **Probe history:** block color shows the worst observed result, not a failure lasting the whole block. Stripes identify incomplete ping coverage. DNS/HTTPS normally run every five minutes and do not have a one-minute coverage expectation. Bodil and the website share a host; they are not independent providers.
- **Router heartbeat:** any complete CSV row with valid boot/time metadata counts, even when every probe fails, a check is skipped, or network measurement fields cannot be imported. Group into UTC minutes, preferring logged over estimated times in the same minute. No row means unknown, including pre-installation periods. Delayed uploads regenerate those intervals. Green is not continuous uptime or mains availability, and no outage duration is computed.
- **Restart windows:** pair each known restart with the last dated heartbeat of the immediately preceding boot in boot-log order. Less than two minutes from heartbeat to boot is a **Short router restart**; two minutes or more is a **Suspected power outage** unless a service window covers the gap through the boot. The reported times bound the evidence, not the actual power cut. Missing endpoints yield a boot marker only. Windows overlay the router track without changing mains state; `power_timeline.restart_windows[].classification` supplies the event label.
- **Boots:** deduplicate by boot ID before publishing dates. The first recorded boot is the baseline even if undated; only later known-time boots count as observed restarts. Unknown-time boots remain a count, not an invented date. No confirmed mains-outage count or power-off duration is calculated.
- **Clock/data quality:** timestamp unsynced rows only if a matching known boot time allows boot-time-plus-uptime reconstruction. Disclose estimated, unresolvable, invalid, and duplicate rows. Import complete CSV lines only; validate schema, numeric fields, packet counts, results and timestamps. Flag telemetry over two hours behind at build time, and builds over six hours old in the browser.

Sequential probes can cross UTC minute boundaries. This conservatively lowers paired coverage rather than manufacturing an outage. A future collector cycle ID would improve pairing. Client Wi-Fi reception and actual mains power are not measured.

## Plan service windows

Add a window to [`service-windows.json`](service-windows.json) before work starts, or add it later to annotate history:

```json
[
  {
    "start_utc": "2026-12-06T10:00:00Z",
    "end_utc": "2026-12-06T10:30:00Z",
    "label": "Electrical service"
  }
]
```

Use whole UTC minutes. The start is inclusive and the end is exclusive. Labels and times are public. The next dashboard build reads the file; use `--service-windows PATH` to preview a different file locally.

Service windows appear below the power tracks and under **Events → Planned service**. Missing ping minutes inside a window become **Planned service gap** events (`planned_gap` in `summary.json`); minutes outside stay unclassified gaps. A suspected outage becomes a **Planned interruption** if one service window covers the interval from the first missing minute through the boot. Coverage, probe failures, boot records, and mains evidence do not change. The declared windows are exported as `power_timeline.service_windows`.

## Build and tests

Python uses only its standard library; browser code has no dependencies. Node 24 runs client-model tests.

```sh
git fetch origin telemetry
data=$(mktemp -d)
git archive origin/telemetry | tar -x -C "$data"
python3 -m unittest discover -s tests -v
node --test tests/dashboard.test.cjs tests/throughput.test.cjs
python3 report/generate.py --data "$data" --output _site
# Open _site/index.html directly; no server needed.
```

Optional real-Chromium UI regressions (desktop/mobile presets, automatic date filtering, validation, UTC in a non-UTC browser, previous-range navigation, URL restore, and short-history feedback):

```sh
ui_deps=$(mktemp -d)
npm install --prefix "$ui_deps" playwright@1.65.2
"$ui_deps/node_modules/.bin/playwright" install chromium
NODE_PATH="$ui_deps/node_modules" node --test tests/dashboard.browser.cjs
```

Set `CHROMIUM_PATH` to use an existing compatible Chromium executable. Playwright is a test-only dependency; the published dashboard still has none.

Add `--now 2026-12-06T10:00:00Z` for reproducible output. Keep raw telemetry outside the source checkout. `_site/` and `_telemetry/` are ignored. The generator does not switch branches or push data.

## GitHub Pages setup

The Pages site is deliberately public, as authorized in the [public access policy](#public-access-policy). The repository may be public or private at the owner's discretion. GitHub Pages on a private repository requires an eligible paid plan; public repositories can use Pages on GitHub Free.

1. In [Settings → Pages](https://github.com/danquah/ghana2026-network/settings/pages), enable Pages and select **GitHub Actions** as the deployment source.
2. Ensure Actions is enabled and the `github-pages` deployment environment allows unattended deployment from `main`.
3. Run **Actions → Publish network dashboard → Run workflow** on `main`.
4. Configure the custom domain below. The intended canonical URL is **https://status.ghana2026.danquah.dk/**, with no repository-name path. Before custom-domain configuration, the default project URL is `https://danquah.github.io/ghana2026-network/` (an account-level custom domain may affect this). The deployment job's `page_url` is authoritative.

The workflow runs on dashboard-code changes and at **seven minutes past each UTC hour**. This gives the Beryl's hourly upload time to finish. GitHub can delay scheduled runs, which use the default branch and read the latest telemetry available when they run. The Internet data usage panel shows the UTC time through which bytes were counted, separately from the build time. Each build tests Python and JavaScript, generates sanitized output, and uploads only `_site`. Deployment uses GitHub's short-lived Pages/OIDC credentials, not a personal token. No generated-file commits, writes to `telemetry`, or router connections occur. Failed builds leave the previous successful deployment intact.

**Initial setup:** enable Actions-based Pages publication in the repository settings before the first deployment. Editing Pages settings or the custom domain requires Pages write access; manually starting a workflow requires Actions write access. Routine scheduled builds use GitHub's built-in credentials and need no personal credential.

## Custom domain: status.ghana2026.danquah.dk

### GitHub

1. Recommended: in the **danquah account's Settings → Pages**, verify ownership of `status.ghana2026.danquah.dk`. GitHub supplies a TXT record name and value; copy those into DNS and complete verification. Keep the TXT record afterward. This reduces the risk of another GitHub account claiming the hostname. This is an account-level setting, separate from the repository's Pages settings.
2. In [the repository's Settings → Pages](https://github.com/danquah/ghana2026-network/settings/pages), enable the site with **GitHub Actions** as source and set **Custom domain** to `status.ghana2026.danquah.dk` (hostname only, no scheme or path). Save it before pointing DNS at GitHub. The domain setting requires suitable Pages permissions and, if the repository remains private, an eligible GitHub plan.

### DNS

At the authoritative DNS provider, add:

| Type | Name, if editing the `danquah.dk` zone | Target | TTL |
| --- | --- | --- | --- |
| CNAME | `status.ghana2026` | `danquah.github.io.` | 300 seconds or provider default |

If the provider instead manages a delegated `ghana2026.danquah.dk` zone, use `status` as the name. Some providers expect the full hostname `status.ghana2026.danquah.dk`; check the resulting name rather than accidentally appending the zone twice. A trailing dot on the target marks it as absolute; providers that reject it generally accept `danquah.github.io` without the dot.

The target is **`danquah.github.io`**, not a URL, the repository path, or `github.com`. Remove conflicting A/AAAA/CNAME records at this exact hostname only. Do not change the root domain, wildcard records, or unrelated hosts. If using Cloudflare, leave this record **DNS only** (not proxied) for GitHub's DNS checks and certificate provisioning. Do not add a wildcard pointing at GitHub Pages.

### HTTPS and checks

After DNS propagates and a first deployment succeeds:

1. Wait for the repository's Pages DNS check and certificate provisioning to finish; this can take time, sometimes up to 24 hours.
2. Enable **Enforce HTTPS** in the repository's Pages settings once available.
3. Check `https://status.ghana2026.danquah.dk/`, chart interaction, and `/summary.json`. The site uses relative asset/data links, so it needs no repository-prefix rewrite for this hostname.

The custom-domain setting lives in GitHub Pages, not in this workflow's build inputs. With custom Actions deployment, a generated `CNAME` file is not required and is ignored; merely committing one does not configure the domain. No server, router port forwarding, separate hosting, or DNS-provider API credentials are needed.

If retiring or moving the site, remove/repoint the DNS record rather than leaving it aimed at an unclaimed Pages site.

## Router improvements

None is needed to use the current dashboard. See the [throughput pilot](../network-quality-monitoring.md#throughput-pilot) for the optional active tests.

1. **Cycle ID and start/end uptime per probe.** A boot ID plus scheduled tick would pair sequential probes across UTC minute boundaries and expose delayed collection. Continue omitting cycle identifiers from the generated site; version the CSV schema and preserve existing imports.
2. **One-minute router-health heartbeat**, separate from probes: uptime, clock state, actual WAN device, carrier/link, default route presence, RX/TX/error/drop counters, available memory/load, and microSD mount/free-space state. Discover the device with `ubus call network.interface.wan status` after confirming routing roles. No client MACs, SSIDs, external addresses, credentials or packet payloads are needed. Reuse microSD-only writes, locks, fsync, complete-line uploads and strict timeouts. This would add useful WAN/link and router-health series to the dashboard. It still cannot log while off or with broken storage; check write and CPU overhead first.
3. **Independent five-minute HTTPS check** at a different provider, with a tiny known response/status, verified TLS and strict timeout. The current website shares Bodil's server. Optionally add an explicit query to an independent DNS resolver alongside—not instead of—the configured resolver. Skip TLS before clock sync; no bulk speed tests.
4. **Reboot context:** back up and commit the installed boot logger source at the next local session. Mark planned maintenance reboots. Check whether the hardware exposes a reliable reset reason rather than assuming it does. If the MTN router has a documented local API, modem uptime and radio metrics would help, but no endpoint or credentials are assumed.

Before deploying: back up scripts/card, verify BusyBox support, test missing storage and timeouts, validate new and old CSV imports, check uploads, and obtain permission for an annotated restart. Existing collection should continue uninterrupted. Boot history remains the only power evidence.
