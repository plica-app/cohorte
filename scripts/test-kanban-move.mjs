#!/usr/bin/env node
// Behavioural tests for scripts/kanban-move.cjs — the board mirror's only writer, the Node port of kanban-move.sh.
//
// Every case of test-kanban.mjs (which runs the .sh), here on the port and on every OS; then what the port fixes
// (a board key with a space or quotes, a symlinked board, a twice-named column), what Windows changes (CRLF, a
// BOM, a path with spaces and accents, the lock without flock/python/kill -0); then the two side by side while
// the .sh still exists.
//
//   node scripts/test-kanban-move.mjs

import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, readdirSync, symlinkSync, lstatSync, realpathSync, copyFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir, hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = join(root, "scripts", "kanban-move.cjs");
const SH = join(root, "scripts", "kanban-move.sh");
const require = createRequire(import.meta.url);
const L = require("./lib/index.cjs");
const KM = require("./kanban-move.cjs");

let failures = 0;
let count = 0;
const check = (name, cond, detail = "") => {
  count++;
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

const tmps = [];
function scratch() {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "kanban-move-")));
  tmps.push(d);
  return d;
}

const COLUMNS = ["Ideas", "Brainstorm", "Spec", "Ready to build", "Building",
                 "Review", "Fix", "Ship", "Shipped"];

function boardText(cards = {}, columns = COLUMNS) {
  return [
    "---", "", "kanban-plugin: board", "", "---", "",
    ...columns.flatMap((c) => ["## " + c, "", ...(cards[c] || []), ""]),
    "%% kanban:settings", "```",
    JSON.stringify({ "kanban-plugin": "board", "list-collapse": columns.map(() => false) }),
    "```", "%%", "",
  ].join("\n");
}
function board(dir, cards = {}, name = "Tasks.md") {
  const p = join(dir, name);
  writeFileSync(p, boardText(cards));
  return p;
}

// A vault path goes into a double-quoted YAML scalar: `\` doubled, as the installer writes a Windows path.
const yq = (s) => String(s).replace(/\\/g, "\\\\");
function config(dir, { project = "demo", vault, boardRel = "Demo/Tasks.md",
                       enabled = true, kanbanEnabled = true, columns, boardColumns, projectKey } = {}) {
  const lines = [
    `enabled: ${enabled}                 # cfg:enabled`,
    "",
    "obsidian:",
    `  vault_path: "${yq(vault)}"  # cfg:vault_path`,
    "",
    "kanban:",
    `  enabled: ${kanbanEnabled}               # cfg:kanban_enabled`,
    "  columns:",
    ...Object.entries(columns || {
      ideas: "Ideas", brainstorm: "Brainstorm", spec: "Spec", ready: "Ready to build",
      building: "Building", review: "Review", fix: "Fix", ship: "Ship", shipped: "Shipped",
    }).map(([k, v]) => `    ${k}: "${v}"`),
    "  boards:",
    `    ${projectKey || project}:`,
    `      board: "${boardRel}"`,
    ...(boardColumns ? [`      columns: { ${boardColumns} }`] : []),
  ];
  const p = join(dir, "cohorte.config.yaml");
  writeFileSync(p, lines.join("\n") + "\n");
  return p;
}

function profile(dir, name) {
  writeFileSync(join(dir, "PIPELINE.md"), [
    "# PIPELINE.md", "",
    "```yaml pipeline-profile",
    "# ── identity ──",
    `name: ${name}`,
    "ui_language: French",
    "surfaces:",
    "  - key: backend",
    "    name: not-the-project-name",
    "```", "",
  ].join("\n"));
}

const envWith = (cfg, extra = {}) => ({ ...process.env, ...(cfg ? { COHORTE_CONFIG: cfg } : {}), ...extra });
function raw(args, { cwd, config: cfg, env } = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: "utf8", env: envWith(cfg, env) });
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
}
function run(args, opts) {
  const r = raw(args, opts);
  return { status: r.status, out: r.stdout.trim(), err: r.stderr.trim() };
}
const spawnMove = (args, extra = {}) => new Promise((res) => {
  const c = spawn(process.execPath, [SCRIPT, ...args], { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, ...extra } });
  let err = "";
  c.stderr.on("data", (x) => { err += x; });
  c.on("close", (code) => res({ id: args[1], code, err: err.trim() }));
});

const columnOf = (path, id) => {
  let col = null;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.startsWith("## ")) col = line.slice(3).trim();
    else if (line.includes("#" + id)) return col;
  }
  return null;
};
const read = (p) => readFileSync(p, "utf8");
const vaultWithBoard = (cards, name = "Tasks.md") => {
  const d = scratch();
  const vault = join(d, "vault");
  mkdirSync(join(vault, "Demo"), { recursive: true });
  return { d, vault, b: board(join(vault, "Demo"), cards, name) };
};

// ── explicit board path (the pre-existing contract) ─────────────────────────
console.log("explicit board");
{
  const d = scratch();
  const b = board(d, { "Ready to build": ["- [ ] Some feature  #feat-a"] });
  const r = run([b, "feat-a", "Shipped", "--pr", "42"]);
  check("moves a card to a literal heading", r.status === 0 && columnOf(b, "feat-a") === "Shipped", r.err);
  check("appends the PR number", read(b).includes("#feat-a — PR #42"));
  check("reports the move and the PR on stdout, nothing on stderr", r.out === "moved #feat-a -> Shipped (PR #42)" && r.err === "", `${r.out} | ${r.err}`);
  run([b, "feat-a", "Shipped", "--pr", "43"]);
  check("a card that already names a PR keeps it", read(b).includes("#feat-a — PR #42") && !read(b).includes("PR #43"));
}
{
  const d = scratch();
  const b = board(d);
  const r = run([b, "feat-new", "Spec", "--title", "Brand new"]);
  check("creates a missing card", r.status === 0 && columnOf(b, "feat-new") === "Spec", r.err);
  check("uses --title for the new card", read(b).includes("- [ ] Brand new  #feat-new"));
  run([b, "feat-bare", "Spec"]);
  check("no --title ⇒ the id is the card's text", read(b).includes("- [ ] feat-bare  #feat-bare"));
}
{
  const d = scratch();
  const b = board(d, { Ideas: ["- [ ] Dup  #dup", "- [ ] Dup again  #dup"] });
  run([b, "dup", "Building"]);
  const hits = read(b).split("\n").filter((l) => l.includes("#dup")).length;
  check("collapses duplicates to one card", hits === 1 && read(b).includes("- [ ] Dup  #dup"), `found ${hits}`);
}
{
  const d = scratch();
  const b = board(d, { Ideas: ["- [ ] Parent  #par", "  - a sub-note", "\t- another"] });
  run([b, "par", "Brainstorm"]);
  const txt = read(b);
  check("carries sub-notes along", columnOf(b, "par") === "Brainstorm" && txt.includes("- [ ] Parent  #par\n  - a sub-note\n\t- another\n"));
  check("leaves the settings block intact", txt.includes("%% kanban:settings") && txt.endsWith("```\n%%\n"));
  check("leaves the front-matter intact", txt.startsWith("---\n\nkanban-plugin: board\n\n---\n"));
}
{
  const d = scratch();
  const b = board(d, { Ideas: ["- [ ] X  #x", "- [x] Longer  #x-2"] });
  run([b, "x", "Building"]);
  check("a tag that only starts with the id is another card (#x does not take #x-2)", read(b).includes("## Ideas\n\n- [x] Longer  #x-2\n") && read(b).includes("## Building\n\n- [ ] X  #x\n"), read(b));
}
{
  const d = scratch();
  const b = board(d, { Ideas: ["- [ ] X  #x"] });
  const before = read(b);
  const r = run([b, "x", "Nonexistent column"]);
  check("unknown literal column is a loud failure (exit 3)", r.status === 3, `exit ${r.status}`);
  check("…with the .sh's message, and the board untouched", r.err === `error: column "Nonexistent column" not found in ${b}` && read(b) === before, r.err);
  const gone = join(d, "nope", "board.md");
  const r2 = run([gone, "x", "Ideas"]);
  check("missing explicit board is a loud failure (exit 3)", r2.status === 3 && r2.err === `error: board not found: ${gone}`, `exit ${r2.status} ${r2.err}`);
}
{
  const d = scratch();
  const b = board(d, { Ideas: ["- [ ] X  #x"] });
  for (let i = 0; i < 6; i++) run([b, "x", i % 2 ? "Ideas" : "Building"]);
  const blanks = (read(b).match(/\n\n\n/g) || []).length;
  check("repeated moves do not pad the board with blank lines", blanks === 0,
        `${blanks} runs of blank lines after 6 moves`);
}
{
  const d = scratch();
  const b = board(d, { Ideas: ["- [ ] Rel  #rel"] });
  const r = run(["Tasks.md", "rel", "building"], { cwd: d, config: join(d, "nope.yaml") });
  check("a relative board path is taken from the current folder", r.status === 0 && columnOf(b, "rel") === "Building", r.err);
}

