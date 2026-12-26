#!/bin/sh
# ship-check.sh — DEPRECATED, kept for one version: runs ship-check.cjs beside it, with the same arguments (macOS, Linux).
# Agents rendered into a project while the scripts were shell, and a stage that was running while
# cohorte was updated, still call this name. Write `node <core>/pipeline/scripts/ship-check.cjs …` instead.
exec node "$(dirname -- "$0")/ship-check.cjs" "$@"
