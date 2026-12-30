#!/usr/bin/env node
// Tests for the shared readers in lib/.
//
// These are shipped runtime code behind `cohorte doctor` and `cohorte specs`
// (and the Francois panels that call them): a hand-rolled YAML parser every
// check derives from, and the JS port of /cohorte-check.
//
//   node scripts/test-lib.mjs

import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, utimesSync, existsSync, chmodSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));
const { parse, parseProfileBlock, profileJsonText } = require(join(root, "lib/yaml.js"));
const { state, scanSpecs } = require(join(root, "lib/doctor.js"));
const { standIn } = require("./ci/stand-in.cjs");

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};
const eq = (name, got, want) =>
  check(name, JSON.stringify(got) === JSON.stringify(want), `got ${JSON.stringify(got)}`);

const tmps = [];
const scratch = () => { const d = mkdtempSync(join(tmpdir(), "cohorte-lib-")); tmps.push(d); return d; };
const write = (p, s) => { mkdirSync(join(p, ".."), { recursive: true }); writeFileSync(p, s); };
// Doctor must not pick up a Cohorte installation from the developer's real home.
const os = require('node:os');
const originalHomedir = os.homedir;
os.homedir = () => isolatedHome;
const isolatedHome = scratch();
// …nor its CLAUDE_CONFIG_DIR: the doctor reads <CLAUDE_CONFIG_DIR>/.claude.json before ~/.claude.json.
delete process.env.CLAUDE_CONFIG_DIR;

// ── yaml.js ──────────────────────────────────────────────────────────────────
console.log("yaml.js — the profile parser");
{
  eq("scalars: bool / int / null / quoted",
    parse("a: true\nb: 12\nc: null\nd: \"x: y\"\ne: ~"),
    { a: true, b: 12, c: null, d: "x: y", e: null });
  eq("flow array", parse("t: [Read, Write, mcp__serena]").t, ["Read", "Write", "mcp__serena"]);
  eq("flow map", parse("p: { api: 3333, web: 5173 }").p, { api: 3333, web: 5173 });
  eq("nested map", parse("a:\n  b:\n    c: 1").a.b, { c: 1 });
  eq("block sequence of scalars", parse("d:\n  - one\n  - two").d, ["one", "two"]);
  eq("block sequence of maps",
    parse("s:\n  - key: a\n    path: x\n  - key: b\n    path: y").s,
    [{ key: "a", path: "x" }, { key: "b", path: "y" }]);
  eq("comment after a value is stripped", parse("a: 1   # note").a, 1);
  eq("a # inside quotes is NOT a comment", parse('a: "x # y"').a, "x # y");
  eq("a # not preceded by whitespace is literal", parse("a: c#d").a, "c#d");
  eq("empty value ⇒ null", parse("a:").a, null);
  eq("a colon in the value survives", parse('m: "cd x && node ace migration:run"').m,
    "cd x && node ace migration:run");
  eq("empty flow array", parse("a: []").a, []);
  check("no fenced block ⇒ null", parseProfileBlock("# just prose") === null);
  // Shapes that crashed `cohorte doctor` or silently changed meaning before 3.0.
  eq("indentless sequence (`key:` then `- a` at the same indent)",
    parse("deny:\n- git push -f\n- git reset\nask:\n- y"), { deny: ["git push -f", "git reset"], ask: ["y"] });
  eq("`- db:wipe` is a scalar, not a one-key map", parse("d:\n  - node ace db:wipe").d, ["node ace db:wipe"]);
  eq("a URL item stays a scalar", parse("u:\n  - http://x.y/z").u, ["http://x.y/z"]);
  eq("extra spaces after the dash keep every key of the item",
    parse("s:\n  -   key: a\n      path: x").s, [{ key: "a", path: "x" }]);
  eq("`|` block scalar keeps newlines (and a # inside it)", parse("n: |\n  one\n  two # x\nk: 1"), { n: "one\ntwo # x", k: 1 });
  // Audit yaml-block-scalar-hash-lines: the template's `guidance: |` holds markdown — its `# Rules` line became empty.
  eq("a line starting with # inside a `|` block scalar is text",
    parse("g: |\n  line1\n  # Rules\n\n  #123 must be linked\nk: 1"), { g: "line1\n# Rules\n\n#123 must be linked", k: 1 });
  eq("…a # line at the key's indent is still a comment, and ends nothing",
    parse("s:\n  g: |\n    # Rules\n    x\n  # between two keys\n  k: 2").s, { g: "# Rules\nx", k: 2 });
  eq("`>` block scalar folds", parse("n: >\n  one\n  two\n").n, "one two");
  eq("double-quoted escapes are decoded", parse('q: "a \\"b\\" \\\\ c"').q, 'a "b" \\ c');
  eq("floats are numbers", parse("f: 1.5").f, 1.5);
  eq("blank lines inside a map are fine", parse("a:\n  b: 1\n\n  c: 2").a, { b: 1, c: 2 });
  // Audit yaml-multiline-flow: a flow collection wrapped over several lines lost every item after the first line —
  // `cohorte sync` wrote the shorter list to .claude/profile.json and doctor called it fresh.
  eq("a flow list wrapped after its first items keeps them all",
    parse("tools: [Read, Write,\n  Edit, Bash]\nk: 1"), { tools: ["Read", "Write", "Edit", "Bash"], k: 1 });
  eq("a flow list opened alone on the key's line", parse("paths: [\n  a,\n  b\n]\nk: 1"), { paths: ["a", "b"], k: 1 });
  eq("a flow list opened on the line after its key (a trailing comma is not an item)",
    parse("s:\n  tools:\n    [\n      Read,   # the reader\n      Edit,\n    ]\n  k: 1").s, { tools: ["Read", "Edit"], k: 1 });
  eq("a flow map wrapped over two lines (the form docs/reference/profile.md shows)",
    parse("vcs: { host: github, feature_branch_prefix: feature/,\n       patch_branch_prefix: hotfix/ }").vcs,
    { host: "github", feature_branch_prefix: "feature/", patch_branch_prefix: "hotfix/" });
  eq("a wrapped flow list as a sequence item", parse("m:\n  - [a,\n     b]\n  - c").m, [["a", "b"], "c"]);
  eq("an apostrophe or a bracket inside quotes does not keep a one-line list open",
    parse("a: [don't]\nb: [\"x [\", y]\nc: 2"), { a: ["don't"], b: ["x [", "y"], c: 2 });
  eq("…nor does a bracket after an escaped quote (`''` in single quotes, `\\\"` in double ones)",
    parse("a: ['x', 'y''s [z']\nb: [\"say \\\"hi\\\" [\"]\nc: 2"), { a: ["x", "y's [z"], b: ['say "hi" ['], c: 2 });
  let threw = false;
  try { parse("a: [x,\n  y\nb: 2"); } catch { threw = true; }
  check("a flow list that is never closed is an error, not a shorter list", threw);
  check("…and the profile block that holds one is unparseable (doctor and sync say so)",
    parseProfileBlock("```yaml pipeline-profile\nname: P\ntools: [a,\n  b\n```") === null
      && profileJsonText("```yaml pipeline-profile\nname: P\ntools: [a,\n  b\n```") === null);

  // The real thing: the shipped template must round-trip.
  const tpl = readFileSync(join(root, "profile/PIPELINE.template.md"), "utf8");
  const p = parseProfileBlock(tpl);
  check("the shipped PIPELINE.template.md parses", !!p);
  eq("…surfaces are a list of 2", (p.surfaces || []).length, 2);
  eq("…surface tools survive as an array", p.surfaces[0].tools.length, 8);
  eq("…uses_design is a real boolean", p.surfaces[1].uses_design, true);
  eq("…build_cmd stays an empty string, not null", p.surfaces[0].build_cmd, "");
  eq("…gate.deny is a list of 4", p.gate.deny.length, 4);
  eq("…gate.preflight.max_age_minutes is a number", p.gate.preflight.max_age_minutes, 30);
  eq("…port_base flow map", p.isolation.port_base, { api: 3333, web: 5173 });
  eq("…a chained migrate command survives", p.commands.migrate, "cd apps/api && node ace migration:run");
}

