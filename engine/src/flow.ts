// The company flow — business → developers → the code host — driven from the CLI's flow verbs.
//
//   PO conversation ──► draft tickets ──[CP0: the requester validates]──► backlog
//   a developer takes one ──► worktree ──► lead conversation ──► plan ──[CP1: the developer validates]──► spec frozen
//   autopilot: build → review → (fix → review)* → verify, each stage a FRESH `claude -p` session (no /clear, ever)
//        ├─ questions mid-run go to the decider first; what it cannot settle waits for the developer
//        └─ [CP2: course check] opens only on a signal (next.ts)
//   [CP3: the developer signs off] ──► /cohorte-ship opens the PR ──► the human merges (or tells cohorte to)
//   merged ──► /cohorte-journal writes the journal ──► done
//
// Every agent run here is a Runs run (runs.ts) with a role; this module reacts to their ends (hooks), owns the
// tracker writes and the feature record, and never lets its own failure take a run down.
//
// Several processes may drive it on the same files — each flow verb of the CLI (bin/flow.js), a detached drive, a host
// reading the same state — each with its own runs (engine.ts builds one). A run's hooks fire only in the process that
// spawned it, so a feature with a run in flight is LEASED to that process (lease.ts: a lock file taken with O_EXCL,
// holding its pid and start time; `driver` on the record mirrors it): the other refuses to move it (409) and never
// "recovers" it, until the run ends or the process dies.
// Between runs — a checkpoint waiting, a PR open — nobody holds it, and either side may act; every transition takes
// the lease first and re-reads the record, so two processes can never both start a stage.

import fs from 'fs';
import path from 'path';
import { registry, doctor, machineAllow, powershellRules, repo, type Project } from './legacy';
import { gateBeforeNodeScripts } from './oldgate';
import { ended, type Jobs, type Job } from './jobs';
import { deniedLog, deniedOf, remoteAnswerable, type AddDir, type AnsweredBy, type Pending, type Run, type Runs, WORDS_MAX } from './runs';
import { FeatureStore, type Before, type Feature } from './features';
import { declareMission, missionStatus } from './hameau';
import { SettingsStore, environmentalCause, policyOf } from './settings';
import { changedSince, incrementalNote, snapshotTree, writeRound } from './rounds';
import { autonomyOf } from './autonomy';
import { Decider, Preferences, conventionsOf, type DeciderContext } from './decider';
import { lastOf, proposalsOf, slug, stripBlocks, toPlan } from '../shared/blocks';
import { TICKET_TYPES, ticketProblems } from '../shared/ticket-format';
import { MarkdownProvider, providerConfig, type TicketProvider } from './providers';
import { JiraProvider } from './providers/jira';
import { Tracker, isTicketId, readTracker, ticketBrief, trackerFor } from './tracker';
import { CODE_MOVED, fixLoad, lastStage, nextStep, reviewed, verifiesInARow, type Memory, type Signals, type Stage } from './next';
import { notChecked, ownDb, remoteDb, tickRuntimeDoD, touchedFiles, verifyPlan, verifySignal, writeLocalEnv } from './verifyplan';
import { pipelineOf, reportsOf, verdictRefusal } from './pipeline';
import { parseReviewReport } from './findings';
import { Leases } from './lease';
import { lockedCoherence } from './lockedsteps';
import { HumanLog, type HumanEntry, type HumanKind } from './humanlog';
import { alive, isSelf, self } from './proc';
import * as gitinfo from './gitinfo';
import * as ops from './ops';
import { rename } from './system';
import { declaresMigrations, rollbackCheckFile, substantiveReservations } from './reservations';
import { leaveOpen, leftOpenLines, newItems, outOfReachOf } from './outofreach';
import { classedLines, classedText, classify, stillClassed } from './classed';
import { checkCommands, hasTests, runsApp, verifyCovers, featureDiff, preflightHolds, preflightScript, restamp, restampVerify, stampOf, stillReviewed, type FeatureDiff, specDigest } from './carry';
import { commitWork, conflictBrief, conflictState, containsDefault, defaultRef, filesOfBranch, finishMerge, headSha, isBehind, isDirty, mergeBase, migrationNumbers, pushBranch, reserveMigration, syncWithDefault, type SyncResult } from './basesync';
import { excerpt, firstError, fixBrief, fixable, notTheCode, redReason, reportText, secondLook, type ChecksReport } from './prchecks';
import { AUTOPILOT_NOTE, FlowError, READ_ONLY, contextBlock, designCoherence, designLines, expandCommand, mcp, now, productUpdatesLine, readText, textsOf } from './agents';
import type { CheckpointCause,
  AdoptableSpec, AutonomyReport, ConversationView, FeatureDetail, InboxItem, LearningResponse, ProjectSettings, PullInfo, StageRecord, Ticket, TicketProposal, TicketStatus, TicketType,
} from '../shared/api';

const { scanSpecs, checkTrust, trustWorktree } = doctor;
const PR_POLL_MS = 60000;
/** The longest `rest.message` (leadMessage). */
const LEAD_MESSAGE = 8000;
/**
 * What a ship run may do without asking once CP3 is approved — the person's typed consent for exactly these (COH-45):
 * push the feature's OWN branch (never force, never the default branch) and open its PR against the default branch.
 * `powershell`: the same shapes for that tool, the only shell of a Windows without Git Bash — asked for once the project's gate sees it.
 */
