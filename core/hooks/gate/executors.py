"""`Executors`: programs that run code the other modules do not read — lua, R, AppleScript (`do
shell script`), PowerShell, `make --eval`, `at`. What they start is judged as a command when it
is written there; code the gate has no reading for is unsure, unless it plainly only reads.
"""

import re

from .shell import DYN, static_word
from .options import OptSpec, read_options, tail_word
from .indirect import STDIN_FILES

LUA_RE = re.compile(r"^lua(jit|u)?[0-9.-]*$")
R_NAMES = {"rscript", "r"}
POWERSHELLS = {"pwsh", "powershell", "pwsh-preview"}
MAKES = {"make", "gmake", "gnumake"}
APPLE_RUN_RE = re.compile(r"\b(do\s+shell\s+script|do\s+script|write\s+text|run\s+script|load\s+script)\b[ \t]*"
                          r"(?:(\"(?:[^\"\\]|\\.)*\")[ \t]*(&)?)?", re.I)
JXA_CALL_RE = re.compile(r"\b(?:doShellScript|doScript)\s*\(\s*(?:'((?:[^'\\]|\\.)*)'|\"((?:[^\"\\]|\\.)*)\")\s*[,)]")
JXA_RUN_RE = re.compile(r"\b(?:doShellScript|doScript)\b|NSTask")
# PowerShell that only reads: cmdlets that print, one after the other, plain words around them
PS_READS_RE = re.compile(r"^(get-(?!credential)[a-z]+|test-(path|connection|netconnection)|select-(object|string)|"
                         r"where-object|sort-object|group-object|measure-object|format-[a-z]+|convertto-[a-z]+|"
                         r"convertfrom-[a-z]+|compare-object|resolve-path|join-path|split-path|write-(output|host)|"
                         r"out-string|out-null|\$psversiontable(\.[a-z.]+)?)$", re.I)
PS_VALUED = {"-executionpolicy", "-ex", "-ep", "-inputformat", "-outputformat", "-windowstyle", "-w", "-workingdirectory",
             "-wd", "-configurationname", "-configurationfile", "-custompipename", "-settingsfile", "-version"}
MAKE_VAR_RE = re.compile(r"\$\(([A-Za-z_][\w.-]*)\)|\$\{([A-Za-z_][\w.-]*)\}|\$([@<^?*+%A-Za-z])")
AT_SPEC = OptSpec("l d r c m M v V b B k f= q= t=", abbrev=False)


def make_commands(text, given):
    """The shell commands a piece of makefile holds: recipes (after a tab or a `;`), `$(shell …)`
    and `X != cmd`; `given` are the variables the command line sets. A `make` variable nobody
    set is a run-time word."""
    out = []
    names = dict(given)
    lines = re.sub(r"\\\r?\n", " ", text).splitlines()
    for ln in lines:
        m = re.match(r"^\s*(?:override\s+|export\s+)*([\w.-]+)\s*(?:[:?+]{0,3}=)\s*(.*)$", ln)
        if m and not ln.startswith("\t"):
            names.setdefault(m.group(1), m.group(2))

    def shell(cmd):
        for _ in range(4):
            new = MAKE_VAR_RE.sub(lambda m: names.get(m.group(1) or m.group(2) or m.group(3), m.group(0)), cmd)
            if new == cmd:
                break
            cmd = new
        cmd = MAKE_VAR_RE.sub('"$MAKE_VARIABLE"', cmd.replace("$$", "\x01"))
        return cmd.replace("\x01", "$")

    for ln in lines:
        for m in re.finditer(r"\$[({]shell\s+", ln):
            d, j = 1, m.end()
            while j < len(ln) and d:
                d += {"(": 1, "{": 1, ")": -1, "}": -1}.get(ln[j], 0)
                j += 1
            out.append(shell(ln[m.end():j - 1 if not d else j]))
        if ln.startswith("\t"):
            out.append(shell(ln.strip().lstrip("@-+ \t")))
            continue
        m = re.match(r"^\s*[\w.-]+\s*!=\s*(.+)$", ln) or re.match(r"^[^\s=#][^=#;]*:(?!=)[^=;]*;(.*)$", ln)
        if m:
            out.append(shell(m.group(1).strip().lstrip("@-+ \t")))
    return [c for c in out if c.strip()]


