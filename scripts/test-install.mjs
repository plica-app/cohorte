#!/usr/bin/env node
// Installer + project-wiring tests (bin/cli.js, lib/install.js, lib/project.js).
//
// Every assertion here is a postcondition on what actually lands on disk, run through the
// real CLI in a scratch CLAUDE_CONFIG_DIR + HOME (never the developer's). Several pin
// regressions that once shipped:
//   - install deleted any ~/.claude/commands/{review,build,spec,…}.md, ours or not;
//   - a settings.json that did not parse was replaced by a fresh one (model, env, permissions lost);
//   - any hook whose command ended in `gate.py` was treated as ours and removed;
//   - there was no uninstall, and nothing knew which files the install owned.
//
//   node scripts/test-install.mjs

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";

const root = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const { profileJsonText, parseProfileBlock } = createRequire(import.meta.url)(join(root, "lib", "yaml.js"));
const CLI = join(root, "bin", "cli.js");
const WIN = process.platform === "win32";

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};
const tmps = [];
const scratch = (p = "cohorte-install-") => { const d = mkdtempSync(join(tmpdir(), p)); tmps.push(d); return d; };
const write = (p, s) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s); };
const read = (p) => readFileSync(p, "utf8");
const walk = (dir) => {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]);
};
const treeHash = (dir) => createHash("sha256").update(walk(dir).sort()
  .map((f) => `${relative(dir, f)}\0${read(f)}`).join("\0")).digest("hex");

// A sandbox: a fake HOME with its own ~/.claude. CLAUDE_CONFIG_DIR is what the CLI honours
// on every platform (HOME is ignored by os.homedir() on Windows); HOME is set too so `~`
// expansions in legacy hook commands resolve inside the sandbox.
function sandbox() {
  const home = scratch("cohorte-home-");
  return { home, g: join(home, ".claude") };
}
function cli(sb, ...args) {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    encoding: "utf8",
    env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, CLAUDE_CONFIG_DIR: sb.g,
      COHORTE_NO_VERSION_CHECK: "1", CI: "1" },
    input: "",
  });
  return { status: r.status, out: (r.stdout || "") + (r.stderr || "") };
}
function gitRepo() {
  const d = scratch("cohorte-proj-");
  const git = (...a) => spawnSync("git", ["-C", d, ...a], { encoding: "utf8" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@example.invalid");
  git("config", "user.name", "t");
  git("commit", "-q", "--allow-empty", "-m", "init");
  return { d, git };
}

const commands = readdirSync(join(root, "core/commands")).filter((f) => f.endsWith(".md"));
const fixedAgents = readdirSync(join(root, "core/agents")).filter((f) => f.endsWith(".md") && !f.endsWith(".template.md"));
const workflows = readdirSync(join(root, "core/workflows")).filter((f) => f.endsWith(".js"));
const templates = walk(join(root, "core/templates")).map((f) => relative(join(root, "core/templates"), f));
const shippedScripts = readdirSync(join(root, "scripts"))
  .filter((f, _, all) => f.endsWith(".sh") && !all.includes(`${f}.template`));

// ── A. fresh install ──────────────────────────────────────────────────────────
console.log("install — a fresh machine");
{
  const sb = sandbox();
  const r = cli(sb, "install");
  check("exits 0", r.status === 0, r.out);
  for (const f of commands) check(`commands/${f}`, existsSync(join(sb.g, "commands", f)));
  for (const f of fixedAgents) check(`agents/${f}`, existsSync(join(sb.g, "agents", f)));
  check("fixed agents are namespaced (cohorte-*)", fixedAgents.every((f) => f.startsWith("cohorte-")), fixedAgents.join(","));
  for (const f of workflows) check(`workflows/cohorte-${f}`, existsSync(join(sb.g, "workflows", `cohorte-${f}`)));
  for (const t of templates) check(`cohorte/templates/${t}`, existsSync(join(sb.g, "cohorte", "templates", t)));
  for (const f of ["VERSION", "SCHEMA.md", "PIPELINE.template.md", "cohorte.config.template.yaml",
    "implementer.template.md", "CHANGELOG.md"]) {
    check(`cohorte/pipeline/${f}`, existsSync(join(sb.g, "cohorte", "pipeline", f)));
  }
  const topics = readdirSync(join(root, "profile/schema")).filter((f) => f.endsWith(".md"));
  check("the schema topic files ship (one per section, indexed by SCHEMA.md)", topics.length > 10
    && topics.every((f) => read(join(sb.g, "cohorte/pipeline/schema", f)) === read(join(root, "profile/schema", f))), topics.join(","));
  check("a rendered command cites a schema topic file that is installed", (() => {
    const m = read(join(sb.g, "commands/cohorte-build.md")).match(/<core>\/pipeline\/schema\/([a-z0-9-]+\.md)/);
    return m && existsSync(join(sb.g, "cohorte/pipeline/schema", m[1]));
  })());
  check("VERSION is the package version", read(join(sb.g, "cohorte/pipeline/VERSION")).trim() === pkg.version);
  for (const s of shippedScripts) {
    const p = join(sb.g, "cohorte", "pipeline", "scripts", s);
    check(`shipped script ${s}`, existsSync(p));
    if (!WIN && existsSync(p)) check(`${s} is executable`, (statSync(p).mode & 0o111) !== 0);
  }
  check("per-project scripts ship as templates only",
    ["new-feature", "remove-feature"].every((n) => existsSync(join(sb.g, `cohorte/pipeline/scripts/${n}.cjs.template`))
      && ["cjs", "sh", "sh.template"].every((x) => !existsSync(join(sb.g, `cohorte/pipeline/scripts/${n}.${x}`)))));
  check("…with the library they call", existsSync(join(sb.g, "cohorte/pipeline/scripts/lib/isolation.cjs")));
  check("the gate and the project wiring lib ship in the core",
    existsSync(join(sb.g, "cohorte/hooks/gate.py")) && existsSync(join(sb.g, "cohorte/hooks/gate.cjs")) && existsSync(join(sb.g, "cohorte/lib/project.js")));
  check("…with the parser sync needs for .claude/profile.json, next to it",
    read(join(sb.g, "cohorte/lib/yaml.js")) === read(join(root, "lib/yaml.js")));
  check("no bytecode cache rides along", !walk(sb.g).some((f) => /__pycache__|\.pyc$/.test(f)));
  check("the user config is seeded", existsSync(join(sb.g, "cohorte.config.yaml")));
  check("no settings.json is written machine-wide (the gate is per project)", !existsSync(join(sb.g, "settings.json")));
  // `Library/` is macOS's own Python bytecode cache (the CLI probes python3), not ours.
  check("nothing lands in HOME outside ~/.claude",
    readdirSync(sb.home).every((n) => n === ".claude" || n === "Library"), readdirSync(sb.home).join(","));
  check("nothing generic is written (no ~/.claude/templates, pipeline/, hooks/)",
    ["templates", "pipeline", "hooks"].every((d) => !existsSync(join(sb.g, d))));
  const manifest = JSON.parse(read(join(sb.g, "cohorte/manifest.json")));
  const installed = walk(sb.g).map((f) => relative(sb.g, f).split("\\").join("/"))
    .filter((f) => f !== "cohorte/manifest.json" && f !== "cohorte.config.yaml");
  check("the manifest lists exactly the installed files",
    JSON.stringify(Object.keys(manifest.files).sort()) === JSON.stringify(installed.sort()));
  const build = read(join(sb.g, "commands/cohorte-build.md"));
  check("a rendered command keeps its model pin", /^model: sonnet$/m.test(build));
  check("a rendered command resolves its tokens in a preamble", build.includes("> - `<core>` =") && build.includes("<sync>"));
  // On Windows the shell tool may be PowerShell: 5.1 does not expand `~`, and Claude Code refuses `$HOME` in an argument
  const full = join(sb.g, "cohorte").split("\\").join("/");
  const legend = (f, token) => (read(join(sb.g, f)).match(new RegExp(`^> - \`<${token}>\` = \`([^\`]+)\``, "m")) || [])[1];
  check(`the paths a rendered command gives are ones this OS's shells take: ${WIN ? "in full" : "from the home folder"}`,
    legend("commands/cohorte-build.md", "core") === (WIN ? full : "~/.claude/cohorte") && legend("agents/cohorte-release.md", "core") === legend("commands/cohorte-build.md", "core")
      && legend("commands/cohorte-build.md", "sync") === (WIN ? `node "${full}/lib/project.js" sync .` : 'node "$HOME/.claude/cohorte/lib/project.js" sync .'), legend("commands/cohorte-build.md", "sync"));
  check("…the surface agents' template names no folder of this machine: they are committed with a project",
    legend("cohorte/pipeline/implementer.template.md", "core") === "~/.claude/cohorte" && !read(join(sb.g, "cohorte/pipeline/implementer.template.md")).includes(full));
  check("…and the review workflow holds the core's path: nothing for an agent to look up in a shell",
    read(join(sb.g, "workflows/cohorte-review.js")).includes(`const CORE = "${WIN ? full : "~/.claude/cohorte"}"`));
  check("no capability conditional survives a render", !walk(sb.g).some((f) => /\.md$/.test(f) && read(f).includes("<!-- cohorte:")));
  check("the implementer template stays a template (no agent of that name)",
    !existsSync(join(sb.g, "agents/implementer.template.md")));

  // ── B. idempotence ──────────────────────────────────────────────────────────
  const before = treeHash(sb.g);
  const again = cli(sb, "update");
  check("update exits 0", again.status === 0, again.out);
  check("a second run writes nothing", /\(0 written/.test(again.out), again.out);
  check("…and leaves the tree byte-identical", treeHash(sb.g) === before);
}

// ── C. ownership ──────────────────────────────────────────────────────────────
console.log("install — never touches what it does not own");
{
  const sb = sandbox();
  const mine = {
    "commands/review.md": "my own review command\n",
    "commands/build.md": "my build notes\n",
    "agents/review.md": "---\nname: review\n---\nmy reviewer\n",
    "agents/helper.md": "mine\n",
    "templates/spec.template.md": "my template\n",
    "workflows/review.js": "export const meta = { name: 'mine' }\n",
  };
  for (const [rel, s] of Object.entries(mine)) write(join(sb.g, rel), s);
  const settings = { model: "opus", env: { A: "1" }, permissions: { allow: ["Bash(ls)"] },
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "python3 ~/tools/gate.py" }] }] } };
  write(join(sb.g, "settings.json"), JSON.stringify(settings, null, 2));
  const settingsBefore = read(join(sb.g, "settings.json"));
  check("install exits 0", cli(sb, "install").status === 0);
  for (const [rel, s] of Object.entries(mine)) check(`your ${rel} is untouched`, existsSync(join(sb.g, rel)) && read(join(sb.g, rel)) === s);
  check("settings.json (with another tool's gate.py hook) is byte-identical", read(join(sb.g, "settings.json")) === settingsBefore);

  // A file of OURS the user edited is backed up before being refreshed.
  const ours = join(sb.g, "commands/cohorte-build.md");
  writeFileSync(ours, read(ours) + "\nmy local tweak\n");
  const r = cli(sb, "update");
  check("an edited cohorte file is refreshed", !read(ours).includes("my local tweak"));
  const backups = walk(join(sb.g, "cohorte/backup")).filter((f) => f.endsWith("cohorte-build.md"));
  check("…after a backup of the edited copy", backups.length === 1 && read(backups[0]).includes("my local tweak"), r.out);
  check("…and the run says so", /differed from what cohorte installed/.test(r.out), r.out);
}

