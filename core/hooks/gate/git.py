"""git command-line semantics: global options, builtin subcommands, and `git push`.

`parse_git` skips git's global options (`-c`, `-C`, `--git-dir`, …) to find the subcommand;
`analyze_push_args` works out what a push does — force forms (`-f`, `--force-with-lease`,
`+refspec`, combined short flags, abbreviations), deletions, `--all`/`--mirror` — and which
remote branches it updates. `GIT_SPECS` holds the option table of each subcommand the default
branch floor reads (options.py); `normalize_ref` gives the branch a ref spelling names.
"""

import re

from .runtime import fold
from .shell import static_word
from .options import OptSpec

# ── git ──────────────────────────────────────────────────────────────────────
GIT_GLOBAL_WITH_ARG = {"-c", "-C", "--git-dir", "--work-tree", "--namespace", "--super-prefix",
                       "--config-env", "--list-cmds", "--attr-source"}
GIT_BUILTINS = set("""add am annotate apply archive bisect blame branch bugreport bundle
cat-file check-attr check-ignore check-mailmap check-ref-format checkout checkout-index cherry
cherry-pick citool clean clone column commit commit-graph commit-tree config count-objects
credential describe diagnose diff diff-files diff-index diff-tree difftool fast-export
fast-import fetch fetch-pack filter-branch fmt-merge-msg for-each-ref for-each-repo
format-patch fsck gc get-tar-commit-id grep gui hash-object help hook index-pack init
instaweb interpret-trailers log ls-files ls-remote ls-tree mailinfo mailsplit maintenance
merge merge-base merge-file merge-index merge-tree mergetool mktag mktree multi-pack-index mv
name-rev notes pack-objects pack-refs patch-id prune prune-packed pull push range-diff
read-tree rebase reflog remote repack replace replay request-pull rerere reset restore
rev-list rev-parse revert rm scalar send-email send-pack shortlog show show-branch show-index
show-ref sparse-checkout stage stash status stripspace submodule switch symbolic-ref tag
unpack-file unpack-objects update-index update-ref update-server-info var verify-commit
verify-pack verify-tag version whatchanged worktree write-tree lfs""".split())

PUSH_LONG = ["all", "branches", "mirror", "delete", "tags", "dry-run", "porcelain", "force",
             "force-with-lease", "no-force-with-lease", "force-if-includes",
             "no-force-if-includes", "recurse-submodules", "no-recurse-submodules", "thin",
             "no-thin", "quiet", "verbose", "progress", "no-progress", "prune", "no-prune",
             "verify", "no-verify", "follow-tags", "no-follow-tags", "signed", "no-signed",
             "atomic", "no-atomic", "push-option", "repo", "set-upstream", "receive-pack",
             "exec", "ipv4", "ipv6"]
