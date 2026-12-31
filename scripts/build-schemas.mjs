#!/usr/bin/env node
// Writes schemas/<name>.json — the JSON Schema of each versioned `--json` output (lib/schemas.js names them and
// their majors; docs/reference/json.md describes them). One source here so the shared shapes (a ticket, a feature,
// where the flow rests) are written once. validate-core checks the files on disk are what this writes, and
// scripts/test-json.mjs checks every real output against them.
//
//   node scripts/build-schemas.mjs          # write
//   node scripts/build-schemas.mjs --check  # exit 1 if a file differs (validate-core runs this)
//
// The schemas use a small subset of JSON Schema 2020-12 — type, properties, required, items, enum, const, minimum,
// maximum, anyOf, $ref to #/$defs — so any validator reads them, and the suite's own (scripts/test-json.mjs) is fifty lines.
// Objects are open (no additionalProperties: false): within a major, fields are only ever added.

import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join } from "node:path";

const root = fileURLToPath(new URL("..", import.meta.url));
const { MAJOR, id } = createRequire(import.meta.url)("../lib/schemas.js");
const BASE = "https://github.com/plica-app/cohorte/blob/main/schemas/";

const str = { type: "string" };
const strOrNull = { type: ["string", "null"] };
const int = { type: "integer" };
const num = { type: "number" };
const bool = { type: "boolean" };
const arr = (items) => ({ type: "array", items });
const obj = (properties, required = Object.keys(properties)) => ({ type: "object", properties, required });
const nullable = (s) => (s.$ref ? { anyOf: [s, { type: "null" }] } : { ...s, type: [].concat(s.type, "null") });
const ref = (n) => ({ $ref: `#/$defs/${n}` });

const TICKET_STATUS = ["discussion", "validate", "backlog", "framing", "building", "checkpoint", "pr", "done", "rejected"];
const PHASES = ["provisioning", "framing", "cp1", "freezing", "autopilot", "cp2", "cp3", "shipping", "pr", "merging", "closing", "done", "abandoned", "failed"];
const RUN_STATUS = ["running", "done", "failed", "stopped"];
/** cohorte run: the run as a whole, and each of its tickets. */
const CP_CAUSE = ["paused", "cancelled", "interrupted", "security", "not-converging", "environment", "not-ready", "conflict", "out-of-reach", "pr-checks"];
const numOrNull = { type: ["number", "null"] };
const RUN_STATE = ["running", "waiting", "done", "stopped"];
/** Who drives a run: a live orchestrator, or why none (flow-run.js orchestratorState). */
const RUN_ORCHESTRATOR = ["running", "done", "cancelled", "interrupted", "rested", "gone"];
const RUN_TICKET_STATE = ["waiting", "ready", "running", "you", "shipped", "done", "abandoned", "failed"];

