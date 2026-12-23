#!/usr/bin/env bash
#
# require-green-ci.sh <sha> — exit 0 only when the CI workflow SUCCEEDED on a push of <sha> to main.
#
# publish.yml normally starts from CI's own success (workflow_run), on the commit CI tested. Its
# manual run (workflow_dispatch) starts from the tip of main whatever CI said about it: a red
# Windows or macOS job, or a matrix still running, could be published once the environment was
# approved — the check job re-runs the suites on one Linux leg only (audit PUB-DISPATCH-SKIPS-CI).
# The manual run asks here first.
#
# Needs `gh`, GH_TOKEN with `actions: read`, and GITHUB_REPOSITORY (set by GitHub Actions).
# Exit: 0 CI is green on <sha> · 1 it is not, or the answer could not be read · 2 usage.

set -uo pipefail
sha=${1-}
case "$sha" in
  ''|*[!0-9a-f]*) echo "usage: require-green-ci.sh <full commit sha>" >&2; exit 2 ;;
esac
[ "${#sha}" -eq 40 ] || { echo "usage: require-green-ci.sh <full commit sha>" >&2; exit 2; }
[ -n "${GITHUB_REPOSITORY:-}" ] || { echo "require-green-ci: GITHUB_REPOSITORY is not set" >&2; exit 2; }

# `status=success` keeps only the runs that concluded successfully; a re-run that went green counts.
n=$(gh api "repos/$GITHUB_REPOSITORY/actions/workflows/ci.yml/runs?head_sha=$sha&event=push&branch=main&status=success&per_page=1" --jq '.total_count') \
  || { echo "::error::could not read the CI runs of $sha — not publishing on an unknown CI state"; exit 1; }
case "$n" in
  ''|*[!0-9]*) echo "::error::unexpected answer reading the CI runs of $sha: '$n' — not publishing on an unknown CI state"; exit 1 ;;
esac
if [ "$n" -lt 1 ]; then
  echo "::error::CI has no successful run on $sha (failed, cancelled or still running) — a manual publish needs the whole CI matrix green on this commit. Wait for CI, or re-run it, then start this workflow again."
  exit 1
fi
echo "CI succeeded on $sha."
