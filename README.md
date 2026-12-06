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
- [Connection journal report](report/README.md): Responsive reliability dashboard, analysis definitions, four-hourly GitHub Pages publishing, and proposed router improvements.

The private GitHub repository keeps source on `main` and Beryl data on [`telemetry`](https://github.com/danquah/ghana2026-network/tree/telemetry).
