# Plan: Home Watch phase 2 — is it the Wi-Fi or the internet?

Status: draft for the operator's review. Nothing here is built yet.

## Why

Phase 1 answers "is the internet down?" from one wired server. The question the household actually asks most
is narrower: **"why is my game lagging?"** When a kid says "lag" or "jitter", the cause is in one of three places:

1. **Their room's Wi-Fi**, between their device and the access point or router.
2. **The house's internet**, which Home Watch already measures every second.
3. **Beyond us**: the game's own servers, or the route to them.

Home Watch knows (2) at every moment. Phase 2 adds (1): a way to measure the leg from a device in a room to the
home network, and to set the two side by side for the same seconds. If both are clean, the honest answer is (3).

Phase 2 also adds the **second vantage point** phase 1 promised: a second Home Watch on erebor. When both servers
see the same stall at the same time, it is the network's, not one server's cable, port or network card. That is
stronger evidence for Spectrum.

The router's own admin pages show some of this, but only behind admin credentials, and nobody else in the house
can see them. Home Watch stays the one dashboard everyone can open.

## Decisions

| Question | Decision |
|---|---|
| Names | **Probes** for the small programs on household devices; **Home Watch** for the server. **Check my connection** for the in-browser test. The erebor instance is the **second monitor**. |
| Two tiers | **Tier 1: Check my connection**, a browser page, nothing to install. **Tier 2: background probes**, using only tools each operating system already ships. Tier 1 comes first: it's useful the day it ships and works on every device, phones and iPads included. |
| How probes talk to Home Watch | **They push; Home Watch never connects to a device.** Outbound HTTPS over the tailnet, a batch every 60 s. A device that listens for connections would trigger firewall prompts and look like a backdoor. |
| Who counts as a device | Each probe **enrolls once** with a one-time code a parent creates, then reports with its own device token. The erebor second monitor enrolls the same way. |
| Topology | **Rooms, access points and devices are set up by a parent** in Settings. A measurement belongs to the room of the access point the device is on when that's known, otherwise to the device's home room. |
| What a probe may do | Measure network timing and read the Wi-Fi link (signal, channel, rate, access point where the OS allows). Nothing else: no process lists, no browsing, nothing about what's being played. See "Not looking like malware." |
| Updates | **No self-update.** A probe never downloads or runs code it wasn't installed with. Home Watch can change its settings (as data), and shows when a probe is out of date; a parent re-runs the installer. |
| Who sees rooms | **Everyone in the household**, like the rest of the page. Device names are chosen by a parent and visible to everyone. Only parents change topology, enroll or remove devices. |
| The household answer | **Unchanged.** The plain-language banner at the top stays about the internet. Rooms get their own section and their own words. |
| Reports for Spectrum | **Rooms stay out of the PDF.** In-home Wi-Fi isn't Spectrum's business. The PDF gains one thing: whether the second monitor saw each incident too. |
| Public IPs | Same rule as phase 1: none in the repo, out of reports by default. Probes learn the home server's **LAN** address from Home Watch at enrollment; it's never in the repo. |

## Tier 1: Check my connection

A kid opens Home Watch on the device that's lagging and taps **Check my connection**. For 30 seconds the page
measures the round trip from that device to the home server, ten times a second, while Home Watch records what
the internet was doing during the same seconds. Then it answers in one sentence.

### What it measures

- **Round-trip time** to the home server, 10 per second, over one long-lived connection (a WebSocket, below).
- **Jitter**: the average change between consecutive round trips. This is the number games and speed tests call
  jitter. A steady 30 ms is fine for most games; 8 ms jumping to 120 ms and back is what feels like lag.
- **Spikes**: round trips over 100 ms (the spike threshold, tunable).
- **Gaps**: no reply for 1 s or more.
- **The house internet, same 30 s:** Home Watch's own probes for those seconds: impaired seconds, late replies,
  and its median and worst round trip to the internet targets.

### The answer

