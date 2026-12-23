"""`DefaultBranch`: the default branch moves only through a reviewed pull request.

A built-in floor, like the force-push one: no gate-config.json rule is needed. Denied in any
Cohorte project, for the default branch(es) of the profile (gate-config.json `default_branch`,
else `origin/HEAD`, `main`, `master`):

- local ref moves: `git branch -f|-m|-M|-c|-C|-d|-D` or a creation naming it, `git update-ref`
  of `refs/heads/<default>` (or of `HEAD` while on it), `git checkout -b|-B` / `git switch -c|-C`
  of it, `git push .` / `git fetch` with a refspec landing on it;
- bringing other work into it while it is checked out (on disk, or after a `git checkout <default>`
  / `git switch <default>` earlier in the chain): `git merge`, `git rebase`, `git cherry-pick`,
  `git reset <rev>` of a commit that is not already in its history (an ancestor of the local
  default branch or of a remote's copy of it), and `git pull` of another branch;
- `gh pr merge --admin` (it skips the host's branch protection) and `gh api` calls that change
  branch protection or rulesets, or move the default branch's ref — read the way gh reads its
  options (`-iX DELETE`, `-fname=x`, `--method=PUT`: options.py).

`gh pr merge` without `--admin`, a `gh api` merge and `glab mr merge|accept` get "ask": merging is the
human's call, and the host's own protection still applies. `git commit` on the default branch is
not this floor's business (a new project's first commit is one): `ask_on_default_branch` decides.
"""

import os
import re

from .runtime import run_git
from .shell import DYN, is_flag_word, static_word
from .options import go_bool, OptSpec, read_options
from .git import normalize_ref
from .patterns import flag_names

# ── the default branch ───────────────────────────────────────────────────────
SWITCH_CREATE = {"switch": ({"-c", "-C", "--create", "--force-create", "--orphan"}, "cC", "dfmqt"),
                 "checkout": ({"-b", "-B", "--orphan"}, "bB", "dfmqtl")}


def created_branch(g):
    """(name, may_track) for a `git switch -c|-C|--orphan <name>` / `git checkout -b|-B|--orphan
    <name>` whose name is static, else None. may_track: a start point or --track was given, so
    the new branch may have an upstream (and a bare push may go there)."""
    spec = SWITCH_CREATE.get(g.sub)
    if spec is None:
        return None
    longs, creators, plain = spec
    a = g.args
    for k, w in enumerate(a):
        if w.dynamic:
            return None
        v = w.value
        if v == "--":
            return None
        name = rest = None
        if v in longs or (len(v) > 2 and v[0] == "-" and v[1] != "-" and v[-1] in creators
                          and all(ch in plain for ch in v[1:-1])):
            if k + 1 >= len(a) or a[k + 1].dynamic or a[k + 1].value.startswith("-"):
                return None
            name, rest = a[k + 1].value, a[k + 2:]
        else:
            for o in longs:
                if o.startswith("--") and v.startswith(o + "="):
                    name, rest = v.split("=", 1)[1], a[k + 1:]
        if name is not None:
            if not name:
                return None
            track = any(not x.dynamic and (x.value in ("-t", "--track")
                                           or x.value.startswith("--track="))
                        for x in a[:k] + rest)
            starts = [x for x in rest if x.dynamic or not x.value.startswith("-")]
            return name, bool(track or starts)
    return None


BRANCH_LIST_FLAGS = {"-l", "--list", "-a", "--all", "-r", "--remotes", "-v", "-vv", "--verbose",
                     "--contains", "--no-contains", "--merged", "--no-merged", "--points-at",
                     "--show-current", "--format", "--sort", "--column", "--no-column",
                     "-u", "--set-upstream-to", "--unset-upstream", "--edit-description"}
BRANCH_WITH_ARG = {"-u", "--set-upstream-to", "--contains", "--no-contains", "--merged",
                   "--no-merged", "--points-at", "--format", "--sort"}
BRANCH_MOVE_FLAGS = {"-f", "--force", "-m", "-M", "--move", "-c", "-C", "--copy", "-d", "-D",
                     "--delete"}
SEQUENCER_FLAGS = {"--abort", "--continue", "--quit", "--skip", "--edit-todo",
                   "--show-current-patch"}
MERGE_WITH_ARG = {"-m", "-F", "--file", "-s", "--strategy", "-X", "--strategy-option",
                  "--into-name", "--cleanup", "-S", "--gpg-sign"}
REBASE_WITH_ARG = {"-s", "--strategy", "-X", "--strategy-option", "-x", "--exec", "--onto",
                   "-C", "--empty", "--rebase-merges", "-S", "--gpg-sign", "--whitespace"}
