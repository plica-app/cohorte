#!/usr/bin/env node
// Tests for scripts/secret-scan.cjs — the secret scan of a feature's own diff as ONE plain command, in place of the
// shell recipe of profile/schema/preflight.md (`P=…; feature-diff.sh … > "$P" || exit 2; grep '^+' … ; gitleaks
// stdin … < "$P.added" && rm -f …`), which the shell-less preflight refuses.
//
// The scanner is a stand-in on PATH (a `gitleaks` / `trufflehog` that is a small Node program): it records the
// arguments it was given and what it read on stdin, and fails when it reads SECRET_TOKEN=. No real scanner is
// needed, and nothing outside the temp folders is touched.
//
// Side by side: while feature-diff.sh exists (and a POSIX sh), the old recipe is run on the same checkouts and its
// exit code, the files it leaves and the bytes it hands the scanner are compared.
//
//   node scripts/test-secret-scan.mjs

import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);
const SCAN = join(root, "scripts", "secret-scan.cjs");
const PREFLIGHT = join(root, "scripts", "preflight.cjs");
const FDIFF_SH = join(root, "scripts", "feature-diff.sh");
const NODE = process.execPath;
const WIN = process.platform === "win32";
const HAS_SH = !WIN && existsSync(FDIFF_SH) && spawnSync("sh", ["-c", "exit 0"], { stdio: "ignore" }).status === 0;

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); }
};
const section = (t) => console.log(`\n${t}`);

const tmp = realpathSync.native(mkdtempSync(join(tmpdir(), "cohorte-secret-scan-")));
const bin = join(tmp, "bin"); mkdirSync(bin);
const noConfig = join(tmp, "empty.gitconfig"); writeFileSync(noConfig, ""); // (an empty file, not the null device: git for Windows cannot open `\\.\nul`)
const seen = join(tmp, "seen");

