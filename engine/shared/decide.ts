// What `cohorte ui` shows when a ticket waits on the developer: the points to decide, what is proven and what is not,
// what changed. Types only — engine/src/decide.ts, prred.ts and changes.ts fill them, engine/tui draws them.
// Every text here was written by an agent, a CI job or the project: the screen cleans it before it draws it.

/** One reservation of the spec: `kind` is the readiness check that raised it (risk, ambiguity, rollback). */
export interface DecidePoint { kind: string; where: string; what: string; needs: string }
/** One thing no stage can do. */
export interface DecideItem { item: string; why: string; needs: string }
/** Findings of the review, counted by severity, and the first one in its own words. */
export interface DecideFindings { counts: { severity: string; n: number }[]; first: string }
export interface Unproven { text: string; why: string; /** the developer already left it open at CP2 */ deferred: boolean }
/** `ids`: the first ones proven, when the criteria carry ids; `by`: what proved them, from the reports. */
export interface Proven { n: number; ids: string[]; by: string[] }

/** A choice made without the developer and not signed off yet; `why`: what settled it. */
export interface DecidedChoice { question: string; chosen: string; why: string }
/** What shipping signs off: the choices, and how many steps (a checkpoint) were answered outside this screen. */
export interface Decided { choices: DecidedChoice[]; steps: number }

/**
 * `reservations`, `out-of-reach`: those CP2s, read into their parts. `stopped`: any other CP2 (its reason says it).
 * `ready`: a CP3 on a clean review. `held`: a CP3 for another reason (the ship failed, the branch was not pushed).
 */
export interface DecideView {
  kind: 'reservations' | 'out-of-reach' | 'stopped' | 'ready' | 'held';
  points: DecidePoint[]; items: DecideItem[];
  /** The criteria of the spec: `total` of them, `open` not proven. `unproven` also holds what is open and is no criterion (`more`). */
  criteria: { total: number; open: number; more: number }; unproven: Unproven[]; proven: Proven;
  /** What the review still holds open (CP2), or left aside (CP3). */
  findings: DecideFindings | null;
  /** CP3: what was decided on the developer's behalf. */
  decided: Decided;
  /** CP3: the time the stages worked, and the time the developer was waited on before this checkpoint. */
  time: { workMs: number; waitedMs: number } | null;
  /** CP3: why nothing can be said of the criteria (`its worktree is gone`): no count above means anything then. */
  unread?: string;
}

/** One failing job of an open PR: its first errors, or `why` its log says nothing. */
export interface RedCheck { name: string; tookMs: number | null; errors: string[]; why: string }
/**
 * What `o` does on a red PR: `start` a fix round, `ask` first (the project's autonomy, the rounds used up, or a round that
 * changed nothing), or nothing — `off` (the profile allows no fix round), `other` (no job failed on the code), `gone` (no
 * worktree to repair it in), `unpushed` (its last commit never reached the PR), `late` (the forge still shows the commit
 * before the last push), `elsewhere` (a commit the worktree does not have).
 */
export type RedNext = 'start' | 'ask' | 'off' | 'other' | 'gone' | 'unpushed' | 'late' | 'elsewhere';
export interface RedView {
  pr: number; failed: RedCheck[]; /** red without being a failure of the code */ other: { name: string; conclusion: string }[];
  passed: number | null; /** the logs are being read */ reading: boolean; next: RedNext; cap: number; rounds: number; /** something more to say of them, whole */ note: string;
}

export interface ChangedFile { path: string; status: 'A' | 'M' | 'D'; plus: number; minus: number; binary: boolean; untracked: boolean; /** too many or too large to be counted */ uncounted?: boolean; /** taken out of git's index, still on disk */ loose?: boolean }
export interface ChangeGroup { name: string; files: ChangedFile[]; plus: number; minus: number }
/** `more`: files left out of the list (it is bounded); `error`: git could not say. */
export interface ChangesView { base: string; groups: ChangeGroup[]; files: number; more: number; error: string }
/** A hunk's heading, a line of it (`o`, `n`: its number before and after), or a note of git's. */
export type DiffLine = { hunk: string } | { s: '+' | '-' | ' '; o: number | null; n: number | null; t: string } | { note: string };
export interface FileDiff { path: string; state: string; lines: DiffLine[]; /** why there is nothing to read, or that the end was cut */ note: string }
