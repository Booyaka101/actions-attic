/**
 * The capture primitives shared by backfill and incremental: turn API payloads
 * into archive records, walk a created= window while respecting the endpoint's
 * 1,000-result cap, and fetch per-SHA checks and statuses.
 */

import { Api, BudgetExhausted, HttpError } from './api.js';
import { type Archive, type CheckRecord, type JobRecord, type RunRecord, type StatusRecord, type StepRecord, runAttemptKey } from './archive.js';
import { type Month, type Window, formatWindow, monthWindow, splitWindow } from './months.js';

/**
 * GitHub returns at most 1,000 results per search on these filters. `total_count`
 * is itself capped at 2,500 (RUNS_COUNT_CAP), which is still above this, so a
 * window over the search cap still reads as one.
 */
export const SEARCH_CAP = 1000;

export interface Context {
  api: Api;
  archive: Archive;
  owner: string;
  repo: string;
  skipChecks: boolean;
  skipStatuses: boolean;
  withJobs: boolean;
  log: (msg: string) => void;
  warn: (msg: string) => void;
  /** Flipped when statuses 403 on a repo whose token lacks pull access. */
  statusesForbidden: boolean;
  /** Flipped once a 404/410 warning is logged for expired/deleted run jobs. */
  jobsMissingWarned: boolean;
}

export function makeContext(
  init: Omit<Context, 'statusesForbidden' | 'jobsMissingWarned' | 'withJobs'> & { withJobs?: boolean },
): Context {
  return { ...init, withJobs: init.withJobs ?? false, statusesForbidden: false, jobsMissingWarned: false };
}

export function toRunRecord(raw: any): RunRecord {
  return {
    id: raw.id,
    name: raw.name ?? null,
    status: raw.status ?? null,
    conclusion: raw.conclusion ?? null,
    created_at: raw.created_at,
    updated_at: raw.updated_at ?? null,
    run_started_at: raw.run_started_at ?? null,
    head_sha: raw.head_sha,
    head_branch: raw.head_branch ?? null,
    event: raw.event ?? null,
    actor: raw.actor?.login ?? null,
    triggering_actor: raw.triggering_actor?.login ?? null,
    run_number: raw.run_number ?? null,
    run_attempt: raw.run_attempt ?? null,
    workflow_id: raw.workflow_id ?? null,
    path: raw.path ?? null,
    display_title: raw.display_title ?? null,
    html_url: raw.html_url ?? null,
  };
}

export function toCheckRecord(raw: any, headSha: string): CheckRecord {
  return {
    id: raw.id,
    name: raw.name ?? null,
    status: raw.status ?? null,
    conclusion: raw.conclusion ?? null,
    started_at: raw.started_at ?? null,
    completed_at: raw.completed_at ?? null,
    head_sha: raw.head_sha ?? headSha,
    app: raw.app?.slug ?? null,
  };
}

export function toStatusRecord(raw: any, headSha: string): StatusRecord {
  return {
    id: raw.id,
    head_sha: headSha,
    state: raw.state ?? null,
    context: raw.context ?? null,
    description: raw.description ?? null,
    target_url: raw.target_url ?? null,
    created_at: raw.created_at,
    updated_at: raw.updated_at ?? null,
  };
}

export function toStepRecord(raw: any): StepRecord {
  return {
    name: raw.name ?? null,
    status: raw.status ?? null,
    conclusion: raw.conclusion ?? null,
    number: raw.number,
    started_at: raw.started_at ?? null,
    completed_at: raw.completed_at ?? null,
  };
}

export function toJobRecord(raw: any, runId?: number, attempt?: number): JobRecord {
  return {
    id: raw.id,
    run_id: raw.run_id ?? runId,
    run_attempt: raw.run_attempt ?? attempt ?? null,
    node_id: raw.node_id ?? null,
    name: raw.name ?? null,
    status: raw.status ?? null,
    conclusion: raw.conclusion ?? null,
    started_at: raw.started_at ?? null,
    completed_at: raw.completed_at ?? null,
    runner_name: raw.runner_name ?? null,
    runner_group_name: raw.runner_group_name ?? null,
    labels: Array.isArray(raw.labels) ? raw.labels.map(String) : [],
    steps: Array.isArray(raw.steps) ? raw.steps.map(toStepRecord) : [],
  };
}