PUSH_LONG_WITH_ARG = {"push-option", "repo", "receive-pack", "exec", "recurse-submodules"}
FORCE_LONG = {"force", "force-with-lease", "force-if-includes"}
# The options of the subcommands whose arguments the default-branch floor reads, as `git <sub>
# -h` lists them (git 2.54): which take a value decides which word is the revision or branch.
GIT_SPECS = {sub: OptSpec(text) for sub, text in {
    "merge": "n stat summary compact-summary log? squash commit e|edit cleanup= ff ff-only "
             "rerere-autoupdate verify-signatures s|strategy= X|strategy-option= m|message= "
             "F|file= into-name= v|verbose q|quiet abort quit continue "
             "allow-unrelated-histories progress S?|gpg-sign? autostash overwrite-ignore signoff "
             "no-verify verify",
    "rebase": "onto= keep-base no-verify verify q|quiet v|verbose n|no-stat stat trailer= "
              "signoff committer-date-is-author-date reset-author-date C= ignore-whitespace "
              "whitespace= f|force-rebase no-ff ff continue skip abort quit edit-todo "
              "show-current-patch apply m|merge i|interactive rerere-autoupdate empty= "
              "autosquash update-refs S?|gpg-sign? autostash x|exec= r|rebase-merges? fork-point "
              "s|strategy= X|strategy-option= root reschedule-failed-exec reapply-cherry-picks",
    "cherry-pick": "quit continue abort skip cleanup= n|no-commit commit e|edit s|signoff "
                   "m|mainline= rerere-autoupdate strategy= X|strategy-option= S?|gpg-sign? x ff "
                   "allow-empty allow-empty-message keep-redundant-commits empty= stdin",
    "reset": "q|quiet no-refresh refresh mixed soft hard merge keep recurse-submodules? p|patch "
             "auto-advance U|unified= inter-hunk-context= N|intent-to-add pathspec-from-file= "
             "pathspec-file-nul",
    "pull": "v|verbose q|quiet progress recurse-submodules? r|rebase? n stat compact-summary "
            "log? signoff? squash commit edit cleanup= ff ff-only verify verify-signatures "
            "autostash s|strategy= X|strategy-option= S?|gpg-sign? allow-unrelated-histories all "
            "a|append upload-pack= f|force t|tags p|prune j|jobs? dry-run k|keep depth= "
            "shallow-since= shallow-exclude= deepen= unshallow update-shallow refmap= "
            "o|server-option= 4|ipv4 6|ipv6 negotiation-tip= show-forced-updates set-upstream",
    "fetch": "v|verbose q|quiet all set-upstream a|append atomic upload-pack= f|force "
             "m|multiple t|tags n j|jobs= prefetch p|prune P|prune-tags recurse-submodules? "
             "dry-run porcelain write-fetch-head k|keep u|update-head-ok progress depth= "
             "shallow-since= shallow-exclude= deepen= unshallow refetch update-shallow refmap= "
             "o|server-option= 4|ipv4 6|ipv6 negotiation-tip= negotiate-only filter= "
             "auto-maintenance auto-gc show-forced-updates write-commit-graph stdin "
             "recurse-submodules-default= submodule-prefix=",
    "branch": "v|verbose q|quiet t|track? u|set-upstream-to= unset-upstream color? r|remotes "
              "contains= no-contains= abbrev? a|all d|delete D m|move M omit-empty c|copy C "
              "l|list show-current create-reflog edit-description f|force merged= no-merged= "
              "column? sort= points-at= i|ignore-case recurse-submodules format=",
    "checkout": "b= B= l guess overlay auto-advance q|quiet recurse-submodules? progress "
                "m|merge conflict= d|detach t|track? f|force orphan= overwrite-ignore "
                "ignore-other-worktrees 2|ours 3|theirs p|patch U|unified= inter-hunk-context= "
                "ignore-skip-worktree-bits pathspec-from-file= pathspec-file-nul",
    "switch": "c|create= C|force-create= guess discard-changes q|quiet recurse-submodules? "
              "progress m|merge conflict= d|detach t|track? f|force orphan= overwrite-ignore "
              "ignore-other-worktrees",
    "update-ref": "m= d no-deref deref z stdin create-reflog 0|batch-updates",
    "symbolic-ref": "q|quiet d|delete short recurse m=",
    "worktree add": "b= B= f|force d|detach checkout lock reason= orphan guess-remote track "
                    "q|quiet relative-paths",
}.items()}
# `-c <key>=…` (or GIT_CONFIG_*) on one of these decides where a push lands
# (the keys that do — `branch.autosetuprebase`, `push.autoSetupRemote`, `remote.origin.fetch`
# do not; `push.default` is read for what it says, see eval_push)
PUSH_CONFIG_RE = re.compile(r"^(push\.default$|remote\.pushdefault$|remote\..*\.(push|url|pushurl|mirror)$|"
                            r"branch\..*\.(merge|remote|pushremote)$|url\.|include(if)?\.)", re.I)
# a config the gate cannot read decides what an unknown `git <word>` is (an alias)
HIDDEN_CONFIG_RE = re.compile(r"^include(if)?\.", re.I)
PUSH_DEFAULT_PLAIN = ("current", "simple", "nothing")
# the environment's way to give git a config (not GIT_CONFIG_NOSYSTEM, which gives none)
GIT_CONFIG_ENV_RE = re.compile(r"^GIT_CONFIG(_(COUNT|KEY_\d+|VALUE_\d+|PARAMETERS|GLOBAL|SYSTEM))?$")
# `git config` forms that only read
CONFIG_READS = {"--get", "--get-all", "--get-regexp", "--get-urlmatch", "--get-color",
                "--get-colorbool", "-l", "--list", "--show-origin", "--show-scope", "--name-only"}
