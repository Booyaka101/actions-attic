import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Archive } from '../lib/archive.js';
import { FsBackend } from '../lib/backend.js';
import {
  computeFlake,
  computeJobFlake,
  computeStepFlake,
  formatDuration,
  formatFlake,
  formatJobFlake,
  formatStepFlake,
} from '../lib/flake.js';

const FIXTURE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'archive');

async function fixtureRuns() {
  const archive = await Archive.open(await FsBackend.open(FIXTURE), 'acme/widget');
  return archive.readAll('runs');
}

test('flake output matches the documented line exactly', async () => {
  const report = computeFlake(await fixtureRuns(), { workflow: 'build-linux', since: '2025-09' });
  assert.equal(
    formatFlake(report),
    'build-linux: 412 runs, 389 success, 23 failure, flake rate 5.6% (peak 2026-02 at 11.1%)',
  );
});

test('only success and failure count towards the rate', async () => {
  const report = computeFlake(await fixtureRuns(), { workflow: 'build-linux', since: '2025-09' });
  assert.equal(report.runs, report.success + report.failure);
  assert.equal(report.runs, 412);
  assert.equal(report.peak.month, '2026-02');
  assert.equal(report.peak.failure, 4);
  assert.equal(report.peak.runs, 36);
});

test('--since excludes earlier months', async () => {
  const runs = await fixtureRuns();
  const all = computeFlake(runs, { workflow: 'build-linux' });
  const windowed = computeFlake(runs, { workflow: 'build-linux', since: '2025-09' });
  assert.equal(all.runs, windowed.runs + 2, '2025-08 holds two extra decided runs');
});

test('--until excludes later months', async () => {
  const report = computeFlake(await fixtureRuns(), { workflow: 'build-linux', since: '2025-09', until: '2025-09' });
  assert.equal(report.runs, 42);
  assert.equal(report.failure, 4);
  assert.equal(formatFlake(report), 'build-linux: 42 runs, 38 success, 4 failure, flake rate 9.5% (peak 2025-09 at 9.5%)');
});

test('a workflow with no failures reports no peak', async () => {
  const report = computeFlake(await fixtureRuns(), { workflow: 'build-linux', since: '2026-05', until: '2026-05' });
  assert.equal(report.failure, 0);
  assert.equal(report.peak, null);
  assert.equal(formatFlake(report), 'build-linux: 42 runs, 42 success, 0 failure, flake rate 0.0%');
});

test('an unknown workflow reports zero runs and lists what is there', async () => {
  const report = computeFlake(await fixtureRuns(), { workflow: 'nope' });
  assert.equal(report.runs, 0);
  assert.deepEqual(report.candidates, ['build-linux', 'docs']);
});

test('--min-runs keeps a thin month from owning the peak', async () => {
  const runs = [
    { id: 1, name: 'ci', conclusion: 'failure', created_at: '2026-01-02T00:00:00Z', run_attempt: 1 },
    { id: 2, name: 'ci', conclusion: 'success', created_at: '2026-02-02T00:00:00Z', run_attempt: 1 },
    { id: 3, name: 'ci', conclusion: 'failure', created_at: '2026-02-03T00:00:00Z', run_attempt: 1 },
    { id: 4, name: 'ci', conclusion: 'success', created_at: '2026-02-04T00:00:00Z', run_attempt: 1 },
    { id: 5, name: 'ci', conclusion: 'success', created_at: '2026-02-05T00:00:00Z', run_attempt: 1 },
  ];
  assert.equal(computeFlake(runs, { workflow: 'ci' }).peak.month, '2026-01');
  assert.equal(computeFlake(runs, { workflow: 'ci', minRuns: 2 }).peak.month, '2026-02');
});

test('a workflow can also be selected by workflow_id', async () => {
  const report = computeFlake(await fixtureRuns(), { workflow: '111', since: '2025-09' });
  assert.equal(report.runs, 412);
});

test('a workflow name matches case-insensitively and reports its real casing', async () => {
  const runs = [
    { id: 1, name: 'CI', conclusion: 'success', created_at: '2026-01-02T00:00:00Z', run_attempt: 1 },
    { id: 2, name: 'CI', conclusion: 'failure', created_at: '2026-01-03T00:00:00Z', run_attempt: 1 },
  ];
  const report = computeFlake(runs, { workflow: 'ci' });
  assert.equal(report.runs, 2);
  assert.equal(report.workflow, 'CI');
  assert.equal(formatFlake(report), 'CI: 2 runs, 1 success, 1 failure, flake rate 50.0% (peak 2026-01 at 50.0%)');
});

