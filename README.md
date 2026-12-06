# Local network

| Device | Role | Local address |
| --- | --- | --- |
| MTN mobile router | Internet gateway | `192.168.0.1` |
| GL.iNet Beryl (GL-MT1300) | Local Wi-Fi access point | `192.168.10.1` |

The Beryl provides Wi-Fi. The MTN router provides internet access. The Beryl's operating mode, uplink settings, and DHCP/NAT roles are not confirmed.

## MTN router login

Open `192.168.0.1` in a browser. Use the router's local credentials.

## Beryl SSH access

From the Beryl Wi-Fi or LAN, use the Mac's 1Password SSH agent:

```sh
ssh -a root@192.168.10.1
```

Approve the key request in 1Password if prompted. The private key stays in 1Password. `-a` disables agent forwarding to the Beryl. Keep SSH on the local network.

The 4 December 2026 session set `User root` for `Host 192.168.10.1` in the Mac's `~/.ssh/config` and verified key login. The Beryl reported OpenWrt `22.03.4`. To check the running version, use `ubus call system board` on the Beryl.

## Monitoring

- [Power outage monitoring](power-outage-monitoring.md): Boot history, checks, and limits.
- [Network quality monitoring](network-quality-monitoring.md): Beryl collector, microSD storage, and CSV export.
- [Network dashboard](report/README.md): Interactive historical explorer, analysis definitions, four-hourly GitHub Pages publishing, and proposed router improvements.

The GitHub repository keeps source on `main` and Beryl data on [`telemetry`](https://github.com/danquah/ghana2026-network/tree/telemetry).

## Public dashboard

The intended site is **https://status.ghana2026.danquah.dk/**. Pages publication uses GitHub Actions; the custom hostname also requires DNS and HTTPS setup as described below.

The GitHub Pages dashboard/report is **deliberately public**. Anyone who knows or discovers the URL may view, download, and share the published performance history, statistics, boot dates, and analysis. This is explicitly acceptable, not an accidental exposure or a security issue. No sign-in or access restriction is required; the URL is not a secret, and the site may be indexed by search engines.

There is no requirement for the repository or raw monitoring telemetry to remain private; repository visibility is an owner choice. Credentials, private keys, and client identifiers must still be excluded from public files. The generated dashboard deliberately omits raw CSV rows and boot identifiers, regardless of repository visibility. Changing this documentation does not change GitHub's visibility setting. See [Pages and custom-domain setup](report/README.md#custom-domain-statusghana2026danquahdk).
