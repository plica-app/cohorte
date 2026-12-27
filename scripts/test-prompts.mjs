#!/usr/bin/env node
// Every command line a prompt gives works as it is in bash AND in PowerShell (5.1 and 7): on Windows without Git Bash,
// PowerShell is the only shell tool Claude Code has.
//
//   node scripts/test-prompts.mjs            the commands found in the prompts, checked
//   node scripts/test-prompts.mjs --list     …printed
//   node scripts/test-prompts.mjs --plain    …without the ones ALLOWED explains (test-gate-powershell puts them to the gate)
//
// Two passes. The first reads: a construct only one of the shells has (`&&`, `$(…)`, `2>/dev/null`, `grep`, `date +%s`, `~/`
// in an argument…) is refused, unless ALLOWED says why it stays. The second runs each one in every PowerShell this
// machine has (Windows runners have both), its program replaced by one that prints its arguments, and compares them
// with what a POSIX shell passes: `x{y}`, `@{u}`, `\"` read fine and arrive different.
//
// To fix a refusal, in this order: the Read/Grep/Glob/Edit/Write tools in place of the shell; one plain
// `node <core>/pipeline/scripts/<name>.cjs …`; a mode added to such a script.

import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);
const { readCommand } = require("./lib/index.cjs");

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

// ── what stays, and why ───────────────────────────────────────────────────────────────────────────────────────
// [file, text of the command, why]. An entry that matches nothing any more fails: take it out.
const ISOLATION = "a project set up earlier has only the .sh: which needs bash: the line is for macOS and Linux";
const NEVER = "named as what never to write";
const PROFILE = "a command of the profile: scripts/lib/proc.cjs reads and runs it, no shell does";
const BOTH = "PowerShell's own form is given beside it";
const ALLOWED = [
  ["core/commands/cohorte-fleet.md", "scripts/new-feature.sh", ISOLATION],
  ["core/commands/cohorte-ship.md", "scripts/remove-feature.sh", ISOLATION],
  ["core/commands/cohorte-fix.md", "python3 - <<EOF", NEVER],
  ["core/commands/cohorte-fix.md", "cat >", NEVER],
  ["core/commands/cohorte-fix.md", "sed -i", NEVER],
  ["core/commands/cohorte-ship.md", "rm -rf", NEVER],
  ["core/agents/cohorte-release.md", "sed -i", NEVER],
  ["core/agents/implementer.template.md", "cat <<EOF > f", NEVER],
  ["core/agents/implementer.template.md", "python3 - <<EOF", NEVER],
  ["core/agents/implementer.template.md", "sed -i", NEVER],
  ["core/templates/steps/setup/01-detect-stack.md", "command -v", BOTH],
  ["core/templates/steps/setup/02-interview-gaps.md", "$( )", NEVER],
  ["core/templates/steps/setup/04-write-render.md", "command -v serena", "the launcher's POSIX form, for macOS and Linux; Windows has the bare one, said beside it"],
  ["core/templates/steps/setup/04-write-render.md", "npx -y @plica/cohorte@<core_version> install &&", "a step of the generated GitHub workflow, run by a Linux runner"],
  ["profile/SCHEMA.md", "tail -40", "the title of a rule: the script adds it, which runs the pipe itself"],
  ["profile/schema/preflight.md", "bash -o pipefail -c", "the reference the scripts' reader is compared with"],
  ["profile/schema/preflight.md", "$( )", NEVER],
  ["profile/schema/preflight.md", "curl -sf", PROFILE],
  ["profile/schema/preflight.md", "node \"$CORE/x.cjs\"", NEVER],
  ["profile/schema/preflight.md", "node \"${CLAUDE_CONFIG_DIR", NEVER],
  ["profile/schema/preflight.md", "secret-scan.cjs", PROFILE],
  ["profile/schema/retrieval.md", "command -v serena", BOTH],
  ["profile/schema/verify.md", "KEY=value node", NEVER],
];

