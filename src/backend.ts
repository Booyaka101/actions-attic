/**
 * Where the archive lives. Two backends, one interface: a plain directory (CLI)
 * and an orphan branch driven through the Git Data API (the Action, which never
 * needs to check that branch out).
 */

import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, posix, relative, sep } from 'node:path';
import { Api, HttpError } from './api.js';
import {
  type AttestationAnchorResult,
  type AttestationSignerOptions,
  DEFAULT_ATTESTATION_LOG_PATH,
  DEFAULT_ATTESTATION_PATH,
  DSSE_IN_TOTO_PAYLOAD_TYPE,
  assertEd25519PrivateKey,
  computeSnapshotDigest,
  createSnapshotStatement,
  ed25519KeyId,
  signDsseEnvelope,
} from './attestation.js';

export interface CommitResult {
  changed: string[];
  sha: string | null;
  attestation?: AttestationAnchorResult;
}

export interface Backend {
  /** Paths already stored, POSIX-separated and repo-root relative. */
  paths(): string[];
  read(path: string): Promise<string | null>;
  write(path: string, content: string): void;
  /** Persist staged writes. Returns null when nothing actually changed. */
  commit(message: string): Promise<CommitResult | null>;
  describe(): string;
}

/** git's own object id, so we can skip uploading blobs that are byte-identical. */
export function gitBlobSha(content: string): string {
  const body = Buffer.from(content, 'utf8');
  return createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex');
}

async function walk(dir: string, base = dir): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(full, base)));
    else out.push(relative(base, full).split(sep).join('/'));
  }
  return out;
}

export class FsBackend implements Backend {
  private known = new Set<string>();
  private staged = new Map<string, string>();
  private cache = new Map<string, string>();

  constructor(private readonly dir: string) {}

  static async open(dir: string): Promise<FsBackend> {
    const backend = new FsBackend(dir);
    for (const path of await walk(dir)) backend.known.add(path);
    return backend;
  }

  paths(): string[] {
    return [...new Set([...this.known, ...this.staged.keys()])].sort();
  }

  async read(path: string): Promise<string | null> {
    const staged = this.staged.get(path);
    if (staged !== undefined) return staged;
    if (this.cache.has(path)) return this.cache.get(path)!;
    if (!this.known.has(path)) return null;
    const content = await readFile(join(this.dir, ...path.split('/')), 'utf8');
    this.cache.set(path, content);
    return content;
  }

  write(path: string, content: string): void {
    this.staged.set(path, content);
  }

  async commit(_message: string): Promise<CommitResult | null> {
    const changed: string[] = [];
    for (const [path, content] of this.staged) {
      const current = this.known.has(path) ? await readFile(join(this.dir, ...path.split('/')), 'utf8') : null;
      if (current === content) continue;
      const full = join(this.dir, ...path.split('/'));
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, content, 'utf8');
      this.known.add(path);
      this.cache.set(path, content);
      changed.push(path);
    }
    this.staged.clear();
    return changed.length ? { changed: changed.sort(), sha: null } : null;
  }

  describe(): string {
    return this.dir;
  }
}

interface TreeEntry {
  path: string;
  sha: string;
  type: string;
}

/**
 * Turn what a user typed into a full ref. A bare name is a branch, so
 * `actions-attic` still means `refs/heads/actions-attic`, while the default
 * `refs/attic/archive` keeps the archive out of the branch list entirely.
 */
export function normalizeRef(value: string): string {
  const trimmed = value.trim().replace(/^\/+|\/+$/g, '');
  if (!trimmed) throw new Error('ref must not be empty');
  const ref = trimmed.startsWith('refs/') ? trimmed : `refs/heads/${trimmed}`;
  if (ref.split('/').length < 3 || ref.split('/').some((part) => part === '')) {
    throw new Error(`ref must look like refs/<namespace>/<name>, got "${value}"`);
  }
  return ref;
}

