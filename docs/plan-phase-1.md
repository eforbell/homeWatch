# Plan: Home Watch phase 1 — is the internet getting out?

Status: approved plan, not built. Revised through Codex review round 9 (see the end).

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
| How pings are sent | **Home Watch's own sender, `bin/icmp-sender.py`** (stdlib Python, unprivileged ICMP sockets), not `ping`. It records every send and reply exactly. Approved by the operator after Codex round 3. |
| Storage | **Files, no database.** Same model as Home Drop. |
| History | **Keep a long history, compacted.** Raw per-second samples are kept 30 days, plus the minutes around every incident forever. Everything else is reduced to minute and then hourly summaries, kept for years. See Storage. |
| Reports | CSV and PDF, for a chosen date range. |
| Public IPs | **Never in the repo, and out of reports by default.** See "What reports contain." |
| Thresholds | **Start with the defaults below. Parents tune them** from the page. |
| Who can see it | **Everyone in the household, kids included.** It answers the question "is the internet down?" for whoever is asking. The catalog doesn't mark Home Watch administrator-only, so Home Base gives every member access by default. Only parents can write notes and change settings. |
| The top of the page | **A plain-language answer**, not a technical verdict: Working, Slow, Unreliable, Down, plus when it started and how bad it is. The probe detail sits below it for the operator. |

## What it measures

The path is: home server → switch → **LAN gateway** (the router) → modem → **ISP first hop** → the internet
→ DNS → the web.

| Probe | Target | How | Every |
|---|---|---|---|
| LAN gateway | The default-route gateway from `ip route` | ICMP echo (the sender, below) | 1 s |
| ISP first hop | Discovered: the hop at TTL 2 (see below) | ICMP echo | 1 s |
| Internet | 1.1.1.1, 8.8.8.8, 9.9.9.9: three providers, all anycast | ICMP echo | 1 s |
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
- **The last validated hop keeps being probed through silence.** A failed rediscovery (TTL 2 silent) never
  removes it, because silence during an outage is exactly what it is there to measure. Rediscovery is skipped
  while an Internet incident is open. The hop is replaced or dropped only when:
  - the default route changes;
  - a different hop is validated at TTL 2;
  - or rediscovery has failed for 7 days in a row, at times with no incident open.
- **Override:** in Settings, a parent can pin the first hop to an address. Pinning is validated: the address
  must have answered at TTL 2 at least once on the current default route. A route change suspends the pin until
  it validates again.
- This was checked by hand. The first hop is an ISP address that answers ordinary pings directly, in about
  12–20 ms. The address itself stays out of this repo.

### Sending pings without privileges

App services run with `NoNewPrivileges=yes`. The kernel's unprivileged ICMP sockets need no capability; they only
need `net.ipv4.ping_group_range` to cover the app's group. On the home server that range is `0 2147483647` (every
group). A 30-line stdlib Python echo test over such a socket, run under `setpriv --no-new-privs python3 -I`, was
tested there by hand. It got replies from the LAN gateway (under 1 ms) and from 1.1.1.1 (22–33 ms).

That hand test isn't enough. PR 10 also proves it **inside the generated systemd unit, as the app's own user**,
with a probe to the LAN gateway, which works offline. Home Base preflight checks that the range covers the app's
group, and that `python3` (3.8 or later) and `tracepath` are present.

## The sender: one exact record per packet

The hand-run loggers used `ping`. Home Watch doesn't. Reading `ping`'s text output can't give an exact ledger:

- it prints nothing when a send succeeds;
- `-O` prints "no answer yet" just before the next send, so the send time has to be guessed;
- a local send error can be printed without a sequence number.

Instead, a small sender, `bin/icmp-sender.py`, writes down every send itself. It is Python because Node has no
ICMP socket API. It uses the standard library only and is run with `python3 -I`.

- **One process for all ping targets.** It opens one unprivileged ICMP socket (`SOCK_DGRAM`, `IPPROTO_ICMP`) per
  target and sends one echo request per target per second. The targets are staggered 200 ms apart, so they don't
  burst together.
- **It prints one JSON line per event** on stdout:
  - a **send**: target, sequence, wall-clock and monotonic time (both taken immediately before `sendto`), and the
    result (`ok`, or the errno, such as `ENETUNREACH`);
  - a **reply**: target, sequence, wall-clock and monotonic arrival time, and the RTT (arrival minus send, on the
    monotonic clock);
  - a **tick** every second, even when nothing else happened, so a stalled sender is noticed within 3 s.
- **Sequences** are the sender's own 32-bit counter per target; the low 16 bits go on the wire. A reply is matched
  to the outstanding send with the same low 16 bits. That match can't be ambiguous: the wire number takes 65,536 s
  (about 18 h) to wrap, against a 120 s horizon. Duplicate replies are counted but never change an outcome.

The Node process reads these lines and keeps the ledger:

- **Every send gets exactly one final outcome:**
  - **on time:** a reply within the late threshold (default 2 s);
  - **late:** a reply after that, up to the finalization horizon;
  - **lost:** no reply by the horizon;
  - **error:** the send itself failed. It counts as impairment, because a packet that can't leave is a failure.
- **Outstanding** is provisional. A sent packet with no reply yet is shown live as a gap, not as loss.
- **The finalization horizon is 120 s** (`horizonS`). The worst reply seen so far was 76 s (Nov 30); it was 90 s
  until that showed the margin was thin. Until a
  packet's outcome is final, the minute that holds it stays open; see Storage.
- **Raw records are written twice:** a `sent` record when the send line arrives, then a `final` record. After a crash
  or restart, any `sent` with no `final` becomes **unmeasured**. Its reply can no longer be seen, so the packet is
  never counted as lost. Open minutes are rebuilt from these raw records on start.
- **Clocks.** Deadlines (outstanding, horizon) use monotonic time. Stored times are wall-clock. A jump of more than
  2 s between the two clocks is recorded as an event.