export interface WindowResult {
  runs: RunRecord[];
  /** Sub-windows actually walked, after any 1,000-cap splits. */
  windows: string[];
  complete: boolean;
  /**
   * Checkpoint: windows finished, plus `range:split` markers so a resume can
   * skip straight past a window it already knows is over the cap.
   */
  progress: Set<string>;
}

/** Persist a batch of runs. Must not resolve until they are safe to forget. */
export type RunSink = (runs: RunRecord[]) => Promise<void>;

export interface CaptureOptions {
  progress?: Set<string>;
  /** Called with each window's runs before that window is checkpointed. */
  store?: RunSink;
  /** Reject an irreducibly capped window instead of returning a partial listing. */
  requireFullListing?: boolean;
}

/**
 * Walk `created=start..end`, halving the window whenever the endpoint reports
 * it would hit the 1,000-result cap. `progress` lets the next invocation pick
 * up mid-month; a window is only recorded there once `store` has accepted its
 * runs, so an interrupted run never checkpoints past data it did not keep.
 */
export async function captureWindow(ctx: Context, window: Window, opts: CaptureOptions = {}): Promise<WindowResult> {
  const runs: RunRecord[] = [];
  const progress = opts.progress ?? new Set<string>();
  const store: RunSink =
    opts.store ??
    (async (batch) => {
      runs.push(...batch);
    });
  const windows: string[] = [];
  let complete = true;
  try {
    await walkWindow(ctx, window, store, windows, progress, opts.requireFullListing ?? false);
  } catch (err) {
    if (!(err instanceof BudgetExhausted)) throw err;
    complete = false;
  }
  return { runs, windows, complete, progress };
}

async function walkWindow(
  ctx: Context,
  window: Window,
  store: RunSink,
  windows: string[],
  progress: Set<string>,
  requireFullListing: boolean,
): Promise<void> {
  const key = formatWindow(window);
  if (progress.has(key)) return; // already captured by an earlier invocation

  if (!progress.has(`${key}:split`)) {
    const { capped, complete } = await drain(ctx, key, store, progress, { requireFullListing });
    if (!capped) {
      if (!complete) {
        ctx.warn(`stopped paginating ${key} early${requireFullListing ? '' : '; it will resume on the next run'}`);
        throw new BudgetExhausted('page cap reached while walking a window');
      }
      clearPagesDone(progress, key);
      windows.push(key);
      progress.add(key);
      return;
    }
    ctx.log(`${key} hits the ${SEARCH_CAP}-result cap; splitting`);
    clearPagesDone(progress, key);
    progress.add(`${key}:split`);
  }

  const halves = splitWindow(window);
  if (!halves) {
    if (requireFullListing) {
      throw new Error(`cannot verify workflow run IDs: ${key} hits GitHub's 1,000-result cap in one second`);
    }
    ctx.warn(
      `${key} has at least ${SEARCH_CAP} runs in one second; ` +
        `GitHub will not return more than ${SEARCH_CAP} for one search, so that second is capped`,
    );
    // Take everything GitHub will still hand over for that second.
    await drain(ctx, key, store, progress, { maxPages: SEARCH_CAP / 100 });
    clearPagesDone(progress, key);
    windows.push(key);
    progress.add(key);
    return;
  }
  for (const half of halves) await walkWindow(ctx, half, store, windows, progress, requireFullListing);
  progress.add(key);
}

/**
 * Page through one window, resuming where the last invocation stopped.
 *
 * The ordering here is the whole point: fetch, then store, then record how far
 * we got. Checkpointing first would let an interrupted run claim pages it never
 * kept, and those runs would never be fetched again.
 */
