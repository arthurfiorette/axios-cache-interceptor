// Not in util.ts because everything there is part of the public API

import type { AxiosError } from 'axios';
import type { InternalCacheRequestConfig } from '../cache/axios.ts';
import {
  getCredentials,
  matchesAuthorization,
  redactAuthorization
} from '../header/authorization.ts';
import { extractHeaders } from '../header/extract.ts';
import { Header } from '../header/headers.ts';
import { canReuse, getVary, matchesVary } from '../header/vary.ts';
import type { CachedResponse, StorageValue } from '../storage/types.ts';
import type { InstanceLocation } from '../util/types.ts';

/** Checks if a stored response can be given to this request without asking the server. */
export async function canReuseStored(
  stored: CachedResponse,
  config: InternalCacheRequestConfig
): Promise<boolean> {
  return (
    canReuse(stored.headers, stored.meta?.vary, config) && matchesAuthorization(stored, config)
  );
}

/**
 * Checks if a stored response was made for a request with the same headers as this one.
 * Otherwise this request needs its own key.
 */
export async function isSameVariant(
  stored: CachedResponse,
  config: InternalCacheRequestConfig
): Promise<boolean> {
  const vary = getVary(stored.headers, config.cache);

  if (Array.isArray(vary) && !matchesVary(vary, stored.meta?.vary, config.headers)) {
    return false;
  }

  return matchesAuthorization(stored, config);
}

/**
 * Checks if a stored response belongs to the credentials that were sent. Ignores the other
 * `Vary` headers because adapters may have changed them.
 */
export async function matchesStoredCredentials(
  stored: CachedResponse,
  config: InternalCacheRequestConfig
): Promise<boolean> {
  if (
    config.cache &&
    config.cache.vary !== false &&
    stored.meta?.vary?.authorization &&
    !matchesVary(['authorization'], stored.meta.vary, config.headers)
  ) {
    return false;
  }

  return matchesAuthorization(stored, config);
}

/** Checks if this request can use an entry, either directly or by revalidating it. */
export async function canUseEntry(
  cache: Exclude<StorageValue, { data?: undefined }>,
  config: InternalCacheRequestConfig
): Promise<boolean> {
  // Vary: * is kept because the server can still validate it with a 304. That does not prove
  // that the stored body belongs to these credentials.
  if (cache.state !== 'cached' && getVary(cache.data.headers, config.cache) === '*') {
    return matchesAuthorization(cache.data, config);
  }

  return canReuseStored(cache.data, config);
}

/** Checks if the error of another request can be given to one that was waiting for it. */
export function canShareError(
  error: Partial<AxiosError> | undefined,
  config: InternalCacheRequestConfig,
  location: InstanceLocation
): boolean {
  const requestHeaders = error?.config?.headers;
  const responseHeaders = error?.response?.headers as CachedResponse['headers'] | undefined;

  // The error holds the config of the failed request, which exposes its credentials. Does not
  // depend on cache.vary because that only controls which responses can be reused.
  if (
    location === 'server' &&
    error?.config?.headers &&
    (getCredentials(error.config) !== getCredentials(config) ||
      // Not sent when auth is present, but still exposed
      getCredentials({ headers: error.config.headers }) !==
        getCredentials({ headers: config.headers }))
  ) {
    return false;
  }

  // An error response is also specific to the headers of the request that received it
  const vary = responseHeaders && getVary(responseHeaders, config.cache);

  if (vary === undefined) {
    return true;
  }

  return (
    Array.isArray(vary) &&
    !!requestHeaders &&
    canReuse(responseHeaders!, extractHeaders(requestHeaders, vary), config)
  );
}

/**
 * Removes the conditional headers if the credentials change after this call. Interceptors that
 * run after the cache can still do it, and a 304 would return a body that belongs to the
 * previous ones.
 */
export function guardRevalidation(config: InternalCacheRequestConfig): void {
  const credentials = getCredentials(config);

  // Axios only calls transformRequest after all interceptors
  config.transformRequest = [config.transformRequest || []].flat().concat(function (data, headers) {
    if (getCredentials({ headers, auth: this.auth }) !== credentials) {
      headers.delete(Header.IfNoneMatch);
      headers.delete(Header.IfModifiedSince);
    }

    return data;
  });
}

/** Returns the values of the `Vary` headers for debug messages. */
export function describeVary(
  vary: ReturnType<typeof getVary>,
  headers: InternalCacheRequestConfig['headers']
): unknown {
  return Array.isArray(vary) ? redactAuthorization(extractHeaders(headers, vary)) : vary;
}
