#!/bin/bash
# Keeps dev-machine's own ADB server (the one T3's Device panel reads) connected
# to the Umbrel dev phone over Wi-Fi, so device_list shows it as a physical
# device. Runs under supervisord (program adb-phone-link). The phone's IP comes
# from the Umbrel ADB server (adb-phone devices), falling back to the last IP
# seen. Does nothing until the Android SDK's adb is installed.
# It also owns the screen while T3 streams the phone: when the T3 hub reports a
# viewer (clients > 0) the screen is woken and kept on (stay_on_while_plugged_in
# =7); when the last viewer leaves, stay-on is cleared and the screen sleeps.
# T3 keeps scrcpy running after the panel closes, so scrcpy alone is not enough.
mkdir -p "$HOME/.cache"
ADB=adb
LAST=$HOME/.cache/adb-phone-link.ip
INTERVAL=10
CONNECT_EVERY=3   # connection check every 3 loops (30 s)

# Prints the T3 hub's viewer count for the phone, or nothing if unknown.
hub_clients() {
    python3 - "$1" <<'PY' 2>/dev/null
import glob, json, os, sys, urllib.request, urllib.parse
for f in sorted(glob.glob(os.path.expanduser("~/.t3/userdata/device/hub/server-*.json")), key=os.path.getmtime, reverse=True):
    try:
        h = json.load(open(f)); os.kill(int(h["pid"]), 0)
        q = urllib.parse.quote(sys.argv[1], safe="")
        r = urllib.request.Request(f"{h['url']}/vendor/serve-emu/api?device={q}", headers={"Authorization": f"Bearer {h['token']}"})
        print(int(json.load(urllib.request.urlopen(r, timeout=8))["clients"])); break
    except Exception:
        continue
PY
}

# Screen policy for T3 viewing (only touches the phone when a scrcpy stream exists
# or when it previously set stay-on).
screen_policy() {
    local t=$1 info stream stayon disp clients
    info=$(timeout 15 "$ADB" -s "$t" shell 'echo $(ps -A -o ARGS | grep -c [c]om.genymobile.scrcpy.Server) $(settings get global stay_on_while_plugged_in) $(dumpsys power | grep -c "Display Power: state=ON")' 2>/dev/null | tr -d '\r')
    read -r stream stayon disp <<<"$info"
    [[ "$stream" =~ ^[0-9]+$ ]] || return
    clients=0
    [ "$stream" -gt 0 ] && clients=$(hub_clients "$t")
    if [ "${clients:-0}" -gt 0 ] 2>/dev/null; then
        [ "$stayon" != 7 ] && timeout 10 "$ADB" -s "$t" shell settings put global stay_on_while_plugged_in 7 >/dev/null 2>&1
        # POWER wakes even in theater mode (WAKEUP/224 does not).
        [ "$disp" = 0 ] && timeout 10 "$ADB" -s "$t" shell input keyevent 26 >/dev/null 2>&1
        [ "$stayon" != 7 ] && echo "T3 viewer connected: screen kept on"
    elif [ "$stayon" = 7 ]; then
        timeout 10 "$ADB" -s "$t" shell 'settings put global stay_on_while_plugged_in 0; input keyevent 223' >/dev/null 2>&1
        echo "no T3 viewer: stay-on cleared, screen off"
    fi
}

n=0
while true; do
  if ! command -v adb >/dev/null; then sleep 60; continue; fi
  if [ $((n % CONNECT_EVERY)) = 0 ]; then
    ip=$(timeout 15 adb-phone devices 2>/dev/null |
        awk '$2=="device" && $1 ~ /^[0-9.]+:5555$/ {sub(":5555","",$1); print $1; exit}')
    if [ -n "$ip" ]; then
        echo "$ip" > "$LAST"
    else
        ip=$(cat "$LAST" 2>/dev/null || echo 192.168.1.7)
    fi
    target=$ip:5555
    listed=$(timeout 15 "$ADB" devices 2>/dev/null)
    # Drop stale Wi-Fi entries for an old phone IP.
    while read -r serial state; do
        [ "$serial" != "$target" ] && [ "$state" = offline ] && [[ $serial =~ ^[0-9.]+:5555$ ]] &&
            timeout 10 "$ADB" disconnect "$serial" >/dev/null 2>&1
    done < <(awk 'NR>1 {print $1, $2}' <<<"$listed")
    state=$(awk -v s="$target" '$1==s {print $2}' <<<"$listed")
    if [ "$state" != device ]; then
        [ -n "$state" ] && timeout 10 "$ADB" disconnect "$target" >/dev/null 2>&1
        echo "connecting $target (was: ${state:-absent})"
        timeout 15 "$ADB" connect "$target" >/dev/null 2>&1
    fi
  fi
    n=$((n + 1))
    target=$(cat "$LAST" 2>/dev/null || echo 192.168.1.7):5555
    [ "$(timeout 15 "$ADB" devices 2>/dev/null | awk -v s="$target" '$1==s {print $2}')" = device ] && screen_policy "$target"
    sleep "$INTERVAL"
done