test('computeJobFlake breaks down matrix jobs, ignores undecided jobs, and isolates workflows', () => {
  const runs = Array.from({ length: 8 }, (_, i) => ({
    id: 100 + i,
    name: 'ci',
    conclusion: i === 0 ? 'failure' : 'success',
    created_at: `2026-03-0${i + 1}T10:00:00Z`,
    run_attempt: 1,
  }));
  runs.push({ id: 999, name: 'docs', conclusion: 'failure', created_at: '2026-03-09T10:00:00Z', run_attempt: 1 });

  const jobs = [];
  for (let i = 0; i < 8; i++) {
    jobs.push({
      id: 1000 + i * 2,
      run_id: 100 + i,
      run_attempt: 1,
      name: 'test (windows-2025, 22)',
      conclusion: i === 0 ? 'failure' : 'success',
      labels: ['windows-2025'],
      steps: [],
    });
    jobs.push({
      id: 1001 + i * 2,
      run_id: 100 + i,
      run_attempt: 1,
      name: 'test (ubuntu-24.04, 22)',
      conclusion: 'success',
      labels: ['ubuntu-24.04'],
      steps: [],
    });
  }
  // Undecided job + job from another workflow must not contaminate `ci`.
  jobs.push({ id: 5001, run_id: 100, run_attempt: 1, name: 'test (ubuntu-24.04, 22)', conclusion: 'cancelled', labels: ['ubuntu-24.04'], steps: [] });
  jobs.push({ id: 5002, run_id: 999, run_attempt: 1, name: 'test (ubuntu-24.04, 22)', conclusion: 'failure', labels: ['ubuntu-24.04'], steps: [] });

  const report = computeJobFlake(runs, jobs, { workflow: 'ci' });
  assert.equal(report.matchedRuns, 8);
  assert.equal(report.runs, 16);
  assert.equal(report.jobs[0].job, 'test (windows-2025, 22)');
  assert.equal(report.jobs[0].rate, 12.5);
  assert.equal(report.jobs[1].job, 'test (ubuntu-24.04, 22)');
  assert.equal(report.jobs[1].rate, 0);

  const formatted = formatJobFlake(report);
  assert.match(formatted, /test \(windows-2025, 22\).*12\.5%/);
  assert.match(formatted, /test \(ubuntu-24\.04, 22\).*0\.0%/);
});

test('computeJobFlake splits same-name matrix legs by labels and preserves identical-label shards', () => {
  const runs = [
    { id: 1, name: 'ci', conclusion: 'failure', created_at: '2026-03-01T10:00:00Z', run_attempt: 1 },
    { id: 2, name: 'ci', conclusion: 'success', created_at: '2026-03-02T10:00:00Z', run_attempt: 1 },
  ];
  const jobs = [
    // Two legs in the same attempt share `name: 'test'` with different runner labels.
    { id: 11, run_id: 1, run_attempt: 1, name: 'test', conclusion: 'failure', labels: ['windows-2025'], steps: [] },
    { id: 12, run_id: 1, run_attempt: 1, name: 'test', conclusion: 'success', labels: ['ubuntu-24.04'], steps: [] },
    { id: 21, run_id: 2, run_attempt: 1, name: 'test', conclusion: 'success', labels: ['windows-2025'], steps: [] },
    { id: 22, run_id: 2, run_attempt: 1, name: 'test', conclusion: 'success', labels: ['ubuntu-24.04'], steps: [] },
    // Identical-label shards share `name: 'shard'` and `labels: ['ubuntu-24.04']`: both executions count.
    { id: 13, run_id: 1, run_attempt: 1, name: 'shard', conclusion: 'failure', labels: ['ubuntu-24.04'], steps: [] },
    { id: 14, run_id: 1, run_attempt: 1, name: 'shard', conclusion: 'success', labels: ['ubuntu-24.04'], steps: [] },
    // Single-job-per-run whose runner label upgraded across months stays a single entry.
    { id: 15, run_id: 1, run_attempt: 1, name: 'lint', conclusion: 'success', labels: ['ubuntu-22.04'], steps: [] },
    { id: 25, run_id: 2, run_attempt: 1, name: 'lint', conclusion: 'success', labels: ['ubuntu-24.04'], steps: [] },
  ];

  const report = computeJobFlake(runs, jobs, { workflow: 'ci' });
  const byName = Object.fromEntries(report.jobs.map((j) => [j.job, j]));
  assert.equal(byName['test [windows-2025]'].failure, 1);
  assert.equal(byName['test [windows-2025]'].rate, 50);
  assert.equal(byName['test [ubuntu-24.04]'].failure, 0);
  assert.equal(byName['shard'].runs, 2);
  assert.equal(byName['shard'].failure, 1);
  assert.equal(byName['lint'].runs, 2);
});

