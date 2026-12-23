"""`Ctx`: everything one evaluation knows about the project.

Merged gate-config.json rules (compiled to patterns), errors and warnings, whether the
project is active (pointer or config), the self-protected paths, and cached git state
(branch, default branches, aliases).
"""

import fnmatch
import json
import os
import re

from .runtime import expand_home, home_dir, run_git, warn
from .config import ConfigError, resolve_roots, validate_config
from .patterns import compile_pattern
from .approve import Approvals

# ── context ──────────────────────────────────────────────────────────────────
# Text that spells the machine-wide install (`~/.claude/cohorte/lib/project.js`, `…/.claude/
# commands/cohorte-ship.md`) — in inline code, or anywhere in a path computed at run time.
CORE_TEXT_RE = re.compile(r"\.claude[/\\](cohorte(-ui)?([/\\]|$)|(commands|agents|workflows)[/\\]cohorte-)")
# The static tail of a run-time path right after its variable part (`$CFG/cohorte/lib/x.js`,
# `$D/workflows/cohorte-review.js`): the variable may be the config folder.
CORE_TAIL_RE = re.compile(r"^[/\\](cohorte(-ui)?([/\\]|$)|(commands|agents|workflows)[/\\]cohorte-)")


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
        self._build_protected()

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

    def in_core(self, p):
        """Is `p` (absolute) inside the machine-wide install — through a symlink too?"""
        for cand in {os.path.normcase(os.path.normpath(p)), os.path.normcase(os.path.realpath(p))}:
            for d in self.core_dirs:
                if cand == d or cand.startswith(d + os.sep):
                    return True
            for g in self.core_globs:
                if fnmatch.fnmatchcase(cand, g):
                    return True
        return False

    def core_below(self, p):
        """Does the directory `p` (absolute) hold part of the machine-wide install?"""
        for cand in {os.path.normcase(os.path.normpath(p)), os.path.normcase(os.path.realpath(p))}:
            pre = cand.rstrip(os.sep) + os.sep
            if any(d.startswith(pre) for d in self.core_dirs) or \
                    any(os.path.dirname(g).startswith(pre) or os.path.dirname(g) == cand
                        for g in self.core_globs):
                return True
        return False

    def mentions_core(self, text):
        """Does a piece of inline code name the machine-wide install?"""
        if CORE_TEXT_RE.search(text):
            return True
        t = os.path.normcase(text)     # Windows: case-insensitive, either slash
        return any(d in t for d in self.core_dirs) or \
            any(os.path.dirname(g) + os.sep + "cohorte-" in t for g in self.core_globs)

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
        b = branch.casefold()
        return any(fnmatch.fnmatchcase(d.casefold(), b) if any(c in b for c in "*?[")
                   else d.casefold() == b for d in self.defaults())

    def git_alias(self, sub, cwd):
        key = (sub, cwd)
        if key not in self._aliases:
            r = run_git(["config", "--get", "alias." + sub], cwd)
            self._aliases[key] = r[1].strip() if r and r[0] == 0 and r[1].strip() else None
        return self._aliases[key]
