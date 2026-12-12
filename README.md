# Home Watch

Is the internet getting out, and if not, where does it break? Home Watch is the network monitor for the
[Sovereign Home](https://sovereignhome.org) suite. It runs all the time on a wired home server and probes each
layer of the path:

- the LAN gateway;
- the ISP's first hop;
- several public anycast providers;
- DNS;
- the web.

Anyone on the LAN or the tailnet can open one fast page and see a live verdict, latency history and incidents.
It works even while the WAN is down. The operator gets CSV and PDF reports to send their ISP.

**WAN load (optional):** [Set up router counters](docs/wan-load.md) to compare upload and
download with stalls. Off by default; requires a verified SNMPv3 WAN interface.

**LAN diagnostics:** Parents can open **Settings → LAN probe targets** to see whether the
gateway and home server were detected. When needed, pin the gateway used by the collector
and the server address used by room probes. Save, then restart Home Watch in Home Base. If no
gateway was found when Home Watch started (the network wasn't up yet), it keeps looking every
10 seconds and needs no restart.
These pins only affect monitoring. Clear them to fall back to `LAN_GATEWAY` and
`HOME_SERVER_LAN` from deployment configuration, or automatic detection if unset.

[Taking intermittent stalls to the ISP](docs/wan-triage.md) · [Original design](docs/plan-phase-1.md)