function timedStep(name, conclusion, startIso, durationSeconds) {
  const startMs = Date.parse(startIso);
  const completed_at = durationSeconds === null ? null : new Date(startMs + durationSeconds * 1000).toISOString();
  return { name, status: 'completed', conclusion, number: 1, started_at: startIso, completed_at };
}

test('computeStepFlake breaks down steps, joins by runAttemptKey, filters undecided steps, and isolates workflows', () => {
  const runs = [
    { id: 1, name: 'CI', conclusion: 'failure', created_at: '2026-03-01T10:00:00Z', run_attempt: 1 },
    { id: 1, name: 'CI', conclusion: 'success', created_at: '2026-03-01T10:30:00Z', run_attempt: 2 },
    { id: 2, name: 'CI', conclusion: 'success', created_at: '2026-02-15T10:00:00Z', run_attempt: 1 },
    { id: 9, name: 'docs', conclusion: 'failure', created_at: '2026-03-02T10:00:00Z', run_attempt: 1 },
  ];
  const jobs = [
    {
      id: 10,
      run_id: 1,
      run_attempt: 1,
      name: 'build',
      conclusion: 'failure',
      labels: ['ubuntu-24.04'],
      steps: [
        timedStep('Checkout', 'success', '2026-03-01T10:00:00Z', 4),
        timedStep('Test', 'failure', '2026-03-01T10:00:04Z', 72),
        timedStep('Upload', 'skipped', '2026-03-01T10:01:16Z', 1),
        timedStep('Cleanup', 'cancelled', '2026-03-01T10:01:17Z', 2),
        timedStep(null, 'success', '2026-03-01T10:01:19Z', 3),
      ],
    },
    {
      id: 11,
      run_id: 1,
      run_attempt: 2,
      name: 'build',
      conclusion: 'success',
      labels: ['ubuntu-24.04'],
      steps: [
        timedStep('Checkout', 'success', '2026-03-01T10:30:00Z', 6),
        timedStep('Test', 'success', '2026-03-01T10:30:06Z', 60),
        { name: 'Pending', status: 'in_progress', conclusion: null, number: 3, started_at: '2026-03-01T10:31:06Z', completed_at: null },
      ],
    },
    // Run 2 is outside `--since 2026-03`, and run 9 belongs to `docs`.
    {
      id: 12,
      run_id: 2,
      run_attempt: 1,
      name: 'build',
      conclusion: 'success',
      labels: ['ubuntu-24.04'],
      steps: [timedStep('Test', 'failure', '2026-02-15T10:00:00Z', 10)],
    },
    {
      id: 13,
      run_id: 9,
      run_attempt: 1,
      name: 'build',
      conclusion: 'failure',
      labels: ['ubuntu-24.04'],
      steps: [timedStep('Test', 'failure', '2026-03-02T10:00:00Z', 20)],
    },
  ];

  const report = computeStepFlake(runs, jobs, { workflow: 'ci', since: '2026-03' });
  assert.equal(report.workflow, 'CI');
  assert.equal(report.matchedRuns, 2);
  assert.equal(report.runs, 5);
  assert.deepEqual(report.candidates, ['CI', 'docs']);
  assert.deepEqual(
    report.steps.map((s) => ({ job: s.job, step: s.step, runs: s.runs, failure: s.failure, rate: s.rate })),
    [
      { job: 'build', step: 'Test', runs: 2, failure: 1, rate: 50 },
      { job: 'build', step: 'Checkout', runs: 2, failure: 0, rate: 0 },
      { job: 'build', step: '(unnamed)', runs: 1, failure: 0, rate: 0 },
    ],
  );
  assert.equal(report.steps[0].p50Seconds, 60);
  assert.equal(report.steps[0].p95Seconds, 72);
  assert.equal(report.steps[1].p50Seconds, 4);
  assert.equal(report.steps[1].p95Seconds, 6);
});

