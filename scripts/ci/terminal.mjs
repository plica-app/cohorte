// A person at a terminal, for the suites: the program and arguments that run a command on a pseudo-terminal, where what
// is written on stdin is typed. `screen`: a full-screen program (what is on the screen, each time it changed).

import { spawn } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
export const onTerminal = (argv, { screen = false } = {}) => (process.platform === "win32"
  ? ["python3", [join(here, "conpty-run.py"), ...(screen ? ["--screen"] : []), ...argv]]
  : ["python3", [join(here, "pty-run.py"), ...argv]]);

/**
 * `spawn` for a command a person may stop: `press("SIGINT")` is their Ctrl-C, `press("SIGHUP")` their closing the
 * terminal. No process can send either to another on Windows: there it runs on a pseudo-terminal of its own.
 */
export const stoppable = (argv, opts) => {
  if (process.platform !== "win32") { const child = spawn(argv[0], argv.slice(1), opts); return { child, press: (sig) => child.kill(sig) }; }
  const [cmd, args] = onTerminal(argv);
  const child = spawn(cmd, args, { ...opts, stdio: ["pipe", "ignore", "ignore"] });
  return { child, press: (sig) => child.stdin.write(sig === "SIGHUP" ? "\0" : "\x03") };
};
