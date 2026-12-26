"""`DefaultBranch`: the default branch moves only through a reviewed pull request.

A built-in floor, like the force-push one: no gate-config.json rule is needed. Denied in any
Cohorte project, for the default branch(es) of the profile (gate-config.json `default_branch`,
else `origin/HEAD`, `main`, `master`):

- local ref moves: `git branch -f|-m|-M|-C|-d|-D` or a creation naming it (a start point is not
  a move: `git branch feat2 main`), `git update-ref` / `git symbolic-ref` of
  `refs/heads/<default>` (or of `HEAD` while on it), `git checkout -b|-B` / `git switch -c|-C` /
  `git worktree add -b|-B` of it, a `git push` to this project's own repository (`.`, a path or
  `file://` URL of any of its worktrees, a remote whose URL is one) and a `git fetch` / `git pull`
  with a refspec landing on it;
- bringing other work into it while it is checked out (on disk, or after a `git checkout <default>`
  / `git switch <default>` earlier in the call, wherever it ran: `sh -c`, after a `cd`): `git
  merge`, `git rebase`, `git cherry-pick`, `git reset <rev>` of a commit that is not already in its
  history (an ancestor of the local default branch or of a remote's copy of it), and `git pull` of
  another branch;
- `gh pr merge --admin` (it skips the host's branch protection) and `gh api` calls that change
  branch protection or rulesets, or move the default branch's ref.

`gh pr merge` without `--admin`, a `gh api` merge and `glab mr merge|accept` get "ask": merging
is the human's call, and the host's own protection still applies. `git commit` on the default
branch is not this floor's business (a new project's first commit is one): `ask_on_default_branch`
decides.

Where a git command works is resolved (`git_place`): `git -C dir`, `--git-dir`, `env -C dir`
and a literal `GIT_DIR=` are followed, and the branch is read there. Options are read from each
subcommand's table (options.py), so an attached value, a cluster or an abbreviation is the option
it is for git. What the gate cannot determine is "unsure", never silently let through: a branch
it cannot know (a `cd` it cannot follow, a git relocated at run time) for a command that would
bring commits into it — unless the revision is the default branch's own history whatever is
checked out (`origin/main`, `HEAD~1`) — and a branch name, refspec destination or revision
computed at run time.
"""

import os
import re

from .runtime import expand_home
from .shell import DYN, static_word
from .options import go_bool, OptSpec, read_options
from .git import config_write, GIT_SPECS, normalize_ref, tracking_ref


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