test('computeStepFlake computes nearest-rank p50/p95, handles single/missing/invalid timestamps, and sorts tie-breakers', () => {
  const runs = Array.from({ length: 20 }, (_, i) => ({
    id: i + 1,
    name: 'ci',
    conclusion: 'success',
    created_at: `2026-04-${String(i + 1).padStart(2, '0')}T00:00:00Z`,
    run_attempt: 1,
  }));

  const jobs = runs.map((run, i) => ({
    id: 100 + i,
    run_id: run.id,
    run_attempt: 1,
    name: 'job-a',
    conclusion: 'success',
    labels: ['ubuntu-24.04'],
    steps: [
      // 20 samples: 1..20s -> nearest-rank p50 = 10, p95 = 19
      timedStep('twenty', 'success', run.created_at, i + 1),
      // Mixed valid + invalid timestamps on first 4 runs: valid = [10, 40], invalid ignored for timing only
      ...(i === 0 ? [timedStep('mixed', 'success', run.created_at, 40)] : []),
      ...(i === 1 ? [timedStep('mixed', 'success', run.created_at, 10)] : []),
      ...(i === 2 ? [{ name: 'mixed', status: 'completed', conclusion: 'success', number: 3, started_at: null, completed_at: '2026-04-03T00:00:10Z' }] : []),
      ...(i === 3 ? [{ name: 'mixed', status: 'completed', conclusion: 'success', number: 4, started_at: '2026-04-04T00:00:20Z', completed_at: '2026-04-04T00:00:10Z' }] : []),
      // Only missing/invalid timestamps -> p50/p95 null
      ...(i === 0 ? [{ name: 'untimed', status: 'completed', conclusion: 'success', number: 5, started_at: 'bad-date', completed_at: '2026-04-01T00:00:05Z' }] : []),
      // Single zero-duration sample -> p50 = 0, p95 = 0 (sorts ahead of untimed null)
      ...(i === 0 ? [timedStep('instant', 'success', run.created_at, 0)] : []),
      // Single non-zero sample -> p50 = 15, p95 = 15
      ...(i === 0 ? [timedStep('single', 'success', run.created_at, 15)] : []),
    ],
  }));

  // Add second job to test job/step alphabetical tie-break when rate, failure, p95, and runs all match.
  jobs.push({
    id: 500,
    run_id: 1,
    run_attempt: 1,
    name: 'job-b',
    conclusion: 'success',
    labels: ['ubuntu-24.04'],
    steps: [timedStep('alpha', 'success', '2026-04-01T00:00:00Z', 15)],
  });

  const report = computeStepFlake(runs, jobs, { workflow: 'ci' });
  const byKey = Object.fromEntries(report.steps.map((s) => [`${s.job}:${s.step}`, s]));

  assert.equal(byKey['job-a:twenty'].p50Seconds, 10);
  assert.equal(byKey['job-a:twenty'].p95Seconds, 19);

  assert.equal(byKey['job-a:mixed'].runs, 4);
  assert.equal(byKey['job-a:mixed'].p50Seconds, 10);
  assert.equal(byKey['job-a:mixed'].p95Seconds, 40);

  assert.equal(byKey['job-a:untimed'].runs, 1);
  assert.equal(byKey['job-a:untimed'].p50Seconds, null);
  assert.equal(byKey['job-a:untimed'].p95Seconds, null);

  assert.equal(byKey['job-a:instant'].p50Seconds, 0);
  assert.equal(byKey['job-a:instant'].p95Seconds, 0);

  assert.equal(byKey['job-a:single'].p50Seconds, 15);
  assert.equal(byKey['job-a:single'].p95Seconds, 15);

  assert.deepEqual(
    report.steps.map((s) => `${s.job}:${s.step}`),
    [
      'job-a:mixed', // 0% fail, p95=40
      'job-a:twenty', // 0% fail, p95=19
      'job-a:single', // 0% fail, p95=15, job-a < job-b
      'job-b:alpha', // 0% fail, p95=15, job-b
      'job-a:instant', // 0% fail, p95=0
      'job-a:untimed', // 0% fail, p95=null (-1)
    ],
  );
});

