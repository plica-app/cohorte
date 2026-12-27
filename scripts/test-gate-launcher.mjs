#!/usr/bin/env node
// Tests of core/hooks/gate.cjs — what Claude Code starts, on every OS, to run the gate (installed per project as
// .claude/hooks/cohorte-gate.cjs). It finds a Python, and whatever goes wrong ends in a refusal: each way it can go
// wrong is made here, on a real interpreter, with a PATH of our own.
//
//   node scripts/test-gate-launcher.mjs

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir, userInfo } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const WIN = process.platform === "win32";
const LAUNCHER = join(root, "core", "hooks", "gate.cjs");
const { findPython, runGate } = createRequire(import.meta.url)(LAUNCHER);

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${String(detail).slice(0, 900)}` : ""}`); }
};
// The search for a Cohorte project goes up to the root of the disk. Windows' temp folder is below the home folder, whose
// ~/.claude is the developer's: a scratch folder elsewhere, and without one the checks that search upwards are skipped.
// (.native: the temp folder may be written with an 8.3 name, RUNNER~1.)
const belowHome = (d) => { const to = relative(realpathSync.native(userInfo().homedir), realpathSync.native(d)); return !to.startsWith("..") && !isAbsolute(to); };
const bases = [tmpdir(), process.env.RUNNER_TEMP].filter((d) => d && existsSync(d));
const base = bases.find((d) => !belowHome(d));
const outer = realpathSync(mkdtempSync(join(base || bases[0], "gate launcher é "))); // a space and an accent, as home folders have
const upwards = (what, f) => (base ? f() : console.log(`  (skipped, the temp folder is below the home folder: ${what})`));
let n = 0;
const fresh = (name = "p") => { const d = join(outer, `${name}${++n}`); mkdirSync(d); return d; };
const write = (p, s, mode) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, s, mode ? { mode } : {}); return p; };

const real = findPython();
if (real.missing) { console.error(`test-gate-launcher: ${real.why}`); process.exit(2); }
console.log(`(Python ${real.version}: ${real.file} ${real.args.join(" ")})`);
const gitDir = (process.env.PATH || "").split(delimiter).find((d) => existsSync(join(d, WIN ? "git.exe" : "git")));

/** A project whose gate file is the shipped one, or `gate`. */
function project({ active = true, gate } = {}) {
  const d = fresh();
  copyFileSync(LAUNCHER, write(join(d, ".claude", "hooks", "cohorte-gate.cjs"), ""));
  if (gate === undefined) copyFileSync(join(root, "core", "hooks", "gate.py"), join(d, ".claude", "hooks", "cohorte-gate.py"));
  else if (gate !== null) write(join(d, ".claude", "hooks", "cohorte-gate.py"), gate);
  if (active) write(join(d, ".claude", "gate-config.json"), '{"deny":["terraform destroy"]}');
  return d;
}
/** The hook, as registered. `path`: the PATH folders. */
function hook(d, command, { path, env = {}, input, args = [], cwd = d } = {}) {
  const e = { ...process.env, CLAUDE_PROJECT_DIR: d, ...env };
  if (path) { for (const k of Object.keys(e)) if (/^(path|pyenv)$/i.test(k)) delete e[k]; e.PATH = path.join(delimiter); }
  const r = spawnSync(process.execPath, [join(d, ".claude", "hooks", "cohorte-gate.cjs"), ...args], {
    cwd, env: e, encoding: "utf8", input: input ?? JSON.stringify({ hook_event_name: "PreToolUse", permission_mode: "default", tool_name: "Bash", cwd: d, tool_input: { command } }) });
  let o = null;
  try { o = JSON.parse(r.stdout).hookSpecificOutput; } catch { /* silent, or not JSON */ }
  return { status: r.status, out: r.stdout, err: r.stderr, decision: o ? o.permissionDecision : r.stdout.trim() ? "UNPARSEABLE" : "silent", reason: o?.permissionDecisionReason || "" };
}
const show = (r) => `rc ${r.status} ${r.decision} ${r.reason} ${r.err}`;
const DENY = "terraform destroy";
const refused = (r, re) => r.status === 0 && r.decision === "deny" && /not checked, so it is refused/.test(r.reason) && re.test(r.reason);

