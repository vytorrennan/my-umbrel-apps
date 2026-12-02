# Discord Clone on Umbrel

Install **Discord Clone** from the My Power Tools community store and open it from the dashboard. Create an account to get started. The frontend, API, and real-time connection use the same Umbrel address.

The host directory `/home/umbrel/.local/share/discord-clone` holds the SQLite database, uploads, and session signing key. The first install starts with an empty database. Uninstalling leaves this directory in place so a reinstall can use it again.

## Voice and screen sharing

Open the app over trusted HTTPS to use your microphone, camera, or screen sharing. Calls use WebRTC and the upstream default STUN servers. If participants need a TURN relay, place a `voice.env` file in the app's data directory and restart the app. The upstream deployment guide lists the supported variables. [Voice deployment guide](https://github.com/vytorrennan/discord-clone/blob/32046e815e8e9befad1abe7e35ab5ce6d2fd1ea6/docs/voice.md)

## Build and stage the image

The app store points to an Umbrel-local registry because the upstream repository is private. To recreate the image, run this from the root of the app store checkout on a machine with upstream access.

```sh
build_dir=$(mktemp -d)
package_dir="$PWD/myapps-discord-clone"
image=$(docker compose -f "$package_dir/docker-compose.yml" config --no-consistency --images server)
git clone git@github.com:vytorrennan/discord-clone.git "$build_dir/repo"
mkdir "$build_dir/source"
git -C "$build_dir/repo" archive "$(cat "$package_dir/upstream-revision")" \
  package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json \
  apps/server/package.json apps/server/tsconfig.json apps/server/src \
  apps/web/package.json apps/web/index.html apps/web/tsconfig.json apps/web/vite.config.ts apps/web/src \
  packages/shared/package.json packages/shared/tsconfig.json packages/shared/src \
  | tar -x -C "$build_dir/source"
docker buildx build --load --platform linux/amd64 \
  --build-context "upstream=$build_dir/source" --tag "$image" "$package_dir"
docker save -o "$build_dir/discord-clone.tar" "$image"
```

On another Umbrel, load the archive into Docker, push the image to its loopback registry on port `5050`, and create the data directory as the `umbrel` user before installing from the dashboard.

```sh
sudo docker load -i discord-clone.tar
sudo docker push localhost:5050/discord-clone:1.0.0-umbrel.1
install -d -m 0700 /home/umbrel/.local/share/discord-clone
```
