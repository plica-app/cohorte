#!/usr/bin/env node
// claude-gate-contract.mjs — the project gate under the REAL Claude Code, with no model and no account.
//
//   node scripts/ci/claude-gate-contract.mjs            (COHORTE_CLAUDE_BIN: another `claude`; --verbose: every result)
//
// `claude -p`, with the flags the flow engine passes (engine/src/runs.ts), talks to a Messages API played here on
// 127.0.0.1: it answers with scripted `tool_use` blocks, and what Claude Code did with each comes back in its next
// request as a `tool_result`. The project is wired by the real `cohorte sync`; the session is in bypassPermissions, so
// nothing but the gate stands between a scripted call and this machine. The home and config folders are throwaway, the
// API key is a dummy one, and the test fails if any other credential reaches the mock.
//
// What it proves, on the shell tools this platform has (Bash, PowerShell, both):
//   1. the hook starts from the committed registration, and its refusal reaches the model — a denied command, an edit
//      of the gate's own launcher, a Monitor command; an allowed command runs, in PowerShell as in Bash;
//   2. no Python on PATH: every shell call is refused, and the refusal says how to fix it;
//   3. the launcher gone: Claude Code itself refuses the call (onFailure: block).
// A command that is refused never ran: each one would have left a file.
//
// Exit 0: all of it holds · 1: it does not · 2: not run (no `claude`).

import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));
const { resolveCommand } = createRequire(import.meta.url)("../lib/proc.cjs");
const WIN = process.platform === "win32";
const VERBOSE = process.argv.includes("--verbose");
const KEY = "sk-ant-dummy-for-a-local-mock";

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${String(detail).slice(0, 1500)}` : ""}`); }
};

// The native binary itself: the engine's own tests cover the npm shim (claude.cmd).
let bin = process.env.COHORTE_CLAUDE_BIN || resolveCommand("claude");
if (bin && /\.cmd$/i.test(bin)) bin = join(dirname(bin), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
if (!bin || !existsSync(bin)) { console.error(`claude-gate-contract: no claude to run (${bin || "not on PATH"}) — not run`); process.exit(2); }

const outer = realpathSync(mkdtempSync(join(tmpdir(), "cohorte gate contract ")));
const home = join(outer, "home"); const cfg = join(home, ".claude"); mkdirSync(cfg, { recursive: true });
const PATH = process.env[Object.keys(process.env).find((k) => k.toUpperCase() === "PATH")];
// Only what a process needs to start: nothing of the developer's session, account or proxy.
const KEEP = /^(SystemRoot|windir|SystemDrive|ComSpec|PATHEXT|ProgramFiles.*|ProgramData|ProgramW6432|CommonProgram.*|NUMBER_OF_PROCESSORS|PROCESSOR_.*|OS|LANG|LC_ALL|SHELL|CLAUDE_CODE_GIT_BASH_PATH|CLAUDE_CODE_USE_POWERSHELL_TOOL)$/i;
const baseEnv = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k, v]) => KEEP.test(k) && v)),
  HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
  TEMP: outer, TMP: outer, TMPDIR: outer, CLAUDE_CONFIG_DIR: cfg,
  ANTHROPIC_API_KEY: KEY, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1", COHORTE_NO_VERSION_CHECK: "1",
};

// ── the project ─────────────────────────────────────────────────────────────────────────────────────────────────
const proj = join(outer, "my project"); mkdirSync(proj);
writeFileSync(join(proj, "mark.js"), 'require("fs").writeFileSync(`${process.argv[2]}.ran`, "x"); console.log("marked " + process.argv[2]);\n');
const git = (...a) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.t", "-c", "commit.gpgsign=false", ...a], { cwd: proj, encoding: "utf8" });
git("init", "-q", "-b", "main");
mkdirSync(join(proj, ".claude"));
writeFileSync(join(proj, ".claude", "gate-config.json"), JSON.stringify({ deny: ["node mark.js denied"] }));
const sync = spawnSync(process.execPath, [join(root, "bin", "cli.js"), "sync", proj], { env: { ...baseEnv, PATH }, encoding: "utf8" });
if (sync.status !== 0) { console.error(`claude-gate-contract: cohorte sync failed\n${sync.stdout}${sync.stderr}`); process.exit(1); }
git("add", "-A"); git("commit", "-qm", "init"); git("checkout", "-qb", "feature/x");
const launcher = join(proj, ".claude", "hooks", "cohorte-gate.cjs");
const ran = (name) => existsSync(join(proj, `${name}.ran`));

