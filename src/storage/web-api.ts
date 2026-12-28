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
        // A corrupted or foreign entry under our prefix must not fail
        // every request for this key; drop it and treat it as a miss.
        storage.removeItem(prefix + key);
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
      for (const [key, json] of Object.entries(storage as Record<string, string>)) {
        if (!key.startsWith(prefix)) {
          continue;
        }
        const value = parseStorageValue(json);
        if (value) {
          allValues.push([key, value]);
        } else {
          // Corrupted entries are dead weight during quota recovery.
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

const STORAGE_STATES = new Set(['empty', 'loading', 'cached', 'stale', 'must-revalidate']);

/**
 * Parses a persisted storage value, returning `undefined` for anything
 * that is not a well-formed {@link StorageValue} (invalid JSON, a value
 * written by something else sharing the prefix, or a truncated entry).
 */
function parseStorageValue(json: string): StorageValue | undefined {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return undefined;
  }

  if (!value || typeof value !== 'object') {
    return undefined;
  }

  const { state, data, previous } = value as {
    state?: unknown;
    data?: unknown;
    previous?: unknown;
  };

  if (typeof state !== 'string' || !STORAGE_STATES.has(state)) {
    return undefined;
  }

  // States that carry a cached response need its headers to be usable.
  const needsData =
    state === 'cached' ||
    state === 'stale' ||
    state === 'must-revalidate' ||
    (state === 'loading' && previous !== 'empty');

  if (needsData) {
    if (!data || typeof data !== 'object') {
      return undefined;
    }
    const { headers } = data as { headers?: unknown };
    if (!headers || typeof headers !== 'object') {
      return undefined;
    }
  }

  return value as StorageValue;
}
