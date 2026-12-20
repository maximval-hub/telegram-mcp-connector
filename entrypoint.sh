#!/bin/sh
set -eu
umask 077
if [ "${DATA_DIR:-/var/data}" != "/var/data" ]; then
  echo "Docker runtime requires DATA_DIR=/var/data" >&2
  exit 1
fi
mkdir -p /var/data
chown node:node /var/data
# Kernel lock is automatically released on process exit. Never run two clients.
exec runuser -u node -- flock -n /var/data/process.lock node /app/dist/index.cjs
