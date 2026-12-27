"""`Analyzer`: the verdict for one Bash command (and, read as one, for a PowerShell one: pscalls.py).

It walks every simple command of the parsed text and, for each, applies the hard floor and
the config rules (`RuleChecks`, rules.py), follows indirection (`Indirection`, indirect.py),
applies self-protection and Bash-side surface ownership (`SelfProtection`, protect.py), and
tracks chain state (`cd`, branch unknown after checkout, …). Findings accumulate in
`Findings` (findings.py); the strictest one wins.
"""

import os
import re
import shlex

from .runtime import as_disk, expand_home, home_dir
from .shell import (
    ASSIGN_RE, assigned_word, cmd_name, command_math, command_prefix, DYN, ENV_NAME_RE, GIT_ENV_VARS, INTERP_RE,
    is_assignment, is_flag_word, MATH_NAME_RE, math_sets, math_text, MATH_VALUE_RE, parse_command, ParseError, KNOWN_VARS,
    rebound_vars, RESERVED_HEADER, RESERVED_SKIP, seg_math, SHELLS, static_env, SCRIPT_INTERPS, static_basename, static_word,
    VAR_NAME_RE, wildcard_word, zsh_ansi,
)
from .git import (
    config_write, GIT_BUILTINS, GIT_CONFIG_ENV_RE, GIT_SPECS, normalize_ref, parse_git, PUSH_CONFIG_RE, PUSH_DEFAULT_PLAIN,
)
from .options import OptSpec, read_options, tail_word
from .patterns import (
    READ_ONLY, runner_core, runner_split, SCRIPT_EXT, wrapper_cores, wrapper_words, WRAPPERS,
)
from .findings import Findings, norm_lower, short
from .rules import RuleChecks
from .protect import SelfProtection, WRITERS
from .indirect import Indirection, static_output
from .defaultbranch import created_branch, DefaultBranch, SEQUENCER_FLAGS
from .feeds import Feeds
from .startup import StartupFiles
from .preload import Preloads
from .scriptfile import ScriptFiles
from .shipgate import ShipGate
from .pscalls import PowerShellCalls
from .executors import Executors
from .hostapi import HostApi
from .landings import Landings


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
