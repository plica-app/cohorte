"""`Indirection`: commands that run other commands, followed when the inner text is static.

`sh -c`, a script or heredoc fed to a shell, `eval`, `source`, inline interpreter code
(`python -c`, `node -e`, …), xargs, find -exec, watch, su -c, trap, alias, ssh, npx -c, and
the pipeline's own preflight / verify-run arguments. Static inner text is analyzed
again one level deeper; text built at run time goes to `opaque`.
"""

import os
import re

from .runtime import expand_home
from .shell import (
    cmd_name, command_prefix, harmless_assign, INTERP_RE, parse_command, ParseError, SCRIPT_INTERPS, Seg, SHELLS,
    static_basename, static_word, wildcard_word,
)
from .options import tail_word
from .patterns import py_args
from .context import SHIPPED_SCRIPTS
from .findings import short
from .protect import INTERP_WRITE_RE

# (case ignored: on a volume that ignores it `.CLAUDE/SETTINGS.JSON` is the same file)
PROTECTED_NAME_RE = re.compile(r"gate-config\.json|preflight\.ok|ship\.ok|\.claude/settings(\.local)?\.json|"
                               r"cohorte-gate\.(?:py|cjs)|\.claude/profile\.json", re.I)
# Code that removes, moves or rewrites what it names
CHANGES_RE = re.compile(r"rmtree|rmSync|rm_rf|\bunlink|\bremove(dirs)?\s*\(|\brmdir|\brename|\btruncate|"
                        r"Remove-Item|\bopen\s*\([^\n]{0,300}?['\"][rb+]*[wax][rwabx+]*['\"]|write_text|write_bytes|"
                        r"writeFile")
CODE_OPT_RE = re.compile(r"^(-[A-Za-z]*[ecE]|-p|-pe|--eval|--print|--execute)$")
# Code that starts a process, per language: a call shape, not a bare word (`/v(\d+)/.exec(s)`,
# `print "exec time"` and `/system error/` start nothing).
SPAWN_RE = {
    "py": re.compile(r"\bos\.(system|popen|exec\w*|spawn\w*|posix_spawn\w*)|subprocess|\bpty\.spawn|"
                     r"\bcommands\.getoutput|\bpexpect\b|\bsh\.\w+\(|(?<![.\w])system\s*\(|(?<![.\w])popen\s*\(|"
                     r"\bposix_spawnp?\s*\(|\b(exec|spawn)[lv]p?e?\s*\("),
    "js": re.compile(r"child_process|\bexecSync\b|\bspawnSync\b|\bexecFileSync\b|(?<![.\w$])execFile\(|"
                     r"(?<![.\w$])exec\(|(?<![.\w$])spawn\(|Bun\.spawn|Deno\.(Command|run)|(?<![.\w$])execa\b|"
                     r"(?:\bawait|[=(;,]|^)\s*\$`|['\"]zx['\"/]"),
    "pl": re.compile(r"\b(system|exec|spawn)\s*(\(|[\"'`$@\[%])|`|\bqx\b|IO\.popen|Open3|%x[\[({<!/|]|"
                     r"\bpopen\b|\bshell_exec\b|\bpassthru\b|\bproc_open\b|"
                     r"\bopen\b[^;\n]*[\"'](\||-\||\|-|[^\"'\n]*\|[\"'])|\bpcntl_exec\b"),
    "lua": re.compile(r"\bos\s*\.\s*execute\b|\bio\s*\.\s*popen\b|\bposix\b|\bffi\b"),
    "r": re.compile(r"\b(system2?|shell|pipe)\s*\(|\bprocessx\b|\bsys::exec|\bcallr\b"),
    "as": re.compile(r"do\s+shell\s+script|doShellScript|do\s+script|doScript|run\s+script|NSTask", re.I),
    "ps": re.compile(r""),               # (PowerShell: every line of it is a command)
}
# What `xargs` may hand names to that writes, moves or deletes them (protect.py reads these)
XARGS_WRITERS = set("""rm unlink shred rmdir srm trash trash-put mv cp install ln rsync touch truncate
tee sed gsed perl chmod chown chgrp dd git gzip bzip2 xz sh bash zsh""".split())
PROTECTED_FEED_RE = re.compile(r"(^|[\s/'\"=])\.claude(/|[\s'\"]|$)|gate-config\.json|preflight\.ok|ship\.ok|"
                               r"settings(\.local)?\.json|cohorte-gate\.(?:py|cjs)|pipeline\.json|profile\.json", re.I)
# Modules that start no process and load no code
SAFE_MODULES = set("""json sys re math datetime pathlib collections itertools functools csv hashlib base64
time random string textwrap sqlite3 yaml tomllib statistics decimal fractions typing dataclasses enum
glob fnmatch difflib html xml urllib zlib gzip io fs path url util crypto assert events stream buffer
querystring readline http https argparse pprint operator copy uuid secrets struct unicodedata zipfile
tarfile shutil tempfile locale calendar bisect heapq array abc contextlib warnings traceback logging
strict vars POSIX""".split())
CODE_IMPORT_RE = re.compile(r"(?:^|[;\n])\s*(?:import|from|use|require)\s+([\w.:]+(?:\s*,\s*[\w.]+)*)|"
                            r"\b(?:require|import)\s*\(\s*['\"]([^'\"]+)['\"]|\bfrom\s+['\"]([^'\"]+)['\"]")
# (`re.compile` builds a pattern, not code: only `compile` on its own is the builtin)
CODE_DYNAMIC_RE = re.compile(r"\b(eval|exec|__import__|getattr|globals|locals|(?<!\bre\.)compile|Function|binding|"
                             r"instance_eval|const_get|syscall|qx|dlopen|ctypes|ffi)\b|"
                             # (ruby's `obj.send(:system, …)`, `send :system` — not the word in a sentence)
                             r"\b(?:public_)?send\b(?=\s*[(:'\"])")
AWK_RUNS_RE = re.compile(r"\bsystem\s*\(|\|\s*\"|\"\s*\|\s*getline|\|&")
STRING_LIT_RE = re.compile(r"'((?:[^'\\]|\\.)*)'|\"((?:[^\"\\]|\\.)*)\"")
# A string that is the first argument of a function that prints: text, not a command
PRINTED_RE = re.compile(r"(?:\b(?:print|println|printf|puts|echo|say|warn|die|p|pp|raise|log|debug|info|error)|"
                        r"\bconsole\.\w+|\blogging\.\w+|\bprocess\.std(?:out|err)\.write|"
                        r"\bsys\.std(?:out|err)\.write|\bSTDERR\.puts|\bthrow new \w+)\s*\(?\s*f?$")
