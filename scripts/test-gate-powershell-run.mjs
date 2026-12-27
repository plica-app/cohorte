#!/usr/bin/env node
// The values the gate finds in PowerShell code, compared with those PowerShell finds. It makes harmless snippets — lists,
// loops, branches, functions, pipes, casts, whose words end up as the arguments of `prog` — runs them in the real
// PowerShell, where `prog` is a stand-in that notes its arguments (gate-powershell-run.ps1), and asks the gate for the same
// (gate-powershell-run.py). Every call that was made must be one the gate read, unless it said it cannot tell the
// arguments of that text: a value is known only when it is known exactly.
//
//   node scripts/test-gate-powershell-run.mjs                 with each PowerShell found (`pwsh`, `powershell`): skips when there is none
//   node scripts/test-gate-powershell-run.mjs --n 20000 --seed 7
//   PWSH=/path/to/pwsh node scripts/test-gate-powershell-run.mjs
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const at = (f) => join(root, "scripts", f);
const arg = (name, d) => { const k = process.argv.indexOf(name); return k === -1 ? d : Number(process.argv[k + 1]); };
const SEED = arg("--seed", 1), N = arg("--n", 4000);
const env = { ...process.env, POWERSHELL_TELEMETRY_OPTOUT: "1", PYTHONDONTWRITEBYTECODE: "1", PYTHONIOENCODING: "utf-8" };
const works = (c, a) => { try { const r = spawnSync(c, a, { encoding: "utf8", env, timeout: 120000 }); return r.status === 0 ? r.stdout.trim() || " " : null; } catch { return null; } };
const python = ["python3", "py", "python"].find((c) => works(c, ["--version"]));
if (!python) { console.error("test-gate-powershell-run: no python found on PATH"); process.exit(2); }
const VERSION = ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.ToString()"];
const shells = (process.env.PWSH ? [process.env.PWSH] : ["pwsh", ...(process.platform === "win32" ? ["powershell"] : [])])
  .map((c) => [c, works(c, VERSION)]).filter(([, v]) => v);
if (!shells.length) { console.log("test-gate-powershell-run: SKIPPED (no PowerShell on PATH; `PWSH=<path>` names one)"); process.exit(0); }

// ── the snippets ── (what every PowerShell from 5.1 on reads)
let state = SEED * 2654435761 >>> 0 || 1;
const rnd = () => { state ^= state << 13; state >>>= 0; state ^= state >>> 17; state ^= state << 5; state >>>= 0; return state / 4294967296; };
const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
const pick = (list) => list[Math.floor(rnd() * list.length)];
const one = (list) => pick(list)();
const WORDS = ["push", "-f", "origin", "main", "feat", "status", "--x", "a b", "Main", "+main", "e1"];
const q = (w) => `'${w}'`;
const w = () => q(pick(WORDS));
const L = (n = int(1, 5)) => Array.from({ length: n }, w).join(",");
const flag = () => pick(["$true", "$false", "1", "0", "$null", "'x'", "($n -eq 2)"]);