// ── the command lines of the prompts ──────────────────────────────────────────────────────────────────────────
const under = (dir, keep) => readdirSync(join(root, dir), { withFileTypes: true }).flatMap((e) =>
  e.isDirectory() ? under(`${dir}/${e.name}`, keep) : keep(e.name) ? [`${dir}/${e.name}`] : []);
const FILES = [
  ...["core/commands", "core/agents", "core/templates", "profile"].flatMap((d) => under(d, (n) => n.endsWith(".md"))),
  ...under("core/workflows", (n) => n.endsWith(".js")),
  ...under("engine/src", (n) => n.endsWith(".ts") && !n.endsWith(".test.ts")),
];
// A span is a command when it starts with a program and has at least one more word (`awk` alone is a name in a sentence).
const PROGRAM = /^(?:\w+=\S* )?(?:node|npm|npx|pnpm|yarn|bun|git|gh|glab|cohorte|claude|python3?|uv|serena|graphify|grep|rg|sed|awk|cat|ls|head|tail|cut|sort|wc|xargs|find|jq|date|mkdir|rm|rmdir|cp|mv|touch|test|printf|echo|command|which|shasum|sha256sum|curl|sh|bash|chmod|export|scripts\/[\w-]+\.sh|\$\([^)]*\)?)(?=\s+\S)/;
// …after which these are the sentence's words, not arguments: `git status`/`git diff` reads as a list
const isCommand = (s) => PROGRAM.test(s) && !/^(?:test|find|command|cut|sort|date|which|bash|sh|export) (?:command|file|the|a|is|and|or)\b/.test(s);

