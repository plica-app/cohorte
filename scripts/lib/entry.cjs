'use strict';
// The last line of every entry point — the same seven times:
//
//   module.exports = { main };
//   if (require.main === module) runMain(main, { name: 'ship-check' });
//
// runMain(main, opts) calls main(process.argv.slice(2)) — sync or async — and sets process.exitCode from what it
// returns. It never calls process.exit() after main wrote something: on Windows that can cut piped output.
//
// What it adds around main, so that no port has to remember it:
//   - a closed stdout or stderr is not a crash. A reader that leaves early (`… | head -1`, a caller that stopped
//     listening) makes Node emit `write EPIPE` on the stream; unhandled, that is a stack trace and exit 1 — after
//     the work was done (the stamp written, the card moved). The script ends with its own exit code, as the .sh
//     did behind its pipe. What could not be written is lost, which is what the reader asked for.
//   - an interrupt ends the script the same way everywhere: 130 on Ctrl-C (SIGINT, and Ctrl-Break on Windows),
//     143 on SIGTERM, 129 when the terminal closes (SIGHUP) — 128 + the signal's number, as a shell reports it —
//     and it ends through process.exit(), so the 'exit' hooks run: the temp folders of lib/files.cjs tempDir are
//     removed and a lock is released, instead of being left for the next run to find. A script that listens to a
//     signal itself (preflight and verify-run, while they have process trees to stop) keeps the say: ours then
//     does nothing. A script whose main is synchronous cannot be interrupted half-way — Node hands it the signal
//     when main returns: its work is done, it cleans up and ends with its OWN code (the card was moved: exit 0).
//   - an exception nobody caught is ONE line on stderr, `<name>: internal error — <message>`, and exit
//     opts.crashCode (default 1). COHORTE_DEBUG=1 adds the stack. Never a raw stack trace in an agent's context.

/** A stream whose reader left must not take the process down: its 'error' is handled (and ignored). */
function quietPipes(streams = [process.stdout, process.stderr]) {
  for (const s of streams) {
    if (!s || s.cohorteQuiet) continue;
    s.cohorteQuiet = true;
    s.on('error', () => { /* EPIPE, EOF, a closed console: nobody is reading */ });
  }
}

const SIGNAL_CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129, ...(process.platform === 'win32' ? { SIGBREAK: 130 } : {}) };
/**
 * End with 128 + n on an interrupt, through process.exit() (the 'exit' hooks clean up) — unless the script has a
 * listener of its own for that signal at that moment, or `state.finished` (main returned: nothing to interrupt).
 * → a function that removes the listeners.
 */
function exitOnSignals(state = {}) {
  const installed = [];
  for (const [sig, code] of Object.entries(SIGNAL_CODES)) {
    const h = () => {
      if (state.finished || process.listenerCount(sig) > 1) return;
      process.exit(code);
    };
    try { process.on(sig, h); installed.push([sig, h]); } catch { /* a signal this OS does not have */ }
  }
  return () => { for (const [sig, h] of installed) process.removeListener(sig, h); };
}

/**
 * Run an entry point's main. opts: name (the message prefix, e.g. 'ship-check') · crashCode (exit code of an
 * uncaught exception, default 1) · argv (default process.argv.slice(2)).
 */
function runMain(main, opts = {}) {
  quietPipes();
  const crashed = (e) => {
    const name = opts.name || 'cohorte';
    const what = e && e.message ? e.message : String(e);
    try { process.stderr.write(`${name}: internal error — ${process.env.COHORTE_DEBUG && e && e.stack ? e.stack : what}\n`); } catch { /* stderr is gone too */ }
    process.exitCode = opts.crashCode === undefined ? 1 : opts.crashCode;
  };
  const state = { finished: false };
  const restore = exitOnSignals(state);
  const finished = (code) => { state.finished = true; restore(); process.exitCode = Number.isInteger(code) ? code : 0; };
  const failed = (e) => { state.finished = true; restore(); crashed(e); };
  let r;
  try { r = main(opts.argv || process.argv.slice(2)); } catch (e) { failed(e); return; }
  if (r && typeof r.then === 'function') r.then(finished, failed); else finished(r);
}

module.exports = { runMain, quietPipes, exitOnSignals, SIGNAL_CODES };
