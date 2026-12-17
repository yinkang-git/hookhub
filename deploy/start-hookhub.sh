#!/bin/sh
set -eu
umask 077
: "${CREDENTIALS_DIRECTORY:?systemd credential directory required}"
: "${RUNTIME_DIRECTORY:?systemd runtime directory required}"
node_bin=${HOOKHUB_NODE:-/usr/bin/node}
case "$node_bin" in /*) ;; *) echo 'HOOKHUB_NODE must be an absolute path' >&2; exit 1;; esac
tmp=$(mktemp "$RUNTIME_DIRECTORY/.hub.XXXXXXXX")
trap 'rm -f -- "$tmp"' EXIT
cat -- "$CREDENTIALS_DIRECTORY/hub.json" > "$tmp"
mv -fT -- "$tmp" "$RUNTIME_DIRECTORY/hub.json"
trap - EXIT
export HOOKHUB_CONFIG="$RUNTIME_DIRECTORY/hub.json"
exec "$node_bin" src/main.js
