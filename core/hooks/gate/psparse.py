"""The PowerShell reader: text to a tree of statements, as PowerShell 5.1 and 7 read it.

`parse_powershell` returns a `Ps` block. A command's words are read in *argument* mode (barewords,
`-Name:value`, `a"b c"$d`), everything that starts with `$ ( [ { ' "`, a number or a sign in
*expression* mode, like the real tokenizer. Checked against `[Parser]::ParseInput` of PowerShell 7
on a corpus and generated commands (scripts/test-gate-powershell-fuzz.mjs). What it does not read
(classes, `using`, workflows, …) or finds malformed is a ParseError: the call is then unsure.

Nodes, by `k`:
  block   v statements, a parameters [(name, default)] or None, b named blocks [(name, block)]
  pipe    v elements       chain v "&&"|"||", a, b      bg   a (`… &`)
  cmd     v elements, x ""|"&"|".", b redirections      expr a, b redirections
  param   v name, a the value after its colon           redir v operator, x stream, a target
  str     v text, x bareword    xstr v [text | node], x bareword      num v text
  var     v name, x splatted    sub/arr/sb v block      paren v statement
  hash    v [(key, statement)]  array v items           type v name   cast v name, a
  mem     a, b name, x static   call a, b name, v arguments, x static idx a, b
  bin     v operator, a, b      un v operator, a        tern v (condition, then, else)
  assign  v operator, a target, b statement
  if v [(condition, block)] b else · loop v kind, a condition, b body · for v (init, condition,
  step) b · foreach v (variable, list) b · switch a, v [(test, block)] b default · try b, v catches,
  a finally · trap b · function v name, a parameters, b body · leave v word, a pipeline
"""

import re
import unicodedata

from .shell import ParseError

PS_MAX_NODES = 40000          # nodes read for one text; beyond, the gate does not judge
PS_MAX_DEPTH = 60             # brackets, blocks and signs open at the same time
PS_DASHES = "-\u2013\u2014\u2015"
PS_SQ = "'\u2018\u2019\u201a\u201b"
PS_DQ = '"\u201c\u201d\u201e'
PS_TWICE_RE = re.compile("[`%s][%s]" % (PS_DQ, PS_DQ))
PS_CURLY = PS_SQ[1:] + PS_DQ[1:]
PS_ESCAPES = {"0": "\0", "a": "\a", "b": "\b", "e": "\x1b", "f": "\f", "n": "\n", "r": "\r", "t": "\t", "v": "\v"}
PS_NUMBER_RE = re.compile(r"(?:0[xX][0-9a-fA-F]+|0[bB][01]+|(?:[0-9]+(?:\.(?!\.)[0-9]*)?|\.[0-9]+)(?:[eE][%s+]?[0-9]+)?)"
                          r"(?:[uU]?[yslnYSLN]|[uUdD])?(?:[kKmMgGtTpP][bB])?" % PS_DASHES.replace("-", r"\-"))
PS_DASHED_RE = re.compile(r"[%s](?:[^\W\d]|\?)[^\s{}(),;|&%s`.\[:]*:?" % (PS_DASHES.replace("-", r"\-"), PS_SQ + PS_DQ))
PS_SIMPLE_NAME_RE = re.compile(r"[^\W\d]\w*")
PS_KEYWORDS = {"if", "foreach", "for", "while", "do", "switch", "function", "filter", "try", "trap", "throw", "return",
               "break", "continue", "exit"}
# read by PowerShell, not by the gate
PS_UNREAD = {"class", "enum", "using", "workflow", "configuration", "data", "parallel", "sequence", "inlinescript",
             "define", "from", "var", "elseif_", "dynamicparam"}
# operator -> (precedence, name): the higher binds tighter
PS_COMPARE = """eq ne ge gt lt le like notlike match notmatch replace contains notcontains in notin split join is isnot
as""".split()
PS_BINARY = {"and": 1, "or": 1, "xor": 1, "band": 2, "bor": 2, "bxor": 2, "shl": 3, "shr": 3, "f": 6}
for _op in PS_COMPARE:
    PS_BINARY[_op] = 3
    if _op not in ("is", "isnot", "as", "join"):
        PS_BINARY["i" + _op] = PS_BINARY["c" + _op] = 3
PS_UNARY = {"not", "bnot", "split", "isplit", "csplit", "join"}
PS_ASSIGN_RE = re.compile(r"\?\?=|[-+*/%\u2013\u2014\u2015]=|=")
PS_REDIR_RE = re.compile(r"(?:([1-6*])?>>|([1-6*])?>&([12])|([1-6*])?>|<)")


class Ps(object):
    __slots__ = ("k", "at", "end", "v", "a", "b", "x")

    def __init__(self, k, at, end, v=None, a=None, b=None, x=None):
        self.k, self.at, self.end, self.v, self.a, self.b, self.x = k, at, end, v, a, b, x

    def __repr__(self):
        return "Ps(%s %r)" % (self.k, self.v)


def ps_blank(c):
    """A blank between two words — PowerShell takes every Unicode one, U+2028 and U+2029 too."""
    return c in " \t\f\v\x85\xa0" or (c > "\x7f" and unicodedata.category(c) in ("Zs", "Zl", "Zp"))


def ps_ends_word(c):
    """Does `c` end a bareword?"""
    return c in "{}(),;|&\r\n\0" or ps_blank(c)


