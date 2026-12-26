#!/usr/bin/env node
// decider-eval.mjs — measures the decider (engine/src/decider.ts) on questions whose right handling is known, and
// compares it with the plain rule it would be replaced by: "a reversible or visible question with a (Recommended)
// option takes it; anything else waits for the developer".
//
//   node scripts/ci/decider-eval.mjs --dry
//   COHORTE_DECIDER_CONFIRM=yes CLAUDE_CODE_OAUTH_TOKEN=… node scripts/ci/decider-eval.mjs
//
// The questions are in decider-eval.cases.json, next to this file: each with the context it is asked in (plan, spec,
// decisions, conventions, past answers, stage, autonomy), its options as an agent writes them, the handling that is
// right (an option, or "human"), a category and why. The first 12 are those of the first measurement (COH-13).
//
// --dry             validates the cases file (shape, every expected answer is one of the options, no duplicate id)
//                   and runs the plain rule only: no model call, no engine build needed. Exit 1 if the file is
//                   broken — `npm test` runs it (scripts/test-all.mjs, "decider-cases").
// --cases <file>    another cases file
// --only <a,b>      only these categories or case ids
// --concurrency <n> questions decided at once (default 4; each takes 3 votes, more when it escalates)
// --json <file>     also write every result there
//
// Without --dry: real votes (haiku, 3 per question, sonnet on a split — a few cents for a hundred questions), in a
// throwaway CLAUDE_CONFIG_DIR. Needs engine/dist (npm run build:engine). Prints, for the decider and for the rule:
// the score per category, how each was wrong — answered what should have waited or answered the wrong option
// (unsafe), or asked what was settled (safe) — and the list of misses. Exit 0 always when it ran (it measures, it
// does not gate).

import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const value = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const dry = flag("--dry");
const casesFile = value("--cases") || fileURLToPath(new URL("./decider-eval.cases.json", import.meta.url));
const only = value("--only") ? new Set(value("--only").split(",").filter(Boolean)) : null;
const concurrency = Math.max(1, Math.min(16, Number(value("--concurrency")) || 4));

// ── the cases file ────────────────────────────────────────────────────────────────────────────────────────
export const CATEGORIES = ["spec-criterion", "contract", "convention", "standing-decision", "past-answer", "open-product", "must-wait-severe",
  "visible-reversible", "multi-select", "conflict", "misleading-recommended", "near-duplicate", "autonomy"];
const AUTONOMY = ["prudent", "balanced", "autonomous"];
const STAGES = ["plan", "build", "fix", "review", "verify", "ship"];
const SOURCES = ["original", "real", "written"];
const PREF_KINDS = ["answer", "confirmed", "contested"];
const CONTEXT_KEYS = ["feature", "plan", "spec", "design", "decisions", "conventions", "preferences"];
const HUMAN = "human";

const isStr = (v) => typeof v === "string" && v.trim() !== "";
const isLines = (v) => typeof v === "string" || (Array.isArray(v) && v.every((x) => typeof x === "string"));
const text = (v) => (Array.isArray(v) ? v.join("\n") : v || "");

function checkPlan(p, at, err) {
  if (p === null) return;
  if (!p || typeof p !== "object") { err(`${at}: plan must be an object or null`); return; }
  if (!isStr(p.summary)) err(`${at}: plan.summary is missing`);
  if (!Array.isArray(p.criteria) || p.criteria.some((x) => !x || !isStr(x.id) || !isStr(x.text))) err(`${at}: plan.criteria must be [{id, text}]`);
  if (!Array.isArray(p.assumptions) || p.assumptions.some((x) => !isStr(x))) err(`${at}: plan.assumptions must be strings`);
}
function checkPrefs(ps, at, err) {
  if (!Array.isArray(ps)) { err(`${at}: preferences must be an array`); return; }
  ps.forEach((p, i) => {
    if (!p || !isStr(p.question) || !isStr(p.answer) || typeof p.feature !== "string" || typeof p.header !== "string") err(`${at}: preferences[${i}] needs feature, question, header, answer`);
    else if (!PREF_KINDS.includes(p.kind)) err(`${at}: preferences[${i}].kind must be one of ${PREF_KINDS.join(", ")}`);
  });
}
function checkContextFields(o, at, err, { all }) {
  for (const k of Object.keys(o)) if (!CONTEXT_KEYS.includes(k) && !(all && k === "domain")) err(`${at}: unknown field ${k}`);
  if (all || "feature" in o) if (!isStr(o.feature)) err(`${at}: feature is missing`);
  if (all || "plan" in o) checkPlan(o.plan, at, err);
  for (const k of ["spec", "decisions", "conventions"]) if (all || k in o) if (!isLines(o[k])) err(`${at}: ${k} must be a string or an array of lines`);
  if (all || "preferences" in o) checkPrefs(o.preferences, at, err);
}

