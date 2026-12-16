/**
 * The on-disk (or on-branch) format:
 *
 *   runs/YYYY-MM.jsonl      one workflow run attempt per line
 *   checks/YYYY-MM.jsonl    one check run per line
 *   statuses/YYYY-MM.jsonl  one commit status per line
 *   jobs/YYYY-MM.jsonl      one workflow job (with steps) per line
 *   shas/YYYY-MM.txt        head SHAs whose checks + statuses have been fetched
 *   jobs-done/YYYY-MM.txt   run_id:run_attempt keys whose jobs have been fetched
 *   manifest.json           { schemaVersion, backfillFrontier, highestRunId, lastRun, ... }
 *
 * Everything is append-and-dedupe: re-running a night never duplicates a record
 * and never produces an empty commit.
 */

import type { Backend, CommitResult } from './backend.js';
import { type Month, monthOf } from './months.js';

export const SCHEMA_VERSION = 3;

export interface RunRecord {
  id: number;
  name: string | null;
  status: string | null;
  conclusion: string | null;
  created_at: string;
  updated_at: string | null;
  run_started_at: string | null;
  head_sha: string;
  head_branch: string | null;
  event: string | null;
  actor: string | null;
  triggering_actor: string | null;
  run_number: number | null;
  run_attempt: number | null;
  workflow_id: number | null;
  /** Workflow file path as it was at the time. Added in schema 2; null before. */
  path: string | null;
  /** Added in schema 2; null before. */
  display_title: string | null;
  html_url: string | null;
}

export interface CheckRecord {
  id: number;
  name: string | null;
  status: string | null;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  head_sha: string;
  app: string | null;
}

export interface StatusRecord {
  id: number;
  head_sha: string;
  state: string | null;
  context: string | null;
  description: string | null;
  target_url: string | null;
  created_at: string;
  updated_at: string | null;
}

export interface StepRecord {
  name: string | null;
  status: string | null;
  conclusion: string | null;
  number: number;
  started_at: string | null;
  completed_at: string | null;
}

/** Lean workflow job record (schema 3). Omits redundant run/head/url fields. */
export interface JobRecord {
  id: number;
  run_id: number;
  run_attempt: number | null;
  node_id: string | null;
  name: string | null;
  status: string | null;
  conclusion: string | null;
  started_at: string | null;
  completed_at: string | null;
  runner_name: string | null;
  runner_group_name: string | null;
  labels: string[];
  steps: StepRecord[];
}

export interface Manifest {
  schemaVersion: number;
  repo: string;
  /** First day of the oldest month the backfill has completed, or null when done. */
  backfillFrontier: string | null;
  /**
   * True once the backfill has reached the configured depth. Without it a null
   * frontier could not be told apart from "no month has completed yet".
   */
  backfillComplete: boolean;
  /** Oldest month the backfill has fully captured, ever. */
  backfillOldestMonth: Month | null;
  /**
   * Sub-month checkpoint. A busy month can exceed one run's request budget, so
   * the date windows already walked are recorded and skipped on resume.
   */
  backfillPartial: { month: Month; done: string[] } | null;
  highestRunId: number | null;
  /** Timestamp of the last run that changed the archive. */
  lastRun: string | null;
  months: Month[];
  counts: { runs: number; checks: number; statuses: number; jobs: number };
  generator: string;
}

export type Kind = 'runs' | 'checks' | 'statuses' | 'jobs';

export function runAttemptKey(runId: number, attempt = 1): string {
  return `${runId}:${attempt}`;
}

const KEYS: Record<Kind, (r: any) => string> = {
  // A re-attempt reuses the run id, so the attempt number is part of the identity.
  runs: (r: RunRecord) => runAttemptKey(r.id, r.run_attempt ?? 1),
  checks: (r: CheckRecord) => String(r.id),
  statuses: (r: StatusRecord) => String(r.id),
  jobs: (r: JobRecord) => String(r.id),
};

/**
 * Fields a later schema added. A record written by an older build simply lacks
 * them, so they are filled with null on read: callers can then tell "this build
 * never captured it" from "captured as empty" without knowing which schema
 * version wrote the line, and a 1.x archive keeps working without a rewalk.
 */
const FILL: Partial<Record<Kind, (r: any) => void>> = {
  runs: (r) => {
    r.path ??= null;
    r.display_title ??= null;
  },
  jobs: (r) => {
    r.node_id ??= null;
    r.runner_name ??= null;
    r.runner_group_name ??= null;
    r.labels ??= [];
    r.steps ??= [];
  },
};

