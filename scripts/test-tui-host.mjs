#!/usr/bin/env node
// What the screen says of an open PR, against what cohorte would do of it: the host of the TUI (bin/tui.js) and the flow
// engine side by side on one feature, a real git worktree and the stand-in `gh`. Each time, what `o` promises is read
// first, then the engine takes its own look (flow.checkPR): the two must agree.
//
//   node scripts/test-tui-host.mjs        (needs engine/dist: npm run build:engine)

import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { standIns } from "./ci/flow-standins.mjs";

if (process.platform === "win32") { console.log("tui-host: skipped on Windows (shebang stand-ins)"); process.exit(0); }

const root = fileURLToPath(new URL("..", import.meta.url));
let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${String(detail).slice(0, 1200)}` : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { home, globalDir, proj, gh } = standIns("cohorte-tui-host-");
Object.assign(process.env, { HOME: home, CLAUDE_CONFIG_DIR: globalDir, COHORTE_MERGE_POLL_MS: "300", COHORTE_NOTIFY: "off", COHORTE_NO_VERSION_CHECK: "1" });

const require = createRequire(join(root, "bin", "tui.js"));
const tui = require("./tui.js"); const flowCli = require("./flow.js"); const registry = require("../lib/registry.js");
const git = (...a) => execFileSync("git", ["-C", wt, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const wt = join(realpathSync(home), "wt");
try {
  const p = registry.add(globalDir, proj).project;
  const { flow } = flowCli.loadEngine().engine.createEngine({ globalDir, by: "cli" });
  execFileSync("git", ["-C", proj, "worktree", "add", "-q", "-b", "feature/x", wt]);
  git("commit", "-q", "--allow-empty", "-m", "work"); const mine = git("rev-parse", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "pushed from elsewhere"); const theirs = git("rev-parse", "HEAD"); git("reset", "-q", "--hard", mine);
  const at = new Date().toISOString();
  const stage = (name, note) => ({ stage: name, runId: `${name}-by-hand`, model: "sonnet", status: "done", costUsd: 0, startedAt: at, endedAt: at, ...(note ? { note } : {}) });
  execFileSync(process.execPath, [join(root, "bin", "cli.js"), "ticket", "create", "--title", "X", "--need", "x", "--criteria", "it works", "--status", "validate"], { cwd: proj, stdio: "ignore" });
  flow.settings.set(p.id, { autonomy: "prudent" }); // each red PR is a question: no stage starts under this test
  const made = flow.features.create(p.id, "x", "X");
  /** The feature at its PR (or at the CP2 of its red checks), as if nothing had looked at it yet. */
  const rest = (o = {}, cp2 = false) => {
    const f = flow.features.get(p.id, made.id);
    Object.assign(f, { worktree: wt, branch: "feature/x", pr: { number: 7, url: "", state: "OPEN", checks: "failure" }, stages: [stage("ship")], prFix: null, warning: null, pending: null, ...o });
    flow.features.phase(f, cp2 ? "cp2" : "pr", ...(cp2 ? [{ kind: "cp2", cause: "pr-checks", reason: "the checks of PR #7 are red: test failed", openedAt: at }] : []));
  };
  const job = (conclusion) => ({ name: "test", workflowName: "CI", status: conclusion ? "COMPLETED" : "IN_PROGRESS", conclusion, detailsUrl: "https://github.com/o/a/actions/runs/9/job/77" });
  const forge = (head, conclusion) => gh.set("feature/x", { head, checks: [job(conclusion)] });
  gh.logs({ 77: "test\tRun\t2026-01-01T00:00:00Z error: boom" });

  const see = async (ok, ms = 15000) => { // the forge is asked in the background: until the screen has settled on it
    let f; const end = Date.now() + ms;
    const host = tui.createHost({ globalDir, version: "0", scope: { name: null, projects: [p] } });
    do { f = host.snapshot(false).rows.find((r) => r.id === "x")?.feature; if (ok(f)) break; await sleep(100); } while (Date.now() < end);
    return { f, host };
  };
  const next = (want) => (f) => f?.red && !f.red.reading && f.red.next === want;
  const looked = async () => { await flow.checkPR(p.id, "x"); return flow.features.get(p.id, "x"); };

  console.log("a commit pushed from elsewhere");
  rest(); forge(theirs, "FAILURE");
  let s = await see(next("elsewhere"));
  check("nothing is offered, and it says where to pull it", next("elsewhere")(s.f) && s.f.red.note.includes(theirs.slice(0, 8)) && s.f.red.note.includes(wt), JSON.stringify(s.f?.red));
  let f = await looked(); check("…cohorte does nothing of it either", f.phase === "pr" && f.prFix?.idle === theirs, `${f.phase} ${JSON.stringify(f.prFix)}`);
  git("merge", "-q", "--ff-only", theirs);
  s = await see(next("ask")); check("pulled into the worktree, as told: `o` is offered", next("ask")(s.f), JSON.stringify(s.f?.red));
  f = await looked(); check("…and cohorte then takes it up", f.phase === "cp2" && f.checkpoint.cause === "pr-checks", `${f.phase} ${f.warning}`);
  git("reset", "-q", "--hard", mine);

  console.log("where no fix round would start");
  forge(mine, "FAILURE");
  rest({ worktree: join(home, "gone") });
  s = await see(next("gone")); check("its worktree gone", next("gone")(s.f), JSON.stringify(s.f?.red));
  f = await looked(); check("…cohorte does nothing", f.phase === "pr" && !f.prFix, f.phase);
  rest({ stages: [stage("ship"), stage("sync", `${flow.constructor.NOT_PUSHED}rejected`)] });
  s = await see(next("unpushed")); check("its last commit never pushed", next("unpushed")(s.f), JSON.stringify(s.f?.red));
  f = await looked(); check("…cohorte does nothing", f.phase === "pr" && !f.prFix, f.phase);
  flow.settings.set(p.id, { autonomy: "autonomous" });
  rest({ prFix: { rounds: 1, head: mine, pr: 7, jobs: ["CI / test"], active: false, idle: null } });
  s = await see(next("ask")); check("the same commit red again after a round, autonomous: it says it will ask", next("ask")(s.f), JSON.stringify(s.f?.red));
  f = await looked(); check("…cohorte opens the question", f.phase === "cp2" && f.checkpoint.cause === "pr-checks", f.phase);

  console.log("the question of red checks, once they are green again");
  mkdirSync(join(wt, "specs", "reports"), { recursive: true }); writeFileSync(join(wt, "specs", "reports", "x.pr-checks.md"), "- **CI / test** — first error: `error: boom`\n");
  rest({}, true); forge(mine, "");
  s = await see((x) => !!x?.red?.note); check("running again: still yours, and it says so", s.f?.phase === "cp2" && /running again/.test(s.f.red.note) && s.f.red.failed.length === 1, JSON.stringify(s.f?.red));
  forge(mine, "SUCCESS");
  s = await see((x) => x?.pr?.checks === "success"); check("green: a PR to merge, no longer a red one", s.f?.phase === "pr" && !s.f.red && !s.f.checkpoint && !s.f.decide, JSON.stringify([s.f?.phase, s.f?.red, s.f?.checkpoint]));
  check("…the record is not written by looking", flow.features.get(p.id, "x").phase === "cp2");
  const r = await s.host.act(p.id, "x", { name: "merge" });
  for (let i = 0; i < 200; i++) { if (gh.pr("feature/x").state === "MERGED") break; await sleep(200); }
  check("…and `m` merges it", r.ok && gh.pr("feature/x").state === "MERGED", `${JSON.stringify(r)} ${flow.features.get(p.id, "x").phase}`);
} catch (e) {
  failures++;
  console.error(e);
} finally {
  await sleep(500);
  try { rmSync(home, { recursive: true, force: true }); } catch { /* temp */ }
}

if (failures) { console.error(`\ntui-host: ${failures} check(s) failed`); process.exit(1); }
console.log("\ntui-host: all checks passed"); process.exit(0);
