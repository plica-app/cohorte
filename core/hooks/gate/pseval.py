"""`PsEval`: what PowerShell expressions are worth, as far as the text alone says it.

Variables the call assigns, literals, `+`, `-f`, `-join`, `[char]`, `Join-Path`… give known texts; a
branch gives alternatives, each judged; what only the run knows is a gap. A gap made of known
pieces the gate cannot work out is `computed`: in a command or a path it is never let through.
Static .NET calls that write files are commands of their own; a type or a method that is not
known to only compute is a note, and a note makes the call unsure.
"""

import os
import re

from .runtime import home_dir
from .psparse import parse_powershell
from .pstables import PS_FILE_CALLS, PS_LOCAL_RE, PS_PURE_METHODS, PS_PURE_STATIC, PS_PURE_TYPES, PS_WEB_METHODS
from .psvalues import (
    ps_array, ps_item, ps_joined, ps_list, PS_MAX_LIST, PS_MAX_TEXT, ps_parent, ps_sized, ps_text, ps_texts, ps_unknown,
    PsFiles, PsGap, PsText, PsVal,
)

PS_MAX_PARTS = 5000         # texts and pieces of texts in one value
# Variables PowerShell sets itself: known to hold nothing the call chose
PS_AUTOMATIC = set("""? ^ $ args input pid psversiontable error matches myinvocation host pscommandpath
pshome psculture psuiculture executioncontext stacktrace lastexitcode iswindows islinux ismacos iscoreclr
psboundparameters pscmdlet this event sender eventargs eventsubscriber foreach switch nestedpromptlevel psitem _
psscriptroot shellid profile consolefilename enabledexperimentalfeatures psedition""".split())
# …and those it keeps, or that change what every later command does
PS_READ_ONLY = {"true", "false", "home", "pid", "pshome", "host", "executioncontext", "shellid", "pwd", "whatifpreference",
                "confirmpreference"}
PS_SCOPES = {"global", "script", "local", "private", "using"}
# Environment variables that name folders: the hook runs with the same ones
PS_FOLDER_VARS = {"temp", "tmp", "tmpdir", "appdata", "localappdata", "systemroot", "windir", "programfiles", "programdata",
                  "programfiles(x86)", "systemdrive", "public", "allusersprofile"}
PS_CASED_ENV = ("GIT_", "COHORTE_", "CLAUDE_", "NODE_", "NPM_", "PATH", "HOME", "BASH_", "ENV", "PYTHON", "SHELL")
PS_TELLING_RE = re.compile(r"(?i)^[-+:]|claude|cohorte|\.git\b|settings|\.(?:json|ok)$")     # (a part of a name the rules look for)
PS_REGEX_LITERAL_RE = re.compile(r"^(?:[^\\.^$*+?()\[\]{}|]|\\[^A-Za-z0-9]|\\[nrt])*\Z")
PS_SHARE_RE = re.compile(r"(?:\A|::)[\\/]{2}[\w.$-]*(?:[\\/]|\Z)|[\\/]\?\?[\\/]")
PS_FILE_PROPS = {"fullname", "pspath", "path", "providerpath", "target", "resolvedtarget", "definition", "source"}


