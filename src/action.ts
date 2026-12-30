/** GitHub Action entry point. */

import * as core from '@actions/core';
import { Api, BudgetExhausted, HttpError, NetworkError, runReport } from './api.js';
import { Archive } from './archive.js';
import { RefBackend, normalizeRef } from './backend.js';
import {
  type PreflightResult,
  RUN_COMPARISON_NOTE,
  formatPreflight,
  resolveRetention,
  retentionPhrase,
  runPreflight,
} from './preflight.js';
import {
  type Ecosystem,
  type ProvenanceResult,
  collectProvenance,
  formatProvenance,
  notesFor,
  resolveEcosystem,
  resolveProvenance,
  stateCells,
  verdict as provenanceVerdict,
} from './provenance.js';
import { MODES, type Mode, parseRepo, runArchive } from './run.js';

function input(name: string, fallback: string): string {
  const value = core.getInput(name);
  return value === '' ? fallback : value;
}

function intInput(name: string, fallback: number, min: number, max: number): number {
  const raw = input(name, String(fallback));
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`input "${name}" must be an integer between ${min} and ${max}, got "${raw}"`);
  }
  return value;
}

/** Tolerates an unset input, which core.getBooleanInput rejects outright. */
function boolInput(name: string): boolean {
  const raw = core.getInput(name).trim().toLowerCase();
  if (raw === '' || raw === 'false') return false;
  if (raw === 'true') return true;
  throw new Error(`input "${name}" must be true or false, got "${raw}"`);
}

/** Outside refs/heads/, so the archive is not a branch anyone has to look after. */
const DEFAULT_REF = 'refs/attic/archive';

/**
 * Start a markdown paragraph in the job summary. GitHub renders the summary as
 * CommonMark, where a raw HTML block runs to the next blank line: a paragraph
 * written straight after a heading or a table is inside that block, so its
 * links and `**bold**` come out with the punctuation showing.
 */
function para(summary: typeof core.summary, text: string): typeof core.summary {
  return summary.addEOL().addRaw(text, true);
}

