"""`Indirection`: commands that run other commands, followed when the inner text is static.

`sh -c`, a script or heredoc fed to a shell, `eval`, `source`, inline interpreter code
(`python -c`, `node -e`, …), xargs, find -exec, watch, su -c, trap, alias, ssh, npx -c, and
the pipeline's own preflight.sh / verify-run.sh arguments. Static inner text is analyzed
again one level deeper; text built at run time goes to `opaque`.
"""

import os
import re

from .shell import cmd_name, INTERP_RE, parse_command, ParseError, Seg, SHELLS, static_word, wildcard_word
from .findings import short


PROTECTED_NAME_RE = re.compile(r"gate-config\.json|preflight\.ok|ship\.ok|\.claude/settings(\.local)?\.json|"
                               r"cohorte-gate\.py|\.claude/profile\.json")
SPAWN_RE = {
    "py": re.compile(r"\bos\.(system|popen|exec\w*|spawn\w*)|\bsubprocess\b|\bpty\.spawn|"
                     r"\bcommands\.getoutput|\bpexpect\b|\bsh\.\w+\("),
    "js": re.compile(r"child_process|\bexecSync\b|\bspawnSync\b|\bexecFileSync\b|\bexecFile\(|"
                     r"\bexec\(|\bspawn\(|Bun\.spawn|Deno\.(Command|run)|\$`|zx"),
    "pl": re.compile(r"\bsystem\b|\bexec\b|`|\bqx\b|IO\.popen|Open3|\bspawn\b|%x|\bpopen\b|"
                     r"\bshell_exec\b|\bpassthru\b|\bproc_open\b"),
}
# Interpreters that run a TypeScript/JavaScript file given as their first argument.
SCRIPT_INTERPS = {"tsx", "ts-node", "ts-node-esm"}
STRING_LIT_RE = re.compile(r"'((?:[^'\\]|\\.)*)'|\"((?:[^\"\\]|\\.)*)\"")


def lang_of(name):
    if name.startswith("py"):
        return "py"
    if name in ("node", "nodejs", "deno", "bun"):
        return "js"
    return "pl"


# A script path that is the command's own standard input
STDIN_FILES = {"/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"}


