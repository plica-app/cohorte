#!/usr/bin/env node
// Validates the structural invariants of the cohorte core — the things a
// prose refactor can silently break. Run by CI on every push/PR; run it
// locally with `node scripts/validate-core.mjs`.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

// fileURLToPath, not .pathname — on Windows the latter yields "/C:/…", which
// join() then resolves against the cwd drive ("C:\C:\…") and every read ENOENTs.
const root = fileURLToPath(new URL("..", import.meta.url));
const errors = [];
const fail = (file, msg) => errors.push(`${file}: ${msg}`);

const read = (p) => readFileSync(join(root, p), "utf8");
const frontmatter = (text) => {
  const m = text.match(/^---\n([\s\S]*?)\n---\n/);
  return m ? m[1] : null;
};

// ── commands ────────────────────────────────────────────────────────────────
// Mechanical commands must pin model: sonnet (otherwise the lead's
// orchestration turn silently bills at the session model — Opus/Fable).
// Interactive commands must stay unpinned (they inherit on purpose).
const PINNED = ["cohorte-build", "cohorte-review", "cohorte-fix", "cohorte-ship",
  "cohorte-audit", "cohorte-check", "cohorte-update", "cohorte-fleet", "cohorte-verify",
  "cohorte-journal", "cohorte-product"];
const UNPINNED = ["cohorte-spec", "cohorte-setup", "cohorte-learn", "cohorte-ticket", "cohorte-plan"];

// Every command must carry the `cohorte-` prefix. This replaces the old RESERVED
// blocklist, which chased collisions one name at a time and always lagged: a command
// that collides with a Claude Code built-in is not overridden, it is SHADOWED — the
// built-in answers the slash, our file is never read, and the session confidently
// reports on a run that never happened. `/loop` did exactly that (Claude Code's own
// `/loop` runs a prompt on an interval) and went unnoticed until a user found the
// driver had never started; `/doctor` sat on a watchlist waiting to do the same.
// A blocklist can only forbid the collisions we already know about. The prefix makes
// the whole class unreachable, so this check is structural, not a list to maintain.
const PREFIX = "cohorte-";

for (const f of readdirSync(join(root, "core/commands"))) {
  const path = `core/commands/${f}`;
  if (!f.startsWith(PREFIX))
    fail(path, `command name lacks the \`${PREFIX}\` prefix — an unprefixed command can be ` +
      `SHADOWED by a Claude Code built-in of the same name (the built-in answers the slash ` +
      `and this file is never read); rename it to ${PREFIX}${f}`);
  const fm = frontmatter(read(path));
  if (!fm) { fail(path, "missing or malformed YAML frontmatter"); continue; }
  if (!/^description:\s*\S/m.test(fm)) fail(path, "frontmatter lacks a description");
  const name = f.replace(/\.md$/, "");
  const pinned = /^model:\s*sonnet\s*$/m.test(fm);
  if (PINNED.includes(name) && !pinned)
    fail(path, "mechanical command must carry `model: sonnet` in frontmatter");
  if (UNPINNED.includes(name) && /^model:/m.test(fm))
    fail(path, "interactive command must NOT pin a model (inherits the session)");
}

// ── fixed agents ────────────────────────────────────────────────────────────
// Every non-template agent needs name/tools/model and the `cohorte-` prefix: they are
// installed into the user's shared ~/.claude/agents, where a bare `review.md` would
// collide with (and, in 2.x, overwrite) the user's own agent of that name.
// scripts/test-install.mjs asserts each one actually reaches an install.
const AGENT_MODEL = { "cohorte-review": "sonnet", "cohorte-release": "haiku",
  "cohorte-profile-reader": "haiku", "cohorte-tracker-jira": "sonnet" };

for (const f of readdirSync(join(root, "core/agents"))) {
  const path = `core/agents/${f}`;
  const text = read(path);
  const fm = frontmatter(text);
  if (!fm) { fail(path, "missing or malformed YAML frontmatter"); continue; }
  if (f === "implementer.template.md") {
    for (const ph of ["<SURFACE_AGENT>", "<SURFACE_LABEL>", "<SURFACE_PATH>",
      "<SURFACE_TOOLS>", "<SURFACE_MODEL>", "<PROJECT_NAME>", "<SURFACE_CONVENTIONS>",
      "<SURFACE_EXTRA_NEVER>", "<SURFACE_DESIGN_INPUT>", "<SURFACE_TDD_STEP1>"])
      if (!text.includes(ph)) fail(path, `render placeholder ${ph} disappeared`);
    // COH-34: the tool rule renders into every surface agent, near the top (before its first section).
    const rule = text.indexOf("create and modify files ONLY with **Write/Edit**");
    if (rule < 0 || rule > text.indexOf("\n## ") || !text.includes("The shell only runs the project's commands"))
      fail(path, "the Write/Edit-only tool rule (COH-34) is missing or not above the first section");
    continue;
  }
  const name = f.replace(/\.md$/, "");
  if (!name.startsWith(PREFIX)) fail(path, `fixed agent lacks the \`${PREFIX}\` prefix — it would collide with a user agent in ~/.claude/agents`);
  if (!new RegExp(`^name:\\s*${name}\\s*$`, "m").test(fm)) fail(path, `frontmatter name must equal the file name (${name})`);
  if (!/^tools:\s*\S/m.test(fm)) fail(path, "frontmatter lacks tools");
  const want = AGENT_MODEL[name];
  if (want && !new RegExp(`^model:\\s*${want}\\s*$`, "m").test(fm))
    fail(path, `frontmatter must pin \`model: ${want}\``);
  if (text.includes("<SURFACE_"))
    fail(path, "unrendered <SURFACE_*> placeholder in a non-template agent");
}

// ── cross-references ────────────────────────────────────────────────────────
// Any `<core>/templates/<x>.md` referenced by a command or agent must exist in
// core/templates (it resolves to the installed copy of exactly that file).
// Recursive: the step files under core/templates/steps/** are prompts too (loaded by a
// router command), and a reference inside one rots exactly like one in a command.
const mdUnder = (dir) => readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? mdUnder(`${dir}/${e.name}`) : e.name.endsWith(".md") ? [`${dir}/${e.name}`] : []);
const allDocs = ["core/commands", "core/agents", "core/templates"].flatMap(mdUnder);
// A dispatch names either a shipped agent or the one placeholder the lead resolves from the
// profile (`<surface.agent>`). Anything else — a typo, a pre-3.0 name like `review` — reaches
// the Agent tool as an unknown type and the dispatch fails (or worse, falls back to a default).
const SUBAGENT_PLACEHOLDERS = ["<surface.agent>"];
const shippedScripts = new Set(readdirSync(join(root, "scripts"))
  .filter((f) => (/\.cjs$/.test(f) && !f.startsWith("test-")) || /\.cjs\.template$/.test(f)).map((f) => f.replace(/\.template$/, "")));
// A prompt calls a shipped script as `node <core>/pipeline/scripts/<name>.cjs …`: without `node`, the command is a
// path nothing can execute on Windows and that no allow rule covers; with `.sh`, it is the wrapper kept for one
// version (macOS and Linux only). Naming a file in a sentence (`<core>/pipeline/scripts/feature-diff.cjs`) is fine;
// a command is what opens a line of a fenced block or a code span and carries arguments.
const scriptCallProblems = (text) => {
  const out = [];
  for (const m of text.matchAll(/<core>\/pipeline\/scripts\/([a-z0-9-]+)\.sh\b(?!\.template)/g))
    if (shippedScripts.has(`${m[1]}.cjs`)) out.push(`calls ${m[1]}.sh — the deprecated wrapper: write \`node <core>/pipeline/scripts/${m[1]}.cjs\``);
  for (const m of text.matchAll(/(?:^|[`(])[ \t]*(<core>\/pipeline\/scripts\/[a-z0-9-]+\.cjs)[ \t]+[^\s`]/gm)) out.push(`runs ${m[1]} without \`node\` in front`);
  return out;
};

for (const path of allDocs) {
  const text = read(path);
  for (const m of text.matchAll(/<core>\/templates\/([a-z0-9./-]+\.md)/g)) {
    if (!existsSync(join(root, "core/templates", m[1])))
      fail(path, `references <core>/templates/${m[1]} which is not in core/templates/`);
  }
  for (const m of text.matchAll(/subagent_type:\s*`?(<[^>`\s]+>|[A-Za-z][\w.-]*)/g)) {
    const t = m[1];
    if (t.startsWith("<")) {
      if (!SUBAGENT_PLACEHOLDERS.includes(t))
        fail(path, `dispatches subagent_type ${t} — the only placeholder the lead resolves is ${SUBAGENT_PLACEHOLDERS.join(", ")}`);
      continue;
    }
    if (!existsSync(join(root, "core/agents", `${t}.md`)))
      fail(path, `dispatches subagent_type ${t} with no core/agents/${t}.md`);
  }
  // `<core>/pipeline/scripts/<x>` resolves to the installed copy of scripts/<x> — it must ship
  // (lib/install.js copies every scripts/*.cjs but the tests, scripts/lib/ and *.cjs.template).
  for (const m of text.matchAll(/<core>\/pipeline\/scripts\/([a-z0-9-]+\.(?:cjs|sh))\b/g)) {
    if (!shippedScripts.has(m[1]) && !shippedScripts.has(m[1].replace(/\.sh$/, ".cjs")))
      fail(path, `references <core>/pipeline/scripts/${m[1]} which is not in scripts/`);
  }
  for (const why of scriptCallProblems(text)) fail(path, why);
}