// ── auto resolution (the fix) ───────────────────────────────────────────────
console.log("auto resolution");
{
  const { d, vault, b } = vaultWithBoard({ "Ready to build": ["- [ ] Feature  #feat-b"] });
  const cfg = config(d, { project: "demo", vault });
  const repo = scratch();
  profile(repo, "demo");
  const r = run(["auto", "feat-b", "shipped", "--pr", "7"], { cwd: repo, config: cfg });
  check("resolves vault + board + stage from the config",
        r.status === 0 && columnOf(b, "feat-b") === "Shipped", `${r.err} ${r.out}`);
  check("reports the move", r.out.startsWith("moved #feat-b"), r.out);
}
{
  const { d, vault, b } = vaultWithBoard();
  const cfg = config(d, { project: "demo", vault });
  const repo = scratch();
  profile(repo, "demo");
  const stages = { ideas: "Ideas", brainstorm: "Brainstorm", spec: "Spec", ready: "Ready to build",
                   building: "Building", review: "Review", fix: "Fix", ship: "Ship", shipped: "Shipped" };
  let ok = true, bad = "";
  for (const [stage, heading] of Object.entries(stages)) {
    run(["auto", "st", stage], { cwd: repo, config: cfg });
    if (columnOf(b, "st") !== heading) { ok = false; bad = `${stage} → ${columnOf(b, "st")}`; }
  }
  check("every one of the nine stage keys maps to its heading", ok, bad);
}
{
  const { d, vault, b } = vaultWithBoard({ Ideas: [], Prêt: [] });
  // a board whose headings are localised, declared per-board in the config
  writeFileSync(b, read(b).replace("## Ready to build", "## Prêt"));
  const cfg = config(d, { project: "demo", vault, boardColumns: 'ready: "Prêt"' });
  const repo = scratch();
  profile(repo, "demo");
  const r = run(["auto", "loc", "ready", "--title", "Localisé"], { cwd: repo, config: cfg });
  check("per-board column override beats the global mapping",
        r.status === 0 && columnOf(b, "loc") === "Prêt", `${r.err} ${r.out}`);
}
{
  const { d, vault, b } = vaultWithBoard();
  writeFileSync(b, read(b).replace("## Ready to build", "## À faire"));
  const cfg = config(d, { project: "demo", vault, columns: { ready: "À faire" } });
  const repo = scratch();
  profile(repo, "demo");
  const r = run(["auto", "glob", "ready"], { cwd: repo, config: cfg });
  check("the global kanban.columns mapping is used when the board has none of its own", r.status === 0 && columnOf(b, "glob") === "À faire" && r.out === "moved #glob -> À faire", `${r.err} ${r.out}`);
}
// audit KANBAN-BOARD-KEY-TWO-PARSERS: the engine (lib/yaml.js) finds a board keyed by a name with a space, or by a
// quoted key — the script reads the same file and must find the same board.
for (const [label, key, name] of [["a project name with a space", "My App", "My App"], ["a quoted board key", '"My App"', "My App"],
  ["a single-quoted board key holding a colon", "'web: v2'", '"web: v2"']]) {
  const { d, vault, b } = vaultWithBoard({ "Ready to build": ["- [ ] Feature  #feat-k"] });
  const cfg = config(d, { project: key, vault, boardColumns: 'shipped: "Ship"' });
  const repo = scratch();
  profile(repo, name);
  const r = run(["auto", "feat-k", "shipped"], { cwd: repo, config: cfg });
  check(`${label} ⇒ its board and its per-board columns are found`, r.status === 0 && columnOf(b, "feat-k") === "Ship", `${r.err} ${r.out}`);
  const viaEngine = L.yaml().parse(read(cfg)).kanban.boards[name.replace(/^"|"$/g, "")];
  check(`${label} ⇒ lib/yaml.js reads the same board`, viaEngine && viaEngine.board === "Demo/Tasks.md", JSON.stringify(viaEngine));
}
{
  const repo = scratch();
  profile(repo, "demo");
  const none = join(repo, "nope.yaml");
  const r = run(["auto", "x", "shipped"], { cwd: repo, config: none });
  check("no config ⇒ exit 0", r.status === 0, `exit ${r.status}`);
  check("no config ⇒ says why on stdout", r.out === `kanban: no config at ${none} — board mirror off` && r.err === "", r.out);
}
{
  const d = scratch();
  const cfg = config(d, { project: "other", vault: d });
  const repo = scratch();
  profile(repo, "demo");
  const r = run(["auto", "x", "shipped"], { cwd: repo, config: cfg });
  check("project not in boards ⇒ exit 0", r.status === 0, `exit ${r.status}`);
  check("project not in boards ⇒ names the project it looked for",
        r.out === `kanban: no board configured for project "demo" in ${cfg}`, r.out);
}
{
  const d = scratch();
  const cfg = config(d, { project: "demo", vault: d, kanbanEnabled: false });
  const repo = scratch();
  profile(repo, "demo");
  const r = run(["auto", "x", "shipped"], { cwd: repo, config: cfg });
  check("kanban.enabled: false ⇒ exit 0 with a reason",
        r.status === 0 && r.out === `kanban: disabled in ${cfg} (kanban.enabled: false)`, `${r.status} ${r.out}`);
}
{
  const d = scratch();
  const cfg = config(d, { project: "demo", vault: d, enabled: false });
  const repo = scratch();
  profile(repo, "demo");
  const r = run(["auto", "x", "shipped"], { cwd: repo, config: cfg });
  check("master enabled: false ⇒ exit 0 with a reason",
        r.status === 0 && r.out === `kanban: cohorte capabilities disabled (enabled: false in ${cfg})`, `${r.status} ${r.out}`);
}
{
  const d = scratch();
  const cfg = config(d, { project: "demo", vault: join(d, "vault"), boardRel: "Demo/Gone.md" });
  const repo = scratch();
  profile(repo, "demo");
  const r = run(["auto", "x", "shipped"], { cwd: repo, config: cfg });
  check("configured board file missing ⇒ exit 0, names the path",
        r.status === 0 && r.out === `kanban: board file not found: ${join(d, "vault", "Demo", "Gone.md")}`, `${r.status} ${r.out}`);
}
{
  const d = scratch();
  const cfg = join(d, "cohorte.config.yaml");
  writeFileSync(cfg, "enabled: true\nkanban:\n  enabled: true\n  boards:\n    demo:\n      board: \"Demo/Tasks.md\"\n");
  const repo = scratch();
  profile(repo, "demo");
  const r = run(["auto", "x", "shipped"], { cwd: repo, config: cfg });
  check("no vault path ⇒ exit 0 with a reason", r.status === 0 && r.out === `kanban: obsidian.vault_path not set in ${cfg}`, `${r.status} ${r.out}`);
}
{
  const repo = scratch(); // no PIPELINE.md at all
  const d = scratch();
  const cfg = config(d, { project: "demo", vault: d });
  const r = run(["auto", "x", "shipped"], { cwd: repo, config: cfg });
  check("no profile ⇒ exit 0 with a reason",
        r.status === 0 && r.out === "kanban: no project name in PIPELINE.md — cannot resolve a board", `${r.status} ${r.out}`);
}
{
  // The profile's `name:` is the one in the pipeline-profile block — not a
  // `name:` nested under a surface, which is what a naive grep would find.
  const { d, vault, b } = vaultWithBoard();
  const cfg = config(d, { project: "demo", vault });
  const repo = scratch();
  profile(repo, "demo");
  const r = run(["auto", "nested", "spec"], { cwd: repo, config: cfg });
  check("reads the profile name from the pipeline-profile block only",
        r.status === 0 && columnOf(b, "nested") === "Spec", `${r.err} ${r.out}`);
  const md = join(repo, "Other.md");
  writeFileSync(md, "name: outside\n\n```  yaml   pipeline-profile\nname: 'demo'   # the project\n```\n");
  check("the name is read as the .sh read it: fence spacing tolerated, quotes and a comment dropped, a `name:` outside the block ignored",
        KM.readProjectName(md) === "demo" && KM.readProjectName(join(repo, "none.md")) === "", KM.readProjectName(md));
  const r2 = run(["auto", "prof", "fix", "--profile", "Other.md"], { cwd: repo, config: cfg });
  check("--profile names another file to read the project from", r2.status === 0 && columnOf(b, "prof") === "Fix", `${r2.err} ${r2.out}`);
}
{
  const { d, vault, b } = vaultWithBoard();
  const cfg = config(d, { project: "demo", vault });
  const r = run(["auto", "ov", "ship", "--project", "demo"], { cwd: scratch(), config: cfg });
  check("--project overrides profile lookup",
        r.status === 0 && columnOf(b, "ov") === "Ship", `${r.err} ${r.out}`);
}
{
  const { d, vault, b } = vaultWithBoard();
  const cfg = config(d, { project: "demo", vault });
  const repo = scratch();
  profile(repo, "demo");
  const before = read(b);
  const r = run(["--check"], { cwd: repo, config: cfg });
  check("--check names the resolved board",
        r.status === 0 && r.out === `kanban: project "demo" -> ${b}`, r.out);
  check("--check does not touch the board", read(b) === before);
  const r2 = run(["--check"], { cwd: scratch(), config: cfg });
  check("--check reports the reason when nothing resolves",
        r2.status === 0 && r2.out.startsWith("kanban: no project name"), r2.out);
  const r3 = run(["--check", "--project", "demo"], { cwd: scratch(), config: cfg });
  check("--check takes --project", r3.status === 0 && r3.out === `kanban: project "demo" -> ${b}`, r3.out);
}

