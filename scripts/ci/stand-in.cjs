'use strict';
// A stand-in for a program found on PATH (`claude`, `gh`, `npm`, a notifier), written in Node, on every OS.
//
//   standIn(dir, name, source)      `dir/<name>` runs `source` (CommonJS) → the path to start it by
//
// macOS and Linux: an executable with a `#!` line. Windows: what `npm i -g` leaves there — the package under
// node_modules, `<name>.cmd` as npm's cmd-shim writes it, and beside it the `sh` script of the same name without an
// extension, which must never be the one that is picked. So the suites go through the way a real `claude` is found.

const fs = require('fs');
const path = require('path');

const cmdShim = (target) => ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
  'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
  `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*`, ''].join('\r\n');

function standIn(dir, name, source, platform = process.platform) {
  const at = path.join(dir, name);
  fs.mkdirSync(dir, { recursive: true });
  if (platform !== 'win32') {
    fs.writeFileSync(at, `#!/usr/bin/env node\n${source}`, { mode: 0o755 });
    fs.chmodSync(at, 0o755); // rewritten: the mode asked at creation is not applied again
    return at;
  }
  const pkg = path.join(dir, 'node_modules', name);
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name, version: '0.0.0', type: 'commonjs' }));
  fs.writeFileSync(path.join(pkg, 'cli.js'), `#!/usr/bin/env node\n${source}`);
  fs.writeFileSync(at, `#!/bin/sh\nexec node "$(dirname "$0")/node_modules/${name}/cli.js" "$@"\n`);
  fs.writeFileSync(`${at}.cmd`, cmdShim(`node_modules\\${name}\\cli.js`));
  return `${at}.cmd`;
}

module.exports = { standIn, cmdShim };
