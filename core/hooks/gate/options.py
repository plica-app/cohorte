"""One option parser for the command lines the gate reads: `OptSpec` and `read_options`.

A command's options are declared once, as a table (`OptSpec("f|force m|message= S|gpg-sign?")`),
and read the way the program reads them: short clusters (`-qb name`), attached values
(`-bname`, `--onto=rev`), options whose value is optional and only ever attached (`-S[key]`,
`--gpg-sign[=key]`), `--no-<option>`, `--`, and the unique prefixes git and getopt_long accept
(`--force-c` is `--force-create`). Comparing words to exact spellings instead is how
`git merge -S feat` lost its revision and `git checkout -Bmain` its branch.

An option the table does not know never takes the next word: that word is a positional as
well, so a check on the positionals sees it. The unknown options are reported (`unknown`),
for the callers that allow rather than refuse.
"""

from .shell import Word


class OptSpec(object):
    """`text`: one item per option, its names joined by `|` (one letter: short). An item ending
    in `=` takes a value (attached or the next word). A name ending in `?` takes an optional
    value, attached only (`S?|gpg-sign?`: `-S[key]`, `--gpg-sign[=key]`; `t|track?`: `-t` is a
    plain flag). The last name is the canonical one (`-f`, `--force`).
    `abbrev`: long options may be shortened to a unique prefix (git, getopt_long; not gh).
    `short_eq`: `-X=PUT` gives `PUT` (pflag)."""
    def __init__(self, text, abbrev=True, short_eq=False):
        self.short = {}
        self.long = {}
        self.abbrev = abbrev
        self.short_eq = short_eq
        for item in text.split():
            valued = item.endswith("=")
            names = [(n.rstrip("?"), "=" if valued else ("?" if n.endswith("?") else ""))
                     for n in item.rstrip("=").split("|")]
            canon = ("--" if len(names[-1][0]) > 1 else "-") + names[-1][0]
            for n, kind in names:
                (self.short if len(n) == 1 else self.long)[n] = (canon, kind)

    def resolve_long(self, name):
        """[(canonical, kind)] for a long option name as written: the option itself, the
        `no-` form of one, or — abbreviated — every option it may stand for."""
        hit = self.long.get(name)
        if hit is not None:
            return [hit]
        if name.startswith("no-") and name[3:] in self.long:
            return [("--no-" + self.long[name[3:]][0][2:], "")]
        if not self.abbrev or not name:
            return []
        found = {}
        for n, (canon, kind) in self.long.items():
            if n.startswith(name):
                found[canon] = kind
            if ("no-" + n).startswith(name) and len(name) > 3:
                found.setdefault("--no-" + canon[2:], "")
        return sorted(found.items())


class Options(object):
    __slots__ = ("flags", "values", "positionals", "after", "unknown", "dynamic")

    def __init__(self):
        self.flags = set()        # canonical names of the options seen
        self.values = {}          # canonical name -> [Word], in order
        self.positionals = []     # every non-option word (before and after `--`)
        self.after = None         # those after `--` (None: there is no `--`)
        self.unknown = []         # options the table does not know, as written
        self.dynamic = False      # a word built at run time that may be an option

    def has(self, *names):
        return any(n in self.flags for n in names)

    def value(self, name):
        """The last value given to `name` (a Word), or None."""
        vals = self.values.get(name)
        return vals[-1] if vals else None

    @property
    def before(self):
        """The positionals in front of `--` (all of them when there is none)."""
        if self.after is None:
            return self.positionals
        return self.positionals[:len(self.positionals) - len(self.after)]


def tail_word(w, at):
    """The part of the word `w` from character `at` of its value, as a word (its raw text
    too, when what stands in front is written as it reads: `-o$PWD/x` gives `$PWD/x`)."""
    t = Word(w.value[at:], w.raw[at:] if w.raw[:at] == w.value[:at] else w.raw)
    t.dynamic = w.dynamic
    t.quoted = w.quoted
    t.split = w.split
    t.glob = w.glob
    return t


def read_options(args, spec):
    """Read `args` (the words after the command or subcommand) against `spec`."""
    o = Options()
    n = len(args)
    i = 0
    ended = False
    while i < n:
        w = args[i]
        i += 1
        v = w.value
        h = w.head if w.dynamic else v
        if o.after is not None:
            o.positionals.append(w)
            o.after.append(w)
            continue
        if not w.dynamic and v == "--":
            o.after = []
            continue
        if ended:
            o.positionals.append(w)
            continue
        if not w.dynamic and v == "--end-of-options":
            ended = True                # no option after it; a `--` may still follow
            continue
        if not h.startswith("-") or h == "-":
            if w.dynamic and not h and w.split:
                o.dynamic = True        # an unquoted `$X`: any words, options included
            o.positionals.append(w)
            continue
        if h.startswith("--"):
            name, eq, _ = h[2:].partition("=")
            if w.dynamic and not eq:
                o.dynamic = True        # `--$X`, `--force$Y`: the name itself is computed
                o.unknown.append(w.raw)
                continue
            cands = spec.resolve_long(name)
            if not cands:
                o.unknown.append(v if not w.dynamic else w.raw)
                continue
            for canon, _kind in cands:
                o.flags.add(canon)
            val = tail_word(w, len(name) + 3) if eq else None
            if len(cands) > 1:
                o.unknown.append(v)     # ambiguous: the program refuses it
            elif val is None and cands[0][1] == "=" and i < n:
                val = args[i]
                i += 1
            if val is not None:
                for canon, _kind in cands:
                    o.values.setdefault(canon, []).append(val)
            continue
        if w.dynamic and len(h) < 2:
            o.dynamic = True
            o.unknown.append(w.raw)
            continue
        j = 1
        sure = True                     # no unknown letter so far in this cluster
        while j < len(h):
            c = h[j]
            j += 1
            hit = spec.short.get(c)
            if hit is None:
                o.unknown.append("-" + c)
                sure = False
                continue
            canon, kind = hit
            o.flags.add(canon)
            if not kind:
                continue
            if not sure:
                break                   # what follows may be an unknown option's value
            rest = j < len(v)
            if kind == "?":
                if rest:
                    o.values.setdefault(canon, []).append(tail_word(w, j))
                break
            if rest:
                at = j + 1 if spec.short_eq and v[j] == "=" else j
                o.values.setdefault(canon, []).append(tail_word(w, at))
            elif i < n:
                o.values.setdefault(canon, []).append(args[i])
                i += 1
            break
        else:
            if w.dynamic:
                o.dynamic = True        # `-q$X`: more letters may follow
    return o


def go_bool(text):
    """Go's strconv.ParseBool (what cobra reads `--flag=<v>` with): True, False, or None."""
    if text in ("1", "t", "T", "TRUE", "true", "True"):
        return True
    if text in ("0", "f", "F", "FALSE", "false", "False"):
        return False
    return None
