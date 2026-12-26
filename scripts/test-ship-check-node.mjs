#!/usr/bin/env node
// Tests for scripts/ship-check.cjs — the Node port of ship-check.sh: /cohorte-ship's conditions, checked from
// files — and for the gate check that rests on its stamp (a `git push` / `gh pr create` of a branch with a spec).
//
// Every case of scripts/test-ship-check.mjs is here, pointed at the port, and nothing in a fixture needs a POSIX
// shell: the review digest and the preflight stamp are computed by the port's own code, so the file runs on
// Windows. Then what the port adds: the bugs fixed, CRLF and BOM input, a checkout whose path holds spaces and
// non-ASCII letters, a missing option value, the installed layout under a `"type": "module"` package.json, and
// the hand-over to feature-diff.cjs / verify-run.cjs when they sit beside it.
//
// Side by side: while ship-check.sh exists (and a POSIX sh), EVERY call below is also made to the .sh on the same
// fixture, and exit code, stdout, stderr and the stamp are compared. The switch-over removes the .sh and that part.
//
// ship-check takes no lock and keeps no child process: there is no stale lock to recover and no tree to kill here.
//
//   node scripts/test-ship-check-node.mjs

import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, realpathSync, cpSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { loadSchema, validate } from "./ci/json-schema-lite.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const SHIP = join(root, "scripts", "ship-check.cjs");
const LIB = join(root, "scripts", "lib", "index.cjs");
const SH = join(root, "scripts", "ship-check.sh");
const FDIFF = join(root, "scripts", "feature-diff.cjs");
const VERIFY = join(root, "scripts", "verify-run.cjs");
const FDIFF_SH = join(root, "scripts", "feature-diff.sh");
const PREFLIGHT_SH = join(root, "scripts", "preflight.sh");
const VERIFY_SH = join(root, "scripts", "verify-run.sh");
const GATE = join(root, "core", "hooks", "gate.py");
const NODE = process.execPath;

// SHIP_CHECK_TEST_NO_SH=1 runs the file the way Windows does: the port alone, nothing through a POSIX shell.
const HAS_SH = process.platform !== "win32" && !process.env.SHIP_CHECK_TEST_NO_SH && [SH, FDIFF_SH, PREFLIGHT_SH, VERIFY_SH].every((p) => existsSync(p))
  && spawnSync("sh", ["-c", "exit 0"], { stdio: "ignore" }).status === 0;
const python = ["python3", "python"].find((c) => { try { return spawnSync(c, ["--version"], { stdio: "ignore" }).status === 0; } catch { return false; } });

let failures = 0; let total = 0;
const check = (name, cond, detail = "") => {
  total++;
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

// A hermetic environment: our own HOME, no CLAUDE_CONFIG_DIR / CLAUDE_PROJECT_DIR of the caller's.
const tmps = [];
// The physical path, long names included: on Windows %TEMP% is often an 8.3 name (RUNNER~1) that git spells out.
const real = (p) => realpathSync.native(p);
const tmp = (prefix) => { const d = real(mkdtempSync(join(tmpdir(), prefix))); tmps.push(d); return d; };
const home = tmp("shipn-home-");
const ENV = { ...process.env, HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, ".gitconfig"), PYTHONDONTWRITEBYTECODE: "1" };
delete ENV.CLAUDE_CONFIG_DIR; delete ENV.CLAUDE_PROJECT_DIR; delete ENV.COHORTE_RUN_ID;
ENV.CLAUDE_CONFIG_DIR = join(home, ".claude");
writeFileSync(join(home, ".gitconfig"), "[user]\n\temail = t@t.t\n\tname = t\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n");

const git = (d, ...a) => execFileSync("git", a, { cwd: d, env: ENV, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" }).trim();
const W = (d, rel, body) => { mkdirSync(dirname(join(d, rel)), { recursive: true }); writeFileSync(join(d, rel), body); };
const J = (d, rel, obj) => W(d, rel, JSON.stringify(obj, null, 2));
const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } };
/** Run a snippet with the port's modules, in the hermetic environment. `m` is ship-check.cjs, `lib` the helpers. */
const evalIn = (d, body, ...args) => {
  const r = spawnSync(NODE, ["-e", `const m = require(${JSON.stringify(SHIP)}); const lib = require(${JSON.stringify(LIB)}); const args = process.argv.slice(1);\n${body}`, ...args], { cwd: d, env: ENV, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`evalIn failed (${r.status}): ${r.stderr}`);
  return r.stdout;
};
// The feature digest, asked of feature-diff.cjs in process — the way ship-check.cjs asks it. → JSON { status, stdout, stderr }
const featureDigest = (d, base, ...pathspec) => evalIn(d, `let stdout = '', stderr = '';
const status = require(${JSON.stringify(FDIFF)}).main(['--base', args[0], '--digest', ...(args.length > 1 ? ['--', ...args.slice(1)] : [])], { cwd: process.cwd(), out: (t) => { stdout += t; }, err: (t) => { stderr += t; } });
process.stdout.write(JSON.stringify({ status, stdout, stderr: stderr.replace(/\\n$/, '') }));`, base, ...pathspec);
const rollbackCheck = (d, specPath) => JSON.parse(evalIn(d, `process.stdout.write(JSON.stringify(require(${JSON.stringify(VERIFY)}).rollbackCheck(args[0])));`, specPath));
const treeDigest = (d) => evalIn(d, "process.stdout.write(String(lib.treeDigest(process.cwd())));");

const ID = "orders";
const BRANCH = `feature/${ID}`;
const PROFILE = { vcs: { host: "github", default_branch: "main", feature_branch_prefix: "feature/", patch_branch_prefix: "fix/" },
  commands: {}, verify: { enabled: true }, release_notes: { enabled: false } };
const SHIP_VERDICT = { id: ID, phase: "review", ts: "2026-12-07T10:00:00Z", verdict: "SHIP", findings: 1, blocking: 0, security: 0, deferred: 0,
  unreviewed: [], severity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 1 }, surfaces: {}, blocking_items: [], fingerprint: "" };

const specText = (fm = {}, dod = "- [x] orders are listed\n- [x] tests pass\n", extra = "") => {
  const front = { status: "in-review", ...fm };
  const lines = Object.entries(front).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${v}`);
  return `---\n${lines.join("\n")}\n---\n# Orders\n\n## Acceptance criteria / DoD\n\n${dod}\n${extra}`;
};
const spec = (d, fm, dod, extra) => W(d, `specs/${ID}.md`, specText(fm, dod, extra));
/** The green preflight stamp for the tree as it is: what preflight writes, `<epoch> <HEAD sha> <tree digest>`. */
const preflightStamp = (d) => W(d, ".claude/preflight.ok", `${Math.floor(Date.now() / 1000)} ${git(d, "rev-parse", "HEAD")} ${treeDigest(d)}\n`);

