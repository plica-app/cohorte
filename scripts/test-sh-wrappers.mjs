#!/usr/bin/env node
// The scripts/<name>.sh wrappers, kept for ONE version: agents rendered into a project while the scripts were shell,
// and a stage running while cohorte is updated, still call `<core>/pipeline/scripts/<name>.sh` with the old
// arguments. Each one must hand them to <name>.cjs beside it, untouched, and pass its exit code on.
//
//   node scripts/test-sh-wrappers.mjs

import { spawnSync } from "node:child_process";
import { copyFileSync, symlinkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const scripts = fileURLToPath(new URL(".", import.meta.url));
if (process.platform === "win32") { console.log("test-sh-wrappers: skipped on Windows (the .sh wrappers are for macOS and Linux: Windows never had working shell scripts to keep alive)"); process.exit(0); }

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};
const NAMES = ["feature-diff", "journal-count", "kanban-move", "phase-clock", "preflight", "ship-check", "verify-run"];
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "cohorte-wrap-")));
try {
  const own = readdirSync(scripts).filter((f) => f.endsWith(".sh") && !/^(new|remove)-feature\.sh$/.test(f)).map((f) => f.slice(0, -3)).sort();
  check("there is one wrapper per script that used to be shell, and no other .sh", own.join() === NAMES.join(), own.join());
  // An install folder whose path holds a space and an accent, with a stand-in <name>.cjs that says what it was given.
  const dir = join(tmp, "cœur installé", "scripts"); mkdirSync(dir, { recursive: true });
  const elsewhere = join(tmp, "project"); mkdirSync(elsewhere);
  const args = ["auto", "", "a b", 'q"uo\'te', "$HOME", "*", "--patch", "é", "x\ny"];
  for (const n of NAMES) {
    const text = readFileSync(join(scripts, `${n}.sh`), "utf8");
    copyFileSync(join(scripts, `${n}.sh`), join(dir, `${n}.sh`));
    writeFileSync(join(dir, `${n}.cjs`), "process.stdin.setEncoding('utf8'); let i = ''; process.stdin.on('data', (c) => i += c).on('end', () => { console.log(JSON.stringify({ file: __filename, argv: process.argv.slice(2), cwd: process.cwd(), i })); process.exitCode = 7; });\n");
    const calls = [spawnSync("sh", [join(dir, `${n}.sh`), ...args], { cwd: elsewhere, input: "in", encoding: "utf8" }), spawnSync(join(dir, `${n}.sh`), args, { cwd: elsewhere, input: "in", encoding: "utf8" })];
    const ok = calls.every((r) => { try { const o = JSON.parse(r.stdout); return r.status === 7 && r.stderr === "" && o.file === join(dir, `${n}.cjs`) && JSON.stringify(o.argv) === JSON.stringify(args) && o.cwd === elsewhere && o.i === "in"; } catch { return false; } });
    check(`${n}.sh runs ${n}.cjs beside it: arguments, folder, stdin and exit code as given, nothing added on stderr`, ok, calls.map((r) => `${r.status} ${r.stdout} ${r.stderr} ${r.error || ""}`).join(" / "));
    // Called through symlinks: a relative one, one to a link, one in a folder that is a link, from another folder.
    const links = join(tmp, "my links"); mkdirSync(links, { recursive: true });
    symlinkSync(join("..", "cœur installé", "scripts", `${n}.sh`), join(links, `${n}-rel`));
    symlinkSync(join(links, `${n}-rel`), join(links, `${n}-abs`));
    if (n === NAMES[0]) symlinkSync(links, join(tmp, "folder"));
    const via = [join(links, `${n}-rel`), join(links, `${n}-abs`), join(tmp, "folder", `${n}-abs`), join("..", "my links", `${n}-rel`)].map((f) => spawnSync(f, args, { cwd: elsewhere, input: "in", encoding: "utf8" }));
    check(`${n}.sh called through a symlink finds ${n}.cjs all the same`, via.every((v) => { try { const o = JSON.parse(v.stdout); return v.status === 7 && realpathSync(o.file) === join(dir, `${n}.cjs`) && JSON.stringify(o.argv) === JSON.stringify(args); } catch { return false; } }), via.map((v) => `${v.status} ${v.stderr}`).join(" / "));
    check(`${n}.sh does without \`readlink -f\` (not on an older macOS)`, !/^[^#]*readlink -f/m.test(text));
    check(`${n}.sh is executable, and says it is deprecated and what to write`, (statSync(join(scripts, `${n}.sh`)).mode & 0o111) !== 0 && /DEPRECATED, kept for one version/.test(text) && text.includes("node <core>/pipeline/scripts/"), text);
    const usage = spawnSync(join(scripts, `${n}.sh`), ["--help"], { cwd: elsewhere, encoding: "utf8" });
    check(`…and the real one answers through it`, usage.status === 2 && usage.stderr.includes(`usage: ${n}.cjs`), `${usage.status} ${usage.stderr}`);
  }
} finally { rmSync(tmp, { recursive: true, force: true }); }
if (failures) { console.error(`\ntest-sh-wrappers: ${failures} check(s) failed`); process.exit(1); }
console.log("\ntest-sh-wrappers: all checks passed");
