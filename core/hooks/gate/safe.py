"""`SafeCommands`: the Bash commands the gate allows outright, so nobody is asked.

Runs only once the Analyzer found nothing to deny or ask (the hard floor, gate-config rules,
self-protection and surface ownership keep priority). A command is allowed when EVERY simple
command in it is one of:

1. read-only — `cat`, `ls`, `grep`, `sort`, `shasum`, `jq`, `find` without an action that
   runs or writes, a read-only `git` subcommand, … (READ_ONLY), behind harmless `LC_ALL=…`
   style assignments;
2. a project command `.claude/profile.json` declares for test/lint/typecheck/build/format/
   generate (never install, migrate, deploy, dev), the command or a longer one it prefixes;
3. a pipeline script of the core, `node <core>/pipeline/scripts/<name>.cjs`, by path, with nothing
   between `node` and the script (or its `.sh` wrapper of one version, optionally behind `bash`);
4. a write whose every target is under `/tmp`, `$TMPDIR` or `/dev/null`: a redirection, `tee`,
   a heredoc into `cat`, `mkdir`/`touch`/`rm` there;
   (and, in a background run, `git rm <file>…`: files the last commit holds, in the ticket's own worktree — git_delete);
5. a `cp` of one Claude Code tool-results spill file (`<config dir>/projects/**/tool-results/*`,
   by its path or its real path) into the project's `specs/reports/` (COH-43): how an agent keeps
   a large output it was shown as evidence in its report;
6. (COH-45) a read-only `gh` (`pr view|checks|list|diff|status`, `run view|list|watch`, `repo view`,
   `api` with GET only), a read-only `cohorte` verb (`ticket show|list|log|diff`, `autopilot <id> --status`,
   `run … --status`, `doctor`, `version`, `--help`), `git` behind display-only global options
   (`-C <dir>` / `--git-dir` / `--work-tree` inside the project or its worktrees, `--no-pager`,
   `-c color.*=…`), the check-only form of prettier/eslint/tsc/vitest when the profile uses the tool
   (`--check`, no `--fix`, `--noEmit`, `vitest run`) on paths inside the project, and
   `bash|sh|zsh -c '<literal script>'` whose script is itself entirely safe;
7. (1.5.4) a profile npm/pnpm/yarn script written another way: with a location option
   (`npm --prefix|-C <path>`, `pnpm -C|--dir <path>`, `yarn --cwd <path>`, the path inside the
   project or one of its worktrees), `-w/--workspace <name>` anywhere (npm), `run-script` for
   `run`, `npm test` for `npm run test`. Never install/ci/publish/exec, nor a script the profile
   does not declare;
8. (1.6.1) what checks the running app, locally: the profile's `commands.smoke`, `verify.dev_server`
   command (any port) and — when `verify.db` is `local` — `commands.migrate`, each exactly as
   written; `commands.e2e`, also behind the assignments `verify.e2e_env` declares; a `curl` that only
   reads from this machine (`localhost`, `127.0.0.1`, `[::1]`), no redirect followed, nothing sent;
   `sqlite3` on an existing file of the project with a query or a listing dot-command (a pragma only
   with `-readonly`); `find … -exec`
   of a read-only command; `vitest run --root <path inside the project>` when a package script the
   profile runs uses vitest.
9. (audit) `mv <file> <new name>` inside the run's own checkout, nothing overwritten, away from `.git/`,
   `.claude/` and the files the gate depends on; more read-only `gh` verbs (`secret list`, `issue view`, …);
   an exact profile package script with `-w <package name>` added; `rustup` that only lists (`target list
   --installed`, `toolchain list`, `component list`, `show`, `which <tool>`, `--version`), no toolchain named.

In all of them, only with expansions and builtin operands whose effect is known in bash and in zsh
(shell.py parse_plain, plain_builtin); one that is not ends the approval of the whole call.

Anything else — a substitution that isn't itself safe, process substitution, a subshell,
`eval`/`source`/a non-literal `sh -c`/`xargs`, an unquoted expansion where it could become an option, a word
any gate-config pattern or Claude Code settings deny/ask rule names — leaves the decision to
Claude Code's own permissions, as before. Conservative: when unsure, not allowed.
"""

import os
import re
import tempfile

from .context import config_dirs
from .runtime import expand_home, run_git
from .config import git_top_and_common
from .shell import (
    ASSIGN_RE, cmd_name, harmless_assign, HARMLESS_VAR_RE, parse_plain, ParseError, plain_builtin, RESERVED_HEADER,
    RESERVED_SKIP, Word,
)
from .patterns import READ_ONLY
from .indirect import Indirection
from .analyze import WRITE_OPS
from .defaultbranch import gh_api
from .approve import norm_cmd, QUIET_SUFFIX, rule_matches

# ── commands allowed without asking ──────────────────────────────────────────
# (READ_ONLY, the commands that only read, lives in patterns.py: analyze.py uses it too)
# Options that make an otherwise read-only command run something or write a file.
BAD_FLAGS = {
    "find": {"-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf",
             "-fls"},
    "rg": {"--pre", "--pre-glob", "--hostname-bin"},
    "sort": {"-o", "--output", "--compress-program"},
    "date": {"-s", "--set", "-f", "--file"},
    # Only after a read-only subcommand: git's global options never reach here.
    "git": {"--output", "--ext-diff", "--textconv", "-O", "--open-files-in-pager"},
}
# The short options of BAD_FLAGS, wherever they sit in a cluster (`sort -uo f`, `git grep
# -lO'cmd'`): the letters that may come before them, and those that take the rest of the word.
BAD_SHORT = {"sort": ("o", "kStT"), "date": ("sf", "Idrvz"), "git": ("O", "ACBSGLUMneEf")}
# A long option that is also the start of a bad one, and is harmless as written
LONG_EXACT = {"git": {"--text", "--ext"}, "sort": {"--check"}}
# `git symbolic-ref`: the reading form only
GIT_SYMREF_OK = {"-q", "--quiet", "--short", "--no-recurse", "--recurse"}
# Words appended to a profile command that send it somewhere else, or hand it another file to run
RETARGET_OPTS = {"--prefix", "-C", "--cwd", "--dir", "-f", "--file", "--makefile", "--script-shell",
                 "--userconfig", "--globalconfig", "--directory"}
GIT_TOP_SUBST = r"\$\(\s*git\s+rev-parse\s+--show-toplevel\s*\)"
# `"$PWD"`, `"$CLAUDE_PROJECT_DIR/apps/api"`, `"$(git rev-parse --show-toplevel)/docs"`
KNOWN_DIR_RE = re.compile(r'^"(\$PWD|\$\{PWD\}|\$CLAUDE_PROJECT_DIR|\$\{CLAUDE_PROJECT_DIR\}|' + GIT_TOP_SUBST
                          + r')((?:/[A-Za-z0-9_.@+-]+)*/?)"$')
GIT_TOP_BARE_RE = re.compile(r"^(" + GIT_TOP_SUBST + r")$")
SHELL_PLAIN_RE = re.compile(r"^[A-Za-z0-9_./@+:,=-]+$")
TMPDIR_VAR_RE = re.compile(r"\$\{TMPDIR\}|\$TMPDIR(?![A-Za-z0-9_])")
GIT_READ = {"status", "diff", "log", "show", "rev-parse", "ls-files", "branch", "blame", "grep",
            "merge-base", "rev-list", "cat-file", "describe", "shortlog", "ls-tree",
            "symbolic-ref",
            # COH-51
            "check-ignore", "check-attr", "for-each-ref", "show-ref", "name-rev", "stash",
            "worktree"}
# COH-51: git subcommands that are read-only only in these forms
GIT_READ_SUB = {"stash": {"list", "show"}, "worktree": {"list"}}
# COH-51: a read-only command by its absolute path in a system folder (`/usr/bin/grep`)
SYS_BIN = {"/bin", "/usr/bin", "/usr/local/bin", "/opt/homebrew/bin", "/usr/sbin", "/sbin"}
# COH-51: `sed` only prints — options that write (-i), and scripts made only of addresses and
# p / = / q / l / d commands (never s, w, r, e, which write, read or run)
SED_OK_FLAGS = {"-n", "--quiet", "--silent", "-E", "-r", "--regexp-extended", "-s",
                "--separate", "-u", "--unbuffered", "-z", "--null-data"}
