"""`PsCmdlets`: what each PowerShell cmdlet that touches files, folders, variables or programs
amounts to in the canonical text (powershell.py), and the line of `cmd /c`.

A method `c_<verb>_<noun>` takes the bound parameters, the call, what the pipe brings (None: no pipe)
and whether a command stands before it; it returns (the command it is, its output, whether it stands
apart from that pipeline).
"""

import re

from .pstables import PS_PURE_METHODS, PS_TOOLS
from .psvalues import (
    ps_glob_word, ps_item, ps_joined, ps_list, ps_parent, ps_path, ps_quote, ps_split_args, ps_text, ps_unknown, PS_WILD,
    ps_word, PsFiles, PsGap, PsText, PsVal,
)

PS_SCRIPT_RE = re.compile(r"\.(ps1|psm1)\Z", re.I)
CMD_BUILTIN_RE = re.compile(r"^(del|erase|rd|rmdir|copy|move|rename|ren|mkdir|md|type|echo|chdir|cd|pushd|popd|set|call|"
                            r"start|rem|cls|exit|ver|vol|title|dir|mklink|if|for|path|prompt|goto|setlocal|endlocal|"
                            r"assoc|ftype|date|time|verify|pause|color|break)(?=[\s/\\.,;=(:]|\Z)", re.I)
CMD_SILENT = {"rem", "cls", "exit", "ver", "vol", "title", "prompt", "setlocal", "endlocal", "verify", "pause", "color",
              "break", "popd", "date", "time"}


def ps_resplit(parts):
    """The words a Windows program finds in a command line made of texts and gaps."""
    gaps, line = [], ""
    for p in parts:
        if isinstance(p, str):
            line += p.replace("\x01", "").replace("\x02", "")
        else:
            gaps.append(p)
            line += "\x01%d\x02" % (len(gaps) - 1)
    return [PsText([p if k % 2 == 0 else gaps[int(p)] for k, p in enumerate(re.split("\x01([0-9]+)\x02", w))], True)
            for w in ps_split_args(line)]


