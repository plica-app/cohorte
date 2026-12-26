// The incremental review (COH-37): what a fix round changed, so the review that follows reads that first.
//
// A fix round may leave its work uncommitted, so a commit range cannot say what it did. The flow snapshots the
// worktree's tree (tracked and untracked files, through a throwaway index — the real index is never touched) when a
// fix starts; the review after it diffs that tree against the worktree's tree now, and the previous REVIEW REPORT is
// kept beside it, so the reviewers check each earlier finding is resolved before they look at anything else.

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

/** The worktree's tree, as `git write-tree` would record it with every change staged — or null outside git. */
export function snapshotTree(wt: string): string | null {
  const tmp = path.join(os.tmpdir(), `cohorte-index-${process.pid}-${Date.now()}`);
  const env = { ...process.env, GIT_INDEX_FILE: tmp };
  try {
    const head = spawnSync('git', ['-C', wt, 'read-tree', 'HEAD'], { env, encoding: 'utf8', timeout: 30000 });
    if (head.status !== 0) return null;
    const add = spawnSync('git', ['-C', wt, 'add', '-A', '--', '.'], { env, encoding: 'utf8', timeout: 60000 });
    if (add.status !== 0) return null;
    const w = spawnSync('git', ['-C', wt, 'write-tree'], { env, encoding: 'utf8', timeout: 30000 });
    const t = (w.stdout || '').trim();
    return w.status === 0 && /^[0-9a-f]{40,64}$/.test(t) ? t : null;
  } catch { return null; } finally { try { fs.rmSync(tmp, { force: true }); } catch { /* gone */ } }
}

/**
 * What changed in the worktree since the tree `from` (a snapshotTree), specs/ and .claude/ aside: the files, and the
 * lines added plus removed (a binary file counts for one). Null when git could not say.
 */
export function changedSince(wt: string, from: string): { files: string[]; lines: number } | null {
  const to = snapshotTree(wt);
  if (!to) return null;
  const r = spawnSync('git', ['-C', wt, 'diff', '--numstat', from, to, '--', '.', ':(exclude)specs', ':(exclude).claude'], { encoding: 'utf8', timeout: 60000, maxBuffer: 16 * 1024 * 1024 });
  if (r.status !== 0) return null;
  const files: string[] = []; let lines = 0;
  for (const l of (r.stdout || '').split('\n')) {
    const m = /^(\d+|-)\t(\d+|-)\t(.+)$/.exec(l);
    if (!m) continue;
    files.push(m[3]);
    lines += m[1] === '-' ? 1 : Number(m[1]) + Number(m[2]);
  }
  return { files, lines };
}

export interface RoundFiles { diff: string; previous: string | null; files: number }
/**
 * Writes specs/reports/<id>.round.diff (the fix round's changes, specs/ and .claude/ aside) and keeps the last
 * report as specs/reports/<id>.previous.md. Null when there is nothing to diff against.
 */
export function writeRound(wt: string, id: string, from: string): RoundFiles | null {
  const to = snapshotTree(wt);
  if (!to) return null;
  const r = spawnSync('git', ['-C', wt, 'diff', '--no-color', from, to, '--', '.', ':(exclude)specs', ':(exclude).claude'], { encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) return null;
  const dir = path.join(wt, 'specs', 'reports');
  fs.mkdirSync(dir, { recursive: true });
  const diff = path.join(dir, `${id}.round.diff`);
  fs.writeFileSync(diff, r.stdout || '');
  const report = path.join(dir, `${id}.md`);
  let previous: string | null = null;
  if (fs.existsSync(report)) { previous = path.join(dir, `${id}.previous.md`); fs.copyFileSync(report, previous); }
  const files = ((r.stdout || '').match(/^diff --git /gm) || []).length;
  return { diff: path.relative(wt, diff).split(path.sep).join('/'), previous: previous ? path.relative(wt, previous).split(path.sep).join('/') : null, files };
}

/** The context block of a review that follows a fix round: what to read first, and what still blocks. */
export function incrementalNote(id: string, round: RoundFiles, threshold: 'critical' | 'high' | 'medium'): string {
  const blocks = threshold === 'critical' ? 'CRITICAL and security' : threshold === 'high' ? 'CRITICAL, HIGH and security' : 'CRITICAL, HIGH, MEDIUM and security';
  return [
    `INCREMENTAL REVIEW — this review follows a fix round (see /cohorte-review §Autopilot rounds).`,
    `1. Review FIRST the fix round's own diff: ${round.diff} (${round.files} file${round.files === 1 ? '' : 's'}).`,
    round.previous ? `2. Check each finding of the previous report (${round.previous}) is resolved; one that is not comes back as a finding, same severity.` : '2. No previous report was kept: check the open items of the spec\'s ## Remediation instead.',
    `3. Re-review the rest of the feature diff only for CRITICAL, HIGH and security findings.`,
    `4. Blocking threshold after the first round: only ${blocks} findings block. Anything below goes to ## Deferred ("below the blocking threshold after the first round"), is counted in verdict.json's "parked", never in "severity".`,
    `Feature: ${id}.`,
  ].join('\n');
}
