#!/usr/bin/env node
// End-to-end test of the company flow from a terminal — the CLI verbs (bin/flow.js) against the stand-ins for
// `claude` and `gh`, WITH a second engine (a host such as François, in-process here) on the same state the whole time:
//
//   ticket create → take (worktree + lead → CP1) → checkpoint approve (freeze → build + decider → review → fix asks
//   a security question: no terminal ⇒ parked at CP2, exit 3) → autopilot --interactive (CP2 continue, the question
//   answered on stdin, the host refused meanwhile: 409) → CP3 (stdin closed ⇒ exit 2) → checkpoint approve (ship → PR)
//   → merge → journal → done
//
// After each verb the host is asked what it sees: a change made in the terminal is visible to it.
//
//   node scripts/test-cli-flow.mjs        (needs engine/dist: npm run build:engine)

import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { standIns } from "./ci/flow-standins.mjs";
import { onTerminal, stoppable } from "./ci/terminal.mjs";
import { loadSchema, schemaName, validate } from "./ci/json-schema-lite.mjs";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));
const registry = require(join(root, "lib/registry.js"));
const dist = join(root, "engine/dist/src");
const { createEngine, watchState } = require(join(dist, "engine.js"));
const { OpError } = require(join(dist, "ops.js"));
const { TrackerError } = require(join(dist, "tracker.js"));

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, fn, ms = 20000) => {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) { last = await fn(); if (last) return last; await sleep(80); }
  check(`(timeout) ${what}`, false, JSON.stringify(last));
  return null;
};

// Every --json result is checked against its published schema (schemas/<name>.json, lib/schemas.js) as it comes.
const seenSchemas = new Set();
const conforms = (args, json) => {
  const name = schemaName(json);
  if (!name) { check(`cohorte ${args.filter((a) => !a.startsWith("--project")).slice(0, 3).join(" ")} --json carries a schema`, false, JSON.stringify(json).slice(0, 200)); return; }
  seenSchemas.add(name);
  const errs = validate(loadSchema(name), json);
  if (errs.length) check(`cohorte ${args.slice(0, 3).join(" ")} --json conforms to ${json.schema}`, false, errs.slice(0, 5).join("; "));
};

const { home, globalDir, storePath, proj, gh } = standIns("cohorte-cliflow-");
const env = { ...process.env, CLAUDE_CONFIG_DIR: globalDir, COHORTE_NO_VERSION_CHECK: "1" };
const cliPath = join(root, "bin", "cli.js");
/** One verb, to its end. stdin is a pipe (not a TTY) — what an agent's Bash call is: nothing is asked. */
const cli = (args, input = "", extra = {}) => {
  const r = spawnSync(process.execPath, [cliPath, ...args, "--project", proj], { env: { ...env, ...extra }, input, encoding: "utf8", timeout: 60000 });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* not --json */ }
  if (args.includes("--json")) conforms(args, json);
  return { code: r.status, out: r.stdout, err: r.stderr, json };
};
/** The JSON result at the end of a terminal's output (stdout and stderr are one stream there). */
const lastJson = (t) => { const i = t.lastIndexOf('{\n  "'); try { return JSON.parse(i >= 0 ? t.slice(i) : t); } catch { return null; } };
// A person at a terminal: the verb runs on a pseudo-terminal (scripts/ci/terminal.mjs), `input` typed into it.
const termArgs = (args, e = env) => [...onTerminal([process.execPath, cliPath, ...args]), { env: e }];
const term = (args, input = "", e = env) => {
  const [cmd, cargs, copts] = termArgs([...args, ...(args.includes("--project") ? [] : ["--project", proj])], e);
  const r = spawnSync(cmd, cargs, { ...copts, input, encoding: "utf8", timeout: 90000 });
  const out = (r.stdout || "").replace(/\r/g, "");
  const json = lastJson(out);
  if (args.includes("--json") && json) conforms(args, json);
  return { code: r.status, out, err: out, json };
};

