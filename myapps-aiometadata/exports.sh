#!/usr/bin/env bash

# Umbrel sources exports before setting APP_DOMAIN and APP_DATA_DIR. Use the
# app-specific data path it supplies here, including on newer storage layouts.
# This personal app store uses Umbrel's existing trusted Tailscale certificate.
# Umbrel's gateway terminates HTTPS on the app's manifest port.
export APP_AIOMETADATA_PUBLIC_URL="https://server.feist-nominal.ts.net:3232"
aiometadata_public_url_file="${EXPORTS_APP_DATA_DIR}/data/public-url"
if [[ -f "$aiometadata_public_url_file" ]]; then
  APP_AIOMETADATA_PUBLIC_URL="$(cat "$aiometadata_public_url_file")"
  APP_AIOMETADATA_PUBLIC_URL="${APP_AIOMETADATA_PUBLIC_URL%/}"
  case "$APP_AIOMETADATA_PUBLIC_URL" in
    http://?*|https://?*) ;;
    *)
      echo "AIOMetadata: data/public-url must contain an http:// or https:// URL" >&2
      return 1
      ;;
  esac
fi
unset aiometadata_public_url_file
