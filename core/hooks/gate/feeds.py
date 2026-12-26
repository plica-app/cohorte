"""`Feeds`: where a command's input comes from, and the values that flow out of it.

- `read`, `mapfile`/`readarray` and `printf -v` give a variable a value: the text when the gate
  can read it (a here-string, a heredoc, `echo`/`printf` in front of the pipe, a file the call
  wrote), else a mark when what is read lists files the gate depends on (`find .claude … |
  while read f; do rm "$f"; done`) — protect.py then asks about a write through that variable.
- descriptors: `exec 3< x`, `sh <&3`, `bash /dev/fd/3 3< x`, and what `sh -c '…'` hands down
  to the shells inside its code.
"""

import fnmatch
import os
import re

from .shell import cmd_name, command_prefix, printf_parts, static_word, VAR_NAME_RE
from .patterns import READ_ONLY
from .options import OptSpec, read_options
from .protect import VAR_USE_RE
from .indirect import PROTECTED_FEED_RE, static_output

# bash's options, and zsh's `-A` (an array), `-k`, `-q`
READ_SPEC = OptSpec("a= d= i= n= N= p= t= u= A r e s E k? q z l c", abbrev=False)
MAPFILE_SPEC = OptSpec("d= n= O= s= u= C= c= t", abbrev=False)
FEED_LINES_MAX = 500         # lines whose values are followed one by one
FD_PATH_RE = re.compile(r"^/(?:dev|proc/self)/fd/(\d+)$")
ARRAY_REF_RE = re.compile(r'^"?\$\{([A-Za-z_]\w*)(?:\[[@*]\])?\}"?$|^"?\$([A-Za-z_]\w*)"?$')
# Programs in the middle of a pipeline that hand on the lines they get, or some of them
PASS_ON = {"sort", "uniq", "head", "tail", "cat", "tee", "tac", "nl", "sed", "awk", "tr", "cut", "xargs"}
GREPS = {"grep", "egrep", "fgrep", "rg"}
LISTERS = (READ_ONLY | {"fd", "tree", "du", "eza", "exa"}) - {"jq", "diff", "cmp", "test", "[", "env", "sed", "tail",
                                                              "head", "cat", "wc", "sort", "uniq", "date"}


class PlainInv(object):
    """The name and the arguments of a command, for what it prints (static_output)."""
    def __init__(self, seg, args=None):
        argv = command_prefix([w for w in seg.words[seg.nres:]]).argv
        self.name = cmd_name(argv[0].value) if argv and not argv[0].dynamic else ""
        self.args = argv[1:] if args is None else args


class Source(object):
    """What a descriptor reads: `text` (its words known, or read as they stand), a `file` (a
    static word), a pipe (`fed`: Seg.fed), or none of them — then only how it is written (`raw`)."""
    __slots__ = ("text", "known", "file", "fed", "raw", "segs")

    def __init__(self, raw="", text=None, known=False, file=None, fed=None, segs=None):
        self.raw, self.text, self.known, self.file, self.fed, self.segs = raw, text, known, file, fed, segs


