"""What the gate knows of a value in PowerShell code: `PsVal`, a list of texts (`PsText`), each made
of literal parts and of gaps (`PsGap`) where only the run knows; and the words of the canonical
command they become.
"""

import posixpath
import re

from .runtime import home_dir

PS_NAME_CHARS_RE = re.compile(r"[A-Za-z0-9_]")
PS_BARE_RE = re.compile(r"^[A-Za-z0-9_./:@%+,-][A-Za-z0-9_./:@%+,=-]*$")
# An argument that is written like a path: its `\` separates folders, as `/` does
PS_PATHLIKE_RE = re.compile(r"^[^\s\"'`()|<>&;\x00-\x1f]*\Z|^(?:[A-Za-z]:|\.{1,2}|~)?\\[^\"'`()|<>&;\x00-\x1f]*\Z|"
                            r"^[A-Za-z]:[^\"'`()|<>&;\x00-\x1f]*\Z")
PS_WILD = set("*?[")
# `C:\Progra~1`: the short name a disk gives a long one, for the names the gate depends on
PS_SHORT_NAME_RE = re.compile(r"^([^~.]{1,6})~[0-9]+(\.[^.~]{0,3})?$")
PS_SHORT_NAMES = {("claude", ""): ".claude", ("settin", ".jso"): "settings.json", ("gate-c", ".jso"): "gate-config.json",
                  ("cohort", ".py"): "cohorte-gate.py", ("cohort", ".cjs"): "cohorte-gate.cjs", ("cohort", ""): "cohorte-ui", ("prefli", ".ok"): "preflight.ok",
                  ("profil", ".jso"): "profile.json", ("pipeli", ".jso"): "pipeline.json", ("git", ""): ".git"}


class PsGap(object):
    """A part of a text only the run knows. `computed`: the gate has what it is made of and
    cannot work it out; `env`: the environment variable it is; `files`: the files it names;
    `unset`: a variable nothing in the call gave a value (most likely an empty text)."""
    __slots__ = ("computed", "env", "files", "unset")

    def __init__(self, computed=False, env=None, files=None, unset=False):
        self.computed, self.env, self.files, self.unset = computed, env, files, unset


class PsFiles(object):
    """The files `Get-ChildItem` gives: under `root` (a PsText), named like `pattern`."""
    __slots__ = ("root", "pattern", "deep", "filtered", "only")

    def __init__(self, root, pattern="*", deep=False, filtered=False, only=None):
        self.root, self.pattern, self.deep, self.filtered, self.only = root, pattern, deep, filtered, only

    def narrowed(self, pattern=None):
        if pattern is not None and self.pattern == "*":
            return PsFiles(self.root, pattern, self.deep, self.filtered, self.only)
        return PsFiles(self.root, self.pattern, self.deep, True, self.only)


class PsText(object):
    """One text: literal parts and gaps. `bare`: written without quotes; `num`: a number."""
    __slots__ = ("parts", "bare", "num")

    def __init__(self, parts, bare=False, num=False):
        out = []
        for p in parts:
            if isinstance(p, str):
                if not p:
                    continue
                if out and isinstance(out[-1], str):
                    out[-1] += p
                    continue
            out.append(p)
        self.parts, self.bare, self.num = out, bare, num

    @property
    def text(self):
        """The text when all of it is known, else None."""
        if not self.parts:
            return ""
        return self.parts[0] if len(self.parts) == 1 and isinstance(self.parts[0], str) else None

    @property
    def gaps(self):
        return [p for p in self.parts if not isinstance(p, str)]

    @property
    def files(self):
        return self.parts[0].files if len(self.parts) == 1 and not isinstance(self.parts[0], str) else None

    def key(self):
        return (tuple(p if isinstance(p, str) else (p.computed, p.env, p.unset, id(p.files) if p.files else 0)
                      for p in self.parts), self.num)

    def without_unset(self):
        return PsText([p for p in self.parts if isinstance(p, str) or not p.unset], self.bare)