// ── D. a broken settings.json aborts, untouched ───────────────────────────────
console.log("install — refuses to run on a settings.json it cannot parse");
{
  const sb = sandbox();
  const broken = '{\n  "model": "opus",\n  "permissions": {"allow": ["Bash(ls)"]},\n}\n';
  write(join(sb.g, "settings.json"), broken);
  const r = cli(sb, "install");
  check("exits non-zero", r.status === 1, r.out);
  check("names the file and says nothing was rewritten", /settings\.json is not valid JSON/.test(r.out), r.out);
  check("the file is byte-identical", read(join(sb.g, "settings.json")) === broken);
  check("nothing was installed", !existsSync(join(sb.g, "cohorte")) && !existsSync(join(sb.g, "commands")));
}

// ── D2. an install that fails half-way is rolled back ─────────────────────────
console.log("install — a failure half-way is rolled back");
{
  const sb = sandbox();
  check("first install exits 0", cli(sb, "install").status === 0);
  // An earlier file the update will rewrite (an edit of ours), then a path that cannot be
  // written later in the same run (a directory where cohorte-spec.md goes).
  const build = join(sb.g, "commands/cohorte-build.md");
  writeFileSync(build, "edited\n");
  const spec = join(sb.g, "commands/cohorte-spec.md");
  rmSync(spec);
  mkdirSync(spec);
  const r = cli(sb, "update");
  check("the failing update exits 1 and says it rolled back", r.status === 1 && /rolled back/.test(r.out), r.out);
  check("the file it had already rewritten is back as it was", read(build) === "edited\n");
  rmSync(spec, { recursive: true });
  const ok = cli(sb, "update");
  check("once the obstacle is gone, the update completes", ok.status === 0 && !read(build).startsWith("edited"), ok.out);
  check("…and the edited copy was backed up first",
    walk(join(sb.g, "cohorte/backup")).some((f) => f.endsWith("cohorte-build.md") && read(f) === "edited\n"));
}

// ── D3. a script of the version before is running during the update ────────────
if (!WIN) {
  console.log("update — a shell script that is running keeps reading its own text");
  const sb = sandbox();
  cli(sb, "install");
  const sh = join(sb.g, "cohorte/pipeline/scripts/preflight.sh");
  const [started, go, done] = ["started", "go", "done"].map((n) => join(sb.home, n));
  // (a shell goes back to its file after each command, at the place it had reached)
  writeFileSync(sh, `#!/bin/bash\n: > '${started}'\nwhile [ ! -e '${go}' ]; do sleep 0.05; done\necho whole > '${done}'\nexit 7\n`);
  chmodSync(sh, 0o755);
  // a file reached through a link, and one whose mode its owner changed
  const real = join(sb.home, "shared-build.md"); const linked = join(sb.g, "commands/cohorte-build.md");
  writeFileSync(real, "edited\n"); rmSync(linked); symlinkSync(real, linked);
  const kept = join(sb.g, "commands/cohorte-fix.md"); writeFileSync(kept, "edited\n"); chmodSync(kept, 0o660);
  const running = spawn(sh, [], { stdio: "ignore" });
  const code = new Promise((res) => running.once("exit", res));
  for (let k = 0; k < 200 && !existsSync(started); k++) await new Promise((res) => setTimeout(res, 50));
  const u = cli(sb, "update");
  writeFileSync(go, "");
  check("the running script ends as it was written, whatever the update put at its name",
    u.status === 0 && await code === 7 && existsSync(done) && read(done) === "whole\n" && read(sh) === read(join(root, "scripts/preflight.sh")), `${await code} ${u.out}`);
  check("…the new file is executable", (statSync(sh).mode & 0o777) === 0o755, (statSync(sh).mode & 0o777).toString(8));
  check("…a link stays a link, and the file it leads to is updated", lstatSync(linked).isSymbolicLink() && read(real) !== "edited\n");
  check("…a file keeps its mode", (statSync(kept).mode & 0o777) === 0o660 && read(kept) !== "edited\n", (statSync(kept).mode & 0o777).toString(8));
  check("…and nothing is left beside them", !walk(sb.g).some((f) => f.endsWith(".tmp")));
}

// ── F. files retired between versions ─────────────────────────────────────────
console.log("update — retires files the previous version installed");
{
  const sb = sandbox();
  cli(sb, "install");
  const mpath = join(sb.g, "cohorte/manifest.json");
  const m = JSON.parse(read(mpath));
  const sha = (s) => createHash("sha256").update(s).digest("hex");
  write(join(sb.g, "cohorte/pipeline/scripts/retired.sh"), "old\n");
  write(join(sb.g, "commands/cohorte-retired.md"), "old\n");
  m.files["cohorte/pipeline/scripts/retired.sh"] = sha("old\n");
  m.files["commands/cohorte-retired.md"] = sha("something else\n"); // = modified since install
  writeFileSync(mpath, JSON.stringify(m));
  const r = cli(sb, "update");
  check("an unmodified retired file is removed", !existsSync(join(sb.g, "cohorte/pipeline/scripts/retired.sh")), r.out);
  check("a modified retired file is kept", existsSync(join(sb.g, "commands/cohorte-retired.md")));
  check("…and reported", /kept commands\/cohorte-retired\.md/.test(r.out), r.out);
}

// ── G. uninstall ──────────────────────────────────────────────────────────────
console.log("uninstall — removes exactly what install wrote");
{
  const sb = sandbox();
  write(join(sb.g, "commands/notes.md"), "mine\n");
  write(join(sb.g, "settings.json"), '{"model":"opus"}\n');
  cli(sb, "install");
  const edited = join(sb.g, "commands/cohorte-spec.md");
  writeFileSync(edited, read(edited) + "\nmine\n");
  const r = cli(sb, "uninstall");
  check("exits 0", r.status === 0, r.out);
  const left = walk(sb.g).map((f) => relative(sb.g, f).split("\\").join("/")).sort();
  check("only your files, your config and your edited copy remain",
    JSON.stringify(left) === JSON.stringify(["cohorte.config.yaml", "commands/cohorte-spec.md", "commands/notes.md", "settings.json"]),
    left.join(", "));
  check("…and the edited copy is reported", /kept commands\/cohorte-spec\.md/.test(r.out), r.out);
  const p = cli(sb, "uninstall", "--purge");
  check("--purge also removes the config", p.status === 0 && !existsSync(join(sb.g, "cohorte.config.yaml")));
}

// The one registration sync writes, on every OS.
const SHELLS = "Bash|PowerShell|Monitor|Task|Agent";
const REGISTERED = { type: "command", command: "node", args: ["${CLAUDE_PROJECT_DIR}/.claude/hooks/cohorte-gate.cjs"], onFailure: "block" };
/** Runs a registered hook as Claude Code does: the placeholder substituted, no shell. */
const runHook = (h, dir, payload, o = {}) => spawnSync(h.command, h.args.map((a) => a.replace("${CLAUDE_PROJECT_DIR}", dir)), {
  input: JSON.stringify({ hook_event_name: "PreToolUse", permission_mode: "default", ...payload }), env: { ...process.env, CLAUDE_PROJECT_DIR: dir }, encoding: "utf8", ...o });

