#!/usr/bin/env node
// Behavioural tests for scripts/lib/*.cjs — what the Node ports of the pipeline scripts share: running a command
// without a shell (Windows .cmd shims included), stopping a process tree, a lock that outlives its holder, text in
// and out (BOM, CRLF, atomic writes), comparing paths, reading arguments, the profile and the machine's config.
//
//   node scripts/test-portable.mjs
//
// The Windows rules that are pure (which file a name runs, the cmd.exe line of a batch file) are checked on every
// platform; the ones that need the OS (a real .cmd round trip, taskkill) only run there.

import { spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { devNull, hostname, tmpdir } from "node:os";
import { delimiter, dirname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);
const L = require("./lib/index.cjs");
const { cmdShim, standIn } = require("./ci/stand-in.cjs");
const WIN = process.platform === "win32";
const NODE = process.execPath;

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); }
};
const section = (t) => console.log(`\n${t}`);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await wait(50); } return fn(); };

const d = realpathSync.native(mkdtempSync(join(tmpdir(), "cohorte-portable-")));
const noConfig = join(d, "empty.gitconfig"); writeFileSync(noConfig, ""); // (an empty file, not the null device: git for Windows cannot open `\\.\nul`)
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
Object.assign(gitEnv, { GIT_CONFIG_GLOBAL: noConfig, GIT_CONFIG_NOSYSTEM: "1" });
const g = (cwd, ...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, env: gitEnv, encoding: "utf8" });