// `<core>` is `<globalDir>/cohorte` (lib/render.js layout): it holds pipeline/, templates/, hooks/, lib/ and
// the installer's manifest.json — nothing else. The fixed agents and the workflow scripts are installed NEXT
// to it (`<fixed-agents>/cohorte-*.md`, `<workflows>/cohorte-*.js`), so a `<core>/agents/…` or
// `<core>/workflows/…` path is expanded by the flow into an absolute path that does not exist: /cohorte-review
// sent its lead there for the one statement of the verdict rule (audit REVIEW-MD-DEAD-PATHS).
const CORE_DIRS = ["pipeline", "templates", "hooks", "lib", "manifest.json"];
for (const path of [...allDocs, ...mdUnder("profile")]) {
  const text = read(path);
  for (const m of text.matchAll(/<core>\/([A-Za-z0-9_.-]+)/g))
    if (!CORE_DIRS.includes(m[1]) && m[1] !== "..")
      fail(path, `references <core>/${m[1]}… — nothing is installed there (agents: <fixed-agents>/, workflows: <workflows>/cohorte-<name>.js)`);
  for (const m of text.matchAll(/<fixed-agents>\/([a-z0-9-]+\.md)/g))
    if (!existsSync(join(root, "core/agents", m[1])))
      fail(path, `references <fixed-agents>/${m[1]} with no core/agents/${m[1]}`);
  for (const m of text.matchAll(/<workflows>\/cohorte-([a-z0-9-]+\.js)/g))
    if (!existsSync(join(root, "core/workflows", m[1])))
      fail(path, `references <workflows>/cohorte-${m[1]} with no core/workflows/${m[1]}`);
}

// Workflow scripts dispatch by `agentType: '<literal>'` (or a surface's `.agent` from the
// profile, which is not a literal). Every literal must be a shipped agent.
for (const f of readdirSync(join(root, "core/workflows")).filter((f) => f.endsWith(".js"))) {
  const text = read(`core/workflows/${f}`);
  for (const m of text.matchAll(/agentType:\s*'([^']+)'/g))
    if (!existsSync(join(root, "core/agents", `${m[1]}.md`)))
      fail(`core/workflows/${f}`, `agentType '${m[1]}' has no core/agents/${m[1]}.md`);
  for (const m of text.matchAll(/<core>\/pipeline\/scripts\/([a-z0-9-]+\.cjs)\b/g))
    if (!shippedScripts.has(m[1]))
      fail(`core/workflows/${f}`, `references <core>/pipeline/scripts/${m[1]} which is not in scripts/`);
  for (const why of scriptCallProblems(text)) fail(`core/workflows/${f}`, why);
}

