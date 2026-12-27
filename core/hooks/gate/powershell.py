"""PowerShell read as the shell commands it amounts to.

`read_powershell` turns a PowerShell text into a `PsReading`: the same work written as plain
simple commands of the language the rest of the gate reads (`Remove-Item -Recurse x` is `rm -r x`,
`$b = 'main'; git push -f origin $b` is `git push -f origin main`, `Set-Content f 'x'` is
`echo x > f`), so that one set of rules judges both shells. What has no such reading is a note, and
each note makes the call unsure. A command keeps the place it has in the text (`PsCmd`), for the
messages, for the permission rules and for the project's own patterns.

Every branch, block and function body is read as if it ran; a loop over known values is read for
each of them; a value that depends on a branch is read once for each value it may have.
"""

import base64
import re

from .shell import parse_command, ParseError
from .psparse import parse_powershell, Ps, PS_DASHES
from .pstables import (
    PS_ALIASES, PS_ALSO_PROGRAMS, PS_CLOSED, PS_COMMON, PS_COMMON_SWITCHES, PS_PARAMS, PS_PURE_TYPES, PS_QUIET,
    PS_READ_FILES, PS_TOOLS, PS_VERB_RE, PS_WEB_ALIASES, PS_WRITE_ONE,
)
from .psvalues import (
    ps_joined, ps_list, ps_path, ps_quote, ps_slashes, ps_split_args, ps_text, ps_unknown, ps_word, PsGap, PsText, PsVal,
)
from .pseval import PsEval
from .pscmdlets import cmd_line, PsCmdlets

PS_MAX_WORK = 60000         # expressions and statements read for one call
PS_MAX_OUT = 4000           # commands it may amount to
PS_MAX_WORDS = 3000         # words of one command
PS_MAX_FOLDERS = 400        # folders and wildcards of one path
PS_MAX_CALLS = 12           # functions, blocks and texts inside one another
PS_SWITCH_RE = re.compile(r"\[\s*(?:system\.management\.automation\.)?switch(?:parameter)?\s*\]")
PS_ALIAS_RE = re.compile(r"\[\s*alias\s*\(([^)]*)\)")
PS_POSITION_RE = re.compile(r"\bposition\s*=\s*(\d{1,4})\b")
PS_TYPE_RE = re.compile(r"\[\s*(?:system\.)?(\w+)\s*\]")
PS_NUMBERS = {"int", "int16", "int32", "int64", "long", "uint32", "uint64", "byte", "double", "single", "float", "decimal", "char"}
PS_MAX_LEAVES = 60          # `return`, `break`… of one call
PS_MAX_CHOICES = 12         # readings of one statement
PS_NO_ENTRY = ()
# Cmdlets that give back what they are given, put another way
PS_REWORKS = {"out-string", "group-object", "compare-object", "get-random", "select-xml", "get-unique"}
# Cmdlets that change what the commands after them mean
PS_CHANGES_STATE = {"set-alias", "new-alias", "set-variable", "new-variable", "set-item", "new-psdrive", "set-location",
                    "push-location", "pop-location"}
# Cmdlets whose script blocks are code they run, or a value of their own
PS_BLOCK_TAKERS = {"foreach-object", "select-object", "invoke-command", "invoke-expression", "start-job", "start-threadjob",
                   "new-module", "trace-command", "set-item", "new-item", "set-variable", "new-variable", "set-alias",
                   "new-object", "write-output", "write-host"}
# Programs of Windows that start what they are given: a script, a library, another program
PS_RUNS_CODE = {"wmic", "schtasks", "mshta", "rundll32", "regsvr32", "cscript", "wscript", "forfiles", "psexec", "runas",
                "conhost", "installutil", "msiexec", "at"}
PS_EXE_RE = re.compile(r"\.(exe|com|cmd|bat|ps1)\Z", re.I)
PS_MODULE_RE = re.compile(r"^(?:Microsoft\.[\w.]+|CimCmdlets|ThreadJob|Pester)[\\/](?=[A-Za-z]+-[A-Za-z]+\Z)", re.I)
PS_CMD_META_RE = re.compile(r"[&|<>^%]")


class PsCmd(object):
    """One command of the canonical text, and what it was written as."""
    __slots__ = ("text", "at", "end", "label", "name", "words", "soft")

    def __init__(self, text, at, end, label=None, name=None, words=(), soft=False):
        self.text, self.at, self.end = text, at, end
        self.label = label          # how a message names it (`Remove-Item`), None: as written
        self.name = name            # the cmdlet, lower case, and its words: for the project's patterns
        self.words = list(words)
        self.soft = soft            # it names more files than the command may touch


class PsReading(object):
    def __init__(self, source):
        self.source = source
        self.out = []               # the canonical text: PsCmd and what joins them
        self.lines = []             # the same without blocks and branches: [[PsCmd or " | "]]
        self.flat = True            # …which says all of it
        self.notes = []             # (why, start, end, is code)
        self.text = ""
        self.spans = []             # (start, end, PsCmd) in `text`
        self.odd = False            # an escape in it that depends on PowerShell's version
        self.renamed = False        # it calls a command by a name it gave it itself

    def close(self):
        at, parts = 0, []
        for e in self.out:
            t = e.text if isinstance(e, PsCmd) else e
            if isinstance(e, PsCmd):
                self.spans.append((at, at + len(t), e))
            parts.append(t)
            at += len(t)
        self.text = "".join(parts) or ":"
        return self

    @property
    def plain(self):
        """The commands one after the other, for the outright allow; None when that loses something."""
        if not self.flat or self.notes:
            return None
        return "; ".join("".join(self.spelled(e) if isinstance(e, PsCmd) else e for e in ln) for ln in self.lines) or ":"

    def spelled(self, cmd):
        """A program's command as it was written, when both shells read the same words there: a
        command of the project's profile is compared to the letter."""
        src = self.source[cmd.at:cmd.end].strip()
        if cmd.label or cmd.name or src == cmd.text or re.search(r"[$`(){}@\\\n;|&]", src.replace("2>&1", "")):
            return cmd.text
        try:
            a, b = parse_command(src), parse_command(cmd.text)
        except ParseError:
            return cmd.text
        same = len(a) == len(b) == 1 and [(w.value, w.dynamic, w.glob) for w in a[0].words] == \
            [(w.value, w.dynamic, w.glob) for w in b[0].words] and len(a[0].redirs) == len(b[0].redirs)
        return src if same else cmd.text


class PsUnbound(Exception):
    """The words do not fit the cmdlet's parameters."""


class PsBound(dict):
    """The parameters of a cmdlet call: {name, lower case: PsVal}, `rest` the words left over."""
    def val(self, *names):
        for n in names:
            if n in self:
                return self[n]
        return None

    def on(self, name):
        v = self.get(name)
        return v is not None and (v.text or "true").lower() != "false"


PS_BINDINGS = {}


def ps_binding(name):
    """(positional names, {every spelling: (name, takes a value)}) of a cmdlet."""
    if name not in PS_BINDINGS:
        pos, valued, switches = (x.strip() for x in (PS_PARAMS[name] + " | |").split("|")[:3])
        spell, order = {}, []
        for group, takes in ((pos.split(","), True), (valued.split(","), True), (PS_COMMON, True),
                             (switches.split(","), False), (PS_COMMON_SWITCHES, False)):
            for p in group:
                names = [x.strip().lower() for x in p.split("/") if x.strip()]
                for x in names:
                    spell.setdefault(x, (names[0], takes))
                if group is not PS_COMMON and names and p in pos.split(","):
                    order.append(names[0])
        PS_BINDINGS[name] = order, spell
    return PS_BINDINGS[name]


def ps_parameter(name, spell):
    """The parameter `-name` stands for: its name, an alias, or the start of only one."""
    low = name.lower()
    if low in spell:
        return spell[low]
    hits = {spell[k] for k in spell if k.startswith(low)}
    return hits.pop() if len(hits) == 1 else None