// ── usage errors ────────────────────────────────────────────────────────────
console.log("usage");
{
  const usage = "usage: kanban-move.cjs <board.md|auto> <feature-id> <column|stage> [--pr <num>] [--title <title>] [--project <name>] [--profile <path>]\n"
    + "       kanban-move.cjs --check [--project <name>] [--profile <path>]\n";
  const r = raw(["auto", "x"]);
  check("too few arguments is a usage error (exit 2)", r.status === 2 && r.stderr === usage && r.stdout === "", `exit ${r.status} ${r.stderr}`);
  const r2 = raw(["auto", "x", "shipped", "--bogus", "1"]);
  check("unknown flag is a usage error (exit 2)", r2.status === 2 && r2.stderr === `error: unknown flag --bogus\n${usage}`, `exit ${r2.status} ${r2.stderr}`);
  const r3 = raw(["auto", "x", "shipped", "stray"]);
  check("a stray word after the three arguments is refused the same way", r3.status === 2 && r3.stderr === `error: unknown flag stray\n${usage}`, `exit ${r3.status} ${r3.stderr}`);
  for (const flag of ["--pr", "--title", "--project", "--profile"]) {
    const m = raw(["auto", "x", "shipped", flag]);
    check(`${flag} as the last argument, without its value, is a usage error (exit 2), at once`, m.status === 2 && m.stderr === `error: ${flag} needs a value\n${usage}`, `exit ${m.status} ${m.stderr}`);
  }
  const r4 = raw(["--check", "--project"]);
  check("--check --project without a value: exit 2", r4.status === 2 && r4.stderr.startsWith("error: --project needs a value\n"), `exit ${r4.status}`);
  const r5 = raw([]);
  check("no argument at all: the usage, exit 2", r5.status === 2 && r5.stderr === usage);
}

