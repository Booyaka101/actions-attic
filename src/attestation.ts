/**
 * Offline DSSE v1.0 + Ed25519 attestation anchoring and verification for archive
 * snapshots. Uses only Node's built-in `node:crypto` so zero external crypto
 * dependencies are introduced.
 */

import {
  type KeyObject,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
} from 'node:crypto';

export const DSSE_IN_TOTO_PAYLOAD_TYPE = 'application/vnd.in-toto+json';
export const IN_TOTO_STATEMENT_TYPE = 'https://in-toto.io/Statement/v1';
export const ATTIC_SNAPSHOT_PREDICATE = 'https://actions-attic.dev/attestations/snapshot/v1';
export const DEFAULT_ATTESTATION_PATH = 'attestations/latest.dsse.json';
export const DEFAULT_ATTESTATION_LOG_PATH = 'attestations/anchors.jsonl';

export type KeyInput = string | Buffer | KeyObject;

export interface DsseSignature {
  keyid: string;
  sig: string;
}

export interface DsseEnvelope {
  payloadType: string;
  payload: string;
  signatures: DsseSignature[];
}

export interface SnapshotChangedEntry {
  path: string;
  gitBlobSha1: string;
  sha256: string;
}

export interface AtticSnapshotPredicate {
  repository: string;
  ref: string;
  commitSha: string;
  treeSha: string;
  parentCommitSha: string | null;
  snapshotDigest: string;
  entryCount: number;
  message: string;
  anchoredAt: string;
  changed: SnapshotChangedEntry[];
}

export interface InTotoSubject {
  name: string;
  digest: Record<string, string>;
}

export interface InTotoStatement<P = AtticSnapshotPredicate> {
  _type: typeof IN_TOTO_STATEMENT_TYPE;
  subject: InTotoSubject[];
  predicateType: string;
  predicate: P;
}

export interface AttestationSignerOptions {
  /** Ed25519 private key (PEM string, DER/PEM Buffer, or KeyObject). */
  privateKey: KeyInput;
  /** Optional key identifier. Defaults to `sha256:<spki-der-digest>` of the public key. */
  keyId?: string;
  /** Archive path where the latest DSSE envelope is stored. Default: `attestations/latest.dsse.json`. */
  path?: string;
  /**
   * Archive path where each anchor envelope is appended as JSONL.
   * Default: `attestations/anchors.jsonl`. Set to `null` to write only the latest envelope.
   */
  logPath?: string | null;
  /** Clock override for deterministic timestamps in tests. */
  now?: () => Date;
}

export interface AttestationAnchorResult {
  path: string;
  logPath: string | null;
  commitSha: string;
  treeSha: string;
  snapshotDigest: string;
  keyId: string;
  envelope: DsseEnvelope;
  statement: InTotoStatement<AtticSnapshotPredicate>;
}

export interface VerifyDsseOptions {
  expectedPayloadType?: string;
  expectedKeyId?: string;
}

export interface VerifyDsseResult {
  valid: boolean;
  reason?: string;
  keyId?: string;
  payload?: Buffer;
}

export interface VerifySnapshotAttestationOptions {
  expectedRepository?: string;
  expectedRef?: string;
  expectedCommitSha?: string;
  expectedTreeSha?: string;
  expectedSnapshotDigest?: string;
  expectedKeyId?: string;
  /** Optional archive `(path, gitBlobSha1)` entries to recompute and cross-check `snapshotDigest`. */
  treeEntries?: Iterable<[string, string]>;
  /** Extra paths or prefixes (ending in `/`) to exclude when recomputing `snapshotDigest`. */
  excludePaths?: string[];
}

export interface VerifySnapshotAttestationResult {
  valid: boolean;
  reason?: string;
  keyId?: string;
  statement?: InTotoStatement<AtticSnapshotPredicate>;
}

export interface VerifyAnchorLogResult {
  valid: boolean;
  reason?: string;
  count: number;
  keyIds: string[];
  latestCommitSha?: string;
  latestSnapshotDigest?: string;
  anchors: InTotoStatement<AtticSnapshotPredicate>[];
}

function isKeyObject(input: KeyInput): input is KeyObject {
  return typeof input !== 'string' && !Buffer.isBuffer(input);
}

function asEd25519PrivateKey(input: KeyInput): KeyObject {
  const key = isKeyObject(input) ? input : createPrivateKey(input);
  if (key.type !== 'private') {
    throw new Error(`expected an Ed25519 private key, got ${key.type} key`);
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`expected an Ed25519 private key, got ${key.asymmetricKeyType ?? 'unknown'}`);
  }
  return key;
}

