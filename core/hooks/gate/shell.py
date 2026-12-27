"""The shell lexer and simple-command normalisation.

`Lexer` turns a command line into `Seg`s (simple commands with their words, redirections,
heredocs and separators) the way a POSIX shell / bash would: quotes, escapes, `$(…)`,
backticks, `<(…)`, subshells, comments, heredocs, brace expansion. `command_prefix` then
establishes the command position: it drops what runs in front of the real command (`VAR=val`,
`env`, `sudo`, `nice`, `timeout`, …), from one option table per wrapper.
"""

import os
import re

from .runtime import fold, home_dir

# ── lexer ────────────────────────────────────────────────────────────────────
DYN = "\x00"   # stands for a run-time expansion inside a word's value
# The work budget of one text: beyond it the gate does not judge (ParseError ⇒ unsure) rather
# than spend the hook's time limit.
MAX_WORDS = 50000
MAX_SEGS = 25000


class ParseError(Exception):
    pass


class Word(object):
    __slots__ = ("value", "raw", "dynamic", "glob", "quoted", "substs", "split", "alts", "elems", "maths", "gives")

    def __init__(self, value="", raw=""):
        self.value = value
        self.raw = raw
        self.dynamic = False
        self.glob = False
        self.quoted = False
        self.substs = []      # inner command lists ($(…), `…`, <(…))
        self.split = False    # holds an unquoted run-time expansion (field splitting applies)
        self.alts = None      # the words an unquoted brace expansion makes of this one
        self.elems = None     # the element words of `name=( … )`
        self.maths = []       # the arithmetic it runs (`$((…))`, `${x:…}`, a subscript): math_text
        self.gives = []       # (variable, text) it gives a value (`${x:=…}`); None: one it computes

    @property
    def head(self):
        return self.value.split(DYN, 1)[0]

    def __repr__(self):
        return "Word(%r)" % self.raw


def static_word(v):
    return Word(v, v)


def static_basename(w):
    """The program a run-time command name runs, when only its directory is computed:
    `"$S/smoke.sh"` runs `smoke.sh`. None when the basename itself is computed, a glob, or the
    word is unquoted (field splitting could make the command name any word)."""
    if w.split or w.glob:
        return None
    tail = w.value.split(DYN)[-1]
    if "/" not in tail:
        return None
    base = tail.rsplit("/", 1)[1]
    return base or None


APPENDED_RAW = "$…"


def wildcard_word():
    """The words a command receives at run time after the ones written (`xargs rm` + the
    names it reads): any number of words, each one possibly an option."""
    w = Word(DYN, APPENDED_RAW)
    w.dynamic = True
    w.split = True
    return w


def is_appended(w):
    return w.dynamic and w.raw == APPENDED_RAW


# ── variables the gate resolves itself ────────────────────────────────────────
# $HOME and $CLAUDE_CONFIG_DIR are the user's own environment, inherited alike by this hook and
# by the agent's Bash tool: a command can't choose them without assigning them, so the lexer
# expands them statically (`"$HOME/.claude/…/kanban-move.cjs"` is that literal path). A text that
# names one of them other than as `$NAME`/`${NAME}`/`${NAME-…}`/`${NAME:-…}` — even spelled
# with quotes or escapes (`HO\ME=…`, `HO""ME=…`) — or that uses any builtin able to assign a
# variable whose name the gate can't read (`export`, `declare`, `read`, `printf -v`, `eval`,
# `source`, `let`, …) keeps them all run-time expansions — see `rebound_vars`. A value with
# blanks, glob characters, quotes or `$` is never resolved (it would split or expand again).
STATIC_VARS = ("HOME", "CLAUDE_CONFIG_DIR")
# Also never trusted by self-protection's `known_text` once the command may rebind them.
KNOWN_VARS = STATIC_VARS + ("CLAUDE_PROJECT_DIR", "PWD")
REBINDERS_RE = re.compile(
    r"(?<![A-Za-z0-9_./-])(export|declare|typeset|local|readonly|read|readarray|mapfile|eval|"
    r"source|let|getopts|unset)(?![A-Za-z0-9_./-])"
    r"|(?:^|[;&|(\n{]|\b(?:then|do|else|command|builtin|exec)\s)[^\S\n]*\.(?=\s)")     # (a line starts anew: no square on a run of them)
PRINTF_RE = re.compile(r"(?<![A-Za-z0-9_./-])printf\b")
PRINTF_V_RE = re.compile(r"\s-v")


def printf_assigns(text):
    """Does `text` hold a `printf … -v` (which assigns a variable)? Read command by command,
    one search each: a pattern that looks for `-v` after every `printf` takes a time that
    grows with the square of a long command."""
    if "printf" not in text or "-v" not in text:
        return False
    for chunk in re.split(r"[\n;&|]", text):
        m = PRINTF_RE.search(chunk)
        if m and PRINTF_V_RE.search(chunk, m.end()):
            return True
    return False
SAFE_VALUE_RE = re.compile(r"^[^\s*?\[\]$`'\"\\{}]*$")


def static_env():
    """{name: value} for the variables the lexer may expand; value None = known to be unset."""
    env = {}
    for name in STATIC_VARS:
        v = os.environ.get(name)
        if v is None and name == "HOME":
            v = home_dir()
            if v == "~":
                continue
        if v is not None:
            v = v.replace("\\", "/")        # a Windows value would read as shell escapes
            if not SAFE_VALUE_RE.match(v):
                continue
        env[name] = v
    return env


def rebound_vars(text, names):
    """The names in `names` that `text` may assign: all of them when it uses a builtin that
    assigns by a computed name (REBINDERS_RE), else those it names other than as a plain
    expansion — quotes and backslashes removed first, so `HO\\ME=` and `HO""ME=` count."""
    if REBINDERS_RE.search(text) or printf_assigns(text):
        return set(names)
    flat = re.sub(r"[\\'\"]", "", text)
    out = set()
    for name in names:
        for m in re.finditer(r"(?<![A-Za-z0-9_])%s(?![A-Za-z0-9_])" % name, flat):
            before, after = flat[:m.start()], flat[m.end():]
            if before.endswith("$"):
                continue
            if before.endswith("${") and re.match(r"(\}|:?-)", after):
                continue
            out.add(name)
            break
    return out


BRACE_HEAD_RE = re.compile(r"[!#]?(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])?(?:\[[^\]]*\])?")
# (zsh's flags, `#`/`!` and its `^=~`, the name)
BRACE_NAME_RE = re.compile(r"^(\([^)]*\))?([!#^=~+]*)([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*])?")
BRACE_VAR_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)(?:(:?-)(.*))?$", re.S)


# ── brace expansion ───────────────────────────────────────────────────────────
# `a{b,c}` and `{1..3}` are rewritten by the shell into separate words before anything else is
# expanded, so the lexer does the same: each word is then judged as written. Above BRACE_MAX
# words the result is one run-time word that may be any words.
B_OPEN, B_CLOSE, B_COMMA = 0, 1, 2      # an unquoted `{`, `}`, `,` in a word's characters
BRACE_CHARS = "{},"
BRACE_MAX = 1024
SEQ_RE = re.compile(r"^(?:(-?[0-9]{1,15})\.\.(-?[0-9]{1,15})|([A-Za-z])\.\.([A-Za-z]))"
                    r"(?:\.\.(-?[0-9]{1,15}))?$")


def brace_sequence(body):
    """The items of `{1..5}`, `{a..e}`, `{01..10..2}`: a list of strings; None when `body` is
    not a sequence; False when it has more than BRACE_MAX items."""
    m = SEQ_RE.match(body)
    if not m:
        return None
    step = abs(int(m.group(5))) if m.group(5) else 1
    step = step or 1
    if m.group(1) is not None:
        a, b = int(m.group(1)), int(m.group(2))
    else:
        a, b = ord(m.group(3)), ord(m.group(4))
    if abs(b - a) // step + 1 > BRACE_MAX:
        return False
    nums = list(range(a, b + 1, step)) if a <= b else list(range(a, b - 1, -step))
    if m.group(1) is None:
        return [chr(x) for x in nums]
    width = 0
    for t in (m.group(1), m.group(2)):
        if len(t.lstrip("-")) > 1 and t.lstrip("-").startswith("0"):
            width = max(len(m.group(1)), len(m.group(2)))
    if not width:
        return [str(x) for x in nums]
    return ["-" + str(-x).zfill(width - 1) if x < 0 else str(x).zfill(width) for x in nums]


def brace_expand(items):
    """`items`: a word's raw characters, its unquoted `{`, `}`, `,` given as B_OPEN, B_CLOSE,
    B_COMMA. Returns the list of expansions (lists of the same kind), in the shell's order —
    [items] when nothing expands — or None above BRACE_MAX words."""
    n = len(items)
    i = 0
    while i < n:
        if items[i] != B_OPEN or isinstance(items[i], str):
            i += 1
            continue
        d = 0
        commas = []
        j = i
        while j < n:
            c = items[j]
            if not isinstance(c, str):
                if c == B_OPEN:
                    d += 1
                elif c == B_CLOSE:
                    d -= 1
                    if d == 0:
                        break
                elif d == 1:
                    commas.append(j)
            j += 1
        alts = None
        if j < n:
            if commas:
                cuts = [i] + commas + [j]
                alts = [items[cuts[k] + 1:cuts[k + 1]] for k in range(len(cuts) - 1)]
            elif all(isinstance(c, str) for c in items[i + 1:j]):
                seq = brace_sequence("".join(items[i + 1:j]))
                if seq is False:
                    return None
                if seq is not None:
                    alts = [list(x) for x in seq]
        if alts is None:
            i += 1              # `{a}`, `{`: ordinary characters
            continue
        post = brace_expand(items[j + 1:])
        if post is None:
            return None
        out = []
        for a in alts:
            mid = brace_expand(a)
            if mid is None:
                return None
            for x in mid:
                for y in post:
                    out.append(items[:i] + x + y)
                    if len(out) > BRACE_MAX:
                        return None
        return out
    return [items]


