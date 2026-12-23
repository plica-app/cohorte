#!/usr/bin/env node
// Tests for the shared readers in lib/.
//
// These are shipped runtime code behind `cohorte doctor` and `cohorte specs`
// (and the Francois panels that call them): a hand-rolled YAML parser every
// check derives from, and the JS port of /cohorte-check.
//
//   node scripts/test-lib.mjs

import { createRequire } from "node:module";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL("..", import.meta.url));
const { parse, parseProfileBlock, profileJsonText } = require(join(root, "lib/yaml.js"));
const { state, scanSpecs } = require(join(root, "lib/doctor.js"));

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
  eq("…surface tools survive as an array", p.surfaces[0].tools.length, 7);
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
  writeFileSync(join(d, ".mcp.json"), JSON.stringify({ mcpServers: { serena: {} } }));
  const hook = { type: "command", command: 'python3 "$CLAUDE_PROJECT_DIR/.claude/hooks/cohorte-gate.py"' };
  const wired = { hooks: { PreToolUse: [
    { matcher: "Bash|Task|Agent", hooks: [hook] }, { matcher: "Write|Edit|MultiEdit|NotebookEdit", hooks: [hook] },
  ] } };
  writeFileSync(join(d, ".claude", "settings.json"), JSON.stringify(wired));

  const by = (checks, id) => checks.find(c => c.id === id);
  let s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  eq("core in <globalDir>/cohorte ⇒ ok", by(s.checks, "core").status, "ok");
  eq("profile parses ⇒ ok", by(s.checks, "profile").status, "ok");
  eq("surface agent present ⇒ ok", by(s.checks, "agents").status, "ok");
  eq("gate mirrors the profile ⇒ ok", by(s.checks, "gate").status, "ok");
  // Not a git repo here, so "committed" is unknown — never reported as a failure.
  eq("project gate registered for Bash|Task|Agent + Write|Edit ⇒ ok", by(s.checks, "hooks").status, "ok");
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
  setHooks([{ matcher: "Bash|Task|Agent", hooks: [hook] }, { matcher: "Bash", hooks: [hook] },
    { matcher: "Write|Edit|MultiEdit|NotebookEdit", hooks: [hook] }]);
  s = await state({ projectRoot: d, globalDir: g, cliVersion: "9.9.9", offline: true });
  check("a duplicate Bash registration is flagged (it double-prompts)",
    by(s.checks, "hooks").status === "warn" && /2×/.test(by(s.checks, "hooks").detail), by(s.checks, "hooks").detail);
  writeFileSync(join(d, ".claude", "settings.json"), JSON.stringify(wired));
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

if (process.platform !== "win32") {
  // Audit PKG-DOCTOR-CI-SCRIPT: the fix shown for a Claude Code newer than the checked one named a script the npm
  // package does not ship.
  const { chmodSync, existsSync } = require("node:fs");
  const { checkClaude } = require(join(root, "lib/doctor.js"));
  const bin = scratch();
  writeFileSync(join(bin, "claude"), "#!/bin/sh\necho '99.0.0 (Claude Code)'\n");
  chmodSync(join(bin, "claude"), 0o755);
  const saved = process.env.COHORTE_CLAUDE_BIN;
  process.env.COHORTE_CLAUDE_BIN = join(bin, "claude");
  try {
    const installed = checkClaude(scratch());          // an npm install: no scripts/ci next to lib/
    check("a newer Claude Code, from the npm package ⇒ warn whose fix names no script the package lacks",
      installed.status === "warn" && !/claude-contract/.test(installed.fix) && /cohorte update/.test(installed.fix), JSON.stringify(installed));
    const checkout = checkClaude(root);
    const named = (checkout.fix.match(/node (\S+claude-contract\.mjs)/) || [])[1];
    check("…from a checkout ⇒ the contract script, by a path that exists", !!named && existsSync(named), checkout.fix);
  } finally { if (saved === undefined) delete process.env.COHORTE_CLAUDE_BIN; else process.env.COHORTE_CLAUDE_BIN = saved; }
}

if (process.platform !== "win32") {
  // Audit trust-worktree-store-rewrite: trusting a worktree rewrites Claude Code's user store (~/.claude.json).
  const { chmodSync, statSync, lstatSync, symlinkSync, readdirSync } = require("node:fs");
  const { trustWorktree } = require(join(root, "lib/doctor.js"));
  const main = scratch(); const wt = scratch(); const wt2 = scratch();
  const store = join(isolatedHome, ".claude.json");
  writeFileSync(store, JSON.stringify({ oauthAccount: { id: "kept" }, projects: { [main]: { hasTrustDialogAccepted: true, allowedTools: ["x"] } } }));
  chmodSync(store, 0o600);
  const umask = process.umask(0o022);
  try {
    eq("a worktree of a trusted checkout is trusted", trustWorktree(wt, main, join(isolatedHome, ".claude")), true);
    let after = JSON.parse(readFileSync(store, "utf8"));
    check("…every other key of the store kept", after.oauthAccount.id === "kept" && after.projects[main].allowedTools[0] === "x"
      && Object.values(after.projects).filter(n => n.hasTrustDialogAccepted).length === 2, JSON.stringify(after));
    eq("…the store keeps its permissions (0600), whatever the umask", (statSync(store).mode & 0o777).toString(8), "600");
    eq("…and no temporary file is left next to it", readdirSync(isolatedHome).filter(f => f.endsWith(".tmp")), []);
    // a dotfiles manager: ~/.claude.json is a link to the real file
    const real = join(scratch(), "claude.json");
    writeFileSync(real, readFileSync(store)); chmodSync(real, 0o600);
    rmSync(store); symlinkSync(real, store);
    eq("a store that is a symlink: the worktree is trusted", trustWorktree(wt2, main, join(isolatedHome, ".claude")), true);
    check("…through the link, which stays a link", lstatSync(store).isSymbolicLink()
      && Object.keys(JSON.parse(readFileSync(real, "utf8")).projects).length === 3 && (statSync(real).mode & 0o777) === 0o600);
    rmSync(store);
  } finally { process.umask(umask); }
}

// ── versions.js ──────────────────────────────────────────────────────────────
console.log("versions.js — the npm lookup");
if (process.platform === "win32") console.log("  · skipped on Windows (the stand-in npm is a shell script)");
else {
  // Audit NPM-VIEW-WRONG-PACKAGE: where the direct fetch fails but npm works (a proxy), the fallback asked npm for
  // `cohorte` — the package's name up to 4.3.0 — and doctor reported 4.3.0 as the latest, for ever.
  const { chmodSync } = require("node:fs");
  const bin = scratch();
  const log = join(bin, "npm.args");
  writeFileSync(join(bin, "npm"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n[ "$2" = "@plica/cohorte" ] && echo 9.9.9 || echo 4.3.0\n`);
  chmodSync(join(bin, "npm"), 0o755);
  const saved = { path: process.env.PATH, fetch: globalThis.fetch, off: process.env.COHORTE_NO_VERSION_CHECK };
  const asked = [];
  process.env.PATH = `${bin}:${saved.path}`;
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

for (const d of tmps) { try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
console.log("");
if (failures) { console.error(`test-lib: ${failures} failure(s)`); process.exit(1); }
console.log("test-lib: OK");
