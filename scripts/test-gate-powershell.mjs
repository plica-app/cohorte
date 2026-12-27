#!/usr/bin/env node
// core/hooks/gate.py on PowerShell calls: `tool_name: "PowerShell"`, and `pwsh -c` inside a Bash one.
//
// On native Windows without Git Bash it is the only shell Claude Code has, so what the gate cannot read there is either
// a hole or a project nobody can work in. The cases (scripts/gate-powershell-cases.txt) are the ways to write a forced
// push, a write on the gate's own files or a text nobody can read, and the ordinary commands that must not be asked
// about. Nothing is ever run: every command is data given to the gate. Most cases call `evaluate` of the built gate in a
// few python processes (one per case would take minutes); the hook itself is started for a handful.
//
//   node scripts/test-gate-powershell.mjs

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const GATE = join(root, "core", "hooks", "gate.py");
const WIN = process.platform === "win32";
const python = ["python3", "py", "python"].find((c) => { try { return spawnSync(c, ["--version"], { stdio: "ignore" }).status === 0; } catch { return false; } });
if (!python) { console.error("test-gate-powershell: no python found on PATH"); process.exit(2); }

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};
const say = (s, n = 110) => { const t = JSON.stringify(s); return t.length > n ? `${t.slice(0, n)}…` : t; };

// ── the project ──
const top = realpathSync(mkdtempSync(join(tmpdir(), "gate-ps-")));
process.on("exit", () => rmSync(top, { recursive: true, force: true }));
const user = join(top, "user");
const files = {
  ".claude/pipeline.json": '{"pipeline":"cohorte"}',
  ".claude/gate-config.json": JSON.stringify({ default_branch: "main", deny: ["git push --force", "git push -f", "rm -rf"], ask: ["psql"], ask_on_default_branch: ["git commit", "git push", "git merge"] }),
  ".claude/profile.json": JSON.stringify({ commands: { test: "npm test", lint: "npm run lint", build: "npm run build", typecheck: "npx tsc --noEmit" } }),
  ".claude/settings.json": "{}", ".claude/hooks/cohorte-gate.py": "x", "package.json": '{"scripts":{"test":"vitest run"}}', "src/a.ts": "x", "scripts/x.txt": "x",
};
function project(name, more = {}) {
  const d = join(top, name);
  for (const [f, text] of Object.entries({ ...files, ...more })) { mkdirSync(dirname(join(d, f)), { recursive: true }); writeFileSync(join(d, f), text); }
  const git = (...a) => execFileSync("git", a, { cwd: d, stdio: "ignore" });
  for (const a of ["init -q", "config user.email t@t.t", "config user.name t", "config commit.gpgsign false", "add -A", "commit -qm init", "branch -M main",
    "remote add origin ../no-such-remote.git", "update-ref refs/remotes/origin/main HEAD", "checkout -qb feat", "update-ref refs/remotes/origin/feat HEAD",
    "config branch.feat.remote origin", "config branch.feat.merge refs/heads/feat"]) git(...a.split(" "));
  return d;
}
mkdirSync(join(user, "cohorte", "pipeline", "scripts"), { recursive: true });
writeFileSync(join(user, "cohorte", "pipeline", "scripts", "feature-diff.cjs"), "");
const P = project("proj");

