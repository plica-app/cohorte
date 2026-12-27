#!/usr/bin/env node
// Behavioural tests for the isolation scripts: scripts/{new,remove}-feature.cjs.template rendered as /cohorte-setup
// renders them, run by `node` in throwaway repositories against an installed core (scripts/lib/isolation.cjs).
//
//   node scripts/test-isolation.mjs
//
// Everything runs on every OS. The repositories and the core sit in folders with a space in their names.

import { spawnSync } from "node:child_process";
import { appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const require = createRequire(import.meta.url);
const { findWorktree, databaseName } = require("./lib/isolation.cjs");
const { checkIsolation } = require("../lib/doctor.js");
const WIN = process.platform === "win32";

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); }
};
const section = (t) => console.log(`\n${t}`);
const read = (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } };

const d = realpathSync.native(mkdtempSync(join(tmpdir(), "cohorte-iso-")));
const config = join(d, "claude config"); const home = join(d, "a home");
mkdirSync(home);
const installCore = (dir) => {
  cpSync(join(root, "scripts", "lib"), join(dir, "cohorte", "pipeline", "scripts", "lib"), { recursive: true });
  mkdirSync(join(dir, "cohorte", "lib"), { recursive: true });
  copyFileSync(join(root, "lib", "yaml.js"), join(dir, "cohorte", "lib", "yaml.js"));
};
installCore(config);
// A clean environment: no inherited GIT_* (a hook or CI can export GIT_INDEX_FILE / GIT_DIR, which would point every
// call below at someone else's repo), no user config.
const noConfig = join(d, "empty.gitconfig"); writeFileSync(noConfig, "");
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
Object.assign(env, { GIT_CONFIG_GLOBAL: noConfig, GIT_CONFIG_NOSYSTEM: "1", CLAUDE_CONFIG_DIR: config, HOME: home, USERPROFILE: home });