/**
 * A git ref written with blobs -> tree -> commit -> ref. Files that hash to the
 * sha already in the tree are never uploaded, so an unchanged night costs zero
 * writes and produces no commit.
 *
 * The ref does not have to be a branch. Outside `refs/heads/` it stays out of
 * the branch list, out of a default clone, and out of `on: push` triggers.
 */
export interface RefBackendOptions {
  committer?: { name: string; email: string };
  warn?: (msg: string) => void;
  /** Opt-in offline DSSE/Ed25519 attestation anchoring written on every commit. */
  attestation?: AttestationSignerOptions;
}

export class RefBackend implements Backend {
  private tree = new Map<string, string>();
  private staged = new Map<string, string>();
  private cache = new Map<string, string>();
  private headSha: string | null = null;
  private treeSha: string | null = null;
  private loaded = false;

  constructor(
    private readonly api: Api,
    private readonly owner: string,
    private readonly repo: string,
    readonly ref: string,
    private readonly opts: RefBackendOptions = {},
  ) {
    if (opts.attestation) {
      // Fail fast on malformed, public-only, or non-Ed25519 signing keys before issuing API calls.
      assertEd25519PrivateKey(opts.attestation.privateKey);
    }
  }

  static async open(
    api: Api,
    owner: string,
    repo: string,
    ref: string,
    opts?: RefBackendOptions,
  ): Promise<RefBackend> {
    const backend = new RefBackend(api, owner, repo, normalizeRef(ref), opts);
    await backend.load();
    return backend;
  }

  private get base(): string {
    return `/repos/${this.owner}/${this.repo}`;
  }

  /** `refs/attic/archive` addresses as `attic/archive` on the git ref endpoints. */
  private get refPath(): string {
    return this.ref.replace(/^refs\//, '').split('/').map(encodeURIComponent).join('/');
  }

  private async load(): Promise<void> {
    this.tree.clear();
    this.cache.clear();
    this.headSha = null;
    this.treeSha = null;
    try {
      const ref = await this.api.request<{ object: { sha: string } }>(
        `${this.base}/git/ref/${this.refPath}`,
      );
      this.headSha = ref.data.object.sha;
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) {
        this.loaded = true;
        return; // the ref does not exist yet; the first commit creates it
      }
      throw err;
    }
    const commit = await this.api.request<{ tree: { sha: string } }>(`${this.base}/git/commits/${this.headSha}`);
    this.treeSha = commit.data.tree.sha;
    const tree = await this.api.request<{ tree: TreeEntry[]; truncated: boolean }>(
      `${this.base}/git/trees/${this.treeSha}`,
      { params: { recursive: '1' } },
    );
    if (tree.data.truncated) {
      this.opts.warn?.('archive tree came back truncated; some months may be re-fetched');
    }
    for (const entry of tree.data.tree) {
      if (entry.type === 'blob') this.tree.set(entry.path, entry.sha);
    }
    this.loaded = true;
  }

  /** True when the ref does not exist yet. */
  get isNew(): boolean {
    return this.loaded && this.headSha === null;
  }

  paths(): string[] {
    return [...new Set([...this.tree.keys(), ...this.staged.keys()])].sort();
  }

  async read(path: string): Promise<string | null> {
    const staged = this.staged.get(path);
    if (staged !== undefined) return staged;
    if (this.cache.has(path)) return this.cache.get(path)!;
    const sha = this.tree.get(path);
    if (!sha) return null;
    const blob = await this.api.request<{ content: string; encoding: string }>(`${this.base}/git/blobs/${sha}`);
    const content =
      blob.data.encoding === 'base64'
        ? Buffer.from(blob.data.content, 'base64').toString('utf8')
        : blob.data.content;
    this.cache.set(path, content);
    return content;
  }

  write(path: string, content: string): void {
    this.staged.set(path, content);
  }

  async commit(message: string): Promise<CommitResult | null> {
    return this.commitOnce(message, true);
  }

