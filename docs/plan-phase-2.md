# Plan: Home Watch phase 2 — is it the Wi-Fi or the internet?

Status: draft for the operator's review. Revised after Codex round 1 (see the end). Nothing here is built yet.

## Why

Phase 1 answers "is the internet down?" from one wired server. The question the household actually asks most
is narrower: **"why is my game lagging?"** When a kid says "lag" or "jitter", the cause is in one of three places:

1. **The device's connection to the house**: almost always the room's Wi-Fi.
2. **The house's internet**, which Home Watch already measures every second.
3. **Beyond us**: the game's own servers, or the route to them.

Home Watch knows (2) at every moment. Phase 2 adds (1): a way to measure the leg from a device in a room to the
home server, and to set the two side by side for the same seconds. If both are clean, (3) is the likeliest
place, though nothing here measures the game's own route.

Phase 2 also adds the **second vantage point** phase 1 promised: a second Home Watch on erebor. When both servers
see the same stall at the same time, it isn't one server's cable, port or network card. That is stronger
evidence for Spectrum.

The router's own admin pages show some of this, but only behind admin credentials, and nobody else in the house
can see them. Home Watch stays the one dashboard everyone can open.

## Decisions

| Question | Decision |
|---|---|
| Names | **Probes** for the small programs on household devices; **Home Watch** for the server. **Check my connection** for the in-browser test. The erebor instance is the **second monitor**. |
| Two tiers | **Tier 1: Check my connection**, a browser page, nothing to install. **Tier 2: background probes**, using only tools each operating system already ships. The check comes first among the room features: it's useful the day it ships and works on every device, phones and iPads included. |
| How probes talk to Home Watch | **They push; Home Watch never connects to a device.** Outbound HTTPS over the tailnet, a batch every 60 s. A device that listens for connections would trigger firewall prompts and look like a backdoor. |
| Who counts as a device | Each probe **enrolls once** with a one-time code a parent creates, then reports with its own device token. The erebor second monitor enrolls the same way, with a code of kind `monitor`. |
| Topology | **Rooms, access points and devices are set up by a parent** in Settings. A measurement belongs to the room of the access point the device is on when that's known, otherwise to the device's home room. Either way it's an estimate of where the device is, and the page says "near" rather than "in". |
| What a probe may do | Measure network timing and read the Wi-Fi link (signal, channel, rate, access point where the OS allows). Nothing else: no process lists, no browsing, nothing about what's being played. See "Not looking like malware." |
| Updates | **No self-update.** A probe never downloads or runs code it wasn't installed with. Home Watch can change its settings (as data), and shows when a probe is out of date; a parent re-runs the installer. |
| Who sees rooms | **Everyone in the household**, like the rest of the page. Device names are chosen by a parent and visible to everyone. Only parents change topology, enroll or remove devices. |
| The household answer | **Unchanged.** The plain-language banner at the top stays about the internet. Rooms get their own section and their own words. |
| Reports for Spectrum | **Rooms stay out of the PDF.** In-home Wi-Fi isn't Spectrum's business. The PDF gains one thing: whether the second monitor saw each incident too. |
| Device credentials and backups | **Credentials are never backed up.** Token digests live outside the published snapshot, so restoring an old backup can't bring back a removed device. A restore onto a new machine means re-enrolling devices. |
| Public IPs | Same rule as phase 1: none in the repo, out of reports by default. Probes learn the home server's **LAN** address from Home Watch at enrollment; it's never in the repo. |

## Tier 1: Check my connection

A kid opens Home Watch on the device that's lagging and taps **Check my connection**. For 30 seconds Home Watch
measures the round trip to that device and back, ten times a second, while recording what the internet was doing
during the same seconds. Then it answers in one sentence.

### What it measures

- **Round-trip time**, timed by the server: Home Watch sends a small numbered message over a WebSocket (below)
  every 100 ms, the page echoes it at once, and the server times the round trip on its monotonic clock. Because
  the server keeps the timings, the page never submits a result; nothing a browser sends can change the verdict.
- **Jitter**: the mean absolute change between consecutive round trips (adjacent messages that both came back).
  This is the number games and speed tests call jitter. It is not RTP's smoothed jitter (RFC 3550). A steady
  30 ms is fine for most games; 8 ms jumping to 120 ms and back is what feels like lag.
- **Spikes**: round trips over 100 ms (the spike threshold, tunable).
- **Gaps**: no echo for 1 s or more.
- **The house internet, same 30 s:** Home Watch's own live readings for those seconds: reply silence, late
  replies, and its median and worst round trip to the internet targets.

