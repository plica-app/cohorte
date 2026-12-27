#!/usr/bin/env python3
"""pty-run.py for Windows: runs a command on a pseudo-console (ConPTY), with the same contract.

    python scripts/ci/conpty-run.py [--screen] <command> [args…]

What arrives on our stdin is typed (a line feed is the Enter key; EOF on our stdin is ^Z at the start of a line, what
ends an input at a Windows console; ^C is Ctrl-C; a NUL closes the terminal, as its window's cross does), what the command shows comes out on our stdout, and we exit with its exit code.
Echo is off, so the output holds only what the command wrote.

A pseudo-console does not relay what is written to it: it keeps a screen, and sends the differences. They are applied
to a screen kept here, and what comes out is
  - without --screen: its text, as it grows, line by line — what a pipe would have received;
  - with --screen: the whole screen each time it changed (so whoever waits for a word finds it in what came since),
    with the private modes and titles the command set, as they came.
Standard library only (ctypes).
"""
import ctypes
import os
import re
import subprocess
import sys
import threading
import time
import unicodedata
from ctypes import wintypes as w

k = ctypes.WinDLL("kernel32", use_last_error=True)


def inner(args):
    """On the pseudo-console: echo off, then the command on it."""
    con_in = open("CONIN$", "rb", 0)  # (Python opens a console for both, whatever is asked: Node needs both)
    con_out = open("CONOUT$", "wb", 0)
    import msvcrt
    import signal
    k.SetConsoleCtrlHandler(None, False)  # what started us may have Ctrl-C ignored (a CI runner does), and that is inherited
    signal.signal(signal.SIGINT, lambda *_: None)  # Ctrl-C is the command's (a handler is not inherited, "ignore" is)
    h = w.HANDLE(msvcrt.get_osfhandle(con_in.fileno()))
    mode = w.DWORD()
    if k.GetConsoleMode(h, ctypes.byref(mode)):
        k.SetConsoleMode(h, mode.value & ~0x4)  # ENABLE_ECHO_INPUT
    return subprocess.Popen(args, stdin=con_in, stdout=con_out, stderr=con_out).wait()


if sys.argv[1] == "--inner":
    sys.exit(inner(sys.argv[2:]))

SCREEN = sys.argv[1] == "--screen"
ARGS = sys.argv[2:] if SCREEN else sys.argv[1:]
COLS, ROWS = (100, 30) if SCREEN else (4000, 200)  # text: wide enough that no line wraps


class Screen:
    """What the pseudo-console draws, and the lines that scrolled off its top."""

    SEQ = re.compile(r"\x1b\[([0-?]*)[ -/]*([@-~])|\x1b\]([^\x07\x1b]*)(?:\x07|\x1b\\)|\x1b[()][0-9A-B]|\x1b[=>78MDEc]")
    PART = re.compile(r"\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]*\x1b?|[()]?)?$")

    def __init__(self):
        self.gone, self.rows, self.y, self.x, self.left = [], [[] for _ in range(ROWS)], 0, 0, ""

    def put(self, c):
        row = self.rows[self.y]
        wide = 2 if unicodedata.east_asian_width(c) in "WF" else 1
        if unicodedata.combining(c):
            if row and 0 < self.x <= len(row):
                row[self.x - 1] += c
            return
        if self.x + wide > COLS:
            self.x = 0
            self.feed_line()
            row = self.rows[self.y]
        while len(row) < self.x + wide:
            row.append(" ")
        row[self.x] = c
        if wide == 2:
            row[self.x + 1] = ""
        self.x += wide

    def feed_line(self):
        if self.y < ROWS - 1:
            self.y += 1
        else:
            self.gone.append("".join(self.rows.pop(0)))
            self.rows.append([])

    def csi(self, params, end):
        n = [int(p) if p.isdigit() else 0 for p in params.split(";")]
        one = max(1, n[0])
        row = self.rows[self.y]
        if end in "Hf":
            self.y, self.x = min(ROWS, one) - 1, max(1, n[1] if len(n) > 1 else 1) - 1
        elif end == "A":
            self.y = max(0, self.y - one)
        elif end == "B":
            self.y = min(ROWS - 1, self.y + one)
        elif end == "C":
            self.x += one
        elif end == "D":
            self.x = max(0, self.x - one)
        elif end == "G":
            self.x = one - 1
        elif end == "d":
            self.y = min(ROWS, one) - 1
        elif end == "K":
            if n[0] == 0:
                del row[self.x:]
            elif n[0] == 1:
                row[:self.x + 1] = [" "] * min(len(row), self.x + 1)
            else:
                row.clear()
        elif end == "X":
            for i in range(self.x, min(len(row), self.x + one)):
                row[i] = " "
        elif end == "J":
            if n[0] == 0:
                del row[self.x:]
            for r in self.rows[self.y + 1 if n[0] == 0 else 0:]:
                if n[0] != 1:
                    r.clear()

    def feed(self, text):
        """→ the private modes and titles among it, as they came"""
        text, kept, at = self.left + text, [], 0
        cut = self.PART.search(text)
        self.left = text[cut.start():] if cut else ""
        text = text[:cut.start()] if cut else text
        while at < len(text):
            c = text[at]
            if c == "\x1b":
                m = self.SEQ.match(text, at)
                if m:
                    if m.group(3) is not None or (m.group(1) or "").startswith("?"):
                        kept.append(m.group(0))
                    elif m.group(2):
                        self.csi(m.group(1), m.group(2))
                    at = m.end()
                    continue
            elif c == "\r":
                self.x = 0
            elif c == "\n":
                self.feed_line()
            elif c == "\b":
                self.x = max(0, self.x - 1)
            elif c >= " ":
                self.put(c)
            at += 1
        return "".join(kept)

    def shown(self):
        return "\r\n".join("".join(r).rstrip() for r in self.rows)

    def text(self):
        """All that was written, up to the cursor."""
        here = "".join(self.rows[self.y])[:self.x].ljust(self.x)
        return "\r\n".join(self.gone + ["".join(r) for r in self.rows[:self.y]] + [here])


