import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { Api } from '../lib/api.js';
import {
  ATTIC_SNAPSHOT_PREDICATE,
  DEFAULT_ATTESTATION_LOG_PATH,
  DEFAULT_ATTESTATION_PATH,
  DSSE_IN_TOTO_PAYLOAD_TYPE,
  IN_TOTO_STATEMENT_TYPE,
  computeSnapshotDigest,
  dssePae,
  ed25519KeyId,
  generateAttestationKeyPair,
  signDsseEnvelope,
  verifyAnchorLog,
  verifyDsseEnvelope,
  verifySnapshotAttestation,
} from '../lib/attestation.js';
import { RefBackend, gitBlobSha } from '../lib/backend.js';
import { makeGitServer } from './helpers/fake-git.mjs';

const quiet = () => {};

function apiFor(fetchImpl) {
  return new Api({ token: 't', maxRequests: 5000, fetchImpl, log: quiet, warn: quiet, sleep: async () => {} });
}

test('dssePae encodes DSSE v1.0 pre-authentication framing with exact byte lengths', () => {
  const payload = Buffer.from('hello world', 'utf8');
  const pae = dssePae('http://example.com/HelloWorld', payload);
  assert.equal(pae.toString('utf8'), 'DSSEv1 29 http://example.com/HelloWorld 11 hello world');

  // UTF-8 multi-byte characters must use byte length, not JS UTF-16 code units.
  const utf8Type = 'application/vnd.test+µ';
  const utf8Body = Buffer.from('café', 'utf8');
  const utf8Pae = dssePae(utf8Type, utf8Body);
  assert.equal(
    utf8Pae.toString('utf8'),
    `DSSEv1 ${Buffer.byteLength(utf8Type, 'utf8')} ${utf8Type} ${utf8Body.length} café`,
  );
});

test('signDsseEnvelope and verifyDsseEnvelope verify valid signatures and reject tampering or wrong keys', () => {
  const kp1 = generateAttestationKeyPair();
  const kp2 = generateAttestationKeyPair();
  const body = JSON.stringify({ hello: 'attic', count: 42 });

  const envelope = signDsseEnvelope(DSSE_IN_TOTO_PAYLOAD_TYPE, body, kp1.privateKeyPem);
  assert.equal(envelope.signatures.length, 1);
  assert.equal(envelope.signatures[0].keyid, kp1.keyId);
  assert.equal(ed25519KeyId(kp1.privateKeyPem), kp1.keyId);
  assert.equal(ed25519KeyId(kp1.publicKeyPem), kp1.keyId);

  const ok = verifyDsseEnvelope(envelope, kp1.publicKeyPem, {
    expectedPayloadType: DSSE_IN_TOTO_PAYLOAD_TYPE,
    expectedKeyId: kp1.keyId,
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.keyId, kp1.keyId);
  assert.equal(ok.payload.toString('utf8'), body);

  // Wrong Ed25519 public key must fail verification cleanly.
  const wrongKey = verifyDsseEnvelope(envelope, kp2.publicKeyPem);
  assert.equal(wrongKey.valid, false);
  assert.match(wrongKey.reason, /signature verification failed/i);

  // Tampered payload must fail verification.
  const tamperedPayload = {
    ...envelope,
    payload: Buffer.from(JSON.stringify({ hello: 'attic', count: 43 }), 'utf8').toString('base64'),
  };
  const badPayload = verifyDsseEnvelope(tamperedPayload, kp1.publicKeyPem);
  assert.equal(badPayload.valid, false);
  assert.match(badPayload.reason, /signature verification failed/i);

  // Tampered payloadType must fail verification (bound by PAE).
  const tamperedType = { ...envelope, payloadType: 'application/json' };
  const badType = verifyDsseEnvelope(tamperedType, kp1.publicKeyPem);
  assert.equal(badType.valid, false);

  // Tampered signature byte must fail verification.
  const sigBuf = Buffer.from(envelope.signatures[0].sig, 'base64');
  sigBuf[0] ^= 0x01;
  const tamperedSig = {
    ...envelope,
    signatures: [{ keyid: kp1.keyId, sig: sigBuf.toString('base64') }],
  };
  assert.equal(verifyDsseEnvelope(tamperedSig, kp1.publicKeyPem).valid, false);

  // Key ID filter mismatch rejects cleanly.
  const badKeyId = verifyDsseEnvelope(envelope, kp1.publicKeyPem, { expectedKeyId: 'sha256:other' });
  assert.equal(badKeyId.valid, false);
  assert.match(badKeyId.reason, /no signature found/i);

  // Non-canonical base64 payload rejects cleanly.
  const badB64 = verifyDsseEnvelope({ ...envelope, payload: 'not!valid!base64' }, kp1.publicKeyPem);
  assert.equal(badB64.valid, false);
  assert.match(badB64.reason, /base64/i);
});

test('non-Ed25519 keys are rejected loudly', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  assert.throws(
    () => signDsseEnvelope(DSSE_IN_TOTO_PAYLOAD_TYPE, '{}', privateKey),
    /expected an Ed25519 private key/i,
  );
  assert.throws(
    () => verifyDsseEnvelope({ payloadType: DSSE_IN_TOTO_PAYLOAD_TYPE, payload: 'e30=', signatures: [] }, publicKey),
    /expected an Ed25519 public key/i,
  );
});