class PsTranslator(PsCmdlets, PsEval):
    """Reads one text (or a script it holds) into `self.r`."""
    def __init__(self, text, inherits=False):
        self.src = text
        self.r = PsReading(text)
        self.inherits = inherits    # variables of a caller may exist
        self.scopes = [{}]
        self.environ = {}
        self.functions = {}         # name -> [parameters, body, called]
        self.aliases = {}
        self.drives = {}
        self.sink = self.r.out      # where the canonical commands go
        self.pick, self.menu = None, {}
        self.odd_joins = False
        self.worked = self.said = self.calls = 0
        self.anchor = None          # the node of the outer text, when an inner text is read
        self.maybe = 0              # branches and loops open around the statement
        self.moved = 0              # how many times the call changed folder
        self.skipped = 0            # `&&`, `||` and `try` open around it: what follows them may not run
        self.tried = []             # for each `try` open: {variable: the values it was given there}
        self.typed = set()          # the variables declared with a type, which later values take
        self.left = []              # (what it leaves, the variables there) of each `return`, `break`… met
        self.inside = {"call": 0, "loop": 0, "try": 0}
        self.wrote = set()          # the files (words) the call gave a content
        self.shared = {}            # (table, name) -> definition: made for every scope (`global:`)
        self.others = []            # other readings of the program being read
        self.said_as = None         # (title, name, words) of the cmdlet being read

    @staticmethod
    def sized(item):
        """A path of thousands of folders or wildcards is no path a disk has, and takes the rules minutes."""
        for p in item.parts if item is not None else ():
            if isinstance(p, str) and len(p) > PS_MAX_FOLDERS and len(re.findall(r"[/\\\[*?]", p)) > PS_MAX_FOLDERS and \
                    not re.search(r"\s", p):
                raise ParseError("an argument too long to read")

    def work(self):
        self.worked += 1
        if self.worked > PS_MAX_WORK:
            raise ParseError("too much to follow")

    # -- output ----------------------------------------------------------------------------
    def span(self, node):
        n = self.anchor or node
        return (n.at, n.end) if n is not None else (0, len(self.src))

    def note(self, why, node, code=False):
        at, end = self.span(node)
        self.r.notes.append((why, at, end, code))

    def cmd(self, text, node, label=None, name=None, words=(), soft=False):
        self.said += 1
        if self.said > PS_MAX_OUT:
            raise ParseError("too many commands to follow")
        at, end = self.span(node)
        return PsCmd(text, at, end, label, name, words, soft)

    def say(self, text, node, label=None, name=None, words=(), soft=False):
        self.put([self.cmd(text, node, label, name, words, soft)])

    def put(self, entries):
        """One statement of the canonical text."""
        if not entries:
            return
        self.sink.extend(entries)
        self.sink.append("; ")
        line = []
        for e in entries:
            if isinstance(e, PsCmd) or e == " | ":
                line.append(e)
        if line:
            self.r.lines.append(line)
            if self.maybe and re.match(r"(cd|pushd|popd|export|unset)\b", line[0].text):
                self.r.flat = False         # (what follows runs with it, or without)
        others, self.others = self.others, []
        for e in others:
            self.put([e])

    def raw(self, *texts):
        self.sink.extend(texts)

    def word(self, item, glob=False):
        if "\0" in "".join(p for p in item.parts if isinstance(p, str)):
            raise ParseError("a NUL character")
        return ps_word(item, glob)

    # -- statements ------------------------------------------------------------------------
    def program(self, block):
        self.block(block)
        for name, f in sorted(self.functions.items()):
            if not f[2]:
                # defined and not called: read once, its parameters unknown
                self.call_block(f[0], f[1], None, f[1])
        return self.r

    def block(self, b, tried=False):
        """The statements of a block, one after the other: what they output."""
        if b.a is not None:
            self.parameters(b.a, [], {}, False)
        out = []
        for _, inner in b.b:
            v = self.block(inner)
            out.append(PsVal(v.items, True, v.kind, inner=v.inner) if len(b.b) > 1 and v.items else v)
        n, before, first = len(self.left), None, 0
        for st in b.v:
            if before is None and len(self.left) > n:       # (a `return` or a `break`: the rest may not run)
                before = self.flowed(out)
                self.raw("if :; then ")
                self.maybe += 1
                first = len(self.sink)
            mark, moved = len(self.sink), self.moved
            v = self.stmt(st, True)
            if tried and self.moved != moved and st is not b.v[0]:       # (what comes before may have failed)
                self.sink.insert(mark, "if :; then ")
                self.raw("fi; ")
            if not (st.k == "assign" or st.k == "expr" and st.a.k == "un" and st.a.v[-2:] in ("++", "--")):
                out.append(v)               # (`$x = 1` and `$x++` give a value between parentheses only)
        full = self.flowed(out)
        if before is None:
            return full
        self.maybe -= 1
        self.raw("fi; " if len(self.sink) > first else ":; fi; ")
        if before.known and full.known:
            return self.either([before, full])
        return PsVal(full.items, True, full.kind, inner=full.inner)

    @staticmethod
    def flowed(out):
        return ps_list([v for v in out if v is not None and (v.items or v.many or v.block or v.table is not None)] or [PsVal()])

    def within(self, what, fn):
        """`fn()`, a body that `return`, `break` or `throw` may leave before its end."""
        n = len(self.left)
        self.inside[what] += 1
        try:
            out = fn()
        finally:
            self.inside[what] -= 1
        ends = [e for e in self.left[n:] if e[0] == what or e[0] == "label" and what == "loop"]
        if ends:
            self.merge([self.snapshot()] + [e[1] for e in ends])
            self.left[n:] = [e for e in self.left[n:] if e not in ends or e[0] == "label" and self.inside["loop"]]
        return out

    def stmt(self, n, whole=False):
        """One statement; its output. `whole`: it stands alone, so its alternatives are read."""
        self.work()
        do = getattr(self, "do_" + n.k, None)
        if do is None:
            return self.ev(n)
        if n.k in ("pipe", "cmd", "expr", "assign", "chain", "leave") and (whole or self.pick is None):
            return self.each_choice(lambda: do(n), n)
        return do(n)

    def each_choice(self, fn, node):
        outer = (self.pick, self.menu)
        pick, results, ends = {}, [], []
        start = self.snapshot()
        while True:
            self.pick, self.menu = pick, {}
            results.append(fn())
            menu = self.menu
            if not menu:
                break
            ends.append(self.snapshot())
            keys = list(menu)
            pick = {k: min(pick.get(k, 0), menu[k] - 1) for k in keys}
            while keys and pick[keys[-1]] + 1 >= menu[keys[-1]]:
                pick.pop(keys.pop())
            if not keys:
                break
            pick[keys[-1]] += 1
            if len(results) >= PS_MAX_CHOICES:
                self.note("too many values to try", node)
                break
            self.restore(start)
        self.pick, self.menu = outer
        if len(ends) > 1:
            self.merge(ends)
        return self.either(results)

    def either(self, vals):
        """The value that is one of `vals`."""
        seen = {}
        for v in vals:
            for w in v.alts or [v]:
                seen.setdefault(w.key(), w)
        vals = list(seen.values())
        if len(vals) == 1:
            return vals[0]
        if len(vals) > 6:
            return ps_unknown("object", many=True, computed=True)
        out = ps_unknown(vals[0].kind, many=any(v.many or len(v.items) != 1 for v in vals), computed=True)
        out.inner = [b for v in vals for b in v.inner + ([v.block] if v.block else [])]
        out.alts = vals
        return out

    def fewer(self, val):
        """What a filter or a sort lets out of `val`."""
        if val.kind != "text" or not val.items or val.table is not None or val.block:
            return val
        if len(val.items) == 1 and not val.many and not val.alts:
            return self.either([val, PsVal()])
        return PsVal(val.items, True, inner=val.inner)

    def snapshot(self):
        return [dict(s) for s in self.scopes], dict(self.environ)

    def restore(self, snap):
        for s, old in zip(self.scopes, snap[0]):
            s.clear()
            s.update(old)
        self.environ = dict(snap[1])

    def merge(self, snaps):
        """The variables after a branch: each holds one of the values the branches gave it."""
        for k, scope in enumerate(self.scopes):
            views = [s[0][k] for s in snaps if k < len(s[0])]
            for name in set().union(*views):
                vals = [v[name] if name in v else ps_unknown(unset=True) for v in views]
                scope[name] = vals[0] if all(v is vals[0] for v in vals) else self.either(vals)
        for name in set().union(*(s[1] for s in snaps)):
            vals = [s[1][name] for s in snaps if name in s[1]]
            if len(vals) == len(snaps):
                self.environ[name] = self.either(vals)
            else:
                self.environ[name] = ps_unknown(computed=True)

    def branches(self, bodies, optional):
        """Bodies of which one runs (or none, `optional`): what they output."""
        start = self.snapshot()
        ends, outs = [start] if optional else [], []
        for b in bodies:
            self.restore(start)
            outs.append(b())
            ends.append(self.snapshot())
        self.merge(ends)
        return self.either(outs) if outs and not optional else ps_unknown(
            "text", many=True, computed=any(v.computed or v.known and v.items for v in outs))

    def do_if(self, n):
        outs, bodies = [], []

        def body(b):
            self.raw("then ")
            return self.body(b)
        for k, (cond, b) in enumerate(n.v):
            self.raw("elif " if k else "if ")
            self.body_of(lambda: self.stmt(cond, True))
            bodies.append(b)
            start = self.snapshot()
            outs.append(body(b))
            end = self.snapshot()
            self.restore(start)
            if k == 0:
                ends = [end]
            else:
                ends.append(end)
        if n.b is not None:
            self.raw("else ")
            outs.append(self.body(n.b))
        ends.append(self.snapshot())
        self.raw("fi; ")
        self.merge(ends)
        if n.b is None:
            outs.append(PsVal())
        return self.either(outs)

    def body_of(self, fn):
        """The commands `fn` says, `:` when it says none. They may not run."""
        n = len(self.sink)
        self.maybe += 1
        v = fn()
        self.maybe -= 1
        if len(self.sink) == n:
            self.raw(":; ")
        return v

    def body(self, b):
        return self.body_of(lambda: self.block(b))

    @staticmethod
    def assigned(node, out=None):
        """The variables a piece of code may give a value."""
        out = set() if out is None else out
        todo = [node]
        while todo:
            n = todo.pop()
            if isinstance(n, (list, tuple)):
                todo += n
                continue
            if n is None or isinstance(n, (str, bool)):
                continue
            if n.k == "assign" or n.k == "un" and n.v[-2:] in ("++", "--"):
                t = [n.a]
                while t:
                    x = t.pop()
                    if x.k == "var":
                        out.add(x.v.lower())
                    elif x.k == "array":
                        t += x.v
                    elif x.k in ("cast", "mem", "idx"):
                        t.append(x.a)
                    elif x.k == "paren" and x.v.k == "expr":
                        t.append(x.v.a)
            elif n.k == "foreach":
                out.add(n.v[0].v.lower())
            elif n.k == "cmd":
                out.add("\0")       # (Set-Variable, a function: seen by reading the body twice)
            todo += [n.v, n.a, n.b]
        return out

    def loop(self, node, turn):
        return self.within("loop", lambda: self.turns(node, turn))

    def turns(self, node, turn):
        """A loop's body, `turn()`: read twice when a turn may see what the one before assigned,
        and what it assigns is then one of the values seen, or another."""
        names = self.assigned(node) - {"\0"}
        before = self.snapshot()
        out = turn()
        first = self.snapshot()
        self.merge([before, first])
        if names or before[0] != first[0]:
            seen = self.snapshot()
            turn()
            again = self.snapshot()
            for scope in self.scopes:
                for name in list(scope):
                    a = [s[0][self.scopes.index(scope)].get(name) for s in (first, again)]
                    if a[0] is not None and a[1] is not None and a[0].key() != a[1].key():
                        scope[name] = ps_unknown("text", many=a[1].many, computed=a[1].computed or a[1].known)
            self.merge([seen, self.snapshot()])
        return PsVal(out.items, True, out.kind, inner=out.inner) if out.items else PsVal()

    def do_loop(self, n):
        self.raw("while ")
        self.body_of(lambda: self.stmt(n.a, True))
        self.raw("do ")

        def turn():
            v = self.body(n.b)
            if n.v != "while" or self.assigned(n.a):
                self.stmt(n.a, True)
            return v
        out = self.loop([n.a, n.b], turn)
        self.raw("done; ")
        return out

    def do_for(self, n):
        init, cond, step = n.v
        if init is not None:
            self.stmt(init, True)
        for name in self.assigned([step]) - {"\0"}:
            self.scopes[-1][name] = ps_unknown()        # (the counter)
        self.raw("while ")
        self.body_of(lambda: self.stmt(cond, True) if cond is not None else None)
        self.raw("do ")

        def turn():
            v = self.body(n.b)
            if step is not None:
                self.stmt(step, True)
            return v
        out = self.loop([n.b], turn)
        self.raw("done; ")
        return out

    def do_foreach(self, n):
        var, items = n.v
        v = self.stmt(items, True)
        return self.over(v, lambda x: self.assign(var.v, x, n), lambda: self.body(n.b), n.b)

    def over(self, v, give, turn, node):
        """`turn` for each item of `v`, handed over by `give`."""
        vals = [PsVal([i], kind=v.kind) for i in v.items] if v.kind not in ("table", "block") else [v]
        if v.alts:
            vals = [PsVal([i], kind=w.kind) for w in v.alts for i in w.items]
        if not vals and not v.many:
            vals = []
        elif v.many and v.known:
            vals.append(ps_unknown(v.kind))
        cost = self.said
        outs = []
        self.raw("while :; do ")
        first = len(self.sink)
        self.maybe += 1
        if len(vals) <= 1:
            x = vals[0] if vals else ps_unknown("object" if v.kind == "object" else "text")
            if not vals and not v.many:
                x = ps_unknown(v.kind)
            give(x)
            outs.append(self.loop(node, lambda: (give(x), turn())[1]))
        else:
            for x in vals:
                give(x)
                outs.append(self.within("loop", turn))
                if self.said - cost > PS_MAX_OUT // 4:
                    raise ParseError("a loop over too many values")
        self.maybe -= 1
        if len(self.sink) == first:
            self.raw(":; ")
        self.raw("done; ")
        out = ps_list([o for o in outs if o.items or o.many] or [PsVal()])
        return PsVal(out.items, out.many or v.many, out.kind, inner=out.inner, listed=True)

    def do_switch(self, n):
        return self.within("loop", lambda: self.clauses(n))

    def clauses(self, n):
        v = self.stmt(n.a, True)
        bodies = []

        def clause(test, b):
            def run():
                self.raw("then ")
                self.scopes[-1]["_"] = PsVal([v.items[0]], kind=v.kind) if v.items else ps_unknown()
                return self.body(b)
            return run
        start = self.snapshot()
        ends, outs = [start], []
        for test, b in n.v:
            self.restore(start)
            self.raw("if ")

            def cond(test=test):
                self.scopes[-1]["_"] = v
                t = self.ev(test)
                if t.block:
                    self.run_code(t.block, [], test)
            self.body_of(cond)
            outs.append(clause(test, b)())
            self.raw("fi; ")
            ends.append(self.snapshot())
        if n.b is not None:
            self.restore(start)
            outs.append(self.body(n.b))
            ends.append(self.snapshot())
        self.merge(ends)
        out = self.either(outs + ([PsVal()] if n.b is None else []))
        return out if len(outs) > 1 or n.b is None else outs[0]

    def do_try(self, n):
        start = self.snapshot()
        self.tried.append({})
        self.skipped += 1
        out = [self.within("try", lambda: self.block(n.b, True))]
        self.skipped -= 1
        after = self.snapshot()
        # it may stop anywhere: a variable holds any of the values it had in it
        ends = [start, after]
        for name, vals in self.tried.pop().items():
            for v in vals[-PS_MAX_CHOICES:]:
                there = [dict(s) for s in after[0]], dict(after[1])
                there[0][-1][name] = v
                ends.append(there)
        self.merge(ends)
        after = self.snapshot()
        ends = [after]
        for c in n.v:
            self.restore(after)
            self.raw("if :; then ")
            self.scopes[-1]["_"] = ps_unknown("object")
            out.append(self.body(c))
            self.raw("fi; ")
            ends.append(self.snapshot())
        self.merge(ends)
        out = self.either(out)
        return out if n.a is None else self.flowed([out, self.block(n.a)])

    def do_trap(self, n):
        self.block(n.b)
        return PsVal()

    def do_function(self, n):
        name = n.v.lower()
        name = name.split(":", 1)[1] if name.split(":", 1)[0] in ("global", "script", "local", "private") else name
        self.defines(self.functions, name, [n.a if n.a is not None else n.b.a, n.b, False], n,
                     n.v.lower().startswith("global:"))
        return PsVal()

    def defines(self, table, name, what, node, shared=False):
        """A function or an alias from here on, in this scope (`shared`: in all). One that may not be
        made, over a name that is a command already, leaves two meanings: unsure."""
        old = table.get(name)
        if (self.maybe or self.skipped) and (old is not None and old[:2] != what[:2] or old is None and (
                name in PS_TOOLS or name in PS_ALIASES or name in PS_PARAMS or name in PS_QUIET)):
            self.note("`%s` is given another meaning, on a condition" % name, node)
        table[name] = what
        if shared:
            self.shared[(table is self.aliases, name)] = what

    def define(self, name, val, node):
        """`function:name = { … }`, `Set-Item function:name`."""
        if val.block is None:
            self.note("the function `%s` is given a body the gate cannot read" % name, node)
            return
        b = val.block[0]
        self.defines(self.functions, name.lower().split(":")[-1], [b.a, b, False], node, name.lower().startswith("global:"))

    def name_alias(self, name, val, node, shared=False):
        t = val.text
        if t is None or name is None:
            self.note("an alias is given a command the gate cannot read", node)
            return
        self.defines(self.aliases, name.lower(), t, node, shared)

    def do_leave(self, n):
        out = self.stmt(n.a) if n.a is not None and n.v not in ("break", "continue") else PsVal()
        what = {"return": "call", "throw": "try", "exit": None}.get(n.v, "loop")
        if what and self.inside[what]:              # (else it ends the whole call)
            if len(self.left) > PS_MAX_LEAVES:
                raise ParseError("too many ways out of a body")
            self.left.append(("label" if what == "loop" and n.a is not None else what, self.snapshot()))
        return out if n.v == "return" else PsVal()

    def do_assign(self, n):
        val = self.stmt(n.b)
        if n.v == "=":
            self.give(n.a, val, n)
        elif n.v == "??=":
            old = self.ev(n.a)
            self.give(n.a, old if old.known and old.items else self.either([old, val]), n)
        else:
            old = self.ev(n.a)
            if n.v == "+=":
                new = val if not old.items and not old.many and not old.listed else self.plus(old, val)
            else:
                x, y = self.number(old.text), self.number(val.text)
                new = ps_text(str({"-=": x - y, "*=": x * y}[n.v]), True, True) if None not in (x, y) and n.v in (
                    "-=", "*=") else ps_unknown(computed=old.known and val.known)
            self.give(n.a, new, n)
        return val

    def give(self, target, val, node):
        """An assignment to `target`."""
        k = target.k
        if k == "var":
            self.assign(target.v, val, node)
        elif k == "cast":
            if self.type_name(target.v) in ("string", "int", "char", "scriptblock", "string[]", "array", "object") and \
                    val.kind == "text":
                val = self.ev_cast_value(target, val)
            elif self.type_name(target.v) not in PS_PURE_TYPES and val.kind == "text":
                self.note("a variable with a condition on its values (`[%s]`)" % target.v[:40], node)
            self.give(target.a, val, node)
            if target.a.k == "var":
                self.typed.add(target.a.v.lower())
        elif k == "array":
            for j, t in enumerate(target.v):
                last = j == len(target.v) - 1
                if val.many or val.alts:
                    self.give(t, ps_unknown(val.kind, many=last, computed=val.computed), node)
                else:
                    self.give(t, PsVal(val.items[j:] if last else val.items[j:j + 1], kind=val.kind), node)
        elif k == "paren" and target.v.k == "expr":
            self.give(target.v.a, val, node)
        elif k in ("mem", "idx"):
            self.give_member(target, val, node)
        else:
            self.note("an assignment the gate cannot follow", node)

    def ev_cast_value(self, target, val):
        """`[string]$x = …`: the value as that type."""
        name = target.v.lower()
        if name == "string":
            return PsVal([PsText(ps_joined(val))])
        if name == "int":
            k = self.number(val.text)
            return ps_text(str(k), True, True) if k is not None else ps_unknown(computed=val.known)
        if name == "array" or name.endswith("[]"):
            return PsVal(val.items, val.many, val.kind, inner=val.inner, listed=True)
        if name in ("scriptblock", "char"):
            return self.code_value(val, target) if name == "scriptblock" else ps_unknown(computed=val.known)
        return val

    def give_member(self, target, val, node):
        """`$x.a = …`, `$x['a'] = …`: a value of the call's own, or something outside it."""
        base = target.a
        root = base
        while root.k in ("mem", "idx"):
            root = root.a
        key = None
        if target.k == "idx":
            i = self.ev(target.b)
            key = i.text
        else:
            key = self.member_name(target)
        self.run_inner(val, node)
        if root.k == "var" and root.v.lower() == "psdefaultparametervalues":
            self.note("`$PSDefaultParameterValues` changes the parameters of the commands that follow", node)
            return
        v = self.ev(base)
        if v.kind.startswith("type:"):
            if v.kind[5:] in ("environment",) and (key or "").lower() == "currentdirectory":
                self.note("the current folder is changed behind PowerShell's back", node)
            elif v.kind[5:] not in ("console", "net.servicepointmanager", "threading.thread", "environment",
                                    "globalization.cultureinfo", "io.directory"):
                self.note("a setting of `[%s]` is changed" % v.kind[5:], node)
            return
        if v.table is not None:
            table = dict(v.table)
            table["\0" if key is None else key.lower()] = val
            new = PsVal(v.items, v.many, "table", table, None, v.inner)
            self.changed(v, new)
            if base.k == "var":
                self.assign(base.v, new, node)
            return
        if v.kind == "files":
            t = v
            self.file_words(t, False, lambda w: "chmod u+w " + w, node, "a property of a file")
            return
        if root.k == "var" and root.v.lower() in ("host", "psstyle"):
            return
        if v.kind == "object" and root.k == "var" and root.v.lower() not in ("_", "psitem") or root.k == "var" and \
                root.v.lower() in ("executioncontext", "myinvocation"):
            self.note("a property of an object the gate cannot follow is changed", node)
            return
        if target.k == "idx" and v.kind == "text":
            new = ps_unknown(many=True, computed=True)
            self.changed(v, new)
            if base.k == "var":
                self.assign(base.v, new, node)
        elif base.k == "var" and val.computed:
            self.assign(base.v, ps_unknown(v.kind, many=v.many, computed=True), node)
        elif base.k == "var" and val.items and v.table is None and v.kind == "text":
            self.assign(base.v, ps_unknown(v.kind, many=v.many, computed=True), node)

    def changed(self, old, new):
        """An array or a hashtable is changed: under every name it has."""
        if old is new:
            return

        def seen(v, depth=0):
            if v is old:
                return new
            if v.alts and any(seen(w, depth + 1) is not w for w in v.alts):
                return ps_unknown("object", many=True, computed=True)
            if v.table and depth < 5:
                table = {k: seen(w, depth + 1) for k, w in v.table.items()}
                if any(table[k] is not w for k, w in v.table.items()):
                    return PsVal(v.items, v.many, v.kind, table, v.block, v.inner, v.listed)
            return v
        self.work()
        for scope in self.scopes:
            for name, v in list(scope.items()):
                scope[name] = seen(v)

    # -- pipelines ---------------------------------------------------------------------------
    def do_bg(self, n):
        k = len(self.sink)
        v = self.stmt(n.a)
        if self.sink[-1:] == ["; "] and len(self.sink) > k:
            self.r.flat = False
            self.sink[k:] = ["{ "] + self.sink[k:] + ["} & "] if self.sink[k:].count("; ") > 1 else self.sink[k:-1] + [" & "]
        return v

    def do_chain(self, n):
        out = []

        def side(x):
            keep, self.sink = self.sink, []
            out.append(self.stmt(x) if x.k == "chain" else self.stmt(x))
            mine, self.sink = self.sink, keep
            if not mine:
                return [":"]
            if mine[-1] == "; ":
                mine.pop()
            if any(isinstance(e, str) and e != " | " for e in mine):
                return ["{ "] + mine + ["; }"]
            return mine
        a = side(n.a)
        self.skipped += 1
        if n.a.k == "chain" and a[0] == "{ " and all(e in (" && ", " || ", " | ") for e in a[1:-1] if isinstance(e, str)):
            a = a[1:-1]
        if n.v == "||":
            start = self.snapshot()
            b = side(n.b)
            self.merge([start, self.snapshot()])
        else:
            b = side(n.b)
        self.skipped -= 1
        self.sink.extend(a + [" %s " % n.v] + b + ["; "])
        return ps_list([v for v in out if v.items or v.many] or [PsVal()])

    def do_cmd(self, n):
        return self.pipeline([n])

    def do_expr(self, n):
        return self.pipeline([n])

    def do_pipe(self, n):
        return self.pipeline(n.v)

    def pipeline(self, elements):
        """The elements of a pipeline: each says what it runs, and gives its output to the next."""
        line, up = [], None         # the canonical pipeline so far; what flows out of it
        for k, el in enumerate(elements):
            keep, self.sink = self.sink, []
            if el.k == "expr":
                up = self.ev(el.a)
                entry = PS_NO_ENTRY
                if up.block and k + 1 == len(elements):
                    up = PsVal(up.items, up.many, up.kind, up.table, up.block, up.inner)
            else:
                fed, up = up if k else None, None
                entry, up, apart = self.command(el, fed, bool(line))
                if entry and k and not line and not apart and fed is not None and self.takes_input(entry):
                    line, entry = [], [self.cmd(self.feeder(fed), elements[k - 1]), " | "] + list(entry)
                elif apart:
                    before, self.sink = self.sink, keep
                    self.put(line)
                    keep, self.sink = self.sink, before
                    line = []
            mine, self.sink = self.sink, keep
            if mine:
                self.sink.extend(mine)
            if el.b:
                entry = self.redirected(list(entry), up, el)
            if entry:
                line += ([" | "] if line else []) + list(entry)
        self.put(line)
        return up if up is not None else PsVal()

    @staticmethod
    def takes_input(entry):
        """Does what the pipeline runs next read its input? (all but the commands the gate itself wrote)"""
        first = next((e for e in entry if isinstance(e, PsCmd)), None)
        return first is not None and first.label is None

    def feeder(self, val):
        """A command that prints `val`: what a program behind the pipe reads."""
        t = val.known and "\n".join(i.text for i in val.items)
        if not isinstance(t, str):
            return "echo " + self.word(PsText(ps_joined(val, "\n")))
        return ("printf '%s\\n' " if "\\" in t else "echo ") + ps_quote(t)

    def redirected(self, entry, up, el):
        """The redirections of one element."""
        words = []
        for r in el.b:
            if r.v == ">&":
                if r.x in "2*":
                    words.append("2>&1")
                continue
            val = self.ev(r.a)
            item = val.one or PsText(ps_joined(val))
            if item.text == "" and not val.items:
                w = "/dev/null"
            else:
                kind, p = ps_path(item, self.drives)
                if kind == "null":
                    w = "/dev/null"
                elif kind != "file":
                    self.note("a redirection to a place that is no file", r)
                    continue
                else:
                    if p.gaps and any(g.computed for g in p.gaps):
                        self.note("a redirection to a file named at run time", r)
                    w = self.word(p)
            self.wrote.add(w)
            op = {"1": r.v, "2": "2" + r.v, "*": "&" + r.v}.get(r.x, r.v)
            words.append(op + " " + w)
        if not words:
            return entry
        tail = " " + " ".join(words)
        cmds = [e for e in entry if isinstance(e, PsCmd)]
        if not cmds:
            return [self.cmd((self.feeder(up) if up is not None and (up.items or up.many) else ":") + tail, el)]
        last = entry[-1]
        if isinstance(last, PsCmd):
            entry[-1] = PsCmd(last.text + tail, last.at, last.end, last.label, last.name, last.words, last.soft)
            return entry
        self.r.flat = False
        return entry + [tail]

    # -- a command ------------------------------------------------------------------------------
    def command(self, n, up, piped):
        """(what it runs, its output, whether that stands apart from the pipeline before it)."""
        head = n.v[0]
        if head.k in ("str",):
            name = head.v
        else:
            v = self.ev(head)
            if v.block:
                return self.apart(lambda: self.run_code(v.block, n.v[1:], n, up, n.x == ".", nodes=True))
            name = v.text if v.kind != "files" or v.text else None
            if name is None:
                item = v.one or PsText([PsGap(True)])
                return self.native(item, n, up)
        name = name.strip()
        if not name:
            self.note("an empty command name", n)
            return PS_NO_ENTRY, PsVal(), False
        return self.named(name, n, up, piped, n.v[1:])

    def apart(self, fn):
        return PS_NO_ENTRY, fn(), True

    def named(self, name, n, up, piped, args):
        if len(args) > PS_MAX_WORDS:
            raise ParseError("a command of too many words")
        low = PS_MODULE_RE.sub("", name).lower()
        for _ in range(5):
            if low in self.aliases:
                self.r.renamed = True
                name, low = self.aliases[low], self.aliases[low].lower()
                low = PS_MODULE_RE.sub("", low)
            else:
                break
        if low in self.functions:
            f = self.functions[low]
            f[2] = self.r.renamed = True
            return self.apart(lambda: self.call_block(f[0], f[1], args, n, up))
        cmdlet = PS_ALIASES.get(low, low if low in PS_PARAMS or low in PS_QUIET or low in PS_CLOSED else None)
        if cmdlet is None and "get-" + low in PS_QUIET:
            cmdlet = "get-" + low       # (PowerShell tries `Get-` in front of a name it does not find)
        if cmdlet is None and PS_VERB_RE.match(low):
            cmdlet = low
        if cmdlet is not None:
            before = self.snapshot(), len(self.sink), len(self.r.notes), len(self.r.lines), self.said
            try:
                if low in PS_WEB_ALIASES and not self.binds(cmdlet, args):
                    raise PsUnbound("")
                return self.cmdlet(cmdlet, name, args, n, up, piped)
            except PsUnbound as e:
                if low not in PS_ALSO_PROGRAMS:
                    self.note("`%s` is given %s" % (name, e), n)
                    return self.other_cmdlet(cmdlet, n, args, up)
                self.restore(before[0])
                del self.sink[before[1]:], self.r.notes[before[2]:], self.r.lines[before[3]:]
        return self.native(PsText([name], True), n, up)

    # -- programs --------------------------------------------------------------------------------
    def program_name(self, item):
        """How a program is named in the canonical text: `C:\\…\\git.exe` is that path, `git.exe` git."""
        t = item.text
        if t is None:
            return ps_slashes(item)
        t = t.replace("\\", "/")
        stem = PS_EXE_RE.sub("", t)
        base = stem.rsplit("/", 1)[-1].lower()
        if "/" not in t:
            return PsText([stem if base in PS_TOOLS or not t.lower().endswith(".ps1") else "./" + t])
        if base in PS_TOOLS or "/node_modules/.bin/" in "/" + t:
            return PsText([stem])
        kind, p = ps_path(PsText([t]), self.drives)
        return p if kind == "file" else PsText([t])

    def argument_items(self, nodes):
        """The words a program is given: PsText, or None for any number of them."""
        out = []
        k = 0
        while k < len(nodes):
            a = nodes[k]
            k += 1
            if a.k == "param":
                dash = self.src[a.at] if self.anchor is None and a.at < len(self.src) and self.src[a.at] in PS_DASHES else "-"
                if a.a is None:
                    out.append(PsText([dash + a.v], True))
                    continue
                v = self.ev(a.a)
                spaced = self.anchor is None and self.src[a.at + len(a.v) + 2:a.at + len(a.v) + 3].isspace()
                if spaced:
                    out.append(PsText([dash + a.v + ":"], True))
                    out += v.items
                elif len(v.items) == 1 and not v.many:
                    out.append(PsText([dash + a.v + ":"] + v.items[0].parts, True))
                else:
                    out += [PsText([dash + a.v + ":"] + (i.parts if i.text is not None else [PsGap(True)])) for i in v.items]
                    if v.many:
                        out.append(None)
                continue
            if a.k == "str" and a.x is True and a.v == "--%" and k < len(nodes) and nodes[k].x == "verbatim":
                for w in ps_split_args(nodes[k].v):
                    parts = re.split(r"%([A-Za-z_]\w*)%", w)
                    out.append(PsText([p if j % 2 == 0 else PsGap(env=p.upper()) for j, p in enumerate(parts)]))
                k += 1
                continue
            if a.k == "array":
                out += self.array_words(a)
                continue
            if a.k == "var" and a.x:
                v = self.lookup(a.v, a)
                if v.table is not None or v.block:
                    self.note("a table splatted on a program", a)
                    continue
                out += v.items + ([None] if v.many else [])
                continue
            v = self.ev(a)
            self.run_inner(v, a)
            if v.kind == "block" or v.table is not None:
                out.append(PsText([PsGap()]))
                continue
            if a.k == "str" and a.x and (v.text == "~" or v.text.startswith(("~/", "~\\"))):
                out.append(ps_path(v.items[0], {})[1])
                continue
            out += v.items
            if v.many:
                out.append(None)
        return out

    def array_words(self, a):
        """`a,b` given to a program is that text, one word; `a, b` two."""
        vals = [self.ev(x) for x in a.v]
        if self.anchor is None and all(x.k in ("str", "num") and x.x is not False for x in a.v):
            text = self.src[a.at:a.end]
            if "`" not in text and "'" not in text and '"' not in text and a.end <= len(self.src):
                return [PsText([w], True) for w in text.split()]
        out = []
        for j, v in enumerate(vals):
            for i in v.items:
                out.append(PsText(i.parts + ([PsGap(True)] if j < len(vals) - 1 else [])))
        return out

    def native(self, name, n, up, nodes=None, items=None, label=None):
        """A program and its arguments."""
        nodes = n.v[1:] if nodes is None else nodes
        items = self.argument_items(nodes) if items is None else items
        prog = self.program_name(name)
        low = (prog.text or "").rsplit("/", 1)[-1].lower()
        if low == "cmd" and items is not None:
            return self.cmd_exe(items, n, up)
        if low == "wsl":
            return self.wsl(items, n)
        if low in ("pwsh", "powershell", "pwsh-preview"):
            got = self.inner_powershell(items, n, up)
            if got is not None:
                return got
        if low in PS_RUNS_CODE:
            self.note("`%s` runs code or a program the gate does not follow" % low, n, code=True)
        if low in ("robocopy", "xcopy") or low == "certutil" and any(
                i is not None and re.match(r"(?i)^[-/](urlcache|decode|encode)", i.text or "") for i in items):
            self.windows_copy(low, items, n)
        if low == "subst" and items and items[0] is not None and (items[0].text or "").endswith(":"):
            root = items[1] if len(items) > 1 else None
            self.drives[items[0].text[:-1].lower()] = root
        if low in ("setx",):
            self.note("`setx` sets a variable of the user's next shells", n)
        if n.x == "." and (name.text or "").lower().endswith(".ps1") or prog.text is not None and \
                prog.text.lower().endswith(".ps1"):
            prog = PsText([prog.text or ""])
            items = [PsText(["-File"], True), prog] + items
            prog = PsText(["pwsh"])
        if low == "where" and all(i is not None and re.match(r"^[\w.*-]+$", i.text or "/") for i in items):
            prog = PsText(["which"])            # (`where.exe`)
        texts = self.program_words(prog, items, n)
        entries = [self.cmd(texts[0], n, label)]
        for other in texts[1:]:
            # (what an older PowerShell hands over, what an unset variable leaves)
            self.others.append(self.cmd(other, n, label))
        if low in ("npm", "npx", "pnpm", "yarn") and any(
                i is not None and i.text is not None and PS_CMD_META_RE.search(i.text) and
                (not re.search(r"\s", i.text) or '"' in i.text) and not re.match(r"^[@^~><=\w./*%-]+$", i.text) for i in items):
            self.note("`%s` is a batch file on Windows, and an argument holds characters cmd reads (`& | < >`)" % low, n)
        return entries, ps_unknown(many=True), False

    def windows_copy(self, name, items, n):
        """`robocopy <from> <to> [files]`, `xcopy <from> <to>`, `certutil … <file>`: the files they write."""
        pos = [i for i in items if i is None or not re.match(r"^[-/][A-Za-z]", i.text or "")]
        if len(pos) < 2 or None in pos[:2]:
            return self.note("`%s` copies files the gate cannot tell" % name, n) if pos else None
        to = pos[-1] if name == "certutil" else pos[1]
        flags = {(i.text or "").lower() for i in items if i is not None}
        self.file_words(PsVal([to]), True, lambda w: "cp -r %s %s" % (self.word(ps_slashes(pos[0])), w), n, "`%s`" % name)
        if flags & {"/mir", "/purge"}:
            self.file_words(PsVal([to]), True, lambda w: "rm -r " + w, n, "`%s`" % name)
        return None

    def program_words(self, prog, items, n):
        def line(its):
            out = [self.word(prog)]
            for i in its:
                if i is None:
                    out.append("$ps_xs")
                else:
                    out.append(self.word(ps_slashes(i), i.bare))
            return " ".join(out)
        if len(items) > PS_MAX_WORDS:
            raise ParseError("a command of too many words")
        for i in items:
            self.sized(i)
        if any(g.computed for i in items if i is not None for g in i.gaps):
            self.note("an argument of `%s` is computed at run time" % (prog.text or "a program"), n)
        texts = [line(items)]
        if any(g.unset for i in items if i is not None for g in i.gaps):
            texts.append(line([i if i is None else i.without_unset() for i in items if i is None or i.without_unset().parts]))
        old = self.old_words(items)
        if old is not None:
            texts.append(line(old))
        return texts

    @staticmethod
    def old_words(items):
        """What Windows PowerShell 5.1 hands a program when it differs: it does not escape the `"` of
        an argument, nor the `\\` before the quote it adds, and drops an empty one. Else None."""
        if not any(i is not None and any(isinstance(p, str) and ('"' in p or p.endswith("\\")) for p in i.parts) or
                   i is not None and not i.parts for i in items):
            return None
        gaps, line = [], []
        for i in items:
            if i is None:
                gaps.append(None)
                line.append("\x01%d\x02" % (len(gaps) - 1))
                continue
            t = ""
            for p in i.parts:
                if isinstance(p, str):
                    t += p
                else:
                    gaps.append(p)
                    t += "\x01%d\x02" % (len(gaps) - 1)
            line.append('"%s"' % t if re.search(r"\s", t) else t)
        out = []
        for w in ps_split_args(" ".join(line)):
            parts = [p if k % 2 == 0 else gaps[int(p)] for k, p in enumerate(re.split("\x01([0-9]+)\x02", w))]
            out.append(None if None in parts else PsText(parts, True))
        same = [i for i in items]
        if len(out) == len(same) and all((a is None) == (b is None) and (a is None or a.parts == b.parts)
                                         for a, b in zip(out, same)):
            return None
        return out

    # -- shells inside -----------------------------------------------------------------------------
    def inner_powershell(self, items, n, up):
        """`pwsh -Command …`, `-EncodedCommand`: read here; None for the other forms."""
        k = 0
        while k < len(items):
            i = items[k]
            t = i.text if i is not None else None
            if t is None:
                self.note("another PowerShell is given arguments computed at run time", n)
                return PS_NO_ENTRY, ps_unknown(), False
            low = t.lower()
            low = "-" + low[1:] if low[:1] in ("/",) + tuple(PS_DASHES) and len(low) > 1 else low
            if not low.startswith("-") and low.endswith(".ps1"):
                return None
            if not low.startswith("-") or low in ("-c", "-cwa") or len(low) > 2 and "-commandwithargs".startswith(low):
                rest = items[k:] if not low.startswith("-") else items[k + 1:]
                if [r.text if r is not None else None for r in rest] in ([], ["-"]):
                    return None
                if any(r is None for r in rest):
                    self.note("another PowerShell runs a text built at run time", n, code=True)
                    return PS_NO_ENTRY, ps_unknown(), False
                blocks = [a for a in n.v[1:] if a.k == "sb"]
                if blocks:
                    return self.apart(lambda: self.run_code((blocks[0].v, [{}]), [], n))
                parts = []
                for r in rest:
                    parts += ([" "] if parts else []) + r.parts
                return self.apart(lambda: self.inner_text(PsVal([PsText(parts)]), n, "another PowerShell", child=True))
            if len(low) > 1 and "-encodedcommand".startswith(low) or low == "-ec":
                v = items[k + 1] if k + 1 < len(items) else None
                try:
                    code = base64.b64decode(v.text, validate=True).decode("utf-16-le")
                except Exception:
                    self.note("an encoded command the gate cannot decode", n, code=True)
                    return PS_NO_ENTRY, ps_unknown(), False
                return self.apart(lambda: self.inner_text(ps_text(code), n, "another PowerShell", child=True))
            if low in ("-f", "-fi", "-fil", "-file"):
                return None
            k += 2 if low in PS_SHELL_VALUED else 1
        return None

    def inner_text(self, val, node, who, child=False):
        """PowerShell code in a text: read in place. `child`: in a process of its own."""
        t = val.text
        if t is None:
            self.note("%s runs a text built at run time" % who, node, code=True)
            return ps_unknown("object", many=True, computed=val.computed)
        b, odd = parse_powershell(t)
        if odd:
            self.note("an escape PowerShell 5.1 and 7 read differently", node)
        keep = self.anchor, self.scopes, dict(self.functions), dict(self.aliases)
        self.anchor = self.anchor or node
        if child:
            self.scopes, self.functions, self.aliases = [{}], {}, {}
            self.raw("( ")
            self.r.flat = False
        try:
            return self.nested(lambda: self.block(b), node)
        finally:
            if child:
                self.raw(": ) ; ")
            self.anchor, self.scopes = keep[0], keep[1]
            if child:
                self.functions, self.aliases = keep[2], keep[3]

    def nested(self, fn, node):
        self.calls += 1
        try:
            if self.calls > PS_MAX_CALLS:
                self.note("code that runs itself, or nested too deep", node)
                return ps_unknown("object", many=True, computed=True)
            return fn()
        finally:
            self.calls -= 1

    def wsl(self, items, n):
        """`wsl [options] <command line>`: a line for the Linux shell, where `C:\\x` is /mnt/c/x."""
        k = 0
        while k < len(items) and items[k] is not None and (items[k].text or "").startswith("-"):
            t = items[k].text.lower()
            k += 1
            if t in ("-e", "--exec", "--"):
                break
            if t in ("-d", "--distribution", "-u", "--user", "--cd", "--shell-type"):
                k += 1
        rest = items[k:]
        if any(i is None or i.gaps for i in rest):
            self.note("`wsl` runs a command built at run time", n)
        if not rest:
            return [self.cmd("wsl", n)], ps_unknown(many=True), False
        words = [i.text if i is not None and i.text is not None else "$ps_x" for i in rest]
        # (a word with a blank keeps the quotes Windows puts around it; the shell reads the others)
        text = " ".join('"%s"' % w.replace('"', '\\"') if re.search(r"\s", w) or not w else w for w in words)
        text = re.sub(r"/mnt/([A-Za-z])/", lambda m: m.group(1).upper() + ":/", text)
        return [self.cmd("bash -c " + ps_quote(text), n)], ps_unknown(many=True), False

    def cmd_exe(self, items, n, up):
        """`cmd /c …`: its line, read by cmd's rules."""
        k = 0
        while k < len(items) and items[k] is not None and re.match(r"^/+[a-z](:\w+)?$", (items[k].text or "").lower()) and \
                (items[k].text or "").lower().strip("/") not in ("c", "k", "r"):
            if (items[k].text or "").lower().startswith("/v"):
                self.note("`cmd /v` changes how its line is read", n)
            k += 1
        t = items[k].text if k < len(items) and items[k] is not None else None
        if t is None:
            if up is not None and up.known and k >= len(items):
                return self.apart(lambda: self.cmd_text("\n".join(i.text for i in up.items), n))
            if up is not None or k < len(items):
                self.note("`cmd` runs a text built at run time", n, code=True)
            return [self.cmd("true", n)], ps_unknown(many=True), False
        m = re.match(r"^/+[ckr]", t, re.I)
        if not m:
            self.note("`cmd` is given an option the gate does not know", n)
            return PS_NO_ENTRY, ps_unknown(), False
        rest = [PsText([t[m.end():]])] if t[m.end():] else []
        rest += items[k + 1:]
        if any(i is None or i.text is None for i in rest):
            self.note("`cmd` runs a text built at run time", n, code=True)
            return PS_NO_ENTRY, ps_unknown(), False
        words = [i.text for i in rest]
        line = words[0] if len(words) == 1 else " ".join(
            '"%s"' % w if re.search(r"\s", w) and not w.startswith('"') else w for w in words)
        return self.apart(lambda: self.cmd_text(line, n))

    def cmd_text(self, text, node):
        """Lines of `cmd`, in a process of their own."""
        self.raw("( ")
        self.r.flat = False
        for line in re.sub(r"\^\r?\n", "", text).splitlines():
            if not re.match(r"[\s@]*(:|rem\b|echo\s+off\b|\Z)", line, re.I):
                cmd_line(line, self, node)
        self.raw(": ) ; ")
        return ps_unknown(many=True)

    # -- blocks and functions ------------------------------------------------------------------------
    def run_inner(self, val, node):
        """The script blocks somewhere in a value handed to a command: read as if it ran them."""
        for b in val.inner:
            self.run_code(b, [], node)

    def run_code(self, block, args, node, up=None, here=False, nodes=False):
        """`& { … }`, `{ … }.Invoke()`: the block with its arguments."""
        body, scopes = block
        keep = self.scopes
        if any(s is not None for s in scopes) and len(scopes) and not any(scopes[0] is s for s in keep):
            self.scopes = list(scopes)
        try:
            return self.call_block(body.a, body, args, node, up, here, nodes)
        finally:
            self.scopes = keep

    def call_block(self, params, body, args, node, up=None, here=False, nodes=True):
        """The body of a function or a block, its parameters bound to `args` (nodes, or values;
        None: unknown)."""
        def run():
            vals, named, unknown = [], {}, args is None
            if args is not None and nodes:
                vals, named, unknown = self.call_values(args, params)
            elif args:
                vals = list(args)
            tables = self.functions, self.aliases
            if not here:
                self.scopes = self.scopes + [{}]
                self.functions, self.aliases = dict(tables[0]), dict(tables[1])
            try:
                if params is not None:
                    vals = self.parameters(params, vals, named, unknown, up)
                self.scopes[-1]["args"] = ps_unknown(many=True) if unknown else PsVal(ps_list(vals).items, listed=True) if vals and all(
                    v.kind == "text" and not v.alts for v in vals) else ps_list(vals) if vals else PsVal()
                self.scopes[-1]["input"] = up if up is not None else ps_unknown(many=True)
                keep_a, body.a = body.a, None
                try:
                    if up is not None:
                        return self.over(up, self.current, lambda: self.body(body), body) if self.uses_item(body) else self.block(body)
                    return self.block(body)
                finally:
                    body.a = keep_a
            finally:
                if not here:
                    self.scopes = self.scopes[:-1]
                    self.functions, self.aliases = tables
                    for (alias, name), what in self.shared.items():
                        tables[alias][name] = what
        return self.nested(lambda: self.within("call", run), node)

    def current(self, val):
        self.scopes[-1]["_"] = self.scopes[-1]["psitem"] = val

    @staticmethod
    def uses_variables(body):
        return bool({x for x in ps_names(body) if not x.startswith("env:")} - {"_", "psitem", "args", "null", "true", "false"})

    @staticmethod
    def uses_item(body):
        return bool(ps_names(body) & {"_", "psitem"})

    def call_values(self, args, params):
        """The words of a call of a function: (positional values, {name: value}, whether some are not known)."""
        names = [p[0].lower() for p in params or ()]
        flags = {p[0].lower() for p in params or () if PS_SWITCH_RE.search(p[2])}
        other = {x: p[0].lower() for p in params or () for m in PS_ALIAS_RE.finditer(p[2]) for x in re.findall(r"[\w-]+", m.group(1))}
        vals, named, unknown, k = [], {}, False, 0
        while k < len(args):
            a = args[k]
            k += 1
            if a.k == "param" and a.v != "-":
                hits = [x for x in names if x == a.v.lower()] or [y for x, y in other.items() if x == a.v.lower()] or \
                    sorted({other.get(x, x) for x in names + list(other) if x.startswith(a.v.lower())})
                if a.a is not None:
                    v = self.ev(a.a)
                elif k < len(args) and args[k].k != "param" and hits and hits[0] not in flags:
                    v = self.ev(args[k])
                    k += 1
                else:
                    v = ps_text("True")
                if len(hits) == 1:
                    named[hits[0]] = v
                elif names or a.a is not None:
                    unknown = True
                    vals.append(ps_text("-" + a.v) if a.a is None else ps_unknown(computed=True))
                else:
                    vals.append(ps_text("-" + a.v))
                continue
            if a.k == "var" and a.x:
                v = self.lookup(a.v, a)
                if v.table is not None:
                    named.update({t: x for t, x in v.table.items() if t in names})
                    unknown = unknown or any(t not in names for t in v.table)
                else:
                    vals += [PsVal([i], kind=v.kind) for i in v.items]
                    unknown = unknown or v.many
                continue
            v = self.ev(a)
            if a.k == "num" and str(self.number(a.v)) != a.v:
                v = ps_unknown(computed=True)       # (`007` for a `[string]`, 7 for an `[int]`)
            vals.append(v)
        return vals, named, unknown

    def parameters(self, params, vals, named, unknown, up=None):
        """Binds `params` in the current scope; the values left over. `up`: what is piped in."""
        vals = list(vals)
        last = None
        places = [PS_POSITION_RE.search(p[2]) for p in params]
        order = [p for _, p in sorted(((int(m.group(1)), p) for m, p in zip(places, params) if m), key=lambda x: x[0])] + [
            p for m, p in zip(places, params) if not m]
        for name, default, attrs in order:
            low = name.lower()
            if low in named:
                v = named[low]
            elif up is not None and "pipeline" in attrs:
                v = up if "bypropertyname" not in attrs and len(up.items) == 1 and not up.many else ps_unknown(
                    "files" if up.kind == "files" else "object", many=True, computed=True)
                if up.known and len(up.items) <= PS_MAX_CHOICES:
                    v = self.either([PsVal([i], kind=up.kind) for i in up.items] + ([v] if "bypropertyname" in attrs else []))
            elif PS_SWITCH_RE.search(attrs):
                v = ps_unknown() if unknown else ps_text("False")
            elif vals and "valuefromremaining" in attrs:
                v, vals = ps_list(vals), []
            elif vals and (not any(places) or PS_POSITION_RE.search(attrs)):
                v = vals.pop(0)
                last = low
            elif unknown:
                v = ps_unknown()
            else:
                v = self.ev(default) if default is not None else PsVal()
            self.scopes[-1][low] = self.typed_as(v, attrs)
        if vals and last is not None:
            # (more words than parameters: the last one takes them all, when it is declared so)
            v = self.scopes[-1][last]
            self.scopes[-1][last] = self.either([v, ps_list([v] + vals)])
        return vals

    def typed_as(self, v, attrs):
        """A value given to a parameter declared `[int]`, `[string]`…"""
        kinds = set(PS_TYPE_RE.findall(attrs))
        if v.kind != "text" or v.alts or not v.items or v.text is None and not v.known:
            return v
        if "array" in kinds or "[]" in attrs:
            return PsVal(v.items, v.many, listed=True)
        if kinds & PS_NUMBERS:
            k = self.number(v.text)
            return ps_text(str(k), True, True) if k is not None and kinds & {"int", "int32", "long", "int64"} else ps_unknown(computed=True)
        if "string" in kinds:
            return PsVal([PsText(ps_joined(v))])
        return ps_unknown() if kinds & {"bool", "boolean"} else v

    def per_item(self, val, block, node):
        """`$x | ForEach-Object { … }`, `.ForEach({ … })`."""
        body, _ = block
        if body.a is not None or body.b:
            return self.call_block(body.a, body, [], node, val, True, False)
        return self.nested(lambda: self.over(val, self.current, lambda: self.body(body), body), node)

    # -- cmdlets -------------------------------------------------------------------------------------
    def binds(self, cmdlet, args):
        try:
            _, spell = ps_binding(cmdlet)
        except KeyError:
            return False
        named = [a for a in args if a.k == "param"]
        return all(a.v == "-" or ps_parameter(a.v, spell) for a in named) and not any(
            a.k == "str" and a.x and a.v.startswith("--") for a in args)

    def bind(self, cmdlet, args):
        """The parameters of a cmdlet call."""
        order, spell = ps_binding(cmdlet)
        b, loose, k = PsBound(), [], 0
        b.nodes = {}

        def put(name, v):
            if name in ("whatif", "confirm") and cmdlet in PS_CHANGES_STATE:
                self.note("`%s -%s` may not take effect" % (self.title(cmdlet), name), args[0])
            if name in ("outvariable", "pipelinevariable", "errorvariable", "warningvariable", "informationvariable", "variable") \
                    and name != "variable" or name == "variable" and cmdlet == "tee-object":
                if v.text:
                    self.scopes[-1][v.text.lstrip("+").lower()] = ps_unknown("object", many=True, computed=True)
            if name in b:
                raise PsUnbound("`-%s` twice" % name)
            b[name] = v
        while k < len(args):
            a = args[k]
            k += 1
            if a.k == "param" and a.v != "-":
                p = ps_parameter(a.v, spell)
                if p is None:
                    raise PsUnbound("`-%s`, a parameter the gate does not know" % a.v)
                if a.a is not None:
                    v = self.ev(a.a)
                elif not p[1]:
                    v = ps_text("True")
                elif k < len(args) and args[k].k != "param":
                    v = self.ev(args[k])
                    k += 1
                else:
                    raise PsUnbound("`-%s` without a value" % a.v)
                put(p[0], v)
                continue
            if a.k == "param":
                loose += [self.ev(x) if x.k != "param" else ps_text("-" + x.v) for x in args[k:]]
                break
            if a.k == "var" and a.x:
                v = self.lookup(a.v, a)
                if v.table is not None:
                    for t, x in v.table.items():
                        p = ps_parameter(t, spell) if t != "\0" else None
                        if p is None:
                            raise PsUnbound("parameters computed at run time" if t == "\0" else
                                            "`-%s`, a parameter the gate does not know" % t)
                        put(p[0], x)
                elif v.many or not v.known:
                    raise PsUnbound("parameters computed at run time")
                else:
                    loose += [PsVal([i], kind=v.kind) for i in v.items]
                continue
            if a.k == "str" and a.x is True and a.v == "--%":
                raise PsUnbound("`--%`")
            loose.append(self.ev(a))
        if "literalpath" in b:
            order = [o for o in order if o not in ("path", "filepath")]
        b.rest = []
        order = [o for o in order if o not in b]
        for v in loose:
            if order:
                b[order.pop(0)] = v
            else:
                b.rest.append(v)
        for v in b.values():
            self.run_inner(v, None if not args else args[0])
        return b

    def cmdlet(self, name, written, args, n, up, piped):
        fn = getattr(self, "c_" + name.replace("-", "_"), None)
        if name in PS_CLOSED:
            for a in args:
                self.give_up(a)
            self.note("`%s` %s" % (written, PS_CLOSED[name]), n)
            return PS_NO_ENTRY, ps_unknown("object", many=True), False
        if name in PS_WRITE_ONE:
            b = self.bind(name, args)
            for p in PS_WRITE_ONE[name] + ("literalpath",):
                if p in b and not (p == "literalpath" and name == "compress-archive"):
                    self.write_file(b[p], ps_unknown(), "`%s`" % self.title(name), n, literal=p == "literalpath", append=True)
            return PS_NO_ENTRY, PsVal(), True
        if fn is not None:
            b = self.bind(name, args) if name in PS_PARAMS else None
            if b is not None and b.rest and name not in ("write-output", "write-host", "foreach-object", "join-path", "mkdir",
                                                        "out-null"):
                raise PsUnbound("more words than it takes")
            if b is not None and name not in PS_BLOCK_TAKERS:
                for k, v in b.items():
                    if v.block and k != "newname" and (up is not None or k != "value"):
                        # `gci x | Copy-Item -Destination { … }`: worked out for each item
                        self.current(up if up is not None else ps_unknown("object"))
                        b[k] = self.block(v.block[0])
            self.said_as = self.title(name), name, self.pattern_words(name, args)
            return fn(b if b is not None else args, n, up, piped)
        if name in PS_QUIET:
            return self.quiet_cmdlet(name, args, n, up, piped)
        return self.other_cmdlet(name, n, args, up)

    @staticmethod
    def title(name):
        return "-".join(p[:1].upper() + p[1:] for p in name.split("-")) if name not in PS_TITLES else PS_TITLES[name]

    def pattern_words(self, name, args):
        """The words of a cmdlet call as a pattern of the project would spell them."""
        out = []
        for a in args:
            if a.k == "param":
                out.append("-" + a.v)
                if a.a is None:
                    continue
                a = a.a
            t = a.v if a.k in ("str", "num") else None
            out.append(t if t is not None else "\0")
        return out

    def give_up(self, a):
        """An argument of a command that is not followed: what it runs itself is still read."""
        if a.k == "param":
            if a.a is not None:
                self.give_up(a.a)
            return
        if a.k == "var" and a.x:
            return
        v = self.ev(a)
        self.run_inner(v, a)
        if v.block:
            self.run_code(v.block, [], a)

    def other_cmdlet(self, name, n, args, up):
        """A cmdlet of a module the gate does not know: a program by that name."""
        items = []
        for a in args:
            if a.k == "param":
                items.append(PsText(["-" + a.v], True))
                if a.a is None:
                    continue
                a = a.a
            if a.k == "var" and a.x:
                items.append(None)
                continue
            v = self.ev(a)
            self.run_inner(v, a)
            if v.block:
                self.run_code(v.block, [], a)
            items += [ps_path(i, self.drives)[1] if i.parts else i for i in v.items if v.table is None and not v.block]
        text = " ".join([name] + ["$ps_xs" if i is None else self.word(i, i.bare) for i in items])
        return [self.cmd(text, n)], ps_unknown("object", many=True), False

    def quiet_cmdlet(self, name, args, n, up, piped):
        """A cmdlet that only prints or computes. Its script blocks (`Where-Object { … }`) run."""
        vals, k = [], 0
        for a in args:
            if a.k == "param":
                if a.v.lower() in ("ov", "outvariable", "pv", "pipelinevariable") or \
                        "outvariable".startswith(a.v.lower()) and len(a.v) > 3:
                    k = 1
                if a.a is None:
                    continue
                a = a.a
            if a.k == "var" and a.x:
                v = self.lookup(a.v, a)
                self.run_inner(v, a)
                continue
            v = self.ev(a)
            if k and v.text:
                self.scopes[-1][v.text.lstrip("+").lower()] = ps_unknown("object", many=True)
                k = 0
            self.run_inner(v, a)
            if v.block:
                self.over(up if up is not None else ps_unknown("object"), self.current, lambda v=v: self.run_code(
                    v.block, [], n, here=True), v.block[0])
            vals.append(v)
        if name in PS_READ_FILES and vals and vals[0].items and vals[0].kind != "block":
            w = self.path_words(vals[0], False)
            return [self.cmd("cat " + " ".join(w or ['"$ps_x"']), n, None, name, self.pattern_words(name, args))], \
                ps_unknown("object" if name != "import-csv" else "text", many=True), False
        entry = [self.cmd("cat", n, self.title(name), name, self.pattern_words(name, args))] if piped else PS_NO_ENTRY
        src = up if up is not None else vals[0] if vals else None
        if name == "convertto-json":
            return entry, PsVal([PsText(["{", PsGap()])]) if src is not None and (src.table is not None or src.kind != "text") \
                else ps_unknown(computed=src is not None and src.known), False
        if name.startswith("convertfrom-") or name in PS_REWORKS:
            return entry, ps_unknown("text" if name == "out-string" else "object", many=True, computed=src is not None and (
                src.computed or src.known and bool(src.items) and src.kind in ("text", "files"))), False
        if name in ("write-error", "write-warning", "write-verbose", "write-debug", "write-progress", "write-information",
                    "out-default", "out-host", "start-sleep", "clear-host", "set-strictmode"):
            return entry, PsVal(), False
        if up is not None and name in ("sort-object", "get-unique"):
            return entry, self.fewer(up), False
        return entry, ps_unknown("text" if name.startswith("convert") or name in ("out-string", "get-date", "get-random")
                                 else "object", many=True), False


