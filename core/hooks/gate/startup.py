"""`StartupFiles`: what runs before the command a shell was started for — `BASH_ENV`, `ENV`,
`ZDOTDIR`, `--rcfile`, `--init-file`. Each file is judged like a script (scriptfile.py).
"""

from .shell import SHELLS, static_word


class StartupFiles(object):
    def shell_startup(self, inv, state, depth):
        """The start-up files of the shell `inv` runs, and those a variable set for any other
        command gives the shells it starts (`BASH_ENV=x npm test`, `export BASH_ENV=x`)."""
        pre, name = inv.pre, inv.name
        given = pre.values if pre is not None else {}

        def values(var):
            if var in given:
                return [given[var]]
            if name not in SHELLS or (pre is not None and pre.env_clear):
                return []
            vals = state.vars.get(var, ())
            return [None] if vals is None else [static_word(v) for v, _ in sorted(vals)]

        def judge(how, w, tail=None):
            if w is None or w.dynamic:
                known = None if w is None else self.known_words(w, state)
                if not known or any(k.glob for k in known):
                    self.opaque("%s names a file the shell runs first, computed at run time" % how,
                                w.raw if w is not None else how)
                    return
            else:
                known = [w]
            for k in known:
                if k.value and k.value != "/dev/null":
                    self.judge_script(static_word(k.value.rstrip("/") + "/" + tail) if tail else k,
                                      state, depth, "sh", how)

        if name in ("export", "declare", "typeset"):
            for a in inv.args:
                if a.value.startswith("BASH_ENV=") and not a.dynamic:
                    judge("`BASH_ENV`", static_word(a.value[len("BASH_ENV="):]))
            return
        if name not in SHELLS:
            for w in values("BASH_ENV"):
                judge("`BASH_ENV`", w)
            return
        opts, k = [], 0
        while k < len(inv.args) and not inv.args[k].dynamic and inv.args[k].value[:1] in ("-", "+") \
                and inv.args[k].value not in ("-", "--"):
            v = inv.args[k].value
            opt, eq, val = v.partition("=")
            if opt in ("--rcfile", "--init-file"):
                f = static_word(val) if eq else (inv.args[k + 1] if k + 1 < len(inv.args) else static_word(""))
                if f.dynamic and f.substs:
                    self.opaque("`%s %s` runs a file built at run time" % (name, opt), f.raw)
                elif f.dynamic or not self.fd_script(name, "sh", f, inv.seg, state, depth):
                    judge("`%s %s`" % (name, opt), f)
                k += 1 if eq else 2
                continue
            opts.append(v)
            k += 2 if not v.startswith("--") and v[-1:] in "oO" else 1
        letters = "".join(v[1:] for v in opts if not v.startswith("--") and v[0] == "-")
        login = "l" in letters or "--login" in opts
        interactive = "i" in letters or (k >= len(inv.args) and "c" not in letters and "s" not in letters
                                         and inv.seg.fed is None and not inv.seg.redirs)
        if name in ("bash", "rbash"):
            for w in values("BASH_ENV"):
                judge("`BASH_ENV`", w)
        if interactive and name not in ("zsh", "rzsh", "fish", "csh", "tcsh"):
            for w in values("ENV"):
                judge("`ENV`", w)
        dots = []
        if name in ("zsh", "rzsh") and "f" not in letters:
            dots = [".zshenv"] + ([".zshrc"] if interactive else []) + ([".zprofile", ".zlogin"] if login else [])
            for w in values("ZDOTDIR"):
                for d in dots:
                    judge("`ZDOTDIR`", w, d)
        elif name in ("bash", "sh"):
            dots = ([".bashrc"] if interactive and not login else []) + \
                ([".bash_profile", ".bash_login", ".profile"] if login else [])
        home = given.get("HOME")
        if home is not None and not home.dynamic:   # (`HOME=/tmp/h bash -l`)
            for d in dots:
                judge("`HOME`", home, d)
