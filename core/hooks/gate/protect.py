"""`SelfProtection`: Bash writes to the files the gate depends on, and Bash-side ownership.

`protect` finds what a command writes, moves, deletes or chmods (cp/mv/rm, tee, truncate,
sed -i, dd of=, curl -o, find -delete, git rm/mv, git checkout/restore of paths, git reset
--hard, …); `check_path` denies a write or delete
of a protected file, asks when the target can't be resolved but may name one (`suspicious`),
and, when profile.json ownership applies, denies a write outside the agent's surfaces.
"""

import fnmatch
import glob
import os
import re

from .runtime import expand_home, home_dir, run_git, warn
from .shell import cmd_name, DYN, INTERP_RE, is_flag_word, SCRIPT_INTERPS, static_word
from .config import git_top_and_common
from .patterns import flag_names
from .options import OptSpec, read_options
from .context import CORE_TAIL_RE, CORE_TEXT_RE, fold, split_glob
from .findings import short


# The commands `protect` reads a write, move, delete or chmod from (keep in step with it).
WRITERS = set("""rm unlink shred rmdir srm trash trash-put mv cp install ln rsync scp ditto touch
mkdir mkfifo mknod tar bsdtar gtar unzip 7z cpio tee truncate sed gsed perl ruby dd curl wget chmod
chown chgrp chflags chattr setfacl find sort""".split())

# What each of them takes, read by the one option parser (options.py): clusters (`-sSLo f`),
# attached values (`-of`, `--output=f`) and shortened long options (`--outp f`) are options, not
# file names. Only what decides a role or takes a value is listed — an option a table does not
# know never takes the next word, so that word is checked as a file.
WRITER_SPECS = {wname: OptSpec(wopts) for wname, wopts in {
    "cp": "t|target-directory= S|suffix= r R a|archive recursive l|link s|symbolic-link "
          "T|no-target-directory backup? sparse= reflink? preserve? no-preserve= Z context? "
          "v f i n p u x d H L P b c X",
    "mv": "t|target-directory= S|suffix= T|no-target-directory backup? Z context? f i n u v b h",
    "install": "t|target-directory= m|mode= o|owner= g|group= S|suffix= B= f= d|directory "
               "T|no-target-directory backup? Z context? strip-program= v p c b C D s U M",
    "ln": "t|target-directory= S|suffix= T|no-target-directory s|symbolic backup? f i n v r L P b h F",
    "rsync": "e|rsh= r|recursive a|archive f|filter= B|block-size= T|temp-dir= M|remote-option= "
             "exclude= include= link-dest= compare-dest= copy-dest= exclude-from= include-from= "
             "files-from= log-file= backup-dir= suffix= chmod= chown= max-size= min-size= bwlimit= "
             "port= timeout= rsync-path= out-format= password-file= partial-dir= info= debug= "
             "address= sockopts= iconv= compress-level= skip-compress= max-delete= modify-window= "
             "usermap= groupmap= write-batch= only-write-batch= read-batch= protocol= "
             "checksum-choice= checksum-seed= contimeout= stop-after= stop-at= max-alloc=",
    "scp": "c= D= F= i= J= l= o= P= S= X= r",
    "ditto": "arch= bom= rsrc",
    "touch": "r|reference= t= d|date= A= time= c|no-create a m h|no-dereference",
    "mkdir": "m|mode= Z context? p|parents v|verbose",
    "mkfifo": "m|mode= Z context?",
    "mknod": "m|mode= Z context?",
    "truncate": "s|size= r|reference= c|no-create o|io-blocks",
    "tee": "a|append i|ignore-interrupts p output-error?",
    "sed": "n|quiet silent E|regexp-extended r s|separate u|unbuffered z|null-data posix "
           "sandbox debug a l|line-length= e|expression= f|file= i?|in-place? I?",
    "sort": "o|output= k|key= t|field-separator= S|buffer-size= T|temporary-directory= "
            "compress-program= files0-from= batch-size= parallel= sort= random-source= "
            "b d f g i M h n R r V c C m s u z",
    # (the options that write a file, then the other short ones that take a value)
    "curl": "o|output= D|dump-header= c|cookie-jar= trace= trace-ascii= stderr= etag-save= hsts= "
            "alt-svc= libcurl= output-dir= O|remote-name remote-name-all J|remote-header-name "
            "A= b= C= d= e= E= F= H= K= m= P= Q= r= t= T= u= U= w= x= X= y= Y= z= "
            "s|silent S|show-error L|location f|fail i|include I|head k|insecure v|verbose "
            "g|globoff a|append B G|get j l M n N p q R Z|parallel 0 1 2 3 4 6",
    "wget": "O|output-document= o|output-file= a|append-output= P|directory-prefix= "
            "save-cookies= warc-file= e= t= T= w= Q= U= l= A= R= D= I= X= B= i= "
            "q|quiet v|verbose d|debug c|continue N|timestamping S|server-response r|recursive "
            "k|convert-links p|page-requisites m|mirror b|background F x E H L K n 4 6",
    "tar": "c|create x|extract|get r|append u|update t|list A|catenate|concatenate d|diff|compare "
           "delete f|file= C|directory|cd= b|blocking-factor= T|files-from= X|exclude-from= "
           "I|use-compress-program= H|format= K|starting-file= L|tape-length= N|newer= V|label= "
           "g|listed-incremental= F|info-script= exclude= strip-components= transform= s= "
           "to-command= owner= group= mode= mtime= one-top-level? wildcards anchored "
           "z j J v p k m o O P S W U a n h w M l B G R Z y",
}.items()}
NO_OPTIONS = OptSpec("")
WRITER_SPECS["gsed"] = WRITER_SPECS["sed"]
WRITER_SPECS["bsdtar"] = WRITER_SPECS["gtar"] = WRITER_SPECS["tar"]
# Options of curl and wget whose value is a file they write.
OUTPUT_LETTERS = {"curl": "oDc", "wget": "Ooa", "sort": "o"}
OUTPUT_OPTS = {"curl": ("--output", "--dump-header", "--cookie-jar", "--trace", "--trace-ascii",
                        "--stderr", "--etag-save", "--hsts", "--alt-svc", "--libcurl"),
               "wget": ("--output-document", "--output-file", "--append-output", "--save-cookies",
                        "--warc-file")}
# A symbolic mode that starts with a dash (`chmod -r f`, `chmod -rwx f`) is the mode, not options.
DASH_MODE_RE = re.compile(r"^-[rwxXst]+(,[ugoa]*[-+=][rwxXstugo]*)*$")
# find: the options in front of its start paths, the tests on a name, what ends a plain AND chain.
FIND_GLOBAL = {"-H", "-L", "-P", "-E", "-X", "-d", "-s", "-x"}
FIND_NAME_TESTS = {"-name": (False, False), "-iname": (False, True), "-path": (True, False),
                   "-wholename": (True, False), "-ipath": (True, True), "-iwholename": (True, True)}
