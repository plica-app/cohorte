'use strict';
// Everything the ported scripts share, in one require:
//   const { run, git, readText, writeAtomic, parseArgs, readProfile } = require('./lib/index.cjs');
// proc.cjs processes · files.cjs text, paths, temp, locks · args.cjs arguments · config.cjs profile and yaml ·
// git.cjs git · entry.cjs the last line of an entry point · commands.cjs the profile's
// commands against the subset (docs/reference/scripts.md#commands) · oldgate.cjs a project gate older than these scripts ·
// python.cjs the gate, and the Python it runs on.
// Not here: isolation.cjs, which the isolation scripts rendered in a project require by itself.
module.exports = {
  ...require('./proc.cjs'),
  ...require('./files.cjs'),
  ...require('./args.cjs'),
  ...require('./config.cjs'),
  ...require('./git.cjs'),
  ...require('./entry.cjs'),
  ...require('./commands.cjs'),
  ...require('./oldgate.cjs'),
  ...require('./python.cjs'),
};
