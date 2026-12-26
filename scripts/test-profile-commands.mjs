#!/usr/bin/env node
// Tests for scripts/lib/commands.cjs — the checker `cohorte doctor` will run on a profile: which of its commands
// are outside what the pipeline scripts run without a shell, why, and what to write instead when that is mechanical.
//
// Three things are held here: (1) the checker and the runner agree — a command the checker lets through is one
// parseCommandLine reads, and the other way round; (2) a suggested rewrite is ALWAYS inside the subset, and where it
// can be run here it does what the original did under a shell; (3) what cannot be rewritten mechanically gets no
// rewrite, and a sentence that says what to do.
//
//   node scripts/test-profile-commands.mjs

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const L = require("./lib/index.cjs");
const WIN = process.platform === "win32";
const NODE = process.execPath;

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`); }
};
const section = (t) => console.log(`\n${t}`);
const inside = (cmd) => L.parseCommandLine(cmd, {}).ok;
const d = realpathSync.native(mkdtempSync(join(tmpdir(), "cohorte-commands-")));

try {
  section("checkCommand — inside the subset");
  for (const cmd of ["pnpm test", "pnpm -r test 2>&1 | tail -40", "CI=1 NODE_ENV=test vitest run --reporter dot", "cd api && pnpm test", "eslint 'src/**/*.ts' \"a;b\" 'x > y'",
    ": cohorte-security-scans", "node ~/.claude/cohorte/pipeline/scripts/secret-scan.cjs gitleaks --default main", "curl -sf http://localhost:{port}/health", "pnpm dev --port {port} 2>&1", "echo \"$HOME/${USER}\" && true"]) {
    check(`fine as it is: ${cmd}`, L.checkCommand(cmd) === null && inside(cmd), L.checkCommand(cmd));
  }

  section("checkCommand — outside it, with a mechanical rewrite");
  // [command, the rewrite, what the reason must name, opts]
  const mechanical = [
    ["pnpm lint; pnpm test", "pnpm lint && pnpm test", /`;`/],
    ["pnpm lint ; pnpm test ;", "pnpm lint && pnpm test", /`;`/],
    ["pnpm lint\npnpm test", "pnpm lint && pnpm test", /line break/],
    ["pnpm test \\\n  --filter api \\\n  --bail", "pnpm test --filter api --bail", /continuation/],
    ["pnpm test # the fast ones", "pnpm test", /`#` comment/],
    ["pnpm test > /dev/null", "pnpm test", /`>`/],
    ["pnpm test >/dev/null 2>&1", "pnpm test 2>&1", /`>`/],
    ["pnpm test 2>/dev/null | tail -5", "pnpm test | tail -5", /`>`/],
    ["pnpm test &> /dev/null", "pnpm test", /`&`|`>`/],
    ["pnpm test 1>&2", "pnpm test", /`>`/],
    ["eslint src/**/*.ts --max-warnings 0", "eslint 'src/**/*.ts' --max-warnings 0", /glob/],
    ["prettier --check src/*.ts test/?.ts", "prettier --check 'src/*.ts' 'test/?.ts'", /glob/],
    ["(cd api && pnpm test)", "cd api && pnpm test", /`\(`/],
    ["pnpm test || exit 1", "pnpm test", /`\|\|`/],
    ["pnpm test || false", "pnpm test", /`\|\|`/],
    ["export CI=1 && pnpm test", "CI=1 pnpm test", /`export`/],
    ["export CI=1 NODE_ENV=test; pnpm build | tail -3 && pnpm test", "CI=1 NODE_ENV=test pnpm build | CI=1 NODE_ENV=test tail -3 && CI=1 NODE_ENV=test pnpm test", /`;`|`export`/],
    ["pnpm lint 2>/dev/null; eslint src/*.ts # both", "pnpm lint && eslint 'src/*.ts'", /`>`|`;`|`#`/],
    ["git diff --check -- src/{a,b}", "git diff --check -- src/a src/b", /brace expansion/],
    ["cat f{1..3}.txt x{a,b}y{c,d}", "cat f1.txt f2.txt f3.txt xayc xayd xbyc xbyd", /brace expansion/],
    ["CACHE=~/c pnpm test", "CACHE=\"$HOME\"/c pnpm test", /`~` inside `KEY=…`/],
    ["DATABASE_URL=postgres://u@h/db?sslmode=disable npm test; npm run lint", "DATABASE_URL=postgres://u@h/db?sslmode=disable npm test && npm run lint", /`;`/],
    ["DATABASE_URL=postgres://u@h/db?sslmode=disable eslint src/*.ts", "DATABASE_URL='postgres://u@h/db?sslmode=disable' eslint 'src/*.ts'", /glob/],
    ["make SRC=src/*.c", "make SRC='src/*.c'", /glob/],
    ["echo \"a; b\" ; echo 'c  d'", "echo \"a; b\" && echo 'c  d'", /`;`/],
  ];
  for (const [cmd, want, why] of mechanical) {
    const r = L.checkCommand(cmd);
    check(`${JSON.stringify(cmd)} → ${JSON.stringify(want)}`, r && r.rewrite === want && why.test(r.reason) && typeof r.note === "string" && r.note.length > 20 && inside(r.rewrite), r);
  }
  const split = L.checkCommand("npm audit --omit=dev; gitleaks detect", { list: true });
  check("in a list (commands.security) `a; b` becomes TWO entries, each reported on its own", split && JSON.stringify(split.rewrite) === JSON.stringify(["npm audit --omit=dev", "gitleaks detect"]) && /one entry per command/.test(split.note), split);
  const one = L.checkCommand("npm audit --omit=dev;", { list: true });
  check("…a stray `;` in a list entry is just dropped (one entry stays one string)", one && one.rewrite === "npm audit --omit=dev", one);
  const oldRecipe = `P=specs/reports/security-scan.patch; ~/.claude/cohorte/pipeline/scripts/feature-diff.sh --default main --patch > "$P" || exit 2; grep '^+' "$P" > "$P.added"; gitleaks stdin --redact --no-banner < "$P.added" && rm -f "$P" "$P.added"`;
  const mig = L.checkCommand(oldRecipe, { list: true });
  check("the documented gitleaks recipe → the shipped script, same folder, same branch", mig && mig.rewrite === "node ~/.claude/cohorte/pipeline/scripts/secret-scan.cjs gitleaks --default main" && /secret-scan\.cjs/.test(mig.note), mig);
  const mig2 = L.checkCommand(oldRecipe.replace("~/.claude/", "/opt/claude cfg/".replace(" ", "-")).replace("--default main", "--default develop").replace("gitleaks stdin --redact --no-banner", "trufflehog stdin --fail --no-update --results=verified,unknown"), { list: true });
  check("…the trufflehog variant, a literal config folder and another branch too", mig2 && mig2.rewrite === "node /opt/claude-cfg/cohorte/pipeline/scripts/secret-scan.cjs trufflehog --default develop", mig2);

  section("checkCommand — outside it, nothing mechanical: no rewrite, and what to do instead");
  const manual = [
    ["pnpm lint > lint.log", /`>`/, /already goes to its report or log file: drop `> lint\.log`/],
    ["pnpm test >> out.txt 2>&1", /`>`/, /drop `>> out\.txt`/],
    ["sort < names.txt", /`<`/, /pass `names\.txt` as an argument/],
    ["cat <<EOF", /`<`/, /script/],
    ["pnpm test || true", /`\|\|`/, /unable to fail/],
    ["pnpm test || echo failed", /`\|\|`/, /fallback/],
    ["pnpm dev &", /`&`/, /background/],
    ["echo $(git rev-parse HEAD)", /`\$` expansion/, /computed by a shell/],
    ["echo `date`", /substitution|`` ` ``|shell operator/, /script/],
    ["echo ${VAR:-default}", /`\$` expansion/, /script/],
    ["pnpm test 'unclosed", /unclosed single quote/, /closing/],
    ["exit 3", /`exit` \(a shell builtin/, /no shell to change/],
    ["source .env && pnpm test", /`source` \(a shell builtin/, /KEY=value/],
    ["P=x; node a.js \"$P\"", /`;`/, /KEY=value|variable/],
    ["(pnpm a) && (pnpm b)", /`\(`/, /script/],
    ["pnpm a; pnpm b > out.txt", /`;`/, /what is left still needs a shell/],
    ["", /empty command/, /write the command/],
  ];
  for (const [cmd, why, say] of manual) {
    const r = L.checkCommand(cmd);
    check(`${JSON.stringify(cmd)}: no rewrite — ${say.source}`, r && r.rewrite === null && why.test(r.reason) && say.test(r.note), r);
  }

  section("the checker and the runner agree");
  {
    const all = [...mechanical.map((m) => m[0]), ...manual.map((m) => m[0]), "a | b", "a && b", "x 2>&1", "'q' \"r\"", "a\\ b", "~/bin/x", "$A ${B}", "a;b", "a||b", "a>b", "a<b", "*", "#", "a &", "a\rb", "export", ". ./env", "set -e && a", "eval x", "'export' A=1"];
    const disagree = all.filter((c) => (L.checkCommand(c) === null) !== inside(c));
    check(`on ${all.length} commands: checkCommand says "fine" exactly when parseCommandLine reads it`, disagree.length === 0, disagree);
    const bad = all.map((c) => [c, L.checkCommand(c)]).filter(([, r]) => r && r.rewrite !== null && ![].concat(r.rewrite).every(inside));
    check("every suggested rewrite is itself inside the subset", bad.length === 0, bad);
    check("a reason is the runner's own reason (one wording for the doctor and for a refused run)", L.checkCommand("a; b").reason === L.parseCommandLine("a; b", {}).reason);
    check("refusalText names the reason and the subset", /it needs a shell \(`;`\).*words, quotes, KEY=value prefixes, \$NAME, `&&`, `\|` and `2>&1`/.test(L.refusalText("`;`")), L.refusalText("`;`"));
    for (const name of ["export", "unset", "source", ".", "exit", "set", "eval", "exec", "alias", "ulimit", "umask", "pushd", "declare", "test", "printf", "trap"]) {
      const p = L.parseCommandLine(`${name} X=1 && node x.js`, {});
      if (p.ok || !/shell builtin/.test(p.reason)) { check(`parseCommandLine refuses the shell-only builtin \`${name}\``, false, p); break; }
      if (name === "trap") check("parseCommandLine refuses the builtins that only change a shell (export, exit, set, ulimit, umask, pushd, declare…) and those a program of the same name imitates (test, printf) — nothing is run", true);
    }
    check("…as a later step and inside a pipeline too; quoted, it is the builtin all the same (bash: only a keyword stops being one)", !inside("a && exit 1") && !inside("a | exit") && !inside("'exit' 1") && inside("'if' 1") && inside("echo exit"));
    check("a lone `KEY=value` is refused with its own reason (bash set a shell variable and went green)", /`KEY=value` with no command after it/.test(L.parseCommandLine("FOO=bar", {}).reason) && /KEY=value/.test(L.parseCommandLine("FOO=bar && a", {}).reason));
  }

  section("what a shell reads its own way is refused, never run nearly the same (each of these stamped a red check green)");
  {
    const env = { HOME: "/home/u", PATHS: "src/a src/b", GLOB: "*.ts", FILE: "a.ts", PORT: "" };
    const why = (cmd, o = {}) => { const p = L.parseCommandLine(cmd, { ...env, ...o.env }, { cwd: o.cwd || d }); return p.ok ? p.steps.map((x) => x.pipeline.map((y) => y.argv)) : p.reason; };
    for (const [cmd, say] of [["git diff --check -- src/{a,b}", /brace expansion/], ["x {1..3}", /brace expansion/], ["x {port},{log}", /brace expansion/],
      ["git diff --check -- $PATHS", /unquoted `\$PATHS` whose value/], ["eslint $GLOB", /unquoted `\$GLOB` whose value/], ["eslint src/${GLOB}", /unquoted `\$GLOB`/],
      ["T=~/x node t.js", /inside `KEY=…`/], ["T=a:~/x node t.js", /inside `KEY=…`/], ["ls ~root", /`~`/],
      ["x $UID", /`\$UID` \(a variable of the shell/], ["x $RANDOM", /RANDOM/], ["x \"$PPID\"", /PPID/], ["x $SHLVL", /SHLVL/], ["x $HOSTNAME", /not in the environment/], ["UID=0 x", /`UID=`/],
      ["ulimit -n 4096 && x", /`ulimit`/], ["umask 022 && x", /`umask`/], ["pushd api && x", /`pushd`/], ["declare A=1 && x", /`declare`/], ["time x", /`time`/], ["A+=1 x", /KEY\+=value/],
      ["cd api | x", /`cd` in a pipeline/], ["cd -P api && x", /`cd` with anything but/], ["echo -e a", /echo -e/], ["a |& b", /\|&/]]) {
      const got = why(cmd);
      check(`refused: ${cmd}`, typeof got === "string" && say.test(got), got);
    }
    const reads = (cmd, want, o) => check(`read as bash reads it: ${cmd}`, JSON.stringify(why(cmd, o)) === JSON.stringify(want), why(cmd, o));
    reads("curl http://localhost:{port}/ --log {log} {} @{u}", [[["curl", "http://localhost:{port}/", "--log", "{log}", "{}", "@{u}"]]]);
    reads("git diff -- \"$PATHS\" $FILE $PORT 'src/{a,b}'", [[["git", "diff", "--", "src/a src/b", "a.ts", "src/{a,b}"]]]);
    reads("$PORT A=1 x", [[["A=1", "x"]]]);
    check("a `?` or `*` in a `KEY=value` prefix is text, as in bash: nothing to quote", L.checkCommand("DATABASE_URL=postgres://u@h/db?sslmode=disable npm test") === null
      && L.parseCommandLine("A=x?b*[c] npm test", {}).steps[0].pipeline[0].env.A === "x?b*[c]" && !inside("A=x?b"));
    if (!WIN) {
      reads("cd api && git -C $PWD/x status", [[["cd", "api"]], [["git", "-C", `${realpathSync(d)}/api/x`, "status"]]]);
      reads("x $PWD", [[["x", realpathSync(d)]]], { env: { PWD: "/" } }); // a stale PWD is not the folder it runs in
      check("$home is not $HOME", JSON.stringify(why("x $home")) === '[[["x"]]]', why("x $home"));
    }
    const q = L.checkCommand("git diff --check -- $PATHS", { env });
    check("an unquoted variable: the quoted form is suggested, and the note says when that is wrong", q && q.rewrite === "git diff --check -- \"$PATHS\"" && /as ONE argument — if it is a list/.test(q.note), q);
    check("the doctor reads with the environment it runs in (the same reader, the same answer)", L.checkCommand("x $COHORTE_T", { env: { COHORTE_T: "a b" } }) !== null && L.checkCommand("x $COHORTE_T", { env: { COHORTE_T: "ab" } }) === null
      && L.checkProfileCommands({ commands: { lint: "x $COHORTE_T" } }, { env: { COHORTE_T: "a b" } }).length === 1);
  }

  section("a rewrite does what the original did under a shell");
  if (WIN || spawnSync("sh", ["-c", "exit 0"]).status !== 0) console.log("  - skipped (no POSIX sh to compare with)");
  else {
    mkdirSync(join(d, "api", "src"), { recursive: true });
    writeFileSync(join(d, "args.js"), "console.log(JSON.stringify(process.argv.slice(2)) + ' ' + (process.env.CI || '') + ' ' + require('path').basename(process.cwd()));\n");
    writeFileSync(join(d, "api", "args.js"), readFileSync(join(d, "args.js")));
    writeFileSync(join(d, "fail.js"), "console.log('failing'); process.exit(3);\n");
    const N = JSON.stringify(NODE);
    const pairs = [
      `${N} args.js one; ${N} args.js two`,
      `(cd api && ${N} args.js in-api)`,
      `export CI=yes && ${N} args.js with-env | cat`,
      `${N} args.js quiet 2>/dev/null`,
      `${N} args.js a # a comment`,
      `${N} args.js \\\n  continued \\\n  line`,
      `${N} fail.js || exit 7`,
      `${N} fail.js; ${N} args.js after`,          // differs on purpose: under `;` the failure was ignored
    ];
    for (const cmd of pairs) {
      const r = L.checkCommand(cmd);
      const sh = spawnSync("sh", ["-c", cmd], { cwd: d, encoding: "utf8" });
      const mine = await L.runCommandLine(r.rewrite, { cwd: d });
      if (cmd.includes("fail.js;")) {
        check("`fail; next` → `fail && next`: the failure now counts (sh: exit 0 after running `next`; rewritten: exit 3, `next` not run) — and the note says so",
          sh.status === 0 && mine.status === 3 && !/after/.test(mine.output) && /its failure was ignored/.test(r.note), `${sh.status} ${mine.status} ${mine.output}`);
      } else {
        const same = cmd.includes("|| exit") ? sh.status === 7 && mine.status === 3 && sh.stdout === mine.output : sh.status === mine.status && sh.stdout === mine.output;
        check(`same result as \`sh -c\`: ${cmd.replace(N, "node").replace(N, "node").replace(/\n/g, "⏎")}`, same, `sh ${sh.status} ${JSON.stringify(sh.stdout)} / rewritten ${JSON.stringify(r.rewrite)} ${mine.status} ${JSON.stringify(mine.output)}`);
      }
    }
    // a quoted glob reaches the program as written: it is the program that expands it now
    writeFileSync(join(d, "api", "src", "a.ts"), ""); writeFileSync(join(d, "api", "src", "b.ts"), "");
    const g = L.checkCommand(`${N} args.js api/src/*.ts`);
    const viaSh = spawnSync("sh", ["-c", `${N} args.js api/src/*.ts`], { cwd: d, encoding: "utf8" });
    const viaUs = await L.runCommandLine(g.rewrite, { cwd: d });
    check("a quoted glob is NOT expanded for the program (sh passed 2 files, the rewrite passes the pattern) — which is why the note says when that is right", /\["api\/src\/a\.ts","api\/src\/b\.ts"\]/.test(viaSh.stdout) && /\["api\/src\/\*\.ts"\]/.test(viaUs.output) && /expand patterns themselves/.test(g.note), viaUs.output);
  }

  section("checkProfileCommands — a whole profile");
  {
    const profile = {
      name: "demo",
      commands: {
        install: "pnpm install", typecheck: "pnpm -r typecheck", lint: "pnpm -r lint > lint.log", lint_quiet: "pnpm -r lint 2>&1 | tail -40",
        test: "pnpm -r test; echo done", test_quiet: "", format: "<fill in>", dev: "pnpm dev --port {port} &", dev_ready: "http://localhost:{port}/health",
        e2e: "playwright test tests/*.spec.ts", migrate: "pnpm db:migrate", migrate_down: null,
        security: ["pnpm audit --prod --audit-level high", "npm audit; gitleaks detect", "<secret scan>", 42,
          `P=specs/reports/security-scan.patch; ~/.claude/cohorte/pipeline/scripts/feature-diff.sh --default develop --patch > "$P" || exit 2; grep '^+' "$P" > "$P.added"; gitleaks stdin --redact --no-banner < "$P.added" && rm -f "$P" "$P.added"`],
      },
      verify: { enabled: true, db: "local", dev_server: { command: "pnpm dev --port {port} 2>&1 | tee {log}", ready: "curl -sf http://localhost:{port} || exit 1", port: 4000 },
        surfaces: { web: { base_url: "http://localhost:3000", paths: ["/"], smoke: "node smoke.js > /dev/null" }, api: { smoke: "node api-smoke.js" } } },
      surfaces: [{ name: "web", test_cmd: "pnpm --filter web test; true" }],
    };
    const all = L.profileCommands(profile);
    check("profileCommands lists commands.* (lists entry by entry) and the commands under verify — not URLs, placeholders, empty or non-string values",
      all.map((c) => c.key).join(" ") === "commands.install commands.typecheck commands.lint commands.lint_quiet commands.test commands.dev commands.e2e commands.migrate commands.security[0] commands.security[1] commands.security[4] verify.dev_server.command verify.dev_server.ready verify.surfaces.web.smoke verify.surfaces.api.smoke"
      && all.find((c) => c.key === "commands.security[1]").list === true && all.find((c) => c.key === "commands.test").list === false, all.map((c) => c.key));
    const found = L.checkProfileCommands(profile);
    const by = Object.fromEntries(found.map((f) => [f.key, f]));
    check("only the commands outside the subset come back, each with its key, its text and its reason",
      found.map((f) => f.key).join(" ") === "commands.lint commands.test commands.dev commands.e2e commands.security[1] commands.security[4] verify.dev_server.ready verify.surfaces.web.smoke"
      && found.every((f) => typeof f.reason === "string" && f.reason && typeof f.note === "string" && f.note && f.command === all.find((c) => c.key === f.key).command), found.map((f) => f.key));
    check("…a rewrite where it is mechanical", by["commands.test"].rewrite === "pnpm -r test && echo done" && by["commands.e2e"].rewrite === "playwright test 'tests/*.spec.ts'" && by["verify.dev_server.ready"].rewrite === "curl -sf http://localhost:{port}"
      && by["verify.surfaces.web.smoke"].rewrite === "node smoke.js" && JSON.stringify(by["commands.security[1]"].rewrite) === JSON.stringify(["npm audit", "gitleaks detect"])
      && by["commands.security[4]"].rewrite === "node ~/.claude/cohorte/pipeline/scripts/secret-scan.cjs gitleaks --default develop", by);
    check("…none where it is not: `> lint.log`, a background `&`", by["commands.lint"].rewrite === null && /lint\.log/.test(by["commands.lint"].note) && by["commands.dev"].rewrite === null && /verify\.dev_server/.test(by["commands.dev"].note));
    check("a profile with nothing to say: []", L.checkProfileCommands({ commands: { test: "pnpm test" } }).length === 0 && L.checkProfileCommands({}).length === 0 && L.checkProfileCommands(null).length === 0 && L.checkProfileCommands({ commands: "nope", verify: [] }).length === 0);
    // applying every rewrite leaves a profile the checker has nothing to say about, except what needs a human
    const fixed = JSON.parse(JSON.stringify(profile));
    fixed.commands.security = fixed.commands.security.flatMap((c, k) => { const f = by[`commands.security[${k}]`]; return f && f.rewrite ? [].concat(f.rewrite) : [c]; });
    for (const f of found) { if (!f.rewrite || f.key.startsWith("commands.security")) continue; const path = f.key.split("."); let o = fixed; for (const k of path.slice(0, -1)) o = o[k]; o[path[path.length - 1]] = f.rewrite; }
    check("with every suggested rewrite applied, only the two commands that need a human are left", L.checkProfileCommands(fixed).map((f) => f.key).join(" ") === "commands.lint commands.dev", L.checkProfileCommands(fixed).map((f) => f.key));
  }

} finally {
  rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

if (failures) { console.error(`\ntest-profile-commands: ${failures} check(s) failed`); process.exit(1); }
console.log("\ntest-profile-commands: all checks passed");
