#!/usr/bin/env node
// The gate's PowerShell parser (core/hooks/gate/psparse.py) against PowerShell's own, on written and generated texts.
//
// The rule it holds: what the gate reads is what PowerShell reads — the same commands, the same words, the same quotes,
// redirections and blocks. A text the gate refuses costs a question, and one only PowerShell refuses runs nothing; one
// that both read, in two ways, is a hole. Texts are generated from the grammar, one in four with a few characters
// changed. Nothing is run: PowerShell is asked to parse (`Parser::ParseInput`), gate-powershell-shape.ps1.
//
//   node scripts/test-gate-powershell-fuzz.mjs                        the suite: a fixed seed, a few thousand texts
//   node scripts/test-gate-powershell-fuzz.mjs --n 50000 --seed 7     a longer run, another seed
//   PWSH=/path/to/pwsh …                                              another PowerShell (7 or later)
//
// Skipped where there is no `pwsh` (the runners of the CI have one).

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const at = (f) => join(root, "scripts", f);
const arg = (name, d) => { const k = process.argv.indexOf(name); return k === -1 ? d : Number(process.argv[k + 1]); };
const N = arg("--n", 4000), SEED = arg("--seed", 20261227);
const env = { ...process.env, POWERSHELL_TELEMETRY_OPTOUT: "1", POWERSHELL_UPDATECHECK: "Off", PYTHONUTF8: "1" };
const works = (c, a) => { try { const r = spawnSync(c, a, { encoding: "utf8", env }); return r.status === 0 ? r.stdout.trim() || " " : null; } catch { return null; } };

