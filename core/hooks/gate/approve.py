"""`Approvals`: which commands a pipeline script may run without anyone being asked.

preflight.cjs and verify-run.cjs execute the commands they are handed. Claude Code approves the
OUTER call (`cohorte sync` allowlists `<core>/pipeline/scripts/`), so an inner command that no
gate rule matches would otherwise run with no permission prompt at all. An inner command is
approved only when it is exactly one the project's committed `.claude/profile.json` declares
(human-reviewed, self-protected), or when every simple command in it matches a `Bash(…)` rule
of `permissions.allow` in the settings Claude Code itself reads. Anything else is "ask".
"""

import json
import os
import re

from .runtime import home_dir, warn
from .shell import parse_plain, ParseError, plain_builtin

# ── approvals ────────────────────────────────────────────────────────────────
# /cohorte-review's documented fallback when a surface has no bridled variant
# (profile/schema/output-discipline.md), and the no-op marker review.js puts before the scans.
QUIET_SUFFIX = " 2>&1 | tail -40"
SECURITY_MARKER = ": cohorte-security-scans"
# The slot's port replaces the profile's in a feature worktree (profile/schema/verify.md §Ports).
PORT_RE = re.compile(r"(?<=:)\d{2,5}(?![0-9])")
# COH-52: the ticket's own port in a profile's `{port}` placeholder, `--port 5183`, `--port=5183`, `PORT=5183`
PORT_ARG_RE = re.compile(r"((?:^|\s)--port[= ]|(?:^|\s)[A-Z_]*PORT=)\d{2,5}(?![0-9])")
RULE_RE = re.compile(r"^\s*Bash\s*(?:\((.*)\))?\s*$", re.S)
PS_RULE_RE = re.compile(r"^\s*PowerShell\s*(?:\((.*)\))?\s*$", re.S)
PS_QUIET_END_RE = re.compile(r"(?: (?:2>&1|2> ?\$null))+\Z", re.I)
DUP_TARGET_RE = re.compile(r"^(\d+|-)$")


def norm_cmd(s):
    """Whitespace collapsed, ports blanked: how a profile command and a handed one compare."""
    s = " ".join(s.split()).replace("{port}", "<port>")
    return PORT_ARG_RE.sub(lambda m: m.group(1) + "<port>", PORT_RE.sub("<port>", s))


def norm_lines(s):
    return "\n".join(norm_cmd(x) for x in s.strip().splitlines())


def profile_commands(prof):
    """Every command string `.claude/profile.json` declares: `commands.*` (a string, or a list
    like `commands.security`), each surface's `*_cmd`, and `verify.surfaces.<key>.smoke`."""
    out = []

    def add(v):
        if isinstance(v, list):
            for x in v:
                add(x)
        elif isinstance(v, str) and v.strip() and not v.strip().startswith("<"):
            out.append(v.strip())

    if not isinstance(prof, dict):
        return out
    cmds = prof.get("commands")
    if isinstance(cmds, dict):
        for v in cmds.values():
            add(v)
    for s in prof.get("surfaces") if isinstance(prof.get("surfaces"), list) else []:
        if isinstance(s, dict):
            for k, v in s.items():
                if isinstance(k, str) and k.endswith("_cmd"):
                    add(v)
    ver = prof.get("verify")
    ds = ver.get("dev_server") if isinstance(ver, dict) else None
    if isinstance(ds, dict):
        # COH-52: the dev server verify-run.cjs starts, and its ready probe when it is a command
        add(ds.get("command"))
        r = ds.get("ready")
        if isinstance(r, str) and not re.match(r"^https?://", r.strip()):
            add(r)
    vs = ver.get("surfaces") if isinstance(ver, dict) else None
    if isinstance(vs, dict):
        for v in vs.values():
            if isinstance(v, dict):
                add(v.get("smoke"))
    return out


