"""Config patterns and how they match a command.

A pattern is lexed like a command; it matches when its command name is equal, its positional
words come first in order, and each of its flags is present by meaning (`-rf` = `-r -f` =
`--recursive --force`). Package runners and container wrappers are looked through, and
`git push` force forms satisfy `-f`/`--force` patterns.
"""

import re

from .runtime import fold, warn
from .shell import (
    cmd_name, DYN, INTERP_RE, is_appended, is_assignment, is_flag_word, parse_command, ParseError, RESERVED_SKIP,
    static_word, strip_prefixes, Word,
)
from .options import OptSpec, read_options
from .git import analyze_push_args, parse_git

# Commands that only read (safe.py allows them outright, within its limits) — and whose
# arguments are data, never a command to run (analyze.py `ARGS_ARE_DATA`).
READ_ONLY = {"cat", "ls", "head", "tail", "wc", "grep", "egrep", "fgrep", "rg", "sort", "uniq",
             "cut", "tr", "printf", "echo", "shasum", "sha256sum", "sha1sum", "md5", "md5sum",
             "stat", "test", "[", "diff", "cmp", "jq", "pwd", "cd", "basename", "dirname",
             "realpath", "date", "printenv", "env", "true", "false", ":", "find", "git",
             # COH-51: read-only too, and what background stages were denied for
             "nl", "which", "lsof", "sed",
             # Windows' own: its grep, its lists of what listens and what runs
             "findstr", "netstat", "tasklist"}


# ── patterns ─────────────────────────────────────────────────────────────────
class PatSeg(object):
    def __init__(self, name, args, sep):
        self.name = name
        self.args = args
        self.sep = sep
        self.git = parse_git(args) if name == "git" else None
        self.core = runner_core(name, args) if name != "git" else None
        self.prefix_only = False


class Pattern(object):
    def __init__(self, text):
        self.text = text
        self.norm = " ".join(text.lower().split())
        self.segs = []
        try:
            segs = parse_command(text)
        except ParseError:
            warn("pattern `%s` can't be tokenized; it is matched as raw text" % text)
            return
        for s in segs:
            words = [w for w in s.words]
            while words and not words[0].quoted and words[0].value in RESERVED_SKIP:
                words.pop(0)
            argv = strip_prefixes(words)[0]
            if not argv:
                if not words or words[0].dynamic:
                    continue
                argv = words           # a wrapper-only pattern such as `sudo`
                ps = PatSeg(cmd_name(argv[0].value), argv[1:], s.sep)
                ps.prefix_only = True
                self.segs.append(ps)
                continue
            self.segs.append(PatSeg(cmd_name(argv[0].value), argv[1:], s.sep))

    @property
    def multi(self):
        return len(self.segs) > 1


def compile_pattern(text):
    return Pattern(text)


# ── package runners ───────────────────────────────────────────────────────────
# Options that take a value, per runner (npm's `-w api` names a workspace, pnpm's `-w` is a flag).
_NPM_OPTS = {"-p", "--package", "-c", "--call", "-w", "--workspace", "--prefix", "--node-options",
             "--cache", "--registry", "--userconfig", "--loglevel", "--script-shell"}
_PY_OPTS = {"--with", "--python", "-p", "--env", "-e", "--env-file", "--project", "--directory",
            "--group", "--extra", "--with-requirements", "--with-editable", "--index",
            "--index-url", "--extra-index-url", "--config-file", "--cache-dir", "--package",
            "--only-group", "--no-group", "--from", "-C", "-P", "--data-dir", "--pyproject"}