// ── doctor.js ────────────────────────────────────────────────────────────────
console.log("doctor.js — the /cohorte-check port");
{
  const spec = (fm) => `---\n${fm}\n---\n\n# x\n`;
  const d = scratch();
  mkdirSync(join(d, "specs"), { recursive: true });
  writeFileSync(join(d, "specs", "a.md"), spec("feature_id: a\ntitle: A\nstatus: frozen\nbranch: feature/a"));
  writeFileSync(join(d, "specs", "b.md"), spec("feature_id: b\nstatus: shipped   # done"));
  writeFileSync(join(d, "specs", "c.md"), "no front-matter at all");
  writeFileSync(join(d, "specs", "_template.md"), spec("status: draft"));
  // /cohorte-audit writes this file by design and it has no front-matter. Scanning it as a
  // spec made /cohorte-check warn about a file cohorte itself had just created — it fired in
  // every project that had ever run /cohorte-audit.
  writeFileSync(join(d, "specs", "refactor-backlog.md"), "# Refactor Backlog\n\n## backend\n- [ ] x\n");
  const specs = scanSpecs(d);
  eq("_template.md is excluded", specs.length, 3);
  eq("the /cohorte-audit backlog is not scanned as a spec",
    specs.some(s => s.file === "refactor-backlog.md"), false);
  eq("front-matter fields are read", specs.find(s => s.id === "a").title, "A");
  eq("a trailing comment is stripped from status", specs.find(s => s.id === "b").status, "shipped");
  eq("no front-matter ⇒ id falls back to the filename", specs.find(s => s.file === "c.md").id, "c");
}
{
  // A fully-wired synthetic project must come back green on the checks that can
  // be computed from disk. Layout (3.x): the core in <globalDir>/cohorte, the gate in
  // the project.
  const g = scratch();                       // stands in for ~/.claude
  const d = scratch();
  const gate = {
    deny: ["x"], ask: ["y"], ask_on_default_branch: ["git push"], default_branch: "main",
    preflight: { enabled: true, agents: ["cohorte-review"], max_age_minutes: 30 },
  };
  writeFileSync(join(d, "PIPELINE.md"), [
    "```yaml pipeline-profile",
    "name: Proj",
    "retrieval:",
    "  provider: serena",
    "surfaces:",
    "  - key: backend",
    "    path: apps/api",
    "    agent: backend",
    "gate:",
    "  default_branch: main",
    '  deny: ["x"]',
    '  ask: ["y"]',
    '  ask_on_default_branch: ["git push"]',
    "  preflight:",
    "    enabled: true",
    "    agents: [cohorte-review]",
    "    max_age_minutes: 30",
    "```",
  ].join("\n"));
  write(join(g, "cohorte", "pipeline", "VERSION"), "9.9.9\n");
  for (const w of ["cohorte-review.js", "cohorte-audit.js"]) {
    write(join(g, "workflows", w), "x");
  }
  write(join(g, "agents", "cohorte-profile-reader.md"), "x");
  write(join(d, ".claude", "agents", "backend.md"), "x");
  writeFileSync(join(d, ".claude", "gate-config.json"), JSON.stringify(gate));
  writeFileSync(join(d, ".claude", "pipeline.json"), JSON.stringify({ pipeline: "cohorte", core_version: "9.9.9" }));
  write(join(d, ".claude", "hooks", "cohorte-gate.py"), "# gate");
  write(join(d, ".claude", "hooks", "cohorte-gate.cjs"), "// launcher");
  writeFileSync(join(d, ".mcp.json"), JSON.stringify({ mcpServers: { serena: {} } }));
  const hook = { type: "command", command: "node", args: ["${CLAUDE_PROJECT_DIR}/.claude/hooks/cohorte-gate.cjs"], onFailure: "block" };
  const SHELLS = "Bash|PowerShell|Monitor|Task|Agent";
  const wired = { hooks: { PreToolUse: [
    { matcher: SHELLS, hooks: [hook] }, { matcher: "Write|Edit|MultiEdit|NotebookEdit", hooks: [hook] },
  ] } };
  writeFileSync(join(d, ".claude", "settings.json"), JSON.stringify(wired));

  const by = (checks, id) => checks.find(c => c.id === id);
  let s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  eq("core in <globalDir>/cohorte ⇒ ok", by(s.checks, "core").status, "ok");
  eq("profile parses ⇒ ok", by(s.checks, "profile").status, "ok");
  eq("surface agent present ⇒ ok", by(s.checks, "agents").status, "ok");
  eq("gate mirrors the profile ⇒ ok", by(s.checks, "gate").status, "ok");
  // Not a git repo here, so "committed" is unknown — never reported as a failure.
  eq("project gate registered for the shell tools, the dispatches + Write|Edit ⇒ ok", by(s.checks, "hooks").status, "ok");
  eq("retrieval wired in .mcp.json ⇒ ok", by(s.checks, "retrieval").status, "ok");
  eq("workflows + cohorte-profile-reader ⇒ ok", by(s.checks, "workflows").status, "ok");
  eq("the --json shape keeps a runtimes[] for panels", s.runtimes.map(r => r.id), ["claude"]);

  check("no .gitignore ⇒ local artifacts flagged bad (the stamp is the breaking one)",
    by(s.checks, "artifacts").status === "bad"
      && /preflight\.ok/.test(by(s.checks, "artifacts").detail),
    by(s.checks, "artifacts").detail);
  writeFileSync(join(d, ".gitignore"),
    "node_modules/\n.claude/preflight.ok\n.claude/pipeline-metrics.jsonl\nspecs/reports/\n");
  s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  eq("all local artifacts gitignored ⇒ ok", by(s.checks, "artifacts").status, "ok");

  writeFileSync(join(d, ".claude", "gate-config.json"),
    JSON.stringify({ ...gate, preflight: { enabled: false } }));
  s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  check("gate-config preflight drift is detected",
    by(s.checks, "gate").status === "warn" && /preflight/.test(by(s.checks, "gate").detail),
    by(s.checks, "gate").detail);
  writeFileSync(join(d, ".claude", "gate-config.json"), JSON.stringify(gate));

  // The hook check must FAIL each way it can actually break.
  const setHooks = (groups) => writeFileSync(join(d, ".claude", "settings.json"),
    JSON.stringify({ hooks: { PreToolUse: groups } }));
  setHooks([{ matcher: "Bash|Task", hooks: [hook] }, { matcher: "Write|Edit|MultiEdit|NotebookEdit", hooks: [hook] }]);
  s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  check("a matcher without Agent is bad (the phase gate never fires on Claude Code ≥ 2.1.63)",
    by(s.checks, "hooks").status === "bad" && /Agent/.test(by(s.checks, "hooks").detail), by(s.checks, "hooks").detail);
  setHooks([{ matcher: SHELLS, hooks: [hook] }, { matcher: "Bash", hooks: [hook] },
    { matcher: "Write|Edit|MultiEdit|NotebookEdit", hooks: [hook] }]);
  s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  check("a duplicate Bash registration is flagged (it double-prompts)",
    by(s.checks, "hooks").status === "warn" && /2×/.test(by(s.checks, "hooks").detail), by(s.checks, "hooks").detail);
  setHooks([{ matcher: "Bash|Task|Agent", hooks: [hook] }, { matcher: "Write|Edit|MultiEdit|NotebookEdit", hooks: [hook] }]);
  s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  check("a matcher without PowerShell is flagged, `cohorte sync` named",
    by(s.checks, "hooks").status === "warn" && /PowerShell/.test(by(s.checks, "hooks").detail) && /cohorte sync/.test(by(s.checks, "hooks").fix), JSON.stringify(by(s.checks, "hooks")));
  // The two forms an earlier sync wrote: recognised as ours, and `cohorte sync` named.
  for (const [what, old] of [["shell", { type: "command", command: 'python3 "$CLAUDE_PROJECT_DIR/.claude/hooks/cohorte-gate.py"' }],
    ["exec", { type: "command", command: "python3", args: ["${CLAUDE_PROJECT_DIR}/.claude/hooks/cohorte-gate.py"] }]]) {
    setHooks([{ matcher: "Bash|Task|Agent", hooks: [old] }, { matcher: "Write|Edit|MultiEdit|NotebookEdit", hooks: [old] }]);
    s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
    const row = by(s.checks, "hooks");
    check(`the ${what} registration of an older cohorte ⇒ warn, cohorte sync`, row.status === "warn" && /older cohorte/.test(row.detail) && /^cohorte sync/.test(row.fix) && !/not registered/.test(row.detail), JSON.stringify(row));
  }
  writeFileSync(join(d, ".claude", "settings.json"), JSON.stringify(wired));
  { // no Python this machine can use: said, with what to install
    const PATH = process.env.PATH; const PYENV = process.env.PYENV;
    process.env.PATH = d; delete process.env.PYENV;
    s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
    process.env.PATH = PATH; if (PYENV !== undefined) process.env.PYENV = PYENV;
    check("no Python ⇒ bad, and the fix is an install, not a sync", by(s.checks, "hooks").status === "bad" && /no Python 3\.9/.test(by(s.checks, "hooks").detail) && /^install Python/.test(by(s.checks, "hooks").fix), JSON.stringify(by(s.checks, "hooks")));
  }
  rmSync(join(d, ".claude", "hooks", "cohorte-gate.cjs"));
  s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  check("registered but missing launcher is bad", by(s.checks, "hooks").status === "bad" && /cohorte-gate\.cjs is registered but missing/.test(by(s.checks, "hooks").detail), by(s.checks, "hooks").detail);
  write(join(d, ".claude", "hooks", "cohorte-gate.cjs"), "// launcher");
  rmSync(join(d, ".claude", "hooks", "cohorte-gate.py"));
  s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  check("registered but missing gate file is bad (fail-closed hook refuses every Bash call)",
    by(s.checks, "hooks").status === "bad" && /missing/.test(by(s.checks, "hooks").detail), by(s.checks, "hooks").detail);
  write(join(d, ".claude", "hooks", "cohorte-gate.py"), "# gate");
  writeFileSync(join(d, ".claude", "settings.json"), '{"hooks": {,}}');
  s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  eq("invalid settings.json is bad", by(s.checks, "hooks").status, "bad");
  writeFileSync(join(d, ".claude", "settings.json"), JSON.stringify(wired));
  writeFileSync(join(d, ".claude", "pipeline.json"), JSON.stringify({ pipeline: "cohorte", core_version: "1.0.0" }));
  s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  check("a lagging pointer is a warn fixed by cohorte sync",
    by(s.checks, "core").status === "warn" && /sync/.test(by(s.checks, "core").fix || ""), by(s.checks, "core").detail);
  writeFileSync(join(d, ".claude", "pipeline.json"), JSON.stringify({ pipeline: "cohorte", core_version: "9.10.0" }));
  s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  check("a pointer newer than the installed core ⇒ update the machine, never sync (it would commit an older gate)",
    by(s.checks, "core").status === "warn" && by(s.checks, "core").fix === `npm i -g @plica/cohorte@latest${process.platform === "win32" ? ";" : " &&"} cohorte update` && /9\.10\.0/.test(by(s.checks, "core").detail), JSON.stringify(by(s.checks, "core")));
  writeFileSync(join(d, ".claude", "pipeline.json"), JSON.stringify({ pipeline: "cohorte", core_version: "9.9.9" }));

  rmSync(join(d, ".claude", "agents", "backend.md"));
  s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  eq("a surface agent missing everywhere is bad", by(s.checks, "agents").status, "bad");
  write(join(d, ".claude", "agents", "backend.md"), "x");

  rmSync(join(d, ".mcp.json"));
  writeFileSync(join(d, ".claude", "agents", "orphan.md"), "x");
  write(join(d, ".claude", "agents", "cohorte-review.md"), "x");
  s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  check("provider declared but never wired ⇒ warn",
    by(s.checks, "retrieval").status === "warn", by(s.checks, "retrieval").detail);
  check("an agent file with no surface ⇒ orphan warn (a shipped agent name is not an orphan)",
    by(s.checks, "agents").status === "warn" && /orphan\b/.test(by(s.checks, "agents").detail)
      && !/cohorte-review/.test(by(s.checks, "agents").detail),
    by(s.checks, "agents").detail);

  // an agent rendered before the pipeline's scripts became Node files
  rmSync(join(d, ".claude", "agents", "orphan.md"));
  writeFileSync(join(d, ".claude", "agents", "backend.md"), "Run ~/.claude/cohorte/pipeline/scripts/preflight.sh r.txt 'x'\n");
  s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  check("an agent that still calls a .sh script ⇒ warn, named, /cohorte-update",
    by(s.checks, "agents").status === "warn" && /backend\.md still call the \.sh/.test(by(s.checks, "agents").detail) && /cohorte-update/.test(by(s.checks, "agents").fix),
    JSON.stringify(by(s.checks, "agents")));
  writeFileSync(join(d, ".claude", "agents", "backend.md"), "Run node ~/.claude/cohorte/pipeline/scripts/preflight.cjs r.txt 'x', then bash scripts/preflight.sh\n");
  s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  eq("…the node form, or the project's own script of that name, says nothing", by(s.checks, "agents").status, "ok");
  writeFileSync(join(d, ".claude", "agents", "backend.md"), "x");

  // an agent rendered from an install in another Claude folder, before 1.14.1
  const core = (at) => writeFileSync(join(d, ".claude", "agents", "backend.md"), `> - \`<core>\` = \`${at}\` — the assets\n`);
  core("~/.claude-work/cohorte");
  s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  check("an agent that names one machine's cohorte folder ⇒ warn, named, /cohorte-update",
    by(s.checks, "agents").status === "warn" && /backend\.md: cohorte's folder is written in there/.test(by(s.checks, "agents").detail) && /cohorte-update/.test(by(s.checks, "agents").fix),
    JSON.stringify(by(s.checks, "agents")));
  core("~/.claude/cohorte");
  s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  eq("…the folder every machine has says nothing", by(s.checks, "agents").status, "ok");
  writeFileSync(join(d, ".claude", "agents", "backend.md"), "x");

  // Bash listed alone: a Windows machine without Git Bash gives that agent no shell at all
  const { checkAgents } = require(join(root, "lib/doctor.js"));
  const withTools = (tools, win) => { writeFileSync(join(d, ".claude", "agents", "backend.md"), `---\nname: backend\ntools: ${tools}\n---\nx\n`); return checkAgents({ surfaces: [{ key: "backend", agent: "backend" }] }, d, win); };
  const bashOnly = withTools("Read, Bash", true);
  check("on Windows, an agent whose tools list Bash without PowerShell ⇒ warn, with the line to change", bashOnly.status === "warn" && /^backend: /.test(bashOnly.detail) && /surfaces\[\]\.tools/.test(bashOnly.fix), JSON.stringify(bashOnly));
  check("…with both, with no shell at all, or on macOS and Linux ⇒ ok", withTools("Read, Bash, PowerShell", true).status === "ok" && withTools("Read, Grep", true).status === "ok" && withTools("Read, Bash", false).status === "ok");
  writeFileSync(join(d, ".claude", "agents", "backend.md"), "x");

  // the profile's commands run without a shell: what will be refused is said here, with the line to write
  const mdBefore = readFileSync(join(d, "PIPELINE.md"), "utf8");
  const commandsRow = async (lines) => {
    writeFileSync(join(d, "PIPELINE.md"), mdBefore.replace(/\nsurfaces:\n/, `\ncommands:\n${lines.map((l) => `  ${l}`).join("\n")}\nsurfaces:\n`));
    return by((await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true })).checks, "commands");
  };
  eq("commands: no command in the profile ⇒ ok", by(s.checks, "commands").status, "ok");
  let row = await commandsRow(['test: "npm test -- --silent 2>&1 | tail -40"', 'lint: "cd apps/api && npm run lint"']);
  eq("commands: words, &&, a pipe, 2>&1 ⇒ ok", row.status, "ok");
  const shellRow = () => commandsRow(['test: "npm test"', 'lint: "npm run lint; npm run typecheck"', 'build: "vite build > out.txt"']);
  if (process.platform !== "win32") {
    row = await shellRow();
    check("commands: the ones that need a shell, with bash here ⇒ ok, said as information with the line for Windows",
      row.status === "ok" && !row.fix && /^2 command\(s\) work here through bash, not on Windows: commands\.lint \(`;`\), commands\.build \(`>`\)/.test(row.detail) && /change {2}commands\.lint to `npm run lint && npm run typecheck`/.test(row.detail) && !/commands\.test/.test(row.detail), JSON.stringify(row));
  }
  const PATH = process.env.PATH; if (process.platform !== "win32") process.env.PATH = join(d, "no-such-folder"); // no bash
  row = await shellRow(); process.env.PATH = PATH;
  check("commands: …without bash (always, on Windows) ⇒ warn, each named with its reason",
    row.status === "warn" && /^2 command\(s\) need a shell/.test(row.detail) && /commands\.lint \(`;`\)/.test(row.detail) && /commands\.build \(`>`\)/.test(row.detail) && !/commands\.test/.test(row.detail), JSON.stringify(row));
  check("commands: …and the fix is the line to write, then cohorte sync", /commands\.lint to `npm run lint && npm run typecheck`/.test(row.fix), JSON.stringify(row));
  check("commands: …one with no mechanical rewrite says what to do", /commands\.build: .*out\.txt/.test(row.fix) && /cohorte sync$/.test(row.fix), JSON.stringify(row));
  const oldScan = `P=specs/reports/security-scan.patch; ~/.claude/cohorte/pipeline/scripts/feature-diff.sh --default main --patch > "$P" || exit 2; grep '^+' "$P" > "$P.added"; gitleaks stdin --redact --no-banner < "$P.added" && rm -f "$P" "$P.added"`;
  row = await commandsRow(["security:", `  - ${JSON.stringify(oldScan)}`]);
  check("commands: the old secret-scan recipe ⇒ warn: still run in this version, and the line that replaces it",
    row.status === "warn" && /commands\.security\[0\] is the old secret-scan recipe/.test(row.detail) && !/need a shell/.test(row.detail)
      && row.fix.includes("`node ~/.claude/cohorte/pipeline/scripts/secret-scan.cjs gitleaks --default main`"), JSON.stringify(row));
  // the pipeline's own scripts by their old names: they run here, for this version only, and never on Windows
  const at = "~/.claude/cohorte/pipeline/scripts";
  row = await commandsRow([`test: ${JSON.stringify(`CI=1 bash ${at}/preflight.sh r.txt x`)}`, "security:", `  - ${JSON.stringify(`bash ${at}/feature-diff.sh --default main --patch | gitleaks stdin --redact`)}`,
    `  - ${JSON.stringify(`bash "/Users/Jane Doe/.claude/cohorte/pipeline/scripts/feature-diff.sh" --default main`)}`]);
  check("commands: a pipeline .sh in the profile ⇒ warn, each named, with the node line",
    row.status === "warn" && /^commands\.test, commands\.security\[0\], commands\.security\[1\] call\(s\) the \.sh scripts/.test(row.detail)
      && row.fix.includes(`commands.test to \`CI=1 node ${at}/preflight.cjs r.txt x\``) && row.fix.includes(`commands.security[0] to \`node ${at}/feature-diff.cjs --default main --patch | gitleaks stdin --redact\``)
      && row.fix.includes("commands.security[1] to `node \"/Users/Jane Doe/.claude/cohorte/pipeline/scripts/feature-diff.cjs\" --default main`") && /cohorte sync$/.test(row.fix), JSON.stringify(row));
  row = await commandsRow([`test: ${JSON.stringify(`${at}/journal-count.sh; echo done`)}`]);
  check("commands: …one that needs a shell besides gets one line that settles both", row.status === "warn" && row.fix.includes(`commands.test to \`node ${at}/journal-count.cjs && echo done\``), JSON.stringify(row));
  row = await commandsRow(["security:", `  - ${JSON.stringify(oldScan.replace("--redact --no-banner", "--redact"))}`]);
  check("commands: …the documented recipe with a flag changed ⇒ secret-scan.cjs", row.status === "warn" && row.fix.includes(`\`node ${at}/secret-scan.cjs gitleaks --default main\``), JSON.stringify(row));
  eq("…its folder in quotes, with a space", require(join(root, "lib/project.js")).nodeForm(oldScan.replace(`${at}/feature-diff.sh`, '"/Users/Jane Doe/.claude/cohorte/pipeline/scripts/feature-diff.sh"')),
    'node "/Users/Jane Doe/.claude/cohorte/pipeline/scripts/secret-scan.cjs" gitleaks --default main');
  row = await commandsRow([`test: ${JSON.stringify(`node ${at}/feature-dif.cjs --default main`)}`]);
  check("commands: a pipeline script that does not exist ⇒ warn, named", row.status === "warn" && /commands\.test calls feature-dif\.cjs, which cohorte does not ship/.test(row.detail) && !!row.fix, JSON.stringify(row));
  row = await commandsRow([`test: ${JSON.stringify(`node ${at}/feature-diff.cjs --default main`)}`, 'lint: "bash scripts/preflight.sh"', 'build: "node tools/pipeline/scripts/build.cjs"']);
  eq("commands: the node form, and the project's own scripts ⇒ ok", row.status, "ok");
  {
    const { NODE_SCRIPTS } = require(join(root, "lib/project.js"));
    eq("the scripts lib/project.js names are the ones that ship", NODE_SCRIPTS.join(" "),
      readdirSync(join(root, "scripts")).filter((f) => f.endsWith(".cjs") && !f.startsWith("test-")).map((f) => f.slice(0, -4)).sort().join(" "));
  }
  writeFileSync(join(d, "PIPELINE.md"), mdBefore);

  // .claude/profile.json freshness: content decides, mtime only names the cause.
  const pjPath = join(d, ".claude", "profile.json");
  const mdPath = join(d, "PIPELINE.md");
  const pjStatus = async () => by((await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true })).checks, "profile-json");
  rmSync(pjPath, { force: true });
  let c = await pjStatus();
  check("profile.json missing ⇒ warn, fixed by cohorte sync", c.status === "warn" && /missing/.test(c.detail) && /sync/.test(c.fix), c.detail);
  writeFileSync(pjPath, profileJsonText(readFileSync(mdPath, "utf8")));
  c = await pjStatus();
  // Not a git repo here, so "committed" is unknown — never reported as a failure.
  eq("profile.json matching a fresh parse ⇒ ok", c.status, "ok");
  writeFileSync(pjPath, profileJsonText(readFileSync(mdPath, "utf8")).replace(/\n/g, "\r\n"));
  c = await pjStatus();
  eq("CRLF line endings (Windows autocrlf checkout) are not staleness ⇒ ok", c.status, "ok");
  const mdText = readFileSync(mdPath, "utf8");
  writeFileSync(mdPath, mdText + "\n## Conventions\n\nprose only\n");
  const past = new Date(Date.now() - 3600e3);
  utimesSync(pjPath, past, past);
  c = await pjStatus();
  eq("older than PIPELINE.md but identical content (prose edit, fresh clone) ⇒ still ok", c.status, "ok");
  writeFileSync(mdPath, mdText.replace("name: Proj", "name: Renamed"));
  utimesSync(pjPath, past, past);
  c = await pjStatus();
  check("machine block edited after the last sync ⇒ stale warn", c.status === "warn" && /stale/.test(c.detail), c.detail);
  writeFileSync(mdPath, mdText);
  writeFileSync(pjPath, JSON.stringify({ name: "hand-edited" }));
  c = await pjStatus();
  check("hand-edited profile.json (newer, different) ⇒ warn", c.status === "warn" && /differs/.test(c.detail), c.detail);
  writeFileSync(pjPath, profileJsonText(mdText));

  // Audit DOCTOR-CRASH-ON-SURFACES-SHAPE: a hand-edited block must be reported, never crash the whole doctor.
  const shaped = async (surfaces, gateLines = ["  deny: [\"x\"]"]) => {
    writeFileSync(mdPath, ["```yaml pipeline-profile", "name: Proj", ...surfaces, "gate:", ...gateLines, "```"].join("\n"));
    try { return await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true }); } catch (e) { return { threw: String(e && e.message) }; }
  };
  s = await shaped(["surfaces:", "  backend:", "    path: apps/api"]);
  check("`surfaces` as a map keyed by name ⇒ profile bad, saying what it must be — not a TypeError",
    !s.threw && by(s.checks, "profile").status === "bad" && /list of maps/.test(by(s.checks, "profile").detail), s.threw || by(s.checks, "profile").detail);
  eq("…and the --json profile carries no surface", s.threw ? null : s.profile.surfaces, []);
  s = await shaped(["surfaces:", "  -", "  - key: backend", "    agent: backend"]);
  check("an empty `-` item among the surfaces ⇒ profile bad, the real ones still read",
    !s.threw && by(s.checks, "profile").status === "bad" && s.profile.surfaces.length === 1 && by(s.checks, "agents").status !== "skip", s.threw || JSON.stringify(s.profile));
  s = await shaped(["surfaces: backend"]);
  check("`surfaces` as a word ⇒ profile bad", !s.threw && by(s.checks, "profile").status === "bad", s.threw);
  s = await shaped(["surfaces:", "  - key: backend", "    agent: backend"], ["  deny:", "    first: x"]);
  check("a gate list written as a map ⇒ reported as drift, not a TypeError",
    !s.threw && by(s.checks, "gate").status === "warn" && /deny/.test(by(s.checks, "gate").detail), s.threw || by(s.checks, "gate").detail);
  writeFileSync(mdPath, mdText);

  const bare = scratch();
  s = await state({ projectRoot: bare, globalDir: g, cliVersion: "9.9.9", offline: true });
  eq("no PIPELINE.md ⇒ profile bad", by(s.checks, "profile").status, "bad");
  eq("no PIPELINE.md ⇒ the profile.json check is skipped", by(s.checks, "profile-json").status, "skip");
  eq("not a cohorte project ⇒ the hook check is skipped, not failed", by(s.checks, "hooks").status, "skip");
  s = await state({ projectRoot: bare, globalDir: scratch(), cliVersion: "9.9.9", offline: true });
  eq("no core ⇒ core bad", by(s.checks, "core").status, "bad");
}

