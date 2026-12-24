import { Result } from 'try';
import { buildStorage, canRemoveStorageEntry } from './build.ts';
import type { StorageValue } from './types.ts';

/**
 * Creates a simple storage. You can persist its data by using `sessionStorage` or
 * `localStorage` with it.
 *
 * **ImplNote**: Without polyfill, this storage only works in browser environments.
 *
 * @example
 *
 * ```js
 * const fromLocalStorage = buildWebStorage(localStorage);
 * const fromSessionStorage = buildWebStorage(sessionStorage);
 *
 * const myStorage = new Storage();
 * const fromMyStorage = buildWebStorage(myStorage);
 * ```
 *
 * @param storage The type of web storage to use. localStorage or sessionStorage.
 * @param prefix The prefix to index the storage. Useful to prevent collision between
 *   multiple places using the same storage.
 * @param {number} maxStaleAge The maximum age in milliseconds a stale entry can stay
 *   in the storage before being removed. Otherwise, stale-able entries would stay
 *   indefinitely, eventually causing a memory leak. 1 hour (3_600_000) is default
 */
export function buildWebStorage(
  storage: Storage,
  prefix = 'axios-cache-',
  maxStaleAge: number = 60 * 60 * 1000
) {
  function save(key: string, value: StorageValue) {
    storage.setItem(prefix + key, JSON.stringify(value));
  }

  return buildStorage({
    clear: () => {
      for (const key in storage) {
        if (key.startsWith(prefix)) {
          storage.removeItem(key);
        }
      }
    },

    find: (key) => {
      const json = storage.getItem(prefix + key);

      if (!json) {
        return undefined;
      }

      const value = parseStorageValue(json);

      if (!value) {
        // A corrupted or foreign entry under our prefix must not break every
        // request for this key; drop it and report a cache miss instead.
        storage.removeItem(prefix + key);
        return undefined;
      }

      return value;
    },

    remove: (key) => {
      storage.removeItem(prefix + key);
    },

    set: (key, value) => {
      const result = Result.try(save, key, value);

      if (result.ok) {
        return;
      }

      // We cannot hide non-quota errors
      if (!isDomQuotaExceededError(result.error)) {
        throw result.error;
      }

      const allValues: [string, StorageValue][] = [];

      for (const [key, raw] of Object.entries(storage as Record<string, string>)) {
        if (!key.startsWith(prefix)) {
          continue;
        }

        const value = typeof raw === 'string' ? parseStorageValue(raw) : undefined;

        if (value) {
          allValues.push([key, value]);
        } else {
          // Corrupted entries are the first thing worth freeing.
          storage.removeItem(key);
        }
      }

      // Remove all expired values
      for (const [key, value] of allValues) {
        if (canRemoveStorageEntry(value, maxStaleAge)) {
          storage.removeItem(key);
        }
      }

      // Try to save again after removing expired values
      const retry = Result.try(save, key, value);

      if (retry.ok) {
        return;
      }

      // We cannot hide non-quota errors
      if (!isDomQuotaExceededError(retry.error)) {
        throw retry.error;
      }

      // Storage still full, try removing the oldest value until it can be saved

      const descItems = allValues.sort((a, b) => (a[1].createdAt || 0) - (b[1].createdAt || 0));

      // Keep looping until all items are removed or the save works
      for (const item of descItems) {
        storage.removeItem(item[0]);

        const lastTry = Result.try(save, key, value);

        if (lastTry.ok) {
          return;
        }

        // We cannot hide non-quota errors
        if (!isDomQuotaExceededError(lastTry.error)) {
          throw lastTry.error;
        }
      }

      // Could not save even after removing all items, just ignore since it's
      // a storage quota issue.
    }
  });
}

function isDomQuotaExceededError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) {
    return false;
  }

  // Matches by name because QuotaExceededError is now its own DOMException subclass, so
  // checking the constructor name or instanceof DOMException is unreliable across
  // browsers and DOM implementations.
  // https://stackoverflow.com/a/23375082
  return (
    error.name === 'QuotaExceededError' ||
    error.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    error.name === 'QUOTA_EXCEEDED_ERR'
  );
}

const storageStates = new Set(['cached', 'stale', 'loading', 'empty', 'must-revalidate']);

/**
 * Parses a stored entry, returning `undefined` for anything that is not a
 * storage value this library could have written: invalid JSON, JSON written
 * by other code sharing the prefix, or a truncated entry missing the
 * response data downstream code dereferences.
 */
function parseStorageValue(json: string): StorageValue | undefined {
  let value: unknown;

  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }

  if (typeof value !== 'object' || value === null || !('state' in value)) {
    return undefined;
  }

  const { state, data } = value as { state: unknown; data?: unknown };

  if (typeof state !== 'string' || !storageStates.has(state)) {
    return undefined;
  }

  if (state === 'cached' || state === 'stale' || state === 'must-revalidate') {
    const headers =
      typeof data === 'object' && data !== null
        ? (data as { headers?: unknown }).headers
        : undefined;

    if (typeof headers !== 'object' || headers === null) {
      return undefined;
    }
  }

  return value as StorageValue;
}
