/** Flake statistics over archived runs and jobs. */

import { type JobRecord, type RunRecord, type StepRecord, runAttemptKey } from './archive.js';
import { type Month, monthOf } from './months.js';

export interface FlakeOptions {
  workflow: string;
  since?: Month;
  until?: Month;
  /** Months with fewer decided runs than this cannot be the peak. */
  minRuns?: number;
}

export interface MonthlyFlake {
  month: Month;
  runs: number;
  success: number;
  failure: number;
  rate: number;
}

export interface FlakeReport {
  workflow: string;
  runs: number;
  success: number;
  failure: number;
  rate: number;
  peak: MonthlyFlake | null;
  months: MonthlyFlake[];
  /** Workflow names present in the window, for a useful "no match" message. */
  candidates: string[];
}

export interface JobFlakeEntry {
  job: string;
  runs: number;
  success: number;
  failure: number;
  rate: number;
  peak: MonthlyFlake | null;
  months: MonthlyFlake[];
}

export interface JobFlakeReport {
  workflow: string;
  /** Workflow run attempts matching the workflow in the window (even if jobs are missing). */
  matchedRuns: number;
  /** Total decided job executions across all entries. */
  runs: number;
  jobs: JobFlakeEntry[];
  candidates: string[];
}

export interface StepFlakeEntry {
  job: string;
  step: string;
  runs: number;
  success: number;
  failure: number;
  rate: number;
  p50Seconds: number | null;
  p95Seconds: number | null;
  peak: MonthlyFlake | null;
  months: MonthlyFlake[];
}

export interface StepFlakeReport {
  workflow: string;
  /** Workflow run attempts matching the workflow in the window (even if jobs are missing). */
  matchedRuns: number;
  /** Total decided step executions across all entries. */
  runs: number;
  steps: StepFlakeEntry[];
  candidates: string[];
}

/** Only decided runs/jobs count: cancelled or skipped results are not a flake signal. */
const DECIDED = new Set(['success', 'failure']);

function rate(success: number, failure: number): number {
  const total = success + failure;
  return total === 0 ? 0 : (failure / total) * 100;
}

type MonthlyCounts = Map<Month, { success: number; failure: number }>;

function recordOutcome(monthly: MonthlyCounts, month: Month, conclusion: string): void {
  const bucket = monthly.get(month) ?? { success: 0, failure: 0 };
  if (conclusion === 'success') bucket.success++;
  else bucket.failure++;
  monthly.set(month, bucket);
}

function summarizeMonthly(monthly: MonthlyCounts, minRuns: number): {
  runs: number;
  success: number;
  failure: number;
  rate: number;
  peak: MonthlyFlake | null;
  months: MonthlyFlake[];
} {
  let success = 0;
  let failure = 0;
  const months: MonthlyFlake[] = [...monthly]
    .map(([month, b]) => {
      success += b.success;
      failure += b.failure;
      return {
        month,
        runs: b.success + b.failure,
        success: b.success,
        failure: b.failure,
        rate: rate(b.success, b.failure),
      };
    })
    .sort((a, b) => (a.month < b.month ? -1 : 1));

  let peak: MonthlyFlake | null = null;
  for (const m of months) {
    if (m.runs < minRuns || m.failure === 0) continue;
    if (!peak || m.rate > peak.rate || (m.rate === peak.rate && m.month < peak.month)) peak = m;
  }

  return { runs: success + failure, success, failure, rate: rate(success, failure), peak, months };
}

function scanWorkflowRuns(
  runs: RunRecord[],
  opts: FlakeOptions,
  onMatch: (run: RunRecord, month: Month) => void,
): { canonical: string; candidates: string[] } {
  const candidates = new Set<string>();
  let canonical = opts.workflow;
  for (const run of runs) {
    const month = monthOf(run.created_at);
    if (opts.since && month < opts.since) continue;
    if (opts.until && month > opts.until) continue;
    if (run.name) candidates.add(run.name);
    if (!matches(run, opts.workflow)) continue;
    if (run.name) canonical = run.name;
    onMatch(run, month);
  }
  return { canonical, candidates: [...candidates].sort() };
}

export function computeFlake(runs: RunRecord[], opts: FlakeOptions): FlakeReport {
  const minRuns = opts.minRuns ?? 1;
  const monthly: MonthlyCounts = new Map();
  const { canonical, candidates } = scanWorkflowRuns(runs, opts, (run, month) => {
    const conclusion = run.conclusion ?? '';
    if (DECIDED.has(conclusion)) recordOutcome(monthly, month, conclusion);
  });

  return {
    workflow: canonical,
    ...summarizeMonthly(monthly, minRuns),
    candidates,
  };
}

function matchWorkflowJobs(runs: RunRecord[], jobs: JobRecord[], opts: FlakeOptions) {
  const runMonths = new Map<string, Month>();
  const { canonical, candidates } = scanWorkflowRuns(runs, opts, (run, month) => {
    runMonths.set(runAttemptKey(run.id, run.run_attempt ?? 1), month);
  });
  const matchedJobs = jobs.filter((job) => runMonths.has(runAttemptKey(job.run_id, job.run_attempt ?? 1)));
  const splitByLabels = detectLabelSplits(matchedJobs);
  return { canonical, candidates, runMonths, matchedJobs, splitByLabels };
}