class PsCmdlets(object):
    # -- files ---------------------------------------------------------------------------------
    def label_of(self, via):
        return via.strip("`")

    def path_words(self, val, literal, node=None, what=None):
        """The words of the files a value names (`what`: they are written — what cannot be worked
        out is a note). [(word, soft)] becomes plain words for a reader."""
        out = []
        for item in val.items:
            self.sized(item)
            f = item.files
            if f is not None:
                out += self.files_words(f)[0]
                continue
            kind, p = ps_path(item, self.drives, literal)
            if kind == "file":
                out += self.wild_words(p, literal)
            elif kind == "null":
                out.append("/dev/null")
            else:
                out.append(self.word(item))
        return out

    def wild_words(self, p, literal):
        """A path that may hold wildcards: PowerShell's match a name that starts with a dot too."""
        if literal or not any(isinstance(x, str) and PS_WILD & set(x) for x in p.parts):
            return [self.word(p)]
        parts = [re.sub(r"`(.)", r"\1", x) if isinstance(x, str) else x for x in p.parts]
        at = [(k, m.start()) for k, x in enumerate(parts) if isinstance(x, str) for m in re.finditer(r"[^/]+", x)
              if m.group()[0] in PS_WILD and (m.start() or not k)]
        out = []
        for pick in range(2 ** len(at)) if len(at) < 4 else [0] + [2 ** k for k in range(len(at))] + [2 ** len(at) - 1]:
            new = list(parts)
            for j, (k, i) in reversed(list(enumerate(at))):
                if pick >> j & 1:       # (`*` ⇒ `.*`; `?x` and `[…]x` ⇒ `*x`)
                    x = new[k]
                    rest = re.sub(r"^(?:\?|\[[^/\]]*\]?)", "", x[i:])
                    new[k] = x[:i] + "." + x[i:] if x[i] == "*" else x[:i] + ".*" + rest
            out.append(self.word(PsText(new), True))
        return list(dict.fromkeys(out))

    def files_words(self, f):
        """(words, whether a word is a folder to search) of the files `Get-ChildItem` gives."""
        kind, root = ps_path(f.root, self.drives)
        if kind != "file":
            return ['"$ps_x"'], False
        t = root.text
        if t is None:
            return ([self.word(root)], True) if f.deep else (self.wild_words(PsText(root.parts + ["/" + f.pattern]), False), False)
        t = t.rstrip("/") or "/"
        if f.deep:
            return [ps_glob_word(t) if PS_WILD & set(t) else ps_quote(t)], True
        return self.wild_words(PsText([t.rstrip("/") + "/" + f.pattern]), False), False

    def file_words(self, val, literal, make, node, via, name=None):
        """Says `make(words)` for the files `val` names. Returns the other places it names:
        [(provider, name)]."""
        label = self.label_of(via)
        others = []
        items = val.among or list(val.items)
        if val.many and (not items or val.known):
            items.append(PsText([PsGap(val.computed)]))
        _, cname, cwords = self.said_as if self.said_as and self.said_as[0] == label else (None, None, ())

        def say(text, soft=False):
            self.say(text, node, label, cname, cwords, soft)
        for item in items:
            self.sized(item)
            f = item.files
            if f is not None:
                words, search = self.files_words(f)
                if search:
                    kinds = {"f": " -type f", "d": " -type d"}.get(f.only, "")
                    names = "" if f.pattern == "*" else " -name " + ps_quote(f.pattern)
                    say("find %s%s%s -exec %s ';'" % (words[0], kinds, names, make("{}")), f.filtered)
                else:
                    say(make(" ".join(words)), f.filtered or f.only is not None)
                continue
            kind, p = ps_path(item, self.drives, literal)
            if kind == "null":
                continue
            if kind == "unknown":
                self.note("%s names a place on a drive the gate does not know" % via, node)
                continue
            if kind != "file":
                others.append((kind, p))
                continue
            if any(g.computed for g in p.gaps):
                self.note("%s works on a file whose name is computed at run time" % via, node)
            say(make(" ".join(self.wild_words(p, literal))))
            if any(g.unset for g in p.gaps):
                q = p.without_unset()
                if q.parts:
                    say(make(" ".join(self.wild_words(q, literal))))
        return others

    def write_file(self, val, content, via, node, literal=False, append=False):
        """A file is given `content` (a PsVal)."""
        if content is not None and content.known and not content.alts:
            text = "\n".join(i.text for i in content.items)
            say = ("printf '%s\\n' " if "\\" in text else "echo ") + ps_quote(text) if "\0" not in text else "echo"
        else:
            item = PsText(ps_joined(content, "\n")) if content is not None and content.items else PsText([PsGap()])
            say = "echo " + self.word(item)
        op = ">>" if append else ">"
        self.wrote.update(self.path_words(val, literal))

        def make(words):
            if words == "{}":
                return "tee {}"
            one = words.split(" ")
            return "%s %s %s" % (say, op, words) if len(one) == 1 or "'" in words else "tee " + words
        for kind, p in self.file_words(val, literal, make, node, via):
            t = p.text
            if t is None:
                self.note("%s writes a place named at run time" % via, node)
            elif kind == "env":
                self.set_env(t, content if content is not None else ps_unknown(), node)
            elif kind == "function":
                self.define(t, content if content is not None else ps_unknown(), node)
            elif kind == "alias":
                self.name_alias(t, content if content is not None else ps_unknown(), node)
            elif kind == "variable":
                self.assign(t, content if content is not None else ps_unknown(), node)
            else:
                self.note("%s writes a place that is no file (%s)" % (via, kind), node)

    def targets(self, b, up, node, via):
        """(the paths a cmdlet works on, are they literal)."""
        if "literalpath" in b:
            return b["literalpath"], True
        v = b.val("path", "filepath")
        if v is None:
            v = up
        if v is None:
            self.note("%s without the file it works on" % via, node)
            return PsVal(), False
        return v, False

    def narrowed(self, val, b):
        """`-Filter`, `-Include`, `-Exclude` on the paths of a cmdlet."""
        if not any(k in b for k in ("filter", "include", "exclude")):
            return val
        out = []
        for i in val.items:
            f = i.files
            if f is None:
                t = i.text
                if t is not None and not PS_WILD & set(t):
                    out.append(i)
                    continue
                f = PsFiles(PsText([ps_parent(t)]) if t is not None else i, t.replace("\\", "/").rsplit("/", 1)[-1] if t else "*")
            masks = self.masks(b.val("filter", "include")) if "exclude" not in b else None
            out += [PsText([PsGap(files=f.narrowed(one if one != "*" else None, b.on("recurse")))]) for one in masks or ["*"]]
        return PsVal(out, val.many, "files")

    @staticmethod
    def masks(val):
        """The patterns of `-Include a,b`; None when they cannot be told."""
        return [i.text or "*" for i in val.items] if val is not None and val.known and val.items else None

    def file_call(self, how, args, via, node):
        """A static .NET method that writes, moves or deletes files. Its relative paths start from
        the folder PowerShell was started in."""
        for k, h in enumerate(how):
            if k >= len(args) or h == "-":
                continue
            v = args[k]
            if self.moved and any(not re.match(r"^([\\/]|[A-Za-z]:)", i.parts[0] if i.parts and isinstance(i.parts[0], str)
                                               else "/") for i in v.items):
                self.note("%s is given a relative path after a change of folder: .NET reads it from the folder "
                          "PowerShell started in" % via, node)
            if h in "wa":
                content = args[k + 1] if how in ("w", "a") and len(args) > k + 1 else ps_unknown()
                self.write_file(v, content if content.kind == "text" else ps_unknown(), via, node, True, h == "a")
                continue
            make = {"d": lambda w: "rm -f " + w, "D": lambda w: "rm -rf " + w, "m": lambda w: "mkdir -p " + w,
                    "c": lambda w: "chmod u+w " + w}.get(h)
            if h == "x":
                src = self.path_words(args[0], True) if args else []
                make = lambda w: "unzip %s -d %s" % (" ".join(src) or '"$ps_x"', w)
            elif h == "l":
                to = self.path_words(args[1], True) if len(args) > 1 else []
                make = lambda w: "ln -s %s %s" % (" ".join(to) or '"$ps_x"', w)
            if self.file_words(v, True, make, node, via):
                self.note("%s works on a place that is no file" % via, node)

    # -- reading ---------------------------------------------------------------------------------
    def entry(self, text, node, label=None):
        _, name, words = self.said_as
        return [self.cmd(text, node, label, name, words)]

    def c_get_content(self, b, node, up, piped):
        val, literal = self.targets(b, up, node, "`Get-Content`")
        if len(val.items) == 1 and val.items[0].text is not None:
            kind, p = ps_path(val.items[0], self.drives)
            if kind == "env" and p.text:
                return [], self.env_value(p.text), True
        words = self.path_words(val, literal) or ['"$ps_x"']
        return self.entry("cat " + " ".join(words), node), ps_unknown("text", many=True, computed=any(
            w in self.wrote for w in words)), up is not None

    def c_get_childitem(self, b, node, up, piped):
        val = b.val("literalpath", "path")
        fed = val is None and up is not None
        val = up if fed else val if val is not None else ps_text(".")
        pats = self.masks(b.val("filter", "include") or ps_text("*"))
        only = "f" if b.on("file") else "d" if b.on("directory") else None
        out, texts = [], []
        for i in val.items:
            kind, p = ps_path(i, self.drives) if i.files is None else ("file", i.files.root)
            if kind == "env":
                return self.entry("printenv", node), ps_unknown("object", many=True), fed
            if kind != "file":
                return [], ps_unknown("object", many=True), fed
            t, masks = p.text, pats or ["*"]
            deep = b.on("recurse") or "depth" in b
            odd = pats is None or "exclude" in b or "attributes" in b
            if t is not None and PS_WILD & set(t.rsplit("/", 1)[-1]) and "literalpath" not in b:
                last = t.rsplit("/", 1)[-1]
                p = PsText([t[:len(t) - len(last)] or "."])
                masks, odd = ([last] if masks == ["*"] else masks), odd or masks != ["*"]
            elif t is not None and not deep and t.rsplit("/", 1)[-1] not in ("", ".", ".."):
                out.append(p)                   # (of a file, it gives the file)
            root = " ".join(self.wild_words(p, "literalpath" in b))
            for mask in masks:
                out.append(PsText([PsGap(files=PsFiles(p, mask, deep, odd, only))]))
                texts.append("find %s%s%s" % (root, " -type " + only if only else "", " -name " + ps_quote(mask) if mask != "*" else "")
                             if deep or only else "ls " + " ".join(self.wild_words(PsText([p.text.rstrip("/") + "/" + mask]), False)
                                                               if mask != "*" and p.text else [root]))
        for t in texts[:-1]:
            self.put(self.entry(t, node))
        found = PsVal(out, True, "files") if out else ps_unknown("files", many=True, computed=val.computed)
        if b.on("name") and not (len(val.items) == 1 and val.items[0].text in (".", "./")):
            found = ps_unknown(many=True)       # (names, without the folder)
        return self.entry(texts[-1], node) if texts else [], found, fed

    def c_get_item(self, b, node, up, piped):
        val = b.val("literalpath", "path")
        val = val if val is not None else up if up is not None else ps_text(".")
        out = []
        for i in val.items:
            kind, p = ps_path(i, self.drives) if i.files is None else ("file", i)
            if kind == "env" and p.text:
                v = self.env_value(p.text)
                return [], PsVal([PsText([PsGap()])], kind="table", table={"value": v, "name": ps_text(p.text)}), True
            t = i.text
            if kind == "file" and t is not None and PS_WILD & set(t) and "literalpath" not in b:
                t = p.text
                last = t.rsplit("/", 1)[-1]
                out.append(PsText([PsGap(files=PsFiles(PsText([t[:len(t) - len(last)] or "."]), last))]))
            else:
                out.append(i)
        return [], PsVal(out, val.many, "files"), up is not None

    c_resolve_path = c_convert_path = c_get_item

    def c_join_path(self, b, node, up, piped):
        base = b.val("path")
        base = base if base is not None else up if up is not None else PsVal()
        more = [v for v in [b.val("childpath"), b.val("additionalchildpath")] + b.rest if v is not None]
        out = list(base.items)
        for m in more:
            if m.many or not m.items:
                out = [PsText(i.parts + ["/", PsGap(m.computed)]) for i in out]
                continue
            out = [PsText(i.parts + ["/"] + c.parts) for i in out for c in m.items]
        fixed = []
        for i in out:
            parts = [re.sub(r"[\\/]{2,}", lambda m: "/" if "/" in m.group() else m.group(), p) if isinstance(p, str) else p for p in i.parts]
            fixed.append(PsText(parts))
        return [], PsVal(fixed, base.many, "text"), up is not None

    def c_split_path(self, b, node, up, piped):
        val = b.val("literalpath", "path")
        val = PsVal((val if val is not None else up if up is not None else ps_unknown()).items, False, "files")
        what = next((k for k in ("leaf", "leafbase", "extension") if b.on(k)), "parent")
        if any(b.on(k) for k in ("qualifier", "noqualifier", "isabsolute")):
            return [], ps_unknown(computed=val.known), up is not None
        return [], self.property(val, {"leaf": "name", "leafbase": "basename", "extension": "extension"}.get(what, "directoryname")), \
            up is not None

    def c_test_path(self, b, node, up, piped):
        val = b.val("literalpath", "path")
        words = self.path_words(val if val is not None else up if up is not None else ps_unknown(), "literalpath" in b)
        for w in words[1:]:
            self.put(self.entry("test -e " + w, node))
        return self.entry("test -e " + words[0], node) if words else [], ps_unknown(), up is not None

    def c_select_string(self, b, node, up, piped):
        pat = b.val("pattern")
        words = ["-e " + self.word(i) for i in (pat.items if pat is not None else ())]
        val = b.val("literalpath", "path")
        apart = False
        if val is None and up is not None and up.kind == "files":
            val, apart = up, True
        if val is not None:
            words += self.path_words(val, "literalpath" in b) or ['"$ps_x"']
        return self.entry(" ".join(["grep"] + words), node), ps_unknown("text", many=True, computed=(
            val is None and up is not None and up.known and bool(up.items))), apart

    def c_write_output(self, b, node, up, piped):
        vals = [v for v in [b.val("inputobject")] + b.rest if v is not None]
        val = ps_list(vals) if vals else up if up is not None else PsVal()
        if not vals and up is not None:
            return (self.entry("cat", node) if piped else []), up if up.alts or not any(i.val is not None for i in up.items) else ps_list(
                [PsVal()] + [ps_item(i, up.kind) for i in up.items]), False
        return self.entry(self.feeder(val) if val.known else "echo " + self.word(PsText(ps_joined(val, "\n"))), node), val, False

    def c_write_host(self, b, node, up, piped):
        vals = [v for v in [b.val("object")] + b.rest if v is not None]
        if not vals:
            return (self.entry("cat", node) if piped else []), PsVal(), False
        return self.entry(self.feeder(ps_list(vals)), node), PsVal(), False

    def c_out_null(self, b, node, up, piped):
        return (self.entry("cat", node) if piped else []), PsVal(), False

    def c_select_object(self, b, node, up, piped):
        prop = b.val("expandproperty")
        for v in b.values():
            if v.block:
                self.over(up if up is not None else ps_unknown("object"), self.current,
                          lambda v=v: self.run_code(v.block, [], node, here=True), v.block[0])
        entry = self.entry("cat", node) if piped else []
        val = up if up is not None else ps_unknown("object", many=True)
        if prop is not None:
            t = prop.text
            if val.table is not None and t is not None:
                return entry, val.table.get(t.lower(), ps_unknown()), False
            return entry, self.property(val, t.lower()) if t else ps_unknown("object", many=True), False
        if "property" in b and val.kind != "files" and not (b["property"].text or "").strip() == "*":
            return entry, ps_unknown("object", many=True), False
        if val.table is not None:           # (`select *` makes another object)
            val = PsVal(val.items, val.many, val.kind, dict(val.table), val.block, val.inner, val.listed)
        return entry, self.selected(val, b), False

    def selected(self, val, b):
        """`-First`, `-Last`, `-Skip`, `-Index`, `-Unique`: the items, when it is told by the text."""
        how = {k: b[k] for k in ("first", "last", "skip", "skiplast", "skipindex", "index", "unique") if k in b}
        if not how:
            return val
        ks = {k: [self.number(i.text) for i in v.items] for k, v in how.items()}
        n = {k: v[0] if len(v) == 1 and not how[k].many and v[0] is not None and v[0] >= 0 else None for k, v in ks.items()}
        if not val.counted or val.alts or val.table is not None or val.block or val.kind == "files" or \
                any(i.val is not None and (i.val.many or not i.val.items) for i in val.items):      # (nothing, as an item, is not piped)
            return self.fewer(val)
        it = val.items
        if set(how) == {"unique"} and b.on("unique") and val.known and not any(i.num or i.val is not None for i in it):
            it = [i for k, i in enumerate(it) if i.text not in [x.text for x in it[:k]]]
        elif set(how) <= {"first", "skip"} and None not in n.values():
            it = it[n.get("skip", 0):]
            it = it[:n["first"]] if "first" in n else it
        elif set(how) == {"last"} and n["last"] is not None:
            it = it[max(len(it) - n["last"], 0):]
        elif set(how) == {"skiplast"} and n["skiplast"] is not None:
            it = it[:max(len(it) - n["skiplast"], 0)]
        elif set(how) == {"index"} and None not in ks["index"] and not how["index"].many:
            it = [i for k, i in enumerate(it) if k in ks["index"]]
        else:
            return self.fewer(val)
        return PsVal(it, kind=val.kind, inner=val.inner, listed=True)

    def c_where_object(self, args, node, up, piped):
        """The filter is run on what comes in; the files it may let through stay all of them, but
        for a name the filter spells."""
        val = up if up is not None else ps_unknown("object")
        entry = self.entry("cat", node) if piped else []
        prop, op, right = None, None, None
        if len(args) == 3 and args[0].k == "str" and args[1].k == "param" and args[1].a is None:       # (`? Name -eq x`)
            prop, op, right = args[0].v.lower(), args[1].v.lower(), args[2]
        for a in args:
            x = a.a if a.k == "param" else a
            if x is None:
                continue
            v = self.ev(x)
            self.run_inner(v, a)
            if v.block:
                self.over(val, self.current, lambda v=v: self.run_code(v.block, [], node, here=True), v.block[0])
                b = v.block[0].v
                test = b[0].a if len(b) == 1 and b[0].k == "expr" else None
                if test is not None and test.k == "bin" and test.a.k == "mem" and test.a.a.k == "var" and test.a.b.k == "str":
                    prop, op, right = test.a.b.v.lower(), test.v, test.b
        if val.kind == "files" and any(i.files for i in val.items):
            while right is not None and right.k in ("paren", "arr") and right.v is not None and len(right.v.v or ()) == 1:
                right = right.v.v[0].a if right.k == "arr" else right.v.a
            texts = [x.v if x.k == "str" else None for x in ([] if right is None else right.v if right.k == "array" else [right])]
            names = [None]
            if texts and None not in texts and (op in ("eq", "ieq", "like", "ilike") and len(texts) == 1 or op in ("in", "iin")) and \
                    prop in ("name", "extension"):
                names = ["*" + t if prop == "extension" else t for t in texts]
            val = PsVal([w for i in val.items for w in ([PsText([PsGap(files=i.files.narrowed(x))]) for x in names] if i.files else [i])],
                        val.many, "files")
        return entry, self.fewer(val), False

    def c_foreach_object(self, b, node, up, piped):
        val = up if up is not None else b.val("inputobject") or ps_unknown("object")
        outs = []
        todo = [v for v in [b.val("process"), b.val("parallel")] + b.rest + [b.val("remainingscripts")] if v is not None]
        begin, end = b.val("begin"), b.val("end")
        if begin is None and len(todo) > 1 and all(v.block for v in todo):
            begin = todo.pop(0)
            end = todo.pop() if end is None and len(todo) > 1 else end
        for v in [begin] + todo + [end]:
            if v is None:
                continue
            if v.block and (v is begin or v is end):
                outs.append(self.run_code(v.block, [], node, here=True))
                continue
            if v.block:
                outs.append(self.per_item(val, v.block, node))
                if "parallel" in b and len(outs[-1].items) > 1:
                    outs[-1] = self.doubtful(outs[-1])      # (in any order)
                continue
            t = (v.text or "").lower()
            if v is b.val("process") and t:
                if t in PS_PURE_METHODS and "argumentlist" in b or t in ("tostring", "trim", "toupper", "tolower"):
                    outs.append(ps_unknown(many=True))
                elif re.match(r"^(delete|kill|start|stop|moveto|copyto|create\w*|open\w*|append\w*|encrypt|decrypt|replace|invoke"
                              r"|refresh|close|dispose|save|set\w*)\Z", t):
                    self.note("`ForEach-Object %s` calls a method the gate does not follow" % v.text, node)
                else:
                    outs.append(self.property(val, t))
            elif v.items or v.many:
                self.note("`ForEach-Object` runs what is computed at run time", node)
        if "membername" in b:
            self.note("`ForEach-Object -MemberName` calls a method the gate does not follow", node)
        return [], self.flowed(outs), True

    # -- writing -----------------------------------------------------------------------------------
    def c_set_content(self, b, node, up, piped, append=False, via="`Set-Content`"):
        paths = b.val("literalpath", "path")
        if paths is None:
            self.note("%s without the file it works on" % via, node)
            return [], PsVal(), True
        content = b.val("value", "inputobject")
        self.write_file(self.narrowed(paths, b), content if content is not None else up, via, node, "literalpath" in b, append)
        return [], PsVal(), True

    def c_add_content(self, b, node, up, piped):
        return self.c_set_content(b, node, up, piped, True, "`Add-Content`")

    def c_out_file(self, b, node, up, piped):
        b["path"] = b.val("path", "filepath") or PsVal()
        return self.c_set_content(b, node, up, piped, b.on("append"), "`Out-File`")

    def c_tee_object(self, b, node, up, piped):
        paths = b.val("literalpath", "path", "filepath")
        if paths is not None:
            self.write_file(paths, up, "`Tee-Object`", node, "literalpath" in b, b.on("append"))
        return (self.entry("cat", node) if piped else []), up if up is not None else ps_unknown(many=True), False

    def c_clear_content(self, b, node, up, piped):
        val, literal = self.targets(b, up, node, "`Clear-Content`")
        if self.file_words(self.narrowed(val, b), literal, lambda w: "truncate -s 0 " + w, node, "`Clear-Content`"):
            self.note("`Clear-Content` empties a place that is no file", node)
        return [], PsVal(), True

    def c_clear_item(self, b, node, up, piped):
        val, literal = self.targets(b, up, node, "`Clear-Item`")
        return self.drop(self.file_words(val, literal, lambda w: "truncate -s 0 " + w, node, "`Clear-Item`"), node, "`Clear-Item`")

    def drop(self, others, node, via):
        """Items of other providers a cmdlet removes or empties."""
        for kind, p in others:
            t = p.text
            if kind == "env" and t and not PS_WILD & set(t):
                self.set_env(t, PsVal(), node)
            elif kind == "function" and t:
                self.functions.pop(t.lower(), None)
            elif kind == "alias" and t:
                self.aliases.pop(t.lower(), None)
            elif kind == "variable" and t:
                self.scopes[-1][t.lower()] = PsVal()
            else:
                self.note("%s works on a place that is no file (%s)" % (via, kind), node)
        return [], PsVal(), True

    def c_remove_item(self, b, node, up, piped):
        flags = ("-r " if b.on("recurse") else "") + ("-f " if b.on("force") else "")
        make = lambda w: "rm " + flags + w
        if "path" not in b and "literalpath" not in b and up is not None and up.kind != "files" and not up.known and piped:
            # what a command prints names the files: as `| xargs rm`
            return self.entry("xargs rm " + flags.strip(), node, "Remove-Item"), PsVal(), False
        val, literal = self.targets(b, up, node, "`Remove-Item`")
        return self.drop(self.file_words(self.narrowed(val, b), literal, make, node, "`Remove-Item`"), node, "`Remove-Item`")

    def one_path(self, val, node, via):
        """The word of a destination: one place, a file or a folder."""
        item = val.one if val is not None else PsText(["."])
        if item is None:
            self.note("%s to a place the gate cannot read" % via, node)
            return '"$ps_x"'
        if item.files is not None:
            return self.files_words(item.files)[0][0]
        kind, p = ps_path(item, self.drives)
        if kind == "null":
            return "/dev/null"
        if kind != "file" or any(g.computed for g in p.gaps):
            self.note("%s to a place %s" % (via, "that is no file the gate knows" if kind != "file" else "computed at run time"), node)
        return ps_word(p)

    def c_copy_item(self, b, node, up, piped):
        if "tosession" in b or "fromsession" in b:
            self.note("`Copy-Item` copies from or to another machine", node)
        val, literal = self.targets(b, up, node, "`Copy-Item`")
        to = self.one_path(b.val("destination"), node, "`Copy-Item`")
        flag = "-r " if b.on("recurse") else ""
        for kind, p in self.file_words(self.narrowed(val, b), literal, lambda w: "cp %s%s %s" % (flag, w, to), node, "`Copy-Item`"):
            if kind not in ("env", "variable"):
                self.note("`Copy-Item` copies a place that is no file (%s)" % kind, node)
            self.note("`Copy-Item` gives a value of `%s:` to another name" % kind, node)
        return [], PsVal(), True

    def c_move_item(self, b, node, up, piped):
        val, literal = self.targets(b, up, node, "`Move-Item`")
        to = self.one_path(b.val("destination"), node, "`Move-Item`")
        if self.file_words(self.narrowed(val, b), literal, lambda w: "mv %s %s" % (w, to), node, "`Move-Item`"):
            self.note("`Move-Item` moves a place that is no file", node)
        return [], PsVal(), True

    def c_rename_item(self, b, node, up, piped):
        val, literal = self.targets(b, up, node, "`Rename-Item`")
        new = b.val("newname") or ps_unknown()
        for i in val.items:
            v = new
            if new.block:
                self.current(PsVal([i], kind="files"))
                v = self.block(new.block[0])
            # (a name computed from the file's own: whatever it is, the file stays in its folder)
            name = v.one or PsText([PsGap()])
            name = PsText([PsGap()]) if any(g.computed for g in name.gaps) else name
            t = i.text
            if name.text is not None and re.search(r"[\\/]", name.text):
                to = name
            elif t is not None:
                to = PsText([ps_parent(t), "/"] + name.parts)
            elif i.files is not None and not i.files.deep:
                to = PsText(i.files.root.parts + ["/"] + name.parts)
            else:
                to = PsText([PsGap(), "/"] + name.parts)
            to = self.one_path(PsVal([to]), node, "`Rename-Item`")
            if self.file_words(PsVal([i], kind=val.kind), literal, lambda w: "mv %s %s" % (w, to), node, "`Rename-Item`"):
                self.note("`Rename-Item` renames a place that is no file", node)
        if not val.items:
            self.file_words(val, literal, lambda w: 'mv %s "$ps_x"' % w, node, "`Rename-Item`")
        return [], PsVal(), True

    def c_invoke_item(self, b, node, up, piped):
        """Opens a page or a picture; a program or a script, it runs."""
        val, literal = self.targets(b, up, node, "`Invoke-Item`")
        if not all(i.text is not None and re.search(r"(?i)([\\/]|(\A|[\\/])[\w-]+|\.(html?|png|jpe?g|gif|svg|pdf|md|txt|json|csv|log))\Z", i.text)
                   for i in val.items):
            self.note("`Invoke-Item` opens a file with its program", node)
        self.file_words(val, literal, lambda w: "open " + w, node, "`Invoke-Item`")
        return [], PsVal(), True

    def c_add_type(self, b, node, up, piped):
        """`-AssemblyName System.Web` loads a part of .NET; the rest compiles code."""
        v = b.val("assemblyname")
        if v is None or not v.known or set(b) - {"assemblyname", "passthru"} or not all(
                re.match(r"(?i)(System|Microsoft|Windows|Presentation|UIAutomation)[\w.]*\Z", i.text) for i in v.items):
            self.note("`Add-Type` compiles or loads code", node)
        return [], ps_unknown("object"), False

    def c_new_item(self, b, node, up, piped, folder=False, via="`New-Item`"):
        base, name = b.val("path"), b.val("name")
        if base is None and name is None:
            self.note("%s without the item it makes" % via, node)
            return [], PsVal(), True
        if name is not None:
            base = PsVal([PsText((i.parts + ["/"] if base is not None else []) + n.parts)
                          for i in (base.items if base is not None else [PsText([])]) for n in name.items], name.many)
        value = b.val("value")
        kind = b.val("itemtype")
        kind = "directory" if folder else (kind.text or "?").lower() if kind is not None else "file"
        if kind in ("symboliclink", "junction", "hardlink") or "link" in kind:
            to = self.path_words(value, True) if value is not None else []
            make = lambda w: "ln %s%s %s" % ("" if kind == "hardlink" else "-s ", " ".join(to) or '"$ps_x"', w)
        elif "directory".startswith(kind) or kind == "container":
            make = lambda w: "mkdir -p " + w
        else:
            self.write_file(base, value if value is not None else PsVal(), via, node, True, True)
            return [], PsVal(base.items, kind="files"), True
        if self.file_words(base, True, make, node, via):
            self.note("%s makes a place that is no file" % via, node)
        return [], PsVal(base.items, kind="files"), True

    def c_mkdir(self, b, node, up, piped):
        for v in b.rest:
            self.file_words(v, True, lambda w: "mkdir -p " + w, node, "`mkdir`")
        return self.c_new_item(b, node, up, piped, True, "`mkdir`")

    def c_set_item(self, b, node, up, piped):
        val, literal = self.targets(b, None, node, "`Set-Item`")
        self.write_file(val, b.val("value") or up, "`Set-Item`", node, literal)
        return [], PsVal(), True

    def c_set_itemproperty(self, b, node, up, piped):
        via = "`%s`" % self.said_as[0]
        val, literal = self.targets(b, up, node, via)
        if self.file_words(val, literal, lambda w: "chmod u+w " + w, node, via):
            self.note("%s changes a place that is no file (the registry, …)" % via, node)
        return [], PsVal(), True

    c_new_itemproperty = c_remove_itemproperty = c_clear_itemproperty = c_copy_itemproperty = c_move_itemproperty = \
        c_rename_itemproperty = c_set_acl = c_set_itemproperty

    def c_expand_archive(self, b, node, up, piped):
        val, literal = self.targets(b, up, node, "`Expand-Archive`")
        src = " ".join(self.path_words(val, literal)) or '"$ps_x"'
        to = b.val("destinationpath")
        if to is None:
            t = val.text
            to = ps_text("./" + re.sub(r"\.zip\Z", "", t.replace("\\", "/").rsplit("/", 1)[-1], flags=re.I)) if t else ps_text(".")
        self.file_words(to, True, lambda w: "unzip %s -d %s" % (src, w), node, "`Expand-Archive`")
        return [], PsVal(), True

    def c_invoke_webrequest(self, b, node, up, piped):
        words = ["curl"]
        how = b.val("method", "custommethod")
        body = b.val("body", "form") or (up if up is not None and "uri" in b else None)
        if how is not None:
            words += ["-X", self.word(PsText([how.text.upper()])) if how.text else '"$ps_x"']
        heads = b.val("headers")
        if heads is not None and heads.table is not None:
            for k, v in sorted(heads.table.items()):
                words += ["-H", self.word(PsText([k + ": "] + ps_joined(v)))]
        if body is not None:
            words += ["-d", self.word(PsText(ps_joined(body))) if body.table is None else '"$ps_x"']
        if "infile" in b:
            words += ["-T"] + (self.path_words(b["infile"], True) or ['"$ps_x"'])[:1]
        for p in ("proxy", "unixsocket"):
            if p in b:
                words += ["-x", self.word(b[p].one or PsText([PsGap()]))]
        uri = b.val("uri") or up
        words += [self.word(i) for i in uri.items] if uri is not None and uri.items else ['"$ps_x"']
        if "outfile" in b:
            label = "`%s`" % self.said_as[0]
            text = " ".join(words)
            if self.file_words(b["outfile"], True, lambda w: "%s -o %s" % (text, w), node, label):
                self.note("%s writes a place that is no file" % label, node)
            return [], PsVal(), True
        return self.entry(" ".join(words), node), ps_unknown("text", many=True), up is not None

    c_invoke_restmethod = c_invoke_webrequest

    # -- where the call stands -------------------------------------------------------------------------
    def c_set_location(self, b, node, up, piped, verb="cd"):
        val = b.val("literalpath", "path")
        val = val if val is not None else up
        self.moved += 1
        if val is None:
            self.say(verb + (" ~" if "stackname" not in b else ' "$ps_x"'), node)
            return [], PsVal(), True
        item = val.one
        if item is None or item.text in ("-", "+") or item.files is not None:
            self.say(verb + ' "$ps_x"', node)
            return [], PsVal(), True
        kind, p = ps_path(item, self.drives, "literalpath" in b)
        if kind != "file":
            self.note("the call moves to a drive that is no folder", node)
            return [], PsVal(), True
        if any(g.computed for g in p.gaps):
            p = PsText([PsGap()])
        self.say("%s %s" % (verb, self.word(p, "literalpath" not in b)), node)
        return [], PsVal(p.parts and [p] or [], kind="files") if b.on("passthru") else PsVal(), True

    def c_push_location(self, b, node, up, piped):
        if b.val("literalpath", "path") is None and up is None:
            return [], PsVal(), True
        return self.c_set_location(b, node, up, piped, "pushd")

    def c_pop_location(self, b, node, up, piped):
        self.moved += 1
        self.say("popd", node)
        return [], PsVal(), True

    def c_get_location(self, b, node, up, piped):
        return self.entry("pwd", node), PsVal([PsText([PsGap(env="PWD")])], kind="files"), False

    def c_new_psdrive(self, b, node, up, piped):
        name, root, how = b.val("name"), b.val("root"), b.val("psprovider")
        if name is None or name.text is None or root is None or root.one is None or how is None or \
                (how.text or "").lower() != "filesystem" or root.computed:
            self.note("a drive of another kind, or one the gate cannot read", node)
            if name is not None and name.text:
                self.drives[name.text.lower()] = None
            return [], PsVal(), True
        item = root.one
        kind, p = ps_path(item, self.drives, True)
        if kind == "file" and p.text is not None and not re.match(r"^(/|[A-Za-z]:)", p.text):
            p = PsText([PsGap(env="PWD"), "/" + p.text])
        self.drives[name.text.lower()] = p if kind == "file" else None
        return [], PsVal(), True

    # -- variables, names ---------------------------------------------------------------------------------
    def c_set_variable(self, b, node, up, piped):
        name = b.val("name")
        val = b.val("value")
        val = val if val is not None else up if up is not None else PsVal()
        if name is None or not name.known:
            self.note("a variable named at run time", node)
            return [], PsVal(), True
        if "option" in b and (b["option"].text or "?").lower() != "none":
            self.note("a variable that keeps its value whatever is assigned to it", node)
        where = self.scope_of(b, node)
        for i in name.items:
            self.assign(where + i.text, val if not b.on("append") else ps_unknown(computed=True), node)
        return [], PsVal(), True

    c_new_variable = c_set_variable

    def scope_of(self, b, node):
        """`-Scope` of a variable or an alias, as the prefix that says the same."""
        t = (b["scope"].text or "?").lower() if "scope" in b else "local"
        if t not in ("global", "script", "local", "0"):
            self.note("a `-Scope` the gate does not follow", node)
        return "global:" if t in ("global", "script") else ""

    def c_get_variable(self, b, node, up, piped):
        t = b["name"].text if "name" in b else None
        if t is None or PS_WILD & set(t):
            return [], ps_unknown("object", many=True, computed="name" in b), True
        v = self.lookup(t)
        return [], v if b.on("valueonly") else PsVal([PsText([PsGap()])], kind="table", table={"value": v, "name": ps_text(t)}), True

    def c_clear_variable(self, args, node, up, piped):
        if len(self.scopes) > 1 and any(a.k == "param" and a.v.lower().startswith("s") for a in args):
            self.note("a `-Scope` the gate does not follow", node)
        for a in args:
            t = self.ev(a).text if a.k != "param" else None
            if t:
                self.scopes[-1][t.lower()] = PsVal()
        return [], PsVal(), True

    c_remove_variable = c_clear_variable

    def c_set_alias(self, b, node, up, piped):
        name, val = b.val("name"), b.val("value")
        if "option" in b:
            self.note("an alias that keeps its meaning whatever is assigned to it", node)
        self.name_alias(name.text if name is not None else None, val if val is not None else ps_unknown(), node,
                        bool(self.scope_of(b, node)))
        return [], PsVal(), True

    c_new_alias = c_set_alias

    def c_get_command(self, b, node, up, piped):
        v = b.val("name")
        if v is None or not v.known or any(PS_WILD & set(i.text) for i in v.items):
            return [], ps_unknown("object", many=True, computed=v is not None), up is not None
        return [], PsVal(v.items, kind="command"), up is not None

    def c_new_object(self, b, node, up, piped):
        if "comobject" in b:
            self.note("a COM object, which may start programs and write files", node)
            return [], ps_unknown("object", computed=True), True
        t = b["typename"].text if "typename" in b else None
        if t is None:
            self.note("an object of a type named at run time", node)
            return [], ps_unknown("object", computed=True), True
        if t.lower() in ("psobject", "pscustomobject", "management.automation.psobject"):
            return [], b.val("property") or ps_unknown("text"), True
        args = b.val("argumentlist")
        vals = [PsVal([i], kind=args.kind) for i in args.items] if args is not None and args.block is None else [args] if args else []
        return [], self.new_object(self.type_name(t), vals, node), True

    # -- running -----------------------------------------------------------------------------------------------
    def c_invoke_expression(self, b, node, up, piped):
        val = b.val("command")
        val = val if val is not None else up if up is not None else ps_unknown()
        if val.block:
            return [], self.run_code(val.block, [], node), True
        if val.known and len(val.items) > 1:
            out = [self.inner_text(PsVal([i]), node, "`Invoke-Expression`") for i in val.items]
            return [], out[-1], True
        return [], self.inner_text(val, node, "`Invoke-Expression`"), True

    def script_file(self, val, args, node):
        """A script run by its path."""
        for i in val.items:
            kind, p = ps_path(i, self.drives, True)
            words = [i2 for v in args for i2 in v.items]
            self.say(" ".join(["pwsh -File", self.word(p)] + [self.word(x) for x in words]), node)
            if p.text is None or kind != "file":
                self.note("a script named at run time is run", node)

    def c_invoke_command(self, b, node, up, piped):
        if any(k in b for k in ("computername", "session", "hostname", "vmname", "vmid", "containerid", "connectionuri")):
            self.note("`Invoke-Command` runs on another machine", node)
        args = b.val("argumentlist")
        vals = [ps_item(i, args.kind) for i in args.items] if args is not None else []
        if "filepath" in b:
            self.script_file(b["filepath"], vals, node)
        v = b.val("scriptblock")
        if v is None:
            return [], ps_unknown("object", many=True), True
        if v.block is None:
            self.note("`Invoke-Command` runs a block the gate cannot read", node)
            return [], ps_unknown("object", many=True), True
        return [], self.run_code(v.block, vals, node, up), True

    def c_start_job(self, b, node, up, piped):
        """A block in a process of its own."""
        self.r.flat = False
        self.raw("( ")
        snap = self.snapshot()
        if "workingdirectory" in b:
            self.say("cd " + self.one_path(b["workingdirectory"], node, "`Start-Job`"), node)
        for k in ("initializationscript", "scriptblock"):
            v = b.val(k)
            if v is not None and v.block:
                args = b.val("argumentlist")
                self.run_code(v.block, [ps_item(i, args.kind) for i in args.items] if args is not None else [], node, up)
            elif v is not None:
                self.note("a job runs a block the gate cannot read", node)
        f = b.val("filepath", "literalpath")
        if f is not None:
            self.script_file(f, [], node)
        self.restore(snap)
        self.raw(": ) ; ")
        return [], ps_unknown("object"), True

    c_start_threadjob = c_start_job

    def c_start_process(self, b, node, up, piped):
        for k, why in (("verb", "asks for another user's rights"), ("credential", "runs as another user"),
                       ("environment", "sets the environment of the program")):
            if k in b and not (k == "verb" and (b[k].text or "").lower() == "open"):
                self.note("`Start-Process` %s" % why, node)
        file = b.val("filepath")
        if file is None:
            self.note("`Start-Process` without its program", node)
            return [], ps_unknown("object"), True
        self.start_program(file, b.val("argumentlist") or PsVal(), b, node, "`Start-Process`")
        return [], ps_unknown("object"), True

    def start_program(self, file, args, b, node, via):
        """A program and the text of its arguments, which Windows splits again."""
        name = file.one
        if name is None or name.text is None or args.many or args.alts and self.pick is None:
            self.note("%s runs a program or arguments computed at run time" % via, node)
            return
        if re.match(r"^[a-z][a-z0-9+.-]+://", name.text, re.I):
            self.say("open " + self.word(name), node)
            return
        parts = []
        for i in args.items:
            parts += ([" "] if parts else []) + i.parts
        tail = ""
        for key, op in (("redirectstandardoutput", " > "), ("redirectstandarderror", " 2> ")):
            if b and key in b:
                tail += op + self.one_path(b[key], node, via)
        where = b.val("workingdirectory") if b else None
        if where is not None:
            self.r.flat = False
            self.raw("( ")
            self.say("cd " + self.one_path(where, node, via), node)
        entries, _, _ = self.native(PsText(name.parts), node, None, items=ps_resplit(parts))
        if entries and tail:
            entries = list(entries) + [tail]
            self.r.flat = False
        self.put(list(entries))
        if where is not None:
            self.raw(": ) ; ")

    def c_import_module(self, b, node, up, piped):
        v = b.val("name", "fullyqualifiedname", "assembly")
        for i in v.items if v is not None else ():
            t = i.text
            if t is None:
                self.note("a module named at run time is loaded", node)
            elif PS_SCRIPT_RE.search(t):
                self.script_file(PsVal([i]), [], node)
            elif re.search(r"[\\/]|\.(psd1|dll|cdxml)\Z", t, re.I):
                self.note("a module is loaded from a file the gate does not read", node)
            else:
                self.say("import-module " + self.word(i), node)
        return [], PsVal(), True

    def c_new_module(self, b, node, up, piped):
        for v in b.values():
            if v.block:
                self.run_code(v.block, [], node, here=True)         # (it exports its functions)
        return [], ps_unknown("object"), True

    def c_trace_command(self, b, node, up, piped):
        for v in b.values():
            if v.block:
                self.run_code(v.block, [], node, up)
        if "filepath" in b:
            self.write_file(b["filepath"], ps_unknown(), "`Trace-Command`", node, append=True)
        return [], ps_unknown("object", many=True), True