class PsEval(object):
    # -- variables -----------------------------------------------------------------------
    def lookup(self, name, node=None):
        low = name.lower()
        space, _, rest = low.partition(":")
        if rest and space in PS_SCOPES:
            low, space, rest = rest, low, ""
        if rest:
            if space == "env":
                return self.env_value(name.split(":", 1)[1])
            if space in ("function", "alias"):
                f = self.functions.get(rest) if space == "function" else None
                if f is not None:
                    return PsVal([PsText([PsGap(True)])], kind="block", block=(f[1], list(self.scopes)))
                return ps_unknown(computed=True)
            if space == "variable":
                return self.lookup(rest)
            return ps_unknown(kind="text")          # (`${c:\x.txt}`: what the file holds)
        for scope in reversed(self.scopes):
            if low in scope:
                v = scope[low]
                return self.chosen(("var", low), v.alts) if v.alts else v
        if low in ("true", "false"):
            return ps_text(low.capitalize())
        if low == "null":
            return PsVal()
        if low == "home":
            return ps_text(home_dir().replace("\\", "/"))
        if low == "pwd":
            return PsVal([PsText([PsGap(env="PWD")])], kind="files")
        if low == "ofs":
            return ps_text(" ")
        if low in ("_", "psitem"):
            return ps_unknown(kind="object")
        if low == "matches":
            return ps_unknown(computed=True)
        if low in PS_AUTOMATIC:
            return ps_unknown(kind="object" if low in ("executioncontext", "myinvocation", "pscmdlet", "this") else "text",
                              many=low in ("args", "input"))
        return ps_unknown(unset=not self.inherits, computed=False)

    def env_value(self, name):
        low = name.lower()
        if low in self.environ:
            v = self.environ[low]
            return self.chosen(("env", low), v.alts) if v.alts else v
        if "\0" in self.environ:
            return ps_unknown(computed=True)
        if low in ("userprofile", "home"):
            return ps_text(home_dir().replace("\\", "/"))
        real = {k.lower(): v for k, v in os.environ.items()} if low in PS_FOLDER_VARS else {}
        if low == "temp" and low not in real:
            low = "tmpdir"
        if real.get(low):
            return ps_text(real[low].replace("\\", "/").rstrip("/") or "/")
        if not re.match(r"^[A-Za-z_]\w*$", name):
            return ps_unknown()
        if name not in os.environ and name.upper().startswith(PS_CASED_ENV):
            name = name.upper()
        return PsVal([PsText([PsGap(env=name)])])

    def assign(self, name, val, node):
        low = name.lower()
        space, _, rest = low.partition(":")
        if rest and space in PS_SCOPES:
            low = rest
            for scope in ([self.scopes[0]] if space in ("global", "script") else []) + [self.scopes[-1]]:
                scope[rest] = val
            return
        if rest and space == "env":
            return self.set_env(name.split(":", 1)[1], val, node)
        if rest and space == "variable":
            return self.assign(rest, val, node)
        if rest and space == "function":
            return self.define(rest, val, node)
        if rest and space == "alias":
            return self.name_alias(rest, val, node)
        if rest:
            # `${C:\x.txt} = 'text'` writes the file
            return self.write_file(PsVal([PsText([name])]), val, "an assignment to `${%s}`" % name, node)
        if low == "null":
            return
        if low in PS_READ_ONLY:
            self.note("`$%s` is given another value, which PowerShell may refuse" % name, node)
        if low == "psdefaultparametervalues":
            self.note("`$PSDefaultParameterValues` changes the parameters of the commands that follow", node)
        if low in self.typed:
            val = self.ev_cast_value(self.typed[low], val)
        self.scopes[-1][low] = val
        for seen in self.tried:
            seen.setdefault(low, []).append(val)

    def set_env(self, name, val, node):
        """`$env:NAME = …`: exported, like in a shell; an empty value removes it."""
        low = name.lower()
        if not re.match(r"^[A-Za-z_][\w()]*$", name):
            return self.note("an environment variable named at run time", node)
        self.environ[low] = val
        up = name.upper()
        if low in ("userprofile", "homepath", "homedrive"):
            up = "HOME"
        t = val.one or PsText(self.joined(val))
        for n in dict.fromkeys([up, name]) if up != "HOME" else ["HOME"]:
            if not re.match(r"^\w+$", n):
                continue
            gone = not val.items and not val.many
            if re.match(r"^(LC_[A-Z]+|LANG|LANGUAGE|TZ|NO_COLOR|FORCE_COLOR|COLUMNS|TERM|CI)$", n) and (
                    gone or re.match(r"^[\w.:@+-]*$", t.text or "/")):
                continue
            if gone:
                self.say("unset " + n, node, "$env:" + name)
            else:
                self.say("export %s=%s" % (n, self.word(t)), node, "$env:" + name)

    # -- a value among several -------------------------------------------------------------
    def chosen(self, key, options):
        """One of `options`: the statement being read is read again for each of the others."""
        if self.pick is None:
            return ps_unknown(computed=True)
        k = self.pick.get(key, 0)
        self.menu[key] = len(options)
        return options[min(k, len(options) - 1)]

    # -- expressions -----------------------------------------------------------------------
    def ev(self, n):
        self.work()
        v = getattr(self, "ev_" + n.k, self.ev_other)(n)
        if v.items and isinstance(v.items[0].parts[0] if v.items[0].parts else None, str) and any(
                i.parts and isinstance(i.parts[0], str) and PS_SHARE_RE.search(i.parts[0]) for i in v.items):
            self.r.flat = False                 # (`\\host\share`: reading it reaches another machine)
        self.work(v.size // 100)            # (what follows copies it, or searches in it)
        if len(v.items) > PS_MAX_PARTS or sum(len(i.parts) for i in v.items) > PS_MAX_PARTS:
            return ps_unknown("object", many=True, computed=True)       # (`$a = $a + $a`, over and over)
        return v

    def ev_other(self, n):
        return self.stmt(n)

    def ev_str(self, n):
        return ps_text(n.v, bare=n.x is True)

    def ev_xstr(self, n):
        parts = []
        for p in n.v:
            if isinstance(p, str):
                parts.append(p)
            else:
                parts += self.joined(self.ev(p))
        return PsVal([PsText(parts, bare=bool(n.x))])

    def joined(self, v):
        """`ps_joined`, with the `$OFS` of the call: a blank, unless the call names that variable."""
        return [PsGap(True)] if self.odd_joins and len(v.items) > 1 else ps_joined(v)

    def ev_num(self, n):
        if n.x == "arg" or re.match(r"^(0|[1-9]\d{0,8})\.\d{0,8}[1-9]\Z", n.v):
            return ps_text(n.v, bare=True, num=True)
        k = self.number(n.v)            # (`1.0` and `1kb` are written 1 and 1024)
        return ps_text(str(k), bare=True, num=True) if k is not None else ps_unknown(computed=True)

    @staticmethod
    def number(t):
        """The integer a text is, else None."""
        if t is None or not re.match(r"^[+-]?\d{1,18}$", t):
            m = re.match(r"^0[xX]([0-9a-fA-F]{1,15})$", t or "")
            return int(m.group(1), 16) if m else None
        return int(t)

    def ev_var(self, n):
        return self.lookup(n.v, n)

    def ev_sub(self, n):
        return self.single(self.block(n.v))

    def ev_arr(self, n):
        v = self.block(n.v)
        if not v.items and not v.many and not v.listed and len(n.v.v) == 1 and n.v.v[0].k == "expr":
            return ps_unknown("object", many=True, computed=True)       # (`@($x)`: empty, or an array of one `$null`)
        v = ps_list([PsVal(), v])
        return PsVal(v.items, v.many, v.kind, None, None, v.inner, True)

    def ev_paren(self, n):
        return self.value(n.v)

    def value(self, st):
        """What a statement gives to who asks for its value: one output is that value, not an array."""
        v = self.stmt(st)
        return v if st.k == "expr" else self.single(v)

    def single(self, v):
        if v.alts:
            return self.either([self.single(w) for w in v.alts])
        if not v.items and not v.many and v.table is None and not v.block:
            return PsVal()              # (nothing came out: `$null`, not an empty array)
        if len(v.items) > 1 and any(i.val is not None and (i.val.many or not i.val.items) for i in v.items):
            return self.fewer(v)        # (nothing, as an item, does not come out)
        return ps_item(v.items[0], v.kind) if len(v.items) == 1 and not v.many and (v.listed or v.items[0].val is not None) else v

    @staticmethod
    def doubtful(v):
        """`v`, when some of it may be missing or come again."""
        if not v.items and not v.many or v.table is not None or v.block:
            return v
        return PsVal([PsText([PsGap()], True, True) if i.num else i for i in v.items] + ([PsText([PsGap(True)])] if v.spelled else []),
                     True, v.kind, inner=v.inner)

    def ev_sb(self, n):
        return PsVal([PsText([PsGap()])], kind="block", block=(n.v, list(self.scopes)))

    def ev_hash(self, n):
        table, inner = {}, []
        for k, st in n.v:
            v = self.value(st)
            t = self.ev(k).text
            if t is None:
                t = "\0"
            table[t.lower()] = v
            inner += v.inner + ([v.block] if v.block else [])
        return PsVal([PsText([PsGap()])], kind="table", table=table, inner=inner)

    def ev_array(self, n):
        return ps_array([self.ev(x) for x in n.v])

    def ev_type(self, n):
        return PsVal([PsText([PsGap()])], kind="type:" + self.type_name(n.v))

    @staticmethod
    def type_name(v):
        v = v.split(",")[0].strip().lower().replace("`", "").split("[")[0]
        v = v.rstrip("0123456789") if v.startswith("system.collections") else v
        return v[7:] if v.startswith("system.") else v

    def ev_cast(self, n):
        v = self.ev(n.a)
        name = n.v.lower().replace("system.", "", 1)
        base = self.type_name(n.v)
        if name in ("string",):
            if not v.items and not v.many and not v.listed and v.table is None and not v.block:
                return self.either([ps_text(""), PsVal()])      # (`$null`, or the nothing a pipe gave)
            return PsVal([PsText(self.joined(v))]) if v.kind != "block" else v
        if name in ("string[]", "object[]", "array", "object", "psobject"):
            if not name.endswith("]") and name != "array" or v.listed and (name != "string[]" or all(i.val is None for i in v.items)):
                return v                # (the same array)
            if v.table is not None or v.block or v.alts or name == "object[]" or name == "array":
                return PsVal(v.items, v.many, v.kind, None, None, v.inner, True) if not v.alts and v.table is None and not v.block \
                    else ps_unknown("object", many=True, computed=True)
            return PsVal([PsText(ps_joined(PsVal([i]))) for i in v.items], v.many, v.kind, listed=True)
        if name in ("pscustomobject", "hashtable", "ordered", "management.automation.pscustomobject"):
            return v
        if name == "void":
            return PsVal()
        if name in ("char", "char[]"):
            out = []
            for i in v.items:
                t = i.text
                num = self.number(t) if t is not None and i.num else None
                if num is not None and 0 <= num < 0xD800:
                    out.append(PsText([chr(num)]))
                elif t is not None and not i.num and len(t) <= PS_MAX_LIST:
                    out += [PsText([c]) for c in t]
                else:
                    out.append(PsText([PsGap(t is not None or v.computed)]))
            return PsVal(out, v.many or any(i.text is not None and len(i.text) > PS_MAX_LIST for i in v.items), listed=name != "char")
        if name in ("int", "long", "int32", "int64", "int[]") and all(self.number(i.text) is not None for i in v.items):
            return PsVal([PsText([str(self.number(i.text))], True, True) for i in v.items], v.many)
        if base in ("scriptblock", "management.automation.scriptblock"):
            return self.code_value(v, n)
        if base in ("io.fileinfo", "io.directoryinfo"):
            return PsVal(v.items, v.many, "files")
        if base not in PS_PURE_TYPES and base not in ("bool", "switch", "securestring", "mailaddress", "net.mail.mailaddress",
                                                       "validatenotnullorempty", "parameter", "cmdletbinding"):
            self.note("a value made a `[%s]`, a type the gate does not know" % n.v, n)
        return ps_unknown(computed=v.known and bool(v.items) and base not in ("bool", "switch", "xml", "xml.xmldocument",
                                                                             "version", "datetime"), kind="text")

    def code_value(self, v, node):
        """A script block made of a text."""
        if v.block:
            return v
        t = v.text
        if t is None:
            self.note("a script block is made of a text built at run time", node, code=True)
            return ps_unknown("object", computed=True)
        b, odd = parse_powershell(t)
        return PsVal([PsText([PsGap()])], kind="block", block=(b, list(self.scopes)))

    def ev_un(self, n):
        v = self.ev(n.a)
        if n.v == "join":
            return PsVal([PsText([p for i in v.items for p in i.parts])]) if not v.many else ps_unknown(computed=v.computed)
        if n.v in ("split", "isplit", "csplit"):
            t = v.text
            return ps_texts(t.split()) if t is not None \
                else ps_unknown(many=True, computed=v.computed)
        if n.v in ("+", "-") and self.number(v.text) is not None:
            x = self.number(v.text)
            return ps_text(str(-x if n.v == "-" else x), True, True)
        if n.v[-2:] in ("++", "--") and n.a.k in ("var", "mem", "idx"):
            x = self.number(v.text)
            new = ps_text(str(x + (1 if "+" in n.v else -1)), True, True) if x is not None else self.a_number()
            self.give(n.a, new, n)
            return v if n.v.startswith("post") else new
        return ps_unknown()

    @staticmethod
    def a_number():
        """A number only the run knows: it spells nothing."""
        return PsVal([PsText([PsGap()], True, True)])

    def ev_tern(self, n):
        self.ev(n.v[0])
        k = self.chosen(("tern", n.at), [1, 2]) if self.pick is not None else None
        return self.ev(n.v[k]) if k in (1, 2) else ps_unknown(computed=True)

    def ev_bin(self, n):
        op = n.v
        a = self.ev(n.a)
        if op == "??":
            if a.known:
                return a if a.items else self.ev(n.b)
            k = self.chosen(("??", n.at), [0, 1])
            return self.ev(n.b) if k == 1 else a
        start = self.snapshot() if op in ("and", "or") else None
        b = self.ev(n.b)
        if start is not None:
            self.merge([start, self.snapshot()])
        exact = op in ("creplace", "csplit")
        op = op[1:] if op[0] in "ic" and op[1:] in ("replace", "split") else op
        if op == "+":
            return self.plus(a, b)
        if op == "*":
            t, k = a.text, self.number(b.text)
            if t is not None and k is not None:
                x = self.number(t) if a.items[0].num else None
                if x is not None:
                    return ps_text(str(x * k), True, True)
                if 0 <= k and len(t) * k <= PS_MAX_TEXT:
                    return ps_text(t * k)
            return ps_unknown(computed=a.known and b.known)
        if op == "..":
            x, y = self.number(a.text), self.number(b.text)
            if x is not None and y is not None and abs(y - x) < PS_MAX_LIST:
                step = 1 if y >= x else -1
                return PsVal([PsText([str(k)], True, True) for k in range(x, y + step, step)], listed=True)
            return ps_unknown(many=True, computed=x is None and a.known)
        if op == "f":
            return self.formatted(a, b)
        if op == "join":
            if a.many or b.text is None:
                return ps_unknown(computed=a.computed or a.known)
            return PsVal([PsText(ps_joined(a, b.text))])
        if op in ("replace", "split"):
            return self.replaced(op, a, b, exact)
        if op == "as":
            return a
        if op in ("-", "/", "%", "band", "bor", "bxor", "shl", "shr"):
            x, y = self.number(a.text), self.number(b.text)
            if x is not None and y is not None:
                if op in "/%" and (not y or x < 0 or y < 0 or x % y and op == "/"):
                    return ps_unknown(computed=True)
                r = {"-": lambda: x - y, "/": lambda: x // y, "%": lambda: x % y, "band": lambda: x & y,
                     "bor": lambda: x | y, "bxor": lambda: x ^ y, "shl": lambda: x << (y & 63), "shr": lambda: x >> (y & 63)}[op]()
                return ps_text(str(r), True, True)
            return ps_unknown(computed=a.known and b.known and bool(a.items))
        if a.listed or a.many or len(a.items) > 1:
            return ps_unknown(a.kind, many=True, computed=a.computed or a.known)     # (the items that match)
        return ps_unknown()             # (a comparison: true or false)

    def plus(self, a, b):
        if a.listed or len(a.items) > 1 or a.many:
            if a.many and not a.listed and b.spelled or not b.items and not b.many and not b.listed and not b.block:     # (`@('a') + $null` has two)
                return ps_unknown("object", many=True, computed=True)       # (of one text, `+` makes another)
            out = ps_list([PsVal(), a, b])
            return PsVal(out.items, out.many, out.kind, None, None, out.inner, True)
        if a.table is not None or a.block:
            return ps_unknown("object", computed=True)
        if not a.items:
            return b
        if a.items[0].num:
            x, y = self.number(a.text), self.number(b.text)
            return ps_text(str(x + y), True, True) if x is not None and y is not None else \
                self.a_number() if b.items and b.items[0].num else ps_unknown(computed=b.spelled)
        return PsVal([PsText(a.items[0].parts + self.joined(b))])

    def formatted(self, a, b):
        t = a.text
        if t is None:
            return ps_unknown(computed=a.computed)
        out, total = [], 0
        for m in re.finditer(r"\{\{|\}\}|\{(\d{1,3})([^{}]*)\}|[^{}]+|[{}]", t):
            if m.group(1) is None:
                out.append({"{{": "{", "}}": "}"}.get(m.group(), m.group()))
                continue
            k = int(m.group(1))
            if b.many or k >= len(b.items):
                out.append(PsGap(b.computed))
            elif m.group(2) or b.items[k].num and "." in (b.items[k].text or ""):       # (`1.5` or `1,5`)
                out.append(PsGap(b.items[k].text is not None))
            else:
                out += b.items[k].parts
            total = ps_sized(total + sum(len(p) for p in b.items[k].parts if isinstance(p, str)) if k < len(b.items) else total)
        return PsVal([PsText(out)])

    def replaced(self, op, a, b, exact=False):
        """`-replace` and `-split` with a pattern that is plain text."""
        pat = b.items[0].text if b.items else None
        new = b.items[1].text if len(b.items) > 1 else ""
        if not a.known or not a.items:
            told = op == "replace" and (new is None or PS_TELLING_RE.search(new))
            return ps_unknown(a.kind if op == "replace" and a.kind == "text" else "text",
                              many=a.many or op == "split", computed=a.computed or bool(told))
        end = "$" if op == "replace" and pat and re.search(r"[^\\$]\$\Z", pat) else ""      # (`'\.js$'`)
        pat = pat[:-1] if end else pat
        if pat is None or b.many or not PS_REGEX_LITERAL_RE.match(pat) or (op == "replace" and (new is None or "$" in new)) or \
                (op == "split" and len(b.items) > 1):
            return ps_unknown(many=op == "split" or len(a.items) > 1, computed=True)
        lit = re.sub(r"\\(.)", lambda m: {"n": "\n", "r": "\r", "t": "\t"}.get(m.group(1), m.group(1)), pat)
        if not lit or not (exact or lit.isascii() and all(i.text.isascii() for i in a.items)):      # (which letters are alike?)
            return ps_unknown(many=op == "split" or len(a.items) > 1, computed=True)
        rx = re.compile(re.escape(lit) + end, 0 if exact else re.I)
        if op == "replace":
            if len(new) > len(lit):
                ps_sized(sum(len(i.text) // len(lit) * len(new) for i in a.items))
            return PsVal([PsText([rx.sub(lambda m: new, i.text)]) for i in a.items], listed=a.listed)
        return ps_texts([x for i in a.items for x in rx.split(i.text)])

    # -- members ---------------------------------------------------------------------------
    def ev_idx(self, n):
        a, b = self.ev(n.a), self.ev(n.b)
        if a.table is not None:
            t = b.text if not b.listed else None
            return a.table.get(t.lower(), ps_unknown(computed="\0" in a.table)) if t is not None else ps_unknown(computed=True)
        ks = [self.number(i.text) for i in b.items]
        if (a.known or a.counted and a.kind != "files" and (a.listed or len(a.items) > 1)) and not b.many and None not in ks and ks:
            src = a.items
            if len(src) == 1 and not a.listed and len(src[0].text or "") < 2:
                return ps_unknown("object", computed=True)          # (a letter is no text: it has no letters)
            if len(src) == 1 and not a.listed:
                src = src[0].text
            out = PsVal([src[k] if src is a.items else PsText([src[k]]) for k in ks if -len(src) <= k < len(src)], listed=True)
            if len(ks) == 1 and not b.listed:
                out = ps_item(out.items[0], a.kind) if out.items else PsVal()
            if len(a.items) == 1 and ks in ([0], [-1]) and a.items[0].val is None and len(a.items[0].text or "") > 1:
                # (the letter of a text or the item of an array of one: which of them depends on how it got here)
                return self.either([out, PsVal(a.items), PsVal([PsText([a.items[0].text[ks[0]]])])])
            return out
        if a.kind == "files" and any(i.files for i in a.items):
            return PsVal([PsText([PsGap(files=i.files.narrowed())]) if i.files else i for i in a.items], a.many, "files")
        return ps_unknown(a.kind if a.kind in ("files", "text") else "object", many=len(ks) > 1 or b.many,
                          computed=a.computed or (a.known and bool(a.items)))

    def member_name(self, n):
        return (n.b.v if n.b.k == "str" else self.ev(n.b).text) if n.b.k != "num" else n.b.v

    def ev_mem(self, n):
        name = self.member_name(n)
        a = self.ev(n.a)
        if name is None:
            self.note("a member named at run time", n)
            return ps_unknown("object", computed=True)
        low = name.lower()
        if n.x or a.kind.startswith("type:"):
            full = a.kind[5:] + "." + low
            if full == "environment.newline":
                return ps_text("\n")
            if full in ("io.path.directoryseparatorchar", "io.path.altdirectoryseparatorchar"):
                return ps_text("/")
            if full == "environment.currentdirectory":
                return PsVal([PsText([PsGap(env="PWD")])], kind="files")
            if full == "string.empty":
                return ps_text("")
            return ps_unknown("object" if low == "out" else "text")
        if a.table is not None:
            if low in a.table:
                return a.table[low]
            return ps_unknown(computed="\0" in a.table)
        if any(i.val is not None and i.val.table is not None for i in a.items) and not a.many and low not in ("count", "length"):
            return self.single(ps_list([PsVal()] + [i.val.table.get(low, ps_unknown(computed="\0" in i.val.table)) if i.val is not None and
                                                    i.val.table is not None else ps_unknown(computed=True) for i in a.items]))
        return self.property(a, low)

    def property(self, a, low):
        """`.FullName`, `.Name`, `.Source`, … of a value."""
        if low in ("count", "length"):
            if low == "length" or not a.counted or a.kind != "text" or len(a.items) == 1 and not a.listed:
                return self.a_number()
            return ps_text(str(len(a.items)), True, True)
        if a.kind == "command":
            return a if low in ("source", "path", "name", "definition") else ps_unknown("object")
        if a.kind != "files":
            # (`$x.b`: whatever the object holds — never something the call spelled, unless `computed`)
            return ps_unknown(a.kind if a.kind in ("object", "data") else "text", many=a.many, computed=a.computed)
        if low in PS_FILE_PROPS:
            return a
        out = []
        for i in a.items:
            t = i.text
            if t is None:
                f = i.files
                tail = i.parts[-1] if isinstance(i.parts[-1], str) and "/" in i.parts[-1] else None
                if low == "name" and tail:
                    out.append(PsText([tail.rstrip("/").rsplit("/", 1)[-1]]))
                elif low in ("directoryname", "directory", "psparentpath", "parent") and f and not f.deep:
                    out.append(f.root)
                else:
                    out.append(PsText([PsGap()]))
                continue
            t = t.replace("\\", "/").rstrip("/")
            base = t.rsplit("/", 1)[-1]
            stem, dot, ext = base.rpartition(".")
            out.append(PsText([{"name": base, "basename": stem if dot else base, "extension": dot + ext if dot else "",
                                "directoryname": ps_parent(t), "directory": ps_parent(t), "parent": ps_parent(t),
                                "psparentpath": ps_parent(t), "pschildname": base}.get(low, PsGap())]))
        return PsVal(out, a.many, "files" if low in ("directory", "parent") else "text")

    # -- .NET ------------------------------------------------------------------------------
    def ev_call(self, n):
        name = self.member_name(n)
        a = self.ev(n.a)
        args = [self.ev(x) for x in n.v]
        for v in args:
            self.run_inner(v, n)
        if name is None:
            self.note("a method named at run time", n)
            return ps_unknown("object", computed=True)
        low = name.lower()
        if n.x or a.kind.startswith("type:"):
            return self.static_call(a.kind[5:] if a.kind.startswith("type:") else "?", low, args, n)
        if a.block and low in ("invoke", "invokereturnasis"):
            return self.run_code(a.block, args, n)
        if a.block and low in ("getnewclosure", "tostring"):
            if low == "getnewclosure" and self.uses_variables(a.block[0]):
                self.note("`.GetNewClosure()` keeps the variables as they are now", n)
            return a
        if low in ("foreach", "where"):
            blocks = [v for v in args if v.block]
            outs = [self.per_item(a, v.block, n) for v in blocks]
            if blocks:
                if low == "where" and len(a.items) == 1 and a.items[0].val is None and not a.many and not a.alts and not a.block:
                    return self.either([PsVal(a.items, kind=a.kind, listed=True), PsVal(listed=True)])
                return PsVal(outs[0].items, outs[0].many, outs[0].kind, inner=outs[0].inner, listed=True) if low == "foreach" and \
                    len(outs) == 1 else self.fewer(a)
            low = "tostring" if args and args[0].text and args[0].text.lower() in PS_PURE_METHODS else "?"
        if low == "invokescript" or low in ("newscriptblock", "addscript") and args:
            if args[0].text is not None or args[0].block:
                v = self.code_value(args[0], n)
                self.run_code(v.block, [], n)
                return ps_unknown("object" if low == "addscript" else "text")
        if a.kind == "files" and low in ("delete", "moveto") or a.kind == "files" and low == "copyto" and args:
            if low != "copyto":
                self.file_words(a, False, lambda w: "rm -r " + w, n, "`.%s()`" % name)
            if low != "delete" and args:
                self.write_file(args[0], ps_unknown(), "`.%s()`" % name, n)
            return PsVal()
        if low == "save" and args:
            self.write_file(args[0], ps_unknown(), "`.%s()`" % name, n)
            return PsVal()
        if low == "downloadfile" and len(args) > 1:
            self.say("curl " + self.word(args[0].one or PsText([PsGap(True)])), n, "`.%s()`" % name)
            self.write_file(args[1], ps_unknown(), "`.%s()`" % name, n)
            return PsVal()
        text = n.a.k == "mem" and (self.member_name(n.a) or "").lower() in PS_FILE_PROPS      # (`$_.FullName.Replace(…)`)
        if low in PS_PURE_METHODS and not (not text and low in ("replace", "refresh", "stop", "restart", "start") and a.kind in (
                "files", "object")):
            return self.pure_method(a, low, args)
        if low in PS_WEB_METHODS and a.kind != "files" and args:
            self.say("curl " + self.word(args[0].one or PsText([PsGap(True)])), n, "`.%s()`" % name)
            return ps_unknown()
        if low == "kill" and a.kind in ("object", "text") and all(v.known for v in args):
            self.say('kill "$ps_x"', n)
            return PsVal()
        if low == "write" or low == "writeline" and a.kind in ("text", "list"):
            return PsVal()
        self.note("the method `.%s()`, which the gate does not know to only compute" % name, n)
        return ps_unknown("object", computed=True)

    def pure_method(self, a, low, args):
        t, x = a.text, [v.text for v in args]
        lit = t is not None and None not in x and a.kind in ("text", "files")
        if a.table is not None and low in ("add", "set_item", "remove", "clear", "setvalue", "tryadd"):
            table = {} if low == "clear" else dict(a.table)
            if low == "remove" and x and x[0] is not None:
                table.pop(x[0].lower(), None)
            elif low != "clear":
                table["\0" if not x or x[0] is None or len(x) < 2 else x[0].lower()] = args[1] if len(args) > 1 else ps_unknown(computed=True)
            self.changed(a, PsVal(a.items, a.many, "table", table, None, a.inner))
            return PsVal()
        if low == "setvalue" or low == "clear" and a.listed:
            self.changed(a, ps_unknown(many=True, computed=True))
            return PsVal()
        if a.kind.startswith("list"):
            return ps_unknown("object", many=True, computed=True) if low not in ("add", "clear") else PsVal()
        if low == "tostring" and not args:
            return PsVal([PsText(self.joined(a))]) if a.kind != "object" else ps_unknown(computed=a.computed)
        if low in ("startswith", "endswith", "contains", "equals", "indexof", "lastindexof", "gettype", "ismatch", "count", "compareto",
                   "gethashcode", "containskey", "containsvalue", "exists"):
            return self.a_number()      # (or true, or false)
        if lit:
            k = [self.number(v) for v in x]
            if low in ("trim", "trimstart", "trimend") and len(x) < 2 and not (x and "\\" in x[0]):
                f = {"trim": t.strip, "trimstart": t.lstrip, "trimend": t.rstrip}[low]
                return ps_text(f(*x) if x else f())
            if low in ("tolower", "tolowerinvariant") and not x:
                return ps_text(t.lower())
            if low in ("toupper", "toupperinvariant") and not x:
                return ps_text(t.upper())
            if low == "replace" and len(x) == 2 and x[0] and len(t) * (len(x[1]) + 1) <= PS_MAX_TEXT:
                return ps_text(t.replace(x[0], x[1]))
            if low == "substring" and k and None not in k and 0 <= k[0] <= len(t):
                return ps_text(t[k[0]:] if len(k) == 1 else t[k[0]:k[0] + max(k[1], 0)])
            if low == "insert" and len(x) == 2 and k[0] is not None and 0 <= k[0] <= len(t):
                return ps_text(t[:k[0]] + x[1] + t[k[0]:])
            if low == "remove" and k and None not in k and 0 <= k[0] <= len(t):
                return ps_text(t[:k[0]] + (t[k[0] + max(k[1], 0):] if len(k) > 1 else ""))
            if low == "split" and len(x) == 1 and len(x[0]) == 1:
                return ps_texts(t.split(x[0]))
            if low == "tochararray":
                return ps_texts(list(t))
        return ps_unknown("text" if a.kind != "object" else "object", many=a.listed or a.many or low in (
            "split", "getenumerator", "toarray"), computed=a.spelled or any(v.spelled for v in args))

    def static_call(self, typ, low, args, n):
        x = [v.text for v in args]
        lit = None not in x
        if typ == "array" or typ.endswith(".array") or typ == "buffer":
            for v in args:              # (`[array]::Reverse($a)`)
                self.changed(v, ps_unknown(v.kind, many=True, computed=True))
        if low == "new":
            return self.new_object(typ, args, n)
        if typ in ("scriptblock", "management.automation.scriptblock") and low == "create" and args:
            return self.code_value(args[0], n)
        if typ in ("powershell", "management.automation.powershell") and low == "create":
            return PsVal([PsText([PsGap()])], kind="object")
        if typ == "diagnostics.process" and low == "start" and args:
            self.start_program(args[0], args[1] if len(args) > 1 else PsVal(), None, n, "`[Process]::Start`")
            return ps_unknown("object")
        how = PS_FILE_CALLS.get((typ, low))
        if how is not None:
            self.file_call(how, args, "`[%s]::%s`" % (n.a.v if n.a.k == "type" else typ, n.b.v if n.b.k == "str" else low), n)
            return ps_unknown("object") if low in ("open", "openwrite", "create", "createtext", "appendtext") else PsVal()
        if typ == "environment" and low == "setenvironmentvariable" and len(args) > 1:
            if len(args) > 2 and (x[2] or "").lower() != "process":
                self.note("an environment variable set for the user or the machine", n)
            if x[0] is None:
                self.say('export "$ps_x"', n)           # (any of them, like a shell's `export $(cat .env)`)
                self.environ = {k: ps_unknown(computed=True) for k in list(self.environ) + ["\0"]}
            else:
                self.set_env(x[0], args[1], n)
            return PsVal()
        if typ == "environment" and low == "getenvironmentvariable" and args and x[0]:
            return self.env_value(x[0])
        if typ == "environment" and low == "expandenvironmentvariables" and lit:
            return ps_unknown(computed=True) if "%" in x[0] else args[0]
        if typ == "environment" and low == "getfolderpath":
            return ps_text(home_dir().replace("\\", "/")) if x and x[0] and x[0].lower() == "userprofile" else ps_unknown()
        if typ == "io.path":
            return self.path_call(low, args, x, n)
        if typ == "string" and low in ("join", "concat"):
            if low == "join" and args and x[0] is not None:
                rest = ps_list(args[1:]) if len(args) > 1 else PsVal()
                return PsVal([PsText(ps_joined(rest, x[0]))])
            if low == "concat":
                rest = ps_list(args) if args else PsVal()
                return PsVal([PsText([p for i in rest.items for p in i.parts])]) if not rest.many else ps_unknown(computed=True)
        if typ == "string" and low == "format" and args and x[0] is not None:
            return self.formatted(args[0], ps_list(args[1:]) if len(args) > 1 else PsVal())
        if typ in ("char",) and low == "convertfromutf32" and self.number(x[0] if x else None) is not None:
            return ps_text(chr(self.number(x[0]))) if 0 <= self.number(x[0]) < 0xD800 else ps_unknown(computed=True)
        if low == "getcurrentdirectory" and typ == "io.directory":
            return PsVal([PsText([PsGap(env="PWD")])], kind="files")
        if typ == "io.directory" and low.startswith(("getfiles", "enumeratefiles")) and args and args[0].one is not None:
            pat = x[1] if len(x) > 1 and x[1] else "*"
            return PsVal([PsText([PsGap(files=PsFiles(args[0].one, pat, len(args) > 2))])], many=True, kind="files")
        if typ == "net.dns" or low == "load" and typ.startswith("xml"):
            if not (args and PS_LOCAL_RE.match(x[0] or "") or low == "gethostname"):
                self.say("curl " + self.word((args[0].one if args else None) or PsText([PsGap()])), n, "`[%s]::%s`" % (typ, low))
            return ps_unknown("object")
        if typ in PS_PURE_TYPES or low in PS_PURE_STATIC.get(typ, ()):
            return ps_unknown(computed=any(v.computed for v in args) or lit and bool(args) and typ in ("convert", "text.encoding", "regex", "string", "char",
                                                                    "text.regularexpressions.regex", "uri", "io.path",
                                                                    "web.httputility", "net.webutility", "bitconverter"),
                              many=typ.startswith("io.") and "lines" in low)
        self.note("`[%s]::%s()`, which the gate does not know to only compute" % (typ, low), n)
        return ps_unknown("object", computed=True)

    def path_call(self, low, args, x, n):
        if low == "combine" or low == "join":
            parts = []
            for i in (ps_list(args) if args else PsVal()).items:
                first = i.parts[0] if i.parts and isinstance(i.parts[0], str) else ""
                if low == "combine" and re.match(r"^([\\/]|[A-Za-z]:)", first):
                    parts = []
                last = parts[-1] if parts else "/"
                if not (isinstance(last, str) and last.endswith(("/", "\\"))):
                    parts.append("/")
                parts += i.parts
            return PsVal([PsText(parts)])
        if low in ("getfullpath",) and args:
            return args[0]
        if low in ("getfilename", "getdirectoryname", "getextension", "getfilenamewithoutextension") and args:
            v = PsVal(args[0].items, args[0].many, "files")
            return self.property(v, {"getfilename": "name", "getdirectoryname": "directoryname", "getextension": "extension",
                                     "getfilenamewithoutextension": "basename"}[low])
        if low == "gettemppath":
            return self.env_value("TEMP")
        if low in ("gettempfilename", "getrandomfilename"):
            return ps_unknown()
        if low == "changeextension" and args and None not in x[:2] and len(x) > 1:
            return ps_text(re.sub(r"\.[^./\\]*\Z", "", x[0]) + "." + x[1].lstrip("."))
        return ps_unknown(computed=None not in x and bool(x))

    def new_object(self, typ, args, n):
        """`New-Object X`, `[X]::new()`."""
        if typ == "string" and args:
            v = args[0]
            if self.number(args[1].text if len(args) > 1 else None) is not None and v.text is not None:
                k = self.number(args[1].text)
                return ps_text(v.text * k) if 0 <= k * len(v.text) <= PS_MAX_TEXT else ps_unknown(computed=True)
            return PsVal([PsText([p for i in v.items for p in i.parts])]) if not v.many else ps_unknown(computed=True)
        if typ in ("io.fileinfo", "io.directoryinfo") and args:
            return PsVal(args[0].items, args[0].many, "files")
        if typ.startswith("collections."):
            return PsVal([PsText([PsGap(True)])], many=True, kind="list")
        if typ in PS_PURE_TYPES or typ in ("net.webclient", "net.http.httpclient", "timers.timer"):
            return ps_unknown("text", computed=typ == "text.stringbuilder" and bool(args) or typ == "uri")
        if typ in ("io.streamreader",):
            return ps_unknown()
        if typ in ("io.streamwriter", "io.filestream") and args:
            self.write_file(args[0], ps_unknown(), "`[%s]::new`" % typ, n)
            return ps_unknown("list")
        self.note("an object of the type `%s`, which the gate does not know" % typ, n)
        return ps_unknown("object", computed=True)
