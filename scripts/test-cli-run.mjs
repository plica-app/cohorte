#!/usr/bin/env node
// The orchestrator from a terminal — `cohorte run` (bin/flow-run.js) against the stand-ins for `claude` and `gh`:
//
//   an epic with two independent tickets and one that depends on the first → the dependency order, the two
//   independent ones started together (each taken, framed by the lead, at CP1), the dependent one waiting; no
//   terminal ⇒ nothing asked, exit 2 · `run --status --json` and `watch --once --json` show the run · --pause on
//   tickets not in the autopilot applies nothing · a dependency loop is refused, named · --detach stays until the end · the tracker mirror.
//   · a run nobody drives is said by --status, and a decision on one of its tickets starts it again — unless the person
//   cancelled, paused or stopped it · cohorte updated under a run or a detached drive: handed to a fresh process (a copy
//   of the package, changed on disk while it runs).
//
//   node scripts/test-cli-run.mjs        (needs engine/dist: npm run build:engine)

import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { standIns } from "./ci/flow-standins.mjs";
import { stoppable } from "./ci/terminal.mjs";
import { loadSchema, schemaName, validate } from "./ci/json-schema-lite.mjs";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));
const registry = require(join(root, "lib/registry.js"));
const { createEngine } = require(join(root, "engine/dist/src/engine.js"));
const mirror = require(join(root, "bin/tracker-mirror.js"));
const history = require(join(root, "engine/dist/src/proc.js"));

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

const { globalDir, proj, home, gh } = standIns("cohorte-clirun-");
process.env.CLAUDE_CONFIG_DIR = globalDir; // the host drives a ticket in this process
const env = { ...process.env, CLAUDE_CONFIG_DIR: globalDir, COHORTE_NO_VERSION_CHECK: "1" };
const cliPath = join(root, "bin", "cli.js");
const cli = (args) => {
  const r = spawnSync(process.execPath, [cliPath, ...args, "--project", proj], { env, input: "", encoding: "utf8", timeout: 120000 });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* not --json, or NDJSON */ }
  if (json && args.includes("--json")) {
    const name = schemaName(json);
    const errs = name ? validate(loadSchema(name), json) : ["no schema tag"];
    check(`cohorte ${args.filter((x) => x !== "--json").slice(0, 3).join(" ")} --json conforms to its schema`, !errs.length, errs.slice(0, 5).join("; "));
  }
  return { code: r.status, out: r.stdout, err: r.stderr, json };
};