{
  // The git identity row. Unset, git signs commits <os user>@<hostname> (enzo@Mac.lan): the code host cannot
  // link them and the fix is a history rewrite — a founded project's first three commits went out that way.
  const { spawnSync } = require("node:child_process");
  const keys = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL", "EMAIL", "GIT_CONFIG_GLOBAL", "GIT_CONFIG_NOSYSTEM", "CI"];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  const g = scratch(); const d = scratch();
  writeFileSync(join(g, "empty.gitconfig"), "");
  process.env.GIT_CONFIG_GLOBAL = join(g, "empty.gitconfig"); process.env.GIT_CONFIG_NOSYSTEM = "1";
  try {
    const by = (s) => s.checks.find(c => c.id === "identity");
    let s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
    eq("not a git repo ⇒ the identity check is skipped", by(s).status, "skip");
    spawnSync("git", ["init", "-q", d]);
    s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
    check("no user.email ⇒ bad, with the exact repo-local fix",
      by(s).status === "bad" && /no user\.email/.test(by(s).detail)
        && /^git config user\.name ".+" && git config user\.email ".+"/.test(by(s).fix || ""), JSON.stringify(by(s)));
    process.env.CI = "true";
    s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
    check("in CI, no identity ⇒ skipped, not bad (COH-70)", by(s).status === "skip" && /CI/.test(by(s).detail), JSON.stringify(by(s)));
    process.env.CI = "false";
    s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
    check("CI=false ⇒ checked as usual", by(s).status === "bad", JSON.stringify(by(s)));
    delete process.env.CI;
    spawnSync("git", ["-C", d, "config", "user.name", "Enzo"]);
    spawnSync("git", ["-C", d, "config", "user.email", "enzo@Enzos-MBP.lan"]);
    s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
    check("a hostname email (.lan) ⇒ warn", by(s).status === "warn" && /local network/.test(by(s).detail), JSON.stringify(by(s)));
    spawnSync("git", ["-C", d, "config", "user.email", "enzo@devbox"]);
    s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
    check("no dot in the domain ⇒ warn", by(s).status === "warn" && /no dot/.test(by(s).detail), JSON.stringify(by(s)));
    spawnSync("git", ["-C", d, "config", "user.email", "1+enzo@users.noreply.github.com"]);
    s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
    check("a real address ⇒ ok, naming where it comes from",
      by(s).status === "ok" && /1\+enzo@users\.noreply\.github\.com/.test(by(s).detail) && /\.git\/config/.test(by(s).detail), JSON.stringify(by(s)));
  } finally {
    for (const k of keys) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  }
}

