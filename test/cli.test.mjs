import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { makeFakeGitHub } from './helpers/fake-github.mjs';

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(root, 'bin', 'actions-attic.mjs');
const FIXTURE = join(root, 'test', 'fixtures', 'archive');

async function attic(args, opts = {}) {
  try {
    const { stdout, stderr } = await run(process.execPath, [BIN, ...args], {
      cwd: opts.cwd ?? root,
      env: { ...process.env, GITHUB_TOKEN: opts.token ?? '', PATH: opts.path ?? process.env.PATH },
      maxBuffer: 32 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

test('--help works and names the deadline', async () => {
  const res = await attic(['--help']);
  assert.equal(res.code, 0);
  assert.match(res.stdout, /actions-attic \d+\.\d+\.\d+/);
  assert.match(res.stdout, /2026-10-01/);
  assert.match(res.stdout, /actions-attic sync cli\/cli/);
  assert.match(res.stdout, /--failed/);
  assert.match(res.stdout, /--by-step/);
  assert.match(res.stdout, /--with-jobs/);
});

test('--version prints just the version', async () => {
  const res = await attic(['--version']);
  assert.equal(res.code, 0);
  assert.match(res.stdout.trim(), /^\d+\.\d+\.\d+$/);
});

test('a valueless --version after a command belongs to the command', async () => {
  const res = await attic(['provenance', 'runner-drift', '--version']);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /--version needs a value/);
});

test('no arguments prints help and exits non-zero', async () => {
  const res = await attic([]);
  assert.equal(res.code, 1);
  assert.match(res.stdout, /USAGE/);
});

test('an unknown command is a usage error, not a stack trace', async () => {
  const res = await attic(['frobnicate']);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /unknown command "frobnicate"/);
  assert.doesNotMatch(res.stderr, /at Object\./);
});

test('a bad repository name is rejected before any request', async () => {
  const res = await attic(['sync', 'not-a-repo'], { token: 'x' });
  assert.equal(res.code, 2);
  assert.match(res.stderr, /must look like owner\/name/);
});

test('a bad --months value is rejected with the allowed range', async () => {
  const res = await attic(['sync', 'acme/widget', '--months', '999'], { token: 'x' });
  assert.equal(res.code, 2);
  assert.match(res.stderr, /--months must be an integer between 1 and 120/);
});

test('a missing archive directory explains what to do', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'attic-empty-'));
  try {
    const res = await attic(['stats', '--archive', dir]);
    assert.equal(res.code, 2);
    assert.match(res.stderr, /no archive found/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('flake over the fixture archive prints the documented line', async () => {
  const res = await attic(['flake', 'build-linux', '--since', '2025-09', '--archive', FIXTURE]);
  assert.equal(res.code, 0);
  assert.equal(
    res.stdout.trim(),
    'build-linux: 412 runs, 389 success, 23 failure, flake rate 5.6% (peak 2026-02 at 11.1%)',
  );
});

test('flake on an unknown workflow lists the workflows that are there', async () => {
  const res = await attic(['flake', 'nope', '--archive', FIXTURE]);
  assert.equal(res.code, 1);
  assert.match(res.stdout, /Workflows in this window:\n {2}build-linux\n {2}docs/);
});

test('stats summarises the archive', async () => {
  const res = await attic(['stats', '--archive', FIXTURE]);
  assert.equal(res.code, 0);
  assert.match(res.stdout, /runs\s+454/);
  assert.match(res.stdout, /backfill\s+complete/);
});

test('build writes a SQLite index and reports the counts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'attic-cli-db-'));
  try {
    const res = await attic(['build', '--archive', FIXTURE, '--out', join(dir, 'attic.db'), '--json']);
    assert.equal(res.code, 0);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.runs, 454);
    assert.equal(parsed.checks, 2);
    assert.equal(parsed.statuses, 1);
    assert.doesNotMatch(res.stderr, /ExperimentalWarning/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runs emits JSON lines and reports an empty window', async () => {
  const hit = await attic(['runs', '--archive', FIXTURE, '--since', '2026-05', '--until', '2026-05']);
  assert.equal(hit.code, 0);
  const lines = hit.stdout.trim().split('\n');
  assert.equal(lines.length, 46);
  assert.equal(JSON.parse(lines[0]).name, 'build-linux');

  const miss = await attic(['runs', '--archive', FIXTURE, '--since', '2030-01']);
  assert.equal(miss.code, 1);
  assert.match(miss.stderr, /no runs matched/);
});

test('a missing token is a usage error naming the ways to supply one', async () => {
  // PATH is emptied so the `gh auth token` fallback cannot resolve.
  const res = await attic(['sync', 'acme/widget'], { path: '' });
  assert.equal(res.code, 2);
  assert.match(res.stderr, /no GitHub token found/);
  assert.match(res.stderr, /GITHUB_TOKEN/);
});

test('show-run prints the archived record for a run id', async () => {
  const res = await attic(['show-run', '5000000453', '--archive', FIXTURE]);
  assert.equal(res.code, 0);
  assert.match(res.stdout, /^ {2}id {17}5000000453$/m);
  assert.match(res.stdout, /^ {2}name {15}build-linux$/m);
  assert.match(res.stdout, /^ {2}run_attempt {8}2$/m);
  // The fixture is the archive 1.3.0 wrote, so the schema 2 fields are empty.
  assert.match(res.stdout, /^ {2}path {15}-$/m);
  assert.match(res.stdout, /^ {2}display_title {6}-$/m);
  assert.match(res.stdout, /2 attempts archived: 1, 2/);
});

test('show-run --attempt picks one, and says so when it is not there', async () => {
  const first = await attic(['show-run', '5000000453', '--attempt', '1', '--archive', FIXTURE]);
  assert.equal(first.code, 0);
  assert.match(first.stdout, /^ {2}run_attempt {8}1$/m);

  const missing = await attic(['show-run', '5000000453', '--attempt', '7', '--archive', FIXTURE]);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /run 5000000453 has no attempt 7 in the archive; it holds attempt 1, 2/);
});

test('show-run --json prints the record as stored', async () => {
  const res = await attic(['show-run', '5000000451', '--archive', FIXTURE, '--json']);
  assert.equal(res.code, 0);
  const record = JSON.parse(res.stdout);
  assert.equal(record.id, 5000000451);
  assert.equal(record.html_url, 'https://github.com/acme/widget/actions/runs/5000000451');
  assert.equal(record.path, null);
  assert.equal(record.display_title, null);
});

test('show-run exits 1 on a run id the archive does not hold', async () => {
  const res = await attic(['show-run', '999', '--archive', FIXTURE]);
  assert.equal(res.code, 1);
  assert.match(res.stderr, /run 999 is not in the archive at /);
  assert.doesNotMatch(res.stderr, /at Object\./);
});

test('show-run takes the run URL a provenance pointer names', async () => {
  const url = 'https://github.com/acme/widget/actions/runs/5000000453';
  const bare = await attic(['show-run', url, '--archive', FIXTURE]);
  assert.equal(bare.code, 0);
  assert.match(bare.stdout, /^ {2}run_attempt {8}2$/m);

  const attempt = await attic(['show-run', `${url}/attempts/1`, '--archive', FIXTURE]);
  assert.equal(attempt.code, 0);
  assert.match(attempt.stdout, /^ {2}run_attempt {8}1$/m);

  // An explicit --attempt still wins over the one in the URL.
  const both = await attic(['show-run', `${url}/attempts/1`, '--attempt', '2', '--archive', FIXTURE]);
  assert.equal(both.code, 0);
  assert.match(both.stdout, /^ {2}run_attempt {8}2$/m);
});

test('show-run rejects a URL that is not an Actions run', async () => {
  const res = await attic(['show-run', 'https://github.com/acme/widget/pull/7', '--archive', FIXTURE]);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /is not an Actions run URL/);
});

test('show-run rejects a run id that is not a number', async () => {
  const res = await attic(['show-run', 'abc', '--archive', FIXTURE]);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /run id must be a positive integer, got "abc"/);

  const none = await attic(['show-run', '--archive', FIXTURE]);
  assert.equal(none.code, 2);
  assert.match(none.stderr, /show-run needs a run id/);
});