# ── arithmetic ────────────────────────────────────────────────────────────────
# `$((…))`, `((…))`, `$[…]`, `${x:…}`, a subscript, `let` and the operands of a few builtins are
# expressions, and an expression assigns: `NAME=`, `NAME+=`, `NAME++` — a variable named in it
# too, when its own text is an expression. The lexer keeps each one as `math_text` leaves it.
MATH_VAR_RE = re.compile(r"\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})")
MATH_SET_RE = re.compile(r"(?<![\w$\x00])([\w$\x00]*) ?(?:(?:\*\*|<<|>>|&&|\|\||\^\^|[-+*/%&|^])=(?!=)|"
                         r"(?<![=!<>])=(?!=)|\+\+|--)")
MATH_STEP_RE = re.compile(r"(?:\+\+|--) ?([\w$\x00]+)")
MATH_NAME_RE = re.compile(r"[A-Za-z_]\w*")
MATH_PAREN_RE = re.compile(r"\( ?([\w$\x00]+) ?\)")
SUBSCRIPT_RE = re.compile(r"\[[^\[\]]*\]")
SUBSCRIPT_MAX = 400         # characters read ahead for the `]` of a subscript
VAR_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
# a value that is more than a number or a name when an expression reads it
MATH_VALUE_RE = re.compile(r"[=\[$`]|\+\+|--")


def closing(s, i, limit=None):
    """The index of the bracket that closes the one at `s[i]`, or -1 (not before `limit`)."""
    a = s[i]
    b = {"(": ")", "{": "}", "[": "]"}[a]
    d = 0
    for j in range(i, len(s) if limit is None else min(len(s), limit)):
        if s[j] == a:
            d += 1
        elif s[j] == b:
            d -= 1
            if not d:
                return j
    return -1


def math_text(raw):
    """An expression without its quotes and blanks; a variable is `$name`, any other expansion
    (`$(…)`, `${…}`) is DYN: what runs in it is read on its own."""
    out = []
    open_ended = set()          # brackets no other one closes: not looked for twice
    i, n = 0, len(raw)
    while i < n:
        c = raw[i]
        if c == "$":
            m = MATH_VAR_RE.match(raw, i)
            if m:
                out.append("$" + (m.group(1) or m.group(2)))
                i = m.end()
                continue
            b = raw[i + 1:i + 2]
            if b in ("(", "{", "[") and b not in open_ended:
                j = closing(raw, i + 1)
                if j > 0:
                    out.append(DYN)
                    i = j + 1
                    continue
                open_ended.add(b)
        elif c == "`":
            j = raw.find("`", i + 1)
            if j > 0:
                out.append(DYN)
                i = j + 1
                continue
        elif c in "\\'\"":
            i += 1
            continue
        out.append(c)
        i += 1
    return re.sub(r"\s+", " ", "".join(out))


def math_sets(text):
    """The variables an expression (math_text) assigns; None among them: one computed at run
    time (`$n=1`)."""
    out = set()
    for _ in range(20):
        for rx in (MATH_SET_RE, MATH_STEP_RE):
            for m in rx.finditer(text):
                if VAR_NAME_RE.match(m.group(1)):
                    out.add(m.group(1))
                elif "$" in m.group(1) or DYN in m.group(1):
                    out.add(None)
        # `a[i]=1` assigns `a`, and in zsh `(a) = 1` too
        inner = re.sub(" +", " ", MATH_PAREN_RE.sub(r" \1 ", SUBSCRIPT_RE.sub("", text)))
        if inner == text:
            return out
        text = inner
    return out | {None}


class Redir(object):
    __slots__ = ("op", "fd", "target")

    def __init__(self, op, fd, target):
        self.op, self.fd, self.target = op, fd, target


class Heredoc(object):
    __slots__ = ("body", "quoted", "substs", "maths", "gives")

    def __init__(self, body, quoted, run):
        self.body, self.quoted = body, quoted
        self.substs, self.maths, self.gives = run.substs, run.maths, run.gives


class Seg(object):
    __slots__ = ("words", "redirs", "sep", "heredocs", "subshell", "funcdef", "start", "end",
                 "src", "noscan", "nres", "in_test", "group", "fed", "outer", "maths", "ps")

    def __init__(self, src, start, subshell):
        self.words = []
        self.redirs = []
        self.sep = None
        self.heredocs = []
        self.subshell = subshell
        self.funcdef = False
        self.start = start
        self.end = start
        self.src = src
        self.noscan = False     # built from the later words of a command (analyze.py follow_words)
        self.nres = 0           # lexer: how many reserved words (`if`, `!`, `{`, …) lead the words
        self.in_test = False    # lexer: inside `[[ … ]]`, its `]]` not read yet
        self.group = ()         # the subshells `( … )` this command is in, outermost first (ids)
        self.fed = None         # (segment, invocation, known to the letter) of what its input is piped from
        self.outer = None       # the segment that closes the group or block around it and redirects its input
        self.maths = []         # the `((…))` commands that ran just before it: math_text
        self.ps = None          # what it was written as, when it was read from PowerShell (PsCmd)

    @property
    def text(self):
        return self.src[self.start:self.end].strip()


REDIR_OPS = ("&>>|", "&>>!", "&>>", "&>|", "&>!", "&>", "<<<", "<<-", "<<", "<>", "<&", "<",
             ">>&|", ">>&!", ">>&", ">>|", ">>!", ">>", ">&|", ">&!", ">&", ">|", ">!", ">")
# zsh's forced-write spellings (`>!`, `>>|`, `&>!`, …) and `>>&`, as the operator both shells share
REDIR_SAME = {"&>>|": "&>>", "&>>!": "&>>", "&>|": "&>", "&>!": "&>", ">>&|": "&>>",
              ">>&!": "&>>", ">>&": "&>>", ">>|": ">>", ">>!": ">>", ">&|": ">&", ">&!": ">&",
              ">!": ">|"}
EXT_GLOB_RE = re.compile(r"^[A-Za-z0-9_.*?|\[\]!^,@+~/()-]*$")
# zsh glob qualifiers that run nothing: file types, nullglob, dot files, an order, a subscript
GLOB_QUAL_RE = re.compile(r"\((?:[NDn.@/*^-]|[oO][nLlamcd]|\[-?[0-9]+(?:,-?[0-9]+)?\])+\)(?=[\s;&|)<>]|$)")

SIMPLE_ESC = {"n": "\n", "t": "\t", "r": "\r", "a": "\a", "b": "\b", "e": "\x1b", "E": "\x1b",
              "f": "\f", "v": "\v", "\\": "\\", "'": "'", '"': '"', "?": "?"}


# an escape of `$'…'` that bash and zsh do not read alike: zsh drops the backslash of one it does not know
ANSI_ODD_RE = re.compile(r"\\(?:[abeEfnrtv0-7\\'\"?]|x[0-9a-fA-F]|[uU][0-9a-fA-F]|(.))", re.S)
ANSI_SPAN_RE = re.compile(r"\$'(?:[^'\\]|\\.)*'", re.S)


def zsh_ansi(text):
    """`text` with each `$'…'` written as zsh reads it (`$'\\-f'` is `-f`; bash keeps the backslash)."""
    if "$'" not in text or "\\" not in text:
        return text
    return ANSI_SPAN_RE.sub(lambda m: "$'" + ANSI_ODD_RE.sub(
        lambda e: e.group(1) if e.group(1) and e.group(1) not in "xuUCM" else e.group(), m.group()[2:]), text)


def ansi_c(s):
    """The value of `$'…'`. A NUL (`\\0`, `\\x00`, `\\c@`) is kept as it is: bash cuts the word
    there and zsh keeps it, so the word is not a literal either way. The bytes of `\\xef\\xac\\x82`
    are read together, as the UTF-8 character they spell."""
    def byte(b):
        return chr(b) if b < 0x80 else chr(0xDC00 + b)
    out = []
    i = 0
    n = len(s)
    while i < n:
        c = s[i]
        if c != "\\" or i + 1 >= n:
            out.append(c)
            i += 1
            continue
        d = s[i + 1]
        i += 2
        if d in SIMPLE_ESC:
            out.append(SIMPLE_ESC[d])
        elif d == "x":
            m = re.match(r"[0-9a-fA-F]{1,2}", s[i:])
            if m:
                out.append(byte(int(m.group(), 16)))
                i += len(m.group())
            else:
                out.append("\\x")
        elif d in "uU":
            m = re.match(r"[0-9a-fA-F]{1,%d}" % (8 if d == "U" else 4), s[i:])
            if m:
                try:
                    out.append(chr(int(m.group(), 16)))
                except (ValueError, OverflowError):
                    pass                # beyond U+10FFFF: no character, never an exception
                i += len(m.group())
            else:
                out.append("\\" + d)
        elif d in "01234567":
            m = re.match(r"[0-7]{1,3}", s[i - 1:])
            out.append(byte(int(m.group(), 8) & 0xFF))
            i += len(m.group()) - 1
        elif d == "c" and i < n:
            out.append(chr(ord(s[i]) & 0x1F))
            i += 1
        else:
            out.append("\\" + d)
    text = "".join(out)     # a NUL stays: the caller makes the word non-literal (it is DYN)
    return re.sub("[\udc80-\udcff]+", lambda m: m.group().encode("ascii", "surrogateescape")
                  .decode("utf-8", "surrogateescape"), text)


