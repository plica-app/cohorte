'use strict';
// Command-line arguments, read the way the shell scripts read theirs: left to right, the first problem wins.
//
//   const a = parseArgs(argv, { value: ['--pr', '--title'], multi: ['--check'], bool: ['--json'] });
//   if (!a.ok) { … a.error.kind: 'missing-value' | 'unknown' | 'unexpected', a.error.flag … exit 2 }
//   a.opts['--pr']  a.opts['--check'] (an array)  a.opts['--json'] (true)  a.positionals  a.rest (after `--`)
//
// The parser prints nothing and never exits: each script words its own usage error (their texts differ and tests
// assert on them). What it guarantees:
//   - an option that takes a value and is the LAST argument is `missing-value` — the .sh did `shift 2` there,
//     which loops forever in verify-run.sh and exits 1 instead of 2 elsewhere;
//   - the value is the next argument whatever it looks like (`--title "--draft"`, `--skip ""`), as `$2` was;
//   - an argument starting with `-` that the spec does not name is `unknown`; nothing is guessed or abbreviated.

/**
 * spec: value (one value, the last occurrence wins) · multi (repeatable, collected in order) · bool ·
 *       equals (also accept `--flag=value`, as ship-check does) · positionals (false ⇒ any bare word is `unexpected`,
 *       a number ⇒ at most that many) · doubleDash (true ⇒ `--` ends the options, what follows goes to `rest`)
 */
function parseArgs(argv, spec = {}) {
  const value = new Set(spec.value || []);
  const multi = new Set(spec.multi || []);
  const bool = new Set(spec.bool || []);
  const maxPos = spec.positionals === false ? 0 : typeof spec.positionals === 'number' ? spec.positionals : Infinity;
  const opts = {};
  for (const m of multi) opts[m] = [];
  const positionals = [];
  let rest = null;
  const fail = (kind, flag) => ({ ok: false, error: { kind, flag }, opts, positionals, rest: rest || [] });
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (spec.doubleDash && a === '--') { rest = argv.slice(i + 1); break; }
    let name = a; let inline;
    if (spec.equals && a.startsWith('--') && a.includes('=')) {
      const cut = a.indexOf('=');
      if (value.has(a.slice(0, cut)) || multi.has(a.slice(0, cut))) { name = a.slice(0, cut); inline = a.slice(cut + 1); }
    }
    if (bool.has(name)) { opts[name] = true; continue; }
    if (value.has(name) || multi.has(name)) {
      let v = inline;
      if (v === undefined) {
        if (i + 1 >= argv.length) return fail('missing-value', name);
        v = argv[++i];
      }
      if (multi.has(name)) opts[name].push(v); else opts[name] = v;
      continue;
    }
    if (a.startsWith('-') && a !== '-') return fail('unknown', a);
    if (positionals.length >= maxPos) return fail('unexpected', a);
    positionals.push(a);
  }
  return { ok: true, error: null, opts, positionals, rest: rest || [] };
}

/**
 * `-h` or `--help` as the FIRST argument: the caller asks how the script is called. Every port then prints its
 * usage on stderr and exits 2, as for any call it cannot act on — these scripts are run by agents and workflows,
 * and a call that did nothing must never read as exit 0, "it passed".
 */
const helpAsked = (argv) => argv[0] === '-h' || argv[0] === '--help';

module.exports = { parseArgs, helpAsked };
