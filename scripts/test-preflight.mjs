#!/usr/bin/env node
// Behavioural tests for scripts/preflight.cjs — the deterministic phase gate of /cohorte-review: what it runs and
// refuses, the report, the stamp and the gate that reads it.
//
//   node scripts/test-preflight.mjs

import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, parse } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const PF = join(root, "scripts", "preflight.cjs");
const GATE = join(root, "core", "hooks", "gate.py");
const require = createRequire(import.meta.url);
const L = require("./lib/index.cjs");
const WIN = process.platform === "win32";

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

console.log("preflight.cjs");
if (spawnSync("git", ["--version"]).status !== 0) { console.log("  - skipped (git not found)"); process.exit(0); }

const outer = realpathSync.native(mkdtempSync(join(tmpdir(), "cohorte-pf-")));
const noConfig = join(outer, "empty.gitconfig"); writeFileSync(noConfig, ""); // (an empty file, not the null device: git for Windows cannot open `\\.\nul`)
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_") && k !== "CLAUDE_PROJECT_DIR"));
const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") || "PATH";
env[pathKey] = `${dirname(process.execPath)}${delimiter}${env[pathKey] || ""}`; // the checks below run `node …`
Object.assign(env, { GIT_CONFIG_GLOBAL: noConfig, GIT_CONFIG_NOSYSTEM: "1" });
const g = (cwd, ...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], { cwd, env, encoding: "utf8" });
const pf = (cwd, args, extra = {}) => spawnSync(process.execPath, [PF, ...args], { cwd, env: { ...env, ...extra }, encoding: "utf8" });
// A machine without bash: Windows is one whatever is installed; elsewhere a PATH that holds what the script itself needs.
const noBash = {};
if (!WIN) {
  const only = join(outer, "no bash"); mkdirSync(only);
  for (const n of ["git", "ps", "node"]) symlinkSync(n === "node" ? process.execPath : L.resolveCommand(n), join(only, n));
  noBash[pathKey] = only;
}
const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } };
const stampOf = (dir) => read(join(dir, ".claude", "preflight.ok"));
const unstamp = (...dirs) => { for (const d of dirs) rmSync(join(d, ".claude", "preflight.ok"), { force: true }); };
const repo = (dir) => {
  mkdirSync(dir, { recursive: true });
  g(dir, "init", "-q", "-b", "main");
  writeFileSync(join(dir, "f.txt"), "x\n");
  // the check scripts: files, so that no test depends on how a quote survives a command line
  writeFileSync(join(dir, "ok.js"), "console.log('ok out'); console.error('ok err');\n");
  writeFileSync(join(dir, "fail3.js"), "console.log('about to fail'); console.error('boom'); process.exit(3);\n");
  // (exitCode, not exit(): on Windows a program that exits at once loses what it wrote to a pipe)
  writeFileSync(join(dir, "lines.js"), "for (let i = 1; i <= 100; i++) console.log('line ' + i); process.exitCode = Number(process.argv[2] || 0);\n");
  writeFileSync(join(dir, "crlf.js"), "for (let i = 1; i <= 50; i++) process.stdout.write('row ' + i + '\\r\\n'); process.exit(1);\n");
  writeFileSync(join(dir, "touch.js"), "require('fs').writeFileSync(process.argv[2], (process.env.MARK || 'ran') + ' ' + process.cwd() + '\\n');\n");
  writeFileSync(join(dir, ".gitignore"), "ran-*.txt\n");
  g(dir, "add", "-A"); g(dir, "commit", "-qm", "init");
  return dir;
};