# A string handed to a function that only reads text — a search, a comparison, a split: a
# method of that name on any value (`s.includes('…')`, `re.search('…', s)`, `line.startswith(…)`),
# or a builtin that measures or converts. Data, not a command (`s('…')` and `run('…')` are not).
DATA_CALL_RE = re.compile(r"(?:\.\s*(?:includes|indexOf|lastIndexOf|startsWith|endsWith|startswith|endswith|"
                          r"search|match|matchAll|fullmatch|findall|finditer|test|split|rsplit|find|rfind|"
                          r"index|rindex|count|strip|lstrip|rstrip|removeprefix|removesuffix|join|"
                          r"replace|replaceAll|sub|subn|encode|lower|upper|get|has|add|append|push|"
                          r"assertEqual|assertIn|assertNotIn|toBe|toEqual|toContain|toMatch)|"
                          r"(?<![.\w$])(?:len|str|repr|sorted|set|list|tuple|bool|RegExp|String|isinstance|"
                          r"re\s*\.\s*compile))"
                          r"\s*\(\s*\[?\s*(?:(?<![\w$])[rRbBuU]{1,2})?$")
LOCAL_DEF_RE = re.compile(r"\b(?:def|function|sub)\s+([A-Za-z_$][\w$]*)|"
                          r"\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?"
                          r"(?:\([^)\n]*\)|[A-Za-z_$][\w$]*)\s*=>|"
                          r"(?:^|[;\n])\s*([A-Za-z_]\w*)\s*=\s*lambda\b")
# `'git', ['push', '--force']`: the words of a command given one by one
ARGV_LIT_RE = re.compile(r"""(?:'[^'\\\n]*'|"[^"\\\n]*")(?:\s*,\s*[\[(]?\s*(?:'[^'\\\n]*'|"[^"\\\n]*"))+""")
# A file the gate depends on, named in pieces (`Path('.claude') / 'settings.json'`) or from
# inside its folder (`cd .claude && … open('settings.json', 'w')`).
# The strings of a piece of code, each as one piece — a block in triple quotes or a template
# is one string, not the quotes inside it
CODE_STRING_RE = re.compile(r"\'\'\'(.*?)\'\'\'|\"\"\"(.*?)\"\"\"|`([^`]*)`|"
                            r"'((?:[^'\\\n]|\\.)*)'|\"((?:[^\"\\\n]|\\.)*)\"", re.S)
PROTECTED_BASES = (r"(?:settings(?:\.local)?\.json|profile\.json|pipeline\.json|gate-config\.json|"
                   r"cohorte-gate\.(?:py|cjs)|preflight\.ok|ship\.ok)")
# a string that is a path: to the `.claude` folder (or a pattern, or a part filled in at run
# time, right inside it), to a protected name, to a protected name inside `.claude`
DOT_CLAUDE_DIR_RE = re.compile(r"(?:^|[/\\])\.claude(?:[/\\]?$|[/\\][^/\\]*[*?\[{$%#])", re.I)
BASE_LIT_RE = re.compile(r"(?:^|[/\\])" + PROTECTED_BASES + r"$", re.I)
DOT_CLAUDE_BASE_RE = re.compile(r"(?:^|[/\\])\.claude[/\\]" + PROTECTED_BASES + r"$", re.I)
# The options of each interpreter: letters that take the code, a module, a value (attached or
# the next word), a value that is only ever attached, and plain flags. Any other letter makes
# the reading uncertain.
INTERP_OPTS = {
    "python": {"code": "c", "module": "m", "value": "WXQ", "attached": "", "flags": "bBdEhiIOPqRsSuvVx3",
               "long_value": {"--check-hash-based-pycs"}, "long_flags": {"--version", "--help", "--help-all",
                                                                           "--help-env", "--help-xoptions"}},
    "perl": {"code": "eE", "module": "", "value": "I", "attached": "MmFiCDVx", "digits": "l0", "flags": "acdfhnpsStTuUvwWX",
             "long_value": set(), "long_flags": {"--version", "--help"}},
    "ruby": {"code": "e", "module": "", "value": "rIECF", "attached": "KiTx", "digits": "W0", "flags": "acdhlnpsSvwy",
             "long_value": {"--encoding", "--external-encoding", "--internal-encoding", "--backtrace-limit"},
             "long_flags": {"--version", "--help", "--verbose", "--debug", "--yydebug", "--copyright", "--jit",
                            "--yjit", "--disable-gems", "--disable-all"}},
    "php": {"code": "rBRE", "module": "", "value": "dczfFS t", "attached": "", "flags": "aCehHilmnqsvw",
            "long_value": {"--define", "--php-ini", "--file", "--zend-extension"},
            "long_flags": {"--version", "--help", "--no-php-ini", "--interactive"},
            "long_code": {"--run", "--process-begin", "--process-code", "--process-end"}},
}
JS_VALUE = {"-r", "--require", "--import", "--loader", "--experimental-loader", "-C", "--conditions",
            "--env-file", "--env-file-if-exists", "--title", "--watch-path", "--test-name-pattern",
            "--test-reporter", "--test-reporter-destination", "--redirect-warnings", "--disable-warning",
            "--input-type", "--inspect-port", "--config", "-c", "--tsconfig", "--cwd", "--project", "-P",
            "--allow-read", "--allow-write", "--allow-net", "--allow-env", "--allow-run", "--import-map",
            "--lock", "--cert", "--preload", "--define", "--loader", "--port", "--seed", "--reload"}
JS_FLAGS = {"-i", "-v", "-h", "-A", "-q", "-b", "-w"}
JS_CODE = {"-e", "--eval", "-p", "--print", "-pe", "-ep"}
JS_SUBCOMMANDS = {"deno": {"run": "script", "test": "script", "eval": "code", "x": None, "task": None,
                           "bench": "script", "serve": "script", "compile": None, "install": None,
                           "fmt": None, "lint": None, "check": None, "cache": None, "info": None,
                           "doc": None, "repl": None, "upgrade": None, "add": None, "remove": None},
                  "bun": {"run": "script", "test": None, "x": None, "install": None, "add": None,
                          "remove": None, "build": None, "pm": None, "link": None, "update": None,
                          "create": None, "init": None, "upgrade": None, "exec": "code", "i": None}}


