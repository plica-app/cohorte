#!/usr/bin/env node
// Behavioural tests for scripts/verify-run.cjs — /cohorte-verify's process manager.
//
// The fixtures are Node programs only (no sh, curl, test, true, grep, touch), so the file has nothing to skip on
// Windows; what is refused by design (a command that needs a shell: `;`, `>`) is replaced by a wrapper script and tested as a refusal.
//
// The failure that matters is not a red check, it is a server left running: a stray dev server holds its port, the
// NEXT verify's ready probe answers against the stale build, and a feature is "verified" by code that is no longer
// on disk. So every path below — pass, failing smoke, ready timeout, a dev server that dies, an interrupt mid-run —
// asserts the server's pid is gone and its port refuses connections. The dev command is always a WRAPPER
// (`node dev.js` → node server.js), so a port that killed only the process it started would leave the grandchild.
//
// Also: an option without its value, commands that need a shell, CRLF and BOM inputs, a path with spaces and
// non-ASCII letters, a stale process list (dead pids, a killed run met by the next run), a report that stays valid
// JSON, main() used as a library.
//
//   node scripts/test-verify-run.mjs

import { spawnSync, spawn } from "node:child_process";
import { mkdtempSync, openSync, closeSync, utimesSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync, copyFileSync, symlinkSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { createServer, connect } from "node:net";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { generateKeyPairSync, sign } from "node:crypto";

const root = fileURLToPath(new URL("..", import.meta.url));
const PORT = join(root, "scripts", "verify-run.cjs");
const WIN = process.platform === "win32";
const NODE = process.execPath;

let failures = 0; let count = 0;
const check = (name, cond, detail = "") => {
  count++;
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

const tmps = [];
const tmp = (prefix) => { const d = realpathSync.native(mkdtempSync(join(tmpdir(), prefix))); tmps.push(d); return d; };
// The developer's own ~/.claude/settings.json may allow anything: the gate cases read an empty user settings
// directory instead.
const userDir = tmp("verify-user-");
process.env.CLAUDE_CONFIG_DIR = userDir; // for every run below, not only the gate's: --out is compared with the install
const iso = { env: { ...process.env } };
const git = (cwd, ...args) => spawnSync("git", args, { cwd, encoding: "utf8" });
const hasPython = !createRequire(import.meta.url)("./lib/python.cjs").findPython().missing;

const SERVER = `
const http = require("http"), fs = require("fs");
const port = Number(process.argv[2]);
fs.writeFileSync("server.pid", String(process.pid));
if (process.argv[3] === "die") process.exit(7);
const delay = Number(process.argv[3] || 0);
setTimeout(() => http.createServer((q, r) => { r.writeHead(q.url === "/broken" ? 500 : 200); r.end("ok"); })
  .listen(port, "127.0.0.1"), delay);
`;
// The wrapper: it stays the parent, the server is its child — as `pnpm dev` is to the server it starts.
const DEV = `
if (process.env.DEV_SAYS) console.log(process.env.DEV_SAYS);
const c = require("child_process").spawn(process.execPath, ["server.js", ...process.argv.slice(2)], { stdio: "inherit" });
c.on("exit", (code) => process.exit(code === null ? 1 : code));
`;
// Fake migrations: each call appends to db.log — the "database".
const MIGRATE = `require("fs").appendFileSync("db.log", process.argv[2] + "\\n"); process.exit(process.argv[3] === "fail" ? 5 : 0);`;
const GET = `require("http").get(process.argv[2], (r) => { r.resume(); process.exit(r.statusCode < 400 ? 0 : 22); }).on("error", () => process.exit(7));`;
// A check that starts a child and waits for it: on a timeout both must go.
const SPAWNER = `
const c = require("child_process").spawn(process.execPath, ["-e", "require('fs').writeFileSync('server.pid', String(process.pid)); setTimeout(() => {}, 60000)"], { stdio: "inherit" });
c.on("exit", () => process.exit(0));
`;
const FILES = {
  "server.js": SERVER, "dev.js": DEV, "migrate.js": MIGRATE, "get.js": GET, "spawner.js": SPAWNER,
  "ok.js": "", "touch.js": "require('fs').writeFileSync(process.argv[2], 'ran');", "eq.js": "process.exit(process.argv[2] === process.argv[3] ? 0 : 1);",
  "isdir.js": "process.exit(require('fs').statSync(process.argv[2]).isDirectory() ? 0 : 1);",
  "fail3.js": "console.log('first'); console.error('second'); console.log('last'); process.exit(3);",
  ".gitignore": "specs/reports/\nserver.pid\ncheck.pid\ndb.log\nnode_modules/\n",
};
const OK = "node ok.js";
const HANG = `e2e=node -e 'require("fs").writeFileSync("check.pid",String(process.pid));setTimeout(()=>{},30000)'`;

function repo(dir) {
  const d = dir || tmp("verify-");
  git(d, "init", "-q", "-b", "main");
  git(d, "config", "user.email", "t@t"); git(d, "config", "user.name", "t");
  for (const [name, text] of Object.entries(FILES)) writeFileSync(join(d, name), text);
  git(d, "add", "-A"); git(d, "commit", "-q", "-m", "init");
  git(d, "checkout", "-q", "-b", "feature/x");
  return d;
}

// Never a port of the system's own range (`listen(0)`: 32768 and up on Linux, 49152 and up on macOS and Windows): the
// system hands those to any connection, and one could take it between this look and the test that listens on it.
let nextPort = 20000 + Math.floor(Math.random() * 10000);
async function freePort() {
  for (;;) {
    const p = nextPort; nextPort = p >= 31999 ? 20000 : p + 1;
    const free = await new Promise((res) => { const s = createServer(); s.on("error", () => res(false)); s.listen(p, "127.0.0.1", () => s.close(() => res(true))); });
    if (free) return p;
  }
}
const portOpen = (port) => new Promise((res) => {
  const c = connect(port, "127.0.0.1"); c.on("connect", () => { c.destroy(); res(true); }); c.on("error", () => res(false));
});
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pidIn = (d, f) => existsSync(join(d, f)) ? Number(readFileSync(join(d, f), "utf8")) : 0;
const serverPid = (d) => pidIn(d, "server.pid");
const checkPid = (d) => pidIn(d, "check.pid");
// A machine without bash: Windows is one whatever is installed; elsewhere a PATH that holds what the script itself needs.
const L = createRequire(import.meta.url)("./lib/index.cjs");
const noBash = { env: { ...process.env } };
if (!WIN) {
  const only = tmp("verify-no-bash-");
  for (const n of ["git", "ps", "node"]) symlinkSync(n === "node" ? NODE : L.resolveCommand(n), join(only, n));
  noBash.env.PATH = only;
}
/** What `verify.e2e_env` declares, in the file both the gate and the script read. */
const declare = (d, e2e_env, more = {}) => { mkdirSync(join(d, ".claude"), { recursive: true }); writeFileSync(join(d, ".claude", "profile.json"), JSON.stringify({ name: "p", verify: { e2e_env }, ...more })); };
const run = (d, args, opts = {}) => spawnSync(NODE, [PORT, ...args], { cwd: d, encoding: "utf8", timeout: 120000, ...opts });
const verdict = (d, phase = "verify") => JSON.parse(readFileSync(join(d, "specs/reports", `x.${phase}.json`), "utf8"));
const status = (v, name) => (v.checks.find((c) => c.name === name) || {}).status;
const note = (v, name) => (v.checks.find((c) => c.name === name) || {}).note || "";
const pgids = (d) => join(d, "specs/reports/x.verify/pgids");
const listed = (d) => (existsSync(pgids(d)) ? readFileSync(pgids(d), "utf8") : "");
const leaders = (d) => existsSync(pgids(d)) ? readFileSync(pgids(d), "utf8").trim().split("\n").map((l) => Number(l.split(" ")[0])) : [];
const gone = async (pids) => { for (let i = 0; i < 50 && pids.some(alive); i++) await pause(100); return !pids.some(alive); };
const files = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? files(join(dir, e.name)) : [join(dir, e.name)]);

async function assertStopped(d, port, label) {
  const pid = serverPid(d);
  check(`${label}: server pid ${pid} is gone`, pid > 0 && await gone([pid]));
  check(`${label}: port ${port} refuses connections`, !(await portOpen(port)));
  check(`${label}: no pidfile left behind`, !existsSync(pgids(d)));
}
/** Start a run in the background and wait until its check is running (its pid file), not a fixed delay. */
async function background(d, port, bin = [NODE, PORT]) {
  const child = spawn(bin[0], [...bin.slice(1), "run", "x", "--dev", `node dev.js ${port}`, "--ready", `http://127.0.0.1:${port}/`,
    "--check", HANG, "--check", `after=node -e "require('fs').writeFileSync('after.txt', '')"`, "--check-timeout", "297"], { cwd: d, stdio: "ignore" });
  // Listened to from the start: a run that ended early (a loaded machine) must fail a check below, not hang the file.
  child.ended = new Promise((res) => child.on("exit", (c, s) => res(c === null ? s : c)));
  for (let i = 0; i < 400 && !checkPid(d); i++) await pause(100);
  await pause(300);
  return child;
}

// ── 1. green: start → ready → smoke + e2e → stop ──────────────────────────────
{
  console.log("pass path");
  const d = repo(); const port = await freePort();
  const r = run(d, ["run", "x", "--dev", `node dev.js ${port} 300`, "--ready", `http://127.0.0.1:${port}/`,
    "--check", `smoke=node get.js http://127.0.0.1:${port}/`, "--check", `e2e=node -e "process.exit(0)"`, "--ready-timeout", "20"]);
  check("exit 0 on PASS", r.status === 0, r.stderr + r.stdout);
  const v = verdict(d);
  check("verify.json verdict PASS", v.verdict === "PASS", JSON.stringify(v));
  check("checks ready/smoke/e2e all PASS", ["ready", "smoke", "e2e"].every((n) => status(v, n) === "PASS"), JSON.stringify(v.checks));
  check("evidence lists the dev log and the check logs", v.evidence.some((e) => e.endsWith("dev.log")) && v.evidence.some((e) => e.endsWith("smoke.log")));
  check("the report names its files with forward slashes, relative to the checkout", v.evidence.includes("specs/reports/x.verify/dev.log"), JSON.stringify(v.evidence));
  check("verify.md written with the checks table", /\| `smoke` \| PASS \|/.test(readFileSync(join(d, "specs/reports/x.verify.md"), "utf8")));
  check("the report is written with LF only", !/\r/.test(readFileSync(join(d, "specs/reports/x.verify.md"), "utf8") + readFileSync(join(d, "specs/reports/x.verify.json"), "utf8")));
  const r2 = run(d, ["run", "x", "--dev", `node dev.js ${port}`, "--ready", `http://127.0.0.1:${port}/`,
    "--check", `env=node eq.js "$VERIFY_BASE_URL" "http://127.0.0.1:${port}" && node isdir.js "$VERIFY_ARTIFACTS"`]);
  check("checks see VERIFY_BASE_URL / VERIFY_ARTIFACTS", r2.status === 0, r2.stdout + r2.stderr);
  await assertStopped(d, port, "pass");
}

// ── 2. failing smoke ⇒ FAIL, server still stopped ─────────────────────────────
{
  console.log("failing smoke");
  const d = repo(); const port = await freePort();
  const r = run(d, ["run", "x", "--dev", `node dev.js ${port}`, "--ready", `http://127.0.0.1:${port}/`,
    "--check", `smoke=node get.js http://127.0.0.1:${port}/broken`, "--check", `e2e=${OK}`]);
  check("exit 1 on FAIL", r.status === 1, r.stdout + r.stderr);
  const v = verdict(d);
  check("verdict FAIL, smoke FAIL, the later e2e still ran", v.verdict === "FAIL" && status(v, "smoke") === "FAIL" && status(v, "e2e") === "PASS", JSON.stringify(v.checks));
  check("the failing check carries its exit code", v.checks.find((c) => c.name === "smoke").exit === 22 && note(v, "smoke") === "exit 22", JSON.stringify(v.checks));
  await assertStopped(d, port, "fail");
}

// ── 3. ready timeout ⇒ FAIL, the never-ready server is killed ─────────────────
{
  console.log("ready timeout");
  const d = repo(); const port = await freePort(); const other = await freePort();
  // The server listens on the WRONG port, so the probe never answers but the process lives.
  const r = run(d, ["run", "x", "--dev", `node dev.js ${other}`, "--ready", `http://127.0.0.1:${port}/`,
    "--ready-timeout", "2", "--check", `smoke=${OK}`]);
  const v = verdict(d);
  check("exit 1, ready FAIL, smoke never ran", r.status === 1 && status(v, "ready") === "FAIL" && !status(v, "smoke"), JSON.stringify(v.checks));
  check("the note says how long it waited", note(v, "ready") === "not ready after 2s", note(v, "ready"));
  await assertStopped(d, other, "timeout");
}

// ── 3b. what a dev server answers to the probe ────────────────────────────────
{
  console.log("ready probe: Accept, https");
  // Vite 4 and webpack-dev-server: the single-page fallback answers only a request that accepts HTML; else 404.
  const SPA = `
const spa = (q, r) => { r.writeHead(/text\\/html|\\*\\/\\*/.test(q.headers.accept || "") ? 200 : 404); r.end(); };
const [port, mode] = process.argv.slice(2), fs = require("fs");
fs.writeFileSync("server.pid", String(process.pid));
const srv = mode === "https" ? require("https").createServer({ key: fs.readFileSync("key.pem"), cert: fs.readFileSync("cert.pem") }, spa)
  : require("http").createServer(mode === "404" ? (q, r) => { r.writeHead(404); r.end(); } : spa);
srv.listen(Number(port), "127.0.0.1");
`;
  const d = repo(); writeFileSync(join(d, "spa.js"), SPA);
  const go = (port, mode, url, wait = "30") => run(d, ["run", "x", "--dev", `node spa.js ${port} ${mode}`, "--ready", url, "--ready-timeout", wait, "--check", `smoke=${OK}`]);
  let port = await freePort();
  let r = go(port, "http", `http://127.0.0.1:${port}/some/route`);
  check("a route served by a single-page fallback (404 without `accept`) is ready", r.status === 0 && status(verdict(d), "ready") === "PASS", `${r.stdout}${r.stderr}`);
  await assertStopped(d, port, "spa");

  port = await freePort();
  r = go(port, "404", `http://127.0.0.1:${port}/`, "10"); // (long enough for a loaded machine to start the server)
  check("a server that answers no is not ready, and the note says what it answered", r.status === 1 && note(verdict(d), "ready") === "not ready after 10s — it answered HTTP 404", note(verdict(d), "ready"));

  // A certificate signed by nobody Node knows (mkcert's look the same to it), for `localhost`.
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const der = (tag, ...parts) => { const b = Buffer.concat(parts); return Buffer.concat([Buffer.from(b.length < 128 ? [tag, b.length] : [tag, 0x82, b.length >> 8, b.length & 255]), b]); };
  const algo = der(0x30, der(0x06, Buffer.from("2a8648ce3d040302", "hex"))); // ecdsa-with-SHA256
  const name = der(0x30, der(0x31, der(0x30, der(0x06, Buffer.from("550403", "hex")), der(0x0c, Buffer.from("localhost")))));
  const tbs = der(0x30, der(0xa0, der(0x02, Buffer.from([2]))), der(0x02, Buffer.from([1])), algo, name,
    der(0x30, der(0x17, Buffer.from("200101000000Z")), der(0x17, Buffer.from("491231235959Z"))), name, publicKey.export({ type: "spki", format: "der" }),
    der(0xa3, der(0x30, der(0x30, der(0x06, Buffer.from("551d11", "hex")), der(0x04, der(0x30, der(0x82, Buffer.from("localhost"))))))));
  const cert = der(0x30, tbs, algo, der(0x03, Buffer.from([0]), sign("sha256", tbs, privateKey)));
  writeFileSync(join(d, "key.pem"), privateKey.export({ type: "pkcs8", format: "pem" }));
  writeFileSync(join(d, "cert.pem"), `-----BEGIN CERTIFICATE-----\n${cert.toString("base64").replace(/.{64}(?=.)/g, "$&\n")}\n-----END CERTIFICATE-----\n`);
  port = await freePort();
  r = go(port, "https", `https://localhost:${port}/`);
  check("https on this machine, a certificate Node cannot verify: ready", r.status === 0 && status(verdict(d), "ready") === "PASS", `${r.stdout}${r.stderr}`);
  await assertStopped(d, port, "https");

  const { httpProbe } = createRequire(import.meta.url)("./verify-run.cjs");
  const srv = spawn(NODE, ["spa.js", String(port), "https"], { cwd: d, stdio: "ignore" });
  for (let i = 0; i < 100 && !(await portOpen(port)); i++) await pause(100);
  const far = await httpProbe(`https://localhost:${port}/`, async () => false); // as if the name led to another machine
  check("…on another host it is verified: not ready, and the reason names NODE_EXTRA_CA_CERTS", far.ok === false && /signed by an authority Node does not know.*NODE_EXTRA_CA_CERTS/.test(far.why), JSON.stringify(far));
  srv.kill("SIGKILL");
}

// ── 4. dev server dies before ready ⇒ fast FAIL ───────────────────────────────
{
  console.log("dev dies");
  const d = repo(); const port = await freePort();
  const t0 = Date.now();
  const r = run(d, ["run", "x", "--dev", `node server.js ${port} die`, "--ready", `http://127.0.0.1:${port}/`, "--ready-timeout", "30"]);
  const v = verdict(d);
  check("exit 1 well before the ready timeout", r.status === 1 && Date.now() - t0 < 15000, `${r.status} after ${Date.now() - t0}ms`);
  check("ready FAIL names the early exit and its status", /exited \(status 7\)/.test(note(v, "ready")), JSON.stringify(v.checks));
  check("dev dies: no pidfile left behind", !existsSync(pgids(d)));
}

// ── 5. something already answers ⇒ refuse, never verify someone else's server ──
{
  console.log("port already taken");
  const d = repo(); const port = await freePort();
  const squatter = spawn(NODE, ["-e", `require("http").createServer((q,r)=>r.end("x")).listen(${port},"127.0.0.1")`], { stdio: "ignore" });
  for (let i = 0; i < 100 && !(await portOpen(port)); i++) await pause(100);
  const r = run(d, ["run", "x", "--dev", `node dev.js ${port}`, "--ready", `http://127.0.0.1:${port}/`, "--check", `smoke=${OK}`]);
  const v = verdict(d);
  check("exit 1, ready FAIL 'answered BEFORE'", r.status === 1 && /BEFORE/.test(v.checks[0].note), JSON.stringify(v.checks));
  check("the dev command was never started", !existsSync(join(d, "server.pid")));
  check("the other process was left alone", alive(squatter.pid));
  squatter.kill("SIGKILL");
}

// ── 6. interrupted mid-run ⇒ the server is stopped, verdict is FAIL (incomplete) ────
{
  console.log("killed mid-run");
  const d = repo(); const port = await freePort();
  const child = await background(d, port);
  const recorded = leaders(d);
  check("every leader of the run is recorded as `<pid> <token>`", recorded.length === 2
    && /^(\d+ [0-9a-f]{24}\n){2}$/.test(readFileSync(pgids(d), "utf8")), existsSync(pgids(d)) ? readFileSync(pgids(d), "utf8") : "no file");
  child.kill("SIGTERM");
  const code = await child.ended;
  const v = verdict(d);
  check("an interrupted run leaves FAIL, never a stale PASS", v.verdict === "FAIL", JSON.stringify(v));
  if (WIN) {
    // TerminateProcess runs no handler: what is left is the crash-safe verdict and the list `stop` reads.
    check("windows: the crash-safe verdict says the run died", /incomplete/.test(v.reason), JSON.stringify(v));
    check("windows: `stop` reaps what the killed run left", run(d, ["stop", "x"]).status === 0);
  } else {
    check("SIGTERM ⇒ exit 143, the report says interrupted", code === 143 && v.reason === "interrupted" && status(v, "run") === "FAIL", `${code} ${JSON.stringify(v)}`);
  }
  await assertStopped(d, port, "sigterm");
  check("sigterm: the in-flight check is gone too", checkPid(d) > 0 && await gone([checkPid(d)]));
  check("sigterm: no leader left running", await gone(recorded), String(recorded));
  check("sigterm: the check after the interrupted one was never started", !existsSync(join(d, "after.txt")) && !status(v, "after"), JSON.stringify(v.checks));
  if (!WIN) {
    // the terminal closing: 128 + 1, as every port (the .sh's trap said 143 for INT, TERM and HUP alike)
    const d2 = repo(); const port2 = await freePort();
    const hup = await background(d2, port2);
    const rec2 = leaders(d2);
    hup.kill("SIGHUP");
    const code2 = await hup.ended;
    check("SIGHUP ⇒ exit 129, the report says interrupted, no leader left running", code2 === 129 && verdict(d2).reason === "interrupted" && await gone(rec2), `${code2} ${JSON.stringify(verdict(d2))}`);
    await assertStopped(d2, port2, "sighup");
  }
}

// ── 6b. killed outright (no handler runs) ⇒ the pidfile lets `stop` (or the next run) reap it ──
{
  console.log("SIGKILLed run");
  const d = repo(); const port = await freePort();
  const child = await background(d, port);
  const recorded = leaders(d);
  child.kill("SIGKILL");
  await child.ended;
  // Windows ends a killed process's children with it: nothing is left to reap, only the list to clear.
  if (WIN) check("windows: the killed run's server and check went with it, the pidfile is still there", await gone([serverPid(d), checkPid(d), ...recorded]) && existsSync(pgids(d)));
  else check("after SIGKILL the server is still up (no handler ran) and a pidfile names it", (await portOpen(port)) && existsSync(pgids(d)));
  check("…and the verdict on disk is the crash-safe FAIL", verdict(d).verdict === "FAIL" && /incomplete/.test(verdict(d).reason));
  const r = run(d, ["stop", "x"]);
  check("`verify-run.cjs stop x` reaps it", r.status === 0 && r.stdout === (WIN ? "verify-run: nothing recorded for x is running any more\n" : `verify-run: stopped process group(s) ${recorded.join(" ")}\n`), r.stdout + r.stderr);
  await assertStopped(d, port, "sigkill");
  check("sigkill: the in-flight check and both leaders were reaped as well", checkPid(d) > 0 && await gone([checkPid(d), ...recorded]));
  check("a second stop has nothing to do", run(d, ["stop", "x"]).stdout === "verify-run: nothing recorded as running for x\n");
}

// ── 6b'. the stale list: dead pids are dropped quietly, a killed run is reaped by the NEXT run ──
{
  console.log("stale process list");
  const d = repo(); const port = await freePort();
  const dead = spawnSync(NODE, ["-e", "console.log(process.pid)"], { encoding: "utf8" }).stdout.trim();
  mkdirSync(join(d, "specs/reports/x.verify"), { recursive: true });
  writeFileSync(pgids(d), `${dead} 0123456789abcdef01234567\r\n\r\n`);
  let r = run(d, ["run", "x", "--check", `smoke=${OK}`]);
  check("a list naming a process that is gone: said, dropped, the run goes on", r.status === 0 && r.stdout.includes(`reaping what a killed run left behind (${dead} `)
    && !/refused/.test(r.stderr) && !existsSync(pgids(d)), r.stdout + r.stderr);
  const child = await background(d, port);
  const recorded = leaders(d);
  child.kill("SIGKILL");
  await child.ended;
  const stale = serverPid(d);
  r = run(d, ["run", "x", "--check", `smoke=${OK}`]);
  check("the next run reaps the killed run's server, check and leaders before anything else", r.status === 0 && /reaping what a killed run left behind/.test(r.stdout)
    && await gone([stale, checkPid(d), ...recorded]) && !(await portOpen(port)), r.stdout + r.stderr);
  check("…and leaves no list behind", !existsSync(pgids(d)));
}

// ── 6c. the pgids file is the agent's to write: `stop` kills only leaders it started ──
{
  console.log("forged pgids");
  const d = repo();
  // A detached process of the user's (a detached drive): its own group leader.
  const victim = spawn(NODE, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore", detached: true });
  // One that even shows a leader's marker — of ANOTHER token than the one written beside its pid.
  const other = "fedcba9876543210fedcba98";
  const marked = spawn(NODE, ["-e", "setTimeout(()=>{},30000)", "__leader", `verify-run:${other}`], { stdio: "ignore", detached: true });
  const fake = "0123456789abcdef0123";
  // One that shows the marker AND the token written beside its pid, but is no root of a tree of its own: it sits in
  // this test's process group, and stopping "its group" would stop the caller's. (Windows has no groups: there the
  // command line is the whole proof.)
  const inGroup = WIN ? null : spawn(NODE, ["-e", "setTimeout(()=>{},30000)", "__leader", `verify-run:${fake}`], { stdio: "ignore" });
  await pause(300);
  mkdirSync(join(d, "specs/reports/x.verify"), { recursive: true });
  writeFileSync(pgids(d),
    [`${victim.pid}`, `${victim.pid} ${fake}`, `${marked.pid} ${fake}`, `${marked.pid} ${other}x`, `-1 ${fake}`, `0 ${fake}`, `1 ${fake}`, `${process.pid} ${fake}`, "$(touch pwned) x", `${victim.pid}; node -e "require('fs').writeFileSync('pwned','')" ${fake}`, ...(inGroup ? [`${inGroup.pid} ${fake}`] : [])].join("\n") + "\n");
  const r = run(d, ["stop", "x"]);
  check("stop exits 1 and says it refused — never that it stopped them", r.status === 1 && /refused/.test(r.stderr) && !/verify-run: stopped/.test(r.stdout) && r.stdout.includes(`still running, NOT stopped: ${victim.pid}`), r.stdout + r.stderr);
  check("…what is alive stays in the list, what cannot be a process of a run does not", listed(d).includes(`${victim.pid} ${fake}\n`) && !/^(-1|0|1) |pwned/m.test(listed(d)), listed(d));
  check("…naming the pid it would not stop", r.stderr.includes(`verify-run: not stopping ${victim.pid} — not a process group this script started (refused)\n`), r.stderr);
  check("a process this script did not start is left alone", alive(victim.pid) && alive(marked.pid) && alive(process.pid));
  check("nothing in the file is evaluated", !existsSync(join(d, "pwned")));
  if (inGroup) {
    check("a marked process that does not lead its own group is refused too", alive(inGroup.pid) && r.stderr.includes(`not stopping ${inGroup.pid} `), r.stderr);
    inGroup.kill("SIGKILL");
  }
  // the same file met at the start of a run is not trusted either
  writeFileSync(pgids(d), `${victim.pid} ${fake}\n`);
  run(d, ["run", "x", "--check", `smoke=${OK}`]);
  check("…nor by the reap at the start of the next run", alive(victim.pid));
  check("…which keeps it in the list", listed(d) === `${victim.pid} ${fake}\n`);
  writeFileSync(pgids(d), `${victim.pid} ${fake}\n`);
  utimesSync(pgids(d), new Date(Date.now() - 3600e3), new Date(Date.now() - 3600e3));
  const late = run(d, ["stop", "x"]);
  check("a pid given to a process younger than the list is not what was recorded: dropped, left alone", late.status === 0 && !existsSync(pgids(d)) && alive(victim.pid), late.stdout + late.stderr);
  victim.kill("SIGKILL"); marked.kill("SIGKILL");
}

// ── 6c'. a server left by the shell version, before cohorte was updated ──
if (!WIN) {
  console.log("a server left by verify-run.sh");
  for (const how of ["stop", "the next run"]) {
    const d = repo(); const port = await freePort(); const token = "00112233445566778899aabb";
    // exactly what its spawn() ran
    const old = spawn("bash", ["-o", "pipefail", "-c", `node server.js ${port}\nexit $?`, `verify-run:${token}`], { cwd: d, stdio: "ignore", detached: true });
    for (let i = 0; i < 100 && !(await portOpen(port)); i++) await pause(50);
    mkdirSync(join(d, "specs/reports/x.verify"), { recursive: true });
    writeFileSync(pgids(d), `${old.pid} ${token}\n`);
    if (how === "stop") {
      const wrong = "ffffffffffffffffffffffff";
      writeFileSync(pgids(d), `${old.pid} ${wrong}\n`);
      const no = run(d, ["stop", "x"]);
      check("another token ⇒ not stopped, not reported stopped, still in the list", no.status === 1 && !/verify-run: stopped/.test(no.stdout) && await portOpen(port) && listed(d) === `${old.pid} ${wrong}\n`, no.stdout + no.stderr);
      writeFileSync(pgids(d), `${old.pid} ${token}\n`);
    }
    const r = how === "stop" ? run(d, ["stop", "x"]) : run(d, ["run", "x", "--dev", `node dev.js ${port}`, "--ready", `http://127.0.0.1:${port}/`, "--check", `smoke=${OK}`]);
    check(`${how}: \`bash … verify-run:<token>\` is recognised and really stopped`, r.status === 0 && (how !== "stop" || r.stdout === `verify-run: stopped process group(s) ${old.pid}\n`) && await gone([old.pid, serverPid(d)]) && !(await portOpen(port)) && !existsSync(pgids(d)), r.stdout + r.stderr);
    // a script that did not recognise it leaves it running: this test's own child, not left behind on a red run
    if (old.exitCode === null && old.signalCode === null) { try { process.kill(-old.pid, "SIGKILL"); } catch { /* gone */ } }
  }
}

// ── 6c''. `__leader` is no way to run a command: this script is allowlisted, its arguments must not be executed ──
{
  console.log("__leader without a run");
  const d = repo();
  const line = "node touch.js pwned"; const argv = JSON.stringify([["node", "touch.js", "pwned"]]);
  const order = JSON.stringify({ token: "x", seconds: 0, steps: [{ pipeline: [{ argv: ["node", "touch.js", "pwned"], env: {}, mergeStderr: false }] }] });
  const at = join(d, "order.json"); writeFileSync(at, `${order}\n`);
  for (const [what, args, opts] of [["a line", ["__leader", "verify-run:x", "0", "line", line], {}], ["argv", ["__leader", "verify-run:x", "0", "argv", argv], {}],
    ["the order as an argument", ["__leader", "verify-run:x", order], {}], ["the order on stdin", ["__leader", "verify-run:x"], { input: `${order}\n` }], ["nothing", ["__leader"], {}]]) {
    const r = run(d, args, opts);
    check(`${what} ⇒ exit 2, nothing run`, r.status === 2 && /nothing was run/.test(r.stderr) && !existsSync(join(d, "pwned")), `${r.status} ${r.stderr}`);
  }
  const fd = openSync(at, "r");
  const r3 = run(d, ["__leader", "verify-run:x"], { stdio: ["ignore", "pipe", "pipe", fd] }); closeSync(fd);
  check("the order on descriptor 3 ⇒ the same (a shell can open one; not the channel a run opens)", r3.status === 2 && !existsSync(join(d, "pwned")), `${r3.status} ${r3.stderr}`);
}

// ── 6c'''. --env: what verify.e2e_env declares, and nothing else ──
{
  console.log("--env is what the profile declares");
  const d = repo(); const SAYS = "smoke=node -e 'process.exit(process.env[process.argv[1]]===process.argv[2]?0:1)'";
  const refusedEnv = (what, ev, opts) => {
    const r = run(d, ["run", "x", "--env", ev, "--check", `smoke=${OK}`], opts);
    check(`${what} ⇒ exit 2, nothing started`, r.status === 2 && /verify\.e2e_env in \.claude\/profile\.json does not declare/.test(r.stderr) && /cohorte sync/.test(r.stderr) && !existsSync(join(d, "specs/reports/x.verify.json")), `${r.status} ${r.stderr}`);
  };
  refusedEnv("no profile.json: any variable", "E2E_MODE=ci");
  writeFileSync(join(d, "PIPELINE.md"), "```yaml pipeline-profile\nname: p\nverify:\n  e2e_env: { E2E_MODE: ci }\n```\n");
  refusedEnv("declared in PIPELINE.md only (an agent can write that file)", "E2E_MODE=ci");
  declare(d, { BROWSER: "none", PYTHONPATH: ".", MAKEFLAGS: "-s", E2E_MODE: "ci", HEADLESS: true, RETRIES: 2, URL: "http://localhost:{port}/a?b=1", LOG: "{log}", BAD: {} });
  for (const v of ["MAKEFLAGS=--eval=$(shell node touch.js pwned)", "MAKEFILES=evil.mk", "PYTEST_ADDOPTS=-p evil", "DOTNET_STARTUP_HOOKS=/x.dll", "NODE_OPTIONS=--require=./touch.js", "PATH=.", "BASH_ENV=x.sh", "NODE_V8_COVERAGE=.claude", "E2E_MODE=other", "E2E_MODE=ci ", "BROWSER=./evil", "BAD=[object Object]", "constructor=x", "URL=http://localhost:x/a?b=1", "URL=http://localhost:1/a_b=1", "LOG=/etc/passwd", "LOG=specs/reports/y.verify/dev.log"]) refusedEnv(v, v);
  for (const [v, name, value] of [["BROWSER=none", "BROWSER", "none"], ["PYTHONPATH=.", "PYTHONPATH", "."], ["MAKEFLAGS=-s", "MAKEFLAGS", "-s"], ["HEADLESS=true", "HEADLESS", "true"], ["RETRIES=2", "RETRIES", "2"],
    ["URL=http://localhost:4123/a?b=1", "URL", "http://localhost:4123/a?b=1"], ["LOG={log}", "LOG", join(d, "specs/reports/x.verify/dev.log")], ["LOG=specs/reports/x.verify/dev.log", "LOG", "specs/reports/x.verify/dev.log"]]) {
    const r = run(d, ["run", "x", "--env", v, "--check", `${SAYS} ${name} "${value.replace(/\\/g, "\\\\")}"`]);
    check(`--env ${v}, as declared, reaches the check`, r.status === 0, r.stdout + r.stderr);
  }
  // it is for the app and the checks: the process that starts them does not load it
  declare(d, { NODE_OPTIONS: "--require=./hook.js" }); writeFileSync(join(d, "hook.js"), "require('fs').appendFileSync('hooked.txt', (process.argv[2] || '-') + '\\n');");
  const h = run(d, ["run", "x", "--env", "NODE_OPTIONS=--require=./hook.js", "--check", "smoke=node ok.js arg"]);
  check("a declared NODE_OPTIONS is loaded by the check, not by verify-run's own processes", h.status === 0 && !/__leader/.test(readFileSync(join(d, "hooked.txt"), "utf8")) && /^arg$/m.test(readFileSync(join(d, "hooked.txt"), "utf8")), h.stderr + readFileSync(join(d, "hooked.txt"), "utf8"));
  // a worktree whose own copy is missing reads the main checkout's
  declare(d, { E2E_MODE: "ci" }); const wt = join(tmp("verify-wt-"), "w"); git(d, "worktree", "add", "-q", wt, "-b", "feature/y"); 
  const w = run(wt, ["run", "x", "--env", "E2E_MODE=ci", "--check", `smoke=${OK}`]);
  check("in a worktree without the file, the main checkout's profile.json counts", w.status === 0, w.stderr);
}

// ── 6c4. an empty command: nothing to run when the profile has none ──
{
  console.log("an empty command");
  const d = repo(); const skipped = (r, name, key) => r.status === 0 && status(verdict(d), name) === "SKIPPED" && verdict(d).checks.find((c) => c.name === name).note === `nothing to run: the profile has no ${key}` && verdict(d).reason.includes(name);
  const usage = (r, says) => r.status === 2 && says.test(r.stderr) && !existsSync(join(d, "ran.txt"));
  declare(d, {}, { commands: { smoke: "", e2e: "node ok.js", lint: "<lint command>" }, surfaces: [{ key: "web" }] });
  const with_ = (name, cmd = "") => run(d, ["run", "x", "--check", `${name}=${cmd}`, "--check", `other=${OK}`]);
  check("`smoke=` and the profile's smoke is empty ⇒ SKIPPED, `nothing to run`, the rest runs and the PASS says so", skipped(with_("smoke"), "smoke", "commands.smoke"), JSON.stringify(verdict(d)));
  check("…only blanks, a command the profile does not mention, one still a <placeholder>, a surface with no smoke: the same", skipped(with_("smoke", "  "), "smoke", "commands.smoke") && skipped(with_("build"), "build", "commands.build")
    && skipped(with_("lint"), "lint", "commands.lint") && skipped(with_("smoke:web"), "smoke:web", "verify.surfaces.web.smoke"), JSON.stringify(verdict(d)));
  let r = run(d, ["run", "x", "--check", "smoke="]);
  check("nothing else to run ⇒ SKIPPED (exit 3), neither a PASS nor a failure", r.status === 3 && verdict(d).verdict === "SKIPPED", r.stdout + r.stderr);
  r = run(d, ["run", "x", "--migrate", "", "--migrate-down", " ", "--dev", " ", "--ready", "", "--check", `smoke=${OK}`]);
  check("an empty --migrate, --migrate-down, --dev, --ready: as if not given", r.status === 0 && verdict(d).checks.length === 1, r.stdout + r.stderr);
  rmSync(join(d, "specs/reports"), { recursive: true, force: true });
  check("the profile HAS that command ⇒ the caller's mistake: exit 2, it names it, nothing started", usage(run(d, ["run", "x", "--check", "o=node touch.js ran.txt", "--check", "e2e="]), /commands\.e2e: node ok\.js/) && !existsSync(join(d, "specs/reports/x.verify.json")));
  check("…a name that is none of the profile's, a surface it does not have: the same", usage(with_("whatever"), /no command of the profile/) && usage(with_("smoke:mobile"), /no command of the profile/));
  rmSync(join(d, ".claude"), { recursive: true, force: true });
  check("…and no profile at all", usage(with_("smoke"), /there is no profile/));
  writeFileSync(join(d, "PIPELINE.md"), "```yaml pipeline-profile\nname: p\ncommands:\n  test: x\n```\n");
  check("a project not synced yet: its PIPELINE.md answers", skipped(with_("smoke"), "smoke", "commands.smoke"));
}

// ── 6d. --out and the id never reach the machine-wide install ───────────────────
{
  console.log("outputs stay out of the cohorte install");
  const d = repo();
  const cfg = tmp("verify-cfg-");
  mkdirSync(join(cfg, "cohorte", "lib"), { recursive: true }); mkdirSync(join(cfg, "cohorte-ui"), { recursive: true });
  mkdirSync(join(cfg, "commands"), { recursive: true });
  const e = { env: { ...process.env, CLAUDE_CONFIG_DIR: cfg } };
  let linked = true;
  try { symlinkSync(join(cfg, "cohorte"), join(d, "core-link"), "junction"); } catch { linked = false; }
  const cases = [
    ["--out in <config>/cohorte-ui", ["run", "x", "--out", join(cfg, "cohorte-ui", "runs"), "--check", `smoke=${OK}`]],
    ["--out in the core", ["run", "x", "--out", join(cfg, "cohorte", "lib"), "--check", `smoke=${OK}`]],
    ["--out is the core itself", ["run", "x", "--out", join(cfg, "cohorte"), "--check", `smoke=${OK}`]],
    ["--out in a global cohorte-* command folder", ["run", "x", "--out", join(cfg, "commands", "cohorte-x"), "--check", `smoke=${OK}`]],
    ["--out outside the checkout", ["run", "x", "--out", join(parse(d).root, "cohorte-no-such-folder"), "--check", `smoke=${OK}`]],
    ["--out in the git folder", ["run", "x", "--out", ".git/x", "--check", `smoke=${OK}`]],
    ["--out with ..", ["run", "x", "--out", "specs/../../x", "--check", `smoke=${OK}`]],
    ["an id with a slash", ["run", "../../x", "--check", `smoke=${OK}`]],
    ["an id starting with a dot", ["run", ".x", "--check", `smoke=${OK}`]],
    ["stop with --out in the core", ["stop", "x", "--out", join(cfg, "cohorte")]],
  ];
  if (linked) cases.push(["--out through a symlink into the core", ["run", "x", "--out", "core-link/x", "--check", `smoke=${OK}`]]);
  // Where the disk ignores case, another spelling is the same folder: the .sh compared the letters and let it through.
  if (existsSync(join(cfg, "COHORTE"))) cases.push(["--out in the core, spelled in another case", ["run", "x", "--out", join(cfg, "COHORTE", "lib"), "--check", `smoke=${OK}`]]);
  for (const [label, args] of cases) {
    const r = run(d, args, e);
    check(`${label} ⇒ refused (exit 2)`, r.status === 2 && /install|id must|\.\.|outside this checkout|git folder/.test(r.stderr), `${r.status} ${r.stderr}`);
  }
  // HOME and USERPROFILE can name two folders (Git Bash): the install under either is refused.
  const homeA = tmp("verify-homeA-"); const homeB = tmp("verify-homeB-");
  mkdirSync(join(homeB, ".claude", "cohorte"), { recursive: true });
  const two = { env: { ...process.env, CLAUDE_CONFIG_DIR: "", HOME: homeA, USERPROFILE: homeB } };
  const rb = run(d, ["run", "x", "--out", join(homeB, ".claude", "cohorte", "runs"), "--check", `smoke=${OK}`], two);
  check("--out in the install under USERPROFILE, with HOME elsewhere ⇒ refused (exit 2)", rb.status === 2 && /install/.test(rb.stderr) && files(homeB).length === 0, `${rb.status} ${rb.stderr}`);
  check("nothing was written into the install", files(cfg).length === 0, files(cfg).join(" "));
  check("the default --out still works", run(d, ["run", "x", "--check", `smoke=${OK}`], e).status === 0);
  check("a commands/ folder that is not cohorte's is no business of ours", run(d, ["run", "x", "--out", join(cfg, "commands", "mine"), "--check", `smoke=${OK}`], e).status === 0);
}

// ── 7. check timeout ⇒ FAIL 124, the check's own children killed ──────────────
{
  console.log("check timeout");
  const d = repo();
  const r = run(d, ["run", "x", "--check", "e2e=node spawner.js", "--check-timeout", "10"]); // (its grandchild has to be there by then)
  const v = verdict(d);
  check("e2e FAIL with exit 124", r.status === 1 && v.checks[0].exit === 124 && note(v, "e2e") === "timed out after 10s", JSON.stringify(v.checks));
  const long = run(d, ["run", "x", "--check", "smoke=node -e 'setTimeout(()=>{},500)'", "--check-timeout", "9999999", "--deadline", "9999999"]);
  check("a timeout longer than a timer can hold does not fire at once", long.status === 0, long.stdout);
  const pid = serverPid(d);
  check("the timed-out check's grandchild is gone", pid > 0 && await gone([pid]));
  check("timeout: no pidfile left behind", !existsSync(pgids(d)));
  const r2 = run(d, ["run", "x", "--check", "slow=node spawner.js", "--check", `late=${OK}`, "--check-timeout", "30", "--deadline", "2"]);
  const v2 = verdict(d);
  check("the whole-run deadline cuts a check short and fails the ones after it", r2.status === 1 && v2.checks[0].exit === 124
    && note(v2, "late") === "run deadline reached before it started", JSON.stringify(v2.checks));
}

// ── 7b. what a finished check left running is stopped; an interrupt during the last stop is still an interrupt ──
if (WIN) console.log("leftovers — skipped: on Windows a tree is found through its root, and a finished check's root is gone");
else {
  console.log("leftovers of a finished check, an interrupt during the last stop");
  const d = repo();
  writeFileSync(join(d, "leaves.js"), `
const c = require("child_process").spawn(process.execPath, ["-e", "require('fs').writeFileSync('server.pid', String(process.pid)); setTimeout(() => {}, 60000)"], { stdio: "ignore" });
c.unref(); setTimeout(() => process.exit(0), 600);
`);
  const r = run(d, ["run", "x", "--check", "smoke=node leaves.js"]);
  const pid = serverPid(d);
  check("a check that exits 0 and leaves a child running: PASS, and the child is stopped", r.status === 0 && pid > 0 && await gone([pid]), `${r.status} pid ${pid} ${r.stdout}${r.stderr}`);

  // A check that cleans up when it is stopped (a test database, a container) has the time to, however it is stopped.
  writeFileSync(join(d, "tidy.js"), `
const fs = require("fs");
if (process.argv[2] === "leave") { require("child_process").spawn(process.execPath, ["tidy.js"], { stdio: "ignore" }).unref(); setInterval(() => { if (fs.existsSync("server.pid")) process.exit(0); }, 50); return; }
process.on("SIGTERM", () => setTimeout(() => { fs.writeFileSync("specs/reports/cleaned", ""); process.exit(0); }, 700));
fs.writeFileSync("server.pid", String(process.pid)); setInterval(() => {}, 1000);
`);
  const cleaned = join(d, "specs/reports/cleaned");
  for (const [how, cmd, want] of [["that timed out", "tidy.js", 1], ["that passed and left a program running", "tidy.js leave", 0]]) {
    rmSync(join(d, "server.pid"), { force: true }); rmSync(cleaned, { force: true });
    const r = run(d, ["run", "x", "--check", `smoke=node ${cmd}`, "--check-timeout", want ? "10" : "60"]);
    check(`a check ${how}: its clean-up on SIGTERM is waited for`, r.status === want && existsSync(cleaned) && await gone([serverPid(d)]), `${r.status} ${r.stdout}${r.stderr}`);
  }
  rmSync(join(d, "server.pid"), { force: true }); rmSync(cleaned, { force: true });
  const cut = spawn(NODE, [PORT, "run", "x", "--check", "smoke=node tidy.js", "--check-timeout", "60"], { cwd: d, stdio: "ignore" });
  const cutEnded = new Promise((res) => cut.on("exit", (c, sig) => res(c === null ? sig : c)));
  for (let i = 0; i < 300 && !serverPid(d); i++) await pause(100);
  cut.kill("SIGINT");
  const cutCode = await cutEnded;
  check("…and one interrupted by Ctrl-C too", cutCode === 130 && existsSync(cleaned) && await gone([serverPid(d)]), String(cutCode));
  rmSync(join(d, "server.pid"), { force: true });

  // The server ignores SIGTERM, so stopping it takes the whole grace period: the interrupt lands in there.
  const port = await freePort();
  writeFileSync(join(d, "stubborn.js"), `
process.on("SIGTERM", () => {});
require("fs").writeFileSync("server.pid", String(process.pid));
require("http").createServer((q, r) => r.end("ok")).listen(${port}, "127.0.0.1");
`);
  rmSync(join(d, "server.pid"), { force: true });
  const child = spawn(NODE, [PORT, "run", "x", "--dev", "node stubborn.js", "--ready", `http://127.0.0.1:${port}/`, "--check", `smoke=${OK}`], { cwd: d, stdio: ["ignore", "pipe", "ignore"] });
  let said = "";
  child.stdout.setEncoding("utf8").on("data", (c) => { said += c; });
  const ended = new Promise((res) => child.on("exit", (c, sig) => res(c === null ? sig : c)));
  for (let i = 0; i < 300 && !said.includes("PASS  smoke"); i++) await pause(100);
  await pause(1500); // the last stop is under way (SIGTERM sent, the server ignoring it)
  const stubborn = serverPid(d);
  check("the run is still stopping its server", said.includes("PASS  smoke") && !/verify-run: (PASS|FAIL)/.test(said) && alive(stubborn), said);
  child.kill("SIGTERM");
  const code = await ended;
  const v = verdict(d);
  check("an interrupt while the server is being stopped ⇒ exit 143 and FAIL `interrupted`, never PASS", code === 143 && v.verdict === "FAIL" && v.reason === "interrupted", `${code} ${JSON.stringify(v)}`);
  check("…and the stubborn server is gone all the same", await gone([stubborn]) && !(await portOpen(port)) && !existsSync(pgids(d)));
}

// ── 8. migrations: up, down-then-up, failing down ─────────────────────────────
{
  console.log("migrations");
  let d = repo(); let port = await freePort();
  let r = run(d, ["run", "x", "--migrate", "node migrate.js up", "--migrate-down", "node migrate.js down", "--db", "local",
    "--dev", `node dev.js ${port}`, "--ready", `http://127.0.0.1:${port}/`, "--check", `smoke=${OK}`]);
  let v = verdict(d);
  check("migrate + rollback + smoke PASS", r.status === 0 && status(v, "migrate") === "PASS" && status(v, "rollback") === "PASS", JSON.stringify(v.checks));
  check("db saw up, down, up — in that order, before the app", readFileSync(join(d, "db.log"), "utf8") === "up\ndown\nup\n");
  check("the rollback check names both commands and one log", v.checks.find((c) => c.name === "rollback").cmd === "node migrate.js down && node migrate.js up"
    && !existsSync(join(d, "specs/reports/x.verify/rollback.reup.log")), JSON.stringify(v.checks));
  await assertStopped(d, port, "migrate");

  d = repo();
  r = run(d, ["run", "x", "--migrate", "node migrate.js up", "--migrate-down", "node migrate.js down fail", "--db", "local", "--dev", "node dev.js 1", "--ready", OK]);
  v = verdict(d);
  check("failing down ⇒ FAIL rollback, app never started", r.status === 1 && status(v, "rollback") === "FAIL" && !existsSync(join(d, "server.pid")), JSON.stringify(v.checks));

  d = repo();
  r = run(d, ["run", "x", "--migrate", "node migrate.js up fail", "--db", "local", "--dev", "node dev.js 1", "--ready", OK]);
  check("failing up ⇒ FAIL, app never started", r.status === 1 && status(verdict(d), "migrate") === "FAIL" && !existsSync(join(d, "server.pid")));

  d = repo();
  r = run(d, ["run", "x", "--migrate", "node migrate.js up fail", "--migrate-optional", "--db", "local", "--dev", "node dev.js 1", "--ready", OK, "--check", "smoke=false"]);
  v = verdict(d);
  check("--migrate-optional: a failing up ⇒ SKIPPED with its reason, nothing fails on that database, app never started", r.status === 3 && v.verdict === "SKIPPED" && status(v, "migrate") === "SKIPPED"
    && /exit \d+/.test(v.checks.find((c) => c.name === "migrate").note) && !v.checks.some((c) => c.status === "FAIL") && !existsSync(join(d, "server.pid")), JSON.stringify(v));
  check("…the line and the report say why", /SKIPPED \(the database could not be brought up to date \(exit \d+\), and this ticket declares no migration: nothing was run on it\)/.test(r.stdout) && /^the database could not/.test(v.reason), r.stdout);
  d = repo();
  r = run(d, ["run", "x", "--migrate", "sleep 30", "--migrate-optional", "--db", "local", "--check-timeout", "1", "--check", `smoke=${OK}`]);
  check("…one that hangs is stopped and SKIPPED too", r.status === 3 && /timed out after 1s/.test(verdict(d).reason) && verdict(d).checks[0].exit === 124, r.stdout + r.stderr);
  d = repo();
  r = run(d, ["run", "x", "--migrate", "node migrate.js up", "--migrate-optional", "--db", "local", "--check", `smoke=${OK}`]);
  check("…a working one is a PASS like any other", r.status === 0 && status(verdict(d), "migrate") === "PASS", r.stdout + r.stderr);

  check("a migration flag without --db is a usage error", run(repo(), ["run", "x", "--migrate", "node migrate.js up"]).status === 2);
}

// ── 9. shared database: refused unless this is a worktree with its own DB ─────
{
  console.log("shared database");
  const d = repo();
  let r = run(d, ["run", "x", "--migrate", "node migrate.js up", "--migrate-down", "node migrate.js down", "--db", "shared",
    "--db-per-worktree", "true", "--dev", "node dev.js 1", "--ready", OK]);
  const v = verdict(d);
  check("shared DB in the main checkout ⇒ SKIPPED (exit 3)", r.status === 3 && v.verdict === "SKIPPED", r.stdout + r.stderr);
  check("…nothing migrated, app not started", !existsSync(join(d, "db.log")) && !existsSync(join(d, "server.pid")));

  const wt = `${d}-wt`; tmps.push(wt);
  git(d, "worktree", "add", "-q", "-b", "feature/y", wt);
  r = run(wt, ["run", "x", "--migrate", "node migrate.js up", "--db", "shared", "--db-per-worktree", "true"]);
  check("a bare `git worktree add` (no slot, so no DB of its own) ⇒ refused", r.status === 3 && !existsSync(join(wt, "db.log")), r.stdout + r.stderr);
  mkdirSync(join(d, ".worktrees"), { recursive: true });
  // CRLF, as a registry edited on Windows: the row is still found
  writeFileSync(join(d, ".worktrees/slots.tsv"), "other\t0\r\ny\t1\r\n");
  r = run(wt, ["run", "x", "--migrate", "node migrate.js up", "--db", "shared", "--db-per-worktree", "true"]);
  check("shared DB + per-worktree DB, in a registered feature worktree ⇒ allowed", r.status === 0 && existsSync(join(wt, "db.log")), r.stdout + r.stderr);
  r = run(wt, ["run", "x", "--migrate", "node migrate.js up", "--db", "shared", "--db-per-worktree", "false"]);
  check("shared DB without per-worktree DBs ⇒ refused even in a worktree", r.status === 3);
}

// ── 10. the project gate is consulted before anything runs ────────────────────
if (!hasPython) console.log("gate — skipped: no Python on this machine (the gate itself cannot run)");
else {
  console.log("gate");
  const d = repo();
  mkdirSync(join(d, ".claude/hooks"), { recursive: true });
  copyFileSync(join(root, "core/hooks/gate.py"), join(d, ".claude/hooks/cohorte-gate.py"));
  writeFileSync(join(d, ".claude/gate-config.json"), JSON.stringify({
    deny: ["node migrate.js down"], ask: ["node migrate.js up"], ask_on_default_branch: [], default_branch: "main" }));
  const args = ["run", "x", "--migrate", "node migrate.js up", "--migrate-down", "node migrate.js down", "--db", "local", "--check", "smoke=true"];
  let r = run(d, args);
  check("an `ask` command ⇒ exit 4, listed, nothing ran", r.status === 4 && /node migrate\.js up/.test(r.stderr) && !existsSync(join(d, "db.log")), r.stdout + r.stderr);
  check("exit 4 writes no verdict", !existsSync(join(d, "specs/reports/x.verify.json")));
  r = run(d, [...args.slice(0, -1), `smoke=${OK}`, "--confirmed"]);
  const v = verdict(d);
  check("--confirmed runs it; the denied down is SKIPPED, never run", r.status === 0 && status(v, "rollback") === "SKIPPED"
    && readFileSync(join(d, "db.log"), "utf8") === "up\n", JSON.stringify(v.checks));
  { // a gate older than the Node scripts never saw the commands of this call: --confirmed relays an answer nobody gave
    const o = repo();
    mkdirSync(join(o, ".claude/hooks"), { recursive: true });
    const shipped = readFileSync(join(root, "core/hooks/gate.py"), "utf8");
    const before = shipped.replace("def interp_pipeline(", "def not_there_yet(").replace("self.interp_pipeline(", "(lambda *a: None)(");
    writeFileSync(join(o, ".claude/hooks/cohorte-gate.py"), before);
    writeFileSync(join(o, ".claude/gate-config.json"), JSON.stringify({ deny: [], ask: [], ask_on_default_branch: [], default_branch: "main" }));
    const call = ["run", "x", "--check", "smoke=node migrate.js up", "--confirmed"];
    const q = run(o, call);
    check("an older gate: --confirmed starts nothing, `cohorte sync` is named", before !== shipped && q.status === 4 && /cohorte sync/.test(q.stderr)
      && !existsSync(join(o, "db.log")), q.stdout + q.stderr);
    writeFileSync(join(o, ".claude/hooks/cohorte-gate.py"), shipped);
    const q2 = run(o, call);
    check("…the gate of this version: --confirmed runs it", q2.status === 0 && existsSync(join(o, "db.log")), q2.stdout + q2.stderr);
  }

  // Several checks: a gate that ate its stdin would silently swallow the rest. The second one is denied and
  // must never run.
  writeFileSync(join(d, ".claude/gate-config.json"), JSON.stringify({
    deny: ["node migrate.js denied", "node probe.js"], ask: [], ask_on_default_branch: [], default_branch: "main" }));
  // The profile declares the commands /cohorte-verify passes: those run with no confirmation.
  writeFileSync(join(d, ".claude/profile.json"), JSON.stringify({
    commands: { dev: "node dev.js 1", smoke: "node migrate.js smoke", e2e: "node migrate.js denied" },
    verify: { surfaces: { web: { smoke: "node migrate.js web" } } } }));
  r = run(d, ["run", "x", "--check", "smoke=node migrate.js smoke", "--check", "e2e=node migrate.js denied", "--check", "smoke:web=node migrate.js web"], iso);
  const v2 = verdict(d);
  check("denied 2nd of 3 checks ⇒ SKIPPED, the 1st and 3rd ran", status(v2, "smoke") === "PASS" && status(v2, "e2e") === "SKIPPED"
    && status(v2, "smoke:web") === "PASS" && !/denied/.test(readFileSync(join(d, "db.log"), "utf8")), JSON.stringify(v2.checks));
  check("a check name with a colon gets a log file every OS accepts", existsSync(join(d, "specs/reports/x.verify/smoke_web.log")));
  r = run(d, ["run", "x", "--dev", "node dev.js 1", "--ready", "node probe.js"], iso);
  check("a denied ready probe ⇒ SKIPPED, the app never started", r.status === 3 && status(verdict(d), "ready") === "SKIPPED" && !existsSync(join(d, "server.pid")), r.stdout + r.stderr);

  // A command no gate rule matches is NOT an allow: Claude Code auto-approves the pipeline script (the allowlisted
  // <core>/pipeline/scripts/), so it would run with no prompt at all. Only the profile's commands and
  // permissions.allow rules run unconfirmed; anything else ⇒ exit 4.
  rmSync(join(d, "db.log"), { force: true });
  for (const cmd of ["node migrate.js evil", "python3 -c 'open(\"db.log\",\"a\").write(\"evil\\n\")'", "touch db.log"]) {
    r = run(d, ["run", "x", "--check", `smoke=${cmd}`], iso);
    check(`an undeclared check (${cmd.slice(0, 30)}) ⇒ exit 4, listed, nothing ran`,
      r.status === 4 && r.stderr.includes(cmd) && !existsSync(join(d, "db.log")), r.status + r.stdout + r.stderr);
  }
  r = run(d, ["run", "x", "--check", "smoke=node migrate.js smoke", "--check", "e2e=node migrate.js evil"], iso);
  check("one undeclared check among declared ones ⇒ exit 4, NOTHING ran", r.status === 4 && !existsSync(join(d, "db.log")), r.stdout + r.stderr);
  r = run(d, ["run", "x", "--check", "smoke=node migrate.js evil", "--check", "e2e=node migrate.js denied", "--confirmed"], iso);
  check("--confirmed (the human said yes in chat) runs the undeclared one, never the denied one",
    status(verdict(d), "smoke") === "PASS" && status(verdict(d), "e2e") === "SKIPPED"
    && readFileSync(join(d, "db.log"), "utf8") === "evil\n", r.stdout + r.stderr);
  rmSync(join(d, "db.log"), { force: true });
  r = run(d, ["run", "x", "--check", "smoke=node migrate.js smoke  "], iso);
  check("a declared command (whitespace aside) runs unconfirmed", r.status === 0, r.stdout + r.stderr);
  writeFileSync(join(d, ".claude/settings.local.json"), JSON.stringify({ permissions: { allow: ["Bash(node migrate.js allowed:*)"] } }));
  r = run(d, ["run", "x", "--check", "smoke=node migrate.js allowed --fast"], iso);
  check("a permissions.allow rule of the project's settings ⇒ runs unconfirmed", r.status === 0 && /allowed/.test(readFileSync(join(d, "db.log"), "utf8")), r.stdout + r.stderr);
  rmSync(join(d, ".claude/settings.local.json"));
  rmSync(join(d, ".claude/profile.json"));

  // A gate that crashed while printing its refusal ended with 0 (before 1.13.0): exit 0 without `gate: allow` is a deny.
  const own = readFileSync(join(d, ".claude/hooks/cohorte-gate.py"), "utf8");
  for (const [what, body] of [["nothing", ""], ["another answer", 'print("{\\"permissionDecision\\": \\"deny\\"}")\n']]) {
    rmSync(join(d, "db.log"), { force: true });
    writeFileSync(join(d, ".claude/hooks/cohorte-gate.py"), `# feature-diff.cjs preflight.cjs secret-scan.cjs verify-run.cjs\n${body}`);
    r = run(d, ["run", "x", "--check", "smoke=node migrate.js smoke", "--confirmed"], iso);
    check(`a gate that exits 0 and prints ${what} ⇒ the command does not run, --confirmed or not`, !existsSync(join(d, "db.log")) && r.status !== 0, r.status + r.stdout + r.stderr);
  }
  writeFileSync(join(d, ".claude/hooks/cohorte-gate.py"), own);

  // From a linked worktree the gate still finds the main checkout's config.
  writeFileSync(join(d, ".claude/gate-config.json"), JSON.stringify({
    deny: [], ask: ["node migrate.js up"], ask_on_default_branch: [], default_branch: "main" }));
  const wt = `${d}-gwt`; tmps.push(wt);
  git(d, "worktree", "add", "-q", "-b", "feature/g", wt);
  r = run(wt, ["run", "x", "--migrate", "node migrate.js up", "--db", "local"]);
  check("in a linked worktree the main checkout's gate still asks", r.status === 4 && !existsSync(join(wt, "db.log")), r.stdout + r.stderr);
}

// ── 10b. screenshots: a local Playwright CLI, evidence only ───────────────────
// Stub CLI: `playwright screenshot --viewport-size=W,H <url> <file>` logs its arguments and writes <file>.
function fakePlaywright(d) {
  const bin = join(d, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "pw-stub.js"), 'const fs = require("fs"), a = process.argv.slice(2);\nfs.appendFileSync(__dirname + "/calls.log", JSON.stringify(a) + "\\n");\nfs.writeFileSync(a[a.length - 1], "png\\n");\n');
  if (WIN) writeFileSync(join(bin, "playwright.cmd"), '@echo off\r\nnode "%~dp0pw-stub.js" %*\r\n');
  else writeFileSync(join(bin, "playwright"), '#!/bin/sh\nexec node "$(dirname "$0")/pw-stub.js" "$@"\n', { mode: 0o755 });
  return join(bin, "calls.log");
}
{
  console.log("screenshots");
  const d = repo(); const port = await freePort();
  const base = ["run", "x", "--dev", `node dev.js ${port}`, "--ready", `http://127.0.0.1:${port}/`, "--screenshot", `home=http://127.0.0.1:${port}/`];
  let r = run(d, base);
  let v = verdict(d);
  check("a PASS says what it did not check, in its line and in the reports", /PASS \(not checked: screenshot:home, mobile\)/.test(r.stdout) && v.reason === "not checked: screenshot:home, mobile", r.stdout);
  check("no local Playwright ⇒ screenshot SKIPPED, verdict still PASS", r.status === 0 && status(v, "screenshot:home") === "SKIPPED", JSON.stringify(v.checks));
  const callsLog = fakePlaywright(d);
  r = run(d, base);
  v = verdict(d);
  check("with a local Playwright ⇒ mobile + desktop shots in evidence", r.status === 0 && status(v, "screenshot:home") === "PASS"
    && v.evidence.some((e) => e.endsWith("home.mobile.png")) && v.evidence.some((e) => e.endsWith("home.desktop.png"))
    && existsSync(join(d, "specs/reports/x.verify/home.desktop.png")), JSON.stringify(v));
  // A screenshot URL is data: it reaches the CLI as ONE argument, and only http(s) is captured.
  rmSync(callsLog, { force: true });
  const inj = `http://127.0.0.1:${port}/"; touch pwned-a; echo "`; const sub = `http://127.0.0.1:${port}/$(touch pwned-b)`;
  r = run(d, ["run", "x", "--dev", `node dev.js ${port}`, "--ready", `http://127.0.0.1:${port}/`,
    "--screenshot", `inj=${inj}`, "--screenshot", `sub=${sub}`, "--screenshot", "file=file:///etc/passwd"]);
  v = verdict(d);
  check("a screenshot URL with shell syntax is never executed", !existsSync(join(d, "pwned-a")) && !existsSync(join(d, "pwned-b")), r.stdout + r.stderr);
  const calls = readFileSync(callsLog, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  check("…it arrives whole, as the one URL argument", calls.some((a) => a[2] === inj) && calls.some((a) => a[2] === sub), JSON.stringify(calls));
  check("a non-http(s) screenshot URL ⇒ SKIPPED, not captured", status(v, "screenshot:file") === "SKIPPED"
    && !existsSync(join(d, "specs/reports/x.verify/file.mobile.png")), JSON.stringify(v.checks));
  await assertStopped(d, port, "screenshots");
}

// ── 11. tree digest: a check that writes feature code fails the run ───────────
{
  console.log("digest");
  const d = repo();
  const base = git(d, "rev-parse", "HEAD").stdout.trim();
  let r = run(d, ["run", "x", "--digest-base", base, "--check", `smoke=${OK}`]);
  let v = verdict(d);
  check("digest recorded", r.status === 0 && /^[0-9a-f]{16}$/.test(v.digest || "") && v.digest_after === v.digest && v.digest_base === base, JSON.stringify(v));
  // feature-diff.cjs beside the port is the ONE implementation asked — no shell version, on any OS
  const fd = spawnSync(NODE, [join(root, "scripts", "feature-diff.cjs"), "--base", base, "--digest"], { cwd: d, encoding: "utf8" });
  check("…it is feature-diff.cjs's digest of that tree, byte for byte", fd.status === 0 && fd.stdout === `${v.digest}\n`, `${fd.stdout} / ${v.digest}`);
  const inst = join(mkdtempSync(join(tmpdir(), "vr-inst-")), "pipeline", "scripts"); mkdirSync(inst, { recursive: true });
  for (const n of ["verify-run.cjs", "feature-diff.cjs"]) copyFileSync(join(root, "scripts", n), join(inst, n));
  mkdirSync(join(inst, "lib")); for (const n of readdirSync(join(root, "scripts", "lib"))) copyFileSync(join(root, "scripts", "lib", n), join(inst, "lib", n));
  mkdirSync(join(inst, "..", "..", "lib"), { recursive: true }); copyFileSync(join(root, "lib", "yaml.js"), join(inst, "..", "..", "lib", "yaml.js"));
  r = spawnSync(NODE, [join(inst, "verify-run.cjs"), "run", "y", "--digest-base", base, "--check", `smoke=${OK}`], { cwd: d, encoding: "utf8" });
  const vy = JSON.parse(readFileSync(join(d, "specs/reports/y.verify.json"), "utf8"));
  check("installed with no .sh beside it: the same digest is recorded", r.status === 0 && vy.digest === v.digest, `${r.status} ${r.stderr} ${vy.digest}`);
  const src = readFileSync(PORT, "utf8");
  check("verify-run.cjs has no shell fallback left (no feature-diff.sh, no `run('sh'`)", !/feature-diff\.sh'|run\('sh'/.test(src));
  rmSync(join(inst, "..", ".."), { recursive: true, force: true });
  r = run(d, ["run", "x", "--digest-base", base, "--check", `smoke=node -e "require('fs').writeFileSync('leaked.txt', 'x')"`]);
  v = verdict(d);
  check("a check that leaks a file into the diff ⇒ tree FAIL", r.status === 1 && status(v, "tree") === "FAIL", JSON.stringify(v.checks));
}
check("nothing run ⇒ SKIPPED (exit 3)", run(repo(), ["run", "x", "--skip", "e2e=no commands.e2e"]).status === 3);

// ── 12. rollback-check ─────────────────────────────────────────────────────────
const stub = "## Rollback\n\n> Required when migrations: true.\n\n- **Revert:** …\n- **Data:** …\n- **Migration down:** …\n\n";
const specText = (fm, body) => `---\nfeature_id: x\n${fm}\n---\n\n# X\n\n${body}\n## Remediation\n`;
const SPECS = [
  ["migrations: true + template stub", specText("migrations: true", stub), 1],
  ["migrations: true + no section", specText("migrations: true", ""), 1],
  ["migrations: true + one filled line", specText("migrations: true", stub.replace("**Data:** …", "**Data:** the new column is dropped; its values are lost")), 0],
  ["migrations: false", specText("migrations: false", stub), 0],
  ["no migrations key (legacy spec)", specText("status: frozen", stub), 0],
  ["a `migrations: true` line in the body is not front-matter", specText("status: frozen", "migrations: true\n" + stub), 0],
  ["a CRLF spec with migrations: true + stub (never fails open)", `---\nfeature_id: x\nmigrations: true\n---\n\n${stub}`.replace(/\n/g, "\r\n"), 1],
  ["a CRLF spec with a filled line", specText("migrations: true", stub.replace("**Data:** …", "**Data:** lost")).replace(/\n/g, "\r\n"), 0],
  ["`migrations: true # comment`", specText("migrations: true # yes", stub), 1],
  ["`migrations: truely` is not true", specText("migrations: truely", stub), 0],
  ["placeholders, `none`, comments and dots are not a plan", specText("migrations: true", "## Rollback\n\n- <how to revert>\n* **Data:** `none`\n- none\n<!-- todo -->\n- ... <!-- later -->\n  \n> a note\n\n"), 1],
  ["a line after another ## heading does not count", specText("migrations: true", "## Rollback\n\n## Other\n\nreal text\n\n"), 1],
  ["`## Rollback plan` is not the section", specText("migrations: true", "## Rollback plan\n\nreal text\n\n"), 1],
  ["two filled lines", specText("migrations: true", "## Rollback\n\nrevert the commit\n- **Data:** restore from the dump\n\n"), 0],
];
{
  console.log("rollback-check");
  const d = repo();
  for (const [label, text, want] of SPECS) {
    writeFileSync(join(d, "s.md"), text);
    const r = run(d, ["rollback-check", "s.md"]);
    check(`${label} ⇒ exit ${want}`, r.status === want, r.stdout + r.stderr);
  }
  for (const t of ["spec.template.md", "patch.template.md"]) {
    const tpl = readFileSync(join(root, "core/templates", t), "utf8").replace(/^migrations: false/m, "migrations: true");
    writeFileSync(join(d, "t.md"), tpl);
    check(`the shipped ${t} Rollback section counts as empty`, run(d, ["rollback-check", "t.md"]).status === 1);
    writeFileSync(join(d, "t.md"), tpl.replace("- **Data:** …", "- **Data:** the `notes.archived_at` values are lost"));
    check(`…and one filled line in it counts as filled`, run(d, ["rollback-check", "t.md"]).status === 0);
  }
  writeFileSync(join(d, "bom.md"), "\uFEFF" + specText("migrations: true", stub).replace(/\n/g, "\r\n"));
  const bom = run(d, ["rollback-check", "bom.md"]);
  check("a spec saved with a BOM and CRLF (a Windows editor) ⇒ exit 1, not 'no migrations'", bom.status === 1 && /EMPTY/.test(bom.stderr), bom.stdout + bom.stderr);
  for (const [enc, bytes] of [["UTF-16 LE", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(specText("migrations: true", stub).replace(/\n/g, "\r\n"), "utf16le")])],
    ["UTF-16 BE", Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(specText("migrations: true", stub), "utf16le").swap16()])]]) {
    writeFileSync(join(d, "u16.md"), bytes);
    const u16 = run(d, ["rollback-check", "u16.md"]);
    check(`a spec saved as ${enc} with its byte-order mark (PowerShell's \`>\`) is read: exit 1, not 'no migrations'`, u16.status === 1 && /EMPTY/.test(u16.stderr), u16.stdout + u16.stderr);
  }
  const filled = run(d, ["rollback-check", "s.md"]);
  check("the answer is one line on stdout", filled.stdout === "rollback: filled (2 line(s))\n" && filled.stderr === "", filled.stdout + filled.stderr);
  const none = run(d, ["rollback-check", "nope.md"]);
  check("no such spec ⇒ exit 2", none.status === 2 && none.stderr === "verify-run: no such spec: nope.md\n", none.stderr);
  // as a library: what ship-check will call instead of spawning
  const { main } = createRequire(import.meta.url)(PORT);
  let said = "";
  const code = await main(["rollback-check", "bom.md"], { cwd: d, out: (s) => { said += s; }, err: (s) => { said += s; } });
  check("main() resolves to the exit code and writes through io", code === 1 && /^rollback: EMPTY/.test(said), `${code} ${said}`);
}

