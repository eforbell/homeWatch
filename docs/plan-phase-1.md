# Plan: Home Watch phase 1 — is the internet getting out?

Status: proposed, not built.

## Why

The household's internet stalls for seconds to a minute at a time, several times a day. The ISP will only act on
outages that happen **on our line**, not ones that are part of a wider area outage. Proving that has meant running
two `ping` loggers by hand and running a report script over them afterwards.

Home Watch makes that a service. It runs all the time on the wired home server. Anyone on the LAN or the tailnet
can open one fast page and see whether the internet is getting out, and if not, **where it breaks**. That works
even while the WAN is down, and from away via Tailscale. The page also gives the operator CSV and PDF reports
to send the ISP.

Phase 1 is the network page only. Home Base app health and the rest come in later phases (see the end).

### What the hand-run loggers already showed (one day, 13.5 h)

| | LAN gateway | 1.1.1.1 |
|---|---|---|
| Median ping time | 0.5 ms | 24.8 ms |
| Slowest 1% / 0.1% | under 46 ms max | 917 ms / 16.3 s |
| Worst reply | 46 ms | 55.5 s |
| Gaps between replies of 5 s or more | 0 | 40, the longest 32.6 s |

- **The LAN was clean in every gap.** The fault is past the router's LAN side.
- **Packets were held, then released.** Replies 30–55 s late came back in bursts. That is a sign of something
  holding traffic, which a dropped connection does not do.
- **The stalls cluster at certain hours.** They were worst 11:00–15:00 and 18:00–21:00.

What the loggers couldn't show: whether the break was **before or after the ISP's first router**. Nor could they
rule out one provider (Cloudflare) dropping pings on its own. Phase 1 adds both.

## Decisions

| Question | Decision |
|---|---|
| Name | **Home Watch** (`homeWatch`, app id `home-watch`, mounted at `/watch/`). |
| Modem readings (signal, event log) | **No.** The cable modem's status page (192.168.100.1) can't be reached through the separate router. Phase 1 uses indirect measures only. |
| Where it runs | The wired home server: 1 Gb/s full duplex, on a switch behind the router. Running a second vantage point on another host is a later decision. |
| Storage | **Files, no database.** Same model as Home Drop. |
| Reports | CSV and PDF, for a chosen date range. |
| Who can see it | The household, through suite identity (`identity: 'tailnet'`), like the other apps. Adding notes is limited to administrators. |

## What it measures

The path is: home server → switch → **LAN gateway** (the router) → modem → **ISP first hop** → the internet
→ DNS → the web. Each probed layer below is one tile on the page.

| Layer | Target | How | Every |
|---|---|---|---|
| LAN gateway | The default-route gateway from `ip route` | `ping` | 1 s |
| ISP first hop | Discovered: the first hop past the LAN gateway (see below) | `ping` | 1 s |
| Internet | 1.1.1.1, 8.8.8.8, 9.9.9.9: three providers, all anycast | `ping` | 1 s |
| DNS | One fixed name, looked up through the router's resolver and directly at 1.1.1.1 and 8.8.8.8 | Node `dns.Resolver`, 2 s timeout | 10 s |
| Web | A TCP + TLS + HTTP round trip to `https://1.1.1.1/cdn-cgi/trace` and `https://www.google.com/generate_204` | Node `https`, timed by phase | 30 s |
| Public IP | The `ip=` line of the Cloudflare trace response above. This needs no extra service. | From the Web probe | Each Web probe; recorded on change |

Every target set is configurable in `.env`. The cost is small: five 84-byte pings a second, plus two small HTTPS
requests every 30 s.

### Finding the ISP's first hop

The home server's route table only knows the router, because the router does NAT. The ISP's gateway is in the
router's own table, which we can't read. Instead, Home Watch finds it from the outside:

- `tracepath -n -m 3 1.1.1.1` lists the hops. The ISP first hop is **the first hop after the LAN gateway**.
  `tracepath` is installed on the home server and needs no privileges. `traceroute` is not installed.
