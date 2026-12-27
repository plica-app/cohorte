#!/usr/bin/env bash
#
# check-package-files.sh — what the npm tarball carries, and what it must never carry. The tarball
# is the release artifact: ci.yml ("Package contents") and publish.yml run this, so the check that
# gates a pull request is the one that gates the publication.
#
#   scripts/ci/check-package-files.sh                  # what `npm pack` would put in the tarball
#   scripts/ci/check-package-files.sh --tarball <tgz>  # the files of a packed tarball (publish.yml)
#   scripts/ci/check-package-files.sh --list <file>    # a list of paths, one per line (the tests)
#
# scripts/ is checked against what MAY ship, not against a list of what may not: the scripts the
# commands run (*.cjs, with the lib/ they share, and their deprecated *.sh wrappers), the two isolation
# templates and metrics/. A deny-list let every new maintainer script into the package until someone
# remembered to add it — build-engine.mjs and build-schemas.mjs shipped that way, and neither can work
# from an installed package (audit PKG-BUILD-TOOLING-SHIPPED). engine/dist must be built first (`npm run build:engine`).
#
# Exit: 0 the tarball is as expected · 1 it is not (each reason on its own line) · 2 usage.

set -uo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
case "${1-}" in
  --list)    [ -f "${2-}" ] || { echo "check-package-files: --list needs a file" >&2; exit 2; }; files=$(cat "$2") ;;
  --tarball) [ -f "${2-}" ] || { echo "check-package-files: --tarball needs a .tgz" >&2; exit 2; }
             files=$(tar -tzf "$2" | sed 's#^package/##') || exit 2 ;;
  '')        files=$(cd "$root" && npm pack --dry-run --ignore-scripts --json 2>/dev/null \
               | node -e 'for (const f of JSON.parse(require("fs").readFileSync(0, "utf8"))[0].files) console.log(f.path)') \
               || { echo "check-package-files: npm pack --dry-run failed" >&2; exit 2; } ;;
  *)         echo "usage: check-package-files.sh [--tarball <tgz> | --list <file>]" >&2; exit 2 ;;
esac
[ -n "$files" ] || { echo "check-package-files: the file list is empty" >&2; exit 2; }

fails=0
bad() { echo "::error::$1"; fails=$((fails + 1)); }
# (no pipe into `grep -q`: it leaves at the first hit, and a printf still writing then fails the pipe under pipefail)
need() { grep -qxF "$1" <<<"$files" || bad "the npm tarball lacks $1"; }
deny() { # deny <extended regex> <why>
  local hit; hit=$(printf '%s\n' "$files" | grep -E "$1" | head -5 | tr '\n' ' ')
  [ -z "$hit" ] || bad "$2: $hit"
}

# the engine ships BUILT, never its sources or build tooling
need engine/dist/src/engine.js; need engine/dist/tui.mjs; need engine/dist/tui-licenses.txt
deny '^engine/(src|shared|node_modules)/|^engine/(package|tsconfig|vitest\.config)[a-z.-]*' \
  "the npm tarball ships the engine's sources or build tooling — only engine/dist ships"
deny '__pycache__|\.pyc$' "the npm tarball contains Python bytecode — fix package.json files negations"
# the gate ships as the one built file
need core/hooks/gate.py
deny '^core/hooks/gate/' "the npm tarball ships the gate's source modules — only the built core/hooks/gate.py ships"
need lib/project.js; need lib/doctor.js; need bin/cli.js
# scripts/: only what an installed package runs
for s in feature-diff journal-count kanban-move phase-clock preflight secret-scan ship-check verify-run; do need "scripts/$s.cjs"; done
need scripts/lib/index.cjs; need scripts/lib/isolation.cjs; need scripts/metrics/collect.mjs
need scripts/new-feature.cjs.template; need scripts/remove-feature.cjs.template
other=$(printf '%s\n' "$files" | grep '^scripts/' | grep -vE '^scripts/[a-z-]+\.(cjs|sh|cjs\.template)$|^scripts/lib/[a-z-]+\.cjs$|^scripts/metrics/' | tr '\n' ' ')
[ -z "$other" ] || bad "the npm tarball ships maintainer scripts (tests, builders, CI) — package.json \`files\` lists what ships from scripts/: $other"
deny '^scripts/test-' "the npm tarball ships a test"
deny '^scripts/(new|remove)-feature\.(cjs|sh)$' "the npm tarball ships this repository's own rendered isolation scripts — only the templates ship"

if [ "$fails" -gt 0 ]; then echo "package contents: $fails problem(s)"; exit 1; fi
echo "package contents: OK ($(printf '%s\n' "$files" | wc -l | tr -d ' ') files)"