// The stand-in: `<name> <args…>` writes { name, argv, stdin (base64) } to $SCAN_SEEN, prints one line, and exits
// $SCAN_HIT_CODE (default 1) when stdin holds SECRET_TOKEN=, else 0.
const fake = join(tmp, "fake-scanner.cjs");
writeFileSync(fake, `const fs = require("fs"); const chunks = [];
process.stdin.on("data", (c) => chunks.push(c)).on("end", () => {
  const input = Buffer.concat(chunks);
  fs.writeFileSync(process.env.SCAN_SEEN, JSON.stringify({ name: process.argv[2], argv: process.argv.slice(3), stdin: input.toString("base64"), cwd: process.cwd() }));
  if (process.env.SCAN_SAYS) { const [code, out, err] = JSON.parse(process.env.SCAN_SAYS); process.stdout.write(out); process.stderr.write(err); process.exitCode = code; return; }
  const hit = input.includes("SECRET_TOKEN=");
  if (process.argv.includes("--json")) { // as trufflehog 3 does: a result per line, its log on stderr
    const raws = [...input.toString("latin1").matchAll(/SECRET_TOKEN=(\\S*)/g)].map((m) => m[1]);
    for (const Raw of raws) console.log(JSON.stringify({ SourceName: "trufflehog - stdin", DetectorName: "Fake", Verified: Raw.startsWith("live"), VerificationError: Raw.startsWith("odd") ? "Get https://example.invalid/" + Raw : undefined, Raw, RawV2: Raw + ":pair", SecretParts: { key: Raw } }));
    if (process.env.SCAN_NOISE) { console.log("Raw result: " + raws[0]); console.error("panic near " + raws[0]); }
    console.error(JSON.stringify({ level: "info-0", msg: "finished scanning" }));
    if (hit) console.error(JSON.stringify({ level: "error", msg: "error verifying " + raws[0], error: "Get https://example.invalid/bot" + raws[0] }));
  } else console.log(process.argv[2] + (hit ? ": leak SECRET_TOKEN" : ": no leaks"));
  process.exitCode = hit ? Number(process.env.SCAN_HIT_CODE || 1) : 0;
});\n`);
for (const name of ["gitleaks", "trufflehog"]) {
  if (WIN) writeFileSync(join(bin, `${name}.cmd`), `@echo off\r\n"${NODE}" "${fake}" ${name} %*\r\n`);
  else { writeFileSync(join(bin, name), `#!/bin/sh\nexec "${NODE}" "${fake}" ${name} "$@"\n`); chmodSync(join(bin, name), 0o755); }
}
const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") || "PATH";
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_") && k !== "CLAUDE_PROJECT_DIR"));
const ENV = { ...baseEnv, GIT_CONFIG_GLOBAL: noConfig, GIT_CONFIG_NOSYSTEM: "1", SCAN_SEEN: seen, [pathKey]: `${bin}${delimiter}${process.env[pathKey]}` };
const git = (d, ...a) => { const r = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.autocrlf=false", ...a], { cwd: d, env: ENV, encoding: "utf8" }); if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`); return r.stdout.trim(); };
const W = (d, rel, body) => { mkdirSync(dirname(join(d, rel)), { recursive: true }); writeFileSync(join(d, rel), body); };

let n = 0;
/** A checkout on a feature branch off `main`, with `files` as uncommitted feature work. */
function repo(files = {}, committed = {}) {
  const d = join(tmp, `repo ${++n}`); mkdirSync(d);
  git(d, "init", "-q", "-b", "main");
  W(d, ".gitignore", "specs/reports/\n.claude/preflight.ok\n"); W(d, "README.md", "x\n");
  for (const [rel, body] of Object.entries(committed)) W(d, rel, body);
  git(d, "add", "-A"); git(d, "commit", "-q", "-m", "init");
  git(d, "checkout", "-q", "-b", "feature/x");
  for (const [rel, body] of Object.entries(files)) { if (body === null) rmSync(join(d, rel)); else W(d, rel, body); }
  return d;
}
const scan = (d, args, env = {}) => { rmSync(seen, { force: true }); return spawnSync(NODE, [SCAN, ...args], { cwd: d, env: { ...ENV, ...env }, encoding: "utf8" }); };
const sawWhat = () => { try { const j = JSON.parse(readFileSync(seen, "utf8")); return { ...j, stdin: Buffer.from(j.stdin, "base64") }; } catch { return null; } };
const left = (d) => ["security-scan.patch", "security-scan.patch.added"].filter((f) => existsSync(join(d, "specs", "reports", f)));

try {
  section("secret-scan.cjs — a clean feature, a leak, a removed secret");
  {
    const clean = repo({ "src/new.ts": "export const x = 1\n" });                 // untracked: a history scan misses it
    let r = scan(clean, ["gitleaks", "--default", "main"]);
    let s = sawWhat();
    check("a clean feature ⇒ exit 0, the scanner's own line on stdout", r.status === 0 && r.stdout === "gitleaks: no leaks\n" && r.stderr === "", `${r.status} ${r.stdout} ${r.stderr}`);
    check("gitleaks is given exactly the recipe's arguments: stdin --redact --no-banner", s && s.name === "gitleaks" && JSON.stringify(s.argv) === JSON.stringify(["stdin", "--redact", "--no-banner"]), s && s.argv);
    check("it reads the ADDED lines of the feature's patch on stdin — the untracked file included", s && s.stdin.toString() === "+++ b/src/new.ts\n+export const x = 1\n", s && s.stdin.toString());
    check("it runs at the top of the checkout", s && realpathSync.native(s.cwd) === realpathSync.native(clean));
    check("a pass leaves no patch behind", left(clean).length === 0, left(clean));
    check("the real index is untouched (nothing staged by the scan)", git(clean, "diff", "--cached", "--name-only") === "");

    const leak = repo({ "config.ts": "const k = 'x'\nSECRET_TOKEN=abc123\n" });
    r = scan(leak, ["gitleaks", "--default", "main"]);
    check("a secret in an untracked feature file ⇒ the scanner's exit code (1), its report on stdout", r.status === 1 && /leak SECRET_TOKEN/.test(r.stdout), `${r.status} ${r.stdout}`);
    check("…one line says what is kept and why", /^secret-scan: gitleaks exited 1 — what it read is kept: specs\/reports\/security-scan\.patch\.added/.test(r.stderr), r.stderr);
    check("…and both files stay, so the hit can be located", left(leak).length === 2 && readFileSync(join(leak, "specs/reports/security-scan.patch.added"), "utf8").includes("+SECRET_TOKEN=abc123") && readFileSync(join(leak, "specs/reports/security-scan.patch"), "utf8").startsWith("diff --git"), left(leak));
    W(leak, "config.ts", "const k = 'x'\n");
    r = scan(leak, ["gitleaks", "--default", "main"]);
    check("fixed and scanned again ⇒ exit 0, the stale evidence is gone", r.status === 0 && left(leak).length === 0, `${r.status} ${left(leak)}`);

    const removal = repo({ "old.env.ts": "const a = 1\n" }, { "old.env.ts": "SECRET_TOKEN=legacy\nconst a = 1\n" });
    r = scan(removal, ["gitleaks", "--default", "main"]);
    check("a feature that REMOVES a secret is green: only added lines are scanned", r.status === 0 && !sawWhat().stdin.includes("SECRET_TOKEN"), `${r.status} ${sawWhat().stdin}`);

    const sub = repo({ "pkg/a.ts": "SECRET_TOKEN=in-a-subfolder\n" });
    r = spawnSync(NODE, [SCAN, "gitleaks", "--default", "main"], { cwd: join(sub, "pkg"), env: ENV, encoding: "utf8" });
    check("run from a subfolder: the whole feature is scanned, the files are at the top's specs/reports", r.status === 1 && left(sub).length === 2 && !existsSync(join(sub, "pkg", "specs")), `${r.status} ${r.stderr}`);

    const committedLeak = repo({});
    W(committedLeak, "late.ts", "SECRET_TOKEN=committed-on-the-branch\n"); git(committedLeak, "add", "-A"); git(committedLeak, "commit", "-q", "-m", "wip");
    check("a secret already COMMITTED on the feature branch is found too (the diff is against the merge-base)", scan(committedLeak, ["gitleaks", "--default", "main"]).status === 1);
    for (const f of ["specs/x.md", ".claude/notes.md"]) {
      r = scan(repo({ [f]: "SECRET_TOKEN=abc\n", "src/a.ts": "ok\n" }), ["gitleaks", "--default", "main"]);
      check(`${f} is committed with the feature: scanned too`, r.status === 1 && sawWhat().stdin.includes(`+++ b/${f}\n+SECRET_TOKEN=abc\n`), `${r.status} ${r.stderr}`);
    }
    const own = repo({ "a.ts": "SECRET_TOKEN=abc\n", ".gitignore": "node_modules\n" });
    scan(own, ["gitleaks", "--default", "main"]); W(own, "a.ts", "ok\n"); W(own, "specs/reports/x.review.md", "SECRET_TOKEN=quoted\n");
    r = scan(own, ["gitleaks", "--default", "main"]);
    check("its own files are never scanned, even where git does not ignore specs/reports/ — and that is said", r.status === 0 && r.stderr === "secret-scan: note — not ignored by git, and not scanned (specs/reports/ belongs in .gitignore): specs/reports\n", `${r.status} ${r.stderr}`);
    const odd = repo({ "a.ts": "SECRET_TOKEN=abc\n" }); mkdirSync(join(odd, ".claude", "empty"), { recursive: true }); git(join(odd, ".claude", "empty"), "init", "-q");
    r = scan(odd, ["gitleaks", "--default", "main"]);
    check("a repository with no commit under .claude/: the code is scanned all the same, and the rest is said", r.status === 1 && /^secret-scan: note — git cannot read all of specs\/ and \.claude\/, so neither was scanned\n/.test(r.stderr) && !/fatal/.test(r.stderr), `${r.status} ${r.stderr}`);
  }

  section("secret-scan.cjs — trufflehog, --base, and no other scanner option");
  {
    const leak = repo({ "a.ts": "SECRET_TOKEN=live-1\n" });
    let r = scan(leak, ["trufflehog", "--default", "main"], { SCAN_HIT_CODE: "183" });
    const s = sawWhat();
    check("trufflehog is given: stdin --fail --no-update --results=verified,unknown,unverified --json", s && s.name === "trufflehog" && JSON.stringify(s.argv) === JSON.stringify(["stdin", "--fail", "--no-update", "--results=verified,unknown,unverified", "--json"]), s && s.argv);
    check("…and its exit code on a result (183) is passed on, the files kept", r.status === 183 && left(leak).length === 2 && /trufflehog exited 183/.test(r.stderr), `${r.status} ${r.stderr}`);
    // It has no --redact: its results are said without the secret, whatever stream it wrote one to
    const three = repo({ "a.ts": "x\nSECRET_TOKEN=live-Invented0001\nSECRET_TOKEN=odd-Invented0002\nSECRET_TOKEN=Invented0003\n" });
    r = scan(three, ["trufflehog", "--default", "main"], { SCAN_HIT_CODE: "183", SCAN_NOISE: "1" });
    check("trufflehog's results: the detector, its verdict and the line — never the secret, on stdout or stderr", r.status === 183 && !/Invented/.test(r.stdout + r.stderr)
      && /^trufflehog: Fake — verified: it works — 17 characters, line 3 of specs\/reports\/security-scan\.patch\.added\ntrufflehog: Fake — could not be verified — 16 characters, line 4 .*\ntrufflehog: note — not counted, look at them: .*: Fake in a\.ts\n/.test(r.stdout), `${r.status} ${r.stdout} ${r.stderr}`);
    check("…a line that is no result is counted, not shown; its log keeps the messages, masked", /1 line of its output not shown/.test(r.stdout) && /trufflehog: error: error verifying \*\*\*\n/.test(r.stderr) && /panic near \*\*\*/.test(r.stderr) && !/finished scanning|example\.invalid/.test(r.stderr), r.stderr);
    r = scan(repo({ "a.ts": "ok\n" }), ["trufflehog", "--default", "main"]);
    check("…and a clean feature says so", r.status === 0 && r.stdout === "trufflehog: no secret found\n", `${r.status} ${r.stdout}`);
    // What it does not hold for live is no hit, and is no silence either
    const dead = (raw, more = {}) => `${JSON.stringify({ DetectorName: "Fake", Verified: false, Raw: raw, ...more })}\n`;
    const log = (level, msg) => `${JSON.stringify({ level, msg })}\n`;
    const says = (files, code, o, e = "") => { const d = repo(files); const x = scan(d, ["trufflehog", "--default", "main"], { SCAN_SAYS: JSON.stringify([code, o, e]) }); return { ...x, left: left(d) }; };
    r = says({ "a b.ts": "k=Invented0003\n", "c.ts": "k=Invented0004\nk=Invented0005\n" }, 183, ["3", "4", "5"].map((k) => dead(`Invented000${k}`)).join(""));
    check("only results it does not hold for live ⇒ a pass, with one line that counts them and names their files", r.status === 0 && r.left.length === 0 && /^trufflehog: note — not counted, look at them: [^\n]*: Fake in a b\.ts, Fake in c\.ts \(2\)\n$/.test(r.stdout) && !/no secret found|Invented/.test(r.stdout + r.stderr), `${r.status} ${r.stdout} ${r.stderr}`);
    r = says({ "a.ts": "k=Invented0003\n" }, 0, dead("Invented0003", { Verified: true }));
    check("a live one is a hit whatever its exit code", r.status === 183 && r.left.length === 2, `${r.status} ${r.stdout}`);
    // An error in its log: the scan may have stopped half-way
    r = says({ "a.ts": "ok\n" }, 0, "", log("error", "error finding results in chunk"));
    check("exit 0 with an error in its log ⇒ exit 2, never \"no secret found\"", r.status === 2 && !/no secret found/.test(r.stdout) && /error finding results in chunk/.test(r.stderr) && /may not be complete: not a pass/.test(r.stderr), `${r.status} ${r.stdout} ${r.stderr}`);
    r = says({ "a.ts": "ok\n" }, 0, "", log("info-0", "error count: 0") + log("info-2", "x"));
    check("…an information line is no error", r.status === 0 && r.stdout === "trufflehog: no secret found\n" && r.stderr === "", `${r.status} ${r.stdout} ${r.stderr}`);
    // The log quotes a value in other forms than the result's
    const pem = ["-----BEGIN INVENTED TEXT-----", "bm90LWEta2V5LWludmVudGVk", "Zm9yLWEtdGVzdC1vbmx5", "-----END INVENTED TEXT-----"];
    r = says({ "k.pem": `${pem.join("\n")}\n`, "u.ts": "u = 'db://bob:inv%40ented%2Fpw@h.invalid/x'\n" }, 183,
      dead(pem.join("\n"), { Verified: true }) + dead("db://bob:inv@ented/pw@h.invalid", { VerificationError: "x" }),
      log("error", `bad line ${pem[1]} here`) + log("error", `cannot dial inv%40ented%2Fpw`) + log("error", "cannot dial inv@ented/pw!") + log("error", `at ${pem[2].slice(3, 15)}… stop`) + "panic: Zm9yLWEtdGVzdC1vbmx5\n");
    check("its log shows no line of a multi-line key, no URL-encoded or decoded form, no piece of one", r.status === 183 && !/bm90|Zm9y|LWEtdGVz|ented/.test(r.stdout + r.stderr.replace(/INVENTED/g, "")) && /bad line \*\*\* here/.test(r.stderr) && /cannot dial \*\*\*/.test(r.stderr), r.stderr);
    check("…each result keeps its line", /line 2 of/.test(r.stdout) && /line 7 of/.test(r.stdout), r.stdout);
    const base = git(leak, "rev-parse", "main");
    r = scan(leak, ["gitleaks", "--base", base]);
    check("--base <sha> instead of --default <branch>", r.status === 1 && sawWhat().stdin.includes("+SECRET_TOKEN=live-1"));
    // The script runs unprompted: an option of the scanner's own writes a file (the gate itself, with a template) or
    // turns a leak green.
    const victim = join(leak, "gate.py"); writeFileSync(victim, "the gate\n");
    for (const extra of [["--", "--exit-code", "0"], ["--", "--report-path", victim], ["--", "--report-format", "template", "--report-template", "t", "--report-path", victim], ["--", "--config", "/etc/passwd"], ["--"], ["--exit-code", "0"], ["--report-path=x"], ["-v"]]) {
      r = scan(leak, ["gitleaks", "--default", "main", ...extra]);
      check(`\`${extra.join(" ").replace(victim, "gate.py")}\` ⇒ exit 2, the scanner not run`, r.status === 2 && sawWhat() === null && /takes no other option|unknown argument/.test(r.stderr) && readFileSync(victim, "utf8") === "the gate\n", `${r.status} ${r.stderr}`);
    }
    rmSync(victim);
  }

  section("secret-scan.cjs — bytes, not text");
  {
    const { addedLines } = require("./secret-scan.cjs");
    const B = (...parts) => Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p, "latin1") : p)));
    check("addedLines keeps the lines that start with `+`, byte for byte", addedLines(B("diff --git a b\n", "+++ b/x\n", "-old \xe9\n", "+new \xe9\x00\xff\n", " ctx\n", "+last")).equals(B("+++ b/x\n", "+new \xe9\x00\xff\n", "+last\n")));
    check("…nothing added is an empty input, not an error", addedLines(B("-gone\n")).length === 0 && addedLines(Buffer.alloc(0)).length === 0);
    const bin = repo({ "notes.txt": Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x53, 0x45, 0x43, 0x52, 0x45, 0x54, 0x5f, 0x54, 0x4f, 0x4b, 0x45, 0x4e, 0x3d, 0x31, 0x0a]), "blob.bin": Buffer.from([0, 1, 2, 255, 0, 10]) });
    const r = scan(bin, ["gitleaks", "--default", "main"]);
    check("a file that is not UTF-8 is scanned as it is (a Latin-1 line, then the secret); a binary file does not hide it", r.status === 1 && sawWhat().stdin.includes(Buffer.from([0x2b, 0x63, 0x61, 0x66, 0xe9, 0x0a])), `${r.status}`);
  }

  section("secret-scan.cjs — what git calls binary: text is scanned, the rest is named");
  {
    const u16 = (s, { be = false, bom = true } = {}) => { const b = Buffer.from((bom ? "\ufeff" : "") + s, "utf16le"); return be ? b.swap16() : b; };
    const u32 = (s) => Buffer.concat([Buffer.from([0xff, 0xfe, 0, 0]), ...[...s].map((c) => { const b = Buffer.alloc(4); b.writeUInt32LE(c.codePointAt(0)); return b; })]);
    const S = "A=1\nSECRET_TOKEN=abc\n";
    const noise = (n, seed = 1) => { const b = Buffer.alloc(n); let x = seed; for (let i = 0; i < n; i++) { x = (x * 1103515245 + 12345) % 2147483648; b[i] = x >> 16; } return b; };
    const png = (k) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), noise(4000, k)]);
    const hit = (what, files, committed = {}, want = 1) => { const r = scan(repo(files, committed), ["gitleaks", "--default", "main"]); const s = sawWhat(); check(`${what} ⇒ ${want ? "found" : "green"}`, r.status === want && !/not scanned/.test(r.stderr), `${r.status} ${r.stderr} ${s && s.stdin}`); return s; };
    for (const attr of ["c.py -diff", "*.py binary", "* -text -diff", "c.py diff=x\n[attr]x binary\nc.py x"]) hit(`.gitattributes says \`${attr.split("\n")[0]}\``, { ".gitattributes": `${attr}\n`, "c.py": S });
    const s = hit("…the lines keep the name of their file", { ".gitattributes": "*.py binary\n", "dir é/c d.py": S });
    check("…in what the scanner reads", s.stdin.toString().includes("+++ b/dir é/c d.py\n+A=1\n+SECRET_TOKEN=abc\n"), s.stdin.toString());
    hit("UTF-16 with its mark (little-endian, as PowerShell's > writes a .env)", { ".env.sample": u16("A=é\r\nSECRET_TOKEN=abc\r\n") });
    hit("UTF-16 big-endian", { ".env.sample": u16(S, { be: true }) });
    hit("UTF-16 without a mark", { "a.txt": u16(S, { bom: false }) }); hit("…big-endian", { "a.txt": u16(S, { bom: false, be: true }) });
    hit("UTF-32", { "a.txt": u32(S) });
    hit("a text with one NUL in it", { "c.py": `x = 1\n\0\n${S}${"y = 2\n".repeat(20)}` });
    hit("a changed file: its new line", { "c.py": `a\n${S}` }, { ".gitattributes": "*.py binary\n", "c.py": "a\n" });
    hit("…a secret that was there already", { "c.py": `new\n${S}` }, { ".gitattributes": "*.py binary\n", "c.py": S }, 0);
    hit("…or that moved with its file", { "old.py": null, "new.py": `${S}${"line\n".repeat(20)}more\n` }, { ".gitattributes": "*.py binary\n", "old.py": `${S}${"line\n".repeat(20)}` }, 0);
    hit("…or that is removed, or gone with its file", { "c.py": "a\n", "d.py": null }, { ".gitattributes": "*.py binary\n", "c.py": `a\n${S}`, "d.py": S }, 0);
    let r = scan(repo({ "logo.png": png(1), "data.bin": noise(3000, 7) }), ["gitleaks", "--default", "main"]);
    check("real binaries: the scan passes, one line names them, none of their bytes reach the scanner", r.status === 0 && r.stderr === "secret-scan: note — could not be read as text, so not scanned: data.bin, logo.png\n" && !sawWhat().stdin.includes(Buffer.from([0x89, 0x50])), `${r.status} ${r.stderr}`);
    r = scan(repo(Object.fromEntries([...Array(200)].map((_, k) => [`img/${k}.png`, png(k + 1)]).concat([["key.der", noise(1200, 3)]]))), ["gitleaks", "--default", "main"]);
    check("200 images: counted, still one line; what is no image keeps its name", r.status === 0 && r.stderr === "secret-scan: note — could not be read as text, so not scanned: key.der, 200 .png\n", r.stderr);
    // git shows these as text, NULs and all: `* text diff` in .gitattributes, or a NUL after the first 8000 bytes
    const asTextAttr = { ".gitattributes": "* text diff\n" }; const long = "line of text\n".repeat(900);
    hit("UTF-16 under `* text diff`", { "a.txt": u16(S) }, asTextAttr); hit("…big-endian, no mark", { "a.txt": u16(S, { be: true, bom: false }) }, asTextAttr);
    hit("…a changed file: its new line", { "a.txt": u16(`a\n${S}`) }, { ...asTextAttr, "a.txt": u16("a\n") });
    hit("…a secret that was there already", { "a.txt": u16(`new\n${S}`) }, { ...asTextAttr, "a.txt": u16(S) }, 0);
    hit("a part in UTF-16 after 8000 bytes of text (`echo … >>` of PowerShell)", { "a.txt": Buffer.concat([Buffer.from(long), u16(S, { bom: false })]) });
    hit("a NUL after 8000 bytes, the secret on its line", { "a.txt": `${long}\0SECRET_TOKEN=abc\n` });
    r = scan(repo({ "logo.png": png(3), "é.bin": noise(3000, 9) }, asTextAttr), ["gitleaks", "--default", "main"]);
    check("an image under `* text diff`: named, no byte of it reaches the scanner", r.status === 0 && /^secret-scan: note — could not be read as text, so not scanned: [^\n]*logo\.png[^\n]*\n$/.test(r.stderr) && !sawWhat().stdin.includes(Buffer.from([0x89, 0x50])), `${r.status} ${r.stderr}`);
    // what is in no added line
    let d = repo({ "a.ts": "ok\n", "sub/x.ts": S }); git(join(d, "sub"), "init", "-q"); git(join(d, "sub"), "add", "-A"); git(join(d, "sub"), "commit", "-q", "-m", "i");
    mkdirSync(join(d, ".claude")); git(d, "worktree", "add", "-q", "--detach", ".claude/wt");
    r = scan(d, ["gitleaks", "--default", "main"]);
    check("a git repository inside this one is named (a worktree of this one is not)", r.status === 0 && r.stderr === "secret-scan: note — a git repository of its own, so its files were not scanned: sub\n", `${r.status} ${r.stderr}`);
    d = repo({}, { "b.ts": "b\n", "c.ts": "c\n" }); git(d, "update-index", "--assume-unchanged", "b.ts"); W(d, "b.ts", S);
    r = scan(d, ["gitleaks", "--default", "main"]);
    check("a changed file git was told not to look at is named", r.status === 0 && /^secret-scan: note — changed, but git was told not to look at it [^\n]*: b\.ts\n$/.test(r.stderr), `${r.status} ${r.stderr}`);
    d = repo({}, { ".gitattributes": "*.env filter=hide\n" }); git(d, "config", "filter.hide.clean", "sed s/SECRET.*/hidden/"); W(d, "a.env", S); W(d, "same.env", "A=1\n"); W(d, "z.ts", "ok\n");
    r = scan(d, ["gitleaks", "--default", "main"]);
    check("a file its filter changes is named, one it leaves as it is not", r.status === 0 && r.stderr === "secret-scan: note — git stores another text than the file's (filter=hide); that one was scanned, not the file's: a.env\n", `${r.status} ${r.stderr}`);
    const conf = repo({ "conv.txt": S }); W(conf, ".gitattributes", "*.txt diff=conv\n"); git(conf, "config", "diff.conv.textconv", "echo nothing here #");
    check("a textconv of the git config does not stand in for the text", scan(conf, ["gitleaks", "--default", "main"]).status === 1);
    r = scan(repo({ ".gitattributes": ".gitleaks.toml binary\n", ".gitleaks.toml": "[allowlist]\n" }), ["gitleaks", "--default", "main"]);
    check("a scanner's config that git is told is binary is still said to have changed", /\.gitleaks\.toml is changed by this feature/.test(r.stderr), r.stderr);
  }

  section("secret-scan.cjs — nothing scanned is exit 2, never a pass");
  {
    const d = repo({ "a.ts": "SECRET_TOKEN=1\n" });
    let r = scan(d, ["gitleaks", "--default", "no-such-branch"]);
    check("no base (an unknown default branch) ⇒ exit 2, feature-diff's reason, the scanner NOT run on an empty input", r.status === 2 && /no merge-base between HEAD and no-such-branch/.test(r.stderr) && /nothing was scanned\n$/.test(r.stderr) && sawWhat() === null && left(d).length === 0, `${r.status} ${r.stderr} ${left(d)}`);
    const outside = join(tmp, "not-a-repo"); mkdirSync(outside);
    r = scan(outside, ["gitleaks", "--default", "main"]);
    check("not a git checkout ⇒ exit 2", r.status === 2 && /not inside a git work tree/.test(r.stderr) && sawWhat() === null, `${r.status} ${r.stderr}`);
    const noScanner = { [pathKey]: (process.env[pathKey] || "").split(delimiter).filter((p) => !existsSync(join(p, "gitleaks")) && !existsSync(join(p, "gitleaks.exe"))).join(delimiter) };
    r = scan(d, ["gitleaks", "--default", "main"], noScanner);
    check("the scanner is not installed ⇒ exit 2 and one line that says so, no patch written", r.status === 2 && /^secret-scan: gitleaks is not on PATH/.test(r.stderr) && left(d).length === 0, `${r.status} ${r.stderr}`);
    for (const [what, args, msg] of [["no argument", [], /^usage: secret-scan\.cjs/], ["an unknown scanner", ["semgrep", "--default", "main"], /unknown scanner semgrep/],
      ["no base", ["gitleaks"], /give --default <branch> or --base <sha>/], ["--default without its value", ["gitleaks", "--default"], /--default needs a value/],
      ["both --default and --base", ["gitleaks", "--default", "main", "--base", "HEAD"], /once/], ["an unknown option", ["gitleaks", "--default", "main", "--verbose"], /unknown argument --verbose/]]) {
      r = scan(d, args);
      check(`usage: ${what} ⇒ exit 2, nothing run`, r.status === 2 && msg.test(r.stderr) && /usage: secret-scan\.cjs/.test(r.stderr) && r.stdout === "" && sawWhat() === null, `${r.status} ${r.stderr}`);
    }
    const viaMain = spawnSync(NODE, ["-e", `let e = ""; const c = require(${JSON.stringify(SCAN)}).main(["gitleaks", "--default", "main"], { cwd: ${JSON.stringify(d)}, env: process.env, err: (t) => { e += t; } }); process.stdout.write(JSON.stringify({ c, e }));`], { env: ENV, encoding: "utf8" });
    check("main(argv, io) returns the code and writes through io", (() => { try { const j = JSON.parse(viaMain.stdout.slice(viaMain.stdout.lastIndexOf("{"))); return j.c === 1 && /gitleaks exited 1/.test(j.e); } catch { return false; } })(), viaMain.stdout + viaMain.stderr);
  }

  section("in a profile — the line that replaces the recipe, run by preflight.cjs without a shell");
  {
    const L = require("./lib/index.cjs");
    const line = `node ${JSON.stringify(SCAN)} gitleaks --default main`;
    const shipped = "node ~/.claude/cohorte/pipeline/scripts/secret-scan.cjs gitleaks --default main";
    const p = L.parseCommandLine(shipped, { HOME: "/home/u" });
    check("the profile line is inside the shell-less subset (the old recipe is not)", p.ok && p.steps.length === 1 && p.steps[0].pipeline[0].argv.slice(2).join(" ") === "gitleaks --default main" && /cohorte[\\/]pipeline[\\/]scripts[\\/]secret-scan\.cjs$/.test(p.steps[0].pipeline[0].argv[1])
      && !L.parseCommandLine(`P=specs/reports/security-scan.patch; ~/.claude/cohorte/pipeline/scripts/feature-diff.sh --default main --patch > "$P" || exit 2; grep '^+' "$P" > "$P.added"; gitleaks stdin --redact --no-banner < "$P.added" && rm -f "$P" "$P.added"`, {}).ok, p);
    const pre = (d) => spawnSync(NODE, [PREFLIGHT, "specs/reports/f.preflight.txt", `${JSON.stringify(NODE)} -e 0`, ": cohorte-security-scans", line.replace(/^node /, `${JSON.stringify(NODE)} `)], { cwd: d, env: ENV, encoding: "utf8" });
    const clean = repo({ "new.ts": "export const x = 1\n" });
    let r = pre(clean);
    const report = (d) => readFileSync(join(d, "specs", "reports", "f.preflight.txt"), "utf8");
    check("a clean feature ⇒ PREFLIGHT PASS, stamped, the scanner's output in the security section of the report", r.status === 0 && existsSync(join(clean, ".claude", "preflight.ok")) && /\$ : cohorte-security-scans\n[\s\S]*gitleaks: no leaks/.test(report(clean)) && left(clean).length === 0, `${r.status} ${r.stderr}`);
    const leak = repo({ "config.ts": "SECRET_TOKEN=abc\n" });
    r = pre(leak);
    check("a leak ⇒ PREFLIGHT FAIL (exit 1), no stamp, the hit and the kept files named in the tail", r.status === 1 && !existsSync(join(leak, ".claude", "preflight.ok")) && /leak SECRET_TOKEN/.test(r.stderr) && /security-scan\.patch\.added/.test(r.stderr) && left(leak).length === 2, `${r.status} ${r.stderr}`);
    // A profile written before the scripts lost their shell holds the documented recipe. Word for word, its scan still
    // runs — as secret-scan.cjs, the one beside preflight.cjs — and the line to write is said; edited, it is refused.
    const old = (scanner = "gitleaks stdin --redact --no-banner", branch = "main", core = "~/.claude/cohorte/pipeline/scripts") =>
      `P=specs/reports/security-scan.patch; ${core}/feature-diff.sh --default ${branch} --patch > "$P" || exit 2; grep '^+' "$P" > "$P.added"; ${scanner} < "$P.added" && rm -f "$P" "$P.added"`;
    const TH = "trufflehog stdin --fail --no-update --results=verified,unknown";
    const preOld = (d, cmd, env = ENV) => { rmSync(join(d, ".claude", "preflight.ok"), { force: true }); rmSync(seen, { force: true }); return spawnSync(NODE, [PREFLIGHT, "specs/reports/f.preflight.txt", ": cohorte-security-scans", cmd], { cwd: d, env, encoding: "utf8" }); };
    const stamped = (d) => existsSync(join(d, ".claude", "preflight.ok"));
    const SAY = /secret-scan\.cjs was run in its place\. In PIPELINE\.md, commands\.security, write instead: node ~\/\.claude\/cohorte\/pipeline\/scripts\/secret-scan\.cjs (gitleaks|trufflehog) --default main\n/;
    for (const [name, flags] of [["gitleaks", undefined], ["trufflehog", TH]]) {
      const c = repo({ "new.ts": "export const x = 1\n" });
      r = preOld(c, old(flags));
      check(`the old ${name} recipe, word for word: the scan RUNS (a clean feature is green, stamped), and the line to write is said on stderr and in the report`,
        r.status === 0 && stamped(c) && sawWhat() && sawWhat().name === name && SAY.test(r.stderr) && SAY.test(report(c)) && left(c).length === 0, `${r.status} ${r.stderr}`);
      const l = repo({ "config.ts": "SECRET_TOKEN=live-abc\n" });
      r = preOld(l, old(flags));
      check(`…and a leak is red, no stamp, the evidence kept (${name})`, r.status === 1 && !stamped(l) && (name === "gitleaks" ? /leak SECRET_TOKEN/ : /trufflehog: Fake — verified/).test(r.stderr) && left(l).length === 2, `${r.status} ${r.stderr}`);
    }
    const lost = repo({ "config.ts": "SECRET_TOKEN=abc\n" });
    r = preOld(lost, old(undefined, "no-such-branch"));
    check("…and a branch that resolves to no base is red: nothing was scanned, no stamp", r.status === 1 && !stamped(lost) && sawWhat() === null && /no merge-base/.test(r.stderr), `${r.status} ${r.stderr}`);
    const near = repo({ "config.ts": "SECRET_TOKEN=abc\n" });
    const noBash = { ...ENV }; // a machine without bash: Windows, or a PATH that has none
    if (!WIN) { const only = join(tmp, "no bash"); mkdirSync(only); for (const n of ["git", "node", "ps"]) symlinkSync(n === "node" ? NODE : L.resolveCommand(n), join(only, n)); noBash.PATH = `${bin}${delimiter}${only}`; }
    for (const [what, cmd] of [["another flag", old("gitleaks stdin --redact")], ["one flag more", old("gitleaks stdin --redact --no-banner --exit-code 0")], ["`|| true` at the end", `${old()} || true`],
      ["a command added after it", `${old()}; node evil.js`], ["a command added before it", `node evil.js; ${old()}`], ["a branch that is an expansion", old(undefined, "$(node evil.js)")],
      ["a branch that is an option", old(undefined, "--evil")], ["another script", old().replace("feature-diff.sh", "other.sh")], ["another patch file", old().replace("P=specs/reports/security-scan.patch", "P=/tmp/x")],
      ["a scanner of its own", old("./gitleaks stdin --redact --no-banner")]]) {
      if (!WIN) { r = preOld(near, cmd); if (SAY.test(r.stderr) || SAY.test(report(near))) check(`a recipe with ${what} is not replaced by secret-scan.cjs`, false, r.stderr); }
      r = preOld(near, cmd, noBash);
      if (!(r.status === 2 && !stamped(near) && sawWhat() === null && /not run — it needs a shell/.test(r.stderr))) check(`a recipe with ${what} is refused`, false, `${r.status} ${r.stderr}`);
    }
    check("a recipe that is not word for word (a flag, a command around it, a computed branch, another script or file…) is a command like any other: never replaced, and without bash refused (exit 2, nothing scanned, no stamp)", !stamped(near));
    check("the kept patch does not move the stamp digest or the feature diff (specs/reports is outside both)", (() => {
      const before = L.treeDigest(leak); rmSync(join(leak, "specs", "reports", "security-scan.patch")); rmSync(join(leak, "specs", "reports", "security-scan.patch.added")); return before !== null && before === L.treeDigest(leak);
    })());
  }

  if (!HAS_SH) console.log("\nside by side with the shell recipe — skipped (no POSIX sh, or feature-diff.sh is gone)");
  else {
    section("side by side with the shell recipe of profile/schema/preflight.md");
    const recipe = `P=specs/reports/security-scan.patch; ${JSON.stringify(FDIFF_SH)} --default "$BR" --patch > "$P" || exit 2; grep '^+' "$P" > "$P.added"; gitleaks stdin --redact --no-banner < "$P.added" && rm -f "$P" "$P.added"`;
    const cases = [
      ["a clean feature", { "new.ts": "export const x = 1\n" }, {}, "main"],
      ["a leak in an untracked file", { "config.ts": "a\nSECRET_TOKEN=abc\n" }, {}, "main"],
      ["a removed secret", { "old.ts": "a\n" }, { "old.ts": "SECRET_TOKEN=x\na\n" }, "main"],
      ["a modified file with CRLF and an accent", { "é.txt": "une ligne\r\nSECRET_TOKEN=é\r\n" }, { "é.txt": "une ligne\r\n" }, "main"],
      ["an empty feature", {}, {}, "main"],
      ["no base", { "a.ts": "SECRET_TOKEN=1\n" }, {}, "nope"],
    ];
    for (const [what, files, committed, branch] of cases) {
      const a = repo(files, committed); const b = repo(files, committed);
      mkdirSync(join(a, "specs", "reports"), { recursive: true });
      rmSync(seen, { force: true });
      const sh = spawnSync("sh", ["-c", recipe], { cwd: a, env: { ...ENV, BR: branch, LC_ALL: "C" }, encoding: "utf8" });
      const shSaw = sawWhat();
      const mine = scan(b, ["gitleaks", "--default", branch]);
      const mineSaw = sawWhat();
      // on purpose: with no base the recipe left an empty security-scan.patch behind, the port leaves nothing
      const sameLeft = what === "no base" ? left(a).join() === "security-scan.patch" && left(b).length === 0 : left(a).join() === left(b).join();
      check(`${what}: same exit code (${sh.status}), ${what === "no base" ? "the scanner not run, no empty patch left by the port" : "same files left, the scanner read the same bytes"}`,
        mine.status === sh.status && sameLeft && (shSaw === null) === (mineSaw === null) && (!shSaw || shSaw.stdin.equals(mineSaw.stdin)) && (!shSaw || JSON.stringify(shSaw.argv) === JSON.stringify(mineSaw.argv)),
        `sh ${sh.status} [${left(a)}] ${shSaw && JSON.stringify(shSaw.stdin.toString())} / port ${mine.status} [${left(b)}] ${mineSaw && JSON.stringify(mineSaw.stdin.toString())} ${mine.stderr}`);
    }
  }

  section("a feature that changes what the scan can find: said, never a failure");
  {
    const notes = (r) => r.stderr.split("\n").filter((l) => /^secret-scan: note — /.test(l));
    const says = (what, files, committed, want, o = {}) => {
      const d = repo(files, committed); if (o.then) o.then(d);
      const r = scan(d, [o.scanner || "gitleaks", "--default", "main"], o.env);
      check(what, r.status === (o.status || 0) && notes(r).length === want.length && want.every((w, k) => w.test(notes(r)[k])), `${r.status} ${r.stderr}`);
    };
    says("an ordinary feature: no note", { "a.ts": "x\n" }, {}, []);
    says(".gitleaks.toml added", { ".gitleaks.toml": "[allowlist]\n" }, {}, [/\.gitleaks\.toml is changed by this feature/]);
    says(".gitleaks.toml changed, .gitleaksignore too", { ".gitleaks.toml": "b\n", ".gitleaksignore": "x\n" }, { ".gitleaks.toml": "a\n" }, [/\.gitleaks\.toml/, /\.gitleaksignore/]);
    says(".gitleaks.toml deleted", {}, { ".gitleaks.toml": "a\n" }, [/\.gitleaks\.toml is changed/], { then: (d) => rmSync(join(d, ".gitleaks.toml")) });
    says("the file GITLEAKS_CONFIG names", { "conf/leaks x.toml": "b\n" }, {}, [/conf\/leaks x\.toml is changed/], { env: { GITLEAKS_CONFIG: "conf/leaks x.toml" } });
    says("an inline gitleaks:allow, counted; the code it hides is still scanned", { "a.ts": "k = 1 // gitleaks:allow\nj = 2 // gitleaks:allow\nSECRET_TOKEN=1\n" }, {}, [/`gitleaks:allow` is added in a\.ts \(2 lines\)/], { status: 1 });
    says("one that was there already: no note", { "a.ts": "k = 1 // gitleaks:allow\nnew\n" }, { "a.ts": "k = 1 // gitleaks:allow\n" }, []);
    says("a line that sets GITLEAKS_CONFIG", { "ci.yml": "env: { GITLEAKS_CONFIG: x }\n" }, {}, [/GITLEAKS_CONFIG is named in ci\.yml/]);
    says("trufflehog has its own: trufflehog:ignore", { "a.ts": "k // trufflehog:ignore\nk // gitleaks:allow\n", ".gitleaks.toml": "x\n" }, {}, [/`trufflehog:ignore` is added in a\.ts/], { scanner: "trufflehog" });
  }
} finally {
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

if (failures) { console.error(`\ntest-secret-scan: ${failures} check(s) failed`); process.exit(1); }
console.log("\ntest-secret-scan: all checks passed");
