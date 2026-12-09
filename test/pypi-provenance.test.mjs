import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Archive } from '../lib/archive.js';
import { FsBackend } from '../lib/backend.js';
import {
  PYPI_PUBLISH_PREDICATE,
  PYPI_REGISTRY,
  RegistryError,
  SLSA_PREDICATE,
  assertPypiPackageName,
  collectProvenance,
  extractFulcioRunPointer,
  extractPypiRunPointers,
  extractRunPointer,
  formatProvenance,
  normalizePypiName,
  parsePypiPackageSpec,
  pypiProjectUrl,
  pypiProvenanceUrl,
  resolveEcosystem,
  resolveProvenance,
} from '../lib/provenance.js';
import { makeFulcioCert } from './helpers/x509.mjs';

const exec = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN = join(root, 'bin', 'actions-attic.mjs');

const OID_RUN_INVOCATION = '1.3.6.1.4.1.57264.1.21';
const OID_SOURCE_REPO = '1.3.6.1.4.1.57264.1.12';

const json = { 'content-type': 'application/json' };
const ok = (body) => new Response(JSON.stringify(body), { status: 200, headers: json });
const encodeStatement = (stmt) => Buffer.from(JSON.stringify(stmt), 'utf8').toString('base64');

const WINDOW = {
  retentionDays: 90,
  retentionSource: 'default',
  cutoffIso: '2026-09-09T03:00:00Z',
  deletionDate: '2026-10-01',
};

function makePypiPublishBundle(certificate, predicateType = PYPI_PUBLISH_PREDICATE, predicate = null) {
  return {
    version: 1,
    attestation_bundles: [
      {
        publisher: { kind: 'GitHub', repository: 'acme/py-pkg' },
        attestations: [
          {
            version: 1,
            verification_material: { certificate },
            envelope: {
              statement: encodeStatement({
                _type: 'https://in-toto.io/Statement/v1',
                subject: [{ name: 'py_pkg-1.0.0-py3-none-any.whl' }],
                predicateType,
                predicate,
              }),
              signature: 'c2ln',
            },
          },
        ],
      },
    ],
  };
}

function fakePypi(routes) {
  const requests = [];
  const fetchImpl = async (url, init) => {
    const key = String(url);
    requests.push({ url: key, accept: init?.headers?.accept ?? '' });
    const route = routes[key];
    if (route === undefined) return new Response('{"message":"Not Found"}', { status: 404, headers: json });
    return typeof route === 'function' ? route(requests.filter((r) => r.url === key).length) : ok(route);
  };
  return { fetchImpl, requests, sleep: async () => {} };
}

function runRecord(id, over = {}) {
  return {
    id,
    name: 'publish',
    status: 'completed',
    conclusion: 'success',
    created_at: '2026-09-09T02:00:00Z',
    updated_at: '2026-09-09T02:05:00Z',
    run_started_at: '2026-09-09T02:00:00Z',
    head_sha: 'a'.repeat(40),
    head_branch: 'v1.0.0',
    event: 'push',
    actor: 'octocat',
    triggering_actor: 'octocat',
    run_number: 5,
    run_attempt: 1,
    workflow_id: 101,
    path: '.github/workflows/publish.yml',
    display_title: 'Release',
    html_url: `https://github.com/acme/py-pkg/actions/runs/${id}`,
    ...over,
  };
}

async function makeArchive({ repo = 'acme/py-pkg', oldest = '2026-08', runs = [] } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'attic-pypi-'));
  const months = [...new Set(runs.map((r) => r.created_at.slice(0, 7)))].sort();
  await mkdir(join(dir, 'runs'), { recursive: true });
  for (const month of months) {
    const lines = runs.filter((r) => r.created_at.startsWith(month)).map((r) => JSON.stringify(r));
    await writeFile(join(dir, 'runs', `${month}.jsonl`), `${lines.join('\n')}\n`);
  }
  const manifest = {
    schemaVersion: 2,
    repo,
    backfillFrontier: null,
    backfillComplete: true,
    backfillOldestMonth: oldest,
    backfillPartial: null,
    highestRunId: runs.length ? Math.max(...runs.map((r) => r.id)) : null,
    lastRun: '2026-09-10T00:00:00Z',
    months,
    counts: { runs: runs.length, checks: 0, statuses: 0 },
    generator: 'actions-attic',
  };
  await writeFile(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return dir;
}

