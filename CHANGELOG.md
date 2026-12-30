# Changelog

## 1.9.0 - 2026-12-30

### Added

- `verifyAnchorLog` in `src/attestation.ts` (exported from `src/exports.ts`) to validate every DSSE
  anchor line in `attestations/anchors.jsonl` offline, rejecting malformed JSON, invalid Ed25519
  signatures, scope mismatches, and duplicate commit SHAs.
- `actions-attic keygen` (`--out-dir`, `--force`, `--json`) to generate Ed25519 key pairs for DSSE
  attestation signing with `0o600` private-key permissions and deterministic `sha256:` key IDs.
- `actions-attic verify` (`--archive`, `--public-key`, `--key-id`, `--repository`, `--ref`,
  `--attestation`, `--history`, `--json`) to verify local or pulled archives offline against
  `attestations/latest.dsse.json` (ignoring `attestations/` and local `attic.db*` index files) and,
  with `--history`, every anchor in `attestations/anchors.jsonl`.
- Attestation summary row (`anchored` / `unsigned` / `unreadable`, key ID prefix, anchor count) in
  `actions-attic stats` and its `--json` output.

### Changed

- Updated `package.json`, `action.yml`, `src/cli.ts` help text, `src/action.ts`, `src/provenance.ts`,
  and `README.md` from pre-2026-10-01 future-tense phrasing to ongoing retention enforcement.

## 1.8.1 - 2026-12-21

### Changed

- Publish via npm OIDC Trusted Publishing with SLSA provenance.

## 1.8.0 - 2026-12-20

### Added

- Opt-in offline DSSE v1.0 + Ed25519 attestation anchoring and verification (`src/attestation.ts`,
  re-exported from `src/exports.ts`) using Node's built-in `node:crypto` with zero external crypto
  dependencies: `dssePae`, `ed25519KeyId`, `generateAttestationKeyPair`, `computeSnapshotDigest`,
  `createSnapshotStatement`, `signDsseEnvelope`, `verifyDsseEnvelope`, and `verifySnapshotAttestation`.
- `RefBackend` `attestation` option (`src/backend.ts`): when enabled, `commitOnce()` creates the
  data commit, signs an in-toto Statement v1 DSSE envelope binding the repository, ref, data commit
  SHA, tree SHA, parent commit SHA, changed blob digests, and canonical snapshot SHA-256 digest,
  writes `attestations/latest.dsse.json` (plus append-only `attestations/anchors.jsonl` unless
  `logPath: null`), and updates the git ref once atomically (retried cleanly on 409/422 races).
  Default unsigned behavior is unchanged.
- Optional Action inputs `attestation-key` (masked as secret) and `attestation-key-id`, plus
  `attestation-digest` output (`action.yml`, `src/action.ts`, rebuilt `dist/index.cjs`).

## 1.7.0 - 2026-12-16

### Added

- Workflow jobs and step timings archiving via `--with-jobs` on `sync`, `backfill`, and
  `incremental`, plus Action `with-jobs` input and `jobs-added` output. Defaults to off so
  existing request budgets stay unchanged (`1+` API call per run attempt via
  `GET /repos/{owner}/{repo}/actions/runs/{run_id}/attempts/{attempt_number}/jobs`).
- Lean `jobs/YYYY-MM.jsonl` records (`JobRecord` and `StepRecord`: `id`, `run_id`,
  `run_attempt`, `node_id`, `name`, `status`, `conclusion`, `started_at`, `completed_at`,
  `runner_name`, `runner_group_name`, `labels`, `steps`) and `jobs-done/YYYY-MM.txt`
  checkpoints keyed by `run_id:run_attempt`. Interrupted backfills commit partial jobs and
  `jobsDone` state before resuming, and HTTP `404`/`410` responses on expired runs are marked
  checked with a single warning instead of failing.
- SQLite `jobs` and `steps` tables in `build` (`attic.db`), indexed on `run_id`, `name`,
  and `conclusion`, while gracefully leaving empty tables when `jobs/` is absent in older
  archives.
- `show-run <id> --jobs` to display each job, runner, duration, and step timing/status
  (or embed `jobs` under `--json`), with `--failed` to filter down to failed jobs and
  failing steps (falling back to all steps if a failed job has no failing steps).