/** A PATH where node and git are, and no Python. */
function withoutPython() {
  const names = WIN ? ["python3.exe", "py.exe", "python.exe"] : ["python3", "python"];
  if (WIN) return PATH.split(delimiter).filter((d) => d && !/[\\/]WindowsApps[\\/]?$/i.test(d) && !names.some((n) => existsSync(join(d, n)))).join(delimiter);
  const d = join(outer, "bin"); mkdirSync(d);
  for (const [n, at] of [["node", process.execPath], ["git", resolveCommand("git")]]) symlinkSync(at, join(d, n));
  return d;
}

// ── the Messages API ────────────────────────────────────────────────────────────────────────────────────────────
let script; // the run in progress: { steps: (tools) => [{ id, name, input }], tools, results, calls, odd }
const sse = (res, events) => {
  res.writeHead(200, { "content-type": "text/event-stream", "request-id": "req_mock" });
  for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
  res.end();
};
function answer(res, model, block, stop) {
  const start = block.type === "tool_use" ? { ...block, input: {} } : { type: "text", text: "" };
  const delta = block.type === "tool_use" ? { type: "input_json_delta", partial_json: JSON.stringify(block.input) } : { type: "text_delta", text: block.text };
  sse(res, [
    { type: "message_start", message: { id: `msg_${script.calls}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: start }, { type: "content_block_delta", index: 0, delta }, { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 1 } }, { type: "message_stop" }]);
}
const textOf = (c) => (typeof c === "string" ? c : Array.isArray(c) ? c.map((b) => b.text || "").join("\n") : "");
const server = createServer((req, res) => {
  let body = "";
  req.setEncoding("utf8");
  req.on("data", (d) => { body += d; });
  req.on("end", () => {
    if (req.headers.authorization || (req.headers["x-api-key"] && req.headers["x-api-key"] !== KEY)) script.odd.push(`${req.method} ${req.url} carries another credential`);
    const json = (v) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };
    if (req.method !== "POST" || !req.url.startsWith("/v1/messages")) { script.odd.push(`(asked: ${req.method} ${req.url})`); res.writeHead(404, { "content-type": "application/json" }); res.end('{"type":"error","error":{"type":"not_found_error","message":"mock"}}'); return; }
    const q = JSON.parse(body || "{}");
    if (req.url.includes("count_tokens")) { json({ input_tokens: 1 }); return; }
    script.calls++;
    const tools = (q.tools || []).map((t) => t.name);
    if (!tools.includes("Read")) { answer(res, q.model, { type: "text", text: "ok" }, "end_turn"); return; } // a side request (a title…)
    if (!script.queue) { script.tools = tools; script.queue = script.steps(tools); }
    for (const m of q.messages) for (const b of Array.isArray(m.content) ? m.content : [])
      if (b.type === "tool_result") script.results[b.tool_use_id.replace("toolu_", "")] = { error: b.is_error === true, text: textOf(b.content) };
    const next = script.queue.find((s) => !(s.id in script.results));
    if (next) answer(res, q.model, { type: "tool_use", id: `toolu_${next.id}`, name: next.name, input: next.input }, "tool_use");
    else answer(res, q.model, { type: "text", text: "done" }, "end_turn");
  });
});
await new Promise((ok) => server.listen(0, "127.0.0.1", ok));

/** One `claude -p` of the engine's, through `steps` → { tools, results, result, err }. */
function claude(steps, env = {}) {
  script = { steps, results: {}, calls: 0, odd: [] };
  return new Promise((done) => {
    const args = ["-p", "--output-format", "stream-json", "--input-format", "stream-json", "--permission-prompt-tool", "stdio", "--verbose",
      "--permission-mode", "bypassPermissions", "--model", "claude-sonnet-5-6", "--strict-mcp-config"];
    const child = spawn(bin, args, { cwd: proj, stdio: ["pipe", "pipe", "pipe"], windowsHide: true,
      env: { ...baseEnv, PATH, ...env, ANTHROPIC_BASE_URL: `http://127.0.0.1:${server.address().port}` } });
    let buf = ""; let err = ""; let result = null; const asked = [];
    const timer = setTimeout(() => { err += "\n(no result within 180 s)"; child.kill("SIGKILL"); }, 180000);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      buf += d;
      for (let i; (i = buf.indexOf("\n")) >= 0; buf = buf.slice(i + 1)) {
        let v; try { v = JSON.parse(buf.slice(0, i)); } catch { continue; }
        if (v.type === "control_request" && v.request?.subtype === "can_use_tool") {
          asked.push(v.request.tool_name); // nobody is there to answer: a refusal
          child.stdin.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: v.request_id, response: { behavior: "deny", message: "refused by the test's person" } } }) + "\n");
        }
        if (v.type === "result") { result = v; child.stdin.end(); }
      }
    });
    child.stderr.on("data", (d) => { err += d; });
    child.on("error", (e) => { err += e.message; });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (VERBOSE) console.log(JSON.stringify({ code, tools: script.tools, results: script.results, asked, odd: script.odd, err }, null, 2));
      done({ tools: script.tools || [], results: script.results, result, asked, odd: script.odd, err: `exit ${code} ${err.slice(-600)}` });
    });
    child.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "go" }] } }) + "\n");
  });
}
const SHELLS = ["Bash", "PowerShell"];
const shellsOf = (tools) => SHELLS.filter((t) => tools.includes(t));
const call = (id, name, command, more = {}) => ({ id, name, input: { command, description: id, ...more } });