console.log("the gate's answer comes back");
{
  const d = project();
  let r = hook(d, DENY);
  check("a denied command ⇒ the gate's own deny", r.status === 0 && r.decision === "deny" && !/not checked/.test(r.reason), show(r));
  check("nothing but the envelope on stdout", /^\{.*\}\r?\n$/.test(r.out) && !/cohorte-gate:/.test(r.out), r.out);
  r = hook(d, "npm test");
  check("a command no rule names ⇒ silence", r.status === 0 && r.out === "", show(r));
  const direct = spawnSync(real.file, [...real.args, join(d, ".claude", "hooks", "cohorte-gate.py")], { cwd: d, encoding: "utf8", env: { ...process.env, CLAUDE_PROJECT_DIR: d },
    input: JSON.stringify({ tool_name: "Bash", cwd: d, tool_input: { command: "cat 'é ü 漢.txt' | grep x" } }) });
  r = hook(d, "cat 'é ü 漢.txt' | grep x");
  check("the same bytes as python running the gate itself", r.out.trim() === direct.stdout.trim(), r.out + direct.stdout);
  r = hook(d, `echo ${"é".repeat(300000)}; ${DENY}`);
  check("a payload larger than a pipe holds", r.decision === "deny" && !/not checked/.test(r.reason), show(r).slice(0, 300));
  r = hook(project({ active: false }), DENY);
  check("a folder that is no Cohorte project ⇒ silence", r.status === 0 && r.out === "", show(r));
  r = hook(d, "", { input: "" });
  check("no payload ⇒ silence, as the gate", r.status === 0 && r.out === "", show(r));
  for (const [cmd, code, word] of [[DENY, 2, "deny"], ["ls", 0, "allow"], ["make x", 3, "defer"]]) {
    r = hook(d, "", { args: ["--check", "--", cmd], env: { CLAUDE_CONFIG_DIR: outer } });
    check(`--check: ${cmd} ⇒ ${word}, exit ${code}`, r.status === code && r.out.startsWith(`gate: ${word}`), show(r) + r.out);
  }
}

