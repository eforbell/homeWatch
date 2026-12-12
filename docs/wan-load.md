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
5. Create `wan-snmp/config.json` **last**. Replace all example values. Enter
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
and ifHCOutOctets. SNMP support alone does not guarantee usable WAN counters.
To disable, move `config.json` out of that directory and restart. Historical
measurements remain subject to normal retention.

## Reading the evidence

- **Right now:** upload is transmitted bytes; download is received bytes.
  Reset counters, a changed name, failed or stale polls, and timing gaps are
  not zero traffic. A genuine idle interval is zero. Percentages can exceed
  100% if service exceeds the configured rate.
- **Latency → WAN load and stalls:** for the selected hour/day, compare the
  fraction of measured time with overlapping public-target impairment at high
  load (either direction at least 85% of its configured rate) versus below
  that level. The PDF gives the same comparison over its report range. Only
  periods with both valid counters and known internet quorum count. This
  includes short impairments below the incident threshold. The 85% cutoff
  is a comparison aid, not a diagnosis. Check both sample durations.
- **Incidents and CSV:** compare independent upload/download peaks in the
  30 seconds before onset and during impairment. These are poll averages, not
  instantaneous rates. A poll crossing onset is excluded from the before
  window. Only the portion overlapping actual impairment counts toward stall
  coverage; clean gaps between merged stalls are excluded. A missing reading
  is blank, not zero. Aggregate rates and percentages are visible to readers
  and included in exports; credentials and interface identifiers are not.
- Repeated high upload **before** stalls is a reason to investigate queueing.
  Low throughput **during** a stall can be its consequence. Compare similarly
  timed quiet periods and the first-hop and HTTPS evidence before attributing
  blame. Load never changes the outage detector or the locality verdict.
