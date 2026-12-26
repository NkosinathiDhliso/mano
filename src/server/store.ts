/*
 * Where counts and spending are kept. Every running copy of a site must see
 * the same numbers, or each copy allows the full amount again.
 */

export type ManoStore = {
  /** The value and a tag that changes with every write, or null when there is none. */
  get(key: string): Promise<{ value: unknown; tag: string } | null>;
  /**
   * Write only if the stored tag is still `tag` (null: only if nothing is
   * stored). Returns false when another copy wrote first.
   */
  set(key: string, value: unknown, tag: string | null): Promise<boolean>;
};

/** For one long-running server, or local development. Forgets everything on restart. */
export function memoryStore(): ManoStore {
  const data = new Map<string, { json: string; tag: string }>();
  let writes = 0;
  return {
    async get(key) {
      const item = data.get(key);
      return item ? { value: JSON.parse(item.json), tag: item.tag } : null;
    },
    async set(key, value, tag) {
      if ((data.get(key)?.tag ?? null) !== tag) return false;
      data.set(key, { json: JSON.stringify(value), tag: String(++writes) });
      return true;
    },
  };
}

/** A store that keeps everything under a prefix. */
export function within(store: ManoStore, prefix: string): ManoStore {
  return {
    get: (key) => store.get(`${prefix}/${key}`),
    set: (key, value, tag) => store.set(`${prefix}/${key}`, value, tag),
  };
}

/** The parts of a @netlify/blobs store this uses, so the library does not depend on it. */
type BlobsStore = {
  getWithMetadata(key: string, options: { type: 'json' }): Promise<{ data: unknown; etag?: string } | null>;
  setJSON(key: string, value: unknown, options: { onlyIfMatch: string } | { onlyIfNew: true }): Promise<{ modified: boolean }>;
};

/**
 * Netlify Blobs, shared by every copy of the site. Ask for strong consistency:
 * `netlifyStore(() => getStore({ name: 'mano', consistency: 'strong' }))`.
 */
export function netlifyStore(open: () => unknown): ManoStore {
  return {
    async get(key) {
      const item = await (open() as BlobsStore).getWithMetadata(key, { type: 'json' });
      if (!item) return null;
      if (!item.etag) throw new Error('Netlify Blobs returned no etag');
      return { value: item.data, tag: item.etag };
    },
    async set(key, value, tag) {
      const result = await (open() as BlobsStore).setJSON(key, value, tag === null ? { onlyIfNew: true } : { onlyIfMatch: tag });
      return result.modified;
    },
  };
}

/** Raised when the numbers cannot be read or written. Callers refuse the question: no count, no spending. */
export class StoreError extends Error {}

const TRIES = 8;

/**
 * Read, change and write one record safely while other copies do the same.
 * `change` returns the new value and a result, or no value to write nothing.
 * It can run more than once, so it must not do anything else.
 */
export async function change<T, R>(
  store: ManoStore,
  key: string,
  change: (current: T | null) => { value?: T; result: R },
): Promise<R> {
  try {
    for (let i = 0; i < TRIES; i++) {
      const item = await store.get(key);
      const { value, result } = change((item?.value as T | undefined) ?? null);
      if (value === undefined || (await store.set(key, value, item?.tag ?? null))) return result;
      await new Promise((r) => setTimeout(r, Math.random() * 40 * (i + 1)));
    }
  } catch (error) {
    throw new StoreError(error instanceof Error ? error.message : 'store failed');
  }
  throw new StoreError('too many writes at once');
}
