import { parse } from 'cache-parser';
import type { CacheRequestConfig, InternalCacheRequestConfig } from '../cache/axios.ts';
import type { CachedResponse } from '../storage/types.ts';
import type { InstanceLocation } from '../util/types.ts';
import { Header } from './headers.ts';
import { getVary, matchesVary } from './vary.ts';

type RequestHeaders = InternalCacheRequestConfig['headers'];

/** `vary: false` or a custom list replaces everything that would be detected. */
function isEnabled(cache: CacheRequestConfig['cache']): boolean {
  return !!cache && cache.vary !== false && !Array.isArray(cache.vary);
}

/**
 * Returns the hash of the credentials a response is bound to, `null` when any request can reuse
 * it or `undefined` when it cannot be cached. Shared caches cannot reuse responses to requests
 * with `Authorization` unless a directive allows it (RFC 9111 Section 3.5). Binding them to the
 * credentials keeps caching useful for servers that always send the same token.
 *
 * @param validated The stored response that a 304 validated, if any.
 */
export async function bindAuthorization(
  responseHeaders: CachedResponse['headers'],
  config: { headers: RequestHeaders; cache?: CacheRequestConfig['cache'] },
  location: InstanceLocation,
  validated?: CachedResponse
): Promise<string | null | undefined> {
  const cc = parse(String(responseHeaders[Header.CacheControl] ?? ''));

  if (cc.public || cc.mustRevalidate || cc.sMaxAge !== undefined) {
    return null;
  }

  // The body still belongs to the credentials that received it
  if (validated?.meta?.authorization) {
    return validated.meta.authorization;
  }

  // Axios does not send null or false headers
  if (location !== 'server' || !config.headers.get('authorization')) {
    return null;
  }

  const vary = getVary(responseHeaders, config.cache);

  // Already checked with the other Vary headers
  if (Array.isArray(vary) && vary.includes('authorization')) {
    return null;
  }

  const hash = await hashAuthorization(config.headers);

  // Requests that disabled the check share the key with the ones that did not, so the entry
  // must be bound anyway. This value never matches a hash.
  return hash || (isEnabled(config.cache) ? undefined : 'unavailable');
}

/**
 * Returns the SHA-256 of the `Authorization` header, so credentials are never stored. Returns
 * `undefined` without the header or when the runtime has no global Web Crypto (Node.js < 19).
 */
export async function hashAuthorization(headers: RequestHeaders): Promise<string | undefined> {
  const value = headers.get('authorization');
  const subtle = globalThis.crypto?.subtle;

  if (!value || !subtle) {
    return undefined;
  }

  const hash = await subtle.digest('SHA-256', new TextEncoder().encode(String(value).trim()));

  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Checks if a stored response is not bound to credentials other than the ones in the request. */
export async function matchesAuthorization(
  stored: CachedResponse,
  config: InternalCacheRequestConfig
): Promise<boolean> {
  return (
    !stored.meta?.authorization ||
    !isEnabled(config.cache) ||
    stored.meta.authorization === (await hashAuthorization(config.headers))
  );
}

/**
 * Checks if an error can be given to a request that was waiting for another one. The error
 * holds the config of the failed request, which exposes its credentials.
 */
export function canShareError(
  errorHeaders: RequestHeaders | undefined,
  config: InternalCacheRequestConfig,
  location: InstanceLocation
): boolean {
  return (
    location !== 'server' ||
    !isEnabled(config.cache) ||
    !errorHeaders ||
    // Also works when a custom adapter copied the headers to a plain object
    matchesVary(['authorization'], errorHeaders, config.headers)
  );
}

/** Hides credentials from debug messages. */
export function redactAuthorization(
  headers: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  return (
    headers &&
    Object.fromEntries(
      Object.entries(headers).map(([name, value]) => [
        name,
        value && name.toLowerCase() === 'authorization' ? '[redacted]' : value
      ])
    )
  );
}