FIND_NOT_AND = {"(", ")", "!", "-not", "-o", "-or", ",", "-prune", "-quit"}
FIND_RUNS = ("-exec", "-execdir", "-ok", "-okdir")
GIT_RM_SPEC = OptSpec("r f|force n|dry-run q|quiet k cached ignore-unmatch sparse v|verbose "
                      "pathspec-from-file= pathspec-file-nul")

VAR_RE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)")

PROTECTED_HINT_RE = re.compile(r"(^|/)\.claude(/|$)|gate-config\.json|preflight\.ok|ship\.ok|"
                               r"settings(\.local)?\.json|cohorte-gate\.py|pipeline\.json|"
                               r"cohorte-ui|CLAUDE_CONFIG_DIR")

# -- inside a cohorte run (COHORTE_RUN_ID in the hook's environment: the hook is a child of the run) --------------
# The `cohorte` verbs an agent of a run may call: reads only. Everything else moves the company flow.
READ_VERBS = {"doctor", "specs", "metrics", "version", "--version", "-v", "help", "--help", "-h",
              "sync"}  # sync re-wires the project's own files, never the flow's state
PTY_TOOLS = {"script", "expect", "unbuffer", "socat", "empty", "ttyrec", "tmux", "screen", "faketty", "pty"}
# The builtins that set, export or drop a variable of the shell that goes on
ENV_BUILTINS = {"unset", "export", "declare", "typeset", "readonly", "local"}
PTY_CODE_RE = re.compile(r"\bpty\b|node-pty|openpty|forkpty|posix_openpt")
RUNNERS = {"npx", "bunx", "pnpx"}
DLX = {"pnpm", "yarn", "bun"}
BASH_WRITE_MSG = ("write files with Write/Edit (the gate checks ownership on them), not Bash. Bash is for the "
                  "project's commands (test, lint, typecheck, build, generate, install, migrations, git read-only)")
INTERP_WRITE_RE = re.compile(r"\bopen\s*\([^)]*,\s*(?:mode\s*=\s*)?[rbt]?['\"][rbt+]*[wax]|\.write_(?:text|bytes)\s*\(|"
                             r"\b(?:writeFileSync|appendFileSync|writeFile|appendFile|mkdirSync|rmSync|unlinkSync|"
                             r"renameSync|copyFileSync|createWriteStream)\s*\(|\bshutil\.(?:copy\w*|move|rmtree)\s*\(|"
                             r"\bos\.(?:remove|unlink|rename|replace|makedirs|mkdir|rmdir)\s*\(|\bBun\.write\s*\(|"
                             r"\bDeno\.write\w*\s*\(|\bFile\.(?:write|open\s*\([^)]*['\"][wa])|"
                             r"\bfs(?:\.promises|/promises)?\.(?:rm|cp|rename|unlink|mkdir|truncate|symlink)\w*\s*\(|"
                             r"\.(?:unlink|touch|rmdir|write_text|write_bytes|rename|replace)\s*\(|\bos\.truncate\s*\(|"
                             r"\bFileUtils\.\w+|\bfile_put_contents\s*\(|\bfopen\s*\([^)]*,\s*['\"][waxc]|"
                             r"\bopen\s*\(?[^;,]*,\s*['\"]\+?>")
PROTECTED_BASENAMES = {"gate-config.json", "preflight.ok", "ship.ok", "settings.json", "settings.local.json", "profile.json",
                      "cohorte-gate.py", "pipeline.json", ".claude", "hooks", "~", "",
                      ".", ".."}


def cohorte_cli_args(inv, strict=False):
    """The arguments after the `cohorte` CLI when this invocation runs it — by name (`cohorte`, `/usr/local/bin/
    cohorte`), through a package runner (`npx -y @plica/cohorte@1`, `npx cohorte@4`, `pnpm dlx cohorte`, `npm exec cohorte --`, `bunx`) or
    as `node …/bin/cli.js` — else None. `strict`: a `node …/bin/cli.js` counts only when its path says cohorte
    (`node_modules/cohorte/bin/cli.js`) or its package.json is cohorte's: other projects have a bin/cli.js too."""
    name = inv.name
    vals = [w.value for w in inv.args]
    if name == "cohorte":
        return vals
    if name in ("node", "nodejs", "bun"):
        script = [w for w in inv.args if not is_flag_word(w)]
        if not script:
            return None
        v = script[0].value.replace("\\", "/")
        k = vals.index(script[0].value) if script[0].value in vals else 0
        if os.path.basename(v) == "cohorte":
            return vals[k + 1:]
        if v.endswith("bin/cli.js") or v.endswith("bin/flow.js"):
            if not strict or "cohorte" in v.lower() or _package_is_cohorte(v):
                return vals[k + 1:]
        return None
    if name in RUNNERS or (name in DLX and vals[:1] in (["dlx"], ["exec"], ["x"])) or \
            (name == "npm" and vals[:1] in (["exec"], ["x"])):
        for k, v in enumerate(vals):
            if re.match(r"^(@plica/)?cohorte(@\S*)?$", v):
                rest = vals[k + 1:]
                return rest[1:] if rest[:1] == ["--"] else rest
    return None


def _package_is_cohorte(script):
    """Is `<dir>/../package.json` (for `<dir>/bin/cli.js`) the cohorte package?"""
    try:
        pj = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(expand_home(script)))), "package.json")
        with open(pj, "r", encoding="utf-8") as fh:
            head = re.sub(r'"name"\s*:\s*"', '"name": "', fh.read(4096))
            return '"name": "@plica/cohorte"' in head or '"name": "cohorte"' in head
    except Exception:
        return False


def suspicious(tail, raw):
    """For a path the gate can't resolve: could it name a protected file? Its static tail
    decides — `…/.claude/pipeline-metrics.jsonl` can't, `$DIR/.claude/settings.json` can, and
    neither can `$DIR/cohorte/lib/project.js` be told from the machine-wide core."""
    if tail and (CORE_TAIL_RE.search(tail) or CORE_TEXT_RE.search(tail)):
        return True
    base = os.path.basename(tail.rstrip("/")) if tail else ""
    if tail and "/" in tail and base not in PROTECTED_BASENAMES and not tail.endswith("/"):
        return False
    return bool(PROTECTED_HINT_RE.search(raw))