### The answer

| Connection to the house | House internet | What the page says |
|---|---|---|
| Clean | Clean | "Your connection to the house is solid, and the internet is fine right now. If your game still lags, the problem is probably past our internet, likely the game's servers." |
| Spiky or gaps | Clean | "Your connection to the house is the problem: 9 spikes over 100 ms in 30 seconds, while the house internet was steady. That's usually Wi-Fi: try moving closer to the access point, or use a cable." |
| Clean | Impaired | "The house internet is stalling right now; your connection to the house is fine." Plus the household banner's sentence. |
| Spiky or gaps | Impaired | "Both: your connection to the house is spiky and the house internet is stalling too." |

The detail (median, jitter, spikes, a 30 s strip with both lines) sits under the sentence for the curious.

"Clean" means: no gap, spikes under 2% of samples, jitter under 10 ms. Those are starting defaults and join phase
1's tunable settings.

**The internet half is provisional for two minutes.** Phase 1 settles a ping's fate only after its 120 s
horizon. The page answers at once from the live readings, says "checking the internet's final numbers", and
updates the sentence when those seconds are final. The saved result is the final one.

### When the check gives no verdict

The check only means something if the messages crossed the home network and nothing else got in the way. It gives
no verdict, and says why, when:

- **The device isn't reaching the house over the home network.** Home Watch asks its own `tailscaled` for the
  caller's peer (`tailscale status --json`): the connection must be **direct**, and the peer's current underlay
  address must be **inside the home LAN's subnet**, the one Home Watch's own default route uses. A direct
  connection from outside the house, a DERP relay or a peer relay all fail this. It's checked when the check
  starts, every 5 s during it, and at the end; a path that changes voids the run. The caller is matched to its
  peer by the tailnet address the ingress forwards.
- **The page wasn't in the foreground.** Browsers throttle background tabs, which would look like spikes. The page
  reports visibility changes over the socket; a hidden page voids the run.
- **Too few echoes.** Under 90% of the 300 messages answered *and* no gap explains it.
- **Home Watch itself was busy.** The server records its own event-loop delay during the check; over 20 ms voids
  the run. The worst phase 1 measured was 19 ms, during a large CSV export, so a check that overlaps a big report
  may be voided and should be run again.

The message in each case is plain: "This check can't measure your Wi-Fi right now: your device is reaching the
house through the internet."

Even a valid run measures the whole path from the device to the server: the device's own Wi-Fi stack and
browser, the access point, the switch, the proxies on the server. Hence "your connection to the house", with Wi-Fi
named as the usual cause rather than the proven one.

### Where the device is

A browser can't read Wi-Fi details or which access point it's on. The page asks once, "Which room are you near?",
from the parent-managed room list (stable room ids, so renaming a room keeps its history), and remembers the
answer on that device. The saved result holds the room, the member who ran it, and a device name if a probe is
enrolled from the same tailnet device. Parents see the history of checks per room; that's how a pattern ("the den
is always spiky after 8 pm") shows up before any probe is installed.

In **local mode** checks run but aren't saved: there's no member to attribute them to, and saving would let
anyone on the LAN write history.

### Why a WebSocket, and the one Home Base change it needs

Each ordinary request to Home Watch passes through Tailscale Serve and nginx, and nginx makes an identity
subrequest to Home Base (`auth_request`) for every request. Home Base caches the lookup behind it for 5 seconds,
but the subrequest itself is still per request. Ten requests a second would add that work's timing noise to the
very jitter we're measuring, and Home Watch can't see or subtract it, because it happens before the request
reaches the app.

A WebSocket is identified once, when it opens, and then carries 10 small messages a second with nothing in
between.

