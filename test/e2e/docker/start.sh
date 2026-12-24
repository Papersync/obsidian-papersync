#!/usr/bin/env bash
# Starts the display, then the suite. DISPLAY is set, so wdio never uses xvfb-run.
set -euo pipefail
Xvfb "$DISPLAY" -screen 0 1920x1080x24 &
for _ in $(seq 50); do xset q >/dev/null 2>&1 && break; sleep 0.1; done
herbstluftwm &
# The build in the image counts nothing.
if [[ -n "${PAPERSYNC_COVERAGE:-}" ]]; then node esbuild.config.mjs production; fi
exec npx wdio run "${WDIO_CONFIG:-./wdio.conf.mts}" "$@"