# ── cmd ──────────────────────────────────────────────────────────────────────
def cmd_pieces(line):
    """A line of cmd cut at its operators: [("cmd", text) | ("op", "&"|"&&"|"||"|"|") | ("odd", why)]; a `^`
    makes the character after it plain, quotes keep all but themselves."""
    out, buf, q, i, n = [], [], False, 0, len(line)
    while i < n:
        c = line[i]
        if c == '"':
            q = not q
        elif q:
            pass
        elif c == "^":
            i += 1
            if i < n:
                buf.append("\x03" + line[i] if line[i] in '&|<>"()' else line[i])
            i += 1
            continue
        elif c in "&|":
            two = line[i:i + 2]
            op = two if two in ("&&", "||") else c
            if c == "&" and buf and buf[-1] == ">":
                buf.append(c)
                i += 1
                continue
            out += [("cmd", "".join(buf)), ("op", op)]
            buf = []
            i += len(op)
            continue
        elif c in "()":
            out.append(("odd", "a block in parentheses"))
        elif c in "\r\n":
            out += [("cmd", "".join(buf)), ("op", "&")]
            buf = []
            i += 1
            continue
        buf.append(c)
        i += 1
    out.append(("cmd", "".join(buf)))
    return out


def cmd_redirections(text):
    """(the command without its redirections, [(operator, file)])."""
    out, redirs, i, n, q = [], [], 0, len(text), False
    while i < n:
        c = text[i]
        if c == "\x03":
            out.append(text[i + 1:i + 2])
            i += 2
            continue
        if c == '"':
            q = not q
        if q or c not in "<>":
            out.append(c)
            i += 1
            continue
        fd = out.pop() if out and out[-1] in "0123456789" and (len(out) < 2 or out[-2] in " \t") else ""
        op = c
        i += 1
        if text[i:i + 1] == ">":
            op, i = ">>", i + 1
        if text[i:i + 1] == "&":
            i += 2
            redirs.append((fd + ">&", text[i - 1:i]))
            continue
        while i < n and text[i] in " \t":
            i += 1
        buf, quoted = [], False
        while i < n and (quoted or text[i] not in " \t<>"):
            if text[i] == '"':
                quoted = not quoted
            elif text[i] != "\x03":
                buf.append(text[i])
            i += 1
        redirs.append((fd + op, "".join(buf)))
    return "".join(out), redirs