// ── H. sync — one project ─────────────────────────────────────────────────────
console.log("sync — wires one project");
{
  const sb = sandbox();
  cli(sb, "install");
  const { d, git } = gitRepo();
  write(join(d, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["Bash(npm test:*)"] },
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node my-lint.js" }] }] } }, null, 2));
  const r = cli(sb, "sync", d);
  check("exits 0", r.status === 0, r.out);
  check("the gate and its launcher are copied into the repo", ["py", "cjs"].every((x) =>
    read(join(d, `.claude/hooks/cohorte-gate.${x}`)) === read(join(root, `core/hooks/gate.${x}`))));
  check("…and both are in the list to commit", /Commit .*cohorte-gate\.py, \.claude\/hooks\/cohorte-gate\.cjs/.test(r.out), r.out);
  const s = JSON.parse(read(join(d, ".claude/settings.json")));
  const groups = s.hooks.PreToolUse;
  const gateGroups = groups.filter((g) => g.hooks.some((h) => String(h.args).includes("cohorte-gate.cjs")));
  check("registered for the shell tools and dispatches, and Write|Edit|MultiEdit|NotebookEdit",
    JSON.stringify(gateGroups.map((g) => g.matcher)) === JSON.stringify([SHELLS, "Write|Edit|MultiEdit|NotebookEdit"]));
  check("project-relative, no shell, fail-closed", gateGroups.every((g) => JSON.stringify(g.hooks) === JSON.stringify([REGISTERED])));
  check("your hook and permissions are kept",
    groups.some((g) => g.hooks.some((h) => h.command === "node my-lint.js")) && s.permissions.allow.includes("Bash(npm test:*)"));
  const ptr = JSON.parse(read(join(d, ".claude/pipeline.json")));
  check("pointer names the core version, no mode", ptr.core_version === pkg.version && !("mode" in ptr));
  const ignore = read(join(d, ".gitignore"));
  check(".gitignore covers the local artifacts",
    [".claude/preflight.ok", ".claude/pipeline-metrics.jsonl", "specs/reports/"].every((l) => ignore.includes(l)));
  check("specs/_template.md is seeded", existsSync(join(d, "specs/_template.md")));
  check("no PIPELINE.md ⇒ no .claude/profile.json, and sync says so",
    !existsSync(join(d, ".claude/profile.json")) && /profile\.json not written/.test(r.out), r.out);
  const again = cli(sb, "sync", d);
  check("a second sync changes nothing", /already in sync/.test(again.out), again.out);

  // The copied gate actually runs: an ordinary command in a project with no gate config.
  const g = runHook(gateGroups[0].hooks[0], d, { tool_name: "Bash", tool_input: { command: "ls" }, cwd: d });
  check("the committed gate runs and lets `ls` through", g.status === 0 && !/deny/.test(g.stdout || ""), (g.stderr || "") + (g.stdout || ""));

  // What Claude Code runs is what settings.json holds, with CLAUDE_PROJECT_DIR set and the payload on
  // stdin — from whatever cwd the session is in. A crash on any payload shape would block every call of that kind.
  {
    const spaced = join(scratch("cohorte-sp-"), "with space", "proj");
    mkdirSync(spaced, { recursive: true });
    spawnSync("git", ["-C", spaced, "init", "-q", "-b", "main"]);
    cli(sb, "sync", spaced);
    write(join(spaced, ".claude/gate-config.json"), JSON.stringify({ deny: ["git push --force"] }));
    const reg = Object.fromEntries(JSON.parse(read(join(spaced, ".claude/settings.json"))).hooks.PreToolUse
      .map((g) => [g.matcher, g.hooks[0]]));
    const hook = (matcher, tool_name, tool_input) => {
      const r = runHook(reg[matcher], spaced, { tool_name, tool_input, cwd: tmpdir() }, { cwd: tmpdir() });
      const out = (r.stdout || "").trim();
      return { status: r.status, decision: out ? JSON.parse(out).hookSpecificOutput.permissionDecision : "allow", err: r.stderr };
    };
    const cases = [
      [SHELLS, "Bash", { command: "ls" }, "allow"],
      [SHELLS, "Bash", { command: "git push --force" }, "deny"],
      [SHELLS, "Monitor", { command: "git push --force", description: "x", timeout_ms: 1000 }, "deny"],
      [SHELLS, "PowerShell", { command: "Get-ChildItem" }, "allow"],
      [SHELLS, "PowerShell", { command: "& git push --force" }, "deny"],
      [SHELLS, "Agent", { subagent_type: "backend", prompt: "x" }, "allow"],
      ["Write|Edit|MultiEdit|NotebookEdit", "Write", { file_path: join(spaced, "src/a.ts"), content: "x" }, "allow"],
      ["Write|Edit|MultiEdit|NotebookEdit", "MultiEdit", { file_path: join(spaced, "src/a.ts"), edits: [{ old_string: "a", new_string: "b" }] }, "allow"],
      ["Write|Edit|MultiEdit|NotebookEdit", "Edit", { file_path: join(spaced, ".claude/gate-config.json"), old_string: "a", new_string: "b" }, "ask"],
    ];
    for (const [m, tool, input, want] of cases) {
      const r = hook(m, tool, input);
      check(`registered command, path with a space, foreign cwd: ${tool} ${want}`,
        r.status === 0 && r.decision === want, `rc=${r.status} ${r.decision} ${r.err}`);
    }
  }

  // Broken settings: abort, untouched.
  const broken = '{"hooks": {,}}';
  writeFileSync(join(d, ".claude/settings.json"), broken);
  const b = cli(sb, "sync", d);
  check("an invalid project settings.json aborts the sync", b.status === 1 && /not valid JSON/.test(b.out), b.out);
  check("…and is left byte-identical", read(join(d, ".claude/settings.json")) === broken);
  git("status");
}

// ── H1. sync — .claude/profile.json, through the INSTALLED project.js ─────────
// `<sync>` in every prompt is `node <core>/lib/project.js sync .` — the copy the installer wrote,
// not the source tree — so this block runs exactly that file.
console.log("sync — writes .claude/profile.json (the installed <sync>)");
{
  const sb = sandbox();
  cli(sb, "install");
  const { d, git } = gitRepo();
  const installedSync = (...a) => {
    const r = spawnSync(process.execPath, [join(sb.g, "cohorte/lib/project.js"), "sync", d, ...a], {
      encoding: "utf8", env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, CLAUDE_CONFIG_DIR: sb.g },
    });
    return { status: r.status, out: (r.stdout || "") + (r.stderr || "") };
  };
  const md = (surfaces) => "# Profile\n\n```yaml pipeline-profile\nname: demo\nvcs:\n  default_branch: main\n"
    + "surfaces:\n" + surfaces.map((k) => `  - key: ${k}\n    path: apps/${k}\n    agent: ${k}\n    tools: [Read, Edit]\n`).join("")
    + "gate:\n  deny: [\"rm -rf /\"]  # never\n```\n\n## Conventions\n\nprose\n";
  write(join(d, "PIPELINE.md"), md(["web"]));
  let r = installedSync();
  const pj = join(d, ".claude/profile.json");
  check("installed project.js exits 0", r.status === 0, r.out);
  check("writes .claude/profile.json = the parsed machine block",
    existsSync(pj) && JSON.stringify(JSON.parse(read(pj))) === JSON.stringify(parseProfileBlock(read(join(d, "PIPELINE.md")))), r.out);
  check("…byte-identical to the shared serializer doctor compares with", read(pj) === profileJsonText(read(join(d, "PIPELINE.md"))));
  check("…and asks for it to be committed", /Commit .*\.claude\/profile\.json/.test(r.out), r.out);
  check("profile.json is not gitignored (it is committed)", (() => {
    const c = spawnSync("git", ["-C", d, "check-ignore", "-q", ".claude/profile.json"]);
    return c.status === 1;
  })());
  check("a second sync is a no-op", /already in sync/.test(installedSync().out));
  const pjCheck = () => {
    const out = cli(sb, "doctor", d, "--json").out;
    try { return JSON.parse(out).checks.find((c) => c.id === "profile-json") || {}; } catch { return { detail: out }; }
  };
  let pc = pjCheck();
  check("doctor: fresh but uncommitted ⇒ warn naming the commit", pc.status === "warn" && /not committed/.test(pc.detail), JSON.stringify(pc));
  git("add", ".claude/profile.json"); git("commit", "-q", "-m", "profile");
  pc = pjCheck();
  check("doctor: committed and matching ⇒ ok", pc.status === "ok", JSON.stringify(pc));

  writeFileSync(join(d, "PIPELINE.md"), read(join(d, "PIPELINE.md")).replace("prose", "more prose"));
  check("a prose-only edit changes nothing", /already in sync/.test(installedSync().out));

  writeFileSync(join(d, "PIPELINE.md"), md(["web", "api"]));
  pc = pjCheck();
  check("doctor: machine block edited, not re-synced ⇒ warn, fix is cohorte sync",
    pc.status === "warn" && /sync/.test(pc.fix || ""), JSON.stringify(pc));
  r = installedSync();
  check("a machine-block edit regenerates it (a new surface reaches the agents)",
    /updated \.claude\/profile\.json/.test(r.out) && JSON.parse(read(pj)).surfaces.map((s) => s.key).join() === "web,api", r.out);

  const good = read(pj);
  writeFileSync(join(d, "PIPELINE.md"), "# no block any more\n");
  r = installedSync();
  check("an unparseable PIPELINE.md writes nothing, says so, keeps the old file",
    r.status === 0 && /no parseable/.test(r.out) && /may be stale/.test(r.out) && read(pj) === good, r.out);

  // The lazy require: a core missing yaml.js still wires the gate.
  rmSync(join(sb.g, "cohorte/lib/yaml.js"));
  writeFileSync(join(d, "PIPELINE.md"), md(["web"]));
  r = installedSync();
  check("yaml.js missing ⇒ the gate is still wired, profile.json skipped with a reason",
    r.status === 0 && /yaml\.js missing/.test(r.out) && existsSync(join(d, ".claude/hooks/cohorte-gate.py")), r.out);

  const u = cli(sb, "uninstall", "--project", d);
  check("uninstall --project removes .claude/profile.json", u.status === 0 && !existsSync(pj), u.out);
  git("status");
}