test('RefBackend without attestation option stays 100% backwards-compatible', async () => {
  const git = makeGitServer();
  const backend = await RefBackend.open(apiFor(git.fetchImpl), 'acme', 'widget', 'refs/attic/archive');
  backend.write('manifest.json', '{"schemaVersion":3}\n');
  backend.write('runs/2026-08.jsonl', '{"id":1}\n');
  const result = await backend.commit('attic: unsigned');

  assert.ok(result);
  assert.equal(result.attestation, undefined);
  assert.deepEqual(result.changed, ['manifest.json', 'runs/2026-08.jsonl']);
  assert.equal(git.state.commits, 1, 'only one commit made when attestation is disabled');
  assert.equal(await backend.read(DEFAULT_ATTESTATION_PATH), null);
});

test('RefBackend opt-in DSSE attestation binds commit, tree, and snapshot digest and verifies offline', async () => {
  const kp = generateAttestationKeyPair();
  const wrongKp = generateAttestationKeyPair();
  const git = makeGitServer();
  const fixedNow = () => new Date('2026-12-20T12:00:00.000Z');

  const backend = await RefBackend.open(apiFor(git.fetchImpl), 'acme', 'widget', 'refs/attic/archive', {
    attestation: { privateKey: kp.privateKeyPem, now: fixedNow },
  });

  backend.write('manifest.json', '{"schemaVersion":3}\n');
  backend.write('runs/2026-08.jsonl', '{"id":101}\n');
  const res = await backend.commit('attic: signed first');

  assert.ok(res);
  assert.ok(res.attestation);
  assert.equal(res.attestation.path, DEFAULT_ATTESTATION_PATH);
  assert.equal(res.attestation.logPath, DEFAULT_ATTESTATION_LOG_PATH);
  assert.equal(res.attestation.keyId, kp.keyId);
  assert.equal(git.refs.get('attic/archive'), res.sha);

  // Anchor commit points to data commit as its parent; data commit has no parent on first run.
  const anchorCommit = git.commits.get(res.sha);
  const dataCommit = git.commits.get(res.attestation.commitSha);
  assert.ok(anchorCommit);
  assert.ok(dataCommit);
  assert.deepEqual(anchorCommit.parents, [res.attestation.commitSha]);
  assert.deepEqual(dataCommit.parents, []);
  assert.equal(dataCommit.tree.sha, res.attestation.treeSha);

  // Envelope reads back from the archive ref and verifies offline.
  const storedRaw = await backend.read(DEFAULT_ATTESTATION_PATH);
  assert.ok(storedRaw);
  const storedEnvelope = JSON.parse(storedRaw);

  const treeEntries = new Map([
    ['manifest.json', gitBlobSha('{"schemaVersion":3}\n')],
    ['runs/2026-08.jsonl', gitBlobSha('{"id":101}\n')],
  ]);

  const verified = verifySnapshotAttestation(storedEnvelope, kp.publicKeyPem, {
    expectedRepository: 'acme/widget',
    expectedRef: 'refs/attic/archive',
    expectedCommitSha: res.attestation.commitSha,
    expectedTreeSha: res.attestation.treeSha,
    treeEntries,
  });
  assert.equal(verified.valid, true);
  assert.equal(verified.keyId, kp.keyId);
  assert.equal(verified.statement._type, IN_TOTO_STATEMENT_TYPE);
  assert.equal(verified.statement.predicateType, ATTIC_SNAPSHOT_PREDICATE);
  assert.equal(verified.statement.predicate.anchoredAt, '2026-12-20T12:00:00.000Z');
  assert.equal(verified.statement.predicate.parentCommitSha, null);
  assert.equal(verified.statement.predicate.entryCount, 2);
  assert.deepEqual(
    verified.statement.predicate.changed.map((c) => c.path),
    ['manifest.json', 'runs/2026-08.jsonl'],
  );

  // Wrong public key is rejected.
  const wrongKeyRes = verifySnapshotAttestation(storedEnvelope, wrongKp.publicKeyPem);
  assert.equal(wrongKeyRes.valid, false);
  assert.match(wrongKeyRes.reason, /signature verification failed/i);

  // Tampered payload in envelope is rejected.
  const tamperedStmt = structuredClone(verified.statement);
  tamperedStmt.predicate.commitSha = 'c000000000000000000000000000000000000999';
  const tamperedEnv = {
    ...storedEnvelope,
    payload: Buffer.from(JSON.stringify(tamperedStmt), 'utf8').toString('base64'),
  };
  const tamperedRes = verifySnapshotAttestation(tamperedEnv, kp.publicKeyPem);
  assert.equal(tamperedRes.valid, false);
  assert.match(tamperedRes.reason, /signature verification failed/i);

  // Tampered archive tree file is caught by snapshot digest recomputation.
  const tamperedTree = new Map(treeEntries);
  tamperedTree.set('runs/2026-08.jsonl', gitBlobSha('{"id":999}\n'));
  const digestMismatch = verifySnapshotAttestation(storedEnvelope, kp.publicKeyPem, {
    treeEntries: tamperedTree,
  });
  assert.equal(digestMismatch.valid, false);
  assert.match(digestMismatch.reason, /snapshot digest mismatch/i);

  // Second commit chains parentCommitSha and appends to anchors.jsonl; unchanged commit is a no-op.
  const second = await RefBackend.open(apiFor(git.fetchImpl), 'acme', 'widget', 'refs/attic/archive', {
    attestation: { privateKey: kp.privateKeyPem, keyId: 'custom-key-1', now: () => new Date('2026-12-21T00:00:00.000Z') },
  });
  second.write('runs/2026-09.jsonl', '{"id":202}\n');
  const res2 = await second.commit('attic: second');
  assert.ok(res2 && res2.attestation);
  assert.equal(res2.attestation.keyId, 'custom-key-1');
  assert.equal(res2.attestation.statement.predicate.parentCommitSha, res.sha);

  const logRaw = await second.read(DEFAULT_ATTESTATION_LOG_PATH);
  assert.ok(logRaw);
  const logLines = logRaw.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(logLines.length, 2);
  assert.equal(verifySnapshotAttestation(logLines[0], kp.publicKeyPem).valid, true);
  assert.equal(verifySnapshotAttestation(logLines[1], kp.publicKeyPem, { expectedKeyId: 'custom-key-1' }).valid, true);

  // Unchanged write produces no commit and no extra attestation.
  const third = await RefBackend.open(apiFor(git.fetchImpl), 'acme', 'widget', 'refs/attic/archive', {
    attestation: { privateKey: kp.privateKeyPem },
  });
  third.write('runs/2026-09.jsonl', '{"id":202}\n');
  assert.equal(await third.commit('attic: noop'), null);
});

