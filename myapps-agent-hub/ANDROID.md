# Android device for T3 Code

Agent Hub uses a real phone, not an emulator: an ASUS ZenFone 3 (Android 8.0)
plugged into the Umbrel host's USB. The old DinD emulator
(`AgentHub_Pixel_Android_11`) was archived on 2026-12-16 to
`~/Projects/android-emulator-archive` (restore steps in its README).

## Android SDK in the container

`ANDROID_HOME` is `~/Android/Sdk` in the persistent home: `platform-tools`
(adb, which T3's device hub uses), `cmdline-tools` (sdkmanager),
`build-tools`, `platforms` and `licenses`. T3 also requires FFmpeg with
libx264 on PATH to stream the phone; the main Dockerfile installs Ubuntu ffmpeg.

## Physical dev phone (Umbrel USB)

An ASUS ZenFone 3 (Android 8.0) is plugged into the Umbrel host. The host runs
its ADB server and `phone-charge.service` (outside this app, under
`/home/umbrel/umbrel/android-adb/`). Two supervisord programs connect
dev-machine to it:

- `adb-phone-forward` relays `127.0.0.1:5038` to the host ADB server
  (`100.109.123.8:5037`) through tailscaled's SOCKS5 proxy, because adb cannot
  use SOCKS. `adb-phone` is `adb` pointed at that relay.
- `adb-phone-link` keeps dev-machine's own ADB server (the one T3 reads)
  connected to the phone over Wi-Fi (`<phone-ip>:5555`, IP taken from the host
  server), so T3's `device_list` shows it as a physical device. While a T3
  viewer watches it in the Device panel (hub `/api` `clients > 0`), it keeps
  the screen on; when the last viewer leaves, it clears stay-on and turns the
  screen off. T3 keeps scrcpy running after the panel closes, so scrcpy alone
  is not a viewer signal.

dev-machine's ADB key (`~/.android/adbkey.pub`, in the persistent home) is
trusted on the phone. Logs: `/var/log/agent-hub/adb-phone-*.log`.
