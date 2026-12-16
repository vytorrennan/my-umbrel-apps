#!/usr/bin/env python3
"""Update stable Tailscale daily, reconcile Supervisor's running executable and keep T3's HTTPS route."""
import json
import os
import subprocess
import time

def reconcile():
    result = subprocess.run(["/usr/bin/supervisorctl", "pid", "tailscaled"], capture_output=True, text=True)
    try:
        pid = int(result.stdout.strip())
        if pid > 0 and not os.path.samefile(f"/proc/{pid}/exe", "/usr/sbin/tailscaled"):
            subprocess.run(["/usr/bin/supervisorctl", "restart", "tailscaled"], check=True, timeout=60)
    except (ValueError, FileNotFoundError):
        pass

T3_ROUTE = "http://127.0.0.1:3773"

def ensure_t3_serve():
    """T3 can skip its tailscale serve setup after a restart (now also after self-updates)."""
    status = subprocess.run(["/usr/bin/tailscale", "serve", "status", "--json"],
                            capture_output=True, text=True, timeout=30)
    if status.returncode != 0:
        return
    web = (json.loads(status.stdout or "{}") or {}).get("Web") or {}
    if any(host.endswith(":443") and (handlers.get("Handlers") or {}).get("/", {}).get("Proxy") == T3_ROUTE
           for host, handlers in web.items()):
        return
    subprocess.run(["/usr/bin/tailscale", "serve", "--bg", "--https=443", T3_ROUTE], timeout=30)
    print("Tailscale maintenance: restored serve 443 -> " + T3_ROUTE, flush=True)

def main():
    next_update = 0
    while True:
        try:
            reconcile()
            ensure_t3_serve()
            if time.monotonic() >= next_update:
                result = subprocess.run(["/usr/bin/tailscale", "update", "--yes", "--track=stable"], timeout=900)
                next_update = time.monotonic() + (86400 if result.returncode == 0 else 3600)
                reconcile()
        except Exception as error:
            print(f"Tailscale maintenance: {error}", flush=True)
            next_update = time.monotonic() + 3600
        time.sleep(60)

if __name__ == "__main__":
    main()
