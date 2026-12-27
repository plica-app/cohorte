"""`PowerShellCalls`: PowerShell text judged with the rules of the command line.

The text is read (powershell.py) as the plain commands it amounts to, and `walk` judges those like
any other: the hard floor, the config rules, self-protection, ownership, what the chain did before.
A finding then speaks of what was written (`Remove-Item`, not `rm`). What the reader could not
follow is unsure; so is a text it cannot parse, unless a command in it, read alone, is denied.
"""

import re

from .runtime import as_disk
from .shell import DYN, KNOWN_VARS, parse_command, ParseError, rebound_vars
from .pslazy import load_powershell
from .pstables import PS_ALIASES, PS_PARAMS
from .powershell import ps_binding, ps_parameter, read_batch, read_powershell

PS_PIECE_RE = re.compile(r"[;\n\r&|{}()]")
PS_MAX_INSIDE = 12
PS_PIECES = 40              # commands of an unreadable text judged one by one…
PS_PIECE_MAX = 2000         # …each up to this many characters
# What to write instead, by what stopped the reader
PS_ADVICE = [(re.compile(rx), what) for rx, what in (
    (r"unterminated|without its|is left open|cut short", "close what is open, or give the text to a file with the Write tool"),
    (r"splat|computed at run time|built at run time|named at run time|cannot (?:tell|read)|gate can(?:'|no)t (?:tell|read)|too many values",
     "write the value itself, one plain command per call"),
    (r"loop|too (?:long|much|many|deep)|nested", "write the commands one after the other, in several calls"),
    (r"the method `|`\[.*\]::|type `", "use the cmdlet or the operator that does it (`-replace`, `-split`, `Get-Content`), or the Edit tool"),
    (r"`cmd`", "write it in PowerShell"),
    (r"`--%`|starts? with|backtick|a word PowerShell|read differently|a command name|`@`", "put the word in single quotes: `'…'`"),
    (r"unexpected|is missing", "PowerShell cannot read it either: check its quotes and brackets"))]
PS_WORDS_RE = re.compile(r"git|\bgh\b|push|claude|cohorte|iex|invoke-expression", re.I)