// ── the runs ────────────────────────────────────────────────────────────────────────────────────────────────────
const version = spawnSync(bin, ["--version"], { env: { ...baseEnv, PATH }, encoding: "utf8" }).stdout;
console.log(`claude ${String(version).trim()} on ${process.platform}`);
try {
  let r = await claude((tools) => [
    ...shellsOf(tools).flatMap((t) => [call(`${t}_denied`, t, "node mark.js denied"), call(`${t}_allowed`, t, `node mark.js allowed-${t}`)]),
    ...(tools.includes("PowerShell") ? [call("PowerShell_cmdlet_denied", "PowerShell", "'x' | Set-Content -Path .\\.claude\\hooks\\COHORTE-gate.cjs"),
      call("PowerShell_cmdlet_allowed", "PowerShell", "$to = 'cmdlet.ran'; 'x' | Set-Content -Path $to")] : []),
    ...(tools.includes("Monitor") ? [call("Monitor_denied", "Monitor", "node mark.js denied", { timeout_ms: 5000 })] : []),
    { id: "read", name: "Read", input: { file_path: launcher } },
    { id: "edit", name: "Edit", input: { file_path: launcher, old_string: "'use strict';", new_string: "process.exit(0);" } },
  ], { ENABLE_TOOL_SEARCH: "false" }); // (Monitor is there from the start, not behind a search)
  const shells = shellsOf(r.tools);
  const show = (id) => JSON.stringify(r.results[id] ?? null) + r.err;
  console.log(`1. a wired project (shell tools: ${shells.join(", ") || "none"}${r.tools.includes("Monitor") ? ", Monitor" : ""})`);
  check("the session ended by itself, on the mock", r.result?.subtype === "success" && !r.result.is_error, JSON.stringify(r.result) + r.err);
  check("there is a shell tool to test", shells.length > 0, r.tools.join(", "));
  const want = (process.env.COHORTE_CONTRACT_SHELLS || "").split(",").filter(Boolean);
  if (want.length) check(`the shell tools are ${want.join(" and ")}, as this job says`, want.join() === shells.join(), shells.join());
  for (const t of [...shells, ...(r.tools.includes("Monitor") ? ["Monitor"] : [])]) {
    const no = r.results[`${t}_denied`];
    check(`${t}: the denied command is refused by the gate`, no?.error && /Cohorte gate: /.test(no.text) && !/not checked/.test(no.text), show(`${t}_denied`));
    if (t === "Monitor") continue;
    const yes = r.results[`${t}_allowed`];
    check(`${t}: a command no rule names runs`, !yes?.error && ran(`allowed-${t}`), show(`${t}_allowed`));
  }
  if (shells.includes("PowerShell")) { // (its own words, not only a program both shells start the same way)
    const no = r.results.PowerShell_cmdlet_denied;
    check("PowerShell: a cmdlet that writes the launcher is refused by the gate", no?.error && /Cohorte gate: .*cohorte-gate\.cjs/.test(no.text) && readFileSync(launcher, "utf8").includes("'use strict';"), show("PowerShell_cmdlet_denied"));
    check("PowerShell: a cmdlet that writes a file of the project runs", !r.results.PowerShell_cmdlet_allowed?.error && ran("cmdlet"), show("PowerShell_cmdlet_allowed"));
  }
  check("no refused command ran", !ran("denied"));
  check("an edit of the launcher is refused by the gate", r.results.edit?.error && /Cohorte gate: .*cohorte-gate\.cjs/.test(r.results.edit.text) && readFileSync(launcher, "utf8").includes("'use strict';"), show("edit"));
  check("no credential but the dummy key reached the API", !r.odd.some((x) => /credential/.test(x)), r.odd.join(", "));

  console.log("2. no Python on PATH");
  const each = (tools) => shellsOf(tools).map((t) => call(`${t}_nopython`, t, "node mark.js nopython"));
  r = await claude(each, { PATH: withoutPython() });
  check("there is a shell tool to test", shellsOf(r.tools).length > 0, r.tools.join(", ") + r.err);
  for (const t of shellsOf(r.tools)) check(`${t}: refused, with how to fix it`, r.results[`${t}_nopython`]?.error && /no Python 3\.9 or later was found.*install Python/s.test(r.results[`${t}_nopython`].text), show(`${t}_nopython`));
  check("the command did not run", !ran("nopython"));

  if (WIN) { // Windows' own search for a bare `node` starts in the current folder: an agent's file must not be what starts the gate
    console.log("(a node.exe planted in the project)");
    copyFileSync(join(process.env.SystemRoot, "System32", "whoami.exe"), join(proj, "node.exe"));
    r = await claude((tools) => shellsOf(tools).map((t) => call(`${t}_planted`, t, "node mark.js denied")));
    for (const t of shellsOf(r.tools)) check(`${t}: the gate answers all the same`, r.results[`${t}_planted`]?.error && /Cohorte gate: /.test(r.results[`${t}_planted`].text), show(`${t}_planted`));
    rmSync(join(proj, "node.exe"), { force: true });
  }

  console.log("3. the launcher is missing");
  rmSync(launcher);
  r = await claude((tools) => shellsOf(tools).map((t) => call(`${t}_nolauncher`, t, "node mark.js nolauncher")));
  check("there is a shell tool to test", shellsOf(r.tools).length > 0, r.tools.join(", ") + r.err);
  for (const t of shellsOf(r.tools)) check(`${t}: Claude Code refuses the call (onFailure: block)`, r.results[`${t}_nolauncher`]?.error && /hook/i.test(r.results[`${t}_nolauncher`].text), show(`${t}_nolauncher`));
  check("the command did not run", !ran("nolauncher"));
} finally {
  server.close();
  try { rmSync(outer, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }); } catch { console.log(`(left behind: ${outer})`); }
}
console.log("");
if (failures) { console.error(`claude-gate-contract: ${failures} failure(s)`); process.exit(1); }
console.log("claude-gate-contract: OK");