// Parallel worktrees move cards on ONE board. Without the lock, two concurrent rewrites lost one of the moves
// (both read the old board, the last writer won). One lock on every OS: this block runs on Windows too.
console.log("the lock");
{
  const d = scratch();
  const ids = Array.from({ length: 8 }, (_, i) => `par-${i}`);
  const b = board(d, { Ideas: ids.map((id) => `- [ ] ${id} #${id}`) });
  const results = await Promise.all(ids.map((id) => spawnMove([b, id, "Building"])));
  const moved = ids.filter((id) => columnOf(b, id) === "Building");
  check("8 concurrent moves on one board all land", moved.length === ids.length,
    `${moved.length}/8 in Building · exits ${JSON.stringify(results.filter((r) => r.code !== 0))}\n${read(b)}`);
  check("nothing is left next to the board", readdirSync(d).every((f) => f === "Tasks.md"), readdirSync(d).join(", "));
  check("…and the lock folder in the temp folder is gone", !existsSync(L.lockPathFor("kanban", b)) && !existsSync(L.lockPathFor("kanban", b) + ".break"));
  check("COHORTE_KANBAN_LOCK is ignored: there is one lock", (await spawnMove([b, "par-0", "Review"], { COHORTE_KANBAN_LOCK: "flock" })).code === 0 && columnOf(b, "par-0") === "Review");
}
const deadPid = () => Number(spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout);
const plantLock = (b, owner) => {
  const lock = L.lockPathFor("kanban", b);
  mkdirSync(lock);
  if (owner) writeFileSync(join(lock, "owner.json"), JSON.stringify({ host: hostname(), token: "planted", at: Date.now(), ...owner }) + "\n");
  return lock;
};
{
  // A crashed writer's stale lock, with many waiters: they all see the same dead holder, and each must not remove
  // "the" lock — the second removing the fresh one a third had just taken. Breaking is serialized.
  const dead = deadPid();
  let lost = 0, leftovers = "", detail = "";
  for (let round = 0; round < 8; round++) {
    const d = scratch();
    const ids = Array.from({ length: 12 }, (_, i) => `st-${i}`);
    const b = board(d, { Ideas: ids.map((id) => `- [ ] ${id} #${id}`) });
    const lock = plantLock(b, { pid: dead, start: 1 });
    const runs = await Promise.all(ids.map((id) => spawnMove([b, id, "Building"])));
    const missing = ids.filter((id) => columnOf(b, id) !== "Building");
    if (missing.length) {
      lost++;
      if (!detail) detail = `missing ${missing.join(",")} · failed runs ${JSON.stringify(runs.filter((r) => r.code !== 0 || r.err))}\n${read(b)}`;
    }
    const extra = readdirSync(d).filter((f) => f !== "Tasks.md");
    if (extra.length) leftovers = extra.join(", ");
    if (existsSync(lock) || existsSync(lock + ".break")) leftovers = `${leftovers} ${lock}`;
  }
  check("a stale lock with 12 concurrent waiters loses no move (8 rounds)", lost === 0, `${lost}/8 rounds lost a move — first: ${detail}`);
  check("…and leaves no lock or breaker behind", !leftovers, leftovers);
}
{
  // The crashed writer: its lock names a PID that no longer exists.
  const d = scratch();
  const b = board(d, { Ideas: ["- [ ] par-0 #par-0"] });
  const lock = plantLock(b, { pid: deadPid(), start: 1 });
  const t0 = Date.now();
  const r = run([b, "par-0", "Review"]);
  check("a stale lock (its holder is dead) is broken, not waited on", r.status === 0 && columnOf(b, "par-0") === "Review" && Date.now() - t0 < 20000, `${r.status} ${r.err} ${Date.now() - t0} ms`);
  check("…and our own lock is released after the move", !existsSync(lock));
}
{
  // What `kill -0` alone cannot tell: the holder's pid is alive, but it is another process now (a recycled pid).
  const d = scratch();
  const b = board(d, { Ideas: ["- [ ] rec #rec"] });
  const mine = L.procStart(process.pid);
  if (mine === null) console.log("  - skipped the recycled-pid case: this system gives no process start time");
  else {
    plantLock(b, { pid: process.pid, start: mine - 100000 });
    const t0 = Date.now();
    const r = run([b, "rec", "Review"]);
    check("a lock whose pid now belongs to another process (start time differs) is stale too", r.status === 0 && columnOf(b, "rec") === "Review" && Date.now() - t0 < 20000, `${r.status} ${r.err}`);
  }
}
{
  // A holder that is killed while it holds the lock (no handler runs, on any OS): the next move goes through.
  const d = scratch();
  const b = board(d, { Ideas: ["- [ ] kil #kil"] });
  const lock = L.lockPathFor("kanban", b);
  const holder = spawn(process.execPath, ["-e", `
    const L = require(${JSON.stringify(join(root, "scripts", "lib", "index.cjs"))});
    if (!L.acquireLock(${JSON.stringify(lock)}, { timeoutMs: 5000 })) process.exit(3);
    process.stdout.write("held\\n");
    setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "inherit"] });
  const held = await new Promise((res) => { holder.stdout.once("data", () => res(true)); holder.once("close", () => res(false)); });
  check("(a live process holds the board's lock)", held && existsSync(lock));
  const closed = new Promise((res) => holder.once("close", res));
  holder.kill("SIGKILL");
  await closed;
  const stillThere = existsSync(lock);
  const r = run([b, "kil", "Review"]);
  check("a mover killed while holding the lock leaves a lock the next move breaks", stillThere && r.status === 0 && columnOf(b, "kil") === "Review" && !existsSync(lock), `${stillThere} ${r.status} ${r.err}`);
}
{
  // Held by a live process (this one): the move waits, then gives up with exit 4 — in-process, with a short wait.
  const d = scratch();
  const b = board(d, { Ideas: ["- [ ] held #held"] });
  const before = read(b);
  const lock = L.acquireLock(L.lockPathFor("kanban", b), { timeoutMs: 1000 });
  let out = "", err = "";
  const code = KM.main([b, "held", "Review"], { out: (s) => { out += s; }, err: (s) => { err += s; }, lockTimeoutMs: 300 });
  check("a board that stays locked is exit 4, with the lock named, and is not rewritten",
    code === 4 && err === `error: board is locked by another move (${lock.path}) — retry\n` && out === "" && read(b) === before, `${code} ${err}`);
  lock.release();
  const code2 = KM.main([b, "held", "Review"], { out: () => {}, err: () => {} });
  check("…and moves once the lock is released (main() is callable in-process, as the engine may)", code2 === 0 && columnOf(b, "held") === "Review");
}
{
  // An owner-less lock folder (its creator died between the mkdir and the write) older than 5 s is taken over.
  const d = scratch();
  const b = board(d, { Ideas: ["- [ ] orp #orp"] });
  const lock = plantLock(b, null);
  const t0 = Date.now();
  const r = run([b, "orp", "Review"]);
  check("an owner-less lock is taken over after its 5 s grace, not after 30 s", r.status === 0 && columnOf(b, "orp") === "Review" && Date.now() - t0 < 25000 && !existsSync(lock), `${r.status} ${r.err} ${Date.now() - t0} ms`);
}

// ── company layout (the flow's boards) ──────────────────────────────────────
// The same stage keys the commands use must land on a company board's headings,
// and the new keys must still land on an old pipeline board.
console.log("company layout");
const COMPANY = ["Ideas", "Discussion", "To validate · business", "Backlog", "Framing",
                 "In progress", "To validate · dev", "PR open", "Acceptance", "Done"];
const companyText = ["---", "", "kanban-plugin: board", "", "---", "",
  ...COMPANY.flatMap((c) => ["## " + c, ""]),
  "%% kanban:settings", "```", "{}", "```", "%%", ""].join("\n");
{
  const d = scratch();
  const p = join(d, "Company.md");
  writeFileSync(p, companyText);
  const cases = [["building", "In progress"], ["review", "In progress"], ["ship", "To validate · dev"],
    ["shipped", "PR open"], ["spec", "Framing"], ["ready", "Framing"], ["brainstorm", "Discussion"],
    ["backlog", "Backlog"], ["validate", "To validate · business"], ["acceptance", "Acceptance"], ["done", "Done"]];
  for (const [stage, want] of cases) {
    const r = run([p, "co-1", stage], { config: join(d, "nope.yaml") });
    check(`company board: ${stage} → ${want}`, r.status === 0 && columnOf(p, "co-1") === want && r.out === `moved #co-1 -> ${want}`, `${r.status} ${r.out} ${r.err}`);
  }
  // the config maps `building: "Building"` (the template default) — a company board has no
  // such heading, so the layout default is used instead of exiting 3
  const cfgDir = scratch();
  mkdirSync(join(cfgDir, "Demo"));
  const cb = join(cfgDir, "Demo", "Tasks.md");
  writeFileSync(cb, read(p));
  profile(cfgDir, "demo");
  const cfg = config(cfgDir, { vault: cfgDir });
  const r = run(["auto", "co-2", "building"], { cwd: cfgDir, config: cfg });
  check("a configured heading the board lacks falls back to the layout default", r.status === 0 && columnOf(cb, "co-2") === "In progress", `${r.status} ${r.out} ${r.err}`);

  const legacy = board(scratch());
  for (const [stage, want] of [["framing", "Spec"], ["checkpoint", "Ship"], ["pr", "Shipped"], ["done", "Shipped"], ["backlog", "Ideas"]]) {
    const r2 = run([legacy, "lg-1", stage], { config: join(d, "nope.yaml") });
    check(`pipeline board: new key ${stage} → ${want}`, r2.status === 0 && columnOf(legacy, "lg-1") === want, `${r2.status} ${r2.out} ${r2.err}`);
  }
  const none = run([p, "co-3", "Nope"]);
  check("a literal heading the board lacks is still exit 3", none.status === 3, `${none.status}`);
  const empty = join(d, "Empty.md");
  writeFileSync(empty, "## Somewhere\n");
  const r3 = run([empty, "co-4", "building"], { config: join(d, "nope.yaml") });
  check("a stage none of whose headings the board has: exit 3 naming the first candidate", r3.status === 3 && r3.err === `error: column "Building" not found in ${empty}`, `${r3.status} ${r3.err}`);
}

// The script runs unprompted and rewrites its board in place: never a file of the cohorte install.
console.log("kanban-move.cjs — never writes into the cohorte install");
{
  const cfgDir = scratch();
  const env = { CLAUDE_CONFIG_DIR: cfgDir };
  mkdirSync(join(cfgDir, "cohorte", "templates"), { recursive: true }); mkdirSync(join(cfgDir, "commands"));
  mkdirSync(join(cfgDir, "cohorte-ui"));
  const inCore = board(join(cfgDir, "cohorte", "templates"), { Spec: ["- [ ] a  #k-1"] });
  const inUi = board(join(cfgDir, "cohorte-ui"), { Spec: ["- [ ] a  #k-1"] });
  const cmd = board(join(cfgDir, "commands"), { Spec: ["- [ ] a  #k-1"] }, "cohorte-ship.md");
  const other = board(join(cfgDir, "commands"), { Spec: ["- [ ] a  #k-1"] }, "my-notes.md");
  const before = [read(inCore), read(cmd), read(inUi)];
  for (const [label, p] of [["a board inside <config>/cohorte/", inCore], ["a board inside <config>/cohorte-ui/", inUi], ["a global cohorte-* command", cmd]]) {
    const r = run([p, "k-1", "Building", "--title", "x"], { env });
    check(`${label} ⇒ refused (exit 2)`, r.status === 2 && /install/.test(r.err), `${r.status} ${r.err}`);
  }
  const msg = run([inCore, "k-1", "Building"], { env }).err;
  check("the refusal is worded as the .sh worded it", msg === `error: refusing to move a card in ${inCore} — it is inside the cohorte install (${cfgDir})`
    && run([cmd, "k-1", "Building"], { env }).err === `error: refusing to move a card in ${cmd} — it is a cohorte install file`, msg);
  check("a note of the user's own in <config>/commands/ is not an install file", run([other, "k-1", "Building"], { env }).status === 0 && columnOf(other, "k-1") === "Building");
  if (L.caseInsensitive(cfgDir)) {
    const shouted = join(cfgDir, "COHORTE", "Templates", "Tasks.md");
    check("on a disk that ignores case, another spelling of the install folder is refused too", run([shouted, "k-1", "Building"], { env }).status === 2);
  } else console.log("  - skipped the other-spelling case: this disk tells COHORTE from cohorte");
  const v = join(cfgDir, "vault"); mkdirSync(v);
  const lnk = join(v, "Board.md");
  let linked = true;
  try { symlinkSync(inCore, lnk, "file"); } catch (e) {
    linked = false;
    console.log(`  - skipped the file-symlink case: ${e.code || e.message} (no symlink privilege, e.g. Windows without developer mode)`);
  }
  if (linked) check("…through a symlink too", run([lnk, "k-1", "Building"], { env }).status === 2);
  const proj = scratch(); profile(proj, "demo");
  const cfg = config(proj, { vault: join(cfgDir, "cohorte"), boardRel: "templates/Tasks.md" });
  check("…or named by the config under `auto`", run(["auto", "k-1", "building"], { cwd: proj, config: cfg, env }).status === 2);
  const js = join(v, "x.js"); writeFileSync(js, "## Building\n");
  const rj = run([js, "k-1", "Building"], { env });
  check("a board that is not Markdown ⇒ refused", rj.status === 2 && rj.err === `error: the board must be a Markdown file (.md): ${js}` && read(js) === "## Building\n", `${rj.status} ${rj.err}`);
  const mk = join(v, "y.markdown"); writeFileSync(mk, "## Building\n");
  check("…a .markdown one is a board", run([mk, "k-1", "Building"], { env }).status === 0);
  check("the install files are unchanged", read(inCore) === before[0] && read(cmd) === before[1] && read(inUi) === before[2]);
}

// ── what the port fixes ─────────────────────────────────────────────────────
console.log("fixed in the port");
const hasSh = process.platform !== "win32" && spawnSync("sh", ["-c", "exit 0"]).status === 0 && existsSync(SH);
const sh = (args, { cwd, config: cfg, env } = {}) => {
  const r = spawnSync("sh", [SH, ...args], { cwd, encoding: "utf8", env: envWith(cfg, env) });
  return { status: r.status, stdout: r.stdout || "", stderr: r.stderr || "" };
};
{
  // The engine (engine/src/tracker.ts) resolves the board as yaml.parse(config).kanban.boards[name].board.
  for (const [label, key, name, profileName] of [
    ["a space", '"My App"', "My App", '"My App"'],
    ["a space, unquoted", "My App", "My App", "My App"],
    ["single quotes", "'app.v2'", "app.v2", "app.v2"],
  ]) {
    const { d, vault, b } = vaultWithBoard();
    const cfg = config(d, { projectKey: key, vault });
    const repo = scratch();
    profile(repo, profileName);
    const engine = L.yaml().parse(read(cfg)).kanban.boards[name].board;
    const r = run(["--check"], { cwd: repo, config: cfg });
    check(`a board key with ${label} resolves, to the board the engine resolves`, r.status === 0 && r.out === `kanban: project "${name}" -> ${join(vault, engine)}` && join(vault, engine) === b, r.out);
    const m = run(["auto", "sp", "building"], { cwd: repo, config: cfg });
    check("…and the card moves", m.status === 0 && columnOf(b, "sp") === "Building", `${m.status} ${m.out} ${m.err}`);
  }
}
{
  const { d, vault, b } = vaultWithBoard();
  const cfg = config(d, { projectKey: '"My App"', vault, boardColumns: 'ready: "Prêt, bientôt"' });
  writeFileSync(b, read(b).replace("## Ready to build", "## Prêt, bientôt"));
  const r = run(["auto", "q", "ready", "--project", "My App"], { cwd: d, config: cfg });
  check("the per-board columns of a quoted key are read too (a comma inside the quoted heading kept)", r.status === 0 && columnOf(b, "q") === "Prêt, bientôt", `${r.status} ${r.out} ${r.err}`);
}
{
  const d = scratch();
  const target = board(d, { Ideas: ["- [ ] L  #lnk"] }, "Real.md");
  const lnk = join(d, "Linked.md");
  let linked = true;
  try { symlinkSync(target, lnk, "file"); } catch { linked = false; console.log("  - skipped the symlinked-board case: no symlink privilege"); }
  if (linked) {
    const r = run([lnk, "lnk", "Building"]);
    check("a symlinked board is written through the link, which stays a link (the .sh replaced it by a file)",
      r.status === 0 && lstatSync(lnk).isSymbolicLink() && columnOf(target, "lnk") === "Building", `${r.status} ${r.err}`);
  }
}
{
  const d = scratch();
  const p = join(d, "Twice.md");
  writeFileSync(p, "## Ideas\n\n- [ ] T  #tw\n\n## Done\n\n## Other\n\n## Done\n\n## Last\n");
  const r = run([p, "tw", "Done"]);
  const hits = read(p).split("\n").filter((l) => l.includes("#tw")).length;
  check("a heading present twice gets the card once, under the first", r.status === 0 && hits === 1 && read(p) === "## Ideas\n\n## Done\n\n- [ ] T  #tw\n\n## Other\n\n## Done\n\n## Last\n", read(p));
}
{
  const d = scratch();
  const p = join(d, "Caps.md");
  writeFileSync(p, "## IDÉES  \n\n## PRÊT\n");
  const r = run([p, "cap", "prêt"]);
  check("headings compare without case, accents included, trailing spaces ignored", r.status === 0 && columnOf(p, "cap") === "PRÊT" && run([p, "cap", "Idées"]).status === 0 && columnOf(p, "cap") === "IDÉES", `${r.status} ${r.err}`);
}
{
  const d = scratch();
  const cfg = join(d, "cohorte.config.yaml");
  writeFileSync(cfg, "- not\n- a map\n");
  const repo = scratch(); profile(repo, "demo");
  const r = run(["auto", "x", "shipped"], { cwd: repo, config: cfg });
  check("a config that is not a YAML map: exit 0, and it says so", r.status === 0 && r.out === `kanban: cannot read ${cfg} (not valid YAML) — board mirror off`, `${r.status} ${r.out}`);
  const b = board(d);
  check("…and an explicit board with a stage key still moves, on the default headings", run([b, "x", "shipped"], { cwd: repo, config: cfg }).status === 0 && columnOf(b, "x") === "Shipped");
}

// ── what Windows changes ────────────────────────────────────────────────────
console.log("CRLF, BOM, spaces and accents");
{
  const d = scratch();
  const b = join(d, "Crlf.md");
  writeFileSync(b, boardText({ Ideas: ["- [ ] Win  #win", "  - note"] }).replace(/\n/g, "\r\n"));
  const r = run([b, "win", "ready"], { config: join(d, "nope.yaml") });
  check("a CRLF board: the heading is found and the card moves with its note", r.status === 0 && columnOf(b, "win") === "Ready to build" && read(b).includes("- [ ] Win  #win\n  - note\n"), `${r.status} ${r.err}`);
  check("…and the board is written back with LF only", !read(b).includes("\r"));
}
{
  const d = scratch();
  const b = join(d, "Bom.md");
  writeFileSync(b, "\uFEFF## Ideas\r\n\r\n- [ ] B  #bom\r\n\r\n## Done\r\n");
  const r = run([b, "bom", "Ideas"]);
  check("a BOM does not hide the heading on line 1, and is kept", r.status === 0 && read(b) === "\uFEFF## Ideas\n\n- [ ] B  #bom\n\n## Done\n", JSON.stringify(read(b)));
}
{
  // A board saved as UTF-16 (Windows PowerShell's `>`, old Notepad's "Unicode"): refused in words, byte for byte untouched.
  const d = scratch();
  for (const [enc, bytes] of [["little endian", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("## Ideas\r\n\r\n- [ ] U  #u16\r\n\r\n## Done\r\n", "utf16le")])],
    ["big endian", Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from("## Ideas\n\n- [ ] U  #u16\n\n## Done\n", "utf16le").swap16()])]]) {
    const b = join(d, `U16 ${enc}.md`);
    writeFileSync(b, bytes);
    const r = run([b, "u16", "Done"]);
    check(`a board saved as UTF-16 (${enc}) is refused: exit 2, "save it as UTF-8", not one byte changed`, r.status === 2 && /is saved as UTF-16 — save it as UTF-8/.test(r.err) && readFileSync(b).equals(bytes), `${r.status} ${r.err}`);
  }
  // …while a PIPELINE.md saved that way is read: the project name is found
  const home = join(d, "home"); mkdirSync(home);
  const b = board(home, { Ideas: ["- [ ] P  #p-1"] }, "Tasks.md");
  const cfg = join(home, "cohorte.config.yaml");
  writeFileSync(cfg, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(["enabled: true", "obsidian:", `  vault_path: "${yq(home)}"`, "kanban:", "  enabled: true", "  boards:", '    "Appli 16":', '      board: "Tasks.md"', ""].join("\r\n"), "utf16le")]));
  const repo = join(d, "repo16"); mkdirSync(repo);
  writeFileSync(join(repo, "PIPELINE.md"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(["# PIPELINE", "", "```yaml pipeline-profile", 'name: "Appli 16"', "```", ""].join("\r\n"), "utf16le")]));
  const c = run(["--check"], { cwd: repo, config: cfg });
  check("a PIPELINE.md and a config saved as UTF-16 are read: --check resolves the board", c.status === 0 && c.out === `kanban: project "Appli 16" -> ${b}`, `${c.status} ${c.out} ${c.err}`);
}
{
  // The folder a Windows user really has: C:\Users\Zoé Martin\Mon coffre — spaces and accents all the way,
  // and a config and a PIPELINE.md saved with CRLF and a BOM by a Windows editor.
  const d = scratch();
  const home = join(d, "Zoé Martin");
  const vault = join(home, "Mon coffre été");
  mkdirSync(join(vault, "Tâches du projet"), { recursive: true });
  const b = board(join(vault, "Tâches du projet"), { Ideas: ["- [ ] Fonctionnalité  #fé-1"] }, "Tableau à faire.md");
  const cfg = join(home, "cohorte.config.yaml");
  writeFileSync(cfg, "\uFEFF" + ["enabled: true", "obsidian:", `  vault_path: "${yq(vault)}"`, "kanban:", "  enabled: true", "  boards:", '    "Mon Appli":', '      board: "Tâches du projet/Tableau à faire.md"', ""].join("\r\n"));
  const repo = join(home, "dépôt de code");
  mkdirSync(repo);
  writeFileSync(join(repo, "PIPELINE.md"), "\uFEFF" + ["# PIPELINE", "", "```yaml pipeline-profile", 'name: "Mon Appli"', "```", ""].join("\r\n"));
  const c = run(["--check"], { cwd: repo, config: cfg });
  check("a path with spaces and accents, a CRLF + BOM config and profile: --check resolves", c.status === 0 && c.out === `kanban: project "Mon Appli" -> ${b}`, `${c.status} ${c.out} ${c.err}`);
  const r = run(["auto", "fé-1", "building", "--pr", "12"], { cwd: repo, config: cfg });
  check("…and the card moves", r.status === 0 && columnOf(b, "fé-1") === "Building" && read(b).includes("- [ ] Fonctionnalité  #fé-1 — PR #12\n") && r.out === "moved #fé-1 -> Building (PR #12)", `${r.status} ${r.out} ${r.err}`);
  const t = run([b, "nouveau", "Spec", "--title", "[[Tickets/nouveau|Titre « cité » & 100 % \"sûr\"]]"]);
  check("a title with quotes, brackets, a pipe and an ampersand reaches the card untouched (no shell in between)",
    t.status === 0 && read(b).includes("- [ ] [[Tickets/nouveau|Titre « cité » & 100 % \"sûr\"]]  #nouveau\n"), `${t.status} ${t.err}`);
  check("nothing is left next to the board", readdirSync(join(vault, "Tâches du projet")).join() === "Tableau à faire.md", readdirSync(join(vault, "Tâches du projet")).join());
}
{
  const d = scratch();
  const b = board(d, { Ideas: ["- [ ] R  #ro"] });
  const lines = [];
  const code = KM.main(["Tasks.md", "ro", "review"], { cwd: d, env: { COHORTE_CONFIG: join(d, "none.yaml") }, out: (s) => lines.push(s), err: (s) => lines.push(s) });
  check("main(argv, io) returns the code and writes through io, relative to io.cwd", code === 0 && lines.join("") === "moved #ro -> Review\n" && columnOf(b, "ro") === "Review", `${code} ${lines.join("")}`);
  check("no child process is involved: the move spawns nothing to kill", !/child_process|spawn/.test(read(SCRIPT).replace(/^\/\/.*$/gm, "")));
}