RUNNER_OPTS = {
    "npx": _NPM_OPTS, "npm": _NPM_OPTS, "bunx": {"-p", "--package"}, "pnpx": {"--package"},
    "pnpm": {"--filter", "-F", "-C", "--dir", "--prefix", "--package", "--loglevel", "--reporter",
             "--workspace-concurrency", "--filter-prod", "--test-pattern", "--changed-files-ignore-pattern"},
    "yarn": {"--cwd", "--cache-folder", "--modules-folder", "--mutex", "--use-yarnrc",
             "--include", "--exclude", "--from", "-j", "--jobs", "-p", "--package"},
    "bun": {"--cwd", "--filter", "-F", "--config", "-c", "--env-file", "--elide-lines"},
    "uv": _PY_OPTS, "uvx": _PY_OPTS, "poetry": _PY_OPTS, "pipenv": _PY_OPTS, "rye": _PY_OPTS,
    "pdm": _PY_OPTS, "hatch": _PY_OPTS, "bundle": {"--gemfile"},
}
# Options after which the program runs in another folder (its branch and paths are not the cwd's).
RUNNER_ELSEWHERE = {"-w", "--workspace", "--prefix", "-C", "--dir", "--cwd", "--filter", "-F",
                    "--project", "--directory", "-P", "--filter-prod"}
# Flags (no value) the runners are known to take: any other option makes the split uncertain.
RUNNER_FLAGS = {"-y", "--yes", "-n", "--no", "-q", "--quiet", "--no-install", "--ignore-existing",
                "--bun", "-s", "--silent", "--if-present", "--ignore-scripts", "-r", "--recursive",
                "-w", "--workspace-root", "--parallel", "--no-bail", "--stream", "--aggregate-output",
                "--offline", "--frozen", "--locked", "--no-sync", "--isolated", "--no-project",
                "--verbose", "-v", "--no-cache", "--active", "--all-extras", "--all-groups",
                "--no-dev", "--dev", "--exact", "--native-tls", "--managed-python",
                "--no-managed-python", "--no-interaction", "--no-plugins", "--no-ansi", "--ansi",
                "--watch", "--hot", "--smol", "-b", "--shell-mode", "--workspaces", "-ws",
                "--include-workspace-root", "--prefer-offline", "--color", "--no-color", "-A",
                "--all", "-t", "--topological", "-i", "--interlaced", "-R", "-W", "--worktree"}
# The package managers' own subcommands: after `pnpm` / `yarn` / `bun`, not a program to run.
PM_VERBS = set("""add install i remove rm uninstall un update up upgrade upgrade-interactive link ln
unlink import rebuild rb prune fetch install-test it dedupe patch patch-commit patch-remove audit
list ls ll la outdated why licenses publish pack init create config c store cache server root bin
setup env self-update test t start stop restart help version versions login logout whoami deploy
doctor approve-builds ignored-builds recursive multi m dist-tag owner ping search view info show
prefix completion team token access adduser profile pkg docs bugs repo home ci global policies
plugin set constraints explain stage unplug check autoclean generate-lock-entry tag pm build repl
npm workspaces workspace""".split())
PKG_VERSION_RE = re.compile(r"(?<=[^@/])@[^@/]*$")     # `prisma@5`, `@scope/pkg@1.2` → the package
SCRIPT_EXT = {".py": "python", ".js": "node", ".mjs": "node", ".cjs": "node", ".ts": "tsx",
              ".mts": "tsx", ".tsx": "tsx"}


class Runner(object):
    """What a package runner / launcher runs: `argv` (the program and its arguments), `kind`
    — "command" (a program: `npx prisma`, `pnpm exec`, `uv run`), "script" (a package.json
    script: `npm run build`), "verb" (the manager's own subcommand: `pnpm install`), "module"
    (`python -m`) — whether it runs in another folder, and whether an option the tables do not
    know came before it (the program's position is then a guess)."""
    __slots__ = ("argv", "kind", "relocated", "uncertain")

    def __init__(self):
        self.argv = []
        self.kind = "command"
        self.relocated = False
        self.uncertain = False


def py_args(name, args):
    """The arguments of Windows' `py` that Python itself gets: without the version (`py -3 x.py`)."""
    k = 0
    while name in ("py", "pyw") and k < len(args) and re.match(r"-(\d|V:)", args[k].value):
        k += 1
    return args[k:]


