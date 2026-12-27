"""`ScriptFiles`: a script the agent may have written is read before it runs.

`sh x.sh`, `bash`/`zsh`/…, `source x.sh`, `./x` (or any path as the command name), `node x.js`,
`python x.py`, `perl`, `ruby`, `bun`, `deno run`, `tsx`/`ts-node`: when the file is not yet
reviewed code, its content is judged with the same rules as the command line — a shell script is
analyzed like a command (one level deeper), other languages like inline `-c`/`-e` code (the
string literals of code that starts processes are analyzed as commands; such code that also
names git, gh, cohorte or a gated command gets "ask"). A worktree script, which hands its
commands to cohorte's lib/isolation.cjs, is such code too, and always gets "ask" until reviewed.

"Not yet reviewed" is read from git, so it holds whatever wrote the file (Write/Edit, a
redirection, `cp`, `git apply`, a commit on the feature branch):
- in a checkout: untracked, or different from the merge-base of HEAD and the default branch
  (`origin/<default>`, else the local one) — what the feature changed, committed or not; no
  default branch to compare with ⇒ judged. A git-ignored file in a dependency folder
  (node_modules/, .venv/, vendor/, …) is dependency code: not read. Another ignored file
  (dist/x.sh) is read when it is a shell script;
- outside any checkout (/tmp/x.sh, ~/x.sh): read when modified in the last 12 hours, except
  under system folders (/usr, /bin, /opt, …);
- the machine-wide cohorte install and the gate's own files are never read: agents can't write
  there (protect.py).
"""

import os
import re
import time

from .runtime import expand_home, fold, run_git
from .shell import SCRIPT_INTERPS, SHELLS, static_word
from .config import git_top_and_common
from .indirect import SPAWN_RE

# ── scripts written in the session ───────────────────────────────────────────
SCRIPT_MAX_BYTES = 256 * 1024
SESSION_WINDOW_S = 12 * 3600
DEPENDENCY_DIRS = {"node_modules", ".venv", "venv", ".tox", "vendor", "site-packages",
                   "__pypackages__", ".yarn", ".pnpm-store", "bower_components", ".git"}
SYSTEM_PREFIXES = ("/usr/", "/bin/", "/sbin/", "/opt/", "/nix/", "/Library/", "/System/",
                   "/Applications/", "/snap/")