SED_ADDR = r"(?:\d+(?:~\d+)?|\$|/(?:[^/\\\n]|\\.)*/I?)"
# (each run of blanks has one place to go: three in a row took a minute on 4,000 spaces)
SED_CMD_RE = re.compile(r"^\s*(?:%s(?:\s*,\s*(?:%s|\+\d+))?\s*)?(?:!\s*)?[pq=ldQ]\s*$" % (SED_ADDR, SED_ADDR))
GIT_BRANCH_OK = {"--list", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose",
                 "--show-current", "--contains", "--merged", "--no-merged", "--no-color",
                 "--color", "--format", "--sort", "--points-at"}
# Commands whose options matter: an expansion or glob there could turn into one.
STRICT_ARGS = {"find", "rg", "sort", "date", "git", "env", "uniq", "tee", "mkdir", "touch", "rm",
               "rmdir", "gh", "cohorte", "npx", "prettier", "eslint", "tsc", "vitest", "sed",
               "curl", "sqlite3"}
# ── COH-45: what agents really run ──
# (audit: `gh secret list` was refused in a background run) the verbs that only print, per group
GH_READ = {"pr": {"view", "checks", "list", "diff", "status"}, "run": {"view", "list", "watch"},
           "repo": {"view", "list"}, "issue": {"view", "list", "status"}, "release": {"view", "list"},
           "workflow": {"view", "list"}, "secret": {"list"}, "variable": {"list"}, "label": {"list"}}
GH_BAD = {"-w", "--web", "--browser"}
RUSTUP_READ = {"target list", "component list", "toolchain list", "show", "show active-toolchain", "show home",
               "show profile"}
COHORTE_BAD = {"--pause", "--cancel", "--resume", "--follow", "--detach", "--note", "--parallel"}
GIT_COLOR_RE = re.compile(r"^(color(\.[A-Za-z0-9.-]+)?|core\.quotepath|column\.ui|log\.decorate)=[A-Za-z0-9_-]*$")
GIT_PAGER_RE = re.compile(r"^(core\.pager=(cat|less)|pager\.[a-z-]+=(true|false|0|1|off|on))$")
C_SHELLS = {"bash", "sh", "zsh"}
# The check-only forms: every option a tool may carry (a value-taking one names its value's arity).
CHECK_TOOLS = {
    "prettier": {"--check": 0, "-c": 0, "--list-different": 0, "-l": 0, "--log-level": 1,
                 "--loglevel": 1, "--ignore-unknown": 0, "-u": 0, "--no-color": 0, "--color": 0,
                 "--no-error-on-unmatched-pattern": 0, "--config": 1, "--ignore-path": 1},
    "eslint": {"--max-warnings": 1, "--quiet": 0, "--format": 1, "-f": 1, "--ext": 1, "-c": 1,
               "--config": 1, "--no-eslintrc": 0, "--report-unused-disable-directives": 0,
               "--no-error-on-unmatched-pattern": 0, "--color": 0, "--no-color": 0,
               "--no-warn-ignored": 0},
    "tsc": {"--noEmit": 0, "-p": 1, "--project": 1, "--pretty": 0, "--skipLibCheck": 0},
    "vitest": {"--reporter": 1, "--silent": 0, "--passWithNoTests": 0, "-t": 1,
               "--testNamePattern": 1, "--project": 1, "--dir": 1, "--bail": 1, "--no-color": 0,
               "--color": 0,
               # 1.6.1
               "--root": 1, "-r": 1, "--outputFile": 1, "--hideSkippedTests": 0,
               "--no-file-parallelism": 0, "--outputTruncateLength": 1, "--testTimeout": 1,
               "--chaiConfig.truncateThreshold": 1},
}
# Options whose value is a path: inside the project (`--outputFile`: the temp dir or specs/reports/).
CHECK_PATH_OPTS = {"--config", "-p", "--project", "--dir", "--ignore-path", "--root", "-r"}
# Options naming a formatter or reporter: a built-in's name, never a path (which would be run).
CHECK_NAME_OPTS = {"--format", "-f", "--reporter"}
NAME_RE = re.compile(r"^[a-z][a-z0-9-]*$")
# 1.6.1: what `find … -exec` may run — reads, with the paths find gives it
FIND_EXEC = {"ls", "cat", "head", "tail", "wc", "grep", "egrep", "fgrep", "stat", "shasum",
             "sha256sum", "md5", "md5sum", "basename", "dirname", "du"}
LOCAL_URL_RE = re.compile(r"^https?://(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?([/?#][^\s\\{}\[\]]*)?$", re.I)
CURL_FLAGS = {"--silent", "--show-error", "--fail", "--fail-with-body", "--include", "--head",
              "--retry-all-errors", "--retry-connrefused", "--compressed", "--no-progress-meter",
              "--verbose", "--globoff", "--ipv4", "--ipv6"}
CURL_SHORT_RE = re.compile(r"^-[sSfiIvg46]+$")
CURL_NUM = {"--retry", "--retry-delay", "--retry-max-time", "--max-time", "-m", "--connect-timeout"}
SQLITE_FLAGS = {"-readonly", "-header", "-headers", "-noheader", "-json", "-csv", "-column", "-line",
                "-list", "-table", "-box", "-markdown", "-tabs", "-batch", "-safe"}
SQLITE_DOT_RE = re.compile(r"^\.(tables|schema|indexes|indices|databases|dbinfo)(\s+[\w%.*-]+)?\s*$")
SQLITE_QUERY_RE = re.compile(r"^\s*(select|with|explain|values|pragma\s+[a-z_]+\s*(\([^()]*\))?\s*$)", re.I)
# without -readonly nothing but the query keeps the file as it is: no pragma (some of them write)
SQLITE_READ_RE = re.compile(r"^\s*(select|with|explain|values)\b", re.I)
# functions of the sqlite3 shell that write, run or load; ATTACH opens another file
SQLITE_BAD_RE = re.compile(r"\b(writefile|edit|load_extension|readfile|fsdir|zipfile|sqlar\w*|attach|"
                           r"insert|update|delete|replace\s+into|create|drop|alter|vacuum|fts\w*_tokenizer)\b", re.I)
TMP_WRITERS = {"tee", "mkdir", "touch", "rm", "rmdir"}
RM_RECURSIVE = re.compile(r"^(-[A-Za-z]*[rR][A-Za-z]*|--recursive|--dir)$")
DUP_RE = re.compile(r"^(\d+|-)$")
TMPDIR_RAW_RE = re.compile(r"""^["']?(?:\$TMPDIR|\$\{TMPDIR\})(?:/[^$`'"\\]*)?["']?$""")
PROFILE_KEYS = {"test", "test_quiet", "lint", "lint_quiet", "typecheck", "build", "format",
                "generate"}
PKG_MANAGERS = {"npm", "pnpm", "yarn"}
# a workspace by its package name (`@scope/name`), never a path that would send the script elsewhere
NPM_WS_RE = re.compile(r"^(@[A-Za-z0-9][A-Za-z0-9._-]*/)?[A-Za-z0-9][A-Za-z0-9._-]*$")
PKG_LOCATION = {"npm": {"--prefix", "-C"}, "pnpm": {"-C", "--dir"}, "yarn": {"--cwd"}}
PKG_RUN = {"run", "run-script", "rum", "urn"}
PKG_SHORT = {"test", "t", "tst"}         # `npm test` ≡ `npm run test`
PKG_NEVER = {"install", "i", "in", "add", "ci", "clean-install", "publish", "exec", "x", "dlx",
             "create", "init", "update", "up", "upgrade", "uninstall", "remove", "rm", "link",
             "unlink", "pack", "version", "set-script", "pkg", "config", "set"}
SURFACE_KEYS = {"test_cmd", "test_quiet_cmd", "lint_cmd", "lint_quiet_cmd", "typecheck_cmd",
                "build_cmd", "format_cmd", "generate_cmd"}


# …where a second file changes what the command does (`uniq in out`), a pattern is no path, or
# the paths themselves are judged (the check tools: where a pattern expands is not known here)
# Read-only commands none of whose words is run as written here (`env` runs its arguments;
# `find -exec` and `git` are held to their reading forms further down, whatever the words)
DATA_HEADS = READ_ONLY - {"env"}
# `gh pr edit`: the options that change the text of a pull request, each with its value
PR_TEXT_OPTS = {"-t": "--title", "--title": "--title", "-b": "--body", "--body": "--body",
                "-F": "--body-file", "--body-file": "--body-file"}