test('show-run --jobs on a v1 archive reports no archived jobs cleanly', async () => {
  const res = await attic(['show-run', '--jobs', '5000000453', '--archive', FIXTURE]);
  assert.equal(res.code, 0);
  assert.match(res.stdout, /no jobs archived for run 5000000453 attempt 2/);
});

test('show-run --failed without --jobs is a usage error', async () => {
  const res = await attic(['show-run', '5000000453', '--failed', '--archive', FIXTURE]);
  assert.equal(res.code, 2);
  assert.match(res.stderr, /--failed requires --jobs/);
});

test('CLI sync --with-jobs, build, stats, show-run --jobs, and flake --by-job work end to end', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'attic-cli-jobs-'));
  const archiveDir = join(dir, 'attic');
  const now = new Date();
  const ym = now.toISOString().slice(0, 7);
  const runs = Array.from({ length: 8 }, (_, i) => ({
    id: 8800 + i,
    name: 'ci',
    status: 'completed',
    conclusion: i === 0 ? 'failure' : 'success',
    created_at: `${ym}-0${i + 1}T10:00:00Z`,
    updated_at: `${ym}-0${i + 1}T10:02:00Z`,
    run_started_at: `${ym}-0${i + 1}T10:00:00Z`,
    head_sha: String(8800 + i).padStart(40, 'c'),
    head_branch: 'main',
    event: 'push',
    actor: { login: 'octocat' },
    triggering_actor: { login: 'octocat' },
    run_number: i + 1,
    run_attempt: 1,
    workflow_id: 55,
    path: '.github/workflows/ci.yml',
    display_title: `ci #${i + 1}`,
    html_url: `https://github.com/acme/widget/actions/runs/${8800 + i}`,
  }));
  const jobs = {};
  for (let i = 0; i < 8; i++) {
    const day = `${ym}-0${i + 1}`;
    jobs[8800 + i] = [
      {
        id: 99000 + i * 2,
        run_id: 8800 + i,
        run_attempt: 1,
        node_id: `CR_W${i}`,
        name: 'test (windows-2025, 22)',
        status: 'completed',
        conclusion: i === 0 ? 'failure' : 'success',
        started_at: `${day}T10:00:05Z`,
        completed_at: `${day}T10:00:55Z`,
        runner_name: 'GitHub Actions 12',
        runner_group_name: 'GitHub Actions',
        labels: ['windows-2025'],
        steps: [
          {
            name: 'Set up job',
            status: 'completed',
            conclusion: 'success',
            number: 1,
            started_at: `${day}T10:00:05Z`,
            completed_at: `${day}T10:00:07Z`,
          },
          {
            name: 'npm test',
            status: 'completed',
            conclusion: i === 0 ? 'failure' : 'success',
            number: 2,
            started_at: `${day}T10:00:07Z`,
            completed_at: `${day}T10:00:49Z`,
          },
        ],
      },
      {
        id: 99001 + i * 2,
        run_id: 8800 + i,
        run_attempt: 1,
        node_id: `CR_U${i}`,
        name: 'test (ubuntu-24.04, 22)',
        status: 'completed',
        conclusion: 'success',
        started_at: `${day}T10:00:05Z`,
        completed_at: `${day}T10:00:25Z`,
        runner_name: 'GitHub Actions 19',
        runner_group_name: 'GitHub Actions',
        labels: ['ubuntu-24.04'],
        steps: [
          {
            name: 'npm test',
            status: 'completed',
            conclusion: 'success',
            number: 1,
            started_at: `${day}T10:00:06Z`,
            completed_at: `${day}T10:00:24Z`,
          },
        ],
      },
    ];
  }
  const fake = makeFakeGitHub({ runs, jobs });
  const server = createServer((req, res) => {
    const url = `http://127.0.0.1:${server.address().port}${req.url}`;
    Promise.resolve(fake.fetchImpl(url, { method: req.method }))
      .then(async (out) => {
        res.writeHead(out.status, { 'content-type': 'application/json' });
        res.end(Buffer.from(await out.arrayBuffer()));
      })
      .catch((err) => {
        res.writeHead(500);
        res.end(String(err));
      });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const apiUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const synced = await attic(
      ['sync', 'acme/widget', '--with-jobs', '--months', '1', '--no-checks', '--no-statuses', '--archive', archiveDir, '--api', apiUrl],
      { token: 't' },
    );
    assert.equal(synced.code, 0, synced.stderr);
    assert.match(synced.stdout, /8 runs, 0 checks, 0 statuses, 16 jobs new/);

    const built = await attic(['build', '--archive', archiveDir]);
    assert.equal(built.code, 0, built.stderr);
    assert.match(built.stdout, /16 jobs \(24 steps\)/);

    const statsRes = await attic(['stats', '--archive', archiveDir]);
    assert.equal(statsRes.code, 0);
    assert.match(statsRes.stdout, /jobs\s+16/);
    assert.match(statsRes.stdout, /steps\s+24/);

    const flaked = await attic(['flake', '--by-job', 'ci', '--archive', archiveDir]);
    assert.equal(flaked.code, 0, flaked.stderr);
    assert.match(flaked.stdout, /test \(windows-2025, 22\).*12\.5%/);
    assert.match(flaked.stdout, /test \(ubuntu-24\.04, 22\).*0\.0%/);

    const stepFlaked = await attic(['flake', '--by-step', 'ci', '--archive', archiveDir]);
    assert.equal(stepFlaked.code, 0, stepFlaked.stderr);
    assert.match(stepFlaked.stdout, /ci: 3 steps, 24 decided step runs/);
    assert.match(stepFlaked.stdout, /test \(windows-2025, 22\)\s+npm test\s+8\s+7\s+1\s+12\.5%\s+42s\s+42s/);
    assert.match(stepFlaked.stdout, /test \(ubuntu-24\.04, 22\)\s+npm test\s+8\s+8\s+0\s+0\.0%\s+18s\s+18s/);

    const stepFlakedJson = await attic(['flake', '--by-step', 'ci', '--json', '--archive', archiveDir]);
    assert.equal(stepFlakedJson.code, 0, stepFlakedJson.stderr);
    const parsedSteps = JSON.parse(stepFlakedJson.stdout);
    assert.equal(parsedSteps.steps.length, 3);
    assert.equal(parsedSteps.steps[0].step, 'npm test');
    assert.equal(parsedSteps.steps[0].p50Seconds, 42);
    assert.equal(parsedSteps.steps[0].p95Seconds, 42);

    const bothFlakeFlags = await attic(['flake', '--by-job', '--by-step', 'ci', '--archive', archiveDir]);
    assert.equal(bothFlakeFlags.code, 2);
    assert.match(bothFlakeFlags.stderr, /--by-job and --by-step cannot be used together/);

    const missingSteps = await attic(['flake', '--by-step', 'build-linux', '--archive', FIXTURE]);
    assert.equal(missingSteps.code, 1);
    assert.match(missingSteps.stdout, /build-linux: no archived steps in the selected window/);

    const shown = await attic(['show-run', '8800', '--jobs', '--archive', archiveDir]);
    assert.equal(shown.code, 0, shown.stderr);
    assert.match(shown.stdout, /test \(windows-2025, 22\)\s+\[failure\]\s+50s\s+runner: GitHub Actions 12 \(windows-2025\)/);
    assert.match(shown.stdout, /2\. \[failure\] npm test \(42s\)/);

    const shownJson = await attic(['show-run', '8800', '--jobs', '--json', '--archive', archiveDir]);
    assert.equal(shownJson.code, 0);
    const parsedShow = JSON.parse(shownJson.stdout);
    assert.equal(parsedShow.jobs.length, 2);
    assert.equal(parsedShow.jobs[0].steps[1].name, 'npm test');

    const failedOnly = await attic(['show-run', '8800', '--jobs', '--failed', '--archive', archiveDir]);
    assert.equal(failedOnly.code, 0, failedOnly.stderr);
    assert.match(failedOnly.stdout, /test \(windows-2025, 22\)\s+\[failure\]/);
    assert.match(failedOnly.stdout, /2\. \[failure\] npm test \(42s\)/);
    assert.doesNotMatch(failedOnly.stdout, /test \(ubuntu-24\.04, 22\)/);
    assert.doesNotMatch(failedOnly.stdout, /Set up job/);

    const failedOnlyJson = await attic(['show-run', '8800', '--jobs', '--failed', '--json', '--archive', archiveDir]);
    assert.equal(failedOnlyJson.code, 0, failedOnlyJson.stderr);
    const parsedFailed = JSON.parse(failedOnlyJson.stdout);
    assert.equal(parsedFailed.jobs.length, 1);
    assert.equal(parsedFailed.jobs[0].name, 'test (windows-2025, 22)');
    assert.equal(parsedFailed.jobs[0].steps.length, 1);
    assert.equal(parsedFailed.jobs[0].steps[0].name, 'npm test');

    const allGreenFailed = await attic(['show-run', '8801', '--jobs', '--failed', '--archive', archiveDir]);
    assert.equal(allGreenFailed.code, 0, allGreenFailed.stderr);
    assert.match(allGreenFailed.stdout, /no failed jobs in run 8801 attempt 1/);

    const allGreenFailedJson = await attic(['show-run', '8801', '--jobs', '--failed', '--json', '--archive', archiveDir]);
    assert.equal(allGreenFailedJson.code, 0, allGreenFailedJson.stderr);
    assert.equal(JSON.parse(allGreenFailedJson.stdout).jobs.length, 0);
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('show-run --jobs --failed falls back to all steps when a failed job has no failing steps', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'attic-cli-failed-fallback-'));
  const archiveDir = join(dir, 'attic');
  const day = new Date().toISOString().slice(0, 10);
  const runs = [
    {
      id: 9201,
      name: 'ci',
      status: 'completed',
      conclusion: 'failure',
      created_at: `${day}T10:00:00Z`,
      updated_at: `${day}T10:01:00Z`,
      run_started_at: `${day}T10:00:00Z`,
      head_sha: 'c'.repeat(40),
      head_branch: 'main',
      event: 'push',
      actor: { login: 'octocat' },
      triggering_actor: { login: 'octocat' },
      run_number: 1,
      run_attempt: 1,
      workflow_id: 1,
      path: '.github/workflows/ci.yml',
      display_title: 'ci #1',
      html_url: 'https://github.com/acme/widget/actions/runs/9201',
    },
  ];
  const jobs = {
    9201: [
      {
        id: 92010,
        run_id: 9201,
        run_attempt: 1,
        node_id: 'CR_F1',
        name: 'build',
        status: 'completed',
        conclusion: 'failure',
        started_at: `${day}T10:00:05Z`,
        completed_at: `${day}T10:00:25Z`,
        runner_name: 'GitHub Actions 1',
        runner_group_name: 'GitHub Actions',
        labels: ['ubuntu-24.04'],
        steps: [
          {
            name: 'Checkout',
            status: 'completed',
            conclusion: 'success',
            number: 1,
            started_at: `${day}T10:00:05Z`,
            completed_at: `${day}T10:00:08Z`,
          },
          {
            name: 'Post Checkout',
            status: 'completed',
            conclusion: 'skipped',
            number: 2,
            started_at: null,
            completed_at: null,
          },
        ],
      },
      {
        id: 92011,
        run_id: 9201,
        run_attempt: 1,
        node_id: 'CR_P1',
        name: 'lint',
        status: 'completed',
        conclusion: 'success',
        started_at: `${day}T10:00:05Z`,
        completed_at: `${day}T10:00:15Z`,
        runner_name: 'GitHub Actions 2',
        runner_group_name: 'GitHub Actions',
        labels: ['ubuntu-24.04'],
        steps: [
          {
            name: 'Lint',
            status: 'completed',
            conclusion: 'success',
            number: 1,
            started_at: `${day}T10:00:06Z`,
            completed_at: `${day}T10:00:14Z`,
          },
        ],
      },
    ],
  };
  const fake = makeFakeGitHub({ runs, jobs });
  const server = createServer((req, res) => {
    const url = `http://127.0.0.1:${server.address().port}${req.url}`;
    Promise.resolve(fake.fetchImpl(url, { method: req.method }))
      .then(async (out) => {
        res.writeHead(out.status, { 'content-type': 'application/json' });
        res.end(Buffer.from(await out.arrayBuffer()));
      })
      .catch((err) => {
        res.writeHead(500);
        res.end(String(err));
      });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const apiUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const synced = await attic(
      ['sync', 'acme/widget', '--with-jobs', '--months', '1', '--no-checks', '--no-statuses', '--archive', archiveDir, '--api', apiUrl],
      { token: 't' },
    );
    assert.equal(synced.code, 0, synced.stderr);

    const res = await attic(['show-run', '9201', '--jobs', '--failed', '--json', '--archive', archiveDir]);
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.jobs.length, 1);
    assert.equal(parsed.jobs[0].name, 'build');
    assert.deepEqual(
      parsed.jobs[0].steps.map((s) => s.name),
      ['Checkout', 'Post Checkout'],
    );
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('preflight --with-jobs reports job request estimate and appends --with-jobs hint', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'attic-cli-preflight-'));
  const archiveDir = join(dir, 'attic');
  const runs = [
    {
      id: 9101,
      name: 'ci',
      status: 'completed',
      conclusion: 'success',
      created_at: '2025-01-10T10:00:00Z',
      updated_at: '2025-01-10T10:01:00Z',
      run_started_at: '2025-01-10T10:00:00Z',
      head_sha: 'a'.repeat(40),
      head_branch: 'main',
      event: 'push',
      actor: { login: 'octocat' },
      triggering_actor: { login: 'octocat' },
      run_number: 1,
      run_attempt: 1,
      workflow_id: 1,
      path: '.github/workflows/ci.yml',
      display_title: 'ci #1',
      html_url: 'https://github.com/acme/widget/actions/runs/9101',
    },
    {
      id: 9102,
      name: 'ci',
      status: 'completed',
      conclusion: 'success',
      created_at: '2025-01-11T10:00:00Z',
      updated_at: '2025-01-11T10:01:00Z',
      run_started_at: '2025-01-11T10:00:00Z',
      head_sha: 'b'.repeat(40),
      head_branch: 'main',
      event: 'push',
      actor: { login: 'octocat' },
      triggering_actor: { login: 'octocat' },
      run_number: 2,
      run_attempt: 1,
      workflow_id: 1,
      path: '.github/workflows/ci.yml',
      display_title: 'ci #2',
      html_url: 'https://github.com/acme/widget/actions/runs/9102',
    },
  ];
  let fetchImpl = makeFakeGitHub({ runs: [runs[0]] }).fetchImpl;
  const server = createServer((req, res) => {
    const u = new URL(`http://127.0.0.1:${server.address().port}${req.url}`);
    if (u.pathname === '/repos/acme/widget') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ visibility: 'private', private: true, created_at: '2025-01-01T00:00:00Z' }));
      return;
    }
    if (u.pathname === '/repos/acme/widget/actions/permissions/artifact-and-log-retention') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ days: 30, maximum_allowed_days: 400 }));
      return;
    }
    Promise.resolve(fetchImpl(u.href, { method: req.method }))
      .then(async (out) => {
        res.writeHead(out.status, { 'content-type': 'application/json' });
        res.end(Buffer.from(await out.arrayBuffer()));
      })
      .catch((err) => {
        res.writeHead(500);
        res.end(String(err));
      });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const apiUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    // Seed archive with run 9101 (no jobs).
    const synced = await attic(
      ['sync', 'acme/widget', '--months', '36', '--no-checks', '--no-statuses', '--archive', archiveDir, '--api', apiUrl],
      { token: 't' },
    );
    assert.equal(synced.code, 0, synced.stderr);

    // Add run 9102 on the remote so 1 run is archived-missing-jobs and 1 is unarchived.
    fetchImpl = makeFakeGitHub({ runs }).fetchImpl;

    const plain = await attic(
      ['preflight', 'acme/widget', '--with-jobs', '--retention-days', '30', '--archive', archiveDir, '--api', apiUrl],
      { token: 't' },
    );
    assert.equal(plain.code, 0, plain.stderr);
    assert.match(plain.stdout, /job requests estimate: at least 2 API requests \(1 archived missing jobs, 1 unarchived, 0 archived with jobs\)/);
    assert.match(plain.stdout, /Run: actions-attic backfill acme\/widget --archive .* --with-jobs/);

    const asJson = await attic(
      ['preflight', 'acme/widget', '--with-jobs', '--retention-days', '30', '--json', '--archive', archiveDir, '--api', apiUrl],
      { token: 't' },
    );
    assert.equal(asJson.code, 0, asJson.stderr);
    const parsed = JSON.parse(asJson.stdout);
    assert.deepEqual(parsed.jobs, {
      archivedRunsWithJobs: 0,
      archivedRunsMissingJobs: 1,
      unarchivedRuns: 1,
      minJobRequests: 2,
    });

    const withoutJobs = await attic(
      ['preflight', 'acme/widget', '--retention-days', '30', '--json', '--archive', archiveDir, '--api', apiUrl],
      { token: 't' },
    );
    assert.equal(withoutJobs.code, 0, withoutJobs.stderr);
    assert.equal('jobs' in JSON.parse(withoutJobs.stdout), false);
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('keygen and verify complete the offline DSSE attestation loop (and ignore local attic.db)', async () => {
  const { mkdir, readFile, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { computeSnapshotDigest, createSnapshotStatement, signDsseEnvelope, DSSE_IN_TOTO_PAYLOAD_TYPE, DEFAULT_ATTESTATION_PATH, DEFAULT_ATTESTATION_LOG_PATH } = await import('../lib/attestation.js');
  const { gitBlobSha } = await import('../lib/backend.js');
  const { emptyManifest } = await import('../lib/archive.js');

  const dir = await mkdtemp(join(tmpdir(), 'attic-cli-verify-'));
  const keysDir = join(dir, 'keys');
  const archiveDir = join(dir, 'attic');
  try {
    const gen = await attic(['keygen', '--out-dir', keysDir, '--json']);
    assert.equal(gen.code, 0, gen.stderr);
    const keyInfo = JSON.parse(gen.stdout);
    assert.match(keyInfo.keyId, /^sha256:[0-9a-f]{64}$/);

    // Refuses overwrite without --force
    const regenFail = await attic(['keygen', '--out-dir', keysDir]);
    assert.equal(regenFail.code, 2);

    const privPem = await readFile(keyInfo.privateKeyPath, 'utf8');
    await mkdir(join(archiveDir, 'runs'), { recursive: true });
    await mkdir(join(archiveDir, 'attestations'), { recursive: true });

    const manifestTxt = `${JSON.stringify(emptyManifest('acme/widget'), null, 2)}\n`;
    const runsTxt = '{"id":1}\n';
    await writeFile(join(archiveDir, 'manifest.json'), manifestTxt, 'utf8');
    await writeFile(join(archiveDir, 'runs', '2026-12.jsonl'), runsTxt, 'utf8');

    const entries = [
      ['manifest.json', gitBlobSha(manifestTxt)],
      ['runs/2026-12.jsonl', gitBlobSha(runsTxt)],
    ];
    const { digest, entryCount } = computeSnapshotDigest(entries);
    const stmt = createSnapshotStatement({
      repository: 'acme/widget',
      ref: 'refs/attic/archive',
      commitSha: '1'.repeat(40),
      treeSha: '2'.repeat(40),
      parentCommitSha: null,
      snapshotDigest: digest,
      entryCount,
      message: 'attic: test',
      anchoredAt: '2026-12-30T15:00:00Z',
      changed: [],
    });
    const env = signDsseEnvelope(DSSE_IN_TOTO_PAYLOAD_TYPE, JSON.stringify(stmt), privPem, keyInfo.keyId);
    await writeFile(join(archiveDir, DEFAULT_ATTESTATION_PATH), `${JSON.stringify(env, null, 2)}\n`, 'utf8');
    await writeFile(join(archiveDir, DEFAULT_ATTESTATION_LOG_PATH), `${JSON.stringify(env)}\n`, 'utf8');

    // Local SQLite index file must not break offline verification
    await writeFile(join(archiveDir, 'attic.db'), 'sqlite-placeholder', 'utf8');

    const ok = await attic(['verify', '--archive', archiveDir, '--public-key', keyInfo.publicKeyPath, '--history', '--repository', 'acme/widget', '--json']);
    assert.equal(ok.code, 0, ok.stderr || ok.stdout);
    const okJson = JSON.parse(ok.stdout);
    assert.equal(okJson.valid, true);
    assert.equal(okJson.history.count, 1);

    const stats = await attic(['stats', '--archive', archiveDir, '--json']);
    assert.equal(stats.code, 0, stats.stderr);
    const statsJson = JSON.parse(stats.stdout);
    assert.equal(statsJson.attestation.status, 'anchored');
    assert.equal(statsJson.attestation.anchors, 1);

    // Tampering a run file must fail verify with exit code 1
    await writeFile(join(archiveDir, 'runs', '2026-12.jsonl'), '{"id":999}\n', 'utf8');
    const bad = await attic(['verify', '--archive', archiveDir, '--public-key', keyInfo.publicKeyPath]);
    assert.equal(bad.code, 1);
    assert.match(bad.stdout, /^INVALID: archive snapshot digest mismatch/m);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
