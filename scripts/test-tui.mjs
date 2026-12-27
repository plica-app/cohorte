#!/usr/bin/env node
// The TUI end to end: the published bundle (engine/dist/tui.mjs) on a pseudo-terminal, driven by keys, against the
// stand-ins for `claude` and `gh` — a ticket from CP0 to merged without leaving the screen. Each step is checked on
// what the CLI reads back from disk, never on what the screen claims.
//
//   node scripts/test-tui.mjs        (needs engine/dist: npm run build:engine)

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { standIns } from "./ci/flow-standins.mjs";
import { onTerminal as terminalFor } from "./ci/terminal.mjs";

const { standIn } = createRequire(import.meta.url)("./ci/stand-in.cjs");

const root = fileURLToPath(new URL("..", import.meta.url));
const cliPath = join(root, "bin", "cli.js");
let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${String(detail).slice(0, 1500)}` : ""}`); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const { home, globalDir, proj, gh } = standIns("cohorte-tui-");
// Ink draws only its last frame under CI, and the screen does not open there
// the developer's own terminal never gets a notification of the test: only the stand-in herdr below, when asked for
const env = Object.fromEntries(Object.entries({ ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: globalDir, COHORTE_NO_VERSION_CHECK: "1", TERM: "xterm-256color", COHORTE_NOTIFY: "off" })
  .filter(([k]) => k !== "CI" && k !== "CONTINUOUS_INTEGRATION" && !k.startsWith("CI_") && !k.startsWith("HERDR_") && k !== "TERM_PROGRAM"));
const told = join(home, "herdr-told");
const herdr = standIn(join(home, "herdr-bin"), "herdr", `require("fs").appendFileSync(${JSON.stringify(told)}, process.argv.slice(2).map((a) => a + "|").join("") + "\\n");`);
const toldLines = (n) => { try { const l = readFileSync(told, "utf8").split("\n").filter(Boolean); return l.length >= n && l; } catch { return null; } };
const inHerdr = { COHORTE_NOTIFY: "", HERDR_ENV: "1", HERDR_BIN_PATH: herdr };
const cli = (args, extra = {}) => {
  const r = spawnSync(process.execPath, [cliPath, ...args], { cwd: proj, env: { ...env, ...extra }, input: "", encoding: "utf8", timeout: 60000 });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* not --json */ }
  return { code: r.status, out: r.stdout, err: r.stderr, json };
};
const opened = [];
const onTerminal = (cwd, args = [], extra = {}, screen = true) => {
  const [cmd, argv] = terminalFor([process.execPath, cliPath, ...args], { screen });
  const c = spawn(cmd, argv, { cwd, env: { ...env, ...extra }, stdio: ["pipe", "pipe", "pipe"] });
  const t = { raw: "", code: null, at: 0, from: /test-tui\.mjs:(\d+)/.exec(new Error().stack.split("\n")[2])?.[1] };
  opened.push(t);
  c.stdout.on("data", (d) => { t.raw += d; });
  c.on("close", (code) => { t.code = code; });
  // eslint-disable-next-line no-control-regex
  t.text = () => t.raw.slice(t.at).replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  t.press = async (keys) => { t.at = t.raw.length; c.stdin.write(keys); await sleep(150); };
  // Windows sends what changed: a key that leads to the screen already there draws nothing, and then that screen counts
  const still = (from) => process.platform === "win32" && Date.now() - from > 2000 && t.raw.length === t.at ? t.raw.split("\r\n").slice(-31).join("\n") : "";
  t.sees = async (re, ms = 20000) => { const from = Date.now(); while (Date.now() < from + ms) { if (re.test(t.text()) || re.test(still(from))) return true; await sleep(60); } return false; };
  t.ends = async (ms = 10000) => { const end = Date.now() + ms; while (Date.now() < end && t.code === null) await sleep(50); return t.code; };
  t.kill = () => c.kill();
  return t;
};