const START = [
  () => `$a=@(${L()})`, () => `$a=${L()}`, () => `$a=${w()}`, () => "$a=@()", () => `$m=@(${L()}),@(${L()}); $a=$m[${pick([0, 1, -1])}]`, () => `$m=@(@(${L()}),@(${L()})); $a=$m[${pick([0, 1, -1])}]`,
  () => `$h=@{k=@(${L()}); j='x'}; $a=$h.k`, () => `$h=@{k=@(${L()})}; $a=$h['k']`, () => `$o=[pscustomobject]@{k=@(${L()})}; $a=$o.k`, () => `$a='push -f  origin main' -split ' '`, () => `$a='push,-f,main'.Split(',')`,
  () => `function s1 { ${L()} }; $a=s1`, () => `function s2 { return @(${L()}) }; $a=s2`, () => `function s3 { ${w()}; if (${flag()}) { return ${w()} }; ${w()} }; $a=s3`, () => `$a=@(); ${Array.from({ length: int(1, 4) }, () => `$a+=${w()}`).join("; ")}`,
  () => `$a=foreach($x in ${L()}){$x}`, () => `$a=foreach($x in ${L()}){ $x; ${w()} }`, () => `$a=${L()} | % { $_ }`, () => `$a=if (${flag()}) { ${L()} } else { ${L()} }`, () => `$x,$a=${L(int(2, 5))}`, () => `$a=& { param($p,$r) $r } 'q' @(${L()})`,
  () => `$a=switch(${L()}){ 'main' {'M'} 'push' {'P'} default {$_} }`, () => `$a=@(${L()}); function c1 { $a='zz' }; c1`, () => `$a=@(${L()}); function c2 { $script:a=@(${L()}) }; c2`, () => `$a=${L(1)}; $a+=${w()}`, () => `$a=$null; $a+=${w()}; $a+=${w()}`,
  () => `$a=@(@(${L()}),@(${L()}))`, () => `$a=@(); $a+=,@(${L()}); $a+=,@(${L()})`, () => `$a=1..${int(1, 4)}`, () => `$a=$(${L()})`, () => `$a=try { ${w()}; ${w()} } catch { ${w()} }`, () => `$a=[string]${w()}`, () => `[string[]]$a=${L()}`, () => `[array]$a=${w()}`,
  () => `$b=${L()}; $a=$b,${w()}`, () => `$a=@(${L()};${L()})`, () => `$a=@(if (${flag()}) { ${L()} })`,
];
const CHANGE = [
  () => "$a=$a", () => `$a=$a | select -Skip ${int(0, 3)}`, () => `$a=$a | select -First ${int(0, 3)}`, () => `$a=$a | Select-Object -Last ${int(1, 3)}`, () => "$a=$a | select -Index 0,2", () => "$a=$a | select -Unique", () => `$a=@($a | select -Skip ${int(0, 3)})`,
  () => `$a=$a | select -Skip 1 -First ${int(1, 2)}`, () => `$a=$a | ? { $_ -ne ${w()} }`, () => "$a=$a | Where-Object { $_ -like '-*' }", () => "$a=$a | ? { $_ }", () => "$a=@($a | Sort-Object)", () => '$a=$a | % { "$_" }', () => "$a=$a | % { $_.ToLower() }", () => "$a=$a[1..3]", () => "$a=$a[0..($a.Count-2)]",
  () => "$a=$a[-1..0]", () => `$a=$a[${int(-2, 2)}]`, () => `$a=$a -ne ${w()}`, () => "$a=$a -match 'a'", () => "$a=$a -replace 'main','feat'", () => "$a=$a -replace 'n$','x'", () => "$a=$a -creplace 'h$','-f'", () => "$a=($a -join ' ') -split ' '", () => `$a=$a + ${w()}`, () => `$a=@(${w()}) + $a`, () => "$a=,$a", () => `$a=$a.Where({ $_ -ne ${w()} })`,
  () => "$a=$a.ForEach({ $_ })", () => `$a=switch($a){ ${w()} { 'hit' } default { $_ } }`, () => `$a=switch($a){ ${w()} { 'hit' } ${w()} { 'two'; break } }`, () => `$a=foreach($i in $a){ if ($i -eq ${w()}) { continue }; $i }`, () => `$a=foreach($i in $a){ $i; if ($i -eq ${w()}) { break } }`,
  () => `foreach($i in ${L()}){ $a=$i; if ($i -eq ${w()}) { break } }`, () => "$a=for($i=0;$i -lt $a.Count;$i++){ $a[$i] }", () => `if ($a -contains ${w()}) { $a=@('c')+$a }`, () => "try { $a=$a[1..9]; throw 'e' } catch { }", () => "$a | Tee-Object -Variable t2 | Out-Null; $a=$t2",
  () => "$n=$a | Sort-Object -Descending; $a=$n", () => "function g1 { process { $_ } }; $a=$a | g1", () => "function g2 { param([Parameter(ValueFromPipeline)]$p) process { $p } }; $a=$a | g2", () => `filter g3 { if ($_ -ne ${w()}) { $_ } }; $a=$a | g3`, () => "function g4 { param([Parameter(ValueFromPipeline)]$p) $p }; $a=$a | g4",
  () => "function g5 { begin { $l=@() } process { $l+=$_ } end { $l } }; $a=$a | g5", () => "function g6 { end { 'end' } process { $_ } begin { 'begin' } }; $a=$a | g6", () => "$a=$a | % -Begin { 'b' } -Process { $_ } -End { 'e' }", () => "$a=$a | % { 'b' } { $_ } { 'e' }", () => "$a=[string[]]$a", () => "$a=[string]$a", () => "$b=$a; $b[0]='B'",
  () => `$i=0; while($i -lt ${int(1, 4)}){ $a=@(${w()})+$a; $i++ }`, () => `$r=$a; $a=@(); while($r){ $h,$r=$r; $a+=$h }`, () => `$k=0; do { $n=$a; $a=${w()}; $k++ } while($a -eq $n -and $k -lt 3)`, () => `$n=${w()}; 1..${int(1, 3)} | % { $a+=$n; $n=${w()} }`, () => "$a=@($a)", () => "$a=$($a)", () => "$a=($a)", () => "$a=& { $a }",
  () => `$a=@($a)+@(${L()})`, () => "$h=@{a=$a}; $a=$h.a", () => `$h=@{}; $h.k=$a; $h.k+=${w()}; $a=$h.k`, () => `$h=@{}; foreach($i in $a){ $h[$i]=$i }; $a=$h['main']`, () => `$a=$a; & { $a=${w()} }`, () => `. { $a=${w()} }`, () => `$b=${w()}; $a=if($b -eq 'main'){$b}else{$a}`, () => `$null=$a; $a=$a,${w()}`,
  () => "$a=$a | Out-String -Stream", () => "$a=$a | Write-Output", () => "$a=Write-Output $a", () => "$a=$a | Get-Random", () => "$a=$a | group | % { $_.Name }", () => "$k=$a.Count; $a=@($a)[$k-1]", () => "$a=@($a)[0,-1]", () => "$a=\"$a\"", () => "$a=@($a) -join '/'", () => "[array]::Reverse($a)",
  () => `1..2 | % { if ($_ -eq 1) { return }; $a=${w()} }`, () => `foreach($i in 1,2){ 1 | % { break }; $a=${w()} }`, () => `1..2 | % { return; $a=${w()} }`,
  () => `foreach($i in 1,2){ 1 | % { if ($i -eq 2) { continue } }; $a=${w()} }`, () => `$h=@{k=$a},@{k='o'}; $h[0].k=${w()}; $a=$h[0].k`, () => `$h=@{k=$a},@{k='o'}; $h | % { $_.k=${w()} }; $a=$h[1].k`,
  () => `$a=$a | % { if ($_ -eq ${w()}) { return }; $_ }`, () => `$a=$a | % { $_; return; 'no' }`, () => "$a=@($a | % { ,$_ })", () => "$a=$a | % { $_,'z' }", () => "$a=$a | % { ,($_,'z') }",
];
const USE = [
  () => "prog $a", () => "prog @a", () => "& prog $a", () => "prog x $a y", () => 'prog "$a"', () => 'prog "x$a"', () => "foreach($x in $a){ prog $x }", () => "foreach($x in $a){ prog @x }", () => "$a | % { prog $_ }", () => "$a | ForEach-Object { prog do $_ }", () => "prog $a[0] $a[1]", () => "prog ($a -join ',')",
  () => "$c=@('prog')+$a; & $c[0] $c[1..9]", () => "$c=@('prog')+$a; & $c[0] @($c | select -Skip 1)", () => "function d1 { prog @args }; d1 @a", () => "function d2 { prog $args }; d2 $a", () => "function d2b { prog @args }; d2b $a", () => "function d3($p) { prog $p }; d3 $a", () => "function d4($p,$q) { prog $q $p }; d4 @a",
  () => "function d5 { param([string[]]$p) prog @p }; d5 $a", () => "function d6 { param([Parameter(ValueFromRemainingArguments)]$p) prog @p }; d6 @a", () => "& { param($p) prog $p } $a", () => "& { prog $args } @a", () => "$m=@(@('s'),$a); foreach($s in $m){ prog @s }", () => "$m=@{r=$a}; prog $m.r", () => "$m=@($a,@('t','u')); $m | % { prog $_ }",
  () => `switch($a){ ${w()} { prog hit $_ } default { prog no $_ } }`, () => `switch($a){ ${w()} { prog hit $_; break } }`, () => `switch($a){ ${w()} { prog hit $_ } ${w()} { prog hot $_; continue } { $true } { prog all $_ } }`, () => "$s={ prog $a }; & $s", () => "$s={ prog $args[0] }; & $s $a", () => "iex \"prog $a\"", () => 'prog "$($a[0]):$($a[1])"',
  () => "$i=0; while($i -lt $a.Count){ prog $a[$i]; $i++ }", () => "for($i=0;$i -lt $a.Count;$i++){ prog $a[$i] }", () => "$i=0; do { prog $a[$i]; $i++ } until($i -ge 3)", () => "$f,$r=$a; prog $r $f", () => "$f,$r=$a; $f,$r=$r; prog $r $f", () => "$a | & { process { prog $_ } }", () => "$l=@(); foreach($x in $a){ $l+='-m'; $l+=$x }; prog @l",
  () => "1..2 | % { $x=$_; 'u','v' | % { prog $x $_ } ; prog $_ }", () => "function d7 { prog $a; $a='in'; prog $a }; d7; prog $a", () => "$p=@{x='1'}; $p.y=$a; prog $p.y $p.x", () => "prog $a.Count", () => "prog $a.Length", () => "$a.ForEach({ prog $_ })", () => "prog $(if ($a) { $a } else { 'none' })", () => "$x=$a; $a='z'; prog $x $a",
  () => "function d8 { begin{$l=@()} process { $l+=$_ } end { prog @l } }; $a | d8", () => "function d9 { param([Parameter(ValueFromPipeline)]$p) begin{$l=@()} process { $l+=$p } end { prog @l; prog $p } }; $a | d9", () => "& { function script:da { prog da } }; da", () => "prog @types/node $a", () => "prog x @plica/cohorte@latest $a[0]", () => "prog ($a | select -First 1) ($a | select -Last 1)", () => "prog @($a)[0]", () => "prog (,$a)[0]",
];
const made = new Set();
while (made.size < N) {
  const steps = [one(START)];
  for (let k = pick([0, 1, 1, 2, 3]); k > 0; k--) steps.push(one(CHANGE));
  steps.push(one(USE));
  made.add(steps.join("; "));
}

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "gate-ps-run-")));
process.on("exit", () => rmSync(tmp, { recursive: true, force: true }));
const texts = [...made];
writeFileSync(join(tmp, "in.json"), JSON.stringify(texts));
const go = (what, c, a) => { const r = spawnSync(c, a, { cwd: tmp, env, encoding: "utf8", maxBuffer: 1 << 28, timeout: 900000 }); if (r.status !== 0) { console.error(`test-gate-powershell-run: ${what} failed (${r.status ?? r.error})\n${(r.stderr || r.stdout || "").slice(0, 3000)}`); process.exit(1); } const l = readFileSync(a.at(-1), "utf8").split(/\r?\n/).filter(Boolean).map((x) => JSON.parse(x)); if (l.length !== texts.length) { console.error(`test-gate-powershell-run: ${what}: ${l.length} answers for ${texts.length} texts`); process.exit(1); } return l; };
const read = go("the gate", python, [at("gate-powershell-run.py"), join(root, "core", "hooks", "gate.py"), join(tmp, "in.json"), join(tmp, "read")]);

