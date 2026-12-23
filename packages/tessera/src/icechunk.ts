/**
 * Read-only access to public Icechunk repositories over HTTP.
 *
 * @remarks
 * An Icechunk repository keeps its Zarr hierarchy in versioned snapshots and
 * its chunks under opaque names, so it cannot be read by fetching Zarr keys
 * from a URL. `@earthmover/icechunk` resolves those keys. It is a large
 * WebAssembly module, loaded only when a repository is first opened.
 */
import * as zarr from 'zarrita';
import type { AbsolutePath, GetOptions, RangeQuery } from 'zarrita';
import { withRetry } from './retry.js';
import { registerPcodec } from './pcodec.js';

/** Compressed chunk bytes each repository keeps in memory. */
const CHUNK_CACHE_BYTES = 128 * 1024 * 1024;

/** A repository's URL, and the path of a node within it. */
export interface IcechunkLocation {
  repoUrl: string;
  /** Path without surrounding slashes; empty for the root group. */
  path: string;
}

/**
 * Split a URL that points at or into an Icechunk repository.
 *
 * @returns The repository and path, or `null` for any other URL.
 *
 * @remarks
 * Repositories are recognised by a path segment ending in `.icechunk`, so
 * that a zone within one can be named by URL like any other Zarr group.
 */
export function parseIcechunkUrl(url: string): IcechunkLocation | null {
  const m = /^(https?:\/\/[^?#]+?\.icechunk)(?:\/([^?#]*))?$/.exec(url.trim());
  if (!m) return null;
  return { repoUrl: m[1], path: (m[2] ?? '').replace(/^\/+|\/+$/g, '') };
}

/** The part of an Icechunk session's store used here. */
interface IcechunkStore {
  get(key: string): Promise<Uint8Array | null>;
  getRange(key: string, range: RangeQuery): Promise<Uint8Array | null>;
  listDir(prefix: string): Promise<string[]>;
}

/**
 * Restate an Icechunk storage error the way zarrita's `FetchStore` would, so
 * that {@link withRetry} can tell which are transient.
 */
function translateError(err: unknown): unknown {
  const message = (err as { message?: string } | null)?.message ?? '';
  const status = /\bHTTP (\d{3})\b/.exec(message);
  if (status) return new Error(`Unexpected response status ${status[1]}: ${message}`);
  // How Chrome, Safari, Firefox and Node word a dropped connection.
  if (/Failed to fetch|Load failed|NetworkError|fetch failed/i.test(message)) {
    return new TypeError(message);
  }
  return err;
}

/** Settle with `read`, or reject as soon as `signal` aborts. */
function abortable<T>(read: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return read;
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new DOMException('Request aborted', 'AbortError'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    read.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

/**
 * Adapt an Icechunk store to what zarrita expects.
 *
 * @remarks
 * Icechunk cannot cancel a read. An aborted caller is released at once, while
 * the read finishes into Icechunk's cache; identical reads in flight are
 * shared, so asking again for the same chunk joins the first request.
 *
 * @internal
 */
export function adaptIcechunkStore(store: IcechunkStore) {
  const inflight = new Map<string, Promise<Uint8Array | undefined>>();

  function shared(
    id: string,
    read: () => Promise<Uint8Array | null>,
    signal?: AbortSignal,
  ): Promise<Uint8Array | undefined> {
    if (signal?.aborted) return abortable(Promise.resolve(undefined), signal);
    let p = inflight.get(id);
    if (!p) {
      p = read()
        .then(bytes => bytes ?? undefined, err => { throw translateError(err); })
        .finally(() => inflight.delete(id));
      inflight.set(id, p);
    }
    return abortable(p, signal);
  }

  return {
    get: (key: AbsolutePath, options?: GetOptions) =>
      shared(key, () => store.get(key), options?.signal),
    getRange: (key: AbsolutePath, range: RangeQuery, options?: GetOptions) =>
      shared(`${key} ${JSON.stringify(range)}`, () => store.getRange(key, range), options?.signal),
  };
}

async function openRepository(repoUrl: string) {
  const [{ Repository }, { createFetchStorage }] = await Promise.all([
    import('@earthmover/icechunk'),
    import('@earthmover/icechunk/fetch-storage'),
  ]);
  registerPcodec();
  // Merged over the configuration stored in the repository, not replacing it.
  const repo = await Repository.open(createFetchStorage(repoUrl), {
    caching: { numBytesChunks: CHUNK_CACHE_BYTES },
  });
  const session = await repo.readonlySession({ branch: 'main' });
  const raw = session.store as unknown as IcechunkStore;
  const store = await zarr.extendStore(adaptIcechunkStore(raw), withRetry);
  return { root: zarr.root(store as zarr.Readable), listDir: (path: string) => raw.listDir(path) };
}

const repositories = new Map<string, ReturnType<typeof openRepository>>();

/**
 * Open the head of a repository's `main` branch, memoised per URL.
 *
 * @remarks
 * All zones share one session, and so one snapshot: a commit made while the
 * page is open cannot mix versions.
 */
export function openIcechunk(repoUrl: string): ReturnType<typeof openRepository> {
  let p = repositories.get(repoUrl);
  if (!p) {
    p = openRepository(repoUrl);
    repositories.set(repoUrl, p);
    // Forget a failure, so that the next open tries again.
    p.catch(() => repositories.delete(repoUrl));
  }
  return p;
}

/** What a repository holds, as far as finding its zones requires. */
export interface IcechunkCatalog {
  attributes: Record<string, unknown>;
  /** Top-level groups, by name. */
  groups: { name: string; attributes: Record<string, unknown> }[];
}

/**
 * Read the attributes of a repository's root and top-level groups.
 *
 * @param url - Repository URL.
 */
export async function readIcechunkCatalog(url: string): Promise<IcechunkCatalog> {
  const loc = parseIcechunkUrl(url);
  if (!loc) throw new Error(`Not an Icechunk repository URL: ${url}`);
  const { root, listDir } = await openIcechunk(loc.repoUrl);
  // First, so that the reads below find the snapshot already loaded.
  const rootGroup = await zarr.open.v3(root, { kind: 'group' });
  const names = (await listDir('')).filter(n => n !== 'zarr.json');
  // There may be arrays beside the groups. A node that cannot be read is an
  // error, though: leaving it out would quietly lose a zone.
  const nodes = await Promise.all(names.map(async name => ({
    name, node: await zarr.open.v3(root.resolve(name)),
  })));
  const groups = nodes
    .filter(({ node }) => node.kind === 'group')
    .map(({ name, node }) => ({ name, attributes: node.attrs as Record<string, unknown> }));
  return { attributes: rootGroup.attrs as Record<string, unknown>, groups };
}
