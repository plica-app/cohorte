"""`SafeCommands`: the Bash commands the gate allows outright, so nobody is asked.

Runs only once the Analyzer found nothing to deny or ask (the hard floor, gate-config rules,
self-protection and surface ownership keep priority). A command is allowed when EVERY simple
command in it is one of:

1. read-only — `cat`, `ls`, `grep`, `sort`, `shasum`, `jq`, `find` without an action that
   runs or writes, a read-only `git` subcommand, … (READ_ONLY), behind harmless `LC_ALL=…`
   style assignments;
2. a project command `.claude/profile.json` declares for test/lint/typecheck/build/format/
   generate (never install, migrate, deploy, dev), the command or a longer one it prefixes;
3. a pipeline script of the core, `<core>/pipeline/scripts/*.sh`, by path, optionally behind
   `bash`;
4. a write whose every target is under `/tmp`, `$TMPDIR` or `/dev/null`: a redirection, `tee`,
   a heredoc into `cat`, `mkdir`/`touch`/`rm` there;
5. a `cp` of one Claude Code tool-results spill file (`<config dir>/projects/**/tool-results/*`,
   by its path or its real path) into the project's `specs/reports/` (COH-43): how an agent keeps
   a large output it was shown as evidence in its report.

Anything else — a substitution that isn't itself safe, process substitution, a subshell,
`eval`/`source`/`sh -c`/`xargs`, an unquoted expansion where it could become an option, a word
any gate-config pattern or Claude Code settings deny/ask rule names — leaves the decision to
Claude Code's own permissions, as before. Conservative: when unsure, not allowed.
"""

import os
import re
import tempfile

from .context import config_dirs
from .runtime import expand_home
from .shell import ASSIGN_RE, cmd_name, parse_command, ParseError, RESERVED_HEADER, RESERVED_SKIP
from .analyze import WRITE_OPS
from .approve import norm_cmd, QUIET_SUFFIX, rule_matches

# ── commands allowed without asking ──────────────────────────────────────────
READ_ONLY = {"cat", "ls", "head", "tail", "wc", "grep", "egrep", "fgrep", "rg", "sort", "uniq",
             "cut", "tr", "printf", "echo", "shasum", "sha256sum", "sha1sum", "md5", "md5sum",
             "stat", "test", "[", "diff", "cmp", "jq", "pwd", "cd", "basename", "dirname",
             "realpath", "date", "printenv", "env", "true", "false", ":", "find", "git"}
# Options that make an otherwise read-only command run something or write a file.
BAD_FLAGS = {
    "find": {"-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf",
             "-fls"},
    "rg": {"--pre", "--pre-glob"},
    "sort": {"-o", "--output", "--compress-program"},
    "date": {"-s", "--set", "-f", "--file"},
    # Only after a read-only subcommand: git's global options never reach here.
    "git": {"--output", "--ext-diff", "--textconv", "-O", "--open-files-in-pager"},
}
GIT_READ = {"status", "diff", "log", "show", "rev-parse", "ls-files", "branch", "blame", "grep",
            "merge-base", "rev-list", "cat-file", "describe", "shortlog", "ls-tree",
            "symbolic-ref"}
GIT_BRANCH_OK = {"--list", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose",
                 "--show-current", "--contains", "--merged", "--no-merged", "--no-color",
                 "--color", "--format", "--sort", "--points-at"}
# Commands whose options matter: an expansion or glob there could turn into one.
STRICT_ARGS = {"find", "rg", "sort", "date", "git", "env", "uniq", "tee", "mkdir", "touch", "rm"}
TMP_WRITERS = {"tee", "mkdir", "touch", "rm"}
SAFE_ASSIGN_RE = re.compile(r"^(LC_[A-Z]+|LANG|LANGUAGE|TZ|NO_COLOR|FORCE_COLOR|COLUMNS|TERM|CI)=")
DUP_RE = re.compile(r"^(\d+|-)$")
TMPDIR_RAW_RE = re.compile(r"""^["']?\$\{?TMPDIR\}?/[^$`'"\\]*["']?$""")
PROFILE_KEYS = {"test", "test_quiet", "lint", "lint_quiet", "typecheck", "build", "format",
                "generate"}
SURFACE_KEYS = {"test_cmd", "test_quiet_cmd", "lint_cmd", "lint_quiet_cmd", "typecheck_cmd",
                "build_cmd", "format_cmd", "generate_cmd"}


class NotSafe(Exception):
    pass


def tmp_roots():
    roots = {"/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"}
    for v in (os.environ.get("TMPDIR"), tempfile.gettempdir()):
        if v and os.path.isabs(v):
            roots.add(os.path.normpath(v))
            roots.add(os.path.realpath(v))
    return {r for r in roots if r not in ("/", "")}


