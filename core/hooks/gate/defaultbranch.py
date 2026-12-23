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
from .git import GIT_SPECS, normalize_ref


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
GH_API_GUARDED_RE = re.compile(r"/branches/[^/]+/protection|/rulesets\b|/rules/branches")
GH_API_MERGE_RE = re.compile(r"/pulls/[^/\s]+/merge\b|/merges(?![\w./-])")
GH_GRAPHQL_DENY_RE = re.compile(r"\b(updateRef|deleteRef|createRef|\w*BranchProtectionRule|"
                                r"\w*Ruleset\w*|updateRefs)\b")
GH_GRAPHQL_MERGE_RE = re.compile(r"\b(mergePullRequest|mergeBranch|enablePullRequestAutoMerge|"
                                 r"enqueuePullRequest)\b")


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

    # -- the floor ----------------------------------------------------------------
    def default_floor(self, inv, state, seg_unknown):
        if inv.name == "gh":
            self.gh_floor(inv)
            return
        if inv.name == "glab":
            o = read_options(inv.args, GLAB_SPEC)
            if subcommand_at([w.value for w in o.positionals], (("mr", "merge"), ("mr", "accept"))):
                self.ask("`glab mr merge` merges a merge request into its target branch — merging "
                         "is the developer's call; confirm")
            return
        g = inv.git
        if inv.name != "git" or g is None or g.sub is None:
            return
        sub, args = g.sub, g.args
        is_def = self.ctx.is_default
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
        if sub in ("fetch", "pull"):
            # (`-c remote.<r>.fetch=<refspec>` is a refspec of this command too)
            specs = pos[1:] + [static_word(val) for key, val in sorted(g.config.items())
                               if key.startswith("remote.") and key.endswith(".fetch")]
            if self.refspec_lands(sub, pos[:1], specs) or sub == "fetch":
                return
        if o.has(*SEQUENCER_FLAGS):
            return
        place = self.git_place(inv, state)
        here = self.default_floor_branches(inv, state, place)
        hidden = False
        if sub == "rebase":
            root = o.has("--root")
            branch = pos[0] if root and pos else (pos[1] if len(pos) >= 2 else None)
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
                if src is None or not is_def(src):
                    revs.append(w)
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
        if sub == "pull":
            for w in revs:
                if w.dynamic:
                    self.run_time("the branch `git pull` merges into the default branch (`%s`)" % w.raw)
                else:
                    self.deny(self.default_message("`git pull` would merge `%s` into the default "
                                                   "branch" % w.value))
                return
            return
        for w in revs:
            if w.dynamic:
                self.unsure("`git %s` of a revision computed at run time (`%s`) on the default "
                            "branch — write the revision itself; confirm" % (sub, w.raw))
                return
            for b in targets:
                known = self.in_default_history(w.value, b, place)
                if known is None and place is None and self.own_history(w.value):
                    continue
                if known is not True:
                    self.deny(self.default_message(
                        "`git %s %s` on the default branch `%s` would bring in commits that are "
                        "not in its history%s" % (sub, w.value, b,
                                                  "" if known is False else
                                                  " (or that git can't resolve here)")))
                    return
        if hidden:
            self.unsure("`git cherry-pick --stdin` on the default branch applies commits the gate "
                        "can't see — name them on the command line; confirm")

    def refspec_lands(self, sub, repo, specs):
        """`git fetch|pull <repo> <src>:<dst>` writes the local branch <dst>, whichever branch
        is checked out. True when a finding was made."""
        is_def = self.ctx.is_default
        same = not repo or repo[0].value == "."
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
        if re.match(r"^[\w.-]+$", v):
            # maybe a remote's name: its URLs, from `-c`, an earlier `git remote add`, the config
            for key, val in inv.git.config.items():
                if key in ("remote.%s.url" % v.lower(), "remote.%s.pushurl" % v.lower()):
                    urls.append(val)
            w = state.chain.remotes.get(v)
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
        if not (inv.push_touches or any(r.dynamic for r in refs)):
            return
        own = self.own_repository(repo, inv, state)
        v = repo.raw if repo.dynamic else (repo.value.rstrip("/") or "/")
        if own and inv.push_touches:
            self.deny(self.default_message("`git push %s` moves the local default branch" % v))
        elif own and any(r.dynamic for r in refs):
            self.run_time("the local branch `git push %s` moves" % v)
        elif inv.push_touches and not pi.force_like and (own is None or (not own and inv.git.push_config)):
            self.unsure("`git push %s` reaches the default branch of a repository the gate can't "
                        "identify (computed at run time, or set with `-c`): if it is this "
                        "project's own, the local default branch moves — name the remote; confirm"
                        % v)

    def gh_floor(self, inv):
        args = inv.args
        o = read_options(args, GH_SPEC)
        vals = [w.value for w in o.positionals]
        if subcommand_at(vals, (("pr", "merge"),)) if o.unknown else vals[:2] == ["pr", "merge"]:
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
        if vals[:1] != ["api"]:
            return
        k = next(i for i, w in enumerate(args) if w is o.positionals[0])
        api = gh_api(args[k + 1:])
        if api.reads:
            return
        text, method = api.text, api.method
        low = text.lower()
        moved = None
        for d in self.ctx.defaults():
            if re.search(r"/git/refs/heads/%s(?![\w./-])|/branches/%s/rename(?![\w./-])"
                         % (re.escape(d.lower()), re.escape(d.lower())), low):
                moved = d
        graphql = api.endpoint is not None and api.endpoint.value.strip("/") == "graphql"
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
            if GH_GRAPHQL_DENY_RE.search(body):
                self.deny("`gh api graphql` with a mutation that moves a ref or changes the "
                          "host's branch protection or rulesets — never an agent's change: the "
                          "default branch moves only through a reviewed pull request")
            elif GH_GRAPHQL_MERGE_RE.search(body):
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