class InterpArgs(object):
    """How an interpreter's arguments read: `codes` (the words of -c/-e), `script` (the file
    it runs), `stdin` (it reads its program from its input), `uncertain` (an option no table
    knows came first, with `after`: the words behind it), `other` (a module, a subcommand that
    runs no file of the call: nothing to read)."""
    __slots__ = ("codes", "script", "stdin", "uncertain", "after", "other")

    def __init__(self):
        self.codes = []
        self.script = None
        self.stdin = False
        self.uncertain = False
        self.after = []
        self.other = False


def interp_family(name):
    n = cmd_name(name)
    if re.match(r"^(python|pypy|pythonw|pyw?)[0-9.]*$", n):
        return "python"
    if re.match(r"^perl[0-9.]*$", n):
        return "perl"
    if n in ("ruby", "php"):
        return n
    return "js"


def interp_args(name, args):
    """Read the arguments of python, perl, ruby, php (short options, in clusters) and of
    node, deno, bun, tsx, ts-node (long options) — see InterpArgs."""
    r = InterpArgs()
    fam = interp_family(name)
    args = py_args(name, args)
    n = len(args)
    k = 0

    def unknown(at):
        if not r.uncertain:
            r.uncertain = True
            r.after = args[at:]

    if fam == "js":
        sub = JS_SUBCOMMANDS.get(cmd_name(name))
        sub_done = sub is None
        as_code = False
        while k < n:
            a = args[k]
            v = a.value
            if a.dynamic:
                break
            if v == "--":
                k += 1
                break
            if v == "-":
                r.stdin = True
                return r
            if v.startswith("-") and len(v) > 1:
                opt, eq, val = v.partition("=")
                if opt in JS_CODE:
                    r.codes.append(static_word(val) if eq else (args[k + 1] if k + 1 < n else static_word("")))
                    k += 1 if eq else 2
                    continue
                if opt in ("-c", "--check") and cmd_name(name) in ("node", "nodejs"):
                    r.other = True          # a syntax check: nothing runs
                    return r
                if opt in JS_VALUE and not eq:
                    k += 2
                    continue
                if not eq and not opt.startswith("--") and opt not in JS_FLAGS:
                    unknown(k + 1)          # a short option the table does not know
                k += 1
                continue
            if not sub_done:
                sub_done = True
                if v in sub:
                    if sub[v] is None:
                        r.other = True
                        return r
                    as_code = sub[v] == "code"
                    k += 1
                    continue
            break
        if r.codes:
            return r
        if k < n:
            if as_code:
                r.codes.append(args[k])
            else:
                r.script = args[k]
        else:
            r.stdin = not r.other
        return r
    t = INTERP_OPTS[fam]
    while k < n:
        a = args[k]
        v = a.value
        if a.dynamic:
            break
        if v == "--":
            k += 1
            break
        if v == "-":
            if not r.codes:
                r.stdin = True
            return r
        if v.startswith("--"):
            opt, eq, val = v.partition("=")
            if opt in t.get("long_code", ()):
                r.codes.append(static_word(val) if eq else (args[k + 1] if k + 1 < n else static_word("")))
                k += 1 if eq else 2
            elif opt in t["long_value"] and not eq:
                k += 2
            else:
                if opt not in t["long_flags"] and opt not in t["long_value"] and not eq \
                        and not (fam == "ruby" and re.match(r"^--(en|dis)able", opt)):
                    unknown(k + 1)
                k += 1
            continue
        if not v.startswith("-"):
            break
        j = 1
        step = 1
        while j < len(v):
            c = v[j]
            rest = v[j + 1:]
            if c in t["code"]:
                if rest:
                    r.codes.append(static_word(rest))
                else:
                    r.codes.append(args[k + 1] if k + 1 < n else static_word(""))
                    step = 2
                if fam == "python":
                    return r                # python stops reading options at -c
                break
            if c in t["module"]:
                r.other = True              # `-m module`: no file of the call
                return r
            if c in t["value"]:
                step = 1 if rest else 2
                break
            if c in t["attached"]:
                break
            if c in t.get("digits", ""):
                j += 1                      # `-l`, `-0777`: digits may follow, then more letters
                while j < len(v) and v[j] in "0123456789abcdefxABCDEF"[:10 if c != "0" else 22]:
                    j += 1
                continue
            if c not in t["flags"]:
                unknown(k + 1)
                break
            j += 1
        k += step
    if r.codes:
        return r
    if k < n:
        r.script = args[k]
    else:
        r.stdin = True
    return r


def code_outside_strings(code):
    """The code with the text of its strings blanked out, same length — except a string the
    language fills in with code of its own (an f-string, a template with `${…}`, `"#{…}"`)."""
    out = []
    at = 0
    for m in CODE_STRING_RE.finditer(code):
        body = next((g for g in m.groups() if g is not None), "")
        prefix = re.search(r"[A-Za-z]{0,2}$", code[max(0, m.start() - 2):m.start()]).group(0)
        if "f" in prefix.lower() or "${" in body or "#{" in body or "@{" in body:
            continue
        k = m.start() + m.group(0).index(body) if body else m.start()
        out.append(code[at:k])
        out.append(re.sub(r"[^\n]", "\x00", body))
        at = k + len(body)
    out.append(code[at:])
    return "".join(out)


def lang_of(name):
    if name.startswith("py"):
        return "py"
    if name in ("node", "nodejs", "deno", "bun") or name in SCRIPT_INTERPS:
        return "js"
    return "pl"


# A script path that is the command's own standard input
STDIN_FILES = {"/dev/stdin", "/dev/fd/0", "/proc/self/fd/0"}