async function drain(
  ctx: Context,
  key: string,
  store: RunSink,
  progress: Set<string>,
  { maxPages, requireFullListing }: { maxPages?: number; requireFullListing?: boolean },
): Promise<{ capped: boolean; complete: boolean }> {
  const raw: any[] = [];
  let capped = false;
  let lastPage = pagesDone(progress, key);
  let complete = false;
  let failure: unknown = null;

  try {
    const res = await ctx.api.list<any>(
      `/repos/${ctx.owner}/${ctx.repo}/actions/runs`,
      { created: key },
      {
        key: 'workflow_runs',
        sink: raw,
        maxPages,
        requireConsistentTotal: requireFullListing,
        startPage: lastPage + 1,
        onPage: (page) => {
          lastPage = page;
        },
        onFirstPage: (total) => {
          if (total < SEARCH_CAP || maxPages !== undefined) return true;
          capped = true;
          return false;
        },
      },
    );
    complete = res.complete;
  } catch (err) {
    if (!(err instanceof BudgetExhausted)) throw err;
    failure = err;
  }

  // A capped probe is not evidence about the leaf windows it will be split into.
  if (requireFullListing) {
    if (!capped && complete) await store(verifiedWindowRuns(raw, key));
  } else {
    await store(raw.map(toRunRecord));
  }
  setPagesDone(progress, key, lastPage);
  if (failure) throw failure;
  return { capped, complete };
}

function verifiedWindowRuns(raw: any[], key: string): RunRecord[] {
  const [start, end] = key.split('..');
  const first = Date.parse(start);
  const last = Date.parse(end.length === 10 ? `${end}T23:59:59Z` : end);
  const attempts = new Set<string>();
  return raw.map((row) => {
    const created = typeof row?.created_at === 'string' ? Date.parse(row.created_at) : NaN;
    if (!Number.isSafeInteger(row?.id) || row.id < 1 || !(created >= first && created <= last)) {
      throw new Error(`cannot verify workflow run IDs: invalid run ID or timestamp outside ${key}`);
    }
    const attempt = `${row.id}:${row.run_attempt ?? 1}`;
    if (attempts.has(attempt)) {
      throw new Error(`cannot verify workflow run IDs: repeated workflow run attempt ${attempt} in ${key}`);
    }
    attempts.add(attempt);
    return toRunRecord(row);
  });
}

export async function captureMonth(ctx: Context, month: Month, opts: CaptureOptions = {}): Promise<WindowResult> {
  return captureWindow(ctx, monthWindow(month), opts);
}

// Page-level checkpoints live in the same set as window checkpoints, as
// `range@N` meaning pages 1..N of that window are already captured.
function pagesDone(progress: Set<string>, key: string): number {
  for (const entry of progress) {
    if (entry.startsWith(`${key}@`)) return Number(entry.slice(key.length + 1)) || 0;
  }
  return 0;
}

function setPagesDone(progress: Set<string>, key: string, page: number): void {
  clearPagesDone(progress, key);
  progress.add(`${key}@${page}`);
}

function clearPagesDone(progress: Set<string>, key: string): void {
  for (const entry of [...progress]) {
    if (entry.startsWith(`${key}@`)) progress.delete(entry);
  }
}

export interface ShaResult {
  checks: CheckRecord[];
  statuses: StatusRecord[];
  done: string[];
  complete: boolean;
}