class Executors(object):
    def executors(self, inv, seg, prev, prev_inv, state, depth):
        name, args = inv.name, inv.args
        if LUA_RE.match(name):
            self.other_code(inv, "lua", {"-e"}, {"-l"}, seg, prev, prev_inv, state, depth)
        elif name in R_NAMES:
            self.other_code(inv, "r", {"-e"}, {"-f", "--file", "-g", "--gui", "-d", "--debugger"}, seg, prev,
                            prev_inv, state, depth)
        elif name == "osascript":
            self.apple(inv, seg, state, depth)
        elif name in POWERSHELLS:
            self.powershell(inv, seg, state, depth)
        elif name in MAKES:
            self.make_text(inv, seg, state, depth)
        elif name in ("at", "batch"):
            o = read_options(args, AT_SPEC)
            if not o.has("-l", "-d", "-r", "-c", "-V"):
                f = o.value("-f")
                if f is not None:
                    self.run_script(name, f, [], state, depth)
                else:
                    self.stdin_code(name, "sh", seg, prev, prev_inv, state, depth)

    def other_code(self, inv, lang, code_opts, valued, seg, prev, prev_inv, state, depth):
        """lua and R: code after `-e`, a file, or the program's input."""
        args, k, codes = inv.args, 0, False
        script = None
        while k < len(args):
            w = args[k]
            h = w.head if w.dynamic else w.value
            if h in code_opts and k + 1 < len(args) or h[:2] in code_opts and len(w.value) > 2:
                c = args[k + 1] if h in code_opts else tail_word(w, 2)
                codes = True
                texts = self.known_code(c, state) if c.dynamic else [c.value]
                if not texts:
                    self.opaque("`%s -e` runs code built at run time" % inv.name, c.raw)
                for text in texts:
                    self.code_check(lang, text, state, depth)
                k += 2 if h in code_opts else 1
                continue
            if h.startswith("--file=") or h in ("-f", "--file"):
                script = tail_word(w, 7) if h.startswith("--file=") else (args[k + 1] if k + 1 < len(args) else None)
                break
            if h == "--args" or (inv.name == "r" and h == "CMD"):
                return
            if h == "-" or not h.startswith("-"):
                script = w
                break
            k += 2 if h in valued else 1
        if script is not None and (script.dynamic or script.value not in STDIN_FILES | {"-"}):
            if script.dynamic or not self.fd_script(inv.name, lang, script, seg, state, depth):
                self.interp_file(inv.name, lang, script, state, depth)
        elif not codes and (script is not None or "0" in self.descriptors(seg, state)):
            self.stdin_code(inv.name, lang, seg, prev, prev_inv, state, depth)

    def apple(self, inv, seg, state, depth):
        """`osascript -e '…'`, a file, or its input: `do shell script "…"` is a command."""
        o = read_options(inv.args, OptSpec("e= l= s= i", abbrev=False))
        codes = o.values.get("-e", [])
        lang = o.value("-l")
        jxa = lang is not None and lang.value.lower() in ("javascript", "js")
        if codes:
            if any(w.dynamic and not w.value.strip(DYN + " ") for w in codes):
                self.opaque("`osascript` runs a script built at run time", seg.text)
            else:
                self.apple_text("\n".join(w.value for w in codes), jxa, state, depth)
            return
        if o.positionals and o.positionals[0].value != "-":
            f = o.positionals[0]
            text = state.chain.contents.get(self.written_key(f, state)) if not f.dynamic else None
            if text is not None:
                self.apple_text(text, jxa, state, depth)
            else:
                self.interp_file("osascript", "as", f, state, depth)
            return
        src = self.descriptors(seg, state).get("0")
        if src is None:
            return
        text = src.text if src.text is not None else self.source_text(src, state)
        if text is not None:
            self.apple_text(text, jxa, state, depth)
        elif src.file is not None:
            self.judge_script(src.file, state, depth, "as", "`osascript < %s`" % src.file.value)
        else:
            self.opaque("`osascript` runs a script built at run time", src.raw)

    def apple_text(self, text, jxa, state, depth):
        if jxa or JXA_RUN_RE.search(text):
            calls = JXA_CALL_RE.findall(text)
            for a, b in calls:
                self.analyze_text(re.sub(r"\\(.)", r"\1", a or b).replace(DYN, "$RUN_TIME"), state.copy(), depth + 1)
            if len(calls) != len(JXA_RUN_RE.findall(text)):
                self.opaque("`osascript` starts a command built at run time", text)
            return
        for m in APPLE_RUN_RE.finditer(text):
            verb = " ".join(m.group(1).lower().split())
            if m.group(2) is None or m.group(3) or verb in ("run script", "load script"):
                if verb != "write text" or DYN in text:
                    self.opaque("`osascript` starts a command built at run time (`%s`)" % verb, text)
                continue
            there = state.copy()
            if verb != "do shell script":
                there.cwd_known = False         # (a terminal window: its own directory)
            self.analyze_text(re.sub(r"\\(.)", r"\1", m.group(2)[1:-1]).replace(DYN, "$RUN_TIME"), there, depth + 1)

    def powershell(self, inv, seg, state, depth):
        """`pwsh -Command …`: read for what is forbidden in plain words; let through only when
        every command in it is one that prints. `-File x.ps1`: like any script."""
        args, k = inv.args, 0
        while k < len(args):
            w = args[k]
            v = (w.head if w.dynamic else w.value).lower()
            v = "-" + v.lstrip("-/") if v[:1] == "-" or (v[:1] == "/" and v[1:].isalpha() and len(v) < 5) else v
            if v[:1] != "-":
                if inv.name == "powershell" and not v.endswith(".ps1"):
                    self.powershell_text(args[k:], seg, state, depth)
                else:
                    self.interp_file(inv.name, "ps", w, state, depth)
                return
            if v == "-" or v in ("-command", "-c", "-commandwithargs", "-cwa"):
                rest = args[k + 1:]
                if v == "-" or not rest or rest[0].value == "-":
                    break
                self.powershell_text(rest, seg, state, depth)
                return
            if v in ("-file", "-f"):
                if k + 1 < len(args) and args[k + 1].value != "-":
                    self.interp_file(inv.name, "ps", args[k + 1], state, depth)
                    return
                break
            if len(v) > 1 and "-encodedcommand".startswith(v) or v == "-ec":
                self.opaque("`%s` runs an encoded command" % inv.name, seg.text)
                return
            if v in ("-help", "-h", "-?") or (v in ("-version", "-v") and inv.name != "powershell"):
                return
            k += 2 if v in PS_VALUED else 1
        src = self.descriptors(seg, state).get("0")
        if src is not None:
            text = src.text if src.text is not None else self.source_text(src, state)
            if text is None:
                self.opaque("`%s` runs what its input holds" % inv.name, src.raw)
            else:
                self.powershell_text([static_word(text)], seg, state, depth)

    def powershell_text(self, words, seg, state, depth):
        text = " ".join(w.value for w in words)
        plain = not any(w.dynamic for w in words) and re.match(r"^[\w\s./\\:;,|='\"@*-]*$", text)
        if plain:
            n = len(self.findings)
            self.analyze_text(text, state.copy(), depth + 1)
            self.findings[n:] = [f for f in self.findings[n:] if f[0] != "unsure"]
        heads = [p.split()[0] for p in re.split(r"[|;\n]", text) if p.strip()]
        reads = (plain or re.match(r"^\s*\$PSVersionTable[\w.]*\s*$", text, re.I)) and \
            not any(w.dynamic for w in words) and all(PS_READS_RE.match(h) for h in heads)
        if not reads:
            self.opaque("PowerShell code, which the gate does not read", text.replace(DYN, "$…") or seg.text)

    def make_text(self, inv, seg, state, depth):
        """`make --eval='…'`, `make -f -`: makefile text given by the call, whose recipes are
        commands. (A Makefile on disk is the project's, like a package script.)"""
        args = inv.args
        texts = []
        given = dict(w.value.split("=", 1) for w in args if not w.dynamic and re.match(r"^[\w.-]+=", w.value))
        for k, w in enumerate(args):
            h = w.head if w.dynamic else w.value
            nxt = args[k + 1] if k + 1 < len(args) else None
            if h.startswith("--eval="):
                texts.append(tail_word(w, 7))
            elif h in ("--eval", "-E") and nxt is not None:
                texts.append(nxt)
            f = nxt if h in ("-f", "--file", "--makefile") else tail_word(w, h.index("=") + 1) \
                if h.startswith(("--file=", "--makefile=")) else tail_word(w, 2) if re.match(r"^-f.", h) else None
            if f is None:
                continue
            if f.dynamic and f.substs:
                self.opaque("`%s -f` runs a makefile built at run time" % inv.name, f.raw)
            elif not f.dynamic and (f.value == "-" or f.value in STDIN_FILES):
                src = self.descriptors(seg, state).get("0")
                if src is not None:
                    text = src.text if src.text is not None else self.source_text(src, state)
                    if text is None and src.file is None:
                        self.opaque("`%s -f -` runs a makefile built at run time" % inv.name, src.raw)
                    elif text is not None:
                        texts.append(static_word(text))
        for t in texts:
            if t.dynamic:
                known = self.known_words(t, state)
                if known is None:
                    if not t.value.strip(DYN) or re.search(r"[;\t\n]|!=|\(shell", t.value):
                        self.opaque("`%s --eval` runs makefile text built at run time" % inv.name, t.raw)
                    continue
                t = known[0]
            for c in make_commands(t.value, given):
                self.analyze_text(c, state.copy(), depth + 1)