{
  // A board that is not UTF-8 (Latin-1 from an old editor): every byte the move does not touch stays as it was.
  const d = scratch();
  const b = join(d, "Latin1.md");
  const latin = Buffer.from("## Id\xE9es\n\n- [ ] T\xE2che \xE0 faire  #l1\n  - not\xE9e\n- [ ] Autre \xE7a  #l2\n\n## DONE\n", "latin1");
  writeFileSync(b, latin);
  const r = run([b, "l1", "done", "--pr", "5", "--title", "é"], { config: join(d, "nope.yaml") });
  const want = Buffer.concat([Buffer.from("## Id\xE9es\n\n- [ ] Autre \xE7a  #l2\n\n## DONE\n- [ ] T\xE2che \xE0 faire  #l1", "latin1"), Buffer.from(" — PR #5\n", "utf8"), Buffer.from("  - not\xE9e\n", "latin1")]);
  check("a board that is not UTF-8 is moved byte for byte (no accent becomes U+FFFD)", r.status === 0 && readFileSync(b).equals(want) && r.out === "moved #l1 -> Done (PR #5)", `${r.status} ${r.out} ${r.err} ${JSON.stringify(readFileSync(b).toString("latin1"))}`);
  if (hasSh) {
    writeFileSync(b, latin);
    const old = spawnSync("sh", [SH, b, "l1", "done", "--pr", "5"], { encoding: "utf8", env: envWith(join(d, "nope.yaml"), { LC_ALL: "C" }) });
    check("…the bytes the .sh wrote", old.status === 0 && readFileSync(b).equals(want), `${old.status} ${old.stderr}`);
  }
  const m = run([b, "né", "Done", "--title", "Été"]);
  check("…and a card created on it carries its UTF-8 title and id", m.status === 0 && readFileSync(b).includes(Buffer.from("- [ ] Été  #né\n", "utf8")) && readFileSync(b).includes(Buffer.from("T\xE2che \xE0 faire", "latin1")), `${m.status} ${m.err}`);
}
{
  const d = scratch();
  const b = join(d, "Crcr.md");
  writeFileSync(b, "## Ideas\r\r\n- [ ] C  #cc\r\r\n## Done\r\n");
  const r = run([b, "cc", "Done"]);
  check("one CR is dropped per line, as the .sh dropped it: `\\r\\r\\n` keeps one", r.status === 0 && read(b) === "## Ideas\r\n## Done\n- [ ] C  #cc\r\n", JSON.stringify(read(b)));
  writeFileSync(b, "## Done\n- [ ] C  #cc\n## Ideas\n\r");
  check("a last line that is a lone CR, without a newline, is a (blank) line", run([b, "cc", "Ideas"]).status === 0 && read(b) === "## Done\n## Ideas\n\n- [ ] C  #cc\n", JSON.stringify(read(b)));
}
{
  // A project named like a number: the name is the text of the line, and so is the board key.
  const { d, vault, b } = vaultWithBoard();
  const repo = scratch();
  for (const name of ["1.0", "007", "true"]) {
    const cfg = config(d, { projectKey: `"${name}"`, vault });
    profile(repo, name);
    const r = run(["--check"], { cwd: repo, config: cfg });
    check(`a project named ${name} resolves under that name, not as the YAML number or boolean`, r.status === 0 && r.out === `kanban: project "${name}" -> ${b}`, r.out);
  }
}
{
  const { d, vault, b } = vaultWithBoard({ Ideas: ["- [ ] R  #rc"] });
  config(d, { vault });
  const lines = [];
  const code = KM.main(["auto", "rc", "review", "--project", "demo"], { cwd: d, env: { COHORTE_CONFIG: "cohorte.config.yaml" }, out: (s) => lines.push(s), err: (s) => lines.push(s) });
  check("a relative COHORTE_CONFIG is read from io.cwd, like the board and the profile", code === 0 && columnOf(b, "rc") === "Review", `${code} ${lines.join("")}`);
}
{
  // The temp folder cannot hold the lock: one line and exit 1, the board untouched — not a stack trace.
  const d = scratch();
  const b = board(d, { Ideas: ["- [ ] N  #nl"] });
  const before = read(b);
  const notDir = join(d, "a-file"); writeFileSync(notDir, "");
  const bad = join(notDir, "tmp");
  const r = run([b, "nl", "Review"], { env: { TMPDIR: bad, TEMP: bad, TMP: bad } });
  check("a temp folder that cannot hold the lock: exit 1 with one line, the board untouched", r.status === 1 && r.err.startsWith(`error: cannot lock the board ${b} (`) && r.err.split("\n").length === 1 && read(b) === before, `${r.status} ${r.err}`);
}