{
  // Audit PKG-DOCTOR-CI-SCRIPT: the fix shown for a Claude Code newer than the checked one named a script the npm
  // package does not ship.
  const { checkClaude } = require(join(root, "lib/doctor.js"));
  const saved = process.env.COHORTE_CLAUDE_BIN;
  process.env.COHORTE_CLAUDE_BIN = standIn(scratch(), "claude", "console.log('99.0.0 (Claude Code)');");
  try {
    const installed = checkClaude(scratch());          // an npm install: no scripts/ci next to lib/
    check("a newer Claude Code, from the npm package ⇒ warn whose fix names no script the package lacks",
      installed.status === "warn" && !/claude-contract/.test(installed.fix) && /cohorte update/.test(installed.fix), JSON.stringify(installed));
    const checkout = checkClaude(root);
    const named = (checkout.fix.match(/node (\S+claude-contract\.mjs)/) || [])[1];
    check("…from a checkout ⇒ the contract script, by a path that exists", !!named && existsSync(named), checkout.fix);
  } finally { if (saved === undefined) delete process.env.COHORTE_CLAUDE_BIN; else process.env.COHORTE_CLAUDE_BIN = saved; }
}

{
  // Audit trust-worktree-store-rewrite: trusting a worktree rewrites Claude Code's user store (~/.claude.json).
  const { chmodSync, statSync, lstatSync, symlinkSync, readdirSync } = require("node:fs");
  const { trustWorktree } = require(join(root, "lib/doctor.js"));
  const main = scratch(); const wt = scratch(); const wt2 = scratch();
  const store = join(isolatedHome, ".claude.json");
  writeFileSync(store, JSON.stringify({ oauthAccount: { id: "kept" }, projects: { [main]: { hasTrustDialogAccepted: true, allowedTools: ["x"] } } }));
  const WIN = process.platform === "win32"; const mode = (f) => (WIN ? 0o600 : statSync(f).mode & 0o777); // no POSIX modes there
  chmodSync(store, 0o600);
  const umask = process.umask(0o022);
  try {
    eq("a worktree of a trusted checkout is trusted", trustWorktree(wt, main, join(isolatedHome, ".claude")), true);
    let after = JSON.parse(readFileSync(store, "utf8"));
    check("…every other key of the store kept", after.oauthAccount.id === "kept" && after.projects[main].allowedTools[0] === "x"
      && Object.values(after.projects).filter(n => n.hasTrustDialogAccepted).length === (WIN ? 3 : 2), JSON.stringify(after));
    if (WIN) check("…under both spellings of its path (Claude Code reads one or the other)", after.projects[wt]?.hasTrustDialogAccepted && after.projects[wt.replace(/\\/g, "/")]?.hasTrustDialogAccepted, JSON.stringify(after));
    eq("…the store keeps its permissions (0600), whatever the umask", mode(store).toString(8), "600");
    eq("…and no temporary file is left next to it", readdirSync(isolatedHome).filter(f => f.endsWith(".tmp")), []);
    // a dotfiles manager: ~/.claude.json is a link to the real file
    if (WIN) console.log("  - a store that is a symlink: skipped on Windows (creating one needs a right a person's account does not have)");
    else {
    const real = join(scratch(), "claude.json");
    writeFileSync(real, readFileSync(store)); chmodSync(real, 0o600);
    rmSync(store); symlinkSync(real, store);
    eq("a store that is a symlink: the worktree is trusted", trustWorktree(wt2, main, join(isolatedHome, ".claude")), true);
    check("…through the link, which stays a link", lstatSync(store).isSymbolicLink()
      && Object.keys(JSON.parse(readFileSync(real, "utf8")).projects).length === 3 && (statSync(real).mode & 0o777) === 0o600);
    }
    rmSync(store);
  } finally { process.umask(umask); }
}