- `flake <workflow> --by-job` for per-job flake breakdowns that split same-name matrix legs
  by runner labels when needed, and `flake <workflow> --by-step` for per-step failure rates
  with nearest-rank `p50` and `p95` step durations (`computeStepFlake`, `formatStepFlake`,
  `StepFlakeEntry`, `StepFlakeReport`).
- `preflight --with-jobs` (and Action `with-jobs: true` under `mode: preflight`) to count
  archived at-risk attempts present in vs missing from `jobs-done/` and estimate minimum job
  API requests (`JobEstimate`, omitted when off so existing JSON and request counts stay
  identical).
- Job and step counts in `stats` and `build`, plus `workflow jobs` in the Action job summary.

### Changed

- `schemaVersion` is 3. Archives written at schema v1 or v2 open cleanly with
  `counts.jobs` defaulting to `0` and no rewalk required.

## 1.6.0 - 2026-12-09

### Added

- PyPI PEP 740 Integrity API provenance support in `provenance` and Action `mode: provenance`.
  Reads `/pypi/<project>/json` (normalizing project names per PEP 503 and skipping yanked
  files unless all files for a version are yanked) and fetches `/integrity/<project>/<version>/<filename>/provenance`
  (preferring `.whl` over `.tar.gz`, honoring PyPI's `provenance` metadata field or probing
  all files with `--probe-all`).
- Zero-dependency Fulcio X.509 certificate and SLSA extraction for PEP 740 bundles: handles
  both `https://docs.pypi.org/attestations/publish/v1` (extracting OID `1.3.6.1.4.1.57264.1.21`
  via `node:crypto` `X509Certificate` and ASN.1 DER traversal, with OID `1.3.6.1.4.1.57264.1.12`
  recorded as context when missing or unparseable) and `https://slsa.dev/provenance/v1`.
  Tracks distinct runs concisely when multiple artifacts in a release point to different runs.
- CLI `--ecosystem <npm|pypi|auto>` (auto-detecting PyPI from `--pypi`, `pypi.org` registry URLs,
  or a local `pyproject.toml` without `package.json`) and `--pypi <url>` options.
- Action `ecosystem` input (`auto`, `npm`, `pypi`), with `package` defaulting to the repository
  name for PyPI when omitted.

## 1.5.0 - 2026-11-29

### Added

- Preflight can compare visible workflow run IDs with the archive via `--verify-runs`
  (Action: `verify-runs: true`). This catches missing runs hidden by matching totals.
  Verified reports include `runComparison: "ids"` in JSON. Incomplete or inconsistent
  run listings cause an error. The default count-based check still uses the same requests.

### Fixed

- Report-only commands and Action modes no longer pass when the request budget runs out
  while opening the Git archive. There is no checkpoint to resume for a report.
- Preflight rejects an archive whose manifest names a different repository.

## 1.4.1 - 2026-09-29

### Fixed