def ps_names(body):
    """The variables a piece of code reads or writes."""
    todo, out = [body], set()
    while todo:
        x = todo.pop()
        if isinstance(x, (list, tuple)):
            todo += x
        elif x is not None and not isinstance(x, (str, bool)):
            if x.k == "var":
                out.add(x.v.lower())
            todo += [x.v, x.a, x.b]
    return out


PS_TITLES = {"get-childitem": "Get-ChildItem", "mkdir": "mkdir", "foreach-object": "ForEach-Object", "set-itemproperty":
             "Set-ItemProperty", "new-psdrive": "New-PSDrive", "invoke-webrequest": "Invoke-WebRequest",
             "invoke-restmethod": "Invoke-RestMethod", "start-threadjob": "Start-ThreadJob"}
# Options of pwsh/powershell that take a value
PS_SHELL_VALUED = {"-executionpolicy", "-ex", "-exec", "-ep", "-inputformat", "-if", "-outputformat", "-of", "-o",
                   "-windowstyle", "-w", "-workingdirectory", "-wd", "-configurationname", "-config", "-configurationfile",
                   "-custompipename", "-settingsfile", "-settings", "-version", "-v", "-psconsolefile"}


def read_batch(text):
    """The PsReading of a batch file (`.cmd`, `.bat`)."""
    tr = PsTranslator(text)
    tr.cmd_text(text, Ps("cmd", 0, len(text), []))
    return tr.r.close()


def read_powershell(text, inherits=False, old=False):
    """The PsReading of `text`. `old`: read by Windows PowerShell 5.1, where `` `e `` and
    `` `u{…} `` are the letters themselves. ParseError when it cannot be read."""
    block, odd = parse_powershell(text, old)
    tr = PsTranslator(text, inherits)
    try:
        r = tr.program(block)
    except RuntimeError:            # RecursionError
        raise ParseError("nested too deep")
    r.odd = odd
    return r.close()
