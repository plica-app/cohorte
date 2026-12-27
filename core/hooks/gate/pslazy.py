"""The PowerShell reader is compiled when a call needs it: a Bash call does not pay for it.

The build (scripts/build-gate.mjs) puts the modules psparse to powershell in gate.py as the text of
`PS_SOURCE`, as they are written. From the source tree they are modules like the others.
"""

PS_SOURCE, PS_LINE = None, 0


def load_powershell():
    """To call before anything of these modules is used. An exception here is a call that cannot be
    judged: refused (main.py `hook`)."""
    global PS_SOURCE
    if PS_SOURCE is not None:
        # (the empty lines: a traceback names the line of this file)
        exec(compile("\n" * PS_LINE + PS_SOURCE, load_powershell.__code__.co_filename, "exec"), globals())
        PS_SOURCE = None