- It runs at start, every hour, and after every incident closes. A changed first hop is recorded as an
  **event**: the ISP moving our line to different equipment is a clue too.
- This was checked by hand. The first hop is an ISP address that answers ordinary pings directly, in about
  12–20 ms. (The address itself stays out of this repo.)
- One caveat: routers often answer pings to themselves slowly or at low priority. A slow or missing reply from
  the first hop **alone** proves nothing. It counts only together with failures beyond it.

### Running ping without privileges

App services run with `NoNewPrivileges=yes`, which ignores `ping`'s file capability. `ping` then falls back to
unprivileged ICMP sockets, which `net.ipv4.ping_group_range` allows. On the home server that range is
`0 2147483647` (every group). `setpriv --no-new-privs ping -n -D -O 1.1.1.1` was tested there and works. Home
Base preflight should check that range for the app's user; see the Home Base PR below.

## How probes are run and read

One long-running child per ping target: `ping -n -D -O -i 1 <target>`. This is the proven
`ping-tail.sh` setup.

- `-D` stamps each reply with its arrival time. `-O` prints `no answer yet for icmp_seq=N` when the next packet
  goes out unanswered, so a loss is explicit instead of inferred from a gap. A reply that arrives late is still
  printed later with its true RTT. That is how the "held, then released" bursts show up.
- The parser keys every line by `icmp_seq`. The send time is the arrival time minus the RTT. A sequence number
  is first **lost**, and becomes **late** if its reply comes after all.
- A child that exits is restarted with back-off. While it isn't running, that time is recorded as a **probe
  gap**, never as an outage. This follows the report script's rule: no outage is inferred where nothing was
  measured. The page shows probe gaps as gray, not red.

## Classifying: where does it break?

Each target gets a state per 10-second window:

- **ok**
- **slow**: the p95 RTT is over its threshold. Defaults: 50 ms for the LAN gateway, 500 ms beyond it.
- **lossy**: some replies are lost or late (late means 2 s or more).
- **down**: no replies at all.

The **verdict** names the first layer that broke, working outward from the home server:

| Verdict | When | Meaning |
|---|---|---|
| Home network | LAN gateway lossy or down | The home server can't reach the router reliably. Nothing past it is blamed. |
| **Our line** | Gateway ok; the ISP first hop **and** at least 2 of 3 internet targets lossy or down | The break is in the router's WAN side, the modem, the coax, or the ISP's first router. This is the evidence the ISP asked for. |
| ISP network | Gateway and first hop ok; at least 2 of 3 internet targets lossy or down | The break is past our line, more likely shared with the area. |
| One provider | Only 1 of 3 internet targets failing | Not counted against the ISP. Shown, not alerted. |
| DNS | Pings ok, but lookups fail. "Router DNS" if only the router's resolver fails. | People call this "the internet is down." |
| Web | Pings and DNS ok, but HTTPS fails | |
| Slow | Nothing failing, but beyond-gateway targets slow | |
| OK | | |

One limit, stated in the reports: an area outage at the ISP's first router would also look like "our line." The
report's value is giving the ISP **exact times** to check against their own outage records.

### Incidents

- An incident **opens** when the verdict is anything but OK, Slow or One provider for 2 windows in a row (about
  20 s). It **closes** after 3 clean windows (30 s). Incidents closer than 60 s apart are merged.
- Each incident records:
  - its start, end and duration;
  - its verdict, plus the worst verdict reached;
  - lost and late counts per target, and the worst RTT;
  - a **held-packets** flag: 5 or more replies over 10 s late arriving within 10 s of each other.
- Thresholds live in `.env`. Defaults: 20 s to open, 30 s to close, late at 2 s.

## Storage

Everything lives under `data/`, written by the one service process:

```
data/
  raw/YYYY-MM-DD/<target>.csv     epoch,seq,rtt_ms|lost      one line per sample; closed days gzipped
  minutes/YYYY-MM-DD.json         per minute per target: n, lost, late, min, p50, p95, max
  incidents.ndjson                append-only; an incident is written when it closes, and rewritten if merged
  events.ndjson                   first-hop changes, public IP changes, probe restarts and gaps
  notes.json                      operator notes (below)
```

- Raw samples are about 25 bytes × 5 targets × 86,400 a day, so about 11 MB a day before gzip. They are kept
  `RAW_RETENTION_DAYS` (30) days. Minutes, incidents, events and notes are small and kept forever.
- The current hour is also held in memory for the live page, so the page never reads raw files.
- Writes are append plus `fsync` on close; `notes.json` is written to a temp file and then renamed.
- **Backups:** `storage.paths` lists `data`, so raw samples are backed up too (about 100 MB gzipped at 30 days).
  If that's too much, list only the small files and leave `data/raw` out. That needs a check of how Home Base
  treats unlisted paths on update. Open question 2.

## The page

One page, mobile first (390 px up), all assets relative so it works under `/watch/`. The page polls
`GET api/status` every 2 s. No chart library: charts are hand-built inline SVG.

1. **Verdict banner:** color, one sentence and since when. For example: "Internet: stalling at our line, 1 m 40 s".
2. **Layer tiles:** LAN gateway · ISP first hop · 1.1.1.1 · 8.8.8.8 · 9.9.9.9 · DNS · Web. Each shows the
   last RTT, loss over the last minute, and a 5-minute sparkline.
3. **Latency strips:**
   - Last hour, in 10 s steps.
   - Last 24 h: per-minute p95, with loss marks and incidents shaded.
   - The ISP first hop and 1.1.1.1 on the same axis, to make "where" visible.
4. **Time-of-day heatmap:** stall minutes by hour × day, last 14 days. It tests the clustered-hours pattern.
5. **Incidents:** newest first, with a verdict chip, duration and held-packets mark. Tapping one opens its
   per-target detail.
6. **Notes:** a dated timeline. Administrators add a note with a time (default now) and text, for example "New
   modem installed", "ISP chat: notated, tech visit if it continues", or "Digging near the service box (approx.)".
   Notes appear as markers on the strips, the heatmap and the reports.
7. **Reports:** see below.

## Reports

Choose a range: last 24 h, 7 days, 30 days, or custom.

**CSV**, one file per kind:

- `incidents.csv`: start, end, seconds, verdict, worst verdict, held packets, then lost, late and worst RTT per
  target.
- `minutes.csv`: per minute per target, with n, lost, late, min, p50, p95 and max.
- `events.csv` and `notes.csv`.
- `samples.csv`: raw, for ranges of 7 days or less.

**PDF**, built on the server with `pdfkit` (pure JS, no headless browser). It is one tap on a phone.

1. **Summary.** The range, the generation time, and "measured from a wired server on the home LAN." Then a
   per-layer table: availability %, loss %, p50, p95, worst RTT. Then a headline sentence, for example: "LAN
   gateway: 0 lost of 1,209,600. Our line: 14 incidents, 6 m 12 s total, longest 32 s."
2. **Incident table**, with verdicts.
3. **Daily stall-minutes bars** and the **time-of-day heatmap**, drawn as `pdfkit` vectors from `minutes/`.
4. **Notes timeline.**
5. **Method and limits:**
   - which targets, at what rate;
   - what each verdict means;
   - "an area outage at the ISP's first router looks the same as our line; please check these times";
   - probe gaps, listed as "not measured."

The PDF names no tailnet host. The public IP is left out unless a checkbox includes it (the ISP may want it to
match the account).

## API

| Method | Path | Who |
|---|---|---|
| GET | `api/health` | Open: Home Base's probe. It reports whether each probe child is alive, and the age of its last sample. |
| GET | `api/status` | Household. Returns the verdict, tiles and the last hour. |
| GET | `api/history?from&to` | Household. Returns minutes, incidents, events and notes for the strips and heatmap. |
| GET | `api/report.csv?kind&from&to` / `api/report.pdf?from&to&ip=0\|1` | Household |
| POST/DELETE | `api/notes` | Administrators |