// ── versions.js ──────────────────────────────────────────────────────────────
console.log("versions.js — the npm lookup");
{
  // Audit NPM-VIEW-WRONG-PACKAGE: where the direct fetch fails but npm works (a proxy), the fallback asked npm for
  // `cohorte` — the package's name up to 4.3.0 — and doctor reported 4.3.0 as the latest, for ever.
  const bin = scratch();
  const log = join(bin, "npm.args");
  standIn(bin, "npm", `const a = process.argv.slice(2); require("fs").appendFileSync(${JSON.stringify(log)}, a.join(" ") + "\\n"); console.log(a[1] === "@plica/cohorte" ? "9.9.9" : "4.3.0");`);
  const saved = { path: process.env.PATH, fetch: globalThis.fetch, off: process.env.COHORTE_NO_VERSION_CHECK };
  const asked = [];
  process.env.PATH = `${bin}${delimiter}${saved.path}`;
  delete process.env.COHORTE_NO_VERSION_CHECK;
  globalThis.fetch = async (url) => { asked.push(String(url)); throw new Error("blocked by the proxy"); };
  try {
    const file = require.resolve(join(root, "lib/versions.js"));
    delete require.cache[file];                       // its cache of the last answer is module state
    const latest = await require(file).latestNpm();
    delete require.cache[file];
    eq("the fetch asks the registry for @plica/cohorte", asked, ["https://registry.npmjs.org/@plica/cohorte/latest"]);
    eq("the `npm view` fallback asks for the same package", readFileSync(log, "utf8").trim(), "view @plica/cohorte version");
    eq("…and its answer is the latest version", latest, "9.9.9");
  } finally {
    process.env.PATH = saved.path; globalThis.fetch = saved.fetch;
    if (saved.off !== undefined) process.env.COHORTE_NO_VERSION_CHECK = saved.off;
  }
}