class SafeCommands(object):
    def __init__(self, ctx):
        self.ctx = ctx
        self.tmps = tmp_roots()
        self.profile = []
        for r in ctx.roots:
            prof = ctx.approvals()._load(os.path.join(r, ".claude", "profile.json"))
            if not isinstance(prof, dict):
                continue
            cmds = prof.get("commands")
            for k, v in (cmds.items() if isinstance(cmds, dict) else ()):
                if k in PROFILE_KEYS:
                    self._add(v)
            for s in prof.get("surfaces") if isinstance(prof.get("surfaces"), list) else []:
                for k, v in (s.items() if isinstance(s, dict) else ()):
                    if k in SURFACE_KEYS:
                        self._add(v)
        pats = []
        for k in ("deny", "ask", "ask_on_default_branch"):
            for p in ctx.cfg.get(k) or []:
                words = p.split() if isinstance(p, str) else []
                if words:
                    pats.append([w.lower() for w in words])
        self.gate_pats = pats

    def _add(self, v):
        if isinstance(v, str) and v.strip() and not v.strip().startswith("<"):
            self.profile.append(norm_cmd(v))

    # ── the verdict ──
    def judge(self, cmd):
        """A reason string when `cmd` is safe to run without asking, else None."""
        n = norm_cmd(cmd)
        for p in self.profile:
            if n == p or n == norm_cmd(p + QUIET_SUFFIX):
                return self._settings_ok(cmd) and "a command of the project's profile"
        try:
            segs = parse_command(cmd)
            if not segs or not any(s.words for s in segs):
                return None
            self.segs(segs)
        except (ParseError, NotSafe):
            return None
        except Exception:
            return None
        return self._settings_ok(cmd) and "read-only, a profile command, a pipeline script or a write under the temporary directory"

    def _settings_ok(self, cmd):
        rules = self.ctx.approvals().rules
        parts = self.ctx.approvals().simple_commands(cmd) or []
        for kind in ("deny", "ask"):
            for text, _ in parts:
                for _, content in rules[kind]:
                    if content is not None and content.strip() not in ("", "*") \
                            and rule_matches(content, text):
                        return None
        return True

    def segs(self, segs):
        for seg in segs:
            self.seg(seg)

    def seg(self, seg):
        if seg.subshell or seg.funcdef or seg.sep == "&":
            raise NotSafe()
        for h in seg.heredocs:
            for sub in h.substs:
                self.segs(sub)
        for w in seg.words:
            if w.raw.startswith("<(") or w.raw.startswith(">("):
                raise NotSafe()
            for sub in w.substs:
                self.segs(sub)
        words = list(seg.words)
        while words and ASSIGN_RE.match(words[0].raw):
            if not SAFE_ASSIGN_RE.match(words[0].raw):
                raise NotSafe()
            words.pop(0)
        if not words:
            if seg.redirs:
                raise NotSafe()
            return
        self.gate_patterns(words)
        self.redirs(seg)
        if self.profile_seg(words):
            return
        head = words[0]
        if head.dynamic or head.glob or head.value in RESERVED_SKIP or head.value in RESERVED_HEADER:
            raise NotSafe()
        if self.core_script(words):
            return
        name = head.value
        if "/" in name or "\\" in name:
            raise NotSafe()
        args = words[1:]
        if name in STRICT_ARGS and any(w.dynamic or w.glob for w in args):
            raise NotSafe()
        if name in TMP_WRITERS:
            return self.tmp_writer(name, args)
        if name == "cp":
            return self.spill_copy(args)
        if name not in READ_ONLY:
            raise NotSafe()
        bad = BAD_FLAGS.get(name, ())
        for w in args:
            v = w.value
            flag = v.split("=", 1)[0]
            if flag in bad or (name == "find" and v.startswith("-fprint")):
                raise NotSafe()
            if name == "sort" and re.match(r"^-[A-Za-z]*o", v):
                raise NotSafe()
        if name == "env" and args:
            raise NotSafe()
        if name == "uniq" and len([w for w in args if not w.value.startswith("-")]) > 1:
            raise NotSafe()
        if name == "git":
            self.git(args)

    def git(self, args):
        if not args or args[0].value not in GIT_READ:
            raise NotSafe()
        sub = args[0].value
        if sub == "branch":
            for w in args[1:]:
                if w.value.split("=", 1)[0] not in GIT_BRANCH_OK:
                    raise NotSafe()
        if sub == "symbolic-ref" and len([w for w in args[1:] if not w.value.startswith("-")]) > 1:
            raise NotSafe()

    def gate_patterns(self, words):
        vals = [w.value.lower() for w in words]
        names = [cmd_name(v) for v in vals]
        for pat in self.gate_pats:
            k = len(pat)
            for i in range(0, len(vals) - k + 1):
                if all(vals[i + j] == pat[j] or names[i + j] == pat[j] for j in range(k)):
                    raise NotSafe()

    def redirs(self, seg):
        for r in seg.redirs:
            if r.op in ("<", "<<", "<<-", "<<<"):
                if r.target.substs:
                    for sub in r.target.substs:
                        self.segs(sub)
                continue
            if r.op in (">&", "<&") and DUP_RE.match(r.target.value) and not r.target.dynamic:
                continue
            if r.op in WRITE_OPS or r.op in (">&", "<&"):
                if not self.is_tmp(r.target):
                    raise NotSafe()
                continue
            raise NotSafe()

    def is_tmp(self, w):
        if w.dynamic:
            if not TMPDIR_RAW_RE.match(w.raw) or ".." in w.raw:
                return False
            return bool(os.environ.get("TMPDIR"))
        if w.glob:
            return False
        v = w.value
        if v in ("/dev/null", "/dev/stdout", "/dev/stderr"):
            return True
        p = expand_home(v)
        # Python 3.13 on Windows: `/tmp/x` (no drive) is no longer isabs, but Git Bash reads it so.
        if not (os.path.isabs(p) or p.startswith("/")):
            return False
        cands = [os.path.normpath(p)]
        if os.name != "nt":           # Windows: realpath adds a drive the roots may not have
            cands.append(os.path.realpath(p))
        roots = [t.replace("\\", "/").rstrip("/") + "/" for t in self.tmps]
        for cand in cands:
            if not any(cand.replace("\\", "/").startswith(t) for t in roots):
                return False
        return True

    def tmp_writer(self, name, args):
        paths = [w for w in args if not (w.value.startswith("-") and not w.dynamic)]
        if name != "tee" and not paths:
            raise NotSafe()
        for w in paths:
            if not self.is_tmp(w):
                raise NotSafe()
            if name == "rm" and w.value.rstrip("/") in {t.rstrip("/") for t in self.tmps}:
                raise NotSafe()

    def spill_copy(self, args):
        """`cp [-p] <spill file> <project>/specs/reports/…` — else NotSafe."""
        paths = []
        for w in args:
            if w.dynamic or w.glob:
                raise NotSafe()
            if w.value.startswith("-"):
                if w.value not in ("-p", "--preserve"):
                    raise NotSafe()
                continue
            paths.append(w.value)
        if len(paths) != 2:
            raise NotSafe()
        src, dst = paths
        if not self.is_spill(src) or not self.in_reports(dst):
            raise NotSafe()

    def _abs(self, v):
        p = expand_home(v)
        if not (os.path.isabs(p) or p.startswith("/")):
            if not self.ctx.cwd0:
                return None
            p = os.path.join(self.ctx.cwd0, p)
        return os.path.normpath(p)

    @staticmethod
    def _under(p, root):
        pre = os.path.normcase(root.replace("\\", "/").rstrip("/")) + "/"
        return os.path.normcase(p.replace("\\", "/")).startswith(pre)

    def is_spill(self, v):
        p = self._abs(v)
        if not p or ".." in v.replace("\\", "/").split("/"):
            return False
        parts = p.replace("\\", "/").split("/")
        if "tool-results" not in parts[:-1]:
            return False
        roots = set()
        for d in config_dirs():
            pj = os.path.join(d, "projects")
            roots.add(os.path.normpath(pj))
            if os.name != "nt":
                roots.add(os.path.realpath(pj))
        cands = [p] + ([os.path.realpath(p)] if os.name != "nt" else [])
        return all(any(self._under(c, r) for r in roots) for c in cands) and os.path.isfile(p)

    def in_reports(self, v):
        p = self._abs(v)
        if not p or ".." in v.replace("\\", "/").split("/"):
            return False
        for r in self.ctx.roots:
            rep_dir = os.path.join(r, "specs", "reports")
            if self._under(p, rep_dir) and os.path.normpath(p) != os.path.normpath(rep_dir):
                return True
        return False

    def profile_seg(self, words):
        if not self.profile:
            return False
        text = norm_cmd(" ".join(w.raw for w in words))
        for p in self.profile:
            if text == p or text.startswith(p + " "):
                return True
        return False

    def core_script(self, words):
        i = 0
        if words[0].value in ("bash", "sh") and len(words) > 1:
            if words[1].value.startswith("-"):
                return False
            i = 1
        w = words[i]
        if w.dynamic or w.glob or not w.value.endswith(".sh"):
            return False
        p = expand_home(w.value)
        if not os.path.isabs(p):
            return False
        d = os.path.normcase(os.path.normpath(os.path.dirname(p)))
        for core in self.ctx.core_dirs:
            if d == os.path.normcase(os.path.join(core, "pipeline", "scripts")) \
                    and core.endswith(os.sep + "cohorte"):
                return True
        return False
