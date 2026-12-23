"""`Analyzer`: the verdict for one Bash command.

It walks every simple command of the parsed text and, for each, applies the hard floor and
the config rules (`RuleChecks`, rules.py), follows indirection (`Indirection`, indirect.py),
applies self-protection and Bash-side surface ownership (`SelfProtection`, protect.py), and
tracks chain state (`cd`, branch unknown after checkout, …). Findings accumulate in
`Findings` (findings.py); the strictest one wins.
"""

import os
import re
import shlex

from .runtime import expand_home, home_dir
from .shell import (
    ASSIGN_RE, assigned_word, cmd_name, command_prefix, DYN, GIT_ENV_VARS, INTERP_RE, is_flag_word, parse_command,
    ParseError, KNOWN_VARS, rebound_vars, RESERVED_HEADER, RESERVED_SKIP, SHELLS, static_env,
    static_word,
)
from .git import (
    CONFIG_READS, GIT_BUILTINS, GIT_CONFIG_ENV_RE, GIT_SPECS, normalize_ref, parse_git, PUSH_CONFIG_RE,
)
from .options import read_options
from .patterns import READ_ONLY, runner_core, runner_split, SCRIPT_EXT, wrapper_cores, WRAPPERS
from .findings import Findings, norm_lower, short
from .rules import RuleChecks
from .protect import SelfProtection, WRITERS
from .indirect import Indirection, SCRIPT_INTERPS
from .defaultbranch import created_branch, DefaultBranch
from .scriptfile import ScriptFiles
from .shipgate import ShipGate


MAX_DEPTH = 6
# ── what the later words of a command may run (follow_words) ──────────────────
# Commands whose arguments are data: nothing after them is a command to run.
ARGS_ARE_DATA = READ_ONLY | set("""git gh glab cohorte man help type hash set export declare typeset
local readonly unset read pgrep pkill killall kill whereis""".split())
# Commands that run what they are given, each followed in its own way (indirect.py).
FOLLOWED = SHELLS | SCRIPT_INTERPS | set("""eval source . xargs find watch su runuser trap alias ssh
mosh preflight.sh verify-run.sh kanban-move.sh npx bunx pnpx uvx npm pnpm yarn bun uv poetry pipenv
rye pdm hatch bundle cross-env env-cmd dotenv""".split())
# Names worth judging when they appear after a program the gate does not know (`arch git push`).
GUARDED = SHELLS | WRITERS | SCRIPT_INTERPS | set("""git gh glab cohorte eval exec command env sudo
doas xargs npx bunx pnpx uvx npm pnpm yarn bun uv""".split())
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


class State(object):
    def __init__(self, cwd, env=None, chain=None):
        self.cwd = cwd
        self.cwd_known = cwd is not None
        self.sticky = False           # branch unknown for the rest of the chain
        self.git_env = False          # GIT_DIR & co. set for the rest of the chain
        self.git_aliases = {}
        self.chain = Chain() if chain is None else chain
        self.env = static_env() if env is None else env   # variables the lexer resolves
        self.rebound = set()          # KNOWN_VARS this command may assign (never substituted)
        self.scan = False             # judging words picked after an unknown program (follow_words)
        self.cwd_written = False      # the call `cd`ed into a folder it made itself
        self.vars = {}                # NAME -> the literal values this call gave it ({(text, is
        #                               a glob)}), or None once one of them is not a literal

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
        s.git_aliases = dict(self.git_aliases)
        s.rebound = set(self.rebound)
        s.scan = self.scan
        s.cwd_written = self.cwd_written
        s.vars = {} if elsewhere else {k: (None if v is None else set(v)) for k, v in self.vars.items()}
        return s

    def assign(self, name, words, lost=False):
        """`name` is given the value of one of `words` (static words), or — `lost` — a value
        the gate cannot read. Every literal it was given in the call stays a candidate: a loop
        or a branch may run in an order the walk does not follow."""
        if name in KNOWN_VARS:
            return                    # (those are the lexer's, see rebound_vars)
        if lost or any(w is None or w.dynamic for w in words):
            self.vars[name] = None
        elif self.vars.get(name, set()) is not None:
            self.vars.setdefault(name, set()).update((w.value, bool(w.glob)) for w in words)