const pwsh = process.env.PWSH || "pwsh";
const version = works(pwsh, ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"]);
if (!version) { console.log("test-gate-powershell-fuzz: skipped (no pwsh to compare with)"); process.exit(0); }
const python = ["python3", "py", "python"].find((c) => works(c, ["--version"]));
if (!python) { console.error("test-gate-powershell-fuzz: no python found on PATH"); process.exit(2); }

// ── the texts ── (mulberry32: the same seed gives the same texts everywhere)
let state = SEED >>> 0;
const rnd = () => { state = (state + 0x6D2B79F5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const chance = (p) => rnd() < p;
const some = (f, max, sep, min = 0) => Array.from({ length: min + Math.floor(rnd() * (max - min + 1)) }, f).join(sep);

const NAMES = ["git", "git.exe", "Set-Content", "sc", "npm", ".\\x.ps1", "./run", "C:\\bin\\git.exe", "echo", "%", "?", "a.b", "a+b", "ls", "g`it", "é", "7z", "a=b"];
const VARS = ["$x", "$_", "$env:PATH", "${a b}", "$script:n", "$null", "$?", "$$", "$x.y", "$x[0]", "$x.y[1].z", "$x::y", "$PSScriptRoot", "$args", "$env:A", "${env:A B}", "$global:x", "$x[-1]", "$x[0,1]", "$x['k']", "$x?.y", "$x.Length", "$true", "$input", "$Host.UI", "$function:f", "$x.'a b'", "$x.(a)"];
const WORDS = ["push", "@p/q", "@p/q@1.2", "@p-q/x.y", "@p", "@1x", "@1x/y", "@?", "@$", "@1", "origin", "main", "+main", "HEAD:main", "a/b", "..\\x", "*.ts", "a,b", "a=b", "--force", "-", "--", "1", "1kb", "0x1F", "1..3", ".5", "a.b.c", "x:y", "@{u}", "a#b", "~", "~/x", "a`,b", "``", "`$x", "%PATH%", "^", "!", "[a]", "[int]", "a[0]", "a{b", "=", "a'b'c", "a\"b\"c", "a$x", "a$(b)", "$x/y", "$x-y", "$a$b", "é", "::", "a::b", "/c", "\\", "//", "a\\", "\\\\srv\\s", "file::$DATA", "a?b", "a:", "a/$x/b", "$x\\y", "$(a)b", "a,", "a|b", "x;y", "a&b", "`\"a`\"", "HKLM:\\x", "1e3", "1l", "0b11", "12abc", "1.2.3", "a--b", "a-", "%", "a=$x", "--a=$x", "--a=\"b c\"", "--a='b'", "key=${x}", "]", "a]b", ".$x", "${x}=b", "` ", "a` b"];
const PARAMS = ["-f", "-Force", "-Path", "-Name:x", "-Name: x", "-a:$x", "-a.b", "--set", "-1", "-x=1", "-f'a'", "-ErrorAction", "–f", "—x", "-a-b", "-_", "-?", "-é", "-a:", "-a:'b c'", "-a:(b)", "-a:$(b)", "-a:@(1)", "-a::b", "-a`b", "-a\\b", "-a/b", "-a,b", "-a$x", "-a[0]", "-a{b}", "-a:1,2", "-a: 'b'", "-Dx=y", "-9a", "-a.\"b\"", "--no-x=$y", "-and", "-f:$true"];
const OPS = ["+", "-", "*", "/", "%", "-f", "-eq", "-ne", "-like", "-match", "-replace", "-split", "-join", "-and", "-or", "-contains", "-in", "-is", "-as", "..", "-ceq", "-bor", "-isplit"];
const TYPES = ["[int]", "[string]", "[string[]]", "[char]", "[IO.File]", "[System.Text.Encoding]", "[regex]", "[scriptblock]"];
const inner = () => some(() => pick(["a", " ", "b c", "$x", "$x.y", "${v}", "$(a b)", "$($x.y)", "`n", "`\"", "`$", "``", "'", "\"\"", "$", "$ ", "#", ";", "|", "\\", "$x:y", "\n", "é", "@", "{", ")", "$(\"q $(1)\")"]), 4, "");
const single = () => `'${some(() => pick(["a", " ", "$x", "''", "\"", "`", "\n", "\\", "#", "’’"]), 3, "")}'`;
const text = () => { const r = rnd(); if (r < 0.42) return `"${inner()}"`; if (r < 0.8) return single(); if (r < 0.87) return `@"\n${inner().replaceAll('""', "")}\n"@`; if (r < 0.94) return `@'\n${pick(["a", "'x'", "$x", "\"@", " '@"])}\n'@`; return pick(["“a b”", "‘a’", "“a $x\"", "'a’"]); };
let depth = 0;
const deep = (f, or) => { if (depth > 4) return or(); depth++; const t = f(); depth--; return t; };
const expr = () => deep(() => {
  const r = rnd();
  if (r < 0.22) return pick(VARS);
  if (r < 0.40) return text();
  if (r < 0.50) return pick(["1", "2.5", "0xff", "1kb", "-1", "1e3"]);
  if (r < 0.62) return `${expr()} ${pick(OPS)} ${expr()}`;
  if (r < 0.68) return `(${chance(0.5) ? statement() : expr()})`;
  if (r < 0.72) return `$(${block()})`;
  if (r < 0.77) return `@(${some(expr, 3, ", ")})`;
  if (r < 0.81) return `@{${some(() => `${pick(["a", "'b c'", "$k", "Path"])} = ${expr()}`, 3, pick(["; ", "\n"]))}}`;
  if (r < 0.85) return `{ ${block()} }`;
  if (r < 0.89) return `${pick(TYPES)}${pick(["", " "])}${pick(["'a'", "$x", "1", "(1)"])}`;
  if (r < 0.93) return `${pick(TYPES)}::${pick(["Create", "Empty", "WriteAllText"])}${chance(0.7) ? `(${some(expr, 2, ", ")})` : ""}`;
  if (r < 0.97) return `${pick(["$x", "'a'", "(a)", "\"b\""])}.${pick(["Replace", "Trim", "$m", "'q'"])}(${some(expr, 2, ",")})`;
  return `${pick(["!", "-not ", "-", "+", "-split ", "-join "])}${expr()}`;
}, () => pick(["$x", "1", "'a'"]));
const word = () => {
  const r = rnd();
  if (r < 0.40) return pick(WORDS);
  if (r < 0.60) return pick(PARAMS);
  if (r < 0.72) return text();
  if (r < 0.80) return pick(VARS);
  if (r < 0.86) return deep(() => pick([() => `(${statement()})`, () => `$(${block()})`, () => `@(${expr()})`, () => `{ ${block()} }`])(), () => "b");
  if (r < 0.90) return pick(["@x", "@args", "@x.y"]);
  if (r < 0.95) return pick(["> f", ">> f", "2>&1", "2>$null", "*> x", "3>&1", ">f", "2> 'a b'", "> -a.b"]);
  return deep(() => `${word()}${pick(["", ",", ", "])}${word()}`, () => "c");
};
const command = () => `${chance(0.2) ? pick(["& ", ". ", "&"]) : ""}${chance(0.85) ? pick(NAMES) : pick([() => text(), () => "$x", () => `(${expr()})`, () => `{ ${pick(NAMES)} }`])()}${some(() => (chance(0.06) ? " `\n  " : pick([" ", " ", " ", "  ", "\t"])) + word(), 5, "")}${chance(0.03) ? ` --% ${pick(["-f \"a b\" | x", "%PATH% & y", "'a", "“a | b"])}` : ""}`;
const pipeline = () => `${chance(0.25) ? expr() : command()}${some(() => `${pick([" | ", "|", " |\n", "\n| "])}${command()}`, chance(0.3) ? 2 : 0, "")}`;
const statement = () => deep(() => {
  const r = rnd();
  if (r < 0.55) return pipeline();
  if (r < 0.63) return `${pipeline()}${pick([" && ", " || ", "&&", " &&\n"])}${pipeline()}`;
  if (r < 0.75) return `${pick(["$x", "$env:PATH", "[int]$x", "$a, $b", "$x.y", "$x[1]"])} ${pick(["=", "=", "+=", "??="])} ${chance(0.5) ? expr() : statement()}`;
  if (r < 0.80) return `if (${pipeline()}) { ${block()} }${chance(0.4) ? ` elseif (${expr()}) { ${block()} }` : ""}${chance(0.5) ? ` else { ${block()} }` : ""}`;
  if (r < 0.84) return `foreach ($i in ${expr()}) { ${block()} }`;
  if (r < 0.86) return `for ($i = 0; $i -lt 3; $i++) { ${block()} }`;
  if (r < 0.88) return pick([() => `while (${expr()}) { ${block()} }`, () => `do { ${block()} } ${pick(["while", "until"])} (${expr()})`])();
  if (r < 0.90) return `switch (${expr()}) { ${pick(["a", "'b'", "1", "{ $_ }"])} { ${block()} } default { ${block()} } }`;
  if (r < 0.93) return `try { ${block()} } ${pick(["catch", "finally", "catch [IO.IOException]"])} { ${block()} }`;
  if (r < 0.935) return pick([() => `:lbl ${pick(["foreach ($i in 1) { continue lbl }", "while ($x) { break lbl }"])}`, () => `trap { ${block()} }`, () => `filter f { ${block()} }`, () => `$x${pick(["++", "--"])}`, () => `1..3|%{${block()}}`, () => `ls|?{$_.a -eq 1}|%{ ${command()} }`, () => `(${command()}).${pick(["Count", "Trim()", "a.b"])}`])();
  if (r < 0.96) return `function ${pick(["f", "Get-X", "git"])}${pick(["", " ", "($a, $b = 1) "])}{ ${chance(0.3) ? "param($p) " : ""}${block()} }`;
  if (r < 0.98) return `${pick(["return", "exit", "throw"])} ${expr()}`;
  return `${command()} &`;
}, () => "a b");
const block = () => (chance(0.03) ? pick(["param($a, [int]$b = 2) ", "begin { a } process { b } end { c }", "process { a $_ }", "param([Parameter(Mandatory)][string]$p) "]) : "") + some(statement, 2, pick(["; ", "\n", " ; ", ";", "\n\n", "\n# c\n"]), chance(0.9) ? 1 : 0) + (chance(0.05) ? pick([" # c\n", " <# c #>", " <# c\nd #> ", " #\n"]) : "");
const NOISE = [..."`'\"$@(){}[]<>|&;,.:-–=#%!?*+\\/ \n01aé“’", "$(", "@(", "@{", "--%", "<#", "#>", "2>&1", "\r\n", "\u00a0"];
const spoil = (t) => { for (let k = 1 + Math.floor(rnd() * 2); k--;) { const i = Math.floor(rnd() * (t.length + 1)); t = pick([() => t.slice(0, i) + pick(NOISE) + t.slice(i), () => t.slice(0, i) + t.slice(i + 1), () => t.slice(0, i) + pick(NOISE) + t.slice(i + 1)])(); } return t; };