test('RefBackend attestation survives a 422 ref-creation race and binds the retried snapshot', async () => {
  const kp = generateAttestationKeyPair();
  const git = makeGitServer({ failRefCreate: 1 });
  const warnings = [];
  const backend = await RefBackend.open(apiFor(git.fetchImpl), 'acme', 'widget', 'refs/attic/archive', {
    warn: (m) => warnings.push(m),
    attestation: { privateKey: kp.privateKeyPem, logPath: null },
  });
  backend.write('manifest.json', '{"a":1}\n');
  const res = await backend.commit('attic: raced');

  assert.ok(res && res.attestation);
  assert.equal(res.attestation.logPath, null);
  assert.equal(await backend.read(DEFAULT_ATTESTATION_LOG_PATH), null);
  assert.ok(warnings.some((w) => /moved under us/.test(w)));

  // The retried snapshot includes both the racing file and our staged file.
  const expectedEntries = new Map([
    ['.attic-race', gitBlobSha('race')],
    ['manifest.json', gitBlobSha('{"a":1}\n')],
  ]);
  const { digest } = computeSnapshotDigest(expectedEntries);
  const verified = verifySnapshotAttestation(res.attestation.envelope, kp.publicKeyPem, {
    expectedCommitSha: res.attestation.commitSha,
    expectedTreeSha: res.attestation.treeSha,
    expectedSnapshotDigest: digest,
    treeEntries: expectedEntries,
  });
  assert.equal(verified.valid, true);
  assert.equal(verified.statement.predicate.entryCount, 2);
});

