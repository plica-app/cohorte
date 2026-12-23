#!/usr/bin/env node
// Behavioural tests for scripts/feature-diff.cjs — the diff every review, self-diff and freshness stamp reads.
// The Node port of feature-diff.sh: the checks test-workflows.mjs and test-e2e.mjs run on the .sh, here on every
// OS, then what the port fixes and what Windows changes, then the two side by side while the .sh still exists.
//
//   node scripts/test-feature-diff.mjs

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const FD = join(root, "scripts", "feature-diff.cjs");
const SH = join(root, "scripts", "feature-diff.sh");
const require = createRequire(import.meta.url);

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

console.log("feature-diff.cjs");
if (spawnSync("git", ["--version"]).status !== 0) { console.log("  - skipped (git not found)"); process.exit(0); }

const outer = realpathSync(mkdtempSync(join(tmpdir(), "cohorte-fd-")));
// A clean environment: no inherited GIT_* (a hook or CI can export GIT_INDEX_FILE / GIT_DIR, which would point
// every call below at someone else's repo), no user config. And a private temp folder, to see what is left in it.
const scratch = join(outer, "tmp"); mkdirSync(scratch);
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
Object.assign(env, { GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1", TMPDIR: scratch, TEMP: scratch, TMP: scratch });
const gIn = (cwd, ...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd, env, encoding: "utf8" });
const fdIn = (cwd, ...a) => spawnSync(process.execPath, [FD, ...a], { cwd, env, encoding: "utf8" });
const fdRaw = (cwd, ...a) => spawnSync(process.execPath, [FD, ...a], { cwd, env, maxBuffer: 1 << 28 });
const putIn = (cwd, rel, body) => { mkdirSync(dirname(join(cwd, rel)), { recursive: true }); writeFileSync(join(cwd, rel), body); };
const sha16 = (buf) => createHash("sha256").update(buf).digest("hex").slice(0, 16);
const USAGE = "usage: feature-diff.cjs (--default <branch> | --base <sha>) (--base-only|--numstat|--name-only|--patch|--digest) [--out <specs/reports/file>] [-- <pathspec>...]\n";

try {
  // The repo sits in a folder with a space and an accent, as under C:\Users\Zoé Martin.
  const dir = join(outer, "mon dépôt"); mkdirSync(dir);
  const g = (...a) => gIn(dir, ...a);
  const fd = (...a) => fdIn(dir, ...a);
  const put = (rel, body) => putIn(dir, rel, body);

  // ── the cases of test-workflows.mjs, one for one ──────────────────────────────────────────────────────────────
  g("init", "-q", "-b", "main");
  put("apps/api/a.ts", "a\n"); put("README", "x\n"); put("specs/.keep", "");
  g("add", "-A"); g("commit", "-qm", "init");
  g("switch", "-qc", "feat/x");
  // main advances AFTER the branch point: its new file must not read as a deletion.
  g("switch", "-q", "main"); put("mainonly.txt", "m\n"); g("add", "mainonly.txt");
  g("commit", "-qm", "main2"); g("switch", "-q", "feat/x");

  // An adds-only feature first: the case that used to produce an EMPTY diff.
  put("apps/api/new.ts", "new\n"); put("apps/web/w.tsx", "w\n");
  put("specs/feat-x.md", "spec\n"); put(".claude/preflight.ok", "1 2 3\n");
  const snap = () => g("ls-files", "-s").stdout + "|" + g("status", "--porcelain").stdout;
  const before = snap();
  const num = fd("--default", "main", "--numstat");
  const paths = num.stdout.trim().split("\n").map((l) => l.split("\t")[2]).filter(Boolean);
  check("adds-only feature ⇒ a NON-empty diff listing the new files",
    num.status === 0 && paths.includes("apps/api/new.ts") && paths.includes("apps/web/w.tsx"), JSON.stringify([num.status, num.stdout, num.stderr]));
  check("…as `<added>\\t<deleted>\\t<path>` lines ending in LF, nothing on stderr", num.stdout === "1\t0\tapps/api/new.ts\n1\t0\tapps/web/w.tsx\n" && num.stderr === "", JSON.stringify(num.stdout + num.stderr));
  check("base is the merge-base: main's new file is not a phantom deletion", !paths.includes("mainonly.txt"), num.stdout);
  check(".claude and specs never enter the diff", !paths.some((p) => p.startsWith(".claude") || p.startsWith("specs")), num.stdout);
  const patch = fd("--default", "main", "--patch", "--", "apps/api");
  check("a surface-scoped patch carries the untracked file's hunk",
    patch.status === 0 && /\+\+\+ b\/apps\/api\/new\.ts/.test(patch.stdout) && !/apps\/web/.test(patch.stdout), patch.stdout.slice(0, 200));
  const none = fd("--default", "main", "--numstat", "--", "apps/none");
  check("a surface path that does not exist yet ⇒ empty diff, exit 0 (not a failure)", none.status === 0 && none.stdout === "", JSON.stringify(none));
  const names = fd("--default", "main", "--name-only");
  check("--name-only: one changed path per line", names.status === 0 && names.stdout === "apps/api/new.ts\napps/web/w.tsx\n", names.stdout);

  // A staged edit in the human's real index must survive the run, bit for bit.
  put("apps/api/a.ts", "staged\n"); g("add", "apps/api/a.ts"); put("apps/api/a.ts", "staged then edited\n");
  const before2 = snap();
  const num2 = fd("--default", "main", "--numstat");
  check("a modified tracked file is in the diff (working-tree content)", /^1\t1\tapps\/api\/a\.ts$/m.test(num2.stdout), num2.stdout);
  check("…the working-tree content, not the staged one", /\+staged then edited/.test(fd("--default", "main", "--patch").stdout));
  check("the real index and the untracked set are untouched", snap() === before2 && before !== before2, "index or status changed under feature-diff.cjs");

  const baseOnly = fd("--default", "main", "--base-only");
  const base = baseOnly.stdout.trim();
  check("--base-only prints the merge-base sha and nothing else",
    baseOnly.status === 0 && baseOnly.stdout === `${g("merge-base", "main", "HEAD").stdout.trim()}\n` && /^[0-9a-f]{40,64}$/.test(base), baseOnly.stdout);
  const d1 = fd("--default", "main", "--digest").stdout.trim();
  const d2 = fd("--base", base, "--digest").stdout.trim();
  check("--digest is 16 hex and identical through --default and --base <merge-base>", /^[0-9a-f]{16}$/.test(d1) && d1 === d2, `${d1} vs ${d2}`);
  check("--digest is sha256 over the patch, git's bytes (no rename in this tree, so --patch prints what is hashed)", d1 === sha16(fdRaw(dir, "--default", "main", "--patch").stdout), d1);
  put("apps/api/another.ts", "x\n");
  check("--digest moves when an untracked file appears (the freshness stamp sees new files)", fd("--base", base, "--digest").stdout.trim() !== d1);
  const noBranch = fd("--default", "no-such-branch", "--numstat");
  check("an unresolvable base ⇒ exit 3, never an empty 'clean' diff",
    noBranch.status === 3 && noBranch.stdout === "" && noBranch.stderr === "feature-diff: no merge-base between HEAD and no-such-branch (nor origin/no-such-branch)\n", JSON.stringify(noBranch.stderr));
  const noSource = fd("--numstat");
  check("a usage error ⇒ exit 2, the usage on stderr", noSource.status === 2 && noSource.stderr === USAGE && noSource.stdout === "", noSource.stderr);

  // ── the cases of test-e2e.mjs ─────────────────────────────────────────────────────────────────────────────────
  const plain = fd("--default", "main", "--numstat");
  const outTo = fd("--default", "main", "--numstat", "--out", "specs/reports/n.txt");
  check("--out writes the same answer under specs/reports/ and prints only its path (COH-58)",
    outTo.status === 0 && outTo.stdout === `specs/reports/n.txt · ${plain.stdout.split("\n").length - 1} lines\n` && readFileSync(join(dir, "specs/reports/n.txt"), "utf8") === plain.stdout, JSON.stringify(outTo));
  for (const bad of ["x.txt", "specs/reports/../../x.txt", join(outer, "x.txt"), "specs/reports/"]) {
    const r = fd("--default", "main", "--numstat", "--out", bad);
    check(`…--out ${bad.startsWith(outer) ? "<an absolute path elsewhere>" : bad} is refused`,
      r.status === 2 && r.stdout === "" && r.stderr === "feature-diff: --out takes a file under specs/reports/ of this checkout\n", JSON.stringify(r));
  }
  check("…and nothing was written by the refused calls", !existsSync(join(dir, "x.txt")) && !existsSync(join(outer, "x.txt")));
  check("the freshness digest is a stable hash", fd("--default", "main", "--digest").stdout === fd("--default", "main", "--digest").stdout);

  // ── the rest of the contract ──────────────────────────────────────────────────────────────────────────────────
  const outPatch = fd("--default", "main", "--patch", "--out", "specs/reports/deep/er/x.api.diff", "--", "apps/api");
  check("--out creates the folders under specs/reports/, and the file is the patch byte for byte",
    outPatch.status === 0 && readFileSync(join(dir, "specs/reports/deep/er/x.api.diff")).equals(fdRaw(dir, "--default", "main", "--patch", "--", "apps/api").stdout), outPatch.stderr);
  const outDigest = fd("--default", "main", "--digest", "--out", "specs/reports/d.txt");
  check("--digest --out: the digest in the file, `<path> · 1 lines` on stdout", outDigest.stdout === "specs/reports/d.txt · 1 lines\n" && /^[0-9a-f]{16}\n$/.test(readFileSync(join(dir, "specs/reports/d.txt"), "utf8")), outDigest.stdout);
  const outBase = fd("--default", "main", "--base-only", "--out", "specs/reports/b.txt");
  check("--base-only --out: the sha in the file, the bare path on stdout", outBase.status === 0 && outBase.stdout === "specs/reports/b.txt\n" && readFileSync(join(dir, "specs/reports/b.txt"), "utf8") === `${base}\n`, outBase.stdout);
  const outAbs = fd("--default", "main", "--numstat", "--out", join(dir, "specs", "reports", "abs.txt"));
  check("--out as an absolute path into this checkout is accepted and printed relative", outAbs.status === 0 && /^specs\/reports\/abs\.txt · \d+ lines\n$/.test(outAbs.stdout), JSON.stringify(outAbs));
  writeFileSync(join(dir, "specs/reports/old.txt"), "an old answer\n");
  const stale = fd("--default", "no-such-branch", "--numstat", "--out", "specs/reports/old.txt");
  check("a run that fails after --out was accepted leaves an EMPTY file, never the old answer", stale.status === 3 && stale.stdout === "" && readFileSync(join(dir, "specs/reports/old.txt"), "utf8") === "", JSON.stringify(stale));
  const sub = fdIn(join(dir, "apps", "api"), "--default", "main", "--numstat", "--out", "specs/reports/sub.txt", "--", "apps/web");
  check("run from a subfolder: pathspecs and --out are relative to the top folder", sub.status === 0 && readFileSync(join(dir, "specs/reports/sub.txt"), "utf8") === "1\t0\tapps/web/w.tsx\n", JSON.stringify(sub));

  const twoModes = fd("--default", "main", "--numstat", "--patch");
  check("two modes ⇒ usage, exit 2", twoModes.status === 2 && twoModes.stderr === USAGE);
  const both = fd("--default", "main", "--base", base, "--numstat");
  check("--default AND --base ⇒ usage, exit 2", both.status === 2 && both.stderr === USAGE);
  const unknown = fd("--default", "main", "--stat");
  check("an unknown argument is named, then the usage, exit 2", unknown.status === 2 && unknown.stderr === `feature-diff: unknown argument --stat\n${USAGE}`, unknown.stderr);
  for (const flag of ["--default", "--base", "--out"]) {
    const r = spawnSync(process.execPath, [FD, "--numstat", flag], { cwd: dir, env, encoding: "utf8", timeout: 60000 });
    check(`${flag} as the last argument, its value missing ⇒ usage, exit 2 (no hang)`, r.status === 2 && r.stderr === USAGE, JSON.stringify([r.status, r.signal, r.stderr]));
  }
  const notRepo = join(outer, "not a repo"); mkdirSync(notRepo);
  const outside = fdIn(notRepo, "--default", "main", "--numstat");
  check("outside a git work tree ⇒ exit 3, with the reason", outside.status === 3 && outside.stderr === "feature-diff: not inside a git work tree\n", JSON.stringify(outside));
  check("…but a usage error is still a usage error there", fdIn(notRepo, "--numstat").status === 2);

  // ── fixed in the port ─────────────────────────────────────────────────────────────────────────────────────────
  const badSpec = fd("--default", "main", "--digest", "--", ":(nosuchmagic)x");
  check("--digest when git diff itself fails ⇒ exit 3 and no digest — the .sh printed the hash of an empty patch, exit 0",
    badSpec.status === 3 && badSpec.stdout === "" && /nosuchmagic/.test(badSpec.stderr), JSON.stringify(badSpec));
  const badSpecOut = fd("--default", "main", "--digest", "--out", "specs/reports/bad.txt", "--", ":(nosuchmagic)x");
  check("…and with --out, no `<path> · n lines`, the file left empty", badSpecOut.status === 3 && badSpecOut.stdout === "" && readFileSync(join(dir, "specs/reports/bad.txt"), "utf8") === "", JSON.stringify(badSpecOut));
  const badNum = fd("--default", "main", "--numstat", "--", ":(nosuchmagic)x");
  check("the other modes pass git's own exit code on, as the .sh did", badNum.status === 128 && badNum.stdout === "", JSON.stringify(badNum));
  const badBase = fd("--base", "deadbeefdeadbeef", "--numstat");
  check("--base that is not a commit ⇒ exit 3, and the message NAMES it (the .sh printed an empty name)",
    badBase.status === 3 && badBase.stderr === "feature-diff: base deadbeefdeadbeef is not a commit in this repo\n", badBase.stderr);

  // ── what Windows changes: names, line ends, encodings, paths ──────────────────────────────────────────────────
  put("apps/web/été à la plage/naïve file.ts", "export const été = 1;\n");
  put("apps/web/crlf.txt", "one\r\ntwo\r\n");
  put("apps/web/bom.ts", "\uFEFFexport {};\n");
  put("apps/web/latin1.txt", Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a])); // "café" in Latin-1: not valid UTF-8
  put("apps/web/blob.bin", Buffer.from([0, 1, 2, 255, 254, 0, 10, 13]));
  const intl = fd("--default", "main", "--name-only", "--", "apps/web");
  check("a path with spaces and non-ASCII letters is printed as it is, never quoted or escaped",
    intl.status === 0 && intl.stdout.normalize("NFC").split("\n").includes("apps/web/été à la plage/naïve file.ts"), intl.stdout);
  const scoped = fd("--default", "main", "--numstat", "--", "apps/web/été à la plage");
  check("…and works as a pathspec", scoped.status === 0 && /^1\t0\tapps\/web\/.*na.+ve file\.ts\n$/.test(scoped.stdout), JSON.stringify(scoped));
  const raw = fdRaw(dir, "--default", "main", "--patch");
  const rawDigest = fd("--default", "main", "--digest").stdout.trim();
  check("the patch reaches stdout as git's bytes: a Latin-1 file is not re-encoded, CRLF and the BOM are kept",
    raw.status === 0 && raw.stdout.includes(Buffer.from([0x2b, 0x63, 0x61, 0x66, 0xe9, 0x0a])) && raw.stdout.includes(Buffer.from("+one\r\n")) && raw.stdout.includes(Buffer.from("+\uFEFFexport {};\n")));
  check("…and the digest is the hash of those bytes", rawDigest === sha16(raw.stdout), rawDigest);
  const outRaw = fd("--default", "main", "--patch", "--out", "specs/reports/raw.diff");
  const onDisk = readFileSync(join(dir, "specs/reports/raw.diff"));
  check("--out holds the same bytes, and the line count is its count of LF",
    onDisk.equals(raw.stdout) && outRaw.stdout === `specs/reports/raw.diff · ${onDisk.filter((b) => b === 10).length} lines\n`, outRaw.stdout);
  check("a binary file is in the patch as a binary hunk", /GIT binary patch/.test(raw.stdout.toString("latin1")));
  if (process.platform === "win32") {
    const back = fd("--default", "main", "--numstat", "--out", "specs\\reports\\back.txt");
    check("--out with backslashes is accepted on Windows and printed with /", back.status === 0 && /^specs\/reports\/back\.txt · /.test(back.stdout), JSON.stringify(back));
  } else {
    const back = fd("--default", "main", "--numstat", "--out", "specs\\reports\\back.txt");
    check("a backslash is a file-name character off Windows: `specs\\reports\\x` is not under specs/reports/", back.status === 2, JSON.stringify(back));
  }
  const { caseInsensitive } = require("./lib/index.cjs");
  if (caseInsensitive(dir)) {
    const shout = fd("--default", "main", "--numstat", "--out", join(dir.toUpperCase(), "specs", "reports", "case.txt"));
    check("on a disk that ignores case, the checkout spelled in another case is still this checkout", shout.status === 0 && /^specs\/reports\/case\.txt · /.test(shout.stdout), JSON.stringify(shout));
  } else console.log("  - other-case spelling of the checkout skipped (this disk honours case)");

  // symlinks: a link needs a privilege on Windows, so these run where one can be made
  let links = true;
  try { symlinkSync(dir, join(outer, "alias"), "junction"); } catch { links = false; }
  if (links) {
    const viaLink = fd("--default", "main", "--numstat", "--out", join(outer, "alias", "specs", "reports", "via.txt"));
    check("--out through another spelling of the checkout (a link to it) is accepted — the .sh compared strings", viaLink.status === 0 && viaLink.stdout.startsWith("specs/reports/via.txt · "), JSON.stringify(viaLink));
    const fromLink = fdIn(join(outer, "alias"), "--default", "main", "--numstat", "--out", "specs/reports/from.txt");
    check("run from a linked spelling of the checkout", fromLink.status === 0 && existsSync(join(dir, "specs/reports/from.txt")), JSON.stringify(fromLink));
    const elsewhere = join(outer, "elsewhere"); mkdirSync(elsewhere);
    let fileLink = true;
    try { writeFileSync(join(elsewhere, "target.txt"), "keep\n"); symlinkSync(join(elsewhere, "target.txt"), join(dir, "specs/reports/link.txt"), "file"); } catch { fileLink = false; }
    if (fileLink) {
      const sl = fd("--default", "main", "--numstat", "--out", "specs/reports/link.txt");
      check("--out that is a symlink ⇒ exit 2, its target untouched", sl.status === 2 && sl.stderr === "feature-diff: --out is a symlink\n" && readFileSync(join(elsewhere, "target.txt"), "utf8") === "keep\n", JSON.stringify(sl));
    } else console.log("  - --out as a file symlink skipped (no right to create one)");
    symlinkSync(elsewhere, join(dir, "specs/reports/away"), "junction");
    const away = fd("--default", "main", "--numstat", "--out", "specs/reports/away/x.txt");
    check("a folder of specs/reports that leads outside the checkout ⇒ exit 2, nothing written there",
      away.status === 2 && away.stderr === "feature-diff: specs/reports leads outside this checkout\n" && !existsSync(join(elsewhere, "x.txt")), JSON.stringify(away));
    const deeper = fd("--default", "main", "--numstat", "--out", "specs/reports/away/made/here/x.txt");
    check("…and no folder is made there first (the .sh ran mkdir -p through the link, then refused)",
      deeper.status === 2 && deeper.stderr === "feature-diff: specs/reports leads outside this checkout\n" && !existsSync(join(elsewhere, "made")), JSON.stringify([deeper.status, deeper.stderr, readdirSync(elsewhere)]));
  } else console.log("  - symlink cases skipped (no right to create one)");
  const noTmp = join(outer, "no such folder");
  const tmpless = spawnSync(process.execPath, [FD, "--default", "main", "--numstat"], { cwd: dir, env: { ...env, TMPDIR: noTmp, TEMP: noTmp, TMP: noTmp }, encoding: "utf8" });
  check("a temp folder that cannot be created ⇒ exit 3 and one line, not a stack trace", tmpless.status === 3 && tmpless.stdout === "" && /^feature-diff: cannot create a temporary folder: \w+\n$/.test(tmpless.stderr), JSON.stringify(tmpless.stderr));

  // ── the throwaway index ───────────────────────────────────────────────────────────────────────────────────────
  check("nothing is left in the temp folder: the throwaway index is removed on success, refusal and failure", readdirSync(scratch).length === 0, readdirSync(scratch).join(" "));
  const gitDir = g("rev-parse", "--absolute-git-dir").stdout.trim();
  writeFileSync(join(gitDir, "index.lock"), "");
  const locked = fd("--default", "main", "--numstat");
  check("a real index that is LOCKED (another git running, or a lock left by a crash) does not stop the diff: it is only read", locked.status === 0 && locked.stdout === fd("--default", "main", "--numstat").stdout && existsSync(join(gitDir, "index.lock")), JSON.stringify(locked.stderr));
  rmSync(join(gitDir, "index.lock"));
  const snap3 = snap();
  fd("--default", "main", "--patch"); fd("--default", "main", "--digest");
  check("…and the real index is still untouched after every mode", snap() === snap3);
  g("add", "-A"); put("apps/api/a.ts", "racy 1\n"); g("add", "apps/api/a.ts"); put("apps/api/a.ts", "racy 2\n");
  check("an edit made right after `git add` is seen", /\+racy 2/.test(fd("--default", "main", "--patch", "--", "apps/api/a.ts").stdout));
  // (The copied index keeps the real one's mtime for git's racy-entry check. No check here can fail on it: when git
  // wrongly trusts a racy entry, `git diff --cached` reads that file from the working tree anyway and prints the
  // right content.)
  g("reset", "-q");

  // A fleet worktree branches off origin/<default>, and the local default can lag it:
  // the newer of the two merge-bases must win, or the remote's commits read as the feature's.
  g("add", "-A"); g("commit", "-qm", "wip");
  g("update-ref", "refs/remotes/origin/main", "main");
  g("switch", "-qc", "feat/y", "origin/main");
  g("branch", "-f", "main", "main~1");
  put("apps/api/y.ts", "y\n");
  const ny = fd("--default", "main", "--numstat");
  check("local default behind origin/<default> ⇒ the remote merge-base wins (no phantom adds)",
    ny.status === 0 && /apps\/api\/y\.ts/.test(ny.stdout) && !/mainonly\.txt/.test(ny.stdout), ny.stdout);
  check("only origin/<default> exists (no local branch) ⇒ its merge-base", (() => {
    g("update-ref", "refs/remotes/origin/trunk", "origin/main");
    const r = fd("--default", "trunk", "--base-only");
    return r.status === 0 && r.stdout.trim() === g("rev-parse", "origin/main").stdout.trim();
  })());

  // a linked worktree has its own index, elsewhere than <top>/.git/index
  const wt = join(outer, "wt linked");
  g("worktree", "add", "-q", "-b", "feat/w", wt, "origin/main");
  putIn(wt, "apps/api/w.ts", "w\n");
  const inWt = fdIn(wt, "--default", "main", "--numstat");
  check("in a linked worktree: its own index is the seed, its untracked file is in the diff", inWt.status === 0 && inWt.stdout === "1\t0\tapps/api/w.ts\n", JSON.stringify(inWt));

  // no index at all (a fresh clone --no-checkout, or an index removed): seeded from HEAD, or empty
  const bare = join(outer, "fresh"); mkdirSync(bare);
  gIn(bare, "init", "-q", "-b", "main");
  putIn(bare, "a.txt", "a\n");
  const unborn = fdIn(bare, "--default", "main", "--numstat");
  check("a repository with no commit yet ⇒ exit 3 (no base), not a crash", unborn.status === 3 && /no merge-base/.test(unborn.stderr), JSON.stringify(unborn));
  gIn(bare, "add", "-A"); gIn(bare, "commit", "-qm", "init");
  putIn(bare, "b.txt", "b\n");
  rmSync(join(bare, ".git", "index"));
  const noIndex = fdIn(bare, "--default", "main", "--numstat");
  check("no index file ⇒ seeded from HEAD: only the new file is in the diff, and no index is created", noIndex.status === 0 && noIndex.stdout === "1\t0\tb.txt\n" && !existsSync(join(bare, ".git", "index")), JSON.stringify(noIndex));

  // ── in process: main(argv, io) ────────────────────────────────────────────────────────────────────────────────
  const { main } = require("./feature-diff.cjs");
  const io = (cwd) => { const o = { cwd, chunks: [], errText: "" }; o.out = (s) => { o.chunks.push(Buffer.from(s)); }; o.err = (s) => { o.errText += s; }; o.text = () => Buffer.concat(o.chunks).toString("utf8"); return o; };
  const savedEnv = { ...process.env };
  for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
  Object.assign(process.env, { GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: "1" });
  try {
    const a = io(wt); const b = io(wt); const c = io(wt); const d = io(wt);
    check("main() is callable in process and returns the exit code; the answer goes to io.out",
      main(["--default", "main", "--numstat"], a) === 0 && a.text() === inWt.stdout && main(["--numstat"], b) === 2 && b.errText === USAGE && b.chunks.length === 0, a.text() + b.errText);
    check("…the digest too (what the ship-check and verify-run ports will call)",
      main(["--default", "main", "--digest"], c) === 0 && c.text() === fdIn(wt, "--default", "main", "--digest").stdout, c.text());
    check("…and the patch, as git's bytes", main(["--default", "main", "--patch"], d) === 0 && Buffer.concat(d.chunks).equals(fdRaw(wt, "--default", "main", "--patch").stdout));
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in savedEnv)) delete process.env[k];
    Object.assign(process.env, savedEnv);
  }

  // ── side by side with the .sh, while it exists (the switch-over removes it, and this block with it) ───────────
  if (process.platform !== "win32" && existsSync(SH) && spawnSync("sh", ["-c", "exit 0"]).status === 0) {
    const shRaw = (cwd, ...a) => spawnSync("sh", [SH, ...a], { cwd, env, maxBuffer: 1 << 28 });
    const norm = (s) => s.toString("latin1").replace(/feature-diff\.sh/g, "feature-diff.cjs");
    g("switch", "-q", "feat/x");
    put("apps/api/big.txt", Array.from({ length: 60000 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n") + "\n"); // > 2 MB: more than a pipe holds
    g("mv", "README", "LISEZMOI"); // a rename: --patch shows it as one, --numstat and --digest do not
    const head = g("rev-parse", "HEAD").stdout.trim();
    const cases = [
      ["--default", "main", "--numstat"], ["--default", "main", "--name-only"], ["--default", "main", "--patch"], ["--default", "main", "--digest"],
      ["--default", "main", "--base-only"], ["--base", head, "--numstat"], ["--base", head, "--patch"], ["--base", head, "--digest"], ["--base", "HEAD~1", "--base-only"],
      ["--default", "main", "--numstat", "--", "apps/api"], ["--default", "main", "--patch", "--", "apps/web", "apps/api/new.ts"], ["--default", "main", "--digest", "--", "apps/web"],
      ["--default", "main", "--numstat", "--", "apps/none"], ["--default", "main", "--digest", "--", "apps/none"],
      ["--default", "main", "--name-only", "--", "apps/web/été à la plage"], ["--default", "main", "--patch", "--", "apps/web/crlf.txt", "apps/web/latin1.txt", "apps/web/blob.bin", "apps/web/bom.ts"],
      ["--default", "main", "--digest", "--", ".", ":(exclude)apps/web"], ["--default", "origin/main", "--base-only"],
      ["--numstat"], ["--default", "main"], ["--default"], ["--default", "main", "--numstat", "--base"], ["--default", "main", "--numstat", "--out"],
      ["--default", "main", "--numstat", "--patch"], ["--default", "main", "--base", head, "--numstat"], ["--default", "main", "--stat"], ["main", "--numstat"],
      ["--default", "", "--numstat"], [],
      ["--default", "no-such-branch", "--numstat"], ["--default", "no-such-branch", "--base-only"], ["--default", "main", "--numstat", "--", ":(nosuchmagic)x"],
      ["--default", "main", "--numstat", "--out", "x.txt"], ["--default", "main", "--numstat", "--out", "specs/reports/../../x.txt"], ["--default", "main", "--numstat", "--out", join(outer, "x.txt")],
      ["--default", "main", "--numstat", "--out", "specs/reports/"], ["--default", "main", "--numstat", "--out", "specs/reports"], ["--default", "main", "--numstat", "--out", "Specs/reports/x.txt"],
      ...(links ? [["--default", "main", "--numstat", "--out", "specs/reports/link.txt"], ["--default", "main", "--numstat", "--out", "specs/reports/away/x.txt"]] : []),
    ];
    const diffs = [];
    for (const c of cases) {
      const x = fdRaw(dir, ...c); const y = shRaw(dir, ...c);
      if (x.status !== y.status || !Buffer.from(norm(x.stdout), "latin1").equals(Buffer.from(norm(y.stdout), "latin1")) || norm(x.stderr) !== norm(y.stderr)) {
        diffs.push(`${JSON.stringify(c)}: node ${x.status} ${JSON.stringify(norm(x.stdout).slice(0, 200) + norm(x.stderr))} / sh ${y.status} ${JSON.stringify(norm(y.stdout).slice(0, 200) + norm(y.stderr))}`);
      }
    }
    check(`parity with feature-diff.sh: same exit code, stdout bytes and stderr on ${cases.length} calls`, diffs.length === 0, diffs.join("\n      "));

    const outCases = [["--default", "main", "--numstat"], ["--default", "main", "--patch"], ["--default", "main", "--digest"], ["--default", "main", "--base-only"],
      ["--default", "main", "--patch", "--", "apps/web"], ["--default", "no-such-branch", "--numstat"], ["--default", "main", "--name-only", "--", "apps/none"]];
    const outDiffs = [];
    for (const c of outCases) {
      const at = c.indexOf("--") < 0 ? c.length : c.indexOf("--");
      const withOut = (name) => [...c.slice(0, at), "--out", `specs/reports/par/${name}`, ...c.slice(at)];
      const x = fdRaw(dir, ...withOut("p.out")); const y = shRaw(dir, ...withOut("p.out.sh"));
      const fx = readFileSync(join(dir, "specs/reports/par/p.out")); const fy = readFileSync(join(dir, "specs/reports/par/p.out.sh"));
      if (x.status !== y.status || x.stdout.toString() !== y.stdout.toString().replace("p.out.sh", "p.out") || norm(x.stderr) !== norm(y.stderr) || !fx.equals(fy)) {
        outDiffs.push(`${JSON.stringify(c)}: node ${x.status} ${JSON.stringify(x.stdout + x.stderr)} ${fx.length}b / sh ${y.status} ${JSON.stringify(y.stdout + y.stderr)} ${fy.length}b`);
      }
    }
    check(`parity with --out: same exit code, same line on stdout, the same file byte for byte on ${outCases.length} calls`, outDiffs.length === 0, outDiffs.join("\n      "));
    const absOut = [fdRaw(dir, "--default", "main", "--numstat", "--out", join(dir, "specs/reports/par/abs")), shRaw(dir, "--default", "main", "--numstat", "--out", join(dir, "specs/reports/par/abs"))];
    check("parity: --out as an absolute path of this checkout", absOut[0].status === 0 && absOut[0].stdout.equals(absOut[1].stdout), `${absOut[0].stdout} / ${absOut[1].stdout}`);
    const wtPar = [fdRaw(wt, "--default", "main", "--digest"), shRaw(wt, "--default", "main", "--digest")];
    check("parity in a linked worktree: the same digest", wtPar[0].status === 0 && wtPar[0].stdout.equals(wtPar[1].stdout), `${wtPar[0].stdout} / ${wtPar[1].stdout}`);
    const off = [fdRaw(notRepo, "--default", "main", "--numstat"), shRaw(notRepo, "--default", "main", "--numstat")];
    check("parity outside a work tree", off[0].status === off[1].status && off[0].stderr.equals(off[1].stderr));
    const noIdx = [fdRaw(bare, "--default", "main", "--patch"), shRaw(bare, "--default", "main", "--patch")];
    check("parity with no index file", noIdx[0].status === 0 && noIdx[0].stdout.equals(noIdx[1].stdout));

    // where the two differ ON PURPOSE — the .sh's side is asserted too, so that this block fails if the .sh changes
    const shDigest = shRaw(dir, "--default", "main", "--digest", "--", ":(nosuchmagic)x");
    check("the .sh bug the port fixes is real: a failed git diff gives exit 0 and the digest of nothing", shDigest.status === 0 && shDigest.stdout.toString() === `${sha16(Buffer.alloc(0))}\n`, JSON.stringify([shDigest.status, shDigest.stdout.toString()]));
    const shBase = shRaw(dir, "--base", "deadbeefdeadbeef", "--numstat");
    check("the .sh's message for a bad --base has lost the name", shBase.status === 3 && shBase.stderr.toString() === "feature-diff: base  is not a commit in this repo\n", shBase.stderr.toString());
    if (links) {
      const shLink = shRaw(dir, "--default", "main", "--numstat", "--out", join(outer, "alias", "specs", "reports", "via.txt"));
      check("the .sh refuses --out through a link to the checkout (string comparison)", shLink.status === 2);
    }
  } else console.log("  - parity with feature-diff.sh skipped (no POSIX sh, or the .sh is gone)");

  check("nothing is left in the temp folder at the end either", readdirSync(scratch).filter((n) => n.startsWith("cohorte-")).length === 0, readdirSync(scratch).join(" "));
} finally {
  rmSync(outer, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

if (failures) { console.error(`\ntest-feature-diff: ${failures} check(s) failed`); process.exit(1); }
console.log("\ntest-feature-diff: all checks passed");