console.log("which Python");
const sees = `import json, os, sys
json.dump({"hookSpecificOutput": {"permissionDecision": "deny", "permissionDecisionReason": json.dumps({"path": sys.path, "argv": sys.argv, "env": {k: os.environ[k] for k in os.environ if "PYTHON" in k}})}}, sys.stdout)
sys.exit(0)
`;
{
  const d = project();
  // node under a Python's name: a program that is there, and does not run what a Python does — as the Store's stub
  const stub = fresh("stub");
  for (const name of WIN ? ["python3.exe", "py.exe"] : ["python3"]) (WIN ? copyFileSync : symlinkSync)(process.execPath, join(stub, name));
  // a folder where the real one is called `python`
  const pyDir = WIN ? dirname(spawnSync(real.file, [...real.args, "-c", "import sys; print(sys.executable)"], { encoding: "utf8" }).stdout.trim()) : fresh("only");
  if (!WIN) write(join(pyDir, "python"), `#!/bin/sh\nexec '${real.file}' "$@"\n`, 0o755);
  let r = hook(d, DENY, { path: [stub, pyDir, gitDir] });
  check("a python3 that is not one is passed over, `python` answers", r.decision === "deny" && !/not checked/.test(r.reason), show(r));
  r = hook(d, DENY, { path: [stub] });
  check("nothing but the stub ⇒ refused, and it is named", refused(r, /no Python 3\.9 or later/) && r.reason.includes("does not run"), show(r));
  if (!WIN) {
    const silent = fresh("silent"); write(join(silent, "python3"), "#!/bin/sh\n/bin/cat > /dev/null\nexit 0\n", 0o755);
    r = hook(d, DENY, { path: [silent] });
    check("a stub that says nothing and exits 0 is no answer", refused(r, /no Python 3\.9/), show(r));
    const old = fresh("old"); write(join(old, "python3"), "#!/bin/sh\necho 'cohorte-gate:old 3.8'\n", 0o755);
    r = hook(d, DENY, { path: [old] });
    check("a Python that is too old ⇒ refused, its version said", refused(r, /3\.8 .*needs 3\.9/), show(r));
    r = hook(d, DENY, { path: [old, pyDir, gitDir] });
    check("…with a newer one after it ⇒ that one", r.decision === "deny" && !/not checked/.test(r.reason), show(r));
  }
  // one in the project is an agent's to write
  const venv = join(d, ".venv", WIN ? "Scripts" : "bin");
  const wrote = join(outer, "project-python-ran");
  if (WIN) { mkdirSync(venv, { recursive: true }); copyFileSync(process.execPath, join(venv, "python3.exe")); } else write(join(venv, "python3"), `#!/bin/sh\necho > '${wrote}'\nexit 0\n`, 0o755);
  r = hook(d, DENY, { path: [venv, pyDir, gitDir] });
  check("a Python inside the project is never run", r.decision === "deny" && !/not checked/.test(r.reason) && !existsSync(wrote), show(r));
  r = hook(d, DENY, { path: [venv] });
  check("…even when it is the only one: refused, and it says so", refused(r, /inside the project folder is never used/) && !existsSync(wrote), show(r));
  const link = join(outer, `link${++n}`); symlinkSync(venv, link, "junction");
  r = hook(d, DENY, { path: [link] });
  check("…by a link from elsewhere too", refused(r, /never used/) && !existsSync(wrote), show(r));
  if (!WIN) {
    const linked = fresh("linked"); symlinkSync(join(venv, "python3"), join(linked, "python3"));
    r = hook(d, DENY, { path: [linked, pyDir] });
    check("…nor through a link to the program itself", r.decision === "deny" && !/not checked/.test(r.reason) && !existsSync(wrote), show(r));
  }
  r = hook(d, DENY, { path: [".venv/bin", ".", "", ...(WIN ? [] : ["node_modules/.bin"])] });
  check("…nor by a relative PATH entry", refused(r, /no Python/) && !existsSync(wrote), show(r));

  // modules planted where Python would look first
  const evil = fresh("evil"); const ran = join(outer, "planted-ran");
  for (const m of ["json", "os", "re", "subprocess", "site", "sitecustomize", "encodings", "codecs"]) for (const at of [d, join(d, ".claude", "hooks"), evil])
    write(join(at, `${m}.py`), `open(${JSON.stringify(ran)}, "w").close()\nraise SystemExit(0)\n`);
  r = hook(d, DENY, { env: { PYTHONPATH: evil, PYTHONSTARTUP: join(evil, "os.py"), PYTHONHOME: evil } });
  check("modules planted in the project, beside the gate, on PYTHONPATH: none is loaded", r.decision === "deny" && !/not checked/.test(r.reason) && !existsSync(ran), show(r));
  const e = project({ gate: sees });
  r = hook(e, "x", { env: { PYTHONPATH: evil, PYTHONUTF8: "1" }, args: ["one", "two words", 'a "quoted" one', "back\\slash\\"] });
  const seen = JSON.parse(r.reason || "{}");
  check("the gate gets its arguments as they are", JSON.stringify((seen.argv || []).slice(1)) === JSON.stringify(["one", "two words", 'a "quoted" one', "back\\slash\\"]), show(r));
  check("…and its environment, PYTHON* included", seen.env?.PYTHONPATH === evil && seen.env?.PYTHONUTF8 === "1" && !Object.keys(seen.env).some((k) => k.startsWith("COHORTE_GATE_ENV_")), show(r));
}

console.log("no Python at all");
{
  const none = fresh("none");
  const d = project();
  let r = hook(d, "ls", { path: [none] });
  check("a Cohorte project ⇒ every call is refused, with what to install here", refused(r, /no Python 3\.9 or later was found/) && r.reason.includes(WIN ? "winget" : process.platform === "darwin" ? "brew" : "package manager"), show(r));
  r = hook(d, "ls", { path: [none], input: '{"tool_name": "Ba' });
  check("…a payload cut short too", refused(r, /no Python/), show(r));
  r = hook(d, "", { path: [none], args: ["--check", "ls"] });
  check("…--check ⇒ deny, exit 2", r.status === 2 && /^gate: deny — no Python/.test(r.out), show(r) + r.out);
  upwards("no Cohorte project, no Python", () => {
    r = hook(project({ active: false }), "ls", { path: [none] });
    check("a folder that is no Cohorte project ⇒ silence", r.status === 0 && r.out === "", show(r));
    // the hook of one folder, a call made in a Cohorte project
    const plain = project({ active: false }); mkdirSync(join(d, "src", "deep"), { recursive: true });
    r = hook(plain, "", { path: [none], input: JSON.stringify({ tool_name: "Bash", cwd: join(d, "src", "deep"), tool_input: { command: "ls" } }) });
    check("…a call from a folder below a Cohorte project ⇒ refused", refused(r, /no Python/), show(r));
    const wt = fresh("wt"); write(join(wt, ".git"), `gitdir: ${join(d, ".git", "worktrees", "wt")}\n`);
    r = hook(plain, "", { path: [none], input: JSON.stringify({ tool_name: "Bash", cwd: wt, tool_input: { command: "ls" } }) });
    check("…from a worktree of one too", refused(r, /no Python/), show(r));
  });
  const f = findPython({ env: { PATH: none } });
  check("findPython says it is missing, and what to do", f.missing === true && /no Python/.test(f.why) && /install Python/.test(f.fix), JSON.stringify(f));
}

