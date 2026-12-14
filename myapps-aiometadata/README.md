# AIOMetadata on Umbrel

AIOMetadata supplies catalogs, artwork, and episode metadata to Nuvio and
Stremio. This package runs the upstream 4.2.3 image and Redis, with SQLite
profiles and cache files under the app's persistent `data` directory.

## Setup

1. Install **AIOMetadata** from this community app store and open it.
2. Configure your providers and API keys on `/configure`. No provider keys
   are bundled. AIOMetadata requires a TMDB API key to save a profile;
   other providers may need their own keys too. For instance-wide keys, open `/dashboard`, sign
   in with the admin key shown as the app's default password in Umbrel, and
   use the **Built-in** API key settings. Those stay on the server.
3. Choose providers for movies, series, and anime. To address the
   Shangri-La Frontier numbering mismatch discussed in the attached thread,
   use TVmaze for series metadata and TMDB for poster, background, and logo
   artwork. Turn off the option that forces the anime provider for detected
   IMDb titles, so series searches use TVmaze. This combination supplies
   working episode thumbnails while retaining IMDb playback IDs such as
   `tt28776190:2:1`. Provider coverage varies by show; check the episode IDs
   when changing providers. This package does not rewrite episode numbers.
4. Save a profile with a password and keep its UUID and password. Copy its
   manifest URL into Nuvio or Stremio. Enable the catalogs there and search
   for the show again through AIOMetadata so an old TMDB library entry does
   not keep supplying different episode coordinates.

The app defaults to `https://server.feist-nominal.ts.net:3232`, using this
server's existing trusted Tailscale certificate and Umbrel HTTPS gateway.
All client devices must be able to resolve and reach that address, just as
they do for your other Umbrel apps. For access through Tailscale, the device
running Nuvio or Stremio needs a Tailscale connection or an existing network
route to the server.

## Existing HTTPS setup

Umbrel handles HTTPS on the app's manifest port, 3232, and forwards requests
to the application internally over HTTP. The existing
`umbrel-trusted-https.timer` renews the server's Tailscale certificate. No
additional proxy or certificate setup is needed for this package on this server.

If the server's HTTPS hostname changes, store the complete replacement URL,
with no path, in
`/home/umbrel/umbrel/app-data/myapps-aiometadata/data/public-url`:

```text
https://metadata.example.com
```

Use a hostname served by your gateway with a certificate trusted by your client
devices. Keep access limited to your LAN or tailnet. This package does not change
the server's certificate renewal, DNS, tunnels, or router rules.

Restart this app after changing the URL:

```sh
sudo umbreld client apps.restart.mutate --appId myapps-aiometadata
```

Open the configure page through that HTTPS address, save the profile again,
and replace the addon URL in your clients. The override file survives app
updates. Removing it and restarting restores the Tailscale HTTPS default.

## Access and storage

The Umbrel login gate is disabled for this app because addon clients need to
fetch manifests and metadata directly. AIOMetadata's admin dashboard uses the
unique `APP_PASSWORD` supplied by Umbrel. Saved profiles have their own
passwords; treat their manifest URLs as private. Keep the service on a trusted
network. API keys entered in a profile are stored by this instance; use the
dashboard's **Built-in** keys when sharing server-wide provider credentials.

`data/aiometadata` contains the SQLite database, profiles, dashboard settings,
the pre-indexed SQLite ID mappings (`wiki-mappings-lite.sqlite`), the on-demand
Redis snapshot (`redis-lite/`), and the disk HTTP response cache
(`gate-cache/`). Back up the app data before upgrades; Umbrel removes app data
on uninstall.

## Low-memory architecture and build

This package wraps the upstream 4.2.3 image in a single container with
`aio-gate` (a small Go edge proxy and supervisor) and Node preload hooks
(`lite/preload.js`):

- **Idle sleep:** `aio-gate` listens on port 3232, answers `/health/ready` and
  `/umbrel-icon.svg`, and serves cached Stremio addon responses (`manifest.json`,
  `catalog`, `meta`) directly from disk without starting Node or
  Redis. Subtitle routes always proxy to Node so watch tracking still runs.
  Any cache miss, config change, or UI request wakes an embedded Redis 8
  instance (`16mb` maxmemory) and AIOMetadata on demand, then puts both back to
  sleep after `GATE_IDLE_SECONDS` (default 120s) of inactivity (staying awake
  or scheduling a wake when `tracker_outbox` has pending retries). Successful
  mutating requests clear the disk response cache.
- **Disk-backed lookups:** IMDb ratings binary-search `imdb-ratings.bin` on
  disk instead of loading into RAM, and the Wikidata/Dins ID mappings compile
  once into `wiki-mappings-lite.sqlite`. TMDB keyword and network indexes load
  lazily on first Discover Builder query.

Build and push the image to Umbrel's local registry at `localhost:5050` from
this folder on the Umbrel host:

```sh
sudo docker build -t localhost:5050/aiometadata-lite:4.2.3-umbrel.3 .
sudo docker push localhost:5050/aiometadata-lite:4.2.3-umbrel.3
```

The upstream image includes its own license notices and links to its source.
The home-screen icon is a redrawn SVG based on AIOMetadata's magnifying-glass
logo, on a dark tile, styled to sit quietly among other Umbrel app icons.

The app serves `icon.svg` at `/umbrel-icon.svg` using its private HTTPS address.
When replacing this asset on an existing installation, copy it into the
installed app directory too: Umbrel's update whitelist does not copy SVG files.
