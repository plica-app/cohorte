#!/usr/bin/env node
// Behavioural tests for scripts/phase-clock.cjs — a phase's start epoch and its metrics line, one plain command
// each.
//
//   node scripts/test-phase-clock.mjs

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const PC = join(root, "scripts", "phase-clock.cjs");
const require = createRequire(import.meta.url);

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

console.log("phase-clock.cjs");
if (spawnSync("git", ["--version"]).status !== 0) { console.log("  - skipped (git not found)"); process.exit(0); }

const outer = realpathSync.native(mkdtempSync(join(tmpdir(), "cohorte-pc-")));
const noConfig = join(outer, "empty.gitconfig"); writeFileSync(noConfig, ""); // (an empty file, not the null device: git for Windows cannot open `\\.\nul`)
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
Object.assign(env, { GIT_CONFIG_GLOBAL: noConfig, GIT_CONFIG_NOSYSTEM: "1" });
const g = (cwd, ...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, env, encoding: "utf8" });
const pc = (cwd, ...a) => spawnSync(process.execPath, [PC, ...a], { cwd, env, encoding: "utf8" });
const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return ""; } };

try {
  const main = join(outer, "my repo"); // a space in the path, as under C:\Users\Jane Doe
  mkdirSync(main);
  g(main, "init", "-q", "-b", "main");
  writeFileSync(join(main, "README"), "x\n");
  g(main, "add", "-A"); g(main, "commit", "-qm", "init");
  const wt = join(outer, "wt");
  g(main, "worktree", "add", "-q", "-b", "feat/x", wt);
  const sink = join(main, ".claude", "pipeline-metrics.jsonl");

  const st = pc(wt, "start", "feat-x", "fix");
  const startFile = join(wt, "specs", "reports", "feat-x.fix.start");
  check("start prints the epoch and writes it under the worktree's own specs/reports/",
    st.status === 0 && /^\d+\n$/.test(st.stdout) && read(startFile) === st.stdout && st.stderr === "", `${st.status} ${st.stdout} ${st.stderr}`);
  check("the epoch is now, in seconds", Math.abs(Number(st.stdout) - Date.now() / 1000) < 60, st.stdout);

  const m = pc(wt, "metrics", "feat-x", "fix", '{"backend":"ok"}');
  let parsed = null;
  try { parsed = JSON.parse(read(sink).trim().split("\n").pop()); } catch {}
  check("metrics appends ONE valid JSON line to the MAIN checkout's .claude/pipeline-metrics.jsonl",
    m.status === 0 && parsed && parsed.feature === "feat-x" && parsed.phase === "fix"
      && Number.isInteger(parsed.seconds) && parsed.seconds >= 0 && parsed.surfaces.backend === "ok", `${m.status} ${m.stderr} ${read(sink)}`);
  check("…prints that same line, and nothing lands in the worktree's .claude", m.stdout === read(sink) && !existsSync(join(wt, ".claude")), m.stdout);
  check("the line is byte for byte the .sh's shape: ts, feature, phase, seconds, surfaces as given",
    /^\{"ts":"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ","feature":"feat-x","phase":"fix","seconds":\d+,"surfaces":\{"backend":"ok"\}\}\n$/.test(m.stdout), m.stdout);

  const none = pc(wt, "metrics", "feat-x", "review", '{"backend":"SHIP:0"}');
  check("no start file ⇒ seconds null, not a made-up 0", none.status === 0 && /"seconds":null/.test(none.stdout), none.stdout);
  check("a second metrics line is appended, the first kept", read(sink).split("\n").filter(Boolean).length === 2 && read(sink).endsWith("\n") && !read(sink).includes("\r"));

  const bad = pc(wt, "start", "../x", "fix");
  check("a feature id that is not a slug ⇒ exit 2, with the reason, nothing written", bad.status === 2 && bad.stderr === "phase-clock: feature id must be a slug: '../x'\n" && bad.stdout === "", bad.stderr);
  for (const id of ["nul", "CON", "aux.v2", "com1", "feat."]) {
    const r = pc(wt, "start", id, "fix");
    if (r.status !== 2 || !r.stderr.startsWith(`phase-clock: feature id cannot name a file: '${id}' — `) || r.stdout !== "" || existsSync(join(wt, "specs", "reports", `${id}.fix.start`))) { check(`a feature id Windows cannot hold as a file name (${id}) ⇒ exit 2 on every OS`, false, `${r.status} ${r.stderr}`); break; }
    if (id === "feat.") check("a feature id Windows cannot hold as a file name (nul, CON, aux.v2, com1, feat.) ⇒ exit 2 on every OS, with the reason, nothing written", /NUL is a device name on Windows/.test(pc(wt, "start", "nul", "fix").stderr));
  }
  check("…a name that only looks like one (console, nulls, com0) is an id like any other", ["console", "nulls", "com0"].every((id) => pc(wt, "start", id, "fix").status === 0));
  const badPhase = pc(wt, "start", "feat-x", "Fix It");
  check("a phase that is not a lowercase word ⇒ exit 2", badPhase.status === 2 && badPhase.stderr === "phase-clock: phase must be a lowercase word: 'Fix It'\n", badPhase.stderr);
  const notObj = pc(wt, "metrics", "feat-x", "fix", "ok");
  check("surfaces that are not a JSON object ⇒ exit 2", notObj.status === 2 && /surfaces must be .*JSON object/.test(notObj.stderr), notObj.stderr);
  check("no surfaces at all ⇒ exit 2", pc(wt, "metrics", "feat-x", "fix").status === 2);
  const last = () => JSON.parse(read(sink).trim().split("\n").pop());
  // PowerShell 5.1 takes the double quotes out of a program's argument: '{"backend":"ok"}' arrives as {backend:ok}
  const words = pc(wt, "metrics", "feat-x", "fix", "backend=ok", "web app=SHIP:3", "api=a=b");
  check("surfaces as `<surface>=<result>` words, the form both shells pass whole", words.status === 0
    && JSON.stringify(last().surfaces) === '{"backend":"ok","web app":"SHIP:3","api":"a=b"}' && !("tokens" in last()), words.stdout + words.stderr);
  check("…a word that is not a pair, or a broken JSON object ⇒ exit 2, nothing written", ["backend", "=ok", "{backend:a=b}"].every((w) => pc(wt, "metrics", "feat-x", "fix", "a=b", w).status === 2
    && pc(wt, "metrics", "feat-x", "fix", w).status === 2) && last().surfaces.api === "a=b");
  const counted = pc(wt, "metrics", "feat-x", "review", "backend=dead", "--tokens", "120", "--since", String(Math.floor(Date.now() / 1000) - 30));
  check("--tokens and --since: the caller's own count and start", counted.status === 0 && last().tokens === 120 && last().seconds >= 30 && last().seconds < 90 && last().surfaces.backend === "dead", counted.stdout + counted.stderr);
  pc(wt, "start", "feat-x", "review");
  check("…an unknown start is null, never the file an earlier round left", pc(wt, "metrics", "feat-x", "review", "a=b", "--since", "unknown").status === 0 && last().seconds === null, read(sink));
  check("…a token count that is not a number ⇒ exit 2", pc(wt, "metrics", "feat-x", "review", "a=b", "--tokens", "many").status === 2);

  const iso = pc(wt, "now");
  check("now prints the date the lines hold", iso.status === 0 && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ\n$/.test(iso.stdout) && Math.abs(Date.parse(iso.stdout.trim()) - Date.now()) < 60000, iso.stdout);

  const verdictFile = join(wt, "specs", "reports", "feat-x.verdict.json");
  const blocking = ["web|b.ts|it's $HOME", "api|a.ts|one"];
  writeFileSync(verdictFile, JSON.stringify({ id: "feat-x", ts: "", verdict: "BLOCK", blocking_items: blocking, fingerprint: "" }, null, 2));
  const sealed = pc(wt, "seal", "feat-x");
  const after = JSON.parse(read(verdictFile));
  check("seal writes verdict.json's ts and fingerprint, the same as fingerprint's, and keeps the rest and its order", sealed.status === 0 && Object.keys(after).join() === "id,ts,verdict,blocking_items,fingerprint"
    && /^\d{4}-.*Z$/.test(after.ts) && `${after.fingerprint}\n` === pc(wt, "fingerprint", ...blocking).stdout && after.verdict === "BLOCK" && read(verdictFile).includes('\n  "id"'), read(verdictFile) + sealed.stderr);
  writeFileSync(verdictFile, '{"id":"feat-x","ts":"","aborted":"preflight","verdict":"BLOCK","blocking":null}');
  check("…an aborted verdict has no items: the date only", pc(wt, "seal", "feat-x").status === 0 && !("fingerprint" in JSON.parse(read(verdictFile))) && JSON.parse(read(verdictFile)).ts.length === 20);
  writeFileSync(verdictFile, "{not json");
  check("…no verdict.json, or one that does not parse ⇒ exit 2, left as it is", pc(wt, "seal", "feat-x").status === 2 && read(verdictFile) === "{not json" && pc(wt, "seal", "feat-y").status === 2 && !existsSync(join(wt, "specs", "reports", "feat-y.verdict.json")));

  const reports = join(wt, "specs", "reports");
  mkdirSync(join(reports, "feat-z.verify"), { recursive: true });
  const mine = ["feat-z.md", "feat-z.verdict.json", "feat-z-brainstorm.md", "feat-z.verify/smoke.log"];
  const others = ["feat-z2.md", "feat.md", "feat-z-notes.md", "pr-1.md"];
  for (const f of [...mine, ...others]) writeFileSync(join(reports, f), "x");
  const cleared = pc(wt, "clear", "feat-z");
  check("clear removes the feature's own reports and its .verify folder, nobody else's", cleared.status === 0 && cleared.stdout === "cleared 4 file(s) of feat-z from specs/reports/\n"
    && !mine.some((f) => existsSync(join(reports, f))) && !existsSync(join(reports, "feat-z.verify")) && others.every((f) => existsSync(join(reports, f))), cleared.stdout + cleared.stderr);
  check("…nothing to clear is not an error; an id that is a path is refused", pc(wt, "clear", "feat-z").stdout.startsWith("cleared 0 ") && pc(wt, "clear", "../x").status === 2);

  const usage = pc(wt, "stop", "feat-x", "fix");
  check("an unknown mode, or none ⇒ the usage on stderr, exit 2", usage.status === 2 && /^usage: phase-clock\.cjs start <feature-id> <phase>\n/.test(usage.stderr) && pc(wt).status === 2, usage.stderr);

  // fixed in the port
  const before = read(sink);
  const stripped = pc(wt, "metrics", "feat-x", "fix", "{backend:ok}");
  check("braces around something that is not JSON (what a Windows shell leaves of the quotes) ⇒ exit 2, the sink untouched — the .sh appended it",
    stripped.status === 2 && read(sink) === before, `${stripped.status} ${read(sink)}`);
  check("a JSON array is not an object ⇒ exit 2", pc(wt, "metrics", "feat-x", "fix", '["a"]').status === 2 && read(sink) === before);
  const multi = pc(wt, "metrics", "feat-x", "fix", '{\n  "backend": "ok",\r\n  "web": "error"\n}');
  check("surfaces spread over several lines is still ONE line in the sink", multi.status === 0 && multi.stdout.trim().split("\n").length === 1 && JSON.parse(multi.stdout).surfaces.web === "error", multi.stdout);

  // edge cases of the contract
  writeFileSync(startFile, "\uFEFF1700000000\r\n");
  const crlf = pc(wt, "metrics", "feat-x", "fix", "{}");
  check("a start file saved with a BOM and CRLF is still read", crlf.status === 0 && JSON.parse(crlf.stdout).seconds > 1000 && JSON.parse(crlf.stdout).surfaces && true, crlf.stdout);
  const sub = join(main, "packages", "api"); mkdirSync(sub, { recursive: true });
  const fromSub = pc(sub, "start", "feat-y", "build");
  check("start is relative to where it is run, as the .sh was", fromSub.status === 0 && read(join(sub, "specs", "reports", "feat-y.build.start")) === fromSub.stdout);
  const plain = join(outer, "not-a-repo"); mkdirSync(plain);
  const out = pc(plain, "metrics", "feat-z", "build", '{"a":"ok"}');
  check("outside a git repository the sink is the current folder's .claude", out.status === 0 && read(join(plain, ".claude", "pipeline-metrics.jsonl")) === out.stdout, `${out.status} ${out.stderr}`);

  // fingerprint (audit AUTOPILOT-NOTE-VS-COMPOUND-COMMANDS): one plain command, the bytes of the old pipe —
  // sha256 over the items sorted bytewise, one per line, first 16 hex chars.
  const items = ["web|apps/web/b.tsx|z last", "backend|apps/api/a.ts|it's missing auth", "Zed|é|x", "é|a"];
  const want = createHash("sha256").update([...items].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y))).join("\n") + "\n").digest("hex").slice(0, 16);
  const fp = pc(wt, "fingerprint", ...items);
  check("fingerprint prints 16 hex chars of sha256 over the sorted items", fp.status === 0 && fp.stdout === `${want}\n` && fp.stderr === "", `${fp.status} ${fp.stdout} ${fp.stderr} want ${want}`);
  check("…the known value of two items, so the rule cannot drift with its test", pc(wt, "fingerprint", "b", "a").stdout === "911169ddaaf146af\n");
  check("…the same whatever order the items come in", pc(wt, "fingerprint", ...[...items].reverse()).stdout.trim() === want);
  const fp0 = pc(wt, "fingerprint");
  check("fingerprint of an empty list is the empty string", fp0.status === 0 && fp0.stdout === "\n", `${fp0.status} ${fp0.stdout}`);
  check("an item that looks like an option is an item", /^[0-9a-f]{16}\n$/.test(pc(wt, "fingerprint", "-h").stdout));

  // in process: main(argv, io) returns the exit code — a fixed clock makes the arithmetic exact
  const { main: run } = require("./phase-clock.cjs");
  const io = (now) => { const o = { cwd: wt, text: "", errText: "", now: () => now }; o.out = (s) => { o.text += s; }; o.err = (s) => { o.errText += s; }; return o; };
  const a = io(1_800_000_000_000); const b = io(1_800_000_083_900);
  check("main() is callable in process and returns the exit code", run(["start", "feat-t", "build"], a) === 0 && a.text === "1800000000\n" && run(["nope"], io(0)) === 2);
  check("seconds = now − start, whole seconds; ts is UTC to the second", run(["metrics", "feat-t", "build", '{"a":"ok"}'], b) === 0
    && b.text === '{"ts":"2027-01-15T08:01:23Z","feature":"feat-t","phase":"build","seconds":83,"surfaces":{"a":"ok"}}\n', b.text);

} finally {
  rmSync(outer, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

if (failures) { console.error(`\ntest-phase-clock: ${failures} check(s) failed`); process.exit(1); }
console.log("\ntest-phase-clock: all checks passed");
