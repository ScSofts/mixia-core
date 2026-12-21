#!/bin/sh
set -eu

HOME_DIR="${MIXIA_HOME:-/var/lib/mixia}"

if [ ! -f "$HOME_DIR/config.toml" ]; then
    node /app/packages/apps/mixia-daemon/dist/cli.js init --path "$HOME_DIR"
fi

exec node /app/packages/apps/mixia-daemon/dist/cli.js run --path "$HOME_DIR"
