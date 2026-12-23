#!/usr/bin/env bash
#
# smoke-tarball.sh <tgz> — install a packed tarball as a user would and run it, BEFORE it is
# published: the version it reports, `cohorte install` into a throwaway home, and one flow verb.
#
# The flow verb is the point. `install` copies files and never loads engine/dist, so a tarball
# whose engine was missing or broken passed the only smoke test there was — after the
# publication, which cannot be undone (audit PUB-BUILD-IN-OIDC-JOB). publish.yml runs this in its
# unprivileged check job, on the very file the publish job then hands to npm.
#
# Everything happens in a scratch folder: its own HOME, CLAUDE_CONFIG_DIR and project.
# Exit: 0 the tarball installs and runs · 1 it does not · 2 usage.

set -uo pipefail
tgz=${1-}
[ -f "$tgz" ] || { echo "usage: smoke-tarball.sh <tarball.tgz>" >&2; exit 2; }
tgz=$(cd "$(dirname "$tgz")" && pwd)/$(basename "$tgz")
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
die() { echo "::error::smoke-tarball: $1"; exit 1; }

export HOME="$scratch/home" CLAUDE_CONFIG_DIR="$scratch/home/.claude" COHORTE_NO_VERSION_CHECK=1
mkdir -p "$HOME" "$scratch/app" "$scratch/project/.claude"
want=$(tar -xzOf "$tgz" package/package.json | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version') \
  || die "cannot read package.json in $tgz"

# --ignore-scripts: the package has no install script, and none may appear unnoticed.
(cd "$scratch/app" && npm install --ignore-scripts --no-audit --no-fund --silent "$tgz" </dev/null) \
  || die "npm install of the tarball failed"
cohorte="$scratch/app/node_modules/.bin/cohorte"
[ -x "$cohorte" ] || die "the tarball installs no \`cohorte\` binary"

got=$("$cohorte" version </dev/null) || die "\`cohorte version\` failed"
[ "$got" = "$want" ] || die "\`cohorte version\` says $got, the tarball's package.json says $want"

(cd "$scratch" && "$cohorte" install </dev/null >"$scratch/install.log" 2>&1) || { cat "$scratch/install.log"; die "\`cohorte install\` failed"; }
[ "$(cat "$CLAUDE_CONFIG_DIR/cohorte/pipeline/VERSION" 2>/dev/null)" = "$want" ] || die "the installed core is not version $want"
[ -f "$CLAUDE_CONFIG_DIR/commands/cohorte-build.md" ] || die "\`cohorte install\` wrote no command"

# A flow verb in a wired, empty project: it loads engine/dist, which nothing above did.
git -C "$scratch/project" init -q || die "git init failed"
echo '{"pipeline":"cohorte"}' > "$scratch/project/.claude/pipeline.json"
out=$(cd "$scratch/project" && "$cohorte" ticket list --json </dev/null 2>&1) || { echo "$out"; die "\`cohorte ticket list --json\` failed — the engine in the tarball does not load"; }
case "$out" in *'"schema": "cohorte.ticket-list/1"'*) ;; *) echo "$out"; die "\`cohorte ticket list --json\` did not answer cohorte.ticket-list/1" ;; esac

echo "smoke-tarball: $(basename "$tgz") installs and runs (version $want, engine loaded)."
