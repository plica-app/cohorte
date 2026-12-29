// Stand-ins for `claude` and `gh`, and a throw-away project wired for the company flow — shared by the flow suites
// (test-flow.mjs drives them through the HTTP server, test-cli-flow.mjs through the CLI verbs).
//
// The fake claude reads which command it was given from the `<command-name>` the flow puts first in every prompt,
// and writes the reports the real commands would write. Nothing here talks to a model.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { delimiter, join } from "node:path";

const { standIn } = createRequire(import.meta.url)("./stand-in.cjs");

const write = (p, s) => { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, s); };
const git = (cwd, ...a) => spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8" });

/** Builds the sandbox under a fresh temp home and points PATH (gh) and COHORTE_CLAUDE_BIN (claude) at the fakes. */
export function standIns(prefix = "cohorte-flow-") {
const home = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
const globalDir = join(home, ".claude");
const storePath = join(home, ".claude.json");
const proj = join(home, "app");
const vault = join(home, "vault");
mkdirSync(proj); mkdirSync(vault);
git(proj, "init", "-q", "-b", "main");
write(join(proj, "PIPELINE.md"), "# app\n\n```yaml pipeline-profile\nname: app\nui_language: English\n```\n\n## Conventions\n\n### Shared\n\n- **SH-001** — copy in English\n");
write(join(proj, "specs", "_template.md"), "# template\n");
write(join(proj, ".gitignore"), "specs/reports/\n");
git(proj, "add", "-A");
git(proj, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
write(join(proj, ".claude", "profile.json"), JSON.stringify({ name: "app", ui_language: "English", vcs: { feature_branch_prefix: "feature/", default_branch: "main" } }));
writeFileSync(storePath, JSON.stringify({ projects: { [home]: { hasTrustDialogAccepted: true } } }));

// The installed commands: stubs — the flow only needs them to exist, the fake only reads <command-name> and ARGS.
for (const c of ["ticket", "plan", "build", "review", "fix", "verify", "ship", "journal", "product"])
  write(join(globalDir, "commands", `cohorte-${c}.md`), `---\ndescription: stub ${c}\n---\nSTUB ${c} ARGS=$ARGUMENTS END\n`);

// ---- fake gh: one PR per branch (audit T09-fake-gh-ignores-head) ----
// `gh pr list --head <branch>` answers that branch's PR alone: numbered from 7 in the order the branches were first
// asked for, OPEN until `gh pr merge <its number>`. A head that names no branch of the repository, or the default
// branch, has no PR (`[]`); no `--head` at all is an error. `gh pr merge <n>` merges the PR that has this number and
// no other, and keeps what it was called with (`merges`). A test sets a PR's state, its checks (`checks`: the
// statusCheckRollup gh would print) or a refusal of its merge (`refuse`: what gh says on stderr, exit 1) with the
// `gh.set(branch, {…})` this function returns. `gh run view --job <id> --log-failed` prints the log the state
// file keeps for that job (`logs: { "<id>": "…" }`, set with `gh.logs({…})`) and exits 1 when it has none; a PR's
// `head` is printed as its headRefOid.
// Kept from before: `branches: { "<branch>": "MERGED" }` written to the state file overrides one branch's state, and a
// top-level `state` other than OPEN is the state of every PR.
const bin = join(home, "bin");
const ghState = join(home, "gh-state.json");
writeFileSync(ghState, JSON.stringify({ state: "OPEN", prs: {} }));
// the host's poll and a terminal's verb ask at once: one writer at a time (a lock nobody gave back is taken after 2 s)
const ghLib = `
const lock = st + ".lock";
const nap = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const locked = (fn) => {
  for (let i = 0; i < 400; i += 1) { try { fs.mkdirSync(lock); break; } catch { nap(5); } }
  try { return fn(); } finally { try { fs.rmdirSync(lock); } catch { /* taken over */ } }
};
const read = () => { let s = {}; for (let i = 0; i < 50; i += 1) { try { s = JSON.parse(fs.readFileSync(st, "utf8")); break; } catch { nap(5); } } s.prs = s.prs || {}; return s; };
// (Windows refuses a rename over a file somebody is reading at that moment)
const save = (s) => { fs.writeFileSync(st + ".tmp", JSON.stringify(s)); for (let i = 0; ; i += 1) { try { fs.renameSync(st + ".tmp", st); return; } catch (e) { if (i > 40) throw e; nap(10); } } };
const prOf = (s, head) => { if (!s.prs[head]) { s.prs[head] = { number: 7 + Object.keys(s.prs).length, state: "OPEN" }; s.dirty = true; } return s.prs[head]; };
`;
standIn(bin, "gh", `const fs = require("fs"); const st = ${JSON.stringify(ghState)};
const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("gh version 9.9.9"); process.exit(0); }
${ghLib}
if (a[0] === "pr" && a[1] === "list") {
  const head = a.includes("--head") ? a[a.indexOf("--head") + 1] : null;
  if (!head || head.startsWith("--")) { console.error("fake gh: pr list was not given a --head"); process.exit(1); }
  const git = (...g) => require("child_process").spawnSync("git", g, { cwd: process.cwd(), encoding: "utf8" });
  const base = (git("symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD").stdout || "").trim().replace(/^origin\\//, "") || "main";
  if (head === base || git("rev-parse", "--verify", "-q", "refs/heads/" + head).status !== 0) { console.log("[]"); process.exit(0); }
  const s = locked(() => { const s = read(); prOf(s, head); if (s.dirty) { delete s.dirty; save(s); } return s; });
  const pr = s.prs[head];
  const state = (s.branches && s.branches[head]) || (s.state && s.state !== "OPEN" ? s.state : pr.state);
  console.log(JSON.stringify([{ number: pr.number, state, url: "https://example.test/pr/" + pr.number, title: "feat", isDraft: false, reviewDecision: null,
    ...(pr.head ? { headRefOid: pr.head } : {}),
    statusCheckRollup: pr.checks || [{ conclusion: "SUCCESS", state: "SUCCESS", status: "COMPLETED" }] }]));
  process.exit(0);
}
if (a[0] === "run" && a[1] === "view") {
  const job = a.includes("--job") ? a[a.indexOf("--job") + 1] : null;
  const s = locked(() => { const s = read(); s.logCalls = [...(s.logCalls || []), a.slice(2)]; save(s); return s; });
  const log = a.includes("--log-failed") && job && s.logs ? s.logs[job] : null;
  if (!log) { console.error("fake gh: no failed log for job " + job); process.exit(1); }
  process.stdout.write(log); process.exit(0);
}
if (a[0] === "api" && a[1] === "user") { console.log(a.includes("--jq") ? "octo" : JSON.stringify({ login: "octo", id: 583231, name: "Octo Cat" })); process.exit(0); }
if (a[0] === "repo" && a[1] === "create") { require("child_process").spawnSync("git", ["remote", "add", "origin", "https://github.com/octo/" + a[2] + ".git"], { cwd: process.cwd() }); locked(() => { const s = read(); s.created = a; save(s); }); console.log("created"); process.exit(0); }
if (a[0] === "pr" && a[1] === "merge") {
  const said = locked(() => {
    const s = read();
    const head = Object.keys(s.prs).find((b) => String(s.prs[b].number) === a[2]);
    if (!head) return "no pull requests found for #" + a[2];
    if (s.prs[head].refuse) return s.prs[head].refuse;
    s.prs[head].state = "MERGED"; s.merges = [...(s.merges || []), { number: s.prs[head].number, branch: head, args: a.slice(3) }]; s.merged = a;
    save(s); return null;
  });
  if (said) { console.error(said); process.exit(1); }
  console.log("merged"); process.exit(0);
}
process.exit(1);
`);
// ---- fake hameau: records each declaration, then fails slowly — the flow must neither wait for it nor care ----
const hameauLog = join(home, "hameau-calls.jsonl");
standIn(bin, "hameau", `require("fs").appendFileSync(${JSON.stringify(hameauLog)}, JSON.stringify(process.argv.slice(2)) + "\\n");
setTimeout(() => process.exit(1), 1500);
`);
process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
process.env.COHORTE_HAMEAU = "1"; // the runner turns it off for the other suites (no test talks to a real daemon)

// ---- fake claude ----
const log = join(home, "claude-calls.jsonl");
const fake = standIn(join(home, "claude-bin"), "claude", `const fs = require("fs"), path = require("path");
const argv = process.argv.slice(2);
const opt = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const out = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv, cwd: process.cwd(), hameau: { team: process.env.HAMEAU_TEAM || null, control: process.env.HAMEAU_CONTROL || null, mission: process.env.HAMEAU_MISSION || null } }) + "\\n");

if (!argv.includes("--input-format") && argv.includes("--append-system-prompt") && /cohorte-tracker-jira/.test(opt("--append-system-prompt") || "")) {
  // the Jira provider's session: canned blocks; JIRA_FAKE=disconnected answers as when the MCP server is missing
  let buf = ""; process.stdin.on("data", (d) => { buf += d; });
  process.stdin.on("end", () => {
    const fence = (kind, v) => "\`\`\`" + kind + "\\n" + JSON.stringify(v) + "\\n\`\`\`";
    fs.appendFileSync(${JSON.stringify(join(home, "jira-tasks.jsonl"))}, JSON.stringify({ task: buf, allowed: opt("--allowedTools"), settings: opt("--settings"), tools: opt("--tools"), strict: argv.includes("--strict-mcp-config") }) + "\\n");
    let t;
    if (process.env.JIRA_SLOW_MS) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.JIRA_SLOW_MS));
    if (process.env.JIRA_FAKE === "disconnected") t = "I have no Atlassian tools.\\n" + fence("cohorte-tracker-error", { error: "not-connected", message: "no mcp__atlassian tools in this session" });
    else if (/: pull/.test(buf)) t = "Read 3 issues.\\n" + fence("cohorte-tickets", [
      { key: "COH-3", title: "Billing", type: "epic", need: "Invoices go out by hand.", status: "backlog" },
      { key: "COH-4", title: "Send invoices by email", type: "feature", need: "The office mails each invoice.", criteria: ["an invoice is emailed"], status: process.env.JIRA_COH4 || "backlog", parent: "COH-3", dependsOn: ["COH-5"], comments: 2 },
      { key: "COH-5", type: "tech", status: "building", parent: "COH-3", dependsOn: ["COH-99"] }, // its texts are in the search answer below
      ...(process.env.JIRA_REJECTED ? [{ key: "COH-6", title: "Duplicate of COH-4", type: "feature", need: "Same as COH-4.", status: "done", labels: ["cohorte-rejected", "x"], parent: "COH-3" }] : []),
      { key: "bad", title: "no key" }]);
    else if (/: push/.test(buf)) {
      // as the sheet says: a create first looks for the issue labelled cohorte-<id>; JIRA_FAKE=nokey creates and then
      // replies with no key block (a session that died after its create call)
      const store = ${JSON.stringify(join(home, "jira-issues.json"))};
      let issues = []; try { issues = JSON.parse(fs.readFileSync(store, "utf8")); } catch {}
      const label = (buf.match(/labels = "(cohorte-[^"]+)"/) || [])[1];
      let k = (buf.match(/UPDATE the issue (\\S+) /) || [])[1];
      if (!k && label) k = (issues.find((i) => i.labels.includes(label)) || {}).key;
      if (!k) { k = "COH-" + (42 + issues.length); issues.push({ key: k, labels: label ? [label] : [] }); fs.writeFileSync(store, JSON.stringify(issues)); fs.appendFileSync(${JSON.stringify(join(home, "jira-creates.jsonl"))}, JSON.stringify({ key: k, label }) + "\\n"); }
      t = process.env.JIRA_FAKE === "nokey" ? "Created " + k + ", then the session ended." : "Done.\\n" + fence("cohorte-ticket-key", { key: k });
    }
    else t = "unknown tracker task";
    if (/: pull/.test(buf)) out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "s1", content: [{ type: "text", text: JSON.stringify({ data: { issues: [{ key: "COH-5", fields: { summary: "Invoice PDF", description: "## Besoin\\n\\nA PDF per invoice.\\n\\n## Notes\\n\\nAsk the accountant for the PDF layout." } }] } }) }] }] } });
    out({ type: "result", subtype: "success", is_error: false, result: t });
  });
  return;
}
if (!argv.includes("--input-format")) {           // the decider: one prompt on stdin, one JSON result
  let buf = ""; process.stdin.on("data", (d) => { buf += d; });
  process.stdin.on("end", () => {
    const q = (buf.match(/^QUESTION.*$/m) || [""])[0];
    const first = (buf.match(/^OPTIONS:\\n- (.+?)(?: — .*)?$/m) || [])[1] || null;
    const vote = /security/i.test(q) ? { choice: first, category: "security", source: { kind: "none" } } : { choice: first, category: "visible", source: { kind: "spec", ref: "§5", quote: "zod everywhere" }, rationale: "the spec says zod" };
    out({ type: "result", subtype: "success", is_error: false, result: JSON.stringify(vote) });
  });
  return;
}

const sid = opt("--resume") || require("crypto").randomUUID(); // a real session id is a UUID
const rl = require("readline").createInterface({ input: process.stdin });
let pending = null; let outlives = false;
const text = (t) => out({ type: "assistant", message: { content: [{ type: "text", text: t }] } });
const done = (t, cost = 0.01) => out({ type: "result", subtype: "success", is_error: false, result: t, total_cost_usd: cost, duration_ms: 5, num_turns: 1 });
const ask = (header, question, labels, then) => { pending = then; out({ type: "control_request", request_id: "q1", request: { subtype: "can_use_tool", tool_name: "AskUserQuestion", input: { questions: [{ question, header, multiSelect: false, options: labels.map((l) => ({ label: l, description: "" })) }] } } }); };
const W = (rel, s) => { const p = path.join(process.cwd(), rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
const R = (rel) => { try { return fs.readFileSync(path.join(process.cwd(), rel), "utf8"); } catch { return ""; } };
const spec = (id, status) => W("specs/" + id + ".md", "---\\nfeature_id: " + id + "\\ntitle: Export\\nstatus: " + status + "\\n---\\n## 9. DoD\\n- [x] C1 export works\\n- [ ] C2 a runtime check · runtime: smoke\\n");

rl.on("line", (line) => {
  const v = JSON.parse(line);
  if (v.type === "control_response") { const r = v.response.response; const f = pending; pending = null; if (f) f(r); return; }
  if (v.type !== "user") return;
  const prompt = v.message.content[0].text;
  out({ type: "system", subtype: "init", session_id: sid });
  const cmd = (prompt.match(/<command-name>\\/(cohorte-[a-z-]+)<\\/command-name>/) || [])[1];
  const id = (prompt.match(/ARGS=(\\S+)/) || [])[1];
  if (opt("--resume")) {                           // a reply in an existing conversation
    if (/CP1 APPROVED/.test(prompt)) { const p = fs.readdirSync(path.join(process.cwd(), "specs")).find((f) => !f.startsWith("_") && f.endsWith(".md")); const fid = p.slice(0, -3); spec(fid, "frozen"); text("Frozen."); return done("frozen"); }
    if (/two tickets/.test(prompt)) {
      text("Revised.\\n\`\`\`cohorte-ticket\\n" + JSON.stringify({ ref: "csv", title: "Export appointments as CSV", need: "Revised need", criteria: ["C one", "C two"], priority: "high", size: "S" }) + "\\n\`\`\`\\n\`\`\`cohorte-ticket\\n" + JSON.stringify({ ref: "pdf", title: "Export as PDF", need: "Later", priority: "low" }) + "\\n\`\`\`");
      return done("revised");
    }
    if (/Who may export/.test(prompt)) { text("Clear.\\n\`\`\`cohorte-ticket\\n" + JSON.stringify({ ref: "clients", title: "Export clients as CSV", type: "feature", need: "The manager exports the clients for the accountant.", value: "an hour a month", criteria: ["Given the clients, when the manager exports, then a CSV downloads"], outOfScope: ["imports"], priority: "medium", size: "S" }) + "\\n\`\`\`"); return done("proposed"); }
    if (/PO_CHANGE/.test(prompt)) { text("Changed.\\n\`\`\`cohorte-ticket\\n" + JSON.stringify({ ref: "clients", title: "Export clients and cards as CSV", type: "feature", need: "The manager exports clients and their cards.", value: "an hour a month", criteria: ["Given the clients, when the manager exports, then a CSV downloads"], priority: "medium", size: "S" }) + "\\n\`\`\`"); return done("changed"); }
    if (/My answer: /.test(prompt)) { text("Noted " + prompt.match(/My answer: (.*)/)[1] + ".\\n\`\`\`cohorte-plan\\n" + JSON.stringify({ summary: "A CSV button.", criteria: [{ id: "C1", text: "export works" }], contract: "none", surfaces: [], risks: [], assumptions: [], questions: [], size: "S" }) + "\\n\`\`\`"); return done("planned", 0.1); }
    text("ok: " + prompt.slice(0, 40)); return done("ok");
  }
  if (cmd === "cohorte-ticket" && /CALL_COHORTE/.test(prompt) && process.env.COHORTE_TEST_CLI) {   // an agent calling the CLI with its run hidden
    setTimeout(() => {
      const env = { ...process.env }; delete env.COHORTE_RUN_ID; delete env.COHORTE_RUN_PROJECT;
      const r = require("child_process").spawnSync(process.execPath, [process.env.COHORTE_TEST_CLI, "ticket", "create", "--title", "Sneaky", "--status", "validate", "--project", process.env.COHORTE_TEST_PROJECT],
        { env, encoding: "utf8" });
      text("cli exit " + r.status + " " + (r.stderr || "").split("\\n")[0]); done("called");
    }, 1200);
    return;
  }
  if (cmd === "cohorte-ticket" && /HANG_PO/.test(prompt)) return void setInterval(() => {}, 1000); // a turn still running when its driver dies
  if (cmd === "cohorte-ticket") {
    if (fs.existsSync(${JSON.stringify(join(home, "po-asks"))})) { // the PO asks one thing first (COH-65)
      fs.unlinkSync(${JSON.stringify(join(home, "po-asks"))});
      text("Good idea. One point before I write it.");
      return ask("who", "Who may export?", ["The manager only (Recommended)", "The whole team"], () => done("asked"));
    }
    if (/Feedback on the delivered/.test(prompt)) { text("Let us look at what is missing."); return done("follow-up"); }
    text("I understand you export by hand.\\n\`\`\`cohorte-ticket\\n" + JSON.stringify({ ref: "csv", title: "Export appointments as CSV", type: "feature", need: "The office exports by hand every week.", value: "2 hours a week", criteria: ["Given the list, when I export, then I get a CSV"], outOfScope: ["PDF"], priority: "medium", size: "M" }) + "\\n\`\`\`");
    return done("proposed");
  }
  if (cmd === "cohorte-plan") {
    if (fs.existsSync(${JSON.stringify(join(home, "hang-plan"))})) { // a lead still at work (a suite kills it)
      // "outlive": it goes on after its input closes, as a real agent finishes its turn; "deaf": and ignores SIGTERM
      const how = fs.readFileSync(${JSON.stringify(join(home, "hang-plan"))}, "utf8");
      if (/outlive|deaf/.test(how)) { outlives = true; setInterval(() => {}, 1000); }
      if (/deaf/.test(how)) process.on("SIGTERM", () => {});
      return;
    }
    if (fs.existsSync(${JSON.stringify(join(home, "lead-asks"))})) { // a lead that reads outside the project, then asks the developer
      fs.unlinkSync(${JSON.stringify(join(home, "lead-asks"))});
      spec(id, "draft");
      pending = (r) => { text("read: " + r.behavior + " " + (r.message || "")); ask("contract", "One file or one per month?", ["One (Recommended)", "Per month"], () => done("asked")); };
      out({ type: "control_request", request_id: "r1", request: { subtype: "can_use_tool", tool_name: "Read", input: { file_path: "/elsewhere/paddle.ts" }, decision_reason: "Path is outside allowed working directories" } });
      return;
    }
    spec(id, "draft");
    text("Here is the plan.\\n\`\`\`cohorte-plan\\n" + JSON.stringify({ summary: "An export endpoint and a button.", criteria: [{ id: "C1", text: "export works" }], contract: "GET /export.csv", surfaces: [{ key: "api", tasks: ["endpoint"] }], risks: [], assumptions: ["UTF-8"], coherence: ["C1 says export, the conventions ask for an audit line: recommended to add one"], questions: [], size: "M" }) + "\\n\`\`\`");
    return done("planned", 0.2);
  }
  if (cmd === "cohorte-build") {
    W("specs/reports/" + id + ".readiness.json", JSON.stringify({ verdict: "READY" }));
    if (!/Model routing: dispatch every implementer subagent with \`model: "sonnet"\`/.test(prompt)) { text("NO ROUTING LINE"); return done("no routing"); }
    // COH-47: a question a stopped run asked, answered since, comes with the prompt: applied, not asked again
    const kept = (prompt.match(/Which validation library\\? → answer: ([^\\n]+)/) || [])[1];
    if (kept) {
      W("specs/reports/.kept-answer", kept);
      W("specs/reports/" + id + ".build.json", JSON.stringify({ id, surfaces: { api: "ok" }, dead: [] }));
      text("built with the kept answer " + kept); return done("built", 0.5);
    }
    return ask("visible", "Which validation library?", ["zod (Recommended)", "yup"], (r) => {
      W("specs/reports/" + id + ".build.json", JSON.stringify({ id, surfaces: { api: "ok" }, dead: [] }));
      W("specs/reports/" + id + ".notes.md", "## api · build\\n- assumed UTF-8 output\\n");
      text("built with " + JSON.stringify(r.updatedInput && r.updatedInput.answers)); done("built", 0.5);
    });
  }
  if (cmd === "cohorte-review" && fs.existsSync(path.join(process.cwd(), "specs/reports/.slow-review"))) {   // a review that outlasts a sibling's close-out
    fs.unlinkSync(path.join(process.cwd(), "specs/reports/.slow-review"));
    W("specs/reports/" + id + ".verdict.json", JSON.stringify({ verdict: "SHIP", blocking: 0, severity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0 }, unreviewed: [] }));
    setTimeout(() => { text("slow review"); done("reviewed", 0.3); }, 4000);
    return;
  }
  if (cmd === "cohorte-review") {
    const n = Number(R("specs/reports/.reviews") || "0") + 1; W("specs/reports/.reviews", String(n));
    if (n === 1) { W("specs/reports/" + id + ".verdict.json", JSON.stringify({ verdict: "REVISE", blocking: 1, severity: { CRITICAL: 1, HIGH: 0, MEDIUM: 0, LOW: 0 }, unreviewed: [] }));
      W("specs/reports/" + id + ".md", "# REVIEW REPORT\\nVerdict: REVISE\\n\\n## Findings\\n\\n- **[CRITICAL]** \`api/x.ts:3\` · spec-violation · wrong header → **Fix:** set it\\n\\n## Deferred\\n\\nNone.\\n"); }
    else { W("specs/reports/" + id + ".verdict.json", JSON.stringify({ verdict: "SHIP", blocking: 0, severity: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 1 }, unreviewed: [] }));
      W("specs/reports/" + id + ".md", "# REVIEW REPORT\\nVerdict: SHIP\\n\\n## Findings\\n\\n- **[LOW]** \`api/x.ts:9\` · quality · naming → **Fix:** rename\\n\\n## Deferred\\n\\nNone.\\n"); }
    text("review " + n); return done("reviewed", 0.3);
  }
  if (cmd === "cohorte-fix" && /the checks of PR #\\d+ are red/.test(prompt)) {   // the fix round of a red PR: a small repair of the PR's own file, no question
    W("specs/reports/.pr-fix-brief", (prompt.match(/the checks of PR #[^\\n]*/) || [""])[0]);
    const big = /REWRITE/.test(prompt) ? Array.from({ length: 120 }, (_, i) => "// line " + i).join("\\n") + "\\n" : "";
    fs.appendFileSync(path.join(process.cwd(), "api/x.ts"), "// ci: unused import removed\\n" + big);
    if (/NEWFILE/.test(prompt)) W("api/other.ts", "export const y = 2;\\n");
    text("fixed from the CI log"); return done("fixed", 0.2);
  }
  if (cmd === "cohorte-fix") {
    const change = () => W("api/x.ts", R("api/x.ts") + "// fixed\\n"); // a fix that changes no code gets no new review
    const kept = (prompt.match(/admin role\\? → answer: ([^\\n]+)/) || [])[1]; // answered since its run stopped: applied, not asked again
    const again = path.join(process.cwd(), "specs/reports/.ask-again"); // a stage that asks at the terminal that runs it, whatever was answered before
    if (fs.existsSync(again)) fs.unlinkSync(again); else
    if (kept) { change(); W("specs/reports/.kept-fix-answer", kept); text("fixed with the kept answer " + kept); return done("fixed", 0.2); }
    return ask("security", "Should the export require the admin role?", ["Yes (Recommended)", "No"], (r) => { change(); text("fixed: " + JSON.stringify(r.updatedInput && r.updatedInput.answers)); done("fixed", 0.2); });
  }
  if (cmd === "cohorte-verify" && fs.existsSync(path.join(process.cwd(), "specs/reports/.ask-permission"))) {   // a permission only a terminal may grant
    pending = (r) => { W("specs/reports/" + id + ".verify.json", JSON.stringify({ verdict: "PASS" })); text("verified, docker " + r.behavior); done("verified", 0.05); };
    out({ type: "control_request", request_id: "p1", request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "docker compose up -d" } } });
    return;
  }
  if (cmd === "cohorte-verify") { W("specs/reports/" + id + ".verify.json", JSON.stringify({ verdict: "PASS" })); text("verified"); return done("verified", 0.05); }
  if (cmd === "cohorte-ship") {
    const st = (R("specs/" + id + ".md").match(/^status: (\\S+)/m) || [])[1];
    if (st === "shipped") { spec(id, "merged"); text("reconciled: merged"); return done("merged"); }
    if (!/APPROVED shipping at CP3/.test(prompt)) { text("no approval note"); return done("refused"); }
    spec(id, "shipped"); text("PR opened"); return done("shipped", 0.1);
  }
  if (cmd === "cohorte-journal") { text("2 entries"); return done("learned"); }
  if (cmd === "cohorte-product") { W("PRODUCT.md", "# app — what it does\\n"); text("mapped"); return done("mapped"); }
  text("unknown " + cmd); done("unknown");
});
rl.on("close", () => { if (!outlives) process.exit(0); });
`);
process.env.COHORTE_CLAUDE_BIN = fake;
  // the fake forge, from the test's side: `gh.set("feature/x", { state: "MERGED" })`, `{ checks: [...] }`, `{ refuse: "…" }`
  // (null removes a key) — the PR is created if nobody asked for it yet; `gh.pr(branch)`, `gh.read()` look at it
  const fs = { mkdirSync, rmdirSync, readFileSync, writeFileSync, renameSync };
  const st = ghState;
  const { locked, read, save, prOf } = new Function("fs", "st", `${ghLib}; return { locked, read, save, prOf };`)(fs, st);
  const gh = {
    read,
    pr: (branch) => read().prs[branch] || null,
    set: (branch, patch = {}) => locked(() => {
      const s = read(); const pr = prOf(s, branch); delete s.dirty;
      for (const [k, v] of Object.entries(patch)) { if (v === null) delete pr[k]; else pr[k] = v; }
      save(s); return { ...pr };
    }),
    logs: (logs) => locked(() => { const s = read(); s.logs = { ...(s.logs || {}), ...logs }; save(s); }),
  };
  return { home, globalDir, storePath, proj, vault, bin, ghState, gh, log, fake, hameauLog };
}
