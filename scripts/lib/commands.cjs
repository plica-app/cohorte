'use strict';
// The profile's commands, checked against what the pipeline scripts can run.
//
// Profile commands (`commands.*`, `verify.*`) are run without a shell, the same on macOS, Linux and Windows, in the
// subset lib/proc.cjs parseCommandLine reads:
//   words · 'single' and "double" quotes · \ escapes · KEY=value prefixes · $NAME and ${NAME} · a leading ~/ ·
//   `a && b` · `a | b` (pipefail) · `2>&1` · and, alone in a step, `:` `true` `false` `cd <dir>` `echo` ·
//   a leading `set -o pipefail;`, dropped: pipelines always have it here
// Anything else — `;`, `||`, `&`, a redirection, `( )`, `$( )`, backticks, an unquoted glob, a brace expansion, an
// unquoted $NAME whose value holds blanks, a variable of the shell itself (`$UID`), a `#` comment, a line break, any
// other builtin (`export`, `exit`, `test`…) — needs a shell: macOS and Linux run it with bash (readCommand), Windows and
// a machine without bash refuse it. The checker says which commands those are, wherever it runs: they are what stops a
// profile from working on every OS. Whether a line is one may depend on a variable's value, so the check reads the
// environment (`opts.env`, by default this process's): `cohorte doctor` answers for the terminal it is run in.
//
//   checkCommand(text, opts)        → null when the command is inside the subset, else { reason, rewrite, note }
//   checkProfileCommands(profile)   → [{ key, command, reason, rewrite, note }] — one per command outside it
//   profileCommands(profile)        → [{ key, command, list }] — every command a profile declares
//   refusalText(reason)             → the one sentence every script uses to say "not run, and why"
//   refusalLines(tool, cmd, reason, opts) → what a script prints when it is handed such a command (with the rewrite)
//   legacySecretScan(text)          → the secret-scan recipe cohorte documented until its scripts lost their shell:
//                                     { args, rewrite } — what secret-scan.cjs is run with instead — or null
//   COMMAND_SUBSET                  → the subset, in one line, for a message or a doc
//
// `rewrite` is a suggestion only where it is mechanical: a string (the command to write instead), an array (several
// entries to put in place of this one, when the command sits in a list such as commands.security), or null. Every
// suggestion is itself checked: it is inside the subset, or it is not made. `note` says what the rewrite changes,
// or — when there is none — what to do instead. Nothing here runs anything, and nothing edits a profile:
// `cohorte doctor` reports, the human decides.

const { parseCommandLine } = require('./proc.cjs');

const COMMAND_SUBSET = 'words, quotes, KEY=value prefixes, $NAME, `&&`, `|` and `2>&1`';
const WRAP = 'wrap it in a script the profile calls (`node scripts/x.mjs`, `npm run x`)';
/** "Not run, and why" — one wording for preflight, verify-run and the doctor. */
const refusalText = (reason) => `it needs a shell (${reason}), and profile commands are run without one where there is no bash (never on Windows) — only ${COMMAND_SUBSET} are understood`;

/**
 * What a script (preflight, verify-run) prints, and exits 2 on, when it is handed a command outside the subset:
 * the command and the reason, then the rewrite when there is a mechanical one, else what to do.
 * opts: name (the check's name, when it has one) · list (the command is one entry of a list) · env, cwd. → lines, each ending in \n
 */
function refusalLines(tool, cmd, reason, opts = {}) {
  const found = checkCommand(cmd, { list: !!opts.list, env: opts.env, cwd: opts.cwd });
  let lines = `${tool}: ${opts.name ? `${opts.name}: ` : ''}not run — ${refusalText(reason)}: ${cmd}\n`;
  if (found && found.rewrite !== null) {
    const entries = [].concat(found.rewrite);
    lines += entries.length === 1 ? `${tool}: write instead: ${entries[0]}\n` : `${tool}: write instead, as ${entries.length} commands: ${entries.join('  ·  ')}\n`;
    lines += `${tool}: (${found.note})\n`;
  } else if (found) lines += `${tool}: ${found.note}\n`;
  return lines;
}