/** Fetch check runs and commit statuses for SHAs not already indexed. */
export async function captureShas(ctx: Context, shas: string[]): Promise<ShaResult> {
  const checks: CheckRecord[] = [];
  const statuses: StatusRecord[] = [];
  const done: string[] = [];
  const base = `/repos/${ctx.owner}/${ctx.repo}/commits`;

  for (const sha of shas) {
    if (ctx.api.budgetExhausted()) return { checks, statuses, done, complete: false };
    try {
      if (!ctx.skipChecks) {
        const res = await ctx.api.list<any>(`${base}/${sha}/check-runs`, { filter: 'all' }, { key: 'check_runs' });
        for (const item of res.items) checks.push(toCheckRecord(item, sha));
      }
      if (!ctx.skipStatuses && !ctx.statusesForbidden) {
        try {
          const res = await ctx.api.list<any>(`${base}/${sha}/statuses`, {}, { key: null });
          for (const item of res.items) statuses.push(toStatusRecord(item, sha));
        } catch (err) {
          if (err instanceof HttpError && err.status === 403) {
            ctx.statusesForbidden = true;
            ctx.warn(
              'commit statuses returned 403; this token lacks pull access to statuses. ' +
                'Continuing with runs and checks only. Add `statuses: read` to the workflow permissions to include them.',
            );
          } else throw err;
        }
      }
      done.push(sha);
    } catch (err) {
      if (err instanceof BudgetExhausted) return { checks, statuses, done, complete: false };
      if (err instanceof HttpError && err.status === 404) {
        // The commit is gone (force-pushed branch, deleted fork). Nothing to archive.
        done.push(sha);
        continue;
      }
      throw err;
    }
  }
  return { checks, statuses, done, complete: true };
}

export interface StoreResult {
  runs: number;
  checks: number;
  statuses: number;
  jobs: number;
}

export interface JobTarget {
  runId: number;
  attempt: number;
}

export interface JobResult {
  jobs: JobRecord[];
  done: string[];
  complete: boolean;
}

function warnMissingJobs(ctx: Context, missing: number): void {
  if (missing === 0 || ctx.jobsMissingWarned) return;
  ctx.jobsMissingWarned = true;
  ctx.warn(
    `jobs for ${missing} run attempt${missing === 1 ? '' : 's'} returned 404/410 (already expired or deleted); skipping`,
  );
}

/** Fetch workflow jobs and steps for run attempts not already indexed. */
export async function captureJobs(ctx: Context, targets: JobTarget[]): Promise<JobResult> {
  const jobs: JobRecord[] = [];
  const done: string[] = [];
  let missing = 0;

  for (const { runId, attempt } of targets) {
    if (ctx.api.budgetExhausted()) {
      warnMissingJobs(ctx, missing);
      return { jobs, done, complete: false };
    }
    const key = runAttemptKey(runId, attempt);
    const rawJobs: any[] = [];
    try {
      await ctx.api.list<any>(
        `/repos/${ctx.owner}/${ctx.repo}/actions/runs/${runId}/attempts/${attempt}/jobs`,
        {},
        { key: 'jobs', sink: rawJobs },
      );
      for (const item of rawJobs) jobs.push(toJobRecord(item, runId, attempt));
      done.push(key);
    } catch (err) {
      if (err instanceof BudgetExhausted) {
        // Keep whatever pages landed before the budget hit; leave `key` out of `done` so the next run finishes it.
        for (const item of rawJobs) jobs.push(toJobRecord(item, runId, attempt));
        warnMissingJobs(ctx, missing);
        return { jobs, done, complete: false };
      }
      if (err instanceof HttpError && (err.status === 404 || err.status === 410)) {
        done.push(key);
        missing++;
        continue;
      }
      throw err;
    }
  }
  warnMissingJobs(ctx, missing);
  return { jobs, done, complete: true };
}

/** Persist a batch of runs into a month. Safe to call repeatedly; dedupes. */
export async function storeRuns(ctx: Context, month: Month, runs: RunRecord[]): Promise<number> {
  return ctx.api.withCheckpointBudget(async () => {
    const added = await ctx.archive.add('runs', runs, month);
    for (const run of runs) ctx.archive.noteRunId(run.id);
    return added;
  });
}

async function syncMonthPending<T>(
  ctx: Context,
  month: Month,
  readDone: () => Promise<Set<string>>,
  collectPending: (runs: RunRecord[], known: Set<string>) => T[],
  runBatch: (pending: T[]) => Promise<{ complete: boolean; persist: () => Promise<void> }>,
): Promise<{ complete: boolean }> {
  try {
    const known = await readDone();
    const runs = await ctx.archive.read<RunRecord>('runs', month);
    const pending = collectPending(runs, known);
    if (pending.length === 0) return { complete: true };
    const res = await runBatch(pending);
    await ctx.api.withCheckpointBudget(res.persist);
    return { complete: res.complete };
  } catch (err) {
    // On the branch backend even reading the archive costs a request, so
    // running out part-way through is a checkpoint, not a failure.
    if (!(err instanceof BudgetExhausted)) throw err;
    return { complete: false };
  }
}

