# Home Watch probe, macOS: the slot ledger (docs/plan-phase-2.md, "Spike results: macOS").
#
# Reads one ping run's output and writes one JSON line per finished minute, in the shape POST api/probe/report
# takes. ping is run as:
#
#   TZ=UTC0 /sbin/ping -b <interface> --apple-print-request --apple-time -i <interval> -W 2000 <address>
#
# so every request actually sent prints "HH:MM:SS.ffffff 64 bytes to <address>: icmp_seq=N", every reply prints
# "HH:MM:SS.ffffff 64 bytes from <address>: icmp_seq=N ttl=T time=R ms", and the times are UTC (no date).
#
# Slots belong to the probe, not to ping. A run's first send takes the slot of its time since boot (wall time minus
# kern.boottime, which a clock step would move; the supervisor restarts this run, in a new epoch, if it does). Each
# later send takes the next slot, unless the gap since the previous send is over 1.5 intervals: then the slots in
# between are "missed" (ping stalled; not loss). ping's timer runs slightly slow (0.2027 s for 0.2 s on the Mac the
# spike ran on), so a fixed grid would call that drift "missed"; gaps don't. Each slot is filed in the minute of its
# own time (a missed slot: its expected time). A send answered within the timeout is "answered"; one that isn't is
# "timed_out" (loss), and a reply after that is too late to count. The ICMP sequence only pairs a reply with its send,
# within the timeout, so its 16-bit wrap doesn't matter.
#
# A minute is written only once every slot in it is decided AND the supervisor has vouched for the clock past it:
# every second it writes the current wall time to `tickFile`, but only while kern.boottime is unchanged since this
# run began (a step stops the run instead). A minute is written once that tick is past its end plus the timeout, so
# no minute a clock step could have touched is ever written. If the supervisor is busy, minutes simply wait.
#
# The run stops itself (exit 3) and writes nothing more when time jumps: a gap between two lines longer than the
# timeout (the Mac slept, or the clock stepped forward) or time going backwards. Its unfinished minutes are not
# measuring, its waiting sends are never counted as loss, and the supervisor starts a fresh run. A run that ends for
# any other reason also writes nothing more.
#
# Variables (-v): target, interval (s), boot (kern.boottime, s), epoch, start (wall time the run was started; the
# first line's date is taken as the one nearest it), tickFile (no gating when empty: tests), timeoutMs (2000),
# spikeMs (100).

BEGIN {
  if (timeoutMs == "") timeoutMs = 2000
  if (spikeMs == "") spikeMs = 100
  timeout = timeoutMs / 1000
  # The 48 latency buckets of lib/summary.js: 47 log-spaced edges from 0.1 ms to 90 s, 6 significant digits.
  for (i = 0; i < 47; i++) edge[i] = sprintf("%.6g", 0.1 * exp(log(900000) * i / 46)) + 0
  lastSecs = -1
  lastWall = ""
  tick = 0
  day = int(start / 86400) * 86400
  maxGap = (timeoutMs / 1000 > 2 * interval ? timeoutMs / 1000 : 2 * interval) + 0.5
  firstSlot = ""
  lastSlot = ""
  emitted = ""     # the last minute written
}

function bucket(r,    lo, hi, mid) {
  if (!(r > edge[0])) return 0
  lo = 1; hi = 47
  while (lo < hi) {
    mid = int((lo + hi) / 2)
    if (r <= edge[mid]) hi = mid; else lo = mid + 1
  }
  return lo
}

# "HH:MM:SS.ffffff" -> epoch seconds. The first line takes the date that puts it nearest the run's start; later ones
# roll over at midnight. A gap or a backward jump ends the run (see above).
function wallOf(stamp,    p, secs, w) {
  split(stamp, p, ":")
  secs = p[1] * 3600 + p[2] * 60 + p[3]
  if (lastSecs < 0) {
    w = day + secs
    if (w < start - 43200) day += 86400
    else if (w > start + 43200) day -= 86400
  } else if (secs < lastSecs - 43200) day += 86400
  lastSecs = secs
  w = day + secs
  if (lastWall != "" && (w - lastWall > maxGap || w < lastWall - 0.5)) exit 3
  lastWall = w
  return w
}

# The supervisor's latest vouched-for time (read at most once a second of ping time).
function vouched(now,    line) {
  if (tickFile == "") return now
  if (now - lastTickRead < 1) return tick
  lastTickRead = now
  if ((getline line < tickFile) > 0) tick = line + 0
  close(tickFile)
  return tick
}

function minuteOf(s) { return int(sw[s] / 60) * 60 }

# Decides every pending send whose timeout has passed by `now`.
function expire(now,    q) {
  for (q in pendingWall) {
    if (now - pendingWall[q] > timeout) {
      outcome[pendingSlot[q]] = "timed_out"
      delete pendingWall[q]; delete pendingSlot[q]
    }
  }
}

function num(x) { return sprintf("%.3f", x) + 0 }

function edgeJson(s) {
  if (outcome[s] == "answered") return sprintf("{\"slot\":%d,\"outcome\":\"answered\",\"rttMs\":%s}", s, num(rtt[s]))
  return sprintf("{\"slot\":%d,\"outcome\":\"%s\"}", s, outcome[s])
}