const ticketProps = {
  id: str, title: str, type: { enum: ["epic", "feature", "bug", "tech"] }, status: { enum: TICKET_STATUS },
  requester: str, priority: { enum: ["high", "medium", "low"] }, size: { enum: ["S", "M", "L", "?"] },
  created: str, updated: str, parent: strOrNull, pr: strOrNull,
  need: str, value: str, criteria: arr(str), outOfScope: arr(str), dependsOn: arr(str), key: strOrNull,
};
/** A ticket as `cohorte watch` sends it: what a list draws of it. */
const watchTicket = obj(Object.fromEntries(["id", "title", "type", "status", "key", "parent", "priority", "dependsOn"].map((k) => [k, ticketProps[k]])), ["id", "status"]);
/** engine/shared/decide.ts: what the screen draws of a ticket that waits, as it is. */
const FINDING = obj({ severity: str, where: str, problem: str });
const DEFS = {
  detail: obj({
    says: str, findings: arr(FINDING), deferred: arr(FINDING),
    stages: arr(obj({ stage: str, status: { enum: RUN_STATUS }, costUsd: numOrNull, verdict: strOrNull, note: str, startedAt: str, endedAt: strOrNull })),
    questions: arr(obj({ runId: str, requestId: str, stage: str, kept: bool, answer: { enum: ["here", "terminal", "lead", "run"] }, advice: str,
      questions: arr(obj({ question: str, header: str, multiSelect: bool, options: arr(obj({ label: str, description: str }, ["label"])) }, ["question"])) }, ["runId", "requestId", "stage", "kept", "answer", "questions"])),
    decide: nullable(obj({ kind: { enum: ["reservations", "out-of-reach", "stopped", "ready", "held"] },
      points: arr(obj({ kind: str, where: str, what: str, needs: str })), items: arr(obj({ item: str, why: str, needs: str })),
      criteria: obj({ total: int, open: int, more: int }), unproven: arr(obj({ text: str, why: str, deferred: bool })), proven: obj({ n: int, ids: arr(str), by: arr(str) }),
      findings: nullable(obj({ counts: arr(obj({ severity: str, n: int })), first: str })),
      decided: obj({ choices: arr(obj({ question: str, chosen: str, why: str })), steps: int }), time: nullable(obj({ workMs: num, waitedMs: num })), unread: str },
    ["kind", "points", "items", "criteria", "unproven", "proven", "findings", "decided", "time"])),
    pr: nullable(obj({ number: int, url: str, state: str, checks: strOrNull, noChecks: bool }, ["number", "url", "state"])),
    red: nullable(obj({ pr: int, failed: arr(obj({ name: str, tookMs: numOrNull, errors: arr(str), why: str })), other: arr(obj({ name: str, conclusion: str })), passed: { type: ["integer", "null"] },
      next: { enum: ["start", "ask", "off", "other", "gone", "unpushed", "late", "elsewhere"] }, cap: int, rounds: int, note: str })),
    changes: nullable(obj({ base: str, files: int, more: int, error: str,
      groups: arr(obj({ name: str, plus: int, minus: int, files: arr(obj({ path: str, status: { enum: ["A", "M", "D"] }, plus: int, minus: int, binary: bool, untracked: bool, uncounted: bool, loose: bool }, ["path", "status", "plus", "minus", "binary", "untracked"])) })) })),
  }),
  talk: obj({ runId: str, need: str, at: str, state: { enum: ["writing", "asks", "waits", "filed", "failed", "lost"] }, since: str,
    questions: arr(obj({ requestId: str, at: str, questions: arr(obj({ question: str, header: str, multiSelect: bool, options: arr(obj({ label: str, description: str }, ["label"])) }, ["question"])) })),
    message: strOrNull, error: strOrNull, tickets: arr(str), costUsd: num }),
  ticket: obj(ticketProps, ["id", "title", "type", "status", "created", "updated"]),
  feature: obj({
    id: str, projectId: str, ticketId: str, title: str, worktree: strOrNull, branch: strOrNull,
    phase: { enum: PHASES },
    checkpoint: nullable(obj({ kind: { enum: ["cp1", "cp2", "cp3"] }, reason: str, openedAt: str, answerAt: { enum: ["terminal"] }, cause: { enum: CP_CAUSE } }, ["kind", "reason", "openedAt"])),
    stages: arr(obj({ stage: str, runId: str, model: str, status: { enum: RUN_STATUS }, costUsd: { type: ["number", "null"] }, startedAt: str, endedAt: strOrNull },
      ["stage", "runId", "model", "status", "startedAt"])),
    rounds: int, decisions: arr({ type: "object" }), corrections: arr({ type: "object" }),
    pr: nullable(obj({ number: int, url: str, state: str }, ["number", "url"])),
    error: strOrNull, warning: strOrNull, createdAt: str, updatedAt: str, costUsd: num,
    driver: nullable(obj({ pid: int, by: { enum: ["ui", "cli"] }, at: str }, ["pid", "by"])),
    questions: arr(obj({ runId: str, requestId: str, stage: str, at: str, questions: arr({ type: "object" }), answers: { type: ["object", "null"] } }, ["requestId", "stage", "questions"])),
  }, ["id", "projectId", "ticketId", "title", "phase", "checkpoint", "stages", "decisions", "createdAt", "updatedAt"]),
  rest: obj({ code: { type: "integer", minimum: 0, maximum: 5 }, waiting: str, reason: str, answerAt: { enum: ["terminal"] },
    /** only when `waiting` is `lead`: what the lead last said, at most 8,000 characters (the end of a longer one, after `…`) */
    message: str }, ["code", "waiting"]),
  tracker: obj({ kind: { enum: ["obsidian", "local"] }, dir: str, board: strOrNull, reason: str }, ["kind", "dir"]),
  /** COH-38: how autonomous a ticket's run was — `cohorte run --status`. */
  autonomy: obj({
    decisions: obj({ total: int, cp0: int, cp1: int, cp2: int, cp3: int, merge: int, questions: int, leadReplies: int }),
    permissions: obj({ asked: int, granted: int, denied: int }),
    rounds: obj({ build: int, buildFailed: int, escalations: int, fix: int, review: int, blocks: int }),
    cost: obj({ totalUsd: num, byStage: { type: "object" }, topModel: strOrNull }),
    duration: obj({ totalMs: num, waitingOnHumanMs: num }),
  }),
};