class Lexer(object):
    """Just enough of the POSIX/bash grammar to find every simple command and its words."""

    def __init__(self, src, env=None, budget=None):
        self.s = src
        # words and segments read so far; is every expansion plain (PLAIN_BRACE_RE)?
        self.budget = [0, 0, True] if budget is None else budget
        self.n = len(src)
        self.i = 0
        self.pending = []      # heredocs waiting for the end of the line
        self.depth = 0         # $( … ) nesting, for `EOF)` heredoc ends
        self.env = env or {}   # variables expanded statically (static_env)
        self.no_brace = False  # lexing one result of a brace expansion: it expands no further
        self.groups = [0]      # the last subshell id given (shared with nothing: one text)
        self.maths = []        # the `((…))` read since the last command: the next one runs after them

    def odd(self):
        """An expansion was read that may do more than give a text: nothing in this call is approved
        without asking (parse_plain)."""
        self.budget[2] = False

    def peek(self, k=0):
        j = self.i + k
        return self.s[j] if j < self.n else ""

    def parse(self):
        segs = self.parse_list(None, False)
        return segs

    def _push(self, segs, seg, sep):
        seg.sep = sep
        seg.end = self.i
        if not (seg.words or seg.redirs) and sep is not None and segs and segs[-1].sep is None:
            # `( … ) | cmd`, `( … ) && cmd`: the operator after a subshell joins its last command
            segs[-1].sep = sep
        if seg.words or seg.redirs:
            seg.maths, self.maths = self.maths, []
            segs.append(seg)
            self.budget[1] += 1
            if self.budget[1] > MAX_SEGS:
                raise ParseError("more than %d commands in one call" % MAX_SEGS)

    @staticmethod
    def _add(seg, w):
        """Append a word, keeping count of the reserved words that lead the segment and of an
        open `[[` (what the grammar needs to know, without re-reading the words each time)."""
        if not w.quoted:
            if seg.nres == len(seg.words):
                if w.value in RESERVED_SKIP:
                    seg.nres += 1
                elif w.value == "[[":
                    seg.in_test = True
            elif w.value == "]]":
                seg.in_test = False
        seg.words.append(w)

    def parse_list(self, closer, subshell):
        before = self.maths
        self.maths = list(before)
        try:
            return self._parse_list(closer, subshell)
        finally:
            self.maths = before         # (what a subshell assigns stays in it)

    def _parse_list(self, closer, subshell):
        segs = []
        seg = Seg(self.s, self.i, subshell)
        cases = []      # one entry per open `case … in`: True while a pattern is expected
        while True:
            if self.i >= self.n:
                if closer:
                    raise ParseError("unterminated `(` or `$(`")
                self._push(segs, seg, None)
                return segs
            c = self.s[self.i]
            if c == "\\" and self.peek(1) == "\n":
                self.i += 2
                continue
            if c in " \t":
                self.i += 1
                continue
            if c == "#":
                j = self.s.find("\n", self.i)
                self.i = self.n if j < 0 else j
                continue
            if c == "\n":
                self.i += 1
                self._push(segs, seg, "\n")
                self._read_heredocs()
                seg = Seg(self.s, self.i, subshell)
                continue
            if cases and cases[-1] and not seg.words and not seg.redirs:
                # a `case` clause: `pat | pat )` — or the `esac` that closes it
                if re.match(r"esac(?=[\s;&|)]|$)", self.s[self.i:]):
                    cases.pop()
                    seg.words.append(self.read_word())
                    continue
                else:
                    marker = self._case_pattern(seg)
                    if marker is not None:
                        segs.append(marker)
                    cases[-1] = False
                    seg = Seg(self.s, self.i, subshell)
                    continue
            if c == ";" and cases and not cases[-1] and self.peek(1) in (";", "&"):
                # `;;`, `;&`, `;;&` end a case clause: a pattern comes next
                self._push(segs, seg, ";")
                self.i += 2
                if self.peek() == "&":
                    self.i += 1
                cases[-1] = True
                seg = Seg(self.s, self.i, subshell)
                continue
            if c in "()|&<>" and seg.in_test:
                # inside `[[ … ]]` these are operators of the test, not shell syntax — but a
                # process substitution still runs
                if c in "<>" and self.peek(1) == "(":
                    seg.words.append(self._procsub())
                    continue
                start = self.i
                while self.i < self.n and self.s[self.i] in "()|&<>":
                    self.i += 1
                seg.words.append(static_word(self.s[start:self.i]))
                continue
            if c == ";":
                self.i += 1
                while self.peek() in (";", "&"):
                    self.i += 1
                self._push(segs, seg, ";")
                seg = Seg(self.s, self.i, subshell)
                continue
            if c == "&":
                if self.peek(1) == "&":
                    self.i += 2
                    self._push(segs, seg, "&&")
                elif self.peek(1) == ">":
                    self._redir(seg, None)
                    continue
                else:
                    self.i += 1
                    self._push(segs, seg, "&")
                seg = Seg(self.s, self.i, subshell)
                continue
            if c == "|":
                if self.peek(1) == "|":
                    self.i += 2
                    self._push(segs, seg, "||")
                elif self.peek(1) == "&":
                    self.i += 2
                    self._push(segs, seg, "|&")
                else:
                    self.i += 1
                    self._push(segs, seg, "|")
                seg = Seg(self.s, self.i, subshell)
                continue
            if c in "<>":
                if self.peek(1) == "(":
                    seg.words.append(self._procsub())
                    continue
                self._redir(seg, None)
                continue
            if c == "!" and self.peek(1) == "(" and not seg.redirs and seg.nres == len(seg.words):
                # `!(cmd)` in command position: `(` ends the word, so this is `! (cmd)`
                self._add(seg, static_word("!"))
                self.i += 1
                continue
            if c == "(":
                if seg.words and not seg.redirs and seg.nres == len(seg.words):
                    # `do (…)`, `then (…)`, `! (…)`: a subshell after a reserved word
                    self._push(segs, seg, None)
                    seg = Seg(self.s, self.i, subshell)
                if not seg.words and not seg.redirs:
                    self.i += 1
                    if self.peek() == "(":          # (( arithmetic )) — or `( (cmd); … )`
                        self.i += 1
                        w = Word(DYN, "((")
                        w.dynamic = True
                        if self._scan_arith(w):
                            self.odd()                  # (a command, not a word that is given a number)
                            self.maths = self.maths + w.maths
                            if w.substs:
                                # its command substitutions run: a segment of its own, headed
                                # by a reserved word so that it is walked and never judged
                                m = Seg(self.s, self.i, subshell)
                                m.words = [static_word("in"), w]
                                m.sep = ";"
                                m.end = self.i
                                segs.append(m)
                            continue
                        self.i -= 1
                    inner = self.parse_list(")", True)
                    self.groups[0] += 1
                    for s_in in inner:
                        s_in.group = (self.groups[0],) + s_in.group
                    segs.extend(inner)
                    seg = Seg(self.s, self.i, subshell)
                    continue
                if (self.peek(1) == "(" and len(seg.words) == seg.nres + 1
                        and not seg.words[-1].quoted and seg.words[-1].value == "for"):
                    # `for (( init; test; step ))`: the header is arithmetic
                    w = Word(DYN, "((")
                    w.dynamic = True
                    self.i += 2
                    if not self._scan_arith(w):
                        raise ParseError("unexpected `(`")
                    self.odd()
                    seg.words.append(w)
                    continue
                fwords = seg.words[1:] if (seg.words and not seg.words[0].quoted
                                           and seg.words[0].value == "function") else seg.words
                if self.peek(1) == ")" and len(fwords) == 1:
                    self.i += 2
                    seg.funcdef = True
                    continue
                raise ParseError("unexpected `(`")
            if c == ")":
                if closer == ")":
                    self.i += 1
                    self._push(segs, seg, None)
                    return segs
                raise ParseError("unexpected `)`")
            w = self.read_word()
            if self.peek() in ("<", ">") and w.raw.isdigit():
                self._redir(seg, w.raw)
                continue
            if self.peek() in ("<", ">") and re.match(r"^\{[A-Za-z_][A-Za-z0-9_]*\}\Z", w.raw):
                w.gives.append((w.raw[1:-1], DYN))      # `{fd}> file` gives `fd` the descriptor's number
                self.odd()
            for w in (w.alts if w.alts is not None else (w,)):
                if (w.value == "{" and not w.quoted and not w.dynamic and len(seg.words) > seg.nres
                        and not seg.funcdef and not seg.in_test
                        and seg.words[0].value not in ("function", "coproc")):
                    # zsh's short forms `while cond { … }`, `if cond { … }`: a `{` behind a
                    # command opens a body. (bash hands it to the command as a word: read as a
                    # body all the same, what it holds is judged.)
                    self._push(segs, seg, ";")
                    seg = Seg(self.s, self.i - 1, subshell)
                self._add(seg, w)
                nhead = len(seg.words) - seg.nres
                if cases and not cases[-1] and nhead == 1 and not w.quoted and w.value == "esac":
                    cases.pop()
                elif (nhead == 3 and not w.quoted and w.value == "in"
                      and not seg.words[-3].quoted and seg.words[-3].value == "case"):
                    # `case WORD in`: the header is its own (ignored) segment; clauses follow
                    self._push(segs, seg, ";")
                    cases.append(True)
                    seg = Seg(self.s, self.i, subshell)

    def _case_pattern(self, seg):
        """Read one `case` clause pattern up to and including its `)`. Returns a segment
        holding the pattern words when they run command substitutions (it starts with the
        reserved word `in`, so it is walked for those and never judged as a command)."""
        words = []
        if self.peek() == "(":
            self.i += 1
        while True:
            while self.peek() in (" ", "\t", "\n") and self.i < self.n:
                self.i += 1
            if self.peek() == "\\" and self.peek(1) == "\n":
                self.i += 2
                continue
            c = self.peek()
            if not c:
                raise ParseError("unterminated `case` pattern")
            if c == ")":
                self.i += 1
                break
            if c == "|":
                self.i += 1
                continue
            if c in ";&<>(":
                raise ParseError("unexpected `%s` in a `case` pattern" % c)
            start = self.i
            w = self.read_word()
            if self.i == start:
                raise ParseError("unexpected `%s` in a `case` pattern" % c)
            words.append(w)
        if not any(w.substs or w.maths or w.gives for w in words):
            return None
        m = Seg(self.s, seg.start, seg.subshell)
        m.words = [static_word("in")] + words
        m.sep = ";"
        m.end = self.i
        return m

    def _procsub(self):
        """`<(…)` / `>(…)` at self.i: a run-time word that carries the inner command list."""
        start = self.i
        self.i += 2
        self.depth += 1
        self.odd()
        inner = self.parse_list(")", False)
        self.depth -= 1
        w = Word(DYN, self.s[start:self.i])
        w.dynamic = True
        w.substs.append(inner)
        return w

    def _redir(self, seg, fd):
        s, i = self.s, self.i
        for op in REDIR_OPS:
            if s.startswith(op, i):
                break
        self.i = i + len(op)
        blank = self.peek() in (" ", "\t")
        while self.peek() in (" ", "\t"):
            self.i += 1
        if self.i < self.n and self.peek() in "<>" and self.peek(1) == "(" and op[:2] != "<<":
            target = self._procsub()        # `> >(tee log)`, `< <(cmd)`
        elif self.i >= self.n or self.peek() in ";&|<>()\n":
            raise ParseError("missing redirection target after `%s`" % op)
        else:
            target = self.read_word()
        if op in ("<<", "<<-"):
            # The delimiter is the word as written, quotes removed: the shell expands nothing in
            # it. One that holds `$` or a backtick is not followed (`<<$X` ends at a line `$X`).
            if DYN in target.value or "$" in target.raw or "`" in target.raw:
                raise ParseError("a heredoc delimiter with `$` or a backtick")
            if "\\\n" in target.raw:
                raise ParseError("a line continuation in a heredoc's delimiter")
            quoted = target.quoted or any(ch in target.raw for ch in "'\"\\")
            self.pending.append((target.value, op == "<<-", quoted, seg))
            seg.redirs.append(Redir(op, fd, target))
            return
        # a brace list in a target: bash refuses it, zsh writes every file it names
        targets = target.alts if target.alts is not None else (target,)
        for t in targets:
            seg.redirs.append(Redir(REDIR_SAME.get(op, op), fd, t))
        if op.endswith("!") and blank:
            # zsh reads `>! f` as a forced write to f; bash writes a file named `!` and hands
            # f to the command as an argument: both readings are kept
            seg.words.extend(targets)

    def _read_heredocs(self):
        while self.pending:
            delim, strip, quoted, seg = self.pending.pop(0)
            lines = []
            while self.i < self.n:
                j = self.s.find("\n", self.i)
                line = self.s[self.i:] if j < 0 else self.s[self.i:j]
                nxt = self.n if j < 0 else j + 1
                # the shell joins continued lines before it looks for the delimiter
                while not quoted and j >= 0 and (len(line) - len(line.rstrip("\\"))) % 2:
                    j = self.s.find("\n", nxt)
                    line = line[:-1] + (self.s[nxt:] if j < 0 else self.s[nxt:j])
                    nxt = self.n if j < 0 else j + 1
                cmp = line.lstrip("\t") if strip else line
                if cmp == delim:
                    self.i = nxt
                    break
                if self.depth and cmp.startswith(delim) and cmp[len(delim):].lstrip().startswith(")"):
                    if not self.s.startswith(line, self.i):
                        raise ParseError("a line continuation before a heredoc's delimiter")
                    # `EOF)` closing a $( … ) on the delimiter line — bash accepts it
                    self.i += len(line) - len(cmp) + len(delim)
                    break
                lines.append(line)
                self.i = nxt
            body = "\n".join(lines)
            run = Word() if quoted else expansions_in(body, self.env, self.budget)
            seg.heredocs.append(Heredoc(body, quoted, run))

    def _ext_glob(self, w, buf):
        """A pattern group glued to `?`, `*`, `+`, `@` or `!` (ksh/bash extglob, a zsh glob
        qualifier): part of a glob word. Only pattern characters are accepted — quotes, `$`,
        `:`, blanks or a leading `+` (zsh `(e:'code':)`, `(+cmd)` run code) stay unparsed."""
        s = self.s
        j = self.i
        d = 0
        while j < self.n:
            if s[j] == "(":
                d += 1
            elif s[j] == ")":
                d -= 1
                if d == 0:
                    break
            j += 1
        body = s[self.i + 1:j]
        if j >= self.n or body.startswith("+") or not EXT_GLOB_RE.match(body):
            raise ParseError("unexpected `(`")
        if "|" not in body and re.search(r"[e+]", body):
            self.odd()              # zsh may read qualifiers there, and `e.cmd.`, `+cmd` run a command
        # judged as `*`, which matches every name the group can match
        buf[-1] = "*"
        w.glob = True
        self.i = j + 1

    def _scan_arith(self, w):
        """self.i is just after `((` or `$((`. Bash's rule: this is arithmetic only when the
        `)` that closes the inner parenthesis is directly followed by the `)` that closes the
        outer one. Then the text is read (not skipped): its command substitutions are added
        to `w`, self.i ends after the `))`, and True is returned. Otherwise nothing is
        consumed and False is returned: the caller parses `( (…) … )` as commands."""
        s = self.s
        save = self.i
        plain = self.budget[2]
        cuts = []               # (start, end, the lists it runs) of each expansion
        t = Word()
        d = 2
        try:
            while self.i < self.n:
                c = s[self.i]
                if c == "\\":
                    self.i += 2
                    continue
                if c == "'":
                    j = s.find("'", self.i + 1)
                    if j < 0:
                        break
                    self.i = j + 1
                    continue
                if c == '"':
                    self.i += 1
                    self._read_dq(t, [], '"')
                    continue
                if c in "$`":
                    at, k = self.i, len(t.substs)
                    (self._read_dollar if c == "$" else self._read_backtick)(t, [], True)
                    cuts.append((at, self.i, t.substs[k:]))
                    continue
                self.i += 1
                if c == "(":
                    d += 1
                elif c == ")":
                    d -= 1
                    if d == 1:
                        if self.peek() == ")":
                            self.i += 1
                            self._runs(w, t)
                            w.maths.append(math_text(s[save:self.i - 2]))
                            if not plain_math(s, save, self.i - 2, cuts):
                                self.odd()
                            return True
                        break
        except ParseError:
            pass                    # not arithmetic as far as it can be read
        self.i = save
        self.budget[2] = plain
        return False

    @staticmethod
    def _runs(w, t):
        """What the expansions of `t`, a part of the word `w`, run and assign."""
        w.substs.extend(t.substs)
        w.maths.extend(t.maths)
        w.gives.extend(t.gives)

    def _subscript(self, w, at, to=""):
        """The subscript that opens at `at` is an expression — `to`: when what follows its `]`
        matches (`a[…]=`)."""
        j = closing(self.s, at, at + SUBSCRIPT_MAX)
        if j < 0:
            if self.n > at + SUBSCRIPT_MAX:
                w.gives.append((None, ""))  # (too far to look)
                self.odd()
        elif re.match(to, self.s[j + 1:j + 3]):
            w.maths.append(math_text(self.s[at + 1:j]))
            if to or not PLAIN_SUBSCRIPT_RE.match(self.s[at:j + 1]):
                self.odd()

    def _brace_sets(self, w, body):
        """What `${body}` itself assigns: `${x:=…}`, zsh's `${x::=…}`, and the expressions of a
        substring (`${x:…}`), of a subscript and of zsh's flags."""
        m = BRACE_NAME_RE.match(body)
        flags, name, rest = m.group(1) or "", m.group(3), body[m.end():]
        if flags:
            w.maths.append(math_text(flags[1:-1]))
        if name is None:                    # `${${x}[…]}`, `${"$(cmd)":…}`
            rest = rest.lstrip('"')
            if rest[:2] in ("${", "$("):
                rest = rest[closing(rest, 1) + 1:].lstrip('"')
        if rest.startswith("["):
            j = closing(rest, 0)
            w.maths.append(math_text(rest[1:j]))
            rest = rest[j + 1:] if j > 0 else ""
        if "e" in re.sub(r":[^:]*:", "", flags) or rest.startswith("@P"):
            w.gives.append((None, ""))      # (its value is expanded once more: it may be any text)
        eq = re.match(r":{0,2}=", rest)
        if eq and (name or m.group(2)):
            # (`${!n:=…}`, `${(P)n:=…}`: the variable `n` names)
            other = "P" in flags or m.group(2) == "!"
            w.gives.append((None if other else name, DYN if eq.group() == "::=" else rest[eq.end():]))
        elif rest.startswith(":") and rest[1:2] not in ("-", "+", "?"):
            w.maths.append(math_text(rest[1:]))

    def _scan_array(self, w):
        """self.i is on the `(` of `name=( … )`: read the element words up to the `)`, and add
        the substitutions they run to `w`."""
        self.i += 1
        while True:
            while self.i < self.n and self.s[self.i] in " \t\n":
                self.i += 1
            if self.i >= self.n:
                raise ParseError("unterminated `(`")
            c = self.s[self.i]
            if c == "\\" and self.peek(1) == "\n":
                self.i += 2
                continue
            if c == ")":
                self.i += 1
                return
            if c == "#":
                j = self.s.find("\n", self.i)
                self.i = self.n if j < 0 else j
                continue
            if c in "<>" and self.peek(1) == "(":
                el = self._procsub()
            else:
                at = self.i
                el = self.read_word()
                if self.i == at:
                    raise ParseError("unexpected `%s` in an array" % c)
                if c == "[":
                    self._subscript(w, at, r"\+?=")
            self._runs(w, el)
            if w.elems is not None:
                w.elems.extend(el.alts if el.alts is not None else (el,))

    def _scan_brace(self, w, in_dq):
        """self.i is on the `$` of `${…}`: read up to the closing `}` and return the text
        between the braces. Nothing in it is skipped: the command substitutions of a default
        or replacement word (`${x:-$(cmd)}`, `${x/$(cmd)/}`) are added to `w`."""
        s = self.s
        self.i += 2
        start = self.i
        t = Word()
        # inside double quotes (or a heredoc body), `'` quotes only in a pattern
        # (`"${x//'}'/}"`); in the word of `"${x:-it's}"` it is an ordinary character
        m = BRACE_HEAD_RE.match(s, self.i)
        sq = not in_dq or s[m.end():m.end() + 1] in ("#", "%", "/", "^", ",")
        while self.i < self.n:
            ch = s[self.i]
            if ch == "\\":
                self.i += 2
                continue
            if ch == "}":
                body = s[start:self.i]
                self.i += 1
                self._runs(w, t)
                self._brace_sets(w, body)
                if not PLAIN_BRACE_RE.match(body):
                    self.odd()
                return body
            if ch == "'" and sq:
                k = s.find("'", self.i + 1)
                if k < 0:
                    raise ParseError("unterminated quote in ${…}")
                self.i = k + 1
                continue
            if ch == '"':
                self.i += 1
                self._read_dq(t, [], '"')
                continue
            if ch == "$":
                self._read_dollar(t, [], not sq)
                continue
            if ch == "`":
                self._read_backtick(t, [], True)
                continue
            if ch in "<>" and self.peek(1) == "(" and not in_dq:
                self._runs(t, self._procsub())
                continue
            self.i += 1
        raise ParseError("unterminated ${…}")

    def read_word(self):
        self.budget[0] += 1
        if self.budget[0] > MAX_WORDS:
            raise ParseError("more than %d words in one call" % MAX_WORDS)
        w = Word()
        start = self.i
        buf = []
        s = self.s
        if s.startswith("~[", start):
            self.odd()                      # zsh asks a function of the user's for that folder
        plain_end = -1      # index just after the last unquoted ordinary character
        marks = []          # (offset in the raw word, B_OPEN|B_CLOSE|B_COMMA): unquoted `{` `}` `,`
        while self.i < self.n:
            c = s[self.i]
            if c in " \t\n":
                break
            if c in ";&|<>()":
                if c == "(" and buf and buf[-1].endswith("=") and plain_end == self.i:
                    if self.i - start == 1:
                        # zsh `=(cmd)`: the command runs, the word is a temporary file's name
                        self.odd()
                        self.i += 1
                        self.depth += 1
                        w.substs.append(self.parse_list(")", False))
                        self.depth -= 1
                        buf[-1] = ""
                    else:
                        w.elems = []
                        self._scan_array(w)     # `name=( … )`: its words are read, not skipped
                    buf.append(DYN)
                    w.dynamic = True
                    plain_end = -1
                    continue
                if c == "(" and plain_end == self.i and self.i > start and s[self.i - 1] in "?*+@!":
                    self._ext_glob(w, buf)      # `!(*.md)`, `@(a|b)`, zsh `*(.)`
                    plain_end = -1
                    continue
                if c == "(" and plain_end == self.i and w.glob:
                    # zsh: a glob qualifier that only filters or sorts (`*.sql(N)`, `*.log(.om[1])`)
                    m = GLOB_QUAL_RE.match(s, self.i)
                    if m:
                        self.i = m.end()
                        plain_end = -1
                        continue
                break
            if c == "\\":
                nx = self.peek(1)
                if nx == "\n":
                    self.i += 2
                    continue
                if nx:
                    buf.append(nx)
                w.quoted = True
                self.i += 2
                continue
            if c == "'":
                j = s.find("'", self.i + 1)
                if j < 0:
                    raise ParseError("unterminated single quote")
                buf.append(s[self.i + 1:j])
                w.quoted = True
                self.i = j + 1
                continue
            if c == '"':
                self.i += 1
                self._read_dq(w, buf, '"')
                w.quoted = True
                continue
            if c == "$":
                self._read_dollar(w, buf, False)
                continue
            if c == "`":
                self._read_backtick(w, buf, False)
                continue
            if c in "*?[":
                w.glob = True
                if c == "[" and VAR_NAME_RE.match(s[start:self.i]):
                    self._subscript(w, self.i, r"\+?=")
            elif c in BRACE_CHARS:
                marks.append((self.i - start, BRACE_CHARS.index(c)))
            buf.append(c)
            self.i += 1
            plain_end = self.i
        w.value = "".join(buf)
        w.raw = s[start:self.i]
        if w.glob and w.raw in ("[", "[["):
            w.glob = False              # the `test` command and the reserved word, not a pattern
        if marks and not self.no_brace:
            w.alts = self._brace_words(w, marks)
            if w.alts is not None:
                w.dynamic = True        # for a reader that takes the word unexpanded
        return w

    def _brace_words(self, w, marks):
        """The words the shell makes of `w` by brace expansion (`a{b,c}`, `{1..3}`), each lexed
        on its own — None when `w` holds none. Too many of them, or pieces that are not words
        on their own, give one run-time word that may be any words."""
        kinds = [k for _, k in marks]
        if B_OPEN not in kinds or B_CLOSE not in kinds:
            return None
        items = list(w.raw)
        for off, kind in marks:
            items[off] = kind
        found = brace_expand(items)
        if found is not None and len(found) == 1 and found[0] == items:
            return None
        out = []
        for a in found or ():
            text = "".join(c if isinstance(c, str) else BRACE_CHARS[c] for c in a)
            if not text:
                continue                # an empty unquoted word vanishes
            lx = Lexer(text, self.env, self.budget)
            lx.no_brace = True
            try:
                aw = lx.read_word()
            except ParseError:
                aw = None
            if aw is None or lx.i != lx.n:
                found = None
                break
            out.append(aw)
        if found is None:
            any_words = Word(DYN, w.raw)
            any_words.dynamic = True
            any_words.split = True
            any_words.substs, any_words.maths, any_words.gives = w.substs, w.maths, w.gives
            return [any_words]
        return out

    def _read_dq(self, w, buf, term):
        s = self.s
        while True:
            if self.i >= self.n:
                if term:
                    raise ParseError("unterminated double quote")
                return
            c = s[self.i]
            if term and c == term:
                self.i += 1
                return
            if c == "\\":
                nx = self.peek(1)
                if nx == "\n":
                    self.i += 2
                    continue
                if nx and nx in '$`"\\':
                    buf.append(nx)
                    self.i += 2
                    continue
                buf.append("\\")
                self.i += 1
                continue
            if c == "$":
                self._read_dollar(w, buf, True)
                continue
            if c == "`":
                self._read_backtick(w, buf, bool(term))
                continue
            buf.append(c)
            self.i += 1

    def _read_dollar(self, w, buf, in_dq):
        s = self.s
        nx = self.peek(1)
        if CUT_DOLLAR_RE.match(s, self.i):      # `$\<newline>(cmd)`: the shell reads `$(cmd)`
            raise ParseError("a line continuation inside an expansion")
        if nx == "(":
            self.i += 3
            if self.peek(-1) != "(" or not self._scan_arith(w):
                # `$(cmd)` — or `$((cmd); cmd)`, which is not arithmetic
                self.i -= 1
                self.depth += 1
                inner = self.parse_list(")", False)
                self.depth -= 1
                w.substs.append(inner)
            buf.append(DYN)
            w.dynamic = True
            w.split = w.split or not in_dq
            return
        if nx == "{":
            body = self._scan_brace(w, in_dq)
            known = self._static_brace(body)
            if known or (known is not None and in_dq):
                buf.append(known)
                return
            buf.append(DYN)
            w.dynamic = True
            # (`"${a[@]}"`, `"${@}"`, `"${@:2}"` are several words even inside quotes)
            w.split = w.split or not in_dq or bool(re.match(r"^!?(@|[A-Za-z_][A-Za-z0-9_]*\[@\])", body))
            return
        if nx == "'" and not in_dq:
            j = self.i + 2
            while j < self.n and s[j] != "'":
                j += 2 if s[j] == "\\" else 1
            if j >= self.n:
                raise ParseError("unterminated $'…'")
            val = ansi_c(s[self.i + 2:j])
            if any(m.group(1) for m in ANSI_ODD_RE.finditer(s, self.i + 2, j)):
                self.odd()
            if DYN in val:
                w.dynamic = True        # a NUL: not a literal word (see ansi_c)
            buf.append(val)
            w.quoted = True
            self.i = j + 1
            return
        if nx == '"' and not in_dq:
            self.i += 2
            self._read_dq(w, buf, '"')
            w.quoted = True
            return
        if nx and (nx.isalnum() or nx == "_"):
            j = self.i + 1
            if nx.isdigit():
                j += 1
            else:
                while j < self.n and (s[j].isalnum() or s[j] == "_"):
                    j += 1
            name = s[self.i + 1:j]
            self.i = j
            if not name.isascii():
                self.odd()                  # (a name in zsh, text in bash)
            if s[j:j + 1] == "[":
                self._subscript(w, j)       # (zsh reads one without braces)
            if self.env.get(name) or (name in self.env and in_dq):
                # (unquoted and empty, the word may vanish: left a run-time expansion)
                buf.append(self.env[name] or "")
                return
            buf.append(DYN)
            w.dynamic = True
            w.split = w.split or not in_dq
            return
        if nx and nx in "@*#?$!-":
            self.i += 2
            if self.peek() == "[" or (nx == "#" and re.match(r"(?:[@*#?$!-]|\w+)\[", s[self.i:self.i + SUBSCRIPT_MAX])):
                self.odd()                  # zsh: a subscript, of `$#name` and `$#?` too
            buf.append(DYN)
            w.dynamic = True
            w.split = w.split or not in_dq or nx == "@"     # `"$@"` is several words
            return
        if nx == "[":
            self._subscript(w, self.i + 1)  # `$[…]`, the old spelling of `$((…))`
            self.odd()
        elif nx and nx in "~=^+:":
            self.odd()                      # zsh: `$~x` reads the value as a pattern, `$=x`, `$^x`, `$+x`
        buf.append("$")
        self.i += 1

    def _static_brace(self, body):
        """The value of `${NAME}`, `${NAME-word}` or `${NAME:-word}` when NAME is a variable
        the gate resolves (static_env) and the default word is itself static; else None."""
        m = BRACE_VAR_RE.match(body)
        if not m or m.group(1) not in self.env:
            return None
        val = self.env[m.group(1)]
        op = m.group(2)
        if op is None:
            return val or ""
        if (val if op == ":-" else val is not None):
            return val
        word = m.group(3)
        for name in self.env:
            v = self.env[name] or ""
            word = word.replace("${%s}" % name, v)
            word = re.sub(r"\$%s(?![A-Za-z0-9_])" % name, lambda _m: v, word)
        if not re.match(r"^[A-Za-z0-9_./~@%+,:=-]*$", word):
            return None
        return word

    def _read_backtick(self, w, buf, in_dq):
        s = self.s
        j = self.i + 1
        inner = []
        while j < self.n:
            ch = s[j]
            if ch == "\\" and j + 1 < self.n and s[j + 1] in "`$\\":
                inner.append(s[j + 1])
                j += 2
                continue
            if ch == "`":
                break
            inner.append(ch)
            j += 1
        if j >= self.n:
            raise ParseError("unterminated backtick: inside double quotes a backquote runs a command — "
                             "put the pattern in single quotes, or use the Grep tool")
        self.i = j + 1
        w.substs.append(Lexer("".join(inner), self.env, self.budget).parse())
        buf.append(DYN)
        w.dynamic = True
        w.split = w.split or not in_dq