// ── COH-52: the ticket's own port, the dev server's log handed to the e2e, a failing e2e is a FAIL, mobile proven ──
{
  console.log("COH-52: {port}, {log}, --env, e2e, the mobile check");
  const d = repo(); const from = await freePort();
  // the dev server writes its "mail log" to stdout (MAIL_TRANSPORT=log); the e2e reads it through the env it is given
  const E2E = `
if (process.env.E2E_PORT !== process.env.VERIFY_PORT) process.exit(11);
if (!require("fs").readFileSync(process.env.E2E_MAIL_LOG, "utf8").includes("code 424242")) process.exit(12);
require("http").get("http://127.0.0.1:" + process.env.E2E_PORT + "/", (r) => { r.resume(); process.exit(r.statusCode < 400 ? 0 : 13); }).on("error", () => process.exit(14));
`;
  writeFileSync(join(d, "e2e.js"), E2E);
  git(d, "add", "-A"); git(d, "commit", "-q", "-m", "e2e");
  declare(d, { DEV_SAYS: "mail to anna@example.org: code 424242", E2E_MAIL_LOG: "{log}", E2E_PORT: "{port}" });
  const dev = ["--dev", "node dev.js {port}", "--ready", "http://127.0.0.1:{port}/", "--port-from", String(from)];
  const r = run(d, ["run", "x", ...dev, "--env", "DEV_SAYS=mail to anna@example.org: code 424242",
    "--env", "E2E_MAIL_LOG={log}", "--env", "E2E_PORT={port}", "--check", "e2e=node e2e.js", "--ready-timeout", "20",
    "--check", `logcmd=node -e "process.exit(require('fs').readFileSync(process.argv[1], 'utf8').includes('code 424242') ? 0 : 1)" "{log}"`]);
  const v = verdict(d);
  check("COH-52: {log} written in a command names the same file (forward slashes on Windows, where `\\` is an escape)", status(v, "logcmd") === "PASS", JSON.stringify(v.checks));
  check("COH-52: {port} is a free port from --port-from, {log} the dev server's log: the e2e reads the mail it logged ⇒ PASS",
    r.status === 0 && status(v, "e2e") === "PASS", r.stdout + r.stderr + JSON.stringify(v.checks));
  const port = Number((/port (\d+) for x/.exec(r.stdout) || [])[1]);
  check("COH-52: the port is said, and >= --port-from", port >= from, r.stdout);
  await assertStopped(d, port, "COH-52");
  // a port already taken is skipped
  const busy = createServer().listen(from, "127.0.0.1"); await new Promise((res) => busy.on("listening", res));
  const r2 = run(d, ["run", "x", ...dev, "--check", `e2e=${OK}`, "--ready-timeout", "20"]);
  check("COH-52: a port in use is skipped (another ticket's server)", r2.status === 0 && Number((/port (\d+) for x/.exec(r2.stdout) || [])[1]) > from, r2.stdout + r2.stderr);
  busy.close();
  // a failing e2e is a verify FAIL — never "passed with failures"
  writeFileSync(join(d, "e2e.js"), "process.exit(3);\n");
  const r3 = run(d, ["run", "x", ...dev, "--check", "e2e=node e2e.js", "--ready-timeout", "20"]);
  check("COH-52: a failing e2e ⇒ exit 1, verdict FAIL", r3.status === 1 && verdict(d).verdict === "FAIL" && status(verdict(d), "e2e") === "FAIL", r3.stdout);
  // with no local Playwright, the screenshots are SKIPPED and mobile is not claimed
  writeFileSync(join(d, "e2e.js"), "");
  const shot = ["--check", "e2e=node e2e.js", "--screenshot", "web/settings=http://127.0.0.1:{port}/settings", "--ready-timeout", "20"];
  const r4 = run(d, ["run", "x", ...dev, ...shot]);
  const v4 = verdict(d);
  check("COH-52: no browser to capture 360 px ⇒ mobile SKIPPED, never PASS", r4.status === 0 && status(v4, "mobile") === "SKIPPED" && status(v4, "screenshot:web/settings") === "SKIPPED", JSON.stringify(v4.checks));
  // a fake local Playwright CLI: both viewports captured ⇒ mobile PASS (the e2e passed)
  const callsLog = fakePlaywright(d);
  const r5 = run(d, ["run", "x", ...dev, ...shot]);
  const v5 = verdict(d);
  const calls = readFileSync(callsLog, "utf8");
  check("COH-52: the screenshots are taken at 360 px and desktop, on the ticket's port", /"--viewport-size=360,800","http:\/\/127\.0\.0\.1:\d+\/settings"/.test(calls) && /--viewport-size=1280,800/.test(calls) && !/\{port\}/.test(calls), calls);
  check("COH-52: e2e PASS + every route at 360 px ⇒ mobile PASS", r5.status === 0 && status(v5, "mobile") === "PASS", JSON.stringify(v5.checks));
  check("COH-52: a route name with a slash gets a flat file name", existsSync(join(d, "specs/reports/x.verify/web_settings.mobile.png")));
  const r6 = run(d, ["run", "x", ...dev, "--check", "e2e=node fail3.js", "--check", "e2e:web=node e2e.js", "--screenshot", "web/settings=http://127.0.0.1:{port}/settings", "--ready-timeout", "20"]);
  const v6 = verdict(d);
  check("COH-52: one failing e2e among several ⇒ mobile SKIPPED, whatever passed after it", r6.status === 1 && status(v6, "e2e:web") === "PASS" && status(v6, "screenshot:web/settings") === "PASS"
    && status(v6, "mobile") === "SKIPPED" && note(v6, "mobile") === "the e2e failed — mobile-first not proven", JSON.stringify(v6.checks));
  const bad = run(d, ["run", "x", "--env", "1BAD=x", "--check", `e2e=${OK}`]);
  check("COH-52: --env with a bad name ⇒ usage (exit 2)", bad.status === 2, bad.stderr);
}