try {
  // ── run ──────────────────────────────────────────────────────────────────────────────────────────────────────
  section("run — a command, no shell");
  {
    const nasty = ["a b", 'say "hi"', "50%", "a&b|c", "^caret", "$HOME", "back\\slash\\", "", "é ü 日本", "semi;colon", "(paren)", "*.md"];
    const echo = join(d, "echo.cjs");
    writeFileSync(echo, "process.stdout.write(JSON.stringify(process.argv.slice(2)))\n");
    const r = L.run(NODE, [echo, ...nasty]);
    check("every argument arrives as written (spaces, quotes, % & | ^ $ \\ ; * and an empty one)", r.status === 0 && r.stdout === JSON.stringify(nasty), r);
    check("the exit status is the program's", L.run(NODE, ["-e", "process.exit(3)"]).status === 3);
    const missing = L.run("cohorte-no-such-command-xyz", ["x"]);
    check("a command that does not exist is status 127 with a message, not a throw", missing.status === 127 && /not found/.test(missing.stderr) && missing.error, missing);
    const slow = L.run(NODE, ["-e", "setTimeout(()=>{},30000)"], { timeout: 400 });
    check("a timeout is status 124, timedOut", slow.status === 124 && slow.timedOut === true, slow);
    check("input is handed on stdin; trim strips the output", L.run(NODE, ["-e", "process.stdin.pipe(process.stdout)"], { input: "  hello\n", trim: true }).stdout === "hello");
    check("env is added to the environment, not put in its place", L.run(NODE, ["-e", "process.stdout.write(process.env.COHORTE_T+':'+(process.env.PATH||process.env.Path?'path':'none'))"], { env: { COHORTE_T: "1" } }).stdout === "1:path");
    const log = join(d, "run.log"); const fd = openSync(log, "w");
    L.run(NODE, ["-e", "console.log('out');console.error('err')"], { stdout: fd, stderr: fd }); closeSync(fd);
    const inFile = join(d, "stdin.bin"); writeFileSync(inFile, Buffer.from([0x61, 0xe9, 0x00, 0xff, 0x0a]));
    const inFd = openSync(inFile, "r");
    const hex = L.run(NODE, ["-e", "const c=[];process.stdin.on('data',x=>c.push(x)).on('end',()=>process.stdout.write(Buffer.concat(c).toString('hex')))"], { stdin: inFd }); closeSync(inFd);
    check("stdin: a file descriptor is read by the program as bytes (nothing decoded on the way)", hex.status === 0 && hex.stdout === "61e900ff0a", hex);
    check("stdout and stderr can go to a file descriptor instead", /out/.test(readFileSync(log, "utf8")) && /err/.test(readFileSync(log, "utf8")));
    if (WIN) {
      const bat = join(d, "shim dir", "echo args.cmd");
      mkdirSync(dirname(bat));
      writeFileSync(bat, `@echo off\r\n"${NODE}" "${echo}" %*\r\n`);
      const viaCmd = nasty.filter((a) => a !== "");
      const unquoted = viaCmd.filter((a) => !a.includes('"')); const plain = viaCmd.filter((a) => !/[&|<>^%()]/.test(a));
      for (const [what, args] of [["the ones without a double quote", unquoted], ["the ones without & | < > ^ % ( )", plain]]) {
        const w = L.run(bat, args);
        check(`Windows: a .cmd in a folder with a space gets every argument intact — ${what}`, args.length > 1 && w.status === 0 && w.stdout === JSON.stringify(args), w);
      }
      const mixed = L.run(bat, viaCmd);
      check("…a double quote in one and an `&` in another: refused, nothing run", unquoted.length < viaCmd.length && plain.length < viaCmd.length
        && mixed.status !== 0 && mixed.stdout === "" && /double quote/.test(mixed.stderr), mixed);
      const npm = L.run("npm", ["--version"], { trim: true });
      check("Windows: `npm` (npm.cmd) runs by its bare name", npm.status === 0 && /^\d+\./.test(npm.stdout), npm);
    }
  }

  section("resolveCommand / spawnPlan — which file a name runs");
  {
    check("a name on PATH resolves to an existing file", (() => { const p = L.resolveCommand("git"); return p && existsSync(p); })());
    check("a name that is nowhere is null", L.resolveCommand("cohorte-no-such-command-xyz") === null);
    const files = new Set(["C:\\nodejs\\npm.cmd", "C:\\nodejs\\npm", "C:\\nodejs\\node.exe", "C:\\Git\\cmd\\git.exe", "C:\\repo\\git.cmd", "C:\\repo\\node_modules\\.bin\\playwright.cmd", "C:\\repo\\node_modules\\.bin\\playwright", "C:\\tools\\gh.EXE"]);
    const w = { platform: "win32", env: { Path: "C:\\nodejs;C:\\Git\\cmd;\"C:\\tools\"", PATHEXT: ".COM;.EXE;.BAT;.CMD", ComSpec: "C:\\Windows\\System32\\cmd.exe" }, cwd: "C:\\repo", exists: (p) => [...files].some((f) => f.toLowerCase() === p.toLowerCase()) };
    check("win32: `npm` is npm.cmd (PATHEXT), never the extension-less sh shim beside it", L.resolveCommand("npm", w) === "C:\\nodejs\\npm.cmd", L.resolveCommand("npm", w));
    check("win32: PATH is read whatever its case (Path), quoted entries included", L.resolveCommand("gh", w)?.toLowerCase() === "c:\\tools\\gh.exe", L.resolveCommand("gh", w));
    check("win32: the current folder is not searched for a bare name (a planted git.cmd)", L.resolveCommand("git", w) === "C:\\Git\\cmd\\git.exe", L.resolveCommand("git", w));
    check("win32: a relative path resolves against cwd, with PATHEXT", L.resolveCommand("node_modules/.bin/playwright", w) === "C:\\repo\\node_modules\\.bin\\playwright.cmd", L.resolveCommand("node_modules/.bin/playwright", w));
    const exe = L.spawnPlan("node", ["-v"], w);
    check("win32: an .exe is spawned directly", exe.file === "C:\\nodejs\\node.exe" && exe.args.join() === "-v" && !exe.options.windowsVerbatimArguments, exe);
    const cmd = L.spawnPlan("npm", ["run", "a b"], w);
    check("win32: a .cmd goes through cmd.exe /d /s /c with a verbatim, pre-escaped line",
      cmd.file === "C:\\Windows\\System32\\cmd.exe" && cmd.args.slice(0, 3).join(" ") === "/d /s /c" && cmd.options.windowsVerbatimArguments === true
      && cmd.args[3] === '"C:\\nodejs\\npm.cmd ^"run^" ^"a^ b^""', cmd);
    check("win32: an argument with a line break is refused for a batch file, not mangled", !!L.spawnPlan("npm", ["a\nb"], w).error);
    // Batch files outside node_modules/.bin: how often cmd reads their arguments again is not known, so what could
    // leave its quotes there is refused; the exact line of everything else.
    {
      const files = ["C:\\Program Files\\nodejs\\npm.cmd", "C:\\n\\pnpm.cmd", "C:\\n\\playwright.cmd", "C:\\r\\node_modules\\.bin\\pw.cmd"];
      const at = (file, args) => L.spawnPlan(file, args, { platform: "win32", env: { PATHEXT: ".COM;.EXE;.BAT;.CMD", ComSpec: "C:\\W\\cmd.exe" }, cwd: "C:\\r", exists: (p) => files.includes(p) });
      const escapes = ['a" & calc & "', 'x"|more', '"<in', '">out', '"^', '"%PATH%"', '")', 'a"&b'];
      const open = files.slice(0, 3).flatMap((f) => escapes.filter((a) => !at(f, ["run", a]).error).map((a) => `${f} ${a}`));
      check(`win32: a quote with a character cmd reads is refused for npm.cmd, pnpm.cmd, a global playwright.cmd (${escapes.length} arguments)`, open.length === 0, open);
      // cmd's quote state goes from one argument to the next: what one leaves open, a later one is read in. The model
      // below reads the line a second time as cmd does (a quote toggles, a backslash means nothing to it).
      const apart = [['x"', "&calc&"], ["&calc&", 'x"'], ['x"', "ok", "a|b"], ['say "hi"', "%PATH%"], ['"', "(x)"], ['x"', '"', "a&b"], ['x\\"', "a>b"]];
      const across = files.slice(0, 3).flatMap((f) => apart.filter((a) => !at(f, ["run", ...a]).error).map((a) => `${f} ${a.join(" ")}`));
      check(`…in one argument or in two (${apart.length} pairs)`, across.length === 0, across);
      const again = (args) => { let quoted = false; let out = ""; for (const c of args.map((a) => `"${a.replace(/(\\*)"/g, '$1$1\\"')}"`).join(" ")) { if (c === '"') quoted = !quoted; else if (!quoted) out += c; } return out; };
      const pieces = ['x"', '"y', 'say "hi"', "a&b", "|more", "50%", "(z)", "plain", "a b", "", "\\", 'e\\"'];
      const leaks = pieces.flatMap((a) => pieces.flatMap((b) => pieces.map((c) => [a, b, c]))).filter((a) => !at(files[0], a).error && /[&|<>^%()]/.test(again(a)));
      check("…no accepted line of three arguments leaves one of these characters outside quotes on a second reading", /&/.test(again(['x"', "&calc&"])) && leaks.length === 0, leaks.slice(0, 5));
      check("…the refusal names the file and what to do", /double quote.*npm\.cmd.*node_modules\/\.bin/.test((at(files[0], ['a"&b']).error || {}).message), at(files[0], ['a"&b']).error);
      check("…and a line break always is", files.every((f) => at(f, ["a\nb"]).error && at(f, ["a\rb"]).error));
      const lineOf = (f, ...a) => { const p = at(f, a); return p.error ? p.error.message : p.args.join(" "); };
      check("…without a quote they stay inside theirs: the exact line", lineOf(files[0], "run", "a&b", "50%", "c d") === '/d /s /c "C:\\Program^ Files\\nodejs\\npm.cmd ^"run^" ^"a^&b^" ^"50^%^" ^"c^ d^""', lineOf(files[0], "run", "a&b", "50%", "c d"));
      check("…a quote alone is escaped, not refused: the exact line", lineOf(files[1], 'say "hi"', "e\\") === '/d /s /c "C:\\n\\pnpm.cmd ^"say^ \\^"hi\\^"^" ^"e\\\\^""', lineOf(files[1], 'say "hi"', "e\\"));
      check("…a node_modules/.bin shim is known to read them twice: escaped twice, not refused", lineOf(files[3], 'a"&b') === '/d /s /c "C:\\r\\node_modules\\.bin\\pw.cmd ^^^"a\\^^^"^^^&b^^^""', lineOf(files[3], 'a"&b'));
    }
    check("posix: the command is spawned as given", L.spawnPlan("npm", ["x"], { platform: "linux" }).file === "npm");
    // The shims npm and pnpm write (npm's cmd-shim with and without a `#!` line, pnpm's @zkochan/cmd-shim): the program is
    // started, not the shim — a line break, a quote beside a `%`, 20 000 characters arrive as they are.
    {
      const HEAD = ["@ECHO off", "GOTO start", ":find_dp0", "SET dp0=%~dp0", "EXIT /b", ":start", "SETLOCAL", "CALL :find_dp0"];
      const text = {
        "C:\\n\\claude.cmd": [...HEAD, '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*'],
        "C:\\n\\old.cmd": cmdShim("node_modules\\old\\cli.js").split("\r\n"),
        "C:\\n\\flags.cmd": cmdShim("node_modules\\old\\cli.js").replace('"%_prog%"  ', '"%_prog%" --no-warnings --stack-size=2000 ').split("\r\n"),
        "C:\\p\\claude.cmd": ["@SETLOCAL", "@IF NOT DEFINED NODE_PATH (", '  @SET "NODE_PATH=C:\\p\\5\\node_modules"', ") ELSE (", '  @SET "NODE_PATH=C:\\p\\5\\node_modules;%NODE_PATH%"', ")",
          '@IF EXIST "%~dp0\\node.exe" (', '  "%~dp0\\node.exe"  "%~dp0\\5\\node_modules\\x\\cli.js" %*', ") ELSE (", "  @SET PATHEXT=%PATHEXT:;.JS;=;%", '  node  "%~dp0\\5\\node_modules\\x\\cli.js" %*', ")"],
        "C:\\p\\exe.cmd": ["@SETLOCAL", '@"%~dp0\\5\\x.exe"   %*'],
        "C:\\n\\gone.cmd": [...HEAD, '"%dp0%\\node_modules\\gone\\gone.exe"   %*'],
        "C:\\n\\own.cmd": [...HEAD, "SET TOKEN=1", '"%dp0%\\node_modules\\old\\x.exe"   %*'],
        "C:\\n\\two.cmd": [...HEAD, '"%dp0%\\node_modules\\old\\x.exe"   %*', '"%dp0%\\node_modules\\old\\y.exe"   %*'],
        "C:\\n\\sh.cmd": cmdShim("node_modules\\old\\cli.sh").replace("_prog=node\"", "_prog=sh\"").replace("node.exe", "sh.exe").split("\r\n"),
        "C:\\n\\percent.cmd": [...HEAD, '"%APPDATA%\\x.exe"   %*'],
      };
      const there = [...Object.keys(text), "C:\\n\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe", "C:\\n\\node_modules\\old\\cli.js", "C:\\n\\node_modules\\old\\cli.sh", "C:\\n\\node_modules\\old\\x.exe", "C:\\n\\node_modules\\old\\y.exe", "C:\\p\\5\\node_modules\\x\\cli.js", "C:\\p\\5\\x.exe", "C:\\nodejs\\node.exe"];
      const at = (dir, extra = []) => ({ platform: "win32", env: { Path: `${dir};C:\\nodejs`, PATHEXT: ".COM;.EXE;.BAT;.CMD", SystemRoot: "C:\\W" }, cwd: "C:\\repo", exists: (p) => [...there, ...extra].some((f) => f.toLowerCase() === p.toLowerCase()), read: (f) => text[f].join("\r\n") });
      const odd = ["--settings", '{"a":"50%"}', "one\ntwo", "Bash(rm -rf *)", "x".repeat(20000)];
      const exe = L.spawnPlan("claude", odd, at("C:\\n"));
      check("win32: npm's shim of an .exe (claude): that .exe, every argument as it is", exe.file === "C:\\n\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe" && JSON.stringify(exe.args) === JSON.stringify(odd) && !exe.options.windowsVerbatimArguments && exe.options.windowsHide === true, exe);
      const js = L.spawnPlan("old", odd, at("C:\\n"));
      check("…npm's shim of a script: node with it", js.file === "C:\\nodejs\\node.exe" && js.args[0] === "C:\\n\\node_modules\\old\\cli.js" && js.args.length === 6, [js.file, js.args?.[0]]);
      check("…the node.exe beside the shim first, as the shim does", L.spawnPlan("old", [], at("C:\\n", ["C:\\n\\node.exe"])).file === "C:\\n\\node.exe");
      check("…with the options its `#!` line gave node", L.spawnPlan("flags", ["a"], at("C:\\n")).args.join(" ") === "--no-warnings --stack-size=2000 C:\\n\\node_modules\\old\\cli.js a", L.spawnPlan("flags", ["a"], at("C:\\n")));
      const pn = L.spawnPlan("claude", ["a"], at("C:\\p"));
      check("…pnpm's: the script, with the NODE_PATH it sets", pn.args.join(" ") === "C:\\p\\5\\node_modules\\x\\cli.js a" && pn.options.env.NODE_PATH === "C:\\p\\5\\node_modules", pn);
      check("…pnpm's of an .exe", L.spawnPlan("exe", ["a"], at("C:\\p")).file === "C:\\p\\5\\x.exe");
      const cmdExe = (n) => L.spawnPlan(n, ["a"], at("C:\\n")).options?.windowsVerbatimArguments === true;
      check("…a shim whose program is gone, a line we do not know, two programs, another interpreter, a variable in the path: cmd.exe runs the file", ["gone", "own", "two", "sh", "percent"].every(cmdExe), ["gone", "own", "two", "sh", "percent"].filter((n) => !cmdExe(n)));
      const far = L.spawnPlan("claude", ["x".repeat(40000)], at("C:\\n")); const near = L.spawnPlan("gone", ["x".repeat(9000)], at("C:\\n"));
      check("win32: a line longer than Windows takes is refused, with both numbers", /claude\.exe is 4\d{4} characters long, Windows takes 32766/.test(far.error?.message) && /gone\.cmd is 9\d{3} characters long, Windows takes 8191/.test(near.error?.message), [far.error, near.error]);
      check("win32: a script given by its path runs with node", L.spawnPlan("C:\\n\\node_modules\\old\\cli.js", ["a"], at("C:\\n")).args.join(" ") === "C:\\n\\node_modules\\old\\cli.js a");
      const none = L.spawnPlan("gh", ["a"], at("C:\\n", ["C:\\repo\\gh.exe"]));
      check("win32: a name found nowhere is not left to the current folder (a planted gh.exe)", none.missing === true && none.file === "C:\\W\\System32\\gh", none);
    }
    {
      const p = L.startProgramSync("cohorte-no-such-command-xyz", ["a"], { encoding: "utf8" });
      check("startProgramSync of a missing program: spawnSync's answer, under its own name", p.status === null && p.error?.code === "ENOENT" && /cohorte-no-such-command-xyz/.test(p.error.message), p.error);
      const bin = join(d, "stand in"); const echo = "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), pid: process.pid }))";
      const tool = standIn(bin, "a-tool", echo);
      const odd = ["", "a b", 'say "hi"', "50%PATH%", "one\ntwo", "a&b|c>d^e!f", "C:\\dir\\", "l'été ✓", '{"permissions":{"deny":["Bash(rm *)"]}}', "y".repeat(12000)];
      const got = (r) => { try { return JSON.parse(r.stdout); } catch { return { argv: null, pid: null, r }; } };
      const byPath = L.startProgramSync(tool, odd, { encoding: "utf8" });
      check("a program npm installed: every argument arrives as it was given", JSON.stringify(got(byPath).argv) === JSON.stringify(odd), byPath.error || byPath.stderr || byPath.stdout?.slice(0, 300));
      const byName = L.startProgramSync("a-tool", ["x"], { encoding: "utf8", env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` } });
      check("…found by its name on the PATH it is given", JSON.stringify(got(byName).argv) === '["x"]', byName.error || byName.stderr);
      check("…and the pid is the program's own, not a cmd.exe around it", got(byPath).pid === byPath.pid && byPath.pid > 0, [got(byPath).pid, byPath.pid]);
    }
    {
      const rows = [{ pid: 10, ppid: 4, ms: 1000 }, { pid: 11, ppid: 10, ms: 2000 }, { pid: 12, ppid: 99, ms: 3000 }, { pid: 20, ppid: 11, ms: 1500 }, { pid: 21, ppid: 21, ms: 1 }];
      const f = Object.fromEntries(L.winFamily(rows).map((p) => [p.pid, [p.ppid, p.orphanOf]]));
      check("win32: a parent that is gone, or started after its child (its number was given again), is no parent", JSON.stringify(f) === JSON.stringify({ 10: [0, 4], 11: [10, null], 12: [0, 99], 20: [0, 11], 21: [0, 21] }), f);
      const me = L.processes().find((p) => p.pid === process.pid);
      check("processes(): this one is listed, with its parent and its start", me?.ppid === process.ppid && Math.abs(me.start - L.procStart(process.pid)) <= 2, me);
    }
    const line = (...a) => L.winCommandLine("C:\\t\\x.cmd", a);
    check("cmd line: quotes inside an argument are backslash-escaped, then every cmd metacharacter gets a caret", line('say "hi"') === '"C:\\t\\x.cmd ^"say^ \\^"hi\\^"^""', line('say "hi"'));
    check("cmd line: %VAR% cannot expand", line("%PATH%") === '"C:\\t\\x.cmd ^"^%PATH^%^""', line("%PATH%"));
    check("cmd line: a trailing backslash does not swallow the closing quote", line("C:\\dir\\") === '"C:\\t\\x.cmd ^"C:\\dir\\\\^""', line("C:\\dir\\"));
    check("cmd line: & | < > are literal", line("a&b|c<d>e") === '"C:\\t\\x.cmd ^"a^&b^|c^<d^>e^""', line("a&b|c<d>e"));
    check("cmd line: a node_modules/.bin shim is escaped twice (it re-expands %*)", L.winCommandLine("C:\\r\\node_modules\\.bin\\pw.cmd", ["a b"]) === '"C:\\r\\node_modules\\.bin\\pw.cmd ^^^"a^^^ b^^^""', L.winCommandLine("C:\\r\\node_modules\\.bin\\pw.cmd", ["a b"]));
  }

  // ── process trees ────────────────────────────────────────────────────────────────────────────────────────────
  section("spawnTree / killTree — a whole tree");
  {
    // parent → child (→ the same program again): each writes its pid, then stays alive
    const tree = join(d, "tree.cjs");
    writeFileSync(tree, `const fs=require('fs'),cp=require('child_process');const [dir,depth,stubborn]=process.argv.slice(2);
if(stubborn==='1')process.on('SIGTERM',()=>{});
fs.writeFileSync(dir+'/pid.'+depth,String(process.pid));
if(+depth>0)cp.spawn(process.execPath,[__filename,dir,String(depth-1),stubborn],{stdio:'ignore'});
setInterval(()=>{},1000);\n`);
    const pids = (dir) => readdirSync(dir).filter((f) => f.startsWith("pid.")).map((f) => Number(readFileSync(join(dir, f), "utf8")));
    const started = async (dir, n) => until(() => { try { return pids(dir).length === n && pids(dir).every(Boolean); } catch { return false; } });

    const t1 = join(d, "t1"); mkdirSync(t1);
    const h = L.spawnTree(NODE, [tree, t1, "2", "0"]);
    check("the tree started (a parent, its child, its grandchild)", await started(t1, 3), readdirSync(t1));
    const all = pids(t1);
    check("the handle carries the root's pid and start", h.pid === all.find((p) => p === h.pid) && Math.abs(h.start - Date.now() / 1000) < 30);
    if (!WIN) check("descendants() lists the child and the grandchild", all.filter((p) => p !== h.pid).every((p) => L.descendants(h.pid).includes(p)), L.descendants(h.pid));
    await h.kill(3000);
    const res = await h.done;
    check("kill() stops the parent, the child and the grandchild", await until(() => all.every((p) => !L.pidAlive(p)), 5000), all.map((p) => [p, L.pidAlive(p)]));
    check("done resolves with a non-zero status, never rejects", res.status !== 0 && res.timedOut === false, res);

    const t2 = join(d, "t2"); mkdirSync(t2);
    const stubborn = L.spawnTree(NODE, [tree, t2, "1", "1"]);
    await started(t2, 2);
    const t0 = Date.now();
    await L.killTree(stubborn.pid, { graceMs: 600 });
    check("a tree that ignores the polite stop is killed after the grace period", await until(() => pids(t2).every((p) => !L.pidAlive(p)), 4000) && Date.now() - t0 < 6000, Date.now() - t0);

    const t3 = join(d, "t3"); mkdirSync(t3);
    const timed = L.spawnTree(NODE, [tree, t3, "1", "0"], { timeoutMs: 1500, graceMs: 1000 });
    const tr = await timed.done;
    check("timeoutMs: status 124, timedOut, and the whole tree is gone", tr.status === 124 && tr.timedOut === true && await until(() => pids(t3).every((p) => !L.pidAlive(p)), 5000), tr);

    const t4 = join(d, "t4"); mkdirSync(t4);
    const s4 = L.spawnTree(NODE, [tree, t4, "1", "0"]);
    await started(t4, 2);
    const p4 = pids(t4);
    L.killTreeSync(s4.pid, { graceMs: 2000 });
    check("killTreeSync (for an exit handler) stops the tree without the event loop", await until(() => p4.every((p) => !L.pidAlive(p)), 4000), p4.map((p) => L.pidAlive(p)));

    if (!WIN) {
      // The leader ends (before the stop, or on it); a program it started takes 700 ms to clean up on SIGTERM.
      const slow = join(d, "slow.cjs");
      writeFileSync(slow, `const fs=require('fs'),cp=require('child_process');const [dir,role]=process.argv.slice(2);
if(role){process.on('SIGTERM',()=>setTimeout(()=>{fs.writeFileSync(dir+'/cleaned','');process.exit(0)},700));fs.writeFileSync(dir+'/pid.'+role,String(process.pid));setInterval(()=>{},1000);}
else{cp.spawn(process.execPath,[__filename,dir,'child'],{stdio:'ignore'}).unref();setInterval(()=>{if(fs.existsSync(dir+'/leave'))process.exit(0)},50);}\n`);
      for (const [name, sync, ended] of [["killTree, its leader ended before", false, true], ["killTree, its leader ending on the stop", false, false], ["killTreeSync, its leader not reaped", true, false]]) {
        const dir = join(d, `slow-${name.replace(/\W+/g, "-")}`); mkdirSync(dir);
        const s = L.spawnTree(NODE, [slow, dir]);
        await started(dir, 1);
        if (ended) { writeFileSync(join(dir, "leave"), ""); await s.done; }
        const t = Date.now();
        if (sync) L.killTreeSync(s.pid, { graceMs: 8000 }); else await L.killTree(s.pid, { graceMs: 8000 });
        const ms = Date.now() - t;
        check(`${name}: what is left in its group has the grace period to clean up, and no more than it needs`, existsSync(join(dir, "cleaned")) && ms < 7000 && pids(dir).every((p) => !L.pidAlive(p)), `${ms} ms, cleaned: ${existsSync(join(dir, "cleaned"))}`);
      }
    }

    if (!WIN) {
      // The pids are noted at the polite stop and used again after the grace period: one that ended meanwhile may be
      // somebody else's by then. A process of ours plays that part: the same pid, noted with another start time.
      const asleep = (o = {}) => spawn(NODE, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore", ...o });
      const ours = asleep(); const reused = asleep(); const lead = asleep({ detached: true });
      await until(() => [ours, reused, lead].every((c) => L.procStart(c.pid) !== null), 5000);
      const gone = L.spawnTree(NODE, ["-e", ""]); await gone.done;
      L.finishTree(gone.pid, [{ pid: ours.pid, start: L.procStart(ours.pid) }, { pid: reused.pid, start: L.procStart(reused.pid) - 3600 }]);
      check("SIGKILL goes to what is still the process it was, not to a pid that is another's by now", await until(() => ours.signalCode === "SIGKILL", 5000) && L.pidAlive(reused.pid) && reused.signalCode === null, [ours.signalCode, reused.signalCode]);
      L.finishTree(lead.pid, [{ pid: lead.pid, start: L.procStart(lead.pid) - 3600 }]);
      await wait(200);
      check("…nor to the group of a leader that is another's by now", lead.signalCode === null && L.pidAlive(lead.pid), lead.signalCode);
      L.finishTree(lead.pid, [{ pid: lead.pid, start: L.procStart(lead.pid) }]);
      check("…and to its group when it is the same", await until(() => lead.signalCode === "SIGKILL", 5000), lead.signalCode);
      if (process.platform === "darwin") {
        // the whole way, with a `ps` that first lists that process under the tree, then as it really is
        const fake = join(d, "fake ps"); mkdirSync(fake); const once = join(fake, "listed");
        writeFileSync(join(fake, "ps"), `#!/bin/sh
if [ "$1" = -A ] && [ ! -e "$ONCE" ]; then : > "$ONCE"; echo "$REUSED $ROOT $ROOT S Thu Jan  1 10:00:00 2026"; /bin/ps "$@" | grep -v "^ *$REUSED "; exit; fi
exec /bin/ps "$@"
`); chmodSync(join(fake, "ps"), 0o755);
        const bystander = spawn(NODE, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: "ignore" }); await wait(500);
        const deaf = L.spawnTree(NODE, ["-e", "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"]); await wait(500);
        const was = process.env.PATH; Object.assign(process.env, { PATH: `${fake}:${was}`, ONCE: once, REUSED: String(bystander.pid), ROOT: String(deaf.pid) });
        try { await L.killTree(deaf.pid, { graceMs: 300 }); } finally { process.env.PATH = was; for (const k of ["ONCE", "REUSED", "ROOT"]) delete process.env[k]; }
        await wait(200);
        check("killTree: a pid of the tree that was reused during the grace period is left alone, the tree is gone", existsSync(once) && bystander.signalCode === null && L.pidAlive(bystander.pid) && !L.pidAlive(deaf.pid), [bystander.signalCode, L.pidAlive(deaf.pid)]);
        bystander.kill("SIGKILL");
      }
      reused.kill("SIGKILL");
    }

    const quick = await L.spawnTree(NODE, ["-e", "process.exit(7)"]).done;
    check("a program that ends by itself reports its status", quick.status === 7 && quick.signal === null, quick);
    const none = await L.spawnTree("cohorte-no-such-command-xyz", []).done;
    check("a command that does not exist resolves 127", none.status === 127, none);
    check("killTree refuses pid 0, 1 and nonsense", (await L.killTree(1)) === false && (await L.killTree(0)) === false && L.killTreeSync(NaN) === false);

    const live = L.spawnTree(NODE, ["-e", "setInterval(()=>{},1000)"]);
    await wait(300);
    check("procStart reads a live process's start time", Math.abs(L.procStart(live.pid) - Date.now() / 1000) < 60, L.procStart(live.pid));
    check("sameProcess: the pid with its start is that process", L.sameProcess(live.pid, L.procStart(live.pid)) === true);
    check("sameProcess: the same pid with another start is NOT (a recycled pid, where kill -0 says alive)", L.pidAlive(live.pid) && L.sameProcess(live.pid, L.procStart(live.pid) - 86400) === false);
    await live.kill(500);
    await live.done;
    check("sameProcess: a process that is gone is not", await until(() => !L.sameProcess(live.pid, undefined), 3000));
    check("this process knows itself", L.sameProcess(process.pid, L.selfProc.start) === true);
  }

  // ── one-string commands ──────────────────────────────────────────────────────────────────────────────────────
  section("parseCommandLine / runCommandLine — a profile command, no shell");
  {
    const p = (s, env = {}) => L.parseCommandLine(s, env);
    const argv = (s, env) => { const r = p(s, env); return r.ok ? r.steps.map((st) => st.pipeline.map((x) => x.argv)) : r.reason; };
    check("words, single and double quotes, backslash", JSON.stringify(argv(`pnpm test --filter 'a b' "c \\"d\\"" e\\ f`)) === JSON.stringify([[["pnpm", "test", "--filter", "a b", 'c "d"', "e f"]]]), argv(`pnpm test --filter 'a b' "c \\"d\\"" e\\ f`));
    check("`&&` makes steps, `|` a pipeline", JSON.stringify(argv("a 1 && b 2 | c 3")) === JSON.stringify([[["a", "1"]], [["b", "2"], ["c", "3"]]]), argv("a 1 && b 2 | c 3"));
    const m = p("pnpm test 2>&1 | tail -20");
    check("`2>&1` is understood (stderr joins the pipe), not passed as an argument", m.ok && m.steps[0].pipeline[0].mergeStderr === true && m.steps[0].pipeline[0].argv.join(" ") === "pnpm test", m);
    const e = p(`CI=1 NAME="a b" vitest run`);
    check("KEY=value prefixes become the program's environment", e.ok && e.steps[0].pipeline[0].env.CI === "1" && e.steps[0].pipeline[0].env.NAME === "a b" && e.steps[0].pipeline[0].argv.join(" ") === "vitest run", e);
    check("$NAME and ${NAME} come from the environment; an unset one alone is no argument", JSON.stringify(argv('x $A "${B}/y" $NOPE z', { A: "1", B: "two words" })) === JSON.stringify([[["x", "1", "two words/y", "z"]]]), argv('x $A "${B}/y" $NOPE z', { A: "1", B: "two words" }));
    check("a quoted glob or operator is literal", JSON.stringify(argv(`eslint 'src/**/*.ts' "a;b" 'x > y'`)) === JSON.stringify([[["eslint", "src/**/*.ts", "a;b", "x > y"]]]));
    for (const [line, why] of [["a ; b", ";"], ["a || b", "||"], ["a > out.txt", ">"], ["a < in", "<"], ["a &", "&"], ["echo $(date)", "$"], ["echo `date`", "`"], ["ls *.md", "glob"], ["(a)", "("], ["a 'unclosed", "quote"], ["a &&", "after"], ["", "empty"], ["# note", "#"]]) {
      const r = p(line);
      check(`needs a shell, so it is refused with a reason: ${JSON.stringify(line)}`, r.ok === false && typeof r.reason === "string" && r.reason.length > 0, r);
    }

    // a line break outside quotes ends a command in a shell: never read as a blank (that would run `a` with `b` as arguments)
    for (const [line, what] of [["a\nb", "LF"], ["a\r\nb", "CRLF"], ["a && b\nc", "after a step"], ["a\rb", "a lone CR"]]) {
      const r = p(line);
      check(`a line break between two commands is refused, not read as a space (${what})`, r.ok === false && /line break outside quotes/.test(r.reason), r);
    }
    check("…and so is a `\\`+line break continuation, outside quotes and inside double quotes", p("a \\\n b").ok === false && /continuation/.test(p("a \\\n b").reason) && p('a "x\\\ny"').ok === false, p("a \\\n b"));
    check("…a line break around the command (copied with its CRLF) or inside quotes is not one",
      JSON.stringify(argv("\r\n  a b \r\n\n")) === JSON.stringify([[["a", "b"]]]) && JSON.stringify(argv(`a 'x\ny' "p\nq"`)) === JSON.stringify([[["a", "x\ny", "p\nq"]]]), argv("\r\n  a b \r\n\n"));
    {
      const ranB = join(d, "ran-b.txt");
      const r = await L.runCommandLine(`${JSON.stringify(NODE)} -e "0"\n${JSON.stringify(NODE)} -e "require('fs').writeFileSync(process.argv[1],'x')" ${JSON.stringify(ranB)}`, { bash: false });
      check("without bash, runCommandLine runs nothing of a two-line command", r.status === null && /line break/.test(r.unsupported || "") && !existsSync(ranB), r);
    }

    const q = JSON.stringify(NODE); // the absolute node, quoted: it may hold spaces (C:\Program Files\nodejs)
    const marker = join(d, "ran.txt");
    const js = (code) => `${q} -e ${JSON.stringify(code).replace(/\$/g, "\\$")}`;
    let r = await L.runCommandLine(`${js("console.log('one')")} && ${js("console.log('two')")}`);
    check("steps run in order, output captured", r.status === 0 && /one\r?\ntwo/.test(r.output), r);
    r = await L.runCommandLine(`${js("process.exit(4)")} && ${js(`require('fs').writeFileSync(${JSON.stringify(marker)},'x')`)}`);
    check("`&&` stops at the first failure, with its status", r.status === 4 && !existsSync(marker), r);
    r = await L.runCommandLine(`${js("console.log('x');process.exit(5)")} | ${js("process.stdin.resume()")}`);
    check("pipefail: a failing program before a pipe fails the line (a `| tail` cannot hide a red test run)", r.status === 5, r);
    r = await L.runCommandLine(`${js("for(let i=1;i<=30;i++)console.log('l'+i);console.error('oops')")} 2>&1 | tail -3`, { fullEnv: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toUpperCase() !== "PATH")), PATH: join(d, "empty-path") } });
    check("`2>&1 | tail -3` works where there is no tail program at all", r.status === 0 && r.output.trim().split(/\r?\n/).length === 3 && /oops|l30/.test(r.output), r);
    r = await L.runCommandLine(`COHORTE_X=from-prefix ${js("process.stdout.write(process.env.COHORTE_X+' '+process.argv[1])")} "$COHORTE_Y"`, { env: { COHORTE_Y: "from env" } });
    check("env prefixes and $NAME reach the program", r.output === "from-prefix from env", r);
    r = await L.runCommandLine(`${js(`require('fs').writeFileSync(${JSON.stringify(marker)},'x')`)} ; echo done`, { bash: false });
    check("without bash, an unsupported line runs NOTHING and says why", r.status === null && typeof r.unsupported === "string" && !existsSync(marker), r);
    r = await L.runCommandLine("cohorte-no-such-command-xyz --flag");
    check("a missing program is 127 with a message", r.status === 127 && /not found/.test(r.output), r);
    const logp = join(d, "line.log"); const fd = openSync(logp, "a");
    r = await L.runCommandLine(`${js("console.log('to-log');console.error('err-log')")}`, { out: fd }); closeSync(fd);
    check("out: both streams go to the given file", r.status === 0 && /to-log/.test(readFileSync(logp, "utf8")) && /err-log/.test(readFileSync(logp, "utf8")), readFileSync(logp, "utf8"));
    const t0 = Date.now();
    r = await L.runCommandLine(`${js("setInterval(()=>{},1000)")}`, { timeoutMs: 800, graceMs: 500 });
    check("timeoutMs: 124, and the line does not outlive it", r.status === 124 && r.timedOut === true && Date.now() - t0 < 8000, r);

    r = await L.runCommandLine(js("setTimeout(()=>console.log('done'),300)"), { timeoutMs: 1e10 });
    check("a timeout longer than a timer can hold (24.8 days) does not fire at once", r.status === 0 && r.output === "done\n", r);

    // What a step left running is there for the next one (a server a script started), and is stopped once, at the end.
    if (!WIN) {
      const pidFile = join(d, "left.pid");
      const starter = join(d, "starter.js"); const user = join(d, "user.js");
      writeFileSync(starter, `const c = require("child_process").spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { stdio: process.argv[3] || "ignore" }); c.unref(); require("fs").writeFileSync(process.argv[2], String(c.pid)); process.exit(0);`);
      writeFileSync(user, `try { process.kill(Number(require("fs").readFileSync(process.argv[2], "utf8")), 0); console.log("still there"); } catch { console.log("gone"); process.exit(9); }`);
      const f = JSON.stringify(pidFile);
      for (const [what, line, opts, status] of [["ignoring its output", `${q} ${JSON.stringify(starter)} ${f} && cd . && ${q} ${JSON.stringify(user)} ${f}`, {}, 0],
        ["holding the pipe its output is read from", `${q} ${JSON.stringify(starter)} ${f} inherit && ${q} ${JSON.stringify(user)} ${f}`, {}, 0],
        ["when the line fails after it", `${q} ${JSON.stringify(starter)} ${f} && ${q} ${JSON.stringify(user)} ${f} && false`, {}, 1],
        ["when the line times out after it", `${q} ${JSON.stringify(starter)} ${f} && ${q} ${JSON.stringify(user)} ${f} && ${js("setInterval(()=>{},1000)")}`, { timeoutMs: 1500, graceMs: 300 }, 124]]) {
        rmSync(pidFile, { force: true });
        const got = await L.runCommandLine(line, opts);
        const pid = Number(readFileSync(pidFile, "utf8"));
        for (let i = 0; i < 40 && L.pidAlive(pid); i++) await L.sleep(50); // ended, but init has not collected it yet
        check(`\`a && b\`: what \`a\` left running is up while \`b\` runs, gone after the line (${what})`, got.status === status && /still there/.test(got.output) && !L.pidAlive(pid), { got, alive: L.pidAlive(pid) });
      }
      const script = join(d, "no-shebang"); writeFileSync(script, "echo hi\n"); chmodSync(script, 0o755);
      const ns = await L.runCommandLine(`${JSON.stringify(script)}`);
check("a script without a `#!` line is run as bash runs it", ns.status === 0 && ns.output === "hi\n", ns);
      const nb = await L.runCommandLine(`${JSON.stringify(script)}`, { env: { PATH: join(d, "empty-path") } });
      check("…without bash it is 126, not whichever shell the OS picks, and it says so", nb.status === 126 && /without a `#!` line/.test(nb.output) && !/^hi/m.test(nb.output), nb);
      // a line only a shell can run
      const rc = L.readCommand("a; b", process.env);
      check("readCommand: such a line is ONE step, bash with the line unchanged, and the reason it was not read", rc.ok && JSON.stringify(rc.steps) === JSON.stringify([{ pipeline: [{ argv: ["bash", "-o", "pipefail", "-c", "a; b"], env: {}, mergeStderr: false }] }]) && /`;`/.test(rc.viaBash), rc);
      check("…a line the reader reads never goes to bash; without bash, blank, or with a NUL it is refused", L.readCommand("a && b").viaBash === undefined && !L.readCommand("a; b", process.env, { bash: false }).ok && !L.readCommand("a; b", { PATH: join(d, "empty-path") }).ok && !L.readCommand(" ").ok && !L.readCommand("a\0; b").ok);
      const piped = L.readCommand("a 2>&1 | tail -3 && b");
      check("…a line with a pipe goes to bash, unchanged (a real pipe between the programs); without bash it is read here", piped.ok && piped.steps.length === 1 && piped.steps[0].pipeline[0].argv[4] === "a 2>&1 | tail -3 && b" && /pipeline/.test(piped.viaBash)
        && L.readCommand("a | b", process.env, { bash: false }).steps[0].pipeline.length === 2, piped);
      for (const [line, want] of [["echo hi | cat /dev/stdin", "hi\n"], ["echo hi | tee /dev/stdout | cat", "hi\nhi\n"], ...(process.platform === "linux" ? [["echo hi | cat /proc/self/fd/0", "hi\n"]] : [])]) {
        const got = await L.runCommandLine(line);
        check(`a program opens its end of a pipe by name, as under bash: \`${line}\``, got.status === 0 && got.output === want, got);
      }
      const rcFile = join(d, "bash-env.sh"); writeFileSync(rcFile, "export FROM_RC=yes\n");
      const rcRun = await L.runCommandLine(js("process.stdout.write(process.env.FROM_RC||'no')"), { env: { BASH_ENV: rcFile } });
      check("BASH_ENV set: bash runs the line, and has read that file first", rcRun.output === "yes" && /BASH_ENV/.test(L.readCommand("a", { ...process.env, BASH_ENV: rcFile }).viaBash) && !L.readCommand("a", { ...process.env, BASH_ENV: "" }).viaBash, rcRun);
      rmSync(pidFile, { force: true });
      const bg = await L.runCommandLine(`${q} -e "setInterval(()=>{},1000)" & echo $! > ${f}; false || exit 4`);
      const bgPid = Number(readFileSync(pidFile, "utf8")); for (let i = 0; i < 40 && L.pidAlive(bgPid); i++) await L.sleep(50);
      check("through bash too, what a line leaves running is stopped at its end, and its exit code is kept", bg.status === 4 && bgPid > 1 && !L.pidAlive(bgPid), bg);
      const slow = await L.runCommandLine("sleep 30; true", { timeoutMs: 500, graceMs: 300 });
      check("…and so are the timeout and its 124", slow.status === 124 && slow.timedOut, slow);
    }
    r = await L.runCommandLine(`echo -n a b && echo c | ${js("process.stdin.pipe(process.stdout)")} && true | false`, { bash: false });
    check("echo, true and false are the same alone and in a pipeline, on every OS", r.status === 1 && r.output === "a bc\n", r);

    // `2>&1 |`: one real pipe carries both streams, so the reader sees them in the order they were written
    const mixed = js("const fs=require('fs');for(let i=0;i<200;i++){fs.writeSync(1,'o'+i+'\\n');fs.writeSync(2,'e'+i+'\\n')}");
    const want = Array.from({ length: 200 }, (_, i) => `o${i}\ne${i}\n`).join("");
    for (const bash of [undefined, false]) {
      const how = bash === false ? " (without bash)" : "";
      r = await L.runCommandLine(`${mixed} 2>&1 | ${js("process.stdin.pipe(process.stdout)")}`, { bash });
      check(`\`a 2>&1 | b\`: stdout and stderr reach b in the order a wrote them${how}`, r.status === 0 && r.output === want, r.output.slice(0, 80));
      r = await L.runCommandLine(`${js("console.log('first');console.error('oops');console.log('last')")} 2>&1 | tail -1`, { bash });
      check(`…so \`2>&1 | tail -1\` is the last line written, whichever stream it went to${how}`, r.status === 0 && r.output === "last\n", r);
      r = await L.runCommandLine(`${js("console.log('x');process.exit(5)")} | ${js("process.stdin.resume()")}`, { bash });
      check(`…and a red program before a pipe fails the line${how}`, r.status === 5, r);
    }

    // the words that are no program (everywhere, or on Windows): run in process, the same on every OS
    const sub = join(d, "pkg dir"); mkdirSync(sub);
    r = await L.runCommandLine(`: cohorte-security-scans && true && cd ${JSON.stringify(sub)} && ${js("process.stdout.write(process.cwd())")}`, { cwd: d });
    check("`:`, `true` and `cd <dir> &&` are run here: the next step runs in that folder", r.status === 0 && L.sameFile(r.output, sub), r);
    r = await L.runCommandLine(`echo one two && echo -n three && false && echo never`);
    check("`echo` writes its words, `false` stops the line with status 1", r.status === 1 && r.output === "one two\nthree", r);
    r = await L.runCommandLine(`cd no-such-folder-xyz && ${js(`require('fs').writeFileSync(${JSON.stringify(marker)},'x')`)}`, { cwd: d });
    check("`cd` to a folder that is not there fails the line, the next step is not run", r.status === 1 && /cd: no-such-folder-xyz/.test(r.output) && !existsSync(marker), r);
    check("the builtins are the documented five", [...L.COMMAND_BUILTINS].sort().join(" ") === ": cd echo false true");

    // runSteps: the steps already parsed (a caller that read every command before running any)
    const parsed = L.parseCommandLine(`${js("console.log('parsed once')")} && ${js("process.exit(6)")}`, process.env);
    r = await L.runSteps(parsed.steps, {});
    check("runSteps runs what parseCommandLine returned, with the same result shape", parsed.ok && r.status === 6 && r.output === "parsed once\n" && r.unsupported === null && r.aborted === false, r);
    const elog = join(d, "err.log"); const olog = join(d, "out.log"); const efd = openSync(elog, "w"); const ofd = openSync(olog, "w");
    r = await L.runCommandLine(`${js("console.log('O');console.error('E')")} && cohorte-no-such-command-xyz`, { out: ofd, err: efd }); closeSync(efd); closeSync(ofd);
    check("out + err: stdout and stderr to two descriptors, our own messages with stderr", r.status === 127 && readFileSync(olog, "utf8") === "O\n" && readFileSync(elog, "utf8") === "E\ncohorte-no-such-command-xyz: command not found\n", readFileSync(elog, "utf8"));

    // signal: the caller stops the line (Ctrl-C in preflight) — every tree started is stopped, on Windows too
    const pidFile = join(d, "abort.pid");
    const ac = new AbortController();
    const started = Date.now();
    const pending = L.runCommandLine(`${js(`require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000)`)} && ${js(`require('fs').writeFileSync(${JSON.stringify(marker)},'x')`)}`, { signal: ac.signal });
    await until(() => existsSync(pidFile));
    ac.abort();
    r = await pending;
    const abortedPid = Number(readFileSync(pidFile, "utf8"));
    check("signal: an abort stops the running program and the line — aborted, status null, the next step not run",
      r.aborted === true && r.status === null && !existsSync(marker) && Date.now() - started < 15000 && await until(() => !L.pidAlive(abortedPid), 5000), r);
    r = await L.runCommandLine(js(`require('fs').writeFileSync(${JSON.stringify(marker)},'x')`), { signal: ac.signal });
    check("…and an already aborted signal runs nothing", r.aborted === true && !existsSync(marker), r);

    if (!WIN) {
      // detached: false — the programs stay in OUR process group (verify-run's leader is the root; its group is the tree)
      const pg = (pid) => spawnSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
      const probe = js("process.stdout.write(require('child_process').spawnSync('ps',['-o','pgid=','-p',String(process.pid)],{encoding:'utf8'}).stdout.trim())");
      const own = await L.runCommandLine(probe, { detached: false });
      const apart = await L.runCommandLine(probe, {});
      check("detached: false keeps a program in the caller's process group; by default it leads its own", own.output === pg(process.pid) && apart.output !== pg(process.pid) && /^\d+$/.test(apart.output), `${own.output} ${apart.output} ${pg(process.pid)}`);
    }
  }

  // ── text ─────────────────────────────────────────────────────────────────────────────────────────────────────
  section("text in and out");
  {
    const f = join(d, "crlf.md");
    writeFileSync(f, "\uFEFF---\r\nstatus: ready\r\n---\r\n\r\n## Rollback\r\n");
    check("readText drops the BOM and reads CRLF as LF", L.readText(f) === "---\nstatus: ready\n---\n\n## Rollback\n", JSON.stringify(L.readText(f)));
    const u16 = "---\r\nstatus: ready\r\n---\r\n\r\n## Rollback é\r\n";
    writeFileSync(join(d, "le.md"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(u16, "utf16le")]));
    writeFileSync(join(d, "be.md"), Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(u16, "utf16le").swap16()]));
    check("readText reads UTF-16 with its byte-order mark (PowerShell's `>`, Notepad's \"Unicode\"), little and big endian", L.readText(join(d, "le.md")) === "---\nstatus: ready\n---\n\n## Rollback é\n" && L.readText(join(d, "be.md")) === L.readText(join(d, "le.md")), JSON.stringify(L.readText(join(d, "le.md"))));
    check("textEncoding says what the first bytes announce; no mark is UTF-8", L.textEncoding(readFileSync(join(d, "le.md"))) === "utf16le" && L.textEncoding(readFileSync(join(d, "be.md"))) === "utf16be" && L.textEncoding(readFileSync(f)) === "utf8" && L.textEncoding(Buffer.alloc(0)) === "utf8" && L.textEncoding(Buffer.from([0xff])) === "utf8");
    check("decodeText: an odd last byte is dropped, never an exception; UTF-8 bytes are read as before", L.decodeText(Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x62])) === "\uFEFFa" && L.decodeText(Buffer.from("é\n")) === "é\n" && L.decodeText(Buffer.from([0xfe, 0xff, 0x00])) === "\uFEFF");
    writeFileSync(join(d, "u16.json"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('{"a":1}\r\n', "utf16le")]));
    check("readJson and readLines go through the same reading", L.readJson(join(d, "u16.json")).a === 1 && L.readLines(join(d, "le.md"))[1] === "status: ready");
    check("readLines has no phantom last line", L.readLines(f).length === 5 && L.readLines(f)[0] === "---");
    check("a missing file: readText null, readLines [], readJson undefined", L.readText(join(d, "nope")) === null && L.readLines(join(d, "nope")).length === 0 && L.readJson(join(d, "nope")) === undefined);
    writeFileSync(join(d, "bad.json"), "{nope");
    writeFileSync(join(d, "bom.json"), "\uFEFF{\"a\":1}\r\n");
    check("readJson: invalid is null (not absent), a BOM is tolerated", L.readJson(join(d, "bad.json")) === null && L.readJson(join(d, "bom.json")).a === 1);

    const target = join(d, "deep", "er", "board.md");
    L.writeText(target, "a\r\nb\r\n");
    check("writeText creates the folders and writes LF", readFileSync(target, "utf8") === "a\nb\n");
    if (!WIN) chmodSync(target, 0o640);
    L.writeAtomic(target, "second\n");
    check("writeAtomic replaces the file and leaves no temp file behind", readFileSync(target, "utf8") === "second\n" && readdirSync(dirname(target)).join() === "board.md", readdirSync(dirname(target)));
    if (!WIN) check("the file keeps its mode", (statSync(target).mode & 0o777) === 0o640, (statSync(target).mode & 0o777).toString(8));
    check("writeAtomic takes a Buffer as it is", (L.writeAtomic(join(d, "bin"), Buffer.from([0, 13, 10, 255])), readFileSync(join(d, "bin")).equals(Buffer.from([0, 13, 10, 255]))));
    let threw = false;
    try { L.writeAtomic(join(target, "under-a-file"), "x"); } catch { threw = true; }
    check("a write that cannot happen throws and leaves the folder clean", threw && readdirSync(dirname(target)).join() === "board.md");
    if (!WIN) {
      const real = join(d, "vault-board.md"); const link = join(d, "link-board.md");
      writeFileSync(real, "old\n"); symlinkSync(real, link);
      L.writeAtomic(link, "through\n", { followSymlink: true });
      check("followSymlink writes through a symlinked file instead of replacing the link", readFileSync(real, "utf8") === "through\n" && realpathSync.native(link) === real);
    }
    const sink = join(d, "state", "metrics.jsonl");
    L.appendLine(sink, '{"a":1}'); L.appendLine(sink, '{"a":2}\n');
    check("appendLine adds exactly one LF-ended line each time", readFileSync(sink, "utf8") === '{"a":1}\n{"a":2}\n');
  }

  // ── paths ────────────────────────────────────────────────────────────────────────────────────────────────────
  section("names Windows keeps for itself");
  {
    const bad = ["con", "CON", "nul", "NUL.md", "aux", "prn.txt", "com1", "COM9.log", "lpt1", "LPT3.x.y", "nul .md", "conin$", "a.", "a ", "a:b", "a*b", "a?b", "a<b", "a|b", 'a"b', "a/b", "a\\b", "a\tb"];
    const fine = ["console", "nulls.md", "auxiliary", "com", "com0", "com10", "lpt", "my.con", "a.nul", "COH-71", "feat_1.2", "é", ".hidden", "a b"];
    check(`badFileName: a reason for each of ${bad.length} names Windows cannot hold`, bad.every((n) => typeof L.badFileName(n) === "string"), bad.filter((n) => !L.badFileName(n)));
    check(`…and null for ${fine.length} ordinary ones (console, com0, my.con, an accent, a blank inside)`, fine.every((n) => L.badFileName(n) === null), fine.filter((n) => L.badFileName(n)));
    check("…the reason names the device", /^NUL is a device name on Windows/.test(L.badFileName("nul.md")) && /dot or a space/.test(L.badFileName("a.")));
    check("deviceInPath (win32): a device in ANY segment, with a drive, `\\` or `/`, an extension, any case", ["C:\\repo\\specs\\nul.md", "specs/reports/CON", "aux/x.md", "a\\Com1.txt\\b", "nul", "a/b./c", "x/trailing /y"].every((p) => typeof L.deviceInPath(p, "win32") === "string"));
    check("…a drive letter, `.`, `..`, the \\\\?\\ prefix and ordinary names are fine", ["C:\\repo\\specs\\a.md", ".\\a\\..\\b.md", "\\\\?\\C:\\a\\b.md", "specs/reports/x.patch", "console/aux1/x"].every((p) => L.deviceInPath(p, "win32") === null));
    check("…and never on the other systems, where build/aux/ is a folder like any other", L.deviceInPath("build/aux/nul.md", "linux") === null && L.deviceInPath("nul", "darwin") === null && (WIN || L.deviceInPath("build/aux/x") === null));
  }

  section("paths");
  {
    const dir = join(d, "Vault"); mkdirSync(dir);
    const file = join(dir, "Board.md"); writeFileSync(file, "x");
    const ci = L.caseInsensitive(dir);
    console.log(`    (this filesystem ${ci ? "ignores" : "honours"} case)`);
    check("sameFile: one file through . and ..", L.sameFile(file, join(dir, "sub", "..", ".", "Board.md")));
    check("sameFile honours the filesystem's case rule, existing file", L.sameFile(file, join(dir, "board.MD")) === ci);
    check("sameFile honours it for a file that does not exist yet", L.sameFile(join(dir, "New.md"), join(dir, "new.md")) === ci && L.sameFile(join(dir, "New.md"), join(dir, "New.md")));
    check("two different files are not the same", !L.sameFile(file, join(d, "crlf.md")) && !L.sameFile(join(dir, "a.md"), join(dir, "b.md")));
    check("isInside: under, equal, and not a mere name prefix", L.isInside(file, dir) && L.isInside(dir, dir) && !L.isInside(join(d, "Vault2", "x"), dir) && !L.isInside(dir, file));
    check("isInside honours the case rule too", L.isInside(join(d, "vault", "x.md"), dir) === ci);
    if (!WIN) {
      const link = join(d, "vault-link"); symlinkSync(dir, link, "dir");
      check("through a symlinked folder: sameFile and isInside see the physical path", L.sameFile(join(link, "Board.md"), file) && L.isInside(join(link, "not-yet.md"), dir) && L.canonical(join(link, "a", "b")) === join(dir, "a", "b"));
    }
    check("toPosix gives forward slashes", L.toPosix(["a", "b", "c"].join(sep)) === "a/b/c");
    const t = L.tempDir("cohorte-test-");
    check("tempDir is a fresh folder under the OS temp folder", existsSync(t) && L.isInside(t, tmpdir()) && readdirSync(t).length === 0, t);
    let seen = null;
    const back = L.withTempDir("cohorte-test-", (x) => { seen = x; writeFileSync(join(x, "f"), "1"); return 42; });
    check("withTempDir hands a folder and removes it", back === 42 && seen && !existsSync(seen));
    let seenAsync = null;
    await L.withTempDir("cohorte-test-", async (x) => { seenAsync = x; await wait(10); });
    check("…after an async function too", seenAsync && !existsSync(seenAsync));
    check("nullDevice is the platform's", L.nullDevice === devNull);
    check("isFile / isDir: what is there, through a symlink, never a throw", L.isFile(file) && !L.isFile(dir) && L.isDir(dir) && !L.isDir(file) && !L.isFile(join(d, "nope")) && !L.isDir(join(d, "nope")) && (WIN || L.isDir(join(d, "vault-link"))));
    check("byteOrder: the order of the UTF-8 bytes, whatever the locale (Z before a, é after z)", ["é", "a", "Z", "z", "B"].sort(L.byteOrder).join("") === "BZazé");

    // the machine-wide install: where a script that runs unprompted must never write
    const cfgDir = join(d, "claude-cfg"); const home = join(d, "home");
    for (const sub of ["cohorte/pipeline", "cohorte-ui", "commands", "agents", "workflows", "projects"]) mkdirSync(join(cfgDir, sub), { recursive: true });
    mkdirSync(join(home, ".claude", "cohorte"), { recursive: true });
    const envOf = (extra = {}) => ({ CLAUDE_CONFIG_DIR: cfgDir, HOME: join(d, "no-home"), USERPROFILE: join(d, "no-home"), ...extra });
    const inst = (p, e = envOf()) => L.cohorteInstallOf(p, e);
    check("cohorteInstallOf: the core and the flow state are the install", inst(join(cfgDir, "cohorte", "pipeline", "x.md"))?.core === true && inst(join(cfgDir, "cohorte-ui", "state.json"))?.core === true && inst(join(cfgDir, "cohorte"))?.dir === cfgDir, inst(join(cfgDir, "cohorte", "pipeline", "x.md")));
    check("…a global cohorte-* command, agent or workflow is an install file", inst(join(cfgDir, "commands", "cohorte-ship.md"))?.core === false && inst(join(cfgDir, "agents", "cohorte-review.md")) !== null && inst(join(cfgDir, "workflows", "cohorte-x", "y.js")) !== null);
    check("…the rest of the config folder, and anything outside it, is not", inst(join(cfgDir, "commands", "mine.md")) === null && inst(join(cfgDir, "projects", "cohorte-notes.md")) === null && inst(join(cfgDir, "cohorte.config.yaml")) === null && inst(file) === null && inst(join(d, "cohorte", "x")) === null);
    check("…through `..`, and in another case exactly where the disk ignores case", inst(join(cfgDir, "projects", "..", "cohorte", "x")) !== null && (inst(join(cfgDir, "COHORTE", "x")) !== null) === ci, inst(join(cfgDir, "COHORTE", "x")));
    check("…`.claude` under HOME and under USERPROFILE count as well (they differ under Git Bash)", inst(join(home, ".claude", "cohorte", "x"), { HOME: home }) !== null && inst(join(home, ".claude", "cohorte", "x"), { HOME: join(d, "no-home"), USERPROFILE: home }) !== null);
    if (!WIN) {
      symlinkSync(join(cfgDir, "cohorte"), join(d, "innocent"), "dir");
      const via = inst(join(d, "innocent", "board.md"));
      check("…and through a symlink that leads there", via !== null && via.core === true && via.dir === cfgDir, via);
    }
    check("lockPathFor: one resource, one lock folder under the OS temp folder — whatever the spelling", L.lockPathFor("kanban", file) === L.lockPathFor("kanban", join(dir, ".", "Board.md")) && L.isInside(L.lockPathFor("kanban", file), tmpdir()) && L.lockPathFor("kanban", file) !== L.lockPathFor("kanban", join(dir, "Other.md")));
  }

  // ── locks ────────────────────────────────────────────────────────────────────────────────────────────────────
  section("locks");
  {
    const lock = join(d, "locks", "board.lock");
    const a = L.acquireLock(lock);
    check("a free lock is taken, its owner recorded (pid, start, host)", a && L.readOwner(lock).pid === process.pid && typeof L.readOwner(lock).start === "number" && L.readOwner(lock).host === hostname());
    const t0 = Date.now();
    check("a held lock is not taken again: null after the timeout", L.acquireLock(lock, { timeoutMs: 300 }) === null && Date.now() - t0 >= 250 && Date.now() - t0 < 5000);
    a.release(); a.release();
    check("release frees it (twice is harmless)", !existsSync(lock));
    const b = L.acquireLock(lock, { timeoutMs: 300 });
    check("…and it can be taken again", !!b);
    b.release();

    const plant = (owner) => { mkdirSync(lock, { recursive: true }); if (owner) writeFileSync(join(lock, "owner.json"), JSON.stringify(owner)); };
    const dead = spawnSync(NODE, ["-e", ""]).pid;
    plant({ pid: dead, start: 1, host: hostname(), token: "dead", at: Date.now() });
    let c = L.acquireLock(lock, { timeoutMs: 2000 });
    check("a lock whose holder is gone is broken and taken", !!c && L.readOwner(lock).pid === process.pid);
    c?.release();

    const other = spawn(NODE, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
    await wait(300);
    plant({ pid: other.pid, start: L.procStart(other.pid) - 86400, host: hostname(), token: "recycled", at: Date.now() });
    c = L.acquireLock(lock, { timeoutMs: 3000 });
    check("a lock whose pid now belongs to ANOTHER process (kill -0 says alive) is broken", !!c);
    c?.release();
    plant({ pid: other.pid, start: L.procStart(other.pid), host: hostname(), token: "live", at: Date.now() });
    check("a lock held by a live process is respected", L.acquireLock(lock, { timeoutMs: 400 }) === null && L.readOwner(lock).token === "live");
    other.kill("SIGKILL");
    await until(() => !L.pidAlive(other.pid), 3000);
    c = L.acquireLock(lock, { timeoutMs: 3000 });
    check("…until that process dies", !!c);
    c?.release();

    // waiting is cheap: who the holder is (a `ps` on macOS, a PowerShell on Windows) is asked once, not on every poll
    {
      const holder = spawn(NODE, ["-e", "setInterval(()=>{},1000)"], { stdio: "ignore" });
      await wait(300);
      const owner = { pid: holder.pid, start: L.procStart(holder.pid), host: hostname(), token: "busy", at: Date.now() };
      plant(owner);
      L.lockStats.startProbes = 0;
      const t1 = Date.now();
      const got = L.acquireLock(lock, { timeoutMs: 1500, pollMs: 20 });
      check("under contention a waiter identifies the holder once, not on each of its ~75 polls", got === null && L.lockStats.startProbes >= 1 && L.lockStats.startProbes <= 2 && Date.now() - t1 < 6000, `${L.lockStats.startProbes} probes in ${Date.now() - t1} ms`);

      // …without trusting it for ever: the waiter runs in its own process (acquireLock blocks its thread)
      const waiter = join(d, "waiter.cjs");
      writeFileSync(waiter, `const L=require(${JSON.stringify(join(root, "scripts", "lib", "index.cjs"))});const t=Date.now();
const l=L.acquireLock(process.argv[2],{timeoutMs:60000});process.stdout.write(JSON.stringify({got:!!l,ms:Date.now()-t,probes:L.lockStats.startProbes}));if(l)l.release();\n`);
      const waitFor = () => { const w = spawn(NODE, [waiter, lock], { stdio: ["ignore", "pipe", "inherit"] }); let o = ""; w.stdout.on("data", (x) => { o += x; }); return new Promise((res) => w.on("close", () => { try { res(JSON.parse(o)); } catch { res({ got: false, o }); } })); };
      let w = waitFor();
      await wait(700); // the waiter has identified the holder by now
      writeFileSync(join(lock, "owner.json"), JSON.stringify({ ...owner, start: owner.start - 86400 })); // "that pid is another process now"
      let res = await w;
      check("a pid recycled WHILE a waiter waits is still found (at the next re-check), and the lock taken", res.got === true && (WIN || res.ms < 12000) && res.probes >= 2, res); // the re-check waits 20× what the probe cost: over 20 s where a PowerShell takes more than one
      plant(owner);
      w = waitFor();
      await wait(700);
      const killedAt = Date.now();
      holder.kill("SIGKILL");
      res = await w;
      check("a holder that dies while a waiter waits frees the lock at once (its pid is asked on every poll)", res.got === true && Date.now() - killedAt < 5000, { ...res, afterKill: Date.now() - killedAt });
    }

    plant(null);
    check("a lock with no owner yet (just created) is respected", L.acquireLock(lock, { timeoutMs: 300 }) === null);
    const old = Date.now() / 1000 - 60; utimesSync(lock, old, old);
    c = L.acquireLock(lock, { timeoutMs: 2000 });
    check("…and broken once it is clearly orphaned (its creator died before signing it)", !!c);
    c?.release();

    plant({ pid: 1, start: 1, host: "another-machine.example", token: "remote", at: Date.now() - 3600_000 });
    check("a holder on another host is not judged by its pid", L.acquireLock(lock, { timeoutMs: 300 }) === null);
    c = L.acquireLock(lock, { timeoutMs: 2000, staleMs: 60_000 });
    check("…only by age, when the caller sets staleMs", !!c);
    c?.release();

    mkdirSync(`${lock}.break`); utimesSync(`${lock}.break`, old, old);
    plant({ pid: dead, start: 1, host: hostname(), token: "dead2", at: Date.now() });
    c = L.acquireLock(lock, { timeoutMs: 3000 });
    check("a breaker that died mid-way does not block recovery for ever", !!c && !existsSync(`${lock}.break`));
    c?.release();

    check("withLock returns the function's value and releases", L.withLock(lock, {}, () => 7) === 7 && !existsSync(lock));
    let code = null;
    const held = L.acquireLock(lock);
    try { L.withLock(lock, { timeoutMs: 200 }, () => 1); } catch (e) { code = e.code; }
    held.release();
    check("withLock throws ELOCKED when it stays held", code === "ELOCKED");

    // the real thing: many processes, one counter, read-modify-write under the lock
    const counter = join(d, "counter.txt"); writeFileSync(counter, "0\n");
    const worker = join(d, "worker.cjs");
    writeFileSync(worker, `const L=require(${JSON.stringify(join(root, "scripts", "lib", "index.cjs"))});const fs=require('fs');
const [lock,file,n]=process.argv.slice(2);
for(let i=0;i<+n;i++)L.withLock(lock,{timeoutMs:60000},()=>{const v=Number(fs.readFileSync(file,'utf8'));L.writeAtomic(file,String(v+1)+'\\n');});\n`);
    const N = 6, EACH = 25;
    const codes = await Promise.all(Array.from({ length: N }, () => new Promise((res) => spawn(NODE, [worker, lock, counter, String(EACH)], { stdio: "inherit" }).on("exit", res))));
    check(`${N} processes × ${EACH} read-modify-writes under the lock lose no update`, codes.every((x) => x === 0) && readFileSync(counter, "utf8") === `${N * EACH}\n`, `${codes} ${readFileSync(counter, "utf8")}`);
    check("no lock or break folder is left behind", !existsSync(lock) && !existsSync(`${lock}.break`));
  }

  // ── arguments ────────────────────────────────────────────────────────────────────────────────────────────────
  section("parseArgs");
  {
    const spec = { value: ["--pr", "--title", "--out"], multi: ["--check"], bool: ["--json", "--confirmed"] };
    let a = L.parseArgs(["auto", "FEAT-1", "review", "--pr", "12", "--title", "--draft", "--check", "a=1", "--check", "b=2", "--json"], spec);
    check("values, repeated options in order, booleans, positionals", a.ok && a.opts["--pr"] === "12" && a.opts["--title"] === "--draft" && a.opts["--check"].join() === "a=1,b=2" && a.opts["--json"] === true && a.positionals.join() === "auto,FEAT-1,review", a);
    a = L.parseArgs(["x", "--check", "a=1", "--out"], spec);
    check("an option whose value is missing at the end is an error naming it — not a hang (verify-run.sh looped for ever here)", a.ok === false && a.error.kind === "missing-value" && a.error.flag === "--out", a);
    check("an empty value is a value", L.parseArgs(["--title", ""], spec).opts["--title"] === "");
    a = L.parseArgs(["--nope", "--out"], spec);
    check("the first problem wins, left to right: an unknown flag", a.ok === false && a.error.kind === "unknown" && a.error.flag === "--nope", a);
    check("an unset multi option is an empty list, an unset boolean is absent", L.parseArgs([], spec).opts["--check"].length === 0 && L.parseArgs([], spec).opts["--json"] === undefined);
    check("--flag=value only when the script asks for it", L.parseArgs(["--out=x"], spec).ok === false && L.parseArgs(["--out=x", "--check=n=c=d"], { ...spec, equals: true }).opts["--check"][0] === "n=c=d");
    a = L.parseArgs(["--base", "abc", "--", ".", "--not-a-flag"], { value: ["--base"], doubleDash: true });
    check("`--` ends the options when the script asks for it", a.ok && a.rest.join() === ".,--not-a-flag" && a.opts["--base"] === "abc", a);
    a = L.parseArgs(["--pr", "1", "stray"], { ...spec, positionals: false });
    check("positionals: false refuses a stray word", a.ok === false && a.error.kind === "unexpected" && a.error.flag === "stray", a);
    check("positionals: n refuses the n+1th", L.parseArgs(["a", "b"], { positionals: 1 }).error?.flag === "b");
  }

  // ── profile and config ───────────────────────────────────────────────────────────────────────────────────────
  section("profile and config");
  {
    check("yaml() is the package's lib/yaml.js, not a second parser", L.yaml() === require("../lib/yaml.js"));
    const cfg = join(d, "cohorte.config.yaml");
    writeFileSync(cfg, ["\uFEFFenabled: true", "obsidian:", "  vault_path: \"/Users/x/My Vault\"", "kanban:", "  columns: { ideas: \"Idées\", ready: \"Prêt\" }", "  boards:", "    \"My App\":", "      board: Boards/My App.md", "    it's-quoted:", "      board: Boards/q.md", ""].join("\r\n"));
    const c = L.readYamlFile(cfg);
    check("the machine config: a board key with a space resolves, as the engine resolves it (kanban-move.sh skipped it)", c && c.kanban.boards["My App"].board === "Boards/My App.md" && c.obsidian.vault_path === "/Users/x/My Vault", c);
    check("…flow maps, a BOM and CRLF included", c.kanban.columns.ideas === "Idées" && c.enabled === true && c.kanban.boards["it's-quoted"].board === "Boards/q.md", c);
    check("readYamlFile: absent is undefined", L.readYamlFile(join(d, "none.yaml")) === undefined);
    writeFileSync(join(d, "list.yaml"), "- a\n- b\n");
    check("readYamlFile: a YAML list is not a config (null)", L.readYamlFile(join(d, "list.yaml")) === null, L.readYamlFile(join(d, "list.yaml")));
    check("configPath: COHORTE_CONFIG, then CLAUDE_CONFIG_DIR", L.configPath({ COHORTE_CONFIG: "/x/c.yaml" }) === "/x/c.yaml" && L.configPath({ CLAUDE_CONFIG_DIR: join(d, "cfg") }) === join(d, "cfg", "cohorte.config.yaml"));

    const proj = join(d, "proj"); const wt = join(d, "proj-wt");
    mkdirSync(join(proj, ".claude"), { recursive: true }); mkdirSync(wt);
    const md = ["# Pipeline", "", "```yaml pipeline-profile", "name: \"My App\"", "vcs:", "  default_branch: develop", "commands:", "  test: pnpm test 2>&1 | tail -20", "  e2e: <fill in>", "surfaces:", "  - name: backend", "```", ""].join("\r\n");
    writeFileSync(join(wt, "PIPELINE.md"), md);
    let p = L.readProfile([proj, wt]);
    check("readProfile falls back to the PIPELINE.md block (CRLF) when no profile.json exists", p && p.name === "My App" && p.vcs.default_branch === "develop" && p.commands.test === "pnpm test 2>&1 | tail -20", p);
    check("profileBlock reads the project name the engine reads", L.profileBlock(join(wt, "PIPELINE.md")).name === "My App" && L.profileBlock(join(d, "nope.md")) === null);
    const loose = join(d, "loose.md");
    writeFileSync(join(d, "loose.md"), "# P\n\n```  yaml   pipeline-profile\nname: Loose\ncommands:\n  test: t\n```\n\n```yaml\nname: not-this\n```\n");
    check("profileBlock / profileBlockText: a fence with spaces around `yaml` is found (the .sh's awk found it, lib/yaml.js alone does not)",
      L.profileBlock(loose)?.name === "Loose" && L.profileBlockText(readFileSync(loose, "utf8")) === "name: Loose\ncommands:\n  test: t" && L.profileBlockText("# no fence\n") === null, L.profileBlock(loose));
    writeFileSync(join(proj, ".claude", "profile.json"), L.yaml().profileJsonText(md.replace("develop", "main")));
    p = L.readProfile([proj, wt]);
    check("…and prefers .claude/profile.json, first folder first", p.vcs.default_branch === "main");
    check("profile.json only, when asked", L.readProfile([wt], { pipeline: false }) === null);
    check("pick walks a dotted path with a default; usable refuses a <placeholder>", L.pick(p, "vcs.default_branch") === "main" && L.pick(p, "vcs.nope.deeper", "d") === "d" && L.usable(L.pick(p, "commands.e2e")) === null && L.usable(" pnpm t ") === "pnpm t" && L.usable(undefined) === null);
    const fm = L.frontMatter("\uFEFF---\r\nstatus: ready  # set by the lead\r\nkind: \"patch\"\r\nmigrations: true\r\nreviewed_digest: abc123\r\n---\r\n\r\nstatus: not-this\r\n");
    check("frontMatter: the first block only, comments and quotes dropped, CRLF and BOM tolerated", fm.status === "ready" && fm.kind === "patch" && fm.migrations === "true" && fm.reviewed_digest === "abc123" && Object.keys(fm).length === 4, fm);
    check("frontMatter: no block is {}", Object.keys(L.frontMatter("# title\n---\na: 1\n")).length === 0 && Object.keys(L.frontMatter(null)).length === 0);

    // the installed layout: <core>/pipeline/scripts/{x.cjs,lib/} beside <core>/lib/yaml.js
    const core = join(d, "config dir", "cohorte");
    cpSync(join(root, "scripts", "lib"), join(core, "pipeline", "scripts", "lib"), { recursive: true });
    mkdirSync(join(core, "lib"), { recursive: true });
    cpSync(join(root, "lib", "yaml.js"), join(core, "lib", "yaml.js"));
    writeFileSync(join(core, "lib", "package.json"), '{ "type": "commonjs" }\n');
    writeFileSync(join(d, "config dir", "package.json"), '{ "type": "module" }\n'); // a folder above that says ESM
    const inst = spawnSync(NODE, ["-e", `const L=require(${JSON.stringify(join(core, "pipeline", "scripts", "lib", "index.cjs"))});process.stdout.write(String(L.yaml().parse('a: 1').a)+L.readProfile([${JSON.stringify(wt)}]).name)`], { encoding: "utf8" });
    check("installed under <core>/pipeline/scripts/, it finds <core>/lib/yaml.js — even below a package.json that says \"type\": \"module\"", inst.status === 0 && inst.stdout === "1My App", inst.stdout + inst.stderr);
  }

  // ── git ──────────────────────────────────────────────────────────────────────────────────────────────────────
  section("git");
  {
    const hasGit = spawnSync("git", ["--version"]).status === 0;
    if (!hasGit) console.log("  - skipped (git not found)");
    else {
      const saved = { ...process.env };
      for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
      Object.assign(process.env, { GIT_CONFIG_GLOBAL: noConfig, GIT_CONFIG_NOSYSTEM: "1" });
      try {
        const main = join(d, "repo é"); const wt = join(d, "wt");
        mkdirSync(join(main, "src"), { recursive: true });
        g(main, "init", "-q", "-b", "main");
        writeFileSync(join(main, "src", "a.txt"), "a\n"); writeFileSync(join(main, ".gitignore"), "ignored.txt\n");
        g(main, "add", "-A"); g(main, "commit", "-qm", "init");
        g(main, "worktree", "add", "-q", "-b", "feat/x", wt);
        check("git() returns trimmed output and a status", L.git(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: wt }).stdout === "feat/x" && L.git(["rev-parse", "nope"], { cwd: wt }).status !== 0);
        const none = [];
        check("outsideCheckout: a report goes in this checkout, its main checkout or the temp folder — not elsewhere, not in a git folder, not through a link that leads out",
          L.outsideCheckout(join(main, "specs", "r.txt"), main, none) === null && L.outsideCheckout(join(main, "specs", "r.txt"), wt, none) === null && L.outsideCheckout(join(tmpdir(), "r.txt"), main) === null
          && /outside this checkout/.test(L.outsideCheckout(join(tmpdir(), "r.txt"), main, none) || "") && /outside this checkout/.test(L.outsideCheckout(join(main, "..", "r.txt"), main, none) || "")
          && /git folder/.test(L.outsideCheckout(join(main, ".git", "hooks", "pre-commit"), main) || ""), L.outsideCheckout(join(main, "..", "r.txt"), main, none));
        check("repoTop: the checkout's top from a subfolder, null outside a repository", L.sameFile(L.repoTop(join(main, "src")), main) && L.repoTop(tmpdir()) === null, L.repoTop(join(main, "src")));
        check("mainCheckout: the main checkout from a worktree, the folder itself outside git", L.sameFile(L.mainCheckout(wt), main) && L.sameFile(L.mainCheckout(join(main, "src")), main) && L.sameFile(L.mainCheckout(d), d), L.mainCheckout(wt));
        // strict: only a shared git folder named `.git` has a checkout above it (ship-check.sh's rule)
        const bare = join(d, "bare.git"); const bareWt = join(d, "bare-wt");
        g(d, "clone", "-q", "--bare", main, bare); g(bare, "worktree", "add", "-q", "-b", "feat/y", bareWt);
        check("mainCheckout strict: a worktree of a bare repository is its own main checkout (not the folder above the bare repo)",
          L.sameFile(L.mainCheckout(bareWt, { strict: true }), bareWt) && L.sameFile(L.mainCheckout(bareWt), d) && L.sameFile(L.mainCheckout(wt, { strict: true }), main) && L.sameFile(L.mainCheckout(d, { strict: true }), d), L.mainCheckout(bareWt, { strict: true }));
        writeFileSync(join(wt, " lead space.txt"), "x\n"); g(wt, "add", "-A");
        const z = L.git(["diff", "--cached", "--name-only", "-z"], { cwd: wt, raw: true }).stdout;
        check("git raw: the output as git wrote it (a `-z` listing keeps a name's leading space and its NUL)", z === " lead space.txt\0" && L.git(["diff", "--cached", "--name-only"], { cwd: wt }).stdout === "lead space.txt", JSON.stringify(z));
        const pf = join(d, "patch.out"); const pfd = openSync(pf, "w");
        const pr = L.git(["diff", "--cached", "--binary"], { cwd: wt, stdout: pfd, raw: true }); closeSync(pfd);
        check("git stdout: git writes to the given descriptor itself, nothing is captured", pr.status === 0 && pr.stdout === "" && /^diff --git/.test(readFileSync(pf, "utf8")), pr);
        g(wt, "rm", "-q", "--cached", " lead space.txt"); rmSync(join(wt, " lead space.txt"));
        const d0 = L.treeDigest(wt);
        check("treeDigest is a git tree id, and the real index is untouched", /^[0-9a-f]{40}$/.test(d0) && g(wt, "status", "--porcelain").stdout === "", d0);
        check("…equal to HEAD's tree while nothing changed", d0 === L.treeDigest(wt, { rev: "HEAD" }) && d0 === g(wt, "rev-parse", "HEAD^{tree}").stdout.trim());
        mkdirSync(join(wt, "specs", "reports"), { recursive: true }); mkdirSync(join(wt, ".claude"));
        writeFileSync(join(wt, "specs", "x.md"), "spec\n"); writeFileSync(join(wt, ".claude", "preflight.ok"), "x\n"); writeFileSync(join(wt, "ignored.txt"), "x\n");
        check("specs/, .claude/ and gitignored files do not move it", L.treeDigest(wt) === d0);
        writeFileSync(join(wt, "src", "new é.txt"), "new\n");
        const d1 = L.treeDigest(wt);
        check("a new untracked file does (HEAD has not moved)", d1 && d1 !== d0 && g(wt, "status", "--porcelain").stdout.includes("??"));
        check("extra leaves a path out (the release note written after the review)", L.treeDigest(wt, { extra: ["src/new é.txt"] }) === d0);
        // a project that ignores the whole folder: `git add … ':(exclude).claude'` ends with 1 there
        const exclude = join(main, ".git", "info", "exclude");
        for (const rules of [".claude/", ".claude\nspecs/", "/.claude/\nsrc/new*"]) {
          writeFileSync(exclude, `${rules}\n`);
          const same = L.treeDigest(wt, { extra: rules.includes("new") ? ["src/new é.txt"] : [] });
          check(`treeDigest where ${JSON.stringify(rules)} is ignored: the digest it has without that rule`, same === (rules.includes("new") ? d0 : d1), same);
        }
        writeFileSync(exclude, ".claude/\n");
        if (!WIN && process.getuid() !== 0) {
          const shut = join(wt, "src", "shut.txt"); writeFileSync(shut, "x\n"); chmodSync(shut, 0);
          check("…a file git cannot read there is still no digest at all", L.treeDigest(wt) === null, L.treeDigest(wt));
          rmSync(shut, { force: true });
        }
        writeFileSync(exclude, "");
      } finally {
        for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
        Object.assign(process.env, saved);
      }
    }
  }
  // ── entry points ─────────────────────────────────────────────────────────────────────────────────────────────
  section("entry points — runMain: a closed stdout or stderr is not a crash");
  {
    const E = require("./lib/entry.cjs");
    const repo = join(d, "entry-repo"); mkdirSync(join(repo, "specs"), { recursive: true });
    g(repo, "init", "-q", "-b", "main"); writeFileSync(join(repo, "a.txt"), "a\n"); g(repo, "add", "-A"); g(repo, "commit", "-q", "-m", "one");
    writeFileSync(join(repo, "journal.md"), "## F-1-R1\n- motif: m\n- severity: blocking\n- existing rule: none\n");
    writeFileSync(join(repo, "specs", "s.md"), "---\nstatus: ready\n---\n");
    const S = (n) => join(root, "scripts", `${n}.cjs`);
    // [script, args, the exit code it must still end with, which stream it writes to]
    const calls = [
      ["phase-clock", ["start", "F-1", "build"], 0, "stdout"],
      ["journal-count", ["journal.md"], 0, "stdout"],
      ["kanban-move", ["--check"], 0, "stdout"],
      ["feature-diff", ["--base", "HEAD", "--base-only"], 0, "stdout"],
      ["ship-check", ["F-1", "--no-stamp"], 1, "stdout"],
      ["preflight", ["specs/reports/pf.log", `${JSON.stringify(NODE)} -e 0`], 0, "stdout"],
      ["verify-run", ["rollback-check", "specs/s.md"], 0, "stdout"],
      ["phase-clock", ["nope"], 2, "stderr"],
      ["journal-count", [], 2, "stderr"],
      ["kanban-move", [], 2, "stderr"],
      ["feature-diff", [], 2, "stderr"],
      ["ship-check", [], 2, "stderr"],
      ["preflight", [], 2, "stderr"],
      ["verify-run", [], 2, "stderr"],
    ];
    // The reader closes its end before the script writes: a write then fails with EPIPE (EOF on Windows).
    const probe = `const [script, cwd, closed, ...args] = process.argv.slice(1);
      const c = require("child_process").spawn(process.execPath, [script, ...args], { cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, COHORTE_CONFIG: require("path").join(cwd, "no-config.yaml") } });
      let other = ""; (closed === "stdout" ? c.stdout : c.stderr).destroy(); (closed === "stdout" ? c.stderr : c.stdout).on("data", (x) => { other += x; });
      c.on("close", (code, sig) => { process.stdout.write(JSON.stringify({ code, sig, other })); });`;
    for (const [name, args, want, closed] of calls) {
      const r = spawnSync(NODE, ["-e", probe, S(name), repo, closed, ...args], { encoding: "utf8", env: gitEnv });
      let got = null; try { got = JSON.parse(r.stdout); } catch { /* reported below */ }
      check(`${name}.cjs ${args[0] || "(usage)"}: its ${closed} closed ⇒ still exit ${want}, no stack trace`,
        got && got.code === want && got.sig === null && !/EPIPE|at .*node:|Unhandled/.test(got.other), r.stdout + r.stderr);
    }
    const both = spawnSync(NODE, ["-e", `const c = require("child_process").spawn(process.execPath, [${JSON.stringify(S("journal-count"))}, "journal.md"], { cwd: ${JSON.stringify(repo)}, stdio: ["ignore", "pipe", "pipe"] });
      c.stdout.destroy(); c.stderr.destroy(); c.on("close", (code, sig) => process.stdout.write(code + ":" + sig));`], { encoding: "utf8" });
    check("stdout AND stderr closed ⇒ the script still ends with its own code", both.stdout === "0:null", both.stdout + both.stderr);

    const crash = join(d, "crash.cjs");
    writeFileSync(crash, `const { runMain } = require(${JSON.stringify(join(root, "scripts", "lib", "entry.cjs"))});
      runMain(process.argv[2] === "async" ? async () => { throw new Error("boom"); } : process.argv[2] === "code" ? async () => 7 : () => { throw new Error("boom"); }, { name: "demo", crashCode: 5 });`);
    for (const mode of ["sync", "async"]) {
      const r = spawnSync(NODE, [crash, mode], { encoding: "utf8", env: { ...process.env, COHORTE_DEBUG: "" } });
      check(`runMain: an uncaught exception (${mode}) is one line and the crash code, not a stack trace`, r.status === 5 && r.stderr === "demo: internal error — boom\n", r.status + r.stderr);
    }
    check("runMain: the exit code is what main returns or resolves to", spawnSync(NODE, [crash, "code"]).status === 7);
    // an interrupt: the same exit code from every port, and through process.exit() so that temp folders go
    const sigScript = join(d, "sig.cjs");
    writeFileSync(sigScript, `const L = require(${JSON.stringify(join(root, "scripts", "lib", "index.cjs"))});
      const mode = process.argv[2];
      L.runMain(mode === "sync" ? () => { const t = L.tempDir("cohorte-sig-"); console.log(t); L.sleepSync(1500); return 7; }
        : mode === "own" ? async () => { const t = L.tempDir("cohorte-sig-"); process.on("SIGTERM", () => { console.log("own handler"); process.exitCode = 99; clearTimeout(timer); }); console.log(t); let timer; await new Promise((r) => { timer = setTimeout(r, 20000); process.on("SIGTERM", r); }); return 99; }
        : async () => { const t = L.tempDir("cohorte-sig-"); const lock = L.acquireLock(require("path").join(t, "..", require("path").basename(t) + ".lock")); console.log(t); await new Promise((r) => setTimeout(r, 20000)); return 0; }, { name: "sig" });`);
    const interrupt = (mode, sig) => new Promise((resolve) => {
      const c = spawn(NODE, [sigScript, mode], { stdio: ["ignore", "pipe", "pipe"] });
      let out = ""; let sent = false;
      c.stdout.on("data", (b) => { out += b; if (!sent && out.includes("\n")) { sent = true; setTimeout(() => c.kill(sig), 150); } });
      c.on("close", (code, signal) => resolve({ code, signal, temp: out.split("\n")[0], out }));
    });
    if (WIN) console.log("  - signals: skipped on Windows (process.kill is TerminateProcess there: no handler runs)");
    else {
      for (const [sig, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
        const r = await interrupt("async", sig);
        check(`runMain: ${sig} while main is waiting ⇒ exit ${code}, the temp folder removed and the lock released on the way out`, r.code === code && r.signal === null && r.temp !== "" && !existsSync(r.temp) && !existsSync(`${r.temp}.lock`), JSON.stringify(r));
      }
      const own = await interrupt("own", "SIGTERM");
      check("runMain: a script that listens to the signal itself keeps the say (its handler, its exit code)", own.code === 99 && /own handler/.test(own.out) && !existsSync(own.temp), JSON.stringify(own));
      const sync = await interrupt("sync", "SIGTERM");
      check("runMain: a synchronous main is not cut half-way — it finishes, cleans up and ends with its OWN code", sync.code === 7 && sync.signal === null && !existsSync(sync.temp), JSON.stringify(sync));
      check("SIGNAL_CODES: 128 + n, one table for every port", E.SIGNAL_CODES.SIGINT === 130 && E.SIGNAL_CODES.SIGTERM === 143 && E.SIGNAL_CODES.SIGHUP === 129);
    }
    {
      const ports = ["phase-clock", "journal-count", "preflight", "feature-diff", "ship-check", "kanban-move", "verify-run", "secret-scan"];
      const odd = ports.filter((n) => { const src = readFileSync(S(n), "utf8"); return !/^if \(require\.main === module\) runMain\(main, \{ name: '[a-z-]+'/m.test(src) || /process\.once\('SIG|process\.exit\(1(30|43|29)\)/.test(src) || /SIGHUP: 143|'SIGHUP', 143/.test(src); });
      check(`the ${ports.length} entry points end the same way (runMain), none exits on a signal by itself, none maps SIGHUP to 143`, odd.length === 0, odd);
    }
    {
      // one convention for a call the script cannot act on: the usage on stderr, exit 2, nothing on stdout
      const names = ["phase-clock", "journal-count", "preflight", "feature-diff", "ship-check", "kanban-move", "verify-run", "secret-scan"];
      const off = [];
      for (const n of names) {
        for (const args of [[], ["--help"], ["-h"]]) {
          const r = spawnSync(NODE, [S(n), ...args], { cwd: d, encoding: "utf8" });
          if (r.status !== 2 || r.stdout !== "" || !r.stderr.startsWith(`usage: ${n}.cjs `) || r.stderr.split("\n").length > 4) off.push(`${n} ${args.join(" ")} → ${r.status} ${JSON.stringify(r.stderr.slice(0, 80))}`);
        }
      }
      check(`no argument, --help and -h: each of the ${names.length} scripts prints \`usage: <name>.cjs …\` on stderr and exits 2 — never 0`, off.length === 0, off);
      check("helpAsked: only as the first argument (a later --help is the script's own business)", L.helpAsked(["--help"]) && L.helpAsked(["-h", "x"]) && !L.helpAsked(["x", "--help"]) && !L.helpAsked([]));
    }
    check("quietPipes is idempotent (one listener per stream)", (() => { const n = process.stdout.listenerCount("error"); E.quietPipes(); E.quietPipes(); return process.stdout.listenerCount("error") <= n + 1; })());
  }
} finally {
  rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

if (failures) { console.error(`\ntest-portable: ${failures} check(s) failed`); process.exit(1); }
console.log("\ntest-portable: all checks passed");
