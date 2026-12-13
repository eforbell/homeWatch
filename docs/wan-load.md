# Compare WAN traffic with stalls

This optional collector reads **one WAN interface on the primary router**, not
the monitoring computer, a mesh satellite or a MoCA adapter. It does not run a
speed test, inspect traffic contents or collect per-device usage. Leave it off
if you cannot verify the interface and counters. Existing monitoring works
without it.

## Setup on the Home Watch host

1. In [SRM → Control Panel → Services → System Services → SNMP](https://kb.synology.com/en-ro/SRM/help/SRM/ControlPanel/service_systemservices?version=1_3),
   use a dedicated SNMPv3 monitoring account. Restrict SNMP (UDP 161) to the
   monitoring host on your trusted LAN. Do not expose it to the internet or
   reuse the router administrator password. No SSH access to the router is needed.
2. The optional integration expects Net-SNMP's `/usr/bin/snmpget` (Debian/Ubuntu
   package `snmp`, not the `snmpd` agent). Home Base does not install it by
   default. Create a private directory named `wan-snmp` under `HOME_WATCH_DATA`
   (by default, the Home Watch checkout). Keep it outside `public/` and
   `history/`. It is git-ignored and not part of the app's snapshots.
3. As the service user, create `wan-snmp/snmp.conf` with mode **0600** in the
   **0700** directory. Use the actual authentication and privacy protocols for
   your device; these are examples, not confirmed settings for a firmware build.
   Put credentials only in this [Net-SNMP configuration file](https://www.net-snmp.org/docs/man/snmp.conf.html),
   never in the command line, a note or the JSON file.

   ```text
   defSecurityName YOUR_MONITOR_USER
   defAuthType SHA
   defAuthPassphrase YOUR_AUTH_SECRET
   defPrivType AES
   defPrivPassphrase YOUR_PRIVACY_SECRET
   ```

   Home Watch defaults to `authPriv` (authenticated and encrypted). If your SRM
   configuration supports authentication only, `authNoPriv` must be selected
   explicitly in the JSON **and** the interface check below. Omit the privacy
   lines in that case. It leaves traffic counters unencrypted; use only on a
   trusted, restricted LAN. There is no automatic downgrade or v1/v2c fallback.
4. Identify the correct **ifIndex and ifName** from your router's interface
   inventory. To list names only, from the data directory as the service user,
   substitute your own primary router's LAN IP:

   ```sh
   SNMPCONFPATH="$PWD/wan-snmp" snmpwalk -v3 -l authPriv -On 192.168.1.1 .1.3.6.1.2.1.31.1.1.1.1
   ```

   The final number of each OID is the index. Do not infer the WAN from the
   busiest interface. Compare the selected interface's directions and approximate
   rates with [SRM Network Center → Status → Internet](https://kb.synology.com/en-br/SRM/help/SRM/NetworkCenter/status?version=1_3)
   during ordinary traffic. Offload, virtual interfaces and multi-WAN setups can
   make a plausible counter incomplete. Recheck after router or firmware changes.
5. Create `wan-snmp/config.json` **last**, also with mode **0600**. Home Watch
   checks at startup and before each poll that the service user owns both
   files and their directory. Symlinks and group or other access are refused.
   Replace all example values. Enter
   upload and download rates for your internet service in decimal Mbps, not
   the Ethernet port speed. Restart Home Watch in Home Base.

   ```json
   {
     "host": "192.168.1.1",
     "ifIndex": 7,
     "ifName": "wan0",
     "uploadMbps": 20,
     "downloadMbps": 500,
     "securityLevel": "authPriv"
   }
   ```

The live tile needs two valid polls (normally about five seconds apart).
No tile means the configuration file is absent. A configuration warning means
to check the JSON, private IPv4 host and file permissions. For unavailable
counters check the client, access rules and authentication settings. An
interface warning means the name did not match or the router did not supply all
required values: ifName, sysUpTime, ifCounterDiscontinuityTime, ifHCInOctets
and ifHCOutOctets. After three consecutive invalid intervals, **Inconsistent
counters** replaces the startup message. Check the interface, uptime and
counter resets. A valid pair clears the warning automatically.

**Check freshness before relying on the results.** During ordinary sustained
traffic, compare a series of five-second readings with SRM. If counters stay
flat and then jump while SRM shows continuous traffic, they may be cached.
Home Watch cannot distinguish a quiet link from a cached reading just from
two equal samples. It flags unchanged counters and does not use a zero rate
in both directions to establish lower load. An occasional large catch-up
reading can still distort peaks. If the counter cadence is unsuitable, leave
the feature disabled. SNMP support alone does not guarantee usable counters.

To disable, move `config.json` out of that directory and restart. Historical
measurements remain subject to normal retention.

## Reading the evidence

- **Right now:** upload is transmitted bytes; download is received bytes.
  Reset counters, a changed name, failed or stale polls, and timing gaps are
  not zero traffic. Percentages can exceed 100% if service exceeds the configured rate.
- **Latency → WAN load and stalls:** compare the fraction of time impaired
  **after** high versus lower load. We use the immediately preceding complete
  interval (normally five seconds), not the throughput during a stall. High
  means either direction reached 85% of its configured rate. The preceding
  interval needs uninterrupted healthy public-target measurements and some
  traffic. The next interval must be adjacent and have valid WAN counters;
  only its measured internet time counts. The PDF uses the same calculation.
  Comparison time may be much shorter than the selected range.
- **Excluded time** is measured impairment with WAN readings but no reliable
  preceding sample. For example, if a ten-minute outage starts just as a
  high-load reading ends, the next five seconds count toward high load.
  The other 595 seconds are excluded, not treated as low load because
  traffic stopped. Time without WAN samples contributes to neither bucket.
  This also covers short impairments below the incident threshold. Older
  simultaneous-load summaries are not mixed into this comparison.
- **Incidents and CSV:** peak upload and download are independent maxima of
  complete polls inside the 30 seconds before onset or wholly within a stall.
  A reading crossing onset, recovery or a clean gap adds its overlapping
  seconds to coverage but cannot set a peak. A blank peak with coverage
  means no complete poll fit. If a restart, restore or look-back limit
  changes an incident's boundaries, Home Watch keeps the original pre-stall
  readings but drops the unreliable during-stall estimate. Historical rates
  and percentages are visible to readers and included in exports; credentials
  and interface identifiers are not.
- Repeated high upload **before** stalls is a reason to investigate queueing.
  Low throughput **during** a stall can be its consequence. Compare similarly
  timed quiet periods and the first-hop and HTTPS evidence before attributing
  blame. Load never changes the outage detector or the locality verdict.