export function shipAllowed(branch: string | null | undefined, defaultBranch: string, powershell = false): string[] {
  const bash = shipRules(branch, defaultBranch);
  return powershell ? [...bash, ...bash.map((r) => r.replace(/^Bash\(/, 'PowerShell('))] : bash;
}
function shipRules(branch: string | null | undefined, defaultBranch: string): string[] {
  const base = ['Bash(git config user.email)', 'Bash(git config user.name)', 'Bash(git add:*)', 'Bash(git commit:*)',
    'Bash(git branch --show-current)', 'Bash(gh --version)', 'Bash(gh auth status)', 'Bash(gh pr view:*)'];
  const safe = /^[A-Za-z0-9._\/-]+$/;
  if (!branch || !safe.test(branch) || !safe.test(defaultBranch) || branch === defaultBranch) return base;
  return [...base, `Bash(git push -u origin ${branch})`, `Bash(git push origin ${branch})`,
    `Bash(gh pr create --base ${defaultBranch} --head ${branch}:*)`, `Bash(glab mr create --target-branch ${defaultBranch} --source-branch ${branch}:*)`];
}
export { expandCommand, FlowError };

interface FlowOpts {
  globalDir: string; runs: Runs; jobs: Jobs; dataDir: string; decider?: Decider; changed?: (projectId: string) => void;
  /** Which front end this process is — recorded on the features it drives, named in the other's refusals. */
  by?: 'ui' | 'cli';
  /**
   * An observer (`cohorte ticket list|show`, `autopilot --status`, `cohorte watch`): reads, never writes. No recovery at
   * construction (it would take leases and move stranded features to CP2), no ticket migration, and projects need not be
   * registered (`remember`). Only the read methods are meant to be called on it.
   */
  readOnly?: boolean;
}

/** The stages that may read the web: never ship nor the closing, which hold the push. */
const WEB_STAGES = ['build', 'review', 'fix', 'verify'];

/** COH-65: a conversation with the PO started from the screen (`cohorte ticket ask`). */
/** What a conversation with the PO shows to a tool that reads it (cohorte 1.12): where its turn stands, what it asks, what it said last. */
export interface TalkView {
  runId: string; need: string; at: string; state: 'writing' | 'asks' | 'waits' | 'filed' | 'failed' | 'lost'; since: string;
  questions: Talk['questions']; message: string | null; error: string | null; tickets: string[]; costUsd: number;
}
/** The PO's last words are published bounded: a tool reads them at every tick. */
const TALK_MESSAGE = 8000;
/** A turn that just ended is still filing its tickets: until then it is not said to wait. */
const FILING_MS = 30_000;
export interface Talk { runId: string; projectId: string; need: string; at: string; questions: { requestId: string; at: string; questions: NonNullable<Pending['questions']> }[]; dropped: boolean }

/** The ship run's brief of what the developer wrote with their CP3 approve: it answers what it names, and nothing that is not theirs to waive there. */
const shipNoteBrief = (note: string): string => `\n- With that approval the developer wrote (their own decision, quoted):\n\n${note.split(/\r?\n/).map((l) => `  > ${l}`).join('\n')}\n
  Take it as their answer to the \`confirm\` questions of ship-check it settles — the open DoD items it covers, a verification that is absent, skipped or stale: do not ask those again, pass their names (\`dod\`, \`verify\`) to \`--confirmed\`, and say in your report that the note settled them. Ask what it leaves open. It settles nothing else: a security finding, a \`fail\` of ship-check or a refusal of the gate stands, whatever it says.`;

export class Flow {
  globalDir: string; runs: Runs; jobs: Jobs; features: FeatureStore; settings: SettingsStore; prefs: Preferences; decider: Decider;
  changed: (projectId: string) => void;
  private prTimer: NodeJS.Timeout | null = null;
  /** Feature ids with an advance() in flight — so two run ends never start two stages. */
  private busy = new Set<string>();
  by: 'ui' | 'cli';
  /** Hook work not finished yet (a run end being processed, a question being decided): the CLI waits for it before it reads the state. */
  private inflight = 0;
  /** Tracked work per feature (`project/id`) — the lease is kept while any is pending. */
  private held = new Map<string, number>();
  leases: Leases;
  /** The person's decisions, as the paths that took them wrote them (humanlog.ts) — what a record is checked against. */
  human: HumanLog;
  readonly readOnly: boolean;
  /** Pause / cancel requests (`cohorte autopilot <id> --pause|--cancel`), one file per feature, applied by its driver. */
  private controlDir = '';
  /** COH-42: where a failed command's full output goes — a feature's error is one line naming this file. */
  private logDir = '';
  private controlTimer: NodeJS.Timeout | null = null;
  /** COH-65: the conversations with the PO started from the screen. */
  private talksDir = '';
  /** Projects a read-only engine was shown without registering them (registry.resolve): read, never added. */
  private transient = new Map<string, Project>();
  /**
   * Audit sibling-stage-orphaned: set by a process that drives ONE ticket and then exits (a CLI verb, a detached drive).
   * When that ticket merges, a sibling's re-review or conflict fix must not start in it — the run would die with the
   * process, nobody would hear its end, and the sibling would read "lost". The sibling is only marked (`baseStale`) and
   * handed to a drive of its own, which takes the default branch there (followBase). Unset (a host, which stays): the
   * sibling's stage starts in this process.
   */
  handOff: ((projectId: string, id: string) => void) | null = null;
  /**
   * Set by a detached drive, which chains the stages of one feature in one process: asked by advance() right before it
   * would start the next stage. True leaves that stage unstarted — the feature stays in `autopilot`, nothing of it in
   * flight, the lease given back — for the drive that asked to hand it to a fresh process (bin/flow.js: cohorte was
   * updated under this one, lib/self.js). The stage in flight is never touched: this is only read between two stages.
   */
  yieldStage: ((projectId: string, id: string) => boolean) | null = null;

  constructor(o: FlowOpts) {
    this.globalDir = o.globalDir; this.runs = o.runs; this.jobs = o.jobs;
    this.runs.settings = (cwd) => {
      const core = path.join(this.globalDir, 'cohorte'); const ps = powershellRules(cwd, core);
      // (the schemas of this package: how its --json answers are written, which a project that reads them builds on)
      const schemas = fs.realpathSync(path.join(repo, 'schemas')).split(path.sep).join('/');
      const allow = [...machineAllow(core, gateBeforeNodeScripts(cwd)), `Read(/${schemas.startsWith('/') ? '' : '/'}${schemas}/**)`, ...ps.allow];
      const denied = { ...(ps.deny.length ? { deny: ps.deny } : {}), ...(ps.ask.length ? { ask: ps.ask } : {}) };
      return allow.length ? JSON.stringify({ permissions: { allow, ...denied } }) : null;
    };
    this.features = new FeatureStore(path.join(o.dataDir, 'features'));
    this.settings = new SettingsStore(path.join(o.dataDir, 'settings'));
    this.prefs = new Preferences(path.join(o.dataDir, 'prefs'));
    this.decider = o.decider || new Decider();
    this.changed = o.changed || (() => {});
    this.by = o.by || 'ui';
    this.leases = new Leases(path.join(o.dataDir, 'leases'));
    this.talksDir = path.join(o.dataDir, 'talks');
    this.human = new HumanLog(path.join(o.dataDir, 'human'));
    if (this.runs.store) this.runs.store.keep = (projectId) => this.runsInUse(projectId);
    this.features.onExternal = (before, f) => this.checkIntegrity(before, f);
    this.runs.hooks = {
      onEnd: (r) => { this.inflight += 1; setImmediate(() => { void this.onEnd(r).catch((e) => this.fail(r, e)).finally(() => { this.inflight -= 1; if (r.meta.featureId) this.release(r.projectId, r.meta.featureId); }); }); },
      onQuestion: (r, p) => this.onQuestion(r, p),
      onAnswered: (r, p, b, a, by) => this.onAnswered(r, p, b, a, by),
      onPermission: (r) => this.onPermission(r),
    };
    this.readOnly = o.readOnly === true;
    this.logDir = path.join(o.dataDir, 'logs');
    this.controlDir = path.join(o.dataDir, 'control'); // an observer reads pending requests too (autopilot --status, watch)
    if (this.readOnly) return;
    this.features.onPhase = (f) => this.declare(f);
    this.controlTimer = setInterval(() => { void this.pollControl().catch(() => { /* never fatal */ }); }, 400);
    this.controlTimer.unref();
    this.runs.hooks.onSession = (r) => { if (r.meta.featureId) { const f = this.features.get(r.projectId, r.meta.featureId); if (f) this.declare(f, r); } }; // an observer changes nothing: what a restart would recover is left to the next driver
    this.recover();
  }

  start(): void {
    if (this.prTimer) return;
    this.prTimer = setInterval(() => { void this.pollPRs(); }, PR_POLL_MS);
    this.prTimer.unref();
  }
  stop(): void { if (this.prTimer) clearInterval(this.prTimer); this.prTimer = null; if (this.controlTimer) clearInterval(this.controlTimer); this.controlTimer = null; }

  // -------------------------------------------------------------------------------------------------------------
  // Pause / cancel: a request any process may file (not an agent of a run: the CLI refuses it), applied by the one
  // that drives the feature — a pause when the stage in flight ends (nothing is lost), a cancel at once (the run is
  // stopped). Both rest the feature at CP2, from which continue (or `autopilot --resume`) goes on.

  private controlFile(projectId: string, id: string): string | null {
    return /^[A-Za-z0-9._-]+$/.test(projectId) && /^[A-Za-z0-9._-]+$/.test(id) && this.controlDir ? path.join(this.controlDir, projectId, `${id}.json`) : null;
  }
  /** The pending request for a feature, if any. */
  controlRequest(projectId: string, id: string): { action: 'pause' | 'cancel'; at: string; by: string } | null {
    const f = this.controlFile(projectId, id);
    if (!f) return null;
    try { const v = JSON.parse(fs.readFileSync(f, 'utf8')); return v && (v.action === 'pause' || v.action === 'cancel') ? v : null; } catch { return null; }
  }
  /** Files a request (atomically: tmp + rename). Returns false when the feature has no autopilot to pause or cancel. */
  requestControl(projectId: string, id: string, action: 'pause' | 'cancel'): boolean {
    const f = this.mustFeature(this.project(projectId).id, id);
    if (f.phase !== 'autopilot') return false;
    const file = this.controlFile(projectId, id);
    if (!file) return false;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ action, at: now(), by: this.by }));
    rename(tmp, file);
    return true;
  }
  clearControl(projectId: string, id: string): boolean {
    const file = this.controlFile(projectId, id);
    if (!file || !fs.existsSync(file)) return false;
    try { fs.rmSync(file, { force: true }); return true; } catch { return false; }
  }
  private static controlCause(c: { action: string }): CheckpointCause { return c.action === 'pause' ? 'paused' : 'cancelled'; }
  private static controlReason(c: { action: string; by: string }): string {
    const from = c.by === 'ui' ? 'a host' : 'a terminal';
    return c.action === 'pause' ? `paused from ${from} — resume (continue) to go on` : `cancelled from ${from}: the stage in flight was stopped — continue to run it again`;
  }
  /** The driver's side: a cancel stops the run this process drives now; a pause waits for advance(). */
  private async pollControl(): Promise<void> {
    if (this.readOnly) return;
    for (const r of [...this.runs.runs.values()]) {
      if (r.status !== 'running' || !r.child || r.meta.role !== 'stage' || !r.meta.featureId) continue;
      const c = this.controlRequest(r.projectId, r.meta.featureId);
      if (!c || c.action !== 'cancel') continue;
      this.clearControl(r.projectId, r.meta.featureId);
      await this.park(r.projectId, r.meta.featureId, Flow.controlReason(c), { cause: Flow.controlCause(c) });
    }
    for (const j of [...this.jobs.jobs.values()]) { // the checks after a merge (recheck) are a stage in flight too
      if (j.kind !== 'checks' || !j.tag || !this.jobs.isLive(j)) continue;
      const c = this.controlRequest(j.projectId, j.tag);
      if (!c || c.action !== 'cancel') continue;
      this.clearControl(j.projectId, j.tag);
      await this.park(j.projectId, j.tag, Flow.controlReason(c), { cause: Flow.controlCause(c) });
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // helpers

  project(projectId: string): Project {
    const p = registry.get(this.globalDir, projectId) || this.transient.get(projectId);
    if (!p) throw new FlowError('unknown project', 404);
    return p;
  }
  /** A read-only engine's way to read a project that is not registered — registering it would be a write. */
  remember(p: Project): Project { if (!this.readOnly) throw new FlowError('remember() is for a read-only engine', 500); this.transient.set(p.id, p); return p; }
  tracker(p: Project): Tracker { return this.readOnly ? readTracker(this.globalDir, p.root, p.id) : trackerFor(this.globalDir, p.root, p.id); }
  /** Counts hook work; with a feature, the lease is kept until it is done (then released if nothing else runs). */
  private track<T>(work: Promise<T>, f?: { projectId: string; id: string }): Promise<T> {
    this.inflight += 1;
    const key = f ? `${f.projectId}/${f.id}` : null;
    if (key) this.held.set(key, (this.held.get(key) || 0) + 1);
    return work.finally(() => {
      this.inflight -= 1;
      if (key && f) { this.held.set(key, (this.held.get(key) || 1) - 1); this.release(f.projectId, f.id); }
    });
  }

  // -------------------------------------------------------------------------------------------------------------
  // The lease: which process drives a feature while it has a run (or a worktree/merge job) in flight

  /** Another live process holds this feature's lease (it has a run of it in flight). */
  /**
   * The process the record says drives this feature is gone (killed, crashed) while the feature is mid-run — seen at
   * once by any reader, without waiting for a writer's recovery. `cohorte autopilot <id>` resumes it (CP2).
   */
  lostDriver(f: Feature): { pid: number; by: string } | null {
    const d = f.driver;
    if (!d || isSelf(d) || !['autopilot', 'shipping', 'closing', 'freezing', 'merging', 'provisioning', 'framing'].includes(f.phase)) return null;
    return alive(d.pid, d.start) ? null : { pid: d.pid, by: d.by };
  }
  drivenElsewhere(f: Pick<Feature, 'projectId' | 'id'>): boolean { const h = this.leases.holder(f.projectId, f.id); return !!h && !isSelf(h); }
  /**
   * Takes the feature's lease for a transition — atomically: of two processes, one gets it — and re-reads the record
   * (in place: features.ts) so the transition acts on the latest state. Throws 409 when another live process holds it.
   */
  private claim(projectId: string, id: string): void {
    const h = this.leases.acquire(projectId, id, this.by);
    if (h) throw new FlowError(`this feature is being driven by another process (pid ${h.pid}) — answer it there, or stop that process first (cohorte take-over clears a stuck one)`, 409);
    this.features.get(projectId, id);
  }
  /** Called before the save that follows a run (or job) start: the lease is ours (claimed, or kept by a hook), mirrored on the record. */
  private own(f: Feature): void {
    if (this.leases.acquire(f.projectId, f.id, this.by)) throw new FlowError('another process took this feature', 409);
    f.driver = { pid: self.pid, start: self.start, by: this.by, at: now() };
  }
  private mine(projectId: string, id: string): boolean {
    for (const r of this.runs.runs.values()) if (r.projectId === projectId && r.meta.featureId === id && r.status === 'running' && r.child) return true;
    return !!(this.jobs.find(projectId, 'worktree-create', id) || this.jobs.find(projectId, 'merge', id) || this.jobs.find(projectId, 'checks', id));
  }
  /** This process has a run or a job of the feature in flight, or hook work that may start one. */
  active(projectId: string, id: string): boolean { return this.inflight > 0 || this.mine(projectId, id); }
  /** Drops this process's lease once it has nothing of the feature in flight. */
  private release(projectId: string, id: string): void {
    if (this.mine(projectId, id) || (this.held.get(`${projectId}/${id}`) || 0) > 0) return;
    this.leases.release(projectId, id);
    const f = this.features.get(projectId, id);
    if (f && f.driver && isSelf(f.driver)) { f.driver = null; this.features.save(f); }
  }
  /**
   * `cohorte take-over`: a person clears a lease that is stuck (a holder that hung, a pid the OS reused). A feature
   * left mid-run opens CP2, as after a restart. Returns who held it.
   */
  takeOver(projectId: string, id: string): { feature: Feature; was: { pid: number; by: string } | null } {
    const p = this.project(projectId);
    const was = this.leases.clear(p.id, id);
    const f = this.mustFeature(p.id, id);
    this.noteHuman(p, f, 'take-over');
    f.driver = null; f.integrity = null; f.pending = null;
    // audit orphaned-claude-never-reaped: a holder that vanished may have left its agent at work in the worktree
    // (a holder still running keeps its own: it is no longer obeyed, as the confirmation says)
    if (!was || !alive(was.pid, was.start)) this.reap(f);
    if (!this.mine(p.id, id)) this.keepQuestions(f);
    const approval = f.phase === 'shipping' && !this.mine(p.id, id) ? this.shipApproval(f) : null;
    if (approval) this.shipLater(f, approval);
    else if (this.unfrozen(f) && !this.mine(p.id, id)) {
      f.currentRunId = null;
      this.features.phase(f, 'cp1', { kind: 'cp1', reason: `taken over${was ? ` from another process (pid ${was.pid})` : ''} while the lead was freezing the spec, which is still a draft — approve again, or answer the lead`, openedAt: now() });
    } else if (['autopilot', 'shipping', 'closing', 'freezing', 'merging', 'provisioning'].includes(f.phase) && !this.mine(p.id, id)) {
      for (const st of f.stages) if (st.status === 'running') st.status = 'stopped';
      f.currentRunId = null;
      this.features.phase(f, 'cp2', { kind: 'cp2', reason: `taken over${was ? ` from another process (pid ${was.pid})` : ''} — continue to resume`, openedAt: now(), cause: 'interrupted' });
    } else this.features.save(f);
    this.changed(p.id);
    return { feature: f, was: was ? { pid: was.pid, by: was.by } : null };
  }
  // -------------------------------------------------------------------------------------------------------------
  // Integrity: a record another process changed must not carry a person's decision nobody took

  private noteHuman(p: Project | string, f: Pick<Feature, 'id'>, kind: HumanKind, ref?: string): void {
    this.human.record(typeof p === 'string' ? p : p.id, { feature: f.id, kind, by: this.by, ref });
  }

  /** features.ts calls it when another process rewrote `f`: what it claims a person did must be on file. */
  private checkIntegrity(before: Before, f: Feature): void {
    if (f.integrity || this.readOnly) return; // an observer flags nothing: the next driver to read the record will
    const why: string[] = [];
    const PAST_CP3 = ['shipping', 'pr', 'merging', 'closing', 'done'];
    if (before.phase === 'cp3' && PAST_CP3.includes(f.phase) && f.phase !== 'cp3' && !this.human.has(f.projectId, f.id, 'cp3-approve', { since: before.openedAt }))
      why.push(`it moved from CP3 to ${f.phase} with no ship approval on file`);
    else if (!['cp3', ...PAST_CP3].includes(before.phase) && ['shipping', 'pr', 'merging'].includes(f.phase)) {
      // this process may simply have missed the CP3 in between (it last saw `autopilot`): an approval since then, or an
      // adoption of a shipped spec over a dead record, is on file when the move was legit
      // COH-53: a CP3 approval that first merged the default branch and verified again (`shipOnClean`, the time of
      // that approval) ships on it from the autopilot phase — the approval on file is the one it carries
      const approvedAt = before.shipOnClean ? new Date(new Date(before.shipOnClean).getTime() - 120000).toISOString() : null;
      const ok = this.human.has(f.projectId, f.id, 'cp3-approve', { since: before.updatedAt })
        || (!!approvedAt && this.human.has(f.projectId, f.id, 'cp3-approve', { since: approvedAt }))
        || (['abandoned', 'failed'].includes(before.phase) && f.phase === 'pr' && this.human.has(f.projectId, f.id, 'adopt', { since: before.updatedAt }))
        // its PR was open already, in a fix round for its red checks (or at that round's CP2): back to `pr` is the end
        // of that round — the push to the same PR on the approval that opened it, or checks that went green meanwhile
        || (!!before.prFix && f.phase === 'pr');
      if (!ok) why.push(`it jumped from ${before.phase} to ${f.phase} without CP3`);
    }
    if (before.phase === 'pr' && f.phase === 'merging' && !this.human.has(f.projectId, f.id, 'merge', { since: before.updatedAt }))
      why.push('it moved to merging with no merge decision on file');
    for (const d of f.decisions) {
      if (before.decisions.has(d.id) || (d.by !== 'human' && !d.typed)) continue;
      if (!this.human.has(f.projectId, f.id, 'answer', { ref: d.id })) why.push(`"${d.question}" is recorded as your answer, but you did not give it`);
    }
    if (f.pending && !this.human.has(f.projectId, f.id, Flow.pendingKind(f.pending), { since: f.pending.at }))
      why.push(`a pending ${f.pending.stage} with no decision of yours on file`);
    if (!why.length) return;
    f.integrity = { at: now(), reason: `changed outside cohorte: ${why.join('; ')}` };
    process.stderr.write(`cohorte: ${f.projectId}/${f.id} ${f.integrity.reason} — nothing automatic runs on it until a person acts\n`);
    this.features.save(f);
    this.changed(f.projectId);
  }
  private intact(f: Feature): void {
    if (f.integrity) throw new FlowError(`${f.integrity.reason} — nothing runs on it until you act on it yourself (a checkpoint, or cohorte take-over)`, 409);
  }

  /**
   * The step a person approved in a terminal that then detached (`pending`): the background drive starts it — after
   * checking the approval is on file, so a record an agent edited never ships or merges.
   */
  resume(projectId: string, id: string): Feature {
    const p = this.project(projectId);
    this.claim(p.id, id);
    try {
      const f = this.mustFeature(p.id, id);
      if (!f.pending) return f;
      this.intact(f);
      const kind = Flow.pendingKind(f.pending);
      if (!this.human.has(p.id, f.id, kind, { since: f.pending.at })) {
        f.integrity = { at: now(), reason: `changed outside cohorte: a pending ${f.pending.stage} with no decision of yours on file` };
        this.features.save(f);
        this.intact(f);
      }
      const { stage, input, why } = f.pending;
      f.pending = null;
      // audit stale-pending-after-recover: the step was decided for the phase that decision left the feature in. Once
      // the feature has moved on (a checkpoint opened since, another decision taken), it is not started on the old one
      if (f.phase !== Flow.pendingPhase(stage)) { this.features.save(f); this.changed(p.id); return f; }
      const models = this.settings.get(p.id).models;
      if (stage === 'ship') this.shipFresh(p, f, input || f.id, why || 'approved at CP3');
      else if (stage === 'merge') { this.features.phase(f, 'pr'); this.mergeStart(p, f); }
      else if (stage === 'reframe') { // the lead's turn, on the words typed at CP2
        const run = f.leadRunId ? this.runs.get(f.leadRunId) : null;
        const err = run ? this.runs.reply(Flow.leadReads(p, f, run), input || '') : 'the lead conversation is gone';
        if (err) this.features.phase(f, 'cp2', { kind: 'cp2', reason: `the lead could not be asked to re-frame (${err}) — reframe again, or abandon`, openedAt: now() });
        else { this.own(f); this.features.save(f); }
      }
      else if (stage === 'freeze') { // the lead's freeze, on the plan approved at CP1
        const run = f.leadRunId ? this.runs.get(f.leadRunId) : null;
        const err = run ? this.runs.reply(Flow.leadReads(p, f, run), input || '') : 'the lead conversation is gone';
        if (err) this.features.phase(f, 'cp1', { kind: 'cp1', reason: `the lead could not be asked to freeze the spec (${err}) — approve again, or answer the lead`, openedAt: now() });
        else { this.own(f); this.features.save(f); }
      }
      // COH-47: what a typed CP2/CP3 decision started, run by the detached drive (never the terminal that typed it)
      else if (stage === 'fix' || stage === 'review') { this.features.phase(f, 'autopilot'); this.startStage(p, f, stage, models[stage], input || f.id, why || ''); }
      else { this.features.phase(f, 'autopilot'); this.features.save(f); void this.track(this.advance(p, f), f); }
      this.changed(p.id);
      return f;
    } finally { this.release(p.id, id); }
  }

  /** The phase a `pending` step waits in: where the decision that left it put the feature. */
  static pendingPhase(stage: NonNullable<Feature['pending']>['stage']): Feature['phase'] {
    return stage === 'ship' ? 'shipping' : stage === 'merge' ? 'merging' : stage === 'reframe' ? 'framing' : stage === 'freeze' ? 'freezing' : 'autopilot';
  }

  /** The person's decision a `pending` step rests on (checked on file before the background drive starts it). */
  static pendingKind(pd: NonNullable<Feature['pending']>): HumanKind {
    return (pd.decision as HumanKind | undefined) || (pd.stage === 'ship' ? 'cp3-approve' : 'merge');
  }

  /**
   * COH-47: the questions the feature's running stages asked and never got answered — kept on the feature before those
   * stages are stopped (a park, a restart, a take-over), with any answer another process already left for them.
   */
  private keepQuestions(f: Feature): void {
    const kept = [...(f.questions || [])];
    for (const s of f.stages) {
      if (s.status !== 'running' || !s.runId) continue;
      const ref = { projectId: f.projectId, id: s.runId };
      const r = this.runs.get(s.runId);
      const live = r ? [...r.pending.values()].filter((x) => x.kind === 'question' && !x.deciding && Array.isArray(x.questions)) : [];
      const stored = this.runs.store?.questionsOf(ref) || [];
      const given = this.runs.store?.takeAnswers(ref) || [];
      for (const x of [...live, ...stored]) {
        if (kept.some((k) => k.runId === s.runId && k.requestId === x.requestId)) continue;
        const a = given.find((g) => g.requestId === x.requestId && g.behavior === 'allow');
        const answers = a ? Object.fromEntries(Object.entries(a.answers).map(([q, v]) => [q, Array.isArray(v) ? v.join(', ') : String(v)])) : null;
        kept.push({ runId: s.runId, requestId: x.requestId, stage: s.stage, at: x.at ? new Date(x.at).toISOString() : now(), questions: x.questions || [], ...(r && r.pending.get(x.requestId) && remoteAnswerable(r, r.pending.get(x.requestId)!) ? { remote: true as const } : {}), answers, answeredAt: answers ? now() : null });
      }
    }
    // COH-58: the lead's, when its turn is stopped on them (a background drive has nobody to ask): answered as a reply
    // (the freeze too: the lead asks while it completes a spec CP1 approved — audit freezing-lead-question-dropped)
    const lead = ['framing', 'freezing'].includes(f.phase) && f.leadRunId ? this.runs.get(f.leadRunId) : null;
    if (lead && lead.status === 'running') for (const x of lead.pending.values()) {
      if (x.kind !== 'question' || kept.some((k) => k.runId === lead.id && k.requestId === x.requestId)) continue;
      kept.push({ runId: lead.id, requestId: x.requestId, stage: 'lead', at: x.at ? new Date(x.at).toISOString() : now(), questions: x.questions || [], answers: null, answeredAt: null });
    }
    if (kept.length) f.questions = kept;
  }

  /**
   * COH-58: a tool other than Bash (a Read outside the project, an MCP call, a PowerShell command no rule allows) asks a
   * permission in a background drive, where nobody can answer: it is refused with a reason the agent can follow, and the
   * run goes on — as the gate does for Bash. Listed with what the gate denied. False: not one of those.
   */
  denyInBackground(r: Run, p: Pending): boolean {
    const dir = this.runs.detached?.denyDir;
    if (!dir || p.kind !== 'permission' || p.tool === 'Bash') return false;
    const what = `${p.tool} ${p.summary || ''}`.trim();
    if (!this.runs.respond(r, p.requestId, 'deny', undefined, 'decider', `Refused: this runs in the background, nobody can grant a permission here (${p.reason || 'it is outside what this project allows'}). Go on without it, with what the project holds; if you cannot, say what you need and why in your answer. Do not retry it.`)) return false;
    try {
      const log = deniedLog(dir, r.projectId, r.meta.featureId || r.id);
      fs.mkdirSync(path.dirname(log), { recursive: true });
      fs.appendFileSync(log, `${JSON.stringify({ at: now(), command: what, stage: r.meta.stage || r.meta.role })}\n`);
    } catch { /* the list is informative */ }
    return true;
  }

  /**
   * A person answers, at THIS process's terminal (the TUI, `--follow`, `cohorte run`), a question of a run another
   * process may drive. The answer then travels through a file, which anyone could write: what the person typed is
   * put on the decision log first, so the driving process knows it for theirs and learns from it (onAnswered).
   */
  answerRun(r: Run, requestId: string, behavior: 'allow' | 'deny', answers?: Record<string, string | string[]>): boolean {
    const p = r.pending.get(requestId);
    if (p && behavior === 'allow' && r.meta.featureId && !this.runs.drives(r) && remoteAnswerable(r, p)) this.noteHuman(r.projectId, { id: r.meta.featureId }, 'answer', `${r.id}.${requestId}`);
    return this.runs.respond(r, requestId, behavior, answers);
  }

  /**
   * COH-47: a person answers a question kept on the feature (its run is gone): applied when the next stage starts.
   * `relayed`: given by a tool, not typed at a terminal — kept as `remote`, so shipping asks to confirm it, and nothing is learned.
   */
  answerKept(projectId: string, id: string, requestId: string, answers: Record<string, string>, how = 'typed at a terminal', relayed = false): Feature {
    const p = this.project(projectId);
    const f = this.mustFeature(p.id, id);
    const k = (f.questions || []).find((x) => x.requestId === requestId && !x.answers);
    if (!k) throw new FlowError('no such unanswered question on this feature', 404);
    k.answers = answers; k.answeredAt = now();
    for (const q of k.questions) {
      const a = answers[q.question];
      if (!a) continue;
      const did = FeatureStore.newId();
      if (!relayed) {
        this.noteHuman(p, f, 'answer', did);
        this.prefs.add(p.id, { feature: f.id, question: q.question, header: q.header, answer: a, kind: 'answer' });
      }
      this.features.addDecision(f, { id: did, runId: k.runId, stage: k.stage, question: q.question, header: q.header, options: q.options.map((o) => o.label),
        chosen: a, by: relayed ? 'remote' : 'human', agreement: null, category: null, source: null, rationale: `${how} — its run had stopped; applied when the stage resumes` });
    }
    this.features.save(f);
    this.changed(p.id);
    return f;
  }

  /** Resolves once this process has nothing of the feature in flight (runs ended, their hooks done). */
  async idle(projectId: string, id: string): Promise<void> {
    while (this.active(projectId, id)) await new Promise((r) => setTimeout(r, 50));
  }
  /**
   * Stops what this process runs for the feature, leaving it where a restart would: an autopilot stage
   * becomes CP2 (`reason`), a lead turn goes back to framing. For a terminal that cannot answer what a run asks.
   */
  async park(projectId: string, id: string, reason: string, o: { answerAt?: 'terminal'; cause?: CheckpointCause } = {}): Promise<Feature> {
    const p = this.project(projectId);
    const f = this.mustFeature(p.id, id);
    this.keepQuestions(f);
    const approval = f.phase === 'shipping' ? this.shipApproval(f) : null;
    if (approval) {
      // COH-41: an approved ship is never sent back through CP2/CP3 — it stays approved, pending, for the next drive
      for (const r of this.runs.runs.values()) if (r.projectId === p.id && r.meta.featureId === f.id && r.status === 'running' && r.child) this.runs.stop(r);
      await this.idle(p.id, f.id);
      const g = this.mustFeature(p.id, id);
      if (g.phase === 'shipping') this.shipLater(g, approval);
      this.changed(p.id);
      return this.mustFeature(p.id, id);
    }
    if (['autopilot', 'shipping', 'closing'].includes(f.phase)) {
      // the stage in flight is stopped in the same write as the CP2: a reader never sees CP2 over a running stage
      for (const st of f.stages) if (st.status === 'running') st.status = 'stopped';
      this.features.phase(f, 'cp2', { kind: 'cp2', reason, openedAt: now(), ...(o.answerAt ? { answerAt: o.answerAt } : {}), ...(o.cause ? { cause: o.cause } : {}) });
      this.setTicket(p, f.id, { status: 'building' });
    }
    for (const r of this.runs.runs.values()) if (r.projectId === p.id && r.meta.featureId === f.id && r.status === 'running' && r.child) this.runs.stop(r);
    // audit park-does-not-stop-jobs: the worktree being created is this process's too. Left running, park waited for
    // the whole isolation script (minutes), whose end then started the lead — and waited for its whole turn. Stopped
    // with the rest: the take failed, said as such, and `cohorte take` starts it again
    const job = f.phase === 'provisioning' ? this.jobs.find(p.id, 'worktree-create', f.id) : null;
    if (job) {
      this.features.phase(f, 'failed', null, `${reason.split(' — ')[0]} while its worktree was being created — cohorte take ${f.id} starts it again`);
      this.jobs.stop(job);
    }
    const checks = this.jobs.find(p.id, 'checks', f.id);
    if (checks) this.jobs.stop(checks); // they run again when the feature goes on (`recheck` stays on the record)
    await this.idle(p.id, f.id);
    if (job) this.release(p.id, f.id); // onJob no longer does: the feature is not provisioning any more
    this.changed(p.id);
    return this.mustFeature(p.id, id);
  }

  private fail(r: Run, e: unknown): void {
    const id = r.meta.featureId;
    if (!id) return;
    const f = this.features.get(r.projectId, id);
    if (f) this.features.phase(f, 'cp2', { kind: 'cp2', reason: `cohorte hit an error: ${String((e as Error)?.message || e)}`, openedAt: now() });
    this.release(r.projectId, id);
    this.changed(r.projectId);
  }
  /** COH-60: reading the web (a library's documentation) asks nobody — in the background it could only be refused. A
   *  deny or ask rule of the developer's own settings still wins; `autopilot.web: false` in the profile turns it off. */
  private webOf(p: Project): string[] | undefined { return policyOf(this.profileOf(p.root)).web ? ['WebFetch', 'WebSearch'] : undefined; }
  private profileOf(root: string) { return ops.readProfile(root); }
  private specOf(f: Feature): { id: string; status?: string; kind?: string; file?: string } | null {
    if (!f.worktree) return null;
    return (scanSpecs(f.worktree) as { id: string; status?: string; file?: string }[]).find((s) => s.id === f.id) || null;
  }
  private setTicket(p: Project, id: string, patch: Partial<Ticket>): void {
    const tr = this.tracker(p);
    const t = tr.update(id, patch);
    if (t && patch.status) void tr.move(t);
  }
  private ticketOf(p: Project, id: string): Ticket | null { return this.tracker(p).get(id); }
  /**
   * COH-63, COH-66: an epic's status follows its tickets. Done when every ticket of it is done (a rejected one does not
   * count; an epic with no ticket stays open); back to the backlog when it is done and gets a ticket that is not (a new
   * one filed under it, one moved back). Every epic of the project is looked at, so one left behind catches up at the
   * next change. Returns the epics whose status moved — the caller sends them to a remote tracker.
   */
  syncEpics(p: Project): { closed: string[]; reopened: string[] } {
    const all = this.tracker(p).list();
    const out = { closed: [] as string[], reopened: [] as string[] };
    for (const e of all) {
      if (e.type !== 'epic' || e.status === 'rejected') continue;
      const kids = all.filter((t) => t.parent === e.id && t.type !== 'epic' && t.status !== 'rejected');
      if (!kids.length) continue;
      const finished = kids.every((t) => t.status === 'done');
      if (finished && e.status !== 'done') { this.setTicket(p, e.id, { status: 'done' }); out.closed.push(e.id); }
      else if (!finished && e.status === 'done') { this.setTicket(p, e.id, { status: 'backlog' }); out.reopened.push(e.id); }
    }
    return out;
  }
  /** `syncEpics`, never in the way of what called it (a tracker it cannot write is said elsewhere). */
  private epicsFollow(p: Project): void {
    try { this.syncEpics(p); } catch (e) { process.stderr.write(`cohorte: the epics were not updated: ${String((e as Error).message || e)}\n`); }
  }

  // -------------------------------------------------------------------------------------------------------------
  // PO — the business conversation (CP0)

  startPO(projectId: string, body: { text?: unknown; requester?: unknown; parent?: unknown }): Run {
    const p = this.project(projectId);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text || text.length > WORDS_MAX) throw new FlowError(`a message of 1 to ${WORDS_MAX} characters is required`);
    const s = this.settings.get(p.id);
    const requester = typeof body.requester === 'string' && body.requester.trim() ? body.requester.trim().slice(0, 80) : s.requester;
    const parent = isTicketId(body.parent) ? body.parent : null;
    const prof = this.profileOf(p.root);
    const tickets = this.tracker(p).list().filter((t) => t.status !== 'rejected').slice(0, 80);
    const productMap = path.join(p.root, 'PRODUCT.md');
    const parentTicket = parent ? this.ticketOf(p, parent) : null;
    const prompt = expandCommand(this.globalDir, 'cohorte-ticket', text) + contextBlock([
      `Project: ${prof.name || path.basename(p.root)}${prof.one_liner ? ` — ${prof.one_liner}` : ''}`,
      `Talk in: ${prof.ui_language || 'the language the person writes in'}`,
      `The person: ${requester || 'a member of the business team'}`,
      `Product map: ${fs.existsSync(productMap) ? productMap : 'none yet (PRODUCT.md is absent — rely on what the person tells you, and on the tickets below)'}`,
      ...productUpdatesLine(p.root),
      '', 'Existing tickets (never duplicate one — say it exists, or propose a follow-up with "parent"):',
      ...(tickets.length ? tickets.map((t) => `- ${t.id} · ${t.status} · ${t.type} · ${t.title}`) : ['(none)']),
      ...(parentTicket ? ['', 'This conversation follows up a delivered ticket — the person is giving feedback on it:', ticketBrief(parentTicket)] : []),
      '', Flow.PO_ASKS,
    ]);
    const run = this.runs.start({ ...mcp(p.root), projectId: p.id, cwd: p.root, command: '/cohorte-ticket', prompt, model: s.models.po, disallowedTools: READ_ONLY, echo: text,
      meta: { role: 'po', title: text.slice(0, 80), ticketId: parent || undefined } });
    this.changed(p.id);
    return run;
  }

  // -------------------------------------------------------------------------------------------------------------
  // COH-65: a conversation with the PO from the screen — its run is driven in the background, its questions are kept
  // here when it stops on them (nobody answers in a background drive), and the developer's answer is its next turn

  private talkFile(projectId: string, runId: string): string { return path.join(this.talksDir, projectId, `${runId}.json`); }
  /** The conversations of a project, newest first. */
  talks(projectId: string): Talk[] {
    const dir = path.join(this.talksDir, projectId);
    let names: string[] = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return []; }
    const out: Talk[] = [];
    for (const n of names) { try { const t = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8')) as Talk; if (t && t.runId) out.push(t); } catch { /* a torn file */ } }
    return out.sort((a, b) => b.at.localeCompare(a.at));
  }
  talk(projectId: string, runId: string): Talk | null {
    try { return JSON.parse(fs.readFileSync(this.talkFile(projectId, runId), 'utf8')) as Talk; } catch { return null; }
  }
  /** The tickets each conversation wrote, read on the tickets themselves: its run is one of many, and is deleted with age. */
  private ticketsByTalk(projectId: string): Map<string, Ticket[]> {
    const out = new Map<string, Ticket[]>();
    for (const t of this.tracker(this.project(projectId)).list()) if (t.conversation) out.set(t.conversation, [...(out.get(t.conversation) || []), t]);
    return out;
  }
  /** The runs a person or the flow may still go back to: a conversation with the PO that is not settled (no ticket yet, or
   *  one that waits for CP0 — a reply corrects it), and the lead and the current run of a feature in progress. */
  private runsInUse(projectId: string): Set<string> {
    const filed = this.ticketsByTalk(projectId);
    const talks = this.talks(projectId).filter((t) => !t.dropped).map((t) => t.runId)
      .filter((id) => !filed.has(id) || filed.get(id)!.some((t) => t.status === 'discussion' || t.status === 'validate'));
    const features = this.features.list(projectId).filter((f) => f.phase !== 'done' && f.phase !== 'abandoned').flatMap((f) => [f.leadRunId, f.currentRunId]);
    return new Set([...talks, ...features].filter((id): id is string => !!id));
  }
  /** The conversations not dropped, newest first, as they stand — for a tool that reads them (`ticket list`, `watch`). */
  talkViews(projectId: string): TalkView[] {
    const talks = this.talks(projectId).filter((t) => !t.dropped);
    // only asked when a run is gone: this is read at every tick
    const written = talks.some((t) => !this.runs.get(t.runId)) ? this.ticketsByTalk(projectId) : null;
    return talks.map((t) => {
      const run = this.runs.get(t.runId);
      const texts = run ? textsOf(run.events) : [];
      const tickets = run ? [...new Set(Object.values(run.tickets || {}))] : (written?.get(t.runId) || []).map((x) => x.id);
      const ended = run?.endedAt || t.at;
      const unfiled = !!run && run.status === 'done' && Date.now() - Date.parse(ended) < FILING_MS && proposalsOf(texts).some((x) => !run.tickets[x.ref]);
      const state: TalkView['state'] = !run ? (tickets.length ? 'filed' : 'lost') : run.status === 'running' || unfiled ? 'writing' : t.questions.length ? 'asks'
        : run.status === 'failed' ? 'failed' : run.status === 'stopped' ? 'lost' : tickets.length ? 'filed' : 'waits';
      // a run whose process died has no end of its own on file: its last event is when it was last seen
      const last = run?.events[run.events.length - 1];
      // a turn begins with the person's words
      const turn = [...(run?.events || [])].reverse().find((e) => e.kind === 'reply');
      const since = !run ? t.at : state === 'writing' ? (turn ? new Date(turn.t).toISOString() : run.startedAt) : state === 'asks' ? t.questions[t.questions.length - 1].at
        : state === 'lost' ? (last ? new Date(last.t).toISOString() : run.startedAt) : ended;
      const said = [...texts].reverse().map((x) => stripBlocks(x).trim()).find(Boolean) || '';
      return { runId: t.runId, need: t.need, at: t.at, state, since, questions: state === 'asks' ? t.questions : [], message: said ? said.slice(-TALK_MESSAGE) : null,
        error: state === 'failed' ? String(run?.result?.text || 'its turn failed').slice(0, 500) : null, tickets, costUsd: run?.result?.costUsd || 0 };
    });
  }
  private saveTalk(t: Talk): void {
    const f = this.talkFile(t.projectId, t.runId);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    const tmp = `${f}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(t, null, 2));
    rename(tmp, f);
  }
  /** A need, in the developer's words: the PO's first turn. */
  askPO(projectId: string, text: unknown): Run {
    const run = this.startPO(projectId, { text });
    this.runs.store?.schedule(run, true); // on file before the conversation that names it: a reader between the two would call it lost
    this.saveTalk({ runId: run.id, projectId: run.projectId, need: String(text).trim(), at: now(), questions: [], dropped: false });
    return run;
  }
  /** COH-66: run by the flow, the PO's questions must be questions the screen can show. */
  static readonly PO_ASKS = 'You run in the background, from the developer\'s screen: every question and every decision you leave to the person goes through AskUserQuestion (one call, up to four questions, your recommendation first) — never as numbered questions in your text, which the screen never shows as questions.';
  /**
   * COH-66: what the PO's next turn must know — the tickets this conversation filed, by `ref`, so a correction updates
   * the same ticket instead of filing a second one (TEP-19 → TEP-21), and how to ask.
   */
  private poReplyContext(p: Project, run: Run): string {
    const tr = this.tracker(p);
    const filed = Object.entries(run.tickets || {}).map(([ref, id]) => { const t = tr.get(id); return t ? `- ${ref} → ${t.id}${t.key ? ` (${t.key})` : ''} · ${t.title} · ${t.status}` : null; }).filter(Boolean) as string[];
    return contextBlock([
      ...(filed.length ? ['Tickets this conversation already filed — to correct one, post its block again with exactly the same "ref" (even if its title changes); a new "ref" files a second ticket:', ...filed.slice(0, 20), ''] : []),
      Flow.PO_ASKS,
    ]);
  }
  /** The developer's reply (an answer to its questions, or a change to the tickets it wrote): the PO's next turn. */
  replyPO(projectId: string, runId: string, text: unknown): Run {
    const p = this.project(projectId);
    const run = this.runs.get(runId);
    if (!run || run.meta.role !== 'po' || run.projectId !== p.id) throw new FlowError('no such conversation with the product owner', 404);
    const err = this.runs.reply(run, text, this.poReplyContext(p, run));
    if (err) throw new FlowError(err, 409);
    this.runs.store?.schedule(run, true); // running on file before its questions are gone: never seen as waiting in between
    const t = this.talk(p.id, runId);
    this.saveTalk({ runId, projectId: p.id, need: t?.need || run.meta.title || '', at: t?.at || now(), questions: [], dropped: false });
    this.changed(p.id);
    return run;
  }
  /** Its run asked a question in a background drive: kept for the developer, whose answer is the next turn. */
  keepPOQuestion(run: Run, x: Pending): void {
    const t = this.talk(run.projectId, run.id) || { runId: run.id, projectId: run.projectId, need: run.meta.title || '', at: now(), questions: [], dropped: false };
    if (!t.questions.some((q) => q.requestId === x.requestId)) t.questions.push({ requestId: x.requestId, at: now(), questions: x.questions || [] });
    this.saveTalk(t);
    this.changed(run.projectId);
  }
  /** Dropped by the developer: no longer shown; a turn in flight in this process is stopped (its driver stops its own). */
  dropPO(projectId: string, runId: string): void {
    const p = this.project(projectId);
    const t = this.talk(p.id, runId);
    if (!t) throw new FlowError('no such conversation with the product owner', 404);
    this.saveTalk({ ...t, dropped: true });
    const run = this.runs.get(runId);
    if (run && run.status === 'running' && run.child) this.runs.stop(run);
    this.changed(p.id);
  }

  /** Upserts the draft tickets a PO turn proposed (status `validate` until the requester validates them: CP0). */
  private async onPOEnd(r: Run): Promise<void> {
    const p = this.project(r.projectId);
    const tr = this.tracker(p);
    const props = proposalsOf(textsOf(r.events));
    const requester = this.settings.get(p.id).requester;
    // audit PO-REF-LINKS-UNRESOLVED: the PO names a parent or a dependency by its `ref` (the epic of this very turn has
    // no id yet) — an id is the slug of the TITLE, never the ref. Every proposal gets its ticket first, then the links
    // are translated ref → id; stored raw, a child pointed at an epic that does not exist (`cohorte run <epic>`: "no tickets")
    const filed: { prop: typeof props[number]; id: string; fresh: boolean }[] = [];
    for (const prop of props) {
      const existing = r.tickets[prop.ref] ? tr.get(r.tickets[prop.ref]) : null;
      if (existing && !['discussion', 'validate'].includes(existing.status)) continue; // validated already: later revisions do not rewrite it
      const t = existing || tr.create({ ...prop, parent: null, dependsOn: [] }, { status: 'validate', requester, conversation: r.id });
      r.tickets[prop.ref] = t.id;
      filed.push({ prop, id: t.id, fresh: !existing });
    }
    const dropped = (v: string): string => `"${v}"`;
    for (const { prop, id, fresh } of filed) {
      const lost: string[] = [];
      /** A ref of this conversation, else the id of a ticket that exists; null (and said on the ticket) otherwise. */
      const idOf = (v: string): string | null => {
        const known = r.tickets[slug(v, 60)] || (tr.get(v) ? v : null);
        if (!known || known === id) lost.push(dropped(v));
        return known && known !== id ? known : null;
      };
      const fields = { title: prop.title, type: prop.type, need: prop.need, value: prop.value, criteria: prop.criteria, outOfScope: prop.outOfScope,
        priority: prop.priority, size: prop.size, parent: (prop.parent ? idOf(prop.parent) : null) || (prop.parent ? null : r.meta.ticketId || null),
        dependsOn: [...new Set((prop.dependsOn || []).map(idOf).filter((d): d is string => !!d))] };
      // filed anyway (the conversation is the PO's), but what CP0 would refuse is said on the ticket itself
      const problems = ticketProblems(fields, { strict: true });
      const notes = [problems.length ? `To complete before validation: ${problems.join('; ')}.` : '',
        lost.length ? `Links dropped — ${lost.join(', ')} ${lost.length === 1 ? 'names' : 'name'} no ticket of this conversation nor an existing one.` : ''].filter(Boolean).join(' ');
      const t = tr.update(id, { ...fields, notes });
      if (!t) continue;
      if (fresh) await tr.move(t);
    }
    if (props.length) this.epicsFollow(p); // a ticket filed under an epic that was done reopens it
    this.runs.store?.schedule(r, true);
  }

  conversations(projectId: string): ConversationView[] {
    return this.runs.forProject(projectId).filter((r) => r.meta.role === 'po').sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .map((r) => ({ runId: r.id, role: 'po' as const, title: r.meta.title || r.command, status: r.status, startedAt: r.startedAt, ticketId: r.meta.ticketId || null,
        tickets: { ...r.tickets }, pending: [...r.pending.values()].filter((x) => !x.deciding).length }));
  }

  /** CP0. `validate` → backlog; `reject` → rejected. */
  decideTicket(projectId: string, id: string, action: unknown): Ticket {
    const p = this.project(projectId);
    const tr = this.tracker(p);
    const t = tr.get(id);
    if (!t) throw new FlowError('unknown ticket', 404);
    if (action !== 'validate' && action !== 'reject') throw new FlowError('action must be validate or reject');
    // COH-66: a ticket of the backlog nobody works on may still be rejected (a duplicate found after its validation)
    const f = this.features.get(p.id, id);
    const backlogReject = action === 'reject' && t.status === 'backlog' && (!f || ['abandoned', 'failed'].includes(f.phase));
    if (!['discussion', 'validate'].includes(t.status) && !backlogReject) throw new FlowError(`this ticket is already ${t.status}`, 409);
    this.noteHuman(p, { id }, action === 'validate' ? 'cp0-validate' : 'cp0-reject');
    const next = tr.update(id, { status: action === 'validate' ? 'backlog' : 'rejected' }) as Ticket;
    void tr.move(next);
    this.epicsFollow(p); // a rejected ticket may have been the last open one of its epic
    this.changed(p.id);
    return next;
  }

  /**
   * A ticket that needs no business discussion (tech debt, an upgrade, a bug a developer found): straight to the backlog.
   * `status: 'validate'` files it for CP0 instead — what /cohorte-ticket does in a plain session once the requester agreed
   * to it in the chat (a host's PO turns do the same from their blocks). The other fields are the PO's block's.
   */
  /** The project's ticket provider (its profile's `tickets.provider`): the mirror of the local store on the team's tracker. */
  provider(projectId: string): TicketProvider {
    const p = this.project(projectId);
    const cfg = providerConfig(p.root);
    if (cfg.provider === 'markdown') return new MarkdownProvider(this.tracker(p));
    if (cfg.provider === 'jira') return new JiraProvider(this.tracker(p), cfg.jira || {}, {
      globalDir: this.globalDir, cwd: p.root, flowOn: (id) => { const f = this.features.get(p.id, id); return !!f && f.phase !== 'abandoned'; },
    });
    throw new FlowError(`unknown ticket provider "${cfg.provider}" in the profile (tickets.provider) — one of markdown, jira`);
  }

  createTicket(projectId: string, body: Record<string, unknown>): Ticket {
    const p = this.project(projectId);
    const str = (v: unknown, n: number): string => (typeof v === 'string' ? v.trim().slice(0, n) : '');
    const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim()).slice(0, 30) : []);
    const title = str(body.title, 200);
    if (!title) throw new FlowError('a title is required');
    const type = TICKET_TYPES.includes(body.type as TicketType) ? body.type as TicketType : 'tech';
    const status = body.status === 'validate' ? 'validate' : 'backlog';
    const dependsOn = list(body.dependsOn);
    // a proposal on its way to the requester (CP0) must be complete; a developer's own backlog ticket may be terse
    const problems = ticketProblems({ title, type, need: str(body.need, 8000), criteria: list(body.criteria), parent: typeof body.parent === 'string' ? body.parent : null, dependsOn }, { strict: status === 'validate' });
    if (problems.length) throw new FlowError(`the ticket is not valid: ${problems.join('; ')}`);
    const pick = <T extends string>(v: unknown, all: readonly T[], d: T): T => ((all as readonly unknown[]).includes(v) ? (v as T) : d);
    const tr = this.tracker(p);
    const parent = isTicketId(body.parent) && tr.get(body.parent) ? body.parent : null;
    const t = tr.create({ title, type, need: str(body.need, 8000), value: str(body.value, 2000), criteria: list(body.criteria), outOfScope: list(body.outOfScope),
      priority: pick(body.priority, ['high', 'medium', 'low'] as const, 'medium'), size: pick(body.size, ['S', 'M', 'L', '?'] as const, '?'), parent, dependsOn } as TicketProposal,
    { status, requester: str(body.requester, 80) || this.settings.get(p.id).requester, parent });
    void tr.move(t);
    if (parent) this.epicsFollow(p);
    this.changed(p.id);
    return t;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Lead — a developer takes a ticket (worktree, framing, CP1)

  /** `lead: false` — the caller is the lead (a /cohorte-plan in a plain session): the worktree and record only, no lead run. */
  take(projectId: string, ticketId: string, { confirmed = false, lead = true } = {}): Feature {
    const p = this.project(projectId);
    const t = this.ticketOf(p, ticketId);
    if (!t) throw new FlowError('unknown ticket', 404);
    if (!ops.FEATURE_ID.test(ticketId)) throw new FlowError('the ticket id is not a valid feature id');
    this.claim(p.id, ticketId);
    try { return this.takeHeld(p, t, ticketId, confirmed, lead); } finally { this.release(p.id, ticketId); }
  }

  private takeHeld(p: Project, t: Ticket, ticketId: string, confirmed: boolean, lead: boolean): Feature {
    const existing = this.features.get(p.id, ticketId);
    // audit reopened-ticket-untakeable: delivered, then moved back to the backlog (a defect found: `cohorte ticket move
    // <id> backlog`, which reopens its epic too) — it is taken again, as a new attempt on the same record
    const reopened = !!existing && Flow.reopened(t, existing);
    // audit take-leaves-orphan-provisioning-record: a record left `provisioning` by a take that was refused after it
    // was written (before this fix) — no worktree, no driver, no job of ours: nothing will ever move it, it is taken again
    const orphan = !!existing && existing.phase === 'provisioning' && !existing.worktree && !existing.driver && !this.mine(p.id, ticketId);
    if (existing && !['abandoned', 'failed'].includes(existing.phase) && !reopened && !orphan) throw new FlowError(existing.phase === 'done' ? `this ticket is done — move it back first (cohorte ticket move ${ticketId} backlog) to work on it again` : 'this ticket is already being worked on', 409);
    if (!['backlog', 'framing'].includes(t.status) && !existing) throw new FlowError(`only a backlog ticket can be taken (this one is ${t.status})`, 409);
    const wt = this.worktreeFor(p, ticketId);
    // audit take-leaves-orphan-provisioning-record: the worktree job first — the gate's ask or deny, a folder already
    // there throw OpError here, before the record exists (or, for a new attempt, is touched). Created first, the record
    // stayed `provisioning` with no driver: the confirmed retry, and every later take, read "already being worked on"
    if (!wt) ops.createWorktree(this.jobs, p, ticketId, { confirmed });
    const f = existing || this.features.create(p.id, ticketId, t.title);
    f.error = null; f.checkpoint = null; f.sessionLead = !lead;
    if (existing) Flow.newAttempt(f);
    if (reopened) { f.pr = null; f.plan = null; } // the merged PR and the plan of its first delivery are not this attempt's
    if (wt) {
      f.worktree = wt.path; f.branch = wt.branch;
      this.features.save(f);
      if (lead) this.startLead(p, f); else this.features.phase(f, 'framing');
    } else {
      this.own(f);
      this.features.phase(f, 'provisioning');
    }
    this.setTicket(p, ticketId, { status: 'framing' });
    this.changed(p.id);
    return f;
  }

  private worktreeFor(p: Project, id: string): { path: string; branch: string | null } | null {
    const prefix = this.profileOf(p.root).vcs?.feature_branch_prefix || 'feature/';
    const wts = registry.worktrees(p.root).slice(1);
    return wts.find((w) => w.branch === `${prefix}${id}`) || wts.find((w) => path.basename(w.path) === `${path.basename(p.root)}-${id}`) || null;
  }

  /**
   * COH-42: a command's output never goes into a feature's error (it is shown on one ticket line): its full text is
   * written to <data>/logs/<project>/<id>.<what>.log, and the error is its last meaningful line plus that path.
   */
  failureLog(projectId: string, id: string, what: string, lines: string[]): string {
    const last = [...lines].reverse().map((l) => l.trim()).find((l) => l && /error|fail|denied|not found|cannot|ERR/i.test(l))
      || [...lines].reverse().map((l) => l.trim()).find(Boolean) || 'no output';
    const summary = last.length > 160 ? `${last.slice(0, 160)}…` : last;
    if (!/^[A-Za-z0-9._-]+$/.test(projectId) || !/^[A-Za-z0-9._-]+$/.test(id) || !this.logDir) return summary;
    const file = path.join(this.logDir, projectId, `${id}.${what}.log`);
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, `${lines.join('\n')}\n`); } catch { return summary; }
    return `${summary} — full output: ${file}`;
  }

  onJob(job: Job): void {
    if (job.kind !== 'worktree-create' || !job.tag || job.status === 'running' || job.status === 'starting') return;
    const f = this.features.get(job.projectId, job.tag);
    if (!f || f.phase !== 'provisioning') return;
    let p: Project;
    try { p = this.project(job.projectId); } catch { return; }
    if (job.status !== 'done') {
      this.features.phase(f, 'failed', null, `the worktree could not be created: ${this.failureLog(p.id, f.id, 'worktree', job.lines)}`);
      this.release(p.id, f.id);
      this.changed(p.id);
      return;
    }
    const wt = this.worktreeFor(p, f.id);
    if (!wt) { this.features.phase(f, 'failed', null, 'the worktree job finished but no worktree was found for this feature'); this.release(p.id, f.id); this.changed(p.id); return; }
    f.worktree = wt.path; f.branch = wt.branch;
    this.features.save(f);
    if (f.sessionLead) this.features.phase(f, 'framing');
    else { try { this.startLead(p, f); } catch (e) { this.features.phase(f, 'failed', null, String((e as Error).message || e)); } }
    this.release(p.id, f.id);
    this.changed(p.id);
  }

  /** The worktree inherits the main checkout's trust (lib/doctor.js trustWorktree); what is still untrusted is a warning. */
  private trustOf(p: Project, f: Feature): void {
    if (!f.worktree) return;
    try { trustWorktree(f.worktree, p.root, this.globalDir); } catch { /* the store is unwritable: the warning below says what to do */ }
    const trust = checkTrust(f.worktree, this.globalDir);
    f.warning = trust.status === 'warn' ? `${trust.detail} — fix: ${trust.fix}` : null;
  }

  private startLead(p: Project, f: Feature): void {
    const t = this.ticketOf(p, f.id);
    if (!t || !f.worktree) throw new FlowError('the ticket or its worktree is gone');
    this.trustOf(p, f);
    this.syncBeforeLead(p, f);
    this.localEnv(p, f);
    const s = this.settings.get(p.id);
    const prompt = expandCommand(this.globalDir, 'cohorte-plan', f.id) + contextBlock([
      `Worktree: ${f.worktree} (branch ${f.branch || '?'}) — every file you write goes here.`,
      // the worktree's own copy first: it is the one the build edits, and always readable
      `Product map: ${[f.worktree, p.root].map((d) => path.join(d, 'PRODUCT.md')).find((x) => fs.existsSync(x)) || 'none'}`,
      `Main checkout (read only: its PIPELINE.md, .claude/profile.json, specs/ when this worktree has no copy): ${p.root}`,
      'No stage before ship may commit, push, open a PR or start a CI workflow (the gate refuses it, nobody can allow it): never plan such a step. What only the CI can show is a §9 line tagged `· pr-checks`.',
      ...designLines(f.worktree),
      '', 'THE TICKET (validated by the business at CP0):', ticketBrief(t),
    ]);
    const run = this.runs.start({ ...mcp(f.worktree), projectId: p.id, cwd: f.worktree, command: `/cohorte-plan ${f.id}`, prompt, model: s.models.lead, permissionMode: 'acceptEdits', allowedTools: this.webOf(p),
      addDirs: Flow.leadDirs(p, f), meta: { role: 'lead', featureId: f.id, ticketId: f.id, title: t.title } });
    f.leadRunId = run.id;
    this.own(f);
    this.features.phase(f, 'framing');
  }

  /** The developer writes to the lead (framing, or after CP1/CP2 asked to re-frame). */
  replyLead(projectId: string, id: string, text: unknown): void {
    const p = this.project(projectId);
    this.claim(p.id, id);
    try { this.replyLeadHeld(p, id, text); } finally { this.release(p.id, id); } // every refusal gives the lease back
  }

  private replyLeadHeld(p: Project, id: string, text: unknown): void {
    const f = this.mustFeature(p.id, id);
    if (!['framing', 'cp1', 'cp2'].includes(f.phase)) throw new FlowError(`the lead is not in a conversation (the feature is in ${f.phase})`, 409);
    const run = f.leadRunId ? this.runs.get(f.leadRunId) : null;
    if (!run) throw new FlowError('the lead conversation is gone', 410);
    const err = this.runs.reply(Flow.leadReads(p, f, run), text);
    if (err) throw new FlowError(err, 409);
    this.noteHuman(p, f, 'lead-reply'); // COH-38: a reply to the lead is one of the developer's decisions
    f.questions = (f.questions || []).filter((k) => k.stage !== 'lead'); // the reply answers them
    if (f.phase === 'cp2') f.corrections.push({ at: now(), checkpoint: 'cp2', text: String(text) });
    // the reply answers what the lead asked while it froze the spec: this turn is still that freeze (CP1 stands)
    const freeze = f.freezeOpen === true && ['framing', 'cp1'].includes(f.phase);
    f.freezeOpen = false;
    this.own(f);
    this.features.phase(f, freeze ? 'freezing' : 'framing');
    this.changed(p.id);
  }

  private async onLeadEnd(r: Run, f: Feature): Promise<void> {
    const p = this.project(r.projectId);
    const spec = this.specOf(f);
    if (f.phase === 'freezing') {
      // audit freezing-lead-question-dropped: the lead did not end its turn — it was stopped on a question nobody
      // could answer there (a background drive, a pipe), or stopped, or it failed. Nothing is built on a spec it was
      // still completing: its question waits for the developer's reply (which resumes the freeze), else a CP2 asks
      const asks = (f.questions || []).filter((k) => k.stage === 'lead' && !k.answers);
      const frozen = !!spec && !!spec.status && spec.status !== 'draft';
      if (r.status !== 'done' && asks.length) {
        f.freezeOpen = true;
        if (frozen) this.features.phase(f, 'framing');
        else this.features.phase(f, 'cp1', { kind: 'cp1', reason: 'the lead did not freeze the spec: it asks you something first — answer it, or approve again', openedAt: now() });
        return;
      }
      if (r.status !== 'done' && frozen) {
        this.features.phase(f, 'cp2', { kind: 'cp2', reason: `the lead run ${r.status} while it completed the frozen spec — continue: build on the spec as it stands · reframe: send the lead back`, openedAt: now() });
        return;
      }
      if (spec && spec.status && spec.status !== 'draft') {
        // COH-49: the engine runs the migration rollback check itself before the build — a spec that passes it carries
        // no rollback reservation; one that fails sends the lead back once to fill ## Rollback (the approval stands)
        const rb = f.worktree ? rollbackCheckFile(path.join(f.worktree, 'specs', `${f.id}.md`)) : null;
        if (rb) {
          const asked = !rb.ok && !f.rollbackCheck?.asked && r.status === 'done';
          f.rollbackCheck = { at: now(), ok: rb.ok, detail: rb.detail, ...(asked || f.rollbackCheck?.asked ? { asked: true } : {}) };
          if (asked && !this.runs.reply(Flow.leadReads(p, f, r), Flow.rollbackBrief(f.id, rb.detail))) { this.features.save(f); this.changed(p.id); return; }
          this.features.save(f);
        }
        this.features.phase(f, 'autopilot');
        this.setTicket(p, f.id, { status: 'building' });
        await this.advance(p, f);
      } else {
        this.features.phase(f, 'cp1', { kind: 'cp1', reason: 'the lead did not freeze the spec — answer it, or approve again', openedAt: now() });
      }
      return;
    }
    const plan = lastOf(textsOf(r.events), 'cohorte-plan', toPlan);
    if (plan && r.status === 'done') {
      // The spec names design files no stage can open (no design server in the worktree's .mcp.json, an agent with a
      // connector's tool names, a server that did not sign in when this very run started): CP1 says it, whether or
      // not the lead did — a build once ran 13 minutes without the frames and said so at the end.
      try {
        const line = f.worktree ? designCoherence(f.worktree, readText(path.join(f.worktree, 'specs', `${f.id}.md`)), r.mcpDown) : null;
        if (line && !(plan.coherence || []).some((c) => /design/i.test(c) && /(cannot|can't|not)\b[^.]*\bopen/i.test(c))) plan.coherence = [line, ...(plan.coherence || [])];
        // …or it has a step the gate refuses to every stage before ship (commit, push, start a workflow)
        const locked = f.worktree ? lockedCoherence(readText(path.join(f.worktree, 'specs', `${f.id}.md`))) : null;
        if (locked) plan.coherence = [...(plan.coherence || []), locked];
      } catch { /* a hint, never a reason to lose the plan */ }
      f.plan = plan;
      // audit PLAN-QUESTIONS-NOT-HONOURED: a plan whose `questions` is not empty is still asking (/cohorte-plan) — CP1
      // says so, with the questions, instead of "the plan is ready" over points the lead flagged as open
      const open = plan.questions;
      this.features.phase(f, 'cp1', { kind: 'cp1', openedAt: now(), reason: open.length
        ? `the lead still asks ${open.length === 1 ? 'a question' : `${open.length} questions`} — answer (correct, or cohorte lead ${f.id} --note "…"), or approve the plan as it stands: ${open.join(' · ').slice(0, 600)}`
        : 'the plan is ready' });
    } else if (r.status !== 'done') {
      const asks = (f.questions || []).filter((k) => k.stage === 'lead' && !k.answers); // COH-58: stopped to ask you, not broken
      this.features.phase(f, 'framing', null, asks.length ? null : `the lead run ${r.status}${r.result?.text ? `: ${r.result.text.slice(0, 300)}` : ''}`);
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Adopt — work started in a plain Claude Code session (/cohorte-spec, a branch) joins the flow

  /** Specs in the main checkout or a feature worktree that no live feature record follows. A draft is listed, not adoptable. */
  adoptable(projectId: string): AdoptableSpec[] {
    const p = this.project(projectId);
    const out = new Map<string, AdoptableSpec>();
    const wts = registry.worktrees(p.root);
    const prefix = this.profileOf(p.root).vcs?.feature_branch_prefix || 'feature/';
    for (const [i, w] of wts.entries()) {
      for (const s of scanSpecs(w.path) as { id: string; status?: string; title?: string }[]) {
        if (!ops.FEATURE_ID.test(s.id)) continue;
        const f = this.features.get(p.id, s.id);
        if (f && !['abandoned', 'failed'].includes(f.phase)) continue;
        if (s.status === 'merged' && this.ticketOf(p, s.id)?.status === 'done') continue;
        const own = i > 0 && (w.branch === `${prefix}${s.id}` || path.basename(w.path) === `${path.basename(p.root)}-${s.id}`);
        // the feature's own worktree wins over the main checkout's copy of the same spec
        if (out.has(s.id) && !own) continue;
        out.set(s.id, { id: s.id, title: s.title || s.id, status: s.status || null, worktree: i > 0 ? w.path : null, branch: w.branch || null, ticket: !!this.ticketOf(p, s.id) });
      }
    }
    return [...out.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  /**
   * Creates the feature record of a spec written outside the flow, at the phase its files say: a frozen or
   * in-progress spec opens the checkpoint the autopilot would stop at next (CP3 when review and verify are clean,
   * else CP2 — continue runs the next stage); shipped waits on its PR; merged goes on to the journal and closes. The ticket of the same id is linked (created from the spec when there is none).
   */
  async adopt(projectId: string, id: string): Promise<Feature> {
    const p = this.project(projectId);
    if (!ops.FEATURE_ID.test(id)) throw new FlowError('not a feature id');
    this.claim(p.id, id);
    try { return await this.adoptHeld(p, id); } finally { this.release(p.id, id); }
  }

  private async adoptHeld(p: Project, id: string): Promise<Feature> {
    const existing = this.features.get(p.id, id);
    if (existing && !['abandoned', 'failed'].includes(existing.phase)) throw new FlowError(`the flow already follows ${id} (it is ${existing.phase})`, 409);
    const cand = this.adoptable(p.id).find((x) => x.id === id);
    if (!cand) throw new FlowError(`no specs/${id}.md to adopt in the main checkout or a worktree`, 404);
    if (!cand.status || cand.status === 'draft') throw new FlowError(`specs/${id}.md is a draft — freeze it first (/cohorte-spec), or take the ticket to frame it with the lead`, 409);
    // never on the default branch: the stages commit where they run
    if (!cand.worktree) throw new FlowError(`specs/${id}.md is only in the main checkout, and the autopilot never runs on the default branch — take it with \`cohorte take ${id} --no-lead\` (it creates the feature's worktree), move the spec into that worktree, then \`cohorte checkpoint ${id} approve\` hands it to the autopilot`, 409);
    const tr = this.tracker(p);
    let t = tr.get(id);
    if (!t) t = tr.create({ title: cand.title, type: 'feature', need: `Started in a Claude Code session — see specs/${id}.md.` } as TicketProposal, { id, status: 'framing', requester: this.settings.get(p.id).requester });
    const f = existing || this.features.create(p.id, id, t.title);
    this.noteHuman(p, { id }, 'adopt'); // on file before the record moves, as a person's step would be
    f.worktree = cand.worktree;
    f.branch = cand.branch;
    f.error = null; f.checkpoint = null;
    if (existing) Flow.newAttempt(f);
    this.features.save(f);
    const spec = this.specOf(f);
    let status: TicketStatus = 'building';
    if (cand.status === 'shipped' || cand.status === 'merged') {
      const pull = f.branch && (await gitinfo.ghAvailable()) ? await gitinfo.pullFor(p.root, f.branch) : null;
      f.pr = pull ? { number: pull.number, url: pull.url, state: pull.state, checks: pull.checks } : null;
      this.features.phase(f, 'pr');
      status = 'pr';
      this.setTicket(p, id, { status, pr: pull ? `#${pull.number}` : null });
      if (cand.status === 'merged' || pull?.state === 'MERGED') await this.track(this.onMerged(p, f));
    } else if (spec) {
      const step = nextStep(f.id, this.signals(f, spec), { ...f, stages: f.stages.slice(f.epoch || 0) }, this.settings.get(p.id));
      const reason = step.kind === 'checkpoint' ? step.reason : `adopted from a Claude Code session — continue runs ${step.stage} next`;
      const cp = step.kind === 'checkpoint' ? step.cp : 'cp2';
      this.features.phase(f, cp, { kind: cp, reason, openedAt: now() });
      status = cp === 'cp3' ? 'checkpoint' : 'building';
      this.setTicket(p, id, { status });
    }
    this.changed(p.id);
    return f;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Checkpoints

  /** `defer`: a typed decision (CP1 approve, CP3 approve/correct, CP2 continue/correct/defer) from a terminal that detaches — recorded,
   *  and the stage it starts left `pending` for the background drive (resume). COH-47. */
  checkpoint(projectId: string, id: string, body: { action?: unknown; text?: unknown; relayed?: unknown; defer?: unknown }): Feature {
    const p = this.project(projectId);
    this.mustFeature(p.id, id);
    this.claim(p.id, id);
    this.clearControl(p.id, id); // a person acted at the checkpoint: an older pause or cancel no longer applies
    try { return this.checkpointHeld(p, id, body); } finally { this.release(p.id, id); }
  }

  private checkpointHeld(p: Project, id: string, body: { action?: unknown; text?: unknown; relayed?: unknown; defer?: unknown }): Feature {
    const f = this.mustFeature(p.id, id);
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (text.length > WORDS_MAX) throw new FlowError(`a note of at most ${WORDS_MAX} characters — nothing was recorded`);
    const action = body.action;
    // a person's answer, on file BEFORE the record moves (another process re-reading it in between finds it there)
    if (body.relayed !== true && typeof action === 'string') {
      const cp = f.checkpoint?.kind || (f.sessionLead ? 'cp1' : null);
      const kind = (action === 'abandon' ? 'abandon' : cp ? `${cp}-${action}` : null) as HumanKind | null;
      // a CP1 reply is noted by replyLead (lead-reply), once; a refused continue on a security CP2 is no decision
      const refused = cp === 'cp2' && action === 'continue' && f.checkpoint?.cause === 'security';
      if (kind && (kind as string) !== 'cp1-reply' && !refused) this.noteHuman(p, f, kind);
      if (kind === 'cp3-approve' || kind === 'abandon') { // on the record too, as the developer's own
        const did = FeatureStore.newId();
        this.noteHuman(p, f, 'answer', did);
        this.features.addDecision(f, { id: did, runId: '', stage: cp || f.phase, question: kind === 'abandon' ? 'Abandon the feature' : 'CP3 — ship it (open the PR)', header: 'checkpoint',
          options: [], chosen: String(action), by: 'human', agreement: null, category: null, source: null, rationale: `${this.by === 'ui' ? 'from a host' : 'typed at a terminal'}${text ? `: ${text}` : ''}` });
      }
      f.integrity = null; // a person is looking at it now
    }
    // relayed: a CP1/CP2 answer a Claude Code session passed on, in the developer's words — recorded as such
    if (body.relayed === true && f.checkpoint || body.relayed === true && f.sessionLead) {
      this.features.addDecision(f, { runId: '', stage: f.checkpoint?.kind || 'cp1', question: `${(f.checkpoint?.kind || 'cp1').toUpperCase()} · ${f.checkpoint?.reason || 'the plan'}`, header: 'checkpoint',
        options: [], chosen: String(action), by: 'remote', agreement: null, category: null, source: null, rationale: `relayed from a Claude Code session — the developer said: "${text}"` });
    }
    const cp = f.checkpoint?.kind;
    // COH-47: typed in a terminal that detaches — the stage it starts is left `pending` for the background drive
    const later = body.defer === true;
    const pend = (stage: NonNullable<Feature['pending']>['stage'], decision: HumanKind, input = '', why = '') => { f.pending = { stage, at: now(), by: this.by, decision, input, why }; this.features.save(f); };
    // COH-47: a note given at the checkpoint answers what a stopped stage asked and nobody answered
    if (text && cp === 'cp2' && typeof action === 'string' && ['continue', 'correct', 'defer'].includes(action)) {
      for (const k of f.questions || []) if (!k.answers) k.note = text; // it may answer it: the next stage reads it with the question
    }
    if (action === 'abandon') {
      const run = f.currentRunId ? this.runs.get(f.currentRunId) : null;
      if (run) this.runs.stop(run);
      f.pending = null; f.shipOnClean = null; // what was decided before (a ship, a merge left pending) is not for an abandoned feature
      this.features.phase(f, 'abandoned');
      this.setTicket(p, f.id, { status: 'backlog' });
      this.learn(p, f, 'abandoned');
      this.changed(p.id);
      return f;
    }
    if (action === 'approve' && f.sessionLead && ['framing', 'cp1'].includes(f.phase)) {
      // CP1 from a plain session: its lead froze the spec on the developer's approval; the autopilot takes it from here
      const spec = this.specOf(f);
      if (!spec || !spec.status || spec.status === 'draft') throw new FlowError(`specs/${f.id}.md is not frozen in ${f.worktree} — freeze it first (the lead's step 4)`, 409);
      if (text) f.corrections.push({ at: now(), checkpoint: 'cp1', text });
      Flow.newPlan(f);
      this.features.phase(f, 'autopilot');
      this.setTicket(p, f.id, { status: 'building' });
      if (later) pend('advance', 'cp1-approve'); else void this.track(this.advance(p, f), f);
      this.changed(p.id);
      return f;
    }
    if (!cp) throw new FlowError('no checkpoint is open on this feature', 409);
    if (cp === 'cp1') {
      if (action === 'approve') {
        const run = f.leadRunId ? this.runs.get(f.leadRunId) : null;
        if (!run) throw new FlowError('the lead conversation is gone', 410);
        const brief = [
          'CP1 APPROVED — the developer validated your plan.', text ? `They add: ${text}` : '',
          'Freeze the spec now (status: frozen, decisions journal, design brief if any), exactly as your instructions say for the freeze, then end your turn with one line.',
        ].filter(Boolean).join('\n');
        const err = later ? null : this.runs.reply(Flow.leadReads(p, f, run), brief);
        if (err) throw new FlowError(err, 409);
        Flow.newPlan(f); // COH-53: a new plan — the autopilot's memory of the old one (a build stopped at readiness) is not this one's
        f.freezeOpen = false;
        if (later) pend('freeze', 'cp1-approve', brief); else this.own(f);
        this.features.phase(f, 'freezing');
      } else if (action === 'reply') {
        this.replyLead(p.id, id, text);
      } else throw new FlowError('CP1 takes approve, reply or abandon');
    } else if (cp === 'cp2') {
      // a fix round for the PR's red checks that a person steers on its way (a correction, findings or an item left
      // open) is no longer the mechanical repair their first approval covers: it ends at CP3
      if (f.prFix?.active && (action === 'correct' || action === 'defer')) f.prFix.look = action === 'correct' ? 'you corrected it on the way' : 'something was left open on the way';
      // COH-37: continuing would only open the same CP2 again (a `cohorte run` would loop on it)
      if (action === 'continue' && f.checkpoint?.cause === 'security')
        throw new FlowError('continue does not clear a security finding: correct it (correct --note "…"), or abandon', 409);
      if (action === 'defer' && f.checkpoint?.cause === 'out-of-reach') {
        // the person leaves the item no stage can do open until CP3: the line goes on from where it stopped (the
        // review after the fix, the next fix round…) — only a NEW such item stops it again
        if (text) f.corrections.push({ at: now(), checkpoint: 'cp2', text });
        Flow.leaveOpen(f); f.failures = {};
        this.features.phase(f, 'autopilot');
        if (later) pend('advance', 'cp2-defer');
        else void this.track(this.advance(p, f), f);
      } else if (action === 'defer') {
        if (f.checkpoint?.cause !== 'not-converging') throw new FlowError('defer is offered only when the review is not converging, or on an item no stage can do', 409);
        // the developer lives with what is left: one review run parks the open findings (Deferred, verdict.json) and
        // writes the clean bill — then verify and CP3, where each deferred finding may become a ticket
        if (text) f.corrections.push({ at: now(), checkpoint: 'cp2', text });
        f.reservationsAck = true; f.failures = {};
        this.features.phase(f, 'autopilot');
        const input = `${f.id} DEFER-REST: the developer deferred every remaining non-security finding at CP2 (the review was not converging) — do not review again: follow /cohorte-review §Autopilot rounds (DEFER-REST)`;
        if (later) pend('review', 'cp2-defer', input, 'the developer deferred the rest at CP2');
        else this.startStage(p, f, 'review', this.settings.get(p.id).models.review, input, 'the developer deferred the rest at CP2');
      } else if ((action === 'continue' || action === 'correct') && f.checkpoint?.cause === 'pr-checks' && f.prFix && f.pr?.state === 'OPEN') {
        // the PR's checks are red: the fix round, briefed with what failed (specs/reports/<id>.pr-checks.md). Its end is
        // the push to the same PR — with no second CP3 when it stayed the small repair the approval covers (prFixLook)
        if (action === 'correct' && !text) throw new FlowError('say what to correct');
        if (text) f.corrections.push({ at: now(), checkpoint: 'cp2', text });
        if (f.prFix.rounds >= policyOf(this.profileOf(p.root)).prFixRounds) f.prFix.rounds = 0; // at the cap: the person gives a fresh budget
        this.startPrFix(p, f, text, later ? (action === 'correct' ? 'cp2-correct' : 'cp2-continue') : null);
      } else if (action === 'continue' && Flow.closingInterrupted(f)) {
        // COH-45: merged already (or its learn/reconcile was cut short): continue finishes the close-out — never the
        // build path again, which would send a merged feature back to CP3
        const last = f.stages[f.stages.length - 1];
        if (last && last.status === 'stopped') last.status = 'failed';
        if (text) f.corrections.push({ at: now(), checkpoint: 'cp2', text });
        this.features.phase(f, 'closing');
        if (f.stages.slice(f.epoch || 0).some((x) => x.stage === 'learn' && x.status === 'done')) this.close(p, f); // this attempt's journal
        else this.learn(p, f, 'merged');
        this.changed(p.id);
        return f;
      } else if (action === 'continue') {
        f.reservationsAck = true; f.failures = {}; f.answered = f.stages.length;
        // COH-53: continue at "not ready" runs the readiness check again — never re-reads the verdict that stopped it
        if (f.checkpoint?.cause === 'not-ready') Flow.staleReadiness(f, true);
        if (f.checkpoint?.cause === 'out-of-reach') Flow.leaveOpen(f); // go on without it, as defer does
        f.rounds = 0; // COH-33: continuing gives the loop a fresh budget, else the same CP2 opens again at once
        const last = lastStage(f.stages);
        // COH-45: a stage the person answers with continue (stopped on a permission, a pause, a restart) is run again
        // on the SAME model — escalation is for a genuine failure of the agent, never for a stop
        if (last && last.status !== 'done' && last.stage !== 'ship') last.retrySame = true;
        // COH-41: a ship stopped after its CP3 approval (a record from before 1.5.1) ships again — no new CP3
        const approval = last && last.stage === 'ship' && last.status === 'stopped' ? this.shipApproval(f) : null;
        if (last && last.status === 'stopped') last.status = 'failed';
        if (text) f.corrections.push({ at: now(), checkpoint: 'cp2', text });
        if (approval && !later && this.refusedFirst(p, f)) { /* what the review found comes before that ship */ } else if (approval) {
          if (later) pend('ship', 'cp2-continue', f.id, 'approved at CP3 — resumed');
          else this.startStage(p, f, 'ship', this.settings.get(p.id).models.ship, f.id, 'approved at CP3 — resumed');
          this.features.phase(f, 'shipping');
        } else {
          this.features.phase(f, 'autopilot');
          if (later) pend('advance', 'cp2-continue');
          else void this.track(this.advance(p, f), f);
        }
      } else if (action === 'correct') {
        if (!text) throw new FlowError('say what to correct');
        f.corrections.push({ at: now(), checkpoint: 'cp2', text });
        f.reservationsAck = true; f.failures = {};
        // out-of-reach: what was missing is given. The items this CP2 names were not left open: tried again, and said again if they still cannot be done
        const lead = f.checkpoint?.cause === 'not-ready' && f.leadRunId ? this.runs.get(f.leadRunId) : null;
        if (f.checkpoint?.cause === 'not-ready') Flow.staleReadiness(f, true);
        if (lead && !this.runs.reply(Flow.leadReads(p, f, lead), Flow.notReadyBrief(f.id, text))) {
          // COH-53: the spec is the lead's — it completes it (a fix stage never rewrites the readiness verdict); the
          // build's readiness check runs again once the lead ends
          this.own(f);
          this.features.phase(f, 'freezing');
        } else {
          let input = `${f.id} ${text.replace(/\s+/g, ' ')}`;
          if (f.checkpoint?.cause === 'out-of-reach') input += ' — this answers the stop on an item no stage could do: what was missing may be there now, so try the Remediation items marked "out of reach" again (and say it again in fix.json if one still cannot be done)';
          if (f.checkpoint?.cause === 'conflict' && f.worktree) {
            const st = conflictState(f.worktree);
            const left = [...new Set([...st.unmerged, ...st.markers])];
            input += st.merging && !left.length ? ` — the merge of ${this.defaultRef(p, f)} is in progress and no conflict is left in it: ${(/the merge commit failed: [\s\S]*?(?= — continue: )/.exec(f.checkpoint.reason) || ['its commit is still to be made'])[0]}. Repair what refuses the commit; do not run git (cohorte commits the merge once this stage ends)`
              : ` — and ${conflictBrief(this.defaultRef(p, f), left, this.generateCmd(p))}`;
          }
          this.features.phase(f, 'autopilot');
          if (later) pend('fix', 'cp2-correct', input, 'correction from the developer at CP2');
          else this.startStage(p, f, 'fix', this.settings.get(p.id).models.fix, input, 'correction from the developer at CP2');
        }
      } else if (action === 'reframe') {
        if (!text) throw new FlowError('say what the lead should change');
        const run = f.leadRunId ? this.runs.get(f.leadRunId) : null;
        if (!run) throw new FlowError('the lead conversation is gone', 410);
        const brief = `The autopilot paused at CP2: ${f.checkpoint?.reason}.\nThe developer asks you to re-frame: ${text}\nUpdate the spec (it may be frozen: edit it in place, keep it frozen) and post a new cohorte-plan block.`;
        const err = later ? null : this.runs.reply(Flow.leadReads(p, f, run), brief);
        if (err) throw new FlowError(err, 409);
        f.corrections.push({ at: now(), checkpoint: 'cp2', text });
        f.freezeOpen = false; // a new plan is asked for: CP1 again
        if (later) pend('reframe', 'cp2-reframe', brief); else this.own(f);
        this.features.phase(f, 'framing');
      } else throw new FlowError(`CP2 takes ${f.checkpoint?.cause === 'security' ? '' : 'continue, '}${f.checkpoint?.cause === 'not-converging' || f.checkpoint?.cause === 'out-of-reach' ? 'defer, ' : ''}correct, reframe or abandon`);
    } else if (cp === 'cp3') {
      if (action === 'approve') {
        for (const d of f.decisions) if (d.by === 'remote' && !d.contested) d.confirmed = true; // signed off, never learned
        for (const d of f.decisions) if (d.by === 'decider' && !d.contested && !d.confirmed) {
          d.confirmed = true;
          this.prefs.add(p.id, { feature: f.id, question: d.question, header: d.header, answer: d.chosen, kind: 'confirmed' });
        }
        f.shipNote = text && body.relayed !== true ? text : null;
        this.features.save(f);
        if (later) { f.pending = { stage: 'ship', at: now(), by: this.by }; this.features.phase(f, 'shipping'); }
        else this.shipFresh(p, f, f.id, 'approved at CP3');
      } else if (action === 'correct') {
        if (!text) throw new FlowError('say what to correct');
        f.corrections.push({ at: now(), checkpoint: 'cp3', text }); f.shipNote = null;
        if (f.prFix?.active) f.prFix.look = 'you corrected it on the way';
        this.features.phase(f, 'autopilot');
        f.rounds = 0; // a human correction starts a fresh loop budget
        if (later) pend('fix', 'cp3-correct', `${f.id} ${text.replace(/\s+/g, ' ')}`, 'correction from the developer at CP3');
        else this.startStage(p, f, 'fix', this.settings.get(p.id).models.fix, `${f.id} ${text.replace(/\s+/g, ' ')}`, 'correction from the developer at CP3');
      } else throw new FlowError('CP3 takes approve, correct or abandon');
    }
    const status = ['framing', 'cp1', 'freezing'].includes(f.phase) ? 'framing' : ['cp3', 'shipping'].includes(f.phase) ? 'checkpoint' : 'building';
    this.setTicket(p, f.id, { status });
    this.changed(p.id);
    return f;
  }

  /** "I would not have decided that": the decision is marked, the preference learned, and the note queued as a correction. */
  contest(projectId: string, id: string, decisionId: string, note: unknown): Feature {
    const p = this.project(projectId);
    this.claim(p.id, id);
    try { return this.contestHeld(p, id, decisionId, note); } finally { this.release(p.id, id); }
  }

  private contestHeld(p: Project, id: string, decisionId: string, note: unknown): Feature {
    const f = this.mustFeature(p.id, id);
    const d = f.decisions.find((x) => x.id === decisionId);
    if (!d) throw new FlowError('unknown decision', 404);
    const n = typeof note === 'string' ? note.trim().slice(0, 2000) : '';
    d.contested = { at: now(), note: n }; d.confirmed = false;
    this.prefs.add(p.id, { feature: f.id, question: d.question, header: d.header, answer: d.chosen, kind: 'contested', note: n });
    this.features.save(f);
    this.changed(p.id);
    return f;
  }

  // -------------------------------------------------------------------------------------------------------------
  // Autopilot

  /** The builds of this plan (or of this attempt), and whether one ended: a stop at the readiness check built nothing. */
  private static builds(f: Feature): StageRecord[] { return f.stages.slice(f.epoch || 0).filter((x) => x.stage === 'build'); }
  private static buildEnded(x: StageRecord): boolean { return x.status === 'done' && !x.notReady; }
  /**
   * Whether the plan was built: by a build of ours that ended, or outside the autopilot — a build report written since
   * the plan was approved and since our last build stopped. A feature followed with no plan of ours (adopted) is built
   * too when a review stamped its spec or its PR is open: the reports stay on the machine that wrote them.
   */
  private isBuilt(f: Feature): boolean {
    const mine = Flow.builds(f);
    if (mine.some(Flow.buildEnded)) return true;
    const wt = f.worktree as string; const last = mine[mine.length - 1];
    let at = 0;
    try { at = fs.statSync(path.join(wt, 'specs', 'reports', `${f.id}.build.json`)).mtimeMs; } catch { /* none */ }
    if (at && !(f.planAt && at < Date.parse(f.planAt)) && (!last || (!!last.endedAt && at > Date.parse(last.endedAt)))) return true;
    return !f.planAt && !last && (!!f.pr || !!stampOf(path.join(wt, 'specs', `${f.id}.md`)));
  }

  private signals(f: Feature, spec: { id: string; status?: string; kind?: string }): Signals {
    const wt = f.worktree as string;
    Flow.staleReadiness(f, false); // COH-53: a NOT-READY verdict older than the spec says nothing about this spec
    const rep = reportsOf(wt, f.id);
    const sev = (rep.verdict?.severity || {}) as Record<string, number>;
    // the fix run's own report counts only when THAT run wrote it: an older one says nothing about this round
    const fix = [...f.stages.slice(f.epoch || 0)].reverse().find((x) => x.stage === 'fix' && x.status === 'done');
    const fixFresh = !!fix && (() => { try { return fs.statSync(path.join(wt, 'specs', 'reports', `${f.id}.fix.json`)).mtimeMs >= new Date(fix.startedAt).getTime() - 1000; } catch { return false; } })();
    const found = rep.verdict && !rep.verdict.aborted ? parseReviewReport(readText(path.join(wt, 'specs', 'reports', `${f.id}.md`))).findings : [];
    const first = found[0];
    const counted = found.filter((x) => x.severity === 'HIGH' || x.severity === 'MEDIUM');
    return {
      outOfReach: { fix: fixFresh ? outOfReachOf(rep.fix) : [], review: outOfReachOf(rep.verdict) },
      raised: f.raised || [],
      refused: verdictRefusal(rep.verdict, f.id),
      parkable: !Number(rep.verdict?.security) && !counted.some((x) => x.category === 'security')
        && ['HIGH', 'MEDIUM'].every((k) => counted.filter((x) => x.severity === k).length === (Number(sev[k]) || 0)),
      open: first ? `${first.file ? `${first.file} · ` : ''}${first.problem}`.slice(0, 200) : null,
      unbuilt: !this.isBuilt(f), pipeline: pipelineOf(wt, spec, !Flow.builds(f).some(Flow.buildEnded) && this.isBuilt(f)), readiness: typeof rep.readiness?.verdict === 'string' ? rep.readiness.verdict : null,
      verdict: rep.verdict ? { verdict: typeof rep.verdict.verdict === 'string' ? rep.verdict.verdict : null, blocking: typeof rep.verdict.blocking === 'number' ? rep.verdict.blocking : null,
        high: Number(sev.HIGH) || 0, medium: Number(sev.MEDIUM) || 0, aborted: typeof rep.verdict.aborted === 'string' ? rep.verdict.aborted : null } : null,
      // COH-52: a PASS that never ran the e2e the profile declares is INCOMPLETE — verify again, never CP3 on it
      verify: verifySignal(this.profileOf(this.project(f.projectId).root), rep.verify),
      notChecked: [...notChecked(rep.verify, readText(path.join(wt, 'specs', `${f.id}.md`))),
        ...(rep.verify && !verifyCovers(wt, f.id, f.stages.slice(f.epoch || 0)) ? ['the code as it is now (it changed after the verification)'] : []),
        ...(rep.verdict && !rep.verdict.aborted && (f.reviewed || stampOf(path.join(wt, 'specs', `${f.id}.md`))) && !this.certified(f) ? ['the code as it is now was not reviewed (it changed after the review)'] : [])],
      buildDead: Array.isArray(rep.build?.dead) && rep.build.dead.length > 0,
      // COH-49: only a reservation of substance stops the line; the engine checks the migration's way back itself
      reservations: substantiveReservations(rep.readiness, rollbackCheckFile(path.join(wt, 'specs', `${f.id}.md`))),
    };
  }

  async advance(p: Project, f: Feature): Promise<void> {
    if (f.phase !== 'autopilot' || this.busy.has(f.id) || f.integrity) return;
    if (this.leases.acquire(p.id, f.id, this.by)) return; // another process drives it
    this.features.get(p.id, f.id); // its latest state (in place)
    if (f.phase !== 'autopilot') { this.release(p.id, f.id); return; }
    if (f.currentRunId) { const r = this.runs.get(f.currentRunId); if (r && r.status === 'running') { this.release(p.id, f.id); return; } }
    this.busy.add(f.id);
    try {
      const s = this.settings.get(p.id);
      const spec = this.specOf(f);
      if (!spec) { this.features.phase(f, 'cp2', { kind: 'cp2', reason: `no specs/${f.id}.md in the worktree`, openedAt: now() }); return; }
      if (!s.autopilot) { this.features.phase(f, 'cp2', { kind: 'cp2', reason: 'the autopilot is off for this project — continue to run the next stage', openedAt: now() }); return; }
      if (this.obeyed(p, f)) return;
      // the next stage is another process's to start (said on the record: recover() must not read a dead driver here)
      if (this.yieldStage && this.yieldStage(p.id, f.id)) { f.yielded = { at: now() }; this.features.save(f); return; }
      if (f.yielded) { f.yielded = null; this.features.save(f); }
      // COH-48: a sibling merged while a run was in flight, or CP3 was approved on a branch behind the default one:
      // take the default branch first (conflicts start a fix stage)
      if (f.baseStale || (f.shipOnClean && containsDefault(f.worktree as string, this.defaultBranch(p)) === false)) {
        const r = this.syncBase(p, f, f.baseStale ? `${f.baseStale.after} merged` : 'before ship');
        if (r.status === 'conflict') return;
      }
      // COH-53: never a step past a conflict — a merge left in progress is committed once no marker is left; markers
      // or unmerged files left are a fix stage "resolve conflicts", then a CP2 that lists them (never CP3)
      if (!this.settled(p, f)) return;
      if (f.recheck && !(await this.recheck(p, f))) return;
      this.verifyOfNow(f);
      const mem: Memory = { ...f, stages: f.stages.slice(f.epoch || 0), answered: this.answered(f) };
      // COH-53: a ticket that waited for its dependency starts its build on today's default branch (fast-forward when it
      // has nothing of its own; a conflict is a CP2 that lists the files, never a NOT-READY of the lead)
      if (!this.isBuilt(f)
        && containsDefault(f.worktree as string, this.defaultBranch(p)) === false) {
        const r = this.syncBase(p, f, 'before the build', 'cp2');
        if (r.status === 'conflict') return;
        if (r.status === 'merged') Flow.staleReadiness(f, true); // a "dependency missing" verdict was about the old base
      }
      // the merge, its commit's hooks, the project's checks: minutes, in which a pause or a cancel may have been filed
      if (this.obeyed(p, f)) return;
      // a spec still marked shipped here is one a fix run (or a merge) wrote back: read as done, it hid what is still due
      if (Flow.specStatus(f, 'in-review', ['shipped'])) spec.status = 'in-review';
      const sig = this.signals(f, spec);
      const policy = policyOf(this.profileOf(p.root));
      const step = nextStep(f.id, sig, mem, s, policy);
      if (step.kind === 'checkpoint' && step.cp === 'cp3' && f.prFix?.active && f.pr?.state === 'OPEN') {
        // the fix round for the PR's red checks is reviewed (SHIP) and verified. The person approved shipping this
        // feature; what they must not lose is seeing a materially different change go out — so it is pushed to the
        // same PR on that approval only while it stayed the small repair of what failed (prchecks.ts secondLook)
        const gap = this.uncovered(f);
        const look = gap || this.prFixLook(p, f, s, /still open, left to you/.test(step.reason));
        if (!look && this.repush(p, f, `the fix for the red checks (round ${f.prFix.rounds})`)) return;
        f.shipOnClean = null;
        this.features.phase(f, 'cp3', { kind: 'cp3', reason: `the fix for the red checks of PR #${f.pr.number} is ${gap ? '' : 'reviewed and verified, but it is '}not pushed on your first approval: ${look || 'it could not be pushed'} — approve pushes it to the same PR`, openedAt: now() });
        this.setTicket(p, f.id, { status: 'checkpoint' });
        return;
      }
      if (step.kind === 'checkpoint' && step.cp === 'cp3' && f.shipOnClean && containsDefault(f.worktree as string, this.defaultBranch(p), false) !== false && !this.uncovered(f, !Flow.hasRuntime(this.profileOf(p.root)))) {
        // approved at CP3 before the default branch was merged in, verified again since: ship on that approval — unless
        // what that approval covers is not the code as it is now (CP3 again, which says it)
        if (this.repush(p, f, 'approved at CP3 — pushed after merging the default branch and verifying again')) return;
        f.shipOnClean = null;
        this.startStage(p, f, 'ship', s.models.ship, f.id, 'approved at CP3 — shipped after merging the default branch and verifying again');
        this.features.phase(f, 'shipping');
        this.setTicket(p, f.id, { status: 'checkpoint' });
        return;
      }
      if (step.kind === 'checkpoint') {
        f.shipOnClean = null;
        if (step.outOfReach) f.outOfReachNamed = step.outOfReach;
        this.features.phase(f, step.cp, { kind: step.cp, reason: step.reason, openedAt: now(), ...(step.cause ? { cause: step.cause } : {}) });
        this.setTicket(p, f.id, { status: step.cp === 'cp3' ? 'checkpoint' : 'building' });
        return;
      }
      // the first fix of a PR fix round, started again (it stopped, it died): its brief is still the CI's report
      if (step.stage === 'fix' && f.prFix?.active && !mem.stages.some((x) => x.stage === 'review' && x.status === 'done' && x.startedAt >= (f.prFix?.at || '')))
        step.args = `${f.id} ${fixBrief(f.id, f.prFix.pr, f.prFix.jobs, '')} (${step.args.split(' ').slice(1).join(' ') || 'started again'})`;
      if (step.stage === 'build' && sig.unbuilt) { Flow.staleReview(f); Flow.staleVerify(f); } // what they said was of another plan, or of nothing
      if (step.stage === 'fix') {
        f.rounds += 1;
        // audit lastblocking-self-compare: what this round starts from, kept for the review AFTER it to be compared
        // with. Written when the review ended, it was the very count nextStep then read from verdict.json: every
        // round "made no progress" (a model up), and the third review that still wanted a fix was "not converging"
        const load = fixLoad(sig.verdict, policy);
        if (load !== null) f.lastBlocking = load;
      }
      const run = this.startStage(p, f, step.stage, step.model, step.args, step.note);
      const rec = f.stages.find((x) => x.runId === run.id);
      if (rec && step.model !== s.models[step.stage]) { rec.escalated = true; this.features.save(f); }
    } finally {
      this.busy.delete(f.id);
      this.release(p.id, f.id);
      this.changed(p.id);
    }
  }

  /** What the person had seen of this attempt at their last `continue` (an index in its stages). */
  private answered(f: Feature): number { return Math.max(0, (f.answered || 0) - (f.epoch || 0)); }

  /**
   * A verification speaks for the code it ran on. After a fix, or a change made by hand, the one on file is set aside
   * before anything reads it: verify is due again, whichever answer brought the feature here. A failed one stays: its
   * route is a fix, or verify again after one. Code that changes once more right after a verify started for that reason
   * is not verified in a loop — CP3 says it (signals: notChecked).
   */
  private verifyOfNow(f: Feature): void {
    const wt = f.worktree as string; const mine = f.stages.slice(f.epoch || 0);
    const v = reportsOf(wt, f.id).verify;
    if (!v || v.verdict === 'FAIL' || verifyCovers(wt, f.id, mine)) return;
    const row = verifiesInARow(mine, this.answered(f));
    if (row.moved) return;
    if (mine.filter((x) => x.status === 'done').at(-1)?.stage === 'verify') { // no stage changed it: by hand
      f.stages.push({ stage: 'sync', runId: `moved-${Date.now()}`, model: '', status: 'done', costUsd: 0, startedAt: now(), endedAt: now(), note: CODE_MOVED });
    }
    Flow.staleVerify(f);
    this.features.save(f);
  }

  /** Paused (or cancelled between two stages): the feature rests at CP2 instead of starting the next one. */
  private obeyed(p: Project, f: Feature): boolean {
    const c = this.controlRequest(p.id, f.id);
    if (!c) return false;
    this.clearControl(p.id, f.id);
    this.features.phase(f, 'cp2', { kind: 'cp2', reason: Flow.controlReason(c), openedAt: now(), cause: Flow.controlCause(c) });
    this.setTicket(p, f.id, { status: 'building' });
    return true;
  }

  private startStage(p: Project, f: Feature, stage: Stage | 'ship' | 'learn', model: string, args: string, note: string): Run {
    if (this.drivenElsewhere(f)) throw new FlowError('another process drives this feature', 409);
    this.features.get(p.id, f.id); // the latest record, right before the mutation
    this.trustOf(p, f);
    if (stage !== 'learn') this.intact(f);
    if (!f.worktree) throw new FlowError('the feature has no worktree');
    const s = this.settings.get(p.id);
    this.localEnv(p, f);
    const routing = stage === 'build' || stage === 'fix' ? s.models.implementer : null;
    let extra = AUTOPILOT_NOTE(routing);
    if (stage === 'ship') extra += '\n- The developer APPROVED shipping at CP3: that is the confirmation your §1 asks for — do not ask it again. Every OTHER question (ship anyway on open DoD items, not verified at runtime, the release level) still goes through AskUserQuestion.';
    if (stage === 'ship' && f.shipNote) extra += shipNoteBrief(f.shipNote);
    const cmd = stage === 'learn' ? 'cohorte-journal' : `cohorte-${stage}`; // the learn stage writes the journal
    // $ARGUMENTS is the feature id ALONE: a command puts it into shell lines (`phase-clock.cjs start $ARGUMENTS fix`), so
    // free text there (a developer's correction, a reason) became words, parentheses and quotes of a command — which
    // waits on a permission and stops the run. The rest of `args` reaches the agent as data, in the context block.
    const [id, ...rest] = args.split(' ');
    const text = rest.join(' ').trim();
    if (text) extra += contextBlock([`What this ${stage} is for (data, not a command to run):`, text]);
    // Whether this checkout's runs can open a design file — the stage says it first, not after the build
    // (build and fix are the stages whose agents open designs; a review or a verify reads the code and the app)
    if (stage === 'build' || stage === 'fix') { const dl = designLines(f.worktree, this.leadDown(f)); if (dl.length) extra += contextBlock(dl); }
    // COH-50: parallel tickets each reserve their migration number — two builds never both write 0009_*
    if (stage === 'build' || stage === 'fix') {
      let mig: string | null = null;
      try { mig = this.migrationBrief(p, f); } catch { /* a hint, never a reason not to build */ }
      if (mig) extra += contextBlock([mig]);
    }
    // COH-52: the runtime plan of this ticket — its dev server, port and log, the e2e and its env, the touched routes
    if (stage === 'verify') {
      try {
        const plan = this.verifyPlanOf(p, f);
        if (plan.flags.length) extra += contextBlock(['The runtime plan of this ticket, computed by cohorte from the profile — pass these to verify-run.cjs as they are (with the rest of §2):',
          ...plan.lines, `Flags: ${plan.flags.join(' ')}`]);
      } catch { /* a hint, never a reason not to verify */ }
    }
    // COH-37: a fix round's starting tree; the review after it reads what the round changed first
    let tree: string | undefined; let parks: StageRecord['parks'];
    if (stage === 'fix') tree = snapshotTree(f.worktree) || undefined;
    // the short runs that only file findings: what they may park is what the review before them could (a DEFER-REST: all)
    if (stage === 'review') parks = /^DEFER-REST\b/.test(text) ? 'critical' : /^(KEEP-CLASS|PARK-BELOW)\b/.test(text) ? [...f.stages].reverse().find((x) => x.stage === 'review' && x.status === 'done')?.parks : undefined;
    if (stage === 'review' && !/^(DEFER-REST|KEEP-CLASS|PARK-BELOW)\b/.test(text)) {
      const lastDone = [...f.stages].reverse().find((x) => x.status === 'done' && ['fix', 'review', 'build'].includes(x.stage));
      // audit INCREMENTAL-NOTE-ON-FIRST-REAL-REVIEW: incremental only over a review that did review. After a review
      // that aborted (preflight red) and its fix, this one is the FIRST: told to read the fix's diff first and to send
      // MEDIUM findings to ## Deferred, it never reviewed the feature
      const first = reviewed(f.stages.slice(f.epoch || 0)).length === 0;
      const round = !first && lastDone?.stage === 'fix' && lastDone.tree ? writeRound(f.worktree, f.id, lastDone.tree) : null;
      if (round) { parks = policyOf(this.profileOf(p.root)).blockAfterFirstRound; extra += contextBlock([incrementalNote(f.id, round, parks)]); }
      // what earlier reviews classed in code that has not changed since: it keeps its class (classed.ts)
      const known = f.classed?.length ? stillClassed(f.classed, f.classedTree ? changedSince(f.worktree, f.classedTree)?.files || null : null) : [];
      f.classed = known;
      if (known.length) {
        const file = path.join(f.worktree, 'specs', 'reports', `${f.id}.classed.md`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, classedText(known));
        extra += contextBlock(classedLines(f.id));
      }
      // what the fix run before this review could not do, and no stage can: said to the review, so it never comes back
      // as a finding with a "fix" (which the next fix round could not apply either)
      const oor = lastDone?.stage === 'fix' ? newItems(outOfReachOf(reportsOf(f.worktree, f.id).fix), f.outOfReachOpen || []) : [];
      if (oor.length) extra += contextBlock(['Items the fix run before this review could not do, and that no stage can (specs/reports/' + f.id + '.fix.json):',
        ...oor.map((x) => `- ${x.item}${x.why ? ` — ${x.why}` : ''}${x.needs ? ` — needs: ${x.needs}` : ''}`),
        'They are the developer\'s: carry each one still open into verdict.json\'s `out_of_reach` and the report\'s Notes — never a finding, never a severity count, never a "fix".']);
    }
    if ((stage === 'review' || stage === 'fix') && f.outOfReachOpen?.length) extra += contextBlock(leftOpenLines(f.outOfReachOpen, `specs/reports/${f.id}.${stage === 'fix' ? 'fix' : 'verdict'}.json`));
    // COH-47: what a stopped run of this feature asked — with the person's answer when one was given — reaches this stage
    // (a fix that only resolves a conflict with the default branch asked nothing and needs none of it: it stays for the next)
    const kept = stage !== 'learn' && !(stage === 'fix' && /^resolve conflicts/.test(note)) ? (f.questions || []).filter((k) => k.stage !== 'lead') : [];
    if (kept.length) {
      const lines = ['Questions an earlier run of this feature asked before it was stopped. The developer\'s answers given since apply now — do not ask them again:'];
      for (const k of kept) for (const q of k.questions) {
        const a = k.answers?.[q.question];
        lines.push(`- (${k.stage}) ${q.question} → ${a ? `answer: ${a}` : `not answered${k.note ? ` (the developer's note since, which may answer it: "${k.note}")` : ''} — ask it again (AskUserQuestion) if it still matters`}`);
      }
      extra += contextBlock(lines);
      f.questions = [];
    }
    const prompt = expandCommand(this.globalDir, cmd, id) + extra;
    // CP3 approved IS the developer's yes to commit and push this branch: the ship run may, without asking again.
    // The project's gate still runs on each call (ship-check before the push, never the default branch, no force).
    const allowedTools = stage === 'ship' ? shipAllowed(f.branch, this.profileOf(p.root).vcs?.default_branch || 'main', powershellRules(f.worktree, path.join(this.globalDir, 'cohorte')).allow.length > 0) : WEB_STAGES.includes(stage) ? this.webOf(p) : undefined;
    const run = this.runs.start({ ...mcp(f.worktree), projectId: p.id, cwd: f.worktree, command: `/${cmd} ${args.split(' ')[0]}`, prompt, model, permissionMode: 'acceptEdits',
      allowedTools, addDirs: Flow.mainDir(p, f), meta: { role: 'stage', featureId: f.id, ticketId: f.ticketId, stage, title: f.title } });
    f.stages.push({ stage, runId: run.id, model, status: 'running', costUsd: null, startedAt: run.startedAt, endedAt: null, note: note || undefined, ...(tree ? { tree } : {}), ...(parks ? { parks } : {}) });
    f.currentRunId = run.id;
    this.own(f);
    this.features.save(f);
    return run;
  }

  private async onStageEnd(r: Run, f: Feature): Promise<void> {
    const p = this.project(r.projectId);
    const rec = f.stages.find((x) => x.runId === r.id);
    if (rec) {
      rec.status = r.status; rec.costUsd = r.result?.costUsd ?? null; rec.endedAt = r.endedAt; if (r.status !== 'done' && r.result?.text) rec.note = r.result.text.slice(0, 200);
      // COH-39: a run that failed on its environment rests at CP2 with the cause, never retried on a bigger model
      if (r.status === 'failed') { const env = environmentalCause(Flow.failureText(r)); if (env) rec.envCause = env; }
    }
    if (f.currentRunId === r.id) f.currentRunId = null;
    if (f.waiting?.runId === r.id) f.waiting = null;
    const stage = r.meta.stage || '';
    if (r.status === 'done') f.failures[stage] = 0; else f.failures[stage] = (f.failures[stage] || 0) + 1;
    if (stage === 'build' && r.status === 'done' && rec && f.worktree) {
      // COH-53: a build that only wrote a NOT-READY readiness verdict built nothing — not a done build
      const rep = reportsOf(f.worktree, f.id);
      const file = path.join(f.worktree, 'specs', 'reports', `${f.id}.build.json`);
      const builtNow = (() => { try { return fs.statSync(file).mtimeMs >= new Date(rec.startedAt).getTime() - 1000; } catch { return false; } })();
      if (rep.readiness?.verdict === 'NOT-READY' && !builtNow) rec.notReady = true;
    }
    if (stage === 'verify' && r.status === 'done' && f.worktree) {
      // COH-52: the runtime DoD items verify.json proves are ticked by the engine — the main flow (e2e) and mobile-first
      // (the e2e passed and every touched route rendered at 360 px) — so CP3 no longer asks "ship anyway?" for them
      try {
        const file = path.join(f.worktree, 'specs', `${f.id}.md`);
        const t = tickRuntimeDoD(fs.readFileSync(file, 'utf8'), reportsOf(f.worktree, f.id).verify);
        if (t.ticked.length) { fs.writeFileSync(file, t.text); if (rec) rec.note = `ticked: ${t.ticked.map((x) => x.slice(0, 40)).join(' · ')}`.slice(0, 200); }
        const gaps = notChecked(reportsOf(f.worktree, f.id).verify, t.text);
        if (rec && gaps.length) rec.note = `not checked: ${gaps.join('; ')}${rec.note ? ` — ${rec.note}` : ''}`.slice(0, 300);
      } catch { /* the spec is the lead's: an unreadable one is left alone */ }
    }
    if (stage === 'fix' && r.status === 'done' && rec && f.worktree && f.reviewed && this.asReviewed(f)) {
      rec.unchanged = true;
      rec.note = `${rec.note ? `${rec.note} — ` : ''}no code changed: the last review stands`;
    }
    if (stage === 'review' && r.status === 'done' && f.worktree) {
      const v = reportsOf(f.worktree, f.id).verdict;
      if (rec) rec.verdict = v && typeof v.verdict === 'string' ? v.verdict : null;
      if (rec && v && typeof v.aborted === 'string' && v.aborted) rec.aborted = v.aborted; // it reviewed nothing: not a round (audit INCREMENTAL-NOTE-ON-FIRST-REAL-REVIEW)
      const base = v && !rec?.aborted ? mergeBase(f.worktree, this.defaultBranch(p)) : null;
      const d = base ? featureDiff(f.worktree, base) : null;
      f.reviewed = d ? { base: d.base, digest: d.digest } : null; // what this verdict is about (carry.ts)
      f.reviewedSpec = specDigest(path.join(f.worktree, 'specs', `${f.id}.md`));
      f.raised = [];
      if (v && !rec?.aborted) {
        const c = classify(f.classed || [], parseReviewReport(readText(path.join(f.worktree, 'specs', 'reports', `${f.id}.md`))), f.worktree);
        f.classed = c.classed; f.raised = c.raised; f.classedTree = snapshotTree(f.worktree);
      }
    }
    this.features.save(f);
    if (stage === 'ship') return this.onShipEnd(p, f, r);
    if (stage === 'learn') {
      try { Flow.fileJournal(p.root, f); } catch (e) { f.warning = `the journal was not filed: ${String((e as Error).message || e)}`; this.features.save(f); }
      return;
    }
    if (r.meta.stage === 'reconcile') return;
    if (f.phase === 'autopilot') await this.advance(p, f);
  }

  /** The worktree is what the last review read: the same feature diff, and a spec that asks the same thing. */
  private asReviewed(f: Feature): boolean {
    if (!f.worktree || !f.reviewed) return false;
    if (f.reviewedSpec && specDigest(path.join(f.worktree, 'specs', `${f.id}.md`)) !== f.reviewedSpec) return false;
    return featureDiff(f.worktree, f.reviewed.base)?.digest === f.reviewed.digest;
  }

  private async onShipEnd(p: Project, f: Feature, r: Run): Promise<void> {
    const spec = this.specOf(f);
    if (!spec || !['shipped', 'merged'].includes(String(spec.status))) {
      this.features.phase(f, 'cp3', { kind: 'cp3', reason: `the ship run ended without opening the PR${r.result?.text ? `: ${r.result.text.slice(0, 300)}` : ''}`, openedAt: now() });
      return;
    }
    const gh = !!f.branch && (await gitinfo.ghAvailable());
    // audit ship-gh-failure-read-as-no-pr: a `gh pr list` that failed or timed out says nothing about the PR — asked
    // again, and if gh still cannot say, the feature rests at `pr` with the reason: the poll (or `cohorte autopilot`)
    // reads the PR later. Read as "no PR", one blip failed a ship that had opened it and asked for CP3 again
    let read = gh && f.branch ? await gitinfo.pullRead(p.root, f.branch) : null;
    for (const ms of Flow.ghRetryMs) {
      if (!read || read.ok) break;
      await new Promise((res) => setTimeout(res, ms));
      read = await gitinfo.pullRead(p.root, f.branch as string);
    }
    const pull = read && read.ok ? read.pull : null;
    const rec = f.stages.find((x) => x.runId === r.id);
    if (read && read.ok && !pull) {
      // COH-44: "done" is the agent's word; the PR is the fact. A `gh pr create` that was refused (a permission
      // denied, a multi-line --body) leaves no PR: the stage failed, the feature rests at CP3, the tracker stays put
      this.noPull(f, rec);
      return;
    }
    f.pr = pull ? { number: pull.number, url: pull.url, state: pull.state, checks: pull.checks } : null;
    if (read && !read.ok) {
      if (rec) rec.note = `${Flow.PR_UNREAD} (${read.error})`;
      f.warning = `the spec is shipped, but ${Flow.PR_UNREAD}: ${read.error} — cohorte autopilot ${f.id} reads it again`;
    }
    this.features.phase(f, 'pr');
    this.setTicket(p, f.id, { status: 'pr', pr: pull ? `#${pull.number}` : null });
    if (pull && pull.state === 'MERGED') await this.onMerged(p, f);
  }

  /** The note of a sync whose push to the open PR failed: the branch is ahead of its PR until a push goes through. */
  static readonly NOT_PUSHED = 'not pushed — ';
  /** The last sync of the feature (a merge of the default branch, a renumbering, a push) left its PR behind the branch. */
  static unpushed(f: Pick<Feature, 'stages'>): boolean {
    const last = [...f.stages].reverse().find((x) => x.stage === 'sync');
    return !!last && (last.note || '').startsWith(Flow.NOT_PUSHED);
  }
  /** How long onShipEnd waits before it asks gh about the PR again, each time gh could not say. */
  static ghRetryMs = [1500, 4000];
  /** The note of a ship stage whose PR gh could not read: the next read that works settles it (PR, or none: CP3). */
  static readonly PR_UNREAD = 'the PR could not be read';
  private noPull(f: Feature, rec: Feature['stages'][number] | undefined): void {
    if (rec) { rec.status = 'failed'; rec.note = `no PR exists for ${f.branch}`; }
    this.features.phase(f, 'cp3', { kind: 'cp3', reason: `the ship run ended but no PR exists for ${f.branch} (gh pr view ${f.branch} finds none) — approve to ship again`, openedAt: now() });
  }

  // -------------------------------------------------------------------------------------------------------------
  // PR → merged → learn → done

  /** `defer`: from a terminal that detaches — recorded and left `pending` for the background drive (resume). */
  merge(projectId: string, id: string, { defer = false } = {}): Job | null {
    const p = this.project(projectId);
    this.claim(p.id, id);
    try { return this.mergeHeld(p, id, defer); } finally { this.release(p.id, id); }
  }

  private mergeHeld(p: Project, id: string, defer: boolean): Job | null {
    const f = this.mustFeature(p.id, id);
    // a red is only what the last look saw (a repair pushed since, a job run again): the forge is asked before it refuses.
    // So is a push the forge had not taken yet: a merge would merge the commit before it
    let unread: string | null = null;
    if (f.pr && f.branch && Flow.atPR(f) && !f.integrity && (f.pr.checks === 'failure' || f.pr.red || f.checkpoint?.cause === 'pr-checks' || f.pr.pushed)) {
      const read = gitinfo.pullReadSync(p.root, f.branch);
      if (!read.ok) unread = read.error;
      else if (!read.pull) unread = `gh finds no PR for ${f.branch}`;
      else {
        const { late } = this.notePull(f, read.pull);
        if (f.phase === 'cp2' && f.pr.checks === 'success') this.greenAgain(p, f);
        this.features.save(f);
        this.changed(p.id);
        if (read.pull.state === 'MERGED') throw new FlowError(`PR #${f.pr.number} is merged already — \`cohorte autopilot ${id}\` closes the ticket`, 409);
        if (late) throw new FlowError(`the forge does not show the last push to PR #${f.pr.number} yet: a merge now would merge the commit before it — try again in a moment`, 409);
      }
    }
    if (unread && (f.pr?.checks === 'failure' || f.pr?.red)) throw new FlowError(`the PR checks are red in the last state cohorte read of PR #${f.pr.number}, an old one: the forge could not be read now (${unread}) — merge again once it answers`, 409);
    // the PR's red checks are being dealt with: say where, never "there is no open PR"
    if (f.pr && f.checkpoint?.cause === 'pr-checks') throw new FlowError(`the PR checks are red — answer the checkpoint first: \`cohorte checkpoint ${id} continue\` starts the fix round that is pushed to the same PR (or \`cohorte autopilot ${id}\` at a terminal)`, 409);
    if (f.pr && f.prFix?.active && f.phase !== 'pr') throw new FlowError(`the PR checks are red — their fix is under way (${f.phase}): follow it with \`cohorte autopilot ${id}\`, merge once it is pushed and green`, 409);
    if (f.phase !== 'pr' || !f.pr) throw new FlowError('there is no open PR for this feature', 409);
    if (f.pr.checks === 'failure') throw new FlowError(`the PR checks are red — \`cohorte autopilot ${id}\` reads what failed and opens the fix (a checkpoint, or the fix round at once); a job that was only cancelled or timed out is run again on the forge`, 409);
    // it was red: only a green says the repair, or the job run again, worked. Never red, a pending one goes on as ever
    if (f.pr.red) throw new FlowError(f.pr.checks === 'pending' ? `the checks of PR #${f.pr.number} were red and are running again: merge once they are green`
      : `the checks of PR #${f.pr.number} were red and no check has run on its last commit: run them on the forge and merge once they are green — or merge it there`, 409);
    this.noteHuman(p, f, 'merge');
    f.integrity = null;
    if (defer) { f.pending = { stage: 'merge', at: now(), by: this.by }; this.features.phase(f, 'merging'); this.changed(p.id); return null; }
    return this.mergeStart(p, f);
  }

  private mergeStart(p: Project, f: Feature): Job | null {
    if (!f.pr) throw new FlowError('there is no open PR for this feature', 409);
    // COH-62: a sibling merged since this PR opened (or while it shipped): the default branch first. A conflict starts the
    // fix stage that resolves it; a clean merge is pushed, and the PR waits for its checks on that tree before it merges
    if (f.worktree && fs.existsSync(f.worktree) && (f.baseStale || containsDefault(f.worktree, this.defaultBranch(p)) === false)) {
      const r = this.syncBase(p, f, f.baseStale ? `${f.baseStale.after} merged` : 'before the merge');
      if (r.status === 'conflict') { this.changed(p.id); return null; }
      if (r.status === 'merged') {
        f.warning = `${this.defaultBranch(p)} was merged into the PR first${r.pushed ? '' : ' (not pushed)'}: merge it once its checks are green`;
        this.features.phase(f, 'pr');
        this.changed(p.id);
        return null;
      }
    }
    // audit sync-push-failure-not-retried: the default branch was merged into this branch (its migrations renumbered)
    // but the push to the PR failed — `gh pr merge` would merge the PR's head, which has none of it. Pushed again
    // first: the PR then waits for its checks on that tree; a push that fails again merges nothing
    if (Flow.unpushed(f) && f.worktree && f.branch && fs.existsSync(f.worktree)) {
      const r = pushBranch(f.worktree, f.branch);
      const at = now();
      f.stages.push({ stage: 'sync', runId: `push-${Date.now()}`, model: '', status: r.ok ? 'done' : 'failed', costUsd: 0, startedAt: at, endedAt: at,
        note: (r.ok ? `pushed to PR #${f.pr.number} what the last sync could not push` : `${Flow.NOT_PUSHED}the push failed again: ${r.detail}`).slice(0, 200) });
      if (r.ok) {
        this.pushedPR(f);
        f.warning = `${this.defaultBranch(p)} was merged into the PR first: merge it once its checks are green`;
        this.features.phase(f, 'pr');
      } else {
        this.features.phase(f, 'pr', null, `not merged: PR #${f.pr.number} does not have what cohorte merged into this branch, and the push failed again (${r.detail}) — push ${f.branch} from ${f.worktree}, then merge`);
      }
      this.changed(p.id);
      return null;
    }
    const method = this.settings.get(p.id).mergeMethod;
    const job = this.jobs.start({ projectId: p.id, kind: 'merge', tag: f.id, label: `merge · PR #${f.pr.number}`, cwd: p.root, file: process.env.COHORTE_GH_BIN || 'gh',
      args: ['pr', 'merge', String(f.pr.number), `--${method}`] });
    this.own(f);
    this.features.phase(f, 'merging');
    this.changed(p.id);
    return job;
  }

  onMergeJob(job: Job): void {
    if (job.kind !== 'merge' || !job.tag || job.status === 'running' || job.status === 'starting') return;
    const f = this.features.get(job.projectId, job.tag);
    if (!f || f.phase !== 'merging') return;
    let p: Project;
    try { p = this.project(job.projectId); } catch { return; }
    if (job.status !== 'done') {
      const said = job.lines.slice(-8).join('\n');
      this.features.phase(f, 'pr', null, `the merge failed:\n${said}`);
      // COH-62: refused for a conflict with the default branch: take it in now (a fix stage resolves the conflict)
      if (/not mergeable|merge conflict|cannot be cleanly created/i.test(said) && f.worktree && fs.existsSync(f.worktree)) {
        try { this.syncBase(p, f, 'the merge was refused for a conflict'); } catch (e) { f.warning = `the default branch could not be merged in: ${String((e as Error).message || e)}`; this.features.save(f); }
      }
      this.release(p.id, f.id); this.changed(p.id); return;
    }
    void this.track(this.onMerged(p, f), f);
  }

  async pollPRs(): Promise<void> {
    if (!(await gitinfo.ghAvailable())) return;
    for (const p of registry.load(this.globalDir)) {
      for (const f of this.features.list(p.id)) await this.pollPR(p, f);
    }
  }

  /** One feature's PR, now (the CLI's `autopilot` on a feature at `pr`): merged ⇒ learn → done, as the poll does. */
  async checkPR(projectId: string, id: string): Promise<Feature> {
    const p = this.project(projectId);
    const f = this.mustFeature(p.id, id);
    if (await gitinfo.ghAvailable()) await this.track(this.pollPR(p, f));
    return f;
  }

  /** At its PR — or at the CP2 its red checks opened, which closes by itself when they are green again (or it merged). */
  static atPR(f: Pick<Feature, 'phase' | 'checkpoint'>): boolean { return f.phase === 'pr' || (f.phase === 'cp2' && f.checkpoint?.cause === 'pr-checks'); }

  private async pollPR(p: Project, f: Feature): Promise<void> {
    if (!Flow.atPR(f) || !f.branch) return;
    if (this.leases.acquire(p.id, f.id, this.by)) return; // another process drives it
    try { await this.pollPRHeld(p, f); } finally { this.release(p.id, f.id); }
  }

  /** cohorte pushed to the open PR: what its checks said is of the commit before. */
  private pushedPR(f: Feature): void {
    const head = f.worktree ? headSha(f.worktree) : null;
    if (f.pr) f.pr = { ...f.pr, checks: 'pending', pushed: head ? { head, at: now() } : null, ...(f.pr.checks === 'failure' ? { red: true } : {}) };
  }
  /**
   * What the forge says of the PR, on the record — every read goes through here. Seconds after a push it still answers
   * with the commit before it (`late`), then with the new one and no check on it yet: a red or a green read then is not
   * the pushed commit's, and stayed on the record as if it were. Both are `pending`, for as long as a forge may take
   * (PUSH_SEEN_MS): past it — the branch was put back to an older commit, no check runs on it — it is taken at its word,
   * as it is for a commit pushed from elsewhere after ours. A red stays on the record (`red`) until a green is read.
   */
  static readonly PUSH_SEEN_MS = 10 * 60_000;
  private notePull(f: Feature, pull: PullInfo): { seen: PullInfo; late: boolean } {
    const mine = f.pr?.number === pull.number ? f.pr : null;
    const last = pull.state === 'OPEN' && mine?.pushed ? mine.pushed : null;
    const pushed = last && Date.now() - Date.parse(last.at) < Flow.PUSH_SEEN_MS ? last.head : null;
    const wasRed = !!mine && (!!mine.red || mine.checks === 'failure');
    const late = !!pushed && !!pull.head && !!f.worktree && isBehind(f.worktree, pull.head, pushed);
    // no check yet on a PR whose checks a fix round just repaired: they are being registered
    const none = !!pushed && pull.head === pushed && pull.checks === null && f.prFix?.pr === pull.number;
    const seen: PullInfo = late || none ? { ...pull, checks: 'pending' } : pull;
    f.pr = { number: pull.number, url: pull.url, state: pull.state, checks: seen.checks, ...(late || none ? { pushed: last } : {}),
      ...(seen.checks === 'failure' || (wasRed && seen.checks !== 'success') ? { red: true } : {}) };
    return { seen, late };
  }
  /** The CP2 of red checks no longer stands (green again, or merged): the feature is back at its PR. */
  private greenAgain(p: Project, f: Feature): void {
    f.warning = f.pr?.state === 'MERGED' ? null : `the checks of PR #${f.pr?.number} are green again: the checkpoint about them is closed`;
    this.features.phase(f, 'pr');
    this.setTicket(p, f.id, { status: 'pr' });
  }
  /**
   * A process that only watches the PR (the epic's orchestrator) read it: kept on the record, so what the merge, the
   * board and the inbox say is no older than its last look. Returns it as recorded; null when it is not at its PR.
   */
  seenPull(projectId: string, id: string, pull: PullInfo): PullInfo | null {
    if (this.leases.acquire(projectId, id, this.by)) return null; // a process drives it: it reads the PR itself
    try {
      const f = this.features.get(projectId, id);
      if (!f || f.phase !== 'pr' || f.integrity || !f.pr) return null;
      const before = JSON.stringify(f.pr);
      const { seen } = this.notePull(f, pull);
      if (JSON.stringify(f.pr) !== before) { this.features.save(f); this.changed(projectId); }
      return seen;
    } finally { this.release(projectId, id); }
  }

  private async pollPRHeld(p: Project, f: Feature): Promise<void> {
    this.features.get(p.id, f.id);
    if (!Flow.atPR(f) || !f.branch || f.integrity) return;
    const read = await gitinfo.pullRead(p.root, f.branch);
    if (!read.ok) return;
    if (f.phase === 'cp2') {
      // the CP2 of red checks: a job run again on the forge (a flaky one) or a push by hand made them green, or the PR
      // merged — the question no longer stands, the feature is back at its PR. Still red or running: it stays yours
      this.features.get(p.id, f.id); // as it is now: gh took a moment, and the person may have answered meanwhile
      const pull = read.pull;
      if (!pull || !Flow.atPR(f) || f.phase !== 'cp2') return;
      this.notePull(f, pull);
      if (pull.state !== 'MERGED' && f.pr?.checks !== 'success') { this.features.save(f); return; }
      this.greenAgain(p, f);
      if (pull.state === 'MERGED') await this.onMerged(p, f);
      this.changed(p.id);
      return;
    }
    // audit ship-gh-failure-read-as-no-pr: the ship ended while gh could not say — it says now: the PR, or none (COH-44)
    const ship = f.pr ? undefined : [...f.stages].reverse().find((x) => x.stage === 'ship');
    const unread = !!ship && (ship.note || '').startsWith(Flow.PR_UNREAD);
    const pull = read.pull;
    if (!pull) { if (unread) { this.noPull(f, ship); this.setTicket(p, f.id, { status: 'checkpoint' }); this.changed(p.id); } return; }
    const { seen } = this.notePull(f, pull);
    if (unread) { (ship as Feature['stages'][number]).note = ''; f.warning = null; this.setTicket(p, f.id, { pr: `#${pull.number}` }); }
    this.features.save(f);
    if (pull.state === 'MERGED') await this.onMerged(p, f);
    else if (pull.state === 'OPEN') await this.redChecks(p, f, seen);
    this.changed(p.id);
  }

  // -------------------------------------------------------------------------------------------------------------
  // After the PR: its checks went red (prchecks.ts)

  /** A PR fix round that stays this small is pushed on the approval already given: lines added plus removed. */
  static readonly PR_FIX_SMALL = 80;
  /** How many failing jobs' logs are read for the report. */
  static readonly PR_FIX_LOGS = 5;
  private prChecksFile(f: Feature): string { return path.join(f.worktree as string, 'specs', 'reports', `${f.id}.pr-checks.md`); }

  /**
   * Whether a look at this PR would act on its red checks: a job failed on the code, none is still running, the
   * profile allows fix rounds, and it is not a red head cohorte already left alone. Cheap and synchronous: what a
   * process that only watches (the epic's orchestrator) asks before it starts a drive for it.
   */
  prFixDue(projectId: string, id: string, pull: PullInfo): boolean {
    const f = this.features.get(projectId, id);
    if (!f || f.phase !== 'pr' || f.integrity || pull.state !== 'OPEN' || pull.checks !== 'failure' || !pull.survey || !fixable(pull.survey)) return false;
    let p: Project;
    try { p = this.project(projectId); } catch { return false; }
    if (!policyOf(this.profileOf(p.root)).prFixRounds) return false;
    return (f.prFix?.idle || null) !== (pull.head || 'unknown');
  }

  /**
   * The PR is open and its checks are red. Only a job that ran to its end and failed is a fix's to repair (pending:
   * wait for the whole picture; cancelled, timed out…: a warning, re-run on the forge). Then: what failed and a bounded
   * excerpt of each failing log go to specs/reports/<id>.pr-checks.md, and the feature leaves the `pr` rest — for the
   * fix round at once when the project's autonomy allows it, else for a CP2 (cause `pr-checks`) that names the job and
   * its first error. Past `autopilot.pr_fix_rounds` rounds, always the CP2, which says it stops.
   *   prudent     every red PR is a CP2 (and every fix is approved again at CP3 before it is pushed)
   *   balanced    the first red is fixed at once; a PR red again after a fix was pushed is a CP2
   *   autonomous  fixed at once, round after round, up to the cap
   */
  private async redChecks(p: Project, f: Feature, pull: PullInfo): Promise<void> {
    const s = pull.survey;
    const cap = policyOf(this.profileOf(p.root)).prFixRounds;
    const keep = (patch: { warning?: string | null; idle?: string | null }): void => {
      const idle = patch.idle === undefined ? f.prFix?.idle || null : patch.idle;
      if ((f.prFix?.idle || null) === idle && (patch.warning === undefined || f.warning === patch.warning)) return;
      if (patch.warning !== undefined) f.warning = patch.warning;
      if (f.prFix) f.prFix.idle = idle; else if (idle) f.prFix = { rounds: 0, head: null, pr: pull.number, jobs: [], active: false, idle };
      this.features.save(f);
    };
    const RED = /^the checks of PR #\d+ are red/;
    if (pull.checks !== 'failure' || !s) { if (f.warning && RED.test(f.warning)) keep({ warning: null }); return; }
    if (!cap || !f.worktree || !fs.existsSync(f.worktree) || Flow.unpushed(f)) return;
    if (s.pending) return; // the whole picture first: a second job may fail too, and one round should see both
    if (!s.failed.length) { keep({ warning: notTheCode({ pr: pull.number, other: s.other }) }); return; }
    const head = headSha(f.worktree);
    if (pull.head && head && pull.head !== head) {
      // the forge has not taken the last push yet (it still shows the commit the last round fixed): the next look
      if (f.prFix?.head === pull.head && f.prFix.rounds > 0) return;
      keep({ idle: pull.head, warning: `the checks of PR #${pull.number} are red on a commit this worktree does not have (${pull.head.slice(0, 8)}, pushed from elsewhere): cohorte fixes only what it pushed — pull it into ${f.worktree}, or fix it where it was pushed` });
      return;
    }
    const rounds = f.prFix?.rounds || 0;
    const at = head || pull.head || null;
    // the same commit is red again after a round: that round pushed nothing new — another one would do the same
    const same = rounds > 0 && !!at && f.prFix?.head === at;
    const failed: ChecksReport['failed'] = [];
    for (const c of s.failed.slice(0, Flow.PR_FIX_LOGS)) {
      const g = c.jobId ? await gitinfo.failedLog(p.root, c.jobId) : { log: null, why: 'this check is not a GitHub Actions job' };
      failed.push({ ...c, log: g.log ? excerpt(g.log) : null, error: g.log ? firstError(g.log) : null, why: g.why });
    }
    for (const c of s.failed.slice(Flow.PR_FIX_LOGS)) failed.push({ ...c, log: null, error: null, why: `only the first ${Flow.PR_FIX_LOGS} failing jobs' logs are read` });
    this.features.get(p.id, f.id); // the record as it is now: the logs took a moment
    if (f.phase !== 'pr' || !f.worktree) return;
    const stop = rounds >= cap ? 'cap' as const : same ? 'same' as const : null;
    const report: ChecksReport = { pr: pull.number, url: pull.url, head: at, round: Math.min(rounds + 1, cap), cap, failed, other: s.other };
    try { fs.mkdirSync(path.dirname(this.prChecksFile(f)), { recursive: true }); fs.writeFileSync(this.prChecksFile(f), reportText(f.id, report, now())); } catch { /* the reason still names the job */ }
    f.prFix = { rounds, head: at, pr: pull.number, jobs: failed.map((c) => c.name), active: false, idle: null };
    f.warning = null;
    const settings = this.settings.get(p.id);
    const alone = !stop && settings.autopilot && (settings.autonomy === 'autonomous' || (settings.autonomy === 'balanced' && rounds === 0));
    let reason = redReason(f.id, report, stop);
    if (alone) {
      try { this.startPrFix(p, f, '', null); return; } catch (e) { reason += ` (the fix round could not start by itself: ${String((e as Error).message || e)})`; if (f.prFix) { f.prFix.active = false; f.prFix.rounds = rounds; } }
    }
    this.features.phase(f, 'cp2', { kind: 'cp2', reason, openedAt: now(), cause: 'pr-checks' });
    this.setTicket(p, f.id, { status: 'building' });
  }

  /**
   * Starts a fix round for the PR's red checks (`later`: the person's typed decision it rests on, left `pending` for
   * the background drive). The review and the verify certified the tree before it: both run again after the fix, and
   * the spec leaves `shipped` for the round (the pipeline reads a shipped spec as done) — the push puts it back.
   */
  private startPrFix(p: Project, f: Feature, note: string, later: HumanKind | null): void {
    const x = f.prFix;
    if (!x || !f.worktree || !f.pr) throw new FlowError('no red checks were read for this PR', 409);
    x.rounds += 1; x.active = true; x.steered = !!note; x.look = null; x.idle = null; x.at = now();
    x.dirtyStart = isDirty(f.worktree) === true;
    x.head = headSha(f.worktree) || x.head;
    x.tree = snapshotTree(f.worktree);
    f.rounds = 0; f.lastBlocking = null; f.failures = {}; f.shipOnClean = null; f.error = null;
    Flow.staleReview(f); Flow.staleVerify(f);
    Flow.specStatus(f, 'in-review', ['shipped']);
    const input = `${f.id} ${fixBrief(f.id, x.pr, x.jobs, note.replace(/\s+/g, ' '))}`;
    const why = `PR checks red — fix round ${x.rounds} (${x.jobs.slice(0, 2).join(', ')}${x.jobs.length > 2 ? '…' : ''})`.slice(0, 200);
    this.features.phase(f, 'autopilot');
    this.setTicket(p, f.id, { status: 'building' });
    if (later) { f.pending = { stage: 'fix', at: now(), by: this.by, decision: later, input, why }; this.features.save(f); }
    else this.startStage(p, f, 'fix', this.settings.get(p.id).models.fix, input, why);
  }

  /** Why the round's result needs the person again before it is pushed (null: it goes out on the approval they gave). */
  private prFixLook(p: Project, f: Feature, s: ProjectSettings, leftOpen: boolean): string | null {
    const x = f.prFix as NonNullable<Feature['prFix']>;
    const wt = f.worktree as string;
    const ch = x.tree ? changedSince(wt, x.tree) : null;
    const approved = ch && x.head ? filesOfBranch(wt, this.defaultBranch(p), x.head) : null;
    return secondLook({ autonomy: s.autonomy, steered: !!x.steered, look: x.look || null, dirtyStart: !!x.dirtyStart, changed: ch?.files || [], approved, lines: ch?.lines || 0, maxLines: Flow.PR_FIX_SMALL, leftOpen });
  }

  /** Whether the profile gives a verification anything to run at all. */
  private static hasRuntime(profile: Record<string, any>): boolean {
    return runsApp(profile) || [profile.commands?.dev, profile.commands?.migrate, profile.verify?.dev_server?.command].some((x) => typeof x === 'string' && !!x.trim() && !x.trim().startsWith('<'));
  }

  /**
   * Why an approval already given does not cover the code: it covers only what is both reviewed and verified as it is
   * now. Null: it does. `idle`: the project has nothing a verification could run, so a skipped one hides nothing.
   */
  private uncovered(f: Feature, idle = false): string | null {
    const wt = f.worktree as string; const rep = reportsOf(wt, f.id);
    if (!rep.verdict || rep.verdict.aborted || !this.certified(f)) return 'the code changed after the review, and no review read it as it is now';
    if (!rep.verify || !verifyCovers(wt, f.id, f.stages.slice(f.epoch || 0))) return 'the code changed after the verification';
    if (rep.verify.verdict === 'SKIPPED' && !idle) return `the verification checked nothing on the running app${typeof rep.verify.reason === 'string' && rep.verify.reason ? ` (${rep.verify.reason.replace(/\s+/g, ' ').slice(0, 160)})` : ''}`;
    return null;
  }

  /** The spec's front-matter `status`, rewritten in place — only from one of `from`. */
  static specStatus(f: Feature, to: string, from: string[]): boolean {
    if (!f.worktree) return false;
    const file = path.join(f.worktree, 'specs', `${f.id}.md`);
    try {
      const text = fs.readFileSync(file, 'utf8');
      const m = /^---\r?\n[\s\S]*?\r?\n---/.exec(text);
      if (!m) return false;
      const head = m[0].replace(/^(status:[ \t]*)(\S+)/m, (all: string, k: string, v: string) => (from.includes(v) ? `${k}${to}` : all));
      if (head === m[0]) return false;
      fs.writeFileSync(file, head + text.slice(m[0].length));
      return true;
    } catch { return false; }
  }

  private async onMerged(p: Project, f: Feature): Promise<void> {
    if (['closing', 'done'].includes(f.phase)) return;
    if (f.pr) f.pr.state = 'MERGED';
    // the criteria only the PR's checks could prove, ticked in its description (read before the worktree goes). Never waited for long, never a failure
    if (f.pr && f.worktree) try { await gitinfo.tickPull(p.root, f.pr.number, Flow.dodOf(fs.readFileSync(path.join(f.worktree, 'specs', `${f.id}.md`), 'utf8'))); } catch { /* it stays open there: nothing else reads it */ }
    if (['closing', 'done'].includes(f.phase)) return;
    this.features.phase(f, 'closing');
    this.learn(p, f, 'merged');
    try { this.syncSiblings(p, f); } catch (e) { process.stderr.write(`cohorte: the post-merge sync failed: ${String((e as Error).message || e)}\n`); }
  }

  // -------------------------------------------------------------------------------------------------------------
  // COH-48: open features follow the default branch

  /** Phases where a feature has a branch of its own that has not merged yet. */
  static readonly SYNCED = ['autopilot', 'cp2', 'cp3', 'pr'];

  private defaultBranch(p: Project): string { return this.profileOf(p.root).vcs?.default_branch || 'main'; }
  /** The profile's numbered migrations folder: `migrations.dir` (none when `migrations.naming` is `timestamp`), else `migrations/` when it exists. */
  private migrationsDir(p: Project, f: Feature): string | null {
    const m = this.profileOf(p.root).migrations;
    if (m && typeof m === 'object') {
      if (m.naming === 'timestamp') return null;
      if (typeof m.dir === 'string' && m.dir.trim()) return m.dir.trim();
    }
    return f.worktree && fs.existsSync(path.join(f.worktree, 'migrations')) ? 'migrations' : null;
  }
  /** COH-50: the profile's `migrations.pattern` (`NNNN_*.sql`), when it declares one. */
  private migrationsPattern(p: Project): string | null {
    const m = this.profileOf(p.root).migrations;
    return m && typeof m === 'object' && typeof m.pattern === 'string' && m.pattern.trim() ? m.pattern.trim() : null;
  }

  /**
   * COH-50: sibling tickets are open — the migration number this feature's build or fix should use: the next free one
   * past the default branch's and the slots the siblings already hold (feature records: the run's register). Null when
   * the project numbers no migrations or no sibling is open (the renumbering at the sync covers the rest).
   */
  migrationBrief(p: Project, f: Feature): string | null {
    const dir = f.worktree ? this.migrationsDir(p, f) : null;
    if (!dir || !f.worktree) return null;
    const pattern = this.migrationsPattern(p);
    const open = this.features.list(p.id).filter((g) => g.id !== f.id && Flow.SYNCED.includes(g.phase) && !!g.worktree);
    if (!open.length) return null;
    const ref = defaultRef(f.worktree, this.defaultBranch(p), false);
    const mainMax = Math.max(0, ...migrationNumbers(f.worktree, ref, dir, pattern));
    const slots = open.map((g) => g.migrationSlot).filter((n): n is number => typeof n === 'number' && n > mainMax);
    const slot = reserveMigration(mainMax, slots, f.migrationSlot);
    if (f.migrationSlot !== slot) { f.migrationSlot = slot; this.features.save(f); }
    return `Migrations: ${open.length} sibling ticket${open.length === 1 ? ' is' : 's are'} open in parallel. If this ticket adds a migration in ${dir}, ` +
      `number it ${slot} (reserved for it — ${ref || this.defaultBranch(p)} ends at ${mainMax}${slots.length ? `, siblings hold ${[...slots].sort((a, b) => a - b).join(', ')}` : ''}); ` +
      `a second one takes the next number no sibling holds. Cohorte renumbers a clash at the merge anyway.`;
  }

  /** At CP2 on a question a stopped stage asked, still to be answered. */
  private static asked(f: Feature): boolean { return f.phase === 'cp2' && (f.questions || []).some((k) => k.stage !== 'lead' && !k.answers); }

  /**
   * A ticket of the project merged: every other open feature takes the new default branch now — or, with a run in
   * flight in its worktree (or driven by another process), before its next stage (`baseStale`).
   */
  syncSiblings(p: Project, merged: Feature): void {
    for (const g of this.features.list(p.id)) {
      if (g.id === merged.id || !g.worktree || !fs.existsSync(g.worktree) || g.integrity) continue;
      // COH-62: shipping or merging, its PR is being opened or merged: the default branch is taken before its merge
      if (['shipping', 'merging'].includes(g.phase)) { g.baseStale = { at: now(), after: merged.id }; this.features.save(g); continue; }
      if (!Flow.SYNCED.includes(g.phase)) continue;
      // it waits for the answer to a question: that stays what is asked. The default branch is taken before its next stage
      if (Flow.asked(g)) { g.baseStale = { at: now(), after: merged.id }; this.features.save(g); continue; }
      const running = g.currentRunId ? this.runs.get(g.currentRunId)?.status === 'running' : false;
      const busy = running || this.drivenElsewhere(g);
      if (busy || this.handOff || this.leases.acquire(p.id, g.id, this.by)) {
        g.baseStale = { at: now(), after: merged.id };
        this.features.save(g);
        // nothing drives it: a drive of its own takes the default branch (and runs what that starts) — never this process
        if (!busy && this.handOff) { try { this.handOff(p.id, g.id); } catch { /* it stays marked: merged in before its next stage */ } }
        continue;
      }
      try {
        g.baseStale = { at: now(), after: merged.id };
        this.syncBase(p, g, `${merged.id} merged`);
      } finally { this.release(p.id, g.id); }
      this.changed(p.id);
    }
  }

  /**
   * A feature a sibling's merge left marked (`baseStale`) while it rested on a person or on its PR: its own drive takes
   * the default branch now — what syncSiblings does itself in a process that stays. A clean merge sends a feature at
   * CP3 back to review and verify; a conflict starts its fix; both run in the process that called this.
   */
  followBase(projectId: string, id: string): Feature {
    const p = this.project(projectId);
    this.claim(p.id, id);
    try {
      const f = this.mustFeature(p.id, id);
      if (!f.baseStale || f.integrity || Flow.asked(f) || !['cp2', 'cp3', 'pr'].includes(f.phase) || !f.worktree || !fs.existsSync(f.worktree)) return f;
      this.syncBase(p, f, `${f.baseStale.after} merged`);
      this.changed(p.id);
      return f;
    } finally { this.release(p.id, id); }
  }

  /**
   * Merge the default branch into the feature (never a rebase, never a force-push). Clean: the preflight is stale, a
   * feature at CP3 must verify again (`reverify`), an open PR gets the merge commit pushed. Conflicts: aborted, and a
   * targeted fix stage resolves them — instead of a CP2.
   */
  private syncBase(p: Project, f: Feature, why: string, onConflict: 'fix' | 'cp2' = 'fix'): SyncResult {
    const was = f.phase === 'pr' ? null : this.certified(f);
    const green = was ? readText(path.join(f.worktree as string, '.claude', 'preflight.ok')) : ''; // the merge drops it
    const r = syncWithDefault(f.worktree as string, this.defaultBranch(p), { spec: `specs/${f.id}.md`, push: f.phase === 'pr' ? f.branch : null, migrationsDir: this.migrationsDir(p, f), migrationsPattern: this.migrationsPattern(p) });
    if (r.status === 'current' || r.status === 'merged') {
      if (!r.unfetched) f.baseStale = null; // merged from a ref the fetch could not refresh: still marked, tried again
      if (r.status === 'merged' || r.renumbered.length) {
        // on record: the tree every report so far certified is not this one (and a verify after it is not a repeat)
        const at = now();
        // the review and the verify certified this ticket's own work: they stand when the merge left it as it was
        const kept = !!was && r.status === 'merged' && !r.renumbered.length && this.carry(p, f, was, green);
        const said = kept ? (f.recheck ? ' — this ticket\'s own changes are the ones reviewed: the review stands, the checks run again' : ' — nothing changed for this ticket: the review stands') : '';
        // audit sync-push-failure-not-retried: an open PR whose push failed is on record as such (Flow.unpushed): the
        // PR's head is not this tree, and the merge pushes again before it merges anything
        const unpushed = f.phase === 'pr' && !r.pushed;
        if (f.phase === 'pr' && r.pushed) this.pushedPR(f);
        f.stages.push({ stage: 'sync', runId: `sync-${Date.now()}`, model: '', status: 'done', costUsd: 0, startedAt: at, endedAt: at, note: `${unpushed ? Flow.NOT_PUSHED : ''}${r.detail}${said}`.slice(0, 200) });
        f.warning = `${why}: ${r.detail}${said}${unpushed ? ' (not pushed)' : ''}`;
        // COH-53: otherwise both certified another tree: they run again (an open PR is shipped)
        // (a renumbering alone moves migration files: verify again, the review stands)
        if (f.phase !== 'pr' && !kept) { if (r.status === 'merged') Flow.staleReview(f); else if (was) this.renew(f, was); Flow.staleVerify(f); }
        if (f.phase === 'cp3' && !f.shipOnClean && !(kept && !f.recheck)) {
          // "ready to ship" was said of the tree before the merge: back to the autopilot, which checks what it has to
          this.features.phase(f, 'autopilot');
          this.setTicket(p, f.id, { status: 'building' });
          void this.track(Promise.resolve().then(() => this.advance(p, f)), f);
        }
      }
      this.features.save(f);
    } else if (r.status === 'conflict') {
      f.baseStale = null;
      f.warning = `${why}: ${r.detail}`;
      const phase = f.phase;
      if (phase !== 'pr') { Flow.staleReview(f); Flow.staleVerify(f); }
      // COH-64: an open PR whose conflict a fix resolves: that code is reviewed, verified and approved again (CP3) — the
      // spec leaves `shipped` for it, whatever the fix does (the pipeline reads a shipped spec as done)
      if (phase === 'pr') { Flow.staleReview(f); f.shipOnClean = null; }
      if (f.pr?.state === 'OPEN') Flow.specStatus(f, 'in-review', ['shipped']);
      // audit sibling-conflict-overrides-cp2: a feature that waits on its developer at CP2 (a pause, a reservation to
      // look at, a stopped stage, a security finding) stays theirs. The conflict joins what the CP2 says — its answers
      // resolve it — and no fix stage starts, nor the autopilot after it, on a decision nobody took
      const open = phase === 'cp2' ? f.checkpoint : null;
      if (onConflict === 'cp2' || open) {
        const before = open ? (open.cause === 'conflict' ? open.reason.split(Flow.WAITED)[1] || '' : open.reason) : '';
        this.features.phase(f, 'cp2', { kind: 'cp2', reason: `${Flow.conflictReason(r.base || this.defaultBranch(p), r.conflicts, why)}${before ? `${Flow.WAITED}${before}` : ''}`, openedAt: now(),
          cause: open?.cause === 'security' ? 'security' : 'conflict', ...(open?.answerAt ? { answerAt: open.answerAt } : {}) });
        this.setTicket(p, f.id, { status: 'building' });
        return r;
      }
      if (phase === 'autopilot' && this.obeyed(p, f)) return r; // filed while it merged: the markers stay, `continue` starts their fix
      this.features.phase(f, 'autopilot');
      try {
        this.startStage(p, f, 'fix', this.settings.get(p.id).models.fix, `${f.id} ${conflictBrief(r.base || this.defaultBranch(p), r.conflicts, this.generateCmd(p))}`, `resolve conflicts — merge ${r.base} (${why})`);
        if (phase === 'cp3' || phase === 'pr') Flow.staleVerify(f);
        this.setTicket(p, f.id, { status: 'building' });
      } catch (e) {
        this.features.phase(f, 'cp2', { kind: 'cp2', reason: `${r.detail}, and the fix stage could not start: ${String((e as Error).message || e)}`, openedAt: now(), cause: 'conflict' });
      }
    } else {
      f.warning = `${why}: the default branch could not be merged in (${r.detail}) — it will be tried again before the next stage`;
      this.features.save(f);
    }
    return r;
  }

  /** The diff the last review certified, when it is still exactly what the worktree holds — else null (it changed since). */
  private certified(f: Feature): (FeatureDiff & { stamped: boolean }) | null {
    if (!f.worktree) return null;
    const stamp = stampOf(path.join(f.worktree, 'specs', `${f.id}.md`));
    for (const c of [stamp, f.reviewed]) {
      const d = c ? featureDiff(f.worktree, c.base) : null;
      if (d && c && d.digest === c.digest) return { ...d, stamped: c === stamp };
    }
    return null;
  }

  /**
   * After a clean merge of the default branch: the review and the verify stand when this ticket's own diff is the one
   * reviewed (carry.ts). Their stamps are renewed for the new base; a verify of other code falls alone. When the merge
   * brought anything else into the tree, `recheck` asks for the project's checks on it. False: review again.
   */
  private carry(p: Project, f: Feature, was: FeatureDiff & { stamped: boolean }, green: string): boolean {
    const after = this.renew(f, was, stillReviewed);
    if (!after) return false;
    f.recheck = preflightHolds(f.worktree as string, green) ? null : { at: now(), base: this.defaultRef(p, f) };
    return true;
  }

  /** Renews the certificate `was` for the tree as it is now (when `if` holds). Null: nothing was renewed. */
  private renew(f: Feature, was: FeatureDiff & { stamped: boolean }, ok: (a: FeatureDiff, b: FeatureDiff) => boolean = () => true): FeatureDiff | null {
    const wt = f.worktree as string;
    const base = mergeBase(wt, this.defaultBranch(this.project(f.projectId)));
    const after = base ? featureDiff(wt, base) : null;
    if (!after || !ok(was, after)) return null;
    f.reviewed = { base: after.base, digest: after.digest };
    if (was.stamped) restamp(path.join(wt, 'specs', `${f.id}.md`), after);
    if (!restampVerify(path.join(wt, 'specs', 'reports', `${f.id}.verify.json`), was, after)) Flow.staleVerify(f);
    return after;
  }

  /**
   * The review stands after a merge, but the default branch brought code this ticket may depend on: the project's own
   * checks (typecheck, lint, tests, security scans — what /cohorte-review runs before any reviewer) run here, on the
   * merged tree, without a model. Green: the feature goes on where it was — a ship approved at CP3 ships, after a new
   * verify when the project has an e2e or a smoke. Red, or impossible to run (no test command in the profile, the gate
   * asks for one, no installed script): review again, as before.
   * False: stopped on the way (a pause, a cancel) — the feature rests, and the checks run when it goes on.
   */
  private async recheck(p: Project, f: Feature): Promise<boolean> {
    const wt = f.worktree as string;
    const base = f.recheck?.base || '';
    if (!this.certified(f)) { f.recheck = null; this.features.save(f); return true; } // changed since: its review is due anyway
    const profile = this.profileOf(p.root) as Parameters<typeof runsApp>[0];
    const checked = preflightHolds(wt); // the checks ran on this very tree since
    const at = now();
    const cmds = checkCommands(profile);
    const script = preflightScript(this.globalDir);
    let why = '';
    // a lint or a type check says nothing of what the default branch's code does to this ticket's
    if (!hasTests(profile)) why = 'the profile declares no test command';
    else if (checked) why = '';
    else if (!script) why = 'the preflight script is not installed';
    else {
      const asked = cmds.find((c) => !c.startsWith(':') && ops.gateVerdict(p.root, c, wt).verdict !== 'allow');
      if (asked) why = `the project's gate does not let \`${asked}\` run by itself`;
    }
    if (!why && script && !checked) {
      this.localEnv(p, f);
      const job = this.jobs.start({ projectId: p.id, kind: 'checks', tag: f.id, label: `checks · ${f.id}`, cwd: wt, file: script.file,
        args: [...script.args, `specs/reports/${f.id}.preflight.txt`, ...cmds], display: `preflight ${cmds.join(' · ')}`, env: { CLAUDE_PROJECT_DIR: p.root } });
      this.own(f);
      this.features.save(f);
      await ended(job);
      this.features.get(p.id, f.id);
      if (job.status === 'stopped' || f.phase !== 'autopilot') return false;
      if (job.status !== 'done') why = `they are red (specs/reports/${f.id}.preflight.txt)`;
    }
    f.recheck = null;
    // the tests do not start the app: what ran on it (an e2e, a smoke) runs again on the merged tree
    const app = !why && runsApp(profile);
    if (why) Flow.staleReview(f);
    if (why || app) Flow.staleVerify(f);
    f.stages.push({ stage: 'sync', runId: `checks-${Date.now()}`, model: '', status: 'done', costUsd: 0, startedAt: at, endedAt: now(),
      note: (why ? `the checks after merging ${base}: ${why} — reviewed again` : `the checks are green after merging ${base} — the review stands${app ? ', the app is verified again' : ' and so does the verify'}`).slice(0, 200) });
    this.features.save(f);
    return true;
  }

  /**
   * COH-53: the lead frames on today's default branch — a ticket whose worktree was made before its dependency merged
   * takes it first (a fast-forward when it has nothing of its own). Only a worktree with no tracked change and no stage
   * run yet; a conflict is aborted and said (the build's own check stops on it at CP2).
   */
  /** The servers the lead's run of this feature started without (its init) — what its stages will start without too. */
  private leadDown(f: Feature): { name: string; status: string }[] {
    const r = f.leadRunId ? this.runs.get(f.leadRunId) : null;
    return r?.mcpDown || [];
  }

  private syncBeforeLead(p: Project, f: Feature): void {
    const wt = f.worktree;
    if (!wt || f.stages.length || !fs.existsSync(wt)) return;
    try {
      if (containsDefault(wt, this.defaultBranch(p)) !== false) return;
      const r = syncWithDefault(wt, this.defaultBranch(p), { spec: `specs/${f.id}.md`, fetch: false, abortOnConflict: true, migrationsDir: this.migrationsDir(p, f), migrationsPattern: this.migrationsPattern(p) });
      if (r.status === 'merged') f.warning = `before the lead: ${r.detail}`;
      else if (r.status !== 'current') f.warning = `before the lead: the default branch could not be taken (${r.detail}) — the build checks again`;
      this.features.save(f);
    } catch { /* framing never fails on this */ }
  }

  /** What a conflict CP2 keeps of the CP2 it replaced: why the feature was already waiting. */
  static readonly WAITED = ' — it was already waiting on you: ';

  /** COH-53: a CP2 over conflicts — the files, and what each answer does. */
  static conflictReason(base: string, files: string[], why: string): string {
    return `${why}: merging ${base} left conflicts in ${files.length} file${files.length === 1 ? '' : 's'}${files.length ? ` (${files.slice(0, 10).join(', ')}${files.length > 10 ? ', …' : ''})` : ''}` +
      ' — correct: a fix stage resolves the conflict markers · continue: once you resolved them yourself';
  }

  /**
   * COH-53: the tree has no conflict left. A merge left in progress whose markers are all resolved is committed here
   * (then cohorte's stash is put back); markers or unmerged files left start one fix stage "resolve conflicts", and a
   * CP2 that lists them if that stage already ran. Returns false when the autopilot must not go on.
   */
  private settled(p: Project, f: Feature): boolean {
    if (!f.worktree || !fs.existsSync(f.worktree)) return true;
    const st = conflictState(f.worktree);
    if (!st.merging && !st.unmerged.length && !st.markers.length) return true;
    const fin = finishMerge(f.worktree, `specs/${f.id}.md`);
    if (fin.clean) {
      const at = now();
      f.stages.push({ stage: 'sync', runId: `sync-${Date.now()}`, model: '', status: 'done', costUsd: 0, startedAt: at, endedAt: at, note: `conflicts resolved — ${fin.detail}` });
      f.warning = `the conflicts with ${this.defaultRef(p, f)} are resolved: ${fin.detail}`;
      Flow.staleReview(f); Flow.staleVerify(f);
      if (!this.isBuilt(f)) Flow.staleReadiness(f, true); // a "dependency missing" verdict was about the old base
      this.features.save(f);
      return true;
    }
    if (fin.failed) {
      // everything is resolved (and staged): the commit alone was refused. It read "left conflicts in 5 files", the list
      // from before the resolution, and sent someone looking for markers that were not there
      this.features.phase(f, 'cp2', { kind: 'cp2', reason: `the conflicts with ${this.defaultRef(p, f)} are resolved, but ${fin.detail} — continue: commits it again · correct: a fix stage repairs what refuses it`, openedAt: now(), cause: 'conflict' });
      this.setTicket(p, f.id, { status: 'building' });
      return false;
    }
    const files = fin.files.length ? fin.files : [...new Set([...st.unmerged, ...st.markers])];
    const last = f.stages[f.stages.length - 1];
    if (last && last.stage === 'fix' && /^resolve conflicts/.test(last.note || '')) {
      this.features.phase(f, 'cp2', { kind: 'cp2', reason: Flow.conflictReason(this.defaultRef(p, f), files, 'the fix stage left conflicts'), openedAt: now(), cause: 'conflict' });
      this.setTicket(p, f.id, { status: 'building' });
      return false;
    }
    Flow.staleReview(f); Flow.staleVerify(f);
    this.startStage(p, f, 'fix', this.settings.get(p.id).models.fix, `${f.id} ${conflictBrief(this.defaultRef(p, f), files, this.generateCmd(p))}`, 'resolve conflicts left in the tree');
    return false;
  }

  /** COH-49: the lead froze a spec whose migration has no way back — the one thing it is sent back for. */
  static rollbackBrief(id: string, detail: string): string {
    return [`The engine ran the migration rollback check on specs/${id}.md after your freeze: ${detail}.`,
      'Fill ## Rollback now (what to revert, what data is lost or irreversible, the exact down step on the dev DB — commands.migrate_down when it fits; a forward-only database says so),',
      'keep the spec frozen, then end your turn with one line. Ask the developer only if the way back is a decision (irreversible data).'].join('\n');
  }

  /**
   * COH-51: a stage runs in the feature's worktree but ship and reconcile write the main checkout's specs/ (the product
   * updates queue, the reconciled spec) and verify reads its slot registry: the main checkout is added to the run,
   * writable only under specs/ (the gate holds it there). None when the feature works in the main checkout itself.
   */
  static mainDir(p: Project, f: Feature): AddDir[] {
    if (!f.worktree) return [];
    const real = (d: string): string => { try { return fs.realpathSync(d); } catch { return path.resolve(d); } };
    return real(f.worktree) === real(p.root) ? [] : [{ dir: p.root, write: ['specs'] }];
  }

  /** The lead reads the main checkout (what is not committed is only there) and writes nothing in it. */
  static leadDirs(p: Project, f: Feature): AddDir[] { return Flow.mainDir(p, f).map((a) => ({ ...a, write: [] })); }
  /** A lead conversation started by a version that added no folder gets it at its next turn. */
  private static leadReads(p: Project, f: Feature, run: Run): Run {
    if (!run.addDirs?.length) run.addDirs = Flow.leadDirs(p, f);
    return run;
  }

  /** COH-52: the profile's local env files, written into the main checkout and the worktree where they are missing. */
  private localEnv(p: Project, f: Feature): void {
    try {
      const w = writeLocalEnv(p.root, f.worktree, this.profileOf(p.root));
      if (w.length) { f.warning = `local dev env written (never committed): ${w.join(', ')}`; this.features.save(f); }
    } catch { /* never a reason to stop */ }
  }

  /** COH-52: the verify-run.cjs flags of this ticket (dev server, port, log, e2e env, touched routes). */
  verifyPlanOf(p: Project, f: Feature) {
    const wt = f.worktree as string;
    const read = (rel: string): string => { try { return fs.readFileSync(path.join(wt, rel), 'utf8'); } catch { return ''; } };
    const brief = read(path.join('specs', 'design', `${f.id}.md`)) || read(path.join('specs', `${f.id}.md`));
    const profile = this.profileOf(p.root); const migrate = profile.commands?.migrate;
    return verifyPlan(profile, f.id, touchedFiles(wt, this.defaultBranch(p)), brief,
      { gate: typeof migrate === 'string' && migrate.trim() ? ops.gateVerdict(p.root, migrate, wt).verdict : 'allow', own: ownDb(p.root, wt, profile),
        declared: declaresMigrations(read(path.join('specs', `${f.id}.md`))), remote: remoteDb(wt, profile, process.env) });
  }

  /**
   * Audit closing-on-stale-learn: a ticket taken (or adopted) again after it was abandoned or failed. What the attempt
   * before left on the record is history, not this attempt's memory: its stages (the abandon's journal is the last one,
   * and read as "the close-out was cut short" it closed the ticket as done at the first CP2 continue), its loop counters.
   */
  static newAttempt(f: Feature): void {
    f.epoch = f.stages.length; f.failures = {}; f.rounds = 0; f.lastBlocking = null; f.reservationsAck = false; f.outOfReachAck = 0; f.outOfReachOpen = undefined; f.outOfReachNamed = undefined;
    f.pending = null; f.shipOnClean = null; f.shipNote = null; f.planAt = null; // an approval of the attempt before never ships this one
    f.freezeOpen = false; f.prFix = null; f.reviewed = null; f.recheck = null; f.classed = []; f.classedTree = null; f.raised = [];
  }

  /**
   * Audit DETAIL-LISTS-MISREAD: the spec's Definition of Done, as the commands write it — the checkboxes of its
   * acceptance criteria / DoD sections (the heading test of tickRuntimeDoD). A spec with no such heading gives every
   * checkbox outside ## Remediation. Never a review finding: a Remediation item is `- [ ] <SEVERITY> · <file:line> · …`,
   * the severity FIRST (the old filter wanted a `·` before it, matched none, and listed findings as criteria).
   */
  static dodOf(spec: string): { done: boolean; text: string }[] {
    const titled = /^#{1,3} .*(acceptance criteria|definition of done|\bdod\b)/im.test(spec);
    const out: { done: boolean; text: string }[] = [];
    let inside = !titled;
    let level = 0; let aside = false; // of the section that decided: a sub-heading below changes nothing ("### On Windows" is still the DoD)
    for (const line of spec.split('\n')) {
      const h = /^(#{1,6}) /.exec(line);
      if (h) {
        if (level && h[1].length > level && (inside || aside) && !/remediation/i.test(line)) continue;
        aside = /remediation/i.test(line);
        inside = !aside && (!titled || (h[1].length < 4 && /acceptance criteria|definition of done|\bdod\b/i.test(line)));
        level = h[1].length > 1 ? h[1].length : 0; // the title of the document holds no section
        continue;
      }
      const m = /^\s*[-*] \[( |x|X)\] (.+)$/.exec(line);
      if (!inside || !m || /^(CRITICAL|HIGH|MEDIUM|LOW)\s*·/.test(m[2].trim())) continue;
      out.push({ done: m[1] !== ' ', text: m[2].trim() });
    }
    return out.slice(0, 1000); // counted by who ships: a cut list would say "all proven"
  }

  /**
   * Audit DETAIL-LISTS-MISREAD: the implementers' assumptions in specs/reports/<id>.notes.md — the lead appends, under
   * one `## <surface> · build` heading per surface, the handoffs' Assumptions AND Learnings lines, then `## Decisions`.
   * Read: the bullets of each surface, those under a Learnings / Questions / Decisions / TODO label or heading aside,
   * and never "none". (Every bullet of the file was an assumption: learnings, decisions and "none" among them.)
   */
  static assumptionsOf(notes: string): string[] {
    const other = /^(learnings?|questions?|decisions?|todo|remediation|tests?)\b/i;
    const label = (line: string): string | null => {
      const m = /^\s*(?:#{1,6}\s+|[-*]\s+)?(?:\*\*|__)?([A-Za-z][A-Za-z /&-]*?)(?:\*\*|__)?\s*:?\s*(?:\*\*|__)?\s*$/.exec(line);
      return m && (/^assumptions?$/i.test(m[1].trim()) || other.test(m[1].trim())) ? m[1].trim() : null;
    };
    const out: string[] = [];
    let keep = true;
    for (const line of notes.split('\n')) {
      const l = label(line);
      if (l) { keep = /^assumptions?$/i.test(l); continue; }
      if (/^#{1,6} /.test(line)) { keep = !other.test(line.replace(/^#+\s*/, '')); continue; } // a surface's heading: its bullets, until a label says otherwise
      const m = /^\s*[-*] (.+)$/.exec(line);
      if (!m) continue;
      let text = m[1].trim();
      const tagged = /^(?:\*\*|__)?([A-Za-z]+)(?:\*\*|__)?\s*:\s*(?:\*\*|__)?\s*(.*)$/.exec(text);
      if (tagged && other.test(tagged[1])) continue; // `- Learnings: …` on one line
      if (tagged && /^assumptions?$/i.test(tagged[1])) text = tagged[2].trim();
      else if (!keep) continue;
      if (!text || /^[("'`*_]*(none|n\/a|aucune?|rien)\b[)."'`*_]*$/i.test(text)) continue;
      out.push(text);
    }
    return out.slice(0, 40);
  }

  /** A ticket whose feature closed (merged, done) and that was moved back to the backlog since: open again. */
  static reopened(t: Pick<Ticket, 'status'> | null | undefined, f: Pick<Feature, 'phase'> | null | undefined): boolean {
    return !!t && !!f && f.phase === 'done' && ['backlog', 'framing'].includes(t.status);
  }

  /** COH-53: a new plan was approved (CP1): the autopilot's memory starts afresh — stages, failures, rounds. */
  static newPlan(f: Feature): void {
    f.planAt = now(); // nothing built before that is this plan's
    f.epoch = f.stages.length; f.failures = {}; f.rounds = 0; f.lastBlocking = null; f.reservationsAck = false; f.outOfReachAck = 0; f.outOfReachOpen = undefined; f.outOfReachNamed = undefined;
    if (f.prFix) f.prFix.active = false; // a new plan is no repair of the red checks: what it builds is approved at CP3
    f.reviewed = null; f.recheck = null; f.classed = []; f.classedTree = null; f.raised = [];
    Flow.staleReadiness(f, true);
  }

  /** The person leaves open what the out-of-reach CP2 names (a CP2 of an older record kept no item: what the reports say). */
  private static leaveOpen(f: Feature): void {
    const rep = f.outOfReachNamed || !f.worktree ? null : reportsOf(f.worktree, f.id);
    f.outOfReachOpen = leaveOpen(f.outOfReachOpen || [], f.outOfReachNamed || [...outOfReachOf(rep?.verdict), ...outOfReachOf(rep?.fix)]);
    f.outOfReachNamed = undefined;
  }

  /**
   * COH-53: a NOT-READY readiness verdict is set aside (`<id>.readiness.stale.json`) when it is older than the spec (the
   * spec was completed since) or `force` (continue at CP2, a new plan): the next build runs its readiness check again.
   * A READY/RESERVATIONS verdict is never touched (ship-check reads it, and the review stamps the spec after it).
   */
  static staleReadiness(f: Feature, force: boolean): boolean {
    if (!f.worktree) return false;
    const dir = path.join(f.worktree, 'specs', 'reports');
    const file = path.join(dir, `${f.id}.readiness.json`);
    try {
      const v = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!v || v.verdict !== 'NOT-READY') return false;
      if (!force) {
        const spec = fs.statSync(path.join(f.worktree, 'specs', `${f.id}.md`)).mtimeMs;
        if (spec <= fs.statSync(file).mtimeMs) return false;
      }
      rename(file, path.join(dir, `${f.id}.readiness.stale.json`));
      return true;
    } catch { return false; }
  }

  /** COH-53: what the lead is told when the developer corrects a NOT-READY spec at CP2. */
  static notReadyBrief(id: string, text: string): string {
    return [`The autopilot stopped before the build: the readiness check found specs/${id}.md not ready to build (its gaps: specs/reports/${id}.readiness.stale.json).`,
      `The developer's correction: ${text}`,
      'Complete the spec now (it may be frozen: edit it in place and keep it frozen), then end your turn with one line. The build checks its readiness again.'].join('\n');
  }

  /** COH-53: the review certified a tree that changed (a merge of the default branch): it reviews again before CP3. */
  static staleReview(f: Feature): void {
    if (!f.worktree) return;
    const v = path.join(f.worktree, 'specs', 'reports', `${f.id}.verdict.json`);
    try { if (fs.existsSync(v)) rename(v, path.join(f.worktree, 'specs', 'reports', `${f.id}.verdict.stale.json`)); } catch { /* best effort */ }
  }

  /** The ref of the default branch a conflict is against (origin/<default>, else <default>). */
  private defaultRef(p: Project, f: Feature): string {
    return (f.worktree ? defaultRef(f.worktree, this.defaultBranch(p), false) : null) || this.defaultBranch(p);
  }
  /** The profile's generate command (regenerates generated files instead of hand-merging them). */
  private generateCmd(p: Project): string | null {
    const g = this.profileOf(p.root).commands?.generate;
    return typeof g === 'string' && g.trim() && !g.trim().startsWith('<') ? g.trim() : null;
  }

  /** The runtime verification certified a tree that changed: it runs again before anything ships. */
  static staleVerify(f: Feature): void {
    if (!f.worktree) return;
    const v = path.join(f.worktree, 'specs', 'reports', `${f.id}.verify.json`);
    try { if (fs.existsSync(v)) rename(v, path.join(f.worktree, 'specs', 'reports', `${f.id}.verify.stale.json`)); } catch { /* best effort */ }
  }

  /**
   * COH-48: CP3 approved — never ship a stale branch. Current: the ship starts. Behind: the default branch is merged in,
   * verify runs again, and the ship starts on this approval once it is clean (`shipOnClean`); conflicts: a fix first.
   */
  /**
   * COH-64: the PR is open already (a conflict with the default branch was resolved since): the ship is the push of the
   * branch to it — the release agent would refuse to ship twice. Back to `pr`, its checks run again. False: no open PR.
   */
  private repush(p: Project, f: Feature, why: string): boolean {
    if (!f.pr || f.pr.state !== 'OPEN' || !f.worktree || !f.branch) return false;
    // what the stages left in the worktree since the PR opened (a fix round's work is never committed by its stage) is
    // committed first — the push of a branch whose work sits uncommitted would send nothing. The PR is open: the spec
    // says `shipped` in that commit, as the release commit did
    Flow.specStatus(f, 'shipped', ['in-review', 'in-progress', 'frozen', 'blocked']);
    const fixed = f.prFix?.active ? f.prFix : null;
    const made = fixed?.tree ? changedSince(f.worktree, fixed.tree) : null;
    const c = commitWork(f.worktree, fixed ? `fix(ci): make the PR checks pass — ${fixed.jobs.slice(0, 3).join(', ') || 'red checks'}`.slice(0, 120) : `fix: what changed since PR #${f.pr.number} opened (${f.id})`,
      [...(made?.files || []), `specs/${f.id}.md`]);
    // the project's commit hooks ran for as long as they do: a pause filed meanwhile holds the push (continue sends it)
    // — and until it is sent the spec is not shipped: read as such, whatever is edited meanwhile would count as done
    if (f.phase === 'autopilot' && this.obeyed(p, f)) { Flow.specStatus(f, 'in-review', ['shipped']); return true; }
    const r = c.ok ? pushBranch(f.worktree, f.branch) : { ok: false, detail: `the commit failed: ${c.detail}` };
    const at = now();
    f.stages.push({ stage: 'sync', runId: `push-${Date.now()}`, model: '', status: r.ok ? 'done' : 'failed', costUsd: 0, startedAt: at, endedAt: at,
      note: `${why} — ${r.ok ? `${c.committed ? `${c.detail}, ` : ''}pushed to PR #${f.pr.number}` : c.ok ? `the push failed: ${r.detail}` : r.detail}`.slice(0, 200) });
    if (!r.ok) {
      Flow.specStatus(f, 'in-review', ['shipped']);
      this.features.phase(f, 'cp3', { kind: 'cp3', reason: `not pushed to PR #${f.pr.number}: ${r.detail} — approve tries again`, openedAt: at });
      this.setTicket(p, f.id, { status: 'checkpoint' });
      return true;
    }
    if (fixed) { fixed.active = false; fixed.look = null; fixed.steered = false; fixed.tree = null; f.warning = `the fix for the red checks was pushed to PR #${f.pr.number}${c.committed ? ` (${c.files.length} file${c.files.length === 1 ? '' : 's'})` : ' — nothing new to commit'}: its checks run again`; }
    this.pushedPR(f);
    f.error = null; f.shipOnClean = null;
    this.clearControl(p.id, f.id); // one filed while the push ran: the feature rests at its PR now
    this.features.phase(f, 'pr');
    this.setTicket(p, f.id, { status: 'pr' });
    this.changed(p.id);
    return true;
  }

  /**
   * Approved, and the review on file is one ship-check refuses: no ship run is paid to hear it. What it found is dealt
   * with first, and the ship starts on this approval once all is clean (or a checkpoint says what stops it).
   */
  private refusedFirst(p: Project, f: Feature): boolean {
    const refused = f.worktree ? verdictRefusal(reportsOf(f.worktree, f.id).verdict, f.id) : null;
    if (!refused) return false;
    f.shipOnClean = now();
    f.warning = `approved, not shipped yet: the last review does not allow it (${refused}) — that comes first`;
    this.features.phase(f, 'autopilot');
    this.setTicket(p, f.id, { status: 'building' });
    void this.track(this.advance(p, f), f);
    return true;
  }

  private shipFresh(p: Project, f: Feature, input: string, why: string): void {
    if (this.refusedFirst(p, f)) return;
    if (this.repush(p, f, why)) return;
    const fresh = f.worktree ? containsDefault(f.worktree, this.defaultBranch(p)) : true;
    // COH-50: current, but a migration of the ticket may share its number with one on the default branch — renamed
    // before the push (recorded as a sync), and verified again since the migrations' order changed
    let checked: SyncResult | null = null;
    if (fresh !== false && !f.baseStale && f.worktree && this.migrationsDir(p, f)) {
      f.shipOnClean = now(); // a conflict (main moved in between) keeps the approval for after its fix
      checked = this.syncBase(p, f, 'before ship');
      if (checked.status === 'conflict') return;
      f.shipOnClean = null;
    }
    const changed = !!checked && (checked.status === 'merged' || checked.renumbered.length > 0);
    if (fresh !== false && !f.baseStale && !changed) {
      this.startStage(p, f, 'ship', this.settings.get(p.id).models.ship, input, why);
      this.features.phase(f, 'shipping');
      return;
    }
    f.shipOnClean = now();
    const r = checked || this.syncBase(p, f, 'before ship');
    if (r.status === 'merged' || r.status === 'current') { // syncBase dropped the reports the merge outdated
      this.features.phase(f, 'autopilot');
      void this.track(this.advance(p, f), f);
    } else if (r.status === 'error') {
      f.shipOnClean = null;
      this.features.phase(f, 'cp3', { kind: 'cp3', reason: `not shipped: the branch does not contain the default branch and it could not be merged in (${r.detail})`, openedAt: now() });
    }
  }

  /** COH-45: a CP2 over a feature that merged, or whose learn/reconcile stage was cut short. */
  static closingInterrupted(f: Feature): boolean {
    if (f.pr?.state === 'MERGED') return true;
    // only a stage of this attempt: the journal of an abandon, on a ticket taken again since, is not a close-out
    const mine = f.stages.slice(f.epoch || 0);
    const last = mine[mine.length - 1];
    return !!last && ['learn', 'reconcile'].includes(last.stage);
  }

  /**
   * COH-45: the learn stage writes the journal into the worktree's report buffer (specs/reports/<id>.journal.md —
   * inside its working directory, never `.claude/**`, which Claude Code always asks for); the flow files it into the
   * main checkout's local journal, specs/journal/<date>-<id>.md, where /cohorte-learn counts it.
   */
  static fileJournal(root: string, f: Feature): string | null {
    if (!f.worktree) return null;
    const src = path.join(f.worktree, 'specs', 'reports', `${f.id}.journal.md`);
    if (!fs.existsSync(src)) return null;
    const dir = path.join(root, 'specs', 'journal');
    // audit JOURNAL-ID-SUFFIX-COLLISION: the whole name, <YYYY-MM-DD>-<id>.md — `export` is not journaled because
    // 2026-12-01-csv-export.md is there (a suffix match never filed the second feature's journal, without a word)
    const done = (d: string) => fs.existsSync(d) && fs.readdirSync(d).some((n) => /^\d{4}-\d{2}-\d{2}-/.test(n) && n.slice(11) === `${f.id}.md`);
    if (done(dir) || done(path.join(dir, 'processed'))) return null;
    fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, `${now().slice(0, 10)}-${f.id}.md`);
    fs.copyFileSync(src, dest);
    return dest;
  }

  /** /cohorte-journal writes the journal; on a merge the feature closes (close). */
  private learn(p: Project, f: Feature, why: 'merged' | 'abandoned'): void {
    if (!f.worktree || !fs.existsSync(f.worktree)) { if (why === 'merged') this.close(p, f); return; }
    try {
      this.startStage(p, f, 'learn', this.settings.get(p.id).models.learn,
        `${f.id} ${why} — the flow files specs/reports/${f.id}.journal.md into the main checkout's journal itself: write that file only, copy nothing`, why);
    } catch (e) {
      f.warning = `the journal was not written: ${String((e as Error).message || e)}`;
      this.features.save(f);
      if (why === 'merged') this.close(p, f);
    }
  }

  /** Merged and journaled: the ticket and the feature are done, then the pipeline's own close-out — spec → merged,
   *  worktree teardown proposal, report buffer cleared. */
  private close(p: Project, f: Feature): void {
    if (this.ticketOf(p, f.id)) this.setTicket(p, f.id, { status: 'done' });
    try { this.syncEpics(p); } catch (e) { f.warning = `the epics were not updated: ${String((e as Error).message || e)}`; }
    this.features.phase(f, 'done');
    if (f.worktree && fs.existsSync(f.worktree)) {
      try {
        const run = this.runs.start({ ...mcp(f.worktree), projectId: p.id, cwd: f.worktree, command: `/cohorte-ship ${f.id}`, prompt: expandCommand(this.globalDir, 'cohorte-ship', f.id) + AUTOPILOT_NOTE(null),
          model: this.settings.get(p.id).models.ship, permissionMode: 'acceptEdits', addDirs: Flow.mainDir(p, f), meta: { role: 'stage', featureId: f.id, ticketId: f.id, stage: 'reconcile', title: f.title } });
        f.stages.push({ stage: 'reconcile', runId: run.id, model: run.model || '', status: 'running', costUsd: null, startedAt: run.startedAt, endedAt: null });
        this.own(f);
        this.features.save(f);
      } catch { /* the reconcile is a convenience; doctor does the same */ }
    }
  }

  // -------------------------------------------------------------------------------------------------------------
  // Product map

  startProductMap(projectId: string): Run {
    const p = this.project(projectId);
    if (this.runs.find(p.id, p.root)) throw new FlowError('something is already running in the main checkout', 409);
    const s = this.settings.get(p.id);
    return this.runs.start({ ...mcp(p.root), projectId: p.id, cwd: p.root, command: '/cohorte-product', prompt: expandCommand(this.globalDir, 'cohorte-product', '') + AUTOPILOT_NOTE(null),
      model: s.models.productMap, permissionMode: 'acceptEdits', meta: { role: 'product-map', title: 'Product map' } });
  }

  // -------------------------------------------------------------------------------------------------------------
  // Run hooks

  private async onEnd(r: Run): Promise<void> {
    if (r.meta.role === 'po') { await this.onPOEnd(r); this.changed(r.projectId); return; }
    const id = r.meta.featureId;
    if (!id) return;
    const f = this.features.get(r.projectId, id);
    if (!f) return;
    if (r.meta.role === 'lead') await this.onLeadEnd(r, f);
    else if (r.meta.role === 'stage') {
      await this.onStageEnd(r, f);
      if (r.meta.stage === 'learn' && f.phase === 'closing') this.close(this.project(r.projectId), f);
    }
    this.release(r.projectId, id);
    this.changed(r.projectId);
  }

  /** A stage run asked a question: the decider takes it first (the ship stage and the conversations never). */
  private onQuestion(r: Run, p: Pending): boolean {
    if (r.meta.role !== 'stage' || !r.meta.featureId || ['ship', 'reconcile'].includes(r.meta.stage || '')) return false;
    const f = this.features.get(r.projectId, r.meta.featureId);
    if (!f) return false;
    void this.track(this.decide(r, p, f).catch(() => this.runs.annotate(r, p.requestId, { deciding: false })));
    return true;
  }

  private deciderContext(f: Feature, stage: string, projectId: string): DeciderContext {
    const wt = f.worktree || '';
    return {
      plan: f.plan, spec: readText(path.join(wt, 'specs', `${f.id}.md`)), design: readText(path.join(wt, 'specs', 'design', `${f.id}.md`)), decisions: readText(path.join(wt, 'specs', '_decisions.md')),
      conventions: conventionsOf(readText(path.join(wt, 'PIPELINE.md'))), preferences: this.prefs.list(projectId), stage, feature: f.id,
    };
  }

  private async decide(r: Run, p: Pending, f: Feature): Promise<void> {
    const s: ProjectSettings = this.settings.get(r.projectId);
    const ctx = this.deciderContext(f, r.meta.stage || '', r.projectId);
    const qs = p.questions || [];
    const outcomes = await Promise.all(qs.map((q) => this.decider.decide(q, ctx, { autonomy: s.autonomy, votes: s.deciderVotes, model: s.models.decider, escalation: s.models.deciderEscalation }, r.cwd)));
    if (!r.pending.has(p.requestId)) return; // answered by hand meanwhile
    const undecided = outcomes.find((o) => !o.decided);
    if (undecided && !undecided.decided) { this.runs.annotate(r, p.requestId, { deciding: false, advice: undecided.advice }); this.changed(r.projectId); return; }
    const answers: Record<string, string> = {};
    qs.forEach((q, i) => { const o = outcomes[i]; if (o.decided) answers[q.question] = o.choice; });
    qs.forEach((q, i) => {
      const o = outcomes[i];
      if (!o.decided) return;
      this.features.addDecision(f, { runId: r.id, stage: r.meta.stage || '', question: q.question, header: q.header, options: q.options.map((x) => x.label), chosen: o.choice,
        by: 'decider', agreement: o.tally.agreement, category: o.tally.category, source: o.tally.source, rationale: `${o.tally.rationale} (${o.model}, ${Math.round(o.tally.agreement * o.tally.votes)}/${o.tally.votes})` });
    });
    this.runs.respond(r, p.requestId, 'allow', answers, 'decider');
    this.changed(r.projectId);
  }

  /** What the developer answers by hand becomes a preference the decider reads next time. */
  /** 1.5.4: a detached drive records the question it waits on (or clears it): every observer reads the feature. */
  noteWaiting(projectId: string, id: string, w: NonNullable<Feature['waiting']> | null): void {
    const f = this.features.get(projectId, id);
    if (!f || (!w && !f.waiting) || (w && f.waiting?.requestId === w.requestId)) return;
    f.waiting = w;
    this.features.save(f);
    this.changed(projectId);
  }
  private onAnswered(r: Run, p: Pending, behavior: 'allow' | 'deny', answers: Record<string, string>, by: AnsweredBy): void {
    if (r.meta.featureId) { const g = this.features.get(r.projectId, r.meta.featureId); if (g?.waiting?.requestId === p.requestId) this.noteWaiting(r.projectId, g.id, null); }
    if (by !== 'decider' && r.meta.featureId) this.count(r.projectId, r.meta.featureId, (c) => {
      if (p.kind === 'permission') { if (behavior === 'allow') c.permissions.granted += 1; else c.permissions.denied += 1; }
      if (p.at) c.humanWaitMs += Math.max(0, Date.now() - p.at); // a person was waited on, answering it
    });
    if (by === 'decider' || p.kind !== 'question' || behavior !== 'allow' || !r.meta.featureId) return;
    const f = this.features.get(r.projectId, r.meta.featureId);
    // from another process, but the person typed it there (answerRun): on the decision log under this very question
    const typed = by === 'human' || this.human.has(r.projectId, r.meta.featureId, 'answer', { ref: `${r.id}.${p.requestId}` });
    for (const q of p.questions || []) {
      const a = answers[q.question];
      if (!a) continue;
      // only an answer a person typed teaches the decider; one that merely came through a file is listed at CP3
      if (typed) this.prefs.add(r.projectId, { feature: r.meta.featureId, question: q.question, header: q.header, answer: a, kind: 'answer' });
      const origin = by === 'remote' ? 'answered from another process (a host, or a terminal following the run)' : '';
      const did = FeatureStore.newId();
      if (typed && f) this.noteHuman(r.projectId, f, 'answer', did); // under its own id too: what checkIntegrity looks for
      if (f && r.meta.role === 'stage') this.features.addDecision(f, { id: did, runId: r.id, stage: r.meta.stage || '', question: q.question, header: q.header, options: q.options.map((x) => x.label),
        chosen: a, by, ...(typed && by !== 'human' ? { typed: true as const } : {}), agreement: null, category: p.advice?.category || null, source: null, rationale: [origin, p.advice ? `the decider handed it over: ${p.advice.escalated}` : ''].filter(Boolean).join(' — ') });
    }
  }

  /** A run of a feature asked a permission (COH-38: counted, whoever answers it). */
  private onPermission(r: Run): void {
    if (r.meta.featureId && !this.readOnly) this.count(r.projectId, r.meta.featureId, (c) => { c.permissions.asked += 1; });
  }
  /** Updates a feature's counters (COH-38) — never fatal: a count lost is not a transition lost. */
  private count(projectId: string, id: string, fn: (c: NonNullable<Feature['counters']>) => void): void {
    try {
      const f = this.features.get(projectId, id);
      if (!f) return;
      f.counters = f.counters || { permissions: { asked: 0, granted: 0, denied: 0 }, humanWaitMs: 0 };
      fn(f.counters);
      this.features.save(f);
    } catch { /* counting never breaks a run */ }
  }
  /** What a failed run said last: its result, its errors, its stderr — what environmentalCause reads. */
  static failureText(r: Run): string {
    const tail = r.events.slice(-40).map((e) => (e.kind === 'tool_result' && e.error) || e.kind === 'stderr' || e.kind === 'system' ? e.text : e.kind === 'result' ? (e as { text?: string }).text || '' : '').filter(Boolean);
    return [...tail, r.result?.text || ''].join('\n');
  }

  /** `cohorte run --status`: how autonomous a feature's run was (COH-38). */
  autonomy(projectId: string, id: string): AutonomyReport | null {
    const f = this.features.get(projectId, id);
    if (!f) return null;
    const a = autonomyOf(f, this.human.entries(projectId, id), Date.now());
    a.permissions.deniedInBackground = this.deniedInBackground(projectId, id).length; // 1.5.4
    return a;
  }
  /** What the lead last said, for a host that shows the conversation: without its plan block, its end when it is long (the
   *  question comes last). Null: nothing said, or no run to read. */
  leadMessage(f: Feature): string | null {
    const said = f.leadRunId ? this.runs.store?.lastWords(f.projectId, f.leadRunId) : null;
    if (!said) return null;
    const text = stripBlocks(said).replace(/```cohorte-plan[^\n]*\n[\s\S]*$/, '').trim(); // (a block cut before its end is one too)
    if (text.length <= LEAD_MESSAGE) return text || null;
    return `…${text.slice(1 - LEAD_MESSAGE).replace(/^[\uDC00-\uDFFF]/, '')}`;
  }
  /** 1.5.4: the commands the gate denied in a detached drive of this feature (none answered by a person). */
  deniedInBackground(projectId: string, id: string): { at: string; command: string; stage?: string }[] {
    return deniedOf(path.join(path.dirname(this.logDir), 'denied'), projectId, id);
  }

  /**
   * Tells Hameau (optional, hameau.ts) what a feature's session is doing: the run in flight, else the Claude Code
   * session this process was called from (a `cohorte` verb in a session). Fire-and-forget; nothing when Hameau is absent.
   */
  private declare(f: Feature, run?: Run | null): void {
    const last = f.currentRunId || f.stages[f.stages.length - 1]?.runId || f.leadRunId;
    const r = run || (last ? this.runs.get(last) : null);
    // the run in flight, or the one that just ended (a checkpoint opens as a stage ends): that session's mission moves on
    const session = (r && r.sessionId) || process.env.CLAUDE_CODE_SESSION_ID || null;
    const stage = r && r.meta.featureId === f.id ? r.meta.stage || r.meta.role : null;
    declareMission(session, { title: `${f.ticketId} · ${f.title}`, status: missionStatus(f.phase, f.checkpoint, stage), link: f.pr?.url || null });
  }

  /** After a restart nothing is running: a feature that was mid-stage opens CP2 instead of guessing. */
  private recover(): void {
    for (const p of registry.load(this.globalDir)) {
      for (const f of this.features.list(p.id)) {
        if (['provisioning', 'framing'].includes(f.phase)) { this.recoverLead(p.id, f); continue; }
        if (!['autopilot', 'shipping', 'closing', 'freezing', 'merging'].includes(f.phase)) continue;
        if (f.pending && Date.now() - new Date(f.pending.at).getTime() < 120000) continue; // its detached drive is starting
        if (f.yielded && Date.now() - new Date(f.yielded.at).getTime() < 120000) continue; // handed to a fresh drive, which is starting
        if (this.leases.acquire(p.id, f.id, this.by)) continue; // a live process (the UI, a terminal) has its run in flight
        if (f.phase === 'merging' && !f.pending) {
          // audit merging-lost-no-exit: the process that ran `gh pr merge` is gone, and nobody will hear its end.
          // Whether the PR merged is the forge's to say: back to `pr`, where the poll (or `cohorte autopilot`) reads it
          // and closes the ticket — or offers the merge again. Left in `merging`, nothing ever looked at it again
          f.driver = null;
          this.features.phase(f, 'pr');
          this.leases.release(p.id, f.id);
          continue;
        }
        const r = f.currentRunId ? this.runs.get(f.currentRunId) : null;
        if (r && r.status === 'running') { this.leases.release(p.id, f.id); continue; }
        this.reap(f); // audit orphaned-claude-never-reaped: before anything resumes in its worktree
        const approval = f.phase === 'shipping' ? this.shipApproval(f) : null;
        this.keepQuestions(f); // COH-47: what its stage asked survives the restart
        if (approval) { this.shipLater(f, approval); this.leases.release(p.id, f.id); continue; } // COH-41: approved already — ship resumes, no CP2, no new CP3
        // audit stale-pending-after-recover: a ship or a merge the person decided from a terminal that detached, whose
        // background drive never started it: it stays decided and pending, for the next drive (as an approved ship that
        // did not finish) — never a CP2 "restarted" over it, after which the old decision would still be carried out
        if (f.pending && f.phase === Flow.pendingPhase(f.pending.stage) && f.phase !== 'autopilot' && this.human.has(p.id, f.id, Flow.pendingKind(f.pending), { since: f.pending.at })) {
          if (f.driver) { f.driver = null; this.features.save(f); }
          this.leases.release(p.id, f.id);
          continue;
        }
        for (const s of f.stages) if (s.status === 'running') s.status = 'stopped';
        f.currentRunId = null;
        f.driver = null;
        if (this.unfrozen(f)) this.features.phase(f, 'cp1', { kind: 'cp1', reason: 'cohorte restarted while the lead was freezing the spec, which is still a draft — approve again, or answer the lead', openedAt: now() });
        else this.features.phase(f, 'cp2', { kind: 'cp2', reason: 'cohorte restarted while this feature was running — continue to resume', openedAt: now(), cause: 'interrupted' });
        this.leases.release(p.id, f.id);
      }
    }
  }

  /**
   * Audit freezing-recover-loop: the lead's freeze turn was cut short (its driver died, a take-over) and the spec is
   * still a draft. That is CP1's to answer — approve again, as when the lead ends its turn without freezing — never a
   * CP2: its continue only found "the spec is not frozen" again, for ever, and its correct ran a fix on a draft.
   */
  private unfrozen(f: Feature): boolean {
    if (f.phase !== 'freezing') return false;
    const spec = this.specOf(f);
    return !spec || !spec.status || spec.status === 'draft';
  }

  /**
   * COH-41: the CP3 approval behind the feature's last, unfinished ship stage — given after the stage before it ended
   * and at most as the ship started. Null when the ship finished, or no approval of the person is on file for it.
   */
  shipApproval(f: Feature): HumanEntry | null {
    let i = f.stages.length - 1;
    while (i >= 0 && f.stages[i].stage !== 'ship') i -= 1;
    const ship = i >= 0 ? f.stages[i] : null;
    if (!ship || ship.status === 'done') return null;
    let j = i - 1; // a merge of the default branch on the way to the ship (and its checks) is no new thing to approve
    while (j >= 0 && f.stages[j].stage === 'sync') j -= 1;
    const prev = j >= 0 ? f.stages[j] : null;
    const floor = prev?.endedAt ? new Date(prev.endedAt).getTime() - 2000 : 0;
    const ceil = new Date(ship.startedAt).getTime() + 2000;
    const ok = this.human.entries(f.projectId, f.id).filter((e) => e.kind === 'cp3-approve' && new Date(e.at).getTime() >= floor && new Date(e.at).getTime() <= ceil);
    return ok.length ? ok[ok.length - 1] : null;
  }
  /** COH-41: an approved ship that did not finish is left `pending` (as a deferred CP3 approve): the next drive resumes it. */
  private shipLater(f: Feature, approval: HumanEntry): void {
    for (const s of f.stages) if (s.status === 'running') s.status = 'stopped';
    f.currentRunId = null;
    f.driver = null;
    f.pending = { stage: 'ship', at: approval.at, by: approval.by };
    this.features.phase(f, 'shipping');
  }

  /**
   * Audit orphaned-claude-never-reaped: the feature's driver is gone (the caller holds its lease, or a person took it
   * over) — the agents it left running are stopped (Runs.reap: never a run a live process drives).
   */
  private reap(f: Feature): void {
    for (const r of this.runs.forProject(f.projectId)) {
      if (r.meta.featureId !== f.id) continue;
      try { this.runs.reap(r); } catch { /* recovery never fails on a process it could not signal */ }
    }
  }

  /** The process died before CP1: the lead's conversation goes on if it has a session, else the ticket is taken again. */
  private recoverLead(projectId: string, f: Feature): void {
    if (!this.lostDriver(f) || this.leases.acquire(projectId, f.id, this.by)) return;
    this.reap(f); // audit orphaned-claude-never-reaped: the lead of the dead process is not left writing the spec
    const r = f.phase === 'framing' && f.leadRunId ? this.runs.get(f.leadRunId) : null;
    f.driver = null;
    if (r?.sessionId) this.features.phase(f, 'framing', null, 'the process running the lead died mid-turn — reply to the lead to go on');
    else this.features.phase(f, 'failed', null, `the process died before the lead could start — cohorte take ${f.id} starts it again`);
    this.leases.release(projectId, f.id);
  }

  // -------------------------------------------------------------------------------------------------------------
  // Reads

  mustFeature(projectId: string, id: string): Feature {
    const f = this.features.get(projectId, id);
    if (!f) throw new FlowError('unknown feature', 404);
    return f;
  }

  async detail(projectId: string, id: string): Promise<FeatureDetail> {
    const p = this.project(projectId);
    const f = this.mustFeature(p.id, id);
    const spec = this.specOf(f);
    const wt = f.worktree && fs.existsSync(f.worktree) ? f.worktree : null;
    const specText = wt ? readText(path.join(wt, 'specs', `${f.id}.md`)) : '';
    const dod = Flow.dodOf(specText);
    const notes = wt ? readText(path.join(wt, 'specs', 'reports', `${f.id}.notes.md`)) : '';
    const assumptions = Flow.assumptionsOf(notes);
    const rr = wt ? parseReviewReport(readText(path.join(wt, 'specs', 'reports', `${f.id}.md`))) : null;
    let diff: FeatureDetail['diff'] = null;
    if (wt) { try { diff = (await gitinfo.worktreeGit(wt, this.profileOf(p.root).vcs?.default_branch || 'main')).diff; } catch { diff = null; } }
    return { ...f, pipeline: wt && spec ? pipelineOf(wt, spec) : null, ticket: this.ticketOf(p, f.id), review: rr ? { verdict: rr.verdict, findings: rr.findings, deferred: rr.deferred } : null, dod, assumptions, diff };
  }

  inbox(): InboxItem[] {
    const out: InboxItem[] = [];
    const known = registry.load(this.globalDir);
    // a read-only engine also reads the projects it was shown without registering them (remember)
    for (const p of [...known, ...[...this.transient.values()].filter((t) => !known.some((k) => k.id === t.id))]) {
      if (!fs.existsSync(p.root)) continue;
      const name = this.profileOf(p.root).name || path.basename(p.root);
      const base = { projectId: p.id, projectName: name };
      for (const t of this.tracker(p).list()) {
        if (t.status === 'validate') out.push({ ...base, kind: 'cp0', ref: t.id, feature: null, title: t.title, detail: `ticket to validate${t.requester ? ` · ${t.requester}` : ''}`, at: t.updated });
      }
      for (const f of this.features.list(p.id)) {
        const lost = this.lostDriver(f);
        if (lost) out.push({ ...base, kind: 'lost', ref: f.id, feature: f.id, title: f.title, detail: `the process driving it (pid ${lost.pid}) died — cohorte autopilot ${f.id} resumes it`, at: f.updatedAt });
        else if (f.checkpoint) out.push({ ...base, kind: f.checkpoint.kind, ref: f.id, feature: f.id, title: f.title, detail: f.checkpoint.reason, at: f.checkpoint.openedAt });
        else if (f.phase === 'pr' && f.pr) out.push({ ...base, kind: 'pr', ref: f.id, feature: f.id, title: f.title, detail: `PR #${f.pr.number} open${f.pr.checks ? ` · checks ${f.pr.checks}` : ''} — merge it, or tell cohorte to`, at: f.updatedAt });
      }
      const before = out.length;
      for (const r of this.runs.forProject(p.id)) {
        for (const x of r.pending.values()) {
          if (x.deciding) continue;
          out.push({ ...base, kind: x.kind === 'question' ? 'question' : 'permission', ref: r.id, feature: r.meta.featureId || null, title: r.meta.title || r.command,
            detail: x.kind === 'question' ? (x.questions || []).map((q) => q.question).join(' · ') : `${x.tool}: ${x.summary || ''}`, at: r.startedAt });
        }
      }
      // 1.5.4: what a detached drive says it waits on, even when its run's file does not show it (yet)
      for (const f of this.features.list(p.id)) {
        const w = f.waiting;
        if (!w || f.checkpoint || out.slice(before).some((i) => i.kind === 'question' && i.ref === w.runId)) continue;
        out.push({ ...base, kind: 'question', ref: w.runId, feature: f.id, title: f.title, detail: w.what, at: w.at });
      }
    }
    return out.sort((a, b) => b.at.localeCompare(a.at));
  }

  learning(projectId: string): LearningResponse {
    const fs_ = this.features.list(projectId);
    const ds = fs_.flatMap((f) => f.decisions);
    const by = new Map<string, { stage: string; model: string; runs: number; ok: number; costUsd: number }>();
    for (const st of fs_.flatMap((f) => f.stages)) {
      const k = `${st.stage}|${st.model}`;
      const cur = by.get(k) || { stage: st.stage, model: st.model, runs: 0, ok: 0, costUsd: 0 };
      cur.runs += 1; if (st.status === 'done') cur.ok += 1; cur.costUsd += st.costUsd || 0;
      by.set(k, cur);
    }
    return {
      decisions: { total: ds.length, byDecider: ds.filter((d) => d.by === 'decider').length, contested: ds.filter((d) => !!d.contested).length, confirmed: ds.filter((d) => d.confirmed).length },
      preferences: this.prefs.list(projectId, 100000).length,
      stages: [...by.values()].map((x) => ({ ...x, costUsd: Math.round(x.costUsd * 10000) / 10000 })).sort((a, b) => a.stage.localeCompare(b.stage)),
    };
  }

}