const SORT_KEYS: Record<Kind, (r: any) => string> = {
  runs: (r: RunRecord) => `${r.created_at ?? ''}|${String(r.id).padStart(20, '0')}|${r.run_attempt ?? 1}`,
  checks: (r: CheckRecord) => `${r.started_at ?? r.completed_at ?? ''}|${String(r.id).padStart(20, '0')}`,
  statuses: (r: StatusRecord) => `${r.created_at ?? ''}|${String(r.id).padStart(20, '0')}`,
  jobs: (r: JobRecord) => `${r.started_at ?? r.completed_at ?? ''}|${String(r.id).padStart(20, '0')}|${r.run_attempt ?? 1}`,
};

const MONTH_OF: Record<Kind, (r: any) => Month> = {
  runs: (r: RunRecord) => monthOf(r.created_at),
  checks: (r: CheckRecord) => monthOf(r.started_at ?? r.completed_at ?? ''),
  statuses: (r: StatusRecord) => monthOf(r.created_at),
  jobs: (r: JobRecord) => monthOf(r.started_at ?? r.completed_at ?? ''),
};

export function recordPath(kind: Kind, month: Month): string {
  return `${kind}/${month}.jsonl`;
}

export function shaPath(month: Month): string {
  return `shas/${month}.txt`;
}

export function jobsDonePath(month: Month): string {
  return `jobs-done/${month}.txt`;
}

export function parseJsonl<T>(text: string | null, source: string): T[] {
  if (!text) return [];
  const out: T[] = [];
  let lineNo = 0;
  for (const line of text.split('\n')) {
    lineNo++;
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      out.push(JSON.parse(trimmed) as T);
    } catch {
      throw new Error(`${source}:${lineNo} is not valid JSON. The archive file looks corrupted.`);
    }
  }
  return out;
}

