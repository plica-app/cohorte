#!/usr/bin/env node
// The reader of scripts/lib/proc.cjs (parseCommandLine, runSteps) against bash, on generated lines.
//
// The rule it holds: a profile command is run EXACTLY as `bash -o pipefail -c` would run it — the same programs with
// the same arguments, environment and folder, the same exit code, the same stdout — or it is refused and nothing runs.
// "Nearly the same" is how a red check gets stamped green. Each line is made from the grammar the reader accepts,
// with pieces a shell reads its own way mixed in (braces, `~`, unquoted variables, builtins, keywords).
//
//   node scripts/test-reader-fuzz.mjs                        the suite: a fixed seed, a few hundred lines
//   node scripts/test-reader-fuzz.mjs --n 20000 --seed 7     a longer run, another seed
//
// Not compared, because they cannot be the same: SHLVL and `_` (they describe the shell process), and the wording of
// "command not found" on stderr.

import { spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cpus, tmpdir } from "node:os";
import { dirname, join } from "node:path";

if (process.platform === "win32") { console.log("test-reader-fuzz: skipped on Windows (the reference is bash running POSIX programs; Git Bash rewrites paths and arguments on their way to Windows programs, so it is no reference there — the reader is the same code on every OS)"); process.exit(0); }
if (spawnSync("bash", ["-c", "exit 0"]).status !== 0) { console.error("test-reader-fuzz: no bash to compare with"); process.exit(1); }

const L = createRequire(import.meta.url)("./lib/index.cjs");
const arg = (name, d) => { const k = process.argv.indexOf(name); return k === -1 ? d : Number(process.argv[k + 1]); };
const N = arg("--n", 900); const SEED = arg("--seed", 20261226);

// ── a checkout to run in, and the programs the lines call ──
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "cohorte-fuzz-")));
const work = join(tmp, "work"); const bin = join(tmp, "bin"); const home = join(tmp, "h x");
for (const d of [bin, home, join(work, "d", "e"), join(work, "two words")]) mkdirSync(d, { recursive: true });
symlinkSync(join(work, "d", "e"), join(work, "lnk")); symlinkSync(work, join(tmp, "alias"));
for (const f of ["one", "a", "d/one"]) writeFileSync(join(work, f), "file\n");
// `show`: its arguments, folder and environment on stdout, a line on stderr, then its stdin; `x3` ⇒ exit 3. perl
// starts ten times faster than node, and every machine with git has it; node otherwise.
const perl = spawnSync("perl", ["-e", "print 1"], { encoding: "utf8" }).stdout === "1" ? L.resolveCommand("perl") : null;
writeFileSync(join(bin, "show"), perl
  ? `#!${perl}\nuse Cwd; $|=1; print "argv"; print "[", $_, "]" for @ARGV; print "\\nin ", getcwd(), "\\n"; for (sort keys %ENV) { print "$_=$ENV{$_}\\n" unless /^(_|SHLVL)$/ } print STDERR "err\\n"; print "< $_" while <STDIN>; for (@ARGV) { exit $1 if /^x(\\d)$/ }\n`
  : `#!${process.execPath}\nconst w=(t)=>require("fs").writeSync(1,t);w("argv"+process.argv.slice(2).map(a=>"["+a+"]").join("")+"\\nin "+process.cwd()+"\\n");for(const k of Object.keys(process.env).sort())if(!/^(_|SHLVL)$/.test(k))w(k+"="+process.env[k]+"\\n");process.stderr.write("err\\n");w(require("fs").readFileSync(0,"utf8").replace(/^(?=.)/gm,"< "));for(const a of process.argv.slice(2)){const m=/^x(\\d)$/.exec(a);if(m)process.exit(+m[1])}\n`);
chmodSync(join(bin, "show"), 0o755);

const ENV = {
  PATH: `${bin}:${dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, LC_ALL: "C",
  EMPTY: "", ONE: "one", TWO: "two words", STAR: "*", QUEST: "on?", BACK: "a\\b", QUOTES: `q"'q`, BRACE: "{x,y}", TILDE: "~/t", LINES2: "l1\nl2", RUN: "show", KV: "A=1", KEYWORD: "if", DIR: "d",
};
const PWDS = [undefined, work, join(tmp, "alias"), "/", "relative"]; // absent, right, right through a symlink, stale, not absolute