const openArchive = async (dir) => Archive.open(await FsBackend.open(dir), 'unknown/unknown');

// ---------------------------------------------------------------- naming & auto-detection

test('PEP 503 normalization, validation, and URL builders', () => {
  assert.equal(normalizePypiName('My_Sample.Pkg--Name'), 'my-sample-pkg-name');
  assert.deepEqual(parsePypiPackageSpec('My_Pkg==1.2.3'), { name: 'My_Pkg', version: '1.2.3' });
  assert.deepEqual(parsePypiPackageSpec('My_Pkg@1.2.3'), { name: 'My_Pkg', version: '1.2.3' });
  assert.equal(pypiProjectUrl(PYPI_REGISTRY, 'My_Pkg'), 'https://pypi.org/pypi/my-pkg/json');
  assert.equal(
    pypiProvenanceUrl(PYPI_REGISTRY, 'My_Pkg', '1.2.3', 'my_pkg-1.2.3-py3-none-any.whl'),
    'https://pypi.org/integrity/my-pkg/1.2.3/my_pkg-1.2.3-py3-none-any.whl/provenance',
  );
  for (const bad of ['', '../evil', '.hidden', 'a b', 'a/b', 'pkg..name']) {
    assert.throws(() => assertPypiPackageName(bad), RegistryError, bad);
  }
});