// ── H1b. sync — a project an older cohorte wired ─────────────────────────────
console.log("sync — replaces the registration of an older cohorte");
for (const [what, old] of [["the shell line", { type: "command", command: 'python3 "$CLAUDE_PROJECT_DIR/.claude/hooks/cohorte-gate.py"', onFailure: "block" }],
  ["gate.hook_form: exec", { type: "command", command: "python3", args: ["${CLAUDE_PROJECT_DIR}/.claude/hooks/cohorte-gate.py"], onFailure: "block" }]]) {
  const sb = sandbox();
  cli(sb, "install");
  const { d } = gitRepo();
  const mine = { type: "command", command: "node my-lint.js" };
  write(join(d, "PIPELINE.md"), "```yaml pipeline-profile\nname: x\ngate:\n  hook_form: exec\n```\n");
  write(join(d, ".claude/settings.json"), JSON.stringify({ hooks: { PreToolUse: [
    { matcher: "Bash|Task|Agent", hooks: [mine, old] }, { matcher: "Write|Edit|MultiEdit|NotebookEdit", hooks: [old] }] } }));
  const r = cli(sb, "sync", d);
  const text = () => read(join(d, ".claude/settings.json"));
  const groups = () => JSON.parse(text()).hooks.PreToolUse;
  check(`${what} ⇒ replaced by the one form, your hook in the same group kept`, r.status === 0 && JSON.stringify(groups()) === JSON.stringify([
    { matcher: "Bash|Task|Agent", hooks: [mine] }, { matcher: SHELLS, hooks: [REGISTERED] }, { matcher: "Write|Edit|MultiEdit|NotebookEdit", hooks: [REGISTERED] }]), r.out + text());
  check("…gate.hook_form in the profile is said to have no effect", /gate\.hook_form has no effect/.test(r.out), r.out);
  const before = text();
  check("…a second sync changes nothing", cli(sb, "sync", d).status === 0 && text() === before);
  const gateLine = cli(sb, "doctor", d).out.split("\n").find((l) => /Gate hook/.test(l)) || "";
  check("…doctor has only 'not committed' left to say", /not committed/.test(gateLine) && !/not registered|does not cover|older|2×/.test(gateLine), gateLine);
}

// audit CFG-DEFAULT-BRANCH-TWO-KEYS: the protected branch had two keys (vcs.default_branch, which the engine and
// ship-check merge into, and gate.default_branch, which the gate protects) and doctor looked at one. A repo on
// `develop` whose gate block kept the template's `main` left develop ungated, or drifted for ever.
console.log("doctor — the gate protects the branch the PRs merge into");
{
  const sb = sandbox();
  cli(sb, "install");
  const { d } = gitRepo();
  const md = (gateBranch) => "# Profile\n\n```yaml pipeline-profile\nname: demo\nvcs:\n  default_branch: develop\n"
    + "surfaces:\n  - key: web\n    path: apps/web\n    agent: web\n    tools: [Read, Edit]\n"
    + "gate:\n" + (gateBranch ? `  default_branch: ${gateBranch}\n` : "") + "  deny: [\"rm -rf /\"]\n```\n";
  const gate = (pipeline, cfgBranch) => {
    write(join(d, "PIPELINE.md"), pipeline);
    write(join(d, ".claude/gate-config.json"), JSON.stringify({ deny: ["rm -rf /"], default_branch: cfgBranch }));
    const out = cli(sb, "doctor", d, "--json").out;
    try { return JSON.parse(out).checks.find((c) => c.id === "gate") || {}; } catch { return { detail: out }; }
  };
  let g = gate(md("main"), "main");
  check("gate.default_branch ≠ vcs.default_branch ⇒ warn naming both, even when gate-config mirrors the gate block",
    g.status === "warn" && /gate\.default_branch/.test(g.detail) && /vcs\.default_branch/.test(g.detail) && /develop/.test(g.detail), JSON.stringify(g));
  g = gate(md(null), "develop");
  check("no gate.default_branch ⇒ vcs.default_branch is the one gate-config must carry", g.status === "ok", JSON.stringify(g));
  g = gate(md(null), "main");
  check("…and a gate-config still on main is a drift", g.status === "warn" && /default_branch/.test(g.detail), JSON.stringify(g));
  g = gate(md("develop"), "develop");
  check("both keys equal and mirrored ⇒ ok", g.status === "ok", JSON.stringify(g));
}

console.log("doctor — folder trust (project allow rules are ignored under claude -p until trusted)");
{
  const sb = sandbox();
  cli(sb, "install");
  const { d } = gitRepo();
  write(join(d, "PIPELINE.md"), "```yaml pipeline-profile\nname: x\n```\n");
  cli(sb, "sync", d);
  const trust = () => JSON.parse(cli(sb, "doctor", d, "--json").out).checks.find((c) => c.id === "trust");
  check("no user store ⇒ skip", trust().status === "skip", JSON.stringify(trust()));
  const store = join(sb.g, ".claude.json");
  write(store, JSON.stringify({ projects: { [d]: { hasTrustDialogAccepted: false } } }));
  const untrusted = trust();
  check("untrusted ⇒ warn, naming -p and the fix", untrusted.status === "warn" && /claude -p/.test(untrusted.detail) && /trust dialog/.test(untrusted.fix || ""), JSON.stringify(untrusted));
  write(store, JSON.stringify({ projects: { [dirname(d)]: { hasTrustDialogAccepted: true } } }));
  const parent = trust();
  check("a trusted parent folder counts", parent.status === "ok" && /through/.test(parent.detail), JSON.stringify(parent));
}

// ── H1b. the pipeline's scripts, from a virgin install ───────────────────────
// Every caller writes `node <core>/pipeline/scripts/<name>.cjs`. A module a script requires and the installer
// forgets only shows on a machine where the package is not around: so each installed file is started from there.
console.log("install — the pipeline's scripts run from the installed folder alone");
{
  const sb = sandbox();
  cli(sb, "install");
  const dir = join(sb.g, "cohorte", "pipeline", "scripts");
  const names = readdirSync(dir).filter((n) => n.endsWith(".cjs")).sort();
  check("the eight scripts are installed", names.map((n) => n.slice(0, -4)).join()
    === "feature-diff,journal-count,kanban-move,phase-clock,preflight,secret-scan,ship-check,verify-run", names.join());
  const helpers = walk(join(dir, "lib")).filter((f) => f.endsWith(".cjs"));
  const src = readdirSync(join(root, "scripts", "lib")).filter((n) => n.endsWith(".cjs"));
  check("…with every helper of scripts/lib", helpers.length === src.length, `${helpers.length} of ${src.length}`);
  // one process per file: a require that fails, or that reaches out of the install, is named
  const probe = `const M=require("node:module"),fs=require("node:fs"),path=require("node:path");
    const base=fs.realpathSync(process.argv[1])+path.sep;const orig=M._resolveFilename;const out=[];
    M._resolveFilename=function(...a){const r=orig.apply(this,a);if(path.isAbsolute(r)&&!fs.realpathSync(r).startsWith(base))out.push(r);return r;};
    const m=require(process.argv[2]);if(!m||!Object.keys(m).length)out.push("exports nothing");
    if(out.length){console.error(out.join("\\n"));process.exit(1);}`;
  for (const f of [...names.map((n) => join(dir, n)), ...helpers]) {
    const r = spawnSync(process.execPath, ["-e", probe, join(sb.g, "cohorte"), f], { cwd: sb.home, encoding: "utf8" });
    check(`${relative(dir, f).split("\\").join("/")} loads, from the install only`, r.status === 0, (r.stderr || "").slice(0, 400));
  }
  // the lazy requires: each script really runs, far enough to need its helpers
  const { d, git } = gitRepo();
  write(join(d, "a.txt"), "a\n");
  git("add", "-A"); git("commit", "-q", "-m", "init");
  const run = (name, ...a) => spawnSync(process.execPath, [join(dir, `${name}.cjs`), ...a], { cwd: d, encoding: "utf8",
    env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, CLAUDE_CONFIG_DIR: sb.g } });
  const outcome = (r) => `${r.status} ${r.stdout}${r.stderr}`.slice(0, 400);
  const pre = run("preflight", "specs/reports/x.txt", "node --version");
  check("preflight.cjs runs a command and stamps", pre.status === 0 && existsSync(join(d, ".claude/preflight.ok")), outcome(pre));
  const fd = run("feature-diff", "--base", "HEAD", "--digest");
  check("feature-diff.cjs prints a digest", fd.status === 0 && /^[0-9a-f]{16}$/.test(fd.stdout.trim()), outcome(fd));
  const kb = run("kanban-move", "--check", "--project", "x");
  check("kanban-move.cjs reads the machine config (the core's own yaml parser)", kb.status === 0 && /^kanban: /.test(kb.stdout), outcome(kb));
  const pc = run("phase-clock", "start", "x", "fix");
  check("phase-clock.cjs prints the epoch", pc.status === 0 && /^\d+$/.test(pc.stdout.trim()), outcome(pc));
  const jc = run("journal-count", ".");
  check("journal-count.cjs runs", jc.status === 0, outcome(jc));
  const sc = run("ship-check", "x", "--json");
  check("ship-check.cjs answers", sc.status === 1 && JSON.parse(sc.stdout).schema === "cohorte.ship-check/1", outcome(sc));
  const vr = run("verify-run", "stop", "x");
  check("verify-run.cjs answers", !/Cannot find module/.test(vr.stderr) && vr.status !== null, outcome(vr));
  const ss = run("secret-scan", "gitleaks", "--default", "no-such-branch");
  check("secret-scan.cjs without a base ⇒ exit 2, never a pass", ss.status === 2, outcome(ss));
}

