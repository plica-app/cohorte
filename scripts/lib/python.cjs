'use strict';
// The Python the project gate runs on, and running the gate: core/hooks/gate.cjs, which `cohorte sync` also commits in
// each project — one implementation for the hook and for what asks the gate by itself (`--check`).
//
//   runGate(gate, argv, { env, cwd, timeout })   → { ok: true, status, stdout, stderr, python } · { ok: false, why, fix, noPython? }
//   findPython({ env, gate })                    → { file, args, version } · { missing: true, why, fix, old? }

const fs = require('fs');
const path = require('path');

// From the package: scripts/lib/ beside core/hooks/. Installed: <core>/pipeline/scripts/lib/ and <core>/hooks/.
const PLACES = [path.join(__dirname, '..', '..', 'core', 'hooks', 'gate.cjs'), path.join(__dirname, '..', '..', '..', 'hooks', 'gate.cjs')];
const launcher = () => require(PLACES.find((p) => fs.existsSync(p)) || PLACES[0]);

module.exports = {
  runGate: (...a) => launcher().runGate(...a),
  findPython: (...a) => launcher().findPython(...a),
};
