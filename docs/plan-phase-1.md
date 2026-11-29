# Plan: Home Watch phase 1 — is the internet getting out?

Status: proposed, not built. Revised after Codex review round 1 (see the end).

## Why

The household's internet stalls for seconds to a minute at a time, several times a day. The ISP will only act on
outages that happen **on our line**, not ones that are part of a wider area outage. Proving that has meant running
two `ping` loggers by hand and running a report script over them afterwards.

Home Watch makes that a service. It runs all the time on the wired home server. Anyone at home or on the tailnet
can open one fast page and see whether the internet is getting out, and if not, **where the evidence says it
breaks**. The page also gives the operator CSV and PDF reports to send the ISP. It has to keep working while the
WAN is down; see "Reaching the page while the WAN is down."

Phase 1 is the network page only. Home Base app health and the rest come in later phases (see the end).

### What the hand-run loggers already showed (one day, 13.5 h)

| | LAN gateway | 1.1.1.1 |
|---|---|---|
| Median ping time | 0.5 ms | 24.8 ms |
| Slowest 1% / 0.1% | under 46 ms max | 917 ms / 16.3 s |
| Worst reply | 46 ms | 55.5 s |
| Gaps between replies of 5 s or more | 0 | 40, the longest 32.6 s |

- **The LAN was clean in every gap.** The fault is past the router's LAN side.
- **Replies came back 30–55 s late, in bursts.** That is an observation, not a location. Something past the router
  held traffic, but the burst alone can't say which box held it.
- **The stalls cluster at certain hours.** They were worst 11:00–15:00 and 18:00–21:00.

What the loggers couldn't show: whether the ISP's first router stopped answering **at the same moments**. Nor could
they rule out one provider (Cloudflare) dropping pings on its own. Phase 1 adds both.

## Decisions

| Question | Decision |
|---|---|
| Name | **Home Watch** (`homeWatch`, app id `home-watch`, mounted at `/watch/`). |
| Modem readings (signal, event log) | **No.** The cable modem's status page can't be reached through the separate router. Phase 1 uses indirect measures only. |
| Where it runs | The wired home server: 1 Gb/s full duplex, on a switch behind the router. |
| Second vantage point | **Yes, in phase 2:** a second Home Watch on the other server. Phase 1 stamps every record with the node it came from, so the two can be merged later. |
| What the verdict claims | **Only what the probes show.** The top-level verdict is where impairment was measured (home network, beyond the router, one provider, DNS, web). Whether the ISP's first hop went silent too is shown as **supporting evidence**, never as proof that "our line" failed. See "Where does it break?" |
| Storage | **Files, no database.** Same model as Home Drop. |
| History | **Keep a long history, compacted.** Raw per-second samples are kept 30 days, plus the minutes around every incident forever. Everything else is reduced to minute and then hourly summaries, kept for years. See Storage. |
| Reports | CSV and PDF, for a chosen date range. |
| Public IPs | **Never in the repo, and out of reports by default.** See "What reports contain." |
| Thresholds | **Start with the defaults below. Administrators tune them** from the page. |

## What it measures

The path is: home server → switch → **LAN gateway** (the router) → modem → **ISP first hop** → the internet
→ DNS → the web.

| Probe | Target | How | Every |
|---|---|---|---|
| LAN gateway | The default-route gateway from `ip route` | `ping` | 1 s |
| ISP first hop | Discovered: the hop at TTL 2 (see below) | `ping` | 1 s |
| Internet | 1.1.1.1, 8.8.8.8, 9.9.9.9: three providers, all anycast | `ping` | 1 s |
| DNS | `one.one.one.one` and `dns.google`, each looked up through the router's resolver and directly at 1.1.1.1 and 8.8.8.8 | Node `dns.Resolver` with `tries: 1`, inside a 2 s total deadline | 10 s |
| Web | `https://1.1.1.1/cdn-cgi/trace` (no DNS needed) and `https://www.google.com/generate_204` | Node `https`, IPv4 only, a fresh connection each time, 5 s total deadline | 30 s |
| Egress IP | The `ip=` line of the Cloudflare trace response. This is the **observed egress address**, which could be shared if the ISP ever uses carrier NAT. | From the Web probe | Recorded on change |