def expansions_in(text, env=None, budget=None):
    """What an unquoted heredoc body runs and assigns when it expands, as a word that holds it."""
    w = Word()
    budget = [0, 0, True] if budget is None else budget
    runs = "$(" in text or "`" in text
    if runs or "$" in text:
        try:
            Lexer(text, env, budget)._read_dq(w, [], None)
        except ParseError:
            if runs:
                raise               # what can't be read is not ignored
            w.gives.append((None, ""))
            budget[2] = False
    return w


def parse_command(text, env=None, budget=None):
    """The segments of `text`. A NUL can't reach a shell in an argument; a CRLF line end (and
    a carriage return that ends the text) is read as a line end — any other carriage return is
    an ordinary word character, as in bash and zsh. Only ParseError leaves the lexer."""
    text = text.replace("\x00", "").replace("\r\n", "\n")
    if text.endswith("\r"):
        text = text[:-1]
    try:
        return Lexer(text, env, budget).parse()
    except RuntimeError:            # RecursionError: nested deeper than the interpreter's stack
        raise ParseError("nested too deep")


# ── the expansions an approval may rest on ────────────────────────────────────
# A call is approved without asking only when each of its expansions is one of these, which give a
# text and do nothing else in bash and in zsh: `$NAME`, `$1`, `$?`…; `${NAME}`, `${#NAME}`, `${NAME[1]}`,
# `${NAME[@]}`; a default, an alternative, an error text, a removed or replaced pattern written in
# plain characters, `$NAME` and `${NAME}`; `${NAME:0:7}` in digits; `$(…)`, judged like the call; and
# `$((…))` over digits, `$?`, `$#`, `${#NAME}` and a `$(…)` that prints a number — no name: a variable's
# text is evaluated there. The lexer marks a call that holds any other one (Lexer.odd): what is not
# listed is not approved. A form is added here with what it does in both shells, never one refused.
_REF = r"\$[A-Za-z_][A-Za-z0-9_]*(?![A-Za-z0-9_\[])|\$\{[A-Za-z_][A-Za-z0-9_]*\}"
_LIT = r"[A-Za-z0-9_./@%+,:=~*? -]"
_WORD = r"(?:%s|%s)*" % (_LIT, _REF)
_PAT = r"(?:%s|[\[\]!^\"]|%s)*" % (_LIT, _REF)
_SUB = r"\[(?:-?[0-9]+|[@*])\]"
PLAIN_SUBSCRIPT_RE = re.compile(_SUB + r"\Z")
PLAIN_BRACE_RE = re.compile(
    r"(?:[#?$!]|#?(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*])(?:%s)?|"
    r"(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*])(?:%s)?"
    r"(?::?[-+?](?:%s|\"%s\"|'%s*')|(?:##?|%%%%?|//?[#%%]?)%s|:(?: ?-?[0-9]+)?(?::-?[0-9]+)?|\^\^?|,,?))\Z"
    % (_SUB, _SUB, _WORD, _WORD, _LIT, _PAT))
