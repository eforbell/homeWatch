# Taking intermittent stalls to the ISP

Start with **Incidents**, not the worst line on the latency chart. The chart plots the
worst approximate per-minute p95 across targets. One slow target can lift it. The
wired monitor normally pings the LAN router, an observed ISP hop when available and
three public addresses every second. A stall needs overlapping impairment at two
public addresses (default incident minimum 5 seconds). Late replies can be a stall
even with zero final loss. The banner also remembers recent trouble; the tiles are
a shorter window.

## What to send

1. Pick a short date range containing a few representative incidents. Export **PDF**
   and **Incidents CSV**. Keep notes and public IP off unless you mean to share them.
   Include local times with UTC offsets, wired test location, effects noticed and
   whether the problem also happened under light load. For a specific disputed
   interval, include the corresponding raw ping samples if retained.
2. Compare **impaired** seconds, not the full incident span (nearby stalls can merge).
   The CSV splits those seconds into router responsive, impaired and unknown. A LAN
   reply tests the router itself, not its forwarding, WAN queues or modem. First-hop
   evidence considers the responsive subset, comparing it with the preceding ten
   minutes. A changing or poorly covered hop or a poor baseline can prevent a finding.
   Silence at that hop alone is not evidence of end-to-end loss.
3. Look for **public DNS or HTTPS failures** during those same seconds. DNS normally
   checks the router and two public resolvers every 10 s. HTTPS checks one IP and
   one hostname every 30 s. These are attempts, not independent incidents. The
   failure stage is the last stage reached, not proof of the cause. A router DNS
   cache hit alone does not establish WAN access.
4. For cable service, ask support: *Can you correlate these times with modem flaps,
   re-registration, T3/T4 timeouts, upstream and downstream power, SNR/MER,
   changes in uncorrectable codewords, upstream noise and neighborhood utilization?
   Were other modems affected?* Ask for history, not just a current signal check.
   An example of [Spectrum investigating intermittent service](https://community.spectrum.net/discussion/179589/intermittent-connectivity-spectrum-unable-to-reliably-communicate-with-modem).

## Reading the added fields

The incidents CSV appends router and first-hop seconds, then attempts, failures and
slowest successful elapsed milliseconds for each type of check, and HTTPS failure
stages. Only completed results **started** in impaired intervals count, never clean
gaps or the recovery wait. Zero attempts means no sample, not success. A blank
attempt count means unavailable (including old journal entries); no history is
rewritten. Open incidents can change as replies arrive. For an outage exceeding the
six-hour classifier look-back, counts can cover only the retained portion of the
incident. In the PDF each check ratio is failed/attempted. No resolver names, URLs, response bodies or error messages are added.

## Next independent signals

[Optional WAN load](wan-load.md) compares **router upload and download** with stalls
using the router’s counters, not the monitoring computer’s interface totals. Compare with
quiet periods and note background uploads. [SRM Traffic Control → Monitor](https://kb.synology.com/en-global/SRM/help/SRM/NetworkCenter/traffic_monitor)
can show internet traffic and optionally retain statistics. Coarse averages may
hide short bursts. If available, also record router CPU, WAN link resets, interface
errors/discards and modem event times. The core ping and service checks
work without SNMP or load tests. Note changes in Home Watch so you can compare before
and after; use aggregate traffic rather than anyone's browsing history.
