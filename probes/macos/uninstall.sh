#!/bin/zsh
# Removes the Home Watch probe from this Mac: stops it, removes its LaunchAgent and its folder (token included).
# Remove the device in Home Watch's Rooms and devices too, so its token is revoked there.

emulate -R zsh
readonly DIR="${HOME_WATCH_PROBE_DIR:-$HOME/Library/Application Support/HomeWatchProbe}"
readonly LABEL='home-watch-probe'
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null
# bootout returns before launchd has finished stopping it: wait (up to 10 s) so nothing is left running.
for i in {1..20}; do launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || break; sleep 0.5; done
rm -f "$HOME/Library/LaunchAgents/$LABEL.plist"
# Only ever the probe's own folder.
[[ ${DIR:t} == HomeWatchProbe* ]] && rm -rf "$DIR"
print -r -- "home-watch-probe: removed. Also remove this device in Home Watch: Rooms and devices."
