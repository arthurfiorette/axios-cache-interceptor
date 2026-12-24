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
 * Checks if a response can only be reused by requests with the same `Authorization`. Shared
 * caches cannot reuse these responses unless a directive allows it (RFC 9111 Section 3.5).
 * Binding them to the credentials keeps caching useful for servers that always send the same
 * token.
 */
export function requiresAuthorization(
  responseHeaders: CachedResponse['headers'],
  config: { headers: RequestHeaders; cache?: CacheRequestConfig['cache'] },
  location: InstanceLocation
): boolean {
  if (location !== 'server' || !isEnabled(config.cache) || !config.headers.has('authorization')) {
    return false;
  }

  const vary = getVary(responseHeaders, config.cache);

  // Already checked with the other Vary headers
  if (Array.isArray(vary) && vary.includes('authorization')) {
    return false;
  }

  const cc = parse(String(responseHeaders[Header.CacheControl] ?? ''));

  return !cc.public && !cc.mustRevalidate && cc.sMaxAge === undefined;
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