class Indirection(object):
    def indirection(self, inv, seg, prev, prev_inv, state, depth):
        name, args = inv.name, inv.args
        if name in SHELLS:
            code, script, sargs = self.shell_args(args)
            if code is not None:
                if code.dynamic:
                    self.opaque("`%s -c` runs a command string built at run time" % name, code.raw)
                else:
                    self.analyze_text(code.value, state.copy(), depth + 1)
            elif script is not None and script.value not in STDIN_FILES:
                self.run_script(name, script, sargs, state, depth)
            else:
                self.stdin_code(name, "sh", seg, prev, prev_inv, state, depth)
            return
        if name == "preflight.sh":
            self.preflight_args(args, state, depth)
            return
        if name == "verify-run.sh":
            self.verify_args(args, state, depth)
            return
        if name == "kanban-move.sh":
            self.kanban_args(args, state)
            return
        if name == "eval":
            if args and not args[0].dynamic and args[0].value == "--":
                args = args[1:]          # `eval -- '…'`: the end of eval's own options
            text = " ".join(a.value for a in args)
            if any(a.dynamic for a in args):
                self.opaque("`eval` of a string built at run time", " ".join(a.raw for a in args))
            else:
                self.analyze_text(text, state, depth + 1)
            return
        if name in ("source", "."):
            if args and args[0].value in STDIN_FILES:
                self.stdin_code(name, "sh", seg, prev, prev_inv, state, depth)
            elif args:
                self.run_script(name, args[0], args[1:], state, depth)
            return
        if INTERP_RE.match(name):
            lang = lang_of(name)
            code, has_script = self.interp_code(name, args)
            if code is not None:
                self.code_check(lang, code.raw if code.dynamic else code.value, state, depth)
            elif not has_script:
                self.stdin_code(name, lang, seg, prev, prev_inv, state, depth)
            else:
                self.interp_script(name, args, state, depth)
            return
        if name in SCRIPT_INTERPS:
            self.interp_script(name, args, state, depth)
            return
        if name in ("xargs",):
            k = 0
            with_arg = {"-I", "-L", "-l", "-n", "-P", "-s", "-d", "-E", "-e", "-a",
                        "--max-args", "--delimiter", "--arg-file", "--max-procs", "--replace",
                        "--max-lines", "--max-chars", "--eof"}
            while k < len(args) and args[k].value.startswith("-") and not args[k].dynamic:
                k += 2 if args[k].value in with_arg else 1
            rest = args[k:] or [static_word("echo")]
            self.synthetic(rest + [wildcard_word()], seg, state, depth)
            return
        if name == "find":
            k = 0
            while k < len(args):
                v = args[k].value
                if v in ("-exec", "-execdir", "-ok", "-okdir"):
                    j = k + 1
                    while j < len(args) and args[j].value not in (";", "+"):
                        j += 1
                    if j > k + 1:
                        self.synthetic(args[k + 1:j], seg, state, depth)
                    k = j
                k += 1
            return
        if name == "watch":
            k = 0
            while k < len(args) and args[k].value.startswith("-"):
                k += 2 if args[k].value in ("-n", "--interval", "-d") else 1
            if k < len(args):
                if any(a.dynamic for a in args[k:]):
                    self.opaque("`watch` runs a command built at run time", seg.text)
                else:
                    self.analyze_text(" ".join(a.value for a in args[k:]), state.copy(), depth + 1)
            return
        if name in ("su", "runuser"):
            for k, a in enumerate(args):
                if a.value in ("-c", "--command") and k + 1 < len(args):
                    c = args[k + 1]
                    if c.dynamic:
                        self.opaque("`su -c` runs a command built at run time", c.raw)
                    else:
                        self.analyze_text(c.value, state.copy(), depth + 1)
            return
        if name == "trap":
            # `trap [-lp] [--] action signal…`
            while args and not args[0].dynamic and args[0].value in ("-l", "-p", "-lp", "-pl"):
                args = args[1:]
            if args and not args[0].dynamic and args[0].value == "--":
                args = args[1:]
            if len(args) < 2:
                return                   # `trap`, `trap EXIT`: nothing installed
            a = args[0]
            if a.dynamic:
                self.opaque("`trap` installs a command built at run time", a.raw)
            elif a.value not in ("-", ""):
                self.analyze_text(a.value, state.copy(), depth + 1)
            return
        if name == "alias":
            for a in args:
                if "=" in a.value:
                    val = a.value.split("=", 1)[1]
                    if a.dynamic:
                        self.opaque("an alias is defined from a run-time value", a.raw)
                    elif val:
                        self.analyze_text(val, state.copy(), depth + 1)
            return
        if name in ("ssh", "mosh"):
            # ssh [options] host [options] [--] [command…]: ssh reads its options on either
            # side of the host, and the remote shell reads what ssh is fed when no command
            # is given (or when the command is itself a shell reading its input)
            with_arg = set("-b -c -D -E -e -F -I -i -J -L -l -m -O -o -p -Q -R -S -W -w -B".split())
            k = 0
            host = False
            while k < len(args):
                v = args[k].value
                if not args[k].dynamic and v == "--":
                    k += 1
                    if host:
                        break
                    continue
                if not args[k].dynamic and v.startswith("-") and len(v) > 1:
                    k += 2 if v in with_arg else 1
                    continue
                if host:
                    break
                host = True
                k += 1
            rest = args[k:]
            remote = state.copy(elsewhere=True)
            remote.cwd_known = False
            remote.sticky = True
            reads_stdin = not rest
            if rest:
                if any(a.dynamic for a in rest):
                    self.opaque("`ssh` runs a remote command built at run time", seg.text)
                else:
                    self.analyze_text(" ".join(a.value for a in rest), remote, depth + 1)
                    try:
                        first = parse_command(" ".join(a.value for a in rest))
                    except ParseError:
                        first = []
                    words = first[0].words if len(first) == 1 else []
                    if words and not words[0].dynamic and cmd_name(words[0].value) in SHELLS \
                            and self.shell_args(words[1:])[:2] == (None, None):
                        reads_stdin = True       # `ssh h bash`, `ssh h 'bash -s'`
            if reads_stdin and host:
                self.stdin_code(name, "sh", seg, prev, prev_inv, remote, depth)
            return
        if name in ("npx", "bunx", "pnpx"):
            for k, a in enumerate(args):
                if a.value in ("-c", "--call") and k + 1 < len(args):
                    c = args[k + 1]
                    if c.dynamic:
                        self.opaque("`npx -c` runs a command built at run time", c.raw)
                    else:
                        self.analyze_text(c.value, state.copy(), depth + 1)

    def synthetic(self, words, seg, state, depth, noscan=False):
        """Judge `words` as a command of their own (what xargs, find -exec, a package runner or
        an unknown wrapper runs). `noscan`: the words were picked by follow_words, which does
        not look again inside them."""
        s = Seg(seg.src, seg.start, False)
        s.end = seg.end
        s.words = list(words)
        s.sep = seg.sep
        s.noscan = noscan
        st = state.copy()
        st.scan = st.scan or noscan
        self.eval_segment(s, None, None, st, depth + 1)

    def shell_args(self, args):
        """(the code of `-c`, the script file, the words after it) for a shell's arguments —
        (None, None, …) when it reads its commands from its input. Read the way the shell
        does: after `-c` the other options and one `--` still come before the code
        (`sh -c -x '…'`, `bash -c -- '…'`, `bash -co pipefail '…'`), and with `-s` every
        operand is a positional parameter, not a script (`sh -s -- -y`)."""
        code_next = stdin = False
        k = 0
        while k < len(args):
            a = args[k]
            v = a.value
            if a.dynamic:
                break
            if v == "--" or v == "-":
                k += 1
                break
            if v in ("--rcfile", "--init-file"):
                k += 2
                continue
            if v.startswith("--"):
                k += 1
                continue
            if len(v) > 1 and v[0] in "-+":
                if v[0] == "-" and "c" in v[1:]:
                    code_next = True
                if v[0] == "-" and "s" in v[1:]:
                    stdin = True
                k += 2 if ("o" in v[1:] or "O" in v[1:]) else 1     # `-o pipefail`, `-O extglob`
                continue
            break
        if code_next:
            return (args[k] if k < len(args) else static_word("")), None, args[k + 1:]
        if stdin or k >= len(args):
            return None, None, args[k:]
        return None, args[k], args[k + 1:]

    def run_script(self, name, script, sargs, state, depth):
        if script.dynamic and self.known_text(script, state) is not None:
            script = static_word(self.known_text(script, state))   # $CLAUDE_PROJECT_DIR/x.sh
        if script.dynamic:
            self.opaque("`%s` runs a script whose path is computed at run time" % name, script.raw)
            return
        self.judge_script(script, state, depth, "sh", "`%s %s`" % (name, script.value))
        if cmd_name(script.value) == "preflight.sh":
            self.preflight_args(sargs, state, depth)
        elif cmd_name(script.value) == "verify-run.sh":
            self.verify_args(sargs, state, depth)
        elif cmd_name(script.value) == "kanban-move.sh":
            self.kanban_args(sargs, state)

    def preflight_args(self, args, state, depth):
        """preflight.sh <report> "<cmd>"…: it truncates <report>, and runs each cmd via sh -c."""
        if not args:
            return
        self.check_path(args[0], state, "write", "preflight.sh's report argument")
        for a in args[1:]:
            self.handed_command("preflight.sh", a, a.raw if a.dynamic else a.value, state, depth)

    # verify-run.sh run <id> --dev "<cmd>" --check "<name>=<cmd>" --migrate "<cmd>" …: every
    # command it is handed runs through a shell, so judge each one here — the script also asks
    # the gate itself, but its `--confirmed` flag is the agent's to set, and a DENIED command must
    # stay denied, an unapproved one asked, whatever the flag says.
    VERIFY_CMD_FLAGS = {"--dev": False, "--ready": False, "--migrate": False,
                        "--migrate-down": False, "--check": True}

    def verify_args(self, args, state, depth):
        self.verify_outputs(args, state)
        k = 0
        while k < len(args):
            a = args[k]
            flag = a.value
            if a.dynamic and a.split:
                # an unquoted expansion may be any words — `--check "x=…"` included
                if not self.raw_deny(a.raw):
                    self.ask("verify-run.sh is handed arguments built at run time (`%s`), so the "
                             "commands it would run can't be checked — confirm" % a.raw)
                k += 1
                continue
            if flag in self.VERIFY_CMD_FLAGS and k + 1 < len(args):
                a = args[k + 1]
                cmd = a.raw if a.dynamic else a.value
                if self.VERIFY_CMD_FLAGS[flag] and "=" in cmd:
                    cmd = cmd.split("=", 1)[1]          # --check "<name>=<cmd>"
                if not (flag == "--ready" and not a.dynamic and re.match(r"^https?://", cmd.strip())):
                    self.handed_command("verify-run.sh", a, cmd, state, depth)
                k += 2
                continue
            k += 1

    def verify_outputs(self, args, state):
        """verify-run.sh writes <out>/<id>.<phase>.json, .md and <out>/<id>.<phase>/ (`stop`
        deletes <out>/<id>.<phase>/pgids) — unprompted, so each is a write the gate judges.
        Relative to the checkout's top, which is the cwd in practice."""
        if not args or args[0].dynamic or args[0].value not in ("run", "stop"):
            return
        out, phase = static_word("specs/reports"), "verify"
        k = 2
        while k < len(args):
            v = args[k].value
            if not args[k].dynamic and v in ("--out", "--phase") and k + 1 < len(args):
                if v == "--out":
                    out = args[k + 1]
                elif not args[k + 1].dynamic:
                    phase = args[k + 1].value
                k += 2
                continue
            k += 1
        via = "verify-run.sh's --out"
        if out.dynamic and self.known_text(out, state) is None:
            self.ask("verify-run.sh would write its reports into `%s`, a folder computed at run "
                     "time the gate can't check — confirm" % out.raw)
            return
        if out.dynamic:
            out = static_word(self.known_text(out, state))
        self.check_path(out, state, "write", via)
        if len(args) > 1 and not args[1].dynamic:
            base = os.path.join(out.value, "%s.%s" % (args[1].value, phase))
            for p in (base + ".json", base + ".md", base):
                self.check_path(static_word(p), state, "write", via)

    def kanban_args(self, args, state):
        """kanban-move.sh <board.md|auto> …: an explicit board is rewritten in place."""
        if args and (args[0].dynamic or args[0].value not in ("auto", "--check")):
            self.check_path(args[0], state, "write", "kanban-move.sh's board argument")

    def handed_command(self, script, word, cmd, state, depth):
        """A command a pipeline script will execute. Claude Code approved only the script call
        (`cohorte sync` allowlists <core>/pipeline/scripts/), so the inner command runs with no
        prompt of its own: the gate's rules judge it, and when nothing denies or asks, it runs
        unprompted only if the profile declares it or a permissions.allow rule covers it."""
        if word.dynamic:
            if not self.raw_deny(word.raw):
                self.ask("%s would run a command built at run time (`%s`), which the gate can't "
                         "check — confirm" % (script, short(word.raw)))
            return
        if not cmd.strip():
            return
        self.analyze_text(cmd, state.copy(), depth + 1)
        verdict = self.ctx.approvals().judge(cmd)
        if verdict == "allow":
            return
        if verdict is not None:
            (self.deny if verdict[0] == "deny" else self.ask)(
                "%s would run `%s`: %s" % (script, short(cmd), verdict[1]))
            return
        self.ask("%s would run `%s` without a permission prompt of its own, and it is neither a "
                 "command of the project's profile (.claude/profile.json) nor covered by a "
                 "permissions.allow rule — confirm it" % (script, short(cmd)))

    def interp_code(self, name, args):
        lang = lang_of(name)
        k = 0
        while k < len(args):
            a = args[k]
            v = a.value
            if a.dynamic:
                return None, True
            if lang == "py":
                if v.startswith("-") and not v.startswith("--") and "c" in v[1:]:
                    i = v.index("c", 1)
                    rest = v[i + 1:]
                    if rest:
                        return static_word(rest), False
                    return (args[k + 1] if k + 1 < len(args) else static_word("")), False
                if v in ("-m",) or (v.startswith("-m") and len(v) > 2):
                    return None, True
                if v in ("-W", "-X", "-Q"):
                    k += 2
                    continue
                if v == "-":
                    return None, False
            elif lang == "js":
                if v in ("-e", "--eval", "-p", "--print") or v.startswith("--eval=") \
                        or v.startswith("--print="):
                    if "=" in v:
                        return static_word(v.split("=", 1)[1]), False
                    return (args[k + 1] if k + 1 < len(args) else static_word("")), False
                if name == "deno" and v == "eval":
                    return (args[k + 1] if k + 1 < len(args) else static_word("")), False
                if v in ("-r", "--require", "--import", "--loader", "-C", "--conditions"):
                    k += 2
                    continue
                if name in ("deno", "bun") and not v.startswith("-"):
                    return None, True
            else:
                letters = {"php": "r", "ruby": "e"}.get(name, "eE")
                if v.startswith("-") and not v.startswith("--") and any(c in v[1:] for c in letters):
                    j = min(v.index(c, 1) for c in letters if c in v[1:])
                    rest = v[j + 1:]
                    if rest and not rest.startswith("."):
                        return static_word(rest), False
                    return (args[k + 1] if k + 1 < len(args) else static_word("")), False
            if v == "--":
                return None, k + 1 < len(args)
            if not v.startswith("-"):
                return None, True
            k += 1
        return None, False

    def code_check(self, lang, code, state, depth):
        if self.unwire_text(code):
            return
        if PROTECTED_NAME_RE.search(code):
            self.ask("inline code references a file the Cohorte gate depends on (gate config, "
                     "settings or preflight stamp) — confirm it only reads it")
        elif self.ctx.mentions_core(code) or (state.cwd_known and self.ctx.in_core(state.cwd)):
            self.ask("inline code references (or runs inside) the machine-wide cohorte install, "
                     "which agents never write — confirm it only reads it")
        if not SPAWN_RE[lang].search(code):
            return
        joined = re.sub(r"(['\"])\s*\+\s*\1", "", code)
        for m in STRING_LIT_RE.finditer(joined):
            lit = m.group(1) if m.group(1) is not None else m.group(2)
            if lit and " " in lit:
                self.analyze_text(lit, state.copy(), depth + 1)
        self.opaque("inline code starts processes", joined)

    def stdin_code(self, name, lang, seg, prev, prev_inv, state, depth):
        """What a shell or an interpreter reads from its input. The text is read when it is
        there to read: a heredoc or a here-string, a file (`sh < x.sh` is `sh x.sh`), or what
        `static_output` knows a command in front of the pipe prints. Anything else fed to it
        can't be judged: unsure, in every active project."""
        def feed(text, static):
            if lang == "sh":
                if static:
                    self.analyze_text(text, state.copy(), depth + 1)
                else:
                    self.opaque("`%s` reads commands built at run time" % name, text)
            else:
                self.code_check(lang, text, state, depth)

        for h in seg.heredocs:
            feed(h.body, True)
            return
        for r in seg.redirs:
            if r.op == "<<<":
                feed(r.target.raw if r.target.dynamic else r.target.value, not r.target.dynamic)
                return
            if r.op == "<":
                target = r.target
                if target.dynamic and self.known_text(target, state) is not None:
                    target = static_word(self.known_text(target, state))
                if target.dynamic:
                    self.opaque("`%s` reads commands from a file computed at run time" % name,
                                seg.text)
                elif target.value not in ("/dev/null",):
                    self.judge_script(target, state, depth, lang, "`%s < %s`" % (name, target.value))
                return
        if prev is not None and prev.sep in ("|", "|&"):
            text = static_output(prev, prev_inv)
            if text is not None:
                feed(text, True)
            else:
                bodies = "".join("\n" + h.body for h in getattr(prev, "heredocs", ()))
                self.opaque("`%s` executes whatever the pipe feeds it" % name,
                            prev.text + " | " + seg.text + bodies)