test('computeStepFlake splits same-name matrix jobs by labels and preserves identical-label shards', () => {
  const runs = [
    { id: 1, name: 'ci', conclusion: 'failure', created_at: '2026-03-01T10:00:00Z', run_attempt: 1 },
    { id: 2, name: 'ci', conclusion: 'success', created_at: '2026-03-02T10:00:00Z', run_attempt: 1 },
  ];
  const jobs = [
    {
      id: 11,
      run_id: 1,
      run_attempt: 1,
      name: 'test',
      conclusion: 'failure',
      labels: ['windows-2025'],
      steps: [timedStep('Run suite', 'failure', '2026-03-01T10:00:00Z', 120)],
    },
    {
      id: 12,
      run_id: 1,
      run_attempt: 1,
      name: 'test',
      conclusion: 'success',
      labels: ['ubuntu-24.04'],
      steps: [timedStep('Run suite', 'success', '2026-03-01T10:00:00Z', 30)],
    },
    {
      id: 21,
      run_id: 2,
      run_attempt: 1,
      name: 'test',
      conclusion: 'success',
      labels: ['windows-2025'],
      steps: [timedStep('Run suite', 'success', '2026-03-02T10:00:00Z', 100)],
    },
    {
      id: 22,
      run_id: 2,
      run_attempt: 1,
      name: 'test',
      conclusion: 'success',
      labels: ['ubuntu-24.04'],
      steps: [timedStep('Run suite', 'success', '2026-03-02T10:00:00Z', 25)],
    },
    {
      id: 13,
      run_id: 1,
      run_attempt: 1,
      name: 'shard',
      conclusion: 'failure',
      labels: ['ubuntu-24.04'],
      steps: [timedStep('Run suite', 'failure', '2026-03-01T10:00:00Z', 50)],
    },
    {
      id: 14,
      run_id: 1,
      run_attempt: 1,
      name: 'shard',
      conclusion: 'success',
      labels: ['ubuntu-24.04'],
      steps: [timedStep('Run suite', 'success', '2026-03-01T10:00:00Z', 40)],
    },
  ];

  const report = computeStepFlake(runs, jobs, { workflow: 'ci' });
  const byJob = Object.fromEntries(report.steps.map((s) => [s.job, s]));
  assert.equal(byJob['test [windows-2025]'].rate, 50);
  assert.equal(byJob['test [windows-2025]'].p50Seconds, 100);
  assert.equal(byJob['test [windows-2025]'].p95Seconds, 120);
  assert.equal(byJob['test [ubuntu-24.04]'].rate, 0);
  assert.equal(byJob['test [ubuntu-24.04]'].p50Seconds, 25);
  assert.equal(byJob['test [ubuntu-24.04]'].p95Seconds, 30);
  assert.equal(byJob['shard'].runs, 2);
  assert.equal(byJob['shard'].failure, 1);
  assert.equal(byJob['shard'].p50Seconds, 40);
  assert.equal(byJob['shard'].p95Seconds, 50);
});

test('formatStepFlake renders aligned columns, concise durations, and peaks without em dashes', () => {
  const report = {
    workflow: 'build-linux',
    matchedRuns: 10,
    runs: 3,
    candidates: ['build-linux'],
    steps: [
      {
        job: 'test',
        step: 'Integration',
        runs: 2,
        success: 1,
        failure: 1,
        rate: 50,
        p50Seconds: 72,
        p95Seconds: 3723,
        peak: { month: '2026-03', runs: 2, success: 1, failure: 1, rate: 50 },
        months: [{ month: '2026-03', runs: 2, success: 1, failure: 1, rate: 50 }],
      },
      {
        job: 'lint',
        step: 'Checkout',
        runs: 1,
        success: 1,
        failure: 0,
        rate: 0,
        p50Seconds: 4,
        p95Seconds: null,
        peak: null,
        months: [],
      },
    ],
  };

  const formatted = formatStepFlake(report);
  assert.equal(formatted.includes('\u2014'), false);
  const lines = formatted.split('\n');
  assert.equal(lines[0], 'build-linux: 2 steps, 3 decided step runs');
  assert.match(lines[1], /^\s{2}job\s+step\s+runs\s+success\s+failure\s+failed\s+p50\s+p95\s+peak$/);
  assert.match(lines[2], /^\s{2}test\s+Integration\s+2\s+1\s+1\s+50\.0%\s+1m 12s\s+1h 2m 3s\s+2026-03 \(50\.0%\)$/);
  assert.match(lines[3], /^\s{2}lint\s+Checkout\s+1\s+1\s+0\s+0\.0%\s+4s\s+-\s+-$/);
});

test('formatDuration formats seconds, minutes, hours, and missing values concisely', () => {
  assert.equal(formatDuration(null), '-');
  assert.equal(formatDuration(-1), '-');
  assert.equal(formatDuration(0), '0s');
  assert.equal(formatDuration(4), '4s');
  assert.equal(formatDuration(60), '1m');
  assert.equal(formatDuration(72), '1m 12s');
  assert.equal(formatDuration(3723), '1h 2m 3s');
});