// ── the lines ── (mulberry32: the same seed gives the same lines everywhere)
let state = SEED >>> 0;
const rnd = () => { state = (state + 0x6D2B79F5) >>> 0; let t = state; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const chance = (p) => rnd() < p;
const NAMES = [...Object.keys(ENV).filter((k) => k !== "PATH"), "UNSET", "PWD"];
const SHELLY = ["UID", "RANDOM", "PPID", "SHLVL", "OLDPWD", "HOSTNAME", "BASH_VERSION", "IFS", "TERM", "SECONDS", "PATH", "one"];
const variable = () => { const n = chance(0.05) ? pick(SHELLY) : pick(NAMES); return chance(0.5) ? `$${n}` : `\${${n}}`; };
const PLAIN = ["a", "one", "b.c", "-x", "--k", "é", "%", "^", "!", "@", "+", "]", ",", "..", ".", ":", "/", "=", "A=", "k=", "0", "2", "x3", "{port}", "{log}", "{}", "@{u}", "{", "}"];
const RISKY = ["{a,b}", "{1..3}", "{a", ",b}", "~", "~/x", "~root", "A=~/x", "A=b:~/x", "--p=~/x", "*", "o?e", "[ab]", "#", "A+=1", "$", "`", "$(", "2>&1"];
const piece = () => {
  const r = rnd();
  if (r < 0.42) return pick(PLAIN);
  if (r < 0.56) return variable();
  if (r < 0.70) return `"${Array.from({ length: Math.floor(rnd() * 3) }, () => pick(["a b", variable(), "\\\"", "\\\\", "\\$", "\\n", "'", "*", "{a,b}", "~", "#", "", " ", "&&", "|", ";"])).join("")}"`;
  if (r < 0.80) return `'${pick(["a b", "$ONE", "\\", "\"", "*", "{a,b}", "", "~", "#c", "a && b"])}'`;
  if (r < 0.90) return `\\${pick([" ", "a", "$", "\\", "\"", "'", "*", "{", ",", "~", "#", "&", "|", ";", "=", "é"])}`;
  return pick(RISKY);
};
const word = () => Array.from({ length: 1 + Math.floor(rnd() * rnd() * 5) }, piece).join("");
const words = (max) => Array.from({ length: Math.floor(rnd() * (max + 1)) }, word);
const DIRS = ["d", "d/e", "lnk", "lnk/..", "..", ".", "gone", "gone/..", "\"two words\"", "two\\ words", "$DIR", "$UNSET", "~", "/", "a", "./d", "-P d", "d/../d", "$PWD/d", "\"$PWD\"/d"];
const OTHER = ["test -n a", "printf a", "exit 0", "\"exit\" 0", "export A=1", "umask", "ulimit -n", "pushd d", "declare A=1", "if", "time show", "! show", "[[", "pwd", "type show", "$KEYWORD", "wait", "command show"];
const prefix = () => (chance(0.25) ? Array.from({ length: 1 + Math.floor(rnd() * 2) }, () => `${pick(["A", "B", "ONE", "C_1"])}=${chance(0.8) ? word() : ""}`) : []);
const merge = () => (chance(0.12) ? ["2>&1"] : []);
/** One program and its arguments. `reads`: its stdin is a pipe — one that leaves it unread would race its writer. */
const command = (reads, writes) => {
  const r = rnd();
  if (!writes && !reads && r < 0.14) return `cd ${pick(DIRS)}`;
  if (!reads && r < 0.24) return [...prefix(), "echo", ...words(3), ...merge()].join(" ");
  if (!reads && r < 0.30) return pick([":", "true", "false", ": a marker", "true x"]);
  if (r < 0.36) return "cat";
  if (r < 0.39) return pick(["nope", "./nope a", "one", "./d", "$UNSET show", "$RUN a", "$KV show", "$UNSET A=1 show", "\"show\" a", "sh\\ow", "$UNSET"]);
  if (r < 0.42) return pick(OTHER);
  if (r < 0.44) return pick(prefix()) || "show";
  return [...prefix(), ...merge(), "show", ...words(4), ...merge()].join(pick([" ", " ", " ", "  ", "\t"]));
};
const pipeline = () => { const n = chance(0.25) ? 2 + Math.floor(rnd() * 2) : 1; return Array.from({ length: n }, (_, k) => command(k > 0, n > 1)).join(pick([" | ", "|", " |"])); };
const line = () => {
  const n = chance(0.45) ? 2 + Math.floor(rnd() * 2) : 1;
  let s = Array.from({ length: n }, pipeline).join(pick([" && ", "&&", " &&"]));
  if (chance(0.06)) s = `set -o pipefail; ${s}`;
  if (chance(0.03)) s += pick([";", " || show", " &", " > f", "\nshow", " # c", " \\"]);
  return s;
};

// ── both sides ──
// "command not found", "No such file": bash words them its own way, and `2>&1` puts them on stdout.
const tidy = (b) => b.toString("latin1").split("\n").filter((l) => !/command not found|No such file or directory|[Nn]ot a directory|[Ii]s a directory|Permission denied|without a `#!`/.test(l)).join("\n");
const inBash = (text, env, out) => new Promise((resolve) => {
  const fd = openSync(out, "w");
  const c = spawn("bash", ["-o", "pipefail", "-c", text], { cwd: work, env, stdio: ["ignore", fd, "ignore"] });
  c.on("exit", (code) => { closeSync(fd); resolve({ code, out: tidy(readFileSync(out)) }); });
});
const inReader = async (text, env, out) => {
  const fd = openSync(out, "w"); const nul = openSync("/dev/null", "w");
  const r = await L.runCommandLine(text, { cwd: work, fullEnv: env, out: fd, err: nul });
  closeSync(fd); closeSync(nul);
  return { refused: r.unsupported, code: r.status, out: tidy(readFileSync(out)) };
};

const cases = Array.from({ length: N }, () => ({ text: line(), pwd: pick(PWDS), cdpath: chance(0.04) }));
const refusals = new Map(); const wrong = []; let same = 0; let next = 0; const t0 = Date.now();
const worker = async (id) => {
  for (let k; (k = next++) < cases.length;) {
    const { text, pwd, cdpath } = cases[k];
    const env = { ...ENV, ...(pwd === undefined ? {} : { PWD: pwd }), ...(cdpath ? { CDPATH: join(work, "d") } : {}) };
    const mine = await inReader(text, env, join(tmp, `out.${id}`));
    if (mine.refused) { const why = mine.refused.replace(/`[^`]*`/, "`…`").slice(0, 60); refusals.set(why, (refusals.get(why) || 0) + 1); continue; }
    const ref = await inBash(text, env, join(tmp, `ref.${id}`));
    if (mine.code === ref.code && mine.out === ref.out) same++; else wrong.push({ text, pwd, mine, ref });
  }
};
try { await Promise.all(Array.from({ length: Math.max(4, Math.min(12, cpus().length)) }, (_, id) => worker(id))); } finally { rmSync(tmp, { recursive: true, force: true }); }

console.log(`test-reader-fuzz: seed ${SEED}, ${N} lines in ${((Date.now() - t0) / 1000).toFixed(1)} s — ${same} run exactly as bash ran them, ${N - same - wrong.length} refused, ${wrong.length} different`);
if (process.argv.includes("--why")) for (const [why, n] of [...refusals].sort((a, b) => b[1] - a[1])) console.log(`  ${String(n).padStart(5)}  ${why}`);
for (const w of wrong.slice(0, 15)) console.error(`  ✗ ${JSON.stringify(w.text)} (PWD=${w.pwd})\n      here: ${w.mine.code} ${JSON.stringify(w.mine.out.slice(0, 700))}\n      bash: ${w.ref.code} ${JSON.stringify(w.ref.out.slice(0, 700))}`);
if (wrong.length) process.exit(1);
// A reader that refuses everything would pass too.
if (same < N * 0.35) { console.error(`  ✗ only ${same} of ${N} lines were run: the reader refuses what it should read`); process.exit(1); }