function asEd25519PublicKey(input: KeyInput): KeyObject {
  const key = isKeyObject(input) ? (input.type === 'private' ? createPublicKey(input) : input) : createPublicKey(input);
  if (key.type !== 'public') {
    throw new Error(`expected an Ed25519 public key, got ${key.type} key`);
  }
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error(`expected an Ed25519 public key, got ${key.asymmetricKeyType ?? 'unknown'}`);
  }
  return key;
}

/**
 * Deterministic `sha256:<hex>` key identifier derived from the Ed25519 public
 * key's SubjectPublicKeyInfo DER encoding. Accepts either the private or public key.
 */
export function ed25519KeyId(key: KeyInput): string {
  const pub = asEd25519PublicKey(key);
  const der = pub.export({ type: 'spki', format: 'der' });
  const digest = createHash('sha256').update(der).digest('hex');
  return `sha256:${digest}`;
}

/** Validate that `key` is a usable Ed25519 private key and return its deterministic key ID. */
export function assertEd25519PrivateKey(key: KeyInput): string {
  return ed25519KeyId(asEd25519PrivateKey(key));
}

/** Convenience generator for Ed25519 PEM key pairs using `node:crypto`. */
export function generateAttestationKeyPair(): { privateKeyPem: string; publicKeyPem: string; keyId: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return { privateKeyPem, publicKeyPem, keyId: ed25519KeyId(publicKey) };
}

/**
 * DSSE v1.0 Pre-Authentication Encoding (PAE):
 *   "DSSEv1" + SP + LEN(payloadType) + SP + payloadType + SP + LEN(payload) + SP + payload
 */
export function dssePae(payloadType: string, payload: Buffer): Buffer {
  const typeBytes = Buffer.from(payloadType, 'utf8');
  return Buffer.concat([
    Buffer.from(`DSSEv1 ${typeBytes.length} `, 'utf8'),
    typeBytes,
    Buffer.from(` ${payload.length} `, 'utf8'),
    payload,
  ]);
}

function isExcludedPath(path: string, exclusions: string[]): boolean {
  for (const rule of exclusions) {
    if (rule.endsWith('/')) {
      if (path.startsWith(rule)) return true;
    } else if (path === rule) {
      return true;
    }
  }
  return false;
}

/**
 * Compute a canonical SHA-256 snapshot digest over all `(path, gitBlobSha1)` tree
 * entries, excluding attestation anchor files (`attestations/` by default).
 */
export function computeSnapshotDigest(
  entries: Iterable<[string, string]>,
  excludePaths: string[] = ['attestations/'],
): { digest: string; entryCount: number } {
  const normalized: [string, string][] = [];
  for (const [path, sha] of entries) {
    if (isExcludedPath(path, excludePaths)) continue;
    normalized.push([path, sha]);
  }
  normalized.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const hash = createHash('sha256');
  for (const [path, sha] of normalized) {
    hash.update(path, 'utf8');
    hash.update('\0');
    hash.update(sha, 'utf8');
    hash.update('\n');
  }
  return { digest: hash.digest('hex'), entryCount: normalized.length };
}

/** Construct a canonical in-toto Statement v1 binding a git archive commit, tree, and snapshot digest. */
export function createSnapshotStatement(predicate: AtticSnapshotPredicate): InTotoStatement<AtticSnapshotPredicate> {
  const changed = [...predicate.changed].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [
      {
        name: `${predicate.repository}@${predicate.ref}`,
        digest: {
          sha256: predicate.snapshotDigest,
          gitCommit: predicate.commitSha,
          gitTree: predicate.treeSha,
        },
      },
    ],
    predicateType: ATTIC_SNAPSHOT_PREDICATE,
    predicate: { ...predicate, changed },
  };
}

/** Sign an arbitrary payload into a DSSE v1.0 envelope using Ed25519. */
export function signDsseEnvelope(
  payloadType: string,
  payload: Buffer | string,
  privateKey: KeyInput,
  keyId?: string,
): DsseEnvelope {
  if (!payloadType || typeof payloadType !== 'string') {
    throw new Error('DSSE payloadType must be a non-empty string');
  }
  const keyObj = asEd25519PrivateKey(privateKey);
  const payloadBytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
  const pae = dssePae(payloadType, payloadBytes);
  const sigBytes = sign(null, pae, keyObj);
  return {
    payloadType,
    payload: payloadBytes.toString('base64'),
    signatures: [
      {
        keyid: keyId ?? ed25519KeyId(keyObj),
        sig: sigBytes.toString('base64'),
      },
    ],
  };
}

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function decodeStrictBase64(value: string): Buffer | null {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0 || !BASE64_RE.test(value)) {
    return null;
  }
  const decoded = Buffer.from(value, 'base64');
  return decoded.toString('base64') === value ? decoded : null;
}