- **The sender stops or stalls.** If it exits, or misses 3 ticks, it is restarted with back-off. That time is
  **unmeasured**, never an outage. This follows the report script's rule: no outage is inferred where nothing was
  measured.
- **The whole service restarts.** A heartbeat is written to `live/` every 10 s. On start, the time since the last
  heartbeat is recorded as an unmeasured gap.
- **Old `ping` logs** are turned into the same send and reply events by the replay tool, with sends inferred from
  the sequence numbers. Events built this way are flagged as replay.

## Where does it break?

### Per probe, over time

Impairment is kept as **time intervals with millisecond timestamps**, not as whole-second ticks. Every probe is,
at any moment, in one of these states:

- **ok**
- **impaired:** for ping probes, either of two things:
  - a **bad slot.** A send that ends lost, late or error, or is still outstanding past the late threshold, impairs
    its own slot: from its send time to the next send's time.
  - a **reply silence.** A silence **opens** once the late threshold (2 s) has passed with no reply arriving from
    that target. It counts from the last reply's arrival. It then grows with measured time until a reply arrives or
    measurement stops. The second reply isn't needed to know a silence happened.

    Because a silence reaches back at most 2 s before the moment it's known, and minutes stay open for the 120 s
    horizon, a silence never revises a sealed minute. Time the sender wasn't running is cut out as unmeasured.

  Reply silence matches the report script's measure: the gap between replies arriving, measured to the
  millisecond. A 5.7 s silence holding only three late sends counts as 5.7 s impaired. For DNS and Web, a failed
  attempt impairs the time from that attempt to the next, within its freshness limit.
- **slow:** on time, but over the probe's slow threshold. Defaults: 50 ms for the LAN gateway, 500 ms beyond it.
- **unknown:** no fresh observation. Causes:
  - an unmeasured gap;
  - an undiscovered first hop;
  - a DNS or Web result older than 2× its interval.

**Unknown counts for nothing.** It never adds to a failure quorum and never counts as clean recovery.

### Impairment intervals, then incidents

1. An **interval** is a stretch of time where the quorum below holds, found by sweeping over every probe's
   interval endpoints. Exact times (not 10-second windows or ticks) mean a 5-second gap is never missed, and two
   isolated misses at different moments don't add up to a failure.
   - **Internet quorum:** at least 2 internet targets impaired at the same moment, out of the 2 or more with a known
     state. With fewer than 2 known, the quorum is **unknown**, never "one provider." The only exception is
     **replay mode**, used for the old single-target logs, where the 1 target decides and incidents are marked
     "single target." It is a flag on the replay tool, never on in the service.
   - **Gateway:** the gateway impaired **and** the internet quorum impaired at the same time. Gateway loss alone,
     while the internet is fine, is the router answering pings slowly. It is shown on its tile, but it is not an
     incident.
   - Minute and hour buckets get each interval's **overlap with the bucket, in milliseconds**. An interval
     crossing a minute boundary is split between the two minutes, not rounded into either.