/** Table cells and list items are raw HTML, and their values come from a registry document. */
const esc = (value: string): string =>
  value.replace(/[&<>"]/g, (ch) => `&${{ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot' }[ch]};`);

export async function run(): Promise<void> {
  const mode = input('mode', 'auto');
  const reportOnly = mode === 'preflight' || mode === 'provenance';
  if (reportOnly) return runReport(mode, () => runMode(mode, reportOnly));
  return runMode(mode, reportOnly);
}

async function runMode(mode: string, reportOnly: boolean): Promise<void> {
  const token = input('token', process.env.GITHUB_TOKEN ?? '');
  if (!token) {
    core.setFailed('no token available. Pass `token: ${{ github.token }}` or set GITHUB_TOKEN.');
    return;
  }

  if (!reportOnly && !MODES.includes(mode as Mode)) {
    core.setFailed(`input "mode" must be one of ${MODES.join(', ')}, preflight, provenance, got "${mode}"`);
    return;
  }

  // The archive always lives in the repository running the workflow, which is
  // the only one github.token can write to. `repository` only chooses whose
  // Actions history to read.
  const host = process.env.GITHUB_REPOSITORY ?? '';
  if (!host) {
    core.setFailed('GITHUB_REPOSITORY is not set, so there is nowhere to write the archive.');
    return;
  }
  const { owner: hostOwner, repo: hostRepo } = parseRepo(host);
  const { owner, repo } = parseRepo(input('repository', host));

  // `branch` predates 1.1.0. Honouring it means upgrading never silently moves
  // an existing archive to the new default ref.
  const explicitRef = core.getInput('ref').trim();
  const legacyBranch = core.getInput('branch').trim();
  if (explicitRef && legacyBranch) core.warning('both `ref` and `branch` are set; using `ref`.');
  const ref = normalizeRef(explicitRef || legacyBranch || DEFAULT_REF);
  const months = intInput('backfill-months', 14, 1, 120);
  const maxRequests = intInput('max-requests', 800, 1, 1_000_000);
  const maxPages = intInput('max-pages', 50, 1, 1000);
  const skipChecks = boolInput('skip-checks');
  const skipStatuses = boolInput('skip-statuses');
  const withJobs = boolInput('with-jobs');
  const attestationKey = core.getInput('attestation-key').trim();
  const attestationKeyId = core.getInput('attestation-key-id').trim() || undefined;
  if (attestationKey) core.setSecret(attestationKey);

  const serverUrl = process.env.GITHUB_SERVER_URL ?? 'https://github.com';
  const api = new Api({
    token,
    maxRequests,
    baseUrl: process.env.GITHUB_API_URL ?? 'https://api.github.com',
    log: (m) => core.info(m),
    warn: (m) => core.warning(m),
  });

  core.info(
    `actions-attic: ${owner}/${repo} -> ${hostOwner}/${hostRepo} ${ref} ` +
      `(mode ${mode}, budget ${maxRequests} requests)`,
  );

  const backend = await RefBackend.open(api, hostOwner, hostRepo, ref, {
    committer: { name: 'actions-attic', email: 'actions-attic@users.noreply.github.com' },
    warn: (m) => core.warning(m),
    ...(attestationKey
      ? { attestation: { privateKey: attestationKey, ...(attestationKeyId ? { keyId: attestationKeyId } : {}) } }
      : {}),
  });
  if (backend.isNew) {
    core.info(
      reportOnly ? `${ref} does not exist yet; nothing is archived` : `${ref} does not exist yet; this run will create it`,
    );
  }

  if (mode === 'preflight') {
    await preflightRun(api, backend, owner, repo);
    return;
  }
  if (mode === 'provenance') {
    await provenanceRun(api, backend, owner, repo);
    return;
  }

  const summary = await runArchive({
    api,
    backend,
    owner,
    repo,
    mode: mode as Mode,
    months,
    maxPages,
    skipChecks,
    skipStatuses,
    withJobs,
    log: (m) => core.info(m),
    warn: (m) => core.warning(m),
  });

  core.setOutput('runs-added', summary.runs);
  core.setOutput('checks-added', summary.checks);
  core.setOutput('statuses-added', summary.statuses);
  core.setOutput('jobs-added', summary.jobs);
  core.setOutput('committed', summary.commit !== null);
  core.setOutput('commit-sha', summary.commit?.sha ?? '');
  core.setOutput('attestation-digest', summary.commit?.attestation?.snapshotDigest ?? '');
  core.setOutput('backfill-frontier', summary.frontier ?? '');
  core.setOutput('backfill-complete', summary.archive.manifest.backfillComplete);
  core.setOutput('requests-used', summary.requests);
  core.setOutput('ref', ref);
  core.setOutput('branch', ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : '');
  core.setOutput('source-repository', `${owner}/${repo}`);
  const browseUrl = summary.commit?.sha
    ? `${serverUrl}/${hostOwner}/${hostRepo}/tree/${summary.commit.sha}`
    : '';
  core.setOutput('archive-url', browseUrl);

  if (summary.commit) {
    core.info(`committed ${summary.commit.sha ?? ''}: ${summary.message}`);
    if (browseUrl) core.info(`browse it at ${browseUrl}`);
  } else {
    core.info('nothing new to archive; no commit made');
  }

  if (summary.checkpoint) {
    core.notice(
      `checkpointed at ${summary.frontier ?? 'the current frontier'}: ${summary.checkpoint}. ` +
        'The next scheduled run resumes from here.',
    );
  }

  const totals = summary.archive.manifest.counts;
  const n = (value: number) => value.toLocaleString('en-US');
  const state = summary.archive.manifest.backfillComplete
    ? 'Backfill complete.'
    : `Backfill in progress${summary.frontier ? `, frontier \`${summary.frontier}\`` : ''}. The next run continues from here.`;

  const report = core.summary.addHeading(`actions-attic: ${owner}/${repo}`, 3);
  para(
    report,
    summary.commit
      ? `Committed \`${summary.message}\` to \`${ref}\`.${browseUrl ? ` [Browse this commit](${browseUrl})` : ''}`
      : `Nothing new on \`${ref}\`; no commit made.`,
  ).addTable([
    [
      { data: 'record type', header: true },
      { data: 'new this run', header: true },
      { data: 'total archived', header: true },
    ],
    ['workflow runs', n(summary.runs), n(totals.runs)],
    ['check runs', n(summary.checks), n(totals.checks)],
    ['commit statuses', n(summary.statuses), n(totals.statuses)],
    ['workflow jobs', n(summary.jobs), n(totals.jobs)],
  ]);
  para(report, `${state} ${n(summary.requests)} API request${summary.requests === 1 ? '' : 's'} used.`);
  await report.write();
}