// ── the design server (lib/project.js sync + the doctor's Design row) ───────────────────────────
// A real project had `design.provider: figma`, a .mcp.json holding only serena, and a frontend agent rendered with
// the claude.ai connector's tool names (`mcp__claude_ai_Figma__…`). Every run of the engine is --strict-mcp-config
// on that .mcp.json: the build ran 13 minutes without the frames and said so at the end. Nothing had warned.
console.log("design — the server the stages read designs through");
{
  const { sync, designServer, isToolOf } = require(join(root, "lib/project.js"));
  const by = (checks, id) => checks.find(c => c.id === id);
  const g = scratch();
  const mkProject = ({ provider = "figma", tools = "[Read, mcp__serena, mcp__claude_ai_Figma__get_design_context, mcp__claude_ai_Figma__get_screenshot]", extra = [] } = {}) => {
    const d = scratch();
    writeFileSync(join(d, "PIPELINE.md"), [
      "```yaml pipeline-profile", "name: Proj", "surfaces:",
      "  - key: frontend", "    path: src", "    agent: frontend", `    tools: ${tools}`, "    uses_design: true",
      "  - key: core", "    path: core", "    agent: core", "    tools: [Read]", "    uses_design: false",
      "design:", "  enabled: true", `  provider: ${provider}`, ...extra, "```",
    ].join("\n"));
    write(join(d, ".claude", "agents", "frontend.md"), `---\nname: frontend\ntools: ${tools.replace(/^\[|\]$/g, "")}\nmodel: sonnet\n---\nbody\n`);
    write(join(d, ".claude", "agents", "core.md"), "---\nname: core\ntools: Read\n---\nbody\n");
    writeFileSync(join(d, ".mcp.json"), JSON.stringify({ mcpServers: { serena: { type: "stdio", command: "serena" } } }, null, 2) + "\n");
    return d;
  };
  const design = async (d, offline = true) => by((await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline })).checks, "design");
  const mcpOf = (d) => JSON.parse(readFileSync(join(d, ".mcp.json"), "utf8")).mcpServers;
  const allowOf = (d) => JSON.parse(readFileSync(join(d, ".claude", "settings.json"), "utf8")).permissions.allow;

  eq("design off ⇒ no server", designServer({ design: { enabled: false, provider: "figma" } }), null);
  eq("figma ⇒ the `figma` entry by default", designServer({ design: { enabled: true, provider: "figma" } }).name, "figma");
  eq("…or the one the profile names", designServer({ design: { enabled: true, provider: "figma", mcp_server: "figma-remote" } }).tools[0], "mcp__figma-remote__whoami");
  eq("claude-design has no server cohorte knows", designServer({ design: { enabled: true, provider: "claude-design" } }).name, null);
  check("a tool is its server's by the whole name, the wildcard or one tool — never by a prefix of the name",
    isToolOf("mcp__figma", "figma") && isToolOf("mcp__figma__*", "figma") && isToolOf("mcp__figma__get_metadata", "figma")
      && !isToolOf("mcp__figma2__x", "figma") && !isToolOf("mcp__claude_ai_Figma__get_metadata", "figma"));

  // 1. the state that shipped: the doctor now says it, with the command
  let d = mkProject();
  let c = await design(d);
  check("figma enabled, no `figma` server in .mcp.json ⇒ bad, before any build", c.status === "bad" && /no "figma" server in \.mcp\.json/.test(c.detail), `${c.status} — ${c.detail}`);
  check("…its fix is the command that writes the entry, then the sign-in", /cohorte sync/.test(c.fix) && /claude mcp login figma/.test(c.fix), c.fix);

  // 2. sync migrates the project: the entry, the read tools allowed, what is left to do said
  let r = sync(d);
  eq("sync adds the figma server to .mcp.json, the project's other servers kept", Object.keys(mcpOf(d)), ["serena", "figma"]);
  eq("…as the remote server, over http", mcpOf(d).figma, { type: "http", url: "https://mcp.figma.com/mcp" });
  check("…and allows its read tools — no stage stops on a prompt to open a frame", allowOf(d).includes("mcp__figma__get_design_context") && allowOf(d).includes("mcp__figma__get_screenshot"));
  check("…and no write tool of the design file (design-to-code only)", !allowOf(d).some(a => /^mcp__figma(__use_figma|__\*)?$/.test(a)), allowOf(d).filter(a => /figma/.test(a)).join(" "));
  check("sync says to sign in once", r.notes.some(n => /claude mcp login figma/.test(n)), r.notes.join(" | "));
  check("sync says which surface still lists the connector's tools", r.notes.some(n => /surface frontend/.test(n) && /mcp__claude_ai_Figma__/.test(n)), r.notes.join(" | "));
  const before = readFileSync(join(d, ".mcp.json"), "utf8");
  r = sync(d);
  check("a second sync changes nothing in .mcp.json and does not repeat the sign-in note", readFileSync(join(d, ".mcp.json"), "utf8") === before && !r.changes.some(x => /mcp\.json/.test(x)) && !r.notes.some(n => /login/.test(n)), JSON.stringify(r));

  // 3. the agents still carry the connector's names: the doctor names the surface and the exact tools
  c = await design(d);
  check("entry present, the design agent still on mcp__claude_ai_Figma__… ⇒ bad", c.status === "bad" && /surface frontend/.test(c.detail) && /mcp__claude_ai_Figma__/.test(c.detail), `${c.status} — ${c.detail}`);
  check("…its fix gives the tool names to write", /mcp__figma__get_design_context/.test(c.fix) && /\/cohorte-update/.test(c.fix), c.fix);
  // PIPELINE.md fixed, the rendered agent not re-rendered: still bad, on the agent file
  const fixTools = (f) => writeFileSync(f, readFileSync(f, "utf8").replaceAll("mcp__claude_ai_Figma__", "mcp__figma__"));
  fixTools(join(d, "PIPELINE.md"));
  c = await design(d);
  check("PIPELINE.md fixed but the agent file not re-rendered ⇒ still bad, naming the file", c.status === "bad" && /\.claude\/agents\/frontend\.md/.test(c.detail), c.detail);
  fixTools(join(d, ".claude", "agents", "frontend.md"));
  c = await design(d);
  check("entry + agents on the server's tools ⇒ ok, the sign-in said not checked offline", c.status === "ok" && /server "figma"/.test(c.detail) && /sign-in not checked/.test(c.detail), `${c.status} — ${c.detail}`);
  eq("a whole-server tool (`mcp__figma`) counts as the server's tools", (await design(mkSynced("[Read, mcp__figma]"))).status, "ok");
  function mkSynced(tools) { const p = mkProject({ tools }); sync(p); return p; }

  // 4. the sign-in, asked to Claude Code itself (`claude mcp get`) when the doctor is online
  {
    const bin = scratch();
    const fake = (status) => standIn(bin, `claude-${status.length}`, `const a = process.argv.slice(2);
if (a[0] === "--version") { console.log("2.1.357 (Claude Code)"); process.exit(0); }
if (a.slice(0, 3).join(" ") !== "mcp get figma") process.exit(3);
console.log(${JSON.stringify(`figma:
  Scope: Project config
  Status: ${status}`)});`);
    const saved = process.env.COHORTE_CLAUDE_BIN;
    try {
      process.env.COHORTE_CLAUDE_BIN = fake("! Needs authentication");
      c = await design(d, false);
      check("the server is not signed in ⇒ bad, with the login command", c.status === "bad" && /not signed in/.test(c.detail) && /claude mcp login figma/.test(c.fix), `${c.status} — ${c.detail}`);
      process.env.COHORTE_CLAUDE_BIN = fake("✔ Connected");
      c = await design(d, false);
      check("…naming the Claude profile it asked: a sign-in belongs to one", /signed in for the Claude profile ~[\\/]\.claude(?![\w-])/.test(c.detail) || !!process.env.CLAUDE_CONFIG_DIR, c.detail);
      const cfg = process.env.CLAUDE_CONFIG_DIR;
      try {
        process.env.CLAUDE_CONFIG_DIR = join(isolatedHome, ".claude-other");
        check("…CLAUDE_CONFIG_DIR's when it is set", /signed in for the Claude profile ~[\\/]\.claude-other/.test((await design(d, false)).detail));
        process.env.COHORTE_CLAUDE_BIN = fake("! Needs authentication");
        c = await design(d, false);
        check("…and the sign-in command says which one it is for", /not signed in for the Claude profile ~[\\/]\.claude-other/.test(c.detail) && /CLAUDE_CONFIG_DIR=~[\\/]\.claude-other/.test(c.fix), `${c.detail} — ${c.fix}`);
      } finally { if (cfg === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = cfg; }
      process.env.COHORTE_CLAUDE_BIN = fake("✔ Connected");
      c = await design(d, false);
      check("signed in ⇒ ok, and it says so", c.status === "ok" && /signed in/.test(c.detail) && !/not checked/.test(c.detail), c.detail);
      process.env.COHORTE_CLAUDE_BIN = fake("⏸ Pending approval (run `claude` here and approve when asked)");
      c = await design(d, false);
      check("pending approval ⇒ ok, the sign-in said not checked — never a false green", c.status === "ok" && /sign-in not checked/.test(c.detail), c.detail);
    } finally { if (saved === undefined) delete process.env.COHORTE_CLAUDE_BIN; else process.env.COHORTE_CLAUDE_BIN = saved; }
  }

  // 5. the server under another name
  d = mkProject({ tools: "[Read, mcp__figma__get_metadata]" });
  writeFileSync(join(d, ".mcp.json"), JSON.stringify({ mcpServers: { "figma-remote": { type: "http", url: "https://mcp.figma.com/mcp" } } }));
  r = sync(d);
  check("the figma server already in .mcp.json under another name: sync adds no second entry and says what to set", Object.keys(mcpOf(d)).join() === "figma-remote" && r.notes.some(n => /design\.mcp_server: figma-remote/.test(n)), r.notes.join(" | "));
  c = await design(d);
  check("…and the doctor is bad with the same line", c.status === "bad" && /design\.mcp_server: figma-remote/.test(c.fix), c.fix);
  d = mkProject({ tools: "[Read, mcp__figma-remote__get_metadata]", extra: ["  mcp_server: figma-remote"] });
  writeFileSync(join(d, ".mcp.json"), JSON.stringify({ mcpServers: { "figma-remote": { type: "http", url: "https://mcp.figma.com/mcp" } } }));
  sync(d);
  check("design.mcp_server names it ⇒ its tools are allowed and the row is ok", allowOf(d).includes("mcp__figma-remote__get_metadata") && (await design(d)).status === "ok");

  // 6. claude-design: `DesignSync` is no tool a headless run has — said, not assumed fine
  d = mkProject({ provider: "claude-design", tools: "[Read, DesignSync]" });
  r = sync(d);
  eq("claude-design: sync writes no server it does not know", Object.keys(mcpOf(d)), ["serena"]);
  c = await design(d);
  check("claude-design with no design.mcp_server ⇒ warn: no stage can open a design file", c.status === "warn" && /DesignSync/.test(c.detail) && /design\.mcp_server/.test(c.fix), `${c.status} — ${c.detail}`);

  // 7. what must not change
  d = mkProject(); writeFileSync(join(d, ".mcp.json"), "{ not json");
  let threw = ""; try { sync(d); } catch (e) { threw = e.message; }
  check("a .mcp.json that does not parse is never rewritten: sync stops and says so", /not valid JSON/.test(threw) && readFileSync(join(d, ".mcp.json"), "utf8") === "{ not json" && !existsSync(join(d, ".claude", "settings.json")), threw);
  d = scratch(); writeFileSync(join(d, "PIPELINE.md"), "```yaml pipeline-profile\nname: P\ndesign:\n  enabled: false\n  provider: figma\n```\n"); writeFileSync(join(d, ".mcp.json"), "{ not json");
  r = sync(d);
  check("design off ⇒ .mcp.json is not even read", readFileSync(join(d, ".mcp.json"), "utf8") === "{ not json" && (await design(d)).status === "skip");
}

