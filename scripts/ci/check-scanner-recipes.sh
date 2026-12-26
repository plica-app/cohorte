#!/usr/bin/env bash
#
# check-scanner-recipes.sh — run the `commands.security` recipes of profile/schema/preflight.md
# against REAL scanners, on throwaway fixtures. The recipes are flags typed from documentation;
# this is what proves a scanner still accepts them and exits the way the preflight relies on
# (non-zero = red, 0 = green). Needs network (advisory databases) and the scanners on PATH —
# so it runs in .github/workflows/scanners.yml, not in `npm test`.
#
#   scripts/ci/check-scanner-recipes.sh            # every scanner found on PATH
#   scripts/ci/check-scanner-recipes.sh --recipes  # print the commands read from the table, run nothing
#
# Every command is READ from the "Detected defaults" table of preflight.md, never spelled here: a
# copy kept in this script stayed green whatever a pull request did to the table, which is the one
# thing the workflow exists to catch (audit CI-SCANNER-RECIPES-COPY). A row that cannot be read is
# a failure. COHORTE_PREFLIGHT_MD points at another copy of the table (scripts/test-ci-scripts.mjs).
#
# A scanner that is not installed is reported SKIP on a developer's machine. Under CI=true it is a
# failure: the workflow installs all of them, so a missing one means nothing checked its recipe.

set -uo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
SCAN="$root/scripts/secret-scan.cjs"
PREFLIGHT="$root/scripts/preflight.cjs"
TABLE="${COHORTE_PREFLIGHT_MD:-$root/profile/schema/preflight.md}"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
fails=0
pass() { echo "  ✓ $1"; }
fail() { echo "  ✗ $1"; fails=$((fails + 1)); }
skip() {
  if [ "${CI:-}" = true ]; then fail "$1 is not installed — its recipe was not checked"; else echo "  - SKIP $1 (not installed)"; fi
}
expect() { # expect <label> <want: 0|nonzero> <cmd…>
  local label=$1 want=$2; shift 2
  "$@" >"$work/out.log" 2>&1; local rc=$?
  if { [ "$want" = 0 ] && [ $rc -eq 0 ]; } || { [ "$want" = nonzero ] && [ $rc -eq 1 ]; }; then
    pass "$label (exit $rc)"
  else
    fail "$label — expected $want, got exit $rc"; tail -15 "$work/out.log" | sed 's/^/      /'
  fi
}
newrepo() { # a git repo on main with one commit, then a feature branch
  local d="$work/$1"; mkdir -p "$d"; git -C "$d" init -q -b main
  git -C "$d" -c user.email=t@t -c user.name=t commit -q --allow-empty -m init
  git -C "$d" switch -q -c feature; echo "$d"
}

# recipe <text of the row's "Detected" cell> — the first `code span` of that row's "Command" cell.
# `\|` is how the table writes a pipe inside a cell: set aside while the row is split, then restored.
recipe() {
  KEY="$1" awk '
    BEGIN { key = ENVIRON["KEY"] }
    /^\|/ {
      line = $0; gsub(/\\\|/, "\001", line)
      n = split(line, cell, "|")
      if (n < 4 || index(cell[2], key) == 0) next
      cmd = cell[3]; a = index(cmd, "`"); if (a == 0) next
      cmd = substr(cmd, a + 1); b = index(cmd, "`"); if (b == 0) next
      cmd = substr(cmd, 1, b - 1); gsub(/\001/, "|", cmd)
      print cmd; exit
    }' "$TABLE"
}
R_NPM=$(recipe 'package-lock.json'); R_PNPM=$(recipe 'pnpm-lock.yaml')
R_YARN=$(recipe 'Yarn ≥ 2'); R_YARN1=$(recipe 'Yarn 1')
R_PIP=$(recipe 'requirements'); R_GO=$(recipe 'go.mod'); R_CARGO=$(recipe 'Cargo.lock')
R_GITLEAKS=$(recipe '`gitleaks`'); R_TRUFFLEHOG=$(recipe '`trufflehog`')
# The secret-scan lines run as the table spells them, with the two things /cohorte-setup fills in: the
# core path (→ this checkout's script) and <default_branch> (→ the fixtures' `main`).
core='~/.claude/cohorte/pipeline/scripts/secret-scan.cjs'; q='"'
fill() { # fill <recipe> <scanner> — "" when the row does not run secret-scan.cjs with that scanner
  case "$1" in "node $core $2 "*"<default_branch>"*) ;; *) return ;; esac
  local r=${1/"$core"/$q$SCAN$q}; printf '%s' "${r/<default_branch>/main}"
}
R_GITLEAKS=$(fill "$R_GITLEAKS" gitleaks); R_TRUFFLEHOG=$(fill "$R_TRUFFLEHOG" trufflehog)
for r in "npm:$R_NPM" "pnpm:$R_PNPM" "yarn (Yarn ≥ 2):$R_YARN" "yarn (Yarn 1):$R_YARN1" "pip-audit:$R_PIP" \
         "govulncheck:$R_GO" "cargo audit:$R_CARGO" "gitleaks:$R_GITLEAKS" "trufflehog:$R_TRUFFLEHOG"; do
  [ -n "${r#*:}" ] || fail "${r%%:*}: no recipe read from the table of $TABLE"
  [ "${1-}" != --recipes ] || echo "${r%%:*}: ${r#*:}"