def static_output(prev, inv):
    """What the command in front of a pipe prints, when the gate knows it to the letter: `echo`
    without -e and without a backslash (some shells' echo decodes them), `printf` whose format
    holds only `%s`, `%%` and `\\n`, `cat` of nothing but a heredoc or a here-string. None for
    anything else (`printf '\\147it …'`, `base64 -d`, `curl`)."""
    if inv is None or any(a.dynamic for a in inv.args):
        return None
    vals = [a.value for a in inv.args]
    if inv.name == "echo":
        while vals and re.match(r"^-[neE]+$", vals[0]):
            if "e" in vals[0]:
                return None
            vals.pop(0)
        if any("\\" in v for v in vals):
            return None
        return " ".join(vals)
    if inv.name == "printf":
        if vals[:1] == ["--"]:
            vals = vals[1:]
        if not vals or vals[0].startswith("-") or any("\\" in v for v in vals[1:]):
            return None
        fmt, rest = vals[0], vals[1:]
        parts = re.split(r"(%s|%%|\\n)", fmt)
        if any("%" in p or "\\" in p for p in parts[::2]):
            return None                  # another conversion or escape: not decoded here
        out = []
        while True:
            took = False
            for p in parts:
                if p == "%s":
                    out.append(rest.pop(0) if rest else "")
                    took = True
                else:
                    out.append({"%%": "%", "\\n": "\n"}.get(p, p))
            if not took or not rest:
                break
        return "".join(out)
    if inv.name == "cat" and all(v == "-" for v in vals):
        for h in getattr(prev, "heredocs", ()):
            return h.body
        for r in getattr(prev, "redirs", ()):
            if r.op == "<<<" and not r.target.dynamic:
                return r.target.value
    return None
