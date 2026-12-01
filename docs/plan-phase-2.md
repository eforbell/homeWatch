# Plan: Home Watch phase 2 — is it the Wi-Fi or the internet?

Status: approved by Codex (round 4); the operator's answers are folded in (see "Answered questions"). Nothing here
is built yet.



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
| Who counts as a device | Each probe **enrolls once** with a one-time code (anyone in the household can get one for a room probe; a second monitor's is a parent's), then reports with its own device token. The erebor second monitor enrolls the same way, with a code of kind `monitor`. |
| Topology | **Rooms and access points are set up by a parent** in Settings; anyone can add a room probe, and a parent names, moves or removes devices. A measurement belongs to the room of the access point the device is on when that's known, otherwise to the device's home room. Either way it's an estimate of where the device is, and the page says "near" rather than "in". |
| What a probe may do | Measure network timing and read the Wi-Fi link (signal, channel, rate, access point where the OS allows). Nothing else: no process lists, no browsing, nothing about what's being played. See "Not looking like malware." |
| Updates | **No self-update.** A probe never downloads or runs code it wasn't installed with. Home Watch can change its settings (as data), and shows when a probe is out of date; a parent re-runs the installer. |
| Who sees rooms | **Everyone in the household**, like the rest of the page. Device names are chosen by whoever adds the device (a parent can rename it) and visible to everyone. Only parents change topology or remove devices; anyone can add a room probe, so a kid can add their own computer without waiting for a parent. |
| The household answer | **Unchanged.** The plain-language banner at the top stays about the internet. Rooms get their own section and their own words. |
| Reports for Spectrum | **Rooms stay out of the PDF.** In-home Wi-Fi isn't Spectrum's business. The PDF gains one thing: whether the second monitor saw each incident too. |
| Device credentials and backups | **Credentials are never backed up.** Token digests live outside the published snapshot, so restoring an old backup can't bring back a removed device. A restore onto a new machine means re-enrolling devices. |
| Public IPs | Same rule as phase 1: none in the repo, out of reports by default. Probes learn the home server's **LAN** address from Home Watch at enrollment; it's never in the repo. |

## Tier 1: Check my connection

A kid opens Home Watch on the device that's lagging and taps **Check my connection**. For 30 seconds Home Watch
measures the round trip to that device and back, ten times a second, while recording what the internet was doing
during the same seconds. Then it answers in one sentence.

### What it measures

- **Round-trip time**, timed by the server: Home Watch sends a small challenge (a sequence number and a random
  nonce) over a WebSocket (below) every 100 ms, the page echoes it at once, and the server times the round trip on
  its monotonic clock. The server accepts **one echo per outstanding challenge**; a repeated, unknown or late
  (over 2 s) echo is ignored and counted. Because the server keeps the timings, the page never submits a result;
  nothing a browser sends can change the verdict.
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
horizon. So a check has a life of its own, separate from the socket:

1. At 30 s the server **stops sending** challenges, and waits until every outstanding one has been echoed or
   reached its 2 s deadline, so a slow last few count as the spikes they are. Then it saves the result under a
   **run id** as `provisional`, with the internet half taken from the live readings, and sends the run id and
   that verdict over the socket. The socket then closes (it never lives past 60 s).
2. The page shows the verdict, says "checking the internet's final numbers", and reads `api/checks/<run id>`
   every 15 s.
3. Once phase 1's horizon has passed the run's last second, the server recomputes the internet half from final
   data and marks the result `final`. The page updates the sentence if it changed. A provisional result keeps its
   original finalization time: after a restart, one already due is finalized on start, and one not yet due gets
   its timer back.

History and reports show only final results.

### When the check gives no verdict

The check only means something if the messages crossed the home network and nothing else got in the way. It gives
no verdict, and says why, when:

- **The device isn't reaching the house over the home network.** Home Watch asks its own `tailscaled` for the
  caller's peer (`tailscale status --json`): the connection must be **direct** (not DERP, not a peer relay), and
  the peer's current endpoint must be **inside the home LAN's subnet**, the one Home Watch's own default route
  uses. A direct connection from outside the house fails this. The caller is matched to its peer by the tailnet
  address the trusted ingress forwards. It's checked when the check starts, every 5 s, and at the end; a path
  that differs at any of those voids the run. **The guarantee is about the path at each poll:** a change that
  happens and reverts between two polls can go unseen, and the spike looks for a signal that would catch it.
- **The caller can't be matched to a tailnet peer**, in either access mode (for example a host still on the old
  TCP gateway, with no Serve in front). Then the check is **unavailable**, not run.
- **The page wasn't in the foreground.** Browsers throttle background tabs, which would look like spikes. The page
  must report itself visible when it opens the socket, and reports visibility changes; a hidden page voids the
  run.
- **The run didn't establish or finish.** The first 10 challenges must be answered within 2 s, and the run must
  last its full 30 s; closing early voids it.
- **Too few echoes.** Under 90% of the 300 challenges answered, unless every missing one falls inside a gap that
  has answered echoes on both sides, and at least half were answered. A device that answers nothing gets no
  diagnosis.
- **Home Watch itself was busy.** The server records its own event-loop delay during the check; over 20 ms voids
  the run. The worst phase 1 measured was 19 ms, during a large CSV export, so a check that overlaps a big report
  may be voided and should be run again.

Each reason has its own plain message, for example "This check can't measure your Wi-Fi right now: your device
is reaching the house through the internet," or "Keep this page open in front until the check finishes."

Even a valid run measures the whole path from the device to the server: the device's own Wi-Fi stack and
browser, the access point, the switch, the proxies on the server. Hence "your connection to the house", with Wi-Fi
named as the usual cause rather than the proven one.

### Where the device is

A browser can't read Wi-Fi details or which access point it's on. The page asks once, "Which room are you near?",
from the parent-managed room list (stable room ids, so renaming a room keeps its history), and remembers the
answer on that device. The saved result holds the room, the member who ran it, and a device name if a probe is
enrolled from the same tailnet device. Parents see the history of checks per room; that's how a pattern ("the den
is always spiky after 8 pm") shows up before any probe is installed.

