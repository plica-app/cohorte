#!/usr/bin/env node
// Tests for scripts/ship-check.sh — /cohorte-ship's conditions, checked from files — and for the gate
// check that rests on its stamp (a `git push` / `gh pr create` of a branch with a spec).
//
// Every case builds a throwaway repo (os.tmpdir()) with a feature that passed review: spec with its
// review stamp, verdict.json, readiness.json, a green preflight stamp. Then one fact is broken at a
// time. Nothing is ever pushed: the gate is asked in hook mode (a payload on stdin), git never runs it.
//
//   node scripts/test-ship-check.mjs

import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadSchema, validate } from "./ci/json-schema-lite.mjs";
import { createRequire } from "node:module";
const yaml = createRequire(import.meta.url)("../lib/yaml.js");

const root = fileURLToPath(new URL("..", import.meta.url));
const SHIP = join(root, "scripts", "ship-check.sh");
const FDIFF = join(root, "scripts", "feature-diff.sh");
const PREFLIGHT = join(root, "scripts", "preflight.sh");
const GATE = join(root, "core", "hooks", "gate.py");

if (process.platform === "win32") { console.log("test-ship-check: skipped on Windows (POSIX shell)"); process.exit(0); }
const python = ["python3", "python"].find((c) => { try { return spawnSync(c, ["--version"], { stdio: "ignore" }).status === 0; } catch { return false; } });

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

// A hermetic environment: our own HOME, no CLAUDE_CONFIG_DIR / CLAUDE_PROJECT_DIR of the caller's.
const tmps = [];
const home = realpathSync(mkdtempSync(join(tmpdir(), "ship-home-"))); tmps.push(home);
const ENV = { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1", PYTHONDONTWRITEBYTECODE: "1" };
delete ENV.CLAUDE_CONFIG_DIR; delete ENV.CLAUDE_PROJECT_DIR; delete ENV.COHORTE_RUN_ID;
ENV.CLAUDE_CONFIG_DIR = join(home, ".claude");
writeFileSync(join(home, ".gitconfig"), "[user]\n\temail = t@t.t\n\tname = t\n[commit]\n\tgpgsign = false\n[init]\n\tdefaultBranch = main\n");

const git = (d, ...a) => execFileSync("git", a, { cwd: d, env: ENV, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" }).trim();
const W = (d, rel, body) => { mkdirSync(join(d, rel, ".."), { recursive: true }); writeFileSync(join(d, rel), body); };
const J = (d, rel, obj) => W(d, rel, JSON.stringify(obj, null, 2));

const ID = "orders";
const BRANCH = `feature/${ID}`;
const PROFILE = { vcs: { host: "github", default_branch: "main", feature_branch_prefix: "feature/", patch_branch_prefix: "fix/" },
  commands: {}, verify: { enabled: true }, release_notes: { enabled: false } };
const SHIP_VERDICT = { id: ID, phase: "review", ts: "2026-12-07T10:00:00Z", verdict: "SHIP", findings: 1, blocking: 0, security: 0, deferred: 0,
  unreviewed: [], severity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 1 }, surfaces: {}, blocking_items: [], fingerprint: "" };

function spec(d, fm = {}, dod = "- [x] orders are listed\n- [x] tests pass\n", extra = "") {
  const front = { status: "in-review", ...fm };
  const lines = Object.entries(front).filter(([, v]) => v !== undefined).map(([k, v]) => `${k}: ${v}`);
  W(d, `specs/${ID}.md`, `---\n${lines.join("\n")}\n---\n# Orders\n\n## Acceptance criteria / DoD\n\n${dod}\n${extra}`);
}

// A feature that passed review, preflight and readiness — every condition green.
function fixture({ profile = PROFILE, gateCfg = { default_branch: "main", preflight: { enabled: true } } } = {}) {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "ship-"))); tmps.push(d);
  git(d, "init", "-q"); W(d, "README.md", "x\n"); W(d, ".gitignore", ".claude/preflight.ok\n.claude/ship.ok\nspecs/reports/\n");
  git(d, "add", "-A"); git(d, "commit", "-qm", "init"); git(d, "branch", "-M", "main");
  git(d, "remote", "add", "origin", join(d, "..", "no-such-remote.git"));
  git(d, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(d, "checkout", "-qb", BRANCH);
  J(d, ".claude/pipeline.json", { pipeline: "cohorte" });
  if (profile) J(d, ".claude/profile.json", profile);
  if (gateCfg) J(d, ".claude/gate-config.json", gateCfg);
  W(d, "src/orders.js", "export const list = () => [];\n");          // the feature: untracked, as until ship
  const base = git(d, "rev-parse", "HEAD");
  const digest = execFileSync("sh", [FDIFF, "--base", base, "--digest"], { cwd: d, env: ENV, encoding: "utf8" }).trim();
  spec(d, { reviewed_base: base, reviewed_digest: digest });
  J(d, `specs/reports/${ID}.verdict.json`, SHIP_VERDICT);
  J(d, `specs/reports/${ID}.readiness.json`, { id: ID, phase: "readiness", ts: "x", verdict: "READY", gaps: [], surfaces: ["backend"] });
  const pf = spawnSync("sh", [PREFLIGHT, `specs/reports/${ID}.preflight.txt`, "true"], { cwd: d, env: ENV, encoding: "utf8" });
  if (pf.status !== 0) throw new Error(`preflight.sh failed in the fixture: ${pf.stderr}`);
  return { d, base, digest };
}