/** A template rendered as steps/setup/04-write-render.md says: values escaped for a JS string, stanzas in place of their marker. */
const TOKENS = { PROJECT_SLUG: "demo", BRANCH_PREFIX: "feat/", DEFAULT_BRANCH: "main", DB_NAME_PATTERN: "demo_<id>", API_PORT_BASE: "3000", WEB_PORT_BASE: "5000", INSTALL_CMD: "", MIGRATE_CMD: "", DEV_CMD: "" };
const render = (name, values = {}, stanzas = {}) => {
  let text = readFileSync(join(root, "scripts", `${name}.cjs.template`), "utf8");
  for (const [k, v] of Object.entries({ ...TOKENS, ...values })) text = text.replaceAll(`__${k}__`, () => v.replace(/["\\]/g, "\\$&"));
  for (const k of ["ENV_STANZAS", "DB_STANZA", "DB_DROP_STANZA"]) text = text.replaceAll(`// __${k}__`, () => stanzas[k] || "");
  return text;
};

let n = 0;
/** A project one level down, so that its worktrees (../demo-<id>) land in this suite's folder; `main` lags behind origin/main. */
function repo({ values, stanzas } = {}) {
  const outer = join(d, `my projects ${++n}`); const dir = join(outer, "repo");
  mkdirSync(dir, { recursive: true });
  const g = (...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: dir, env, encoding: "utf8" });
  const put = (rel, body) => { mkdirSync(dirname(join(dir, rel)), { recursive: true }); writeFileSync(join(dir, rel), body); };
  g("init", "-q", "-b", "main");
  put("package.json", '{"type":"module"}\n'); // the rendered files are CommonJS whatever the project says
  put("apps/api/a.ts", "a\n");
  // what an install command calls: it writes where it ran, and with what
  put("tools/note.cjs", "const fs=require('fs');const [f,...a]=process.argv.slice(2);fs.appendFileSync(f,JSON.stringify(a)+'\\n');console.log('noted '+a.join(' '));\n");
  put("tools/fail.cjs", "console.error('no space left');process.exit(7);\n");
  put("scripts/new-feature.cjs", render("new-feature", values, stanzas));
  put("scripts/remove-feature.cjs", render("remove-feature", values, stanzas));
  g("add", "-A"); g("commit", "-qm", "init");
  put("mainonly.txt", "m\n"); g("add", "mainonly.txt"); g("commit", "-qm", "main2");
  g("update-ref", "refs/remotes/origin/main", "main"); g("reset", "-q", "--hard", "main~1");
  const script = (name) => (...args) => spawnSync(process.execPath, [join(dir, "scripts", `${name}.cjs`), ...args], { cwd: d, env, encoding: "utf8" });
  return { dir, g, put, create: script("new-feature"), remove: script("remove-feature"), wt: (id) => join(outer, `demo-${id}`), slots: () => read(join(dir, ".worktrees", "slots.tsv")) };
}
const show = (r) => JSON.stringify([r.status, r.stdout.slice(-500), r.stderr.slice(-500)]);

try {
  section("new-feature.cjs — a worktree, its slot, its files");
  {
    const p = repo({
      values: { INSTALL_CMD: 'node tools/note.cjs installed.log "one two" && node tools/note.cjs installed.log three', MIGRATE_CMD: "pnpm migrate", DEV_CMD: 'pnpm dev --name "x"' },
      stanzas: {
        ENV_STANZAS: "w.copy('apps/api/.env.local'); w.setEnv('apps/api/.env.local', 'PORT', w.ports.api); w.setEnv('apps/web/.env', 'API_URL', `http://localhost:${w.ports.api}`); w.setEnv('order.log', 'env', w.slot);",
        DB_STANZA: "await w.run(`node tools/note.cjs db.log string ${w.db}`); await w.run(['node', 'tools/note.cjs', 'db.log', `CREATE DATABASE \"${w.db}\" $X`]); w.setEnv('order.log', 'installed', require('fs').existsSync(path.join(w.dir, 'installed.log'))); w.setEnv('order.log', 'optional', await w.run('node tools/fail.cjs', { optional: true })); await w.run('node ../repo/tools/note.cjs cwd.log here', { cwd: w.dir });",
      },
    });
    for (const f of ["new-feature", "remove-feature"]) {
      const c = spawnSync(process.execPath, ["--check", join(p.dir, "scripts", `${f}.cjs`)], { encoding: "utf8" });
      check(`${f}.cjs renders to valid JavaScript with no token left`, c.status === 0 && !/__[A-Z_]+__/.test(read(join(p.dir, "scripts", `${f}.cjs`))), c.stderr);
    }
    // D3 — /cohorte-fleet provisions worktrees off origin/<default>, where the frozen (but uncommitted) spec does not exist
    p.put("specs/fleet-a.md", "---\nstatus: frozen\n---\n"); p.put("specs/design/fleet-a.md", "brief\n");
    p.put("packages/shared/src/fleet-a.ts", "export {}\n"); p.put("apps/api/unrelated.ts", "x\n"); p.put("specs/fleet-ab.md", "another\n");
    p.put("specs/é/fleet-a.md", "accent\n"); // git quotes such a name unless it is asked for the bytes
    // COH-43: a committed .dev.vars.example next to the api ⇒ a local, untracked .dev.vars with safe values
    p.put("apps/api/.dev.vars.example", "DEV_LOGIN=0\nSESSION_SECRET=change-me\nMAIL_TRANSPORT=smtp\nAPI_NAME=demo\n");
    p.put(".env.example", "NAME=x"); p.put("app/[slug]/.env.example", "A=1\n");
    p.g("add", "apps/api/.dev.vars.example", ".env.example", "app"); p.g("commit", "-qm", "examples");
    p.put("apps/api/.env.local", "PORT=1\nPORT=2\nKEEP=y"); // no line break at its end
    p.put(".git/info/exclude", "/apps/api/.env.local"); // …nor there

    const r = p.create("fleet-a");
    const wt = p.wt("fleet-a"); const has = (rel) => existsSync(join(wt, rel));
    check("exit 0, in a folder with a space in its name", r.status === 0 && has("apps/api/a.ts"), show(r));
    check("on <prefix><id>, off origin/main (the local main lags), tracking nothing", p.g("-C", wt, "rev-parse", "--abbrev-ref", "HEAD").stdout.trim() === "feat/fleet-a" && has("mainonly.txt")
      && p.g("config", "branch.feat/fleet-a.merge").status !== 0, show(r));
    check("it carries the uncommitted spec, design brief and contract", has("specs/fleet-a.md") && has("specs/design/fleet-a.md") && has("packages/shared/src/fleet-a.ts") && has("specs/é/fleet-a.md") && /→ carried specs\/fleet-a\.md into the worktree/.test(r.stdout), show(r));
    check("…and nothing that is not named after the feature", !has("apps/api/unrelated.ts") && !has("specs/fleet-ab.md"));
    const devVars = read(join(p.dir, "apps/api/.dev.vars")) || "";
    check("it creates the local .dev.vars from the example: DEV_LOGIN=1, a fresh SESSION_SECRET, MAIL_TRANSPORT=log (COH-43)",
      /^DEV_LOGIN=1$/m.test(devVars) && /^MAIL_TRANSPORT=log$/m.test(devVars) && /^SESSION_SECRET=[0-9a-f]{64}$/m.test(devVars) && /^API_NAME=demo$/m.test(devVars) && devVars.split("\n").length === 5, devVars);
    check("…never committed: git ignores each one, a folder with brackets included", ["apps/api/.dev.vars", ".env", "app/[slug]/.env", "apps/api/.env.local"].every((f) => p.g("check-ignore", "-q", "--", f).status === 0), read(join(p.dir, ".git/info/exclude")));
    check("…and the worktree gets a copy", read(join(wt, "apps/api/.dev.vars")) === devVars && has(".env") && has("app/[slug]/.env"));
    check("the env stanza: one definitive line per key, the other lines kept", read(join(wt, "apps/api/.env.local")) === "KEEP=y\nPORT=3001\n" && read(join(wt, "apps/web/.env")) === "API_URL=http://localhost:3001\n", read(join(wt, "apps/api/.env.local")));
    check("the database stanza runs in the main checkout: a string of the profile's subset, a list of words as they are", read(join(p.dir, "db.log")) === '["string","demo_fleet_a"]\n["CREATE DATABASE \\"demo_fleet_a\\" $X"]\n', read(join(p.dir, "db.log")));
    check("…after the env, before the install; `optional` gives the code back; `cwd` is where it runs", read(join(wt, "order.log")) === "env=1\ninstalled=false\noptional=7\n" && read(join(wt, "cwd.log")) === '["here"]\n', read(join(wt, "order.log")));
    check("the install command, with `&&` and quotes, runs in the worktree", read(join(wt, "installed.log")) === '["one two"]\n["three"]\n' && !existsSync(join(p.dir, "installed.log")), show(r));
    check("what it prints: slot, database, ports, where to go, how to tear down", r.stdout.includes("→ feature 'fleet-a' → slot 1   (db demo_fleet_a · api :3001 · web :5001)")
      && r.stdout.includes(`✓ worktree ready: ${wt}   (branch feat/fleet-a, slot 1)\n  api  http://localhost:3001\n  web  http://localhost:5001\n`)
      && r.stdout.includes(`  cd "${wt}"\n  pnpm migrate\n  cd "${wt}" && pnpm dev --name "x"\n`) && r.stdout.includes("(spec carried in: 4 file(s))") && r.stdout.trimEnd().endsWith("node scripts/remove-feature.cjs fleet-a"), r.stdout);
    check("…in order: what a program prints comes between our lines", r.stdout.indexOf("install (shared store)") < r.stdout.indexOf("noted one two") && r.stdout.indexOf("noted three") < r.stdout.indexOf("✓ worktree ready"), r.stdout);

    const second = p.create("fleet-b");
    check("a second feature takes the next slot; without a spec it says so", second.status === 0 && p.slots() === "fleet-a\t1\nfleet-b\t2\n" && /no uncommitted specs\/fleet-b\.md found to carry/.test(second.stderr), `${p.slots()} ${show(second)}`);
    check("…the .dev.vars that is there is kept, its secret too, and is excluded once", read(join(p.dir, "apps/api/.dev.vars")) === devVars && read(join(p.dir, ".git/info/exclude")).split("/apps/api/.dev.vars").length === 2);
    const again = p.create("fleet-a");
    check("a worktree that is there already ⇒ exit 1, nothing touched", again.status === 1 && again.stderr.includes(`error: ${wt} already exists`) && p.slots() === "fleet-a\t1\nfleet-b\t2\n", show(again));

    section("remove-feature.cjs — the teardown");
    const dirty = p.remove("fleet-a");
    check("a worktree with work in it: git keeps it, its code is passed on, the slot stays", dirty.status !== 0 && /contains modified or untracked files/.test(dirty.stderr) && existsSync(wt) && /fleet-a\t1/.test(p.slots()), show(dirty));
    p.g("-C", wt, "clean", "-fdq");
    const gone = p.remove("fleet-a");
    check("a clean one goes, its slot is free, the unmerged branch is kept and said", gone.status === 0 && !existsSync(wt) && p.slots() === "fleet-b\t2\n" && /branch feat\/fleet-a is not fully merged — kept it/.test(gone.stderr) && p.g("rev-parse", "-q", "--verify", "feat/fleet-a").status === 0, show(gone));
    check("the free slot is the next one taken", (() => { const r3 = p.create("fleet-c"); return r3.status === 0 && p.slots() === "fleet-b\t2\nfleet-c\t1\n"; })(), p.slots());
  }

  section("usage and refusals");
  {
    const p = repo();
    for (const args of [[], ["a", "b"], [""]]) { const r = p.create(...args); check(`new-feature.cjs ${JSON.stringify(args)} ⇒ usage, exit 1`, r.status === 1 && /^usage: node scripts\/new-feature\.cjs <feature_id>$/m.test(r.stderr), show(r)); }
    // The id becomes a branch, a directory, a DB name: anything but kebab-case is refused up front.
    for (const bad of ["Fleet_B", "../escape", "a b", "-x", "x".repeat(64), "a\n"]) {
      const r = p.create(bad); const rm = p.remove(bad);
      check(`both refuse the id ${JSON.stringify(bad.slice(0, 12))}`, r.status === 2 && rm.status === 2 && /kebab-case/.test(r.stderr) && /kebab-case/.test(rm.stderr), show(r) + show(rm));
    }
    check("…and nothing was created", p.slots() === null);
    const none = p.remove();
    check("remove-feature.cjs without an id ⇒ usage, exit 1", none.status === 1 && /^usage: node scripts\/remove-feature\.cjs <feature_id> \[--drop-db\]$/m.test(none.stderr), show(none));
    for (const flags of [["--force"], ["--drop-db", "--dropdb"], ["extra"]]) {
      const r = p.remove("fleet-a", ...flags);
      check(`remove-feature.cjs refuses ${flags.join(" ")} instead of ignoring it`, r.status === 1 && r.stderr.includes(`unknown option "${flags.at(-1)}"`), show(r));
    }
  }

  section("commands");
  {
    const p = repo({ values: { INSTALL_CMD: "node tools/fail.cjs && node tools/note.cjs installed.log never" } });
    const r = p.create("x");
    check("an install that fails ends the script with its code, said last", r.status === 7 && /no space left\r?\nerror: install failed \(exit 7\): node tools\/fail\.cjs && /.test(r.stderr) && !/worktree ready/.test(r.stdout) && !existsSync(join(p.wt("x"), "installed.log")), show(r));

    const shell = repo({ values: { INSTALL_CMD: "node tools/note.cjs installed.log a; node tools/note.cjs installed.log b" } });
    const s = shell.create("x");
    if (WIN) check("a command that needs a shell: refused on Windows before anything is created, with the way to write it", s.status === 2 && /new-feature: install: not run — it needs a shell/.test(s.stderr) && /write instead/.test(s.stderr) && !existsSync(shell.wt("x")) && shell.slots() === null, show(s));
    else check("a command that needs a shell: bash runs it, as before", s.status === 0 && read(join(shell.wt("x"), "installed.log")) === '["a"]\n["b"]\n', show(s));

    const taken = repo(); taken.g("branch", "feat/x");
    const t = taken.create("x");
    check("a branch that is there already: git's own code, no worktree", t.status !== 0 && /already exists/.test(t.stderr) && !existsSync(taken.wt("x")), show(t));

    const bare = repo(); bare.g("update-ref", "-d", "refs/remotes/origin/main");
    check("no remote: off the local default branch", bare.create("x").status === 0 && !existsSync(join(bare.wt("x"), "mainonly.txt")));
  }

  section("remove-feature.cjs — exactly the feature's");
  {
    const p = repo({ stanzas: { DB_DROP_STANZA: "await w.run(`node tools/note.cjs drop.log ${w.db}`);" } });
    p.create("auth-2fa"); p.g("merge", "-q", "--ff-only", "origin/main");
    const r = p.remove("auth", "--drop-db");
    check("auth is not auth-2fa: no such worktree, the other one stays", r.status === 0 && /no such worktree registered — skipping/.test(r.stdout) && existsSync(p.wt("auth-2fa")) && p.slots() === "auth-2fa\t1\n", show(r));
    check("--drop-db runs the drop stanza", read(join(p.dir, "drop.log")) === '["demo_auth"]\n', show(r));
    appendFileSync(join(p.dir, ".worktrees", "slots.tsv"), "other\t9"); // someone's own line, no line break
    const m = p.remove("auth-2fa");
    check("a merged branch is deleted; the database is kept by default", m.status === 0 && /→ deleted merged branch feat\/auth-2fa/.test(m.stdout) && p.g("rev-parse", "-q", "--verify", "feat/auth-2fa").status !== 0 && read(join(p.dir, "drop.log")) === '["demo_auth"]\n' && p.slots() === "other\t9\n", show(m));
  }

  section("the worktree match and the database name (pure: every form on every OS)");
  {
    const list = (...at) => at.map((p) => `worktree ${p}\nHEAD 0123\nbranch refs/heads/x\n`).join("\n");
    const win = list("C:/Users/Jane Doe/repo", "C:/Users/Jane Doe/demo-auth-2fa", "C:/Users/Jane Doe/demo-auth");
    for (const [form, dir] of [["backslashes", "C:\\Users\\Jane Doe\\demo-auth"], ["a small drive letter", "c:\\Users\\Jane Doe\\demo-auth"], ["forward slashes, another case", "c:/users/jane doe/Demo-Auth"]])
      check(`Windows: ${form} ⇒ git's own line`, findWorktree(win, dir, "win32") === "C:/Users/Jane Doe/demo-auth");
    check("Windows: CRLF output", findWorktree(win.replace(/\n/g, "\r\n"), "C:\\Users\\Jane Doe\\demo-auth", "win32") === "C:/Users/Jane Doe/demo-auth");
    check("Windows: a longer name, a parent, another drive are not it", ["C:\\Users\\Jane Doe\\demo", "C:\\Users\\Jane Doe", "D:\\Users\\Jane Doe\\demo-auth"].every((p) => findWorktree(win, p, "win32") === null));
    check("Windows: a network share", findWorktree(list("//nas/dev/demo-a"), "\\\\nas\\dev\\demo-a", "win32") === "//nas/dev/demo-a");
    const posix = list("/w/repo", "/w/demo.x-auth-2fa", "/w/demo.x-auth");
    check("elsewhere: the exact path, case and dots included", findWorktree(posix, "/w/demo.x-auth", "linux") === "/w/demo.x-auth" && ["/w/demo-x-auth", "/w/Demo.x-auth", "/w/demo.x"].every((p) => findWorktree(posix, p, "linux") === null));
    check("<slug>_<id>, underscores for the rest, none at the end", databaseName("demo", "a-2fa") === "demo_a_2fa" && databaseName("demo", "a--") === "demo_a");
  }

  section("the installed core");
  {
    const p = repo();
    const at = (extra) => spawnSync(process.execPath, [join(p.dir, "scripts", "new-feature.cjs"), "x"], { cwd: p.dir, env: { ...env, ...extra }, encoding: "utf8" });
    const none = at({ CLAUDE_CONFIG_DIR: join(d, "nowhere") });
    check("no core ⇒ exit 3: where it looked, what to run; nothing created", none.status === 3 && none.stderr.includes(join(d, "nowhere", "cohorte")) && none.stderr.includes(join(home, ".claude", "cohorte")) && /cohorte install/.test(none.stderr) && /CLAUDE_CONFIG_DIR/.test(none.stderr) && !existsSync(p.wt("x")), show(none));
    installCore(join(home, ".claude"));
    const fallback = at({ CLAUDE_CONFIG_DIR: join(d, "nowhere") });
    check("CLAUDE_CONFIG_DIR without one ⇒ the core of ~/.claude", fallback.status === 0 && existsSync(p.wt("x")), show(fallback));
  }

  section("cohorte doctor — the Isolation row");
  {
    const p = join(d, "doctor"); const on = { isolation: { enabled: true } };
    const put = (rel, body) => { mkdirSync(dirname(join(p, rel)), { recursive: true }); writeFileSync(join(p, rel), body); };
    const at = (platform) => checkIsolation(on, p, platform);
    check("nothing rendered ⇒ a warning that names the .cjs", at("linux").status === "warn" && /scripts\/new-feature\.cjs missing; scripts\/remove-feature\.cjs missing/.test(at("linux").detail), at("linux"));
    for (const f of ["new-feature", "remove-feature"]) put(`scripts/${f}.sh`, "#!/usr/bin/env bash\n");
    for (const os of ["linux", "darwin"]) check(`only the .sh, on ${os} ⇒ a warning, the fix is /cohorte-update`, at(os).status === "warn" && /still bash — they run here/.test(at(os).detail) && /^\/cohorte-update/.test(at(os).fix), at(os));
    check("only the .sh, on Windows ⇒ bad: they cannot run", at("win32").status === "bad" && /cannot run here/.test(at("win32").detail) && /^\/cohorte-update/.test(at("win32").fix), at("win32"));
    put("scripts/new-feature.cjs", render("new-feature")); put("scripts/remove-feature.cjs", render("remove-feature"));
    check("the .cjs there ⇒ ok on every OS, an old .sh beside them or not", ["linux", "win32"].every((os) => at(os).status === "ok"), at("win32"));
    put("scripts/new-feature.cjs", readFileSync(join(root, "scripts", "new-feature.cjs.template"), "utf8"));
    check("a token left ⇒ a warning", at("linux").status === "warn" && /new-feature\.cjs has unrendered __TOKEN__/.test(at("linux").detail), at("linux"));
    check("isolation off ⇒ skipped", checkIsolation({ isolation: { enabled: false } }, p).status === "skip");
  }
} finally {
  rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

if (failures) { console.error(`\n${basename(fileURLToPath(import.meta.url), ".mjs")}: ${failures} check(s) failed`); process.exit(1); }
console.log("\ntest-isolation: all checks passed");