/** Report what the retention change will delete. Reads the archive, never writes it. */
async function preflightRun(api: Api, backend: RefBackend, owner: string, repo: string): Promise<void> {
  const retentionRaw = core.getInput('retention-days').trim();
  const retentionDays = retentionRaw === '' ? null : intInput('retention-days', 90, 1, 3650);
  const failOn = boolInput('fail-on-unarchived');
  const withJobs = boolInput('with-jobs');

  const archive = await Archive.open(backend, `${owner}/${repo}`);
  const result = await runPreflight({
    api,
    archive,
    owner,
    repo,
    retentionDays,
    verifyRuns: boolInput('verify-runs'),
    withJobs,
    log: (m) => core.info(m),
    warn: (m) => core.warning(m),
  });

  core.setOutput('retention-days', result.retentionDays);
  core.setOutput('retention-source', result.retentionSource);
  core.setOutput('unarchived-total', result.unarchived.total);
  core.setOutput('preflight-json', JSON.stringify(result));

  const next = withJobs
    ? 'this workflow with mode auto or backfill and with-jobs: true until it reports backfill complete'
    : 'this workflow with mode auto or backfill until it reports backfill complete';
  core.info(formatPreflight(result, next));
  await writePreflightSummary(result, api.requests);

  if (failOn && result.unarchived.total > 0) {
    core.setFailed(
      `${result.unarchived.total.toLocaleString('en-US')} at-risk records are not archived. Run ${next}.`,
    );
  }
}

/**
 * Which published versions of an npm or PyPI package point provenance at a run
 * this archive is supposed to hold. Reads the archive, never writes it.
 */
async function provenanceRun(api: Api, backend: RefBackend, owner: string, repo: string): Promise<void> {
  const ecoRaw = input('ecosystem', 'auto').trim().toLowerCase();
  if (ecoRaw !== 'auto' && ecoRaw !== 'npm' && ecoRaw !== 'pypi') {
    throw new Error(`input "ecosystem" must be auto, npm, or pypi, got "${ecoRaw}"`);
  }
  const registry = core.getInput('registry').trim() || undefined;
  const cwd = process.env.GITHUB_WORKSPACE || process.cwd();
  const ecosystem = resolveEcosystem({ ecosystem: ecoRaw as Ecosystem, registry, cwd });
  let spec = core.getInput('package').trim();
  if (!spec) {
    if (ecosystem === 'pypi') {
      spec = repo;
    } else {
      core.setFailed('mode: provenance needs a `package` input, e.g. `package: my-package`.');
      return;
    }
  }
  const retentionRaw = core.getInput('retention-days').trim();
  const retentionDays = retentionRaw === '' ? null : intInput('retention-days', 90, 1, 3650);
  const failOn = boolInput('fail-on-unarchived');

  const collected = await collectProvenance(spec, {
    ecosystem,
    registry,
    cwd,
    probeAll: boolInput('probe-all'),
    log: (m) => core.info(m),
    warn: (m) => core.warning(m),
  });
  const archive = await Archive.open(backend, `${owner}/${repo}`);
  const window = await resolveRetention({
    api,
    owner,
    repo,
    retentionDays,
    log: (m) => core.info(m),
    warn: (m) => core.warning(m),
  });
  const result = await resolveProvenance({ collected, archive, scope: { owner, repo }, window });

  core.setOutput('retention-days', result.retentionDays);
  core.setOutput('retention-source', result.retentionSource);
  core.setOutput('unarchived-total', result.unarchivedAtRisk);
  core.setOutput('provenance-json', JSON.stringify(result));

  const next = 'this workflow with mode auto or backfill until it reports backfill complete';
  core.info(formatProvenance(result, next));
  await writeProvenanceSummary(result, api.requests, next);

  if (failOn && result.unarchivedAtRisk > 0) {
    core.setFailed(
      `${result.unarchivedAtRisk.toLocaleString('en-US')} provenance-referenced run${
        result.unarchivedAtRisk === 1 ? ' is' : 's are'
      } not archived and ${result.unarchivedAtRisk === 1 ? 'is' : 'are'} past the retention cutoff (enforced since ${result.deletionDate}). Run ${next}.`,
    );
  }
}