function stepDurationSeconds(step: Pick<StepRecord, 'started_at' | 'completed_at'>): number | null {
  if (!step.started_at || !step.completed_at) return null;
  const start = Date.parse(step.started_at);
  const end = Date.parse(step.completed_at);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return Math.max(0, (end - start) / 1000);
}

function nearestRank(sorted: number[], percentile: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((percentile * sorted.length) / 100) - 1));
  return sorted[index];
}

/**
 * Per-job flake breakdown for one workflow.
 *
 * Joins jobs onto matching runs by `(run_id, run_attempt)` so jobs from other
 * workflows never leak in. If a single run attempt contains multiple jobs with
 * the same `name` and differing runner `labels` (a matrix without `${{ matrix.* }}`
 * in its job name), each label set is split into its own row; identical-label
 * shards under the same name aggregate together without dropping any execution.
 */
export function computeJobFlake(runs: RunRecord[], jobs: JobRecord[], opts: FlakeOptions): JobFlakeReport {
  const minRuns = opts.minRuns ?? 1;
  const { canonical, candidates, runMonths, matchedJobs, splitByLabels } = matchWorkflowJobs(runs, jobs, opts);

  const byJob = new Map<string, MonthlyCounts>();
  let totalDecided = 0;
  for (const job of matchedJobs) {
    const conclusion = job.conclusion ?? '';
    if (!DECIDED.has(conclusion)) continue;
    const month = runMonths.get(runAttemptKey(job.run_id, job.run_attempt ?? 1))!;
    const key = jobBucketKey(job, splitByLabels);
    let monthly = byJob.get(key);
    if (!monthly) {
      monthly = new Map();
      byJob.set(key, monthly);
    }
    recordOutcome(monthly, month, conclusion);
    totalDecided++;
  }

  const entries: JobFlakeEntry[] = [...byJob]
    .map(([job, monthly]) => ({ job, ...summarizeMonthly(monthly, minRuns) }))
    .sort((a, b) => b.rate - a.rate || b.failure - a.failure || b.runs - a.runs || a.job.localeCompare(b.job));

  return {
    workflow: canonical,
    matchedRuns: runMonths.size,
    runs: totalDecided,
    jobs: entries,
    candidates,
  };
}

/**
 * Per-step flake breakdown and p50/p95 step-duration summaries for one workflow.
 *
 * Joins jobs and groups matrix job buckets identically to `computeJobFlake`,
 * counting only decided steps (`success` or `failure`).
 */
export function computeStepFlake(runs: RunRecord[], jobs: JobRecord[], opts: FlakeOptions): StepFlakeReport {
  const minRuns = opts.minRuns ?? 1;
  const { canonical, candidates, runMonths, matchedJobs, splitByLabels } = matchWorkflowJobs(runs, jobs, opts);

  const byStep = new Map<string, Map<string, { monthly: MonthlyCounts; durations: number[] }>>();
  let totalDecided = 0;
  for (const job of matchedJobs) {
    const month = runMonths.get(runAttemptKey(job.run_id, job.run_attempt ?? 1))!;
    const jobName = jobBucketKey(job, splitByLabels);
    let jobSteps = byStep.get(jobName);
    for (const step of job.steps ?? []) {
      const conclusion = step.conclusion ?? '';
      if (!DECIDED.has(conclusion)) continue;
      if (!jobSteps) {
        jobSteps = new Map();
        byStep.set(jobName, jobSteps);
      }
      const stepName = step.name ?? '(unnamed)';
      let bucket = jobSteps.get(stepName);
      if (!bucket) {
        bucket = { monthly: new Map(), durations: [] };
        jobSteps.set(stepName, bucket);
      }
      recordOutcome(bucket.monthly, month, conclusion);
      const sec = stepDurationSeconds(step);
      if (sec !== null) bucket.durations.push(sec);
      totalDecided++;
    }
  }

  const steps: StepFlakeEntry[] = [];
  for (const [jobName, jobSteps] of byStep) {
    for (const [stepName, bucket] of jobSteps) {
      bucket.durations.sort((a, b) => a - b);
      steps.push({
        job: jobName,
        step: stepName,
        ...summarizeMonthly(bucket.monthly, minRuns),
        p50Seconds: nearestRank(bucket.durations, 50),
        p95Seconds: nearestRank(bucket.durations, 95),
      });
    }
  }
  steps.sort(
    (a, b) =>
      b.rate - a.rate ||
      b.failure - a.failure ||
      (b.p95Seconds ?? -1) - (a.p95Seconds ?? -1) ||
      b.runs - a.runs ||
      a.job.localeCompare(b.job) ||
      a.step.localeCompare(b.step),
  );

  return {
    workflow: canonical,
    matchedRuns: runMonths.size,
    runs: totalDecided,
    steps,
    candidates,
  };
}

