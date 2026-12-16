import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Api } from '../lib/api.js';
import { Archive } from '../lib/archive.js';
import { FsBackend, RefBackend } from '../lib/backend.js';
import { toJobRecord } from '../lib/collect.js';
import { buildIndex, indexCounts } from '../lib/index.js';
import { runArchive } from '../lib/run.js';
import { makeGitServer } from './helpers/fake-git.mjs';
import { makeFakeGitHub, makeRuns } from './helpers/fake-github.mjs';

const NOW = new Date('2026-03-20T02:00:00Z');
const quiet = () => {};
const scratch = () => mkdtemp(join(tmpdir(), 'attic-jobs-'));
const apiFor = (fetchImpl, maxRequests = 5000, warn = quiet) =>
  new Api({ token: 't', maxRequests, fetchImpl, log: quiet, warn, sleep: async () => {} });

function makeJob({
  id,
  runId,
  attempt = 1,
  name = 'test (ubuntu-24.04, 22)',
  conclusion = 'success',
  startedAt = '2026-03-10T10:00:00Z',
  completedAt = '2026-03-10T10:00:30Z',
  runnerName = 'GitHub Actions 7',
  labels = ['ubuntu-24.04'],
  steps = [
    {
      name: 'Set up job',
      status: 'completed',
      conclusion: 'success',
      number: 1,
      started_at: '2026-03-10T10:00:00Z',
      completed_at: '2026-03-10T10:00:02Z',
    },
    {
      name: 'npm test',
      status: 'completed',
      conclusion,
      number: 2,
      started_at: '2026-03-10T10:00:02Z',
      completed_at: completedAt,
    },
  ],
}) {
  return {
    id,
    run_id: runId,
    run_attempt: attempt,
    node_id: `CR_${id}`,
    name,
    status: conclusion === null ? 'in_progress' : 'completed',
    conclusion,
    started_at: startedAt,
    completed_at: completedAt,
    runner_name: runnerName,
    runner_group_name: 'GitHub Actions',
    labels,
    steps,
    // Extra GitHub fields that toJobRecord must drop to keep JSONL lean.
    url: `https://api.github.com/repos/acme/widget/actions/jobs/${id}`,
    html_url: `https://github.com/acme/widget/actions/runs/${runId}/job/${id}`,
    check_run_url: `https://api.github.com/repos/acme/widget/check-runs/${id}`,
    run_url: `https://api.github.com/repos/acme/widget/actions/runs/${runId}`,
    head_sha: 'a'.repeat(40),
    head_branch: 'main',
    workflow_name: 'ci',
    runner_id: 7,
    runner_group_id: 0,
  };
}

test('toJobRecord captures required fields and strips unused GitHub URLs and hashes', () => {
  const raw = makeJob({ id: 9001, runId: 100 });
  const record = toJobRecord(raw);
  assert.deepEqual(Object.keys(record).sort(), [
    'completed_at',
    'conclusion',
    'id',
    'labels',
    'name',
    'node_id',
    'run_attempt',
    'run_id',
    'runner_group_name',
    'runner_name',
    'started_at',
    'status',
    'steps',
  ]);
  assert.equal('html_url' in record, false);
  assert.equal('head_sha' in record, false);
  assert.equal(record.steps.length, 2);
});