// ── self.js ──────────────────────────────────────────────────────────────────
console.log("self.js — the installed package changed under a process that stays");
{
  const { watch, version } = require(join(root, "lib/self.js"));
  const d = scratch();
  // two writes of the same size inside one tick of the file clock leave the same size and times: Windows runners do that
  const tickOver = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
  const pkg = (v) => { tickOver(); write(join(d, "package.json"), JSON.stringify({ name: "x", version: v })); };
  pkg("1.0.0"); write(join(d, "bin", "cli.js"), "// cli\n"); write(join(d, "lib", "a.js"), "// a\n"); write(join(d, "engine", "dist", "src", "engine.js"), "// engine\n");
  let ahead = 0; // the clock, moved by hand: what was just written is "at rest" once it is ahead of the settle time
  const w = watch({ root: d, pollMs: 0, settleMs: 60000, now: () => Date.now() + ahead });
  check("nothing changed ⇒ null", w.changed() === null);
  check("the version on disk is read from disk", version(d) === "1.0.0");
  pkg("1.0.0"); write(join(d, "lib", "a.js"), "// a\n"); ahead = 120000;
  check("reinstalled with the same code (other inodes, other times) ⇒ null: nothing to hand over to", w.changed() === null);
  ahead = 0; pkg("1.1.0");
  check("a change still being written (not at rest yet) is not acted on", w.changed() === null);
  ahead = 120000;
  const up = w.changed();
  check("at rest: the change is reported, with the version on disk", up && up.version === "1.1.0", JSON.stringify(up));
  pkg("1.0.0"); ahead = 120000;
  check("back to the code that was loaded ⇒ null", w.changed() === null);
  write(join(d, "bin", "cli.js"), "// cli, rebuilt\n"); ahead = 120000;
  const same = w.changed();
  check("the same version with other code (a local tarball, a rebuilt checkout) is a change too", same && same.version === "1.0.0", JSON.stringify(same));
  w.skip(same);
  check("a change that could not be handed to is not reported again…", w.changed() === null);
  write(join(d, "bin", "cli.js"), "// cli, rebuilt again\n"); ahead = 120000;
  check("…until the files change again", w.changed()?.version === "1.0.0");
  writeFileSync(join(d, "package.json"), "{ half"); ahead = 120000;
  check("a package.json that does not parse (an install in progress) ⇒ null", w.changed() === null);
  pkg("2.0.0"); rmSync(join(d, "engine", "dist", "src", "engine.js")); ahead = 120000;
  check("an entry point missing ⇒ null", w.changed() === null);
  write(join(d, "engine", "dist", "src", "engine.js"), "// engine 2\n"); ahead = 120000;
  check("whole again ⇒ reported", w.changed()?.version === "2.0.0");
  const slow = watch({ root: d, pollMs: 60000, settleMs: 0 });
  slow.changed(); pkg("3.0.0");
  check("it looks at most every pollMs: a tick in between costs nothing and says nothing new", slow.changed() === null);
}