function detectLabelSplits(jobs: JobRecord[]): Set<string> {
  const perAttemptCounts = new Map<string, number>();
  const splitNames = new Set<string>();
  const labelSigs = new Map<string, Set<string>>();

  for (const job of jobs) {
    const base = job.name ?? '(unnamed)';
    const attemptKey = `${runAttemptKey(job.run_id, job.run_attempt ?? 1)}|${base}`;
    const count = (perAttemptCounts.get(attemptKey) ?? 0) + 1;
    perAttemptCounts.set(attemptKey, count);
    if (count > 1) splitNames.add(base);

    let sigs = labelSigs.get(base);
    if (!sigs) {
      sigs = new Set();
      labelSigs.set(base, sigs);
    }
    sigs.add((job.labels ?? []).join(', '));
  }

  const splitByLabels = new Set<string>();
  for (const name of splitNames) {
    if ((labelSigs.get(name)?.size ?? 0) > 1) splitByLabels.add(name);
  }
  return splitByLabels;
}

function jobBucketKey(job: JobRecord, splitByLabels: Set<string>): string {
  const base = job.name ?? '(unnamed)';
  if (!splitByLabels.has(base)) return base;
  const sig = (job.labels ?? []).join(', ');
  return sig ? `${base} [${sig}]` : base;
}

/** Name match is case-insensitive; a workflow id also selects. */
function matches(run: RunRecord, workflow: string): boolean {
  if (run.name != null && run.name.toLowerCase() === workflow.toLowerCase()) return true;
  return String(run.workflow_id) === workflow;
}

const n = (value: number) => value.toLocaleString('en-US');

export function formatFlake(report: FlakeReport): string {
  const head = `${report.workflow}: ${n(report.runs)} runs, ${n(report.success)} success, ${n(report.failure)} failure`;
  const rateText = `flake rate ${report.rate.toFixed(1)}%`;
  const peak = report.peak ? ` (peak ${report.peak.month} at ${report.peak.rate.toFixed(1)}%)` : '';
  return `${head}, ${rateText}${peak}`;
}

type ColumnAlign = 'left' | 'right';

interface SummaryEntry {
  runs: number;
  success: number;
  failure: number;
  rate: number;
  peak: MonthlyFlake | null;
}

export function formatDuration(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return '-';
  const total = Math.round(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${secs}s`;
  if (minutes > 0) return secs > 0 ? `${minutes}m ${secs}s` : `${minutes}m`;
  return `${secs}s`;
}

function formatAlignedTable(rows: string[][], align: ColumnAlign[]): string {
  const widths = align.map((_, col) => Math.max(...rows.map((r) => r[col].length)));
  const last = align.length - 1;
  return rows
    .map((r) => {
      const cells = r.map((cell, col) => {
        if (col === last && align[col] === 'left') return cell;
        return align[col] === 'right' ? cell.padStart(widths[col]) : cell.padEnd(widths[col]);
      });
      return `  ${cells.join('  ')}`;
    })
    .join('\n');
}

function formatSummaryTable<T extends SummaryEntry>(
  workflow: string,
  noun: string,
  totalRuns: number,
  entries: T[],
  cols: {
    leadHeaders: string[];
    leadValues: (entry: T) => string[];
    extraHeaders?: string[];
    extraValues?: (entry: T) => string[];
  },
): string {
  const header =
    `${workflow}: ${n(entries.length)} ${noun}${entries.length === 1 ? '' : 's'}, ` +
    `${n(totalRuns)} decided ${noun} run${totalRuns === 1 ? '' : 's'}`;
  const extraHeaders = cols.extraHeaders ?? [];
  const headers = [...cols.leadHeaders, 'runs', 'success', 'failure', 'failed', ...extraHeaders, 'peak'];
  const align: ColumnAlign[] = [
    ...cols.leadHeaders.map((): ColumnAlign => 'left'),
    'right',
    'right',
    'right',
    'right',
    ...extraHeaders.map((): ColumnAlign => 'right'),
    'left',
  ];
  const rows = entries.map((entry) => [
    ...cols.leadValues(entry),
    n(entry.runs),
    n(entry.success),
    n(entry.failure),
    `${entry.rate.toFixed(1)}%`,
    ...(cols.extraValues ? cols.extraValues(entry) : []),
    entry.peak ? `${entry.peak.month} (${entry.peak.rate.toFixed(1)}%)` : '-',
  ]);
  return `${header}\n${formatAlignedTable([headers, ...rows], align)}`;
}

export function formatJobFlake(report: JobFlakeReport): string {
  return formatSummaryTable(report.workflow, 'job', report.runs, report.jobs, {
    leadHeaders: ['job'],
    leadValues: (j) => [j.job],
  });
}

export function formatStepFlake(report: StepFlakeReport): string {
  return formatSummaryTable(report.workflow, 'step', report.runs, report.steps, {
    leadHeaders: ['job', 'step'],
    leadValues: (s) => [s.job, s.step],
    extraHeaders: ['p50', 'p95'],
    extraValues: (s) => [formatDuration(s.p50Seconds), formatDuration(s.p95Seconds)],
  });
}