Home Base's generated nginx locations don't pass WebSocket upgrades today. **This needs one Home Base change:** a
catalog flag (`websocket: true`) that adds `proxy_http_version 1.1` and the `Upgrade` and `Connection` headers
(set only when the client asks to upgrade, via nginx's usual `map`) to that app's location, keeping the identity
include. It's a separate homeBase PR and needs the operator's OK.

The spike benchmarks both transports through the deployed `/watch/` path. If the WebSocket can't get through
cleanly, the fallback is plain requests at 4 per second, with its own, looser thresholds, and a caveat on the page.

### Who may run a check

Running a check is a **reader** action: kids are its main users. Two routes:

- **The upgrade, `api/check/ws`.** Node delivers WebSocket upgrades outside the ordinary request handler, so the
  gate runs explicitly on the `upgrade` event, before answering `101`:
  - the same identity check as any read;
  - the exact `Origin` must be Home Watch's own (`APP_PUBLIC_URL`), since browsers send WebSocket upgrades across
    origins freely;
  - one check per member at a time, at most 60 s, inbound messages of at most 256 bytes and 20 per second;
    anything else closes the socket;
  - refused while a restore runs.
- **Saving the result** isn't a route. The server saves the run it timed itself, when the run ends, with the member
  from the upgrade's identity and the room the page sent when it opened.

## Tier 2: background probes

A probe runs on a household computer **while its user is logged in**, measuring the connection to the house
whether or not anyone is complaining. It's what turns "it was laggy last night" into a chart.

### What a probe measures

| Target | Every | Why |
|---|---|---|
| The **home server's LAN address** | 0.2 s | The cleanest measure of the connection to the house: a wired server that always answers promptly. |
| The **LAN gateway** (the device's own default gateway) | 1 s | The router as the game sees it. Routers answer pings slowly when busy, so this is context, not the verdict. |
| **One internet target** (1.1.1.1) | 1 s | The whole path the game uses, shown **side by side** with the home server's own 1.1.1.1 readings for the same seconds. Not subtracted: the two paths queue and treat pings differently, so the difference isn't "this room's share". |
| **The Wi-Fi link** | 60 s | Signal and noise, channel and band, link rate, and the access point's ID (BSSID) where the OS gives it. Any field the OS withholds is recorded as missing, never guessed. |

**Each send has a fixed deadline.** Sends go out on a fixed schedule from a monotonic clock, with at most one
outstanding per target per interval and a 2 s timeout. Each scheduled send ends as one of:

- **answered**, with its round trip;
- **timed out**: sent, no reply in time; this is loss;
- **missed**: the probe couldn't send on time (the device was busy or waking); not loss, and counted separately so
  missed sends can't quietly lower the sample rate.

A sleeping device or a stopped probe is **not measuring**, never loss.

Each minute the probe's results become a **minute summary per target**, mergeable into hours the way phase 1's are:

- counts: scheduled, answered, timed out, missed;
- the exact min and max round trip, and phase 1's 48-bucket latency histogram;
- **jitter as a sum and a count:** the sum of absolute changes between adjacent answered sends, and the number of
  pairs. The minute also keeps its first and last answered round trip and whether the minute's sends ran
  unbroken, so hours can add the pair that straddles two minutes;
- spikes over the threshold;
- **loss runs:** the longest run of consecutive timeouts, plus the runs touching the minute's start and end, so
  a burst that spans two minutes is counted as one.

### Measuring only at home

At home, a timeout is loss. Away from home, the probe must measure nothing. So "at home" is decided
**independently of the targets being measured**: losing the home server's replies mustn't make the probe decide
it's away, or it would hide exactly the outage it's there to record.

- **The home network's fingerprint** is recorded at enrollment: the default gateway's address **and its MAC
  address** (from the ARP or neighbour table, which every OS lets a user read: `arp -n` on macOS, `ip neigh` on
  Linux, `Get-NetNeighbor` on Windows), and the interface's subnet.
- **At home** means the current default gateway matches that address, MAC and subnet. Another network reusing the
  same private addresses won't share the router's MAC.
- It's rechecked every 60 s and whenever the default route or interface changes. A mismatch stops measuring and
  reports `away`, with no detail about the other network. If the fingerprint can't be read, the probe reports
  `unknown` and doesn't measure.
- **Once at home is established, a target that stops answering is loss.** That includes the home server.
- A router replacement changes the MAC. Probes then report `away` until a parent confirms the new fingerprint in
  Settings ("the home router changed"), which updates every probe's settings at its next report.

### Platforms: only what the OS already ships

| | macOS | Windows | Linux |
|---|---|---|---|
| Runs as | a `zsh` script under a **LaunchAgent** (the user's own, no admin) | a **PowerShell** script under a per-user **Task Scheduler** task (no admin) | a `bash` script under a **systemd user service** |
| Pings with | `/sbin/ping` (unprivileged `-i 0.2` confirmed on macOS by the review) | .NET's built-in `Ping` class: one instance per target, since each instance allows one outstanding ping | `ping` (iputils, which allows 0.2 s unprivileged) |
| Wi-Fi link from | `system_profiler SPAirPortDataType`; `ipconfig getsummary` | `netsh wlan show interfaces` | `iw dev <if> link` |
| Reports with | `curl` | `Invoke-RestMethod` | `curl` |
| Visible as | "Home Watch probe" in System Settings → Login Items | "Home Watch probe" in Task Scheduler | `systemctl --user status home-watch-probe` |
| Runs | while the user is logged in | while the user is logged in | while the user is logged in (no lingering) |

**The Wi-Fi details are getting harder to read.** Recent macOS and Windows 11 releases gate Wi-Fi details behind
**location permission**:

- On **Windows 11**, without location permission the whole current-connection query can fail, losing channel and
  signal along with the BSSID. The installer explains Settings → Privacy → Location → "Let desktop apps access
  your location" and doesn't require it. Without it, a Windows probe reports timing only.
- On **macOS**, the network name and BSSID are often hidden; signal, channel and rate are expected to remain. The
  spike checks this **under the LaunchAgent**, not from Terminal, since Terminal has its own privacy exemptions.
- **Linux** `iw` shows all of it, depending on the driver.

**Matching an access point:** BSSID first. A channel is used only as a hint, only within the verified home
network and the same band, and only when it identifies exactly one configured access point. Otherwise the
reading is "unknown access point" and the device's home room applies.

The spike establishes exactly what each OS gives an unprivileged script today, and this table is corrected before
any probe code is written.

### Running all day without surprises

- **macOS:** a LaunchAgent with `KeepAlive` and a throttle on restarts. macOS 15 asks for **Local Network**
  permission for programs that reach LAN addresses. The spike records whether that prompt appears for a script
  under launchd and what it names; the installer tells the user to expect it and to allow it.
- **Windows:** a task for the current user, "run only when user is logged on" (no stored password, no admin), at
  logon. The task's default 72-hour stop is removed, "stop on battery" is off, it restarts on failure, and a
  second instance isn't started if one is running. The window is hidden through the task's own settings, not a
  wrapper.
- **Linux:** a systemd user service, `Restart=on-failure`. It runs while the user's session manager runs; no
  lingering is enabled.

### Not looking like malware

Security tools flag behaviour, not intent. The probes avoid the patterns they look for:

- **Plain, readable scripts.** No compiled program, no obfuscation, no encoded commands. The source is in this
  repo (`probes/`), and Home Watch serves the same files.
- **No admin, ever.** Each probe installs into the user's own profile and runs as that user.
- **The OS's normal "run at login" mechanism, under a clear name.** It shows up where the OS lists background
  items, and the installer prints where.
- **Outbound only.** It never listens on a port.
- **Never fetches code.** Home Watch's replies carry settings (intervals, targets) as data, never instructions to
  run.
- **Install by download, then run.** The page offers the installer to download, shows its contents, and gives the
  command to run it. No `curl … | sh`, no `-EncodedCommand`, no `Bypass`.
- **Windows execution policy.** The installer first reads the effective policy (`Get-ExecutionPolicy -List`). If a
  Group Policy forbids scripts, it stops with that message. Otherwise:
  - the user runs `Unblock-File` on the downloaded installer after reading it;
  - the installer writes the probe script itself into `%LOCALAPPDATA%`, so the script carries no download mark;
  - the scheduled task starts it with a **process-scoped** `-ExecutionPolicy RemoteSigned`, so nothing about the
    user's policy changes permanently.

  A signed script is the fallback if Defender or SmartScreen still objects. Signing needs a code-signing
  certificate, which is an operator decision, and even signed scripts can be scanned (AMSI) and lack SmartScreen
  reputation at first.
- **An uninstaller** that removes the script, the scheduled item, and the token, and tells Home Watch so.

The spike runs each installer on a stock machine with the default protection on (Microsoft Defender with AMSI,
macOS Gatekeeper and XProtect), **through the exact path a household member will use**: download from the page in
the browser, then run. It records every prompt and warning. The installer's text lists the prompts to expect and
what to do if a step fails.

### Enrolling a device

1. A parent opens **Settings → Devices → Add a device**, picks the kind (room probe, or second monitor), the
   platform and the device's home room, and gives it a name ("Sam's PC").
2. Home Watch shows a **one-time code** (valid 15 minutes, kept only in memory, so a restart or a restore discards
   any outstanding code) and the steps for that platform.
3. On the device, the installer is run with the code. It calls `api/probe/enroll` with the code and the home
   network's fingerprint, and receives a **device id** and **device token**. The token is stored in the user's
   profile, readable only by that user. Home Watch keeps only its SHA-256 digest.
4. The probe starts and reports within a minute. Settings shows "last heard from" and the access point it's on.

**The kind is fixed by the code**, so a room probe's token can never submit second-monitor evidence.

**Removing** a device in Settings revokes its token at once; its history stays, marked "removed".

### Reporting

`POST api/probe/report`, `Authorization: Bearer <device token>`, JSON, at most 256 KB per request:

- **a batch id** (the device id and a sequence number). Home Watch records the batch as received, durably, before
  answering; a resent batch is acknowledged and not stored twice. The probe deletes a batch from its queue only
  after Home Watch acknowledges it;
- the **clock exchange** for the previous report (below);
- the finished minute summaries since the last report, and the latest Wi-Fi link reading;
- the probe's version and OS.

The reply carries the probe's settings, as data, and the server's receive and send times for the next clock
exchange. If Home Watch is unreachable, the probe keeps up to 24 hours of minute summaries and sends them oldest
first, split into requests that fit the 256 KB limit. Home Watch rejects minutes more than 24 hours old or more
than a minute in the future, and accepts nothing while a restore runs (503; the probe retries).

**Clocks.** Each report carries the probe's send time, and the reply carries Home Watch's receive and send times;
the next report returns all four with its own receive time. That's NTP's exchange: it gives the clock offset with
an uncertainty of half the round trip, which on the LAN is a few milliseconds. Home Watch keeps each device's
offset, flags it on the device's row if it's over 2 s, and marks a sudden jump. Minutes are filed by the probe's
own clock, corrected by that offset.

**Over the tailnet, and the gate.** Probes reach Home Watch at its published tailnet address, like the page.
Phase 1's gate wants a household member's identity for every request and same-origin JSON for writes. The two
machine routes are a third class:

- **`api/probe/enroll` needs a valid, unused one-time code; `api/probe/report` needs a valid device token.**
  Both are checked by digest. Neither accepts a browser's cookies or a member's identity as a substitute.
- **A member's identity is recorded when present but isn't required.** The erebor second monitor and a shared
  family PC may be **tagged** tailnet devices, which carry no member identity. Home Base already passes tagged
  callers through without member headers. The token is the credential; the tailnet still decides who can reach
  the address at all.
- **One dependency to know:** nginx asks Home Base's identity endpoint about every request, so if Home Base is
  down, nginx refuses these too. Probes retry and the backlog catches up.
- **No browser can use them by accident.** They accept only `Authorization: Bearer` (or the enrollment code) with
  `Content-Type: application/json`. A browser can't send that header or content type to another origin without a
  CORS preflight, and Home Watch grants no CORS.
- Device management stays a **parent** write, through phase 1's same-origin JSON guard.

In local mode the same two routes work with the code or token alone.

The spike tests all of this **through the real ingress**: a tagged device, a kid's device, local mode, and a
cross-origin page, for both the WebSocket upgrade and the probe routes.

## Rooms and access points

Settings gains a **Home layout** panel (parents):

- **Rooms:** a name and an order for the page. Each has a stable id, so a rename keeps its history.
- **Access points:** a name ("Hallway mesh"), the room it sits in, its BSSIDs (optional) and channels with their
  band (optional). The router counts as an access point if it broadcasts Wi-Fi.
- **Devices:** name, kind, platform, home room, enrolled date, last heard from, current access point, clock offset,
  version.
- **The home network's fingerprint**, with "the home router changed" to accept a new one.

Stored in two files:

- `live/topology.json`: rooms, access points, device names, kinds and rooms, and the fingerprint. Written like
  `settings.json` (temp file and rename, through the store's queue), **backed up** in the snapshot, and reloaded
  after a restore.
- `live/devices.json`: token digests and revocations. Written the same way, **never** in the snapshot. A restore
  in place leaves it alone; a restore onto a new machine has none, so every device must re-enroll, and a probe
  told its token is unknown says so in its own log and on its row.

## The page

A **Rooms** section below the internet section, visible to everyone:

- **One card per room:** a status word, the connection's median and jitter for the last 15 minutes, spikes, the
  devices reporting and the access point each is near, and signal strength in words (Strong, Fair, Weak) where
  known.
- **Room status words:**
  - **Smooth**: every reporting device's connection to the house is clean.
  - **Spiky**: a device has spikes or jitter over the defaults, while the house internet is clean.
  - **Internet**: the house internet is impaired; the room's connections are clean.
  - **Spiky + internet**: both.
  - **Quiet**: no probe reporting in the last 5 minutes (devices asleep or away).
- **Tap a room** for the detail: each device's 24 h strip of round trips and spikes, drawn on the same time axis
  as the house internet strip, with access-point changes marked ("moved to Hallway mesh at 9:14 pm").
- **Check my connection** is a button at the top of the section, so it's one tap from the household banner.

Phase 1 kept the page fast on a phone; the Rooms section loads after the internet section and doesn't delay it.

## The second monitor: erebor

- **Erebor runs its own Home Watch**, installed from Home Base like numenor's, with its own probes, incidents and
  page. It works on its own if numenor is down.
- **It reports to numenor as an enrolled device of kind `monitor`**, over the same report route, every 60 s. Minute
  totals can't support matching: a minute with 54 known seconds can still miss a whole 5-second stall, and an
  incident's span can bridge clean gaps. So erebor sends its classifier's **finalized intervals**, to the
  millisecond:
  - the internet quorum's **impaired** intervals;
  - its **known** intervals (time it was measuring with a known quorum);
  - its **finalized-through watermark**: everything before it is final (phase 1's 120 s horizon has passed).
- **Matching** compares numenor's incident's impaired intervals with erebor's, after correcting erebor's clock by
  the measured offset:
  - **Seen by both:** erebor's impaired intervals overlap at least half of numenor's impaired time.
  - **This server only:** erebor was measuring (known) at least 90% of numenor's impaired time, and its impaired
    intervals overlap less than 10% of it.
  - **Partly seen:** anything between.
  - **Unknown:** erebor measured under 90% of it, or the clock uncertainty is over 1 s, or a clock jump falls
    inside it.
  - **Pending:** erebor's watermark hasn't passed the incident's end yet.

  This mirrors phase 1's first-hop rule: no finding without coverage.
- **The finding is stored** with its evidence (overlap seconds, erebor's known seconds, the clock offset and its
  uncertainty) in the incident journal, once it's no longer pending. The page, CSV and PDF all read that record,
  so they always agree.
- **The page** shows "Seen by both monitors", "This server only", "Partly seen" or "Second monitor: unknown" on
  each incident. A long run of "this server only" points at numenor's own cable, port or card.
- **The PDF** adds a "Second monitor" column to the incident table and a headline clause: "12 of the 13 checked
  were also seen by a second monitor on a separate machine." It states how many incidents had enough coverage to
  check. The method page explains the second monitor in one sentence, without host names, and says what agreement
  does and doesn't show: it rules out one server's own hardware, not equipment both servers share, such as the
  router.
- **The CSV** incident rows gain `second_monitor`, `second_monitor_overlap_s` and `second_monitor_known_s`.

What makes erebor a good second vantage depends on where it's plugged in. Ideally it's wired to a **different**
switch or router port than numenor. See the open questions.

## Storage

Following phase 1's layout. Phase 1's snapshot copies a fixed list of top-level `live/` directories and files, so
the new ones are top-level and added to that list by name:

```
raw/probes/<device-id>/YYYY-MM-DD.ndjson   batches as received, each with its batch id and receive time; 30 days
raw/probes/received.ndjson                 the receive log: batch ids accepted, in order; the replay cursor
live/probe-minutes/YYYY-MM-DD.ndjson.gz    per device per target per minute; 90 days        (snapshot)
live/probe-hours/YYYY-MM.ndjson.gz         the same per hour; forever                        (snapshot)
live/monitor/YYYY-MM-DD.ndjson.gz          the second monitor's intervals and watermarks; 90 days (snapshot)
live/checks.ndjson                         Check my connection results (summaries); forever  (snapshot)
live/topology.json                         rooms, access points, devices' names and rooms     (snapshot)
live/devices.json                          token digests, revocations                         (never backed up)
```

- **Probe minutes go in the snapshot with the hours**, so a restore loses no recent room history. Phase 1's
  restore rebuilds its own minutes from raw; probe minutes are rebuilt from `raw/probes/` by **replaying the
  receive log in order from the snapshot's cursor**, not by the minutes' timestamps, so a batch that arrived late
  but carries old minutes isn't skipped.
- **Probe days close later than phase 1's.** Phase 1 builds a day's hours when it closes the day, and doesn't
  rebuild them for writes that arrive afterwards. Probes can send minutes up to 24 hours late, so a probe day
  closes at 00:05 **plus 25 hours**, after the last minute it can still accept. Minutes arriving for a closed
  day are refused (the 24-hour rule already refuses them).
- **Size:** probes send minutes, not every ping. Three targets × 1,440 minutes, plus Wi-Fi readings, is a few
  hundred KB per device per day before gzip. The second monitor's intervals are smaller still on a quiet day.

The spike's restore tests cover an older backup restored in place and a restore onto a clean machine.

## API

| Method | Path | Who |
|---|---|---|
| GET | `api/rooms` | Readers. Room cards: status, last 15 minutes, devices. |
| GET | `api/rooms/:id/history?from&to` | Readers. Per-device minutes for a room. |
| GET (upgrade) | `api/check/ws?room=<id>` | Readers, own origin only (see "Who may run a check"). |
| GET | `api/checks?from&to` | Readers. |
| GET/PUT | `api/topology` | GET: readers (names and rooms only). PUT: writers. |
| POST | `api/devices/code` | Writers. Creates a one-time enrollment code of a given kind. |
| DELETE | `api/devices/:id` | Writers. Revokes a device. |
| POST | `api/probe/enroll` | A valid one-time code. |
| POST | `api/probe/report` | A valid device token. |
| GET | `probe/<platform>/…` | Readers. The probe scripts and installers, served from `probes/`. |

## Build slices

Kept to a few files each. Each PR gets a review before merge.

| PR | Repo | What |
|---|---|---|
| 1 | homeWatch | This plan. |
| 2 | homeWatch | **Spike, written up in this plan.** It settles the contracts before anything depends on them: (a) path eligibility: `tailscale status --json` as Home Watch's service user, matching a caller to its peer, telling direct-at-home from direct-from-outside and relayed; (b) the exact routes through the real ingress: WebSocket upgrade and probe routes, for a tagged device, a kid's device, local mode and a cross-origin page; both transports benchmarked; (c) on a Mac, a Windows 11 PC and a Linux laptop: send schedules at 0.2 s, Wi-Fi fields with and without location permission, under the real scheduler; each installer through the browser download with stock protection on; Local Network prompts. |
| 3 | homeBase | The catalog's `websocket: true` flag and the conditional upgrade headers for that app's location. Needs the operator's OK. |
| 4 | homeWatch | `lib/topology.js` with stable room ids, `live/devices.json`, the Home layout panel, `api/topology`, enrollment codes, `api/devices`, the fingerprint. |
| 5 | homeWatch | **Check my connection:** the gated upgrade, server-timed echoes, path eligibility, the void rules, the provisional-then-final verdict, saved results. |
| 6 | homeWatch | `api/probe/enroll` and `api/probe/report`, the third route class, the receive log, the clock exchange, probe minutes and hours, the late day close, the snapshot and replay. Tested with a fake probe. |
| 7 | homeWatch | The second monitor: interval and watermark export from the classifier, erebor's reporting, matching, the journal record, the page labels, the CSV columns and the PDF column and headline. |
| 8 | homeWatch | The Rooms section: `api/rooms`, room status, the room detail strips. |
| 9 | homeWatch | The macOS and Linux probes and installers in `probes/`. |
| 10 | homeWatch | The Windows probe and installer. |

Check my connection (5) needs only 3 and 4. The second monitor (7) needs only 4 and 6, so it can move ahead of 5 if
the operator wants the Spectrum evidence sooner.

## How we'll know it works

- **Fixtures:**
  - the Check my connection verdict table, each void rule, and the provisional verdict replaced by the final one;
  - each room status;
  - the probe's answered, timed-out and missed sends, and jitter and loss runs merged across minutes into hours;
  - at home, away and unknown, including the home server going silent while the fingerprint still matches (loss,
    not away);
  - matching: seen by both, this server only, partly seen, unknown at 89% and 90% coverage, unknown with a large
    clock uncertainty, pending before the watermark, and two incidents whose envelopes overlap but whose impaired
    intervals don't;
  - a resent batch stored once, minutes outside the 24 h window refused, a revoked token refused at once, a room
    probe's token refused for monitor evidence;
  - a cross-origin WebSocket upgrade refused, a probe route refusing a browser-style request;
  - an older backup restored in place (credentials unchanged, revoked devices stay revoked), and a clean-machine
    restore (devices must re-enroll, room history intact).
- **On real devices:**
  - Run Check my connection next to the access point, then two rooms away. The second shows more spikes and the
    page says "your connection to the house".
  - Run it from outside the house over the tailnet: no verdict, with the reason.
  - Start a large download on another machine while a probe runs. Home Watch's internet readings and the room's
    internet target should both show the delay, and the room's connection to the house should stay clean.
  - Walk a laptop with a probe from one room to another. The access point it's near changes in Settings and on the
    room detail.
  - Take a laptop off the home network. It reports "away" and nothing else.
  - **Unplug the WAN.** Probes keep reporting over the LAN (the tailnet's direct connection survives, as phase
    1's release gate showed), rooms read "Internet", and erebor's monitor marks the outage "seen by both". Open a
    **new** Check my connection during the outage as well as one already running.
- **On the kids' devices:** install the probe on one Mac and one Windows PC with the default protection on, and
  run them for a week. No security warnings beyond the expected prompts, nothing slow, and the kids can find it
  listed as "Home Watch probe".

## Open questions for the operator

1. **Erebor's network position.** Is erebor at home, wired, and on a different switch or router port than
   numenor? A different port gives the better second vantage. If it shares numenor's switch, it still rules out
   numenor's own card and cable, but not the switch.
2. **Which devices first?** How many Macs, Windows PCs and Linux machines would carry probes? This decides whether
   PR 9 or PR 10 comes first.
3. **Tagged devices.** The plan accepts probe reports on the device token alone, so a tagged device (erebor, a
   shared PC) can report. The alternative is to also require a member's identity, which would shut out tagged
   devices. Token alone is recommended.
4. **The Home Base WebSocket change** (PR 3). OK to make it?
5. **What moves to phase 3.** Phase 1 listed a Home Base app-health panel, the home server's own health and
   `tailscaled` status under phase 2. This plan moves them to phase 3, except the direct-or-relayed check that
   Check my connection needs. OK?
6. **Device names on the shared page.** Everyone in the household sees room cards and device names like "Sam's
   PC". OK, or should kids see only rooms?

## Later (not in this plan)

- **Phase 3:** the items moved from phase 2 above, plus phase 1's phase-3 list: WAN load over SNMP, a throughput
  test with latency under load, and a Home Push alert when the connection comes back.
- **A wall display:** a large-type view of the household banner and the room cards for a spare screen.
- **Probes on phones:** iOS and Android don't allow a background pinger without an app. Check my connection
  covers phones for now.

## Review history

**Codex round 1** asked for changes. What changed:

| Finding | Change |
|---|---|
| A direct tailnet connection doesn't prove the device is at home; the path can change mid-check; the RTT includes more than Wi-Fi | The caller's peer must be direct with an underlay address in the home LAN's subnet, checked at start, every 5 s and at the end. Changed paths, hidden pages, too few echoes and a busy server void the run. The verdict names "your connection to the house", with Wi-Fi as the usual cause. |
| The probe's "at home" test used the measured targets, so a silent home server looked like "away"; the 1.1.1.1 subtraction isn't sound | At home is the gateway's address, MAC and subnet, checked independently of the targets; once at home, silence is loss. `unknown` when the fingerprint can't be read. The internet target is shown side by side, not subtracted. |
| The route policy wasn't designed: Node's upgrade path skips the gate, kids couldn't save results, local mode, monitor authority, the Home Base dependency | The gate runs on the upgrade with an exact Origin check and caps. The server times and saves the check itself, so there's no result route. Local-mode checks aren't saved. The code fixes a device's kind. The identity-endpoint dependency is stated. The spike tests every caller type through the real ingress. |
| Minute totals can't support second-monitor matching; envelopes can match different stalls; clock skew | Erebor sends finalized impaired and known intervals with a watermark. Matching uses actual impaired overlap with coverage rules, pending and unknown states, and an NTP-style clock exchange. The finding and its evidence are journaled so page, CSV and PDF agree, and the PDF states how many incidents were checkable. |
| A restore could lose probe minutes and monitor history, and revive revoked credentials | New directories are top-level and listed in the snapshot by name. Replay follows the receive log, not timestamps. Batches are acknowledged only after being stored, and resends are idempotent. Credentials live in `devices.json`, never backed up. Enrollment codes are memory-only. |
| Phase 1's day close doesn't rebuild hours for late minutes; jitter and loss runs weren't mergeable | Probe days close 25 h late. Jitter is a sum and a pair count with boundary values; loss runs keep their edge runs; answered, timed out and missed sends are distinct. |
| WebSocket reasoning and fallback need their own acceptance | The identity cache is acknowledged. Both transports are benchmarked on the deployed path, with separate fallback thresholds. The internet half is provisional until the horizon passes. A new check during a WAN outage is tested. |
| Platform claims needed capability checks and a send schedule | Fixed deadlines, one outstanding per target, missed versus timed out. Windows may lose all Wi-Fi fields without location permission. The macOS check runs under the LaunchAgent. Channels are a hint only when unambiguous. |
| Installer behaviour: session scope, Windows task settings, execution policy, protection prompts | "While the user is logged in", for all three. Windows task settings spelled out. Effective policy read first, process-scoped RemoteSigned, no persistent change. Local Network prompts and the browser download path are tested. |
| Slice order | The spike settles path eligibility, routes and schedulers first. Topology with stable ids comes before saved checks. Second-monitor matching gets its own slice after ingest. |
