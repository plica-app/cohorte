#!/usr/bin/env node
// Behavioural tests for scripts/journal-count.cjs — the counting half of /cohorte-learn, the Node port of
// journal-count.sh. The cases of test-journal-count.mjs one for one, pointed at the port; then what the port fixes
// and what Windows changes (CRLF, a BOM, a path with spaces and accents); then the two side by side while the .sh
// still exists.
//
// At the switch-over this file replaces test-journal-count.mjs (and takes its name and its SUITE entry).
//
//   node scripts/test-journal-count-node.mjs

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const SCRIPT = join(root, "scripts", "journal-count.cjs");
const SH = join(root, "scripts", "journal-count.sh");
const require = createRequire(import.meta.url);

let failures = 0;
const check = (name, cond, detail = "") => {
  if (cond) console.log(`  ✓ ${name}`);
  else { failures++; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ""}`); }
};

const entry = (id, motif, severity = "major", rule = "none") => [
  `## ${id}`, "", "- surface: backend", "- source: review", `- severity: ${severity}`, `- motif: ${motif}`,
  "- what happened: a route returned another tenant's rows.", "- rule that would have prevented it: none",
  `- existing rule: ${rule}`, "",
].join("\n");

console.log("journal-count.cjs");
// a space and an accent in the path, as under C:\Users\Zoé Martin
const d = join(realpathSync(mkdtempSync(join(tmpdir(), "journal-count-"))), "Zoé Martin");
mkdirSync(d);
const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" });
const runIn = (cwd, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: "utf8" });
try {
  // ── the existing suite, case for case ────────────────────────────────────────────────────────────────────────
  const local = join(d, ".claude", "journal");
  const shared = join(d, "specs", "_journal");
  mkdirSync(local, { recursive: true });
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(local, "2026-12-01-FEAT-1.md"), [
    entry("FEAT-1-R1", "missing-authz-check"),
    entry("FEAT-1-R2", "missing-authz-check"),
    entry("FEAT-1-CI1", "flaky-e2e-wait"),
  ].join("\n"));
  writeFileSync(join(local, "2026-12-02-FEAT-2.md"), entry("FEAT-2-R1", "Missing-Authz-Check", "major", "BACKEND-002"));
  writeFileSync(join(shared, "2026-11.md"), [
    "# Journal — 2026-11", "",
    entry("OLD-7-H1", "secret-in-log", "blocking"),
    entry("OLD-8-R1", "untested-error-path", "minor", "SH-001, BACKEND-002"),
  ].join("\n"));

  const r = run(local, shared, join(d, "absent"));
  check("exits 0", r.status === 0 && r.stderr === "", r.stderr);
  const lines = r.stdout.trim().split("\n");
  const motif = (m, ls = lines) => ls.find((l) => l.startsWith(`motif\t${m}\t`)) || "";

  check("a motif across two features is a candidate, case-folded",
    motif("missing-authz-check") === "motif\tmissing-authz-check\tfeatures=2\tentries=3\tblocking=0\tcandidate=yes\tviolated=BACKEND-002",
    motif("missing-authz-check"));
  check("one feature, non-blocking ⇒ not a candidate", /features=1\tentries=1\tblocking=0\tcandidate=no/.test(motif("flaky-e2e-wait")), motif("flaky-e2e-wait"));
  check("a single blocking entry is a candidate (the committed history counts)", /blocking=1\tcandidate=yes/.test(motif("secret-in-log")), motif("secret-in-log"));
  check("sorted by features, most first", lines[0].startsWith("motif\tmissing-authz-check\t"), lines[0]);
  check("a convention violated despite existing is listed as a rule line, across features",
    lines.includes("rule\tBACKEND-002\tfeatures=2\tentries=2") && lines.includes("rule\tSH-001\tfeatures=1\tentries=1"), r.stdout);
  check("motif lines come before rule lines", lines.findIndex((l) => l.startsWith("rule")) > lines.findLastIndex((l) => l.startsWith("motif")));

  const empty = run(join(d, "nothing-here"));
  check("an empty journal prints nothing and exits 0", empty.status === 0 && empty.stdout === "" && empty.stderr === "", empty.stdout);
  const none = run();
  check("no argument is a usage error", none.status === 2 && none.stderr === "usage: journal-count.cjs <file-or-dir>...\n" && none.stdout === "", none.stderr);

  // ── the whole output, byte for byte ──────────────────────────────────────────────────────────────────────────
  const EXPECTED = [
    "motif\tmissing-authz-check\tfeatures=2\tentries=3\tblocking=0\tcandidate=yes\tviolated=BACKEND-002",
    "motif\tflaky-e2e-wait\tfeatures=1\tentries=1\tblocking=0\tcandidate=no\tviolated=-",
    "motif\tsecret-in-log\tfeatures=1\tentries=1\tblocking=1\tcandidate=yes\tviolated=-",
    "motif\tuntested-error-path\tfeatures=1\tentries=1\tblocking=0\tcandidate=no\tviolated=SH-001,BACKEND-002",
    "rule\tBACKEND-002\tfeatures=2\tentries=2",
    "rule\tSH-001\tfeatures=1\tentries=1",
    "",
  ].join("\n");
  check("the report is exactly the .sh's: tabs, LF, ties by motif then rule id, violated ids in reading order", r.stdout === EXPECTED, JSON.stringify(r.stdout));
  check("nothing but LF on stdout", !r.stdout.includes("\r"));

  // ── the contract's corners ───────────────────────────────────────────────────────────────────────────────────
  const oneFile = run(join(local, "2026-12-02-FEAT-2.md"));
  check("a file given by name is read as such", oneFile.stdout === "motif\tmissing-authz-check\tfeatures=1\tentries=1\tblocking=0\tcandidate=no\tviolated=BACKEND-002\nrule\tBACKEND-002\tfeatures=1\tentries=1\n", oneFile.stdout);
  const rel = runIn(d, "specs/_journal", join(".claude", "journal"));
  check("relative paths are read from the current folder", rel.status === 0 && rel.stdout === EXPECTED, rel.stdout);

  const dir = join(d, "corners"); mkdirSync(join(dir, "sub.md"), { recursive: true });
  writeFileSync(join(dir, "sub.md", "deep.md"), entry("DEEP-1-R1", "in-a-subfolder"));
  writeFileSync(join(dir, "notes.txt"), entry("TXT-1-R1", "not-markdown"));
  writeFileSync(join(dir, ".hidden.md"), entry("DOT-1-R1", "dot-file"));
  writeFileSync(join(dir, "a.md"), [
    "- motif: before-any-heading",                  // no heading yet: ignored
    "## A-1-R1  \t", "- motif:   Padded Motif \t", "- severity: BLOCKING", "- existing rule: None",
    "## A-1-R2", "- severity: minor",               // no motif: not an entry
    "## A-1-R3", "- motif: twice", "- motif: last-wins", "- existing rule: , X-1 ,, X-2 X-1,",
    "## no-suffix", "- motif: last-wins",           // an id with no -<letters><digits>: the id is the feature
    "### A-9-R1", "- motif: last-wins-again",       // not a `## ` heading: still the entry above, its motif replaced
    "## A-2-D12", "- motif: last-wins", "  - motif: indented-is-not-a-field",
  ].join("\n")); // no line break at the end of the file
  const c = run(dir);
  const cl = c.stdout.split("\n");
  check("a directory gives its *.md files only: no subfolder (even one named x.md), no dot-file, no other extension",
    !/in-a-subfolder|not-markdown|dot-file/.test(c.stdout), c.stdout);
  check("a field before any heading, and an entry without motif, count for nothing", !/before-any-heading/.test(c.stdout) && cl.filter((l) => l.startsWith("motif")).length === 3, c.stdout);
  check("heading and values are trimmed; severity and `none` are case-blind", motif("padded motif", cl) === "motif\tpadded motif\tfeatures=1\tentries=1\tblocking=1\tcandidate=yes\tviolated=-", motif("padded motif", cl));
  check("the last `- motif:` of an entry wins; the feature is the id minus its last -<letters><digits>",
    motif("last-wins", cl) === "motif\tlast-wins\tfeatures=2\tentries=2\tblocking=0\tcandidate=yes\tviolated=X-1,X-2", motif("last-wins", cl));
  check("an id with no suffix is its own feature; `###` is not a heading", motif("last-wins-again", cl) === "motif\tlast-wins-again\tfeatures=1\tentries=1\tblocking=0\tcandidate=no\tviolated=-", motif("last-wins-again", cl));
  check("rule ids split on spaces and commas, each cited once per mention", cl.includes("rule\tX-1\tfeatures=1\tentries=2") && cl.includes("rule\tX-2\tfeatures=1\tentries=1"), c.stdout);
  check("an indented `- motif:` is not a field", !/indented-is-not-a-field/.test(c.stdout), c.stdout);
  check("the whole report of the corner file, byte for byte", c.stdout === [
    "motif\tlast-wins\tfeatures=2\tentries=2\tblocking=0\tcandidate=yes\tviolated=X-1,X-2",
    "motif\tlast-wins-again\tfeatures=1\tentries=1\tblocking=0\tcandidate=no\tviolated=-",
    "motif\tpadded motif\tfeatures=1\tentries=1\tblocking=1\tcandidate=yes\tviolated=-",
    "rule\tX-1\tfeatures=1\tentries=2", "rule\tX-2\tfeatures=1\tentries=1", "",
  ].join("\n"), JSON.stringify(c.stdout));

  const tail = join(d, "tail"); mkdirSync(tail);
  writeFileSync(join(tail, "a-no-eol.md"), "## T-1-R1\n- severity: blocking\n- motif: on-the-last-line"); // no line break at the end
  writeFileSync(join(tail, "b-next.md"), "- severity: minor\n- motif: leaked-from-the-file-before\n## T-2-R1\n- motif: second-file\n\n\n");
  writeFileSync(join(tail, "only-heading.md"), "## \n- motif: under-an-empty-heading\n##\n- motif: under-a-bare-hashes-line\n");
  writeFileSync(join(tail, "empty.md"), "");
  check("a field on the last line counts without a line break at the end of the file",
    run(join(tail, "a-no-eol.md")).stdout === "motif\ton-the-last-line\tfeatures=1\tentries=1\tblocking=1\tcandidate=yes\tviolated=-\n");
  check("an entry ends with its file: the next file's first lines belong to no entry; an empty `## ` heading opens none",
    run(join(tail, "a-no-eol.md"), join(tail, "b-next.md"), join(tail, "only-heading.md")).stdout === "motif\ton-the-last-line\tfeatures=1\tentries=1\tblocking=1\tcandidate=yes\tviolated=-\nmotif\tsecond-file\tfeatures=1\tentries=1\tblocking=0\tcandidate=no\tviolated=-\n");
  check("files without a single entry print nothing and exit 0", (() => { const x = run(join(tail, "empty.md"), join(tail, "only-heading.md")); return x.status === 0 && x.stdout === "" && x.stderr === ""; })());

  writeFileSync(join(tail, "c-padded-id.md"), "## P-1-R1 \t \n- motif: padded-id\n## P-1-R2\n- motif: padded-id\n");
  check("spaces after a heading's id do not make it another feature", run(join(tail, "c-padded-id.md")).stdout === "motif\tpadded-id\tfeatures=1\tentries=2\tblocking=0\tcandidate=no\tviolated=-\n");
  writeFileSync(join(tail, "UPPER.MD"), entry("U-1-R1", "upper-case-extension"));
  check("`*.md` as written, on every OS: X.MD in a directory is not read, but is when given by name",
    !run(tail).stdout.includes("upper-case-extension") && run(join(tail, "UPPER.MD")).stdout.startsWith("motif\tupper-case-extension\t"));

  const sorted = join(d, "sorted"); mkdirSync(sorted);
  writeFileSync(join(sorted, "s.md"), [
    entry("S-1-R1", "one-feature-three-entries", "minor", "R-B"), entry("S-1-R2", "one-feature-three-entries", "minor", "R-B"), entry("S-1-R3", "one-feature-three-entries", "minor", "R-B"),
    entry("S-1-R4", "two-features", "minor", "R-A"), entry("S-2-R1", "two-features"),
    entry("S-3-R1", "a-one-feature-two-entries", "minor", "R-C"), entry("S-3-R2", "a-one-feature-two-entries"), entry("S-4-R1", "zz", "minor", "R-C"),
  ].join("\n"));
  const so = run(sorted).stdout.split("\n").map((l) => l.split("\t").slice(0, 4).join(" "));
  check("motifs by features then entries, both descending, before the name; rules by features only, then by id — never by entries",
    so.join(" | ") === "motif two-features features=2 entries=2 | motif one-feature-three-entries features=1 entries=3 | motif a-one-feature-two-entries features=1 entries=2 | motif zz features=1 entries=1"
      + " | rule R-C features=2 entries=2 | rule R-A features=1 entries=1 | rule R-B features=1 entries=3 | ", so.join(" | "));

  // the reader leaves before the report is written: not an error, the .sh ended 0 there too
  const gone = spawnSync(process.execPath, ["-e", `
    const c = require("child_process").spawn(process.execPath, [${JSON.stringify(SCRIPT)}, ${JSON.stringify(shared)}], { stdio: ["ignore", "pipe", "pipe"] });
    c.stdout.destroy(); let e = ""; c.stderr.on("data", (x) => { e += x; });
    c.on("close", (code, sig) => { process.stdout.write(JSON.stringify({ code, sig, e })); });`], { encoding: "utf8" });
  check("a closed stdout is not a failure: exit 0, nothing on stderr", gone.stdout === '{"code":0,"sig":null,"e":""}', gone.stdout + gone.stderr);

  const twice = run(join(local, "2026-12-02-FEAT-2.md"), join(local, "2026-12-02-FEAT-2.md"));
  check("a path given twice is counted twice, as the .sh did", /features=1\tentries=2/.test(motif("missing-authz-check", twice.stdout.split("\n"))), twice.stdout);

  // there is no option: nothing to parse, so nothing whose value can be missing
  const flag = runIn(d, "--verbose");
  check("a flag-like argument is a path that does not exist ⇒ nothing printed, exit 0", flag.status === 0 && flag.stdout === "" && flag.stderr === "", `${flag.status} ${flag.stderr}`);
  for (const h of ["--help", "-h"]) {
    const help = runIn(d, h, "some.md");
    check(`${h} as the first argument ⇒ the usage on stderr, exit 2 (as every port; the .sh read it as a missing file: exit 0)`, help.status === 2 && help.stdout === "" && help.stderr === "usage: journal-count.cjs <file-or-dir>...\n", `${help.status} ${help.stderr}`);
  }
  // run from a folder that holds journals: an empty argument must not be read as "the current folder"
  const blank = runIn(local, "");
  check("an empty argument is skipped, not read as the current folder", blank.status === 0 && blank.stdout === "" && runIn(local, "", shared).stdout === run(shared).stdout, blank.stdout);

  if (process.platform !== "win32") {
    const linkDir = join(d, "links"); mkdirSync(linkDir);
    symlinkSync(join(shared, "2026-11.md"), join(linkDir, "linked.md"));
    symlinkSync(join(d, "gone.md"), join(linkDir, "broken.md"));
    symlinkSync(shared, join(d, "shared-link"));
    const viaLink = run(linkDir);
    check("a symlink to a journal file is read, a broken one skipped", viaLink.status === 0 && viaLink.stdout.includes("secret-in-log"), viaLink.stdout + viaLink.stderr);
    check("a symlink to a directory is read as the directory", run(join(d, "shared-link")).stdout === run(shared).stdout);
  }

  // ── fixed in the port ────────────────────────────────────────────────────────────────────────────────────────
  const win = join(d, "saved on windows"); mkdirSync(win);
  const crlf = (s) => s.replace(/\n/g, "\r\n");
  writeFileSync(join(win, "2026-12-01-FEAT-1.md"), "\uFEFF" + crlf([entry("FEAT-1-R1", "missing-authz-check"), entry("FEAT-1-R2", "missing-authz-check"), entry("FEAT-1-CI1", "flaky-e2e-wait")].join("\n")));
  writeFileSync(join(win, "2026-12-02-FEAT-2.md"), crlf(entry("FEAT-2-R1", "Missing-Authz-Check", "major", "BACKEND-002")));
  writeFileSync(join(win, "2026-11.md"), crlf(["# Journal — 2026-11", "", entry("OLD-7-H1", "secret-in-log", "blocking"), entry("OLD-8-R1", "untested-error-path", "minor", "SH-001, BACKEND-002")].join("\n")));
  // the same journal as Windows PowerShell's `>` or old Notepad's "Unicode" saves it: UTF-16 with its byte-order mark
  const win16 = join(d, "saved as utf16"); mkdirSync(win16);
  for (const name of readdirSync(win)) {
    const text = readFileSync(join(win, name), "utf8").replace(/^\uFEFF/, "");
    writeFileSync(join(win16, name), name.includes("FEAT-2") ? Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(text, "utf16le").swap16()]) : Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]));
  }
  const w16 = run(win16);
  check("a journal saved as UTF-16 (little or big endian, with its byte-order mark) counts as the same journal — not as nothing", w16.status === 0 && w16.stdout === EXPECTED, JSON.stringify(w16.stdout));
  const w = run(win);
  check("a journal saved with CRLF and a BOM counts as the same journal — the .sh kept the \\r in every value",
    w.status === 0 && w.stdout === EXPECTED, JSON.stringify(w.stdout));
  writeFileSync(join(win, "bom-first.md"), "\uFEFF## BOM-1-R1\n- motif: heading-on-the-first-line\n");
  check("a BOM does not hide a heading on the first line", run(join(win, "bom-first.md")).stdout.startsWith("motif\theading-on-the-first-line\tfeatures=1"));

  const order = join(d, "order"); mkdirSync(order);
  writeFileSync(join(order, "b.md"), [entry("T-1-R1", "zeta", "minor", "b-RULE"), entry("T-1-R2", "Alpha", "minor", "B-RULE"), entry("T-1-R3", "é-accent", "minor", "a-RULE")].join("\n"));
  writeFileSync(join(order, "C.md"), entry("T-2-R1", "alpha", "minor", "Z-9"));
  writeFileSync(join(order, "a.md"), entry("T-3-R1", "ÉCOLE", "minor", "A-1"));
  writeFileSync(join(order, "a2.md"), entry("T-4-R1", "école"));
  const o = run(order).stdout.split("\n");
  check("ties are ordered by bytes, whatever the machine's locale: motifs then rule ids",
    o.filter((l) => l.startsWith("motif")).map((l) => l.split("\t")[1]).join(" ") === "alpha école zeta é-accent"
    && o.filter((l) => l.startsWith("rule")).map((l) => l.split("\t")[1]).join(" ") === "A-1 B-RULE Z-9 a-RULE b-RULE", o.join(" | "));
  check("the *.md of a directory are read in byte order of their names (C.md before b.md): the violated ids say so",
    motif("alpha", o) === "motif\talpha\tfeatures=2\tentries=2\tblocking=0\tcandidate=yes\tviolated=Z-9,B-RULE", motif("alpha", o));
  check("the motif is case-folded beyond ASCII", motif("école", o) === "motif\técole\tfeatures=2\tentries=2\tblocking=0\tcandidate=yes\tviolated=A-1", motif("école", o));

  // ── in process ───────────────────────────────────────────────────────────────────────────────────────────────
  const { main, count, report } = require("./journal-count.cjs");
  const io = () => { const x = { cwd: d, text: "", errText: "" }; x.out = (s) => { x.text += s; }; x.err = (s) => { x.errText += s; }; return x; };
  const a = io(); const b = io();
  check("main() is callable in process and returns the exit code", main(["specs/_journal", ".claude/journal"], a) === 0 && a.text === EXPECTED && main([], b) === 2 && b.errText.startsWith("usage: "), a.text);
  const big = count([Array.from({ length: 30 }, (_, i) => entry(`F${i}-R1`, "many")).join("\n"), entry("F0-R2", "few", "blocking")]);
  check("count() and report() work on texts alone", report(big) === "motif\tmany\tfeatures=30\tentries=30\tblocking=0\tcandidate=yes\tviolated=-\nmotif\tfew\tfeatures=1\tentries=1\tblocking=1\tcandidate=yes\tviolated=-\n", report(big));

  // ── side by side with the .sh, while it exists (the switch-over removes it, and this block with it) ───────────
  if (process.platform !== "win32" && existsSync(SH)) {
    // LC_ALL=C pins the .sh's `sort` and glob to byte order — what the port does everywhere.
    const sh = (cwd, ...args) => spawnSync("sh", [SH, ...args], { cwd, encoding: "utf8", env: { ...process.env, LC_ALL: "C" } });
    const same = (cwd, args) => {
      const x = runIn(cwd, ...args); const y = sh(cwd, ...args);
      const usage = (s) => s.replace("journal-count.cjs", "journal-count.sh");
      // Under mawk (Debian, Ubuntu) the .sh prints `violated=,BACKEND-002`: mawk creates violated[motif] before it
      // evaluates `(motif in violated)` on the right of the assignment. The port prints what the .sh meant.
      y.stdout = y.stdout.replace(/\tviolated=,/g, "\tviolated=");
      return x.status === y.status && x.stdout === y.stdout && usage(x.stderr) === y.stderr ? "" : `${JSON.stringify(args)}: node ${x.status} ${JSON.stringify(x.stdout + x.stderr)} / sh ${y.status} ${JSON.stringify(y.stdout + y.stderr)}`;
    };
    const cases = [[local, shared, join(d, "absent")], [shared, local], [join(d, "nothing-here")], [], [dir], ["specs/_journal", ".claude/journal"],
      [join(local, "2026-12-02-FEAT-2.md")], [join(local, "2026-12-02-FEAT-2.md"), join(local, "2026-12-02-FEAT-2.md")], ["--verbose"], [""], [join(d, "links")], [join(d, "shared-link")], [tail], [sorted], [join(tail, "empty.md")]];
    const diffs = cases.map((c2) => same(d, c2)).filter(Boolean);
    check(`parity with journal-count.sh: same exit code, stdout and stderr on ${cases.length} calls`, diffs.length === 0, diffs.join("\n      "));

    // generated journals: every shape the format allows, in ASCII (beyond it the two differ on purpose)
    let seed = 20261223;
    const rnd = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
    const pick = (xs) => xs[rnd(xs.length)];
    const MOTIFS = ["missing-authz-check", "Missing-Authz-Check", "flaky wait", "n+1 query", "secret-in-log", "a", "A", "a-b", "a_b", "zz top", ""];
    const SEVS = ["blocking", "Blocking", "major", "minor", "", "BLOCKING "];
    const RULES = ["none", "None", "", "SH-001", "SH-001, BACKEND-002", "BACKEND-002,SH-001", " ,X-1,, X-2 ", "a-1 A-1", "none, SH-001", "WEB-010 WEB-010"];
    const IDS = ["F-1-R1", "F-1-R2", "F-2-CI1", "F-2-R1", "G-10-H3", "G-10-D1", "plain", "x-y2", "x-2y", "F-1-r01  ", "F-3-R", "-R1", "H 1-R1"];
    const fuzz = join(d, "fuzz");
    const fuzzDiffs = [];
    const ROUNDS = 40;
    for (let i = 0; i < ROUNDS; i++) {
      const fd = join(fuzz, `j ${i}`); mkdirSync(fd, { recursive: true });
      for (let f = 0; f <= rnd(4); f++) {
        const ls = rnd(3) === 0 ? ["# Journal", "- motif: stray"] : [];
        for (let e = 0; e <= rnd(6); e++) {
          ls.push(`## ${pick(IDS)}`);
          const fields = [`- motif: ${pick(MOTIFS)}`, `- severity:${pick(["", " ", "\t"])}${pick(SEVS)}`, `- existing rule: ${pick(RULES)}`, "- surface: backend", "", "text ## not a heading", "### deeper"];
          for (let k = 0; k < 4 + rnd(4); k++) ls.push(pick(fields));
        }
        writeFileSync(join(fd, `${pick(["a", "B", "b", "2026-12", "Z z"])}${f}.md`), ls.join("\n") + pick(["\n", "", "\n\n"]));
      }
      const diff = same(fuzz, [`j ${i}`, ...(i ? [join(fuzz, `j ${i - 1}`)] : [])]);
      if (diff) fuzzDiffs.push(diff);
    }
    check(`parity with journal-count.sh on ${ROUNDS} generated journals, byte for byte`, fuzzDiffs.length === 0, fuzzDiffs.slice(0, 3).join("\n      "));

    const shCrlf = sh(d, win);
    check("the bug the port fixes is real: on the CRLF journal the .sh loses the blocking entry, counts `none` as a violated rule and prints \\r inside its lines",
      !/blocking=1/.test(shCrlf.stdout) && /^rule\tnone\r?\t/m.test(shCrlf.stdout) && shCrlf.stdout.includes("\r") && /blocking=1/.test(w.stdout) && !/rule\tnone/.test(w.stdout), JSON.stringify(shCrlf.stdout));
  } else console.log("  - parity with journal-count.sh skipped (no POSIX sh, or the .sh is gone)");
} finally {
  rmSync(join(d, ".."), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

if (failures) { console.error(`\ntest-journal-count-node: ${failures} check(s) failed`); process.exit(1); }
console.log("\ntest-journal-count-node: all checks passed");