// ── arguments: what the .sh got wrong ─────────────────────────────────────────
{
  console.log("arguments");
  const d = repo();
  for (const flag of ["--dev", "--ready", "--check", "--screenshot", "--skip", "--env", "--port-from", "--migrate", "--migrate-down", "--db",
    "--db-per-worktree", "--slots", "--digest-base", "--out", "--ready-timeout", "--check-timeout", "--deadline"]) {
    const r = run(d, ["run", "x", flag], { timeout: 30000 });
    check(`run: ${flag} as the last argument, without its value ⇒ exit 2 (the .sh never returned)`, r.status === 2 && r.stderr === `verify-run: ${flag} needs a value\n`, `${r.status} ${r.error || ""} ${r.stderr}`);
  }
  let r = run(d, ["stop", "x", "--out"]);
  check("stop: --out without its value ⇒ exit 2", r.status === 2 && r.stderr === "verify-run: --out needs a value\n", r.stderr);
  for (const [args, text] of [
    [[], "usage: verify-run.cjs run <id> [options] | rollback-check <spec.md> | stop <id>\n"],
    [["frobnicate"], "usage: verify-run.cjs run <id> [options] | rollback-check <spec.md> | stop <id>\n"],
    [["run"], "usage: verify-run.cjs run <id> [options]\n"],
    [["rollback-check"], "usage: verify-run.cjs rollback-check <spec.md>\n"],
    [["stop"], "usage: verify-run.cjs stop <id> [--out <dir>]\n"],
    [["run", "x", "--bogus"], "verify-run: unknown option: --bogus\n"],
    [["stop", "x", "--bogus"], "verify-run: unknown option: --bogus\n"],
    [["run", "x", "--dev", "node dev.js 1"], "verify-run: --dev needs --ready (a server nobody probes is a guess)\n"],
    [["run", "x", "--migrate", "m", "--db", "prod"], "verify-run: --db local|shared is required with a migration flag\n"],
    [["run", "x", "--migrate-down", "m", "--db", "local"], "verify-run: --migrate-down needs --migrate (down, then up again)\n"],
    [["run", "x", "--env", "novalue"], "verify-run: --env takes KEY=value (got: novalue)\n"],
    [["run", "x", "--env", "A-B=1"], "verify-run: --env: not a variable name: A-B\n"],
    [["run", "x", "--port-from", "80a"], "verify-run: --port-from takes a port number\n"],
    [["run", "x", "--check-timeout", "soon"], "verify-run: --check-timeout takes a number of seconds (got: soon)\n"],
    [["run", "x", "--env", "1BAD=x", "--bogus"], "verify-run: --env takes KEY=value (got: 1BAD=x)\n"],
    [["run", "x", "--out", "", "--check", `smoke=${OK}`], "verify-run: --out must not be empty\n"],
    [["stop", "x", "--out", ""], "verify-run: --out must not be empty\n"],
  ]) {
    r = run(d, args);
    check(`${args.join(" ") || "(no argument)"} ⇒ exit 2, one line on stderr`, r.status === 2 && r.stderr === text && r.stdout === "", `${r.status} ${r.stderr}`);
  }
  check("a usage error starts and writes nothing", !existsSync(join(d, "specs")));
}