2. An **incident** is an interval of at least 5.000 s of elapsed time (`INCIDENT_MIN_S`, matching the report
   script's default gap).
   Intervals separated by less than 30 s of clean, known time (`INCIDENT_MERGE_S`) are merged. Unknown time
   between two intervals neither merges nor separates them: they merge only if the **known** clean time between
   them is under 30 s. The merged incident reports its wall-clock span, its impaired seconds and its unknown seconds.
3. **Every incident type and its rules:**

   | Type | Opens | Closes |
   |---|---|---|
   | Internet (Home network / Beyond the router / Locality undetermined) | Quorum interval ≥ 5 s | 30 s of known clean |
   | One provider | 1 target impaired ≥ 30 s, the others known and ok | 30 s clean. Listed separately; not counted against the ISP. |
   | DNS / Router DNS | 2 attempts in a row fail (20 s) | 2 attempts in a row succeed |
   | Web | 2 attempts in a row fail (60 s) | 2 attempts in a row succeed |
   | Slow period | Internet targets' median RTT over the slow threshold for 2 min | 2 min under it |

   When an Internet incident is open, DNS and Web failures inside it are folded into it, not opened separately.
4. **Alerting is not phase 1.** Phase 3's Home Push alert gets its own debounce, so tuning alerts never changes
   what counts as an incident.

### An incident's life: detected, finalized, clipped

Closing an incident on the page and recording it for good happen at different times:

1. **Detected close:** by the type's own closing rule (the table above). The page shows the incident as ended.
2. **Finalized:** once the horizon (120 s) has passed for the last packet inside the incident. Its counts are
   recomputed from final outcomes. A late reply can turn a "lost" into a "late," but both are impaired, so the
   interval itself never changes. Only now does the journal record the incident as closed.
3. **Clipped:** at the incident end + 10 minutes + the horizon, so the clip's 10-minute tail is complete and
   final. The clip job is written to the journal when the incident is finalized, and it survives restarts.
   Clip jobs run on their own timer, once due. Day close and startup run only jobs that are both finalized and
   past their due time, never early. **Retention never deletes raw data that a pending clip job needs.** The clip
   reader handles raw days in both plain and gzipped form, so day close can gzip a day that a clip still needs.

### The verdict: where it was measured, and the evidence

Each incident, and the live banner, gets a **verdict**. It names the first layer that failed, working outward from
the home server:

| Verdict | When |
|---|---|
| **Home network** | Gateway and internet quorum impaired together. The home server can't reach past the router at all. |
| **Beyond the router** | Gateway ok; internet quorum impaired. |
| **Locality undetermined** | Internet quorum impaired, but the gateway's state is unknown for those seconds. |
| **One provider** | Exactly 1 of 3 internet targets impaired; the others ok. Not counted against the ISP. |
| **DNS** | Pings ok, but every resolver fails a lookup. If only the router's resolver fails: **Router DNS**. |
| **Web** | Pings and DNS ok, but HTTPS fails. The failing step is recorded. |
| **Slow** | Nothing impaired, but the internet targets are slow. |

A **Beyond the router** incident also gets an **ISP first hop** finding. It is computed over the incident's
impaired seconds, and a finding is made only when the evidence covers enough:

- **Coverage rules.** These must all hold, or the finding is **Undetermined**:
  - The first hop's state is known for at least 90% of the incident's impaired seconds.
  - It is known for at least 90% of the 10-minute baseline before the incident, at least 540 s.
  - It is the **same validated hop**, with the same default route, throughout both stretches.
- **First hop also silent:** the first hop's packets were **lost** (no reply at all, not late) in at least 80% of
  the impaired seconds, **and** it answered normally (99% or more) in the baseline. Points toward our line: the
  router's WAN side, the modem, the coax, or the ISP's first router.
- **First hop also delayed:** its replies came, but late, in at least 80% of the impaired seconds. Points the same
  way, more weakly.
- **First hop answering:** it was ok in at least 80% of the impaired seconds. Points past our line.
- **Undetermined:** anything else, including a first hop that was already flaky in the baseline.

Every finding prints its evidence: "known for 31 of 32 s; baseline 600 of 600 s answered."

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

### The household answer: "Is the internet down?"

The incidents above are the evidence. The household needs one plain answer, worked out from them every 2 s. Every
status says only what its evidence shows, and **that evidence must be fresh now**. An open incident whose
supporting probes have gone unknown doesn't qualify for its row. **The first row whose evidence holds wins:**

| Status | Evidence needed | What the page says (examples) |
|---|---|---|
| **Home network problem** | An open Internet incident, with the gateway's state fresh, and one of two cases. **Silent:** the gateway in a live reply silence, and **no** internet target replying: every known internet target silent, at least 2 of them. **Slow:** the gateway answering, but late. A silent gateway while any internet reply still arrives is the router ignoring pings, not a home network problem, so this row doesn't apply and the rows below decide. | Silent: "Our home network can't reach the router, so Home Watch can't check the internet past it. Started about 3:42 pm." Slow: "The connection to our router is very slow, so the internet will seem slow or broken too. Started about 3:42 pm." |
| **Down** | An open Internet incident, with at least 2 internet targets in a **live reply silence** (no reply arriving at all) for the last **30 s**. Shorter stalls are "stalling now" under Unreliable: two days of real data had 91 stalls of 5 s or more that nobody in the household noticed, so a 5 s threshold would have said "down" for most of them. This uses the live silence signal, not "lost," which is only final after the 120 s horizon. | Beyond the router: "The internet is down. It seems to have started at 3:42 pm, 12 minutes ago. Our home network is fine: the problem is past our router." Locality undetermined: "The internet is down. It seems to have started at 3:42 pm. Home Watch can't tell yet whether it's our network or past it." |
| **Websites not loading** | An open DNS or Router DNS incident whose **latest** DNS attempt failed and is fresh; or an open Web incident whose **latest** Web attempt failed and is fresh, **with** fresh, working pings and DNS. After the first success, the row stops matching, even while the incident waits for its second success to close. That's what lets the Web sentence claim "connected" and "lookups work." | DNS: "Connected, but looking up website names is failing, so most websites won't load. Started at 3:42 pm." Router DNS: "Connected, but the router's name lookups are failing. Devices using other DNS may still work." Web: "Connected, and name lookups work, but secure websites aren't loading. Started at 3:42 pm." |
| **Unreliable** | An active Unreliable run (below) | Stalling now: "The internet is stalling right now: replies are taking 12 s. It seems to have started at 3:42 pm." Otherwise: "The internet is unreliable since 3:42 pm. It keeps stalling: 4 times in the last 15 minutes, the longest 32 s. Some replies took over 30 s." |
| **Slow** | An open Slow period | "The internet is working, but slow. Replies take about 1.2 s (usually 25 ms)." |
| **Not measuring** | The internet quorum is unknown (fewer than 2 internet targets with fresh results) and nothing above holds | "Home Watch can't tell right now. It isn't getting enough measurements." |
| **Working** | The internet quorum is known, and nothing above holds | "The internet is working." If there was a problem in the last 24 h: "Last problem: 2:14 pm today, 30 s." |

Not measuring sits low on purpose (except as described under Runs). An outage seen by 2 targets is reported even if other probes are unknown, and
Working is never shown without a known quorum.

**Unreliable triggers.** Only the **internet quorum** counts. A slow reply from the ISP first hop or from one provider
alone never makes the internet "unreliable." Each trigger has its own start time:

| Trigger | Start time |
|---|---|
| Any open Internet incident that isn't Down, **with the internet quorum known now** ("stalling now"): some replies arrive, late, or one target is silent while another is late. An open incident whose quorum has gone unknown (a sender gap) doesn't fire this trigger. | The incident's start |
| 2 or more Internet incidents in the last 15 min | The first of them |
| At least 2 internet targets with a reply over the degraded threshold (default 10 s) within the same 10 s | The arrival of the first qualifying reply |
| Quorum-impaired time is 5% or more of known time over the last 15 min | The first impaired moment in that window |

**An open Internet incident with a known quorum is always Home network, Down or Unreliable**, never Working: the
first trigger catches every one the rows above don't. With the quorum unknown, it shows Not measuring.

**Runs:**

- A **run** starts with the first trigger. Its "since" is the earliest start among its triggers.
- It stays active, and the row keeps matching, until **15 minutes of measured quiet**: the internet quorum known and
  no **fresh** activity for that whole time. Fresh activity is an open stall, quorum impairment, or a reply over the
  degraded threshold arriving. The windowed triggers (2 stalls in 15 minutes, the 5% loss share) start a run but don't
  keep it going; otherwise a run would last until their windows emptied plus another 15 minutes, about half an hour
  after a single pair of stalls. Triggers from before a run ended never start the next one.
- Unknown time pauses that count; it never adds to it. A sender gap can't end a run by letting its triggers age out.
- **Whenever the internet quorum is unknown, Unreliable never shows**, whichever triggers are still inside their
  window. The page shows Not measuring, and the run is kept.
- When the run ends, "Steady again since" is the **first measured moment after the last fresh activity**. If that
  activity ended during a sender gap, it is when measurement resumed, never a time inside the gap.

- **"Seems to have started."** Start times are the first impaired moment, not the moment of detection. The page says
  "seems to" because the first seconds are confirmed only after the fact.
- **Recovery is said once, in words that fit what happened.** For 30 minutes after a status ends, Working reads one
  of:
  - after Down: "Back since 3:54 pm, after 12 minutes down."
  - after Unreliable: "Steady again since 3:54 pm, after 25 minutes of stalls."
  - after Websites not loading: "Websites loading again since 3:54 pm."
- **The wording is fixed text with numbers filled in** (`lib/status-text.js`), never generated. The worst reply is
  named in seconds ("some replies took over 30 s") when it is over the degraded threshold.
- The degraded threshold, the 15-minute window and the 5% level are tunable like the other thresholds.

### Tuning

Every threshold above starts at its default. Parents change them in a **Settings** section of the page,
which writes `live/settings.json`.

- Changes apply from that moment on. Past incidents are not re-judged.
- Every incident stores the thresholds it was judged with. A report spanning a change says so.
- Settings are validated against fixed ranges. Late, for example, must be 0.5–10 s, so a typo can't hide every
  incident.

## Storage

Three directories, all inside the checkout and git-ignored. Every record carries its node id. All timestamps are
stored in UTC, as epoch seconds, and shown in the household timezone.

```
raw/                              working set; the source of truth for the last 30 days; not backed up
  YYYY-MM-DD/<probe>.csv          sent + final records per send; closed days gzipped; 30 days
  YYYY-MM-DD/_context.ndjson      what replay needs to judge those days: a start-of-day checkpoint (settings,
                                  validated hop, default route), then route and first-hop changes, hop
                                  validations, settings changes, sender starts and stops; same retention
live/                             written continuously; not backed up
  minutes/YYYY-MM-DD.ndjson.gz    per minute per probe (fields below); 90 days
  hours/YYYY-MM.ndjson.gz         per hour per probe, same fields; forever
  clips/<incident-id>.csv.gz      raw outcomes, all probes, 10 min before to 10 min after an incident; forever
  incidents.ndjson                journal: open / update / merge / finalize / clip-job records, stable ids; forever
  events.ndjson                   first-hop changes, egress IP changes, restarts, gaps, clock jumps; forever
  notes.json  settings.json  heartbeat
history/                          published snapshots of live/; the only backed-up directory (storage.paths)
  snap-<id>/                      one complete snapshot: live/'s layout minus heartbeat, plus manifest.json
                                  (snapshot id, watermark, and the settings, validated first hop and default route in force) and COMPLETE
```

Home Base takes single simple names in `storage.paths`, so `history` is the only one listed.

### What a minute or hour stores

Exact counts, plus a mergeable histogram so that long-range percentiles stay honest:

- **Per probe:**
  - the counts: sent, on time, late, lost, error, unmeasured, known seconds, impaired seconds, slow seconds;
  - the exact `minRtt` and `maxRtt`, since a histogram can't recover the true worst;
  - `hist`: replies (on time plus late) per fixed RTT bucket, sparse. There are 48 log-spaced buckets with fixed,
    documented edges from 0.1 ms to 90 s; the last bucket is open-ended. Percentiles report the bucket's
    upper edge.
- **Per bucket, from the classifier:** quorum-impaired seconds, quorum-known seconds, and seconds per verdict.
  Per-probe counts can't show that two providers failed in the **same** second, so these come straight from the
  classifier.

Hours and report ranges are built by **adding** minutes, never by averaging percentiles:

- **Availability** is known seconds not impaired, divided by known seconds. Unmeasured time is reported separately,
  never counted as up or down.
- **Percentiles** from histograms are labeled "approx." in reports. Exact percentiles appear only for ranges raw
  data still fully covers.
- **Custom ranges on the hour tier** are rounded outward to whole hours. The report prints the rounded bounds and
  the actual coverage.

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

- **A minute is written once it's final:** after the horizon (120 s) has passed for its last packet. A 55-second reply
  therefore lands in its own minute, never revises a written one, and never reopens a closed day. Until then the
  live page reads the open minutes from memory.
- **Closing a day** happens at 00:05 household time plus the horizon. It runs in this order, and each step is safe
  to repeat:
  1. write the day's hours from its final minutes;
  2. gzip the day's raw files;
  3. delete what has aged out of each tier, except raw that a pending clip job needs.

  Day close cuts no clips; clip jobs run when due (see "An incident's life").

  A day whose close didn't finish is closed again on the next start.
- **Clips are cut by their clip jobs** (see "An incident's life"). On start, pending clip jobs that are finalized,
  past their due time, and whose raw data still exists, run. Jobs not yet due wait for their timer. Any whose raw
  data is gone are marked "clip unavailable."
- **Days and DST.** A day is a household-timezone calendar day: 23, 24 or 25 hours. Hour buckets are UTC hours,
  labeled in the household timezone. The heatmap shows a DST day's repeated hour twice.

### Writing safely

- **One writer.** All writes go through one serialized queue in the process: samples, incident journal, notes,
  settings, compaction.
- **Incidents are journaled.** An incident is recorded when it opens, updated every 30 s while open, finalized, and
  given a clip job. Merges are new journal records, never rewrites. On start, the journal is replayed. An incident
  left open by a crash is closed at the last heartbeat and marked "closed at restart."
- **Readers tolerate a torn last line** in any append-only file, and skip it.
- **Closed files are immutable.** A gzip or a compaction writes a temp file, `fsync`s it and renames it into place.
  `notes.json` and `settings.json` are written the same way.

### Backups: a published snapshot

Home Base backs up by running `tar` over each storage path while the app runs. If a file changes during the read,
`tar` exits non-zero, and Home Base never writes the archive's completion marker. That backup fails cleanly
instead of saving a torn copy. So the backed-up directory must almost never change:

- **The app never writes `history/` directly.** It writes `live/`. A publish never edits a snapshot in place. It
  builds a whole new one, then switches over in one step:
  1. Write an intent record to `live/`: "publishing snap-<id>". `fsync` it.
  2. Build `live/.staging-<id>/`, **outside `history/`**, so nothing in `history/` changes until step 4. Unchanged
     files are hard links to the previous snapshot's files (immutable, so this is safe and costs no space); changed
     files are copies. Write `manifest.json`, then `COMPLETE`.
  3. `fsync` every new file, `manifest.json`, `COMPLETE`, every newly made directory inside the staging tree, and
     the staging directory itself.
  4. Rename it to `history/snap-<id>`. Both are in the checkout, on the same filesystem, so this is atomic.
     `fsync` `history/`.
  5. Record in `live/` the published id and the new snapshot's fingerprint (below). `fsync` it.
  6. Delete snapshots older than the previous one, and `fsync` `history/`.
- **A snapshot is valid only if it has `COMPLETE`.** A publish interrupted at any step leaves the previous snapshot
  intact. Staging never sits in `history/`, so a backup never contains a half-built one. On start, leftover
  `live/.staging-*` directories are deleted.
- **Publishes are rare and short:** hourly, after day close, and after a note or settings change. History is small
  (about 10 MB), and unchanged files are hard links, so a publish takes about a second.
- **Restore makes the restored snapshot authoritative**, whether it is older or newer than `live/`. Detection
  doesn't compare ages:
  - **The signal is each snapshot directory's fingerprint:** its inode and its **ctime** (status-change time, to
    the nanosecond), recorded in step 5 right after the rename. After that the app never touches a published
    snapshot directory. Hard-linking its files into the next staging tree changes those files' ctimes, not the
    directory's. So the fingerprint never changes on its own.
  - **Why it detects a restore:** Home Base's restore deletes `history/` and extracts the backup fresh. Every
    snapshot directory is re-created with a new ctime, because `tar` can restore modification times but can never set
    a ctime. A restore is therefore detected even when the restored snapshot has the same id as the current one.
  - **On start**, the app looks at the newest valid snapshot in `history/`:
    - Its name and fingerprint match what `live/` recorded: nothing happened, so carry on.
    - It is the snapshot named by the last intent record, with no fingerprint recorded yet: the app's own publish
      was interrupted between steps 4 and 5. Record its fingerprint and carry on.
    - Anything else means `history/` was replaced from outside: a restore.
  - **A false alarm costs little.** If something else ever re-creates a snapshot directory, the app falls back to
    that snapshot and rebuilds from raw. Every note and settings change is published at once, so nothing the operator
    wrote is lost.
  - The app then copies that snapshot over `live/`: notes, settings, incidents, minutes, hours, clips and events.
    Anything in `live/` after the snapshot's watermark is discarded.
  - It **rebuilds everything after the watermark by replaying `raw/`**, which holds the last 30 days. The replay
    starts at the later of the watermark and the oldest retained raw day. It is seeded with the settings, first hop
    and default route in force at that moment: from the snapshot's manifest, or, if the watermark is older than retained raw, from
    that day's **checkpoint**. Every `_context.ndjson` begins with a checkpoint: the settings, validated hop and
    default route in force at the day's start. It then applies each day's
    `raw/…/_context.ndjson`: route and hop changes, validations, and settings changes, each at the moment it
    happened. That file lives with raw, so the restore doesn't discard it. Rebuilt incidents are marked "rebuilt
    after restore." When the rebuild finishes, the current settings are the restored snapshot's.
  - Time after the watermark with no raw data is marked **unknown**.
  - Notes and settings changed after the watermark are lost: the one honest limit, which the page states after a
    restore.
  - A durable marker in `live/` records the restore once the rebuild finishes. A crash midway restarts the rebuild.
