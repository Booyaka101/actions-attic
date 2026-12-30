<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/banner-light.svg" />
  <img alt="actions-attic hero banner" src=".github/assets/banner-dark.svg" width="100%" />
</picture>

<p align="center">
  <a href="#quick-start">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-1-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-1-light.svg" />
      <img alt="Quick Start" src=".github/assets/btn-1-dark.svg" height="34" />
    </picture>
  </a>
  &nbsp;
  <a href="#the-cli">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-2-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-2-light.svg" />
      <img alt="CLI and Modes" src=".github/assets/btn-2-dark.svg" height="34" />
    </picture>
  </a>
  &nbsp;
  <a href="https://github.com/Booyaka101/actions-attic/releases/tag/v1.9.0">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/btn-3-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset=".github/assets/btn-3-light.svg" />
      <img alt="Release v1.9.0" src=".github/assets/btn-3-dark.svg" height="34" />
    </picture>
  </a>
</p>

<p align="center">
  <a href="https://github.com/Booyaka101/actions-attic/actions/workflows/ci.yml"><img alt="CI status" src="https://img.shields.io/github/actions/workflow/status/Booyaka101/actions-attic/ci.yml?branch=main&amp;style=flat-square&amp;label=CI&amp;labelColor=181816&amp;color=1f6f4a" /></a>
  <a href="https://github.com/Booyaka101/actions-attic/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/Booyaka101/actions-attic?style=flat-square&amp;label=release&amp;labelColor=181816&amp;color=c24d2c" /></a>
  <a href="https://www.npmjs.com/package/actions-attic"><img alt="npm version" src="https://img.shields.io/npm/v/actions-attic?style=flat-square&amp;label=npm&amp;labelColor=181816&amp;color=c24d2c" /></a>
  <img alt="Node requirement" src="https://img.shields.io/badge/node-%3E%3D22.5-1f6f4a?style=flat-square&amp;labelColor=181816" />
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-5c5a54?style=flat-square&amp;labelColor=181816" /></a>
</p>

<p align="center">
  <a href="#quick-start">Quick Start</a>
  &nbsp;&middot;&nbsp;
  <a href="#architecture">Architecture</a>
  &nbsp;&middot;&nbsp;
  <a href="#the-cli">The CLI</a>
  &nbsp;&middot;&nbsp;
  <a href="#preflight-and-retention-cutoff">Preflight</a>
  &nbsp;&middot;&nbsp;
  <a href="#provenance">Provenance</a>
  &nbsp;&middot;&nbsp;
  <a href="#telemetry">Telemetry</a>
  &nbsp;&middot;&nbsp;
  <a href="#reference">Reference</a>
</p>