// ── a stopped stage's question, asked before the CP2 it opened (bin/flow.js asker) ──────────────────────────────
{
  const { asker } = require(join(root, "bin/flow.js"));
  const asked = async (typed, { options = ["Dialog", "Page"], cause } = {}) => {
    const taught = []; const said = []; const lines = [...typed];
    const f = { id: "x", checkpoint: { kind: "cp2", reason: "r", openedAt: "t", cause }, questions: [{ requestId: "q1", stage: "fix", questions: [{ question: "Which?", options: options.map((label) => ({ label })) }] }] };
    const flow = { features: { get: () => f }, answerKept: (_p, _i, _r, answers) => { taught.push(answers); f.questions = []; } };
    const out = { prompt: (t) => said.push(t), line: (t) => said.push(t) };
    const got = await asker({ next: async () => (lines.length ? lines.shift() : null) }, out, true, flow, { id: "p" }).checkpoint(f);
    return { got, taught, said: said.join("\n") };
  };
  for (const w of ["abandon", "reframe", "correct", "continue", "Abandon "]) {
    const r = await asked([w, ""]);
    check(`"${w}" typed at the question is the checkpoint's action, taken on Enter, taught to nobody`, r.got?.action === w.trim().toLowerCase() && !r.taught.length, JSON.stringify(r));
  }
  const other = await asked(["abandon", "correct use the page"]);
  check("…or another action instead", other.got?.action === "correct" && other.got.text === "use the page" && !other.taught.length, JSON.stringify(other));
  const defer = await asked(["defer", "", "continue"]);
  check("one this checkpoint does not take is said, and nothing is taken for it", /defer is not offered here/.test(defer.said) && defer.got?.action === "continue" && !defer.taught.length, JSON.stringify(defer));
  check("…where it is offered, it is taken", (await asked(["defer", ""], { cause: "not-converging" })).got?.action === "defer");
  const later = await asked(["later", "continue"]);
  check("later leaves the question open", later.got?.action === "continue" && !later.taught.length && /left open/.test(later.said), JSON.stringify(later));
  const own = await asked(["later", "continue"], { options: ["Now", "Later"] });
  check("a word the question itself offers is its answer; so is a sentence that starts with one", own.taught[0]?.["Which?"] === "later"
    && (await asked(["abandon the dialog, use a page", "continue"])).taught[0]?.["Which?"] === "abandon the dialog, use a page", JSON.stringify(own));
}

// ── the PowerShell tool: the rules sync and the engine add on Windows ────────────────────────────
console.log("powershell — the permission rules for the only shell tool Windows has without Git Bash");
{
  const { powershellRules } = require(join(root, "lib/project.js"));
  const oldHook = { matcher: "Bash|Task|Agent", hooks: [{ type: "command", command: 'python3 "$CLAUDE_PROJECT_DIR/.claude/hooks/cohorte-gate.py"', onFailure: "block" }] }; // as 1.13 and before wrote it
  const newHook = { matcher: require("../lib/project.js").GATE_MATCHER, hooks: [{ type: "command", command: "node", args: ["${CLAUDE_PROJECT_DIR}/.claude/hooks/cohorte-gate.cjs"], onFailure: "block" }] };
  const mk = ({ hook = newHook, allow = [], deny = [], localDeny = [], userDeny = [], cfgName = ".claude" } = {}) => {
    const d = scratch();
    const core = join(scratch(), cfgName, "cohorte");
    write(join(core, "pipeline", "scripts", "preflight.cjs"), "");
    write(join(core, "..", "settings.json"), JSON.stringify({ permissions: { deny: userDeny } }));
    write(join(d, ".claude", "settings.json"), JSON.stringify({ permissions: { allow, deny }, hooks: { PreToolUse: [hook] } }));
    write(join(d, ".claude", "settings.local.json"), JSON.stringify({ permissions: { deny: localDeny } }));
    writeFileSync(join(d, "PIPELINE.md"), ["```yaml pipeline-profile", "name: P", "surfaces:", "  - key: api", "    path: api", "    agent: api", "    test_cmd: pnpm -r test --silent",
      "commands:", "  lint: eslint .", "```"].join("\n"));
    return { d, core, slash: core.split("\\").join("/") };
  };
  const of = (o, win = true) => { const p = mk(o); const r = powershellRules(p.d, p.core, win); return { ...p, ...r, rules: r.allow }; };
  eq("none off Windows: a macOS or Linux team carries nothing", of({}, false).rules, []);
  let p = of({ allow: ["Bash(pnpm -r test:*)", "Bash(eslint .)", "Bash(rm:*)", "Bash(docker compose up:*)", "Read(x)"] });
  const at = `${p.slash}/pipeline/scripts/preflight.cjs`;
  const backslashed = at.split("/").join("\\");
  for (const form of [at, `"${at}"`, backslashed, `"${backslashed}"`]) check(`a script is allowed as ${form.replace(p.slash, "…")}`, p.rules.includes(`PowerShell(node ${form}:*)`), JSON.stringify(p.rules));
  check("…and <sync>", p.rules.includes(`PowerShell(node "${p.slash}/lib/project.js" sync:*)`));
  check("the project's own commands are allowed as their Bash rules are, and nothing else of its list is", ["PowerShell(pnpm -r test:*)", "PowerShell(eslint .)"].every((r) => p.rules.includes(r))
    && !p.rules.some((r) => /^PowerShell\((rm|docker)\b/.test(r)), JSON.stringify(p.rules));
  check("no rule for the whole tool, none with a variable or `~`", !p.rules.some((r) => !/^PowerShell\(.+\)$/.test(r) || /[$]|\(node "?~/.test(r)));
  p = of({ cfgName: "Jane Doe" });
  check("a path PowerShell would split is allowed in quotes only", p.rules.filter((r) => r.includes("Jane Doe")).length === 4 && p.rules.filter((r) => r.includes("Jane Doe")).every((r) => r.startsWith('PowerShell(node "')), JSON.stringify(p.rules));
  eq("none while the gate does not see the tool: the rule would be looser than its Bash twin", of({ hook: oldHook }).rules, []);
  const bashDeny = "Bash(git push --force:*)"; const twin = "PowerShell(git push --force:*)";
  for (const key of ["deny", "localDeny", "userDeny"]) eq(`a Bash command denied (${key}) is denied to PowerShell too`, of({ [key]: [bashDeny] }).deny, [twin]);
  eq("…once, and what has nothing to do with Bash is left out", of({ deny: [bashDeny, twin, "Read(.env)", "BashOutput"], userDeny: [bashDeny] }).deny, [twin]);
  eq("…the whole tool as well", of({ deny: ["Bash"] }).deny, ["PowerShell"]);
  eq("…nothing of it off Windows, nor while the gate does not see the tool", [of({ deny: [bashDeny] }, false).deny, of({ deny: [bashDeny], hook: oldHook }).deny], [[], []]);
}

console.log("render — the paths a prompt gives, for the shell that will read them");
{
  const R = require(join(root, "lib/render.js"));
  const at = (dir, win) => { const L = R.layout(join(isolatedHome, ...dir), { win }); const full = L.core.split("\\").join("/"); return { L, full, text: R.renderCommand("---\nmodel: sonnet\n---\nbody\n", L) }; };
  const mac = at([".claude"], false);
  check("off Windows: `~` for a path, `$HOME` between quotes", mac.text.includes("`<core>` = `~/.claude/cohorte`") && mac.text.includes('`node "$HOME/.claude/cohorte/lib/project.js" sync .`') && R.corePath(mac.L) === "~/.claude/cohorte");
  const win = at([".claude"], true);
  check("on Windows: in full, everywhere", win.text.includes(`\`<core>\` = \`${win.full}\``) && win.text.includes(`\`node "${win.full}/lib/project.js" sync .\``) && !/`[^`]*(\$HOME|~\/)[^`]*`/.test(win.text) && R.corePath(win.L) === win.full, win.text);
  check("…between quotes when the folder has a space, and it is said", at(["Jane Doe", ".claude"], true).text.includes("Write it out in full and between double quotes in every command") && !win.text.includes("double quotes"));
  check("a folder `~` cannot hold unquoted is given in full to the workflows", R.corePath(at(["Jane Doe", ".claude"], false).L) === at(["Jane Doe", ".claude"], false).full);
  check("a surface agent is committed with its project: no path of this machine, on Windows either", (() => { const t = R.renderAgent("---\nname: x\n---\nbody\n", win.L, { shared: true }); return !t.includes(win.full) && /in PowerShell, with your home folder/.test(t); })());
}

for (const d of tmps) { try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
console.log("");
if (failures) { console.error(`test-lib: ${failures} failure(s)`); process.exit(1); }
console.log("test-lib: OK");