- **Updates.** Home Base updates the checkout through git and leaves ignored files alone. All three directories are
  git-ignored, so they survive updates, and they are removed with the checkout on uninstall. PR 10 confirms this on
  a test host through Home Base's managed update path.

## The page

One page, mobile first (390 px up), all assets relative so it works under `/watch/`. The page polls
`GET api/status` every 2 s. No chart library: charts are hand-built inline SVG.

1. **The answer:** the household status (above) in large type, with its color and sentence. It is readable by a kid
   on a phone without scrolling or knowing what a ping is. Below it, in smaller type for the operator, is the
   technical verdict. Example: "Beyond the router since 15:42:07 · ISP first hop also silent."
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
6. **Notes:** a dated timeline. Parents (tailnet mode) or the `ADMIN_TOKEN` holder (local mode) add a note with a time (default now) and text. Examples: "New modem
   installed", "ISP chat: notated, tech visit if it continues", "Digging near the service box (approx.)". Notes
   appear as markers on the strips, the heatmap and the reports.
7. **Settings:** thresholds and the first-hop override. Parents only in tailnet mode; the `ADMIN_TOKEN` holder in local mode.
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
3. **Daily impaired-minutes bars** and **impaired minutes by time of day** (24 bars; the live page keeps the day-by-hour heatmap), drawn as vectors.
4. **Notes timeline**, if included.
5. **Method and limits:**
   - which probes, at what rate;
   - what each verdict and finding means;
   - the two cautions above;
   - unmeasured time, listed as "not measured."