def runner_split(name, args):
    a = list(py_args(name, args))
    r = Runner()
    opts = RUNNER_OPTS.get(name, ())

    def skip(k):
        while k < len(a):
            if a[k].dynamic:
                return None
            v = a[k].value
            if v == "--":
                return k + 1
            if v.startswith("-") and len(v) > 1:
                base, eq, _ = v.partition("=")
                if base in RUNNER_ELSEWHERE and (eq or base in opts):
                    r.relocated = True
                if base in opts and not eq:
                    k += 2
                    continue
                if not eq and base not in RUNNER_FLAGS:
                    r.uncertain = True
                k += 1
                continue
            return k
        return None

    def word(k):
        return a[k].value if k is not None and k < len(a) and not a[k].dynamic else None

    package = False         # the program is named by a package spec (`prisma@5`)
    k = None
    if name in ("npx", "bunx", "pnpx", "uvx"):
        k = skip(0)
        package = True
    elif name in ("pnpm", "yarn", "npm", "bun"):
        k = skip(0)
        if name == "yarn" and word(k) == "workspace":           # yarn workspace <name> <cmd…>
            r.relocated = True
            k = skip(k + 2)
        elif name == "yarn" and word(k) == "workspaces" and word(k + 1) == "foreach":
            r.relocated = True
            k = skip(k + 2)
        v = word(k)
        if v is None:
            return None
        if v in ("exec", "dlx", "x"):
            k = skip(k + 1)
            package = True
        elif v in ("run", "run-script"):
            k = skip(k + 1)
            r.kind = "command" if name == "yarn" else "script"
        elif name == "npm":
            return None
        elif v in PM_VERBS:
            r.kind = "verb"
        elif name == "bun":
            r.kind = "script"       # `bun x.ts`, `bun dev`: a file or a script (bun is read as an interpreter)
        else:
            package = True
    elif name in ("uv", "poetry", "pipenv", "rye", "pdm", "hatch"):
        k = skip(0)
        if name == "uv" and word(k) == "tool":
            k += 1
        if word(k) != "run":
            return None
        k = skip(k + 1)
    elif name == "bundle":
        k = skip(0)
        if word(k) != "exec":
            return None
        k = skip(k + 1)
    elif name in ("cross-env", "env-cmd", "dotenv"):
        k = 0
        while k < len(a) and (is_assignment(a[k]) or a[k].value.startswith("-")):
            if a[k].value == "--":
                k += 1
                break
            k += 2 if a[k].value in ("-e", "-f", "-c") else 1
    elif INTERP_RE.match(name) and name.startswith("py"):
        r.kind = "module"
        j = 0
        while j < len(a):
            if a[j].dynamic:
                return None
            v = a[j].value
            if v == "-m" and j + 1 < len(a):
                k = j + 1
                break
            if v.startswith("-m") and len(v) > 2:               # `-mpytest`
                a = a[:j] + [static_word(v[2:])] + a[j + 1:]
                k = j
                break
            if not v.startswith("-") or v == "-" or (not v.startswith("--") and "c" in v):
                return None
            j += 2 if v in ("-W", "-X") else 1
    else:
        return None
    if k is None or k >= len(a) or a[k].dynamic:
        return None
    r.argv = a[k:]
    if package and r.kind == "command":
        bare = PKG_VERSION_RE.sub("", r.argv[0].value)
        if bare != r.argv[0].value:
            r.argv = [static_word(bare)] + r.argv[1:]
    return r


def runner_core(name, args, depth=0):
    """(name, args) of the program a package runner / launcher runs, or None."""
    if depth > 3:
        return None
    r = runner_split(name, args)
    if r is None:
        return None
    inner = cmd_name(r.argv[0].value)
    rest = r.argv[1:]
    deeper = runner_core(inner, rest, depth + 1)
    return deeper or (inner, rest)


WRAPPERS = {"docker", "podman", "nerdctl", "docker-compose", "kubectl", "oc", "lima", "colima"}