function commandsOf(rel) {
  // (in a script's own text, `${x}` is a value it fills in, as `<x>` is one the agent does)
  const text = rel.endsWith(".md") ? readFileSync(join(root, rel), "utf8") : readFileSync(join(root, rel), "utf8").replace(/\$\{[^{}`]*\}/g, "<x>");
  const out = [];
  const add = (s) => { const t = s.replace(/\s+/g, " ").trim(); if (isCommand(t)) out.push(t); };
  if (!rel.endsWith(".md")) {
    for (const line of text.split("\n")) {
      if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) continue;
      const escaped = [...line.matchAll(/\\`((?:[^`\\]|\\[^`])+)\\`/g)];
      if (escaped.length) for (const m of escaped) add(m[1]);
      else for (const s of line.matchAll(/'((?:[^'\\]|\\.)*)'/g)) for (const m of s[1].matchAll(/`([^`]+)`/g)) add(m[1].replace(/\\(.)/g, "$1"));
    }
    return out;
  }
  // fenced blocks: a shell's, line by line, or one with no language that starts with a program. The rest is prose.
  const prose = text.replace(/^---\n[\s\S]*?\n---\n/, "").replace(/^[ \t>]*```(\w*)[^\n]*\n([\s\S]*?)^[ \t>]*```[ \t]*$/gm, (_, lang, body) => {
    if (!lang || /^(?:sh|bash|shell)$/.test(lang)) {
      const lines = body.split("\n").map((l) => l.replace(/\s+#\s.*$/, ""));
      if (lang) lines.forEach(add); else if (isCommand((lines[0] || "").trim())) add(lines.join(" "));
    }
    return "\n\n";
  });
  // a span may wrap, never across a paragraph, an item or a table row
  for (const para of prose.replace(/^[ \t]*>[ \t]?/gm, "").split(/\n\s*\n|\n(?=\s*(?:[-*]|\d+\w?\.)\s)|\n(?=\|)/)) {
    for (const m of para.matchAll(/(`+)([\s\S]*?[^`])\1(?!`)/g)) add(m[2].replace(/\\\|/g, "|"));
  }
  return out;
}

const found = FILES.flatMap((file) => commandsOf(file).map((cmd) => ({ file, cmd })));
if (process.argv.includes("--list")) { for (const { file, cmd } of found) console.log(`${file}: ${cmd}`); process.exit(0); }

// ── 1. constructs one of the shells does not have ─────────────────────────────────────────────────────────────
// Quoted text is an argument: only `$…`, backticks and `\"` between double quotes are read by a shell.
const unquoted = (s) => s.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "Q");
const RULES = [
  [/&&|\|\|/, "`&&` / `||`: PowerShell 5.1 has neither — two commands", unquoted],
  [/(?:^|\s)\|(?:\s|$)|;(?:\s|$)/, "a pipe or `;`: a compound call waits on a permission", unquoted],
  [/(?:^|\s)\d?(?:>|<)/, "a redirect: the Write tool, or a script's `--out`", (s) => unquoted(s).replace(/<[^<>]*>/g, "P")],
  [/\$\(|\$\{/, "`$(…)` / `${…}`: say what to write there instead", (s) => s.replace(/'[^']*'/g, "Q")],
  [/\$(?!ARGUMENTS\b)[A-Za-z_]/, "a variable: Claude Code refuses one in a PowerShell argument, whatever the rules", (s) => s.replace(/'[^']*'/g, "Q")],
  [/^\w+=/, "`KEY=value program`: PowerShell has no such prefix", (s) => s],
  [/(?:^|[\s"])~\//, "`~/` in an argument: PowerShell 5.1 hands it over as it is — `<core>`, `<config>`…", (s) => s],
  [/\\"/, "`\\\"`: PowerShell escapes no quote that way — single quotes outside, or no inner quotes", (s) => s],
  [/'[^']*"[^']*'/, "a double quote inside single quotes: PowerShell 5.1 takes it out of a program's argument", (s) => s.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (q) => (q[0] === "'" ? q : "Q"))],
  [/\\(?:\s|$)/, "a `\\` line continuation: one line", (s) => s],
  [/^(?:grep|sed|awk|head|tail|cut|sort|wc|xargs|find|jq|date|mkdir|rm|rmdir|cp|mv|touch|test|printf|echo|command|which|shasum|sha256sum|sh|bash|chmod|export|curl)\s/, "a program or a builtin Windows does not have (or an alias that takes other options)", (s) => s],
  [/^scripts\/[\w-]+\.sh/, "a .sh script", (s) => s],
];
const plain = process.argv.includes("--plain");
if (!plain) console.log("prompts — every command line, readable by both shells");
const used = new Set();
const clean = [];
for (const { file, cmd } of found) {
  const hits = RULES.filter(([re, , view]) => re.test(view(cmd))).map(([, why]) => why);
  if (!hits.length) { clean.push({ file, cmd }); continue; }
  const ok = ALLOWED.findIndex(([f, t]) => file === f && cmd.includes(t));
  if (ok >= 0) { used.add(ok); continue; }
  check(`${file}: \`${cmd.slice(0, 140)}\``, false, hits.join(" · "));
}
if (plain) { for (const { file, cmd } of clean) console.log(`${file}: ${cmd}`); process.exit(failures ? 1 : 0); }
check(`${found.length} command lines in ${new Set(found.map((x) => x.file)).size} files, ${found.length - clean.length} of them allowed with a reason`, found.length > 100);
ALLOWED.forEach(([f, t], i) => { if (!used.has(i)) check(`ALLOWED: ${f} · ${t}`, false, "matches nothing any more — take it out"); });
// The same asked in words: a sentence that sends the agent to one shell's tool.
for (const file of FILES.filter((f) => f.startsWith("core/"))) {
  const text = readFileSync(join(root, file), "utf8");
  for (const [re, what] of [[/\bone Bash call\b|\beach Bash call\b|\bevery Bash call\b|\bper Bash call\b/i, "\"Bash call\" where any shell is meant: \"shell call\""],
    [/\bwith one `?awk`?/i, "an awk pass"], [/\bone `>>`/i, "a `>>` append"], [/Bash heredoc/i, "a heredoc"]]) {
    const m = text.match(re);
    if (m) check(`${file}: "${m[0]}"`, false, what);
  }
}

// ── 2. the arguments a PowerShell passes are the ones a POSIX shell does ───────────────────────────────────────
const shells = ["pwsh", "powershell"].filter((s) => spawnSync(s, ["-NoProfile", "-Command", "exit 0"], { stdio: "ignore", timeout: 120000 }).status === 0);
if (process.env.COHORTE_PWSH) shells.push(process.env.COHORTE_PWSH);
if (!shells.length) console.log("  - no PowerShell on this machine: the arguments are compared on the Windows runners (or COHORTE_PWSH=<path>)");
else {
  // the placeholders become what an agent writes there
  const concrete = (s) => s.replace(/\$ARGUMENTS/g, "feat-1").replace(/<core>/g, "C:/Users/me/.claude/cohorte").replace(/<[^<>]*>/g, "x1").replace(/\[|\]|…/g, "").replace(/\s+/g, " ").trim();
  const lines = [...new Set([...clean.map((x) => concrete(x.cmd)),
    // forms the prompts describe rather than write
    `node p.cjs specs/reports/feat-1.preflight.txt "pnpm -r typecheck" 'pnpm -r test --filter $X' ": cohorte-security-scans" 'npm audit --audit-level=high'`,
    "node s.cjs feat-1 --confirmed verify,dod",
    "node m.cjs metrics feat-1 build backend=ok web=dead \"web app=SHIP:3\"",
    `node "C:/Users/Jane Doe/.claude/cohorte/lib/project.js" sync .`,
  ])].filter((l) => /\s/.test(l));
  const dir = mkdtempSync(join(tmpdir(), "cohorte-prompts-"));
  try {
    const echo = join(dir, "echo.cjs"); const out = join(dir, "out.jsonl"); const ps1 = join(dir, "run.ps1");
    writeFileSync(echo, `require("fs").appendFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)) + "\\n");`);
    const want = lines.map((l) => { const c = readCommand(l); return c.ok ? c.steps[0].pipeline[0].argv.slice(1) : null; });
    lines.forEach((l, i) => { if (!want[i]) check(`\`${l}\` is one plain command`, false); });
    // each on its own: one that does not parse must not take the others with it. (A byte-order mark: 5.1 reads a file
    // without one in the machine's own code page.)
    const each = lines.map((l, i) => `node "${echo}" ${i} ${l.replace(/^\S+\s*/, "")}`.replace(/'/g, "''"));
    writeFileSync(ps1, `\ufeff${each.map((l) => `try { Invoke-Expression '${l}' } catch { [Console]::Error.WriteLine($_) }`).join("\r\n")}\r\nexit 0\r\n`);
    for (const shell of shells) {
      writeFileSync(out, "");
      const r = spawnSync(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1], { encoding: "utf8", timeout: 600000, env: { ...process.env, POWERSHELL_TELEMETRY_OPTOUT: "1" } });
      const got = new Map(readFileSync(out, "utf8").split("\n").filter(Boolean).map((l) => { const [i, ...a] = JSON.parse(l); return [Number(i), a]; }));
      const bad = lines.map((l, i) => [l, want[i], got.get(i)]).filter(([, w, g]) => w && JSON.stringify(w) !== JSON.stringify(g));
      check(`${shell}: ${lines.length} command lines pass the arguments a POSIX shell passes`, !bad.length && r.status === 0,
        bad.length ? bad.slice(0, 10).map(([l, w, g]) => `\n      ${l}\n        want ${JSON.stringify(w)}\n        got  ${JSON.stringify(g)}`).join("") + `\n${String(r.stderr).slice(0, 600)}` : `exit ${r.status} ${String(r.stderr).slice(0, 600)}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

console.log(failures ? `\ntest-prompts: ${failures} failure(s)` : "\ntest-prompts: OK");
process.exit(failures ? 1 : 0);