class COORD(ctypes.Structure):
    _fields_ = [("X", ctypes.c_short), ("Y", ctypes.c_short)]


class STARTUPINFOEX(ctypes.Structure):
    _fields_ = [("cb", w.DWORD), ("lpReserved", w.LPWSTR), ("lpDesktop", w.LPWSTR), ("lpTitle", w.LPWSTR),
                ("dwX", w.DWORD), ("dwY", w.DWORD), ("dwXSize", w.DWORD), ("dwYSize", w.DWORD),
                ("dwXCountChars", w.DWORD), ("dwYCountChars", w.DWORD), ("dwFillAttribute", w.DWORD),
                ("dwFlags", w.DWORD), ("wShowWindow", w.WORD), ("cbReserved2", w.WORD), ("lpReserved2", ctypes.c_void_p),
                ("hStdInput", w.HANDLE), ("hStdOutput", w.HANDLE), ("hStdError", w.HANDLE),
                ("lpAttributeList", ctypes.c_void_p)]


class PROCESS_INFORMATION(ctypes.Structure):
    _fields_ = [("hProcess", w.HANDLE), ("hThread", w.HANDLE), ("dwProcessId", w.DWORD), ("dwThreadId", w.DWORD)]


P = ctypes.POINTER
k.CreatePipe.argtypes = [P(w.HANDLE), P(w.HANDLE), ctypes.c_void_p, w.DWORD]
k.CreatePseudoConsole.argtypes = [COORD, w.HANDLE, w.HANDLE, w.DWORD, P(w.HANDLE)]
k.CreatePseudoConsole.restype = ctypes.c_long
k.ClosePseudoConsole.argtypes = [w.HANDLE]
k.ClosePseudoConsole.restype = None
k.InitializeProcThreadAttributeList.argtypes = [ctypes.c_void_p, w.DWORD, w.DWORD, P(ctypes.c_size_t)]
k.UpdateProcThreadAttribute.argtypes = [ctypes.c_void_p, w.DWORD, ctypes.c_size_t, w.HANDLE, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_void_p]
k.CreateProcessW.argtypes = [w.LPCWSTR, w.LPWSTR, ctypes.c_void_p, ctypes.c_void_p, w.BOOL, w.DWORD, ctypes.c_void_p, w.LPCWSTR, P(STARTUPINFOEX), P(PROCESS_INFORMATION)]
k.ReadFile.argtypes = [w.HANDLE, ctypes.c_void_p, w.DWORD, P(w.DWORD), ctypes.c_void_p]
k.WriteFile.argtypes = [w.HANDLE, ctypes.c_char_p, w.DWORD, P(w.DWORD), ctypes.c_void_p]
k.WaitForSingleObject.argtypes = [w.HANDLE, w.DWORD]
k.GetExitCodeProcess.argtypes = [w.HANDLE, P(w.DWORD)]
k.CloseHandle.argtypes = [w.HANDLE]


