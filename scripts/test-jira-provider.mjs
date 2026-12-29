#!/usr/bin/env node
// The Jira provider (engine/src/providers/jira.ts) end to end through the CLI, against the fake `claude`
// (scripts/ci/flow-standins.mjs) answering as the cohorte-tracker-jira session would. Nothing talks to Jira.
//
//   ticket pull --epic COH-3 → local tickets with keys, parent and dependencies · ticket create → pushed, key kept ·
//   ticket push of a keyed ticket → an update · the MCP server not connected → a clear error, nothing written
//
//   node scripts/test-jira-provider.mjs        (needs engine/dist: npm run build:engine)

import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { standIns } from "./ci/flow-standins.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ok  ${name}`);
  else { failures++; console.error(`  FAIL ${name}${detail ? `\n       ${String(detail).slice(0, 600)}` : ""}`); }
};

const { home, globalDir, proj } = standIns("cohorte-jira-");
mkdirSync(join(globalDir, "agents"), { recursive: true });
copyFileSync(join(root, "core/agents/cohorte-tracker-jira.md"), join(globalDir, "agents/cohorte-tracker-jira.md"));
const profile = join(proj, ".claude", "profile.json");
writeFileSync(profile, JSON.stringify({ ...JSON.parse(readFileSync(profile, "utf8")), tickets: { provider: "jira", jira: { project: "COH", site: "acme" } } }));
const env = { ...process.env, CLAUDE_CONFIG_DIR: globalDir, COHORTE_NO_VERSION_CHECK: "1" };
const cli = (args, extra = {}) => {
  const r = spawnSync(process.execPath, [join(root, "bin", "cli.js"), ...args, "--project", proj], { env: { ...env, ...extra }, encoding: "utf8", timeout: 60000 });
  let json = null;
  try { json = JSON.parse(r.stdout); } catch { /* not --json */ }
  return { code: r.status, out: r.stdout, err: r.stderr, json };
};
const tasks = () => { try { return readFileSync(join(home, "jira-tasks.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const creates = () => { try { return readFileSync(join(home, "jira-creates.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const notes = () => (cli(["ticket", "list", "--json"]).json?.tickets || []).map((t) => [t.id, t.key, t.updated, t.status]);

try {
  console.log("pull");
  {
    const r = cli(["ticket", "pull", "--epic", "COH-3", "--json"]);
    const ts = r.json?.tickets || [];
    const by = (k) => ts.find((t) => t.key === k);
    check("ticket pull --epic COH-3 → exit 0, provider jira, three tickets (the keyless one dropped)", r.code === 0 && r.json?.provider === "jira" && ts.length === 3, r.err || r.out);
    check("ids come from the titles, keys are kept", by("COH-3")?.id === "billing" && by("COH-4")?.id === "send-invoices-by-email" && by("COH-5")?.id === "invoice-pdf", JSON.stringify(ts.map((t) => [t.id, t.key])));
    check("the parent epic key becomes the epic's local id", by("COH-4")?.parent === "billing" && by("COH-5")?.parent === "billing" && by("COH-3")?.parent === null);
    check("'is blocked by' COH-5 → dependsOn invoice-pdf; an unknown key (COH-99) is dropped", JSON.stringify(by("COH-4")?.dependsOn) === '["invoice-pdf"]' && JSON.stringify(by("COH-5")?.dependsOn) === "[]");
    check("COH-66: a pulled \"Notes\" section lands in notes", by("COH-5")?.notes === "Ask the accountant for the PDF layout.", JSON.stringify(by("COH-5")));
    check("criteria and status mapped", by("COH-4")?.criteria[0] === "an invoice is emailed" && by("COH-5")?.status === "building" && by("COH-3")?.type === "epic");
    const t = tasks()[0] || {};
    check("the session asked for the epic, with the project, the MCP server allowed and the user's MCP config loaded", /pull/.test(t.task) && /COH-3/.test(t.task) && /project: COH/.test(t.task) && /mcp__atlassian/.test(t.allowed || "") && t.strict === false, JSON.stringify(t));
    check("no server declared in the config (a claude.ai connector) → no MCP allowlist, which would block it", !t.settings && t.tools === "ToolSearch", JSON.stringify(t));
    writeFileSync(join(globalDir, ".claude.json"), JSON.stringify({ mcpServers: { atlassian: { type: "http", url: "https://example.invalid" }, other: { command: "x" } } }));
    const again = cli(["ticket", "pull", "--epic", "COH-3", "--json"]);
    check("the Atlassian server declared → the session loads that server only", tasks().at(-1)?.settings === '{"allowedMcpServers":[{"serverName":"atlassian"}]}', JSON.stringify(tasks().at(-1)));
    const ls = cli(["ticket", "list", "--json"]);
    check("ticket list names the Jira project", ls.json?.jira?.project === "COH", JSON.stringify(ls.json?.jira));
    check("a commented issue is named on stderr, the others are not; --json stays valid (COH-55)", /comments are not pulled.*COH-4 \(2\)/.test(r.err) && !/COH-3 \(|COH-5 \(/.test(r.err) && r.json?.schema === "cohorte.ticket-list/1", r.err);
    check("pulling again updates by key — no duplicate", again.code === 0 && ls.json?.tickets.length === 3, JSON.stringify(ls.json?.tickets.map((x) => x.id)));
  }

  console.log("a pull never validates a ticket (COH-54)");
  {
    const note = cli(["ticket", "show", "send-invoices-by-email", "--json"]).json?.ticket;
    const file = join(globalDir, "cohorte-ui", "tickets", readdirSync(join(globalDir, "cohorte-ui", "tickets"))[0], `${note.id}.md`);
    const pulledAs = (local, jira) => {
      writeFileSync(file, readFileSync(file, "utf8").replace(/^status: .*$/m, `status: ${local}`));
      cli(["ticket", "pull", "--json"], { JIRA_COH4: jira });
      return cli(["ticket", "show", note.id, "--json"]).json?.ticket.status;
    };
    check("validate + To Do in Jira → still validate", pulledAs("validate", "backlog") === "validate");
    check("discussion + In Progress in Jira → still discussion", pulledAs("discussion", "building") === "discussion");
    check("validate + Done in Jira → done", pulledAs("validate", "done") === "done");
    check("validate + rejected in Jira → rejected", pulledAs("validate", "rejected") === "rejected");
    check("back to backlog for what follows", pulledAs("backlog", "backlog") === "backlog");
  }

  console.log("another Claude profile (COH-56)");
  {
    const other = join(home, ".claude-other");
    mkdirSync(join(other, "agents"), { recursive: true });
    copyFileSync(join(globalDir, "agents/cohorte-tracker-jira.md"), join(other, "agents/cohorte-tracker-jira.md"));
    const wrong = { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: other };
    const ls = cli(["ticket", "list"], wrong);
    check("ticket list on the wrong profile names the right one, with the command", ls.code === 0 && ls.out.includes(process.platform === "win32" ? `$env:CLAUDE_CONFIG_DIR = '${globalDir}'` : `export CLAUDE_CONFIG_DIR=${globalDir}`) && !/cohorte adopt/.test(ls.out), ls.out + ls.err);
    const js = cli(["ticket", "list", "--json"], wrong);
    check("…--json stays valid, the note goes to stderr", js.json?.tickets.length === 0 && /another Claude profile/.test(js.err), js.err);
    const pl = cli(["ticket", "pull", "--json"], { ...wrong, JIRA_FAKE: "disconnected" });
    check("…a failed pull says it too", pl.code === 1 && /another Claude profile/.test(pl.err), pl.err);
    check("the right profile says nothing", !/another Claude profile/.test(cli(["ticket", "list"], { HOME: home, USERPROFILE: home }).out));
    rmSync(other, { recursive: true, force: true });
  }

  console.log("push");
  {
    const c = cli(["ticket", "create", "--title", "Export appointments as CSV", "--need", "The office exports by hand", "--criteria", "a CSV downloads", "--status", "validate", "--json"]);
    check("ticket create → pushed, the returned key stored on the ticket", c.code === 0 && c.json?.ticket.key === "COH-42", c.err || c.out);
    const shown = cli(["ticket", "show", "export-appointments-as-csv", "--json"]);
    check("…and kept in the local store", shown.json?.ticket.key === "COH-42", shown.out);
    const last = tasks().at(-1) || {};
    check("a ticket with no key is CREATED, with its canonical fields", /: push/.test(last.task) && /CREATE an issue in project COH/.test(last.task) && /a CSV downloads/.test(last.task), last.task);
    check("…looking first for the issue labelled cohorte-<id>, and creating it with that label", /labels = "cohorte-export-appointments-as-csv"/.test(last.task) && /"label": "cohorte-export-appointments-as-csv"/.test(last.task), last.task);
    const p = cli(["ticket", "push", "send-invoices-by-email", "--json"]);
    const pt = tasks().at(-1) || {};
    const withNotes = cli(["ticket", "push", "invoice-pdf", "--json"]);
    check("COH-66: a push carries the ticket's notes", withNotes.code === 0 && /"notes": "Ask the accountant for the PDF layout."/.test(tasks().at(-1)?.task || ""), tasks().at(-1)?.task);
    check("ticket push of a keyed ticket UPDATES it, with its parent and blockers as keys", p.code === 0 && p.json?.ticket.key === "COH-4" && /UPDATE the issue COH-4/.test(pt.task) && /"parent": "COH-3"/.test(pt.task) && /"COH-5"/.test(pt.task), pt.task);
  }

  console.log("a retried create never duplicates (COH-32)");
  {
    const before = creates().length;
    const c = cli(["ticket", "create", "--title", "Archive old invoices", "--need", "The list is too long", "--criteria", "old invoices are archived", "--status", "validate", "--json"], { JIRA_FAKE: "nokey" });
    check("attempt 1 creates the issue but returns no key → exit 1, says to retry with ticket push", c.code === 1 && /ticket push archive-old-invoices/.test(c.json?.error?.message || c.err) && creates().length === before + 1, `${c.code} ${c.out} ${c.err}`);
    const made = creates().at(-1)?.key;
    check("…the ticket is filed locally, with no key yet", cli(["ticket", "show", "archive-old-invoices", "--json"]).json?.ticket.key == null);
    const r = cli(["ticket", "push", "archive-old-invoices", "--json"]);
    check("attempt 2 (ticket push) finds the issue by its label and keeps that key", r.code === 0 && r.json?.ticket.key === made && !!made, `${made} ${r.out} ${r.err}`);
    check("only one issue was created", creates().length === before + 1, JSON.stringify(creates()));
    const pushes = tasks().filter((t) => /archive-old-invoices/.test(t.task));
    check("both attempts sent the same task", pushes.length === 2 && pushes[0].task === pushes[1].task, JSON.stringify(pushes.map((x) => x.task)));
  }

  console.log("a ticket pushed again while it is being created makes one issue");
  {
    const create = spawn(process.execPath, [join(root, "bin", "cli.js"), "ticket", "create", "--title", "Two at once", "--need", "Validated at once", "--criteria", "one issue", "--status", "validate", "--json", "--project", proj], { env: { ...env, JIRA_SLOW_MS: "3000" }, stdio: ["ignore", "pipe", "inherit"] });
    let text = ""; create.stdout.on("data", (d) => { text += d; });
    const ended = new Promise((done) => create.on("close", done));
    const mine = () => tasks().filter((t) => /two-at-once/.test(t.task));
    for (let i = 0; i < 100 && !mine().length; i++) await new Promise((r) => setTimeout(r, 100));
    check("the first is being written, with no key here yet", mine().length === 1 && cli(["ticket", "show", "two-at-once", "--json"]).json?.ticket.key == null);
    const p = cli(["ticket", "push", "two-at-once", "--json"]);
    await ended;
    const key = JSON.parse(text).ticket.key;
    check("the second waits, then UPDATES that issue", p.code === 0 && !!key && p.json?.ticket.key === key && mine().length === 2 && new RegExp(`UPDATE the issue ${key}`).test(mine()[1].task), `${p.err} ${text} ${mine().at(-1)?.task}`);
  }

  console.log("create --key");
  {
    const sessions = tasks().length;
    const create = (key, title) => cli(["ticket", "create", "--title", title, "--need", "The office exports by hand", "--criteria", "a CSV downloads", "--status", "validate", "--key", key, "--json"]);
    const c = create("ORB-412", "Print the day sheet");
    check("create --key → the key is stored", c.code === 0 && c.json?.ticket.key === "ORB-412" && cli(["ticket", "show", "print-the-day-sheet", "--json"]).json?.ticket.key === "ORB-412", c.err || c.out);
    check("…and no session started: nothing is created in the tracker", tasks().length === sessions, JSON.stringify(tasks().at(-1)));
    const count = notes().length;
    const dup = create("ORB-412", "Another title");
    check("a key already linked → exit 1, names the ticket, writes nothing", dup.code === 1 && /print-the-day-sheet/.test(dup.json?.error?.message || "") && notes().length === count, dup.out);
    const bad = create("orb 412", "Bad key");
    check("not an issue key → a usage error, writes nothing", bad.code === 1 && bad.json?.error?.kind === "usage" && notes().length === count, bad.out);
    const p = cli(["ticket", "push", "print-the-day-sheet", "--json"]);
    check("a later push UPDATES that issue", p.code === 0 && /UPDATE the issue ORB-412/.test(tasks().at(-1)?.task || ""), tasks().at(-1)?.task);
  }

  console.log("a drive mirrors its ticket");
  {
    const before = tasks().length;
    const sent = () => tasks().slice(before).filter((t) => /: push/.test(t.task));
    const k = cli(["take", "send-invoices-by-email", "--json"]);
    check("take → CP1; the issue moves once, to building (in progress)", k.code === 2 && sent().length === 1 && /UPDATE the issue COH-4/.test(sent()[0].task) && /"status": "building"/.test(sent()[0].task), `${k.code} ${k.err} ${JSON.stringify(sent())}`);
    const a = cli(["checkpoint", "send-invoices-by-email", "approve", "--note", "go", "--json"]);
    check("the autopilot goes on (framing → building → a checkpoint): no other session", [2, 3].includes(a.code) && sent().length === 1, `${a.code} ${sent().length} ${a.err.slice(-300)}`);
  }

  console.log("rejected in a project with no Won't Do status (COH-66)");
  {
    const r = cli(["ticket", "pull", "--epic", "COH-3", "--json"], { JIRA_REJECTED: "1" });
    const dup = (r.json?.tickets || []).find((t) => t.key === "COH-6");
    check("an issue Done but labelled cohorte-rejected is pulled as rejected", dup?.status === "rejected", JSON.stringify(dup));
  }

  console.log("an epic closed with its last ticket is pushed (COH-63)");
  {
    const { follow } = createRequire(import.meta.url)("../bin/tracker-mirror.js");
    const run = async (epicStatus) => {
      const store = { t: { id: "t", type: "feature", status: "done", parent: "e" }, e: { id: "e", type: "epic", status: epicStatus, parent: null } };
      const pushed = [];
      const eng = { dataDir: mkdtempSync(join(home, "mirror-")), flow: {
        provider: () => ({ capabilities: { remote: true }, push: async (t) => { pushed.push(`${t.id} ${t.status}`); return { key: null }; } }),
        project: (id) => ({ id }), tracker: () => ({ get: (id) => store[id] || null, update: () => null }) } };
      await follow(eng, { id: "p" }, "t", { startOf: () => 0, alive: () => false }, () => {}).stop();
      return pushed;
    };
    check("its last ticket done and the epic closed: both are pushed", JSON.stringify(await run("done")) === '["t done","e done"]', JSON.stringify(await run("done")));
    check("an epic still open is never pushed (each push is a session)", JSON.stringify(await run("backlog")) === '["t done"]');
    const { epicDue } = createRequire(import.meta.url)("../bin/tracker-mirror.js");
    const dir = mkdtempSync(join(home, "mirror-")); const eng2 = { dataDir: dir };
    const recorded = (status) => { mkdirSync(join(dir, "tracker-mirror", "p"), { recursive: true }); writeFileSync(join(dir, "tracker-mirror", "p", "e.json"), JSON.stringify({ status })); };
    check("COH-66: an epic never moved by the flow and open: not pushed", !epicDue(eng2, { id: "p" }, { id: "e", type: "epic", status: "backlog" }));
    recorded("done");
    check("COH-66: an epic the tracker shows done, reopened here: pushed", epicDue(eng2, { id: "p" }, { id: "e", type: "epic", status: "backlog" }));
    check("…and not again once the tracker shows it open", (recorded("backlog"), !epicDue(eng2, { id: "p" }, { id: "e", type: "epic", status: "backlog" })));
  }

  console.log("not connected");
  {
    const before = JSON.stringify(notes());
    const r = cli(["ticket", "pull", "--epic", "COH-3", "--json"], { JIRA_FAKE: "disconnected" });
    check("pull without the Atlassian MCP server → exit 1, a clear error", r.code === 1 && /Atlassian MCP server is not connected/.test(r.json?.error?.message || r.err), `${r.code} ${r.out} ${r.err}`);
    const c = cli(["ticket", "push", "billing", "--json"], { JIRA_FAKE: "disconnected" });
    check("push without it → exit 1, never a silent success", c.code === 1 && /not connected/.test(c.json?.error?.message || c.err), `${c.code} ${c.out} ${c.err}`);
    check("nothing changed locally", JSON.stringify(notes()) === before && before.length > 2, before);
  }

  console.log("misconfigured");
  {
    writeFileSync(profile, JSON.stringify({ name: "app", tickets: { provider: "jira", jira: {} } }));
    const r = cli(["ticket", "pull", "--json"]);
    check("provider jira with no project key → exit 1, says what to set", r.code === 1 && /tickets\.jira\.project/.test(r.json?.error?.message || r.err), r.err || r.out);
  }
} catch (e) {
  failures++;
  console.error(e);
} finally {
  try { rmSync(home, { recursive: true, force: true }); } catch { /* temp */ }
}

if (failures) { console.error(`\njira provider: ${failures} check(s) failed`); process.exit(1); }
console.log("\njira provider: all checks passed");