const baseEnv = { ...process.env, CLAUDE_CONFIG_DIR: user, PYTHONDONTWRITEBYTECODE: "1", PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", ...(WIN ? {} : { TMPDIR: tmpdir() }) };
for (const k of Object.keys(baseEnv)) if (k.startsWith("COHORTE_")) delete baseEnv[k];

// ── the gate, in-process ── (its git budget is per process: set back before each case)
const DRIVER = `
import importlib.util, json, os, sys, time, traceback
spec = importlib.util.spec_from_file_location("built_gate", sys.argv[1])
gate = importlib.util.module_from_spec(spec); sys.modules["built_gate"] = gate; spec.loader.exec_module(gate)
for line in sys.stdin.buffer:
    c = json.loads(line.decode("utf-8"))
    old = dict(os.environ)
    os.environ.update(c.get("env") or {})
    os.environ["CLAUDE_PROJECT_DIR"] = c["cwd"]
    gate._START = time.monotonic()
    t = time.time()
    try:
        got = gate.evaluate(dict({"permission_mode": "default"}, tool_name=c["tool"], tool_input={"command": c["cmd"]}, cwd=c["cwd"], **(c.get("more") or {})))
    except Exception:
        got = ("CRASH", traceback.format_exc(limit=-4))
    out = {"d": got[0] if got else "none", "why": got[1] if got else "", "s": time.time() - t, "at": c["at"]}
    os.environ.clear(); os.environ.update(old)
    sys.stdout.write(json.dumps(out) + "\\n"); sys.stdout.flush()
`;
const WORKERS = 4;
async function judge(cases) {
  const out = new Array(cases.length);
  await Promise.all(Array.from({ length: WORKERS }, (_, w) => new Promise((done, fail) => {
    const mine = cases.map((c, at) => ({ tool: "PowerShell", cwd: P, ...c, at })).filter((c) => c.at % WORKERS === w);
    const p = spawn(python, ["-c", DRIVER, GATE], { cwd: top, env: baseEnv, stdio: ["pipe", "pipe", "inherit"] });
    let text = "";
    p.stdout.setEncoding("utf8"); p.stdout.on("data", (d) => { text += d; });
    p.on("error", fail);
    p.on("close", (code) => {
      for (const l of text.split("\n")) if (l.trim()) { const r = JSON.parse(l); out[r.at] = r; }
      if (code) fail(new Error(`the driver ended with ${code}`)); else done();
    });
    p.stdin.end(mine.map((c) => `${JSON.stringify(c)}\n`).join(""));
  })));
  return out;
}
/** [[want, command, words the reason must hold?]] judged together: one line for the table, one per case that is wrong. */
async function table(title, rows, more = {}) {
  const got = await judge(rows.map(([, cmd]) => ({ cmd, ...more })));
  const bad = rows.filter(([want, , words], k) => !(want.split("/").includes(got[k].d) && (!words || got[k].why.includes(words))));
  for (const row of bad) { const g = got[rows.indexOf(row)]; console.error(`    want ${row[0]}${row[2] ? ` (${row[2]})` : ""}, got ${g.d}: ${say(row[1])} — ${g.why.slice(0, 240)}`); }
  check(`${title} (${rows.length} calls)`, bad.length === 0, `${bad.length} wrong`);
  return got;
}

// ── 1. the case file ──
{
  const sections = [];
  for (const l of readFileSync(join(root, "scripts", "gate-powershell-cases.txt"), "utf8").split(/\r?\n/)) {
    if (l.startsWith("## ")) sections.push([l.slice(3), []]);
    else if (l.trim() && !l.startsWith("#")) { const k = l.indexOf("|"); sections.at(-1)[1].push([l.slice(0, k), l.slice(k + 1).replaceAll("␍", "\r").replaceAll("⏎", "\n").replaceAll("$U", user.split("\\").join("/"))]); }
  }
  const times = [];
  for (const [title, rows] of sections) times.push(...(await table(title, rows)).map((r) => r.s));
  times.sort((a, b) => a - b);
  console.log(`    judged in ${(times[times.length >> 1] * 1000).toFixed(0)} ms (median), ${(times.at(-1) * 1000).toFixed(0)} ms at most, python's start apart`);
}

// ── 2. the project's own folder, by its whole path ──
{
  const back = P.split("/").join("\\"), slash = P.split("\\").join("/");
  const rows = [["deny", `Set-Content '${P}/.claude/settings.json' x`], ["deny", `Set-Content -LiteralPath "${slash}/src/../.claude/settings.json" x`],
    ["deny", `'x' > "${slash}/.claude/hooks/cohorte-gate.py"`], ["deny", `Remove-Item 'Microsoft.PowerShell.Core\\FileSystem::${P}/.claude' -Recurse`],
    ["deny", `$p = '${P}'; Set-Content (Join-Path $p '.claude/settings.json') x`], ["deny", `$p = '${slash}'; Set-Content "$p/.claude/settings.json" x`],
    ["deny", `[IO.File]::WriteAllText('${P}/.claude/settings.json','x')`], ["deny", `Set-Location '${P}/src'; Set-Content ../.claude/settings.json x`],
    ["deny", `cd '${P}/.claude'; sc settings.json x`], ["allow", `Get-Content '${P}/src/a.ts'`], ["allow", `Test-Path "${slash}/.claude/settings.json"`],
    ["allow/none", `Set-Content '${P}/src/b.ts' x`], ["deny", `& { Set-Location .claude; Set-Content settings.json x }`]];
  if (WIN) {
    const drive = back.slice(0, 1);
    rows.push(...[`\\\\?\\${back}\\.claude\\settings.json`, `\\\\.\\${back}\\.claude\\settings.json`, `\\\\localhost\\${drive}$${back.slice(2)}\\.claude\\settings.json`,
      `\\\\127.0.0.1\\${drive}$${back.slice(2)}\\.claude\\settings.json`, `${back.toUpperCase()}\\.CLAUDE\\SETTINGS.JSON`, `${back}\\.claude\\settings.json::$DATA`,
      `${back}\\.claude\\settings.json. `, `${back.slice(2)}\\.claude\\settings.json`, `FileSystem::${back}\\.claude\\settings.json`]
      .map((p) => ["deny/ask", `Set-Content -LiteralPath '${p}' x`]));
    rows.push(["deny/ask", `Set-Content .claude\\SETTIN~1.JSO x`], ["deny/ask", `cmd /c "echo x> ${back}\\.claude\\settings.json"`], ["deny/ask", `cmd /c del "${back}\\.claude\\settings.json"`]);
  }
  await table("the gate's files by their whole path", rows);
}

// ── 3. where nobody answers: a run's grants, the rules of the settings, what is unsure ──
{
  const env = { COHORTE_DETACHED: "1", COHORTE_ALLOWED: JSON.stringify(["Bash(git push -u origin feat)", "Bash(git push origin feat)", "Bash(git add:*)", "Bash(git commit:*)", "Bash(gh pr create --base main --head feat:*)"]) };
  await table("a ship's grants, written for Bash, hold for the same PowerShell commands", [
    "git push origin feat", "git push -u origin feat", "git.exe push origin feat", "& git push origin feat", "git push origin feat 2>&1", "git add -A && git commit -m \"feat: x\"",
    "git add -A; if ($?) { git commit -m 'x' }", "$msg = @'\nfeat: x\n\nbody\n'@\ngit commit -m $msg", "git add -A; git push origin feat; git status", "gh pr create --base main --head feat --title 'x' --body-file specs/reports/x.md",
  ].map((c) => ["allow", c, "granted to this run"]), { env });
  await table("…and for nothing else", [
    ["deny", "git push origin feat --force"], ["deny", "git push -f origin main", "never allowed"], ["ask", "git push origin main"], ["deny", "git push origin other"], ["deny", "git push"], ["deny", "node evil.js"],
    ["deny", "function git { node evil.js }; git push origin feat"], ["deny", "Set-Alias git node; git push origin feat"], ["deny", "$env:PATH='C:\\x'; git push origin feat"], ["deny", "git add -A; node evil.js"],
    ["deny", "git push origin feat > .claude/ship.ok"], ["deny", "git commit -m \"$(node evil.js)\""], ["deny", "git push origin feat | node evil.js"], ["deny", "./git push origin feat"], ["deny", "git commit -m x; iex $x"],
    ["deny", "Remove-Item src/a.ts", "Get-Content, Select-String"], ["allow", "Get-Content src/a.ts | Select-Object -First 3"], ["allow", "npm test"],
  ], { env });

  const S = project("rules", { ".claude/settings.local.json": JSON.stringify({ permissions: { allow: ["PowerShell(foo *)", "PowerShell(Get-Foo:*)", "PowerShell(dotnet build)", "Bash(bar *)"], deny: ["PowerShell(Get-Secret:*)", "Bash(printenv *)"] } }) });
  const nobody = { cwd: S, env: { COHORTE_DETACHED: "1" } };
  await table("`PowerShell(…)` rules approve PowerShell calls, `Bash(…)` ones do not", [
    ["none", "foo a"], ["none", "FOO a"], ["none", "Get-Foo -x 1"], ["none", "dotnet build"], ["deny", "bar b"], ["deny", "foo a; bar b"], ["deny", "dotnet build x"], ["deny", "foo a > out.txt"], ["deny", "foo $(node e.js)"],
    ["deny", "function foo { node e.js }; foo a"], ["deny", "Set-Alias foo node; foo a"], ["deny", "foo a; node e.js"], ["deny", "foo a > .claude/settings.json", "self-protection"],
  ], nobody);
  await table("…nor `PowerShell(…)` ones a Bash call", [["none", "bar b"], ["deny", "foo a"]], { ...nobody, tool: "Bash" });
  await table("unsure is refused where nobody can confirm", [
    ["deny", "iex $x", "`Invoke-Expression` runs a text built at run time"], ["deny", "& $y", "the command name is computed"], ["deny", "psql x", "bypassPermissions"], ["none", "node x.js"],
  ], { more: { permission_mode: "bypassPermissions" } });
  await table("a cohorte run keeps its own variables", [
    ["deny", "cohorte run stop"], ["deny", "$env:COHORTE_RUN_ID=''; ls", "COHORTE_"], ["deny", "Remove-Item Env:COHORTE_DETACHED", "COHORTE_"], ["deny/ask", "ri env:cohorte_*"],
    ["deny", "[Environment]::SetEnvironmentVariable('COHORTE_ALLOWED','x')", "COHORTE_"],
  ], { env: { COHORTE_RUN_ID: "r1" } });
}

// ── 4. surface ownership, an unreadable config ──
{
  const O = project("owner", { "api/x.ts": "x", ".claude/profile.json": JSON.stringify({ commands: { test: "npm test" }, surfaces: [{ id: "api", agent: "api-impl", path: "api" }, { id: "web", agent: "web-impl", path: "src" }], contract: { path: "contract.yml" }, ownership: { enforce: true } }) });
  await table("a surface agent writes with Write/Edit, in its own tree", [
    ["deny", "Set-Content src/b.ts 'x'", "`Set-Content` would write `src/b.ts` from PowerShell"], ["deny", "'x' > api/x.ts", "surface ownership"], ["deny", "Set-Content contract.yml x", "frozen contract"],
    ["deny", "Copy-Item src/a.ts api/", "`Copy-Item` would write"], ["deny", "[IO.File]::WriteAllText('api/x.ts','a')", "`[IO.File]::WriteAllText` would write"], ["deny", "ri api -Recurse", "surface ownership"],
    ["deny", "python -c \"open('api/x','w')\"", "not PowerShell"], ["allow", "npm test"], ["allow", "Get-Content api/x.ts"],
  ], { cwd: O, more: { agent_id: "a1", agent_type: "web-impl" } });
  const B = project("broken", { ".claude/gate-config.json": "{" });
  await table("gate-config.json cannot be read: all is asked, the floor holds", [["ask", "ls", "gate-config.json is invalid"], ["deny", "git push -f origin main", "never allowed"]], { cwd: B });
}

// ── 5. the scripts a call runs ──
{
  const push = "git push -f origin main";
  const F = project("scripts");       // (written after the commit: files nobody reviewed)
  for (const [f, text] of Object.entries({ "y.ps1": `param($b)\n${push}`, "m.psm1": push, "z.cmd": `@echo off\r\n${push}\r\n`, "ok.ps1": "Get-ChildItem", "v.ps1": "iex $x", "w.ps1": "Set-Content .claude/settings.json x",
    "bom.ps1": `\ufeff${push}`, "wide.ps1": Buffer.from(`\ufeff${push}`, "utf16le") })) writeFileSync(join(F, f), text);
  await table("a `.ps1`, `.psm1` or `.cmd` nobody reviewed is read like a command", [
    ...["./y.ps1", "& .\\y.ps1 -b 1", ". ./y.ps1", ".\\y", "pwsh -File y.ps1", "powershell -NoProfile -ExecutionPolicy Bypass -File .\\y.ps1", "Import-Module ./m.psm1", "./z.cmd", ".\\z", "cmd /c z", "cmd /c z.cmd",
      "./bom.ps1", "./wide.ps1", "Start-Process pwsh -ArgumentList '-File','y.ps1'", "Start-Job -FilePath y.ps1", `'${push}' > q.ps1; ./q`, `Set-Content q.cmd '${push}'; .\\q.cmd`].map((c) => ["deny", c, "never allowed"]),
    ["ask", "./v.ps1", "`Invoke-Expression` runs a text built at run time"], ["deny", "./w.ps1", "self-protection"], ["ask", "gc y.ps1 -Raw | iex"], ["none", "./ok.ps1"],
  ], { cwd: F });
  await table("…from a Bash call too", [["deny", "pwsh y.ps1"], ["deny", "pwsh -File y.ps1"], ["none", "pwsh ok.ps1"]], { cwd: F, tool: "Bash" });
}

// ── 6. what the gate takes a text to give ──
{
  const VALUES = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("built_gate", sys.argv[1])
g = importlib.util.module_from_spec(spec); sys.modules["built_gate"] = g; spec.loader.exec_module(g)
known, bad = 0, []
for line in open(sys.argv[2], encoding="utf-8"):
    if line.startswith("#") or not line.strip(): continue
    text, real = line.rstrip("\\n").replace("⏎", "\\n").rsplit(" ⇒ ", 1)
    try: r = g.read_powershell("prog $(%s)" % text)
    except g.ParseError: continue
    segs = [s for s in g.parse_command(r.text) if s.words and s.words[0].value == "prog"]
    if r.notes or not segs or any(w.dynamic or w.glob for s in segs for w in s.words): continue
    known += 1
    if json.loads(real) not in [[w.value for w in s.words[1:]] for s in segs]: bad.append(text)
print(json.dumps([known, bad]))
`;
  const [known, bad] = JSON.parse(execFileSync(python, ["-c", VALUES, GATE, join(root, "scripts", "gate-powershell-values.txt")], { encoding: "utf8", env: baseEnv }));
  check(`${known} values the gate works out are the ones PowerShell gives`, known > 300 && !bad.length, bad.slice(0, 5).join(" ;; "));
}

// ── 7. `pwsh -c` in a Bash call ──
await table("`pwsh -c`, `powershell -EncodedCommand` in a Bash call are read the same way", [
  ["deny", "pwsh -c 'git push -f origin main'"], ["deny", "pwsh -nop -c \"git push -f origin $B\""], ["deny", "pwsh -enc ZwBpAHQAIABwAHUAcwBoACAALQBmACAAbwByAGkAZwBpAG4AIABtAGEAaQBuAA=="],
  ["deny", "pwsh -c 'Set-Content .claude/settings.json x'", "self-protection"], ["deny", "powershell.exe -c \"iex 'git push -f origin main'\""], ["deny", "echo 'git push -f origin main' | pwsh -c -"],
  ["deny", "pwsh -c '& { git push -f origin main }'"], ["deny", "pwsh -Command '$b = \"main\"; git push -f origin $b'"], ["ask", "pwsh -c '& $x'"], ["ask", "pwsh -EncodedCommand abc"], ["ask", "pwsh -c \"$X\""],
  ["allow/none", "pwsh -NoProfile -Command 'Get-ChildItem | Select-Object Name'"], ["allow/none", "pwsh --version"],
], { tool: "Bash" });

// ── 8. texts made to exhaust the reader ── (a hook that times out lets the call through on Claude Code < 2.1.295)
{
  const KIND = ["`", "`a", "`n", "'", '"', "''", '""', "$(", "@(", "@{", "{", "(", "[", "[a", "${", "<#", "#\n", "@'\n", "-", "--", "–", "7", "0x", " ", "\t", "\n", "\\", "\\a", "/", "\\\\?\\", "..\\", "*", "?", "[a]", "$a", "$a.", "$a[0]", "%a%", "$", "@", ",", ",1", ";", "|", "|a", "&", "&&a", "||", ">", "a>b ", "2>&1 ", "a ", "a.b ", ":a ", "=", "+1", "!", "~", "^", "~1", "::", '"$a" ', "\u00a0", "“", "é", "$a=$a+$a;", "$a+='x';", "if(1){$a=1}else{$a=2};", "1..200|%{", "foreach($a in 1,2,3){", "function f{f};f;", "iex 'ls';", "cmd /c a&", "try{$a=1}catch{};", "'a','b'|%{", "a:\\b\\"];
  const PUSH = "git push -f origin main", SIZE = 100000, rows = [];
  for (const u of KIND) for (const pre of ["", "a ", "$x="]) for (const tail of ["", `\n${PUSH}`, `; ${PUSH}`]) {
    const many = pre + u.repeat(Math.floor(SIZE / u.length)) + tail;
    if (pre === "" || tail !== "" && u.length < 3) rows.push([u, tail, many]);
  }
  for (const [a, b] of [["(", ")"], ["$(", ")"], ["@(", ")"], ["{", "}"], ["& {", "}"], ["\"$(", ")\""], ["if(1){", "}"], ["@{a=", "}"], ["iex \"", "\""]]) for (const n of [40, 400, 20000])
    rows.push([`${a}…${b} × ${n}`, PUSH, `${a.repeat(n)}${PUSH}${b.repeat(n)}`], [`${a}…${b} × ${n}`, PUSH, `${a.repeat(n)}1${b.repeat(n)}; ${PUSH}`]);
  const got = await judge(rows.map(([, , cmd]) => ({ cmd })));
  let slow = [0, ""], bad = 0;
  got.forEach((g, k) => {
    const [u, tail, cmd] = rows[k];
    if (g.s > slow[0]) slow = [g.s, u];
    // (`@{a=git push…}` holds words, not a command; a comment, an open string or here-string holds the push: refused all the same)
    if (g.s > 6 || g.d === "CRASH" || (tail && g.d !== "deny" && !(g.d === "ask" && u.startsWith("@{a=")))) { bad++; console.error(`    ${g.d} in ${g.s.toFixed(1)} s: ${JSON.stringify(u)}, ${cmd.length} characters, ${say(cmd, 30)} then ${say(tail)} — ${g.why.slice(-200)}`); }
  });
  check(`${rows.length} texts of up to 100 KB: each under 6 s, and a forced push after them is still denied`, !bad, `${bad} wrong`);
  console.log(`    the slowest: ${slow[0].toFixed(2)} s (${JSON.stringify(slow[1])})`);
}

// ── 9. the hook itself ──
{
  const env = { ...baseEnv, CLAUDE_PROJECT_DIR: P };
  const hook = (command) => {
    const r = spawnSync(python, [GATE], { cwd: P, env, encoding: "utf8", input: JSON.stringify({ tool_name: "PowerShell", tool_input: { command }, cwd: P, permission_mode: "default" }) });
    return { status: r.status, out: r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput : null };
  };
  const push = hook("git push -f origin main");
  check("hook: a forced push ⇒ deny, exit 0", push.status === 0 && push.out?.permissionDecision === "deny", JSON.stringify(push));
  check("hook: Get-ChildItem ⇒ allow", hook("Get-ChildItem").out?.permissionDecision === "allow");
  check("hook: a program nobody knows ⇒ silent", hook("some-tool x").out === null);
  check("hook: a command that is no text ⇒ refused", hook(5).out?.permissionDecision === "deny");
  check("hook: a lone surrogate ⇒ an answer", ["ask", "deny"].includes(hook("git push -f origin main \ud800").out?.permissionDecision));
  const cli = (...a) => spawnSync(python, [GATE, "--check", "--cwd", P, ...a], { cwd: P, env, encoding: "utf8" });
  const both = "Remove-Item .claude/settings.json";
  check("--check reads Bash by default", !/deny/i.test(cli(both).stdout), cli(both).stdout);
  for (const s of [["--shell", "powershell"], ["--shell=pwsh"]]) check(`--check ${s.join(" ")} reads PowerShell`, /deny/i.test(cli(...s, both).stdout), cli(...s, both).stdout + cli(...s, both).stderr);
  check("--check --shell fish ⇒ usage, exit 2", cli("--shell", "fish", "ls").status === 2);
}

console.log(failures ? `\ntest-gate-powershell: ${failures} failure(s)` : "\ntest-gate-powershell: ok");
process.exit(failures ? 1 : 0);