Charts with no data render as a labeled empty frame. Long incident tables paginate with repeated headers.

### What reports contain

**One export schema, shared by every CSV kind and the PDF.** `lib/export.js` holds an allowlist of fields. A
report is built from that allowlist only, never by dumping stored records, so a new stored field can't leak by
accident.

- **Never exported:** tailnet host names, LAN addresses beyond the LAN gateway, the ISP first hop's address, and
  free-text error messages. A failure exports only its step (`dns`, `connect`, `tls`, `http`, `send`).
  - Every probe is named by a fixed label: "LAN gateway", "ISP first hop", "DNS via router", "Web A", "Web B".
  - An internet target is named by its address only if it is on the built-in list of well-known public resolvers
    (1.1.1.1, 8.8.8.8, 9.9.9.9). A target configured in `.env` that isn't on that list exports as "Internet
    target N."
  - A first-hop change appears as "observed first hop changed", without either address.
- **Off by default, each a checkbox on the report form.** On the API, each is on only for exactly `ip=1` or
  `notes=1`. A missing flag, `0`, `false` or anything else means off.
  - **Egress IP:** the observed address and its changes, because the ISP may want it to match the account.
  - **Notes:** free text, which can hold names or account details. The form lists the notes that will go in. A note
    is the operator's own words, so when included it is exported **verbatim**: the "never" rule covers what the app
    generates, not what the operator chose to write.
