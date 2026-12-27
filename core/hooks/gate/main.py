"""Output envelopes and the entry points.

`emit` prints Claude Code's `hookSpecificOutput` envelope; `hook` reads a payload and fails
closed in an active project; `check_cli` is the `--check` / `--check-dispatch` mode for
scripts and humans; `main` dispatches between them. The `__main__` guard is last: a crash
must never read as "allow".
"""

import json
import os
import re
import shlex
import sys

from .runtime import LIMIT_S, TooSlow, warn, watch
from .context import Ctx
from .pslazy import load_powershell
from .powershell import read_powershell
from .evaluate import default_cwd, DISPATCH_TOOLS, evaluate, SHELL_TOOLS, UNATTENDED_MODES

# ── entry points ─────────────────────────────────────────────────────────────
def emit(decision, reason):
    sys.stdout.write(json.dumps({"hookSpecificOutput": {
        "hookEventName": "PreToolUse",
        "permissionDecision": decision,
        "permissionDecisionReason": reason,
    }}) + "\n")


def refusal(e):
    """The sentence for a call the gate could not judge; the error itself goes to stderr, for whoever mends it."""
    if isinstance(e, TooSlow):
        return ("Cohorte gate: this call takes more than %d seconds to check, so it is refused (fail closed). "
                "Agent: split it into shorter, plainer commands." % LIMIT_S)
    warn("%s: %s" % (type(e).__name__, e))
    return ("Cohorte gate failed closed: the gate met an error of its own while it read this call, so nothing was "
            "checked and the call is refused. Agent: write it as plainer commands, one per call, and tell the human.")


def is_active_fallback(payload=None):
    try:
        cwd = None
        if isinstance(payload, dict) and isinstance(payload.get("cwd"), str) \
                and os.path.isdir(payload["cwd"]):
            cwd = payload["cwd"]
        return Ctx(cwd or default_cwd(), None).active
    except Exception:
        return True


def hook(raw):
    try:
        payload = json.loads(raw) if raw and raw.strip() else None
    except Exception:
        payload = None
    if not isinstance(payload, dict):
        # Not a payload at all ⇒ nothing to gate. Something that looks like a tool call we
        # can't read ⇒ refuse it in an active project (fail closed).
        if re.search(r'"tool_(name|input)"', raw or "") and is_active_fallback():
            emit("deny", "Cohorte gate: the hook payload is not valid JSON, so this tool call "
                 "can't be checked — refused for safety (fail closed).")
        return 0
    tool = payload.get("tool_name")
    done = watch()
    try:
        decision = evaluate(payload)
        done()
    except (Exception, TooSlow) as e:
        done()
        if (not isinstance(tool, str) or tool in SHELL_TOOLS or tool in DISPATCH_TOOLS) \
                and (isinstance(e, TooSlow) or is_active_fallback(payload)):      # (nothing is slow elsewhere)
            emit("deny", refusal(e))
        return 0
    if decision:
        emit(*decision)
    return 0


def check_cli(argv):
    mode = argv[0]
    rest = argv[1:]
    cwd = os.getcwd()
    unattended = False
    shell = "Bash"
    i = 0
    while i < len(rest):
        a = rest[i]
        if a == "--":
            i += 1
            break
        if a == "--unattended":
            unattended = True
        elif a == "--cwd" and i + 1 < len(rest):
            cwd = rest[i + 1]
            i += 1
        elif a.startswith("--cwd="):
            cwd = a[6:]
        elif a.startswith("--shell=") or a == "--shell" and i + 1 < len(rest):
            i += a == "--shell"
            shell = {"bash": "Bash", "powershell": "PowerShell", "pwsh": "PowerShell"}.get(
                (a[8:] if a != "--shell" else rest[i]).lower())
        else:
            break
        i += 1
    words = rest[i:]
    if not words or shell is None:
        sys.stderr.write("usage: cohorte-gate.cjs %s [--cwd DIR] [--unattended] [--shell bash|powershell] [--] <%s>\n"
                         % (mode, "command" if mode == "--check" else "subagent_type"))
        return 2
    subject = words[0] if len(words) == 1 else " ".join(shlex.quote(w) for w in words)
    payload = {"cwd": os.path.abspath(cwd),
               "permission_mode": "bypassPermissions" if unattended else "default"}
    if mode == "--check":
        payload["tool_name"] = shell
        payload["tool_input"] = {"command": subject}
    else:
        payload["tool_name"] = "Agent"
        payload["tool_input"] = {"subagent_type": subject}
    done = watch()
    try:
        decision = evaluate(payload)
        if not decision and mode == "--check":
            decision = approval(payload)
        done()
    except (Exception, TooSlow) as e:
        done()
        decision = ("deny", refusal(e))
    if decision and decision[0] == "allow":       # safe.py: allowed outright
        print("gate: allow")
        return 0
    if not decision:
        print("gate: allow")
        return 0
    if decision[0] == "defer":
        print("gate: defer — %s" % decision[1])
        return 3
    print("gate: %s — %s" % decision)
    return 2 if decision[0] == "deny" else 1


def approval(payload):
    """For `--check` once no gate rule denies or asks: None (allow) when the gate is inert here
    or the command is approved (approve.py), else ("defer", why) — Claude Code's own permission
    would decide, so a script running the command unprompted must treat it as an "ask"."""
    ctx = Ctx(payload["cwd"], payload["permission_mode"])
    if not ctx.active:
        return None
    cmd = payload["tool_input"]["command"]
    if payload["tool_name"] == "PowerShell":
        load_powershell()
        verdict = ctx.approvals().judge_powershell(read_powershell(cmd))
    else:
        verdict = ctx.approvals().judge(cmd)
    if verdict == "allow":
        return None
    if verdict is not None:
        level, why = verdict
        if level == "ask" and payload["permission_mode"] in UNATTENDED_MODES:
            level = "deny"
        return level, "Cohorte gate: " + why
    return ("defer", "no gate rule matches; it is not a command of the project's profile "
            "(.claude/profile.json) nor covered by a permissions.allow rule, so Claude Code's "
            "own permission would decide — a script must ask before running it")


def _utf8_streams():
    """Claude Code reads hook output as UTF-8; Windows consoles default to a code page. A byte
    that is no UTF-8 (a lone surrogate in a reason) is written escaped, never a crash."""
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8", errors="backslashreplace")
        except Exception:
            pass


def main():
    _utf8_streams()
    argv = sys.argv[1:]
    if argv and argv[0] in ("--check", "--check-dispatch"):
        return check_cli(argv)
    try:
        data = sys.stdin.buffer.read()
    except Exception as e:
        # Could not even read the call: refuse it in an active project (fail closed).
        if is_active_fallback():
            emit("deny", "Cohorte gate: the hook payload could not be read (%s) — refused for "
                 "safety (fail closed)." % type(e).__name__)
        return 0
    return hook(data.decode("utf-8", errors="replace"))


if __name__ == "__main__":
    try:
        sys.exit(main())
    except SystemExit:
        raise
    except BaseException as e:   # last resort: a crash must not read as "allow"
        if sys.argv[1:2] in (["--check"], ["--check-dispatch"]):
            os._exit(2)          # (read by its exit code: 0 would be "allow")
        try:
            emit("deny", refusal(e))
        except Exception:
            pass
        sys.exit(0)