# The verbs of a container tool that run no command given on its line: what follows them names
# a container, a service, an image, a resource (`docker logs psql`, `docker compose up -d
# psql`, `kubectl logs psql-0`). Every other verb — `run`, `exec`, `create`, `debug`, one the
# table does not know — keeps its later words judged as commands.
DOCKER_NAMES = set("""logs ps images pull push stop start restart kill rm rmi inspect top stats port
tag pause unpause wait rename attach history login logout version info search events diff export
image volume network system context build buildx update commit""".split())
# …and the verbs of a group of verbs that do the same (`docker service logs psql`)
DOCKER_GROUPS = {"service": {"logs", "ls", "ps", "inspect", "rm", "scale", "rollback"},
                 "stack": {"ps", "ls", "services", "rm", "config"}}
COMPOSE_NAMES = set("""up down logs ps stop start restart kill rm pull push build config top images
port pause unpause ls events version wait watch""".split())
KUBE_NAMES = set("""logs get describe delete apply rollout port-forward top scale label annotate
config cluster-info version api-resources api-versions explain wait diff patch expose autoscale
cordon uncordon""".split())
# the options in front of the verb that take a value in the next word
WRAPPER_VALUED = {
    "docker": {"--config", "-c", "--context", "-H", "--host", "-l", "--log-level", "--tlscacert",
               "--tlscert", "--tlskey"},
    "compose": {"-f", "--file", "-p", "--project-name", "--project-directory", "--profile",
                "--env-file", "--ansi", "--parallel", "--progress"},
    "kubectl": {"-n", "--namespace", "--context", "--kubeconfig", "--cluster", "--user", "-s",
                "--server", "--as", "--token", "--request-timeout"},
}
WRAPPER_FLAGS = {"-D", "--debug", "--tls", "--tlsverify", "--dry-run", "--compatibility",
                 "--all-resources", "--insecure-skip-tls-verify"}


# The options of the verbs that do run a command, up to the container it runs in
DOCKER_RUN_SPEC = OptSpec("""a|attach= add-host= annotation= blkio-weight= cap-add= cap-drop= cgroup-parent=
cgroupns= cidfile= cpu-period= cpu-quota= c|cpu-shares= cpus= cpuset-cpus= cpuset-mems= d|detach detach-keys=
device= device-cgroup-rule= device-read-bps= device-write-bps= disable-content-trust dns= dns-option= dns-search=
domainname= entrypoint= e|env= env-file= expose= gpus= group-add= health-cmd= health-interval= health-retries=
health-start-period= health-timeout= h|hostname= init i|interactive ip= ip6= ipc= isolation= l|label=
label-file= link= log-driver= log-opt= mac-address= m|memory= memory-reservation= memory-swap= mount= name=
network= net= network-alias= no-healthcheck oom-kill-disable oom-score-adj= pid= pids-limit= platform=
privileged p|publish= P|publish-all pull= q|quiet read-only restart= rm runtime= security-opt= shm-size=
sig-proxy stop-signal= stop-timeout= storage-opt= sysctl= tmpfs= t|tty ulimit= u|user= userns= uts= v|volume=
volume-driver= volumes-from= w|workdir=""", abbrev=False)
DOCKER_EXEC_SPEC = OptSpec("d|detach detach-keys= e|env= env-file= i|interactive privileged t|tty u|user= w|workdir=",
                           abbrev=False)
COMPOSE_EXEC_SPEC = OptSpec("d|detach e|env= index= T|no-TTY no-tty privileged u|user= w|workdir= i|interactive t|tty",
                            abbrev=False)
COMPOSE_RUN_SPEC = OptSpec("""build cap-add= cap-drop= d|detach entrypoint= e|env= env-from-file= i|interactive
l|label= name= T|no-TTY no-tty no-deps p|publish= pull= q|quiet quiet-pull quiet-build remove-orphans rm
P|service-ports use-aliases u|user= v|volume= w|workdir=""", abbrev=False)


