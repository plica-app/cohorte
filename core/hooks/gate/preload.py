"""`Preloads`: the code node loads before its program — `-r`/`--require`, `--import`, `--loader`,
and NODE_OPTIONS, set for one command, exported for the next ones, or given to npm/npx.
"""

import base64
import os
import re

from .runtime import expand_home
from .shell import DYN, static_basename, static_word
from .options import tail_word
from .indirect import JS_CODE, JS_VALUE

NODE_LIKE = {"node", "nodejs", "tsx", "ts-node", "ts-node-esm", "bun"}
PRELOAD_OPTS = {"-r", "--require", "--import", "--loader", "--experimental-loader", "--preload"}
NODE_OPTION_FLAGS = {"npm", "npx", "pnpm", "pnpx"}


def node_preloads(args, script=True):
    """The words `node` loads before its program (`-r x`, `--import=x`): its options stop at
    the script — a word behind an option no table knows may be that option's value. `script=False`: in
    NODE_OPTIONS there is none."""
    out = []
    k, unknown = 0, False
    while k < len(args):
        w = args[k]
        h = w.head if w.dynamic else w.value
        opt, eq, _ = h.partition("=")
        if opt in PRELOAD_OPTS:
            if eq:
                out.append(tail_word(w, len(opt) + 1))
            elif k + 1 < len(args):
                out.append(args[k + 1])
                k += 1
        elif not w.dynamic and h.startswith("-") and h != "-":
            if h == "--":
                break
            if not eq and (opt in JS_VALUE or opt in JS_CODE):
                k += 1
            unknown = not eq and opt not in JS_VALUE and opt.startswith("--")
            k += 1
            continue
        elif script and not unknown and not (k == 0 and h in ("run", "test")):
            break
        unknown = False
        k += 1
    return out


def node_option_words(text):
    """NODE_OPTIONS split as node splits it: on spaces, `"…"` holding some, `\\` escaping."""
    return [static_word(re.sub(r"\\(.)", r"\1", m.replace('"', "")))
            for m in re.findall(r"(?:\"(?:[^\"\\]|\\.)*\"|[^\s\"])+", text)]


class Preloads(object):
    def node_code(self, inv, state, depth):
        """What node loads before the program: from its own options, `npm --node-options=…` and
        NODE_OPTIONS — set for this command, or exported for the ones that follow."""
        name, args = inv.name, inv.args
        if name in NODE_LIKE:
            for w in node_preloads(args):
                self.preload(w, "`%s`" % name, state, depth)
        texts = []
        if name in ("export", "declare", "typeset"):
            texts = [tail_word(w, len("NODE_OPTIONS=")) for w in args if w.value.startswith("NODE_OPTIONS=")]
            if not texts and any(w.value == "NODE_OPTIONS" for w in args):
                texts = [static_word(v) for v, _ in sorted(state.vars.get("NODE_OPTIONS") or ())]
        elif name in ("cross-env", "cross-env-shell"):
            texts = [tail_word(w, len("NODE_OPTIONS=")) for w in args if w.value.startswith("NODE_OPTIONS=")]
        elif inv.pre is not None:
            texts = [inv.pre.values[n] for n in ("NODE_OPTIONS", "npm_config_node_options")
                     if inv.pre.values.get(n) is not None]
        if name in NODE_OPTION_FLAGS:
            for k, w in enumerate(args):
                h = w.head if w.dynamic else w.value
                if h.startswith("--node-options="):
                    texts.append(tail_word(w, len("--node-options=")))
                elif h == "--node-options" and k + 1 < len(args):
                    texts.append(args[k + 1])
        for t in texts:
            known = [t] if not t.dynamic else self.known_words(t, state)
            if known is None and t.substs and not t.value.strip(DYN + " "):
                self.opaque("NODE_OPTIONS is computed at run time: it may load code first", t.raw)
                continue
            for k in known or [t]:
                for w in node_preloads(node_option_words(k.value), False):
                    w.dynamic = DYN in w.value
                    w.raw = t.raw if w.dynamic else w.raw
                    self.preload(w, "NODE_OPTIONS", state, depth)

    def preload(self, w, how, state, depth):
        """One module node loads first. A file is judged like `node <file>`; a package by its name
        (`tsx`, `dotenv/config`) is dependency code."""
        how = "%s loads a module first and" % how
        if w.dynamic:
            known = self.known_words(w, state)
            if known is None:
                if static_basename(w) is None and DYN in w.value.rsplit("/", 1)[-1]:
                    self.opaque("%s its path is computed at run time" % how, w.raw)
                return
            for k in known:
                self.preload(k, how[:-len(" loads a module first and")], state, depth)
            return
        v = w.value
        if v.startswith("data:"):
            head, _, body = v.partition(",")
            try:
                code = base64.b64decode(self.unescape(body) + "==").decode("utf-8", "replace") \
                    if head.endswith(";base64") else self.unescape(body)
            except ValueError:
                code = None
            if code is None:
                self.opaque("%s its code can't be decoded" % how, v)
            else:
                self.code_check("js", code, state, depth)
            return
        if v.startswith("file://"):
            v = self.unescape(re.sub(r"^file://(localhost)?", "", v))
            v = v[1:] if re.match(r"^/[A-Za-z]:", v) else v
        v = expand_home(v)
        if not (v.startswith((".", "/", "\\")) or os.path.isabs(v)):
            return
        for tail in ("", ".js", ".cjs", ".mjs", "/index.js"):
            if not tail or not os.path.splitext(v)[1]:
                self.judge_script(static_word(v + tail), state, depth, "js", "%s then" % how)

    @staticmethod
    def unescape(text):
        return re.sub(r"(?:%[0-9A-Fa-f]{2})+", lambda m: bytes.fromhex(m.group(0).replace("%", ""))
                      .decode("utf-8", "replace"), text)
