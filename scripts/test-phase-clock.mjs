#!/usr/bin/env node
// Behavioural tests for scripts/phase-clock.cjs — a phase's start epoch and its metrics line, one plain command
// each. The Node port of phase-clock.sh: the checks test-workflows.mjs runs on the .sh, here on every OS, then the
// two side by side while the .sh still exists.
//
//   node scripts/test-phase-clock.mjs

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const PC = join(root, "scripts", "phase-clock.cjs");
const SH = join(root, "scripts", "phase-clock.sh");
const require = createRequire(import.meta.url);

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

console.log("phase-clock.cjs");
if (spawnSync("git", ["--version"]).status !== 0) { console.log("  - skipped (git not found)"); process.exit(0); }

const outer = realpathSync(mkdtempSync(join(tmpdir(), "cohorte-pc-")));
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
Object.assign(env, { GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" });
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
  check("surfaces that are not a JSON object ⇒ exit 2", notObj.status === 2 && /surfaces must be a JSON object/.test(notObj.stderr), notObj.stderr);
  check("no surfaces at all ⇒ exit 2", pc(wt, "metrics", "feat-x", "fix").status === 2);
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

  // side by side with the .sh, while it exists (the switch-over removes it, and this block with it)
  if (process.platform !== "win32" && existsSync(SH)) {
    const sh = (cwd, ...a2) => spawnSync("sh", [SH, ...a2], { cwd, env, encoding: "utf8" });
    const norm = (s) => s.replace(/"ts":"[^"]+"/, '"ts":"T"').replace(/"seconds":\d+/, '"seconds":N').replace(/^\d+\n$/, "EPOCH\n");
    const cases = [["start", "par-1", "build"], ["metrics", "par-1", "build", '{"backend":"ok","web":"error"}'], ["metrics", "par-1", "review", '{"backend":"SHIP:0"}'],
      ["start", "../x", "fix"], ["start", "par-1", "Bad"], ["start", "", "fix"], ["metrics", "par-1", "build", "ok"], ["metrics", "par-1", "build"],
      ["fingerprint"], ["fingerprint", ""], ["fingerprint", "b", "a"], ["fingerprint", ...items], ["fingerprint", "x\ny", "a b", "-h"], ["fingerprint", "a", "a"]];
    const diffs = [];
    for (const c of cases) {
      const x = pc(wt, ...c); const y = sh(wt, ...c);
      if (x.status !== y.status || norm(x.stdout) !== norm(y.stdout) || x.stderr !== y.stderr) diffs.push(`${JSON.stringify(c)}: node ${x.status} ${JSON.stringify(x.stdout + x.stderr)} / sh ${y.status} ${JSON.stringify(y.stdout + y.stderr)}`);
    }
    check(`parity with phase-clock.sh: same exit code, stdout and stderr on ${cases.length} calls`, diffs.length === 0, diffs.join("\n      "));
    const shStart = sh(wt, "start", "par-2", "fix");
    const viaNode = pc(wt, "metrics", "par-2", "fix", "{}");
    check("a start written by the .sh is read by the port (a phase begun before the switch-over ends after it)", shStart.status === 0 && Number.isInteger(JSON.parse(viaNode.stdout).seconds), viaNode.stdout);
  } else console.log("  - parity with phase-clock.sh skipped (no POSIX sh, or the .sh is gone)");
} finally {
  rmSync(outer, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

if (failures) { console.error(`\ntest-phase-clock: ${failures} check(s) failed`); process.exit(1); }
console.log("\ntest-phase-clock: all checks passed");
