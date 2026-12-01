#!/bin/zsh
# Installs the Home Watch probe on this Mac (docs/plan-phase-2.md, "Tier 2: background probes").
#
#   zsh install.sh <Home Watch address> <code>        e.g.  zsh install.sh https://home.example.ts.net/watch K7P3-QX9M
#
# The code comes from Home Watch: Rooms and devices -> Get a code (it works once, for 15 minutes).
#
# What it does, and nothing else:
#   1. checks this Mac is on the home network (its router and the router's MAC address);
#   2. enrolls with Home Watch using the code, and stores the device token readable only by you;
#   3. downloads the probe's files from the same Home Watch (before enrolling, so a failed download doesn't use up
#      the code), and shows their SHA-256;
#   4. installs a LaunchAgent for you (no admin): it shows as "home-watch-probe" in System Settings -> General ->
#      Login Items, and runs while you're logged in.
# Everything lives in ~/Library/Application Support/HomeWatchProbe. To remove it: zsh uninstall.sh
#
# Options: --no-launchd (install and enroll, but don't start; for testing).

emulate -R zsh
setopt no_unset pipe_fail err_exit

readonly DIR="${HOME_WATCH_PROBE_DIR:-$HOME/Library/Application Support/HomeWatchProbe}"
readonly LABEL='home-watch-probe'
readonly PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

say() { print -r -- "home-watch-probe: $*"; }
fail() { print -r -- "home-watch-probe: $*" >&2; exit 1; }

