#!/usr/bin/env node
// Behavioural tests for core/workflows/*.js.
//
// The workflow runtime hands a script an async function body with agent() /
// parallel() / pipeline() / phase() / log() / args / budget injected. Nothing in
// a script touches the filesystem, so the whole orchestration is testable by
// injecting stub agents and asserting the returned verdict object.
//
// This exists because of one specific failure mode: agent() resolves to `null`
// when a subagent dies, and a dead reviewer produces zero findings — which is
// byte-identical to a clean surface. review.js scored that as SHIP over code no
// reviewer had read. A unit test is the only thing that catches it: the
// structural checks in validate-core.mjs cannot see verdict logic.
//
//   node scripts/test-workflows.mjs

import { readFileSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

const PROFILE = {
  name: "testproj",
  vcs: { default_branch: "main" },
  contract: { enabled: false, path: "packages/shared/src", ext: "ts", mechanism: "none" },
  commands: { typecheck: "tsc --noEmit", lint_quiet: "lint -q", test_quiet: "test --dot" },
  surfaces: [
    { key: "backend", path: "apps/api", agent: "backend", uses_design: false },
    { key: "frontend", path: "apps/web", agent: "frontend", uses_design: true },
  ],
};

const TOUCHED = [
  { key: "backend", diff: "specs/reports/f.backend.diff", files: ["apps/api/a.ts"] },
  { key: "frontend", diff: "specs/reports/f.frontend.diff", files: ["apps/web/b.tsx"] },
];

const finding = (over = {}) => ({
  severity: "HIGH", file: "apps/api/a.ts", line: 3, kind: "quality",
  problem: "p", fix: "f", ...over,
});

// Run one workflow script with a `reply(prompt, opts) => value` stub in place of
// every agent call, and an optional `wf(name, args)` stub in place of nested
// workflow() calls (a workflow may run another as a child). Returns
// { result, calls, prompts } — prompts keyed by label, for byte-identity asserts.
async function run(script, reply, args = { feature: "feat-x" }, wf, budgetStub) {
  const text = readFileSync(join(root, "core/workflows", script), "utf8")
    .replace(/^export const meta/m, "const meta");
  const calls = [];
  const prompts = {};
  const agent = async (prompt, opts = {}) => {
    calls.push(opts.label || "(unlabelled)");
    prompts[opts.label || "(unlabelled)"] = prompt;
    return reply(prompt, opts, calls);
  };
  // Mirrors the runtime's contract: a thunk that throws resolves to null, the
  // call itself never rejects.
  const parallel = thunks =>
    Promise.all(thunks.map(t => Promise.resolve().then(t).catch(() => null)));
  // Each item runs through every stage independently; a throwing stage drops
  // that item to null and skips its remaining stages.
  const pipeline = (items, ...stages) =>
    Promise.all(items.map(async (item, i) => {
      let v = item;
      for (const s of stages) {
        try { v = await s(v, item, i); } catch { return null; }
      }
      return v;
    }));
  const fn = new AsyncFunction(
    "agent", "parallel", "pipeline", "phase", "log", "args", "budget", "workflow", text);
  const result = await fn(
    agent, parallel, pipeline, () => {}, () => {}, args,
    budgetStub || { total: null, spent: () => 0, remaining: () => Infinity },
    wf || (async () => {}));
  return { result, calls, prompts };
}

// A budget stub whose spent() grows with every agent/workflow call — what the runtime's
// counter does — so token deltas in the scripts come out non-zero and orderable.
const tickingBudget = () => {
  let n = 0;
  return { total: null, spent: () => (n += 1000), remaining: () => Infinity };
};

// A reply table keyed by label prefix; the first matching prefix wins.
const replier = table => (prompt, opts) => {
  const label = opts.label || "";
  for (const [prefix, value] of table) {
    if (label === prefix || label.startsWith(prefix)) {
      return typeof value === "function" ? value(label) : value;
    }
  }
  return "ok";
};

// audit.js reads the backlog back before merging into it; most tests start with none.
const NO_BACKLOG = ["read-backlog", { exists: false, lineCount: 0, domains: [] }];

const BASE_REVIEW = [
  ["profile", PROFILE],
  ["preflight", { pass: true }],
  ["stage-diff", { surfaces: TOUCHED }],
  ["stage-report", "done"],
];

console.log("review.js");
{
  const { result } = await run("review.js", replier([
    ["review:", { verdict: "SHIP", findings: [] }], ...BASE_REVIEW,
  ]));
  check("clean run ⇒ SHIP", result.verdict === "SHIP", `got ${result.verdict}`);
  check("clean run ⇒ no unreviewed surfaces", (result.unreviewedSurfaces || []).length === 0);
  check("clean run ⇒ next is /cohorte-ship", String(result.next).startsWith("/cohorte-ship"), result.next);
}
{
  // THE regression: every reviewer dies ⇒ zero findings ⇒ must NOT read as SHIP.
  const { result } = await run("review.js", replier([
    ["review:", null], ...BASE_REVIEW,
  ]));
  check("all reviewers dead ⇒ not SHIP", result.verdict !== "SHIP", `got ${result.verdict}`);
  check("all reviewers dead ⇒ both surfaces reported unreviewed",
    (result.unreviewedSurfaces || []).join(",") === "backend,frontend",
    JSON.stringify(result.unreviewedSurfaces));
  check("all reviewers dead ⇒ next says re-run",
    /re-run the review/.test(result.next), result.next);
}
{
  // One dead reviewer must not be masked by the other surface coming back clean.
  const { result } = await run("review.js", replier([
    ["review:backend", null],
    ["review:", { verdict: "SHIP", findings: [] }],
    ...BASE_REVIEW,
  ]));
  check("one reviewer dead ⇒ not SHIP", result.verdict !== "SHIP", `got ${result.verdict}`);
  check("one reviewer dead ⇒ names only that surface",
    (result.unreviewedSurfaces || []).join(",") === "backend", JSON.stringify(result.unreviewedSurfaces));
}
{
  // A SHIP carrying HIGH findings is a real verdict, but it is not "go ship it":
  // the conversational /cohorte-review routes any surviving HIGH to /cohorte-fix.
  const { result } = await run("review.js", replier([
    ["review:", { verdict: "SHIP", findings: [finding()] }], ...BASE_REVIEW,
  ]));
  check("SHIP + HIGH findings ⇒ verdict still SHIP", result.verdict === "SHIP");
  check("SHIP + HIGH findings ⇒ next routes to /cohorte-fix, not /cohorte-ship",
    String(result.next).startsWith("/cohorte-fix"), result.next);
}
{
  const { result } = await run("review.js", replier([
    ["review:", { verdict: "SHIP", findings: [finding({ severity: "LOW" })] }], ...BASE_REVIEW,
  ]));
  check("SHIP + only LOW ⇒ next is /cohorte-ship", String(result.next).startsWith("/cohorte-ship"), result.next);
}
{
  // D4 — /cohorte-ship refuses a SHIP without the freshness stamp, so the stamp IS the
  // certification: written on a clean bill only, never over a surviving HIGH/MEDIUM.
  const high = await run("review.js", replier([
    ["review:", { verdict: "SHIP", findings: [finding({ severity: "MEDIUM" })] }], ...BASE_REVIEW,
  ]));
  check("SHIP + MEDIUM ⇒ no freshness stamp, no DoD tick in the staging prompt",
    !/Stamp the freshness gate/.test(high.prompts["stage-report"]) && !/Tick the spec DoD/.test(high.prompts["stage-report"]));
  check("SHIP + MEDIUM ⇒ verdict.json carries the MEDIUM count ship gates on",
    /"MEDIUM":[1-9]/.test(high.prompts["stage-report"]), high.prompts["stage-report"].match(/"severity":\{[^}]*\}/)?.[0]);
  const clean = await run("review.js", replier([
    ["review:", { verdict: "SHIP", findings: [] }], ...BASE_REVIEW,
  ]));
  check("clean SHIP ⇒ the stamp is written",
    /Stamp the freshness gate/.test(clean.prompts["stage-report"]));
}
{
  // Deferred findings are real but out of the feature's scope: they must be
  // counted and routed to the backlog, yet move NEITHER the verdict nor `clean`.
  // Both halves matter — a deferred item that blocks costs a fix loop it was
  // deferred out of, and one that is dropped is the leak the section exists to close.
  const deferred = [{
    severity: "HIGH", file: "apps/api/legacy.ts", line: 9, kind: "quality",
    problem: "p", fix: "f", outOfScope: "predates this feature; diff never touched it",
  }];
  let stagePrompt = "";
  const { result, calls } = await run("review.js", (prompt, opts) => {
    const label = opts.label || "";
    if (label.startsWith("review:")) return { verdict: "SHIP", findings: [], deferred };
    if (label === "stage-report") { stagePrompt = prompt; return "done"; }
    return replier(BASE_REVIEW)(prompt, opts);
  });
  check("deferred-only ⇒ verdict still SHIP", result.verdict === "SHIP", `got ${result.verdict}`);
  check("deferred-only ⇒ next is /cohorte-ship (not a fix loop)",
    String(result.next).startsWith("/cohorte-ship"), result.next);
  check("deferred are counted (both surfaces)", result.deferred === 2, `got ${result.deferred}`);
  check("deferred stay out of the severity counts",
    Object.values(result.counts).every(n => n === 0), JSON.stringify(result.counts));
  check("deferred are routed to the refactor backlog",
    /refactor-backlog\.md/.test(stagePrompt) && /deferred:feat-x/.test(stagePrompt),
    stagePrompt.slice(0, 200));
  check("deferred are never cross-checked (no verify agent spawned)",
    !calls.some(c => c.startsWith("verify:")) && result.refutedByCrossCheck === 0,
    calls.join(","));
}
{
  // An item no stage can do (a design nobody can open) is not a finding: no count, no verdict, no fix loop — it
  // reaches verdict.json's out_of_reach, where the autopilot stops and asks the developer.
  const outOfReach = [{ item: "compare the screen with the Figma frames", why: "no Figma tool in any run", needs: "a Figma server the runs can open" }];
  let stagePrompt = "";
  const { result } = await run("review.js", (prompt, opts) => {
    const label = opts.label || "";
    if (label.startsWith("review:")) return { verdict: "SHIP", findings: [], outOfReach };
    if (label === "stage-report") { stagePrompt = prompt; return "done"; }
    return replier(BASE_REVIEW)(prompt, opts);
  });
  check("out of reach ⇒ verdict still SHIP, no severity count", result.verdict === "SHIP" && Object.values(result.counts).every(n => n === 0), JSON.stringify(result.counts));
  check("out of reach ⇒ one entry per distinct item (two surfaces said it)", result.outOfReach.length === 1, JSON.stringify(result.outOfReach));
  check("out of reach ⇒ in verdict.json's out_of_reach and the report's Notes, never under Findings",
    /"out_of_reach":\[\{"item":"compare the screen with the Figma frames"/.test(stagePrompt) && /## Findings\n\nNone\./.test(stagePrompt)
      && /## Notes\n\n- out of reach: compare the screen with the Figma frames · why: no Figma tool in any run · needs: a Figma server/.test(stagePrompt), stagePrompt.slice(0, 300));
  check("out of reach ⇒ next never sends it to a fix loop as a finding: it names what is missing", /no stage can do/.test(result.next) && /a Figma server the runs can open/.test(result.next), result.next);
}
{
  const { result } = await run("review.js", replier([
    ["preflight", { pass: false, tail: "boom" }], ...BASE_REVIEW,
  ]));
  check("red preflight ⇒ ABORTED", result.verdict === "ABORTED", `got ${result.verdict}`);
}
{
  const { calls } = await run("review.js", replier([
    ["preflight", { pass: false, tail: "boom" }], ...BASE_REVIEW,
  ]));
  check("red preflight ⇒ zero reviewers spawned",
    !calls.some(c => c.startsWith("review:")), calls.join(","));
}

// ── args normalisation ───────────────────────────────────────────────────────
// The runtime passes `args` through verbatim, so a caller that JSON-encodes it
// hands the script a string. That string used to become the feature id itself —
// which is how a report was written to `specs/reports/{"feature": "x"}.md`.
console.log("args");
{
  const { result } = await run("review.js", replier([
    ["review:", { verdict: "SHIP", findings: [] }], ...BASE_REVIEW,
  ]), JSON.stringify({ feature: "feat-x" }));
  check("review: a JSON-encoded args string is parsed, not used as the id",
    result.verdict === "SHIP", `got ${result.verdict}`);
}
{
  let threw = "";
  try {
    await run("review.js", replier([...BASE_REVIEW]), { feature: '{"feature": "feat-x"}' });
  } catch (e) { threw = e.message; }
  check("review: a non-slug feature id throws before anything is written",
    /not a slug/.test(threw), threw || "(did not throw)");
}
{
  let threw = "";
  try {
    await run("review.js", replier([...BASE_REVIEW]), { feature: "../../etc/passwd" });
  } catch (e) { threw = e.message; }
  check("review: a path-shaped feature id is rejected",
    /not a slug/.test(threw), threw || "(did not throw)");
}

// ── Phase 0 profile handling ─────────────────────────────────────────────────
// A haiku profile-reader intermittently returns the profile as a JSON *string*
// under a wrapper field instead of at the top level. The old schema accepted that
// wrapper, so `surfaces` read as undefined ⇒ [] ⇒ parallel([]) ⇒ zero agents
// dispatched — and because every later guard compares against `surfaces`, an
// empty list made them all vacuously pass: a run reported a verdict having done
// nothing, indistinguishable from a clean run with an empty diff. Two properties
// are pinned per workflow: a wrapped return is recovered, an empty one aborts.
console.log("profile phase");
const WRAPPED = { output: JSON.stringify(PROFILE) };
const EMPTY_PROFILE = { ...PROFILE, surfaces: [] };
{
  const { result } = await run("review.js", replier([
    ["profile", WRAPPED],
    ["review:", { verdict: "SHIP", findings: [] }], ...BASE_REVIEW,
  ]));
  check("review: a string-wrapped profile is unwrapped, not silently empty",
    result.verdict === "SHIP", `got ${result.verdict}`);
}
{
  const { result, calls } = await run("review.js", replier([["profile", EMPTY_PROFILE], ...BASE_REVIEW]));
  check("review: no surfaces ⇒ ABORTED, not a verdict",
    result.verdict === "ABORTED", `got ${result.verdict}`);
  check("review: no surfaces ⇒ zero reviewers spawned",
    !calls.some(c => c.startsWith("review:")), calls.join(","));
}
{
  const { result } = await run("audit.js", replier([
    ["profile", EMPTY_PROFILE], ["gates", { failures: [] }], NO_BACKLOG, ["write-backlog", "done"],
  ]), {});
  check("audit: no surfaces ⇒ error, not an empty backlog",
    /no surfaces/.test(result.error || ""), JSON.stringify(result));
}

// The reader can also keep the top level but serialize each nested value. `surfaces`
// still looks fine, so nothing aborted: `commands` read as a string gave preflight no
// check to run, and `contract` read as a string switched the contract gate off.
const FIELD_STRINGIFIED = {
  ...PROFILE,
  vcs: JSON.stringify(PROFILE.vcs),
  contract: JSON.stringify({ ...PROFILE.contract, enabled: true }),
  commands: JSON.stringify(PROFILE.commands),
};
{
  const { result, prompts } = await run("review.js", replier([
    ["profile", FIELD_STRINGIFIED],
    ["review:", { verdict: "SHIP", findings: [] }], ...BASE_REVIEW,
  ]));
  check("review: field-stringified commands still reach preflight",
    /tsc --noEmit/.test(String(prompts.preflight)), String(prompts.preflight).slice(0, 160));
  check("review: a field-stringified profile still gets a verdict",
    result.verdict === "SHIP", `got ${result.verdict}`);
}
{
  const { result } = await run("review.js", replier([
    ["profile", { ...FIELD_STRINGIFIED, surfaces: JSON.stringify(PROFILE.surfaces) }],
    ["review:", { verdict: "SHIP", findings: [] }], ...BASE_REVIEW,
  ]));
  check("review: stringified surfaces are decoded, not mistaken for a wrapper",
    result.verdict === "SHIP", `got ${result.verdict}`);
}
{
  const { prompts } = await run("audit.js", replier([
    ["profile", FIELD_STRINGIFIED], ["gates", { failures: [] }],
    ["audit:", { items: [] }], NO_BACKLOG, ["write-backlog", "done"],
  ]), {});
  check("audit: field-stringified commands still reach the gates",
    /tsc --noEmit/.test(String(prompts.gates)), String(prompts.gates).slice(0, 160));
}
// Workflow scripts are self-contained, so unwrapProfile is copied into each one:
// pin the copies together so a fix to one cannot silently miss the others.
{
  const SCRIPTS = ["audit.js", "review.js"];
  const bodies = SCRIPTS.map(s => {
    const text = readFileSync(join(root, "core/workflows", s), "utf8");
    const m = text.match(/^const unwrapProfile = [\s\S]*?^}$/m);
    return m ? m[0] : null;
  });
  for (const s of SCRIPTS) {
    const text = readFileSync(join(root, "core/workflows", s), "utf8");
    const schema = (text.match(/^const PROFILE = \{[\s\S]*?^\}$/m) || [""])[0];
    check(`${s}: PROFILE declares commands, contract and vcs as objects`,
      ["commands", "contract", "vcs"].every(k => new RegExp(`\\b${k}: \\{ type: 'object'`).test(schema)), schema.slice(-300));
  }
  check("unwrapProfile is identical in every workflow",
    bodies.every(b => b && b === bodies[0]),
    SCRIPTS.filter((s, i) => bodies[i] !== bodies[0]).join(","));
}
for (const script of ["audit.js", "review.js"]) {
  const text = readFileSync(join(root, "core/workflows", script), "utf8");
  check(`${script}: <core> is never defined as a shell expression to run`,
    !text.includes('<core> = "${CLAUDE_CONFIG_DIR'), "the gate denies a computed command name");
}

// ── the merged report is read back by the engine (audit WORKFLOW-REPORT-FORMAT) ──
// specs/reports/<id>.md has two writers (the review agent, this workflow) and one reader:
// engine/src/findings.ts, which feeds the checkpoint's "deferred by the review" list and the
// screen. The workflow wrote `- [HIGH] …` where the reader matches the agent's `- **[HIGH]** …`,
// so a workflow review showed a verdict and counts over zero findings. Parse what the workflow
// stages with the real parser (needs engine/dist: npm run build:engine).
console.log("review.js report ⇄ findings parser");
{
  const { createRequire } = await import("node:module");
  const { parseReviewReport } = createRequire(import.meta.url)(join(root, "engine/dist/src/findings.js"));
  const deferred = [{
    severity: "MEDIUM", file: "apps/api/legacy.ts", line: 9, kind: "quality",
    problem: "old helper swallows errors", fix: "rethrow", outOfScope: "predates this feature",
  }];
  const { prompts } = await run("review.js", (prompt, opts) => {
    const label = opts.label || "";
    if (label === "review:backend") return { verdict: "REVISE", findings: [finding({ problem: "no test for the new route", fix: "add one" })], deferred };
    if (label.startsWith("review:")) return { verdict: "SHIP", findings: [] };
    return replier(BASE_REVIEW)(prompt, opts);
  });
  const body = (/<<<REPORT\n([\s\S]*?)\nREPORT\n/.exec(prompts["stage-report"]) || [])[1] || "";
  const parsed = parseReviewReport(body);
  check("the staged report's finding is read back by the engine's parser",
    parsed.findings.length === 1 && parsed.findings[0].severity === "HIGH" && parsed.findings[0].file === "apps/api/a.ts"
      && parsed.findings[0].line === 3 && parsed.findings[0].category === "quality"
      && parsed.findings[0].problem === "no test for the new route" && parsed.findings[0].fix === "add one",
    JSON.stringify(parsed.findings));
  check("…and so is the deferred one, with its out-of-scope reason alone (no `deferred:<id>` folded in)",
    parsed.deferred.length === 1 && parsed.deferred[0].category === "quality"
      && parsed.deferred[0].outOfScope === "predates this feature",
    JSON.stringify(parsed.deferred));
  check("…and the verdict", parsed.verdict === "SHIP", String(parsed.verdict));
  // One category list for a deferred line: the agent's template. `rule` is the audit's word; the
  // parser does not know it and would read it as the start of the problem.
  const wfText = readFileSync(join(root, "core/workflows/review.js"), "utf8");
  const agentKinds = (/^## Deferred\n\n- \*\*\[<SEVERITY>\]\*\* `<file>:<line>` · <([a-z|-]+)>/m.exec(
    readFileSync(join(root, "core/agents/cohorte-review.md"), "utf8")) || [])[1] || "";
  const wfKinds = (/const DEFERRED = \{[\s\S]*?kind: \{ enum: \[([^\]]+)\]/.exec(wfText) || [])[1] || "";
  check("the workflow's deferred kinds are the review agent's",
    agentKinds !== "" && wfKinds.replace(/['\s]/g, "").split(",").sort().join("|") === agentKinds.split("|").sort().join("|"),
    `${wfKinds} vs ${agentKinds}`);
  const cmd = readFileSync(join(root, "core/commands/cohorte-review.md"), "utf8");
  check("…and so are the ones /cohorte-review §3.5 routes to the backlog",
    cmd.includes(`· <${agentKinds}> · <concrete fix> · deferred:$ARGUMENTS`), agentKinds);
}

// ── the dead-agent family, swept across every terminal/staging agent ─────────
// `agent()` returns null when a subagent dies. Any call whose result is turned
// into a CLAIM (a verdict, a path, "it is on disk") must distinguish "died" from
// "succeeded with nothing to say". This block is the sweep.
console.log("dead-agent sweep");
{
  const { result } = await run("review.js", replier([
    ["stage-diff", null], ...BASE_REVIEW,
  ]));
  check("review: dead diff-stager ⇒ ABORTED, not 'SHIP — nothing to review'",
    result.verdict === "ABORTED", `got ${result.verdict}: ${result.reason}`);
}
{
  const { result } = await run("review.js", replier([
    ["stage-report", null],
    ["review:", { verdict: "SHIP", findings: [] }], ...BASE_REVIEW,
  ]));
  check("review: dead report-stager ⇒ reportStaged false", result.reportStaged === false);
  check("review: dead report-stager ⇒ report path not claimed",
    !/^specs\//.test(String(result.report)), result.report);
  check("review: dead report-stager ⇒ next says nothing was written",
    /NEVER written/.test(result.next), result.next);
}
{
  // audit review-workflow-stale-verdict-when-staging-dies: round 1 left verdict.json = SHIP and a stamp that
  // still matches the tree; round 2 finds a CRITICAL but its staging agent dies. Every abort path overwrites
  // verdict.json for exactly that reason — the last step did not, and /cohorte-ship read the old SHIP.
  let verdictPrompt = "";
  const dead = stager => run("review.js", (prompt, opts) => {
    const label = opts.label || "";
    if (label === "stage-verdict") { verdictPrompt = prompt; return "done"; }
    if (label === "stage-report") return stager;
    if (label.startsWith("verify:")) return { refuted: false, reason: "holds" };
    if (label === "review:backend") return { verdict: "REVISE", findings: [finding({ severity: "CRITICAL" })] };
    if (label.startsWith("review:")) return { verdict: "SHIP", findings: [] };
    return replier(BASE_REVIEW)(prompt, opts);
  });
  const { result, calls } = await dead(null);
  check("review: dead report-stager ⇒ the stale verdict.json is overwritten (aborted: stage-report, BLOCK)",
    calls.includes("stage-verdict") && /"aborted":"stage-report"/.test(verdictPrompt) && /"verdict":"BLOCK"/.test(verdictPrompt)
      && !/"verdict":"SHIP"/.test(verdictPrompt), `${calls.join(",")} ${verdictPrompt.slice(-160)}`);
  check("…and the returned verdict is still the real one", result.verdict === "REVISE" && result.reportStaged === false, JSON.stringify(result.verdict));
  verdictPrompt = "";
  const refused = await dead("I could not get it done: the Write was denied");
  check("review: a stager that says it could NOT get it done is not 'done'",
    refused.result.reportStaged === false && /"aborted":"stage-report"/.test(verdictPrompt), `${refused.result.reportStaged} ${verdictPrompt.slice(-80)}`);
  for (const said of ["Done. The report, the verdict and the metrics line are staged.", "All six steps ran.\n\ndone"]) {
    // (review) a stager that did the work and says so in a sentence must not have its verdict.json overwritten
    verdictPrompt = "";
    const chatty = await dead(said);
    check(`review: ${JSON.stringify(said.slice(0, 24))}… is done — a staged verdict is not overwritten by the abort`,
      chatty.result.reportStaged === true && verdictPrompt === "" && !chatty.calls.includes("stage-verdict"), `${chatty.result.reportStaged} ${chatty.calls.join(",")}`);
  }
  verdictPrompt = "";
  const notDone = await dead("The Write to verdict.json was denied.\nNot done.");
  check("review: `Not done.` on its own line is not done", notDone.result.reportStaged === false && /"aborted":"stage-report"/.test(verdictPrompt), String(notDone.result.reportStaged));
  verdictPrompt = "";
  const ok = await dead(" Done.\n");
  check("review: `Done.` is done — no abort written over a staged report",
    ok.result.reportStaged === true && verdictPrompt === "" && !ok.calls.includes("stage-verdict"), `${ok.result.reportStaged} ${ok.calls.join(",")}`);
}
{
  const { result } = await run("audit.js", replier([
    ["profile", PROFILE], ["gates", { failures: [] }],
    ["audit:backend", null],
    ["audit:", { items: [] }], NO_BACKLOG, ["write-backlog", "done"],
  ]), {});
  check("audit: dead auditor ⇒ the domain is listed as NOT audited",
    (result.notAudited || []).join(",") === "backend", JSON.stringify(result.notAudited));
  check("audit: dead auditor ⇒ next tells you to re-audit it",
    /re-audit backend/.test(result.next), result.next);
}
{
  const { result } = await run("audit.js", replier([
    ["profile", PROFILE], ["gates", { failures: [] }],
    ["audit:", { items: [] }], NO_BACKLOG, ["write-backlog", null],
  ]), {});
  check("audit: dead backlog writer ⇒ path not claimed",
    !/^specs\//.test(String(result.backlog)), result.backlog);
}

// ── audit.js — smoke-level: it must return, not throw ─────────────────────────
console.log("audit.js");
{
  const { result } = await run("audit.js", replier([
    ["profile", PROFILE],
    ["gates", { failures: [] }],
    ["audit:", { items: [{ severity: "HIGH", file: "apps/api/a.ts", line: 1, kind: "tdd", fix: "add a test" }] }],
    NO_BACKLOG, ["write-backlog", "done"],
  ]), {});
  check("audit returns a backlog path", result.backlog === "specs/refactor-backlog.md", JSON.stringify(result));
  check("audit counts every domain (surfaces + shared)",
    Object.keys(result.domains || {}).join(",") === "backend,frontend,shared", JSON.stringify(result.domains));
}

// ── review.js — the machine verdict contract ────────────────────────────────
console.log("review.js verdict contract");
{
  const { result } = await run("review.js", replier([
    ["preflight", { pass: false, tail: "boom" }], ...BASE_REVIEW,
  ]));
  check("red preflight ⇒ aborted: 'preflight' (what a driver branches on)",
    result.aborted === "preflight", JSON.stringify(result.aborted));
}
{
  // A red preflight still lands the degraded verdict.json — written by the workflow, not
  // as a printf glued onto the preflight's shell call (a compound call prompts every time).
  let verdictPrompt = "";
  const { prompts } = await run("review.js", (prompt, opts) => {
    if (opts.label === "stage-verdict") { verdictPrompt = prompt; return "done"; }
    return replier([["preflight", { pass: false, rc: 1, tail: "boom" }], ...BASE_REVIEW])(prompt, opts);
  });
  check("red preflight ⇒ verdict.json written with aborted: preflight",
    /"aborted":"preflight"/.test(verdictPrompt), verdictPrompt.slice(-160));
  check("the preflight prompt asks for one plain command per shell call (no printf chained on)",
    !/printf '\{/.test(prompts.preflight) && /One plain command per shell call/.test(prompts.preflight), prompts.preflight.slice(0, 200));
}
{
  // ZERO checks: the profile has no runnable command. preflight.cjs would exit 2 ("no
  // commands given") — that is cohorte's setup, not the code, and must not read as red.
  const NOCMD = { ...PROFILE, commands: { typecheck: "<detected>" } };
  let verdictPrompt = "";
  const { result, calls } = await run("review.js", (prompt, opts) => {
    if (opts.label === "stage-verdict") { verdictPrompt = prompt; return "done"; }
    return replier([["profile", NOCMD], ...BASE_REVIEW])(prompt, opts);
  });
  check("zero checks ⇒ aborted: pipeline-misconfigured, not preflight",
    result.verdict === "ABORTED" && result.aborted === "pipeline-misconfigured", JSON.stringify(result));
  check("…the preflight is never even dispatched, no reviewer", !calls.includes("preflight") && !calls.some(c => c.startsWith("review:")), calls.join(","));
  check("…the message says it is a setup problem and names /cohorte-check + /cohorte-update",
    /not a problem in the code/.test(result.reason) && /\/cohorte-check/.test(result.next) && /\/cohorte-update/.test(result.next),
    JSON.stringify(result));
  check("…and the stale verdict.json is overwritten", /"aborted":"pipeline-misconfigured"/.test(verdictPrompt), verdictPrompt.slice(-160));
}
for (const [name, pre] of [
  ["rc 2", { pass: false, rc: 2, tail: "preflight: no commands given" }],
  ["'no commands given' without rc", { pass: false, tail: "preflight: no commands given" }],
  ["a denied call", { pass: false, denied: true, tail: "Blocked by hook: gate.py" }],
]) {
  const { result, calls } = await run("review.js", replier([["preflight", pre], ...BASE_REVIEW]));
  check(`preflight ${name} ⇒ pipeline-misconfigured, zero reviewers`,
    result.aborted === "pipeline-misconfigured" && !calls.some(c => c.startsWith("review:")), JSON.stringify(result));
}
{
  const tail = "preflight: not run — npm run x\npreflight:   defer — …\npreflight: this checkout's gate is older than the installed cohorte, and does not allow the above.";
  const { result } = await run("review.js", replier([["preflight", { pass: false, tail }], ...BASE_REVIEW]));
  check("preflight refused under an older gate ⇒ pipeline-misconfigured, and `cohorte sync` is what to do",
    result.aborted === "pipeline-misconfigured" && /gate of this checkout is older/.test(result.reason) && /cohorte sync/.test(result.next), JSON.stringify(result));
  const shut = await run("review.js", replier([["preflight", { pass: false, tail: "preflight: this checkout's gate cannot be read (/p/.claude/hooks/cohorte-gate.py: EACCES), so…" }], ...BASE_REVIEW]));
  check("…nor under a gate that cannot be read", shut.result.aborted === "pipeline-misconfigured" && /cannot be read/.test(shut.result.reason), JSON.stringify(shut.result));
}
{
  // Green, but files changed while the checks ran: no stamp. One more run settles a formatter; twice is the profile's to change.
  const tail = "preflight: files changed while the checks ran — no stamp: what was checked is not what is there now: src/a.ts";
  const once = await run("review.js", (p, o) => replier([["preflight#again", { pass: true }], ["preflight", { pass: false, rc: 2, tail }], ...BASE_REVIEW])(p, o));
  check("files changed while the checks ran ⇒ the preflight is run once more, then the review goes on",
    once.calls.filter(c => c.startsWith("preflight")).join() === "preflight,preflight#again" && once.calls.some(c => c.startsWith("review:")) && !once.result.aborted
      && once.prompts["preflight#again"] === once.prompts.preflight, JSON.stringify(once.calls));
  const twice = await run("review.js", replier([["preflight", { pass: false, rc: 2, tail }], ...BASE_REVIEW]));
  check("…twice ⇒ pipeline-misconfigured (no fix round), the files and what to change, zero reviewers, no third run",
    twice.result.aborted === "pipeline-misconfigured" && /src\/a\.ts/.test(twice.result.failures) && /only checks/.test(twice.result.next) && twice.calls.filter(c => c.startsWith("preflight")).length === 2 && !twice.calls.some(c => c.startsWith("review:")), JSON.stringify(twice.result));
}
{
  // An empty diff reviewed NOTHING — it used to score SHIP (and an adds-only feature,
  // before untracked files were diffed, reached /cohorte-ship on it). Now an abort whose
  // degraded verdict.json overwrites any stale one.
  let verdictPrompt = "";
  const { result, calls } = await run("review.js", (prompt, opts) => {
    if (opts.label === "stage-verdict") { verdictPrompt = prompt; return "done"; }
    return replier([["stage-diff", { surfaces: [] }], ...BASE_REVIEW])(prompt, opts);
  });
  check("empty diff ⇒ ABORTED/empty-diff, never SHIP",
    result.verdict === "ABORTED" && result.aborted === "empty-diff", JSON.stringify(result));
  check("empty diff ⇒ next never says /cohorte-ship",
    !/\/cohorte-ship/.test(String(result.next)), result.next);
  check("empty diff ⇒ the aborted verdict.json is written (no stale SHIP left behind)",
    /"aborted":"empty-diff"/.test(verdictPrompt) && !/"verdict":"SHIP"/.test(verdictPrompt), verdictPrompt);
  check("empty diff ⇒ zero reviewers", !calls.some(c => c.startsWith("review:")), calls.join(","));
}
{
  // feature-diff.cjs failing (no merge-base, script absent) is not an empty diff.
  const { result } = await run("review.js", replier([
    ["stage-diff", { error: "feature-diff: no merge-base between HEAD and main", surfaces: [] }], ...BASE_REVIEW,
  ]));
  check("feature-diff.cjs error ⇒ ABORTED/stage-diff, not empty-diff",
    result.verdict === "ABORTED" && result.aborted === "stage-diff", JSON.stringify(result));
}
{
  // Staging + self-diff go through feature-diff.cjs — a bare `git diff` misses untracked files.
  const { prompts } = await run("review.js", replier([
    ["review:", { verdict: "SHIP", findings: [] }], ...BASE_REVIEW,
  ]));
  check("stage-diff uses feature-diff.cjs, never a bare `git diff <base>`",
    /feature-diff\.cjs --default main --numstat/.test(prompts["stage-diff"]) && !/git diff main/.test(prompts["stage-diff"]),
    prompts["stage-diff"].slice(0, 240));
  check("the freshness stamp is computed by feature-diff.cjs too",
    /feature-diff\.cjs --base <that base> --digest`/.test(prompts["stage-report"]), prompts["stage-report"].slice(-400));
}
{
  // commands.security: run by the same preflight, after the tests, behind a marker.
  const PRE = "node <core>/pipeline/scripts/preflight.cjs specs/reports/feat-x.preflight.txt ";
  const plain = await run("review.js", replier([["review:", { verdict: "SHIP", findings: [] }], ...BASE_REVIEW]));
  check("no commands.security ⇒ the preflight call is unchanged",
    plain.prompts.preflight.includes(PRE + '"tsc --noEmit" "lint -q" "test --dot"\n') &&
    !/cohorte-security-scans/.test(plain.prompts.preflight), plain.prompts.preflight.slice(0, 300));
  check("no commands.security ⇒ reviewers get no preflight-report slot",
    !/preflight report/.test(plain.prompts["review:backend"]), plain.prompts["review:backend"].slice(-200));

  // a command with `$` and `'` in it, whatever it does: what matters is that the calling shell expands nothing
  const SECRET = 'X="$HOME/r" node ~/.claude/cohorte/pipeline/scripts/secret-scan.cjs gitleaks --default \'main\'';
  const AUDIT = "npm audit --omit=dev --audit-level=high";
  const withSec = { ...PROFILE, commands: { ...PROFILE.commands, security: [AUDIT, "<detected audit>", "", SECRET] } };
  const sec = await run("review.js", replier([
    ["review:", { verdict: "SHIP", findings: [] }], ["profile", withSec], ...BASE_REVIEW,
  ]));
  const line = sec.prompts.preflight.split("\n").find((l) => l.startsWith(PRE)) || "";
  const single = `'${SECRET.replace(/'/g, "'\\''")}'`;
  check("commands.security run after typecheck/lint/tests, behind the marker, in order",
    line === PRE + `"tsc --noEmit" "lint -q" "test --dot" ": cohorte-security-scans" "${AUDIT}" ${single}`, line);
  // The single-quoted form must round-trip to the exact command (no shell is used to check it).
  const unq = single.slice(1, -1).split("'\\''").join("'");
  check("a command with `$` is single-quoted, so the calling shell expands nothing", unq === SECRET, unq);
  check("placeholder and empty security entries are dropped", !/detected audit/.test(line));
  check("commands.security ⇒ each reviewer is pointed at the preflight report's security section",
    /preflight report: specs\/reports\/feat-x\.preflight\.txt \(security section from the line `\$ : cohorte-security-scans`\)$/
      .test(sec.prompts["review:backend"]), sec.prompts["review:backend"].slice(-200));

  const asString = await run("review.js", replier([
    ["review:", { verdict: "SHIP", findings: [] }],
    ["profile", { ...PROFILE, commands: { ...PROFILE.commands, security: AUDIT } }], ...BASE_REVIEW,
  ]));
  check("commands.security given as one string is accepted",
    asString.prompts.preflight.includes(`"test --dot" ": cohorte-security-scans" "${AUDIT}"\n`), asString.prompts.preflight.slice(0, 300));
  const empty = await run("review.js", replier([
    ["review:", { verdict: "SHIP", findings: [] }],
    ["profile", { ...PROFILE, commands: { ...PROFILE.commands, security: [] } }], ...BASE_REVIEW,
  ]));
  check("commands.security: [] ⇒ no marker", !/cohorte-security-scans/.test(empty.prompts.preflight));
  const red = await run("review.js", replier([
    ["profile", withSec], ["preflight", { pass: false, tail: "leak found" }], ...BASE_REVIEW,
  ]));
  check("red preflight with security scans ⇒ ABORTED, reason names commands.security",
    red.result.aborted === "preflight" && /commands\.security/.test(red.result.reason), red.result.reason);
}
{
  // D13: a dead reviewer is retried ONCE, byte-identical, like a dead implementer.
  const { result, calls, prompts } = await run("review.js", (prompt, opts) => {
    const label = opts.label || "";
    if (label === "review:backend") return null;            // first attempt dies
    if (label.startsWith("review:")) return { verdict: "SHIP", findings: [] };
    return replier(BASE_REVIEW)(prompt, opts);
  });
  check("dead reviewer ⇒ retried once, and the retry's report counts (SHIP, nothing unreviewed)",
    result.verdict === "SHIP" && (result.unreviewedSurfaces || []).length === 0
      && calls.filter(c => c === "review:backend#retry").length === 1,
    JSON.stringify([result.verdict, result.unreviewedSurfaces, calls]));
  check("the reviewer retry is byte-identical to the dispatch",
    prompts["review:backend"] === prompts["review:backend#retry"]);
  check("a surface that answered first time is never retried",
    !calls.includes("review:frontend#retry"), calls.join(","));
}
{
  // Per-surface verdicts come from the findings that SURVIVED the cross-check, by the same
  // rule as the merged verdict — not the reviewer's own pre-cross-check verdict.
  let stagePrompt = "";
  const { result } = await run("review.js", (prompt, opts) => {
    const label = opts.label || "";
    if (label.startsWith("verify:")) return { refuted: true, reason: "a guard covers it" };
    if (label.startsWith("review:backend")) return { verdict: "REVISE", findings: [finding({ severity: "CRITICAL" })] };
    if (label.startsWith("review:")) return { verdict: "SHIP", findings: [] };
    if (label === "stage-report") { stagePrompt = prompt; return "done"; }
    return replier(BASE_REVIEW)(prompt, opts);
  });
  check("refuted CRITICAL ⇒ the surface's verdict in verdict.json is SHIP, not the reviewer's REVISE",
    result.verdict === "SHIP" && /"backend":\{"verdict":"SHIP"/.test(stagePrompt), stagePrompt.match(/"surfaces":\{[^}]*\}/)?.[0]);
  check("…and the metrics line agrees", / backend=SHIP:0 /.test(stagePrompt), stagePrompt.slice(-300));
}
{
  // D13: `seconds` is measured by phase-clock.cjs from the preflight's epoch — never a hardcoded 0,
  // never the start an earlier round left on disk: unknown (null) when no epoch came back.
  const withEpoch = await run("review.js", replier([
    ["preflight", { pass: true, epoch: 1700000000 }],
    ["review:", { verdict: "SHIP", findings: [] }], ...BASE_REVIEW,
  ]));
  check("the metrics line is one plain phase-clock call, its start the preflight's epoch",
    /`node <core>\/pipeline\/scripts\/phase-clock\.cjs metrics \S+ review \S+=SHIP:0[^`]* --tokens \d+ --since 1700000000`/.test(withEpoch.prompts["stage-report"]),
    withEpoch.prompts["stage-report"].slice(-300));
  // …and nothing the agents are told to type belongs to one shell (scripts/test-prompts.mjs reads the static prompts)
  const POSIX_ONLY = /\$\(|\$\{|\bdate [+-]|sha256sum|shasum|\bawk\b|\bprintf\b|>>|mkdir -p|2>\/dev/;
  const crit = await run("review.js", replier([["preflight", { pass: true, epoch: 1700000000 }],
    ["review:", { verdict: "BLOCK", findings: [finding({ severity: "CRITICAL", kind: "security" })], deferred: [{ ...finding({}), outOfScope: "elsewhere" }] }], ["verify:", { refuted: false, reason: "holds" }], ...BASE_REVIEW]));
  const audit = await run("audit.js", replier([["profile", PROFILE], ["gates", { failures: [] }], ["audit:", { items: [] }], NO_BACKLOG, ["write-backlog", "done"]]));
  const typed = Object.entries({ ...withEpoch.prompts, ...crit.prompts, ...audit.prompts });
  check("no agent of a workflow is given a command only a POSIX shell reads", typed.length > 5 && typed.every(([, p]) => !POSIX_ONLY.test(p)),
    typed.filter(([, p]) => POSIX_ONLY.test(p)).map(([l, p]) => `${l}: ${p.match(POSIX_ONLY)[0]}`).join(" · "));
  const noEpoch = await run("review.js", replier([
    ["review:", { verdict: "SHIP", findings: [] }], ...BASE_REVIEW,
  ]));
  check("no epoch ⇒ an unknown start (never a fake 0)",
    / --since unknown`/.test(noEpoch.prompts["stage-report"]), noEpoch.prompts["stage-report"].slice(-300));
}
{
  // blocking = CRITICAL + security counted once; blocking_items = identity, not wording:
  // surface | file WITHOUT :line | first 8 words of the problem, lowercased, collapsed.
  const crit = finding({ severity: "CRITICAL", file: "apps/api/a.ts:41",
    problem: "Missing auth-check on POST /orders endpoint here now" });
  let stagePrompt = "";
  const { result } = await run("review.js", (prompt, opts) => {
    const label = opts.label || "";
    if (label.startsWith("verify:")) return { refuted: false, reason: "holds" };
    if (label.startsWith("review:backend")) return { verdict: "REVISE", findings: [crit] };
    if (label.startsWith("review:")) return { verdict: "SHIP", findings: [] };
    if (label === "stage-report") { stagePrompt = prompt; return "done"; }
    return replier(BASE_REVIEW)(prompt, opts);
  });
  check("blocking counts CRITICAL+security, each once", result.blocking === 1, `got ${result.blocking}`);
  check("blockingItems: surface|file-no-line|8-word normalized problem",
    (result.blockingItems || [])[0] === "backend|apps/api/a.ts|missing auth check on post orders endpoint here",
    JSON.stringify(result.blockingItems));
  check("verdict.json is staged, its date and fingerprint filled in by phase-clock.cjs, never by hand",
    /verdict\.json/.test(stagePrompt) && /phase-clock\.cjs seal \S+`/.test(stagePrompt) && /"fingerprint":""/.test(stagePrompt), stagePrompt.slice(0, 200));
}
{
  // The cross-check exists so a refuted CRITICAL cannot force a fix loop — and so an
  // unrefuted one still does. Both directions, plus security ⇒ BLOCK.
  const crit = finding({ severity: "CRITICAL" });
  const withVerify = refuted => (prompt, opts) => {
    const label = opts.label || "";
    if (label.startsWith("verify:")) return { refuted, reason: refuted ? "a guard covers it" : "holds" };
    if (label.startsWith("review:backend")) return { verdict: "REVISE", findings: [crit] };
    if (label.startsWith("review:")) return { verdict: "SHIP", findings: [] };
    return replier(BASE_REVIEW)(prompt, opts);
  };
  const kept = await run("review.js", withVerify(false));
  check("unrefuted CRITICAL ⇒ REVISE, cross-check ran",
    kept.result.verdict === "REVISE" && kept.calls.some(c => c.startsWith("verify:")),
    JSON.stringify([kept.result.verdict, kept.result.blocking]));
  const refutedRun = await run("review.js", withVerify(true));
  check("refuted CRITICAL ⇒ SHIP, not a fix loop",
    refutedRun.result.verdict === "SHIP" && refutedRun.result.refutedByCrossCheck === 1 && refutedRun.result.blocking === 0,
    JSON.stringify([refutedRun.result.verdict, refutedRun.result.refutedByCrossCheck]));
  const sec = await run("review.js", (prompt, opts) => {
    const label = opts.label || "";
    if (label.startsWith("verify:")) return { refuted: false, reason: "holds" };
    if (label.startsWith("review:backend")) return { verdict: "REVISE", findings: [finding({ severity: "HIGH", kind: "security" })] };
    if (label.startsWith("review:")) return { verdict: "SHIP", findings: [] };
    return replier(BASE_REVIEW)(prompt, opts);
  });
  check("surviving security finding ⇒ BLOCK, counted blocking",
    sec.result.verdict === "BLOCK" && sec.result.blocking === 1,
    JSON.stringify([sec.result.verdict, sec.result.blocking]));
  // A dead cross-check verifier must KEEP the finding (a real CRITICAL must not die
  // on a transport error), never silently drop it.
  const deadVerify = await run("review.js", (prompt, opts) => {
    const label = opts.label || "";
    if (label.startsWith("verify:")) return null;
    if (label.startsWith("review:backend")) return { verdict: "REVISE", findings: [crit] };
    if (label.startsWith("review:")) return { verdict: "SHIP", findings: [] };
    return replier(BASE_REVIEW)(prompt, opts);
  });
  check("dead verifier ⇒ the CRITICAL is kept, verdict REVISE",
    deadVerify.result.verdict === "REVISE" && deadVerify.result.blocking === 1,
    JSON.stringify([deadVerify.result.verdict, deadVerify.result.blocking]));
}

// ── new-feature.sh / remove-feature.sh — the worktree templates, rendered and run in a throwaway repo ──
// (feature-diff.cjs, which used to share this repo, has its own suite: test-feature-diff.mjs)
console.log("new-feature.sh / remove-feature.sh");
{
  const git = spawnSync("git", ["--version"], { encoding: "utf8" });
  const sh = spawnSync("sh", ["-c", "exit 0"], { encoding: "utf8" });
  if (process.platform === "win32" || git.status !== 0 || sh.status !== 0) {
    console.log("  - skipped (the two templates are bash scripts, rendered into the project)");
  } else {
    // The repo sits one level down so new-feature.sh's sibling worktree (../demo-<id>) lands
    // inside the mkdtemp dir too — a leftover from a failed run can never collide.
    const outer = mkdtempSync(join(tmpdir(), "cohorte-nf-"));
    const dir = join(outer, "repo");
    mkdirSync(dir);
    // A clean environment: no inherited GIT_* (a hook or CI can export GIT_INDEX_FILE /
    // GIT_DIR, which would point every call below at someone else's repo), no user config.
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
    Object.assign(env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });
    const g = (...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a],
      { cwd: dir, env, encoding: "utf8" });
    const put = (rel, body) => { mkdirSync(join(dir, rel, ".."), { recursive: true }); writeFileSync(join(dir, rel), body); };
    try {
      g("init", "-q", "-b", "main");
      put("apps/api/a.ts", "a\n"); put("README", "x\n"); put("specs/.keep", "");
      g("add", "-A"); g("commit", "-qm", "init");
      // the local default lags origin/<default>, as in a checkout nobody pulled
      put("mainonly.txt", "m\n"); g("add", "mainonly.txt"); g("commit", "-qm", "main2");
      g("update-ref", "refs/remotes/origin/main", "main");
      g("switch", "-qc", "feat/y"); g("branch", "-f", "main", "main~1");
      put("apps/api/y.ts", "y\n");

      // D3 — /cohorte-fleet provisions worktrees off origin/<default>, where the frozen (but
      // uncommitted) spec does not exist: the rendered new-feature.sh must carry it in.
      const tpl = readFileSync(join(root, "scripts", "new-feature.sh.template"), "utf8")
        .replace(/__PROJECT_SLUG__/g, "demo").replace(/__BRANCH_PREFIX__/g, "feat/")
        .replace(/__DEFAULT_BRANCH__/g, "main").replace(/__API_PORT_BASE__/g, "3000")
        .replace(/__WEB_PORT_BASE__/g, "5000").replace(/__(INSTALL|MIGRATE|DEV)_CMD__/g, "true");
      g("switch", "-q", "main");
      put("scripts/new-feature.sh", tpl);
      put("specs/fleet-a.md", "---\nstatus: frozen\n---\n"); put("specs/design/fleet-a.md", "brief\n");
      put("packages/shared/src/fleet-a.ts", "export {}\n"); put("apps/api/unrelated.ts", "x\n");
      // COH-43: a committed .dev.vars.example next to the api ⇒ a local, untracked .dev.vars with safe values
      put("apps/api/.dev.vars.example", "DEV_LOGIN=0\nSESSION_SECRET=change-me\nMAIL_TRANSPORT=smtp\nAPI_NAME=demo\n");
      g("add", "apps/api/.dev.vars.example"); g("commit", "-qm", "dev vars example");
      const nf = spawnSync("bash", [join(dir, "scripts", "new-feature.sh"), "fleet-a"], { cwd: dir, env, encoding: "utf8" });
      const devVars = (() => { try { return readFileSync(join(dir, "apps/api/.dev.vars"), "utf8"); } catch { return ""; } })();
      check("new-feature.sh creates the local .dev.vars from the example: DEV_LOGIN=1, a fresh SESSION_SECRET, MAIL_TRANSPORT=log (COH-43)",
        /^DEV_LOGIN=1$/m.test(devVars) && /^MAIL_TRANSPORT=log$/m.test(devVars) && /^SESSION_SECRET=[0-9a-f]{64}$/m.test(devVars) && /^API_NAME=demo$/m.test(devVars), devVars + nf.stderr);
      check("…never committed: git ignores it", g("check-ignore", "-q", "apps/api/.dev.vars").status === 0);
      check("…and the worktree gets a copy", (() => { try { return readFileSync(join(dir, "..", "demo-fleet-a", "apps/api/.dev.vars"), "utf8") === devVars; } catch { return false; } })());
      const wt = join(dir, "..", `demo-fleet-a`);
      const has = rel => { try { readFileSync(join(wt, rel)); return true; } catch { return false; } };
      check("new-feature.sh carries the uncommitted spec, design brief and contract into the worktree",
        nf.status === 0 && has("specs/fleet-a.md") && has("specs/design/fleet-a.md") && has("packages/shared/src/fleet-a.ts"),
        JSON.stringify([nf.status, nf.stdout.slice(-400), nf.stderr.slice(-300)]));
      check("…and nothing that is not named after the feature", !has("apps/api/unrelated.ts"));
      spawnSync("git", ["worktree", "remove", "--force", wt], { cwd: dir, env });
      // The id becomes a branch, a directory, a DB name: anything but kebab-case is refused up front.
      for (const bad of ["Fleet_B", "../escape", "a b", "-x"]) {
        const r = spawnSync("bash", [join(dir, "scripts", "new-feature.sh"), bad], { cwd: dir, env, encoding: "utf8" });
        check(`new-feature.sh refuses the id ${JSON.stringify(bad)}`, r.status === 2 && /kebab-case/.test(r.stderr), `${r.status} ${r.stderr}`);
      }
      const rmTpl = readFileSync(join(root, "scripts", "remove-feature.sh.template"), "utf8")
        .replace(/__[A-Z_]+__/g, "x");
      put("scripts/remove-feature.sh", rmTpl);
      const rf = spawnSync("bash", [join(dir, "scripts", "remove-feature.sh"), "fleet-a", "--force"], { cwd: dir, env, encoding: "utf8" });
      check("remove-feature.sh refuses an unknown flag instead of ignoring it",
        rf.status === 1 && /unknown option "--force"/.test(rf.stderr), `${rf.status} ${rf.stderr}`);
    } finally {
      rmSync(outer, { recursive: true, force: true });
    }
  }
}

console.log("");
if (failures) { console.error(`test-workflows: ${failures} failure(s)`); process.exit(1); }
console.log("test-workflows: OK");
