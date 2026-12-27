#!/usr/bin/env node
// Tests for the release and CI machinery that no other suite runs: scripts/ci/*.sh (scanner recipes, package
// contents, green CI before a publish, the tarball smoke test) and the permissions and order of the workflows that
// publish. Nothing here reaches the network or publishes anything.
//
//   node scripts/test-ci-scripts.mjs

import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
const yaml = createRequire(import.meta.url)("../lib/yaml.js");

const root = fileURLToPath(new URL("..", import.meta.url));

// scripts/ci/*.sh are this repository's own tooling (GitHub's Linux runners): bash, never shipped.
if (process.platform === "win32") { console.log("test-ci-scripts: skipped on Windows (scripts/ci/*.sh run on the Linux runners only)"); process.exit(0); }

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

const tmps = [];
const home = realpathSync(mkdtempSync(join(tmpdir(), "ci-home-"))); tmps.push(home);
const ENV = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), GIT_CONFIG_NOSYSTEM: "1" };
// `npm test` exports the developer's own npm settings, and an `allow-scripts` of theirs makes every `npm install` in a
// project fail (EALLOWSCRIPTS): the npm these scripts start is configured by nobody, as on a runner
for (const k of Object.keys(ENV)) if (/^npm_config_/i.test(k) && !/^npm_config_cache$/i.test(k)) delete ENV[k];
writeFileSync(join(home, ".gitconfig"), "[user]\n\temail = t@t.t\n\tname = t\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n");
const git = (d, ...a) => execFileSync("git", a, { cwd: d, env: ENV, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" }).trim();
const W = (d, rel, body) => { mkdirSync(join(d, rel, ".."), { recursive: true }); writeFileSync(join(d, rel), body); };
const J = (d, rel, obj) => W(d, rel, JSON.stringify(obj, null, 2));

// ── the scanner-recipes check runs the table of preflight.md, not a copy (audit CI-SCANNER-RECIPES-COPY) ──
// The check itself needs the real scanners and the network (.github/workflows/scanners.yml). What is
// pinned here, with neither: the commands it runs are the ones the table holds — an edit to the table
// reaches it, a row it cannot read is a failure — and under CI a scanner that is missing is red.
console.log("check-scanner-recipes.sh — its commands come from profile/schema/preflight.md");
{
  const RECIPES = join(root, "scripts", "ci", "check-scanner-recipes.sh");
  const table = readFileSync(join(root, "profile", "schema", "preflight.md"), "utf8");
  const d = realpathSync(mkdtempSync(join(tmpdir(), "ship-recipes-"))); tmps.push(d);
  const recipes = (text, env = {}) => {
    W(d, "preflight.md", text);
    return spawnSync("bash", [RECIPES, "--recipes"], { cwd: d, env: { ...ENV, COHORTE_PREFLIGHT_MD: join(d, "preflight.md"), ...env }, encoding: "utf8", timeout: 30000 });
  };
  const real = recipes(table);
  const line = (r, name) => (r.stdout.split("\n").find((l) => l.startsWith(`${name}: `)) || "").slice(name.length + 2);
  check("--recipes ⇒ exit 0, one command per row of the table, nothing run", real.status === 0 && real.stdout.trim().split("\n").length === 9, real.stdout + real.stderr);
  for (const [name, cell] of [["npm", "`npm audit "], ["pnpm", "`pnpm audit "], ["yarn (Yarn ≥ 2)", "`yarn npm audit "], ["yarn (Yarn 1)", "`yarn audit "],
    ["pip-audit", "`pip-audit -r "], ["govulncheck", "`govulncheck "], ["cargo audit", "`cargo audit`"]]) {
    const cmd = line(real, name);
    check(`${name}: the command is the table's, verbatim`, cmd.length > 0 && table.includes("`" + cmd + "`") && ("`" + cmd + "`").startsWith(cell), cmd);
  }
  const gl = line(real, "gitleaks"), th = line(real, "trufflehog");
  const SCAN = join(root, "scripts", "secret-scan.cjs");
  for (const [name, cmd] of [["gitleaks", gl], ["trufflehog", th]]) {
    check(`${name}: the table's line, on this checkout's secret-scan.cjs and \`main\``, cmd === `node "${SCAN}" ${name} --default main`, cmd);
    check(`${name}: the table's line is the one setup writes, shell-less`, table.includes(`\`node ~/.claude/cohorte/pipeline/scripts/secret-scan.cjs ${name} --default <default_branch>\``));
  }
  const { checkCommand } = createRequire(import.meta.url)("./lib/index.cjs");
  const refused = real.stdout.trim().split("\n").map((l) => l.slice(l.indexOf(": ") + 2)).filter((c) => checkCommand(c) !== null);
  check("every recipe of the table is a command the scripts run without a shell", refused.length === 0, refused.join(" · "));
  const edited = recipes(table.replace("npm audit --omit=dev --audit-level=high", "npm audit --omit=dev --audit-level=EDITED").replace("secret-scan.cjs gitleaks --default <default_branch>", "secret-scan.cjs gitleaks --default <default_branch> --EDITED"));
  check("an edit to the table reaches the commands the check runs", line(edited, "npm").endsWith("--audit-level=EDITED") && line(edited, "gitleaks").endsWith(" --default main --EDITED"), edited.stdout);
  const other = recipes(table.replace("secret-scan.cjs trufflehog --default", "secret-scan.cjs gitleaks --default"));
  check("a scanner row that names another scanner ⇒ exit 1, named", other.status === 1 && /trufflehog: no recipe read from the table/.test(other.stdout), other.stdout);
  const gone = recipes(table.split("\n").filter((l) => !l.startsWith("| `pnpm-lock.yaml`")).join("\n"));
  check("a row that is gone from the table ⇒ exit 1, named", gone.status === 1 && /pnpm: no recipe read from the table/.test(gone.stdout), gone.stdout + gone.stderr);
  // No scanner on PATH (only what the script itself needs): a SKIP on a developer's machine, red under CI.
  const bin = join(d, "bin"); mkdirSync(bin);
  for (const tool of ["bash", "sh", "dirname", "mktemp", "awk", "rm"]) {
    const at = spawnSync("sh", ["-c", `command -v ${tool}`], { encoding: "utf8" }).stdout.trim();
    writeFileSync(join(bin, tool), `#!/bin/sh\nexec "${at}" "$@"\n`, { mode: 0o755 });
  }
  W(d, "preflight.md", table);
  const bare = (ci) => { const env = { ...ENV, PATH: bin, COHORTE_PREFLIGHT_MD: join(d, "preflight.md") }; delete env.CI; if (ci) env.CI = "true";
    return spawnSync(join(bin, "bash"), [RECIPES], { cwd: d, env, encoding: "utf8", timeout: 30000 }); };
  const dev = bare(false), ci = bare(true);
  check("no scanner installed, not in CI ⇒ SKIP lines, exit 0", dev.status === 0 && /SKIP gitleaks/.test(dev.stdout) && /SKIP npm/.test(dev.stdout), dev.stdout + dev.stderr);
  check("no scanner installed, CI=true ⇒ exit 1: nothing checked the recipes", ci.status === 1 && /gitleaks is not installed — its recipe was not checked/.test(ci.stdout) && !/SKIP/.test(ci.stdout), ci.stdout + ci.stderr);
}

// ── what the npm tarball carries (audit PKG-BUILD-TOOLING-SHIPPED) ──────────────────────────
console.log("check-package-files.sh — scripts/ ships what an installed package runs, nothing else");
{
  const PKG = join(root, "scripts", "ci", "check-package-files.sh");
  const pkgCheck = (...args) => spawnSync("bash", [PKG, ...args], { cwd: root, env: ENV, encoding: "utf8", timeout: 120000 });
  const now = pkgCheck();
  check("this checkout's tarball passes (package.json `files`)", now.status === 0 && /package contents: OK/.test(now.stdout), now.stdout + now.stderr);
  const d = realpathSync(mkdtempSync(join(tmpdir(), "ship-pkg-"))); tmps.push(d);
  const good = ["bin/cli.js", "lib/project.js", "lib/doctor.js", "core/hooks/gate.py", "engine/dist/src/engine.js", "engine/dist/tui.mjs", "engine/dist/tui-licenses.txt",
    ...["feature-diff", "journal-count", "kanban-move", "phase-clock", "preflight", "secret-scan", "ship-check", "verify-run"].map((s) => `scripts/${s}.cjs`), "scripts/lib/index.cjs", "scripts/lib/isolation.cjs", "scripts/lib/proc.cjs",
    "scripts/ship-check.sh", "scripts/new-feature.cjs.template", "scripts/remove-feature.cjs.template", "scripts/metrics/collect.mjs", "scripts/metrics/prices.json"];
  const listed = (extra, drop = []) => { W(d, "files.txt", [...good.filter((f) => !drop.includes(f)), ...extra].join("\n") + "\n"); return pkgCheck("--list", join(d, "files.txt")); };
  check("a list of only what ships ⇒ exit 0", listed([]).status === 0);
  for (const [label, file] of [["a builder", "scripts/build-engine.mjs"], ["a script nobody listed yet", "scripts/release-notes.mjs"], ["a test suite", "scripts/test-lib.mjs"], ["the tests' read guard", "scripts/test-guard.cjs"],
    ["a CI script", "scripts/ci/llm-e2e.sh"], ["the demo", "scripts/demo/run.sh"], ["this repo's rendered isolation script", "scripts/new-feature.cjs"], ["…as an earlier setup rendered it", "scripts/remove-feature.sh"],
    ["a shell template", "scripts/new-feature.sh.template"],
    ["the engine's sources", "engine/src/flow.ts"], ["the gate's modules", "core/hooks/gate/rules.py"], ["Python bytecode", "core/hooks/__pycache__/gate.cpython-313.pyc"]]) {
    const r = listed([file]);
    check(`${label} in the tarball ⇒ exit 1, named`, r.status === 1 && r.stdout.includes(file), `${r.status} ${r.stdout}`);
  }
  const noEngine = listed([], ["engine/dist/tui.mjs"]);
  check("the built engine missing ⇒ exit 1", noEngine.status === 1 && /lacks engine\/dist\/tui\.mjs/.test(noEngine.stdout), noEngine.stdout);
  for (const gone of ["scripts/secret-scan.cjs", "scripts/lib/index.cjs", "scripts/lib/isolation.cjs", "scripts/remove-feature.cjs.template"]) {
    const r = listed([], [gone]);
    check(`${gone} missing ⇒ exit 1`, r.status === 1 && r.stdout.includes(`lacks ${gone}`), r.stdout);
  }
  const ciYml = readFileSync(join(root, ".github", "workflows", "ci.yml"), "utf8");
  check("ci.yml's Package contents job (required) builds the docs site", /npm --prefix docs run build/.test(ciYml.slice(ciYml.indexOf("name: Package contents"))));
  check("ci.yml's Package contents job runs it", /^\s+bash scripts\/ci\/check-package-files\.sh$/m.test(ciYml));
}

// ── the workflows that publish: who holds what (audits CI-DOCS-PR-PERMS, …) ──────────────────
// A workflow cannot run here. What is pinned is its shape, read with the repository's own YAML reader:
// a job that runs a pull request's code holds no permission to publish.
const workflow = (name) => yaml.parse(readFileSync(join(root, ".github", "workflows", `${name}.yml`), "utf8"));
const canPublish = (perms) => Object.entries(perms || {}).filter(([k, v]) => v === "write" && ["pages", "id-token", "contents", "packages"].includes(k)).map(([k]) => k);
console.log("docs.yml — the pull-request build cannot deploy");
{
  const docs = workflow("docs");
  check("workflow-level permissions only read", canPublish(docs.permissions).length === 0 && docs.permissions.contents === "read", JSON.stringify(docs.permissions));
  check("the build job (runs on pull_request) asks for nothing more", docs.jobs.build.permissions === undefined, JSON.stringify(docs.jobs.build.permissions));
  check("the deploy job alone holds pages: write and id-token: write", JSON.stringify(canPublish(docs.jobs.deploy.permissions).sort()) === '["id-token","pages"]', JSON.stringify(docs.jobs.deploy.permissions));
  check("the deploy job runs neither on a pull request nor off main", /github\.event_name != 'pull_request'/.test(docs.jobs.deploy.if) && /github\.ref == 'refs\/heads\/main'/.test(docs.jobs.deploy.if), docs.jobs.deploy.if);
}

// ── publish.yml: a manual run publishes only a commit whose CI succeeded (audit PUB-DISPATCH-SKIPS-CI) ──
console.log("publish.yml — a manual run needs CI green on the commit");
{
  const GREEN = join(root, "scripts", "ci", "require-green-ci.sh");
  const d = realpathSync(mkdtempSync(join(tmpdir(), "ship-ci-"))); tmps.push(d);
  // a stand-in `gh`: records its arguments, answers what the case says
  W(d, "bin/gh", '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$GH_LOG"\n[ -z "${GH_FAIL:-}" ] || { echo "HTTP 403" >&2; exit 1; }\nprintf \'%s\\n\' "$GH_ANSWER"\n');
  spawnSync("chmod", ["+x", join(d, "bin", "gh")]);
  const SHA = "a".repeat(40);
  const green = (answer, { fail = false, sha = SHA, repo = "o/r" } = {}) => spawnSync("bash", [GREEN, sha],
    { cwd: d, encoding: "utf8", env: { ...ENV, PATH: `${join(d, "bin")}:${ENV.PATH}`, GH_LOG: join(d, "gh.log"), GH_ANSWER: answer, GITHUB_REPOSITORY: repo, ...(fail ? { GH_FAIL: "1" } : {}) } });
  const ok = green("1");
  check("a successful CI run on the commit ⇒ exit 0", ok.status === 0, ok.stdout + ok.stderr);
  const asked = readFileSync(join(d, "gh.log"), "utf8");
  check("it asks for the CI workflow's successful push runs of exactly that commit, on main",
    asked.includes(`repos/o/r/actions/workflows/ci.yml/runs?head_sha=${SHA}&`) && /event=push/.test(asked) && /branch=main/.test(asked) && /status=success/.test(asked), asked);
  const red = green("0");
  check("no successful run (red, cancelled, still running) ⇒ exit 1, says why", red.status === 1 && /no successful run on a{40}/.test(red.stdout), red.stdout + red.stderr);
  check("the API cannot be read ⇒ exit 1, never a publish on an unknown state", green("", { fail: true }).status === 1 && green("", {}).status === 1 && green("null").status === 1);
  check("not a full commit sha ⇒ usage (exit 2)", green("1", { sha: "main" }).status === 2 && green("1", { sha: "abc123" }).status === 2);

  const pub = workflow("publish");
  const steps = pub.jobs.check.steps;
  const gate = steps.findIndex((s) => /require-green-ci\.sh "\$GITHUB_SHA"/.test(s.run || ""));
  check("the check job runs it on workflow_dispatch, before anything is built", gate > 0 && steps[gate].if === "github.event_name == 'workflow_dispatch'"
    && steps.findIndex((s) => /npm (run|ci|pack|install)/.test(s.run || "")) > gate, JSON.stringify(steps[gate]));
  check("…with a token that may read the Actions runs, and nothing it can write with", pub.jobs.check.permissions.actions === "read" && canPublish(pub.jobs.check.permissions).length === 0, JSON.stringify(pub.jobs.check.permissions));
  check("the publish job still waits for the check job", pub.jobs.publish.needs === "check");
  check("publish.yml checks the tarball with CI's own script", steps.some((s) => /check-package-files\.sh/.test(s.run || "")));
}

// ── publish.yml: the job that can publish builds nothing; the tarball is packed, checked and run before (audit PUB-BUILD-IN-OIDC-JOB) ──
console.log("publish.yml — the tested tarball is the published one");
{
  const pub = workflow("publish");
  const runs = (job) => pub.jobs[job].steps.map((s) => s.run || "").join("\n");
  const uses = (job, action) => pub.jobs[job].steps.find((s) => (s.uses || "").startsWith(`actions/${action}@`));
  check("the publish job is the one holding id-token: write and contents: write", JSON.stringify(canPublish(pub.jobs.publish.permissions).sort()) === '["contents","id-token"]');
  const offending = runs("publish").split("\n").filter((l) => /\bnpm (ci|run|pack|test|exec)\b|\bnpx\b.*build|build[:-]engine|node scripts\//.test(l));
  check("it runs no build, no `npm ci`, no repository script", offending.length === 0, offending.join(" | "));
  const publishLines = runs("publish").split("\n").filter((l) => /\bnpm publish\b/.test(l));
  const publishStep = pub.jobs.publish.steps.find((s) => s.name === "Publish to npm");
  check("`npm publish` is given the packed .tgz, with --ignore-scripts", publishLines.length === 1 && /^\s*npm publish "\$tgz" --ignore-scripts /.test(publishLines[0]) && /^tgz="\$RUNNER_TEMP\/pkg\/plica-cohorte-\$VERSION\.tgz"$/m.test(publishStep.run), publishLines.join(" | "));
  const order = pub.jobs.publish.steps.map((s) => s.name || "");
  check("publish, then the smoke test, then the tag — a refused tag leaves a tested publication", order.indexOf("Publish to npm") < order.indexOf("Smoke-test the published package") && order.indexOf("Smoke-test the published package") < order.indexOf("Tag and create GitHub release"), order.join(" | "));
  {
    // the step as it is written, with a stand-in `npm`: what a re-run of the job does once the version is on the registry
    const d = realpathSync(mkdtempSync(join(tmpdir(), "ship-republish-"))); tmps.push(d);
    W(d, "pkg/plica-cohorte-1.2.3.tgz", "the tested bytes");
    W(d, "bin/npm", '#!/bin/sh\nif [ "$1" = view ]; then [ -n "$THERE" ] && echo "$THERE"; exit 0; fi\necho "npm $*" >> "$NPM_LOG"\n');
    spawnSync("chmod", ["+x", join(d, "bin", "npm")]);
    const ours = "sha512-" + createHash("sha512").update("the tested bytes").digest("base64");
    const publish = (there) => {
      rmSync(join(d, "npm.log"), { force: true });
      const r = spawnSync("bash", ["-e", "-c", publishStep.run.replace(/\$\{\{[^}]*\}\}/g, "latest")], { cwd: d, encoding: "utf8", env: { ...ENV, PATH: `${join(d, "bin")}:${ENV.PATH}`, RUNNER_TEMP: d, VERSION: "1.2.3", THERE: there, NPM_LOG: join(d, "npm.log") } });
      return `${r.status} ${existsSync(join(d, "npm.log")) ? "published" : "not published"}`;
    };
    check("the version is not on the registry ⇒ published", publish("") === "0 published", publish(""));
    check("it is there with the same bytes (a later step had failed) ⇒ the job goes on, nothing published twice", publish(ours) === "0 not published", publish(ours));
    check("it is there with other bytes ⇒ the job fails, nothing published", publish("sha512-other") === "1 not published", publish("sha512-other"));
  }
  check("every `npm install` in that job ignores scripts", runs("publish").split("\n").filter((l) => /\bnpm (install|i)\b/.test(l)).every((l) => l.includes("--ignore-scripts")));
  const up = uses("check", "upload-artifact"), down = uses("publish", "download-artifact");
  check("the tarball goes from the check job to the publish job as one artifact", !!up && !!down && up.with.name === down.with.name && up.with["if-no-files-found"] === "error", JSON.stringify([up, down]));
  const pack = pub.jobs.check.steps.find((s) => /npm pack --ignore-scripts --pack-destination/.test(s.run || ""));
  const steps = pub.jobs.check.steps;
  check("the check job packs it after the suites ran, without a second build, then checks and runs that file",
    !!pack && steps.indexOf(pack) > steps.findIndex((s) => /node scripts\/test-all\.mjs/.test(s.run || ""))
    && /check-package-files\.sh --tarball "\$tgz"/.test(pack.run) && /smoke-tarball\.sh "\$tgz"/.test(pack.run) && steps.indexOf(up) > steps.indexOf(pack), pack && pack.run);

  // the smoke test itself, on a tarball packed from this checkout (as the check job packs it)
  const SMOKE = join(root, "scripts", "ci", "smoke-tarball.sh");
  const d = realpathSync(mkdtempSync(join(tmpdir(), "ship-tgz-"))); tmps.push(d);
  const packed = spawnSync("npm", ["pack", "--ignore-scripts", "--pack-destination", d], { cwd: root, env: ENV, encoding: "utf8", timeout: 120000 });
  const tgz = join(d, (packed.stdout || "").trim().split("\n").pop() || "none.tgz");
  const smoke = (file) => spawnSync("bash", [SMOKE, file], { cwd: d, env: ENV, encoding: "utf8", timeout: 180000 });
  const good = smoke(tgz);
  check("smoke-tarball.sh: this checkout's tarball installs, reports its version and loads the engine", good.status === 0 && /engine loaded/.test(good.stdout), `${packed.stderr}${good.stdout}${good.stderr}`);
  const viaTar = spawnSync("bash", [join(root, "scripts", "ci", "check-package-files.sh"), "--tarball", tgz], { cwd: d, env: ENV, encoding: "utf8" });
  check("check-package-files.sh --tarball reads the packed file", viaTar.status === 0 && /package contents: OK/.test(viaTar.stdout), viaTar.stdout + viaTar.stderr);
  // a tarball whose engine does not load: `cohorte install` alone would never notice
  mkdirSync(join(d, "x"));
  execFileSync("tar", ["-xzf", tgz, "-C", join(d, "x")]);
  rmSync(join(d, "x", "package", "engine", "dist", "src", "tracker.js"));
  execFileSync("tar", ["-czf", join(d, "broken.tgz"), "-C", join(d, "x"), "package"]);
  const broken = smoke(join(d, "broken.tgz"));
  check("smoke-tarball.sh: a tarball whose engine does not load ⇒ exit 1, before anything is published", broken.status === 1 && /the engine in the tarball does not load/.test(broken.stdout), `${broken.status} ${broken.stdout.slice(-300)}`);
  check("smoke-tarball.sh: no tarball ⇒ usage (exit 2)", smoke(join(d, "nope.tgz")).status === 2);
}

// ── discord-releases.yml: the notice follows what was PUBLISHED (audit REL-DISCORD-WRONG-BASE) ──
// The two scripts of the workflow are run as they are written in it, with a stand-in `gh` and `curl`.
console.log("discord-releases.yml — a published version is announced, an unpublished one is not");
{
  const wf = workflow("discord-releases");
  const steps = wf.jobs.notify.steps;
  const step = (name) => steps.find((s) => s.name === name) || {};
  const d = realpathSync(mkdtempSync(join(tmpdir(), "ship-discord-"))); tmps.push(d);
  W(d, "bin/gh", '#!/bin/sh\ncat "$GH_JSON"\n');
  W(d, "bin/curl", '#!/bin/sh\nfor a in "$@"; do case "$a" in @*) cat "${a#@}" >> "$CURL_LOG"; echo >> "$CURL_LOG" ;; esac; done\n');
  spawnSync("chmod", ["+x", join(d, "bin", "gh"), join(d, "bin", "curl")]);
  const env = { ...ENV, PATH: `${join(d, "bin")}:${ENV.PATH}`, GITHUB_REPOSITORY: "o/r", RUN_ID: "7", GITHUB_STEP_SUMMARY: join(d, "summary.md"), CURL_LOG: join(d, "curl.log") };
  const hasJq = spawnSync("jq", ["--version"], { stdio: "ignore" }).status === 0;
  if (!hasJq) console.log("  - skipped: the workflow's scripts need jq, which is not on PATH here");
  else {
    // which version did the Publish run publish? — the jobs of that run, as the API lists them
    const published = (jobs) => {
      J(d, "jobs.json", { total_count: jobs.length, jobs: jobs.map(([name, conclusion]) => ({ name, conclusion })) });
      const r = spawnSync("bash", ["-c", step("Published version").run], { cwd: d, encoding: "utf8", env: { ...env, GH_JSON: join(d, "jobs.json"), GITHUB_OUTPUT: join(d, "out.txt") } });
      const out = existsSync(join(d, "out.txt")) ? readFileSync(join(d, "out.txt"), "utf8") : ""; rmSync(join(d, "out.txt"), { force: true });
      return r.status === 0 ? (/^version=(.*)$/m.exec(out) || [, "?"])[1] : `exit ${r.status} ${r.stderr}`;
    };
    check("the publish job succeeded ⇒ its version", published([["Sanity check", "success"], ["Publish v1.7.1", "success"]]) === "1.7.1");
    check("a pre-release that was published ⇒ its version", published([["Sanity check", "success"], ["Publish v2.0.0-rc.1", "success"]]) === "2.0.0-rc.1");
    check("the publish job was skipped (a -dev version, or one already on the registry) ⇒ nothing published",
      published([["Sanity check", "success"], ["Publish v1.8.0-dev.1", "skipped"]]) === "" && published([["Sanity check", "success"], ["Publish v${{ needs.check.outputs.version }}", "skipped"]]) === "");
    check("the publish job failed ⇒ nothing published", published([["Sanity check", "success"], ["Publish v1.7.1", "failure"]]) === "");
    check("publish.yml still names that job `Publish v<version>`", workflow("publish").jobs.publish.name === "Publish v${{ needs.check.outputs.version }}");

    // the notice: a release commit whose PARENT already carried the version (the bump's own publish run
    // had failed; this commit fixed it) — the case the parent comparison never announced
    const repo = join(d, "repo"); mkdirSync(repo); git(repo, "init", "-q");
    W(repo, "package.json", '{ "name": "@o/app", "version": "1.2.3" }\n'); W(repo, "CHANGELOG.md", "# Changelog\n\n## 1.2.3 — 2026-12-01\n\n- the orders page\n\n## 1.2.2 — 2026-11-01\n\n- older\n");
    git(repo, "add", "-A"); git(repo, "commit", "-qm", "release 1.2.3 (its publish run failed)");
    W(repo, "README.md", "fixed\n"); git(repo, "add", "-A"); git(repo, "commit", "-qm", "fix the release");
    const notify = (vars) => {
      rmSync(join(d, "curl.log"), { force: true });
      const r = spawnSync("bash", ["-c", step("Notify Discord").run], { cwd: repo, encoding: "utf8",
        env: { ...env, PACKAGES: ".\n", DISCORD_FORUM_WEBHOOK: "https://discord.invalid/api/webhooks/1/t", DISCORD_THREAD_ID: "42", DISCORD_THREAD_MAP: "", REPO_NAME: "app", FORCE: "false", PUBLISHED_VERSION: "", ...vars } });
      return { status: r.status, out: r.stdout + r.stderr, sent: existsSync(join(d, "curl.log")) ? readFileSync(join(d, "curl.log"), "utf8") : "" };
    };
    const a = notify({ PUBLISHED_VERSION: "1.2.3" });
    check("published 1.2.3, the parent commit already said 1.2.3 ⇒ announced, with its changelog section", a.status === 0 && /"title": ?"app v1\.2\.3"/.test(a.sent) && /the orders page/.test(a.sent) && !/older/.test(a.sent), a.out + a.sent);
    const none = notify({ PUBLISHED_VERSION: "" });
    check("nothing published by the run ⇒ no notice", none.status === 0 && none.sent === "" && /rien publié/.test(none.out), none.out + none.sent);
    const other = notify({ PUBLISHED_VERSION: "1.2.4" });
    check("the checkout is not the published version ⇒ no notice, a warning", other.status === 0 && other.sent === "" && /::warning::/.test(other.out), other.out + other.sent);
    const forced = notify({ FORCE: "true" });
    check("a manual run still announces the current version", forced.status === 0 && /"title": ?"app v1\.2\.3"/.test(forced.sent), forced.out + forced.sent);
  }
  const gated = "github.event_name == 'workflow_dispatch' || steps.published.outputs.version != ''";
  check("the checkout and the notice run only for a manual run or a published version", step("Checkout").if === gated && step("Notify Discord").if === gated && steps.indexOf(step("Published version")) === 0);
  check("the checkout is the published tag, not a commit guessed from the run", /format\('refs\/tags\/v\{0\}', steps\.published\.outputs\.version\)/.test(step("Checkout").with.ref) && !/head_sha/.test(JSON.stringify(steps)));
  check("the workflow may read the Publish run's jobs, and write nothing", wf.permissions.actions === "read" && canPublish(wf.permissions).length === 0, JSON.stringify(wf.permissions));
}

for (const d of tmps) { try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
console.log("");
if (failures) { console.error(`test-ci-scripts: ${failures} failure(s)`); process.exit(1); }
console.log("test-ci-scripts: OK");