function ship(d, ...args) {
  const r = spawnSync("sh", [SHIP, ...args], { cwd: d, env: ENV, encoding: "utf8" });
  let json = null;
  if (args.includes("--json")) {
    try { json = JSON.parse(r.stdout); } catch { /* reported by the caller */ }
    // every --json output conforms to the published schema (schemas/ship-check.json)
    if (json) { const errs = validate(loadSchema("ship-check"), json); if (errs.length) check(`ship-check ${args.join(" ")} --json conforms to schemas/ship-check.json`, false, errs.slice(0, 4).join("; ")); }
  }
  return { status: r.status, out: r.stdout, err: r.stderr, json };
}
const statusOf = (r, name) => r.json && (r.json.checks.find((c) => c.name === name) || {}).status;

// ── green ────────────────────────────────────────────────────────────────────
console.log("ship-check.sh — every condition holds");
{
  const { d } = fixture();
  const r = ship(d, ID, "--json");
  check("exit 0", r.status === 0, `${r.status}: ${r.out}${r.err}`);
  check("--json carries schema cohorte.ship-check/1", r.json && r.json.schema === "cohorte.ship-check/1", r.out.slice(0, 200));
  check("ok: true, missing: []", r.json && r.json.ok === true && r.json.missing.length === 0, JSON.stringify(r.json && r.json.missing));
  for (const name of ["spec", "branch", "conflicts", "verdict", "stamp", "freshness", "readiness", "preflight", "rollback", "dod"])
    check(`check ${name} ⇒ pass`, statusOf(r, name) === "pass", JSON.stringify(r.json && r.json.checks.find((c) => c.name === name)));
  check("verify ⇒ skip (runtime gate not configured)", statusOf(r, "verify") === "skip");
  const stamp = existsSync(join(d, ".claude", "ship.ok")) ? readFileSync(join(d, ".claude", "ship.ok"), "utf8").trim().split(/\s+/) : [];
  check("it wrote .claude/ship.ok: <epoch> <id> <branch> <digest>", stamp.length === 4 && stamp[1] === ID && stamp[2] === BRANCH && /^[0-9a-f]{40}/.test(stamp[3]), stamp.join(" "));
  check("the stamp digest is the preflight stamp's (same tree digest)",
    readFileSync(join(d, ".claude", "preflight.ok"), "utf8").trim().split(/\s+/)[2] === stamp[3]);
  const t = ship(d, ID);
  check("text mode: one line per check and `ship-check: OK`", t.status === 0 && /ship-check: OK/.test(t.out) && /✓ verdict/.test(t.out), t.out);
  const sub = spawnSync("sh", [SHIP, ID], { cwd: join(d, "src"), env: ENV, encoding: "utf8" });
  check("from a subfolder of the checkout ⇒ exit 0", sub.status === 0, sub.stdout + sub.stderr);
  const ns = fixture(); const n = ship(ns.d, ID, "--no-stamp");
  check("--no-stamp ⇒ exit 0, no stamp written", n.status === 0 && !existsSync(join(ns.d, ".claude", "ship.ok")), n.out);
  // the release note, written after the review, does not make the verdict stale
  const rn = fixture({ profile: { ...PROFILE, release_notes: { enabled: true, dir: ".changeset", filename: "<feature_id>.md" } } });
  W(rn.d, `.changeset/${ID}.md`, "---\n\"app\": minor\n---\nOrders.\n");
  const rr = ship(rn.d, ID, "--json");
  check("a release note written after the review ⇒ still fresh", rr.status === 0 && statusOf(rr, "freshness") === "pass", JSON.stringify(rr.json && rr.json.missing));
  const pa = fixture(); git(pa.d, "branch", "-m", `fix/${ID}`); spec(pa.d, { kind: "patch", reviewed_base: pa.base, reviewed_digest: pa.digest });
  check("kind: patch on fix/<id> ⇒ exit 0", ship(pa.d, ID).status === 0);
  const off = fixture({ gateCfg: { default_branch: "main", preflight: { enabled: false } } }); rmSync(join(off.d, ".claude", "preflight.ok"));
  const offr = ship(off.d, ID, "--json");
  check("preflight off in gate-config.json ⇒ preflight skipped, exit 0", offr.status === 0 && statusOf(offr, "preflight") === "skip", JSON.stringify(offr.json && offr.json.missing));
}