// ── H1c. a project from before the Node scripts ──────────────────────────────
console.log("sync and doctor — agents that still call the .sh scripts");
{
  const sb = sandbox();
  cli(sb, "install");
  const { d } = gitRepo();
  const agent = (ext, pre) => `---\nname: backend\n---\nRun ${pre}~/.claude/cohorte/pipeline/scripts/feature-diff.${ext} --default main --numstat\n`;
  write(join(d, ".claude/agents/backend.md"), agent("sh", ""));
  write(join(d, ".claude/agents/web.md"), agent("cjs", "node "));
  const oldRule = "Bash(~/.claude/cohorte/pipeline/scripts/feature-diff.sh:*)";
  write(join(d, ".claude/settings.json"), JSON.stringify({ permissions: { allow: [oldRule] } }));
  const r = cli(sb, "sync", d);
  check("sync names the agent, why, and /cohorte-update — and still succeeds",
    r.status === 0 && /backend\.md still call the \.sh scripts/.test(r.out) && /\/cohorte-update/.test(r.out) && !/web\.md/.test(r.out), r.out);
  const allow = JSON.parse(read(join(d, ".claude/settings.local.json"))).permissions.allow;
  check("…the old allow rule is kept (with the machine's others), the new one is there", allow.includes(oldRule) && allow.includes("Bash(node ~/.claude/cohorte/pipeline/scripts/feature-diff.cjs:*)"));
  write(join(d, ".claude/agents/backend.md"), agent("cjs", "node "));
  write(join(d, ".claude/agents/web.md"), `${agent("cjs", "node ")}> - \`<core>\` = \`~/.claude-work/cohorte\` — the assets\n`);
  write(join(d, ".claude/agents/backend.md"), `${agent("cjs", "node ")}> - \`<core>\` = \`~/.claude/cohorte\` — the assets\n`);
  const machine = cli(sb, "sync", d);
  check("an agent that names the cohorte folder of one machine is named too, not the others",
    machine.status === 0 && /web\.md — cohorte's folder is written in there/.test(machine.out) && !/backend\.md/.test(machine.out), machine.out);
  write(join(d, ".claude/agents/web.md"), agent("cjs", "node "));
  const again = cli(sb, "sync", d);
  check("…and says nothing once they are rendered again", again.status === 0 && !/\.sh scripts/.test(again.out), again.out);
  write(join(d, "PIPELINE.md"), "```yaml pipeline-profile\nname: x\ncommands:\n  security:\n    - \"bash ~/.claude/cohorte/pipeline/scripts/feature-diff.sh --default main --patch | gitleaks stdin --redact\"\n    - \"node ~/.claude/cohorte/pipeline/scripts/secret-scann.cjs gitleaks\"\n```\n");
  const cmds = cli(sb, "sync", d);
  check("a command of the profile that calls one is named too, with the line to write",
    cmds.status === 0 && cmds.out.includes("commands.security[0] to `node ~/.claude/cohorte/pipeline/scripts/feature-diff.cjs --default main --patch | gitleaks stdin --redact`"), cmds.out);
  check("…and a script that does not exist", /commands\.security\[1\] calls secret-scann\.cjs, which cohorte does not ship/.test(cmds.out), cmds.out);
}

// ── H1c2. cohorte's own files under the project's lint; the agents' template of an install elsewhere ──────────
console.log("sync — a project whose lint may read cohorte's files; an install in another Claude folder");
{
  const sb = sandbox();
  cli(sb, "install");
  const { d } = gitRepo();
  write(join(d, "eslint.config.js"), "export default [];\n");
  write(join(d, "package.json"), JSON.stringify({ devDependencies: { prettier: "3" } }));
  const first = cli(sb, "sync", d);
  check("sync says once, when it adds the .cjs, which tools to tell", first.status === 0 && /ESLint and Prettier: a check that reads the whole repository/.test(first.out), first.out);
  check("…and not again", !/whole repository/.test(cli(sb, "sync", d).out));
  const plain = gitRepo().d;
  check("…nor in a project that has none", !/whole repository/.test(cli(sb, "sync", plain).out));

  const other = sandbox(); other.g = join(other.home, ".claude-work");
  check("an install in another Claude folder exits 0", cli(other, "install").status === 0);
  const tpl = read(join(other.g, "cohorte/pipeline/implementer.template.md"));
  check("…its template for the project's agents names ~/.claude, and where to look when the folder is another",
    /^> - `<core>` = `~\/\.claude\/cohorte`/m.test(tpl) && !tpl.includes(".claude-work") && tpl.includes("CLAUDE_CONFIG_DIR"), tpl.slice(0, 1200));
  check("…while its own commands name that folder", read(join(other.g, "commands/cohorte-build.md")).includes(".claude-work/cohorte"));
}

// ── H1d. sync — a project a teammate moved to a newer version ─────────────────
console.log("sync — never puts an older gate in a project");
{
  const sb = sandbox();
  cli(sb, "install");
  const { d } = gitRepo();
  cli(sb, "sync", d);
  const next = pkg.version.replace(/^(\d+)\.(\d+).*/, (_, a, b) => `${a}.${Number(b) + 1}.0`);
  write(join(d, ".claude/pipeline.json"), JSON.stringify({ pipeline: "cohorte", core_version: next }));
  write(join(d, ".claude/hooks/cohorte-gate.py"), "# the newer gate\n");
  const before = treeHash(join(d, ".claude"));
  for (const [how, r] of [["cohorte sync", cli(sb, "sync", d)],
    ["project.js sync", (() => { const x = spawnSync(process.execPath, [join(sb.g, "cohorte/lib/project.js"), "sync", d], { encoding: "utf8", env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, CLAUDE_CONFIG_DIR: sb.g } }); return { status: x.status, out: x.stdout + x.stderr }; })()]]) {
    check(`${how}: the project's pointer is newer ⇒ exit 1, nothing written, how to update`,
      r.status === 1 && treeHash(join(d, ".claude")) === before && r.out.includes(next) && r.out.includes(`npm i -g @plica/cohorte@latest${WIN ? ";" : " &&"} cohorte update`), r.out);
  }
  write(join(d, ".claude/pipeline.json"), JSON.stringify({ pipeline: "cohorte", core_version: "1.0.0" }));
  check("…an older pointer is moved up, as before", cli(sb, "sync", d).status === 0 && JSON.parse(read(join(d, ".claude/pipeline.json"))).core_version === pkg.version);
}

// On Windows sync also writes rules for the PowerShell tool in settings.local.json. Uninstall takes out the ones that name
// this machine's core; the others (`git status`…) stay, like their Bash twins of settings.json, and it says so.
const notPowershell = (allow) => allow.filter((r) => !r.startsWith("PowerShell("));