STATIC_VAR_ALONE_RE = re.compile(r'^"?\$\{?(HOME|CLAUDE_CONFIG_DIR)\b[^/]*"?$')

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


class Feeder(object):
    """Stands for the command in front of a pipe, for the body of a `>(…)` it writes to."""
    def __init__(self, seg):
        self.sep = "|"
        self.text = seg.text


class Analyzer(ShipGate, DefaultBranch, ScriptFiles, Indirection, SelfProtection, RuleChecks, Findings):
    def __init__(self, ctx):
        self.ctx = ctx
        self.findings = []

    def analyze_text(self, text, state, depth):
        if depth > MAX_DEPTH:
            self.opaque("commands are nested too deep", text)
            return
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

    def walk(self, segs, state, depth, text="", fed=None):
        """`fed`: the (segment, invocation) whose output the first segment reads, when the
        list is the body of a `>(…)`."""
        invs = []
        for idx, seg in enumerate(segs):
            prev = segs[idx - 1] if idx else None
            prev_inv = invs[-1] if invs else None
            if not idx and fed is not None:
                prev, prev_inv = Feeder(fed[0]), fed[1]
            if seg.subshell:
                state.sticky = True
            self.walk_substs(seg, state, depth)
            inv = self.eval_segment(seg, prev, prev_inv, state, depth)
            invs.append(inv)
            # `cmd > >(sh)`, `cmd | tee >(sh)`: the body of `>(…)` reads what this command writes
            for w in list(seg.words) + [r.target for r in seg.redirs]:
                if w.raw.startswith(">("):
                    for sub in w.substs:
                        self.walk(sub, state.copy(), depth + 1, fed=(seg, inv))
        self.multi_patterns(segs, invs, state)
        for p in self.ctx.deny_pats + self.ctx.ask_pats:
            if not p.segs and p.norm in norm_lower(text):
                (self.deny if p in self.ctx.deny_pats else self.ask)(
                    "`%s` (raw-text rule) matches this command" % p.text)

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
        words = list(seg.words)
        if seg.funcdef:
            while words and words[0].value != "{":
                words.pop(0)
        for r in seg.redirs:
            if r.op in WRITE_OPS or (r.op == ">&" and not (r.target.value.isdigit()
                                                          or r.target.value == "-")):
                self.check_path(r.target, state, "write", "a redirection")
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
                state.assign(words[1].value, words[3:], lost=not listed or seg.subshell)
            return None
        if words and words[-1].value == "}" and not words[-1].quoted:
            words.pop()
        pre = command_prefix(words)
        argv, assigns, prefixes = pre.argv, pre.assigns, pre.names
        seg_unknown = pre.relocated
        if GIT_ENV_VARS.intersection(assigns):
            state.sticky = True
            seg_unknown = True
            if not argv:
                state.git_env = True     # `GIT_DIR=…; git …`: set for what follows
        if not argv and not pre.names:
            # `F=value` alone: the variable keeps it for the commands that follow — when this
            # shell is the one that goes on (not a subshell, not one side of a pipe)
            apart = seg.subshell or seg.sep in ("|", "|&", "&") or (prev is not None and prev.sep in ("|", "|&"))
            for name in assigns:
                state.assign(name, [pre.values.get(name)], lost=apart)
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
        if pre.lookup or not argv:
            return None
        cmd = argv[0]
        if not cmd.quoted and not cmd.dynamic and cmd.value in RESERVED_HEADER:
            return None                  # `time for …`
        if STATIC_VAR_ALONE_RE.match(cmd.raw):
            # `$HOME` as the whole command name: whatever it holds is the command
            self.unwire_text(seg.text) or self.run_opaque_name(seg) or \
                self.opaque("the command name is computed at run time", seg.text)
            return None
        if cmd.glob and not cmd.dynamic:
            # `/usr/bin/gi? push …`: the shell runs whatever file the pattern matches
            self.unwire_text(seg.text) or self.run_opaque_name(seg) or \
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
                           and not seg.noscan) else None
        if cmd.dynamic:
            base = static_basename(cmd)
            if base is None:
                self.unwire_text(seg.text) or self.run_opaque_name(seg) or \
                    self.opaque("the command name is computed at run time", seg.text)
                return None
            cmd = static_word(base)
        name = cmd_name(cmd.value)
        args = argv[1:]
        if name.startswith("git-") and name[4:] in GIT_BUILTINS:
            # git's dashed form (`git-push`, `/usr/libexec/git-core/git-push`) is `git push`
            argv = [static_word("git"), static_word(name[4:])] + args
            name, args = "git", argv[1:]
        inv = Inv(name, args, seg)
        inv.prefixes = prefixes
        inv.pre = pre
        self.run_guard(inv, assigns, seg)
        self.check_interpreter_write(inv, seg)
        self.guard_unwire(inv, seg)

        if name == "git":
            g = self.expand_git(args, state, depth)
            if g is None:
                return None
            inv.git = g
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
        if inv.git and inv.git.sub == "push":
            self.eval_push(inv, state, here_unknown)
        self.match_config(inv, state, here_unknown)
        self.default_floor(inv, state, seg_unknown)
        self.ship_gate(inv, state, seg_unknown)
        self.indirection(inv, seg, prev, prev_inv, state, depth)
        if not seg.noscan:
            self.follow_words(inv, seg, state, depth, pre.uncertain)
        if path_cmd is not None:
            self.judge_script(path_cmd, state, depth, None, "`%s`" % short(path_cmd.raw, 60))
        self.protect(inv, state, seg_unknown)
        self.update_state(inv, seg, state, assigns, prev, seg_unknown)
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
            if run.kind == "command":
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
            scan = args
            there = state.copy()            # inside the container: neither this cwd nor this branch
            there.cwd_known = False
            there.sticky = True
        elif uncertain or not (name in ARGS_ARE_DATA or name in FOLLOWED or INTERP_RE.match(name)):
            scan = args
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
            found += 1
            cost += len(scan) - k
            if found > FOLLOW_MAX or cost > FOLLOW_WORDS:
                self.opaque("too many command names after `%s` to check each" % name, seg.text)
                break
            self.synthetic(scan[k:], seg, there, depth, noscan=True)

    def expand_git(self, args, state, depth):
        for _ in range(4):
            g = parse_git(args)
            if g.sub is None or g.sub in GIT_BUILTINS:
                if g.sub == "config":
                    self.git_config_alias(g, state, depth)
                return g
            # (git reads an alias name whatever its case: `-c alias.PF=… pf`)
            alias = g.c_aliases.get(g.sub.lower()) or state.git_aliases.get(g.sub.lower())
            if alias is None and state.cwd_known and not g.relocated:
                alias = self.ctx.git_alias(g.sub, state.cwd)
            if alias is None:
                return g
            if alias.startswith("!"):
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
        return parse_git(args)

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
    def update_state(self, inv, seg, state, assigns, prev=None, seg_unknown=False):
        name, args = inv.name, inv.args
        if name in ("cd", "chdir"):
            sep = seg.sep
            if sep in ("|", "|&", "&"):
                return
            if sep == "||":
                state.cwd_known = False
                return
            pos = [w for w in args if not (is_flag_word(w) and w.value in ("-L", "-P", "-e", "-@"))]
            if pos and pos[0].value == "--" and not pos[0].dynamic:
                pos = pos[1:]
            if not pos:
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
            if os.path.isdir(target):
                state.cwd = os.path.realpath(target)
                state.cwd_known = True       # (what the chain did to each checkout stays known)
            else:
                state.cwd_known = False
            return
        if name in ("pushd", "popd"):
            state.cwd_known = False
            state.sticky = True
            return
        if name in ("read", "readarray", "mapfile", "getopts", "unset", "printf"):
            for a in args:            # the names they assign: a value the gate cannot read
                if not a.dynamic and re.match(r"^[A-Za-z_][A-Za-z0-9_]*$", a.value):
                    state.assign(a.value, [], lost=True)
            return
        if name in ("export", "declare", "typeset", "readonly", "local"):
            for a in args:
                if ASSIGN_RE.match(a.raw):
                    state.assign(ASSIGN_RE.match(a.raw).group(1), [assigned_word(a)], lost=seg.subshell)
            for a in args:
                m = ASSIGN_RE.match(a.raw) or re.match(r"^([A-Za-z_][A-Za-z0-9_]*)$", a.raw)
                if m and m.group(1) in GIT_ENV_VARS:
                    state.sticky = True
                    state.git_env = True
                if m and GIT_CONFIG_ENV_RE.match(m.group(1)):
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
            pos = [w for w in g.args if not w.head.startswith("-")]
            if pos and not pos[0].dynamic and pos[0].value in ("get", "list"):
                return
            if pos and not pos[0].dynamic and pos[0].value in ("set", "unset", "rename-section",
                                                              "remove-section"):
                pos = pos[1:] + pos[:1]
            if any(not w.dynamic and w.value in CONFIG_READS for w in g.args) or \
                    (len(pos) < 2 and not any(w.head.startswith("--") for w in g.args)):
                return
            if pos and (PUSH_CONFIG_RE.match(pos[0].head) or not pos[0].head):
                chain.push_config = True
            return
        if sub == "remote":
            pos = [w for w in g.args if w.dynamic or not w.value.startswith("-")]
            if len(pos) >= 3 and not pos[0].dynamic and pos[0].value in ("add", "set-url") \
                    and not pos[1].dynamic:
                chain.remotes[pos[1].value] = pos[2]
            return
        if sub == "branch":
            o = read_options(g.args, GIT_SPECS["branch"])
            if o.has("--move", "-M"):
                state.sticky = True
                chain.moved = True
            if o.has("--set-upstream-to", "--unset-upstream"):
                chain.push_config = True
            return
        if sub == "bisect":
            state.sticky = True
            chain.moved = True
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
            # `a || git switch -c x` (the switch may not run at all).
            chain.made[key] = (made[0].value, made[1])
            chain.switched.pop(key, None)
            return
        elif key in chain.switched:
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
            if o.after is None and len(pos) >= 2 and not any(w.dynamic and w.split for w in pos[1:]):
                return False                      # `git checkout <rev> <path>…` (not `main $X`)
        if o.has("--detach"):
            return None
        if not pos:
            return False
        if pos[0].dynamic or pos[0].value in ("-", "@{-1}"):
            return "?"
        if o.has("--track") and "/" in pos[0].value:
            return pos[0].value.split("/", 1)[1]  # `--track origin/main` makes and checks out `main`
        if g.sub == "checkout" and o.after is None and self.pathish(pos[0], state):
            return False
        return pos[0].value

    def note_switch(self, inv, seg, state, prev, target, place=False):
        """HEAD of the checkout a git command works on may now be on `target` — the default
        branch floor (defaultbranch.py) needs to know. Only after `&&` is it surely there."""
        chain = state.chain
        chain.moved = True
        state.sticky = True
        if place is False:
            place = self.git_place(inv, state)
        if place is None:
            chain.lost = True
            return
        key = self.ctx.checkout_key(place)
        if seg.sep == "&&" and (prev is None or prev.sep != "||"):
            names = {target}
        else:
            before = chain.switched.get(key)
            if before is None:
                before = {chain.made[key][0]} if key in chain.made else {self.ctx.head_at(place) or None}
            names = {target} | set(before)
        if "?" in names:
            names.discard("?")
            names |= set(self.ctx.defaults())     # `git checkout -` may go back to it
        chain.switched[key] = names
        chain.made.pop(key, None)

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