class PowerShellCalls(object):
    def analyze_powershell(self, text, state, depth, inherits=False):
        """Judges `text`; its PsReading, or None when there is none."""
        if depth > PS_MAX_INSIDE:
            self.opaque("commands are nested too deep", text)
            return None
        load_powershell()
        plain = as_disk(text)
        if plain != text:
            self.analyze_powershell(plain, state.copy(), depth, inherits)
        n = len(self.findings)
        self.ps_open += 1
        read = self.powershell_reading(text, state.copy(), depth, inherits, False)
        if read is not None and read.odd:
            # `` `e `` is an escape for PowerShell 7 and the letter for 5.1: both are judged
            self.powershell_reading(text, state.copy(), depth, inherits, True)
        self.ps_open -= 1
        self.findings[n:] = [(lv, self.ps_words(why, lv)) for lv, why in self.findings[n:]]
        return read

    def powershell_reading(self, text, state, depth, inherits, old):
        try:
            read = read_powershell(text, inherits, old)
            blocked = rebound_vars(read.text, KNOWN_VARS)
            if blocked:
                state.rebound |= blocked
                state.env = {k: v for k, v in state.env.items() if k not in blocked}
            segs = parse_command(read.text, state.env)
        except ParseError as e:
            self.powershell_pieces(text, state, depth, inherits)
            self.unparseable(text, e)
            return None
        spans, k = read.spans, 0
        for seg in segs:
            while k < len(spans) and spans[k][1] <= seg.start:
                k += 1
            if k < len(spans) and spans[k][0] < seg.end:
                cmd = spans[k][2]
                seg.src, seg.start, seg.end, seg.ps = text, cmd.at, cmd.end, cmd
        self.walk(segs, state, depth, read.text + "\n" + text)
        for why, at, end, _code in read.notes:
            self.opaque(why, text[at:end] or text)
        return read

    def analyze_batch(self, text, state, depth):
        """A `.cmd` or `.bat` file a PowerShell call runs."""
        if depth > PS_MAX_INSIDE:
            return self.opaque("commands are nested too deep", text)
        load_powershell()
        try:
            read = read_batch(text)
            segs = parse_command(read.text, state.env)
        except ParseError as e:
            return self.unparseable(text, e)
        self.walk(segs, state, depth, read.text + "\n" + text)
        for why, _at, _end, _code in read.notes:
            self.opaque(why, text)
        return None

    def powershell_pieces(self, text, state, depth, inherits):
        """A text with no reading (a construct the gate does not know, a limit passed): its last
        commands that name something guarded, each read alone. Only what is denied counts."""
        pieces = [p.strip() for p in PS_PIECE_RE.split(text[-PS_PIECES * PS_PIECE_MAX:].replace('`"', '"'))]
        pieces = [p for p in pieces if p and PS_WORDS_RE.search(p[-PS_PIECE_MAX:])]
        n = len(self.findings)
        for p in pieces[-PS_PIECES:]:
            if p == text.strip():
                continue
            p = p[-PS_PIECE_MAX:]
            for m in [None] + list(re.finditer(r"(?<![\w.-])(?:git|gh|iex)\b", p, re.I))[-3:]:
                try:
                    read = read_powershell(p if m is None else p[m.start():], inherits)
                    self.walk(parse_command(read.text, state.env), state.copy(), depth + 1, read.text)
                except ParseError:
                    pass
        self.findings[n:] = [f for f in self.findings[n:] if f[0] == "deny"]

    @staticmethod
    def ps_words(why, level):
        """A reason, for a command that is PowerShell's; one the gate could not read says how to write it."""
        if level == "unsure" and "Agent: " not in why:
            why += "".join([". Agent: " + what for rx, what in PS_ADVICE if rx.search(why.split(" — ")[0])][:1])
        return why.replace("not Bash. Bash is for", "not PowerShell. PowerShell is for").replace("` from Bash — ", "` from PowerShell — ")

    def ps_found(self, seg, start):
        """The findings of one command read from PowerShell, from index `start`: named after what
        was written; a deny of a command that may touch fewer files than it names is unsure."""
        cmd = seg.ps
        for k in range(start, len(self.findings)):
            level, why = self.findings[k]
            if cmd.label:
                why = re.sub(r"\A(?:`[a-z]+`|a redirection)(?= )", lambda m: "`%s`" % cmd.label, why)
            if cmd.soft and level == "deny":
                level = "unsure"
            self.findings[k] = (level, why)

    @staticmethod
    def match_cmdlet(pat, seg):
        """Does the config pattern `Remove-Item -Recurse` (or by an alias, or a shortened
        parameter) match the cmdlet call `seg` was read from? "match", "possible" or None."""
        cmd = seg.ps
        if cmd is None or cmd.name is None or PS_ALIASES.get(pat.name, pat.name) != cmd.name:
            return None
        spell = ps_binding(cmd.name)[1] if cmd.name in PS_PARAMS else {}
        if any(w.value.startswith("-") and ps_parameter(w.value[1:], spell) is None for w in pat.args):
            return None                 # (`rm -rf`: the other shell's `rm`, matched on the plain command)

        def spelled(v):
            v = v.lower().replace("\\", "/")
            p = ps_parameter(v[1:], spell) if v.startswith("-") else None
            return "-" + p[0] if p else v
        have = [spelled(w) for w in cmd.words]
        missing = [w for w in pat.args if spelled(w.value) not in have]
        return "match" if not missing else "possible" if "\0" in cmd.words else None

    def powershell_words(self, words, seg, state, depth):
        """The words after `pwsh -Command`, in a call of another shell: one text."""
        text = " ".join(w.value for w in words)
        if not any(w.dynamic for w in words):
            self.analyze_powershell(text, state.copy(), depth + 1)
            return
        known = self.known_words(words[0], state) if len(words) == 1 else None
        for t in known or [None]:
            if t is not None:
                self.analyze_powershell(t.value, state.copy(), depth + 1)
                continue
            n = len(self.findings)
            self.analyze_powershell(text.replace(DYN, "$ps_x"), state.copy(), depth + 1)
            self.findings[n:] = [f for f in self.findings[n:] if f[0] != "unsure"]
            self.opaque("PowerShell code built at run time", text.replace(DYN, "$…"))