// ── H1e. a config folder with a name of its own ───────────────────────────────
console.log("uninstall --project — a config folder not named .claude, with a space");
{
  const home = scratch("cohorte-home-");
  const sb = { home, g: join(home, "my cfg") };
  cli(sb, "install");
  const { d } = gitRepo();
  const abs = join(sb.g, "cohorte/pipeline/scripts").split("\\").join("/");
  // what 1.12.0 wrote there: two folders, two forms, seven scripts
  const names = ["feature-diff", "journal-count", "kanban-move", "phase-clock", "preflight", "ship-check", "verify-run"];
  const old = names.flatMap((n) => ["~/my cfg/cohorte/pipeline/scripts", abs].flatMap((p) => [`Bash(${p}/${n}.sh:*)`, `Bash(bash ${p}/${n}.sh:*)`]));
  const mine = [`Bash(${abs}/my-own.sh:*)`, `Bash(bash ${abs}/preflight.sh --fast:*)`, `Bash(${abs}/preflight.sh r.txt)`, "Bash(~/other cfg/cohorte/pipeline/scripts/preflight.sh:*)", "Bash(make:*)"];
  write(join(d, ".claude/settings.local.json"), JSON.stringify({ permissions: { allow: [...old, ...mine] } }));
  cli(sb, "sync", d);
  const u = cli(sb, "uninstall", "--project", d);
  const left = JSON.parse(read(join(d, ".claude/settings.local.json"))).permissions.allow; const kept = notPowershell(left);
  check("no PowerShell rule that names this machine's core is left; the others are, and it says so", !left.some((r) => /^PowerShell\(.*cohorte[\\/]/.test(r))
    && (left.length > kept.length) === WIN && u.out.includes(`left ${left.length - kept.length} rule(s) of .claude/settings.local.json for the PowerShell tool`) === WIN, u.out);
  check(`the ${old.length} rules of the .sh names leave with the others, a rule a person wrote stays`, u.status === 0 && JSON.stringify(kept) === JSON.stringify(mine), JSON.stringify(kept));
}

// ── H2. sync — a repo with its own hooks and rules ───────────────────────────
console.log("sync — keeps a repo's own settings, adds the pipeline's");
{
  const sb = sandbox();
  cli(sb, "install");
  const { d, git } = gitRepo();
  write(join(d, ".claude/agents/backend.md"), "---\nname: backend\n---\nsurface agent");
  write(join(d, ".claude/settings.json"), JSON.stringify({
    permissions: { allow: ["Bash(git status:*)"] },
    hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node ~/my-hook.js" }] }] },
  }));
  // what an earlier sync committed: this machine's paths and a teammate's, next to rules the project wrote itself
  const own = ["Bash(~/bin/deploy.sh:*)", "Read(~/work/cohorte/**)", "Read(//opt/data/**)"];
  const old = ["Bash(~/.claude-perso/cohorte/pipeline/scripts/preflight.sh:*)", "Bash(bash /Users/jane/.claude/cohorte/pipeline/scripts/ship-check.sh:*)",
    "Bash(node \"C:/Users/Jane Doe/.claude/cohorte/lib/project.js\" sync:*)", "Read(//Users/jane/.claude/cohorte/**)", "Read(~/.claude-perso/commands/cohorte-*)", "Read(~/.claude/projects/**/tool-results/**)"];
  const before = JSON.parse(read(join(d, ".claude/settings.json")));
  before.permissions.allow.push(...own, ...old);
  write(join(d, ".claude/settings.json"), JSON.stringify(before));
  write(join(d, ".claude/settings.local.json"), JSON.stringify({ model: "opus", permissions: { allow: ["Bash(make:*)"] } }));
  git("add", "-A", "--", ".", ":!.claude/settings.local.json"); git("commit", "-q", "-m", "init");
  const r = cli(sb, "sync", d);
  check("exits 0", r.status === 0, r.out);
  check("the surface agent stays", existsSync(join(d, ".claude/agents/backend.md")));
  const s = JSON.parse(read(join(d, ".claude/settings.json")));
  const cmds = s.hooks.PreToolUse.flatMap((g) => g.hooks.map((h) => [h.command, ...(h.args || [])].join(" ")));
  check("the repo's own hook is kept, the gate registered once per matcher",
    cmds.includes("node ~/my-hook.js") && cmds.filter((c) => c.includes("cohorte-gate.cjs")).length === 2, JSON.stringify(cmds));
  const localRaw = () => JSON.parse(read(join(d, ".claude/settings.local.json"))).permissions.allow;
  const localOf = () => { const l = JSON.parse(read(join(d, ".claude/settings.local.json"))); l.permissions.allow = notPowershell(l.permissions.allow); return l; };
  check(`the PowerShell tool has its rules on Windows only (here: ${WIN ? "yes" : "no"}), never in the committed file`, !JSON.stringify(s.permissions).includes("PowerShell(")
    && localRaw().some((r) => /^PowerShell\(node .*preflight\.cjs"?:\*\)$/.test(r)) === WIN && localRaw().includes("PowerShell(git status:*)") === WIN, JSON.stringify(localRaw()));
  const committed = s.permissions.allow;
  const allow = [...committed, ...localOf().permissions.allow];
  const isPath = (r) => /~\/|\/Users\/|[A-Z]:\//.test(r) || r.includes(sb.home.split("\\").join("/"));
  check("the committed settings.json holds no path of a machine — what an earlier sync wrote there left, the project's own rules stay",
    JSON.stringify(committed.filter((r) => isPath(r) || own.includes(r))) === JSON.stringify(own), JSON.stringify(committed));
  check("…this machine's rules are in settings.local.json, whose own keys are kept", localOf().model === "opus" && localOf().permissions.allow[0] === "Bash(make:*)"
    && localOf().permissions.allow.slice(1).length > 10 && localOf().permissions.allow.slice(1).every(isPath), JSON.stringify(localOf()));
  check("…which git ignores", git("check-ignore", "-q", ".claude/settings.local.json").status === 0 && readFileSync(join(d, ".gitignore"), "utf8").includes(".claude/settings.local.json"));
  check("the repo's allow rules are kept, the pipeline scripts allowed, no duplicates",
    allow.includes("Bash(git status:*)") && allow.includes("Bash(node ~/.claude/cohorte/pipeline/scripts/kanban-move.cjs:*)") && new Set(allow).size === allow.length, JSON.stringify(allow));
  check("sync writes the pipeline's own allow rules (no command has to Edit settings.json for them)",
    ["Bash(git switch:*)", "Bash(date:*)", "Bash(git rev-parse:*)"].every((r) => allow.includes(r)), JSON.stringify(allow));
  const READ_ONLY = ["Bash(cat:*)", "Bash(ls:*)", "Bash(head:*)", "Bash(tail:*)", "Bash(wc:*)", "Bash(grep:*)", "Bash(rg:*)", "Bash(pwd)",
    "Bash(shasum:*)", "Bash(sha256sum:*)", "Bash(test:*)", "Bash(stat:*)", "Bash(diff:*)", "Bash(jq:*)", "Bash(command -v:*)"];
  check("sync allows the read-only shell commands (COH-34)", READ_ONLY.every((r) => allow.includes(r)), JSON.stringify(allow));
  const absScript = `Bash(node ${join(sb.g, "cohorte/pipeline/scripts/phase-clock.cjs").split("\\").join("/")}:*)`;
  check("sync allows each core script by its absolute path too (COH-35)",
    allow.includes(absScript) && allow.includes("Bash(node ~/.claude/cohorte/pipeline/scripts/phase-clock.cjs:*)"), JSON.stringify(allow));
  check("…every shipped script, and none of the deprecated .sh names",
    ["feature-diff", "journal-count", "kanban-move", "phase-clock", "preflight", "secret-scan", "ship-check", "verify-run"]
      .every((n) => allow.includes(`Bash(node ~/.claude/cohorte/pipeline/scripts/${n}.cjs:*)`)) && !allow.some((x) => /\.sh\b/.test(x) && !old.includes(x) && !own.includes(x)), JSON.stringify(allow));
  const cfgAbs = sb.g.split("\\").join("/");
  const spill = `Read(/${cfgAbs.startsWith("/") ? "" : "/"}${cfgAbs}/projects/**/tool-results/**)`;
  check("sync allows Reads of Claude Code's tool-results spill files, absolute and ~ forms (COH-36)",
    allow.includes(spill) && allow.includes("Read(~/.claude/projects/**/tool-results/**)"), JSON.stringify(allow));
  check("sync allows Reads of the pipeline's local state under .claude/ (COH-45: learn reads the metrics)",
    ["Read(**/.claude/pipeline-metrics.jsonl)", "Read(**/.claude/journal/**)", "Read(**/.claude/product-updates.md)"].every((r) => allow.includes(r)), JSON.stringify(allow));
  check("sync gitignores the journal and the product-update queue at their new places (COH-45)",
    ["specs/journal/", "specs/_product-updates.md"].every((l) => readFileSync(join(d, ".gitignore"), "utf8").includes(l)));
  const again = cli(sb, "sync", d);
  const allow2 = [...JSON.parse(read(join(d, ".claude/settings.json"))).permissions.allow, ...localOf().permissions.allow];
  check("a second sync adds them once (idempotent)", again.status === 0 && JSON.stringify(allow2) === JSON.stringify(allow)
    && READ_ONLY.every((r) => allow2.filter((x) => x === r).length === 1), JSON.stringify(allow2));

  // COH-43: <config>/projects a symlink ⇒ the Read rule for the spill files is written for its real path too
  if (process.platform !== "win32") {
    const realProjects = join(sb.home, "elsewhere-projects");
    mkdirSync(realProjects, { recursive: true });
    rmSync(join(sb.g, "projects"), { recursive: true, force: true });
    symlinkSync(realProjects, join(sb.g, "projects"));
    cli(sb, "sync", d);
    const allow3 = localOf().permissions.allow;
    const realRule = `Read(/${realpathSync(realProjects)}/**/tool-results/**)`;
    check("sync allows Reads of the spill files at the real path of a symlinked <config>/projects (COH-43)", allow3.includes(realRule), JSON.stringify(allow3.filter((x) => x.includes("tool-results"))));
    rmSync(join(sb.g, "projects"), { force: true });
    // 1.17.0: the same for a linked `cohorte`, `commands` or `agents` folder (a second Claude config, one copy of cohorte)
    const linkCfg = realpathSync(mkdtempSync(join(tmpdir(), "cfg-link-")));
    for (const n of ["cohorte", "commands", "agents"]) symlinkSync(join(sb.g, n), join(linkCfg, n));
    const { machineAllow } = createRequire(import.meta.url)(join(root, "lib", "project.js"));
    const rules = machineAllow(join(linkCfg, "cohorte"), false); const real = realpathSync(sb.g);
    check("a linked core, commands and agents are read by their real path too (1.17.0)",
      [`Read(/${real}/cohorte/**)`, `Read(/${real}/commands/cohorte-*)`, `Read(/${real}/agents/cohorte-*)`, `Read(/${linkCfg}/cohorte/**)`].every((r) => rules.includes(r)), JSON.stringify(rules.filter((r) => r.startsWith("Read"))));
    rmSync(linkCfg, { recursive: true, force: true });
  }
  // format commands (COH-35): each surface's format_cmd and commands.format, unless a gate pattern covers it
  write(join(d, "PIPELINE.md"), "# Profile\n\n```yaml pipeline-profile\nname: demo\nvcs:\n  default_branch: main\n"
    + "gate:\n  ask: [\"npx eslint --fix\"]\n"
    + "surfaces:\n  - key: api\n    path: apps/api\n    agent: api\n    tools: [Read, Edit]\n    format_cmd: npx prettier --write apps/api\n"
    + "  - key: web\n    path: apps/web\n    agent: web\n    tools: [Read, Edit]\n    format_cmd: npx eslint --fix apps/web\n"
    + "commands:\n  format: pnpm format\n```\n");
  cli(sb, "sync", d);
  cli(sb, "sync", d);
  const allow3 = JSON.parse(read(join(d, ".claude/settings.json"))).permissions.allow;
  check("sync allows format_cmd and commands.format once, never one a gate ask pattern covers (COH-35)",
    allow3.filter((r) => r === "Bash(npx prettier --write apps/api:*)").length === 1 && allow3.includes("Bash(pnpm format:*)")
    && !allow3.some((r) => r.includes("eslint")) && allow3.includes("Bash(git status:*)") && new Set(allow3).size === allow3.length, JSON.stringify(allow3));

  // ── I. uninstall --project ──
  const u = cli(sb, "uninstall", "--project", d);
  check("uninstall --project exits 0", u.status === 0, u.out);
  const s2 = JSON.parse(read(join(d, ".claude/settings.json")));
  const left = (s2.hooks?.PreToolUse || []).flatMap((g) => g.hooks.map((h) => h.command));
  check("removes the gate, its registration and the pointer — the repo's own hook stays",
    !existsSync(join(d, ".claude/hooks")) && !existsSync(join(d, ".claude/pipeline.json")) && JSON.stringify(left) === JSON.stringify(["node ~/my-hook.js"]), JSON.stringify(left));
  // the ones moved there for another folder stay, and the real path of a link that is gone: nothing says that sync wrote them
  const others = [...old.filter((r) => !r.includes("~/.claude/")), ...localOf().permissions.allow.filter((r) => r.includes("elsewhere-projects"))];
  check("…and this machine's rules leave settings.local.json, the rest of it stays", JSON.stringify(localOf()) === JSON.stringify({ model: "opus", permissions: { allow: ["Bash(make:*)", ...others] } }), JSON.stringify(localOf()));
  check("…and it says which it left", new RegExp(`left ${old.length - 1} rule\\(s\\) of \\.claude.settings\\.local\\.json that name another cohorte folder`).test(u.out), u.out);
  // what a person wrote stays, however close it looks; what another machine wrote moves, it never vanishes
  {
    const e = gitRepo().d;
    const mine = ["Bash(~/tools/cohorte/pipeline/scripts/mine.sh:*)", "Bash(~/.claude/cohorte/pipeline/scripts/my-own.sh:*)", "Bash(bash ~/.claude/cohorte/pipeline/scripts/preflight.sh --fast:*)",
      "Bash(/opt/team/cohorte/pipeline/scripts/loop.sh:*)", "Bash(node /opt/ci/cohorte/lib/project.js sync:*)", "Bash(bash ~/x.sh /y/.claude/cohorte/pipeline/scripts/preflight.sh:*)", "Read(//srv/projects/**/tool-results/**)",
      "Bash(node ~/x/cohorte/lib/project.js sync --mine:*)", "Read(//srv/logs/**/tool-results/**)", "Read(~/.claude-notes/cohorte/docs/**)"];
    const theirs = ["Bash(/Users/jane/.claude/cohorte/pipeline/scripts/preflight.sh:*)", "Read(//Users/jane/.claude/cohorte/**)", "Bash(node /Users/jane/.claude/cohorte/lib/project.js sync:*)"];
    write(join(e, ".claude/settings.json"), JSON.stringify({ permissions: { allow: [...mine, ...theirs, "Bash(~/.claude/cohorte/pipeline/scripts/preflight.sh:*)"] } }));
    const at = (f) => JSON.parse(read(join(e, f))).permissions.allow;
    const older = "Bash(~/.claude/cohorte/pipeline/scripts/loop-detach.sh:*)"; // a script this version no longer ships
    write(join(e, ".claude/settings.local.json"), JSON.stringify({ permissions: { allow: [older, "Bash(~/.claude-team/cohorte/pipeline/scripts/loop.sh:*)"] } }));
    const y = cli(sb, "sync", e);
    check("sync removes no rule a person wrote", y.status === 0 && mine.every((r) => at(".claude/settings.json").includes(r)), JSON.stringify(at(".claude/settings.json")));
    check("…a rule of another machine moves to settings.local.json, this one's leave the shared file", theirs.every((r) => at(".claude/settings.local.json").includes(r) && !at(".claude/settings.json").includes(r))
      && at(".claude/settings.local.json").includes("Bash(~/.claude/cohorte/pipeline/scripts/preflight.sh:*)") && !at(".claude/settings.json").includes("Bash(~/.claude/cohorte/pipeline/scripts/preflight.sh:*)"), JSON.stringify(at(".claude/settings.local.json")));
    const un = cli(sb, "uninstall", "--project", e);
    const kept = notPowershell(at(".claude/settings.local.json"));
    check("…uninstall --project deletes no rule but this machine's own", un.status === 0 && mine.every((r) => at(".claude/settings.json").includes(r)) && theirs.every((r) => kept.includes(r))
      && kept.includes("Bash(~/.claude-team/cohorte/pipeline/scripts/loop.sh:*)") && !kept.includes(older) && kept.length === theirs.length + 1, JSON.stringify(kept));
    cli(sb, "sync", e);
    // a local file nobody can parse: left as it is, said, and the rest of the sync is done
    const broken = '{ "permissions": { "allow": ["Bash(make:*)"], } }';
    write(join(e, ".claude/settings.local.json"), broken);
    write(join(e, ".claude/settings.json"), JSON.stringify({ permissions: { allow: theirs } }));
    rmSync(join(e, ".claude/pipeline.json"));
    const z = cli(sb, "sync", e);
    check("settings.local.json is not valid JSON ⇒ left untouched, noted, the sync goes on", z.status === 0 && read(join(e, ".claude/settings.local.json")) === broken && /settings\.local\.json is not valid JSON/.test(z.out) && existsSync(join(e, ".claude/pipeline.json")), z.out);
    check("…and nothing leaves the shared file for one that could not take it", theirs.every((r) => at(".claude/settings.json").includes(r)), JSON.stringify(at(".claude/settings.json")));
    check("…uninstall --project does not stop on it either", cli(sb, "uninstall", "--project", e).status === 0 && read(join(e, ".claude/settings.local.json")) === broken);
    // `allow` that is no list: whatever it means to its author, it stays
    for (const f of [".claude/settings.json", ".claude/settings.local.json"]) {
      rmSync(join(e, ".claude/settings.local.json"), { force: true }); write(join(e, ".claude/settings.json"), "{}");
      write(join(e, f), JSON.stringify({ permissions: { allow: "Bash(make:*)", deny: ["Bash(rm:*)"] } }));
      const n = cli(sb, "sync", e);
      check(`\`permissions.allow\` of ${f} that is not a list ⇒ left alone, noted`, n.status === 0 && at(f) === "Bash(make:*)" && n.out.includes(`${f}: \`permissions.allow\` is not a list`), n.out);
    }
  }
  // a tracked local file is as shared as the other: nothing of this machine goes there
  git("add", "-f", ".claude/settings.local.json"); git("commit", "-q", "-m", "tracked");
  const t = cli(sb, "sync", d);
  check("a settings.local.json git tracks is left alone, and sync says what to do", t.status === 0 && localOf().permissions.allow.length === 1 + others.length && /git rm --cached \.claude\/settings\.local\.json/.test(t.out), t.out);
  cli(sb, "uninstall", "--project", d);
  check("keeps the project's own files", existsSync(join(d, ".claude/agents/backend.md")) && /backend|\.claude\/agents/.test(u.out), u.out);
}

// ── J. CLI contract ───────────────────────────────────────────────────────────
console.log("cli — flags");
{
  const sb = sandbox();
  check("`install <path>` is refused with the sync hint", (() => { const r = cli(sb, "install", "."); return r.status === 2 && /cohorte sync/.test(r.out); })());
  check("an unknown flag is refused", cli(sb, "install", "--global").status === 2);
  check("version prints the package version", cli(sb, "version").out.trim() === pkg.version);
}

// ── J2. the vault path typed at install ───────────────────────────────────────
console.log("install — the vault path is read back as typed");
{
  // Audit seed-config-windows-path: `vault_path: "C:\Users\tom\notes"` was read back with a tab and a newline in it.
  const req = createRequire(import.meta.url);
  const { install } = req(join(root, "lib", "install.js"));
  const yaml = req(join(root, "lib", "yaml.js"));
  for (const [what, typed] of [
    ["a Windows path", "C:\\Users\\tom\\notes\\team"],
    ["a UNC path", "\\\\server\\share\\vault"],
    ["a path with a double quote", '/Users/tom/my "shared" vault'],
    ["a path with an apostrophe", "/Users/tom/Tom's vault"],
    ["a path with an apostrophe and a backslash", "C:\\Users\\tom's\\notes"],
    ["a path with a # after a space", "/Users/tom/vault #2"],
    ["a plain path", "/Users/tom/Documents/vault"],
  ]) {
    const sb = sandbox();
    await install(sb.g, { ask: async () => typed });
    const text = read(join(sb.g, "cohorte.config.yaml"));
    const got = yaml.parse(text).obsidian.vault_path;
    check(`${what} (${typed})`, got === typed, `read back ${JSON.stringify(got)} from ${(text.match(/^.*cfg:vault_path.*$/m) || [""])[0]}`);
    // the kanban script copied what stands between the first quote and the next same one
    const line = (text.match(/vault_path:\s*(.*)$/m) || ["", ""])[1];
    if (!(typed.includes("'") && /[\\"]/.test(typed))) {
      check("…and the kanban script's reader gets the same", line.slice(1, line.indexOf(line[0], 1)) === typed, line);
    }
    check("…the line keeps its marker", /# cfg:vault_path/.test(text));
  }
}

// ── K. the project of the current folder, and reports into a pipe ─────────────
console.log("cli — run from inside a project");
{
  // The CLI as a person types it in a folder: no path, its own cwd, stdout alone (what `| jq` reads).
  const sb = sandbox();
  cli(sb, "install");
  const from = (cwd, ...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", input: "", maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, HOME: sb.home, USERPROFILE: sb.home, CLAUDE_CONFIG_DIR: sb.g, COHORTE_NO_VERSION_CHECK: "1", CI: "1", COHORTE_CLAUDE_BIN: join(sb.home, "no-claude") } });
    return { status: r.status, stdout: r.stdout || "", out: (r.stdout || "") + (r.stderr || "") };
  };
  // Audit sync-subdir: from repo/packages/api, `cohorte sync` wired the subfolder and doctor found no PIPELINE.md.
  const { d } = gitRepo();
  write(join(d, "PIPELINE.md"), "```yaml pipeline-profile\nname: Deep\n```\n");
  const sub = join(d, "packages", "api");
  mkdirSync(sub, { recursive: true });
  const r = from(sub, "sync");
  check("`cohorte sync` from a subfolder wires the project above it", r.status === 0
    && existsSync(join(d, ".claude/hooks/cohorte-gate.py")) && existsSync(join(d, ".claude/pipeline.json")), r.out);
  check("…and writes nothing into the subfolder", readdirSync(sub).length === 0, readdirSync(sub).join(","));
  const doc = from(sub, "doctor", "--json");
  check("`cohorte doctor` from a subfolder reads that project's PIPELINE.md", (() => {
    try { const j = JSON.parse(doc.stdout); return j.profile.name === "Deep" && j.checks.find((c) => c.id === "profile").detail !== "PIPELINE.md not found"; } catch { return false; }
  })(), doc.out.slice(0, 300));
  // A path given by hand is taken as it is, `.` included: a package of a monorepo can be a project of its own.
  const own = join(d, "packages", "own");
  mkdirSync(own, { recursive: true });
  check("`cohorte sync .` wires the folder named, even under a wired project",
    from(own, "sync", ".").status === 0 && existsSync(join(own, ".claude/pipeline.json")));
  // The first sync of a project: nothing above says where it is, the current folder is the project.
  const fresh = gitRepo().d;
  const deep = join(fresh, "apps", "web");
  mkdirSync(deep, { recursive: true });
  check("no PIPELINE.md and no pointer above ⇒ the current folder, as before",
    from(deep, "sync").status === 0 && existsSync(join(deep, ".claude/pipeline.json")) && !existsSync(join(fresh, ".claude")));

  // …and the one verb that removes: from a subfolder it acts on the project above too, and says which folder.
  const un = from(sub, "uninstall", "--project");
  check("`cohorte uninstall --project` from a subfolder unwires the project above it, and names it",
    un.status === 0 && !existsSync(join(d, ".claude/pipeline.json")) && existsSync(join(own, ".claude/pipeline.json"))
    && un.out.includes(`uninstall --project — ${realpathSync(d)}`), un.out);

  // Audit doctor-specs-json-truncated: a report larger than the pipe's buffer (64 KB) was cut by process.exit.
  for (let i = 0; i < 900; i++) {
    write(join(d, "specs", `feature-number-${i}.md`), `---\nfeature_id: feature-number-${i}\ntitle: A feature with a title long enough to weigh something ${i}\nstatus: shipped\nbranch: feature/feature-number-${i}\n---\n`);
  }
  for (const verb of ["specs", "doctor"]) {
    const j = from(d, verb, "--json");
    check(`\`cohorte ${verb} --json\` into a pipe is whole past 64 KB`, (() => {
      try { return j.stdout.length > 65536 && JSON.parse(j.stdout).specs.length === 900; } catch { return false; }
    })(), `${j.stdout.length} bytes, ends ${JSON.stringify(j.stdout.slice(-40))}`);
  }
}

// ── design access through the real CLI: `cohorte sync` then `cohorte doctor` on the project that had the hole ──
console.log("sync + doctor — a figma project whose .mcp.json holds only serena");
{
  const home = scratch(); const cfg = join(home, ".claude"); const proj = scratch("cohorte-design-");
  const env = { ...process.env, HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: cfg, COHORTE_NO_VERSION_CHECK: "1", CI: "true",
    COHORTE_CLAUDE_BIN: join(home, "no-claude-here") }; // the sign-in is asked to Claude Code: none on this stand-in machine
  const run = (...a) => spawnSync(process.execPath, [CLI, ...a], { encoding: "utf8", env, cwd: proj });
  write(join(proj, "PIPELINE.md"), ["```yaml pipeline-profile", "name: Fig", "surfaces:", "  - key: frontend", "    path: src", "    agent: frontend",
    "    tools: [Read, mcp__claude_ai_Figma__get_design_context]", "    uses_design: true", "design:", "  enabled: true", "  provider: figma", "```", ""].join("\n"));
  write(join(proj, ".claude", "agents", "frontend.md"), "---\nname: frontend\ntools: Read, mcp__claude_ai_Figma__get_design_context\n---\nbody\n");
  write(join(proj, ".mcp.json"), JSON.stringify({ mcpServers: { serena: { type: "stdio", command: "serena" } } }, null, 2) + "\n");
  const before = run("doctor", "--json");
  const row = (r) => (JSON.parse(r.stdout).checks || []).find((c) => c.id === "design");
  check("doctor, before: the Design row is bad and its fix starts with cohorte sync", row(before)?.status === "bad" && /^cohorte sync/.test(row(before).fix), before.stdout.slice(0, 300) + before.stderr.slice(0, 300));
  check("…and doctor exits 1: a CI that runs it stops here, not after a build", before.status === 1, String(before.status));
  const s1 = run("sync");
  check("sync adds the figma server and says so", s1.status === 0 && /\.mcp\.json \(the figma design server, "figma"\)/.test(s1.stdout), s1.stdout + s1.stderr);
  check("…says to sign in once, and which surface still lists the connector's tools", /claude mcp login figma/.test(s1.stdout) && /surface frontend/.test(s1.stdout), s1.stdout);
  check("…and to commit .mcp.json", /Commit .*and \.mcp\.json/.test(s1.stdout), s1.stdout);
  const mcp = JSON.parse(read(join(proj, ".mcp.json"))).mcpServers;
  check("the entry is Figma's remote server, serena kept", mcp.figma?.url === "https://mcp.figma.com/mcp" && mcp.figma.type === "http" && !!mcp.serena, JSON.stringify(mcp));
  check("the installed-core copy of project.js wires it the same way (no dependency but yaml.js)", (() => {
    const lib = scratch(); write(join(lib, "lib", "project.js"), read(join(root, "lib", "project.js"))); write(join(lib, "lib", "yaml.js"), read(join(root, "lib", "yaml.js")));
    write(join(lib, "pipeline", "VERSION"), "9.9.9\n"); write(join(lib, "hooks", "gate.py"), "# gate\n"); write(join(lib, "hooks", "gate.cjs"), "// launcher\n");
    const p2 = scratch(); write(join(p2, "PIPELINE.md"), read(join(proj, "PIPELINE.md")));
    const r = spawnSync(process.execPath, [join(lib, "lib", "project.js"), "sync", p2], { encoding: "utf8", env });
    return r.status === 0 && JSON.parse(read(join(p2, ".mcp.json"))).mcpServers.figma?.type === "http" && /and \.mcp\.json/.test(r.stdout);
  })());
  const mid = row(run("doctor", "--json"));
  check("doctor, after sync: still bad — the agent lists tools no run loads — with the names to write", mid?.status === "bad" && /surface frontend/.test(mid.detail) && /mcp__figma__get_design_context/.test(mid.fix), JSON.stringify(mid));
  for (const f of [join(proj, "PIPELINE.md"), join(proj, ".claude", "agents", "frontend.md")]) writeFileSync(f, read(f).replaceAll("mcp__claude_ai_Figma__", "mcp__figma__"));
  run("sync");
  const after = row(run("doctor", "--json"));
  check("doctor, once the tools are the server's: ok", after?.status === "ok" && /server "figma"/.test(after.detail), JSON.stringify(after));
}

for (const d of tmps) { try { rmSync(d, { recursive: true, force: true }); } catch { /* best effort */ } }
console.log("");
if (failures) { console.error(`test-install: ${failures} failure(s)`); process.exit(1); }
console.log("test-install: OK");