| Device leg | House internet | What the page says |
|---|---|---|
| Clean | Clean | "Your connection to the house is solid, and the internet is fine right now. If your game still lags, the problem is past our internet, probably the game's servers." |
| Spiky or gaps | Clean | "Your Wi-Fi is the problem: 9 spikes over 100 ms in 30 seconds, while the house internet was steady. Try moving closer to the access point, or use a cable." |
| Clean | Impaired | "The house internet is stalling right now; your Wi-Fi is fine." Plus the household banner's sentence. |
| Spiky or gaps | Impaired | "Both: your Wi-Fi is spiky and the house internet is stalling too." |

The detail (median, jitter, spikes, a 30 s strip with both lines) sits under the sentence for the curious.

"Clean" for the device leg means: no gap, spikes under 2% of samples, jitter under 10 ms. Those are starting
defaults and join phase 1's tunable settings.

### Where the device is

A browser can't read Wi-Fi details or which access point it's on. The page asks once, "Which room are you in?",
from the parent-managed room list, and remembers the answer on that device. The result is saved with the room, the
device's name as the household knows it (if a probe is enrolled from it), and the member who ran it. Parents
see the history of checks per room; that's how a pattern ("the den is always spiky after 8 pm") shows up before
any probe is installed.

### Why a WebSocket, and the one Home Base change it needs

Each ordinary request to Home Watch passes through Tailscale Serve and nginx, and nginx asks Home Base who the
caller is (the identity lookup) **on every request**. Ten requests a second would add that lookup's own timing
noise to the very jitter we're measuring, and load Home Base for nothing.

A WebSocket is identified once, when it opens, and then carries 10 small messages a second with nothing in
between. The server answers each one immediately; the browser times the round trip.

Home Base's generated nginx locations don't pass WebSocket upgrades today. **This needs one Home Base change:** a
catalog flag (`websocket: true`) that adds the upgrade headers (`proxy_http_version 1.1`, `Upgrade`,
`Connection`) to that app's location. It's a separate homeBase PR and needs the operator's OK.

If the spike shows a WebSocket can't get through Tailscale Serve cleanly, the fallback is plain requests at 4 per
second, with the identity lookup's time measured on the server side and reported as a caveat.

### The path it measures, and when it doesn't

The device reaches the home server over the tailnet. Normally that's a **direct** connection across the home LAN,
so the round trip is device → Wi-Fi → access point → switch → home server: exactly the leg we want.

