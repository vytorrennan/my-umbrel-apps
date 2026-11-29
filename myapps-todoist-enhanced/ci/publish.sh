#!/usr/bin/env bash
set -euo pipefail
umask 077

state_dir=/home/umbrel/umbrel/todoist-ci
app_id=myapps-todoist-enhanced
store_url=git@github.com:vytorrennan/my-umbrel-apps.git
inbox="$state_dir/inbox"
cd "$state_dir"

exec 9> "$state_dir/update.lock"
flock -n 9

store_git() {
  GIT_SSH_COMMAND="ssh -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=$state_dir/known_hosts -i $state_dir/store-key" git -C "$state_dir/store" "$@"
}

mkdir -p store
store_git init -q
store_git fetch --quiet --depth=1 "$store_url" refs/heads/main
store_git checkout --quiet --detach --force FETCH_HEAD
package="$state_dir/store/$app_id"
published_revision=$(< "$package/upstream-revision")
mapfile -t metadata < "$inbox/image-version"
if (( ${#metadata[@]} != 2 )); then
  printf 'Expected the image version and upstream revision.\n' >&2
  exit 1
fi
version=${metadata[0]}
revision=${metadata[1]}
[[ "$revision" =~ ^[0-9a-f]{40}$ ]]
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+[-.][A-Za-z0-9.-]+$ ]]
[[ "$version" == *"-umbrel.g${revision:0:12}" || "$version" == *".umbrel.g${revision:0:12}" ]]
image="localhost:5050/todoist-enhanced-standalone:$version"

if [[ "$revision" != "$published_revision" ]]; then
  docker image load --input "$inbox/image.tar.gz"
  # Publish metadata only after this image passes the smoke test and registry pull.
  python3 - "$package" "$version" "$image" "$revision" <<'PY'
import pathlib
import re
import sys

package, version, image, revision = sys.argv[1:]
package = pathlib.Path(package)
for filename, replacements in (
    ("docker-compose.yml", [(r"^    image: localhost:5050/todoist-enhanced-standalone:\S+$", f"    image: {image}")]),
    ("umbrel-app.yml", [
        (r'^version: "[^"]+"$', f'version: "{version}"'),
        (r"^releaseNotes: .+$", f"releaseNotes: Automated build of standalone commit {revision[:12]}."),
    ]),
):
    path = package / filename
    content = path.read_text()
    for pattern, replacement in replacements:
        content, count = re.subn(pattern, replacement, content, flags=re.MULTILINE)
        if count != 1:
            sys.exit(f"Could not update {filename}: expected a single matching line")
    path.write_text(content)
(package / "upstream-revision").write_text(revision + "\n")
PY
  bash "$package/prepare-umbrel.sh"
  store_git add "$app_id/docker-compose.yml" "$app_id/umbrel-app.yml" "$app_id/upstream-revision"
  store_git diff --cached --check
  store_git -c user.name='Todoist Umbrel CI' -c user.email='todoist-ci@users.noreply.github.com' \
    commit --quiet -m "Update Enhanced for Todoist to $version"
  store_git push --quiet "$store_url" HEAD:refs/heads/main
  printf 'Published %s to the community store.\n' "$version"
fi

version=$(sed -n 's/^version: "\([^"]*\)"$/\1/p' "$package/umbrel-app.yml")
app_state=$(umbreld client apps.state.query --appId "$app_id" | python3 -c 'import json, sys; print(json.load(sys.stdin)["state"])')
case "$app_state" in
  ready|running|unknown) ;;
  not-installed|stopped)
    printf 'Version %s is available in the store. App state is %s.\n' "$version" "$app_state"
    exit 0
    ;;
  *)
    printf 'Umbrel is busy with the app in state %s.\n' "$app_state" >&2
    exit 1
    ;;
esac

image=$(docker compose -f "$package/docker-compose.yml" config --no-consistency --images server)
container="${app_id}_server_1"
if [[ "$(docker inspect --type container --format '{{.Config.Image}} {{.State.Health.Status}}' "$container" 2>/dev/null || true)" == "$image healthy" ]]; then
  exit 0
fi

printf 'Waiting for Umbrel to refresh the community store to %s.\n' "$version"
catalog_has_version() {
  local manifest
  for manifest in /home/umbrel/umbrel/app-stores/vytorrennan-my-umbrel-apps-github-*/"$app_id"/umbrel-app.yml; do
    if [[ -f "$manifest" ]] && grep -Fxq "version: \"$version\"" "$manifest"; then
      return 0
    fi
  done
  return 1
}
for (( attempt = 0; attempt < 42; attempt++ )); do
  if catalog_has_version; then
    break
  fi
  sleep 10
done
if (( attempt == 42 )); then
  printf 'Umbrel did not refresh the store to %s.\n' "$version" >&2
  exit 1
fi

umbreld client apps.update.mutate --appId "$app_id"
for (( attempt = 0; attempt < 45; attempt++ )); do
  if [[ "$(docker inspect --type container --format '{{.Config.Image}} {{.State.Health.Status}}' "$container" 2>/dev/null || true)" == "$image healthy" ]]; then
    printf 'Installed %s and verified container health.\n' "$version"
    exit 0
  fi
  sleep 2
done
printf 'Umbrel did not report a healthy container for %s.\n' "$version" >&2
exit 1