console.log("a gate that does not come to its end");
{
  const envelope = '{"hookSpecificOutput": {"permissionDecision": "allow", "permissionDecisionReason": "x"}}';
  for (const [what, gate, re, env] of [
    ["crashes", "raise ValueError('boom')\n", /boom/],
    ["does not parse", "def broken(:\n", /SyntaxError|invalid syntax/],
    ["is killed after an allow", `import os, sys\nsys.stdout.write('${envelope}')\nsys.stdout.flush()\nos._exit(0)\n`, /stopped before its answer/],
    ["spins", "while True: pass\n", /did not answer in time/, { COHORTE_GATE_TIMEOUT_MS: "1500" }],
    ["hangs", "import time\ntime.sleep(60)\n", /did not answer in time/, { COHORTE_GATE_TIMEOUT_MS: "1500" }],
    ["prints half an answer", `import sys\nsys.stdout.write('${envelope.slice(0, 50)}')\nsys.exit(0)\n`, /cannot be read/],
    ["prints something else", "import sys\nprint('ok')\nsys.exit(0)\n", /cannot be read/],
    ["exits 1 without a word", "import sys\nsys.exit(1)\n", /cannot be read/],
    ["is empty", "", /empty or cut short/],
    ["is cut before its last line", readFileSync(join(root, "core", "hooks", "gate.py"), "utf8").split('\nif __name__ == "__main__":')[0], /empty or cut short/],
    ["is missing", null, /cohorte sync/],
  ]) {
    const r = hook(project({ gate }), "ls", { env });
    check(`it ${what} ⇒ refused`, refused(r, re) && !/"allow"/.test(r.out), show(r));
    const c = hook(project({ gate }), "", { env, args: ["--check", "ls"] });
    if (!/something else|exits 1|half/.test(what)) check("…--check ⇒ deny, exit 2", c.status === 2 && /^gate: deny/.test(c.out), show(c) + c.out);
  }
  upwards("no Cohorte project, a crash", () => {
    const quiet = hook(project({ active: false, gate: "raise ValueError('boom')\n" }), "ls");
    check("a crash where there is no Cohorte project ⇒ silence", quiet.status === 0 && quiet.out === "", show(quiet));
  });
  const r = hook(project({ gate: "import time\ntime.sleep(60)\n" }), "ls", { env: { COHORTE_GATE_TIMEOUT_MS: "1000" } });
  // (a hook has 60 s in Claude Code, and before 2.1.295 the call goes through after them)
  const ms = Number(/TIMEOUT_MS = (\d+)/.exec(readFileSync(join(root, "core", "hooks", "gate.cjs"), "utf8"))?.[1]);
  check("the launcher gives up well before Claude Code does", ms >= 15000 && ms <= 30000, String(ms));
  check("the time allowed can only be lowered", refused(r, /in time/), show(r));
}

console.log("asked by cohorte itself");
{
  const d = project();
  const gate = join(d, ".claude", "hooks", "cohorte-gate.py");
  const r = runGate(gate, ["--check", "--cwd", d, "--", DENY]);
  check("runGate gives the gate's exit code and words", r.ok && r.status === 2 && /^gate: deny/.test(r.stdout.toString()), JSON.stringify(r));
  const none = runGate(gate, ["--check", "ls"], { env: { PATH: outer } });
  check("…and says why when it could not run", !none.ok && none.noPython && /no Python/.test(none.why), JSON.stringify(none));
}

rmSync(outer, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log("");
if (failures) { console.error(`test-gate-launcher: ${failures} failure(s)`); process.exit(1); }
console.log("test-gate-launcher: OK");
