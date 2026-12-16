#!/bin/bash
# adb for the physical dev phone plugged into the Umbrel host.
# Uses the host's ADB server over Tailscale (via adb-phone-forward on
# 127.0.0.1:5038, a supervisord program). Plain `adb` stays on dev-machine's own
# server, which T3's Device panel reads (adb-phone-link keeps the phone there).
# The phone shows up over Wi-Fi (ip:5555) and USB. Unless -s/-t/ANDROID_SERIAL
# is given, prefer Wi-Fi.
ADB=(adb -H 127.0.0.1 -P 5038)
if [ -z "${ANDROID_SERIAL:-}" ] && [[ " $* " != *" -s "* && " $* " != *" -t "* ]] \
   && [ "${1:-}" != devices ] && [ "${1:-}" != connect ] && [ "${1:-}" != disconnect ]; then
    mapfile -t devs < <("${ADB[@]}" devices | awk 'NR>1 && $2=="device" {print $1}')
    if [ "${#devs[@]}" -gt 1 ]; then
        pick=${devs[0]}
        for d in "${devs[@]}"; do [[ $d == *:* ]] && { pick=$d; break; }; done
        export ANDROID_SERIAL=$pick
    fi
fi
exec "${ADB[@]}" "$@"