def e2e_env(prof):
    """{name: value as text} — what verify.e2e_env declares, spelled as verify-run.cjs spells it."""
    ver = prof.get("verify") if isinstance(prof, dict) else None
    env = ver.get("e2e_env") if isinstance(ver, dict) else None
    out = {}
    for k, v in (env.items() if isinstance(env, dict) else ()):
        if isinstance(v, bool):
            v = "true" if v else "false"
        elif isinstance(v, (int, float)):
            v = str(int(v) if isinstance(v, float) and v.is_integer() else v)
        if isinstance(v, str):
            out[k] = v
    return out


def ps_spellings(read):
    """[(the ways one command of a PowerShell call is written, whether an allow rule may approve it,
    how many of the ways Claude Code itself compares a rule with)]: as in the text, with the
    cmdlet's own name for an alias, and as the plain command it is."""
    out = []
    for line in read.lines:
        for cmd in line:
            if isinstance(cmd, str):
                continue
            src = " ".join(read.source[cmd.at:cmd.end].split())
            if cmd.name:
                texts, plain = [src, " ".join([cmd.name] + src.split(" ")[1:])], ">" not in src
            else:
                parts = Approvals.simple_commands(cmd.text) or [("", False)]
                src = PS_QUIET_END_RE.sub("", src)
                texts, plain = [src] + [t for t, _ in parts], all(p for _, p in parts)
            out.append((texts, plain, 2 if cmd.name else 1))
    return out


def ps_rule_matches(content, texts):
    """A rule against the spellings of one command, whatever the letter case, as PowerShell reads it."""
    return any(rule_matches(None if content is None else content.lower(), t.lower()) for t in texts)


def ps_allows(read, contents):
    """Whether each command of a PowerShell call matches one of the rule `contents`, as Claude Code
    compares them: the text as it is written, its quotes and slashes included."""
    parts = ps_spellings(read) if read.plain is not None else []
    return bool(parts) and all(plain and ps_granted(read, texts, n, contents) for texts, plain, n in parts)


def ps_granted(read, texts, n, contents):
    # (`Set-Alias git node; git push …`: what is written is not what runs)
    return any(ps_rule_matches(c, texts[:n]) and (not read.renamed or ps_rule_matches(c, texts[1:])) for c in contents)


def rule_matches(content, text):
    """Claude Code's `Bash(…)` rule semantics for one simple command: no content or `*` = any
    command; `prefix:*` = the prefix as whole words; a `*` elsewhere = any run of characters;
    otherwise the exact command."""
    if content is None or content.strip() in ("", "*"):
        return True
    c = content.strip()
    if c.endswith(":*"):
        p = c[:-2].rstrip()
        return text == p or text.startswith(p + " ")
    if "*" in c:
        rx = ".*".join(re.escape(part) for part in c.split("*"))
        return re.match("^" + rx + "$", text, re.S) is not None
    return text == c