// A feature that passed review, preflight and readiness — every condition green. `under`: folders to nest the
// checkout in (a path with spaces and accents) · `files`: more feature files, written before the review digest.
function fixture({ profile = PROFILE, gateCfg = { default_branch: "main", preflight: { enabled: true } }, under = "", files = {} } = {}) {
  let d = tmp("shipn-");
  if (under) { d = join(d, under); mkdirSync(d, { recursive: true }); }
  git(d, "init", "-q"); W(d, "README.md", "x\n"); W(d, ".gitignore", ".claude/preflight.ok\n.claude/ship.ok\nspecs/reports/\n");
  git(d, "add", "-A"); git(d, "commit", "-qm", "init"); git(d, "branch", "-M", "main");
  git(d, "remote", "add", "origin", join(d, "..", "no-such-remote.git"));
  git(d, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(d, "checkout", "-qb", BRANCH);
  J(d, ".claude/pipeline.json", { pipeline: "cohorte" });
  if (profile) J(d, ".claude/profile.json", profile);
  if (gateCfg) J(d, ".claude/gate-config.json", gateCfg);
  W(d, "src/orders.js", "export const list = () => [];\n");          // the feature: untracked, as until ship
  for (const [rel, body] of Object.entries(files)) W(d, rel, body);
  const base = git(d, "rev-parse", "HEAD");
  const digest = JSON.parse(featureDigest(d, base)).stdout.trim();
  if (!/^[0-9a-f]{16}$/.test(digest)) throw new Error(`no review digest in the fixture: ${digest}`);
  spec(d, { reviewed_base: base, reviewed_digest: digest });
  J(d, `specs/reports/${ID}.verdict.json`, SHIP_VERDICT);
  J(d, `specs/reports/${ID}.readiness.json`, { id: ID, phase: "readiness", ts: "x", verdict: "READY", gaps: [], surfaces: ["backend"] });
  preflightStamp(d);
  return { d, base, digest };
}

// ── running the port, and the .sh beside it ──────────────────────────────────
const parity = { calls: 0, diffs: [] };
const stampOf = (d) => read(join(d, ".claude", "ship.ok"));
const setStamp = (d, text) => { if (text === null) rmSync(join(d, ".claude", "ship.ok"), { force: true }); else W(d, ".claude/ship.ok", text); };
// What differs on purpose: the file named in the usage line and in the freshness failure.
// (feature-diff.sh also loses the name of a base that is no commit — "base  is not a commit": the port says it.)
const norm = (s) => String(s).replace(/usage: ship-check\.(sh|cjs)/g, "usage: ship-check").replace(/feature-diff(\.sh)? could not recompute/g, "feature-diff could not recompute")
  .replace(/feature-diff: base \S* is not a commit/g, "feature-diff: base is not a commit");
const noEpoch = (s) => (s === null ? null : s.replace(/^\d+ /, "EPOCH "));

function runPort(cwd, args, script = SHIP) { return spawnSync(NODE, [script, ...args], { cwd, env: ENV, encoding: "utf8" }); }
/** The port on `args` in `cwd` — and first the .sh, on the same state, compared. `opts.top`: the checkout (for the stamp) when cwd is a subfolder. */
function ship(cwd, ...args) { return shipAt(cwd, cwd, args, true); }
function shipAt(cwd, top, args, compare) {
  let before; let shRun = null; let shStamp;
  if (HAS_SH && compare) {
    before = stampOf(top);
    shRun = spawnSync("sh", [SH, ...args], { cwd, env: ENV, encoding: "utf8" });
    shStamp = stampOf(top);
    setStamp(top, before);
  }
  const r = runPort(cwd, args);
  if (shRun) {
    parity.calls++;
    const why = [];
    if (r.status !== shRun.status) why.push(`exit ${r.status} / sh ${shRun.status}`);
    if (norm(r.stdout) !== norm(shRun.stdout)) why.push(`stdout ${JSON.stringify(r.stdout.slice(0, 600))} / sh ${JSON.stringify(shRun.stdout.slice(0, 600))}`);
    if (norm(r.stderr) !== norm(shRun.stderr)) why.push(`stderr ${JSON.stringify(r.stderr)} / sh ${JSON.stringify(shRun.stderr)}`);
    if (noEpoch(stampOf(top)) !== noEpoch(shStamp)) why.push(`stamp ${JSON.stringify(stampOf(top))} / sh ${JSON.stringify(shStamp)}`);
    if (why.length) parity.diffs.push(`[${args.join(" ")}] in ${cwd}: ${why.join(" · ")}`);
  }
  let json = null;
  if (args.includes("--json")) {
    try { json = JSON.parse(r.stdout); } catch { /* reported by the caller */ }
    // every --json output conforms to the published schema (schemas/ship-check.json)
    if (json) { const errs = validate(loadSchema("ship-check"), json); if (errs.length) check(`ship-check ${args.join(" ")} --json conforms to schemas/ship-check.json`, false, errs.slice(0, 4).join("; ")); }
  }
  return { status: r.status, out: r.stdout, err: r.stderr, json };
}
/** The port alone: a case where the .sh is wrong, or has nothing to compare with. */
const shipOnly = (cwd, ...args) => shipAt(cwd, cwd, args, false);
const shOnly = (cwd, ...args) => { const r = spawnSync("sh", [SH, ...args], { cwd, env: ENV, encoding: "utf8" }); let json = null; try { json = JSON.parse(r.stdout); } catch { /* text mode */ } return { status: r.status, out: r.stdout, err: r.stderr, json }; };
const statusOf = (r, name) => r.json && (r.json.checks.find((c) => c.name === name) || {}).status;
const detailOf = (r, name) => (r.json && (r.json.checks.find((c) => c.name === name) || {}).detail) || "";

// ── green ────────────────────────────────────────────────────────────────────
console.log("ship-check.cjs — every condition holds");
{
  const { d, base, digest } = fixture();
  if (HAS_SH) {
    const viaSh = execFileSync("sh", [FDIFF_SH, "--base", base, "--digest"], { cwd: d, env: ENV, encoding: "utf8" }).trim();
    check("the review digest of the fixture is the one feature-diff.sh computes", viaSh === digest, `${viaSh} / ${digest}`);
    const mine = read(join(d, ".claude", "preflight.ok")).trim().split(/\s+/)[2];
    const pf = spawnSync("sh", [PREFLIGHT_SH, `specs/reports/${ID}.preflight.txt`, "true"], { cwd: d, env: ENV, encoding: "utf8" });
    check("the preflight stamp of the fixture carries the digest preflight.sh stamps", pf.status === 0 && read(join(d, ".claude", "preflight.ok")).trim().split(/\s+/)[2] === mine, `${pf.status} ${pf.stderr}`);
  }
  // Known answers, so that the port is not only compared with itself where there is no .sh (Windows): what
  // feature-diff.sh --digest and preflight.sh print for exactly this fixture (file contents only; autocrlf is off).
  check("the review digest of the fixture is the known one (15c120471c86b9c1)", digest === "15c120471c86b9c1", digest);
  check("the tree digest of the fixture is the known one (6e8252c4…)", treeDigest(d) === "6e8252c49fd48a834e6691690bb4b88933068e2c", treeDigest(d));
  const indexBefore = createHash("sha256").update(readFileSync(join(d, ".git", "index"))).digest("hex");
  const r = ship(d, ID, "--json");
  check("exit 0", r.status === 0, `${r.status}: ${r.out}${r.err}`);
  check("--json carries schema cohorte.ship-check/1", r.json && r.json.schema === "cohorte.ship-check/1", r.out.slice(0, 200));
  check("ok: true, missing: []", r.json && r.json.ok === true && r.json.missing.length === 0, JSON.stringify(r.json && r.json.missing));
  for (const name of ["spec", "branch", "conflicts", "verdict", "stamp", "freshness", "readiness", "preflight", "rollback", "dod"])
    check(`check ${name} ⇒ pass`, statusOf(r, name) === "pass", JSON.stringify(r.json && r.json.checks.find((c) => c.name === name)));
  check("verify ⇒ skip (runtime gate not configured)", statusOf(r, "verify") === "skip");
  const raw = stampOf(d) || "";
  const stamp = raw.trim().split(/\s+/);
  check("it wrote .claude/ship.ok: <epoch> <id> <branch> <digest>", stamp.length === 4 && stamp[1] === ID && stamp[2] === BRANCH && /^[0-9a-f]{40}/.test(stamp[3]), stamp.join(" "));
  check("the stamp is one LF-ended line, and --json names its path and digest", /^[^\r\n]+\n$/.test(raw) && r.json && r.json.stamp && r.json.stamp.digest === stamp[3] && real(r.json.stamp.path) === real(join(d, ".claude", "ship.ok")), JSON.stringify(raw));
  check("the stamp digest is the preflight stamp's (same tree digest)", read(join(d, ".claude", "preflight.ok")).trim().split(/\s+/)[2] === stamp[3]);
  check("the checkout's own index is not touched", createHash("sha256").update(readFileSync(join(d, ".git", "index"))).digest("hex") === indexBefore && git(d, "diff", "--cached", "--name-only") === "");
  check("no temp file is left beside the stamp", readdirSync(join(d, ".claude")).every((n) => !n.endsWith(".tmp")), readdirSync(join(d, ".claude")).join(" "));
  const t = ship(d, ID);
  check("text mode: one line per check and `ship-check: OK`", t.status === 0 && /ship-check: OK/.test(t.out) && /✓ verdict/.test(t.out), t.out);
  const sub = shipAt(join(d, "src"), d, [ID], true);
  check("from a subfolder of the checkout ⇒ exit 0", sub.status === 0, sub.out + sub.err);
  const ns = fixture(); const n = ship(ns.d, ID, "--no-stamp");
  check("--no-stamp ⇒ exit 0, no stamp written", n.status === 0 && !existsSync(join(ns.d, ".claude", "ship.ok")), n.out);
  // the release note, written after the review, does not make the verdict stale
  const rn = fixture({ profile: { ...PROFILE, release_notes: { enabled: true, dir: ".changeset", filename: "<feature_id>.md" } } });
  W(rn.d, `.changeset/${ID}.md`, "---\n\"app\": minor\n---\nOrders.\n");
  const rr = ship(rn.d, ID, "--json");
  check("a release note written after the review ⇒ still fresh", rr.status === 0 && statusOf(rr, "freshness") === "pass" && /release note aside/.test(detailOf(rr, "preflight")), JSON.stringify(rr.json && rr.json.missing));
  const pa = fixture(); git(pa.d, "branch", "-m", `fix/${ID}`); spec(pa.d, { kind: "patch", reviewed_base: pa.base, reviewed_digest: pa.digest });
  check("kind: patch on fix/<id> ⇒ exit 0", ship(pa.d, ID).status === 0);
  const off = fixture({ gateCfg: { default_branch: "main", preflight: { enabled: false } } }); rmSync(join(off.d, ".claude", "preflight.ok"));
  const offr = ship(off.d, ID, "--json");
  check("preflight off in gate-config.json ⇒ preflight skipped, exit 0", offr.status === 0 && statusOf(offr, "preflight") === "skip", JSON.stringify(offr.json && offr.json.missing));
}

// ── red: one broken fact at a time ───────────────────────────────────────────
console.log("ship-check.cjs — a failing condition is named, exit 1");
{
  const red = [
    ["verdict REVISE", "verdict", (f) => J(f.d, `specs/reports/${ID}.verdict.json`, { ...SHIP_VERDICT, verdict: "REVISE", blocking: 1 })],
    ["an aborted review", "verdict", (f) => J(f.d, `specs/reports/${ID}.verdict.json`, { id: ID, phase: "review", ts: "x", aborted: "preflight", verdict: "BLOCK", blocking: null })],
    ["an unreviewed surface", "verdict", (f) => J(f.d, `specs/reports/${ID}.verdict.json`, { ...SHIP_VERDICT, unreviewed: ["web"] })],
    ["a MEDIUM left", "verdict", (f) => J(f.d, `specs/reports/${ID}.verdict.json`, { ...SHIP_VERDICT, severity: { ...SHIP_VERDICT.severity, MEDIUM: 1 } })],
    ["a HIGH left", "verdict", (f) => J(f.d, `specs/reports/${ID}.verdict.json`, { ...SHIP_VERDICT, severity: { ...SHIP_VERDICT.severity, HIGH: 2 } })],
    ["no severity block", "verdict", (f) => J(f.d, `specs/reports/${ID}.verdict.json`, { ...SHIP_VERDICT, severity: undefined })],
    ["the verdict of another feature", "verdict", (f) => J(f.d, `specs/reports/${ID}.verdict.json`, { ...SHIP_VERDICT, id: "other" })],
    ["verdict.json absent", "verdict", (f) => rmSync(join(f.d, "specs", "reports", `${ID}.verdict.json`))],
    ["verdict.json not JSON", "verdict", (f) => W(f.d, `specs/reports/${ID}.verdict.json`, "{ nope")],
    ["no reviewed_digest in the spec", "stamp", (f) => spec(f.d, { reviewed_base: f.base })],
    ["code edited after the review", "freshness", (f) => W(f.d, "src/orders.js", "export const list = () => [1];\n")],
    ["a new file after the review", "freshness", (f) => W(f.d, "src/extra.js", "x\n")],
    ["a reviewed_base that is no commit", "freshness", (f) => spec(f.d, { reviewed_base: "0".repeat(40), reviewed_digest: f.digest })],
    ["readiness NOT-READY", "readiness", (f) => J(f.d, `specs/reports/${ID}.readiness.json`, { id: ID, verdict: "NOT-READY", gaps: ["contract|x|y"] })],
    ["readiness absent", "readiness", (f) => rmSync(join(f.d, "specs", "reports", `${ID}.readiness.json`))],
    ["no preflight stamp", "preflight", (f) => rmSync(join(f.d, ".claude", "preflight.ok"))],
    ["a preflight stamp for other code", "preflight", (f) => W(f.d, ".claude/preflight.ok", `${Math.floor(Date.now() / 1000)} x ${"0".repeat(40)}\n`)],
    ["migrations: true with no ## Rollback", "rollback", (f) => spec(f.d, { reviewed_base: f.base, reviewed_digest: f.digest, migrations: "true" }, undefined, "## Rollback\n\n- **Revert:** …\n")],
    ["on the wrong branch", "branch", (f) => git(f.d, "branch", "-m", "feature/other")],
    ["on the default branch", "branch", (f) => { git(f.d, "checkout", "-q", "main"); }],
    ["a detached HEAD", "branch", (f) => git(f.d, "checkout", "-q", "--detach")],
    ["a patch spec on feature/<id>", "branch", (f) => spec(f.d, { kind: "patch", reviewed_base: f.base, reviewed_digest: f.digest })],
    ["the spec is merged", "spec", (f) => spec(f.d, { status: "merged", reviewed_base: f.base, reviewed_digest: f.digest })],
    ["no spec", "spec", (f) => rmSync(join(f.d, "specs", `${ID}.md`))],
    // COH-53: a follow-main merge that left conflict markers (an autostash pop) or a merge still in progress never ships
    ["conflict markers in a feature file", "conflicts", (f) => W(f.d, "src/orders.js", "<<<<<<< HEAD\nexport const list = () => [];\n=======\nexport const list = () => [1];\n>>>>>>> origin/main\n")],
    ["a merge still in progress", "conflicts", (f) => W(f.d, ".git/MERGE_HEAD", `${f.base}\n`)],
    ["a real merge conflict (unmerged file, MERGE_HEAD)", "conflicts", (f) => {
      git(f.d, "checkout", "-q", "main"); W(f.d, "README.md", "main side\n"); git(f.d, "commit", "-qam", "main moves"); git(f.d, "checkout", "-q", BRANCH);
      W(f.d, "README.md", "feature side\n"); git(f.d, "commit", "-qam", "feature edits");
      try { git(f.d, "merge", "main"); } catch { /* the conflict is the point */ }
    }],
    ["verify FAIL", "verify", (f) => { J(f.d, ".claude/profile.json", { ...PROFILE, commands: { smoke: "curl -sf http://x" } });
      J(f.d, `specs/reports/${ID}.verify.json`, { id: ID, verdict: "FAIL", digest: f.digest, checks: [{ name: "smoke", status: "FAIL" }] }); }],
  ];
  for (const [label, name, breakIt] of red) {
    const f = fixture();
    W(f.d, ".claude/ship.ok", `1 ${ID} ${BRANCH} ${"f".repeat(40)}\n`);         // a stale stamp from an earlier pass
    breakIt(f);
    const r = ship(f.d, ID, "--json");
    check(`${label} ⇒ exit 1, \`${name}\` fails and is named in missing[]`,
      r.status === 1 && statusOf(r, name) === "fail" && r.json.missing.some((m) => m.startsWith(`${name}:`)),
      `${r.status} ${JSON.stringify(r.json && r.json.checks.filter((c) => c.status !== "pass"))}${r.err}`);
    check(`${label} ⇒ no ship stamp left behind`, !existsSync(join(f.d, ".claude", "ship.ok")));
  }
  const many = fixture(); rmSync(join(many.d, "specs", "reports", `${ID}.verdict.json`)); rmSync(join(many.d, ".claude", "preflight.ok"));
  const m = ship(many.d, ID);
  check("text mode names every failing check", m.status === 1 && /FAIL — verdict, preflight/.test(m.out), m.out);
  // An unmerged file that holds NO marker (main deleted it, the feature edited it): only the index says so.
  const md = fixture();
  git(md.d, "checkout", "-q", "main"); git(md.d, "rm", "-q", "README.md"); git(md.d, "commit", "-qm", "main drops it"); git(md.d, "checkout", "-q", BRANCH);
  W(md.d, "README.md", "feature side\n"); git(md.d, "commit", "-qam", "feature edits it");
  try { git(md.d, "merge", "main"); } catch { /* the conflict is the point */ }
  check("…the fixture: README.md is unmerged and holds no marker", git(md.d, "diff", "--name-only", "--diff-filter=U") === "README.md" && read(join(md.d, "README.md")) === "feature side\n");
  const mdr = ship(md.d, ID, "--json");
  check("an unmerged file without a marker ⇒ conflicts fails, naming it", statusOf(mdr, "conflicts") === "fail" && /a merge is still in progress — conflict markers or unmerged files in README\.md:/.test(detailOf(mdr, "conflicts")), detailOf(mdr, "conflicts"));
  // The stamp cannot be written (here: a folder sits where the file goes): a failed check, said in words.
  const sw = fixture(); mkdirSync(join(sw.d, ".claude", "ship.ok"));
  const swr = shipOnly(sw.d, ID, "--json");
  check("a stamp that cannot be written ⇒ exit 1, `stamp-write` fails, ok: false, stamp: null — no stack trace",
    swr.status === 1 && statusOf(swr, "stamp-write") === "fail" && /could not be written/.test(detailOf(swr, "stamp-write")) && swr.json.ok === false && swr.json.stamp === null && swr.err === "", `${swr.status} ${swr.out}${swr.err}`);
  check("…and every other check had passed", swr.json && swr.json.missing.length === 1, JSON.stringify(swr.json && swr.json.missing));
}

// ── questions for the human: exit 3, then --confirmed ────────────────────────
console.log("ship-check.cjs — what only the human can waive");
{
  const verifyOn = { ...PROFILE, commands: { smoke: "curl -sf http://localhost:3000/health" } };
  const v = fixture({ profile: verifyOn });
  const r = ship(v.d, ID, "--json");
  check("runtime gate configured, no verify.json ⇒ exit 3, verify: confirm", r.status === 3 && statusOf(r, "verify") === "confirm", `${r.status} ${r.out}`);
  check("…and no stamp", !existsSync(join(v.d, ".claude", "ship.ok")));
  const txt = ship(v.d, ID);
  check("text mode: `ship-check: CONFIRM`, naming the flag to re-run with", txt.status === 3 && /ship-check: CONFIRM — ask the human about: verify; on a yes, re-run with --confirmed verify\n$/.test(txt.out), txt.out);
  const c = ship(v.d, ID, "--json", "--confirmed", "verify");
  check("--confirmed verify ⇒ exit 0 and a stamp", c.status === 0 && existsSync(join(v.d, ".claude", "ship.ok")), c.out);
  J(v.d, `specs/reports/${ID}.verify.json`, { id: ID, verdict: "PASS", digest: v.digest, checks: [] });
  check("verify PASS on the reviewed digest ⇒ exit 0 without --confirmed", ship(v.d, ID).status === 0);
  J(v.d, `specs/reports/${ID}.verify.json`, { id: ID, verdict: "PASS", digest: "0123456789abcdef", checks: [] });
  check("verify PASS on other code ⇒ exit 3", ship(v.d, ID).status === 3);
  J(v.d, `specs/reports/${ID}.verify.json`, { id: ID, verdict: "SKIPPED", checks: [] });
  check("verify SKIPPED ⇒ exit 3", ship(v.d, ID).status === 3);
  W(v.d, `specs/reports/${ID}.verify.json`, "{ nope");
  check("verify.json unreadable ⇒ exit 3", ship(v.d, ID).status === 3);
  J(v.d, `specs/reports/${ID}.verify.json`, { id: ID, verdict: "FAIL", digest: v.digest, checks: [{ name: "smoke", status: "FAIL" }] });
  check("verify FAIL ⇒ exit 1 even with --confirmed verify", ship(v.d, ID, "--confirmed=verify").status === 1);
  const dod = fixture(); spec(dod.d, { reviewed_base: dod.base, reviewed_digest: dod.digest }, "- [x] orders are listed\n- [ ] mobile layout · runtime\n");
  const dr = ship(dod.d, ID, "--json");
  check("an open DoD item ⇒ exit 3, dod: confirm, naming it", dr.status === 3 && statusOf(dr, "dod") === "confirm" && /mobile layout/.test(JSON.stringify(dr.json)), dr.out);
  check("--confirmed dod ⇒ exit 0", ship(dod.d, ID, "--confirmed", "dod").status === 0);
  check("--confirmed verify,dod (a list, with spaces) ⇒ exit 0", ship(dod.d, ID, "--confirmed", " verify , dod ").status === 0);
  // COH-43: a forward-only database (no commands.migrate_down) — the rollback DoD item is N/A, not an open item
  const fo = fixture(); spec(fo.d, { reviewed_base: fo.base, reviewed_digest: fo.digest }, "- [x] orders are listed\n- [ ] Migrations apply and roll back on the dev DB · runtime: rollback\n");
  const fr = ship(fo.d, ID, "--json");
  check("no commands.migrate_down ⇒ the rollback item is N/A (rollback-dod: skip), exit 0", fr.status === 0 && statusOf(fr, "rollback-dod") === "skip" && statusOf(fr, "dod") === "pass", fr.out);
  const bk = fixture({ profile: { ...PROFILE, commands: { ...(PROFILE.commands || {}), migrate_down: "npm run db:down" } } });
  spec(bk.d, { reviewed_base: bk.base, reviewed_digest: bk.digest }, "- [x] orders are listed\n- [ ] Migrations apply and roll back on the dev DB · runtime: rollback\n");
  check("…with a commands.migrate_down it stays an open item (exit 3)", ship(bk.d, ID).status === 3);
  const both = fixture(); J(both.d, `specs/reports/${ID}.verdict.json`, { ...SHIP_VERDICT, verdict: "REVISE" });
  spec(both.d, { reviewed_base: both.base, reviewed_digest: both.digest }, "- [ ] x\n");
  check("a failure and a question ⇒ exit 1 (the failure wins)", ship(both.d, ID, "--confirmed", "dod").status === 1);
  const np = fixture({ profile: null });
  const npr = ship(np.d, ID, "--json");
  check("no .claude/profile.json ⇒ still checked: verify skipped, the branch must name the id", npr.status === 0 && /no \.claude\/profile\.json/.test(detailOf(npr, "verify")), npr.out);
  const mig = fixture(); spec(mig.d, { reviewed_base: mig.base, reviewed_digest: mig.digest, migrations: "true" }, undefined, "## Rollback\n\n- **Revert:** `npm run db:down`\n");
  const migr = ship(mig.d, ID, "--json");
  check("migrations: true with a filled ## Rollback ⇒ rollback passes, saying how many lines", migr.status === 0 && detailOf(migr, "rollback") === "rollback: filled (1 line(s))", detailOf(migr, "rollback"));
}

// ── usage ────────────────────────────────────────────────────────────────────
console.log("ship-check.cjs — usage");
{
  const { d } = fixture();
  const none = ship(d);
  check("an id Windows cannot hold as a file name (nul, CON.x, aux, lpt1) ⇒ exit 2 on every OS, with the reason", ["nul", "CON.x", "aux", "lpt1"].every((bad) => { const r = shipOnly(d, bad); return r.status === 2 && r.err.startsWith(`ship-check: not a feature id: ${bad} — `) && /device name on Windows/.test(r.err); }) && shipOnly(d, "console").status !== 2);
  check("no id ⇒ exit 2, the usage line names ship-check.cjs", none.status === 2 && none.out === "" && none.err === "usage: ship-check.cjs <feature_id> [--json] [--confirmed verify,dod] [--no-stamp]\n", none.err);
  check("an unknown flag ⇒ exit 2", ship(d, ID, "--force").status === 2);
  check("--confirmed of something else ⇒ exit 2", ship(d, ID, "--confirmed", "verdict").status === 2);
  check("an id with a slash ⇒ exit 2", ship(d, "../x").status === 2);
  const last = ship(d, ID, "--confirmed");
  check("--confirmed as the last argument (no value) ⇒ exit 2, said in words, nothing checked", last.status === 2 && /^ship-check: --confirmed needs a list \(verify,dod\)\nusage: /.test(last.err) && last.out === "", last.err);
  check("--confirmed= (an empty value) ⇒ exit 2", ship(d, ID, "--confirmed=").status === 2);
  check("a second id ⇒ exit 2", /unexpected argument other/.test(ship(d, ID, "other").err));
  check("-h ⇒ the usage, exit 2", ship(d, "-h").status === 2);
  check("a usage error writes no stamp", !existsSync(join(d, ".claude", "ship.ok")));
  const out = tmp("shipn-nogit-");
  const og = ship(out, ID);
  check("outside a git checkout ⇒ exit 2", og.status === 2 && og.err === "ship-check: not inside a git work tree\n", og.err);
}

// ── what the port fixes, and what Windows changes ────────────────────────────
console.log("ship-check.cjs — bugs fixed in the port, CRLF and BOM, a path with spaces and accents");
{
  // A feature file whose NAME is not ASCII: git lists it quoted ("caf\303\251 …") unless asked with -z.
  const NAME = "src/café été.js";
  const MARKED = "<<<<<<< HEAD\nconst a = 1;\n=======\nconst a = 2;\n>>>>>>> origin/main\n";
  const f = fixture({ under: "ship é dir/repo ü", files: { [NAME]: "const a = 1;\n" } });
  const g = ship(f.d, ID, "--json");
  check("a checkout whose path holds spaces and accents, a feature file with an accented name ⇒ exit 0", g.status === 0, `${g.status} ${JSON.stringify(g.json && g.json.missing)}${g.err}`);
  W(f.d, NAME, MARKED);
  const untracked = shipOnly(f.d, ID, "--json");
  check("conflict markers in an untracked file with an accented name ⇒ conflicts fails, naming it", statusOf(untracked, "conflicts") === "fail" && detailOf(untracked, "conflicts").includes(NAME), detailOf(untracked, "conflicts"));
  // …and tracked, or staged and no longer unmerged: a C-quoted name read as a path is a file that does not exist.
  W(f.d, NAME, "const a = 1;\n"); git(f.d, "add", "-A", "--", "src"); git(f.d, "commit", "-qm", "feat: the feature, committed");
  W(f.d, NAME, MARKED);
  const tracked = shipOnly(f.d, ID, "--json");
  check("conflict markers in a TRACKED file with an accented name ⇒ conflicts fails, naming it",
    tracked.status === 1 && statusOf(tracked, "conflicts") === "fail" && detailOf(tracked, "conflicts").includes(NAME), detailOf(tracked, "conflicts"));
  if (HAS_SH) check("…so does the .sh, since the same fix reached it (audit ship-check-quoted-paths-skip-marker-scan)", statusOf(shOnly(f.d, ID, "--json"), "conflicts") === "fail");
  const st = fixture();
  W(st.d, "docs/résumé.md", MARKED); git(st.d, "add", "-A");
  const staged = shipOnly(st.d, ID, "--json");
  check("conflict markers in a STAGED file with an accented name (a merge resolved by `git add`) ⇒ conflicts fails, naming it", statusOf(staged, "conflicts") === "fail" && detailOf(staged, "conflicts").includes("docs/résumé.md"), detailOf(staged, "conflicts"));

  const cr = fixture();
  W(cr.d, "src/orders.js", "export const list = () => [];\r\n>>>>>>>\r\n");
  const crr = ship(cr.d, ID, "--json");
  check("a marker alone on a CRLF line ⇒ conflicts fails (as with the .sh)", statusOf(crr, "conflicts") === "fail", detailOf(crr, "conflicts"));
  const bm = fixture(); W(bm.d, "src/orders.js", "\uFEFF<<<<<<< HEAD\nx\n");
  check("a marker on the first line of a file saved with a BOM ⇒ conflicts fails", statusOf(shipOnly(bm.d, ID, "--json"), "conflicts") === "fail");
  if (process.platform !== "win32") {                                            // names NTFS refuses
    const odd = fixture(); const names = ["src/ lead.js", "src/q\"uote.js", "src/new\nline.js"];
    for (const nme of names) W(odd.d, nme, ">>>>>>> theirs\n");
    const oddr = shipOnly(odd.d, ID, "--json");
    check("markers in files whose names hold a leading space, a quote, a newline ⇒ each is scanned and named", names.every((nme) => detailOf(oddr, "conflicts").includes(nme)), detailOf(oddr, "conflicts"));
  }
  const notMarker = fixture(); W(notMarker.d, "src/notes.md", "<<<<<<<<< nine of them\n  >>>>>>> indented\n=======\n");
  check("a line that only looks like a marker (longer, indented, a `=======` rule) is not one", statusOf(ship(notMarker.d, ID, "--json"), "conflicts") === "pass");

  // Text written by a Windows editor: CRLF everywhere, a BOM in front.
  const w = fixture({ profile: { ...PROFILE, commands: { smoke: "curl -sf http://x" } } });
  const crlf = (s) => s.replace(/\n/g, "\r\n");
  W(w.d, `specs/${ID}.md`, crlf(specText({ reviewed_base: w.base, reviewed_digest: w.digest, migrations: "true" }, "- [x] orders are listed\n- [ ] mobile layout · runtime\n", "## Rollback\n\n- **Revert:** `npm run db:down`\n")));
  W(w.d, `specs/reports/${ID}.verdict.json`, crlf(JSON.stringify(SHIP_VERDICT, null, 2)));
  W(w.d, `specs/reports/${ID}.readiness.json`, crlf(JSON.stringify({ id: ID, verdict: "RESERVATIONS", gaps: ["a"] }, null, 2)));
  W(w.d, `specs/reports/${ID}.verify.json`, crlf(JSON.stringify({ id: ID, verdict: "PASS", digest: w.digest, checks: [] }, null, 2)));
  W(w.d, ".claude/preflight.ok", read(join(w.d, ".claude", "preflight.ok")).replace(/\n/g, "\r\n"));
  const wr = ship(w.d, ID, "--json");
  check("CRLF in the spec, the reports and the preflight stamp ⇒ read the same (exit 3: only the open DoD item)", wr.status === 3 && wr.json.missing.length === 1 && statusOf(wr, "dod") === "confirm"
    && statusOf(wr, "verify") === "pass" && detailOf(wr, "rollback") === "rollback: filled (1 line(s))" && detailOf(wr, "readiness") === "RESERVATIONS (1 reservation(s))", JSON.stringify(wr.json && wr.json.missing));
  check("…no \\r reaches the output", wr.out.indexOf("\r") === -1);
  const BOM = "\uFEFF";
  for (const rel of [`specs/${ID}.md`, `specs/reports/${ID}.verdict.json`, `specs/reports/${ID}.readiness.json`, `specs/reports/${ID}.verify.json`, ".claude/profile.json", ".claude/gate-config.json"])
    W(w.d, rel, BOM + read(join(w.d, rel)));
  const br = shipOnly(w.d, ID, "--json", "--confirmed", "dod");
  check("a BOM in front of the spec, the reports, the profile and the gate config ⇒ exit 0", br.status === 0, JSON.stringify(br.json && br.json.missing));

  // The digest is taken over the patch as BYTES: a file that is not valid UTF-8, a binary one, an accented name.
  const b = fixture({ files: { "src/latin1.txt": Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]), "src/blob.bin": Buffer.from([0, 1, 2, 255, 254, 0, 10, 13]), "src/naïve file.txt": "x\n" } });
  check("a feature with non-UTF-8 and binary files ⇒ exit 0", ship(b.d, ID).status === 0);
  if (HAS_SH) {
    const viaSh = (...ps) => { const r = spawnSync("sh", [FDIFF_SH, "--base", b.base, "--digest", ...(ps.length ? ["--", ...ps] : [])], { cwd: b.d, env: ENV, encoding: "utf8" }); return { status: r.status, stdout: r.stdout, stderr: r.stderr.trim() }; };
    const mine = (...ps) => { const r = JSON.parse(featureDigest(b.d, b.base, ...ps)); return { ...r, stderr: r.stderr.trim() }; };
    const same = (x, y) => x.status === y.status && x.stdout === y.stdout && x.stderr === y.stderr;
    check("the digest ship-check asks of feature-diff.cjs = feature-diff.sh --digest, byte for byte, on that tree", same(mine(), viaSh()) && /^[0-9a-f]{16}\n$/.test(mine().stdout), `${JSON.stringify(mine())} / ${JSON.stringify(viaSh())}`);
    check("…and with a pathspec that leaves a file out", same(mine(".", ":(exclude)src/blob.bin"), viaSh(".", ":(exclude)src/blob.bin")) && mine(".", ":(exclude)src/blob.bin").stdout !== mine().stdout);
    git(b.d, "add", "src/latin1.txt");                                           // something the human staged
    check("…and with a file staged in the real index", same(mine(), viaSh()));
    const bad = JSON.parse(featureDigest(b.d, "nope"));
    const badSh = spawnSync("sh", [FDIFF_SH, "--base", "nope", "--digest"], { cwd: b.d, env: ENV, encoding: "utf8" });
    check("…and a base that is no commit: exit 3 and the same message, which now names the base", bad.status === badSh.status && norm(bad.stderr) === norm(badSh.stderr.trim()) && bad.stdout === ""
      && bad.stderr === "feature-diff: base nope is not a commit in this repo", `${JSON.stringify(bad)} / ${badSh.status} ${badSh.stderr}`);
    const fresh = tmp("shipn-empty-"); git(fresh, "init", "-q"); W(fresh, "a.txt", "a\n"); git(fresh, "add", "-A"); git(fresh, "commit", "-qm", "one");
    rmSync(join(fresh, ".git", "index"));
    const noIdx = JSON.parse(featureDigest(fresh, "HEAD"));
    const noIdxSh = spawnSync("sh", [FDIFF_SH, "--base", "HEAD", "--digest"], { cwd: fresh, env: ENV, encoding: "utf8" });
    check("…and a checkout with no index file", noIdx.status === 0 && noIdx.stdout === noIdxSh.stdout, `${JSON.stringify(noIdx)} / ${noIdxSh.stdout}`);
  }

  // rollback-check, asked of verify-run.cjs in process (its exported rollbackCheck): the same answer as verify-run.sh.
  const rb = tmp("shipn-rb-");
  const specs = {
    "none.md": "# no front-matter\n\n## Rollback\n\nstep\n",
    "false.md": "---\nmigrations: false\n---\n## Rollback\n",
    "filled.md": "---\nstatus: x\nmigrations: true\n---\n# T\n\n## Rollback\n\n> a note\n<!-- a comment -->\n- **Revert:** `npm run db:down`\n* drop the column\n\n## Next\n\n- not counted\n",
    "stub.md": "---\nmigrations: true\n---\n## Rollback\n\n- **Revert:** …\n- **Data:** <how>\n- ...\n- none\n- `none`\n- **Label**\n   \n",
    "comment.md": "---\nmigrations: true # yes\n---\n## Rollback\n\n- step <!-- why -->\n- <!-- only a comment -->\n",
    "truely.md": "---\nmigrations: truely\n---\n## Rollback\n",
    "tab.md": "---\nmigrations:\ttrue\t\n---\n## Rollback   \n\n\tindented step\n",
    "after.md": "---\nstatus: x\n---\nmigrations: true\n## Rollback\n",
    "open.md": "---\nmigrations: true\n## Rollback\n\nstep\n",
    "sub.md": "---\nmigrations: true\n---\n## Rollback\n\n### a sub-heading counts\n",
    "other.md": "---\nmigrations: true\n---\n## Rollback plan\n\nstep\n",
    "empty.md": "",
    "crlf.md": "---\r\nmigrations: true\r\n---\r\n## Rollback\r\n\r\n- **Revert:** …\r\n- run the down migration\r\n",
  };
  const diffs = [];
  const answers = {};
  for (const [name, body] of Object.entries(specs)) {
    W(rb, name, body);
    answers[name] = rollbackCheck(rb, join(rb, name));
    if (!HAS_SH) continue;
    const s = spawnSync("sh", [VERIFY_SH, "rollback-check", join(rb, name)], { cwd: rb, env: ENV, encoding: "utf8" });
    const a = answers[name];
    if (a.status !== s.status || a.stdout !== s.stdout || a.stderr !== s.stderr) diffs.push(`${name}: ${JSON.stringify(a)} / sh ${s.status} ${JSON.stringify(s.stdout + s.stderr)}`);
  }
  check("rollback-check: filled, a stub, no migrations — each told apart", answers["filled.md"].stdout === "rollback: filled (2 line(s))\n" && answers["stub.md"].status === 1
    && answers["none.md"].stdout === "rollback: spec declares no migrations — nothing to check\n" && answers["crlf.md"].stdout === "rollback: filled (1 line(s))\n" && answers["truely.md"].status === 0,
  JSON.stringify(answers));
  if (HAS_SH) {
    const gone = rollbackCheck(rb, join(rb, "gone.md"));
    const goneSh = spawnSync("sh", [VERIFY_SH, "rollback-check", join(rb, "gone.md")], { cwd: rb, env: ENV, encoding: "utf8" });
    if (gone.status !== goneSh.status || gone.stderr !== goneSh.stderr) diffs.push(`gone.md: ${JSON.stringify(gone)} / sh ${goneSh.status} ${goneSh.stderr}`);
    check(`verify-run.cjs's rollbackCheck = verify-run.sh rollback-check on ${Object.keys(specs).length + 1} specs (exit code, stdout, stderr)`, diffs.length === 0, diffs.join("\n      "));
  }
}