try {
  const main = repo(join(outer, "my repo é")); // a space and a non-ASCII letter, as under C:\Users\Zoé Martin
  const head = g(main, "rev-parse", "HEAD").stdout.trim();
  const R = "specs/reports/f.preflight.txt";
  const report = join(main, "specs", "reports", "f.preflight.txt");

  // ── usage: nothing ran ⇒ exit 2 ──────────────────────────────────────────────────────────────────────────────
  let r = pf(main, []);
  check("no argument ⇒ the usage on stderr, exit 2", r.status === 2 && r.stderr === 'usage: preflight.cjs <report-file> "<cmd>" ["<cmd>"...]\n' && r.stdout === "", `${r.status} ${r.stderr}`);
  check("an empty report-file argument ⇒ the same", pf(main, ["", "node ok.js"]).status === 2);
  r = pf(main, [R]);
  check("no command ⇒ `preflight: no commands given`, exit 2, the report not even created",
    r.status === 2 && r.stderr === "preflight: no commands given\n" && !existsSync(report), `${r.status} ${r.stderr}`);
  r = pf(main, [R, "", ""]);
  check("every command empty ⇒ `…nothing was verified`, exit 2, no stamp",
    r.status === 2 && r.stderr === "preflight: every command argument was empty — nothing was verified\n" && stampOf(main) === null && read(report) === "", `${r.status} ${r.stderr}`);
  check("the two messages are the ones core/workflows/review.js reads as `pipeline-misconfigured`",
    /preflight: (no commands given|every command argument was empty)/.test(pf(main, [R]).stderr + pf(main, [R, ""]).stderr));

  // ── test-e2e §4: red aborts, green stamps ────────────────────────────────────────────────────────────────────
  r = pf(main, [R, "node fail3.js"]);
  check("a red check exits 1 and writes no stamp", r.status === 1 && stampOf(main) === null && r.stdout === "", `${r.status} ${r.stdout}`);
  check("…stderr is the failing command, the tail header and the report's last lines, raw",
    r.stderr === `PREFLIGHT FAIL — node fail3.js\n--- exit 3 · last 40 lines of ${R} ---\n${read(report)}`, JSON.stringify(r.stderr));
  check("…the report holds `$ <cmd>` then both streams of the check", /^\n\$ node fail3\.js\n/.test(read(report)) && /about to fail\n/.test(read(report)) && /boom\n/.test(read(report)), JSON.stringify(read(report)));
  if (!WIN) for (const [how, cmd] of [["alone", "node killed.js"], ["before a pipe", "node killed.js | cat"]]) {
    writeFileSync(join(main, "killed.js"), "process.kill(process.pid, 'SIGKILL'); setTimeout(() => {}, 5000);\n");
    r = pf(main, [R, cmd]);
    check(`a check that was killed (${how}): its exit status and the signal are said`, r.status === 1 && r.stderr.includes(`\n--- exit 137, killed by SIGKILL · last 40 lines of ${R} ---\n`), r.stderr);
    rmSync(join(main, "killed.js"));
  }
  r = pf(main, [R, "node fail3.js 2>&1 | tail -5"]);
  check("a red check piped into `| tail` is still red (pipefail)", r.status === 1 && stampOf(main) === null && /^PREFLIGHT FAIL — node fail3\.js 2>&1 \| tail -5\n/.test(r.stderr), `${r.status} ${r.stderr}`);
  check("…and the report was started again, not appended to", read(report).split("$ ").length === 2, read(report));
  r = pf(main, [R, "node ok.js"]);
  check("a green run exits 0 and says so on stdout, nothing on stderr",
    r.status === 0 && r.stdout === `PREFLIGHT PASS (1 checks green) — full log: ${R}\n` && r.stderr === "", `${r.status} ${r.stdout} ${r.stderr}`);

  // ── test-gate: the stamp ─────────────────────────────────────────────────────────────────────────────────────
  const raw = stampOf(main) || "";
  const fields = raw.trim().split(/\s+/);
  check("a green run stamps .claude/preflight.ok with three fields on ONE LF line", fields.length === 3 && /^\d+ [0-9a-f]{40} [0-9a-f]{40}\n$/.test(raw), JSON.stringify(raw));
  check("…<epoch> is now, <sha> is HEAD, <digest> is the working tree's (lib treeDigest)",
    Math.abs(Number(fields[0]) - Date.now() / 1000) < 120 && fields[1] === head && fields[2] === L.treeDigest(main), raw);
  check("…the real index is untouched and the report and stamp are outside the digest", g(main, "status", "--porcelain", "--", ".", ":(exclude).claude", ":(exclude)specs").stdout === "" && L.treeDigest(main) === fields[2]);
  writeFileSync(join(main, "new é.txt"), "feature work\n");
  r = pf(main, [R, "node ok.js"]);
  check("an untracked file with a space and an accent in its name moves the digest", r.status === 0 && stampOf(main).trim().split(" ")[2] !== fields[2] && stampOf(main).trim().split(" ")[2] === L.treeDigest(main));
  check("…and the real index is untouched: the file is still untracked, not staged", g(main, "status", "--porcelain", "-z", "--", ".", ":(exclude).claude", ":(exclude)specs").stdout === "?? new é.txt\0", JSON.stringify(g(main, "status", "--porcelain", "-z").stdout));
  rmSync(join(main, "new é.txt"));

  // ── order, counting, the report ──────────────────────────────────────────────────────────────────────────────
  unstamp(main);
  r = pf(main, [R, "node ok.js", "", "node fail3.js", "node touch.js ran-after.txt"]);
  check("the first failure stops the run: what follows is not run", r.status === 1 && !existsSync(join(main, "ran-after.txt")) && stampOf(main) === null, `${r.status}`);
  r = pf(main, [R, "node ok.js", "", "   ", "node ok.js"]);
  const said = "preflight: 2 empty command(s): nothing to run\n";
  check("empty arguments are nothing to run: skipped, not counted, and said", r.status === 0 && r.stdout === `${said}PREFLIGHT PASS (2 checks green) — full log: ${R}\n`, r.stdout);
  check("the report is `\\n$ <cmd>\\n<output>` per check, LF", read(report) === said + "\n$ node ok.js\nok out\nok err\n\n$ node ok.js\nok out\nok err\n"
    || read(report).replace(/ok err\nok out/g, "ok out\nok err") === said + "\n$ node ok.js\nok out\nok err\n\n$ node ok.js\nok out\nok err\n", JSON.stringify(read(report)));
  const deep = "out dir/é/deep/r.txt";
  r = pf(main, [deep, "node ok.js"]);
  check("the report's folders are created (a space and an accent in them)", r.status === 0 && read(join(main, "out dir", "é", "deep", "r.txt")).includes("ok out") && r.stdout.endsWith(`full log: ${deep}\n`), r.stdout + r.stderr);
  rmSync(join(main, "out dir"), { recursive: true, force: true });
  r = pf(main, [join(main, "specs", "reports", "abs.txt"), "node ok.js"]);
  check("an absolute report path is used and printed as given", r.status === 0 && r.stdout.endsWith(`full log: ${join(main, "specs", "reports", "abs.txt")}\n`) && existsSync(join(main, "specs", "reports", "abs.txt")));

  r = pf(main, [R, "node lines.js 1"]);
  const tail = r.stderr.split("\n").slice(2, -1);
  check("a failure prints the LAST 40 lines of the report, no more", r.status === 1 && tail.length === 40 && tail[0] === "line 61" && tail[39] === "line 100", `${tail.length} ${tail[0]}`);
  r = pf(main, [R, "node crlf.js"]);
  check("output with CRLF line ends (a Windows tool) is tailed raw: 40 lines, their \\r kept",
    r.status === 1 && r.stderr.split("\n").slice(2, -1).length === 40 && r.stderr.includes("row 11\r\n") && !r.stderr.includes("row 10\r\n") && r.stderr.endsWith("row 50\r\n"), JSON.stringify(r.stderr.slice(0, 120)));
  r = pf(main, [R, "node ok.js\r\n"]);
  check("a command ending in CRLF (copied from a file saved on Windows) runs", r.status === 0, r.stderr);

  {
    const { tailBytes } = require("./preflight.cjs");
    const f = join(outer, "tail.txt");
    const want = (text, n) => { const l = text.split("\n"); const end = l[l.length - 1] === "" ? (l.pop(), "\n") : ""; const k = l.slice(-n); return k.length ? k.join("\n") + end : ""; };
    const bad = [];
    for (const text of ["", "\n", "a", "a\n", "a\nb", "\n\n\n", "one\ntwo\nthree\n", "é✓\r\nx\r\n\r\n", "x".repeat(50) + "\n" + "y".repeat(7) + "\n\nz"]) {
      writeFileSync(f, text);
      for (const n of [1, 2, 3, 40]) for (const chunk of [1, 2, 3, 5, 64 * 1024]) {
        const got = tailBytes(f, n, chunk).toString("utf8");
        if (got !== want(text, n)) bad.push(`${JSON.stringify(text)} n=${n} chunk=${chunk}: ${JSON.stringify(got)}`);
      }
    }
    check("the tail is read from the end in chunks: the same lines whatever the chunk size, a line or a letter cut across two chunks included", bad.length === 0, bad.join(" · "));
    check("…a report that is not there has an empty tail", tailBytes(join(outer, "absent.txt"), 40).length === 0);
  }

  // ── one-string commands without a shell ──────────────────────────────────────────────────────────────────────
  unstamp(main);
  r = pf(main, [R, "node ok.js", ": cohorte-security-scans", "node ok.js"]);
  check("the `: cohorte-security-scans` marker is a green no-op on every OS and opens the security section in the report",
    r.status === 0 && read(report).split("\n").includes("$ : cohorte-security-scans") && /\(3 checks green\)/.test(r.stdout), r.stderr);
  check("`true` is green, `false` is red, whatever the machine has on PATH", pf(main, [R, "true"]).status === 0 && pf(main, [R, "false"]).status === 1);
  mkdirSync(join(main, "pkg a"), { recursive: true });
  r = pf(main, [R, 'cd "pkg a" && node ../touch.js ../ran-cd.txt', "node touch.js ran-next.txt"]);
  check("`cd <dir> && <cmd>` runs the command there; the next check is back at the start",
    r.status === 0 && realpathSync.native((read(join(main, "ran-cd.txt")) || "").trim().slice(4)) === join(main, "pkg a") && realpathSync.native((read(join(main, "ran-next.txt")) || "").trim().slice(4)) === main, `${r.status} ${r.stderr} ${read(join(main, "ran-cd.txt"))}`);
  r = pf(main, [R, "cd no-such-dir && node ok.js"]);
  check("`cd` to a folder that is not there is red, the reason in the report", r.status === 1 && /cd: no-such-dir: No such file or directory/.test(r.stderr), r.stderr);
  r = pf(main, [R, "echo hello  'two  words'"]);
  check("`echo` writes to the report", r.status === 0 && read(report) === "\n$ echo hello  'two  words'\nhello two  words\n", JSON.stringify(read(report)));
  r = pf(main, [R, 'MARK="from env" node touch.js "ran-$WHO.txt"'], { WHO: "me" });
  check("a KEY=value prefix and $NAME are honoured", r.status === 0 && (read(join(main, "ran-me.txt")) || "").startsWith("from env "), `${r.status} ${r.stderr}`);
  r = pf(main, [R, "node ok.js && node fail3.js && node touch.js ran-and.txt"]);
  check("`a && b && c` stops at the first red step", r.status === 1 && !existsSync(join(main, "ran-and.txt")));
  r = pf(main, [R, "no-such-program-xyz --version"]);
  check("a program that is not installed is red, and the report says which", r.status === 1 && /no-such-program-xyz: command not found/.test(r.stderr), r.stderr);
  r = pf(main, [R, "node lines.js 0 | tail -3"]);
  check("`| tail -N` filters what reaches the report", r.status === 0 && read(report) === "\n$ node lines.js 0 | tail -3\nline 98\nline 99\nline 100\n", `${r.status} ${JSON.stringify(read(report))} ${r.stderr}`);
  r = pf(main, [R, "echo one", "node lines.js 0 | tail -2", "node ok.js", "node lines.js 0 | tail -1"]);
  check("…and what several checks write one after the other stays in order, nothing overwritten", r.status === 0
    && read(report) === "\n$ echo one\none\n\n$ node lines.js 0 | tail -2\nline 99\nline 100\n\n$ node ok.js\nok out\nok err\n\n$ node lines.js 0 | tail -1\nline 100\n", `${r.status} ${JSON.stringify(read(report))} ${r.stderr}`);

  // ── a line only a shell can run: bash on macOS and Linux, as preflight.sh did ─────────────────────────────────
  if (!WIN) {
    for (const [cmd, status, says] of [["test -f ok.js && node ok.js", 0, /ok out/], ["command -v node && node ok.js", 0, /ok out/], ["[ -d gone ] || node ok.js", 0, /ok out/],
      ["node fail3.js || true", 0, /about to fail/], ["printf '%s\\n' \"a b\" && pwd", 0, /a b\n.*my repo/], ["time node ok.js", 0, /ok out[^]*real/], ["node ok.js; node fail3.js", 1, /ok out[^]*boom/],
      ["node fail3.js; node ok.js", 0, /boom[^]*ok out/], ["ls ok.{js,md} 2>/dev/null; ls f.*", 0, /ok\.js\nf\.txt/], ["node ok.js\nnode fail3.js", 1, /ok out[^]*boom/], ["node ok.js \\\n  extra", 0, /ok out/], ["exit 7", 1, /./]]) {
      unstamp(main);
      r = pf(main, [R, cmd]);
      check(`${JSON.stringify(cmd)} runs, as it did under bash ⇒ exit ${status}${status ? ", no stamp" : ""}`, r.status === status && says.test(read(report)) && (stampOf(main) === null) === (status !== 0), `${r.status} ${r.stderr} ${read(report)}`);
    }
    writeFileSync(join(main, ".env.t"), "FROM_FILE=yes\n");
    r = pf(main, [R, "source ./.env.t && echo \"got $FROM_FILE\""]);
    check("`source` too, and what it sets is there for the rest of the line", r.status === 0 && /^got yes$/m.test(read(report)), read(report));
    rmSync(join(main, ".env.t"));
    r = pf(main, [R, "node ok.js; node ok.js"], noBash);
    check("without bash on the machine the same line is refused", r.status === 2 && /needs a shell/.test(r.stderr), `${r.status} ${r.stderr}`);
  } else {
    const git = L.resolveCommand("git");
    r = pf(main, [R, "node ok.js; node ok.js"], { [pathKey]: `${env[pathKey]}${delimiter}${join(dirname(dirname(git)), "bin")}` });
    check("a Git Bash on PATH is not used: refused as on any Windows machine", r.status === 2 && /needs a shell/.test(r.stderr), `${r.status} ${r.stderr}`);
  }

  // without bash (every Windows machine): refused, nothing run
  // the profile/schema/preflight.md secret-scan recipe, as test-gate.mjs hands it to preflight.sh: it needs a shell
  const recipe = `P=specs/reports/security-scan.patch; ~/.claude/cohorte/pipeline/scripts/feature-diff.sh --default main --patch > "$P" || exit 2; grep '^+' "$P" > "$P.added"; fake-scan < "$P.added" && rm -f "$P" "$P.added"`;
  unstamp(main);
  r = pf(main, [R, "node touch.js ran-before.txt", ": cohorte-security-scans", recipe], noBash);
  check("a command that needs a shell (`;`, `>`, `||`, `<`) is refused: exit 2, the reason and the command on stderr",
    r.status === 2 && r.stderr.startsWith("preflight: not run — it needs a shell (`;`") && r.stderr.includes(recipe) && /there is no bash to run it \(none is used on Windows\)/.test(r.stderr) && /nothing was verified — fix the command in the profile\n$/.test(r.stderr), `${r.status} ${r.stderr}`);
  // (the documented recipe itself, word for word, is run as secret-scan.cjs: scripts/test-secret-scan.mjs)
  r = pf(main, [R, recipe.replace("fake-scan", "gitleaks stdin --redact")], noBash);
  check("…a gitleaks recipe somebody edited is refused WITH the line to write instead (secret-scan.cjs)", r.status === 2 && r.stderr.includes("preflight: write instead: node ~/.claude/cohorte/pipeline/scripts/secret-scan.cjs gitleaks --default main\n"), r.stderr);
  r = pf(main, [R, "node ok.js; node ok.js"], noBash);
  check("…a mechanical rewrite is offered (`a; b` → two commands), what cannot be rewritten gets what to do", r.status === 2 && /preflight: write instead, as 2 commands: node ok\.js {2}· {2}node ok\.js\n/.test(r.stderr)
    && /already goes to its report/.test(pf(main, [R, "node ok.js > out.txt"], noBash).stderr), r.stderr);
  r = pf(main, [R, recipe], noBash);
  check("…BEFORE anything ran: the checks ahead of it were not started, no stamp, the reason is in the report",
    !existsSync(join(main, "ran-before.txt")) && stampOf(main) === null && read(report) === r.stderr, JSON.stringify(read(report)));
  for (const [what, cmd] of [["`||`", "node ok.js || true"], ["a redirection", "node ok.js > out.txt"], ["a glob", "node ok.js src/*.js"], ["`$( )`", 'node ok.js "$(pwd)"'], ["an unclosed quote", "node 'ok.js"]]) {
    r = pf(main, [R, cmd], noBash);
    check(`…${what} too`, r.status === 2 && stampOf(main) === null && r.stdout === "", `${r.status} ${r.stderr}`);
  }
  // two lines in one argument: a shell runs both; read as blanks they would be ONE program with the second line as arguments
  unstamp(main);
  r = pf(main, [R, "node ok.js\nnode fail3.js"], noBash);
  check("a command of two lines is refused (exit 2, no stamp), not run as one program that hides the second line's failure",
    r.status === 2 && /a line break outside quotes/.test(r.stderr) && stampOf(main) === null && !/ok out/.test(read(report)), `${r.status} ${r.stderr}`);
  check("…with CRLF between the lines, and with a `\\`+newline continuation, too",
    pf(main, [R, "node ok.js\r\nnode fail3.js"], noBash).status === 2 && pf(main, [R, "node ok.js \\\n  extra"], noBash).status === 2 && stampOf(main) === null);
  r = pf(main, [R, "\n  node -e \"console.log(1);\nconsole.log(2)\"\n"]);
  check("…a line break inside quotes, or around the command, is not one", r.status === 0 && read(report).endsWith("\"\n\n1\n2\n"), `${r.status} ${r.stderr} ${JSON.stringify(read(report))}`);
  unstamp(main);
  mkdirSync(join(main, "specs", "is-a-dir"), { recursive: true });
  r = pf(main, ["specs/is-a-dir", "node touch.js ran-nowrite.txt"]);
  check("a report that cannot be written ⇒ exit 2, nothing run, no stamp", r.status === 2 && /^preflight: cannot write the report specs\/is-a-dir: /.test(r.stderr) && !existsSync(join(main, "ran-nowrite.txt")) && stampOf(main) === null, `${r.status} ${r.stderr}`);

  // ── where the stamp lands ────────────────────────────────────────────────────────────────────────────────────
  const wt = join(outer, "wt é");
  g(main, "worktree", "add", "-q", "-b", "feature/w", wt);
  writeFileSync(join(wt, "new.ts"), "green feature work\n");
  unstamp(main);
  r = pf(wt, [R, "node ok.js"]);
  check("in a worktree: the worktree AND the main checkout are stamped, with the worktree's digest (test-gate)",
    r.status === 0 && stampOf(wt) !== null && stampOf(wt) === stampOf(main) && stampOf(wt).trim().split(" ")[2] === L.treeDigest(wt) && L.treeDigest(wt) !== L.treeDigest(main), `${r.status} ${r.stderr} ${stampOf(wt)} / ${stampOf(main)}`);
  const sub = join(main, "pkg a");
  writeFileSync(join(sub, "ok.js"), "console.log('sub');\n");
  unstamp(main, wt);
  r = pf(sub, ["r.txt", "node ok.js"]);
  check("from a subfolder: the report is relative to it; the stamp is at the top, of the whole checkout, and none in the subfolder",
    r.status === 0 && read(join(sub, "r.txt")).includes("sub\n") && stampOf(sub) === null && (stampOf(main) || "").trim().split(" ")[2] === L.treeDigest(main), `${r.status} ${r.stderr}`);
  r = pf(sub, ["r.txt", "node ok.js"], { CLAUDE_PROJECT_DIR: sub });
  check("…also when the session was opened there (CLAUDE_PROJECT_DIR)", r.status === 0 && stampOf(sub) === null && (stampOf(main) || "").trim().split(" ")[2] === L.treeDigest(sub), `${r.status} ${r.stderr}`);
  rmSync(join(sub, "r.txt"), { force: true }); rmSync(join(sub, "ok.js"));
  const proj = join(outer, "session root"); mkdirSync(proj);
  unstamp(main);
  r = pf(main, [R, "node ok.js"], { CLAUDE_PROJECT_DIR: proj });
  check("CLAUDE_PROJECT_DIR set: the stamp goes there and to the current folder, not to git's main checkout guess",
    r.status === 0 && stampOf(proj) !== null && stampOf(proj) === stampOf(main), `${r.status} ${stampOf(proj)}`);
  const plain = join(outer, "not a repo"); mkdirSync(plain);
  writeFileSync(join(plain, "ok.js"), "console.log('ok');\n");
  r = pf(plain, ["r.txt", "node ok.js"]);
  check("outside a git repository: green, the stamp is `<epoch> none none` in the current folder (the gate then asks)",
    r.status === 0 && /^\d+ none none\n$/.test(stampOf(plain) || ""), `${r.status} ${r.stderr} ${stampOf(plain)}`);
  const empty = join(outer, "empty repo"); mkdirSync(empty); g(empty, "init", "-q", "-b", "main");
  writeFileSync(join(empty, "ok.js"), "console.log('ok');\n");
  r = pf(empty, ["r.txt", "node ok.js"]);
  check("a repository with no commit yet: `<epoch> none <digest>` on one line (the .sh wrote `HEAD\\nnone`)",
    r.status === 0 && /^\d+ none [0-9a-f]{40}\n$/.test(stampOf(empty) || ""), JSON.stringify(stampOf(empty)));

  // ── the gate accepts the port's stamp (test-gate's phase-gate cases, on gate.py itself) ─────────────────────────
  const python = ["python3", "py", "python"].find((c) => { try { return spawnSync(c, ["--version"], { stdio: "ignore" }).status === 0; } catch { return false; } });
  if (python && existsSync(GATE)) {
    const d = repo(join(outer, "gated"));
    g(d, "checkout", "-qb", "feat");
    mkdirSync(join(d, ".claude"), { recursive: true });
    writeFileSync(join(d, ".claude", "pipeline.json"), '{"pipeline":"cohorte"}');
    writeFileSync(join(d, ".claude", "gate-config.json"), JSON.stringify({ default_branch: "main", preflight: { enabled: true, agents: ["cohorte-review"], max_age_minutes: 30 } }));
    writeFileSync(join(d, "src.txt"), "code v1\n");
    const gate = (cwd, projectDir = d) => {
      const o = spawnSync(python, ["-B", GATE], { cwd, encoding: "utf8", env: { ...env, PYTHONDONTWRITEBYTECODE: "1", CLAUDE_PROJECT_DIR: projectDir },
        input: JSON.stringify({ tool_name: "Agent", tool_input: { subagent_type: "cohorte-review", prompt: "x", description: "x" }, cwd }) });
      const text = (o.stdout || "").trim();
      if (!text) return { decision: "allow", reason: "" };
      try { const h = JSON.parse(text).hookSpecificOutput; return { decision: h.permissionDecision, reason: h.permissionDecisionReason || "" }; } catch { return { decision: "UNPARSEABLE", reason: text }; }
    };
    let v = gate(d);
    check("gate.py: no stamp ⇒ ask", v.decision === "ask" && /no preflight stamp/.test(v.reason), v.reason);
    r = pf(d, [join(d, "specs", "reports", "r.txt"), "true"]);
    v = gate(d);
    check("gate.py: a fresh preflight.cjs stamp ⇒ the dispatch passes", r.status === 0 && v.decision === "allow", `${r.status} ${r.stderr} ${v.reason}`);
    g(d, "add", "-A"); g(d, "commit", "-qm", "wip");
    check("gate.py: committing the verified code ⇒ still passes", gate(d).decision === "allow", gate(d).reason);
    writeFileSync(join(d, "specs", "s.md"), "ticks\n"); writeFileSync(join(d, ".claude", "pipeline-metrics.jsonl"), "{}\n");
    check("gate.py: pipeline writes (specs/, .claude/) ⇒ still passes", gate(d).decision === "allow", gate(d).reason);
    writeFileSync(join(d, "src.txt"), "code v2\n");
    v = gate(d);
    check("gate.py: an uncommitted edit ⇒ ask, code changed", v.decision === "ask" && /code changed/.test(v.reason), v.reason);
    writeFileSync(join(d, "src.txt"), "code v1\n");
    check("gate.py: reverting ⇒ passes again", gate(d).decision === "allow", gate(d).reason);
    const dw = join(outer, "gated-wt");
    g(d, "worktree", "add", "-q", "-b", "feature/w", dw);
    writeFileSync(join(dw, "new.ts"), "green feature work\n");
    pf(dw, [join(dw, "specs", "reports", "r.txt"), "true"]);
    v = gate(dw, dw);
    check("gate.py: a dispatch from the worktree preflight.cjs verified ⇒ passes", v.decision === "allow", v.reason);
    v = gate(d, d);
    check("gate.py: that stamp does NOT green a dispatch from another checkout with other content", v.decision === "ask" && /another checkout|code changed/.test(v.reason), v.reason);

    // ── the digest: the same on both sides, and no changed file is missed ──
    const pyDigest = (at) => spawnSync(python, ["-B", "-c", "import sys, importlib.util as u; s = u.spec_from_file_location('g', sys.argv[1]); g = u.module_from_spec(s); s.loader.exec_module(g); print(g.tree_digest(sys.argv[2], g.DIGEST_EXCLUDES))", GATE, at], { cwd: outer, env, encoding: "utf8" }).stdout.trim();
    // what the working tree holds, hashed from nothing: no stat cache, no flag
    const fresh = (at, gone = []) => { const idx = join(outer, "fresh-idx"); rmSync(idx, { force: true }); const e = { ...env, GIT_INDEX_FILE: idx }; const x = (...a) => spawnSync("git", ["-C", at, "-c", "core.sparseCheckout=false", ...a], { env: e, encoding: "utf8" }); x("read-tree", "HEAD"); x("add", "-A"); for (const f of gone) x("reset", "-q", "HEAD", "--", f); x("rm", "-rq", "--cached", "--ignore-unmatch", ".claude", "specs"); return x("write-tree").stdout.trim(); };
    const agree = (what, at, gone) => { const a = L.treeDigest(at); const b = pyDigest(at); const c = fresh(at, gone); check(`digest, ${what}: preflight.cjs and gate.py see the edit, and agree`, a === c && b === c && /^[0-9a-f]{40}$/.test(c), `js ${a} py ${b} fresh ${c}`); };
    const tree = (name) => { const t = repo(join(outer, name)); for (const f of ["a.txt", "apps/api/x é.txt", "apps/web/y.txt", "libs/z.txt", "specs/s.md", ".claude/c.md"]) { mkdirSync(dirname(join(t, f)), { recursive: true }); writeFileSync(join(t, f), "one\n"); } g(t, "add", "-A"); g(t, "commit", "-qm", "files"); return t; };
    {
      // an edit of the same size in the second of the `git add`, digested later: only the index's own mtime tells
      const t = tree("same second"); g(t, "config", "core.trustctime", "false");
      const at = Math.floor(Date.now() / 1000) - 100; const f = join(t, "a.txt");
      writeFileSync(f, "two\n"); utimesSync(f, at, at); g(t, "add", "a.txt"); utimesSync(join(t, ".git", "index"), at, at);
      writeFileSync(f, "six\n"); utimesSync(f, at, at);
      agree("an edit of the same size in the second of a `git add`", t);
    }
    {
      const t = tree("staged then edited"); const clean = L.treeDigest(t);
      for (const f of ["specs/s.md", ".claude/c.md"]) { writeFileSync(join(t, f), "two\n"); g(t, "add", f); writeFileSync(join(t, f), "three\n"); }
      check("digest: specs/ and .claude/ staged, then edited again, stay out of it, on both sides", L.treeDigest(t) === clean && pyDigest(t) === clean, `js ${L.treeDigest(t)} py ${pyDigest(t)} was ${clean}`);
      check("…and what was staged stays staged", g(t, "diff", "--cached", "--name-only").stdout.trim().split("\n").sort().join() === ".claude/c.md,specs/s.md");
    }
    for (const flag of ["--assume-unchanged", "--skip-worktree"]) {
      const t = tree(`flag ${flag}`);
      g(t, "update-index", flag, "a.txt", "apps/api/x é.txt", "libs/z.txt");
      const clean = L.treeDigest(t);
      check(`digest, ${flag} and nothing changed: the digest of the commit`, clean === fresh(t) && pyDigest(t) === clean, clean);
      writeFileSync(join(t, "apps/api/x é.txt"), "two\n"); rmSync(join(t, "libs/z.txt"));
      const flags = g(t, "ls-files", "-v").stdout;
      agree(`${flag}, one file edited, one deleted`, t);
      check("…the real index keeps its flags", g(t, "ls-files", "-v").stdout === flags && L.treeDigest(t) !== clean);
      check("…hidden: false is what a commit of everything records", L.treeDigest(t, { hidden: false }) === clean, L.treeDigest(t, { hidden: false }));
    }
    for (const cone of [["--cone"], ["--cone", "--sparse-index"], ["--no-cone"]]) {
      const t = tree(`sparse ${cone.join("")}`); const whole = L.treeDigest(t);
      if (g(t, "sparse-checkout", "set", ...cone, ...["apps/api", "specs", ".claude"].map((x) => (cone[0] === "--cone" ? x : `/${x}/`))).status !== 0) { console.log(`  - sparse-checkout ${cone.join(" ")} skipped (this git has none)`); continue; }
      check(`digest, a sparse checkout (${cone.join(" ")}): what it leaves out is no deletion`, !existsSync(join(t, "libs", "z.txt")) && L.treeDigest(t) === whole && pyDigest(t) === whole, `${L.treeDigest(t)} ${pyDigest(t)} ${whole}`);
      mkdirSync(join(t, "libs"), { recursive: true }); writeFileSync(join(t, "libs/z.txt"), "two\n"); writeFileSync(join(t, "libs/new.txt"), "new\n"); writeFileSync(join(t, "apps/api/x é.txt"), "two\n");
      const got = L.treeDigest(t);
      const names = L.treeChanges(t, whole, got || whole).sort().join();
      check("…a file written outside its folders is seen, on both sides", names === "apps/api/x é.txt,libs/new.txt,libs/z.txt" && pyDigest(t) === got, `${names} ${got} ${pyDigest(t)}`);
    }
    {
      const t = tree("from a subfolder"); const api = join(t, "apps", "api");
      writeFileSync(join(t, ".claude", "pipeline.json"), '{"pipeline":"cohorte"}');
      writeFileSync(join(t, ".claude", "gate-config.json"), JSON.stringify({ default_branch: "main", preflight: { enabled: true, agents: ["cohorte-review"], max_age_minutes: 30 } }));
      check("digest: of the whole checkout, from any folder of it", L.treeDigest(api) === L.treeDigest(t));
      r = pf(api, ["../../specs/reports/r.txt", "true"]);
      check("gate.py: preflight run in a subfolder ⇒ a dispatch passes, from there and from the top", r.status === 0 && gate(api, t).decision === "allow" && gate(t, t).decision === "allow" && gate(api, api).decision === "allow", `${r.status} ${r.stderr} ${gate(api, t).reason}`);
      r = pf(api, ["r.txt", "true"]);
      check("gate.py: …with its report in that subfolder too", r.status === 0 && gate(api, t).decision === "allow" && gate(t, t).decision === "allow", `${r.status} ${r.stderr} ${gate(api, t).reason}`);
      writeFileSync(join(t, "a.txt"), "two\n");
      check("gate.py: …then a file edited at the top ⇒ ask, from the subfolder too", gate(api, t).decision === "ask" && gate(t, t).decision === "ask", gate(api, t).decision);
    }
    {
      // a submodule: its commit while it is clean, its content as soon as that differs
      const fwd = (p) => p.split("\\").join("/");
      const addSub = (at, from, name) => { const x = g(at, "-c", "protocol.file.allow=always", "submodule", "add", "-q", fwd(from), name); if (x.status !== 0) throw new Error(`git submodule add: ${x.stderr}`); g(at, "commit", "-qm", `add ${name}`); };
      const lib = (name) => { const s = repo(join(outer, name)); for (const f of ["code.txt", "specs/s.md", ".claude/c.md"]) { mkdirSync(dirname(join(s, f)), { recursive: true }); writeFileSync(join(s, f), "one\n"); } g(s, "add", "-A"); g(s, "commit", "-qm", "files"); return s; };
      const deep = lib("lib deep"); const mid = lib("lib mid"); addSub(mid, deep, "in side/deep");
      const t = tree("with submodules"); addSub(t, mid, "vendor/my lib"); addSub(t, deep, "plain");
      g(t, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init", "--recursive");
      const my = join(t, "vendor", "my lib"); const inner = join(my, "in side", "deep");
      // the content of a folder hashed from nothing, `pins` (path → tree) in place of its submodules' commits
      const plain = (at, pins = {}, out = []) => { const idx = join(outer, "plain-idx"); rmSync(idx, { force: true }); const x = (...a) => spawnSync("git", ["-C", at, ...a], { env: { ...env, GIT_INDEX_FILE: idx }, encoding: "utf8" }); x("read-tree", "HEAD"); x("add", "-A"); for (const [p, id] of Object.entries(pins)) x("update-index", "--cacheinfo", `160000,${id},${p}`); if (out.length) x("rm", "-rq", "--cached", "--ignore-unmatch", ...out); return x("write-tree").stdout.trim(); };
      const top = (pins) => plain(t, pins, [".claude", "specs"]);
      const same = (what, want, at = t) => { const a = L.treeDigest(at); const b = pyDigest(at); check(`digest, ${what}`, a === want && b === want && /^[0-9a-f]{40}$/.test(want), `js ${a} py ${b} want ${want}`); return a; };
      const clean = same("submodules checked out and clean: their commits, as a commit of everything records", top());
      check("…the digest of HEAD", existsSync(join(inner, "code.txt")) && clean === L.treeDigest(t, { rev: "HEAD" }), clean);
      const index = () => ["vendor/my lib", "vendor/my lib/in side/deep"].map((p) => readFileSync(join(L.git(["rev-parse", "--absolute-git-dir"], { cwd: join(t, p) }).stdout, "index")).toString("hex")).join();
      const seen = new Set([clean]);
      const moved = (what, pins) => { const d = same(what, top(pins)); check("…another digest", !seen.has(d), d); seen.add(d); };
      writeFileSync(join(my, "code.txt"), "two\n"); moved("a file edited in a submodule", { "vendor/my lib": plain(my) });
      check("…hidden: false is what a commit of everything records", L.treeDigest(t, { hidden: false }) === clean);
      check("…treeChanges and submoduleEdits name the submodule", [L.treeChanges(t, clean, L.treeDigest(t)), L.submoduleEdits(t, clean, L.treeDigest(t))].every((x) => x.join() === "vendor/my lib"));
      g(t, "config", "submodule.vendor/my lib.ignore", "all");
      check("…also one whose changes git is told to ignore", L.treeChanges(t, clean, L.treeDigest(t)).join() === "vendor/my lib" && !seen.has(null) && L.treeDigest(t) === pyDigest(t) && L.treeDigest(t) !== clean);
      g(t, "config", "--unset", "submodule.vendor/my lib.ignore");
      writeFileSync(join(my, "code.txt"), "one\n"); same("…put back: the digest it had", clean);
      writeFileSync(join(my, "new é.txt"), "new\n"); moved("an untracked file in a submodule", { "vendor/my lib": plain(my) });
      rmSync(join(my, "new é.txt")); writeFileSync(join(my, "ran-x.txt"), "x\n"); same("a file the submodule's .gitignore ignores is no change", clean);
      writeFileSync(join(my, "specs", "s.md"), "two\n"); moved("specs/ and .claude/ of a submodule are its content", { "vendor/my lib": plain(my) }); writeFileSync(join(my, "specs", "s.md"), "one\n");
      writeFileSync(join(inner, "code.txt"), "two\n"); moved("a file edited in a submodule of a submodule", { "vendor/my lib": plain(my, { "in side/deep": plain(inner) }) });
      { const was = index(); L.treeDigest(t); pyDigest(t); check("…the indexes of the submodules are untouched", index() === was); }
      { const b = L.treeDigest(t); process.env.GIT_DIR = join(t, ".git"); const a = L.treeDigest(t); delete process.env.GIT_DIR; check("…the same from a git hook (GIT_DIR set)", a === b, `${a} ${b}`); }
      writeFileSync(join(inner, "code.txt"), "one\n");
      writeFileSync(join(t, "plain", "code.txt"), "six\n"); g(join(t, "plain"), "add", "code.txt"); moved("a file staged in a submodule", { plain: plain(join(t, "plain")) });
      g(join(t, "plain"), "commit", "-qm", "six"); moved("committed there: that commit", {});
      g(join(t, "plain"), "update-index", "--assume-unchanged", "code.txt"); writeFileSync(join(t, "plain", "code.txt"), "ten\n"); moved("an edit git was told not to look at, in a submodule", { plain: plain(join(t, "plain")) });

      const bare = join(outer, "not checked out"); g(outer, "clone", "-q", t, bare);
      same("submodules not checked out: their commits", plain(bare, {}, [".claude", "specs"]), bare);
      check("…the digest of HEAD", !existsSync(join(bare, "plain", "code.txt")) && L.treeDigest(bare) === L.treeDigest(bare, { rev: "HEAD" }));

      const own = lib("holds a repo"); const inn = repo(join(own, "a repo")); const at = plain(own, {}, [".claude", "specs"]);
      same("a repository nobody recorded, clean: its commit", at, own);
      writeFileSync(join(inn, "f.txt"), "two\n"); same("…edited: its content", plain(own, { "a repo": plain(inn) }, [".claude", "specs"]), own);

      const refuse = () => { const gd = g(my, "rev-parse", "--absolute-git-dir").stdout.trim(); g(my, "config", "filter.bad.clean", "false"); g(my, "config", "filter.bad.required", "true"); mkdirSync(join(gd, "info"), { recursive: true }); writeFileSync(join(gd, "info", "attributes"), "bad.txt filter=bad\n"); writeFileSync(join(my, "bad.txt"), "x\n"); };
      for (const [what, breakIt, mend = () => {}] of [["with a file git cannot add", refuse, () => rmSync(join(my, "bad.txt"))], ["whose git folder is gone", () => { rmSync(join(t, "plain", ".git")); writeFileSync(join(t, "plain", ".git"), "gitdir: ../nowhere\n"); }], ["with an empty .git folder", () => { rmSync(join(t, "plain", ".git")); mkdirSync(join(t, "plain", ".git")); }]]) {
        breakIt(); check(`digest, a submodule ${what}: none`, L.treeDigest(t) === null && pyDigest(t) === "None", `js ${L.treeDigest(t)} py ${pyDigest(t)}`); mend();
      }
    }
    {
      // the whole way: the stamp, an edit in the submodule, the gate
      const s = repo(join(outer, "lib gated")); const t = tree("gated submodule");
      g(t, "-c", "protocol.file.allow=always", "submodule", "add", "-q", s.split("\\").join("/"), "my lib");
      writeFileSync(join(t, ".claude", "pipeline.json"), '{"pipeline":"cohorte"}');
      writeFileSync(join(t, ".claude", "gate-config.json"), JSON.stringify({ default_branch: "main", preflight: { enabled: true, agents: ["cohorte-review"], max_age_minutes: 30 } }));
      writeFileSync(join(t, "my lib", "f.txt"), "wip\n");
      r = pf(t, [R, "node ok.js"]);
      check("a submodule with uncommitted work is stamped ⇒ a dispatch passes", r.status === 0 && gate(t, t).decision === "allow", `${r.status} ${r.stderr} ${gate(t, t).reason}`);
      writeFileSync(join(t, "my lib", "f.txt"), "wip 2\n"); v = gate(t, t);
      check("…edited again after the stamp ⇒ ask, code changed", v.decision === "ask" && /code changed/.test(v.reason), v.reason);
      writeFileSync(join(t, "write-sub.js"), "require('fs').writeFileSync('my lib/out.txt', String(process.hrtime.bigint()));\n");
      unstamp(t); r = pf(t, [R, "node write-sub.js"]);
      check("a check that writes in a submodule ⇒ not stamped, the submodule named", r.status === 2 && stampOf(t) === null && /: my lib\n/.test(r.stderr), `${r.status} ${r.stderr}`);
    }
  } else console.log("  - the gate.py cases skipped (no python on PATH)");

  // ── files that change while the checks run ───────────────────────────────────────────────────────────────────
  {
    const d = repo(join(outer, "moving"));
    writeFileSync(join(d, "a é.js"), "let a=1\n"); g(d, "add", "-A"); g(d, "commit", "-qm", "a");
    writeFileSync(join(d, "format.js"), "const fs = require('fs'); fs.writeFileSync('a é.js', fs.readFileSync('a é.js', 'utf8').replace('a=1', 'a = 1'));\n");
    writeFileSync(join(d, "always.js"), "require('fs').writeFileSync('junit.xml', String(process.hrtime.bigint()));\n");
    r = pf(d, [R, "node ok.js", "node format.js"]);
    check("a check that writes a file of the checkout ⇒ exit 2, the file named, what to do, no stamp",
      r.status === 2 && stampOf(d) === null && r.stdout === "" && /^preflight: files changed while the checks ran — no stamp: .*: a é\.js\n/.test(r.stderr) && /Run the preflight again/.test(r.stderr) && read(join(d, R)).endsWith(r.stderr), `${r.status} ${r.stdout} ${r.stderr}`);
    r = pf(d, [R, "node ok.js", "node format.js"]);
    check("…run once more, it has nothing left to change: green and stamped", r.status === 0 && stampOf(d).trim().split(" ")[2] === L.treeDigest(d), `${r.status} ${r.stderr}`);
    unstamp(d);
    for (const n of [1, 2]) { r = pf(d, [R, "node always.js"]); check(`one that writes on every run (${n}): not stamped, .gitignore and the check-only form named`, r.status === 2 && stampOf(d) === null && /junit\.xml\n/.test(r.stderr) && /only checks/.test(r.stderr) && /\.gitignore/.test(r.stderr), `${r.status} ${r.stderr}`); }
    writeFileSync(join(d, ".gitignore"), "junit.xml\n");
    check("…ignored, it is no part of the tree: stamped", pf(d, [R, "node always.js"]).status === 0 && stampOf(d) !== null);
    unstamp(d);
    r = pf(d, ["r.txt", "node ok.js"]);
    check("the report itself, wherever it is, is no change", r.status === 0 && stampOf(d).trim().split(" ")[2] === L.treeDigest(d), `${r.status} ${r.stderr}`);
    r = pf(d, [R, "node fail3.js", "node format.js"]);
    check("a red check is still exit 1", r.status === 1, `${r.status}`);
  }

  // ── in process: main(argv, io) resolves to the exit code ─────────────────────────────────────────────────────
  const { main: run } = require("./preflight.cjs");
  const io = (cwd, now) => { const o = { cwd, env, text: "", errText: "", now: () => now }; o.out = (s) => { o.text += s; }; o.err = (s) => { o.errText += String(s); }; return o; };
  const a = io(main, 1_800_000_000_999);
  unstamp(main);
  const code = await run([R, "node ok.js"], a);
  check("main() is callable in process: the exit code, the output through io, the clock injectable",
    code === 0 && a.text === `PREFLIGHT PASS (1 checks green) — full log: ${R}\n` && a.errText === "" && (stampOf(main) || "").startsWith("1800000000 "), `${code} ${a.text} ${a.errText} ${stampOf(main)}`);
  const b = io(main, 0);
  check("…a red run resolves to 1, a usage error to 2", await run([R, "node fail3.js"], b) === 1 && /^PREFLIGHT FAIL — node fail3\.js\n/.test(b.errText) && await run([], io(main, 0)) === 2);

  // ── what bash reads its own way never runs nearly the same ──────────────────────────────────────────────────
  mkdirSync(join(main, "src", "a"), { recursive: true }); mkdirSync(join(main, "src", "b"));
  writeFileSync(join(main, "src", "a", "m.txt"), "trailing \n"); g(main, "add", "-N", "src");
  for (const [cmd, extra] of [["git diff --check -- src/{a,b}", {}], ["git diff --check -- $PATHS", { PATHS: "src/a src/b" }]]) {
    unstamp(main);
    if (!WIN) { r = pf(main, [R, cmd], extra); check(`\`${cmd}\`: red, the fault in src/a is found as bash finds it`, r.status === 1 && stampOf(main) === null && /src\/a\/m\.txt/.test(r.stderr), `${r.status} ${r.stderr}`); }
    r = pf(main, [R, cmd], { ...extra, ...noBash });
    check(`\`${cmd}\`: without bash it is refused (exit 2), with the line to write, and not stamped`, r.status === 2 && stampOf(main) === null && /write instead: git diff --check -- /.test(r.stderr), `${r.status} ${r.stderr}`);
  }
  unstamp(main); mkdirSync(join(main, "a")); // read as the folder the shell was started in, it would check this clean one
  r = pf(main, [R, "cd src && git -C \"$PWD/a\" diff --check ."], { PWD: main });
  check("`$PWD` after a `cd` is the folder entered: the check is red, as under bash", r.status === 1 && stampOf(main) === null, `${r.status} ${r.stderr}`);
  g(main, "reset", "-q"); for (const x of ["src", "a"]) rmSync(join(main, x), { recursive: true });
  {
    // the report is truncated whatever it is: only in this checkout or the temp folder
    const away = join(parse(main).root, "cohorte-no-such-folder", "r.txt");
    r = pf(main, [away, "node ok.js"]);
    check("a report outside the checkout ⇒ exit 2, nothing run", r.status === 2 && /outside this checkout/.test(r.stderr) && !existsSync(dirname(away)), `${r.status} ${r.stderr}`);
    const hook = join(main, ".git", "hooks", "pre-commit"); mkdirSync(dirname(hook), { recursive: true }); writeFileSync(hook, "#!/bin/sh\n");
    r = pf(main, [".git/hooks/pre-commit", "node ok.js"]);
    check("…nor in the git folder: a hook is left as it was", r.status === 2 && /git folder/.test(r.stderr) && read(hook) === "#!/bin/sh\n", `${r.status} ${r.stderr}`);
    rmSync(hook);
  }

  // ── a checkout whose gate is older than the Node scripts ─────────────────────────────────────────────────────
  // Such a gate reads preflight.sh and says nothing about `node …/preflight.cjs`, which settings.local.json still allows.
  if (spawnSync("python3", ["-c", "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)"], { env }).status === 0) {
    const old = repo(join(outer, "old gate")); const cfg = join(outer, "claude config"); mkdirSync(cfg);
    const e = { CLAUDE_CONFIG_DIR: cfg };
    const shipped = readFileSync(GATE, "utf8");
    const before = shipped.replace("def interp_pipeline(", "def not_there_yet(").replace("self.interp_pipeline(", "(lambda *a: None)(");
    const gateFile = join(old, ".claude", "hooks", "cohorte-gate.py");
    mkdirSync(dirname(gateFile), { recursive: true }); writeFileSync(gateFile, before);
    writeFileSync(join(old, ".claude", "pipeline.json"), '{"pipeline":"cohorte","core_version":"1.12.0"}');
    writeFileSync(join(old, ".claude", "gate-config.json"), '{"deny":["node touch.js"]}');
    writeFileSync(join(old, ".claude", "profile.json"), '{"commands":{"test":"node ok.js"}}');
    const says = (cmd) => spawnSync("python3", [gateFile, "--check", "--cwd", old, "--", cmd], { cwd: old, env: { ...env, ...e }, encoding: "utf8" }).status;
    check("(the fixture: this gate denies the command in a preflight.sh call, and does not see it in a preflight.cjs call)",
      before !== shipped && says("node touch.js ran-a.txt") === 2 && says("bash /c/cohorte/pipeline/scripts/preflight.sh r.txt 'node touch.js ran-a.txt'") === 2
        && says("node /c/cohorte/pipeline/scripts/preflight.cjs r.txt 'node touch.js ran-a.txt'") === 3);
    r = pf(old, [R, "node ok.js", "node touch.js ran-a.txt"], e);
    check("an older gate: a command it denies ⇒ exit 2, nothing run, no stamp, `cohorte sync` named",
      r.status === 2 && !existsSync(join(old, "ran-a.txt")) && stampOf(old) === null && /preflight: not run — node touch\.js ran-a\.txt\npreflight: {3}deny — /.test(r.stderr)
        && /cohorte sync/.test(r.stderr) && read(join(old, R)) === r.stderr, `${r.status} ${r.stderr}`);
    r = pf(old, [R, "node lines.js"], e);
    check("…one it does not know either: nobody can answer here", r.status === 2 && /not run — node lines\.js/.test(r.stderr), `${r.status} ${r.stderr}`);
    r = pf(old, [R, "node ok.js", ": cohorte-security-scans"], e);
    check("…the profile's own commands run as before", r.status === 0 && stampOf(old) !== null, `${r.status} ${r.stderr}`);
    // the session may be in the main checkout (its gate judged the call), the command in a worktree that is up to date
    g(old, "add", "-A", "-f", ".claude"); g(old, "commit", "-qm", "gate");
    const wt = join(outer, "wt new gate"); g(old, "worktree", "add", "-q", wt, "-b", "feat");
    writeFileSync(join(wt, ".claude", "hooks", "cohorte-gate.py"), shipped);
    r = pf(wt, [R, "node touch.js ran-a.txt"], e);
    check("…also from a worktree whose own gate is new", r.status === 2 && !existsSync(join(wt, "ran-a.txt")), `${r.status} ${r.stderr}`);
    writeFileSync(gateFile, shipped);
    r = pf(old, [R, "node touch.js ran-a.txt"], e);
    check("the gate of this version reads the call itself: it is not asked twice", r.status === 0 && existsSync(join(old, "ran-a.txt")), `${r.status} ${r.stderr}`);
    // a gate that is there and says nothing is not "no gate"
    rmSync(join(old, "ran-a.txt")); unstamp(old);
    const refused = (what, says) => { r = pf(old, [R, "node touch.js ran-a.txt"], e); check(`${what} ⇒ exit 2, nothing run`, r.status === 2 && !existsSync(join(old, "ran-a.txt")) && stampOf(old) === null && says.test(r.stderr), `${r.status} ${r.stderr}`); };
    writeFileSync(gateFile, ""); refused("an empty gate file (python3 runs it, exit 0, no word)", /the gate did not answer/);
    writeFileSync(gateFile, "print('gate: allowed? no idea')\n"); refused("a gate that exits 0 without `gate: allow`", /not run — node touch\.js/);
    if (!WIN && process.getuid() !== 0) { writeFileSync(gateFile, before); chmodSync(gateFile, 0); refused("a gate file that cannot be read", /gate cannot be read \(.*cohorte-gate\.py: EACCES\)/); }
    rmSync(gateFile); mkdirSync(gateFile); refused("a folder in its place", /gate cannot be read/); rmSync(gateFile, { recursive: true });
    if (!WIN) { symlinkSync(join(outer, "nowhere.py"), gateFile); refused("a link that leads nowhere", /gate cannot be read/); }
    rmSync(gateFile, { force: true });
    check("no gate ⇒ nothing changes", pf(old, [R, "node touch.js ran-a.txt"], e).status === 0 && existsSync(join(old, "ran-a.txt")));
  } else console.log("  - the older-gate cases skipped (python3 >= 3.9 not found)");

  // ── stopped from outside: the check goes with everything it started ──────────────────────────────────────────
  if (!WIN) {
    const pids = join(outer, "pids.txt");
    writeFileSync(join(main, "tree.js"), [
      "const { spawn } = require('child_process');",
      "const kid = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "require('fs').writeFileSync(process.argv[2], process.pid + ' ' + kid.pid);",
      "setInterval(() => {}, 1000);", ""].join("\n"));
    unstamp(main);
    const child = spawn(process.execPath, [PF, R, `node tree.js "${pids}"`], { cwd: main, env, stdio: "ignore" });
    const exited = new Promise((res) => child.once("exit", (c, s) => res({ c, s })));
    const until = async (fn, ms) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await L.sleep(100); } return fn(); };
    const started = await until(() => (read(pids) || "").split(" ").length === 2, 30000);
    const [p1, p2] = (read(pids) || "0 0").split(" ").map(Number);
    child.kill("SIGTERM");
    const end = await Promise.race([exited, L.sleep(30000).then(() => null)]);
    const gone = await until(() => !L.sameProcess(p1) && !L.sameProcess(p2), 10000);
    check("SIGTERM while a check runs: preflight exits 143 and the check's whole tree (its child included) is gone, no stamp",
      started && end && end.c === 143 && gone && stampOf(main) === null, `started ${started} exit ${JSON.stringify(end)} alive ${L.pidAlive(p1)} ${L.pidAlive(p2)}`);
    if (!gone) for (const p of [p1, p2]) { try { process.kill(p, "SIGKILL"); } catch { /* gone */ } }
    rmSync(join(main, "tree.js"));
  } else console.log("  - the SIGTERM case skipped on Windows (the checks share the console and get Ctrl-C themselves)");

} finally {
  rmSync(outer, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

if (failures) { console.error(`\ntest-preflight: ${failures} check(s) failed`); process.exit(1); }
console.log("\ntest-preflight: all checks passed");
