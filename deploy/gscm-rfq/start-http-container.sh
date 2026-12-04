#!/bin/sh
set -eu

umask 077
export DISPLAY="${GSCM_DISPLAY:-:99}"
export XAUTHORITY="${GSCM_XAUTHORITY:-/tmp/gscm-xauthority}"
touch "$XAUTHORITY"
xauth -f "$XAUTHORITY" add "$DISPLAY" MIT-MAGIC-COOKIE-1 "$(mcookie)"

screen_width=${GSCM_SCREEN_WIDTH:-1440}
screen_height=${GSCM_SCREEN_HEIGHT:-900}
Xvfb "$DISPLAY" -screen 0 "${screen_width}x${screen_height}x24" -nolisten tcp -auth "$XAUTHORITY" &
display_pid=$!
attempts=0
until xdpyinfo >/dev/null 2>&1; do
  attempts=$((attempts + 1))
  if [ "$attempts" -ge 40 ] || ! kill -0 "$display_pid" 2>/dev/null; then
    printf '%s\n' 'GSCM Adapter could not start its private X display.' >&2
    exit 1
  fi
  sleep 0.25
done

exec node "$@"
