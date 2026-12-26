#!/bin/sh
# journal-count.sh — DEPRECATED, kept for one version: runs journal-count.cjs beside it, with the same arguments (macOS, Linux).
# Agents rendered into a project while the scripts were shell, and a stage that was running while
# cohorte was updated, still call this name. Write `node <core>/pipeline/scripts/journal-count.cjs …` instead.
exec node "$(dirname -- "$0")/journal-count.cjs" "$@"
