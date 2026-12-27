"""`ScriptFiles`: a script the agent may have written is read before it runs.

`sh x.sh`, `bash`/`zsh`/…, `source x.sh`, `./x` (or any path as the command name), `node x.js`,
`python x.py`, `perl`, `ruby`, `bun`, `deno run`, `tsx`/`ts-node`: when the file is not yet
reviewed code, its content is judged with the same rules as the command line — a shell script is
analyzed like a command (one level deeper), other languages like inline `-c`/`-e` code (the
string literals of code that starts processes are analyzed as commands; such code that also
names git, gh, cohorte or a gated command gets "ask"). A project's worktree scripts
(`scripts/new-feature.cjs`, `remove-feature.cjs`) start nothing themselves: they hand commands to
cohorte's lib/isolation.cjs, and are judged on the shell lines that comes to (`worktree_script`).

"Not yet reviewed" is read from git, so it holds whatever wrote the file (Write/Edit, a
redirection, `cp`, `git apply`, a commit on the feature branch):
- in a checkout: untracked, or different from the merge-base of HEAD and the default branch
  (`origin/<default>`, else the local one) — what the feature changed, committed or not; no
  default branch to compare with ⇒ judged. A git-ignored file in a dependency folder
  (node_modules/, .venv/, vendor/, …) is dependency code: not read. Another ignored file
  (dist/x.sh) is read when it is a shell script;
- outside any checkout (/tmp/x.sh, ~/x.sh): read when modified in the last 12 hours, except
  under system folders (/usr, /bin, /opt, …);
- the machine-wide cohorte install and the gate's own files are never read: agents can't write
  there (protect.py).
"""

import os
import re
import shlex
import time

from .runtime import expand_home, fold, run_git
from .shell import parse_command, ParseError, SCRIPT_INTERPS, SHELLS, static_word
from .config import git_top_and_common
from .indirect import SPAWN_RE

# ── scripts written in the session ───────────────────────────────────────────
SCRIPT_MAX_BYTES = 256 * 1024
SESSION_WINDOW_S = 12 * 3600
DEPENDENCY_DIRS = {"node_modules", ".venv", "venv", ".tox", "vendor", "site-packages",
                   "__pypackages__", ".yarn", ".pnpm-store", "bower_components", ".git"}
SYSTEM_PREFIXES = ("/usr/", "/bin/", "/sbin/", "/opt/", "/nix/", "/Library/", "/System/",
                   "/Applications/", "/snap/")