/** Is `call`, the arguments PowerShell handed over, one the gate read as `words`? */
function covers(words, call, i = 0, k = 0) {
  for (; i < words.length; i++, k++) {
    if (words[i] === null) return Array.from({ length: call.length - k + 1 }, (_, n) => k + n).some((j) => covers(words, call, i + 1, j));
    if (k >= call.length) return false;
    const parts = words[i].split("\0");
    if (parts.length === 1 ? parts[0] !== call[k] : !new RegExp(`^${parts.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("[^]*")}$`).test(call[k])) return false;
  }
  return k === call.length;
}
let failed = false;
for (const [shell, version] of shells) {
  const real = go(shell, shell, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", at("gate-powershell-run.ps1"), "-In", join(tmp, "in.json"), "-Out", join(tmp, "real")]);
  let told = 0, calls = 0; const wrong = [];
  texts.forEach((t, k) => {
    if (typeof read[k] === "string") { wrong.push([t, [], read[k]]); return; }
    if (read[k] === null) return;
    told++; calls += real[k].length;
    const missed = real[k].find((c) => !read[k].some((words) => covers(words, c)));
    if (missed) wrong.push([t, missed, read[k]]);
  });
  for (const [t, c, r] of wrong.sort((x, y) => x[0].length - y[0].length).slice(0, 15)) console.error(`  ✗ ${t}\n      PowerShell calls prog with ${JSON.stringify(c)}\n      the gate read              ${JSON.stringify(r).slice(0, 400)}`);
  console.log(`test-gate-powershell-run: PowerShell ${version}, ${texts.length} snippets (seed ${SEED}): the gate tells the arguments of ${told} (${calls} calls), ${wrong.length} wrong`);
  if (wrong.length || told < texts.length / 5 || calls < told / 2) failed = true;
  if (told < texts.length / 5 || calls < told / 2) console.error("  ✗ too few snippets read or run: the generator or a reader is broken");
}
process.exit(failed ? 1 : 0);