## Home Base

The catalog entry `home-watch` is modeled on Home Drop and Remind Me:

- Node runtime; `listen: 'unix'`; `identity: 'tailnet'`; `preferredPort: 3014`; mounted at `/watch/`.
- `database: none`, `storage.paths: ['data']`.
- `api/health` for both liveness and readiness.
- Notes that the host needs `iputils-ping` and `iputils-tracepath`, and a `ping_group_range` that covers the app's
  user.
- Preflight check: fail the install with a clear message if `ping_group_range` excludes the app's group, or if
  `ping` or `tracepath` is missing.

## Build slices

These are kept to a few files each.

| PR | Repo | What |
|---|---|---|
| 1 | homeWatch | Scaffold, `lib/ping-probe.js` (spawn, parse, restart, probe gaps), `api/health`. Tests replay a short excerpt of the hand-run logs. |
| 2 | homeWatch | `lib/classify.js` (windows, verdicts, incidents, held packets), `lib/store.js` (raw, minutes, incidents, retention). Tests replay the full day: the gaps of 5 s or more from the report script must all appear as non-LAN incidents. |
| 3 | homeWatch | First-hop discovery, DNS and Web probes, public IP and events. |
| 4 | homeWatch | The page: `public/index.html`, `app.js`, `style.css`. Plus `api/status`, `api/history`, suite identity. |
| 5 | homeWatch | Notes, and the CSV reports. |
| 6 | homeWatch | The PDF report. |
| 7 | homeBase | Catalog entry, preflight check, tests. |

Each PR gets a Codex review.

## How we'll know it works

- **Replay:** the classifier, fed the recorded day, finds every gap the report script found. It classifies
  each gap as beyond the LAN gateway. That recording has no first-hop data, so it can't say which segment.
- **Faults on a test VM:** drop ICMP to one provider with `iptables` → One provider. Drop all three → ISP
  network. Also drop the first hop → Our line. Drop the gateway → Home network. Block outbound UDP/TCP 53 → DNS.
- **Side by side on the home server:** run it for 24 h next to `ping-tail.sh`. Its incidents must match
  `ping-report.py` over the same window.
- **In a browser at phone width:** the live page, tapping into an incident, adding a note, and downloading
  each report, which is then opened. The PDF is opened and read.

## Open questions

1. **Second vantage point:** also run a probe on the other server later, so a fault seen by both is the
   network's, not one host's?
2. **Back up raw samples,** or only the small files?
3. **Public IP in the PDF:** off by default (as above), or on?
4. **Threshold defaults:** fine to start with these and tune after a week of data?

## Later phases (not in this plan)

- **Phase 2:** Home Base app health and uptime panel; the home server's own health (link speed, port errors and
  drops, CPU, memory, disk); `tailscaled` status (direct or relayed).
- **Phase 3:**
  - WAN load from the router over SNMP, if it offers SNMP;
  - a scheduled and on-demand throughput test, with latency under load. **Roll our own in Node**, using
    Cloudflare's speed-test endpoints (`speed.cloudflare.com/__down?bytes=N` and `__up`; unofficial but public):
    - several parallel streams, so a single connection doesn't cap the result;
    - the 1 s pings keep running during the test, so latency under load comes free.

    Not the installed `speedtest`/`speedtest-cli`: both are the Python `speedtest-cli` 2.1.3, unmaintained
    since 2019. It under-reports on fast links and has no latency-under-load. Ookla's official CLI is an
    optional second opinion, because it can test against an ISP-hosted server;
  - a Home Push alert **when the connection comes back** ("Internet was down 3 m 12 s, our line, LAN fine"),
    because a push can't leave the house while the WAN is down.
- **Phase 4:** LAN device inventory.