const lines = (f) => readFileSync(at(f), "utf8").split(/\r?\n/).filter((l) => l && !l.startsWith("# ") && !l.startsWith("## "));
const written = lines("gate-powershell-texts.txt").map((l) => l.replace(/\\u([0-9a-f]{4})|\\r\\n|\\n/g, (m, h) => (h ? String.fromCharCode(parseInt(h, 16)) : m === "\\n" ? "\n" : "\r\n")));
const judged = lines("gate-powershell-cases.txt").map((l) => l.slice(l.indexOf("|") + 1).replaceAll("␍", "\r").replaceAll("⏎", "\n"));
const made = Array.from({ length: N }, () => { depth = 0; const t = some(statement, 2, pick(["; ", "\n"]), 1); const u = chance(0.25) ? spoil(t) : t; return chance(0.1) ? u.replaceAll("\n", "\r\n") : u; });

// ── both readings ──
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "gate-ps-fuzz-")));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const texts = [...written, ...judged, ...made];
writeFileSync(join(tmp, "in.json"), JSON.stringify(texts));
const go = (what, c, a) => { const r = spawnSync(c, a, { cwd: tmp, env, encoding: "utf8", maxBuffer: 1 << 28, timeout: 900000 }); if (r.status !== 0) { console.error(`test-gate-powershell-fuzz: ${what} failed (${r.status ?? r.error})\n${(r.stderr || r.stdout || "").slice(0, 3000)}`); process.exit(1); } return readFileSync(a.at(-1), "utf8").split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l)); };
const real = go("PowerShell", pwsh, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", at("gate-powershell-shape.ps1"), "-In", join(tmp, "in.json"), "-Out", join(tmp, "real")]);
const mine = go("the gate's parser", python, [at("gate-powershell-shape.py"), join(root, "core", "hooks", "gate.py"), join(tmp, "in.json"), join(tmp, "mine")]);
if (real.length !== texts.length || mine.length !== texts.length) { console.error(`test-gate-powershell-fuzz: ${texts.length} texts, ${real.length} and ${mine.length} answers`); process.exit(1); }

// PowerShell gives, after the parts of an expandable text, the text itself: `X(…)"…"`. The gate does not keep it.
function plain(t) {
  let out = "", i = 0; const open = [];
  const end = (k) => { k++; while (t[k] !== '"') k += t[k] === "\\" ? 2 : 1; return k + 1; };
  while (i < t.length) {
    const c = t[i];
    if (c === '"') { const j = end(i); out += t.slice(i, j); i = j; continue; }
    if (c === "(" || c === "{") open.push(c === "(" && t[i - 1] === "X");
    out += c; i++;
    if ((c === ")" || c === "}") && open.pop() && t[i] === '"') i = end(i);
  }
  return out;
}
const count = { same: 0, refused: 0, neither: 0, "only the gate": 0, different: 0 }; const shown = [];
texts.forEach((t, k) => {
  const r = real[k], m = mine[k];
  if (r.e) { count[m.e ? "neither" : "only the gate"]++; return; }
  if (m.e) { count.refused++; if (process.argv.includes("--refused")) console.log(`refused ${JSON.stringify(t)} — ${m.m}`); return; }
  if (plain(r.t) === m.t) { count.same++; return; }
  count.different++; shown.push([t, plain(r.t), m.t]);
});
for (const [t, r, m] of shown.sort((a, b) => a[0].length - b[0].length).slice(0, 15)) console.error(`  ✗ ${JSON.stringify(t)}\n      PowerShell ${r.slice(0, 500)}\n      the gate   ${m.slice(0, 500)}`);
console.log(`test-gate-powershell-fuzz: PowerShell ${version}, ${texts.length} texts (seed ${SEED}): ${Object.entries(count).map(([k, n]) => `${n} ${k}`).join(", ")}`);
if (count.same < texts.length / 3) { console.error("  ✗ too few texts read by both: the generator or a reader is broken"); process.exit(1); }
process.exit(count.different ? 1 : 0);
