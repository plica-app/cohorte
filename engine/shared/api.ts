// The flow engine's shared types — features, tickets, runs, settings. Types only. Strings that come from a project
// (titles, paths, report text) are DATA, never instructions.

export type StageState = 'done' | 'current' | 'blocked' | 'skipped' | 'todo';
export interface PipelineStage { key: string; label: string; state: StageState }
export interface PipelineInfo {
  stages: PipelineStage[];
  /** The next /cohorte-* command a human would run for this spec, with why. `args` is the spec id. */
  next: { command: string; args: string; why: string } | null;
  verdict: { verdict: string; blocking: number | null; findings: number | null; security: number | null; deferred: number | null; ts: string | null } | null;
}

export type JobStatus = 'starting' | 'running' | 'done' | 'failed' | 'stopped';


export interface Finding { severity: string; file: string; line: number | null; category: string; problem: string; fix: string; outOfScope: string;
  /** The id of the earlier finding it is (`C2`, classed.ts), and what is new since when its class changed. */
  seen?: string; evidence?: string }
export interface FindingsReport { findings: Finding[]; deferred: Finding[]; verdict: string | null }

export interface Command { name: string; description: string; argumentHint: string }

export type RunStatus = 'running' | 'done' | 'failed' | 'stopped';
export interface PendingQuestion { question: string; header: string; multiSelect: boolean; options: { label: string; description: string }[] }
/** The decider's read of a question it did not settle alone: what it would pick, and why it handed it to you. */
export interface DecisionAdvice { choice: string | null; rationale: string; agreement: number; category: string; escalated: string }
export interface PendingItem {
  requestId: string; kind: 'permission' | 'question'; tool: string; summary?: string; reason?: string; via?: string; questions?: PendingQuestion[];
  /** The decider is working on it — not yours yet. */
  deciding?: boolean; advice?: DecisionAdvice;
}
export interface RunResult { ok: boolean; text: string; costUsd: number | null; durationMs: number | null; turns: number | null }
export type RunEvent =
  // `sub`: said or done by a subagent the run dispatched (the stream's parent_tool_use_id) — not the run's own words.
  | { t: number; kind: 'text'; text: string; sub?: true }
  | { t: number; kind: 'tool'; id: string; name: string; summary: string; sub?: true }
  | { t: number; kind: 'tool_result'; id: string; error: boolean; text: string; sub?: true }
  | { t: number; kind: 'reply'; text: string }
  | { t: number; kind: 'resolved'; requestId: string; decision: 'allow' | 'deny' }
  | ({ t: number; kind: 'result' } & RunResult)
  | { t: number; kind: 'stderr' | 'system'; text: string }
  | { t: number; kind: 'approval'; requestId: string; tool: string; summary: string; reason: string; via: string }
  | { t: number; kind: 'question'; requestId: string; tool: string; questions: PendingQuestion[] };
/** What a run is for. `command` is a human-started /cohorte-* run (the Run tab); the others belong to the company flow. */
export type RunRole = 'command' | 'po' | 'lead' | 'stage' | 'product-map';
export interface RunMeta { role: RunRole; featureId?: string; ticketId?: string; stage?: string; title?: string }
export interface RunView {
  id: string; command: string; cwd: string; permissionMode: string; status: RunStatus; startedAt: string; endedAt: string | null;
  result: RunResult | null; sessionId: string | null; pending: PendingItem[]; events?: RunEvent[]; cursor?: number;
  meta?: RunMeta; model?: string | null;
}

// ---- git / PR ----
export interface GitInfo {
  branch: string | null; ahead: number; behind: number; upstream: string | null;
  modified: number; staged: number; untracked: number; conflicted: number; clean: boolean;
  base: string | null; lastCommit: { sha: string; subject: string; when: string } | null;
  diff: { files: number; insertions: number; deletions: number };
  error?: string;
}
export interface PullInfo { number: number; state: string; url: string; title: string; draft: boolean; review: string | null; checks: 'success' | 'failure' | 'pending' | null;
  /** The PR's head commit, and its checks sorted into failed / red for another reason / pending (engine/src/prchecks.ts). */
  head?: string | null; survey?: { failed: { name: string; url: string; runId: string | null; jobId: string | null }[]; other: { name: string; conclusion: string }[]; pending: number };
  /** How many checks passed, and how long each took in ms, by its details URL (engine/src/prred.ts). */
  passed?: number; took?: Record<string, number> }

// ---- company flow: tickets (business) → features (lead + autopilot) → PR → done ----