const ID = "export-appointments-as-csv";
const feature = () => cli(["autopilot", ID, "--status", "--json"]).json?.feature || null;
const ticket = () => cli(["ticket", "show", ID, "--json"]).json?.ticket || null;
const until = async (what, fn, ms = 40000) => { const end = Date.now() + ms; let v; while (Date.now() < end) { v = fn(); if (v) return v; await sleep(250); } check(`(timeout) ${what}`, false, JSON.stringify(feature())); return null; };
let t = null;

try {
  console.log("where it opens");
  {
    const p = cli([]);
    check("`cohorte` in a pipe prints the usage, as before", p.code === 0 && /Usage:/.test(p.out) && !p.out.includes("\x1b[?1049h"), p.out.slice(0, 200));
    check("`cohorte tui` in a pipe is refused", cli(["tui"]).code === 1);
    const ag = onTerminal(proj, [], { COHORTE_RUN_ID: "x" }, false);
    check("an agent of a run never gets it, even with a terminal", (await ag.ends()) === 0 && /Usage:/.test(ag.raw) && !ag.raw.includes("\x1b[?1049h"), ag.raw.slice(0, 200));
    const nowhere = join(home, "nowhere"); mkdirSync(nowhere);
    const no = onTerminal(nowhere, [], {}, false);
    check("outside any project, with none known: the usage", (await no.ends()) === 0 && /Usage:/.test(no.raw), no.raw.slice(0, 200));
  }

  console.log("a ticket, from CP0 to merged, by keys");
  {
    cli(["ticket", "create", "--title", "Export appointments as CSV", "--need", "The office exports by hand \x1b]0;owned\x07", "--criteria", "a CSV downloads", "--status", "validate"]);
    writeFileSync(join(home, "lead-asks"), "");
    t = onTerminal(proj, [], inHerdr);
    check("the bundle starts and shows what waits", await t.sees(/Waiting on you[\s\S]*Export appointm[\s\S]*to validate/), t.raw);
    check("it took the alternate screen and the mouse", t.raw.includes("\x1b[?1049h") && t.raw.includes("\x1b[?1006h"));
    await t.press("3"); await t.sees(/The office exports by hand/);
    check("an escape sequence in a ticket never reaches the terminal", !t.raw.includes("\x1b]0;owned"));

    await t.press("v"); check("CP0 is confirmed", await t.sees(/Validate "Export appointments as CSV"\?/));
    await t.press("n"); await sleep(300); check("…n does nothing", ticket()?.status === "validate");
    await t.press("v"); await t.sees(/Validate "/); await t.press("y");
    check("validated", !!(await until("backlog", () => ticket()?.status === "backlog")));

    await t.sees(/take/); await t.press("t"); await t.sees(/Take "Export/); await t.press("y");
    // COH-58: this lead reads outside the project, then asks: neither may kill it
    const asks = await until("the lead's question", () => { const f = feature(); return f?.phase === "framing" && !f.driver && f.questions?.length && f; });
    check("a Read outside the project is refused, the lead goes on to its question", asks?.questions[0].stage === "lead" && !asks.error, JSON.stringify(asks));
    check("…the refusal is listed", cli(["autopilot", ID, "--status", "--json"]).json?.denied.some((d) => /Read .*paddle/.test(d.command)), cli(["autopilot", ID, "--status"]).out);
    check("the list says a question waits", await t.sees(/Plan · 1 question/), t.text());
    check("…the details ask it, and say who waits for it", await t.sees(/One file or one per month/) && await t.sees(/The lead needs your answer/), t.text());
    const first = await until("herdr told of the question", () => toldLines(1));
    check("herdr is told the lead asks, and only that: what waited when it opened is on the screen", first?.length === 1
      && /^notification\|show\|Export appointments as CSV\|--body\|app — The lead needs your answer.*\|--sound\|request\|$/.test(first[0]), JSON.stringify(first));
    await t.press("a"); await t.sees(/2\s+Per month/); await t.press("2");
    const f1 = await until("CP1", () => { const f = feature(); return f?.phase === "cp1" && !f.driver && f; });
    check("taken: the lead ran in the background, its plan waits", !!f1?.plan);
    check("…the screen shows it", await t.sees(/Plan · to approve/));
    const second = await until("herdr told of the plan", () => toldLines(2));
    check("…then that the plan waits, once", second?.length === 2 && /The plan is ready/.test(second[1]), JSON.stringify(second));
    await t.press("2"); check("…the plan is on its tab, made with the answer", await t.sees(/A CSV button/), t.text());
    check("…the question is settled", !(feature()?.questions || []).length);

    await t.press("a"); await t.sees(/Anything to add/); await t.press("keep it small"); await t.press("\r");
    const f2 = await until("the fix stage's security question", () => { const f = feature(); return f?.phase === "cp2" && !f.driver && f; });
    check("approved, with the note on the record", f2?.decisions.some((d) => d.chosen === "approve" && /keep it small/.test(d.rationale)), JSON.stringify(f2?.decisions));
    check("a security question stops the background drive at CP2, kept for the developer", f2?.questions?.some((q) => /admin role/.test(q.questions[0].question) && !q.answers), JSON.stringify(f2?.questions));

    check("the screen offers to answer it", await t.sees(/The fix stage needs your answer/));
    await t.press("a"); check("…with its options", await t.sees(/admin role[\s\S]*1\s+Yes[\s\S]*recommended/), t.text());
    await t.press("1");
    const f3 = await until("the answer on file", () => { const f = feature(); return f?.decisions.some((d) => d.by === "human" && /admin role/.test(d.question)) && f; });
    check("answered as the developer's own decision", f3?.decisions.find((d) => /admin role/.test(d.question))?.chosen === "Yes (Recommended)", JSON.stringify(f3?.decisions));
    await t.sees(/continue/); await t.press("o"); await t.sees(/note for the next stage/); await t.press("\r");
    const f4 = await until("CP3", () => { const f = feature(); return f?.phase === "cp3" && !f.driver && f; }, 60000);
    check("continued in the background to CP3, nothing asked again", !!f4 && !(f4.questions || []).length, JSON.stringify(f4?.questions));
    check("…the screen says it is ready", await t.sees(/Ship · ready/));

    console.log("what there is to decide, and what changed");
    check("it opens on Decide: what is not proven, never a bare \"clean\"", await t.sees(/1 Decide[\s\S]*Not proven[\s\S]*C2 a runtime check[\s\S]*Proven/) && /Ready to ship\? Review clean, but 1 of 2 criteria is/.test(t.text()), t.text());
    const extra = join(f4.worktree, "api", "seen.ts"); mkdirSync(join(f4.worktree, "api"), { recursive: true });
    writeFileSync(extra, `export const a = 1;\n\tconst evil = "\x1b]0;owned-by-a-file\x07";\n${Array.from({ length: 80 }, (_, i) => `// line ${i + 1}`).join("\n")}\n`);
    await t.press("4"); check("Changes lists the files of the ticket", await t.sees(/seen\.ts +\+82/, 30000), t.text());
    await t.press("\x1b[C"); for (let i = 0; i < 20 && !/▌ A api\/seen\.ts/.test(t.text()); i++) { if (await t.sees(/▌ A api\/seen\.ts/, 700)) break; await t.press("\x1b[B"); }
    await t.press("\r"); check("Enter opens one, on the whole width", await t.sees(/4 Changes › one file[\s\S]*export const a = 1;[\s\S]*const evil/), t.text());
    check("an escape sequence in a file never reaches the terminal", !t.raw.includes("owned-by-a-file\x07") && !t.raw.includes("\x1b]0;owned"));
    await t.press("a"); await sleep(300); check("no key ships from there", !/Ship it\?/.test(t.text()) && feature()?.phase === "cp3", t.text());
    await t.press(" "); check("Space reads on", await t.sees(/line 30/), t.text());
    await t.press("\x1b[D"); check("← goes back to the files", await t.sees(/Enter open the file/), t.text());
    rmSync(extra); // it was only there to be read: what ships is what was reviewed

    console.log("closing the screen stops nothing");
    await t.press("q");
    check("q quits, exit 0, the terminal and its mouse are given back", (await t.ends()) === 0 && t.raw.includes("\x1b[?1049l") && t.raw.includes("\x1b[?1000l"), JSON.stringify([t.code, t.raw.slice(t.at).match(/\x1b\[\?\d+[hl]/g)])); // eslint-disable-line no-control-regex
    check("the feature is where it was", feature()?.phase === "cp3");
    t = onTerminal(proj);
    await t.sees(/Ship · ready/); await t.press("a"); await t.sees(/opens the PR/); await t.press("y"); await sleep(400);
    await t.press("q"); await t.ends();
    check("approved, then closed at once: the PR still opens", !!(await until("the PR", () => { const f = feature(); return f?.phase === "pr" && !f.driver && f.pr?.number === 7; }))); // (its driver gone: one still there fixes the red checks below by itself)

    console.log("a PR whose checks go red");
    const ran = feature().stages.length; const branch = feature().branch; const job = (name, conclusion, n) => ({ __typename: "CheckRun", name, workflowName: "CI", status: "COMPLETED", conclusion, startedAt: "2026-12-23T17:41:00Z", completedAt: "2026-12-23T17:44:26Z", detailsUrl: `https://github.com/octo/app/actions/runs/900/job/${n}` });
    gh.logs({ 77: ["rust (windows)\tCompile\t2026-12-23T17:41:09.0000000Z error: unused import: `x`\x1b]0;owned-by-a-log\x07", "rust (windows)\tCompile\t2026-12-23T17:41:10.0000000Z ##[error]Process completed with exit code 101."].join("\n") });
    gh.set(branch, { checks: [job("lint", "SUCCESS", 76), job("rust (windows)", "FAILURE", 77)] });
    t = onTerminal(proj, [], { COHORTE_MERGE_POLL_MS: "1000" });
    check("it waits on you, in red words: the job and its first error, before any key", await t.sees(/1 PR red/) && await t.sees(/Merge · checks red/) && await t.sees(/error: unused import: `x`/) && await t.sees(/✗ rust \(windows\) +failed after 3m 26s/), t.text());
    check("…o would read the whole log, a merge is not offered", (await t.press("\x1b[C"), await t.sees(/o read what failed/)) && !/m merge/.test(t.text()), t.text());
    check("…nothing of the log drives the terminal", !t.raw.includes("\x1b]0;owned"));
    await sleep(3500); check("…its log is read once, not at every look", (gh.read().logCalls || []).length === 1, JSON.stringify(gh.read().logCalls));
    check("…looking starts nothing and writes nothing on the record", feature()?.phase === "pr" && feature().stages.length === ran && feature().pr.checks === "success", JSON.stringify(feature()?.pr));
    gh.set(branch, { checks: null });
    check("green again: it waits for the merge", await t.sees(/1 to merge/) && await t.sees(/Merge · checks green/), t.text());
    await t.press("q"); await t.ends();

    t = onTerminal(proj);
    await t.sees(/PR #7 is open and its checks are green/); await t.press("m"); check("a merge is confirmed, with the state of its checks", await t.sees(/Merge PR #7 \(open, checks success\)\?/i), t.text());
    await t.press("y");
    const f6 = await until("done", () => { const f = feature(); return f?.phase === "done" && f; });
    check("merged, journal written, ticket done", !!f6 && ticket()?.status === "done" && f6.stages.some((s) => s.stage === "learn" && s.status === "done"));
    check("nothing was recorded as changed outside cohorte", !f6?.integrity, JSON.stringify(f6?.integrity));
    await t.press("q"); await t.ends();
  }

  console.log("from a folder that holds projects");
  {
    t = onTerminal(home);
    check("the folder's projects are listed, with their tickets", await t.sees(/1 · h to show/) && /nothing waits on you/.test(t.text()), t.text());
    await t.press("h"); check("h shows the done tickets", await t.sees(/Export appointments as CSV/), t.text());
    await t.press("q"); await t.ends();
  }

  console.log("an epic, run from the screen");
  {
    const made = (args) => cli(["ticket", "create", ...args, "--status", "validate", "--json"]).json?.ticket?.id;
    const state = () => cli(["run", "first-epic", "--status", "--json"]).json?.run || null;
    made(["--title", "First epic", "--type", "epic", "--need", "All of it"]);
    const kid = made(["--title", "Epic ticket", "--need", "A part", "--criteria", "it works", "--parent", "first-epic"]);
    t = onTerminal(proj);
    await t.sees(/Epic ticket/); await t.press("v"); await t.sees(/Validate "/); await t.press("y");
    await until("the ticket validated", () => cli(["ticket", "show", kid, "--json"]).json?.ticket.status === "backlog");
    check("the ticket is listed under its epic, with its progress", await t.sees(/First epic +0\/1[\s\S]*Epic ticket/), t.text());
    await t.press("\x1b[A"); await t.sees(/run the epic/); await t.press("r");
    check("running it is confirmed, with what it starts", await t.sees(/Run "First epic"\? Its 1 open ticket starts/), t.text());
    await t.press("y");
    const r = await until("the epic's run", () => { const s = state(); return s?.running && s.tickets[0].phase === "cp1" && s; });
    check("it runs in the background, up to the plan that waits for you", r?.epic?.id === "first-epic", JSON.stringify(r));
    check("…the screen says so", await t.sees(/running +0\/1/), t.text());
    await t.sees(/stop the run/); await t.press("s"); await t.sees(/Stop this run\?/); await t.press("y");
    check("stopped from the screen", !!(await until("the run stopped", () => state()?.running === false)));
    await t.press("q"); await t.ends();

    // its run, when nobody drives it: said on the epic's line, and r starts it again
    made(["--title", "Epic later", "--need", "The next part", "--criteria", "it works", "--parent", "first-epic", "--depends-on", kid]);
    t = onTerminal(proj);
    const onEpic = async (re) => { for (let i = 0; i < 6; i++) { if (await t.sees(re, 1500)) return true; await t.press("\x1b[B"); } return t.sees(re, 3000); };
    check("stopped by you: the epic's line says you stopped it, and offers to start the run again", await onEpic(/start the run again/) && /First epic +you stopped +0\/2/.test(t.text()) && /You stopped its run: 1 ticket will not start\./.test(t.text()), t.text());
    await t.press("r");
    check("starting it again is confirmed", await t.sees(/Start this run again\? Its 1 ticket not started yet starts in order\./), t.text());
    await t.press("y");
    const back = await until("the run started again", () => { const s = state(); return s?.running && s; });
    check("r starts the same run again, in the background", back?.orchestrator?.state === "running" && back.paused === false, JSON.stringify(back?.orchestrator));
    check("…the screen says running", await t.sees(/● running +0\/2/), t.text());
    process.kill(back.pid, "SIGKILL"); // its process dies: nobody asked for that
    check("its process gone: the epic's line says stopped, and why", await t.sees(/First epic +○ stopped +0\/2/) && /Its run has stopped: nothing drives it, 1 ticket/.test(t.text()), t.text());
    await t.sees(/start the run again/); await t.press("r"); await t.sees(/Start this run again\?/); await t.press("y");
    const again = await until("the run started once more", () => { const s = state(); return s?.running && s.pid !== back.pid && s; });
    check("r starts it again", !!again && await t.sees(/● running +0\/2/), t.text());
    await t.sees(/stop the run/); await t.press("s"); await t.sees(/Stop this run\?/); await t.press("y");
    await until("the run stopped again", () => state()?.running === false);
    await t.press("q"); await t.ends();
  }

  console.log("a new ticket, written with the product owner (COH-65)");
  {
    writeFileSync(join(home, "po-asks"), "");
    const clients = () => cli(["ticket", "list", "--json"]).json?.tickets.find((x) => /^Export clients/.test(x.title));
    t = onTerminal(proj);
    await t.sees(/new ticket/); await t.press("n");
    check("n asks for the need, in your words", await t.sees(/Your need/) && /with the product owner/.test(t.text()), t.text());
    await t.press("the manager exports the clients"); await t.press("\r");
    const talkLogs = () => { const d = join(globalDir, "cohorte-ui", "drives"); try { return readdirSync(d).flatMap((p) => readdirSync(join(d, p)).filter((f) => f.startsWith("talk-")).map((f) => readFileSync(join(d, p, f), "utf8"))).join("\n---\n"); } catch (e) { return String(e); } };
    check("the product owner asks, in the background, and the screen offers to answer", await t.sees(/✎ Ticket · 1 question/) && await t.sees(/Who may export\?/), `${talkLogs()}\n${t.text()}`);
    await t.press("1");
    const filed = await until("the ticket it wrote", () => { const x = clients(); return x?.status === "validate" && x; });
    check("…answered: it writes the ticket, filed for your validation, from that conversation", filed?.title === "Export clients as CSV" && !!filed.conversation, JSON.stringify(filed));
    check("…the screen goes to it, to validate", await t.sees(/▌ Export clients as CSV[\s\S]*Ticket · to validate/), t.text());
    await t.sees(/ask the PO for a change/); await t.press("c"); await t.sees(/What should the product owner change\?/);
    await t.press("PO_CHANGE add their cards"); await t.press("\r");
    check("a change goes back to the product owner, which writes it again", !!(await until("the changed ticket", () => clients()?.title === "Export clients and cards as CSV")), JSON.stringify(clients()));
    await t.sees(/Export clients and cards/); await t.press("r"); await t.sees(/Reject "/); await t.press("y");
    await until("rejected", () => clients()?.status === "rejected");
    await t.press("q"); await t.ends();
  }

  console.log("what only the plain terminal settles");
  {
    cli(["ticket", "create", "--title", "Second one", "--need", "Another need", "--criteria", "it works", "--status", "validate"]);
    t = onTerminal(proj);
    await t.sees(/Second one/); await t.press("v"); await t.sees(/Validate "/); await t.press("y");
    await until("backlog", () => cli(["ticket", "show", "second-one", "--json"]).json?.ticket.status === "backlog");
    await t.sees(/take/); await t.press("t"); await t.sees(/Take "Second/); await t.press("y");
    await until("CP1", () => { const f = cli(["autopilot", "second-one", "--status", "--json"]).json?.feature; return f?.phase === "cp1" && !f.driver; });
    // the details' own words: another ticket of the list may wait at its plan too
    await t.sees(/The plan is ready/); await t.press("x"); await t.sees(/Abandon "Second one"\?/); await t.press("y");
    check("abandon goes to the plain terminal, which asks for yes", await t.sees(/type yes to confirm/), t.text());
    await t.press("yes\n"); await t.sees(/Enter: back to the screen/, 40000);
    check("…it is done there", cli(["autopilot", "second-one", "--status", "--json"]).json?.feature.phase === "abandoned");
    await t.press("\n"); check("…and the screen comes back", await t.sees(/To do[\s\S]*Second one/), t.text());
    await t.press("?"); check("…with its keyboard", await t.sees(/this help/), t.text()); await t.press("?");
    await t.press("\x03"); const shown = () => t.raw.match(/\x1b\[\?25[hl]/g)?.at(-1) === "\x1b[?25h" && (process.platform === "win32" || t.raw.endsWith("\x1b[?25h")); // eslint-disable-line no-control-regex
    check("Ctrl-C quits cleanly", (await t.ends()) === 0 && shown(), JSON.stringify(t.raw.slice(-60)));
  }
} catch (e) {
  failures++;
  console.error(e);
} finally {
  if (t && t.code === null) await t.ends(3000);
  // A screen that was told to close and did not (seen on Windows): named, with what it showed last, then closed.
  for (const o of opened) if (o.code === null) { console.log(`tui: the screen opened at line ${o.from} is still there; it showed: ${JSON.stringify(o.text().slice(-600))}`); o.kill(); }
  try { rmSync(home, { recursive: true, force: true }); } catch { /* temp */ }
}

if (failures) { console.error(`\ntui: ${failures} check(s) failed`); process.exit(1); }
console.log("\ntui: all checks passed");
// Nothing is left to wait for: a handle that stays open (seen once, on Windows) is named, and does not hold the suite.
setTimeout(() => { console.log(`tui: still open 5 s after the end: ${process.getActiveResourcesInfo().join(", ")}`); process.exit(0); }, 5000).unref();