class SelfProtection(object):
    def path_key(self, w, state):
        v = expand_home(w.value)
        if not os.path.isabs(v) and state.cwd_known:
            v = os.path.join(state.cwd, v)
        return os.path.normpath(v)

    def written_key(self, w, state):
        """How a file the call wrote is remembered: by identity (context.py), so `./y.sh`,
        `y.sh` and `Y.SH` on a volume that ignores case are one file."""
        p = self.path_key(w, state)
        return self.ctx.ident(p) if os.path.isabs(p) else ("", p)

    def remember_written(self, w, state):
        """The call writes (copies, downloads, extracts into) `w`: running it later in the
        same call runs content the gate has not read."""
        if w.dynamic:
            known = self.known_words(w, state)
            if known is None:
                return
            for k in known:
                state.written.add(self.written_key(k, state))
            return
        state.written.add(self.written_key(w, state))

    def was_written(self, w, state):
        """Did the call write the file `w` (a static word), or a folder that holds it?"""
        if not state.written:
            return False
        p = self.path_key(w, state)
        if not os.path.isabs(p):
            return state.cwd_written or ("", p) in state.written
        return any(k in state.written for k in self.ctx.chain(p))

    def known_texts(self, w, state):
        """What a run-time word may expand to, when every variable in it is one the gate can
        resolve: $CLAUDE_PROJECT_DIR, $HOME, $PWD, and a NAME the call itself gave literal
        values (`F=.claude/x; … "$F"`, `for f in a b; do … "$f"`). A list of (text, is a
        glob) — empty when anything else is left."""
        if w.substs or re.search(r"[<>=]\(", w.raw):
            return []                 # `<(cmd)`: a pipe the shell makes, not a path it names
        t = w.raw
        if len(t) >= 2 and t[0] == t[-1] == '"':
            t = t[1:-1]
        fixed = {}
        for var, val in (("CLAUDE_PROJECT_DIR", os.environ.get("CLAUDE_PROJECT_DIR")),
                         ("CLAUDE_CONFIG_DIR", os.environ.get("CLAUDE_CONFIG_DIR")),
                         ("HOME", home_dir()),
                         ("PWD", state.cwd if state.cwd_known else None)):
            if val and var not in state.rebound:
                # Forward slashes: a Windows value (C:\\Users\\…) would otherwise read as
                # shell escapes below and every expanded path would look suspect.
                fixed[var] = val.replace("\\", "/")
        outs = [("", w.glob)]
        at = 0
        for m in VAR_RE.finditer(t):
            name = m.group(1) or m.group(2)
            if name in fixed:
                alts = [(fixed[name], False)]
            else:
                vals = state.vars.get(name)
                if not vals:
                    return []
                # unquoted, a value is split into words and expanded as a pattern
                if w.split and any(re.search(r"\s", v) for v, _ in vals):
                    return []
                alts = [(v, g or (w.split and any(c in v for c in "*?["))) for v, g in sorted(vals)]
            lit = t[at:m.start()]
            outs = [(o + lit + v, og or g) for o, og in outs for v, g in alts]
            if len(outs) > 64:
                return []
            at = m.end()
        outs = [(o + t[at:], g) for o, g in outs]
        if any("$" in o or "`" in o or "'" in o or '"' in o or "\\" in o for o, _ in outs):
            return []
        return outs

    def known_text(self, w, state):
        """The one text a run-time word expands to (see known_texts), else None."""
        outs = self.known_texts(w, state)
        return outs[0][0] if len(outs) == 1 else None

    def known_words(self, w, state):
        """The static words a run-time word may be, or None when the gate cannot tell."""
        outs = self.known_texts(w, state)
        if not outs:
            return None
        words = []
        for t, g in outs:
            nw = static_word(t)
            nw.glob = bool(g)
            words.append(nw)
        return words

    def classify_path(self, w, state, mode, relocated=False):
        ctx = self.ctx
        if w.dynamic:
            known = self.known_words(w, state)
            if known is None:
                return "suspect" if suspicious(w.value.split(DYN)[-1], w.raw) else None
            if len(known) > 1:
                kinds = [self.classify_path(k, state, mode, relocated) for k in known]
                return next((k for k in ("core", "protected", "suspect") if k in kinds), None)
            w = known[0]
        v = expand_home(w.value)
        if not v:
            return None
        if not os.path.isabs(v):
            if relocated or not state.cwd_known:
                return "suspect" if suspicious(v, v) else None
            v = os.path.join(state.cwd, v)
        deleting = mode in ("delete", "recursive", "chmod")
        targets = [v]
        if w.glob:
            pat = os.path.normpath(v)
            folder = split_glob(pat)[0]
            if ctx.in_core(pat) or ctx.in_core(folder):
                return "core"
            # name by name: `rm *.json` at the root cannot reach `.claude/settings.json`
            if deleting and ctx.core_below(folder) and \
                    ctx.glob_reaches(pat, ctx.core_dirs + [os.path.dirname(g) for g in ctx.core_globs],
                                     above=True):
                # `rm -rf ~/.claude/*`: the glob may reach the install
                return "core" if mode == "delete" else "suspect"
            if ctx.glob_reaches(pat, ctx.delete_protected if deleting else ctx.protected):
                return "protected"
            if deleting and ctx.glob_reaches(pat, ctx.delete_protected, above=True):
                return "protected" if mode == "delete" else "suspect"
            try:
                targets = glob.glob(v)[:500]
            except Exception:
                targets = []
        for t in targets:
            for cand in {os.path.normpath(os.path.abspath(t)), os.path.realpath(t)}:
                if ctx.in_core(cand):
                    return "core"
                if ctx.is_protected(cand, deleting):
                    return "protected"
                if deleting:
                    if ctx.core_below(cand):
                        return "core" if mode == "delete" else "suspect"
                    if ctx.protected_below(cand):
                        return "protected" if mode == "delete" else "suspect"
        return None

    def check_owner(self, w, state, mode, via, relocated=False, existing=False):
        """Surface ownership for a Bash write — best effort: a target the gate can't resolve
        statically (a run-time word, a relative path after an unresolvable `cd`) is let
        through, never asked about (an ask is a deny in unattended runs)."""
        try:
            t = self.known_text(w, state) if w.dynamic else w.value
            if not t:
                return
            v = expand_home(t)
            if not os.path.isabs(v):
                if relocated or not state.cwd_known:
                    return
                v = os.path.join(state.cwd, v)
            if existing and not os.path.exists(v):
                return
            why = self.ctx.owner.judge(v)
            inside = self.ctx.owner.base_of(os.path.realpath(os.path.normpath(v))) is not None
        except Exception as e:
            warn("surface ownership could not judge `%s`: %s: %s" % (w.raw, type(e).__name__, e))
            return
        verb = {"write": "write", "delete": "delete or move", "recursive": "write into",
                "chmod": "change the permissions of"}.get(mode, "write")
        if why:
            self.deny("%s would %s `%s`: %s" % (via, verb, w.raw, why))
        elif inside:
            # COH-34: a surface agent writes files with Write/Edit only — a shell write in the
            # checkout prompts the developer and skips the ownership check edit tools get.
            self.deny("%s would %s `%s` from Bash — %s" % (via, verb, w.raw, BASH_WRITE_MSG))

    def check_interpreter_write(self, inv, seg):
        """COH-34: a surface agent's inline script (`python3 - <<EOF`, `python -c`, `node -e`, …)
        that writes files — best effort, on the script text only (a script file is the project's)."""
        if self.ctx.owner is None or not (INTERP_RE.match(inv.name) or inv.name in SCRIPT_INTERPS):
            return
        code = [w.value for w in inv.args if not w.dynamic or w.value] + [h.body for h in seg.heredocs]
        if any(INTERP_WRITE_RE.search(c or "") for c in code):
            self.deny("`%s` runs an inline script that writes files — %s" % (inv.name, BASH_WRITE_MSG))

    def check_path(self, w, state, mode, via, relocated=False, existing=False, owner=True):
        """`owner=False`: `w` is only a guess at a file name (the text after an option letter,
        a download's name) — judged against the protected files, not against ownership."""
        if w.dynamic:
            known = self.known_words(w, state)
            if known is not None and len(known) > 1:
                for k in known:       # `for f in a b; do rm "$f"`: each one
                    self.check_path(k, state, mode, via, relocated, existing, owner)
                return
        if self.ctx.owner is not None and not state.scan and owner:
            # (not for words follow_words picked after an unknown program — `pip install a b`
            # is no `install`: ownership is best effort and must not refuse on a guess)
            self.check_owner(w, state, mode, via, relocated, existing)
        kind = self.classify_path(w, state, mode, relocated)
        if kind is None:
            return
        verb = {"write": "overwrite", "delete": "delete or move", "recursive": "overwrite",
                "chmod": "change the permissions of"}[mode]
        if kind == "core":
            self.deny_core(via, verb, w.raw)
        elif kind == "protected" and mode in ("write", "delete"):
            self.deny("%s would %s `%s`, which the Cohorte gate depends on (self-protection). "
                      "Edit gate rules through PIPELINE.md and /cohorte-update, or ask "
                      "the human" % (via, verb, w.raw))
        else:
            self.ask("%s may %s a file the Cohorte gate depends on (`%s`) — confirm"
                     % (via, verb, w.raw))

    def deny_core(self, via, verb, raw):
        self.deny("%s would %s `%s`, inside the machine-wide cohorte install (the core every "
                  "project runs, the flow's state, the global cohorte-* commands, agents and "
                  "workflows) — agents never write there (self-protection). `cohorte update`, "
                  "run by the human, is how it changes" % (via, verb, raw))

    def protect(self, inv, state, relocated):
        name, args = inv.name, inv.args
        spec = WRITER_SPECS.get(name, NO_OPTIONS)

        def positionals(tokens):
            return read_options(tokens, spec).positionals

        def copy_like(srcs, dst, label, o, mv=False):
            for s in srcs:
                if mv:
                    self.check_path(s, state, "delete", "`%s`" % label, relocated)
            self.check_path(dst, state, "write", "`%s`" % label, relocated)
            dk = self.path_key(dst, state) if not dst.dynamic else None
            into = dk and state.cwd_known and (os.path.isdir(dk) or dst.value.endswith("/"))
            if not into or o.has("-r", "-R", "--archive", "--recursive"):
                self.remember_written(dst, state)
            if into:
                for s in srcs:
                    if not s.dynamic:
                        inside = static_word(os.path.join(dk, os.path.basename(s.value.rstrip("/"))))
                        self.check_path(inside, state, "write", "`%s`" % label, relocated)
                        self.remember_written(inside, state)
                if o.has("-r", "-R", "--archive", "--recursive") or mv:
                    self.check_path(dst, state, "recursive", "`%s`" % label, relocated)

        if name in ("rm", "unlink", "shred", "rmdir", "srm", "trash", "trash-put"):
            for p in positionals(args):
                self.check_path(p, state, "delete", "`%s`" % name, relocated)
        elif name in ("mv", "cp", "install", "ln", "rsync", "scp", "ditto"):
            o = read_options(args, spec)
            pos = o.positionals
            target = o.value("--target-directory")
            if target is not None:
                copy_like(pos, static_word(target.value.rstrip("/") + "/")
                          if not target.dynamic else target, name, o, mv=(name == "mv"))
            elif len(pos) >= 2:
                copy_like(pos[:-1], pos[-1], name, o, mv=(name == "mv"))
            if name == "ln" or (name == "cp" and o.has("--link", "--symbolic-link")) \
                    or (name == "rsync" and o.has("--link-dest")):
                # A link to a file of the install is a way to write it later (a hard link
                # even hides where it points): its source counts as a write.
                srcs = pos if target is not None or len(pos) < 2 else pos[:-1]
                for p in srcs:
                    self.check_core(p, state, "`%s`" % name, relocated, link=True)
        elif name in ("touch", "mkdir", "mkfifo", "mknod", "truncate"):
            for p in positionals(args):
                self.check_path(p, state, "write", "`%s`" % name, relocated)
        elif name in ("tar", "bsdtar", "gtar", "unzip", "7z", "cpio"):
            self.extract_targets(name, args, state, relocated)
        elif name == "tee":
            for p in positionals(args):
                self.check_path(p, state, "write", "`tee`", relocated)
                self.remember_written(p, state)
        elif name in ("sed", "gsed", "perl", "ruby"):
            if self.edits_in_place(name, args):
                # Only existing files can be edited in place, so for ownership a positional
                # that names nothing on disk is the sed script (`sed -i 's/a/b/' f`) or a BSD
                # backup suffix (`sed -i .bak …`), not a target.
                pos = positionals(args) if name in WRITER_SPECS else \
                    self.plain_positionals(args, ("-e", "-f"))
                for p in pos:
                    self.check_path(p, state, "write", "`%s -i`" % name, relocated, existing=True)
                    self.remember_written(p, state)
        elif name == "sort":
            for w in read_options(args, spec).values.get("--output", ()):
                self.check_path(w, state, "write", "`sort -o`", relocated)
                self.remember_written(w, state)
            self.cluster_outputs(name, args, state, relocated)
        elif name == "dd":
            for w in args:
                if w.value.startswith("of="):
                    self.check_path(static_word(w.value[3:]) if not w.dynamic else w,
                                    state, "write", "`dd of=`", relocated)
                    if not w.dynamic:
                        self.remember_written(static_word(w.value[3:]), state)
        elif name in ("curl", "wget"):
            self.download_targets(name, read_options(args, spec), state, relocated)
            self.cluster_outputs(name, args, state, relocated)
        elif name in ("chmod", "chown", "chgrp", "chflags", "chattr", "setfacl"):
            pos = positionals(args)
            # the mode (owner, flags) comes first — unless it is taken from a file, or is a
            # symbolic mode that starts with a dash and so already read as an option
            first_is_file = any(not w.dynamic and (DASH_MODE_RE.match(w.value) and name == "chmod"
                                                   or w.value.startswith("--ref")) for w in args)
            for p in pos if first_is_file else pos[1:]:
                self.check_path(p, state, "chmod", "`%s`" % name, relocated)
        elif name == "find":
            self.find_targets(args, state, relocated)
        if name == "git" and inv.git:
            self.git_core(inv.git, state, relocated)
        if name == "git" and inv.git and inv.git.sub in ("checkout", "restore", "reset"):
            self.git_restore(inv.git, state, relocated or inv.git.relocated)
        elif name == "git" and inv.git and inv.git.sub in ("rm", "mv"):
            g = inv.git
            reloc = relocated or g.relocated
            o = read_options(g.args, GIT_RM_SPEC)
            pos = o.positionals
            if o.has("--dry-run"):
                return
            if g.sub == "rm" and not o.has("--cached"):
                self.git_removes(pos + ([static_word(":/")] if o.has("--pathspec-from-file") else []),
                                 state, reloc, "`git rm`")
            elif g.sub == "mv" and len(pos) >= 2:
                self.git_removes(pos[:-1], state, reloc, "`git mv`")
                self.check_path(pos[-1], state, "write", "`git mv`", reloc)

    def git_removes(self, specs, state, relocated, via):
        """`git rm <pathspec>…`, the sources of `git mv`: git expands a pathspec itself, quoted
        or not (`'.claude/*.json'`, `:/`, `:(glob)…`), so each one is read like the pathspecs
        of `git checkout` — every protected file it covers is removed."""
        covered = []
        for spec in specs:
            self.restore_spec(spec, state, relocated, via, covered, mode="delete")
        for p in covered:
            self.check_path(static_word(p), state, "delete", via)

    @staticmethod
    def plain_positionals(tokens, with_arg=()):
        out = []
        end = False
        k = 0
        while k < len(tokens):
            w = tokens[k]
            v = w.value
            if not end and v == "--":
                end = True
            elif not end and is_flag_word(w):
                if v in with_arg:
                    k += 1
            else:
                out.append(w)
            k += 1
        return out

    @staticmethod
    def edits_in_place(name, args):
        """`sed -i`, BSD `sed -I`, `--in-place` however shortened; `perl -pi`, `ruby -i`."""
        for w in args:
            v = w.value
            if w.dynamic or not v.startswith("-") or v == "--":
                continue
            if v.startswith("--"):
                opt = v[2:].split("=", 1)[0]
                if opt and "in-place".startswith(opt):
                    return True
                continue
            if name in ("sed", "gsed"):
                # letters up to the first one that takes a value (`-e`, `-f`, `-l`)
                for c in v[1:]:
                    if c in "iI":
                        return True
                    if c in "efl":
                        break
            else:
                for c in v[1:]:
                    if c == "i":
                        return True
                    if not c.isalpha() or c in "MmIeExF":
                        break       # the rest is that option's value (`-Mbigint`, `-e…`)
        return False

    def cluster_outputs(self, name, args, state, relocated):
        """Behind a letter the table does not know, the parser no longer trusts the rest of a
        cluster (`-ZZo file`): what follows an output letter there is still checked, as a guess."""
        for k, w in enumerate(args):
            v = w.head if w.dynamic else w.value
            if not re.match(r"^-[A-Za-z0-9#]", v) or (not w.dynamic and v == "--"):
                continue
            for j in range(1, len(v)):
                if v[j] in OUTPUT_LETTERS[name]:
                    guess = static_word(v[j + 1:]) if j + 1 < len(v) and not w.dynamic else \
                        (args[k + 1] if j + 1 == len(v) and not w.dynamic and k + 1 < len(args) else None)
                    if guess is not None:
                        self.check_path(guess, state, "write", "`%s -%s`" % (name, v[j]), relocated,
                                        owner=False)

    def download_targets(self, name, o, state, relocated):
        """curl and wget: the files their options name, and the file a download is saved as
        under its remote name (`curl -O <url>`, `wget <url>`: `<folder>/<last part of the URL>`)."""
        via = "`%s`" % name
        for opt in OUTPUT_OPTS[name]:
            for w in o.values.get(opt, ()):
                self.check_path(w, state, "write", "`%s %s`" % (name, opt), relocated)
                self.remember_written(w, state)
        folder = o.value("--output-dir" if name == "curl" else "--directory-prefix")
        if folder is not None:
            self.check_path(folder, state, "recursive", via, relocated)
        remote = o.has("--remote-name", "--remote-name-all") if name == "curl" \
            else not o.values.get("--output-document")
        if not remote or (folder is not None and folder.dynamic):
            return
        for w in o.positionals:
            if w.dynamic or "/" not in w.value:
                continue
            base = w.value.split("?", 1)[0].split("#", 1)[0].rstrip("/").rsplit("/", 1)[-1]
            if base:
                saved = static_word(os.path.join(folder.value, base) if folder else base)
                self.check_path(saved, state, "write", via, relocated, owner=False)
                self.remember_written(saved, state)

    def find_targets(self, args, state, relocated):
        """`find <start>… -delete`, and `-exec <a command that writes> … {} …`: what is found
        below the start paths is deleted or rewritten. When every test in front of the action
        is ANDed (no parentheses, `!`, `-o`) and one of them is on the name, only the protected
        files with such a name count: `find . -name '*.pyc' -delete` deletes none."""
        k = 0
        starts = []
        while k < len(args):
            w = args[k]
            v = w.value
            if w.dynamic:
                if w.head.startswith("-"):
                    break
                starts.append(w)
            elif v in FIND_GLOBAL or re.match(r"^-O\d$", v) or v == "--":
                pass
            elif v in ("-f", "-D") and k + 1 < len(args):
                k += 1
                if v == "-f":
                    starts.append(args[k])
            elif v.startswith("-") or v in ("(", "!", ")"):
                break
            else:
                starts.append(w)
            k += 1
        expr = args[k:]
        action = None                     # (index in expr, mode, label)
        for i, w in enumerate(expr):
            if w.dynamic:
                continue
            if w.value == "-delete":
                action = (i, "delete", "`find -delete`")
                break
            if w.value in FIND_RUNS and i + 1 < len(expr):
                run = cmd_name(expr[i + 1].value) if not expr[i + 1].dynamic else ""
                if run in WRITERS and run != "find":
                    mode = "chmod" if run in ("chmod", "chown", "chgrp", "chflags", "chattr", "setfacl") \
                        else "delete"
                    action = (i, mode, "`find %s %s`" % (w.value, run))
                    break
        if action is None:
            return
        at, mode, via = action
        tests = []
        plain = not any(not w.dynamic and w.value in FIND_NOT_AND for w in expr)
        for i, w in enumerate(expr[:at]):
            if plain and not w.dynamic and w.value in FIND_NAME_TESTS and i + 1 < at:
                pat = expr[i + 1]
                if pat.dynamic:
                    tests = None
                    break
                tests.append(FIND_NAME_TESTS[w.value] + (pat.value,))
        for start in starts or [static_word(".")]:
            if tests and self.find_misses(start, state, relocated, tests):
                if self.ctx.owner is not None and not state.scan:
                    self.check_owner(start, state, mode, via, relocated)
                continue
            self.check_path(start, state, mode, via, relocated)

    def find_misses(self, start, state, relocated, tests):
        """Is it sure that no protected file below `start` passes the name tests?"""
        ctx = self.ctx
        if start.dynamic or relocated:
            return False
        p = expand_home(start.value)
        if not os.path.isabs(p):
            if not state.cwd_known:
                return False
            p = os.path.join(state.cwd, p)
        p = os.path.normpath(p)
        if ctx.in_core(p) or ctx.core_below(p):
            return False                  # the install holds files of any name
        for prot in ctx.delete_protected:
            names, cur = [], os.path.normpath(prot)
            while not ctx.same(cur, p):
                parent = os.path.dirname(cur)
                if parent == cur:
                    names = None
                    break
                names.insert(0, os.path.basename(cur))
                cur = parent
            if names is None:
                continue                  # not below this start path
            # the file itself, or a folder that holds it (`-name .claude -exec rm -r {} +`)
            for n in range(len(names) + 1):
                shown = "/".join([start.value.rstrip("/")] + names[:n])
                base = names[n - 1] if n else os.path.basename(p)
                if all(fnmatch.fnmatchcase(*((fold(shown if whole else base), fold(pat)) if nocase
                                             else (shown if whole else base, pat)))
                       for whole, nocase, pat in tests):
                    return False
        return True

    def run_guard(self, inv, assigns, seg):
        """Inside a cohorte run, its agents may read the company flow, never move it: no state-changing `cohorte`
        verb (whatever path or runner calls it), no hiding the run from the CLI (COHORTE_* unset or overridden), no
        pseudo-terminal to pass for a person at a terminal. Parsing cannot see into scripts or interpreters — which is
        why nothing a person decides rests on it alone (see docs/reference/gate.md, "The company flow")."""
        if os.environ.get("COHORTE_RUN_ID") is None:
            return
        name, args = inv.name, inv.args
        if self.run_tamper(inv.pre, seg, name, args):
            return
        if name in PTY_TOOLS or PTY_TOOLS.intersection(inv.prefixes or []) or (
                (INTERP_RE.match(name) or name in SCRIPT_INTERPS) and PTY_CODE_RE.search(seg.text)):
            self.deny("an agent of a cohorte run may not drive a pseudo-terminal (`%s`) — a person's decisions "
                      "are typed at a real one" % name)
            return
        rest = cohorte_cli_args(inv)
        if rest is None:
            return
        pos = [v for v in rest if not v.startswith("-")]
        verb = pos[0] if pos else (rest[0] if rest else "help")
        ok = verb in READ_VERBS or (verb == "ticket" and (len(pos) < 2 or pos[1] in ("list", "show"))) \
            or (verb == "autopilot" and "--status" in rest and "--follow" not in rest and "--detach" not in rest)
        if not ok:
            self.deny("an agent of a cohorte run may read the company flow (`cohorte ticket list|show`, "
                      "`cohorte autopilot <id> --status`), never move it (`cohorte %s`) — say what you need in your "
                      "answer: the developer decides" % verb)

    def run_tamper(self, pre, seg, name=None, args=()):
        """Inside a cohorte run: does this command unset or override a COHORTE_* variable? Read
        from the parsed words — an assignment (`COHORTE_X=… cmd`, `env COHORTE_X=…`, alone on
        its line), env's own `-i`, `-` and `-u`, and what `unset`/`export`/`declare`/… name —
        never from the text: `grep -rn 'COHORTE_DETACHED=' src`, `grep -rn env src -i` and a
        commit message that quotes a variable change nothing."""
        if os.environ.get("COHORTE_RUN_ID") is None or pre is None:
            return False
        hit = any(a.startswith("COHORTE_") for a in pre.assigns) or pre.env_clear or bool(pre.env_unset)
        if not hit and name in ENV_BUILTINS:
            hit = any("COHORTE_" in a.raw for a in args)
        if hit:
            self.deny("an agent of a cohorte run may not unset or override COHORTE_* (`%s`) — that is how the "
                      "`cohorte` CLI knows it is called from a run" % seg.text.strip()[:120])
        return hit

    def guard_unwire(self, inv, seg):
        """`cohorte uninstall` (global or `--project`) and `<core>/lib/project.js unsync` remove the gate's hook,
        its pointer or the machine-wide core: every check written above would go with them. Never an agent's call
        — in any project, any permission mode, the lead's or a subagent's. A person runs it at their own terminal
        (or as a `!` command in Claude Code, which no hook sees)."""
        rest = cohorte_cli_args(inv, strict=True)
        verb = None
        if rest is not None:
            pos = [v for v in rest if not v.startswith("-")]
            if pos and pos[0] == "uninstall":
                verb = "cohorte uninstall" + (" --project" if "--project" in rest else "")
        elif inv.name in ("node", "nodejs", "bun"):
            vals = [w for w in inv.args if not is_flag_word(w)]
            if vals and vals[0].value.replace("\\", "/").split("/")[-1] in ("project.js", "project") \
                    and any(not w.dynamic and w.value == "unsync" for w in vals[1:]):
                verb = "node <core>/lib/project.js unsync"
        if verb:
            self.deny("`%s` removes the Cohorte gate's wiring (its hook, its pointer or the machine-wide core) — "
                      "an agent never runs it, in any mode. The developer runs it at their own terminal (or as a "
                      "`! %s` command, which no hook sees) when they mean to unwire the project"
                      % (short(seg.text, 80), verb))

    UNWIRE_TEXT_RE = re.compile(r"(^|\s)unsync(\s|$)|(^|\s)uninstall\s+(\S+\s+)*--project\b|\bunsync\s*\(")

    def unwire_text(self, text):
        """Text the gate can't walk (a command name computed at run time, inline code) that would unwire the
        project: `$C uninstall --project .`, `require(…project.js).unsync('.')`. Denied, not asked."""
        if self.UNWIRE_TEXT_RE.search(text):
            self.deny("`%s` looks like `cohorte uninstall --project` / `project.js unsync`, which remove the Cohorte "
                      "gate's wiring — an agent never runs it; the developer does, at their own terminal"
                      % short(text, 80))
            return True
        return False

    def run_opaque_name(self, seg):
        """Inside a cohorte run, a command whose name is computed at run time (`$c take x`, `$(which cohorte) …`)
        could be the `cohorte` CLI: denied, not merely asked. Returns True when it denied."""
        if os.environ.get("COHORTE_RUN_ID") is None:
            return False
        self.deny("an agent of a cohorte run may not run a command whose name is computed at run time (`%s`) — "
                  "it could move the company flow" % seg.text.strip()[:120])
        return True

    # -- the machine-wide install: folders a command works in, sources of links -------------
    def core_place(self, w, state, relocated, base=None):
        """Where a path argument points: an absolute path, "suspect" (computed at run time, and
        it may name the install), or None (can't tell, and nothing suggests the install)."""
        if w.dynamic:
            t = self.known_text(w, state)
            if t is None:
                tail = w.value.split(DYN)[-1]
                return "suspect" if (CORE_TAIL_RE.search(tail) or CORE_TEXT_RE.search(w.raw)) \
                    else None
            v = t
        else:
            v = w.value
        v = expand_home(v)
        if not os.path.isabs(v):
            if base is None:
                if relocated or not state.cwd_known:
                    return "suspect" if CORE_TEXT_RE.search(v) else None
                base = state.cwd
            v = os.path.join(base, v)
        return os.path.normpath(v)

    def check_core(self, w, state, via, relocated, link=False, into=False):
        """Deny when `w` is inside the install; ask when it may be (`into`: a folder a command
        writes into that holds the install — `tar -x -C ~/.claude`)."""
        p = self.core_place(w, state, relocated)
        if p is None:
            return
        if p == "suspect":
            self.ask("%s may write inside the machine-wide cohorte install (`%s` is computed at "
                     "run time) — confirm" % (via, w.raw))
        elif self.ctx.in_core(p):
            self.deny_core(via, "link to" if link else "write into", w.raw)
        elif into and self.ctx.core_below(p):
            self.ask("%s writes into `%s`, which holds the machine-wide cohorte install — "
                     "confirm" % (via, w.raw))

    def extract_targets(self, name, args, state, relocated):
        """Archive tools write their members into a folder: -C/--directory, -d, -o<dir>, or the
        current one — judged against the install only (a project folder holding .claude/ is the
        ordinary case). `tar -cf <file>` writes <file>."""
        dirs = []
        extract = False
        short = re.compile(r"^-[A-Za-z]+$")
        if name in ("tar", "bsdtar", "gtar"):
            first = args[0].value if args and not args[0].dynamic else ""
            rest = args
            files = []
            if re.match(r"^[A-Za-z]+$", first):
                # the old form, `tar czf a.tgz dir`: the letters, then their values in order
                rest = list(args[1:])
                flags = []
                for c in first:
                    if c in "fbCTXIHKLNVgF" and rest:
                        val = rest.pop(0)
                        if c == "f":
                            files.append(val)
                        elif c == "C":
                            dirs.append(val)
                    else:
                        flags.append(c)
                rest = [static_word("-" + "".join(flags))] + rest if flags else rest
            o = read_options(rest, WRITER_SPECS["tar"])
            files += o.values.get("--file", [])
            dirs += o.values.get("--cd", [])
            extract = o.has("--get")
            if o.has("--create", "--append", "--update", "--compare", "--delete") and not extract or \
                    o.has("--concatenate"):
                for w in files:
                    self.check_path(w, state, "write", "`%s -f`" % name, relocated)
        elif name == "unzip":
            extract = True
            for k, w in enumerate(args):
                if not w.dynamic and w.value == "-d" and k + 1 < len(args):
                    dirs.append(args[k + 1])
        elif name == "7z":
            extract = bool(args) and not args[0].dynamic and args[0].value in ("x", "e")
            for w in args:
                if not w.dynamic and w.value.startswith("-o") and len(w.value) > 2:
                    dirs.append(static_word(w.value[2:]))
                elif w.dynamic and w.raw.startswith("-o"):
                    dirs.append(w)
        elif name == "cpio":
            extract = any(not w.dynamic and (w.value in ("-i", "--extract") or
                                             (short.match(w.value) and "i" in w.value))
                          for w in args)
            for k, w in enumerate(args):
                if not w.dynamic and w.value in ("-D", "--directory") and k + 1 < len(args):
                    dirs.append(args[k + 1])
        if not extract:
            return
        for d in dirs or [static_word(".")]:
            self.check_core(d, state, "`%s`" % name, relocated, into=True)
        for d in dirs:                    # (a named folder: what is run from it was just unpacked)
            self.remember_written(d, state)

    GIT_READ_ONLY = set("""status log diff show ls-files ls-tree ls-remote rev-parse rev-list
        describe blame annotate grep cat-file shortlog name-rev for-each-ref show-ref help version
        whatchanged count-objects var check-ignore check-attr check-ref-format merge-base cherry
        diff-tree diff-files diff-index show-branch range-diff verify-commit verify-tag""".split())

    def git_core(self, g, state, relocated):
        """git working in the install (`git -C <core> apply`, `cd <core> && git checkout x`) with
        anything but a read-only subcommand, and git creating a repository or worktree there."""
        via = "`git %s`" % (g.sub or "")
        writes = bool(g.sub) and g.sub not in self.GIT_READ_ONLY
        here = state.cwd if (state.cwd_known and not relocated) else None
        places = []
        for opt, w in g.places:
            p = self.core_place(w, state, here is None, base=here)
            if p is None or p == "suspect":
                if p == "suspect" and writes:
                    self.ask("%s runs in `%s`, computed at run time, which may be inside the "
                             "machine-wide cohorte install — confirm" % (via, w.raw))
                if opt == "-C":
                    here = None
                continue
            places.append(p)
            if opt == "-C":
                here = p
        if here is not None:
            places.append(here)
        if writes and any(self.ctx.in_core(p) for p in places):
            self.deny_core(via, "change files or refs in",
                           [p for p in places if self.ctx.in_core(p)][0])
            return
        pos = [w for w in g.args if not is_flag_word(w)]
        dest = []
        if g.sub == "clone" and len(pos) >= 2:
            dest = [pos[-1]]
        elif g.sub == "init":
            dest = pos[:1]
        elif g.sub == "worktree" and pos and pos[0].value == "add" and len(pos) >= 2:
            dest = [pos[1]]
        if g.sub == "clone" and len(pos) == 1 and not pos[0].dynamic:
            # `git clone <url>`: into a folder named after the repository
            made = re.sub(r"\.git$", "", pos[0].value.rstrip("/").replace(":", "/").rsplit("/", 1)[-1])
            if made:
                self.remember_written(static_word(made), state)
        for w in dest:
            if g.sub in ("clone", "worktree"):
                self.remember_written(w, state)
            p = self.core_place(w, state, here is None, base=here)
            if p == "suspect":
                self.ask("%s writes into `%s`, computed at run time, which may be inside the "
                         "machine-wide cohorte install — confirm" % (via, w.raw))
            elif p is not None and self.ctx.in_core(p):
                self.deny_core(via, "write into", w.raw)

    # -- git checkout / restore / reset --hard: they overwrite worktree files ------------
    def git_restore(self, g, state, relocated):
        """`git checkout [<rev>] -- <pathspec>…`, `git restore [--source=<rev>] <pathspec>…`
        and `git reset --hard|--merge|--keep [<rev>]` rewrite files in the worktree. A pathspec
        naming a protected file is a write to it. A broader one (`.`, `.claude/`, `:/`, a glob)
        counts only when a protected file it covers differs from the source — asked of git;
        when git can't say, the call gets "ask". Index-only forms (`git restore --staged`,
        `git reset [<rev>] -- <path>`) don't touch the worktree."""
        a = g.args
        sub = g.sub
        via = "`git %s`" % sub
        source = None
        specs = []
        if sub == "reset":
            fl = flag_names(a)
            if not fl & {"--hard", "--merge", "--keep"}:
                return
            pos = [w for w in a if not is_flag_word(w) and w.value != "--"]
            source = pos[0] if pos else static_word("HEAD")
            specs = [static_word(":/")]
        elif sub == "checkout":
            if flag_names(a) & {"-b", "-B", "--orphan"} or any(
                    not w.dynamic and len(w.value) > 2 and w.value[0] == "-" and w.value[1] != "-"
                    and w.value[-1] in "bB" for w in a):
                return                     # a branch operation (handled by update_state)
            if any(not w.dynamic and w.value.startswith("--pathspec-from-file") for w in a):
                specs = [static_word(":/")]
            if any(not w.dynamic and w.value == "--" for w in a):
                k = [i for i, w in enumerate(a) if not w.dynamic and w.value == "--"][0]
                before = [w for w in a[:k] if not is_flag_word(w)]
                source = before[0] if before else None
                specs += a[k + 1:]
            else:
                pos = [w for w in a if not is_flag_word(w)]
                if pos and not self.pathish(pos[0], state):
                    source, pos = pos[0], pos[1:]
                specs += pos
        else:                              # restore
            fl = flag_names(a)
            if ("-S" in fl or "--staged" in fl) and not ("-W" in fl or "--worktree" in fl):
                return
            k = 0
            end = False
            while k < len(a):
                w = a[k]
                v = w.value
                if not end and not w.dynamic and v == "--":
                    end = True
                elif not end and not w.dynamic and v in ("-s", "--source"):
                    source = a[k + 1] if k + 1 < len(a) else None
                    k += 1
                elif not end and not w.dynamic and v.startswith("--source="):
                    source = static_word(v.split("=", 1)[1])
                elif not end and not w.dynamic and v.startswith("-s") and len(v) > 2 \
                        and not v.startswith("--"):
                    source = static_word(v[2:])
                elif not end and not w.dynamic and v.startswith("--pathspec-from-file"):
                    specs.append(static_word(":/"))
                elif not end and is_flag_word(w):
                    pass
                else:
                    specs.append(w)
                k += 1
        broad = []
        for spec in specs:
            self.restore_spec(spec, state, relocated, via, broad)
        if broad:
            self.restore_broad(broad, source, state, via)

    def pathish(self, w, state):
        """Is `git checkout`'s first positional (no `--`) a path rather than a revision?"""
        if w.dynamic:
            return w.glob or "/" in w.value.split(DYN)[-1]
        v = w.value
        if v in (".", "..") or v.startswith(":") or w.glob:
            return True
        return state.cwd_known and os.path.exists(os.path.join(state.cwd, expand_home(v)))

    def restore_spec(self, spec, state, relocated, via, broad, mode="write"):
        if spec.dynamic:
            t = self.known_text(spec, state)
            if t is None:
                if suspicious(spec.value.split(DYN)[-1], spec.raw):
                    self.ask("%s may overwrite a file the Cohorte gate depends on (`%s`) — confirm"
                             % (via, spec.raw))
                return
            spec = static_word(t)
        v = spec.value
        glob_like = spec.glob or any(c in v for c in "*?[")
        if v.startswith(":") and not v.startswith(":/"):
            magic = True                   # :(glob)…, :!…, :^… — judged as the whole repo
            rel, base = "", None
        elif v.startswith(":/"):
            magic = False
            rel, base = v[2:], None
        else:
            magic = False
            rel, base = expand_home(v), "cwd"
        if base == "cwd" and not os.path.isabs(rel) and (relocated or not state.cwd_known):
            # relative to a directory the gate can't resolve
            if suspicious(rel, v) or rel in ("", ".", "./") or glob_like:
                self.ask("%s rewrites `%s` in a directory the gate can't resolve — it may "
                         "overwrite a file the Cohorte gate depends on; confirm" % (via, v))
            return
        top = None
        if base is None or magic:
            if not state.cwd_known or relocated:
                self.ask("%s rewrites `%s` in a checkout the gate can't resolve — confirm"
                         % (via, v))
                return
            top = git_top_and_common(state.cwd)[0]
            if top is None:
                return
            target = os.path.normpath(os.path.join(top, "" if magic else rel))
            glob_like = glob_like or magic
        else:
            target = os.path.normpath(os.path.join(state.cwd, rel))
        if not glob_like and not v.endswith("/"):
            if self.classify_path(static_word(target), state, mode) in ("protected", "core"):
                self.check_path(static_word(target), state, mode, via)
                return
            if self.ctx.owner is not None:
                self.check_owner(static_word(target), state, mode, via)
        ctx = self.ctx
        if mode == "delete" and ctx.in_core(target):
            self.deny_core(via, "delete or move", v)
        for p in sorted(ctx.delete_protected if mode == "delete" else ctx.protected):
            if ctx.under(p, target, strict=True) \
                    or (glob_like and not magic and ctx.glob_reaches(target, [p], cross=True)) \
                    or (magic and ctx.under(p, top or target, strict=True)):
                if p not in broad:
                    broad.append(p)

    def restore_broad(self, files, source, state, via):
        """Protected files a broad pathspec covers: a write only if one differs from what
        the command restores (the index, or <rev>)."""
        if source is not None and source.dynamic:
            self.ask("%s restores from a revision computed at run time over files the Cohorte "
                     "gate depends on — confirm" % via)
            return
        args = ["diff", "--name-only", "--no-renames"]
        if source is not None:
            args.append(source.value)
        r = run_git(args + ["--"] + files, state.cwd)
        if r is None or r[0] != 0:
            self.ask("%s covers files the Cohorte gate depends on and git can't tell whether it "
                     "would change them — confirm" % via)
            return
        changed = [ln.strip() for ln in r[1].splitlines() if ln.strip()]
        if not changed:
            return
        top = git_top_and_common(state.cwd)[0] or state.cwd
        for c in changed:
            self.check_path(static_word(os.path.normpath(os.path.join(top, c))), state, "write",
                            via)