BRANCH_SUBST_RE = re.compile(
    r'^"?\$\(\s*git\s+(branch\s+--show-current|rev-parse\s+--abbrev-ref\s+HEAD|'
    r'symbolic-ref\s+(-q\s+)?--short\s+(-q\s+)?HEAD|branch\s+--show)\s*\)"?$')


class GitInv(object):
    def __init__(self):
        self.sub = None
        self.sub_index = None
        self.args = []
        self.relocated = False     # -C / --git-dir / --work-tree
        self.places = []           # [(option, Word)] for each of them, in order
        self.dynamic_global = False
        self.c_aliases = {}        # `-c alias.<name>=…`, by lower-case name
        self.config = {}           # every `-c <key>=<value>`, by lower-case key
        self.push_config = False   # `-c`/`--config-env` on push.*, remote.*, branch.*, url.*
        self.hidden_config = False  # a config from a file or a variable the gate does not read


def parse_git(args):
    g = GitInv()
    i = 0
    while i < len(args):
        w = args[i]
        if w.dynamic:
            g.dynamic_global = True
            return g
        v = w.value
        if v == "-C":
            g.relocated = True
            if i + 1 < len(args):
                g.places.append(("-C", args[i + 1]))
            i += 2
            continue
        if v == "-c":
            if i + 1 < len(args) and not args[i + 1].dynamic:
                kv = args[i + 1].value
                k, _, val = kv.partition("=")
                k = k.lower()               # section and variable names ignore case
                if k.startswith("alias."):
                    g.c_aliases[k[6:]] = val
                g.config[k] = val
                if PUSH_CONFIG_RE.match(k) and not (k == "push.default"
                                                    and val.strip().lower() in PUSH_DEFAULT_PLAIN):
                    g.push_config = True
                if HIDDEN_CONFIG_RE.match(k):
                    g.hidden_config = True
            elif i + 1 < len(args) and PUSH_CONFIG_RE.match(args[i + 1].head):
                g.push_config = True
            elif i + 1 < len(args) and not args[i + 1].head:
                g.push_config = True        # `-c "$X"`: any key
                g.hidden_config = True
            i += 2
            continue
        if v == "--config-env" or v.startswith("--config-env="):
            kv = v.split("=", 1)[1] if "=" in v else (args[i + 1].head if i + 1 < len(args) else "")
            if PUSH_CONFIG_RE.match(kv) or not kv:
                g.push_config = True
            if kv.lower().startswith("alias.") or HIDDEN_CONFIG_RE.match(kv) or not kv:
                g.hidden_config = True
            i += 1 if "=" in v else 2
            continue
        if v in ("--git-dir", "--work-tree"):
            g.relocated = True
            if i + 1 < len(args):
                g.places.append((v, args[i + 1]))
            i += 2
            continue
        if v.startswith("--git-dir=") or v.startswith("--work-tree="):
            g.relocated = True
            opt, _, val = v.partition("=")
            g.places.append((opt, static_word(val)))
            i += 1
            continue
        if v in GIT_GLOBAL_WITH_ARG:
            i += 2
            continue
        if v.startswith("-"):
            i += 1
            continue
        g.sub = v
        g.sub_index = i
        g.args = args[i + 1:]
        break
    return g


def resolve_long(name, table):
    if name in table:
        return [name]
    return [o for o in table if o.startswith(name)] if name else []


class PushInfo(object):
    def __init__(self):
        self.force = False        # a force flag (-f, --force*, abbreviations)
        self.delete = False       # --delete / -d
        self.mirror = False
        self.all = False
        self.tags = False
        self.plus_ref = False     # +refspec
        self.colon_delete = False  # :dst refspec
        self.wild = False         # an argument computed at run time
        self.flags = set()
        self.positionals = []
        self.repo = None

    @property
    def force_like(self):
        return (self.force or self.delete or self.mirror or self.plus_ref or self.colon_delete)

    @property
    def delete_like(self):
        return self.delete or self.colon_delete or self.mirror