PLAIN_NUMBER_RE = re.compile(r"\$(?:[?#$]|\{(?:[?#$]|#[A-Za-z_][A-Za-z0-9_]*(?:\[[@*]\])?)\})\Z")
PLAIN_MATH_RE = re.compile(r"[\s0-9()+\-*/%&|^~?:,<>!=]*\Z")


# A line continuation is removed before the shell reads its tokens: after a blank it only goes on with the
# command; glued to something it can make one (`<\<newline>(cmd)`, `*\<newline>(e:'cmd':)`, `&\<newline>&`).
GLUED_LINE_RE = re.compile(r"(?<![ \t])\\\n")
CUT_DOLLAR_RE = re.compile(r"\$[@*#?$!-]?\\\n")


def parse_plain(text):
    """(the segments of `text`, whether every expansion in it is plain)."""
    budget = [0, 0, True]
    segs = parse_command(text, None, budget)
    return segs, budget[2] and not GLUED_LINE_RE.search(text)


def plain_math(s, start, end, cuts):
    """Is the expression `s[start:end]` made of digits, operators and numbers alone? `cuts`: its
    expansions."""
    out, at = [], start
    for a, b, substs in cuts:
        text = s[a:b]
        if not (PLAIN_NUMBER_RE.match(text) or text.startswith("$((")      # (that one is judged on its own)
                or (text[:2] == "$(" or text[:1] == "`") and len(substs) == 1 and prints_number(substs[0])):
            return False
        out += [s[at:a], "0"]
        at = b
    return bool(PLAIN_MATH_RE.match("".join(out) + s[at:end]))