CHERRY_WITH_ARG = {"-m", "--mainline", "-s", "--strategy", "-X", "--strategy-option", "-S",
                   "--gpg-sign", "--cleanup"}
PULL_WITH_ARG = {"-s", "--strategy", "-X", "--strategy-option", "--depth", "--deepen",
                 "--shallow-since", "--shallow-exclude", "-j", "--jobs", "--upload-pack",
                 "--negotiation-tip", "--recurse-submodules", "-o", "--server-option"}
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



def positional_words(args, with_arg):
    """The non-flag words of `args`, skipping the value of each option in `with_arg`."""
    out = []
    k = 0
    end = False
    while k < len(args):
        w = args[k]
        v = w.value
        if not end and not w.dynamic and v == "--":
            end = True
        elif not end and is_flag_word(w):
            if v in with_arg:
                k += 1
        else:
            out.append(w)
        k += 1
    return out


class DefaultBranch(object):
    # -- which branch a git command works on ---------------------------------------
    def default_floor_branches(self, inv, state, seg_unknown):
        """The branch(es) a git command of this chain may be working on, or None when the gate
        can't tell (a relocated git, an unresolvable cd, a detached HEAD after `checkout -`)."""
        if seg_unknown or not state.cwd_known:
            return None
        if inv.git is not None and inv.git.relocated:
            return None
        if state.switched is not None and state.switched[0] == state.cwd:
            return state.switched[1]
        if state.branch is not None and state.branch[0] == state.cwd:
            return {state.branch[1]}
        b = self.ctx.current_branch(state.cwd)
        return {b} if b else None

    def default_message(self, what):
        defaults = "/".join("`%s`" % d for d in self.ctx.defaults()[:2])
        return ("%s — the default branch %s moves only through a reviewed pull request (built-in "
                "floor). Work on a feature branch and open a PR; a person who means it runs this "
                "at their own terminal. The host's branch protection is the real boundary"
                % (what, defaults))

    def resolve_commit(self, rev, cwd):
        r = run_git(["rev-parse", "--verify", "-q", "--end-of-options", rev + "^{commit}"], cwd)
        return r[1].strip() if r and r[0] == 0 and r[1].strip() else None

    def in_default_history(self, rev, branch, cwd):
        """True when `rev` is already in `branch`'s history (an ancestor of the local branch or of
        a remote's copy of it): moving the branch there brings in no unreviewed work. False when
        it is not, None when git can't tell (unknown revision, budget spent)."""
        sha = self.resolve_commit(rev, cwd)
        if sha is None:
            return None
        bases = ["refs/heads/" + branch]
        r = run_git(["for-each-ref", "--format=%(refname)", "refs/remotes/*/" + branch], cwd)
        if r and r[0] == 0:
            bases += [ln.strip() for ln in r[1].splitlines() if ln.strip()]
        for base in bases:
            rr = run_git(["merge-base", "--is-ancestor", sha, base], cwd)
            if rr is None:
                return None
            if rr[0] == 0:
                return True
        return False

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
        if sub == "branch":
            fl = flag_names(args)
            pos = positional_words(args, BRANCH_WITH_ARG)
            moves = bool(fl & BRANCH_MOVE_FLAGS)
            if not moves and (fl & BRANCH_LIST_FLAGS or not pos):
                return
            for w in pos:
                if w.dynamic:
                    self.ask("`git %s` names a branch computed at run time (`%s`), which may be the "
                             "default branch — confirm" % (sub, w.raw))
                    return
                n = normalize_ref(w.value)
                if n and is_def(n):
                    self.deny(self.default_message("`git branch` would create, reset, rename, copy "
                                                   "or delete `%s`" % w.value))
                    return
            if fl & {"-m", "-M", "--move", "-c", "-C", "--copy"} and len(pos) == 1:
                # `git branch -M main` renames the current branch: from the default branch?
                here = self.default_floor_branches(inv, state, seg_unknown)
                if here and any(is_def(b) for b in here if b):
                    self.deny(self.default_message("`git branch` would rename or copy the default "
                                                   "branch"))
            return
        if sub == "update-ref":
            if any(not w.dynamic and w.value == "--stdin" for w in args):
                self.ask("`git update-ref --stdin` updates refs the gate can't see, maybe the "
                         "default branch — confirm")
                return
            pos = positional_words(args, {"-m"})
            if not pos:
                return
            w = pos[0]
            if w.dynamic:
                self.ask("`git update-ref` of a ref computed at run time (`%s`), which may be the "
                         "default branch — confirm" % w.raw)
                return
            v = w.value
            if v == "HEAD" and "--no-deref" not in flag_names(args):
                here = self.default_floor_branches(inv, state, seg_unknown)
                if here is None or any(is_def(b) for b in here if b):
                    self.deny(self.default_message("`git update-ref HEAD` would move the branch "
                                                   "checked out, the default branch"))
                return
            n = v[len("refs/heads/"):] if v.startswith("refs/heads/") else (
                v if not v.startswith("refs/") else None)
            if n and is_def(n):
                self.deny(self.default_message("`git update-ref` would move `%s`" % v))
            return
        if sub in ("checkout", "switch"):
            made = created_branch(g)
            if made and is_def(made[0]):
                self.deny(self.default_message("`git %s` would (re)create the default branch `%s`"
                                               % (sub, made[0])))
            return
        if sub == "push":
            self.local_push_floor(inv, state)
            return
        if sub == "fetch":
            pos = positional_words(args, {"--depth", "--deepen", "--shallow-since", "-j", "--jobs",
                                          "--upload-pack", "-o", "--server-option", "--refmap",
                                          "--negotiation-tip", "--recurse-submodules-default"})
            for w in pos[1:]:
                if w.dynamic:
                    continue
                v = w.value.lstrip("+")
                if ":" not in v:
                    continue
                src, dst = v.split(":", 1)
                n = normalize_ref(dst)
                srcn = normalize_ref(src)
                if n and is_def(n) and not (srcn == n and pos[0].value != "."):
                    self.deny(self.default_message("`git fetch` would write `%s` into the local "
                                                   "default branch `%s`" % (src, n)))
                    return
            return
        if sub not in ("merge", "rebase", "cherry-pick", "reset", "pull"):
            return
        fl = flag_names(args)
        if fl & SEQUENCER_FLAGS:
            return
        here = self.default_floor_branches(inv, state, seg_unknown)
        if sub == "rebase":
            pos = positional_words(args, REBASE_WITH_ARG)
            if len(pos) >= 2 and not pos[1].dynamic:
                here = {pos[1].value}           # `git rebase <upstream> <branch>` checks <branch> out
            onto = [args[k + 1] for k, w in enumerate(args[:-1])
                    if not w.dynamic and w.value == "--onto"]
            onto += [static_word(w.value.split("=", 1)[1]) for w in args
                     if not w.dynamic and w.value.startswith("--onto=")]
            revs = onto + pos[:1]
        elif sub == "merge":
            revs = positional_words(args, MERGE_WITH_ARG)
        elif sub == "cherry-pick":
            revs = positional_words(args, CHERRY_WITH_ARG)
        elif sub == "reset":
            pos = positional_words(args, set())
            if any(not w.dynamic and w.value == "--" for w in args):
                return                          # `git reset [<rev>] -- <paths>`: the index only
            revs = pos[:1]
            if revs and not revs[0].dynamic and self.pathish(revs[0], state):
                return
        else:                                   # pull
            pos = positional_words(args, PULL_WITH_ARG)
            if not here or not any(b and is_def(b) for b in here):
                return
            for w in pos[1:]:
                if w.dynamic:
                    self.ask("`git pull` of a branch computed at run time (`%s`) into the default "
                             "branch — confirm" % w.raw)
                    return
                src = normalize_ref(w.value.lstrip("+").split(":", 1)[0])
                if src is None or not is_def(src):
                    self.deny(self.default_message("`git pull` would merge `%s` into the default "
                                                   "branch" % w.value))
                    return
            return
        if not here:
            return
        targets = [b for b in here if b and is_def(b)]
        if not targets:
            return
        for w in revs:
            if w.dynamic:
                self.ask("`git %s` of a revision computed at run time (`%s`) on the default branch "
                         "— confirm" % (sub, w.raw))
                return
            for b in targets:
                known = self.in_default_history(w.value, b, state.cwd)
                if known is not True:
                    self.deny(self.default_message(
                        "`git %s %s` on the default branch `%s` would bring in commits that are "
                        "not in its history%s" % (sub, w.value, b,
                                                  "" if known is False else
                                                  " (or that git can't resolve here)")))
                    return

    def local_push_floor(self, inv, state):
        """`git push . feat:main` (or to the checkout's own path) moves a local branch."""
        pi = inv.push
        if pi is None or not inv.push_touches:
            return
        repo = pi.repo if pi.repo is not None else (pi.positionals[0] if pi.positionals else None)
        if repo is None or repo.dynamic:
            return
        v = repo.value.rstrip("/") or "/"
        local = v in (".", "./", ".git", "./.git")
        if not local and state.cwd_known and (v.startswith("/") or v.startswith(".")):
            p = os.path.realpath(os.path.join(state.cwd, v))
            top = self.ctx.top0
            local = bool(top) and p in (top, os.path.join(top, ".git"))
        if local:
            self.deny(self.default_message("`git push %s` moves the local default branch" % v))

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