const tag = (name) => ({ const: id(name) });
const SCHEMAS = {
  specs: {
    title: "cohorte specs --json — the spec board",
    ...obj({ schema: tag("specs"), project: str,
      specs: arr(obj({ id: str, title: str, status: str, branch: str, file: str, tone: { enum: ["neutral", "busy", "ok", "error", "warn"] } }, ["id", "title", "status", "branch", "file"])) }),
  },
  doctor: {
    title: "cohorte doctor --json — the /cohorte-check checks",
    ...obj({ schema: tag("doctor"), project: str, runtimes: arr({ type: "object" }), versions: { type: "object" },
      profile: { type: ["object", "null"] }, specs: arr({ type: "object" }),
      checks: arr(obj({ id: str, label: str, status: { enum: ["ok", "warn", "bad", "skip"] }, detail: str, fix: str }, ["id", "label", "status", "detail"])),
      summary: obj({ ok: int, warn: int, bad: int, skip: int }) }),
  },
  metrics: {
    title: "cohorte metrics --json — cost and runtime per command, from Claude Code's transcripts",
    ...obj({ schema: tag("metrics"), generatedAt: str, projectRoot: str, checkouts: arr(str), pricesUpdated: str,
      totals: { type: "object" }, commands: arr({ type: "object" }), runs: arr({ type: "object" }) },
    ["schema", "generatedAt", "projectRoot", "checkouts", "totals", "commands"]),
  },
  "ticket-list": {
    title: "cohorte ticket list --json — the project's tickets, each with its feature, and the specs that can be adopted",
    ...obj({ schema: tag("ticket-list"), project: str, tracker: ref("tracker"), provider: str, jira: obj({ project: strOrNull, site: strOrNull }),
      tickets: arr({ ...DEFS.ticket, properties: { ...DEFS.ticket.properties, feature: nullable(ref("feature")) } }),
      adoptable: arr(obj({ id: str, title: str, status: strOrNull, worktree: strOrNull, branch: strOrNull, ticket: bool })),
      talks: arr(ref("talk")) }, ["schema", "project", "tracker", "provider", "tickets", "adoptable"]),
  },
  "ticket-show": {
    title: "cohorte ticket show <id> --json — a ticket and its feature",
    ...obj({ schema: tag("ticket-show"), ticket: ref("ticket"), feature: nullable(ref("feature")) }),
  },
  "ticket-detail": {
    title: "cohorte ticket show <id> --detail --json — what there is to decide, to answer, to repair and to read of a ticket",
    ...obj({ schema: tag("ticket-detail"), ticket: ref("ticket"), feature: nullable(ref("feature")), detail: nullable(ref("detail")) }),
  },
  "ticket-log": {
    title: "cohorte ticket log <id> --json — what its stage says, now or last (--follow: one document a line, at each change)",
    ...obj({ schema: tag("ticket-log"), ticket: str, run: nullable(obj({ id: str, stage: strOrNull, running: bool })),
      lines: arr(obj({ kind: { enum: ["text", "tool", "info", "error", "you"] }, text: str })) }),
  },
  "ticket-diff": {
    title: "cohorte ticket diff <id> <file> --json — what the ticket changed in one file",
    ...obj({ schema: tag("ticket-diff"), path: str, state: str, note: str,
      lines: arr(obj({ hunk: str, note: str, s: { enum: ["+", "-", " "] }, o: { type: ["integer", "null"] }, n: { type: ["integer", "null"] }, t: str }, [])) }),
  },
  "ticket-answer": {
    title: "cohorte ticket answer <id> --json — a stage's question answered",
    ...obj({ schema: tag("ticket-answer"), answered: str, state: { enum: ["sent", "kept"] }, feature: nullable(ref("feature")) }),
  },
  ticket: {
    title: "cohorte ticket create|move --json — the ticket as it is now",
    ...obj({ schema: tag("ticket"), ticket: ref("ticket") }),
  },
  talk: {
    title: "cohorte ticket ask --json — a conversation with the product owner after its turn: what it asks, the tickets it filed",
    ...obj({ schema: tag("talk"),
      talk: nullable(obj({ runId: str, projectId: str, need: str, at: str, dropped: bool,
        questions: arr(obj({ requestId: str, at: str, questions: arr(obj({ question: str }, ["question"])) })) })),
      tickets: arr(ref("ticket")) }),
  },
  "flow-step": {
    title: "take | lead | checkpoint | autopilot | merge | adopt --json (and autopilot --follow) — where the flow rests",
    ...obj({ schema: tag("flow-step"), rest: ref("rest"), next: strOrNull, ticket: nullable(ref("ticket")), feature: nullable(ref("feature")) },
      ["schema", "rest", "next", "feature"]),
  },
  "autopilot-status": {
    title: "cohorte autopilot <id> --status --json — where a feature stands and what it waits for",
    ...obj({ schema: tag("autopilot-status"), ticket: ref("ticket"), feature: nullable(ref("feature")),
      waiting: arr(obj({ run: str, stage: str, requestId: str, kind: { enum: ["question", "permission"] }, what: str, questions: { type: ["array", "null"] } }, ["run", "requestId", "kind", "what"])),
      denied: arr(obj({ at: str, command: str, stage: str }, ["at", "command"])),
      drive: nullable(obj({ pid: int, log: str, running: bool, tail: arr(str) }, ["pid", "log", "running"])),
      rest: ref("rest"),
      control: nullable(obj({ action: { enum: ["pause", "cancel"] }, at: str, by: { enum: ["ui", "cli"] } })) },
    ["schema", "ticket", "feature", "waiting", "drive", "rest"]),
  },
  "autopilot-control": {
    title: "cohorte autopilot <id> --pause|--cancel|--resume --json — the request filed, applied, or withdrawn",
    ...obj({ schema: tag("autopilot-control"), action: { enum: ["pause", "cancel", "resume"] }, state: { enum: ["requested", "applied", "withdrawn"] },
      feature: nullable(ref("feature")), rest: ref("rest") }),
  },
  "watch-event": {
    title: "cohorte watch --json — one NDJSON line per change (the first line, type hello, is the whole state)",
    ...obj({ schema: tag("watch-event"), type: { enum: ["hello", "feature", "checkpoint", "stage", "ticket", "waiting", "run", "talk", "error"] }, at: str,
      project: obj({ id: str, root: str }),
      projects: arr(obj({ id: str, root: str })), features: arr({ type: "object" }), tickets: arr(watchTicket), waiting: arr({ type: "object" }), interval: int,
      feature: { type: ["object", "string"] }, previous: { type: ["object", "string", "null"] },
      state: { enum: ["opened", "closed", "added", "resolved"] },
      checkpoint: obj({ kind: { enum: ["cp1", "cp2", "cp3"] }, reason: str, openedAt: str }),
      stage: str, runId: str, model: str, status: str,
      ticket: watchTicket,
      item: obj({ kind: str, ref: str, title: str, detail: str, at: str }, ["kind", "ref"]),
      runs: arr({ type: "object" }), talks: arr({ type: "object" }),
      talk: obj({ runId: str, need: str, state: { enum: ["writing", "asks", "waits", "filed", "failed", "lost", "dropped"] }, since: str }),
      run: obj({ key: str, epic: { type: ["object", "null"] }, state: { enum: RUN_STATE }, running: bool, orchestrator: { enum: RUN_ORCHESTRATOR }, parallel: { type: "integer", minimum: 1 }, order: arr(str),
        tickets: arr(obj({ id: str, state: { type: ["string", "null"] }, phase: { type: ["string", "null"] } }, ["id"])) }, ["key", "state", "tickets"]),
      message: str }, ["schema", "type", "at"]),
  },
  detached: {
    title: "<verb> --detach --json — the background drive started (or the verb ended at once)",
    ...obj({ schema: tag("detached"), detached: nullable(obj({ pid: int, log: str })), exitCode: int, log: str, feature: nullable(ref("feature")), talk: strOrNull, next: str },
      ["schema", "detached", "feature"]),
  },
  "take-over": {
    title: "cohorte take-over <id> --json — the lease cleared",
    ...obj({ schema: tag("take-over"), feature: ref("feature"), was: { type: ["object", "null"] } }),
  },
  run: {
    title: "cohorte run <epic|ticket…> --json (and --status, --pause|--cancel|--resume) — the orchestrator's plan and progress",
    ...obj({ schema: tag("run"),
      run: obj({ key: str, project: obj({ id: str, root: str }), epic: nullable(obj({ id: str, title: str })), order: arr(str),
        parallel: { type: "integer", minimum: 1 }, startedAt: str, updatedAt: str, pid: { type: ["integer", "null"] }, running: bool, paused: bool,
        state: { enum: RUN_STATE }, counts: { type: "object" },
        tickets: arr(obj({ id: str, title: str, dependsOn: arr(str), state: { enum: RUN_TICKET_STATE }, status: { enum: [...TICKET_STATUS, null] },
          phase: { enum: [...PHASES, null] }, checkpoint: nullable(obj({ kind: { enum: ["cp1", "cp2", "cp3"] }, reason: str, answerAt: { enum: ["terminal"] }, cause: { enum: CP_CAUSE } }, ["kind", "reason"])),
          pr: strOrNull, worktree: strOrNull, drive: nullable(obj({ pid: int, running: bool, log: str }, ["pid", "running"])),
          startedAt: strOrNull, startedTick: { type: ["integer", "null"] }, waitingOn: arr(str), error: strOrNull, autonomy: ref("autonomy") },
        ["id", "title", "dependsOn", "state", "status", "phase", "checkpoint", "waitingOn"])),
        waiting: arr(obj({ kind: str, ticket: str, reason: str, answerAt: { enum: ["terminal"] } }, ["kind", "ticket", "reason"])),
        events: arr(obj({ at: str, ticket: strOrNull, what: str })),
        tracker: obj({ remote: bool, pushed: { type: "object" }, error: str }, ["remote"]),
        autonomy: obj({ tickets: int, closed: int,
          totals: obj({ decisions: int, permissions: int, costUsd: num, durationMs: num, waitingOnHumanMs: num }),
          average: obj({ decisions: numOrNull, permissions: numOrNull, costUsd: numOrNull, durationMs: numOrNull }),
          target: obj({ decisions: int, permissions: int }) }),
        orchestrator: obj({ state: { enum: RUN_ORCHESTRATOR }, left: { type: "integer", minimum: 0 }, restart: strOrNull, auto: bool }) },
      ["key", "project", "epic", "order", "parallel", "state", "tickets", "waiting", "events", "tracker"]),
      exit: { type: "integer", minimum: 0, maximum: 130 }, detached: nullable(obj({ pid: int, log: str })),
      action: { enum: ["pause", "cancel", "resume"] }, applied: arr(obj({ ticket: str, state: str })) },
    ["schema", "run"]),
  },
  "ship-check": {
    title: "node <core>/pipeline/scripts/ship-check.cjs <id> --json — every /cohorte-ship condition, checked from the files",
    ...obj({ schema: tag("ship-check"), id: str, ok: bool, exit: { type: "integer", minimum: 0, maximum: 3 }, branch: strOrNull,
      checks: arr(obj({ name: str, status: { enum: ["pass", "fail", "confirm", "skip"] }, detail: str }, ["name", "status"])),
      missing: arr(str), stamp: { type: ["object", "null"] } }, ["schema", "id", "ok", "exit", "checks", "missing"]),
  },
  error: {
    title: "any flow verb's failure under --json (stdout; the message is on stderr too)",
    ...obj({ schema: tag("error"), error: obj({ kind: { enum: ["usage", "person", "elsewhere", "error"] }, message: str }), exit: { type: "integer", minimum: 1, maximum: 5 } }),
  },
};

