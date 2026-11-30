# VM Control on Umbrel

umbrelOS members can't use Machines, so they can't turn a virtual machine on or off. This app gives them that one ability. Share it with a member and they can start, shut down, restart, and force off the machines you assign, see a read-only screenshot of the screen, and see which ports reach the machine.

The app calls umbrelOS's AI agents (MCP) endpoint at `http://10.21.0.1/mcp` and only exposes these tools: `list_machines`, `get_machine_details`, `get_machine_screenshot`, `start_machine`, `stop_machine`, `restart_machine`, and `force_stop_machine`. Deleting machines, changing their settings, and console input are not exposed, and machines missing from `MACHINE_IDS` return 404.

## Config file

The token never appears in this repository. The app reads it from `/home/umbrel/umbrel/vm-control/config.env` on the Umbrel host, mounted read-only at `/config`. That folder survives reboots and app reinstalls, and the Files indexer doesn't crawl it. The app reads the file on every request, so edits apply without a restart.

```sh
# UMBREL_MCP_TOKEN is required. MCP permissions apply to every token, so
# this token can do anything Settings > AI agents (MCP) allows.
UMBREL_MCP_TOKEN=umbrelmcp_<id>_<secret>
# Comma-separated machine IDs the app may show and control
MACHINE_IDS=debian-server
# Optional, both default to true
ALLOW_FORCE_STOP=true
ALLOW_SCREEN=true
# Optional: shown under "How to connect", e.g. a Tailscale SSH command
CONNECT_HINT=ssh amor@debian-server
# Optional
#UMBREL_MCP_URL=http://10.21.0.1/mcp
```

Create it on Umbrel as user `umbrel` (uid 1000, which the container runs as):

```sh
sudo install -d -o umbrel -g umbrel -m 700 /home/umbrel/umbrel/vm-control
# Mint a token (Settings > AI agents (MCP) works too) and copy it from the output
sudo umbreld client mcp.createToken.mutate --label "VM Control app"
# Find machine IDs
sudo umbreld client machines.list.query | grep '"id"'
nano /home/umbrel/umbrel/vm-control/config.env
chmod 600 /home/umbrel/umbrel/vm-control/config.env
```

Settings > AI agents (MCP) must be on, and its machine permission must include the machines in `MACHINE_IDS`. If the token leaks, revoke it there and mint a new one.

## Build and install

Umbrel pulls the image from the loopback registry at `localhost:5050`, which the Todoist app's `prepare-umbrel.sh` sets up. Build on Umbrel from a copy of this folder:

```sh
sudo docker build --build-arg APP_VERSION=1.0.2 -t localhost:5050/vm-control:1.0.2 .
sudo docker push localhost:5050/vm-control:1.0.2
```

Then refresh the community app store in Umbrel and install **VM Control**. In Settings > Users, share the app with the member. Any member you share it with can control every machine in `MACHINE_IDS`; the app has no per-member assignments because umbrelOS doesn't tell apps who is viewing.

When you change the image, bump the tag in `docker-compose.yml` and `version` in `umbrel-app.yml` together.

## Connecting to the machine

The machine's IP (for example `10.203.0.3`) is only reachable from the Umbrel host. If the guest runs Tailscale, put its address in `CONNECT_HINT` and the member connects over the tailnet. Otherwise, add a port forward in Machines > the machine > Settings > Port forwarding, such as host port 40001 to guest port 3389. umbrelOS applies port forwards only to traffic arriving on the LAN interface, so they don't work over Tailscale to the Umbrel. The app lists `CONNECT_HINT` and any forwards under **How to connect**.