/**
 * Fetch and persist checks and statuses for a month's not-yet-indexed commits.
 * Running out of budget reports `complete: false` rather than throwing: on the
 * branch backend even reading the archive costs a request, and a checkpoint is
 * always better than losing the run.
 */
export async function storeShas(ctx: Context, month: Month, added: StoreResult): Promise<{ complete: boolean }> {
  if (ctx.skipChecks && ctx.skipStatuses) return { complete: true };
  return syncMonthPending<string>(
    ctx,
    month,
    () => ctx.archive.shasDone(month),
    (runs, known) => {
      const pending: string[] = [];
      const seen = new Set<string>();
      for (const run of runs) {
        if (!run.head_sha || known.has(run.head_sha) || seen.has(run.head_sha)) continue;
        seen.add(run.head_sha);
        pending.push(run.head_sha);
      }
      return pending;
    },
    async (pending) => {
      ctx.log(`${month}: fetching checks/statuses for ${pending.length} new commit${pending.length === 1 ? '' : 's'}`);
      const res = await captureShas(ctx, pending);
      return {
        complete: res.complete,
        persist: async () => {
          added.checks += await ctx.archive.add('checks', res.checks, month);
          added.statuses += await ctx.archive.add('statuses', res.statuses, month);
          await ctx.archive.markShasDone(month, res.done);
        },
      };
    },
  );
}

/** Fetch and persist workflow jobs/steps for a month's not-yet-indexed run attempts. */
export async function storeJobs(ctx: Context, month: Month, added: StoreResult): Promise<{ complete: boolean }> {
  if (!ctx.withJobs) return { complete: true };
  return syncMonthPending<JobTarget>(
    ctx,
    month,
    () => ctx.archive.jobsDone(month),
    (runs, known) => {
      const pending: JobTarget[] = [];
      const seen = new Set<string>();
      for (const run of runs) {
        const attempt = run.run_attempt ?? 1;
        const key = runAttemptKey(run.id, attempt);
        if (known.has(key) || seen.has(key)) continue;
        seen.add(key);
        pending.push({ runId: run.id, attempt });
      }
      return pending;
    },
    async (pending) => {
      ctx.log(`${month}: fetching jobs for ${pending.length} run attempt${pending.length === 1 ? '' : 's'}`);
      const res = await captureJobs(ctx, pending);
      return {
        complete: res.complete,
        persist: async () => {
          added.jobs += await ctx.archive.add('jobs', res.jobs, month);
          await ctx.archive.markJobsDone(month, res.done);
        },
      };
    },
  );
}

/** Persist a month's runs plus the checks, statuses and (if enabled) jobs for its runs. */
export async function storeMonth(
  ctx: Context,
  month: Month,
  runs: RunRecord[],
): Promise<{ added: StoreResult; complete: boolean }> {
  const added: StoreResult = { runs: 0, checks: 0, statuses: 0, jobs: 0 };
  try {
    added.runs = await storeRuns(ctx, month, runs);
    const shas = await storeShas(ctx, month, added);
    if (!shas.complete) return { added, complete: false };
    const jobs = await storeJobs(ctx, month, added);
    return { added, complete: jobs.complete };
  } catch (err) {
    // On the branch backend even reading the archive costs a request, so
    // running out part-way through is a checkpoint, not a failure. `added` is
    // updated in place, so the counts stay honest.
    if (!(err instanceof BudgetExhausted)) throw err;
    return { added, complete: false };
  }
}

export function addResults(a: StoreResult, b: StoreResult): StoreResult {
  return {
    runs: a.runs + b.runs,
    checks: a.checks + b.checks,
    statuses: a.statuses + b.statuses,
    jobs: a.jobs + b.jobs,
  };
}
