#!/bin/sh
# Make the data directory writable for the unprivileged "node" user, then drop root privileges.
# Needed because Docker creates a missing bind-mount directory (e.g. ./data) owned by root.
set -e
if [ "$(id -u)" = "0" ]; then
  mkdir -p "$DATA_DIR"
  if [ "$(stat -c %u "$DATA_DIR")" != "$(id -u node)" ]; then
    echo "Fixing ownership of $DATA_DIR for user node ($(id -u node):$(id -g node))"
    chown -R node:node "$DATA_DIR"
  fi
  exec su-exec node "$@"
fi
exec "$@"
