/** Library surface, for anyone who wants to drive the archive from their own code. */

export { Api, BudgetExhausted, HttpError, NetworkError } from './api.js';
export type { ApiOptions, ListOptions, ListResult, RetentionSettings } from './api.js';
export { Archive, SCHEMA_VERSION, emptyManifest, jobsDonePath, parseJsonl, recordPath, runAttemptKey, shaPath } from './archive.js';
export type { CheckRecord, JobRecord, Kind, Manifest, RunRecord, StatusRecord, StepRecord } from './archive.js';
export {
  ATTIC_SNAPSHOT_PREDICATE,
  DEFAULT_ATTESTATION_LOG_PATH,
  DEFAULT_ATTESTATION_PATH,
  DSSE_IN_TOTO_PAYLOAD_TYPE,
  IN_TOTO_STATEMENT_TYPE,
  computeSnapshotDigest,
  createSnapshotStatement,
  dssePae,
  ed25519KeyId,
  generateAttestationKeyPair,
  signDsseEnvelope,
  verifyAnchorLog,
  verifyDsseEnvelope,
  verifySnapshotAttestation,
} from './attestation.js';
export type {
  AttestationAnchorResult,
  AttestationSignerOptions,
  AtticSnapshotPredicate,
  DsseEnvelope,
  DsseSignature,
  InTotoStatement,
  InTotoSubject,
  KeyInput,
  SnapshotChangedEntry,
  VerifyAnchorLogResult,
  VerifyDsseOptions,
  VerifyDsseResult,
  VerifySnapshotAttestationOptions,
  VerifySnapshotAttestationResult,
} from './attestation.js';
export { BranchBackend, FsBackend, RefBackend, gitBlobSha, normalizeRef } from './backend.js';
export type { Backend, CommitResult, RefBackendOptions } from './backend.js';
export { backfill, backfillMessage, remainingMonths } from './backfill.js';
export type { BackfillOptions, BackfillResult } from './backfill.js';
export {
  SEARCH_CAP,
  captureJobs,
  captureWindow,
  makeContext,
  storeJobs,
  toCheckRecord,
  toJobRecord,
  toRunRecord,
  toStatusRecord,
  toStepRecord,
} from './collect.js';
export type { Context, JobResult, JobTarget, StoreResult } from './collect.js';
export { computeFlake, computeJobFlake, computeStepFlake, formatFlake, formatJobFlake, formatStepFlake } from './flake.js';
export type {
  FlakeOptions,
  FlakeReport,
  JobFlakeEntry,
  JobFlakeReport,
  MonthlyFlake,
  StepFlakeEntry,
  StepFlakeReport,
} from './flake.js';
export { archiveMonths, buildIndex, indexCounts } from './index.js';
export type { IndexCounts, IndexResult } from './index.js';
export { incremental, incrementalMessage } from './incremental.js';
export type { IncrementalOptions, IncrementalResult } from './incremental.js';
export * from './months.js';
export {
  DEFAULT_RETENTION_DAYS,
  DELETION_DATE,
  PUBLIC_MAX_RETENTION_DAYS,
  RETENTION_SOURCES,
  RUNS_COUNT_CAP,
  countRunsExact,
  formatPreflight,
  resolveRetention,
  retentionPhrase,
  retentionLines,
  runPreflight,
} from './preflight.js';
export type {
  JobEstimate,
  PreflightOptions,
  PreflightResult,
  RetentionOptions,
  RetentionSource,
  RetentionWindow,
  Tally,
} from './preflight.js';
export {
  NPM_PUBLISH_PREDICATE,
  PYPI_PUBLISH_PREDICATE,
  PYPI_REGISTRY,
  REGISTRY,
  RegistryError,
  SLSA_PREDICATE,
  SLSA_V02_PREDICATE,
  assertPackageName,
  assertPypiPackageName,
  attestationsUrl,
  collectProvenance,
  extractFulcioExtensions,
  extractFulcioRunPointer,
  extractPypiRunPointers,
  extractRunPointer,
  fetchPackument,
  fetchPypiProject,
  formatProvenance,
  normalizePypiName,
  notesFor,
  packumentUrl,
  parseInvocationId,
  parsePackageSpec,
  parsePypiPackageSpec,
  pypiProjectUrl,
  pypiProvenanceUrl,
  referencedRepos,
  resolveEcosystem,
  resolveProvenance,
  runUrl,
  stateCells,
  verdict as provenanceVerdict,
} from './provenance.js';
export type {
  CollectOptions,
  Collected,
  CollectedVersion,
  Ecosystem,
  FulcioExtensions,
  ProvenanceCounts,
  ProvenanceResult,
  PypiProject,
  PypiReleaseFile,
  RegistryOptions,
  ResolveOptions,
  ResolvedEcosystem,
  RunPointer,
  VersionReport,
  VersionState,
} from './provenance.js';
export { MODES, parseRepo, runArchive } from './run.js';
export type { Mode, RunOptions, RunSummary } from './run.js';