launchd=1
typeset -a args
for a in "$@"; do [[ $a == --no-launchd ]] && launchd=0 || args+=("$a"); done
(( ${#args} == 2 )) || fail "usage: zsh install.sh <Home Watch address> <code>"
URL="${args[1]%/}"; CODE="${args[2]}"
[[ $URL =~ '^(https://[A-Za-z0-9.-]+(:[0-9]+)?|http://127\.0\.0\.1:[0-9]+)(/[A-Za-z0-9._~-]+)*$' ]] || fail "the Home Watch address looks like https://home.example.ts.net/watch"
[[ $CODE =~ '^[A-Za-z0-9]{4}-?[A-Za-z0-9]{4}$' ]] || fail "the code looks like K7P3-QX9M"
[[ $DIR != *[\<\>\&\"\']* ]] || fail "the probe's folder can't contain < > & or quotes"
[[ $(uname -s) == Darwin ]] || fail "this installer is for macOS"

# 1. The home network, as this Mac sees it: Wi-Fi if it's connected, else a wired port.
wifi=$(networksetup -listallhardwareports | awk '/^Hardware Port: Wi-Fi/{getline; print $2; exit}')
iface=""
if [[ -n $wifi ]] && ipconfig getifaddr "$wifi" >/dev/null 2>&1; then iface=$wifi; link=Wi-Fi
else
  for dev in $(networksetup -listallhardwareports | awk '/^Device:/{print $2}'); do
    ipconfig getifaddr "$dev" >/dev/null 2>&1 && { iface=$dev; link=wired; break; }
  done
fi
[[ -n $iface ]] || fail "no network connection found"
addr=$(ipconfig getifaddr "$iface"); mask=$(ipconfig getoption "$iface" subnet_mask); router=$(ipconfig getoption "$iface" router)
[[ -n $router ]] || fail "$iface has no router"
/sbin/ping -b "$iface" -c 1 -t 2 "$router" >/dev/null 2>&1 || true
mac=$(arp -n -a -i "$iface" | awk -v r="($router)" '$2 == r && $4 ~ /:/ { n = split($4, p, ":"); out = "";
  for (i = 1; i <= n; i++) out = out (i > 1 ? ":" : "") (length(p[i]) == 1 ? "0" p[i] : p[i]); print tolower(out); exit }')
[[ -n $mac ]] || fail "couldn't read the router's address from the ARP table"
m=(${(s:.:)mask}); a=(${(s:.:)addr}); bits=0
for o in $m; do for (( i = 7; i >= 0; i-- )); do (( (o >> i) & 1 )) && (( bits += 1 )); done; done
subnet="$(( a[1] & m[1] )).$(( a[2] & m[2] )).$(( a[3] & m[3] )).$(( a[4] & m[4] ))/$bits"
say "measuring $iface ($link); router $router"

# Over SSH, launchctl can't stop a probe already running in the desktop's session: the old one would carry on under
# the old device. Say so before anything is downloaded or the code used up.
if (( launchd )) && [[ -n ${SSH_CONNECTION-} ]] && pgrep -u "$(id -u)" -f "$DIR/home-watch-probe" >/dev/null 2>&1; then
  fail "a probe is already running here and an SSH session can't stop it: run  sudo launchctl bootout gui/$(id -u)/$LABEL  then this again"
fi

mkdir -p "$DIR"; chmod 700 "$DIR"
# 2. The probe's files, from the same Home Watch (first, so a failed download doesn't use up the code).
for f in home-watch-probe ledger.awk uninstall.sh; do
  curl -fsS --max-time 20 -o "$DIR/$f.part" "$URL/probe/macos/$f" || fail "couldn't download $f"
  mv "$DIR/$f.part" "$DIR/$f"
  say "$f sha256 $(shasum -a 256 "$DIR/$f" | awk '{print $1}')"
done
chmod 700 "$DIR/home-watch-probe"

# 3. Enroll.
body="{\"code\":\"$CODE\",\"fingerprint\":{\"router\":\"$router\",\"mac\":\"$mac\",\"subnet\":\"$subnet\"}}"
reply=$(print -r -- "$body" | curl -sS --max-time 20 -w '\n%{http_code}' -H 'content-type: application/json' --data-binary @- "$URL/api/probe/enroll") \
  || fail "couldn't reach Home Watch at $URL"
code=${reply##*$'\n'}; reply=${reply%$'\n'*}
if [[ $code != 201 ]]; then
  fail "Home Watch said no ($code): $(print -r -- "$reply" | plutil -extract error raw -o - - 2>/dev/null || print -r -- "$reply")"
fi
umask 077
print -r -- "$reply" | plutil -extract token raw -o "$DIR/token" -
print -r -- "$reply" | plutil -extract settings json -o "$DIR/settings.json" -
print -r -- "$URL" > "$DIR/probe.conf"   # data: the probe reads it, never runs it
chmod 600 "$DIR/token" "$DIR/settings.json" "$DIR/probe.conf"
say "enrolled"

# 4. The LaunchAgent.
if (( launchd )); then
  mkdir -p "${PLIST:h}"
  cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>$DIR/home-watch-probe</string></array>
  <key>EnvironmentVariables</key><dict><key>HOME_WATCH_PROBE_DIR</key><string>$DIR</string></dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>/dev/null</string>
  <key>StandardErrorPath</key><string>$DIR/probe.err</string>
</dict>
</plist>
PLIST
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
  # bootout returns before launchd has let go: wait (up to 10 s), or bootstrap fails.
  for i in {1..20}; do launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || break; sleep 0.5; done
  # From an SSH login macOS refuses ("125: Domain does not support specified action"): that session can't reach
  # the desktop's. The agent is installed all the same, and launchd starts it at the next login on the screen.
  if out=$(launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>&1); then
    say "running; it shows in System Settings -> General -> Login Items as $LABEL"
  elif [[ -z ${SSH_CONNECTION-} && $out != *'125:'* ]]; then
    fail "enrolled and installed, but starting it failed: $out"
  else
    say "installed, but macOS won't start it from this session (${out//$'\n'/ })"
    say "that's usual over SSH: it starts by itself the next time you log in on this Mac's screen"
    say "to start it now, while you're logged in on the screen:  sudo launchctl bootstrap gui/$(id -u) ${(q)PLIST}"
  fi
  say "for it to run unattended, see the notes on automatic login and sleep in probes/macos/README.md (Home Watch's repo)"
fi