class Indirection(object):
    def indirection(self, inv, seg, prev, prev_inv, state, depth):
        name, args = inv.name, inv.args
        if name in SHELLS:
            more = []
            code, script, sargs = self.shell_args(args, name, more)
            for c in more + ([code] if code is not None else []):
                if c.dynamic:
                    self.opaque("`%s -c` runs a command string built at run time" % name, c.raw)
                else:
                    inner = state.copy()
                    inner.fds = self.descriptors(seg, state)
                    if c is code:
                        # `sh -c 'rm "$0"' a b`: the words after the code are `$0`, `$1`, …
                        inner.positionals(sargs[1:])
                        inner.vars["0"] = None if (not sargs or sargs[0].dynamic) else \
                            {(sargs[0].value, bool(sargs[0].glob))}
                    self.analyze_text(c.value, inner, depth + 1)
            if code is not None:
                pass
            elif script is not None and script.value not in STDIN_FILES:
                if not self.fd_script(name, "sh", script, seg, state, depth):
                    self.run_script(name, script, sargs, state, depth)
            else:
                self.stdin_code(name, "sh", seg, prev, prev_inv, state, depth)
            return
        word = inv.pre.argv[0] if inv.path and inv.pre is not None and inv.pre.argv else None
        hit = self.script_name(word, state) if word is not None and not word.dynamic else name
        if self.COHORTE_SCRIPT_RE.match(hit) and inv.pre is not None and inv.pre.argv:
            self.front_vars(inv.pre.argv[0], hit, args, state)
        if self.pipeline_script(hit, args, state, depth):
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
            state.exported["what `%s %s` sets" % (name, short(args[0].raw, 60) if args else "")] = None      # (any variable)
            if args and args[0].value in STDIN_FILES:
                self.stdin_code(name, "sh", seg, prev, prev_inv, state, depth)
            elif args and not self.fd_script(name, "sh", args[0], seg, state, depth):
                self.run_script(name, args[0], args[1:], state, depth)
            return
        if INTERP_RE.match(name) or name in SCRIPT_INTERPS:
            self.interpreter(name, args, seg, prev, prev_inv, state, depth)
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
            self.xargs_names(args[:k], rest, seg, state, depth)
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
        if name in ("awk", "gawk", "mawk", "nawk"):
            # an awk program starts commands too: `system("…")`, `print | "…"`, `"…" | getline`
            for a in args:
                if not a.dynamic and AWK_RUNS_RE.search(a.value):
                    self.literal_commands(a.value, state, depth, True)
                elif a.dynamic and AWK_RUNS_RE.search(a.raw):
                    self.opaque("an awk program starts a command built at run time", a.raw)
            return
        if name == "parallel":
            # GNU parallel runs its words as command lines (`parallel ::: 'cmd one' 'cmd two'`)
            for a in args:
                if a.dynamic:
                    self.opaque("`parallel` runs commands built at run time", a.raw)
                elif re.search(r"\s", a.value):
                    self.analyze_text(a.value, state.copy(), depth + 1)
            rest = [a for a in args if a.dynamic or not a.value.startswith(("-", ":"))]
            if rest:
                self.synthetic(rest, seg, state, depth)
            return
        if name == "alias":
            if any(not a.dynamic and re.match(r"^-[a-zA-Z]*[gs]", a.value) for a in args):
                # zsh: a global or suffix alias rewrites any later word, not only a command name
                self.unsure("`alias -g` / `alias -s` rewrites the words of the commands after it, "
                            "which the gate reads as written — write the commands out; confirm")
            for a in args:
                if "=" in a.value:
                    aname, val = a.value.split("=", 1)
                    if a.dynamic:
                        self.opaque("an alias is defined from a run-time value", a.raw)
                    elif val:
                        self.analyze_text(val, state.copy(), depth + 1)
                        state.aliases[aname] = val      # …and it rewrites the commands after it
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
        if name in ("npx", "bunx", "pnpx") or name in ("npm", "pnpm") and any(a.value in ("exec", "x", "dlx") for a in args[:-1]):
            for k, a in enumerate(args):
                if a.value in ("-c", "--call") and k + 1 < len(args) or a.value.startswith("--call="):
                    c = args[k + 1] if "=" not in a.value else tail_word(a, 7)
                    if c.dynamic:
                        self.opaque("`%s -c` runs a command built at run time" % name, c.raw)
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
        s.group = seg.group
        s.outer = seg.outer
        if seg.fed is not None:
            s.fed = (seg.fed[0], seg.fed[1], False)     # (its input, through another program)
        st = state.copy()
        st.scan = st.scan or noscan
        self.eval_segment(s, None, None, st, depth + 1)

    def xargs_names(self, opts, rest, seg, state, depth):
        """The names `xargs` reads are arguments of the command it runs. When they are there to
        read (`echo .claude/settings.json | xargs rm`, a here-string), that command is judged
        with them; when they are not and the command writes, what feeds xargs is looked at: a
        file the gate depends on named there may be one of them."""
        text = None
        for h in seg.heredocs:
            text = h.body
        for r in seg.redirs:
            if r.op == "<<<" and not r.target.dynamic:
                text = r.target.value
        fed = seg.fed
        if text is None and fed is not None and fed[2]:
            text = static_output(fed[0], fed[1])
        run = command_prefix(list(rest)).argv
        cmd = cmd_name(run[0].value) if run and not run[0].dynamic else ""
        if text is not None:
            names = [static_word(t) for t in text.split()][:200]
            repl = None
            for k, w in enumerate(opts):
                v = w.value
                if w.dynamic:
                    continue
                if v in ("-I", "--replace", "-J") and k + 1 < len(opts):
                    repl = opts[k + 1].value
                elif v.startswith("-I") and len(v) > 2:
                    repl = v[2:]
                elif v.startswith("--replace="):
                    repl = v.split("=", 1)[1]
                elif v in ("-i", "--replace"):
                    repl = "{}"
            if repl:
                # (with -I each line is one item, blanks and all)
                for nm in [static_word(t.strip()) for t in text.splitlines() if t.strip()][:200]:
                    self.synthetic([static_word(w.value.replace(repl, nm.value)) if not w.dynamic else w
                                    for w in rest], seg, state, depth)
            elif names:
                self.synthetic(list(rest) + names, seg, state, depth)
            return
        if cmd in XARGS_WRITERS:
            feeder = (fed[0].text if fed is not None else "") + " " + \
                " ".join(r.target.raw for r in seg.redirs if r.op in ("<", "<<<"))
            here = state.cwd_known and any(self.ctx.same(os.path.dirname(p), state.cwd)
                                           for p in self.ctx.delete_protected)
            if PROTECTED_FEED_RE.search(feeder) or here:
                self.ask("`xargs %s` is handed names the gate can't read, and what feeds it names "
                         "a file or folder the Cohorte gate depends on — confirm" % cmd)

    def shell_args(self, args, name="", more=None):
        """(the code of `-c`, the script file, the words after it) for a shell's arguments —
        (None, None, …) when it reads its commands from its input. Read the way the shell
        does: after `-c` the other options and one `--` still come before the code
        (`sh -c -x '…'`, `bash -c -- '…'`, `bash -co pipefail '…'`), and with `-s` every
        operand is a positional parameter, not a script (`sh -s -- -y`). `more` receives the
        code of the other options that take some (`fish -C '…'`, `--init-command=…`)."""
        code_next = stdin = False
        code = None
        more = [] if more is None else more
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
                opt, eq, val = v.partition("=")
                if opt in ("--command", "--init-command"):
                    # (fish: `--command=…`; zsh and bash take no such option and run nothing)
                    c = static_word(val) if eq else (args[k + 1] if k + 1 < len(args) else static_word(""))
                    if opt == "--command" and code is None:
                        code = c
                    else:
                        more.append(c)
                    k += 1 if eq else 2
                    continue
                k += 1
                continue
            if name == "fish" and len(v) > 1 and v[0] == "-" and "C" in v[1:] and k + 1 < len(args):
                more.append(args[k + 1])        # `fish -C 'init command'`
                k += 2
                continue
            if len(v) > 1 and v[0] in "-+":
                if v[0] == "-" and "c" in v[1:]:
                    code_next = True
                if v[0] == "-" and "s" in v[1:]:
                    stdin = True
                k += 2 if ("o" in v[1:] or "O" in v[1:]) else 1     # `-o pipefail`, `-O extglob`
                continue
            break
        if code is not None:
            return code, None, args[k:]
        if code_next:
            return (args[k] if k < len(args) else static_word("")), None, args[k + 1:]
        if stdin or k >= len(args):
            return None, None, args[k:]
        return None, args[k], args[k + 1:]

    def run_script(self, name, script, sargs, state, depth):
        if script.dynamic:
            # $CLAUDE_PROJECT_DIR/x.sh, `F=x.sh; sh "$F"`: read. A pattern (`for f in *.sh; do
            # sh $f`) or anything else names a file the gate cannot tell.
            known = self.known_words(script, state)
            if known is None or any(k.glob for k in known):
                self.opaque("`%s` runs a script whose path is computed at run time" % name, script.raw)
                return
            for k in known[1:]:
                self.judge_script(k, state, depth, "sh", "`%s %s`" % (name, k.value))
            script = known[0]
        self.judge_script(script, state, depth, "sh", "`%s %s`" % (name, script.value))
        hit = self.script_name(script, state)
        self.front_vars(script, hit, sargs, state)
        self.pipeline_script(hit, sargs, state, depth)

    # The pipeline scripts whose arguments the gate reads: commands they run, files they write.
    # Run as `node …/<name>.cjs`; `<name>.sh` is the wrapper kept for one version, same arguments.
    PIPELINE_SCRIPT_RE = re.compile(r"^(preflight|verify-run|kanban-move)\.(cjs|sh)$")

    # Every script cohorte ships: the settings `cohorte sync` writes approve them by name.
    COHORTE_SCRIPT_RE = re.compile(r"^(%s)\.(cjs|sh)\Z" % "|".join(SHIPPED_SCRIPTS))

    def script_name(self, w, state):
        """The name of the script the word `w` runs: the name of cohorte's own when it is that file
        under another spelling or a link, else the last part of the path."""
        name = cmd_name(w.value)
        if self.COHORTE_SCRIPT_RE.match(name):
            return name
        p = expand_home(w.value)
        if not os.path.isabs(p) and state.cwd_known:
            p = os.path.join(state.cwd, p)
        return os.path.isabs(p) and self.ctx.shipped_script(p) or name

    def front_vars(self, word, name, args, state):
        """`MAKEFLAGS=… node …/verify-run.cjs …`: a variable set for one of cohorte's scripts reaches
        every program it runs, and can make one run anything. Only what verify.e2e_env declares, with
        its value — like --env — and the harmless ones (`CI=1`); anything else is a question."""
        if state.declared or not self.COHORTE_SCRIPT_RE.match(name or "") or not self.cohorte_script(word, state):
            return
        ident = args[1].value if name.startswith("verify-run.") and len(args) > 1 and not args[1].dynamic else ""
        for var, values in sorted(dict(state.exported, **state.front).items()):
            if values is not None and all(harmless_assign("%s=%s" % (var, v)) or
                                          self.ctx.approvals().env_declared("%s=%s" % (var, v), ident) for v in values):
                continue
            said = "`%s`" % var if values is None else "`%s=%s`" % (var, short(sorted(values)[0], 60))
            if " " in var:
                said = var
            # (nobody answers in a background run: refused there, with what to do instead)
            (self.deny if os.environ.get("COHORTE_DETACHED") == "1" else self.ask)(
                "%s would run with %s in its environment, which verify.e2e_env of the project's profile "
                "(.claude/profile.json) does not declare with that value — a variable can make a program "
                "run anything; take it out, or declare it in PIPELINE.md, then `cohorte sync`" % (name, said))

    def cohorte_script(self, word, state):
        """Is it in a cohorte core's folder (a script of the project may have the same name)? A path
        the gate cannot tell may be."""
        words = [word] if not word.dynamic else self.known_words(word, state)
        for w in words or []:
            p = expand_home(w.value)
            if not os.path.isabs(p):
                if not state.cwd_known:
                    return True
                p = os.path.join(state.cwd, p)
            if self.ctx.shipped_script(p):
                return True
            d = os.path.dirname(os.path.normpath(p))
            real = os.path.realpath(d)
            for x in (d, real):
                if re.search(r"/cohorte/pipeline/scripts$", x.replace("\\", "/"), re.I):
                    return True
            for core in self.ctx.core_dirs:
                if os.path.normcase(os.path.realpath(os.path.join(core, "pipeline", "scripts"))) == os.path.normcase(real):
                    return True
        return not words

    def pipeline_script(self, name, args, state, depth):
        """Judge the arguments of the pipeline script `name`, whichever folder it is in (a copy
        runs what it is handed just the same). False when it is not one of them."""
        m = self.PIPELINE_SCRIPT_RE.match(name or "")
        if not m:
            return False
        if m.group(1) == "preflight":
            self.preflight_args(name, args, state, depth)
        elif m.group(1) == "verify-run":
            self.verify_args(name, args, state, depth)
        else:
            self.kanban_args(name, args, state)
        return True

    def interp_pipeline(self, args, script, state, depth):
        """`node <core>/pipeline/scripts/preflight.cjs <report> "<cmd>"…`: the words after the
        script are its arguments. With an option before it that the tables misread (`node
        --stack-size 2000 preflight.cjs …`), the first word that names one is taken."""
        def names(w):
            if not w.dynamic:
                return [self.script_name(w, state)]
            known = self.known_words(w, state)
            if known is not None:
                return [self.script_name(k, state) for k in known]
            return [cmd_name(static_basename(w) or "")]     # (`node "$CORE/preflight.cjs" …`)
        options = bool(args) and args[0].value.startswith("-")
        for k, w in enumerate(args):
            if w is script or (options and script is not None):
                hit = next((n for n in names(w) if self.COHORTE_SCRIPT_RE.match(n)), None)
                if hit:
                    self.front_vars(w, hit, args[k + 1:], state)
                    self.pipeline_script(hit, args[k + 1:], state, depth)
                    return
            if w is script and not options:
                return

    def preflight_args(self, script, args, state, depth):
        """preflight <report> "<cmd>"…: it truncates <report>, and runs each cmd: without a shell
        when it reads the line as bash would, else with `bash -c`. Judged as bash reads it."""
        if not args:
            return
        self.check_path(args[0], state, "write", "%s's report argument" % script)
        for a in args[1:]:
            self.handed_command(script, a, a.raw if a.dynamic else a.value, state, depth)

    # verify-run run <id> --dev "<cmd>" --check "<name>=<cmd>" --migrate "<cmd>" …: every
    # command it is handed is run, so judge each one here — the script also asks
    # the gate itself, but its `--confirmed` flag is the agent's to set, and a DENIED command must
    # stay denied, an unapproved one asked, whatever the flag says.
    VERIFY_CMD_FLAGS = {"--dev": False, "--ready": False, "--migrate": False,
                        "--migrate-down": False, "--check": True}

    # What a caller may ask of it. Anything else (its own `__leader`, a mode of another version) is
    # not: the call would be approved without a prompt on the strength of the script's name.
    VERIFY_VERBS = ("run", "stop", "rollback-check", "-h", "--help")

    def verify_args(self, script, args, state, depth):
        verb = args[0] if args else None
        if verb is not None and (verb.dynamic or verb.glob):
            known = self.known_text(verb, state)
            if known is None:
                self.ask("%s is handed a first argument built at run time (`%s`), so the gate can't "
                         "tell what it would do — confirm" % (script, short(verb.raw)))
            verb = None if known is None else static_word(known)
        if verb is not None and verb.value not in self.VERIFY_VERBS:
            self.deny("%s takes `run`, `stop` or `rollback-check` — `%s` is not for a caller, and "
                      "nothing would judge what it runs" % (script, short(verb.value)))
            return
        self.verify_outputs(script, args, state)
        k = 0
        while k < len(args):
            a = args[k]
            flag = a.value
            if a.dynamic and a.split:
                # an unquoted expansion may be any words — `--check "x=…"` included
                if not self.raw_deny(a.raw):
                    self.ask("%s is handed arguments built at run time (`%s`), so the "
                             "commands it would run can't be checked — confirm" % (script, a.raw))
                k += 1
                continue
            if flag in self.VERIFY_CMD_FLAGS and k + 1 < len(args):
                a = args[k + 1]
                cmd = a.raw if a.dynamic else a.value
                if self.VERIFY_CMD_FLAGS[flag] and "=" in cmd:
                    cmd = cmd.split("=", 1)[1]          # --check "<name>=<cmd>"
                # (as the script tells a URL from a command: `--ready " http://x | cmd"` is one)
                if not (flag == "--ready" and not a.dynamic and re.match(r"^https?://", cmd)):
                    self.handed_command(script, a, cmd, state, depth)
                k += 2
                continue
            if flag == "--env" and k + 1 < len(args):
                self.verify_env(script, args[k + 1], args[1], state)
                k += 2
                continue
            k += 1

    def verify_env(self, script, word, ident, state):
        """--env NAME=value reaches the dev server and every check, and a variable can make a
        program run anything (`MAKEFLAGS=--eval=$(shell …)`, `NODE_OPTIONS=--require …`): only what
        the profile's verify.e2e_env declares, with its value."""
        if word.dynamic:
            known = self.known_text(word, state)
            if known is None:
                if not self.raw_deny(word.raw):
                    self.ask("%s is handed a variable built at run time (`--env %s`), so the gate can't "
                             "tell what it makes the programs run — confirm" % (script, short(word.raw)))
                return
            word = static_word(known)
        if not self.ctx.approvals().env_declared(word.value, ident.value):
            self.deny("%s is handed `--env %s`, which verify.e2e_env of the project's profile "
                      "(.claude/profile.json) does not declare with that value — a variable can make a "
                      "program run anything; declare it in PIPELINE.md, then `cohorte sync`"
                      % (script, short(word.value)))

    def verify_outputs(self, script, args, state):
        """verify-run writes <out>/<id>.<phase>.json, .md and <out>/<id>.<phase>/ (`stop`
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
        via = "%s's --out" % script
        if out.dynamic and self.known_text(out, state) is None:
            self.ask("%s would write its reports into `%s`, a folder computed at run "
                     "time the gate can't check — confirm" % (script, out.raw))
            return
        if out.dynamic:
            out = static_word(self.known_text(out, state))
        self.check_path(out, state, "write", via)
        if len(args) > 1 and not args[1].dynamic:
            base = os.path.join(out.value, "%s.%s" % (args[1].value, phase))
            for p in (base + ".json", base + ".md", base):
                self.check_path(static_word(p), state, "write", via)

    def kanban_args(self, script, args, state):
        """kanban-move <board.md|auto> …: an explicit board is rewritten in place."""
        if args and (args[0].dynamic or args[0].value not in ("auto", "--check")):
            self.check_path(args[0], state, "write", "%s's board argument" % script)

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
        inner = state.copy()
        # (what reaches the script from outside was judged at its own call)
        inner.exported, inner.front = {}, {}
        inner.declared = self.ctx.approvals().in_profile(cmd)
        self.analyze_text(cmd, inner, depth + 1)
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

    def interpreter(self, name, args, seg, prev, prev_inv, state, depth):
        """`python -c …`, `node -e …`, `perl -pe …`, `ruby x.rb`, `python3 < x.py`: the code an
        interpreter is given is read (code_check), the file it runs is read when it is not yet
        reviewed code (judge_script), and what the gate cannot read is unsure."""
        lang = lang_of(name)
        r = interp_args(name, args)
        if lang == "js":
            self.interp_pipeline(args, r.script, state, depth)
        for code in r.codes:
            if code.dynamic:
                # (`python3 -c "$(curl …)"`, `node -e "$CODE"`) — unless every variable in it
                # holds text the call itself wrote (`F=out; python3 -c "…open('$F/a.json')…"`):
                # then the code is known to the letter
                texts = self.known_code(code, state)
                if texts:
                    for text in texts:
                        self.code_check(lang, text, state, depth)
                else:
                    self.opaque("`%s` runs code built at run time" % name, code.raw)
            else:
                self.code_check(lang, code.value, state, depth)
        if r.uncertain:
            # an option no table knows: any later word may be the code, or the file
            for w in r.after[:12]:
                if w.dynamic:
                    continue
                if not w.value.startswith("-"):
                    self.code_check(lang, w.value, state, depth)
                    if w is not r.script:
                        self.judge_script(w, state, depth, lang, "`%s … %s`" % (name, short(w.value, 40)))
        if not r.codes and not r.uncertain:
            # no code found where the tables expect it (`node --stack-size 2000 -e '…'`: an
            # option whose value was read as the script): a word behind an option that takes
            # code is read as code all the same — harmless when it is a script's own argument
            for k, w in enumerate(args[:-1]):
                if not w.dynamic and CODE_OPT_RE.match(w.value) and not args[k + 1].dynamic:
                    self.code_check(lang, args[k + 1].value, state, depth)
        if r.codes or r.other:
            return
        if r.stdin or (r.script is not None and not r.script.dynamic and r.script.value in STDIN_FILES):
            self.stdin_code(name, lang, seg, prev, prev_inv, state, depth)
        elif r.script is not None and not self.fd_script(name, lang, r.script, seg, state, depth):
            self.interp_file(name, lang, r.script, state, depth)

    def interp_file(self, name, lang, script, state, depth):
        """The file an interpreter runs. Its path computed at run time: read when the gate can
        resolve it; let through when only its folder is computed (`node "$S/smoke.mjs"` runs
        the project's own smoke.mjs); unsure when the file itself is unknown (`python3 $F`,
        `python3 <(curl …)`)."""
        if script.dynamic:
            known = self.known_words(script, state)
            if known is None or any(k.glob for k in known):
                if known is not None or static_basename(script) is None:
                    self.opaque("`%s` runs a script whose path is computed at run time" % name, script.raw)
                return
            for w in known:
                self.judge_script(w, state, depth, lang, "`%s %s`" % (name, w.value))
            return
        self.judge_script(script, state, depth, lang, "`%s %s`" % (name, script.value))

    def names_protected(self, code, state):
        """Can a piece of code reach a file the gate depends on? It names one in one piece
        (`.claude/settings.json`, anywhere in the code), or in pieces that are paths: a string
        that ends at the `.claude` folder (`'.claude'`, `"$d/.claude/"`, `f"{d}/.claude/{n}"`,
        a pattern right inside it) next to code that changes files or to a string that ends in
        a protected name (`Path('.claude') / 'settings.json'`, `join(d, '.claude',
        'pipeline.json')`); or by its bare name from inside its folder (`cd .claude && …
        open('settings.json', 'w')`). A sentence that mentions `~/.claude` or
        `.claude/agents/` — a comment, a message, the text the code writes somewhere else — is
        not a path."""
        code = re.sub(r"(['\"])\s*\+\s*\1", "", code)       # (`'settings' + '.json'`)
        if PROTECTED_NAME_RE.search(code):
            return True
        lits = []
        for m in CODE_STRING_RE.finditer(code):
            lit = next((g for g in m.groups() if g is not None), "")
            if lit and not re.search(r"\s", lit):
                lits.append(lit)
        if any(DOT_CLAUDE_BASE_RE.search(lit) for lit in lits):
            return True                 # (`'x/.claude/pipeline.json'`)
        folder = any(DOT_CLAUDE_DIR_RE.search(lit) for lit in lits)
        if folder and CHANGES_RE.search(code):
            return True                 # (`shutil.rmtree('.claude')`, `unlink glob ".claude/*.json"`)
        if not any(BASE_LIT_RE.search(lit) for lit in lits):
            return False
        if folder:
            return True
        return bool(state.cwd_known and any(self.ctx.same(os.path.dirname(p), state.cwd)
                                            for p in self.ctx.delete_protected))

    def literal_commands(self, code, state, depth, spawns):
        """The string literals of a piece of code that read as commands are judged as commands
        — also the words of one given one by one (`'git', ['push', '--force']`). When the code
        shows no sign of starting a process, only what they are refused for is kept: a
        forbidden command in a literal is a deny, a question about one is not asked."""
        joined = re.sub(r"(['\"])\s*\+\s*\1", "", code)
        lits = []
        handed = set()
        argv = set()
        # (a function the code itself defines runs nothing the code could not: `def r(a, b):
        # t = t.replace(a, b)` then `r('cohorte run', '…')` is an edit of some text)
        local = set(x for m in LOCAL_DEF_RE.finditer(joined) for x in m.groups() if x)
        for m in STRING_LIT_RE.finditer(joined):
            lit = m.group(1) if m.group(1) is not None else m.group(2)
            if lit and " " in lit and "\n" not in lit:
                if not spawns and PRINTED_RE.search(joined[max(0, m.start() - 200):m.start()]):
                    continue                # (`print('never run rm -rf build')`: a message)
                lits.append(lit)
                before = joined[max(0, m.start() - 80):m.start()]
                if re.search(r"[\w.\])]\s*\(\s*\[?\s*$", before) and not DATA_CALL_RE.search(before):
                    callee = re.search(r"(?<![\w$.\])])([A-Za-z_$][\w$]*)\s*\(\s*\[?\s*$", before)
                    if not (callee and callee.group(1) in local):
                        handed.add(lit)     # (`run('…')`: given to something that may run it)
        for m in ARGV_LIT_RE.finditer(joined):
            words = [x.group(1) if x.group(1) is not None else x.group(2)
                     for x in STRING_LIT_RE.finditer(m.group(0))]
            if all(w and not re.search(r"\s", w) for w in words):
                lits.append(" ".join(words))
                argv.add(" ".join(words))
        capable = spawns
        if not spawns:
            # no sign of a process started: a forbidden command in a literal is refused all the
            # same when the code could start one by a way the gate does not read (a module it
            # does not know, `eval`, `getattr`) or hands the literal to a function — otherwise
            # the literal is data (`x = 'rm -rf build'; print(len(x))`)
            # (read from the code, not from the text it holds: `'send it'`, a TypeScript
            # `import … from './x'` inside a string the code writes to a file)
            bare = code_outside_strings(code)
            mods = set()
            for m in CODE_IMPORT_RE.finditer(code):
                k = m.start() + len(m.group(0)) - len(m.group(0).lstrip(" \t;\n"))
                if bare[k:k + 1] != code[k:k + 1]:
                    continue
                for name in re.split(r"\s*,\s*", m.group(1) or m.group(2) or m.group(3) or ""):
                    mods.add(name.strip().split(" ")[0].split(".")[0].replace("node:", "").split("/")[0])
            capable = bool(mods - SAFE_MODULES - {""}) or bool(CODE_DYNAMIC_RE.search(bare))
        for lit in lits[:200]:
            try:
                parse_command(lit)
            except ParseError:
                continue                    # prose (`can't …`), not a command
            if not spawns and re.search(r"`|\$\(", lit):
                continue                    # no shell reads it: a backtick here is text
            n = len(self.findings)
            was = self.lit_mode
            self.lit_mode = was or not spawns
            try:
                self.analyze_text(lit, state.copy(), depth + 1)
            finally:
                self.lit_mode = was
            if not spawns:
                # (a list of words is a command only for code that could start one)
                keep = capable or (lit in handed and lit not in argv)
                self.findings[n:] = [f for f in self.findings[n:] if f[0] == "deny" and keep]
        return joined

    def gate_file_code(self, code, what):
        """Inline code that names a file of the gate. Code that shows a write is a question for a
        person. Any other most likely reads it: the agent can do that another way, so a background
        run is refused with how, and goes on (`node -e` on profile.json stopped a whole ticket)."""
        if CHANGES_RE.search(code) or INTERP_WRITE_RE.search(code):
            self.ask(what + " — confirm it only reads it")
        else:
            self.unsure(what + ", and the gate can't tell whether it only reads it: read it with Read "
                        "or `cat`, in a call of its own — confirm")

    def code_check(self, lang, code, state, depth):
        if self.unwire_text(code):
            return
        if self.names_protected(code, state):
            self.gate_file_code(code, "inline code references a file the Cohorte gate depends on (gate "
                                "config, settings or preflight stamp)")
        elif self.ctx.mentions_core(code) or (state.cwd_known and self.ctx.in_core(state.cwd)):
            self.gate_file_code(code, "inline code references (or runs inside) the machine-wide cohorte "
                                "install, which agents never write")
        spawns = bool(SPAWN_RE[lang].search(code))
        joined = self.literal_commands(code, state, depth, spawns)
        if spawns:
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

        if self.from_descriptor(name, lang, seg, state, depth):
            return
        src = seg
        if seg.outer is not None and seg.fed is None and not seg.heredocs \
                and not any(r.op in ("<", "<<<") for r in seg.redirs):
            src = seg.outer             # (`( sh ) < x.sh`, `{ sh; } <<EOF`: the group's input is its own)
        for h in src.heredocs:
            feed(h.body, True)          # (`sh <<A <<B`: bash and zsh run both bodies)
        if src.heredocs:
            return
        for r in src.redirs:
            if r.op == "<<<":
                feed(r.target.raw if r.target.dynamic else r.target.value, not r.target.dynamic)
                return
            if r.op == "<":
                target = r.target
                if target.dynamic:
                    known = self.known_words(target, state)
                    if known is not None and len(known) == 1 and not known[0].glob:
                        target = known[0]
                if target.dynamic:
                    self.opaque("`%s` reads commands from a file computed at run time" % name,
                                seg.text)
                elif target.value not in ("/dev/null",):
                    self.judge_script(target, state, depth, lang, "`%s < %s`" % (name, target.value))
                return
        if seg.fed is not None:
            # (a pipe straight into it — or into the compound command, the subshell or the
            # program that runs it: then what it reads is not known to the letter)
            prev, prev_inv, exact = seg.fed
            text = static_output(prev, prev_inv) if exact else None
            if text is not None:
                feed(text, True)
            else:
                loose = loose_output(prev_inv)
                if loose is not None and lang == "sh":
                    # not known to the letter (an escape, another conversion): what it plainly
                    # spells is still refused when it is forbidden — and the rest is unsure
                    n = len(self.findings)
                    self.analyze_text(loose, state.copy(), depth + 1)
                    self.findings[n:] = [f for f in self.findings[n:] if f[0] == "deny"]
                bodies = "".join("\n" + h.body for h in getattr(prev, "heredocs", ()))
                self.opaque("`%s` executes whatever the pipe feeds it" % name,
                            prev.text + " | " + seg.text + bodies)


def loose_output(inv):
    """The words of an `echo`/`printf` put end to end, escapes and conversions left as they
    are: a reading of what it prints, good enough to refuse what it plainly spells."""
    if inv is None or inv.name not in ("echo", "printf") or any(a.dynamic for a in inv.args):
        return None
    vals = [a.value for a in inv.args]
    if inv.name == "echo":
        while vals and re.match(r"^-[neE]+$", vals[0]):
            vals.pop(0)
        return " ".join(vals)
    text = vals[0] if vals else ""
    for v in vals[1:]:
        text = text.replace("%s", v, 1) if "%s" in text else text + " " + v
    return text.replace("\\n", "\n")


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