> "Starting October 1, 2026, checks, workflow runs, and statuses will be governed by the same Actions retention setting."
> Until now they "were retained for 400+ days regardless of your retention configuration". "For public repositories, the maximum retention for checks, workflow runs, and statuses is 90 days."
> "Export or archive anything you need to keep beyond your configured retention period, since older checks, workflow runs, and statuses will be automatically removed."
>
> [GitHub Changelog, 27 August 2026](https://github.blog/changelog/2026-08-27-actions-retention-will-cover-checks-workflow-runs-and-statuses/)

GitHub tells you to export. It does not ship an exporter. This is one.

`actions-attic` keeps a permanent, plain-text archive of a repository's workflow runs, check runs, commit statuses, and optionally workflow jobs and steps **inside the repository itself**, on a git ref of its own (`refs/attic/archive`). No hosted service, no database to run, no credentials beyond the token the workflow already has.

<p align="center">
  <img alt="The Action's first run creates the ref and backfills; the next night finds nothing new" src="docs/action.png" width="100%" />
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset=".github/assets/demo-dark.svg" />
    <source media="(prefers-color-scheme: light)" srcset=".github/assets/demo-light.svg" />
    <img alt="actions-attic terminal replay" src=".github/assets/demo-dark.svg" width="100%" />
  </picture>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-dark.svg" width="100%" />
</picture>

## Quick Start

Add this to `.github/workflows/attic.yml`:

```yaml
name: attic
on:
  schedule: [{ cron: '17 3 * * *' }]
  workflow_dispatch:
permissions: { actions: read, checks: read, statuses: read, contents: write }
jobs:
  archive:
    runs-on: ubuntu-latest
    steps:
      - uses: Booyaka101/actions-attic@v1
```

The first run creates `refs/attic/archive` and starts walking history backwards. If it runs out of request budget it commits what it has and resumes the next night. Once history is captured, each run takes seconds and makes no commit when nothing changed.

That ref is deliberately not a branch. It stays out of the branch list, out of a normal `git clone`, out of the pull request base picker, and, importantly, out of `on: push` triggers. A repository with `on: push: branches: ['**']` would otherwise get a CI run every night forever because of us.

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <img alt="The job summary after each run" src="docs/job-summary.png" width="100%" /><br />
      <sub>Job summary after each run</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img alt="Three budget-limited runs backfilling cli/cli" src="docs/backfill.png" width="100%" /><br />
      <sub>Three budget-limited runs backfilling cli/cli</sub>
    </td>
  </tr>
</table>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-dark.svg" width="100%" />
</picture>

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/pipeline-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/pipeline-light.svg" />
  <img alt="actions-attic architecture pipeline" src=".github/assets/pipeline-dark.svg" width="100%" />
</picture>

### What it archives

| Path | Contents |
| --- | --- |
| `runs/YYYY-MM.jsonl` | one line per workflow run **attempt**: `id`, `name`, `status`, `conclusion`, `created_at`, `updated_at`, `run_started_at`, `head_sha`, `head_branch`, `event`, `actor`, `triggering_actor`, `run_number`, `run_attempt`, `workflow_id`, `path`, `display_title`, `html_url` |
| `checks/YYYY-MM.jsonl` | one line per check run: `id`, `name`, `status`, `conclusion`, `started_at`, `completed_at`, `head_sha`, `app` |
| `statuses/YYYY-MM.jsonl` | one line per commit status: `id`, `head_sha`, `state`, `context`, `description`, `target_url`, `created_at`, `updated_at` |
| `jobs/YYYY-MM.jsonl` | one line per workflow job (when `--with-jobs` / `with-jobs: true` is set): `id`, `run_id`, `run_attempt`, `node_id`, `name`, `status`, `conclusion`, `started_at`, `completed_at`, `runner_name`, `runner_group_name`, `labels`, `steps` (`name`, `status`, `conclusion`, `number`, `started_at`, `completed_at`) |
| `shas/YYYY-MM.txt` | commits whose checks and statuses have been fetched, so a resumed run does not refetch them |
| `jobs-done/YYYY-MM.txt` | `run_id:run_attempt` keys whose jobs have been fetched, so an interrupted run does not refetch completed attempts |
| `manifest.json` | `schemaVersion`, `backfillFrontier`, `backfillComplete`, `backfillOldestMonth`, `backfillPartial`, `highestRunId`, `lastRun`, `months`, `counts` |

JSONL, sorted, deduped. A month with no runs gets no file. A run that was re-attempted keeps every attempt as its own record.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-dark.svg" width="100%" />
</picture>

## The CLI

```bash
npm i -g actions-attic     # or: npx actions-attic --help
```

```text
actions-attic sync <owner/repo>          top up new runs, then continue the backfill
actions-attic backfill <owner/repo>      walk history backwards only
actions-attic incremental <owner/repo>   append new runs only
actions-attic pull <owner/repo>          copy an archive ref down into a local directory
actions-attic preflight <owner/repo>     what the retention change will delete, and what is archived
actions-attic provenance <package>       which npm or PyPI versions point provenance at a run, and is it archived
actions-attic show-run <id> [--jobs]     print the archived record (and jobs/steps, or --failed only)
actions-attic build                      build a SQLite index over the archive
actions-attic flake <workflow>           flake rate per workflow, --by-job, or --by-step (with p50/p95)
actions-attic stats                      what the archive currently holds (incl. attestation status)
actions-attic runs                       archived runs as JSON lines
actions-attic keygen                     generate an Ed25519 key pair for DSSE attestations
actions-attic verify                     verify a local archive against its DSSE attestation offline
```

```text
actions-attic keygen --out-dir ./keys
actions-attic verify --archive ./attic --public-key ./keys/attic-attestation.pub --history
```

`keygen` generates an Ed25519 key pair (`attic-attestation.key` for the `attestation-key` Action secret and `attic-attestation.pub` for verification). `verify` runs completely offline against a pulled or local archive, recomputes the canonical SHA-256 snapshot digest (ignoring `attestations/` and local SQLite `attic.db*` index files), checks the DSSE/Ed25519 signature, and with `--history` verifies every anchor in `attestations/anchors.jsonl` and confirms the tail matches `attestations/latest.dsse.json`.

The CLI writes to a directory instead of a ref, so you can archive from your laptop, and `pull` brings an archive the Action wrote back down to read locally. It takes the token from `--token`, `GITHUB_TOKEN`, `GH_TOKEN`, or `gh auth token`.

<table>
  <tr>
    <td width="50%" align="center" valign="top">
      <img alt="Archive, index and read" src="docs/cli.png" width="100%" /><br />
      <sub>Archive, index and read (sync, stats, build, flake, show-run, preflight)</sub>
    </td>
    <td width="50%" align="center" valign="top">
      <img alt="Checking a published package's provenance against the attic" src="docs/provenance.png" width="100%" /><br />
      <sub>Checking npm provenance against the attic</sub>
    </td>
  </tr>
</table>

<details>
<summary><strong>Real output: cli/cli 2-month budget-limited backfill (text)</strong></summary>

Archiving two months of [`cli/cli`](https://github.com/cli/cli), a repository with several thousand runs a month, on a deliberately tiny 30-request budget so the resume path is exercised:

```text
$ npx actions-attic backfill cli/cli --archive ./attic --months 2 --max-requests 30 --no-checks --no-statuses
2026-08-01..2026-08-31 hits the 1000-result cap; splitting
2026-08-01..2026-08-15 hits the 1000-result cap; splitting
2026-08-01..2026-08-07 hits the 1000-result cap; splitting
2026-08-16..2026-08-31 hits the 1000-result cap; splitting
2026-08-16..2026-08-23 hits the 1000-result cap; splitting
stopping inside 2026-08; the next run resumes at the windows still outstanding
max-requests ceiling reached after 30 requests; saving progress now
attic: backfill 2026-08 in progress (2,612 runs)
wrote 2 files to ./attic (2,612 runs, 0 checks, 0 statuses new)
30 API requests used
checkpointed: reached the max-requests ceiling of 30

$ npx actions-attic backfill cli/cli --archive ./attic --months 2 --max-requests 30 --no-checks --no-statuses
2026-07-01..2026-07-31 hits the 1000-result cap; splitting
2026-07-01..2026-07-15 hits the 1000-result cap; splitting
stopping inside 2026-07; the next run resumes at the windows still outstanding
max-requests ceiling reached after 30 requests; saving progress now
attic: backfill 2026-08 (2,437 runs)
wrote 3 files to ./attic (2,437 runs, 0 checks, 0 statuses new)
30 API requests used
backfill frontier at 2026-08-01; run again to continue
checkpointed: reached the max-requests ceiling of 30

$ npx actions-attic backfill cli/cli --archive ./attic --months 2 --max-requests 30 --no-checks --no-statuses
2026-07-16..2026-07-31 hits the 1000-result cap; splitting
attic: backfill 2026-07 (2,101 runs)
wrote 2 files to ./attic (2,101 runs, 0 checks, 0 statuses new)
25 API requests used
backfill complete

$ npx actions-attic flake "Unit and Integration Tests" --since 2026-07 --until 2026-07 --archive ./attic
Unit and Integration Tests: 272 runs, 266 success, 6 failure, flake rate 2.2% (peak 2026-07 at 2.2%)
```

85 requests, 7,148 runs, no duplicates. The archived counts match what the API reported for the same windows exactly: 3,133 for July and 4,015 for August. That was before GitHub capped `total_count` at 2,500, so a single query for either month now reads 2,500. The `flake` line is checked against the live API for the same window too, where `status=success` reports 266 and `status=failure` reports 6.

`flake` counts only runs that concluded `success` or `failure`; cancelled, skipped and still-running runs are not flake signal. The peak is the worst month by failure rate.

</details>

<details>
<summary><strong>Real output: archive, index, and read Booyaka101/runner-drift (text)</strong></summary>

```text
$ npx actions-attic sync Booyaka101/runner-drift --with-jobs --months 4 --archive ./scratch/shots-attic
backfilling 2026-12
2026-12: fetching checks/statuses for 1 new commit
2026-12: fetching jobs for 7 run attempts
backfilling 2026-11
2026-11: fetching checks/statuses for 1 new commit
2026-11: fetching jobs for 13 run attempts
backfilling 2026-10
2026-10: fetching checks/statuses for 3 new commits
2026-10: fetching jobs for 25 run attempts
backfilling 2026-09
2026-09: fetching checks/statuses for 23 new commits
2026-09: fetching jobs for 76 run attempts
attic: backfill 2026-09..2026-12 (121 runs, 432 jobs)
wrote 21 files to ./scratch/shots-attic (121 runs, 463 checks, 0 statuses, 432 jobs new)
184 API requests used
backfill complete

$ npx actions-attic stats --archive ./scratch/shots-attic
  repository       Booyaka101/runner-drift
  archive          ./scratch/shots-attic
  months           2026-09 .. 2026-12  (4)
  runs             121
  checks           463
  statuses         0
  jobs             432
  steps            4,076
  highest run id   49531807607
  backfill         complete
  last change      2026-12-16T15:55:33.944Z
  schema           v3

$ npx actions-attic build --archive ./scratch/shots-attic
indexed 121 runs, 463 checks, 0 statuses, 432 jobs (4,076 steps) across 4 months into ./scratch/shots-attic/attic.db

$ npx actions-attic flake ci --by-job --archive ./scratch/shots-attic
ci: 8 jobs, 320 decided job runs
  job                  runs  success  failure  failed  peak
  test (macos-15)        44       42        2    4.5%  2026-09 (6.7%)
  test (ubuntu-24.04)    44       42        2    4.5%  2026-09 (6.7%)
  test (windows-2025)    44       42        2    4.5%  2026-09 (6.7%)
  guard                  44       44        0    0.0%  -
  live                   44       44        0    0.0%  -
  runners                42       42        0    0.0%  -
  actions                31       31        0    0.0%  -
  migration              27       27        0    0.0%  -

$ npx actions-attic flake ci --by-step --archive ./scratch/shots-attic
ci: 80 steps, 3,033 decided step runs
  job                  step                                                                runs  success  failure  failed  p50  p95  peak
  test (windows-2025)  Run node --test                                                       44       42        2    4.5%   4s   6s  2026-09 (6.7%)
  test (macos-15)      Run node --test                                                       44       42        2    4.5%   2s   4s  2026-09 (6.7%)
  test (ubuntu-24.04)  Run node --test                                                       44       42        2    4.5%   2s   3s  2026-09 (6.7%)
  test (windows-2025)  Runner image drift (composite action, local tarball)                  40       40        0    0.0%   8s  20s  -
  test (windows-2025)  Runner image drift (published action, self-hosted case)               25       25        0    0.0%   2s  12s  -
  test (windows-2025)  Run actions/checkout@v7                                               44       44        0    0.0%   6s  11s  -
  ...

$ npx actions-attic show-run 35512957109 --jobs --failed --archive ./scratch/shots-attic
  id                 35512957109
  name               ci
  status             completed
  conclusion         failure
  created_at         2026-09-20T13:15:16Z
  updated_at         2026-09-20T13:15:41Z
  run_started_at     2026-09-20T13:15:16Z
  head_sha           a6f73864e6d8b734385d43311ab51e98621859ff
  head_branch        floating-label-migrations
  event              pull_request
  actor              Booyaka101
  triggering_actor   Booyaka101
  run_number         49
  run_attempt        1
  workflow_id        327495873
  path               .github/workflows/ci.yml
  display_title      1.4.0: the ubuntu-latest migration lane
  html_url           https://github.com/Booyaka101/runner-drift/actions/runs/35512957109

  3 jobs:
    test (ubuntu-24.04)  [failure]  6s  runner: GitHub Actions 1000013946 (ubuntu-24.04)
      4. [failure] Run node --test (2s)
    test (windows-2025)  [failure]  21s  runner: GitHub Actions 1000013951 (windows-2025)
      4. [failure] Run node --test (5s)
    test (macos-15)  [failure]  9s  runner: GitHub Actions 1000013944 (macos-15)
      4. [failure] Run node --test (3s)

$ npx actions-attic preflight Booyaka101/runner-drift --with-jobs --retention-days 5 --archive ./scratch/shots-attic
fetching checks/statuses for 26 commits not yet in the archive
retention window: 5 days (--retention-days)
from 2026-10-01, records created before 2026-12-11T15:55:46Z are deleted
at risk: 168 runs, 655 check runs, 0 statuses
already archived: 119 runs, 453 check runs, 0 statuses
job requests estimate: at least 49 API requests (0 archived missing jobs, 49 unarchived, 119 archived with jobs)
Unarchived and at risk: 49 runs, 202 check runs, 0 statuses. Run: actions-attic backfill Booyaka101/runner-drift --archive ./scratch/shots-attic --with-jobs
```

`pull` does the same for an archive the Action already wrote to a ref, so you never have to remember a refspec.

</details>

<details>
<summary><strong>Archiving jobs, matrix flake rates, and step timings</strong></summary>

Pass `--with-jobs` (or `with-jobs: true` in the Action) to also archive per-job metadata, runner labels, and step timings (`1+` API call per run attempt, so it defaults to off). Interrupted runs checkpoint both `jobs/` and `jobs-done/`, and expired runs returning `404`/`410` are marked checked so they never stall a backfill.

A real run against this repository (`Booyaka101/actions-attic`):

```text
$ actions-attic sync Booyaka101/actions-attic --with-jobs --months 3 --archive ./attic
backfilling 2026-12
2026-12: fetching checks/statuses for 2 new commits
2026-12: fetching jobs for 2 run attempts
backfilling 2026-11
2026-11: fetching checks/statuses for 4 new commits
2026-11: fetching jobs for 4 run attempts
backfilling 2026-10
attic: backfill 2026-10..2026-12 (6 runs, 36 jobs)
wrote 11 files to ./attic (6 runs, 36 checks, 0 statuses, 36 jobs new)
21 API requests used
backfill complete

$ actions-attic build --archive ./attic
indexed 6 runs, 36 checks, 0 statuses, 36 jobs (300 steps) across 2 months into ./attic/attic.db

$ actions-attic flake ci --by-job --archive ./attic
ci: 6 jobs, 36 decided job runs
  job                          runs  success  failure  failed  peak
  dist-is-current                 6        6        0    0.0%  -
  pack                            6        6        0    0.0%  -
  test (ubuntu-latest, 22.x)      6        6        0    0.0%  -
  test (ubuntu-latest, 24.x)      6        6        0    0.0%  -
  test (windows-latest, 22.x)     6        6        0    0.0%  -
  test (windows-latest, 24.x)     6        6        0    0.0%  -
```

`flake --by-job` joins jobs to runs by `(run_id, run_attempt)` so jobs from other workflows never leak in, ignores cancelled/skipped jobs, and splits same-name matrix legs by runner labels whenever a single attempt has multiple jobs sharing a name. `flake --by-step` uses the same join and matrix splitting to report per-step failure rates alongside nearest-rank `p50` and `p95` step durations, and cannot be combined with `--by-job`.

</details>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-dark.svg" width="100%" />
</picture>

## Preflight and Retention Cutoff

`preflight` resolves the retention window (an explicit `--retention-days`, else the repository's own retention setting, else GitHub's 90-day platform default), counts remote runs, check runs and commit statuses created before the cutoff, and reports how many are not in the attic yet. With `--fail-on-unarchived` it exits 1 while anything is unprotected, so it works as a scheduled gate; `--json` prints the structured result and nothing else.

```diff
- at risk: 14 runs, 112 check runs, 0 statuses
- already archived: 0 runs, 0 check runs, 0 statuses
- Unarchived and at risk: 14 runs, 112 check runs, 0 statuses. (exit 1)
+ at risk: 14 runs, 112 check runs, 0 statuses
+ already archived: 14 runs, 112 check runs, 0 statuses
+ Nothing at risk. 126 records already in the attic. (exit 0)
```

The Action runs it on a schedule with `mode: preflight`:

```yaml
      - uses: Booyaka101/actions-attic@v1
        with:
          mode: preflight
          verify-runs: true
          fail-on-unarchived: true
```

<details>
<summary><strong>Preflight sessions, run-ID verification, and CircleCI commit statuses</strong></summary>

A real session against [`Booyaka101/rimpatch`](https://github.com/Booyaka101/rimpatch), using `--retention-days 5` so its young history has something at risk:

```text
$ npx actions-attic preflight Booyaka101/rimpatch --retention-days 5 --fail-on-unarchived
Booyaka101/rimpatch has no archive at refs/attic/archive yet
fetching checks/statuses for 7 commits not yet in the archive
retention window: 5 days (--retention-days)
from 2026-10-01, records created before 2026-08-25T01:10:19Z are deleted
at risk: 14 runs, 112 check runs, 0 statuses
already archived: 0 runs, 0 check runs, 0 statuses
Unarchived and at risk: 14 runs, 112 check runs, 0 statuses. Run: actions-attic backfill Booyaka101/rimpatch

$ npx actions-attic backfill Booyaka101/rimpatch --archive ./attic
backfilling 2026-08
2026-08: fetching checks/statuses for 7 new commits
...
attic: backfill 2025-07..2026-08 (14 runs)
wrote 4 files to ./attic (14 runs, 112 checks, 0 statuses new)
28 API requests used
backfill complete

$ npx actions-attic preflight Booyaka101/rimpatch --retention-days 5 --archive ./attic --fail-on-unarchived
retention window: 5 days (--retention-days)
from 2026-10-01, records created before 2026-08-25T01:10:43Z are deleted
at risk: 14 runs, 112 check runs, 0 statuses
already archived: 14 runs, 112 check runs, 0 statuses
Nothing at risk. 126 records already in the attic.
```

The first command exited 1, the last exited 0. By default preflight compares against the `refs/attic/archive` ref the Action writes; `--archive` compares against a local directory instead. Counting runs costs one request while fewer than 2,500 are at risk and the archive agrees, and one more per month when it does not. Since [2026-09-25](https://github.blog/changelog/2026-09-25-changes-to-query-results-in-the-github-actions-api-and-ui) GitHub caps `total_count` at 2,500 on a filtered query, so past that preflight counts month by month and halves any window that still reads 2,500, two more requests each time, until every count is exact. Past the cap, empty months before a repository's first run are skipped a few requests at a time, so `cli/cli`, created in 2019 with no runs left from before 2025-08, takes 27 count requests for its 22,715 at risk. [`qtu11/SipMart`](https://github.com/qtu11/SipMart), 3,838 runs, takes 10. Checks and statuses are read from the archive, plus a per-commit fetch for only the commits the archive has not covered, so a populated attic makes preflight cheap and an empty one costs about what the backfill it recommends would.

For a gate that compares workflow run IDs even when the totals match, use `actions-attic preflight <owner/repo> --verify-runs --fail-on-unarchived`. This lists all workflow runs GitHub still returns from before the cutoff and compares their IDs with the archive. It can use more API requests than the default count-based check. It errors rather than reporting a partial result if it runs out of request budget, receives inconsistent run pages, or hits GitHub's listing cap within a single second. On success, `--json` and the Action's `preflight-json` output include `"runComparison": "ids"`.

This check covers run IDs visible to the token, not individual re-run attempts or runs GitHub has already deleted. Check runs and commit statuses still use the per-commit lookup described above.

Pass `--with-jobs` (or `with-jobs: true` with `mode: preflight`) to also estimate the minimum job API requests needed for at-risk runs (`archivedRunsMissingJobs + unarchivedRuns`), counting archived attempts present in `jobs-done/` vs missing. When `--with-jobs` is off, preflight makes zero extra reads and omits `jobs` from `--json`.

Checks and statuses come from the same walk. One month of [`numpy/numpy`](https://github.com/numpy/numpy), which still uses CircleCI commit statuses alongside Actions checks:

```text
$ npx actions-attic backfill numpy/numpy --archive ./attic-numpy --months 1 --max-requests 400
2026-08: fetching checks/statuses for 680 new commits
stopping inside 2026-08; the next run resumes at the windows still outstanding
max-requests ceiling reached after 400 requests; saving progress now
attic: backfill 2026-08 in progress (10,829 runs)
wrote 7 files to ./attic-numpy (10,829 runs, 6,981 checks, 969 statuses new)
400 API requests used
checkpointed: reached the max-requests ceiling of 400

$ head -1 attic-numpy/statuses/2026-08.jsonl
{"id":51478479295,"head_sha":"996fb9685d12daeb3381003ebfcc1d742555e1bd","state":"pending","context":"ci/circleci: build","description":"CircleCI is running your tests","target_url":"https://circleci.com/gh/numpy/numpy/57451","created_at":"2026-08-01T10:32:14Z","updated_at":"2026-08-01T10:32:14Z"}

$ npx actions-attic build --archive ./attic-numpy
indexed 10,829 runs, 6,981 checks, 969 statuses across 2 months into ./attic-numpy/attic.db

$ npx actions-attic flake "Linux tests" --archive ./attic-numpy
Linux tests: 460 runs, 418 success, 42 failure, flake rate 9.1% (peak 2026-08 at 9.1%)
```

That run stopped on its request ceiling with the month's checks half done. The next invocation picks up at the commits still outstanding rather than starting over, and the SQLite row counts match the JSONL line counts exactly.

</details>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-dark.svg" width="100%" />
</picture>

## Provenance

A package published with npm provenance carries a signed SLSA v1 statement whose `runDetails.metadata.invocationId` is the Actions run URL, built as `server_url` + repository + `/actions/runs/` + `run_id` + `/attempts/` + `run_attempt`. From 2026-10-01 that link resolves to a 404 for every version whose run is older than the retention window.

**Signature verification is unaffected.** Verifying a package never fetches the run, so `npm audit signatures` and every sigstore check keep working exactly as before. What breaks is the audit trail the pointer names.

`provenance` supports both **npm** (SLSA v1 and v0.2) and **PyPI (PEP 740)** (`slsa.dev/provenance/v1` and `PyPI Publish v1` Fulcio certificates via Node's built-in `X509Certificate`).

```yaml
      - uses: Booyaka101/actions-attic@v1
        with:
          mode: provenance
          package: my-package
          fail-on-unarchived: true
```

<details>
<summary><strong>How npm and PyPI (PEP 740) provenance checking works + real session</strong></summary>

For **npm**, it reads the packument for the version list, then the attestations endpoint for each version that has one, decodes the DSSE payload, takes the in-toto statement whose predicate type is `https://slsa.dev/provenance/v1`, and cross-references the run id and attempt against the archive using the same identity the archive keys on.

For **PyPI**, it normalizes the project name per PEP 503, reads `/pypi/<project>/json` (skipping yanked files unless all files for a version are yanked), and queries the PEP 740 Integrity API (`/integrity/<project>/<version>/<filename>/provenance`, preferring `.whl` over `.tar.gz`). It handles both `slsa.dev/provenance/v1` statements and `PyPI Publish v1` attestations (`https://docs.pypi.org/attestations/publish/v1`), extracting the Actions run URL from the Fulcio X.509 certificate extension `1.3.6.1.4.1.57264.1.21` using Node's built-in `X509Certificate`. Use `--ecosystem pypi` or `--pypi <url>`, or let `--ecosystem auto` detect PyPI from `--pypi`, a `pypi.org` registry URL, or a local `pyproject.toml` without `package.json`.

Versions published before early 2024 carry `https://slsa.dev/provenance/v0.2` instead, which names no run URL. Those are read too, from `invocation.environment`, or from the git remote in `invocation.configSource.uri` plus the `<run id>-<attempt>` in `metadata.buildInvocationId` when the environment block is absent. They are the oldest runs a package has, so they are the ones the retention change reaches first. A real session against [`runner-drift`](https://www.npmjs.com/package/runner-drift), with `--retention-days 1` so its young runs fall inside the cutoff:

```text
$ npx actions-attic provenance runner-drift --repo Booyaka101/runner-drift --archive ./attic --retention-days 1 --fail-on-unarchived
runner-drift: 6 published versions, 2 with provenance
retention window: 1 day (--retention-days)
from 2026-10-01, runs created before 2026-09-12T14:18:23Z are deleted

version  run                                     created     archived  at risk
1.2.1    Booyaka101/runner-drift #34307443469/1  2026-09-09  no        YES
1.2.0    Booyaka101/runner-drift #34305025325/1  2026-09-09  no        YES

2 provenance-referenced runs are not in the attic and will be deleted on 2026-10-01.
Run: actions-attic backfill Booyaka101/runner-drift --archive ./attic

$ npx actions-attic backfill Booyaka101/runner-drift --archive ./attic --months 3
backfilling 2026-09
2026-09: fetching checks/statuses for 12 new commits
backfilling 2026-08
2026-08: fetching checks/statuses for 26 new commits
backfilling 2026-07
attic: backfill 2026-07..2026-09 (84 runs)
wrote 7 files to ./attic (84 runs, 322 checks, 0 statuses new)
79 API requests used
backfill complete

$ npx actions-attic provenance runner-drift --archive ./attic --retention-days 1 --fail-on-unarchived
runner-drift: 6 published versions, 2 with provenance
retention window: 1 day (--retention-days)
from 2026-10-01, runs created before 2026-09-12T14:19:04Z are deleted

version  run                                     created     archived  at risk
1.2.1    Booyaka101/runner-drift #34307443469/1  2026-09-09  yes       no
1.2.0    Booyaka101/runner-drift #34305025325/1  2026-09-09  yes       no

Every provenance-referenced run for Booyaka101/runner-drift is in the attic.
```

The first command exited 1, the last exited 0. `--repo` names the repository whose retention setting applies, and it is optional: the archive's manifest answers it once there is an archive, and the provenance itself answers it before that. Pass it when a package's provenance names more than one repository, the one case neither can decide.

`--json` prints the structured result and nothing else, `--all` lists the versions published without provenance too, `--version` checks one version, `--ecosystem <npm|pypi|auto>` selects the registry ecosystem, `--pypi <url>` sets a PyPI base URL, and `--registry` points at a mirror. `--fail-on-unarchived` exits 1 while a referenced run is unarchived and due for deletion, and refuses to run at all when there is no archive to check against, so a scheduled check that loses its token fails rather than passing on no evidence.

The registry half needs no credentials, so `provenance` works without a GitHub token; it then falls back to GitHub's 90-day platform default for the retention window and says so. Versions published without provenance are counted, not listed. A run in another repository is reported as out of scope rather than as unarchived, so checking a package that publishes from a monorepo you do not archive does not produce false alarms. A version whose run predates the backfill's oldest month says that, instead of claiming the run is missing.

Only the versions that advertise an attestation are fetched, which for a package with hundreds of releases is the difference between two requests and several hundred 404s. Pass `--probe-all` to ask the endpoint about every version regardless.

</details>

<details>
<summary><strong>When the run is already gone (show-run)</strong></summary>

`show-run` prints the archived record for a run id, which is the local answer once the run's own page has been deleted:

```text
$ npx actions-attic show-run 34307443469 --archive ./attic
  id                 34307443469
  name               Release
  status             completed
  conclusion         success
  created_at         2026-09-09T03:31:19Z
  updated_at         2026-09-09T03:31:39Z
  run_started_at     2026-09-09T03:31:19Z
  head_sha           f028d63e70c4d67e48d1232d28fd6cfdf24a2b06
  head_branch        v1.2.1
  event              push
  actor              Booyaka101
  triggering_actor   Booyaka101
  run_number         2
  run_attempt        1
  workflow_id        334716648
  path               .github/workflows/release.yml
  display_title      1.2.1: correct the enforcement date tense, and stop version strings r…
  html_url           https://github.com/Booyaka101/runner-drift/actions/runs/34307443469

$ npx actions-attic show-run 1 --archive ./attic
run 1 is not in the archive at ./attic
```

The second command exited 1. `--attempt` picks one of several archived attempts, defaulting to the highest, `--jobs` prints each archived job, runner, duration, and step timing, `--failed` (with `--jobs`) filters down to failed jobs and failing steps (falling back to all steps if a failed job has no failing steps), and `--json` prints the record (with `jobs` attached when `--jobs` is passed) exactly as stored.

```text
$ actions-attic show-run 48225668343 --jobs --archive ./attic
  id                 48225668343
  name               ci
  ...
  6 jobs:
    dist-is-current  [success]  10s  runner: GitHub Actions 1000026063 (ubuntu-latest)
      1. [success] Set up job (1s)
      2. [success] Run actions/checkout@v7 (1s)
      3. [success] Run actions/setup-node@v7 (1s)
      4. [success] Run npm ci (2s)
      5. [success] Run npm run build (1s)
      6. [success] dist/ must match the committed bundle (0s)
      ...
```

What `provenance` hands you is a URL, not an id, so `show-run` takes either:

```text
$ npx actions-attic show-run https://github.com/Booyaka101/runner-drift/actions/runs/34305025325 --archive ./attic
  id                 34305025325
  name               Release
  status             completed
  ...
  display_title      Fix the six polynomial-redos alerts open on main since 2026-08-14
  html_url           https://github.com/Booyaka101/runner-drift/actions/runs/34305025325
```

An `/attempts/N` suffix on the URL selects that attempt, and an explicit `--attempt` still wins over it.

`path` and `display_title` are new in 1.4.0. A run record used to carry only `workflow_id`, which stops resolving the moment the workflow file is deleted or renamed, and never told you the path as it was at the time. Archives written by 1.3.0 and earlier read back with both fields `null`; nothing needs to be rewalked.

</details>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-dark.svg" width="100%" />
</picture>

## Telemetry

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/metrics-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/metrics-light.svg" />
  <img alt="Measured API request usage across verified README captures" src=".github/assets/metrics-dark.svg" width="100%" />
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/divider-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/divider-light.svg" />
  <img alt="" src=".github/assets/divider-dark.svg" width="100%" />
</picture>

## Reference

<details>
<summary><strong>Action inputs and outputs</strong></summary>

| Input | Default | Notes |
| --- | --- | --- |
| `token` | `${{ github.token }}` | Needs `actions: read`, `checks: read`, `statuses: read`, `contents: write` |
| `ref` | `refs/attic/archive` | Where the archive lives. A bare name is treated as a branch, so `ref: my-archive` means `refs/heads/my-archive`. |
| `branch` | none | Deprecated since 1.1.0. Still honoured, so upgrading never moves an existing archive. |
| `mode` | `auto` | `auto` tops up new runs then continues the backfill; also `backfill`, `incremental`, `preflight`, `provenance` |
| `verify-runs` | `false` | Preflight only: list and compare workflow run IDs even when counts match |
| `backfill-months` | `14` | How far back to walk |
| `max-requests` | `800` | `GITHUB_TOKEN` gets 1,000 requests/hour/repository, so 800 leaves headroom |
| `max-pages` | `50` | Page ceiling for an incremental catch-up |
| `repository` | current repo | Read another repository's history. The branch is always written to the repo running the workflow, which is the only one `github.token` can write to. |
| `skip-checks` / `skip-statuses` | `false` | Runs-only archiving, much cheaper |
| `with-jobs` | `false` | Archive workflow jobs and step timings (`1+` API call per run attempt); with `mode: preflight`, estimate job request budget |
| `retention-days` | read from the API | Preflight and provenance: override the retention window |
| `fail-on-unarchived` | `false` | Preflight and provenance: fail the step while at-risk records are unarchived |
| `ecosystem` | `auto` | Provenance only: package ecosystem (`auto`, `npm`, or `pypi`) |
| `package` | none (repo name for PyPI) | Provenance only: the npm or PyPI package whose provenance names workflow runs. Required for npm `mode: provenance`. |
| `registry` | npmjs.org / pypi.org | Provenance only: read from a custom registry or mirror instead |
| `probe-all` | `false` | Provenance only: ask the provenance endpoint about every version, not only the advertised ones |

Outputs: `runs-added`, `checks-added`, `statuses-added`, `jobs-added`, `committed`, `commit-sha`, `backfill-frontier`, `backfill-complete`, `requests-used`, `branch`. Preflight sets `retention-days`, `retention-source`, `unarchived-total` and `preflight-json`. Provenance sets the same three, with `unarchived-total` counting referenced runs due for deletion, plus `provenance-json`.

</details>

<details>
<summary><strong>How it stays inside the rate limit</strong></summary>

`GET /actions/runs` returns at most 1,000 results per search when filtered by `created`, so the backfill windows by month and halves any window that reports 1,000 or more, recursively. `created` accepts full instants, not just dates, so the halving carries on below a day when it has to: a repository doing 12,000 runs in a day is walked as sub-day windows rather than truncated at 1,000. Every response's `x-ratelimit-remaining` and `x-ratelimit-reset` are read, and the walk stops cleanly at `max-requests` or when the live limit gets close.

Progress is checkpointed at three levels, so no work is ever repeated and none is lost:

- **month.** `backfillFrontier` is the first day of the oldest month fully captured
- **window.** A half-finished month records which date windows are done, and which are known to need splitting
- **page.** A window interrupted mid-pagination resumes at the next page

A secondary rate limit with a long `retry-after` checkpoints and exits 0 rather than failing the job. A short one is waited out.

</details>

<details>
<summary><strong>Reading the archive (pull, git, SQLite)</strong></summary>

```bash
npx actions-attic pull myorg/myrepo --archive ./attic
npx actions-attic build --archive ./attic          # -> ./attic/attic.db
npx actions-attic flake build-linux --since 2025-09 --archive ./attic
```

`pull` reads the ref over the API, so there is no refspec to remember and git does not have to be involved. If you would rather use git:

```bash
git fetch origin 'refs/attic/*:refs/attic/*'
git restore --source refs/attic/archive --worktree -- .   # or: git cat-file -p refs/attic/archive
```

Each run also prints a `github.com/<owner>/<repo>/tree/<sha>` link, and sets it as the `archive-url` output, so the archive is still one click away in the browser.

`build` produces a SQLite database (`runs`, `checks`, `statuses`, `jobs`, `steps`, `meta`) using Node's built-in `node:sqlite`, indexed on name, conclusion, created_at, head_sha and run_id. Archives without `jobs/` leave `jobs` and `steps` empty without failing. Query it with anything that speaks SQLite:

```sql
SELECT name, COUNT(*) AS runs, ROUND(100.0 * SUM(conclusion='failure') / COUNT(*), 1) AS pct_failed
FROM runs WHERE conclusion IN ('success','failure') AND month >= '2026-01'
GROUP BY name ORDER BY pct_failed DESC;

SELECT j.name AS job, s.name AS step, COUNT(*) AS failures
FROM steps s JOIN jobs j ON j.id = s.job_id
WHERE s.conclusion = 'failure'
GROUP BY j.name, s.name ORDER BY failures DESC;
```

The JSONL is plain text, so `grep`, `jq` and `git log` work on it directly. That is the point: the archive outlives this tool.

</details>

<details>
<summary><strong>Limitations</strong></summary>

- **Single repository per archive.** No org-wide rollup.
- **No log text.** Job logs are a much larger retention problem and are out of scope; this archives run, check, status, job, and step metadata.
- **Job backfill is opt-in.** `--with-jobs` (`with-jobs: true`) defaults to off because fetching jobs adds `1+` API call per run attempt. To backfill jobs onto an existing archive whose runs were already captured without `--with-jobs`, run `backfill --with-jobs`.
- **No artifacts.**
- `provenance` reads npm and PyPI (PEP 740). Other registries publish attestations in their own shapes, and only the GitHub Actions build type is parsed (SLSA v1 and v0.2 on npm; `PyPI Publish v1` Fulcio certificates and SLSA v1 on PyPI), so a package built anywhere else reports its provenance as unreadable rather than guessing.
- The 1,000-result search cap is worked around by halving the window, down to the second if a day needs it. Only more than 1,000 runs inside a single second is beyond reach; that warns and takes the 1,000 it can get.
- The same goes for preflight's run count and GitHub's 2,500 cap on `total_count`. More than 2,500 runs inside a single second count as 2,500, with a warning that the number is a lower bound.
- Default preflight can miss unarchived runs when previously deleted runs offset them in the totals. Counting month by month reduces that risk but can still miss equal-count gaps within the same month. Use `--verify-runs` (Action: `verify-runs: true`) to compare run IDs instead.
- Statuses need pull access. If the token cannot read them the run warns once and carries on with runs and checks.
- A version whose publish date the registry does not report counts as due for deletion. The report says so on the row. Guessing the other way would mark an unknown run safe.
- The backfill only reaches as far back as GitHub still has data. Run it **before** 1 October 2026 and you keep what would otherwise be deleted; run it after and you get whatever survived your retention setting.
- Data added to the archive is never removed by this tool. Deleting the branch deletes the archive.
- One writer at a time. Two jobs committing the same archive race on the ref; the loser reloads and retries once, then fails loudly. Keep the `concurrency:` block from [`examples/attic.yml`](examples/attic.yml) if you also trigger the workflow by hand.
- The archive ref is not browsable at a path like `/tree/refs/attic/archive`, because GitHub's file browser only resolves branches, tags and commit SHAs. Use the `archive-url` output, or set `ref: actions-attic` to get the old branch behaviour back.

</details>

<details>
<summary><strong>Requirements, development, and support</strong></summary>

### Requirements

Node 22.5 or newer (for `node:sqlite`). One runtime dependency, `@actions/core`, used only by the Action.

### Development

```bash
npm install
npm test          # builds, then runs node --test test/*.test.mjs
npm run build     # tsc -> lib/, esbuild -> dist/index.cjs
```

Fixtures under `test/fixtures/` are test-only. The archive fixture is regenerated with `node test/fixtures/generate.mjs`, and it is deliberately still `schemaVersion: 1`, because that is what proves a 1.3.0 archive still reads. The recorded registry responses come from `node test/fixtures/record-registry.mjs`, so the provenance tests never touch the network.

The screenshots in `docs/` are rendered from the verbatim session captures in `docs/sessions/`: `node scripts/screenshots.mjs`, against a Chrome started with `--remote-debugging-port=9222`. Nothing in those captures is edited by hand; to refresh them, re-run the commands shown at the top of each file.

### Support

If `actions-attic` saves your team from losing CI history, consider [sponsoring development on GitHub Sponsors](https://github.com/sponsors/Booyaka101).

### First distribution step

Post in [community discussion #138249](https://github.com/orgs/community/discussions/138249), the two-year-old thread where people have been asking GitHub for exactly this, still labelled "In Backlog". That is where the audience already is, and the October 1 date makes it timely.

</details>

## License

MIT