GLOB_NEVER = {"uniq", "env", "curl", "sqlite3", "npx", "prettier", "eslint", "tsc", "vitest"}


class NotSafe(Exception):
    pass


def glob_keeps_head(v):
    """Whether the pattern `v` starts with literal text that is not the start of an option:
    every name it expands to starts the same way."""
    m = re.search(r"[*?\[]|[!@+]\(", v)
    head = v[:m.start()] if m else v
    return bool(head) and not head.startswith("-")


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
        self.pkg_profile = []      # canonical forms of the profile's npm/pnpm/yarn scripts
        self.tools = set()
        self.writers = set()       # 1.5.4: tools a profile format command runs in writing form (prettier --write, eslint --fix)
        self.scripts = []          # literal `sh -c` scripts met, for the settings rules
        self._inside = {}
        self.cwd = ctx.cwd0        # where the chain stands: a `cd` inside the project moves it…
        self.cwd_known = True      # …any other one loses it (only reads and temp writes go on)
        self.exact = []            # 1.6.1: profile commands allowed as written, nothing appended
        self.e2e = []              # (command, {VAR: its template in verify.e2e_env})
        for r in ctx.roots:
            prof = ctx.approvals()._load(os.path.join(r, ".claude", "profile.json"))
            if not isinstance(prof, dict):
                continue
            cmds = prof.get("commands")
            for k, v in (cmds.items() if isinstance(cmds, dict) else ()):
                if k in PROFILE_KEYS:
                    self._add(v)
                if k == "format":
                    self._writer(v)
            for s in prof.get("surfaces") if isinstance(prof.get("surfaces"), list) else []:
                for k, v in (s.items() if isinstance(s, dict) else ()):
                    if k in SURFACE_KEYS:
                        self._add(v)
                    if k == "format_cmd":
                        self._writer(v)
            self._runtime(prof)
            self._script_tools(r, prof)
        pats = []
        for k in ("deny", "ask", "ask_on_default_branch"):
            for p in ctx.cfg.get(k) or []:
                words = p.split() if isinstance(p, str) else []
                if words:
                    pats.append([w.lower() for w in words])
        self.gate_pats = pats

    def _runtime(self, prof):
        """1.6.1: what the profile declares to run the app on this machine."""
        cmds = prof.get("commands") if isinstance(prof.get("commands"), dict) else {}
        ver = prof.get("verify") if isinstance(prof.get("verify"), dict) else {}
        ds = ver.get("dev_server") if isinstance(ver.get("dev_server"), dict) else {}
        for v in (cmds.get("smoke"), ds.get("command"),
                  cmds.get("migrate") if ver.get("db") == "local" else None):
            if isinstance(v, str) and v.strip() and not v.strip().startswith("<"):
                self.exact.append(norm_cmd(v))
        e2e = cmds.get("e2e")
        if isinstance(e2e, str) and e2e.strip() and not e2e.strip().startswith("<"):
            env = ver.get("e2e_env") if isinstance(ver.get("e2e_env"), dict) else {}
            self.e2e.append((norm_cmd(e2e), {k: v for k, v in env.items()
                                            if isinstance(k, str) and isinstance(v, str)}))

    def _script_tools(self, root, prof):
        """1.6.1: the check tools behind the profile's package scripts (`npm test` → vitest): the
        profile already lets the script run them."""
        if not self.pkg_profile:
            return
        dirs = [root] + [os.path.join(root, s["path"])
                         for s in (prof.get("surfaces") if isinstance(prof.get("surfaces"), list) else [])
                         if isinstance(s, dict) and isinstance(s.get("path"), str)
                         and ".." not in s["path"].split("/")]
        for d in dirs:
            pkg = self.ctx.approvals()._load(os.path.join(d, "package.json"))
            scripts = pkg.get("scripts") if isinstance(pkg, dict) else None
            for k in ("test", "lint", "typecheck"):
                v = scripts.get(k) if isinstance(scripts, dict) else None
                for w in v.split() if isinstance(v, str) else []:
                    if w in CHECK_TOOLS:
                        self.tools.add(w)

    def e2e_seg(self, words):
        """`[env] [VAR=value …] <commands.e2e> [more]` — only the variables the profile declares,
        each with the value its template allows."""
        if not self.e2e:
            return False
        ws = list(words)
        if ws and ws[0].value == "env" and not ws[0].dynamic:
            ws.pop(0)
        given = []
        while ws and ASSIGN_RE.match(ws[0].raw):
            if ws[0].dynamic or ws[0].glob:
                return False
            given.append(ws.pop(0).value.split("=", 1))
        if not ws or any(w.dynamic or w.glob for w in ws):
            return False
        text = norm_cmd(" ".join(w.raw for w in ws))
        for cmd, env in self.e2e:
            if text != cmd and not text.startswith(cmd + " "):
                continue
            if text != cmd and not self.appended_ok(ws[len(cmd.split()):], *self.is_script(cmd)):
                continue
            if all(k in env and self.e2e_value(env[k], v) for k, v in given):
                return True
        return False

    def e2e_value(self, template, value):
        if template == "{port}":
            return re.match(r"^\d{2,5}$", value) is not None
        if template == "{log}":
            w = Word(value, value)
            return ".." not in value.split("/") and (self.is_tmp(w) or self.in_reports(value))
        return "{" not in template and value == template

    def _writer(self, v):
        words = v.split() if isinstance(v, str) else []
        names = [cmd_name(w) for w in words]
        if "prettier" in names and ("--write" in words or "-w" in words):
            self.writers.add("prettier")
        if "eslint" in names and "--fix" in words:
            self.writers.add("eslint")

    def _add(self, v):
        if isinstance(v, str) and v.strip() and not v.strip().startswith("<"):
            n = norm_cmd(v)
            self.profile.append(n)
            words = n.split()
            twin = None
            # COH-45: the check-only twin of a writing profile command (`--write` → `--check`,
            # `--fix` dropped), allowed like the command itself.
            if "--write" in words or "-w" in words or "--fix" in words:
                twin = [("--check" if w in ("--write", "-w") else w) for w in words if w != "--fix"]
                self.profile.append(" ".join(twin))
            for w in words:
                self.tools.add(cmd_name(w))
            for form in ([words] + ([twin] if twin else [])):
                c = self.pkg_canon(form, check_paths=False)
                if c:
                    self.pkg_profile.append(c)

    def is_script(self, cmd):
        """(a profile command is a package script run — `npm test`, `pnpm run lint` —, it
        already holds the `--` after which the words are the script's)."""
        script = self.pkg_parts(cmd.split(), check_paths=False) is not None
        return script, script and "--" in cmd.split()

    def pkg_canon(self, vals, check_paths=True):
        """`npm --prefix x run-script build -w web -- --flag` → `npm run build -w web -- --flag`:
        the location dropped (it must point inside the project), workspaces sorted after the
        script, `run-script`/`test` spelled `run`/`run test`. None when it isn't a script run."""
        parts = self.pkg_parts(vals, check_paths)
        if parts is None:
            return None
        tool, script, ws, rest = parts
        return " ".join([tool, "run", script] + ["-w " + w for w in sorted(ws)] + rest)

    def pkg_parts(self, vals, check_paths=True):
        """(tool, script, [workspaces], [the words after the script]) of a package script run,
        read as pkg_canon describes; None when it isn't one."""
        if not vals or cmd_name(vals[0]) not in PKG_MANAGERS or "/" in vals[0] or "\\" in vals[0]:
            return None
        tool = vals[0]
        loc = PKG_LOCATION[tool]
        sub, script, ws, rest = None, None, [], []
        i = 1
        while i < len(vals):
            v = vals[i]
            if v == "--":
                rest.extend(vals[i:])
                break
            flag, eq = v.split("=", 1)[0], "=" in v
            if flag in loc:
                if eq:
                    path = v.split("=", 1)[1]
                    i += 1
                elif i + 1 < len(vals):
                    path = vals[i + 1]
                    i += 2
                else:
                    return None
                if check_paths and not self.inside(path):
                    return None
                continue
            if tool == "npm" and flag in ("-w", "--workspace"):
                if eq:
                    ws.append(v.split("=", 1)[1])
                    i += 1
                elif i + 1 < len(vals) and not vals[i + 1].startswith("-"):
                    ws.append(vals[i + 1])
                    i += 2
                else:
                    return None
                continue
            if sub is None:
                if v.startswith("-"):
                    return None          # another global option before the verb: not ours to judge
                if v in PKG_NEVER:
                    return None
                if v in PKG_RUN:
                    sub = "run"
                elif v in PKG_SHORT:
                    sub, script = "run", "test"
                else:
                    sub, script = "run", v
                    if tool == "npm":    # npm runs only its own verbs; `npm generate` isn't a script
                        return None
                i += 1
                continue
            if script is None:
                if v.startswith("-"):
                    return None
                script = v
                i += 1
                continue
            rest.append(v)
            i += 1
        if sub is None or not script:
            return None
        return tool, script, ws, rest

    def exact_seg(self, words):
        """1.6.1: a profile command allowed only as written (smoke, the dev server, the local
        migration). As written, or — a package script — spelled another way with nothing
        added but `-w/--workspace <name>`: `npm run db:migrate:local -w @p/api` is the
        profile's `npm run db:migrate:local` run for one workspace (audit: refused in
        background runs), `… -- --remote` is another command."""
        if not self.exact or any(w.dynamic or w.glob for w in words):
            return False
        if norm_cmd(" ".join(w.raw for w in words)) in self.exact:
            return True
        if any(not w.value or w.value.split() != [w.value] for w in words):
            return False
        mine = self.pkg_parts(norm_cmd(" ".join(w.value for w in words)).split())
        if mine is None:
            return False
        for e in self.exact:
            theirs = self.pkg_parts(e.split(), check_paths=False)
            if theirs and mine[0] == theirs[0] and mine[1] == theirs[1] and mine[3] == theirs[3] \
                    and set(theirs[2]) <= set(mine[2]) and all(NPM_WS_RE.match(w) for w in mine[2]):
                return True
        return False

    def pkg_seg(self, words):
        if not self.pkg_profile or any(w.dynamic or w.glob for w in words):
            return False
        c = self.pkg_canon([w.value for w in words])
        if not c:
            return False
        for p in self.pkg_profile:
            if c == p or (c.startswith(p + " ")
                          and self.appended_ok([Word(v, v) for v in c[len(p):].split()], True, "--" in p.split())):
                return True
        return False

    # ── the verdict ──
    def judge(self, cmd):
        """A reason string when `cmd` is safe to run without asking, else None."""
        n = norm_cmd(cmd)
        for p in self.profile:
            if n == p or n == norm_cmd(p + QUIET_SUFFIX):
                return self._settings_ok(cmd) and "a command of the project's profile"
        try:
            segs, plain = parse_plain(cmd)
            if not plain or not any(s.words for s in segs):
                return None
            self.scripts, self.dirs = [], []
            self.cwd, self.cwd_known = self.ctx.cwd0, True
            self.segs(segs)
        except (ParseError, NotSafe):
            return None
        except Exception:
            return None
        if not all(self._settings_ok(s) for s in self.scripts):
            return None
        return self._settings_ok(cmd) and "read-only, a profile command, a pipeline script or a write under the temporary directory"

    def covered(self, cmd, granted):
        """Whether every simple command of `cmd` is either one `granted(text)` accepts (a grant
        of the run, COHORTE_ALLOWED) or one that is safe on its own, judged where the chain
        stands (`cd src && git add -A`). A granted command is taken as the grant takes it, its
        words only, but what its `$(…)` run is judged; any other part is judged whole,
        redirections included. Never an allow by itself: the caller only stops refusing the call."""
        try:
            segs, plain = parse_plain(cmd)
        except ParseError:
            return False
        if not plain:
            return False
        self.scripts, self.dirs = [], []
        self.cwd, self.cwd_known = self.ctx.cwd0, True
        n = 0
        for seg in segs:
            try:
                if seg.words:
                    n += 1
                    if granted(" ".join(w.raw for w in seg.words)):
                        self.substs(seg)
                        if not plain_builtin(seg.words[0].value, seg.words[1:]):
                            return False
                        continue
                self.seg(seg)
            except (ParseError, NotSafe):
                return False
        return n > 0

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
        self.substs(seg)
        words = list(seg.words)
        here = self.cwd_known
        if words and here and self.e2e_seg(words):
            self.gate_patterns(words)
            self.redirs(seg)
            return
        words = (self.declared_front(words) if here else None) or words
        while words and ASSIGN_RE.match(words[0].raw):
            if not HARMLESS_VAR_RE.match(words[0].raw):
                raise NotSafe()
            words.pop(0)
        if not words:
            if seg.redirs:
                raise NotSafe()
            return
        self.gate_patterns(words)
        self.redirs(seg)
        # (a profile command is the project's: it is one only where the chain still stands in it)
        if here and (self.profile_seg(words) or self.pkg_seg(words)):
            return
        if here and self.exact_seg(words):
            return
        head = words[0]
        if head.dynamic or head.glob or head.value in RESERVED_SKIP or head.value in RESERVED_HEADER:
            raise NotSafe()
        if here and self.core_script(words):
            return
        name = head.value
        if name in ("cd", "pushd", "popd"):
            return self.chdir(name, words[1:])
        if name in C_SHELLS and len(words) > 1 and words[1].value == "-c":
            return self.shell_c(words[1:])
        if "/" in name or "\\" in name:
            # COH-51: `/usr/bin/grep` is grep — a read-only command by its system path only
            d, b = os.path.dirname(name), os.path.basename(name)
            if os.name == "nt" or d not in SYS_BIN or b not in READ_ONLY:
                raise NotSafe()
            name = b
        args = words[1:]
        if not plain_builtin(name, args):
            raise NotSafe()
        if name in STRICT_ARGS and name not in TMP_WRITERS:
            after_dd = False
            for w in args:
                # COH-51: a glob after `--` is a git pathspec (`git grep x -- 'src/*.ts'`, or the
                # shell's expansion of it), never an option
                # What a glob expands to keeps the text written before its first pattern character:
                # when that text is not empty and does not start with `-`, no expansion can be an
                # option (`git ls-files apps/api/wrangler*`, `gh … --jq .files[].path`).
                if w.dynamic or (w.glob and not (name == "git" and after_dd)
                                 and not (name == "curl" and w.value.startswith("http"))
                                 and not (name not in GLOB_NEVER and glob_keeps_head(w.value))):
                    raise NotSafe()
                if w.value == "--" and not w.dynamic:
                    after_dd = True
        if name == "git" and self.git_delete(args):
            return
        if name in TMP_WRITERS:
            return self.tmp_writer(name, args)
        if name == "cp":
            return self.spill_copy(args)
        if name == "mv":
            return self.rename(args)
        if name == "gh":
            return self.gh(args)
        if name == "cohorte":
            return self.cohorte(args)
        if name == "rustup":
            return self.rustup(args)
        if name == "npx" or name in CHECK_TOOLS:
            if not here:
                raise NotSafe()          # another folder's configuration would be the one loaded
        if name == "npx":
            return self.npx(args)
        if name == "curl":
            return self.curl(args)
        if name == "sqlite3":
            return self.sqlite(args)
        if name == "find":
            args = self.find_exec(args)
        if name in CHECK_TOOLS:
            return self.check_tool(name, args)
        if name not in READ_ONLY:
            raise NotSafe()
        harmless = "f" if name == "date" and self.date_only_prints(args) else ""
        for w in args:
            if self.bad_flag(name, w.value, harmless):
                raise NotSafe()
        if name == "env" and args:
            raise NotSafe()
        if name == "uniq" and len([w for w in args if not w.value.startswith("-")]) > 1:
            raise NotSafe()
        if name == "sed":
            self.sed(args)
        if name == "git":
            self.git(args)

    def bad_flag(self, name, v, harmless=""):
        """Is `v` an option that makes the read-only `name` write or run something — as the
        command reads it: a long option shortened to any prefix (`sort --outp=f`, `git grep
        --open-files-in-p=sh`), a short one inside a cluster or with its value attached
        (`sort -uo f`, `git grep -O'cmd'`). `harmless`: short options that are not bad in this
        call, and take a value (`date -j -f <format>`)."""
        bad = BAD_FLAGS.get(name, ())
        if not bad or not v.startswith("-") or v in ("-", "--"):
            return False
        flag = v.split("=", 1)[0]
        if flag in bad and not (len(flag) == 2 and flag[1] in harmless):
            return True
        if name == "find":
            return v.startswith("-fprint")
        if v.startswith("--"):
            return len(flag) > 2 and flag not in LONG_EXACT.get(name, ()) \
                and any(b.startswith(flag) for b in bad if b.startswith("--"))
        letters, valued = BAD_SHORT.get(name, ("", ""))
        for c in v[1:]:
            if c in harmless:
                return False             # (its value is the rest of the word, or the next one)
            if c in letters:
                return True
            if c in valued or not c.isalpha():
                return False             # the rest of the word is that option's value
        return False

    @staticmethod
    def date_only_prints(args):
        """BSD `date -j`: the date is not set, and `-f <format>` then reads the date given on
        the command line (`date -jf "%Y-%m-%d" 2026-01-01 +%s`). GNU date has no `-j` and stops
        there. Only when `-j` comes first, in its own cluster or just before the `f`."""
        for w in args:
            v = w.value
            if not v.startswith("-") or v.startswith("--") or len(v) < 2:
                return False
            for c in v[1:]:
                if c == "j":
                    return True
                if c not in "nRu":       # (flags that take no value and set nothing)
                    return False
        return False

    def substs(self, seg):
        """What the expansions of the command run is judged like the call."""
        for w in seg.words + [r.target for r in seg.redirs] + seg.heredocs:
            for sub in w.substs:
                self.apart(sub)

    def apart(self, segs):
        """A substitution runs in its own shell: what it does to the directory stays there."""
        keep = (self.cwd, self.cwd_known)
        try:
            self.segs(segs)
        finally:
            self.cwd, self.cwd_known = keep

    def chdir(self, name, args):
        """`cd <a folder of the project or of one of its worktrees>` moves the chain there:
        what follows is judged from that folder, and so does `pushd`, which `popd` undoes. Any
        other one (home, `-`, another tree, a path computed at run time) loses it: from there on only reads and
        writes to an absolute temporary path are allowed without asking."""
        vals = [w for w in args if not (w.value in ("-L", "-P", "-e", "-@", "--") and not w.dynamic)]
        target = None
        if name == "popd":
            if not args and self.dirs:
                self.cwd, self.cwd_known = self.dirs.pop()
            else:
                self.cwd_known = False
            return
        if name == "pushd":
            self.dirs.append((self.cwd, self.cwd_known))
        if len(vals) == 1 and vals[0].dynamic and self.cwd_known:
            target = self.known_dir(vals[0])
        elif len(vals) == 1 and not vals[0].dynamic and not vals[0].glob \
                and re.match(r"(?:~(?:/|\Z)|[^-+=~])", vals[0].value):
            # (`cd -`, zsh's `cd +1`, `cd ~2`, `cd ~name`: a folder of the stack, or of someone)
            p = expand_home(vals[0].value)
            if re.match(r"[A-Za-z]:", p) and not os.path.isabs(p):
                p = None                 # (`D:\\x`, away from Windows)
            elif not (os.path.isabs(p) or p.startswith("/")):
                p = os.path.join(self.cwd, p) if self.cwd_known and self.cwd else None
            if p:
                p = os.path.normpath(p)
                if self.inside(p):
                    target = p
        if target is None:
            self.cwd_known = False
        else:
            self.cwd, self.cwd_known = target, True

    def known_dir(self, w):
        """Where `cd "$PWD"`, `cd "$CLAUDE_PROJECT_DIR"` and `cd "$(git rev-parse
        --show-toplevel)"` go, when that is a folder of the project: the chain's own directory,
        the project the session was started in, the top of the checkout the chain stands in —
        or a folder under one of them, named in plain letters (`"$CLAUDE_PROJECT_DIR/apps/api"`).
        In double quotes: unquoted, an empty or a split value is another command (only the
        toplevel git prints may go unquoted, when no character of it is the shell's to read).
        None for any other run-time word.

        `"$CLAUDE_PROJECT_DIR"` may be unset in the call's shell: `cd ""` then stays where the
        chain stands, so it is followed only when the chain stands inside the project (a
        profile command runs in either) — and `cd "/apps/api"` must then lead nowhere."""
        raw = w.raw
        m = KNOWN_DIR_RE.match(raw)
        bare = None if m else GIT_TOP_BARE_RE.match(raw)
        if not (m or bare):
            return None
        var, sub = (m.group(1), m.group(2) or "") if m else (bare.group(1), "")
        parts = [x for x in sub.split("/") if x]
        if any(x in (".", "..") for x in parts):
            return None
        target = None
        if var in ("$PWD", "${PWD}"):
            target = self.cwd
        elif var in ("$CLAUDE_PROJECT_DIR", "${CLAUDE_PROJECT_DIR}"):
            env = os.environ.get("CLAUDE_PROJECT_DIR") or ""
            if env and os.path.isabs(env) \
                    and os.path.isdir(env) and self.inside(self.cwd) \
                    and not (parts and os.path.lexists(os.sep + parts[0])):
                target = os.path.normpath(env)
        else:
            top = git_top_and_common(self.cwd)[0] if self.cwd else None
            if top and os.path.isdir(top) and (m or SHELL_PLAIN_RE.match(top)):
                target = os.path.normpath(top)
        if target and parts:
            target = os.path.normpath(os.path.join(target, *parts))
            if not os.path.isdir(target):
                return None
        if target is None or not self.inside(target):
            return None
        return target

    def appended_ok(self, words, script=False, passed=False):
        """The words written after a profile command (`npm test -- src/a.test.ts`, `npx eslint .
        --max-warnings 0`): none may send the command to another folder or hand it another file
        to run (RETARGET_OPTS), none may name a file the gate depends on, and every path among
        them — a word or the value of `--opt=value` — stays inside the project or the
        temporary directory. A word computed at run time is accepted as before.

        `script`: the command is a package script run (`npm test`, `pnpm run lint`). After a
        literal `--` (`passed`: the profile command already holds one) its words are no longer the package manager's: they go to the tool the
        script runs, where `-f json` is eslint's formatter and `--dir apps/api` vitest's
        folder. Their names are then not judged, their paths still are.

        A word that starts with `/` is a path only when something is there: `/api returns
        200` (a test's name), `/auth/` (a pattern), `/dist/` name no file when the root has no
        such entry — nothing can be read, run or written under it."""
        for w in words:
            if w.dynamic:
                continue
            v = w.value
            if script and v == "--":
                passed = True
                continue
            flag = v.split("=", 1)[0]
            if flag in RETARGET_OPTS and not passed:
                return False
            if re.match(r"^-[Cf].*[/\\.~]", v):
                return False             # `-C/elsewhere`, `-f../x.mk`: the value attached
            for cand in ([v.split("=", 1)[1]] if v.startswith("-") and "=" in v else
                         [] if v.startswith("-") else [v, v.split("=", 1)[1]] if "=" in v else [v]):
                if not cand:
                    continue
                p = self._abs(cand)
                if p and (self.ctx.is_protected(p) or self.ctx.in_core(p)):
                    return False
                rel = expand_home(cand)
                if not (w.glob or "/" in cand or "\\" in cand or cand[0] in ".~" or os.path.isabs(rel)):
                    continue             # a name, a number, a pattern: not a path
                if cand in (".", "./"):
                    continue
                if self.names_nothing(cand):
                    continue
                if not (self.inside(cand) or self.is_tmp(Word(cand, cand))):
                    return False
        return True

    @staticmethod
    def names_nothing(v):
        """A word that starts with `/` and whose first component is not an entry of the root
        folder: no file, no folder, and none can be made there without being root. POSIX only
        (on Windows `/x` is a folder of the current drive, which anyone may create)."""
        if os.name == "nt" or not v.startswith("/") or v.startswith("//"):
            return False
        first = v[1:].split("/", 1)[0]
        if not first or first in (".", ".."):
            return False
        return not os.path.lexists("/" + first)

    def find_exec(self, args):
        """1.6.1: the arguments without their `-exec <read-only command> … {} ;|+`; NotSafe on
        any other command. Without `-exec`: the arguments unchanged."""
        out, i = [], 0
        while i < len(args):
            if args[i].value != "-exec":
                out.append(args[i])
                i += 1
                continue
            j = i + 1
            while j < len(args) and args[j].value not in (";", "+"):
                j += 1
            run = args[i + 1:j]
            if j >= len(args) or not run or run[0].value not in FIND_EXEC:
                raise NotSafe()
            i = j + 1
        return out

    def curl(self, args):
        """1.6.1: a GET or HEAD to this machine, printed or thrown away."""
        urls, i = 0, 0
        while i < len(args):
            v = args[i].value
            if v in CURL_FLAGS or CURL_SHORT_RE.match(v):
                i += 1
                continue
            nxt = args[i + 1].value if i + 1 < len(args) else ""
            if v in CURL_NUM and re.match(r"^\d+(\.\d+)?$", nxt):
                i += 2
                continue
            if v in ("-X", "--request") and nxt in ("GET", "HEAD"):
                i += 2
                continue
            if v in ("-o", "--output") and nxt == "/dev/null":
                i += 2
                continue
            # a format that only prints: `%output{…}` writes a file, `@file` reads the format from one
            if v in ("-w", "--write-out") and nxt and not nxt.startswith("@") \
                    and "output{" not in nxt:
                i += 2
                continue
            if not LOCAL_URL_RE.match(v):
                raise NotSafe()
            urls += 1
            i += 1
        if not urls:
            raise NotSafe()

    def sqlite(self, args):
        """1.6.1: `sqlite3 -readonly <file of the project> '<query>'|'.tables'|'.schema t'`.
        Without `-readonly` (audit: `sqlite3 db.sqlite ".tables"` was refused in background
        runs): the file must exist — sqlite3 would create it — and only a select / with /
        explain / values query or a listing dot-command may follow, no pragma."""
        if any(w.glob for w in args):
            raise NotSafe()              # a pattern may name several files: the second would be read as SQL
        vals = [w.value for w in args]
        flags = [v for v in vals if v.startswith("-")]
        rest = [v for v in vals if not v.startswith("-")]
        if any(f not in SQLITE_FLAGS for f in flags):
            raise NotSafe()
        readonly = "-readonly" in flags
        # a file by its path (never a `file:` URI, which carries its own open mode), then what to ask
        if len(rest) < 2 or ":" in rest[0] or not self.inside(rest[0]):
            raise NotSafe()
        if not readonly and not os.path.isfile(self._abs(rest[0]) or ""):
            raise NotSafe()
        for q in rest[1:]:
            if q.startswith("."):
                if not SQLITE_DOT_RE.match(q):
                    raise NotSafe()
                continue
            if SQLITE_BAD_RE.search(q):
                raise NotSafe()
            for part in q.split(";"):
                if part.strip() and not (SQLITE_QUERY_RE if readonly else SQLITE_READ_RE).match(part):
                    raise NotSafe()

    def git(self, args):
        args = self.git_globals(args)
        if not args or args[0].value not in GIT_READ:
            raise NotSafe()
        sub = args[0].value
        if sub == "branch":
            for w in args[1:]:
                if w.value.split("=", 1)[0] not in GIT_BRANCH_OK:
                    raise NotSafe()
        if sub == "symbolic-ref":
            # `git symbolic-ref [-q] [--short] <name>` reads; a second name, -d and -m write
            opts = [w.value for w in args[1:] if w.value.startswith("-")]
            if len(args) - 1 - len(opts) > 1 or any(o not in GIT_SYMREF_OK for o in opts):
                raise NotSafe()
        if sub in GIT_READ_SUB and (len(args) < 2 or args[1].value not in GIT_READ_SUB[sub]):
            raise NotSafe()

    def sed(self, args):
        """COH-51: `sed -n '1,40p' f`, `sed -n '/^## /p' f` — printing only."""
        scripts = []                    # every expression is checked, not the last one
        i = 0
        rest = []
        while i < len(args):
            v = args[i].value
            if v in ("-e", "--expression") or re.match(r"^-[nErsuz]*e$", v):
                if i + 1 >= len(args):
                    raise NotSafe()
                scripts.append(args[i + 1].value)
                i += 2
                continue
            if v.startswith("--") and "=" in v and len(v.split("=", 1)[0]) > 2 \
                    and "--expression".startswith(v.split("=", 1)[0]):
                scripts.append(v.split("=", 1)[1])
            elif v.startswith("-") and v != "-":
                if v not in SED_OK_FLAGS and not (re.match(r"^-[nErsuz]+$", v)):
                    raise NotSafe()
            else:
                rest.append(v)
            i += 1
        if not scripts:
            if not rest:
                raise NotSafe()
            scripts.append(rest.pop(0))
        for script in scripts:
            for part in re.split(r"[;\n]", script):
                if part.strip() and not SED_CMD_RE.match(part):
                    raise NotSafe()

    def gate_patterns(self, words):
        """A word any gate-config pattern names keeps the command out of the allow — wherever
        it stands, since a later word may be what runs (`npx psql`, a profile command behind a
        wrapper). Not behind a command that only reads what it is given: `grep -rn psql .`,
        `ls psql`, `echo psql` name the word, they run nothing (the Analyzer reads them the
        same way, analyze.py ARGS_ARE_DATA) — there only the command itself is compared."""
        vals = [w.value.lower() for w in words]
        names = [cmd_name(v) for v in vals]
        reads = not words[0].dynamic and not words[0].glob and names[0] in DATA_HEADS
        for pat in self.gate_pats:
            k = len(pat)
            for i in range(0, 1 if reads else len(vals) - k + 1):
                if i + k > len(vals):
                    break
                if all(vals[i + j] == pat[j] or names[i + j] == pat[j] for j in range(k)):
                    raise NotSafe()

    def redirs(self, seg):
        for r in seg.redirs:
            if r.op in ("<", "<<", "<<-", "<<<"):
                continue
            if r.op in (">&", "<&") and DUP_RE.match(r.target.value) and not r.target.dynamic:
                continue
            if r.op in WRITE_OPS or r.op in (">&", "<&"):
                # COH-51: or into the project's report buffer (specs/reports/, gitignored): a
                # pipeline script's diff kept as evidence (`feature-diff.cjs … > specs/reports/x.diff`)
                if not self.is_tmp(r.target) and not self.reports_target(r.target):
                    raise NotSafe()
                continue
            raise NotSafe()

    def is_tmp(self, w):
        if w.dynamic:
            w = self.tmpdir_word(w)
            if w is None:
                return False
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

    def tmpdir_word(self, w):
        """`$TMPDIR/x`, `"${TMPDIR}/x"`: the word with the variable replaced by its value in
        the hook's environment — then judged like any path written out (the temporary
        directory itself included: `rm -rf $TMPDIR/` is `rm -rf` of that folder). None for
        any other run-time word."""
        tmp = os.environ.get("TMPDIR")
        if not tmp or not os.path.isabs(tmp) or not TMPDIR_RAW_RE.match(w.raw) or ".." in w.raw:
            return None
        text = TMPDIR_VAR_RE.sub(lambda m: tmp, w.raw.strip("'\""))
        return Word(text, text)

    def is_tmp_root(self, v):
        p = os.path.normpath(expand_home(v))
        return any(self.ctx.same(p, t) for t in self.tmps)

    def reports_target(self, w, glob_ok=False):
        """COH-51: a static path under a project checkout's specs/reports/ (never the folder itself)."""
        if w.dynamic or (w.glob and not glob_ok):
            return False
        return self.in_reports(w.value)

    def tmp_writer(self, name, args):
        paths = [w for w in args if not (w.value.startswith("-") and not w.dynamic)]
        if name != "tee" and not paths:
            raise NotSafe()
        recursive = name == "rm" and any(RM_RECURSIVE.match(w.value) for w in args
                                         if not w.dynamic and w.value.startswith("-"))
        for w in paths:
            if w.glob and not w.dynamic and not recursive and self.reports_target(w, glob_ok=True):
                continue                      # `rm -f specs/reports/<id>.verify/*`: the glob stays in the buffer
            if w.dynamic:
                w = self.tmpdir_word(w)
                if w is None:
                    raise NotSafe()
            if w.glob:
                raise NotSafe()
            if not self.is_tmp(w) and not (not recursive and self.reports_target(w)):
                raise NotSafe()
            if name in ("rm", "rmdir") and self.is_tmp_root(w.value):
                raise NotSafe()

    def rename(self, args):
        """`mv <file> <new name>` inside the run's own checkout (audit: renumbering a migration
        was refused in background runs): two paths written out, the first an existing file,
        nothing at the second, both in folders that are really inside the checkout, neither a
        file the gate depends on nor under `.git/` or `.claude/`. No option: nothing is
        overwritten, nothing leaves the checkout. Never for a surface agent (COH-34: its Bash
        writes are refused before this is asked)."""
        if self.ctx.owner is not None or not self.cwd_known or self.ctx.mode == "plan":
            raise NotSafe()              # (plan mode writes nothing: the prompt decides)
        if args and args[0].value == "--" and not args[0].dynamic:
            args = args[1:]
        if len(args) != 2 or any(w.dynamic or w.glob or w.value.startswith("-") or not w.value
                                 or w.value[-1] in "/\\" for w in args):
            raise NotSafe()
        top = self.ctx.top0
        if not top:
            raise NotSafe()
        paths = []
        for w in args:
            p = self._abs(w.value)
            if not p or ".." in w.value.replace("\\", "/").split("/"):
                raise NotSafe()
            folder = os.path.dirname(p)
            if not os.path.isdir(folder) or not self._under(p, top) \
                    or not self.ctx.under(os.path.realpath(folder), os.path.realpath(top)):
                raise NotSafe()
            rel = os.path.relpath(os.path.join(os.path.realpath(folder), os.path.basename(p)),
                                  os.path.realpath(top))
            if any(part.casefold() in (".git", ".claude") for part in rel.replace("\\", "/").split("/")):
                raise NotSafe()
            if self.ctx.is_protected(p) or self.ctx.in_core(p):
                raise NotSafe()
            paths.append(p)
        src, dst = paths
        if not os.path.isfile(src) or os.path.islink(src) or os.path.lexists(dst):
            raise NotSafe()

    def git_delete(self, args):
        """`git rm [-f] [-q] [--] <file>…` in a background run: files of the ticket, deleted in its own
        worktree. Refused, it left dead files in the product and a step for a person at each one. True only
        when each word is written out and names a regular file that the last commit holds (so `git checkout
        HEAD -- <file>` brings it back), inside a linked worktree that is on a branch of its own. Never the
        main checkout, a folder, a spec, a CI workflow, nor a file the gate depends on. A surface agent
        reports it: the lead, who sees the whole diff, deletes (COH-34: its Bash writes are refused before
        this is asked)."""
        if not args or args[0].value != "rm" or args[0].dynamic:
            return False
        ctx = self.ctx
        if os.environ.get("COHORTE_DETACHED") != "1" or ctx.owner is not None or not self.cwd_known \
                or ctx.mode == "plan" or not ctx.top0 or not os.path.isfile(os.path.join(ctx.top0, ".git")):
            return False
        words = args[1:]
        while words and words[0].value in ("-f", "--force", "-q", "--quiet", "-fq", "-qf", "--"):
            last = words.pop(0).value == "--"
            if last:
                break
        if not 0 < len(words) <= 20 or any(
                w.dynamic or w.glob or not w.value or w.value[0] in "-:" or re.search(r"[*?\[\\]", w.value)
                or ".." in w.value.split("/") for w in words):
            return False
        top = os.path.realpath(ctx.top0)
        said = run_git(["symbolic-ref", "-q", "--short", "HEAD"], top)
        branch = said[1].strip() if said and said[0] == 0 else ""
        if not branch or ctx.is_default(branch):
            return False
        for w in words:
            p = self._abs(w.value)
            if not p or not os.path.isfile(p) or os.path.islink(p) or not self._under(p, ctx.top0) \
                    or not ctx.under(os.path.realpath(os.path.dirname(p)), top):
                return False
            rel = os.path.relpath(os.path.realpath(p), top).replace("\\", "/")
            if rel.split("/")[0].casefold() in (".git", ".claude", ".github", ".gitlab-ci.yml", ".circleci", "specs") \
                    or any(part.casefold() in (".git", ".claude") for part in rel.split("/")) \
                    or ctx.is_protected(p, delete=True) or ctx.is_protected(p) or ctx.in_core(p):
                return False
            held = run_git(["cat-file", "-t", "HEAD:" + rel], top)
            if not held or held[0] != 0 or held[1].strip() != "blob":
                return False
        return True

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
            if not self.cwd or not self.cwd_known:
                return None              # (after a `cd` elsewhere a relative path names nothing known)
            p = os.path.join(self.cwd, p)
        return os.path.normpath(p)

    def _under(self, p, root):
        # by identity (context.py): another letter case, a short name or a link is the same folder
        return self.ctx.under(p, root, strict=True)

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
            if text == p:
                return True
            if text.startswith(p + " ") and self.appended_ok(words[len(p.split()):], *self.is_script(p)):
                return True
        return False

    def declared_front(self, words):
        """The words of a cohorte script's call without the variables in front of it, when the
        profile's verify.e2e_env declares each one with its value, or it is a harmless one
        (indirect.py front_vars)."""
        i = 1 if words and words[0].value == "env" and not words[0].dynamic else 0
        given = []
        while i < len(words) and ASSIGN_RE.match(words[i].raw):
            if words[i].dynamic or words[i].glob:
                return None
            given.append(words[i].value)
            i += 1
        rest = words[i:]
        if not given or not rest or not self.core_script(rest):
            return None
        ident = ""
        for k, w in enumerate(rest[:2]):
            if cmd_name(w.value).startswith("verify-run.") and len(rest) > k + 2 and not rest[k + 2].dynamic:
                ident = rest[k + 2].value
        return rest if all(harmless_assign(g) or self.ctx.approvals().env_declared(g, ident) for g in given) else None

    def core_script(self, words):
        # `node <script>.cjs`, or its `.sh` wrapper of one version, alone or behind sh/bash: nothing
        # between the two (`node -r x …` loads code of the caller's choosing), and nothing else in
        # front (`NODE_OPTIONS=…` is no safe assignment)
        i, ext = 0, ".sh"
        if words[0].value in ("bash", "sh", "node") and len(words) > 1:
            if words[1].value.startswith("-"):
                return False
            i, ext = 1, ".cjs" if words[0].value == "node" else ".sh"
        w = words[i]
        # (its name to the letter: on a disk that reads `ﬂ` as `fl`, nothing else says what `preﬂight.cjs` is)
        if w.dynamic or w.glob or not w.value.endswith(ext) or \
                not Indirection.COHORTE_SCRIPT_RE.match(re.split(r"[/\\]", w.value)[-1]):
            return False
        p = expand_home(w.value)
        if not os.path.isabs(p) or ".." in p.replace("\\", "/").split("/"):
            return False
        # COH-51: by its path or its real path — `~/.claude-perso/cohorte` is often a symlink to
        # `~/.claude/cohorte`, and the hook may run without CLAUDE_CONFIG_DIR in its environment
        ds = {os.path.normcase(os.path.normpath(os.path.dirname(p)))}
        if os.name != "nt":
            ds.add(os.path.normcase(os.path.realpath(os.path.dirname(p))))
        for core in self.ctx.core_dirs:
            if not core.endswith(os.sep + "cohorte"):
                continue
            sd = os.path.join(core, "pipeline", "scripts")
            want = {os.path.normcase(sd)}
            if os.name != "nt":
                want.add(os.path.normcase(os.path.realpath(sd)))
            if ds & want:
                return True
        return False

    # ── COH-45 ──
    def git_globals(self, args):
        """Strip git's display-only global options; NotSafe on any other one."""
        i = 0
        while i < len(args) and args[i].value.startswith("-"):
            v = args[i].value
            if v in ("--no-pager", "-P", "--no-optional-locks", "--literal-pathspecs"):
                i += 1
                continue
            if v in ("-C", "-c", "--git-dir", "--work-tree") and i + 1 < len(args):
                if args[i + 1].glob:
                    raise NotSafe()      # several folders: the second would be the subcommand
                val, i = args[i + 1].value, i + 2
            elif v.startswith("--git-dir=") or v.startswith("--work-tree="):
                v, val = v.split("=", 1)
                i += 1
            else:
                raise NotSafe()
            if v == "-c":
                if not (GIT_COLOR_RE.match(val) or GIT_PAGER_RE.match(val)):
                    raise NotSafe()
            elif not self.inside(val):
                raise NotSafe()
        return args[i:]

    def inside(self, v):
        """`v` (relative to the cwd, or absolute) is inside a project root or one of its worktrees."""
        p = self._abs(v)
        if not p or ".." in v.replace("\\", "/").split("/"):
            return False
        cands = [p, os.path.realpath(p)]
        rel = expand_home(v)
        if self.cwd and not (os.path.isabs(rel) or rel.startswith("/")):
            # the cwd's real path: on Windows it may carry an 8.3 short name (RUNNER~1) the roots don't,
            # and a path that does not exist yet is not expanded by realpath
            cands.append(os.path.normpath(os.path.join(os.path.realpath(self.cwd), rel)))
        for c in cands:
            if any(self.ctx.under(c, r) for r in self.ctx.roots):
                return True
        d = p if os.path.isdir(p) else os.path.dirname(p)
        if not os.path.isdir(d):
            return False
        if d not in self._inside:
            from_git = git_top_and_common(d)
            self._inside[d] = bool(from_git[1]) and any(
                os.path.normcase(os.path.realpath(from_git[1])) == os.path.normcase(r)
                for r in self.ctx.roots)
        return self._inside[d]

    def gh(self, args):
        if not args:
            raise NotSafe()
        vals = [w.value for w in args]
        if vals in (["--version"], ["auth", "status"]):
            return
        if any(v.split("=", 1)[0] in GH_BAD for v in vals):
            raise NotSafe()
        if vals[0] == "api":
            # read the way gh reads it (`-iX DELETE`, `-if a=b`, `--method=PUT`): allowed only
            # when it is provably a GET of one endpoint — an explicit `-X GET` with fields is
            # a query, not a write
            api = gh_api(args[1:])
            if not api.reads or api.endpoint.value.strip("/") == "graphql":
                raise NotSafe()
            return
        if vals[:2] == ["pr", "edit"]:
            return self.pr_text_edit(args[2:])
        subs = GH_READ.get(vals[0])
        if not subs or len(vals) < 2 or vals[1] not in subs:
            raise NotSafe()

    @staticmethod
    def rustup(args):
        """`rustup` that only prints what is installed. Not with a toolchain named (`+nightly`,
        `--toolchain x`): an older rustup installs the one it does not have."""
        if any(w.dynamic or w.glob for w in args):
            raise NotSafe()
        vals = [w.value for w in args if w.value not in ("-v", "--verbose", "-q", "--quiet")]
        if vals in (["--version"], ["-V"]) or (len(vals) < 3 and " ".join(vals) in RUSTUP_READ):
            return
        if len(vals) == 3 and vals[2] == "--installed" and vals[1] == "list" and vals[0] in ("target", "component"):
            return
        if len(vals) == 2 and vals[0] == "which" and re.match(r"^[a-z][\w-]*$", vals[1]):
            return
        raise NotSafe()

    def pr_text_edit(self, args):
        """`gh pr edit [<number>|<this branch>] --title … --body … --body-file <file>` in a
        background run, from a feature branch: a ship stage corrects the title or the
        description of the pull request it has just opened (it was refused, and the stage could
        not finish). Only those three options, each with its value — `--base`, reviewers,
        labels, `--repo` and every other option change more than the text and are left as
        they were; so is the whole command in a session a person attends (Claude Code's own
        permission decides there, as before). The body file is one of the project or of the
        temporary directory. Never on the default branch, nor where the branch is unknown:
        without a number the pull request is the one of the branch checked out."""
        if os.environ.get("COHORTE_DETACHED") != "1" or not self.cwd_known or not self.cwd:
            raise NotSafe()
        branch = self.ctx.current_branch(self.cwd)
        if not branch or self.ctx.is_default(branch):
            raise NotSafe()
        seen, target, i = set(), [], 0
        while i < len(args):
            v = args[i].value
            flag, eq, val = v.partition("=")
            if v.startswith("-"):
                opt = PR_TEXT_OPTS.get(flag)
                if opt is None or (eq and not flag.startswith("--")):
                    raise NotSafe()
                if not eq:
                    i += 1
                    if i >= len(args):
                        raise NotSafe()
                    val = args[i].value
                if opt == "--body-file" and not (
                        val and val != "-" and (self.inside(val) or self.is_tmp(Word(val, val)))
                        and not self.ctx.is_protected(self._abs(val) or val)):
                    raise NotSafe()
                seen.add(opt)
            else:
                target.append(v)
            i += 1
        if not seen or len(target) > 1 or ("--body" in seen and "--body-file" in seen):
            raise NotSafe()
        if target and not (re.match(r"^[1-9][0-9]{0,8}$", target[0]) or target[0] == branch):
            raise NotSafe()

    def cohorte(self, args):
        vals = [w.value for w in args]
        if any(v.split("=", 1)[0] in COHORTE_BAD for v in vals):
            raise NotSafe()
        if not vals or vals[0] in ("--help", "-h", "help", "doctor", "version", "--version", "-v"):
            if len(vals) > 1 and any(v not in ("--json", "--help", "-h") for v in vals[1:]):
                raise NotSafe()
            return
        if vals[0] == "ticket" and len(vals) > 1 and vals[1] in ("show", "list", "log", "diff", "--help") \
                and "--follow" not in vals:
            return
        if vals[0] in ("autopilot", "run") and "--status" in vals:
            return
        if "--help" in vals or "-h" in vals:
            return
        raise NotSafe()

    def npx(self, args):
        i = 0
        while i < len(args) and (args[i].value in ("--no-install", "--no", "--offline", "--prefix")
                                 or args[i].value.startswith("--prefix=")):
            v = args[i].value
            if v == "--prefix" or v.startswith("--prefix="):
                # COH-51: `npx --prefix <worktree> eslint …` — the location inside the project
                path = v.split("=", 1)[1] if "=" in v else (args[i + 1].value if i + 1 < len(args) else None)
                if path is None or not self.inside(path):
                    raise NotSafe()
                i += 1 if "=" in v else 2
                continue
            i += 1
        if i >= len(args) or args[i].value not in CHECK_TOOLS:
            raise NotSafe()
        self.check_tool(args[i].value, args[i + 1:])

    def check_tool(self, name, args):
        """The check-only form of a tool the profile uses, on paths inside the project."""
        if name not in self.tools:
            raise NotSafe()
        opts = CHECK_TOOLS[name]
        vals = [w.value for w in args]
        if name == "vitest":
            if not vals or vals[0] != "run":
                raise NotSafe()
            vals = vals[1:]
        if name == "tsc" and "--noEmit" not in vals:
            raise NotSafe()
        writing = False
        if name in self.writers and ({"--write", "-w", "--fix"} & set(vals)):
            # 1.5.4: the profile's formatter in its writing form, on explicit paths inside the project
            writing = True
            opts = dict(opts, **{"--write": 0, "-w": 0, "--fix": 0})
        if name == "prettier" and not writing and not ({"--check", "-c", "--list-different", "-l"} & set(vals)):
            raise NotSafe()
        i = 0
        while i < len(vals):
            v = vals[i]
            if v.startswith("-"):
                flag, eq = v.split("=", 1)[0], "=" in v
                if flag not in opts:
                    raise NotSafe()
                if opts[flag]:
                    if eq:
                        val = v.split("=", 1)[1]
                    else:
                        i += 1
                        if i >= len(vals):
                            raise NotSafe()
                        val = vals[i]
                    if name == "vitest" and flag == "--project":
                        pass              # a project's name there, not a path
                    elif (flag in CHECK_PATH_OPTS or (flag == "-c" and name == "eslint")) \
                            and not self.inside(val):
                        raise NotSafe()
                    if flag in CHECK_NAME_OPTS and not NAME_RE.match(val):
                        raise NotSafe()
                    if flag == "--outputFile" and not (self.is_tmp(Word(val, val)) or self.in_reports(val)):
                        raise NotSafe()
                i += 1
                continue
            if not self.inside(v):
                raise NotSafe()
            i += 1

    def shell_c(self, args):
        """`bash -c '<literal script>'`: allowed when everything inside is."""
        if len(args) != 2 or args[1].dynamic or args[1].glob or args[1].substs:
            raise NotSafe()
        script = args[1].value
        self.scripts.append(script)
        inner, plain = parse_plain(script)
        if not plain or not any(s.words for s in inner):
            raise NotSafe()
        self.apart(inner)