BINARY_MAGIC = {b"\x7fELF", b"\xfe\xed\xfa\xce", b"\xfe\xed\xfa\xcf", b"\xce\xfa\xed\xfe",
                b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe", b"\xbe\xba\xfe\xca"}
BATCH_RE = re.compile(r"\.(cmd|bat)\Z", re.I)
# A project's worktree scripts, as /cohorte-setup renders them. They start nothing themselves: they
# hand their commands to a library of the installed core, `require(lib).start('new-feature', …)`.
WORKTREE_SCRIPTS = {"new-feature.cjs", "remove-feature.cjs"}
HANDS_OVER_RE = re.compile(r"\bstart\b|\b(?:require|import)\s*\(\s*[^'\"\s]")
SHEBANG_RE = re.compile(r"^#!\s*(\S+)(?:[ \t]+(\S+))?")


def lang_of_interp(name):
    """The language a script interpreter reads: sh, py, js, pl — or None."""
    n = fold(os.path.basename(name))
    if n.endswith(".exe"):
        n = n[:-4]
    if n in SHELLS and n != "fish":
        return "sh"
    if re.match(r"^(python|pypy)[0-9.]*$", n):
        return "py"
    if n in ("node", "nodejs", "deno", "bun") or n in SCRIPT_INTERPS:
        return "js"
    if re.match(r"^perl[0-9.]*$", n) or n in ("ruby", "php"):
        return "pl"
    if re.match(r"^lua(jit|u)?[0-9.-]*$", n):
        return "lua"
    return {"rscript": "r", "osascript": "as", "pwsh": "ps", "powershell": "ps"}.get(n)


class ScriptFiles(object):
    def script_status(self, p):
        """Why `p` must be read ("untracked", "changed on this branch", …), "dependency" for an
        ignored file in a dependency folder, or None when it is reviewed code (or the install)."""
        if self.ctx.in_core(p) or self.ctx.is_protected(p):
            return None                         # agents can't write these (self-protection)
        d = os.path.dirname(p)
        top = git_top_and_common(d)[0]
        if top is None:
            if p.startswith(SYSTEM_PREFIXES) or os.name == "nt" and "\\program files" in p.lower():
                return None
            try:
                recent = time.time() - os.path.getmtime(p) < SESSION_WINDOW_S
            except OSError:
                return None
            return "outside any checkout, modified in the last 12 hours" if recent else None
        rel = os.path.relpath(p, top)
        r = run_git(["ls-files", "--error-unmatch", "--", rel], top)
        if r is None:
            return "git can't tell whether it is reviewed code"
        if r[0] != 0:
            ig = run_git(["check-ignore", "-q", "--", rel], top)
            if ig is not None and ig[0] == 0:
                parts = set(rel.replace("\\", "/").split("/")[:-1])
                return "dependency" if parts & DEPENDENCY_DIRS else "ignored by git"
            return "untracked"
        base = self.review_base(top)
        if base is None:
            return "no default branch to compare it with"
        rr = run_git(["diff", "--quiet", base, "--", rel], top)
        if rr is not None and rr[0] == 0:
            return None
        return "changed on this branch"

    def review_base(self, top):
        """The merge-base of HEAD and the default branch (its remote copy first), cached."""
        cache = self.__dict__.setdefault("_review_bases", {})
        if top in cache:
            return cache[top]
        base = None
        for d in self.ctx.defaults():
            if any(c in d for c in "*?["):
                continue
            for ref in ("refs/remotes/origin/" + d, "refs/heads/" + d):
                r = run_git(["merge-base", "HEAD", ref], top)
                if r and r[0] == 0 and r[1].strip():
                    base = r[1].strip()
                    break
            if base:
                break
        cache[top] = base
        return base

    def judge_script(self, word, state, depth, lang, how):
        """Read the script `word` names, if it may be the agent's own, and judge its content."""
        if word.dynamic:
            t = self.known_text(word, state)
            if t is None:
                return
            word = static_word(t)
        if not word.value:
            return
        if self.ps_open and lang is None and "." not in os.path.basename(word.value):
            # (Windows runs `.\build` from `build.ps1`, `build.cmd` or `build.bat`)
            for ext in (".ps1", ".cmd", ".bat"):
                full = static_word(word.value + ext)
                if self.was_written(full, state) or os.path.isfile(self.path_key(full, state)):
                    self.judge_script(full, state, depth, "ps" if ext == ".ps1" else None, how)
        if self.was_written(word, state):
            # written, copied or downloaded by this same call: what is on disk now is not
            # what will run
            text = state.chain.contents.get(self.written_key(word, state))
            more = state.chain.appended.get(self.written_key(word, state))
            if text is None and more is not None:
                # known text added to the end of a file on disk (`echo … >> x.mjs; node x.mjs`):
                # the added text is judged like text the call wrote, the file like any file
                known = lang or self.disk_lang(word, state)
                if known is not None:
                    self.judge_text(more, known, word, state, depth, how)
                    self.judge_file(word, state, depth, lang, how)
                    return
            if text is None:
                self.opaque("%s runs a file written earlier in this same command" % how, word.value)
                return
            # …with text the gate read to the letter: judged on it
            if lang is None:
                m = SHEBANG_RE.match(text.split("\n", 1)[0])
                lang = "sh"
                if m:
                    lang = lang_of_interp(m.group(2) if os.path.basename(m.group(1)) == "env" and m.group(2)
                                          else m.group(1))
                    if lang is None:
                        self.opaque("%s runs a file written earlier in this same command, for an "
                                    "interpreter the gate does not read" % how, word.value)
                        return
            self.judge_text(text, lang, word, state, depth, how)
            return
        self.judge_file(word, state, depth, lang, how)

    def disk_lang(self, word, state):
        """The language of the script `word` run by its path, from the `#!` line of the file on
        disk (no file, no `#!`: the shell runs it). None for an interpreter the gate does not
        read, or a file it cannot open."""
        if not os.path.isabs(expand_home(word.value)) and not state.cwd_known:
            return None
        p = self.path_key(word, state)
        if not os.path.lexists(p):
            return "sh"
        try:
            with open(p, "rb") as fh:
                head = fh.read(512)
        except OSError:
            return None
        if head[:4] in BINARY_MAGIC or head[:2] == b"MZ":
            return None
        m = SHEBANG_RE.match(head.decode("utf-8", "replace").split("\n", 1)[0])
        if not m:
            return "sh"
        return lang_of_interp(m.group(2) if os.path.basename(m.group(1)) == "env" and m.group(2) else m.group(1))

    def judge_text(self, text, lang, word, state, depth, how):
        """Text the call itself wrote into the script `word`, known to the letter."""
        n = len(self.findings)
        if self.ps_open and BATCH_RE.search(word.value):
            self.analyze_batch(text, state.copy(), depth + 1)
        elif lang == "sh":
            self.analyze_text(text.split("\n", 1)[1] if text.startswith("#!") and "\n" in text
                              else ("" if text.startswith("#!") else text), state.copy(), depth + 1)
        elif lang == "ps":
            self.analyze_powershell(text, state.copy(), depth + 1)
        elif self.worktree_script(lang, text, word.value):
            self.script_code_check(lang, text, state, depth, True)
        else:
            self.code_check(lang, text, state, depth)
        for i in range(n, len(self.findings)):
            lv, msg = self.findings[i]
            self.findings[i] = (lv, "%s runs `%s`, written earlier in this command, whose content "
                                "is checked like a command: %s" % (how, word.value, msg))

    def judge_file(self, word, state, depth, lang, how):
        """The script `word` as it is on disk."""
        if not os.path.isabs(expand_home(word.value)) and not state.cwd_known:
            return
        p = os.path.realpath(self.path_key(word, state))
        if not os.path.isfile(p):
            return
        seen = self.__dict__.setdefault("_scripts_seen", set())
        if p in seen:
            return
        seen.add(p)
        try:
            with open(p, "rb") as fh:
                head = fh.read(8192)
            size = os.path.getsize(p)
        except OSError:
            return
        if head[:4] in BINARY_MAGIC or head[:2] == b"MZ":
            return                              # a compiled program, not a script
        # (a NUL alone does not make a file a binary: a shell skips it and runs the lines)
        if lang is None:
            m = SHEBANG_RE.match(head.decode("utf-8", "replace").split("\n", 1)[0])
            if m:
                interp = m.group(2) if os.path.basename(m.group(1)) == "env" and m.group(2) else m.group(1)
                lang = lang_of_interp(interp)
                if lang is None:
                    return                      # an interpreter the gate does not read
            else:
                lang = "sh"                     # no #!: the shell runs it
        worktree = lang == "js" and os.path.basename(p) in WORKTREE_SCRIPTS
        if worktree:
            self.core_elsewhere(state, how)
        why = self.script_status(p)
        if why is None or why == "dependency" or (why == "ignored by git" and lang != "sh" and not worktree):
            return
        label = word.value
        if size > SCRIPT_MAX_BYTES:
            self.ask("%s runs `%s` (%s), too large for the gate to read (%d KB) — confirm"
                     % (how, label, why, size // 1024))
            return
        try:
            # (a `.ps1` written by Windows PowerShell's `>` is UTF-16)
            wide = self.ps_open and head[:2] in (b"\xff\xfe", b"\xfe\xff")
            with open(p, "rb") as fh:
                raw = fh.read()
        except OSError:
            return
        text = raw.decode("utf-16" if wide else "utf-8", "replace").replace("\r\n", "\n").replace("\r", "\n")
        if self.ps_open or lang == "ps":
            text = text.lstrip("\ufeff")
        n = len(self.findings)
        if self.ps_open and BATCH_RE.search(word.value):
            self.analyze_batch(text, state.copy(), depth + 1)
        elif lang == "sh":
            if text.startswith("#!"):
                text = text.split("\n", 1)[1] if "\n" in text else ""
            self.analyze_text(text, state.copy(), depth + 1)
        elif lang == "ps":
            self.analyze_powershell(text, state.copy(), depth + 1)
            if not wide and not raw.isascii() and not raw.startswith(b"\xef\xbb\xbf"):
                # (without a mark, Windows PowerShell 5.1 reads the code page of Windows: a `–` holds a quote there)
                self.analyze_powershell(raw.decode("cp1252", "replace"), state.copy(), depth + 1)
        else:
            self.script_code_check(lang, text, state, depth, self.worktree_script(lang, text, p))
        for i in range(n, len(self.findings)):
            lv, msg = self.findings[i]
            self.findings[i] = (lv, "%s runs `%s` (%s), whose content is checked like a command: %s"
                                % (how, label, why, msg))

    @staticmethod
    def worktree_script(lang, code, file):
        """Does this file hand commands to cohorte's isolation library?"""
        return lang == "js" and ("isolation.cjs" in code or bool(
            os.path.basename(file) in WORKTREE_SCRIPTS and HANDS_OVER_RE.search(code)))

    def core_elsewhere(self, state, how):
        """`CLAUDE_CONFIG_DIR=/tmp/x node scripts/new-feature.cjs`, reviewed or not: the library is
        looked for there, and it is this machine's own install or any code at all."""
        given = dict(state.exported, **state.front)
        for name, sub in (("CLAUDE_CONFIG_DIR", ""), ("HOME", ".claude"), ("USERPROFILE", ".claude")):
            if name in given and (given[name] is None or not all(
                    self.ctx.in_core(os.path.join(expand_home(v), sub, "cohorte", "pipeline")) for v in given[name])):
                self.opaque("%s loads cohorte's library from the folder `%s` names" % (how, name), name)
                return

    def script_code_check(self, lang, code, state, depth, worktree=False):
        """A Python/JS/Perl/Ruby file: the checks of inline code, minus the blanket "ask" for code
        that starts processes — a file that does is asked about only when it names git, gh,
        cohorte or a command a gate rule names. `worktree`: a script that hands its commands to
        cohorte's library is one, and is asked about whatever it names — refused in a background run."""
        if worktree:
            (self.deny if os.environ.get("COHORTE_DETACHED") == "1" else self.ask)(
                "this worktree script is not on the default branch yet: confirm, or merge it")
            code = re.sub(r"(?m)^\s*//.*$", "", code)        # (an apostrophe in a comment opens no string)
        if self.unwire_text(code):
            return
        if self.names_protected(code, state):
            self.ask("the code references a file the Cohorte gate depends on (gate config, settings "
                     "or preflight stamp) — confirm it only reads it")
        elif self.ctx.mentions_core(code):
            self.ask("the code references the machine-wide cohorte install, which agents never "
                     "write — confirm it only reads it")
        spawns = worktree or bool(SPAWN_RE[lang].search(code))
        if not spawns:
            return                      # (a file's strings are data: tests, messages, fixtures)
        if self.raw_deny(code):
            return
        self.literal_commands(code, state, depth, True)
        if worktree:
            return
        names = {"git", "gh", "glab", "cohorte"}
        for pats in (self.ctx.deny_pats, self.ctx.ask_pats, self.ctx.branch_pats):
            for p in pats:
                names.update(s.name for s in p.segs if s.name)
        # (`node:child_process` is an import specifier, not the command `node`)
        hit = sorted(n for n in names if re.search(r"(?<![\w.-])%s(?![\w.:-])" % re.escape(n), code))
        if hit:
            self.ask("the code starts processes and names `%s`, whose arguments the gate can't "
                     "follow — confirm" % "`, `".join(hit[:3]))