test('resolveEcosystem defaults to npm and auto-detects PyPI from flags, URLs, or pyproject.toml', async () => {
  assert.equal(resolveEcosystem(), 'npm');
  assert.equal(resolveEcosystem({ ecosystem: 'pypi' }), 'pypi');
  assert.equal(resolveEcosystem({ ecosystem: 'auto', pypi: 'https://mirror.example' }), 'pypi');
  assert.equal(resolveEcosystem({ ecosystem: 'auto', registry: 'https://pypi.org' }), 'pypi');
  assert.equal(resolveEcosystem({ ecosystem: 'auto', registry: 'https://test.pypi.org/simple' }), 'pypi');

  const pyOnly = await mkdtemp(join(tmpdir(), 'attic-py-only-'));
  const both = await mkdtemp(join(tmpdir(), 'attic-both-'));
  try {
    await writeFile(join(pyOnly, 'pyproject.toml'), '[project]\nname = "demo"\n');
    await writeFile(join(both, 'pyproject.toml'), '[project]\nname = "demo"\n');
    await writeFile(join(both, 'package.json'), '{"name":"demo"}\n');

    assert.equal(resolveEcosystem({ ecosystem: 'auto', cwd: pyOnly }), 'pypi');
    assert.equal(resolveEcosystem({ ecosystem: 'auto', cwd: both }), 'npm');
    // Library default stays npm even inside a Python directory.
    assert.equal(resolveEcosystem({ cwd: pyOnly }), 'npm');
  } finally {
    await rm(pyOnly, { recursive: true, force: true });
    await rm(both, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- Fulcio X.509 + PEP 740 bundles

test('extractFulcioRunPointer parses real signed DER and PEM X.509 certificates', () => {
  const runUrl = 'https://github.com/acme/py-pkg/actions/runs/420001/attempts/2';
  const cert = makeFulcioCert({
    [OID_SOURCE_REPO]: 'https://github.com/acme/py-pkg',
    [OID_RUN_INVOCATION]: runUrl,
  });

  // Verify the test fixture really is a valid signed X.509 certificate.
  assert.equal(new X509Certificate(cert.der).verify(cert.publicKey), true);

  for (const encoded of [cert.derBase64, cert.pem, cert.pemBase64]) {
    const { run, note } = extractFulcioRunPointer(encoded);
    assert.equal(note, null);
    assert.deepEqual(run, {
      host: 'https://github.com',
      owner: 'acme',
      repo: 'py-pkg',
      runId: 420001,
      attempt: 2,
      url: runUrl,
    });
  }

  // Also handles critical=true boolean on X.509 Extension entries.
  const criticalCert = makeFulcioCert({ [OID_RUN_INVOCATION]: runUrl }, { critical: true });
  assert.equal(extractFulcioRunPointer(criticalCert.derBase64).run.runId, 420001);

  // Handles IA5String, nested OCTET STRING, and multi-byte DER lengths (0x81 / 0x82).
  const ia5Cert = makeFulcioCert({ [OID_RUN_INVOCATION]: runUrl }, { encoding: 'ia5' });
  assert.equal(extractFulcioRunPointer(ia5Cert.derBase64).run.runId, 420001);

  const nestedCert = makeFulcioCert({ [OID_RUN_INVOCATION]: runUrl }, { encoding: 'nested-octet' });
  assert.equal(extractFulcioRunPointer(nestedCert.derBase64).run.runId, 420001);

  const longUrl = `https://github.com/acme/${'p'.repeat(140)}/actions/runs/420002/attempts/1`;
  const largeCert = makeFulcioCert({
    '1.3.6.1.4.1.57264.1.99': 'x'.repeat(260),
    [OID_SOURCE_REPO]: `https://github.com/acme/${'p'.repeat(140)}`,
    [OID_RUN_INVOCATION]: longUrl,
  });
  const largeRes = extractFulcioRunPointer(largeCert.derBase64);
  assert.equal(largeRes.run.runId, 420002);
  assert.equal(largeRes.run.repo, 'p'.repeat(140));
});

test('missing or unparseable Fulcio run invocation URI records source repository context', () => {
  const noRun = makeFulcioCert({ [OID_SOURCE_REPO]: 'https://github.com/acme/py-pkg' });
  const missing = extractFulcioRunPointer(noRun.derBase64);
  assert.equal(missing.run, null);
  assert.match(missing.note, /1\.3\.6\.1\.4\.1\.57264\.1\.21/);
  assert.match(missing.note, /source repository: https:\/\/github\.com\/acme\/py-pkg/);

  const badRun = makeFulcioCert({
    [OID_SOURCE_REPO]: 'https://gitlab.example.com/acme/py-pkg',
    [OID_RUN_INVOCATION]: 'https://gitlab.example.com/acme/py-pkg/-/pipelines/99',
  });
  const unparseable = extractFulcioRunPointer(badRun.derBase64);
  assert.equal(unparseable.run, null);
  assert.match(unparseable.note, /not an Actions run URL/);
  assert.match(unparseable.note, /source repository: https:\/\/gitlab\.example\.com\/acme\/py-pkg/);

  assert.match(extractFulcioRunPointer('not-a-cert').note, /could not be parsed/);
});

test('PEP 740 handles PyPI Publish v1 (predicate: null) and SLSA v1 fallback', () => {
  const cert = makeFulcioCert({ [OID_RUN_INVOCATION]: 'https://github.com/acme/py-pkg/actions/runs/777/attempts/1' });
  const publishDoc = makePypiPublishBundle(cert.derBase64, PYPI_PUBLISH_PREDICATE, null);
  const pubRes = extractRunPointer(publishDoc);
  assert.equal(pubRes.note, null);
  assert.equal(pubRes.run.runId, 777);

  const slsaDoc = {
    version: 1,
    attestation_bundles: [
      {
        attestations: [
          {
            version: 1,
            envelope: {
              statement: encodeStatement({
                _type: 'https://in-toto.io/Statement/v1',
                predicateType: SLSA_PREDICATE,
                predicate: {
                  runDetails: {
                    metadata: { invocationId: 'https://github.com/acme/py-pkg/actions/runs/888/attempts/3' },
                  },
                },
              }),
            },
          },
        ],
      },
    ],
  };
  const slsaRes = extractRunPointer(slsaDoc);
  assert.equal(slsaRes.note, null);
  assert.equal(slsaRes.run.runId, 888);
  assert.equal(slsaRes.run.attempt, 3);

  assert.match(extractPypiRunPointers({ attestation_bundles: [] }).note, /no attestation bundles/);
  assert.match(extractPypiRunPointers({ attestation_bundles: [{ attestations: [] }] }).note, /no attestations/);
});

// ---------------------------------------------------------------- PyPI collect & resolve

test('collectProvenance reads PyPI releases, skips yanked, prefers whl, and tracks multi-run artifacts', async () => {
  const cert1 = makeFulcioCert({ [OID_RUN_INVOCATION]: 'https://github.com/acme/py-pkg/actions/runs/100/attempts/1' });
  const cert2 = makeFulcioCert({ [OID_RUN_INVOCATION]: 'https://github.com/acme/py-pkg/actions/runs/101/attempts/1' });

  const projectJson = {
    info: { name: 'My_Pkg' },
    releases: {
      '0.9.0': [
        {
          filename: 'my_pkg-0.9.0-py3-none-any.whl',
          upload_time_iso_8601: '2026-08-01T00:00:00Z',
          yanked: false,
        },
      ],
      '1.0.0': [
        // Older sdist comes first in the array, wheel second, plus a yanked wheel.
        {
          filename: 'my_pkg-1.0.0.tar.gz',
          upload_time_iso_8601: '2026-09-01T10:05:00Z',
          yanked: false,
          provenance: 'https://pypi.org/integrity/my-pkg/1.0.0/my_pkg-1.0.0.tar.gz/provenance',
        },
        {
          filename: 'my_pkg-1.0.0-py3-none-any.whl',
          upload_time_iso_8601: '2026-09-01T10:00:00Z',
          yanked: false,
          provenance: 'https://pypi.org/integrity/my-pkg/1.0.0/my_pkg-1.0.0-py3-none-any.whl/provenance',
        },
        {
          filename: 'my_pkg-1.0.0-yanked.whl',
          upload_time_iso_8601: '2026-08-31T00:00:00Z',
          yanked: true,
          provenance: 'https://pypi.org/integrity/my-pkg/1.0.0/my_pkg-1.0.0-yanked.whl/provenance',
        },
      ],
      '1.1.0': [
        // All files yanked -> still kept so all-yanked releases are visible.
        {
          filename: 'my_pkg-1.1.0-py3-none-any.whl',
          upload_time_iso_8601: '2026-09-05T00:00:00Z',
          yanked: true,
          provenance: 'https://pypi.org/integrity/my-pkg/1.1.0/my_pkg-1.1.0-py3-none-any.whl/provenance',
        },
      ],
    },
  };

  const reg = fakePypi({
    [`${PYPI_REGISTRY}/pypi/my-pkg/json`]: projectJson,
    [`${PYPI_REGISTRY}/integrity/my-pkg/1.0.0/my_pkg-1.0.0-py3-none-any.whl/provenance`]: makePypiPublishBundle(
      cert1.derBase64,
    ),
    [`${PYPI_REGISTRY}/integrity/my-pkg/1.0.0/my_pkg-1.0.0.tar.gz/provenance`]: makePypiPublishBundle(cert2.derBase64),
    // 1.1.0 returns 404 from integrity endpoint even though advertised.
  });

  const collected = await collectProvenance('My_Pkg', { ecosystem: 'pypi', ...reg });
  assert.equal(collected.ecosystem, 'pypi');
  assert.equal(collected.package, 'my-pkg');
  assert.equal(collected.registry, PYPI_REGISTRY);

  // Newest-first order, skipping yanked upload_time when non-yanked files exist.
  assert.deepEqual(
    collected.versions.map((v) => v.version),
    ['1.1.0', '1.0.0', '0.9.0'],
  );
  const v100 = collected.versions.find((v) => v.version === '1.0.0');
  assert.equal(v100.publishedAt, '2026-09-01T10:00:00Z');
  assert.equal(v100.run.runId, 100);
  assert.equal(v100.note, 'multiple artifact runs (also #101/1)');

  const v110 = collected.versions.find((v) => v.version === '1.1.0');
  assert.equal(v110.hasAttestation, false);
  assert.match(v110.note, /integrity endpoint returned 404/);

  const v090 = collected.versions.find((v) => v.version === '0.9.0');
  assert.equal(v090.hasAttestation, false);
  assert.equal(v090.note, null);

  // Wheel was requested before tar.gz, with PEP 740 Accept header, and 0.9.0 was not probed.
  const integrityCalls = reg.requests.filter((r) => r.url.includes('/integrity/'));
  assert.deepEqual(
    integrityCalls.map((r) => r.url),
    [
      `${PYPI_REGISTRY}/integrity/my-pkg/1.1.0/my_pkg-1.1.0-py3-none-any.whl/provenance`,
      `${PYPI_REGISTRY}/integrity/my-pkg/1.0.0/my_pkg-1.0.0-py3-none-any.whl/provenance`,
      `${PYPI_REGISTRY}/integrity/my-pkg/1.0.0/my_pkg-1.0.0.tar.gz/provenance`,
    ],
  );
  assert.ok(integrityCalls.every((r) => r.accept === 'application/vnd.pypi.integrity.v1+json'));
  assert.equal(reg.requests.some((r) => r.url.includes('0.9.0')), false);
});

test('PyPI --probe-all checks unadvertised files and unknown project throws 404 RegistryError', async () => {
  const cert = makeFulcioCert({ [OID_RUN_INVOCATION]: 'https://github.com/acme/py-pkg/actions/runs/500/attempts/1' });
  const reg = fakePypi({
    [`${PYPI_REGISTRY}/pypi/my-pkg/json`]: {
      releases: {
        '1.0.0': [{ filename: 'my_pkg-1.0.0.tar.gz', upload_time_iso_8601: '2026-09-01T00:00:00Z', yanked: false }],
      },
    },
    [`${PYPI_REGISTRY}/integrity/my-pkg/1.0.0/my_pkg-1.0.0.tar.gz/provenance`]: makePypiPublishBundle(cert.derBase64),
  });

  const collected = await collectProvenance('my-pkg', { ecosystem: 'pypi', probeAll: true, ...reg });
  assert.equal(collected.versions[0].hasAttestation, true);
  assert.equal(collected.versions[0].run.runId, 500);

  await assert.rejects(
    () => collectProvenance('missing-pkg', { ecosystem: 'pypi', ...reg }),
    (err) => err instanceof RegistryError && err.status === 404 && /no package named "missing-pkg"/.test(err.message),
  );
});

test('resolveProvenance handles PyPI archived, missing, and out-of-scope runs', async () => {
  const inScopeCert = makeFulcioCert({
    [OID_RUN_INVOCATION]: 'https://github.com/acme/py-pkg/actions/runs/200/attempts/1',
  });
  const missingCert = makeFulcioCert({
    [OID_RUN_INVOCATION]: 'https://github.com/acme/py-pkg/actions/runs/199/attempts/1',
  });
  const otherRepoCert = makeFulcioCert({
    [OID_RUN_INVOCATION]: 'https://github.com/other/fork/actions/runs/300/attempts/1',
  });

  const reg = fakePypi({
    [`${PYPI_REGISTRY}/pypi/py-pkg/json`]: {
      releases: {
        '1.2.0': [
          {
            filename: 'py_pkg-1.2.0-py3-none-any.whl',
            upload_time_iso_8601: '2026-09-09T02:00:00Z',
            provenance: 'yes',
          },
        ],
        '1.1.0': [
          {
            filename: 'py_pkg-1.1.0-py3-none-any.whl',
            upload_time_iso_8601: '2026-09-08T02:00:00Z',
            provenance: 'yes',
          },
        ],
        '1.0.0': [
          {
            filename: 'py_pkg-1.0.0-py3-none-any.whl',
            upload_time_iso_8601: '2026-09-07T02:00:00Z',
            provenance: 'yes',
          },
        ],
      },
    },
    [`${PYPI_REGISTRY}/integrity/py-pkg/1.2.0/py_pkg-1.2.0-py3-none-any.whl/provenance`]: makePypiPublishBundle(
      inScopeCert.derBase64,
    ),
    [`${PYPI_REGISTRY}/integrity/py-pkg/1.1.0/py_pkg-1.1.0-py3-none-any.whl/provenance`]: makePypiPublishBundle(
      missingCert.derBase64,
    ),
    [`${PYPI_REGISTRY}/integrity/py-pkg/1.0.0/py_pkg-1.0.0-py3-none-any.whl/provenance`]: makePypiPublishBundle(
      otherRepoCert.derBase64,
    ),
  });

  const dir = await makeArchive({ runs: [runRecord(200)] });
  try {
    const collected = await collectProvenance('py-pkg', { ecosystem: 'pypi', ...reg });
    const result = await resolveProvenance({
      collected,
      archive: await openArchive(dir),
      scope: { owner: 'acme', repo: 'py-pkg' },
      window: WINDOW,
    });
    assert.equal(result.ecosystem, 'pypi');
    assert.equal(result.counts.archived, 1);
    assert.equal(result.counts.missing, 1);
    assert.equal(result.counts.outOfScope, 1);
    assert.equal(result.unarchivedAtRisk, 1);
    assert.deepEqual(result.otherRepos, ['other/fork']);

    const text = formatProvenance(result, 'actions-attic backfill acme/py-pkg');
    assert.match(text, /py-pkg: 3 published versions, 3 with provenance/);
    assert.match(text, /1 provenance-referenced run is not in the attic/);
    assert.match(text, /other\/fork/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- CLI end-to-end

async function servePypi(routes) {
  const server = createServer((req, res) => {
    const body = routes[req.url];
    if (body === undefined) {
      res.writeHead(404, json).end('{"message":"Not Found"}');
      return;
    }
    res.writeHead(200, json).end(JSON.stringify(body));
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise((d) => server.close(d)) };
}

async function attic(args, cwd = root) {
  const env = { ...process.env, GITHUB_TOKEN: '', GH_TOKEN: '', ACTIONS_ATTIC_TOKEN: '', PATH: '', NPM_CONFIG_REGISTRY: '' };
  try {
    const { stdout, stderr } = await exec(process.execPath, [BIN, ...args], { cwd, env, maxBuffer: 32 * 1024 * 1024 });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

test('CLI --ecosystem pypi, --pypi, pyproject.toml auto-detection, and --fail-on-unarchived', async () => {
  const cert200 = makeFulcioCert({
    [OID_RUN_INVOCATION]: 'https://github.com/acme/py-pkg/actions/runs/200/attempts/1',
  });
  const cert199 = makeFulcioCert({
    [OID_RUN_INVOCATION]: 'https://github.com/acme/py-pkg/actions/runs/199/attempts/1',
  });

  const server = await servePypi({
    '/pypi/py-pkg/json': {
      releases: {
        '1.2.0': [
          {
            filename: 'py_pkg-1.2.0-py3-none-any.whl',
            upload_time_iso_8601: '2026-09-09T02:00:00Z',
            provenance: 'yes',
          },
        ],
        '1.1.0': [
          {
            filename: 'py_pkg-1.1.0-py3-none-any.whl',
            upload_time_iso_8601: '2026-09-08T02:00:00Z',
            provenance: 'yes',
          },
        ],
      },
    },
    '/integrity/py-pkg/1.2.0/py_pkg-1.2.0-py3-none-any.whl/provenance': makePypiPublishBundle(cert200.derBase64),
    '/integrity/py-pkg/1.1.0/py_pkg-1.1.0-py3-none-any.whl/provenance': makePypiPublishBundle(cert199.derBase64),
  });

  const dir = await makeArchive({ runs: [runRecord(200)] });
  const pyDir = await mkdtemp(join(tmpdir(), 'attic-py-cwd-'));
  try {
    await writeFile(join(pyDir, 'pyproject.toml'), '[project]\nname = "py-pkg"\n');

    const failRes = await attic([
      'provenance',
      'py-pkg',
      '--ecosystem',
      'pypi',
      '--registry',
      server.url,
      '--archive',
      dir,
      '--retention-days',
      '1',
      '--fail-on-unarchived',
    ]);
    assert.equal(failRes.code, 1);
    assert.match(failRes.stdout, /py-pkg: 2 published versions, 2 with provenance/);
    assert.match(failRes.stdout, /1 provenance-referenced run is not in the attic/);

    const pypiFlag = await attic([
      'provenance',
      'py-pkg',
      '--pypi',
      server.url,
      '--archive',
      dir,
      '--retention-days',
      '1',
      '--json',
    ]);
    assert.equal(pypiFlag.code, 0);
    const parsed = JSON.parse(pypiFlag.stdout);
    assert.equal(parsed.ecosystem, 'pypi');
    assert.equal(parsed.unarchivedAtRisk, 1);

    const autoCwd = await attic(
      ['provenance', 'py-pkg', '--registry', server.url, '--archive', dir, '--retention-days', '1', '--json'],
      pyDir,
    );
    assert.equal(autoCwd.code, 0);
    assert.equal(JSON.parse(autoCwd.stdout).ecosystem, 'pypi');

    const badEco = await attic(['provenance', 'py-pkg', '--ecosystem', 'cargo']);
    assert.equal(badEco.code, 2);
    assert.match(badEco.stderr, /--ecosystem must be npm, pypi, or auto/);

    const conflict = await attic(['provenance', 'py-pkg', '--ecosystem', 'npm', '--pypi', server.url]);
    assert.equal(conflict.code, 2);
    assert.match(conflict.stderr, /--pypi cannot be used with --ecosystem npm/);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await rm(pyDir, { recursive: true, force: true });
    await server.close();
  }
});