class Approvals(object):
    def __init__(self, roots):
        self.profile = set()
        self.lines = set()         # the profile's commands of several lines, each line normalized
        self.env = []              # what each profile's verify.e2e_env declares
        self.rules = {"allow": [], "ask": [], "deny": []}
        self.ps_rules = {"allow": [], "ask": [], "deny": []}       # `PowerShell(…)` ones
        for r in roots:
            p = os.path.join(r, ".claude", "profile.json")
            prof = self._load(p)
            self.env.append(e2e_env(prof))
            for c in profile_commands(prof):
                self.lines.add(norm_lines(c))
                self.profile.add(norm_cmd(c))
                self.profile.add(norm_cmd(c + QUIET_SUFFIX))
        self.profile.add(norm_cmd(SECURITY_MARKER))
        cfg = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.join(home_dir(), ".claude")
        files = [os.path.join(cfg, "settings.json")]
        for r in roots:
            files += [os.path.join(r, ".claude", "settings.json"),
                      os.path.join(r, ".claude", "settings.local.json")]
        for f in files:
            data = self._load(f)
            perms = data.get("permissions") if isinstance(data, dict) else None
            if not isinstance(perms, dict):
                continue
            for kind in ("allow", "ask", "deny"):
                lst = perms.get(kind)
                for rule in lst if isinstance(lst, list) else []:
                    m = RULE_RE.match(rule) if isinstance(rule, str) else None
                    if m:
                        self.rules[kind].append((rule.strip(), m.group(1)))
                    m = PS_RULE_RE.match(rule) if isinstance(rule, str) else None
                    if m:
                        self.ps_rules[kind].append((rule.strip(), m.group(1)))

    @staticmethod
    def _load(path):
        if not os.path.isfile(path):
            return None
        try:
            with open(path, "r", encoding="utf-8") as fh:
                return json.load(fh)
        except Exception as e:
            warn("%s is unreadable (%s) — its commands and rules approve nothing" % (path, e))
            return None

    @staticmethod
    def simple_commands(text):
        """[(text, plain)] for each simple command, where plain = no substitution, subshell,
        heredoc, function or file redirection, and no expansion of the whole text that may do
        more than give a text (shell.py parse_plain): only those can be approved by an allow rule.
        None when the text can't be parsed."""
        try:
            segs, plain_text = parse_plain(text)
        except ParseError:
            return None
        out = []
        for seg in segs:
            if not seg.words:
                continue
            plain = plain_text and plain_builtin(seg.words[0].value, seg.words[1:]) and not (
                seg.subshell or seg.funcdef or seg.heredocs
                or any(w.substs for w in seg.words)
                or any(r.target.substs for r in seg.redirs))
            for r in seg.redirs:
                if r.target.dynamic:
                    plain = False
                elif not (r.op == ">&" and DUP_TARGET_RE.match(r.target.value)) \
                        and not (r.op in (">", ">>", "&>") and r.target.value == "/dev/null"):
                    plain = False
            out.append((" ".join(w.raw for w in seg.words), plain))
        return out

    def env_declared(self, given, ident):
        """Is `NAME=value` in a profile's verify.e2e_env: the value as written there, or with
        {port} and {log} (the dev server's log of run `ident`) already substituted?"""
        name, eq, value = given.partition("=")
        for env in self.env:
            want = env.get(name) if eq else None
            if want is None:
                continue
            if value == want:
                return True
            rx = "".join(r"\d{1,5}" if t == "{port}"
                         else r"(?:[^\n]*/)?" + re.escape(ident) + r"\.verify/dev\.log" if t == "{log}"
                         else re.escape(t) for t in re.split(r"(\{port\}|\{log\})", want))
            if re.match("^(?:" + rx + r")\Z", value) and ".." not in value.split("/"):
                return True
        return False

    def in_profile(self, cmd):
        """Is `cmd` one of the profile's own commands, word for word?"""
        return norm_cmd(cmd) in self.profile and ("\n" not in cmd.strip() or norm_lines(cmd) in self.lines)

    def judge(self, cmd):
        """("deny"|"ask", why) for a settings deny/ask rule, "allow" when approved, else None."""
        parts = self.simple_commands(cmd)
        for kind in ("deny", "ask"):
            for text, _ in parts or []:
                for rule, content in self.rules[kind]:
                    if content is not None and content.strip() not in ("", "*") \
                            and rule_matches(content, text):
                        return kind, ("`%s` matches `%s` in permissions.%s of the Claude Code "
                                      "settings" % (text, rule, kind))
        # (a line break ends a command: `make\nclean` is not the profile's `make clean`)
        if self.in_profile(cmd):
            return "allow"
        if parts and all(plain and any(rule_matches(c, t) for _, c in self.rules["allow"])
                         for t, plain in parts):
            return "allow"
        return None

    def judge_powershell(self, read):
        """`judge` for a PowerShell call (its PsReading). A `Bash(…)` rule refuses or asks here too;
        only a `PowerShell(…)` one approves: the same words may be another command there."""
        parts = ps_spellings(read)
        for kind in ("deny", "ask"):
            for texts, _, _ in parts:
                for rule, content in self.ps_rules[kind] + self.rules[kind]:
                    if content is not None and content.strip() not in ("", "*") and ps_rule_matches(content, texts):
                        return kind, ("`%s` matches `%s` in permissions.%s of the Claude Code "
                                      "settings" % (texts[0], rule, kind))
        if read.plain is not None and self.in_profile(read.source):
            return "allow"
        return "allow" if ps_allows(read, [c for _, c in self.ps_rules["allow"]]) else None
