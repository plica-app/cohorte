"""The preflight phase gate for Task/Agent dispatches.

A dispatch of a listed subagent needs a fresh `.claude/preflight.ok` stamp whose content
digest (`tree_digest`, the same git tree id scripts/preflight.cjs computes) equals the
dispatch checkout's.
"""

import os
import re
import shutil
import subprocess
import tempfile
import time

from .runtime import git_env, remaining, run_git, TimedOut
from .config import git_top_and_common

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