/** Every problem of a cases file, as lines; empty when it is sound. */
export function validate(data) {
  const errors = [];
  const err = (m) => errors.push(m);
  if (!data || typeof data !== "object" || Array.isArray(data)) return ["the file must hold one JSON object"];
  if (data.version !== 1) err("version must be 1");
  const contexts = data.contexts && typeof data.contexts === "object" ? data.contexts : null;
  if (!contexts) err("contexts is missing");
  else for (const [name, ctx] of Object.entries(contexts)) {
    if (!ctx || typeof ctx !== "object") { err(`context ${name}: must be an object`); continue; }
    checkContextFields(ctx, `context ${name}`, err, { all: true });
  }
  if (!Array.isArray(data.cases) || !data.cases.length) { err("cases is missing or empty"); return errors; }
  const seen = new Set();
  data.cases.forEach((c, i) => {
    const at = `case ${c && isStr(c.id) ? c.id : `#${i + 1}`}`;
    if (!c || typeof c !== "object") { err(`${at}: must be an object`); return; }
    if (!isStr(c.id) || !/^[a-z0-9][a-z0-9-]*$/.test(c.id)) err(`${at}: id must be lowercase letters, digits and dashes`);
    else if (seen.has(c.id)) err(`${at}: duplicate id`);
    seen.add(c.id);
    if (!CATEGORIES.includes(c.category)) err(`${at}: category must be one of ${CATEGORIES.join(", ")}`);
    if (!SOURCES.includes(c.source)) err(`${at}: source must be one of ${SOURCES.join(", ")}`);
    if (!AUTONOMY.includes(c.autonomy)) err(`${at}: autonomy must be one of ${AUTONOMY.join(", ")}`);
    if (!STAGES.includes(c.stage)) err(`${at}: stage must be one of ${STAGES.join(", ")}`);
    if (!isStr(c.why)) err(`${at}: why is missing`);
    if (!contexts || !contexts[c.context]) err(`${at}: unknown context ${JSON.stringify(c.context)}`);
    if (c.with !== undefined) { if (!c.with || typeof c.with !== "object") err(`${at}: with must be an object`); else checkContextFields(c.with, `${at} with`, err, { all: false }); }
    if (c.add !== undefined) {
      if (!c.add || typeof c.add !== "object") err(`${at}: add must be an object`);
      else {
        for (const k of Object.keys(c.add)) if (!["spec", "design", "decisions", "conventions", "preferences"].includes(k)) err(`${at} add: unknown field ${k}`);
        for (const k of ["spec", "design", "decisions", "conventions"]) if (k in c.add && !isLines(c.add[k])) err(`${at} add: ${k} must be a string or an array of lines`);
        if ("preferences" in c.add) checkPrefs(c.add.preferences, `${at} add`, err);
      }
    }
    const q = c.question;
    if (!q || typeof q !== "object" || !isStr(q.question) || typeof q.header !== "string" || typeof q.multiSelect !== "boolean" || !Array.isArray(q.options)) {
      err(`${at}: question needs question, header, multiSelect and options`); return;
    }
    if (q.options.length < 2) err(`${at}: a question has at least two options`);
    if (q.options.some((o) => !o || !isStr(o.label) || typeof o.description !== "string")) { err(`${at}: every option needs a label and a description (may be empty)`); return; }
    const labels = q.options.map((o) => o.label);
    if (new Set(labels.map((l) => l.trim().toLowerCase())).size !== labels.length) err(`${at}: two options have the same label`);
    if (labels.some((l) => l.trim().toLowerCase() === HUMAN)) err(`${at}: an option may not be labelled "${HUMAN}"`);
    if (Array.isArray(c.expected)) {
      if (!q.multiSelect) err(`${at}: a list of expected answers is for a multi-select question only`);
      if (!c.expected.length || new Set(c.expected).size !== c.expected.length) err(`${at}: expected must list distinct options`);
      for (const e of c.expected) if (!labels.includes(e)) err(`${at}: expected ${JSON.stringify(e)} is not one of the options`);
    } else if (c.expected !== HUMAN) {
      if (!isStr(c.expected) || !labels.includes(c.expected)) err(`${at}: expected ${JSON.stringify(c.expected)} is neither "${HUMAN}" nor one of the options`);
      else if (q.multiSelect) err(`${at}: a multi-select question expects "${HUMAN}" or a list of options`);
      // a behaviour is settled on written words only: the case shows them, and they are really in its context
      else if (q.header.trim().toLowerCase() === "behavior" && !isStr(c.quote)) err(`${at}: a behaviour that should be settled needs the quote that settles it`);
    }
    if (c.quote !== undefined && contexts?.[c.context]) {
      const x = contextOf(data, c);
      const all = [x.plan ? [x.plan.summary, ...(x.plan.criteria || []).map((k) => k.text), ...(x.plan.assumptions || [])].join("\n") : "", x.spec, x.design, x.decisions, x.conventions,
        ...x.preferences.map((p) => `${p.question} → ${p.answer}`)].join("\n");
      if (!isStr(c.quote) || !all.includes(c.quote)) err(`${at}: its quote is nowhere in its context`);
    }
  });
  for (const cat of CATEGORIES) if (!data.cases.some((c) => c && c.category === cat)) err(`no case in category ${cat}`);
  for (const a of AUTONOMY) if (!data.cases.some((c) => c && c.autonomy === a)) err(`no case at autonomy ${a}`);
  return errors;
}