Notes on DNS and Web:

- **DNS tests whether each resolver answers, not whether a name's authority does.** The two names are always
  cached at the big resolvers, so a failure means the resolver didn't answer. Each result records the resolver,
  the name and the failing step.
- **Web runs over IPv4 only, like the pings,** so an IPv6 path can't make the results disagree. Each request uses
  a fresh connection, so the TCP and TLS timings are real. A request succeeds only with the expected status
  (200 or 204) and a bounded body (4 KB). A failure records the step that failed: DNS, connect, TLS or HTTP.

Every target set is configurable in `.env`. The cost is small: five 84-byte pings a second, plus two small HTTPS
requests every 30 s.

### Finding the ISP's first hop

The home server's route table only knows the router, because the router does NAT. The ISP's gateway is in the
router's own table, which we can't read. Instead, Home Watch finds it from the outside:

- `tracepath -n -m 3 1.1.1.1` lists the hops. TTL 1 must be the LAN gateway. **The ISP first hop is whatever
  answers at TTL 2, and nothing else.** If TTL 2 is silent or the run is ambiguous, the first hop is
  **undiscovered**. Its probe state is then `unknown`, and a farther router is never substituted for it.
  `tracepath` is installed on the home server and needs no privileges.
- It runs at start, every hour, after every incident closes, and when the default route changes. A different
  answer is recorded as an event, "observed first hop changed." That says only what was seen, not why.
- **Override:** in Settings, an administrator can pin the first hop to an address. Pinning is validated: the address
  must have answered at TTL 2 at least once.
- This was checked by hand. The first hop is an ISP address that answers ordinary pings directly, in about
  12–20 ms. The address itself stays out of this repo.

### Running ping without privileges

App services run with `NoNewPrivileges=yes`, which ignores `ping`'s file capability. `ping` then falls back to
unprivileged ICMP sockets, which `net.ipv4.ping_group_range` allows. On the home server that range is
`0 2147483647` (every group). `setpriv --no-new-privs ping -n -D -O 1.1.1.1` was tested there by hand and works.

That hand test isn't enough. PR 7 also proves it **inside the generated systemd unit, as the app's own user**, with
a ping to the LAN gateway, which works offline. Home Base preflight checks the range covers the app's group.

## Reading pings: one outcome per packet sent

One long-running child per ping target: `ping -n -D -O -i 1 <target>`, as in `ping-tail.sh`.

- **Every packet sent gets exactly one final outcome:**
  - **on time:** a reply within the late threshold (default 2 s);
  - **late:** a reply after that, up to the finalization horizon;
  - **lost:** no reply by the horizon;
  - **error:** a local send error that ping reported, such as no route. It counts as impairment, because a send that
    can't leave is a failure.
- **`-O`'s "no answer yet" is provisional.** At one packet a second, `-O` prints it about a second after the send. A
  reply can still come after that. So the packet is **outstanding**, shown live as a gap, and is not loss.
- **The finalization horizon is 90 s** (`FINALIZE_HORIZON_S`). The worst reply seen so far was 55 s. Until a packet's
  outcome is final, the minute that holds it stays open; see Storage.
- **Keys.** Each packet is keyed by target, child session (a new id each time ping starts) and **extended sequence**.
  ping's `icmp_seq` is 16 bits and wraps after about 18 h at 1 Hz, so each wrap adds 65,536. Duplicate replies
  (`DUP!`) are counted but never change an outcome.
- **Times.** The send time is the session start plus the sequence × interval, checked against `-D`'s arrival time
  minus the RTT. Deadlines (outstanding, horizon) use the Node process's monotonic clock. A wall-clock jump of more
  than 2 s is recorded as an event.