class PsReader(object):
    def __init__(self, text, old=False):
        self.s = text
        self.old = old              # Windows PowerShell 5.1
        self.n = len(text)
        self.i = 0
        self.nodes = 0
        self.depth = 0
        self.odd_escape = False     # an escape PowerShell 5.1 and 7 do not read alike (`` `e ``, `` `u{…} ``)

    def fail(self, why):
        raise ParseError(why)

    def node(self, k, at, **more):
        self.nodes += 1
        if self.nodes > PS_MAX_NODES:
            self.fail("too long to read")
        return Ps(k, at, self.i, **more)

    def deeper(self):
        self.depth += 1
        if self.depth > PS_MAX_DEPTH:
            self.fail("nested too deep")

    def peek(self, k=0):
        j = self.i + k
        return self.s[j] if j < self.n else ""

    # -- blanks, comments --------------------------------------------------------------
    def blanks(self, lines=False):
        """Skip blanks, comments and continued lines — `lines`: line ends too."""
        s = self.s
        while self.i < self.n:
            c = s[self.i]
            if ps_blank(c) or (lines and c in "\r\n"):
                self.i += 1
            elif c == "`" and self.peek(1) in ("\r", "\n") and self.peek(1):
                self.i += 3 if s.startswith("\r\n", self.i + 1) else 2
            elif c == "`" and self.peek(1) and ps_blank(self.peek(1)):
                self.i += 2                 # (a backtick in front of a blank, between two words, is one too)
            elif c == "#":
                j = self.i
                while j < self.n and s[j] not in "\r\n":
                    j += 1
                self.i = j
            elif c == "<" and self.peek(1) == "#":
                j = s.find("#>", self.i + 2)
                if j < 0:
                    self.fail("unterminated comment")
                self.i = j + 2
            else:
                return

    def ends(self):
        """Is the statement over here?"""
        return self.i >= self.n or self.s[self.i] in ";\r\n)}|&"

    # -- blocks and statements -----------------------------------------------------------
    def block(self, closer):
        """Statements up to `closer` (consumed), with a `param(…)` in front and named blocks."""
        at = self.i
        self.deeper()
        out = Ps("block", at, at, v=[], b=[])
        self.blanks(True)
        self.block_head(out)
        if closer == ")" and out.a is not None:
            self.fail("`param` outside a script block")     # (a command of that name)
        while True:
            self.blanks(True)
            if self.i >= self.n:
                if closer:
                    self.fail("unterminated `{` or `(`")
                break
            c = self.s[self.i]
            if c == ";":
                self.i += 1
                continue
            if closer and c == closer:
                self.i += 1
                break
            named = self.word_here()
            if closer != ")" and named in ("begin", "process", "end", "clean") and (out.b or not out.v):
                keep = self.i
                self.i += len(named)
                self.blanks(True)
                if self.peek() == "{":
                    b_at = self.i
                    self.i += 1
                    body = self.block("}")
                    body.at = b_at
                    out.b.append((named, body))
                    continue
                self.i = keep
            if out.b:
                self.fail("a command outside the named blocks")
            out.v.append(self.statement())
            self.blanks()
            if self.i < self.n and self.s[self.i] not in ";\r\n)}" and not self.self_closed(out.v[-1]):
                self.fail("unexpected `%s`" % self.s[self.i])
        self.depth -= 1
        out.end = self.i
        return out

    @staticmethod
    def self_closed(st):
        """A statement that ends with its block (`if (…) {…} next`), and `cmd & next`."""
        return st.k in ("if", "loop", "for", "foreach", "switch", "try", "trap", "function", "bg")

    def block_head(self, out):
        """Attributes and `param(…)`."""
        keep = self.i
        while self.peek() == "[":
            j = self.bracket_end(self.i)
            self.i = j + 1
            self.blanks(True)
        if self.word_here() == "param":
            self.i += 5
            self.blanks(True)
            if self.peek() == "(":
                self.i += 1
                out.a = self.parameters()
                return
        self.i = keep

    def bracket_end(self, at):
        """The index of the `]` that closes the `[` at `at`, strings read."""
        d, j, s = 0, at, self.s
        while j < self.n:
            c = s[j]
            if c in PS_SQ or c in PS_DQ:
                keep, self.i = self.i, j
                self.quoted()
                j, self.i = self.i, keep
                continue
            if c == "[":
                d += 1
            elif c == "]":
                d -= 1
                if not d:
                    return j
            j += 1
        self.fail("unterminated `[`")

    def parameters(self):
        """`[type]$name = default, …)` after its `(`: (name, default, the types and attributes written)."""
        out, attrs = [], ""
        self.deeper()
        while True:
            self.blanks(True)
            c = self.peek()
            if c == ")":
                self.i += 1
                self.depth -= 1
                return out
            if c == "[":
                j = self.bracket_end(self.i)
                if re.search(r"[({$]", self.s[self.i:j]) and not re.match(
                        r"\[\s*[\w.]+\s*\((?:[^{}$()]|\$(?:true|false|null)\b)*\)\s*\Z", self.s[self.i:j], re.I):
                    self.fail("a parameter's attribute that holds code")
                attrs += self.s[self.i:j + 1].lower().replace("`", "")
                self.i = j + 1
                continue
            if c != "$":
                self.fail("a parameter that is no variable")
            var = self.variable(False)
            if var is None:
                self.fail("a parameter that is no variable")
            default = None
            self.blanks(True)
            if self.peek() == "=":
                self.i += 1
                self.blanks(True)
                default = self.expression(no_comma=True)
                self.blanks(True)
            out.append((var.v, default, attrs))
            attrs = ""
            if self.peek() == ",":
                self.i += 1
            elif self.peek() != ")":
                self.fail("unexpected `%s` among the parameters" % self.peek())

    def word_here(self):
        """The plain word at self.i, lower case — what may be a keyword — else ""."""
        m = PS_SIMPLE_NAME_RE.match(self.s, self.i)
        if not m:
            return ""
        c = self.s[m.end():m.end() + 1]
        return m.group().lower() if not c or ps_ends_word(c) else ""

    def statement(self):
        """One statement; self.i on its first character."""
        at = self.i
        word = self.word_here()
        if self.peek() == ":" :
            m = re.compile(r":[^\W\d]\w*[ \t\r\n]+(?=(?:foreach|for|while|do|switch)\b)", re.I).match(self.s, self.i)
            if m:
                self.i = m.end()
                word = self.word_here()
        if word in PS_UNREAD:
            self.fail("`%s`, which the gate does not read" % word)
        if word == "param" and re.match(r"\s*\(", self.s[self.i + 5:self.i + 40]):
            self.fail("`param` after a command")
        if word in PS_KEYWORDS:
            self.i += len(word)
            self.deeper()
            st = getattr(self, "st_" + word)(at)
            self.depth -= 1
            st.end = self.i
            return st
        return self.chain()

    def after_paren(self, what):
        """`( … )` after a keyword: a statement."""
        self.blanks(True)
        if self.peek() != "(":
            self.fail("`%s` without its `(`" % what)
        self.i += 1
        self.blanks(True)
        st = self.chain()
        self.blanks(True)
        if self.peek() != ")":
            self.fail("`%s` without its `)`" % what)
        self.i += 1
        return st

    def body(self, what):
        self.blanks(True)
        if self.peek() != "{":
            self.fail("`%s` without its block" % what)
        self.i += 1
        b = self.block("}")
        if b.a is not None or b.b:
            self.fail("`param` or a named block in the block of `%s`" % what)
        return b

    def next_word(self, *words):
        """Is one of `words` next, line ends skipped? Consumed, and returned."""
        keep = self.i
        self.blanks(True)
        w = self.word_here()
        if w in words:
            self.i += len(w)
            return w
        self.i = keep
        return None

    def st_if(self, at):
        clauses = [(self.after_paren("if"), self.body("if"))]
        other = None
        while True:
            w = self.next_word("elseif", "else")
            if w == "elseif":
                clauses.append((self.after_paren(w), self.body(w)))
                continue
            if w == "else":
                other = self.body(w)
            return self.node("if", at, v=clauses, b=other)

    def st_while(self, at):
        cond = self.after_paren("while")
        return self.node("loop", at, v="while", a=cond, b=self.body("while"))

    def st_do(self, at):
        b = self.body("do")
        w = self.next_word("while", "until")
        if not w:
            self.fail("`do` without `while` or `until`")
        return self.node("loop", at, v="do" + w, a=self.after_paren(w), b=b)

    def st_for(self, at):
        self.blanks(True)
        if self.peek() != "(":
            self.fail("`for` without its `(`")
        self.i += 1
        parts = []
        while True:
            self.blanks(True)
            c = self.peek()
            if not c:
                self.fail("unterminated `for`")
            parts.append(None if c in ";)" else self.chain())
            self.blanks()
            c = self.peek()
            if c == ")" or len(parts) == 3:
                self.blanks(True)
                if self.peek() != ")":
                    self.fail("`for` without its `)`")
                self.i += 1
                break
            if c not in (";", "\r", "\n") or not c:
                self.fail("unexpected `%s` in `for`" % c)
            self.i += 1
        parts += [None] * (3 - len(parts))
        return self.node("for", at, v=tuple(parts), b=self.body("for"))

    def st_foreach(self, at):
        self.blanks(True)
        if self.peek() == "-":
            self.fail("`foreach -parallel`")
        if self.peek() != "(":
            self.fail("`foreach` without its `(`")
        self.i += 1
        self.blanks(True)
        var = self.variable(False) if self.peek() == "$" else None
        if var is None or self.next_word("in") is None:
            self.fail("`foreach` without `$x in`")
        self.blanks(True)
        items = self.chain()
        self.blanks(True)
        if self.peek() != ")":
            self.fail("`foreach` without its `)`")
        self.i += 1
        return self.node("foreach", at, v=(var, items), b=self.body("foreach"))

    def st_switch(self, at):
        self.blanks(True)
        cond, how = None, None
        while self.peek() and self.peek() in PS_DASHES:
            m = PS_SIMPLE_NAME_RE.match(self.s, self.i + 1)
            opt = m.group().lower() if m else ""
            if len(opt) < 1 or not any(o.startswith(opt) for o in ("regex", "wildcard", "exact", "casesensitive", "file")):
                self.fail("an option of `switch` the gate does not know")
            self.i = m.end()
            self.blanks(True)
            how = how or "odd"
            if "file".startswith(opt):
                how, f_at = "file", self.i
                f = self.argument()
                cond = self.node("expr", f_at, a=f, b=[])
                self.blanks(True)
        if cond is None:
            cond = self.after_paren("switch")
        self.blanks(True)
        if self.peek() != "{":
            self.fail("`switch` without its block")
        self.i += 1
        clauses, default = [], None
        while True:
            self.blanks(True)
            while self.peek() == ";":
                self.i += 1
                self.blanks(True)
            c = self.peek()
            if c == "}" and (clauses or default is not None):
                self.i += 1
                return self.node("switch", at, a=cond, v=clauses, b=default, x=how)
            if not c or c in "})|&":
                self.fail("a clause of `switch`")
            if self.word_here() == "default":
                self.i += 7
                default = self.body("default")
                continue
            test = self.argument()
            clauses.append((test, self.body("switch")))

    def st_function(self, at):
        self.blanks(True)
        j = self.i
        while self.i < self.n and not ps_ends_word(self.s[self.i]) and self.s[self.i] not in "'\"`$":
            self.i += 1
        name = self.s[j:self.i]
        if not name or self.peek() and self.peek() in "'\"`$":       # (its next character is a part of it)
            self.fail("a function without a plain name")
        self.blanks(True)
        params = None
        if self.peek() == "(":
            self.i += 1
            params = self.parameters()
            self.blanks(True)
        if self.peek() != "{":
            self.fail("a function without its block")
        self.i += 1
        return self.node("function", at, v=name, a=params, b=self.block("}"))

    def st_filter(self, at):
        n = self.st_function(at)
        if not n.b.b:                       # (its body is a `process` block)
            n.x = "filter"
            n.b = self.node("block", n.b.at, v=[], a=n.b.a, b=[("process", self.node("block", n.b.at, v=n.b.v, b=[]))])
        return n

    def st_try(self, at):
        b = self.body("try")
        catches, last = [], None
        while True:
            w = self.next_word("catch", "finally")
            if w == "catch" and last is None:
                self.blanks(True)
                while self.peek() == "[":
                    self.i = self.bracket_end(self.i) + 1
                    self.blanks(True)
                    if self.peek() == ",":
                        self.i += 1
                        self.blanks(True)
                catches.append(self.body(w))
                continue
            if w == "finally" and last is None:
                last = self.body(w)
                continue
            if w or (not catches and last is None):
                self.fail("`try` without `catch` or `finally`")
            return self.node("try", at, b=b, v=catches, a=last)

    def st_trap(self, at):
        self.blanks(True)
        if self.peek() == "[":
            self.i = self.bracket_end(self.i) + 1
        return self.node("trap", at, b=self.body("trap"))

    def st_return(self, at, word="return"):
        self.blanks()
        bare = self.ends() and not (self.peek() == "&" and self.peek(1) != "&")     # (`return & git push`)
        return self.node("leave", at, v=word, a=None if bare else self.chain())

    def st_exit(self, at):
        return self.st_return(at, "exit")

    def st_throw(self, at):
        return self.st_return(at, "throw")

    def st_break(self, at, word="break"):
        self.blanks()
        if self.peek() == "&":
            self.fail("`&` behind `%s`" % word)
        return self.node("leave", at, v=word, a=None if self.ends() else self.jump_label())

    def st_continue(self, at):
        return self.st_break(at, "continue")

    def jump_label(self):
        at = self.i
        self.argument()
        return self.node("label", at)

    # -- pipelines -----------------------------------------------------------------------
    def chain(self):
        """`a && b || c`, with a last `&`."""
        at = self.i
        left = self.pipeline()
        while True:
            self.blanks()
            two = self.s[self.i:self.i + 2]
            if two in ("&&", "||"):
                self.i += 2
                self.blanks(True)
                right = self.pipeline()
                left = self.node("chain", at, v=two, a=left, b=right)
                continue
            if two[:1] == "&":
                self.i += 1
                left = self.node("bg", at, a=left)
            return left

    def pipeline(self):
        at = self.i
        first = self.element(True)
        if first.k == "assign":
            return first
        parts = [first]
        while True:
            self.blanks()
            if self.peek() in ("\r", "\n") and self.peek():
                keep = self.i
                self.blanks(True)       # (PowerShell 7: a line that starts with `|` goes on)
                if not (self.peek() == "|" and self.peek(1) != "|"):
                    self.i = keep
            if self.peek() == "|" and self.peek(1) != "|":
                self.i += 1
                self.blanks(True)
                parts.append(self.element(False))
                continue
            return parts[0] if len(parts) == 1 else self.node("pipe", at, v=parts)

    def starts_expression(self):
        """Does what is at self.i read as an expression, at the start of a command?"""
        s, i = self.s, self.i
        c, nx = self.peek(), self.peek(1)
        if c in "$({[," or c in PS_SQ or c in PS_DQ:
            return True
        if c == "@":
            return True
        if c.isdigit() or c == ".":
            m = PS_NUMBER_RE.match(s, i)
            if not m:
                return False
            if s.startswith(">&", i + 1):
                self.fail("a command that starts with a redirection")
            e = s[m.end():m.end() + 1]
            if e == ".":
                if m.group()[-1] in PS_DASHES or not m.group().replace(".", "").isdigit():
                    self.fail("a number that a `.` follows")
                return "." in m.group() or s.startswith("..", m.end())
            return not e or not (e.isalnum() or e in "_\\:~@?=$'\"`") or s.startswith("..", m.end())
        if c in PS_DASHES:
            if nx and nx in PS_DASHES:
                return True
            m = PS_SIMPLE_NAME_RE.match(s, i + 1)
            if m:
                return m.group().lower() in PS_UNARY
            return True
        if c == "+":
            return True
        if c == "!":
            if nx and (nx.isdigit() or nx == "." and self.peek(2).isdigit()):
                self.fail("`!` in front of a number")
            return not nx or not (nx.isalnum() or nx in "_./\\:*~")
        return False

    def element(self, first):
        """One element of a pipeline — `first`: it may be an assignment."""
        self.blanks(not first)
        at = self.i
        c = self.peek()
        if not c or c in ";)}|\r\n":
            self.fail("a command is missing" if not c else "unexpected `%s`" % c)
        if c == "&":
            if self.peek(1) == "&":
                self.fail("unexpected `&&`")
            self.i += 1
            self.blanks(False)
            return self.command(at, "&")
        if c == "." and self.peek(1) and self.peek(1) in PS_CURLY:
            self.fail("a `.` in front of a curly quote")
        if c == "." and self.peek(1) and (ps_blank(self.peek(1)) or self.peek(1) in "$({'\"&"):
            self.i += 1
            self.blanks(False)
            return self.command(at, ".")
        if not self.starts_expression():
            return self.command(at, "")
        e = self.expression()
        if first:
            self.blanks()
            m = PS_ASSIGN_RE.match(self.s, self.i)
            if m and self.assignable(e):
                self.i = m.end()
                self.blanks(True)
                value = self.statement()
                op = m.group()
                return self.node("assign", at, v=("-" + op[1:]) if op[0] in PS_DASHES else op, a=e, b=value)
        redirs = []
        while True:
            self.blanks()
            r = self.redirection()
            if r is None:
                break
            redirs.append(r)
        if not self.ends():
            self.fail("unexpected `%s` after an expression" % self.peek())
        return self.node("expr", at, a=e, b=redirs)

    @staticmethod
    def assignable(e):
        while e.k == "cast":
            e = e.a
        return e.k in ("var", "mem", "idx") or (e.k == "array" and all(PsReader.assignable(x) for x in e.v)) or \
            (e.k == "paren" and e.v.k == "expr" and PsReader.assignable(e.v.a))

    def redirection(self):
        """A redirection at self.i, or None."""
        s, at = self.s, self.i
        c = self.peek()
        if not c or c not in "123456*><":
            return None
        m = PS_REDIR_RE.match(s, at)
        if not m:
            return None
        if m.group() == "<":
            self.fail("`<`, which PowerShell does not read")
        if m.group(3):
            self.i = m.end()
            return self.node("redir", at, v=">&", x=m.group(2) or "1", a=m.group(3))
        op = ">>" if m.group().endswith(">>") else ">"
        stream = m.group(1) or m.group(4) or "1"
        if s[m.end():m.end() + 1] == "&":
            self.fail("a redirection to a stream PowerShell does not merge")
        self.i = m.end()
        self.blanks()
        if self.ends() or self.peek() in "><,":
            self.fail("a redirection without its file")
        target = self.argument(single=True)
        return self.node("redir", at, v=op, x=stream, a=target)

    # -- a command's words ---------------------------------------------------------------
    def command(self, at, op):
        words, redirs, plain = [], [], False
        mode, self.expr_mode = self.expr_mode, 0        # (`(echo $x. y)`: two words, inside an expression too)
        while True:
            self.blanks()
            if self.ends():
                break
            c = self.peek()
            r = self.redirection()
            if r is not None:
                if not words:
                    self.fail("a command that starts with a redirection")
                redirs.append(r)
                continue
            if c == ",":
                self.fail("unexpected `,`")
            if words and c in PS_DASHES and self.peek(1) and self.peek(1) in PS_DASHES and self.peek(2) == "%" and \
                    (self.i + 3 >= self.n or ps_ends_word(self.s[self.i + 3]) or self.s[self.i + 3] in PS_SQ + PS_DQ):
                if self.s[self.i + 3:self.i + 4] in tuple(PS_SQ + PS_DQ):
                    self.fail("a quote right behind `--%`")
                words.append(self.verbatim())
                words.append(self.verbatim_rest())
                continue
            if not words:
                words.append(self.command_name(op))
                continue
            if c in PS_DASHES:
                p = self.after_dashes() if plain else self.parameter()
                if p is not None:
                    plain = plain or (p.k == "param" and p.v == "-")
                    words.append(p)
                    continue
            words.append(self.argument())
            if words[-1].k == "str" and words[-1].v == "--%":
                self.fail("`--%` in quotes")
        if not words:
            self.fail("a command is missing")
        if words[0].k == "str" and words[0].v == "--%":
            self.fail("a command named `--%`")
        self.expr_mode = mode
        return self.node("cmd", at, v=words, x=op, b=redirs)

    def command_name(self, op):
        c = self.peek()
        if op and c == "[":
            self.fail("a command whose name starts with `[`")
        if op and (c in "$({'\"@" or c in PS_SQ or c in PS_DQ):
            return self.postfix(self.primary_arg())
        if c in PS_DASHES + "]:" or c == "." and self.peek(1) and self.peek(1) in "$" + PS_SQ + PS_DQ:
            self.fail("a command whose name starts with `%s`" % c)
        if c == "0" and self.peek(1) and self.peek(1) in "xXbB" and not (self.peek(2) and self.peek(2).isalnum()):
            self.fail("a number cut short")
        return self.generic(not op)

    def verbatim(self):
        at = self.i
        self.i += 3
        return self.node("str", at, v="--%", x=True)

    def verbatim_rest(self):
        """What follows `--%`, up to the end of the line, a `|` or a `&&` outside quotes."""
        s = self.s
        while self.i < self.n and ps_blank(s[self.i]):
            self.i += 1
        at = self.i
        q = False
        while self.i < self.n and s[self.i] not in "\r\n":
            c = s[self.i]
            if c in PS_DQ:
                q = not q
            elif not q and (c == "|" or s.startswith("&&", self.i)):
                break
            self.i += 1
        return self.node("str", at, v=s[at:self.i], x="verbatim")

    def parameter(self):
        """`-Name`, `-Name:value`; None when the word is no parameter (`-1`, `--x`, `-a"b"`)."""
        s, at = self.s, self.i
        c = self.peek(1)
        if not c:
            return None
        if c in PS_DASHES and (self.i + 2 >= self.n or ps_ends_word(s[self.i + 2])):
            self.i += 2
            return self.node("param", at, v="-")
        if not (c.isalpha() or c in "_?"):
            return None
        j = at + 1
        while j < self.n:
            c = s[j]
            if ps_ends_word(c) or c in ".[:":
                break
            if c in PS_SQ or c in PS_DQ:
                self.i = j                  # `-a"b c"`: one word, what precedes the quote as it is written
                w = self.generic()
                if w.k == "str":
                    w.v = s[at:j] + w.v
                else:
                    w.v.insert(0, s[at:j])
                w.at = at
                return w
            j += 1
        name = s[at + 1:j]
        if s[j:j + 1] != ":":
            self.i = j
            return self.node("param", at, v=name)
        self.i = j + 1
        self.blanks()
        if self.ends():
            self.fail("`-%s:` without its value" % name)
        if self.peek() == ",":
            self.fail("unexpected `,`")
        arg = self.argument(inner=True)
        return self.node("param", at, v=name, a=arg)

    def after_dashes(self):
        """`-Name` behind a `--`, a comma or a `>`: a plain word, its `:` kept, `$` in it not read."""
        m = PS_DASHED_RE.match(self.s, self.i)
        if not m or self.s[m.end():m.end() + 1] and self.s[m.end()] in PS_SQ + PS_DQ and self.s[m.end() - 1] != ":":
            return None
        if self.s.startswith("`", m.end()):
            self.fail("a backtick in a word that starts with a dash")
        at, self.i = self.i, m.end()
        return self.node("str", at, v=m.group(), x=True)

    def argument(self, single=False, inner=False):
        """One argument, commas included (`a,b , c`) — `inner`: the value of a `-Name:`."""
        at = self.i
        first = (single or inner) and self.after_dashes() or self.arg_item()
        if single:
            return first
        items = [first]
        while True:
            keep = self.i
            self.blanks()
            if self.peek() != ",":
                self.i = keep
                break
            self.i += 1
            self.blanks(True)
            if self.ends() or self.peek() == ",":
                self.fail("a value is missing after `,`")
            items.append(self.after_dashes() or self.arg_item())
        return first if len(items) == 1 else self.node("array", at, v=items)

    def arg_item(self):
        c = self.peek()
        if c == "]" or c == "." and self.peek(1) and self.peek(1) in "$'\"":
            self.i += 1                     # (one word by itself, whatever follows)
            return self.node("str", self.i - 1, v=c, x=True)
        if c in "$({@" or c in PS_SQ or c in PS_DQ:
            e = self.primary_arg()
            return e if e.k in ("str", "xstr") and e.x else self.postfix(e)
        if c.isdigit() or c == ".":
            m = PS_NUMBER_RE.match(self.s, self.i)
            if c == "0" and self.peek(1) and self.peek(1) in "xXbB" and not (self.peek(2) and self.peek(2).isalnum()):
                self.fail("a number cut short")
            if m and (m.end() >= self.n or ps_ends_word(self.s[m.end()])):
                at, self.i = self.i, m.end()
                return self.node("num", at, v=m.group(), x="arg")
        return self.generic()

    def primary_arg(self):
        """`$x`, `(…)`, `$(…)`, `@(…)`, `@{…}`, `{…}`, a string or `@x` as an argument. A variable that text
        follows (`$a/b`) is part of a word."""
        c = self.peek()
        if c == "$":
            keep = self.i
            if self.peek(1) == "(":
                e = self.primary()
                return e
            v = self.variable(False)
            if v is None:
                return self.generic()
            nx = self.peek()
            if nx and not ps_ends_word(nx) and (nx not in ".[=" or v.v in ("$", "?", "^") or nx == "=" and self.s[self.i - 1] == "}") and (self.s[self.i - 1] == "}" or not self.s.startswith("::", self.i)):
                self.i = keep
                return self.generic()
            return v
        if c == "@" and not (self.peek(1) and (self.peek(1) in "({" or self.peek(1) in PS_SQ + PS_DQ)):
            at = self.i
            self.i += 1
            name = self.scan_name()
            if not name and self.peek() == ":":
                self.fail("a variable whose name starts with `:`")
            if not name and self.peek() and self.peek() in "$^":
                name, self.i = self.peek(), self.i + 1
            if name and self.peek() == ":":
                self.fail("a splatted variable glued to `:`")
            if not name or name[0] == "?" and len(name) > 1 or \
                    self.peek() and not ps_ends_word(self.peek()) and self.peek() not in ".[=":
                self.i = at                 # (`@scope/package`: a word)
                return self.generic()
            if self.peek() and not ps_ends_word(self.peek()):
                self.fail("unexpected `%s` after a splatted variable" % self.peek())
            return self.node("var", at, v=name, x=True)
        return self.primary()

    def generic(self, name=False):
        """A bareword: escapes, quotes and `$…` inside it are read — `$` stands for itself in the `name` of a
        command (`./$x/git push` runs `./$x/git`)."""
        at = self.i
        s = self.s
        parts, buf, bare = [], [], True
        while self.i < self.n:
            c = s[self.i]
            if ps_ends_word(c):
                break
            if c == "`":
                if self.i + 1 >= self.n:
                    self.fail("a lone backtick")
                self.escape(buf)
            elif c in PS_SQ:
                buf.append(self.single_quoted())
            elif c in PS_DQ and name:
                j = self.i
                self.double_quoted(parts, buf)
                if parts:
                    self.fail("a command name made of a variable: `%s`" % s[j:self.i])
            elif c in PS_DQ:
                self.double_quoted(parts, buf)
            elif c == "$" and not name:
                self.dollar(parts, buf)
            elif c == "$" and self.peek(1) and self.peek(1) in "({":
                self.fail("a command name made of `$%s`" % self.peek(1))
            else:
                buf.append(c)
                self.i += 1
        if self.i == at:
            self.fail("unexpected `%s`" % (self.peek() or "end"))
        if buf and not parts and "".join(buf) == "--%" or s[at] == ":" and \
                ("`" in s[at:self.i] or "$" in s[at:self.i]):
            self.fail("a word PowerShell reads its own way: `%s`" % s[at:self.i])
        return self.string(at, parts, buf, bare)

    def string(self, at, parts, buf, bare):
        if not parts:
            return self.node("str", at, v="".join(buf), x=bare)
        if buf:
            parts.append("".join(buf))
        return self.node("xstr", at, v=parts, x=bare)

    # -- strings ---------------------------------------------------------------------------
    def escape(self, buf):
        """A backtick and what it escapes."""
        c = self.peek(1)
        self.i += 2
        if self.old and c and c in "eu":
            self.odd_escape = True
            buf.append(c)
        elif c == "u" and self.peek() == "{":
            m = re.compile(r"\{([0-9a-fA-F]{1,6})\}").match(self.s, self.i)
            if not m or int(m.group(1), 16) > 0x10FFFF:
                self.fail("a bad `u{…} escape")
            self.i = m.end()
            self.odd_escape = True
            buf.append(chr(int(m.group(1), 16)))
        elif c == "u":
            self.fail("a bad `u{…} escape")
        else:                       # (`` a`\r\nb ``: the `\r` alone, and the line ends there)
            if c == "e":
                self.odd_escape = True
            buf.append(PS_ESCAPES.get(c, c))

    def quoted(self):
        """A quoted string at self.i, as a node."""
        at = self.i
        if self.s[at] in PS_SQ:
            v = self.single_quoted()
            return self.node("str", at, v=v, x=False)
        parts, buf = [], []
        self.double_quoted(parts, buf)
        return self.string(at, parts, buf, False)

    def single_quoted(self):
        s, j, out = self.s, self.i + 1, []
        k = j
        while j < self.n:
            if s[j] in PS_SQ:
                out.append(s[k:j])
                if j + 1 < self.n and s[j + 1] in PS_SQ:
                    out.append(s[j + 1])
                    j += 2
                    k = j
                    continue
                self.i = j + 1
                return "".join(out)
            j += 1
        self.fail("unterminated single quote")

    def double_quoted(self, parts, buf):
        s = self.s
        self.i += 1
        while self.i < self.n:
            c = s[self.i]
            if c in PS_DQ:
                if self.i + 1 < self.n and s[self.i + 1] in PS_DQ:
                    buf.append(s[self.i + 1])
                    self.i += 2
                    continue
                self.i += 1
                return
            if c == "`":
                if self.i + 1 >= self.n:
                    break
                self.escape(buf)
            elif c == "$":
                self.dollar(parts, buf, True)
            else:
                buf.append(c)
                self.i += 1
        self.fail("unterminated double quote")

    def dollar(self, parts, buf, in_string=False):
        """`$x`, `${x}`, `$(…)` inside a string or a bareword — or a plain `$`."""
        at = self.i
        if self.peek(1) == "(":
            self.i += 2
            e = self.block(")")
            # (one quote there: PowerShell reads it twice)
            if any(in_string != "here" or m.group()[0] == "`" for m in PS_TWICE_RE.finditer(self.s, at, self.i)):
                self.fail("a doubled or escaped quote inside a `$(…)` of a text")
            e = self.node("sub", at, v=e)
        else:
            e = self.variable(in_string)
            if e is None:
                buf.append("$")
                self.i = at + 1
                return
        if buf:
            parts.append("".join(buf))
            del buf[:]
        parts.append(e)

    def here_string(self):
        """`@'…'@`, `@"…"@`: the text between the line after the opener and a line that starts
        with the closer."""
        s, at = self.s, self.i
        q = PS_SQ if s[at + 1] in PS_SQ else PS_DQ
        j = at + 2
        while j < self.n and ps_blank(s[j]):
            j += 1
        m = re.compile(r"\r\n|\n|\r").match(s, j)
        if not m:
            self.fail("text after the start of a here-string")
        start = m.end()
        j = start
        if s[j:j + 1] and s[j] in q and s[j + 1:j + 2] == "@":
            self.i = j + 2
            return self.node("str", at, v="", x=False)
        end = None
        for m in re.compile(r"(\r\n|\n|\r)([%s])@" % re.escape(q)).finditer(s, max(start - 1, 0)):
            if m.start() >= start or m.end(1) == start:
                end = m
                break
        if end is None:
            self.fail("unterminated here-string")
        body = s[start:max(end.start(), start)]
        if q == PS_DQ and (len(body) - len(body.rstrip("`"))) % 2:
            self.fail("a backtick in front of the line that ends a here-string")
        if q == PS_SQ:
            self.i = end.end()
            return self.node("str", at, v=body, x=False)
        inner = PsReader(s[:max(end.start(), start)], self.old)
        inner.i, inner.nodes, inner.depth = start, self.nodes, self.depth
        parts, buf = [], []
        while inner.i < inner.n:
            c = s[inner.i]
            if c == "`" and inner.i + 1 < inner.n:
                inner.escape(buf)
            elif c == "$":
                inner.dollar(parts, buf, "here")
            else:
                buf.append(c)
                inner.i += 1
        self.nodes, self.odd_escape = inner.nodes, self.odd_escape or inner.odd_escape
        self.i = end.end()
        return self.string(at, parts, buf, False)

    def scan_name(self):
        """The characters of a variable's name at self.i (`$` and `@` consumed)."""
        s, at = self.s, self.i
        while self.i < self.n:
            c = s[self.i]
            if c.isalnum() or c in "_?":
                self.i += 1
            elif c == ":" and s[self.i + 1:self.i + 2] != ":" and self.i > at:
                nx = s[self.i + 1:self.i + 2]
                if not nx or not (nx.isalnum() or nx in "_?"):
                    self.fail("`:` after a variable name")
                self.i += 1
            else:
                break
        return s[at:self.i]

    def variable(self, in_string):
        """The variable at self.i (on its `$`), or None when the `$` is a plain character."""
        s, at = self.s, self.i
        c = self.peek(1)
        if c == "{":
            j, name = at + 2, []
            while j < self.n and s[j] != "}":
                if s[j] == "`" and j + 1 < self.n:
                    keep, self.i = self.i, j
                    self.escape(name)
                    j, self.i = self.i, keep
                    continue
                if s[j] == "{":
                    self.fail("`{` in a variable name")
                name.append(s[j])
                j += 1
            if j >= self.n or not name:
                self.fail("a bad `${…}`")
            self.i = j + 1
            return self.node("var", at, v="".join(name), x=False)
        if c and c in "$?^":
            self.i = at + 2
            if s.startswith("::", self.i):
                self.fail("`::` behind `$%s`" % c)
            return self.node("var", at, v=c, x=False)
        if c == ":" and self.peek(2) and (self.peek(2).isalnum() or self.peek(2) in "_:$?^"):
            self.fail("a variable whose name starts with `:`")
        if c and (c.isalnum() or c == "_"):
            self.i = at + 1
            name = self.scan_name()
            return self.node("var", at, v=name, x=False)
        return None

    # -- expressions -------------------------------------------------------------------------
    def primary(self):
        """The first part of an expression, without what follows it (`.x`, `[0]`)."""
        s, at = self.s, self.i
        c = self.peek()
        if not c:
            self.fail("an expression is missing")
        if c in PS_SQ or c in PS_DQ:
            return self.quoted()
        if c == "$":
            if self.peek(1) == "(":
                self.i += 2
                b = self.block(")")
                return self.node("sub", at, v=b)
            v = self.variable(False)
            if v is None:
                self.fail("unexpected `$`")
            return v
        if c == "(":
            self.i += 1
            self.deeper()
            self.blanks(True)
            st = self.chain()
            self.blanks(True)
            if self.peek() != ")":
                self.fail("unterminated `(`")
            self.i += 1
            self.depth -= 1
            return self.node("paren", at, v=st)
        if c == "{":
            self.i += 1
            b = self.block("}")
            return self.node("sb", at, v=b)
        if c == "@":
            nx = self.peek(1)
            if nx == "(":
                self.i += 2
                b = self.block(")")
                return self.node("arr", at, v=b)
            if nx == "{":
                self.i += 2
                return self.hash(at)
            if nx and (nx in PS_SQ or nx in PS_DQ):
                return self.here_string()
            self.fail("unexpected `@`")
        if c == "[":
            j = self.bracket_end(at)
            name = s[at + 1:j].strip()
            self.i = j + 1
            if not re.match(r"^[\w.+,\[\]`\s*&:=/%s-]+\Z" % PS_DASHES[1:], name):
                self.fail("an attribute or a type name the gate does not read")
            return self.node("type", at, v=re.sub(r"\s+", "", name))
        m = PS_NUMBER_RE.match(s, at)
        if m:
            e = s[m.end():m.end() + 1]
            if e and (e.isalpha() or e == "_"):
                self.fail("a number followed by letters")
            self.i = m.end()
            return self.node("num", at, v=m.group())
        self.fail("unexpected `%s`" % c)

    def hash(self, at):
        """`@{ key = statement; … }` after its `@{`."""
        out = []
        self.deeper()
        while True:
            self.blanks(True)
            while self.peek() == ";":
                self.i += 1
                self.blanks(True)
            c = self.peek()
            if c == "}":
                self.i += 1
                self.depth -= 1
                return self.node("hash", at, v=out)
            if not c:
                self.fail("unterminated `@{`")
            m = PS_SIMPLE_NAME_RE.match(self.s, self.i)
            if m:
                k_at, self.i = self.i, m.end()
                key = self.node("str", k_at, v=m.group(), x=True)
            else:
                key = self.unary()
            self.blanks(True)
            if self.peek() != "=":
                self.fail("a key without `=`")
            self.i += 1
            self.blanks(True)
            out.append((key, self.statement()))
            self.blanks()
            if self.peek() not in (";", "\r", "\n", "}"):
                self.fail("unexpected `%s` in `@{…}`" % self.peek())

    def postfix(self, e):
        """`.name`, `::name`, `[index]`, `(arguments)` right behind an expression."""
        s = self.s
        while True:
            c = self.peek()
            static = s.startswith("::", self.i)
            if c == "[":
                self.i += 1
                self.deeper()
                self.blanks(True)
                index = self.expression()
                self.blanks(True)
                if self.peek() != "]":
                    self.fail("unterminated `[`")
                self.i += 1
                self.depth -= 1
                e = self.node("idx", e.at, a=e, b=index)
                continue
            if not (static or c == "." or (s.startswith("?.", self.i) or s.startswith("?[", self.i)) and e.k != "num"):
                return e
            if c == "?":
                self.i += 1
                continue
            keep = self.i
            self.i += 2 if static else 1
            if self.expr_mode:
                self.blanks(True)
            nx = self.peek()
            m = PS_SIMPLE_NAME_RE.match(s, self.i)
            if m:
                at, self.i = self.i, m.end()
                name = self.node("str", at, v=m.group(), x=True)
            elif nx and (nx in PS_SQ or nx in PS_DQ):
                name = self.quoted()
            elif nx and (nx in "(" or nx == "$"):
                if nx == "$" and self.peek(1) != "(" and self.variable_ahead() is False:
                    self.i = keep
                    return e
                name = self.primary()
            elif nx and nx.isdigit():
                at = self.i
                m = PS_NUMBER_RE.match(s, self.i)
                self.i = m.end()
                name = self.node("num", at, v=m.group())
            else:
                self.i = keep
                if static or nx and not ps_blank(nx) and nx not in "\r\n" and not (nx == "." and not static):
                    self.fail("`%s` without a name behind it" % ("::" if static else "."))
                return e
            self.i = self.type_arguments()
            if self.peek() == "(":
                self.i += 1
                args = self.call_args()
                e = self.node("call", e.at, a=e, b=name, v=args, x=static)
            elif self.peek() == "{":
                at = self.i
                self.i += 1
                b = self.block("}")
                e = self.node("call", e.at, a=e, b=name, v=[self.node("sb", at, v=b)], x=static)
            else:
                e = self.node("mem", e.at, a=e, b=name, x=static)

    def type_arguments(self):
        """Where the `[type]` of `.Method[type](…)` ends, or self.i. A scan of a few characters, not a pattern: one
        that looked for the `(` in the rest of the text at every `.b[` would read it as many times."""
        s, j, d = self.s, self.i, 0
        while j < min(self.n, self.i + 200) and (s[j].isalnum() or s[j] in "_.,[] "):
            d += (s[j] == "[") - (s[j] == "]")
            j += 1
            if d <= 0:
                break
        return j if j > self.i and not d and s[j - 1] == "]" and s[j:j + 1] == "(" else self.i

    expr_mode = 0

    def variable_ahead(self):
        c = self.peek(1)
        return bool(c and (c.isalnum() or c in "_{?$^:"))

    def call_args(self):
        out = []
        self.deeper()
        self.expr_mode += 1
        self.blanks(True)
        while self.peek() != ")":
            if self.i >= self.n:
                self.fail("unterminated `(`")
            out.append(self.expression(no_comma=True))
            self.blanks(True)
            if self.peek() == ",":
                self.i += 1
                self.blanks(True)
                if self.peek() == ")":
                    self.fail("a value is missing after `,`")
            elif self.peek() != ")":
                self.fail("unexpected `%s` among the arguments" % self.peek())
        self.i += 1
        self.expr_mode -= 1
        self.depth -= 1
        return out

    def expression(self, no_comma=False):
        self.deeper()
        self.expr_mode += 1
        e = self.binary(0, no_comma)
        self.blanks()
        if self.peek() == "?" and self.peek(1) != "?":
            at = e.at
            self.i += 1
            self.blanks(True)
            a = self.expression(no_comma)
            self.blanks(True)
            if self.peek() != ":":
                self.fail("`?` without its `:`")
            self.i += 1
            self.blanks(True)
            b = self.expression(no_comma)
            e = self.node("tern", at, v=(e, a, b))
        self.expr_mode -= 1
        self.depth -= 1
        return e

    def operator(self, no_comma):
        """(precedence, name, length) of the binary operator at self.i, or None."""
        s, i = self.s, self.i
        c = self.peek()
        if not c:
            return None
        if c in PS_DASHES:
            m = re.compile(r"[A-Za-z]+").match(s, i + 1)
            if m:
                name = m.group().lower()
                if name in PS_BINARY:
                    return PS_BINARY[name], name, 1 + len(name)
                return None
            if self.peek(1) and (self.peek(1) in PS_DASHES or self.peek(1) == "="):
                return None
            return 4, "-", 1
        if s.startswith("..", i):
            return 7, "..", 2
        if s.startswith("??", i) and s[i + 2:i + 3] != "=":
            return 3.5, "??", 2
        if c in "+*/%":
            if self.peek(1) == "=" or (c == "+" and self.peek(1) == "+"):
                return None
            return (4 if c == "+" else 5), c, 1
        if c == "," and not no_comma:
            return 8, ",", 1
        return None

    def binary(self, least, no_comma):
        left = self.unary()
        while True:
            self.blanks()
            op = self.operator(no_comma)
            if op is None or op[0] < least:
                return left
            prec, name, size = op
            self.i += size
            self.blanks(True)
            if name == ",":
                items = [left]
                while True:
                    items.append(self.unary())
                    self.blanks()
                    if self.peek() != ",":
                        break
                    self.i += 1
                    self.blanks(True)
                left = self.node("array", left.at, v=items)
                continue
            right = self.binary(prec + 0.25, no_comma)
            left = self.node("bin", left.at, v=name, a=left, b=right)

    def unary(self):
        self.deeper()
        try:
            return self._unary()
        finally:
            self.depth -= 1

    def _unary(self):
        s, at = self.s, self.i
        c = self.peek()
        nx = self.peek(1)
        if not c:
            self.fail("an expression is missing")
        if c == "!":
            self.i += 1
            self.blanks(True)
            return self.node("un", at, v="!", a=self.unary())
        if c == ",":
            self.i += 1
            self.blanks(True)
            return self.node("array", at, v=[self.unary()])
        if c in "+" + PS_DASHES:
            sign = "+" if c == "+" else "-"
            if nx and (nx == "+" if c == "+" else nx in PS_DASHES):
                self.i += 2
                self.blanks(True)
                return self.node("un", at, v=sign * 2, a=self.unary())
            m = re.compile(r"[A-Za-z]+").match(s, self.i + 1) if sign == "-" else None
            if m:
                name = m.group().lower()
                if name not in PS_UNARY:
                    self.fail("unexpected `-%s`" % name)
                self.i = m.end()
                self.blanks(True)
                return self.node("un", at, v=name, a=self.unary())
            m = PS_NUMBER_RE.match(s, self.i + 1)
            if m and not (s[m.end():m.end() + 1].isalpha()):
                self.i = m.end()
                return self.more(self.node("num", at, v=sign + m.group()))
            self.i += 1
            self.blanks(True)
            return self.node("un", at, v=sign, a=self.unary())
        e = self.primary()
        if e.k == "type":
            keep = self.i
            if s.startswith("::", self.i) or self.peek() == ".":
                return self.more(e)
            self.blanks()
            c = self.peek()
            if s.startswith(">&", self.i + 1):
                return e
            if c and (c in "$({[@!," or c in PS_SQ or c in PS_DQ or c.isdigit() or c in "+" + PS_DASHES or c == "."):
                if c in PS_DASHES and s[self.i + 1:self.i + 2].isalpha() and \
                        not re.match("|".join(PS_UNARY), s[self.i + 1:self.i + 8], re.I):
                    self.i = keep
                    return e
                if c == ",":
                    self.i = keep
                    return e
                return self.node("cast", at, v=e.v, a=self.unary())
            self.i = keep
            return e
        return self.more(e)

    def more(self, e):
        e = self.postfix(e)
        two = self.s[self.i:self.i + 2]
        if two == "++" or (len(two) == 2 and two[0] in PS_DASHES and two[1] in PS_DASHES):
            if e.k in ("var", "mem", "idx"):
                self.i += 2
                return self.node("un", e.at, v="post" + ("++" if two == "++" else "--"), a=e)
        return e


def parse_powershell(text, old=False):
    """(the block `text` holds, whether an escape in it depends on PowerShell's version).
    Only ParseError leaves the reader."""
    try:
        r = PsReader(text, old)
        return r.block(None), r.odd_escape
    except RuntimeError:            # RecursionError
        raise ParseError("nested too deep")
