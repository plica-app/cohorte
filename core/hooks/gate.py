#!/usr/bin/env python3
# GENERATED from core/hooks/gate/*.py by scripts/build-gate.mjs — edit the modules, then run
# `node scripts/build-gate.mjs`. validate-core fails when this file and the modules disagree.
# Build order: runtime, shell, options, git, config, ownership, patterns, approve, context,
# findings, rules, protect, indirect, feeds, startup, preload, defaultbranch, scriptfile,
# shipgate, pslazy, psparse, pstables, psvalues, pseval, pscmdlets, powershell, pscalls,
# executors, hostapi, landings, analyze, safe, preflight, evaluate, main.
"""Cohorte PreToolUse gate for Claude Code (3.0 — Claude Code only).

Installed per project as `.claude/hooks/cohorte-gate.py`, beside `cohorte-gate.cjs`
(core/hooks/gate.cjs), which finds a Python and runs this file. The project's
`.claude/settings.json` registers it as a PreToolUse hook, without a shell:

    node ${CLAUDE_PROJECT_DIR}/.claude/hooks/cohorte-gate.cjs
        matchers: Bash|PowerShell|Monitor|Task|Agent and Write|Edit|MultiEdit|NotebookEdit

It reads the PreToolUse payload on stdin and either stays silent (allow, exit 0) or prints
one `hookSpecificOutput.permissionDecision` of "ask" or "deny" (exit 0). Stdlib only,
Python >= 3.9.

What it does, in order of authority:

1. Inert outside Cohorte projects. With no `.claude/pipeline.json` pointer and no
   `gate-config.json` in the project, every call is allowed silently: this file can be
   registered somewhere that is not a Cohorte repo without changing anything.
2. Built-in hard floor (any Cohorte project, even with no gate-config.json): a force push
   or a remote deletion whose destination is the default branch is denied. "Force" covers
   `-f`, `--force`, `--force-with-lease[=…]`, `--force-if-includes`, abbreviations
   (`--forc`), combined short flags (`-uf`), `--mirror`, `--delete`/`-d`, and `+`/`:`
   refspecs.
   The default branch moves only through a reviewed pull request (defaultbranch.py): a local
   move of it is denied — `git branch -f|-m|-M|-C|-d|-D <default>` or a creation naming it (a
   start point is not a move), `git update-ref`/`symbolic-ref refs/heads/<default>` (or `HEAD`
   while on it), `git checkout -b|-B`/`switch -c|-C`/`worktree add -b|-B <default>`, a push to the
   project's own repository (`git push . x:<default>`, a path, `file://` URL or remote that is
   one of its worktrees), `git fetch|pull <r> x:<default>` — and so is bringing other work into
   it while it is checked out (on disk where the command works — `cd`, `git -C`, `--git-dir`,
   `env -C`, `GIT_DIR=` are followed — or after `git checkout`/`switch <default>` anywhere in the
   call): `git merge`/`rebase`/`cherry-pick`/`reset <rev>` of a commit not already in its history
   (local or a remote's copy), `git pull <r> <other branch>`. Options are read from each
   subcommand's table (options.py): clusters, attached values, unique prefixes. A branch the
   gate can't know, or a name computed at run time that would be reset or written, is "unsure".
   `gh pr merge --admin` and a `gh api` write to branch protection, rulesets or the default
   branch's ref are denied; `gh pr merge`, a `gh api` merge and `glab mr merge|accept` get "ask".
   `git commit` on the default branch is left to `ask_on_default_branch`.
   Unwiring: `cohorte uninstall` (global or `--project`, by any path or package runner) and
   `<core>/lib/project.js unsync` are denied — they remove the hook, the pointer or the core.
3. Self-protection: a Bash command that writes, moves, truncates or deletes the files
   the gate depends on is denied (`.claude/gate-config.json`, `.claude/preflight.ok`,
   `.claude/settings.json`, `.claude/settings.local.json`, `.claude/hooks/cohorte-gate.py`
   and `cohorte-gate.cjs`, `.claude/ship.ok`, `~/.claude/settings*.json`). The same applies to
   deleting `.claude/pipeline.json` or a directory that contains any of them, and to
   `git checkout`/`git restore` of them (`git reset --hard`, and `.`/directory/glob/`:/`
   pathspecs, count only when git reports one of them differs from what is restored). A
   Write/Edit/MultiEdit/NotebookEdit call aimed at one of them gets "ask".
   The machine-wide install is never an agent's to write — every project runs it unprompted:
   `<config>/cohorte/` (the core: lib/, the allowlisted pipeline/scripts/, …),
   `<config>/cohorte-ui/` (the flow's runs, tickets, settings) and `<config>/commands/
   cohorte-*.md`, `agents/cohorte-*.md`, `workflows/cohorte-*.js`, for `<config>` =
   `$CLAUDE_CONFIG_DIR` and `~/.claude`, through a symlink too. An edit tool there is denied, and
   so is every Bash write form above plus touch/mkdir, archive extraction (`tar -C`, `unzip -d`,
   the current folder), a link to a file there (`ln`, `cp -l/-s`), a non-read-only git command
   in it (`git -C`, `--work-tree`, after `cd`) and `git clone/init/worktree add` into it; a
   path or inline code that may name it at run time gets "ask". So are verify-run.cjs's
   `--out`/`<id>` outputs and kanban-move.cjs's board there (the scripts refuse it too).
   `cohorte install`/`update`, run by the human, is how it changes.
   Inside a cohorte run (COHORTE_RUN_ID in the hook's environment, even empty): a state-changing
   `cohorte` verb, unsetting or overriding COHORTE_*, and pseudo-terminal helpers are denied
   (protect.py run_guard). Parsing cannot see into interpreters: nothing a person decides rests on it alone.
4. Project rules from `.claude/gate-config.json` (`deny` / `ask` / `ask_on_default_branch`).
   These are matched as tokens, not substrings (see "Matching").
4b. Ship gate (shipgate.py): `git push` of a branch — or `gh pr create` for it — whose last path
   segment is the id of a spec past `draft` (`specs/<id>.md`, not `merged`/`abandoned`) needs a
   `.claude/ship.ok` written by `<core>/pipeline/scripts/ship-check.cjs <id>` for that branch, whose
   digest equals the pushed commit's tree (`.claude` and `specs` left out); else "ask".
   `"ship_check": false` in gate-config.json turns it off.
5. Preflight phase gate: a Task/Agent dispatch of a listed subagent needs a fresh
   `.claude/preflight.ok` stamp whose content digest equals the dispatch checkout's.
6. Surface ownership: a subagent (payload `agent_id`) whose `agent_type` is a surface agent
   of `.claude/profile.json` is denied a Write/Edit/MultiEdit/NotebookEdit outside its
   `surfaces[].path` (+ its `owns_also`, + `ownership.shared_writable`) and any write to the
   contract (`contract.path`/`contract.index`). Its Bash writes get the same check, best
   effort, through the self-protection target analysis (redirections, cp/mv/rm, tee, sed -i,
   …). Any literal Bash write inside a checkout — even in its own tree — and an inline
   interpreter script that writes files (`python3 - <<EOF … open(p,'w')`, `node -e …
   writeFileSync`) are denied too: it writes with Write/Edit (COH-34). The project's own
   commands (`npm test`, `npm run generate`) are not literal writes. The lead, the fixed cohorte-* agents and unknown agent types are not restricted; no
   profile.json or `ownership.enforce: false` ⇒ inert. Only targets inside a project
   checkout are judged.

Matching. The command is lexed like a shell does it: quotes, escapes, `\\`-newline
continuations, comments, heredocs (bodies are data unless fed to a shell), `$(…)`,
backticks, `<(…)`, subshells, `case` clauses, `[[ … ]]`, redirections, and the separators
`; && || | |& &` and newline.
Each simple command loses its prefixes (`VAR=val`, `env`, `command`, `builtin`, `exec`,
`nice`, `time`, `nohup`, `timeout`, `sudo`, …). Its basename is compared folded (`GIT`,
`/usr/bin/git`, `\\git` and `"git"` are all `git`). A pattern is lexed the same way. It
matches when its command name is equal and its positional words come, in order, at the
start of the command's positional words. Each of its flags must be present in the command,
compared by meaning: `-rf` = `-r -f` = `-fr` = `--recursive --force`. For git, global options
(`-c`, `-C`, `--git-dir`, `--no-pager`, …) are skipped, git aliases are expanded, and long
options can be abbreviated. For `git push`, every force form listed above satisfies a `-f`
or `--force` pattern. Package runners are looked through: `npx`/`pnpm exec`/`yarn`/
`bunx`/`uv run`/`python -m`… `prisma migrate reset` matches `prisma migrate reset`.

A name is compared as a disk may compare it: letter case and Unicode form aside (`preﬂight.cjs` is
preflight.cjs on APFS), and cohorte's own scripts by which file they are, a link included. Only the
exact name of one is approved.

An expression assigns too: `$((HOME=1))`, `((PATH++))`, `${x:HOME=1}`, a subscript, `let`, `declare -i`,
`printf -v`, `${x:=…}`, a variable whose own text is an expression. A variable it assigns has a value the
gate does not know, and `~` is no longer the hook's home once HOME is one. None of this is approved: a call is
approved only when each expansion in it is one of a short list that gives a text and does nothing else in bash
and in zsh (shell.py parse_plain); any other leaves the call to Claude Code, and to a deny in a background run.

`$HOME`, `${HOME}`, `~` and `$CLAUDE_CONFIG_DIR` (also `${CLAUDE_CONFIG_DIR:-$HOME/.claude}`)
are the user's own environment: they are expanded from the hook's environment before
anything is judged — never as a bare command name, and not at all in a command that names the
variable other than as an expansion (even as `HO\\ME=`) or uses a builtin that assigns a
computed name (`export`, `declare`, `read`, `printf -v`, `eval`, `source`, `let`, …). A
quoted run-time word is matched by its static parts: `"$m:fresh"` may be `migration:fresh`,
`"$S/x.mjs"` can't be `ace`. An unquoted expansion field-splits, so it may be any words. A
quoted command name whose directory alone is computed (`"$S/smoke.sh"`) is judged by its
basename.

PowerShell. A `PowerShell` call, a `.ps1` script and `pwsh -c` are parsed as PowerShell 5.1 and 7 do (psparse.py),
what is static in them is worked out (pseval.py), and the plain commands they amount to are written for the lexer
above (powershell.py, pscmdlets.py): the rules that judge Bash judge them, and each finding names what was written.
What cannot be read is "unsure". A `PowerShell(…)` permissions rule approves such a call, a `Bash(…)` one does not.

A pattern that itself contains a separator (`curl | sh`) matches a run of consecutive
commands that each match their part, joined by the same separator.

Indirection (`sh -c`, `bash <<EOF`, `eval`, `$(…)`, `| sh`, `source` of a just-written
file, inline `python -c`/`node -e` code that spawns processes, xargs, find -exec, git
aliases) is followed when the inner text is static. When it can't be judged statically,
the call gets "ask", but only if there are rules to protect (deny/ask patterns, or the
floor when the hidden text mentions git). A deny pattern found in the raw hidden text is a
deny.

Branch awareness. `ask_on_default_branch` patterns fire when the branch is the default
branch or unknown. The branch is unknown on a detached HEAD, outside a repo, after a
`cd` that can't be resolved, and for the rest of a chain after `git checkout`/`switch`,
`pushd`/`popd`, a subshell, `git -C`, or `GIT_DIR`/`GIT_WORK_TREE`. A plain `cd <dir>`
chained with `&&` or `;` is followed (never through `|`). So is a branch creation with a
static name chained with `&&` (`git switch -c <name> && …`, `git checkout -b <name> && …`):
the rest of the chain is on `<name>`. For `git push`, the destination
also counts: `src:dst`, `HEAD`, the upstream/push target of a bare push, `--all`/`--mirror`.

Permission modes. In `bypassPermissions` and `dontAsk` nobody answers a prompt, so every
"ask" becomes a "deny" with the reason attached and what a human can do to allow it. `default`, `acceptEdits` and `plan` keep
"ask".

Fail closed. If the project is active and the payload is a Bash/PowerShell/Task/Agent call that
can't be evaluated (wrong types, internal error, unparseable JSON that still looks like a
tool call), the answer is "deny". A command the lexer can't parse (an unbalanced quote) is
not an internal error: it is denied if its raw text contains a deny pattern, and otherwise
gets "ask" when rules exist. When gate-config.json is invalid (unparseable or wrong types),
the floor and self-protection still deny, and every other Bash command and every dispatch
gets "ask" until the config is fixed.

Explicit mode, for scripts and humans (a Bash command unless `--shell` says otherwise):

    node cohorte-gate.cjs --check [--cwd DIR] [--unattended] [--shell bash|powershell] [--] <command…>
    node cohorte-gate.cjs --check-dispatch [--cwd DIR] [--unattended] [--] <subagent_type>

It prints `gate: allow` / `gate: ask — …` / `gate: deny — …` / `gate: defer — …` and exits
0 / 1 / 2 / 3. `--check` answers allow only for a command the gate approves: no rule denies or
asks, and it is a command of `.claude/profile.json` or covered by a permissions.allow rule (see
"Pipeline scripts"), or the gate is inert there. Defer (3) means no gate rule matched, so only
Claude Code's permission would decide: a script about to run the command unprompted must treat
it as an ask. Options are only read before the command (or before `--`).

Pipeline scripts. `preflight.cjs` and `verify-run.cjs` execute the commands they are handed, and
Claude Code approves the outer call through the allowlisted `<core>/pipeline/scripts/`. Each
handed command is judged like any command (deny/ask rules, floor, self-protection) and, when
nothing denies or asks, it may run unprompted only if it is exactly a command the project's
profile declares (`commands.*`, a surface's `*_cmd`, `verify.surfaces.<key>.smoke`, each also
with the ` 2>&1 | tail -40` fallback; ports may differ, for a worktree slot) or every simple
command in it matches a `Bash(…)` rule of permissions.allow in the Claude Code settings
(`${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json`, the project's `.claude/settings.json` and
`.claude/settings.local.json`); a matching permissions.deny / ask rule denies / asks. Anything
else gets "ask" for the outer call, naming the inner command. A handed command built at run time
always gets "ask".

Scripts the agent may have written (scriptfile.py). Running a file — `sh`/`bash`/`zsh`/`source`
<file>, `./x` or any path as the command name, `node`/`python`/`perl`/`ruby`/`bun`/`deno run`/
`tsx` <file>, also through a package runner — reads it first when it is not reviewed code: in a
checkout, untracked or different from the merge-base of HEAD and the default branch (committed on
the feature branch counts); outside any checkout, modified in the last 12 hours. A shell script is
judged like a command; other languages like inline code (string literals of code that starts
processes are judged as commands, and such code naming git/gh/cohorte or a gated command gets
"ask"). A script that hands its commands to cohorte's isolation library (scripts/new-feature.cjs,
remove-feature.cjs) counts as such code and always gets "ask" until it is reviewed. Reviewed scripts, git-ignored dependency folders (node_modules/, .venv/, …), system
folders and the machine-wide install are not read.

This is a strong guard against agent mistakes on the common forms, not a sandbox. Reviewed
scripts, `npm run`/`make` targets, a program found on PATH, code that builds its commands at run
time and an ignored build output run by an interpreter (`node dist/x.js`) are not inspected.
Branch protection on the remote is the real boundary.
"""

import _thread
import base64
import fnmatch
import json
import os
import posixpath
import re
import shlex
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata


# ══ core/hooks/gate/runtime.py ═══════════════════════════════════════════════
# ── time budget ──────────────────────────────────────────────────────────────
# The hook is registered with onFailure "block": a timeout blocks the tool call. Every git
# call draws on one global budget, and an exhausted budget answers "ask", never "allow".
DEFAULT_BUDGET_S = 6.0
_START = time.monotonic()


def _budget():
    try:
        b = float(os.environ.get("COHORTE_GATE_BUDGET_S", "") or DEFAULT_BUDGET_S)
    except ValueError:
        b = DEFAULT_BUDGET_S
    return max(0.0, min(b, DEFAULT_BUDGET_S))   # can only be lowered (stricter), never raised


BUDGET_S = _budget()


def remaining():
    return BUDGET_S - (time.monotonic() - _START)


# …and one limit holds for the whole call, whatever takes the time: past it the call is refused, long
# before the launcher (gate.cjs, 25 s) or Claude Code stops waiting for an answer.
LIMIT_S = 10.0


class TooSlow(BaseException):       # (no `except Exception` on the way may keep it)
    pass


def _too_slow(*_):
    raise TooSlow()


def watch():
    """Raises TooSlow in the main thread once LIMIT_S is over. The function returned calls it off."""
    try:
        signal.signal(signal.SIGINT, _too_slow)
        t = threading.Timer(max(LIMIT_S - (time.monotonic() - _START), 0.1), _thread.interrupt_main)
        t.daemon = True
        t.start()
        return t.cancel
    except Exception:                # (no thread to be had: the launcher's limit is left)
        return lambda: None


_GIT_ENV = None


def git_env(extra=None):
    global _GIT_ENV
    if _GIT_ENV is None:
        _GIT_ENV = {k: v for k, v in os.environ.items()
                    if k not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR",
                                 "GIT_OBJECT_DIRECTORY", "GIT_CEILING_DIRECTORIES")}
        _GIT_ENV["GIT_OPTIONAL_LOCKS"] = "0"
        _GIT_ENV["LC_ALL"] = "C"
        _GIT_ENV["GIT_TERMINAL_PROMPT"] = "0"
    if extra:
        e = dict(_GIT_ENV)
        e.update(extra)
        return e
    return _GIT_ENV


GIT_SAID = {}           # what git answered in this call: nothing changes while the gate looks


class TimedOut(Exception):
    pass


def run_git(args, cwd, timeout=3.0, env=None, raise_timeout=False):
    """(returncode, stdout) — or None when git can't run here or the budget is spent."""
    asked = (tuple(args), cwd) if env is None else None
    if asked in GIT_SAID:
        return GIT_SAID[asked]
    left = remaining()
    if left <= 0.05:
        if raise_timeout:
            raise TimedOut()
        return None
    try:
        p = subprocess.run(["git"] + list(args), cwd=cwd, stdin=subprocess.DEVNULL,
                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                           universal_newlines=True, timeout=min(timeout, left),
                           env=env or git_env())
    except subprocess.TimeoutExpired:
        if raise_timeout:
            raise TimedOut()
        return None
    except Exception:
        return None
    if asked:
        GIT_SAID[asked] = p.returncode, p.stdout
    return p.returncode, p.stdout


def warn(msg):
    try:
        sys.stderr.write("cohorte-gate: %s\n" % msg)
    except Exception:
        pass


# ── names as a disk compares them ────────────────────────────────────────────
# APFS, HFS+ and NTFS ignore letter case; APFS also reads eleven other characters as ASCII letters
# (`ﬂ` is `fl`, `ſ` is `s`), so a name is compared folded, never with .lower() or as text.
def fold(name):
    """A file name as a file system that ignores case and Unicode form compares it."""
    return unicodedata.normalize("NFC", name).casefold()


DISK_ASCII = {ord(c): c.casefold() for c in "\u00df\u017f\u1e9e\u212a\ufb00\ufb01\ufb02\ufb03\ufb04\ufb05\ufb06"}


def as_disk(text):
    """`text` with the characters such a disk reads as ASCII letters written as those letters."""
    return text if text.isascii() else text.translate(DISK_ASCII)


# ── the home folder ──────────────────────────────────────────────────────────
# `~` and $HOME mean what they mean to the shell that runs the agent's command: bash (Git Bash on
# Windows) reads $HOME, while Python's expanduser reads USERPROFILE on Windows. So $HOME wins
# when it is set (an MSYS spelling `/c/Users/x` is read as `C:/Users/x`).
def home_dir():
    h = os.environ.get("HOME")
    if h:
        if os.name == "nt":
            m = re.match(r"^/([A-Za-z])(/.*)?$", h.replace("\\", "/"))
            if m:
                h = m.group(1).upper() + ":" + (m.group(2) or "/")
        if os.path.isabs(h):
            return os.path.normpath(h)
    return os.path.expanduser("~")


def expand_home(p):
    """`~` / `~/…` expanded like the shell does; `~user` left to expanduser."""
    if p == "~" or p.startswith("~/") or p.startswith("~\\"):
        return home_dir() + p[1:]
    return os.path.expanduser(p) if p.startswith("~") else p


# ══ core/hooks/gate/shell.py ═════════════════════════════════════════════════
# ── lexer ────────────────────────────────────────────────────────────────────
DYN = "\x00"   # stands for a run-time expansion inside a word's value
# The work budget of one text: beyond it the gate does not judge (ParseError ⇒ unsure) rather
# than spend the hook's time limit.
MAX_WORDS = 50000
MAX_SEGS = 25000


class ParseError(Exception):
    pass


class Word(object):
    __slots__ = ("value", "raw", "dynamic", "glob", "quoted", "substs", "split", "alts", "elems", "maths", "gives")

    def __init__(self, value="", raw=""):
        self.value = value
        self.raw = raw
        self.dynamic = False
        self.glob = False
        self.quoted = False
        self.substs = []      # inner command lists ($(…), `…`, <(…))
        self.split = False    # holds an unquoted run-time expansion (field splitting applies)
        self.alts = None      # the words an unquoted brace expansion makes of this one
        self.elems = None     # the element words of `name=( … )`
        self.maths = []       # the arithmetic it runs (`$((…))`, `${x:…}`, a subscript): math_text
        self.gives = []       # (variable, text) it gives a value (`${x:=…}`); None: one it computes

    @property
    def head(self):
        return self.value.split(DYN, 1)[0]

    def __repr__(self):
        return "Word(%r)" % self.raw


def static_word(v):
    return Word(v, v)


def static_basename(w):
    """The program a run-time command name runs, when only its directory is computed:
    `"$S/smoke.sh"` runs `smoke.sh`. None when the basename itself is computed, a glob, or the
    word is unquoted (field splitting could make the command name any word)."""
    if w.split or w.glob:
        return None
    tail = w.value.split(DYN)[-1]
    if "/" not in tail:
        return None
    base = tail.rsplit("/", 1)[1]
    return base or None


APPENDED_RAW = "$…"


def wildcard_word():
    """The words a command receives at run time after the ones written (`xargs rm` + the
    names it reads): any number of words, each one possibly an option."""
    w = Word(DYN, APPENDED_RAW)
    w.dynamic = True
    w.split = True
    return w


def is_appended(w):
    return w.dynamic and w.raw == APPENDED_RAW


# ── variables the gate resolves itself ────────────────────────────────────────
# $HOME and $CLAUDE_CONFIG_DIR are the user's own environment, inherited alike by this hook and
# by the agent's Bash tool: a command can't choose them without assigning them, so the lexer
# expands them statically (`"$HOME/.claude/…/kanban-move.cjs"` is that literal path). A text that
# names one of them other than as `$NAME`/`${NAME}`/`${NAME-…}`/`${NAME:-…}` — even spelled
# with quotes or escapes (`HO\ME=…`, `HO""ME=…`) — or that uses any builtin able to assign a
# variable whose name the gate can't read (`export`, `declare`, `read`, `printf -v`, `eval`,
# `source`, `let`, …) keeps them all run-time expansions — see `rebound_vars`. A value with
# blanks, glob characters, quotes or `$` is never resolved (it would split or expand again).
STATIC_VARS = ("HOME", "CLAUDE_CONFIG_DIR")
# Also never trusted by self-protection's `known_text` once the command may rebind them.
KNOWN_VARS = STATIC_VARS + ("CLAUDE_PROJECT_DIR", "PWD")
REBINDERS_RE = re.compile(
    r"(?<![A-Za-z0-9_./-])(export|declare|typeset|local|readonly|read|readarray|mapfile|eval|"
    r"source|let|getopts|unset)(?![A-Za-z0-9_./-])"
    r"|(?:^|[;&|(\n{]|\b(?:then|do|else|command|builtin|exec)\s)[^\S\n]*\.(?=\s)")     # (a line starts anew: no square on a run of them)
PRINTF_RE = re.compile(r"(?<![A-Za-z0-9_./-])printf\b")
PRINTF_V_RE = re.compile(r"\s-v")


def printf_assigns(text):
    """Does `text` hold a `printf … -v` (which assigns a variable)? Read command by command,
    one search each: a pattern that looks for `-v` after every `printf` takes a time that
    grows with the square of a long command."""
    if "printf" not in text or "-v" not in text:
        return False
    for chunk in re.split(r"[\n;&|]", text):
        m = PRINTF_RE.search(chunk)
        if m and PRINTF_V_RE.search(chunk, m.end()):
            return True
    return False
SAFE_VALUE_RE = re.compile(r"^[^\s*?\[\]$`'\"\\{}]*$")


def static_env():
    """{name: value} for the variables the lexer may expand; value None = known to be unset."""
    env = {}
    for name in STATIC_VARS:
        v = os.environ.get(name)
        if v is None and name == "HOME":
            v = home_dir()
            if v == "~":
                continue
        if v is not None:
            v = v.replace("\\", "/")        # a Windows value would read as shell escapes
            if not SAFE_VALUE_RE.match(v):
                continue
        env[name] = v
    return env


def rebound_vars(text, names):
    """The names in `names` that `text` may assign: all of them when it uses a builtin that
    assigns by a computed name (REBINDERS_RE), else those it names other than as a plain
    expansion — quotes and backslashes removed first, so `HO\\ME=` and `HO""ME=` count."""
    if REBINDERS_RE.search(text) or printf_assigns(text):
        return set(names)
    flat = re.sub(r"[\\'\"]", "", text)
    out = set()
    for name in names:
        for m in re.finditer(r"(?<![A-Za-z0-9_])%s(?![A-Za-z0-9_])" % name, flat):
            before, after = flat[:m.start()], flat[m.end():]
            if before.endswith("$"):
                continue
            if before.endswith("${") and re.match(r"(\}|:?-)", after):
                continue
            out.add(name)
            break
    return out


BRACE_HEAD_RE = re.compile(r"[!#]?(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])?(?:\[[^\]]*\])?")
# (zsh's flags, `#`/`!` and its `^=~`, the name)
BRACE_NAME_RE = re.compile(r"^(\([^)]*\))?([!#^=~+]*)([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*])?")
BRACE_VAR_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)(?:(:?-)(.*))?$", re.S)


# ── brace expansion ───────────────────────────────────────────────────────────
# `a{b,c}` and `{1..3}` are rewritten by the shell into separate words before anything else is
# expanded, so the lexer does the same: each word is then judged as written. Above BRACE_MAX
# words the result is one run-time word that may be any words.
B_OPEN, B_CLOSE, B_COMMA = 0, 1, 2      # an unquoted `{`, `}`, `,` in a word's characters
BRACE_CHARS = "{},"
BRACE_MAX = 1024
SEQ_RE = re.compile(r"^(?:(-?[0-9]{1,15})\.\.(-?[0-9]{1,15})|([A-Za-z])\.\.([A-Za-z]))"
                    r"(?:\.\.(-?[0-9]{1,15}))?$")


def brace_sequence(body):
    """The items of `{1..5}`, `{a..e}`, `{01..10..2}`: a list of strings; None when `body` is
    not a sequence; False when it has more than BRACE_MAX items."""
    m = SEQ_RE.match(body)
    if not m:
        return None
    step = abs(int(m.group(5))) if m.group(5) else 1
    step = step or 1
    if m.group(1) is not None:
        a, b = int(m.group(1)), int(m.group(2))
    else:
        a, b = ord(m.group(3)), ord(m.group(4))
    if abs(b - a) // step + 1 > BRACE_MAX:
        return False
    nums = list(range(a, b + 1, step)) if a <= b else list(range(a, b - 1, -step))
    if m.group(1) is None:
        return [chr(x) for x in nums]
    width = 0
    for t in (m.group(1), m.group(2)):
        if len(t.lstrip("-")) > 1 and t.lstrip("-").startswith("0"):
            width = max(len(m.group(1)), len(m.group(2)))
    if not width:
        return [str(x) for x in nums]
    return ["-" + str(-x).zfill(width - 1) if x < 0 else str(x).zfill(width) for x in nums]


def brace_expand(items):
    """`items`: a word's raw characters, its unquoted `{`, `}`, `,` given as B_OPEN, B_CLOSE,
    B_COMMA. Returns the list of expansions (lists of the same kind), in the shell's order —
    [items] when nothing expands — or None above BRACE_MAX words."""
    n = len(items)
    i = 0
    while i < n:
        if items[i] != B_OPEN or isinstance(items[i], str):
            i += 1
            continue
        d = 0
        commas = []
        j = i
        while j < n:
            c = items[j]
            if not isinstance(c, str):
                if c == B_OPEN:
                    d += 1
                elif c == B_CLOSE:
                    d -= 1
                    if d == 0:
                        break
                elif d == 1:
                    commas.append(j)
            j += 1
        alts = None
        if j < n:
            if commas:
                cuts = [i] + commas + [j]
                alts = [items[cuts[k] + 1:cuts[k + 1]] for k in range(len(cuts) - 1)]
            elif all(isinstance(c, str) for c in items[i + 1:j]):
                seq = brace_sequence("".join(items[i + 1:j]))
                if seq is False:
                    return None
                if seq is not None:
                    alts = [list(x) for x in seq]
        if alts is None:
            i += 1              # `{a}`, `{`: ordinary characters
            continue
        post = brace_expand(items[j + 1:])
        if post is None:
            return None
        out = []
        for a in alts:
            mid = brace_expand(a)
            if mid is None:
                return None
            for x in mid:
                for y in post:
                    out.append(items[:i] + x + y)
                    if len(out) > BRACE_MAX:
                        return None
        return out
    return [items]


# ── arithmetic ────────────────────────────────────────────────────────────────
# `$((…))`, `((…))`, `$[…]`, `${x:…}`, a subscript, `let` and the operands of a few builtins are
# expressions, and an expression assigns: `NAME=`, `NAME+=`, `NAME++` — a variable named in it
# too, when its own text is an expression. The lexer keeps each one as `math_text` leaves it.
MATH_VAR_RE = re.compile(r"\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})")
MATH_SET_RE = re.compile(r"(?<![\w$\x00])([\w$\x00]*) ?(?:(?:\*\*|<<|>>|&&|\|\||\^\^|[-+*/%&|^])=(?!=)|"
                         r"(?<![=!<>])=(?!=)|\+\+|--)")
MATH_STEP_RE = re.compile(r"(?:\+\+|--) ?([\w$\x00]+)")
MATH_NAME_RE = re.compile(r"[A-Za-z_]\w*")
MATH_PAREN_RE = re.compile(r"\( ?([\w$\x00]+) ?\)")
SUBSCRIPT_RE = re.compile(r"\[[^\[\]]*\]")
SUBSCRIPT_MAX = 400         # characters read ahead for the `]` of a subscript
VAR_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
# a value that is more than a number or a name when an expression reads it
MATH_VALUE_RE = re.compile(r"[=\[$`]|\+\+|--")


def closing(s, i, limit=None):
    """The index of the bracket that closes the one at `s[i]`, or -1 (not before `limit`)."""
    a = s[i]
    b = {"(": ")", "{": "}", "[": "]"}[a]
    d = 0
    for j in range(i, len(s) if limit is None else min(len(s), limit)):
        if s[j] == a:
            d += 1
        elif s[j] == b:
            d -= 1
            if not d:
                return j
    return -1


def math_text(raw):
    """An expression without its quotes and blanks; a variable is `$name`, any other expansion
    (`$(…)`, `${…}`) is DYN: what runs in it is read on its own."""
    out = []
    open_ended = set()          # brackets no other one closes: not looked for twice
    i, n = 0, len(raw)
    while i < n:
        c = raw[i]
        if c == "$":
            m = MATH_VAR_RE.match(raw, i)
            if m:
                out.append("$" + (m.group(1) or m.group(2)))
                i = m.end()
                continue
            b = raw[i + 1:i + 2]
            if b in ("(", "{", "[") and b not in open_ended:
                j = closing(raw, i + 1)
                if j > 0:
                    out.append(DYN)
                    i = j + 1
                    continue
                open_ended.add(b)
        elif c == "`":
            j = raw.find("`", i + 1)
            if j > 0:
                out.append(DYN)
                i = j + 1
                continue
        elif c in "\\'\"":
            i += 1
            continue
        out.append(c)
        i += 1
    return re.sub(r"\s+", " ", "".join(out))


def math_sets(text):
    """The variables an expression (math_text) assigns; None among them: one computed at run
    time (`$n=1`)."""
    out = set()
    for _ in range(20):
        for rx in (MATH_SET_RE, MATH_STEP_RE):
            for m in rx.finditer(text):
                if VAR_NAME_RE.match(m.group(1)):
                    out.add(m.group(1))
                elif "$" in m.group(1) or DYN in m.group(1):
                    out.add(None)
        # `a[i]=1` assigns `a`, and in zsh `(a) = 1` too
        inner = re.sub(" +", " ", MATH_PAREN_RE.sub(r" \1 ", SUBSCRIPT_RE.sub("", text)))
        if inner == text:
            return out
        text = inner
    return out | {None}


class Redir(object):
    __slots__ = ("op", "fd", "target")

    def __init__(self, op, fd, target):
        self.op, self.fd, self.target = op, fd, target


class Heredoc(object):
    __slots__ = ("body", "quoted", "substs", "maths", "gives")

    def __init__(self, body, quoted, run):
        self.body, self.quoted = body, quoted
        self.substs, self.maths, self.gives = run.substs, run.maths, run.gives


class Seg(object):
    __slots__ = ("words", "redirs", "sep", "heredocs", "subshell", "funcdef", "start", "end",
                 "src", "noscan", "nres", "in_test", "group", "fed", "outer", "maths", "ps")

    def __init__(self, src, start, subshell):
        self.words = []
        self.redirs = []
        self.sep = None
        self.heredocs = []
        self.subshell = subshell
        self.funcdef = False
        self.start = start
        self.end = start
        self.src = src
        self.noscan = False     # built from the later words of a command (analyze.py follow_words)
        self.nres = 0           # lexer: how many reserved words (`if`, `!`, `{`, …) lead the words
        self.in_test = False    # lexer: inside `[[ … ]]`, its `]]` not read yet
        self.group = ()         # the subshells `( … )` this command is in, outermost first (ids)
        self.fed = None         # (segment, invocation, known to the letter) of what its input is piped from
        self.outer = None       # the segment that closes the group or block around it and redirects its input
        self.maths = []         # the `((…))` commands that ran just before it: math_text
        self.ps = None          # what it was written as, when it was read from PowerShell (PsCmd)

    @property
    def text(self):
        return self.src[self.start:self.end].strip()


REDIR_OPS = ("&>>|", "&>>!", "&>>", "&>|", "&>!", "&>", "<<<", "<<-", "<<", "<>", "<&", "<",
             ">>&|", ">>&!", ">>&", ">>|", ">>!", ">>", ">&|", ">&!", ">&", ">|", ">!", ">")
# zsh's forced-write spellings (`>!`, `>>|`, `&>!`, …) and `>>&`, as the operator both shells share
REDIR_SAME = {"&>>|": "&>>", "&>>!": "&>>", "&>|": "&>", "&>!": "&>", ">>&|": "&>>",
              ">>&!": "&>>", ">>&": "&>>", ">>|": ">>", ">>!": ">>", ">&|": ">&", ">&!": ">&",
              ">!": ">|"}
EXT_GLOB_RE = re.compile(r"^[A-Za-z0-9_.*?|\[\]!^,@+~/()-]*$")
# zsh glob qualifiers that run nothing: file types, nullglob, dot files, an order, a subscript
GLOB_QUAL_RE = re.compile(r"\((?:[NDn.@/*^-]|[oO][nLlamcd]|\[-?[0-9]+(?:,-?[0-9]+)?\])+\)(?=[\s;&|)<>]|$)")

SIMPLE_ESC = {"n": "\n", "t": "\t", "r": "\r", "a": "\a", "b": "\b", "e": "\x1b", "E": "\x1b",
              "f": "\f", "v": "\v", "\\": "\\", "'": "'", '"': '"', "?": "?"}


# an escape of `$'…'` that bash and zsh do not read alike: zsh drops the backslash of one it does not know
ANSI_ODD_RE = re.compile(r"\\(?:[abeEfnrtv0-7\\'\"?]|x[0-9a-fA-F]|[uU][0-9a-fA-F]|(.))", re.S)
ANSI_SPAN_RE = re.compile(r"\$'(?:[^'\\]|\\.)*'", re.S)


def zsh_ansi(text):
    """`text` with each `$'…'` written as zsh reads it (`$'\\-f'` is `-f`; bash keeps the backslash)."""
    if "$'" not in text or "\\" not in text:
        return text
    return ANSI_SPAN_RE.sub(lambda m: "$'" + ANSI_ODD_RE.sub(
        lambda e: e.group(1) if e.group(1) and e.group(1) not in "xuUCM" else e.group(), m.group()[2:]), text)


def ansi_c(s):
    """The value of `$'…'`. A NUL (`\\0`, `\\x00`, `\\c@`) is kept as it is: bash cuts the word
    there and zsh keeps it, so the word is not a literal either way. The bytes of `\\xef\\xac\\x82`
    are read together, as the UTF-8 character they spell."""
    def byte(b):
        return chr(b) if b < 0x80 else chr(0xDC00 + b)
    out = []
    i = 0
    n = len(s)
    while i < n:
        c = s[i]
        if c != "\\" or i + 1 >= n:
            out.append(c)
            i += 1
            continue
        d = s[i + 1]
        i += 2
        if d in SIMPLE_ESC:
            out.append(SIMPLE_ESC[d])
        elif d == "x":
            m = re.match(r"[0-9a-fA-F]{1,2}", s[i:])
            if m:
                out.append(byte(int(m.group(), 16)))
                i += len(m.group())
            else:
                out.append("\\x")
        elif d in "uU":
            m = re.match(r"[0-9a-fA-F]{1,%d}" % (8 if d == "U" else 4), s[i:])
            if m:
                try:
                    out.append(chr(int(m.group(), 16)))
                except (ValueError, OverflowError):
                    pass                # beyond U+10FFFF: no character, never an exception
                i += len(m.group())
            else:
                out.append("\\" + d)
        elif d in "01234567":
            m = re.match(r"[0-7]{1,3}", s[i - 1:])
            out.append(byte(int(m.group(), 8) & 0xFF))
            i += len(m.group()) - 1
        elif d == "c" and i < n:
            out.append(chr(ord(s[i]) & 0x1F))
            i += 1
        else:
            out.append("\\" + d)
    text = "".join(out)     # a NUL stays: the caller makes the word non-literal (it is DYN)
    return re.sub("[\udc80-\udcff]+", lambda m: m.group().encode("ascii", "surrogateescape")
                  .decode("utf-8", "surrogateescape"), text)


class Lexer(object):
    """Just enough of the POSIX/bash grammar to find every simple command and its words."""

    def __init__(self, src, env=None, budget=None):
        self.s = src
        # words and segments read so far; is every expansion plain (PLAIN_BRACE_RE)?
        self.budget = [0, 0, True] if budget is None else budget
        self.n = len(src)
        self.i = 0
        self.pending = []      # heredocs waiting for the end of the line
        self.depth = 0         # $( … ) nesting, for `EOF)` heredoc ends
        self.env = env or {}   # variables expanded statically (static_env)
        self.no_brace = False  # lexing one result of a brace expansion: it expands no further
        self.groups = [0]      # the last subshell id given (shared with nothing: one text)
        self.maths = []        # the `((…))` read since the last command: the next one runs after them

    def odd(self):
        """An expansion was read that may do more than give a text: nothing in this call is approved
        without asking (parse_plain)."""
        self.budget[2] = False

    def peek(self, k=0):
        j = self.i + k
        return self.s[j] if j < self.n else ""

    def parse(self):
        segs = self.parse_list(None, False)
        return segs

    def _push(self, segs, seg, sep):
        seg.sep = sep
        seg.end = self.i
        if not (seg.words or seg.redirs) and sep is not None and segs and segs[-1].sep is None:
            # `( … ) | cmd`, `( … ) && cmd`: the operator after a subshell joins its last command
            segs[-1].sep = sep
        if seg.words or seg.redirs:
            seg.maths, self.maths = self.maths, []
            segs.append(seg)
            self.budget[1] += 1
            if self.budget[1] > MAX_SEGS:
                raise ParseError("more than %d commands in one call" % MAX_SEGS)

    @staticmethod
    def _add(seg, w):
        """Append a word, keeping count of the reserved words that lead the segment and of an
        open `[[` (what the grammar needs to know, without re-reading the words each time)."""
        if not w.quoted:
            if seg.nres == len(seg.words):
                if w.value in RESERVED_SKIP:
                    seg.nres += 1
                elif w.value == "[[":
                    seg.in_test = True
            elif w.value == "]]":
                seg.in_test = False
        seg.words.append(w)

    def parse_list(self, closer, subshell):
        before = self.maths
        self.maths = list(before)
        try:
            return self._parse_list(closer, subshell)
        finally:
            self.maths = before         # (what a subshell assigns stays in it)

    def _parse_list(self, closer, subshell):
        segs = []
        seg = Seg(self.s, self.i, subshell)
        cases = []      # one entry per open `case … in`: True while a pattern is expected
        while True:
            if self.i >= self.n:
                if closer:
                    raise ParseError("unterminated `(` or `$(`")
                self._push(segs, seg, None)
                return segs
            c = self.s[self.i]
            if c == "\\" and self.peek(1) == "\n":
                self.i += 2
                continue
            if c in " \t":
                self.i += 1
                continue
            if c == "#":
                j = self.s.find("\n", self.i)
                self.i = self.n if j < 0 else j
                continue
            if c == "\n":
                self.i += 1
                self._push(segs, seg, "\n")
                self._read_heredocs()
                seg = Seg(self.s, self.i, subshell)
                continue
            if cases and cases[-1] and not seg.words and not seg.redirs:
                # a `case` clause: `pat | pat )` — or the `esac` that closes it
                if re.match(r"esac(?=[\s;&|)]|$)", self.s[self.i:]):
                    cases.pop()
                    seg.words.append(self.read_word())
                    continue
                else:
                    marker = self._case_pattern(seg)
                    if marker is not None:
                        segs.append(marker)
                    cases[-1] = False
                    seg = Seg(self.s, self.i, subshell)
                    continue
            if c == ";" and cases and not cases[-1] and self.peek(1) in (";", "&"):
                # `;;`, `;&`, `;;&` end a case clause: a pattern comes next
                self._push(segs, seg, ";")
                self.i += 2
                if self.peek() == "&":
                    self.i += 1
                cases[-1] = True
                seg = Seg(self.s, self.i, subshell)
                continue
            if c in "()|&<>" and seg.in_test:
                # inside `[[ … ]]` these are operators of the test, not shell syntax — but a
                # process substitution still runs
                if c in "<>" and self.peek(1) == "(":
                    seg.words.append(self._procsub())
                    continue
                start = self.i
                while self.i < self.n and self.s[self.i] in "()|&<>":
                    self.i += 1
                seg.words.append(static_word(self.s[start:self.i]))
                continue
            if c == ";":
                self.i += 1
                while self.peek() in (";", "&"):
                    self.i += 1
                self._push(segs, seg, ";")
                seg = Seg(self.s, self.i, subshell)
                continue
            if c == "&":
                if self.peek(1) == "&":
                    self.i += 2
                    self._push(segs, seg, "&&")
                elif self.peek(1) == ">":
                    self._redir(seg, None)
                    continue
                else:
                    self.i += 1
                    self._push(segs, seg, "&")
                seg = Seg(self.s, self.i, subshell)
                continue
            if c == "|":
                if self.peek(1) == "|":
                    self.i += 2
                    self._push(segs, seg, "||")
                elif self.peek(1) == "&":
                    self.i += 2
                    self._push(segs, seg, "|&")
                else:
                    self.i += 1
                    self._push(segs, seg, "|")
                seg = Seg(self.s, self.i, subshell)
                continue
            if c in "<>":
                if self.peek(1) == "(":
                    seg.words.append(self._procsub())
                    continue
                self._redir(seg, None)
                continue
            if c == "!" and self.peek(1) == "(" and not seg.redirs and seg.nres == len(seg.words):
                # `!(cmd)` in command position: `(` ends the word, so this is `! (cmd)`
                self._add(seg, static_word("!"))
                self.i += 1
                continue
            if c == "(":
                if seg.words and not seg.redirs and seg.nres == len(seg.words):
                    # `do (…)`, `then (…)`, `! (…)`: a subshell after a reserved word
                    self._push(segs, seg, None)
                    seg = Seg(self.s, self.i, subshell)
                if not seg.words and not seg.redirs:
                    self.i += 1
                    if self.peek() == "(":          # (( arithmetic )) — or `( (cmd); … )`
                        self.i += 1
                        w = Word(DYN, "((")
                        w.dynamic = True
                        if self._scan_arith(w):
                            self.odd()                  # (a command, not a word that is given a number)
                            self.maths = self.maths + w.maths
                            if w.substs:
                                # its command substitutions run: a segment of its own, headed
                                # by a reserved word so that it is walked and never judged
                                m = Seg(self.s, self.i, subshell)
                                m.words = [static_word("in"), w]
                                m.sep = ";"
                                m.end = self.i
                                segs.append(m)
                            continue
                        self.i -= 1
                    inner = self.parse_list(")", True)
                    self.groups[0] += 1
                    for s_in in inner:
                        s_in.group = (self.groups[0],) + s_in.group
                    segs.extend(inner)
                    seg = Seg(self.s, self.i, subshell)
                    continue
                if (self.peek(1) == "(" and len(seg.words) == seg.nres + 1
                        and not seg.words[-1].quoted and seg.words[-1].value == "for"):
                    # `for (( init; test; step ))`: the header is arithmetic
                    w = Word(DYN, "((")
                    w.dynamic = True
                    self.i += 2
                    if not self._scan_arith(w):
                        raise ParseError("unexpected `(`")
                    self.odd()
                    seg.words.append(w)
                    continue
                fwords = seg.words[1:] if (seg.words and not seg.words[0].quoted
                                           and seg.words[0].value == "function") else seg.words
                if self.peek(1) == ")" and len(fwords) == 1:
                    self.i += 2
                    seg.funcdef = True
                    continue
                raise ParseError("unexpected `(`")
            if c == ")":
                if closer == ")":
                    self.i += 1
                    self._push(segs, seg, None)
                    return segs
                raise ParseError("unexpected `)`")
            w = self.read_word()
            if self.peek() in ("<", ">") and w.raw.isdigit():
                self._redir(seg, w.raw)
                continue
            if self.peek() in ("<", ">") and re.match(r"^\{[A-Za-z_][A-Za-z0-9_]*\}\Z", w.raw):
                w.gives.append((w.raw[1:-1], DYN))      # `{fd}> file` gives `fd` the descriptor's number
                self.odd()
            for w in (w.alts if w.alts is not None else (w,)):
                if (w.value == "{" and not w.quoted and not w.dynamic and len(seg.words) > seg.nres
                        and not seg.funcdef and not seg.in_test
                        and seg.words[0].value not in ("function", "coproc")):
                    # zsh's short forms `while cond { … }`, `if cond { … }`: a `{` behind a
                    # command opens a body. (bash hands it to the command as a word: read as a
                    # body all the same, what it holds is judged.)
                    self._push(segs, seg, ";")
                    seg = Seg(self.s, self.i - 1, subshell)
                self._add(seg, w)
                nhead = len(seg.words) - seg.nres
                if cases and not cases[-1] and nhead == 1 and not w.quoted and w.value == "esac":
                    cases.pop()
                elif (nhead == 3 and not w.quoted and w.value == "in"
                      and not seg.words[-3].quoted and seg.words[-3].value == "case"):
                    # `case WORD in`: the header is its own (ignored) segment; clauses follow
                    self._push(segs, seg, ";")
                    cases.append(True)
                    seg = Seg(self.s, self.i, subshell)

    def _case_pattern(self, seg):
        """Read one `case` clause pattern up to and including its `)`. Returns a segment
        holding the pattern words when they run command substitutions (it starts with the
        reserved word `in`, so it is walked for those and never judged as a command)."""
        words = []
        if self.peek() == "(":
            self.i += 1
        while True:
            while self.peek() in (" ", "\t", "\n") and self.i < self.n:
                self.i += 1
            if self.peek() == "\\" and self.peek(1) == "\n":
                self.i += 2
                continue
            c = self.peek()
            if not c:
                raise ParseError("unterminated `case` pattern")
            if c == ")":
                self.i += 1
                break
            if c == "|":
                self.i += 1
                continue
            if c in ";&<>(":
                raise ParseError("unexpected `%s` in a `case` pattern" % c)
            start = self.i
            w = self.read_word()
            if self.i == start:
                raise ParseError("unexpected `%s` in a `case` pattern" % c)
            words.append(w)
        if not any(w.substs or w.maths or w.gives for w in words):
            return None
        m = Seg(self.s, seg.start, seg.subshell)
        m.words = [static_word("in")] + words
        m.sep = ";"
        m.end = self.i
        return m

    def _procsub(self):
        """`<(…)` / `>(…)` at self.i: a run-time word that carries the inner command list."""
        start = self.i
        self.i += 2
        self.depth += 1
        self.odd()
        inner = self.parse_list(")", False)
        self.depth -= 1
        w = Word(DYN, self.s[start:self.i])
        w.dynamic = True
        w.substs.append(inner)
        return w

    def _redir(self, seg, fd):
        s, i = self.s, self.i
        for op in REDIR_OPS:
            if s.startswith(op, i):
                break
        self.i = i + len(op)
        blank = self.peek() in (" ", "\t")
        while self.peek() in (" ", "\t"):
            self.i += 1
        if self.i < self.n and self.peek() in "<>" and self.peek(1) == "(" and op[:2] != "<<":
            target = self._procsub()        # `> >(tee log)`, `< <(cmd)`
        elif self.i >= self.n or self.peek() in ";&|<>()\n":
            raise ParseError("missing redirection target after `%s`" % op)
        else:
            target = self.read_word()
        if op in ("<<", "<<-"):
            # The delimiter is the word as written, quotes removed: the shell expands nothing in
            # it. One that holds `$` or a backtick is not followed (`<<$X` ends at a line `$X`).
            if DYN in target.value or "$" in target.raw or "`" in target.raw:
                raise ParseError("a heredoc delimiter with `$` or a backtick")
            if "\\\n" in target.raw:
                raise ParseError("a line continuation in a heredoc's delimiter")
            quoted = target.quoted or any(ch in target.raw for ch in "'\"\\")
            self.pending.append((target.value, op == "<<-", quoted, seg))
            seg.redirs.append(Redir(op, fd, target))
            return
        # a brace list in a target: bash refuses it, zsh writes every file it names
        targets = target.alts if target.alts is not None else (target,)
        for t in targets:
            seg.redirs.append(Redir(REDIR_SAME.get(op, op), fd, t))
        if op.endswith("!") and blank:
            # zsh reads `>! f` as a forced write to f; bash writes a file named `!` and hands
            # f to the command as an argument: both readings are kept
            seg.words.extend(targets)

    def _read_heredocs(self):
        while self.pending:
            delim, strip, quoted, seg = self.pending.pop(0)
            lines = []
            while self.i < self.n:
                j = self.s.find("\n", self.i)
                line = self.s[self.i:] if j < 0 else self.s[self.i:j]
                nxt = self.n if j < 0 else j + 1
                # the shell joins continued lines before it looks for the delimiter
                while not quoted and j >= 0 and (len(line) - len(line.rstrip("\\"))) % 2:
                    j = self.s.find("\n", nxt)
                    line = line[:-1] + (self.s[nxt:] if j < 0 else self.s[nxt:j])
                    nxt = self.n if j < 0 else j + 1
                cmp = line.lstrip("\t") if strip else line
                if cmp == delim:
                    self.i = nxt
                    break
                if self.depth and cmp.startswith(delim) and cmp[len(delim):].lstrip().startswith(")"):
                    if not self.s.startswith(line, self.i):
                        raise ParseError("a line continuation before a heredoc's delimiter")
                    # `EOF)` closing a $( … ) on the delimiter line — bash accepts it
                    self.i += len(line) - len(cmp) + len(delim)
                    break
                lines.append(line)
                self.i = nxt
            body = "\n".join(lines)
            run = Word() if quoted else expansions_in(body, self.env, self.budget)
            seg.heredocs.append(Heredoc(body, quoted, run))

    def _ext_glob(self, w, buf):
        """A pattern group glued to `?`, `*`, `+`, `@` or `!` (ksh/bash extglob, a zsh glob
        qualifier): part of a glob word. Only pattern characters are accepted — quotes, `$`,
        `:`, blanks or a leading `+` (zsh `(e:'code':)`, `(+cmd)` run code) stay unparsed."""
        s = self.s
        j = self.i
        d = 0
        while j < self.n:
            if s[j] == "(":
                d += 1
            elif s[j] == ")":
                d -= 1
                if d == 0:
                    break
            j += 1
        body = s[self.i + 1:j]
        if j >= self.n or body.startswith("+") or not EXT_GLOB_RE.match(body):
            raise ParseError("unexpected `(`")
        if "|" not in body and re.search(r"[e+]", body):
            self.odd()              # zsh may read qualifiers there, and `e.cmd.`, `+cmd` run a command
        # judged as `*`, which matches every name the group can match
        buf[-1] = "*"
        w.glob = True
        self.i = j + 1

    def _scan_arith(self, w):
        """self.i is just after `((` or `$((`. Bash's rule: this is arithmetic only when the
        `)` that closes the inner parenthesis is directly followed by the `)` that closes the
        outer one. Then the text is read (not skipped): its command substitutions are added
        to `w`, self.i ends after the `))`, and True is returned. Otherwise nothing is
        consumed and False is returned: the caller parses `( (…) … )` as commands."""
        s = self.s
        save = self.i
        plain = self.budget[2]
        cuts = []               # (start, end, the lists it runs) of each expansion
        t = Word()
        d = 2
        try:
            while self.i < self.n:
                c = s[self.i]
                if c == "\\":
                    self.i += 2
                    continue
                if c == "'":
                    j = s.find("'", self.i + 1)
                    if j < 0:
                        break
                    self.i = j + 1
                    continue
                if c == '"':
                    self.i += 1
                    self._read_dq(t, [], '"')
                    continue
                if c in "$`":
                    at, k = self.i, len(t.substs)
                    (self._read_dollar if c == "$" else self._read_backtick)(t, [], True)
                    cuts.append((at, self.i, t.substs[k:]))
                    continue
                self.i += 1
                if c == "(":
                    d += 1
                elif c == ")":
                    d -= 1
                    if d == 1:
                        if self.peek() == ")":
                            self.i += 1
                            self._runs(w, t)
                            w.maths.append(math_text(s[save:self.i - 2]))
                            if not plain_math(s, save, self.i - 2, cuts):
                                self.odd()
                            return True
                        break
        except ParseError:
            pass                    # not arithmetic as far as it can be read
        self.i = save
        self.budget[2] = plain
        return False

    @staticmethod
    def _runs(w, t):
        """What the expansions of `t`, a part of the word `w`, run and assign."""
        w.substs.extend(t.substs)
        w.maths.extend(t.maths)
        w.gives.extend(t.gives)

    def _subscript(self, w, at, to=""):
        """The subscript that opens at `at` is an expression — `to`: when what follows its `]`
        matches (`a[…]=`)."""
        j = closing(self.s, at, at + SUBSCRIPT_MAX)
        if j < 0:
            if self.n > at + SUBSCRIPT_MAX:
                w.gives.append((None, ""))  # (too far to look)
                self.odd()
        elif re.match(to, self.s[j + 1:j + 3]):
            w.maths.append(math_text(self.s[at + 1:j]))
            if to or not PLAIN_SUBSCRIPT_RE.match(self.s[at:j + 1]):
                self.odd()

    def _brace_sets(self, w, body):
        """What `${body}` itself assigns: `${x:=…}`, zsh's `${x::=…}`, and the expressions of a
        substring (`${x:…}`), of a subscript and of zsh's flags."""
        m = BRACE_NAME_RE.match(body)
        flags, name, rest = m.group(1) or "", m.group(3), body[m.end():]
        if flags:
            w.maths.append(math_text(flags[1:-1]))
        if name is None:                    # `${${x}[…]}`, `${"$(cmd)":…}`
            rest = rest.lstrip('"')
            if rest[:2] in ("${", "$("):
                rest = rest[closing(rest, 1) + 1:].lstrip('"')
        if rest.startswith("["):
            j = closing(rest, 0)
            w.maths.append(math_text(rest[1:j]))
            rest = rest[j + 1:] if j > 0 else ""
        if "e" in re.sub(r":[^:]*:", "", flags) or rest.startswith("@P"):
            w.gives.append((None, ""))      # (its value is expanded once more: it may be any text)
        eq = re.match(r":{0,2}=", rest)
        if eq and (name or m.group(2)):
            # (`${!n:=…}`, `${(P)n:=…}`: the variable `n` names)
            other = "P" in flags or m.group(2) == "!"
            w.gives.append((None if other else name, DYN if eq.group() == "::=" else rest[eq.end():]))
        elif rest.startswith(":") and rest[1:2] not in ("-", "+", "?"):
            w.maths.append(math_text(rest[1:]))

    def _scan_array(self, w):
        """self.i is on the `(` of `name=( … )`: read the element words up to the `)`, and add
        the substitutions they run to `w`."""
        self.i += 1
        while True:
            while self.i < self.n and self.s[self.i] in " \t\n":
                self.i += 1
            if self.i >= self.n:
                raise ParseError("unterminated `(`")
            c = self.s[self.i]
            if c == "\\" and self.peek(1) == "\n":
                self.i += 2
                continue
            if c == ")":
                self.i += 1
                return
            if c == "#":
                j = self.s.find("\n", self.i)
                self.i = self.n if j < 0 else j
                continue
            if c in "<>" and self.peek(1) == "(":
                el = self._procsub()
            else:
                at = self.i
                el = self.read_word()
                if self.i == at:
                    raise ParseError("unexpected `%s` in an array" % c)
                if c == "[":
                    self._subscript(w, at, r"\+?=")
            self._runs(w, el)
            if w.elems is not None:
                w.elems.extend(el.alts if el.alts is not None else (el,))

    def _scan_brace(self, w, in_dq):
        """self.i is on the `$` of `${…}`: read up to the closing `}` and return the text
        between the braces. Nothing in it is skipped: the command substitutions of a default
        or replacement word (`${x:-$(cmd)}`, `${x/$(cmd)/}`) are added to `w`."""
        s = self.s
        self.i += 2
        start = self.i
        t = Word()
        # inside double quotes (or a heredoc body), `'` quotes only in a pattern
        # (`"${x//'}'/}"`); in the word of `"${x:-it's}"` it is an ordinary character
        m = BRACE_HEAD_RE.match(s, self.i)
        sq = not in_dq or s[m.end():m.end() + 1] in ("#", "%", "/", "^", ",")
        while self.i < self.n:
            ch = s[self.i]
            if ch == "\\":
                self.i += 2
                continue
            if ch == "}":
                body = s[start:self.i]
                self.i += 1
                self._runs(w, t)
                self._brace_sets(w, body)
                if not PLAIN_BRACE_RE.match(body):
                    self.odd()
                return body
            if ch == "'" and sq:
                k = s.find("'", self.i + 1)
                if k < 0:
                    raise ParseError("unterminated quote in ${…}")
                self.i = k + 1
                continue
            if ch == '"':
                self.i += 1
                self._read_dq(t, [], '"')
                continue
            if ch == "$":
                self._read_dollar(t, [], not sq)
                continue
            if ch == "`":
                self._read_backtick(t, [], True)
                continue
            if ch in "<>" and self.peek(1) == "(" and not in_dq:
                self._runs(t, self._procsub())
                continue
            self.i += 1
        raise ParseError("unterminated ${…}")

    def read_word(self):
        self.budget[0] += 1
        if self.budget[0] > MAX_WORDS:
            raise ParseError("more than %d words in one call" % MAX_WORDS)
        w = Word()
        start = self.i
        buf = []
        s = self.s
        if s.startswith("~[", start):
            self.odd()                      # zsh asks a function of the user's for that folder
        plain_end = -1      # index just after the last unquoted ordinary character
        marks = []          # (offset in the raw word, B_OPEN|B_CLOSE|B_COMMA): unquoted `{` `}` `,`
        while self.i < self.n:
            c = s[self.i]
            if c in " \t\n":
                break
            if c in ";&|<>()":
                if c == "(" and buf and buf[-1].endswith("=") and plain_end == self.i:
                    if self.i - start == 1:
                        # zsh `=(cmd)`: the command runs, the word is a temporary file's name
                        self.odd()
                        self.i += 1
                        self.depth += 1
                        w.substs.append(self.parse_list(")", False))
                        self.depth -= 1
                        buf[-1] = ""
                    else:
                        w.elems = []
                        self._scan_array(w)     # `name=( … )`: its words are read, not skipped
                    buf.append(DYN)
                    w.dynamic = True
                    plain_end = -1
                    continue
                if c == "(" and plain_end == self.i and self.i > start and s[self.i - 1] in "?*+@!":
                    self._ext_glob(w, buf)      # `!(*.md)`, `@(a|b)`, zsh `*(.)`
                    plain_end = -1
                    continue
                if c == "(" and plain_end == self.i and w.glob:
                    # zsh: a glob qualifier that only filters or sorts (`*.sql(N)`, `*.log(.om[1])`)
                    m = GLOB_QUAL_RE.match(s, self.i)
                    if m:
                        self.i = m.end()
                        plain_end = -1
                        continue
                break
            if c == "\\":
                nx = self.peek(1)
                if nx == "\n":
                    self.i += 2
                    continue
                if nx:
                    buf.append(nx)
                w.quoted = True
                self.i += 2
                continue
            if c == "'":
                j = s.find("'", self.i + 1)
                if j < 0:
                    raise ParseError("unterminated single quote")
                buf.append(s[self.i + 1:j])
                w.quoted = True
                self.i = j + 1
                continue
            if c == '"':
                self.i += 1
                self._read_dq(w, buf, '"')
                w.quoted = True
                continue
            if c == "$":
                self._read_dollar(w, buf, False)
                continue
            if c == "`":
                self._read_backtick(w, buf, False)
                continue
            if c in "*?[":
                w.glob = True
                if c == "[" and VAR_NAME_RE.match(s[start:self.i]):
                    self._subscript(w, self.i, r"\+?=")
            elif c in BRACE_CHARS:
                marks.append((self.i - start, BRACE_CHARS.index(c)))
            buf.append(c)
            self.i += 1
            plain_end = self.i
        w.value = "".join(buf)
        w.raw = s[start:self.i]
        if w.glob and w.raw in ("[", "[["):
            w.glob = False              # the `test` command and the reserved word, not a pattern
        if marks and not self.no_brace:
            w.alts = self._brace_words(w, marks)
            if w.alts is not None:
                w.dynamic = True        # for a reader that takes the word unexpanded
        return w

    def _brace_words(self, w, marks):
        """The words the shell makes of `w` by brace expansion (`a{b,c}`, `{1..3}`), each lexed
        on its own — None when `w` holds none. Too many of them, or pieces that are not words
        on their own, give one run-time word that may be any words."""
        kinds = [k for _, k in marks]
        if B_OPEN not in kinds or B_CLOSE not in kinds:
            return None
        items = list(w.raw)
        for off, kind in marks:
            items[off] = kind
        found = brace_expand(items)
        if found is not None and len(found) == 1 and found[0] == items:
            return None
        out = []
        for a in found or ():
            text = "".join(c if isinstance(c, str) else BRACE_CHARS[c] for c in a)
            if not text:
                continue                # an empty unquoted word vanishes
            lx = Lexer(text, self.env, self.budget)
            lx.no_brace = True
            try:
                aw = lx.read_word()
            except ParseError:
                aw = None
            if aw is None or lx.i != lx.n:
                found = None
                break
            out.append(aw)
        if found is None:
            any_words = Word(DYN, w.raw)
            any_words.dynamic = True
            any_words.split = True
            any_words.substs, any_words.maths, any_words.gives = w.substs, w.maths, w.gives
            return [any_words]
        return out

    def _read_dq(self, w, buf, term):
        s = self.s
        while True:
            if self.i >= self.n:
                if term:
                    raise ParseError("unterminated double quote")
                return
            c = s[self.i]
            if term and c == term:
                self.i += 1
                return
            if c == "\\":
                nx = self.peek(1)
                if nx == "\n":
                    self.i += 2
                    continue
                if nx and nx in '$`"\\':
                    buf.append(nx)
                    self.i += 2
                    continue
                buf.append("\\")
                self.i += 1
                continue
            if c == "$":
                self._read_dollar(w, buf, True)
                continue
            if c == "`":
                self._read_backtick(w, buf, bool(term))
                continue
            buf.append(c)
            self.i += 1

    def _read_dollar(self, w, buf, in_dq):
        s = self.s
        nx = self.peek(1)
        if CUT_DOLLAR_RE.match(s, self.i):      # `$\<newline>(cmd)`: the shell reads `$(cmd)`
            raise ParseError("a line continuation inside an expansion")
        if nx == "(":
            self.i += 3
            if self.peek(-1) != "(" or not self._scan_arith(w):
                # `$(cmd)` — or `$((cmd); cmd)`, which is not arithmetic
                self.i -= 1
                self.depth += 1
                inner = self.parse_list(")", False)
                self.depth -= 1
                w.substs.append(inner)
            buf.append(DYN)
            w.dynamic = True
            w.split = w.split or not in_dq
            return
        if nx == "{":
            body = self._scan_brace(w, in_dq)
            known = self._static_brace(body)
            if known or (known is not None and in_dq):
                buf.append(known)
                return
            buf.append(DYN)
            w.dynamic = True
            # (`"${a[@]}"`, `"${@}"`, `"${@:2}"` are several words even inside quotes)
            w.split = w.split or not in_dq or bool(re.match(r"^!?(@|[A-Za-z_][A-Za-z0-9_]*\[@\])", body))
            return
        if nx == "'" and not in_dq:
            j = self.i + 2
            while j < self.n and s[j] != "'":
                j += 2 if s[j] == "\\" else 1
            if j >= self.n:
                raise ParseError("unterminated $'…'")
            val = ansi_c(s[self.i + 2:j])
            if any(m.group(1) for m in ANSI_ODD_RE.finditer(s, self.i + 2, j)):
                self.odd()
            if DYN in val:
                w.dynamic = True        # a NUL: not a literal word (see ansi_c)
            buf.append(val)
            w.quoted = True
            self.i = j + 1
            return
        if nx == '"' and not in_dq:
            self.i += 2
            self._read_dq(w, buf, '"')
            w.quoted = True
            return
        if nx and (nx.isalnum() or nx == "_"):
            j = self.i + 1
            if nx.isdigit():
                j += 1
            else:
                while j < self.n and (s[j].isalnum() or s[j] == "_"):
                    j += 1
            name = s[self.i + 1:j]
            self.i = j
            if not name.isascii():
                self.odd()                  # (a name in zsh, text in bash)
            if s[j:j + 1] == "[":
                self._subscript(w, j)       # (zsh reads one without braces)
            if self.env.get(name) or (name in self.env and in_dq):
                # (unquoted and empty, the word may vanish: left a run-time expansion)
                buf.append(self.env[name] or "")
                return
            buf.append(DYN)
            w.dynamic = True
            w.split = w.split or not in_dq
            return
        if nx and nx in "@*#?$!-":
            self.i += 2
            if self.peek() == "[" or (nx == "#" and re.match(r"(?:[@*#?$!-]|\w+)\[", s[self.i:self.i + SUBSCRIPT_MAX])):
                self.odd()                  # zsh: a subscript, of `$#name` and `$#?` too
            buf.append(DYN)
            w.dynamic = True
            w.split = w.split or not in_dq or nx == "@"     # `"$@"` is several words
            return
        if nx == "[":
            self._subscript(w, self.i + 1)  # `$[…]`, the old spelling of `$((…))`
            self.odd()
        elif nx and nx in "~=^+:":
            self.odd()                      # zsh: `$~x` reads the value as a pattern, `$=x`, `$^x`, `$+x`
        buf.append("$")
        self.i += 1

    def _static_brace(self, body):
        """The value of `${NAME}`, `${NAME-word}` or `${NAME:-word}` when NAME is a variable
        the gate resolves (static_env) and the default word is itself static; else None."""
        m = BRACE_VAR_RE.match(body)
        if not m or m.group(1) not in self.env:
            return None
        val = self.env[m.group(1)]
        op = m.group(2)
        if op is None:
            return val or ""
        if (val if op == ":-" else val is not None):
            return val
        word = m.group(3)
        for name in self.env:
            v = self.env[name] or ""
            word = word.replace("${%s}" % name, v)
            word = re.sub(r"\$%s(?![A-Za-z0-9_])" % name, lambda _m: v, word)
        if not re.match(r"^[A-Za-z0-9_./~@%+,:=-]*$", word):
            return None
        return word

    def _read_backtick(self, w, buf, in_dq):
        s = self.s
        j = self.i + 1
        inner = []
        while j < self.n:
            ch = s[j]
            if ch == "\\" and j + 1 < self.n and s[j + 1] in "`$\\":
                inner.append(s[j + 1])
                j += 2
                continue
            if ch == "`":
                break
            inner.append(ch)
            j += 1
        if j >= self.n:
            raise ParseError("unterminated backtick: inside double quotes a backquote runs a command — "
                             "put the pattern in single quotes, or use the Grep tool")
        self.i = j + 1
        w.substs.append(Lexer("".join(inner), self.env, self.budget).parse())
        buf.append(DYN)
        w.dynamic = True
        w.split = w.split or not in_dq


def expansions_in(text, env=None, budget=None):
    """What an unquoted heredoc body runs and assigns when it expands, as a word that holds it."""
    w = Word()
    budget = [0, 0, True] if budget is None else budget
    runs = "$(" in text or "`" in text
    if runs or "$" in text:
        try:
            Lexer(text, env, budget)._read_dq(w, [], None)
        except ParseError:
            if runs:
                raise               # what can't be read is not ignored
            w.gives.append((None, ""))
            budget[2] = False
    return w


def parse_command(text, env=None, budget=None):
    """The segments of `text`. A NUL can't reach a shell in an argument; a CRLF line end (and
    a carriage return that ends the text) is read as a line end — any other carriage return is
    an ordinary word character, as in bash and zsh. Only ParseError leaves the lexer."""
    text = text.replace("\x00", "").replace("\r\n", "\n")
    if text.endswith("\r"):
        text = text[:-1]
    try:
        return Lexer(text, env, budget).parse()
    except RuntimeError:            # RecursionError: nested deeper than the interpreter's stack
        raise ParseError("nested too deep")


# ── the expansions an approval may rest on ────────────────────────────────────
# A call is approved without asking only when each of its expansions is one of these, which give a
# text and do nothing else in bash and in zsh: `$NAME`, `$1`, `$?`…; `${NAME}`, `${#NAME}`, `${NAME[1]}`,
# `${NAME[@]}`; a default, an alternative, an error text, a removed or replaced pattern written in
# plain characters, `$NAME` and `${NAME}`; `${NAME:0:7}` in digits; `$(…)`, judged like the call; and
# `$((…))` over digits, `$?`, `$#`, `${#NAME}` and a `$(…)` that prints a number — no name: a variable's
# text is evaluated there. The lexer marks a call that holds any other one (Lexer.odd): what is not
# listed is not approved. A form is added here with what it does in both shells, never one refused.
_REF = r"\$[A-Za-z_][A-Za-z0-9_]*(?![A-Za-z0-9_\[])|\$\{[A-Za-z_][A-Za-z0-9_]*\}"
_LIT = r"[A-Za-z0-9_./@%+,:=~*? -]"
_WORD = r"(?:%s|%s)*" % (_LIT, _REF)
_PAT = r"(?:%s|[\[\]!^\"]|%s)*" % (_LIT, _REF)
_SUB = r"\[(?:-?[0-9]+|[@*])\]"
PLAIN_SUBSCRIPT_RE = re.compile(_SUB + r"\Z")
PLAIN_BRACE_RE = re.compile(
    r"(?:[#?$!]|#?(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*])(?:%s)?|"
    r"(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*])(?:%s)?"
    r"(?::?[-+?](?:%s|\"%s\"|'%s*')|(?:##?|%%%%?|//?[#%%]?)%s|:(?: ?-?[0-9]+)?(?::-?[0-9]+)?|\^\^?|,,?))\Z"
    % (_SUB, _SUB, _WORD, _WORD, _LIT, _PAT))
PLAIN_NUMBER_RE = re.compile(r"\$(?:[?#$]|\{(?:[?#$]|#[A-Za-z_][A-Za-z0-9_]*(?:\[[@*]\])?)\})\Z")
PLAIN_MATH_RE = re.compile(r"[\s0-9()+\-*/%&|^~?:,<>!=]*\Z")


# A line continuation is removed before the shell reads its tokens: after a blank it only goes on with the
# command; glued to something it can make one (`<\<newline>(cmd)`, `*\<newline>(e:'cmd':)`, `&\<newline>&`).
GLUED_LINE_RE = re.compile(r"(?<![ \t])\\\n")
CUT_DOLLAR_RE = re.compile(r"\$[@*#?$!-]?\\\n")


def parse_plain(text):
    """(the segments of `text`, whether every expansion in it is plain)."""
    budget = [0, 0, True]
    segs = parse_command(text, None, budget)
    return segs, budget[2] and not GLUED_LINE_RE.search(text)


def plain_math(s, start, end, cuts):
    """Is the expression `s[start:end]` made of digits, operators and numbers alone? `cuts`: its
    expansions."""
    out, at = [], start
    for a, b, substs in cuts:
        text = s[a:b]
        if not (PLAIN_NUMBER_RE.match(text) or text.startswith("$((")      # (that one is judged on its own)
                or (text[:2] == "$(" or text[:1] == "`") and len(substs) == 1 and prints_number(substs[0])):
            return False
        out += [s[at:a], "0"]
        at = b
    return bool(PLAIN_MATH_RE.match("".join(out) + s[at:end]))


def prints_number(segs):
    """Does the command list print integers and nothing else — each of its pipelines ends with
    `wc -l` (one count, of its input), `grep -c`, `date +%s`, `git rev-list --count` or `echo 0`?"""
    fed = None                  # does what the pipe brings hold integers only?
    for s in segs:
        num = number_seg(s, fed)
        if s.sep in ("|", "|&"):
            fed = num and s.sep == "|"
        elif not num or s.sep == "&":
            return False
        else:
            fed = None
    return bool(segs) and segs[-1].sep not in ("|", "|&")


GIT_COUNT_OPTS = {"--count", "--all", "--no-merges", "--merges", "--first-parent"}


def number_seg(s, fed):
    if s.subshell or s.funcdef or s.maths or any(w.dynamic or w.glob for w in s.words):
        return False
    for r in s.redirs:
        if not (r.op == "<" and r.fd is None
                or r.op == ">" and r.fd == "2" and r.target.value == "/dev/null" and not r.target.dynamic):
            return False
    v = [w.value for w in s.words]
    name, args = v[0] if v else "", v[1:]
    if name == "echo":
        return len(args) == 1 and args[0].isdigit()
    if name == "wc":
        return len(args) == 1 and args[0] in ("-l", "-c", "-w", "-m")
    if name == "date":
        return len(args) == 1 and re.match(r"\+(?:%[YmdHMSsju]|[0-9])+\Z", args[0]) is not None
    if name == "grep":
        k = 0
        while k < len(args) and re.match(r"-[ciEFvwx]+\Z", args[k]):
            k += 1
        rest = args[k:]
        return any("c" in a for a in args[:k]) and 1 <= len(rest) <= 2 and not any(a.startswith("-") for a in rest)
    if name == "tr":
        return bool(fed) and len(args) == 2 and args[0] == "-d"
    if name == "git":
        if args[:1] == ["-C"]:
            args = args[2:]
        opts = [a for a in args[1:] if a.startswith("-")]
        return args[:1] == ["rev-list"] and "--count" in opts and set(opts) <= GIT_COUNT_OPTS
    return False


def number_word(w):
    """Is the word one integer, written out or printed by an expansion?"""
    if not w.dynamic:
        return re.match(r"-?[0-9]+\Z", w.value) is not None
    raw = w.raw[1:-1] if len(w.raw) > 1 and w.raw[0] == w.raw[-1] == '"' else w.raw
    if w.value != DYN:
        return False
    if PLAIN_NUMBER_RE.match(raw) or raw.startswith("$(("):
        return True
    return (raw.startswith("$(") or raw.startswith("`")) and len(w.substs) == 1 and prints_number(w.substs[0])


# ── command normalisation ────────────────────────────────────────────────────
ASSIGN_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*)(?:\[[^\]]*\])?\+?=")   # `a=`, `a+=`, `a[0]=`
RESERVED_SKIP = {"if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "time"}
RESERVED_HEADER = {"for", "case", "select", "function", "done", "fi", "esac", "in", "}"}
GIT_ENV_VARS = {"GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE"}
SHELLS = {"sh", "bash", "zsh", "dash", "ksh", "ash", "mksh", "fish", "yash", "posh",
          "rbash", "rzsh", "rksh", "csh", "tcsh"}
INTERP_RE = re.compile(r"^(python[0-9.]*|pythonw|pyw?|pypy[0-9.]*|node|nodejs|perl[0-9.]*|ruby|php|deno|bun)$")
# Interpreters that run a TypeScript/JavaScript file given as their first argument.
SCRIPT_INTERPS = {"tsx", "ts-node", "ts-node-esm"}


def cmd_name(v):
    b = fold(v.replace("\\", "/").rsplit("/", 1)[-1])
    if b.endswith(".exe"):
        b = b[:-4]
    return b


def is_assignment(w):
    return bool(ASSIGN_RE.match(w.raw))


def assigned_word(w):
    """The value of the assignment word `w` (`NAME=value`), as a word; None when the word
    assigns something else than one plain value (`a[0]=…`, `a+=…`, a name built at run time)."""
    name, eq, val = w.value.partition("=")
    if not eq or not re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", name):
        return None
    t = Word(val, w.raw[len(name) + 1:] if w.raw.startswith(name + "=") else w.raw)
    t.dynamic = w.dynamic
    t.substs = w.substs
    t.split = w.split
    t.glob = w.glob
    return t


# Variables that say something about the output and nothing else: no program, code or file is chosen by one
HARMLESS_VAR_RE = re.compile(r"^(LC_[A-Z]+|LANG|LANGUAGE|TZ|NO_COLOR|FORCE_COLOR|COLUMNS|TERM|CI)=")
HARMLESS_VALUE_RE = re.compile(r"^(?:[A-Za-z0-9_][A-Za-z0-9_.,:@+/-]*)?$")


def harmless_assign(text):
    """Is `NAME=value` one of them with a plain value (`CI=1`, `LC_ALL=en_US.UTF-8`) — not a path?"""
    val = text.partition("=")[2]
    return bool(HARMLESS_VAR_RE.match(text) and HARMLESS_VALUE_RE.match(val)) and ".." not in val


MATH_TESTS = {"-eq", "-ne", "-lt", "-le", "-gt", "-ge"}
# The builtins that take a variable's name, and those that declare one
NAMING = {"read", "unset", "getopts", "mapfile", "readarray", "export", "declare", "typeset", "local", "readonly",
          "integer", "float"}
PRINTF_CONV_RE = re.compile(r"%(?:%|[-+ #0']*(\*|[1-9]\d*)?(?:\.(\*|\d+)?)?[hlLjzt]*([A-Za-z(]))")


def seg_math(seg):
    """(the expressions a command's words run, math_text; the (variable, text) pairs they set) —
    the `((…))` just before it included."""
    maths, gives = list(seg.maths), []
    for p in list(seg.words) + [r.target for r in seg.redirs] + seg.heredocs:
        maths += p.maths
        gives += p.gives
    return maths, gives


def printf_parts(args):
    """(the word that names the variable of `printf -v`, or None; the format; the operands)."""
    var, a = None, list(args)
    if a and not a[0].dynamic and a[0].value.startswith("-v"):
        var, a = (a[1:2] or [None])[0] if a[0].value == "-v" else static_word(a[0].value[2:]), \
            a[2 if a[0].value == "-v" else 1:]
    if a and a[0].value == "--":
        a = a[1:]
    return var, a[0] if a else None, a[1:]


def command_math(name, args):
    """The words of the builtin `name` it reads as expressions: `let`, `declare -i`, a number for
    `test` or `printf`, the subscript of a variable it is given — in bash or in zsh."""
    vals = [w.value for w in args]
    out, named = [], []
    if name == "let":
        out = vals
    elif name in ("test", "[", "[["):
        for k, v in enumerate(vals):
            if v in MATH_TESTS:
                out += vals[max(k - 1, 0):k] + vals[k + 1:k + 2]
            elif v == "-t":
                out += vals[k + 1:k + 2]
            elif v == "-v":
                named += vals[k + 1:k + 2]
    elif name == "printf":
        var, fmt, rest = printf_parts(args)
        named = [var.value] if var is not None else []
        rest = [w.value for w in rest]
        if fmt is not None and (fmt.dynamic or re.search(r"%\d+\$", fmt.value)):
            out = rest
        elif fmt is not None:
            number = []
            for m in PRINTF_CONV_RE.finditer(fmt.value):
                if m.group(3):
                    number += [True] * (m.group(1), m.group(2)).count("*") + [m.group(3) in "diouxXeEfFgGaA("]
            out = [v for k, v in enumerate(rest) if number and number[k % len(number)]]
    elif name in NAMING:
        named = vals
        if name in ("integer", "float") or any(re.match(r"^-[A-Za-z]*[iEF]", v) for v in vals):
            out = [v.partition("=")[2] for v in vals if "=" in v]
    for v in named:
        k = v.find("[")
        if k > 0 and VAR_NAME_RE.match(v[:k]):
            out.append(v[k + 1:closing(v, k)])
    return out


# (a width starts with no `0`: that is a flag. Read both ways, `%0A` repeated doubled the time at each one)
PRINTF_PLAIN_RE = re.compile(r"(?:[^%]|%(?:%|[-+ #0']*(?:[1-9][0-9]*)?(?:\.[0-9]*)?(?:hh?|ll?|[jzt])?[sbcqdiouxXeEfFgGaA]))*\Z", re.S)
PRINTF_ONE_RE = re.compile(r"%[-+ #0'0-9.hljzt]*([A-Za-z])")
TEST_UNARY = {"-" + flag for flag in "nzfdesrwxLhpSbcgkuGON"}
TEST_BINARY = {"=", "==", "!=", "<", ">", "=~", "-nt", "-ot", "-ef"}


def plain_builtin(name, args):
    """Does the builtin `name` only read its words? Some evaluate one as an expression (`[ x -eq 1 ]`,
    `printf %d x`, `test -v 'a[…]'`), or give a variable a value (`printf -v`, `%n`): approved are the
    forms written out below. True for any other command."""
    if name == "printf":
        a = args[1:] if args and args[0].value == "--" and not args[0].dynamic else args
        if not a or a[0].dynamic or a[0].glob or (a is args and a[0].value.startswith("-")):
            return False
        fmt = a[0].value
        # (the format is read again for the operands left over; an unquoted expansion may be several)
        takes = [c not in "sbcq" for c in PRINTF_ONE_RE.findall(fmt.replace("%%", ""))]
        return PRINTF_PLAIN_RE.match(fmt) is not None and (not any(takes) or all(
            number_word(w) or not (takes[k % len(takes)] or w.split or w.glob or w.alts) for k, w in enumerate(a[1:])))
    if name in ("test", "[", "[["):
        return plain_test(name, args)
    if name in NAMING:
        return name in ("export", "readonly", "declare", "typeset", "local") and not any(
            w.elems is not None or not re.match(r"(?:-[gprx]+|[A-Za-z_][A-Za-z0-9_]*(?:=.*)?)\Z", w.raw, re.S) for w in args)
    return name != "let"


def plain_test(name, args):
    a = list(args)
    if name != "test":
        a = a[:-1]                      # its `]`
    if name != "[[" and any(w.glob or (w.dynamic and w.split and not number_word(w)) for w in a):
        return False                    # (several words, an operator among them)
    joins = {"&&", "||", "(", ")"} if name == "[[" else {"-a", "-o"}
    parts = [[]]
    for w in a:
        if not w.dynamic and not w.quoted and w.value in joins:
            parts.append([])
        else:
            parts[-1].append(w)
    if name != "[[" and len(parts) > 1 and any(w.dynamic for w in a):
        return False                    # (`-a` may be an operand there)
    for p in parts:
        while p and p[0].value == "!" and not p[0].dynamic:
            p = p[1:]
        ops = [None if w.dynamic else w.value for w in p]
        if len(p) <= 1 or len(p) == 2 and ops[0] in TEST_UNARY or len(p) == 3 and ops[1] in TEST_BINARY:
            continue
        if len(p) == 2 and (ops[0] == "-t" and number_word(p[1])
                            or ops[0] == "-v" and VAR_NAME_RE.match(p[1].value)):
            continue
        if len(p) == 3 and ops[1] in MATH_TESTS and number_word(p[0]) and number_word(p[2]):
            continue
        return False
    return True


def is_flag_word(w):
    v = w.value
    return (not w.dynamic) and len(v) > 1 and v.startswith("-") and v != "--"


# ── what runs in front of the command ─────────────────────────────────────────
# One table per wrapper: (short options that take a value, long options that take a value,
# short flags, long flags, operands before the command). The command position is established
# from the table, never guessed: an option that is not in it makes the result `uncertain`, and
# the caller then trusts no word as "the command" (it looks at every later word).
PREFIX_OPTS = {
    "command": ("", (), "pvV", (), 0),
    "builtin": ("", (), "", (), 0),
    "exec": ("a", (), "cl", (), 0),
    "nice": ("n", ("adjustment",), "0123456789", (), 0),
    "time": ("of", ("output", "format"), "pvaqhl", ("portability", "verbose", "append", "quiet"), 0),
    "sudo": ("ugCDhprtUTR", ("user", "group", "close-from", "chdir", "host", "prompt", "role",
                             "type", "other-user", "command-timeout", "chroot"),
             "AbEeHiKklnPSsVvBN", ("askpass", "background", "preserve-env", "edit", "set-home",
                                   "login", "remove-timestamp", "reset-timestamp", "list",
                                   "non-interactive", "preserve-groups", "stdin", "shell",
                                   "validate", "bell", "no-update"), 0),
    "doas": ("uCa", (), "nsL", (), 0),
    "nohup": ("", (), "", (), 0),
    "setsid": ("", (), "cfw", ("ctty", "fork", "wait"), 0),
    "chronic": ("", (), "ve", (), 0),
    "unbuffer": ("", (), "p", (), 0),
    "caffeinate": ("tw", (), "dimsu", (), 0),
    "ionice": ("cnpPu", ("class", "classdata", "pid", "pgid", "uid"), "t", ("ignore",), 0),
    "stdbuf": ("ioe", ("input", "output", "error"), "", (), 0),
    "timeout": ("sk", ("signal", "kill-after"), "vpf", ("preserve-status", "foreground", "verbose"), 1),
    # zsh precommand modifiers
    "noglob": ("", (), "", (), 0),
    "nocorrect": ("", (), "", (), 0),
    "-": ("", (), "", (), 0),
    "repeat": ("", (), "", (), 1),
}
PREFIX_NAMES = set(PREFIX_OPTS) | {"env", "coproc"}
ENV_LONG_FLAGS = {"ignore-environment", "null", "debug", "block-signal", "default-signal",
                  "ignore-signal", "list-signal-handling"}
ENV_NAME_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


class Prefix(object):
    """What `command_prefix` found in front of a command."""
    __slots__ = ("argv", "assigns", "env_s", "env_rest", "relocated", "lookup", "names",
                 "uncertain", "shell", "login", "values", "chdirs", "env_clear", "env_unset")

    def __init__(self):
        self.argv = []          # the command and its arguments
        self.assigns = []       # names assigned in front of it (`A=1 cmd`, `env A=1 cmd`)
        self.env_s = None       # the string of `env -S`, which env splits into a command…
        self.env_rest = []      # …and the words after it, which it appends
        self.relocated = False  # `env -C dir`: the command runs somewhere else
        self.lookup = False     # `command -v name`: nothing runs
        self.names = []         # the wrappers seen, in order
        self.uncertain = False  # an option no table knows: the command position is a guess
        self.shell = None       # `sudo -s cmd…` / `sudo -i cmd…`: words a shell runs as one line
        self.login = False      # …`-i`: from the target user's home
        self.values = {}        # name -> the word assigned to it in front of the command
        self.chdirs = []        # the directories of `env -C dir`, in order (None: not given)
        self.env_clear = False  # `env -i`, `env -`: the command starts from an empty environment
        self.env_unset = []     # the words of `env -u NAME` (None: not given)


def _is_reserved(w):
    return not w.quoted and not w.dynamic and w.value in RESERVED_SKIP


def _skip_options(words, i, spec, res, seen):
    """The index after the options (and operands) of a wrapper whose table is `spec`."""
    vshort, vlong, fshort, flong, operands = spec
    n = len(words)
    while i < n:
        w = words[i]
        v = w.head if w.dynamic else w.value
        if not v.startswith("-") or v == "-":
            break
        if w.dynamic:
            res.uncertain = True    # an option built at run time: a flag, or a flag and its value
            i += 1
            continue
        if v == "--":
            i += 1
            break
        if v.startswith("--"):
            name, eq, _ = v[2:].partition("=")
            seen.add(name)
            if name in vlong:
                i += 1 if eq else 2
                continue
            if name not in flong:
                res.uncertain = True
            i += 1
            continue
        j = 1
        takes_next = False
        while j < len(v):
            c = v[j]
            if c in vshort:
                takes_next = j + 1 == len(v)     # `-u root`; in `-uroot` the value is attached
                break
            seen.add(c)
            if c not in fshort:
                res.uncertain = True
            j += 1
        i += 2 if takes_next else 1
    for _ in range(operands):
        if i < n:
            i += 1
    return i


def command_prefix(words):
    """Establish the command position: drop `VAR=val`, `env …`, `command`, `sudo`, `time -p`,
    `coproc`, zsh's `noglob`/`nocorrect`/`-`, … in front of the real command. Returns a Prefix."""
    res = Prefix()
    i = 0
    n = len(words)
    while i < n:
        while i < n and is_assignment(words[i]):
            res.assigns.append(ASSIGN_RE.match(words[i].raw).group(1))
            res.values[res.assigns[-1]] = assigned_word(words[i])
            i += 1
        if i >= n or words[i].dynamic:
            break
        name = cmd_name(words[i].value)
        if name not in PREFIX_NAMES:
            break
        res.names.append(name)
        i += 1
        if name == "env":
            while i < n:
                w = words[i]
                v = w.value
                h = w.head
                if not h.startswith("-") and "=" in h[1:]:
                    # env's own argument: any `name=value`, however it is quoted
                    if ENV_NAME_RE.match(h.split("=", 1)[0]):
                        res.assigns.append(h.split("=", 1)[0])
                        res.values[res.assigns[-1]] = assigned_word(w)
                    i += 1
                    continue
                if w.dynamic:
                    if h.startswith("-"):
                        res.uncertain = True
                        i += 1
                        continue
                    break
                if v == "-":                    # the same as -i
                    res.env_clear = True
                    i += 1
                    continue
                if v == "--":
                    i += 1
                    break
                if v.startswith("--"):
                    opt, eq, val = v[2:].partition("=")
                    if opt == "split-string":
                        res.env_s = static_word(val) if eq else (words[i + 1] if i + 1 < n else None)
                        res.env_rest = words[i + (1 if eq else 2):]
                        return res
                    if opt and "ignore-environment".startswith(opt):
                        res.env_clear = True
                    if opt in ("unset", "argv0", "chdir"):
                        if opt == "unset":
                            res.env_unset.append(static_word(val) if eq else
                                                 (words[i + 1] if i + 1 < n else None))
                        if opt == "chdir":
                            res.relocated = True
                            res.chdirs.append(static_word(val) if eq else
                                              (words[i + 1] if i + 1 < n else None))
                        i += 1 if eq else 2
                        continue
                    if opt not in ENV_LONG_FLAGS:
                        res.uncertain = True
                    i += 1
                    continue
                if v.startswith("-"):
                    j = 1
                    takes_next = False
                    while j < len(v):
                        c = v[j]
                        if c == "S":            # anywhere in a cluster: `-iS 'cmd …'`
                            rest = v[j + 1:]
                            res.env_s = static_word(rest) if rest else (words[i + 1] if i + 1 < n else None)
                            res.env_rest = words[i + (1 if rest else 2):]
                            return res
                        if c == "i":
                            res.env_clear = True
                        if c in "uCPa":
                            takes_next = j + 1 == len(v)
                            if c == "u":
                                res.env_unset.append((words[i + 1] if i + 1 < n else None)
                                                     if takes_next else static_word(v[j + 1:]))
                            if c == "C":
                                res.relocated = True
                                res.chdirs.append((words[i + 1] if i + 1 < n else None)
                                                  if takes_next else static_word(v[j + 1:]))
                            break
                        if c not in "i0v":
                            res.uncertain = True
                        j += 1
                    i += 2 if takes_next else 1
                    continue
                break
            continue
        if name == "coproc":
            # bash: `coproc NAME { …; }` names it only before a compound command
            if i + 1 < n and _is_reserved(words[i + 1]):
                i += 1
            while i < n and _is_reserved(words[i]):
                i += 1
            continue
        seen = set()
        i = _skip_options(words, i, PREFIX_OPTS[name], res, seen)
        if name in ("command", "builtin") and seen & {"v", "V"}:
            res.lookup = True
            return res
        if name in ("sudo", "doas") and seen & {"s", "i", "shell", "login"} and i < n:
            res.shell = words[i:]
            res.login = bool(seen & {"i", "login"})
            return res
        if name == "time":
            while i < n and _is_reserved(words[i]):     # `time { …; }`, `time ! cmd`
                i += 1
    res.argv = words[i:]
    return res


def strip_prefixes(words):
    """`command_prefix` as (argv, assigned names, env -S string or None, relocated, lookup_only)."""
    res = command_prefix(words)
    if res.env_s is not None or res.lookup or res.shell is not None:
        return [], res.assigns, res.env_s, res.relocated, res.lookup
    return res.argv, res.assigns, res.env_s, res.relocated, res.lookup


# ══ core/hooks/gate/options.py ═══════════════════════════════════════════════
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


# ══ core/hooks/gate/git.py ═══════════════════════════════════════════════════
# ── git ──────────────────────────────────────────────────────────────────────
GIT_GLOBAL_WITH_ARG = {"-c", "-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix",
                       "--config-env", "--list-cmds", "--attr-source"}
GIT_BUILTINS = set("""add am annotate apply archive bisect blame branch bugreport bundle
cat-file check-attr check-ignore check-mailmap check-ref-format checkout checkout-index cherry
cherry-pick citool clean clone column commit commit-graph commit-tree config count-objects
credential describe diagnose diff diff-files diff-index diff-tree difftool fast-export
fast-import fetch fetch-pack filter-branch fmt-merge-msg for-each-ref for-each-repo
format-patch fsck gc get-tar-commit-id grep gui hash-object help hook index-pack init
instaweb interpret-trailers log ls-files ls-remote ls-tree mailinfo mailsplit maintenance
merge merge-base merge-file merge-index merge-tree mergetool mktag mktree multi-pack-index mv
name-rev notes pack-objects pack-refs patch-id prune prune-packed pull push range-diff
read-tree rebase reflog remote repack replace replay request-pull rerere reset restore
rev-list rev-parse revert rm scalar send-email send-pack shortlog show show-branch show-index
show-ref sparse-checkout stage stash status stripspace submodule switch symbolic-ref tag
unpack-file unpack-objects update-index update-ref update-server-info var verify-commit
verify-pack verify-tag version whatchanged worktree write-tree lfs""".split())

PUSH_LONG = ["all", "branches", "mirror", "delete", "tags", "dry-run", "porcelain", "force",
             "force-with-lease", "no-force-with-lease", "force-if-includes",
             "no-force-if-includes", "recurse-submodules", "no-recurse-submodules", "thin",
             "no-thin", "quiet", "verbose", "progress", "no-progress", "prune", "no-prune",
             "verify", "no-verify", "follow-tags", "no-follow-tags", "signed", "no-signed",
             "atomic", "no-atomic", "push-option", "repo", "set-upstream", "receive-pack",
             "exec", "ipv4", "ipv6"]
PUSH_LONG_WITH_ARG = {"push-option", "repo", "receive-pack", "exec", "recurse-submodules"}
FORCE_LONG = {"force", "force-with-lease", "force-if-includes"}
# The options of the subcommands whose arguments the default-branch floor reads, as `git <sub>
# -h` lists them (git 2.54): which take a value decides which word is the revision or branch.
GIT_SPECS = {sub: OptSpec(text) for sub, text in {
    "merge": "n stat summary compact-summary log? squash commit e|edit cleanup= ff ff-only "
             "rerere-autoupdate verify-signatures s|strategy= X|strategy-option= m|message= "
             "F|file= into-name= v|verbose q|quiet abort quit continue "
             "allow-unrelated-histories progress S?|gpg-sign? autostash overwrite-ignore signoff "
             "no-verify verify",
    "rebase": "onto= keep-base no-verify verify q|quiet v|verbose n|no-stat stat trailer= "
              "signoff committer-date-is-author-date reset-author-date C= ignore-whitespace "
              "whitespace= f|force-rebase no-ff ff continue skip abort quit edit-todo "
              "show-current-patch apply m|merge i|interactive rerere-autoupdate empty= "
              "autosquash update-refs S?|gpg-sign? autostash x|exec= r|rebase-merges? fork-point "
              "s|strategy= X|strategy-option= root reschedule-failed-exec reapply-cherry-picks",
    "cherry-pick": "quit continue abort skip cleanup= n|no-commit commit e|edit s|signoff "
                   "m|mainline= rerere-autoupdate strategy= X|strategy-option= S?|gpg-sign? x ff "
                   "allow-empty allow-empty-message keep-redundant-commits empty= stdin",
    "reset": "q|quiet no-refresh refresh mixed soft hard merge keep recurse-submodules? p|patch "
             "auto-advance U|unified= inter-hunk-context= N|intent-to-add pathspec-from-file= "
             "pathspec-file-nul",
    "pull": "v|verbose q|quiet progress recurse-submodules? r|rebase? n stat compact-summary "
            "log? signoff? squash commit edit cleanup= ff ff-only verify verify-signatures "
            "autostash s|strategy= X|strategy-option= S?|gpg-sign? allow-unrelated-histories all "
            "a|append upload-pack= f|force t|tags p|prune j|jobs? dry-run k|keep depth= "
            "shallow-since= shallow-exclude= deepen= unshallow update-shallow refmap= "
            "o|server-option= 4|ipv4 6|ipv6 negotiation-tip= show-forced-updates set-upstream",
    "fetch": "v|verbose q|quiet all set-upstream a|append atomic upload-pack= f|force "
             "m|multiple t|tags n j|jobs= prefetch p|prune P|prune-tags recurse-submodules? "
             "dry-run porcelain write-fetch-head k|keep u|update-head-ok progress depth= "
             "shallow-since= shallow-exclude= deepen= unshallow refetch update-shallow refmap= "
             "o|server-option= 4|ipv4 6|ipv6 negotiation-tip= negotiate-only filter= "
             "auto-maintenance auto-gc show-forced-updates write-commit-graph stdin "
             "recurse-submodules-default= submodule-prefix=",
    "branch": "v|verbose q|quiet t|track? u|set-upstream-to= unset-upstream color? r|remotes "
              "contains= no-contains= abbrev? a|all d|delete D m|move M omit-empty c|copy C "
              "l|list show-current create-reflog edit-description f|force merged= no-merged= "
              "column? sort= points-at= i|ignore-case recurse-submodules format=",
    "checkout": "b= B= l guess overlay auto-advance q|quiet recurse-submodules? progress "
                "m|merge conflict= d|detach t|track? f|force orphan= overwrite-ignore "
                "ignore-other-worktrees 2|ours 3|theirs p|patch U|unified= inter-hunk-context= "
                "ignore-skip-worktree-bits pathspec-from-file= pathspec-file-nul",
    "switch": "c|create= C|force-create= guess discard-changes q|quiet recurse-submodules? "
              "progress m|merge conflict= d|detach t|track? f|force orphan= overwrite-ignore "
              "ignore-other-worktrees",
    "update-ref": "m= d no-deref deref z stdin create-reflog 0|batch-updates",
    "symbolic-ref": "q|quiet d|delete short recurse m=",
    "worktree add": "b= B= f|force d|detach checkout lock reason= orphan guess-remote track "
                    "q|quiet relative-paths",
}.items()}
# `-c <key>=…` (or GIT_CONFIG_*) on one of these decides where a push lands
# (the keys that do — `branch.autosetuprebase`, `push.autoSetupRemote`, `remote.origin.fetch`
# do not; `push.default` is read for what it says, see eval_push)
PUSH_CONFIG_RE = re.compile(r"^(push\.default$|remote\.pushdefault$|remote\..*\.(push|url|pushurl|mirror)$|"
                            r"branch\..*\.(merge|remote|pushremote)$|url\.|include(if)?\.)", re.I)
# a config the gate cannot read decides what an unknown `git <word>` is (an alias)
HIDDEN_CONFIG_RE = re.compile(r"^include(if)?\.", re.I)
PUSH_DEFAULT_PLAIN = ("current", "simple", "nothing")
# the environment's way to give git a config (not GIT_CONFIG_NOSYSTEM, which gives none)
GIT_CONFIG_ENV_RE = re.compile(r"^GIT_CONFIG(_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS|GLOBAL|SYSTEM))?$")
# `git config` forms that only read
CONFIG_READS = {"--get", "--get-all", "--get-regexp", "--get-urlmatch", "--get-color",
                "--get-colorbool", "-l", "--list", "--show-origin", "--show-scope", "--name-only"}
BRANCH_SUBST_RE = re.compile(
    r'^"?\$\(\s*git\s+(branch\s+--show-current|rev-parse\s+--abbrev-ref\s+HEAD|'
    r'symbolic-ref\s+(-q\s+)?--short\s+(-q\s+)?HEAD|branch\s+--show)\s*\)"?$')


class GitInv(object):
    def __init__(self):
        self.sub = None
        self.sub_index = None
        self.args = []
        self.relocated = False     # -C / --git-dir / --work-tree
        self.places = []           # [(option, Word)] for each of them, in order
        self.dynamic_global = False
        self.c_aliases = {}        # `-c alias.<name>=…`, by lower-case name
        self.config = {}           # every `-c <key>=<value>`, by lower-case key
        self.push_config = False   # `-c`/`--config-env` on push.*, remote.*, branch.*, url.*
        self.hidden_config = False  # a config from a file or a variable the gate does not read


def parse_git(args):
    g = GitInv()
    i = 0
    while i < len(args):
        w = args[i]
        if w.dynamic:
            g.dynamic_global = True
            return g
        v = w.value
        if v == "-C":
            g.relocated = True
            if i + 1 < len(args):
                g.places.append(("-C", args[i + 1]))
            i += 2
            continue
        if v == "-c":
            if i + 1 < len(args) and not args[i + 1].dynamic:
                kv = args[i + 1].value
                k, _, val = kv.partition("=")
                k = k.lower()               # section and variable names ignore case
                if k.startswith("alias."):
                    g.c_aliases[k[6:]] = val
                g.config[k] = val
                if PUSH_CONFIG_RE.match(k) and not (k == "push.default"
                                                    and val.strip().lower() in PUSH_DEFAULT_PLAIN):
                    g.push_config = True
                if HIDDEN_CONFIG_RE.match(k):
                    g.hidden_config = True
            elif i + 1 < len(args) and PUSH_CONFIG_RE.match(args[i + 1].head):
                g.push_config = True
            elif i + 1 < len(args) and not args[i + 1].head:
                g.push_config = True        # `-c "$X"`: any key
                g.hidden_config = True
            i += 2
            continue
        if v == "--config-env" or v.startswith("--config-env="):
            kv = v.split("=", 1)[1] if "=" in v else (args[i + 1].head if i + 1 < len(args) else "")
            if PUSH_CONFIG_RE.match(kv) or not kv:
                g.push_config = True
            if kv.lower().startswith("alias.") or HIDDEN_CONFIG_RE.match(kv) or not kv:
                g.hidden_config = True
            i += 1 if "=" in v else 2
            continue
        if v in ("--git-dir", "--work-tree"):
            g.relocated = True
            if i + 1 < len(args):
                g.places.append((v, args[i + 1]))
            i += 2
            continue
        if v.startswith("--git-dir=") or v.startswith("--work-tree="):
            g.relocated = True
            opt, _, val = v.partition("=")
            g.places.append((opt, static_word(val)))
            i += 1
            continue
        if v in GIT_GLOBAL_WITH_ARG:
            i += 2
            continue
        if v.startswith("-"):
            i += 1
            continue
        g.sub = v
        g.sub_index = i
        g.args = args[i + 1:]
        break
    return g


def resolve_long(name, table):
    if name in table:
        return [name]
    return [o for o in table if o.startswith(name)] if name else []


class PushInfo(object):
    def __init__(self):
        self.force = False        # a force flag (-f, --force*, abbreviations)
        self.delete = False       # --delete / -d
        self.mirror = False
        self.all = False
        self.tags = False
        self.plus_ref = False     # +refspec
        self.colon_delete = False  # :dst refspec
        self.wild = False         # an argument computed at run time
        self.flags = set()
        self.positionals = []
        self.repo = None

    @property
    def force_like(self):
        return (self.force or self.delete or self.mirror or self.plus_ref or self.colon_delete)

    @property
    def delete_like(self):
        return self.delete or self.colon_delete or self.mirror


def analyze_push_args(args):
    pi = PushInfo()
    i = 0
    end_opts = False
    prev_takes_value = False
    while i < len(args):
        w = args[i]
        v = w.value
        if w.dynamic:
            h = w.head
            if not end_opts and h.startswith("--") and "=" in h:
                name = h[2:].split("=", 1)[0]
                c = resolve_long(name, PUSH_LONG)
                if FORCE_LONG.intersection(c):
                    pi.force = True
            elif BRANCH_SUBST_RE.match(w.raw) or (w.raw.startswith('"') and not h.startswith("-")
                                                   and not h.startswith("+") and not w.split):
                # "$(git branch --show-current)" (resolved later) or a quoted "$BRANCH": one
                # word, so not a flag — but its destination is unknown.
                pi.positionals.append(w)
            elif not prev_takes_value:
                pi.wild = True
                pi.positionals.append(w)
            prev_takes_value = False
            i += 1
            continue
        prev_takes_value = False
        if not end_opts and v == "--":
            end_opts = True
            i += 1
            continue
        if not end_opts and v.startswith("--") and len(v) > 2:
            name, eq, _ = v[2:].partition("=")
            cands = resolve_long(name, PUSH_LONG)
            if FORCE_LONG.intersection(cands):
                pi.force = True
            if "delete" in cands:
                pi.delete = True
            if "mirror" in cands:
                pi.mirror = True
            if "all" in cands or "branches" in cands:
                pi.all = True
            if "tags" in cands:
                pi.tags = True
            pi.flags.add("--" + (cands[0] if len(cands) == 1 else name))
            if len(cands) == 1 and cands[0] in PUSH_LONG_WITH_ARG and not eq:
                if cands[0] == "repo" and i + 1 < len(args):
                    pi.repo = args[i + 1]
                prev_takes_value = True
                i += 1
                if i < len(args) and not args[i].dynamic:
                    i += 1
                    prev_takes_value = False
                continue
            i += 1
            continue
        if not end_opts and v.startswith("-") and len(v) > 1:
            rest = v[1:]
            for k, ch in enumerate(rest):
                pi.flags.add("-" + ch)
                if ch == "f":
                    pi.force = True
                elif ch == "d":
                    pi.delete = True
                elif ch == "o":
                    if k == len(rest) - 1:
                        prev_takes_value = True
                        if i + 1 < len(args) and not args[i + 1].dynamic:
                            i += 1
                            prev_takes_value = False
                    break
            i += 1
            continue
        pi.positionals.append(w)
        i += 1
    refs = pi.positionals if pi.repo is not None else pi.positionals[1:]
    for r in refs:
        if not r.dynamic:
            rv = r.value
            if rv.startswith("+"):
                pi.plus_ref = True
                rv = rv[1:]
            if rv.startswith(":") and len(rv) > 1:
                pi.colon_delete = True
            elif rv == ":":
                pi.all = True              # the matching refspec: every branch both sides have
    return pi


def normalize_ref(name, dwim=False):
    """The branch a ref spelling names (`main`, `refs/heads/main`; a pattern such as
    `refs/heads/*` or `refs/*` gives the pattern its branches match), None for another ref.
    `dwim`: where git looks the name up among existing refs (a push destination, a revision),
    `heads/main` is refs/heads/main too."""
    low = fold(name)                       # (`Refs/Heads/main` is the same ref file on a volume
    #                                        that ignores case)
    if low.startswith("refs/heads/"):
        return name[len("refs/heads/"):]
    if dwim and low.startswith("heads/"):
        return name[len("heads/"):]
    if low.startswith("ref"):
        head = low.split("*", 1)[0]
        if "*" in low and "refs/heads/".startswith(head):
            return "*"                     # `refs/*`, `refs/h*`, `ref*`: branches included
        if low.startswith("refs/"):
            return None
    return name


def tracking_ref(name):
    """The branch name of a remote-tracking ref (`refs/remotes/origin/main` gives `main`,
    `refs/remotes/origin/HEAD` gives `HEAD`), None for another ref."""
    m = re.match(r"^refs/remotes/[^/]+/(.+)$", name, re.I)
    return m.group(1) if m else None


def config_write(g):
    """(key, value word or None) when a `git config …` writes a key, else None."""
    pos = [w for w in g.args if not w.head.startswith("-")]
    if pos and not pos[0].dynamic and pos[0].value in ("get", "list", "edit"):
        return None
    if pos and not pos[0].dynamic and pos[0].value in ("set", "unset", "rename-section", "remove-section"):
        pos = pos[1:]
    elif len(pos) < 2 and not any(w.head.startswith("--") for w in g.args):
        return None
    if any(not w.dynamic and w.value in CONFIG_READS for w in g.args) or not pos:
        return None
    return pos[0], (pos[1] if len(pos) > 1 else None)


# ══ core/hooks/gate/config.py ════════════════════════════════════════════════
# ── config ───────────────────────────────────────────────────────────────────
DEFAULT_AGENTS = ["cohorte-review"]


class ConfigError(Exception):
    pass


def _pattern_list(obj, key, warnings, path):
    if key not in obj:
        return []
    v = obj[key]
    if isinstance(v, str):
        warnings.append("%s: `%s` is a string, read as a one-element list" % (path, key))
        v = [v]
    if not isinstance(v, list):
        raise ConfigError("`%s` must be a list of strings (got %s)" % (key, type(v).__name__))
    out = []
    for item in v:
        if not isinstance(item, str):
            raise ConfigError("`%s` must contain only strings (found %s)" % (key, json.dumps(item)))
        if not item.strip():
            warnings.append("%s: empty pattern in `%s` ignored" % (path, key))
            continue
        out.append(item.strip())
    return out


def validate_config(obj, path, warnings):
    if not isinstance(obj, dict):
        raise ConfigError("the top level must be a JSON object")
    cfg = {}
    for key in ("deny", "ask", "ask_on_default_branch"):
        cfg[key] = _pattern_list(obj, key, warnings, path)
    db = obj.get("default_branch")
    if db is not None and not isinstance(db, str):
        raise ConfigError("`default_branch` must be a string")
    cfg["default_branch"] = db.strip() if isinstance(db, str) and db.strip() else None
    sc = obj.get("ship_check", True)
    if isinstance(sc, dict):
        sc = sc.get("enabled", True)
    if not isinstance(sc, bool):
        raise ConfigError("`ship_check` must be true or false")
    cfg["ship_check"] = sc
    pf = obj.get("preflight")
    if pf is None:
        cfg["preflight"] = None
    else:
        if not isinstance(pf, dict):
            raise ConfigError("`preflight` must be an object")
        enabled = pf.get("enabled", False)
        if not isinstance(enabled, bool):
            raise ConfigError("`preflight.enabled` must be true or false")
        agents = pf.get("agents")
        if agents is None:
            agents = list(DEFAULT_AGENTS)
        else:
            if isinstance(agents, str):
                agents = [agents]
            if not isinstance(agents, list) or not all(isinstance(a, str) for a in agents):
                raise ConfigError("`preflight.agents` must be a list of strings")
            agents = [a.strip() for a in agents if a.strip()] or list(DEFAULT_AGENTS)
        age = pf.get("max_age_minutes", 30)
        if age is None:
            age = 30
        if isinstance(age, bool) or not isinstance(age, (int, float)) or age < 0 or age != age:
            raise ConfigError("`preflight.max_age_minutes` must be a number >= 0")
        cfg["preflight"] = {"enabled": enabled, "agents": agents, "max_age_minutes": float(age)}
    return cfg


def git_top_and_common(cwd):
    r = run_git(["rev-parse", "--show-toplevel", "--git-common-dir"], cwd)
    if not r or r[0] != 0:
        return None, None
    lines = r[1].splitlines()
    top = os.path.realpath(lines[0]) if lines and lines[0] else None
    main = None
    if len(lines) > 1 and lines[1]:
        common = lines[1]
        if not os.path.isabs(common):
            common = os.path.join(cwd, common)
        common = os.path.realpath(common)
        if os.path.basename(common) == ".git":
            main = os.path.dirname(common)
    return top, main


def resolve_roots(cwd):
    """Project roots to read config from: the cwd's checkout, $CLAUDE_PROJECT_DIR, and the
    main checkout of a linked worktree — every one that exists, cwd's first."""
    roots = []

    def add(p):
        if p and os.path.isdir(p):
            rp = os.path.realpath(p)
            if rp not in roots:
                roots.append(rp)

    top = main = None
    if cwd and os.path.isdir(cwd):
        top, main = git_top_and_common(cwd)
        if top:
            add(top)
        else:
            d = os.path.realpath(cwd)
            home = os.path.realpath(home_dir())
            while True:
                c = os.path.join(d, ".claude")
                if (os.path.isfile(os.path.join(c, "gate-config.json"))
                        or os.path.isfile(os.path.join(c, "pipeline.json"))):
                    add(d)
                    break
                parent = os.path.dirname(d)
                if parent == d or d == home:
                    break
                d = parent
    env = os.environ.get("CLAUDE_PROJECT_DIR") or ""
    if env:
        add(env)
    add(main)
    return roots, top


# ══ core/hooks/gate/ownership.py ═════════════════════════════════════════════
# ── surface ownership ────────────────────────────────────────────────────────
# A surface implementer (a subagent whose `agent_type` is a `surfaces[].agent` of the
# project's `.claude/profile.json`) may only write under its own `surfaces[].path`, plus
# its `owns_also` and the global `ownership.shared_writable` entries; the frozen contract
# (`contract.path`, `contract.index`) is read-only to it. The lead (no `agent_id` in the
# payload), the fixed cohorte-* agents and unknown agent types are never restricted.
# Inert when profile.json is absent or unreadable, or `ownership.enforce` is false. Only
# targets inside one of the project's checkouts are judged — /dev/null, $TMPDIR, a file
# under ~ are not another surface's tree. Nothing here may raise for a malformed profile:
# hook() turns an exception on a Bash payload into a deny for everyone, the lead included.
OWNERSHIP_OFF = {"false", "no", "off", "0"}
GLOB_CHARS = set("*?[")


def _profile_str(v):
    """A usable profile string: not empty, not a `<placeholder>` left by the template."""
    if not isinstance(v, str):
        return None
    v = v.strip()
    return v if v and not v.startswith("<") else None


def _profile_paths(v):
    if isinstance(v, str):
        v = [v]
    if not isinstance(v, list):
        return []
    out = []
    for e in v:
        e = _profile_str(e)
        if e:
            out.append(e)
    return out


def _nearest_dir(p):
    d = os.path.dirname(p) if not os.path.isdir(p) else p
    while d and not os.path.isdir(d):
        parent = os.path.dirname(d)
        if parent == d:
            return None
        d = parent
    return d or None


class Ownership(object):
    def __init__(self, ctx, agent, mine, surfaces, shared, contract):
        self.ctx = ctx
        self.agent = agent
        self.mine = mine                # [(key, path, owns_also)]
        self.surfaces = surfaces        # [(key, agent, path)] — every surface, for the message
        self.shared = shared
        self.contract = contract
        self._tops = {}

    @classmethod
    def load(cls, ctx, payload):
        """The ownership rules for this payload's agent, or None (not a surface agent, no
        profile, enforcement off). Never raises."""
        try:
            aid, agent = payload.get("agent_id"), payload.get("agent_type")
            if not (isinstance(aid, str) and aid.strip() and isinstance(agent, str) and agent.strip()):
                return None
            prof = None
            for r in ctx.roots:
                p = os.path.join(r, ".claude", "profile.json")
                if os.path.isfile(p):
                    try:
                        with open(p, "r", encoding="utf-8") as fh:
                            prof = json.load(fh)
                    except Exception as e:
                        warn("%s is unreadable (%s) — surface ownership is not enforced until "
                             "`cohorte sync` rewrites it" % (p, e))
                        return None
                    break
            if not isinstance(prof, dict):
                return None
            own = prof.get("ownership")
            own = own if isinstance(own, dict) else {}
            enforce = own.get("enforce", True)
            if enforce is False or (isinstance(enforce, str) and enforce.strip().lower() in OWNERSHIP_OFF):
                return None
            surfaces, mine = [], []
            for s in prof.get("surfaces") if isinstance(prof.get("surfaces"), list) else []:
                if not isinstance(s, dict):
                    continue
                key = _profile_str(s.get("key")) or "?"
                sagent = _profile_str(s.get("agent")) or _profile_str(s.get("key"))
                path = _profile_str(s.get("path"))
                if path:
                    surfaces.append((key, sagent, path))
                if sagent == agent.strip():
                    if not path:
                        warn("surface `%s` has no usable `path` — its agent is not restricted" % key)
                        return None
                    mine.append((key, path, _profile_paths(s.get("owns_also"))))
            if not mine:
                return None
            contract = []
            c = prof.get("contract")
            if isinstance(c, dict) and c.get("enabled") is not False:
                contract = [x for x in (_profile_str(c.get("path")), _profile_str(c.get("index"))) if x]
            return cls(ctx, agent.strip(), mine, surfaces,
                       _profile_paths(own.get("shared_writable")), contract)
        except Exception as e:
            warn("surface ownership skipped: %s: %s" % (type(e).__name__, e))
            return None

    def _top_of(self, path):
        d = _nearest_dir(path)
        if not d:
            return None
        if d not in self._tops:
            top, main = git_top_and_common(d)
            roots = self.ctx.roots
            ok = top and (top in roots or (main and os.path.realpath(main) in roots))
            self._tops[d] = top if ok else None
        return self._tops[d]

    def base_of(self, real):
        """The project checkout `real` lives in (its own linked worktree wins over a main
        checkout that contains it), or None when it is outside every one of them."""
        cands = list(self.ctx.roots)
        top = self._top_of(real)
        if top and top not in cands:
            cands.append(top)
        best = None
        for c in cands:
            if real == c or real.startswith(c.rstrip(os.sep) + os.sep) or self.ctx.under(real, c):
                if best is None or len(c) > len(best):
                    best = c
        return best

    def within(self, rel, real, base, entry, folded=False):
        """`folded`: a pattern is compared as a disk that ignores case does (what must not be missed)."""
        if os.path.isabs(entry):
            e = os.path.realpath(entry)
            return real == e or real.startswith(e.rstrip(os.sep) + os.sep)
        e = entry.replace("\\", "/").strip()
        while e.startswith("./"):
            e = e[2:]
        e = e.rstrip("/") or "."
        if e == ".":
            return True
        if GLOB_CHARS & set(e):
            if folded:
                rel, e = fold(rel), fold(e)
            parts = rel.split("/")
            return any(fnmatch.fnmatchcase("/".join(parts[:k]), e) for k in range(1, len(parts) + 1))
        e = "/".join(x for x in e.split("/") if x not in ("", "."))
        if rel == e or rel.startswith(e + "/"):
            return True
        target = os.path.realpath(os.path.join(base, e))     # the entry is itself a symlink
        # …or the same folder spelled another way (letter case, a firmlink): by identity
        return real == target or real.startswith(target.rstrip(os.sep) + os.sep) \
            or self.ctx.under(real, target)

    def judge(self, path):
        """None when the agent may write `path` (absolute), else the reason it may not."""
        real = os.path.realpath(os.path.normpath(path))
        base = self.base_of(real)
        if base is None:
            return None
        real = self.ctx.spelled_under(real, [base])
        rel = os.path.relpath(real, base).replace(os.sep, "/")
        if rel == "." or rel.startswith("../"):
            return None
        for c in self.contract:
            if self.within(rel, real, base, c, True):
                return ("`%s` is the frozen contract (`contract.path` in PIPELINE.md), read-only for "
                        "surface agents — the lead authors it. If the contract is wrong, stop and say "
                        "so in your handoff instead of changing it" % rel)
        mine = []
        for key, spath, also in self.mine:
            mine.append(spath)
            if self.within(rel, real, base, spath) or any(self.within(rel, real, base, e) for e in also):
                return None
        if any(self.within(rel, real, base, e) for e in self.shared):
            return None
        owner = None
        for key, sagent, spath in self.surfaces:
            if self.within(rel, real, base, spath) and (owner is None or len(spath) > len(owner[2])):
                owner = (key, sagent, spath)
        whose = ("it belongs to surface `%s` (agent `%s`)" % (owner[0], owner[1])
                 if owner else "no surface owns it (it is the lead's)")
        return ("surface ownership — agent `%s` may only write under `%s` (plus its `owns_also` and "
                "`ownership.shared_writable`), and `%s` is outside: %s. Don't edit another surface's "
                "tree — report what you need from it in your handoff and the lead routes it"
                % (self.agent, "`, `".join(mine), rel, whose))


# ══ core/hooks/gate/patterns.py ══════════════════════════════════════════════
# Commands that only read (safe.py allows them outright, within its limits) — and whose
# arguments are data, never a command to run (analyze.py `ARGS_ARE_DATA`).
READ_ONLY = {"cat", "ls", "head", "tail", "wc", "grep", "egrep", "fgrep", "rg", "sort", "uniq",
             "cut", "tr", "printf", "echo", "shasum", "sha256sum", "sha1sum", "md5", "md5sum",
             "stat", "test", "[", "diff", "cmp", "jq", "pwd", "cd", "basename", "dirname",
             "realpath", "date", "printenv", "env", "true", "false", ":", "find", "git",
             # COH-51: read-only too, and what background stages were denied for
             "nl", "which", "lsof", "sed",
             # Windows' own: its grep, its lists of what listens and what runs
             "findstr", "netstat", "tasklist"}


# ── patterns ─────────────────────────────────────────────────────────────────
class PatSeg(object):
    def __init__(self, name, args, sep):
        self.name = name
        self.args = args
        self.sep = sep
        self.git = parse_git(args) if name == "git" else None
        self.core = runner_core(name, args) if name != "git" else None
        self.prefix_only = False


class Pattern(object):
    def __init__(self, text):
        self.text = text
        self.norm = " ".join(text.lower().split())
        self.segs = []
        try:
            segs = parse_command(text)
        except ParseError:
            warn("pattern `%s` can't be tokenized; it is matched as raw text" % text)
            return
        for s in segs:
            words = [w for w in s.words]
            while words and not words[0].quoted and words[0].value in RESERVED_SKIP:
                words.pop(0)
            argv = strip_prefixes(words)[0]
            if not argv:
                if not words or words[0].dynamic:
                    continue
                argv = words           # a wrapper-only pattern such as `sudo`
                ps = PatSeg(cmd_name(argv[0].value), argv[1:], s.sep)
                ps.prefix_only = True
                self.segs.append(ps)
                continue
            self.segs.append(PatSeg(cmd_name(argv[0].value), argv[1:], s.sep))

    @property
    def multi(self):
        return len(self.segs) > 1


def compile_pattern(text):
    return Pattern(text)


# ── package runners ───────────────────────────────────────────────────────────
# Options that take a value, per runner (npm's `-w api` names a workspace, pnpm's `-w` is a flag).
_NPM_OPTS = {"-p", "--package", "-c", "--call", "-w", "--workspace", "--prefix", "--node-options",
             "--cache", "--registry", "--userconfig", "--loglevel", "--script-shell"}
_PY_OPTS = {"--with", "--python", "-p", "--env", "-e", "--env-file", "--project", "--directory",
            "--group", "--extra", "--with-requirements", "--with-editable", "--index",
            "--index-url", "--extra-index-url", "--config-file", "--cache-dir", "--package",
            "--only-group", "--no-group", "--from", "-C", "-P", "--data-dir", "--pyproject"}
RUNNER_OPTS = {
    "npx": _NPM_OPTS, "npm": _NPM_OPTS, "bunx": {"-p", "--package"}, "pnpx": {"--package"},
    "pnpm": {"--filter", "-F", "-C", "--dir", "--prefix", "--package", "--loglevel", "--reporter",
             "--workspace-concurrency", "--filter-prod", "--test-pattern", "--changed-files-ignore-pattern"},
    "yarn": {"--cwd", "--cache-folder", "--modules-folder", "--mutex", "--use-yarnrc",
             "--include", "--exclude", "--from", "-j", "--jobs", "-p", "--package"},
    "bun": {"--cwd", "--filter", "-F", "--config", "-c", "--env-file", "--elide-lines"},
    "uv": _PY_OPTS, "uvx": _PY_OPTS, "poetry": _PY_OPTS, "pipenv": _PY_OPTS, "rye": _PY_OPTS,
    "pdm": _PY_OPTS, "hatch": _PY_OPTS, "bundle": {"--gemfile"},
}
# Options after which the program runs in another folder (its branch and paths are not the cwd's).
RUNNER_ELSEWHERE = {"-w", "--workspace", "--prefix", "-C", "--dir", "--cwd", "--filter", "-F",
                    "--project", "--directory", "-P", "--filter-prod"}
# Flags (no value) the runners are known to take: any other option makes the split uncertain.
RUNNER_FLAGS = {"-y", "--yes", "-n", "--no", "-q", "--quiet", "--no-install", "--ignore-existing",
                "--bun", "-s", "--silent", "--if-present", "--ignore-scripts", "-r", "--recursive",
                "-w", "--workspace-root", "--parallel", "--no-bail", "--stream", "--aggregate-output",
                "--offline", "--frozen", "--locked", "--no-sync", "--isolated", "--no-project",
                "--verbose", "-v", "--no-cache", "--active", "--all-extras", "--all-groups",
                "--no-dev", "--dev", "--exact", "--native-tls", "--managed-python",
                "--no-managed-python", "--no-interaction", "--no-plugins", "--no-ansi", "--ansi",
                "--watch", "--hot", "--smol", "-b", "--shell-mode", "--workspaces", "-ws",
                "--include-workspace-root", "--prefer-offline", "--color", "--no-color", "-A",
                "--all", "-t", "--topological", "-i", "--interlaced", "-R", "-W", "--worktree"}
# The package managers' own subcommands: after `pnpm` / `yarn` / `bun`, not a program to run.
PM_VERBS = set("""add install i remove rm uninstall un update up upgrade upgrade-interactive link ln
unlink import rebuild rb prune fetch install-test it dedupe patch patch-commit patch-remove audit
list ls ll la outdated why licenses publish pack init create config c store cache server root bin
setup env self-update test t start stop restart help version versions login logout whoami deploy
doctor approve-builds ignored-builds recursive multi m dist-tag owner ping search view info show
prefix completion team token access adduser profile pkg docs bugs repo home ci global policies
plugin set constraints explain stage unplug check autoclean generate-lock-entry tag pm build repl
npm workspaces workspace""".split())
PKG_VERSION_RE = re.compile(r"(?<=[^@/])@[^@/]*$")     # `prisma@5`, `@scope/pkg@1.2` → the package
SCRIPT_EXT = {".py": "python", ".js": "node", ".mjs": "node", ".cjs": "node", ".ts": "tsx",
              ".mts": "tsx", ".tsx": "tsx"}


class Runner(object):
    """What a package runner / launcher runs: `argv` (the program and its arguments), `kind`
    — "command" (a program: `npx prisma`, `pnpm exec`, `uv run`), "script" (a package.json
    script: `npm run build`), "verb" (the manager's own subcommand: `pnpm install`), "module"
    (`python -m`) — whether it runs in another folder, and whether an option the tables do not
    know came before it (the program's position is then a guess)."""
    __slots__ = ("argv", "kind", "relocated", "uncertain")

    def __init__(self):
        self.argv = []
        self.kind = "command"
        self.relocated = False
        self.uncertain = False


def py_args(name, args):
    """The arguments of Windows' `py` that Python itself gets: without the version (`py -3 x.py`)."""
    k = 0
    while name in ("py", "pyw") and k < len(args) and re.match(r"-(\d|V:)", args[k].value):
        k += 1
    return args[k:]


def runner_split(name, args):
    a = list(py_args(name, args))
    r = Runner()
    opts = RUNNER_OPTS.get(name, ())

    def skip(k):
        while k < len(a):
            if a[k].dynamic:
                return None
            v = a[k].value
            if v == "--":
                return k + 1
            if v.startswith("-") and len(v) > 1:
                base, eq, _ = v.partition("=")
                if base in RUNNER_ELSEWHERE and (eq or base in opts):
                    r.relocated = True
                if base in opts and not eq:
                    k += 2
                    continue
                if not eq and base not in RUNNER_FLAGS:
                    r.uncertain = True
                k += 1
                continue
            return k
        return None

    def word(k):
        return a[k].value if k is not None and k < len(a) and not a[k].dynamic else None

    package = False         # the program is named by a package spec (`prisma@5`)
    k = None
    if name in ("npx", "bunx", "pnpx", "uvx"):
        k = skip(0)
        package = True
    elif name in ("pnpm", "yarn", "npm", "bun"):
        k = skip(0)
        if name == "yarn" and word(k) == "workspace":           # yarn workspace <name> <cmd…>
            r.relocated = True
            k = skip(k + 2)
        elif name == "yarn" and word(k) == "workspaces" and word(k + 1) == "foreach":
            r.relocated = True
            k = skip(k + 2)
        v = word(k)
        if v is None:
            return None
        if v in ("exec", "dlx", "x"):
            k = skip(k + 1)
            package = True
        elif v in ("run", "run-script"):
            k = skip(k + 1)
            r.kind = "command" if name == "yarn" else "script"
        elif name == "npm":
            return None
        elif v in PM_VERBS:
            r.kind = "verb"
        elif name == "bun":
            r.kind = "script"       # `bun x.ts`, `bun dev`: a file or a script (bun is read as an interpreter)
        else:
            package = True
    elif name in ("uv", "poetry", "pipenv", "rye", "pdm", "hatch"):
        k = skip(0)
        if name == "uv" and word(k) == "tool":
            k += 1
        if word(k) != "run":
            return None
        k = skip(k + 1)
    elif name == "bundle":
        k = skip(0)
        if word(k) != "exec":
            return None
        k = skip(k + 1)
    elif name in ("cross-env", "env-cmd", "dotenv"):
        k = 0
        while k < len(a) and (is_assignment(a[k]) or a[k].value.startswith("-")):
            if a[k].value == "--":
                k += 1
                break
            k += 2 if a[k].value in ("-e", "-f", "-c") else 1
    elif INTERP_RE.match(name) and name.startswith("py"):
        r.kind = "module"
        j = 0
        while j < len(a):
            if a[j].dynamic:
                return None
            v = a[j].value
            if v == "-m" and j + 1 < len(a):
                k = j + 1
                break
            if v.startswith("-m") and len(v) > 2:               # `-mpytest`
                a = a[:j] + [static_word(v[2:])] + a[j + 1:]
                k = j
                break
            if not v.startswith("-") or v == "-" or (not v.startswith("--") and "c" in v):
                return None
            j += 2 if v in ("-W", "-X") else 1
    else:
        return None
    if k is None or k >= len(a) or a[k].dynamic:
        return None
    r.argv = a[k:]
    if package and r.kind == "command":
        bare = PKG_VERSION_RE.sub("", r.argv[0].value)
        if bare != r.argv[0].value:
            r.argv = [static_word(bare)] + r.argv[1:]
    return r


def runner_core(name, args, depth=0):
    """(name, args) of the program a package runner / launcher runs, or None."""
    if depth > 3:
        return None
    r = runner_split(name, args)
    if r is None:
        return None
    inner = cmd_name(r.argv[0].value)
    rest = r.argv[1:]
    deeper = runner_core(inner, rest, depth + 1)
    return deeper or (inner, rest)


WRAPPERS = {"docker", "podman", "nerdctl", "docker-compose", "kubectl", "oc", "lima", "colima"}


# The verbs of a container tool that run no command given on its line: what follows them names
# a container, a service, an image, a resource (`docker logs psql`, `docker compose up -d
# psql`, `kubectl logs psql-0`). Every other verb — `run`, `exec`, `create`, `debug`, one the
# table does not know — keeps its later words judged as commands.
DOCKER_NAMES = set("""logs ps images pull push stop start restart kill rm rmi inspect top stats port
tag pause unpause wait rename attach history login logout version info search events diff export
image volume network system context build buildx update commit""".split())
# …and the verbs of a group of verbs that do the same (`docker service logs psql`)
DOCKER_GROUPS = {"service": {"logs", "ls", "ps", "inspect", "rm", "scale", "rollback"},
                 "stack": {"ps", "ls", "services", "rm", "config"}}
COMPOSE_NAMES = set("""up down logs ps stop start restart kill rm pull push build config top images
port pause unpause ls events version wait watch""".split())
KUBE_NAMES = set("""logs get describe delete apply rollout port-forward top scale label annotate
config cluster-info version api-resources api-versions explain wait diff patch expose autoscale
cordon uncordon""".split())
# the options in front of the verb that take a value in the next word
WRAPPER_VALUED = {
    "docker": {"--config", "-c", "--context", "-H", "--host", "-l", "--log-level", "--tlscacert",
               "--tlscert", "--tlskey"},
    "compose": {"-f", "--file", "-p", "--project-name", "--project-directory", "--profile",
                "--env-file", "--ansi", "--parallel", "--progress"},
    "kubectl": {"-n", "--namespace", "--context", "--kubeconfig", "--cluster", "--user", "-s",
                "--server", "--as", "--token", "--request-timeout"},
}
WRAPPER_FLAGS = {"-D", "--debug", "--tls", "--tlsverify", "--dry-run", "--compatibility",
                 "--all-resources", "--insecure-skip-tls-verify"}


# The options of the verbs that do run a command, up to the container it runs in
DOCKER_RUN_SPEC = OptSpec("""a|attach= add-host= annotation= blkio-weight= cap-add= cap-drop= cgroup-parent=
cgroupns= cidfile= cpu-period= cpu-quota= c|cpu-shares= cpus= cpuset-cpus= cpuset-mems= d|detach detach-keys=
device= device-cgroup-rule= device-read-bps= device-write-bps= disable-content-trust dns= dns-option= dns-search=
domainname= entrypoint= e|env= env-file= expose= gpus= group-add= health-cmd= health-interval= health-retries=
health-start-period= health-timeout= h|hostname= init i|interactive ip= ip6= ipc= isolation= l|label=
label-file= link= log-driver= log-opt= mac-address= m|memory= memory-reservation= memory-swap= mount= name=
network= net= network-alias= no-healthcheck oom-kill-disable oom-score-adj= pid= pids-limit= platform=
privileged p|publish= P|publish-all pull= q|quiet read-only restart= rm runtime= security-opt= shm-size=
sig-proxy stop-signal= stop-timeout= storage-opt= sysctl= tmpfs= t|tty ulimit= u|user= userns= uts= v|volume=
volume-driver= volumes-from= w|workdir=""", abbrev=False)
DOCKER_EXEC_SPEC = OptSpec("d|detach detach-keys= e|env= env-file= i|interactive privileged t|tty u|user= w|workdir=",
                           abbrev=False)
COMPOSE_EXEC_SPEC = OptSpec("d|detach e|env= index= T|no-TTY no-tty privileged u|user= w|workdir= i|interactive t|tty",
                            abbrev=False)
COMPOSE_RUN_SPEC = OptSpec("""build cap-add= cap-drop= d|detach entrypoint= e|env= env-from-file= i|interactive
l|label= name= T|no-TTY no-tty no-deps p|publish= pull= q|quiet quiet-pull quiet-build remove-orphans rm
P|service-ports use-aliases u|user= v|volume= w|workdir=""", abbrev=False)


def wrapper_verb(args, valued):
    """(the verb, the words after it) of a container tool's line, its own options skipped;
    (None, []) when a word in front of the verb is one the gate cannot place (computed at run
    time, an option no table knows: the next word may be its value)."""
    k = 0
    while k < len(args):
        w = args[k]
        if w.dynamic or w.glob:
            return None, []
        v = w.value
        if not v.startswith("-"):
            return v, args[k + 1:]
        flag, eq, _ = v.partition("=")
        if flag in valued and not eq:
            k += 2
        elif (flag in valued and flag.startswith("--")) or v in WRAPPER_FLAGS:
            k += 1
        else:
            return None, []
    return None, []


def operands(args, spec):
    """(the words from the first operand on, the options in front of it) of a command whose
    options stop there; (None, None) when one of them is not in the table."""
    k = 0
    while k < len(args):
        w = args[k]
        h = w.head if w.dynamic else w.value
        if (w.dynamic and w.split and not h) or w.glob:
            return None, None
        if h == "--":
            return args[k + 1:], read_options(args[:k], spec)
        if not h.startswith("-") or h == "-":
            break
        o = read_options([w, static_word("value")], spec)
        if o.unknown or o.dynamic:
            return None, None
        k += 1 if o.positionals else 2
    return args[k:], read_options(args[:k], spec)


def wrapper_words(name, args):
    """The words of a container tool's line that may be a command it runs: none for a verb that
    only takes names; for `docker exec` and `docker run`, not the values of the options, nor the
    container's name (an image's may be the program: `docker run alpine/git push`). Every word
    when the line is not one the tables read."""
    if name not in WRAPPERS:
        return []
    tool = "docker" if name in ("docker", "podman", "nerdctl") else "compose" if name == "docker-compose" \
        else "kubectl" if name in ("kubectl", "oc") else None
    if tool is None:
        return args
    verb, rest = wrapper_verb(args, WRAPPER_VALUED[tool])
    if tool == "docker" and verb == "compose":
        tool = "compose"
        verb, rest = wrapper_verb(rest, WRAPPER_VALUED["compose"])
    elif tool == "docker" and verb == "container":
        verb, rest = wrapper_verb(rest, set())
    elif tool == "docker" and verb in DOCKER_GROUPS:
        return [] if wrapper_verb(rest, set())[0] in DOCKER_GROUPS[verb] else args
    if verb in {"docker": DOCKER_NAMES, "compose": COMPOSE_NAMES, "kubectl": KUBE_NAMES}[tool]:
        return []
    if tool == "kubectl":
        ends = [k for k, w in enumerate(rest) if not w.dynamic and w.value == "--"]
        return rest[ends[0] + 1:] if verb == "exec" and ends else args
    spec = {("docker", "exec"): DOCKER_EXEC_SPEC, ("docker", "run"): DOCKER_RUN_SPEC,
            ("docker", "create"): DOCKER_RUN_SPEC, ("compose", "exec"): COMPOSE_EXEC_SPEC,
            ("compose", "run"): COMPOSE_RUN_SPEC}.get((tool, verb))
    if spec is None:
        return args
    words, o = operands(rest, spec)
    if words is None:
        return args
    entry = o.value("--entrypoint")
    if entry is not None:
        return [entry] + words[1:]
    return words if tool == "docker" and verb != "exec" else words[1:]


def wrapper_cores(name, args):
    """Container wrappers (`docker compose exec api node ace …`, `kubectl exec pod -- psql`)
    run a command given as later words: try a pattern at every later static word — unless the
    verb only takes names (`docker logs psql`)."""
    args = wrapper_words(name, args)
    out = []
    for k, w in enumerate(args):
        if w.dynamic or w.value.startswith("-"):
            continue
        out.append((cmd_name(w.value), args[k + 1:]))
        core = runner_core(cmd_name(w.value), args[k + 1:])
        if core:
            out.append(core)
    return out[:40]


def short_flags(v):
    return ["-" + c for c in v[1:]]


def flag_names(tokens, aliases=None):
    out = set()
    for w in tokens:
        if w.dynamic:
            h = w.head
            if h.startswith("--") and "=" in h:
                out.add(h.split("=", 1)[0])
            continue
        v = w.value
        if v == "--":
            break
        if len(v) < 2 or not v.startswith("-"):
            continue
        if v.startswith("--"):
            out.add(v.split("=", 1)[0])
        else:
            out.update(short_flags(v))
    if aliases:
        out = {aliases.get(f, f) for f in out}
    return out


FLAG_ALIASES = {
    "rm": {"-R": "-r", "--recursive": "-r", "--force": "-f", "--dir": "-d"},
    "cp": {"-R": "-r", "--recursive": "-r", "--force": "-f"},
}


def is_wildcard(tokens, idx):
    """A run-time word that could be any word (or flag) — unless it is the value of the
    flag right before it (`-m "$(cat <<EOF …)"`). The words xargs appends are never that
    value: they are as many words as xargs reads (`xargs rm -f` + names is not `rm -f=<name>`)."""
    w = tokens[idx]
    if not w.dynamic:
        return False
    if is_appended(w):
        return True
    h = w.head
    if h.startswith("-") and "=" in h:
        return False
    if idx > 0:
        p = tokens[idx - 1]
        if is_flag_word(p) and "=" not in p.value:
            return False
    return True


def could_be(w, p):
    """Could run-time word `w` expand to the pattern's literal word `p`? For a word whose
    expansions are all quoted, its static parts must appear in `p`, in order (`"$m:fresh"`
    can be `migration:fresh`, `"$S/x.mjs"` can't be `ace`). An unquoted expansion is field-
    split by the shell (`$X/y` with X="-rf /tmp" is three words), so it can be anything."""
    if p.dynamic or w.split:
        return True
    rx = ".*".join(re.escape(part).replace(r"\*", ".*").replace(r"\?", ".").replace(r"\[", ".*")
                   for part in w.value.split(DYN))
    return re.match(r"(?s)\A%s\Z" % rx, p.value) is not None


def wild_flag(tokens, idx):
    """A run-time word that could expand to flags: unquoted (field splitting) or visibly
    starting with `-`, and not after `--`."""
    if not is_wildcard(tokens, idx):
        return False
    if any(not t.dynamic and t.value == "--" for t in tokens[:idx]):
        return False
    w = tokens[idx]
    if w.head.startswith("-"):
        return True
    return w.split or not w.raw.startswith('"')


def script_match(first):
    """(eq, could) for an interpreter's arguments (`node ace migration:fresh`): the pattern's
    first positional names the script, and a script is a file — `./ace`, `/abs/ace` and
    `apps/../ace` run the one the pattern names. When the pattern word has no separator it is
    compared with the last component of the command's word, letter case aside (a file system
    may ignore it); a pattern word with a separator stays compared as written."""
    name = fold(first.value)
    by_name = not first.dynamic and "/" not in first.value and "\\" not in first.value

    def base(v):
        return re.split(r"[/\\]", v)[-1]

    def eq(p, w):
        if p.value == w.value:
            return True
        return p is first and by_name and fold(base(w.value)) == name

    def could(w, p):
        if could_be(w, p):
            return True
        if p is not first or not by_name or w.split:
            return False
        last = base(w.value)                 # `"$D/ace"`: only the file's name is compared
        if last == w.value:
            return False
        # one word, its folder alone unknown: it is the script, so the rest must follow it
        if DYN not in last:
            return fold(last) == name and "one"
        lw = Word(last, last)
        return (could_be(lw, Word(name, name)) or could_be(lw, p)) and "one"

    return eq, could


def pos_match(ppos, tokens, eq, could=None):
    """Pattern positionals in order at the start of the command's positionals. A
    positional may be skipped only when it follows a flag (it may be that flag's value).
    One pass per pattern positional, from the last token back: the time is linear in the
    number of tokens whatever they are."""
    n = len(tokens)
    if not ppos:
        return "match"
    WILD, DYNAMIC, DASHES, FLAG, FLAG_EQ, PLAIN = range(6)
    kinds = []
    for j, w in enumerate(tokens):
        if is_wildcard(tokens, j):
            kinds.append(WILD)
        elif w.dynamic:
            kinds.append(DYNAMIC)
        elif w.value == "--":
            kinds.append(DASHES)
        elif is_flag_word(w):
            kinds.append(FLAG_EQ if "=" in w.value else FLAG)
        else:
            kinds.append(PLAIN)
    # nxt[j]: the result of matching the positionals after `pi` from token j on
    nxt = ["match"] * (n + 1)
    for pi in range(len(ppos) - 1, -1, -1):
        p = ppos[pi]
        # row[j][state]: the result from token j on, state = prev_flag + 2 * end_opts
        row = [None] * (n + 1)
        row[n] = (None, None, None, None)
        for j in range(n - 1, -1, -1):
            k = kinds[j]
            w = tokens[j]
            after = row[j + 1]
            if k == WILD:
                c = (could or could_be)(w, p)
                if c == "one" and nxt[j + 1] is None:
                    c = False                # the script's name fits, what follows it does not
                if c:
                    row[j] = ("possible",) * 4
                else:
                    # it can only be a positional other than `p`
                    row[j] = (None, after[0], None, after[2])
                continue
            if k == DYNAMIC:
                row[j] = (after[0], after[0], after[2], after[2])
                continue
            here = nxt[j + 1] if eq(p, w) else None
            if here == "match":
                plain = ("match",) * 4
            else:
                skip = ["match" if r == "match" else here or r for r in (after[0], after[2])]
                plain = (here, skip[0], here, skip[1])
            if k == PLAIN:
                row[j] = plain
            elif k == DASHES:
                row[j] = (after[2], after[3], plain[2], plain[3])
            else:
                f = after[0] if k == FLAG_EQ else after[1]
                row[j] = (f, f, plain[2], plain[3])
        nxt = [r[0] for r in row]
    return nxt[0]


def match_args(pargs, cargs, git=False, aliases=None, eq=None, script=False):
    """`script`: the command is an interpreter, its first positional a script file."""
    ppos = [w for w in pargs if not is_flag_word(w)]
    pflags = [w for w in pargs if is_flag_word(w)]
    could = None
    if script and ppos and eq is None:
        eq, could = script_match(ppos[0])
    eq = eq or (lambda p, w: p.value == w.value)
    res = pos_match(ppos, cargs, eq, could)
    if res is None:
        return None
    cflags = flag_names(cargs, aliases)
    wild = any(wild_flag(cargs, k) for k in range(len(cargs)))
    for pf in pflags:
        need = flag_names([pf], aliases)
        for f in need:
            ok = f in cflags
            if not ok and git and f.startswith("--"):
                ok = any(c.startswith("--") and len(c) >= 4 and f.startswith(c) for c in cflags)
            if not ok:
                if wild:
                    res = "possible"
                else:
                    return None
    return res


def push_eq(p, w):
    v = w.value
    if p.value == v:
        return True
    v = v.lstrip("+")
    if p.value == v:
        return True
    if ":" in v and p.value == v.split(":", 1)[1]:
        return True
    return False


def match_push(pat_args, cargs, pi):
    pflags = [w for w in pat_args if is_flag_word(w)]
    ppos = [w for w in pat_args if not is_flag_word(w)]
    res = pos_match(ppos, pi.positionals, push_eq)
    if res is None:
        return None
    pp = analyze_push_args(pflags)
    needs = []
    if pp.force:
        needs.append(pi.force_like)
    if pp.delete:
        needs.append(pi.delete_like)
    if pp.mirror:
        needs.append(pi.mirror)
    if pp.all:
        needs.append(pi.all or pi.mirror)
    if pp.tags:
        needs.append(pi.tags)
    semantic = {"-f", "-d", "--force", "--force-with-lease", "--force-if-includes", "--delete",
                "--mirror", "--all", "--branches", "--tags"}
    for f in pp.flags:
        if f in semantic:
            continue
        ok = f in pi.flags or (f.startswith("--") and any(
            c.startswith("--") and len(c) >= 4 and f.startswith(c) for c in pi.flags))
        needs.append(ok)
    if not all(needs):
        return "possible" if pi.wild else None
    if pi.wild and res == "match":
        return "match"
    return res


# ══ core/hooks/gate/approve.py ═══════════════════════════════════════════════
# ── approvals ────────────────────────────────────────────────────────────────
# /cohorte-review's documented fallback when a surface has no bridled variant
# (profile/schema/output-discipline.md), and the no-op marker review.js puts before the scans.
QUIET_SUFFIX = " 2>&1 | tail -40"
SECURITY_MARKER = ": cohorte-security-scans"
# The slot's port replaces the profile's in a feature worktree (profile/schema/verify.md §Ports).
PORT_RE = re.compile(r"(?<=:)\d{2,5}(?![0-9])")
# COH-52: the ticket's own port in a profile's `{port}` placeholder, `--port 5183`, `--port=5183`, `PORT=5183`
PORT_ARG_RE = re.compile(r"((?:^|\s)--port[= ]|(?:^|\s)[A-Z_]*PORT=)\d{2,5}(?![0-9])")
RULE_RE = re.compile(r"^\s*Bash\s*(?:\((.*)\))?\s*$", re.S)
PS_RULE_RE = re.compile(r"^\s*PowerShell\s*(?:\((.*)\))?\s*$", re.S)
PS_QUIET_END_RE = re.compile(r"(?: (?:2>&1|2> ?\$null))+\Z", re.I)
DUP_TARGET_RE = re.compile(r"^(\d+|-)$")


def norm_cmd(s):
    """Whitespace collapsed, ports blanked: how a profile command and a handed one compare."""
    s = " ".join(s.split()).replace("{port}", "<port>")
    return PORT_ARG_RE.sub(lambda m: m.group(1) + "<port>", PORT_RE.sub("<port>", s))


def norm_lines(s):
    return "\n".join(norm_cmd(x) for x in s.strip().splitlines())


def profile_commands(prof):
    """Every command string `.claude/profile.json` declares: `commands.*` (a string, or a list
    like `commands.security`), each surface's `*_cmd`, and `verify.surfaces.<key>.smoke`."""
    out = []

    def add(v):
        if isinstance(v, list):
            for x in v:
                add(x)
        elif isinstance(v, str) and v.strip() and not v.strip().startswith("<"):
            out.append(v.strip())

    if not isinstance(prof, dict):
        return out
    cmds = prof.get("commands")
    if isinstance(cmds, dict):
        for v in cmds.values():
            add(v)
    for s in prof.get("surfaces") if isinstance(prof.get("surfaces"), list) else []:
        if isinstance(s, dict):
            for k, v in s.items():
                if isinstance(k, str) and k.endswith("_cmd"):
                    add(v)
    ver = prof.get("verify")
    ds = ver.get("dev_server") if isinstance(ver, dict) else None
    if isinstance(ds, dict):
        # COH-52: the dev server verify-run.cjs starts, and its ready probe when it is a command
        add(ds.get("command"))
        r = ds.get("ready")
        if isinstance(r, str) and not re.match(r"^https?://", r.strip()):
            add(r)
    vs = ver.get("surfaces") if isinstance(ver, dict) else None
    if isinstance(vs, dict):
        for v in vs.values():
            if isinstance(v, dict):
                add(v.get("smoke"))
    return out


def e2e_env(prof):
    """{name: value as text} — what verify.e2e_env declares, spelled as verify-run.cjs spells it."""
    ver = prof.get("verify") if isinstance(prof, dict) else None
    env = ver.get("e2e_env") if isinstance(ver, dict) else None
    out = {}
    for k, v in (env.items() if isinstance(env, dict) else ()):
        if isinstance(v, bool):
            v = "true" if v else "false"
        elif isinstance(v, (int, float)):
            v = str(int(v) if isinstance(v, float) and v.is_integer() else v)
        if isinstance(v, str):
            out[k] = v
    return out


def ps_spellings(read):
    """[(the ways one command of a PowerShell call is written, whether an allow rule may approve it,
    how many of the ways Claude Code itself compares a rule with)]: as in the text, with the
    cmdlet's own name for an alias, and as the plain command it is."""
    out = []
    for line in read.lines:
        for cmd in line:
            if isinstance(cmd, str):
                continue
            src = " ".join(read.source[cmd.at:cmd.end].split())
            if cmd.name:
                texts, plain = [src, " ".join([cmd.name] + src.split(" ")[1:])], ">" not in src
            else:
                parts = Approvals.simple_commands(cmd.text) or [("", False)]
                src = PS_QUIET_END_RE.sub("", src)
                texts, plain = [src] + [t for t, _ in parts], all(p for _, p in parts)
            out.append((texts, plain, 2 if cmd.name else 1))
    return out


def ps_rule_matches(content, texts):
    """A rule against the spellings of one command, whatever the letter case, as PowerShell reads it."""
    return any(rule_matches(None if content is None else content.lower(), t.lower()) for t in texts)


def ps_allows(read, contents):
    """Whether each command of a PowerShell call matches one of the rule `contents`, as Claude Code
    compares them: the text as it is written, its quotes and slashes included."""
    parts = ps_spellings(read) if read.plain is not None else []
    return bool(parts) and all(plain and ps_granted(read, texts, n, contents) for texts, plain, n in parts)


def ps_granted(read, texts, n, contents):
    # (`Set-Alias git node; git push …`: what is written is not what runs)
    return any(ps_rule_matches(c, texts[:n]) and (not read.renamed or ps_rule_matches(c, texts[1:])) for c in contents)


def rule_matches(content, text):
    """Claude Code's `Bash(…)` rule semantics for one simple command: no content or `*` = any
    command; `prefix:*` = the prefix as whole words; a `*` elsewhere = any run of characters;
    otherwise the exact command."""
    if content is None or content.strip() in ("", "*"):
        return True
    c = content.strip()
    if c.endswith(":*"):
        p = c[:-2].rstrip()
        return text == p or text.startswith(p + " ")
    if "*" in c:
        rx = ".*".join(re.escape(part) for part in c.split("*"))
        return re.match("^" + rx + "$", text, re.S) is not None
    return text == c


class Approvals(object):
    def __init__(self, roots):
        self.profile = set()
        self.lines = set()         # the profile's commands of several lines, each line normalized
        self.env = []              # what each profile's verify.e2e_env declares
        self.rules = {"allow": [], "ask": [], "deny": []}
        self.ps_rules = {"allow": [], "ask": [], "deny": []}       # `PowerShell(…)` ones
        for r in roots:
            p = os.path.join(r, ".claude", "profile.json")
            prof = self._load(p)
            self.env.append(e2e_env(prof))
            for c in profile_commands(prof):
                self.lines.add(norm_lines(c))
                self.profile.add(norm_cmd(c))
                self.profile.add(norm_cmd(c + QUIET_SUFFIX))
        self.profile.add(norm_cmd(SECURITY_MARKER))
        cfg = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(home_dir(), ".claude")
        files = [os.path.join(cfg, "settings.json")]
        for r in roots:
            files += [os.path.join(r, ".claude", "settings.json"),
                      os.path.join(r, ".claude", "settings.local.json")]
        for f in files:
            data = self._load(f)
            perms = data.get("permissions") if isinstance(data, dict) else None
            if not isinstance(perms, dict):
                continue
            for kind in ("allow", "ask", "deny"):
                lst = perms.get(kind)
                for rule in lst if isinstance(lst, list) else []:
                    m = RULE_RE.match(rule) if isinstance(rule, str) else None
                    if m:
                        self.rules[kind].append((rule.strip(), m.group(1)))
                    m = PS_RULE_RE.match(rule) if isinstance(rule, str) else None
                    if m:
                        self.ps_rules[kind].append((rule.strip(), m.group(1)))

    @staticmethod
    def _load(path):
        if not os.path.isfile(path):
            return None
        try:
            with open(path, "r", encoding="utf-8") as fh:
                return json.load(fh)
        except Exception as e:
            warn("%s is unreadable (%s) — its commands and rules approve nothing" % (path, e))
            return None

    @staticmethod
    def simple_commands(text):
        """[(text, plain)] for each simple command, where plain = no substitution, subshell,
        heredoc, function or file redirection, and no expansion of the whole text that may do
        more than give a text (shell.py parse_plain): only those can be approved by an allow rule.
        None when the text can't be parsed."""
        try:
            segs, plain_text = parse_plain(text)
        except ParseError:
            return None
        out = []
        for seg in segs:
            if not seg.words:
                continue
            plain = plain_text and plain_builtin(seg.words[0].value, seg.words[1:]) and not (
                seg.subshell or seg.funcdef or seg.heredocs
                or any(w.substs for w in seg.words)
                or any(r.target.substs for r in seg.redirs))
            for r in seg.redirs:
                if r.target.dynamic:
                    plain = False
                elif not (r.op == ">&" and DUP_TARGET_RE.match(r.target.value)) \
                        and not (r.op in (">", ">>", "&>") and r.target.value == "/dev/null"):
                    plain = False
            out.append((" ".join(w.raw for w in seg.words), plain))
        return out

    def env_declared(self, given, ident):
        """Is `NAME=value` in a profile's verify.e2e_env: the value as written there, or with
        {port} and {log} (the dev server's log of run `ident`) already substituted?"""
        name, eq, value = given.partition("=")
        for env in self.env:
            want = env.get(name) if eq else None
            if want is None:
                continue
            if value == want:
                return True
            rx = "".join(r"\d{1,5}" if t == "{port}"
                         else r"(?:[^\n]*/)?" + re.escape(ident) + r"\.verify/dev\.log" if t == "{log}"
                         else re.escape(t) for t in re.split(r"(\{port\}|\{log\})", want))
            if re.match("^(?:" + rx + r")\Z", value) and ".." not in value.split("/"):
                return True
        return False

    def in_profile(self, cmd):
        """Is `cmd` one of the profile's own commands, word for word?"""
        return norm_cmd(cmd) in self.profile and ("\n" not in cmd.strip() or norm_lines(cmd) in self.lines)

    def judge(self, cmd):
        """("deny"|"ask", why) for a settings deny/ask rule, "allow" when approved, else None."""
        parts = self.simple_commands(cmd)
        for kind in ("deny", "ask"):
            for text, _ in parts or []:
                for rule, content in self.rules[kind]:
                    if content is not None and content.strip() not in ("", "*") \
                            and rule_matches(content, text):
                        return kind, ("`%s` matches `%s` in permissions.%s of the Claude Code "
                                      "settings" % (text, rule, kind))
        # (a line break ends a command: `make\nclean` is not the profile's `make clean`)
        if self.in_profile(cmd):
            return "allow"
        if parts and all(plain and any(rule_matches(c, t) for _, c in self.rules["allow"])
                         for t, plain in parts):
            return "allow"
        return None

    def judge_powershell(self, read):
        """`judge` for a PowerShell call (its PsReading). A `Bash(…)` rule refuses or asks here too;
        only a `PowerShell(…)` one approves: the same words may be another command there."""
        parts = ps_spellings(read)
        for kind in ("deny", "ask"):
            for texts, _, _ in parts:
                for rule, content in self.ps_rules[kind] + self.rules[kind]:
                    if content is not None and content.strip() not in ("", "*") and ps_rule_matches(content, texts):
                        return kind, ("`%s` matches `%s` in permissions.%s of the Claude Code "
                                      "settings" % (texts[0], rule, kind))
        if read.plain is not None and self.in_profile(read.source):
            return "allow"
        return "allow" if ps_allows(read, [c for _, c in self.ps_rules["allow"]]) else None


# ══ core/hooks/gate/context.py ═══════════════════════════════════════════════
# ── context ──────────────────────────────────────────────────────────────────
# Text that spells the machine-wide install (`~/.claude/cohorte/lib/project.js`, `…/.claude/
# commands/cohorte-ship.md`) — in inline code, or anywhere in a path computed at run time.
CORE_TEXT_RE = re.compile(r"\.claude[/\\](cohorte(-ui)?([/\\]|$)|(commands|agents|workflows)[/\\]cohorte-)", re.I)
# The static tail of a run-time path right after its variable part (`$CFG/cohorte/lib/x.js`,
# `$D/workflows/cohorte-review.js`): the variable may be the config folder.
CORE_TAIL_RE = re.compile(r"^[/\\](cohorte(-ui)?([/\\]|$)|(commands|agents|workflows)[/\\]cohorte-)", re.I)


GLOB_META = "*?["
# Every script cohorte ships in <core>/pipeline/scripts/
SHIPPED_SCRIPTS = ("preflight", "verify-run", "kanban-move", "feature-diff", "ship-check", "phase-clock", "journal-count",
                   "secret-scan")


def glob_norm(pat):
    """A pattern of a shell, of find or of git, as fnmatch reads it: `[^a]` is `[!a]`, a
    bracket that holds a class (`[[:alpha:]]`, `[[=s=]]`) is `?` (every character it may match,
    and more), a backslash makes the character after it an ordinary one."""
    if "\\" not in pat and "[" not in pat:
        return pat
    out = []
    i, n = 0, len(pat)
    while i < n:
        c = pat[i]
        if c == "\\" and i + 1 < n:
            out.append("[%s]" % pat[i + 1] if pat[i + 1] in "*?[" else pat[i + 1])
            i += 2
            continue
        if c == "[":
            j = i + 1
            if j < n and pat[j] in "!^":
                j += 1
            if j < n and pat[j] == "]":
                j += 1
            classy = False
            while j < n and pat[j] != "]":
                if pat[j] == "[" and j + 1 < n and pat[j + 1] in ":=.":
                    k = pat.find(pat[j + 1] + "]", j + 2)
                    if k < 0:
                        break
                    classy = True
                    j = k + 2
                    continue
                j += 1
            if j < n:
                body = pat[i + 1:j]
                out.append("?" if classy else "[%s]" % ("!" + body[1:] if body.startswith("^") else body))
                i = j + 1
                continue
        out.append(c)
        i += 1
    return "".join(out)


def name_match(name, pat):
    """Does the file name `name` match one component of a shell pattern? Case is ignored, and a
    wildcard never matches a leading dot (`*.json` is not `.claude`)."""
    if name.startswith(".") and not pat.startswith("."):
        return False
    return fnmatch.fnmatchcase(fold(name), fold(glob_norm(pat)))


def globs_meet(a, b):
    """May one file name match both patterns?"""
    if not a or not b:
        return not (a or b).strip("*")
    if a[0] == "*":
        return globs_meet(a[1:], b) or globs_meet(a, b[1:])
    if b[0] == "*":
        return globs_meet(b, a)
    if a[0] == "[" or b[0] == "[":
        return True
    return (a[0] == b[0] or "?" in (a[0], b[0])) and globs_meet(a[1:], b[1:])


def names_match(names, pats, above=False, used=False):
    """Do the path components `names` match the pattern components `pats` — `above`: or does
    a leading part of them (a folder that holds the path)? `**` (zsh, bash globstar) stands
    for any number of folders — hidden ones too, as with `dotglob`/`globdots`, since the gate
    cannot see the shell's options; alone or last it is a `*`."""
    if not pats:
        return not names or (above and used)
    if not names:
        return False
    if pats[0] == "**":
        if len(pats) == 1:
            return name_match(names[0], "*") and (len(names) == 1 or above)
        if names_match(names, pats[1:], above, used):
            return True
        return names_match(names[1:], pats, above, True)
    return name_match(names[0], pats[0]) and names_match(names[1:], pats[1:], above, True)


def split_glob(pat):
    """(the folder in front of the first pattern component, the components from there on) of
    an absolute, normalized shell pattern."""
    drive, tail = os.path.splitdrive(pat)
    comps = [c for c in tail.replace("\\", "/").split("/") if c]
    k = 0
    while k < len(comps) and not any(c in comps[k] for c in GLOB_META):
        k += 1
    return drive + os.sep + os.sep.join(comps[:k]), comps[k:]


def config_dirs():
    """Claude Code's user configuration folders: `$CLAUDE_CONFIG_DIR` when set, ~/.claude (the
    default, and where a second account may still live), and (COH-51) every other `~/.claude*`
    folder holding a cohorte install — a `CLAUDE_CONFIG_DIR=~/.claude-perso` account whose hook
    runs without the variable in its environment still has its core recognized (and protected)."""
    out = []
    env = os.environ.get("CLAUDE_CONFIG_DIR")
    home = os.path.join(home_dir(), ".claude")
    cands = [env, home]
    try:
        names = sorted(os.listdir(home_dir()))
    except OSError:
        names = []
    for n in names:
        if n.startswith(".claude") and n != ".claude" and \
                os.path.isdir(os.path.join(home_dir(), n, "cohorte")):
            cands.append(os.path.join(home_dir(), n))
    for d in cands:
        if d and os.path.isabs(expand_home(d)):
            d = os.path.normpath(expand_home(d))
            if d not in out:
                out.append(d)
    return out


class Ctx(object):
    def __init__(self, cwd, mode):
        self.cwd0 = os.path.realpath(cwd) if cwd and os.path.isdir(cwd) else None
        self.mode = mode
        self.roots, self.top0 = resolve_roots(self.cwd0)
        self.warnings = []
        self.errors = []
        self.config_found = False
        merged = {"deny": [], "ask": [], "ask_on_default_branch": [], "default_branches": [],
                  "preflight": None, "ship_check": True}
        for r in self.roots:
            for sub in (".claude",):
                p = os.path.join(r, sub, "gate-config.json")
                if not os.path.isfile(p):
                    continue
                self.config_found = True
                try:
                    with open(p, "r", encoding="utf-8") as fh:
                        obj = json.load(fh)
                    cfg = validate_config(obj, p, self.warnings)
                except ConfigError as e:
                    self.errors.append("%s: %s" % (p, e))
                    continue
                except Exception as e:
                    self.errors.append("%s: not valid JSON (%s)" % (p, e))
                    continue
                for k in ("deny", "ask", "ask_on_default_branch"):
                    for pat in cfg[k]:
                        if pat not in merged[k]:
                            merged[k].append(pat)
                if cfg["default_branch"] and cfg["default_branch"] not in merged["default_branches"]:
                    merged["default_branches"].append(cfg["default_branch"])
                if cfg["ship_check"] is False:
                    merged["ship_check"] = False
                if merged["preflight"] is None and cfg["preflight"] is not None:
                    merged["preflight"] = cfg["preflight"]
        self.cfg = merged
        self.has_pointer = any(os.path.isfile(os.path.join(r, ".claude", "pipeline.json"))
                               for r in self.roots)
        self.active = self.has_pointer or self.config_found
        for w in self.warnings:
            warn(w)
        self.deny_pats = [compile_pattern(p) for p in merged["deny"]]
        self.ask_pats = [compile_pattern(p) for p in merged["ask"]]
        self.branch_pats = [compile_pattern(p) for p in merged["ask_on_default_branch"]]
        self.has_rules = bool(merged["deny"] or merged["ask"] or merged["ask_on_default_branch"]
                              or self.errors)
        self._defaults = None
        self._heads = {}
        self._keys = {}
        self._commons = {}
        self._remotes = None
        self._aliases = {}
        self.owner = None             # Ownership, set by evaluate() for a surface agent
        self._approvals = None
        self._stats = {}
        self._idents = {}
        self._scripts = None
        self._build_protected()

    # -- which file a path names (R9) ---------------------------------------------------
    # Two spellings of one file must compare equal: another letter case on a volume that
    # ignores it, a symlink, macOS's /System/Volumes/Data firmlink, a Windows short name. So
    # paths are compared by the identity of the file, never as strings.
    def _stat_id(self, p):
        """(device, inode) of the existing path `p`; None when nothing is there; False when
        the file system gives no inode to compare."""
        if p not in self._stats:
            try:
                st = os.stat(p)
                self._stats[p] = (st.st_dev, st.st_ino) if st.st_ino else False
            except (OSError, ValueError):
                self._stats[p] = None
        return self._stats[p]

    def ident(self, p):
        """The identity of the absolute path `p`: the (device, inode) of its nearest existing
        folder or file, then the names below it that do not exist yet, case-folded."""
        p = os.path.normpath(p)
        key = self._idents.get(p)
        if key is not None:
            return key
        rest = []
        cur = p
        while True:
            sid = self._stat_id(cur)
            if sid:
                key = (sid,) + tuple(reversed(rest))
                break
            parent = os.path.dirname(cur)
            if sid is False or parent == cur:
                key = ("", fold(os.path.normcase(os.path.realpath(p))))
                break
            rest.append(fold(os.path.basename(cur)))
            cur = parent
        self._idents[p] = key
        return key

    def chain(self, p):
        """The identities of `p` and of every folder above it, nearest first."""
        out = []
        cur = os.path.normpath(p)
        while True:
            out.append(self.ident(cur))
            parent = os.path.dirname(cur)
            if parent == cur:
                return out
            cur = parent

    def same(self, a, b):
        return self.ident(a) == self.ident(b)

    def under(self, p, folder, strict=False):
        """Is `p` the folder `folder` or inside it (`strict`: inside it)?"""
        ch = self.chain(p)
        return self.ident(folder) in (ch[1:] if strict else ch)

    def spelled_under(self, p, folders):
        """`p` spelled from the one of `folders` that holds it (the deepest), or `p` itself:
        `/System/Volumes/Data/<root>/x` and `<ROOT>/x` become `<root>/x`."""
        p = os.path.normpath(p)
        keys = {}
        for f in folders:
            keys.setdefault(self.ident(f), f)
        cur, rest = p, []
        while True:
            f = keys.get(self.ident(cur))
            if f is not None:
                return os.path.join(f, *reversed(rest)) if rest else f
            parent = os.path.dirname(cur)
            if parent == cur:
                return p
            rest.append(os.path.basename(cur))
            cur = parent

    def approvals(self):
        """What a pipeline script may run unprompted (approve.py), read once per evaluation."""
        if self._approvals is None:
            self._approvals = Approvals(self.roots)
        return self._approvals

    def _build_protected(self):
        write, delete = set(), set()

        def add(s, p):
            s.add(os.path.normpath(p))
            s.add(os.path.realpath(p))

        for r in self.roots:
            for rel in ((".claude", "gate-config.json"), (".claude", "preflight.ok"),
                        (".claude", "ship.ok"),
                        (".claude", "settings.json"), (".claude", "settings.local.json"),
                        (".claude", "hooks", "cohorte-gate.py"),
                        (".claude", "hooks", "cohorte-gate.cjs"),   # (what starts it)
                        # profile.json drives ownership enforcement: as protected as the config.
                        (".claude", "profile.json")):
                add(write, os.path.join(r, *rel))
            add(delete, os.path.join(r, ".claude", "pipeline.json"))
        cfg_dirs = config_dirs()
        for cfg in cfg_dirs:
            for rel in ("settings.json", "settings.local.json"):
                add(write, os.path.join(cfg, rel))
        self.protected = write
        self.delete_protected = write | delete
        self._prot = {self.ident(p) for p in write}
        self._prot_del = {self.ident(p) for p in write | delete}
        self._prot_above = {k for p in write | delete for k in self.chain(p)[1:]}
        # The machine-wide install: the core every project runs (<core>/lib, the allowlisted
        # <core>/pipeline/scripts/, the hooks it copies), the flow's own state (run history,
        # tickets, settings) and the global commands/agents/workflows `cohorte install` writes.
        # Nothing an agent may write: only `cohorte install`/`update`, run by the human, does.
        dirs, globs = set(), set()
        for cfg in cfg_dirs:
            for c in (cfg, os.path.realpath(cfg)):
                for sub in ("cohorte", "cohorte-ui"):
                    dirs.add(os.path.normcase(os.path.normpath(os.path.join(c, sub))))
                for sub, pat in (("commands", "cohorte-*.md"), ("agents", "cohorte-*.md"),
                                 ("workflows", "cohorte-*.js")):
                    globs.add(os.path.normcase(os.path.normpath(os.path.join(c, sub, pat))))
        self.core_dirs = sorted(dirs)
        self.core_globs = sorted(globs)
        self._core = {self.ident(d) for d in dirs}
        self._core_globs = {}         # identity of a folder -> the file patterns of the install there
        for g in globs:
            self._core_globs.setdefault(self.ident(os.path.dirname(g)), set()).add(os.path.basename(g))
        self._core_above = {k for d in dirs for k in self.chain(d)[1:]}
        for g in globs:
            self._core_above.update(self.chain(os.path.dirname(g)))

    def is_protected(self, p, delete=False):
        """Is `p` (absolute) one of the files the gate depends on — by any spelling, or
        through a symlink? `delete`: the files that must not be removed (the pointer too)."""
        keys = self._prot_del if delete else self._prot
        return self.ident(p) in keys or self.ident(os.path.realpath(p)) in keys

    def protected_below(self, p):
        """Does the folder `p` (absolute) hold a file the gate depends on?"""
        return self.ident(p) in self._prot_above or self.ident(os.path.realpath(p)) in self._prot_above

    def in_core(self, p):
        """Is `p` (absolute) inside the machine-wide install — through a symlink too?"""
        for cand in {os.path.normpath(p), os.path.realpath(p)}:
            ch = self.chain(cand)
            if any(k in self._core for k in ch):
                return True
            pats = self._core_globs.get(ch[1]) if len(ch) > 1 else None
            if pats and any(fnmatch.fnmatchcase(fold(os.path.basename(cand)), fold(g)) for g in pats):
                return True
        return False

    def shipped_script(self, p):
        """The name of the script of a cohorte core that the absolute path `p` is — by any spelling,
        or a link under another name; else None."""
        if self._scripts is None:
            self._scripts = {}
            for d in self.core_dirs:
                for n in SHIPPED_SCRIPTS:
                    for f in (n + ".cjs", n + ".sh"):
                        sid = self._stat_id(os.path.join(d, "pipeline", "scripts", f))
                        if sid:
                            self._scripts[sid] = f
        sid = self._stat_id(os.path.normpath(p))
        return self._scripts.get(sid) if sid else None

    def core_below(self, p):
        """Does the directory `p` (absolute) hold part of the machine-wide install?"""
        return self.ident(p) in self._core_above or self.ident(os.path.realpath(p)) in self._core_above

    def glob_reaches(self, pat, paths, above=False, cross=False):
        """Can the pattern `pat` (absolute, normalized) expand to one of `paths` — `above`: or
        to a folder that holds one? The folder in front of the pattern is compared by identity
        and the rest name by name: a shell's `*` crosses neither a separator nor a leading dot.
        `cross`: a git pathspec, whose wildcards do cross them."""
        folder, pats = split_glob(pat)
        if not pats:
            return False
        fid = self.ident(folder)
        for p in paths:
            cur, names = os.path.normpath(p), []
            while True:
                parent = os.path.dirname(cur)
                if parent == cur:
                    break
                names.insert(0, os.path.basename(cur))
                cur = parent
                if self.ident(cur) != fid:
                    continue
                if cross:
                    if fnmatch.fnmatchcase(fold("/".join(names)), fold(glob_norm("/".join(pats)))):
                        return True
                elif names_match(names, pats, above):
                    return True
        return False

    def mentions_core(self, text):
        """Does a piece of inline code name the machine-wide install?"""
        if CORE_TEXT_RE.search(text):
            return True
        t = fold(os.path.normcase(text))     # (Windows: either slash)
        return any(fold(d) in t for d in self.core_dirs) or \
            any(fold(os.path.dirname(g) + os.sep + "cohorte-") in t for g in self.core_globs)

    # git state, cached
    def git_at(self, place, args):
        """run_git for a place: (directory, git dir or None)."""
        cwd, git_dir = place
        return run_git((["--git-dir", git_dir] if git_dir else []) + list(args), cwd)

    def head_at(self, place):
        """The branch checked out at `place`: its name, "" when there is none (detached HEAD,
        not a repository), None when git could not answer (budget spent)."""
        if place not in self._heads:
            r = self.git_at(place, ["symbolic-ref", "-q", "--short", "HEAD"])
            self._heads[place] = None if r is None else (r[1].strip() if r[0] == 0 else "")
        return self._heads[place]

    def current_branch(self, cwd):
        return self.head_at((cwd, None)) or None

    def checkout_key(self, place):
        """One key per checkout (a worktree and every folder below it): its own git dir. What
        a chain did to a checkout is remembered under it, wherever the chain `cd`s."""
        if place not in self._keys:
            r = self.git_at(place, ["rev-parse", "--absolute-git-dir"])
            d = r[1].strip() if r and r[0] == 0 and r[1].strip() else None
            # not a repository: the folder itself
            self._keys[place] = os.path.normcase(os.path.realpath(d or place[1] or place[0]))
        return self._keys[place]

    def common_dir(self, d):
        """The git dir shared by every worktree of the repository holding the folder `d`."""
        if d not in self._commons:
            r = run_git(["rev-parse", "--git-common-dir"], d)
            out = r[1].strip() if r and r[0] == 0 else ""
            self._commons[d] = os.path.realpath(os.path.join(d, out)) if out else None
        return self._commons[d]

    def remotes(self):
        """The project's remote names (`origin` when git can't list them)."""
        if self._remotes is None:
            r = run_git(["remote"], self.cwd0) if self.cwd0 else None
            names = r[1].split() if r and r[0] == 0 else []
            self._remotes = set(names) | {"origin"}
        return self._remotes

    def defaults(self):
        if self._defaults is None:
            if self.cfg["default_branches"]:
                self._defaults = list(self.cfg["default_branches"])
            else:
                d = ["main", "master"]
                if self.cwd0:
                    r = run_git(["symbolic-ref", "-q", "--short", "refs/remotes/origin/HEAD"],
                                self.cwd0)
                    if r and r[0] == 0 and "/" in r[1].strip():
                        name = r[1].strip().split("/", 1)[1]
                        if name not in d:
                            d.insert(0, name)
                self._defaults = d
        return self._defaults

    def is_default(self, branch):
        """Is `branch` (a name, or a refspec pattern) the default branch? Case is ignored: on
        a case-insensitive file system `MAIN` is the ref file `main`."""
        b = fold(branch)
        return any(fnmatch.fnmatchcase(fold(d), b) if any(c in b for c in "*?[")
                   else fold(d) == b for d in self.defaults())

    def git_alias(self, sub, cwd):
        key = (sub, cwd)
        if key not in self._aliases:
            r = run_git(["config", "--get", "alias." + sub], cwd)
            self._aliases[key] = r[1].strip() if r and r[0] == 0 and r[1].strip() else None
        return self._aliases[key]


# ══ core/hooks/gate/findings.py ══════════════════════════════════════════════
def norm_lower(s):
    return " ".join(s.lower().split())


def short(text, n=90):
    t = " ".join(text.split())
    return t if len(t) <= n else t[:n - 1] + "…"


class Findings(object):
    def deny(self, why):
        self.findings.append(("deny", why))

    def ask(self, why):
        self.findings.append(("ask", why))

    def unsure(self, why):
        self.findings.append(("unsure", why))

    def verdict(self):
        for level in ("deny", "ask", "unsure"):
            hits = [w for (lv, w) in self.findings if lv == level]
            if hits:
                uniq = []
                for h in hits:
                    if h not in uniq:
                        uniq.append(h)
                more = " (+%d more)" % (len(uniq) - 1) if len(uniq) > 1 else ""
                return level, uniq[0] + more
        return None

    # -- hidden text ----------------------------------------------------------
    def raw_deny(self, text):
        t = norm_lower(text)
        for p in self.ctx.deny_pats:
            if p.norm and p.norm in t:
                self.deny("`%s` is forbidden by the project's gate, and it appears in text "
                          "that will be executed" % p.text)
                return True
        return False

    def opaque(self, what, text):
        if self.raw_deny(text):
            return
        self.unsure("%s, so the gate can't check it against the rules — confirm (`%s`)"
                    % (what, short(text)))

    def unparseable(self, text, err):
        if self.raw_deny(text):
            return
        self.unsure("the gate can't parse this command (%s), so it can't verify it — confirm"
                    % err)


# ══ core/hooks/gate/rules.py ═════════════════════════════════════════════════
PUSH_REFS_MAX = 12          # branches of one push whose upstream is looked up


class RuleChecks(object):
    def branch_at(self, state):
        """The branch checked out at state.cwd: the one an earlier `git switch -c` of this
        chain created there, else HEAD on disk (None when detached / not a repo)."""
        made = self.made_here(state)
        if made is not None:
            return made[0]
        return self.ctx.current_branch(state.cwd)

    def branch_gated(self, state, here_unknown):
        if here_unknown or state.sticky or state.chain.moved or not state.cwd_known:
            return True
        b = self.branch_at(state)
        return b is None or self.ctx.is_default(b)

    # -- git push --------------------------------------------------------------
    def push_targets(self, state, here_unknown, inv=None, pi=None):
        """Branch names a bare `git push` may update, and whether that is unknown."""
        cwd = state.cwd
        names = set()
        if here_unknown:
            # the branch is not the one on disk at the call's directory: the checkout git
            # works in is resolved all the same (`git -C dir`, after `cd dir`) and so are the
            # branches the call may have put it on (`git checkout <b> && …`)
            place = self.git_place(inv, state) if inv is not None else (
                (state.cwd, None) if state.cwd_known else None)
            on = self.default_floor_branches(inv, state, place) if place is not None else None
            if on is None or place[1] is not None:
                return set(b for b in on or () if b), True
            key = self.ctx.checkout_key(place)
            guess = state.chain.guess.get(key, ())
            names = set(b for b in on if b and b not in guess)
            if not on or guess or key in state.chain.made or any(not b for b in on):
                return names, True
            cwd = place[0]
            specs = [b + s for b in names for s in ("@{push}", "@{upstream}")]
        else:
            cur = self.branch_at(state)
            if cur is None:
                return set(), True
            names.add(cur)
            if self.made_here(state) is not None:
                # created earlier in this chain: git keeps any branch.<name>.merge already in the
                # config, and a start point / --track may set one — where a bare push lands is not
                # known until it exists
                return names, True
            specs = ["@{push}", "@{upstream}"]
        for spec in specs:
            r = run_git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", spec], cwd)
            if r and r[0] == 0 and "/" in r[1].strip():
                names.add(r[1].strip().split("/", 1)[1])
        all_ = False
        unknown = False
        r = run_git(["config", "--get-regexp", r"^(push\.default|remote\..*\.(push|mirror))$"], cwd)
        if r and r[0] == 0:
            for line in r[1].splitlines():
                key, _, val = line.partition(" ")
                val = val.strip()
                if key == "push.default" and val == "matching":
                    all_ = True
                elif key.endswith(".mirror") and val.lower() in ("true", "yes", "on", "1"):
                    all_ = True
                    if pi is not None:
                        pi.mirror = True
                elif key.endswith(".push"):
                    # a push refspec of the configuration: where it lands, and whether it forces
                    unknown = True
                    n = normalize_ref(val.lstrip("+").rpartition(":")[2], dwim=True)
                    if n:
                        names.add(n)
                    if pi is not None and (val.startswith("+") or val.startswith(":")):
                        pi.plus_ref = True
        return names, True if unknown else (all_ and "ALL")

    def fresh_upstream(self, name, state):
        """Whether the config already holds an upstream for a branch this chain creates."""
        r = run_git(["config", "--get", "branch.%s.merge" % name], state.cwd)
        return r is None or (r[0] == 0 and bool(r[1].strip()))

    def eval_push(self, inv, state, here_unknown):
        pi = analyze_push_args(inv.git.args)
        inv.push = pi
        dests = set()
        unknown = False
        # where a push without an explicit destination lands is read from the config: one set
        # on this command line (`-c push.default=…`, GIT_CONFIG_*) or earlier in the call
        # (`git config push.default …`) is not the one on disk
        pre = inv.pre
        config = (inv.git.push_config or state.chain.push_config or any(
            a in ("HOME", "XDG_CONFIG_HOME") or (GIT_CONFIG_ENV_RE.match(a) and not (
                a == "GIT_CONFIG_COUNT" and pre.values.get(a) is not None
                and not pre.values[a].dynamic and pre.values[a].value.strip() == "0"))
            for a in (pre.assigns if pre else ())))
        # the configuration this command reads beyond the one on disk: `-c`, and what the call
        # wrote earlier (`git config remote.origin.push …`)
        cfg = dict(state.chain.config)
        cfg.update(inv.git.config)
        if any(k.startswith("remote.") and k.endswith(".mirror") and v.strip().lower() in ("true", "yes", "on", "1")
               for k, v in cfg.items()):
            pi.mirror = True
        made = None if here_unknown else self.made_here(state)
        touches = pi.all or pi.mirror
        refs = pi.positionals if pi.repo is not None else pi.positionals[1:]
        skip = False
        for r in refs:
            if skip:
                skip = False
                continue
            if r.dynamic:
                if BRANCH_SUBST_RE.match(r.raw) and not here_unknown:
                    cur = self.branch_at(state)
                    if cur:
                        dests.add(cur)
                        continue
                unknown = True
                continue
            v = r.value
            if v == "tag":
                skip = True
                continue
            v = v.lstrip("+")
            if v == ":":
                continue           # the matching refspec: counted as --all (git.py)
            if ":" in v:
                src, dst = v.split(":", 1)
                if not dst:
                    dst = src
            else:
                src = dst = v
            if dst in ("HEAD", "@") or (":" not in v and src in ("HEAD", "@")):
                names, unk = self.push_targets(state, here_unknown, inv)
                dests |= names
                unknown = unknown or unk is True or config
                touches = touches or unk == "ALL"
                continue
            n = normalize_ref(dst, dwim=True)
            if n is None:
                continue
            dests.add(n)
            fresh = made is not None and made[0] == src
            if ":" not in v and config:
                unknown = True     # `git push origin feat` maps through push.default / remote.*.push
            elif fresh and ":" not in v and (made[1] or self.fresh_upstream(src, state)):
                unknown = True     # just created, but it may already track something
            elif ":" not in v and not here_unknown and n == src and not fresh and len(dests) > PUSH_REFS_MAX:
                unknown = True     # (a push of that many branches: their upstreams are not looked up)
            elif ":" not in v and not here_unknown and n == src and not fresh:
                rr = run_git(["rev-parse", "--abbrev-ref", "--symbolic-full-name",
                              src + "@{upstream}"], state.cwd)
                if rr and rr[0] == 0 and "/" in rr[1].strip():
                    dests.add(rr[1].strip().split("/", 1)[1])
        # (`git push --tags` with no refspec pushes the tags, and nothing else)
        if not refs and not pi.all and not pi.mirror and not (pi.tags and not config):
            names, unk = self.push_targets(state, here_unknown, inv, pi)
            dests |= names
            unknown = unknown or unk is True or config
            touches = touches or unk == "ALL" or pi.mirror
            # what `-c` itself says of a bare push: every matching branch, a push refspec,
            # the upstream it names
            for key, val in sorted(cfg.items()):
                if key == "push.default" and val.strip().lower() == "matching":
                    touches = True
                elif key.startswith("remote.") and key.endswith(".push") or \
                        key.startswith("branch.") and key.endswith(".merge"):
                    if val.startswith("+"):
                        pi.plus_ref = True
                    n = normalize_ref(val.lstrip("+").rpartition(":")[2], dwim=True)
                    if n:
                        dests.add(n)
        if state.chain.upstreams and (not refs or any(
                not r.dynamic and ":" not in r.value and r.value != "tag" for r in refs)):
            # `git branch -u origin/<name>` earlier in the call: with push.default=upstream a
            # push of the branch lands on the upstream it was just given — the default branch
            # only under that setting, so that one is a "may reach" (asked), not a known target
            if any(self.ctx.is_default(u) for u in state.chain.upstreams):
                unknown = True
            dests |= set(u for u in state.chain.upstreams if not self.ctx.is_default(u))
        touches = touches or any(self.ctx.is_default(d) for d in dests)
        inv.push_touches = touches
        inv.push_unknown = unknown or (pi.wild and not dests)
        defaults = "/".join("`%s`" % d for d in self.ctx.defaults()[:2])
        if pi.force_like and touches:
            self.deny("a force push or remote deletion that reaches the default branch %s is "
                      "never allowed in a Cohorte project (built-in hard floor: %s). Push to a "
                      "feature branch instead; the remote's branch protection is the real "
                      "boundary" % (defaults, short(inv.seg.text, 70)))
        elif pi.force_like and inv.push_unknown:
            self.ask("force push (or remote deletion) whose destination the gate can't resolve "
                     "— make sure it does not reach %s, then confirm" % defaults)
        elif pi.wild:
            self.ask("`git push` with arguments computed at run time — the gate can't tell if "
                     "it forces or where it lands; confirm")

    # -- config rules ------------------------------------------------------------
    def match_inv(self, pat_seg, inv):
        if inv is None:
            return None
        if pat_seg.prefix_only:
            return "match" if (pat_seg.name in inv.prefixes or pat_seg.name == inv.name) else None
        if pat_seg.name == "git":
            if inv.name != "git" or inv.git is None:
                return None
            g = inv.git
            if g.sub is None:
                return "possible" if g.dynamic_global else None
            if pat_seg.git.sub is None:
                return "match"
            if pat_seg.git.sub != g.sub:
                return None
            if g.sub == "push" and inv.push is not None:
                return match_push(pat_seg.git.args, g.args, inv.push)
            return match_args(pat_seg.git.args, g.args, git=True)
        best = self.match_cmdlet(pat_seg, inv.seg)
        if best == "match":
            return best
        cands = [(inv.name, inv.args)] + ([inv.core] if inv.core else []) + inv.cores
        pcands = [(pat_seg.name, pat_seg.args)] + ([pat_seg.core] if pat_seg.core else [])
        for pn, pa in pcands:
            for cn, ca in cands:
                if pn != cn:
                    continue
                r = match_args(pa, ca, aliases=FLAG_ALIASES.get(cn),
                               script=bool(INTERP_RE.match(cn)) or cn in SCRIPT_INTERPS)
                if r == "match":
                    return r
                best = best or r
        return best

    def end_of_options(self, pat_seg, inv):
        """What to write when the words xargs appends are what might match: after a literal
        `--` they cannot be options, so `xargs rm -f --` is no longer a possible `rm -rf`."""
        if not inv.args or not is_appended(inv.args[-1]) or inv.git is not None or pat_seg.name != inv.name:
            return ""
        if re.search(r"\s(-[A-Za-z]*[Ii]|--replace)", inv.seg.text):
            return ""              # `xargs -I{} rm {}`: the names are put where `{}` is, not at the end
        ended = list(inv.args[:-1]) + [static_word("--"), inv.args[-1]]
        if match_args(pat_seg.args, ended, aliases=FLAG_ALIASES.get(inv.name)) is not None:
            return ""
        run = " ".join(w.raw for w in [static_word(inv.name)] + list(inv.args[:-1]))
        lead = "xargs" if re.match(r"xargs\s+%s(\s|$)" % re.escape(inv.name), inv.seg.text) else "xargs …"
        return (", or write `%s %s --`: after `--` the names xargs reads cannot be options"
                % (lead, short(run, 40)))

    def match_config(self, inv, state, here_unknown):
        ctx = self.ctx
        for p in ctx.deny_pats:
            if p.multi or not p.segs:
                continue
            r = self.match_inv(p.segs[0], inv)
            if r == "match":
                self.deny("`%s` is forbidden by the project's gate (gate-config.json deny)" % p.text)
            elif r == "possible":
                self.unsure("`%s` builds arguments at run time and might match the deny rule `%s` "
                            "— confirm%s" % (short(inv.seg.text, 60), p.text, self.end_of_options(p.segs[0], inv)))
        for p in ctx.ask_pats:
            if p.multi or not p.segs:
                continue
            if self.match_inv(p.segs[0], inv):
                self.ask("`%s` is a gated command — confirm first (gate-config.json ask)" % p.text)
        for p in ctx.branch_pats:
            if p.multi or not p.segs:
                continue
            if not self.match_inv(p.segs[0], inv):
                continue
            gated = self.branch_gated(state, here_unknown)
            why = "the branch is the default branch or can't be determined"
            if inv.push is not None and (inv.push_touches or inv.push_unknown):
                gated = True
                why = "the push reaches the default branch (or its destination is unknown)"
            if gated:
                self.ask("`%s` is gated on the default branch %s and %s — confirm "
                         "(it runs freely on feature branches)"
                         % (p.text, "/".join("`%s`" % d for d in ctx.defaults()[:2]), why))

    def multi_patterns(self, segs, invs, state):
        def ns(s):
            return ";" if s in (";", "\n", None) else s
        tiers = [("deny", self.ctx.deny_pats), ("ask", self.ctx.ask_pats),
                 ("branch", self.ctx.branch_pats)]
        for tier, pats in tiers:
            for p in pats:
                if not p.multi:
                    continue
                k = len(p.segs)
                for start in range(0, len(segs) - k + 1):
                    ok = True
                    for j, ps in enumerate(p.segs):
                        if not self.match_inv(ps, invs[start + j]):
                            ok = False
                            break
                        if j < k - 1 and ns(segs[start + j].sep) != ns(ps.sep):
                            ok = False
                            break
                    if not ok:
                        continue
                    if tier == "deny":
                        self.deny("`%s` is forbidden by the project's gate" % p.text)
                    elif tier == "ask" or self.branch_gated(state, False):
                        self.ask("`%s` is a gated command sequence — confirm" % p.text)
                    break


# ══ core/hooks/gate/protect.py ═══════════════════════════════════════════════
# The commands `protect` reads a write, move, delete or chmod from (keep in step with it).
WRITERS = set("""rm unlink shred rmdir srm trash trash-put mv cp install ln rsync scp ditto touch
mkdir mkfifo mknod tar bsdtar gtar unzip 7z cpio tee truncate sed gsed perl ruby dd curl wget chmod
chown chgrp chflags chattr setfacl xattr find sort rimraf del del-cli trash-cli""".split())
# Programs that read the files they are given (beyond patterns.READ_ONLY), and commands whose
# words the gate reads in their own way: a protected file among their arguments is no write.
READERS = READ_ONLY | set("""gh glab cohorte source . xargs eval less more bat file du tree od hexdump
strings cksum sum readlink open code exec command builtin type hash man help kill export unset
set alias trap wait sleep exit return shellcheck jsonlint yamllint ajv""".split())
HANDED_READS = {"--check", "--list-different", "-l", "--dry-run", "--diff", "--validate", "--lint", "--help", "--version"}
HANDED_WRITES = {"--write", "--fix", "-w", "-i", "--in-place", "-o", "--output", "--output-file", "--out"}
REMOVERS = ("rm", "unlink", "shred", "rmdir", "srm", "trash", "trash-put", "rimraf", "del", "del-cli",
            "trash-cli")

# What each of them takes, read by the one option parser (options.py): clusters (`-sSLo f`),
# attached values (`-of`, `--output=f`) and shortened long options (`--outp f`) are options, not
# file names. Only what decides a role or takes a value is listed — an option a table does not
# know never takes the next word, so that word is checked as a file.
WRITER_SPECS = {wname: OptSpec(wopts) for wname, wopts in {
    "cp": "t|target-directory= S|suffix= r R a|archive recursive l|link s|symbolic-link "
          "T|no-target-directory backup? sparse= reflink? preserve? no-preserve= Z context? "
          "v f i n p u x d H L P b c X",
    "mv": "t|target-directory= S|suffix= T|no-target-directory backup? Z context? f i n u v b h",
    "install": "t|target-directory= m|mode= o|owner= g|group= S|suffix= B= f= d|directory "
               "T|no-target-directory backup? Z context? strip-program= v p c b C D s U M",
    "ln": "t|target-directory= S|suffix= T|no-target-directory s|symbolic backup? f i n v r L P b h F",
    "rsync": "e|rsh= r|recursive a|archive f|filter= B|block-size= T|temp-dir= M|remote-option= "
             "exclude= include= link-dest= compare-dest= copy-dest= exclude-from= include-from= "
             "files-from= log-file= backup-dir= suffix= chmod= chown= max-size= min-size= bwlimit= "
             "port= timeout= rsync-path= out-format= password-file= partial-dir= info= debug= "
             "address= sockopts= iconv= compress-level= skip-compress= max-delete= modify-window= "
             "usermap= groupmap= write-batch= only-write-batch= read-batch= protocol= "
             "checksum-choice= checksum-seed= contimeout= stop-after= stop-at= max-alloc=",
    "scp": "c= D= F= i= J= l= o= P= S= X= r",
    "ditto": "arch= bom= rsrc",
    "touch": "r|reference= t= d|date= A= time= c|no-create a m h|no-dereference",
    "mkdir": "m|mode= Z context? p|parents v|verbose",
    "mkfifo": "m|mode= Z context?",
    "mknod": "m|mode= Z context?",
    "truncate": "s|size= r|reference= c|no-create o|io-blocks",
    "tee": "a|append i|ignore-interrupts p output-error?",
    "sed": "n|quiet silent E|regexp-extended r s|separate u|unbuffered z|null-data posix "
           "sandbox debug a l|line-length= e|expression= f|file= i?|in-place? I?",
    "sort": "o|output= k|key= t|field-separator= S|buffer-size= T|temporary-directory= "
            "compress-program= files0-from= batch-size= parallel= sort= random-source= "
            "b d f g i M h n R r V c C m s u z",
    # (the options that write a file, then the other short ones that take a value)
    "curl": "o|output= D|dump-header= c|cookie-jar= trace= trace-ascii= stderr= etag-save= hsts= "
            "alt-svc= libcurl= output-dir= O|remote-name remote-name-all J|remote-header-name "
            "A= b= C= d= e= E= F= H= K= m= P= Q= r= t= T= u= U= w= x= X= y= Y= z= "
            "s|silent S|show-error L|location f|fail i|include I|head k|insecure v|verbose "
            "g|globoff a|append B G|get j l M n N p q R Z|parallel 0 1 2 3 4 6",
    "wget": "O|output-document= o|output-file= a|append-output= P|directory-prefix= "
            "save-cookies= warc-file= e= t= T= w= Q= U= l= A= R= D= I= X= B= i= "
            "q|quiet v|verbose d|debug c|continue N|timestamping S|server-response r|recursive "
            "k|convert-links p|page-requisites m|mirror b|background F x E H L K n 4 6",
    "tar": "c|create x|extract|get r|append u|update t|list A|catenate|concatenate d|diff|compare "
           "delete f|file= C|directory|cd= b|blocking-factor= T|files-from= X|exclude-from= "
           "I|use-compress-program= H|format= K|starting-file= L|tape-length= N|newer= V|label= "
           "g|listed-incremental= F|info-script= exclude= strip-components= transform= s= "
           "to-command= owner= group= mode= mtime= one-top-level? wildcards anchored "
           "z j J v p k m o O P S W U a n h w M l B G R Z y",
}.items()}
NO_OPTIONS = OptSpec("")
WRITER_SPECS["gsed"] = WRITER_SPECS["sed"]
WRITER_SPECS["bsdtar"] = WRITER_SPECS["gtar"] = WRITER_SPECS["tar"]
# Options of curl and wget whose value is a file they write.
OUTPUT_LETTERS = {"curl": "oDc", "wget": "Ooa", "sort": "o"}
OUTPUT_OPTS = {"curl": ("--output", "--dump-header", "--cookie-jar", "--trace", "--trace-ascii",
                        "--stderr", "--etag-save", "--hsts", "--alt-svc", "--libcurl"),
               "wget": ("--output-document", "--output-file", "--append-output", "--save-cookies",
                        "--warc-file")}
# A symbolic mode that starts with a dash (`chmod -r f`, `chmod -rwx f`) is the mode, not options.
DASH_MODE_RE = re.compile(r"^-[rwxXst]+(,[ugoa]*[-+=][rwxXstugo]*)*$")
# chmod's own options; any other word that starts with a dash is a mode (`-o`, `-x+r`) or an
# ACL operation (`-E`, `-N`): no mode word comes before the files then
CHMOD_OPTS_RE = re.compile(r"^-[RfvhHLPc]+$")
SED_W_RE = re.compile(r"(?:^|[\s;{}/gpIi0-9$])w[ \t]*([^\s;}'\"]+)")
AWK_OUT_RE = re.compile(r">>?\s*\"([^\"]+)\"")
# find: the options in front of its start paths, the tests on a name, what ends a plain AND chain.
FIND_GLOBAL = {"-H", "-L", "-P", "-E", "-X", "-d", "-s", "-x"}
FIND_NAME_TESTS = {"-name": (False, False), "-iname": (False, True), "-path": (True, False),
                   "-wholename": (True, False), "-ipath": (True, True), "-iwholename": (True, True)}
FIND_RUNS = ("-exec", "-execdir", "-ok", "-okdir")
FIND_WRITES = ("-fprint", "-fprint0", "-fprintf", "-fls")
# What `find -exec` may run on every file without changing it
FIND_READS = (READ_ONLY | set("file du od hexdump strings cksum sum readlink".split())) - \
    {"sed", "sort", "git", "find", "env", "cd"}
GIT_RM_SPEC = OptSpec("r f|force n|dry-run q|quiet k cached ignore-unmatch sparse v|verbose "
                      "pathspec-from-file= pathspec-file-nul")

WORKTREE_ADD_SPEC = OptSpec("b= B= d|detach f|force checkout guess-remote track lock reason= orphan q|quiet "
                            "relative-paths")

VAR_RE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*|[0-9]+)\}|\$([A-Za-z_][A-Za-z0-9_]*|[0-9])")
VAR_USE_RE = re.compile(r"\$\{?[!#]?([A-Za-z_][A-Za-z0-9_]*|[0-9]+)")

PROTECTED_HINT_RE = re.compile(r"(^|/)\.claude(/|$)|gate-config\.json|preflight\.ok|ship\.ok|"
                               r"settings(\.local)?\.json|cohorte-gate\.(?:py|cjs)|pipeline\.json|"
                               r"cohorte-ui|CLAUDE_CONFIG_DIR", re.I)

# -- inside a cohorte run (COHORTE_RUN_ID in the hook's environment: the hook is a child of the run) --------------
# The `cohorte` verbs an agent of a run may call: reads only. Everything else moves the company flow.
READ_VERBS = {"doctor", "specs", "metrics", "version", "--version", "-v", "help", "--help", "-h",
              "sync"}  # no move of the flow: guard_unwire denies it to a run, for a reason of its own
PTY_TOOLS = {"script", "expect", "unbuffer", "socat", "empty", "ttyrec", "tmux", "screen", "faketty", "pty"}
# The builtins that set, export or drop a variable of the shell that goes on
ENV_BUILTINS = {"unset", "export", "declare", "typeset", "readonly", "local"}
PTY_CODE_RE = re.compile(r"\bpty\b|node-pty|openpty|forkpty|posix_openpt")
RUNNERS = {"npx", "bunx", "pnpx"}
DLX = {"pnpm", "yarn", "bun"}
BASH_WRITE_MSG = ("write files with Write/Edit (the gate checks ownership on them), not Bash. Bash is for the "
                  "project's commands (test, lint, typecheck, build, generate, install, migrations, git read-only)")
INTERP_WRITE_RE = re.compile(r"\bopen\s*\([^)]*,\s*(?:mode\s*=\s*)?[rbt]?['\"][rbt+]*[wax]|\.write_(?:text|bytes)\s*\(|"
                             r"\b(?:writeFileSync|appendFileSync|writeFile|appendFile|mkdirSync|rmSync|unlinkSync|"
                             r"renameSync|copyFileSync|createWriteStream|cpSync|symlinkSync|linkSync|truncateSync|rmdirSync|"
                             r"mkdtempSync|writeSync)\s*\(|\bshutil\.(?:copy\w*|move|rmtree)\s*\(|"
                             r"\bos\.(?:remove|unlink|rename|replace|makedirs|mkdir|rmdir)\s*\(|\bBun\.write\s*\(|"
                             r"\bDeno\.write\w*\s*\(|\bFile\.(?:write|open\s*\([^)]*['\"][wa])|"
                             r"\bfs(?:\.promises|/promises)?\.(?:rm|cp|rename|unlink|mkdir|truncate|symlink)\w*\s*\(|"
                             r"\.(?:unlink|touch|rmdir|write_text|write_bytes|rename|replace)\s*\(|\bos\.truncate\s*\(|"
                             r"\bFileUtils\.\w+|\bfile_put_contents\s*\(|\bfopen\s*\([^)]*,\s*['\"][waxc]|"
                             r"\bopen\s*\(?[^;,]*,\s*['\"]\+?>")
HANDED_TEXT_RE = re.compile(r"gate-config\.json|preflight\.ok|ship\.ok|\.claude/settings(\.local)?\.json|"
                            r"cohorte-gate\.(?:py|cjs)|\.claude/profile\.json|\.claude/cohorte(-ui)?/", re.I)
PROTECTED_BASENAMES = {"gate-config.json", "preflight.ok", "ship.ok", "settings.json", "settings.local.json", "profile.json",
                      "cohorte-gate.py", "cohorte-gate.cjs", "pipeline.json", ".claude", "hooks", "~", "",
                      ".", ".."}


def in_run():
    """The command comes from a cohorte run: a stage, or anything in a background drive."""
    return os.environ.get("COHORTE_RUN_ID") is not None or os.environ.get("COHORTE_DETACHED") == "1"


def cohorte_cli_args(inv, strict=False):
    """The arguments after the `cohorte` CLI when this invocation runs it — by name (`cohorte`, `/usr/local/bin/
    cohorte`), through a package runner (`npx -y @plica/cohorte@1`, `npx cohorte@4`, `pnpm dlx cohorte`, `npm exec cohorte --`, `bunx`) or
    as `node …/bin/cli.js` — else None. `strict`: a `node …/bin/cli.js` counts only when its path says cohorte
    (`node_modules/cohorte/bin/cli.js`) or its package.json is cohorte's: other projects have a bin/cli.js too."""
    name = inv.name
    vals = [w.value for w in inv.args]
    if name == "cohorte":
        return vals
    if name in ("node", "nodejs", "bun"):
        script = [w for w in inv.args if not is_flag_word(w)]
        if not script:
            return None
        v = fold(script[0].value.replace("\\", "/"))
        k = vals.index(script[0].value) if script[0].value in vals else 0
        if os.path.basename(v) == "cohorte":
            return vals[k + 1:]
        if v.endswith("bin/cli.js") or v.endswith("bin/flow.js"):
            if not strict or "cohorte" in v or _package_is_cohorte(script[0].value):
                return vals[k + 1:]
        return None
    if name in RUNNERS or (name in DLX and vals[:1] in (["dlx"], ["exec"], ["x"])) or \
            (name == "npm" and vals[:1] in (["exec"], ["x"])):
        # the program the runner starts is its first word that is no option of its own —
        # not a later one (`npx vitest run cohorte`: a test filter)
        k = 0 if name in RUNNERS else 1
        while k < len(vals):
            v = vals[k]
            if v in ("-p", "--package", "-c", "--call", "-w", "--workspace", "--filter", "-F", "-C", "--dir", "--cwd"):
                k += 2
            elif v.startswith("-"):
                k += 1
            else:
                break
        if k < len(vals) and re.match(r"^(@plica/)?cohorte(@\S*)?$", vals[k]):
            rest = vals[k + 1:]
            return rest[1:] if rest[:1] == ["--"] else rest
    return None


def _package_is_cohorte(script):
    """Is `<dir>/../package.json` (for `<dir>/bin/cli.js`) the cohorte package?"""
    try:
        pj = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(expand_home(script)))), "package.json")
        with open(pj, "r", encoding="utf-8") as fh:
            head = re.sub(r'"name"\s*:\s*"', '"name": "', fh.read(4096))
            return '"name": "@plica/cohorte"' in head or '"name": "cohorte"' in head
    except Exception:
        return False


def suspicious(tail, raw):
    """For a path the gate can't resolve: could it name a protected file? Its static tail
    decides — `…/.claude/pipeline-metrics.jsonl` can't, `$DIR/.claude/settings.json` can, and
    neither can `$DIR/cohorte/lib/project.js` be told from the machine-wide core."""
    if tail and (CORE_TAIL_RE.search(tail) or CORE_TEXT_RE.search(tail)):
        return True
    base = fold(os.path.basename(tail.rstrip("/"))) if tail else ""
    if any(c in base for c in GLOB_META) and "/" in tail:       # (`$D/.claude/*.ok`, `$D/.claude/*`)
        folder = os.path.dirname(tail.rstrip("/"))
        return bool(PROTECTED_HINT_RE.search(as_disk(folder))) and any(name_match(b, base) for b in PROTECTED_BASENAMES if len(b) > 2)
    if tail and "/" in tail and base not in PROTECTED_BASENAMES and not tail.endswith("/"):
        return False
    # (the word as the shell reads it: `"$D/.claude"` ends with `.claude`, not with a quote)
    return bool(PROTECTED_HINT_RE.search(raw.replace('"', "").replace("'", "")) or
                PROTECTED_HINT_RE.search(as_disk(tail or "")))


def unquoted(raw):
    """A word without the quotes around its parts (`"$PWD/.claude/"*`); as it is when a part holds more than text."""
    parts = re.findall(r"""\"([^"\\`]*)\"|'([^'\\`$"]*)'|([^"'\\`]+)|(.)""", raw, re.S)
    return raw if any(p[3] for p in parts) else "".join(p[0] + p[1] + p[2] for p in parts)


GLOB_SECONDS = 1.0


def expand_glob(pat):
    """(up to 500 paths the absolute pattern names, whether the time was enough to look)."""
    end = time.monotonic() + GLOB_SECONDS
    folder, comps = split_glob(os.path.normpath(pat))
    found = [folder]
    for c in comps:
        out = []
        for d in found:
            if time.monotonic() > end:
                return [], False
            if not any(x in c for x in GLOB_META):
                out += [os.path.join(d, c)] if os.path.lexists(os.path.join(d, c)) else []
                continue
            try:
                out += [os.path.join(d, n) for n in os.listdir(d) if name_match(n, c)]
            except OSError:
                pass
        found = out
    tail = "/" if pat.endswith(("/", os.sep)) else ""
    return [p + tail for p in found[:500] if not tail or os.path.isdir(p)], True


class SelfProtection(object):
    def path_key(self, w, state):
        v = expand_home(w.value)
        if not os.path.isabs(v) and state.cwd_known:
            v = os.path.join(state.cwd, v)
        return os.path.normpath(v)

    def written_key(self, w, state):
        """How a file the call wrote is remembered: by identity (context.py), so `./y.sh`,
        `y.sh` and `Y.SH` on a volume that ignores case are one file."""
        p = self.path_key(w, state)
        return self.ctx.ident(p) if os.path.isabs(p) else ("", p)

    def remember_written(self, w, state):
        """The call writes (copies, downloads, extracts into) `w`: running it later in the
        same call runs content the gate has not read."""
        if not w.dynamic and not w.value:
            return                      # (`sed -i '' …`: BSD's empty backup suffix, no file)
        if w.dynamic:
            known = self.known_words(w, state)
            if known is None:
                return
            for k in known:
                state.written.add(self.written_key(k, state))
                state.chain.contents.pop(self.written_key(k, state), None)
                state.chain.appended.pop(self.written_key(k, state), None)
            return
        state.written.add(self.written_key(w, state))
        state.chain.contents.pop(self.written_key(w, state), None)
        state.chain.appended.pop(self.written_key(w, state), None)

    def was_written(self, w, state):
        """Did the call write the file `w` (a static word), or a folder that holds it?"""
        if not state.written:
            return False
        p = self.path_key(w, state)
        if not os.path.isabs(p):
            return state.cwd_written or ("", p) in state.written
        return any(k in state.written for k in self.ctx.chain(p))

    def known_texts(self, w, state):
        """What a run-time word may expand to, when every variable in it is one the gate can
        resolve: $CLAUDE_PROJECT_DIR, $HOME, $PWD, and a NAME the call itself gave literal
        values (`F=.claude/x; … "$F"`, `for f in a b; do … "$f"`). A list of (text, is a
        glob) — empty when anything else is left."""
        if w.substs or re.search(r"[<>=]\(", w.raw):
            return []                 # `<(cmd)`: a pipe the shell makes, not a path it names
        t = unquoted(w.raw)
        fixed = {}
        for var, val in (("CLAUDE_PROJECT_DIR", os.environ.get("CLAUDE_PROJECT_DIR")),
                         ("CLAUDE_CONFIG_DIR", os.environ.get("CLAUDE_CONFIG_DIR")),
                         ("HOME", home_dir()),
                         ("PWD", state.cwd if state.cwd_known else None)):
            if val and var not in state.rebound:
                # Forward slashes: a Windows value (C:\\Users\\…) would otherwise read as
                # shell escapes below and every expanded path would look suspect.
                fixed[var] = val.replace("\\", "/")
        outs = [("", w.glob)]
        at = 0
        for m in VAR_RE.finditer(t):
            name = m.group(1) or m.group(2)
            if name in fixed:
                alts = [(fixed[name], False)]
            else:
                vals = state.vars.get(name)
                if not vals:
                    return []
                # unquoted, a value is split into words and expanded as a pattern
                if w.split and any(re.search(r"\s", v) for v, _ in vals):
                    return []
                alts = [(v, g or (w.split and any(c in v for c in "*?["))) for v, g in sorted(vals)]
            lit = t[at:m.start()]
            outs = [(o + lit + v, og or g) for o, og in outs for v, g in alts]
            if len(outs) > 64:
                return []
            at = m.end()
        outs = [(o + t[at:], g) for o, g in outs]
        if any("$" in o or "`" in o or "'" in o or '"' in o or "\\" in o for o, _ in outs):
            return []
        return outs

    def known_code(self, w, state):
        """The code an interpreter is given in double quotes with shell variables in it
        (`python3 -c "…open('$F/a.json')…"`), when the call itself gave each of them literal
        text that cannot end a string of the code or start anything in it — letters, digits
        and `/._-+@:,=~` only. The texts it may be, or [] when the gate cannot tell: another
        variable, a value read from a pattern, a file or a command, a quote inside."""
        t = w.raw
        if w.substs or len(t) < 2 or t[0] != '"' or t[-1] != '"':
            return []
        t = t[1:-1]
        if '"' in t or "`" in t or "\\" in t or re.search(r"\$[^A-Za-z_{]", t):
            return []
        outs = [""]
        at = 0
        for m in VAR_RE.finditer(t):
            name = m.group(1) or m.group(2)
            vals = state.vars.get(name)
            if not vals or name in state.rebound or any(
                    g or not re.match(r"^[A-Za-z0-9/._+@:,=~-]*$", v) for v, g in vals):
                return []
            lit = t[at:m.start()]
            outs = [o + lit + v for o in outs for v, _ in sorted(vals)]
            if len(outs) > 16:
                return []
            at = m.end()
        outs = [o + t[at:] for o in outs]
        return [] if any("$" in o for o in outs) else outs

    def known_text(self, w, state):
        """The one text a run-time word expands to (see known_texts), else None."""
        outs = self.known_texts(w, state)
        return outs[0][0] if len(outs) == 1 else None

    def known_words(self, w, state):
        """The static words a run-time word may be, or None when the gate cannot tell."""
        outs = self.known_texts(w, state)
        if not outs:
            return None
        words = []
        for t, g in outs:
            nw = static_word(t)
            nw.glob = bool(g)
            words.append(nw)
        return words

    def tracked_hint(self, w, state):
        """A run-time word the gate cannot resolve, built from a variable the call gave a
        literal (`${x%}`, `${x[0]}`, `${!y}`, `"${f%.json}.json"`): may it name a protected
        file? Judged on the values the variable was given."""
        for n in VAR_USE_RE.findall(w.raw):
            for val, _g in state.vars.get(n) or state.near.get(n, ()):
                names = [val] + [v for v, _ in state.vars.get(val) or ()]      # (`${!y}`)
                for t in names:
                    if PROTECTED_HINT_RE.search(t) or CORE_TEXT_RE.search(t):
                        return True
                    if self.classify_path(static_word(t), state, "delete") is not None:
                        return True
        return False

    def through_links(self, v, state):
        """`v` (absolute) read through a link the call itself made — not on disk yet."""
        for dst, src in state.chain.links.items():
            if v == dst or v.startswith(dst + os.sep) or v.startswith(dst + "/"):
                return src + v[len(dst):]
        return v

    def classify_path(self, w, state, mode, relocated=False):
        ctx = self.ctx
        if w.dynamic:
            known = self.known_words(w, state)
            if known is None:
                if suspicious(w.value.split(DYN)[-1], w.raw) or self.tracked_hint(w, state) or \
                        self.uses_hint(w, state):
                    return "suspect"
                return None
            if len(known) > 1:
                kinds = [self.classify_path(k, state, mode, relocated) for k in known]
                return next((k for k in ("core", "protected", "suspect") if k in kinds), None)
            w = known[0]
        v = expand_home(w.value)
        if not v:
            return None
        if v.startswith("~"):
            # `~+` is the current directory; `~-`, `~name` (another home, a zsh named
            # directory) are folders the gate cannot name
            m = re.match(r"^~([^/\\]*)(.*)$", v)
            if m.group(1) == "+":
                v = "." + m.group(2)
            else:
                return "suspect" if suspicious(m.group(2).lstrip("/\\") or "~", v) else None
        if not os.path.isabs(v):
            if relocated or not state.cwd_known:
                return "suspect" if suspicious(v, v) else None
            v = os.path.join(state.cwd, v)
        if state.chain.links:
            v = self.through_links(os.path.normpath(v), state)
        deleting = mode in ("delete", "recursive", "chmod", "handed")
        targets = [v]
        if w.glob:
            pat = os.path.normpath(v)
            folder = split_glob(pat)[0]
            if ctx.in_core(pat) or ctx.in_core(folder):
                return "core"
            # name by name: `rm *.json` at the root cannot reach `.claude/settings.json`
            if deleting and ctx.core_below(folder) and \
                    ctx.glob_reaches(pat, ctx.core_dirs + [os.path.dirname(g) for g in ctx.core_globs],
                                     above=True):
                # `rm -rf ~/.claude/*`: the glob may reach the install
                return "core" if mode == "delete" else "suspect"
            if ctx.glob_reaches(pat, ctx.delete_protected if deleting else ctx.protected):
                return "protected"
            if deleting and ctx.glob_reaches(pat, ctx.delete_protected, above=True):
                return "protected" if mode == "delete" else "suspect"
            targets, whole = expand_glob(v)
            if not whole:
                return "suspect"
        for t in targets:
            cands = {os.path.normpath(os.path.abspath(t)), os.path.realpath(t)}
            if mode == "delete" and not t.endswith(("/", os.sep)) and os.path.islink(t):
                # deleting or moving a link removes the link, not what it points to: only a
                # link that is itself one of the files counts
                me = os.path.join(os.path.realpath(os.path.dirname(os.path.abspath(t))), os.path.basename(t))
                if ctx.in_core(os.path.dirname(me)):
                    return "core"
                if any(fold(me) == fold(os.path.join(os.path.realpath(os.path.dirname(p)), os.path.basename(p)))
                       for p in ctx.delete_protected):
                    return "protected"
                continue
            for cand in cands:
                if ctx.in_core(cand):
                    return "core"
                if ctx.is_protected(cand, deleting):
                    return "protected"
                if deleting:
                    if ctx.core_below(cand):
                        return "core" if mode == "delete" else "suspect"
                    if ctx.protected_below(cand):
                        return "protected" if mode == "delete" else "suspect"
        return None

    def check_owner(self, w, state, mode, via, relocated=False, existing=False):
        """Surface ownership for a Bash write — best effort: a target the gate can't resolve
        statically (a run-time word, a relative path after an unresolvable `cd`) is let
        through, never asked about (an ask is a deny in unattended runs)."""
        try:
            t = self.known_text(w, state) if w.dynamic else w.value
            if not t:
                return
            v = expand_home(t)
            if not os.path.isabs(v):
                if relocated or not state.cwd_known:
                    return
                v = os.path.join(state.cwd, v)
            if existing and not os.path.exists(v):
                return
            why = self.ctx.owner.judge(v)
            inside = self.ctx.owner.base_of(os.path.realpath(os.path.normpath(v))) is not None
        except Exception as e:
            warn("surface ownership could not judge `%s`: %s: %s" % (w.raw, type(e).__name__, e))
            return
        verb = {"write": "write", "delete": "delete or move", "recursive": "write into",
                "chmod": "change the permissions of"}.get(mode, "write")
        if why:
            self.deny("%s would %s `%s`: %s" % (via, verb, w.raw, why))
        elif inside:
            # COH-34: a surface agent writes files with Write/Edit only — a shell write in the
            # checkout prompts the developer and skips the ownership check edit tools get.
            self.deny("%s would %s `%s` from Bash — %s" % (via, verb, w.raw, BASH_WRITE_MSG))

    def check_interpreter_write(self, inv, seg):
        """COH-34: a surface agent's inline script (`python3 - <<EOF`, `python -c`, `node -e`, …)
        that writes files — best effort, on the script text only (a script file is the project's)."""
        if self.ctx.owner is None or not (INTERP_RE.match(inv.name) or inv.name in SCRIPT_INTERPS):
            return
        code = [w.value for w in inv.args if not w.dynamic or w.value] + [h.body for h in seg.heredocs]
        if any(INTERP_WRITE_RE.search(c or "") for c in code):
            self.deny("`%s` runs an inline script that writes files — %s" % (inv.name, BASH_WRITE_MSG))

    def check_path(self, w, state, mode, via, relocated=False, existing=False, owner=True):
        """`owner=False`: `w` is only a guess at a file name (the text after an option letter,
        a download's name) — judged against the protected files, not against ownership."""
        if w.dynamic:
            known = self.known_words(w, state)
            if known is not None and len(known) > 1:
                for k in known:       # `for f in a b; do rm "$f"`: each one
                    self.check_path(k, state, mode, via, relocated, existing, owner)
                return
        if mode in ("write", "delete", "recursive") and self.git_internal(w, state, via):
            return
        if self.ctx.owner is not None and not state.scan and owner:
            # (not for words follow_words picked after an unknown program — `pip install a b`
            # is no `install`: ownership is best effort and must not refuse on a guess)
            self.check_owner(w, state, mode, via, relocated, existing)
        kind = self.classify_path(w, state, mode, relocated)
        if kind is None:
            return
        verb = {"write": "overwrite", "delete": "delete or move", "recursive": "overwrite",
                "chmod": "change the permissions of", "handed": "rewrite, move or delete"}[mode]
        if kind == "core":
            self.deny_core(via, verb, w.raw)
        elif kind == "protected" and mode in ("write", "delete"):
            self.deny("%s would %s `%s`, which the Cohorte gate depends on (self-protection). "
                      "Edit gate rules through PIPELINE.md and /cohorte-update, or ask "
                      "the human" % (via, verb, w.raw))
        else:
            self.ask("%s may %s a file the Cohorte gate depends on (`%s`) — confirm"
                     % (via, verb, w.raw))

    def git_internal(self, w, state, via):
        """A write, by hand, of a file git keeps its branches in: `.git/HEAD` (which branch is
        checked out), `.git/refs/heads/<default>`, `.git/packed-refs`, a remote's copy of the
        default branch. True when a finding was made."""
        v = w.value.replace("\\", "/") if not w.dynamic else (self.known_text(w, state) or "").replace("\\", "/")
        m = re.search(r"(?:^|/)\.git/(.+)$", v)
        if not m and state.cwd_known and v and not v.startswith("/"):
            m = re.search(r"(?:^|/)\.git/(.+)$", os.path.join(state.cwd, v).replace("\\", "/"))
        if not m:
            return False
        tail = m.group(1).rstrip("/")
        low = fold(tail)
        if low == "head" or re.match(r"^worktrees/[^/]+/head$", low):
            state.chain.lost = True
            state.chain.moved = True
            self.unsure("%s rewrites `%s`, git's record of the branch checked out — use `git "
                        "switch`; confirm" % (via, w.raw))
            return True
        if low == "packed-refs" or low in ("refs", "refs/heads"):
            self.unsure("%s rewrites `%s`, where git keeps its branches (the default one too) — "
                        "confirm" % (via, w.raw))
            return True
        if low.startswith("refs/heads/"):
            if self.ctx.is_default(tail[len("refs/heads/"):]):
                self.deny(self.default_message("%s would rewrite or delete `%s`, the default "
                                               "branch's own ref file" % (via, w.raw)))
                return True
            return False
        return self.floor_ref(tail, via) if low.startswith("refs/remotes/") else False

    def deny_core(self, via, verb, raw):
        self.deny("%s would %s `%s`, inside the machine-wide cohorte install (the core every "
                  "project runs, the flow's state, the global cohorte-* commands, agents and "
                  "workflows) — agents never write there (self-protection). `cohorte update`, "
                  "run by the human, is how it changes" % (via, verb, raw))

    def protect(self, inv, state, relocated):
        name, args = inv.name, inv.args
        spec = WRITER_SPECS.get(name, NO_OPTIONS)

        def positionals(tokens):
            return read_options(tokens, spec).positionals

        def copy_like(srcs, dst, label, o, mv=False):
            known = self.known_words(dst, state) if dst.dynamic else None
            for d in known or ():       # (`cp x/settings.json "$PWD/.claude"`)
                copy_like(srcs, d, label, o, mv)
            if known:
                return
            srcs = [k for s in srcs for k in (self.known_words(s, state) if s.dynamic else None) or [s]]
            for s in srcs:
                if mv:
                    self.check_path(s, state, "delete", "`%s`" % label, relocated)
            self.check_path(dst, state, "write", "`%s`" % label, relocated)
            dk = self.path_key(dst, state) if not dst.dynamic else None
            into = dk and state.cwd_known and (os.path.isdir(dk) or dst.value.endswith("/") or
                                               any(self.ctx.same(os.path.dirname(g), dk) for g in self.ctx.core_globs))
            # (a copy that merges a folder into another: -r, -a, `ditto`, `rsync -d|--files-from`)
            deep = o.has("-r", "-R", "--archive", "--recursive") or label == "ditto" or (
                label == "rsync" and any(not w.dynamic and re.match(r"^(-[a-zA-Z]*d[a-zA-Z]*|--dirs|--files-from.*)$",
                                                                     w.value) for w in args))
            if not into or deep:
                self.remember_written(dst, state)
            if into:
                for s in srcs:
                    if s.dynamic:
                        continue
                    # the name it gets there: the last part of the source (of a remote one too)
                    base = re.split(r"[/:]" if label in ("scp", "rsync") else r"/",
                                    s.value.replace("\\", "/").rstrip("/"))[-1]
                    if s.glob:
                        # `cp x/* .claude/`: the files the pattern names now, and every protected one there it may name
                        v = self.path_key(s, state)
                        there = expand_glob(v)[0] if os.path.isabs(v) else []
                        for n in sorted({os.path.basename(f) for f in there}):
                            self.check_path(static_word(os.path.join(dk, n)), state, "write", "`%s`" % label, relocated)
                        if not there and any(self.ctx.same(os.path.dirname(g), dk) and globs_meet(os.path.basename(g), base)
                                             for g in self.ctx.core_globs):
                            self.deny_core("`%s`" % label, "write into", dst.raw)
                        for p in sorted(self.ctx.protected):
                            if self.ctx.same(os.path.dirname(p), dk) and name_match(os.path.basename(p), base):
                                self.check_path(static_word(p), state, "write", "`%s`" % label, relocated)
                        continue
                    inside = static_word(os.path.join(dk, base))
                    self.check_path(inside, state, "write", "`%s`" % label, relocated)
                    self.remember_written(inside, state)
                if deep or mv:
                    self.check_path(dst, state, "recursive", "`%s`" % label, relocated)

        if name in REMOVERS:
            for p in positionals(args):
                self.check_path(p, state, "delete", "`%s`" % name, relocated)
        elif name in ("mv", "cp", "install", "ln", "rsync", "scp", "ditto"):
            o = read_options(args, spec)
            pos = o.positionals
            target = o.value("--target-directory")
            if target is not None and target.dynamic:
                known = self.known_words(target, state)     # (`-t$PWD/.claude`)
                if known and len(known) == 1:
                    target = known[0]
            # (`rsync --remove-source-files` deletes what it copied, like `mv`)
            moves = name == "mv" or (name == "rsync" and any(
                not w.dynamic and w.value.startswith("--remove-source") for w in args))
            if target is not None:
                copy_like(pos, static_word(target.value.rstrip("/") + "/")
                          if not target.dynamic else target, name, o, mv=moves)
            elif len(pos) >= 2:
                copy_like(pos[:-1], pos[-1], name, o, mv=moves)
            if name == "ln" or (name == "cp" and o.has("--link", "--symbolic-link")) \
                    or (name == "rsync" and o.has("--link-dest")):
                # A link to a file of the install is a way to write it later (a hard link
                # even hides where it points): its source counts as a write.
                srcs = pos if target is not None or len(pos) < 2 else pos[:-1]
                for p in srcs:
                    self.check_core(p, state, "`%s`" % name, relocated, link=True)
                self.links(srcs, pos[-1] if (target is None and len(pos) >= 2) else target,
                           state, name, relocated)
        elif name in ("touch", "mkdir", "mkfifo", "mknod", "truncate"):
            for p in positionals(args):
                self.check_path(p, state, "write", "`%s`" % name, relocated)
        elif name in ("tar", "bsdtar", "gtar", "unzip", "7z", "cpio"):
            self.extract_targets(name, args, state, relocated)
        elif name == "tee":
            for p in positionals(args):
                self.check_path(p, state, "write", "`tee`", relocated)
                self.remember_written(p, state)
        elif name in ("awk", "gawk", "mawk", "nawk"):
            inplace = any(not w.dynamic and w.value in ("inplace", "-iinplace", "--include=inplace") for w in args)
            for w in args:
                if not w.dynamic:
                    for m in AWK_OUT_RE.finditer(w.value):      # `print > "file"`
                        self.check_path(static_word(m.group(1)), state, "write", "`%s`" % name, relocated)
                if inplace and (w.dynamic or not w.value.startswith("-")):
                    self.check_path(w, state, "write", "`%s -i inplace`" % name, relocated, owner=False)
        elif name == "uniq":
            pos = [w for w in args if w.dynamic or not w.value.startswith("-")]
            if len(pos) >= 2:                                   # `uniq in out` writes `out`
                self.check_path(pos[1], state, "write", "`uniq`", relocated)
        elif name in ("sed", "gsed", "perl", "ruby"):
            if name in ("sed", "gsed"):
                # the `w file` command and the `w` flag of `s` write a file named in the script
                so = read_options(args, spec)
                scripts = so.values.get("--expression", []) or so.positionals[:1]
                for sw in scripts:
                    for m in SED_W_RE.finditer("" if sw.dynamic else sw.value):
                        self.check_path(static_word(m.group(1)), state, "write", "`sed` (its `w` command)",
                                        relocated, owner=False)
            if self.edits_in_place(name, args):
                # Only existing files can be edited in place, so for ownership a positional
                # that names nothing on disk is the sed script (`sed -i 's/a/b/' f`) or a BSD
                # backup suffix (`sed -i .bak …`), not a target.
                pos = positionals(args) if name in WRITER_SPECS else \
                    self.plain_positionals(args, ("-e", "-f"))
                for p in pos:
                    self.check_path(p, state, "write", "`%s -i`" % name, relocated, existing=True)
                    self.remember_written(p, state)
        elif name == "sort":
            for w in read_options(args, spec).values.get("--output", ()):
                self.check_path(w, state, "write", "`sort -o`", relocated)
                self.remember_written(w, state)
            self.cluster_outputs(name, args, state, relocated)
        elif name == "dd":
            for w in args:
                if w.value.startswith("of="):
                    t = tail_word(w, 3)
                    self.check_path(t, state, "write", "`dd of=`", relocated)
                    self.remember_written(t, state)
        elif name in ("curl", "wget"):
            self.download_targets(name, read_options(args, spec), state, relocated)
            self.cluster_outputs(name, args, state, relocated)
        elif name in ("chmod", "chown", "chgrp", "chflags", "chattr", "setfacl"):
            pos = positionals(args)
            # the mode (owner, flags) comes first — unless it is taken from a file, or is a
            # symbolic mode that starts with a dash and so already read as an option
            first_is_file = name in ("setfacl", "xattr") or any(
                not w.dynamic and (name == "chmod" and w.value.startswith("-") and len(w.value) > 1
                                   and not w.value.startswith("--") and not CHMOD_OPTS_RE.match(w.value)
                                   or w.value.startswith("--ref")) for w in args)
            for p in pos if first_is_file else pos[1:]:
                self.check_path(p, state, "chmod", "`%s`" % name, relocated)
        elif name == "find":
            self.find_targets(args, state, relocated)
        elif name not in WRITERS and name not in READERS and name not in SHELLS and inv.git is None \
                and not INTERP_RE.match(name) and name not in SCRIPT_INTERPS and not state.scan \
                and not inv.path:       # (a script run by its path is judged on what it holds)
            self.handed_protected(inv, state, relocated)
        if name == "git" and inv.git:
            self.git_core(inv.git, state, relocated, inv.pre)
            self.git_outputs(inv.git, state, relocated or inv.git.relocated)
        if name == "git" and inv.git and inv.git.sub in ("checkout", "restore", "reset"):
            self.git_restore(inv.git, state, relocated or inv.git.relocated)
        elif name == "git" and inv.git and inv.git.sub in ("rm", "mv"):
            g = inv.git
            reloc = relocated or g.relocated
            o = read_options(g.args, GIT_RM_SPEC)
            if o.has("--pathspec-file-nul") and not o.has("--pathspec-from-file"):
                o.flags.add("--pathspec-from-file")     # (`--pathspec-f…`: either of the two)
            pos = o.positionals
            if o.has("--dry-run"):
                return
            if g.sub == "rm" and not o.has("--cached"):
                self.git_removes(pos + ([static_word(":/")] if o.has("--pathspec-from-file") else []),
                                 state, reloc, "`git rm`")
            elif g.sub == "mv" and len(pos) >= 2:
                self.git_removes(pos[:-1], state, reloc, "`git mv`")
                self.check_path(pos[-1], state, "write", "`git mv`", reloc)

    def links(self, srcs, dst, state, name, relocated):
        """A link the call makes to a file the gate depends on, or to the folder that holds
        them, is a way to write it under another name: refused. Any other link is remembered,
        so that a path through it is read as the path it stands for."""
        dk = None
        if dst is not None and not dst.dynamic and state.cwd_known and not relocated:
            dk = self.path_key(dst, state)
        for s in srcs:
            texts = [s] if not s.dynamic else (self.known_words(s, state) or [])
            for t in texts:
                v = expand_home(t.value)
                bases = [state.cwd] if state.cwd_known and not relocated else []
                if dk and not os.path.isdir(dk):
                    bases.append(os.path.dirname(dk))       # (a symlink's target is read from its folder)
                for base in bases if not os.path.isabs(v) else [""]:
                    p = os.path.normpath(os.path.join(base, v))
                    holder = any(self.ctx.same(os.path.dirname(q), p) or self.ctx.same(q, p)
                                 for q in self.ctx.delete_protected)
                    if holder or self.ctx.is_protected(p, True):
                        self.deny("`%s` would make a link to `%s`, a file the Cohorte gate depends on "
                                  "(or the folder that holds them): writing through the link would "
                                  "write it (self-protection)" % (name, s.raw))
                        return
                    if dk and len(srcs) == 1:
                        at = os.path.join(dk, os.path.basename(p)) if os.path.isdir(dk) else dk
                        state.chain.links.setdefault(os.path.normpath(at), p)

    def handed_protected(self, inv, state, relocated):
        """A program the gate has no reading for, handed a file the gate depends on (`gzip
        .claude/settings.json`, `patch … < x.diff`, `prettier --write …`), a path inside the
        machine-wide install (`npm --prefix ~/.claude/cohorte install`), or text that names
        one (`osascript -e 'do shell script "rm .claude/settings.json"'`): it may rewrite or
        delete it. Unsure — the commands that only read are known (READERS)."""
        name = inv.name
        flags = set(w.value.split("=", 1)[0] for w in inv.args if not w.dynamic and w.value.startswith("-"))
        if flags & HANDED_READS and not flags & HANDED_WRITES:
            return                      # (`prettier --check f`, `eslint --dry-run`: it says it only reads)
        if runner_split(name, inv.args) is not None:
            return                      # (`npx <program> …`: the program is judged, with its own words)
        if state.cwd_known and not relocated and self.ctx.in_core(state.cwd):
            self.unsure("`%s` runs inside the machine-wide cohorte install, which agents never "
                        "write — run it from the project; confirm" % name)
            return
        for w in inv.args:
            c = w
            if not w.dynamic and w.value.startswith("-"):
                if "=" not in w.value:
                    continue
                c = static_word(w.value.split("=", 1)[1])
            kind = self.classify_path(c, state, "write", relocated)
            texty = not c.dynamic and re.search(r"\s", c.value) and HANDED_TEXT_RE.search(c.value)
            if kind in ("protected", "core") or texty:
                self.unsure("`%s` is handed `%s`, which names a file the Cohorte gate depends on "
                            "(or the machine-wide cohorte install), and the gate can't tell "
                            "whether `%s` only reads it — read it with Read or `cat`; confirm"
                            % (name, short(w.raw, 60), name))
                return

    def git_outputs(self, g, state, relocated):
        """The files a git command writes because an option or an argument names them: `git
        diff --output=f`, `git archive -o f`, `git bundle create f`, `git config -f f …`."""
        a = g.args
        outs = []
        for k, w in enumerate(a):
            h = w.head if w.dynamic else w.value
            nxt = a[k + 1] if k + 1 < len(a) else None
            if h.startswith("--output="):
                outs.append(tail_word(w, len("--output=")))
            elif h in ("--output", "-o") and nxt is not None and (h == "--output" or g.sub in ("archive", "format-patch")):
                outs.append(nxt)
            elif g.sub in ("archive", "format-patch") and re.match(r"^-o.", h):
                outs.append(tail_word(w, 2))
            elif g.sub == "config" and h in ("-f", "--file") and nxt is not None:
                outs.append(nxt)
            elif g.sub == "config" and h.startswith("--file="):
                outs.append(tail_word(w, len("--file=")))
        if g.sub == "bundle" and a and not a[0].dynamic and a[0].value == "create":
            outs += [w for w in a[1:] if w.dynamic or not w.value.startswith("-")][:1]
        for w in outs:
            self.check_path(w, state, "write", "`git %s`" % g.sub, relocated)
        if g.sub == "clean":
            self.git_clean(g, state, relocated)

    def git_clean(self, g, state, relocated):
        """`git clean -f…` deletes untracked files — with -x the ignored ones too (the local
        settings, the stamps). git itself says which (`git clean -n`, which removes nothing)."""
        a = g.args
        vals = [w.value for w in a if not w.dynamic]
        if any(re.match(r"^(-[a-zA-Z]*n[a-zA-Z]*|--dry-run)$", v) for v in vals) or \
                not any(re.match(r"^(-[a-zA-Z]*f[a-zA-Z]*|--force)$", v) for v in vals):
            return
        if relocated or not state.cwd_known or any(w.dynamic for w in a) or \
                any(re.match(r"^(-[a-zA-Z]*i[a-zA-Z]*|--interactive)$", v) for v in vals):
            self.ask("`git clean` deletes untracked files where the gate can't list them (a "
                     "directory or an argument it can't resolve) — confirm")
            return
        r = run_git(["clean", "-n"] + vals, state.cwd)
        if r is None or r[0] != 0:
            self.ask("`git clean` deletes untracked files and git can't list them here — confirm")
            return
        for line in r[1].splitlines():
            m = re.match(r"^Would remove (.+)$", line.strip())
            if m:
                self.check_path(static_word(m.group(1).strip('"')), state, "delete", "`git clean`")

    def git_removes(self, specs, state, relocated, via):
        """`git rm <pathspec>…`, the sources of `git mv`: git expands a pathspec itself, quoted
        or not (`'.claude/*.json'`, `:/`, `:(glob)…`), so each one is read like the pathspecs
        of `git checkout` — every protected file it covers is removed."""
        covered = []
        for spec in specs:
            self.restore_spec(spec, state, relocated, via, covered, mode="delete")
        for p in covered:
            self.check_path(static_word(p), state, "delete", via)

    @staticmethod
    def plain_positionals(tokens, with_arg=()):
        out = []
        end = False
        k = 0
        while k < len(tokens):
            w = tokens[k]
            v = w.value
            if not end and v == "--":
                end = True
            elif not end and is_flag_word(w):
                if v in with_arg:
                    k += 1
            else:
                out.append(w)
            k += 1
        return out

    @staticmethod
    def edits_in_place(name, args):
        """`sed -i`, BSD `sed -I`, `--in-place` however shortened; `perl -pi`, `ruby -i`."""
        for w in args:
            v = w.value
            if w.dynamic:
                v = w.head              # (`--in-place=$X`, `-i$EXT`: the option itself is written)
            if not v.startswith("-") or v == "--":
                continue
            if v.startswith("--"):
                opt = v[2:].split("=", 1)[0]
                if opt and "in-place".startswith(opt):
                    return True
                continue
            if name in ("sed", "gsed"):
                # letters up to the first one that takes a value (`-e`, `-f`, `-l`)
                for c in v[1:]:
                    if c in "iI":
                        return True
                    if c in "efl":
                        break
            else:
                for c in v[1:]:
                    if c == "i":
                        return True
                    if c.isdigit():
                        continue    # (`-0pi`, `-0777`, `-l012`: digits of the option before)
                    if not c.isalpha() or c in "MmIeExF":
                        break       # the rest is that option's value (`-Mbigint`, `-e…`)
        return False

    def cluster_outputs(self, name, args, state, relocated):
        """Behind a letter the table does not know, the parser no longer trusts the rest of a
        cluster (`-ZZo file`): what follows an output letter there is still checked, as a guess."""
        for k, w in enumerate(args):
            v = w.head if w.dynamic else w.value
            if not re.match(r"^-[A-Za-z0-9#]", v) or (not w.dynamic and v == "--"):
                continue
            for j in range(1, len(v)):
                if v[j] in OUTPUT_LETTERS[name]:
                    guess = static_word(v[j + 1:]) if j + 1 < len(v) and not w.dynamic else \
                        (args[k + 1] if j + 1 == len(v) and not w.dynamic and k + 1 < len(args) else None)
                    if guess is not None:
                        self.check_path(guess, state, "write", "`%s -%s`" % (name, v[j]), relocated,
                                        owner=False)

    def download_targets(self, name, o, state, relocated):
        """curl and wget: the files their options name, and the file a download is saved as
        under its remote name (`curl -O <url>`, `wget <url>`: `<folder>/<last part of the URL>`)."""
        via = "`%s`" % name
        for opt in OUTPUT_OPTS[name]:
            for w in o.values.get(opt, ()):
                self.check_path(w, state, "write", "`%s %s`" % (name, opt), relocated)
                self.remember_written(w, state)
        folder = o.value("--output-dir" if name == "curl" else "--directory-prefix")
        if folder is not None:
            self.check_path(folder, state, "recursive", via, relocated)
        remote = o.has("--remote-name", "--remote-name-all") if name == "curl" \
            else not o.values.get("--output-document")
        if not remote or (folder is not None and folder.dynamic):
            return
        for w in o.positionals:
            if w.dynamic or "/" not in w.value:
                continue
            base = w.value.split("?", 1)[0].split("#", 1)[0].rstrip("/").rsplit("/", 1)[-1]
            if base:
                saved = static_word(os.path.join(folder.value, base) if folder else base)
                self.check_path(saved, state, "write", via, relocated, owner=False)
                self.remember_written(saved, state)

    def find_targets(self, args, state, relocated):
        """`find <start>… -delete`, and `-exec <a command that writes> … {} …`: what is found
        below the start paths is deleted or rewritten. When every test in front of the action
        is ANDed (no parentheses, `!`, `-o`) and one of them is on the name, only the protected
        files with such a name count: `find . -name '*.pyc' -delete` deletes none."""
        k = 0
        starts = []
        while k < len(args):
            w = args[k]
            v = w.value
            if w.dynamic:
                if w.head.startswith("-"):
                    break
                starts.append(w)
            elif v in FIND_GLOBAL or re.match(r"^-O\d$", v) or v == "--":
                pass
            elif v in ("-f", "-D") and k + 1 < len(args):
                k += 1
                if v == "-f":
                    starts.append(args[k])
            elif v.startswith("-") or v in ("(", "!", ")"):
                break
            else:
                starts.append(w)
            k += 1
        expr = args[k:]
        actions = []                      # (index in expr, mode, label), one per action
        for i, w in enumerate(expr):
            if w.dynamic:
                continue
            if w.value in FIND_WRITES and i + 1 < len(expr):
                self.check_path(expr[i + 1], state, "write", "`find %s`" % w.value, relocated)
                continue
            if w.value == "-delete":
                actions.append((i, "delete", "`find -delete`"))
                continue
            if w.value in FIND_RUNS and i + 1 < len(expr):
                # the command it runs, behind what stands in front of it (`env`, `nice`, `sudo`)
                j = i + 1
                while j < len(expr) and (expr[j].dynamic or expr[j].value not in (";", "+")):
                    j += 1
                pre = command_prefix(list(expr[i + 1:j]))
                run = cmd_name(pre.argv[0].value) if pre.argv and not pre.argv[0].dynamic else ""
                if run in ("busybox", "toybox") and len(pre.argv) > 1 and not pre.argv[1].dynamic:
                    run = cmd_name(pre.argv[1].value)
                if run in WRITERS and run != "find":
                    mode = "chmod" if run in ("chmod", "chown", "chgrp", "chflags", "chattr", "setfacl", "xattr") \
                        else "delete"
                    actions.append((i, mode, "`find %s %s`" % (w.value, run)))
                    continue
                if run not in FIND_READS or pre.shell is not None or pre.env_s is not None:
                    # a shell, an interpreter, `git rm`, a program the gate does not know
                    actions.append((i, "handed", "`find %s %s`" % (w.value, run or "…")))
        for at, mode, via in actions[:8]:
            self.find_action(expr, starts, at, mode, via, state, relocated)

    def find_action(self, expr, starts, at, mode, via, state, relocated):
        # The name tests that hold for the action: those ANDed with it — in its own branch of
        # an `-o`, in front of it, and not negated (a negated or pruned test only narrows).
        tests = []
        plain = not any(not w.dynamic and w.value in ("(", ")") for w in expr)
        lo = 0
        for i, w in enumerate(expr[:at]):
            if not w.dynamic and w.value in ("-o", "-or", ","):
                lo = i + 1
        for i in range(lo, at):
            w = expr[i]
            if plain and not w.dynamic and w.value in FIND_NAME_TESTS and i + 1 < at:
                if i > lo and not expr[i - 1].dynamic and expr[i - 1].value in ("!", "-not"):
                    continue
                pat = expr[i + 1]
                if pat.dynamic:
                    tests = None
                    break
                tests.append(FIND_NAME_TESTS[w.value] + (pat.value,))
        for start in starts or [static_word(".")]:
            if tests and self.find_misses(start, state, relocated, tests):
                if self.ctx.owner is not None and not state.scan:
                    self.check_owner(start, state, mode, via, relocated)
                continue
            self.check_path(start, state, mode, via, relocated)

    def find_misses(self, start, state, relocated, tests):
        """Is it sure that no protected file below `start` passes the name tests?"""
        ctx = self.ctx
        if start.dynamic or relocated:
            return False
        p = expand_home(start.value)
        if not os.path.isabs(p):
            if not state.cwd_known:
                return False
            p = os.path.join(state.cwd, p)
        p = os.path.normpath(p)
        if ctx.in_core(p) or ctx.core_below(p):
            return False                  # the install holds files of any name
        for prot in ctx.delete_protected:
            names, cur = [], os.path.normpath(prot)
            while not ctx.same(cur, p):
                parent = os.path.dirname(cur)
                if parent == cur:
                    names = None
                    break
                names.insert(0, os.path.basename(cur))
                cur = parent
            if names is None:
                continue                  # not below this start path
            # the file itself, or a folder that holds it (`-name .claude -exec rm -r {} +`)
            for n in range(len(names) + 1):
                # (as find prints it: the start path as written, then the names — `.//x` for `.//`)
                sv = start.value
                shows = {"/".join([sv.rstrip("/")] + names[:n]),
                         (sv if sv.endswith("/") or not n else sv + "/") + "/".join(names[:n])}
                base = names[n - 1] if n else os.path.basename(p)
                if any(all(fnmatch.fnmatchcase(*((fold(shown if whole else base), fold(glob_norm(pat))) if nocase
                                                 else (shown if whole else base, glob_norm(pat))))
                           for whole, nocase, pat in tests) for shown in shows):
                    return False
        return True

    def run_guard(self, inv, assigns, seg):
        """Inside a cohorte run, its agents may read the company flow, never move it: no state-changing `cohorte`
        verb (whatever path or runner calls it), no hiding the run from the CLI (COHORTE_* unset or overridden), no
        pseudo-terminal to pass for a person at a terminal. Parsing cannot see into scripts or interpreters — which is
        why nothing a person decides rests on it alone (see docs/reference/gate.md, "The company flow")."""
        if os.environ.get("COHORTE_RUN_ID") is None:
            return
        name, args = inv.name, inv.args
        if self.run_tamper(inv.pre, seg, name, args):
            return
        if name in PTY_TOOLS or PTY_TOOLS.intersection(inv.prefixes or []) or (
                (INTERP_RE.match(name) or name in SCRIPT_INTERPS) and PTY_CODE_RE.search(seg.text)):
            self.deny("an agent of a cohorte run may not drive a pseudo-terminal (`%s`) — a person's decisions "
                      "are typed at a real one" % name)
            return
        rest = cohorte_cli_args(inv)
        if rest is None:
            return
        pos = [v for v in rest if not v.startswith("-")]
        verb = pos[0] if pos else (rest[0] if rest else "help")
        ok = verb in READ_VERBS or (verb == "ticket" and (len(pos) < 2 or pos[1] in ("list", "show", "log", "diff")) and "--follow" not in rest) \
            or (verb == "autopilot" and "--status" in rest and "--follow" not in rest and "--detach" not in rest)
        if not ok:
            self.deny("an agent of a cohorte run may read the company flow (`cohorte ticket list|show|log|diff`, "
                      "`cohorte autopilot <id> --status`), never move it (`cohorte %s`) — say what you need in your "
                      "answer: the developer decides" % verb)

    def run_tamper(self, pre, seg, name=None, args=()):
        """Inside a cohorte run: does this command unset or override a COHORTE_* variable? Read
        from the parsed words — an assignment (`COHORTE_X=… cmd`, `env COHORTE_X=…`, alone on
        its line), env's own `-i`, `-` and `-u`, and what `unset`/`export`/`declare`/… name —
        never from the text: `grep -rn 'COHORTE_DETACHED=' src`, `grep -rn env src -i` and a
        commit message that quotes a variable change nothing."""
        if os.environ.get("COHORTE_RUN_ID") is None or pre is None:
            return False
        hit = any(a.startswith("COHORTE_") for a in pre.assigns) or pre.env_clear or bool(pre.env_unset)
        if not hit and name in ENV_BUILTINS:
            hit = any("COHORTE_" in a.raw for a in args)
        if hit:
            self.deny("an agent of a cohorte run may not unset or override COHORTE_* (`%s`) — that is how the "
                      "`cohorte` CLI knows it is called from a run" % seg.text.strip()[:120])
        return hit

    def guard_unwire(self, inv, seg):
        """`cohorte uninstall` (global or `--project`) and `<core>/lib/project.js unsync` remove the gate's hook,
        its pointer or the machine-wide core: every check written above would go with them. Never an agent's call
        — in any project, any permission mode, the lead's or a subagent's. A person runs it at their own terminal
        (or as a `!` command in Claude Code, which no hook sees)."""
        rest = cohorte_cli_args(inv, strict=True)
        verb = None
        if rest is not None:
            pos = [v for v in rest if not v.startswith("-")]
            if pos and pos[0] == "uninstall":
                verb = "cohorte uninstall" + (" --project" if "--project" in rest else "")
            elif pos and pos[0] == "sync" and in_run():
                self.deny_sync(seg.text)
        elif inv.name in ("node", "nodejs", "bun"):
            vals = [w for w in inv.args if not is_flag_word(w)]
            script = fold(vals[0].value.replace("\\", "/")) if vals else ""
            if script.split("/")[-1] in ("project.js", "project") \
                    and any(not w.dynamic and w.value == "unsync" for w in vals[1:]):
                verb = "node <core>/lib/project.js unsync"
            elif in_run() and vals and re.search(r"(^|/)lib/project(\.js)?$|^project(\.js)?$", script) \
                    and any(w.dynamic or w.value == "sync" for w in vals[1:]):
                self.deny_sync(seg.text)
        if verb:
            self.deny("`%s` removes the Cohorte gate's wiring (its hook, its pointer or the machine-wide core) — "
                      "an agent never runs it, in any mode. The developer runs it at their own terminal (or as a "
                      "`! %s` command, which no hook sees) when they mean to unwire the project"
                      % (short(seg.text, 80), verb))

    def deny_sync(self, text):
        """`sync` turns PIPELINE.md — a file any stage may edit, and commit — into what this gate goes by:
        profile.json (the commands it lets through, whose database is shared) and gate-config.json. From a run
        it would let the run choose its own permissions, whatever allow rule the project has for it."""
        self.deny("`%s` rewrites what the gate allows (.claude/profile.json, gate-config.json) from PIPELINE.md — a "
                  "cohorte run never does it for itself: go on without it, and say in your answer that the project "
                  "needs `cohorte sync`. The developer runs it" % short(text, 80))

    SYNC_TEXT_RE = re.compile(r"\blib[/\\]+project(\.js)?\b[^\n]*\bsync\b", re.I)
    UNWIRE_TEXT_RE = re.compile(r"(^|\s)unsync(\s|$)|(^|\s)uninstall\s+(\S+\s+)*--project\b|\bunsync\s*\(")

    def unwire_text(self, text):
        """Text the gate can't walk (a command name computed at run time, inline code) that would unwire the
        project: `$C uninstall --project .`, `require(…project.js).unsync('.')`. Denied, not asked."""
        if self.UNWIRE_TEXT_RE.search(text):
            self.deny("`%s` looks like `cohorte uninstall --project` / `project.js unsync`, which remove the Cohorte "
                      "gate's wiring — an agent never runs it; the developer does, at their own terminal"
                      % short(text, 80))
            return True
        if in_run() and self.SYNC_TEXT_RE.search(text):
            self.deny_sync(text)
            return True
        return False

    def run_opaque_name(self, seg):
        """Inside a cohorte run, a command whose name is computed at run time (`$c take x`, `$(which cohorte) …`)
        could be the `cohorte` CLI: denied, not merely asked. Returns True when it denied."""
        if os.environ.get("COHORTE_RUN_ID") is None:
            return False
        self.deny("an agent of a cohorte run may not run a command whose name is computed at run time (`%s`) — "
                  "it could move the company flow" % seg.text.strip()[:120])
        return True

    # -- the machine-wide install: folders a command works in, sources of links -------------
    def core_place(self, w, state, relocated, base=None):
        """Where a path argument points: an absolute path, "suspect" (computed at run time, and
        it may name the install), or None (can't tell, and nothing suggests the install)."""
        if w.dynamic:
            t = self.known_text(w, state)
            if t is None:
                tail = w.value.split(DYN)[-1]
                return "suspect" if (CORE_TAIL_RE.search(tail) or CORE_TEXT_RE.search(w.raw)) \
                    else None
            v = t
        else:
            v = w.value
        v = expand_home(v)
        if not os.path.isabs(v):
            if base is None:
                if relocated or not state.cwd_known:
                    return "suspect" if CORE_TEXT_RE.search(v) else None
                base = state.cwd
            v = os.path.join(base, v)
        return os.path.normpath(v)

    def check_core(self, w, state, via, relocated, link=False, into=False):
        """Deny when `w` is inside the install; ask when it may be (`into`: a folder a command
        writes into that holds the install — `tar -x -C ~/.claude`)."""
        p = self.core_place(w, state, relocated)
        if p is None:
            return
        if p == "suspect":
            self.ask("%s may write inside the machine-wide cohorte install (`%s` is computed at "
                     "run time) — confirm" % (via, w.raw))
        elif self.ctx.in_core(p):
            self.deny_core(via, "link to" if link else "write into", w.raw)
        elif into and self.ctx.core_below(p):
            self.ask("%s writes into `%s`, which holds the machine-wide cohorte install — "
                     "confirm" % (via, w.raw))

    def extract_targets(self, name, args, state, relocated):
        """Archive tools write their members into a folder: -C/--directory, -d, -o<dir>, or the
        current one — judged against the install only (a project folder holding .claude/ is the
        ordinary case). `tar -cf <file>` writes <file>."""
        dirs = []
        extract = False
        short = re.compile(r"^-[A-Za-z]+$")
        if name in ("tar", "bsdtar", "gtar"):
            first = args[0].value if args and not args[0].dynamic else ""
            rest = args
            files = []
            if re.match(r"^[A-Za-z]+$", first):
                # the old form, `tar czf a.tgz dir`: the letters, then their values in order
                rest = list(args[1:])
                flags = []
                for c in first:
                    if c in "fbCTXIHKLNVgF" and rest:
                        val = rest.pop(0)
                        if c == "f":
                            files.append(val)
                        elif c == "C":
                            dirs.append(val)
                    else:
                        flags.append(c)
                rest = [static_word("-" + "".join(flags))] + rest if flags else rest
            o = read_options(rest, WRITER_SPECS["tar"])
            files += o.values.get("--file", [])
            dirs += o.values.get("--cd", []) + o.values.get("--one-top-level", [])
            extract = o.has("--get")
            members = o.positionals if extract else []
            if o.has("--create", "--append", "--update", "--compare", "--delete") and not extract or \
                    o.has("--concatenate"):
                for w in files:
                    self.check_path(w, state, "write", "`%s -f`" % name, relocated)
                if any(not w.dynamic and w.value.startswith("--remove-f") for w in args):
                    for w in o.positionals:     # `--remove-files`: what it archives is deleted
                        self.check_path(w, state, "delete", "`%s --remove-files`" % name, relocated)
        elif name == "unzip":
            extract = True
            pos = []
            k = 0
            while k < len(args):
                w = args[k]
                h = w.head if w.dynamic else w.value
                if h in ("-d", "-x") and k + 1 < len(args):
                    if h == "-d":
                        dirs.append(args[k + 1])
                    k += 1
                elif h.startswith("-d") and len(h) > 2 or (w.dynamic and h == "-d"):
                    dirs.append(tail_word(w, 2))        # `-d$HOME/x`, `-ddir`
                elif not h.startswith("-") or w.dynamic and not h:
                    pos.append(w)
                k += 1
            members = pos[1:]
        elif name == "7z":
            extract = bool(args) and not args[0].dynamic and args[0].value in ("x", "e")
            for w in args:
                if not w.dynamic and w.value.startswith("-o") and len(w.value) > 2:
                    dirs.append(static_word(w.value[2:]))
                elif w.dynamic and w.raw.startswith("-o"):
                    dirs.append(w)
        elif name == "cpio":
            extract = any(not w.dynamic and (w.value in ("-i", "--extract") or
                                             (short.match(w.value) and "i" in w.value))
                          for w in args)
            for k, w in enumerate(args):
                h = w.head if w.dynamic else w.value
                if (h in ("-D", "--directory") or (short.match(h) and h.endswith("D"))) and k + 1 < len(args):
                    dirs.append(args[k + 1])            # `-D dir`, `-idD dir`
                elif h.startswith("--directory="):
                    dirs.append(tail_word(w, len("--directory=")))
        if not extract:
            return
        for d in dirs or [static_word(".")]:
            self.check_core(d, state, "`%s`" % name, relocated, into=True)
            # unpacked over the folder that holds the gate's own files (`-C .claude`) — a
            # project root that merely has a .claude/ below it is the ordinary case
            p = self.core_place(d, state, relocated)
            if p is None and d.dynamic and suspicious(d.value.split(DYN)[-1], d.raw):
                self.ask("`%s` unpacks an archive into `%s`, which may be the folder that holds files the Cohorte "
                         "gate depends on — confirm" % (name, d.raw))
            if p and p != "suspect" and any(self.ctx.same(os.path.dirname(q), p) for q in self.ctx.protected):
                self.ask("`%s` unpacks an archive into `%s`, the folder that holds files the Cohorte "
                         "gate depends on — confirm" % (name, d.raw))
        for m in (members if name in ("tar", "bsdtar", "gtar", "unzip") else []):
            # a member named on the command line is written under that name
            for d in dirs or [None]:
                at = m if d is None or d.dynamic or m.dynamic else static_word(os.path.join(d.value, m.value))
                self.check_path(at, state, "write", "`%s`" % name, relocated, owner=False)
        for d in dirs:                    # (a named folder: what is run from it was just unpacked)
            self.remember_written(d, state)

    GIT_READ_ONLY = set("""status log diff show ls-files ls-tree ls-remote rev-parse rev-list
        describe blame annotate grep cat-file shortlog name-rev for-each-ref show-ref help version
        whatchanged count-objects var check-ignore check-attr check-ref-format merge-base cherry
        diff-tree diff-files diff-index show-branch range-diff verify-commit verify-tag""".split())

    def git_core(self, g, state, relocated, pre=None):
        """git working in the install (`git -C <core> apply`, `cd <core> && git checkout x`) with
        anything but a read-only subcommand, and git creating a repository or worktree there."""
        via = "`git %s`" % (g.sub or "")
        writes = bool(g.sub) and g.sub not in self.GIT_READ_ONLY
        here = state.cwd if (state.cwd_known and not relocated) else None
        places = []
        extra = []
        # (`GIT_WORK_TREE=<core> git checkout -f`, `-c core.worktree=<core>`: the tree it writes)
        if pre is not None:
            extra += [("env", pre.values[n]) for n in ("GIT_WORK_TREE", "GIT_DIR") if pre.values.get(n) is not None]
        if g.config.get("core.worktree"):
            extra.append(("env", static_word(g.config["core.worktree"])))
        for opt, w in list(g.places) + extra:
            p = self.core_place(w, state, here is None, base=here)
            if p is None or p == "suspect":
                if p == "suspect" and writes:
                    self.ask("%s runs in `%s`, computed at run time, which may be inside the "
                             "machine-wide cohorte install — confirm" % (via, w.raw))
                if opt == "-C":
                    here = None
                continue
            places.append(p)
            if opt == "-C":
                here = p
        if here is not None:
            places.append(here)
        if writes and any(self.ctx.in_core(p) for p in places):
            self.deny_core(via, "change files or refs in",
                           [p for p in places if self.ctx.in_core(p)][0])
            return
        pos = [w for w in g.args if not is_flag_word(w)]
        dest = []
        if g.sub == "clone" and len(pos) >= 2:
            dest = [pos[-1]]
        elif g.sub == "init":
            dest = pos[:1]
        elif g.sub == "worktree" and pos and pos[0].value == "add" and len(pos) >= 2:
            # (`worktree add -b feat ../x`: the folder is not the branch's name)
            dest = read_options(g.args[1:], WORKTREE_ADD_SPEC).positionals[:1]
        if g.sub == "clone" and len(pos) == 1 and not pos[0].dynamic:
            # `git clone <url>`: into a folder named after the repository
            made = re.sub(r"\.git$", "", pos[0].value.rstrip("/").replace(":", "/").rsplit("/", 1)[-1])
            if made:
                self.remember_written(static_word(made), state)
        for w in dest:
            if g.sub in ("clone", "worktree"):
                self.remember_written(w, state)
            p = self.core_place(w, state, here is None, base=here)
            if p == "suspect":
                self.ask("%s writes into `%s`, computed at run time, which may be inside the "
                         "machine-wide cohorte install — confirm" % (via, w.raw))
            elif p is not None and self.ctx.in_core(p):
                self.deny_core(via, "write into", w.raw)

    # -- git checkout / restore / reset --hard: they overwrite worktree files ------------
    def git_restore(self, g, state, relocated):
        """`git checkout [<rev>] -- <pathspec>…`, `git restore [--source=<rev>] <pathspec>…`
        and `git reset --hard|--merge|--keep [<rev>]` rewrite files in the worktree. A pathspec
        naming a protected file is a write to it. A broader one (`.`, `.claude/`, `:/`, a glob)
        counts only when a protected file it covers differs from the source — asked of git;
        when git can't say, the call gets "ask". Index-only forms (`git restore --staged`,
        `git reset [<rev>] -- <path>`) don't touch the worktree."""
        a = g.args
        sub = g.sub
        via = "`git %s`" % sub
        source = None
        specs = []
        if sub == "reset":
            # (read as git reads them: `--har` is `--hard`)
            if not read_options(a, GIT_SPECS["reset"]).has("--hard", "--merge", "--keep"):
                return
            pos = [w for w in a if not is_flag_word(w) and w.value != "--"]
            source = pos[0] if pos else static_word("HEAD")
            specs = [static_word(":/")]
        elif sub == "checkout":
            if flag_names(a) & {"-b", "-B", "--orphan"} or any(
                    not w.dynamic and len(w.value) > 2 and w.value[0] == "-" and w.value[1] != "-"
                    and w.value[-1] in "bB" for w in a):
                return                     # a branch operation (handled by update_state)
            if any(not w.dynamic and w.value.startswith("--pathspec-f") for w in a):
                specs = [static_word(":/")]
            if any(not w.dynamic and w.value == "--" for w in a):
                k = [i for i, w in enumerate(a) if not w.dynamic and w.value == "--"][0]
                before = [w for w in a[:k] if not is_flag_word(w)]
                source = before[0] if before else None
                specs += a[k + 1:]
            else:
                pos = [w for w in a if not is_flag_word(w)]
                if pos and not self.pathish(pos[0], state):
                    source, pos = pos[0], pos[1:]
                specs += pos
        else:                              # restore
            fl = flag_names(a)
            if ("-S" in fl or "--staged" in fl) and not ("-W" in fl or "--worktree" in fl):
                return
            k = 0
            end = False
            while k < len(a):
                w = a[k]
                v = w.value
                if not end and not w.dynamic and v == "--":
                    end = True
                elif not end and not w.dynamic and v in ("-s", "--source"):
                    source = a[k + 1] if k + 1 < len(a) else None
                    k += 1
                elif not end and not w.dynamic and v.startswith("--source="):
                    source = static_word(v.split("=", 1)[1])
                elif not end and not w.dynamic and v.startswith("-s") and len(v) > 2 \
                        and not v.startswith("--"):
                    source = static_word(v[2:])
                elif not end and not w.dynamic and v.startswith("--pathspec-f"):
                    specs.append(static_word(":/"))
                elif not end and is_flag_word(w):
                    pass
                else:
                    specs.append(w)
                k += 1
        broad = []
        for spec in specs:
            self.restore_spec(spec, state, relocated, via, broad)
        if broad:
            self.restore_broad(broad, source, state, via)

    def pathish(self, w, state):
        """Is `git checkout`'s first positional (no `--`) a path rather than a revision?"""
        if w.dynamic:
            return w.glob or "/" in w.value.split(DYN)[-1]
        v = w.value
        if v in (".", "..") or v.startswith(":") or w.glob:
            return True
        return state.cwd_known and os.path.exists(os.path.join(state.cwd, expand_home(v)))

    def restore_spec(self, spec, state, relocated, via, broad, mode="write"):
        if spec.dynamic:
            t = self.known_text(spec, state)
            if t is None:
                if suspicious(spec.value.split(DYN)[-1], spec.raw):
                    self.ask("%s may overwrite a file the Cohorte gate depends on (`%s`) — confirm"
                             % (via, spec.raw))
                return
            spec = static_word(t)
        v = spec.value
        if "\\" in v and not v.startswith(":"):
            # git reads a backslash in a pathspec as an escape: `settings\.json` is settings.json
            plain = re.sub(r"\\(.)", r"\1", v)
            if not any(c in re.sub(r"\\.", "", v) for c in "*?["):
                spec = static_word(plain)
                v = plain
        glob_like = spec.glob or any(c in v for c in "*?[")
        if v.startswith(":") and not v.startswith(":/"):
            magic = True                   # :(glob)…, :!…, :^… — judged as the whole repo
            rel, base = "", None
        elif v.startswith(":/"):
            magic = False
            rel, base = v[2:], None
        else:
            magic = False
            rel, base = expand_home(v), "cwd"
        if base == "cwd" and not os.path.isabs(rel) and (relocated or not state.cwd_known):
            # relative to a directory the gate can't resolve
            if suspicious(rel, v) or rel in ("", ".", "./") or glob_like:
                self.ask("%s rewrites `%s` in a directory the gate can't resolve — it may "
                         "overwrite a file the Cohorte gate depends on; confirm" % (via, v))
            return
        top = None
        if base is None or magic:
            if not state.cwd_known or relocated:
                self.ask("%s rewrites `%s` in a checkout the gate can't resolve — confirm"
                         % (via, v))
                return
            top = git_top_and_common(state.cwd)[0]
            if top is None:
                return
            target = os.path.normpath(os.path.join(top, "" if magic else rel))
            glob_like = glob_like or magic
        else:
            target = os.path.normpath(os.path.join(state.cwd, rel))
        if not glob_like and not v.endswith("/"):
            if self.classify_path(static_word(target), state, mode) in ("protected", "core"):
                self.check_path(static_word(target), state, mode, via)
                return
            if self.ctx.owner is not None:
                self.check_owner(static_word(target), state, mode, via)
        ctx = self.ctx
        if mode == "delete" and ctx.in_core(target):
            self.deny_core(via, "delete or move", v)
        for p in sorted(ctx.delete_protected if mode == "delete" else ctx.protected):
            if ctx.under(p, target, strict=True) \
                    or (glob_like and not magic and ctx.glob_reaches(target, [p], cross=True)) \
                    or (magic and ctx.under(p, top or target, strict=True)):
                if p not in broad:
                    broad.append(p)

    def restore_broad(self, files, source, state, via):
        """Protected files a broad pathspec covers: a write only if one differs from what
        the command restores (the index, or <rev>)."""
        if source is not None and source.dynamic:
            self.ask("%s restores from a revision computed at run time over files the Cohorte "
                     "gate depends on — confirm" % via)
            return
        args = ["diff", "--name-only", "--no-renames"]
        if source is not None:
            args.append(source.value)
        r = run_git(args + ["--"] + files, state.cwd)
        if r is None or r[0] != 0:
            self.ask("%s covers files the Cohorte gate depends on and git can't tell whether it "
                     "would change them — confirm" % via)
            return
        changed = [ln.strip() for ln in r[1].splitlines() if ln.strip()]
        if not changed:
            return
        top = git_top_and_common(state.cwd)[0] or state.cwd
        for c in changed:
            self.check_path(static_word(os.path.normpath(os.path.join(top, c))), state, "write",
                            via)


# ══ core/hooks/gate/indirect.py ══════════════════════════════════════════════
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


# ══ core/hooks/gate/feeds.py ═════════════════════════════════════════════════
# bash's options, and zsh's `-A` (an array), `-k`, `-q`
READ_SPEC = OptSpec("a= d= i= n= N= p= t= u= A r e s E k? q z l c", abbrev=False)
MAPFILE_SPEC = OptSpec("d= n= O= s= u= C= c= t", abbrev=False)
FEED_LINES_MAX = 500         # lines whose values are followed one by one
FD_PATH_RE = re.compile(r"^/(?:dev|proc/self)/fd/(\d+)$")
ARRAY_REF_RE = re.compile(r'^"?\$\{([A-Za-z_]\w*)(?:\[[@*]\])?\}"?$|^"?\$([A-Za-z_]\w*)"?$')
# Programs in the middle of a pipeline that hand on the lines they get, or some of them
PASS_ON = {"sort", "uniq", "head", "tail", "cat", "tee", "tac", "nl", "sed", "awk", "tr", "cut", "xargs"}
GREPS = {"grep", "egrep", "fgrep", "rg"}
LISTERS = (READ_ONLY | {"fd", "tree", "du", "eza", "exa"}) - {"jq", "diff", "cmp", "test", "[", "env", "sed", "tail",
                                                              "head", "cat", "wc", "sort", "uniq", "date"}


class PlainInv(object):
    """The name and the arguments of a command, for what it prints (static_output)."""
    def __init__(self, seg, args=None):
        argv = command_prefix([w for w in seg.words[seg.nres:]]).argv
        self.name = cmd_name(argv[0].value) if argv and not argv[0].dynamic else ""
        self.args = argv[1:] if args is None else args


class Source(object):
    """What a descriptor reads: `text` (its words known, or read as they stand), a `file` (a
    static word), a pipe (`fed`: Seg.fed), or none of them — then only how it is written (`raw`)."""
    __slots__ = ("text", "known", "file", "fed", "raw", "segs")

    def __init__(self, raw="", text=None, known=False, file=None, fed=None, segs=None):
        self.raw, self.text, self.known, self.file, self.fed, self.segs = raw, text, known, file, fed, segs


class Feeds(object):
    # -- what a descriptor reads ---------------------------------------------------
    def printed(self, seg, inv, state):
        """What a command prints, when known to the letter — its run-time words included when
        the call itself gave them one literal value (`printf '%s' "$F"`)."""
        if inv is None or inv.name not in ("echo", "printf", "cat"):
            return None
        args = []
        for w in inv.args:
            if w.dynamic:
                known = self.known_words(w, state)
                if not known or len(known) != 1:
                    return None
                w = known[0]
            args.append(w)
        p = PlainInv(seg, args)
        p.name = inv.name
        if p.name == "cat" and len(args) == 1 and args[0].value != "-" and not args[0].glob:
            return state.chain.contents.get(self.written_key(args[0], state))    # (a file the call wrote)
        if p.name == "cat" and any(h.substs or (not h.quoted and re.search(r"[$`\\]", h.body))
                                   for h in getattr(seg, "heredocs", ())):
            return None
        return static_output(seg, p)

    def redirected(self, seg, state, open_already=None):
        """{descriptor: Source} of the input redirections of one command (None: closed)."""
        out = {}
        before = state.fds if open_already is None else open_already
        copies = {}                     # (`sh <&3 3< x`: read as the one that comes later)
        bodies = list(seg.heredocs)
        for r in seg.redirs:
            fd = str(r.fd or "0")
            if r.op in ("<<", "<<-"):
                h = bodies.pop(0) if bodies else None
                if h is not None:
                    out[fd] = Source(h.body, h.body, h.quoted or not re.search(r"[$`\\]", h.body))
                continue
            if r.op not in ("<<<", "<", "<>", "<&"):
                continue
            t = r.target
            if r.op == "<&":
                if t.dynamic:
                    out[fd] = Source(t.raw)
                elif t.value == "-":
                    out[fd] = None
                else:
                    out[fd] = out.get(t.value, before.get(t.value))
                    if out[fd] is None:
                        copies[fd] = t.value
                continue
            if r.op != "<<<" and t.substs and t.raw.startswith("<("):
                segs = t.substs[0]
                text = self.printed(segs[0], PlainInv(segs[0]), state) \
                    if len(segs) == 1 and not segs[0].redirs else None
                out[fd] = Source(t.raw, text, text is not None, segs=segs)
                continue
            if t.dynamic:
                known = self.known_words(t, state)
                t = known[0] if known and len(known) == 1 and not known[0].glob else t
            if t.dynamic:
                out[fd] = Source(t.raw)
            elif r.op == "<<<":
                out[fd] = Source(t.raw, t.value, True)
            else:
                out[fd] = Source(t.raw, file=t)
        for fd, n in copies.items():
            out[fd] = out.get(fd) or out.get(n)
        return out

    def descriptors(self, seg, state):
        """Every descriptor a command starts with: what `exec` opened earlier, the input of the
        group around it, its pipe, its own redirections — the nearest one wins."""
        out = dict(state.fds)
        if seg.outer is not None:
            out.update(self.redirected(seg.outer, state, out))
        if seg.fed is not None:
            out["0"] = Source(getattr(seg.fed[0], "text", ""), fed=seg.fed)
        out.update(self.redirected(seg, state, out))
        return out

    def keep_descriptors(self, seg, state):
        """`exec 3< x`, `exec <<EOF`: the descriptors stay open for the commands that follow."""
        for fd, src in self.redirected(seg, state).items():
            if src is None:
                state.fds.pop(fd, None)
            else:
                state.fds[fd] = src

    def source_text(self, src, state):
        """The text of a Source known to the letter, else None."""
        if src is None:
            return None
        if src.text is not None:
            return src.text if src.known else None
        if src.file is not None:
            return state.chain.contents.get(self.written_key(src.file, state))
        if src.fed is not None and src.fed[2]:
            return self.printed(src.fed[0], src.fed[1], state)
        return None

    def run_source(self, name, lang, src, state, depth):
        """`name` reads its program from `src`."""
        if src.text is not None:
            if lang == "sh":
                self.analyze_text(src.text, state.copy(), depth + 1)
            else:
                self.code_check(lang, src.text, state, depth)
        elif src.file is not None:
            if src.file.value != "/dev/null":
                self.judge_script(src.file, state, depth, lang, "`%s < %s`" % (name, src.file.value))
        else:
            text = self.source_text(src, state)
            if text is not None:
                self.run_source(name, lang, Source(text, text, True), state, depth)
            else:
                self.opaque("`%s` reads commands from an input built at run time" % name, src.raw)

    def from_descriptor(self, name, lang, seg, state, depth):
        """The program `name` reads from its input when that is a descriptor (`sh <&3`), what
        `exec < x` or the shell around it opened — or nothing, when only other descriptors are
        redirected (`sh 3< x`). False: an input stdin_code reads itself."""
        own = [r for r in seg.redirs if r.op in ("<", "<<<", "<<", "<<-", "<>", "<&")]
        if not own and seg.outer is not None:
            own = [r for r in seg.outer.redirs if r.op in ("<", "<<<", "<<", "<<-", "<>", "<&")]
        if all(str(r.fd or "0") == "0" and r.op not in ("<>", "<&") for r in own) and \
                (own or seg.fed is not None or "0" not in state.fds):
            return False
        src = self.descriptors(seg, state).get("0")
        if src is not None and src.fed is not None and seg.fed is not None and src.fed is seg.fed:
            return False
        if src is not None:
            self.run_source(name, lang, src, state, depth)
        return True

    def fd_script(self, name, lang, script, seg, state, depth):
        """`bash /dev/fd/3 3< x`, `source /dev/fd/3`: the script is what that descriptor reads.
        False when `script` names no descriptor."""
        m = FD_PATH_RE.match(script.value) if not script.dynamic else None
        if not m or m.group(1) == "0":
            return False
        src = self.descriptors(seg, state).get(m.group(1))
        if src is None:
            self.opaque("`%s` runs what descriptor %s reads, which this command does not open"
                        % (name, m.group(1)), script.raw)
        else:
            self.run_source(name, lang, src, state, depth)
        return True

    # -- values: read, mapfile, printf -v --------------------------------------------
    def take_values(self, inv, seg, state, depth):
        """`read`, `mapfile`, `printf -v`: the variables they fill, given what they are fed."""
        name, args = inv.name, inv.args
        if name == "printf":
            k = 1 if args and not args[0].dynamic and args[0].value == "-v" else 0
            var = printf_parts(args)[0]
            if var is None:
                return
            if var.dynamic:
                self.assign_any(var, state)
                return
            base = var.value.split("[", 1)[0]
            if not VAR_NAME_RE.match(base):
                return
            p = PlainInv(seg, args[k + 1:])
            p.name = "printf"
            text = self.printed(seg, p, state)
            words = None if text is None else [static_word(text)]
            state.assign(base, words or [], lost=words is None)
            if words is None and any(self.lists_protected([w], state) for w in args[k + 1:]):
                state.hints.add(base)
            return
        o = read_options(args, READ_SPEC if name == "read" else MAPFILE_SPEC)
        for w in o.positionals:
            if w.dynamic:
                self.assign_any(w, state)
        names = [w.value.split("?", 1)[0] for w in o.positionals if not w.dynamic]
        names = [n for n in names if VAR_NAME_RE.match(n)]
        array = name != "read" or o.has("-A")
        if o.value("-a") is not None:
            names, array = [n for n in [o.value("-a").value] if VAR_NAME_RE.match(n)], True
        names = names or ["REPLY" if name == "read" else "MAPFILE"]
        callback = o.value("-C") if name != "read" else None
        if callback is not None:            # `mapfile -C '<command>' -c 1`: run for each line
            if callback.dynamic:
                self.opaque("`%s -C` runs a command built at run time" % name, callback.raw)
            else:
                self.analyze_text(callback.value, state.copy(), depth + 1)
        fd = o.value("-u")
        src = self.descriptors(seg, state).get("0" if fd is None else fd.value)
        text = self.source_text(src, state)
        if text is None or o.unknown or o.dynamic or o.has("-n", "-N", "-k", "-q"):
            hinted = src is not None and (self.feeds_protected(src, state) or
                                          bool(text and PROTECTED_FEED_RE.search(text)))
            for n in names:
                state.assign(n, [], lost=True)
                if hinted:
                    state.hints.add(n)
            return
        glob = src.fed is not None and any(w.glob for w in src.fed[1].args)
        delim = o.value("-d")
        if delim is None:
            items = text.split("\n")
        else:
            items = [text] if delim.dynamic or not delim.value else text.split(delim.value[0])
        items = [i for i in items if i]
        looped = any(b in ("while", "until", "for") for b in state.blocks) or seg.outer is not None
        if name == "read" and not looped:
            items = items[:1]
        if len(items) > FEED_LINES_MAX:
            for n in names:
                state.assign(n, [], lost=True)
                if PROTECTED_FEED_RE.search(text):
                    state.hints.add(n)
            return
        ifs = inv.pre.values.get("IFS") if inv.pre is not None and "IFS" in inv.pre.assigns else static_word(" \t")
        for line in items:
            if name == "read" and not o.has("-r"):
                line = re.sub(r"\\(.)", r"\1", line)
            if name != "read" or ifs is None or ifs.dynamic:
                fields = [line]
            elif not ifs.value:
                fields = [line]                     # `IFS= read -r f`: the line as it is
            else:
                blanks = not ifs.value.strip()
                sep = "[%s]%s" % (re.escape(ifs.value), "+" if blanks else "")
                line = line.strip() if blanks else line
                fields = re.split(sep, line) if array else re.split(sep, line, maxsplit=len(names) - 1) \
                    if len(names) > 1 else [line]
            for k, f in enumerate(fields):
                w = static_word(f)
                w.glob = glob
                state.assign(names[0] if array else names[min(k, len(names) - 1)], [w])

    def loop_words(self, words, state):
        """The words `for x in …` goes through: an array or a list the call itself filled
        (`"${files[@]}"`, `$LIST`) given as its values. None when one cannot be told."""
        out = []
        for w in words:
            if not w.dynamic:
                out.append(w)
                continue
            m = ARRAY_REF_RE.match(w.raw) if not w.substs else None
            vals = state.vars.get(m.group(1) or m.group(2)) if m else None
            if vals:
                for v, g in sorted(vals):
                    for part in (v.split() if w.split else [v]):
                        nw = static_word(part)
                        nw.glob = g
                        out.append(nw)
                continue
            known = self.known_words(w, state)
            if known is None:
                return None
            out += known
        return out

    def word_hinted(self, w, state):
        """May a word of a `for` list name a file the gate depends on: a variable that does, or
        a command that lists some (`for f in $(find .claude -name '*.json')`)?"""
        return self.uses_hint(w, state) or any(
            self.feeds_protected(Source(w.raw, segs=segs), state) for segs in w.substs if segs)

    def uses_hint(self, w, state):
        """Is `w` built from a variable that may hold the name of a file the gate depends on —
        the whole path, or its end (`"./$f"`)? `"/tmp/x/$f"` is a file somewhere else."""
        if not state.hints or w.head.strip("./\\"):
            return False
        names = [n for n in VAR_USE_RE.findall(w.raw) if n not in ("PWD", "CLAUDE_PROJECT_DIR")]
        return bool(names) and names[0] in state.hints

    # -- what lists files the gate depends on -------------------------------------------
    def feeds_protected(self, src, state):
        """Do the lines of `src` name files the gate depends on, as far as the commands that
        print them say? A search for text (`grep -rl 'settings.json' src`) names none."""
        chain = []
        if src.segs:
            chain = [(s, PlainInv(s)) for s in src.segs]
        elif src.fed is not None:
            prev, inv = src.fed[0], src.fed[1]
            while prev is not None and inv is not None:
                chain.insert(0, (prev, inv))
                more = getattr(prev, "fed", None)
                prev, inv = (more[0], more[1]) if more else (None, None)
        if not chain:
            return False
        first = chain[0][1]
        for _seg, inv in chain[1:]:
            if inv.name in GREPS:
                vals = [w.value for w in inv.args]
                pats = [v for v in vals if not v.startswith("-")]
                if any(re.match(r"^-[a-zA-Z]*v", v) or v == "--invert-match" for v in vals):
                    continue
                return any(PROTECTED_FEED_RE.search(re.sub(r"\\(.)", r"\1", p)) for p in pats)
            if inv.name not in PASS_ON:
                return False
        args = list(first.args)
        if first.name == "find":
            starts = []
            for w in args:
                if not w.dynamic and w.value[:1] in ("-", "(", "!"):
                    break
                starts.append(w)
            # (a list of the whole project, `find . -name '*.json'`, is an ordinary one)
            if not PROTECTED_FEED_RE.search(getattr(chain[0][0], "text", "")) and \
                    not self.lists_protected(starts, state):
                return False
            n = len(self.findings)
            keep, self.ctx.owner = self.ctx.owner, None
            try:
                self.find_targets([w for w in args if w.dynamic or not w.value.startswith("-print")]
                                  + [static_word("-delete")], state, False)
                return len(self.findings) > n
            finally:
                self.ctx.owner = keep
                del self.findings[n:]
        if first.name in GREPS:
            pos = [w for w in args if w.dynamic or not w.value.startswith("-")]
            only = re.findall(r"(?:--include[= ]|(?<!\S)(?:-g|--glob|--iglob)[= ]?)(\S+)",
                              " ".join(w.value for w in args))
            if only and not any(fnmatch.fnmatch(os.path.basename(p), os.path.basename(pat))
                                for pat in only for p in self.ctx.delete_protected):
                return False                # (`grep -rl x .claude --include='*.md'`)
            args = pos[1:]
        elif first.name == "git":
            args = args[1:]
        elif first.name not in LISTERS:
            return False
        return self.lists_protected(args, state)

    def lists_protected(self, words, state):
        """Does one of `words` name a file the gate depends on, or the folder that holds some
        (not the project itself: a list of the whole project is an ordinary one)?"""
        for w in words:
            if w.dynamic and self.known_words(w, state) is None:
                continue
            if not w.dynamic and (w.value.startswith("-") or not w.value):
                continue
            if self.classify_path(w, state, "delete") not in ("protected", "core"):
                continue
            p = self.core_place(w, state, False)
            if p and p != "suspect" and any(self.ctx.under(r, p) for r in self.ctx.roots):
                continue
            return True
        return False


# ══ core/hooks/gate/startup.py ═══════════════════════════════════════════════
class StartupFiles(object):
    def shell_startup(self, inv, state, depth):
        """The start-up files of the shell `inv` runs, and those a variable set for any other
        command gives the shells it starts (`BASH_ENV=x npm test`, `export BASH_ENV=x`)."""
        pre, name = inv.pre, inv.name
        given = pre.values if pre is not None else {}

        def values(var):
            if var in given:
                return [given[var]]
            if name not in SHELLS or (pre is not None and pre.env_clear):
                return []
            vals = state.vars.get(var, ())
            return [None] if vals is None else [static_word(v) for v, _ in sorted(vals)]

        def judge(how, w, tail=None):
            if w is None or w.dynamic:
                known = None if w is None else self.known_words(w, state)
                if not known or any(k.glob for k in known):
                    self.opaque("%s names a file the shell runs first, computed at run time" % how,
                                w.raw if w is not None else how)
                    return
            else:
                known = [w]
            for k in known:
                if k.value and k.value != "/dev/null":
                    self.judge_script(static_word(k.value.rstrip("/") + "/" + tail) if tail else k,
                                      state, depth, "sh", how)

        if name in ("export", "declare", "typeset"):
            for a in inv.args:
                if a.value.startswith("BASH_ENV=") and not a.dynamic:
                    judge("`BASH_ENV`", static_word(a.value[len("BASH_ENV="):]))
            return
        if name not in SHELLS:
            for w in values("BASH_ENV"):
                judge("`BASH_ENV`", w)
            return
        opts, k = [], 0
        while k < len(inv.args) and not inv.args[k].dynamic and inv.args[k].value[:1] in ("-", "+") \
                and inv.args[k].value not in ("-", "--"):
            v = inv.args[k].value
            opt, eq, val = v.partition("=")
            if opt in ("--rcfile", "--init-file"):
                f = static_word(val) if eq else (inv.args[k + 1] if k + 1 < len(inv.args) else static_word(""))
                if f.dynamic and f.substs:
                    self.opaque("`%s %s` runs a file built at run time" % (name, opt), f.raw)
                elif f.dynamic or not self.fd_script(name, "sh", f, inv.seg, state, depth):
                    judge("`%s %s`" % (name, opt), f)
                k += 1 if eq else 2
                continue
            opts.append(v)
            k += 2 if not v.startswith("--") and v[-1:] in "oO" else 1
        letters = "".join(v[1:] for v in opts if not v.startswith("--") and v[0] == "-")
        login = "l" in letters or "--login" in opts
        interactive = "i" in letters or (k >= len(inv.args) and "c" not in letters and "s" not in letters
                                         and inv.seg.fed is None and not inv.seg.redirs)
        if name in ("bash", "rbash"):
            for w in values("BASH_ENV"):
                judge("`BASH_ENV`", w)
        if interactive and name not in ("zsh", "rzsh", "fish", "csh", "tcsh"):
            for w in values("ENV"):
                judge("`ENV`", w)
        dots = []
        if name in ("zsh", "rzsh") and "f" not in letters:
            dots = [".zshenv"] + ([".zshrc"] if interactive else []) + ([".zprofile", ".zlogin"] if login else [])
            for w in values("ZDOTDIR"):
                for d in dots:
                    judge("`ZDOTDIR`", w, d)
        elif name in ("bash", "sh"):
            dots = ([".bashrc"] if interactive and not login else []) + \
                ([".bash_profile", ".bash_login", ".profile"] if login else [])
        home = given.get("HOME")
        if home is not None and not home.dynamic:   # (`HOME=/tmp/h bash -l`)
            for d in dots:
                judge("`HOME`", home, d)


# ══ core/hooks/gate/preload.py ═══════════════════════════════════════════════
NODE_LIKE = {"node", "nodejs", "tsx", "ts-node", "ts-node-esm", "bun"}
PRELOAD_OPTS = {"-r", "--require", "--import", "--loader", "--experimental-loader", "--preload"}
NODE_OPTION_FLAGS = {"npm", "npx", "pnpm", "pnpx"}


def node_preloads(args, script=True):
    """The words `node` loads before its program (`-r x`, `--import=x`): its options stop at
    the script — a word behind an option no table knows may be that option's value. `script=False`: in
    NODE_OPTIONS there is none."""
    out = []
    k, unknown = 0, False
    while k < len(args):
        w = args[k]
        h = w.head if w.dynamic else w.value
        opt, eq, _ = h.partition("=")
        if opt in PRELOAD_OPTS:
            if eq:
                out.append(tail_word(w, len(opt) + 1))
            elif k + 1 < len(args):
                out.append(args[k + 1])
                k += 1
        elif not w.dynamic and h.startswith("-") and h != "-":
            if h == "--":
                break
            if not eq and (opt in JS_VALUE or opt in JS_CODE):
                k += 1
            unknown = not eq and opt not in JS_VALUE and opt.startswith("--")
            k += 1
            continue
        elif script and not unknown and not (k == 0 and h in ("run", "test")):
            break
        unknown = False
        k += 1
    return out


def node_option_words(text):
    """NODE_OPTIONS split as node splits it: on spaces, `"…"` holding some, `\\` escaping."""
    return [static_word(re.sub(r"\\(.)", r"\1", m.replace('"', "")))
            for m in re.findall(r"(?:\"(?:[^\"\\]|\\.)*\"|[^\s\"])+", text)]


class Preloads(object):
    def node_code(self, inv, state, depth):
        """What node loads before the program: from its own options, `npm --node-options=…` and
        NODE_OPTIONS — set for this command, or exported for the ones that follow."""
        name, args = inv.name, inv.args
        if name in NODE_LIKE:
            for w in node_preloads(args):
                self.preload(w, "`%s`" % name, state, depth)
        texts = []
        if name in ("export", "declare", "typeset"):
            texts = [tail_word(w, len("NODE_OPTIONS=")) for w in args if w.value.startswith("NODE_OPTIONS=")]
            if not texts and any(w.value == "NODE_OPTIONS" for w in args):
                texts = [static_word(v) for v, _ in sorted(state.vars.get("NODE_OPTIONS") or ())]
        elif name in ("cross-env", "cross-env-shell"):
            texts = [tail_word(w, len("NODE_OPTIONS=")) for w in args if w.value.startswith("NODE_OPTIONS=")]
        elif inv.pre is not None:
            texts = [inv.pre.values[n] for n in ("NODE_OPTIONS", "npm_config_node_options")
                     if inv.pre.values.get(n) is not None]
        if name in NODE_OPTION_FLAGS:
            for k, w in enumerate(args):
                h = w.head if w.dynamic else w.value
                if h.startswith("--node-options="):
                    texts.append(tail_word(w, len("--node-options=")))
                elif h == "--node-options" and k + 1 < len(args):
                    texts.append(args[k + 1])
        for t in texts:
            known = [t] if not t.dynamic else self.known_words(t, state)
            if known is None and t.substs and not t.value.strip(DYN + " "):
                self.opaque("NODE_OPTIONS is computed at run time: it may load code first", t.raw)
                continue
            for k in known or [t]:
                for w in node_preloads(node_option_words(k.value), False):
                    w.dynamic = DYN in w.value
                    w.raw = t.raw if w.dynamic else w.raw
                    self.preload(w, "NODE_OPTIONS", state, depth)

    def preload(self, w, how, state, depth):
        """One module node loads first. A file is judged like `node <file>`; a package by its name
        (`tsx`, `dotenv/config`) is dependency code."""
        how = "%s loads a module first and" % how
        if w.dynamic:
            known = self.known_words(w, state)
            if known is None:
                if static_basename(w) is None and DYN in w.value.rsplit("/", 1)[-1]:
                    self.opaque("%s its path is computed at run time" % how, w.raw)
                return
            for k in known:
                self.preload(k, how[:-len(" loads a module first and")], state, depth)
            return
        v = w.value
        if v.startswith("data:"):
            head, _, body = v.partition(",")
            try:
                code = base64.b64decode(self.unescape(body) + "==").decode("utf-8", "replace") \
                    if head.endswith(";base64") else self.unescape(body)
            except ValueError:
                code = None
            if code is None:
                self.opaque("%s its code can't be decoded" % how, v)
            else:
                self.code_check("js", code, state, depth)
            return
        if v.startswith("file://"):
            v = self.unescape(re.sub(r"^file://(localhost)?", "", v))
            v = v[1:] if re.match(r"^/[A-Za-z]:", v) else v
        v = expand_home(v)
        if not (v.startswith((".", "/", "\\")) or os.path.isabs(v)):
            return
        for tail in ("", ".js", ".cjs", ".mjs", "/index.js"):
            if not tail or not os.path.splitext(v)[1]:
                self.judge_script(static_word(v + tail), state, depth, "js", "%s then" % how)

    @staticmethod
    def unescape(text):
        return re.sub(r"(?:%[0-9A-Fa-f]{2})+", lambda m: bytes.fromhex(m.group(0).replace("%", ""))
                      .decode("utf-8", "replace"), text)


# ══ core/hooks/gate/defaultbranch.py ═════════════════════════════════════════
# ── the default branch ───────────────────────────────────────────────────────
def created_branch(g, o=None):
    """(name word, may_track, forced) for a `git switch -c|-C|--orphan <name>` / `git checkout
    -b|-B|--orphan <name>`, else None. may_track: a start point or --track was given, so the
    new branch may have an upstream (and a bare push may go there). forced: `-B` / `-C`, which
    resets a branch that exists."""
    if g.sub not in ("switch", "checkout"):
        return None
    if o is None:
        o = read_options(g.args, GIT_SPECS[g.sub])
    for canon, forced in (("-b", False), ("-B", True), ("--create", False),
                          ("--force-create", True), ("--orphan", False)):
        w = o.value(canon)
        if w is not None:
            if not w.dynamic and (not w.value or w.value.startswith("-")):
                return None
            return w, bool(o.has("--track") or o.positionals), forced
    return None


BRANCH_LIST_FLAGS = ("--list", "--all", "--remotes", "--verbose", "--contains", "--no-contains",
                     "--merged", "--no-merged", "--points-at", "--show-current", "--format",
                     "--sort", "--column", "--no-column", "--set-upstream-to", "--unset-upstream",
                     "--edit-description")
SEQUENCER_FLAGS = ("--abort", "--continue", "--quit", "--skip", "--edit-todo",
                   "--show-current-patch")
RESET_MODES = ("--soft", "--mixed", "--hard", "--merge", "--keep")
# gh and glab: the options that take a value, so that it is not read as a subcommand
GH_SPEC = OptSpec("R|repo= t|subject= b|body= F|body-file= author-email= match-head-commit= "
                  "H|head= B|base= title= a|assignee= l|label= m|milestone= p|project= "
                  "r|reviewer= template= json= q|jq= L|limit= S|search= s|state= hostname= "
                  "admin auto d|delete-branch merge rebase squash disable-auto",
                  abbrev=False, short_eq=True)
GLAB_SPEC = OptSpec("R|repo= m|message= sha= squash-message= d|remove-source-branch s|squash "
                    "r|rebase y|yes when-pipeline-succeeds auto-merge", abbrev=False, short_eq=True)
GH_API_SPEC = OptSpec("X|method= f|raw-field= F|field= H|header= input= q|jq= t|template= "
                      "hostname= cache= p|preview= i|include paginate silent slurp verbose help",
                      abbrev=False, short_eq=True)
GH_API_GUARDED_RE = re.compile(r"/branches/[^/]+/protection|/rulesets\b|/rules/branches|"
                               r"/protected_branches\b", re.I)
GH_API_MERGE_RE = re.compile(r"/pulls/[^/\s]+/merge\b|/merges(?![\w./-])|/merge_requests/[^/\s]+/merge\b", re.I)
# API writes that change the default branch without moving its ref by name: a file committed
# to it, the repository's default branch, the repository itself, a sync with the fork's parent
GH_API_REPO_RE = re.compile(r"/contents/|/merge-upstream\b|\bdefault_branch=", re.I)
GH_API_ROOT_RE = re.compile(r"^/?repos/[^/\s]+/[^/\s]+/?$", re.I)
# `gh pr merge`: its own -s, -m, -r, -d are flags (elsewhere in gh they take a value)
GH_MERGE_SPEC = OptSpec("R|repo= t|subject= b|body= F|body-file= A|author-email= match-head-commit= "
                        "admin auto d|delete-branch m|merge r|rebase s|squash disable-auto",
                        abbrev=False, short_eq=True)


def unquote(text):
    """Percent-escapes decoded, as a host reads a route (`heads%2Fmain`, `m%61in`)."""
    return re.sub(r"%([0-9A-Fa-f]{2})", lambda m: chr(int(m.group(1), 16)), text)
GH_API_REFS_RE = re.compile(r"git/refs|/branches|protection|rulesets", re.I)
GH_GRAPHQL_DENY_RE = re.compile(r"\b(updateRef|deleteRef|createRef|\w*BranchProtectionRule|"
                                r"\w*Ruleset\w*|updateRefs)\b")
GH_GRAPHQL_MERGE_RE = re.compile(r"\b(mergePullRequest|mergeBranch|enablePullRequestAutoMerge|"
                                 r"enqueuePullRequest|createCommitOnBranch|updateRepository|"
                                 r"deleteRepository)\b")


class GhApi(object):
    """One `gh api` call, read the way gh (pflag) reads it: `-iX DELETE`, `-XDELETE`,
    `--method=PUT`, `-fname=x`, `-if a=b`."""
    __slots__ = ("method", "sure", "fields", "input", "endpoint", "options", "text")

    @property
    def reads(self):
        """Provably a GET that sends no file."""
        return self.sure and self.method == "GET" and not self.input


def gh_api(args):
    """Read the words after `gh api`."""
    a = GhApi()
    o = read_options(args, GH_API_SPEC)
    a.options = o
    a.fields = o.values.get("--raw-field", []) + o.values.get("--field", [])
    a.input = bool(o.values.get("--input"))
    a.endpoint = o.positionals[0] if o.positionals else None
    # an option gh does not have, a run-time word that may be one, an option missing its value
    a.sure = not (o.unknown or o.dynamic or len(o.positionals) != 1
                  or any(c in o.flags and c not in o.values
                         for c in ("--method", "--raw-field", "--field", "--input")))
    m = o.value("--method")
    if m is None:
        a.method = "POST" if (a.fields or a.input) else "GET"
    elif m.dynamic:
        a.method = None
        a.sure = False
    else:
        a.method = m.value.upper()
    a.text = " ".join(w.value.replace(DYN, "$…") for w in args)
    return a


def subcommand_at(vals, pair):
    """Do the positional words `vals` name the subcommand `pair` (`pr merge`)?"""
    return any(tuple(vals[k:k + 2]) in pair for k in range(0, min(len(vals), 3)))


def here_is(floor, state, place, branch, rev):
    """Is `rev` already in the default branch `branch`'s history — whichever branch is checked
    out (`HEAD` counts only on that branch)?"""
    if place is None or state.chain.refmap or state.chain.fetched:
        return False
    return floor.in_default_history(rev, branch, place) is True


class DefaultBranch(object):
    # -- where a git command works, and on which branch ----------------------------
    def git_place(self, inv, state):
        """(directory, git dir or None) of the checkout a git command works on — following
        `env -C dir`, a literal `GIT_DIR=`, `git -C dir` and `--git-dir` — or None when the
        gate can't tell (an unresolved `cd`, a path computed at run time)."""
        if not state.cwd_known or state.git_env:
            return None
        cwd = state.cwd
        git_dir = None

        def step(base, w):
            if w is None or w.dynamic:
                return None
            p = expand_home(w.value)
            p = os.path.join(base, p) if p else base
            return os.path.realpath(p) if os.path.exists(p) else None

        pre = inv.pre
        if pre is not None:
            for w in pre.chdirs:
                cwd = step(cwd, w)
                if cwd is None or not os.path.isdir(cwd):
                    return None
            if "GIT_COMMON_DIR" in pre.assigns:
                return None
            if "GIT_DIR" in pre.assigns:
                git_dir = pre.values.get("GIT_DIR")
                if git_dir is None:
                    return None
        g = inv.git
        if g is not None:
            if g.dynamic_global:
                return None
            for opt, w in g.places:
                if opt == "-C":
                    cwd = step(cwd, w)
                    if cwd is None or not os.path.isdir(cwd):
                        return None
                elif opt == "--git-dir":
                    git_dir = w
        if git_dir is not None:
            git_dir = step(cwd, git_dir)
            if git_dir is None:
                return None
        return (cwd, git_dir)

    def made_here(self, state, place=None):
        """(branch, may_track) an earlier `git switch -c` of this call created and checked out
        in the checkout at `place` (default: the chain's directory) — HEAD on disk doesn't
        show it yet."""
        chain = state.chain
        if not chain.made or (place is None and not state.cwd_known):
            return None
        return chain.made.get(self.ctx.checkout_key(place or (state.cwd, None)))

    def default_floor_branches(self, inv, state, place=False):
        """The branch(es) a git command may be working on — an empty set when no branch is
        checked out (a detached HEAD) — or None when the gate can't tell."""
        if place is False:
            place = self.git_place(inv, state)
        chain = state.chain
        if place is None or chain.lost:
            return None
        if chain.switched or chain.made:
            key = self.ctx.checkout_key(place)
            if key in chain.switched:
                return chain.switched[key]
            if key in chain.made:
                return {chain.made[key][0]}
        b = self.ctx.head_at(place)
        if b is None:
            return None
        return {b} if b else set()

    def default_message(self, what):
        defaults = "/".join("`%s`" % d for d in self.ctx.defaults()[:2])
        return ("%s — the default branch %s moves only through a reviewed pull request (built-in "
                "floor). Work on a feature branch and open a PR; a person who means it runs this "
                "at their own terminal. The host's branch protection is the real boundary"
                % (what, defaults))

    def resolve_commit(self, rev, place):
        r = self.ctx.git_at(place, ["rev-parse", "--verify", "-q", "--end-of-options",
                                    rev + "^{commit}"])
        return r[1].strip() if r and r[0] == 0 and r[1].strip() else None

    def in_default_history(self, rev, branch, place):
        """True when `rev` is already in `branch`'s history (an ancestor of the local branch or of
        a remote's copy of it): moving the branch there brings in no unreviewed work. False when
        it is not, None when git can't tell (unknown revision, budget spent)."""
        if place is None:
            return None
        sha = self.resolve_commit(rev, place)
        if sha is None:
            return None
        bases = ["refs/heads/" + branch]
        r = self.ctx.git_at(place, ["for-each-ref", "--format=%(refname)",
                                    "refs/remotes/*/" + branch])
        if r and r[0] == 0:
            bases += [ln.strip() for ln in r[1].splitlines() if ln.strip()]
        for base in bases:
            rr = self.ctx.git_at(place, ["merge-base", "--is-ancestor", sha, base])
            if rr is None:
                return None
            if rr[0] == 0:
                return True
        return False

    def own_history(self, rev):
        """Is `rev` in the default branch's history whichever branch is checked out? The
        default branch itself, a remote's copy of it, or something relative to HEAD."""
        if ".." in rev:
            # a range brings in what its right side holds: every side must be own history
            sides = [s for s in re.split(r"\.\.\.?", rev) if s]
            return bool(sides) and all(self.own_history(s.lstrip("^")) for s in sides)
        base = re.split(r"[~^]", rev, 1)[0]
        if base in ("HEAD", "@", "@{u}", "@{upstream}", "HEAD@{u}", "HEAD@{upstream}"):
            return True
        if base.startswith("refs/remotes/"):
            base = base[len("refs/remotes/"):]
        else:
            n = normalize_ref(base, dwim=True)
            if n and not any(c in n for c in "*?[") and self.ctx.is_default(n):
                return True
        remote, sep, name = base.partition("/")
        return bool(sep) and remote in self.ctx.remotes() and self.ctx.is_default(name) \
            and not any(c in name for c in "*?[")

    def run_time(self, what):
        self.unsure("%s is computed at run time and may be the default branch — write the name "
                    "itself; confirm" % what)

    def known_remote(self, repo, inv, state):
        """Is the repository a fetch or a pull names one of the project's remotes, as the
        configuration on disk defines it (not a path, a URL, a remote this call made or
        repointed)? No repository named: the branch's own remote."""
        if not repo:
            return True
        w = repo[0]
        if not w.dynamic and w.value == ".":
            return True                 # (this repository: its `main` is the default branch itself)
        chain = state.chain
        if w.dynamic or w.value not in self.ctx.remotes() or w.value in chain.remotes or None in chain.remotes:
            return False
        keys = ("remote.%s.url" % w.value.lower(), "remote.%s.fetch" % w.value.lower())
        return not any(k in inv.git.config or k in chain.config for k in keys)

    def guessed(self, state, place, branch):
        """Is `branch` only a guess at where the checkout is (Chain.guess)?"""
        if place is None:
            return False
        return branch in state.chain.guess.get(self.ctx.checkout_key(place), ())

    def floor_ref(self, v, what):
        """A ref a command writes by its full name: the local default branch (refused), a
        remote's copy of it — what the floor compares against (refused) — or the remote HEAD
        the default branch is read from (unsure). True when a finding was made."""
        t = tracking_ref(v)
        if t is None:
            return False
        if t.upper() == "HEAD":
            if not self.ctx.cfg["default_branches"]:
                self.unsure("%s rewrites `%s`, which says what the default branch is — confirm" % (what, v))
                return True
            return False
        if self.ctx.is_default(t):
            self.deny(self.default_message("%s would rewrite `%s`, the copy of the default branch the "
                                           "gate compares against" % (what, v)))
            return True
        return False

    def config_floor(self, inv, state):
        """`git config remote.<r>.push|fetch|mirror …`: a refspec that lands on the default
        branch at the next push or fetch."""
        kv = config_write(inv.git)
        if kv is None or kv[0].dynamic:
            return
        key, val = kv[0].value.lower(), kv[1]
        m = re.match(r"^remote\..+\.(push|fetch|mirror)$", key)
        if not m or val is None:
            return
        if val.dynamic:
            self.run_time("the value `git config %s` sets (`%s`)" % (key, val.raw))
            return
        v = val.value
        if m.group(1) == "mirror":
            if v.strip().lower() not in ("false", "no", "off", "0", ""):
                self.unsure("`git config %s %s` makes every push to that remote a mirror push: it "
                            "overwrites and deletes its branches, the default one too — confirm" % (key, v))
            return
        dst = v.lstrip("+").rpartition(":")[2]
        n = normalize_ref(dst, dwim=True) if ":" in v else None
        if m.group(1) == "fetch":
            if n and self.ctx.is_default(n) and normalize_ref(dst) is not None:
                self.deny(self.default_message("`git config %s` sets a refspec that writes the local "
                                               "default branch `%s` at the next fetch" % (key, n)))
            else:
                src = v.lstrip("+").partition(":")[0]
                t = tracking_ref(dst)
                if t and self.ctx.is_default(t) and normalize_ref(src) != t:
                    self.floor_ref(dst, "`git config %s`" % key)
        elif n and self.ctx.is_default(n) and (v.startswith("+") or normalize_ref(v.lstrip("+").partition(":")[0], dwim=True) != n):
            self.unsure("`git config %s %s` makes a plain `git push` overwrite the default branch "
                        "`%s` — confirm" % (key, v, n))

    # -- the floor ----------------------------------------------------------------
    def default_floor(self, inv, state, seg_unknown):
        if inv.name == "gh":
            self.gh_floor(inv, state)
            return
        if inv.name == "glab":
            o = read_options(inv.args, GLAB_SPEC)
            vals = [w.value for w in o.positionals]
            if subcommand_at(vals, (("mr", "merge"), ("mr", "accept"))):
                self.ask("`glab mr merge` merges a merge request into its target branch — merging "
                         "is the developer's call; confirm")
            elif vals[:1] == ["api"]:
                self.api_floor(inv, state, "glab")
            return
        g = inv.git
        if inv.name != "git" or g is None or g.sub is None:
            return
        sub, args = g.sub, g.args
        is_def = self.ctx.is_default
        if sub == "config":
            self.config_floor(inv, state)
            return
        if sub in ("replay", "subtree"):
            # `git replay --advance <branch>`, `git subtree split -b <branch>` move that branch
            names = ("--advance",) if sub == "replay" else ("-b", "--branch")
            for k, w in enumerate(args):
                h = w.head if w.dynamic else w.value
                t = None
                for nm in names:
                    if h == nm and k + 1 < len(args):
                        t = args[k + 1]
                    elif nm.startswith("--") and h.startswith(nm + "="):
                        t = static_word(h[len(nm) + 1:]) if not w.dynamic else w
                if t is None:
                    continue
                if t.dynamic:
                    self.run_time("the branch `git %s` moves (`%s`)" % (sub, t.raw))
                elif is_def(normalize_ref(t.value, dwim=True) or ""):
                    self.deny(self.default_message("`git %s` would move the default branch `%s`"
                                                   % (sub, t.value)))
            return
        if sub in ("filter-branch", "filter-repo", "fast-import"):
            self.unsure("`git %s` rewrites or writes branches the gate can't follow, maybe the "
                        "default branch — confirm" % sub)
            return
        if sub == "remote":
            o = read_options(args, OptSpec("t|track= m|master= mirror? a|auto d|delete", abbrev=False))
            vals = [w.value for w in o.positionals]
            verb = vals[0] if vals else None
            if verb == "add" and o.has("--mirror"):
                self.unsure("`git remote add --mirror` makes a remote whose fetch overwrites the "
                            "local branches (or whose push mirrors them) — confirm")
            elif verb == "update":
                specs = [static_word(val) for src in (state.chain.config, g.config)
                         for key, val in sorted(src.items())
                         if key.startswith("remote.") and key.endswith(".fetch")]
                self.refspec_lands("fetch", [], specs, False)
            elif verb in ("set-head", "rename", "remove", "rm") and not self.ctx.cfg["default_branches"] \
                    and self.ctx.defaults()[0] not in ("main", "master") and not o.has("--auto") \
                    and (verb == "set-head" or vals[1:2] == ["origin"]):
                self.unsure("`git remote %s` changes or removes `origin/HEAD`, which says what the "
                            "default branch is — confirm" % verb)
            return
        if sub == "worktree":
            if args and not args[0].dynamic and args[0].value == "add":
                o = read_options(args[1:], GIT_SPECS["worktree add"])
                for canon in ("-b", "-B"):
                    w = o.value(canon)
                    if w is None:
                        continue
                    if w.dynamic:
                        if canon == "-B":
                            self.run_time("the branch `git worktree add -B %s` resets" % w.raw)
                    elif is_def(w.value):
                        self.deny(self.default_message("`git worktree add %s` would (re)create "
                                                       "the default branch `%s`" % (canon, w.value)))
            return
        spec = GIT_SPECS.get(sub)
        if spec is None:
            if sub == "push":
                self.local_push_floor(inv, state)
            return
        o = read_options(args, spec)
        pos = o.positionals
        if sub == "branch":
            delete = o.has("--delete", "-D")
            move = o.has("--move", "-M")
            copy = o.has("--copy", "-C")
            moves = delete or move or copy or o.has("--force")
            if not moves and (o.has(*BRANCH_LIST_FLAGS) or not pos):
                return
            # the branches that change: all those deleted, both ends of a rename (the old name
            # goes), the copy made, the branch created or reset — never a start point
            changed = pos if (delete or move) else (pos[-1:] if copy else pos[:1])
            for w in changed:
                if w.dynamic:
                    self.run_time("the branch `git branch` names (`%s`)" % w.raw)
                    return
                n = normalize_ref(w.value)
                if n and is_def(n):
                    self.deny(self.default_message("`git branch` would create, reset, rename, copy "
                                                   "over or delete `%s`" % w.value))
                    return
            if move and len(pos) == 1:
                # `git branch -M trunk` renames the current branch: from the default branch?
                here = self.default_floor_branches(inv, state)
                if here is None:
                    self.unsure("`git branch -m %s` renames the branch checked out where the gate "
                                "can't tell which one that is (maybe the default branch) — run it "
                                "from the checkout itself, with literal paths; confirm" % pos[0].value)
                elif any(is_def(b) for b in here if b):
                    self.deny(self.default_message("`git branch` would rename the default branch"))
            return
        if sub == "update-ref":
            if o.has("--stdin"):
                self.unsure("`git update-ref --stdin` updates refs the gate can't see, maybe the "
                            "default branch — name the ref on the command line; confirm")
            if not pos:
                return
            w = pos[0]
            if w.dynamic:
                self.run_time("the ref `git update-ref` moves (`%s`)" % w.raw)
                return
            v = w.value
            if v == "HEAD" and not o.has("--no-deref"):
                here = self.default_floor_branches(inv, state)
                if here is None or any(is_def(b) for b in here if b):
                    self.deny(self.default_message("`git update-ref HEAD` would move the branch "
                                                   "checked out, the default branch"))
                return
            n = normalize_ref(v)
            if n and is_def(n):
                self.deny(self.default_message("`git update-ref` would move `%s`" % v))
            elif tracking_ref(v):
                # (put on a commit the default branch already holds, it brings nothing in)
                t = tracking_ref(v)
                place = self.git_place(inv, state)
                new = pos[1] if len(pos) > 1 and not o.has("-d") else None
                if not (new is not None and not new.dynamic and is_def(t) and here_is(self, state, place, t, new.value)):
                    self.floor_ref(v, "`git update-ref`")
            return
        if sub == "symbolic-ref":
            if not pos or (len(pos) < 2 and not o.has("--delete")):
                return                          # reads a ref
            w = pos[0]
            if w.dynamic:
                self.run_time("the ref `git symbolic-ref` rewrites (`%s`)" % w.raw)
                return
            n = normalize_ref(w.value) if w.value != "HEAD" else None
            if n and is_def(n):
                self.deny(self.default_message("`git symbolic-ref` would repoint or delete `%s`"
                                               % w.value))
            elif len(pos) >= 2 and not pos[1].dynamic and tracking_ref(w.value) and \
                    is_def(tracking_ref(pos[1].value) or ""):
                pass                    # (`origin/HEAD` put back on the default branch)
            elif self.floor_ref(w.value, "`git symbolic-ref`"):
                pass
            elif w.value != "HEAD" and len(pos) >= 2:
                # another name for the default branch: a later write of it moves the branch
                t = pos[1]
                if t.dynamic:
                    self.run_time("the ref `git symbolic-ref %s` points to (`%s`)" % (w.value, t.raw))
                elif is_def(normalize_ref(t.value) or ""):
                    self.deny(self.default_message("`git symbolic-ref %s %s` makes another name for "
                                                   "the default branch, which a later command could "
                                                   "move it through" % (w.value, t.value)))
            return
        if sub in ("checkout", "switch"):
            made = created_branch(g, o)
            if made and made[0].dynamic:
                if made[2]:
                    self.run_time("the branch `git %s` resets (`%s`)" % (sub, made[0].raw))
            elif made and is_def(made[0].value):
                self.deny(self.default_message("`git %s` would (re)create the default branch `%s`"
                                               % (sub, made[0].value)))
            return
        known = True
        if sub in ("fetch", "pull"):
            # (`-c remote.<r>.fetch=<refspec>`, one set earlier in the call and `--refmap` are
            # refspecs of this command too)
            specs = pos[1:] + o.values.get("--refmap", []) + [
                static_word(val) for src in (state.chain.config, g.config)
                for key, val in sorted(src.items()) if key.startswith("remote.") and key.endswith(".fetch")]
            known = self.known_remote(pos[:1], inv, state)
            if o.has("--stdin"):
                self.unsure("`git fetch --stdin` reads refspecs the gate can't see, maybe one that "
                            "writes the default branch — name them on the command line; confirm")
            if self.refspec_lands(sub, pos[:1], specs, known) or sub == "fetch":
                return
        if o.has(*SEQUENCER_FLAGS):
            return
        place = self.git_place(inv, state)
        here = self.default_floor_branches(inv, state, place)
        hidden = False
        if sub == "rebase":
            root = o.has("--root")
            branch = pos[0] if root and pos else (pos[1] if len(pos) >= 2 else None)
            if any(w.dynamic and w.split for w in pos):
                # `git rebase $Q feat`: with $Q empty, the branch checked out is rebased on feat
                self.run_time("an argument of `git rebase` (`%s`)" % " ".join(w.raw for w in pos))
                return
            if branch is not None:
                if branch.dynamic:
                    self.run_time("the branch `git rebase` checks out and rewrites (`%s`)" % branch.raw)
                    return
                here = {branch.value}           # `git rebase <upstream> <branch>` checks <branch> out
            revs = o.values.get("--onto", []) + ([] if root else pos[:1])
        elif sub == "merge":
            revs = pos
        elif sub == "cherry-pick":
            revs = pos
            hidden = o.has("--stdin")
        elif sub == "reset":
            if o.has("--patch") or o.has("--pathspec-from-file"):
                return
            if o.after and not o.has(*RESET_MODES):
                return                          # `git reset [<rev>] -- <paths>`: the index only
            revs = o.before[:1]
            if revs and o.after is None and not revs[0].dynamic and self.pathish(revs[0], state) \
                    and not (o.has(*RESET_MODES) and place is not None
                             and self.resolve_commit(revs[0].value, place)):
                return                          # `git reset <path>` (a mode flag takes a revision)
        else:                                   # pull
            revs = []
            for w in pos[1:]:
                if w.dynamic:
                    revs.append(w)
                    continue
                src = normalize_ref(w.value.lstrip("+").split(":", 1)[0], dwim=True)
                if src is None or not is_def(src) or not known:
                    revs.append(w)          # (the `main` of a path or of a URL is not the default branch)
        # (a branch this call put somewhere is judged as the revision it was put on)
        refmap = state.chain.refmap
        revs = revs + [static_word(refmap[w.value]) for w in revs if not w.dynamic and refmap.get(w.value)]
        dyn_ref = [w for w in revs if not w.dynamic and w.value in refmap and refmap[w.value] is None]
        bare = not revs and sub in ("merge", "pull", "rebase") and (
            state.chain.upstream or any(k.startswith("branch.") for k in g.config))
        if bare and (here is None or any(b and is_def(b) for b in here)):
            self.unsure("`git %s` with no revision brings in the branch's upstream, and this call "
                        "sets one (`git branch -u`, `branch.<name>.merge`): on the default branch it "
                        "may bring in commits that are not in its history — name the revision; "
                        "confirm" % sub)
            return
        if dyn_ref and (here is None or any(b and is_def(b) for b in here)):
            self.run_time("the revision `%s` was put on earlier in the call" % dyn_ref[0].value)
            return
        if here is None:
            # the branch can't be known: unsure, unless every revision is the default branch's
            # own history whatever is checked out
            risky = [w for w in revs if not w.dynamic and (sub == "pull" or not self.own_history(w.value))]
            if risky or hidden:
                self.unsure("`git %s %s` runs where the gate can't tell which branch is checked "
                            "out (a directory or git dir it can't resolve): on the default branch "
                            "it would bring in commits that are not in its history. Run it from "
                            "the checkout itself (`cd <dir> && git %s …`, literal paths) — confirm"
                            % (sub, risky[0].value if risky else "--stdin", sub))
            return
        targets = sorted(b for b in here if b and is_def(b))
        if not targets:
            return
        maybe = all(self.guessed(state, place, b) for b in targets)

        def refuse(text):
            if maybe:
                # (the gate only guesses the default branch is checked out)
                self.unsure("%s — if the branch checked out by then is the default branch (the "
                            "gate can't tell: a switch to a name computed at run time, or one "
                            "that may have failed); confirm" % text)
            else:
                self.deny(self.default_message(text))

        if sub == "pull":
            for w in revs:
                if w.dynamic:
                    self.run_time("the branch `git pull` merges into the default branch (`%s`)" % w.raw)
                else:
                    refuse("`git pull` would merge `%s` into the default branch" % w.value)
                return
            return
        for w in revs:
            if w.dynamic:
                self.unsure("`git %s` of a revision computed at run time (`%s`) on the default "
                            "branch — write the revision itself; confirm" % (sub, w.raw))
                return
            if re.split(r"[~^@]", w.value, 1)[0] == "FETCH_HEAD" and state.chain.fetched:
                # what an earlier `git fetch` of this call leaves there — not what is on disk
                if state.chain.fetched != "own":
                    refuse("`git %s FETCH_HEAD` on the default branch would bring in what this "
                           "call fetches, commits that are not in its history" % sub)
                    return
                continue
            for b in targets:
                known = self.in_default_history(w.value, b, place)
                if known is None and place is None and self.own_history(w.value):
                    continue
                if known is not True:
                    refuse("`git %s %s` on the default branch `%s` would bring in commits that are "
                           "not in its history%s" % (sub, w.value, b,
                                                     "" if known is False else
                                                     " (or that git can't resolve here)"))
                    return
        if hidden:
            self.unsure("`git cherry-pick --stdin` on the default branch applies commits the gate "
                        "can't see — name them on the command line; confirm")

    def refspec_lands(self, sub, repo, specs, known=False):
        """`git fetch|pull <repo> <src>:<dst>` writes the local branch <dst>, whichever branch
        is checked out. True when a finding was made. `known`: <repo> is a remote of the
        project as its configuration on disk defines it — the only place whose `main` is the
        default branch (a path, a URL, a remote made in this call hold anything)."""
        is_def = self.ctx.is_default
        same = not known
        for w in specs:
            v = w.value.lstrip("+")
            if ":" not in v:
                continue
            src, dst = v.split(":", 1)
            if DYN in dst:
                self.run_time("the branch `git %s` writes (`%s`)" % (sub, w.raw))
                return True
            n = normalize_ref(dst)
            srcn = None if DYN in src else normalize_ref(src)
            t = tracking_ref(dst)
            if t and not (srcn == t and not same) and self.floor_ref(dst, "`git %s`" % sub):
                return True
            if n and is_def(n) and not (srcn == n and not same):
                self.deny(self.default_message("`git %s` would write `%s` into the local "
                                               "default branch `%s`"
                                               % (sub, src.replace(DYN, "$…"), n)))
                return True
        return False

    def own_repository(self, repo, inv, state):
        """Is the repository a push names this project's own (or the one the command runs
        in)? True, False, or None when it is computed at run time."""
        if repo.dynamic:
            return None
        v = repo.value
        if (v.rstrip("/") or "/") in (".", ".git", "./.git", "~+"):
            return True
        place = self.git_place(inv, state)
        urls = [v]
        if re.match(r"^[\w./-]+$", v) and not v.startswith(("/", "./", "../")):
            # maybe a remote's name: its URLs, from `-c`, an earlier `git remote add`, the config
            for key, val in inv.git.config.items():
                if key in ("remote.%s.url" % v.lower(), "remote.%s.pushurl" % v.lower()):
                    urls.append(val)
            for key, val in state.chain.config.items():
                if key in ("remote.%s.url" % v.lower(), "remote.%s.pushurl" % v.lower()):
                    urls.append(val)
            for w in (state.chain.remotes.get(v), state.chain.remotes.get(None)):
                if w is not None:
                    if w.dynamic:
                        return None
                    urls.append(w.value)
            if place is not None:
                r = self.ctx.git_at(place, ["config", "--get-regexp",
                                            r"^remote\.%s\.(push)?url$" % re.escape(v)])
                if r and r[0] == 0:
                    urls += [ln.split(" ", 1)[1].strip() for ln in r[1].splitlines() if " " in ln]
        mine = set()
        for d in (self.ctx.cwd0, place[0] if place else None):
            c = self.ctx.common_dir(d) if d else None
            if c:
                mine.add(os.path.normcase(c))
        for u in urls:
            if u.lower().startswith("file://"):
                u = u[len("file://"):]
                if u.lower().startswith("localhost/"):
                    u = u[len("localhost"):]
                # git reads `%xx` in a URL as the character it stands for (`file:///tmp/pro%6Aect`)
                if "%" in u:
                    try:
                        u = re.sub(br"%([0-9A-Fa-f]{2})", lambda m: bytes([int(m.group(1), 16)]),
                                   u.encode("utf-8", "surrogateescape")).decode("utf-8", "surrogateescape")
                    except Exception:
                        return None
                if re.match(r"^/[A-Za-z]:[/\\]", u):
                    u = u[1:]               # file:///C:/x
            u = expand_home(u)
            if not os.path.isabs(u):
                if place is None:
                    continue
                u = os.path.join(place[0], u)
            if not os.path.exists(u):
                u = os.path.normpath(u)     # `<top>/nope/..`: judged as the folder it spells
                if not os.path.exists(u):
                    continue
            d = u if os.path.isdir(u) else os.path.dirname(u)
            c = self.ctx.common_dir(d)
            if c and os.path.normcase(c) in mine:
                return True
        return False

    def local_push_floor(self, inv, state):
        """`git push . feat:main` — or to any path, `file://` URL or remote that is this
        project's own repository — moves a local branch."""
        pi = inv.push
        if pi is None:
            return
        repo = pi.repo if pi.repo is not None else (pi.positionals[0] if pi.positionals else None)
        if repo is None:
            return
        refs = pi.positionals if pi.repo is not None else pi.positionals[1:]
        tracked = [r for r in refs if not r.dynamic and ":" in r.value
                   and self.ctx.is_default(tracking_ref(r.value.split(":", 1)[1]) or "")]
        if not (inv.push_touches or tracked or any(r.dynamic for r in refs)):
            return
        own = self.own_repository(repo, inv, state)
        v = repo.raw if repo.dynamic else (repo.value.rstrip("/") or "/")
        if own and tracked:
            self.floor_ref(tracked[0].value.split(":", 1)[1], "`git push %s`" % v)
        elif own and inv.push_touches:
            self.deny(self.default_message("`git push %s` moves the local default branch" % v))
        elif own and any(r.dynamic for r in refs):
            self.run_time("the local branch `git push %s` moves" % v)
        elif inv.push_touches and not pi.force_like and (own is None or (not own and inv.git.push_config)):
            self.unsure("`git push %s` reaches the default branch of a repository the gate can't "
                        "identify (computed at run time, or set with `-c`): if it is this "
                        "project's own, the local default branch moves — name the remote; confirm"
                        % v)

    def api_floor(self, inv, state, tool):
        """`glab api`: the same reading as `gh api`, for GitLab's routes."""
        args = inv.args
        k = next((i for i, w in enumerate(args) if not w.dynamic and w.value == "api"), None)
        if k is None:
            return
        api = gh_api(args[k + 1:])
        if api.reads:
            return
        text = unquote(api.text)
        low = text.lower()
        if GH_API_GUARDED_RE.search(text):
            self.deny("`%s api` changes the host's branch protection — the boundary the default "
                      "branch rests on. Never an agent's change" % tool)
        elif any(re.search(r"/repository/branches/%s(?![\w.-])" % re.escape(d.lower()), low)
                 for d in self.ctx.defaults()) and api.method != "GET":
            self.deny(self.default_message("`%s api` would delete or move the remote default branch" % tool))
        elif GH_API_MERGE_RE.search(text):
            self.ask("`%s api` merges a merge request — merging is the developer's call; confirm" % tool)
        elif api.method != "GET" and api.endpoint is not None and api.endpoint.dynamic:
            self.unsure("`%s api` writes to an endpoint computed at run time — confirm" % tool)

    def commit_elsewhere(self, body):
        """A `createCommitOnBranch` mutation (and no other guarded one) on a branch that is
        named and is not the default branch."""
        if [m for m in GH_GRAPHQL_MERGE_RE.findall(body)] != ["createCommitOnBranch"]:
            return False
        m = re.search(r"branchName\s*:\s*\\?\"([^\"\\$]+)\\?\"", body)
        return bool(m) and not self.ctx.is_default(m.group(1).replace("refs/heads/", ""))

    def ref_elsewhere(self, body):
        """A `createRef` mutation (and no other that moves a ref or a protection) whose ref is
        written in the query and is a branch other than the default one, or a tag — like its
        REST twin `gh api repos/o/r/git/refs -f ref=refs/heads/feat-x`. `deleteRef` and
        `updateRef` name their ref by an id the gate cannot read: they stay refused."""
        if GH_GRAPHQL_DENY_RE.findall(body) != ["createRef"]:
            return False
        names = re.findall(r"(?<![\w$])name\s*:\s*(\\?\"[^\"\\$]*\\?\"|[^\s,})]+)", body)
        if len(names) != 1:
            return False
        m = re.match(r"^\\?\"(refs/(heads|tags)/[^\"\\$\s*?\[]+)\\?\"$", names[0])
        if not m:
            return False
        ref = m.group(1)
        return ref.startswith("refs/tags/") or not self.ctx.is_default(ref[len("refs/heads/"):])

    def gh_floor(self, inv, state=None):
        args = inv.args
        o = read_options(args, GH_SPEC)
        vals = [w.value for w in o.positionals]
        # (`gh pr merge 1 -s --admin`: gh's own -s, -m, -r take no value there)
        merge = subcommand_at(vals, (("pr", "merge"),)) if o.unknown else vals[:2] == ["pr", "merge"]
        if not merge and [w.value for w in args if not w.dynamic and not w.value.startswith("-")][:2] == ["pr", "merge"]:
            merge = True
        if merge:
            o = read_options(args, GH_MERGE_SPEC)
            val = o.value("--admin")       # (`--admin=$X`: asked below, with the run-time words)
            admin = o.has("--admin") and (val is None or (not val.dynamic
                                                          and go_bool(val.value) is not False))
            if admin:
                self.deny(self.default_message("`gh pr merge --admin` merges past the host's "
                                               "branch protection (required reviews and checks)"))
            elif any(w.dynamic for w in args):
                self.ask("`gh pr merge` with arguments computed at run time (maybe `--admin`) — "
                         "merging is the developer's call; confirm")
            else:
                self.ask("`gh pr merge` merges the pull request into its base branch — merging is "
                         "the developer's call (the host's branch protection still applies); "
                         "confirm")
            return
        if vals[:2] in (["alias", "set"], ["alias", "import"]):
            # the expansion is a gh command (or, behind `!`, a shell command) run under a new name
            exp = o.positionals[3] if len(o.positionals) > 3 else None
            if vals[1] == "import" or exp is None or exp.dynamic or exp.value == "-":
                self.unsure("`gh alias` defines a command from text the gate can't read — confirm")
            else:
                inv.gh_alias = exp.value
            return
        if vals[:2] == ["repo", "delete"] or (vals[:2] == ["repo", "edit"] and any(
                not w.dynamic and w.value.startswith("--default-branch") for w in args)) or \
                (vals[:2] == ["repo", "sync"] and any(not w.dynamic and w.value == "--force" for w in args)):
            self.ask("`gh %s` deletes the repository, changes which branch is its default or "
                     "overwrites a branch from its parent — the developer's call; confirm"
                     % " ".join(vals[:2]))
            return
        if vals[:1] != ["api"]:
            return
        k = next(i for i, w in enumerate(args) if w is o.positionals[0])
        api = gh_api(args[k + 1:])
        if api.reads:
            return
        if not api.sure and api.endpoint is None and any(w.dynamic for w in args[k + 1:]):
            self.unsure("`gh api` with arguments computed at run time: the gate can't tell the "
                        "route or the method — write them out; confirm")
            return
        # as the host reads the route: percent-escapes decoded, `{branch}` filled in by gh with
        # the branch checked out, a trailing slash ignored
        text, method = unquote(api.text), api.method
        if "{branch}" in text:
            on = self.default_floor_branches(None, state, (state.cwd, None)) \
                if state is not None and state.cwd_known else None
            cands = [d for d in self.ctx.defaults() if on is None or d in on]
            text = text.replace("{branch}", cands[0] if cands else "{branch}")
        text = re.sub(r"/+(\s|$)", r"\1", text)
        low = text.lower()
        moved = None
        for d in self.ctx.defaults():
            if re.search(r"/git/refs/heads/%s(?![\w./-])|/branches/%s/rename(?![\w./-])"
                         % (re.escape(d.lower()), re.escape(d.lower())), low):
                moved = d
        ep = api.endpoint.value if api.endpoint is not None else ""
        graphql = re.sub(r"^https?://[^/]+/", "", ep).split("?", 1)[0].strip("/").lower() in ("graphql", "api/graphql")
        body = " ".join(w.value for w in api.fields)
        hidden = api.input or any(w.dynamic or w.value.partition("=")[2].startswith("@")
                                  for w in api.fields)
        if method == "GET":
            # read like a GET, but not provably one: an option gh does not have, a word built
            # at run time, a file sent as the body
            if GH_API_GUARDED_RE.search(text) or GH_API_MERGE_RE.search(text) or moved or \
                    (graphql and (hidden or "mutation" in body)):
                self.unsure("`gh api` on `%s` with options the gate can't read: it may be a write "
                            "— spell the method and fields out (`-X GET`); confirm"
                            % (api.endpoint.value.replace(DYN, "$…") if api.endpoint else "…"))
            return
        if GH_API_GUARDED_RE.search(text):
            self.deny("`gh api %s %s` changes the host's branch protection or rulesets — the "
                      "boundary the default branch rests on. Never an agent's change: the "
                      "developer does it in the host's settings"
                      % (method or "(a method computed at run time)", " ".join(vals[1:2])))
        elif graphql:
            if GH_GRAPHQL_DENY_RE.search(body) and not (self.ref_elsewhere(body) and not hidden):
                self.deny("`gh api graphql` with a mutation that moves a ref or changes the "
                          "host's branch protection or rulesets — never an agent's change: the "
                          "default branch moves only through a reviewed pull request")
            elif GH_GRAPHQL_MERGE_RE.search(body) and not self.commit_elsewhere(body):
                self.ask("`gh api graphql` merges a pull request or a branch — merging is the "
                         "developer's call; confirm")
            elif hidden:
                self.unsure("`gh api graphql` sends a query the gate can't read (a file or a "
                            "run-time value): it may merge or move the default branch — write "
                            "the query in the command; confirm")
        elif GH_API_MERGE_RE.search(text):
            self.ask("`gh api` merges a pull request or a branch — merging is the developer's "
                     "call; confirm")
        elif moved:
            self.deny(self.default_message("`gh api` would move the remote default "
                                           "branch `%s`" % moved))
        elif api.endpoint is not None and api.endpoint.dynamic and (
                not re.search(r"[A-Za-z]{3,}", ep.replace(DYN, "")) or GH_API_REFS_RE.search(ep)):
            self.unsure("`gh api %s` writes to a route computed at run time — it may delete or "
                        "move the default branch, or change its protection; write the route "
                        "itself — confirm" % (method or ""))
        elif (method == "DELETE" and GH_API_ROOT_RE.match(re.sub(r"^https?://[^/]+/", "", ep))) or \
                GH_API_REPO_RE.search(re.sub(r"^https?://[^/]+/", "", ep) + " " + body) and \
                not re.search(r"\bbranch=(?!%s\b)[\w./-]+" % "|".join(re.escape(d) for d in self.ctx.defaults()), body):
            self.ask("`gh api %s` commits to the default branch, changes which branch is the "
                     "default, syncs it from the parent or deletes the repository — the "
                     "developer's call; confirm" % (method or ""))


# ══ core/hooks/gate/scriptfile.py ════════════════════════════════════════════
# ── scripts written in the session ───────────────────────────────────────────
SCRIPT_MAX_BYTES = 256 * 1024
SESSION_WINDOW_S = 12 * 3600
DEPENDENCY_DIRS = {"node_modules", ".venv", "venv", ".tox", "vendor", "site-packages",
                   "__pypackages__", ".yarn", ".pnpm-store", "bower_components", ".git"}
SYSTEM_PREFIXES = ("/usr/", "/bin/", "/sbin/", "/opt/", "/nix/", "/Library/", "/System/",
                   "/Applications/", "/snap/")
BINARY_MAGIC = {b"\x7fELF", b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf", b"\xce\xfa\xed\xfe",
                b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe", b"\xbe\xba\xfe\xca"}
BATCH_RE = re.compile(r"\.(cmd|bat)\Z", re.I)
# A project's worktree scripts, as /cohorte-setup renders them. They start nothing themselves: they
# hand their commands to a library of the installed core, `require(lib).start('new-feature', …)`.
WORKTREE_SCRIPTS = {"new-feature.cjs", "remove-feature.cjs"}
HANDS_OVER_RE = re.compile(r"\bstart\b|\b(?:require|import)\s*\(\s*[^'\"\s]")
SHEBANG_RE = re.compile(r"^#!\s*(\S+)(?:[ \t]+(\S+))?")


def lang_of_interp(name):
    """The language a script interpreter reads: sh, py, js, pl — or None."""
    n = fold(os.path.basename(name))
    if n.endswith(".exe"):
        n = n[:-4]
    if n in SHELLS and n != "fish":
        return "sh"
    if re.match(r"^(python|pypy)[0-9.]*$", n):
        return "py"
    if n in ("node", "nodejs", "deno", "bun") or n in SCRIPT_INTERPS:
        return "js"
    if re.match(r"^perl[0-9.]*$", n) or n in ("ruby", "php"):
        return "pl"
    if re.match(r"^lua(jit|u)?[0-9.-]*$", n):
        return "lua"
    return {"rscript": "r", "osascript": "as", "pwsh": "ps", "powershell": "ps"}.get(n)


class ScriptFiles(object):
    def script_status(self, p):
        """Why `p` must be read ("untracked", "changed on this branch", …), "dependency" for an
        ignored file in a dependency folder, or None when it is reviewed code (or the install)."""
        if self.ctx.in_core(p) or self.ctx.is_protected(p):
            return None                         # agents can't write these (self-protection)
        d = os.path.dirname(p)
        top = git_top_and_common(d)[0]
        if top is None:
            if p.startswith(SYSTEM_PREFIXES) or os.name == "nt" and "\\program files" in p.lower():
                return None
            try:
                recent = time.time() - os.path.getmtime(p) < SESSION_WINDOW_S
            except OSError:
                return None
            return "outside any checkout, modified in the last 12 hours" if recent else None
        rel = os.path.relpath(p, top)
        r = run_git(["ls-files", "--error-unmatch", "--", rel], top)
        if r is None:
            return "git can't tell whether it is reviewed code"
        if r[0] != 0:
            ig = run_git(["check-ignore", "-q", "--", rel], top)
            if ig is not None and ig[0] == 0:
                parts = set(rel.replace("\\", "/").split("/")[:-1])
                return "dependency" if parts & DEPENDENCY_DIRS else "ignored by git"
            return "untracked"
        base = self.review_base(top)
        if base is None:
            return "no default branch to compare it with"
        rr = run_git(["diff", "--quiet", base, "--", rel], top)
        if rr is not None and rr[0] == 0:
            return None
        return "changed on this branch"

    def review_base(self, top):
        """The merge-base of HEAD and the default branch (its remote copy first), cached."""
        cache = self.__dict__.setdefault("_review_bases", {})
        if top in cache:
            return cache[top]
        base = None
        for d in self.ctx.defaults():
            if any(c in d for c in "*?["):
                continue
            for ref in ("refs/remotes/origin/" + d, "refs/heads/" + d):
                r = run_git(["merge-base", "HEAD", ref], top)
                if r and r[0] == 0 and r[1].strip():
                    base = r[1].strip()
                    break
            if base:
                break
        cache[top] = base
        return base

    def judge_script(self, word, state, depth, lang, how):
        """Read the script `word` names, if it may be the agent's own, and judge its content."""
        if word.dynamic:
            t = self.known_text(word, state)
            if t is None:
                return
            word = static_word(t)
        if not word.value:
            return
        if self.ps_open and lang is None and "." not in os.path.basename(word.value):
            # (Windows runs `.\build` from `build.ps1`, `build.cmd` or `build.bat`)
            for ext in (".ps1", ".cmd", ".bat"):
                full = static_word(word.value + ext)
                if self.was_written(full, state) or os.path.isfile(self.path_key(full, state)):
                    self.judge_script(full, state, depth, "ps" if ext == ".ps1" else None, how)
        if self.was_written(word, state):
            # written, copied or downloaded by this same call: what is on disk now is not
            # what will run
            text = state.chain.contents.get(self.written_key(word, state))
            more = state.chain.appended.get(self.written_key(word, state))
            if text is None and more is not None:
                # known text added to the end of a file on disk (`echo … >> x.mjs; node x.mjs`):
                # the added text is judged like text the call wrote, the file like any file
                known = lang or self.disk_lang(word, state)
                if known is not None:
                    self.judge_text(more, known, word, state, depth, how)
                    self.judge_file(word, state, depth, lang, how)
                    return
            if text is None:
                self.opaque("%s runs a file written earlier in this same command" % how, word.value)
                return
            # …with text the gate read to the letter: judged on it
            if lang is None:
                m = SHEBANG_RE.match(text.split("\n", 1)[0])
                lang = "sh"
                if m:
                    lang = lang_of_interp(m.group(2) if os.path.basename(m.group(1)) == "env" and m.group(2)
                                          else m.group(1))
                    if lang is None:
                        self.opaque("%s runs a file written earlier in this same command, for an "
                                    "interpreter the gate does not read" % how, word.value)
                        return
            self.judge_text(text, lang, word, state, depth, how)
            return
        self.judge_file(word, state, depth, lang, how)

    def disk_lang(self, word, state):
        """The language of the script `word` run by its path, from the `#!` line of the file on
        disk (no file, no `#!`: the shell runs it). None for an interpreter the gate does not
        read, or a file it cannot open."""
        if not os.path.isabs(expand_home(word.value)) and not state.cwd_known:
            return None
        p = self.path_key(word, state)
        if not os.path.lexists(p):
            return "sh"
        try:
            with open(p, "rb") as fh:
                head = fh.read(512)
        except OSError:
            return None
        if head[:4] in BINARY_MAGIC or head[:2] == b"MZ":
            return None
        m = SHEBANG_RE.match(head.decode("utf-8", "replace").split("\n", 1)[0])
        if not m:
            return "sh"
        return lang_of_interp(m.group(2) if os.path.basename(m.group(1)) == "env" and m.group(2) else m.group(1))

    def judge_text(self, text, lang, word, state, depth, how):
        """Text the call itself wrote into the script `word`, known to the letter."""
        n = len(self.findings)
        if self.ps_open and BATCH_RE.search(word.value):
            self.analyze_batch(text, state.copy(), depth + 1)
        elif lang == "sh":
            self.analyze_text(text.split("\n", 1)[1] if text.startswith("#!") and "\n" in text
                              else ("" if text.startswith("#!") else text), state.copy(), depth + 1)
        elif lang == "ps":
            self.analyze_powershell(text, state.copy(), depth + 1)
        elif self.worktree_script(lang, text, word.value):
            self.script_code_check(lang, text, state, depth, True)
        else:
            self.code_check(lang, text, state, depth)
        for i in range(n, len(self.findings)):
            lv, msg = self.findings[i]
            self.findings[i] = (lv, "%s runs `%s`, written earlier in this command, whose content "
                                "is checked like a command: %s" % (how, word.value, msg))

    def judge_file(self, word, state, depth, lang, how):
        """The script `word` as it is on disk."""
        if not os.path.isabs(expand_home(word.value)) and not state.cwd_known:
            return
        p = os.path.realpath(self.path_key(word, state))
        if not os.path.isfile(p):
            return
        seen = self.__dict__.setdefault("_scripts_seen", set())
        if p in seen:
            return
        seen.add(p)
        try:
            with open(p, "rb") as fh:
                head = fh.read(8192)
            size = os.path.getsize(p)
        except OSError:
            return
        if head[:4] in BINARY_MAGIC or head[:2] == b"MZ":
            return                              # a compiled program, not a script
        # (a NUL alone does not make a file a binary: a shell skips it and runs the lines)
        if lang is None:
            m = SHEBANG_RE.match(head.decode("utf-8", "replace").split("\n", 1)[0])
            if m:
                interp = m.group(2) if os.path.basename(m.group(1)) == "env" and m.group(2) else m.group(1)
                lang = lang_of_interp(interp)
                if lang is None:
                    return                      # an interpreter the gate does not read
            else:
                lang = "sh"                     # no #!: the shell runs it
        worktree = lang == "js" and os.path.basename(p) in WORKTREE_SCRIPTS
        if worktree:
            self.core_elsewhere(state, how)
        why = self.script_status(p)
        if why is None or why == "dependency" or (why == "ignored by git" and lang != "sh" and not worktree):
            return
        label = word.value
        if size > SCRIPT_MAX_BYTES:
            self.ask("%s runs `%s` (%s), too large for the gate to read (%d KB) — confirm"
                     % (how, label, why, size // 1024))
            return
        try:
            # (a `.ps1` written by Windows PowerShell's `>` is UTF-16)
            wide = self.ps_open and head[:2] in (b"\xff\xfe", b"\xfe\xff")
            with open(p, "rb") as fh:
                raw = fh.read()
        except OSError:
            return
        text = raw.decode("utf-16" if wide else "utf-8", "replace").replace("\r\n", "\n").replace("\r", "\n")
        if self.ps_open or lang == "ps":
            text = text.lstrip("\ufeff")
        n = len(self.findings)
        if self.ps_open and BATCH_RE.search(word.value):
            self.analyze_batch(text, state.copy(), depth + 1)
        elif lang == "sh":
            if text.startswith("#!"):
                text = text.split("\n", 1)[1] if "\n" in text else ""
            self.analyze_text(text, state.copy(), depth + 1)
        elif lang == "ps":
            self.analyze_powershell(text, state.copy(), depth + 1)
            if not wide and not raw.isascii() and not raw.startswith(b"\xef\xbb\xbf"):
                # (without a mark, Windows PowerShell 5.1 reads the code page of Windows: a `–` holds a quote there)
                self.analyze_powershell(raw.decode("cp1252", "replace"), state.copy(), depth + 1)
        else:
            self.script_code_check(lang, text, state, depth, self.worktree_script(lang, text, p))
        for i in range(n, len(self.findings)):
            lv, msg = self.findings[i]
            self.findings[i] = (lv, "%s runs `%s` (%s), whose content is checked like a command: %s"
                                % (how, label, why, msg))

    @staticmethod
    def worktree_script(lang, code, file):
        """Does this file hand commands to cohorte's isolation library?"""
        return lang == "js" and ("isolation.cjs" in code or bool(
            os.path.basename(file) in WORKTREE_SCRIPTS and HANDS_OVER_RE.search(code)))

    def core_elsewhere(self, state, how):
        """`CLAUDE_CONFIG_DIR=/tmp/x node scripts/new-feature.cjs`, reviewed or not: the library is
        looked for there, and it is this machine's own install or any code at all."""
        given = dict(state.exported, **state.front)
        for name, sub in (("CLAUDE_CONFIG_DIR", ""), ("HOME", ".claude"), ("USERPROFILE", ".claude")):
            if name in given and (given[name] is None or not all(
                    self.ctx.in_core(os.path.join(expand_home(v), sub, "cohorte", "pipeline")) for v in given[name])):
                self.opaque("%s loads cohorte's library from the folder `%s` names" % (how, name), name)
                return

    def script_code_check(self, lang, code, state, depth, worktree=False):
        """A Python/JS/Perl/Ruby file: the checks of inline code, minus the blanket "ask" for code
        that starts processes — a file that does is asked about only when it names git, gh,
        cohorte or a command a gate rule names. `worktree`: a script that hands its commands to
        cohorte's library is one, and is asked about whatever it names — refused in a background run."""
        if worktree:
            (self.deny if os.environ.get("COHORTE_DETACHED") == "1" else self.ask)(
                "this worktree script is not on the default branch yet: confirm, or merge it")
            code = re.sub(r"(?m)^\s*//.*$", "", code)        # (an apostrophe in a comment opens no string)
        if self.unwire_text(code):
            return
        if self.names_protected(code, state):
            self.ask("the code references a file the Cohorte gate depends on (gate config, settings "
                     "or preflight stamp) — confirm it only reads it")
        elif self.ctx.mentions_core(code):
            self.ask("the code references the machine-wide cohorte install, which agents never "
                     "write — confirm it only reads it")
        spawns = worktree or bool(SPAWN_RE[lang].search(code))
        if not spawns:
            return                      # (a file's strings are data: tests, messages, fixtures)
        if self.raw_deny(code):
            return
        self.literal_commands(code, state, depth, True)
        if worktree:
            return
        names = {"git", "gh", "glab", "cohorte"}
        for pats in (self.ctx.deny_pats, self.ctx.ask_pats, self.ctx.branch_pats):
            for p in pats:
                names.update(s.name for s in p.segs if s.name)
        # (`node:child_process` is an import specifier, not the command `node`)
        hit = sorted(n for n in names if re.search(r"(?<![\w.-])%s(?![\w.:-])" % re.escape(n), code))
        if hit:
            self.ask("the code starts processes and names `%s`, whose arguments the gate can't "
                     "follow — confirm" % "`, `".join(hit[:3]))


# ══ core/hooks/gate/shipgate.py ══════════════════════════════════════════════
# ── the ship gate ────────────────────────────────────────────────────────────
SHIP_FREE_STATUSES = {"draft", "merged", "abandoned"}
GH_CREATE_WITH_ARG = {"-B", "--base", "-H", "--head", "-t", "--title", "-b", "--body", "-F",
                      "--body-file", "-R", "--repo", "-a", "--assignee", "-l", "--label", "-m",
                      "--milestone", "-p", "--project", "-r", "--reviewer", "-T", "--template"}


def commit_tree_digest(rev, cwd):
    """The tree of commit `rev` with `.claude` and `specs` left out — what ship-check.cjs (and
    preflight.cjs) digest from the working tree, so a commit of exactly that content matches."""
    tmp = tempfile.mkdtemp(prefix="cohorte-ship-")
    try:
        env = git_env({"GIT_INDEX_FILE": os.path.join(tmp, "index")})
        r = run_git(["read-tree", rev], cwd, env=env)
        if not r or r[0] != 0:
            return None
        run_git(["rm", "--cached", "-f", "-r", "-q", "--ignore-unmatch", "--", ".claude", "specs"],
                cwd, env=env)
        w = run_git(["write-tree"], cwd, env=env)
        return w[1].strip() if w and w[0] == 0 and w[1].strip() else None
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def spec_status(path):
    """The `status:` of a spec's front-matter ("" when it has none), None when unreadable."""
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            lines = fh.read(16384).replace("\r", "").split("\n")
    except OSError:
        return None
    if not lines or lines[0] != "---":
        return ""
    for ln in lines[1:]:
        if ln == "---":
            break
        m = re.match(r"^status:\s*['\"]?([A-Za-z-]+)", ln)
        if m:
            return m.group(1)
    return ""


# `git commit -h` (git 2.54): which options take a value decides which words are pathspecs.
COMMIT_SPEC = OptSpec(
    "q|quiet v|verbose F|file= author= date= m|message= c|reedit-message= C|reuse-message= fixup= "
    "squash= reset-author trailer= s|signoff t|template= e|edit cleanup= status S?|gpg-sign? a|all "
    "i|include interactive p|patch U|unified= inter-hunk-context= o|only n|no-verify verify dry-run "
    "short branch ahead-behind porcelain long z|null amend no-post-rewrite u?|untracked-files? "
    "pathspec-from-file= pathspec-file-nul allow-empty allow-empty-message")
MARKER_RE = re.compile(r"^(<{7}|>{7})( |$)")


def marker_lines(cwd, args):
    """{file: [line numbers]} of what `git diff --check` calls leftover conflict markers."""
    out = {}
    r = run_git(["-c", "core.quotepath=off"] + args, cwd)
    for line in ((r[1] if r else "") or "").splitlines():
        if not line.endswith(": leftover conflict marker"):
            continue
        f, _, n = line[:-len(": leftover conflict marker")].rpartition(":")
        if f and n.strip().isdigit():
            out.setdefault(f, []).append(int(n))
    return out


def conflict_markers(cwd, staged=True, tree=False, paths=None):
    """COH-53: the files a commit would record with leftover conflict markers. git's check
    flags every line made of seven `<`, `=`, `>` or `|`: a line of seven `=` is also how a
    Markdown or reST title is underlined, so a file counts only when both an opening
    `<<<<<<<` and a closing `>>>>>>>` are among its flagged lines.
    `staged`: what the index holds; `tree`: also what the work tree holds (`-a`, or a `git
    add` earlier in the same call); `paths`: the commit names its files (`git commit -- f`),
    recorded as they are in the work tree."""
    checks = []
    if paths:
        checks.append((False, ["diff", "--check", "HEAD", "--"] + list(paths)))
    else:
        if staged:
            checks.append((True, ["diff", "--cached", "--check"]))
        if tree:
            checks.append((False, ["diff", "--check"]))
    top = None
    found = []
    for from_index, args in checks:
        for f, nums in marker_lines(cwd, args).items():
            if f in found:
                continue
            lines = None
            if from_index:
                r = run_git(["cat-file", "-p", ":" + f], cwd)
                if r and r[0] == 0:
                    lines = r[1].split("\n")
            else:
                if top is None:
                    top = git_top_and_common(cwd)[0] or cwd
                try:
                    with open(os.path.join(top, f), "r", encoding="utf-8", errors="replace") as fh:
                        lines = fh.read().split("\n")
                except OSError:
                    lines = None
            if lines is None:
                # the content can't be read back (a name git quotes): two flagged lines or
                # more are taken for a conflict
                if len(nums) >= 2:
                    found.append(f)
                continue
            kinds = set()
            for n in nums:
                m = MARKER_RE.match(lines[n - 1].rstrip("\r")) if 0 < n <= len(lines) else None
                if m:
                    kinds.add(m.group(1)[0])
            if kinds == {"<", ">"}:
                found.append(f)
    return found


class ShipGate(object):
    def ship_gate(self, inv, state, seg_unknown):
        if inv.git is not None and inv.git.sub in ("add", "stage") and not seg_unknown:
            # what a later `git commit` of this call records is then the work tree, not the
            # index as it is now
            state.chain.staging = True
        if inv.git is not None and inv.git.sub == "commit" and state.cwd_known and not seg_unknown \
                and not inv.git.relocated:
            o = read_options(inv.git.args, COMMIT_SPEC)
            paths = [w for w in o.positionals]
            named = bool(paths) and not o.has("--include") and not o.dynamic \
                and not any(w.dynamic for w in paths) and not o.values.get("--pathspec-from-file")
            if named:
                bad = conflict_markers(state.cwd, paths=[w.value for w in paths])
            else:
                bad = conflict_markers(state.cwd, tree=bool(
                    o.has("--all") or o.dynamic or paths or state.chain.staging))
            if bad:
                self.deny("`git commit` would record leftover conflict markers in %s — resolve them "
                          "(keep both sides' intent; regenerate generated files) before committing"
                          % ", ".join(bad[:8]))
                return
        if self.ctx.cfg.get("ship_check") is False:
            return
        if inv.name == "gh":
            vals = [w.value for w in inv.args if not is_flag_word(w)]
            if vals[:2] != ["pr", "create"] or not state.cwd_known or seg_unknown:
                return
            head = None
            a = inv.args
            for k, w in enumerate(a):
                if not w.dynamic and w.value in ("-H", "--head") and k + 1 < len(a):
                    head = a[k + 1]
                elif not w.dynamic and w.value.startswith("--head="):
                    head = w.value.split("=", 1)[1]
            if head is not None and not isinstance(head, str):
                if head.dynamic:
                    return
                head = head.value
            if head is not None:
                head = head.split(":", 1)[-1]
            else:
                head = self.branch_at(state)
            if head:
                self.ship_branch(head, state, "`gh pr create`")
            return
        if inv.git is None or inv.git.sub != "push" or inv.push is None:
            return
        if seg_unknown or not state.cwd_known or inv.git.relocated:
            return
        pi = inv.push
        if pi.flags & {"-n", "--dry-run", "--delete", "-d", "--tags"} or pi.delete_like:
            return
        refs = pi.positionals if pi.repo is not None else pi.positionals[1:]
        srcs = []
        skip = False
        for r in refs:
            if skip:
                skip = False
                continue
            if r.dynamic:
                if BRANCH_SUBST_RE.match(r.raw):
                    srcs.append(self.branch_at(state))
                continue
            v = r.value.lstrip("+")
            if v == "tag":
                skip = True
                continue
            src = v.split(":", 1)[0]
            if not src:
                continue
            if src in ("HEAD", "@"):
                srcs.append(self.branch_at(state))
            elif src.startswith("refs/heads/"):
                srcs.append(src[len("refs/heads/"):])
            elif not src.startswith("refs/"):
                srcs.append(src)
        if not refs and not pi.all and not pi.mirror:
            srcs.append(self.branch_at(state))
        for b in dict.fromkeys(s for s in srcs if s):
            self.ship_branch(b, state, "`git push`")

    def ship_branch(self, branch, state, via):
        sid = branch.rsplit("/", 1)[-1]
        if not re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]*$", sid) or self.ctx.is_default(branch):
            return
        tops = self.__dict__.setdefault("_ship_tops", {})     # (one lookup per directory, not per branch)
        if state.cwd not in tops:
            tops[state.cwd] = git_top_and_common(state.cwd)[0]
        top = tops[state.cwd]
        roots = [r for r in [top] + list(self.ctx.roots) if r]
        spec = None
        for r in dict.fromkeys(roots):
            p = os.path.join(r, "specs", sid + ".md")
            if os.path.isfile(p):
                spec = p
                break
        if spec is None:
            return
        status = spec_status(spec)
        if status in SHIP_FREE_STATUSES:
            return
        cur = self.branch_at(state)
        rev = "refs/heads/" + branch
        rr = run_git(["rev-parse", "--verify", "-q", rev], state.cwd)
        if rr is None or rr[0] != 0:
            if branch != cur:
                return                          # no such local branch: git will refuse it
            rev = "HEAD"
        why = None
        stamps = []
        for r in dict.fromkeys(roots):
            p = os.path.join(r, ".claude", "ship.ok")
            try:
                with open(p, "r", encoding="utf-8", errors="replace") as fh:
                    stamps.append(fh.read(4096).split())
            except OSError:
                continue
        mine = [f for f in stamps if len(f) >= 4 and f[1] == sid and f[2] == branch]
        if not mine:
            why = "no ship-check stamp for it (.claude/ship.ok)"
        else:
            digest = commit_tree_digest(rev, state.cwd)
            if digest is None:
                why = "the gate could not compute the content digest of `%s`" % branch
            elif not any(f[3] == digest for f in mine):
                why = ("the code to push is not the code ship-check passed (changed since, or not "
                       "everything is committed)")
        if why:
            self.ask("%s of `%s` (spec `%s`, status `%s`): ship-check has not passed — %s. Run "
                     "node <core>/pipeline/scripts/ship-check.cjs %s first (/cohorte-ship does), or "
                     "confirm a work-in-progress push" % (via, branch, sid, status or "none", why, sid))


# ══ core/hooks/gate/pslazy.py ════════════════════════════════════════════════
PS_SOURCE, PS_LINE = None, 0


def load_powershell():
    """To call before anything of these modules is used. An exception here is a call that cannot be
    judged: refused (main.py `hook`)."""
    global PS_SOURCE
    if PS_SOURCE is not None:
        # (the empty lines: a traceback names the line of this file)
        exec(compile("\n" * PS_LINE + PS_SOURCE, load_powershell.__code__.co_filename, "exec"), globals())
        PS_SOURCE = None


# The PowerShell reader, as text: `load_powershell` compiles it when a call needs it.
PS_LINE = 9499
PS_SOURCE = r'''


# ══ core/hooks/gate/psparse.py ═══════════════════════════════════════════════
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


# ══ core/hooks/gate/pstables.py ══════════════════════════════════════════════
PS_COMMON = """ErrorAction/ea WarningAction/wa InformationAction/infa ProgressAction/proga ErrorVariable/ev
WarningVariable/wv InformationVariable/iv OutVariable/ov OutBuffer/ob PipelineVariable/pv""".split()
PS_COMMON_SWITCHES = "Verbose/vb Debug/db WhatIf/wi Confirm/cf UseTransaction/usetx".split()

_LP = "LiteralPath/PSPath/LP"
_SEL = "Filter,Include,Exclude,Credential"
_WEB = ("Uri | Method,CustomMethod/CM,Body,Headers,OutFile,InFile,ContentType,TimeoutSec/ConnectionTimeoutSeconds,"
        "OperationTimeoutSeconds,HttpVersion,WebSession,SessionVariable/SV,Authentication,Credential,"
        "CertificateThumbprint,Certificate,SslProtocol,Token,UserAgent,MaximumRedirection,MaximumRetryCount,"
        "RetryIntervalSec,UnixSocket,Proxy,ProxyCredential,Form,TransferEncoding,MaximumFollowRelLink/ML,"
        "ResponseHeadersVariable/RHV,StatusCodeVariable | UseBasicParsing,PassThru,Resume,SkipHttpErrorCheck,"
        "SkipCertificateCheck,SkipHeaderValidation,DisableKeepAlive,UseDefaultCredentials,NoProxy,"
        "ProxyUseDefaultCredentials,AllowInsecureRedirect,AllowUnencryptedAuthentication,"
        "PreserveAuthorizationOnRedirect,PreserveHttpMethodOnRedirect,FollowRelLink/FL")

PS_PARAMS = {k.lower(): v for k, v in {
    "Set-Content": "Path,Value | %s,%s,Encoding,Stream | PassThru,Force,NoNewline,AsByteStream" % (_LP, _SEL),
    "Add-Content": "Path,Value | %s,%s,Encoding,Stream | PassThru,Force,NoNewline,AsByteStream" % (_LP, _SEL),
    "Clear-Content": "Path | %s,%s,Stream | Force" % (_LP, _SEL),
    "Get-Content": "Path | %s,%s,ReadCount,TotalCount/First/Head,Tail/Last,Delimiter,Encoding,Stream | "
                   "Force,Wait,Raw,AsByteStream" % (_LP, _SEL),
    "Get-ChildItem": "Path,Filter | %s,Include,Exclude,Depth,Attributes,Credential,CodeSigningCert | Recurse/s/r,Force,"
                     "Name,FollowSymlink,Directory/ad,File/af,Hidden/ah/h,ReadOnly/ar,System/as" % _LP,
    "Get-Item": "Path | %s,%s,Stream | Force" % (_LP, _SEL),
    "Out-File": "FilePath/Path,Encoding | %s,Width,InputObject | Append,Force,NoClobber/NoOverwrite,NoNewline" % _LP,
    "Tee-Object": "FilePath/Path | %s,InputObject,Variable,Encoding | Append" % _LP,
    "New-Item": "Path | Name,ItemType/Type,Value/Target,Credential,Options | Force",
    "mkdir": "Path | Name,ItemType/Type,Value/Target,Credential | Force",
    "Copy-Item": "Path,Destination | %s,%s,FromSession,ToSession | Container,Force,Recurse,PassThru" % (_LP, _SEL),
    "Move-Item": "Path,Destination | %s,%s | Force,PassThru" % (_LP, _SEL),
    "Rename-Item": "Path,NewName | %s,Credential | Force,PassThru" % _LP,
    "Remove-Item": "Path | %s,%s,Stream | Recurse,Force" % (_LP, _SEL),
    "Clear-Item": "Path | %s,%s | Force" % (_LP, _SEL),
    "Set-Item": "Path,Value | %s,%s,Options,Type | Force,PassThru" % (_LP, _SEL),
    "Set-ItemProperty": "Path,Name/PSProperty,Value | %s,%s,InputObject,Type | PassThru,Force" % (_LP, _SEL),
    "New-ItemProperty": "Path,Name/PSProperty | %s,%s,PropertyType/Type,Value | Force" % (_LP, _SEL),
    "Remove-ItemProperty": "Path,Name/PSProperty | %s,%s | Force" % (_LP, _SEL),
    "Clear-ItemProperty": "Path,Name | %s,%s | Force,PassThru" % (_LP, _SEL),
    "Copy-ItemProperty": "Path,Destination,Name/PSProperty | %s,%s | Force,PassThru" % (_LP, _SEL),
    "Move-ItemProperty": "Path,Destination,Name/PSProperty | %s,%s | Force,PassThru" % (_LP, _SEL),
    "Rename-ItemProperty": "Path,Name/PSProperty,NewName | %s,%s | Force,PassThru" % (_LP, _SEL),
    "Set-Acl": "Path,AclObject | %s,InputObject,CentralAccessPolicy,Filter,Include,Exclude | ClearCentralAccessPolicy,"
               "Passthru" % _LP,
    "Unblock-File": "Path | %s |" % _LP,
    "Set-Location": "Path | %s,StackName | PassThru" % _LP,
    "Push-Location": "Path | %s,StackName | PassThru" % _LP,
    "Pop-Location": " | StackName | PassThru",
    "Expand-Archive": "Path,DestinationPath | LiteralPath/PSPath | Force,PassThru",
    "Compress-Archive": "Path,DestinationPath | LiteralPath/PSPath,CompressionLevel | Update,Force,PassThru",
    "Export-Csv": "Path,Delimiter | %s,InputObject,Encoding,QuoteFields/QF,UseQuotes/UQ | Force,NoClobber/NoOverwrite,"
                  "Append,UseCulture,IncludeTypeInformation/ITI,NoTypeInformation/NTI,NoHeader" % _LP,
    "Export-Clixml": "Path | %s,InputObject,Depth,Encoding | Force,NoClobber/NoOverwrite" % _LP,
    "Export-Alias": "Path,Name | %s,As,Description,Scope | PassThru,Append,Force,NoClobber/NoOverwrite" % _LP,
    "Export-FormatData": " | Path/FilePath,%s,InputObject | Force,NoClobber,IncludeScriptBlock" % _LP,
    "Start-Transcript": "Path | %s,OutputDirectory | Append,Force,NoClobber/NoOverwrite,IncludeInvocationHeader,"
                        "UseMinimalHeader" % _LP,
    "Invoke-WebRequest": _WEB,
    "Invoke-RestMethod": _WEB,
    "Invoke-Expression": "Command | |",
    "Invoke-Command": "ScriptBlock,X1 | ComputerName/Cn,Session,Credential,FilePath/PSPath,ArgumentList/Args,"
                      "InputObject,HostName,VMName,VMId,ContainerId,JobName,ThrottleLimit,ConnectionUri,Port,"
                      "ConfigurationName,UserName,KeyFilePath | NoNewScope,AsJob,HideComputerName,UseSSL,"
                      "InDisconnectedSession,RunAsAdministrator",
    "Start-Job": "ScriptBlock,InitializationScript | FilePath,%s,ArgumentList/Args,Name,Credential,InputObject,"
                 "WorkingDirectory,PSVersion,DefinitionName | RunAs32" % _LP,
    "Start-ThreadJob": "ScriptBlock | FilePath,ArgumentList,Name,InitializationScript,InputObject,ThrottleLimit,"
                       "StreamingHost |",
    "Start-Process": "FilePath/PSPath/Path,ArgumentList/Args | Credential/RunAs,WorkingDirectory,"
                     "RedirectStandardError/RSE,RedirectStandardInput/RSI,RedirectStandardOutput/RSO,Verb,WindowStyle,"
                     "Environment | LoadUserProfile/Lup,NoNewWindow/nnw,PassThru,Wait,UseNewEnvironment",
    "Import-Module": "Name | FullyQualifiedName,Assembly,ModuleInfo,Prefix,Function,Cmdlet,Variable,Alias,"
                     "MinimumVersion/Version,MaximumVersion,RequiredVersion,ArgumentList/Args,Scope,PSSession,CimSession | "
                     "Global,PassThru,AsCustomObject,DisableNameChecking,NoClobber,Force,SkipEditionCheck,UseWindowsPowerShell",
    "New-Module": "Name,ScriptBlock | Function,Cmdlet,ArgumentList/Args | ReturnResult,AsCustomObject",
    "Set-Alias": "Name,Value | Description,Option,Scope | PassThru,Force",
    "New-Alias": "Name,Value | Description,Option,Scope | PassThru,Force",
    "Set-Variable": "Name,Value | Include,Exclude,Description,Option,Visibility,Scope | Force,PassThru,Append",
    "New-Variable": "Name,Value | Description,Option,Visibility,Scope | Force,PassThru",
    "New-PSDrive": "Name,PSProvider,Root | Description,Scope,Credential | Persist",
    "New-Object": "TypeName,ArgumentList/Args | Property,ComObject | Strict",
    "Join-Path": "Path/PSPath,ChildPath,AdditionalChildPath | Credential,Extension | Resolve",
    "Split-Path": "Path | %s,Credential | Qualifier,NoQualifier,Parent,Leaf,LeafBase,Extension,Resolve,IsAbsolute" % _LP,
    "Resolve-Path": "Path | %s,RelativeBasePath,Credential | Relative,Force" % _LP,
    "Convert-Path": "Path | %s | Force" % _LP,
    "Test-Path": "Path | %s,%s,PathType/Type,OlderThan,NewerThan | IsValid" % (_LP, _SEL),
    "Select-String": "Pattern,Path | %s,InputObject,Culture,Include,Exclude,Encoding,Context | Raw,SimpleMatch,"
                     "CaseSensitive,Quiet,List,NoEmphasis,NotMatch,AllMatches" % _LP,
    "Select-Object": "Property | InputObject,ExcludeProperty,ExpandProperty,Last,First,Skip,SkipLast,Index,SkipIndex | "
                     "Unique,CaseInsensitive,Wait",
    "Sort-Object": "Property | InputObject,Culture,Top,Bottom | Stable,Descending,Unique,CaseSensitive",
    "ForEach-Object": "Process | InputObject,Begin,End,RemainingScripts,MemberName,ArgumentList/Args,Parallel,"
                      "ThrottleLimit,TimeoutSeconds | AsJob,UseNewRunspace",
    "Get-Command": "Name | Verb,Noun,Module/PSSnapin,FullyQualifiedModule,CommandType/Type,TotalCount,ArgumentList/Args,"
                   "ParameterName,ParameterType | Syntax,ShowCommandInfo,All,ListImported,UseFuzzyMatching,"
                   "UseAbbreviationExpansion",
    "Get-Variable": "Name | Include,Exclude,Scope | ValueOnly",
    "Get-FileHash": "Path | %s,Algorithm,InputStream |" % _LP,
    "Write-Output": "InputObject | | NoEnumerate",
    "Write-Host": "Object/Msg/Message | Separator,ForegroundColor,BackgroundColor | NoNewline",
    "Out-Null": " | InputObject |",
    "Add-Type": "TypeDefinition | %s,Path,AssemblyName/AN,MemberDefinition,Name,Namespace,UsingNamespace,Language,"
                "ReferencedAssemblies/RA,OutputAssembly/OA,OutputType/OT,CompilerOptions | PassThru,IgnoreWarnings" % _LP,
    "Invoke-Item": "Path | %s,%s |" % (_LP, _SEL),
    "Get-Location": " | PSProvider,PSDrive,StackName | Stack",
    "Trace-Command": "Name,Expression/Command,Option | InputObject,ArgumentList/Args,ListenerOption,FilePath/PSPath/Path | "
                     "Force,Debugger,PSHost",
    "Set-TraceSource": "Name,Option | ListenerOption,FilePath/PSPath/Path,RemoveListener,RemoveFileListener | Force,"
                       "Debugger,PSHost,PassThru",
    "Send-MailMessage": "To,Subject,Body,SmtpServer | From,Attachments/PSPath,Cc,Bcc,Credential,Encoding,Port,Priority,"
                        "ReplyTo | BodyAsHtml/BAH,UseSsl",
}.items()}

PS_ALIASES = dict(p.split("=") for p in """?=where-object %=foreach-object ac=add-content asnp=add-pssnapin
cat=get-content cd=set-location chdir=set-location clc=clear-content clear=clear-host clhy=clear-history cli=clear-item
clp=clear-itemproperty cls=clear-host clv=clear-variable cnsn=connect-pssession compare=compare-object copy=copy-item
cp=copy-item cpi=copy-item cpp=copy-itemproperty curl=invoke-webrequest cvpa=convert-path dbp=disable-psbreakpoint
del=remove-item diff=compare-object dir=get-childitem dnsn=disconnect-pssession ebp=enable-psbreakpoint
echo=write-output epal=export-alias epcsv=export-csv epsn=export-pssession erase=remove-item etsn=enter-pssession
exsn=exit-pssession fc=format-custom fhx=format-hex fl=format-list foreach=foreach-object ft=format-table
fw=format-wide gal=get-alias gbp=get-psbreakpoint gc=get-content gcb=get-clipboard gci=get-childitem gcm=get-command
gcs=get-pscallstack gdr=get-psdrive gerr=get-error ghy=get-history gi=get-item gin=get-computerinfo gjb=get-job
gl=get-location gm=get-member gmo=get-module gp=get-itemproperty gps=get-process gpv=get-itempropertyvalue
group=group-object gsn=get-pssession gsv=get-service gtz=get-timezone gu=get-unique gv=get-variable
gwmi=get-wmiobject h=get-history history=get-history icm=invoke-command iex=invoke-expression ihy=invoke-history
ii=invoke-item ipal=import-alias ipcsv=import-csv ipmo=import-module ipsn=import-pssession irm=invoke-restmethod
iwmi=invoke-wmimethod iwr=invoke-webrequest kill=stop-process lp=out-printer ls=get-childitem man=get-help help=get-help
md=mkdir mi=move-item mount=new-psdrive move=move-item mp=move-itemproperty mv=move-item nal=new-alias ndr=new-psdrive
ni=new-item nmo=new-module nsn=new-pssession nv=new-variable ogv=out-gridview oh=out-host popd=pop-location
ps=get-process pushd=push-location pwd=get-location r=invoke-history rbp=remove-psbreakpoint rcjb=receive-job
rcsn=receive-pssession rd=remove-item rdr=remove-psdrive ren=rename-item ri=remove-item rjb=remove-job rm=remove-item
rmdir=remove-item rmo=remove-module rni=rename-item rnp=rename-itemproperty rp=remove-itemproperty rsn=remove-pssession
rv=remove-variable rvpa=resolve-path rwmi=remove-wmiobject sajb=start-job sal=set-alias saps=start-process
sasv=start-service sbp=set-psbreakpoint sc=set-content scb=set-clipboard select=select-object set=set-variable
si=set-item sl=set-location sleep=start-sleep sls=select-string sort=sort-object sp=set-itemproperty spjb=stop-job
spps=stop-process spsv=stop-service start=start-process stz=set-timezone sv=set-variable swmi=set-wmiinstance
tee=tee-object trcm=trace-command type=get-content wget=invoke-webrequest where=where-object wjb=wait-job
write=write-output measure=measure-object""".split())
# Aliases only some PowerShells have (`rm` is Remove-Item on Windows, /bin/rm elsewhere): read as the cmdlet when
# the words are ones it takes, else as the program
PS_ALSO_PROGRAMS = set("""cat clear compare cp curl diff kill ls man mount mv ps rm rmdir sc sleep sort start tee wget
write mkdir""".split())
PS_WEB_ALIASES = {"curl", "wget"}

# Cmdlets that print, compute or show: no file, no program, no variable
PS_QUIET = set("""get-acl get-alias get-authenticodesignature get-callstack get-cimclass get-computerinfo get-culture
get-date get-diagnostics get-error get-event get-eventlog get-winevent get-executionpolicy get-filehash get-formatdata
get-help get-history get-host get-hotfix get-installedmodule get-installedpsresource get-itemproperty
get-itempropertyvalue get-job get-localuser get-localgroup get-member get-module get-netadapter get-netipaddress
get-nettcpconnection get-netudpendpoint get-package get-packageprovider get-packagesource get-process get-psbreakpoint
get-pscallstack get-psdrive get-psprovider get-psrepository get-psresourcerepository get-pssession get-random
get-runspace get-scheduledtask get-securerandom get-service get-timezone get-tracesource get-typedata get-uiculture
get-unique get-uptime get-verb get-volume get-disk get-partition get-dnsclientcache resolve-dnsname
compare-object convertfrom-clixml convertfrom-csv convertfrom-json convertfrom-markdown convertfrom-stringdata
convertto-clixml convertto-csv convertto-html convertto-json convertto-xml format-custom format-hex format-list
format-table format-wide group-object import-clixml import-csv import-powershelldatafile join-string measure-object
new-guid new-timespan new-temporaryfile out-default out-host out-string select-xml show-markdown start-sleep
stop-transcript test-connection test-json test-netconnection wait-job receive-job wait-process write-debug write-error
write-information write-progress write-verbose write-warning clear-host set-strictmode update-list
where-object sort-object select-object get-command get-location join-path split-path resolve-path convert-path
test-path out-null write-output write-host""".split())
# …of which these reach a machine they are given the name of; the others may, by these parameters
PS_REACH = {"resolve-dnsname", "test-connection", "test-netconnection"}
PS_HOST_PARAMS = "computername cn cimsession session targetname hostname server servername vmname connectionuri".split()
PS_LOCAL_RE = re.compile(r"(?i)(localhost|127\.0\.0\.1|::1|\.)\Z")
# Methods that read an address: `curl`
PS_WEB_METHODS = {x + y for x in ("downloadstring", "downloaddata", "openread", "getstring", "getbytearray", "getstream", "get")
                  for y in ("", "async", "taskasync")} - {"get"}
# Read as text files: `cat`
PS_READ_FILES = {"import-csv", "import-clixml", "format-hex", "import-powershelldatafile", "select-xml", "get-acl",
                 "get-authenticodesignature", "convertfrom-markdown", "show-markdown"}
# Cmdlets that write one file named by a parameter
PS_WRITE_ONE = {"export-csv": ("path",), "export-clixml": ("path",), "export-alias": ("path",),
                "export-formatdata": ("path",), "start-transcript": ("path", "outputdirectory"),
                "compress-archive": ("destinationpath",), "unblock-file": ("path",),
                "set-tracesource": ("filepath",)}
# Cmdlets the gate has no reading for, that run code, reach another machine or change how PowerShell reads commands
PS_CLOSED = {
    "add-pssnapin": "loads code", "invoke-history": "runs an earlier command",
    "invoke-cimmethod": "calls the system's management interface",
    "invoke-wmimethod": "calls the system's management interface", "set-wmiinstance": "calls the system's management "
    "interface", "enter-pssession": "opens another shell", "import-pssession": "imports commands",
    "import-alias": "gives commands other names", "update-typedata": "changes what values do",
    "update-formatdata": "changes what values do", "invoke-asworkflow": "runs code", "new-service": "installs a program",
    "set-service": "changes what a service runs", "register-scheduledtask": "runs a command later",
    "register-scheduledjob": "runs a command later", "new-scheduledtaskaction": "runs a command later",
    "set-scheduledtask": "runs a command later", "set-scheduledjob": "runs a command later", "invoke-dscresource":
    "runs code", "start-dscconfiguration": "runs code", "connect-pssession": "opens another shell",
    "receive-pssession": "runs in another shell", "restore-item": "writes files", "start-bitstransfer": "downloads files",
    "set-authenticodesignature": "writes a file", "export-pssession": "writes a module",
    "new-modulemanifest": "writes a file", "update-modulemanifest": "writes a file", "new-scriptfileinfo": "writes a file",
    "update-scriptfileinfo": "writes a file", "export-certificate": "writes a file", "export-pfxcertificate":
    "writes a file", "new-psscriptfileinfo": "writes a file", "update-psscriptfileinfo": "writes a file",
    "update-psmodulemanifest": "writes a file", "save-module": "writes files", "save-script": "writes files",
    "save-package": "writes files", "save-psresource": "writes files", "save-help": "writes files",
    "compress-psresource": "writes a file", "invoke-scriptanalyzer": "may rewrite the files it reads",
}

# .NET types whose static members only compute or read, and the members of the others that do
PS_PURE_TYPES = set("""string char int int16 int32 int64 long uint32 uint64 ulong uint ushort short byte sbyte bool boolean
double single float decimal bigint math mathf convert guid datetime datetimeoffset timespan version uri regex
bitconverter array object type enum nullable consolecolor stringcomparison text.encoding text.regularexpressions.regex
text.stringbuilder text.utf8encoding io.path globalization.cultureinfo numerics.biginteger random
collections.arraylist collections.hashtable collections.generic.list collections.generic.dictionary
collections.generic.hashset collections.generic.queue collections.generic.stack collections.queue collections.stack
collections.specialized.ordereddictionary diagnostics.stopwatch text.json.jsondocument text.json.jsonserializer
web.httputility net.webutility security.cryptography.sha256 security.cryptography.sha1 security.cryptography.md5
security.cryptography.sha512 security.cryptography.hashalgorithm security.cryptography.randomnumbergenerator
management.automation.semanticversion management.automation.psobject runtime.interopservices.runtimeinformation
runtime.interopservices.osplatform net.ipaddress stringsplitoptions io.searchoption environment.specialfolder
linq.enumerable xml.linq.xdocument xml.xmldocument xml psobject pscustomobject hashtable ordered datetimekind
management.automation.language.parser net.networkinformation.networkinterface xml.linq.xelement text.normalizationform
collections.generic.keyvaluepair tuple valuetuple io.memorystream io.stringreader io.stringwriter exception
argumentexception invalidoperationexception timezoneinfo buffer gc threading.thread""".split())
PS_PURE_STATIC = {
    "io.file": set("exists readalltext readalllines readallbytes readlines getattributes getlastwritetime "
                   "getlastwritetimeutc getcreationtime openread opentext".split()),
    "io.directory": set("exists getfiles getdirectories getfilesystementries enumeratefiles enumeratedirectories "
                        "enumeratefilesystementries getcurrentdirectory getparent getlastwritetime".split()),
    "environment": set("getenvironmentvariable getenvironmentvariables getfolderpath expandenvironmentvariables "
                       "getcommandlineargs getlogicaldrives".split()),
    "console": set("writeline write beep clear readline read readkey resetcolor".split()),
    "diagnostics.process": set("getprocesses getprocessesbyname getprocessbyid getcurrentprocess".split()),
    "io.compression.zipfile": {"openread"},
    "reflection.assembly": {"getexecutingassembly"},
    "diagnostics.fileversioninfo": {"getversioninfo"},
}
# …and those that write: which arguments are files written (w), deleted or moved away (d), made folders (m)
PS_FILE_CALLS = {
    ("io.file", "writealltext"): "w", ("io.file", "writealllines"): "w", ("io.file", "writeallbytes"): "w",
    ("io.file", "appendalltext"): "a", ("io.file", "appendalllines"): "a", ("io.file", "appendtext"): "a",
    ("io.file", "appendallbytes"): "a", ("io.file", "writealltextasync"): "w", ("io.file", "writealllinesasync"): "w",
    ("io.file", "writeallbytesasync"): "w", ("io.file", "appendalltextasync"): "a",
    ("io.file", "appendalllinesasync"): "a", ("io.file", "create"): "w", ("io.file", "createtext"): "w",
    ("io.file", "openwrite"): "w", ("io.file", "open"): "w", ("io.file", "setattributes"): "c",
    ("io.file", "setlastwritetime"): "c", ("io.file", "setcreationtime"): "c", ("io.file", "setunixfilemode"): "c",
    ("io.file", "delete"): "d", ("io.file", "move"): "dw", ("io.file", "copy"): "-w", ("io.file", "replace"): "dww",
    ("io.file", "encrypt"): "w", ("io.file", "decrypt"): "w", ("io.file", "createsymboliclink"): "l-",
    ("io.directory", "createsymboliclink"): "l-", ("io.directory", "createdirectory"): "m",
    ("io.directory", "delete"): "D", ("io.directory", "move"): "Dw",
    ("io.compression.zipfile", "extracttodirectory"): "-x", ("io.compression.zipfile", "createfromdirectory"): "-w",
    ("io.compression.zipfile", "open"): "w",
}
# Instance methods that only compute, whatever the value they are called on
PS_PURE_METHODS = set("""trim trimstart trimend split replace tolower toupper tolowerinvariant toupperinvariant substring
startswith endswith contains indexof lastindexof indexofany padleft padright tostring gettype equals compareto
tochararray insert remove normalize add addrange containskey containsvalue getenumerator toarray count append
appendline appendformat clear push pop peek enqueue dequeue sort reverse gethashcode adddays addhours addminutes
addseconds addmonths addyears addmilliseconds subtract touniversaltime tolocaltime toshortdatestring tolongdatestring
getbytes getstring getchars matches match ismatch groups next nextdouble nextbytes computehash getvalue trygetvalue
hasexited selectnodes selectsinglenode getattribute getelementsbytagname elements element descendants attribute
isassignablefrom getproperties getproperty getmembers getmethods stop start_ restart reset waitforexit close dispose
flush refresh createelement appendchild setattribute removeattribute innertext first last where_ exists find findall
findindex foreach_ removeat removeall toolower item keys values setvalue getlength union unionwith intersectwith
exceptwith isinrole copyto_ clone tobytearray makerelativeuri getleftpart getcomponents enumeratearray enumerateobject
getint32 getrawtext parse readtoend readline set_item tryadd tounixtimeseconds tounixtimemilliseconds""".split()) - {"start_", "where_", "foreach_", "copyto_"}
PS_VERB_RE = re.compile(r"^[a-z]+-[a-z][a-z0-9]*$", re.I)
PS_TOOLS = set("""git gh glab node nodejs npm npx pnpm pnpx yarn bun bunx deno cohorte bash sh zsh docker docker-compose
podman kubectl python python3 py pip pip3 uv tsc eslint prettier vitest jest playwright cargo go dotnet make cmake
wsl cmd pwsh powershell curl wget tar terraform prisma wrangler vercel netlify supabase turbo nx vite next hub
corepack ruby perl php composer java mvn gradle tsx ts-node code""".split())


# ══ core/hooks/gate/psvalues.py ══════════════════════════════════════════════
PS_MAX_TEXT = 200000        # characters of one computed text, with the values it holds
PS_MAX_LIST = 1000          # values of one computed list
PS_NAME_CHARS_RE = re.compile(r"[A-Za-z0-9_]")
PS_BARE_RE = re.compile(r"^[A-Za-z0-9_./:@%+,-][A-Za-z0-9_./:@%+,=-]*$")
# An argument that is written like a path: its `\` separates folders, as `/` does
PS_PATHLIKE_RE = re.compile(r"^[^\s\"'`()|<>&;\x00-\x1f]*\Z|^(?:[A-Za-z]:|\.{1,2}|~)?\\[^\"'`()|<>&;\x00-\x1f]*\Z|"
                            r"^[A-Za-z]:[^\"'`()|<>&;\x00-\x1f]*\Z")
PS_WILD = set("*?[")
# `C:\Progra~1`: the short name a disk gives a long one, for the names the gate depends on
PS_SHORT_NAME_RE = re.compile(r"^([^~.]{1,6})~[0-9]+(\.[^.~]{0,3})?$")
PS_SHORT_NAMES = {("claude", ""): ".claude", ("settin", ".jso"): "settings.json", ("gate-c", ".jso"): "gate-config.json",
                  ("cohort", ".py"): "cohorte-gate.py", ("cohort", ".cjs"): "cohorte-gate.cjs", ("cohort", ""): "cohorte-ui", ("prefli", ".ok"): "preflight.ok",
                  ("profil", ".jso"): "profile.json", ("pipeli", ".jso"): "pipeline.json", ("git", ""): ".git"}


class PsGap(object):
    """A part of a text only the run knows. `computed`: the gate has what it is made of and
    cannot work it out; `env`: the environment variable it is; `files`: the files it names;
    `unset`: a variable nothing in the call gave a value (most likely an empty text); `code`: how a
    shell writes it, when the rules know that."""
    __slots__ = ("computed", "env", "files", "unset", "code")

    def __init__(self, computed=False, env=None, files=None, unset=False, code=None):
        self.computed, self.env, self.files, self.unset, self.code = computed, env, files, unset, code


class PsFiles(object):
    """The files `Get-ChildItem` gives: under `root` (a PsText), named like `pattern`."""
    __slots__ = ("root", "pattern", "deep", "filtered", "only")

    def __init__(self, root, pattern="*", deep=False, filtered=False, only=None):
        self.root, self.pattern, self.deep, self.filtered, self.only = root, pattern, deep, filtered, only

    def narrowed(self, pattern=None, deep=False):
        if pattern is not None and self.pattern == "*":
            return PsFiles(self.root, pattern, self.deep or deep, self.filtered, self.only)
        return PsFiles(self.root, self.pattern, self.deep or deep, True, self.only)


PS_CHOICE = PsGap(True)     # the item that says of a list: some of the others, in any order


class PsText(object):
    """One text: literal parts and gaps. `bare`: written without quotes; `num`: a number; `val`: the array or
    the hashtable (PsVal) that is one item of another, and has this text."""
    __slots__ = ("parts", "bare", "num", "val", "size")

    def __init__(self, parts, bare=False, num=False, val=None):
        self.val = val
        out, run = [], []
        for p in parts:
            if isinstance(p, str):
                run.append(p)
                continue
            out += ["".join(run), p] if any(run) else [p]
            run = []
        self.parts, self.bare, self.num = out + ["".join(run)] if any(run) else out, bare, num
        self.size = ps_sized(20 + sum(len(p) if isinstance(p, str) else 20 for p in self.parts) + (val.size if val is not None else 0))

    @property
    def text(self):
        """The text when all of it is known, else None."""
        if not self.parts:
            return ""
        return self.parts[0] if len(self.parts) == 1 and isinstance(self.parts[0], str) else None

    @property
    def gaps(self):
        return [p for p in self.parts if not isinstance(p, str)]

    @property
    def files(self):
        return self.parts[0].files if len(self.parts) == 1 and not isinstance(self.parts[0], str) else None

    def key(self):
        return (tuple(p if isinstance(p, str) else (p.computed, p.env, p.unset, id(p.files) if p.files else 0)
                      for p in self.parts), self.num, self.val.key() if self.val is not None else 0)

    def without_unset(self):
        return PsText([p for p in self.parts if isinstance(p, str) or not p.unset], self.bare)


def ps_sized(n):
    """`n`, what a value takes to go through, when it is not too much (`$a = $a + $a`, over and over)."""
    if n > PS_MAX_TEXT * 2:
        raise ParseError("a value too long to follow")
    return n


class PsVal(object):
    """A value: its texts (`many`: there may be others), and what else it is."""
    __slots__ = ("items", "many", "kind", "table", "block", "inner", "alts", "listed", "held")

    def __init__(self, items=(), many=False, kind="text", table=None, block=None, inner=(), listed=False):
        self.items, self.many, self.kind = list(items), many, kind
        self.table = table          # {key, lower case: PsVal} of a hashtable
        self.block = block          # (block node, scopes) of a script block
        self.inner = list(inner)    # the script blocks somewhere inside it
        self.alts = None            # the values it may have, when a branch decides
        self.listed = listed        # an array, even of one
        self.held = ps_sized(sum(20 + v.size for v in table.values())) if table else 0

    @property
    def size(self):
        return self.held + sum(i.size for i in self.items)

    @property
    def one(self):
        """The PsText when the value is exactly one, else None."""
        return self.items[0] if len(self.items) == 1 and not self.many else None

    @property
    def text(self):
        return self.items[0].text if len(self.items) == 1 and not self.many else None

    @property
    def known(self):
        return not self.many and all(i.text is not None for i in self.items)

    @property
    def computed(self):
        return any(g.computed for i in self.items for g in i.gaps)

    @property
    def counted(self):
        """Is it told how many items there are? (what only the run knows may be nothing, or an array)"""
        return not self.many and all(i.num or i.val is not None or any(isinstance(p, str) or p.env or p.files for p in i.parts or [""])
                                     for i in self.items)

    @property
    def among(self):
        """The items it is made of, when they are all told but not which of them, or how many times; else None."""
        out = [i for i in self.items if PS_CHOICE not in i.parts]
        return out if len(out) < len(self.items) else None

    @property
    def spelled(self):
        """Is a part of it one the call spells? (what is made of it, and cannot be told, is `computed`)"""
        return self.computed or any(i.parts and i.text is not None and not i.num or i.val is not None and i.val.spelled for i in self.items)

    def key(self):
        return (tuple(i.key() for i in self.items), self.many, self.kind, self.listed and len(self.items) == 1, id(self.block[0]) if self.block else 0,
                tuple(sorted((k, v.key()) for k, v in self.table.items())) if self.table else 0)


def ps_text(v, bare=False, num=False):
    return PsVal([PsText([v], bare, num)])


def ps_texts(texts):
    """An array of known texts; too many of them are not followed."""
    return PsVal([PsText([x]) for x in texts], listed=True) if len(texts) <= PS_MAX_LIST else ps_unknown(many=True, computed=True)


def ps_unknown(kind="text", computed=False, many=False, unset=False):
    return PsVal([PsText([PsGap(computed, unset=unset)])], many=many, kind=kind)


def ps_joined(val, sep=" "):
    """The parts of the one text a value becomes inside a string."""
    if val.many and (len(val.items) != 1 or val.known):
        return [PsGap(val.spelled)]
    out = []
    for k, i in enumerate(val.items):
        if k:
            out.append(sep)
        out += i.parts if i.val is None else [PsGap(True)]          # (`System.Object[]`)
    return out


def ps_item(i, kind="text"):
    """An item of a value, as a value."""
    return i.val if i.val is not None else PsVal([i], kind=kind)


def ps_letters(v):
    """Is it one text, told in part at least? Splatted, it goes letter by letter."""
    return len(v.items) == 1 and not v.listed and not v.many and not v.items[0].num and \
        any(isinstance(p, str) and p for p in v.items[0].parts)


def ps_nested(v):
    """A value as one item of an array."""
    if v.table is None and not v.block and len(v.items) == 1 and not v.many and not v.listed and not v.alts:
        return v.items[0]
    return PsText(ps_joined(v) if v.items and v.table is None and not v.block else [PsGap(True)], val=v)


def ps_array(vals):
    """`a, b`: an array of these values, an array among them being one item."""
    kinds = {v.kind for v in vals}
    return PsVal([ps_nested(v) for v in vals], kind=kinds.pop() if len(kinds) == 1 and "files" in kinds else "text" if kinds <= {
        "text", "files"} else "object", inner=[b for v in vals for b in v.inner + ([v.block] if v.block else [])], listed=True)


def ps_list(vals):
    """What several statements output, one after the other."""
    vals = [v for v in vals if v is not None]
    if len(vals) == 1:
        return vals[0]
    out = PsVal(listed=True)
    kinds = set()
    for v in vals:
        out.items += v.items if v.table is None and not v.block else [ps_nested(v)]
        out.many = out.many or v.many
        out.inner += v.inner + ([v.block] if v.block else [])
        kinds.add(v.kind)
    out.kind = kinds.pop() if len(kinds) == 1 else "text" if not kinds or kinds == {"text", "files"} else "object"
    if out.kind in ("block", "table"):
        out.kind = "object"
    return out


# ── words of the canonical command ───────────────────────────────────────────
def ps_quote(text):
    """`text` as one word of the canonical command."""
    if PS_BARE_RE.match(text):
        return text
    return "'" + text.replace("'", "'\\''") + "'"


def ps_glob_word(text):
    """`text` with its wildcards left to expand, all the rest quoted."""
    return "".join(p if p in PS_WILD or p == "]" else ps_quote(p) for p in re.split(r"([*?\[\]])", text) if p)


def ps_word(item, glob=False):
    """The word a PsText is: `'lit'`, or `"$NAME/lit"` around what only the run knows."""
    t = item.text
    if t is not None:
        return ps_glob_word(t) if glob and PS_WILD & set(t) else ps_quote(t)
    out = []
    for k, p in enumerate(item.parts):
        if isinstance(p, str):
            out.append(re.sub(r'(["\\$`])', r"\\\1", p))
            continue
        if p.code:
            out.append(p.code)
            continue
        name = p.env or "ps_x"
        nxt = item.parts[k + 1] if k + 1 < len(item.parts) else ""
        braces = isinstance(nxt, str) and PS_NAME_CHARS_RE.match(nxt or " ")
        out.append("${%s}" % name if braces else "$" + name)
    if glob:                    # (a wildcard stands outside the quotes)
        out = [re.sub(r"([*?\[\]])", r'"\1"', p) if isinstance(item.parts[k], str) else p for k, p in enumerate(out)]
    return re.sub(r'(?<!^)""\Z', "", '"' + "".join(out) + '"')


def ps_slashes(item):
    """An argument that is a path, with `/` between its folders."""
    if not any(isinstance(p, str) and "\\" in p for p in item.parts):
        return item
    if not all(PS_PATHLIKE_RE.match(p) for p in item.parts if isinstance(p, str)):
        return item
    return PsText([p.replace("\\", "/") if isinstance(p, str) else p for p in item.parts], item.bare)


# ── paths as PowerShell's file cmdlets read them ─────────────────────────────
PS_DRIVE_RE = re.compile(r"^([A-Za-z][A-Za-z0-9_.-]*|\d+):(.*)$", re.S)
PS_PROVIDER_RE = re.compile(r"^(?:[A-Za-z.]+\\)?([A-Za-z]+)::(.*)$", re.S)
PS_OTHER_PROVIDERS = {"environment": "env", "env": "env", "function": "function", "alias": "alias", "variable": "variable",
                      "registry": "registry", "hklm": "registry", "hkcu": "registry", "hkcr": "registry",
                      "hku": "registry", "hkcc": "registry", "certificate": "cert", "cert": "cert", "wsman": "wsman"}


def ps_component(c):
    """One name of a path as a Windows disk reads it: no trailing dot or blank, no stream."""
    if c in (".", "..") or not c:
        return c
    c = c.split(":", 1)[0]
    c = c.rstrip(". ") or c
    m = PS_SHORT_NAME_RE.match(c)
    if m:
        c = PS_SHORT_NAMES.get((m.group(1).lower(), (m.group(2) or "").lower()), c)
    return c


def ps_path(item, drives, literal=False):
    """(provider, PsText) a path names: ("file", …), ("null", …), ("env"|"function"|…, name) — or
    ("unknown", …) for a drive the gate does not know."""
    parts = list(item.parts)
    if not parts:
        return "file", item
    head = parts[0] if isinstance(parts[0], str) else ""
    m = PS_PROVIDER_RE.match(head)
    if m and m.group(1).lower() == "filesystem":
        head = m.group(2)
    elif m and m.group(1).lower() in PS_OTHER_PROVIDERS:
        return PS_OTHER_PROVIDERS[m.group(1).lower()], PsText([m.group(2).lstrip("\\/")] + parts[1:])
    elif m and "\\" in head[:m.start(2)]:
        return "unknown", item
    slashed = head.replace("\\", "/")
    m = re.match(r"^//[?.]/(?:UNC/(?=[^/]))?", slashed, re.I)
    if m:
        slashed = ("//" if "UNC" in m.group().upper() else "") + slashed[m.end():]
        head = slashed
    m = re.match(r"^//(?:localhost|127\.0\.0\.1|\.|\[?::1\]?)/([A-Za-z])\$(/.*)?$", slashed, re.I | re.S)
    if m:
        slashed = head = m.group(1) + ":" + (m.group(2) or "/")
    m = PS_DRIVE_RE.match(head)
    lead = ""
    if m:
        drive, rest = m.group(1).lower(), m.group(2)
        if drive in drives:
            root = drives[drive]
            if root is None:
                return "unknown", item
            rest = rest.lstrip("\\/")
            parts = list(root.parts) + ["/" + rest] + parts[1:]
            return ps_path(PsText(parts), {}, literal)
        if drive in PS_OTHER_PROVIDERS:
            return PS_OTHER_PROVIDERS[drive], PsText([rest.lstrip("\\/")] + parts[1:])
        if drive == "temp":
            return "file", PsText([PsGap(env="TMPDIR"), "/" + rest.lstrip("\\/")] + parts[1:])
        if len(drive) == 1:
            # (`C:x` is a path of the drive's own current folder: the one the call stands in)
            if rest[:1] in ("\\", "/") or not rest and len(parts) == 1:
                lead = drive.upper() + ":"
                head = rest or "/"
            else:
                head = rest
        elif len(parts) == 1 and rest and "/" not in rest and "\\" not in rest and "." in drive:
            head = m.group(1)           # `file.txt:stream`
        else:
            return "unknown", item
    parts[0:1] = [head] if isinstance(parts[0], str) else ["", parts[0]]
    out = []
    for k, p in enumerate(parts):
        if not isinstance(p, str):
            out.append(p)
            continue
        cs = p.replace("\\", "/").split("/")
        for j, c in enumerate(cs):
            whole = (j or not k) and (j < len(cs) - 1 or k == len(parts) - 1)
            cs[j] = ps_component(c) if whole else c.split(":", 1)[0] if ":" in c else c
        out.append("/".join(cs))
    if lead:
        out.insert(0, lead)
    first = out[0] if isinstance(out[0], str) else ""
    if (first == "~" and len(parts) == 1) or first.startswith("~/"):
        out[0] = home_dir().replace("\\", "/") + first[1:]
    t = PsText(out, item.bare)
    if t.text is not None and re.match(r"^(?:.*/)?(?:nul|/dev/null)$", t.text, re.I) and not t.text.startswith("./"):
        return "null", t
    return "file", t


def ps_parent(text):
    d = posixpath.dirname(text.rstrip("/").replace("\\", "/"))
    return d or "."


def ps_split_args(line):
    """The arguments a Windows program finds in its command line."""
    out, i, n = [], 0, len(line)
    while i < n:
        while i < n and line[i] in " \t\n\r":
            i += 1
        if i >= n:
            break
        buf, q = [], False
        while i < n and (q or line[i] not in " \t\n\r"):
            k = i
            while k < n and line[k] == "\\":
                k += 1
            if k > i and k < n and line[k] == '"':
                buf.append("\\" * ((k - i) // 2))
                if (k - i) % 2:
                    buf.append('"')
                    i = k + 1
                else:
                    i = k
                continue
            if k > i:
                buf.append(line[i:k])
                i = k
                continue
            if line[i] == '"':
                if q and line[i + 1:i + 2] == '"':
                    buf.append('"')
                    i += 2
                    continue
                q = not q
                i += 1
                continue
            buf.append(line[i])
            i += 1
        out.append("".join(buf))
    return out


# ══ core/hooks/gate/pseval.py ════════════════════════════════════════════════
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


# ══ core/hooks/gate/pscmdlets.py ═════════════════════════════════════════════
PS_SCRIPT_RE = re.compile(r"\.(ps1|psm1)\Z", re.I)
CMD_BUILTIN_RE = re.compile(r"^(del|erase|rd|rmdir|copy|move|rename|ren|mkdir|md|type|echo|chdir|cd|pushd|popd|set|call|"
                            r"start|rem|cls|exit|ver|vol|title|dir|mklink|if|for|path|prompt|goto|setlocal|endlocal|"
                            r"assoc|ftype|date|time|verify|pause|color|break)(?=[\s/\\.,;=(:]|\Z)", re.I)
CMD_SILENT = {"rem", "cls", "exit", "ver", "vol", "title", "prompt", "setlocal", "endlocal", "verify", "pause", "color",
              "break", "popd", "date", "time"}


def ps_resplit(parts):
    """The words a Windows program finds in a command line made of texts and gaps."""
    gaps, line = [], ""
    for p in parts:
        if isinstance(p, str):
            line += p.replace("\x01", "").replace("\x02", "")
        else:
            gaps.append(p)
            line += "\x01%d\x02" % (len(gaps) - 1)
    return [PsText([p if k % 2 == 0 else gaps[int(p)] for k, p in enumerate(re.split("\x01([0-9]+)\x02", w))], True)
            for w in ps_split_args(line)]


class PsCmdlets(object):
    # -- files ---------------------------------------------------------------------------------
    def label_of(self, via):
        return via.strip("`")

    def path_words(self, val, literal, node=None, what=None):
        """The words of the files a value names (`what`: they are written — what cannot be worked
        out is a note). [(word, soft)] becomes plain words for a reader."""
        out = []
        for item in val.items:
            self.sized(item)
            f = item.files
            if f is not None:
                out += self.files_words(f)[0]
                continue
            kind, p = ps_path(item, self.drives, literal)
            if kind == "file":
                out += self.wild_words(p, literal)
            elif kind == "null":
                out.append("/dev/null")
            else:
                out.append(self.word(item))
        return out

    def wild_words(self, p, literal):
        """A path that may hold wildcards: PowerShell's match a name that starts with a dot too."""
        if literal or not any(isinstance(x, str) and PS_WILD & set(x) for x in p.parts):
            return [self.word(p)]
        parts = [re.sub(r"`(.)", r"\1", x) if isinstance(x, str) else x for x in p.parts]
        at = [(k, m.start()) for k, x in enumerate(parts) if isinstance(x, str) for m in re.finditer(r"[^/]+", x)
              if m.group()[0] in PS_WILD and (m.start() or not k)]
        out = []
        for pick in range(2 ** len(at)) if len(at) < 4 else [0] + [2 ** k for k in range(len(at))] + [2 ** len(at) - 1]:
            new = list(parts)
            for j, (k, i) in reversed(list(enumerate(at))):
                if pick >> j & 1:       # (`*` ⇒ `.*`; `?x` and `[…]x` ⇒ `*x`)
                    x = new[k]
                    rest = re.sub(r"^(?:\?|\[[^/\]]*\]?)", "", x[i:])
                    new[k] = x[:i] + "." + x[i:] if x[i] == "*" else x[:i] + ".*" + rest
            out.append(self.word(PsText(new), True))
        return list(dict.fromkeys(out))

    def files_words(self, f):
        """(words, whether a word is a folder to search) of the files `Get-ChildItem` gives."""
        kind, root = ps_path(f.root, self.drives)
        if kind != "file":
            return ['"$ps_x"'], False
        t = root.text
        if t is None:
            return ([self.word(root)], True) if f.deep else (self.wild_words(PsText(root.parts + ["/" + f.pattern]), False), False)
        t = t.rstrip("/") or "/"
        if f.deep:
            return [ps_glob_word(t) if PS_WILD & set(t) else ps_quote(t)], True
        return self.wild_words(PsText([t.rstrip("/") + "/" + f.pattern]), False), False

    def file_words(self, val, literal, make, node, via, name=None):
        """Says `make(words)` for the files `val` names. Returns the other places it names:
        [(provider, name)]."""
        label = self.label_of(via)
        others = []
        items = val.among or list(val.items)
        if val.many and (not items or val.known):
            items.append(PsText([PsGap(val.computed)]))
        _, cname, cwords = self.said_as if self.said_as and self.said_as[0] == label else (None, None, ())

        def say(text, soft=False):
            self.say(text, node, label, cname, cwords, soft)
        for item in items:
            self.sized(item)
            f = item.files
            if f is not None:
                words, search = self.files_words(f)
                if search:
                    kinds = {"f": " -type f", "d": " -type d"}.get(f.only, "")
                    names = "" if f.pattern == "*" else " -name " + ps_quote(f.pattern)
                    say("find %s%s%s -exec %s ';'" % (words[0], kinds, names, make("{}")), f.filtered)
                else:
                    say(make(" ".join(words)), f.filtered or f.only is not None)
                continue
            kind, p = ps_path(item, self.drives, literal)
            if kind == "null":
                continue
            if kind == "unknown":
                self.note("%s names a place on a drive the gate does not know" % via, node)
                continue
            if kind != "file":
                others.append((kind, p))
                continue
            if any(g.computed for g in p.gaps):
                self.note("%s works on a file whose name is computed at run time" % via, node)
            say(make(" ".join(self.wild_words(p, literal))))
            if any(g.unset for g in p.gaps):
                q = p.without_unset()
                if q.parts:
                    say(make(" ".join(self.wild_words(q, literal))))
        return others

    def write_file(self, val, content, via, node, literal=False, append=False):
        """A file is given `content` (a PsVal)."""
        if content is not None and content.known and not content.alts:
            text = "\n".join(i.text for i in content.items)
            say = ("printf '%s\\n' " if "\\" in text else "echo ") + ps_quote(text) if "\0" not in text else "echo"
        else:
            item = PsText(ps_joined(content, "\n")) if content is not None and content.items else PsText([PsGap()])
            say = "echo " + self.word(item)
        op = ">>" if append else ">"
        self.wrote.update(self.path_words(val, literal))

        def make(words):
            if words == "{}":
                return "tee {}"
            one = words.split(" ")
            return "%s %s %s" % (say, op, words) if len(one) == 1 or "'" in words else "tee " + words
        for kind, p in self.file_words(val, literal, make, node, via):
            t = p.text
            if t is None:
                self.note("%s writes a place named at run time" % via, node)
            elif kind == "env":
                self.set_env(t, content if content is not None else ps_unknown(), node)
            elif kind == "function":
                self.define(t, content if content is not None else ps_unknown(), node)
            elif kind == "alias":
                self.name_alias(t, content if content is not None else ps_unknown(), node)
            elif kind == "variable":
                self.assign(t, content if content is not None else ps_unknown(), node)
            else:
                self.note("%s writes a place that is no file (%s)" % (via, kind), node)

    def targets(self, b, up, node, via):
        """(the paths a cmdlet works on, are they literal)."""
        if "literalpath" in b:
            return b["literalpath"], True
        v = b.val("path", "filepath")
        if v is None:
            v = up
        if v is None:
            self.note("%s without the file it works on" % via, node)
            return PsVal(), False
        return v, False

    def narrowed(self, val, b):
        """`-Filter`, `-Include`, `-Exclude` on the paths of a cmdlet."""
        if not any(k in b for k in ("filter", "include", "exclude")):
            return val
        out = []
        for i in val.items:
            f = i.files
            if f is None:
                t = i.text
                if t is not None and not PS_WILD & set(t):
                    out.append(i)
                    continue
                f = PsFiles(PsText([ps_parent(t)]) if t is not None else i, t.replace("\\", "/").rsplit("/", 1)[-1] if t else "*")
            masks = self.masks(b.val("filter", "include")) if "exclude" not in b else None
            out += [PsText([PsGap(files=f.narrowed(one if one != "*" else None, b.on("recurse")))]) for one in masks or ["*"]]
        return PsVal(out, val.many, "files")

    @staticmethod
    def masks(val):
        """The patterns of `-Include a,b`; None when they cannot be told."""
        return [i.text or "*" for i in val.items] if val is not None and val.known and val.items else None

    def file_call(self, how, args, via, node):
        """A static .NET method that writes, moves or deletes files. Its relative paths start from
        the folder PowerShell was started in."""
        for k, h in enumerate(how):
            if k >= len(args) or h == "-":
                continue
            v = args[k]
            if self.moved and any(not re.match(r"^([\\/]|[A-Za-z]:)", i.parts[0] if i.parts and isinstance(i.parts[0], str)
                                               else "/") for i in v.items):
                self.note("%s is given a relative path after a change of folder: .NET reads it from the folder "
                          "PowerShell started in" % via, node)
            if h in "wa":
                content = args[k + 1] if how in ("w", "a") and len(args) > k + 1 else ps_unknown()
                self.write_file(v, content if content.kind == "text" else ps_unknown(), via, node, True, h == "a")
                continue
            make = {"d": lambda w: "rm -f " + w, "D": lambda w: "rm -rf " + w, "m": lambda w: "mkdir -p " + w,
                    "c": lambda w: "chmod u+w " + w}.get(h)
            if h == "x":
                src = self.path_words(args[0], True) if args else []
                make = lambda w: "unzip %s -d %s" % (" ".join(src) or '"$ps_x"', w)
            elif h == "l":
                to = self.path_words(args[1], True) if len(args) > 1 else []
                make = lambda w: "ln -s %s %s" % (" ".join(to) or '"$ps_x"', w)
            if self.file_words(v, True, make, node, via):
                self.note("%s works on a place that is no file" % via, node)

    # -- reading ---------------------------------------------------------------------------------
    def entry(self, text, node, label=None):
        _, name, words = self.said_as
        return [self.cmd(text, node, label, name, words)]

    def c_get_content(self, b, node, up, piped):
        val, literal = self.targets(b, up, node, "`Get-Content`")
        if len(val.items) == 1 and val.items[0].text is not None:
            kind, p = ps_path(val.items[0], self.drives)
            if kind == "env" and p.text:
                return [], self.env_value(p.text), True
        words = self.path_words(val, literal) or ['"$ps_x"']
        return self.entry("cat " + " ".join(words), node), ps_unknown("text", many=True, computed=any(
            w in self.wrote for w in words)), up is not None

    def c_get_childitem(self, b, node, up, piped):
        val = b.val("literalpath", "path")
        fed = val is None and up is not None
        val = up if fed else val if val is not None else ps_text(".")
        pats = self.masks(b.val("filter", "include") or ps_text("*"))
        only = "f" if b.on("file") else "d" if b.on("directory") else None
        out, texts = [], []
        for i in val.items:
            kind, p = ps_path(i, self.drives) if i.files is None else ("file", i.files.root)
            if kind == "env":
                return self.entry("printenv", node), ps_unknown("object", many=True), fed
            if kind != "file":
                return [], ps_unknown("object", many=True), fed
            t, masks = p.text, pats or ["*"]
            deep = b.on("recurse") or "depth" in b
            odd = pats is None or "exclude" in b or "attributes" in b
            if t is not None and PS_WILD & set(t.rsplit("/", 1)[-1]) and "literalpath" not in b:
                last = t.rsplit("/", 1)[-1]
                p = PsText([t[:len(t) - len(last)] or "."])
                masks, odd = ([last] if masks == ["*"] else masks), odd or masks != ["*"]
            elif t is not None and not deep and t.rsplit("/", 1)[-1] not in ("", ".", ".."):
                out.append(p)                   # (of a file, it gives the file)
            root = " ".join(self.wild_words(p, "literalpath" in b))
            for mask in masks:
                out.append(PsText([PsGap(files=PsFiles(p, mask, deep, odd, only))]))
                texts.append("find %s%s%s" % (root, " -type " + only if only else "", " -name " + ps_quote(mask) if mask != "*" else "")
                             if deep or only else "ls " + " ".join(self.wild_words(PsText([p.text.rstrip("/") + "/" + mask]), False)
                                                               if mask != "*" and p.text else [root]))
        for t in texts[:-1]:
            self.put(self.entry(t, node))
        found = PsVal(out, True, "files") if out else ps_unknown("files", many=True, computed=val.computed)
        if b.on("name") and not (len(val.items) == 1 and val.items[0].text in (".", "./")):
            found = ps_unknown(many=True)       # (names, without the folder)
        return self.entry(texts[-1], node) if texts else [], found, fed

    def c_get_item(self, b, node, up, piped):
        val = b.val("literalpath", "path")
        val = val if val is not None else up if up is not None else ps_text(".")
        out = []
        for i in val.items:
            kind, p = ps_path(i, self.drives) if i.files is None else ("file", i)
            if kind == "env" and p.text:
                v = self.env_value(p.text)
                return [], PsVal([PsText([PsGap()])], kind="table", table={"value": v, "name": ps_text(p.text)}), True
            t = i.text
            if kind == "file" and t is not None and PS_WILD & set(t) and "literalpath" not in b:
                t = p.text
                last = t.rsplit("/", 1)[-1]
                out.append(PsText([PsGap(files=PsFiles(PsText([t[:len(t) - len(last)] or "."]), last))]))
            else:
                out.append(i)
        return [], PsVal(out, val.many, "files"), up is not None

    c_resolve_path = c_convert_path = c_get_item

    def c_join_path(self, b, node, up, piped):
        base = b.val("path")
        base = base if base is not None else up if up is not None else PsVal()
        more = [v for v in [b.val("childpath"), b.val("additionalchildpath")] + b.rest if v is not None]
        out = list(base.items)
        for m in more:
            if m.many or not m.items:
                out = [PsText(i.parts + ["/", PsGap(m.computed)]) for i in out]
                continue
            out = [PsText(i.parts + ["/"] + c.parts) for i in out for c in m.items]
        fixed = []
        for i in out:
            parts = [re.sub(r"[\\/]{2,}", lambda m: "/" if "/" in m.group() else m.group(), p) if isinstance(p, str) else p for p in i.parts]
            fixed.append(PsText(parts))
        return [], PsVal(fixed, base.many, "text"), up is not None

    def c_split_path(self, b, node, up, piped):
        val = b.val("literalpath", "path")
        val = PsVal((val if val is not None else up if up is not None else ps_unknown()).items, False, "files")
        what = next((k for k in ("leaf", "leafbase", "extension") if b.on(k)), "parent")
        if any(b.on(k) for k in ("qualifier", "noqualifier", "isabsolute")):
            return [], ps_unknown(computed=val.known), up is not None
        return [], self.property(val, {"leaf": "name", "leafbase": "basename", "extension": "extension"}.get(what, "directoryname")), \
            up is not None

    def c_test_path(self, b, node, up, piped):
        val = b.val("literalpath", "path")
        words = self.path_words(val if val is not None else up if up is not None else ps_unknown(), "literalpath" in b)
        for w in words[1:]:
            self.put(self.entry("test -e " + w, node))
        return self.entry("test -e " + words[0], node) if words else [], ps_unknown(), up is not None

    def c_select_string(self, b, node, up, piped):
        pat = b.val("pattern")
        words = ["-e " + self.word(i) for i in (pat.items if pat is not None else ())]
        val = b.val("literalpath", "path")
        apart = False
        if val is None and up is not None and up.kind == "files":
            val, apart = up, True
        if val is not None:
            words += self.path_words(val, "literalpath" in b) or ['"$ps_x"']
        return self.entry(" ".join(["grep"] + words), node), ps_unknown("text", many=True, computed=(
            val is None and up is not None and up.known and bool(up.items))), apart

    def c_write_output(self, b, node, up, piped):
        vals = [v for v in [b.val("inputobject")] + b.rest if v is not None]
        val = ps_list(vals) if vals else up if up is not None else PsVal()
        if not vals and up is not None:
            return (self.entry("cat", node) if piped else []), up if up.alts or not any(i.val is not None for i in up.items) else ps_list(
                [PsVal()] + [ps_item(i, up.kind) for i in up.items]), False
        return self.entry(self.feeder(val) if val.known else "echo " + self.word(PsText(ps_joined(val, "\n"))), node), val, False

    def c_write_host(self, b, node, up, piped):
        vals = [v for v in [b.val("object")] + b.rest if v is not None]
        if not vals:
            return (self.entry("cat", node) if piped else []), PsVal(), False
        return self.entry(self.feeder(ps_list(vals)), node), PsVal(), False

    def c_out_null(self, b, node, up, piped):
        return (self.entry("cat", node) if piped else []), PsVal(), False

    def c_select_object(self, b, node, up, piped):
        prop = b.val("expandproperty")
        for v in b.values():
            if v.block:
                self.over(up if up is not None else ps_unknown("object"), self.current,
                          lambda v=v: self.run_code(v.block, [], node, here=True), v.block[0])
        entry = self.entry("cat", node) if piped else []
        val = up if up is not None else ps_unknown("object", many=True)
        if prop is not None:
            t = prop.text
            if val.table is not None and t is not None:
                return entry, val.table.get(t.lower(), ps_unknown()), False
            return entry, self.property(val, t.lower()) if t else ps_unknown("object", many=True), False
        if "property" in b and val.kind != "files" and not (b["property"].text or "").strip() == "*":
            return entry, ps_unknown("object", many=True), False
        if val.table is not None:           # (`select *` makes another object)
            val = PsVal(val.items, val.many, val.kind, dict(val.table), val.block, val.inner, val.listed)
        return entry, self.selected(val, b), False

    def selected(self, val, b):
        """`-First`, `-Last`, `-Skip`, `-Index`, `-Unique`: the items, when it is told by the text."""
        how = {k: b[k] for k in ("first", "last", "skip", "skiplast", "skipindex", "index", "unique") if k in b}
        if not how:
            return val
        ks = {k: [self.number(i.text) for i in v.items] for k, v in how.items()}
        n = {k: v[0] if len(v) == 1 and not how[k].many and v[0] is not None and v[0] >= 0 else None for k, v in ks.items()}
        if not val.counted or val.alts or val.table is not None or val.block or val.kind == "files" or \
                any(i.val is not None and (i.val.many or not i.val.items) for i in val.items):      # (nothing, as an item, is not piped)
            return self.fewer(val)
        it = val.items
        if set(how) == {"unique"} and b.on("unique") and val.known and not any(i.num or i.val is not None for i in it):
            it = [i for k, i in enumerate(it) if i.text not in [x.text for x in it[:k]]]
        elif set(how) <= {"first", "skip"} and None not in n.values():
            it = it[n.get("skip", 0):]
            it = it[:n["first"]] if "first" in n else it
        elif set(how) == {"last"} and n["last"] is not None:
            it = it[max(len(it) - n["last"], 0):]
        elif set(how) == {"skiplast"} and n["skiplast"] is not None:
            it = it[:max(len(it) - n["skiplast"], 0)]
        elif set(how) == {"index"} and None not in ks["index"] and not how["index"].many:
            it = [i for k, i in enumerate(it) if k in ks["index"]]
        else:
            return self.fewer(val)
        return PsVal(it, kind=val.kind, inner=val.inner, listed=True)

    def c_where_object(self, args, node, up, piped):
        """The filter is run on what comes in; the files it may let through stay all of them, but
        for a name the filter spells."""
        val = up if up is not None else ps_unknown("object")
        entry = self.entry("cat", node) if piped else []
        prop, op, right = None, None, None
        if len(args) == 3 and args[0].k == "str" and args[1].k == "param" and args[1].a is None:       # (`? Name -eq x`)
            prop, op, right = args[0].v.lower(), args[1].v.lower(), args[2]
        for a in args:
            x = a.a if a.k == "param" else a
            if x is None:
                continue
            v = self.ev(x)
            self.run_inner(v, a)
            if v.block:
                self.over(val, self.current, lambda v=v: self.run_code(v.block, [], node, here=True), v.block[0])
                b = v.block[0].v
                test = b[0].a if len(b) == 1 and b[0].k == "expr" else None
                if test is not None and test.k == "bin" and test.a.k == "mem" and test.a.a.k == "var" and test.a.b.k == "str":
                    prop, op, right = test.a.b.v.lower(), test.v, test.b
        if val.kind == "files" and any(i.files for i in val.items):
            while right is not None and right.k in ("paren", "arr") and right.v is not None and len(right.v.v or ()) == 1:
                right = right.v.v[0].a if right.k == "arr" else right.v.a
            texts = [x.v if x.k == "str" else None for x in ([] if right is None else right.v if right.k == "array" else [right])]
            names = [None]
            if texts and None not in texts and (op in ("eq", "ieq", "like", "ilike") and len(texts) == 1 or op in ("in", "iin")) and \
                    prop in ("name", "extension"):
                names = ["*" + t if prop == "extension" else t for t in texts]
            val = PsVal([w for i in val.items for w in ([PsText([PsGap(files=i.files.narrowed(x))]) for x in names] if i.files else [i])],
                        val.many, "files")
        return entry, self.fewer(val), False

    def c_foreach_object(self, b, node, up, piped):
        val = up if up is not None else b.val("inputobject") or ps_unknown("object")
        outs = []
        todo = [v for v in [b.val("process"), b.val("parallel")] + b.rest + [b.val("remainingscripts")] if v is not None]
        begin, end = b.val("begin"), b.val("end")
        if begin is None and len(todo) > 1 and all(v.block for v in todo):
            begin = todo.pop(0)
            end = todo.pop() if end is None and len(todo) > 1 else end
        for v in [begin] + todo + [end]:
            if v is None:
                continue
            if v.block and (v is begin or v is end):
                outs.append(self.run_code(v.block, [], node, here=True))
                continue
            if v.block:
                outs.append(self.per_item(val, v.block, node))
                if "parallel" in b and len(outs[-1].items) > 1:
                    outs[-1] = self.doubtful(outs[-1])      # (in any order)
                continue
            t = (v.text or "").lower()
            if v is b.val("process") and t:
                if t in PS_PURE_METHODS and "argumentlist" in b or t in ("tostring", "trim", "toupper", "tolower"):
                    outs.append(ps_unknown(many=True))
                elif re.match(r"^(delete|kill|start|stop|moveto|copyto|create\w*|open\w*|append\w*|encrypt|decrypt|replace|invoke"
                              r"|refresh|close|dispose|save|set\w*)\Z", t):
                    self.note("`ForEach-Object %s` calls a method the gate does not follow" % v.text, node)
                else:
                    outs.append(self.property(val, t))
            elif v.items or v.many:
                self.note("`ForEach-Object` runs what is computed at run time", node)
        if "membername" in b:
            self.note("`ForEach-Object -MemberName` calls a method the gate does not follow", node)
        return [], self.flowed(outs), True

    # -- writing -----------------------------------------------------------------------------------
    def c_set_content(self, b, node, up, piped, append=False, via="`Set-Content`"):
        paths = b.val("literalpath", "path")
        if paths is None:
            self.note("%s without the file it works on" % via, node)
            return [], PsVal(), True
        content = b.val("value", "inputobject")
        self.write_file(self.narrowed(paths, b), content if content is not None else up, via, node, "literalpath" in b, append)
        return [], PsVal(), True

    def c_add_content(self, b, node, up, piped):
        return self.c_set_content(b, node, up, piped, True, "`Add-Content`")

    def c_out_file(self, b, node, up, piped):
        b["path"] = b.val("path", "filepath") or PsVal()
        return self.c_set_content(b, node, up, piped, b.on("append"), "`Out-File`")

    def c_tee_object(self, b, node, up, piped):
        paths = b.val("literalpath", "path", "filepath")
        if paths is not None:
            self.write_file(paths, up, "`Tee-Object`", node, "literalpath" in b, b.on("append"))
        return (self.entry("cat", node) if piped else []), up if up is not None else ps_unknown(many=True), False

    def c_clear_content(self, b, node, up, piped):
        val, literal = self.targets(b, up, node, "`Clear-Content`")
        if self.file_words(self.narrowed(val, b), literal, lambda w: "truncate -s 0 " + w, node, "`Clear-Content`"):
            self.note("`Clear-Content` empties a place that is no file", node)
        return [], PsVal(), True

    def c_clear_item(self, b, node, up, piped):
        val, literal = self.targets(b, up, node, "`Clear-Item`")
        return self.drop(self.file_words(val, literal, lambda w: "truncate -s 0 " + w, node, "`Clear-Item`"), node, "`Clear-Item`")

    def drop(self, others, node, via):
        """Items of other providers a cmdlet removes or empties."""
        for kind, p in others:
            t = p.text
            if kind == "env" and t and not PS_WILD & set(t):
                self.set_env(t, PsVal(), node)
            elif kind == "function" and t:
                self.functions.pop(t.lower(), None)
            elif kind == "alias" and t:
                self.aliases.pop(t.lower(), None)
            elif kind == "variable" and t:
                self.scopes[-1][t.lower()] = PsVal()
            else:
                self.note("%s works on a place that is no file (%s)" % (via, kind), node)
        return [], PsVal(), True

    def c_remove_item(self, b, node, up, piped):
        flags = ("-r " if b.on("recurse") else "") + ("-f " if b.on("force") else "")
        make = lambda w: "rm " + flags + w
        if "path" not in b and "literalpath" not in b and up is not None and up.kind != "files" and not up.known and piped:
            # what a command prints names the files: as `| xargs rm`
            return self.entry("xargs rm " + flags.strip(), node, "Remove-Item"), PsVal(), False
        val, literal = self.targets(b, up, node, "`Remove-Item`")
        return self.drop(self.file_words(self.narrowed(val, b), literal, make, node, "`Remove-Item`"), node, "`Remove-Item`")

    def one_path(self, val, node, via):
        """The word of a destination: one place, a file or a folder."""
        item = val.one if val is not None else PsText(["."])
        if item is None:
            self.note("%s to a place the gate cannot read" % via, node)
            return '"$ps_x"'
        if item.files is not None:
            return self.files_words(item.files)[0][0]
        kind, p = ps_path(item, self.drives)
        if kind == "null":
            return "/dev/null"
        if kind != "file" or any(g.computed for g in p.gaps):
            self.note("%s to a place %s" % (via, "that is no file the gate knows" if kind != "file" else "computed at run time"), node)
        return ps_word(p)

    def c_copy_item(self, b, node, up, piped):
        if "tosession" in b or "fromsession" in b:
            self.note("`Copy-Item` copies from or to another machine", node)
        val, literal = self.targets(b, up, node, "`Copy-Item`")
        to = self.one_path(b.val("destination"), node, "`Copy-Item`")
        flag = "-r " if b.on("recurse") else ""
        for kind, p in self.file_words(self.narrowed(val, b), literal, lambda w: "cp %s%s %s" % (flag, w, to), node, "`Copy-Item`"):
            if kind not in ("env", "variable"):
                self.note("`Copy-Item` copies a place that is no file (%s)" % kind, node)
            self.note("`Copy-Item` gives a value of `%s:` to another name" % kind, node)
        return [], PsVal(), True

    def c_move_item(self, b, node, up, piped):
        val, literal = self.targets(b, up, node, "`Move-Item`")
        to = self.one_path(b.val("destination"), node, "`Move-Item`")
        if self.file_words(self.narrowed(val, b), literal, lambda w: "mv %s %s" % (w, to), node, "`Move-Item`"):
            self.note("`Move-Item` moves a place that is no file", node)
        return [], PsVal(), True

    def c_rename_item(self, b, node, up, piped):
        val, literal = self.targets(b, up, node, "`Rename-Item`")
        new = b.val("newname") or ps_unknown()
        for i in val.items:
            v = new
            if new.block:
                self.current(PsVal([i], kind="files"))
                v = self.block(new.block[0])
            # (a name computed from the file's own: whatever it is, the file stays in its folder)
            name = v.one or PsText([PsGap()])
            name = PsText([PsGap()]) if any(g.computed for g in name.gaps) else name
            t = i.text
            if name.text is not None and re.search(r"[\\/]", name.text):
                to = name
            elif t is not None:
                to = PsText([ps_parent(t), "/"] + name.parts)
            elif i.files is not None and not i.files.deep:
                to = PsText(i.files.root.parts + ["/"] + name.parts)
            else:
                to = PsText([PsGap(), "/"] + name.parts)
            to = self.one_path(PsVal([to]), node, "`Rename-Item`")
            if self.file_words(PsVal([i], kind=val.kind), literal, lambda w: "mv %s %s" % (w, to), node, "`Rename-Item`"):
                self.note("`Rename-Item` renames a place that is no file", node)
        if not val.items:
            self.file_words(val, literal, lambda w: 'mv %s "$ps_x"' % w, node, "`Rename-Item`")
        return [], PsVal(), True

    def c_invoke_item(self, b, node, up, piped):
        """Opens a page or a picture; a program or a script, it runs."""
        val, literal = self.targets(b, up, node, "`Invoke-Item`")
        if not all(i.text is not None and re.search(r"(?i)([\\/]|(\A|[\\/])[\w-]+|\.(html?|png|jpe?g|gif|svg|pdf|md|txt|json|csv|log))\Z", i.text)
                   for i in val.items):
            self.note("`Invoke-Item` opens a file with its program", node)
        self.file_words(val, literal, lambda w: "open " + w, node, "`Invoke-Item`")
        return [], PsVal(), True

    def c_add_type(self, b, node, up, piped):
        """`-AssemblyName System.Web` loads a part of .NET; the rest compiles code."""
        v = b.val("assemblyname")
        if v is None or not v.known or set(b) - {"assemblyname", "passthru"} or not all(
                re.match(r"(?i)(System|Microsoft|Windows|Presentation|UIAutomation)[\w.]*\Z", i.text) for i in v.items):
            self.note("`Add-Type` compiles or loads code", node)
        return [], ps_unknown("object"), False

    def c_new_item(self, b, node, up, piped, folder=False, via="`New-Item`"):
        base, name = b.val("path"), b.val("name")
        if base is None and name is None:
            self.note("%s without the item it makes" % via, node)
            return [], PsVal(), True
        if name is not None:
            base = PsVal([PsText((i.parts + ["/"] if base is not None else []) + n.parts)
                          for i in (base.items if base is not None else [PsText([])]) for n in name.items], name.many)
        value = b.val("value")
        kind = b.val("itemtype")
        kind = "directory" if folder else (kind.text or "?").lower() if kind is not None else "file"
        if kind in ("symboliclink", "junction", "hardlink") or "link" in kind:
            to = self.path_words(value, True) if value is not None else []
            make = lambda w: "ln %s%s %s" % ("" if kind == "hardlink" else "-s ", " ".join(to) or '"$ps_x"', w)
        elif "directory".startswith(kind) or kind == "container":
            make = lambda w: "mkdir -p " + w
        else:
            self.write_file(base, value if value is not None else PsVal(), via, node, True, True)
            return [], PsVal(base.items, kind="files"), True
        if self.file_words(base, True, make, node, via):
            self.note("%s makes a place that is no file" % via, node)
        return [], PsVal(base.items, kind="files"), True

    def c_mkdir(self, b, node, up, piped):
        for v in b.rest:
            self.file_words(v, True, lambda w: "mkdir -p " + w, node, "`mkdir`")
        return self.c_new_item(b, node, up, piped, True, "`mkdir`")

    def c_set_item(self, b, node, up, piped):
        val, literal = self.targets(b, None, node, "`Set-Item`")
        self.write_file(val, b.val("value") or up, "`Set-Item`", node, literal)
        return [], PsVal(), True

    def c_set_itemproperty(self, b, node, up, piped):
        via = "`%s`" % self.said_as[0]
        val, literal = self.targets(b, up, node, via)
        if self.file_words(val, literal, lambda w: "chmod u+w " + w, node, via):
            self.note("%s changes a place that is no file (the registry, …)" % via, node)
        return [], PsVal(), True

    c_new_itemproperty = c_remove_itemproperty = c_clear_itemproperty = c_copy_itemproperty = c_move_itemproperty = \
        c_rename_itemproperty = c_set_acl = c_set_itemproperty

    def c_expand_archive(self, b, node, up, piped):
        val, literal = self.targets(b, up, node, "`Expand-Archive`")
        src = " ".join(self.path_words(val, literal)) or '"$ps_x"'
        to = b.val("destinationpath")
        if to is None:
            t = val.text
            to = ps_text("./" + re.sub(r"\.zip\Z", "", t.replace("\\", "/").rsplit("/", 1)[-1], flags=re.I)) if t else ps_text(".")
        self.file_words(to, True, lambda w: "unzip %s -d %s" % (src, w), node, "`Expand-Archive`")
        return [], PsVal(), True

    def c_invoke_webrequest(self, b, node, up, piped):
        words = ["curl"]
        how = b.val("method", "custommethod")
        body = b.val("body", "form") or (up if up is not None and "uri" in b else None)
        if how is not None:
            words += ["-X", self.word(PsText([how.text.upper()])) if how.text else '"$ps_x"']
        heads = b.val("headers")
        if heads is not None and heads.table is not None:
            for k, v in sorted(heads.table.items()):
                words += ["-H", self.word(PsText([k + ": "] + ps_joined(v)))]
        if body is not None:
            words += ["-d", self.word(PsText(ps_joined(body))) if body.table is None else '"$ps_x"']
        if "infile" in b:
            words += ["-T"] + (self.path_words(b["infile"], True) or ['"$ps_x"'])[:1]
        for p in ("proxy", "unixsocket"):
            if p in b:
                words += ["-x", self.word(b[p].one or PsText([PsGap()]))]
        uri = b.val("uri") or up
        words += [self.word(i) for i in uri.items] if uri is not None and uri.items else ['"$ps_x"']
        if "outfile" in b:
            label = "`%s`" % self.said_as[0]
            text = " ".join(words)
            if self.file_words(b["outfile"], True, lambda w: "%s -o %s" % (text, w), node, label):
                self.note("%s writes a place that is no file" % label, node)
            return [], PsVal(), True
        return self.entry(" ".join(words), node), ps_unknown("text", many=True), up is not None

    c_invoke_restmethod = c_invoke_webrequest

    # -- where the call stands -------------------------------------------------------------------------
    def c_set_location(self, b, node, up, piped, verb="cd"):
        val = b.val("literalpath", "path")
        val = val if val is not None else up
        self.moved += 1
        if val is None:
            self.say(verb + (" ~" if "stackname" not in b else ' "$ps_x"'), node)
            return [], PsVal(), True
        item = val.one
        if item is None or item.text in ("-", "+") or item.files is not None:
            self.say(verb + ' "$ps_x"', node)
            return [], PsVal(), True
        kind, p = ps_path(item, self.drives, "literalpath" in b)
        if kind != "file":
            self.note("the call moves to a drive that is no folder", node)
            return [], PsVal(), True
        if any(g.computed for g in p.gaps):
            p = PsText([PsGap()])
        self.say("%s %s" % (verb, self.word(p, "literalpath" not in b)), node)
        return [], PsVal(p.parts and [p] or [], kind="files") if b.on("passthru") else PsVal(), True

    def c_push_location(self, b, node, up, piped):
        if b.val("literalpath", "path") is None and up is None:
            return [], PsVal(), True
        return self.c_set_location(b, node, up, piped, "pushd")

    def c_pop_location(self, b, node, up, piped):
        self.moved += 1
        self.say("popd", node)
        return [], PsVal(), True

    def c_get_location(self, b, node, up, piped):
        return self.entry("pwd", node), PsVal([PsText([PsGap(env="PWD")])], kind="files"), False

    def c_new_psdrive(self, b, node, up, piped):
        name, root, how = b.val("name"), b.val("root"), b.val("psprovider")
        if name is None or name.text is None or root is None or root.one is None or how is None or \
                (how.text or "").lower() != "filesystem" or root.computed:
            self.note("a drive of another kind, or one the gate cannot read", node)
            if name is not None and name.text:
                self.drives[name.text.lower()] = None
            return [], PsVal(), True
        item = root.one
        kind, p = ps_path(item, self.drives, True)
        if kind == "file" and p.text is not None and not re.match(r"^(/|[A-Za-z]:)", p.text):
            p = PsText([PsGap(env="PWD"), "/" + p.text])
        self.drives[name.text.lower()] = p if kind == "file" else None
        return [], PsVal(), True

    # -- variables, names ---------------------------------------------------------------------------------
    def c_set_variable(self, b, node, up, piped):
        name = b.val("name")
        val = b.val("value")
        val = val if val is not None else up if up is not None else PsVal()
        if name is None or not name.known:
            self.note("a variable named at run time", node)
            return [], PsVal(), True
        if "option" in b and (b["option"].text or "?").lower() != "none":
            self.note("a variable that keeps its value whatever is assigned to it", node)
        where = self.scope_of(b, node)
        for i in name.items:
            self.assign(where + i.text, val if not b.on("append") else ps_unknown(computed=True), node)
        return [], PsVal(), True

    c_new_variable = c_set_variable

    def scope_of(self, b, node):
        """`-Scope` of a variable or an alias, as the prefix that says the same."""
        t = (b["scope"].text or "?").lower() if "scope" in b else "local"
        if t not in ("global", "script", "local", "0"):
            self.note("a `-Scope` the gate does not follow", node)
        return "global:" if t in ("global", "script") else ""

    def c_get_variable(self, b, node, up, piped):
        t = b["name"].text if "name" in b else None
        if t is None or PS_WILD & set(t):
            return [], ps_unknown("object", many=True, computed="name" in b), True
        v = self.lookup(t)
        return [], v if b.on("valueonly") else PsVal([PsText([PsGap()])], kind="table", table={"value": v, "name": ps_text(t)}), True

    def c_clear_variable(self, args, node, up, piped):
        if len(self.scopes) > 1 and any(a.k == "param" and a.v.lower().startswith("s") for a in args):
            self.note("a `-Scope` the gate does not follow", node)
        for a in args:
            t = self.ev(a).text if a.k != "param" else None
            if t:
                self.scopes[-1][t.lower()] = PsVal()
        return [], PsVal(), True

    c_remove_variable = c_clear_variable

    def c_set_alias(self, b, node, up, piped):
        name, val = b.val("name"), b.val("value")
        if "option" in b:
            self.note("an alias that keeps its meaning whatever is assigned to it", node)
        self.name_alias(name.text if name is not None else None, val if val is not None else ps_unknown(), node,
                        bool(self.scope_of(b, node)))
        return [], PsVal(), True

    c_new_alias = c_set_alias

    def c_get_command(self, b, node, up, piped):
        v = b.val("name")
        if v is None or not v.known or any(PS_WILD & set(i.text) for i in v.items):
            return [], ps_unknown("object", many=True, computed=v is not None), up is not None
        return [], PsVal(v.items, kind="command"), up is not None

    def c_new_object(self, b, node, up, piped):
        if "comobject" in b:
            self.note("a COM object, which may start programs and write files", node)
            return [], ps_unknown("object", computed=True), True
        t = b["typename"].text if "typename" in b else None
        if t is None:
            self.note("an object of a type named at run time", node)
            return [], ps_unknown("object", computed=True), True
        if t.lower() in ("psobject", "pscustomobject", "management.automation.psobject"):
            return [], b.val("property") or ps_unknown("text"), True
        args = b.val("argumentlist")
        vals = [PsVal([i], kind=args.kind) for i in args.items] if args is not None and args.block is None else [args] if args else []
        return [], self.new_object(self.type_name(t), vals, node), True

    # -- running -----------------------------------------------------------------------------------------------
    def c_invoke_expression(self, b, node, up, piped):
        val = b.val("command")
        val = val if val is not None else up if up is not None else ps_unknown()
        if val.block:
            return [], self.run_code(val.block, [], node), True
        if val.known and len(val.items) > 1:
            out = [self.inner_text(PsVal([i]), node, "`Invoke-Expression`") for i in val.items]
            return [], out[-1], True
        return [], self.inner_text(val, node, "`Invoke-Expression`"), True

    def script_file(self, val, args, node):
        """A script run by its path."""
        for i in val.items:
            kind, p = ps_path(i, self.drives, True)
            words = [i2 for v in args for i2 in v.items]
            self.say(" ".join(["pwsh -File", self.word(p)] + [self.word(x) for x in words]), node)
            if p.text is None or kind != "file":
                self.note("a script named at run time is run", node)

    def c_invoke_command(self, b, node, up, piped):
        if any(k in b for k in ("computername", "session", "hostname", "vmname", "vmid", "containerid", "connectionuri")):
            self.note("`Invoke-Command` runs on another machine", node)
        args = b.val("argumentlist")
        vals = [ps_item(i, args.kind) for i in args.items] if args is not None else []
        if "filepath" in b:
            self.script_file(b["filepath"], vals, node)
        v = b.val("scriptblock")
        if v is None:
            return [], ps_unknown("object", many=True), True
        if v.block is None:
            self.note("`Invoke-Command` runs a block the gate cannot read", node)
            return [], ps_unknown("object", many=True), True
        return [], self.run_code(v.block, vals, node, up), True

    def c_start_job(self, b, node, up, piped):
        """A block in a process of its own."""
        self.r.flat = False
        self.raw("( ")
        snap = self.snapshot()
        if "workingdirectory" in b:
            self.say("cd " + self.one_path(b["workingdirectory"], node, "`Start-Job`"), node)
        for k in ("initializationscript", "scriptblock"):
            v = b.val(k)
            if v is not None and v.block:
                args = b.val("argumentlist")
                self.run_code(v.block, [ps_item(i, args.kind) for i in args.items] if args is not None else [], node, up)
            elif v is not None:
                self.note("a job runs a block the gate cannot read", node)
        f = b.val("filepath", "literalpath")
        if f is not None:
            self.script_file(f, [], node)
        self.restore(snap)
        self.raw(": ) ; ")
        return [], ps_unknown("object"), True

    c_start_threadjob = c_start_job

    def c_start_process(self, b, node, up, piped):
        for k, why in (("verb", "asks for another user's rights"), ("credential", "runs as another user"),
                       ("environment", "sets the environment of the program")):
            if k in b and not (k == "verb" and (b[k].text or "").lower() == "open"):
                self.note("`Start-Process` %s" % why, node)
        file = b.val("filepath")
        if file is None:
            self.note("`Start-Process` without its program", node)
            return [], ps_unknown("object"), True
        self.start_program(file, b.val("argumentlist") or PsVal(), b, node, "`Start-Process`")
        return [], ps_unknown("object"), True

    def start_program(self, file, args, b, node, via):
        """A program and the text of its arguments, which Windows splits again."""
        name = file.one
        if name is None or name.text is None or args.many or args.alts and self.pick is None:
            self.note("%s runs a program or arguments computed at run time" % via, node)
            return
        if re.match(r"^[a-z][a-z0-9+.-]+://", name.text, re.I):
            self.say("open " + self.word(name), node)
            return
        parts = []
        for i in args.items:
            parts += ([" "] if parts else []) + i.parts
        tail = ""
        for key, op in (("redirectstandardoutput", " > "), ("redirectstandarderror", " 2> ")):
            if b and key in b:
                tail += op + self.one_path(b[key], node, via)
        where = b.val("workingdirectory") if b else None
        if where is not None:
            self.r.flat = False
            self.raw("( ")
            self.say("cd " + self.one_path(where, node, via), node)
        entries, _, _ = self.native(PsText(name.parts), node, None, items=ps_resplit(parts))
        if entries and tail:
            entries = list(entries) + [tail]
            self.r.flat = False
        self.put(list(entries))
        if where is not None:
            self.raw(": ) ; ")

    def c_import_module(self, b, node, up, piped):
        v = b.val("name", "fullyqualifiedname", "assembly")
        for i in v.items if v is not None else ():
            t = i.text
            if t is None:
                self.note("a module named at run time is loaded", node)
            elif PS_SCRIPT_RE.search(t):
                self.script_file(PsVal([i]), [], node)
            elif re.search(r"[\\/]|\.(psd1|dll|cdxml)\Z", t, re.I):
                self.note("a module is loaded from a file the gate does not read", node)
            else:
                self.say("import-module " + self.word(i), node)
        return [], PsVal(), True

    def c_new_module(self, b, node, up, piped):
        for v in b.values():
            if v.block:
                self.run_code(v.block, [], node, here=True)         # (it exports its functions)
        return [], ps_unknown("object"), True

    def c_trace_command(self, b, node, up, piped):
        for v in b.values():
            if v.block:
                self.run_code(v.block, [], node, up)
        if "filepath" in b:
            self.write_file(b["filepath"], ps_unknown(), "`Trace-Command`", node, append=True)
        return [], ps_unknown("object", many=True), True


# ── cmd ──────────────────────────────────────────────────────────────────────
def cmd_pieces(line):
    """A line of cmd cut at its operators: [("cmd", text) | ("op", "&"|"&&"|"||"|"|") | ("odd", why)]; a `^`
    makes the character after it plain, quotes keep all but themselves."""
    out, buf, q, i, n = [], [], False, 0, len(line)
    while i < n:
        c = line[i]
        if c == '"':
            q = not q
        elif q:
            pass
        elif c == "^":
            i += 1
            if i < n:
                buf.append("\x03" + line[i] if line[i] in '&|<>"()' else line[i])
            i += 1
            continue
        elif c in "&|":
            two = line[i:i + 2]
            op = two if two in ("&&", "||") else c
            if c == "&" and buf and buf[-1] == ">":
                buf.append(c)
                i += 1
                continue
            out += [("cmd", "".join(buf)), ("op", op)]
            buf = []
            i += len(op)
            continue
        elif c in "()":
            out.append(("odd", "a block in parentheses"))
        elif c in "\r\n":
            out += [("cmd", "".join(buf)), ("op", "&")]
            buf = []
            i += 1
            continue
        buf.append(c)
        i += 1
    out.append(("cmd", "".join(buf)))
    return out


def cmd_redirections(text):
    """(the command without its redirections, [(operator, file)])."""
    out, redirs, i, n, q = [], [], 0, len(text), False
    while i < n:
        c = text[i]
        if c == "\x03":
            out.append(text[i + 1:i + 2])
            i += 2
            continue
        if c == '"':
            q = not q
        if q or c not in "<>":
            out.append(c)
            i += 1
            continue
        fd = out.pop() if out and out[-1] in "0123456789" and (len(out) < 2 or out[-2] in " \t") else ""
        op = c
        i += 1
        if text[i:i + 1] == ">":
            op, i = ">>", i + 1
        if text[i:i + 1] == "&":
            i += 2
            redirs.append((fd + ">&", text[i - 1:i]))
            continue
        while i < n and text[i] in " \t":
            i += 1
        buf, quoted = [], False
        while i < n and (quoted or text[i] not in " \t<>"):
            if text[i] == '"':
                quoted = not quoted
            elif text[i] != "\x03":
                buf.append(text[i])
            i += 1
        redirs.append((fd + op, "".join(buf)))
    return "".join(out), redirs


def cmd_words(text):
    """The words of a builtin of cmd: blanks, `,`, `;` and `=` separate, quotes go; `/q` is an option
    wherever it is glued."""
    out, buf, q, has = [], [], False, False
    for c in text + " ":
        if c == '"':
            q, has = not q, True
        elif q or c not in " \t,;=":
            if c == "/" and not q and re.match(r"^/[A-Za-z?-]{1,2}(:\S*)?\Z", "".join(buf)):
                out.append("".join(buf))
                buf = []
            buf.append(c)
        elif buf or has:
            out.append("".join(buf))
            buf, has = [], False
    if q and buf:
        out.append("".join(buf).rstrip())
    return out


def cmd_line(line, tr, node):
    """Says what a line of `cmd` amounts to."""
    line = line.strip()
    if line.startswith('"') and (line.count('"') != 2 or re.search(r"[&<>()@^|]", line) or " " not in line):
        k = line.rfind('"')
        line = line[1:k] + line[k + 1:] if k else line[1:]     # (cmd drops the outer quotes)
    cur = []
    if line.count('"') % 2:
        tr.note("a quote is left open in a line of `cmd`", node)
    if len(line) > 8191:
        return tr.note("a line of `cmd` too long to run", node)
    for kind, text in cmd_pieces(line):
        if kind == "odd":
            tr.note("`cmd` runs %s, which the gate does not follow" % text, node)
        elif kind == "op":
            if text == "|" and cur:
                cur.append(" | ")
            else:
                cmd_done(cur, tr)
                cur = []
        else:
            cur += cmd_command(text, tr, node)
    cmd_done(cur, tr)


def cmd_done(entries, tr):
    """One statement of the line is over."""
    while entries and entries[-1] == " | ":
        entries.pop()
    tr.put(entries)


def cmd_command(text, tr, node, inside=0):
    """One command of a line of `cmd`: what it amounts to."""
    if inside > 8:
        tr.note("commands are nested too deep", node)
        return []
    text, redirs = cmd_redirections(text)
    text = text.strip().lstrip("@").strip()
    entries, words = [], []
    gap = re.compile(r"%([A-Za-z_]\w*)%")
    if "%" in gap.sub("", text) and re.search(r"%[^%\s]+[:%~]|%%|%~?[a-z]*\d|%\*", text, re.I) or "!" in text and "/v" in tr.src.lower():
        tr.note("`cmd` expands a variable the gate cannot follow", node)

    def item(w):
        return PsText([p if k % 2 == 0 else PsGap(env=p.upper()) for k, p in enumerate(gap.split(w))])

    def paths(ws, label, make, literal=False):
        n = len(tr.sink)
        if tr.file_words(PsVal([item(w) for w in ws]), literal, make, node, "`%s`" % label):
            tr.note("`%s` on a place that is no file" % label, node)
        return n
    m = CMD_BUILTIN_RE.match(text)
    if m:
        name = m.group(1).lower()
        rest = text[m.end():]
        ws = cmd_words(rest)
        opts = {w.lower() for w in ws if re.match(r"^/[A-Za-z-]", w)}
        pos = [w for w in ws if not re.match(r"^/[A-Za-z?-]{1,2}(:.*)?\Z", w)]
        if name in ("if", "for", "goto", "path", "assoc", "ftype"):
            tr.note("`cmd` runs `%s`, which the gate does not follow" % name, node)
        elif name in ("call", "start"):
            if name == "start":
                rest = re.sub(r'^\s*"[^"]*"', "", rest)
                rest = re.sub(r"^(\s*/[A-Za-z]+)+(?=\s)", "", rest)
            return cmd_command(rest, tr, node, inside + 1) if rest.strip() else []
        elif name in ("del", "erase"):
            if "/s" in opts:            # (by name, in every folder below)
                found = [(ps_parent(w), re.split(r"[\\/]", w)[-1]) for w in pos] + [(w, "*") for w in pos]
                tr.file_words(PsVal([PsText([PsGap(files=PsFiles(item(d), "*" if x == "*.*" else x, True))]) for d, x in found]),
                              False, lambda w: "rm -f " + w, node, "`%s`" % name)
                pos = []
            pos = [re.sub(r"\*\.\*\Z", "*", w) for w in pos]
            paths(pos, name, lambda w: "rm -f " + w)
            for w in pos:
                paths([w.rstrip("\\/") + "\\*"], name, lambda w: "rm -f " + w)      # (a folder: its files)
        elif name in ("rd", "rmdir"):
            paths(pos, name, lambda w: "rm -rf " + w if "/s" in opts else "rmdir " + w)
        elif name in ("mkdir", "md"):
            paths(pos, name, lambda w: "mkdir -p " + w)
        elif name in ("copy", "move", "ren", "rename"):
            verb = "cp" if name == "copy" else "mv"
            pos = [w for x in pos for w in x.split("+") if w]
            if len(pos) == 1:
                pos.append(".")
            if len(pos) > 1:
                if name in ("ren", "rename"):
                    to = PsText([ps_parent(pos[0]) + "/"] + item(pos[-1]).parts)
                else:
                    to = item(pos[-1])
                to = tr.one_path(PsVal([to]), node, "`%s`" % name)
                if any(w.lower() == "nul" for w in pos[:-1]):
                    tr.say("cp /dev/null " + to, node, name)
                paths(pos[:-1], name, lambda w: "%s %s %s" % (verb, w, to))
        elif name == "mklink":
            if len(pos) > 1:
                to = tr.one_path(PsVal([item(pos[1])]), node, "`mklink`")
                paths(pos[:1], name, lambda w: "ln -s %s %s" % (to, w), True)
        elif name in ("cd", "chdir", "pushd"):
            where = rest.strip().strip('"')
            where = re.sub(r"^/d\s+", "", where, flags=re.I).strip().strip('"')
            if where:
                tr.say("cd " + tr.one_path(PsVal([item(where)]), node, "`cd`"), node)
        elif name == "type":
            entries = [tr.cmd("cat " + " ".join(tr.path_words(PsVal([item(w) for w in pos]), False)), node)]
        elif name == "dir":
            entries = [tr.cmd(" ".join(["ls"] + tr.path_words(PsVal([item(w) for w in pos]), False)), node)]
        elif name == "echo":
            entries = [tr.cmd("echo " + tr.word(item(rest[1:])), node)]
        elif name == "set":
            v = re.match(r'"?([A-Za-z_]\w*)=(.*)\Z', rest.strip(), re.S)
            if v:
                tr.say("export %s=%s" % (v.group(1), tr.word(item(v.group(2)))), node)
            elif rest.strip():
                tr.note("`set` in a line of `cmd` the gate cannot follow", node)
        elif name not in CMD_SILENT:
            tr.note("`cmd` runs `%s`, which the gate does not follow" % name, node)
    elif text:
        parts = [p if k % 2 == 0 else PsGap(env=p.upper()) for k, p in enumerate(gap.split(text))]
        ws = ps_resplit(parts)
        if ws and re.match(r"(?i)^[^\\/:]+\.(bat|cmd)\Z", ws[0].text or ""):
            ws[0] = PsText(["./"] + ws[0].parts, True)      # (`cmd` looks in the folder it stands in first)
        elif ws and re.match(r"[\w-]+\Z", ws[0].text or "") and ws[0].text.lower() not in PS_TOOLS:
            tr.others += tr.native(PsText(["./" + ws[0].text], True), node, None, items=ws[1:])[0]
        if ws:
            got = tr.native(ws[0], node, None, items=ws[1:])
            entries = list(got[0])
    for op, target in redirs:
        if op.endswith("&"):
            words.append("2>&1" if op == "2>&" else "")
        elif op.endswith("<"):
            words.append("< " + tr.one_path(PsVal([item(target)]), node, "a redirection"))
        else:
            words.append("%s %s" % (op.lstrip("1"), tr.one_path(PsVal([item(target)]), node, "a redirection")))
    words = [w for w in words if w]
    if words:
        if not entries:
            entries = [tr.cmd("echo", node)]
        last = entries[-1]
        entries = entries[:-1] + [tr.cmd(last.text + " " + " ".join(words), node, last.label)]
    return entries


# ══ core/hooks/gate/powershell.py ════════════════════════════════════════════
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
# What a command names when what it prints may be the name of a file the gate depends on
PS_GUARDED_RE = re.compile(r"\.claude\b|gate-config\.json|(?:preflight|ship)\.ok|settings(?:\.local)?\.json", re.I)
PS_PARTS = ("begin", "process", "end", "clean")
# Cmdlets that give back what they are given, put another way
PS_REWORKS = {"out-string", "group-object", "compare-object", "get-random", "select-xml", "get-unique", "join-string"}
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
PS_BRANCH_RE = re.compile(r'"?\$?\(\s*(git (?:branch --show-current|rev-parse --abbrev-ref HEAD))\s*\)"?\Z')
# `A; if ($?) { B }`, the only `A && B` of Windows PowerShell 5.1
PS_WENT_RE = re.compile(r"(?i)\s*(\$\?|\$lastexitcode\s+-eq\s+0|0\s+-eq\s+\$lastexitcode)\s*\Z")
PS_SETS_RE = re.compile(r"(cd|pushd|popd|export|unset)\b")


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
            [(w.value, w.dynamic, w.glob) for w in b[0].words] and \
            [(x.op, x.target.value) for x in a[0].redirs] == [(x.op, x.target.value) for x in b[0].redirs]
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
PS_SHARED = set(re.sub(r"/\w+", "", " ".join(PS_COMMON + PS_COMMON_SWITCHES)).lower().split()) - {"whatif", "confirm"}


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
    """The parameter `-name` stands for: its name, an alias, or the start of only one (the cmdlet's own
    before one that every cmdlet has)."""
    low = name.lower()
    if low in spell:
        return spell[low]
    hits = {spell[k] for k in spell if k.startswith(low)}
    own = {h for h in hits if h[0] not in PS_SHARED}
    hits = own or hits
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
        self.odd_joins = re.search(r"\bofs\b", text, re.I) is not None
        self.worked = self.said = self.calls = 0
        self.anchor = None          # the node of the outer text, when an inner text is read
        self.maybe = 0              # branches and loops open around the statement
        self.moved = 0              # how many times the call changed folder
        self.skipped = 0            # `&&`, `||` and `try` open around it: what follows them may not run
        self.tried = []             # for each `try` open: {variable: the values it was given there}
        self.typed = {}             # the variables declared with a type, which later values take
        self.left = []              # (what it leaves, the variables there) of each `return`, `break`… met
        self.leaves = 0             # …and how many were met in all
        self.made = []              # every function defined: the bodies no call reads are read in the end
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

    def work(self, n=1):
        self.worked += n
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
            if self.maybe and PS_SETS_RE.match(line[0].text):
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
        for f in self.made:                 # (it grows: a body may define others)
            if not f[2]:
                # defined and not called by a name the gate follows: read once, its parameters unknown
                f[2] = True
                self.call_block(f[0], f[1], None, f[1])
        return self.r

    def block(self, b, tried=False):
        """The statements of a block, one after the other: what they output."""
        if b.a is not None:
            self.parameters(b.a, [], {}, False)
        out = [self.block(inner) for _, inner in sorted(b.b, key=lambda x: PS_PARTS.index(x[0]))]
        n, before, first, mark = len(self.left), None, 0, len(self.sink)
        for st in b.v:
            if before is None and len(self.left) > n:       # (a `return` or a `break`: the rest may not run)
                before = self.flowed(out)
                self.raw("if :; then ")
                self.maybe += 1
                first = len(self.sink)
            last, mark, moved = mark, len(self.sink), self.moved
            v = self.stmt(st, True) if not self.follows(st, last) else self.do_and(st)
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
        return self.doubtful(full)

    def follows(self, st, last):
        """Is `st` an `if ($?) { … }` right after the one command said since `last`?"""
        if st.k != "if" or len(st.v) != 1 or st.b is not None or self.anchor is not None or len(self.sink) != last + 2:
            return False
        cmd, m = self.sink[last], PS_WENT_RE.match(self.src[st.v[0][0].at:st.v[0][0].end])
        return m is not None and isinstance(cmd, PsCmd) and self.sink[-1] == "; " and (
            m.group(1) == "$?" or not cmd.label and not cmd.name)

    def do_and(self, st):
        self.sink[-1] = " && "
        self.raw("{ ")
        start = self.snapshot()
        v = self.body(st.v[0][1])
        self.raw("}; ")
        self.merge([start, self.snapshot()])
        return self.either([v, PsVal()])

    @staticmethod
    def flowed(out):
        """All that is output, each array undone once (`single` gives the value it makes)."""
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
        if val.alts or val.kind == "files":
            return val
        if any(i.val is not None for i in val.items):       # (one array that is left comes out undone)
            return ps_unknown("object", many=True, computed=True)
        if len(val.items) == 1 and not val.many and not val.block:
            return self.either([self.single(val), PsVal()])
        out = self.doubtful(val)
        return PsVal(val.items + [PsText([PS_CHOICE])], True, val.kind, inner=val.inner) if out is not val and val.spelled else out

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
                scope[name] = self.either_of(vals)
        for name in set().union(*(s[1] for s in snaps)):
            vals = [s[1][name] for s in snaps if name in s[1]]
            if len(vals) == len(snaps):
                self.environ[name] = self.either_of(vals)
            else:
                self.environ[name] = ps_unknown(computed=True)

    def either_of(self, vals):
        return vals[0] if all(v is vals[0] for v in vals) else self.either(vals)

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

    def loop(self, node, turn, what="loop"):
        return self.within(what, lambda: self.turns(node, turn))

    def turns(self, node, turn):
        """A loop's body, `turn()`, run nobody knows how many times: read once as it starts, then once more with
        all that a turn may change unknown, which says what every later turn may do."""
        before = self.snapshot()
        out = [turn()]
        first = self.snapshot()
        changed = {}                # (scope or "env", name) -> what any turn may find there
        names = {(len(self.scopes) - 1, x) for x in self.assigned(node) - {"\0"}}
        for k in range(4):
            for at, name in names | set(self.differences(before, first)):
                seen = [t[name] for t in ((s[1] if at == "env" else s[0][at]) for s in (before, first)) if name in t]
                if seen or (at, name) in changed:
                    changed[at, name] = self.any_of(seen + ([changed[at, name]] if (at, name) in changed else []))
            if not changed:
                break
            self.merge([before, first])
            self.put_back(changed)
            start = self.snapshot()
            out.append(turn())
            first = self.snapshot()
            more = [x for x in self.differences(start, first) if x not in changed or not self.covers(changed[x], x, first)]
            if not more:
                break
            if k == 3:
                self.note("a loop whose variables the gate cannot follow", node[0] if isinstance(node, list) else node)
        self.merge([before, first] + ([start] if changed else []))
        return self.doubtful(self.flowed(out))

    @staticmethod
    def differences(a, b):
        for k, (x, y) in enumerate(list(zip(a[0], b[0])) + [(a[1], b[1])]):
            for name in set(x) | set(y):
                if x.get(name) is not y.get(name) and (name not in x or name not in y or x[name].key() != y[name].key()):
                    yield "env" if k == len(a[0]) else k, name

    def put_back(self, vals):
        for (at, name), v in vals.items():
            (self.environ if at == "env" else self.scopes[at])[name] = v

    def any_of(self, vals):
        """A value that may be any of these, or what a later turn makes of them."""
        if all(v.items and v.items[0].num and len(v.items) == 1 and not v.many and not v.alts for v in vals):
            return self.a_number()
        if any(v.table is not None for v in vals):
            return PsVal([PsText([PsGap()])], kind="table", table={"\0": ps_unknown("object", many=True, computed=True)})
        kinds = {v.kind for v in vals if v.items}
        return ps_unknown(kinds.pop() if len(kinds) == 1 else "object", many=True, computed=any(v.spelled for v in vals))

    def covers(self, top, where, snap):
        """Does the unknown a turn began with stand for what it leaves in this variable?"""
        v = (snap[1] if where[0] == "env" else snap[0][where[0]]).get(where[1])
        if v is None or top.computed or v is top:
            return True
        return bool(v.items and v.items[0].num) if top.items[0].num else v.table is not None if top.table is not None else \
            not v.spelled and v.kind == top.kind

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
        self.raw("while ")
        self.body_of(lambda: self.stmt(cond, True) if cond is not None else None)
        self.raw("do ")

        def turn():
            v = self.body(n.b)
            if step is not None:
                self.stmt(step, True)
            return v
        out = self.loop([x for x in (n.b, step, cond) if x is not None], turn)
        self.raw("done; ")
        return out

    def do_foreach(self, n):
        var, items = n.v
        v = self.stmt(items, True)
        return self.over(v, lambda x: self.assign(var.v, x, n), lambda: self.body(n.b), n.b)

    def over(self, v, give, turn, node, what="loop"):
        """`turn` for each item of `v`, handed over by `give`. `what` ends a turn: `break` and `continue` in a
        loop, `return` in the block of a pipe ("call"), where a `break` ends the loop around the pipe."""
        if v.alts:
            return self.branches([lambda w=w: self.over(w, give, turn, node, what) for w in v.alts], False)
        vals = [ps_item(i, v.kind) for i in v.among or v.items] if v.table is None and not v.block else [v]
        if v.among and self.worked < PS_MAX_WORK // 4:
            # (each turn takes one of them)
            return self.loop(node, lambda: self.branches([lambda x=x: (give(x), turn())[1] for x in vals], False), what)
        cost, leaves = self.said, self.leaves
        outs, ends = [], []
        before = self.snapshot()
        held = {k: self.scopes[-1].get(k) for k in ("_", "psitem")}
        self.raw("while :; do ")
        first = len(self.sink)
        self.maybe += 1
        sure = v.counted or v.table is not None or bool(v.block)
        if not sure and v.kind != "files" and any(x.spelled for x in vals):       # (others, among those it names)
            vals.append(ps_unknown("object" if v.kind == "object" else "text", computed=True))
        for x in vals or [ps_unknown(v.kind)]:
            give(x)
            if not sure and not x.known:
                outs.append(self.loop(node, lambda x=x: (give(x), turn())[1], what))
            else:
                outs.append(self.within(what, turn))
            if self.leaves != leaves:
                ends.append(self.snapshot())        # (a `break`: no turn after this one)
            if self.said - cost > PS_MAX_OUT // 4:
                raise ParseError("a loop over too many values")
        if not vals:
            ends, outs = [before], [] if v.listed else outs         # (`$null` in a pipe is one item, `@()` none)
        if ends:
            self.merge([self.snapshot()] + ends[-PS_MAX_CHOICES * 4:])
            if len(ends) > PS_MAX_CHOICES * 4:
                self.note("a loop with too many ways out", node)
        if give == self.current:
            for k, x in held.items():
                self.scopes[-1].pop(k, None) if x is None else self.scopes[-1].__setitem__(k, x)
        self.maybe -= 1
        if len(self.sink) == first:
            self.raw(":; ")
        self.raw("done; ")
        out = self.flowed(outs)
        return self.doubtful(out) if not sure or ends else out

    def do_switch(self, n):
        v = self.stmt(n.a, True)
        if n.x == "file":
            v = ps_unknown(many=True)
        return self.over(v, self.current, lambda: self.clauses(n), n)

    def clauses(self, n):
        """The clauses of a `switch` for one item: which of them run, when its text and theirs are plain."""
        item = self.scopes[-1]["_"]
        tests = [t.v if t.k == "str" and n.x is None else None for t, _ in n.v]
        plain = None not in tests and len({t.lower() for t in tests}) == len(tests)         # (one of them at most)
        exact = plain and item.text is not None and not item.items[0].num and item.kind == "text" and \
            (item.text + "".join(tests)).isascii()
        outs, hit = [], False
        for test, b in n.v:
            if exact and test.v.lower() != item.text.lower():
                continue
            hit = True
            start = self.snapshot()
            self.raw("if ")

            def cond(test=test):
                t = self.ev(test)
                if t.block:
                    self.run_code(t.block, [], test)
            self.body_of(cond)
            self.raw("then ")
            outs.append(self.body(b))
            self.raw("fi; ")
            if not exact:
                self.merge([start, self.snapshot()])
        if n.b is not None and not (exact and hit):
            start = self.snapshot()
            outs.append(self.body(n.b))
            if not exact:
                self.merge([start, self.snapshot()])
        if exact:
            return outs[0] if outs else PsVal()
        if plain:
            return self.either(outs + ([PsVal()] if n.b is None else []))
        return self.doubtful(self.flowed(outs))

    def do_try(self, n):
        start = self.snapshot()
        self.tried.append({})
        self.skipped += 1
        out = [self.within("try", lambda: self.block(n.b, True))]
        self.skipped -= 1
        after = self.snapshot()
        # it may stop anywhere: a variable holds any of the values it had in it
        self.merge([start, after])
        for name, vals in self.tried.pop().items():
            self.scopes[-1][name] = self.either_of([self.scopes[-1].get(name, vals[0])] + vals)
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
        out = self.either(out) if len(n.b.v) < 2 and not n.b.b else self.doubtful(self.flowed(out))
        return out if n.a is None else self.flowed([out, self.block(n.a)])

    def do_trap(self, n):
        start = self.snapshot()
        out = self.block(n.b)
        self.merge([start, self.snapshot()])
        return self.doubtful(out)

    def do_function(self, n):
        name = n.v.lower()
        name = name.split(":", 1)[1] if name.split(":", 1)[0] in ("global", "script", "local", "private") else name
        self.defines(self.functions, name, [n.a if n.a is not None else n.b.a, n.b, False], n,
                     n.v.lower().startswith(("global:", "script:")))
        return PsVal()

    def defines(self, table, name, what, node, shared=False):
        """A function or an alias from here on, in this scope (`shared`: in all). One that may not be
        made, over a name that is a command already, leaves two meanings: unsure."""
        old = table.get(name)
        if (self.maybe or self.skipped) and (old is not None and old[:2] != what[:2] or old is None and (
                name in PS_TOOLS or name in PS_ALIASES or name in PS_PARAMS or name in PS_QUIET)):
            self.note("`%s` is given another meaning, on a condition" % name, node)
        table[name] = what
        if isinstance(what, list):
            self.made.append(what)
        if shared:
            self.shared[(table is self.aliases, name)] = what

    def define(self, name, val, node):
        """`function:name = { … }`, `Set-Item function:name`."""
        if val.block is None:
            self.note("the function `%s` is given a body the gate cannot read" % name, node)
            return
        b = val.block[0]
        self.defines(self.functions, name.lower().split(":")[-1], [b.a, b, False], node, name.lower().startswith(("global:", "script:")))

    def name_alias(self, name, val, node, shared=False):
        t = val.text
        if t is None or name is None:
            self.note("an alias is given a command the gate cannot read", node)
            return
        self.defines(self.aliases, name.lower(), t, node, shared)

    def do_leave(self, n):
        out = self.stmt(n.a) if n.a is not None and n.v not in ("break", "continue") else PsVal()
        what = {"return": "call", "throw": "try", "exit": None}.get(n.v, "loop")
        self.leaves += 1
        if what and self.inside[what]:              # (else it ends the whole call)
            if len(self.left) > PS_MAX_LEAVES:
                raise ParseError("too many ways out of a body")
            self.left.append(("label" if what == "loop" and n.a is not None else what, self.snapshot()))
        return out if n.v == "return" else PsVal()

    def do_assign(self, n):
        val = self.value(n.b)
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
            if self.type_name(target.v) not in PS_PURE_TYPES and val.kind == "text" and \
                    self.type_name(target.v) not in ("scriptblock", "switch"):
                self.note("a variable with a condition on its values (`[%s]`)" % target.v[:40], node)
            self.give(target.a, self.ev_cast_value(target, val), node)
            if target.a.k == "var":
                self.typed[target.a.v.lower()] = target
        elif k == "array":
            for j, t in enumerate(target.v):
                last = j == len(target.v) - 1
                if not val.counted or val.alts:
                    self.give(t, ps_unknown(val.kind, many=last, computed=val.spelled), node)
                else:
                    self.give(t, self.single(PsVal(val.items[j:] if last else val.items[j:j + 1], kind=val.kind, listed=True)), node)
        elif k == "paren" and target.v.k == "expr":
            self.give(target.v.a, val, node)
        elif k in ("mem", "idx"):
            self.give_member(target, val, node)
        else:
            self.note("an assignment the gate cannot follow", node)

    def ev_cast_value(self, target, val):
        """`[string]$x = …`: the value as that type."""
        name = target.v.lower().replace("system.", "", 1)
        if val.table is not None or val.block and name != "scriptblock" or name in ("object", "psobject", "pscustomobject", "hashtable"):
            return val
        if val.alts:
            return self.either([self.ev_cast_value(target, v) for v in val.alts])
        if name == "string":
            return PsVal([PsText(self.joined(val))])
        if name == "int":
            k = self.number(val.text)
            return ps_text(str(k), True, True) if k is not None else ps_unknown(computed=val.known)
        if name in ("array", "object[]", "string[]"):
            if not val.items and not val.many and not val.listed:
                return val
            return PsVal([PsText(ps_joined(PsVal([i]))) for i in val.items] if name == "string[]" else val.items, val.many, val.kind,
                         inner=val.inner, listed=True)
        if name == "scriptblock":
            return self.code_value(val, target)
        return self.a_number() if name in ("bool", "switch", "datetime") else ps_unknown(many=name.endswith("]"), computed=val.spelled)

    def give_member(self, target, val, node):
        """`$x.a = …`, `$x['a'] = …`: a value of the call's own, or something outside it."""
        base = target.a
        root = base
        while root.k in ("mem", "idx"):
            root = root.a
        key = None
        if target.k == "idx":
            i = self.ev(target.b)
            key = i.text if not i.listed else None
        else:
            key = self.member_name(target)
        self.run_inner(val, node)
        if root.k == "var" and root.v.lower() == "psdefaultparametervalues":
            if re.match(r"(?i)[\w*-]+:encoding\Z", key or "") and val.known:
                return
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
        elif root.k == "var" and v.kind == "data":
            old = self.lookup(root.v)
            self.assign(root.v, ps_unknown("data", many=True, computed=old.computed or val.spelled), node)
        elif base.k == "var" and val.items and v.table is None and v.kind == "text":
            self.assign(base.v, ps_unknown(v.kind, many=v.many, computed=True), node)

    def changed(self, old, new):
        """An array or a hashtable is changed: under every name it has."""
        if old is new:
            return

        def seen(v, depth=0):
            if v is old:
                return new
            if depth < 5 and (v.alts and any(seen(w, depth + 1) is not w for w in v.alts) or any(
                    i.val is not None and seen(i.val, depth + 1) is not i.val for i in v.items)):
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
        start = self.snapshot()
        if n.a.k == "chain" and a[0] == "{ " and all(e in (" && ", " || ", " | ") for e in a[1:-1] if isinstance(e, str)):
            a = a[1:-1]
        b = side(n.b)
        self.merge([start, self.snapshot()])
        out[1] = self.doubtful(out[1])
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
                said = [e.text for e in list(entry) + self.sink if isinstance(e, PsCmd)]
                if any(PS_GUARDED_RE.search(t) for t in said if not t.startswith(("cat ", "test ", "echo ", "printf "))):
                    up = self.marked(up)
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
    def marked(val):
        """What a command that was given `.claude` prints may name a file the gate depends on: `computed`."""
        if val.kind == "files" or val.table is not None or val.block or val.alts:
            return val
        return PsVal([PsText([PsGap(True) if isinstance(p, PsGap) and not p.env else p for p in i.parts], i.bare, False, i.val)
                      for i in val.items], val.many, val.kind, inner=val.inner, listed=val.listed)

    @staticmethod
    def takes_input(entry):
        """Does what the pipeline runs next read its input? (all but the commands the gate itself wrote)"""
        first = next((e for e in entry if isinstance(e, PsCmd)), None)
        return first is not None and first.label is None

    def feeder(self, val):
        """A command that prints `val`: what a program behind the pipe reads."""
        t = val.known and "\n".join(i.text for i in self.undone(val))
        if not isinstance(t, str):
            return "echo " + self.word(PsText(ps_joined(val, "\n")))
        return ("printf '%s\\n' " if "\\" in t else "echo ") + ps_quote(t)

    def undone(self, val, depth=0):
        """The texts of an array, those of the arrays in it too."""
        return [x for i in val.items for x in (self.undone(i.val, depth + 1) if i.val is not None and depth < 9 else [i])]

    def redirected(self, entry, up, el):
        """The redirections of one element."""
        words = []
        for r in el.b:
            if r.v == ">&":
                if r.x in "2*":
                    words.append("2>&1")
                continue
            val = self.ev(r.a)
            item = val.one or PsText(self.joined(val))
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
            item = ps_slashes(item)
            base = PS_EXE_RE.sub("", self.last_name(item)).lower()
            return PsText([base]) if base in PS_TOOLS else item
        t = t.replace("\\", "/")
        stem = PS_EXE_RE.sub("", t)
        base = stem.rsplit("/", 1)[-1].lower()
        if "/" not in t:
            return PsText([stem if base in PS_TOOLS or not t.lower().endswith(".ps1") else "./" + t])
        if base in PS_TOOLS or "/node_modules/.bin/" in "/" + t:
            return PsText([stem])
        kind, p = ps_path(PsText([t]), self.drives)
        return p if kind == "file" else PsText([t])

    @staticmethod
    def last_name(item):
        """What a program is called: the static text behind the last slash, "" when that is not told."""
        t = item.parts[-1] if item.parts and isinstance(item.parts[-1], str) else ""
        t = t.replace("\\", "/")
        return t.rsplit("/", 1)[-1] if "/" in t or len(item.parts) == 1 else ""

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
                if ps_letters(v):
                    self.note("a text is splatted: PowerShell hands over its letters", a)
                for i in v.items:
                    out += i.val.items if i.val is not None and i.val.table is None else [i]
                out += [None] if v.many or any(i.val is not None and i.val.many for i in v.items) else []
                continue
            v = self.ev(a)
            self.run_inner(v, a)
            m = PS_BRANCH_RE.match(self.src[a.at:a.end]) if self.anchor is None and a.k != "var" else None
            if m and not {"git", "git.exe"} & (set(self.functions) | set(self.aliases)):
                out.append(PsText([PsGap(code="$(%s)" % m.group(1))]))
                continue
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
        low = self.last_name(name).lower()
        script = low.endswith(".ps1")
        low = PS_EXE_RE.sub("", low)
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
        if low in ("icacls", "cacls", "takeown", "attrib"):
            return self.permissions(low, items, n)
        if low == "sort" and any(i is not None and re.match(r"(?i)/o(utput)?\Z", i.text or "") for i in items):
            k = next(k for k, i in enumerate(items) if i is not None and re.match(r"(?i)/o(utput)?\Z", i.text or ""))
            items = [PsText(["-o"], True)] + items[k + 1:k + 2] + items[:k] + items[k + 2:]
        if low == "replace" and len(items) > 1:
            prog = PsText(["cp"])
        if low == "fsutil" and len(items) > 2 and items[0] is not None and (items[0].text or "").lower() == "file":
            prog, items = PsText(["touch"]), items[2:3]
        if low in ("robocopy", "xcopy") or low == "certutil" and any(
                i is not None and re.match(r"(?i)^[-/](urlcache|decode|encode)", i.text or "") for i in items):
            self.windows_copy(low, items, n)
        if low == "subst" and items and items[0] is not None and (items[0].text or "").endswith(":"):
            root = items[1] if len(items) > 1 else None
            self.drives[items[0].text[:-1].lower()] = root
        if low in ("setx",):
            self.note("`setx` sets a variable of the user's next shells", n)
        if script:
            items = [PsText(["-File"], True), prog] + items
            prog = PsText(["pwsh"])
        if low == "chcp" and all(i is not None and re.match(r"\d+\Z", i.text or "") for i in items):
            prog = PsText(["true"])
        if low == "tree" and all(i is not None and re.match(r"(?i)/[af]\Z|[^/-]", i.text or "/") for i in items):
            prog, items = PsText(["ls"]), [i for i in items if i.text[0] != "/"]
        if low == "fc" and all(i is not None for i in items):          # (`fc.exe`: `fc` is a cmdlet)
            prog, items = PsText(["diff"]), [i for i in items if not re.match(r"(?i)/([abclntuw]|off(line)?|lb\d+|\d+)\Z", i.text or "")]
        items = [PsText(["/dev/null"]) if i is not None and (i.text or "").lower() == "nul" else i for i in items]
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
        for i in items:
            m = re.match(r"(?i)/(?:uni)?log\+?:(.+)", i.text or "") if i is not None else None
            if m:
                self.write_file(ps_text(m.group(1)), ps_unknown(), "`%s`" % name, n, True)
        if len(pos) < 2 or None in pos[:2]:
            return self.note("`%s` copies files the gate cannot tell" % name, n) if pos else None
        to = pos[-1] if name == "certutil" else pos[1]
        flags = {(i.text or "").lower() for i in items if i is not None}
        src = ps_slashes(pos[0])
        which = [i for i in pos[2:] if i is not None] or [PsText(["*"])]
        froms = [self.word(PsText(src.parts + ["/"] + i.parts), True) for i in which] if name == "robocopy" else [self.word(src)]
        self.file_words(PsVal([to]), True, lambda w: "cp -r %s %s" % (" ".join(froms), w), n, "`%s`" % name)
        if name == "robocopy" and flags & {"/mov", "/move"}:
            self.file_words(PsVal([src] if len(pos) < 3 else [PsText(src.parts + ["/"] + i.parts) for i in which]), len(pos) < 3,
                            lambda w: "rm -r " + w, n, "`%s`" % name)
        if flags & {"/mir", "/purge"}:
            self.file_words(PsVal([to]), True, lambda w: "rm -r " + w, n, "`%s`" % name)
        return None

    def permissions(self, name, items, n):
        """`icacls`, `cacls`, `takeown`, `attrib`: Windows' chmod and chown."""
        flags = [(i.text or "").lower() for i in items if i is not None]
        pos = [i for i in items if i is None or not re.match(r"^(/[A-Za-z]|[+-][A-Za-z]\Z)", i.text or "")]
        changes = any(f[:1] in "+-" and len(f) == 2 for f in flags) if name == "attrib" else name == "takeown" or any(
            f.startswith(("/grant", "/deny", "/reset", "/remove", "/setowner", "/inherit", "/restore", "/setintegrity", "/g", "/p", "/d",
                          "/r", "/e")) for f in flags)
        if None in pos[:1]:
            self.note("`%s` works on files the gate cannot tell" % name, n)
        val = PsVal([i for i in (pos if name == "attrib" else pos[:1]) if i is not None] or [PsText(["*"])])
        self.file_words(val, False, lambda w: ("chmod u+w " if changes else "ls ") + w, n, "`%s`" % name)
        return PS_NO_ENTRY, ps_unknown(many=True), True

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
        k, where = 0, None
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
                    return self.apart(lambda: self.run_code((blocks[0].v, [{}]), [], n)) if where is None else self.note(
                        "another PowerShell runs in another folder", n) or (PS_NO_ENTRY, ps_unknown(), False)
                parts = []
                for r in rest:
                    parts += ([" "] if parts else []) + r.parts
                return self.apart(lambda: self.inner_text(PsVal([PsText(parts)]), n, "another PowerShell", child=True, where=where))
            if len(low) > 1 and "-encodedcommand".startswith(low) or low == "-ec":
                v = items[k + 1] if k + 1 < len(items) else None
                try:
                    code = base64.b64decode(v.text, validate=True).decode("utf-16-le")
                except Exception:
                    self.note("an encoded command the gate cannot decode", n, code=True)
                    return PS_NO_ENTRY, ps_unknown(), False
                return self.apart(lambda: self.inner_text(ps_text(code), n, "another PowerShell", child=True, where=where))
            if low in ("-f", "-fi", "-fil", "-file"):
                return None
            if low == "-wd" or len(low) > 3 and "-workingdirectory".startswith(low):
                where = PsVal(items[k + 1:k + 2]) if items[k + 1:k + 2] != [None] else ps_unknown()
            k += 2 if low in PS_SHELL_VALUED or len(low) > 3 and "-workingdirectory".startswith(low) else 1
        return None

    def inner_text(self, val, node, who, child=False, where=None):
        """PowerShell code in a text: read in place. `child`: in a process of its own, started in `where`."""
        t = val.text
        if t is None:
            self.note("%s runs a text built at run time" % who, node, code=True)
            return ps_unknown("object", many=True, computed=val.computed)
        b, odd = parse_powershell(t)
        if odd:
            self.note("an escape PowerShell 5.1 and 7 read differently", node)
        keep = self.anchor, self.scopes, dict(self.functions), dict(self.aliases)
        self.anchor = self.anchor or node
        n = len(self.r.lines)
        if child:
            self.scopes, self.functions, self.aliases = [{}], {}, {}
            self.raw("( ")
            if where is not None:
                self.say("cd " + self.one_path(where, node, "`-WorkingDirectory`"), node)
        try:
            return self.nested(lambda: self.block(b), node)
        finally:
            if child:
                self.end_child(n)
            self.anchor, self.scopes = keep[0], keep[1]
            if child:
                self.functions, self.aliases = keep[2], keep[3]

    def end_child(self, n):
        """The end of a process of its own, whose commands began at line `n`: what it sets stays in it."""
        self.raw(": ) ; ")
        if any(isinstance(ln[0], PsCmd) and PS_SETS_RE.match(ln[0].text) for ln in self.r.lines[n:]):
            self.r.flat = False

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
        k, where = 0, ""
        while k < len(items) and items[k] is not None and (items[k].text or "").startswith("-"):
            t = items[k].text.lower()
            k += 1
            if t == "--cd" and k < len(items):
                where = "cd %s && " % self.word(items[k] or PsText([PsGap()]))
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
        text = where + " ".join('"%s"' % w.replace('"', '\\"') if re.search(r"\s", w) or not w else w for w in words)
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
        n = len(self.r.lines)
        for line in re.sub(r"\^\r?\n", "", text).splitlines():
            if not re.match(r"[\s@]*(:|rem\b|echo\s+off\b|\Z)", line, re.I):
                cmd_line(line, self, node)
        self.end_child(n)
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
            mine = {k: self.scopes[-1].get(k) for k in ("args", "input")} if here else {}
            if not here:
                self.scopes = self.scopes + [{}]
                self.functions, self.aliases = dict(tables[0]), dict(tables[1])
            try:
                if params is not None:
                    vals = self.parameters(params, vals, named, unknown, up)
                self.scopes[-1]["args"] = ps_unknown(many=True) if unknown else ps_array(vals)
                self.scopes[-1]["input"] = up if up is not None else ps_unknown(many=True)
                keep_a, body.a = body.a, None
                try:
                    return self.block(body) if up is None else self.fed_block(params, body, up)
                finally:
                    body.a = keep_a
            finally:
                for k, v in mine.items():       # (a block run in place gives them back)
                    self.scopes[-1].pop(k, None)
                    self.scopes[-1].update({k: v} if v is not None else {})
                if not here:
                    self.scopes = self.scopes[:-1]
                    self.functions, self.aliases = tables
                    for (alias, name), what in self.shared.items():
                        tables[alias][name] = what
        return self.nested(lambda: self.within("call", run), node)

    def fed_block(self, params, body, up):
        """A body that reads the pipe: `begin`, then `process` for each item, then `end`."""
        parts = dict(body.b)
        fed = [(p[0].lower(), p[2]) for p in params or () if "pipeline" in p[2]]

        def give(x):
            self.current(x)
            self.scopes[-1]["input"] = x
            for name, attrs in fed:
                got = x if "bypropertyname" not in attrs else x.table[name] if x.table is not None and name in x.table and \
                    "\0" not in x.table else ps_unknown(x.kind if x.kind == "files" else "object", many=True, computed=x.spelled)
                self.scopes[-1][name] = self.typed_as(got, attrs)
        outs = [self.block(parts["begin"])] if "begin" in parts else []
        if "process" in parts:
            outs.append(self.over(up, give, lambda: self.body(parts["process"]), parts["process"], "call"))
        elif not parts and self.uses_item(body):
            self.over(up, give, lambda: self.body(body), body, "call")      # (`$_` where there is none: read as if)
        if not up.many and not up.alts and up.items:
            give(ps_item(up.items[-1], up.kind))                    # (after the pipe, a parameter keeps its last item)
        elif up.items or up.many:
            give(ps_unknown("object", many=True, computed=up.spelled))
        self.scopes[-1]["input"] = up
        self.scopes[-1]["_"] = self.scopes[-1]["psitem"] = ps_unknown("object", computed=up.spelled)
        outs += [self.block(parts[k]) for k in ("end", "clean") if k in parts]
        if not parts:
            outs.append(self.block(body))
        return self.flowed(outs)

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
                    if ps_letters(v):
                        self.note("a text is splatted: PowerShell hands over its letters", a)
                    vals += [ps_item(i, v.kind) for i in v.items]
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
                v = self.ev(default) if default is not None else PsVal()        # (then `fed_block` gives it each item)
            elif PS_SWITCH_RE.search(attrs):
                v = ps_unknown() if unknown else ps_text("False")
            elif vals and "valuefromremaining" in attrs:
                # (a lone array: that array, or an array of it, by PowerShell's version)
                v, vals = ps_array(vals) if not any(x.listed or x.many for x in vals) else ps_unknown("object", many=True, computed=True), []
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
            self.scopes[-1][last] = self.either([v, ps_array([v] + vals)])
        return vals

    def typed_as(self, v, attrs):
        """A value given to a parameter declared `[int]`, `[string]`…"""
        kinds = set(PS_TYPE_RE.findall(attrs))
        if v.kind != "text" or v.alts or not v.items or v.text is None and not v.known and "[]" not in attrs:
            return v
        if "array" in kinds or "[]" in attrs:
            return PsVal([PsText(ps_joined(PsVal([i]))) for i in v.items] if "string" in attrs else v.items, v.many, listed=True)
        if kinds & PS_NUMBERS:
            k = self.number(v.text)
            return ps_text(str(k), True, True) if k is not None and kinds & {"int", "int32", "long", "int64"} else ps_unknown(computed=True)
        if "string" in kinds:
            return PsVal([PsText(self.joined(v))])
        return ps_unknown() if kinds & {"bool", "boolean"} else v

    def per_item(self, val, block, node):
        """`$x | ForEach-Object { … }`, `.ForEach({ … })`."""
        body, _ = block
        if body.a is not None or body.b:
            return self.doubtful(self.call_block(body.a, body, [], node, val, True, False))
        return self.nested(lambda: self.over(val, self.current, lambda: self.body(body), body, "call"), node)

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
                    loose += [ps_item(i, v.kind) for i in v.items]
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
        vals, k, far = [], 0, name in PS_REACH
        for a in args:
            if a.k == "param":
                far = far or len(a.v) > 1 and any(p.startswith(a.v.lower()) for p in PS_HOST_PARAMS)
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
        if far and not (vals and any(PS_LOCAL_RE.match(v.text or "") for v in vals) and up is None and all(
                re.match(r"(?i)(\d+|true|false|quiet|detailed)\Z", v.text or "") or PS_LOCAL_RE.match(v.text or "") for v in vals)):
            words = [self.word(i) for v in vals if not v.block for i in v.items]
            self.say(" ".join(["ping"] + (words or ['"$ps_x"'])), n, self.title(name), name, self.pattern_words(name, args))
        if name == "get-filehash":
            v = up if up is not None else vals[0] if vals else PsVal()
            return [self.cmd("cat " + " ".join(self.path_words(v, False) or ['"$ps_x"']), n, None, name)], PsVal(v.items, v.many, "files"), \
                up is not None
        if name in PS_READ_FILES and vals and vals[0].items and vals[0].kind != "block":
            w = self.path_words(vals[0], False)
            return [self.cmd("cat " + " ".join(w or ['"$ps_x"']), n, None, name, self.pattern_words(name, args))], \
                ps_unknown("object" if name != "import-csv" else "text", many=True), False
        entry = [self.cmd("cat", n, self.title(name), name, self.pattern_words(name, args))] if piped else PS_NO_ENTRY
        src = up if up is not None else vals[0] if vals else None
        if name == "convertto-json":
            return entry, PsVal([PsText(["{", PsGap()])]) if src is not None and (src.table is not None or src.kind != "text") \
                else ps_unknown(computed=src is not None and src.known), False
        if name.startswith(("convertfrom-", "convertto-")) or name in PS_REWORKS:
            return entry, ps_unknown("text" if name == "out-string" else "object", many=True, computed=src is not None and (
                src.spelled or src.kind == "files" and name == "group-object")) if name != "convertfrom-json" else ps_unknown(
                    "data", many=True, computed=src is not None and src.spelled), False
        if name in ("write-error", "write-warning", "write-verbose", "write-debug", "write-progress", "write-information",
                    "out-default", "out-host", "start-sleep", "clear-host", "set-strictmode"):
            return entry, PsVal(), False
        if up is not None and name in ("sort-object", "get-unique"):
            return entry, self.fewer(up), False
        return entry, ps_unknown("text" if name in ("get-date", "get-random") else "object", many=True,
                                 computed=up is not None and up.spelled and name != "measure-object"), False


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
'''


# ══ core/hooks/gate/pscalls.py ═══════════════════════════════════════════════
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


# ══ core/hooks/gate/executors.py ═════════════════════════════════════════════
LUA_RE = re.compile(r"^lua(jit|u)?[0-9.-]*$")
R_NAMES = {"rscript", "r"}
POWERSHELLS = {"pwsh", "powershell", "pwsh-preview"}
MAKES = {"make", "gmake", "gnumake"}
APPLE_RUN_RE = re.compile(r"\b(do\s+shell\s+script|do\s+script|write\s+text|run\s+script|load\s+script)\b[ \t]*"
                          r"(?:(\"(?:[^\"\\]|\\.)*\")[ \t]*(&)?)?", re.I)
JXA_CALL_RE = re.compile(r"\b(?:doShellScript|doScript)\s*\(\s*(?:'((?:[^'\\]|\\.)*)'|\"((?:[^\"\\]|\\.)*)\")\s*[,)]")
JXA_RUN_RE = re.compile(r"\b(?:doShellScript|doScript)\b|NSTask")
# The options of pwsh that take a value
PS_VALUED = {"-executionpolicy", "-ex", "-ep", "-inputformat", "-outputformat", "-windowstyle", "-w", "-workingdirectory",
             "-wd", "-configurationname", "-configurationfile", "-custompipename", "-settingsfile", "-version"}
MAKE_VAR_RE = re.compile(r"\$\(([A-Za-z_][\w.-]*)\)|\$\{([A-Za-z_][\w.-]*)\}|\$([@<^?*+%A-Za-z])")
AT_SPEC = OptSpec("l d r c m M v V b B k f= q= t=", abbrev=False)


def ps_decoded(w):
    """The code of `-EncodedCommand` (base64 of UTF-16), None when it is not known."""
    try:
        return None if w.dynamic else base64.b64decode(w.value, validate=True).decode("utf-16-le")
    except ValueError:
        return None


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
        """`pwsh -Command …`, `-EncodedCommand …`: judged like a PowerShell call (pscalls.py).
        `-File x.ps1`: like any script."""
        args, k = inv.args, 0
        while k < len(args):
            w = args[k]
            v = (w.head if w.dynamic else w.value).lower()
            v = "-" + v.lstrip("-/") if v[:1] == "-" or (v[:1] == "/" and v[1:].isalpha() and len(v) < 5) else v
            if v[:1] != "-":
                if inv.name == "powershell" and not v.endswith(".ps1"):
                    self.powershell_words(args[k:], seg, state, depth)
                else:
                    self.interp_file(inv.name, "ps", w, state, depth)
                return
            if v == "-" or v in ("-command", "-c", "-commandwithargs", "-cwa"):
                rest = args[k + 1:]
                if v == "-" or not rest or rest[0].value == "-":
                    break
                self.powershell_words(rest, seg, state, depth)
                return
            if v in ("-file", "-f"):
                if k + 1 < len(args) and args[k + 1].value != "-":
                    self.interp_file(inv.name, "ps", args[k + 1], state, depth)
                    return
                break
            if len(v) > 1 and "-encodedcommand".startswith(v) or v == "-ec":
                code = ps_decoded(args[k + 1]) if k + 1 < len(args) else None
                if code is None:
                    self.opaque("`%s` runs an encoded command the gate cannot decode" % inv.name, seg.text)
                else:
                    self.powershell_words([static_word(code)], seg, state, depth)
                return
            if v == "-wd" or len(v) > 3 and "-workingdirectory".startswith(v):
                state = self.child_of(state, args[k + 1] if k + 1 < len(args) else None)
                k += 2
                continue
            if v in ("-help", "-h", "-?") or (v in ("-version", "-v") and inv.name != "powershell"):
                return
            k += 2 if v in PS_VALUED else 1
        src = self.descriptors(seg, state).get("0")
        if src is not None:
            text = src.text if src.text is not None else self.source_text(src, state)
            if text is None:
                self.opaque("`%s` runs what its input holds" % inv.name, src.raw)
            else:
                self.powershell_words([static_word(text)], seg, state, depth)

    def child_of(self, state, w):
        """The state of a process started in the folder `w`."""
        state = state.copy()
        d = None if w is None else self.classify_dynamic_dir(w, state) if w.dynamic else os.path.join(state.cwd or "/", expand_home(w.value))
        if d is None or not os.path.isdir(d) or not (os.path.isabs(d) and (state.cwd_known or os.path.isabs(expand_home(w.value)))):
            state.cwd_known = False
        else:
            state.cwd, state.cwd_known = os.path.realpath(d), True
        return state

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


# ══ core/hooks/gate/hostapi.py ═══════════════════════════════════════════════
# (every option of theirs that takes a value, so that no value is read as a URL)
CURL_SPEC = OptSpec("""X|request= d|data= data-raw= data-binary= data-ascii= data-urlencode= json= F|form=
form-string= G|get I|head T|upload-file= K|config= url= url-query= H|header= u|user= A|user-agent= e|referer=
b|cookie= c|cookie-jar= D|dump-header= o|output= output-dir= w|write-out= m|max-time= connect-timeout= retry=
retry-delay= retry-max-time= max-redirs= x|proxy= U|proxy-user= proxy-header= noproxy= preproxy= E|cert= key=
cert-type= key-type= cacert= capath= pinnedpubkey= ciphers= tls-max= r|range= C|continue-at= Y|speed-limit=
y|speed-time= z|time-cond= Q|quote= P|ftp-port= t|telnet-option= limit-rate= rate= resolve= connect-to= interface=
local-port= dns-servers= unix-socket= abstract-unix-socket= trace= trace-ascii= stderr= etag-save= etag-compare=
hsts= alt-svc= libcurl= oauth2-bearer= aws-sigv4= max-filesize= parallel-max= expect100-timeout= keepalive-time=
socks5= socks5-hostname= socks4= socks4a= doh-url= variable= proto= proto-default= proto-redir= netrc-file=
request-target= s|silent S|show-error L|location location-trusted f|fail fail-with-body fail-early i|include
O|remote-name remote-name-all J|remote-header-name k|insecure v|verbose g|globoff a|append j l M n|netrc N|no-buffer
p q|disable R|remote-time Z|parallel compressed http1.0 http1.1 http2 http3 no-progress-meter progress-bar
retry-all-errors retry-connrefused create-dirs ssl-reqd anyauth basic digest negotiate 0 1 2 3 4|ipv4 6|ipv6 #
post301 post302 post303 raw tcp-nodelay path-as-is next""")
WGET_SPEC = OptSpec("""method= post-data= post-file= body-data= body-file= header= O|output-document= o|output-file=
a|append-output= P|directory-prefix= save-cookies= load-cookies= warc-file= e|execute= t|tries= T|timeout= w|wait=
Q|quota= U|user-agent= l|level= A|accept= R|reject= D|domains= I|include-directories= X|exclude-directories=
B|base= i|input-file= user= password= http-user= http-password= referer= max-redirect= limit-rate= config= bind-address=
ca-certificate= certificate= private-key= secure-protocol= progress= retry-on-http-error= waitretry= S|server-response
q|quiet v|verbose d|debug c|continue N|timestamping r|recursive k|convert-links p|page-requisites m|mirror
b|background F x E H L K n 4 6 content-on-error no-check-certificate content-disposition show-progress""")
HOST_URL_RE = re.compile(r"^(?:https?://)?(?:[^/@\s]*@)?([A-Za-z0-9.-]+)(?::\d+)?(/.*)$", re.I | re.S)
LOCAL_HOST_RE = re.compile(r"^(localhost|127\.[\d.]+|0\.0\.0\.0)$", re.I)
# a route of the API behind a host in a variable (`"$API/repos/o/r/pulls/1/merge"`)
HOST_ROUTE_RE = re.compile(r"^\x00(/repos/[^/]+/[^/]+/(?:git/refs|merges|pulls/[^/]+/merge|branches/|rulesets)\b.*)$", re.S)
CURL_DATA = ("--data", "--data-raw", "--data-binary", "--data-ascii", "--data-urlencode", "--json", "--form", "--form-string")
WGET_DATA = ("--post-data", "--body-data")
WGET_FILES = ("--post-file", "--body-file")
# hub's own commands: every other one is git's
HUB_OWN = set("""api browse ci-status compare create delete fork gist issue pr pull-request release sync
alias help version""".split())


def config_options(text):
    """The options of a curl config file as command-line words: `url = "x"`, `-o x`, `output: x`,
    `insecure`."""
    out = []
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        m = re.match(r"^(-{0,2}[A-Za-z0-9][\w.-]*)(?:\s*[=:]\s*|\s+|$)(.*)$", line)
        if not m:
            continue
        opt, val = m.group(1), m.group(2).strip()
        q = re.match(r'^"((?:[^"\\]|\\.)*)"', val)
        if q:
            val = re.sub(r"\\(.)", lambda e: {"n": "\n", "t": "\t", "r": "\r", "v": "\v"}.get(e.group(1), e.group(1)),
                         q.group(1))
        elif val:
            val = val.split()[0]
        out.append(static_word(opt if opt.startswith("-") else "--" + opt))
        if val or q:
            out.append(static_word(val))
    return out


def body_fields(words):
    """The words `gh api` would be given for the body of a request (`-f name=value`): a JSON
    object field by field, a form as it is; `--input` when a part of it cannot be read."""
    out = []
    for w in words:
        v = w.value
        if v.startswith("@") or (w.dynamic and not v.strip(DYN + " \n")):
            out += [static_word("--input"), static_word("-")]
            continue
        try:
            obj = None if w.dynamic else json.loads(v)
        except ValueError:
            obj = None
        if isinstance(obj, dict):
            pairs = ["%s=%s" % (k, x if isinstance(x, str) else json.dumps(x)) for k, x in obj.items()]
        elif v.lstrip()[:1] in ("{", "["):
            pairs = ["%s=%s" % p for p in re.findall(r"\"([\w-]+)\"\s*:\s*\"?((?:[^\"\\,}]|\\.)*)", v)]
            out += [static_word("--input"), static_word("-")]
        else:
            pairs = v.split("&")
        for p in pairs:
            f = static_word(p)
            f.dynamic = DYN in p
            out += [static_word("-f"), f]
    return out


def written_options(o, but=()):
    """The options read into `o` as command-line words again, those of `but` left out."""
    out = []
    for name in sorted(o.flags):
        if name in but:
            continue
        vals = o.values.get(name)
        out += [x for v in vals for x in (static_word(name), v)] if vals else [static_word(name)]
    return out


class HostApi(object):
    def host_api(self, inv, seg, state, depth):
        if inv.name == "curl":
            self.curl_config(inv, seg, state, depth)
        if inv.name in ("curl", "wget"):
            self.host_request(inv, seg, state)

    def curl_config(self, inv, seg, state, depth):
        """`curl -K <file>`: the options the file holds, judged with those of the command."""
        o = read_options(inv.args, CURL_SPEC)
        for w in o.values.get("--config", ()):
            if w.dynamic:
                known = self.known_words(w, state)
                if known is None or len(known) != 1:
                    self.opaque("`curl -K` reads its options from a file computed at run time", w.raw)
                    continue
                w = known[0]
            m = re.match(r"^/(?:dev|proc/self)/fd/(\d+)$", w.value)
            text = None
            if w.value == "-" or w.value in STDIN_FILES or m:
                src = self.descriptors(seg, state).get(m.group(1) if m else "0")
                if src is None:
                    continue
                text = src.text if src.text is not None else self.source_text(src, state)
                w = src.file if text is None and src.file is not None else w
                if text is None and src.file is None:
                    self.opaque("`curl -K` reads its options from an input built at run time", src.raw)
                    continue
            if text is None:
                text = state.chain.contents.get(self.written_key(w, state))
                if text is None and self.was_written(w, state):
                    self.opaque("`curl -K` reads its options from a file written earlier in this same "
                                "command", w.value)
                    continue
            if text is None:
                try:
                    with open(self.path_key(w, state), "r", encoding="utf-8", errors="replace") as fh:
                        text = fh.read(65536)
                except OSError:
                    continue
            words = config_options(text)
            if any(x.value in ("-K", "--config") for x in words):
                self.opaque("`curl -K` reads a file that names another one", w.value)
                words = [x for x in words if x.value not in ("-K", "--config")]
            self.synthetic([static_word("curl")] + written_options(o, ("--config",)) + words + o.positionals, seg,
                           state, depth)

    def host_request(self, inv, seg, state):
        """`curl -X DELETE https://api.github.com/repos/o/r/git/refs/heads/main` is `gh api -X
        DELETE repos/o/r/git/refs/heads/main`: the same floor, the same answers."""
        o = read_options(inv.args, CURL_SPEC if inv.name == "curl" else WGET_SPEC)
        curl = inv.name == "curl"
        data = [w for opt in (CURL_DATA if curl else WGET_DATA) for w in o.values.get(opt, ())]
        data += [static_word("@") for opt in WGET_FILES if not curl for _ in o.values.get(opt, ())]
        method = o.value("--request" if curl else "--method")
        if method is not None and method.dynamic:
            method = (self.known_words(method, state) or [method])[0]
        if method is None:
            method = static_word("GET" if o.has("--get") else "HEAD" if curl and o.has("--head") else
                                 "POST" if data else "PUT" if o.has("--upload-file") else "GET")
        if o.has("--get"):
            data = []
        if not method.dynamic and method.value.upper() in ("GET", "HEAD") and not data:
            return
        fields = body_fields([x for w in data for x in (self.known_words(w, state) or [w] if w.dynamic else [w])])
        if o.has("--upload-file"):
            fields += [static_word("--input"), static_word("-")]
        for u in o.positionals + o.values.get("--url", []):
            for w in (self.known_words(u, state) or [u]) if u.dynamic else [u]:
                route = HOST_ROUTE_RE.match(w.value)
                m = HOST_URL_RE.match("api.github.com" + route.group(1) if route else w.value)
                if not m or DYN in m.group(1) or LOCAL_HOST_RE.match(m.group(1)):
                    continue
                host, path = m.group(1).lower(), m.group(2)
                tool = "gh"
                if host == "api.github.com":
                    pass
                elif re.match(r"^/api/(v3/|graphql\b)", path) and not path.startswith("/api/graphql/"):
                    path = re.sub(r"^/api(/v3)?", "", path)
                elif path.startswith("/api/v4/projects/"):
                    tool, path = "glab", path[len("/api/v4"):]
                else:
                    continue
                # (curl's own `{a}` and `[a-a]`, `/../` and `//`: the route the host gets)
                path = re.sub(r"\{([^{},]*)\}|\[(.)-\2\]", lambda g: g.group(1) or g.group(2) or "", path)
                head, q, query = path.partition("?")
                ep = static_word(posixpath.normpath(re.sub(r"/{2,}", "/", head)).lstrip("/") + q + query)
                ep.dynamic = DYN in ep.value
                ep.raw = w.raw
                call = type(inv)(tool, [static_word("api"), static_word("-X"), method, ep] + fields, seg)
                n = len(self.findings)
                self.default_floor(call, state, False)
                self.findings[n:] = [(lv, re.sub(r"`(gh|glab) api", "`%s`, like `%s api" % (inv.name, tool), why))
                                     for lv, why in self.findings[n:]]

    def hub_words(self, args):
        """`hub` is git with commands of its own: ("git"|"gh"|None, words) for the command it
        stands for (`hub push -f`, `hub api …`, `hub pull-request`)."""
        k = next((i for i, w in enumerate(args) if w.dynamic or not w.value.startswith("-")), None)
        sub = args[k].value if k is not None and not args[k].dynamic else None
        if sub == "api":                # (its `-t` is a flag, gh's takes a value)
            return "gh", [w for w in args[k:] if w.dynamic or w.value not in ("-t", "--flat")]
        if sub == "delete":
            return "gh", [static_word("repo")] + args[k:]
        if sub == "pull-request":
            swap = {"-b": "-B", "-h": "-H", "-p": "--fill"}
            return "gh", [static_word("pr"), static_word("create")] + [
                static_word(swap[w.value]) if not w.dynamic and w.value in swap else w for w in args[k + 1:]]
        return (None, args) if sub in HUB_OWN else ("git", args)


# ══ core/hooks/gate/landings.py ══════════════════════════════════════════════
# a path computed at run time that ends in that folder, or in a name right inside `.claude`
GATE_FOLDER_RE = re.compile(r"(?:^|[/\\\x00])\.claude(?:[/\\](?:hooks|\x00))?[/\\]*$", re.I)
SUBMODULE_ADD_SPEC = OptSpec("b|branch= f|force name= reference= depth= q|quiet progress ref-format=")
INIT_SPEC = OptSpec("b|initial-branch= template= separate-git-dir= object-format= ref-format= shared? bare q|quiet")
PAX_SPEC = OptSpec("r w a c d i k l n t u v z X H L P 0 b= B= f= o= p= s= x= E= G= T= U=", abbrev=False)
CPIO_SPEC = OptSpec("p|pass-through i|extract o|create d|make-directories m u v a l L 0 A B c t f n r s S b "
                    "D|directory= F|file= I= O= H|format= C= E|pattern-file= M= R|owner= quiet null", abbrev=False)
SEVEN_ZIPS = {"7z", "7za", "7zr", "7zz", "p7zip"}


class Landings(object):
    def landings(self, inv, state):
        """What `inv` fills with files of its own."""
        if inv.git is not None:
            self.git_lands(inv, state)
        elif inv.name in SEVEN_ZIPS or inv.name in ("pax", "cpio", "gcpio", "bsdcpio", "unrar", "unar"):
            self.unpacks(inv, state)
        elif inv.name in ("tar", "bsdtar", "gtar"):
            self.renamed_members(inv.name, inv.args)

    def lands_in(self, via, w, state, relocated=False, base=None):
        """`via` fills the folder `w`: refused on a file the gate depends on, asked in the
        folder that holds some (`.claude/hooks`) — not in one beside them (`.claude/worktrees/x`)."""
        if w.dynamic and self.known_words(w, state) is None:
            if GATE_FOLDER_RE.search(w.value):
                self.ask("%s writes into `%s`, computed at run time, which may be a folder that holds files "
                         "the Cohorte gate depends on — confirm" % (via, w.raw))
            return
        for k in (self.known_words(w, state) or []) if w.dynamic else [w]:
            p = self.core_place(k, state, relocated, base)
            if not p or p == "suspect":
                continue
            if self.ctx.is_protected(p, True):
                self.check_path(static_word(p), state, "write", via, owner=False)
            elif any(self.ctx.same(os.path.dirname(q), p) for q in self.ctx.delete_protected):
                self.ask("%s writes into `%s`, the folder that holds files the Cohorte gate depends on "
                         "— confirm" % (via, w.raw))

    def git_lands(self, inv, state):
        """`git worktree add`, `git init`, `git clone` and `git submodule add` into that folder."""
        g = inv.git
        a, first = g.args, g.args[0].value if g.args and not g.args[0].dynamic else None
        dest = []
        if g.sub == "worktree" and first == "add":
            dest = read_options(a[1:], WORKTREE_ADD_SPEC).positionals[:1]
        elif g.sub == "worktree" and first == "move":
            dest = [w for w in a[1:] if not is_flag_word(w)][1:2]
        elif g.sub == "submodule":
            k = next((i for i, w in enumerate(a) if not w.dynamic and w.value == "add"), None)
            if k is not None:
                dest = read_options(a[k + 1:], SUBMODULE_ADD_SPEC).positionals[1:2]
        elif g.sub == "clone":
            pos = [w for w in a if not is_flag_word(w)]
            dest = pos[-1:] if len(pos) > 1 else []
        elif g.sub == "init":
            o = read_options(a, INIT_SPEC)
            dest = (o.positionals[:1] or [static_word(".")]) + o.values.get("--separate-git-dir", [])
        base = state.cwd if state.cwd_known else None
        for opt, w in g.places:             # (`git -C .claude submodule add … hooks`)
            p = self.core_place(w, state, base is None, base) if opt == "-C" else None
            base = p if p != "suspect" else None
        for w in dest:
            self.lands_in("`git %s`" % g.sub, w, state, base is None, base)

    def renamed_members(self, name, args):
        """`tar --transform 's,^,.claude/hooks/,'`, `pax -s`: members written under a name of
        the gate's folder."""
        for k, w in enumerate(args):
            h = w.head if w.dynamic else w.value
            t = None
            if h.startswith(("--transform=", "--xform=")) or re.match(r"^-s.", h):
                t = w.value
            elif h in ("--transform", "--xform", "-s") and k + 1 < len(args):
                t = args[k + 1].value
            if t and re.search(r"\.claude(/+(hooks/*)?)?([^\w/-]|$|/*settings|/*gate|/*profile|/*pipeline)", t, re.I):
                self.ask("`%s` renames what it unpacks into `.claude/`, the folder that holds files the "
                         "Cohorte gate depends on — confirm" % name)
                return

    def unpacks(self, inv, state):
        """7-Zip by its other names, pax, `cpio -p`, unrar, unar: the folder they fill."""
        name, args = inv.name, inv.args
        via = "`%s`" % name
        if name in SEVEN_ZIPS:
            if name != "7z":                    # (protect.py reads `7z` itself)
                self.extract_targets("7z", args, state, False)
            verb = args[0].value if args and not args[0].dynamic else ""
            pos = [w for w in args[1:] if w.dynamic or not w.value.startswith("-")]
            if verb in ("a", "u", "d", "rn") and pos:
                self.check_path(pos[0], state, "write", via)
            return
        if name in ("unrar", "unar"):
            pos = [w for w in args if w.dynamic or not w.value.startswith("-")]
            if name == "unar":
                k = next((i for i, w in enumerate(args) if w.value in ("-o", "-output-directory")), None)
                dest = args[k + 1:k + 2] if k is not None else [static_word(".")]
            elif pos and pos[0].value in ("x", "e"):
                dest = pos[-1:] if len(pos) > 2 else [static_word(".")]
            else:
                return
            self.fills(via, dest, state)
            return
        o = read_options(args, PAX_SPEC if name == "pax" else CPIO_SPEC)
        pos = o.positionals
        if name == "pax":
            if o.has("-r") and o.has("-w"):
                self.fills(via, pos[-1:], state)
                for s in pos[:-1]:
                    if not s.dynamic and not pos[-1].dynamic and not s.glob:
                        self.check_path(static_word(pos[-1].value.rstrip("/") + "/" + s.value), state, "write", via,
                                        owner=False)
            elif o.has("-r"):
                self.renamed_members(name, args)
                self.fills(via, [static_word(".")], state)
            elif o.has("-w"):
                for w in o.values.get("-f", ()):
                    self.check_path(w, state, "write", via)
        elif o.has("--pass-through"):
            self.fills(via, pos[-1:], state)
        else:
            if name != "cpio":
                self.extract_targets("cpio", args, state, False)
            for w in o.values.get("-O", []) + (o.values.get("--file", []) if o.has("--create") else []):
                self.check_path(w, state, "write", via)

    def fills(self, via, dest, state):
        for d in dest:
            self.check_core(d, state, via, False, into=True)
            self.lands_in(via, d, state)
            self.remember_written(d, state)


# ══ core/hooks/gate/analyze.py ═══════════════════════════════════════════════
MAX_DEPTH = 6
# ── what the later words of a command may run (follow_words) ──────────────────
# Commands whose arguments are data: nothing after them is a command to run.
ARGS_ARE_DATA = READ_ONLY | set("""git gh glab cohorte man help type hash set export declare typeset
local readonly unset read pgrep pkill killall kill whereis""".split())
# Commands that run what they are given, each followed in its own way (indirect.py).
FOLLOWED = SHELLS | SCRIPT_INTERPS | set("""eval source . xargs find watch su runuser trap alias ssh
mosh preflight.sh verify-run.sh kanban-move.sh preflight.cjs verify-run.cjs kanban-move.cjs npx bunx pnpx uvx npm pnpm yarn bun uv poetry pipenv
rye pdm hatch bundle cross-env env-cmd dotenv""".split())
# Names worth judging when they appear after a program the gate does not know (`arch git push`).
GUARDED = SHELLS | WRITERS | SCRIPT_INTERPS | set("""git gh glab cohorte eval exec command env sudo
doas xargs npx bunx pnpx uvx npm pnpm yarn bun uv""".split())
# Programs whose own subcommands are named like commands (`brew install node`, `gsutil rm -rf
# gs://…`, `tldr git commit`): their words are data — except after a literal `--`.
DATA_TOOLS = set("""brew apt apt-get dnf yum pacman apk zypper port choco winget scoop snap pip pip3
pipx conda mamba micromamba asdf mise rtx volta gem cargo go rustup aws gsutil gcloud az s3cmd rclone helm
terraform tofu tldr cheat howdoi apropos whatis""".split())
# …and these never run a word after their `--`: it goes to the program they built or to its
# tests (`cargo test --lib -- cohorte jira`, `go run . -- git status`)
OWN_ARGS_TOOLS = {"cargo", "go"}
# What the shell that goes on reads for a command in front of the words it was given
BLOCK_OPEN = {"if", "while", "until", "for", "select", "case", "{"}
BLOCK_CLOSE = {"fi", "done", "esac", "}"}
ARGV_WORD_RE = re.compile(r'^"?\$(@|\*|\{@\}|\{\*\})"?$')
REMOTE_SPEC = OptSpec("v|verbose t|track= m|master= f tags no-tags mirror? push fetch add delete all "
                      "n|dry-run p|prune a|auto d", abbrev=False)
# `-c <key>=<value>` whose value git runs as a command
GIT_RUN_KEY_RE = re.compile(r"(command|cmd|editor|pager|program|driver|\.clean|\.smudge|\.process|"
                            r"textconv|fsmonitor|askpass)$", re.I)
GIT_RUN_ENV = ("GIT_SSH_COMMAND", "GIT_EDITOR", "GIT_SEQUENCE_EDITOR", "GIT_PAGER", "PAGER", "EDITOR",
               "VISUAL", "GIT_EXTERNAL_DIFF", "GIT_ASKPASS", "GIT_PROXY_COMMAND", "GIT_SSH")
GIT_RUN_OPTS = {"rebase": ("-x", "--exec"), "difftool": ("-x", "--extcmd"),
                "fetch": ("--upload-pack",), "pull": ("--upload-pack",), "clone": ("-u", "--upload-pack"),
                "ls-remote": ("--upload-pack", "--exec"), "push": ("--receive-pack", "--exec"),
                "send-pack": ("--receive-pack", "--exec"), "fetch-pack": ("--upload-pack", "--exec"),
                "archive": ("--exec",)}
FOLLOW_MAX = 40             # names judged after one unknown program…
FOLLOW_WORDS = 10000        # …and words read for them; beyond either, the command is unsure
WRITE_OPS = {">", ">>", ">|", "&>", "&>>", "<>"}


class Chain(object):
    """What the call did so far to the repositories and files it touches. One object for the
    whole call: every copy of the state shares it, so a `git checkout main` inside `sh -c`, a
    substitution or a script still counts for the commands after it, and a `cd` loses nothing
    (what is known of a checkout is kept under `Ctx.checkout_key`)."""
    def __init__(self):
        self.written = set()          # files written earlier in the call
        self.made = {}                # checkout -> (branch, may_track): created and checked out
        #                               by a `git switch -c` / `checkout -b` — not yet on disk
        self.switched = {}            # checkout -> {branches}: where `git checkout <b>` / `git
        #                               switch <b>` may have left HEAD (a `;` keeps the one before)
        self.moved = False            # some checkout changed branch: HEAD on disk is not the answer
        self.lost = False             # …in a checkout the gate could not identify
        self.push_config = False      # a `git config` on push.*, remote.*, branch.*, url.*
        self.remotes = {}             # remote name -> the URL word a `git remote add` gave it
        self.links = {}               # link the call made (absolute path) -> what it points to
        self.staging = False          # a `git add` ran: the index is no longer the one on disk
        self.pending = {}             # checkout -> {branches} it was on before a switch that the
        #                               `&&` behind it made sure of — until that chain ends
        self.contents = {}            # file the call wrote -> (text, language hint): known to the letter
        self.config = {}              # git config keys the call set (`git config <key> <value>`)
        self.refs_moved = False       # a command of the call moved refs: one resolved now is stale
        self.guess = {}               # checkout -> the branches it is only maybe on (a switch to
        #                               a run-time name, one that may have failed)
        self.upstream = False         # the call set a branch's upstream (`branch -u`, `config branch.…`)
        self.fetched = None           # what the call's `git fetch` left in FETCH_HEAD: "own" (the
        #                               default branch of a remote) or "other"
        self.refmap = {}              # branch the call created or moved -> the revision it was put on
        self.upstreams = set()        # branches a `git branch -u <remote>/<name>` of the call named:
        #                               where a push that follows its branch's upstream may land
        self.ints = set()             # variables declared as numbers: their values are expressions
        self.appended = {}            # file on disk the call appended known text to -> that text

    def settle(self):
        """The `&&` chain a switch was part of is over: what follows runs whether or not the
        switch worked, so the branch from before is a candidate again."""
        for key, before in self.pending.items():
            if key in self.made:
                now = {self.made.pop(key)[0]}
            elif key in self.switched:
                now = set(self.switched[key])
            else:
                continue
            self.switched[key] = now | set(before)
            self.guess[key] = set(self.guess.get(key, ())) | (set(before) - now)
        self.pending.clear()


class State(object):
    def __init__(self, cwd, env=None, chain=None):
        self.cwd = cwd
        self.cwd_known = cwd is not None
        self.sticky = False           # branch unknown for the rest of the chain
        self.git_env = False          # GIT_DIR & co. set for the rest of the chain
        self.dirs = ()                # the folders `pushd` left, None for one that is not known
        self.git_aliases = {}
        self.chain = Chain() if chain is None else chain
        self.env = static_env() if env is None else env   # variables the lexer resolves
        self.rebound = set()          # KNOWN_VARS this command may assign (never substituted)
        self.scan = False             # judging words picked after an unknown program (follow_words)
        self.cwd_written = False      # the call `cd`ed into a folder it made itself
        self.vars = {}                # NAME -> the literal values this call gave it ({(text, is
        #                               a glob)}), or None once one of them is not a literal
        self.near = {}                # NAME -> the literals it was given after a value the gate cannot
        #                               read: it may be one of them
        self.hints = set()            # variables that may hold the name of a file the gate depends on
        #                               (`find .claude … | while read f`: feeds.py)
        self.fds = {}                 # descriptor -> what it reads (`exec 3< x`: feeds.py)
        self.funcs = {}               # shell functions the call defined: name -> their segments
        self.aliases = {}             # shell aliases the call defined: name -> text
        self.blocks = []              # the compound commands open around the current one
        self.argv = None              # the words of "$@" (None: not known)
        self.cond_cd = None           # a `cd` ran inside a branch or a loop this many blocks deep
        self.chain_cd = False         # a `cd` ran only if the command before it succeeded
        self.exported = {}            # variables the call set for the programs it starts (`export A=1`):
        #                               NAME -> its values, None for one the gate cannot read
        self.allexport = False        # `set -a`: every assignment is an export
        self.declared = False         # walking a command of the profile: its variables are declared
        self.home_lost = False        # HOME was given another value: `~` is not the hook's
        self.front = {}               # …the ones in front of the command being walked (`A=1 cmd`), and
        #                               of the ones around it (`A=1 sh -c '…'`)

    LOCAL = ("cwd", "cwd_known", "sticky", "git_env", "cwd_written", "cond_cd", "chain_cd", "argv", "allexport", "home_lost", "dirs")

    def snapshot(self):
        """What belongs to the shell that goes on — not to a subshell or a function body."""
        return (tuple(getattr(self, k) for k in self.LOCAL), dict(self.git_aliases), dict(self.env),
                set(self.rebound), {k: (None if v is None else set(v)) for k, v in self.vars.items()},
                dict(self.funcs), dict(self.aliases), dict(self.near), set(self.hints), dict(self.fds), dict(self.exported))

    def restore(self, snap):
        for k, v in zip(self.LOCAL, snap[0]):
            setattr(self, k, v)
        self.git_aliases, self.env, self.rebound, self.vars, self.funcs, self.aliases = snap[1:7]
        self.near, self.hints, self.fds, self.exported = snap[7:]

    def positionals(self, words, first=1):
        """`$1`, `$2`, … are `words` (None: unknown)."""
        for k in list(self.vars):
            if k.isdigit() and int(k) >= first:
                del self.vars[k]
        for d in "123456789":
            if int(d) >= first:
                self.vars[d] = None
        for n, w in enumerate(words or ()):
            self.vars[str(first + n)] = None if (w is None or w.dynamic) else {(w.value, bool(w.glob))}
        if first == 1:
            self.argv = None if words is None else list(words)

    @property
    def written(self):
        return self.chain.written

    def copy(self, elsewhere=False):
        """A state for text another process runs (`sh -c`, a substitution): its own cwd and
        variables, the same repositories. `elsewhere`: on another machine — nothing shared."""
        s = State(self.cwd, dict(self.env), None if elsewhere else self.chain)
        s.cwd_known = self.cwd_known
        s.sticky = self.sticky
        s.git_env = self.git_env
        s.dirs = self.dirs
        s.git_aliases = dict(self.git_aliases)
        s.rebound = set(self.rebound)
        s.scan = self.scan
        s.cwd_written = self.cwd_written
        s.vars = {} if elsewhere else {k: (None if v is None else set(v)) for k, v in self.vars.items()}
        if not elsewhere:
            s.funcs = dict(self.funcs)
            s.aliases = dict(self.aliases)
            s.argv = self.argv
            s.near, s.hints, s.fds = dict(self.near), set(self.hints), dict(self.fds)
            s.exported, s.allexport, s.front = dict(self.exported), self.allexport, dict(self.front)
            s.declared, s.home_lost = self.declared, self.home_lost
        return s

    def assign(self, name, words, lost=False):
        """`name` is given the value of one of `words` (static words), or — `lost` — a value
        the gate cannot read. Every literal it was given in the call stays a candidate: a loop
        or a branch may run in an order the walk does not follow."""
        if name == "HOME":
            self.home_lost = True
        if self.allexport or name in self.exported or name in os.environ:
            self.export(name, None if lost else words)
        if name in KNOWN_VARS:
            return                    # (those are the lexer's, see rebound_vars)
        self.hints.discard(name)
        if lost or any(w is None or w.dynamic for w in words):
            self.vars[name] = None
            self.near.pop(name, None)
        elif self.vars.get(name, set()) is not None:
            self.vars.setdefault(name, set()).update((w.value, bool(w.glob)) for w in words)
        else:
            self.near[name] = self.near.get(name, set()) | {(w.value, bool(w.glob)) for w in words}


    def export(self, name, words):
        """`name` reaches the programs the call starts from here on, with one of `words`."""
        if words is None or any(w is None or w.dynamic for w in words):
            self.exported[name] = None
        elif self.exported.get(name, ()) is not None:
            self.exported[name] = set(self.exported.get(name, ())) | {w.value for w in words}


STATIC_VAR_ALONE_RE = re.compile(r'^"?\$\{?(HOME|CLAUDE_CONFIG_DIR)\b[^/]*"?$')

CROSS_ENV = ("cross-env", "cross-env-shell")


class Inv(object):
    def __init__(self, name, args, seg):
        self.name = name
        self.args = args
        self.seg = seg
        self.git = None
        self.push = None
        self.push_touches = False
        self.push_unknown = False
        self.core = None
        self.cores = []
        self.prefixes = []
        self.pre = None               # the Prefix in front of the command (shell.py)
        self.gh_alias = None          # the expansion a `gh alias set` gives a new command name
        self.path = False             # the command is named by a path (`./x.sh`, `scripts/gen`)


class Feeder(object):
    """Stands for the command in front of a pipe, for the body of a `>(…)` it writes to."""
    def __init__(self, seg):
        self.sep = "|"
        self.text = seg.text


RECALL_MAX = 3000       # commands
MATH_WORK = 100000      # characters (and 100 for each text) of variables read as expressions, in one call


class Analyzer(ShipGate, DefaultBranch, ScriptFiles, Indirection, Feeds, StartupFiles, Preloads, PowerShellCalls,
               Executors, HostApi, Landings, SelfProtection, RuleChecks, Findings):
    def __init__(self, ctx):
        self.ctx = ctx
        self.findings = []
        self.lit_mode = False       # judging a string of code that starts no process (indirect.py)
        self.math_open = set()      # the variables' texts being read as expressions (math_word)…
        self.math_work = 0          # …and what that took so far, over the whole call
        self.ps_open = 0            # PowerShell texts being judged, one inside another
        self.recalled = 0           # commands read again for a call of a function or of an alias

    def analyze_text(self, text, state, depth):
        if depth > MAX_DEPTH:
            self.opaque("commands are nested too deep", text)
            return
        plain = as_disk(text)
        if plain != text:
            # `preﬂight.cjs` is preflight.cjs on some disks and another file on others: both are judged
            self.analyze_text(plain, state.copy(), depth)
        other = zsh_ansi(text)
        if other != text:
            try:
                parse_command(other)
                self.analyze_text(other, state.copy(), depth)
            except ParseError:
                pass                        # (no `$'…'` of the shell, then: a `$` that ends a quoted text)
        blocked = rebound_vars(text, KNOWN_VARS)
        if blocked:
            # the text may assign one of them: its value is not the hook's
            state.rebound |= blocked
            state.env = {k: v for k, v in state.env.items() if k not in blocked}
        try:
            segs = parse_command(text, state.env)
        except ParseError as e:
            self.unparseable(text, e)
            return
        self.walk(segs, state, depth, text)

    @staticmethod
    def lead_words(seg):
        """The reserved words in front of a segment's command (`then`, `do`, `{`, `fi`, …)."""
        ws = seg.words
        out = [w.value for w in ws[:seg.nres]]
        if seg.nres < len(ws) and not ws[seg.nres].quoted and not ws[seg.nres].dynamic and \
                ws[seg.nres].value in ("for", "case", "select", "done", "fi", "esac"):
            out.append(ws[seg.nres].value)
        return out

    @staticmethod
    def function_name(seg):
        """The name a segment defines a function under (`f() {`, `function f {`), else None."""
        ws = seg.words
        if not ws or ws[0].quoted or ws[0].dynamic:
            return None
        if ws[0].value == "function":
            if len(ws) > 1 and (seg.funcdef or (len(ws) > 2 and not ws[2].quoted and ws[2].value == "{")):
                return ws[1].value
            return None
        return ws[0].value if seg.funcdef else None

    @staticmethod
    def body_end(segs, idx):
        """The index of the segment that closes the `{ … }` body of the function defined at idx."""
        d = 0
        opened = False
        for j in range(idx, len(segs)):
            s = segs[j]
            for k, w in enumerate(s.words):
                if w.quoted or w.dynamic:
                    continue
                if w.value == "{" and (k < s.nres or (j == idx and not opened)):
                    d += 1
                    opened = True
                elif w.value == "}" and opened and (k < s.nres or k == len(s.words) - 1):
                    d -= 1
                    if d == 0:
                        return j
            if not opened:
                return idx
        return len(segs) - 1

    def group_inputs(self, segs):
        """`( sh ) < x.sh`, `{ sh; } <<EOF`, `while …; do sh; done < x.sh`: the input given to a
        subshell or a compound command is the input of the commands inside it."""
        def reads(s):
            return bool(s.heredocs) or any(r.op in ("<", "<<<") for r in s.redirs)
        opened = []
        for idx, seg in enumerate(segs):
            heads = self.lead_words(seg)
            for h in heads:
                if h in BLOCK_CLOSE:
                    start = opened.pop() if opened else 0      # (a function body: its `{` is not a head)
                    if reads(seg):
                        for inner in segs[start:idx]:
                            if inner.outer is None:
                                inner.outer = seg
                elif h in BLOCK_OPEN:
                    opened.append(idx)
            if idx and not seg.words and reads(seg) and len(segs[idx - 1].group) > len(seg.group):
                key = segs[idx - 1].group[:len(seg.group) + 1]
                for inner in segs[:idx]:
                    if inner.group[:len(key)] == key and inner.outer is None:
                        inner.outer = seg

    def walk(self, segs, state, depth, text="", fed=None, call=False, piped_in=None):
        """`fed`: the (segment, invocation) whose output the first segment reads, when the
        list is the body of a `>(…)`. `call`: the segments are a function's, run by a call.

        What a subshell or a function body does to the directory, the variables and the
        environment stays inside it; a `cd` that only runs on a condition leaves the directory
        unknown once the commands that depend on it are over; what a pipe feeds a compound
        command or a subshell is what the shells inside it read."""
        invs = []
        scopes = []         # [(kind, key, snapshot)]: the subshells and function bodies open
        self.group_inputs(segs)
        outer_blocks, state.blocks = state.blocks, []
        blocks = state.blocks
        block_feed = None   # (blocks open before it, fed): a pipe feeds this compound command
        if piped_in is not None:
            block_feed = (-1, (piped_in[0], piped_in[1], False))     # (a function fed by a pipe)
        group_feed = None   # (subshell path, fed): a pipe feeds this subshell
        for idx, seg in enumerate(segs):
            prev = segs[idx - 1] if idx else None
            prev_inv = invs[-1] if invs else None
            if not idx and fed is not None:
                prev, prev_inv = Feeder(fed[0]), fed[1]
            while scopes:
                kind, key, snap = scopes[-1]
                if (kind == "sub" and seg.group[:len(key)] != key) or (kind == "func" and idx > key):
                    state.restore(snap)
                    scopes.pop()
                else:
                    break
            cur = ()
            for kind, key, _snap in scopes:
                if kind == "sub":
                    cur = key
            while len(cur) < len(seg.group):
                cur = seg.group[:len(cur) + 1]
                scopes.append(("sub", cur, state.snapshot()))
            fname = None if (call and not idx) else self.function_name(seg)
            if fname:
                end = self.body_end(segs, idx)
                state.funcs[fname] = segs[idx:end + 1]
                scopes.append(("func", end, state.snapshot()))
                state.positionals(None)
                state.argv = []         # (judged here as called with no argument; each call
                #                         of the text is judged with its own)
            before = len(blocks)
            for h in self.lead_words(seg):
                if h in BLOCK_CLOSE:
                    if blocks:
                        blocks.pop()
                    self.cd_branch_over(state, len(blocks))
                elif h in ("else", "elif"):
                    self.cd_branch_over(state, len(blocks) - 1)
                elif h in BLOCK_OPEN:
                    blocks.append(h)
            piped = prev is not None and prev.sep in ("|", "|&")
            if group_feed is not None and seg.group[:len(group_feed[0])] != group_feed[0]:
                group_feed = None
            if block_feed is not None and len(blocks) <= block_feed[0] and not piped:
                block_feed = None
            if piped:
                pg = getattr(prev, "group", ())
                # (what a subshell of one command prints is what that command prints)
                alone = len(pg) == len(seg.group) + 1 and pg[:-1] == seg.group and (
                    idx < 2 or segs[idx - 2].group[:len(pg)] != pg)
                seg.fed = (prev, prev_inv, seg.group[:len(pg)] == pg or alone)
                if len(blocks) > before:
                    block_feed = (before, (prev, prev_inv, False))
                if len(seg.group) > len(pg) and seg.group[:len(pg)] == pg:
                    group_feed = (seg.group[:len(pg) + 1], (prev, prev_inv, False))
            elif block_feed is not None:
                seg.fed = block_feed[1]
            elif group_feed is not None:
                seg.fed = group_feed[1]
            if seg.subshell:
                state.sticky = True
            maths, gives = seg_math(seg)
            self.run_math(maths, state, depth)
            self.take_gives(gives, state)
            self.tilde_words(seg, state)
            self.walk_substs(seg, state, depth)
            inv = self.eval_segment(seg, prev, prev_inv, state, depth)
            invs.append(inv)
            ws = seg.words
            if len(ws) > 1 and not ws[-1].quoted and not ws[-1].dynamic and ws[-1].value == "}" \
                    and blocks and blocks[-1] == "{":
                blocks.pop()                # zsh: `{ cmd }`, `while c { cmd }`
            if seg.sep != "&&":
                state.chain.settle()
                if state.chain_cd:
                    state.chain_cd = False
                    state.cwd_known = False
            if ws and seg.sep not in ("|", "|&", "&"):
                state.vars["_"] = None if ws[-1].dynamic else {(ws[-1].value, bool(ws[-1].glob))}
            # `cmd > >(sh)`, `cmd | tee >(sh)`: the body of `>(…)` reads what this command writes
            for w in list(seg.words) + [r.target for r in seg.redirs]:
                if w.raw.startswith(">("):
                    for sub in w.substs:
                        self.walk(sub, state.copy(), depth + 1, fed=(seg, inv))
        while scopes:
            state.restore(scopes.pop()[2])
        state.blocks = outer_blocks
        self.multi_patterns(segs, invs, state)
        for p in self.ctx.deny_pats + self.ctx.ask_pats:
            if not p.segs and p.norm in norm_lower(text):
                (self.deny if p in self.ctx.deny_pats else self.ask)(
                    "`%s` (raw-text rule) matches this command" % p.text)

    @staticmethod
    def cd_branch_over(state, depth):
        """A branch or a loop `depth` blocks deep is over: a `cd` inside it may not have run."""
        if state.cond_cd is not None and state.cond_cd > depth:
            state.cond_cd = None
            state.cwd_known = False

    # -- arithmetic, and names computed at run time --------------------------------------
    @staticmethod
    def assign_named(name, state):
        """`name` is given a value the gate cannot read; None: some variable is."""
        if name is None:
            state.exported["a variable named at run time"] = None
        else:
            state.assign(name, [], lost=True)

    def assign_any(self, w, state):
        """A builtin assigns the variable the run-time word `w` names."""
        for k in self.known_words(w, state) or [None]:
            self.assign_named(k.value.split("[", 1)[0] if k is not None else None, state)

    def take_gives(self, gives, state):
        """`${x:=lit}` gives `x` that text; any other value is one the gate cannot read."""
        for n, text in gives:
            if n is not None and not re.search(r"[$`\\'\"\x00]", text):
                state.assign(n, [static_word(text)])
            elif n is None or text == DYN or not os.environ.get(n) or n in state.exported:
                self.assign_named(n, state)             # (one that has a value keeps it)

    def run_math(self, texts, state, depth, seen=None):
        """The expressions `texts` run: what they assign takes a value the gate cannot read. A
        variable of the call named there is read the same way when its text is an expression,
        and a command in such a text runs."""
        seen = set() if seen is None else seen
        for text in texts:
            for g in self.math_given(text, state):
                for name in sorted(math_sets(g), key=str):
                    self.assign_named(name, state)
                for n in sorted(set(MATH_NAME_RE.findall(g)) - seen):
                    seen.add(n)
                    for v, _ in sorted(state.vars.get(n) or ()):
                        if VAR_NAME_RE.match(v) or MATH_VALUE_RE.search(v):
                            self.math_word(v, state, depth, seen)

    def math_given(self, text, state):
        """The expression `text` with the values the call gave its `$NAME`s: one text for each
        choice among them, the first 16."""
        vals = {n: sorted(state.vars[n]) for n in set(re.findall(r"\$([A-Za-z_]\w*)", text)) if state.vars.get(n)}
        many = 1
        for n in vals:
            many = min(many * len(vals[n]), 17)
        if many > 16 or any(len(v) > 2000 for vs in vals.values() for v, _ in vs):
            self.assign_named(None, state)      # (what the others assign is not known)
            vals = {n: [(v[:2000], k) for v, k in vs] for n, vs in vals.items()}
        out = []
        for k in range(min(many, 16)):
            pick = {}
            for n in sorted(vals):
                k, i = divmod(k, len(vals[n]))
                pick[n] = vals[n][i][0]
            out.append(re.sub(r"\$([A-Za-z_]\w*)", lambda m: pick.get(m.group(1), m.group()), text) if pick else text)
        return out

    def math_word(self, v, state, depth, seen=None):
        """The text `v` is read as an expression. One that reads itself is read once, and all of
        them together only up to MATH_WORK: a text of a few words can make a shell read millions."""
        if v in self.math_open:
            if any("$(" in o or "`" in o for o in self.math_open):
                self.opaque("an expression runs commands that read it again", v)
            return
        self.math_work += len(v) + 100
        if self.math_work > MATH_WORK:
            self.assign_named(None, state)
            self.opaque("too many expressions are read from variables", v)
            return
        self.math_open.add(v)
        try:
            if "$(" in v or "`" in v:
                self.analyze_text(": $((%s))" % v, state.copy(), depth + 1)
            self.run_math([math_text(v)], state, depth, seen)
        finally:
            self.math_open.discard(v)

    @staticmethod
    def tilde_words(seg, state):
        """`~` once HOME has another value: a folder the gate does not know, like `$HOME`."""
        if not state.home_lost and "HOME" not in state.front:
            return
        state.rebound.add("HOME")
        for w in list(seg.words) + [r.target for r in seg.redirs]:
            if re.match(r"^~(/|$)", w.raw) and w.value.startswith("~"):
                w.value, w.raw, w.dynamic = DYN + w.value[1:], '"$HOME"' + w.raw[1:], True

    def assign_var(self, state, w, lost=False):
        """The assignment word `w` (`x=lit`, `x=$y/lit`, `x+=lit`, `x=(a b)`) gives its variable
        literal values the gate follows — or a value it cannot read."""
        m = re.match(r"^([A-Za-z_][A-Za-z0-9_]*)(\+?)=", w.raw)
        if not m:
            m2 = ASSIGN_RE.match(w.raw)
            if m2:
                state.assign(m2.group(1), [], lost=True)        # `a[0]=…`
            return
        name, plus = m.group(1), m.group(2)
        if lost:
            state.assign(name, [], lost=True)
            return
        if w.elems is not None:
            vals = list(w.elems)
        else:
            head = w.value.partition("=")[2]
            t = static_word(head)
            t.raw = w.raw[m.end():]
            t.dynamic, t.split, t.glob = w.dynamic, w.split, w.glob
            vals = [t]
        if state.home_lost and any(re.match(r"^~(/|$)", v.raw) for v in vals):
            state.assign(name, [], lost=True)           # (`F=~/x`: of a home the gate does not know)
            return
        words = []
        for v in vals:
            if v.dynamic:
                known = None if v.substs else self.known_words(v, state)
                if known is None:
                    state.assign(name, [], lost=True)
                    return
                words += known
            else:
                words.append(v)
        if name in state.chain.ints:
            for v in words:                             # `declare -i x; x='y=1'`
                self.math_word(v.value, state, 1)
        if plus and w.elems is None:
            old = state.vars.get(name)
            if not old or name in KNOWN_VARS:
                state.assign(name, [], lost=True)
                return
            state.vars[name] = set(old) | {(o + nw.value, og or bool(nw.glob)) for o, og in old for nw in words}
        else:
            state.assign(name, words)

    def call_function(self, name, argv, seg, state, depth):
        """A call of a function the same text defined: its body runs here, in this shell, with
        the call's words as `$1`, `$2`, …"""
        if depth > MAX_DEPTH:
            self.opaque("functions call each other too deep", seg.text)
            return
        if self.recalls(len(state.funcs[name]), seg):
            return
        keep = {k: v for k, v in state.vars.items() if k.isdigit()}
        keep_argv = state.argv
        state.positionals(argv[1:])
        self.walk(state.funcs[name], state, depth + 1, call=True, piped_in=seg.fed)
        for k in [k for k in state.vars if k.isdigit()]:
            del state.vars[k]
        state.vars.update(keep)
        state.argv = keep_argv

    def recalls(self, n, seg):
        """Has the call run its functions and aliases more than the gate can follow? A few of them
        that call each other make a shell run millions of commands."""
        self.recalled += n
        if self.recalled > RECALL_MAX:
            self.opaque("functions or aliases call each other too many times", seg.text)
        return self.recalled > RECALL_MAX

    def walk_substs(self, seg, state, depth):
        words = list(seg.words) + [r.target for r in seg.redirs]
        for w in words:
            if w.raw.startswith(">("):
                continue                    # walked after the command that feeds it
            for sub in w.substs:
                self.walk(sub, state.copy(), depth + 1)
        for h in seg.heredocs:
            for sub in h.substs:
                self.walk(sub, state.copy(), depth + 1)

    # -- one simple command ----------------------------------------------------
    def eval_segment(self, seg, prev, prev_inv, state, depth):
        front, found = state.front, len(self.findings)
        try:
            return self.eval_command(seg, prev, prev_inv, state, depth)
        finally:
            state.front = front
            if seg.ps is not None:
                self.ps_found(seg, found)

    def eval_command(self, seg, prev, prev_inv, state, depth):
        words = list(seg.words)
        if state.argv is not None and any(ARGV_WORD_RE.match(w.raw) for w in words):
            # "$@" where its words are known (a function the text calls, after `set --`)
            words = [x for w in words for x in (state.argv if ARGV_WORD_RE.match(w.raw) else [w])]
        if seg.funcdef:
            while words and words[0].value != "{":
                words.pop(0)
        grown = {}          # `>>` targets: what the gate knew of the file before this command
        for r in seg.redirs:
            if r.op in WRITE_OPS or (r.op == ">&" and not (r.target.value.isdigit()
                                                          or r.target.value == "-")):
                self.check_path(r.target, state, "write", "a redirection")
                if r.op == ">>" and not r.target.dynamic:
                    key = self.written_key(r.target, state)
                    grown[key] = (self.was_written(r.target, state), state.chain.contents.get(key),
                                  state.chain.appended.get(key))
                self.remember_written(r.target, state)
        # (`time` stays: it takes options — `time -p cmd` — and command_prefix reads them)
        while words and not words[0].quoted and words[0].value in RESERVED_SKIP - {"time"}:
            words.pop(0)
        if (words and not words[0].quoted and words[0].value == "function" and not seg.funcdef
                and len(words) > 2 and not words[2].quoted and words[2].value in ("{", "(")):
            words = words[2:]            # `function f { …; }`: judge the body
            while words and not words[0].quoted and words[0].value in RESERVED_SKIP - {"time"}:
                words.pop(0)
        if words and not words[0].quoted and words[0].value in RESERVED_HEADER:
            if words[0].value in ("for", "select") and len(words) > 1 and not words[1].dynamic:
                # `for f in a b c`: `$f` is one of them (no list: the positional parameters)
                listed = len(words) > 2 and words[2].value == "in" and not words[2].quoted
                items = self.loop_words(words[3:], state) if listed else None
                state.assign(words[1].value, items or [], lost=items is None or seg.subshell)
                if listed and items is None and any(self.word_hinted(w, state) for w in words[3:]):
                    state.hints.add(words[1].value)
            return None
        if words and words[-1].value == "}" and not words[-1].quoted:
            words.pop()
        pre = command_prefix(words)
        argv, assigns, prefixes = pre.argv, pre.assigns, pre.names
        seg_unknown = pre.relocated
        front = [(n, pre.values.get(n)) for n in assigns] if argv or pre.env_s is not None or pre.shell is not None else []
        crossed = next((k for k, w in enumerate(argv) if not w.dynamic and cmd_name(w.value) in CROSS_ENV), None)
        if crossed is not None:
            # `npx cross-env A=1 node …`: its own arguments, up to the command
            for w in argv[crossed + 1:]:
                m = ENV_NAME_RE.match((w.head if w.dynamic else w.value).split("=", 1)[0])
                if m and "=" in w.value:
                    front.append((m.group(0), assigned_word(w)))
                elif not w.value.startswith("-"):
                    break
        if front and not state.declared and not self.ctx.approvals().in_profile(seg.text):
            state.front = dict(state.front)
            for n, w in front:
                known = self.known_words(w, state) if w is not None else None
                state.front[n] = None if known is None else {x.value for x in known}
        if GIT_ENV_VARS.intersection(assigns):
            state.sticky = True
            seg_unknown = True
            if not argv:
                state.git_env = True     # `GIT_DIR=…; git …`: set for what follows
        if not argv and self.run_tamper(pre, seg):
            return None
        if not argv and not pre.names:
            # `F=value` alone: the variable keeps it for the commands that follow — when this
            # shell is the one that goes on (not a subshell, not one side of a pipe)
            apart = seg.sep in ("|", "|&", "&") or (prev is not None and prev.sep in ("|", "|&"))
            for w in words:
                if is_assignment(w):
                    self.assign_var(state, w, lost=apart)
        if pre.env_s is not None:
            # `env -S 'cmd args' more…`: env splits the string and appends the other words
            if pre.env_s.dynamic or any(w.dynamic for w in pre.env_rest):
                self.opaque("`env -S` runs a string built at run time", seg.text)
            else:
                self.analyze_text(" ".join([pre.env_s.value] + [shlex.quote(w.value) for w in pre.env_rest]),
                                  state.copy(), depth + 1)
            return None
        if pre.shell is not None:
            # `sudo -s cmd…`, `sudo -i cmd…`: a shell runs the words as one command line
            if any(w.dynamic for w in pre.shell):
                self.opaque("`sudo -s` runs a command built at run time", seg.text)
            else:
                inner = state.copy()
                if pre.login:                # -i starts in another user's home
                    inner.cwd_known = False
                    inner.sticky = True
                self.analyze_text(" ".join(w.value for w in pre.shell), inner, depth + 1)
            return None
        if not argv and pre.names[-1:] == ["exec"]:
            self.keep_descriptors(seg, state)
        if pre.lookup or not argv:
            return None
        cmd = argv[0]
        if not cmd.quoted and not cmd.dynamic and cmd.value in RESERVED_HEADER:
            return None                  # `time for …`
        if STATIC_VAR_ALONE_RE.match(cmd.raw):
            # `$HOME` as the whole command name: whatever it holds is the command
            self.unwire_text(seg.text) or self.lit_mode or self.run_opaque_name(seg) or \
                self.opaque("the command name is computed at run time", seg.text)
            return None
        if cmd.glob and not cmd.dynamic:
            # `/usr/bin/gi? push …`: the shell runs whatever file the pattern matches
            self.unwire_text(seg.text) or self.lit_mode or self.run_opaque_name(seg) or \
                self.opaque("the command name is a glob pattern, expanded at run time", seg.text)
            return None
        if cmd.value.startswith("=") and len(cmd.value) > 1 and not cmd.dynamic and not cmd.quoted:
            # zsh: `=git` is the path of `git`. Judged as that command, and unsure: bash runs
            # nothing of the kind.
            self.unsure("`%s` is zsh's spelling of the path of `%s`: write the command name "
                        "itself — confirm" % (short(cmd.raw, 40), short(cmd.value[1:], 40)))
            cmd = static_word(cmd.value[1:])
        # a path as the command name (`./x.sh`, `scripts/gen`, `/tmp/x`): the file itself runs
        path_cmd = cmd if ("/" in cmd.value.replace("\\", "/") and not cmd.glob
                           and not seg.noscan and not self.lit_mode) else None
        if cmd.dynamic:
            base = static_basename(cmd)
            if base is None:
                self.unwire_text(seg.text) or self.lit_mode or self.run_opaque_name(seg) or \
                    self.opaque("the command name is computed at run time", seg.text)
                return None
            cmd = static_word(base)
        name = cmd_name(cmd.value)
        args = argv[1:]
        for v in command_math(name, args):
            self.math_word(v, state, depth)
        if not seg.noscan and cmd.value in state.funcs:
            self.call_function(cmd.value, argv, seg, state, depth)
            return None
        if not seg.noscan and not cmd.quoted and cmd.value in state.aliases:
            # an alias defined earlier in the text: the shell rewrites the command with it
            if self.recalls(1 + len(state.aliases[cmd.value]) // 10, seg):
                return None
            self.analyze_text(state.aliases[cmd.value] + " " + " ".join(a.raw for a in args),
                              state, depth + 1)
            return None
        if name.startswith("git-") and name[4:] in GIT_BUILTINS:
            # git's dashed form (`git-push`, `/usr/libexec/git-core/git-push`) is `git push`
            argv = [static_word("git"), static_word(name[4:])] + args
            name, args = "git", argv[1:]
        elif name == "hub":
            stands, more = self.hub_words(args)
            if stands:
                name, args, argv = stands, more, [static_word(stands)] + more
        inv = Inv(name, args, seg)
        inv.prefixes = prefixes
        inv.pre = pre
        inv.path = path_cmd is not None
        self.run_guard(inv, assigns, seg)
        self.check_interpreter_write(inv, seg)
        self.guard_unwire(inv, seg)

        if name == "git":
            g = self.expand_git(args, state, depth, pre)
            if g is None:
                return None
            inv.git = g
            self.git_runs(g, pre, seg, state, depth)
            inv.args = args = (argv[1:1 + (g.sub_index or 0)] + [static_word(g.sub)] + g.args
                               if g.sub else args)
            if g.relocated:
                seg_unknown = True
            if g.dynamic_global:
                self.opaque("git's arguments are computed at run time", seg.text)
        else:
            inv.core = runner_core(name, args)
            inv.cores = wrapper_cores(name, args)

        here_unknown = seg_unknown or state.sticky or state.chain.moved or not state.cwd_known
        if inv.git and inv.git.sub in ("push", "send-pack"):
            self.eval_push(inv, state, here_unknown)
        self.match_config(inv, state, here_unknown)
        self.default_floor(inv, state, seg_unknown)
        if inv.gh_alias:
            self.analyze_text(inv.gh_alias[1:] if inv.gh_alias.startswith("!") else "gh " + inv.gh_alias,
                              state.copy(), depth + 1)
        self.ship_gate(inv, state, seg_unknown)
        self.shell_startup(inv, state, depth)
        self.node_code(inv, state, depth)
        self.indirection(inv, seg, prev, prev_inv, state, depth)
        self.executors(inv, seg, prev, prev_inv, state, depth)
        self.host_api(inv, seg, state, depth)
        self.landings(inv, state)
        if not seg.noscan:
            self.follow_words(inv, seg, state, depth, pre.uncertain)
        if path_cmd is not None:
            self.judge_script(path_cmd, state, depth, None, "`%s`" % short(path_cmd.raw, 60))
        self.protect(inv, state, seg_unknown)
        self.update_state(inv, seg, state, assigns, prev, seg_unknown, depth)
        if seg.fed is None and not seg.noscan:
            # a file the call writes with text the gate reads to the letter (`cat > x.sh
            # <<'EOF'`, `echo … > x`): run later in the call, it is judged on that text
            for r in seg.redirs:
                if r.op in (">", ">|", ">>") and r.fd in (None, 1, "1", ""):
                    target = r.target
                    if target.dynamic:
                        # (`S=/tmp/x; cat > $S/run.py <<'E'`: a path the call itself spelled)
                        known = self.known_words(target, state)
                        if not known or len(known) != 1 or known[0].glob:
                            continue
                        target = known[0]
                    text = static_output(seg, inv)
                    if text is None or not all(h.quoted or not re.search(r"[$`\\]", h.body)
                                               for h in seg.heredocs):
                        continue
                    key = self.written_key(target, state)
                    if r.op != ">>":
                        state.chain.contents[key] = text
                        continue
                    # `echo … >> x`: known text added to what the gate knew of the file — the
                    # text the call gave it, or the file on disk (read when it is run)
                    was, had, added = grown.get(key, (True, None, None))
                    if had is not None:
                        state.chain.contents[key] = had + "\n" + text
                    elif not was:
                        state.chain.appended[key] = text
                    elif added is not None:
                        state.chain.appended[key] = added + "\n" + text
        return inv

    def guarded_names(self):
        """GUARDED plus the command each config pattern starts with."""
        names = self.__dict__.get("_guarded")
        if names is None:
            names = set(GUARDED)
            for pats in (self.ctx.deny_pats, self.ctx.ask_pats, self.ctx.branch_pats):
                for p in pats:
                    for ps in p.segs:
                        names.add(ps.name)
                        if ps.core:
                            names.add(ps.core[0])
            self._guarded = names
        return names

    def follow_words(self, inv, seg, state, depth, uncertain):
        """What the later words of this command may run. A package runner's program
        (`pnpm exec sh -c …`, `npx prisma@5 …`) is judged as a command of its own. After a
        program the gate does not know (`arch git push …`), a container wrapper (`docker
        compose exec api sh -c …`) or a wrapper option no table knows, every later literal word
        that names a guarded command is judged with the words after it — those do not look
        further themselves."""
        name, args = inv.name, inv.args
        if name == "git":
            return
        scan = None
        there = state
        run = runner_split(name, args)
        if run is not None:
            # (`bun run <name>` runs the system command of that name when no script has it)
            falls = name == "bun" and run.kind == "script" and run.argv and not run.argv[0].dynamic and (
                cmd_name(run.argv[0].value) in self.guarded_names() or cmd_name(run.argv[0].value) in SHELLS)
            if run.kind == "command" or falls:
                argv = run.argv
                ext = os.path.splitext(argv[0].value)[1].lower()
                if ext in SCRIPT_EXT:
                    # `uv run x.py`, `npx ./x.ts`: the runner starts the file's interpreter
                    argv = [static_word(SCRIPT_EXT[ext])] + argv
                there = state.copy()
                if run.relocated:
                    there.cwd_known = False
                    there.sticky = True
                self.synthetic(argv, seg, there, depth)
            if run.uncertain:
                scan = args
        elif name in WRAPPERS:
            # (`docker logs psql`, `docker compose up -d psql`: a container's name, a service's)
            scan = wrapper_words(name, args)
            there = state.copy()            # inside the container: neither this cwd nor this branch
            there.cwd_known = False
            there.sticky = True
        elif self.lit_mode:
            # a string of code that starts no process: it is a command by its own first words
            # (`'cohorte take x'`, `'npx cohorte …'`), not by a name somewhere in a sentence
            scan = None
        elif uncertain or not (name in ARGS_ARE_DATA or name in FOLLOWED or INTERP_RE.match(name)):
            scan = args
            if name in DATA_TOOLS and not uncertain:
                # (`brew install node`, `gsutil rm -rf gs://…`: subcommands, not commands)
                ends = [k for k, w in enumerate(args) if not w.dynamic and w.value == "--"]
                scan = args[ends[0] + 1:] if ends and name not in OWN_ARGS_TOOLS else None
        if not scan:
            return
        guarded = self.guarded_names()
        found = cost = 0
        for k, w in enumerate(scan):
            if w.dynamic or w.glob or w.value.startswith("-"):
                continue
            n = cmd_name(w.value)
            if n not in guarded and not INTERP_RE.match(n):
                continue
            if self.not_a_program(w, n, scan[k + 1:], there):
                continue
            found += 1
            cost += len(scan) - k
            if found > FOLLOW_MAX or cost > FOLLOW_WORDS:
                self.opaque("too many command names after `%s` to check each" % name, seg.text)
                break
            self.synthetic(scan[k:], seg, there, depth, noscan=True)

    @staticmethod
    def not_a_program(w, n, rest, state):
        """A word after a program the gate does not know that cannot be the command its name
        says: a path that is a folder on disk (`npx eslint src/features/cohorte`: nothing runs
        a folder), and — for the cohorte CLI, whose name is also a word of the projects built
        around it — one not followed by a verb (`vitest run cohorte --reporter=dot`,
        `… cohorte 4.2.0`). A bare name is still looked up on the PATH: `arch cohorte take x`."""
        v = w.value.replace("\\", "/")
        if "/" in v:
            p = expand_home(w.value)
            if not os.path.isabs(p):
                p = os.path.join(state.cwd, p) if (state.cwd_known and state.cwd) else None
            if p and os.path.isdir(p):
                return True
        if n == "cohorte":
            first = next((x for x in rest if x.dynamic or not x.value.startswith("-")), None)
            if first is None or first.dynamic or not re.match(r"^[a-z][a-z-]*$", first.value):
                return True
        return False

    def expand_git(self, args, state, depth, pre=None):
        for _ in range(6):
            g = parse_git(args)
            if g.sub is None or g.sub in GIT_BUILTINS:
                if g.sub == "config":
                    self.git_config_alias(g, state, depth)
                return g
            # (git reads an alias name whatever its case: `-c alias.PF=… pf`)
            alias = g.c_aliases.get(g.sub.lower()) or state.git_aliases.get(g.sub.lower())
            if alias is None:
                # the config that may hold it: the one of the directory git works in (`-C`)
                where = state.cwd if (state.cwd_known and not state.git_env) else None
                for opt, w in g.places:
                    if where is None or opt != "-C" or w.dynamic:
                        where = None
                        break
                    where = os.path.join(where, expand_home(w.value))
                if where is not None and not os.path.isdir(where):
                    where = None
                env_cfg = any(GIT_CONFIG_ENV_RE.match(a) or a in ("HOME", "XDG_CONFIG_HOME", "GIT_DIR")
                              for a in list(pre.assigns if pre is not None else ()) + list(state.exported))
                if where is not None:
                    alias = self.ctx.git_alias(g.sub, where)
                if alias is None:
                    if (where is None or env_cfg or g.hidden_config) and re.match(r"^[A-Za-z][\w-]*$", g.sub):
                        self.opaque("`git %s` is no git command: an alias, from a configuration the "
                                    "gate can't read here (a directory, a file or a variable it "
                                    "can't resolve)" % g.sub, " ".join(a.raw for a in args))
                    return g
            if alias.startswith("!"):
                if any(a.dynamic for a in g.args):
                    self.opaque("a git alias that runs a shell command is given arguments computed "
                                "at run time", " ".join(a.raw for a in args))
                extra = " ".join(shlex.quote(a.value) for a in g.args if not a.dynamic)
                self.analyze_text(alias[1:] + " " + extra, state.copy(), depth + 1)
                return None
            try:
                segs = parse_command(alias)
            except ParseError:
                self.opaque("git alias `%s` can't be parsed" % g.sub, alias)
                return None
            aw = segs[0].words if segs else []
            args = args[:g.sub_index] + aw + g.args
        g = parse_git(args)
        if g.sub is not None and g.sub not in GIT_BUILTINS:
            self.opaque("git aliases that name each other too deep to follow", " ".join(a.raw for a in args))
            return None
        return g

    def git_runs(self, g, pre, seg, state, depth):
        """The commands git itself runs for this call: the value of a `-c` key or of a variable
        that names a program (`core.pager`, `core.sshCommand`, GIT_EDITOR…), `bisect run`,
        `rebase --exec`, `submodule foreach`, `--upload-pack=…`. Each is judged as a command."""
        cmds = []
        for key, val in sorted(g.config.items()):
            if key == "core.hookspath":
                if val.strip() not in ("", "/dev/null", "NUL", "nul"):
                    self.unsure("`git -c core.hooksPath=%s` makes git run the hooks of a folder the "
                                "gate does not read — confirm" % short(val, 40))
            elif key.startswith("credential.") or key.endswith(".helper"):
                if val.startswith("!"):
                    cmds.append(static_word(val[1:]))
            elif GIT_RUN_KEY_RE.search(key) and not key.startswith("alias.") \
                    and val.strip().lower() not in ("", "true", "false", "yes", "no", "on", "off", "0", "1"):
                cmds.append(static_word(val))
        there = state.copy()
        for n in GIT_RUN_ENV:
            if pre is not None and n in pre.assigns:
                cmds.append(pre.values.get(n))
            elif n in state.exported:           # (`export GIT_EDITOR=…; git commit`)
                cmds += [None] if state.exported[n] is None else [static_word(v) for v in sorted(state.exported[n])]
            there.exported.pop(n, None)         # (the git it may run would be read the same way, for ever)
        a = g.args
        sub = g.sub
        first = a[0].value if a and not a[0].dynamic else None
        if sub == "bisect" and first == "run":
            cmds.append(a[1:])
        elif sub == "submodule":
            k = next((i for i, w in enumerate(a) if not w.dynamic and w.value == "foreach"), None)
            if k is not None:
                rest = [w for w in a[k + 1:] if w.dynamic or w.value not in ("--recursive", "-q", "--quiet")]
                cmds.append(rest[0] if len(rest) == 1 else rest)
        elif sub == "for-each-repo":
            rest = list(a)
            while rest and not rest[0].dynamic and rest[0].value.startswith("-") and rest[0].value != "--":
                rest = rest[2:] if rest[0].value == "--config" else rest[1:]
            cmds.append([static_word("git")] + [w for w in rest if w.dynamic or w.value != "--"])
        for k, w in enumerate(a):
            h = w.head if w.dynamic else w.value
            for opt in GIT_RUN_OPTS.get(sub, ()):
                if h == opt and k + 1 < len(a):
                    cmds.append(a[k + 1])
                elif h.startswith(opt + "=") and opt.startswith("--"):
                    cmds.append(tail_word(w, len(opt) + 1))
            if sub == "filter-branch" and re.match(r"^--[a-z-]+-filter$", h) and k + 1 < len(a):
                cmds.append(a[k + 1])
            if h.startswith("ext::"):
                cmds.append(tail_word(w, 5))
        for c in cmds:
            if c is None or (not isinstance(c, list) and c.dynamic):
                self.opaque("git runs a command built at run time (an option, a `-c` key or a "
                            "variable that names a program)", seg.text)
            elif isinstance(c, list):
                if c:
                    self.analyze_text(" ".join(w.raw for w in c), there.copy(), depth + 1)
            elif c.value.strip():
                self.analyze_text(c.value, there.copy(), depth + 1)

    def git_config_alias(self, g, state, depth):
        a = g.args
        for k, w in enumerate(a):
            if not w.dynamic and w.value.lower().startswith("alias.") and k + 1 < len(a):
                val = a[k + 1]
                name = w.value[6:]
                if val.dynamic:
                    self.opaque("a git alias is defined from a run-time value", val.raw)
                    return
                state.git_aliases[name.lower()] = val.value
                inner = val.value[1:] if val.value.startswith("!") else "git " + val.value
                self.analyze_text(inner, state.copy(), depth + 1)
                return

    # -- chain state -----------------------------------------------------------------
    def update_state(self, inv, seg, state, assigns, prev=None, seg_unknown=False, depth=0):
        name, args = inv.name, inv.args
        if name in ("cd", "chdir", "pushd"):
            sep = seg.sep
            if sep in ("|", "|&", "&"):
                return
            if sep == "||":
                state.cwd_known = False
                return
            if name == "pushd":
                state.sticky = True     # (the folder is told, the branch there stays a question)
                state.dirs += (state.cwd if state.cwd_known and sep in ("", ";", "\n", "&&") and not (
                    state.blocks or prev is not None and prev.sep in ("&&", "||")) else None,)
                if not args:            # (it swaps the last two)
                    state.cwd_known = False
                    state.dirs = ()
                    return
            pos = [w for w in args if not (is_flag_word(w) and w.value in ("-L", "-P", "-e", "-@"))]
            if pos and pos[0].value == "--" and not pos[0].dynamic:
                pos = pos[1:]
            if not pos:
                if state.home_lost:
                    state.cwd_known = False
                    return
                target = home_dir()
            else:
                w = pos[0]
                if w.value == "-" and not w.dynamic:
                    state.cwd_known = False
                    return
                if w.dynamic:
                    k = self.classify_dynamic_dir(w, state)
                    if k is None:
                        state.cwd_known = False
                        return
                    target = k
                else:
                    target = expand_home(w.value)
            if not os.path.isabs(target):
                if not state.cwd_known:
                    return
                target = os.path.join(state.cwd, target)
            # a folder this call made (`git clone … r && cd r`): what runs from it was just written
            state.cwd_written = self.was_written(static_word(target), state)
            if os.path.isdir(target) and len(pos) <= 1:
                state.cwd = os.path.realpath(target)
                state.cwd_known = True       # (what the chain did to each checkout stays known)
            else:
                state.cwd_known = False      # (`cd a b`: an error in bash, a rewrite in zsh)
            # a `cd` that runs on a condition: the directory is known only while what follows
            # depends on it too (`a && cd x && b`, the rest of a `then` branch)
            inner = [k for k, b in enumerate(state.blocks) if b != "{"]
            if inner and state.blocks[inner[-1]] == "case":
                state.cwd_known = False
            elif inner:
                state.cond_cd = min(state.cond_cd or len(state.blocks), inner[-1] + 1)
            if prev is not None and prev.sep in ("&&", "||"):
                if sep == "&&":
                    state.chain_cd = True
                else:
                    state.cwd_known = False
            return
        if name == "set":
            for k, w in enumerate(args):
                if w.dynamic or w.value == "--":
                    break
                on = w.value.startswith("-")
                if re.match(r"^[-+][A-Za-z]*a", w.value) or (w.value == "allexport" and k and args[k - 1].value in ("-o", "+o")):
                    state.allexport = on if w.value != "allexport" else args[k - 1].value == "-o"
            ends = [k for k, w in enumerate(args) if not w.dynamic and w.value == "--"]
            if ends:
                state.positionals(args[ends[0] + 1:])
            elif any(w.dynamic or not w.value.startswith(("-", "+")) for w in args):
                state.positionals(None)
            return
        if name == "popd":
            state.sticky = True
            back = state.dirs[-1] if state.dirs and not args else None
            state.dirs = state.dirs[:-1] if not args else ()
            if seg.sep in ("|", "|&", "&"):
                return
            if back is None or state.blocks or seg.sep == "||" or prev is not None and prev.sep in ("&&", "||"):
                state.cwd_known = False
            else:
                state.cwd, state.cwd_known = back, True
            return
        if name in ("read", "readarray", "mapfile", "printf"):
            self.take_values(inv, seg, state, depth)
            return
        if name in ("getopts", "unset"):
            for a in args[1 if name == "getopts" else 0:]:      # the names they assign: a value the gate cannot read
                if a.dynamic:
                    self.assign_any(a, state)
                elif re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", a.value):
                    state.assign(a.value, [], lost=True)
            return
        if name in ("export", "declare", "typeset", "readonly", "local", "integer", "float"):
            if name in ("integer", "float") or any(re.match(r"^-[A-Za-z]*[iEF]", a.value) for a in args):
                state.chain.ints.update(a.value.split("=", 1)[0].rstrip("+") for a in args if not a.dynamic)
            for a in args:
                if ASSIGN_RE.match(a.raw):
                    self.assign_var(state, a)
            if name == "export" or any(not a.dynamic and re.match(r"^-[A-Za-z]*x", a.value) for a in args):
                for a in args:
                    if a.dynamic and DYN in a.value.split("=", 1)[0]:
                        state.exported["a variable named at run time"] = None
                        continue
                    n, eq, v = a.value.partition("=")
                    if not re.match(r"^[A-Za-z_][A-Za-z0-9_]*\+?$", n):
                        continue
                    if not eq:
                        held = state.vars.get(n)
                        state.export(n, None if held is None else [static_word(t) for t, _ in held])
                    else:
                        known = None if n.endswith("+") else self.known_words(tail_word(a, len(n) + 1), state)
                        state.export(n.rstrip("+"), known)
            for a in args:
                # the name as the builtin reads it, quotes removed (`export "GIT_DIR=x"`,
                # `export GIT_D\IR=x`); one computed at run time may be any of them
                text = a.value
                m = ASSIGN_RE.match(text) or re.match(r"^([A-Za-z_][A-Za-z0-9_]*)$", text)
                anyname = a.dynamic and DYN in text.split("=", 1)[0] and not text.startswith("-")
                if anyname or (m and m.group(1) in GIT_ENV_VARS):
                    state.sticky = True
                    state.git_env = True
                if anyname or (m and GIT_CONFIG_ENV_RE.match(m.group(1))):
                    state.chain.push_config = True
            return
        if name == "git" and inv.git:
            self.update_git_state(inv, seg, state, prev)

    def update_git_state(self, inv, seg, state, prev):
        g = inv.git
        chain = state.chain
        if g.relocated:
            state.sticky = True
        sub = g.sub
        if sub == "config":
            # a write (`git config [set] <key> <value>`, `--unset <key>`, …) of a key that
            # decides where a push lands — not a read of one
            kv = config_write(g)
            if kv is None:
                return
            key, val = kv
            low = key.head.lower()
            # `git config push.default current|simple|nothing`, written to this repository's own
            # configuration and nowhere else, is read for what it says (like the same `-c`)
            plain = low == "push.default" and not key.dynamic and val is not None \
                and not val.dynamic and val.value.strip().lower() in PUSH_DEFAULT_PLAIN \
                and not g.relocated and not state.git_env and not g.push_config \
                and all(w is key or w is val or (not w.dynamic and w.value in ("set", "--local"))
                        for w in g.args)
            if (PUSH_CONFIG_RE.match(key.head) and not plain) or not key.head:
                chain.push_config = True
            if low.startswith("branch.") or not key.head:
                chain.upstream = True
            if not key.dynamic and val is not None:
                if not val.dynamic:
                    chain.config[low] = val.value
                m = re.match(r"^remote\.(.+)\.(url|pushurl)$", key.value, re.I)
                if m:
                    chain.remotes[m.group(1)] = val
            return
        if sub == "remote":
            o = read_options(g.args, REMOTE_SPEC)
            pos = o.positionals
            verb = pos[0].value if pos and not pos[0].dynamic else None
            if verb in ("add", "set-url") and len(pos) >= 3:
                if pos[1].dynamic:
                    chain.remotes[None] = pos[2]        # some remote: any name may be this one
                else:
                    chain.remotes[pos[1].value] = pos[2]
            elif verb == "rename" and len(pos) >= 3 and not pos[2].dynamic:
                old = None if pos[1].dynamic else chain.remotes.get(pos[1].value)
                if old is None and not pos[1].dynamic and state.cwd_known:
                    r = self.ctx.git_at((state.cwd, None), ["config", "--get", "remote.%s.url" % pos[1].value])
                    old = static_word(r[1].strip()) if r and r[0] == 0 and r[1].strip() else None
                chain.remotes[pos[2].value] = old if old is not None else wildcard_word()
            return
        if sub == "branch":
            o = read_options(g.args, GIT_SPECS["branch"])
            if o.has("--move", "-M"):
                state.sticky = True
                chain.moved = True
            if o.has("--set-upstream-to", "--unset-upstream"):
                # the upstream it names is where a later push may land — read when it is
                # written out (`-u origin/feat`), unknown otherwise
                up = None if o.has("--unset-upstream") else o.value("--set-upstream-to")
                names = None
                if up is not None and not up.dynamic and not up.glob and up.value:
                    remote, _, rest = up.value.partition("/")
                    if None in chain.remotes or remote in chain.remotes:
                        names = None        # a remote the call itself (re)defined
                    elif remote in self.ctx.remotes() and rest:
                        names = {rest}
                    else:
                        # a local branch — or a remote the gate does not list here: both readings
                        names = {up.value} | ({rest} if rest else set())
                if names is None:
                    chain.push_config = True
                else:
                    chain.upstreams |= names
                chain.upstream = True
            elif not o.has("--delete", "-D", "--list", "--show-current") and o.positionals:
                # `git branch [-f] <name> [<start>]`: the name is that revision from here on
                pos = o.positionals
                if not pos[0].dynamic:
                    chain.refmap[pos[0].value] = None if (len(pos) > 1 and pos[1].dynamic) else \
                        (pos[1].value if len(pos) > 1 else "HEAD")
            return
        if sub in ("fetch", "pull"):
            o = read_options(g.args, GIT_SPECS[sub])
            pos = o.positionals
            own = (not pos or (not pos[0].dynamic and pos[0].value in self.ctx.remotes()
                               and pos[0].value not in chain.remotes and None not in chain.remotes)) \
                and len(pos) >= 2 and all(not w.dynamic and ":" not in w.value
                                          and self.ctx.is_default(normalize_ref(w.value, dwim=True) or "")
                                          for w in pos[1:])
            chain.fetched = "own" if (own and chain.fetched != "other") else "other"
            return
        if sub == "bisect":
            # (`bisect start|reset|good|bad` check a commit or a branch out)
            state.sticky = True
            chain.moved = True
            chain.lost = True
            return
        if sub == "rebase":
            o = read_options(g.args, GIT_SPECS[sub])
            pos = o.positionals
            if o.has(*SEQUENCER_FLAGS):
                return
            branch = pos[0] if (o.has("--root") and pos) else (pos[1] if len(pos) >= 2 else None)
            if any(w.dynamic and w.split for w in pos):
                self.note_switch(inv, seg, state, prev, "?", maybe=True)
            elif branch is not None:
                # `git rebase <upstream> <branch>` checks <branch> out first, and stays on it
                self.note_switch(inv, seg, state, prev, "?" if branch.dynamic else branch.value)
            return
        if sub == "symbolic-ref":
            o = read_options(g.args, GIT_SPECS[sub])
            pos = o.positionals
            if len(pos) >= 2 and not pos[0].dynamic and pos[0].value == "HEAD":
                # `git symbolic-ref HEAD refs/heads/x` puts HEAD on x, like a switch
                target = "?" if pos[1].dynamic else (normalize_ref(pos[1].value) or "?")
                self.note_switch(inv, seg, state, prev, target)
            return
        if sub not in ("switch", "checkout"):
            return
        o = read_options(g.args, GIT_SPECS[sub])
        made = created_branch(g, o)
        place = self.git_place(inv, state)
        key = self.ctx.checkout_key(place) if place is not None else None
        if made is None:
            target = self.switch_target(g, o, state)
            if target is not False:
                self.note_switch(inv, seg, state, prev, target, place)
        elif made[0].dynamic:
            if made[2]:
                self.note_switch(inv, seg, state, prev, "?", place)   # `-B "$B"`: maybe the default
        elif key is None:
            chain.lost = True
        elif seg.sep == "&&" and (prev is None or prev.sep != "||"):
            # `git switch -c feat && …`: the rest of the chain only runs once HEAD is on
            # `feat`. Not after `;` (a failed switch leaves HEAD where it was) nor after
            # `a || git switch -c x` (the switch may not run at all) — and only until the
            # `&&` chain ends (Chain.settle).
            before = chain.switched.get(key)
            if before is None:
                before = {chain.made[key][0]} if key in chain.made else {self.ctx.head_at(place) or None}
            chain.pending.setdefault(key, set(before))
            chain.made[key] = (made[0].value, made[1])
            chain.switched.pop(key, None)
            chain.guess.pop(key, None)
            pos = o.positionals
            chain.refmap[made[0].value] = None if (pos and pos[0].dynamic) else (pos[0].value if pos else "HEAD")
            return
        elif key in chain.switched:
            # (`git checkout -b x; …`: it most likely worked — where it was before is a guess)
            chain.guess[key] = set(chain.guess.get(key, ())) | (set(chain.switched[key]) - {made[0].value})
            chain.switched[key] = chain.switched[key] | {made[0].value}
        if sub == "switch" or o.after is None:
            state.sticky = True
            chain.moved = True

    def switch_target(self, g, o, state):
        """The branch `git checkout <b>` / `git switch <b>` leaves HEAD on: its name, "?" when
        it is computed at run time (or `-`), None when HEAD is detached, False when the command
        checks files out and HEAD stays (`git checkout <rev> <path>`, `-p`, `-- <paths>`)."""
        pos = o.positionals
        if g.sub == "checkout":
            if o.after or o.has("--patch", "--pathspec-from-file"):
                return False
            if o.after is None and len(pos) >= 2 and not any(w.dynamic and w.split for w in pos):
                return False                      # `git checkout <rev> <path>…` (not `$Q main`)
        if o.has("--detach"):
            return None
        if not pos:
            return False
        if pos[0].dynamic or pos[0].value in ("-", "@{-1}"):
            return "?"
        if o.has("--track") and "/" in pos[0].value:
            return pos[0].value.split("/", 1)[1]  # `--track origin/main` makes and checks out `main`
        if g.sub == "checkout" and o.after is None:
            if pos[0].glob:
                return "?"                        # `git checkout mai[n]`: the branch, if no file matches
            if self.pathish(pos[0], state):
                # a file of that name: git checks the branch out all the same when one exists
                return "?" if (self.ctx.is_default(pos[0].value) or "/" not in pos[0].value
                               and pos[0].value not in (".", "..")) and len(pos) == 1 \
                    and self.branch_exists(pos[0].value, state) else False
        return pos[0].value

    def branch_exists(self, name, state):
        if not state.cwd_known:
            return True
        r = self.ctx.git_at((state.cwd, None), ["rev-parse", "--verify", "-q", "refs/heads/" + name])
        return r is None or r[0] == 0

    def note_switch(self, inv, seg, state, prev, target, place=False, maybe=False):
        """HEAD of the checkout a git command works on may now be on `target` — the default
        branch floor (defaultbranch.py) needs to know. Only after `&&` is it surely there, and
        only until that `&&` chain ends (Chain.settle). `maybe`: the command may not switch."""
        chain = state.chain
        chain.moved = True
        state.sticky = True
        if place is False:
            place = self.git_place(inv, state)
        if place is None:
            chain.lost = True
            return
        key = self.ctx.checkout_key(place)
        before = chain.switched.get(key)
        if before is None:
            before = {chain.made[key][0]} if key in chain.made else {self.ctx.head_at(place) or None}
        old = set(chain.guess.get(key, ()))
        if not maybe and seg.sep == "&&" and (prev is None or prev.sep != "||"):
            names = {target}
            guess = set()
            chain.pending.setdefault(key, set(before))
        else:
            names = {target} | set(before)
            guess = old - {target}
        if "?" in names:
            # a name the gate cannot read (`git checkout -`, `"$B"`): maybe a default branch —
            # one that exists. Kept as a guess: what follows is unsure, not refused.
            names.discard("?")
            there = {d for d in self.ctx.defaults() if self.default_exists(d, place)}
            guess |= there - names
            names |= there
        chain.switched[key] = names
        chain.guess[key] = guess
        chain.made.pop(key, None)

    def default_exists(self, name, place):
        for pat in ("refs/heads/" + name, "refs/remotes/*/" + name):
            r = self.ctx.git_at(place, ["for-each-ref", "--count=1", "--format=%(refname)", pat])
            if r is None or (r[0] == 0 and r[1].strip()):
                return True
        return False

    def classify_dynamic_dir(self, w, state):
        t = w.raw
        if len(t) >= 2 and t[0] == t[-1] == '"':
            t = t[1:-1]
        # Only $HOME: CLAUDE_PROJECT_DIR is set for hooks but usually NOT in the agent's
        # Bash call, so resolving it here could judge the branch in the wrong directory.
        val = home_dir()
        t = t.replace("${HOME}", val).replace("$HOME", val)
        if "$" in t or "`" in t or "'" in t or '"' in t or "\\" in t:
            return None
        return t


# ══ core/hooks/gate/safe.py ══════════════════════════════════════════════════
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


# ══ core/hooks/gate/preflight.py ═════════════════════════════════════════════
# ── preflight phase gate ─────────────────────────────────────────────────────
HEX_RE = re.compile(r"^[0-9a-f]{40}([0-9a-f]{24})?$")
DIGEST_EXCLUDES = (".claude", "specs")
# with it on, git leaves out what changed outside the sparse folders, or fails
NO_SPARSE = ["-c", "core.sparseCheckout=false"]
SUBMODULE_DEPTH = 10      # submodules in submodules: past this, no digest


def _git_bytes(args, top, env, data=None, timeout=10.0):
    """git's stdout as bytes (a file name is bytes, never decoded here), None on failure."""
    left = remaining()
    if left <= 0.05:
        raise TimedOut()
    try:
        p = subprocess.run(["git"] + args, cwd=top, env=env, input=data if data is not None else b"",
                           stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=min(timeout, left))
    except subprocess.TimeoutExpired:
        raise TimedOut()
    except Exception:
        return None
    return p.stdout if p.returncode == 0 else None


def _on_disk(top, names):
    """Which of these names are on disk. A folder that is not there is asked for once."""
    root = os.fsencode(top)
    dirs = {}
    out = []
    for n in names:
        d = os.path.dirname(n)
        if d not in dirs:
            dirs[d] = not d or os.path.lexists(os.path.join(root, d))
        if dirs[d] and os.path.lexists(os.path.join(root, n)):
            out.append(n)
    return out


def _unhide(top, env):
    """Take assume-unchanged and skip-worktree off the entries of the throwaway index, so that git
    looks at those files again. In a sparse checkout a file that is not on disk keeps
    skip-worktree: it was left out, not deleted (lib/git.cjs unhide). False when git fails."""
    listed = _git_bytes(NO_SPARSE + ["ls-files", "-v", "-z"], top, env)
    if listed is None:
        return False
    assumed, skipped = [], []
    for row in listed.split(b"\0"):           # `<tag> <name>`: a small letter is assume-unchanged, S skip-worktree
        if row[:1].islower():
            assumed.append(row[2:])
        if row[:1] in (b"S", b"s"):
            skipped.append(row[2:])
    if skipped and (_git_bytes(["config", "--bool", "core.sparseCheckout"], top, env) or b"").strip() == b"true":
        skipped = _on_disk(top, skipped)
    for flag, names in (("--no-assume-unchanged", assumed), ("--no-skip-worktree", skipped)):
        if names and _git_bytes(NO_SPARSE + ["update-index", "-z", flag, "--stdin"], top, env,
                                b"".join(n + b"\0" for n in names)) is None:
            return False
    return True


def _pin_submodules(top, env, depth):
    """git records a submodule as the commit it is on, whatever its files hold. In the throwaway index,
    the entry of each one whose content is not that commit's gets the tree id of its content (git does
    not look an entry of that kind up). A clean one, or one that is not checked out, keeps its commit
    (lib/git.cjs pinSubmodules). False when git fails, in one of them too."""
    listed = _git_bytes(NO_SPARSE + ["ls-files", "-s", "-z"], top, env)
    if listed is None:
        return False
    rows = b""
    for row in listed.split(b"\0"):           # `<mode> <id> <stage>\t<name>`
        if not row.startswith(b"160000 "):
            continue
        name = row.split(b"\t", 1)[1]
        if not _on_disk(top, [name + b"/.git"]):
            continue
        sub = os.path.join(top, os.fsdecode(name))
        # its `.claude` and `specs` count: the pipeline writes only in those of the project
        tree = tree_digest(sub, (), depth + 1) if depth < SUBMODULE_DEPTH else None
        if not tree:
            return False
        was = _git_bytes(["rev-parse", "-q", "--verify", row.split(b" ")[1].decode() + "^{tree}"], sub, git_env())
        if (was or b"").strip() != tree.encode():
            rows += b"160000 " + tree.encode() + b"\t" + name + b"\0"
    return not rows or _git_bytes(NO_SPARSE + ["update-index", "-z", "--index-info"], top, env, rows) is not None


def tree_digest(top, excludes, depth=0):
    """The digest preflight.cjs stamps: the git tree id of the working tree of the whole checkout
    `top`, built in a throwaway index seeded from the real one, with `excludes` dropped and submodules
    by what they hold (`depth`: how many this one is in). Must stay identical to lib/git.cjs treeDigest.
    Returns the tree id, None on failure; raises TimedOut when the budget is spent."""
    tmp = None
    try:
        r = _git_bytes(["rev-parse", "--show-prefix", "--absolute-git-dir"], top, git_env())
        if not r or r[:1] != b"\n":             # a prefix: no repository there, git took the one around it
            return None
        real_index = os.path.join(os.fsdecode(r.strip(b"\r\n")), "index")
        fd, tmp = tempfile.mkstemp(prefix="cohorte-idx-")
        os.close(fd)
        env = git_env({"GIT_INDEX_FILE": tmp})
        if os.path.exists(real_index):
            # with the index's own mtime: git checks an entry written in the same second against it, so
            # the copy trusts exactly the entries the real index would
            st = os.stat(real_index)
            shutil.copyfile(real_index, tmp)
            os.utime(tmp, ns=(st.st_atime_ns, st.st_mtime_ns // 1000000 * 1000000))
            if not _unhide(top, env):
                return None
        else:
            os.unlink(tmp)
        if excludes:
            run_git(["rm", "--cached", "-f", "-r", "-q", "--ignore-unmatch", "--"] + list(excludes),
                    top, timeout=10, env=env, raise_timeout=True)

        def add(names):
            r = run_git(NO_SPARSE + ["add", "-A", "--", "."] + [":(exclude)%s" % e for e in names],
                        top, timeout=30, env=env, raise_timeout=True)
            return bool(r) and r[0] == 0

        def ignored(e):
            r = run_git(["check-ignore", "-q", "--no-index", "--", e], top, env=env, raise_timeout=True)
            return bool(r) and r[0] == 0

        # git ends with 1 when told to leave out a path .gitignore already ignores as a whole (`.claude/`):
        # such a path needs no telling (lib/git.cjs addAll)
        if not add(excludes):
            named = [e for e in excludes if not ignored(e)]
            if len(named) == len(excludes) or not add(named):
                return None
        if not _pin_submodules(top, env, depth):
            return None
        out = run_git(["write-tree"], top, timeout=10, env=env, raise_timeout=True)
        if not out or out[0] != 0:
            return None
        return out[1].strip() or None
    finally:
        for p in ((tmp, tmp + ".lock") if tmp else ()):
            try:
                os.unlink(p)
            except Exception:
                pass


class Dispatch(object):
    def __init__(self, ctx):
        self.ctx = ctx
        self._digest = None

    def current_digest(self, top):
        """The digest of the dispatch checkout, always the whole of it, wherever in it the dispatch
        comes from: "" when it cannot be computed, "timeout" when the budget is spent."""
        if self._digest is None:
            try:
                self._digest = tree_digest(top, DIGEST_EXCLUDES) or ""
            except TimedOut:
                self._digest = "timeout"
        return self._digest

    def check_stamp(self, path, top, max_age):
        try:
            with open(path, "r", encoding="utf-8", errors="replace") as fh:
                raw = fh.read(4096)
        except Exception:
            return "the preflight stamp can't be read"
        fields = raw.split()
        if not fields:
            return "the preflight stamp is empty"
        try:
            epoch = float(fields[0])
            if epoch != epoch or epoch in (float("inf"), float("-inf")):
                raise ValueError()
        except ValueError:
            return "the preflight stamp is unreadable (expected `<epoch> <sha> <digest>`)"
        now = time.time()
        if epoch > now + 60:
            return "the preflight stamp is dated in the future (forged, or a clock problem)"
        if max_age <= 0:
            return "preflight.max_age_minutes is 0, so every stamp counts as stale"
        age_min = (now - epoch) / 60
        if age_min > max_age:
            return "the preflight stamp is %.0f min old (max %g)" % (age_min, max_age)
        if top is None:
            return None        # not a git checkout: freshness is all that can be checked
        if len(fields) < 3:
            return ("the preflight stamp has no content digest (a legacy or hand-written stamp "
                    "— expected `<epoch> <sha> <digest>`)")
        digest = fields[2].lower()
        if digest == "none" or not HEX_RE.match(digest):
            return "the preflight stamp has no valid content digest"
        current = self.current_digest(top)
        if current == "timeout":
            return "the code digest could not be computed within the gate's time budget"
        if not current:
            return "the current code digest could not be computed"
        if digest != current:
            return ("the code changed since the preflight ran (or the stamp was made for "
                    "another checkout)")
        return None

    def evaluate(self, tool_input, cwd):
        ctx = self.ctx
        sub = tool_input.get("subagent_type")
        if sub is None:
            sub = tool_input.get("agent_type", "")
        if sub is None:
            sub = ""
        if not isinstance(sub, str):
            raise TypeError("tool_input.subagent_type is not a string")
        if ctx.errors:
            return ("ask", "gate-config.json is invalid (%s), so the preflight phase gate can't be "
                    "evaluated — fix it, then confirm this dispatch" % "; ".join(ctx.errors))
        pf = ctx.cfg["preflight"]
        if not pf or not pf["enabled"] or not sub:
            return None
        if not any(sub == a or sub.endswith(":" + a) for a in pf["agents"]):
            return None
        top = None
        if cwd:
            top = git_top_and_common(cwd)[0]
        if top is None and remaining() <= 0.05:
            why = "the checkout could not be inspected within the gate's time budget"
            return ("ask", "Phase gate: dispatching `%s`, but %s — confirm to dispatch anyway."
                    % (sub, why))
        cands = []
        for d in ([top] if top else []) + ctx.roots:
            p = os.path.join(d, ".claude", "preflight.ok")
            if os.path.isfile(p) and p not in cands:
                cands.append(p)
        if not cands:
            why = "no preflight stamp was found (.claude/preflight.ok)"
        else:
            why = None
            for p in cands:
                r = self.check_stamp(p, top, pf["max_age_minutes"])
                if r is None:
                    return None
                why = why or r
        return ("ask", "Phase gate: dispatching `%s`, but %s. Run the deterministic pre-flight "
                "first (node <core>/pipeline/scripts/preflight.cjs — typecheck + lint + tests, from this "
                "checkout) so agents never review red code, or confirm to dispatch anyway "
                "(PIPELINE.md gate.preflight)." % (sub, why))


# ══ core/hooks/gate/evaluate.py ══════════════════════════════════════════════
# ── evaluation ───────────────────────────────────────────────────────────────
DISPATCH_TOOLS = {"Task", "Agent"}
EDIT_TOOLS = {"Write", "Edit", "MultiEdit", "NotebookEdit"}
# Tools whose `command` a POSIX shell runs: Monitor runs it as Bash does, in the background
POSIX_SHELL_TOOLS = {"Bash", "Monitor"}
SHELL_TOOLS = POSIX_SHELL_TOOLS | {"PowerShell"}
GATED_TOOLS = SHELL_TOOLS | DISPATCH_TOOLS | EDIT_TOOLS
UNATTENDED_MODES = {"bypassPermissions", "dontAsk"}


class PayloadError(Exception):
    pass


def default_cwd():
    env = os.environ.get("CLAUDE_PROJECT_DIR") or ""
    if env and os.path.isdir(env):
        return env
    try:
        return os.getcwd()
    except Exception:
        return None


def edit_targets(ti):
    """Every path a Write/Edit/MultiEdit/NotebookEdit call names. Only Write and Edit have a
    documented schema (`file_path`); `notebook_path` and per-edit `file_path`s are read
    defensively."""
    out = []
    for k in ("file_path", "notebook_path"):
        v = ti.get(k)
        if isinstance(v, str) and v and v not in out:
            out.append(v)
    edits = ti.get("edits")
    if isinstance(edits, list):
        for e in edits:
            v = e.get("file_path") if isinstance(e, dict) else None
            if isinstance(v, str) and v and v not in out:
                out.append(v)
    return out


def edit_path(ctx, fp):
    """The absolute path an edit tool's `file_path` names: `~` first (the tool reads it as the
    home folder), then the session's directory."""
    p = expand_home(fp)
    if not os.path.isabs(p):
        p = os.path.join(ctx.cwd0 or os.getcwd(), p)
    return os.path.normpath(p)


def edit_ownership(ctx, tool, targets):
    """Surface ownership for an edit tool: a deny, or None. Fails closed — the caller is a
    known surface agent, so a target the gate can't find or judge is refused."""
    if not targets:
        return ("deny", "`%s` by surface agent `%s` names no file path the gate can check "
                "(surface ownership) — refused" % (tool, ctx.owner.agent))
    for fp in targets:
        try:
            p = edit_path(ctx, fp)
            why = ctx.owner.judge(p)
        except Exception as e:
            why = "surface ownership could not be checked (%s: %s) — refused" % (type(e).__name__, e)
        if why:
            return ("deny", "`%s` of `%s` refused: %s" % (tool, fp, why))
    return None


DETACHED_REASON = ("Cohorte gate: denied in a background run (nobody can answer a permission here): read files "
                   "with the Read tool or the read-only shell commands the gate allows (cat, grep, rg, find, ls, "
                   "`sed -n`, `git diff`, `git log`, `git show`), write with Write/Edit, delete a file of the ticket "
                   "with `git rm <file>` (the lead, not a surface agent), and run the commands the project's profile declares (test, lint, typecheck, build, format, generate). Adapt and go on "
                   "— do not retry this command.")
# (Claude Code knows the run's grants as `Bash(…)` rules, which say nothing of its PowerShell tool)
PS_GRANTED = ("allow", "Cohorte gate: allowed without asking (granted to this run)")
# What an agent can do about a command the gate could not read, where nobody can confirm it.
UNSURE_HOW = ("Write it so the gate can read it: one command per call, literal command names and paths, no "
              "code computed, downloaded or piped into a shell or an interpreter")


def log_denied(cmd):
    """One line per command refused in a detached drive (COHORTE_DENY_LOG), for `--status` and
    the autonomy metrics."""
    log = os.environ.get("COHORTE_DENY_LOG")
    if not log:
        return
    try:
        os.makedirs(os.path.dirname(log), exist_ok=True)
        with open(log, "a") as fh:
            fh.write(json.dumps({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "command": cmd[:500]}) + "\n")
    except Exception:
        pass


def is_detached():
    return os.environ.get("COHORTE_DETACHED") == "1"


PKG_INSTALLERS = {"npm", "pnpm", "yarn", "bun"}
PKG_INSTALL_VERBS = {"install", "i", "add", "ci", "clean-install", "uninstall", "remove", "rm", "un",
                     "update", "up", "upgrade"}


def is_install(text):
    """Whether one simple command, as written, is a package manager changing or installing the
    dependencies: `npm install -D yaml@^2.9.1 -w @p/api`, `pnpm add "zod@^3"`, `npm ci`, a bare
    `yarn`, `yarn workspace @p/api add zod`. The words as the shell reads them — a quoted
    version range is the same word —, literal words only, nothing redirected, the verb first
    among the words that are not options."""
    try:
        segs = parse_command(text)
    except ParseError:
        return False
    if len(segs) != 1 or segs[0].redirs or segs[0].heredocs or segs[0].subshell or segs[0].funcdef:
        return False
    if any(w.dynamic or w.glob or w.substs or re.search(r"\s", w.value) for w in segs[0].words):
        return False
    words = [w.value for w in segs[0].words]
    if not words or words[0] not in PKG_INSTALLERS:
        return False
    if words == ["yarn"]:
        return True                     # (a bare `yarn` installs)
    if words[0] == "yarn" and len(words) > 3 and words[1] == "workspace" and not words[2].startswith("-"):
        words = words[:1] + words[3:]   # `yarn workspace <name> add …`
    if len(words) < 2:
        return False
    skip = False
    for w in words[1:]:
        if skip:
            skip = False
            continue
        if w.startswith("-"):
            skip = w in ("-w", "--workspace", "-C", "--prefix", "--dir", "--cwd", "--filter", "-F")
            continue
        return w in PKG_INSTALL_VERBS
    return False


def safe_powershell(ctx, read):
    """Why a PowerShell call is safe to run without asking, or None: the plain commands it amounts
    to are, and no rule of the settings refuses or asks for what was written."""
    if read.plain is None or isinstance(ctx.approvals().judge_powershell(read), tuple):
        return None
    return SafeCommands(ctx).judge(read.plain)


def detached_deny(ctx, cmd, read=None):
    """1.5.4: in a detached drive (COHORTE_DETACHED=1, set by the engine on the claude child), a command the gate
    would leave to Claude Code's permission prompt is denied instead — nobody would answer the prompt, and the whole
    ticket would stop. What the Claude Code settings or the run's own grants (COHORTE_ALLOWED) allow stays allowed.
    Each denial is logged (COHORTE_DENY_LOG) for `--status` and the autonomy metrics. `read`: the
    reading of a PowerShell call: only the grants written for that tool hold for it."""
    if not is_detached():
        return None
    said = cmd
    try:
        if (ctx.approvals().judge(cmd) if read is None else ctx.approvals().judge_powershell(read)) == "allow":
            return None
    except Exception:
        pass
    try:
        grants = json.loads(os.environ.get("COHORTE_ALLOWED") or "[]")
    except Exception:
        grants = []
    contents = []
    for g in grants if isinstance(grants, list) else []:
        m = re.match(r"^PowerShell\((.*)\)$" if read is not None else r"^Bash\((.*)\)$", g, re.S) if isinstance(g, str) else None
        if m:
            contents.append(m.group(1))
    granted = set()             # the plain commands that match a grant as PowerShell spells them
    if read is not None:
        if contents and ps_allows(read, contents):
            return PS_GRANTED
        cmd = read.plain or ""
        for texts, plain, n in ps_spellings(read) if contents and cmd else ():
            if plain and ps_granted(read, texts, n, contents):
                granted.update(" ".join(t.split()) for t in texts)

    def mine(text):
        return any(rule_matches(c, text) for c in contents) if read is None else " ".join(text.split()) in granted
    # each command of the call is granted or one the gate allows by itself (`git commit -m x
    # 2>&1 | tail -3`, `git add -A && git status`)
    try:
        if contents and SafeCommands(ctx).covered(cmd, mine):
            if read is not None and all(p for _, p in ctx.approvals().simple_commands(cmd) or [("", False)]):
                return PS_GRANTED
            return None
    except Exception:
        pass
    # a dependency change (`npm install -D yaml -w @p/api`) is a question for a person, held
    # at CP2 — refused outright, an agent went on by editing the lockfile by hand
    try:
        hit = []

        def ok(text):
            if mine(text):
                return True
            if is_install(text):
                hit.append(text)
                return True
            return False

        if SafeCommands(ctx).covered(cmd, ok) and hit:
            return ("ask", "`%s` changes the project's dependencies and runs the packages' install "
                    "scripts: in a background run a person confirms it (the question waits for them). "
                    "If it is refused, report the dependency you need and stop there — never edit "
                    "the lockfile by hand" % short(hit[0], 80))
    except Exception:
        pass
    log_denied(said)
    return ("deny", DETACHED_REASON if read is None else DETACHED_REASON.replace(
        "(cat, grep, rg, find, ls, `sed -n`, ", "(Get-Content, Select-String, Get-ChildItem, Test-Path, "))


def added_dirs():
    """COH-51: the folders the engine added to a stage run (`--add-dir`), with the parts of each it
    may write: COHORTE_ADD_DIRS = [{"dir": "<main checkout>", "write": ["specs"]}]. Claude Code
    accepts every edit in an added folder under acceptEdits — the gate keeps them to `write`."""
    try:
        v = json.loads(os.environ.get("COHORTE_ADD_DIRS") or "[]")
    except Exception:
        return []
    out = []
    for e in v if isinstance(v, list) else []:
        d = e.get("dir") if isinstance(e, dict) else None
        w = e.get("write") if isinstance(e, dict) else None
        if isinstance(d, str) and os.path.isabs(d):
            out.append((os.path.realpath(d), [x for x in (w or []) if isinstance(x, str) and x
                                               and ".." not in x.replace("\\", "/").split("/")]))
    return out


def added_dir_write(ctx, tool, targets):
    """A deny for an edit inside an added folder (and outside the run's own checkout) that is not
    under one of its writable parts, else None."""
    dirs = added_dirs()
    if not dirs and os.environ.get("COHORTE_DETACHED") != "1":
        return None
    own = os.path.realpath(ctx.top0) if ctx.top0 else (ctx.cwd0 or None)

    def under(p, real, root):
        # by identity: another letter case, a firmlink or a symlink names the same folder
        return ctx.under(p, root, strict=True) or ctx.under(real, root, strict=True)

    for fp in targets:
        p = edit_path(ctx, fp)
        real = os.path.join(os.path.realpath(os.path.dirname(p)), os.path.basename(p))
        if own and under(p, real, own):
            continue
        for d, writable in dirs:
            if not under(p, real, d):
                continue
            if any(under(p, real, os.path.join(d, w)) for w in writable):
                continue
            return ("deny", "`%s` of `%s` refused: this stage may read the main checkout (%s) but "
                    "write only under %s there — write in your own worktree instead"
                    % (tool, fp, d, ", ".join(w + "/" for w in writable) or "nothing"))
        if os.environ.get("COHORTE_DETACHED") == "1" and own and \
                not any(under(p, real, os.path.join(d, w)) for d, ws in dirs for w in ws) and \
                not any(under(p, real, c) for c in config_dirs()):
            # outside every folder the run may write: Claude Code would ask, and nobody answers here
            return ("deny", "`%s` of `%s` refused: a background run writes only inside its worktree "
                    "(%s) — put work files such as a commit message or a PR body under specs/reports/ "
                    "there, never in /tmp" % (tool, fp, own))
    return None


def evaluate(payload):
    """The decision for one PreToolUse payload: None (allow) or (decision, reason)."""
    GIT_SAID.clear()
    tool = payload.get("tool_name")
    if not isinstance(tool, str):
        raise PayloadError("tool_name is missing or not a string")
    if tool not in GATED_TOOLS:
        return None
    cwd = payload.get("cwd")
    if not isinstance(cwd, str) or not cwd or not os.path.isdir(cwd):
        cwd = default_cwd()
    mode = payload.get("permission_mode")
    if not isinstance(mode, str):
        mode = None
    ctx = Ctx(cwd, mode)
    if not ctx.active:
        return None
    ti = payload.get("tool_input")
    if not isinstance(ti, dict):
        raise PayloadError("tool_input is not an object")
    decision = None
    if tool in SHELL_TOOLS or tool in EDIT_TOOLS:
        ctx.owner = Ownership.load(ctx, payload)
    if tool == "Monitor" and ti.get("command") is None and isinstance(ti.get("ws"), dict):
        return None                   # a WebSocket it listens to: no command runs
    if tool in SHELL_TOOLS:
        cmd = ti.get("command")
        if not isinstance(cmd, str):
            raise PayloadError("tool_input.command is not a string")
        an = Analyzer(ctx)
        read = None         # what a PowerShell call was read as (powershell.py)
        if tool == "PowerShell":
            read = an.analyze_powershell(cmd, State(ctx.cwd0), 0)
        else:
            an.analyze_text(cmd, State(ctx.cwd0), 0)
        decision = an.verdict()
        if ctx.errors and (decision is None or decision[0] != "deny"):
            decision = ("ask", "gate-config.json is invalid (%s), so every command needs "
                        "confirmation until it is fixed (the hard floor and self-protection "
                        "still apply)" % "; ".join(ctx.errors))
        if decision is None and not ctx.errors:
            # Nothing to deny or ask: allow outright what is safe (safe.py), so Claude Code
            # doesn't prompt for a read-only pipeline or a write under the temp directory.
            why = SafeCommands(ctx).judge(cmd) if read is None else safe_powershell(ctx, read)
            if why:
                return "allow", "Cohorte gate: allowed without asking (%s)" % why
            denied = detached_deny(ctx, cmd, read)
            if denied and denied[0] in ("deny", "allow"):
                return denied
            decision = denied         # (a question: mapped below like any other)
    elif tool in DISPATCH_TOOLS:
        decision = Dispatch(ctx).evaluate(ti, ctx.cwd0)
    else:
        targets = edit_targets(ti)
        if ctx.owner is not None:
            decision = edit_ownership(ctx, tool, targets)
        if decision is None:
            decision = added_dir_write(ctx, tool, targets)
        for fp in targets if decision is None else ():
            p = edit_path(ctx, fp)
            if ctx.in_core(p):
                decision = ("deny", "`%s` of `%s` refused: it is inside the machine-wide cohorte "
                            "install (the core every project runs, the flow's state, the global "
                            "cohorte-* commands, agents and workflows) — agents never write there "
                            "(self-protection); `cohorte update`, run by the human, is how it "
                            "changes" % (tool, fp))
                break
            if ctx.is_protected(p):
                decision = ("ask", "`%s` edits `%s`, a file the Cohorte gate depends on "
                            "(self-protection) — confirm this change is intended" % (tool, fp))
                break
    if decision is None:
        return None
    level, reason = decision
    if level == "unsure":
        # The gate could not read or determine what would run. Where a person is there, they
        # confirm, like an "ask". Where nobody is (an unattended permission mode, a detached
        # drive), it is refused, with how to write the command so that the gate can read it — a
        # question held for a person would only say "the gate does not know".
        where = ("permission mode `%s` has nobody to confirm" % mode if mode in UNATTENDED_MODES
                 else "a background run has nobody to confirm" if is_detached() else None)
        if where is None:
            level = "ask"
        else:
            if is_detached() and isinstance(ti.get("command"), str):
                log_denied(ti["command"])
            # ("— confirm" is for a person: nobody is asked here)
            return "deny", "Cohorte gate: " + re.sub(r"\s+—\s+confirm\b", "", reason) + unsure_hint(where)
    if level == "ask" and mode in UNATTENDED_MODES:
        level = "deny"
        reason += unattended_hint(mode, reason, tool)
    return level, "Cohorte gate: " + reason


def unsure_hint(where):
    """What the agent can do about a command the gate could not read, where nobody confirms."""
    return " (refused, not asked: %s. %s.)" % (where, UNSURE_HOW)


def unattended_hint(mode, reason, tool="Bash"):
    """What a human can do about an "ask" that became a deny because nobody can answer it. The
    gate has no allow list: a hook "ask" can't be pre-approved from settings.json."""
    how = ["run it from a session in `default` or `acceptEdits` mode, where the gate asks "
           "instead of refusing"]
    if "gate-config.json" in reason or "is gated" in reason or "gated command" in reason:
        how.append("if this rule should not stop unattended runs, change or remove it in the "
                   "profile's gate block (PIPELINE.md) and run /cohorte-update, which "
                   "regenerates .claude/gate-config.json (`deny`/`ask`/`ask_on_default_branch`; "
                   "there is no allow list)")
    if "default branch" in reason:
        how.append("or do it on a feature branch, where `ask_on_default_branch` rules don't fire")
    if "without a permission prompt of its own" in reason:
        how.append("or, for a command the pipeline should run unattended, declare it in the "
                   "profile (PIPELINE.md `commands`, a surface's `*_cmd`) and run `cohorte sync`, "
                   "or add a `%s(…)` rule to permissions.allow in .claude/settings.json" % (
                       "PowerShell" if tool == "PowerShell" else "Bash"))
    if "ship-check has not passed" in reason:
        how.append("or run node <core>/pipeline/scripts/ship-check.cjs <id> (/cohorte-ship does it) so the "
                   "pushed code is the code that passed; `\"ship_check\": false` in gate-config.json "
                   "turns this check off")
    if "run time" in reason or "can't parse" in reason or "can't check" in reason:
        how.append("or write the command with literal paths and arguments so the gate can check it")
    return (" (denied outright: permission mode `%s` has nobody to confirm. To allow it: %s. "
            "Agent: report this to the human; don't reword the command to get past the gate.)"
            % (mode, "; ".join(how)))


# ══ core/hooks/gate/main.py ══════════════════════════════════════════════════
# ── entry points ─────────────────────────────────────────────────────────────
def emit(decision, reason):
    sys.stdout.write(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": decision,
        "permissionDecisionReason": reason,
    }}) + "\n")


def refusal(e):
    """The sentence for a call the gate could not judge; the error itself goes to stderr, for whoever mends it."""
    if isinstance(e, TooSlow):
        return ("Cohorte gate: this call takes more than %d seconds to check, so it is refused (fail closed). "
                "Agent: split it into shorter, plainer commands." % LIMIT_S)
    warn("%s: %s" % (type(e).__name__, e))
    return ("Cohorte gate failed closed: the gate met an error of its own while it read this call, so nothing was "
            "checked and the call is refused. Agent: write it as plainer commands, one per call, and tell the human.")


def is_active_fallback(payload=None):
    try:
        cwd = None
        if isinstance(payload, dict) and isinstance(payload.get("cwd"), str) \
                and os.path.isdir(payload["cwd"]):
            cwd = payload["cwd"]
        return Ctx(cwd or default_cwd(), None).active
    except Exception:
        return True


def hook(raw):
    try:
        payload = json.loads(raw) if raw and raw.strip() else None
    except Exception:
        payload = None
    if not isinstance(payload, dict):
        # Not a payload at all ⇒ nothing to gate. Something that looks like a tool call we
        # can't read ⇒ refuse it in an active project (fail closed).
        if re.search(r'"tool_(name|input)"', raw or "") and is_active_fallback():
            emit("deny", "Cohorte gate: the hook payload is not valid JSON, so this tool call "
                 "can't be checked — refused for safety (fail closed).")
        return 0
    tool = payload.get("tool_name")
    done = watch()
    try:
        decision = evaluate(payload)
        done()
    except (Exception, TooSlow) as e:
        done()
        if (not isinstance(tool, str) or tool in SHELL_TOOLS or tool in DISPATCH_TOOLS) \
                and (isinstance(e, TooSlow) or is_active_fallback(payload)):      # (nothing is slow elsewhere)
            emit("deny", refusal(e))
        return 0
    if decision:
        emit(*decision)
    return 0


def check_cli(argv):
    mode = argv[0]
    rest = argv[1:]
    cwd = os.getcwd()
    unattended = False
    shell = "Bash"
    i = 0
    while i < len(rest):
        a = rest[i]
        if a == "--":
            i += 1
            break
        if a == "--unattended":
            unattended = True
        elif a == "--cwd" and i + 1 < len(rest):
            cwd = rest[i + 1]
            i += 1
        elif a.startswith("--cwd="):
            cwd = a[6:]
        elif a.startswith("--shell=") or a == "--shell" and i + 1 < len(rest):
            i += a == "--shell"
            shell = {"bash": "Bash", "powershell": "PowerShell", "pwsh": "PowerShell"}.get(
                (a[8:] if a != "--shell" else rest[i]).lower())
        else:
            break
        i += 1
    words = rest[i:]
    if not words or shell is None:
        sys.stderr.write("usage: cohorte-gate.cjs %s [--cwd DIR] [--unattended] [--shell bash|powershell] [--] <%s>\n"
                         % (mode, "command" if mode == "--check" else "subagent_type"))
        return 2
    subject = words[0] if len(words) == 1 else " ".join(shlex.quote(w) for w in words)
    payload = {"cwd": os.path.abspath(cwd),
               "permission_mode": "bypassPermissions" if unattended else "default"}
    if mode == "--check":
        payload["tool_name"] = shell
        payload["tool_input"] = {"command": subject}
    else:
        payload["tool_name"] = "Agent"
        payload["tool_input"] = {"subagent_type": subject}
    done = watch()
    try:
        decision = evaluate(payload)
        if not decision and mode == "--check":
            decision = approval(payload)
        done()
    except (Exception, TooSlow) as e:
        done()
        decision = ("deny", refusal(e))
    if decision and decision[0] == "allow":       # safe.py: allowed outright
        print("gate: allow")
        return 0
    if not decision:
        print("gate: allow")
        return 0
    if decision[0] == "defer":
        print("gate: defer — %s" % decision[1])
        return 3
    print("gate: %s — %s" % decision)
    return 2 if decision[0] == "deny" else 1


def approval(payload):
    """For `--check` once no gate rule denies or asks: None (allow) when the gate is inert here
    or the command is approved (approve.py), else ("defer", why) — Claude Code's own permission
    would decide, so a script running the command unprompted must treat it as an "ask"."""
    ctx = Ctx(payload["cwd"], payload["permission_mode"])
    if not ctx.active:
        return None
    cmd = payload["tool_input"]["command"]
    if payload["tool_name"] == "PowerShell":
        load_powershell()
        verdict = ctx.approvals().judge_powershell(read_powershell(cmd))
    else:
        verdict = ctx.approvals().judge(cmd)
    if verdict == "allow":
        return None
    if verdict is not None:
        level, why = verdict
        if level == "ask" and payload["permission_mode"] in UNATTENDED_MODES:
            level = "deny"
        return level, "Cohorte gate: " + why
    return ("defer", "no gate rule matches; it is not a command of the project's profile "
            "(.claude/profile.json) nor covered by a permissions.allow rule, so Claude Code's "
            "own permission would decide — a script must ask before running it")


def _utf8_streams():
    """Claude Code reads hook output as UTF-8; Windows consoles default to a code page. A byte
    that is no UTF-8 (a lone surrogate in a reason) is written escaped, never a crash."""
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8", errors="backslashreplace")
        except Exception:
            pass


def main():
    _utf8_streams()
    argv = sys.argv[1:]
    if argv and argv[0] in ("--check", "--check-dispatch"):
        return check_cli(argv)
    try:
        data = sys.stdin.buffer.read()
    except Exception as e:
        # Could not even read the call: refuse it in an active project (fail closed).
        if is_active_fallback():
            emit("deny", "Cohorte gate: the hook payload could not be read (%s) — refused for "
                 "safety (fail closed)." % type(e).__name__)
        return 0
    return hook(data.decode("utf-8", errors="replace"))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except BaseException as e:   # last resort: a crash must not read as "allow"
        if sys.argv[1:2] in (["--check"], ["--check-dispatch"]):
            os._exit(2)          # (read by its exit code: 0 would be "allow")
        try:
            emit("deny", refusal(e))
        except Exception:
            pass
        sys.exit(0)