// ── reading a command into pieces that can be put back together ──────────────────────────────────────────────────
// kinds: space · newline · continuation (`\`+line break) · comment · op (; && || | & ( )) · redir · word
// Every token keeps its own text: joining the tokens gives the command back, character for character.
const NULL_TARGETS = new Set(['/dev/null', 'nul', 'NUL', 'nul:', 'NUL:']);
function tokenize(text) {
  const s = String(text);
  const out = [];
  let i = 0;
  const push = (kind, start, extra = {}) => out.push({ kind, text: s.slice(start, i), ...extra });
  /** Consume one word starting at i (quotes, escapes, `$( … )` and backticks are opaque). */
  const word = () => {
    const start = i;
    let glob = false; let plain = true;
    while (i < s.length) {
      const c = s[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || ';&|<>()'.includes(c)) break;
      if (c === "'") { const end = s.indexOf("'", i + 1); plain = false; i = end === -1 ? s.length : end + 1; continue; }
      if (c === '"') {
        plain = false;
        for (i++; i < s.length && s[i] !== '"'; i++) if (s[i] === '\\') i++;
        i = Math.min(s.length, i + 1); continue;
      }
      if (c === '\\') { plain = false; i = Math.min(s.length, i + 2); continue; }
      if (c === '`') { plain = false; const end = s.indexOf('`', i + 1); i = end === -1 ? s.length : end + 1; continue; }
      if (c === '$') {
        plain = false;
        if (s[i + 1] === '(') { let depth = 0; for (; i < s.length; i++) { if (s[i] === '(') depth++; else if (s[i] === ')' && --depth === 0) { i++; break; } } continue; }
        i++; continue;
      }
      if ('*?['.includes(c)) glob = true;
      i++;
    }
    return { start, glob, plain };
  };
  while (i < s.length) {
    const c = s[i]; const start = i;
    const atWordStart = !out.length || out[out.length - 1].kind !== 'word';
    if (c === ' ' || c === '\t') { while (s[i] === ' ' || s[i] === '\t') i++; push('space', start); continue; }
    if (c === '\r' || c === '\n') { i += c === '\r' && s[i + 1] === '\n' ? 2 : 1; push('newline', start); continue; }
    if (c === '\\' && (s[i + 1] === '\n' || s[i + 1] === '\r')) { i += s[i + 1] === '\r' && s[i + 2] === '\n' ? 3 : 2; push('continuation', start); continue; }
    if (c === '#' && atWordStart) { while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i++; push('comment', start); continue; }
    // `2>&1` is part of the subset: a word like any other here
    if (atWordStart && s.startsWith('2>&1', i) && (i + 4 === s.length || /[\s|&;)]/.test(s[i + 4]))) { i += 4; push('word', start, { glob: false, plain: false }); continue; }
    // a redirection: [n]> [n]>> [n]>&m [n]< << &>  then its target
    const m = atWordStart ? /^(\d*)(&>>?|>>|>&|>\||>|<<-?|<&|<)/.exec(s.slice(i)) : /^()(&>>?|>>|>&|>\||>|<<-?|<&|<)/.exec(s.slice(i));
    if (m) {
      i += m[0].length;
      while (s[i] === ' ' || s[i] === '\t') i++;
      const w = word();
      const target = s.slice(w.start, i);
      const dup = (m[2] === '>&' || m[2] === '<&') && /^\d+$/.test(target);
      push('redir', start, { fd: m[1], op: m[2], target, toNull: !dup && m[2].includes('>') && NULL_TARGETS.has(target), dup, input: m[2].startsWith('<') });
      continue;
    }
    if (c === '&' && s[i + 1] === '&') { i += 2; push('op', start, { op: '&&' }); continue; }
    if (c === '|' && s[i + 1] === '|') { i += 2; push('op', start, { op: '||' }); continue; }
    if (';&|()'.includes(c)) { i++; push('op', start, { op: c }); continue; }
    const w = word();
    if (i === start) { i++; }
    push('word', start, { glob: w.glob, plain: w.plain });
  }
  return out;
}
const join = (tokens) => tokens.map((t) => (t.kind === 'space' ? ' ' : t.text)).join('').replace(/ {2,}/g, (m, at, all) => (inQuotes(all, at) ? m : ' ')).trim();
/** Is position `at` of `text` inside a quoted string? (so that joining never touches the blanks of an argument) */
function inQuotes(text, at) {
  let q = '';
  for (let k = 0; k < at; k++) {
    const c = text[k];
    if (q === "'") { if (c === "'") q = ''; continue; }
    if (c === '\\') { k++; continue; }
    if (q === '"') { if (c === '"') q = ''; continue; }
    if (c === "'" || c === '"') q = c;
  }
  return q !== '';
}
const isOp = (t, op) => t && t.kind === 'op' && t.op === op;
const blank = (t) => t.kind === 'space';
/** Split a token list at the tokens `at` accepts; empty pieces are dropped. */
function split(tokens, at) {
  const parts = [[]];
  for (const t of tokens) { if (at(t)) parts.push([]); else parts[parts.length - 1].push(t); }
  return parts.filter((p) => p.some((t) => !blank(t)));
}
const significant = (tokens) => tokens.filter((t) => !blank(t));