// ── the review report shape, three copies ────────────────────────────────────
// The authoritative REVIEW REPORT shape is the fenced template in the review agent; the
// human reference copy (templates/review-feedback.md) and the workflow's merged report
// (review.js) must carry the same sections in the same order — `## Deferred` once went
// missing from the reference copy while the agent and the workflow both emitted it.
{
  const agentText = read("core/agents/cohorte-review.md");
  const fence = (agentText.split("## Your return")[1] || "").match(/```\n([\s\S]*?)```/);
  const heads = (t) => [...t.matchAll(/^## ([A-Z][\w ]*)$/gm)].map((m) => m[1].trim());
  if (!fence) fail("core/agents/cohorte-review.md", "no fenced REVIEW REPORT template under §Your return");
  else {
    const want = heads(fence[1]);
    const ref = heads(read("core/templates/review-feedback.md"));
    if (want.join("|") !== ref.join("|"))
      fail("core/templates/review-feedback.md", `sections [${ref.join(", ")}] differ from the review agent's template [${want.join(", ")}]`);
    for (const marker of ["| Severity | Count |", "Verdict: <SHIP | REVISE | BLOCK>", "feature_id: <feature_id> · scope: <surface.key>"])
      if (fence[1].includes(marker) && !read("core/templates/review-feedback.md").includes(marker))
        fail("core/templates/review-feedback.md", `missing the agent template's \`${marker}\` line`);
    const wf = read("core/workflows/review.js");
    for (const h of want.filter((h) => h !== "Notes"))   // Notes is optional by the agent's own rule
      if (!wf.includes(`'## ${h}'`))
        fail("core/workflows/review.js", `the merged report lacks the agent template's \`## ${h}\` section`);
  }
}

// ── every pipeline diff goes through feature-diff.cjs ─────────────────────────
// A bare `git diff <default_branch>` (or `${base}` / `$BASE`) misses every untracked file —
// and feature work is uncommitted until ship — and diffs against the branch TIP rather than
// the merge-base. That reviewed adds-only features as an empty diff and scored them SHIP.
// The one legitimate bare diff is PR mode's three-dot diff of committed PR history.
for (const path of [...allDocs, ...readdirSync(join(root, "core/workflows")).map((f) => `core/workflows/${f}`)]) {
  const flat = read(path).replace(/\s+/g, " ");
  const m = flat.match(/git diff (?:--stat )?(?:<default_branch>|\$\{base\}|\$BASE\b|<reviewed_base>)/);
  if (m) fail(path, `\`${m[0]}\` — pipeline diffs must use <core>/pipeline/scripts/feature-diff.cjs (untracked files, merge-base)`);
}

// ── /cohorte-ship gates on the machine verdict, not on prose ─────────────────
// ship used to read "the latest review returned SHIP" from the conversation and treat a
// missing freshness stamp as "legacy spec ⇒ skip" — which shipped known HIGH/MEDIUMs (the
// review withholds the stamp exactly then) and an empty-diff "SHIP".
{
  const ship = read("core/commands/cohorte-ship.md").replace(/\s+/g, " ");
  for (const [needle, why] of [
    ["verdict.json", "must read specs/reports/<id>.verdict.json"],
    ["`unreviewed` is `[]`", "must require unreviewed == []"],
    ["severity.MEDIUM", "must refuse surviving HIGH/MEDIUM"],
    ["feature-diff.cjs --base <reviewed_base> --digest", "must recompute the digest with feature-diff.cjs"],
    ["verdict.json` is absent", "may treat a missing stamp as legacy ONLY when verdict.json is absent"],
    ["verify.json", "must read specs/reports/<id>.verify.json (the runtime gate)"],
    ["`FAIL` ⇒ **refuse**", "must block on a FAIL verify verdict"],
    ["not verified at runtime", "must ask the human when verify is absent/SKIPPED/stale"],
    ["verify-run.cjs rollback-check", "must refuse a `migrations: true` spec whose ## Rollback is empty"],
    ["node <core>/pipeline/scripts/ship-check.cjs $ARGUMENTS --json", "must run ship-check.cjs (the conditions, in code — 4.3.0)"],
    ["**exit 1** ⇒ **refuse.**", "must stop when ship-check fails"],
  ]) if (!ship.includes(needle)) fail("core/commands/cohorte-ship.md", why);
  const rel = read("core/agents/cohorte-release.md").replace(/\s+/g, " ");
  if (!rel.includes("node <core>/pipeline/scripts/ship-check.cjs <id>") || !rel.includes("stop on a failure"))
    fail("core/agents/cohorte-release.md", "must run ship-check.cjs before committing and stop on a failure");
}

// ── the learning loop (1.0, COH-25/26/27): journal at the end of every ticket, counted in code, ratified one by one ──
// Every ticket ends in the journal whichever path closed it (the flow's learn stage, or /cohorte-ship in a plain
// session) — so the journal must be idempotent; the retro's thresholds live in journal-count.cjs, not in prose; the
// product map and the technical profile are re-proposed after a merge, never rewritten unconfirmed.
{
  const flat = (p) => read(p).replace(/\s+/g, " ");
  if (!existsSync(join(root, "scripts/journal-count.cjs"))) fail("scripts/journal-count.cjs", "missing");
  for (const [file, needles] of [
    ["core/commands/cohorte-journal.md", ["<core>/pipeline/schema/learning.md", "already journaled", "- motif:",
      "- existing rule:", "node <core>/pipeline/scripts/journal-count.cjs", "Never copy real data"]],
    ["core/commands/cohorte-learn.md", ["node <core>/pipeline/scripts/journal-count.cjs", "candidate=yes", "**one at a time** with AskUserQuestion",
      "rejected:", "ineffective", "specs/_journal/", "Re-render every affected surface agent"]],
    ["core/commands/cohorte-ship.md", ["/cohorte-journal $ARGUMENTS merged", "product-updates.md", "It is a **proposal**"]],
    ["core/commands/cohorte-product.md", ["product-updates.md", "/cohorte-update"]],
    ["core/agents/cohorte-review.md", ["is cited by that id"]],
    ["profile/schema/reconcile.md", ["Profile drift", "product-updates.md"]],
    ["profile/schema/learning.md", ["specs/_journal/", "journal-count.cjs", "never reused"]],
  ]) {
    const text = flat(file);
    for (const n of needles) if (!text.includes(n)) fail(file, `learning loop: must contain "${n}"`);
  }
}

// ── /cohorte-verify: the script owns processes and databases (3.1.0) ──
// verify is the one phase that runs the app. It is only safe because verify-run.cjs owns the server lifecycle (process group, timeouts, stop on
// every exit), the shared-DB refusal and the gate consult — a prompt that starts `pnpm dev &` itself
// leaves a stray server whose port answers the NEXT verify's probe. Neither moves a kanban card
// (no column for it), so neither is in KANBAN_STAGES; say so rather than drift into one.
{
  if (!existsSync(join(root, "scripts/verify-run.cjs"))) fail("scripts/verify-run.cjs", "missing");
  for (const [file, needles] of [
    ["core/commands/cohorte-verify.md", ["node <core>/pipeline/scripts/verify-run.cjs run", "--digest-base", "verify.json",
      "· runtime: <check>", "600000", "--confirmed", "<core>/pipeline/schema/verify.md", "No kanban move"]],
  ]) {
    const flat = read(file).replace(/\s+/g, " ");
    for (const n of needles) if (!flat.includes(n)) fail(file, `lost \`${n}\``);
    if (/kanban-move\.cjs\s+auto/.test(flat)) fail(file, "moves a kanban card — there is no column for this phase");
  }
  for (const t of ["core/templates/spec.template.md", "core/templates/patch.template.md"]) {
    const text = read(t);
    if (!/^migrations: false\b/m.test(text)) fail(t, "front-matter lacks `migrations: false` (/cohorte-ship and /cohorte-verify route on it)");
    if (!/^## Rollback$/m.test(text)) fail(t, "lacks the `## Rollback` section verify-run.cjs rollback-check reads");
    if (!/· runtime\b/.test(text)) fail(t, "no `· runtime` DoD tag — /cohorte-verify ticks only tagged items");
  }
}

// ── the skills drive the company flow through the CLI verbs in a plain session (4.2) ──
// In a plain Claude Code session the commands drive the flow through `cohorte <verb>` — or the ticket, the feature and the checkpoints
// never reach the flow's state. Every such call is ONE plain command: the gate and the permission rules read a
// Bash call whole, and a `&&`/pipe/redirect/`$(…)` turns an allowed verb into an ask (or a refusal).
{
  const flowCli = read("bin/flow.js");
  const verbs = JSON.parse((flowCli.match(/const VERBS = (\[[^\]]*\])/) || [, "[]"])[1].replace(/'/g, '"'));
  for (const [file, needles] of [
    ["core/commands/cohorte-ticket.md", ["cohorte ticket create --status validate", "cohorte ticket list --json", "it refuses it from you"]],
    ["core/commands/cohorte-plan.md", ["cohorte ticket show $ARGUMENTS --json", "cohorte take $ARGUMENTS --no-lead", "cohorte checkpoint $ARGUMENTS approve --detach --note", "cohorte autopilot $ARGUMENTS --follow", "CP1 APPROVED", "Never plan a step no stage may run"]],
    ["core/commands/cohorte-build.md", ["is not yours to run"]],
    ["core/commands/cohorte-spec.md", ["cohorte ticket show <id> --json", "cohorte adopt <id>"]],
  ]) {
    const flat = read(file).replace(/\s+/g, " ");
    for (const n of needles) if (!flat.includes(n)) fail(file, `lost \`${n}\` — the plain-session path of the company flow`);
    if (/You normally run inside `cohorte ui`/.test(flat)) fail(file, "assumes it runs inside cohorte ui — say what to do in a plain session too");
    // a person's decisions are never run by the skill: CP0, shipping — the CLI refuses them from a pipe anyway
    if (/`cohorte (ticket move) [^`]*--json`/.test(flat)) fail(file, "runs a person's decision itself (ticket move) — give the person the command instead");
  }
  for (const f of readdirSync(join(root, "core/commands")).filter((x) => x.endsWith(".md"))) {
    for (const m of read(`core/commands/${f}`).matchAll(/`(cohorte (\S+)[^`]*)`/g)) {
      const [, cmd, verb] = m;
      if (!verbs.includes(verb) && !["install", "update", "sync", "uninstall", "doctor", "specs", "metrics", "version"].includes(verb)) continue;
      if (/&&|\|\||(^|\s)\|(\s|$)|;|\$\(|(^|\s)(2>&1|>{1,2}|2>)(\s|$)/.test(cmd)) fail(`core/commands/${f}`, `\`${cmd}\` is not one plain command (no &&, pipe, ;, redirect or $(…))`);
    }
  }
}

// ── the stage commands give ONE plain command per Bash call (audit AUTOPILOT-NOTE-VS-COMPOUND-COMMANDS) ──
// The autopilot appends a note to every stage (engine/src/agents.ts AUTOPILOT_NOTE): no `;`, `&&`, `||`, pipe,
// redirect, `$(…)` or assignment — nobody is there to approve one, the stage stalls and lands at CP2. These six
// commands ARE those stages, and they prescribed a piped fingerprint, a `BASE=$(…)` stamp, `>>` appends and a
// `;`-chained cleanup in the same prompt. A code span here is something the lead types: it must be a plain
// command. A span of a few characters only names an operator (`&&`, `>>`, `$(…)`) and is left alone.
for (const cmd of ["build", "fix", "review", "verify", "ship", "journal"]) {
  const rel = `core/commands/cohorte-${cmd}.md`;
  // per line: a code span never wraps here, and pairing backticks across lines mis-reads the prose between two spans
  for (const m of read(rel).split("\n").flatMap((l) => [...l.matchAll(/`([A-Za-z$<.~\/][^`]{5,}[^`\s])`/g)])) {
    const span = m[1];
    if (/\$\(|&&|\|\||(^|\s)\|(\s|$)|;(\s|$)|(^|\s)(2>&1|>{1,2}|2>\S*)(\s|$)|^[A-Z_]+=\S*\s+\S/.test(span))
      fail(rel, `\`${span.slice(0, 80)}\` is not one plain command — an unattended stage cannot run it (script subcommand, or the Read/Grep/Edit/Write tools)`);
  }
  // …and the same instruction given in words
  for (const [re, what] of [[/Bash heredoc/i, "a Bash heredoc"], [/\bOne `>>`/, "a `>>` append"], [/with one `awk`/, "an awk rewrite"]])
    if (re.test(read(rel))) fail(rel, `asks for ${what} — an unattended stage cannot run it; use the Edit/Write tools`);
}

// ── profile ─────────────────────────────────────────────────────────────────
for (const p of ["profile/PIPELINE.template.md", "profile/SCHEMA.md",
  "profile/cohorte.config.template.yaml"])
  if (!existsSync(join(root, p))) fail(p, "missing");

const tpl = read("profile/PIPELINE.template.md");
if (/^\s*model:\s*inherit\b/m.test(tpl))
  fail("profile/PIPELINE.template.md",
    "a surfaces[] example pins `model: inherit` — examples must default to sonnet " +
    "(inherit bills at the lead session's model)");

// One protected branch, two keys that must agree (audit CFG-DEFAULT-BRANCH-TWO-KEYS): setup wrote
// gate-config's `default_branch` from vcs.default_branch under the words "copy all five keys verbatim", while
// the template hard-coded gate.default_branch: main next to a vcs.default_branch placeholder.
{
  const tpl = read("profile/PIPELINE.template.md");
  const vcs = (tpl.match(/^vcs:\n(?:  .*\n)*?  default_branch: (\S+)/m) || [])[1];
  const gate = (tpl.match(/^gate:\n(?:  .*\n)*?  default_branch: (\S+)/m) || [])[1];
  if (!vcs || vcs !== gate) fail("profile/PIPELINE.template.md", `gate.default_branch (${gate}) and vcs.default_branch (${vcs}) must be the same placeholder — setup fills them together`);
  const step = read("core/templates/steps/setup/04-write-render.md");
  if (!step.includes('"default_branch": "<gate.default_branch>"') || !/`gate\.default_branch` \*\*is\*\* `vcs\.default_branch`/.test(step))
    fail("core/templates/steps/setup/04-write-render.md", "gate-config's default_branch is gate.default_branch, stated equal to vcs.default_branch (what cohorte doctor compares)");
}

// ── Claude Code only (3.0.0) ────────────────────────────────────────────────
// The multi-runtime adapter and its `<!-- cohorte:if … -->` conditionals were removed
// (archived on the archive/multi-runtime branch). A conditional left in a prompt reaches
// the model as noise, and a runtime-specific path tells it to write where nothing reads.
const walkAll = (dir) => readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walkAll(`${dir}/${e.name}`) : [`${dir}/${e.name}`]);
const shipped = [...walkAll("core"), ...walkAll("profile"), ...walkAll("lib"),
  ...readdirSync(join(root, "scripts")).filter((f) => /\.(sh|template)$/.test(f)).map((f) => `scripts/${f}`)]
  .filter((p) => /\.(md|js|py|sh|yaml|template)$/.test(p));
for (const rel of shipped) {
  const text = read(rel);
  if (text.includes("cohorte:if")) fail(rel, "carries a `cohorte:if` conditional — there is one runtime now; resolve it");
  if (/\b(codex|cursor|gemini|opencode)\b/i.test(text.replace(/\s+/g, " ")) || text.includes("~/.cohorte") || text.includes("'.cohorte'"))
    fail(rel, "mentions a dropped runtime (Codex/Cursor/Gemini/OpenCode/.cohorte) — 3.x is Claude Code only");
}

// ── design access: a stage opens a design through ONE server of .mcp.json, and says at once when it cannot ──
// A project's design agent was rendered with a claude.ai connector's tool names (`mcp__claude_ai_Figma__…`). The
// flow's runs are --strict-mcp-config on the project's .mcp.json: the build ran 13 minutes without the frames and
// said so at the end. No prompt may teach a tool no run loads, and each stage that meets design files says first.
{
  const flat = (p) => read(p).replace(/\s+/g, " ");
  for (const [file, needles] of [
    ["profile/schema/design.md", ["--strict-mcp-config", "no claude.ai connector", "design.mcp_server", "https://mcp.figma.com/mcp",
      "mcp__figma__get_design_context", "claude mcp login <entry>", "never run it for them", "in your first lines"]],
    ["profile/schema/rendering.md", ["<core>/pipeline/schema/design.md", "mcp__<design.mcp_server>__<tool>", "If a link does not open"]],
    ["profile/schema/reconcile.md", ["Design access", "mcp__claude_ai_<Name>__<tool>", "claude mcp login <entry>"]],
    ["profile/schema/profile-block.md", ["design.mcp_server"]],
    ["profile/PIPELINE.template.md", ["mcp_server: figma", "mcp__figma__get_design_context"]],
    ["core/agents/implementer.template.md", ["DESIGN NOT OPENED", "## Design files", "is said first, not last"]],
    ["core/commands/cohorte-plan.md", ["the design files open", "<core>/pipeline/schema/design.md", "always** a `coherence` line"]],
    ["core/commands/cohorte-build.md", ["check the links open", "<core>/pipeline/schema/design.md", "A link that does not open (§1's probe) ⇒ `NOT-READY`", "built WITHOUT its design"]],
    ["core/commands/cohorte-check.md", ["<core>/pipeline/schema/design.md", "This session is not the test", "claude mcp login <entry>"]],
    ["core/commands/cohorte-update.md", ["Design access", "claude mcp login <entry>"]],
    ["core/templates/steps/setup/04-write-render.md", ["Wire design access", "never run it yourself"]],
    ["core/templates/steps/setup/02-interview-gaps.md", ["design.mcp_server", "no stage loads them"]],
  ]) {
    const text = flat(file);
    for (const n of needles) if (!text.includes(n)) fail(file, `design access: must contain "${n}"`);
  }
  // `DesignSync` is not a tool any `claude -p` run has, and a connector's name is not one a strict run loads: a prompt
  // names them only to say so.
  for (const file of ["core/commands/cohorte-build.md", "core/commands/cohorte-fix.md", "core/commands/cohorte-plan.md", "core/agents/implementer.template.md", "profile/PIPELINE.template.md"]) {
    const text = flat(file);
    if (/DesignSync get_file|tools: \[[^\]]*DesignSync/.test(text)) fail(file, "design access: teaches `DesignSync`, a tool no run of the pipeline has");
    if (/tools: \[[^\]]*mcp__claude_ai_/.test(text)) fail(file, "design access: lists a claude.ai connector's tool in a surface's tools");
  }
}

// ── an item no stage can do is said in a report cohorte reads, never sent round the fix loop ──
// A developer's correction "compare the screen with the Figma frames" met stages with no Figma tool: the review kept
// it as a HIGH finding whose fix was "in a session with Figma access…", and the autopilot paid fix → review → fix
// (one model up) → review before it stopped on "0 blocking findings, not going down". The fix stage and the review
// each name such an item in `out_of_reach` (fix.json, verdict.json — engine/src/outofreach.ts), out of every count.
{
  const flat = (p) => read(p).replace(/\s+/g, " ");
  for (const [file, needles] of [
    ["core/commands/cohorte-fix.md", ["is never dispatched", "is **not** out of reach", "— out of reach: <why> · needs:", "no AskUserQuestion for it",
      "specs/reports/$ARGUMENTS.fix.json", '"out_of_reach": [ { "item":', '`"out_of_reach": []` when nothing is']],
    ["core/commands/cohorte-review.md", ['"out_of_reach": [],', "**`out_of_reach`**", "in **no** `severity` row", "**never under `## Findings`**",
      "specs/reports/$ARGUMENTS.fix.json", "A **security** finding is never out of reach", "`out_of_reach` (§3) is kept as it is"]],
    ["core/agents/cohorte-review.md", ["## Out of reach", "it is **not a finding**", 'begins "in a session with access…"',
      "out of reach: <what is open> · why: <what is missing> · needs: <what the person has to give or do>", "never for a **security** issue"]],
    ["core/templates/review-feedback.md", ["- out of reach: <what is open> · why: <what is missing> · needs:"]],
    ["core/workflows/review.js", ["out_of_reach: outOfReach", "§Out of reach", "- out of reach: ${o.item} · why: ${o.why} · needs: ${o.needs}"]],
  ]) {
    const text = flat(file);
    for (const n of needles) if (!text.includes(n)) fail(file, `out of reach: must contain "${n}"`);
  }
}

// ── the schema: an index + one file per topic (3.1.0) ───────────────────────
// SCHEMA.md used to be ~750 lines (~15k tokens) loaded whole by any prompt that cited one of
// its sections. It is now a short index of profile/schema/*.md, and every prompt cites the
// exact file — `<core>/pipeline/schema/<file>.md` in prompts, `profile/schema/<file>.md` in
// source comments and docs. A citation that resolves nowhere sends the agent hunting (or, worse,
// loading the whole directory); a bare `SCHEMA.md §X` sends it back to the index for nothing.
{
  const schemaDir = join(root, "profile/schema");
  const topics = existsSync(schemaDir) ? readdirSync(schemaDir).filter((f) => f.endsWith(".md")).sort() : [];
  if (!topics.length) fail("profile/schema", "missing or empty — the schema topic files ship from here");
  const index = read("profile/SCHEMA.md");
  const indexLines = index.split("\n").length;
  if (indexLines > 80)
    fail("profile/SCHEMA.md", `is ${indexLines} lines — it must stay a short index (≤ 80); put content in profile/schema/<topic>.md`);
  for (const f of topics)
    if (!index.includes(`\`${f}\``)) fail("profile/SCHEMA.md", `index does not list profile/schema/${f}`);
  for (const m of index.matchAll(/^\| `([a-z0-9-]+\.md)` \|/gm))
    if (!topics.includes(m[1])) fail("profile/SCHEMA.md", `index lists ${m[1]}, which is not in profile/schema/`);

  const cited = [
    ...walkAll("core"), ...walkAll("profile"), ...walkAll("lib"), "README.md",
    ...["docs/guide", "docs/reference"].filter((d) => existsSync(join(root, d))).flatMap(walkAll),
  ].filter((p) => /\.(md|js|yaml)$/.test(p));
  for (const rel of cited) {
    const text = read(rel);
    for (const m of text.matchAll(/(?:<core>\/pipeline|profile)\/schema\/([a-z0-9-]+\.md)/g))
      if (!topics.includes(m[1])) fail(rel, `cites schema/${m[1]}, which is not in profile/schema/`);
    if (rel === "profile/SCHEMA.md") continue;
    const flat = text.replace(/\s+/g, " ").replace(/ (?:>|\/\/) /g, " ");
    const bare = flat.match(/SCHEMA(?:\.md)?`? ?§/);
    if (bare) fail(rel, `cites \`${bare[0]}…\` — cite the topic file (\`<core>/pipeline/schema/<file>.md\`) instead`);
  }
}

// ── project.kind presets (3.1.0) ─────────────────────────────────────────────
// One enum, four places that must agree: the profile-block row, the PIPELINE template, and
// one `## <kind>` section per value in project-kinds.md — the review agent and /cohorte-spec
// Grep for exactly that heading and read only its range, so a missing section is a kind whose
// checks silently never run. The readers must cite the file, or nothing loads it.
{
  const KINDS = ["web", "api", "cli", "library", "mobile", "data", "other"];
  const pk = "profile/schema/project-kinds.md";
  const text = existsSync(join(root, pk)) ? read(pk) : "";
  if (!text) fail(pk, "missing");
  const heads = [...text.matchAll(/^## ([a-z]+)$/gm)].map((m) => m[1]);
  if (heads.join(",") !== KINDS.join(","))
    fail(pk, `\`## <kind>\` sections [${heads.join(", ")}] must be exactly [${KINDS.join(", ")}], in that order`);
  for (const k of KINDS) {
    const sec = (text.split(`\n## ${k}\n`)[1] || "").split("\n## ")[0];
    if (!/\*\*DoD[:*]/.test(sec) || !/\*\*Review[:*]/.test(sec))
      fail(pk, `section \`## ${k}\` lacks its **DoD** or **Review** line`);
  }
  const row = (read("profile/schema/profile-block.md").match(/^\| `project\.kind`.*$/m) || [""])[0];
  if (!row) fail("profile/schema/profile-block.md", "no `project.kind` row");
  else if (KINDS.some((k) => !row.includes(`\`${k}\``)) || !/absent ⇒ `web`/.test(row))
    fail("profile/schema/profile-block.md", "the `project.kind` row must list every kind and the `web` default");
  if (!/^project:\n\s+kind:/m.test(tpl))
    fail("profile/PIPELINE.template.md", "no `project:` block with `kind:`");
  for (const rel of ["core/agents/cohorte-review.md", "core/templates/spec.template.md",
    "core/templates/steps/setup/01-detect-stack.md", "core/templates/steps/setup/02-interview-gaps.md"])
    if (!read(rel).includes("<core>/pipeline/schema/project-kinds.md"))
      fail(rel, "must cite <core>/pipeline/schema/project-kinds.md — it selects this step's kind-specific behaviour");
}

// ── /cohorte-setup router steps ──────────────────────────────────────────────
const steps = join(root, "core/templates/steps/setup");
if (!existsSync(steps) || readdirSync(steps).length === 0)
  fail("core/templates/steps/setup", "router step files missing/empty");

// ── no telemetry ────────────────────────────────────────────────────────────
// No telemetry: nothing in the core may ping, send usage or ask for consent. A ratchet — copying an old command
// file that still chained a ping is the easy way back in.
const NO_TELEMETRY = /telemetry|usage ping/i;
const walk = (dir) => readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]);
for (const dir of ["core/commands", "core/agents", "core/templates", "core/workflows"])
  for (const rel of walk(dir)) {
    if (!/\.(md|js)$/.test(rel)) continue;
    // Collapse whitespace first: prose wraps mid-phrase.
    if (NO_TELEMETRY.test(read(rel).replace(/\s+/g, " ")))
      fail(rel, "mentions telemetry — nothing may ping or ask for consent");
  }

// ── kanban call sites ───────────────────────────────────────────────────────
// Every pipeline stage moves a card, and a stage that only *describes* the move
// ("move card #<id> → Building, no-op silently if no board") leaves the agent to
// decide whether a board exists — which it does by not looking. That is not
// hypothetical: a /cohorte-ship session declared "no kanban board configured",
// having opened neither the config nor PIPELINE.md, and a merged feature's card
// stayed in "Ready to build". `kanban-move.cjs auto` moved resolution into the
// script; this keeps it there. Prose is not a call site — the literal invocation is.
const KANBAN_STAGES = ["spec", "build", "review", "fix", "ship"];
for (const c of KANBAN_STAGES) {
  const path = `core/commands/${PREFIX}${c}.md`;
  const text = read(path);
  if (!/kanban-move\.cjs\s+auto\s+\S/.test(text))
    fail(path, "moves a kanban card without a literal `kanban-move.cjs auto …` call — the agent is left to infer whether a board exists");
  // The one sentence that turns an unread config into a reported no-op. Match on
  // unwrapped text: these live in `>` blockquotes and wrap mid-sentence.
  const flat = text.replace(/\n>?\s*/g, " ");
  if (!/without\s+running\s+it/i.test(flat))
    fail(path, "no instruction to run the resolver before concluding there is no board");
}

// ── thin installers ─────────────────────────────────────────────────────────
// The shell installers are THIN DELEGATORS to bin/cli.js — their legacy copy-verbatim
// path was unreachable dead code from 2.2.0 (removed in 2.7.0), and its text was what
// this file's copy checks used to vacuously match. Pin the shape: both must hand off
// to the CLI and neither may grow its own copy logic back.
for (const [name, marker] of [["install.sh", "cp -R \"$src/core"], ["install.ps1", "Copy-Tree"]]) {
  const text = read(name);
  if (!text.includes("bin/cli.js") && !text.includes("bin\\cli.js"))
    fail(name, "no longer delegates to bin/cli.js — the only renderer of runtime-neutral sources");
  if (text.includes(marker))
    fail(name, "carries its own core-copy logic again — installs must go through bin/cli.js (no shell renderer exists)");
}

// install.ps1 must stay pure ASCII: Windows PowerShell 5.1 reads a BOM-less .ps1 in the ANSI code
// page, and one em dash inside a string literal breaks the parser (CI caught it on 3.0).
if (/[^\x00-\x7F]/.test(read("install.ps1")))
  fail("install.ps1", "contains non-ASCII characters — Windows PowerShell 5.1 mis-parses BOM-less scripts");

// ── workflow scripts ────────────────────────────────────────────────────────
// core/workflows/*.js run inside the Claude Code Workflow runtime: an async
// function body with agent()/pipeline()/… injected, plus one `export const
// meta` line. Validate the syntax the same way the runtime parses it (plain
// `node --check` would reject the top-level return/await), and the invariants:
// a meta literal, phase 0 through profile-reader, and no Date.now()-family
// calls (they would break workflow resume).
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const workflowsDir = join(root, "core/workflows");
if (!existsSync(workflowsDir) || readdirSync(workflowsDir).length === 0)
  fail("core/workflows", "workflow scripts missing/empty");
else for (const f of readdirSync(workflowsDir)) {
  if (!f.endsWith(".js")) continue;
  const path = `core/workflows/${f}`;
  const text = read(path);
  if (!/^export const meta = \{/m.test(text))
    fail(path, "missing the `export const meta = {…}` literal");
  if (!text.includes("agentType: 'cohorte-profile-reader'"))
    fail(path, "phase 0 must read the profile via the profile-reader agent");
  if (/\bDate\.now\(\)|\bMath\.random\(\)|new Date\(\)/.test(text))
    fail(path, "Date.now()/Math.random()/new Date() are unavailable in workflow scripts");
  // Prompts hand agents literal `<core>/…` paths; an agent can only resolve that
  // token if the same script also spells out what <core> means. A bare token +
  // `|| true` = the command fails silently and the ping/metrics never happen.
  if (text.includes("<core>/") && !/<core> = /.test(text))
    fail(path, "uses <core>/ paths in prompts without defining `<core> = …` anywhere");
  try {
    new AsyncFunction("agent", "parallel", "pipeline", "phase", "log", "args",
      "budget", "workflow", text.replace(/^export const meta/m, "const meta"));
  } catch (e) {
    fail(path, `does not parse as a workflow body: ${e.message}`);
  }
}
// Workflow meta.names and command names share one mental namespace — both are the
// "/cohorte-…" way a human asks for a phase. A meta.name that MATCHES a
// core/commands/<name>.md is a declared variant pair (same phase, two execution paths —
// review/audit, on purpose). A meta.name matching neither a command nor the
// deliberate command-less list below is a typo'd variant: the human asks for "the
// review workflow", the lead resolves the name, and a mismatched name runs nothing.
const COMMANDLESS = [];
if (existsSync(workflowsDir)) for (const f of readdirSync(workflowsDir)) {
  if (!f.endsWith(".js")) continue;
  const path = `core/workflows/${f}`;
  const m = read(path).match(/name:\s*'([^']+)'/);
  if (!m) { fail(path, "meta has no parseable `name: '…'`"); continue; }
  const name = m[1];
  if (!name.startsWith(PREFIX))
    fail(path, `meta.name '${name}' lacks the \`${PREFIX}\` prefix`);
  else if (!existsSync(join(root, "core/commands", `${name}.md`)) && !COMMANDLESS.includes(name))
    fail(path, `meta.name '${name}' matches no core/commands/${name}.md and is not in the ` +
      `deliberate command-less list — a variant pair must share the name exactly, or the ` +
      `workflow-only decision must be recorded in COMMANDLESS`);
}



// A new workflow script must also be KNOWN to the things that check for it, or it
// ships and nothing notices when an installer stops copying it. This check exists
// because a workflow once shipped while three call sites still named only the
// three that preceded it.
const workflowNames = existsSync(workflowsDir)
  ? readdirSync(workflowsDir).filter((f) => f.endsWith(".js"))
  : [];
const ci = existsSync(join(root, ".github/workflows/ci.yml")) ? read(".github/workflows/ci.yml") : "";
const libDoctor = read("lib/doctor.js");
for (const f of workflowNames) {
  if (!libDoctor.includes(`'cohorte-${f}'`))
    fail("lib/doctor.js", `checkWorkflows() does not list cohorte-${f}`);
}

// ── every test suite runs, in BOTH workflows ─────────────────────────────────
// publish.yml re-runs the test suites under the comment "same gate as CI", because
// it has no dependency on the CI workflow's conclusion — a merge whose CI failed
// would otherwise still ship to npm. Both run scripts/test-all.mjs (4.3.0: one hermetic
// runner), so the runner's list is what must be complete: a suite added to scripts/
// and not to it is a suite nothing runs. The directory is the source of truth.
const ciYml = existsSync(join(root, ".github/workflows/ci.yml")) ? read(".github/workflows/ci.yml") : "";
const publishYml = existsSync(join(root, ".github/workflows/publish.yml"))
  ? read(".github/workflows/publish.yml") : "";
const runner = existsSync(join(root, "scripts/test-all.mjs")) ? read("scripts/test-all.mjs") : "";
if (!runner) fail("scripts/test-all.mjs", "missing — npm test, CI and publish run the suite through it");
// ci.yml and ci-macos.yml run it through the local action that holds the test steps once for both.
const testAction = ".github/actions/test/action.yml";
const actionYml = existsSync(join(root, testAction)) ? read(testAction) : "";
const macYml = existsSync(join(root, ".github/workflows/ci-macos.yml")) ? read(".github/workflows/ci-macos.yml") : "";
const runsSuite = (yml) => yml.includes("scripts/test-all.mjs") || (/^\s+- uses: \.\/\.github\/actions\/test$/m.test(yml) && actionYml.includes("scripts/test-all.mjs"));
for (const [name, yml] of [[".github/workflows/ci.yml", ciYml], [".github/workflows/ci-macos.yml", macYml], [".github/workflows/publish.yml", publishYml]]) {
  if (yml && !runsSuite(yml))
    fail(name, "never runs scripts/test-all.mjs — a suite the workflow does not run is a suite that does not exist");
}
for (const f of readdirSync(join(root, "scripts")).filter((f) => /^(test-.*|validate-core)\.mjs$/.test(f) && f !== "test-all.mjs")) {
  if (runner && !runner.includes(`"scripts/${f}"`))
    fail("scripts/test-all.mjs", `never runs scripts/${f} — add it to SUITE`);
}
if (!/"test":\s*"node scripts\/test-all\.mjs"/.test(read("package.json")))
  fail("package.json", "npm test must be `node scripts/test-all.mjs` (the hermetic runner)");

// ── one implementation, one rulebook (4.3.0, lot 7) ─────────────────────────
// audit exists only as a workflow: its command launches it and must not regrow a
// conversational copy. The review verdict rule has one statement, in the agent; the command and
// review.js cite it and never restate it.
for (const [cmd, wf] of [["cohorte-audit", "audit"]]) {
  const t = read(`core/commands/${cmd}.md`);
  if (!t.includes(`workflow **\`${cmd}\`**`)) fail(`core/commands/${cmd}.md`, `must launch the \`${cmd}\` workflow (core/workflows/${wf}.js)`);
  if (!/Never (audit|refactor) conversationally/.test(t)) fail(`core/commands/${cmd}.md`, "must refuse to fall back to a conversational copy");
  if (t.split("\n").length > 40) fail(`core/commands/${cmd}.md`, "is a launcher: the procedure lives in the workflow, not here");
}
{
  const agent = read("core/agents/cohorte-review.md");
  if (!agent.includes("The verdict rule — the only statement of it")) fail("core/agents/cohorte-review.md", "lost the one statement of the verdict rule");
  for (const rel of ["core/commands/cohorte-review.md", "core/workflows/review.js"]) {
    const t = read(rel);
    if (!t.includes("§Severity & verdict")) fail(rel, "must cite the verdict rule (cohorte-review agent §Severity & verdict)");
    if (/any\s+`?security`?\s+(finding\s+)?⇒/.test(t)) fail(rel, "restates the verdict rule — cite the agent's §Severity & verdict instead");
  }
}

// ── the JSON contract: schemas/ is what build-schemas writes, every name is tagged somewhere ──
{
  const r = spawnSync(process.execPath, [join(root, "scripts", "build-schemas.mjs"), "--check"], { encoding: "utf8" });
  if (r.status !== 0) fail("schemas/", (r.stderr || r.stdout || "").trim() || "out of date — run node scripts/build-schemas.mjs");
  if (!read("docs/reference/json.md").includes("cohorte.ticket-list/1")) fail("docs/reference/json.md", "does not describe the outputs");
  const { MAJOR } = createRequire(import.meta.url)(join(root, "lib", "schemas.js"));
  for (const n of Object.keys(MAJOR)) if (!read("docs/reference/json.md").includes(`cohorte.${n}/${MAJOR[n]}`)) fail("docs/reference/json.md", `does not list cohorte.${n}/${MAJOR[n]}`);
}

// ── packaging: no build artifacts in the published tarball ──────────────────
// `.npmignore` is INERT under an explicit package.json `files` allowlist, so its
// `__pycache__/` rule never fired — a maintainer who had compiled gate.py shipped
// their machine's bytecode cache. The negations in `files` are what actually work.
const pkg = JSON.parse(read("package.json"));
for (const negation of ["!core/hooks/__pycache__", "!**/*.pyc"])
  if (!(pkg.files || []).includes(negation))
    fail("package.json", `\`files\` must carry the ${negation} negation (.npmignore cannot do this)`);
if (!read("lib/install.js").includes("__pycache__"))
  fail("lib/install.js", "the core copy never excludes __pycache__");

// ── the gate is built from its modules ─────────────────────────────────────
// core/hooks/gate.py is GENERATED from core/hooks/gate/*.py by scripts/build-gate.mjs and
// committed, because the installers and the npm package ship that one file as is. Rebuild it
// in memory: a hand edit of the generated file, or a module edit without a rebuild, ships a
// gate that is not the reviewed source. The sources and the builder stay out of the tarball.
try {
  const { buildGate, OUT } = await import("./build-gate.mjs");
  if (buildGate(root) !== read(OUT).replace(/\r\n?/g, "\n"))
    fail(OUT, "is not what scripts/build-gate.mjs builds from core/hooks/gate/*.py — edit the modules, " +
      "then run `node scripts/build-gate.mjs` (never edit the generated file)");
} catch (e) {
  fail("core/hooks/gate", `scripts/build-gate.mjs cannot build the gate: ${e.message}`);
}
for (const negation of ["!core/hooks/gate", "!scripts/build-gate.mjs"])
  if (!(pkg.files || []).includes(negation))
    fail("package.json", `\`files\` must carry the ${negation} negation — the gate ships as the built core/hooks/gate.py only`);

// ── workflow supply chain: every action pinned to a commit ─────────────────────
// A tag (`@v5`) can be moved by whoever controls the action's repo; publish.yml runs with a
// token that can publish to npm. Pin the 40-hex commit, keep the tag as a comment.
for (const f of readdirSync(join(root, ".github/workflows")).filter((f) => /\.ya?ml$/.test(f))) {
  for (const m of read(`.github/workflows/${f}`).matchAll(/^\s*-?\s*uses:\s*([^\s#]+)/gm)) {
    if (!/@[0-9a-f]{40}$/.test(m[1]) && !m[1].startsWith("./"))
      fail(`.github/workflows/${f}`, `\`uses: ${m[1]}\` is not pinned to a commit SHA`);
  }
}

// ── the guides say what the commands and the CLI do ─────────────────────────
// Ratchets from the documentation audit: each one is a sentence that sent a reader to a behaviour the code does
// not have. A guide may be reworded freely; it may not say these again.
const docFlat = (p) => read(p).replace(/\s+/g, " ");
// DOC-PLAN-CHAIN: /cohorte-plan freezes the spec and starts the autopilot in the background on approval
// (core/commands/cohorte-plan.md §4). A "by hand" chain that goes on to /cohorte-spec and /cohorte-build after it
// has the reader building the feature a second time, against the drive that holds its lease.
if (!docFlat("core/commands/cohorte-plan.md").includes("cohorte checkpoint $ARGUMENTS approve --detach"))
  fail("core/commands/cohorte-plan.md", "no longer starts the autopilot on approval — re-read the DOC-PLAN-CHAIN ratchet below");
for (const p of ["README.md", "docs/guide/getting-started.md", "docs/guide/what-is-cohorte.md", "docs/guide/feature-cycle.md"]) {
  if (/\/cohorte-plan(`| <ticket>)[^.]{0,120}?(→|\/clear)\s*`?\/cohorte-spec/.test(docFlat(p)))
    fail(p, "chains /cohorte-plan → /cohorte-spec by hand — /cohorte-plan already freezes the spec and starts the autopilot; the manual chain starts at /cohorte-spec <ticket>");
  if (/or you go on by hand/.test(docFlat(p)))
    fail(p, "offers to go on by hand after /cohorte-plan — the command has no such branch");
}

// DOC-METRICS-SOURCE: `cohorte metrics` is scripts/metrics/collect.mjs — it reads Claude Code's transcripts and
// groups by command; it deliberately never opens pipeline-metrics.jsonl and has no feature or phase column.
{
  const collect = read("scripts/metrics/collect.mjs");
  if (/readFileSync\([^)]*pipeline-metrics/.test(collect))
    fail("scripts/metrics/collect.mjs", "now reads pipeline-metrics.jsonl — re-read the DOC-METRICS-SOURCE ratchet below");
  if (/`cohorte metrics` reports it per feature and per phase/.test(docFlat("docs/guide/token-economy.md")))
    fail("docs/guide/token-economy.md", "`cohorte metrics` reports per command, from the transcripts — not per feature and per phase");
  const row = read("docs/guide/feature-cycle.md").split("\n").find((l) => l.startsWith("| `<state>/pipeline-metrics.jsonl`")) || "";
  if (/, `cohorte metrics` \|\s*$/.test(row))
    fail("docs/guide/feature-cycle.md", "lists `cohorte metrics` as a reader of pipeline-metrics.jsonl — it reads the transcripts");
}

// DOC-DETACH-PERMISSION: since 1.5.4 a detached drive refuses the permission a stage would ask for and goes on
// (gate.py detached_deny, flow.ts denyInBackground; `--status` prints "Denied in the background"). Saying it parks
// at CP2 has the reader wait for a checkpoint that does not come and never look at that list.
if (!read("bin/flow.js").includes("Denied in the background"))
  fail("bin/flow.js", "no longer lists what a background run was denied — re-read the DOC-DETACH-PERMISSION ratchet below");
for (const p of ["docs/reference/commands.md", "core/commands/cohorte-plan.md", "docs/guide/company-flow.md", "README.md"]) {
  const t = docFlat(p);
  if (/a permission ask parks it at CP2|the background run itself stops at CP2 on one/.test(t))
    fail(p, "says a permission asked in a detached drive parks the feature at CP2 — it is refused with its reason and the run goes on (only a gate `ask` still parks it)");
}
for (const p of ["docs/reference/commands.md", "core/commands/cohorte-plan.md"])
  if (!docFlat(p).includes("Denied in the background")) fail(p, "must say where the refused permissions of a background run are listed (`autopilot <id> --status`, \"Denied in the background\")");

// DOC-TYPED-YES: a typed `yes` is asked by confirm() — the one-shot verbs of bin/flow.js. The checkpoint prompt of
// the foreground drive hands what is typed straight to flow.checkpoint(): `approve` at CP3 ships. The guides
// promised a `yes` everywhere, so a reader typed `approve` expecting a second question. (Whether that prompt
// SHOULD confirm is the owner's decision; until it does, the docs say what happens.)
{
  const flowJs = read("bin/flow.js");
  const loop = flowJs.match(/const c = await ask\.checkpoint\(f\);[\s\S]{0,400}?flow\.checkpoint\(p\.id, id, \{ action: c\.action, text: c\.text \}\)/);
  if (!loop || /confirm\(/.test(loop[0]))
    fail("bin/flow.js", "the foreground checkpoint prompt changed (it now confirms, or moved) — update the three passages the DOC-TYPED-YES ratchet guards");
  else for (const [p, bad] of [
    ["docs/reference/commands.md", /need a terminal \(stdin a TTY\) and a typed `yes`/],
    ["README.md", /need a `yes` typed at a terminal/],
    ["docs/guide/company-flow.md", /are typed at a terminal \(`yes`\)/],
  ]) {
    if (bad.test(docFlat(p))) fail(p, "promises a typed `yes` for every person's decision — the checkpoint prompt of `cohorte autopilot` applies the word typed");
    if (!/the word (you type|typed)[^.]*is the decision/.test(docFlat(p))) fail(p, "must say that at the checkpoint prompt of `cohorte autopilot` the word typed is the decision");
  }
}

// PKG-CURL-NO-CLI: install.sh / install.ps1 / `npx … install` lay down the commands and the core and leave no
// `cohorte` binary (lib/install.js ships no bin/ and no engine). The commands of the company flow run that binary
// in a plain session; installers.md said "they don't need it", and the commands had no word for
// `command not found`.
{
  if (/path\.join\('bin'|engine\/dist|'engine'/.test(read("lib/install.js")))
    fail("lib/install.js", "now installs the binary or the engine — re-read the PKG-CURL-NO-CLI ratchet below");
  if (/so they don't need it/.test(docFlat("docs/reference/installers.md")) || !docFlat("docs/reference/installers.md").includes("The company flow does not"))
    fail("docs/reference/installers.md", "must say the shell and npx routes leave no `cohorte` binary and that the company flow commands need it (npm i -g @plica/cohorte)");
  if (!/leave \*\*no `cohorte` binary\*\*/.test(docFlat("docs/guide/getting-started.md")))
    fail("docs/guide/getting-started.md", "must say next to the curl/irm route that it leaves no `cohorte` binary");
  for (const c of ["plan", "ticket", "spec", "audit"])
    if (!docFlat(`core/commands/cohorte-${c}.md`).includes("npm i -g @plica/cohorte"))
      fail(`core/commands/cohorte-${c}.md`, "runs (or hands over) `cohorte …` with no word for a machine without the binary — name `npm i -g @plica/cohorte`");
}

// DOC-SPECS-PR-LINK: `cohorte specs` (bin/report.js) prints id · status · branch · title and calls no forge.
if (/\bpr\b|gh /i.test((read("bin/report.js").match(/function specRecords[\s\S]*?\n}/) || [""])[0]))
  fail("bin/report.js", "specRecords now carries a PR — re-read the DOC-SPECS-PR-LINK ratchet below");
if (/`cohorte specs` reports\s+as a clickable link/.test(docFlat("docs/guide/kanban.md")))
  fail("docs/guide/kanban.md", "says `cohorte specs` shows the PR as a live link — it prints id · status · branch · title");

// DOC-PO-FROM-TERMINAL: `cohorte ticket ask` (bin/flow-talk.js, 1.6.8) is the product owner from a terminal. The
// guide's table still said there was none, and neither the README nor `cohorte --help` listed it.
if (existsSync(join(root, "bin/flow-talk.js"))) {
  if (/Talk to the PO, CP0 drafts \| — \(the chat is Claude Code itself\)/.test(read("docs/guide/company-flow.md")))
    fail("docs/guide/company-flow.md", "says the PO cannot be reached from a terminal — `cohorte ticket ask \"<need>\"` does it");
  for (const p of ["docs/guide/company-flow.md", "README.md", "bin/cli.js"])
    if (!read(p).includes("cohorte ticket ask")) fail(p, "does not list `cohorte ticket ask` (the product owner from a terminal)");
}

// DOC-METRICS-EXIT-RUNS: collect.mjs exits 2 on a malformed --days/--since, and reads --runs only under --json
// (the table ignores it). json.md said `metrics` exits 0, and every usage showed `[--runs] [--json]` as two
// independent flags.
{
  const collect = read("scripts/metrics/collect.mjs");
  const runsOnlyInJson = /if \(flag\('json'\)\) \{[\s\S]*?flag\('runs'\)[\s\S]*?return 0;/.test(collect) && collect.split("flag('runs')").length === 2;
  if (!runsOnlyInJson || !/must be a positive number`\); process\.exit\(2\)/.test(collect))
    fail("scripts/metrics/collect.mjs", "--runs or the exit code changed — re-read the DOC-METRICS-EXIT-RUNS ratchet below");
  else {
    if (/`specs` and `metrics` exit 0/.test(read("docs/reference/json.md"))) fail("docs/reference/json.md", "`metrics` exits 2 on a malformed --days / --since");
    for (const p of ["README.md", "bin/cli.js", "docs/reference/commands.md", "docs/reference/installers.md"])
      if (/\[--runs\] \[--json\]/.test(read(p))) fail(p, "shows `--runs` as a flag of its own — it only adds `runs[]` to `--json`: write `[--json [--runs]]`");
  }
}

// DOC-KANBAN-EXIT4: scripts.md tells callers to act on each script's exit code, and gave kanban-move.cjs's as
// 0/2/3 — two moves on one board can end with 4 (locked, retry). Its `--profile` flag was not listed either.
{
  const sh = read("scripts/kanban-move.cjs"), doc = read("docs/reference/scripts.md");
  const section = (doc.split("## `kanban-move.cjs`")[1] || "").split("\n## ")[0];
  if (/4 the board stayed locked/.test(sh) && !/exit 4/.test(section)) fail("docs/reference/scripts.md", "kanban-move.cjs exits 4 when the board stays locked — the reference lists only 0/2/3");
  if (/--profile <path>/.test(sh) && !/--profile <path>/.test(section)) fail("docs/reference/scripts.md", "kanban-move.cjs takes `--profile <path>` — not in the reference");
}

// DOC-CTRL-C-AUTOPILOT: Ctrl-C on a foreground driving verb parks the feature at CP2 and exits 130 (bin/flow.js
// settle → onInt); `cohorte run` exits 130 too. No exit table listed 130, so a wrapper script read it as unknown,
// and nothing said the feature was now resting at CP2.
if (/finish\(130\)/.test(read("bin/flow.js")) && /code = 130/.test(read("bin/flow-run.js")))
  for (const p of ["docs/guide/company-flow.md", "docs/reference/json.md", "docs/reference/commands.md"])
    if (!/130[`| ]{1,4}(you )?stopped|Ctrl-C\) leaves its drives running and exits `130`/.test(read(p)))
      fail(p, "its exit codes stop at 5 — Ctrl-C/SIGTERM exits 130 (and a foreground driving verb rests the feature at CP2 first)");

// DOC-TUI-VERB-NOTTY: with no terminal, bare `cohorte` falls through to the usage; `cohorte tui` prints the reason
// on stderr and exits 1 (bin/cli.js). The reference gave the usage for both.
if (/if \(wantsTui\) \{ console\.error\(`error: \$\{why\}`\); process\.exit\(1\); \}/.test(read("bin/cli.js"))) {
  const row = read("docs/reference/commands.md").split("\n").find((l) => l.startsWith("| `cohorte` (or `cohorte tui`)")) || "";
  if (!/`cohorte tui` says why the screen cannot open and exits 1/.test(row))
    fail("docs/reference/commands.md", "`cohorte tui` without a terminal exits 1 with the reason — only bare `cohorte` prints the usage");
}

// VERIFY-CHECK-TIMEOUT-ABOVE-DEADLINE: verify-run.cjs caps the whole run at 540 s and each check at what is left of
// it; /cohorte-verify passes --check-timeout from the profile and never --deadline. The profile reference gave
// 600 as "the per-check limit" with no word of the ceiling, so a 12-minute e2e set to 900 was still killed and
// read as a failing feature.
{
  const sh = read("scripts/verify-run.cjs"), cmd = read("core/commands/cohorte-verify.md");
  if (/540/.test(sh) && !/--deadline/.test(cmd)) {
    const row = read("profile/schema/profile-block.md").split("\n").find((l) => l.includes("verify.ready_timeout_seconds")) || "";
    if (!/540/.test(row)) fail("profile/schema/profile-block.md", "verify.check_timeout_seconds: say it is capped by the run's 540 s deadline");
    const tl = read("profile/PIPELINE.template.md").split("\n");
    const at = tl.findIndex((l) => /^  check_timeout_seconds:/.test(l));
    if (at < 0 || !/540/.test(tl.slice(at, at + 3).join(" "))) fail("profile/PIPELINE.template.md", "check_timeout_seconds: say next to the key that the whole run has 540 s");
    if (!/540 s/.test(cmd) || !/never as a defect in the feature's code/.test(cmd)) fail("core/commands/cohorte-verify.md", "must tell the lead that a check cut by the run's 540 s deadline is not a defect in the code");
  }
}

// PROFILE-REFERENCE-OMITS-READ-KEYS: profile-block.md says it "documents every field" and is what agents read to
// write, top up or validate PIPELINE.md — yet it had no row for whole blocks the engine reads (autopilot,
// migrations, local_env) nor for verify.dev_server / e2e_env / routes and tickets.jira.model; and
// `commands.generate` (the conflict brief's regenerate command) was in no reference and not in the template, so
// neither setup nor the reconcile top-up ever added it.
{
  const pb = read("profile/schema/profile-block.md"), ref = read("docs/reference/profile.md"), tpl = read("profile/PIPELINE.template.md");
  const hasRow = (k) => new RegExp("^\\| \\*{0,2}`" + k.replace(/[.[\]<>]/g, "\\$&") + "[`.\\[]", "m").test(pb);
  const blocks = new Set([...ref.matchAll(/```yaml\n([\s\S]*?)```/g)].flatMap((b) => [...b[1].matchAll(/^([a-z_]+):/gm)].map((m) => m[1])));
  for (const k of blocks) if (!hasRow(k)) fail("profile/schema/profile-block.md", `no row for \`${k}\`, a block docs/reference/profile.md documents`);
  for (const k of ["commands.generate", "tickets.jira.model", "verify.dev_server.command", "verify.e2e_env", "verify.surfaces.<key>.routes",
    "local_env[]", "autopilot.block_after_first_round", "autopilot.review_budget_usd", "autopilot.max_escalation", "autopilot.pr_fix_rounds", "autopilot.web",
    "migrations.dir", "migrations.pattern", "migrations.naming"])
    if (!hasRow(k)) fail("profile/schema/profile-block.md", `no row for \`${k}\` — the engine reads it`);
  if (!/^  generate: /m.test(tpl)) fail("profile/PIPELINE.template.md", "no `commands.generate` — setup and the reconcile top-up work from this template");
  if (!/^  generate: /m.test(ref)) fail("docs/reference/profile.md", "does not document `commands.generate`");
}

// ── report ──────────────────────────────────────────────────────────────────
if (errors.length) {
  console.error(`validate-core: ${errors.length} error(s)\n`);
  for (const e of errors) console.error("  ✗ " + e);
  process.exit(1);
}
console.log("validate-core: OK");