// ── a linked worktree: the state that outlives it is read from the main checkout ─────
console.log("ship-check.cjs — from a linked worktree");
{
  const f = fixture({ profile: { ...PROFILE, commands: { smoke: "curl -sf http://x" } } });
  const wt = join(tmp("shipn-wt-"), "feature wt");
  git(f.d, "worktree", "add", "-q", "-b", "feature/second", wt);
  const base = git(wt, "rev-parse", "HEAD");
  W(wt, "src/second.js", "export const two = 2;\n");
  const digest = JSON.parse(featureDigest(wt, base)).stdout.trim();
  W(wt, "specs/second.md", `---\nstatus: in-review\nreviewed_base: ${base}\nreviewed_digest: ${digest}\n---\n# Second\n\n## DoD\n\n- [x] done\n`);
  J(wt, "specs/reports/second.verdict.json", { ...SHIP_VERDICT, id: "second" });
  J(wt, "specs/reports/second.readiness.json", { id: "second", verdict: "READY", gaps: [] });
  const noStamp = ship(wt, "second", "--json");
  check("the profile and the gate config come from the main checkout (verify is asked, the preflight stamp is checked)",
    noStamp.status === 1 && statusOf(noStamp, "verify") === "confirm" && statusOf(noStamp, "preflight") === "fail" && statusOf(noStamp, "branch") === "pass", JSON.stringify(noStamp.json && noStamp.json.missing));
  W(f.d, ".claude/preflight.ok", `${Math.floor(Date.now() / 1000)} ${base} ${treeDigest(wt)}\n`);
  const ok = ship(wt, "second", "--json", "--confirmed", "verify");
  check("a preflight stamp in the MAIN checkout for the worktree's tree ⇒ exit 0", ok.status === 0, JSON.stringify(ok.json && ok.json.missing));
  check("ship.ok is written in the worktree, not in the main checkout", existsSync(join(wt, ".claude", "ship.ok")) && !existsSync(join(f.d, ".claude", "ship.ok")));
  // Both checkouts have a profile and a gate config: the main checkout's win.
  J(wt, ".claude/profile.json", PROFILE);                                        // no smoke command: verify would be skipped
  const mainWins = ship(wt, "second", "--json");
  check("a profile.json in the worktree too ⇒ the main checkout's is the one read (verify is still asked)", mainWins.status === 3 && statusOf(mainWins, "verify") === "confirm", JSON.stringify(mainWins.json && mainWins.json.checks.find((c) => c.name === "verify")));
  J(f.d, ".claude/gate-config.json", { default_branch: "main", preflight: { enabled: false } });
  J(wt, ".claude/gate-config.json", { default_branch: "main", preflight: { enabled: true } });
  rmSync(join(f.d, ".claude", "preflight.ok"));
  const cfgMain = ship(wt, "second", "--json", "--confirmed", "verify");
  check("the gate config of the main checkout wins too (preflight off there ⇒ skipped, exit 0)", cfgMain.status === 0 && statusOf(cfgMain, "preflight") === "skip", JSON.stringify(cfgMain.json && cfgMain.json.missing));
  rmSync(join(f.d, ".claude", "gate-config.json"));
  const cfgWt = ship(wt, "second", "--json", "--confirmed", "verify");
  check("…and with none there, the worktree's is read (preflight on ⇒ the missing stamp fails)", cfgWt.status === 1 && statusOf(cfgWt, "preflight") === "fail", JSON.stringify(cfgWt.json && cfgWt.json.missing));
}