/**
 * Verify a DSSE v1.0 envelope offline against an Ed25519 public key.
 * Returns `{ valid: false, reason }` for tampered payloads, wrong keys, or malformed envelopes.
 */
export function verifyDsseEnvelope(
  envelope: unknown,
  publicKey: KeyInput,
  opts: VerifyDsseOptions = {},
): VerifyDsseResult {
  const pubKey = asEd25519PublicKey(publicKey);

  if (!envelope || typeof envelope !== 'object') {
    return { valid: false, reason: 'DSSE envelope must be a JSON object' };
  }
  const env = envelope as Record<string, unknown>;
  if (typeof env.payloadType !== 'string' || env.payloadType.length === 0) {
    return { valid: false, reason: 'DSSE envelope missing payloadType' };
  }
  if (opts.expectedPayloadType && env.payloadType !== opts.expectedPayloadType) {
    return {
      valid: false,
      reason: `unexpected payloadType "${env.payloadType}", expected "${opts.expectedPayloadType}"`,
    };
  }
  if (typeof env.payload !== 'string') {
    return { valid: false, reason: 'DSSE envelope missing base64 payload' };
  }
  const payloadBytes = decodeStrictBase64(env.payload);
  if (!payloadBytes) {
    return { valid: false, reason: 'DSSE envelope payload is not valid canonical base64' };
  }
  if (!Array.isArray(env.signatures) || env.signatures.length === 0) {
    return { valid: false, reason: 'DSSE envelope has no signatures' };
  }

  const pae = dssePae(env.payloadType, payloadBytes);
  let matchedKeyIdCount = 0;

  for (const entry of env.signatures) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    if (typeof rec.keyid !== 'string' || typeof rec.sig !== 'string') continue;
    if (opts.expectedKeyId && rec.keyid !== opts.expectedKeyId) continue;
    matchedKeyIdCount++;

    const sigBytes = decodeStrictBase64(rec.sig);
    if (!sigBytes || sigBytes.length !== 64) continue;
    if (verify(null, pae, pubKey, sigBytes)) {
      return { valid: true, keyId: rec.keyid, payload: payloadBytes };
    }
  }

  if (opts.expectedKeyId && matchedKeyIdCount === 0) {
    return { valid: false, reason: `no signature found for keyid "${opts.expectedKeyId}"` };
  }
  return { valid: false, reason: 'Ed25519 signature verification failed' };
}

/**
 * Verify an `actions-attic` snapshot DSSE attestation offline against an Ed25519
 * public key and optional expected commit/tree/snapshot bindings.
 */