def must(ok, what):
    if not ok:
        raise ctypes.WinError(ctypes.get_last_error(), what)


in_r, in_w, out_r, out_w, hpc = w.HANDLE(), w.HANDLE(), w.HANDLE(), w.HANDLE(), w.HANDLE()
must(k.CreatePipe(ctypes.byref(in_r), ctypes.byref(in_w), None, 0), "CreatePipe")
must(k.CreatePipe(ctypes.byref(out_r), ctypes.byref(out_w), None, 0), "CreatePipe")
if k.CreatePseudoConsole(COORD(COLS, ROWS), in_r, out_w, 0, ctypes.byref(hpc)) != 0:
    sys.exit("conpty-run: no pseudo-console on this Windows")
size = ctypes.c_size_t()
k.InitializeProcThreadAttributeList(None, 1, 0, ctypes.byref(size))
attrs = ctypes.create_string_buffer(size.value)
must(k.InitializeProcThreadAttributeList(attrs, 1, 0, ctypes.byref(size)), "InitializeProcThreadAttributeList")
must(k.UpdateProcThreadAttribute(attrs, 0, 0x20016, hpc, ctypes.sizeof(w.HANDLE), None, None), "UpdateProcThreadAttribute")
si = STARTUPINFOEX()
si.cb = ctypes.sizeof(si)
si.dwFlags = 0x100  # STARTF_USESTDHANDLES, none given: else it would get OUR pipes instead of the pseudo-console
si.lpAttributeList = ctypes.cast(attrs, ctypes.c_void_p)
pi = PROCESS_INFORMATION()
line = ctypes.create_unicode_buffer(subprocess.list2cmdline([sys.executable, os.path.abspath(__file__), "--inner"] + ARGS))
must(k.CreateProcessW(None, line, None, None, False, 0x80000, None, None, ctypes.byref(si), ctypes.byref(pi)), "CreateProcess")
k.CloseHandle(in_r)
k.CloseHandle(out_w)


def type_in(data):
    k.WriteFile(in_w, data, len(data), ctypes.byref(w.DWORD()), None)


chunks, lock, ended = [], threading.Lock(), threading.Event()


def read_out():
    buf, n = ctypes.create_string_buffer(65536), w.DWORD()
    while k.ReadFile(out_r, buf, 65536, ctypes.byref(n), None) and n.value:
        with lock:
            chunks.append(buf.raw[:n.value])
    ended.set()


def read_in():
    while True:
        data = os.read(0, 65536)
        if not data:
            break
        if b"\0" in data:
            k.ClosePseudoConsole(hpc)
            return
        type_in(data.replace(b"\n", b"\r"))
    if not SCREEN:
        type_in(b"\x1a\r")


out = sys.stdout.buffer
screen, said, asked = Screen(), "", False
decoder = __import__("codecs").getincrementaldecoder("utf-8")("replace")


def draw():
    """Applies what came, prints what it changed."""
    global said, asked
    with lock:
        data = b"".join(chunks)
        chunks.clear()
    if not data:
        return False
    text = decoder.decode(data)
    if "\x1b[c" in text and not asked:  # the pseudo-console asks its terminal who it is, and waits for the answer
        asked = True
        type_in(b"\x1b[?61c")
    if "\x1b[6n" in text:
        type_in(b"\x1b[1;1R")
    kept = screen.feed(text)
    if SCREEN:
        now = screen.shown()
        out.write((kept + ("\r\n" + now + "\r\n" if now != said else "")).encode())
    else:
        now = screen.text()
        same = len(os.path.commonprefix([said, now]))
        if same < len(said):  # it went back over what was printed: the rest again, on a line of its own
            out.write(b"\r\n")
        out.write(now[same:].encode())
    said = now
    out.flush()
    return True


threading.Thread(target=read_out, daemon=True).start()
threading.Thread(target=read_in, daemon=True).start()
while k.WaitForSingleObject(pi.hProcess, 20) != 0:
    draw()
time.sleep(0.1)
threading.Thread(target=lambda: k.ClosePseudoConsole(hpc), daemon=True).start()  # may wait until all is read
while not ended.wait(0.02):
    draw()
draw()
code = w.DWORD()
k.GetExitCodeProcess(pi.hProcess, ctypes.byref(code))
out.flush()
os._exit(code.value & 0xFF if code.value < 0x80000000 else 1)
