#!/bin/sh
# verify-run.sh — DEPRECATED, kept for one version: runs verify-run.cjs beside it, with the same arguments (macOS, Linux).
# Agents rendered into a project while the scripts were shell, and a stage that was running while
# cohorte was updated, still call this name. Write `node <core>/pipeline/scripts/verify-run.cjs …` instead.
exec node "$(dirname -- "$0")/verify-run.cjs" "$@"
