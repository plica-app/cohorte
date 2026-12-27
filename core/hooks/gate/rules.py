"""`RuleChecks`: the hard floor on `git push` and the project's config rules.

`eval_push` resolves where a push lands (refspecs, `HEAD`, the upstream/push target of a bare
push, `--all`/`--mirror`, `push.default matching`) and denies a force push or remote deletion
that reaches the default branch. `match_config` and `multi_patterns` match the deny / ask /
ask_on_default_branch patterns against one command or a run of commands; `branch_gated` says
whether the branch is the default one or can't be known.
"""

import re

from .runtime import run_git
from .git import analyze_push_args, BRANCH_SUBST_RE, GIT_CONFIG_ENV_RE, normalize_ref
from .patterns import FLAG_ALIASES, match_args, match_push
from .shell import INTERP_RE, is_appended, SCRIPT_INTERPS, static_word
from .findings import short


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