for (const n of Object.keys(MAJOR)) if (!SCHEMAS[n]) { console.error(`build-schemas: lib/schemas.js names ${n}, which has no schema here`); process.exit(1); }
for (const n of Object.keys(SCHEMAS)) if (!(n in MAJOR)) { console.error(`build-schemas: ${n} is not in lib/schemas.js`); process.exit(1); }

const render = (name) => {
  const s = SCHEMAS[name];
  const used = JSON.stringify(s);
  const defs = Object.fromEntries(Object.entries(DEFS).filter(([k]) => used.includes(`#/$defs/${k}`)));
  // a def used only inside another def (feature inside ticket-list's tickets) is reached through DEFS too
  for (const [k, v] of Object.entries(DEFS)) if (Object.values(defs).some((d) => JSON.stringify(d).includes(`#/$defs/${k}`))) defs[k] = v;
  const { title, ...body } = s;
  return JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", $id: `${BASE}${name}.json`, title, ...body, ...(Object.keys(defs).length ? { $defs: defs } : {}) }, null, 2) + "\n";
};

const check = process.argv.includes("--check");
const dir = join(root, "schemas");
if (!check) mkdirSync(dir, { recursive: true });
let stale = 0;
for (const name of Object.keys(SCHEMAS)) {
  const f = join(dir, `${name}.json`);
  const text = render(name);
  if (check) { if (!existsSync(f) || readFileSync(f, "utf8") !== text) { console.error(`schemas/${name}.json is not what scripts/build-schemas.mjs writes — run it`); stale++; } }
  else writeFileSync(f, text);
}
if (check && stale) process.exit(1);
if (!check) console.log(`schemas/: ${Object.keys(SCHEMAS).length} files`);
