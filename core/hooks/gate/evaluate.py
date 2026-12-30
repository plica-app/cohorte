"""The decision for one PreToolUse payload.

`evaluate` routes Bash, Monitor and PowerShell to `Analyzer`, Task/Agent to `Dispatch`, Write/Edit/MultiEdit/
NotebookEdit to surface ownership and self-protection, and turns "ask" into "deny" in
permission modes where nobody can answer.
"""

import json
import os
import re
import time

from .runtime import expand_home, GIT_SAID
from .shell import parse_command, ParseError
from .ownership import Ownership
from .approve import ps_allows, ps_granted, ps_spellings, rule_matches
from .context import config_dirs, Ctx
from .findings import short
from .analyze import Analyzer, State
from .safe import SafeCommands
from .preflight import Dispatch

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