// The recipe profile/schema/preflight.md documented for `commands.security`, word for word (/cohorte-setup copied it
// into profiles). Every project with a secret scan holds this line, so preflight.cjs runs secret-scan.cjs for it — the
// same steps — rather than stop each of their reviews. Matched whole: one word more, one flag less, and it is
// another command, treated like any other.
const LEGACY_SECRET_SCAN = /^P=specs\/reports\/security-scan\.patch; (?:(?:sh|bash) )?(\S*\/)feature-diff\.sh --default ([A-Za-z0-9][\w.\/-]*) --patch > "\$P" \|\| exit 2; grep '\^\+' "\$P" > "\$P\.added"; (gitleaks stdin --redact --no-banner|trufflehog stdin --fail --no-update --results=verified,unknown) < "\$P\.added" && rm -f "\$P" "\$P\.added"$/;
function legacySecretScan(text) {
  const m = LEGACY_SECRET_SCAN.exec(String(text).trim().replace(/\s+/g, ' '));
  if (!m) return null;
  const args = [m[3].split(' ')[0], '--default', m[2]];
  return { args, rewrite: `node ${m[1]}secret-scan.cjs ${args.join(' ')}` };
}

/** What a shell writes for a plain word with braces: `src/{a,b}` → [src/a, src/b] · null when it is not that simple. */
function expandBraces(word) {
  const m = /^([^{}]*)\{([^{}]*)\}(.*)$/.exec(word);
  if (!m) return null;
  const range = /^(\d{1,4})\.\.(\d{1,4})$/.exec(m[2]);
  let items = m[2].includes(',') ? m[2].split(',') : null;
  if (!items && range && !/^0\d/.test(range[1]) && !/^0\d/.test(range[2])) {
    const [a, b] = [Number(range[1]), Number(range[2])];
    if (Math.abs(b - a) < 20) items = Array.from({ length: Math.abs(b - a) + 1 }, (_, k) => String(a < b ? a + k : a - k));
  }
  if (!items) return null;
  const rests = /[{}]/.test(m[3]) ? expandBraces(m[3]) : [m[3]];
  const out = rests && items.flatMap((x) => rests.map((r) => m[1] + x + r));
  return out && out.length <= 20 && out.every((w) => w && !/[~,]/.test(w)) ? out : null;
}

