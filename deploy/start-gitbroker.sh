#!/bin/sh
set -eu
node_bin=${HOOKHUB_NODE:-/usr/bin/node}
case "$node_bin" in /*) ;; *) exit 1;; esac
exec "$node_bin" broker/main.js serve
