# Home Watch probe for macOS

A small background script that measures this Mac's connection to the house (usually its Wi-Fi) and reports it to
Home Watch once a minute, so a room's lag shows up on Home Watch's page next to the house's internet.

## What it does, and doesn't

- **Measures:** round trips to the home server's LAN address (every 0.2 s), the router (every second) and one
  internet address (every second), pinned to the Wi-Fi interface; and, once a minute, the Wi-Fi link's signal,
  noise, channel, band and rate. macOS hides the network name and the access point's ID from scripts, and the probe
  doesn't ask for them.
- **Only at home:** it measures only when the Mac's router is the home's router (its address and hardware address
  match what Home Watch recorded). Anywhere else it reports "away" and nothing more.
- **Doesn't:** need admin, listen on any port, read anything about what you do on the Mac, or download code while
  it runs. Home Watch's replies are settings (what to ping, how often), as data.
- **Uses only what macOS ships:** `zsh`, `ping`, `arp`, `ipconfig`, `route`, `networksetup`, `system_profiler`,
  `sysctl`, `awk`, `curl`, `plutil`.

## Install

1. In Home Watch, a parent opens **Rooms and devices**, names this Mac, picks its room and taps **Get a code** (a
   one-time code; it works once, for 15 minutes). The page shows the commands below with your address filled in.
2. On this Mac, in Terminal:

   ```sh
   curl -fsSLO https://<your Home Watch address>/watch/probe/macos/install.sh
   less install.sh                     # read it first
   zsh install.sh https://<your Home Watch address>/watch <code>
   ```

   It checks the Mac is on the home network, enrolls with the code, downloads the probe's files from the same Home
   Watch (and prints their SHA-256), and installs a LaunchAgent for you. No password is asked for.
3. macOS shows **"Background Items Added"**: that's the probe. It's listed in **System Settings → General → Login
   Items** as `home-watch-probe`.

**Installing over SSH** works, but macOS won't let an SSH login start the agent in the desktop's session (the
installer says so). It starts by itself at the next login on the Mac's screen; to start it now while someone is
logged in there, run the `sudo launchctl bootstrap …` line the installer prints. Check it with
`launchctl print gui/$(id -u)/home-watch-probe | grep state` (on the screen) or `tail` the probe's `probe.log`.
The `sudo` lines need an admin account; on a standard account, an admin runs them with that account's user id
(`id -u <name>`) in place of `$(id -u)`. Reinstalling over SSH while the probe runs is refused until it's stopped.

Everything lives in `~/Library/Application Support/HomeWatchProbe`, readable only by you: the scripts, the device
token, the settings, a queue of unsent minutes, and a small log (`probe.log`).

## Running unattended

A LaunchAgent runs while you're logged in. For a Mac that should measure all the time:

- **Mac mini (or any desktop):** turn on **"Start up automatically after a power failure"** (System Settings →
  Energy) and **automatic login** (Users & Groups). FileVault turns automatic login off; with FileVault on, the
  probe waits after a power cut until someone logs in. Home Watch shows "last heard from" so you'll notice.
- **MacBook:** it doesn't measure while asleep. With the lid closed it sleeps unless it's on power with an external
  display; the room just shows "Quiet" then.

## Remove

```sh
zsh "$HOME/Library/Application Support/HomeWatchProbe/uninstall.sh"   # or the copy from Home Watch
```

Over SSH, stop it first with `sudo launchctl bootout gui/$(id -u)/home-watch-probe` (the uninstaller says so and
removes nothing while the probe is still running). Then remove the device in Home Watch (**Rooms and devices**),
which revokes its token.
