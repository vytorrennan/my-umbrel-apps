# Enhanced for Todoist on Umbrel

This package builds version 2.37.0 from a pinned commit in the private standalone repository. Umbrel pulls the resulting image from a registry bound to its own loopback interface.

## Build the image

Run these commands from the root of this app store checkout on a machine with access to the upstream repository. If your Docker builder supports cross-platform builds, you can pass `--platform linux/arm64` or `--platform linux/amd64` to match your Umbrel.

```sh
build_dir=$(mktemp -d)
git clone git@github.com:vytorrennan/todoist-enhanced-standalone.git "$build_dir/repo"
mkdir "$build_dir/source"
git -C "$build_dir/repo" archive 527f3bedcc8b95479c27deccd0ed95dea2a8b030 \
  | tar -x -C "$build_dir/source"
docker buildx build --load --build-context upstream="$build_dir/source" \
  --tag localhost:5050/todoist-enhanced-standalone:2.37.0-umbrel.1 \
  myapps-todoist-enhanced
```

## Install on Umbrel

If you built the image on another machine, copy it to Umbrel. Use your Umbrel's SSH address in the `scp` command.

```sh
docker save -o todoist-enhanced-standalone.tar \
  localhost:5050/todoist-enhanced-standalone:2.37.0-umbrel.1
scp todoist-enhanced-standalone.tar umbrel@umbrel.local:
```

On Umbrel, load the archive if you copied one over. Then start the registry once and push the image to it.

```sh
sudo docker load -i todoist-enhanced-standalone.tar
sudo docker run -d --name todoist-image-registry --restart unless-stopped \
  --publish 127.0.0.1:5050:5000 \
  --volume todoist-image-registry:/var/lib/registry registry:3
sudo docker push localhost:5050/todoist-enhanced-standalone:2.37.0-umbrel.1
```

Create the external volume on Umbrel before the first install.

```sh
sudo docker volume create myapps-todoist-enhanced-data
```

Once this package is present in the community store you added to Umbrel, refresh the store and install **Enhanced for Todoist**. Open the app from the Umbrel dashboard and choose **Create account** to set up your local account.

## User data

The external volume holds the SQLite database and uploaded files. Umbrel can uninstall the app without deleting the volume. Reinstalling the app uses the same volume and restores access to your accounts, tasks, and attachments.

If you already ran the earlier package that used `app-data/myapps-todoist-enhanced/data`, stop that app before updating or uninstalling it. Copy the contents of that directory into the empty external volume, preserving ownership and permissions, then install this package. Copy the whole directory so any SQLite sidecar files and uploaded attachments move with the database.

You can set `TDE_SIGNUP=closed` in the app's environment after creating your accounts. See the upstream deployment guide for HTTPS cookie settings and how to back up the database and uploads. [Upstream deployment guide](https://github.com/vytorrennan/todoist-enhanced-standalone/blob/527f3bedcc8b95479c27deccd0ed95dea2a8b030/docs/deploying.md)
