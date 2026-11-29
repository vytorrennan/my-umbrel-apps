# Enhanced for Todoist on Umbrel

This package builds the commit recorded in `upstream-revision` from the private standalone repository. Umbrel pulls the image from a registry bound to its own loopback interface.

## Automatic updates

The [standalone repository’s GitHub workflow](https://github.com/vytorrennan/todoist-enhanced-standalone/actions/workflows/umbrel.yml) builds and smoke-tests the image on a GitHub-hosted runner after the project's CI passes on `main`. It passes the private image archive to the delivery runner on Umbrel. The delivery job imports the image into the loopback registry and commits the version to this app store. Once Umbrel refreshes the store, the job updates the running app and checks its health. The app's external volume stays attached.

Build and delivery logs are in GitHub Actions. On Umbrel, use `systemctl --user status todoist-deploy-runner.service` to check the delivery runner.

## Build the image

Run these commands from the root of this app store checkout on a machine with access to the upstream repository. If your Docker builder supports cross-platform builds, you can pass `--platform linux/arm64` or `--platform linux/amd64` to match your Umbrel.

```sh
build_dir=$(mktemp -d)
package_dir="$PWD/myapps-todoist-enhanced"
image=$(docker compose -f "$package_dir/docker-compose.yml" config --no-consistency --images server)
git clone git@github.com:vytorrennan/todoist-enhanced-standalone.git "$build_dir/repo"
mkdir "$build_dir/source"
git -C "$build_dir/repo" archive "$(cat "$package_dir/upstream-revision")" \
  | tar -x -C "$build_dir/source"
docker buildx build --load --build-context upstream="$build_dir/source" \
  --tag "$image" "$package_dir"
```

## Install on Umbrel

Umbrel pulls the image during installation, even if it is already loaded locally. Run the preparation script on Umbrel first to start the loopback registry, make the image available, and create the external data volume.

If you built the image elsewhere, copy it and the two package files to Umbrel. Use your Umbrel's SSH address in the `scp` command.

```sh
docker save -o todoist-enhanced-standalone.tar "$image"
ssh umbrel@umbrel.local 'mkdir -p ~/todoist-umbrel'
scp todoist-enhanced-standalone.tar myapps-todoist-enhanced/prepare-umbrel.sh \
  myapps-todoist-enhanced/docker-compose.yml umbrel@umbrel.local:todoist-umbrel/
```

On Umbrel, run the script from the directory with the copied files. Omit the archive argument if the image is already loaded. If you built the image on Umbrel, run the script directly from the package checkout instead.

```sh
cd ~/todoist-umbrel
sudo bash ./prepare-umbrel.sh ./todoist-enhanced-standalone.tar
```

Once this package is present in the community store you added to Umbrel, refresh the store and install **Enhanced for Todoist**. Open the app from the Umbrel dashboard and choose **Create account** to set up your local account.

## User data

The external volume holds the SQLite database and uploaded files. Umbrel can uninstall the app without deleting the volume. Reinstalling the app uses the same volume and restores access to your accounts, tasks, and attachments.

If you already ran the earlier package that used `app-data/myapps-todoist-enhanced/data`, stop that app before updating or uninstalling it. Copy the contents of that directory into the empty external volume, preserving ownership and permissions, then install this package. Copy the whole directory so any SQLite sidecar files and uploaded attachments move with the database.

You can set `TDE_SIGNUP=closed` in the app's environment after creating your accounts. See the upstream deployment guide for HTTPS cookie settings and how to back up the database and uploads. [Upstream deployment guide](https://github.com/vytorrennan/todoist-enhanced-standalone/blob/527f3bedcc8b95479c27deccd0ed95dea2a8b030/docs/deploying.md)