In **local mode** checks run (where the caller matches a tailnet peer, above) but aren't kept beyond their own
two-minute life: there's no member to attribute them to, and keeping them would let anyone on the LAN write
history.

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
cleanly, the fallback would be plain requests at 4 per second. That fallback isn't specified here: if the spike
chooses it, this plan is revised with its timing, thresholds and result rules before PR 5.

### Who may run a check

Running a check is a **reader** action: kids are its main users. Two routes:

- **The upgrade, `api/check/ws`.** Node delivers WebSocket upgrades outside the ordinary request handler, so the
  gate runs explicitly on the `upgrade` event, before answering `101`:
  - the same identity check as any read;
  - the `Origin` must equal Home Watch's own origin, `new URL(APP_PUBLIC_URL).origin` as phase 1 compares it,
    since browsers send WebSocket upgrades across
    origins freely;
  - one check per member at a time, at most 60 s, inbound messages of at most 256 bytes and 20 per second;
    anything else closes the socket;
  - refused while a restore runs.
- **Saving the result** isn't a route. The server saves the run it timed itself, when the run ends, with the member
  from the upgrade's identity and the room the page sent when it opened. The page then reads it by run id
  (`GET api/checks/<run id>`, readers) until it's final.

## Tier 2: background probes

A probe runs on a household computer **while its user is logged in** (or from boot, on a dedicated Linux device
installed with `--always-on`), measuring the connection to the house
whether or not anyone is complaining. It's what turns "it was laggy last night" into a chart.

### What a probe measures