def wrapper_verb(args, valued):
    """(the verb, the words after it) of a container tool's line, its own options skipped;
    (None, []) when a word in front of the verb is one the gate cannot place (computed at run
    time, an option no table knows: the next word may be its value)."""
    k = 0
    while k < len(args):
        w = args[k]
        if w.dynamic or w.glob:
            return None, []
        v = w.value
        if not v.startswith("-"):
            return v, args[k + 1:]
        flag, eq, _ = v.partition("=")
        if flag in valued and not eq:
            k += 2
        elif (flag in valued and flag.startswith("--")) or v in WRAPPER_FLAGS:
            k += 1
        else:
            return None, []
    return None, []


def operands(args, spec):
    """(the words from the first operand on, the options in front of it) of a command whose
    options stop there; (None, None) when one of them is not in the table."""
    k = 0
    while k < len(args):
        w = args[k]
        h = w.head if w.dynamic else w.value
        if (w.dynamic and w.split and not h) or w.glob:
            return None, None
        if h == "--":
            return args[k + 1:], read_options(args[:k], spec)
        if not h.startswith("-") or h == "-":
            break
        o = read_options([w, static_word("value")], spec)
        if o.unknown or o.dynamic:
            return None, None
        k += 1 if o.positionals else 2
    return args[k:], read_options(args[:k], spec)


def wrapper_words(name, args):
    """The words of a container tool's line that may be a command it runs: none for a verb that
    only takes names; for `docker exec` and `docker run`, not the values of the options, nor the
    container's name (an image's may be the program: `docker run alpine/git push`). Every word
    when the line is not one the tables read."""
    if name not in WRAPPERS:
        return []
    tool = "docker" if name in ("docker", "podman", "nerdctl") else "compose" if name == "docker-compose" \
        else "kubectl" if name in ("kubectl", "oc") else None
    if tool is None:
        return args
    verb, rest = wrapper_verb(args, WRAPPER_VALUED[tool])
    if tool == "docker" and verb == "compose":
        tool = "compose"
        verb, rest = wrapper_verb(rest, WRAPPER_VALUED["compose"])
    elif tool == "docker" and verb == "container":
        verb, rest = wrapper_verb(rest, set())
    elif tool == "docker" and verb in DOCKER_GROUPS:
        return [] if wrapper_verb(rest, set())[0] in DOCKER_GROUPS[verb] else args
    if verb in {"docker": DOCKER_NAMES, "compose": COMPOSE_NAMES, "kubectl": KUBE_NAMES}[tool]:
        return []
    if tool == "kubectl":
        ends = [k for k, w in enumerate(rest) if not w.dynamic and w.value == "--"]
        return rest[ends[0] + 1:] if verb == "exec" and ends else args
    spec = {("docker", "exec"): DOCKER_EXEC_SPEC, ("docker", "run"): DOCKER_RUN_SPEC,
            ("docker", "create"): DOCKER_RUN_SPEC, ("compose", "exec"): COMPOSE_EXEC_SPEC,
            ("compose", "run"): COMPOSE_RUN_SPEC}.get((tool, verb))
    if spec is None:
        return args
    words, o = operands(rest, spec)
    if words is None:
        return args
    entry = o.value("--entrypoint")
    if entry is not None:
        return [entry] + words[1:]
    return words if tool == "docker" and verb != "exec" else words[1:]


def wrapper_cores(name, args):
    """Container wrappers (`docker compose exec api node ace …`, `kubectl exec pod -- psql`)
    run a command given as later words: try a pattern at every later static word — unless the
    verb only takes names (`docker logs psql`)."""
    args = wrapper_words(name, args)
    out = []
    for k, w in enumerate(args):
        if w.dynamic or w.value.startswith("-"):
            continue
        out.append((cmd_name(w.value), args[k + 1:]))
        core = runner_core(cmd_name(w.value), args[k + 1:])
        if core:
            out.append(core)
    return out[:40]


def short_flags(v):
    return ["-" + c for c in v[1:]]


def flag_names(tokens, aliases=None):
    out = set()
    for w in tokens:
        if w.dynamic:
            h = w.head
            if h.startswith("--") and "=" in h:
                out.add(h.split("=", 1)[0])
            continue
        v = w.value
        if v == "--":
            break
        if len(v) < 2 or not v.startswith("-"):
            continue
        if v.startswith("--"):
            out.add(v.split("=", 1)[0])
        else:
            out.update(short_flags(v))
    if aliases:
        out = {aliases.get(f, f) for f in out}
    return out


