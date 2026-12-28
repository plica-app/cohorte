#!/usr/bin/env node
// The conversations with the product owner are published — `ticket list --json` (talks), `watch --json` (hello
// and one event per change) and the conversation's id in `ticket ask --detach --json` — so a tool shows them without
// keeping a copy. Real CLI, stand-in claude (scripts/ci/flow-standins.mjs).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { standIns } from "./ci/flow-standins.mjs";
import { loadSchema, validate } from "./ci/json-schema-lite.mjs";

const cliPath = join(fileURLToPath(new URL("..", import.meta.url)), "bin", "cli.js");
let failures = 0;
const check = (name, ok, detail = "") => { if (ok) console.log(`  ✓ ${name}`); else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const { home, globalDir, proj } = standIns("cohorte-talks-");
const env = { ...process.env, CLAUDE_CONFIG_DIR: globalDir, COHORTE_NO_VERSION_CHECK: "1" };
const cli = (...args) => {
  const r = spawnSync(process.execPath, [cliPath, ...args, "--json", "--project", proj], { env, input: "", encoding: "utf8", timeout: 60000 });
  let json = null; try { json = JSON.parse(r.stdout); } catch { /* checked below */ }
  const errs = json ? validate(loadSchema(json.schema.replace(/^cohorte\.|\/\d+$/g, "")), json) : ["no JSON"];
  if (errs.length) check(`cohorte ${args.slice(0, 2).join(" ")} conforms to its schema`, false, `${errs.slice(0, 4).join("; ")} ${r.stderr}`);
  return { code: r.status, json };
};
const talk = (id) => cli("ticket", "list").json?.talks?.find((t) => t.runId === id);
const until = async (what, fn) => { const end = Date.now() + 20000; let v; while (Date.now() < end) { v = await fn(); if (v) return v; await sleep(150); } check(`(timeout) ${what}`, false, JSON.stringify(v)); return null; };

const events = []; let watcher;
try {
  watcher = spawn(process.execPath, [cliPath, "watch", "--json", "--interval", "200", "--project", proj], { env, stdio: ["ignore", "pipe", "ignore"] });
  let buf = "";
  watcher.stdout.on("data", (d) => { buf += d; let i; while ((i = buf.indexOf("\n")) >= 0) { if (buf.slice(0, i).trim()) events.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); } });
  await until("watch says hello", () => events[0]);
  const seen = (id) => events.filter((e) => e.type === "talk" && e.talk.runId === id);

  console.log("a question, an answer, a ticket");
  const need = "We should export the clients.\n--as CSV, \"quoted\" & 100%";
  writeFileSync(join(home, "po-asks"), ""); // the stand-in asks one thing first
  const a = cli("ticket", "ask", `--need=${need}`, "--detach");
  const id = a.json?.talk;
  check("--detach says which conversation it is", a.code === 0 && typeof id === "string" && id.length > 0, JSON.stringify(a.json));
  const asks = await until("it asks", () => { const t = talk(id); return t?.state === "asks" ? t : null; });
  const watched = (state) => until(`watch saw it: ${state}`, () => seen(id).some((e) => e.talk.state === state)); // before the turn that ends that state
  await watched("asks");
  check("its words, unchanged", asks?.need === need, JSON.stringify(asks?.need));
  check("the question, with its options", asks?.questions[0]?.questions[0]?.question === "Who may export?" && asks.questions[0].questions[0].options?.length === 2, JSON.stringify(asks?.questions));
  cli("ticket", "ask", "--to", id, "--note=I must check first", "--detach");
  const waits = await until("it waits", () => { const t = talk(id); return t?.state === "waits" ? t : null; });
  await watched("waits");
  check("a turn that ends with neither a question nor a ticket waits, with its last words", /^ok: /.test(waits?.message) && !waits.questions.length && !waits.tickets.length, JSON.stringify(waits));
  const r = cli("ticket", "ask", "--to", id, "--note=Who may export?\nThe manager only", "--detach");
  check("the reply is its next turn, the same conversation", r.code === 0 && r.json?.talk === id, JSON.stringify(r.json));
  const filed = await until("the ticket is filed", () => { const t = talk(id); return t?.state === "filed" ? t : null; });
  const ids = cli("ticket", "list").json.tickets.filter((t) => t.status === "validate").map((t) => t.id);
  check("filed: it names its ticket, which waits for CP0, and asks nothing more", filed?.tickets.length === 1 && ids.includes(filed.tickets[0]) && !filed.questions.length, JSON.stringify(filed));
  check("its last words come without the machine block", !/cohorte-ticket|```/.test(filed?.message || ""), JSON.stringify(filed?.message));
  await watched("filed");
  // a turn may end between two reads of watch: `writing` is then not seen, the state it leads to always is
  const lines = seen(id).map((e) => e.talk).filter((t, i, all) => t.state !== all[i - 1]?.state);
  const rests = lines.filter((t) => t.state !== "writing").map((t) => t.state).join();
  check("watch: every state in order, and it is never said to wait while its ticket is being filed", rests === "asks,waits,filed", lines.map((t) => t.state).join());
  const turns = lines.filter((t, i) => i && t.state === "writing");
  check("a turn is writing since its own reply, not since the first words", turns.length && turns.every((t) => t.since > lines[lines.indexOf(t) - 1].since), JSON.stringify(lines.map((t) => [t.state, t.since])));
  const n = seen(id).length; await sleep(900);
  check("watch: at rest, nothing more is said", seen(id).length === n, String(seen(id).length - n));

  const long = cli("ticket", "ask", "--to", id, `--note=${"x".repeat(8001)}`);
  check("a reply too long is refused, with the limit", long.code === 1 && /1 to 8000 characters/.test(long.json?.error?.message), JSON.stringify(long.json));

  console.log("a turn whose process dies, a conversation dropped");
  const b = cli("ticket", "ask", "--need=HANG_PO", "--detach");
  await until("it writes", () => talk(b.json.talk)?.state === "writing");
  process.kill(b.json.detached.pid, "SIGKILL");
  const lost = await until("it is lost", () => { const t = talk(b.json.talk); return t?.state === "lost" ? t : null; });
  await until("watch says it is lost", () => seen(b.json.talk).some((e) => e.talk.state === "lost"));
  check("lost, since a moment that does not move", lost && talk(b.json.talk).since === lost.since, `${lost?.since} ${talk(b.json.talk)?.since}`);
  check("dropping it takes it off the list", cli("ticket", "ask", "--drop", b.json.talk).code === 0 && !talk(b.json.talk));
  await until("watch says it is dropped", () => seen(b.json.talk).some((e) => e.talk.state === "dropped" && e.previous === "lost"));

  console.log("a conversation whose run is no longer on file");
  const runsDir = join(globalDir, "cohorte-ui", "runs", readdirSync(join(globalDir, "cohorte-ui", "runs"))[0]);
  rmSync(join(runsDir, `${id}.json`));
  const old = talk(id);
  check("it is still filed, with the ticket it wrote", old?.state === "filed" && old.tickets.join() === filed.tickets.join(), JSON.stringify(old));

  const bad = events.map((e) => validate(loadSchema("watch-event"), e)).find((x) => x.length);
  check("every watch line conforms to its schema", !bad, bad?.join("; "));
  const once = spawnSync(process.execPath, [cliPath, "watch", "--once", "--json", "--project", proj], { env, encoding: "utf8" });
  check("hello has the conversations, with their project", JSON.parse(once.stdout.split("\n")[0]).talks?.some((t) => t.runId === id && t.state === "filed" && t.project?.root), once.stdout.slice(0, 300));
} catch (e) { failures++; console.error(e); } finally {
  watcher?.kill("SIGTERM");
  try { // the turn whose driver was killed: its stand-in goes on without it
    const dir = join(globalDir, "cohorte-ui", "runs");
    for (const p of existsSync(dir) ? readdirSync(dir) : []) for (const f of readdirSync(join(dir, p))) { const c = JSON.parse(readFileSync(join(dir, p, f), "utf8")).childPid; if (c) try { process.kill(-c, "SIGKILL"); } catch { /* ended */ } }
  } catch { /* nothing left */ }
  try { rmSync(home, { recursive: true, force: true }); } catch { /* temp */ }
}
console.log(failures ? `\ntalks: ${failures} failure(s)` : "\ntalks: all good");
process.exit(failures ? 1 : 0);
