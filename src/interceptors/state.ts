// Not in util.ts because everything there is part of the public API

import type { AxiosCacheInstance, InternalCacheRequestConfig } from '../cache/axios.ts';
import { forbidsStale } from '../header/stale.ts';
import type {
  LoadingRevalidateStorageValue,
  LoadingStorageValue,
  MustRevalidateStorageValue,
  StorageValue
} from '../storage/types.ts';

/**
 * Reads an entry for a request, changing `stale` to `must-revalidate` when its
 * `Cache-Control` forbids using it after it expires.
 */
export async function getCache(
  axios: AxiosCacheInstance,
  id: string,
  config: InternalCacheRequestConfig
): Promise<StorageValue> {
  const cache = await axios.storage.get(id, config);

  if (
    // Entries that have not expired can always be used
    cache.state === 'stale' &&
    // The user may have chosen to ignore the server's Cache-Control
    config.cache &&
    config.cache.interpretHeader &&
    // Checked here because storages do not know the instance location, and they only return
    // must-revalidate on the first read after the entry expires
    forbidsStale(cache.data.headers, axios.location)
  ) {
    // This state still sends the ETag or Last-Modified, but skips hydrate and staleIfError
    return { ...cache, state: 'must-revalidate' };
  }

  return cache;
}

/** Checks if an entry has expired and cannot be used until the server validates it. */
export function isMustRevalidate(
  cache: StorageValue
): cache is MustRevalidateStorageValue | LoadingRevalidateStorageValue {
  return (
    cache.state === 'must-revalidate' ||
    // An override can find the entry while another request is revalidating it
    (cache.state === 'loading' && cache.previous === 'must-revalidate')
  );
}

/** Returns the `previous` state to store while the entry is being requested. */
export function getPreviousState(cache: StorageValue): LoadingStorageValue['previous'] {
  if (!cache.data) {
    return 'empty';
  }

  if (isMustRevalidate(cache)) {
    return 'must-revalidate';
  }

  // Also used for cached entries, when override is true
  return 'stale';
}