// ── red: one broken fact at a time ───────────────────────────────────────────
console.log("ship-check.sh — a failing condition is named, exit 1");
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
    // audit ship-check-quoted-paths-skip-marker-scan: git C-quotes such a name unless asked not to — staged (no longer unmerged) or untracked
    ["conflict markers in a staged file with a non-ASCII name", "conflicts", (f) => { W(f.d, "docs/résumé.md", "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> origin/main\n"); git(f.d, "add", "-A"); }],
    ["conflict markers in an untracked file with a quote and a space in its name", "conflicts", (f) => W(f.d, 'src/my "orders".js', "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> origin/main\n")],
    ["a merge still in progress", "conflicts", (f) => W(f.d, ".git/MERGE_HEAD", `${f.base}\n`)],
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
}

// ── questions for the human: exit 3, then --confirmed ────────────────────────
console.log("ship-check.sh — what only the human can waive");
{
  const verifyOn = { ...PROFILE, commands: { smoke: "curl -sf http://localhost:3000/health" } };
  const v = fixture({ profile: verifyOn });
  const r = ship(v.d, ID, "--json");
  check("runtime gate configured, no verify.json ⇒ exit 3, verify: confirm", r.status === 3 && statusOf(r, "verify") === "confirm", `${r.status} ${r.out}`);
  check("…and no stamp", !existsSync(join(v.d, ".claude", "ship.ok")));
  const c = ship(v.d, ID, "--json", "--confirmed", "verify");
  check("--confirmed verify ⇒ exit 0 and a stamp", c.status === 0 && existsSync(join(v.d, ".claude", "ship.ok")), c.out);
  J(v.d, `specs/reports/${ID}.verify.json`, { id: ID, verdict: "PASS", digest: v.digest, checks: [] });
  check("verify PASS on the reviewed digest ⇒ exit 0 without --confirmed", ship(v.d, ID).status === 0);
  J(v.d, `specs/reports/${ID}.verify.json`, { id: ID, verdict: "PASS", digest: "0123456789abcdef", checks: [] });
  check("verify PASS on other code ⇒ exit 3", ship(v.d, ID).status === 3);
  J(v.d, `specs/reports/${ID}.verify.json`, { id: ID, verdict: "SKIPPED", checks: [] });
  check("verify SKIPPED ⇒ exit 3", ship(v.d, ID).status === 3);
  J(v.d, `specs/reports/${ID}.verify.json`, { id: ID, verdict: "FAIL", digest: v.digest, checks: [{ name: "smoke", status: "FAIL" }] });
  check("verify FAIL ⇒ exit 1 even with --confirmed verify", ship(v.d, ID, "--confirmed=verify").status === 1);
  const dod = fixture(); spec(dod.d, { reviewed_base: dod.base, reviewed_digest: dod.digest }, "- [x] orders are listed\n- [ ] mobile layout · runtime\n");
  const dr = ship(dod.d, ID, "--json");
  check("an open DoD item ⇒ exit 3, dod: confirm, naming it", dr.status === 3 && statusOf(dr, "dod") === "confirm" && /mobile layout/.test(JSON.stringify(dr.json)), dr.out);
  check("--confirmed dod ⇒ exit 0", ship(dod.d, ID, "--confirmed", "dod").status === 0);
  // COH-43: a forward-only database (no commands.migrate_down) — the rollback DoD item is N/A, not an open item
  const fo = fixture(); spec(fo.d, { reviewed_base: fo.base, reviewed_digest: fo.digest }, "- [x] orders are listed\n- [ ] Migrations apply and roll back on the dev DB · runtime: rollback\n");
  const fr = ship(fo.d, ID, "--json");
  check("no commands.migrate_down ⇒ the rollback item is N/A (rollback-dod: skip), exit 0", fr.status === 0 && statusOf(fr, "rollback-dod") === "skip" && statusOf(fr, "dod") === "pass", fr.out);
  const bk = fixture({ profile: { ...PROFILE, commands: { ...(PROFILE.commands || {}), migrate_down: "npm run db:down" } } });
  spec(bk.d, { reviewed_base: bk.base, reviewed_digest: bk.digest }, "- [x] orders are listed\n- [ ] Migrations apply and roll back on the dev DB · runtime: rollback\n");
  check("…with a commands.migrate_down it stays an open item (exit 3)", ship(bk.d, ID).status === 3);
  // a criterion nothing can prove before the PR: no question, named, and never a cover for another open item
  const lt = fixture(); spec(lt.d, { reviewed_base: lt.base, reviewed_digest: lt.digest }, "- [x] orders are listed\n- [ ] the DNS answers on the new domain · post-merge\n- [ ] the Windows job is green · pr-checks\n");
  const lr = ship(lt.d, ID, "--json");
  check("· post-merge / · pr-checks items ⇒ exit 0, later-dod: skip naming them", lr.status === 0 && statusOf(lr, "later-dod") === "skip" && statusOf(lr, "dod") === "pass" && /DNS answers/.test(JSON.stringify(lr.json)), lr.out);
  spec(lt.d, { reviewed_base: lt.base, reviewed_digest: lt.digest }, "- [ ] orders are listed\n- [ ] the DNS answers · post-merge\n");
  const lo = ship(lt.d, ID, "--json");
  check("…another open item is still asked about, alone", lo.status === 3 && /1 open DoD item\(s\): orders are listed/.test(JSON.stringify(lo.json)), lo.out);
  const both = fixture(); J(both.d, `specs/reports/${ID}.verdict.json`, { ...SHIP_VERDICT, verdict: "REVISE" });
  spec(both.d, { reviewed_base: both.base, reviewed_digest: both.digest }, "- [ ] x\n");
  check("a failure and a question ⇒ exit 1 (the failure wins)", ship(both.d, ID, "--confirmed", "dod").status === 1);
}

