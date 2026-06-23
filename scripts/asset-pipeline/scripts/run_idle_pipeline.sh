#!/usr/bin/env bash
# Back-compat alias: the idle pipeline is now the generic per-animation
# pipeline. See scripts/run_anim_pipeline.sh.
#
#   usage: scripts/run_idle_pipeline.sh [--force]
set -euo pipefail
exec "$(dirname "$0")/run_anim_pipeline.sh" idle "$@"