# Writes minute m (its slots are all decided) and forgets its slots.
function emit(m,    s, a, lo, hi, n, answered, timedOut, missed, minR, maxR, hist, b, histJson, sep, jSum, jPairs, spikes,
              run, runMax, runStart, first, last, prev) {
  lo = ""; hi = ""
  for (s = firstSlot; s <= lastSlot; s++) {
    if (!(s in outcome) || minuteOf(s) != m) continue
    if (lo == "") lo = s
    hi = s
  }
  if (lo == "") return
  answered = 0; timedOut = 0; missed = 0; spikes = 0; jSum = 0; jPairs = 0; run = 0; runMax = 0; runStart = -1
  minR = ""; maxR = ""; prev = ""
  split("", hist)
  for (s = lo; s <= hi; s++) {
    a = outcome[s]
    if (a == "answered") {
      answered++
      b = bucket(rtt[s]); hist[b]++
      if (minR == "" || rtt[s] < minR) minR = rtt[s]
      if (maxR == "" || rtt[s] > maxR) maxR = rtt[s]
      if (rtt[s] > spikeMs) spikes++
      if (prev != "" && outcome[s - 1] == "answered") { jSum += (rtt[s] > rtt[s - 1] ? rtt[s] - rtt[s - 1] : rtt[s - 1] - rtt[s]); jPairs++ }
    } else if (a == "timed_out") {
      timedOut++
    } else {
      missed++
    }
    if (a == "timed_out") { run++; if (run > runMax) runMax = run } else { if (runStart < 0) runStart = run; run = 0 }
    prev = s
  }
  if (runStart < 0) runStart = run   # every slot timed out
  histJson = ""; sep = ""
  for (b = 0; b < 48; b++) if (b in hist) { histJson = histJson sep "\"" b "\":" hist[b]; sep = "," }
  n = hi - lo + 1
  printf "{\"t\":%d,\"epoch\":%d,\"target\":\"%s\",\"scheduled\":%d,\"answered\":%d,\"timedOut\":%d,\"missed\":%d,\"notMeasuring\":0,", m, epoch, target, n, answered, timedOut, missed
  printf "\"minRtt\":%s,\"maxRtt\":%s,\"hist\":{%s},\"jitterSum\":%s,\"jitterPairs\":%d,\"spikes\":%d,", (minR == "" ? "null" : num(minR)), (maxR == "" ? "null" : num(maxR)), histJson, num(jSum), jPairs, spikes
  printf "\"lossRunMax\":%d,\"lossRunStart\":%d,\"lossRunEnd\":%d,\"first\":%s,\"last\":%s}\n", runMax, runStart, run, edgeJson(lo), edgeJson(hi)
  fflush()
  for (s = lo; s <= hi; s++) { delete outcome[s]; delete rtt[s]; delete sw[s] }
  firstSlot = hi + 1
  emitted = m
}

# Writes every minute that's over (4 s past its end) and fully decided.
function flushMinutes(now,    m, s, open) {
  while (firstSlot != "" && firstSlot <= lastSlot) {
    m = minuteOf(firstSlot)
    if (now < m + 60 + timeout || vouched(now) < m + 60 + timeout) return
    open = 0
    for (s = firstSlot; s <= lastSlot && minuteOf(s) == m; s++) if (outcome[s] == "pending") { open = 1; break }
    if (open) return
    emit(m)
  }
}

# A send at `now` takes the next slot (slots skipped since the last send are missed); returns the slot.
function takeSlot(now,    gap, k, j, slot) {
  if (lastSlot == "") {
    slot = int((now - boot) / interval + 0.5)
    firstSlot = slot
  } else {
    gap = now - lastSendWall
    k = (gap > 1.5 * interval) ? int(gap / interval + 0.5) : 1
    if (k < 1) k = 1
    for (j = 1; j < k; j++) { outcome[lastSlot + j] = "missed"; sw[lastSlot + j] = lastSendWall + j * interval }
    slot = lastSlot + k
  }
  sw[slot] = now
  lastSlot = slot
  lastSendWall = now
  return slot
}

# A request sent: " 64 bytes to <address>: icmp_seq=N"
$2 ~ /^[0-9]+$/ && $3 == "bytes" && $4 == "to" {
  now = wallOf($1)
  seq = $6; sub(/^icmp_seq=/, "", seq)
  slot = takeSlot(now)
  outcome[slot] = "pending"
  if (seq in pendingWall) { outcome[pendingSlot[seq]] = "timed_out" }   # wrapped onto an undecided send
  pendingWall[seq] = now; pendingSlot[seq] = slot
  expire(now); flushMinutes(now)
  next
}

# A send the system refused because the host is unreachable on the LAN ("ping: sendto: Host is down", printed with
# no time and no request line once ARP gives up, about 20 s into an outage). That is the outage, not a stall: the
# send counts as timed out (loss), at the time of the next timestamped line.
/^ping: sendto: (Host is down|No route to host)/ { refused++; next }

# A reply: " 64 bytes from <address>: icmp_seq=N ttl=T time=R ms"
$2 ~ /^[0-9]+$/ && $3 == "bytes" && $4 == "from" {
  now = wallOf($1)
  seq = ""; r = ""
  for (i = 5; i <= NF; i++) {
    if ($i ~ /^icmp_seq=/) { seq = $i; sub(/^icmp_seq=/, "", seq) }
    if ($i ~ /^time=/) { r = $i; sub(/^time=/, "", r) }
  }
  if (seq in pendingWall) {
    if (r != "" && r + 0 <= timeoutMs) { outcome[pendingSlot[seq]] = "answered"; rtt[pendingSlot[seq]] = r + 0 }
    else outcome[pendingSlot[seq]] = "timed_out"
    delete pendingWall[seq]; delete pendingSlot[seq]
  }
  expire(now); flushMinutes(now)
  next
}

# Anything else with a time on it ("Request timeout ..."): moves the clock on, and places any refused send.
$1 ~ /^[0-9][0-9]:[0-9][0-9]:[0-9][0-9]\./ {
  now = wallOf($1)
  for (; refused > 0; refused--) outcome[takeSlot(now)] = "timed_out"
  expire(now); flushMinutes(now)
}