function toJsonl(records: unknown[]): string {
  return records.length ? `${records.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
}

export function emptyManifest(repo: string): Manifest {
  return {
    schemaVersion: SCHEMA_VERSION,
    repo,
    backfillFrontier: null,
    backfillComplete: false,
    backfillOldestMonth: null,
    backfillPartial: null,
    highestRunId: null,
    lastRun: null,
    months: [],
    counts: { runs: 0, checks: 0, statuses: 0, jobs: 0 },
    generator: 'actions-attic',
  };
}

export class Archive {
  manifest: Manifest;
  private dirty = false;
  private readonly cache = new Map<string, any[]>();
  private readonly keyCache = new Map<string, Set<string>>();
  private readonly shaCache = new Map<Month, Set<string>>();
  private readonly jobsDoneCache = new Map<Month, Set<string>>();

  private constructor(
    private readonly backend: Backend,
    manifest: Manifest,
  ) {
    this.manifest = manifest;
  }

  static async open(backend: Backend, repo: string): Promise<Archive> {
    const raw = await backend.read('manifest.json');
    let manifest = emptyManifest(repo);
    if (raw) {
      let parsed: Partial<Manifest>;
      try {
        parsed = JSON.parse(raw) as Partial<Manifest>;
      } catch {
        throw new Error(`manifest.json in ${backend.describe()} is not valid JSON. Delete it to start a fresh archive.`);
      }
      if (typeof parsed.schemaVersion === 'number' && parsed.schemaVersion > SCHEMA_VERSION) {
        throw new Error(
          `archive schemaVersion ${parsed.schemaVersion} is newer than this build understands (${SCHEMA_VERSION}). Upgrade actions-attic.`,
        );
      }
      manifest = { ...manifest, ...parsed, schemaVersion: SCHEMA_VERSION, repo: parsed.repo ?? repo };
      manifest.counts = {
        runs: parsed.counts?.runs ?? 0,
        checks: parsed.counts?.checks ?? 0,
        statuses: parsed.counts?.statuses ?? 0,
        jobs: parsed.counts?.jobs ?? 0,
      };
      return new Archive(backend, manifest);
    }
    // No manifest but record files present: someone deleted it, or this archive
    // predates one. Rebuild the counts once so the running total starts right.
    const archive = new Archive(backend, manifest);
    if (archive.months().length > 0) archive.manifest.counts = await archive.recount();
    return archive;
  }

  get backendName(): string {
    return this.backend.describe();
  }

  get changed(): boolean {
    return this.dirty;
  }

  /** Months present in the archive, oldest first. */
  months(): Month[] {
    const set = new Set<Month>();
    for (const path of this.backend.paths()) {
      const m = /^(?:runs|checks|statuses|jobs)\/(\d{4}-\d{2})\.jsonl$/.exec(path);
      if (m) set.add(m[1]);
    }
    return [...set].sort();
  }

  async read<T>(kind: Kind, month: Month): Promise<T[]> {
    const path = recordPath(kind, month);
    const cached = this.cache.get(path);
    if (cached) return cached as T[];
    const records = parseJsonl<T>(await this.backend.read(path), path);
    const fill = FILL[kind];
    if (fill) for (const record of records) fill(record);
    this.cache.set(path, records);
    return records;
  }

  async readAll<T>(kind: Kind, months?: Month[]): Promise<T[]> {
    const out: T[] = [];
    for (const month of months ?? this.months()) out.push(...(await this.read<T>(kind, month)));
    return out;
  }

  /**
   * Merge records in, deduping by kind key. Returns how many were new.
   *
   * `fallbackMonth` catches records the API dates as null: a check run that is
   * still queued has neither `started_at` nor `completed_at`, and dropping it
   * would lose it for good, because its commit gets marked as fetched.
   */
  async add(kind: Kind, records: unknown[], fallbackMonth: Month): Promise<number> {
    if (records.length === 0) return 0;
    const byMonth = new Map<Month, unknown[]>();
    for (const record of records) {
      const dated = MONTH_OF[kind](record);
      const month = /^\d{4}-\d{2}$/.test(dated) ? dated : fallbackMonth;
      const list = byMonth.get(month);
      if (list) list.push(record);
      else byMonth.set(month, [record]);
    }

    let added = 0;
    for (const [month, incoming] of byMonth) {
      const existing = await this.read<unknown>(kind, month);
      const seen = await this.keys(kind, month);
      const fresh = incoming.filter((r) => {
        const key = KEYS[kind](r);
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      if (fresh.length === 0) continue;
      const merged = [...existing, ...fresh].sort((a, b) => (SORT_KEYS[kind](a) < SORT_KEYS[kind](b) ? -1 : 1));
      this.cache.set(recordPath(kind, month), merged);
      this.backend.write(recordPath(kind, month), toJsonl(merged));
      added += fresh.length;
      this.dirty = true;
    }
    this.manifest.counts[kind] += added;
    return added;
  }

  /** Dedupe keys already stored for a month, cached per read. */
  async keys(kind: Kind, month: Month): Promise<Set<string>> {
    const cacheKey = `${kind}:${month}`;
    const cached = this.keyCache.get(cacheKey);
    if (cached) return cached;
    const set = new Set((await this.read<unknown>(kind, month)).map((r) => KEYS[kind](r)));
    this.keyCache.set(cacheKey, set);
    return set;
  }

  async hasRun(id: number, attempt: number, month: Month): Promise<boolean> {
    return (await this.keys('runs', month)).has(`${id}:${attempt}`);
  }

  /**
   * Every attempt archived under one run id, lowest attempt first. The month is
   * not known to a caller holding only an id, so this reads across all of them;
   * reads are cached, so repeated lookups only pay for the first pass.
   */
  async runAttempts(id: number): Promise<RunRecord[]> {
    const found: RunRecord[] = [];
    for (const month of this.months()) {
      for (const run of await this.read<RunRecord>('runs', month)) {
        if (run.id === id) found.push(run);
      }
    }
    return found.sort((a, b) => (a.run_attempt ?? 1) - (b.run_attempt ?? 1));
  }

  /** Every archived job for a run id (optionally filtered by attempt), ordered by start time. */
  async jobsForRun(id: number, attempt?: number): Promise<JobRecord[]> {
    const found: JobRecord[] = [];
    for (const month of this.months()) {
      for (const job of await this.read<JobRecord>('jobs', month)) {
        if (job.run_id !== id) continue;
        if (attempt !== undefined && (job.run_attempt ?? 1) !== attempt) continue;
        found.push(job);
      }
    }
    return found.sort((a, b) => (SORT_KEYS.jobs(a) < SORT_KEYS.jobs(b) ? -1 : 1));
  }

  private async readMarkers(cache: Map<Month, Set<string>>, month: Month, path: string): Promise<Set<string>> {
    const cached = cache.get(month);
    if (cached) return cached;
    const raw = await this.backend.read(path);
    const set = new Set((raw ?? '').split('\n').map((s) => s.trim()).filter(Boolean));
    cache.set(month, set);
    return set;
  }

  private async markMarkers(
    cache: Map<Month, Set<string>>,
    month: Month,
    path: string,
    values: string[],
  ): Promise<void> {
    if (values.length === 0) return;
    const set = await this.readMarkers(cache, month, path);
    let changed = false;
    for (const value of values) {
      if (!set.has(value)) {
        set.add(value);
        changed = true;
      }
    }
    if (!changed) return;
    this.backend.write(path, `${[...set].sort().join('\n')}\n`);
    this.dirty = true;
  }

  /** SHAs whose checks and statuses have already been fetched for this month. */
  async shasDone(month: Month): Promise<Set<string>> {
    return this.readMarkers(this.shaCache, month, shaPath(month));
  }

  async markShasDone(month: Month, shas: string[]): Promise<void> {
    return this.markMarkers(this.shaCache, month, shaPath(month), shas);
  }

  /** `run_id:run_attempt` keys whose jobs have already been fetched (or skipped on 404/410) for this month. */
  async jobsDone(month: Month): Promise<Set<string>> {
    return this.readMarkers(this.jobsDoneCache, month, jobsDonePath(month));
  }

  async markJobsDone(month: Month, keys: string[]): Promise<void> {
    return this.markMarkers(this.jobsDoneCache, month, jobsDonePath(month), keys);
  }

  /** Frontier is derived: it is the oldest completed month, or null once done. */
  setBackfillProgress(oldestMonth: Month | null, complete: boolean): void {
    const frontier = complete || !oldestMonth ? null : `${oldestMonth}-01`;
    const m = this.manifest;
    if (m.backfillFrontier === frontier && m.backfillComplete === complete && m.backfillOldestMonth === oldestMonth) {
      return;
    }
    m.backfillFrontier = frontier;
    m.backfillComplete = complete;
    m.backfillOldestMonth = oldestMonth;
    this.dirty = true;
  }

  /** Windows already walked inside a half-finished month. */
  partialWindows(month: Month): Set<string> {
    const partial = this.manifest.backfillPartial;
    return new Set(partial && partial.month === month ? partial.done : []);
  }

  setPartialWindows(month: Month, done: Set<string>): void {
    const next = done.size ? { month, done: [...done].sort() } : null;
    if (JSON.stringify(next) === JSON.stringify(this.manifest.backfillPartial)) return;
    this.manifest.backfillPartial = next;
    this.dirty = true;
  }

  noteRunId(id: number): void {
    if (this.manifest.highestRunId === null || id > this.manifest.highestRunId) {
      this.manifest.highestRunId = id;
      this.dirty = true;
    }
  }

  /**
   * Write the manifest and commit. Returns null when nothing changed, which is
   * what keeps a second consecutive incremental run from making an empty commit.
   */
  async finalize(message: string, now: Date = new Date()): Promise<CommitResult | null> {
    if (this.dirty || !this.backend.paths().includes('manifest.json')) {
      this.manifest = {
        ...this.manifest,
        schemaVersion: SCHEMA_VERSION,
        months: this.months(),
        lastRun: now.toISOString(),
      };
      this.backend.write('manifest.json', `${JSON.stringify(this.manifest, null, 2)}\n`);
    }
    return this.backend.commit(message);
  }

  /**
   * Count what is actually stored. Cheap on a directory, but one API request per
   * month per kind on the branch backend, so normal operation keeps a running
   * total in the manifest instead and only calls this to repair or verify.
   */
  async recount(): Promise<Manifest['counts']> {
    const counts = { runs: 0, checks: 0, statuses: 0, jobs: 0 };
    for (const month of this.months()) {
      for (const kind of ['runs', 'checks', 'statuses', 'jobs'] as const) {
        counts[kind] += (await this.read(kind, month)).length;
      }
    }
    return counts;
  }

  /** Total steps across all archived jobs, reading cached month files when already loaded. */
  async countSteps(): Promise<number> {
    let steps = 0;
    for (const month of this.months()) {
      for (const job of await this.read<JobRecord>('jobs', month)) {
        steps += job.steps.length;
      }
    }
    return steps;
  }
}