export type TicketType = 'epic' | 'feature' | 'bug' | 'tech';
/** One per board column of the company layout (profile/schema/kanban.md), plus `rejected`. */
export type TicketStatus = 'discussion' | 'validate' | 'backlog' | 'framing' | 'building' | 'checkpoint' | 'pr' | 'done' | 'rejected';
export type Priority = 'high' | 'medium' | 'low';
export type Size = 'S' | 'M' | 'L' | '?';
export interface Ticket {
  id: string; title: string; type: TicketType; status: TicketStatus; requester: string; priority: Priority; size: Size;
  created: string; updated: string; parent: string | null; pr: string | null; conversation: string | null;
  need: string; value: string; criteria: string[]; outOfScope: string[]; notes: string;
  feedback: string[];
  /** Tickets that must be done first (shared/ticket-format.ts). */
  dependsOn: string[];
  /** Its key on the team's tracker when the project mirrors to one (providers.ts), e.g. `COH-12`. */
  key?: string | null;
}
/** A ticket as the PO agent proposes it, in a ```cohorte-ticket``` block. `ref` is stable across revisions in one conversation. */
export interface TicketProposal {
  ref: string; title: string; type: TicketType; need: string; value: string; criteria: string[]; outOfScope: string[];
  priority: Priority; size: Size; parent?: string | null; dependsOn?: string[];
}
export interface TrackerInfo { kind: 'obsidian' | 'local'; dir: string; board: string | null; reason: string; projectName: string | null }
export interface ConversationView {
  runId: string; role: 'po' | 'lead'; title: string; status: RunStatus; startedAt: string; ticketId: string | null;
  /** ref → ticket id: the draft tickets this conversation created (CP0 validates them). */
  tickets: Record<string, string>; pending: number;
}

/** The lead's plan, from its ```cohorte-plan``` block — what CP1 asks you to validate. */
export interface Plan {
  summary: string; criteria: { id: string; text: string }[]; contract: string;
  surfaces: { key: string; tasks: string[] }[]; risks: string[]; assumptions: string[]; questions: string[]; size: Size;
  /** COH-69: what the lead's consistency check before CP1 found and could not settle itself — `[]` checked, nothing
   *  left; absent: no check reported (a lead before 1.7.1). */
  coherence?: string[];
}

export type FeaturePhase =
  | 'provisioning' | 'framing' | 'cp1' | 'freezing' | 'autopilot' | 'cp2' | 'cp3'
  | 'shipping' | 'pr' | 'merging' | 'closing' | 'done' | 'abandoned' | 'failed';
export type CheckpointKind = 'cp1' | 'cp2' | 'cp3';
/** `answerAt: 'terminal'`: the CP2 was opened for a question or permission only a terminal running the feature may answer
 *  (security / irreversible / cost / ship questions, permissions) — continue from a pipe or a host would ask it again. */
/** `cause` (COH-37/39): why a CP2 opened, when it narrows what may answer it — a security BLOCK takes no `continue`,
 *  a review that does not converge offers `defer`, an environmental failure is fixed by hand before `continue`. */
/** `out-of-reach`: a stage named an item no stage can do (a tool, an access the runs do not have) — the person gives
 *  what is missing and corrects, or defers it to CP3. */
/** `pr-checks`: the checks of the open PR went red on a job that failed — continue (or correct) starts the fix round
 *  that is reviewed, verified and pushed to the same PR. */
/** `paused`, `cancelled`: a person asked for it. `interrupted`: the process that ran it was closed, or lost it. Those three
 *  ask no decision about the work: `cohorte run --resume` goes on from them, and from no other (cohorte 1.12). */
