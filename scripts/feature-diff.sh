#!/bin/sh
# feature-diff.sh — DEPRECATED, kept for one version: runs feature-diff.cjs beside it, with the same arguments (macOS, Linux).
# Agents rendered into a project while the scripts were shell, and a stage that was running while
# cohorte was updated, still call this name. Write `node <core>/pipeline/scripts/feature-diff.cjs …` instead.
f=$0
while [ -h "$f" ]; do # called through a symlink: the .cjs is beside the file it leads to (readlink -f: not on an older macOS)
  l=$(readlink "$f")
  case $l in /*) f=$l ;; *) f=$(dirname -- "$f")/$l ;; esac
done
exec node "$(dirname -- "$f")/feature-diff.cjs" "$@"