done
if [ "${1-}" = --recipes ] || [ "$fails" -gt 0 ]; then
  [ "$fails" -eq 0 ] || { echo "scanner recipes: $fails row(s) of the table could not be read"; exit 1; }
  exit 0
fi

# Run a recipe the way a project runs it: at the root of the checkout, handed to preflight.cjs, which
# reads it without a shell. Its exit 2 (the recipe was refused, nothing was run) is neither red nor
# green: `expect` fails on it either way.
in_dir() { (cd "$1" && node "$PREFLIGHT" specs/reports/recipe.txt "$2"); }
# A fake, well-formed AWS key pair (the AWS docs' own example values) and a GitHub-style token.
FAKE='aws_access_key_id = "AKIAIOSFODNN7EXAMPLE"
aws_secret_access_key = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
github_token = "ghp_xVd9pT8kQm3LzR7sNw2YbC4fH6jK1uE0aG5i"'

echo "secret scanners (feature diff only)"
if command -v gitleaks >/dev/null; then
  r=$(newrepo gl-hit); printf '%s\n' "$FAKE" > "$r/config.py"
  expect "gitleaks: a secret added by the feature is red" nonzero in_dir "$r" "$R_GITLEAKS"
  [ -f "$r/specs/reports/security-scan.patch.added" ] && pass "gitleaks: on a hit the evidence is kept" || fail "gitleaks: evidence removed on a hit"
  r=$(newrepo gl-clean); echo 'x = 1' > "$r/app.py"
  expect "gitleaks: a clean feature is green" 0 in_dir "$r" "$R_GITLEAKS"
  [ ! -f "$r/specs/reports/security-scan.patch" ] && pass "gitleaks: on a pass the patch is removed" || fail "gitleaks: patch left behind on a pass"
else skip gitleaks; fi
if command -v trufflehog >/dev/null; then
  r=$(newrepo th-clean); echo 'x = 1' > "$r/app.py"
  expect "trufflehog: the recipe's flags are accepted and a clean feature is green" 0 \
    in_dir "$r" "$R_TRUFFLEHOG"
else skip trufflehog; fi

echo "dependency auditors"
if command -v npm >/dev/null; then
  d="$work/npm-vuln"; mkdir -p "$d"; (cd "$d" && npm init -y >/dev/null && npm install --package-lock-only --ignore-scripts lodash@4.17.15 >/dev/null 2>&1)
  expect "npm audit: a high-severity production advisory is red" nonzero in_dir "$d" "$R_NPM"
  d="$work/npm-ok"; mkdir -p "$d"; (cd "$d" && npm init -y >/dev/null && npm install --package-lock-only --ignore-scripts is-number@7.0.0 >/dev/null 2>&1)
  expect "npm audit: no advisory at the threshold is green" 0 in_dir "$d" "$R_NPM"