test('withJobs defaults to false so existing request budgets do not fetch jobs', async () => {
  const dir = await scratch();
  try {
    const runs = makeRuns({ month: '2026-03', count: 3, days: 3 });
    const fake = makeFakeGitHub({
      runs,
      jobs: { [runs[0].id]: [makeJob({ id: 1, runId: runs[0].id })] },
    });
    const summary = await runArchive({
      api: apiFor(fake.fetchImpl),
      backend: await FsBackend.open(dir),
      owner: 'acme',
      repo: 'widget',
      mode: 'backfill',
      months: 1,
      skipChecks: true,
      skipStatuses: true,
      now: NOW,
      log: quiet,
      warn: quiet,
    });
    assert.equal(summary.jobs, 0);
    assert.ok(!fake.state.paths.some((p) => p.includes('/jobs')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('paginates >100 jobs per run attempt, dedupes by id, and indexes into SQLite', async () => {
  const dir = await scratch();
  try {
    const runs = makeRuns({ month: '2026-03', count: 1, days: 1 });
    const manyJobs = Array.from({ length: 130 }, (_, i) =>
      makeJob({ id: 50_000 + i, runId: runs[0].id, name: `matrix-${i}` }),
    );
    const fake = makeFakeGitHub({ runs, jobs: { [runs[0].id]: manyJobs } });

    const summary = await runArchive({
      api: apiFor(fake.fetchImpl),
      backend: await FsBackend.open(dir),
      owner: 'acme',
      repo: 'widget',
      mode: 'backfill',
      months: 1,
      skipChecks: true,
      skipStatuses: true,
      withJobs: true,
      now: NOW,
      log: quiet,
      warn: quiet,
    });

    assert.equal(summary.runs, 1);
    assert.equal(summary.jobs, 130);
    assert.equal(fake.state.paths.filter((p) => p.includes('/jobs')).length, 2);

    const archive = await Archive.open(await FsBackend.open(dir), 'acme/widget');
    assert.equal(await archive.add('jobs', manyJobs.slice(0, 10), '2026-03'), 0, 'duplicate job ids are ignored');
    assert.equal(archive.manifest.counts.jobs, 130);
    assert.equal(await archive.countSteps(), 260);
    assert.equal((await archive.jobsForRun(runs[0].id, 1)).length, 130);

    const dbPath = join(dir, 'attic.db');
    const indexed = buildIndex(dir, dbPath);
    assert.equal(indexed.jobs, 130);
    assert.equal(indexed.steps, 260);
    assert.deepEqual(indexCounts(dbPath), { runs: 1, checks: 0, statuses: 0, jobs: 130, steps: 260 });

    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('jobs', 'steps')").all();
      const idxNames = new Set(idx.map((r) => r.name));
      assert.ok(idxNames.has('jobs_run_id'));
      assert.ok(idxNames.has('jobs_name'));
      assert.ok(idxNames.has('jobs_conclusion'));
      assert.ok(idxNames.has('steps_name'));
      assert.ok(idxNames.has('steps_conclusion'));

      const row = db.prepare('SELECT runner_name, labels_json FROM jobs WHERE id = ?').get(50_000);
      assert.equal(row.runner_name, 'GitHub Actions 7');
      assert.deepEqual(JSON.parse(row.labels_json), ['ubuntu-24.04']);
    } finally {
      db.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('BudgetExhausted mid-month commits partial jobs and jobsDone then resumes without re-requesting', async () => {
  const dir = await scratch();
  try {
    const runs = makeRuns({ month: '2026-03', count: 5, startId: 2000, days: 5 });
    const jobs = Object.fromEntries(
      runs.map((r, i) => [r.id, [makeJob({ id: 7000 + i, runId: r.id, name: `job-${i}` })]]),
    );
    const fake = makeFakeGitHub({ runs, jobs });

    // Budget 3: 1 request for runs list, 2 requests for first 2 runs' jobs -> stops before 3rd run.
    const first = await runArchive({
      api: apiFor(fake.fetchImpl, 3),
      backend: await FsBackend.open(dir),
      owner: 'acme',
      repo: 'widget',
      mode: 'backfill',
      months: 1,
      skipChecks: true,
      skipStatuses: true,
      withJobs: true,
      now: NOW,
      log: quiet,
      warn: quiet,
    });
    assert.equal(first.runs, 5);
    assert.equal(first.jobs, 2);
    assert.equal(first.backfill.finished, false);
    assert.ok(first.checkpoint);

    const midArchive = await Archive.open(await FsBackend.open(dir), 'acme/widget');
    assert.equal(midArchive.manifest.counts.jobs, 2);
    assert.equal((await midArchive.jobsDone('2026-03')).size, 2);

    const pathsBeforeResume = fake.state.paths.length;
    const second = await runArchive({
      api: apiFor(fake.fetchImpl, 10),
      backend: await FsBackend.open(dir),
      owner: 'acme',
      repo: 'widget',
      mode: 'backfill',
      months: 1,
      skipChecks: true,
      skipStatuses: true,
      withJobs: true,
      now: NOW,
      log: quiet,
      warn: quiet,
    });
    assert.equal(second.runs, 0);
    assert.equal(second.jobs, 3);
    assert.equal(second.backfill.finished, true);

    const resumedPaths = fake.state.paths.slice(pathsBeforeResume);
    assert.equal(
      resumedPaths.filter((p) => p.includes('/jobs')).length,
      3,
      'must only request the 3 unfinished run attempts on resume',
    );
    const finalArchive = await Archive.open(await FsBackend.open(dir), 'acme/widget');
    assert.equal(finalArchive.manifest.counts.jobs, 5);
    assert.equal((await finalArchive.jobsDone('2026-03')).size, 5);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('BudgetExhausted mid-pagination saves partial page jobs without marking the attempt done', async () => {
  const dir = await scratch();
  try {
    const runs = makeRuns({ month: '2026-03', count: 1, startId: 3000, days: 1 });
    const manyJobs = Array.from({ length: 140 }, (_, i) =>
      makeJob({ id: 80_000 + i, runId: runs[0].id, name: `job-${i}` }),
    );
    const fake = makeFakeGitHub({ runs, jobs: { [runs[0].id]: manyJobs } });

    // Budget 2: 1 for runs list, 1 for page 1 of jobs -> BudgetExhausted before page 2.
    const first = await runArchive({
      api: apiFor(fake.fetchImpl, 2),
      backend: await FsBackend.open(dir),
      owner: 'acme',
      repo: 'widget',
      mode: 'backfill',
      months: 1,
      skipChecks: true,
      skipStatuses: true,
      withJobs: true,
      now: NOW,
      log: quiet,
      warn: quiet,
    });
    assert.equal(first.jobs, 100);
    assert.equal(first.backfill.finished, false);

    const midArchive = await Archive.open(await FsBackend.open(dir), 'acme/widget');
    assert.equal((await midArchive.jobsDone('2026-03')).size, 0, 'incomplete attempt must stay pending');

    const second = await runArchive({
      api: apiFor(fake.fetchImpl, 10),
      backend: await FsBackend.open(dir),
      owner: 'acme',
      repo: 'widget',
      mode: 'backfill',
      months: 1,
      skipChecks: true,
      skipStatuses: true,
      withJobs: true,
      now: NOW,
      log: quiet,
      warn: quiet,
    });
    assert.equal(second.jobs, 40);
    assert.equal(second.backfill.finished, true);

    const finalArchive = await Archive.open(await FsBackend.open(dir), 'acme/widget');
    assert.equal((await finalArchive.readAll('jobs')).length, 140);
    assert.equal((await finalArchive.jobsDone('2026-03')).size, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('HTTP 404 and 410 on expired run attempts mark jobsDone, warn once, and never retry', async () => {
  const dir = await scratch();
  try {
    const runs = makeRuns({ month: '2026-03', count: 3, startId: 4000, days: 3 });
    const fake = makeFakeGitHub({
      runs,
      jobs: { [runs[1].id]: [makeJob({ id: 9001, runId: runs[1].id })] },
      jobsStatus: { [runs[0].id]: 404, [runs[2].id]: 410 },
    });
    const warnings = [];

    const first = await runArchive({
      api: apiFor(fake.fetchImpl, 100, (m) => warnings.push(m)),
      backend: await FsBackend.open(dir),
      owner: 'acme',
      repo: 'widget',
      mode: 'backfill',
      months: 1,
      skipChecks: true,
      skipStatuses: true,
      withJobs: true,
      now: NOW,
      log: quiet,
      warn: (m) => warnings.push(m),
    });

    assert.equal(first.jobs, 1);
    assert.equal(first.backfill.finished, true);
    assert.equal(warnings.length, 1, `expected a single warning, got: ${warnings.join('\n')}`);
    assert.match(warnings[0], /404\/410/);

    const archive = await Archive.open(await FsBackend.open(dir), 'acme/widget');
    assert.equal((await archive.jobsDone('2026-03')).size, 3);

    const before = fake.state.requests;
    await runArchive({
      api: apiFor(fake.fetchImpl),
      backend: await FsBackend.open(dir),
      owner: 'acme',
      repo: 'widget',
      mode: 'incremental',
      months: 1,
      skipChecks: true,
      skipStatuses: true,
      withJobs: true,
      now: NOW,
      log: quiet,
      warn: (m) => warnings.push(m),
    });
    assert.equal(fake.state.requests - before, 1, 'incremental should only check page 1 of runs, not re-request 404/410 jobs');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('incremental resumes partial jobs on interruption and keeps re-attempts separate', async () => {
  const dir = await scratch();
  try {
    const runs = makeRuns({ month: '2026-03', count: 3, startId: 5000, days: 3 });
    runs[1] = { ...runs[0], run_attempt: 2, updated_at: '2026-03-19T12:00:00Z' };
    const jobs = {
      [`${runs[0].id}:1`]: [makeJob({ id: 9101, runId: runs[0].id, attempt: 1, conclusion: 'failure' })],
      [`${runs[0].id}:2`]: [makeJob({ id: 9102, runId: runs[0].id, attempt: 2, conclusion: 'success' })],
      [`${runs[2].id}:1`]: [makeJob({ id: 9103, runId: runs[2].id, attempt: 1, conclusion: 'success' })],
    };
    const fake = makeFakeGitHub({ runs, jobs });

    // Budget 2: 1 for /actions/runs, 1 for first run attempt's jobs.
    const first = await runArchive({
      api: apiFor(fake.fetchImpl, 2),
      backend: await FsBackend.open(dir),
      owner: 'acme',
      repo: 'widget',
      mode: 'incremental',
      months: 1,
      skipChecks: true,
      skipStatuses: true,
      withJobs: true,
      now: NOW,
      log: quiet,
      warn: quiet,
    });
    assert.equal(first.runs, 3);
    assert.equal(first.jobs, 1);
    assert.equal(first.incremental.complete, false);

    const second = await runArchive({
      api: apiFor(fake.fetchImpl, 10),
      backend: await FsBackend.open(dir),
      owner: 'acme',
      repo: 'widget',
      mode: 'incremental',
      months: 1,
      skipChecks: true,
      skipStatuses: true,
      withJobs: true,
      now: NOW,
      log: quiet,
      warn: quiet,
    });
    assert.equal(second.jobs, 2);
    assert.equal(second.incremental.complete, true);

    const archive = await Archive.open(await FsBackend.open(dir), 'acme/widget');
    assert.equal(archive.manifest.counts.jobs, 3);
    assert.equal((await archive.jobsForRun(runs[0].id, 1))[0].id, 9101);
    assert.equal((await archive.jobsForRun(runs[0].id, 2))[0].id, 9102);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('RefBackend with withJobs converges under tight budgets and matches recount', async () => {
  const runs = makeRuns({ month: '2026-03', count: 4, startId: 6000, days: 4 });
  const jobs = Object.fromEntries(runs.map((r, i) => [r.id, [makeJob({ id: 9200 + i, runId: r.id })]]));
  const git = makeGitServer();
  const gh = makeFakeGitHub({ runs, jobs });
  const fetchImpl = async (url, init) =>
    new URL(url).pathname.includes('/git/') ? git.fetchImpl(url, init) : gh.fetchImpl(url, init);

  let finished = false;
  for (let i = 0; i < 10; i++) {
    const api = apiFor(fetchImpl, 8);
    const backend = await RefBackend.open(api, 'acme', 'widget', 'refs/attic/archive', { warn: quiet });
    const summary = await runArchive({
      api,
      backend,
      owner: 'acme',
      repo: 'widget',
      mode: 'auto',
      months: 1,
      skipChecks: true,
      skipStatuses: true,
      withJobs: true,
      now: NOW,
      log: quiet,
      warn: quiet,
    });
    if (summary.backfill?.finished) {
      finished = true;
      break;
    }
  }
  assert.equal(finished, true, 'RefBackend backfill with jobs should converge');

  const audit = await Archive.open(
    await RefBackend.open(apiFor(fetchImpl, 500), 'acme', 'widget', 'refs/attic/archive'),
    'acme/widget',
  );
  assert.equal(audit.manifest.counts.jobs, 4);
  assert.deepEqual(await audit.recount(), audit.manifest.counts);
});

test('backfill --with-jobs catches up jobs for already-backfilled months', async () => {
  const dir = await scratch();
  try {
    const runs = makeRuns({ month: '2026-03', count: 2, startId: 7000, days: 2 });
    const jobs = Object.fromEntries(runs.map((r, i) => [r.id, [makeJob({ id: 9300 + i, runId: r.id })]]));
    const fake = makeFakeGitHub({ runs, jobs });

    await runArchive({
      api: apiFor(fake.fetchImpl),
      backend: await FsBackend.open(dir),
      owner: 'acme',
      repo: 'widget',
      mode: 'backfill',
      months: 1,
      skipChecks: true,
      skipStatuses: true,
      withJobs: false,
      now: NOW,
      log: quiet,
      warn: quiet,
    });

    const reqsBefore = fake.state.requests;
    const catchup = await runArchive({
      api: apiFor(fake.fetchImpl),
      backend: await FsBackend.open(dir),
      owner: 'acme',
      repo: 'widget',
      mode: 'backfill',
      months: 1,
      skipChecks: true,
      skipStatuses: true,
      withJobs: true,
      now: NOW,
      log: quiet,
      warn: quiet,
    });

    assert.equal(catchup.runs, 0);
    assert.equal(catchup.jobs, 2);
    assert.equal(catchup.message, 'attic: backfill 2026-03 (0 runs, 2 jobs)');
    assert.equal(fake.state.requests - reqsBefore, 2, 'only fetches jobs for the 2 archived runs, no run re-listing');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
