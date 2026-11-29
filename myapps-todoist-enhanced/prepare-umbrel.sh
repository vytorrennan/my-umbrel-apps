#!/usr/bin/env bash
set -euo pipefail

if (( $# > 1 )); then
  printf 'Usage: %s [image-archive.tar]\n' "$0" >&2
  exit 2
fi

package_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
image=$(docker compose -f "$package_dir/docker-compose.yml" config --no-consistency --images server)
registry=todoist-image-registry

if [[ "$image" != localhost:5050/todoist-enhanced-standalone:* ]]; then
  printf 'Unexpected app image in docker-compose.yml: %s\n' "$image" >&2
  exit 1
fi

if (( $# == 1 )); then
  docker image load --input "$1"
fi
if ! docker image inspect "$image" >/dev/null 2>&1; then
  printf 'Image %s is missing. Pass the image archive to %s.\n' "$image" "$0" >&2
  exit 1
fi

if docker container inspect "$registry" >/dev/null 2>&1; then
  binding=$(docker container inspect "$registry" --format '{{.Config.Image}} {{json .HostConfig.PortBindings}}')
  if [[ "$binding" != 'registry:3 {"5000/tcp":[{"HostIp":"127.0.0.1","HostPort":"5050"}]}' ]]; then
    printf 'Existing container %s does not match the loopback registry configuration.\n' "$registry" >&2
    exit 1
  fi
  docker container start "$registry" >/dev/null
else
  docker run --detach --name "$registry" --restart unless-stopped \
    --publish 127.0.0.1:5050:5000 \
    --volume todoist-image-registry:/var/lib/registry registry:3 >/dev/null
fi

for (( attempt = 0; attempt < 20; attempt++ )); do
  if docker exec "$registry" wget -q -O /dev/null http://127.0.0.1:5000/v2/; then
    docker image push "$image"
    docker image pull "$image"
    docker volume create myapps-todoist-enhanced-data >/dev/null
    printf 'Umbrel can now pull %s. The app data volume is ready.\n' "$image"
    exit 0
  fi
  sleep 1
done

printf 'Registry %s did not become ready. Check its Docker logs.\n' "$registry" >&2
exit 1