class PsVal(object):
    """A value: its texts (`many`: there may be others), and what else it is."""
    __slots__ = ("items", "many", "kind", "table", "block", "inner", "alts", "listed")

    def __init__(self, items=(), many=False, kind="text", table=None, block=None, inner=(), listed=False):
        self.items, self.many, self.kind = list(items), many, kind
        self.table = table          # {key, lower case: PsVal} of a hashtable
        self.block = block          # (block node, scopes) of a script block
        self.inner = list(inner)    # the script blocks somewhere inside it
        self.alts = None            # the values it may have, when a branch decides
        self.listed = listed        # an array, even of one

    @property
    def one(self):
        """The PsText when the value is exactly one, else None."""
        return self.items[0] if len(self.items) == 1 and not self.many else None

    @property
    def text(self):
        return self.items[0].text if len(self.items) == 1 and not self.many else None

    @property
    def known(self):
        return not self.many and all(i.text is not None for i in self.items)

    @property
    def computed(self):
        return any(g.computed for i in self.items for g in i.gaps)

    def key(self):
        return (tuple(i.key() for i in self.items), self.many, self.kind, id(self.block[0]) if self.block else 0,
                tuple(sorted((k, v.key()) for k, v in self.table.items())) if self.table else 0)


def ps_text(v, bare=False, num=False):
    return PsVal([PsText([v], bare, num)])


def ps_unknown(kind="text", computed=False, many=False, unset=False):
    return PsVal([PsText([PsGap(computed, unset=unset)])], many=many, kind=kind)


def ps_joined(val, sep=" "):
    """The parts of the one text a value becomes inside a string."""
    if val.many and len(val.items) != 1:
        return [PsGap(val.computed)]
    out = []
    for k, i in enumerate(val.items):
        if k:
            out.append(sep)
        out += i.parts
    return out


def ps_list(vals):
    """Several values one after the other."""
    vals = [v for v in vals if v is not None]
    if len(vals) == 1:
        return vals[0]
    out = PsVal(listed=True)
    kinds = set()
    for v in vals:
        out.items += v.items
        out.many = out.many or v.many
        out.inner += v.inner + ([v.block] if v.block else [])
        kinds.add(v.kind)
        if v.block or v.table is not None:
            out.items.append(PsText([PsGap(True)]))
    out.kind = kinds.pop() if len(kinds) == 1 else "text" if not kinds or kinds == {"text", "files"} else "object"
    if out.kind in ("block", "table"):
        out.kind = "object"
    return out


# ── words of the canonical command ───────────────────────────────────────────
def ps_quote(text):
    """`text` as one word of the canonical command."""
    if PS_BARE_RE.match(text):
        return text
    return "'" + text.replace("'", "'\\''") + "'"


def ps_glob_word(text):
    """`text` with its wildcards left to expand, all the rest quoted."""
    return "".join(p if p in PS_WILD or p == "]" else ps_quote(p) for p in re.split(r"([*?\[\]])", text) if p)


def ps_word(item, glob=False):
    """The word a PsText is: `'lit'`, or `"$NAME/lit"` around what only the run knows."""
    t = item.text
    if t is not None:
        return ps_glob_word(t) if glob and PS_WILD & set(t) else ps_quote(t)
    out = []
    for k, p in enumerate(item.parts):
        if isinstance(p, str):
            out.append(re.sub(r'(["\\$`])', r"\\\1", p))
            continue
        name = p.env or "ps_x"
        nxt = item.parts[k + 1] if k + 1 < len(item.parts) else ""
        braces = isinstance(nxt, str) and PS_NAME_CHARS_RE.match(nxt or " ")
        out.append("${%s}" % name if braces else "$" + name)
    return '"' + "".join(out) + '"'


def ps_slashes(item):
    """An argument that is a path, with `/` between its folders."""
    if not any(isinstance(p, str) and "\\" in p for p in item.parts):
        return item
    if not all(PS_PATHLIKE_RE.match(p) for p in item.parts if isinstance(p, str)):
        return item
    return PsText([p.replace("\\", "/") if isinstance(p, str) else p for p in item.parts], item.bare)


# ── paths as PowerShell's file cmdlets read them ─────────────────────────────
PS_DRIVE_RE = re.compile(r"^([A-Za-z][A-Za-z0-9_.-]*|\d+):(.*)$", re.S)
PS_PROVIDER_RE = re.compile(r"^(?:[A-Za-z.]+\\)?([A-Za-z]+)::(.*)$", re.S)
PS_OTHER_PROVIDERS = {"environment": "env", "env": "env", "function": "function", "alias": "alias", "variable": "variable",
                      "registry": "registry", "hklm": "registry", "hkcu": "registry", "hkcr": "registry",
                      "hku": "registry", "hkcc": "registry", "certificate": "cert", "cert": "cert", "wsman": "wsman"}


def ps_component(c):
    """One name of a path as a Windows disk reads it: no trailing dot or blank, no stream."""
    if c in (".", "..") or not c:
        return c
    c = c.split(":", 1)[0]
    c = c.rstrip(". ") or c
    m = PS_SHORT_NAME_RE.match(c)
    if m:
        c = PS_SHORT_NAMES.get((m.group(1).lower(), (m.group(2) or "").lower()), c)
    return c