class Feeds(object):
    # -- what a descriptor reads ---------------------------------------------------
    def printed(self, seg, inv, state):
        """What a command prints, when known to the letter — its run-time words included when
        the call itself gave them one literal value (`printf '%s' "$F"`)."""
        if inv is None or inv.name not in ("echo", "printf", "cat"):
            return None
        args = []
        for w in inv.args:
            if w.dynamic:
                known = self.known_words(w, state)
                if not known or len(known) != 1:
                    return None
                w = known[0]
            args.append(w)
        p = PlainInv(seg, args)
        p.name = inv.name
        if p.name == "cat" and len(args) == 1 and args[0].value != "-" and not args[0].glob:
            return state.chain.contents.get(self.written_key(args[0], state))    # (a file the call wrote)
        if p.name == "cat" and any(h.substs or (not h.quoted and re.search(r"[$`\\]", h.body))
                                   for h in getattr(seg, "heredocs", ())):
            return None
        return static_output(seg, p)

    def redirected(self, seg, state, open_already=None):
        """{descriptor: Source} of the input redirections of one command (None: closed)."""
        out = {}
        before = state.fds if open_already is None else open_already
        copies = {}                     # (`sh <&3 3< x`: read as the one that comes later)
        bodies = list(seg.heredocs)
        for r in seg.redirs:
            fd = str(r.fd or "0")
            if r.op in ("<<", "<<-"):
                h = bodies.pop(0) if bodies else None
                if h is not None:
                    out[fd] = Source(h.body, h.body, h.quoted or not re.search(r"[$`\\]", h.body))
                continue
            if r.op not in ("<<<", "<", "<>", "<&"):
                continue
            t = r.target
            if r.op == "<&":
                if t.dynamic:
                    out[fd] = Source(t.raw)
                elif t.value == "-":
                    out[fd] = None
                else:
                    out[fd] = out.get(t.value, before.get(t.value))
                    if out[fd] is None:
                        copies[fd] = t.value
                continue
            if r.op != "<<<" and t.substs and t.raw.startswith("<("):
                segs = t.substs[0]
                text = self.printed(segs[0], PlainInv(segs[0]), state) \
                    if len(segs) == 1 and not segs[0].redirs else None
                out[fd] = Source(t.raw, text, text is not None, segs=segs)
                continue
            if t.dynamic:
                known = self.known_words(t, state)
                t = known[0] if known and len(known) == 1 and not known[0].glob else t
            if t.dynamic:
                out[fd] = Source(t.raw)
            elif r.op == "<<<":
                out[fd] = Source(t.raw, t.value, True)
            else:
                out[fd] = Source(t.raw, file=t)
        for fd, n in copies.items():
            out[fd] = out.get(fd) or out.get(n)
        return out

    def descriptors(self, seg, state):
        """Every descriptor a command starts with: what `exec` opened earlier, the input of the
        group around it, its pipe, its own redirections — the nearest one wins."""
        out = dict(state.fds)
        if seg.outer is not None:
            out.update(self.redirected(seg.outer, state, out))
        if seg.fed is not None:
            out["0"] = Source(getattr(seg.fed[0], "text", ""), fed=seg.fed)
        out.update(self.redirected(seg, state, out))
        return out

    def keep_descriptors(self, seg, state):
        """`exec 3< x`, `exec <<EOF`: the descriptors stay open for the commands that follow."""
        for fd, src in self.redirected(seg, state).items():
            if src is None:
                state.fds.pop(fd, None)
            else:
                state.fds[fd] = src

    def source_text(self, src, state):
        """The text of a Source known to the letter, else None."""
        if src is None:
            return None
        if src.text is not None:
            return src.text if src.known else None
        if src.file is not None:
            return state.chain.contents.get(self.written_key(src.file, state))
        if src.fed is not None and src.fed[2]:
            return self.printed(src.fed[0], src.fed[1], state)
        return None

    def run_source(self, name, lang, src, state, depth):
        """`name` reads its program from `src`."""
        if src.text is not None:
            if lang == "sh":
                self.analyze_text(src.text, state.copy(), depth + 1)
            else:
                self.code_check(lang, src.text, state, depth)
        elif src.file is not None:
            if src.file.value != "/dev/null":
                self.judge_script(src.file, state, depth, lang, "`%s < %s`" % (name, src.file.value))
        else:
            text = self.source_text(src, state)
            if text is not None:
                self.run_source(name, lang, Source(text, text, True), state, depth)
            else:
                self.opaque("`%s` reads commands from an input built at run time" % name, src.raw)

    def from_descriptor(self, name, lang, seg, state, depth):
        """The program `name` reads from its input when that is a descriptor (`sh <&3`), what
        `exec < x` or the shell around it opened — or nothing, when only other descriptors are
        redirected (`sh 3< x`). False: an input stdin_code reads itself."""
        own = [r for r in seg.redirs if r.op in ("<", "<<<", "<<", "<<-", "<>", "<&")]
        if not own and seg.outer is not None:
            own = [r for r in seg.outer.redirs if r.op in ("<", "<<<", "<<", "<<-", "<>", "<&")]
        if all(str(r.fd or "0") == "0" and r.op not in ("<>", "<&") for r in own) and \
                (own or seg.fed is not None or "0" not in state.fds):
            return False
        src = self.descriptors(seg, state).get("0")
        if src is not None and src.fed is not None and seg.fed is not None and src.fed is seg.fed:
            return False
        if src is not None:
            self.run_source(name, lang, src, state, depth)
        return True

    def fd_script(self, name, lang, script, seg, state, depth):
        """`bash /dev/fd/3 3< x`, `source /dev/fd/3`: the script is what that descriptor reads.
        False when `script` names no descriptor."""
        m = FD_PATH_RE.match(script.value) if not script.dynamic else None
        if not m or m.group(1) == "0":
            return False
        src = self.descriptors(seg, state).get(m.group(1))
        if src is None:
            self.opaque("`%s` runs what descriptor %s reads, which this command does not open"
                        % (name, m.group(1)), script.raw)
        else:
            self.run_source(name, lang, src, state, depth)
        return True

    # -- values: read, mapfile, printf -v --------------------------------------------
    def take_values(self, inv, seg, state, depth):
        """`read`, `mapfile`, `printf -v`: the variables they fill, given what they are fed."""
        name, args = inv.name, inv.args
        if name == "printf":
            k = 1 if args and not args[0].dynamic and args[0].value == "-v" else 0
            var = printf_parts(args)[0]
            if var is None:
                return
            if var.dynamic:
                self.assign_any(var, state)
                return
            base = var.value.split("[", 1)[0]
            if not VAR_NAME_RE.match(base):
                return
            p = PlainInv(seg, args[k + 1:])
            p.name = "printf"
            text = self.printed(seg, p, state)
            words = None if text is None else [static_word(text)]
            state.assign(base, words or [], lost=words is None)
            if words is None and any(self.lists_protected([w], state) for w in args[k + 1:]):
                state.hints.add(base)
            return
        o = read_options(args, READ_SPEC if name == "read" else MAPFILE_SPEC)
        for w in o.positionals:
            if w.dynamic:
                self.assign_any(w, state)
        names = [w.value.split("?", 1)[0] for w in o.positionals if not w.dynamic]
        names = [n for n in names if VAR_NAME_RE.match(n)]
        array = name != "read" or o.has("-A")
        if o.value("-a") is not None:
            names, array = [n for n in [o.value("-a").value] if VAR_NAME_RE.match(n)], True
        names = names or ["REPLY" if name == "read" else "MAPFILE"]
        callback = o.value("-C") if name != "read" else None
        if callback is not None:            # `mapfile -C '<command>' -c 1`: run for each line
            if callback.dynamic:
                self.opaque("`%s -C` runs a command built at run time" % name, callback.raw)
            else:
                self.analyze_text(callback.value, state.copy(), depth + 1)
        fd = o.value("-u")
        src = self.descriptors(seg, state).get("0" if fd is None else fd.value)
        text = self.source_text(src, state)
        if text is None or o.unknown or o.dynamic or o.has("-n", "-N", "-k", "-q"):
            hinted = src is not None and (self.feeds_protected(src, state) or
                                          bool(text and PROTECTED_FEED_RE.search(text)))
            for n in names:
                state.assign(n, [], lost=True)
                if hinted:
                    state.hints.add(n)
            return
        glob = src.fed is not None and any(w.glob for w in src.fed[1].args)
        delim = o.value("-d")
        if delim is None:
            items = text.split("\n")
        else:
            items = [text] if delim.dynamic or not delim.value else text.split(delim.value[0])
        items = [i for i in items if i]
        looped = any(b in ("while", "until", "for") for b in state.blocks) or seg.outer is not None
        if name == "read" and not looped:
            items = items[:1]
        if len(items) > FEED_LINES_MAX:
            for n in names:
                state.assign(n, [], lost=True)
                if PROTECTED_FEED_RE.search(text):
                    state.hints.add(n)
            return
        ifs = inv.pre.values.get("IFS") if inv.pre is not None and "IFS" in inv.pre.assigns else static_word(" \t")
        for line in items:
            if name == "read" and not o.has("-r"):
                line = re.sub(r"\\(.)", r"\1", line)
            if name != "read" or ifs is None or ifs.dynamic:
                fields = [line]
            elif not ifs.value:
                fields = [line]                     # `IFS= read -r f`: the line as it is
            else:
                blanks = not ifs.value.strip()
                sep = "[%s]%s" % (re.escape(ifs.value), "+" if blanks else "")
                line = line.strip() if blanks else line
                fields = re.split(sep, line) if array else re.split(sep, line, maxsplit=len(names) - 1) \
                    if len(names) > 1 else [line]
            for k, f in enumerate(fields):
                w = static_word(f)
                w.glob = glob
                state.assign(names[0] if array else names[min(k, len(names) - 1)], [w])

    def loop_words(self, words, state):
        """The words `for x in …` goes through: an array or a list the call itself filled
        (`"${files[@]}"`, `$LIST`) given as its values. None when one cannot be told."""
        out = []
        for w in words:
            if not w.dynamic:
                out.append(w)
                continue
            m = ARRAY_REF_RE.match(w.raw) if not w.substs else None
            vals = state.vars.get(m.group(1) or m.group(2)) if m else None
            if vals:
                for v, g in sorted(vals):
                    for part in (v.split() if w.split else [v]):
                        nw = static_word(part)
                        nw.glob = g
                        out.append(nw)
                continue
            known = self.known_words(w, state)
            if known is None:
                return None
            out += known
        return out

    def word_hinted(self, w, state):
        """May a word of a `for` list name a file the gate depends on: a variable that does, or
        a command that lists some (`for f in $(find .claude -name '*.json')`)?"""
        return self.uses_hint(w, state) or any(
            self.feeds_protected(Source(w.raw, segs=segs), state) for segs in w.substs if segs)

    def uses_hint(self, w, state):
        """Is `w` built from a variable that may hold the name of a file the gate depends on —
        the whole path, or its end (`"./$f"`)? `"/tmp/x/$f"` is a file somewhere else."""
        if not state.hints or w.head.strip("./\\"):
            return False
        names = [n for n in VAR_USE_RE.findall(w.raw) if n not in ("PWD", "CLAUDE_PROJECT_DIR")]
        return bool(names) and names[0] in state.hints

    # -- what lists files the gate depends on -------------------------------------------
    def feeds_protected(self, src, state):
        """Do the lines of `src` name files the gate depends on, as far as the commands that
        print them say? A search for text (`grep -rl 'settings.json' src`) names none."""
        chain = []
        if src.segs:
            chain = [(s, PlainInv(s)) for s in src.segs]
        elif src.fed is not None:
            prev, inv = src.fed[0], src.fed[1]
            while prev is not None and inv is not None:
                chain.insert(0, (prev, inv))
                more = getattr(prev, "fed", None)
                prev, inv = (more[0], more[1]) if more else (None, None)
        if not chain:
            return False
        first = chain[0][1]
        for _seg, inv in chain[1:]:
            if inv.name in GREPS:
                vals = [w.value for w in inv.args]
                pats = [v for v in vals if not v.startswith("-")]
                if any(re.match(r"^-[a-zA-Z]*v", v) or v == "--invert-match" for v in vals):
                    continue
                return any(PROTECTED_FEED_RE.search(re.sub(r"\\(.)", r"\1", p)) for p in pats)
            if inv.name not in PASS_ON:
                return False
        args = list(first.args)
        if first.name == "find":
            starts = []
            for w in args:
                if not w.dynamic and w.value[:1] in ("-", "(", "!"):
                    break
                starts.append(w)
            # (a list of the whole project, `find . -name '*.json'`, is an ordinary one)
            if not PROTECTED_FEED_RE.search(getattr(chain[0][0], "text", "")) and \
                    not self.lists_protected(starts, state):
                return False
            n = len(self.findings)
            keep, self.ctx.owner = self.ctx.owner, None
            try:
                self.find_targets([w for w in args if w.dynamic or not w.value.startswith("-print")]
                                  + [static_word("-delete")], state, False)
                return len(self.findings) > n
            finally:
                self.ctx.owner = keep
                del self.findings[n:]
        if first.name in GREPS:
            pos = [w for w in args if w.dynamic or not w.value.startswith("-")]
            only = re.findall(r"(?:--include[= ]|(?<!\S)(?:-g|--glob|--iglob)[= ]?)(\S+)",
                              " ".join(w.value for w in args))
            if only and not any(fnmatch.fnmatch(os.path.basename(p), os.path.basename(pat))
                                for pat in only for p in self.ctx.delete_protected):
                return False                # (`grep -rl x .claude --include='*.md'`)
            args = pos[1:]
        elif first.name == "git":
            args = args[1:]
        elif first.name not in LISTERS:
            return False
        return self.lists_protected(args, state)

    def lists_protected(self, words, state):
        """Does one of `words` name a file the gate depends on, or the folder that holds some
        (not the project itself: a list of the whole project is an ordinary one)?"""
        for w in words:
            if w.dynamic and self.known_words(w, state) is None:
                continue
            if not w.dynamic and (w.value.startswith("-") or not w.value):
                continue
            if self.classify_path(w, state, "delete") not in ("protected", "core"):
                continue
            p = self.core_place(w, state, False)
            if p and p != "suspect" and any(self.ctx.under(r, p) for r in self.ctx.roots):
                continue
            return True
        return False