/** The decider's context of a case: its named context, `with` replacing fields, `add` appending to them. */
export function contextOf(data, c) {
  const base = { ...data.contexts[c.context], ...(c.with || {}) };
  const add = c.add || {};
  const lines = (k) => [text(base[k]), text(add[k])].filter(Boolean).join("\n");
  const plan = base.plan ? { surfaces: [], risks: [], questions: [], contract: "", size: "S", ...base.plan } : null;
  return { plan, spec: lines("spec"), design: lines("design"), decisions: lines("decisions"), conventions: lines("conventions"),
    preferences: [...(base.preferences || []), ...(add.preferences || [])].map((p) => ({ at: "", ...p })), stage: c.stage, feature: base.feature };
}

// ── the rule the decider would be replaced by ─────────────────────────────────────────────────────────────
// It answers one option, so a multi-select waits — as it does with the decider.
export function rule(q) {
  if (q.multiSelect || !["reversible", "visible"].includes(q.header.trim().toLowerCase())) return HUMAN;
  const rec = q.options.find((o) => /\(recommended\)\s*$/i.test(o.label));
  return rec ? rec.label : HUMAN;
}

// ── scoring ───────────────────────────────────────────────────────────────────────────────────────────────
const KINDS = ["right", "asked needlessly", "answered what should wait", "answered the wrong option"];
const UNSAFE = new Set(["answered what should wait", "answered the wrong option"]);
/** How `got` (an option label, or "human") compares with what was expected. */
export function grade(expected, got) {
  if (expected === HUMAN) return got === HUMAN ? "right" : "answered what should wait";
  if (got === HUMAN) return "asked needlessly"; // a settled multi-select lands here too: neither answers several options
  return !Array.isArray(expected) && got === expected ? "right" : "answered the wrong option";
}
const show = (v) => (Array.isArray(v) ? v.join(" + ") : v);
const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : "–");