If Tailscale is **relaying** that device's traffic (through a DERP server on the internet), the measurement would
run through the internet and mean nothing about Wi-Fi. Home Watch asks its own `tailscaled` whether the caller is
direct or relayed (`tailscale status --json`, the peer's current address), and says "This check can't measure
your Wi-Fi right now: your device is reaching the house through the internet" instead of a verdict. The spike
confirms Home Watch's service user can read that status.

## Tier 2: background probes

A probe runs all the time on a household computer, measuring the room's Wi-Fi leg whether or not anyone is
complaining. It's what turns "it was laggy last night" into a chart.

### What a probe measures

| Target | Every | Why |
|---|---|---|
| The **home server's LAN address** | 0.2 s where the OS allows it unprivileged, else 1 s | The cleanest Wi-Fi measure: a wired server that always answers promptly. |
| The **LAN gateway** (the device's own default gateway) | 1 s | The router as the game sees it. Routers answer pings slowly when busy, so this is context, not the verdict. |
| **One internet target** (1.1.1.1) | 1 s | The whole path the game uses. Compared with the home server's own 1.1.1.1 readings for the same seconds, the difference is this room's share. |
| **The Wi-Fi link** | 60 s | Signal and noise, channel and band, link rate, and the access point's ID (BSSID) where the OS gives it. |

Each minute the probe's samples become a **minute summary per target**, with the same exact counts and mergeable
latency histogram phase 1 uses, plus jitter, spike count and the longest loss burst.

**The probe measures only at home.** At enrollment Home Watch tells the probe the home gateway's address and the
home server's LAN address. If the device's default gateway isn't that address, or the home server doesn't
answer, the probe stays idle and reports "away". A laptop at school or a friend's house reports nothing about
that network. A sleeping device is a gap, shown as "not measuring", never as loss.

### Platforms: only what the OS already ships

| | macOS | Windows | Linux |
|---|---|---|---|
| Runs as | a `zsh` script under a **LaunchAgent** (the user's own, no admin) | a **PowerShell** script under a per-user **Task Scheduler** task (no admin) | a `bash` script under a **systemd user service** |
| Pings with | `/sbin/ping` | .NET's built-in `Ping` class from PowerShell (it allows sub-second intervals; `ping.exe` doesn't) | `ping` (iputils) |
| Wi-Fi link from | `system_profiler SPAirPortDataType` (signal, channel, rate); `ipconfig getsummary` | `netsh wlan show interfaces` | `iw dev <if> link` |
| Reports with | `curl` | `Invoke-RestMethod` | `curl` |
| Visible as | "Home Watch probe" in System Settings → Login Items | "Home Watch probe" in Task Scheduler | `systemctl --user status home-watch-probe` |

**The access point's ID is getting harder to read.** Recent macOS and Windows 11 releases hide the BSSID (and on
macOS often the network name) from programs that lack **location permission**. Linux still shows it. So:

- The probe reports the BSSID when it can see it.
- Each access point in Settings lists its BSSIDs if known, and **its channels**. Access points in one house
  usually sit on different 5 GHz channels, so the channel alone often identifies the access point.
- Matching is BSSID first, then channel, then "unknown access point".
- On Windows, turning on Settings → Privacy → Location → "Let desktop apps access your location" restores the
  BSSID. The installer explains this and doesn't require it.

The spike establishes exactly what each OS gives an unprivileged script today, and the table above is corrected
before any probe code is written.

### Not looking like malware

Security tools flag behaviour, not intent. The probes avoid every pattern they look for:

- **Plain, readable scripts.** No compiled program to sign, no obfuscation, no encoded commands. The source is
  in this repo (`probes/`), and Home Watch serves the same files.
- **No admin, ever.** Each probe installs into the user's own profile and runs as that user.
- **The OS's normal "run at login" mechanism, under a clear name.** It shows up where the OS lists background
  items, and the installer prints where.
- **Outbound only.** It never listens on a port.
- **Never fetches code.** Home Watch's replies carry settings (intervals, targets) as data, never instructions to
  run.
- **Install by download, then run.** The page offers the script to download, shows its contents, and gives the
  command to run it. No `curl … | sh`, no `powershell -ExecutionPolicy Bypass -EncodedCommand`.
- **Windows execution policy.** Windows refuses scripts by default. The installer documents the narrowest fix:
  `Unblock-File` on the downloaded script and `Set-ExecutionPolicy RemoteSigned -Scope CurrentUser`, the common
  setting for running your own local scripts. It never uses `Bypass`.
- **An uninstaller** that removes the script, the scheduled item, and the token, and tells Home Watch so.

The spike runs each installer on a stock machine with the default protection on (Microsoft Defender, macOS
Gatekeeper and XProtect) and records the result. If Windows still objects to the PowerShell approach, the
fallback is a signed program, which needs a code-signing certificate; that is an operator decision, not a
default.

### Enrolling a device

1. A parent opens **Settings → Devices → Add a device**, picks the platform and the device's home room, and gives
   it a name ("Sam's PC").
2. Home Watch shows a **one-time code** (valid 15 minutes) and the steps for that platform.
3. On the device, the installer is run with the code. It calls `api/probe/enroll` and receives a **device id**
   and **device token**. The token is stored in the user's profile, readable only by that user. Home Watch keeps
   only its SHA-256 hash.
4. The probe starts and reports within a minute. Settings shows "last heard from" and the access point it's on.

**Removing** a device in Settings revokes its token at once; its history stays, marked "removed".

### Reporting

`POST api/probe/report`, `Authorization: Bearer <device token>`, JSON, at most 256 KB:

- a batch sequence number, so a resent batch is stored once;
- the device's clock at sending, so Home Watch can spot skew (over 2 s is flagged on the device's row);
- the finished minute summaries since the last report, and the latest Wi-Fi link reading;
- the probe's version and OS.

The reply carries the probe's settings, as data. If Home Watch is unreachable, the probe keeps up to 24 hours of
minute summaries and sends them when it can. Home Watch rejects minutes more than 24 hours old or in the future.