FLAG_ALIASES = {
    "rm": {"-R": "-r", "--recursive": "-r", "--force": "-f", "--dir": "-d"},
    "cp": {"-R": "-r", "--recursive": "-r", "--force": "-f"},
}


def is_wildcard(tokens, idx):
    """A run-time word that could be any word (or flag) — unless it is the value of the
    flag right before it (`-m "$(cat <<EOF …)"`). The words xargs appends are never that
    value: they are as many words as xargs reads (`xargs rm -f` + names is not `rm -f=<name>`)."""
    w = tokens[idx]
    if not w.dynamic:
        return False
    if is_appended(w):
        return True
    h = w.head
    if h.startswith("-") and "=" in h:
        return False
    if idx > 0:
        p = tokens[idx - 1]
        if is_flag_word(p) and "=" not in p.value:
            return False
    return True


def could_be(w, p):
    """Could run-time word `w` expand to the pattern's literal word `p`? For a word whose
    expansions are all quoted, its static parts must appear in `p`, in order (`"$m:fresh"`
    can be `migration:fresh`, `"$S/x.mjs"` can't be `ace`). An unquoted expansion is field-
    split by the shell (`$X/y` with X="-rf /tmp" is three words), so it can be anything."""
    if p.dynamic or w.split:
        return True
    rx = ".*".join(re.escape(part).replace(r"\*", ".*").replace(r"\?", ".").replace(r"\[", ".*")
                   for part in w.value.split(DYN))
    return re.match(r"(?s)\A%s\Z" % rx, p.value) is not None


def wild_flag(tokens, idx):
    """A run-time word that could expand to flags: unquoted (field splitting) or visibly
    starting with `-`, and not after `--`."""
    if not is_wildcard(tokens, idx):
        return False
    if any(not t.dynamic and t.value == "--" for t in tokens[:idx]):
        return False
    w = tokens[idx]
    if w.head.startswith("-"):
        return True
    return w.split or not w.raw.startswith('"')


def script_match(first):
    """(eq, could) for an interpreter's arguments (`node ace migration:fresh`): the pattern's
    first positional names the script, and a script is a file — `./ace`, `/abs/ace` and
    `apps/../ace` run the one the pattern names. When the pattern word has no separator it is
    compared with the last component of the command's word, letter case aside (a file system
    may ignore it); a pattern word with a separator stays compared as written."""
    name = fold(first.value)
    by_name = not first.dynamic and "/" not in first.value and "\\" not in first.value

    def base(v):
        return re.split(r"[/\\]", v)[-1]

    def eq(p, w):
        if p.value == w.value:
            return True
        return p is first and by_name and fold(base(w.value)) == name

    def could(w, p):
        if could_be(w, p):
            return True
        if p is not first or not by_name or w.split:
            return False
        last = base(w.value)                 # `"$D/ace"`: only the file's name is compared
        if last == w.value:
            return False
        # one word, its folder alone unknown: it is the script, so the rest must follow it
        if DYN not in last:
            return fold(last) == name and "one"
        lw = Word(last, last)
        return (could_be(lw, Word(name, name)) or could_be(lw, p)) and "one"

    return eq, could


