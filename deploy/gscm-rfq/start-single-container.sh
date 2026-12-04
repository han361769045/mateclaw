#!/bin/sh
set -eu

umask 077
mkdir -p "${GSCM_PROFILE_DIR:?GSCM_PROFILE_DIR is required}"
export GSCM_VOLUME_LOCK_HELD=true
exec flock --no-fork --exclusive --nonblock "$GSCM_PROFILE_DIR/.adapter.lock" node cli.mjs single-container