def analyze_push_args(args):
    pi = PushInfo()
    i = 0
    end_opts = False
    prev_takes_value = False
    while i < len(args):
        w = args[i]
        v = w.value
        if w.dynamic:
            h = w.head
            if not end_opts and h.startswith("--") and "=" in h:
                name = h[2:].split("=", 1)[0]
                c = resolve_long(name, PUSH_LONG)
                if FORCE_LONG.intersection(c):
                    pi.force = True
            elif BRANCH_SUBST_RE.match(w.raw) or (w.raw.startswith('"') and not h.startswith("-")
                                                   and not h.startswith("+") and not w.split):
                # "$(git branch --show-current)" (resolved later) or a quoted "$BRANCH": one
                # word, so not a flag — but its destination is unknown.
                pi.positionals.append(w)
            elif not prev_takes_value:
                pi.wild = True
                pi.positionals.append(w)
            prev_takes_value = False
            i += 1
            continue
        prev_takes_value = False
        if not end_opts and v == "--":
            end_opts = True
            i += 1
            continue
        if not end_opts and v.startswith("--") and len(v) > 2:
            name, eq, _ = v[2:].partition("=")
            cands = resolve_long(name, PUSH_LONG)
            if FORCE_LONG.intersection(cands):
                pi.force = True
            if "delete" in cands:
                pi.delete = True
            if "mirror" in cands:
                pi.mirror = True
            if "all" in cands or "branches" in cands:
                pi.all = True
            if "tags" in cands:
                pi.tags = True
            pi.flags.add("--" + (cands[0] if len(cands) == 1 else name))
            if len(cands) == 1 and cands[0] in PUSH_LONG_WITH_ARG and not eq:
                if cands[0] == "repo" and i + 1 < len(args):
                    pi.repo = args[i + 1]
                prev_takes_value = True
                i += 1
                if i < len(args) and not args[i].dynamic:
                    i += 1
                    prev_takes_value = False
                continue
            i += 1
            continue
        if not end_opts and v.startswith("-") and len(v) > 1:
            rest = v[1:]
            for k, ch in enumerate(rest):
                pi.flags.add("-" + ch)
                if ch == "f":
                    pi.force = True
                elif ch == "d":
                    pi.delete = True
                elif ch == "o":
                    if k == len(rest) - 1:
                        prev_takes_value = True
                        if i + 1 < len(args) and not args[i + 1].dynamic:
                            i += 1
                            prev_takes_value = False
                    break
            i += 1
            continue
        pi.positionals.append(w)
        i += 1
    refs = pi.positionals if pi.repo is not None else pi.positionals[1:]
    for r in refs:
        if not r.dynamic:
            rv = r.value
            if rv.startswith("+"):
                pi.plus_ref = True
                rv = rv[1:]
            if rv.startswith(":") and len(rv) > 1:
                pi.colon_delete = True
            elif rv == ":":
                pi.all = True              # the matching refspec: every branch both sides have
    return pi


def normalize_ref(name, dwim=False):
    """The branch a ref spelling names (`main`, `refs/heads/main`; a pattern such as
    `refs/heads/*` or `refs/*` gives the pattern its branches match), None for another ref.
    `dwim`: where git looks the name up among existing refs (a push destination, a revision),
    `heads/main` is refs/heads/main too."""
    low = fold(name)                       # (`Refs/Heads/main` is the same ref file on a volume
    #                                        that ignores case)
    if low.startswith("refs/heads/"):
        return name[len("refs/heads/"):]
    if dwim and low.startswith("heads/"):
        return name[len("heads/"):]
    if low.startswith("ref"):
        head = low.split("*", 1)[0]
        if "*" in low and "refs/heads/".startswith(head):
            return "*"                     # `refs/*`, `refs/h*`, `ref*`: branches included
        if low.startswith("refs/"):
            return None
    return name


def tracking_ref(name):
    """The branch name of a remote-tracking ref (`refs/remotes/origin/main` gives `main`,
    `refs/remotes/origin/HEAD` gives `HEAD`), None for another ref."""
    m = re.match(r"^refs/remotes/[^/]+/(.+)$", name, re.I)
    return m.group(1) if m else None


def config_write(g):
    """(key, value word or None) when a `git config …` writes a key, else None."""
    pos = [w for w in g.args if not w.head.startswith("-")]
    if pos and not pos[0].dynamic and pos[0].value in ("get", "list", "edit"):
        return None
    if pos and not pos[0].dynamic and pos[0].value in ("set", "unset", "rename-section", "remove-section"):
        pos = pos[1:]
    elif len(pos) < 2 and not any(w.head.startswith("--") for w in g.args):
        return None
    if any(not w.dynamic and w.value in CONFIG_READS for w in g.args) or not pos:
        return None
    return pos[0], (pos[1] if len(pos) > 1 else None)