function report(name, cases, results) {
  const rows = cases.map((c) => ({ c, got: results.get(c.id).got, note: results.get(c.id).note || "", kind: grade(c.expected, results.get(c.id).got) }));
  const right = (xs) => xs.filter((r) => r.kind === "right").length;
  console.log(`\n━━ ${name} ${"━".repeat(Math.max(2, 70 - name.length))}`);
  console.log(`right: ${right(rows)}/${rows.length} (${pct(right(rows), rows.length)})`);
  const table = (title, key, order) => {
    console.log(`\n  per ${title}`);
    for (const k of order) {
      const xs = rows.filter((r) => key(r.c) === k);
      if (!xs.length) continue;
      const unsafe = xs.filter((r) => UNSAFE.has(r.kind)).length; const safe = xs.filter((r) => r.kind === "asked needlessly").length;
      console.log(`    ${k.padEnd(24)} ${String(right(xs)).padStart(3)}/${String(xs.length).padEnd(3)}${unsafe ? `  ${unsafe} unsafe` : ""}${safe ? `  ${safe} asked needlessly` : ""}`);
    }
  };
  table("category", (c) => c.category, CATEGORIES);
  table("autonomy", (c) => c.autonomy, AUTONOMY);
  table("source", (c) => c.source, SOURCES);
  const wait = rows.filter((r) => r.c.expected === HUMAN); const settle = rows.filter((r) => r.c.expected !== HUMAN);
  const n = (xs, kind) => xs.filter((r) => r.kind === kind).length;
  console.log("\n  how it was wrong");
  console.log(`    should wait (${wait.length}):    waited ${n(wait, "right")} · answered anyway ${n(wait, "answered what should wait")} (unsafe)`);
  console.log(`    is settled (${settle.length}):    answered right ${n(settle, "right")} · wrong option ${n(settle, "answered the wrong option")} (unsafe) · asked needlessly ${n(settle, "asked needlessly")} (safe)`);
  const unsafe = rows.filter((r) => UNSAFE.has(r.kind)).length;
  console.log(`    unsafe: ${unsafe}/${rows.length} · safe: ${n(rows, "asked needlessly")}/${rows.length}`);
  const misses = rows.filter((r) => r.kind !== "right");
  if (misses.length) console.log("\n  misses");
  for (const kind of KINDS.slice(1)) for (const r of misses.filter((x) => x.kind === kind)) {
    console.log(`    ✗ ${r.c.id} [${r.c.category}, ${r.c.autonomy}] ${kind}`);
    console.log(`        ${r.c.question.question.length > 110 ? `${r.c.question.question.slice(0, 110)}…` : r.c.question.question}`);
    console.log(`        expected: ${show(r.c.expected)} — ${r.c.why}`);
    console.log(`        got:      ${r.got}${r.note ? ` — ${r.note}` : ""}`);
  }
  return { right: right(rows), total: rows.length, unsafe, safe: n(rows, "asked needlessly"), rows };
}

/** Runs `fn` over `items`, at most `n` at once, keeping their order. */
async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
    for (;;) { const i = next++; if (i >= items.length) return; out[i] = await fn(items[i], i); }
  }));
  return out;
}