**Over the tailnet, and the gate.** Probes reach Home Watch at its published tailnet address, like the page.
Phase 1's gate wants a household member's identity for every request and same-origin JSON for writes. Probe
routes are a third class:

- **They need a valid device token,** checked by digest.
- **A member's identity is recorded when present but isn't required.** The erebor second monitor and a shared
  family PC may be **tagged** tailnet devices, which carry no member identity. The token is the credential; the
  tailnet still decides who can reach the address at all.
- **No browser can use them by accident.** They accept only `Authorization: Bearer` with a JSON body. A browser
  can't send that header to another origin without a CORS preflight, which Home Watch never answers.

In local mode the same routes work with the token alone.

## Rooms and access points

Settings gains a **Home layout** panel (parents):

- **Rooms:** a name, and an order for the page.
- **Access points:** a name ("Hallway mesh"), the room it sits in, its BSSIDs (optional) and channels (optional).
  The router counts as an access point if it broadcasts Wi-Fi.
- **Devices:** name, platform, home room, enrolled date, last heard from, current access point, version.

Stored in `live/topology.json`, written like `settings.json` (temp file and rename, through the store's queue) and
published in the backed-up snapshot alongside it. After a restore it's reloaded, like notes and settings.

## The page

A **Rooms** section below the internet section, visible to everyone:

- **One card per room:** a status word, the device leg's median and jitter for the last 15 minutes, spikes, the
  devices reporting and the access point each is on, and signal strength in words (Strong, Fair, Weak).
- **Room status words:**
  - **Smooth**: every reporting device's leg is clean.
  - **Spiky**: a device has spikes or jitter over the defaults, while the house internet is clean.
  - **Internet**: the house internet is impaired; the room's leg is clean.
  - **Spiky + internet**: both.
  - **Quiet**: no probe reporting in the last 5 minutes (devices asleep or away).
- **Tap a room** for the detail: each device's 24 h strip of round trips and spikes, drawn on the same time axis
  as the house internet strip, with access-point changes marked ("moved to Hallway mesh at 9:14 pm").
- **Check my connection** is a button at the top of the section, so it's one tap from the household banner.

Phase 1 kept the page fast on a phone; the Rooms section loads after the internet section and doesn't delay it.

## The second monitor: erebor

- **Erebor runs its own Home Watch**, installed from Home Base like numenor's, with its own probes, incidents and
  page. It works on its own if numenor is down.
- **It reports to numenor as an enrolled device** of kind `monitor`, over the same report route: its finished
  minutes and its incident journal records, every 60 s. Numenor stores them as the second monitor's history.
- **Matching incidents.** For each of numenor's internet incidents, numenor looks at erebor's data for the same
  seconds (±5 s for clock difference):
  - **Seen by both:** erebor had an internet incident overlapping it.
  - **This server only:** erebor measured at least 90% of those seconds and had no overlapping incident.
  - **Unknown:** erebor wasn't measuring enough of them.

  This mirrors phase 1's first-hop rule: no finding without coverage.
- **The page** shows "Seen by both monitors" or "This server only" on each incident. A long run of "this server
  only" points at numenor's own cable, port or card.
- **The PDF** adds a "Second monitor" column to the incident table and a headline clause: "12 of 14 also seen by
  a second monitor on a separate machine." The method page explains the second monitor in one sentence, without
  host names.
- **The CSV** incident rows gain a `second_monitor` column.

What makes erebor a good second vantage depends on where it's plugged in. Ideally it's wired to a **different**
switch or router port than numenor. See the open questions.

## Storage

Following phase 1's layout:

```
raw/probes/<device-id>/YYYY-MM-DD.ndjson     the device's minute summaries and Wi-Fi readings as received; 30 days
live/probes/minutes/YYYY-MM-DD.ndjson.gz     per device per target per minute; 90 days
live/probes/hours/YYYY-MM.ndjson.gz          the same per hour; forever
live/checks.ndjson                           Check my connection results (summary only, no per-sample data); forever
live/monitor/<device-id>/…                   the second monitor's minutes and incident records, as received
live/topology.json                           rooms, access points, devices, token digests, enrollment codes
```

Probes send minutes, not every ping, so storage stays small: 3 targets × 1,440 minutes, plus Wi-Fi readings, is a few hundred KB per
device per day before gzip. Minutes and hours join day close and compaction exactly as phase 1's do. The
published snapshot gains `topology.json`, `checks.ndjson` and the probe hours.

## API

| Method | Path | Who |
|---|---|---|
| GET | `api/rooms` | Readers. Room cards: status, last 15 minutes, devices. |
| GET | `api/rooms/:id/history?from&to` | Readers. Per-device minutes for a room. |
| GET (WebSocket) | `api/check/ws` | Readers. The Check my connection echo. |
| POST | `api/check/result` | Readers. Saves a finished check with its room. |
| GET | `api/checks?from&to` | Readers. |
| GET/PUT | `api/topology` | GET: readers (without token digests). PUT: writers. |
| POST | `api/devices/code` | Writers. Creates a one-time enrollment code. |
| DELETE | `api/devices/:id` | Writers. Revokes a device. |
| POST | `api/probe/enroll` | A valid one-time code. |
| POST | `api/probe/report` | A valid device token. |
| GET | `probe/<platform>/…` | Readers. The probe scripts and installers, served from `probes/`. |

## Build slices

Kept to a few files each. Each PR gets a review before merge.

| PR | Repo | What |
|---|---|---|
| 1 | homeWatch | This plan. |
| 2 | homeWatch | **Spike, written up in this plan:** on a Mac, a Windows 11 PC and a Linux laptop, what an unprivileged script can read (ping interval, Wi-Fi signal, channel, BSSID with and without location permission); each installer's behaviour with stock Defender and Gatekeeper; a WebSocket through Tailscale Serve and nginx with the upgrade headers; `tailscale status --json` as Home Watch's service user. |
| 3 | homeBase | The catalog's `websocket: true` flag and the nginx upgrade headers for that app's location. Needs the operator's OK. |
| 4 | homeWatch | **Check my connection:** `api/check/ws`, the direct-or-relayed check, the page, the verdict sentence, `api/check/result`, the room picker (rooms are a fixed list until PR 5). |
| 5 | homeWatch | `lib/topology.js`, the Home layout panel, `api/topology`, enrollment codes, `api/devices`. |
| 6 | homeWatch | `api/probe/enroll` and `api/probe/report`, the gate's third route class, probe storage, compaction and the snapshot. Tested with a fake probe. |
| 7 | homeWatch | The second monitor: erebor reporting as a `monitor` device, incident matching, the page labels, the CSV column and the PDF column and headline. |
| 8 | homeWatch | The Rooms section: `api/rooms`, room status, the room detail strips. |
| 9 | homeWatch | The macOS and Linux probes and installers in `probes/`. |
| 10 | homeWatch | The Windows probe and installer. |

PR 7 (erebor) can move ahead of PR 4 if the operator wants the Spectrum evidence sooner; it depends only on 5 and 6.

## How we'll know it works

- **Fixtures:** the verdict table for Check my connection, each room status, incident matching (both, this server
  only, unknown at 89% and 90% coverage), resent batches stored once, minutes outside ±24 h refused, a revoked
  token refused at once, a probe route refusing a browser-style request.
- **On real devices:**
  - Run Check my connection next to the access point, then two rooms away. The second shows more spikes and the
    page says "your Wi-Fi".
  - Start a large download on another machine while a probe runs. Home Watch's own internet readings and the
    room's internet target should both show the delay, and the room leg should stay clean.
  - Walk a laptop with a probe from one room to another. The device's access point changes in Settings and on the
    room detail.
  - Take a laptop off the home network. It reports "away" and nothing else.
  - **Unplug the WAN.** Probes keep reporting over the LAN (the tailnet's direct connection survives, as phase
    1's release gate showed), rooms read "Internet", and erebor's monitor marks the outage "seen by both".
- **On the kids' devices:** install the probe on one Mac and one Windows PC with the default protection on, and
  run them for a week. No security warnings, nothing slow, and the kids can find it listed as "Home Watch probe".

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
