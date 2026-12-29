#!/usr/bin/env node
// What the screen says of an open PR, against what cohorte would do of it: the host of the TUI (bin/tui.js) and the flow
// engine side by side on one feature, a real git worktree and the stand-in `gh`. Each time, what `o` promises is read
// first, then the engine takes its own look (flow.checkPR): the two must agree.
//
//   node scripts/test-tui-host.mjs        (needs engine/dist: npm run build:engine)

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { standIns } from "./ci/flow-standins.mjs";
import { validate } from "./ci/json-schema-lite.mjs";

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

  console.log("the same, read by a tool: ticket show --detail, log, diff, answer");
  {
    const cli = (args, env = {}) => { const r = spawnSync(process.execPath, [join(root, "bin", "cli.js"), "ticket", ...args, "--json"], { cwd: proj, encoding: "utf8", input: "", env: { ...process.env, ...env } }); let json = null; try { json = JSON.parse(r.stdout); } catch { /* said by the check */ } return { code: r.status, json, err: r.stderr }; };
    const fits = (name, r) => { const errs = r.json ? validate(JSON.parse(readFileSync(join(root, "schemas", `${name}.json`), "utf8")), r.json) : ["no JSON"]; check(`it conforms to schemas/${name}.json`, !errs.length, `${errs.slice(0, 5).join("; ")} ${r.err}`); };
    flow.settings.set(p.id, { autonomy: "prudent" });
    writeFileSync(join(wt, "new.txt"), "one\ntwo\n");
    rest(); forge(mine, "FAILURE");
    const seen = (await see(next("ask"))).f.red;
    let r = cli(["show", "x", "--detail"]); fits("ticket-detail", r);
    check("a red PR: the job, its first error and what can be done, as on the screen", JSON.stringify(r.json?.detail?.red) === JSON.stringify(seen) && seen.failed[0]?.errors[0]?.includes("boom"), JSON.stringify([r.json?.detail?.red, seen]));
    const file = r.json?.detail?.changes?.groups.flatMap((g) => g.files).find((x) => x.path === "new.txt");
    check("…and the files it changed", file?.status === "A" && file.plus === 2, JSON.stringify(r.json?.detail?.changes));
    r = cli(["diff", "x", "new.txt"]); fits("ticket-diff", r);
    check("the lines of one of them", r.json?.state === "new file" && r.json.lines.filter((l) => l.s === "+").map((l) => l.t).join() === "one,two", JSON.stringify(r.json));
    writeFileSync(join(wt, "long.txt"), "a line of a long file\n".repeat(3900));
    const cut = spawn(process.execPath, [join(root, "bin", "cli.js"), "ticket", "diff", "x", "long.txt", "--json"], { cwd: proj, stdio: ["ignore", "pipe", "pipe"] });
    let err = ""; cut.stderr.on("data", (b) => { err += b; }); cut.stdout.once("data", () => cut.stdout.destroy());
    const code = await new Promise((done) => cut.on("close", done)); rmSync(join(wt, "long.txt"));
    check("a reader that leaves early: no crash", code === 0 && !err, `${code} ${err}`);
    r = cli(["diff", "x", "../../.claude.json"]); check("a path it did not change is not read", r.code === 0 && !r.json.lines.length && /not one the ticket changed/.test(r.json.note), JSON.stringify(r.json));
    const q = (requestId, o = {}) => ({ runId: "build-by-hand", requestId, stage: "build", at, questions: [{ question: `Which ${requestId}?`, header: "Format", multiSelect: false, options: [{ label: "A", description: "" }, { label: "B", description: "" }] }], ...o });
    rest({ questions: [q("one", { remote: true }), q("two"), q("three", { stage: "lead" })] });
    r = cli(["show", "x", "--detail"]);
    check("what waits for an answer, and where each is given", JSON.stringify(r.json?.detail?.questions.map((x) => [x.requestId, x.answer])) === '[["one","here"],["two","terminal"],["three","lead"]]', JSON.stringify(r.json?.detail?.questions));
    fits("ticket-detail", r);
    const say = (id, v) => cli(["answer", "x", "--to", id, "--answers", typeof v === "string" ? v : JSON.stringify(v)]);
    for (const [what, v] of [["nothing", {}], ["blanks", { "Which one?": "  " }], ["another question too", { "Which one?": "A", "Which two?": "B" }], ["no JSON", "A"]]) {
      r = say("one", v); check(`${what} is refused`, r.code === 1 && r.json?.error?.kind === "usage", JSON.stringify(r.json));
    }
    r = cli(["answer", "x", "--to", "one", "--answers", '{"Which one?":"A"}'], { COHORTE_RUN_ID: "r1" }); check("an agent of a run may not answer", r.code === 5, JSON.stringify(r.json));
    r = say("two", { "Which two?": "A" }); check("one nobody classed is typed at a terminal: refused to a tool", r.code === 5 && r.json?.error?.kind === "person", JSON.stringify(r.json));
    r = say("three", { "Which three?": "A" }); check("the lead's is answered with cohorte lead", r.code === 1 && /cohorte lead x/.test(r.json?.error?.message), JSON.stringify(r.json));
    check("…and nothing was recorded", flow.features.get(p.id, "x").questions.every((k) => !k.answers));
    r = say("one", { "Which one?": "C, as we said" }); fits("ticket-answer", r);
    const g = flow.features.get(p.id, "x"); const d = g.decisions.find((x) => x.question === "Which one?");
    check("answered by a tool: kept for the stage, in its words", r.json?.state === "kept" && g.questions[0].answers?.["Which one?"] === "C, as we said", JSON.stringify(g.questions));
    check("…and shipping asks to confirm it", d?.by === "remote" && !d.typed && !d.confirmed, JSON.stringify(d));
    r = say("one", { "Which one?": "A" }); check("a second answer is refused", r.code === 1 && /no such question/.test(r.json?.error?.message), JSON.stringify(r.json));
    r = cli(["log", "x"]); fits("ticket-log", r); check("the log of a ticket whose run is gone: none", r.json?.run === null && !r.json.lines.length, JSON.stringify(r.json));
    const run = (text, status = "running") => { const dir = join(globalDir, "cohorte-ui", "runs", p.id); mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "build-by-hand.json.tmp"), JSON.stringify({ v: 1, id: "build-by-hand", projectId: p.id, cwd: wt, command: "/cohorte-build x", permissionMode: "default", status, startedAt: at, endedAt: status === "running" ? null : at, pid: process.pid,
      events: text.map((t) => ({ kind: "text", text: t })), dropped: 0, pending: [], result: null, sessionId: null, meta: { role: "stage", stage: "build", featureId: "x" } })); renameSync(join(dir, "build-by-hand.json.tmp"), join(dir, "build-by-hand.json")); };
    rest({ stages: [stage("build")], questions: [] }); run(["Reading the spec"], "done");
    const c = spawn(process.execPath, [join(root, "bin", "cli.js"), "ticket", "log", "x", "--follow", "--interval", "200", "--json"], { cwd: proj, stdio: ["ignore", "pipe", "inherit"] });
    let text = ""; c.stdout.on("data", (b) => { text += b; });
    const docs = () => text.split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const until = async (ok) => { for (let i = 0; i < 100 && !ok(); i++) await sleep(100); return ok(); };
    check("--follow: the log at once", await until(() => docs()[0]?.lines[0]?.text === "Reading the spec"), text);
    run(["Reading the spec", "Writing the export"], "done");
    check("…then again when it grows, whole", await until(() => docs().at(-1).lines.length === 2), text);
    await sleep(700); check("…and nothing while it does not move", docs().length === 2, text);
    c.kill(); await new Promise((done) => c.on("close", done));
    rmSync(join(wt, "new.txt"));
  }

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
