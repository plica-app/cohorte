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
  const finished = (code) => { process.exitCode = Number.isInteger(code) ? code : 0; };
  let r;
  try { r = main(opts.argv || process.argv.slice(2)); } catch (e) { crashed(e); return; }
  if (r && typeof r.then === 'function') r.then(finished, crashed); else finished(r);
}

module.exports = { runMain, quietPipes };