def cmd_words(text):
    """The words of a builtin of cmd: blanks, `,`, `;` and `=` separate, quotes go; `/q` is an option
    wherever it is glued."""
    out, buf, q, has = [], [], False, False
    for c in text + " ":
        if c == '"':
            q, has = not q, True
        elif q or c not in " \t,;=":
            if c == "/" and not q and re.match(r"^/[A-Za-z?-]{1,2}(:\S*)?\Z", "".join(buf)):
                out.append("".join(buf))
                buf = []
            buf.append(c)
        elif buf or has:
            out.append("".join(buf))
            buf, has = [], False
    if q and buf:
        out.append("".join(buf).rstrip())
    return out


def cmd_line(line, tr, node):
    """Says what a line of `cmd` amounts to."""
    line = line.strip()
    if line.startswith('"') and (line.count('"') != 2 or re.search(r"[&<>()@^|]", line) or " " not in line):
        k = line.rfind('"')
        line = line[1:k] + line[k + 1:] if k else line[1:]     # (cmd drops the outer quotes)
    cur = []
    if line.count('"') % 2:
        tr.note("a quote is left open in a line of `cmd`", node)
    if len(line) > 8191:
        return tr.note("a line of `cmd` too long to run", node)
    for kind, text in cmd_pieces(line):
        if kind == "odd":
            tr.note("`cmd` runs %s, which the gate does not follow" % text, node)
        elif kind == "op":
            if text == "|" and cur:
                cur.append(" | ")
            else:
                cmd_done(cur, tr)
                cur = []
        else:
            cur += cmd_command(text, tr, node)
    cmd_done(cur, tr)