// ── in process, and installed ────────────────────────────────────────────────
console.log("ship-check.cjs — main(argv, io), the installed layout, the ports beside it");
{
  const f = fixture();
  const inProc = (d, argv, nowMs) => JSON.parse(evalIn(d, "let out = '', err = ''; const code = m.main(JSON.parse(args[0]), { cwd: process.cwd(), out: (s) => { out += s; }, err: (s) => { err += s; }, now: () => Number(args[1]) }); process.stdout.write(JSON.stringify({ code, out, err }));", JSON.stringify(argv), String(nowMs)));
  const a = inProc(f.d, [ID], 1_800_000_000_999);
  check("main(argv, io) returns the exit code and writes through io", a.code === 0 && /ship-check: OK — orders may ship \(stamp \.claude\/ship\.ok\)\n$/.test(a.out) && a.err === "", JSON.stringify(a));
  check("the stamp's epoch is io.now(), in whole seconds", (stampOf(f.d) || "").startsWith(`1800000000 ${ID} ${BRANCH} `), stampOf(f.d));
  const u = inProc(f.d, ["--nope"], 0);
  check("a usage error is returned (2), never process.exit()", u.code === 2 && u.out === "" && /^ship-check: unknown flag --nope\nusage: /.test(u.err), JSON.stringify(u));

  // <core>/pipeline/scripts/ under a package.json that says "type": "module": .cjs stays CommonJS.
  const core = tmp("shipn-core-");
  writeFileSync(join(core, "package.json"), '{ "type": "module" }\n');
  const dir = join(core, "cohorte core", "pipeline", "scripts"); mkdirSync(dir, { recursive: true });
  for (const n of ["ship-check.cjs", "feature-diff.cjs", "verify-run.cjs"]) cpSync(join(root, "scripts", n), join(dir, n));
  cpSync(join(root, "scripts", "lib"), join(dir, "lib"), { recursive: true });
  const installed = join(dir, "ship-check.cjs");
  const g = runPort(f.d, [ID, "--json"], installed);
  check("installed under a \"type\": \"module\" package, in a folder with a space, with the two ports it asks ⇒ exit 0", g.status === 0 && JSON.parse(g.stdout).ok === true, `${g.status} ${g.stderr}`);

  // ONE implementation each: the digest and the rollback check are asked of feature-diff.cjs and verify-run.cjs,
  // in process. Stand-ins beside the port record what they are asked and answer what the test tells them to.
  const stubDir = join(core, "stubs", "pipeline", "scripts"); mkdirSync(stubDir, { recursive: true });
  cpSync(SHIP, join(stubDir, "ship-check.cjs")); cpSync(join(root, "scripts", "lib"), join(stubDir, "lib"), { recursive: true });
  const stubbed = join(stubDir, "ship-check.cjs");
  const prelude = `'use strict';
const fs = require('fs'); const path = require('path');
const called = (name, argv, cwd) => { fs.appendFileSync(path.join(__dirname, 'calls.jsonl'), JSON.stringify({ name, argv, cwd, pid: process.pid }) + '\\n'); return JSON.parse(fs.readFileSync(path.join(__dirname, 'answers.json'), 'utf8'))[name]; };
`;
  writeFileSync(join(stubDir, "feature-diff.cjs"), `${prelude}module.exports = { main: (argv, io) => { const a = called('feature-diff', argv, io.cwd); io.out(a.stdout); io.err(a.stderr); return a.status; } };\n`);
  writeFileSync(join(stubDir, "verify-run.cjs"), `${prelude}module.exports = { rollbackCheck: (spec, io) => called('verify-run', ['rollback-check', spec], io.cwd) };\n`);
  const answers = (o) => { writeFileSync(join(stubDir, "answers.json"), JSON.stringify(o)); rmSync(join(stubDir, "calls.jsonl"), { force: true }); };
  const calls = () => (read(join(stubDir, "calls.jsonl")) || "").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const rn = fixture({ profile: { ...PROFILE, release_notes: { enabled: true, dir: "notes\\out", filename: "<feature_id>.md" } } });
  answers({ "feature-diff": { status: 0, stdout: `${rn.digest}\n`, stderr: "" }, "verify-run": { status: 0, stdout: "rollback: filled (7 line(s))\n", stderr: "" } });
  const s1 = JSON.parse(runPort(join(rn.d, "src"), [ID, "--json"], stubbed).stdout);
  const c1 = calls();
  const fdCall = c1.find((c) => c.name === "feature-diff"); const vrCall = c1.find((c) => c.name === "verify-run");
  check("feature-diff.cjs is asked: --base <reviewed_base> --digest -- . and the release note left out, at the top of the checkout",
    fdCall && JSON.stringify(fdCall.argv) === JSON.stringify(["--base", rn.base, "--digest", "--", ".", `:(exclude)notes/out/${ID}.md`]) && real(fdCall.cwd) === real(rn.d), JSON.stringify(fdCall));
  check("verify-run.cjs is asked: rollback-check <the spec>, and its last line is the detail",
    vrCall && vrCall.argv[0] === "rollback-check" && real(vrCall.argv[1]) === real(join(rn.d, "specs", `${ID}.md`)) && s1.checks.find((c) => c.name === "rollback").detail === "rollback: filled (7 line(s))", JSON.stringify(vrCall));
  check("…both in ship-check's own process: nothing is spawned, nothing goes through a shell", c1.length === 2 && fdCall.pid === vrCall.pid, JSON.stringify(c1));
  check("…exit 0 on their answers", s1.ok === true && s1.exit === 0, JSON.stringify(s1.missing));
  answers({ "feature-diff": { status: 3, stdout: "", stderr: "noise\nfeature-diff: base x is not a commit in this repo\n" }, "verify-run": { status: 1, stdout: "", stderr: "rollback: EMPTY — nothing\n" } });
  const s2 = JSON.parse(runPort(rn.d, [ID, "--json"], stubbed).stdout);
  check("feature-diff.cjs failing ⇒ freshness fails with its exit code and its last stderr line",
    s2.checks.find((c) => c.name === "freshness").detail === "feature-diff could not recompute the digest (exit 3): feature-diff: base x is not a commit in this repo", JSON.stringify(s2.checks.find((c) => c.name === "freshness")));
  check("verify-run.cjs answering 1 ⇒ rollback fails, quoting it", s2.exit === 1 && /\(rollback: EMPTY — nothing\)$/.test(s2.checks.find((c) => c.name === "rollback").detail));
  answers({ "feature-diff": { status: 0, stdout: "0000000000000000\n", stderr: "" }, "verify-run": { status: 0, stdout: "", stderr: "" } });
  const s3 = JSON.parse(runPort(rn.d, [ID, "--json"], stubbed).stdout);
  check("another digest ⇒ the verdict is stale; an empty rollback answer reads `ok`", /the code changed since the review \(digest 0000000000000000, reviewed /.test(s3.checks.find((c) => c.name === "freshness").detail) && s3.checks.find((c) => c.name === "rollback").detail === "ok");

  // No second implementation is left in ship-check.cjs, and no fallback: without the two files it does not guess.
  const src = read(SHIP);
  check("ship-check.cjs keeps no digest or rollback code of its own (no git diff, no sha256, no `## Rollback` parsing, no fallback export)",
    !/createHash|'diff', '--cached'|## Rollback\[|GIT_INDEX_FILE/.test(src) && JSON.parse(evalIn(f.d, "process.stdout.write(JSON.stringify(Object.keys(m)));")).join() === "main", Object.keys(src).length);
  const lone = join(core, "alone", "pipeline", "scripts"); mkdirSync(lone, { recursive: true });
  cpSync(SHIP, join(lone, "ship-check.cjs")); cpSync(join(root, "scripts", "lib"), join(lone, "lib"), { recursive: true });
  W(rn.d, ".claude/ship.ok", "1 orders feature/orders stale\n");
  const broken = runPort(rn.d, [ID, "--json"], join(lone, "ship-check.cjs"));
  const bj = JSON.parse(broken.stdout || "{}");
  const bd = (n) => ((bj.checks || []).find((c) => c.name === n) || {});
  check("an install without feature-diff.cjs / verify-run.cjs: freshness and rollback FAIL and say which file is missing — never a digest from somewhere else",
    broken.status === 1 && bd("freshness").status === "fail" && /feature-diff\.cjs is not beside ship-check\.cjs/.test(bd("freshness").detail) && bd("rollback").status === "fail" && /verify-run\.cjs is not beside/.test(bd("rollback").detail), `${broken.status} ${broken.stdout} ${broken.stderr}`);
  check("…and an older ship stamp does not survive it", stampOf(rn.d) === null, stampOf(rn.d));

  // The same bytes on every path: feature-diff.sh, feature-diff.cjs as a command, feature-diff.cjs in process
  // (ship-check), and what verify-run.cjs records in verify.json for ship-check to compare.
  const p = fixture({ files: { "src/latin1.txt": Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]), "src/blob.bin": Buffer.from([0, 1, 2, 255, 254, 0, 10, 13]), "src/naïve file.txt": "x\r\ny\r\n", "src/sub/deep.txt": "d\n" } });
  const asCommand = spawnSync(NODE, [FDIFF, "--base", p.base, "--digest"], { cwd: p.d, env: ENV, encoding: "utf8" });
  const inProcess = JSON.parse(featureDigest(p.d, p.base));
  const vr = spawnSync(NODE, [VERIFY, "run", ID, "--digest-base", p.base, "--check", `noop=${JSON.stringify(NODE)} -e 0`], { cwd: p.d, env: ENV, encoding: "utf8" });
  const recorded = JSON.parse(read(join(p.d, "specs", "reports", `${ID}.verify.json`)) || "{}");
  check("one digest, byte for byte: feature-diff.cjs as a command = in process (ship-check) = recorded by verify-run.cjs",
    asCommand.status === 0 && /^[0-9a-f]{16}\n$/.test(asCommand.stdout) && inProcess.stdout === asCommand.stdout && p.digest === asCommand.stdout.trim()
    && vr.status === 0 && recorded.digest === p.digest && recorded.digest_after === p.digest, `${asCommand.stdout}/${inProcess.stdout}/${recorded.digest} ${vr.status} ${vr.stderr}`);
  if (HAS_SH) {
    const viaSh = spawnSync("sh", [FDIFF_SH, "--base", p.base, "--digest"], { cwd: p.d, env: ENV, encoding: "utf8" });
    const vrSh = spawnSync("sh", [VERIFY_SH, "run", `${ID}-sh`, "--digest-base", p.base, "--check", "noop=true"], { cwd: p.d, env: ENV, encoding: "utf8" });
    const recSh = JSON.parse(read(join(p.d, "specs", "reports", `${ID}-sh.verify.json`)) || "{}");
    check("…= feature-diff.sh, and = what verify-run.sh records", viaSh.stdout === asCommand.stdout && recSh.digest === p.digest, `${viaSh.stdout} ${recSh.digest} ${vrSh.status}`);
  }
  J(p.d, ".claude/profile.json", { ...PROFILE, commands: { smoke: "node smoke.js" } });
  const withVerify = shipOnly(p.d, ID, "--json");
  check("ship-check accepts that verify.json as a PASS on the reviewed code (verify: pass, freshness: pass)", statusOf(withVerify, "verify") === "pass" && statusOf(withVerify, "freshness") === "pass" && detailOf(withVerify, "verify") === "PASS on the reviewed code", JSON.stringify(withVerify.json && withVerify.json.checks));
}