// ── side by side with the .sh, while it exists ──────────────────────────────
console.log("side by side with kanban-move.sh");
if (!hasSh) console.log("  - skipped (no sh, or the .sh is gone)");
else {
  const sameCase = (label, setup, args, opts = {}) => {
    // one fixture, run twice from the same bytes: the paths in the messages are then the same
    const fx = setup();
    const snapshot = fx.files.map((f) => [f, read(f)]);
    const a = sh(args(fx), { ...opts, cwd: fx.cwd, config: fx.cfg });
    const afterSh = fx.files.map((f) => read(f));
    for (const [f, t] of snapshot) writeFileSync(f, t);
    const b = raw(args(fx), { ...opts, cwd: fx.cwd, config: fx.cfg });
    const afterNode = fx.files.map((f) => read(f));
    const norm = (s) => s.replaceAll("kanban-move.sh", "kanban-move.cjs");
    check(`same exit code, stdout, stderr and board: ${label}`,
      a.status === b.status && a.stdout === b.stdout && norm(a.stderr) === b.stderr && JSON.stringify(afterSh) === JSON.stringify(afterNode),
      `sh ${a.status} ${JSON.stringify(a.stdout)} ${JSON.stringify(a.stderr)} · node ${b.status} ${JSON.stringify(b.stdout)} ${JSON.stringify(b.stderr)}${JSON.stringify(afterSh) === JSON.stringify(afterNode) ? "" : `\n--- sh\n${afterSh[0]}\n--- node\n${afterNode[0]}`}`);
  };
  const plain = (cards, text) => () => {
    const d = scratch();
    const b = text === undefined ? board(d, cards) : (writeFileSync(join(d, "Tasks.md"), text), join(d, "Tasks.md"));
    return { cwd: d, cfg: join(d, "nope.yaml"), files: [b], b };
  };
  const withConfig = (cards, cfgOpts = {}, profileName = "demo") => () => {
    const { d, vault, b } = vaultWithBoard(cards);
    const cfg = config(d, { vault, ...cfgOpts });
    const repo = scratch();
    if (profileName) profile(repo, profileName);
    return { cwd: repo, cfg, files: [b], b };
  };
  const busy = { Ideas: ["- [ ] One  #one", "  - note a", "\t- note b", "- [x] Two  #two — PR #3", "- [ ] One again  #one", "  - lost note"], Building: ["- [ ] Three  #three"], Shipped: ["- [ ] Four  #four"] };

  sameCase("a move to a literal heading with --pr", plain(busy), (f) => [f.b, "one", "Shipped", "--pr", "42"]);
  sameCase("a move inside the same column", plain(busy), (f) => [f.b, "three", "Building"]);
  sameCase("a card created with --title", plain(busy), (f) => [f.b, "new-1", "Spec", "--title", "A [[link|title]] & more"]);
  sameCase("a card created without a title", plain(busy), (f) => [f.b, "new-2", "review"]);
  sameCase("a card that already has a PR", plain(busy), (f) => [f.b, "two", "ship", "--pr", "9"]);
  sameCase("a heading in another case", plain(busy), (f) => [f.b, "four", "READY TO BUILD"]);
  sameCase("the last column, before the settings block", plain(busy), (f) => [f.b, "one", "shipped"]);
  sameCase("an unknown column (exit 3)", plain(busy), (f) => [f.b, "one", "Nowhere"]);
  sameCase("a stage no heading matches (exit 3)", plain(undefined, "## Somewhere\n\n- [ ] One  #one\n"), (f) => [f.b, "one", "building"]);
  sameCase("a missing explicit board (exit 3)", plain(busy), (f) => [join(f.cwd, "Gone.md"), "one", "Ideas"]);
  sameCase("a board that is not Markdown (exit 2)", () => { const d = scratch(); const b = join(d, "x.txt"); writeFileSync(b, "## Ideas\n"); return { cwd: d, cfg: join(d, "nope.yaml"), files: [b], b }; }, (f) => [f.b, "one", "Ideas"]);
  sameCase("a CRLF board", plain(undefined, boardText(busy).replace(/\n/g, "\r\n")), (f) => [f.b, "one", "fix"]);
  sameCase("a board without a final newline, the target column last", plain(undefined, "## Ideas\n- [ ] One  #one\n## Done"), (f) => [f.b, "one", "Done"]);
  sameCase("a board with runs of blank lines", plain(undefined, "## Ideas\n\n\n\n- [ ] One  #one\n\n\n## Done\n\n\n\ntext\n"), (f) => [f.b, "one", "Done"]);
  sameCase("an empty board (exit 3)", plain(undefined, ""), (f) => [f.b, "one", "Done"]);
  sameCase("a relative board path", plain(busy), () => ["Tasks.md", "two", "Fix"]);
  sameCase("a company board, every stage in turn", plain(undefined, companyText), (f) => [f.b, "co", "checkpoint"]);
  for (const stage of Object.keys(KM.DEFAULT_HEADINGS)) {
    sameCase(`stage ${stage} on a pipeline board`, plain(busy), (f) => [f.b, "one", stage]);
    sameCase(`stage ${stage} on a company board`, plain(undefined, companyText), (f) => [f.b, "one", stage]);
  }
  sameCase("auto: resolved from the config", withConfig(busy), () => ["auto", "one", "shipped", "--pr", "7"]);
  sameCase("auto: a per-board column the board lacks falls back", withConfig(busy, { boardColumns: 'ready: "Prêt"' }), () => ["auto", "one", "ready"]);
  sameCase("auto: the global columns mapping", withConfig(busy, { columns: { ready: "building" } }), () => ["auto", "one", "ready"]);
  sameCase("auto: --project", withConfig(busy, {}, null), () => ["auto", "one", "fix", "--project", "demo"]);
  sameCase("auto: no config", () => { const d = scratch(); profile(d, "demo"); return { cwd: d, cfg: join(d, "nope.yaml"), files: [] }; }, () => ["auto", "one", "fix"]);
  sameCase("auto: enabled: false", withConfig(busy, { enabled: false }), () => ["auto", "one", "fix"]);
  sameCase("auto: kanban.enabled: false", withConfig(busy, { kanbanEnabled: false }), () => ["auto", "one", "fix"]);
  sameCase("auto: no profile", withConfig(busy, {}, null), () => ["auto", "one", "fix"]);
  sameCase("auto: project not in boards", withConfig(busy, { project: "other" }), () => ["auto", "one", "fix"]);
  sameCase("auto: board file gone", withConfig(busy, { boardRel: "Demo/Gone.md" }), () => ["auto", "one", "fix"]);
  sameCase("--check, resolved", withConfig(busy), () => ["--check"]);
  sameCase("--check, nothing resolves", withConfig(busy, {}, null), () => ["--check"]);
  sameCase("--check --project", withConfig(busy, {}, null), () => ["--check", "--project", "demo"]);
  sameCase("usage: too few arguments", plain(busy), () => ["auto", "x"]);
  sameCase("usage: no argument", plain(busy), () => []);
  sameCase("usage: unknown flag", plain(busy), (f) => [f.b, "one", "Ideas", "--bogus", "1"]);
  sameCase("usage: a stray word", plain(busy), (f) => [f.b, "one", "Ideas", "stray"]);
  sameCase("usage: --pr without its value", plain(busy), (f) => [f.b, "one", "Ideas", "--pr"]);
  sameCase("usage: --title without its value, after a valid flag", plain(busy), (f) => [f.b, "one", "Ideas", "--pr", "4", "--title"]);
  {
    const cfgDir = scratch();
    mkdirSync(join(cfgDir, "cohorte", "templates"), { recursive: true }); mkdirSync(join(cfgDir, "agents"));
    const inCore = board(join(cfgDir, "cohorte", "templates"), busy);
    const agent = board(join(cfgDir, "agents"), busy, "cohorte-review.md");
    const fx = (b) => () => ({ cwd: cfgDir, cfg: join(cfgDir, "nope.yaml"), files: [b], b });
    sameCase("refused: inside the install", fx(inCore), (f) => [f.b, "one", "Fix"], { env: { CLAUDE_CONFIG_DIR: cfgDir } });
    sameCase("refused: a cohorte-* agent", fx(agent), (f) => [f.b, "one", "Fix"], { env: { CLAUDE_CONFIG_DIR: cfgDir } });
  }
  {
    // A board the .sh moved, then the port, then the .sh again: one format, either way round.
    const d = scratch();
    const b = board(d, busy);
    const copy = join(d, "Copy.md");
    copyFileSync(b, copy);
    sh([b, "one", "Building"]); raw([b, "one", "Review"]); sh([b, "one", "Ideas"]);
    raw([copy, "one", "Building"]); raw([copy, "one", "Review"]); raw([copy, "one", "Ideas"]);
    check("a board moved by the .sh and the port in turn equals one moved by the port alone", read(b) === read(copy), `${read(b)}\n---\n${read(copy)}`);
  }
}

for (const d of tmps) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

if (failures) { console.error(`\ntest-kanban-move: ${failures} of ${count} check(s) failed`); process.exit(1); }
console.log(`\ntest-kanban-move: all checks passed`);