// ── one mechanical step at a time ────────────────────────────────────────────────────────────────────────────────
// Each rule: the tokens → null when it does not apply · { tokens | entries, note } when it does.
const RULES = [
  function pipefail(tokens) { // `set -o pipefail; …` in front of a command that needs a rewrite for another reason
    const text = tokens.map((t) => t.text).join('');
    const m = /^\s*set -[eu]*o pipefail[ \t]*(?:;|&&)/.exec(text);
    return m && { tokens: tokenize(text.slice(m[0].length)), note: '`set -o pipefail` is dropped: pipelines are always run with it here' };
  },
  // The secret-scan recipe profile/schema/preflight.md documented until the scripts lost their shell: one known line,
  // one known replacement (scripts/secret-scan.cjs, beside the feature-diff script the recipe names).
  function secretScanRecipe(tokens) {
    const text = tokens.map((t) => t.text).join('');
    const fd = /(\S*?)feature-diff\.(?:sh|cjs)["']?\s+--default\s+(\S+)\s+--patch/.exec(text);
    const scanner = /\b(gitleaks|trufflehog)\s+stdin\b/.exec(text);
    if (!fd || !scanner || !/security-scan\.patch/.test(text)) return null;
    const dir = fd[1].replace(/^["']/, '').replace(/^(?:sh|node)\s+/, '');
    return {
      tokens: tokenize(`node ${dir}secret-scan.cjs ${scanner[1]} --default ${fd[2]}`),
      note: 'the secret-scan recipe is now a shipped script that does the same steps (the feature\'s patch, its added lines, the scanner on stdin, the files kept on a hit): scripts/secret-scan.cjs',
    };
  },
  function comment(tokens) {
    if (!tokens.some((t) => t.kind === 'comment')) return null;
    return { tokens: tokens.filter((t) => t.kind !== 'comment'), note: 'the `#` comment is dropped (put it on the line above, in the YAML)' };
  },
  function continuation(tokens) {
    if (!tokens.some((t) => t.kind === 'continuation')) return null;
    return { tokens: tokens.map((t) => (t.kind === 'continuation' ? { kind: 'space', text: ' ' } : t)), note: 'the `\\` line continuations are joined into one line' };
  },
  function wholeParens(tokens) {
    const sig = significant(tokens);
    if (!isOp(sig[0], '(') || !isOp(sig[sig.length - 1], ')')) return null;
    let depth = 0;
    for (let k = 0; k < sig.length; k++) {
      if (isOp(sig[k], '(')) depth++;
      else if (isOp(sig[k], ')') && --depth === 0 && k !== sig.length - 1) return null; // `(a) && (b)`: not one group
    }
    const first = tokens.indexOf(sig[0]); const last = tokens.lastIndexOf(sig[sig.length - 1]);
    return { tokens: tokens.slice(first + 1, last), note: 'the `( … )` around the whole command is dropped: each command already runs on its own, a `cd` in it does not leak into the next one' };
  },
  function quietRedirection(tokens) {
    const drop = (t) => t.kind === 'redir' && (t.toNull || (t.dup && !t.input));
    if (!tokens.some(drop)) return null;
    return { tokens: tokens.filter((t) => !drop(t)), note: 'the redirection to the null device (or to another stream) is dropped: a check\'s output goes to its report or log file, never to an agent\'s context' };
  },
  function failureExit(tokens) { // `a || exit 1`, `a || false` at the very end: a failing `a` already fails the check
    const sig = significant(tokens);
    const n = sig.length;
    const tail = (k) => sig[n - k];
    let cut = 0;
    if (n >= 3 && isOp(tail(2), '||') && tail(1).kind === 'word' && tail(1).text === 'false') cut = 2;
    if (n >= 4 && isOp(tail(3), '||') && tail(2).text === 'exit' && /^[1-9]\d*$/.test(tail(1).text)) cut = 3;
    if (!cut) return null;
    return { tokens: tokens.slice(0, tokens.indexOf(tail(cut))), note: 'the final `|| exit N` / `|| false` is dropped: a command that fails already fails the check, with its own exit code' };
  },
  function exportPrefix(tokens) { // `export CI=1 && a | b` → `CI=1 a | CI=1 b`
    const sig = significant(tokens);
    if (!sig.length || sig[0].kind !== 'word' || sig[0].text !== 'export') return null;
    const assign = [];
    let k = 1;
    for (; k < sig.length && sig[k].kind === 'word' && /^[A-Za-z_][A-Za-z0-9_]*=/.test(sig[k].text); k++) assign.push(sig[k].text);
    const sepAfter = sig[k];
    if (!assign.length || !sepAfter || !(isOp(sepAfter, '&&') || isOp(sepAfter, ';') || sepAfter.kind === 'newline')) return null;
    const rest = tokens.slice(tokens.indexOf(sepAfter) + 1);
    if (rest.some((t) => isOp(t, '(') || isOp(t, ')') || (t.kind === 'word' && t.text === 'export'))) return null;
    const out = [];
    let atStart = true;
    for (const t of rest) {
      if (atStart && t.kind === 'word') { out.push({ kind: 'word', text: `${assign.join(' ')} ${t.text}` }); atStart = false; continue; }
      if (t.kind === 'op' || t.kind === 'newline') atStart = true;
      out.push(t);
    }
    return { tokens: out, note: '`export KEY=value` becomes a `KEY=value` prefix on each command after it (there is no shell whose environment could be changed)' };
  },
  function sequence(tokens, opts) { // `a; b` and a line break between two commands
    const sep = (t) => isOp(t, ';') || t.kind === 'newline';
    if (!tokens.some(sep)) return null;
    if (tokens.some((t) => isOp(t, '(') || isOp(t, ')'))) return null; // a `;` inside a group: not ours to flatten
    const parts = split(tokens, sep).map(join).filter(Boolean);
    if (parts.length < 2) return { tokens: tokenize(parts[0] || ''), note: 'the stray `;` / line break is dropped' };
    if (opts.list) return { entries: parts, note: 'one entry per command: each is run and reported on its own, and the first that fails stops the run (under `;` a failure before the last command was ignored)' };
    return { tokens: tokenize(parts.join(' && ')), note: '`;` (or the line break) becomes `&&`: the next command runs only when the one before succeeded (under `;` its failure was ignored and only the last command counted)' };
  },
  function glob(tokens) {
    const hit = (t) => t.kind === 'word' && t.glob && t.plain;
    if (!tokens.some(hit)) return null;
    if (tokens.some((t) => hit(t) && /\{.*(?:,|\.\.).*\}/.test(t.text))) return null; // a shell expands the braces first
    // `KEY=…?…`: only the value is quoted — `'KEY=…'` in front of a command would be the name of a program
    const quoted = (t) => { const m = /^([A-Za-z_][A-Za-z0-9_]*=)(.*)$/s.exec(t.text); return m ? `${m[1]}'${m[2]}'` : `'${t.text}'`; };
    return { tokens: tokens.map((t) => (hit(t) ? { ...t, text: quoted(t), glob: false, plain: false } : t)), note: 'the pattern is quoted, so the program receives it as written — right for tools that expand patterns themselves (eslint, prettier, vitest, tsc); if the command relied on the shell to list the files, ' + WRAP };
  },
  function braces(tokens, opts) {
    if (!/^a brace expansion/.test(opts.reason)) return null;
    const out = tokens.map((t) => {
      const words = t.kind === 'word' && t.plain && !t.glob && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(t.text) ? expandBraces(t.text) : null;
      return words ? { ...t, text: words.join(' ') } : t;
    });
    return out.some((t, k) => t !== tokens[k]) ? { tokens: out, note: 'the braces are written out, as a shell expands them' } : null;
  },
  function homeInValue(tokens, opts) { // `KEY=~/x cmd` → `KEY="$HOME"/x cmd`
    if (!/inside `KEY=…`/.test(opts.reason)) return null;
    const hit = (t) => t.kind === 'word' && t.plain && /^[A-Za-z_][A-Za-z0-9_]*=~(?:\/|$)/.test(t.text) && !/:~/.test(t.text);
    return tokens.some(hit) ? { tokens: tokens.map((t) => (hit(t) ? { ...t, plain: false, text: t.text.replace('=~', '="$HOME"') } : t)), note: '`~` in a value is written `"$HOME"`, which is what a shell makes of it' } : null;
  },
  function quoteVariable(tokens, opts) { // `eslint $FILE` → `eslint "$FILE"`
    const m = /^an unquoted `\$([A-Za-z_][A-Za-z0-9_]*)` whose value/.exec(opts.reason);
    if (!m) return null;
    const hit = (t) => t.kind === 'word' && !/["'\\`(]/.test(t.text) && new RegExp(`\\$(?:${m[1]}(?![A-Za-z0-9_])|\\{${m[1]}\\})`).test(t.text) && !/^~/.test(t.text);
    return tokens.some(hit) ? { tokens: tokens.map((t) => (hit(t) ? { ...t, plain: false, text: `"${t.text}"` } : t)), note: `\`$${m[1]}\` is quoted, so the program receives its value as ONE argument — if it is a list (a shell split it at its blanks), write the words out instead` } : null;
  },
];

// What to say when no rule applies, by what the parser stumbled on.
function advice(tokens, reason) {
  const redir = tokens.find((t) => t.kind === 'redir');
  if (redir && redir.input) return `a file cannot be fed to a command's stdin here: pass \`${redir.target || 'the file'}\` as an argument if the program takes one, or ${WRAP}`;
  if (redir) return `a check's output already goes to its report or log file: drop \`${redir.text.trim()}\` if the file is not needed, else ${WRAP}`;
  const sig = significant(tokens);
  const orAt = sig.findIndex((t) => isOp(t, '||'));
  if (orAt !== -1) {
    const after = sig.slice(orAt + 1).map((t) => t.text).join(' ');
    if (/^(true|:|exit 0)$/.test(after)) return '`|| true` makes the check unable to fail, so it checks nothing: take the command out, or — to keep its output without its verdict — ' + WRAP;
    return `a fallback (\`a || b\`) is logic: ${WRAP}`;
  }
  if (sig.some((t) => isOp(t, '&'))) return `nothing is started in the background here (the dev server is \`verify.dev_server\` / \`commands.dev\`, which the verify step starts and stops itself); otherwise ${WRAP}`;
  if (/substitution|`\$` expansion/.test(reason)) return `the value is computed by a shell: ${WRAP}, or pass it through the environment (\`$NAME\` is understood)`;
  if (/unclosed|trailing backslash/.test(reason)) return 'fix the quoting: every quote needs its closing one';
  if (/shell builtin: the program of that name/.test(reason)) return `the check itself belongs to bash: ${WRAP}`;
  if (/shell builtin/.test(reason)) return `there is no shell to change: set a variable with a \`KEY=value\` prefix on the command itself, enter a folder with \`cd <dir> && …\`; for the rest ${WRAP}`;
  if (/^a brace expansion/.test(reason)) return 'write each word out (`src/a src/b` for `src/{a,b}`), or quote the braces when they are meant literally';
  if (/variable of the shell itself|not in the environment/.test(reason)) return `give the value in the environment under a name of your own (\`$NAME\` is understood), or ${WRAP}`;
  if (/^an unquoted `\$/.test(reason)) return 'quote the variable (`"$NAME"`) when its value is one argument; write the words out when it is a list';
  if (/^an? `~/.test(reason)) return 'write `"$HOME/…"`';
  if (/KEY=value/.test(reason)) return 'a variable set on its own line belonged to the shell: write the value where it is used, or put `KEY=value` directly in front of the command that needs it';
  if (/empty command|no command/.test(reason)) return 'write the command, or remove the entry';
  return WRAP;
}

/**
 * Is `text` inside the subset? → null when it is · { reason, rewrite, note } when it is not.
 * opts.list: the command is an entry of a list (commands.security): a rewrite may then be several entries (an array).
 * opts.env, opts.cwd: what it will run with (default: this process's).
 */
function checkCommand(text, opts = {}) {
  const read = (t) => parseCommandLine(t, opts.env || process.env, { cwd: opts.cwd });
  const first = read(text);
  if (first.ok) return null;
  let entries = [String(text)];
  const notes = [];
  let stuck = null;
  // Apply the rules until every entry parses, or one of them needs something no rule can give.
  for (let round = 0; round < 12 && !stuck; round++) {
    const next = [];
    let changed = false;
    for (const e of entries) {
      const p = read(e);
      if (p.ok) { next.push(e); continue; }
      const tokens = tokenize(e);
      let applied = null;
      for (const rule of RULES) { applied = rule(tokens, { list: !!opts.list, reason: p.reason }); if (applied) break; }
      if (!applied) { stuck = { tokens, reason: p.reason }; break; }
      if (!notes.includes(applied.note)) notes.push(applied.note);
      if (applied.entries) next.push(...applied.entries); else { const t = join(applied.tokens); if (t) next.push(t); }
      changed = true;
    }
    if (stuck) break;
    entries = next;
    if (!changed) break;
  }
  const done = !stuck && entries.length > 0 && entries.every((e) => read(e).ok) && entries.join('\n') !== String(text);
  if (!done) {
    const at = stuck || { tokens: tokenize(text), reason: first.reason };
    return { reason: first.reason, rewrite: null, note: advice(at.tokens, at.reason) + (stuck && stuck.reason !== first.reason ? ` (after the mechanical part, what is left still needs a shell: ${stuck.reason})` : '') };
  }
  return { reason: first.reason, rewrite: entries.length === 1 ? entries[0] : entries, note: notes.join('; ') };
}

// ── a whole profile ──────────────────────────────────────────────────────────────────────────────────────────────
const isCommand = (v) => typeof v === 'string' && v.trim() !== '' && !v.trim().startsWith('<'); // not empty, not a <placeholder>
const isUrl = (v) => /^https?:\/\//.test(v);
/**
 * Every command a profile declares, with the path of its key: `commands.*` (a string, or a list such as
 * commands.security), and under `verify` the keys that hold a command — `dev_server.command`, `dev_server.ready`
 * and `commands.dev_ready` when they are not a URL, `surfaces.<key>.smoke`. → [{ key, command, list }]
 */
function profileCommands(profile) {
  const out = [];
  const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
  const add = (key, v) => {
    if (Array.isArray(v)) v.forEach((x, k) => { if (isCommand(x)) out.push({ key: `${key}[${k}]`, command: x, list: true }); });
    else if (isCommand(v) && !isUrl(v.trim())) out.push({ key, command: v, list: false });
  };
  for (const [k, v] of Object.entries(obj(obj(profile).commands))) add(`commands.${k}`, v);
  const verify = obj(obj(profile).verify);
  const ds = obj(verify.dev_server);
  add('verify.dev_server.command', ds.command);
  add('verify.dev_server.ready', ds.ready);
  for (const [k, v] of Object.entries(obj(verify.surfaces))) add(`verify.surfaces.${k}.smoke`, obj(v).smoke);
  return out;
}
/** The commands of `profile` that are outside the subset. → [{ key, command, reason, rewrite, note }] — [] when all are inside. opts: env, cwd (as checkCommand). */
function checkProfileCommands(profile, opts = {}) {
  const out = [];
  for (const c of profileCommands(profile)) {
    const r = checkCommand(c.command, { ...opts, list: c.list });
    if (r) out.push({ key: c.key, command: c.command, ...r });
  }
  return out;
}

module.exports = { legacySecretScan, checkCommand, checkProfileCommands, profileCommands, refusalText, refusalLines, COMMAND_SUBSET, tokenize };