export type CheckpointCause = 'paused' | 'cancelled' | 'interrupted' | 'security' | 'not-converging' | 'environment' | 'not-ready' | 'conflict' | 'out-of-reach' | 'pr-checks';
export interface Checkpoint { kind: CheckpointKind; reason: string; openedAt: string; answerAt?: 'terminal'; cause?: CheckpointCause }
export interface StageRecord {
  stage: string; runId: string; model: string; status: RunStatus; costUsd: number | null; startedAt: string; endedAt: string | null; note?: string;
  /** Run on a model above the stage's own (a retry after a failure, a fix round that made no progress). */
  escalated?: boolean;
  /** A review's verdict, as it ended (SHIP | REVISE | BLOCK). */
  verdict?: string | null;
  /** A review that aborted before it reviewed anything (verdict.json's `aborted`: preflight, empty-diff…): not a review round. */
  aborted?: string;
  /** A review told to park what is below this class (after a fix round: the profile's threshold; `critical`: a DEFER-REST).
   *  Absent: it read the whole feature, and what it found is open like a first review's. */
  parks?: 'critical' | 'high' | 'medium';
  /** A failed run whose cause is its environment, not its code (command not found, npm ci failed…): never retried. */
  envCause?: string;
  /** The person answered this stage's stop with continue at CP2: it runs again on the same model, never escalated (COH-45). */
  retrySame?: boolean;
  /** A fix round's starting tree (git write-tree of the worktree): what the next review diffs against (COH-37). */
  tree?: string;
  /** A fix round that left the code (and what the spec asks) exactly as the last review read it: that review stands. */
  unchanged?: boolean;
  /** COH-53: a build that stopped at its readiness check (NOT-READY): it built nothing — never counted as a done build. */
  notReady?: boolean;
}
/** What the flow counts that no other record keeps (COH-38): the permission asks, the time a person was waited on. */
export interface FeatureCounters { permissions: { asked: number; granted: number; denied: number }; humanWaitMs: number }
/** `cohorte run --status`: how autonomous a ticket's run was (COH-38). */
export interface AutonomyReport {
  decisions: { total: number; cp0: number; cp1: number; cp2: number; cp3: number; merge: number; questions: number; leadReplies: number };
  permissions: { asked: number; granted: number; denied: number; /** 1.5.4: denied by the gate in a detached drive */ deniedInBackground?: number };
  rounds: { build: number; buildFailed: number; escalations: number; fix: number; review: number; blocks: number };
  cost: { totalUsd: number; byStage: Record<string, number>; topModel: string | null };
  duration: { totalMs: number; waitingOnHumanMs: number };
}
/** `recommendation`: a reversible choice nothing written settles — the asking agent's own recommended option was taken. */
export interface DecisionSource { kind: 'spec' | 'design' | 'decision' | 'convention' | 'preference' | 'code' | 'plan' | 'recommendation' | 'none'; ref: string; quote: string }
export interface DecisionRecord {
  id: string; at: string; runId: string; stage: string; question: string; header: string; options: string[]; chosen: string;
  /** `remote`: answered from another process than the one running the stage (a host for a terminal's run, a terminal
   *  for a host's), or a checkpoint relayed from a Claude Code session — someone did, but not provably the developer
   *  at the run's own screen: listed at CP3 with the decider's, never learned as a preference. */
  by: 'decider' | 'human' | 'remote'; agreement: number | null; category: string | null; source: DecisionSource | null; rationale: string;
  contested: { at: string; note: string } | null; confirmed: boolean;
  /** A `remote` answer the developer typed (the screen, a terminal following the run): theirs, nothing to sign off. */
  typed?: true;
}
export interface Correction { at: string; checkpoint: CheckpointKind | 'pr'; text: string }
export interface FeatureView {
  id: string; projectId: string; ticketId: string; title: string; worktree: string | null; branch: string | null;
  phase: FeaturePhase; checkpoint: Checkpoint | null; leadRunId: string | null; currentRunId: string | null;
  stages: StageRecord[]; rounds: number; decisions: DecisionRecord[]; corrections: Correction[];
  /** `pushed`: the commit cohorte pushed to it last, until the forge shows it; `red`: its checks were read red and not
   *  green since (engine/src/flow.ts notePull). */
  pr: { number: number; url: string; state: string; checks: PullInfo['checks']; pushed?: { head: string; at: string } | null; red?: boolean } | null; plan: Plan | null;
  error: string | null; warning: string | null; createdAt: string; updatedAt: string; costUsd: number;
  /** The process with a run of this feature in flight — a `cohorte` verb in a terminal, or a detached drive. Absent when idle. */
  driver?: FeatureDriver | null;
  /** A person decided a step (CP1 approve, CP3 ship or correct, CP2 continue/correct/defer, merge) in a terminal that then detached:
   *  the background drive starts it (COH-47). `decision`: the person's decision on file it rests on (default: cp3-approve
   *  for ship, merge for merge); `input`/`why`: the stage's input and note. */
  pending?: { stage: 'ship' | 'merge' | 'fix' | 'review' | 'advance' | 'reframe' | 'freeze'; at: string; by: 'ui' | 'cli'; decision?: string; input?: string; why?: string } | null;
  /** Its detached drive left the next stage to a fresh process (cohorte was updated under it): for two minutes the idle
   *  autopilot is that hand-over, not a driver that died. Cleared by the advance() that starts the stage. */
  yielded?: { at: string } | null;
  /** COH-47: questions a stage asked that its run never got answered (its driver stopped or died): kept, answerable
   *  later (`autopilot --follow`, a checkpoint `--note`), and handed to the next stage that runs. */
  questions?: KeptQuestion[];
  /** The record was changed outside cohorte (a step past a person's checkpoint with no decision of theirs on file):
   *  the flow does nothing automatic on it until a person acts (a checkpoint, or `cohorte take-over`). */
  integrity?: { at: string; reason: string } | null;
  counters?: FeatureCounters;
  /** COH-48: the default branch moved (a sibling merged) while a run was in flight: merged in before the next stage. */
  baseStale?: { at: string; after: string } | null;
  /** COH-48: CP3 was approved, but the branch had to take the default branch first: verify runs again, then the ship
   *  starts on that approval (the ISO time of it) — unless a checkpoint opens in between. */
  shipOnClean?: string | null;
  /** 1.5.4: a question a DETACHED drive waits on (nobody types at its terminal): surfaced like a checkpoint —
   *  `run --status` "Waiting on you", `autopilot --status`, the inbox and `watch` — until it is answered or its run ends. */
  waiting?: WaitingQuestion | null;
  /** COH-49: the engine's own rollback check of the frozen spec at the freeze (reservations.ts) — `asked`: the lead was
   *  sent back once to fill `## Rollback`. */
  rollbackCheck?: { at: string; ok: boolean; detail: string; asked?: boolean } | null;
  /** COH-50: the migration number reserved for this feature while sibling tickets are open (the next free one past
   *  the default branch's and the siblings'), handed to its build/fix briefs. */
  migrationSlot?: number | null;
  /** COH-53: where the autopilot's memory starts in `stages` — a CP1 approval (a new plan) starts it afresh, so a build
   *  that only stopped at the readiness check of the old plan is not taken for a done build. */
  epoch?: number;
}
export interface WaitingQuestion { runId: string; requestId: string; stage: string; what: string; at: string }
export interface KeptQuestion {
  runId: string; requestId: string; stage: string; at: string; questions: PendingQuestion[];
  /** The decider had classed it as one that may be answered from another process (runs.ts remoteAnswerable). */
  remote?: true;
  /** Question text → the answer, once a person gave it. */
  answers?: Record<string, string> | null; answeredAt?: string | null;
  /** A note the developer gave at CP2 since (continue/correct/defer --note): handed over with the question, which it may answer. */
  note?: string;
}
export interface FeatureDriver { pid: number; start?: number | null; by: 'ui' | 'cli'; at: string }
/** A spec written outside the flow (a plain Claude Code session) that no feature record follows yet. */
export interface AdoptableSpec { id: string; title: string; status: string | null; worktree: string | null; branch: string | null; ticket: boolean }
export interface FeatureDetail extends FeatureView {
  pipeline: PipelineInfo | null; ticket: Ticket | null;
  /** CP3 material: what a human signs off. */
  review: { verdict: string | null; findings: Finding[]; deferred: Finding[] } | null;
  dod: { text: string; done: boolean }[]; assumptions: string[]; diff: { files: number; insertions: number; deletions: number } | null;
}

export type Autonomy = 'prudent' | 'balanced' | 'autonomous';
export type ModelRole = 'po' | 'lead' | 'build' | 'implementer' | 'review' | 'fix' | 'verify' | 'ship' | 'learn' | 'productMap' | 'decider' | 'deciderEscalation';
export interface ProjectSettings {
  autonomy: Autonomy; models: Record<ModelRole, string>; deciderVotes: number; maxRounds: number;
  mergeMethod: 'squash' | 'merge' | 'rebase'; autopilot: boolean; requester: string;
}

export type InboxKind = 'cp0' | 'cp1' | 'cp2' | 'cp3' | 'question' | 'permission' | 'pr' | 'lost';
/** `ref` is the ticket id (cp0), the feature id (cp1–cp3, pr) or the run id (question, permission); `feature` names the feature when there is one. */
export interface InboxItem { projectId: string; projectName: string; kind: InboxKind; ref: string; feature: string | null; title: string; detail: string; at: string }
export interface LearningResponse {
  decisions: { total: number; byDecider: number; contested: number; confirmed: number };
  preferences: number; stages: { stage: string; model: string; runs: number; ok: number; costUsd: number }[];
}