- `preflight` under-counted runs at risk on any repository with more than 2,500 of them.
  Since 2026-09-25 GitHub caps `total_count` at 2,500 on a filtered runs query
  ([changelog](https://github.blog/changelog/2026-09-25-changes-to-query-results-in-the-github-actions-api-and-ui)),
  and preflight read that number as the true count. `--fail-on-unarchived` could pass
  while runs were still unprotected: at exactly 2,500 archived of 5,000 at risk, the capped
  counts matched and it exited 0. Checked against `qtu11/SipMart`, which has 3,838 runs:
  1.4.0 printed `at risk: 2,500 runs` next to `Unarchived and at risk: 3,838 runs`, and
  after a backfill it said `Nothing at risk. 6,198 records` where the attic held 7,536.

  A count that reads 2,500 is now split: month by month from the repository's creation
  (or its oldest archived month, if older) to the cutoff, and any month still at the cap
  is halved, down to the second if a day needs it. Months before 2018 are skipped, since
  no Actions run is that old, and so is a stretch of empty months before a repository's
  first run, a few requests at a time: `cli/cli`, created in 2019, takes 27 count requests
  for its 22,715 runs at risk, and SipMart takes 10. More than 2,500 runs inside a single
  second count as 2,500, with a warning that the number is a lower bound. `countRunsExact`
  and `RUNS_COUNT_CAP` are exported for anyone counting runs themselves.

  Past the cap the archive is always compared month by month, so runs the attic kept
  after GitHub deleted them cannot offset unarchived runs in another month, and a month
  GitHub reports empty is not listed just because the attic holds runs from it. Below the
  cap preflight makes the same requests as 1.4.0.

- The at-risk and unarchived run counts could contradict each other for a few seconds
  after new runs landed, because GitHub's open-ended and per-month counts briefly
  disagree. Seen live on `Booyaka101/rimpatch`: 17 at risk, 20 unarchived. When preflight
  reconciles per month it now reports the per-month sum it reconciled against.

- A repository created after the cutoff month, with older runs transferred in, had its
  runs from after the cutoff counted as at risk too. Five runs before the cutoff and ten
  after it read as 15 unarchived in 1.4.0.

- `backfill` warned that a window had "at least 1000 runs in a single day" when it had
  that many in a single second. The split has gone down to the second since 1.3.0.

## 1.4.0 - 2026-09-13

### Added

- `provenance <package>` command. A package published with npm provenance carries a signed
  SLSA v1 statement whose `runDetails.metadata.invocationId` is the Actions run URL, built
  as `server_url` + repository + `/actions/runs/` + `run_id` + `/attempts/` + `run_attempt`.
  From 2026-10-01 that URL resolves to a 404 for every version whose run is older than the
  retention window.

  **Signature verification is unaffected.** Verifying a package never fetches the run, so
  `npm audit signatures` and every sigstore check keep working exactly as before. What
  breaks is the audit trail the pointer names: the one link from a published artifact back
  to the job that built it, which is the part a supply-chain review actually follows.

  The command reads the packument for the version list, the attestations endpoint for each
  version that has one, decodes the DSSE payload, and cross-references the run id and
  attempt against the archive using the same identity the archive keys on. Both provenance
  shapes npm has published are read: SLSA v1, which names the run URL outright, and the
  v0.2 form used until early 2024, which names the Actions environment and the
  `<run id>-<attempt>` build invocation id instead. Those older versions are the ones the
  retention change reaches first. A real session against our own package:

  ```
  $ actions-attic provenance runner-drift --archive ./attic
  runner-drift: 6 published versions, 2 with provenance
  retention window: 90 days (repository setting)
  from 2026-10-01, runs created before 2026-06-15T14:14:46Z are deleted

  version  run                                     created     archived  at risk
  1.2.1    Booyaka101/runner-drift #34307443469/1  2026-09-09  yes       no
  1.2.0    Booyaka101/runner-drift #34305025325/1  2026-09-09  yes       no

  Every provenance-referenced run for Booyaka101/runner-drift is in the attic.
  ```

  `--json` prints the structured result and nothing else, `--fail-on-unarchived` exits 1
  while a referenced run is unarchived and due for deletion, `--all` lists the versions
  published without provenance, `--version` checks one, and `--registry` points at a mirror.
  A run in another repository is reported as out of scope, never as unarchived. A version
  published before the backfill's oldest month says so instead of claiming the run is
  missing. No GitHub token is needed for the registry half; without one it falls back to
  GitHub's 90-day platform default and says so.
- `show-run <id>` prints the archived record for a run id, with `--attempt` and `--json`,
  and exits 1 when the id is not in the archive. Once the run's own page is gone, that is
  the local answer a dead `html_url` no longer gives. It also takes the run URL itself,
  since that is what a dangling provenance pointer gives you; an `/attempts/N` suffix picks
  that attempt.
- `path` and `display_title` on run records, both already in the payload the archiver
  reads, so capturing them costs nothing. An archived run carried only `workflow_id`, which
  stops resolving the moment the workflow file is deleted or renamed, and never told you
  the path as it was at the time. `display_title` is the run's own title, which for a
  release run is usually the only human-readable label it had.
- The Action understands `mode: provenance`, with `package`, `registry` and `probe-all`
  inputs, an `unarchived-total` output and a job summary table, working the same way
  `mode: preflight` already does.
- `resolveRetention()`, `retentionLines()`, `collectProvenance()`, `resolveProvenance()`,
  `formatProvenance()` and the rest of the provenance surface on the library exports.
  Preflight's retention resolution is now shared rather than duplicated.

### Changed

- `--version` after a command now belongs to that command, so `provenance pkg --version`
  with no value is a usage error instead of quietly printing the tool version and exiting.
  `actions-attic --version` and `actions-attic version` are unchanged.
- The Action's preflight job summary names the retention source the way the report does,
  `repository setting` rather than the raw `api`.
- `schemaVersion` is 2. Records written by 1.x simply lack the two new fields, so they are
  filled with `null` on read: a 1.3.0 archive keeps working untouched, and a caller can
  tell "this build never captured it" from "captured as empty" without knowing which
  version wrote the line. No rewalk, no migration.

### Fixed

- Links, bold and code spans in the Action's job summary rendered with their punctuation
  showing: `[Browse this commit](https://...)` came out as that literal text, and so did
  `**YES**` in the at-risk column. GitHub renders the summary as CommonMark, where a raw
  HTML block runs to the next blank line, so a paragraph written straight after a heading
  or a table is still inside that block and its markdown is left alone. Checked against
  `POST https://api.github.com/markdown` in `gfm` mode on the real summary text. The
  summary now opens a blank line before each paragraph and writes the table and list cells
  as HTML, which renders the same either way. The archive summary has carried this bug
  since 1.3.0.

## 1.3.0 - 2026-09-07

### Fixed

- A day with more than 1,000 workflow runs kept only the first 1,000 and reported the
  backfill as complete. The `created` filter accepts full instants, not only dates, so the
  window halving now carries on below a day instead of stopping there. Measured against
  `pytorch/pytorch`, which does around 10,000 runs a day: the first seven days of 2026-09
  hold 53,990 runs, of which the old walk archived 6,999 and said `backfillComplete: true`.
  Anyone archiving a busy repository before 2026-10-01 would have kept 13% of it and been
  told the attic was complete.

  Only more than 1,000 runs inside a single second is now beyond reach, which is where the
  cap really is irreducible.

  Existing archives do not refill a day they already recorded as captured. `preflight` finds
  the gap: it counts runs at risk against distinct run ids in the archive, so a truncated day
  shows up as `unarchived.runs` above zero and `--fail-on-unarchived` exits 1. Delete the
  affected month files under `runs/` and rerun the backfill to rewalk them.

## 1.2.0 - 2026-08-30

### Added

- `preflight` command. Answers one question: how much of this repository's Actions history
  will the 2026-10-01 retention change delete, and how much of it is already in the attic.
  It resolves the retention window from `--retention-days`, then the repository's
  artifact-and-log retention setting, then GitHub's 90-day platform default, clamping to the
  repository's maximum and to 90 days for public repositories. It counts remote workflow
  runs, check runs and commit statuses created before the cutoff and compares them with the
  archive ref, or with a local directory when `--archive` is given. `--json` prints the
  structured result and nothing else; `--fail-on-unarchived` exits 1 while anything at risk
  is not archived, so it works as a gate.
- The Action understands `mode: preflight`, with `retention-days` and `fail-on-unarchived`
  inputs and `retention-days`, `retention-source`, `unarchived-total` and `preflight-json`
  outputs, so a scheduled workflow can go red while records sit unprotected.
- `Api.getRetentionSettings()`, `runPreflight()` and `formatPreflight()` on the library
  surface.

Counting runs costs one request: the runs endpoint's `total_count` reports the true match
count for a `created=` filter even though the endpoint serves at most 1,000 results. Checks
and statuses are read from the archive, plus a per-commit fetch for only the commits the
archive has not covered, so preflight is nearly free once the attic is populated.

## 1.1.0 - 2026-08-28

### Changed

- The archive moved from an orphan branch to `refs/attic/archive`. A ref outside
  `refs/heads/` stays out of the branch list, out of a default clone, out of the pull
  request base picker, and out of `on: push` triggers, so a nightly archive commit no
  longer fires other workflows. The `branch` input is deprecated but still honoured, so
  upgrading never moves an existing archive.

### Added

- `pull <owner/repo>` copies an archive ref down into a local directory over the API, with
  no refspec to remember.
- `archive-url` output and a job-summary link. GitHub's file browser cannot resolve a
  custom ref, but it browses any commit by SHA.

## 1.0.0 - 2026-08-28

First release: `sync`, `backfill`, `incremental`, `build`, `flake`, `stats` and `runs`,
the GitHub Action, month-windowed backfill under the 1,000-result search cap, and
three-level checkpointing (month, window, page) so budget-limited runs converge.
