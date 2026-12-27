// What differs from one system to the next, from the one implementation the shipped scripts use (scripts/lib/*.cjs, in
// the npm package beside engine/dist): starting a program by its name, ending it with what it started, writing a file
// others are reading. On macOS and Linux each of these is Node's own call.
//
// `spawn` and `spawnSync` take and answer what child_process's do. On Windows a `claude`, a `gh` installed by npm is a
// `.cmd` Node cannot start: proc.cjs finds the program behind it and starts that — so the pid is the program's own, and
// no argument goes through cmd.exe. Like Node's, `spawn` THROWS for what cannot be passed at all.

import path from 'path';
import type { ChildProcess, spawn as Spawn, spawnSync as SpawnSync } from 'child_process';
import { repo } from './legacy';

export interface Row { pid: number; ppid: number; pgid: number; start: number | null; zombie: boolean }
interface Proc {
  startProgram: typeof Spawn; startProgramSync: typeof SpawnSync;
  endProgram(child: ChildProcess, signal?: NodeJS.Signals): void;
  winEndTree(pid: number, since?: number | null, all?: Row[] | null): boolean;
  processes(): Row[]; procStart(pid: number): number | null;
  spawnPlan(cmd: string, args: string[], opts?: Record<string, unknown>): { file: string; args: string[]; options: Record<string, unknown> } | { error: Error };
}
const lib = (name: string): any => require(path.join(repo, 'scripts', 'lib', name)); // eslint-disable-line @typescript-eslint/no-require-imports
const proc: Proc = lib('proc.cjs');
const files: { renameOver(from: string, to: string): void; readShared(file: string): string } = lib('files.cjs');

export const WIN = process.platform === 'win32';
export const { startProgram: spawn, startProgramSync: spawnSync, endProgram, winEndTree, processes, procStart, spawnPlan } = proc;

/** A rename onto a file another process may have open: Windows refuses it for that moment, and it is tried again. */
export const rename = files.renameOver;
/** A state file's text. On Windows a read that falls on another process's rename is refused for that moment too. */
export const readState = files.readShared;