def cmd_done(entries, tr):
    """One statement of the line is over."""
    while entries and entries[-1] == " | ":
        entries.pop()
    tr.put(entries)


def cmd_command(text, tr, node, inside=0):
    """One command of a line of `cmd`: what it amounts to."""
    if inside > 8:
        tr.note("commands are nested too deep", node)
        return []
    text, redirs = cmd_redirections(text)
    text = text.strip().lstrip("@").strip()
    entries, words = [], []
    gap = re.compile(r"%([A-Za-z_]\w*)%")
    if "%" in gap.sub("", text) and re.search(r"%[^%\s]+[:%~]|%%|%~?[a-z]*\d|%\*", text, re.I) or "!" in text and "/v" in tr.src.lower():
        tr.note("`cmd` expands a variable the gate cannot follow", node)

    def item(w):
        return PsText([p if k % 2 == 0 else PsGap(env=p.upper()) for k, p in enumerate(gap.split(w))])

    def paths(ws, label, make, literal=False):
        n = len(tr.sink)
        if tr.file_words(PsVal([item(w) for w in ws]), literal, make, node, "`%s`" % label):
            tr.note("`%s` on a place that is no file" % label, node)
        return n
    m = CMD_BUILTIN_RE.match(text)
    if m:
        name = m.group(1).lower()
        rest = text[m.end():]
        ws = cmd_words(rest)
        opts = {w.lower() for w in ws if re.match(r"^/[A-Za-z-]", w)}
        pos = [w for w in ws if not re.match(r"^/[A-Za-z?-]{1,2}(:.*)?\Z", w)]
        if name in ("if", "for", "goto", "path", "assoc", "ftype"):
            tr.note("`cmd` runs `%s`, which the gate does not follow" % name, node)
        elif name in ("call", "start"):
            if name == "start":
                rest = re.sub(r'^\s*"[^"]*"', "", rest)
                rest = re.sub(r"^(\s*/[A-Za-z]+)+(?=\s)", "", rest)
            return cmd_command(rest, tr, node, inside + 1) if rest.strip() else []
        elif name in ("del", "erase"):
            if "/s" in opts:            # (by name, in every folder below)
                found = [(ps_parent(w), re.split(r"[\\/]", w)[-1]) for w in pos] + [(w, "*") for w in pos]
                tr.file_words(PsVal([PsText([PsGap(files=PsFiles(item(d), "*" if x == "*.*" else x, True))]) for d, x in found]),
                              False, lambda w: "rm -f " + w, node, "`%s`" % name)
                pos = []
            pos = [re.sub(r"\*\.\*\Z", "*", w) for w in pos]
            paths(pos, name, lambda w: "rm -f " + w)
            for w in pos:
                paths([w.rstrip("\\/") + "\\*"], name, lambda w: "rm -f " + w)      # (a folder: its files)
        elif name in ("rd", "rmdir"):
            paths(pos, name, lambda w: "rm -rf " + w if "/s" in opts else "rmdir " + w)
        elif name in ("mkdir", "md"):
            paths(pos, name, lambda w: "mkdir -p " + w)
        elif name in ("copy", "move", "ren", "rename"):
            verb = "cp" if name == "copy" else "mv"
            pos = [w for x in pos for w in x.split("+") if w]
            if len(pos) == 1:
                pos.append(".")
            if len(pos) > 1:
                if name in ("ren", "rename"):
                    to = PsText([ps_parent(pos[0]) + "/"] + item(pos[-1]).parts)
                else:
                    to = item(pos[-1])
                to = tr.one_path(PsVal([to]), node, "`%s`" % name)
                if any(w.lower() == "nul" for w in pos[:-1]):
                    tr.say("cp /dev/null " + to, node, name)
                paths(pos[:-1], name, lambda w: "%s %s %s" % (verb, w, to))
        elif name == "mklink":
            if len(pos) > 1:
                to = tr.one_path(PsVal([item(pos[1])]), node, "`mklink`")
                paths(pos[:1], name, lambda w: "ln -s %s %s" % (to, w), True)
        elif name in ("cd", "chdir", "pushd"):
            where = rest.strip().strip('"')
            where = re.sub(r"^/d\s+", "", where, flags=re.I).strip().strip('"')
            if where:
                tr.say("cd " + tr.one_path(PsVal([item(where)]), node, "`cd`"), node)
        elif name == "type":
            entries = [tr.cmd("cat " + " ".join(tr.path_words(PsVal([item(w) for w in pos]), False)), node)]
        elif name == "dir":
            entries = [tr.cmd(" ".join(["ls"] + tr.path_words(PsVal([item(w) for w in pos]), False)), node)]
        elif name == "echo":
            entries = [tr.cmd("echo " + tr.word(item(rest[1:])), node)]
        elif name == "set":
            v = re.match(r'"?([A-Za-z_]\w*)=(.*)\Z', rest.strip(), re.S)
            if v:
                tr.say("export %s=%s" % (v.group(1), tr.word(item(v.group(2)))), node)
            elif rest.strip():
                tr.note("`set` in a line of `cmd` the gate cannot follow", node)
        elif name not in CMD_SILENT:
            tr.note("`cmd` runs `%s`, which the gate does not follow" % name, node)
    elif text:
        parts = [p if k % 2 == 0 else PsGap(env=p.upper()) for k, p in enumerate(gap.split(text))]
        ws = ps_resplit(parts)
        if ws and re.match(r"(?i)^[^\\/:]+\.(bat|cmd)\Z", ws[0].text or ""):
            ws[0] = PsText(["./"] + ws[0].parts, True)      # (`cmd` looks in the folder it stands in first)
        elif ws and re.match(r"[\w-]+\Z", ws[0].text or "") and ws[0].text.lower() not in PS_TOOLS:
            tr.others += tr.native(PsText(["./" + ws[0].text], True), node, None, items=ws[1:])[0]
        if ws:
            got = tr.native(ws[0], node, None, items=ws[1:])
            entries = list(got[0])
    for op, target in redirs:
        if op.endswith("&"):
            words.append("2>&1" if op == "2>&" else "")
        elif op.endswith("<"):
            words.append("< " + tr.one_path(PsVal([item(target)]), node, "a redirection"))
        else:
            words.append("%s %s" % (op.lstrip("1"), tr.one_path(PsVal([item(target)]), node, "a redirection")))
    words = [w for w in words if w]
    if words:
        if not entries:
            entries = [tr.cmd("echo", node)]
        last = entries[-1]
        entries = entries[:-1] + [tr.cmd(last.text + " " + " ".join(words), node, last.label)]
    return entries