const eng = createEngine({ globalDir, by: "ui" });
try {
  const pid = registry.add(globalDir, proj).project.id;
  const make = (b) => eng.flow.createTicket(pid, b);
  const epic = make({ title: "Billing", type: "epic", need: "Invoices the office sends today by hand" });
  const a = make({ title: "Invoice model", type: "tech", parent: epic.id });
  const b = make({ title: "Customer emails", type: "tech", parent: epic.id });
  const c = make({ title: "Send invoices", type: "tech", parent: epic.id, dependsOn: [a.id] });
  make({ title: "Unrelated", type: "tech" });

  console.log("an epic: order, parallel start, the dependent waits");
  {
    const r = cli(["run", epic.id, "--json"]);
    const run = r.json?.run;
    check("no terminal: the run starts what it can, then exits 2 — something waits on the developer", r.code === 2, `${r.code} ${r.err.slice(-600)}`);
    check("the epic's three tickets, in dependency order (the dependent after what it needs)", run && run.order.length === 3 && run.order.indexOf(c.id) > run.order.indexOf(a.id), JSON.stringify(run?.order));
    const row = (id) => run?.tickets.find((t) => t.id === id);
    check("the two independent tickets were started together (same tick)", row(a.id)?.startedTick != null && row(a.id).startedTick === row(b.id)?.startedTick, JSON.stringify([row(a.id)?.startedTick, row(b.id)?.startedTick]));
    check("each was taken and framed by the lead: CP1 waits for the developer", [a.id, b.id].every((id) => row(id)?.phase === "cp1" && row(id).state === "you"), JSON.stringify([row(a.id), row(b.id)].map((x) => x && [x.phase, x.state])));
    check("each in a worktree of its own", [a.id, b.id].every((id) => row(id)?.worktree && existsSync(row(id).worktree)) && row(a.id).worktree !== row(b.id).worktree);
    check("the dependent was not started: it waits for its dependency to be merged", row(c.id)?.state === "waiting" && row(c.id).waitingOn.includes(a.id) && !eng.flow.features.get(pid, c.id), JSON.stringify(row(c.id)));
    check("what waits on the developer is grouped: both CP1 plans", run?.waiting.filter((w) => w.kind === "cp1").map((w) => w.ticket).sort().join() === [a.id, b.id].sort().join(), JSON.stringify(run?.waiting));
    check("the tracker moved each started ticket to framing", [a.id, b.id].every((id) => eng.flow.tracker(eng.flow.project(pid)).get(id).status === "framing"));
    check("the run has no remote tracker here (the hook is idle)", run?.tracker.remote === false);
    check("the run is not left running", run && run.running === false && run.pid === null);
  }

  console.log("run --status, watch, --pause");
  {
    const s = cli(["run", epic.id, "--status", "--json"]);
    check("run --status --json: the plan and where each ticket stands", s.code === 0 && s.json?.run.key === epic.id && s.json.run.tickets.length === 3 && s.json.run.state === "waiting", `${s.code} ${s.err}`);
    const latest = cli(["run", "--status"]);
    check("run --status with no ids: the latest run, as text", latest.code === 0 && latest.out.includes(`run ${epic.id}`) && /Waiting on you \(2\)/.test(latest.out), latest.out + latest.err);
    // COH-38: per ticket, how autonomous its run is; for the run, the totals and the target
    const started = s.json?.run.tickets.find((t) => t.autonomy);
    check("run --status --json: each started ticket carries its autonomy (decisions, permissions, rounds, cost, duration)",
      !!started && typeof started.autonomy.decisions.total === "number" && started.autonomy.permissions.asked === 0 && typeof started.autonomy.cost.totalUsd === "number" && typeof started.autonomy.duration.waitingOnHumanMs === "number", JSON.stringify(started?.autonomy));
    check("run --status --json: the run's autonomy line, with the target of 4 decisions and 0 permissions",
      s.json?.run.autonomy?.tickets >= 1 && s.json.run.autonomy.target.decisions === 4 && s.json.run.autonomy.target.permissions === 0, JSON.stringify(s.json?.run.autonomy));
    check("run --status: the autonomy line in text", /autonomy: \d+ decisions, \d+ permissions, .* target 4 decisions, 0 permissions per ticket/.test(latest.out) && /decisions \d+.*· permissions 0/.test(latest.out), latest.out);
    // COH-42: a rest reason the plan kept from long ago (a worktree that failed, pasted npm output) never shows over
    // the feature's CURRENT checkpoint, and a long reason is one line
    {
      const planFile = join(eng.dataDir, "orchestrations", pid, `${epic.id}.json`);
      const plan = JSON.parse(readFileSync(planFile, "utf8"));
      const ta = plan.tickets.find((t) => t.id === a.id);
      ta.error = "the worktree could not be created:\nnpm error EALLOWSCRIPTS\n" + "npm error line\n".repeat(30);
      writeFileSync(planFile, JSON.stringify(plan));
      const fa = eng.flow.features.get(pid, a.id);
      const was = { phase: fa.phase, checkpoint: fa.checkpoint };
      eng.flow.features.phase(fa, "cp3", { kind: "cp3", reason: "review and verification are clean — ready to ship", openedAt: new Date().toISOString() });
      const st = cli(["run", epic.id, "--status"]);
      const line = st.out.split("\n").find((l) => l.includes(a.id)) || "";
      check("COH-42: run --status shows the current CP3 reason, not the stale error", /CP3 — review and verification are clean/.test(line) && !/EALLOWSCRIPTS/.test(st.out), st.out);
      const sj = cli(["run", epic.id, "--status", "--json"]);
      check("COH-42: …and in --json, no error on the ticket", sj.json?.run.tickets.find((t) => t.id === a.id)?.error === null, JSON.stringify(sj.json?.run.tickets.find((t) => t.id === a.id)));
      const { oneLine } = require(join(root, "bin/flow-run.js"));
      check("COH-42: a long reason is one line, the log path kept", oneLine(`the worktree could not be created: npm error EALLOWSCRIPTS — full output: /x/y.worktree.log\nmore\nmore`) === "the worktree could not be created: npm error EALLOWSCRIPTS — full output: /x/y.worktree.log"
        && oneLine("first\nsecond\nsee /tmp/a.log") === "first (log: /tmp/a.log)");
      const fresh = eng.flow.features.get(pid, a.id);
      eng.flow.features.phase(fresh, was.phase, was.checkpoint);
    }
    const w = cli(["watch", "--once", "--json"]);
    const hello = JSON.parse(w.out.split("\n")[0] || "null");
    check("cohorte watch shows the run", w.code === 0 && hello?.runs?.some((x) => x.key === epic.id && x.tickets.length === 3), w.out.slice(0, 300));
    const p = cli(["run", epic.id, "--pause", "--json"]);
    check("--pause applies to the run's tickets: none is in the autopilot, nothing applied", p.code === 0 && p.json?.action === "pause" && p.json.applied.length === 0, `${p.code} ${p.err}`);
    const again = cli(["run", epic.id, "--json"]);
    check("run again (resumable): nothing restarted, the dependent still waits", again.code === 2 && again.json?.run.tickets.find((t) => t.id === c.id)?.state === "waiting", `${again.code} ${again.err.slice(-300)}`);
    const tr = eng.flow.tracker(eng.flow.project(pid));
    const at = (r) => r.json?.run.tickets.find((t) => t.id === c.id);
    tr.update(a.id, { status: "pr" });
    const open = at(cli(["run", epic.id, "--parallel", "3", "--json"]));
    check("A's PR is open, not merged: the dependent still waits (its branch would not have A's code)", open?.state === "waiting" && open.waitingOn.includes(a.id) && !eng.flow.features.get(pid, c.id), JSON.stringify(open));
    tr.update(a.id, { status: "done" });
    const capped = at(cli(["run", epic.id, "--parallel", "1", "--json"]));
    check("A merged, but B is in flight (--parallel 1): the dependent is ready, not started", capped?.state === "ready" && !eng.flow.features.get(pid, c.id), JSON.stringify(capped));
    const wider = cli(["run", epic.id, "--parallel", "2", "--json"]);
    const rc = at(wider);
    check("--parallel 2: the dependent starts once what it depends on is merged", wider.code === 2 && rc?.phase === "cp1" && rc.waitingOn.length === 0, `${wider.code} ${JSON.stringify(rc)}`);
    check("the run is unknown when it never ran", cli(["run", "nothing-here", "--status"]).code === 1);
  }

  console.log("--resume goes on with what was stopped, and answers no checkpoint");
  {
    const cps = [["paused", { cause: "paused", reason: "paused from a host — resume (continue) to go on" }], ["before 1.12", { reason: "cancelled from a terminal: the stage in flight was stopped — continue to run it again" }],
      ["not converging", { cause: "not-converging", reason: "the review does not converge" }], ["no cause", { reason: "the spec had a reservation — x" }]];
    const ts = cps.map(([n]) => make({ title: `Resting ${n}`, type: "tech" }));
    const ids = ts.map((t) => t.id);
    cli(["run", ...ids, "--parallel", "4", "--json"]); // no terminal: every lead posts its plan, the run rests at CP1
    ts.forEach((t, i) => { const f = eng.flow.features.get(pid, t.id); eng.flow.features.phase(f, "cp2", { kind: "cp2", openedAt: new Date().toISOString(), ...cps[i][1] }); });
    const r = cli(["run", ...ids, "--resume", "--json"]);
    const of = (i) => r.json?.applied.find((x) => x.ticket === ids[i])?.state || "";
    check("the paused ticket goes on, and one cancelled by an older version", of(0) === "resumed" && of(1) === "resumed", JSON.stringify(r.json?.applied) + r.err);
    check("a review that does not converge, a reservation: they still wait for the person, and are named", /^waits for you at CP2/.test(of(2)) && /^waits for you at CP2/.test(of(3))
      && [2, 3].every((i) => eng.flow.features.get(pid, ids[i])?.phase === "cp2"), JSON.stringify(r.json?.applied));
    cli(["run", ...ids, "--cancel", "--json"]);
    for (const id of ids) cli(["autopilot", id, "--cancel", "--json"]);
  }

  console.log("--pause and --resume on a live run; a lead killed mid-turn");
  {
    const wait = async (f, ms = 20000) => { const end = Date.now() + ms; for (;;) { const v = f(); if (v || Date.now() > end) return v; await new Promise((r) => setTimeout(r, 200)); } };
    const hang = join(home, "hang-plan");
    const tr = eng.flow.tracker(eng.flow.project(pid));
    const one = make({ title: "Live one", type: "tech" });
    const two = make({ title: "Live two", type: "tech", dependsOn: [one.id] });
    const ids = [one.id, two.id];
    const status = () => cli(["run", ...ids, "--status", "--json"]).json?.run;
    const row = (id) => status()?.tickets.find((t) => t.id === id);
    const driver = (id) => eng.flow.features.get(pid, id)?.driver?.pid;
    writeFileSync(hang, "");
    const live = spawn(process.execPath, [cliPath, "run", ...ids, "--parallel", "1", "--project", proj], { env, stdio: "ignore" });
    const ended = new Promise((r) => live.on("exit", r));
    check("the run is live, its first lead at work", await wait(() => status()?.running && row(one.id)?.phase === "framing" && driver(one.id)));
    const p = cli(["run", ...ids, "--pause", "--json"]);
    check("--pause: the run is paused", p.json?.run.paused === true, p.err);
    await new Promise((r) => setTimeout(r, 2000));
    check("…and still is after the orchestrator's next ticks", status()?.running === true && status().paused === true);
    tr.update(one.id, { status: "done" }); // its dependency and its place are free: only the pause holds the second one
    await new Promise((r) => setTimeout(r, 2000));
    check("paused: a ticket that became ready is not started", !eng.flow.features.get(pid, two.id) && row(two.id)?.state === "ready", JSON.stringify(row(two.id)));
    // resumed while the orchestrator is alive or after it rested: either way the ticket starts
    cli(["run", ...ids, "--resume", "--json"]);
    check("--resume lifts the pause", status()?.paused === false);
    if (!status()?.running) { await ended; spawn(process.execPath, [cliPath, "run", ...ids, "--parallel", "1", "--project", proj], { env, stdio: "ignore" }); }
    check("…and the ready ticket starts", await wait(() => eng.flow.features.get(pid, two.id)?.phase === "framing" && driver(two.id)));

    await wait(() => eng.flow.features.get(pid, two.id)?.leadRunId);
    await new Promise((r) => setTimeout(r, 1500)); // the lead's session is on record
    const before = cli(["autopilot", two.id, "--status", "--json"]).json?.rest;
    check("a lead at work is not lost", before?.waiting !== "lost", JSON.stringify(before));
    process.kill(driver(two.id), "SIGKILL");
    const rest = await wait(() => { const r = cli(["autopilot", two.id, "--status", "--json"]).json?.rest; return r?.waiting === "lost" ? r : null; });
    check("the process running the lead is killed: rest.waiting lost, not \"the lead waits for your reply\"", !!rest);
    rmSync(hang);
    const rec = cli(["autopilot", two.id, "--json"]);
    check("cohorte autopilot recovers it: the lead can be answered, and the reason says it died", rec.json?.rest?.waiting === "lead" && /died/.test(rec.json.rest.reason), JSON.stringify(rec.json?.rest) + rec.err);
    const re = cli(["lead", two.id, "--note", "go on", "--json"]);
    check("a reply goes on in the same conversation", re.code === 2 && !/died/.test(re.json?.rest?.reason || ""), `${re.code} ${JSON.stringify(re.json?.rest)} ${re.err}`);
    const d1 = driver(one.id); if (d1) try { process.kill(d1, "SIGKILL"); } catch { /* gone */ }
    live.kill("SIGKILL");
  }

  console.log("a dependency loop is refused");
  {
    const x = make({ title: "Loop one", type: "tech", dependsOn: ["loop-two"] });
    const y = make({ title: "Loop two", type: "tech", dependsOn: [x.id] });
    const r = cli(["run", x.id, y.id, "--json"]);
    check("refused (exit 1), the loop named", r.code === 1 && r.json?.error && /loop: loop-one → loop-two → loop-one/.test(r.json.error.message), `${r.code} ${r.err}`);
    check("nothing was taken", !eng.flow.features.get(pid, x.id) && !eng.flow.features.get(pid, y.id));
    check("an epic among ids is refused", cli(["run", epic.id, a.id]).code === 1);
    check("--parallel must be a whole number", cli(["run", epic.id, "--parallel", "0"]).code === 1);
  }

  console.log("run --detach");
  {
    const wait = async (f, ms = 30000) => { const end = Date.now() + ms; for (;;) { const v = f(); if (v || Date.now() > end) return v; await new Promise((r) => setTimeout(r, 200)); } };
    env.COHORTE_MERGE_POLL_MS = "1000";
    const tr = eng.flow.tracker(eng.flow.project(pid));
    const ep = make({ title: "Detached epic", type: "epic", need: "Runs on its own" });
    const x = make({ title: "Detached one", type: "tech", parent: ep.id });
    const y = make({ title: "Detached two", type: "tech", parent: ep.id, dependsOn: [x.id] });
    const z = make({ title: "Detached three", type: "tech", parent: ep.id, dependsOn: [y.id] });
    const status = () => cli(["run", ep.id, "--status", "--json"]).json?.run;
    const d = cli(["run", ep.id, "--parallel", "1", "--detach", "--json"]);
    check("returns at once, with the pid and the log", d.code === 0 && d.json?.detached?.pid > 0 && existsSync(d.json.detached.log) && d.json.run.running === true, `${d.code} ${d.err}`);
    const [first, second] = [x, y];
    await wait(() => eng.flow.features.get(pid, x.id)?.phase === "cp1");
    await new Promise((r) => setTimeout(r, 3000));
    check("a ticket waits at CP1: the run stays, where it would have exited", status()?.running === true && status().state === "waiting");
    check("a second one is refused: the run is already driven", cli(["run", ep.id, "--detach"]).code === 1);
    tr.update(first.id, { status: "done" });
    check("it is done: the next ticket starts, with nobody running anything again", await wait(() => eng.flow.features.get(pid, second.id)?.phase === "cp1"));
    // the second ticket, led to its PR by a host on the same files — then merged on the forge
    const phase = () => eng.flow.features.get(pid, second.id);
    const free = () => wait(() => !phase().driver && !eng.flow.drivenElsewhere(phase()) && !eng.flow.active(pid, second.id));
    await free();
    eng.flow.checkpoint(pid, second.id, { action: "approve" });
    check("the host leads it to CP3", await wait(() => {
      const f = phase();
      for (const r of eng.runs.forProject(pid)) if (r.meta.featureId === second.id && r.status === "running") for (const q of [...r.pending.values()]) {
        if (q.kind === "question" && !q.deciding) eng.runs.respond(r, q.requestId, "allow", Object.fromEntries(q.questions.map((v) => [v.question, v.options[0].label])));
      }
      if (f.phase === "cp2" && !eng.flow.active(pid, second.id)) eng.flow.checkpoint(pid, second.id, { action: "continue" });
      return f.phase === "cp3";
    }, 60000), JSON.stringify([phase().phase, phase().checkpoint]));
    await free();
    eng.flow.checkpoint(pid, second.id, { action: "approve" });
    check("…and to its PR", await wait(() => phase().phase === "pr"), phase().phase);
    await free();
    check("PR open: what depends on it has not started", !eng.flow.features.get(pid, z.id));
    // audit T09-fake-gh-ignores-head: the PR the run reads is the one of this ticket's branch
    const branch = phase().branch;
    check("its PR is its own branch's, open on the forge", !!branch && phase().pr?.number === gh.pr(branch)?.number && phase().pr.state === "OPEN" && Object.keys(gh.read().prs).join() === branch, JSON.stringify([phase().pr, gh.read().prs]));
    gh.set("feature/some-other-branch", { state: "MERGED" }); // another PR merges: not this ticket's
    await new Promise((r) => setTimeout(r, 3000)); // three polls of the run (COHORTE_MERGE_POLL_MS)
    check("another branch's PR merged: this ticket is not closed, what depends on it has not started", tr.get(second.id).status !== "done" && phase().phase === "pr" && !eng.flow.features.get(pid, z.id), JSON.stringify([tr.get(second.id)?.status, phase().phase]));
    // after the PR: its checks go red. A job the forge cancelled starts nothing; a job that failed is read by a drive of
    // the run — here (prudent) it opens the CP2 that waits on you like any other, and the run stays behind it
    eng.flow.settings.set(pid, { autonomy: "prudent" });
    const ci = (conclusion) => [{ __typename: "CheckRun", name: "build (windows-latest)", workflowName: "CI", status: "COMPLETED", conclusion, detailsUrl: "https://github.com/octo/app/actions/runs/900/job/77" }];
    gh.logs({ 77: "build\tCompile\t2026-12-23T17:41:09.0000000Z error: unused import: `unused`\nbuild\tCompile\t2026-12-23T17:41:10.0000000Z ##[error]Process completed with exit code 101." });
    gh.set(branch, { checks: ci("CANCELLED") });
    await new Promise((r) => setTimeout(r, 3000));
    check("a cancelled job on its PR: the run starts nothing for it", phase().phase === "pr" && !phase().checkpoint && !(gh.read().logCalls || []).length, JSON.stringify([phase().phase, phase().checkpoint]));
    check("…its red is on the record, read by the run's own poll", await wait(() => phase().pr?.checks === "failure"), JSON.stringify(phase().pr));
    gh.set(branch, { checks: null });
    check("…green again on the forge: the poll says so, with nobody asking", await wait(() => phase().pr?.checks === "success"), JSON.stringify(phase().pr));
    gh.set(branch, { checks: ci("FAILURE") });
    check("a failed job on its PR: the run's drive reads it — CP2, cause pr-checks, the job and its first error", await wait(() => phase().phase === "cp2" && phase().checkpoint?.cause === "pr-checks" && !eng.flow.drivenElsewhere(phase()))
      && /the job "CI \/ build \(windows-latest\)" failed — first error: error: unused import: `unused`/.test(phase().checkpoint.reason), JSON.stringify([phase().phase, phase().checkpoint]));
    const red = status();
    const row = red?.tickets.find((t) => t.id === second.id);
    check("…run --status: the ticket waits on you, as at any CP2 — and the run waits behind it", row?.state === "you" && row.checkpoint?.kind === "cp2" && red.state === "waiting" && red.running === true
      && red.waiting.some((w) => w.ticket === second.id && w.kind === "cp2" && /the checks of PR #\d+ are red/.test(w.reason)), JSON.stringify([row, red?.waiting]));
    check("…what depends on it has still not started", !eng.flow.features.get(pid, z.id));
    // the job is run again on the forge and passes: the checkpoint closes at the next look, the feature is back at its PR
    gh.set(branch, { checks: null });
    cli(["autopilot", second.id, "--json"]);
    check("green again: back at its PR, nothing flagged", phase().phase === "pr" && !phase().checkpoint && !phase().integrity, JSON.stringify([phase().phase, phase().integrity]));
    eng.flow.settings.set(pid, { autonomy: "balanced" });
    gh.set(branch, { state: "MERGED" });
    check("its PR merged on the forge: the ticket is closed, done", await wait(() => tr.get(second.id).status === "done"), JSON.stringify([tr.get(second.id)?.status, eng.flow.features.get(pid, second.id)?.phase]));
    check("…and what depended on it starts", await wait(() => eng.flow.features.get(pid, z.id)?.phase === "cp1"));
    cli(["run", ep.id, "--cancel", "--json"]);
    check("--cancel ends the detached run", await wait(() => status()?.running === false));
    // audit reopened-ticket-untakeable: a delivered ticket moved back to the backlog is open again for the run
    tr.update(second.id, { status: "backlog" });
    const again = status()?.tickets.find((t) => t.id === second.id);
    check("a done ticket moved back to the backlog is ready to be taken again, not counted done", again?.state === "ready" && again.phase === "done" && status().state !== "done", JSON.stringify(again));
    tr.update(second.id, { status: "done" });
  }

  console.log("a run nobody drives is said, and a decision on one of its tickets starts it again — unless the person stopped it");
  {
    const wait = async (f, ms = 30000) => { const end = Date.now() + ms; for (;;) { const v = f(); if (v || Date.now() > end) return v; await new Promise((r) => setTimeout(r, 200)); } };
    const nap = (ms) => new Promise((r) => setTimeout(r, ms));
    const ep = make({ title: "Orphan epic", type: "epic", need: "Its orchestrator dies" });
    const x = make({ title: "Orphan one", type: "tech", parent: ep.id });
    const y = make({ title: "Orphan two", type: "tech", parent: ep.id, dependsOn: [x.id] });
    make({ title: "Orphan three", type: "tech", parent: ep.id, dependsOn: [y.id] });
    const status = () => cli(["run", ep.id, "--status", "--json"]).json?.run;
    const dead = (p) => wait(() => !history.alive(p));
    const rested = () => wait(() => { const f = eng.flow.features.get(pid, x.id); return f?.phase === "cp1" && !f.driver && !eng.flow.drivenElsewhere(f); });
    // a decision that moves a ticket of the run: CP1 correct (a reply to the lead), relayed with the developer's words
    const decide = async () => { await rested(); const r = cli(["checkpoint", x.id, "correct", "--note", "one more thing"]); await rested(); return r; };
    const restart = `cohorte run ${ep.id} --parallel 1 --detach`;

    const d = cli(["run", ep.id, "--parallel", "1", "--detach", "--json"]);
    const pid1 = d.json?.detached?.pid;
    await rested();
    const live = status();
    check("a live run: its orchestrator is running, nothing to start again", live?.orchestrator?.state === "running" && live.orchestrator.restart === null && live.orchestrator.auto === false && live.orchestrator.left === 2, JSON.stringify(live?.orchestrator));
    check("…and a decision on one of its tickets says nothing about the run", !/the run of/.test((await decide()).out));

    process.kill(pid1, "SIGKILL"); await dead(pid1);
    const s1 = status();
    check("its process killed: run --status --json says no orchestrator (gone), what is left, and how to start it again",
      s1?.running === false && s1.orchestrator?.state === "gone" && s1.orchestrator.left === 2 && s1.orchestrator.auto === true && s1.orchestrator.restart === restart, JSON.stringify(s1?.orchestrator));
    const t1 = cli(["run", ep.id, "--status"]).out;
    check("…and as text, under the run's first line", new RegExp(`^run ${ep.id}.*\\n! no orchestrator: its process is gone, and nobody asked for that — 2 tickets not started yet will not start\\. Start it again: ${restart} \\(a decision on one of its tickets starts it too\\)$`, "m").test(t1), t1.slice(0, 500));
    const hello = JSON.parse(cli(["watch", "--once", "--json"]).out.split("\n")[0] || "null");
    check("cohorte watch says it too", hello?.runs?.find((r) => r.key === ep.id)?.orchestrator === "gone", JSON.stringify(hello?.runs?.find((r) => r.key === ep.id)));
    const r1 = await decide();
    const s2 = await wait(() => { const s = status(); return s?.running ? s : null; });
    check("a decision on one of its tickets starts the orchestrator again, in the background, and says so", /the run of \S+ had no orchestrator \(its process was gone\): started again in the background \(pid \d+\)/.test(r1.out) && !!s2 && s2.pid !== pid1 && s2.orchestrator.state === "running", r1.out + r1.err);
    check("…the same run: its log goes on, its ticket still at CP1, nothing else started", /started again: it had no orchestrator/.test(readFileSync(d.json.detached.log, "utf8")) && readFileSync(d.json.detached.log, "utf8").startsWith("# cohorte run") && eng.flow.features.get(pid, x.id)?.phase === "cp1" && !eng.flow.features.get(pid, y.id));
    const r1b = await decide();
    check("…once: the next decision finds it driven", !/the run of/.test(r1b.out) && status()?.pid === s2?.pid, r1b.out);

    // stopped by something that is not the person (kill, a logout): it ends cleanly, and is started again all the same
    process.kill(s2.pid, "SIGTERM"); await dead(s2.pid);
    check("ended by SIGTERM: gone too — nobody asked for that", status()?.orchestrator?.state === "gone" && status().orchestrator.auto === true, JSON.stringify(status()?.orchestrator));
    // …from the screen: the host of the TUI does as the verbs do
    await rested();
    const host = require(join(root, "bin/tui.js")).createHost({ globalDir, version: "0", scope: { name: null, projects: [eng.flow.project(pid)] } });
    const said = await host.act(pid, x.id, { name: "reply", text: "from the screen" });
    const s3 = await wait(() => { const s = status(); return s?.running ? s : null; });
    check("the screen's host: a reply to the lead starts it again, and the outcome says so", said.ok && new RegExp(`Sent to the lead — the run of ${ep.id} was started again`).test(said.message) && !!s3, JSON.stringify(said));

    // --cancel is the person's: nothing starts it again, and it is said
    cli(["run", ep.id, "--cancel", "--json"]); await dead(s3.pid);
    const s4 = status();
    check("cancelled: no orchestrator, said as cancelled — a decision does not start it", s4?.orchestrator?.state === "cancelled" && s4.orchestrator.auto === false && s4.orchestrator.restart === restart, JSON.stringify(s4?.orchestrator));
    check("…as text", /! no orchestrator: it was cancelled \(cohorte run --cancel\) — 2 tickets not started yet will not start\. Start it again: /.test(cli(["run", ep.id, "--status"]).out));
    const r4 = await decide(); await nap(1500);
    check("a decision on a cancelled run says it in one line, and starts nothing", new RegExp(`the run of ${ep.id} is cancelled: its 2 tickets not started yet will not start — start it again with: ${restart}`).test(r4.out) && status()?.running === false, r4.out);
    const said4 = await host.act(pid, x.id, { name: "reply", text: "from the screen again" });
    check("…the screen's host too", said4.ok && /the run of \S+ is cancelled: no other ticket starts/.test(said4.message) && status()?.running === false, JSON.stringify(said4));
    // --resume lifts the cancel: the person wants it to go on
    await rested();
    const rs = cli(["run", ep.id, "--resume", "--json"]);
    check("--resume after a cancel: the orchestrator is started again", rs.json?.run.running === true && rs.json.run.orchestrator.state === "running" && rs.json.run.paused === false, JSON.stringify(rs.json?.run.orchestrator) + rs.err);
    const pid5 = status()?.pid;

    // --pause is the person's too
    cli(["run", ep.id, "--pause", "--json"]);
    const r5 = await decide();
    check("paused, its orchestrator alive: a decision says it is paused", new RegExp(`the run of ${ep.id} is paused: its 2 tickets not started yet wait — cohorte run ${ep.id} --resume`).test(r5.out) && status()?.pid === pid5, r5.out);
    process.kill(pid5, "SIGKILL"); await dead(pid5);
    const r6 = await decide(); await nap(1500);
    const s6 = status();
    check("paused and its process gone: said, not started (the pause is the person's)", /is paused and has no orchestrator: its 2 tickets not started yet will not start — cohorte run \S+ --parallel 1 --detach lifts the pause and starts it again/.test(r6.out) && s6?.running === false && s6.orchestrator.state === "gone" && s6.orchestrator.auto === false, r6.out + JSON.stringify(s6?.orchestrator));
    check("…run --status says the pause too", /\(it is paused: starting it again lifts the pause\)/.test(cli(["run", ep.id, "--status"]).out));
    const again = cli(["run", ep.id, "--parallel", "1", "--detach", "--json"]);
    check("started again by hand: running, the pause lifted", again.json?.run.running === true && again.json.run.paused === false, again.err);
    cli(["run", ep.id, "--cancel", "--json"]); await dead(again.json?.detached?.pid);
    // the screen: the epic's row says who drives its run, and "start the run again" starts the run it was (its --parallel)
    const epicRow = () => host.snapshot(false).rows.find((r) => r.id === ep.id)?.run;
    check("the screen's host: the epic's run is said cancelled", epicRow()?.running === false && epicRow().orchestrator === "cancelled", JSON.stringify(epicRow()));
    const ran = await host.act(pid, ep.id, { name: "run" });
    const s7 = await wait(() => { const s = status(); return s?.running ? s : null; });
    check("…and its run action starts it again as it was: --parallel 1, not the default", ran.ok && s7?.parallel === 1 && epicRow()?.orchestrator === "running", JSON.stringify([ran, s7?.parallel, epicRow()]));
    cli(["run", ep.id, "--cancel", "--json"]); await dead(s7?.pid);

    // run without a terminal: it ends by design — said, never started behind the caller's back
    const o = make({ title: "One-shot epic", type: "epic", need: "Run from a pipe" });
    const o1 = make({ title: "One-shot one", type: "tech", parent: o.id });
    make({ title: "One-shot two", type: "tech", parent: o.id, dependsOn: [o1.id] });
    const once = cli(["run", o.id, "--json"]);
    check("a run without a terminal ends by design: rested, with how to leave one in the background", once.code === 2 && once.json?.run.orchestrator?.state === "rested" && once.json.run.orchestrator.auto === false && once.json.run.orchestrator.restart === `cohorte run ${o.id} --detach`, JSON.stringify(once.json?.run.orchestrator));
    const ro = cli(["checkpoint", o1.id, "correct", "--note", "one more thing"]); await nap(1000);
    check("…a decision says it, and starts nothing", new RegExp(`the run of ${o.id} has no orchestrator \\(it was run without a terminal\\): its 1 ticket not started yet start when it is run again — cohorte run ${o.id} --detach`).test(ro.out) && cli(["run", o.id, "--status", "--json"]).json?.run.running === false, ro.out);

    // Ctrl-C at its terminal is the person's
    const hang = join(home, "hang-plan"); writeFileSync(hang, "");
    const i1 = make({ title: "Interrupted one", type: "tech" });
    const i2 = make({ title: "Interrupted two", type: "tech", dependsOn: [i1.id] });
    const { child: fg, press } = stoppable([process.execPath, cliPath, "run", i1.id, i2.id, "--parallel", "1", "--project", proj], { env, stdio: "ignore" });
    const ended = new Promise((r) => fg.on("exit", r));
    await wait(() => eng.flow.features.get(pid, i1.id)?.driver?.pid);
    press("SIGINT");
    const code = await Promise.race([ended, nap(60000).then(() => "still running")]);
    fg.kill("SIGKILL");
    const si = cli(["run", i1.id, i2.id, "--status", "--json"]).json?.run;
    check("Ctrl-C: the run is said stopped from its terminal, and no decision starts it", code === 130 && si?.orchestrator?.state === "interrupted" && si.orchestrator.auto === false && /it was stopped from its terminal \(Ctrl-C\)/.test(cli(["run", i1.id, i2.id, "--status"]).out), `${code} ${JSON.stringify(si?.orchestrator)}`);
    const dp = eng.flow.features.get(pid, i1.id)?.driver?.pid; if (dp) { try { process.kill(dp, "SIGKILL"); } catch { /* gone */ } await dead(dp); }
    rmSync(hang);
    const ri = cli(["autopilot", i1.id]);
    check("…a decision on its ticket says it in one line", /was stopped from its terminal \(Ctrl-C\): its 1 ticket not started yet will not start — start it again with: cohorte run /.test(ri.out), ri.out + ri.err);
  }

  console.log("cohorte updated under a run: its orchestrator hands the run to a fresh process, of the new version");
  {
    const wait = async (f, ms = 30000) => { const end = Date.now() + ms; for (;;) { const v = f(); if (v || Date.now() > end) return v; await new Promise((r) => setTimeout(r, 200)); } };
    const nap = (ms) => new Promise((r) => setTimeout(r, ms));
    const dead = (p) => wait(() => !history.alive(p));
    // "installed": a copy of the package, which the test changes on disk while a process of it runs
    const install = (name) => { const dir = join(home, name); for (const part of ["package.json", "bin", "lib", "schemas", join("scripts", "lib"), join("engine", "dist")]) cpSync(join(root, part), join(dir, part), { recursive: true }); return dir; };
    const fast = { ...env, COHORTE_UPDATE_POLL_MS: "300" };
    const via = (dir, args) => { const r = spawnSync(process.execPath, [join(dir, "bin", "cli.js"), ...args, "--project", proj], { env: fast, input: "", encoding: "utf8", timeout: 120000 }); let json = null; try { json = JSON.parse(r.stdout); } catch { /* text */ } return { code: r.status, out: r.stdout, err: r.stderr, json }; };
    const bump = (dir, v) => { const f = join(dir, "package.json"); writeFileSync(f, JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), version: v }, null, 2)); };
    const edit = (f, from, to) => { const t = readFileSync(f, "utf8"); if (!t.includes(from)) throw new Error(`the test expected ${from} in ${f}`); writeFileSync(f, t.replace(from, to)); };
    const tr = eng.flow.tracker(eng.flow.project(pid));
    const A = install("installed-a");

    const ep = make({ title: "Updated epic", type: "epic", need: "Cohorte is updated while it runs" });
    const h1 = make({ title: "Updated one", type: "tech", parent: ep.id });
    const h2 = make({ title: "Updated two", type: "tech", parent: ep.id, dependsOn: [h1.id] });
    const status = () => cli(["run", ep.id, "--status", "--json"]).json?.run;
    const updates = (s, v) => (s?.events || []).filter((e) => e.what.includes(`cohorte was updated to ${v}`));
    const d = via(A, ["run", ep.id, "--parallel", "1", "--detach", "--json"]);
    const pid1 = d.json?.detached?.pid;
    await wait(() => eng.flow.features.get(pid, h1.id)?.phase === "cp1");
    const opened = eng.flow.features.get(pid, h1.id)?.checkpoint?.openedAt;
    cli(["run", ep.id, "--pause", "--json"]);
    await wait(() => status()?.events.some((e) => /^paused/.test(e.what)));

    writeFileSync(join(A, "package.json"), readFileSync(join(A, "package.json"), "utf8")); // reinstalled, the same code
    await nap(2500);
    check("reinstalled with the same code: the orchestrator stays as it is", status()?.pid === pid1 && status().running === true, JSON.stringify([pid1, status()?.pid]));

    edit(join(A, "bin", "flow-run.js"), "the run goes on with it`", "the run goes on with it (new code)`");
    bump(A, "9.9.9");
    const s1 = await wait(() => { const s = status(); return s?.running && s.pid !== pid1 && updates(s, "9.9.9").length ? s : null; });
    check("the package changed under it: a fresh process has the run", !!s1 && s1.pid !== pid1, JSON.stringify(status()?.events.slice(-4)));
    check("…the one of before is gone", await dead(pid1));
    check("…running the new code, and it says so in one event line", updates(s1, "9.9.9").length === 1 && updates(s1, "9.9.9")[0].what === "cohorte was updated to 9.9.9 — the run goes on with it (new code)", JSON.stringify(updates(s1, "9.9.9")));
    const log = readFileSync(d.json.detached.log, "utf8");
    check("…in the same log, which goes on", log.startsWith("# cohorte run") && /started —/.test(log) && log.includes("cohorte was updated to 9.9.9 — the run goes on with it (new code)"), log.slice(-600));
    check("the pause keeps its meaning: still paused, said once", s1?.paused === true && s1.events.filter((e) => /^paused/.test(e.what)).length === 1 && !s1.events.some((e) => /^resumed/.test(e.what)), JSON.stringify(s1?.events.map((e) => e.what)));
    const f1 = eng.flow.features.get(pid, h1.id);
    check("no checkpoint answered, no ticket cancelled or started: the ticket rests at the same CP1", f1?.phase === "cp1" && f1.checkpoint?.openedAt === opened && !eng.flow.controlRequest(pid, h1.id) && !eng.flow.features.get(pid, h2.id) && s1?.parallel === 1 && s1.orchestrator.state === "running", JSON.stringify([f1?.phase, f1?.checkpoint]));
    cli(["run", ep.id, "--resume", "--json"]);
    tr.update(h1.id, { status: "done" });
    check("the new process drives the run: resumed, the next ticket starts once what it depends on is merged", await wait(() => eng.flow.features.get(pid, h2.id)?.phase === "cp1"));

    // a run at a terminal (here: a pipe) is handed over too — its process waits for its successor and ends as it ends
    const hang = join(home, "hang-plan"); writeFileSync(hang, "");
    const g1 = make({ title: "Foreground updated", type: "tech" });
    const fg = spawn(process.execPath, [join(A, "bin", "cli.js"), "run", g1.id, "--json", "--project", proj], { env: fast, stdio: ["ignore", "pipe", "ignore"] });
    let outFg = ""; fg.stdout.on("data", (b) => { outFg += b; });
    const fgEnd = new Promise((r) => fg.on("exit", r));
    const fgStatus = () => cli(["run", g1.id, "--status", "--json"]).json?.run;
    await wait(() => fgStatus()?.running && eng.flow.features.get(pid, g1.id)?.driver?.pid);
    bump(A, "9.9.10");
    const s2 = await wait(() => { const s = fgStatus(); return s?.running && s.pid !== fg.pid ? s : null; });
    check("a foreground run: handed to a fresh process, the first one still there for its terminal", !!s2 && fg.exitCode === null && updates(s2, "9.9.10").length === 1, JSON.stringify(fgStatus()?.events.slice(-3)));
    const drv = eng.flow.features.get(pid, g1.id)?.driver?.pid; // the lead hangs: its drive is ended, so that the run rests
    if (drv) { try { process.kill(drv, "SIGKILL"); } catch { /* gone */ } }
    rmSync(hang);
    const fgCode = await Promise.race([fgEnd, nap(30000).then(() => "still running")]);
    let fgJson = null; try { fgJson = JSON.parse(outFg); } catch { /* not one document */ }
    check("…it ends as its successor ends, whose result is the only one printed", fgCode === 2 && fgJson?.run?.key === g1.id && fgJson.run.pid === null && updates(fgJson.run, "9.9.10").length === 1, `${fgCode} ${outFg.slice(0, 300)}`);

    // a version that does not start: the run goes on with the one it has
    const s3 = await wait(() => { const s = status(); return s?.running && updates(s, "9.9.10").length ? s : null; }); // the detached run followed 9.9.10 too
    writeFileSync(join(A, "bin", "cli.js"), "process.exit(7);\n");
    bump(A, "9.9.11");
    const s4 = await wait(() => { const s = status(); return updates(s, "9.9.11").length ? s : null; });
    await nap(2000);
    const s5 = status();
    check("a new version that does not start: said once, and the run goes on with the one it has", !!s3 && !!s4 && s5?.running === true && s5.pid === s3.pid && updates(s5, "9.9.11").length === 1
      && updates(s5, "9.9.11")[0].what === "cohorte was updated to 9.9.11, but that version did not take the run (exit 7) — it goes on with the one it has", JSON.stringify([s3?.pid, s5?.pid, updates(s5, "9.9.11")]));
    cli(["run", ep.id, "--cancel", "--json"]);
    check("--cancel still ends it", await dead(s5?.pid));

    // a detached drive chains the stages of one ticket in one process: the stage in flight ends as it is, the next is a fresh drive's
    const B = install("installed-b");
    const t = make({ title: "Drive updated", type: "tech" });
    via(B, ["take", t.id]);
    const wt = eng.flow.features.get(pid, t.id)?.worktree;
    mkdirSync(join(wt, "specs", "reports"), { recursive: true }); writeFileSync(join(wt, "specs", "reports", ".slow-review"), ""); // a review that lasts 4 s
    const ap = via(B, ["checkpoint", t.id, "approve", "--note", "ok", "--detach", "--json"]);
    const drive1 = ap.json?.detached?.pid;
    let changed = false;
    const end = await wait(() => {
      const f = eng.flow.features.get(pid, t.id);
      for (const r of eng.runs.forProject(pid)) if (r.meta.featureId === t.id && r.status === "running") for (const q of [...r.pending.values()]) {
        if (q.kind === "question" && !q.deciding) eng.runs.respond(r, q.requestId, "allow", Object.fromEntries(q.questions.map((v) => [v.question, v.options[0].label])));
      }
      if (!changed && f.stages.some((x) => x.stage === "review" && x.status === "running")) { // the review is in flight: cohorte is updated now
        changed = true;
        edit(join(B, "bin", "flow.js"), "out.line(`▶ ${s.stage}", "out.line(`▶ [new] ${s.stage}");
        bump(B, "9.9.9");
      }
      return f.checkpoint && !eng.flow.drivenElsewhere(f) ? f : null;
    }, 90000);
    const dlog = readFileSync(ap.json.detached.log, "utf8");
    check("the drive saw the update while its review ran", changed && !!end, JSON.stringify([changed, end?.phase, end?.checkpoint]));
    check("the stage in flight was not cut: one review, done", end?.stages.filter((x) => x.stage === "review").length === 1 && end.stages.find((x) => x.stage === "review").status === "done", JSON.stringify(end?.stages.map((x) => [x.stage, x.status])));
    check("the drive says it, once, in its log — which goes on", dlog.split("cohorte was updated to 9.9.9 — the next stage starts with it").length === 2 && dlog.startsWith("# cohorte checkpoint") && /\n# cohorte autopilot /.test(dlog), dlog.slice(-800));
    check("the stages before were started by the code it had, the next one by the new code", /▶ review/.test(dlog) && !/▶ \[new\] (build|review)/.test(dlog) && /▶ \[new\] verify/.test(dlog), dlog.slice(-800));
    check("…by a fresh process, and the first drive is gone", await dead(drive1) && end?.phase === "cp3" && !end.yielded, JSON.stringify([end?.phase, end?.yielded]));
  }

  console.log("a ticket `take` refuses is said once, never taken again at every tick (audit run-respawn-loop-untakeable-ticket)");
  {
    const tr = eng.flow.tracker(eng.flow.project(pid));
    const v = make({ title: "Not validated yet", type: "feature", need: "The office wants a monthly export", criteria: ["a file is produced"], status: "validate" });
    const ok = make({ title: "Beside it", type: "tech" });
    // 20 s: before the fix the run never ended (a `take` child a second, each refused)
    const r = spawnSync(process.execPath, [cliPath, "run", v.id, ok.id, "--parallel", "1", "--json", "--project", proj], { env, input: "", encoding: "utf8", timeout: 20000 });
    let run = null; try { run = JSON.parse(r.stdout).run; } catch { /* killed by the timeout */ }
    const row = (id) => run?.tickets.find((t) => t.id === id);
    check("a ticket still at CP0 (validate): the run ends by itself, exit 2 — it waits on a person", r.status === 2, `${r.status} ${r.signal} ${String(r.stderr).slice(-300)}`);
    check("…it was never taken: no feature, no `take` event, and its line says what to do", !eng.flow.features.get(pid, v.id) && row(v.id)?.state === "you" && /CP0/.test(row(v.id).error || "") && !run.events.some((e) => e.ticket === v.id && /take/.test(e.what)), JSON.stringify([row(v.id), run?.events.slice(-6)]));
    check("…and it holds no place: with --parallel 1 the ticket beside it was started", row(ok.id)?.phase === "cp1", JSON.stringify(row(ok.id)));
    tr.update(v.id, { status: "pr" }); // as pulled from the team's tracker: under way there, no feature here
    const s = cli(["run", v.id, "--json"]);
    check("a ticket the tracker shows under way with no feature here: failed, said, exit 1", s.code === 1 && s.json?.run.tickets[0].state === "failed" && /no feature here/.test(s.json.run.tickets[0].error || "") && !eng.flow.features.get(pid, v.id), `${s.code} ${JSON.stringify(s.json?.run.tickets[0])}`);
    tr.update(v.id, { status: "backlog" });
    const st = cli(["run", v.id, "--status", "--json"]).json?.run.tickets[0];
    check("validated since: ready, the old reason is not carried over it", st?.state === "ready" && st.error === null, JSON.stringify(st));

    // a take that is refused and leaves the ticket as it was (exit 1 or 5, no feature): once, then failed in this run
    const t = make({ title: "Refused take", type: "tech" });
    const takes = []; const lines = [];
    const out = { line: (x) => lines.push(String(x)), prompt: () => {}, result: () => {} };
    const { restOf, parked, whatOf } = require(join(root, "bin/flow.js"));
    const runVerb = require(join(root, "bin/flow-run.js")).runVerb;
    const go = (exit, log = "") => Promise.race([
      runVerb({ pos: [t.id], o: {}, eng, p: eng.flow.project(pid), out, ask: { interactive: false }, reader: { next: async () => "" }, ctx: {}, drives: join(home, "drives-refused"), history, confirm: async () => {}, UsageError: Error,
        detach: async ({ args, id, drives }) => { takes.push(args.join(" ")); if (log) { mkdirSync(drives, { recursive: true }); writeFileSync(join(drives, `${id}.log`), log); } return exit; }, drive: async () => ({}), restOf, parked, whatOf }),
      new Promise((res) => setTimeout(() => res("still looping"), 8000))]);
    const c1 = await go(1);
    check("a take that failed and left no feature: tried once, the run exits 1", c1 === 1 && takes.length === 1, JSON.stringify({ c1, takes: takes.length }));
    takes.length = 0;
    const c5 = await go(5);
    check("a take the gate asks a person for (exit 5): tried once, said, the run exits 1", c5 === 1 && takes.length === 1 && lines.some((l) => /take needs you at a terminal/.test(l)), JSON.stringify({ c5, takes: takes.length, last: lines.slice(-3) }));
    lines.length = 0;
    await go(5, `error: the project's gate asks before \`node scripts/new-feature.cjs ${t.id}\` (gate: ask — Cohorte gate: \`node scripts/new-feature.cjs\` runs \`scripts/new-feature.cjs\` (untracked), whose content is checked like a command: this worktree script is not on the default branch yet: confirm, or merge it) is a person's decision — a background drive never takes one\n`);
    check("…with the gate's reason and the command to type, whole", lines.some((l) => l.includes(`cohorte take ${t.id} — the project's gate asks: this worktree script is not on the default branch yet: confirm, or merge it`) && !l.includes("person's decision")), JSON.stringify(lines.slice(-3)));
  }

  console.log("COH-33: an answer that leaves a ticket at the same checkpoint is not asked again");
  {
    const t = make({ title: "Stuck at CP2", type: "tech" });
    const f = eng.flow.features.create(pid, t.id, t.title);
    f.rounds = 3; f.stages = [{ stage: "build", runId: "b", model: "sonnet", status: "stopped", costUsd: 0, startedAt: "", endedAt: "" }];
    eng.flow.features.phase(f, "cp2", { kind: "cp2", reason: "3 fix rounds and the preflight is still red", openedAt: new Date().toISOString() });
    let asked = 0; const lines = [];
    const out = { line: (x) => lines.push(String(x)), prompt: (x) => lines.push(String(x)), result: () => {} };
    // past 5 asks it is the loop: the ticket is abandoned behind the run's back so that the run ends either way
    const ask = { interactive: true, checkpoint: async () => {
      asked++; await new Promise((r) => setTimeout(r, 10));
      if (asked >= 5) { const g = eng.flow.features.get(pid, t.id); eng.flow.features.phase(g, "abandoned"); }
      return { action: "continue" };
    } };
    // a relayed answer that does not move the ticket (what an unchanged CP2 did before the fix)
    const detach = async () => 0;
    const runVerb = require(join(root, "bin/flow-run.js")).runVerb;
    const { restOf, parked, whatOf } = require(join(root, "bin/flow.js"));
    const p = eng.flow.project(pid);
    const code = await (
      runVerb({ pos: [t.id], o: {}, eng, p, out, ask, reader: { next: async () => "" }, ctx: {}, drives: join(home, "drives-coh33"), history, confirm: async () => {}, UsageError: Error, detach, drive: async () => ({}), restOf, parked, whatOf }));
    check("asked once, then the run exits 2 (waits on you)", asked === 1 && code === 2, JSON.stringify({ asked, code }));
    check("…saying the answer did not move it", lines.some((l) => /answering continue did not move .*preflight is still red — try correct\/reframe\/abandon/.test(l)), lines.slice(-5).join(" | "));
  }

  console.log("CP2 defer, asked by the run, is applied here and its review runs in the background (audit run-defer-refused)");
  {
    const t = make({ title: "Not converging", type: "tech" });
    const f = eng.flow.features.create(pid, t.id, t.title);
    f.rounds = 3; f.stages = [{ stage: "review", runId: "r", model: "sonnet", status: "done", costUsd: 0, startedAt: "", endedAt: "" }];
    eng.flow.features.phase(f, "cp2", { kind: "cp2", reason: "the review is not converging", openedAt: new Date().toISOString(), cause: "not-converging" });
    const sent = []; const confirmed = []; const lines = []; let asked = 0;
    const out = { line: (x) => lines.push(String(x)), prompt: () => {}, result: () => {} };
    // the second ask (the same CP2 again: what the refused background `checkpoint defer` left) ends the run
    const ask = { interactive: true, checkpoint: async () => { asked++; if (asked > 1) { eng.flow.features.phase(eng.flow.features.get(pid, t.id), "abandoned"); return null; } return { action: "defer", text: "" }; } };
    const { restOf, parked, whatOf } = require(join(root, "bin/flow.js"));
    // the background drive: `checkpoint <id> defer` is refused there (exit 5), `autopilot <id>` starts what is pending
    const detach = async ({ args }) => { sent.push(args.join(" ")); if (args[0] === "checkpoint") return 5; const g = eng.flow.features.get(pid, t.id); eng.flow.features.phase(g, "abandoned"); return 0; };
    await require(join(root, "bin/flow-run.js")).runVerb({ pos: [t.id], o: {}, eng, p: eng.flow.project(pid), out, ask, reader: { next: async () => "" }, ctx: {}, drives: join(home, "drives-defer"), history,
      confirm: async (what) => { confirmed.push(what); }, UsageError: Error, detach, drive: async () => ({}), restOf, parked, whatOf });
    const g = eng.flow.features.get(pid, t.id);
    check("defer is confirmed at the terminal, as `cohorte checkpoint <id> defer` is", confirmed.join() === `CP2 defer on ${t.id}`, JSON.stringify(confirmed));
    check("…recorded here as the person's: the DEFER-REST review is pending, CP2 is closed", g.pending?.stage === "review" && g.pending.decision === "cp2-defer" && /DEFER-REST/.test(g.pending.input) && !g.checkpoint, JSON.stringify([g.pending, g.checkpoint]));
    check("…and handed to the background as an autopilot drive, never as a `checkpoint defer` it would refuse", sent.join() === `autopilot ${t.id}` && asked === 1 && !lines.some((l) => /did not move/.test(l)), JSON.stringify({ sent, asked }));
  }

  console.log("what the run asks and a person decides: ship, merge, abandon — confirmed here, never without (audit T05-run-answer-untested)");
  {
    const { restOf, parked, whatOf } = require(join(root, "bin/flow.js"));
    const runVerb = require(join(root, "bin/flow-run.js")).runVerb;
    const fl = eng.flow;
    const stg = (stage) => ({ stage, runId: `${stage}-t05`, model: "sonnet", status: "done", costUsd: 0, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });
    /** One ticket, resting where `seed` puts its feature, run with a person at the board: what was confirmed, sent to the background, driven here. */
    const board = async (title, seed, { answers = [], typed = [], refuse = () => false }) => {
      const t = make({ title, type: "tech" });
      const f = fl.features.create(pid, t.id, t.title);
      f.stages = [stg("build")];
      seed(f);
      const confirmed = []; const sent = []; const driven = []; const lines = []; const at = []; let asked = 0; let read = 0;
      const end = () => { const g = fl.features.get(pid, t.id); if (!["abandoned", "done"].includes(g.phase)) fl.features.phase(g, "abandoned"); };
      const out = { line: (x) => lines.push(String(x)), prompt: (x) => lines.push(String(x)), result: () => {} };
      // past what the test answers, the ticket is ended behind the run's back so that the run ends either way
      const ask = { interactive: true, checkpoint: async () => { asked++; if (asked > answers.length) { end(); return null; } return answers[asked - 1]; } };
      const reader = { next: async () => { read++; if (read > typed.length) { end(); return ""; } return typed[read - 1]; } };
      // what the record says when the person is asked to confirm, and when the background drive is started
      const snap = () => { const g = fl.features.get(pid, t.id); return { phase: g.phase, pending: g.pending || null, checkpoint: g.checkpoint ? g.checkpoint.kind : null }; };
      const confirm = async (what) => { confirmed.push(what); at.push({ confirm: snap(), onFile: fl.human.entries(pid, t.id).map((e) => e.kind) }); if (refuse(confirmed.length)) throw new Error("refused: type yes to confirm"); };
      const detach = async ({ args }) => { sent.push(args.join(" ")); at.push({ detach: snap() }); end(); return 0; };
      const drive = async (_ctx, id, o) => { driven.push(`${id} ${o.mode}`); return {}; };
      const code = await Promise.race([
        runVerb({ pos: [t.id], o: {}, eng, p: fl.project(pid), out, ask, reader, ctx: {}, drives: join(home, `drives-t05-${t.id}`), history, confirm, UsageError: Error, detach, drive, restOf, parked, whatOf }),
        new Promise((res) => setTimeout(() => res("still running"), 20000))]);
      return { id: t.id, code, confirmed, sent, driven, lines, at, asked, kinds: () => fl.human.entries(pid, t.id).map((e) => e.kind), f: () => fl.features.get(pid, t.id) };
    };
    const cp3 = (f) => fl.features.phase(f, "cp3", { kind: "cp3", reason: "review and verification are clean — ready to ship", openedAt: new Date().toISOString() });
    const cp2 = (f) => fl.features.phase(f, "cp2", { kind: "cp2", reason: "3 fix rounds and the preflight is still red", openedAt: new Date().toISOString() });
    const pr = (f) => { f.pr = { number: 41, url: "https://example.test/pr/41", state: "OPEN", checks: "success" }; fl.features.phase(f, "pr"); };

    // CP3 approve: confirmed first, then recorded as the person's and left pending for the background drive
    const a = await board("Ship from the board", cp3, { answers: [{ action: "approve", text: "" }] });
    check("CP3 approve at the board is confirmed, once, as `cohorte checkpoint <id> approve` is", a.confirmed.join("|") === `CP3 — ship ${a.id} (opens the PR)`, JSON.stringify(a.confirmed));
    check("…asked before anything is recorded: still CP3, no approval on file", a.at[0]?.confirm?.phase === "cp3" && !a.at[0].confirm.pending && !a.at[0].onFile.includes("cp3-approve"), JSON.stringify(a.at[0]));
    check("…then the ship is the person's, on file, and pending for the background drive — never run here", a.at[1]?.detach?.phase === "shipping" && a.at[1].detach.pending?.stage === "ship" && a.kinds().includes("cp3-approve")
      && a.sent.join() === `autopilot ${a.id}` && !a.driven.length && !a.f().stages.some((x) => x.stage === "ship"), JSON.stringify([a.at[1], a.sent, a.kinds()]));
    check("…a decision of the person on the record", a.f().decisions.some((d) => d.by === "human" && /CP3 — ship it/.test(d.question) && d.chosen === "approve"));

    // …not confirmed: nothing ships, nothing is on file, and the run says why
    const b = await board("Ship refused", cp3, { answers: [{ action: "approve", text: "" }], refuse: () => true });
    check("CP3 approve not confirmed: still CP3, nothing pending, no approval on file, nothing sent to the background", b.confirmed.length === 1 && b.at.length === 1 && b.at[0].confirm.phase === "cp3" && !b.kinds().includes("cp3-approve") && !b.kinds().includes("answer")
      && !b.sent.length && !b.driven.length && !b.f().decisions.length && !b.f().pending && b.lines.some((l) => /refused: type yes to confirm/.test(l)), JSON.stringify([b.confirmed, b.at, b.kinds(), b.sent, b.f().phase]));
    check("…asked once, and the run ends waiting on the person (exit 2)", b.asked === 1 && b.code === 2 && b.f().phase === "cp3", JSON.stringify([b.asked, b.code, b.f().phase]));

    // the merge: only "merge" typed and then confirmed merges — "later" and a refused confirmation do not
    const m = await board("Merge from the board", pr, { typed: ["later", "merge", "m"], refuse: (n) => n === 1 });
    check("merge at the board: 'later' asks for no confirmation; 'merge' asks, each time", m.confirmed.join("|") === `Merge the PR of ${m.id}|Merge the PR of ${m.id}`, JSON.stringify(m.confirmed));
    check("…not confirmed: the PR stays open, no merge decision on file, nothing pending", m.at[0]?.confirm?.phase === "pr" && m.at[1]?.confirm?.phase === "pr" && !m.at[1].confirm.pending && !m.at[1].onFile.includes("merge"), JSON.stringify(m.at.slice(0, 2)));
    check("…confirmed: the merge is the person's, on file, and pending for the background drive", m.at[2]?.detach?.phase === "merging" && m.at[2].detach.pending?.stage === "merge" && m.kinds().filter((k) => k === "merge").length === 1 && m.sent.join() === `autopilot ${m.id}`, JSON.stringify([m.at[2], m.kinds(), m.sent]));
    check("…and no `gh pr merge` ran in this process", !eng.jobs.find(pid, "merge", m.id) && !(gh.read().merges || []).some((x) => x.number === 41));

    // abandon: confirmed, then applied and driven here (a person's decision, short)
    const x = await board("Abandon from the board", cp2, { answers: [{ action: "abandon", text: "" }] });
    check("abandon at the board is confirmed, then applied here", x.confirmed.join() === `Abandon ${x.id}` && x.at[0].confirm.phase === "cp2" && x.f().phase === "abandoned" && x.kinds().includes("abandon") && x.driven.join() === `${x.id} once` && !x.sent.length
      && x.f().decisions.some((d) => d.by === "human" && d.question === "Abandon the feature"), JSON.stringify([x.confirmed, x.at, x.kinds(), x.driven, x.sent]));
    const y = await board("Abandon refused", cp2, { answers: [{ action: "abandon", text: "" }], refuse: () => true });
    check("abandon not confirmed: the ticket stays at its CP2, nothing on file, exit 2", y.confirmed.length === 1 && y.f().phase === "cp2" && !y.kinds().includes("abandon") && !y.driven.length && !y.f().decisions.length && y.code === 2, JSON.stringify([y.confirmed, y.f().phase, y.kinds(), y.code]));
  }

  console.log("--follow: two questions in one batch — numbered, each acknowledged, a re-run asks only the open one (1.5.4)");
  {
    const { asker } = require(join(root, "bin/flow.js"));
    const x = { kind: "question", requestId: "rq", questions: [
      { question: "Which export format?", header: "format", options: [{ label: "CSV" }, { label: "XLSX" }] },
      { question: "Include archived rows?", header: "scope", options: [{ label: "yes" }, { label: "no" }] },
    ] };
    const r = { meta: { stage: "fix" } };
    let kept = null;
    const memo = { get: () => kept, set: (a) => { kept = { ...a }; } };
    // first --follow: the first answered, then the terminal closes (null) before the second
    const said1 = []; const in1 = ["2", null];
    const a1 = await asker({ next: async () => in1.shift() }, { prompt: (t) => said1.push(t), line: (t) => said1.push(t) }, true).pending(r, x, new Promise(() => {}), memo);
    const t1 = said1.join("");
    check("up front: 2 questions from fix, the first numbered 1/2", /2 questions from fix/.test(t1) && /\? 1\/2 \[fix\] format · Which export format\?/.test(t1), t1);
    check("the first answer is acknowledged as recorded 1/2, and kept", /recorded 1\/2/.test(t1) && a1 === null && kept?.["Which export format?"] === "XLSX", JSON.stringify({ a1, kept }));
    // re-run: only the open one is asked; the batch is sent whole
    const said2 = []; const in2 = ["1"];
    const a2 = await asker({ next: async () => in2.shift() }, { prompt: (t) => said2.push(t), line: (t) => said2.push(t) }, true).pending(r, x, new Promise(() => {}), memo);
    const t2 = said2.join("");
    check("a re-run says 1 already answered and asks only 2/2", /1 already answered/.test(t2) && !/Which export format/.test(t2) && /\? 2\/2 \[fix\]/.test(t2) && /recorded 2\/2 — sent/.test(t2), t2);
    check("…and returns both answers", a2?.behavior === "allow" && a2.answers["Which export format?"] === "XLSX" && a2.answers["Include archived rows?"] === "yes", JSON.stringify(a2));
  }

  console.log("an empty line is not an answer to a question: it is asked again (audit cli-typeahead-answers)");
  {
    const { asker } = require(join(root, "bin/flow.js"));
    const x = { kind: "question", requestId: "rq", questions: [{ question: "Which export format?", header: "format", options: [{ label: "CSV" }, { label: "XLSX" }] }] };
    // Enter pressed twice while the stage ran (read the instant the question is printed), then the answer
    const typed = ["", "   ", "2"]; const said = [];
    const a = await asker({ next: async () => typed.shift() }, { prompt: (t) => said.push(t), line: (t) => said.push(t) }, true).pending({ meta: { stage: "build" } }, x, new Promise(() => {}));
    check("the lines typed before the question was shown do not answer it with \"\"", a?.behavior === "allow" && a.answers["Which export format?"] === "XLSX", JSON.stringify(a));
    check("…each is answered by asking again", said.filter((t) => /an answer is needed \[1-2, or your own words\]/.test(t)).length === 2 && typed.length === 0, said.join(""));
    const multi = { kind: "question", requestId: "rm", questions: [{ question: "Which columns?", header: "cols", multiSelect: true, options: [{ label: "date" }, { label: "client" }] }] };
    const typed2 = [" , ", "1,2"];
    const m = await asker({ next: async () => typed2.shift() }, { prompt: () => {}, line: () => {} }, true).pending({ meta: { stage: "build" } }, multi, new Promise(() => {}));
    check("a multi-select too: nothing picked is asked again, never sent as no choice", JSON.stringify(m?.answers["Which columns?"]) === "[\"date\",\"client\"]", JSON.stringify(m));
    const closed = await asker({ next: async () => null }, { prompt: () => {}, line: () => {} }, true).pending({ meta: { stage: "build" } }, x, new Promise(() => {}));
    check("a terminal that closes still ends the question (null), it does not loop", closed === null);
  }

  console.log("CP1 in a terminal: the plan's assumptions, risks and open questions are shown before approve (audit PLAN-QUESTIONS-NOT-HONOURED)");
  {
    const { asker } = require(join(root, "bin/flow.js"));
    const f = { id: "f", checkpoint: { kind: "cp1", reason: "the lead still asks a question — …", openedAt: "t" }, decisions: [],
      plan: { summary: "A CSV button.", criteria: [{ id: "C1", text: "export works" }], coherence: [], assumptions: ["the file is UTF-8"], risks: ["large exports time out"], questions: ["One file or one per month?"] } };
    const said = [];
    const a = await asker({ next: async () => "approve" }, { prompt: (t) => said.push(t), line: (t) => said.push(t) }, true, { features: { get: () => f } }, { id: "p" }).checkpoint(f);
    const t = said.join("");
    check("the assumptions made on the developer's behalf are listed", /assumed on your behalf[^\n]*:\n    · the file is UTF-8/.test(t), t);
    check("…the risks too", /risks:\n    · large exports time out/.test(t), t);
    check("…and what the lead still asks, before the actions", /still asked by the lead[^\n]*:\n    · One file or one per month\?\n  approve \| correct \| abandon/.test(t) && a?.action === "approve", t);
  }

  console.log("the tracker mirror");
  {
    const pushes = []; let fail = false; let t = { id: "t1", status: "framing", key: null };
    const provider = { capabilities: { remote: true }, push: async (v) => { if (fail) throw new Error("down"); pushes.push([v.id, v.status, v.key]); return { key: "K-1" }; } };
    const fake = (pv) => ({ dataDir: join(home, "mirror"), flow: { provider: () => pv, project: () => ({}), tracker: () => ({ get: () => ({ ...t }), update: (_i, patch) => Object.assign(t, patch) }) } });
    const go = (pv = provider) => mirror.sync(fake(pv), { id: "p" }, "t1", history);
    check("a change is pushed, as a status the tracker has; the key it gave is kept", (await go()).pushed === "building" && t.key === "K-1", JSON.stringify(pushes));
    t.status = "building"; await go(); t.status = "checkpoint"; await go();
    check("framing → building → checkpoint: in progress all along, one push", pushes.length === 1, JSON.stringify(pushes));
    t.status = "pr"; const two = await Promise.all([go(), go()]);
    check("two at once: one push", pushes.length === 2 && pushes[1].join() === "t1,pr,K-1" && two.filter((r) => r.pushed).length === 1, JSON.stringify(pushes));
    fail = true; t.status = "done";
    check("a failure never throws: it is reported", (await go()).error === "down");
    fail = false;
    check("…and not tried again at every tick", (await go()).error === "down" && pushes.length === 2);
    check("a markdown provider: nothing pushed", (await go({ capabilities: { remote: false }, push: async () => { throw new Error("never"); } })).remote === false);
  }
} finally {
  // the drives are background processes: give them nothing to outlive (they end at CP1 by themselves)
}

if (failures) { console.error(`\ncli run: ${failures} failure(s)`); process.exit(1); }
console.log("\ncli run: all good");
process.exit(0);