// ── usage ────────────────────────────────────────────────────────────────────
console.log("ship-check.sh — usage");
{
  const { d } = fixture();
  check("no id ⇒ exit 2", ship(d).status === 2);
  check("an unknown flag ⇒ exit 2", ship(d, ID, "--force").status === 2);
  check("--confirmed of something else ⇒ exit 2", ship(d, ID, "--confirmed", "verdict").status === 2);
  check("an id with a slash ⇒ exit 2", ship(d, "../x").status === 2);
  const out = realpathSync(mkdtempSync(join(tmpdir(), "ship-nogit-"))); tmps.push(out);
  check("outside a git checkout ⇒ exit 2", ship(out, ID).status === 2);
}

// ── the gate: a feature branch is pushed only once ship-check passed on its code ─────
console.log("gate.py — git push / gh pr create of a branch with a spec needs ship-check");
if (!python) check("python found for the gate", false, "no python3 on PATH");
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
  check("…the reason names ship-check.sh and the spec", /ship-check has not passed/.test(r.reason) && /ship-check\.sh orders/.test(r.reason), r.reason);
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
}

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
  check("gitleaks: the whole secret-scan line, on this checkout's feature-diff.sh and `main`",
    gl.startsWith(`P=specs/reports/security-scan.patch; "${FDIFF}" --default main --patch > "$P" || exit 2; grep '^+' "$P" > "$P.added"; gitleaks stdin `) && gl.endsWith(` < "$P.added" && rm -f "$P" "$P.added"`), gl);
  check("trufflehog: the same line with the trufflehog command in place of gitleaks",
    th.includes(`|| exit 2; grep '^+' "$P" > "$P.added"; trufflehog stdin --fail `) && !th.includes("gitleaks") && th.endsWith(` < "$P.added" && rm -f "$P" "$P.added"`), th);
  const edited = recipes(table.replace("npm audit --omit=dev --audit-level=high", "npm audit --omit=dev --audit-level=EDITED").replace("gitleaks stdin --redact", "gitleaks stdin --EDITED"));
  check("an edit to the table reaches the commands the check runs", line(edited, "npm").endsWith("--audit-level=EDITED") && line(edited, "gitleaks").includes("gitleaks stdin --EDITED "), edited.stdout);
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
    "scripts/ship-check.sh", "scripts/new-feature.sh.template", "scripts/metrics/collect.mjs", "scripts/metrics/prices.json"];
  const listed = (extra, drop = []) => { W(d, "files.txt", [...good.filter((f) => !drop.includes(f)), ...extra].join("\n") + "\n"); return pkgCheck("--list", join(d, "files.txt")); };
  check("a list of only what ships ⇒ exit 0", listed([]).status === 0);
  for (const [label, file] of [["a builder", "scripts/build-engine.mjs"], ["a script nobody listed yet", "scripts/release-notes.mjs"], ["a test suite", "scripts/test-lib.mjs"],
    ["a CI script", "scripts/ci/llm-e2e.sh"], ["the demo", "scripts/demo/run.sh"], ["this repo's rendered isolation script", "scripts/new-feature.sh"],
    ["the engine's sources", "engine/src/flow.ts"], ["the gate's modules", "core/hooks/gate/rules.py"], ["Python bytecode", "core/hooks/__pycache__/gate.cpython-313.pyc"]]) {
    const r = listed([file]);
    check(`${label} in the tarball ⇒ exit 1, named`, r.status === 1 && r.stdout.includes(file), `${r.status} ${r.stdout}`);
  }
  const noEngine = listed([], ["engine/dist/tui.mjs"]);
  check("the built engine missing ⇒ exit 1", noEngine.status === 1 && /lacks engine\/dist\/tui\.mjs/.test(noEngine.stdout), noEngine.stdout);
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
if (failures) { console.error(`test-ship-check: ${failures} failure(s)`); process.exit(1); }
console.log("test-ship-check: OK");