export function verifySnapshotAttestation(
  envelope: unknown,
  publicKey: KeyInput,
  opts: VerifySnapshotAttestationOptions = {},
): VerifySnapshotAttestationResult {
  const dsse = verifyDsseEnvelope(envelope, publicKey, {
    expectedPayloadType: DSSE_IN_TOTO_PAYLOAD_TYPE,
    expectedKeyId: opts.expectedKeyId,
  });
  if (!dsse.valid || !dsse.payload) {
    return { valid: false, reason: dsse.reason ?? 'DSSE signature invalid' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(dsse.payload.toString('utf8'));
  } catch {
    return { valid: false, reason: 'DSSE payload is not valid JSON' };
  }

  if (!parsed || typeof parsed !== 'object') {
    return { valid: false, reason: 'in-toto statement must be a JSON object' };
  }
  const stmt = parsed as Record<string, unknown>;
  if (stmt._type !== IN_TOTO_STATEMENT_TYPE) {
    return { valid: false, reason: `unexpected statement _type "${String(stmt._type)}"` };
  }
  if (stmt.predicateType !== ATTIC_SNAPSHOT_PREDICATE) {
    return { valid: false, reason: `unexpected predicateType "${String(stmt.predicateType)}"` };
  }
  if (!Array.isArray(stmt.subject) || stmt.subject.length === 0 || !stmt.subject[0] || typeof stmt.subject[0] !== 'object') {
    return { valid: false, reason: 'in-toto statement missing subject' };
  }
  if (!stmt.predicate || typeof stmt.predicate !== 'object') {
    return { valid: false, reason: 'in-toto statement missing predicate' };
  }

  const subject = stmt.subject[0] as { name?: unknown; digest?: Record<string, unknown> };
  const predicate = stmt.predicate as Partial<AtticSnapshotPredicate>;
  const digest = subject.digest ?? {};

  if (
    typeof predicate.repository !== 'string' ||
    typeof predicate.ref !== 'string' ||
    typeof predicate.commitSha !== 'string' ||
    typeof predicate.treeSha !== 'string' ||
    typeof predicate.snapshotDigest !== 'string' ||
    typeof predicate.entryCount !== 'number'
  ) {
    return { valid: false, reason: 'snapshot predicate is missing required fields' };
  }

  if (
    digest.sha256 !== predicate.snapshotDigest ||
    digest.gitCommit !== predicate.commitSha ||
    digest.gitTree !== predicate.treeSha
  ) {
    return { valid: false, reason: 'in-toto subject digests do not match snapshot predicate' };
  }
  if (subject.name !== `${predicate.repository}@${predicate.ref}`) {
    return { valid: false, reason: 'in-toto subject name does not match repository@ref' };
  }

  if (opts.expectedRepository && predicate.repository !== opts.expectedRepository) {
    return {
      valid: false,
      reason: `repository mismatch: attestation has "${predicate.repository}", expected "${opts.expectedRepository}"`,
    };
  }
  if (opts.expectedRef && predicate.ref !== opts.expectedRef) {
    return {
      valid: false,
      reason: `ref mismatch: attestation has "${predicate.ref}", expected "${opts.expectedRef}"`,
    };
  }
  if (opts.expectedCommitSha && predicate.commitSha !== opts.expectedCommitSha) {
    return {
      valid: false,
      reason: `commitSha mismatch: attestation has "${predicate.commitSha}", expected "${opts.expectedCommitSha}"`,
    };
  }
  if (opts.expectedTreeSha && predicate.treeSha !== opts.expectedTreeSha) {
    return {
      valid: false,
      reason: `treeSha mismatch: attestation has "${predicate.treeSha}", expected "${opts.expectedTreeSha}"`,
    };
  }
  if (opts.expectedSnapshotDigest && predicate.snapshotDigest !== opts.expectedSnapshotDigest) {
    return {
      valid: false,
      reason: `snapshotDigest mismatch: attestation has "${predicate.snapshotDigest}", expected "${opts.expectedSnapshotDigest}"`,
    };
  }
  if (opts.treeEntries) {
    const exclude = opts.excludePaths ?? ['attestations/'];
    const recomputed = computeSnapshotDigest(opts.treeEntries, exclude);
    if (recomputed.digest !== predicate.snapshotDigest || recomputed.entryCount !== predicate.entryCount) {
      return {
        valid: false,
        reason: `archive snapshot digest mismatch: computed ${recomputed.digest} (${recomputed.entryCount} entries), attested ${predicate.snapshotDigest} (${predicate.entryCount} entries)`,
      };
    }
  }

  return {
    valid: true,
    keyId: dsse.keyId,
    statement: stmt as unknown as InTotoStatement<AtticSnapshotPredicate>,
  };
}

/**
 * Verify every DSSE anchor line in `attestations/anchors.jsonl` offline.
 * Rejects malformed lines, invalid signatures, scope mismatches, and duplicate commit SHAs.
 */
export function verifyAnchorLog(
  jsonl: string,
  publicKey: KeyInput,
  opts: Omit<VerifySnapshotAttestationOptions, 'expectedCommitSha' | 'expectedTreeSha' | 'expectedSnapshotDigest' | 'treeEntries'> = {},
): VerifyAnchorLogResult {
  const lines = jsonl.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    return { valid: false, reason: 'anchor log is empty', count: 0, keyIds: [], anchors: [] };
  }

  const anchors: InTotoStatement<AtticSnapshotPredicate>[] = [];
  const keyIds = new Set<string>();
  const seenCommits = new Set<string>();

  for (let i = 0; i < lines.length; i++) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(lines[i]);
    } catch {
      return {
        valid: false,
        reason: `anchor log line ${i + 1} is not valid JSON`,
        count: anchors.length,
        keyIds: [...keyIds],
        anchors,
      };
    }

    const res = verifySnapshotAttestation(parsed, publicKey, opts);
    if (!res.valid || !res.statement) {
      return {
        valid: false,
        reason: `anchor log line ${i + 1} failed verification: ${res.reason ?? 'invalid'}`,
        count: anchors.length,
        keyIds: [...keyIds],
        anchors,
      };
    }

    const commitSha = res.statement.predicate.commitSha;
    if (seenCommits.has(commitSha)) {
      return {
        valid: false,
        reason: `anchor log line ${i + 1} repeats commitSha ${commitSha}`,
        count: anchors.length,
        keyIds: [...keyIds],
        anchors,
      };
    }
    seenCommits.add(commitSha);
    if (res.keyId) keyIds.add(res.keyId);
    anchors.push(res.statement);
  }

  const latest = anchors[anchors.length - 1].predicate;
  return {
    valid: true,
    count: anchors.length,
    keyIds: [...keyIds],
    latestCommitSha: latest.commitSha,
    latestSnapshotDigest: latest.snapshotDigest,
    anchors,
  };
}