test('RefBackend rejects invalid attestation keys before issuing API requests', async () => {
  const git = makeGitServer();
  const api = apiFor(git.fetchImpl);
  await assert.rejects(
    RefBackend.open(api, 'acme', 'widget', 'refs/attic/archive', {
      attestation: { privateKey: 'not-a-pem-key' },
    }),
  );
  assert.equal(api.requests, 0, 'failed fast before any GitHub API call');
});

test('verifyAnchorLog validates full anchor history and rejects tampering or replays', async () => {
  const kp = generateAttestationKeyPair();
  const git = makeGitServer();
  const backend = await RefBackend.open(apiFor(git.fetchImpl), 'acme', 'widget', 'refs/attic/archive', {
    attestation: { privateKey: kp.privateKeyPem, keyId: kp.keyId, now: () => new Date('2026-12-30T12:00:00Z') },
  });

  backend.write('manifest.json', '{"schemaVersion":3}\n');
  backend.write('runs/2026-12.jsonl', '{"id":1}\n');
  await backend.commit('first');

  backend.write('runs/2026-12.jsonl', '{"id":1}\n{"id":2}\n');
  await backend.commit('second');

  const logRaw = await backend.read(DEFAULT_ATTESTATION_LOG_PATH);
  assert.ok(logRaw);
  const ok = verifyAnchorLog(logRaw, kp.publicKeyPem, {
    expectedRepository: 'acme/widget',
    expectedRef: 'refs/attic/archive',
    expectedKeyId: kp.keyId,
  });
  assert.equal(ok.valid, true);
  assert.equal(ok.count, 2);
  assert.deepEqual(ok.keyIds, [kp.keyId]);

  const lines = logRaw.trim().split('\n');
  const dup = verifyAnchorLog(`${lines[0]}\n${lines[0]}\n`, kp.publicKeyPem);
  assert.equal(dup.valid, false);
  assert.match(dup.reason, /repeats commitSha/);

  const wrongRepo = verifyAnchorLog(logRaw, kp.publicKeyPem, { expectedRepository: 'other/repo' });
  assert.equal(wrongRepo.valid, false);
  assert.match(wrongRepo.reason, /line 1 failed verification/);
  assert.equal(verifyAnchorLog('', kp.publicKeyPem).valid, false);
});