def pos_match(ppos, tokens, eq, could=None):
    """Pattern positionals in order at the start of the command's positionals. A
    positional may be skipped only when it follows a flag (it may be that flag's value).
    One pass per pattern positional, from the last token back: the time is linear in the
    number of tokens whatever they are."""
    n = len(tokens)
    if not ppos:
        return "match"
    WILD, DYNAMIC, DASHES, FLAG, FLAG_EQ, PLAIN = range(6)
    kinds = []
    for j, w in enumerate(tokens):
        if is_wildcard(tokens, j):
            kinds.append(WILD)
        elif w.dynamic:
            kinds.append(DYNAMIC)
        elif w.value == "--":
            kinds.append(DASHES)
        elif is_flag_word(w):
            kinds.append(FLAG_EQ if "=" in w.value else FLAG)
        else:
            kinds.append(PLAIN)
    # nxt[j]: the result of matching the positionals after `pi` from token j on
    nxt = ["match"] * (n + 1)
    for pi in range(len(ppos) - 1, -1, -1):
        p = ppos[pi]
        # row[j][state]: the result from token j on, state = prev_flag + 2 * end_opts
        row = [None] * (n + 1)
        row[n] = (None, None, None, None)
        for j in range(n - 1, -1, -1):
            k = kinds[j]
            w = tokens[j]
            after = row[j + 1]
            if k == WILD:
                c = (could or could_be)(w, p)
                if c == "one" and nxt[j + 1] is None:
                    c = False                # the script's name fits, what follows it does not
                if c:
                    row[j] = ("possible",) * 4
                else:
                    # it can only be a positional other than `p`
                    row[j] = (None, after[0], None, after[2])
                continue
            if k == DYNAMIC:
                row[j] = (after[0], after[0], after[2], after[2])
                continue
            here = nxt[j + 1] if eq(p, w) else None
            if here == "match":
                plain = ("match",) * 4
            else:
                skip = ["match" if r == "match" else here or r for r in (after[0], after[2])]
                plain = (here, skip[0], here, skip[1])
            if k == PLAIN:
                row[j] = plain
            elif k == DASHES:
                row[j] = (after[2], after[3], plain[2], plain[3])
            else:
                f = after[0] if k == FLAG_EQ else after[1]
                row[j] = (f, f, plain[2], plain[3])
        nxt = [r[0] for r in row]
    return nxt[0]


def match_args(pargs, cargs, git=False, aliases=None, eq=None, script=False):
    """`script`: the command is an interpreter, its first positional a script file."""
    ppos = [w for w in pargs if not is_flag_word(w)]
    pflags = [w for w in pargs if is_flag_word(w)]
    could = None
    if script and ppos and eq is None:
        eq, could = script_match(ppos[0])
    eq = eq or (lambda p, w: p.value == w.value)
    res = pos_match(ppos, cargs, eq, could)
    if res is None:
        return None
    cflags = flag_names(cargs, aliases)
    wild = any(wild_flag(cargs, k) for k in range(len(cargs)))
    for pf in pflags:
        need = flag_names([pf], aliases)
        for f in need:
            ok = f in cflags
            if not ok and git and f.startswith("--"):
                ok = any(c.startswith("--") and len(c) >= 4 and f.startswith(c) for c in cflags)
            if not ok:
                if wild:
                    res = "possible"
                else:
                    return None
    return res


def push_eq(p, w):
    v = w.value
    if p.value == v:
        return True
    v = v.lstrip("+")
    if p.value == v:
        return True
    if ":" in v and p.value == v.split(":", 1)[1]:
        return True
    return False


def match_push(pat_args, cargs, pi):
    pflags = [w for w in pat_args if is_flag_word(w)]
    ppos = [w for w in pat_args if not is_flag_word(w)]
    res = pos_match(ppos, pi.positionals, push_eq)
    if res is None:
        return None
    pp = analyze_push_args(pflags)
    needs = []
    if pp.force:
        needs.append(pi.force_like)
    if pp.delete:
        needs.append(pi.delete_like)
    if pp.mirror:
        needs.append(pi.mirror)
    if pp.all:
        needs.append(pi.all or pi.mirror)
    if pp.tags:
        needs.append(pi.tags)
    semantic = {"-f", "-d", "--force", "--force-with-lease", "--force-if-includes", "--delete",
                "--mirror", "--all", "--branches", "--tags"}
    for f in pp.flags:
        if f in semantic:
            continue
        ok = f in pi.flags or (f.startswith("--") and any(
            c.startswith("--") and len(c) >= 4 and f.startswith(c) for c in pi.flags))
        needs.append(ok)
    if not all(needs):
        return "possible" if pi.wild else None
    if pi.wild and res == "match":
        return "match"
    return res