// The host: a second engine on the same files, driven in-process. call/post keep the shape of its old HTTP routes
// ({ status, json }) so each check reads as what a host does.
const host = createEngine({ globalDir, by: "ui" });
// never host.flow.start(): its PR poll (every 60 s) would take a feature's lease in THIS process, which the synchronous
// verbs below then freeze before it can release it — each of them answers 4 on a machine slow enough to get there
const projectOf = (pid) => registry.get(globalDir, pid);
const route = async (path, method, b) => {
  const parts = path.replace(/^\/api\//, "").split("/");
  if (parts[0] === "inbox") return { items: host.flow.inbox() };
  const p = projectOf(parts[1]); const f = host.flow;
  const [, , what, ref, action] = parts;
  if (what === "tickets" && !ref) return method === "GET" ? { tracker: f.tracker(p).info, tickets: f.tracker(p).list(), adoptable: f.adoptable(p.id) } : [201, { ticket: f.createTicket(p.id, b) }];
  if (what === "tickets" && !action) { const t = f.tracker(p).get(ref); return t ? { ticket: t } : [404, { error: "unknown ticket" }]; }
  if (what === "tickets" && action === "decide") return { ticket: f.decideTicket(p.id, ref, b.action) };
  if (what === "features" && !action) return f.features.get(p.id, ref) ? f.detail(p.id, ref) : [404, { error: "unknown feature" }];
  if (what === "features" && action === "checkpoint") return { feature: f.checkpoint(p.id, ref, b) };
  if (what === "features" && action === "lead") { f.replyLead(p.id, ref, b.text); return [202, { ok: true }]; }
  if (what === "runs") {
    const run = host.runs.get(ref);
    if (!run) return [404, { error: "no such run" }];
    if (!action) return host.runs.view(run, 0);
    const parked = run.pending.get(String(b.requestId));
    if (parked && !host.runs.mine(run) && parked.kind === "permission") return [409, { error: "a terminal runs this command" }];
    return host.runs.respond(run, String(b.requestId), b.behavior, b.answers) ? { ok: true } : [404, { error: "no such pending request" }];
  }
  if (what === "settings") { f.settings.set(p.id, b); return { settings: f.settings.get(p.id) }; }
  if (what === "adopt") return { feature: await f.adopt(p.id, b.id) };
  if (what === "po") return [202, { run: host.runs.view(f.startPO(p.id, b), 0) }];
  throw new Error(`test host: no route ${method} ${path}`);
};
const call = async (path, { method = "GET", body } = {}) => {
  try { const r = await route(path, method, body); return Array.isArray(r) ? { status: r[0], json: r[1] } : { status: 200, json: r }; }
  catch (e) { if (e instanceof OpError) return { status: e.code, json: { error: e.message } }; if (e instanceof TrackerError) return { status: 400, json: { error: e.message } }; throw e; }
};
const post = (path, body = {}) => call(path, { method: "POST", body });
// what the host hears of writes it did not make
const notices = [];
const unwatch = watchState(globalDir, (projectId) => notices.push({ type: "flow", projectId }), 500);

try {
  const id = registry.add(globalDir, proj).project.id;
  const P = `/api/projects/${id}`;
  const T = "export-appointments-as-csv";

  console.log("ticket");
  {
    const need = join(home, "need.md");
    writeFileSync(need, "The office exports appointments by hand every week.\n");
    const refused = cli(["ticket", "create", "--title", "Export appointments as CSV", "--type", "feature", "--json"]);
    check("straight to the backlog (no CP0) is a person's decision: refused from a pipe, exit 5, with the command to type", refused.code === 5 && /type it yourself in a terminal/.test(refused.err), `${refused.code} ${refused.err}`);
    const c = term(["ticket", "create", "--title", "Export appointments as CSV", "--body-file", need, "--criteria", "a CSV downloads", "--type", "feature", "--json"], "yes\n");
    check("ticket create at a terminal (yes) → backlog, id from the title", c.code === 0 && c.json?.ticket.id === T && c.json.ticket.status === "backlog" && c.json.ticket.type === "feature", c.err || c.out);
    const seen = (await call(`${P}/tickets`)).json.tickets.find((t) => t.id === T);
    check("the host lists it, with the body as the need", seen && /by hand every week/.test(seen.need) && seen.criteria[0] === "a CSV downloads", JSON.stringify(seen));
    const ls = cli(["ticket", "list", "--json"]);
    check("ticket list --json", ls.code === 0 && ls.json.tickets.some((t) => t.id === T), ls.err);
    const sh = cli(["ticket", "show", T]);
    check("ticket show (human)", sh.code === 0 && sh.out.includes("Export appointments as CSV") && sh.out.includes("C1 a CSV downloads"), sh.out + sh.err);
    check("ticket show of an unknown id → exit 1", cli(["ticket", "show", "nope"]).code === 1);
    const page = (await post(`${P}/tickets`, { title: "Upgrade the runtime", need: "EOL" })).json.ticket;
    check("ticket move from a pipe → refused (exit 5)", cli(["ticket", "move", page.id, "rejected"]).code === 5);
    check("…a `no` at the terminal does nothing", term(["ticket", "move", page.id, "rejected"], "no\n").code === 5 && (await call(`${P}/tickets/${page.id}`)).json.ticket.status === "backlog");
    const mv = term(["ticket", "move", page.id, "rejected", "--json"], "yes\n");
    check("a ticket filed on the host is moved from the terminal", mv.code === 0 && mv.json.ticket.status === "rejected", mv.err);
    check("…and the host sees the move", (await call(`${P}/tickets/${page.id}`)).json.ticket.status === "rejected");
    check("a bad status is refused", cli(["ticket", "move", page.id, "nowhere"]).code === 1);
    const asAgent = { COHORTE_RUN_ID: "deadbeef", COHORTE_RUN_PROJECT: id };
    check("an agent of a cohorte run may read (ticket list)", cli(["ticket", "list", "--json"], "", asAgent).code === 0);
    const ag = cli(["ticket", "create", "--title", "Sneaky", "--status", "validate"], "", asAgent);
    check("…but never move the flow (exit 5)", ag.code === 5 && /agent of a cohorte run/.test(ag.err), ag.err);
  }

  console.log("take → lead → CP1");
  {
    check("the host has no feature yet", (await call(`${P}/features/${T}`)).status === 404);
    await sleep(1700); // one watch period: the host has seen the project as it was
    const before = notices.length;
    const t = cli(["take", T, "--json"]);
    const f = t.json?.feature;
    check("take → exit 2: CP1 waits for the developer", t.code === 2 && t.json.rest.waiting === "cp1", `${t.code} ${t.err}`);
    check("the worktree is a sibling on feature/<id>, the feature id is the ticket id", f && f.id === T && f.worktree === join(home, `app-${T}`) && f.branch === `feature/${T}` && existsSync(f.worktree), JSON.stringify(f && { id: f.id, w: f.worktree }));
    check("the lead's plan is on the record, and its words were printed", f && f.plan && f.plan.summary.includes("export endpoint") && /lead: Here is the plan/.test(t.err), t.err.slice(0, 400));
    check("the lead's consistency check is on the plan (COH-69)", f && f.plan && Array.isArray(f.plan.coherence) && f.plan.coherence.length === 1 && /audit line/.test(f.plan.coherence[0]), JSON.stringify(f && f.plan && f.plan.coherence));
    check("nothing in flight: the lease is released", f && !f.driver);
    const seen = (await call(`${P}/features/${T}`)).json;
    check("the host shows the feature at CP1", seen && seen.phase === "cp1" && seen.checkpoint.kind === "cp1", JSON.stringify(seen && seen.phase));
    check("the host can reach the lead run the CLI started", (await call(`${P}/runs/${f.leadRunId}`)).json?.meta?.role === "lead");
    check("the ticket moved to framing", (await call(`${P}/tickets/${T}`)).json.ticket.status === "framing");
    await until("the host got a change notice", async () => notices.slice(before).some((n) => n.type === "flow" && n.projectId === id));
    const calls = () => readFileSync(join(home, "claude-calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).argv.join(" "));
    check("the lead may read the web without asking (COH-60)", /--allowedTools WebFetch,WebSearch/.test(calls().at(-1)), calls().at(-1));
    check("taking it twice → error", cli(["take", T]).code === 1);
  }

  console.log("checkpoint approve → autopilot until a question nobody can answer here");
  {
    check("CP1 approve from a pipe needs the developer's own words (--note)", cli(["checkpoint", T, "approve"]).code === 1);
    check("…and an agent of a run may not relay it", cli(["checkpoint", T, "approve", "--note", "ok"], "", { COHORTE_RUN_ID: "x" }).code === 5);
    const a = cli(["checkpoint", T, "approve", "--note", "Looks right, go", "--json"]);
    check("exit 3: a question was parked", a.code === 3 && a.json?.rest.waiting === "question", `${a.code} ${a.err.slice(-600)}`);
    check("one line per stage start and end", /▶ build · sonnet/.test(a.err) && /✓ build · done/.test(a.err) && /✓ review · done/.test(a.err) && /▶ fix/.test(a.err), a.err);
    check("the decider settled the build question (printed)", /decider: Which validation library\? → zod \(Recommended\)/.test(a.err), a.err);
    const f = a.json?.feature;
    check("parked at CP2, the question in the reason, the fix stage stopped", f && f.phase === "cp2" && /admin role/.test(f.checkpoint.reason) && f.stages.at(-1).stage === "fix" && f.stages.at(-1).status === "stopped", JSON.stringify(f && { p: f.phase, c: f.checkpoint, s: f.stages.at(-1) }));
    check("the spec was frozen by the lead", /status: frozen/.test(readFileSync(join(f.worktree, "specs", `${T}.md`), "utf8")));
    check("the relayed approval is on the record, as relayed, in the developer's words", f?.decisions.some((d) => d.by === "remote" && d.header === "checkpoint" && d.chosen === "approve" && /Looks right, go/.test(d.rationale)), JSON.stringify(f?.decisions));
    const seen = (await call(`${P}/features/${T}`)).json;
    check("the host (which had it at CP1) now shows CP2", seen.phase === "cp2" && seen.decisions.some((d) => d.by === "decider"), seen.phase);
    check("the host's inbox shows the CP2", (await call("/api/inbox")).json.items.some((i) => i.kind === "cp2" && i.ref === T));
  }

  console.log("autopilot at a terminal: CP2, the question, CP3 — the host refused meanwhile");
  {
    const [cmd, cargs, copts] = termArgs(["autopilot", T, "--json", "--project", proj]);
    const child = spawn(cmd, cargs, { ...copts, stdio: ["pipe", "pipe", "pipe"] });
    let err = ""; let out = "";
    child.stdout.on("data", (d) => { const t = String(d).replace(/\r/g, ""); err += t; out += t; });
    const exited = new Promise((r) => child.on("close", r));
    const ASKED = /\? \[fix\] security · Should the export require the admin role\?\n  1\) Yes \(Recommended\)/;
    await until("the question the stopped fix left, asked first", async () => ASKED.test(err));
    check("…before the CP2 it opened", !/■ CP2/.test(err), err.slice(-500));
    writeFileSync(join((await call(`${P}/features/${T}`)).json.worktree, "specs", "reports", ".ask-again"), "");
    child.stdin.write("1\n");
    await until("the CP2 prompt", async () => /CP2 · .*\n[\s\S]*continue \| correct \| reframe \| abandon/.test(err));
    const cp2At = err.indexOf("■ CP2");
    child.stdin.write("continue\n");
    await until("a question of the running fix, asked here", async () => ASKED.test(err.slice(cp2At)));
    check("its options and the decider's reading are shown", /1\) Yes \(Recommended\)/.test(err.slice(cp2At)) && /handed to you/.test(err.slice(cp2At)), err.slice(-500));
    const seen = (await call(`${P}/features/${T}`)).json;
    check("while the fix runs, the host sees the feature leased to the terminal", seen.phase === "autopilot" && seen.driver && seen.driver.by === "cli", JSON.stringify(seen.driver));
    const ab = await post(`${P}/features/${T}/checkpoint`, { action: "abandon" });
    check("…and refuses to move it (409)", ab.status === 409 && /another process/.test(ab.json.error), JSON.stringify(ab));
    check("…the lead too", (await post(`${P}/features/${T}/lead`, { text: "hi" })).status === 409);
    child.stdin.write("1\n");
    await until("the CP3 prompt", async () => /■ CP3 · .*ready to ship/.test(err));
    check("CP3 lists what was decided on the developer's behalf", /decided on your behalf[\s\S]*Which validation library\? → zod/.test(err), err.slice(-600));
    child.stdin.end(); // no answer: the verb stops there
    const code = await exited;
    const res = lastJson(out);
    check("stdin closed at CP3 → exit 2, resting at cp3", code === 2 && res?.rest.waiting === "cp3", `${code} ${out.slice(0, 200)}`);
    check("the human answer is a decision on the record", res?.feature.decisions.some((d) => d.by === "human" && d.chosen === "Yes (Recommended)"));
    check("review then verify ran after the fix", /✓ review · done[\s\S]*✓ verify · done/.test(err.slice(err.indexOf("admin role"))), err.slice(-800));
    const ui3 = (await call(`${P}/features/${T}`)).json;
    check("the host shows CP3, nothing in flight", ui3.phase === "cp3" && !ui3.driver, JSON.stringify({ p: ui3.phase, d: ui3.driver }));
    check("the ticket waits in To validate · dev", (await call(`${P}/tickets/${T}`)).json.ticket.status === "checkpoint");
  }

  console.log("CP3 approve → PR → merge → done");
  {
    const no = cli(["checkpoint", T, "approve", "--json"]);
    check("shipping (CP3 approve) from a pipe → refused, exit 5", no.code === 5 && /person's decision/.test(no.err), `${no.code} ${no.err}`);
    const s = term(["checkpoint", T, "approve", "--json"], "yes\n");
    check("ship → PR open: exit 0", s.code === 0 && s.json?.rest.waiting === "pr" && s.json.feature.pr?.number === 7, `${s.code} ${s.err.slice(-400)}`);
    const shipped = readFileSync(join(home, "claude-calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).argv.join(" ")).filter((l) => /git push/.test(l));
    check("the ship, which holds the push, never reads the web (COH-60)", shipped.length > 0 && !shipped.some((l) => /WebFetch/.test(l)), shipped[0]);
    check("the host shows the PR", (await call(`${P}/features/${T}`)).json.phase === "pr" && (await call(`${P}/tickets/${T}`)).json.ticket.pr === "#7");
    check("merge from a pipe → refused", cli(["merge", T]).code === 5);
    const m = term(["merge", T, "--json"], "yes\n");
    check("merge → journal → done: exit 0", m.code === 0 && m.json?.feature.phase === "done", `${m.code} ${JSON.stringify(m.json?.rest)} ${m.err.slice(-400)}`);
    check("the ticket is done", m.json?.ticket.status === "done", JSON.stringify(m.json?.ticket?.status));
    check("the learn stage ran", m.json?.feature.stages.some((st) => st.stage === "learn" && st.status === "done"));
    // audit T02-merge-failure-path: what `gh pr merge` was called with — this feature's PR, the project's merge method
    check("gh merged this feature's PR, with the project's merge method (squash)", JSON.stringify(gh.read().merges) === JSON.stringify([{ number: 7, branch: `feature/${T}`, args: ["--squash"] }]), JSON.stringify(gh.read().merges));
    check("accept is not a verb any more", cli(["accept", T, "ok"]).code !== 0);
    const ui4 = (await call(`${P}/features/${T}`)).json;
    check("the host shows the feature done", ui4.phase === "done", ui4.phase);
  }

  console.log("the other way: the host's state in the terminal");
  {
    const t = (await post(`${P}/tickets`, { title: "Filed on the host", need: "x" })).json.ticket;
    const ls = cli(["ticket", "list", "--status", "backlog", "--json"]);
    check("a ticket filed on the host is listed by the CLI", ls.json?.tickets.some((x) => x.id === t.id));
    check("help lists the flow verbs", /cohorte autopilot <ticket>/.test(spawnSync(process.execPath, [cliPath, "--help"], { env, encoding: "utf8" }).stdout));
    const v = cli(["ticket", "create", "--title", "Remind patients", "--status", "validate", "--need", "No-shows cost an hour a day", "--value", "1 h/day",
      "--criteria", "a reminder goes out the day before", "--out-of-scope", "SMS", "--priority", "high", "--size", "S", "--requester", "Marie", "--json"]);
    check("ticket create --status validate: the PO's way, CP0 still applies", v.code === 0 && v.json?.ticket.status === "validate" && v.json.ticket.value === "1 h/day"
      && v.json.ticket.outOfScope[0] === "SMS" && v.json.ticket.priority === "high" && v.json.ticket.requester === "Marie", v.err || v.out);
    check("…the host's inbox shows the CP0", (await call("/api/inbox")).json.items.some((i) => i.kind === "cp0" && i.ref === v.json?.ticket.id));
    check("…and the requester validates it on the host", (await post(`${P}/tickets/${v.json?.ticket.id}/decide`, { action: "validate" })).json.ticket.status === "backlog");
  }

  console.log("--detach: a background drive — what the host may answer, what only a terminal may");
  {
    const S = "second-export";
    // prudent: the decider hands over the build's `visible` question too — one the host may answer
    await post(`${P}/settings`, { autonomy: "prudent" });
    term(["ticket", "create", "--title", "Second export", "--type", "feature"], "yes\n");
    const tk = cli(["take", S, "--json"]);
    check("take → CP1", tk.code === 2);
    // verify will ask a permission: only the terminal that runs it may grant one
    writeFileSync(join(tk.json.feature.worktree, "specs", "reports", ".ask-permission"), "");
    const t0 = Date.now();
    const d = cli(["checkpoint", S, "approve", "--detach", "--note", "approved, go", "--json"]);
    check("checkpoint approve --detach (CP1, relayed) returns at once, with its pid and log", d.code === 0 && d.json?.detached?.pid && existsSync(d.json.detached.log) && Date.now() - t0 < 15000, `${d.code} ${d.out} ${d.err}`);
    const log = d.json?.detached?.log;
    const item = await until("the build's visible question is in the host's inbox", async () => (await call("/api/inbox")).json.items.find((i) => i.kind === "question" && i.feature === S), 30000);
    const run = item && (await call(`${P}/runs/${item.ref}`)).json;
    const q = run?.pending?.[0];
    check("the host sees the parked question of a run another process drives", q && q.kind === "question" && /validation library/.test(q.questions[0].question) && !q.deciding, JSON.stringify(run?.pending));
    const st = cli(["autopilot", S, "--status", "--json"]);
    check("autopilot --status: the question it waits for, the drive running", st.code === 0 && st.json?.waiting.length === 1 && st.json.drive?.running === true, st.out.slice(0, 300));
    // 1.5.4: the detached drive records what it waits on — every observer reads it like a checkpoint
    const waitSt = await until("the feature records the question the detached drive waits on", async () => { const x = cli(["autopilot", S, "--status", "--json"]); return x.json?.feature?.waiting?.requestId === q?.requestId ? x : null; }, 30000);
    check("autopilot --status: rest is 'question', answered with --follow", waitSt?.json?.rest?.waiting === "question" && /cohorte autopilot second-export --follow/.test(waitSt.json.rest.reason), JSON.stringify(waitSt?.json?.rest));
    check("…and its text shows a Waiting for an answer block", /Waiting for an answer:[\s\S]*validation library/.test(cli(["autopilot", S, "--status"]).out));
    const r = q && await post(`${P}/runs/${item.ref}/respond`, { requestId: q.requestId, behavior: "allow", answers: { [q.questions[0].question]: ["zod (Recommended)"] } });
    check("the host answers it", r && r.status === 200, JSON.stringify(r?.json));
    const f2 = await until("the fix's SECURITY question parks the detached drive at CP2 — never answerable from elsewhere", async () => { const f = (await call(`${P}/features/${S}`)).json; return f.phase === "cp2" && !f.driver ? f : null; }, 30000);
    check("…marked answerAt: terminal (a host must not offer continue for it)", f2 && f2.checkpoint.answerAt === "terminal" && cli(["autopilot", S, "--status", "--json"]).json?.rest?.answerAt === "terminal", JSON.stringify(f2?.checkpoint));
    check("…the question in the reason, the fix stage stopped", f2 && /admin role/.test(f2.checkpoint.reason) && /only at the terminal/.test(f2.checkpoint.reason) && f2.stages.at(-1).stage === "fix" && f2.stages.at(-1).status === "stopped", JSON.stringify(f2 && { c: f2.checkpoint, s: f2.stages.at(-1) }));
    check("1.5.4: answered, the feature no longer waits on it", f2 && !(f2.waiting && f2.waiting.requestId === q?.requestId), JSON.stringify(f2?.waiting));
    check("the host's answer is on the record as remote — not as the developer's own", f2 && f2.decisions.some((x) => x.by === "remote" && x.chosen === "zod (Recommended)") && !f2.decisions.some((x) => x.by === "human" && x.chosen === "zod (Recommended)"), JSON.stringify(f2?.decisions));
    const text = log ? readFileSync(log, "utf8") : "";
    check("its log has the stages, the wait and the stop", /▶ build/.test(text) && /\? waiting for an answer \(build\)/.test(text) && /! fix asks: .*admin role/.test(text), text.slice(-800));
    // at a terminal: the security question the fix left, CP2 continue, verify's permission — then CP3
    const at = term(["autopilot", S], "1\ncontinue\ny\n");
    check("at its terminal: the security question and the permission are answered there, then CP3", at.code === 2 && /Should the export require the admin role\?/.test(at.out) && /verify asks to run Bash: docker compose up -d/.test(at.out) && /■ CP3/.test(at.out), at.out.slice(-900));
    check("CP3 lists the remote answer among what was decided on the developer's behalf", /decided on your behalf[\s\S]*validation library\? → zod \(Recommended\) \(answered from elsewhere\)/.test(at.out), at.out.slice(-600));
    await post(`${P}/settings`, { autonomy: "balanced" });
    check("CP3 approve --detach from a pipe → refused", cli(["checkpoint", S, "approve", "--detach"]).code === 5);
    // the old confirm token is gone: a `--driven` call has no authority at all, whatever file or env it brings
    mkdirSync(join(globalDir, "cohorte-ui", "drives", "confirm"), { recursive: true });
    writeFileSync(join(globalDir, "cohorte-ui", "drives", "confirm", "ab.ok"), "");
    const forged = cli(["checkpoint", S, "approve", "--driven"], "", { COHORTE_CONFIRM_TOKEN: "ab" });
    check("a forged --driven CP3 approve → refused (exit 5)", forged.code === 5 && (await call(`${P}/features/${S}`)).json.phase === "cp3", forged.err);
    check("…a forged --driven ticket straight to the backlog too", cli(["ticket", "create", "--title", "Forged", "--status", "backlog", "--driven"], "", { COHORTE_CONFIRM_TOKEN: "ab" }).code === 5);
    // the host last saw it mid-autopilot (it missed CP3): the terminal's approval is on file, so the move is not flagged
    const cached = host.flow.features.get(id, S); cached.phase = "autopilot"; cached.checkpoint = null;
    const sh = term(["checkpoint", S, "approve", "--detach", "--json"], "yes\n");
    check("CP3 approve --detach at a terminal: the terminal applies it, the background ships", sh.code === 0, `${sh.code} ${sh.out.slice(-400)}`);
    const fo = cli(["autopilot", S, "--follow", "--json"]);
    check("autopilot --follow prints the drive until it ends, then where it rests", fo.code === 0 && fo.json?.rest.waiting === "pr" && /▶ ship/.test(fo.out + fo.err), `${fo.code} ${JSON.stringify(fo.json?.rest)} ${fo.err.slice(-600)}`);
    const seenS = (await call(`${P}/features/${S}`)).json;
    check("a CP3 the host did not see, approved at a terminal, is not flagged", !seenS.integrity && ["shipping", "pr"].includes(seenS.phase), JSON.stringify({ i: seenS.integrity, p: seenS.phase }));
    const fs2 = fo.json?.feature;
    // audit T09-fake-gh-ignores-head: the PR is the one of this feature's branch — not the first feature's, merged above
    check("its PR is its own branch's: another number than the first feature's, and open — that one's merge is not its own", fs2?.pr?.number === 8 && fs2.pr.state === "OPEN" && fs2.pr.url.endsWith("/8")
      && gh.pr(`feature/${S}`)?.number === 8 && gh.pr(`feature/${T}`)?.state === "MERGED", JSON.stringify([fs2?.pr, gh.read().prs]));
    const humanLog = readFileSync(join(globalDir, "cohorte-ui", "human", `${id}.jsonl`), "utf8");
    check("the ship approval is the developer's, on the record and in the decision log", fs2?.decisions.some((x) => x.by === "human" && /CP3/.test(x.question)) && /"feature":"second-export","kind":"cp3-approve","by":"cli"/.test(humanLog), humanLog.slice(-400));
  }

  console.log("merge: red checks, a merge the forge refuses, then merge --detach");
  {
    const S = "second-export"; const branch = `feature/${S}`;
    const show = () => cli(["ticket", "show", S, "--json"]).json?.feature;
    // audit T01-gh-checks-mapping: a check of the PR fails on the forge — the next read says so, and the merge is refused
    gh.set(branch, { checks: [{ status: "COMPLETED", conclusion: "SUCCESS" }, { context: "ci/deploy", state: "ERROR" }] });
    const rd = cli(["autopilot", S, "--json"]);
    check("a red check on the PR is read as red", rd.code === 0 && rd.json?.feature?.pr?.checks === "failure" && rd.json.feature.phase === "pr", `${rd.code} ${JSON.stringify(rd.json?.feature?.pr)}`);
    const red = term(["merge", S, "--json"], "yes\n");
    check("merge with red checks → refused, nothing merged, the PR still open", red.code === 1 && /the PR checks are red/.test(red.out) && show()?.phase === "pr" && gh.pr(branch).state === "OPEN" && gh.read().merges.length === 1, `${red.code} ${red.out.slice(-300)}`);
    gh.set(branch, { checks: null });
    check("green again once the forge says so", cli(["autopilot", S, "--json"]).json?.feature?.pr?.checks === "success");
    // audit T02-merge-failure-path: `gh pr merge` exits 1 — the feature goes back to its PR with what gh said, free to be merged again
    gh.set(branch, { refuse: "GraphQL: Pull Request is not mergeable (mergePullRequest)" });
    const nm = term(["merge", S, "--json"], "yes\n");
    const after = show();
    check("a merge the forge refuses: back at the PR, with what gh said", after?.phase === "pr" && /the merge failed:[\s\S]*Pull Request is not mergeable/.test(after.error || ""), `${nm.code} ${JSON.stringify([after?.phase, after?.error])}`);
    check("…and the verb says so: exit 1, the reason in its result — not '→ pr', exit 0, as if there were nothing left to do", nm.code === 1 && nm.json?.rest?.waiting === "pr" && /the merge failed:[\s\S]*not mergeable/.test(nm.json.rest.reason || ""), `${nm.code} ${JSON.stringify(nm.json?.rest)}`);
    check("…no driver left, no lease, and the PR was not merged", after && !after.driver && !existsSync(join(globalDir, "cohorte-ui", "leases", id, `${S}.lock`)) && gh.pr(branch).state === "OPEN" && gh.read().merges.length === 1, JSON.stringify([after?.driver, gh.pr(branch)]));
    check("…the host reads the same", (await call(`${P}/features/${S}`)).json.phase === "pr");
    gh.set(branch, { refuse: null });
    // audit T06-pending-resume-branches: the CLI's own deferred merge — decided here, carried out by the background drive
    check("merge --detach from a pipe → refused", cli(["merge", S, "--detach"]).code === 5 && show()?.phase === "pr");
    const md = term(["merge", S, "--detach", "--json"], "yes\n");
    check("merge --detach at a terminal: confirmed here, returns at once with the background drive", md.code === 0 && md.json?.detached?.pid > 0, `${md.code} ${md.out.slice(-400)}`);
    const fin = await until("the background drive merges, writes the journal and closes the ticket", async () => { const f = show(); return f?.phase === "done" ? f : null; }, 60000);
    check("…merged by the drive (the merge decision on file, nothing left pending, not flagged)", fin && !fin.pending && !fin.integrity && fin.pr?.state === "MERGED" && fin.stages.some((x) => x.stage === "learn" && x.status === "done")
      && /"feature":"second-export","kind":"merge","by":"cli"/.test(readFileSync(join(globalDir, "cohorte-ui", "human", `${id}.jsonl`), "utf8")), JSON.stringify(fin && { p: fin.pending, i: fin.integrity, pr: fin.pr }));
    const merges = gh.read().merges;
    check("…its own PR, and no other: two PRs, two merges", merges.length === 2 && merges[1].number === 8 && merges[1].branch === branch && merges[1].args.join() === "--squash" && merges[0].number === 7, JSON.stringify(merges));
    check("the ticket is done", cli(["ticket", "show", S, "--json"]).json?.ticket?.status === "done");
  }

  console.log("adopt: work from a plain Claude Code session joins the flow");
  {
    const wt = join(home, "app-plain-spec");
    spawnSync("git", ["-C", proj, "worktree", "add", "-q", "-b", "feature/plain-spec", wt]);
    writeFileSync(join(wt, "specs", "plain-spec.md"), "---\nfeature_id: plain-spec\ntitle: Plain spec\nstatus: frozen\n---\n## 9. DoD\n- [ ] C1 works\n");
    writeFileSync(join(proj, "specs", "draft-one.md"), "---\nfeature_id: draft-one\ntitle: Draft one\nstatus: draft\n---\n");
    const ls = cli(["ticket", "list", "--json"]);
    const a = ls.json?.adoptable || [];
    check("ticket list shows the specs no feature follows (the worktree's)", a.some((x) => x.id === "plain-spec" && x.worktree === wt && x.status === "frozen") && a.some((x) => x.id === "draft-one"), JSON.stringify(a));
    check("…and so does the host", ((await call(`${P}/tickets`)).json.adoptable || []).some((x) => x.id === "plain-spec"));
    check("a draft is not adopted", cli(["adopt", "draft-one"]).code === 1);
    const ad = cli(["adopt", "plain-spec", "--json"]);
    check("adopt a frozen spec → CP2, continue builds it", ad.code === 2 && ad.json?.feature.phase === "cp2" && /continue runs build next/.test(ad.json.feature.checkpoint.reason) && ad.json.feature.worktree === wt, `${ad.code} ${ad.err} ${JSON.stringify(ad.json?.feature?.checkpoint)}`);
    check("…its ticket is created with the same id", ad.json?.ticket?.id === "plain-spec" && ad.json.ticket.status === "building", JSON.stringify(ad.json?.ticket));
    check("…the host shows the feature", (await call(`${P}/features/plain-spec`)).json.phase === "cp2");
    check("adopting it twice → error", cli(["adopt", "plain-spec"]).code === 1);
    // a frozen spec in the main checkout only: refused — the stages would run (and commit) on the default branch
    writeFileSync(join(proj, "specs", "main-only.md"), "---\nfeature_id: main-only\ntitle: Main only\nstatus: frozen\n---\n");
    const mo = cli(["adopt", "main-only"]);
    check("a spec only in the main checkout is not adopted (never on the default branch)", mo.code === 1 && /main checkout/.test(mo.err), mo.err);
    // reviewed and verified in a plain session, in its worktree: the host adopts it, straight to CP3
    const pw = join(home, "app-page-spec");
    spawnSync("git", ["-C", proj, "worktree", "add", "-q", "-b", "feature/page-spec", pw]);
    const R = (n, v) => writeFileSync(join(pw, "specs", "reports", n), JSON.stringify(v));
    mkdirSync(join(pw, "specs", "reports"), { recursive: true });
    writeFileSync(join(pw, "specs", "page-spec.md"), "---\nfeature_id: page-spec\ntitle: Page spec\nstatus: frozen\n---\n## 9. DoD\n- [x] C1 works\n");
    R("page-spec.readiness.json", { verdict: "READY" }); R("page-spec.build.json", { id: "page-spec", surfaces: { api: "ok" }, dead: [] });
    R("page-spec.verdict.json", { verdict: "SHIP", blocking: 0, severity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 }, unreviewed: [] }); R("page-spec.verify.json", { verdict: "PASS" });
    const pa = await post(`${P}/adopt`, { id: "page-spec" });
    check("the host's Adopt on a reviewed + verified spec → CP3", pa.status === 200 && pa.json.feature.phase === "cp3" && pa.json.feature.worktree === pw, JSON.stringify(pa.json));
    check("…and the CLI sees it", cli(["ticket", "show", "page-spec", "--json"]).json?.feature?.phase === "cp3");
    // a refused transition gives the lease back (replyLead used to keep it on every refusal)
    const lr = await post(`${P}/features/page-spec/lead`, { text: "hello" });
    check("a refused lead reply (not in a conversation) → 409, and the lease is released", lr.status === 409 && !existsSync(join(globalDir, "cohorte-ui", "leases", id, "page-spec.lock")), JSON.stringify(lr));
    check("…the CLI's too", cli(["lead", "page-spec", "--note", "x"]).code !== 0 && !existsSync(join(globalDir, "cohorte-ui", "leases", id, "page-spec.lock")));
    // adopting a shipped spec over a dead (abandoned) record the host has cached is not "changed outside cohorte"
    const rw = join(home, "app-revived");
    spawnSync("git", ["-C", proj, "worktree", "add", "-q", "-b", "feature/revived", rw]);
    writeFileSync(join(rw, "specs", "revived.md"), "---\nfeature_id: revived\ntitle: Revived\nstatus: frozen\n---\n");
    check("adopt revived → CP2", cli(["adopt", "revived"]).code === 2);
    check("…abandoned at a terminal", term(["checkpoint", "revived", "abandon", "--json"], "yes\n").json?.feature?.phase === "abandoned");
    check("the host has it abandoned", (await call(`${P}/features/revived`)).json.phase === "abandoned");
    writeFileSync(join(rw, "specs", "revived.md"), "---\nfeature_id: revived\ntitle: Revived\nstatus: shipped\n---\n");
    const rv = cli(["adopt", "revived", "--json"]);
    const seenR = (await call(`${P}/features/revived`)).json;
    check("re-adopted once shipped → waits at its PR, not flagged", rv.code === 0 && seenR.phase === "pr" && !seenR.integrity, `${rv.code} ${JSON.stringify({ p: seenR.phase, i: seenR.integrity })} ${rv.err.slice(-300)}`);
  }

  console.log("/cohorte-plan in a plain session: take --no-lead, the session freezes, checkpoint approve");
  {
    const L = "session-led";
    term(["ticket", "create", "--title", "Session led", "--type", "feature"], "yes\n");
    const t = cli(["take", L, "--no-lead", "--json"]);
    const wt = t.json?.feature?.worktree;
    check("take --no-lead: the worktree and the record, no lead run, exit 0", t.code === 0 && t.json.feature.phase === "framing" && !t.json.feature.leadRunId && wt && existsSync(wt), `${t.code} ${t.err}`);
    writeFileSync(join(wt, "specs", `${L}.md`), `---\nfeature_id: ${L}\ntitle: Session led\nstatus: draft\n---\n`);
    check("approve on a draft is refused", cli(["checkpoint", L, "approve", "--note", "go"]).code === 1);
    writeFileSync(join(wt, "specs", `${L}.md`), `---\nfeature_id: ${L}\ntitle: Session led\nstatus: frozen\n---\n## 9. DoD\n- [x] C1 works\n`);
    const a = cli(["checkpoint", L, "approve", "--note", "the developer said: approved", "--json"]);
    check("approve on the frozen spec starts the autopilot (here: parked at the fix question)", a.code === 3 && /▶ build/.test(a.err) && a.json?.feature.phase === "cp2", `${a.code} ${a.err.slice(-400)}`);
  }

  console.log("a record edited outside cohorte never ships");
  {
    // page-spec sits at CP3 (adopted above); the host has it cached. An agent rewrites its JSON: shipped, pending ship.
    const fpath = join(globalDir, "cohorte-ui", "features", id, "page-spec.json");
    const rec = JSON.parse(readFileSync(fpath, "utf8"));
    writeFileSync(fpath, JSON.stringify({ ...rec, phase: "shipping", checkpoint: null, pending: { stage: "ship", at: new Date().toISOString(), by: "cli" } }));
    const seen = (await call(`${P}/features/page-spec`)).json;
    check("the host flags it: changed outside cohorte", seen.integrity && /changed outside cohorte/.test(seen.integrity.reason), JSON.stringify(seen.integrity));
    const drv = cli(["autopilot", "page-spec", "--driven", "--json"]);
    check("…and a drive refuses to start the ship stage on it", drv.code !== 0 && !(cli(["ticket", "show", "page-spec", "--json"]).json?.feature?.stages || []).some((x) => x.stage === "ship"), `${drv.code} ${drv.err.slice(-300)}`);
    // an agent of a run that scrubs its env still runs below a cohorte run: the CLI walks its ancestry
    process.env.COHORTE_TEST_CLI = cliPath; process.env.COHORTE_TEST_PROJECT = proj;
    process.env.CLAUDE_CONFIG_DIR = globalDir;
    const po = await post(`${P}/po`, { text: "CALL_COHORTE please" });
    const out = await until("the agent tried the CLI", async () => { const v = (await call(`${P}/runs/${po.json.run.id}`)).json; const t = (v.events || []).map((e) => e.text || "").join("\n"); return /cli exit/.test(t) ? t : null; }, 20000);
    check("env scrubbed of COHORTE_RUN_ID, the CLI still refuses an agent of a run (its ancestry)", out && /cli exit 5 .*inside a cohorte run/.test(out), out);
    delete process.env.CLAUDE_CONFIG_DIR;
  }

  console.log("take-over: a stuck lease");
  {
    // a lease whose holder is gone: the pid of a live process, but not the one that took it (a reboot reused it)
    const leaseDir = join(globalDir, "cohorte-ui", "leases", id);
    mkdirSync(leaseDir, { recursive: true });
    writeFileSync(join(leaseDir, "plain-spec.lock"), JSON.stringify({ pid: process.pid, start: 1000, by: "cli", at: "2020-01-01T00:00:00Z", token: "x" }));
    check("a lease whose pid now names another process is stale: the host may act", (await post(`${P}/features/plain-spec/checkpoint`, { action: "reframe", text: "x" })).status !== 409);
    const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    const startOf = require(join(dist, "proc.js")).startOf;
    await sleep(300);
    writeFileSync(join(leaseDir, "plain-spec.lock"), JSON.stringify({ pid: sleeper.pid, start: startOf(sleeper.pid), by: "cli", at: new Date().toISOString(), token: "y" }));
    const held = await post(`${P}/features/plain-spec/checkpoint`, { action: "continue" });
    check("a live holder (pid AND start time match) keeps it: 409", held.status === 409 && /take-over/.test(held.json.error), JSON.stringify(held));
    check("take-over from a pipe → refused", cli(["take-over", "plain-spec"]).code === 5);
    const to = term(["take-over", "plain-spec", "--json"], "yes\n");
    check("take-over at a terminal clears it", to.code === 0 && to.json?.was?.pid === sleeper.pid && !existsSync(join(leaseDir, "plain-spec.lock")), to.out.slice(-300));
    // audit T04-takeover-assert-cannot-fail: the flag is there before, the command succeeded, and its result says what it left
    const flagged = cli(["ticket", "show", "page-spec", "--json"]).json?.feature;
    check("page-spec still carries its integrity flag and the forged pending ship", /changed outside cohorte/.test(flagged?.integrity?.reason || "") && flagged.pending?.stage === "ship" && flagged.phase === "shipping", JSON.stringify(flagged && { i: flagged.integrity, p: flagged.pending, ph: flagged.phase }));
    const to2 = term(["take-over", "page-spec", "--json"], "yes\n");
    const tf = to2.json?.feature;
    check("take-over also clears an integrity flag (a person looked): exit 0, the flag and the forged pending gone, CP2", to2.code === 0 && tf?.id === "page-spec" && tf.integrity === null && tf.pending === null
      && tf.phase === "cp2" && /taken over/.test(tf.checkpoint?.reason || "") && to2.json.was === null, `${to2.code} ${JSON.stringify(tf && { i: tf.integrity, p: tf.pending, ph: tf.phase, c: tf.checkpoint })} ${to2.out.slice(-300)}`);
    check("…on disk too, and no ship stage ever ran on the forged record", (() => { const g = cli(["ticket", "show", "page-spec", "--json"]).json?.feature; return g && !g.integrity && !g.pending && g.phase === "cp2" && !g.stages.some((x) => x.stage === "ship"); })());
    const ab = term(["checkpoint", "page-spec", "abandon", "--json"], "yes\n");
    check("…and the feature answers a person again (no 'changed outside cohorte' refusal)", ab.code === 0 && ab.json?.feature?.phase === "abandoned" && !/changed outside cohorte/.test(ab.out), `${ab.code} ${ab.out.slice(-300)}`);
    sleeper.kill();
  }

  console.log("watch, pause, cancel, resume");
  {
    const W = "third-export";
    // watch: a read-only NDJSON stream, started before anything happens to the feature
    const lines = [];
    const watcher = spawn(process.execPath, [cliPath, "watch", "--json", "--interval", "250", "--project", proj], { env, stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    watcher.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { const l = buf.slice(0, i); buf = buf.slice(i + 1); if (l.trim()) lines.push(JSON.parse(l)); } });
    await until("watch says hello", async () => lines.find((x) => x.type === "hello"), 15000);
    await post(`${P}/settings`, { autonomy: "prudent" }); // the build's question is handed over: the stage stays in flight
    term(["ticket", "create", "--title", "Third export", "--type", "feature"], "yes\n");
    check("pause on a feature with no autopilot → exit 1", cli(["autopilot", "second-export", "--pause"]).code === 1);
    const tk = cli(["take", W, "--json"]);
    check("take → CP1", tk.code === 2, tk.err);
    // watch samples the state every --interval: let it see CP1 open before it closes (a person takes longer than 250 ms)
    await until("watch sees CP1 open", async () => lines.find((x) => x.type === "checkpoint" && x.feature === W && x.checkpoint.kind === "cp1" && x.state === "opened"), 15000);
    const d = cli(["checkpoint", W, "approve", "--detach", "--note", "go", "--json"]);
    check("CP1 approve --detach", d.code === 0 && d.json?.detached?.pid, d.err);
    await until("the build waits on its question", async () => (await call("/api/inbox")).json.items.find((i) => i.kind === "question" && i.feature === W), 30000);
    // pause: filed, applied when the stage in flight ends
    const pz = cli(["autopilot", W, "--pause", "--json"]);
    check("--pause while a stage runs: requested, not applied yet (exit 0)", pz.code === 0 && pz.json?.action === "pause" && pz.json.state === "requested", pz.out + pz.err);
    const sz = cli(["autopilot", W, "--status", "--json"]);
    check("…--status shows the pending request (control.action pause)", sz.json?.control?.action === "pause" && !!sz.json.control.at, JSON.stringify(sz.json?.control));
    await until("…and watch reports it on the feature", async () => lines.find((x) => x.type === "feature" && x.feature.id === W && x.feature.control?.action === "pause"), 10000);
    const rz = cli(["autopilot", W, "--resume", "--json"]);
    check("--resume before it applies: the pause is withdrawn", rz.code === 0 && rz.json?.state === "withdrawn", rz.out + rz.err);
    check("…the feature never left the autopilot", (await call(`${P}/features/${W}`)).json.phase === "autopilot");
    check("…and --status shows no pending request any more", cli(["autopilot", W, "--status", "--json"]).json?.control === null);
    // cancel: the driver (the detached process) stops the run at once
    const cz = cli(["autopilot", W, "--cancel", "--json"]);
    check("--cancel: applied by the driver, the feature at CP2 (exit 0)", cz.code === 0 && cz.json?.state === "applied" && cz.json.feature?.checkpoint?.kind === "cp2" && /cancelled/.test(cz.json.feature.checkpoint.reason), cz.out + cz.err);
    const fc = (await call(`${P}/features/${W}`)).json;
    check("…the stage in flight was stopped", fc.stages.at(-1).stage === "build" && fc.stages.at(-1).status === "stopped", JSON.stringify(fc.stages.at(-1)));
    check("--resume from a pipe without --note → refused, as CP2 continue is", cli(["autopilot", W, "--resume"]).code === 1);
    check("an agent of a cohorte run may not pause", cli(["autopilot", W, "--pause"], "", { COHORTE_RUN_ID: "r1" }).code === 5);
    // resume in the background: the build runs again and waits on its question; a pause now applies when it ends
    const rd = cli(["autopilot", W, "--resume", "--detach", "--note", "go on", "--json"]);
    check("--resume --detach --note: CP2 continue in the background", rd.code === 0 && rd.json?.detached?.pid, rd.out + rd.err);
    const item = await until("the second build waits on its question", async () => (await call("/api/inbox")).json.items.find((i) => i.kind === "question" && i.feature === W), 30000);
    const p2 = cli(["autopilot", W, "--pause", "--json"]);
    check("--pause: requested", p2.json?.state === "requested", p2.out + p2.err);
    const q = item && (await call(`${P}/runs/${item.ref}`)).json.pending?.[0];
    if (q) await post(`${P}/runs/${item.ref}/respond`, { requestId: q.requestId, behavior: "allow", answers: { [q.questions[0].question]: ["zod (Recommended)"] } });
    const fp = await until("the pause applies when the build ends: CP2, paused", async () => { const f = (await call(`${P}/features/${W}`)).json; return f.phase === "cp2" && /paused/.test(f.checkpoint?.reason || "") ? f : null; }, 30000);
    check("…the build finished (done), no review was started", fp && fp.stages.at(-1).stage === "build" && fp.stages.at(-1).status === "done", JSON.stringify(fp?.stages.at(-1)));
    await post(`${P}/settings`, { autonomy: "balanced" });
    const re = cli(["autopilot", W, "--resume", "--note", "go on", "--json"]);
    check("--resume --note: the autopilot goes on from the pause (review → fix; the fix's security question parks it: exit 3)", re.code === 3 && re.json?.feature?.stages.some((x) => x.stage === "review"), `${re.code} ${re.err.slice(-300)}`);
    await sleep(800);
    watcher.kill("SIGTERM");
    await new Promise((r) => watcher.once("exit", r));
    const evs = lines.filter((x) => x.project?.root === proj || x.type === "hello");
    const mine = (x) => x.feature === W || x.feature?.id === W || x.ticket?.id === W || x.item?.feature === W;
    check("watch: every line is a cohorte.watch-event/1", lines.length > 3 && lines.every((x) => x.schema === "cohorte.watch-event/1"), JSON.stringify(lines.slice(0, 2)));
    // audit T12-watch-order-assertion: a schema counts as seen where a line was validated against it (the
    // autopilot-control results above went through cli(), which records theirs)
    let conformed = 0;
    for (const x of lines) { const errs = validate(loadSchema("watch-event"), x); if (errs.length) { check(`watch ${x.type} conforms`, false, errs.join("; ")); break; } conformed += 1; }
    if (lines.length && conformed === lines.length) seenSchemas.add("watch-event");
    check("watch: the ticket appeared", evs.some((x) => x.type === "ticket" && x.ticket.id === W && x.previous === null));
    check("watch: CP1 opened, then closed", evs.some((x) => x.type === "checkpoint" && x.feature === W && x.checkpoint.kind === "cp1" && x.state === "opened") && evs.some((x) => x.type === "checkpoint" && x.feature === W && x.checkpoint.kind === "cp1" && x.state === "closed"));
    check("watch: the build stage ran, then was stopped", evs.some((x) => x.type === "stage" && x.feature === W && x.stage === "build" && x.status === "running") && evs.some((x) => x.type === "stage" && x.feature === W && x.stage === "build" && x.status === "stopped"));
    check("watch: the question waited, then no longer", evs.some((x) => x.type === "waiting" && x.state === "added" && x.item.kind === "question" && x.item.feature === W) && evs.some((x) => x.type === "waiting" && x.state === "resolved" && x.item.feature === W));
    check("watch: the cancel's CP2 opened", evs.some((x) => x.type === "checkpoint" && x.feature === W && x.checkpoint.kind === "cp2" && /cancelled/.test(x.checkpoint.reason)));
    // audit T12-watch-order-assertion: the order is what a driver acts on. watch samples the state every --interval, so
    // a phase shorter than that may be skipped — never reordered, repeated out of turn or made up: what it reports is
    // the scenario above with gaps, each event names the phase reported before it, and it ends where the feature rests
    const fev = evs.filter((x) => x.type === "feature" && mine(x));
    const phases = fev.map((x) => x.feature.phase).filter((ph, i, all) => ph !== all[i - 1]);
    const scenario = ["provisioning", "framing", "cp1", "freezing", "autopilot", "cp2", "autopilot", "cp2", "autopilot", "cp2"]; // take · approve · cancel · resume · pause · resume · the fix's question
    let at = 0;
    const inOrder = phases.every((ph) => { const i = scenario.indexOf(ph, at); at = i + 1; return i >= 0; });
    check("watch: feature phases in order — the scenario's, none out of turn", inOrder && phases.length >= 3, phases.join(","));
    // (the pause's CP2 is answered within a tick or two: it may be one of the gaps — the cancel's, resumed four verbs later, is not)
    const seenPh = phases.filter((ph) => ["cp1", "autopilot", "cp2"].includes(ph)).join();
    check("…what lasts is there: CP1, the autopilot, the cancel's CP2, the autopilot again, and a CP2 at the end", seenPh.startsWith("cp1,autopilot,cp2,autopilot,cp2"), phases.join(","));
    check("…each event names the phase reported before it (the first: none)", fev.length > 0 && fev[0].previous === null && fev.every((x, i) => i === 0 || x.previous?.phase === fev[i - 1].feature.phase), JSON.stringify(fev.map((x) => [x.previous?.phase ?? null, x.feature.phase])));
    check("…and the last one is where the feature rests", phases.at(-1) === "cp2" && (await call(`${P}/features/${W}`)).json.phase === "cp2", phases.join(","));
    // the question it was parked on: asked at the terminal with its options, before the CP2 prompt — never from a pipe
    const parkedQ = ((await call(`${P}/features/${W}`)).json.questions || []).filter((k) => !k.answers);
    const sq = parkedQ[0]?.questions?.[0];
    check("the security question the park stopped is kept on the feature", parkedQ.length === 1 && parkedQ[0].stage === "fix" && sq?.header === "security", JSON.stringify(parkedQ));
    const pipe = cli(["autopilot", W, "--json"], "1\ncontinue\n");
    const untouched = (await call(`${P}/features/${W}`)).json;
    check("…a pipe answers neither it nor the CP2", pipe.code === 2 && untouched.phase === "cp2" && !untouched.questions[0]?.answers, `${pipe.code} ${JSON.stringify(untouched.questions)}`);
    // the checkpoint's own words, typed at that question, are not an answer to it: nothing is recorded, nothing learned
    const answered = async () => { const f = (await call(`${P}/features/${W}`)).json; return f.decisions.some((x) => x.question === sq?.question) || !(f.questions || []).some((k) => !k.answers); };
    const lt = term(["autopilot", W], "later\n");
    check("'later' leaves the question open and shows the checkpoint", /left open/.test(lt.out) && lt.out.includes("continue | correct | reframe | abandon") && !(await answered()), lt.out.slice(-700));
    const rf = term(["autopilot", W], "Reframe\n");
    check("'reframe' alone is the checkpoint's: asked for there, with its note — never recorded as the answer", rf.out.includes("continue | correct | reframe | abandon") && !(await answered()) && (await call(`${P}/features/${W}`)).json.phase === "cp2", rf.out.slice(-700));
    const fl = term(["autopilot", W, "--follow"], "abandon\n");
    check("…nor by --follow, which says where it is answered", new RegExp(`cohorte checkpoint ${W} abandon`).test(fl.out) && !(await answered()) && (await call(`${P}/features/${W}`)).json.phase === "cp2", fl.out.slice(-700));
    const tty = term(["autopilot", W], "2\ncontinue\n");
    const qAt = tty.out.indexOf(sq?.question); const cpAt = tty.out.indexOf("continue | correct | reframe | abandon");
    check("cohorte autopilot at a terminal asks it, with its options, before the CP2 prompt", qAt >= 0 && cpAt > qAt && tty.out.slice(qAt, cpAt).includes(`2) ${sq.options[1].label}`), tty.out.slice(0, 1200));
    const fa = (await call(`${P}/features/${W}`)).json;
    check("…the answer is a decision of the developer's on the record", fa.decisions.some((x) => x.by === "human" && x.stage === "fix" && x.question === sq?.question && x.chosen === sq.options[1].label), JSON.stringify(fa.decisions.slice(-3)));
    check("…and reaches the stage that asked, which runs again", readFileSync(join(fa.worktree, "specs", "reports", ".kept-fix-answer"), "utf8") === sq?.options[1].label && !(fa.questions || []).length, JSON.stringify(fa.stages.map((x) => `${x.stage}:${x.status}`)));
  }

  console.log("a driver killed mid-run (SIGKILL) is seen at once");
  {
    const K = "fourth-export";
    await post(`${P}/settings`, { autonomy: "prudent" }); // the build waits on its question: the drive stays in flight
    term(["ticket", "create", "--title", "Fourth export", "--type", "feature"], "yes\n");
    check("take → CP1", cli(["take", K, "--json"]).code === 2);
    const d = cli(["checkpoint", K, "approve", "--detach", "--note", "go", "--json"]);
    const pid = d.json?.detached?.pid;
    check("CP1 approve --detach", d.code === 0 && pid, d.err);
    await until("the build waits on its question", async () => (await call("/api/inbox")).json.items.find((i) => i.kind === "question" && i.feature === K), 30000);
    try { process.kill(pid, "SIGKILL"); } catch { /* gone */ }
    const st = await until("status says the driver is lost", async () => { const r = cli(["autopilot", K, "--status", "--json"]); return r.json?.rest?.waiting === "lost" ? r : null; }, 10000);
    check("autopilot --status: rest.waiting lost, with the command that resumes it", st && /died/.test(st.json.rest.reason) && st.code === 0, JSON.stringify(st?.json?.rest));
    check("…the inbox lists it as lost", (await call("/api/inbox")).json.items.some((i) => i.kind === "lost" && i.ref === K));
    const w = spawnSync(process.execPath, [cliPath, "watch", "--once", "--json", "--project", proj], { env, encoding: "utf8" });
    const hello = w.stdout.split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((x) => x.type === "hello");
    check("…and watch reports the feature lost, no live driver", hello?.features.some((f) => f.id === K && f.lost === true && !f.driver), JSON.stringify(hello?.features?.find((f) => f.id === K)));
    const re = cli(["autopilot", K, "--json"]);
    check("cohorte autopilot recovers it to CP2", [2, 3].includes(re.code) && re.json?.feature?.phase === "cp2", `${re.code} ${JSON.stringify(re.json?.rest)}`);
    // COH-47: the question the killed drive's build asked survives the restart — answered later, applied on resume
    const kq = re.json?.feature?.questions || [];
    check("…the build's unanswered question is kept on the feature", kq.length === 1 && kq[0].stage === "build" && /validation library/.test(kq[0].questions[0].question) && !kq[0].answers, JSON.stringify(kq));
    const fq = term(["autopilot", K, "--follow"], "2\n");
    const kept = (await call(`${P}/features/${K}`)).json.questions || [];
    check("autopilot --follow with no drive asks the kept question and records the answer", /Which validation library\?/.test(fq.out) && kept[0]?.answers?.["Which validation library?"] === "yup", `${fq.out.slice(-400)} ${JSON.stringify(kept)}`);
    const t1 = Date.now();
    const cd = term(["checkpoint", K, "continue", "--detach", "--json"]);
    check("CP2 continue --detach typed at a terminal returns at once — the stage runs in a background drive", cd.code === 0 && cd.json?.detached?.pid && !/in the foreground/.test(cd.out) && Date.now() - t1 < 30000, `${cd.code} ${cd.out.slice(-500)}`);
    const wtK = (await call(`${P}/features/${K}`)).json.worktree;
    const applied = await until("the resumed build gets the kept answer in its prompt", async () => { try { return readFileSync(join(wtK, "specs", "reports", ".kept-answer"), "utf8"); } catch { return null; } }, 30000);
    check("…and applies it (never asked again, never dropped)", applied === "yup", String(applied));
    const fK = (await call(`${P}/features/${K}`)).json;
    check("…the build ran in the detached drive, not in the terminal", fK.stages.filter((x) => x.stage === "build").at(-1)?.status !== "stopped" && fK.decisions.some((x) => x.by === "human" && x.chosen === "yup") && !(fK.questions || []).length, JSON.stringify({ s: fK.stages.map((x) => x.stage + ":" + x.status), q: fK.questions }));
    try { process.kill(cd.json?.detached?.pid, "SIGKILL"); } catch { /* ended */ }
    await post(`${P}/settings`, { autonomy: "balanced" });

    console.log("an action that needs words asks for them at a terminal, before the yes");
    await until("the feature is back at CP2", async () => { cli(["autopilot", K, "--json"]); return (await call(`${P}/features/${K}`)).json.phase === "cp2"; }, 30000);
    const still = async () => { const f = (await call(`${P}/features/${K}`)).json; return f.phase === "cp2" && !f.corrections.some((c) => c.checkpoint === "cp2"); };
    const ASKS = /What should the lead change\?/;
    const none = term(["checkpoint", K, "reframe"], "\n");
    check("reframe with no --note asks what the lead should change; an empty answer changes nothing, and says so", none.code === 5 && ASKS.test(none.out) && /nothing typed — nothing was changed/.test(none.out) && !/type yes/.test(none.out) && await still(), `${none.code} ${none.out}`);
    const noYes = term(["checkpoint", K, "reframe"], "split it\nno\n");
    check("…then the yes: without it nothing changes", noYes.code === 5 && ASKS.test(noYes.out) && noYes.out.search(ASKS) < noYes.out.indexOf("type yes to confirm") && await still(), `${noYes.code} ${noYes.out}`);
    const co = term(["checkpoint", K, "correct"], "\n");
    check("CP2 correct asks too", co.code === 5 && /What should be corrected\?/.test(co.out) && await still(), `${co.code} ${co.out}`);
    const pi = cli(["checkpoint", K, "reframe"], "split it\nyes\n");
    check("from a pipe: refused as before, nothing asked", pi.code === 5 && !ASKS.test(pi.out + pi.err) && await still(), `${pi.code} ${pi.err}`);
    const ni = term(["checkpoint", K, "reframe", "--no-interactive"], "yes\n");
    check("--no-interactive: unchanged, it asks for no words", ni.code === 1 && !ASKS.test(ni.out) && /say what the lead should change/.test(ni.out) && await still(), `${ni.code} ${ni.out}`);
    const rd = term(["checkpoint", K, "reframe", "--detach", "--json"], "split it in two\nyes\n");
    check("reframe --detach at a terminal: decided here, the lead's turn in a background drive", rd.code === 0 && rd.json?.detached?.pid > 0 && !/in the foreground/.test(rd.out), `${rd.code} ${rd.out.slice(-500)}`);
    const back = await until("the lead posts its new plan (CP1)", async () => { const f = (await call(`${P}/features/${K}`)).json; return f.phase === "cp1" ? f : null; }, 30000);
    check("…asked with those words, on the person's decision", back && !back.pending && !back.integrity && back.corrections.some((c) => c.checkpoint === "cp2" && c.text === "split it in two")
      && /"kind":"cp2-reframe","by":"cli"/.test(readFileSync(join(globalDir, "cohorte-ui", "human", `${id}.jsonl`), "utf8")), JSON.stringify(back && [back.pending, back.integrity, back.corrections]));

    console.log("CP1 decided at a terminal that detaches, with no --note");
    const humans = (kind) => readFileSync(join(globalDir, "cohorte-ui", "human", `${id}.jsonl`), "utf8").split("\n").filter((l) => l.includes(`"feature":"${K}"`) && l.includes(`"kind":"${kind}"`)).length;
    const rp = term(["checkpoint", K, "reply", "--detach", "--json"], "one screen only\n");
    check("CP1 reply --detach: the words typed at the question go to the background drive", rp.code === 0 && !/is required/.test(rp.out), `${rp.code} ${rp.out.slice(-500)}`);
    await until("the lead answers with its plan (CP1)", async () => { const f = (await call(`${P}/features/${K}`)).json; return f.phase === "cp1" && !f.driver ? f : null; }, 30000);
    const was = humans("cp1-approve");
    const ap = term(["checkpoint", K, "approve", "--detach", "--json"]);
    check("CP1 approve --detach with no words: nothing is asked, recorded here, the background drive takes it", ap.code === 0 && ap.json?.detached?.pid > 0 && /CP1 · approve — recorded/.test(ap.out) && !/type yes|is required/.test(ap.out), `${ap.code} ${ap.out.slice(-500)}`);
    check("…as the person's own decision, not one a session relayed", humans("cp1-approve") === was + 1, String(humans("cp1-approve")));
    const go = await until("the lead freezes the spec and the autopilot runs", async () => { const f = (await call(`${P}/features/${K}`)).json; return ["autopilot", "cp2", "cp3"].includes(f.phase) ? f : null; }, 30000);
    check("…on that approval alone", go && !go.pending && !go.integrity && !go.decisions.some((x) => x.by === "remote" && x.chosen === "approve" && /""/.test(x.rationale)), JSON.stringify(go && [go.phase, go.pending, go.integrity]));
    try { process.kill(ap.json?.detached?.pid, "SIGKILL"); } catch { /* ended */ }
  }

  console.log("a terminal that closes, or quits at once, leaves no agent at work (audit orphaned-claude-never-reaped)");
  {
    const hang = join(home, "hang-plan");
    const gone = (pid) => { try { process.kill(pid, 0); return false; } catch { return true; } };
    /** `cohorte take <id>` in a process of its own, its lead at work; resolves with the driver and the lead's `claude`. */
    const taking = async (title, tid, how) => {
      writeFileSync(hang, how);
      term(["ticket", "create", "--title", title, "--type", "tech"], "yes\n");
      const { child: driver, press } = stoppable([process.execPath, cliPath, "take", tid, "--project", proj], { env, stdio: "ignore" });
      const ended = new Promise((r) => driver.on("exit", (code, signal) => r(signal || code)));
      const agent = await until(`the lead of ${tid} is at work`, async () => { const f = host.flow.features.get(id, tid); const r = f?.leadRunId ? host.runs.get(f.leadRunId) : null; return r?.childPid && !gone(r.childPid) ? r.childPid : null; });
      return { driver, press, ended, agent };
    };
    const a = await taking("Closed terminal", "closed-terminal", "outlive");
    a.press("SIGHUP");
    const how = await Promise.race([a.ended, sleep(15000).then(() => "still running")]);
    check("SIGHUP (the terminal closed): the drive parks and exits by itself, as on Ctrl-C — not killed by the signal", typeof how === "number", String(how));
    check("…its agent is stopped with it — not left working in the worktree", await until("the lead's claude is gone", async () => gone(a.agent), 6000) === true);
    await until("the drive left the record", async () => !host.flow.features.get(id, "closed-terminal")?.driver, 10000);
    const fa = host.flow.features.get(id, "closed-terminal");
    check("…and the feature rests where a reply resumes it: framing, no driver", fa?.phase === "framing" && !fa.driver && !host.flow.lostDriver(fa), JSON.stringify([fa?.phase, fa?.driver]));
    try { process.kill(a.agent, "SIGKILL"); } catch { /* stopped, as it should */ }

    // the terminal app signals the drive, then the kernel does as the terminal goes: the second one is no "quit at once"
    if (process.platform === "win32") console.log("  - SIGHUP twice, an agent deaf to SIGTERM: skipped on Windows (a console closes once, and an agent is ended without being asked)");
    else {
    const h = await taking("Closed twice", "closed-twice", "deaf");
    h.press("SIGHUP"); await sleep(300); h.press("SIGHUP"); await sleep(300);
    check("SIGHUP twice: the second changes nothing, the drive still waits for its agent to stop", h.driver.exitCode === null);
    const hw = await Promise.race([h.ended, sleep(20000).then(() => "still running")]);
    const fh = host.flow.features.get(id, "closed-twice");
    check("…then parks: no driver left on the record, not lost", typeof hw === "number" && fh && !fh.driver && !host.flow.lostDriver(fh), JSON.stringify([hw, fh?.phase, fh?.driver]));
    check("…and leaves no agent behind", await until("the lead's claude is gone", async () => gone(h.agent), 6000) === true);
    try { process.kill(h.agent, "SIGKILL"); } catch { /* stopped, as it should */ }
    }

    // an agent that does not stop when asked: the first Ctrl-C waits for it, the second quits at once — and kills it
    const b = await taking("Quit at once", "quit-at-once", "deaf");
    b.press("SIGINT");
    if (process.platform === "win32") { const c = await Promise.race([b.ended, sleep(20000).then(() => "still running")]); check("Ctrl-C: the agent is ended, the drive parks and exits 130", c === 130, String(c)); }
    else {
      await sleep(700);
      check("Ctrl-C: the drive waits for its agent to stop", b.driver.exitCode === null && !gone(b.agent));
      b.press("SIGINT");
      check("Ctrl-C again: the drive quits at once", await Promise.race([b.ended, sleep(3000).then(() => "still running")]) === 130);
    }
    check("…and leaves no agent behind", await until("the deaf lead's claude is gone", async () => gone(b.agent), 3000) === true);
    try { process.kill(b.agent, "SIGKILL"); } catch { /* killed, as it should */ }
    rmSync(hang);
  }

  console.log("a lease held by a process that is not the record's driver (audit elsewhere-null-driver-crash)");
  {
    // the host holds the lease as it does around a PR poll or a sibling's sync: no run, so no `driver` on the record
    const E = "closed-terminal";
    check("the feature has no driver on record", !host.flow.features.get(id, E).driver);
    host.flow.leases.acquire(id, E, "ui");
    const r = cli(["autopilot", E, "--json"]);
    host.flow.leases.release(id, E);
    check("cohorte autopilot: exit 4, driven elsewhere — named by the lease's holder, not a crash on the missing driver", r.code === 4 && r.json?.rest?.waiting === "elsewhere" && r.json.rest.reason === `driven by another process (pid ${process.pid})`, `${r.code} ${JSON.stringify(r.json?.rest || r.json?.error)} ${r.err.slice(-200)}`);
  }

  console.log("--detach=true is --detach: one background drive, which does not detach again (audit detach-eq-true-spawn-chain)");
  {
    const E = "closed-terminal"; // rests on a reply to the lead: its drive has nothing to run and ends at once
    const t0 = Date.now();
    const r = cli(["autopilot", E, "--detach=true", "--json"]);
    const log = join(globalDir, "cohorte-ui", "drives", id, `${E}.log`);
    await sleep(1500); // a chain would have rewritten the log by now
    const head = readFileSync(log, "utf8").split("\n")[0];
    check("the background drive ran the verb itself: it ended where the feature rests (exit 2), at once", r.code === 2 && r.json?.detached === null && r.json.exitCode === 2 && Date.now() - t0 < 15000, `${r.code} ${Date.now() - t0}ms ${JSON.stringify(r.json?.detached)} ${r.err.slice(-200)}`);
    check("…started without --detach, and nothing detached after it", /^# cohorte autopilot closed-terminal /.test(head) && !/--detach/.test(head) && !/--driven/.test(head), head.slice(0, 300));
  }

  console.log("ticket providers (markdown)");
  {
    const pl = cli(["ticket", "pull", "--json"]);
    check("ticket pull on a markdown project: the open tickets, provider markdown", pl.code === 0 && pl.json?.provider === "markdown" && pl.json.tickets.length > 0, pl.err);
    const ep = term(["ticket", "create", "--title", "Billing", "--type", "epic", "--need", "Invoices for every appointment", "--json"], "yes\n");
    check("an epic is filed", ep.code === 0 && ep.json?.ticket.type === "epic", ep.out.slice(-300));
    const ch = term(["ticket", "create", "--title", "Invoice PDF", "--type", "tech", "--parent", "billing", "--depends-on", "export-appointments-as-csv", "--json"], "yes\n");
    check("…a ticket under it, with a dependency", ch.code === 0 && ch.json?.ticket.parent === "billing" && ch.json.ticket.dependsOn[0] === "export-appointments-as-csv", ch.out.slice(-300));
    // what a list needs to draw tickets under their epic, without reading each one
    const once = cli(["watch", "--once", "--json"]);
    const row = once.json?.tickets.find((t) => t.id === "invoice-pdf");
    check("watch: a ticket comes with its epic, its key, its priority and what it depends on", row && row.parent === "billing" && row.key === null && row.priority === "medium" && row.dependsOn.join() === "export-appointments-as-csv" && once.json.tickets.find((t) => t.id === "billing").parent === null, JSON.stringify(row));
    const onceErrs = once.json ? validate(loadSchema("watch-event"), once.json) : ["no line"];
    check("…and the line conforms", !onceErrs.length, onceErrs.join("; "));
    {
      const seen = []; let buf = "";
      const w = spawn(process.execPath, [cliPath, "watch", "--json", "--interval", "200", "--project", proj], { env, stdio: ["ignore", "pipe", "ignore"] });
      w.stdout.on("data", (d) => { buf += d; const ls = buf.split("\n"); buf = ls.pop(); for (const l of ls) if (l) seen.push(JSON.parse(l)); });
      await until("the watch says hello", async () => seen.some((x) => x.type === "hello"), 10000);
      const file = join(globalDir, "cohorte-ui", "tickets", id, "invoice-pdf.md");
      const was = readFileSync(file, "utf8");
      writeFileSync(file, was.replace(/^priority: .*$/m, "priority: high"));
      const ev = await until("a new priority is a ticket event", async () => seen.find((x) => x.type === "ticket" && x.ticket.id === "invoice-pdf"), 10000);
      check("watch: a change of priority alone is told, the status before it given", ev && ev.ticket.priority === "high" && ev.previous === "backlog" && ev.ticket.status === "backlog", JSON.stringify(ev));
      const gone = new Promise((r) => w.once("exit", r)); w.kill("SIGTERM"); await gone;
      writeFileSync(file, was);
    }
    const pe = cli(["ticket", "pull", "--epic", "billing", "--json"]);
    check("ticket pull --epic: the epic and its tickets only", pe.code === 0 && pe.json?.tickets.map((t) => t.id).sort().join() === "billing,invoice-pdf", JSON.stringify(pe.json?.tickets?.map((t) => t.id)));
    const pu = cli(["ticket", "push", "billing", "--json"]);
    check("ticket push on markdown: nothing leaves, the key is the id", pu.code === 0 && pu.json?.ticket.id === "billing", pu.err);
    const bad = cli(["ticket", "create", "--title", "Incomplete", "--type", "feature", "--status", "validate", "--json"]);
    check("an incomplete proposal for CP0 is refused, saying what is missing", bad.code === 1 && /criterion/.test(bad.json?.error?.message || bad.err), bad.err);
  }

  console.log("a ticket merges: an open sibling's re-review runs in a drive of its own (audit sibling-stage-orphaned)");
  {
    const A = "sib-merged"; const B = "sib-waiting";
    const fl = host.flow;
    const rec = (fid, title) => {
      fl.createTicket(id, { title });
      const wt = join(home, `app-${fid}`);
      spawnSync("git", ["-C", proj, "worktree", "add", "-q", "-b", `feature/${fid}`, wt]);
      const f = fl.features.create(id, fid, title);
      f.worktree = wt; f.branch = `feature/${fid}`; f.reservationsAck = true;
      return f;
    };
    const stg = (stage) => ({ stage, runId: `${stage}-by-hand`, model: "sonnet", status: "done", costUsd: 0, startedAt: new Date().toISOString(), endedAt: new Date().toISOString() });
    // A: its PR is open; B: resting at CP3 on clean reports, its next review slow enough to outlast A's close-out
    const fa = rec(A, "Sib merged");
    writeFileSync(join(fa.worktree, "specs", `${A}.md`), `---\nfeature_id: ${A}\ntitle: Sib merged\nstatus: shipped\n---\n`);
    const prA = gh.set(`feature/${A}`); // its PR on the forge, open
    fa.pr = { number: prA.number, url: `https://example.test/pr/${prA.number}`, state: "OPEN", checks: "success" }; fa.stages.push(stg("ship"));
    fl.features.phase(fa, "pr");
    const fb = rec(B, "Sib waiting");
    writeFileSync(join(fb.worktree, "specs", `${B}.md`), `---\nfeature_id: ${B}\ntitle: Sib waiting\nstatus: frozen\n---\n## 9. DoD\n- [x] C1 works\n`);
    mkdirSync(join(fb.worktree, "specs", "reports"), { recursive: true });
    for (const [k, v] of Object.entries({ readiness: { verdict: "READY" }, build: { id: B, surfaces: { api: "ok" }, dead: [] }, verdict: { verdict: "SHIP", blocking: 0, unreviewed: [], severity: {} }, verify: { verdict: "PASS" } }))
      writeFileSync(join(fb.worktree, "specs", "reports", `${B}.${k}.json`), JSON.stringify(v));
    writeFileSync(join(fb.worktree, "specs", "reports", ".slow-review"), "");
    fb.stages.push(stg("build"));
    fl.features.phase(fb, "cp3", { kind: "cp3", reason: "review and verification are clean — ready to ship", openedAt: new Date().toISOString() });
    // A's PR merges on the forge: the default branch moves, and only A's PR reads MERGED
    writeFileSync(join(proj, "merged-by-a.txt"), "a\n");
    spawnSync("git", ["-C", proj, "add", "merged-by-a.txt"]);
    spawnSync("git", ["-C", proj, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "a merged"]);
    gh.set(`feature/${A}`, { state: "MERGED" });
    const t0 = Date.now();
    const done = cli(["autopilot", A, "--json"]);
    check("cohorte autopilot on the merged ticket closes it, and says its sibling follows in the background", done.code === 0 && done.json?.feature?.phase === "done" && new RegExp(`${B}: follows the merge in the background`).test(done.err), `${done.code} ${done.err.slice(-500)}`);
    const mid = fl.features.get(id, B);
    check("…it left before the sibling's review ended, and the sibling is not lost", Date.now() - t0 < 60000 && !fl.lostDriver(mid), JSON.stringify({ phase: mid.phase, driver: mid.driver, stages: mid.stages.map((x) => `${x.stage}:${x.status}`) }));
    const end = await until("the sibling is reviewed and verified again on the new default branch, back at CP3", async () => {
      const f = fl.features.get(id, B);
      return f.phase === "cp3" && f.stages.some((x) => x.stage === "review" && x.status === "done") ? f : null;
    }, 60000);
    check("…its stages ran to their end (sync → review → verify), none stopped, no 'cohorte restarted' CP2", end && end.stages.map((x) => `${x.stage}:${x.status}`).join() === "build:done,sync:done,review:done,verify:done" && !end.baseStale, JSON.stringify(end && { s: end.stages.map((x) => `${x.stage}:${x.status}`), c: end.checkpoint }));
    check("…in a detached drive of its own (its log)", existsSync(join(globalDir, "cohorte-ui", "drives", id, `${B}.log`)) && /▶ review/.test(readFileSync(join(globalDir, "cohorte-ui", "drives", id, `${B}.log`), "utf8")));

    // An item no stage can do (the fix run said so in fix.json): the autopilot rests at CP2 at once and says what to do
    const C = "sib-figma";
    const fc = rec(C, "Sib figma");
    writeFileSync(join(fc.worktree, "specs", `${C}.md`), `---\nfeature_id: ${C}\ntitle: Sib figma\nstatus: frozen\n---\n`);
    mkdirSync(join(fc.worktree, "specs", "reports"), { recursive: true });
    fc.stages.push(stg("build"), stg("fix"));
    for (const [k, v] of Object.entries({ readiness: { verdict: "READY" }, build: { id: C, surfaces: { api: "ok" }, dead: [] },
      fix: { id: C, phase: "fix", out_of_reach: [{ item: "compare the screen with the Figma frames", why: "no run can open Figma", needs: "a Figma server the runs can open" }] } }))
      writeFileSync(join(fc.worktree, "specs", "reports", `${C}.${k}.json`), JSON.stringify(v));
    fl.features.phase(fc, "cp2", { kind: "cp2", reason: "paused", openedAt: new Date().toISOString() });
    const oor = cli(["checkpoint", C, "continue", "--note", "go on", "--json"]);
    check("an item no stage can do: the autopilot rests at CP2 at once — the item, why, what it needs; no review, no second fix",
      oor.json?.feature?.phase === "cp2" && oor.json.feature.checkpoint.cause === "out-of-reach"
        && /^no stage can do this: compare the screen with the Figma frames \(no run can open Figma\) — it needs a Figma server the runs can open — give what is missing, then correct; or defer it to CP3$/.test(oor.json.feature.checkpoint.reason)
        && oor.json.feature.stages.map((x) => x.stage).join() === "build,fix", `${oor.code} ${JSON.stringify(oor.json?.feature?.checkpoint)} ${oor.err.slice(-300)}`);
    check("…and the next step it prints is correct (once what is missing is given) or defer", new RegExp(`cohorte checkpoint ${C} correct --note "…"   \\(once you gave what is missing — or defer: it stays open until CP3\\)`).test(oor.json?.next || ""), oor.json?.next);
  }

  console.log("take: the project's own worktree script, and its gate (audit T08-worktree-failure-and-gate-ask)");
  {
    // as a real cohorte project: scripts/new-feature.cjs makes the worktree, .claude/hooks/cohorte-gate.py is asked first
    const script = join(proj, "scripts", "new-feature.cjs");
    const gate = join(proj, ".claude", "hooks", "cohorte-gate.py");
    const leaseOf = (t) => join(globalDir, "cohorte-ui", "leases", id, `${t}.lock`);
    mkdirSync(join(proj, "scripts"), { recursive: true });
    const B = "broken-script";
    term(["ticket", "create", "--title", "Broken script", "--type", "tech"], "yes\n");
    writeFileSync(script, 'console.log("installing dependencies");\nconsole.error("boom: the database container did not start");\nprocess.exitCode = 3;\n');
    const bad = cli(["take", B, "--json"]);
    const fb = bad.json?.feature;
    check("the worktree script fails: take exits 1, the feature failed — never left provisioning", bad.code === 1 && fb?.phase === "failed" && bad.json.rest?.waiting === "failed", `${bad.code} ${JSON.stringify(bad.json?.rest)} ${bad.err.slice(-300)}`);
    const logFile = (fb?.error || "").split("full output: ")[1];
    check("…its error is one line: the script's last word and where its whole output is", /^the worktree could not be created: boom: the database container did not start — full output: /.test(fb?.error || "") && !!logFile && /installing dependencies\nboom/.test(readFileSync(logFile, "utf8")), fb?.error);
    check("…no worktree, no lead, no driver, no lease", fb && !fb.worktree && !fb.leadRunId && !fb.driver && !existsSync(leaseOf(B)) && !existsSync(join(home, `app-${B}`)), JSON.stringify(fb && { w: fb.worktree, d: fb.driver }));
    check("…and the host shows it failed", (await call(`${P}/features/${B}`)).json.phase === "failed");
    // the script is repaired: the same take starts again, on the script's worktree
    writeFileSync(script, 'const id = process.argv[2];\nrequire("child_process").execFileSync("git", ["worktree", "add", "-q", "--no-track", "-b", `feature/${id}`, `../app-${id}`, "HEAD"], { stdio: "inherit" });\n');
    const again = cli(["take", B, "--json"]);
    check("the script repaired: take starts again → the script's worktree, the lead, CP1", again.code === 2 && again.json?.feature?.phase === "cp1" && again.json.feature.worktree === join(home, `app-${B}`) && again.json.feature.branch === `feature/${B}` && again.json.feature.error === null, `${again.code} ${JSON.stringify(again.json?.rest)} ${again.err.slice(-300)}`);

    // the gate asks before the script runs: a person's yes, never a pipe's
    const G = "gate-asks";
    term(["ticket", "create", "--title", "Gate asks", "--type", "tech"], "yes\n");
    mkdirSync(join(proj, ".claude", "hooks"), { recursive: true });
    writeFileSync(gate, 'import sys\nprint("the isolation script starts containers")\nsys.exit(1 if sys.argv[-1].startswith("node scripts/new-feature.cjs ") else 3)\n');
    const asked = cli(["take", G, "--json"]);
    check("the gate asks: take from a pipe is refused (exit 5), with what the gate said", asked.code === 5 && /gate asks before `node scripts\/new-feature\.cjs gate-asks` \(the isolation script starts containers\)/.test(asked.err), `${asked.code} ${asked.err.slice(-300)}`);
    check("…nothing was created: no feature, no worktree, no lease, the ticket still in the backlog", !cli(["ticket", "show", G, "--json"]).json?.feature && !existsSync(join(home, `app-${G}`)) && !existsSync(leaseOf(G)) && cli(["ticket", "show", G, "--json"]).json?.ticket?.status === "backlog");
    const no = term(["take", G, "--json"], "no\n");
    check("…a person who says no: refused the same, nothing created", no.code === 5 && !existsSync(join(home, `app-${G}`)) && !cli(["ticket", "show", G, "--json"]).json?.feature, `${no.code} ${no.out.slice(-300)}`);
    const yes = term(["take", G, "--json"], "yes\n");
    check("…a person who says yes: asked once, the script runs, the lead frames it → CP1", yes.code === 2 && (yes.out.match(/gate asks before/g) || []).length === 1 && yes.json?.feature?.phase === "cp1" && yes.json.feature.worktree === join(home, `app-${G}`) && existsSync(join(home, `app-${G}`)), `${yes.code} ${yes.out.slice(-400)}`);
    writeFileSync(gate, 'import sys\nprint("worktrees are frozen this week")\nsys.exit(2)\n');
    term(["ticket", "create", "--title", "Gate denies", "--type", "tech"], "yes\n");
    const deny = term(["take", "gate-denies", "--json"], "yes\n");
    check("the gate denies: refused whoever asks, nothing to confirm, nothing created", deny.code !== 0 && /the project's gate refuses this command: worktrees are frozen this week/.test(deny.out) && !/gate asks before/.test(deny.out) && !cli(["ticket", "show", "gate-denies", "--json"]).json?.feature, `${deny.code} ${deny.out.slice(-300)}`);
    rmSync(gate); rmSync(script);

    // a project set up when the isolation scripts were bash: its script still makes the worktree on macOS and Linux; Windows is told what to do
    const L = "legacy-script"; const legacy = join(proj, "scripts", "new-feature.sh");
    term(["ticket", "create", "--title", "Legacy script", "--type", "tech"], "yes\n");
    writeFileSync(legacy, '[[ "$1" == *-script ]] && git worktree add -q --no-track -b "feature/$1" "../app-$1" HEAD\n');
    const old = cli(["take", L, "--json"]);
    if (process.platform === "win32") {
      check("only the .sh of an earlier setup, on Windows: take is refused and says to run /cohorte-update", old.code !== 0 && /new-feature\.sh is a bash script[^\n]*\/cohorte-update/.test(old.err), `${old.code} ${old.err.slice(-300)}`);
      check("…nothing was created: no worktree, no lease", !existsSync(join(home, `app-${L}`)) && !existsSync(leaseOf(L)));
    } else check("only the .sh of an earlier setup: take runs it with bash → its worktree, the lead, CP1", old.code === 2 && old.json?.feature?.phase === "cp1" && old.json.feature.worktree === join(home, `app-${L}`), `${old.code} ${JSON.stringify(old.json?.rest)} ${old.err.slice(-300)}`);
    rmSync(legacy);
  }

  console.log("after the PR: its checks go red — the fix round pushed to the same PR, its CP2, its cap");
  {
    host.flow.stop(); // the host's own poll of the PRs would race this block's verbs for the same red PR
    const X = "red-checks"; const branch = `feature/${X}`;
    const fl = host.flow;
    const g = (...a) => spawnSync("git", a, { encoding: "utf8" });
    const show = () => cli(["ticket", "show", X, "--json"]).json?.feature;
    // a forge to push to, and a feature whose PR is open: its branch pushed (api/x.ts, its shipped spec), clean reports
    const origin = join(home, "origin.git");
    g("init", "-q", "--bare", "-b", "main", origin);
    g("-C", proj, "remote", "add", "origin", origin);
    g("-C", proj, "push", "-q", "origin", "main");
    fl.createTicket(id, { title: "Red checks" });
    const wt = join(home, `app-${X}`);
    g("-C", proj, "worktree", "add", "-q", "-b", branch, wt);
    mkdirSync(join(wt, "api"), { recursive: true }); mkdirSync(join(wt, "specs", "reports"), { recursive: true });
    writeFileSync(join(wt, "api", "x.ts"), 'import { unused } from "./y";\nexport const x = 1;\n');
    writeFileSync(join(wt, "specs", `${X}.md`), `---\nfeature_id: ${X}\ntitle: Red checks\nstatus: shipped\n---\n## 9. DoD\n- [x] C1 works\n`);
    g("-C", wt, "add", "-A"); g("-C", wt, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "feat: red checks"); g("-C", wt, "push", "-q", "origin", branch);
    for (const [k, v] of Object.entries({ readiness: { verdict: "READY" }, build: { id: X, surfaces: { api: "ok" }, dead: [] }, verify: { verdict: "PASS" },
      verdict: { verdict: "SHIP", blocking: 0, severity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 }, unreviewed: [] } }))
      writeFileSync(join(wt, "specs", "reports", `${X}.${k}.json`), JSON.stringify(v));
    writeFileSync(join(wt, "specs", "reports", ".reviews"), "1"); // the stand-in's next reviews say SHIP
    const at = new Date().toISOString();
    const f = fl.features.create(id, X, "Red checks");
    f.worktree = wt; f.branch = branch; f.reservationsAck = true;
    for (const stage of ["build", "review", "verify", "ship"]) f.stages.push({ stage, runId: `${stage}-by-hand`, model: "sonnet", status: "done", costUsd: 0, startedAt: at, endedAt: at });
    const prX = gh.set(branch);
    f.pr = { number: prX.number, url: `https://example.test/pr/${prX.number}`, state: "OPEN", checks: "success" };
    fl.features.phase(f, "pr");
    await post(`${P}/settings`, { autonomy: "balanced" });
    const job = (name, conclusion, n) => ({ __typename: "CheckRun", name, workflowName: "CI", status: "COMPLETED", conclusion, detailsUrl: `https://github.com/octo/app/actions/runs/900/job/${n}` });
    const RED = [job("build (ubuntu-latest)", "SUCCESS", 76), job("build (windows-latest)", "FAILURE", 77)];
    gh.logs({ 77: ["build (windows-latest)\tCompile\t2026-12-23T17:41:00.0000000Z ##[group]Run cargo build -- -D warnings",
      "build (windows-latest)\tCompile\t2026-12-23T17:41:09.0000000Z error: unused import: `unused`",
      "build (windows-latest)\tCompile\t2026-12-23T17:41:09.1000000Z   --> api/x.ts:1:10",
      "build (windows-latest)\tCompile\t2026-12-23T17:41:10.0000000Z ##[error]Process completed with exit code 101."].join("\n") });

    // a job the forge cancelled is red, and not a failure of the code: no fix, no checkpoint — and the merge says what to do
    gh.set(branch, { checks: [job("build (windows-latest)", "CANCELLED", 77)] });
    const cn = cli(["autopilot", X, "--json"]);
    check("a cancelled job: the PR stays at `pr`, no fix stage — the rest says it is to be run again on the forge", cn.code === 0 && cn.json?.feature?.phase === "pr" && !cn.json.feature.checkpoint && cn.json.feature.stages.length === 4
      && /no job failed on the code: "CI \/ build \(windows-latest\)" cancelled — run it again on the forge/.test(cn.json.rest?.reason || ""), `${cn.code} ${JSON.stringify(cn.json?.rest)} ${cn.err.slice(-300)}`);
    const mr = term(["merge", X, "--json"], "yes\n");
    check("merge on red checks still refuses — and says what to do now", mr.code === 1 && /the PR checks are red — `cohorte autopilot red-checks` reads what failed and opens the fix/.test(mr.out) && gh.pr(branch).state === "OPEN", `${mr.code} ${mr.out.slice(-300)}`);

    // a job that failed (balanced, the first time): straight to the fix round, pushed to the same PR — no CP2, no second CP3
    gh.set(branch, { checks: RED });
    const before = g("-C", origin, "rev-parse", branch).stdout.trim();
    const r1 = cli(["autopilot", X, "--json"]);
    const f1 = r1.json?.feature;
    check("a failed job: fix → review → verify, then the push — back at `pr`, its checks pending, no checkpoint on the way", r1.code === 0 && f1?.phase === "pr" && f1.pr.checks === "pending" && f1.pr.number === prX.number
      && f1.stages.slice(4).map((x) => `${x.stage}:${x.status}`).join() === "fix:done,review:done,verify:done,sync:done" && !f1.checkpoint, `${r1.code} ${JSON.stringify(f1 && { p: f1.phase, c: f1.checkpoint, s: f1.stages.slice(4).map((x) => `${x.stage}:${x.status}`) })} ${r1.err.slice(-600)}`);
    const head1 = g("-C", wt, "rev-parse", "HEAD").stdout.trim();
    check("…one commit more on the branch of the SAME PR, pushed: the fix, and the spec still `shipped` in it", head1 !== before && g("-C", origin, "rev-parse", branch).stdout.trim() === head1
      && /^fix\(ci\): make the PR checks pass — CI \/ build \(windows-latest\)$/.test(g("-C", wt, "log", "-1", "--format=%s").stdout.trim())
      && g("-C", wt, "show", "--name-only", "--format=", "HEAD").stdout.trim() === "api/x.ts" && /^status: shipped$/m.test(g("-C", wt, "show", `HEAD:specs/${X}.md`).stdout), g("-C", wt, "log", "-2", "--stat").stdout);
    const report = readFileSync(join(wt, "specs", "reports", `${X}.pr-checks.md`), "utf8");
    check("…the report in the worktree: the failing job, its first error, a bounded excerpt read with `gh run view --job … --log-failed`", /\*\*CI \/ build \(windows-latest\)\*\* — first error: `error: unused import: 'unused'`/.test(report) && /--> api\/x\.ts:1:10/.test(report) && report.length < 4000
      && gh.read().logCalls.some((a) => a.join(" ") === "--job 77 --log-failed") && !gh.read().logCalls.some((a) => a.includes("--log")), report.slice(0, 600));
    const brief = readFileSync(join(wt, "specs", "reports", ".pr-fix-brief"), "utf8");
    check("…the fix stage was briefed with it: reproduce here if it can be, else fix from the log and say so, or mark it out of reach", /read specs\/reports\/red-checks\.pr-checks\.md/.test(brief) && /Reproduce the failure here first when it can be reproduced here; when it cannot \(another OS, a secret, a service the runs do not have\), fix it from the log and say so, or mark it out of reach/.test(brief), brief);
    check("…its cost shows as any stage's, and no approval was recorded on the person's behalf", f1?.costUsd > 0.5 && !new RegExp(`"feature":"${X}","kind":"cp3-approve"`).test(readFileSync(join(globalDir, "cohorte-ui", "human", `${id}.jsonl`), "utf8")), String(f1?.costUsd));

    // red again after that push (balanced): a CP2 — which waits on the person like any other
    const r2 = cli(["autopilot", X, "--json"]);
    check("red again after a fix was pushed: CP2, cause pr-checks — the job and its first error in the reason", r2.code === 2 && r2.json?.feature?.phase === "cp2" && r2.json.feature.checkpoint.cause === "pr-checks"
      && /^the checks of PR #\d+ are red: the job "CI \/ build \(windows-latest\)" failed — first error: error: unused import: `unused` \(specs\/reports\/red-checks\.pr-checks\.md\) — continue: a fix round/.test(r2.json.feature.checkpoint.reason), `${r2.code} ${JSON.stringify(r2.json?.feature?.checkpoint)} ${r2.err.slice(-300)}`);
    check("…the next step it prints answers that CP2", /cohorte checkpoint red-checks continue {3}\(the fix round, pushed to the same PR/.test(r2.json?.next || ""), r2.json?.next);
    check("…autopilot --status and the host's inbox show it waiting on you", cli(["autopilot", X, "--status", "--json"]).json?.rest?.waiting === "cp2" && (await call("/api/inbox")).json.items.some((i) => i.kind === "cp2" && i.feature === X));
    const m2 = term(["merge", X, "--json"], "yes\n");
    check("…merge refuses and points at the checkpoint", m2.code === 1 && /the PR checks are red — answer the checkpoint first: `cohorte checkpoint red-checks continue`/.test(m2.out), m2.out.slice(-300));
    // correct --note steers the round: what it changes is approved again at CP3, and approve pushes to the same PR (no ship stage)
    const c2 = cli(["checkpoint", X, "correct", "--note", "also add the other module NEWFILE", "--json"]);
    check("correct at that CP2: the round runs with the note, and its result waits at CP3 — it is no longer only the repair", c2.code === 2 && c2.json?.feature?.phase === "cp3"
      && /is not pushed on your first approval: the fix followed a note of yours, not only the failing checks — approve pushes it to the same PR/.test(c2.json.feature.checkpoint.reason) && g("-C", origin, "rev-parse", branch).stdout.trim() === head1, `${c2.code} ${JSON.stringify(c2.json?.feature?.checkpoint)} ${c2.err.slice(-400)}`);
    gh.set(branch, { checks: [{ __typename: "CheckRun", name: "build (windows-latest)", status: "IN_PROGRESS", conclusion: "" }] }); // the forge runs the checks of what is pushed
    const a2 = term(["checkpoint", X, "approve", "--json"], "yes\n");
    const f2 = show();
    check("…approved: pushed to the same PR — the file the fix created with it, never a second ship stage", f2?.phase === "pr" && f2.pr.checks === "pending" && f2.stages.filter((x) => x.stage === "ship").length === 1
      && g("-C", origin, "rev-parse", branch).stdout.trim() === g("-C", wt, "rev-parse", "HEAD").stdout.trim() && /export const y = 2/.test(g("-C", origin, "show", `${branch}:api/other.ts`).stdout), `${a2.code} ${JSON.stringify(f2 && { p: f2.phase, pr: f2.pr })} ${a2.out.slice(-400)}`);

    // the cap (autopilot.pr_fix_rounds, 2 by default): a third red is not fixed — CP2 says it stops, and why
    gh.set(branch, { checks: RED });
    const r3 = cli(["autopilot", X, "--json"]);
    check("still red after 2 fix rounds: CP2 says it stops and why — no third fix stage", r3.json?.feature?.phase === "cp2" && r3.json.feature.checkpoint.cause === "pr-checks"
      && /still red after 2 fix rounds pushed to the PR \(autopilot\.pr_fix_rounds\): cohorte stops here/.test(r3.json.feature.checkpoint.reason) && r3.json.feature.stages.filter((x) => x.stage === "fix").length === 2, JSON.stringify(r3.json?.feature?.checkpoint));
    // the job is run again on the forge and passes: the question no longer stands
    gh.set(branch, { checks: null });
    const r4 = cli(["autopilot", X, "--json"]);
    check("green again on the forge: that CP2 closes by itself, the feature is back at its PR", r4.code === 0 && r4.json?.feature?.phase === "pr" && !r4.json.feature.checkpoint && r4.json.feature.pr.checks === "success" && !r4.json.feature.integrity, `${r4.code} ${JSON.stringify(r4.json?.feature && { p: r4.json.feature.phase, i: r4.json.feature.integrity })}`);
    check("…and the host, which last saw the CP2, does not flag it", !(await call(`${P}/features/${X}`)).json.integrity && (await call(`${P}/features/${X}`)).json.phase === "pr");
  }

  console.log("json contract");
  for (const n of ["ticket", "ticket-list", "ticket-show", "flow-step", "autopilot-status", "autopilot-control", "detached", "take-over", "watch-event", "error"])
    check(`a ${n} output was produced and checked against schemas/${n}.json`, seenSchemas.has(n), [...seenSchemas].join(","));
} catch (e) {
  failures++;
  console.error(e);
} finally {
  unwatch();
  host.flow.stop(); host.jobs.stopAll(); host.runs.stopAll(); host.runs.flush();
  try { rmSync(home, { recursive: true, force: true }); } catch { /* temp */ }
}

if (failures) { console.error(`\ncli flow: ${failures} check(s) failed`); process.exit(1); }
console.log("\ncli flow: all checks passed");
// (as in test-tui.mjs: a handle that stays open is named, and does not hold the suite)
setTimeout(() => { console.log(`cli flow: still open 5 s after the end: ${process.getActiveResourcesInfo().join(", ")}`); process.exit(0); }, 5000).unref();
