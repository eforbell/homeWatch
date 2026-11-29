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

Status: planning. See [docs/plan-phase-1.md](docs/plan-phase-1.md).