BINARY_MAGIC = {b"\x7fELF", b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf", b"\xce\xfa\xed\xfe",
                b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe", b"\xbe\xba\xfe\xca"}
SHEBANG_RE = re.compile(r"^#!\s*(\S+)(?:[ \t]+(\S+))?")


def lang_of_interp(name):
    """The language a script interpreter reads: sh, py, js, pl — or None."""
    n = fold(os.path.basename(name))
    if n.endswith(".exe"):
        n = n[:-4]
    if n in SHELLS and n != "fish":
        return "sh"
    if re.match(r"^(python|pypy)[0-9.]*$", n):
        return "py"
    if n in ("node", "nodejs", "deno", "bun") or n in SCRIPT_INTERPS:
        return "js"
    if re.match(r"^perl[0-9.]*$", n) or n in ("ruby", "php"):
        return "pl"
    if re.match(r"^lua(jit|u)?[0-9.-]*$", n):
        return "lua"
    return {"rscript": "r", "osascript": "as", "pwsh": "ps"}.get(n)


# ── a project's worktree scripts, as JavaScript ──────────────────────────────
# What cohorte's lib/isolation.cjs runs itself, before the project's commands: the lines of the
# shell scripts it replaced. `$w_…` are run-time words.
WORKTREE_SCRIPTS = {
    "new-feature": 'git -C "$w_root" fetch --quiet origin "$w_base"\n'
                   'git -C "$w_root" worktree add --no-track -b "$w_branch" "$w_dir" "$w_base"\n',
    "remove-feature": 'git -C "$w_root" worktree remove "$w_dir"\ngit -C "$w_root" branch -d "$w_branch"\n',
}
# How the templates find that library in the installed core. Found any other way, it is another file.
WORKTREE_LOADER = """const cores = [process.env.CLAUDE_CONFIG_DIR, path.join(os.homedir(), '.claude')].filter(Boolean)
.map((d) => path.join(d, 'cohorte'));
const lib = cores.map((c) => path.join(c, 'pipeline', 'scripts', 'lib', 'isolation.cjs')).find((f) => fs.existsSync(f));
if (lib) require(lib)"""
LOADER_NAMES = {"cores", "lib", "homedir", "existsSync", "CLAUDE_CONFIG_DIR", "HOME", "USERPROFILE"}
LOADER_PARTS = LOADER_NAMES | {"fs", "os", "path", "join", "filter", "map", "find", "Boolean", "process", "env"}
STANZAS = {"env", "createDb", "dropDb"}
STANZA_VALUES = {"id", "slot", "branch", "db", "root", "dir"}
JS_TOKEN_RE = re.compile(r"(?P<gap>(?:\s|//[^\n\r\u2028\u2029]*|/\*.*?\*/)+)|(?P<id>(?:[^\W\d]|\$)[\w$]*)|"
                         r"(?P<num>\d[\w.]*)|(?P<str>'(?:[^'\\\n\r]|\\.)*'|\"(?:[^\"\\\n\r]|\\.)*\")|"
                         r"(?P<p>=>|\?\.(?!\d)|\.\.\.|[=!]==?|[<>]=|[^\s\w'\"`\\])", re.S)
JS_REGEX_RE = re.compile(r"/(?:[^/\\\[\n\r]|\\.|\[(?:[^\]\\\n\r]|\\.)*\])+/\w*")
JS_CHUNK_RE = re.compile(r"(?:[^`\\$]|\\.|\$(?!\{))*", re.S)
JS_ESCAPE_RE = re.compile(r"\\(?:x([0-9a-fA-F]{2})|u([0-9a-fA-F]{4})|u\{([0-9a-fA-F]+)\}|(\r\n|.))", re.S)
JS_OPEN = {"(": ")", "[": "]", "{": "}"}
JS_TOKENS_MAX = 5000        # (a rendered script has some 300; brackets in brackets are read again)


def js_text(raw):
    """The value of the inside of a JavaScript string."""
    def one(m):
        code = m.group(1) or m.group(2) or m.group(3)
        if code:
            return chr(min(int(code, 16), 0x10FFFF))
        c = m.group(4)
        return {"n": "\n", "t": "\t", "r": "\r", "b": "\b", "f": "\f", "v": "\v", "0": "\0"}.get(
            c, "" if c in "\r\n\u2028\u2029" else c)
    return JS_ESCAPE_RE.sub(one, raw)


def js_lex(text, i, streams, nested=0):
    """The tokens of JavaScript, comments left out: (kind, value), a template's value the list of
    its parts — a text, or the tokens of a `${…}`, which is a stream of its own in `streams`.
    ValueError for what this does not read to the letter."""
    out, depth = [], 0
    streams.append(out)
    if nested > 20:
        raise ValueError("templates nested too deep")
    while i < len(text):
        prev = out[-1] if out else ("p", ";")
        if text[i] == "`":
            parts = []
            while True:
                m = JS_CHUNK_RE.match(text, i + 1 if not parts else i)
                parts.append(js_text(m.group(0)))
                i = m.end()
                if text[i:i + 1] == "`":
                    break
                if text[i:i + 2] != "${":
                    raise ValueError("a template that does not end")
                inner, i = js_lex(text, i + 2, streams, nested + 1)
                parts.append(inner)
            out.append(("tpl", parts))
            i += 1
            continue
        if text[i] == "/" and text[i + 1:i + 2] not in ("/", "*") and prev[0] in ("p", "id"):
            if prev[1] in (")", "}"):
                raise ValueError("a `/` that is a division or a pattern")
            if prev[0] == "p" and prev[1] != "]" or prev[1] in ("return", "typeof", "case", "in", "of", "await"):
                m = JS_REGEX_RE.match(text, i)
                if not m:
                    raise ValueError("a pattern that does not end")
                out.append(("re", m.group(0)))
                i = m.end()
                continue
        m = JS_TOKEN_RE.match(text, i)
        if not m or text.startswith("/*", i) and m.lastgroup != "gap":
            raise ValueError("a character out of place")
        i = m.end()
        kind, v = m.lastgroup, m.group(0)
        if kind == "gap":
            continue
        if kind == "p":
            if v in JS_OPEN:
                depth += 1
            elif v in JS_OPEN.values():
                depth -= 1
                if depth < 0:
                    if nested and v == "}":
                        return out, i
                    raise ValueError("a bracket that nothing opened")
        out.append((kind, js_text(v[1:-1]) if kind == "str" else v))
        if len(out) > JS_TOKENS_MAX or len(streams) > JS_TOKENS_MAX // 10:
            raise ValueError("it is too long")
    if nested or depth:
        raise ValueError("a bracket that nothing closes")
    return out, i


def js_split(toks, sep=",", stop=False):
    """`toks` cut at each `sep` outside brackets. `stop`: the first piece only, which a closing
    bracket or a `;` ends too."""
    out, cur, depth = [], [], 0
    for t in toks:
        if t[0] == "p":
            if t[1] in JS_OPEN:
                depth += 1
            elif t[1] in JS_OPEN.values():
                depth -= 1
            if stop and (depth < 0 or t == ("p", ";") and not depth):
                break
            if t[1] == sep and not depth:
                if stop:
                    break
                out.append(cur)
                cur = []
                continue
        cur.append(t)
    return cur if stop else out + [cur] if cur or out else []


def js_group(toks, i):
    """What is between the bracket at `i` and the one that closes it."""
    depth = 0
    for j in range(i, len(toks)):
        if toks[j][0] == "p":
            depth += (toks[j][1] in JS_OPEN) - (toks[j][1] in JS_OPEN.values())
            if not depth:
                return toks[i + 1:j]
    return toks[i + 1:]


def js_in_braces(toks, i):
    """Is the name at `i` right inside `{ … }` — an object, or what takes one apart?"""
    depth = 0
    for j in range(i - 1, -1, -1):
        if toks[j][0] == "p":
            depth += (toks[j][1] in JS_OPEN.values()) - (toks[j][1] in JS_OPEN)
            if depth < 0:
                return toks[j][1] == "{"
    return False


def js_parts(expr):
    """The pieces of `'a' + `b ${c}` + d`, in order: a text, or the tokens of what is computed."""
    out = []
    for term in js_split(expr, "+"):
        if len(term) == 1 and term[0][0] == "str":
            out.append(term[0][1])
        elif len(term) == 1 and term[0][0] == "tpl":
            out.extend(term[0][1])
        else:
            out.append(term)
    return out


def js_entries(expr):
    """The (name, value) pairs of an object literal; None when it is not one the gate reads."""
    if len(expr) < 2 or expr[0] != ("p", "{") or len(js_group(expr, 0)) != len(expr) - 2:
        return None
    out = []
    for e in js_split(expr[1:-1]):
        if len(e) > 2 and e[0][0] in ("id", "str") and e[1] == ("p", ":"):
            out.append((e[0][1], e[2:]))
        elif len(e) == 1 and e[0][0] == "id":
            out.append((e[0][1], e))
        elif e and [t[1] for t in e] != ["...", "process", ".", "env"]:
            return None
    return out


def js_show(toks):
    return "".join("`…`" if t[0] == "tpl" else repr(t[1]) if t[0] == "str" else
                   t[1] + " " if t[1] in ("await", "const", "let", "var", "return", "of", ",", ":") else t[1] for t in toks)


def in_single_quotes(text):
    """Does a shell read what follows `text` inside single quotes?"""
    q, i = None, 0
    while i < len(text):
        c = text[i]
        if c == "\\" and q != "'":
            i += 1
        elif q is None and c in "'\"":
            q = c
        elif c == q:
            q = None
        i += 1
    return q == "'"


class WorktreeCode(object):
    """The tokens of a worktree script (or of a file it loads), and what its names are."""
    def __init__(self, code):
        self.streams = []
        js_lex(re.sub(r"^\ufeff?(#![^\n]*)?", "", code), 0, self.streams)
        self.main = self.streams[0]
        self.assigned = set()       # the names given a value anywhere: a variable, or a property
        self.w, self.values = set(), set()      # what a stanza calls its `w`, and the values it takes out of it
        self.runners = {"run"}
        for s in self.streams:
            for i, t in enumerate(s):
                if t[0] == "id" and s[i + 1:i + 2] == [("p", "=")]:
                    self.assigned.add(t[1])
                if t[0] in ("id", "str") and t[1] in STANZAS:
                    j = i + 1
                    while j < len(s) and s[j][1] in (":", "async", "function", "("):
                        j += 1
                    if j > i + 1:
                        self.take(s, j)
        for s in self.streams * 2:              # (twice: `const q = w; const { run: go } = q`)
            for i, t in enumerate(s):
                if t[0] != "id":
                    continue
                if t[1] in self.w and s[i - 1:i] == [("p", "=")] and s[i + 1:i + 2] not in ([("p", ".")], [("p", "?.")]):
                    self.take(s, i - 2, True)
                if t[1] in self.runners and i and s[i + 1:i + 3] and s[i + 1] == ("p", ":") and s[i + 2][0] == "id":
                    self.runners.add(s[i + 2][1])           # `const { run: go } = w`
                target = self.target(s, i)
                if t[1] in self.runners and target and s[i + 1:i + 2] != [("p", "(")]:
                    self.runners.add(target)                # `const go = w.run`

    def take(self, s, j, back=False):
        """A stanza's parameter, or what `= w` is given to: a name, or `{ db, run: go }`."""
        if not 0 <= j < len(s):
            return
        if s[j][0] == "id":
            self.w.add(s[j][1])
        elif s[j] == ("p", "}" if back else "{"):
            k = j
            while back and k and s[k] != ("p", "{"):
                k -= 1
            self.values |= {e[0][1] for e in js_split(js_group(s, k)) if len(e) == 1 and e[0][0] == "id"}

    @staticmethod
    def target(s, i):
        """`x` for the name at `i` when it ends `x = a.b.name`."""
        while i > 1 and s[i - 1][1] in (".", "?.") and s[i - 2][0] == "id":
            i -= 2
        return s[i - 2][1] if i > 1 and s[i - 1] == ("p", "=") and s[i - 2][0] == "id" else None

    def word(self, expr):
        """`$w_db` for `w.db`: a value of the library's, one word with nothing a shell reads in
        it. None for anything else a command is built from."""
        names = [t[1] for t in expr[::2]]
        if not expr or any(t[0] != "id" for t in expr[::2]) or any(t[1] not in (".", "?.") for t in expr[1::2]) or \
                self.assigned & set(names[1:]) or names[0] in self.assigned:
            return None
        rest = names[1:] if names[0] in self.w else names if names[0] in self.values else []
        if len(rest) == 1 and rest[0] in STANZA_VALUES or len(rest) == 2 and rest[0] == "ports":
            return "w_" + rest[0]
        return None

    def command(self, expr):
        """The command an argument of `w.run` is, as shell text; None when it is computed."""
        if expr and expr[0] == ("p", "[") and len(js_group(expr, 0)) == len(expr) - 2:
            words = js_split(expr[1:-1])
            if not words or any(not e or e[0] == ("p", "...") for e in words):
                return None
            return " ".join(self.quoted(e) for e in words)
        out = ""
        for part in js_parts(expr):
            if isinstance(part, list):
                name = self.word(part)
                if name is None:
                    return None
                part = "'\"$%s\"'" % name if in_single_quotes(out) else "${%s}" % name
            out += part
        return out if expr else None

    def quoted(self, expr):
        """One word whose value is the expression."""
        return "".join(shlex.quote(p) if isinstance(p, str) else '"$%s"' % (self.word(p) or "w_computed")
                       for p in js_parts(expr) if p != "") or "''"

    def options(self, expr):
        """The lines in front of a command for the `{ cwd, env }` of `w.run`; None: not read."""
        entries = js_entries(expr) if expr else []
        if entries is None:
            return None
        out = ""
        for name, value in entries:
            if name == "cwd" and not (len(value) > 1 and self.word(value) == "w_root"):
                out += "cd %s\n" % self.quoted(value)
            elif name == "env":
                inner = js_entries(value)
                if inner is None or any(not re.match(r"^[A-Za-z_]\w*$", k) for k, _ in inner):
                    return None
                out += "".join("export %s=%s\n" % (k, self.quoted(v)) for k, v in inner)
        return out

    def path(self, expr, here, seen=()):
        """The path an expression is, when the file spells it; else None."""
        if not expr:
            return None
        names = [t[1] for t in expr]
        if names == ["__dirname"]:
            return here
        if len(expr) == 1 and expr[0][0] == "id":
            given = [s[i + 2:] for s in self.streams for i, t in enumerate(s)
                     if t == expr[0] and s[i + 1:i + 2] == [("p", "=")]]
            if len(given) != 1 or names[0] in seen:
                return None
            return self.path(js_split(given[0], stop=True), here, seen + (names[0],))
        if len(expr) > 4 and names[1] == "." and (names[0], names[2]) in (("path", "join"), ("path", "resolve"), ("require", "resolve")) \
                and names[3] == "(" and len(js_group(expr, 3)) == len(expr) - 5:
            parts = [self.path(a, here, seen) for a in js_split(js_group(expr, 3))]
            if None in parts or not parts:
                return None
            return parts[0] + "".join("/" + p for p in parts[1:])
        parts = [p if isinstance(p, str) else None if p == expr else self.path(p, here, seen) for p in js_parts(expr)]
        return None if None in parts else "".join(parts)

    def loader(self):
        """Where `if (lib) require(lib)` starts, when the file finds the library as the templates
        do and nothing in it could change what that finds; else None."""
        want = js_lex(WORKTREE_LOADER, 0, [])[0]
        at = next((i for i in range(len(self.main)) if self.main[i:i + len(want)] == want), None)
        if at is None:
            return None
        rest = self.streams[1:] + [self.main[:at], self.main[at + len(want):]]
        given = [t[1] for s in rest for i, t in enumerate(s) if t[0] == "id" and s[i + 1:i + 2] == [("p", "=")]]
        for name in ("fs", "os", "path"):
            if given.count(name) != 1 or not any(
                    [t[1] for t in self.main[i:i + 6]] in (["const", name, "=", "require", "(", m] for m in (name, "node:" + name))
                    for i in range(at)):
                return None
        if (LOADER_PARTS - {"fs", "os", "path"}) & set(given):
            return None
        for s in rest[:-2] + [self.main[:at]]:
            for i, t in enumerate(s):
                if t[1] in ("process", "os", "fs") and t[0] == "id" and s[i + 1:i + 2] == [("p", "[")] or \
                        t == ("id", "env") and s[i - 2:i] == [("id", "process"), ("p", ".")] and s[i + 1:i + 2] != [("p", ".")] \
                        and s[i - 3:i - 2] != [("p", "...")]:
                    return None
        for t in self.main[:at]:
            if t[0] in ("id", "str") and t[1] in LOADER_NAMES:
                return None
        return at + len(want) - 4


class ScriptFiles(object):
    def script_status(self, p):
        """Why `p` must be read ("untracked", "changed on this branch", …), "dependency" for an
        ignored file in a dependency folder, or None when it is reviewed code (or the install)."""
        if self.ctx.in_core(p) or self.ctx.is_protected(p):
            return None                         # agents can't write these (self-protection)
        d = os.path.dirname(p)
        top = git_top_and_common(d)[0]
        if top is None:
            if p.startswith(SYSTEM_PREFIXES) or os.name == "nt" and "\\program files" in p.lower():
                return None
            try:
                recent = time.time() - os.path.getmtime(p) < SESSION_WINDOW_S
            except OSError:
                return None
            return "outside any checkout, modified in the last 12 hours" if recent else None
        rel = os.path.relpath(p, top)
        r = run_git(["ls-files", "--error-unmatch", "--", rel], top)
        if r is None:
            return "git can't tell whether it is reviewed code"
        if r[0] != 0:
            ig = run_git(["check-ignore", "-q", "--", rel], top)
            if ig is not None and ig[0] == 0:
                parts = set(rel.replace("\\", "/").split("/")[:-1])
                return "dependency" if parts & DEPENDENCY_DIRS else "ignored by git"
            return "untracked"
        base = self.review_base(top)
        if base is None:
            return "no default branch to compare it with"
        rr = run_git(["diff", "--quiet", base, "--", rel], top)
        if rr is not None and rr[0] == 0:
            return None
        return "changed on this branch"

    def review_base(self, top):
        """The merge-base of HEAD and the default branch (its remote copy first), cached."""
        cache = self.__dict__.setdefault("_review_bases", {})
        if top in cache:
            return cache[top]
        base = None
        for d in self.ctx.defaults():
            if any(c in d for c in "*?["):
                continue
            for ref in ("refs/remotes/origin/" + d, "refs/heads/" + d):
                r = run_git(["merge-base", "HEAD", ref], top)
                if r and r[0] == 0 and r[1].strip():
                    base = r[1].strip()
                    break
            if base:
                break
        cache[top] = base
        return base

    def judge_script(self, word, state, depth, lang, how):
        """Read the script `word` names, if it may be the agent's own, and judge its content."""
        if word.dynamic:
            t = self.known_text(word, state)
            if t is None:
                return
            word = static_word(t)
        if not word.value:
            return
        if self.was_written(word, state):
            # written, copied or downloaded by this same call: what is on disk now is not
            # what will run
            text = state.chain.contents.get(self.written_key(word, state))
            more = state.chain.appended.get(self.written_key(word, state))
            if text is None and more is not None:
                # known text added to the end of a file on disk (`echo … >> x.mjs; node x.mjs`):
                # the added text is judged like text the call wrote, the file like any file
                known = lang or self.disk_lang(word, state)
                if known is not None:
                    self.judge_text(more, known, word, state, depth, how)
                    self.judge_file(word, state, depth, lang, how)
                    return
            if text is None:
                self.opaque("%s runs a file written earlier in this same command" % how, word.value)
                return
            # …with text the gate read to the letter: judged on it
            if lang is None:
                m = SHEBANG_RE.match(text.split("\n", 1)[0])
                lang = "sh"
                if m:
                    lang = lang_of_interp(m.group(2) if os.path.basename(m.group(1)) == "env" and m.group(2)
                                          else m.group(1))
                    if lang is None:
                        self.opaque("%s runs a file written earlier in this same command, for an "
                                    "interpreter the gate does not read" % how, word.value)
                        return
            self.judge_text(text, lang, word, state, depth, how)
            return
        self.judge_file(word, state, depth, lang, how)

    def disk_lang(self, word, state):
        """The language of the script `word` run by its path, from the `#!` line of the file on
        disk (no file, no `#!`: the shell runs it). None for an interpreter the gate does not
        read, or a file it cannot open."""
        if not os.path.isabs(expand_home(word.value)) and not state.cwd_known:
            return None
        p = self.path_key(word, state)
        if not os.path.lexists(p):
            return "sh"
        try:
            with open(p, "rb") as fh:
                head = fh.read(512)
        except OSError:
            return None
        if head[:4] in BINARY_MAGIC or head[:2] == b"MZ":
            return None
        m = SHEBANG_RE.match(head.decode("utf-8", "replace").split("\n", 1)[0])
        if not m:
            return "sh"
        return lang_of_interp(m.group(2) if os.path.basename(m.group(1)) == "env" and m.group(2) else m.group(1))

    def judge_text(self, text, lang, word, state, depth, how):
        """Text the call itself wrote into the script `word`, known to the letter."""
        n = len(self.findings)
        if lang == "sh":
            self.analyze_text(text.split("\n", 1)[1] if text.startswith("#!") and "\n" in text
                              else ("" if text.startswith("#!") else text), state.copy(), depth + 1)
        else:
            self.code_check(lang, self.without_loader(text), state, depth)
            self.worktree_script(lang, text, self.path_key(word, state), state, depth)
        for i in range(n, len(self.findings)):
            lv, msg = self.findings[i]
            self.findings[i] = (lv, "%s runs `%s`, written earlier in this command, whose content "
                                "is checked like a command: %s" % (how, word.value, msg))

    def judge_file(self, word, state, depth, lang, how):
        """The script `word` as it is on disk."""
        if not os.path.isabs(expand_home(word.value)) and not state.cwd_known:
            return
        p = os.path.realpath(self.path_key(word, state))
        if not os.path.isfile(p):
            return
        seen = self.__dict__.setdefault("_scripts_seen", set())
        if p in seen:
            return
        seen.add(p)
        try:
            with open(p, "rb") as fh:
                head = fh.read(8192)
            size = os.path.getsize(p)
        except OSError:
            return
        if head[:4] in BINARY_MAGIC or head[:2] == b"MZ":
            return                              # a compiled program, not a script
        # (a NUL alone does not make a file a binary: a shell skips it and runs the lines)
        if lang is None:
            m = SHEBANG_RE.match(head.decode("utf-8", "replace").split("\n", 1)[0])
            if m:
                interp = m.group(2) if os.path.basename(m.group(1)) == "env" and m.group(2) else m.group(1)
                lang = lang_of_interp(interp)
                if lang is None:
                    return                      # an interpreter the gate does not read
            else:
                lang = "sh"                     # no #!: the shell runs it
        worktree = os.path.splitext(os.path.basename(p))[0] in WORKTREE_SCRIPTS and lang == "js"
        if worktree:
            self.core_elsewhere(state, how)
        why = self.script_status(p)
        if why is None or why == "dependency" or (why == "ignored by git" and lang != "sh" and not worktree):
            return
        label = word.value
        if size > SCRIPT_MAX_BYTES:
            self.ask("%s runs `%s` (%s), too large for the gate to read (%d KB) — confirm"
                     % (how, label, why, size // 1024))
            return
        try:
            with open(p, "r", encoding="utf-8", errors="replace") as fh:
                text = fh.read()
        except OSError:
            return
        n = len(self.findings)
        if lang == "sh":
            if text.startswith("#!"):
                text = text.split("\n", 1)[1] if "\n" in text else ""
            self.analyze_text(text, state.copy(), depth + 1)
        else:
            self.script_code_check(lang, self.without_loader(text), state, depth)
            self.worktree_script(lang, text, p, state, depth)
        for i in range(n, len(self.findings)):
            lv, msg = self.findings[i]
            self.findings[i] = (lv, "%s runs `%s` (%s), whose content is checked like a command: %s"
                                % (how, label, why, msg))

    def script_code_check(self, lang, code, state, depth):
        """A Python/JS/Perl/Ruby file: the checks of inline code, minus the blanket "ask" for code
        that starts processes — a file that does is asked about only when it names git, gh,
        cohorte or a command a gate rule names."""
        if self.unwire_text(code):
            return
        if self.names_protected(code, state):
            self.ask("the code references a file the Cohorte gate depends on (gate config, settings "
                     "or preflight stamp) — confirm it only reads it")
        elif self.ctx.mentions_core(code):
            self.ask("the code references the machine-wide cohorte install, which agents never "
                     "write — confirm it only reads it")
        spawns = bool(SPAWN_RE[lang].search(code))
        if not spawns:
            return                      # (a file's strings are data: tests, messages, fixtures)
        if self.raw_deny(code):
            return
        self.literal_commands(code, state, depth, True)
        names = {"git", "gh", "glab", "cohorte"}
        for pats in (self.ctx.deny_pats, self.ctx.ask_pats, self.ctx.branch_pats):
            for p in pats:
                names.update(s.name for s in p.segs if s.name)
        # (`node:child_process` is an import specifier, not the command `node`)
        hit = sorted(n for n in names if re.search(r"(?<![\w.-])%s(?![\w.:-])" % re.escape(n), code))
        if hit:
            self.ask("the code starts processes and names `%s`, whose arguments the gate can't "
                     "follow — confirm" % "`, `".join(hit[:3]))

    @staticmethod
    def without_loader(code):
        """The code of a worktree script without the `.claude` of its own loader, which only finds
        the library: a stanza that writes some file is not writing there."""
        folder = "path.join(os.homedir(), '.claude')].filter(Boolean)"
        if folder in code:
            try:
                if WorktreeCode(code).loader() is not None:
                    return code.replace(folder, "null].filter(Boolean)")
            except (ValueError, RecursionError):
                pass
        return code

    def core_elsewhere(self, state, how):
        """`CLAUDE_CONFIG_DIR=/tmp/x node scripts/new-feature.cjs`: the library a worktree script
        runs is looked for there — in this machine's own install, or it is any code."""
        given = dict(state.exported, **state.front)
        for name, sub in (("CLAUDE_CONFIG_DIR", ()), ("HOME", (".claude",)), ("USERPROFILE", (".claude",))):
            if name in given and (given[name] is None or not all(
                    self.ctx.in_core(os.path.join(expand_home(v), *(sub + ("cohorte", "pipeline")))) for v in given[name])):
                self.opaque("%s loads cohorte's library from the folder `%s` names" % (how, name), name)
                return

    def worktree_script(self, lang, code, file, state, depth):
        """scripts/new-feature.cjs and remove-feature.cjs, or any file that hands work to the same
        library: judged on what that runs — its own git commands, each command given to the
        stanzas' `w.run` whatever the file calls it, and `install` — put back into the shell lines
        they were in the `.sh` scripts, so the same rules give the same verdict. A command the file
        computes is unsure. What it loads from another place than the core is read like it."""
        name = os.path.splitext(os.path.basename(file))[0]
        loaded = getattr(self, "_worktree_loads", 0)        # (a file one of them requires)
        if lang != "js" or not (loaded or name in WORKTREE_SCRIPTS or "isolation.cjs" in code):
            return
        try:
            js = WorktreeCode(code)
        except (ValueError, RecursionError) as e:
            if not self.raw_deny(code):
                self.opaque("this script is not JavaScript the gate reads to the letter (%s)" % e, os.path.basename(file))
            return
        tokens = [(s, i, t) for s in js.streams for i, t in enumerate(s)]
        does = {t[1] for s, i, t in tokens if t[0] == "str" and t[1] in WORKTREE_SCRIPTS and s[i - 2:i] == [("id", "start"), ("p", "(")]}
        does |= {{"newFeature": "new-feature", "removeFeature": "remove-feature"}[t[1]] for _, _, t in tokens
                 if t[0] == "id" and t[1] in ("newFeature", "removeFeature")}
        library = any(t[0] == "str" and re.search(r"(^|[/\\])isolation\.cjs$", t[1]) or t == ("id", "start") for _, _, t in tokens)
        if name in WORKTREE_SCRIPTS and library:        # (a project may have a script of its own under that name)
            does.add(name)
        if not (loaded or does or library or name in WORKTREE_SCRIPTS):
            return
        here = os.path.dirname(file)
        froms = [js_split(s[i + 2:], stop=True) for s, i, t in tokens if t == ("id", "from") and s[i + 1:i + 2] == [("p", ":")]]
        top = git_top_and_common(here)[0] if os.path.isabs(here) and all(f == [("id", "__dirname")] for f in froms) else None
        root = "cd %s\n" % (shlex.quote(top) if top else '"$w_root"')
        def unread(why):
            computed.append((why, js_show(s[max(0, i - 3):i + 9])))
        lines, install, computed = ["".join(WORKTREE_SCRIPTS[d] for d in sorted(does))], [], []
        loader = js.loader()
        loads = []
        for s, i, t in tokens:
            after = s[i + 1][1] if i + 1 < len(s) and s[i + 1][0] == "p" else ""
            before = s[i - 1][1] if i and s[i - 1][0] == "p" else ""
            if after == "?." and s[i + 2:i + 3] == [("p", "(")]:
                s, i, after = s[:i + 1] + s[i + 2:], i, "("
            if t[0] == "id" and t[1] in js.runners:
                if after == "(":
                    args = js_split(js_group(s, i + 1))
                    body = s[i + len(js_group(s, i + 1)) + 3:][:1] == [("p", "{")]
                    if body and before not in (".", "?."):
                        continue                    # (a function of that name: what it runs is read below)
                    text = js.command(args[0]) if args else None
                    lead = js.options(args[1]) if len(args) > 1 else ""
                    if text is None or lead is None:
                        unread("hands cohorte's library a command computed at run time")
                    else:
                        lines.append((root + lead, text))
                elif not (js.target(s, i) or before in ("{", ",") and after in (":", ",", "}") and js_in_braces(s, i) or
                          after == "=" or s[i - 2:i] == [("id", "run"), ("p", ":")]):
                    unread("passes on the function that runs its commands")
            elif t[0] == "str" and before == "[" and after == "]" and t[1] in ("run", "install", "require"):
                unread("names what runs its commands in an indirect way")
            elif t == ("p", "]") and after == "(" or t[0] == "id" and t[1] in ("eval", "Function", "createRequire", "_load"):
                unread("calls a function chosen at run time")
            elif t[0] == "id" and t[1] in js.w and (after == "[" or before in ("(", ",", "...") and after in (")", ",") and
                                                    any(x in (("id", "Object"), ("id", "Reflect")) for x in s[max(0, i - 6):i])):
                unread("takes what runs its commands in an indirect way")
            elif t[1] == "install" and t[0] in ("id", "str") and (after in (":", "=") or before in ("{", ",") and t[0] == "id"):
                text = js.command(js_split(s[i + 2:], stop=True)) if after in (":", "=") else None
                if text is None:
                    unread("computes its install command at run time")
                install.append(text or "")
            elif t[0] == "id" and t[1] in ("require", "import") and not (s is js.main and i == loader):
                if after == "(":
                    arg = js_group(s, i + 1)
                    if len(arg) == 1 and arg[0][0] == "str" and not re.match(r"\.{1,2}([/\\]|$)|[/\\]|[A-Za-z]:|file:", arg[0][1]):
                        continue                    # (a module of node's, or a dependency)
                    at = js.path(arg, here)
                    if at is None:
                        unread("loads a file whose path is computed at run time")
                    else:
                        loads.append(os.path.normpath(os.path.join(here, at)))
                elif s[i + 1:i + 3] != [("p", "."), ("id", "resolve")]:
                    unread("passes on the function that loads its files")
        if "new-feature" in does and not install:
            computed.append(("names no install command where the gate can read it", name))
        st = state.copy()
        st.vars, st.near, st.funcs, st.aliases, st.argv = {}, {}, {}, {}, None      # (another program's)
        script = lines[0]
        for lead, text in lines[1:] + [('cd "$w_dir"\n', t) for t in install if t.strip()]:
            try:
                parse_command(text)
                script += "(\n%s%s\n)\n" % (lead, text)     # (each is a process of its own)
            except ParseError as e:
                self.unparseable(text, e)
        if script:
            self.analyze_text(script, st, depth + 1)
        for f in loads:
            if loaded > 8:
                self.opaque("files that load each other are nested too deep", f)
                break
            self._worktree_loads = loaded + 1
            try:
                for tail in ("", ".js", "/index.js"):
                    self.judge_script(static_word(f + tail), st, depth, "js", "the script loads another file:")
            finally:
                self._worktree_loads = loaded
        if computed and not self.raw_deny(self.worktree_strings(js, st, depth)):
            self.opaque("the script %s" % computed[0][0], computed[0][1])

    def worktree_strings(self, js, state, depth):
        """The strings of a worktree script that computes a command: what one of them is refused
        for is refused all the same (they may be the command). Messages are not commands."""
        lits = []
        for s in js.streams:
            for i, t in enumerate(s):
                if t[0] in ("str", "tpl") and [x[1] for x in s[max(0, i - 4):i]][:2] != ["console", "."]:
                    lits.append(t[1] if t[0] == "str" else "".join(p if isinstance(p, str) else "${w_computed}" for p in t[1]))
        n = len(self.findings)
        for lit in [x for x in lits if " " in x.strip()][:200]:
            try:
                parse_command(lit)
            except ParseError:
                continue
            self.analyze_text(lit, state.copy(), depth + 1)
        self.findings[n:] = [f for f in self.findings[n:] if f[0] == "deny"]
        return "\n".join(lits)