def prints_number(segs):
    """Does the command list print integers and nothing else — each of its pipelines ends with
    `wc -l` (one count, of its input), `grep -c`, `date +%s`, `git rev-list --count` or `echo 0`?"""
    fed = None                  # does what the pipe brings hold integers only?
    for s in segs:
        num = number_seg(s, fed)
        if s.sep in ("|", "|&"):
            fed = num and s.sep == "|"
        elif not num or s.sep == "&":
            return False
        else:
            fed = None
    return bool(segs) and segs[-1].sep not in ("|", "|&")


GIT_COUNT_OPTS = {"--count", "--all", "--no-merges", "--merges", "--first-parent"}


def number_seg(s, fed):
    if s.subshell or s.funcdef or s.maths or any(w.dynamic or w.glob for w in s.words):
        return False
    for r in s.redirs:
        if not (r.op == "<" and r.fd is None
                or r.op == ">" and r.fd == "2" and r.target.value == "/dev/null" and not r.target.dynamic):
            return False
    v = [w.value for w in s.words]
    name, args = v[0] if v else "", v[1:]
    if name == "echo":
        return len(args) == 1 and args[0].isdigit()
    if name == "wc":
        return len(args) == 1 and args[0] in ("-l", "-c", "-w", "-m")
    if name == "date":
        return len(args) == 1 and re.match(r"\+(?:%[YmdHMSsju]|[0-9])+\Z", args[0]) is not None
    if name == "grep":
        k = 0
        while k < len(args) and re.match(r"-[ciEFvwx]+\Z", args[k]):
            k += 1
        rest = args[k:]
        return any("c" in a for a in args[:k]) and 1 <= len(rest) <= 2 and not any(a.startswith("-") for a in rest)
    if name == "tr":
        return bool(fed) and len(args) == 2 and args[0] == "-d"
    if name == "git":
        if args[:1] == ["-C"]:
            args = args[2:]
        opts = [a for a in args[1:] if a.startswith("-")]
        return args[:1] == ["rev-list"] and "--count" in opts and set(opts) <= GIT_COUNT_OPTS
    return False


