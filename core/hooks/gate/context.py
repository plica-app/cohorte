"""`Ctx`: everything one evaluation knows about the project.

Merged gate-config.json rules (compiled to patterns), errors and warnings, whether the
project is active (pointer or config), the self-protected paths, and cached git state
(branch, default branches, aliases).
"""

import fnmatch
import json
import os
import re

from .runtime import expand_home, fold, home_dir, run_git, warn
from .config import ConfigError, resolve_roots, validate_config
from .patterns import compile_pattern
from .approve import Approvals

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