async function writeProvenanceSummary(
  result: ProvenanceResult,
  requests: number,
  nextCommand: string,
): Promise<void> {
  const n = (value: number) => value.toLocaleString('en-US');
  const rows: Parameters<typeof core.summary.addTable>[0] = [
    [
      { data: 'version', header: true },
      { data: 'run', header: true },
      { data: 'created', header: true },
      { data: 'archived', header: true },
      { data: 'at risk', header: true },
    ],
  ];
  for (const r of result.reports) {
    if (r.state === 'no-provenance') continue;
    const cells = stateCells(r);
    const run = r.run;
    rows.push([
      esc(r.version),
      run ? `<a href="${esc(run.url)}">${esc(`${run.owner}/${run.repo} #${run.runId}/${run.attempt}`)}</a>` : '-',
      (r.runCreatedAt ?? r.publishedAt ?? '-').slice(0, 10),
      cells.archived,
      cells.atRisk === 'YES' ? '<strong>YES</strong>' : cells.atRisk,
    ]);
  }

  const summary = core.summary.addHeading(`actions-attic provenance: ${result.package}`, 3);
  para(
    summary,
    `${n(result.versions)} published version${result.versions === 1 ? '' : 's'}, ` +
      `${n(result.withProvenance)} with provenance. Retention window ${retentionPhrase(result)}; ` +
      `from ${result.deletionDate}, ` +
      `runs created before \`${result.cutoffIso}\` are deleted.`,
  );
  if (rows.length > 1) summary.addTable(rows);
  // The verdict says "see the notes above", so they have to be here.
  const notes = notesFor(result);
  if (notes.length > 0) {
    summary.addList(notes.map((r) => `<code>${esc(r.version)}</code>: ${esc(r.note ?? '')}`));
  }
  para(summary, provenanceVerdict(result, nextCommand).join(' '));
  para(
    summary,
    'Signature verification is unaffected: it never fetches the run. What breaks is the audit trail the ' +
      `pointer names. ${n(requests)} API request${requests === 1 ? '' : 's'} used.`,
  );
  await summary.write();
}

async function writePreflightSummary(result: PreflightResult, requests: number): Promise<void> {
  const n = (value: number) => value.toLocaleString('en-US');
  const verdict =
    result.unarchived.total > 0
      ? `**${n(result.unarchived.total)} records are not archived** and are older than the retention cutoff.`
      : 'Everything at risk is already in the attic.';
  const summary = core.summary.addHeading('actions-attic preflight', 3);
  para(
    summary,
    `Retention window: ${retentionPhrase(result)}. ` +
      `From ${result.deletionDate}, records created before \`${result.cutoffIso}\` are deleted. ${verdict}`,
  ).addTable([
    [
      { data: 'record type', header: true },
      { data: 'at risk', header: true },
      { data: 'archived', header: true },
      { data: 'unarchived', header: true },
    ],
    ['workflow runs', n(result.atRisk.runs), n(result.archived.runs), n(result.unarchived.runs)],
    ['check runs', n(result.atRisk.checks), n(result.archived.checks), n(result.unarchived.checks)],
    ['commit statuses', n(result.atRisk.statuses), n(result.archived.statuses), n(result.unarchived.statuses)],
  ]);
  if (result.runComparison === 'ids') para(summary, RUN_COMPARISON_NOTE);
  if (result.jobs) {
    const j = result.jobs;
    const min = `${n(j.minJobRequests)} API request${j.minJobRequests === 1 ? '' : 's'}`;
    const actionHint =
      result.unarchived.total === 0 && j.archivedRunsMissingJobs > 0
        ? ' Run this workflow with `with-jobs: true` to fetch the missing jobs.'
        : '';
    para(
      summary,
      `**Job requests estimate:** at least ${min} ` +
        `(${n(j.archivedRunsMissingJobs)} archived run attempt${j.archivedRunsMissingJobs === 1 ? '' : 's'} missing jobs, ` +
        `${n(j.unarchivedRuns)} unarchived run${j.unarchivedRuns === 1 ? '' : 's'}, ` +
        `${n(j.archivedRunsWithJobs)} archived run attempt${j.archivedRunsWithJobs === 1 ? '' : 's'} with jobs).${actionHint}`,
    );
  }
  para(summary, `${n(requests)} API request${requests === 1 ? '' : 's'} used.`);
  await summary.write();
}

run().catch((err: unknown) => {
  // Budget and rate-limit stops are a normal outcome: the archive is committed
  // and the next scheduled run resumes from the frontier.
  if (err instanceof BudgetExhausted) {
    core.notice(`stopped early: ${err.reason}. The next scheduled run resumes from the frontier.`);
    return;
  }
  if (err instanceof NetworkError) {
    core.setFailed(err.message);
    return;
  }
  if (err instanceof HttpError) {
    if (err.status === 403) {
      core.setFailed(
        `GitHub returned 403: ${err.message}\n` +
          'Check the workflow has `permissions: { actions: read, checks: read, statuses: read, contents: write }`.',
      );
      return;
    }
    if (err.status === 404) {
      core.setFailed(`GitHub returned 404: ${err.message}\nCheck the repository and token permissions.`);
      return;
    }
    core.setFailed(err.message);
    return;
  }
  core.setFailed(err instanceof Error ? err.message : String(err));
});