// ── the gate: a feature branch is pushed only once ship-check passed on its code ─────
console.log("gate.py — git push / gh pr create of a branch with a spec needs ship-check (the stamp the port writes)");
if (!python) console.log("  - skipped: no python on PATH for the gate");
else {
  const hook = (d, command, extra = {}) => {
    const r = spawnSync(python, ["-B", GATE], { cwd: d, encoding: "utf8", env: { ...ENV, CLAUDE_PROJECT_DIR: d },
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: d, ...extra }) });
    const raw = (r.stdout || "").trim();
    if (!raw) return { decision: "allow", reason: "" };
    const o = JSON.parse(raw).hookSpecificOutput;
    return { decision: o.permissionDecision, reason: o.permissionDecisionReason };
  };
  const is = (label, d, command, want, extra) => {
    const r = hook(d, command, extra);
    check(`${label}: ${command} ⇒ ${want}`, r.decision === want, `${r.decision}: ${r.reason}`);
    return r;
  };
  const f = fixture();
  const commitAll = (d, msg = "feat: orders") => { git(d, "add", "-A"); git(d, "commit", "-qm", msg); };

  let r = is("no ship-check yet", f.d, `git push -u origin ${BRANCH}`, "ask");
  check("…the reason names ship-check and the spec", /ship-check has not passed/.test(r.reason) && /ship-check\.(sh|cjs) orders/.test(r.reason), r.reason);
  is("no ship-check yet, unattended", f.d, `git push -u origin ${BRANCH}`, "deny", { permission_mode: "bypassPermissions" });
  is("no ship-check yet", f.d, `gh pr create --base main --head ${BRANCH} --fill`, "ask");
  check("ship-check passes", ship(f.d, ID).status === 0);
  is("passed, nothing committed yet", f.d, `git push -u origin ${BRANCH}`, "ask");   // the branch tip is not the checked tree
  spec(f.d, { status: "shipped", reviewed_base: f.base, reviewed_digest: f.digest });    // /cohorte-ship §2: specs/ is not code
  commitAll(f.d);
  for (const cmd of [`git push -u origin ${BRANCH}`, "git push", "git push origin HEAD", `git push origin ${BRANCH}:${BRANCH}`,
    `gh pr create --base main --head ${BRANCH} --fill`, "gh pr create --fill"])
    is("passed and committed", f.d, cmd, "allow");
  is("passed and committed, unattended", f.d, `git push -u origin ${BRANCH}`, "allow", { permission_mode: "bypassPermissions" });
  W(f.d, "src/orders.js", "export const list = () => [2];\n"); commitAll(f.d, "late edit");
  r = is("edited and committed after the check", f.d, `git push -u origin ${BRANCH}`, "ask");
  check("…the reason says the code is not the code that passed", /not the code ship-check passed/.test(r.reason), r.reason);
  is("edited after the check, unattended", f.d, "git push", "deny", { permission_mode: "bypassPermissions" });
  is("a dry run", f.d, `git push --dry-run origin ${BRANCH}`, "allow");
  is("a branch with no spec", f.d, "git push -u origin feature/nothing-here", "allow");
  is("pushing a tag", f.d, "git push origin tag v1.0.0", "allow");

  const g = fixture(); spec(g.d, { status: "draft" });
  is("a draft spec (nothing frozen yet)", g.d, `git push -u origin ${BRANCH}`, "allow");
  spec(g.d, { status: "merged" });
  is("a merged spec", g.d, `git push -u origin ${BRANCH}`, "allow");
  const h = fixture({ gateCfg: { default_branch: "main", ship_check: false } });
  is("ship_check: false in gate-config.json", h.d, `git push -u origin ${BRANCH}`, "allow");
  const k = fixture();
  for (const cmd of [`echo 1 ${ID} ${BRANCH} x > .claude/ship.ok`, "cp /dev/null .claude/ship.ok", "rm .claude/ship.ok"])
    is("the stamp is self-protected", k.d, cmd, "deny");
  const forged = fixture(); W(forged.d, ".claude/ship.ok", `1 ${ID} ${BRANCH} ${"a".repeat(40)}\n`); commitAll(forged.d);
  is("a hand-written stamp with a made-up digest", forged.d, `git push -u origin ${BRANCH}`, "ask");
  const wrongId = fixture(); ship(wrongId.d, ID); commitAll(wrongId.d);
  W(wrongId.d, ".claude/ship.ok", readFileSync(join(wrongId.d, ".claude", "ship.ok"), "utf8").replace(` ${ID} `, " other "));
  is("a stamp for another feature", wrongId.d, `git push -u origin ${BRANCH}`, "ask");
  // the port's stamp after a real commit, in a checkout whose path has spaces and accents
  const sp = fixture({ under: "ship é dir/repo ü" });
  check("ship-check passes in a path with spaces and accents", ship(sp.d, ID).status === 0);
  commitAll(sp.d);
  is("…its stamp is the one the gate recomputes for the commit", sp.d, `git push -u origin ${BRANCH}`, "allow");
}

// ── side by side with the .sh ────────────────────────────────────────────────
console.log("ship-check.cjs — side by side with ship-check.sh");
if (HAS_SH) check(`parity with ship-check.sh: same exit code, stdout, stderr and stamp on ${parity.calls} calls`, parity.calls > 0 && parity.diffs.length === 0, `\n      ${parity.diffs.join("\n      ")}`);
else console.log("  - parity with ship-check.sh skipped (no POSIX sh, or the .sh is gone)");

for (const d of tmps) { try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* best effort */ } }
console.log("");
if (failures) { console.error(`test-ship-check-node: ${failures} of ${total} check(s) failed`); process.exit(1); }
console.log(`test-ship-check-node: all ${total} checks passed`);