- Tests make direct requests for every CSV kind and the PDF, with the flags missing, `0`, `false` and `1`. They
  check that no address outside the allowlist appears in the output.
- The live page, which only the household can reach, does show the addresses.

### Report generation doesn't disturb collection

- Only one report runs at a time; a second request gets "busy, try again shortly."
- The PDF is built in a `worker_threads` worker. The collector's event loop only streams CSV, with backpressure.
- A test runs the largest allowed export (7 days of `samples.csv` plus a 90-day PDF) during collection. It checks
  that no packet loses its outcome and that no child is restarted for stalling.

## Who can see it

### Access modes

The page has one address: the one Home Base publishes the app at (`APP_PUBLIC_URL`, under `/watch/`). nginx serves
it there and passes requests to the app's Unix socket. There is no separate LAN listener in phase 1. Local and
tailnet are two ways of deciding **who** is asking at that one address, not two routes.

Home Base installs every app in **local** mode. An administrator can later switch it to **tailnet** mode on Home
Base's Network page. The catalog says `identity: 'tailnet'` (which offers that switch) only in PR 10, after the
app implements both modes.

- **Local mode** works like Home Drop:
  - The page and reports are readable by anyone who can reach the host.
  - Notes and settings need `ADMIN_TOKEN`, a generated secret in `.env`. The page asks for it once and keeps it in
    the browser.
- **Tailnet mode** works like Remind Me, through sovereignAuth:
  - Every request but `api/health` and static assets needs a household member with access to Home Watch. **Every
    member has access by default, kids included.** The catalog doesn't mark the app administrator-only, so Home
    Base's directory grants it to everyone. Home Watch keeps no list of its own people to link members to: being
    in the household is enough to read. The one exception: a member Home Base has given an explicit app list that
    leaves out Home Watch can't open it.
  - **Who writes:** the directory's **role**, read on every request. Members with the `parent` role write notes and
    settings; everyone with access reads. Home Base's separate administrator flag is not used: "parent" is the one
    writer rule, as in the other suite apps. In local mode, the writer is whoever holds `ADMIN_TOKEN`.
  - Writes are JSON from the app's own origin only.
  - Identity is trusted only over the managed Unix socket.

`api/health` returns only `{ ok, collector: { alive, lastSampleAgeS } }`, never addresses or verdicts.

### Reaching the page while the WAN is down

This is the app's reason to exist, so it is tested rather than assumed.

- **At home:** phones already on the tailnet reach the home server directly over the LAN with their cached keys. No
  coordination server is needed for an existing connection. This is a **release gate**, tested in both access modes:
  unplug the WAN, then open a fresh page at the published address from a phone on home Wi-Fi.
- **From away:** reachable only while the home internet works. When it doesn't, nothing at home is reachable,
  which is the expected limit. The page explains what it saw once it is reachable again.
- **If the offline test fails** in tailnet mode, phase 1 stops and the operator chooses. One choice is an
  unauthenticated, read-only verdict page on the LAN that shows no addresses. The other is to accept the limit.

## API

| Method | Path | Who |
|---|---|---|
| GET | `api/health` | Open, minimal (above) |
| GET | `api/status` | Readers. Returns the household status (status, sentence, since), the verdict, tiles, the last hour, and outstanding packets. |
| GET | `api/history?from&to` | Readers. Returns minutes or hours, incidents, events and notes for the strips and heatmap. |
| GET | `api/incidents/:id/clip` | Readers |
| GET | `api/report.csv?kind&from&to&ip&notes` / `api/report.pdf?from&to&ip&notes` | Readers |
| POST/DELETE | `api/notes` | Writers |
| GET/PUT | `api/settings` | GET: readers. PUT: writers. |

## Home Base

The catalog entry `home-watch` is modeled on Home Drop and Remind Me:

- Node runtime; `listen: 'unix'`; `identity: 'tailnet'`; `preferredPort: 3014`; mounted at `/watch/`.
- **No `identity.defaultAccess`**, so every household member gets access, kids included.
- `database: none`; `storage.paths: ['history']`, the published snapshot (see Storage). `raw/` and `live/` are
  unlisted.
- `api/health` for both liveness and readiness. It is healthy while the collector runs, **whatever the WAN is
  doing**: the monitor must stay up during the outage it measures.
- `config.env`:
  - `ADMIN_TOKEN: '{{secret1}}'`, `HOUSEHOLD_TIMEZONE`, and `APP_PUBLIC_URL: '{{externalUrl}}'`. Tailnet mode's
    same-origin guard needs the last one;
  - retention days and the horizon, preserved across reinstalls.
- Notes say the host needs `python3` (3.8 or later) and `iputils-tracepath`, and a `ping_group_range` that covers
  the app's group.
- **Preflight** fails the install with a clear message if the range excludes the app's group, or if `python3` or
  `tracepath` is missing.

## Build slices

These are kept to a few files each. Each PR gets a Codex review.