// ── commands are read without a shell ─────────────────────────────────────────
{
  console.log("commands without a shell");
  const d = repo(); declare(d, { GIVEN: "a b" });
  let r = run(d, ["run", "x",
    "--check", "pipe=node fail3.js 2>&1 | tail -1",
    "--check", "pipeok=node fail3.js 2>&1 | node ok.js",
    "--check", `and=node ok.js && node -e "require('fs').writeFileSync('and.txt', process.argv[1])" 'two words'`,
    "--check", "stops=node fail3.js && node -e \"require('fs').writeFileSync('never.txt', '')\"",
    "--check", `prefix=FOO=bar node -e "process.exit(process.env.FOO === 'bar' ? 0 : 1)"`,
    "--check", "var=node eq.js \"$GIVEN\" 'a b' && node eq.js \"${GIVEN}\" 'a b'",
    "--check", "missing=no-such-program-xyz --flag",
    "--check", `quotednl=node -e "process.exit(process.argv[1] === 'a' + String.fromCharCode(10) + 'b' ? 0 : 1)" 'a\nb'`,
    "--check", "trailing=node ok.js\r\n",
    "--env", "GIVEN=a b"]);
  let v = verdict(d);
  const log = (n) => readFileSync(join(d, "specs/reports/x.verify", `${n}.log`), "utf8");
  check("`a 2>&1 | tail -1`: pipefail (the runner's exit 3), and the log holds the last line only", v.checks.find((c) => c.name === "pipe").exit === 3 && log("pipe") === "last\n", JSON.stringify(v.checks) + log("pipe"));
  check("…the rightmost failing status wins, as with pipefail", v.checks.find((c) => c.name === "pipeok").exit === 3);
  check("`a && b` runs both, quotes keep an argument whole", status(v, "and") === "PASS" && readFileSync(join(d, "and.txt"), "utf8") === "two words");
  check("`a && b` stops at the first failure", status(v, "stops") === "FAIL" && !existsSync(join(d, "never.txt")));
  check("a KEY=value prefix reaches the program", status(v, "prefix") === "PASS", log("prefix"));
  check("$NAME and ${NAME} come from --env, unsplit", status(v, "var") === "PASS", log("var"));
  check("an unknown program ⇒ exit 127, said in the log", v.checks.find((c) => c.name === "missing").exit === 127 && /no-such-program-xyz: command not found/.test(log("missing")), log("missing"));
  check("a line break inside quotes is part of the argument", status(v, "quotednl") === "PASS", log("quotednl"));
  check("a line break at the end of a command is nothing", status(v, "trailing") === "PASS", log("trailing"));
  check("exit 1 for the run", r.status === 1);

  // the words that are no program (anywhere, or on Windows) are run by the shared runner, as in preflight
  mkdirSync(join(d, "pkg"), { recursive: true });
  writeFileSync(join(d, "pkg", "here.js"), "require('fs').writeFileSync('here.txt', process.cwd());\n");
  r = run(d, ["run", "x", "--check", "marker=: cohorte-security-scans", "--check", "cd=cd pkg && node here.js", "--check", "echo=echo hello && true", "--check", "false=false", "--check", "nodir=cd no-such-dir && node ok.js"]);
  v = verdict(d);
  check("`:` and `true` alone are a PASS, `false` a FAIL exit 1 — the same on every OS", status(v, "marker") === "PASS" && status(v, "false") === "FAIL" && v.checks.find((c) => c.name === "false").exit === 1, JSON.stringify(v.checks));
  check("`cd pkg && …` runs the next step in that folder", status(v, "cd") === "PASS" && existsSync(join(d, "pkg", "here.txt")), JSON.stringify(v.checks));
  check("`echo` goes to the check's log; `cd` to a missing folder fails the check and says so", log("echo") === "hello\n" && status(v, "nodir") === "FAIL" && /cd: no-such-dir/.test(log("nodir")), log("echo") + log("nodir"));

  rmSync(join(d, "and.txt"));
  for (const [what, cmd] of [["a `;`", "node ok.js; node ok.js"], ["a redirection", "node ok.js > out.txt"], ["`||`", "node fail3.js || node ok.js"],
    ["a command substitution", "node eq.js $(node ok.js) x"], ["a glob", "node ok.js *.js"], ["a background `&`", "node ok.js &"], ["an unclosed quote", "node ok.js 'x"],
    ["a line break between two commands", "node ok.js\nnode fail3.js"], ["a `\\` line continuation", "node ok.js \\\nfail3.js"]]) {
    writeFileSync(join(d, "specs", "reports", "x.verify.json"), '{"verdict":"PASS"}\n'); // an older PASS
    rmSync(join(d, "ran.txt"), { force: true });
    r = run(d, ["run", "x", "--check", "before=node touch.js ran.txt", "--check", `smoke=${cmd}`, "--check", `after=${OK}`], noBash);
    v = verdict(d);
    check(`without bash, a check with ${what}: exit 2 before anything runs — named on stderr with the reason, the report FAIL, no other check started`, r.status === 2
      && /^verify-run: smoke: not run — it needs a shell \(/m.test(r.stderr) && /nothing was started/.test(r.stderr) && v.verdict === "FAIL" && /a command needs a shell — nothing was started/.test(v.reason)
      && status(v, "smoke") === "FAIL" && /^not run — it needs a shell \(/.test(note(v, "smoke")) && !status(v, "before") && !status(v, "after") && !existsSync(join(d, "ran.txt")), `${r.status} ${r.stderr} ${JSON.stringify(v)}`);
  }
  check("…and nothing of it ran", !existsSync(join(d, "out.txt")));
  r = run(d, ["run", "x", "--check", "a=node ok.js; node ok.js", "--check", "b=node ok.js > out.txt", "--check", `c=${OK}`], noBash);
  v = verdict(d);
  check("every refused command is named in one go, with the rewrite when it is mechanical and what to do when it is not", r.status === 2
    && /verify-run: a: not run[^\n]*\nverify-run: write instead: node ok\.js && node ok\.js\n/.test(r.stderr) && /verify-run: b: not run[^\n]*\nverify-run: a check's output already goes to its report or log file/.test(r.stderr)
    && /2 commands need a shell/.test(v.reason) && status(v, "a") === "FAIL" && status(v, "b") === "FAIL" && !status(v, "c"), r.stderr + JSON.stringify(v));
  r = run(d, ["run", "x", "--dev", "node dev.js 1 > dev.out", "--ready", OK, "--check", `smoke=${OK}`], noBash);
  v = verdict(d);
  check("a dev command that needs a shell ⇒ exit 2, the app and the checks not started", r.status === 2 && status(v, "dev") === "FAIL" && !status(v, "smoke") && !existsSync(join(d, "server.pid")), JSON.stringify(v.checks));
  r = run(d, ["run", "x", "--dev", "node dev.js 1", "--ready", "node ok.js; node ok.js"], noBash);
  v = verdict(d);
  check("a ready probe that needs a shell ⇒ exit 2, the app not started", r.status === 2 && status(v, "ready") === "FAIL" && !existsSync(join(d, "server.pid")), JSON.stringify(v.checks));
  r = run(d, ["run", "x", "--migrate", "node ok.js || true", "--db", "local", "--check", `smoke=${OK}`], noBash);
  v = verdict(d);
  check("a migration command that needs a shell ⇒ exit 2, the gate not even asked, nothing migrated", r.status === 2 && status(v, "migrate") === "FAIL" && !status(v, "smoke") && !/asks for confirmation/.test(r.stderr), r.stderr + JSON.stringify(v.checks));
  if (!WIN) {
    // with bash (macOS, Linux) such a line runs as verify-run.sh ran it: same tree, same timeout, same exit codes
    r = run(d, ["run", "x", "--migrate", "node migrate.js up || true", "--db", "local", "--check", "test=test -f ok.js && node ok.js", "--check", "cmdv=command -v node > /dev/null && node ok.js", "--check", "or=node fail3.js || true",
      "--check", "glob=ls ok.* {eq,get}.js", "--check", "seq=node fail3.js; node ok.js", "--check", "red=node ok.js; node fail3.js", "--check", "pipe2=(node fail3.js) | cat"]);
    v = verdict(d);
    check("`test … &&`, `command -v`, `|| true`, globs, braces, `;`, a redirection run through bash", ["migrate", "test", "cmdv", "or", "glob", "seq"].every((n) => status(v, n) === "PASS") && log("glob") === "ok.js\neq.js\nget.js\n".split("\n").filter(Boolean).sort().join("\n") + "\n"
      && readFileSync(join(d, "db.log"), "utf8") === "up\n", JSON.stringify(v.checks) + log("glob"));
    check("…a red one is red with its own exit code, pipefail included", r.status === 1 && ["red", "pipe2"].every((n) => v.checks.find((c) => c.name === n).exit === 3), JSON.stringify(v.checks));
    const p1 = await freePort();
    r = run(d, ["run", "x", "--dev", `export A=1; node dev.js ${p1}`, "--ready", `test -f server.pid && node get.js http://127.0.0.1:${p1}/`, "--check", `slow=node server.js ${await freePort()} & echo $! > check.pid; sleep 30`, "--check-timeout", "2", "--ready-timeout", "20"]);
    v = verdict(d);
    check("…the dev server and the ready probe too; a check that hangs is stopped at its timeout (124), what it started in the background with it", r.status === 1 && status(v, "ready") === "PASS" && v.checks.find((c) => c.name === "slow").exit === 124
      && checkPid(d) > 1 && await gone([checkPid(d), serverPid(d)]) && !(await portOpen(p1)) && !existsSync(pgids(d)), JSON.stringify(v.checks));
    // {log}: the gate judged the command with `{log}` in it, bash reads the path
    for (const [out, cmd, ok] of [["specs/a;node touch.js pwned;b", "cat {log}; true", false], ["specs/a $(node touch.js pwned)", 'cat "{log}"; true', false], ["specs/a b", "cat {log}; true", false], ["specs/a b", 'test "{log}" = "$PWD/specs/a b/x.verify/dev.log"', true], ["specs/a'b", "echo '{log}'; true", false],
      ["specs/a;node touch.js pwned;b", "true # it's\ncat {log}", false]]) {
      r = run(d, ["run", "x", "--out", out, "--check", `l=${cmd}`]);
      check(`{log} with --out ${JSON.stringify(out)} in \`${cmd}\`: ${ok ? "run" : "refused, nothing run"}`, (ok ? r.status === 0 : r.status === 2 && /holds a character a shell acts on/.test(r.stderr)) && !existsSync(join(d, "pwned")), `${r.status} ${r.stderr}`);
    }
  }
  r = run(d, ["run", "x", "--check", "con=node ok.js", "--check", "nul.x=node ok.js", "--check", "é/b=node ok.js"]);
  v = verdict(d);
  check("a check named like a Windows device keeps its name in the report; its log is _con.log / _nul.x.log", r.status === 0 && status(v, "con") === "PASS" && v.checks.find((c) => c.name === "con").log.endsWith("/_con.log")
    && v.checks.find((c) => c.name === "nul.x").log.endsWith("/_nul.x.log") && v.checks.find((c) => c.name === "é/b").log.endsWith("/__b.log") && existsSync(join(d, "specs", "reports", "x.verify", "_con.log")), JSON.stringify(v.checks));
  for (const bad of ["nul", "CON.x", "aux", "a."]) {
    r = run(d, ["run", bad, "--check", `smoke=${OK}`]);
    if (r.status !== 2 || !/the id cannot name a file/.test(r.stderr) || existsSync(join(d, "specs", "reports", `${bad}.verify.json`))) { check(`an id Windows cannot hold as a file (${bad}) is refused on every OS: exit 2`, false, `${r.status} ${r.stderr}`); break; }
    if (bad === "a.") check("an id Windows cannot hold as a file (nul, CON.x, aux, a.) is refused on every OS: exit 2, nothing written", true);
  }
  // a command as the ready probe: exit 0 means ready
  const port = await freePort();
  r = run(d, ["run", "x", "--dev", `node dev.js ${port} 1500`, "--ready", `node get.js http://127.0.0.1:${port}/`, "--check", `smoke=${OK}`, "--ready-timeout", "30"]);
  check("a command as the ready probe: the checks wait for its exit 0", r.status === 0 && status(verdict(d), "ready") === "PASS", r.stdout + r.stderr);
  await assertStopped(d, port, "ready command");
}

// ── the report stays valid, whatever it is handed ─────────────────────────────
{
  console.log("the report");
  const d = repo();
  let r = run(d, ["run", "x", "--skip", "e2e=a\ttab, a \"quote\", a back\\slash, a bell \u0007, an é and\r\na second line", "--digest-base", 'x"y', "--check", `smoke=${OK}`]);
  let v = null;
  try { v = verdict(d); } catch { /* reported below */ }
  check("control characters, quotes and line breaks in a value ⇒ still JSON", v !== null && note(v, "e2e") === "a\ttab, a \"quote\", a back\\slash, a bell \u0007, an é and\na second line" && v.digest_base === 'x"y', readFileSync(join(d, "specs/reports/x.verify.json"), "utf8"));
  const key = Object.keys(v || {}).join(",");
  check("the keys and their order are the .sh's", key === "id,phase,ts,verdict,reason,head,digest_base,digest,digest_after,checks,evidence"
    && Object.keys(v.checks[0]).join(",") === "name,status,exit,seconds,cmd,log,note", key);
  check("stdout is the checks, then the verdict line", r.stdout.endsWith("  PASS  smoke\nverify-run: PASS (not checked: e2e) — specs/reports/x.verify.json\n"), r.stdout);

  const fresh = tmp("verify-unborn-");
  git(fresh, "init", "-q", "-b", "main");
  writeFileSync(join(fresh, "ok.js"), "");
  r = run(fresh, ["run", "x", "--check", `smoke=${OK}`]);
  v = null;
  try { v = verdict(fresh); } catch { /* reported below */ }
  check("before the first commit: head is \"none\" and the report parses", r.status === 0 && v !== null && v.head === "none", readFileSync(join(fresh, "specs/reports/x.verify.json"), "utf8"));
  const plain = tmp("verify-plain-");
  writeFileSync(join(plain, "ok.js"), "");
  r = run(plain, ["run", "x", "--check", `smoke=${OK}`], { env: { ...process.env, GIT_CEILING_DIRECTORIES: join(plain, "..") } });
  check("outside a repository: the current folder is the base, head is \"none\"", r.status === 0 && JSON.parse(readFileSync(join(plain, "specs/reports/x.verify.json"), "utf8")).head === "none", r.stdout + r.stderr);
}

// ── a path with spaces and non-ASCII letters ──────────────────────────────────
{
  console.log("spaces and non-ASCII in paths");
  const d = join(tmp("verify-sp-"), "mon dépôt ü");
  mkdirSync(d);
  repo(d);
  declare(d, { DEV_SAYS: "héllo", DEV_LOG: "{log}" });
  const port = await freePort();
  writeFileSync(join(d, "readlog.js"), "process.exit(require('fs').readFileSync(process.env.DEV_LOG, 'utf8').includes('héllo') ? 0 : 1);");
  const r = run(d, ["run", "x", "--out", "spécs out/rép", "--dev", `node dev.js ${port}`, "--ready", `http://127.0.0.1:${port}/`,
    "--env", "DEV_SAYS=héllo", "--env", "DEV_LOG={log}", "--check", "smoke:wéb=node readlog.js", "--check", `art=node isdir.js "$VERIFY_ARTIFACTS"`]);
  const at = join(d, "spécs out", "rép");
  let v = null;
  try { v = JSON.parse(readFileSync(join(at, "x.verify.json"), "utf8")); } catch { /* reported below */ }
  check("the run passes: {log} and $VERIFY_ARTIFACTS reach the checks whole", r.status === 0 && v !== null && status(v, "smoke:wéb") === "PASS" && status(v, "art") === "PASS", r.stdout + r.stderr);
  check("the log of `smoke:wéb` is smoke_w_b.log, listed as written", v !== null && v.evidence.includes("spécs out/rép/x.verify/smoke_w_b.log") && existsSync(join(at, "x.verify", "smoke_w_b.log")), JSON.stringify(v && v.evidence));
  check("stdout names the verdict file as given", r.stdout.endsWith("verify-run: PASS — spécs out/rép/x.verify.json\n"), r.stdout);
  const pid = serverPid(d);
  check("spaces: the server is gone and no pidfile is left", pid > 0 && await gone([pid]) && !(await portOpen(port)) && !existsSync(join(at, "x.verify", "pgids")));
  check("stop finds the same folder", run(d, ["stop", "x", "--out", "spécs out/rép"]).stdout === "verify-run: nothing recorded as running for x\n");
}

for (const t of tmps) rmSync(t, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
if (failures) { console.error(`\ntest-verify-run: ${failures} failure(s) out of ${count} checks`); process.exit(1); }
console.log("\ntest-verify-run: all checks passed");