- **The child stops or stalls.** When a child exits, or prints nothing for 3 s, it is restarted with back-off.
  That time is **unmeasured**, never an outage. This follows the report script's rule: no outage is inferred where
  nothing was measured.
- **The whole service restarts.** A heartbeat is written to `data/` every 10 s. On start, the time since the last
  heartbeat is recorded as an unmeasured gap.

## Where does it break?

### Per second, per probe

Every probe has a state for every second:

- **ok**
- **impaired:** the packet sent that second is lost, late, an error, or still outstanding past the late threshold.
  For DNS and Web, the latest attempt failed.
- **slow:** on time, but over the probe's slow threshold. Defaults: 50 ms for the LAN gateway, 500 ms beyond it.
- **unknown:** no fresh observation. Causes:
  - an unmeasured gap;
  - an undiscovered first hop;
  - a DNS or Web result older than 2× its interval.

**Unknown counts for nothing.** It never adds to a failure quorum and never counts as clean recovery.

### Impairment intervals, then incidents

1. An **interval** starts at the first second where the quorum below is impaired, and ends at the last such second.
   Using the exact second (not 10-second windows) means a 5-second gap is never missed, and two isolated misses in
   different seconds don't add up to a failure.
   - **Internet quorum:** at least 2 of the internet targets with a known state, provided 2 or more are known. If
     only 1 is known, as when replaying the old single-target logs, that 1 decides, and the incident is marked
     "single target".
   - **Gateway:** the gateway impaired **and** the internet quorum impaired in the same seconds. Gateway loss alone,
     while the internet is fine, is the router answering pings slowly. It is shown on its tile, but it is not an
     incident.