| Target | Every | Why |
|---|---|---|
| The **home server's LAN address** | 0.2 s | The cleanest measure of the connection to the house: a wired server that always answers promptly. |
| The **LAN gateway** (the router of the interface being measured, not the system's default route, which a VPN may hold) | 1 s | The router as the game sees it. Routers answer pings slowly when busy, so this is context, not the verdict. |
| **One internet target** (1.1.1.1) | 1 s | The whole path the game uses, shown **side by side** with the home server's own 1.1.1.1 readings for the same seconds. Not subtracted: the two paths queue and treat pings differently, so the difference isn't "this room's share". |
| **The Wi-Fi link** | 60 s | Signal and noise, channel and band, link rate, and the access point's ID (BSSID) where the OS gives it. Any field the OS withholds is recorded as missing, never guessed. |

**Each send has a fixed deadline.** Sends go out on a fixed schedule from a monotonic clock, with at most one
outstanding per target per interval and a 2 s timeout. Each scheduled send ends as one of:

- **answered**, with its round trip;
- **timed out**: sent, no reply in time; this is loss;
- **missed**: the probe couldn't send on time (the device was busy or waking); not loss, and counted separately so
  missed sends can't quietly lower the sample rate.

A sleeping device or a stopped probe is **not measuring**, never loss.

**Coming and going is normal.** The kids' Windows PCs are switched off when not in use, so probes must expect
patchy coverage:

- A device that was off reports nothing for that time and sends no backlog; its rooms read **Quiet**, not bad.
- Each boot starts a new clock epoch; its first report's exchange calibrates it.
- Nothing alerts on a device's absence. Settings shows "last heard from" so a parent can tell off from broken.
- A room's history marks the spans it was covered, so a quiet evening isn't read as a smooth one.

Each minute the probe's results become a **minute summary per target**, mergeable into hours the way phase 1's are:

- counts: scheduled, answered, timed out, missed;
- the exact min and max round trip, and phase 1's 48-bucket latency histogram;
- **jitter as a sum and a count:** the sum of absolute changes between answered sends in **adjacent schedule
  slots** (sends are numbered on the probe's schedule, so slot n and n+1 are adjacent whatever happened to them),
  and the number of such pairs. The minute also keeps its **first and last slot**: their numbers, outcomes, and
  round trips if answered. An hour adds the pair across a minute boundary only when the earlier minute's last
  slot and the later minute's first slot are consecutive numbers and both answered;
- spikes over the threshold;
- **loss runs:** the longest run of consecutive timeouts, plus the runs touching the minute's start and end, so
  a burst that spans two minutes is counted as one.

### Measuring only at home

At home, a timeout is loss. Away from home, the probe must measure nothing. So "at home" is decided
**independently of the targets being measured**: losing the home server's replies mustn't make the probe decide
it's away, or it would hide exactly the outage it's there to record.

- **The home network's fingerprint** is recorded at enrollment: the measured interface's router: its address **and its MAC
  address** (from the ARP or neighbour table, which every OS lets a user read: `arp -n` on macOS, `ip neigh` on
  Linux, `Get-NetNeighbor` on Windows), and the interface's subnet.
- **At home** means that interface's current router matches that address, MAC and subnet. Another network reusing the
  same private addresses won't share the router's MAC.
- **Verifying needs the MAC; staying at home doesn't.** Home is verified when the probe starts and after any
  **link or route change**: the interface going down or up, a new interface address or subnet, a new router
  address on the interface, or (where the OS shows it) joining a different Wi-Fi network. Between those, a verified home
  state stays verified even if the gateway's neighbour entry goes missing or incomplete, which is exactly what
  happens when the router stops answering. So a router outage is recorded as loss, not as `unknown`.
- After a link or route change the probe re-verifies. A different MAC means `away`, reported with no detail about
  the other network. If no MAC can be read (the entry is missing, perhaps because the router is down), the state
  is `unknown` and the probe doesn't measure until it can verify again; it retries every 10 s.
- **Once at home is verified, a target that stops answering is loss.** That includes the home server and the
  gateway.
- **A replaced router** keeps the home's addresses but changes the MAC. A probe that finds the home gateway
  address and subnet with a different MAC reports `new_router`, with that MAC, rather than `away`, and stops
  measuring. That applies whenever a different MAC is **seen**, including in the probe's once-a-minute look at
  the neighbour table with the link and route unchanged; only a **missing** entry is tolerated. (A network
  elsewhere that happens to share the private addresses would look the same, so this needs a parent's eye.)
  Settings shows "2 devices see a new router" with the MAC; a parent confirms it, and every probe's settings
  carry the new fingerprint at its next report.

### Platforms: only what the OS already ships

| | macOS | Windows | Linux |
|---|---|---|---|
| Runs as | a `zsh` script under a **LaunchAgent** (the user's own, no admin) | a **PowerShell** script under a per-user **Task Scheduler** task (no admin) | a `bash` script under a **systemd user service** |
| Pings with | `/sbin/ping -b <Wi-Fi interface> --apple-print-request --apple-time -i 0.2` (confirmed unprivileged under launchd; see "Spike results: macOS") | .NET's built-in `Ping` class. Each instance allows one outstanding ping, so a target sent every 0.2 s with a 2 s timeout needs a **pool of 10**; the spike measures the cost, and the fallback is 1 s on Windows | `ping` (iputils, which allows 0.2 s unprivileged) |
| Wi-Fi link from | `system_profiler SPAirPortDataType` (`ipconfig getsummary` redacts what it adds) | `netsh wlan show interfaces` | `iw dev <if> link` |
| Reports with | `curl` | `Invoke-RestMethod` | `curl` |
| Visible as | "Home Watch probe" in System Settings → Login Items | "Home Watch probe" in Task Scheduler | `systemctl --user status home-watch-probe` |
| Runs | while the user is logged in | while the user is logged in | while the user is logged in, or from boot with `--always-on` |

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
  logon. The task's default 72-hour stop is removed; it may **start** on battery and **keeps running** on
  battery; it restarts on failure; and a second instance isn't started if one is running. The task itself stays
  **visible** in Task Scheduler; only the PowerShell window is hidden, by `-WindowStyle Hidden` on the task's own
  action, not by a wrapper.

- **Linux:** a systemd user service, `Restart=on-failure`. It runs while the user's session manager runs. For a
  **dedicated, always-on probe** (a small Wi-Fi machine left on one floor), the installer's `--always-on` option
  enables lingering for that user, so the probe runs from boot with nobody logged in.
- **Wired devices.** A probe reports its link type. A wired machine (such as a workstation on the powerline
  switch) has no Wi-Fi readings, and its card says "wired". It measures that wired path to the house, which is
  useful in its own right.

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
  - the user runs `Unblock-File` on the downloaded installer after reading it, then starts it with
    `powershell -ExecutionPolicy RemoteSigned -File install.ps1`: a **process-scoped** policy, because Windows'
    stock policy (`Restricted`) refuses even an unblocked script;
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

1. Someone opens **Add a device** (its own card, for everyone: a kid adds their own computer; only a parent can
   pick a second monitor), picks the kind (room probe, or second monitor), the
   platform and the device's home room, and gives it a name ("Sam's PC").
2. Home Watch shows a **one-time code** (valid 15 minutes, kept only in memory, so a restart or a restore discards
   any outstanding code) and the steps for that platform.
3. On the device, the installer is run with the code. It calls `api/probe/enroll` with the code and the home
   network's fingerprint, and receives a **device id** and **device token**. The token is stored in the user's
   profile, readable only by that user. Home Watch keeps only its SHA-256 digest, with the device's id and kind.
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
first, split into requests that fit the 256 KB limit. Anything older is dropped, but **never silently**: the
probe sends an **expired** record for the batch sequence numbers it dropped, with the time span they covered.
Home Watch logs it like a batch and counts those sequence numbers as accounted for. It applies only to sequence
numbers Home Watch **doesn't** already have: a batch that was committed but whose acknowledgement was lost keeps
its measurements, and only the truly missing span is marked not measuring.
 Home Watch rejects minutes more than 24 hours old or more
than a minute in the future, and accepts nothing while a restore runs (503; the probe retries).

**Clocks.** Each report carries the probe's send time, and the reply carries Home Watch's receive and send times;
the next report returns all four with the probe's receive time of **that** reply. That's NTP's exchange: it gives
the clock offset with an uncertainty of half the round trip, which on the LAN is a few milliseconds.

A fresh offset is only right for the clock as it is now. If the device's clock jumped, an offset measured
afterwards would misplace everything recorded before the jump. So:

- The probe numbers its **clock epochs**: a new epoch starts whenever its wall clock and its monotonic clock
  disagree by more than 1 s (a jump, a sleep with a clock change), or sooner where the platform can see a step
  directly (on macOS, any change in `kern.boottime`; see "Spike results: macOS"). Every minute summary, interval and exchange

  carries its epoch.
- **An exchange that straddles a clock step is thrown away.** Each of the probe's two timestamps in an exchange
  (sending the report, receiving the reply) carries its epoch; if they differ, the exchange gives no offset. A
  1.5 s step between them would otherwise yield an offset about 750 ms wrong with a small-looking uncertainty.
- **Epoch numbers are never reused by a device:** a persisted counter, bumped at every start as well as at every
  step. Home Watch also ignores any offset older than 25 hours, so an old one can't calibrate new data.
- **A new epoch's data waits for its first exchange.** A report's exchange is about the previous reply, so after an
  epoch begins the probe sends reports without that epoch's data until an exchange inside the epoch has completed;
  the report that carries it carries the epoch's first data too. (Data from earlier epochs goes as usual.)
- An offset applies only to data from **its own epoch**. Data from an epoch with no valid exchange is
  **uncalibrated**: kept, shown with "clock not checked", and never used for second-monitor matching.
- **The 24-hour rule applies to every kind of device**, the second monitor included.

- Home Watch flags a device's row when its offset is over 2 s, or when it changes epoch.

Minutes are filed by the probe's own clock, corrected by their epoch's offset.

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
- Device management stays a **parent** write, through phase 1's same-origin JSON guard, except a code for a room
  probe, which any member may get (same guard): at most 2 outstanding at a time per member, recorded as the device's
  `addedBy`, and never the code that sets the home network (a parent adds the first probe).

In local mode the same two routes work with the code or token alone.

The spike tests all of this **through the real ingress**: a tagged device, a kid's device, local mode, and a
cross-origin page, for both the WebSocket upgrade and the probe routes.

### Spike results: macOS

Run on 2026-11-30 on a Mac on macOS 26.7 (Apple silicon), with Ethernet and Wi-Fi both on the home subnet and a
VPN holding the default route. Each step ran twice: from a shell, and **under launchd** as a one-shot
LaunchAgent in the user's own session, the way the probe will run. Both gave the same results. Addresses and names
below are placeholders.

| Question | Result |
|---|---|
| Unprivileged pings every 0.2 s | **Yes**, under launchd, with no prompt. |
| Pinning pings to Wi-Fi | **Yes**: `ping -b <interface>`. **Required:** this Mac had Ethernet on the same subnet, so unpinned pings to the router left by cable. Over Ethernet the router answered in 3.2 ms on average (worst 6.7 ms); pinned to Wi-Fi, 10.4 ms on average with a 94 ms spike in 50 pings. |
| Per-send and per-reply records | **Yes**: `--apple-print-request` prints a line for **every request actually sent** (`64 bytes to …: icmp_seq=N`), and `--apple-time` prefixes every line with the local time to the microsecond. ping's own `Request timeout` notices are **not** usable: the review found they appear only when the count of outstanding packets reaches a new high, so an unanswered packet can have none, and ping advances its sequence even when a send fails. Times are wall-clock with no date. |
| Scheduling | ping's 0.2 s schedule is not reliable: the review saw a 1.45 s gap between consecutive sends on a busy machine. The ICMP sequence is 16 bits, so at 5 per second it wraps after about 3 h 38 min. |
| Watching for network changes | **Yes, unprivileged:** `route -n monitor` streams the kernel's routing-socket messages (interface up and down, addresses added and removed, routes changed) as they happen. `ipconfig getpacket <interface>` shows the DHCP server and lease, which change when the Mac joins another network. |
| Clock steps | `sysctl kern.boottime` is readable; the kernel moves it when the wall clock is stepped, so a change in it marks a step. (Not yet exercised: stepping the clock needs admin.) |
| The router | **Read per interface**: `ipconfig getoption <interface> router`. **Not** from the default route: a VPN held it here (a `utun` interface), so "the default gateway" would have been the tunnel. |
| The router's MAC | **Yes**: `arp -n <router>` lists it per interface (`ifscope`). macOS drops leading zeros in each byte, so the probe normalizes it before comparing. |
| Wi-Fi details | From `system_profiler SPAirPortDataType`: PHY mode, **channel, band and width**, **signal and noise**, transmit rate and MCS index. It takes about 4 s, so once a minute is fine. |
| Network name and access point ID | **Redacted** by both `system_profiler` and `ipconfig getsummary`, with no location permission to ask for from a script. On macOS the access point comes from the **channel and band** only, under the exactly-one rule above. |
| Local Network permission | No prompt appeared, and pings to LAN addresses weren't blocked. Reports go to Home Watch's tailnet address, which isn't a local-network address. |
| The internet target with a VPN up | Pinning to Wi-Fi reached the target outside the tunnel. Side by side with numenor, it's the Wi-Fi-pinned reading that matters. The probe also reports whether a VPN holds the default route, as context on the device's row. |

**What changes in the design:**

- The probe finds its Wi-Fi interface (`networksetup -listallhardwareports`) and pins every ping to it. A Mac
  with no Wi-Fi interface active is a **wired** probe, pinned to its wired interface.
- In "Measuring only at home", the router is **the measured interface's router**, read per
  interface, not the system's default route. The fingerprint is that router's address, its MAC on that
  interface, and that interface's subnet.
- **Slots come from the probe, not from ping.** The probe keeps its own ledger of slots: a run's first confirmed
  send (an `--apple-print-request` line) takes the slot of its time since boot (wall time minus `kern.boottime`,
  which a wall-clock step doesn't move), and each later send takes the next slot, unless the gap since the
  previous send is over 1.5 intervals, when the slots in between are missed. (A fixed grid was tried first: macOS
  `ping -i 0.2` actually sends every 0.2027 s or so, and a grid called that drift "missed", 5 or 6 slots a minute.)
  Each slot is filed in the minute of its own time. Then, per slot:
  - **answered**: a reply for that send arrived within 2 s of the send;
  - **timed out**: a confirmed send with no reply within 2 s; this is loss. A reply after that counts as late;
  - **missed**: no confirmed send landed in the slot (ping stalled, or a send failed); not loss.

  Jitter pairs and loss runs use adjacent **slots**, never adjacent ICMP sequence numbers, so a scheduling gap
  can't hide a missed slot or join two replies across it.
- **The sequence only pairs a reply with its send**, within the 2 s timeout. Two sends 65,536 apart (3 h 38 min
  at 0.2 s) are never pending at once, so the 16-bit wrap doesn't matter and runs aren't rotated; a run ends only
  at a clock step or a network change.

- **Clock steps:** the probe reads `kern.boottime` every second. The kernel changes it only when the wall clock
  is **stepped** (gradual slewing leaves it alone), so **any** change in it is a step, however small: a 500 ms
  step would otherwise make a 1.8 s reply look 2.3 s late. Outcomes are held until a `kern.boottime` reading
  taken after the reply (or after the 2 s deadline) matches the one taken before the send. A send whose bracket
  contains a step is counted **not measuring**, not loss or late, and a new clock epoch starts. The midnight
  rollover of `--apple-time`'s date-less times is resolved against the ledger's own timeline.
- **A network change pauses measuring until home is verified again.** With the network name and access point ID
  redacted, the probe can't see "a different Wi-Fi network" directly. Joining any network, including another one
  that reuses the home's addresses, means the measured interface loses its address and gets one again (by DHCP).
  So the **trigger** is any of these, and it stops measuring at once:
  - a `route -n monitor` message for the measured interface: link down, or its address removed or changed;
  - a `route -n monitor` message changing the interface's route to its router, or a different router in
    `ipconfig getoption <interface> router` (read every 30 s): a DHCP renewal can change the router while the
    interface keeps its address, subnet and link.

  Roaming between the home's own access points keeps the address and the router, so it doesn't trigger, and
  isn't meant to.

  **Resuming needs proof of a fresh router MAC, not a timer.** An ARP entry's timers track traffic, so they can't
  show that a mapping was looked up again, and a script can't flush the table. Instead the probe relies on the
  kernel discarding the interface's ARP entries along with its address, and checks that it did:
  1. after the trigger, the router's entry on that interface must be seen **absent** (or with a different MAC);
  2. then the probe pings the router once, pinned to the interface, and reads the new entry: that one was
     resolved after the change, so its MAC is the network's;
  3. it matches the fingerprint: `at home`. It doesn't: `away` (or `new_router`).

  If the old entry is still there unchanged after an address change, the probe can't tell, and stays `unknown`
  until it's seen absent. If the router doesn't answer, `unknown` too. Whether macOS discards the entries this way
  is checked under the LaunchAgent in the probe slice, by turning Wi-Fi off and on, joining another network with
  the same addresses (a phone hotspot set to the home's subnet), and renewing the DHCP lease; if it doesn't, a
  re-joined probe stays `unknown`, and this rule is revisited before the probe ships.
- **Always on, on a Mac:** a LaunchAgent runs only while its user is logged in. After a power cut, two separate
  settings decide whether the probe comes back: **"Start up automatically after a power failure"** (Energy
  settings) and **automatic login** (Users & Groups). **FileVault disables automatic login**, so on a
  FileVault-protected Mac mini the probe waits at the unlock screen until someone logs in; Settings shows
  "last heard from" so it's noticed. The MacBook Air must not sleep with its lid closed, or it reads Quiet while
  closed. The installer explains all three and changes none of them.

Still open for macOS: the installer's own path (download in the browser, Gatekeeper's view of a downloaded
script, the Login Items notice), which is tested when the probe and installer exist.

## Rooms and access points


Settings gains a **Home layout** panel (parents):

- **Rooms:** a name and an order for the page. Each has a stable id, so a rename keeps its history.
- **Access points:** a name ("Hallway mesh"), the room it sits in, its BSSIDs (optional) and channels with their
  band (optional). The router counts as an access point if it broadcasts Wi-Fi.
- **Devices:** name, kind, platform, home room, enrolled date, last heard from, current access point, clock offset,
  version.
- **The home network's fingerprint**, with "the home router changed" to accept a new one.

Stored in two files:

- `live/topology.json`: rooms, access points, device names and home rooms, and the fingerprint. Written like
  `settings.json` (temp file and rename, through the store's queue), **backed up** in the snapshot, and reloaded
  after a restore.
- `live/devices.json`: each device's **id, kind, token digest and revocation**. Written the same way, **never** in
  the snapshot. It's the authority for who may report and as what: the report handler reads the kind from here,
  never from topology.

**After a restore the two are reconciled**, with `devices.json` winning on identity and revocation:

- **A restore in place** leaves `devices.json` alone.
  - A device enrolled after the backup has a credential but no topology row. It keeps reporting, and gets a
    placeholder row ("Restored device", its kind, no room) for a parent to name.
  - A device removed after the backup comes back in topology but stays revoked, and shows as removed.
- **A restore onto a new machine** has no `devices.json`. Every device must re-enroll, and a probe told its
  token is unknown says so in its own log and on its row.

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
  - **Quiet**: none of the room's probes has reported in the last 5 minutes (devices off, asleep or away).

  As built (slice 8a): "clean" for a room probe is the Check my connection rule plus loss: over the 15 minutes, no
  gap of a second or more, spikes under 2% of **answered** round trips, jitter under 10 ms, and **under 2% of sends
  lost** (a probe that loses every tenth ping isn't smooth, though no single gap reaches a second). "The house
  internet is impaired" means impaired time inside a phase 1 **internet incident** in the same 15 minutes, so a
  blip too short to be an incident doesn't mark every room. A device in state `unknown` (re-checking the network
  for a few seconds after a change) still counts as reporting; `away` and `new_router` don't. Everyone sees each
  device's band, signal word and access point name; channel numbers stay parent-only, like the access points'.

  Tuned from the first day's data: a room card stamps **one pill per trouble**, so the room's own connection
  and the house internet read apart: **Laggy Wi-Fi** (slow or jumpy replies) or **Wi-Fi dropouts** (lost replies,
  gaps; "connection" for a wired probe), and **Slow internet**, either or both; otherwise one pill (**Good Wi-Fi**
  or Good connection, **Probe offline**, Not enough data, No probe). Rooms with no probe at all share one line
  after the cards. Sentences give counts ("3 of 143 replies took over 100 ms, usually 16 ms") rather
  than shares. A probe must have measured **5 of
  the 15 minutes** to be judged: a Mac waking for a moment to fetch mail, or dozing off, reads **Not enough data**
  instead of a verdict on a few hundred pings, and is left out of the room's totals. In the history strips, a
  stretch is marked laggy only when its slow replies cross the 2% line (the house's Wi-Fi had about 1% over
  100 ms as a baseline, so marking any slow reply lit up every stretch).

- **Tap a room** for the detail: each device's 24 h strip of round trips and spikes, drawn on the same time axis
  as the house internet strip, with access-point changes marked ("moved to Hallway mesh at 9:14 pm").

  As built (slice 8b, server): `GET api/rooms/:id/history?from&to` takes the house strip's own span (10 minutes
  to 48 hours, default the last day) and answers in bins of a minute (spans up to 2 hours) or five minutes. A
  device is in a room's history if it usually lives there or measured from there; each bin is its minutes measured
  from this room (median, max, spikes, loss, longest gap, clean), or marked elsewhere when it spent the bin only in
  other rooms. Where it was comes from each report's Wi-Fi reading, read back from the committed raw records: a
  minute is placed by its own batch's reading (a backlog sent after an outage lands where its minutes were), and a
  reading is timed by the end of its batch's last minute. A reading that can't tell (no Wi-Fi reading, or
  re-checking the network with only a channel to go by) keeps the place before it and isn't a change; from home, an
  access point that isn't in the list means the home room, as on the live card. Access-point changes are listed
  with the access point's or room's name, "wired" or "away"; radio ids and channels never leave. A room whose only
  probe is measuring from another room says so (`elsewhere`) instead of reading "no probe yet".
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
  - its **eligible** intervals: time it was measuring with a known quorum **and its own LAN gateway known and
    unimpaired** (answering, and not late). Erebor reaches the router through a powerline link, so when its
    gateway is silent or slow, the stall may be on erebor's side of the router and says nothing about the
    internet. Only eligible time counts, for coverage and for overlap alike;
  - its **finalized-through watermark**: everything before it is final (phase 1's 120 s horizon has passed).
    Numenor advances its copy of the watermark only through **contiguous** batches: a missing sequence number
    holds it back until the batch, or an **expired** record covering it, arrives. As a backstop, a sequence
    number still missing when later batches cover time over 25 hours past it is treated as expired. The
    watermark is **corrected by its epoch's offset** before it's compared with numenor's incident times; an
    uncalibrated watermark doesn't advance.
- **Numenor keeps its own intervals too.** Phase 1's incident record keeps only the impaired duration, so when an
  internet incident is finalized numenor journals its **impaired intervals** with it. Matching can then run
  hours later, from the journal alone.
- **Matching applies to internet incidents only** (the quorum ones the PDF lists). It compares numenor's impaired
  intervals with erebor's, after correcting erebor's clock by the offset of the epoch those intervals came from.
  The rules apply in this order:
  1. **Pending:** erebor's contiguous watermark hasn't passed the incident's end yet.
  2. **Unknown:** erebor's eligible intervals cover under 90% of numenor's impaired time; or any of it is
     uncalibrated; or the offset's uncertainty is over 1 s. **Coverage comes first**: without it, no overlap
     claim is made either way.
  3. **Seen by both:** erebor's impaired intervals, **intersected with its eligible intervals**, overlap at least
     half of numenor's impaired time. Impairment erebor saw while its own gateway was in trouble never counts.
  4. **This server only:** they overlap less than 10% of it.
  5. **Partly seen:** anything between.

  A silent second monitor can't leave an incident pending for ever: 24 hours after the incident ends (the
  acceptance window, after which no evidence for it can arrive), a pending match becomes **Unknown**.

  This mirrors phase 1's first-hop rule: no finding without coverage.
- **The finding is stored** with its evidence (overlap seconds, erebor's eligible seconds, the clock offset and its
  uncertainty) in the incident journal, once it's no longer pending. The page, CSV and PDF all read that record,
  so they always agree.
- **The page** shows "Seen by both monitors", "This server only", "Partly seen" or "Second monitor: unknown" on
  each incident. A long run of "this server only" points at numenor's own cable, port or card.
- **The PDF** adds a "Second monitor" column to the incident table and a headline clause: "12 of the 13 checked
  were also seen by a second monitor on a separate machine." It states how many incidents had enough coverage to
  check. The method page explains the second monitor in one sentence, without host names, and says what agreement
  does and doesn't show: it rules out one server's own hardware, not equipment both servers share, such as the
  router.
- **The CSV** incident rows gain `second_monitor`, `second_monitor_overlap_s` and `second_monitor_eligible_s`.

**Erebor's path is different from numenor's**, which is what makes it a good second vantage. It's wired to a
switch that reaches the router over **ethernet-over-power**, not numenor's switch. So:

- Agreement rules out numenor's own card, cable **and switch**, though not the router or anything past it that
  both share.
- The powerline link has troubles of its own. Erebor's LAN-gateway probe sees them, and they become erebor's own
  "home network" incidents. The rule above keeps them out of the matching.
- **The powerline link gets measured for free.** Erebor's LAN-gateway history is a record of that link's quality.
  When the operator tries a MoCA link instead, a note at the switch-over gives a before-and-after comparison.

## Storage

Following phase 1's layout. Phase 1's snapshot copies a fixed list of top-level `live/` directories and files, so
the new ones are top-level and added to that list by name:

```
raw/probes/<device-id>/YYYY-MM-DD.ndjson   batches as received, with batch id, receive time and arrival decisions; 30 days
raw/probes/received.ndjson                 the receive log: batch ids accepted, in order; 30 days
live/probe-applied.json                    the applied cursor                                  (snapshot)
live/probe-compaction.json                 probe days closed                                   (snapshot)
live/probe-minutes/YYYY-MM-DD.ndjson.gz    per device per target per minute; 90 days        (snapshot)
live/probe-hours/YYYY-MM.ndjson.gz         the same per hour; forever                        (snapshot)
live/monitor/YYYY-MM-DD.ndjson.gz          the second monitor's intervals and watermarks; 90 days (snapshot)
live/checks.ndjson                         Check my connection results (summaries); forever  (snapshot)
live/topology.json                         rooms, access points, devices' names and rooms     (snapshot)
live/devices.json                          token digests, revocations                         (never backed up)
```

**Receiving a batch, and recovering from a crash or a restore.** Phase 1 rebuilds its own data from a wall-time
watermark. Batches from devices can't be: they arrive out of order and late. So received data has its own
contract:

1. **The commit point.** A batch is accepted in two appends, each `fsync`ed before the next:
   - the **raw record**: the batch, its batch id, the receive time, and the **decisions made on arrival**:
     which minutes or intervals were admitted (the 24-hour rule, closed days) and the epoch offset applied;
   - then the **receive-log entry**, which names that exact raw record (file, byte offset, length and SHA-256).

   The log entry is the commit; only then is the batch acknowledged. A raw record with no log entry (a crash
   between the two appends) is ignored, and a retry of the same batch writes a new raw record, with its own
   decisions, and the log entry names that one. A resent batch whose id is already logged is acknowledged and
   ignored.
2. **Applying.** Accepted batches are applied, in receive-log order, through the store's queue, to the derived
   files (probe minutes, monitor intervals, rebuilt hours, and the second-monitor findings they settle). These
   writes don't go through phase 1's buffered appender, which logs a failed write rather than failing: each is
   written and `fsync`ed directly, and any error stops applying. **The applied cursor advances only after every
   derived write for that entry has succeeded and reached disk.** A failure leaves the cursor where it was, and
   applying retries on the next report or timer. Applying is idempotent: a minute or interval is keyed by
   device, target and time, and a finding by incident, so re-applying an entry whose writes partly landed is
   harmless.

3. **The snapshot** is published under the same queue, so it holds the derived files and the applied cursor as
   one consistent pair.
4. **On start and after a restore**, every receive-log entry after the applied cursor is applied again, using
   the **recorded** decisions, not fresh ones. A batch accepted three days before an older backup was restored is
   re-applied as it was accepted, even though today's 24-hour rule would refuse it, and even into a day that has
   since closed: that day's hours are rebuilt.

**Probe days close later than phase 1's**, with their own close state (`live/probe-compaction.json`), since phase
1's later refold only recompresses files. Probes can send minutes up to 24 hours late, so a probe day closes at
00:05 **plus 25 hours**, after the last minute it can still accept. Arrivals for a closed day are refused on
arrival (the 24-hour rule already refuses them); only replay can reopen one, as above.

- **Raw is kept 30 days**, like phase 1's. A backup older than that restores without the batches received since,
  and that time shows as not measuring.
- **Size:** probes send minutes, not every ping. Three targets × 1,440 minutes, plus Wi-Fi readings, is a few
  hundred KB per device per day before gzip. The second monitor's intervals are smaller still on a quiet day.

The spike's restore tests cover an older backup restored in place and a restore onto a clean machine.

## API

| Method | Path | Who |
|---|---|---|
| GET | `api/rooms` | Readers. Room cards: status, last 15 minutes, devices. |
| GET | `api/rooms/:id/history?from&to` | Readers. Per-device minutes for a room. |
| GET (upgrade) | `api/check/ws?room=<id>` | Readers, own origin only (see "Who may run a check"). |
| GET | `api/checks?from&to` | Readers. Final results only. |
| GET | `api/checks/:run-id` | Readers. One result, provisional or final. |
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
| 2 | homeWatch | **Spike, written up in this plan.** The macOS part is done (see "Spike results: macOS"); the rest follows its platform. It settles the contracts before anything depends on them: (a) path eligibility: `tailscale status --json` as Home Watch's service user, matching a caller to its peer, telling direct-at-home from direct-from-outside and relayed; (b) the exact routes through the real ingress: WebSocket upgrade and probe routes, for a tagged device, a kid's device, local mode and a cross-origin page; both transports benchmarked; (c) on a Mac, a Windows 11 PC and a Linux laptop: send schedules at 0.2 s, Wi-Fi fields with and without location permission, under the real scheduler; each installer through the browser download with stock protection on; Local Network prompts. |
| 3 | homeBase | The catalog's `websocket: true` flag and the conditional upgrade headers for that app's location. Needs the operator's OK. |
| 4 | homeWatch | `lib/topology.js` with stable room ids, `live/devices.json`, the Home layout panel, `api/topology`, enrollment codes, `api/devices`, the fingerprint. |
| 5 | homeWatch | **Check my connection:** the gated upgrade, server-timed echoes, path eligibility, the void rules, the provisional-then-final verdict, saved results. |
| 6 | homeWatch | `api/probe/enroll` and `api/probe/report`, the third route class, the receive log, the clock exchange, probe minutes and hours, the late day close, the snapshot and replay. Tested with a fake probe. |
| 7 | homeWatch | The second monitor: interval and watermark export from the classifier, erebor's reporting, matching, the journal record, the page labels, the CSV columns and the PDF column and headline. |
| 8 | homeWatch | The Rooms section: `api/rooms`, room status, the room detail strips. |
| 9 | homeWatch | The macOS and Linux probes and installers in `probes/`, including Linux's `--always-on`, for the always-on floor devices. |
| 10 | homeWatch | The Windows probe and installer, for the kids' PCs. |


**The order being built:** the operator chose the Mac probe first, for a Mac mini and a MacBook Air that stay on
and on Wi-Fi. So after the macOS spike: 4 (topology and enrollment), **the spike's ingress check for the probe
routes** (a tagged device, a kid's device and local mode through the real ingress, which 6 depends on), 6
(reporting), **9's macOS half**, then 8

(the Rooms section), so two floors are measured and shown before anything else. Then 3 and 5 (Check my
connection), 7 (the second monitor), the Linux half of 9, and 10 (Windows), each preceded by its part of the
spike.

Check my connection (5) needs only 3 and 4. The second monitor (7) needs only 4 and 6.

## How we'll know it works

- **Fixtures:**
  - the Check my connection verdict table, each void rule, and the provisional verdict replaced by the final one;
  - each room status;
  - the probe's answered, timed-out and missed sends, and jitter and loss runs merged across minutes into hours;
  - at home, away, unknown and new router, including the home server going silent while the fingerprint still
    matches (loss, not away), the gateway's neighbour entry vanishing during a router outage (still loss), and a
    reconnect that can't read the MAC (unknown until verified);
  - jitter merged across a minute boundary only between consecutive, answered slots;
  - the check's run id read back provisional then final, an echo for an unknown or repeated challenge ignored, a
    run with no echoes, an early close, and a page hidden at the start;
  - matching: seen by both, this server only, partly seen, unknown at 89% and 90% coverage, unknown with a large
    clock uncertainty or uncalibrated data, pending before the watermark and while a batch is missing, pending
    turning unknown after 24 h, and two incidents whose envelopes overlap but whose impaired intervals don't;
  - a crash after a batch is logged but before it's applied (re-applied on start), a crash between the raw
    append and the log entry (the orphan ignored, the retry applied with its own decisions), a derived write that
    fails (the cursor stays put), and a restore of an older backup that re-applies a batch today's 24-hour rule
    would refuse;
  - an expired record releasing the watermark after a long outage, and the 25-hour backstop when one never comes;
  - a clock exchange straddling a 1.5 s step, rejected;
  - a check whose last six challenges take 700 ms each, counted as spikes;
  - a resent batch stored once, minutes outside the 24 h window refused, a revoked token refused at once, a room
    probe's token refused for monitor evidence;
  - a cross-origin WebSocket upgrade refused, a probe route refusing a browser-style request;
  - an older backup restored in place (credentials unchanged, revoked devices stay revoked, a device enrolled
    since the backup gets a placeholder row and keeps reporting), and a clean-machine restore (devices must
    re-enroll, room history intact).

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

## Answered questions

1. **Erebor's network position:** wired, on a switch that reaches the router over ethernet-over-power. A MoCA
   link may replace it after testing. See "Erebor's path is different."
2. **Which devices first:** an always-on Wi-Fi device on the main floor and another on the second floor. The
   kids' Windows PCs are optional, and they're often switched off, so probes must tolerate patchy coverage (see
   "Coming and going is normal"). The operator's workstation is wired, on the same powerline switch as erebor.
   The always-on floor devices come first; PR 9 builds their platform's probe.
3. **Tagged devices:** a device token alone is enough; no family login is required.
4. **The Home Base WebSocket change:** OK. It's needed for **any** app behind Home Base's nginx to use
   WebSockets at all, since nginx doesn't pass upgrades unless told to. No current suite app uses them, so it's
   an opt-in flag per app.
5. **Phase 3:** the app-health panel, the home server's own health and `tailscaled` status move there.
6. **Device names:** fine on the shared page.

## Later (not in this plan)

- **Phase 3:** the items moved from phase 2 above, plus phase 1's phase-3 list: WAN load over SNMP, a throughput
  test with latency under load, and a Home Push alert when the connection comes back.
- **A wall display:** a large-type view of the household banner and the room cards for a spare screen.
- **Probes on phones:** iOS and Android don't allow a background pinger without an app. Check my connection
  covers phones for now.
- **A system-wide Mac probe** (asked for 2026-12-01). Today's probe is a per-user LaunchAgent: it runs only while
  the user who installed it is logged in (a locked screen or another user on the screen doesn't stop it; logging
  out or a restart does). That fits a kid's own computer, which only matters while it's in use. For an always-on
  Mac that should measure whoever is (or isn't) logged in, add `install.sh --system`: a **LaunchDaemon** installed
  with `sudo`, started at boot (after the unlock, on a FileVault Mac) and running as a dedicated low-privilege
  account, never root. Same probe, same token and report route. Needs a short spike first, from a daemon with
  nobody logged in: the Wi-Fi reading (`system_profiler`; with no session to hold a location grant, even the
  channel may be withheld), `route -n monitor`, unprivileged ping, and whether macOS 15's Local Network prompt,
  which a daemon can't answer, blocks it. It relaxes "No admin, ever" (Not looking like malware), and the
  Platforms table's "Runs as" and "Visible as" differ for it, so it stays opt-in and the plan says so when it's
  built. (Linux's equivalent is `--always-on`; the Mac's is named for the `sudo` it needs.) FileVault still holds a
  Mac at the unlock screen after a power cut, daemon or not.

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

**Codex round 2** asked for changes. It found the slice order resolved and the other round-1 findings partly
resolved. What changed:

| Finding | Change |
|---|---|
| Receive-log replay had no recovery contract | A batch commits with its arrival decisions, then is acknowledged. It's applied through the queue with an applied cursor that's published with the derived files. Start-up and restore re-apply from the cursor using the recorded decisions, reopening closed days if needed. |
| Restored topology could orphan valid credentials | `devices.json` holds id, kind, digest and revocation, and is the authority. After an in-place restore, devices enrolled since the backup get placeholder rows; devices removed since stay revoked. |
| Second-monitor findings could finalize on wrong evidence | Clock epochs, with offsets applied per epoch and uncalibrated data excluded. The watermark advances only through contiguous batches. Pending becomes unknown after 24 h. Numenor journals its impaired intervals at finalization. Coverage is checked before overlap. Internet incidents only. |
| A gateway outage could empty the neighbour cache and suppress the outage | The MAC is needed to verify, not to stay verified. Only a link or route change forces re-verification. A replaced router is reported as `new_router` for a parent to confirm. |
| Local mode had no path-eligibility branch; 5 s polling can miss changes | In every mode the caller must match a tailnet peer, or the check is unavailable. The guarantee is narrowed to the path at each poll. |
| The check had no result lifecycle; validity gaps | A run id, saved provisional, read back by the page, finalized after the horizon. One echo per challenge, visible at the start, an established stream, a full run, and at least half answered. The HTTP fallback is left unspecified until the spike chooses it. |
| Jitter couldn't merge exactly across minutes | Slots are numbered; a minute keeps its first and last slot; a boundary pair needs consecutive answered slots. Probe days have their own close state. |
| Windows sampling and launch | A pool of 10 `Ping` instances per 0.2 s target, or 1 s. The installer runs with process-scoped `RemoteSigned`. The task stays visible, with the window hidden on its action, and it starts and continues on battery. |
| Nits | Origin compared as `new URL(APP_PUBLIC_URL).origin`. Each void reason has its own message. |

**Codex round 3** asked for changes. It found the other round-2 findings resolved. What changed:

| Finding | Change |
|---|---|
| The applied cursor could get ahead of durable data | Derived writes are `fsync`ed directly, not through phase 1's buffered appender, and an error stops applying. The cursor advances only after every write for an entry is on disk. Each receive-log entry names its exact raw record, so an orphan from a crash between the two appends is ignored. |
| An expired batch could stall the monitor watermark for ever | The sender sends an expired record for sequence numbers it drops. The receiver also treats a sequence still missing 25 hours past its neighbours as expired. |
| An exchange could straddle the clock step it isolates | An exchange whose two probe timestamps are in different epochs is rejected. The watermark is epoch-corrected before comparison, and an uncalibrated one doesn't advance. |
| Closing the check at 30 s dropped slow final echoes | Sending stops at 30 s; outstanding challenges run to their 2 s deadlines before the result is saved. |
| Nits | A different MAC seen at any time means `new_router`; only a missing entry is tolerated. A provisional check keeps its original finalization time across a restart. |

**Codex round 4** approved, with one nit: an expired record now covers only sequence numbers Home Watch doesn't
already have, so a committed batch whose acknowledgement was lost keeps its measurements.

**Codex round 5** reviewed the operator's answers and asked for one change: erebor's gateway rule filtered
coverage but not overlap, so powerline trouble could still count towards "seen by both." Matching now uses one
**eligible** set (erebor's quorum known and its gateway known and unimpaired) for both coverage and overlap. Nits:
the probe intro mentions `--always-on`, and Quiet is defined per room.