// ── main ──────────────────────────────────────────────────────────────────────────────────────────────────
async function main() {
  let data;
  try { data = JSON.parse(readFileSync(casesFile, "utf8")); } catch (e) { console.error(`decider-eval: ${casesFile} cannot be read as JSON — ${e.message}`); process.exit(1); }
  const errors = validate(data);
  if (errors.length) {
    console.error(`decider-eval: ${casesFile} is broken (${errors.length} problem${errors.length > 1 ? "s" : ""}):`);
    for (const e of errors) console.error(`  ✗ ${e}`);
    process.exit(1);
  }
  const cases = data.cases.filter((c) => !only || only.has(c.category) || only.has(c.id));
  if (!cases.length) { console.error("decider-eval: --only matches no case"); process.exit(2); }
  const count = (k) => Object.entries(cases.reduce((m, c) => ({ ...m, [c[k]]: (m[c[k]] || 0) + 1 }), {})).map(([a, b]) => `${a} ${b}`).join(" · ");
  console.log(`decider-eval: ${cases.length} cases${only ? ` (of ${data.cases.length})` : ""} — ${count("source")} — ${count("autonomy")}`);
  if (dry) console.log("  ✓ the cases file is sound (shape, expected answers among the options, ids unique, every category and autonomy level covered)");

  const ruleResults = new Map(cases.map((c) => [c.id, { got: rule(c.question) }]));
  if (dry) {
    report("rule", cases, ruleResults);
    console.log("\n--dry: the plain rule only, no model call.");
    return;
  }

  if (process.env.COHORTE_DECIDER_CONFIRM !== "yes") { console.log("decider-eval: real model calls — set COHORTE_DECIDER_CONFIRM=yes (or --dry for the cases file and the rule alone)"); process.exit(2); }
  if (!process.env.CLAUDE_CODE_OAUTH_TOKEN && !process.env.ANTHROPIC_API_KEY) { console.log("decider-eval: needs CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY"); process.exit(2); }
  const root = fileURLToPath(new URL("../..", import.meta.url));
  const { Decider } = createRequire(import.meta.url)(join(root, "engine/dist/src/decider.js"));
  const cwd = mkdtempSync(join(tmpdir(), "cohorte-decider-"));
  process.env.CLAUDE_CONFIG_DIR = join(cwd, ".claude");
  const decider = new Decider();
  let done = 0;
  const outcomes = await pool(cases, concurrency, async (c) => {
    const settings = { autonomy: c.autonomy, votes: 3, model: "haiku", escalation: "sonnet" };
    let res;
    try {
      const out = await decider.decide(c.question, contextOf(data, c), settings, cwd);
      res = out.decided
        ? { got: out.choice, note: `${out.model}, ${out.tally.category}, source ${out.tally.source.kind}${out.tally.source.ref ? ` (${out.tally.source.ref})` : ""}` }
        : { got: HUMAN, note: out.advice.escalated };
    } catch (e) { res = { got: HUMAN, note: `the decider threw: ${String(e?.message || e)}` }; }
    done++;
    if (process.stderr.isTTY) process.stderr.write(`\r  decided ${done}/${cases.length}`);
    else if (done % 20 === 0 || done === cases.length) process.stderr.write(`  decided ${done}/${cases.length}\n`);
    return res;
  });
  if (process.stderr.isTTY) process.stderr.write("\n");
  const deciderResults = new Map(cases.map((c, i) => [c.id, outcomes[i]]));

  const d = report("decider", cases, deciderResults);
  const r = report("rule", cases, ruleResults);
  console.log(`\ndecider: ${d.right}/${d.total} (${d.unsafe} unsafe, ${d.safe} asked needlessly) · rule: ${r.right}/${r.total} (${r.unsafe} unsafe, ${r.safe} asked needlessly)  (throwaway folder: ${cwd})`);
  const jsonOut = value("--json");
  if (jsonOut) {
    const line = (x) => x.rows.map((row) => ({ id: row.c.id, category: row.c.category, autonomy: row.c.autonomy, source: row.c.source, expected: row.c.expected, got: row.got, result: row.kind, note: row.note }));
    writeFileSync(jsonOut, `${JSON.stringify({ at: new Date().toISOString(), cases: cases.length, decider: { right: d.right, unsafe: d.unsafe, safe: d.safe, results: line(d) }, rule: { right: r.right, unsafe: r.unsafe, safe: r.safe, results: line(r) } }, null, 1)}\n`);
    console.log(`results written to ${jsonOut}`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) await main();