| PR | Repo | What |
|---|---|---|
| 1 | homeWatch | This plan. |
| 2 | homeWatch | Scaffold, `.gitignore` (`raw/`, `live/`, `history/`, `.env`, exports), `bin/icmp-sender.py` (the sender), `lib/ping-probe.js` (spawn, read events, the ledger, sent and final records, horizon, restarts, unmeasured gaps), `api/health`. The sender is tested against the LAN gateway, and against a target that never answers. |
| 3 | homeWatch | `lib/classify.js`: millisecond interval states and the sweep, reply silence, quorum, intervals, every incident type, the incident life, verdicts, the first-hop finding, late bursts. Also the replay tool with its replay-mode flag. |
| 4 | homeWatch | `lib/store.js`: raw, minutes with histograms and classifier counts, incident journal, clip jobs, heartbeat, the writer queue, torn-line recovery. |
| 5 | homeWatch | `lib/compact.js` and `lib/publish.js`: final minutes, day close, hours, clips, retention with clip pins, idempotent re-close, the `history/` snapshot, rebuild after restore. |
| 6 | homeWatch | First-hop discovery, retention of the validated hop, the override, DNS and Web probes, egress IP and events. |
| 7 | homeWatch | The page, the household answer (`lib/status-text.js`), `api/status`, `api/history`, the Unix socket listener, local and tailnet access (sovereignAuth guard). |
| 8 | homeWatch | Notes, settings, the export schema, the CSV reports. |
| 9 | homeWatch | The PDF report in a worker. |
| 10 | homeBase | **Last, once the app implements both access modes:** the catalog entry, preflight, tests, and the host checks. Those are ping inside the generated unit, all three data directories surviving a managed update, and an in-place restore across a day close. |

## How we'll know it works

- **Replay the recorded day, in replay mode, with one oracle per detector:**
  - **Reply silence:** every gap of 5 s or more that the report script finds, including the 5.7 s gap that holds
    only three late sends, appears as a single-target, beyond-the-router incident. The first-hop finding is
    undetermined, since the old logs have no first hop.
  - **Per-send outcomes:** lost and late counts match an independent count over the log's sequence numbers.
  - **Late bursts:** the observation fires at 15:01:40–49.
- **Synthetic fixtures** cover everything the old logs can't:
  - multi-target quorum;
  - gateway loss without internet loss (no incident);
  - each first-hop finding;
  - a 5-second gap inside one second boundary;
  - two isolated misses (no incident);
  - a slow period;
  - unknown time (neither failure nor recovery), and unknown time between two intervals (merge rule);
  - two internet targets unmeasured while one fails (quorum unknown, not One provider);
  - the gateway unknown during a quorum (Locality undetermined);
  - sparse first-hop coverage (Undetermined), and a hop change inside the baseline (Undetermined);
  - an incident whose last packet settles after its detected close (finalized counts), and an incident ending at
    23:58 (its clip is complete across midnight and day close);
  - a crash with packets outstanding (unmeasured, not lost);
  - DNS, Web and One provider incidents opening and closing at their own cadence;
  - every household status and its transitions (Down → Back since; a run of stalls → Unreliable → Working after
    15 quiet minutes), with the exact sentence and start time each produces;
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
- **Backup and restore, on a test host through Home Base:**
  - a backup taken during a publish either completes or fails cleanly;
  - an **in-place** restore of an older backup across a day close leaves notes and settings at the snapshot,
    rebuilds minutes and incidents after the watermark from raw, and marks them "rebuilt after restore."
- **In a browser at phone width:**
  - the live page, read by a kid on their own phone signed in as themselves in tailnet mode;
  - each household status, from fixtures, checked for its sentence and start time;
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
4. **Thresholds:** start with the defaults, and parents tune them from the page.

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
| Nested backup paths unsupported | Separate `history/` (backed up) and unlisted `raw/`. `raw/` surviving updates is checked in PR 10. |

**Codex round 2** asked for changes. It marked four round-1 findings resolved and the rest partly resolved. What
changed:

| Finding | Change |
|---|---|
| ping can't give a per-send ledger; a crash loses outstanding sends | ping's sequence space is the ledger: a sequence never seen is unmeasured. Send times come from `-D` lines, never the nominal schedule. Outstanding and final records go to raw. Outstanding at a crash becomes unmeasured, not lost. Open minutes are rebuilt from raw. |
| The 5.7 s gap in the real log was missed by the per-send rule; quorum and verdict gaps; incident types without rules | A reply-silence check feeds "impaired," with one replay oracle per detector. Single-target quorum only in replay mode. A Locality undetermined verdict. Unknown-time merge rule. Open and close rules for every incident type. |
| Incident and day close could publish incomplete data | The incident's life: detected close, then finalized after the horizon, then clipped at end + 10 min + horizon. Clip jobs in the journal. Retention pins raw needed by pending clips. |
| Home Base backs up and restores live files | `live/` is written continuously. `history/` is a rarely changing published snapshot with a watermark, the only backed-up path. A colliding backup fails cleanly. An in-place restore rebuilds post-watermark data from raw. A test exercises restore across day close. |
| Sparse first-hop evidence could still yield a finding | 90% coverage required for both the incident and the baseline. Same validated hop and route throughout. Silent (lost) separated from delayed (late). The evidence is printed. Rules for keeping a validated hop and suspending a pin. |
| The compacted schema couldn't give exact worst RTT, same-second quorum counts, or clean range edges | Exact min and max RTT, known seconds, and classifier-level per-bucket counts. Fixed histogram edges. Hour-tier ranges rounded outward and disclosed. |
| No deployable origin or LAN route; catalog before the app | One address (`APP_PUBLIC_URL` through nginx and the socket). `APP_PUBLIC_URL: '{{externalUrl}}'` in the catalog. Home Base PR moved last. The unplugged test is a release gate in both modes. |
| Disclosure needs one contract for both formats | `lib/export.js` allowlist shared by every CSV and the PDF. Unlisted targets are anonymized. No free-text errors. Opt-ins only on exactly `=1`. Direct-request tests. Opted-in notes are exported verbatim. |

**Codex round 3** asked for changes. It found the schema, export allowlist and `APP_PUBLIC_URL` fixes resolved.
What changed:

| Finding | Change |
|---|---|
| Restoring an **older** backup skipped the rebuild | Restore is detected by snapshot id, not by age. The restored snapshot always becomes authoritative. Replay uses the snapshot manifest's settings and first hop. Uncovered time is unknown. A durable restore marker lets a crashed rebuild resume. |
| An interrupted publish could be backed up as a clean mix | Each publish is a whole new `snap-<id>/` (hard links plus changes) with a manifest and `COMPLETE`, switched in by atomic directory rename. Staging directories and snapshots without `COMPLETE` are ignored on restore. |
| `ping`'s text output can't give exact send times or results | `ping` is replaced by `bin/icmp-sender.py`. It uses unprivileged ICMP sockets (the same `ping_group_range` requirement), stdlib only, and prints a JSON record per send (time and result) and per reply. Old `ping` logs go through the replay tool as replay-flagged events. |
| The whole-second tick grid can't hold a 5.7 s silence exactly | Impairment is kept as millisecond-timestamped intervals. Quorum is found by sweeping interval endpoints. The 5 s minimum is on elapsed time. Buckets get each interval's overlap in ms. |
| A failed rediscovery could drop the first hop mid-outage | The last validated hop is probed through silence. Rediscovery is skipped during Internet incidents. The hop is replaced only on a route change, a newly validated hop, or 7 days of failed rediscovery outside incidents. |
| Close and clip timing conflicts | Detected close follows each type's own rule. Clip jobs run on their own timer only once finalized and due. Day close cuts no clips. |

**Codex round 4** asked for changes. It confirmed the sender, the first hop probed through silence, and the
incident life. What changed:

| Finding | Change |
|---|---|
| Reply silence needed a second reply, so it could revise a sealed minute | A silence opens once 2 s pass without a reply and grows with measured time. It reaches back at most 2 s, inside the 90 s horizon. |
| The snapshot publish had a durability gap | Intent record first. Files, manifest, `COMPLETE` and the staging directory are `fsync`ed before the rename. `history/` is `fsync`ed after it, then the published id and identity are recorded. |
| Snapshot id alone couldn't detect a restore | `history/`'s device, inode and ctime are the signal (Home Base's restore deletes and re-extracts; `tar` can't set a ctime). The intent record explains the app's own interrupted publish. A false alarm costs little. |
| Restore discarded the events replay needs | `raw/…/_context.ndjson` keeps route, hop, validation, settings and sender events beside the raw samples, with the same retention. |
| Nits | Probe table says ICMP echo. PR 3 says interval states. Startup clip jobs run only when due. |

**Codex round 5** asked for one change. It confirmed reply silence, the publish order and the replay context.

| Finding | Change |
|---|---|
| A crash while staging inside `history/` changed its ctime and looked like a restore, discarding a note | Staging moves to `live/.staging-<id>/`, renamed into `history/` in one step. The restore signal is each snapshot directory's inode and ctime, which only a re-extraction changes. The start-up rule: matching fingerprint, the intent's unrecorded snapshot, or a restore. |
| Nits | `fsync` of nested staging directories. A start-of-day effective-state checkpoint in `_context.ndjson`, so replay from an old snapshot isn't seeded with stale settings. |

**Codex round 6** asked for changes. It confirmed the round-5 storage fix.

| Finding | Change |
|---|---|
| "Not measuring" first could hide an outage; Working could show without a known quorum | Each status has its own evidence. Not measuring moves below the incident statuses. Working requires a known quorum. |
| Sentences overstated the evidence | Down requires silence, not just late replies. Late-but-arriving is "stalling now" under Unreliable. Locality undetermined makes no claim about the home network. Separate DNS, Router DNS and Web sentences. |
| Unreliable could fire on one probe; no start time without an incident | Only the internet quorum counts. A trigger table, each trigger with its own start time. Run rules. |
| Writer rule conflicted (parents vs administrators) | One rule: the directory's `parent` role writes; `ADMIN_TOKEN` in local mode. |
| Nits | Explicit app lists noted as the exception to household access. Recovery wording per status. Default route in the snapshot's replay seed. |

**Codex round 7** asked for changes.

| Finding | Change |
|---|---|
| Down relied on "lost," which is final only after 90 s | Down uses the live reply-silence signal: 2 internet targets with no reply arriving for the last 5 s. |
| Working could show during an open Internet incident | Any open Internet incident that isn't Down is an Unreliable ("stalling now") trigger. An open Internet incident is always Down or Unreliable. |
| Incident rows could claim more than fresh evidence shows | Every row needs fresh evidence. Home network has silent-gateway and slow-gateway sentences. The Web row needs fresh working pings and DNS. |
| The Unreliable row and recovery used different clocks; a gap could end a run | A run ends only after 15 min of measured quiet. Unknown time pauses the count. A paused run with no trigger shows Not measuring. "Steady again since" is when the last trigger cleared. |
| Nits | The late-reply trigger starts at the first qualifying reply's arrival. Writers qualified by mode on the page. "Validated first hop" in the manifest. |

**Codex round 8** asked for changes.

| Finding | Change |
|---|---|
| A sender gap could show "stalling now" with no fresh data | The stalling trigger needs the quorum known now. An open incident with an unknown quorum shows Not measuring. |
| A silent gateway can still forward traffic | The Home network row's silent case also needs the internet targets silent. A silent gateway with internet replies arriving falls to the rows below. |
| "Steady again since" could point into a gap | It is the first measured moment after the last trigger cleared. |
| Nits | "Always Home network, Down or Unreliable" with a known quorum. The DNS and Web rows follow the latest attempt, so the banner clears on the first success. |

**Codex round 9** found two contradictions, both fixed. The operator then closed the review.

| Finding | Change |
|---|---|
| An unknown quorum could still show Unreliable through a windowed trigger | With the quorum unknown, Unreliable never shows: Not measuring does, and the run is kept. |
| Home network silent case vs one internet target still replying | The silent case needs no internet target replying (every known one silent, at least 2). Any internet reply sends the decision to the rows below. |