else skip npm; fi
if command -v pnpm >/dev/null; then
  d="$work/pnpm-vuln"; mkdir -p "$d"; (cd "$d" && echo '{"name":"x","version":"1.0.0","dependencies":{"lodash":"4.17.15"}}' > package.json && pnpm install --lockfile-only --ignore-scripts >/dev/null 2>&1)
  expect "pnpm audit: a high-severity production advisory is red" nonzero in_dir "$d" "$R_PNPM"
else skip pnpm; fi
# Both Yarn lines share one `yarn` binary: corepack picks the version from the fixture's
# `packageManager`. A yarn that answers with the other major would refuse the command for the wrong
# reason (and read as "red"), so the version is checked first and each line has a green case too.
yarn_fixture() { # <dir> <yarn version> <dependency> <install args…> — echoes the yarn major it got
  local d=$1 v=$2 dep=$3; shift 3; mkdir -p "$d"
  printf '{"name":"x","version":"1.0.0","packageManager":"yarn@%s","dependencies":{%s}}\n' "$v" "$dep" > "$d/package.json"
  (cd "$d" && : > yarn.lock && yarn install "$@" >/dev/null 2>&1; yarn --version 2>/dev/null | cut -d. -f1)
}
if command -v yarn >/dev/null; then
  d="$work/yarn-vuln"
  if [ "$(yarn_fixture "$d" 4.9.2 '"lodash":"4.17.15"' --mode=update-lockfile)" = 4 ]; then
    expect "yarn npm audit (Yarn ≥ 2): a high-severity production advisory is red" nonzero in_dir "$d" "$R_YARN"
    d="$work/yarn-ok"; yarn_fixture "$d" 4.9.2 '"is-number":"7.0.0"' --mode=update-lockfile >/dev/null
    expect "yarn npm audit (Yarn ≥ 2): no advisory at the threshold is green" 0 in_dir "$d" "$R_YARN"
  else skip "yarn ≥ 2 (corepack)"; fi
  d="$work/yarn1-vuln"
  if [ "$(yarn_fixture "$d" 1.22.22 '"lodash":"4.17.15"' --ignore-scripts)" = 1 ]; then
    expect "yarn audit (Yarn 1): a high-severity production advisory is red" nonzero in_dir "$d" "$R_YARN1"
    d="$work/yarn1-ok"; yarn_fixture "$d" 1.22.22 '"is-number":"7.0.0"' --ignore-scripts >/dev/null
    expect "yarn audit (Yarn 1): no advisory at the threshold is green" 0 in_dir "$d" "$R_YARN1"
  else skip "yarn 1 (corepack)"; fi
else skip yarn; fi
if command -v pip-audit >/dev/null; then
  d="$work/py"; mkdir -p "$d"; echo 'requests==2.19.0' > "$d/requirements.txt"
  expect "pip-audit: a known-vulnerable pin is red" nonzero in_dir "$d" "$R_PIP"
  echo "six==1.16.0" > "$d/requirements.txt"
  expect "pip-audit: a current pin is green" 0 in_dir "$d" "$R_PIP"
else skip pip-audit; fi
if command -v govulncheck >/dev/null && command -v go >/dev/null; then
  d="$work/go"; mkdir -p "$d"; (cd "$d" && go mod init example.com/x >/dev/null 2>&1 && printf 'package main\nfunc main() {}\n' > main.go)
  expect "govulncheck: a module with no reachable vulnerability is green" 0 in_dir "$d" "$R_GO"
else skip govulncheck; fi
if command -v cargo >/dev/null && cargo audit --version >/dev/null 2>&1; then
  d="$work/rs"; mkdir -p "$d/src"; printf '[package]\nname = "x"\nversion = "0.1.0"\nedition = "2021"\n' > "$d/Cargo.toml"; echo 'fn main() {}' > "$d/src/main.rs"
  (cd "$d" && cargo generate-lockfile >/dev/null 2>&1)
  expect "cargo audit: a crate with no advisory is green" 0 in_dir "$d" "$R_CARGO"
else skip "cargo audit"; fi

echo ""
if [ "$fails" -gt 0 ]; then echo "scanner recipes: $fails failure(s)"; exit 1; fi
echo "scanner recipes: OK"