  private async commitOnce(message: string, mayRetry: boolean): Promise<CommitResult | null> {
    const pending = [...this.staged].filter(([path, content]) => this.tree.get(path) !== gitBlobSha(content));
    if (pending.length === 0) {
      this.staged.clear();
      return null;
    }

    if (this.opts.attestation) {
      const attPath = this.opts.attestation.path ?? DEFAULT_ATTESTATION_PATH;
      const logPath = this.opts.attestation.logPath === undefined ? DEFAULT_ATTESTATION_LOG_PATH : this.opts.attestation.logPath;
      for (const [path] of pending) {
        if (path === attPath || (logPath !== null && path === logPath)) {
          throw new Error(`cannot manually stage "${path}" while DSSE attestation anchoring manages that path`);
        }
      }
    }

    const blobs: { path: string; sha: string }[] = [];
    for (const [path, content] of pending) {
      const res = await this.api.request<{ sha: string }>(`${this.base}/git/blobs`, {
        method: 'POST',
        body: { content: Buffer.from(content, 'utf8').toString('base64'), encoding: 'base64' },
      });
      blobs.push({ path, sha: res.data.sha });
    }

    const treeRes = await this.api.request<{ sha: string }>(`${this.base}/git/trees`, {
      method: 'POST',
      body: {
        ...(this.treeSha ? { base_tree: this.treeSha } : {}),
        tree: blobs.map((b) => ({ path: b.path, mode: '100644', type: 'blob', sha: b.sha })),
      },
    });

    if (treeRes.data.sha === this.treeSha) {
      this.staged.clear();
      return null;
    }

    const commitRes = await this.api.request<{ sha: string }>(`${this.base}/git/commits`, {
      method: 'POST',
      body: {
        message,
        tree: treeRes.data.sha,
        parents: this.headSha ? [this.headSha] : [],
        ...(this.opts.committer ? { author: this.opts.committer, committer: this.opts.committer } : {}),
      },
    });

    const dataCommitSha = commitRes.data.sha;
    let newHead = dataCommitSha;
    let finalTreeSha = treeRes.data.sha;
    let attestation: AttestationAnchorResult | undefined;
    const extraBlobs: { path: string; sha: string; content: string }[] = [];

    if (this.opts.attestation) {
      const attOpts = this.opts.attestation;
      const attPath = attOpts.path ?? DEFAULT_ATTESTATION_PATH;
      const logPath = attOpts.logPath === undefined ? DEFAULT_ATTESTATION_LOG_PATH : attOpts.logPath;
      const excludePaths = ['attestations/', attPath, ...(logPath ? [logPath] : [])];

      const nextTree = new Map(this.tree);
      for (const b of blobs) nextTree.set(b.path, b.sha);
      const { digest: snapshotDigest, entryCount } = computeSnapshotDigest(nextTree, excludePaths);

      const contentByPath = new Map(pending);
      const changed = blobs
        .map((b) => {
          const content = contentByPath.get(b.path) ?? '';
          return {
            path: b.path,
            gitBlobSha1: b.sha,
            sha256: createHash('sha256').update(content, 'utf8').digest('hex'),
          };
        })
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

      const anchoredAt = (attOpts.now ? attOpts.now() : new Date()).toISOString();
      const statement = createSnapshotStatement({
        repository: `${this.owner}/${this.repo}`,
        ref: this.ref,
        commitSha: dataCommitSha,
        treeSha: treeRes.data.sha,
        parentCommitSha: this.headSha,
        snapshotDigest,
        entryCount,
        message,
        anchoredAt,
        changed,
      });

      const keyId = attOpts.keyId ?? ed25519KeyId(attOpts.privateKey);
      const envelope = signDsseEnvelope(
        DSSE_IN_TOTO_PAYLOAD_TYPE,
        JSON.stringify(statement),
        attOpts.privateKey,
        keyId,
      );

      const latestContent = `${JSON.stringify(envelope, null, 2)}\n`;
      const latestBlobRes = await this.api.request<{ sha: string }>(`${this.base}/git/blobs`, {
        method: 'POST',
        body: { content: Buffer.from(latestContent, 'utf8').toString('base64'), encoding: 'base64' },
      });
      extraBlobs.push({ path: attPath, sha: latestBlobRes.data.sha, content: latestContent });

      if (logPath !== null) {
        const existingLog = (await this.read(logPath)) ?? '';
        const prefix = existingLog.length > 0 && !existingLog.endsWith('\n') ? `${existingLog}\n` : existingLog;
        const nextLog = `${prefix}${JSON.stringify(envelope)}\n`;
        const logBlobRes = await this.api.request<{ sha: string }>(`${this.base}/git/blobs`, {
          method: 'POST',
          body: { content: Buffer.from(nextLog, 'utf8').toString('base64'), encoding: 'base64' },
        });
        extraBlobs.push({ path: logPath, sha: logBlobRes.data.sha, content: nextLog });
      }

      const anchorTreeRes = await this.api.request<{ sha: string }>(`${this.base}/git/trees`, {
        method: 'POST',
        body: {
          base_tree: treeRes.data.sha,
          tree: extraBlobs.map((b) => ({ path: b.path, mode: '100644', type: 'blob', sha: b.sha })),
        },
      });
      finalTreeSha = anchorTreeRes.data.sha;

      const anchorCommitRes = await this.api.request<{ sha: string }>(`${this.base}/git/commits`, {
        method: 'POST',
        body: {
          message: `${message} [dsse-attestation]`,
          tree: finalTreeSha,
          parents: [dataCommitSha],
          ...(this.opts.committer ? { author: this.opts.committer, committer: this.opts.committer } : {}),
        },
      });
      newHead = anchorCommitRes.data.sha;
      attestation = {
        path: attPath,
        logPath,
        commitSha: dataCommitSha,
        treeSha: treeRes.data.sha,
        snapshotDigest,
        keyId,
        envelope,
        statement,
      };
    }

    try {
      if (this.headSha) {
        await this.api.request(`${this.base}/git/refs/${this.refPath}`, {
          method: 'PATCH',
          body: { sha: newHead },
        });
      } else {
        await this.api.request(`${this.base}/git/refs`, {
          method: 'POST',
          body: { ref: this.ref, sha: newHead },
        });
      }
    } catch (err) {
      const raced = err instanceof HttpError && (err.status === 409 || err.status === 422);
      if (raced && mayRetry) {
        this.opts.warn?.(`${this.ref} moved under us (${(err as HttpError).status}); reloading and retrying once`);
        const staged = new Map(this.staged);
        await this.load();
        this.staged = staged;
        return this.commitOnce(message, false);
      }
      if (raced) {
        throw new Error(
          `could not update ${this.ref} after one retry: ${(err as HttpError).message}. ` +
            'Another job is probably writing the archive at the same time; re-run once it finishes.',
        );
      }
      throw err;
    }

    for (const b of blobs) this.tree.set(b.path, b.sha);
    for (const b of extraBlobs) {
      this.tree.set(b.path, b.sha);
      this.cache.set(b.path, b.content);
    }
    for (const [path, content] of this.staged) this.cache.set(path, content);
    this.staged.clear();
    this.headSha = newHead;
    this.treeSha = finalTreeSha;
    const allChanged = [...blobs.map((b) => b.path), ...extraBlobs.map((b) => b.path)].sort();
    return attestation ? { changed: allChanged, sha: newHead, attestation } : { changed: allChanged, sha: newHead };
  }

  describe(): string {
    return `${this.owner}/${this.repo}@${this.ref}`;
  }
}

/** @deprecated Renamed to RefBackend in 1.1.0. Kept so 1.0 imports keep working. */
export const BranchBackend = RefBackend;

export const joinPath = posix.join;
