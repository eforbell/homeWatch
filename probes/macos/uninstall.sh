#!/bin/zsh
# Removes the Home Watch probe from this Mac: stops it, removes its LaunchAgent and its folder (token included).
# Remove the device in Home Watch's Rooms and devices too, so its token is revoked there.

emulate -R zsh
readonly DIR="${HOME_WATCH_PROBE_DIR:-$HOME/Library/Application Support/HomeWatchProbe}"
readonly LABEL='home-watch-probe'
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null
# bootout returns before launchd has finished stopping it: wait (up to 10 s) so nothing is left running.
for i in {1..20}; do launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || break; sleep 0.5; done
# From an SSH login bootout can't reach the desktop's session, and the probe keeps running: then nothing is removed
# (removing its folder under it would leave launchd restarting a probe with no files).
# pgrep exits 1 for "none"; 0 (found) and anything else (a pattern it can't read) count as running: fail closed.
running() { pgrep -u "$(id -u)" -f "$DIR/home-watch-probe" >/dev/null 2>&1; (( $? != 1 )); }
for i in {1..10}; do running || break; sleep 0.5; done   # a probe that was stopped may take a moment to exit
if running; then
  print -r -- "home-watch-probe: still running (usual over SSH: this session can't stop the desktop's). Stop it first:" >&2
  print -r -- "  sudo launchctl bootout gui/$(id -u)/$LABEL" >&2
  print -r -- "then run this again. Or run it in Terminal on this Mac's screen." >&2
  exit 1
fi
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
# Only ever the probe's own folder.
[[ ${DIR:t} == HomeWatchProbe* ]] && rm -rf "$DIR"
print -r -- "home-watch-probe: removed. Also remove this device in Home Watch: Rooms and devices."