2. An **incident** is an interval of at least 5 s (`INCIDENT_MIN_S`, matching the report script's default gap).
   Intervals separated by less than 30 s of clean, known time (`INCIDENT_MERGE_S`) are merged. The merged incident
   reports both its wall-clock span and its impaired seconds.
3. A **slow period** is its own incident type: the internet targets' median RTT over the slow threshold for at least
   2 minutes. Sustained latency is a problem too, not just loss.
4. **Alerting is not phase 1.** Phase 3's Home Push alert gets its own debounce, so tuning alerts never changes
   what counts as an incident.

### The verdict: where it was measured, and the evidence

Each incident, and the live banner, gets a **verdict**. It names the first layer that failed, working outward from
the home server:

| Verdict | When |
|---|---|
| **Home network** | Gateway and internet quorum impaired together. The home server can't reach past the router at all. |
| **Beyond the router** | Gateway ok; internet quorum impaired. |
| **One provider** | Exactly 1 of 3 internet targets impaired; the others ok. Not counted against the ISP. |
| **DNS** | Pings ok, but every resolver fails a lookup. If only the router's resolver fails: **Router DNS**. |
| **Web** | Pings and DNS ok, but HTTPS fails. The failing step is recorded. |
| **Slow** | Nothing impaired, but the internet targets are slow. |

A **Beyond the router** incident also gets an **ISP first hop** finding. It is computed only over the incident's
impaired seconds, and only from known seconds:

- **First hop also silent:** the first hop was impaired in at least 80% of those seconds, **and** answered
  normally (99% or more) in the 10 minutes before. Points toward our line: the router's WAN side, the modem, the
  coax, or the ISP's first router.
- **First hop answering:** the first hop was ok in at least 80% of those seconds. Points past our line.
- **Undetermined:** anything else, including an unknown first hop or one that was already flaky before.

The page and reports word this finding as evidence, never as a cause. For example: "The ISP's first router also
stopped answering for 31 of 32 s; it had answered every ping in the 10 minutes before." Two reasons for caution
are printed in every report:

- Routers can deprioritize pings to themselves while still forwarding traffic.
- An area outage at that first router looks the same as a fault on our line.

That is why the report gives the ISP **exact times** to check against their own records, and why phase 2's second
vantage point matters.

Every incident also records:

- per-probe sent, on-time, late, lost and unknown counts;
- the worst RTT;
- a **late-burst** observation: 5 or more replies over 10 s late, arriving within 10 s of each other. It is
  labeled as an observation, not a location.

### Tuning

Every threshold above starts at its default. Administrators change them in a **Settings** section of the page,
which writes `data/settings.json`.

- Changes apply from that moment on. Past incidents are not re-judged.
- Every incident stores the thresholds it was judged with. A report spanning a change says so.
- Settings are validated against fixed ranges. Late, for example, must be 0.5–10 s, so a typo can't hide every
  incident.

## Storage

Two directories. Every record carries its node id. All timestamps are stored in UTC, as epoch seconds, and shown in
the household timezone.

```
history/                          backed up (catalog storage.paths)
  minutes/YYYY-MM-DD.ndjson.gz    per minute per probe (fields below); 90 days
  hours/YYYY-MM.ndjson.gz         per hour per probe, same fields; forever
  clips/<incident-id>.csv.gz      raw outcomes, all probes, 10 min before to 10 min after an incident; forever
  incidents.ndjson                journal: open / update / merge / close records under stable ids; forever
  events.ndjson                   first-hop changes, egress IP changes, restarts, gaps, clock jumps; forever
  notes.json  settings.json
  heartbeat
raw/                              not backed up (not in storage.paths; git-ignored)
  YYYY-MM-DD/<probe>.csv          one final outcome per send; closed days gzipped; 30 days
```

### What a minute or hour stores

Exact counts, plus a mergeable histogram so that long-range percentiles stay honest:

- the counts: sent, on time, late, lost, error, unknown seconds, impaired seconds, slow seconds;
- `hist`: replies per fixed RTT bucket, sparse. There are 48 log-spaced buckets from 0.1 ms to 90 s.

Hours and report ranges are built by **adding** minutes, never by averaging percentiles:

- **Availability** is known seconds not impaired, divided by known seconds. Unmeasured time is reported separately,
  never counted as up or down.
- **Percentiles** from histograms are labeled "approx." in reports. Exact percentiles appear only for ranges raw
  data still fully covers.

### Compaction: keep the shape of history, not every quiet second

A quiet afternoon's 86,400 identical pings say nothing a summary line doesn't. **Anything near an incident keeps
full detail.**

| Tier | Kept | Size, 5 pings + DNS + Web | Used for |
|---|---|---|---|
| Raw outcomes | 30 days (`RAW_RETENTION_DAYS`), rolling | about 11 MB/day before gzip | Live page, incident detail, `samples.csv` |
| Incident clips | Forever | a few KB per incident | What a stall looked like, months later |
| Minutes | 90 days (`MINUTE_RETENTION_DAYS`) | about 100 KB/day gzipped | 24 h and 14-day views, reports up to 90 days |
| Hours | Forever | about 6 MB/year | Month-by-month, time-of-day, before and after a note |
| Incidents, events, notes | Forever | small | Everything |

- **A minute is written once it's final:** after the horizon (90 s) has passed for its last packet. A 55-second reply
  therefore lands in its own minute, never revises a written one, and never reopens a closed day. Until then the
  live page reads the open minutes from memory.
- **Closing a day** happens at 00:05 household time plus the horizon. It runs in this order, and each step is safe
  to repeat:
  1. write the day's hours from its final minutes;
  2. cut clips for incidents that touched the day;
  3. gzip the day's raw files;
  4. delete what has aged out of each tier.

  A day whose close didn't finish is closed again on the next start.
- **Clips are cut when an incident closes**, from raw data that's still there. On start, any closed incident
  without a clip whose raw data still exists gets one.
- **Days and DST.** A day is a household-timezone calendar day: 23, 24 or 25 hours. Hour buckets are UTC hours,
  labeled in the household timezone. The heatmap shows a DST day's repeated hour twice.

### Writing safely

- **One writer.** All writes go through one serialized queue in the process: samples, incident journal, notes,
  settings, compaction.
- **Incidents are journaled.** An incident is recorded when it opens, updated every 30 s while open, and closed.
  Merges are new journal records, never rewrites. On start, the journal is replayed. An incident left open by a
  crash is closed at the last heartbeat and marked "closed at restart."
- **Readers tolerate a torn last line** in any append-only file, and skip it.
- **Closed files are immutable.** A gzip or a compaction writes a temp file, `fsync`s it and renames it into place.
  `notes.json` and `settings.json` are written the same way.
- **Backups.** Home Base archives `history/` live. The design makes that safe enough: closed files never change;
  an open file can at worst lose its torn last line, which readers skip; the journal replays. A restore test is
  part of the acceptance checks.
- **Updates.** `raw/` is unlisted and git-ignored. Home Base updates with `git reset --hard`, which leaves ignored
  files alone, so raw data survives updates and is removed with the checkout on uninstall. PR 7 confirms this on a
  test host.

## The page

One page, mobile first (390 px up), all assets relative so it works under `/watch/`. The page polls
`GET api/status` every 2 s. No chart library: charts are hand-built inline SVG.

1. **Verdict banner:** color, one sentence and since when. Example: "Internet stalling beyond the router, 1 m 40 s
   · ISP first hop also silent."
2. **Probe tiles:** LAN gateway · ISP first hop · 1.1.1.1 · 8.8.8.8 · 9.9.9.9 · DNS · Web.
   - Each shows its last result, loss over the last minute, and a 5-minute sparkline.
   - Outstanding packets are shown as gaps.
   - Unknown is shown gray.
3. **Latency strips:**
   - The last hour, in 10 s steps.
   - The last 24 h, at per-minute p95, with loss marks, incidents shaded and unmeasured time hatched.
   - The ISP first hop and 1.1.1.1 on the same axis.
4. **Time-of-day heatmap:** impaired minutes by hour × day for the last 14 days, with a selectable longer range from
   hours. It tests the clustered-hours pattern.
5. **Incidents:** newest first. Each shows a verdict chip, the first-hop finding, impaired seconds over span, and a
   late-burst mark. Tapping one opens its clip as a per-probe chart.
6. **Notes:** a dated timeline. Administrators add a note with a time (default now) and text. Examples: "New modem
   installed", "ISP chat: notated, tech visit if it continues", "Digging near the service box (approx.)". Notes
   appear as markers on the strips, the heatmap and the reports.
7. **Settings:** thresholds and the first-hop override. Administrators only.
8. **Reports:** see below.

## Reports

Choose a range: last 24 h, 7 days, 30 days, or custom. Reports pick the finest tier that **fully covers** the
range: raw, then minutes, then hours. They say which tier they used. A range the history doesn't cover at all
shows "no data" rather than a misleading zero.

**CSV**, one file per kind:

- `incidents.csv`: start, end, impaired seconds, span, verdict, first-hop finding, single-target flag, late burst,
  per-probe counts and worst RTT.
- `minutes.csv` or `hours.csv`: the counts and approximate p50, p95 and max, per probe.
- `events.csv` and `notes.csv`.
- `samples.csv`: raw outcomes. Only for ranges of 7 days or less that raw retention fully covers.

The CSV writer:

- streams the file, so memory use doesn't grow with the range;
- follows RFC 4180: quoted fields, embedded newlines kept;
- writes UTF-8 with a BOM, so spreadsheets read accents correctly;
- prefixes any cell starting with `=`, `+`, `-`, `@`, tab or CR with `'`. A note can't become a spreadsheet formula.

Timestamps are written two ways: as ISO 8601 UTC, and in the household time with its UTC offset.

**PDF**, built on the server with `pdfkit` (pure JS, no headless browser). It is one tap on a phone.

1. **Summary.**
   - The range, the generation time, the tier used, and "measured from a wired server on the home LAN."
   - A per-probe table: availability, loss, approx. p50 and p95, worst RTT, and unmeasured time.
   - A headline sentence. Example: "LAN gateway: 0 lost of 1,209,600. Beyond the router: 14 incidents, 6 m 12 s
     impaired, longest 32 s; ISP first hop also silent in 11 of 14."
2. **Incident table**, with verdicts and first-hop findings.
3. **Daily impaired-minutes bars** and the **time-of-day heatmap**, drawn as vectors.
4. **Notes timeline**, if included.
5. **Method and limits:**
   - which probes, at what rate;
   - what each verdict and finding means;
   - the two cautions above;
   - unmeasured time, listed as "not measured."

Charts with no data render as a labeled empty frame. Long incident tables paginate with repeated headers.

### What reports contain

- **Never:** tailnet host names, LAN addresses beyond the LAN gateway, or the ISP first hop's address.
  - Every probe is named by a fixed label: "LAN gateway", "ISP first hop", "1.1.1.1", "DNS via router". The three
    public resolvers are named by address, since those are their names.
  - A first-hop change appears as "observed first hop changed", without either address.
- **Off by default, each a checkbox on the report form:**
  - **egress IP:** the observed address and its changes, because the ISP may want it to match the account;
  - **notes:** notes are free text and can hold names or account details. Notes are included only when this box is
    ticked, and the form lists the notes that will go in.
- The live page, which only the household can reach, does show the addresses.

### Report generation doesn't disturb collection

- Only one report runs at a time; a second request gets "busy, try again shortly."
- The PDF is built in a `worker_threads` worker. The collector's event loop only streams CSV, with backpressure.
- A test runs the largest allowed export (7 days of `samples.csv` plus a 90-day PDF) during collection. It checks
  that no packet loses its outcome and that no child is restarted for stalling.

## Who can see it

### Access modes

Home Base installs every app in **local** mode. An administrator can later switch it to **tailnet** mode on Home
Base's Network page.

- **Local mode** works like Home Drop:
  - The page and reports are readable by anyone who can reach the host.
  - Notes and settings need `ADMIN_TOKEN`, a generated secret in `.env`. The page asks for it once and keeps it in
    the browser.
- **Tailnet mode** works like Remind Me, through sovereignAuth:
  - Every request but `api/health` and static assets needs a household member with access to Home Watch.
  - The directory role is read on every request: parents can write notes and settings; everyone can read.
  - Writes are JSON from the app's own origin only.
  - Identity is trusted only over the managed Unix socket.

`api/health` returns only `{ ok, collector: { alive, lastSampleAgeS } }`, never addresses or verdicts.

### Reaching the page while the WAN is down

This is the app's reason to exist, so it is tested rather than assumed.

- **At home, tailnet mode:** phones already on the tailnet reach the home server directly over the LAN with
  their cached keys. No coordination server is needed for an existing connection. Acceptance test: unplug the
  WAN, then open the page from a phone on home Wi-Fi.
- **From away:** reachable only while the home internet works. When it doesn't, nothing at home is reachable,
  which is the expected limit. The page explains what it saw once it is reachable again.
- **If the offline test fails** in tailnet mode, phase 1 stops and the operator chooses. One choice is an
  unauthenticated, read-only verdict page on the LAN that shows no addresses. The other is to accept the limit.

## API

| Method | Path | Who |
|---|---|---|
| GET | `api/health` | Open, minimal (above) |
| GET | `api/status` | Readers. Returns the verdict, tiles, the last hour, and outstanding packets. |
| GET | `api/history?from&to` | Readers. Returns minutes or hours, incidents, events and notes for the strips and heatmap. |
| GET | `api/incidents/:id/clip` | Readers |
| GET | `api/report.csv?kind&from&to&ip&notes` / `api/report.pdf?from&to&ip&notes` | Readers |
| POST/DELETE | `api/notes` | Writers |
| GET/PUT | `api/settings` | GET: readers. PUT: writers. |

## Home Base

The catalog entry `home-watch` is modeled on Home Drop and Remind Me:

- Node runtime; `listen: 'unix'`; `identity: 'tailnet'`; `preferredPort: 3014`; mounted at `/watch/`.
- `database: none`; `storage.paths: ['history']`. Home Base takes single simple names only, which is why `raw/`
  is a separate unlisted directory.
- `api/health` for both liveness and readiness. It is healthy while the collector runs, **whatever the WAN is
  doing**: the monitor must stay up during the outage it measures.
- `config.env`:
  - `ADMIN_TOKEN: '{{secret1}}'` and `HOUSEHOLD_TIMEZONE`;
  - retention days and the horizon, preserved across reinstalls.
- Notes say the host needs `iputils-ping` and `iputils-tracepath`, and a `ping_group_range` that covers the app's
  group.
- **Preflight** fails the install with a clear message if the range excludes the app's group, or if `ping` or
  `tracepath` is missing.

## Build slices

These are kept to a few files each. Each PR gets a Codex review.

| PR | Repo | What |
|---|---|---|
| 1 | homeWatch | This plan. |
| 2 | homeWatch | Scaffold, `.gitignore` (`raw/`, `history/`, `.env`, exports), `lib/ping-probe.js` (spawn, parse, per-send outcomes, horizon, extended sequence, restarts, unmeasured gaps), `api/health`. |
| 3 | homeWatch | `lib/classify.js`: per-second states, quorum, intervals, incidents, verdicts, the first-hop finding, slow periods, late bursts. |
| 4 | homeWatch | `lib/store.js`: raw, minutes with histograms, incident journal, heartbeat, the writer queue, torn-line recovery. |
| 5 | homeWatch | `lib/compact.js`: final minutes, day close, hours, clips, retention, idempotent re-close. |
| 6 | homeWatch | First-hop discovery and override, DNS and Web probes, egress IP and events. |
| 7 | homeBase | Catalog entry, preflight, tests, and the host checks: ping inside the generated unit; `raw/` surviving an update. |
| 8 | homeWatch | The page, `api/status`, `api/history`, local and tailnet access. |
| 9 | homeWatch | Notes, settings, the CSV reports. |
| 10 | homeWatch | The PDF report in a worker. |

## How we'll know it works

- **Replay the recorded day:** every 5-second-or-longer gap the report script found must appear as a
  single-target, beyond-the-router incident, with the first-hop finding undetermined (the old logs have no first
  hop). The late-burst observation must fire at 15:01:40–49.
- **Synthetic fixtures** cover everything the old logs can't:
  - multi-target quorum;
  - gateway loss without internet loss (no incident);
  - each first-hop finding;
  - a 5-second gap inside one second boundary;
  - two isolated misses (no incident);
  - a slow period;
  - unknown time (neither failure nor recovery);
  - a 55-second reply finalized into the right minute across midnight;
  - sequence wrap;
  - a restart mid-incident;
  - a DST day.
- **Fixture hygiene:** fixtures are cut from the hand-run logs, which hold only the LAN gateway and 1.1.1.1, or are
  synthetic. A test fails if any fixture or source file contains a public address other than the three
  resolvers' and Cloudflare's trace endpoint.
- **Faults on a test VM:** drop ICMP to one provider with `iptables` → One provider. Drop all three → Beyond the
  router, first hop answering. Also drop the first hop → first hop also silent. Drop the gateway → Home network.
  Block outbound port 53 → DNS. Block TCP 443 → Web.
- **Side by side on the home server:** run it for 24 h next to `ping-tail.sh`. Its incidents must match
  `ping-report.py` over the same window.
- **The WAN unplugged:** the page loads from a phone on home Wi-Fi. The incident it shows matches the unplugged
  time, as Beyond the router with the first hop also silent.
- **Backup and restore:** take a Home Base backup during a day close, restore it to a test host, and check the
  history reads back.
- **In a browser at phone width:**
  - the live page;
  - tapping into an incident;
  - adding a note and changing a setting, in both access modes;
  - downloading each report, which is then opened.
- **The CSV round trip:** a note with a newline, an accent and a leading `=` reads back exactly in a spreadsheet,
  as text.

## Answered questions

1. **Second vantage point:** yes, in phase 2. Phase 1 stamps every record with its node.
2. **Raw samples:** keep a compacted long history. Raw is kept 30 days, incident clips forever, minutes 90
   days, hours forever. Raw is not backed up.
3. **Public IP in the PDF:** off by default. No public IPs in the public repo.
4. **Thresholds:** start with the defaults, and administrators tune them from the page.

## Later phases (not in this plan)

- **Phase 2:**
  - A **second Home Watch on the other server.** Each instance reads the other's minutes and incidents over the
    tailnet, with a shared read token. The page marks each incident as **seen by both** (the network's) or
    **one only** (that host's).
  - A Home Base app health and uptime panel.
  - The home server's own health: link speed, port errors and drops, CPU, memory, disk.
  - `tailscaled` status, direct or relayed.
- **Phase 3:**
  - WAN load from the router over SNMP, if it offers SNMP.
  - A scheduled and on-demand throughput test, with latency under load. **Roll our own in Node**, using
    Cloudflare's speed-test endpoints (`speed.cloudflare.com/__down?bytes=N` and `__up`; unofficial but public):
    - several parallel streams, so a single connection doesn't cap the result;
    - the 1 s pings keep running during the test, so latency under load comes free.

    Not the installed `speedtest`/`speedtest-cli`: both are the Python `speedtest-cli` 2.1.3, unmaintained since
    2019. It under-reports on fast links and has no latency-under-load. Ookla's official CLI is an optional second
    opinion, because it can test against an ISP-hosted server.
  - A Home Push alert **when the connection comes back**, with its own debounce: "Internet was down 3 m 12 s,
    beyond the router, LAN fine". A push can't leave the house while the WAN is down.
- **Phase 4:** LAN device inventory.

## Review history

**Codex round 1** asked for changes. What changed:

| Finding | Change |
|---|---|
| The probes can't prove "our line" (routers deprioritize pings to themselves) | The verdict now says where impairment was measured ("Beyond the router"). The first hop is a graded finding, computed over the same seconds against a 10-minute baseline, and worded as evidence. Two cautions go in every report. |
| `-O` was counted as loss; late replies revise the past; sequence wrap | One final outcome per send after a 90 s horizon. Outstanding is provisional. Extended sequence per session. Monotonic deadlines. Minutes are written only once final. |
| The incident rules missed gaps inside a window, and caught two isolated misses | Per-second quorum intervals, a 5 s minimum, merging defined, slow periods as their own type, single-target replay rule, synthetic fixtures. |
| Missing observations became downtime or recovery | An `unknown` state that counts for nothing. Freshness per cadence. Heartbeat gaps. Health tied to the collector, not the WAN. The ping test runs inside the generated unit. |
| Open incidents lost on restart; backups racing writes | Incident journal, one writer queue, torn-line recovery, immutable closed files, idempotent day close, a restore test. |
| Minute percentiles can't be merged; availability had no denominator | Exact counts plus mergeable histograms, "approx." labels, availability over known time, reports pick the tier that fully covers the range. |
| Offline LAN access undefined | Local and tailnet modes defined. Minimal health. The WAN-unplugged test is an acceptance check, with a stop-and-choose fallback. |
| `tracepath` could pick a farther hop | TTL 2 only, otherwise undiscovered. Re-run on route change. Validated override. Neutral "observed first hop changed" wording. |
| DNS and Web timing ambiguous | Total deadlines, `tries: 1`, IPv4 only, fresh connections, expected status and bounded body, the failing step recorded. |
| Other disclosure paths | Fixed labels everywhere. Egress IP and notes each off by default across both formats. Fixture address test. `.gitignore`. |
| Reports could starve collection; CSV formula injection; time zones | One report at a time, PDF in a worker, streamed CSV, a load test, formula prefixing, UTC storage with household-time display, DST rules. |
| Nested backup paths unsupported | Separate `history/` (backed up) and unlisted `raw/`. `raw/` surviving updates is checked in PR 7. |