def number_word(w):
    """Is the word one integer, written out or printed by an expansion?"""
    if not w.dynamic:
        return re.match(r"-?[0-9]+\Z", w.value) is not None
    raw = w.raw[1:-1] if len(w.raw) > 1 and w.raw[0] == w.raw[-1] == '"' else w.raw
    if w.value != DYN:
        return False
    if PLAIN_NUMBER_RE.match(raw) or raw.startswith("$(("):
        return True
    return (raw.startswith("$(") or raw.startswith("`")) and len(w.substs) == 1 and prints_number(w.substs[0])


# ── command normalisation ────────────────────────────────────────────────────
ASSIGN_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\+?=")   # `a=`, `a+=`, `a[0]=`
RESERVED_SKIP = {"if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "time"}
RESERVED_HEADER = {"for", "case", "select", "function", "done", "fi", "esac", "in", "}"}
GIT_ENV_VARS = {"GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"}
SHELLS = {"sh", "bash", "zsh", "dash", "ksh", "ash", "mksh", "fish", "yash", "posh",
          "rbash", "rzsh", "rksh", "csh", "tcsh"}
INTERP_RE = re.compile(r"^(python[0-9.]*|pythonw|pyw?|pypy[0-9.]*|node|nodejs|perl[0-9.]*|ruby|php|deno|bun)$")
# Interpreters that run a TypeScript/JavaScript file given as their first argument.
SCRIPT_INTERPS = {"tsx", "ts-node", "ts-node-esm"}


def cmd_name(v):
    b = fold(v.replace("\\", "/").rsplit("/", 1)[-1])
    if b.endswith(".exe"):
        b = b[:-4]
    return b


def is_assignment(w):
    return bool(ASSIGN_RE.match(w.raw))


def assigned_word(w):
    """The value of the assignment word `w` (`NAME=value`), as a word; None when the word
    assigns something else than one plain value (`a[0]=…`, `a+=…`, a name built at run time)."""
    name, eq, val = w.value.partition("=")
    if not eq or not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", name):
        return None
    t = Word(val, w.raw[len(name) + 1:] if w.raw.startswith(name + "=") else w.raw)
    t.dynamic = w.dynamic
    t.substs = w.substs
    t.split = w.split
    t.glob = w.glob
    return t


# Variables that say something about the output and nothing else: no program, code or file is chosen by one
HARMLESS_VAR_RE = re.compile(r"^(LC_[A-Z]+|LANG|LANGUAGE|TZ|NO_COLOR|FORCE_COLOR|COLUMNS|TERM|CI)=")
HARMLESS_VALUE_RE = re.compile(r"^(?:[A-Za-z0-9_][A-Za-z0-9_.,:@+/-]*)?$")


def harmless_assign(text):
    """Is `NAME=value` one of them with a plain value (`CI=1`, `LC_ALL=en_US.UTF-8`) — not a path?"""
    val = text.partition("=")[2]
    return bool(HARMLESS_VAR_RE.match(text) and HARMLESS_VALUE_RE.match(val)) and ".." not in val


MATH_TESTS = {"-eq", "-ne", "-lt", "-le", "-gt", "-ge"}
# The builtins that take a variable's name, and those that declare one
NAMING = {"read", "unset", "getopts", "mapfile", "readarray", "export", "declare", "typeset", "local", "readonly",
          "integer", "float"}
PRINTF_CONV_RE = re.compile(r"%(?:%|[-+ #0']*(\*|[1-9]\d*)?(?:\.(\*|\d+)?)?[hlLjzt]*([A-Za-z(]))")


def seg_math(seg):
    """(the expressions a command's words run, math_text; the (variable, text) pairs they set) —
    the `((…))` just before it included."""
    maths, gives = list(seg.maths), []
    for p in list(seg.words) + [r.target for r in seg.redirs] + seg.heredocs:
        maths += p.maths
        gives += p.gives
    return maths, gives


def printf_parts(args):
    """(the word that names the variable of `printf -v`, or None; the format; the operands)."""
    var, a = None, list(args)
    if a and not a[0].dynamic and a[0].value.startswith("-v"):
        var, a = (a[1:2] or [None])[0] if a[0].value == "-v" else static_word(a[0].value[2:]), \
            a[2 if a[0].value == "-v" else 1:]
    if a and a[0].value == "--":
        a = a[1:]
    return var, a[0] if a else None, a[1:]


def command_math(name, args):
    """The words of the builtin `name` it reads as expressions: `let`, `declare -i`, a number for
    `test` or `printf`, the subscript of a variable it is given — in bash or in zsh."""
    vals = [w.value for w in args]
    out, named = [], []
    if name == "let":
        out = vals
    elif name in ("test", "[", "[["):
        for k, v in enumerate(vals):
            if v in MATH_TESTS:
                out += vals[max(k - 1, 0):k] + vals[k + 1:k + 2]
            elif v == "-t":
                out += vals[k + 1:k + 2]
            elif v == "-v":
                named += vals[k + 1:k + 2]
    elif name == "printf":
        var, fmt, rest = printf_parts(args)
        named = [var.value] if var is not None else []
        rest = [w.value for w in rest]
        if fmt is not None and (fmt.dynamic or re.search(r"%\d+\$", fmt.value)):
            out = rest
        elif fmt is not None:
            number = []
            for m in PRINTF_CONV_RE.finditer(fmt.value):
                if m.group(3):
                    number += [True] * (m.group(1), m.group(2)).count("*") + [m.group(3) in "diouxXeEfFgGaA("]
            out = [v for k, v in enumerate(rest) if number and number[k % len(number)]]
    elif name in NAMING:
        named = vals
        if name in ("integer", "float") or any(re.match(r"^-[A-Za-z]*[iEF]", v) for v in vals):
            out = [v.partition("=")[2] for v in vals if "=" in v]
    for v in named:
        k = v.find("[")
        if k > 0 and VAR_NAME_RE.match(v[:k]):
            out.append(v[k + 1:closing(v, k)])
    return out


# (a width starts with no `0`: that is a flag. Read both ways, `%0A` repeated doubled the time at each one)
PRINTF_PLAIN_RE = re.compile(r"(?:[^%]|%(?:%|[-+ #0']*(?:[1-9][0-9]*)?(?:\.[0-9]*)?(?:hh?|ll?|[jzt])?[sbcqdiouxXeEfFgGaA]))*\Z", re.S)
PRINTF_ONE_RE = re.compile(r"%[-+ #0'0-9.hljzt]*([A-Za-z])")
TEST_UNARY = {"-" + flag for flag in "nzfdesrwxLhpSbcgkuGON"}
TEST_BINARY = {"=", "==", "!=", "<", ">", "=~", "-nt", "-ot", "-ef"}


def plain_builtin(name, args):
    """Does the builtin `name` only read its words? Some evaluate one as an expression (`[ x -eq 1 ]`,
    `printf %d x`, `test -v 'a[…]'`), or give a variable a value (`printf -v`, `%n`): approved are the
    forms written out below. True for any other command."""
    if name == "printf":
        a = args[1:] if args and args[0].value == "--" and not args[0].dynamic else args
        if not a or a[0].dynamic or a[0].glob or (a is args and a[0].value.startswith("-")):
            return False
        fmt = a[0].value
        # (the format is read again for the operands left over; an unquoted expansion may be several)
        takes = [c not in "sbcq" for c in PRINTF_ONE_RE.findall(fmt.replace("%%", ""))]
        return PRINTF_PLAIN_RE.match(fmt) is not None and (not any(takes) or all(
            number_word(w) or not (takes[k % len(takes)] or w.split or w.glob or w.alts) for k, w in enumerate(a[1:])))
    if name in ("test", "[", "[["):
        return plain_test(name, args)
    if name in NAMING:
        return name in ("export", "readonly", "declare", "typeset", "local") and not any(
            w.elems is not None or not re.match(r"(?:-[gprx]+|[A-Za-z_][A-Za-z0-9_]*(?:=.*)?)\Z", w.raw, re.S) for w in args)
    return name != "let"


def plain_test(name, args):
    a = list(args)
    if name != "test":
        a = a[:-1]                      # its `]`
    if name != "[[" and any(w.glob or (w.dynamic and w.split and not number_word(w)) for w in a):
        return False                    # (several words, an operator among them)
    joins = {"&&", "||", "(", ")"} if name == "[[" else {"-a", "-o"}
    parts = [[]]
    for w in a:
        if not w.dynamic and not w.quoted and w.value in joins:
            parts.append([])
        else:
            parts[-1].append(w)
    if name != "[[" and len(parts) > 1 and any(w.dynamic for w in a):
        return False                    # (`-a` may be an operand there)
    for p in parts:
        while p and p[0].value == "!" and not p[0].dynamic:
            p = p[1:]
        ops = [None if w.dynamic else w.value for w in p]
        if len(p) <= 1 or len(p) == 2 and ops[0] in TEST_UNARY or len(p) == 3 and ops[1] in TEST_BINARY:
            continue
        if len(p) == 2 and (ops[0] == "-t" and number_word(p[1])
                            or ops[0] == "-v" and VAR_NAME_RE.match(p[1].value)):
            continue
        if len(p) == 3 and ops[1] in MATH_TESTS and number_word(p[0]) and number_word(p[2]):
            continue
        return False
    return True


def is_flag_word(w):
    v = w.value
    return (not w.dynamic) and len(v) > 1 and v.startswith("-") and v != "--"


# ── what runs in front of the command ─────────────────────────────────────────
# One table per wrapper: (short options that take a value, long options that take a value,
# short flags, long flags, operands before the command). The command position is established
# from the table, never guessed: an option that is not in it makes the result `uncertain`, and
# the caller then trusts no word as "the command" (it looks at every later word).
PREFIX_OPTS = {
    "command": ("", (), "pvV", (), 0),
    "builtin": ("", (), "", (), 0),
    "exec": ("a", (), "cl", (), 0),
    "nice": ("n", ("adjustment",), "0123456789", (), 0),
    "time": ("of", ("output", "format"), "pvaqhl", ("portability", "verbose", "append", "quiet"), 0),
    "sudo": ("ugCDhprtUTR", ("user", "group", "close-from", "chdir", "host", "prompt", "role",
                             "type", "other-user", "command-timeout", "chroot"),
             "AbEeHiKklnPSsVvBN", ("askpass", "background", "preserve-env", "edit", "set-home",
                                   "login", "remove-timestamp", "reset-timestamp", "list",
                                   "non-interactive", "preserve-groups", "stdin", "shell",
                                   "validate", "bell", "no-update"), 0),
    "doas": ("uCa", (), "nsL", (), 0),
    "nohup": ("", (), "", (), 0),
    "setsid": ("", (), "cfw", ("ctty", "fork", "wait"), 0),
    "chronic": ("", (), "ve", (), 0),
    "unbuffer": ("", (), "p", (), 0),
    "caffeinate": ("tw", (), "dimsu", (), 0),
    "ionice": ("cnpPu", ("class", "classdata", "pid", "pgid", "uid"), "t", ("ignore",), 0),
    "stdbuf": ("ioe", ("input", "output", "error"), "", (), 0),
    "timeout": ("sk", ("signal", "kill-after"), "vpf", ("preserve-status", "foreground", "verbose"), 1),
    # zsh precommand modifiers
    "noglob": ("", (), "", (), 0),
    "nocorrect": ("", (), "", (), 0),
    "-": ("", (), "", (), 0),
    "repeat": ("", (), "", (), 1),
}
PREFIX_NAMES = set(PREFIX_OPTS) | {"env", "coproc"}
ENV_LONG_FLAGS = {"ignore-environment", "null", "debug", "block-signal", "default-signal",
                  "ignore-signal", "list-signal-handling"}
ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


class Prefix(object):
    """What `command_prefix` found in front of a command."""
    __slots__ = ("argv", "assigns", "env_s", "env_rest", "relocated", "lookup", "names",
                 "uncertain", "shell", "login", "values", "chdirs", "env_clear", "env_unset")

    def __init__(self):
        self.argv = []          # the command and its arguments
        self.assigns = []       # names assigned in front of it (`A=1 cmd`, `env A=1 cmd`)
        self.env_s = None       # the string of `env -S`, which env splits into a command…
        self.env_rest = []      # …and the words after it, which it appends
        self.relocated = False  # `env -C dir`: the command runs somewhere else
        self.lookup = False     # `command -v name`: nothing runs
        self.names = []         # the wrappers seen, in order
        self.uncertain = False  # an option no table knows: the command position is a guess
        self.shell = None       # `sudo -s cmd…` / `sudo -i cmd…`: words a shell runs as one line
        self.login = False      # …`-i`: from the target user's home
        self.values = {}        # name -> the word assigned to it in front of the command
        self.chdirs = []        # the directories of `env -C dir`, in order (None: not given)
        self.env_clear = False  # `env -i`, `env -`: the command starts from an empty environment
        self.env_unset = []     # the words of `env -u NAME` (None: not given)


def _is_reserved(w):
    return not w.quoted and not w.dynamic and w.value in RESERVED_SKIP


def _skip_options(words, i, spec, res, seen):
    """The index after the options (and operands) of a wrapper whose table is `spec`."""
    vshort, vlong, fshort, flong, operands = spec
    n = len(words)
    while i < n:
        w = words[i]
        v = w.head if w.dynamic else w.value
        if not v.startswith("-") or v == "-":
            break
        if w.dynamic:
            res.uncertain = True    # an option built at run time: a flag, or a flag and its value
            i += 1
            continue
        if v == "--":
            i += 1
            break
        if v.startswith("--"):
            name, eq, _ = v[2:].partition("=")
            seen.add(name)
            if name in vlong:
                i += 1 if eq else 2
                continue
            if name not in flong:
                res.uncertain = True
            i += 1
            continue
        j = 1
        takes_next = False
        while j < len(v):
            c = v[j]
            if c in vshort:
                takes_next = j + 1 == len(v)     # `-u root`; in `-uroot` the value is attached
                break
            seen.add(c)
            if c not in fshort:
                res.uncertain = True
            j += 1
        i += 2 if takes_next else 1
    for _ in range(operands):
        if i < n:
            i += 1
    return i


def command_prefix(words):
    """Establish the command position: drop `VAR=val`, `env …`, `command`, `sudo`, `time -p`,
    `coproc`, zsh's `noglob`/`nocorrect`/`-`, … in front of the real command. Returns a Prefix."""
    res = Prefix()
    i = 0
    n = len(words)
    while i < n:
        while i < n and is_assignment(words[i]):
            res.assigns.append(ASSIGN_RE.match(words[i].raw).group(1))
            res.values[res.assigns[-1]] = assigned_word(words[i])
            i += 1
        if i >= n or words[i].dynamic:
            break
        name = cmd_name(words[i].value)
        if name not in PREFIX_NAMES:
            break
        res.names.append(name)
        i += 1
        if name == "env":
            while i < n:
                w = words[i]
                v = w.value
                h = w.head
                if not h.startswith("-") and "=" in h[1:]:
                    # env's own argument: any `name=value`, however it is quoted
                    if ENV_NAME_RE.match(h.split("=", 1)[0]):
                        res.assigns.append(h.split("=", 1)[0])
                        res.values[res.assigns[-1]] = assigned_word(w)
                    i += 1
                    continue
                if w.dynamic:
                    if h.startswith("-"):
                        res.uncertain = True
                        i += 1
                        continue
                    break
                if v == "-":                    # the same as -i
                    res.env_clear = True
                    i += 1
                    continue
                if v == "--":
                    i += 1
                    break
                if v.startswith("--"):
                    opt, eq, val = v[2:].partition("=")
                    if opt == "split-string":
                        res.env_s = static_word(val) if eq else (words[i + 1] if i + 1 < n else None)
                        res.env_rest = words[i + (1 if eq else 2):]
                        return res
                    if opt and "ignore-environment".startswith(opt):
                        res.env_clear = True
                    if opt in ("unset", "argv0", "chdir"):
                        if opt == "unset":
                            res.env_unset.append(static_word(val) if eq else
                                                 (words[i + 1] if i + 1 < n else None))
                        if opt == "chdir":
                            res.relocated = True
                            res.chdirs.append(static_word(val) if eq else
                                              (words[i + 1] if i + 1 < n else None))
                        i += 1 if eq else 2
                        continue
                    if opt not in ENV_LONG_FLAGS:
                        res.uncertain = True
                    i += 1
                    continue
                if v.startswith("-"):
                    j = 1
                    takes_next = False
                    while j < len(v):
                        c = v[j]
                        if c == "S":            # anywhere in a cluster: `-iS 'cmd …'`
                            rest = v[j + 1:]
                            res.env_s = static_word(rest) if rest else (words[i + 1] if i + 1 < n else None)
                            res.env_rest = words[i + (1 if rest else 2):]
                            return res
                        if c == "i":
                            res.env_clear = True
                        if c in "uCPa":
                            takes_next = j + 1 == len(v)
                            if c == "u":
                                res.env_unset.append((words[i + 1] if i + 1 < n else None)
                                                     if takes_next else static_word(v[j + 1:]))
                            if c == "C":
                                res.relocated = True
                                res.chdirs.append((words[i + 1] if i + 1 < n else None)
                                                  if takes_next else static_word(v[j + 1:]))
                            break
                        if c not in "i0v":
                            res.uncertain = True
                        j += 1
                    i += 2 if takes_next else 1
                    continue
                break
            continue
        if name == "coproc":
            # bash: `coproc NAME { …; }` names it only before a compound command
            if i + 1 < n and _is_reserved(words[i + 1]):
                i += 1
            while i < n and _is_reserved(words[i]):
                i += 1
            continue
        seen = set()
        i = _skip_options(words, i, PREFIX_OPTS[name], res, seen)
        if name in ("command", "builtin") and seen & {"v", "V"}:
            res.lookup = True
            return res
        if name in ("sudo", "doas") and seen & {"s", "i", "shell", "login"} and i < n:
            res.shell = words[i:]
            res.login = bool(seen & {"i", "login"})
            return res
        if name == "time":
            while i < n and _is_reserved(words[i]):     # `time { …; }`, `time ! cmd`
                i += 1
    res.argv = words[i:]
    return res


def strip_prefixes(words):
    """`command_prefix` as (argv, assigned names, env -S string or None, relocated, lookup_only)."""
    res = command_prefix(words)
    if res.env_s is not None or res.lookup or res.shell is not None:
        return [], res.assigns, res.env_s, res.relocated, res.lookup
    return res.argv, res.assigns, res.env_s, res.relocated, res.lookup
