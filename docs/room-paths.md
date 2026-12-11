# When somebody says the game is lagging

Open **Rooms → Compare paths** on the affected device and on a wired reference.
This compares a probe's last 15 minutes in this room. It does not inspect games,
browsing or traffic contents. The room pill judges the path to the home server;
the house internet pill comes from the separate wired monitor.

| Target | What the probe checks | Current cadence |
| --- | --- | --- |
| Server | The home server, over the entire local path | 5 per second |
| Router | The probe's LAN gateway | Once per second |
| Public | One configured internet address, not a game server | Once per second |

Compare the **95th percentile** and **jitter** with the same device's quiet
periods. Jitter is the mean absolute RTT change between consecutive answered slots.
A gap is a run of timeouts multiplied by the send interval. Compare lost **out of
sent**, not just counts: the targets run at different rates. Skipped sends are
not losses. A few minutes or different sample windows give limited evidence;
these totals do not establish simultaneous failures. Use **History** to line up
the local path, access point changes and house internet. Note the time of the
lag, the in-game RTT/loss if available, and whether other rooms were affected.

- **Both local targets degrade on one Wi-Fi probe only:** compare another device
  on the same AP. Look at signal-to-noise, transmit link rate and roaming. Those
  radio numbers are the latest snapshot, not throughput or a 15-minute trend.
  A strong signal to a satellite does not measure its wireless uplink.
- **Several clients on one satellite degrade:** check its upstream connection in
  [SRM Wi-Fi Connect](https://kb.synology.com/en-us/SRM/tutorial/How_do_I_deploy_a_mesh_Wi-Fi_system).
  Give APs descriptive names in Home Watch, e.g. “Upstairs (MoCA)” if verified.
  A Mac may hide the radio ID. A channel and band shared by multiple APs
  cannot uniquely place the probe, so its assigned room may be used instead.
- **Wired upstairs and nearby Wi-Fi both degrade, but wired at the router is
  steady:** examine their shared switch or backhaul. “Wired” describes only the
  probe's first cable. If it crosses MoCA, compare link resets, errors and
  [adapter link rates](https://residential.screenbeam.com/support/are-there-diagnostic-tools-available-for-moca-devices)
  in both directions where exposed. A wired label alone cannot identify MoCA.
- **Only the server path degrades:** check the server and its port before
  blaming the radio. **Local paths steady but public path degrades:** compare
  the wired monitor's multi-target incidents with household uploads/downloads.
  One public target by itself cannot distinguish a game route from an ISP issue.