def ps_path(item, drives, literal=False):
    """(provider, PsText) a path names: ("file", …), ("null", …), ("env"|"function"|…, name) — or
    ("unknown", …) for a drive the gate does not know."""
    parts = list(item.parts)
    if not parts:
        return "file", item
    head = parts[0] if isinstance(parts[0], str) else ""
    m = PS_PROVIDER_RE.match(head)
    if m and m.group(1).lower() == "filesystem":
        head = m.group(2)
    elif m and m.group(1).lower() in PS_OTHER_PROVIDERS:
        return PS_OTHER_PROVIDERS[m.group(1).lower()], PsText([m.group(2).lstrip("\\/")] + parts[1:])
    elif m and "\\" in head[:m.start(2)]:
        return "unknown", item
    slashed = head.replace("\\", "/")
    m = re.match(r"^//[?.]/(?:UNC/(?=[^/]))?", slashed, re.I)
    if m:
        slashed = ("//" if "UNC" in m.group().upper() else "") + slashed[m.end():]
        head = slashed
    m = re.match(r"^//(?:localhost|127\.0\.0\.1|\.|\[?::1\]?)/([A-Za-z])\$(/.*)?$", slashed, re.I | re.S)
    if m:
        slashed = head = m.group(1) + ":" + (m.group(2) or "/")
    m = PS_DRIVE_RE.match(head)
    lead = ""
    if m:
        drive, rest = m.group(1).lower(), m.group(2)
        if drive in drives:
            root = drives[drive]
            if root is None:
                return "unknown", item
            rest = rest.lstrip("\\/")
            parts = list(root.parts) + ["/" + rest] + parts[1:]
            return ps_path(PsText(parts), {}, literal)
        if drive in PS_OTHER_PROVIDERS:
            return PS_OTHER_PROVIDERS[drive], PsText([rest.lstrip("\\/")] + parts[1:])
        if drive == "temp":
            return "file", PsText([PsGap(env="TMPDIR"), "/" + rest.lstrip("\\/")] + parts[1:])
        if len(drive) == 1:
            # (`C:x` is a path of the drive's own current folder: the one the call stands in)
            if rest[:1] in ("\\", "/") or not rest and len(parts) == 1:
                lead = drive.upper() + ":"
                head = rest or "/"
            else:
                head = rest
        elif len(parts) == 1 and rest and "/" not in rest and "\\" not in rest and "." in drive:
            head = m.group(1)           # `file.txt:stream`
        else:
            return "unknown", item
    parts[0:1] = [head] if isinstance(parts[0], str) else ["", parts[0]]
    out = []
    for k, p in enumerate(parts):
        if not isinstance(p, str):
            out.append(p)
            continue
        cs = p.replace("\\", "/").split("/")
        for j, c in enumerate(cs):
            whole = (j or not k) and (j < len(cs) - 1 or k == len(parts) - 1)
            cs[j] = ps_component(c) if whole else c.split(":", 1)[0] if ":" in c else c
        out.append("/".join(cs))
    if lead:
        out.insert(0, lead)
    first = out[0] if isinstance(out[0], str) else ""
    if (first == "~" and len(parts) == 1) or first.startswith("~/"):
        out[0] = home_dir().replace("\\", "/") + first[1:]
    t = PsText(out, item.bare)
    if t.text is not None and re.match(r"^(?:.*/)?(?:nul|/dev/null)$", t.text, re.I) and not t.text.startswith("./"):
        return "null", t
    return "file", t


def ps_parent(text):
    d = posixpath.dirname(text.rstrip("/").replace("\\", "/"))
    return d or "."


def ps_split_args(line):
    """The arguments a Windows program finds in its command line."""
    out, i, n = [], 0, len(line)
    while i < n:
        while i < n and line[i] in " \t\n\r":
            i += 1
        if i >= n:
            break
        buf, q = [], False
        while i < n and (q or line[i] not in " \t\n\r"):
            k = i
            while k < n and line[k] == "\\":
                k += 1
            if k > i and k < n and line[k] == '"':
                buf.append("\\" * ((k - i) // 2))
                if (k - i) % 2:
                    buf.append('"')
                    i = k + 1
                else:
                    i = k
                continue
            if k > i:
                buf.append(line[i:k])
                i = k
                continue
            if line[i] == '"':
                if q and line[i + 1:i + 2] == '"':
                    buf.append('"')
                    i += 2
                    continue
                q = not q
                i += 1
                continue
            buf.append(line[i])
            i += 1
        out.append("".join(buf))
    return out
