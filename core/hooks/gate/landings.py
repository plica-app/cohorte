"""`Landings`: a repository, a worktree, a submodule or an archive that fills a folder. In the
folder that holds the gate's files (`.claude`, `.claude/hooks`) that is asked; beside them
(`.claude/worktrees/x`) or in the project, it is ordinary work.
"""

import os
import re

from .shell import is_flag_word, static_word
from .options import OptSpec, read_options
from .protect import WORKTREE_ADD_SPEC

# a path computed at run time that ends in that folder, or in a name right inside `.claude`
GATE_FOLDER_RE = re.compile(r"(?:^|[/\\\x00])\.claude(?:[/\\](?:hooks|\x00))?[/\\]*$", re.I)
SUBMODULE_ADD_SPEC = OptSpec("b|branch= f|force name= reference= depth= q|quiet progress ref-format=")
INIT_SPEC = OptSpec("b|initial-branch= template= separate-git-dir= object-format= ref-format= shared? bare q|quiet")
PAX_SPEC = OptSpec("r w a c d i k l n t u v z X H L P 0 b= B= f= o= p= s= x= E= G= T= U=", abbrev=False)
CPIO_SPEC = OptSpec("p|pass-through i|extract o|create d|make-directories m u v a l L 0 A B c t f n r s S b "
                    "D|directory= F|file= I= O= H|format= C= E|pattern-file= M= R|owner= quiet null", abbrev=False)
SEVEN_ZIPS = {"7z", "7za", "7zr", "7zz", "p7zip"}


class Landings(object):
    def landings(self, inv, state):
        """What `inv` fills with files of its own."""
        if inv.git is not None:
            self.git_lands(inv, state)
        elif inv.name in SEVEN_ZIPS or inv.name in ("pax", "cpio", "gcpio", "bsdcpio", "unrar", "unar"):
            self.unpacks(inv, state)
        elif inv.name in ("tar", "bsdtar", "gtar"):
            self.renamed_members(inv.name, inv.args)

    def lands_in(self, via, w, state, relocated=False, base=None):
        """`via` fills the folder `w`: refused on a file the gate depends on, asked in the
        folder that holds some (`.claude/hooks`) — not in one beside them (`.claude/worktrees/x`)."""
        if w.dynamic and self.known_words(w, state) is None:
            if GATE_FOLDER_RE.search(w.value):
                self.ask("%s writes into `%s`, computed at run time, which may be a folder that holds files "
                         "the Cohorte gate depends on — confirm" % (via, w.raw))
            return
        for k in (self.known_words(w, state) or []) if w.dynamic else [w]:
            p = self.core_place(k, state, relocated, base)
            if not p or p == "suspect":
                continue
            if self.ctx.is_protected(p, True):
                self.check_path(static_word(p), state, "write", via, owner=False)
            elif any(self.ctx.same(os.path.dirname(q), p) for q in self.ctx.delete_protected):
                self.ask("%s writes into `%s`, the folder that holds files the Cohorte gate depends on "
                         "— confirm" % (via, w.raw))

    def git_lands(self, inv, state):
        """`git worktree add`, `git init`, `git clone` and `git submodule add` into that folder."""
        g = inv.git
        a, first = g.args, g.args[0].value if g.args and not g.args[0].dynamic else None
        dest = []
        if g.sub == "worktree" and first == "add":
            dest = read_options(a[1:], WORKTREE_ADD_SPEC).positionals[:1]
        elif g.sub == "worktree" and first == "move":
            dest = [w for w in a[1:] if not is_flag_word(w)][1:2]
        elif g.sub == "submodule":
            k = next((i for i, w in enumerate(a) if not w.dynamic and w.value == "add"), None)
            if k is not None:
                dest = read_options(a[k + 1:], SUBMODULE_ADD_SPEC).positionals[1:2]
        elif g.sub == "clone":
            pos = [w for w in a if not is_flag_word(w)]
            dest = pos[-1:] if len(pos) > 1 else []
        elif g.sub == "init":
            o = read_options(a, INIT_SPEC)
            dest = (o.positionals[:1] or [static_word(".")]) + o.values.get("--separate-git-dir", [])
        base = state.cwd if state.cwd_known else None
        for opt, w in g.places:             # (`git -C .claude submodule add … hooks`)
            p = self.core_place(w, state, base is None, base) if opt == "-C" else None
            base = p if p != "suspect" else None
        for w in dest:
            self.lands_in("`git %s`" % g.sub, w, state, base is None, base)

    def renamed_members(self, name, args):
        """`tar --transform 's,^,.claude/hooks/,'`, `pax -s`: members written under a name of
        the gate's folder."""
        for k, w in enumerate(args):
            h = w.head if w.dynamic else w.value
            t = None
            if h.startswith(("--transform=", "--xform=")) or re.match(r"^-s.", h):
                t = w.value
            elif h in ("--transform", "--xform", "-s") and k + 1 < len(args):
                t = args[k + 1].value
            if t and re.search(r"\.claude(/+(hooks/*)?)?([^\w/-]|$|/*settings|/*gate|/*profile|/*pipeline)", t, re.I):
                self.ask("`%s` renames what it unpacks into `.claude/`, the folder that holds files the "
                         "Cohorte gate depends on — confirm" % name)
                return

    def unpacks(self, inv, state):
        """7-Zip by its other names, pax, `cpio -p`, unrar, unar: the folder they fill."""
        name, args = inv.name, inv.args
        via = "`%s`" % name
        if name in SEVEN_ZIPS:
            if name != "7z":                    # (protect.py reads `7z` itself)
                self.extract_targets("7z", args, state, False)
            verb = args[0].value if args and not args[0].dynamic else ""
            pos = [w for w in args[1:] if w.dynamic or not w.value.startswith("-")]
            if verb in ("a", "u", "d", "rn") and pos:
                self.check_path(pos[0], state, "write", via)
            return
        if name in ("unrar", "unar"):
            pos = [w for w in args if w.dynamic or not w.value.startswith("-")]
            if name == "unar":
                k = next((i for i, w in enumerate(args) if w.value in ("-o", "-output-directory")), None)
                dest = args[k + 1:k + 2] if k is not None else [static_word(".")]
            elif pos and pos[0].value in ("x", "e"):
                dest = pos[-1:] if len(pos) > 2 else [static_word(".")]
            else:
                return
            self.fills(via, dest, state)
            return
        o = read_options(args, PAX_SPEC if name == "pax" else CPIO_SPEC)
        pos = o.positionals
        if name == "pax":
            if o.has("-r") and o.has("-w"):
                self.fills(via, pos[-1:], state)
                for s in pos[:-1]:
                    if not s.dynamic and not pos[-1].dynamic and not s.glob:
                        self.check_path(static_word(pos[-1].value.rstrip("/") + "/" + s.value), state, "write", via,
                                        owner=False)
            elif o.has("-r"):
                self.renamed_members(name, args)
                self.fills(via, [static_word(".")], state)
            elif o.has("-w"):
                for w in o.values.get("-f", ()):
                    self.check_path(w, state, "write", via)
        elif o.has("--pass-through"):
            self.fills(via, pos[-1:], state)
        else:
            if name != "cpio":
                self.extract_targets("cpio", args, state, False)
            for w in o.values.get("-O", []) + (o.values.get("--file", []) if o.has("--create") else []):
                self.check_path(w, state, "write", via)

    def fills(self, via, dest, state):
        for d in dest:
            self.check_core(d, state, via, False, into=True)
            self.lands_in(via, d, state)
            self.remember_written(d, state)
