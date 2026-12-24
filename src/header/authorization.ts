import { parse } from 'cache-parser';
import type { CacheRequestConfig, InternalCacheRequestConfig } from '../cache/axios.ts';
import type { CachedResponse } from '../storage/types.ts';
import type { InstanceLocation } from '../util/types.ts';
import { Header } from './headers.ts';
import { getVary } from './vary.ts';

type RequestCredentials = Pick<InternalCacheRequestConfig, 'headers' | 'auth'>;

/** `vary: false` or a custom list replaces everything that would be detected. */
function isEnabled(cache: CacheRequestConfig['cache']): boolean {
  return !!cache && cache.vary !== false && !Array.isArray(cache.vary);
}

/** Returns the credentials that axios sends for a request. */
export function getCredentials({ headers, auth }: RequestCredentials): string | undefined {
  // Adapters replace the header when auth is present
  if (auth) {
    return JSON.stringify([auth.username, auth.password]);
  }

  // Custom adapters may have copied the headers to a plain object
  for (const [name, value] of Object.entries(headers)) {
    // Axios does not send null or false headers
    if (value && name.toLowerCase() === 'authorization') {
      return String(value).trim();
    }
  }

  return undefined;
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
  config: RequestCredentials & Pick<CacheRequestConfig, 'cache'>,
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

  if (location !== 'server' || !getCredentials(config)) {
    return null;
  }

  const enabled = isEnabled(config.cache);
  const vary = getVary(responseHeaders, config.cache);

  // Already checked with the other Vary headers, which do not include auth
  if (enabled && !config.auth && Array.isArray(vary) && vary.includes('authorization')) {
    return null;
  }

  const hash = await hashAuthorization(config);

  if (hash || enabled) {
    return hash;
  }

  // Requests that disabled the check share the key with the ones that did not, so the entry
  // must be bound anyway. This value never matches a hash.
  return 'unavailable';
}

/**
 * Returns the SHA-256 of the credentials, so they are never stored. Returns `undefined` without
 * credentials or when the runtime has no global Web Crypto (Node.js < 19).
 */
export async function hashAuthorization(config: RequestCredentials): Promise<string | undefined> {
  const credentials = getCredentials(config);
  const subtle = globalThis.crypto?.subtle;

  if (!credentials || !subtle) {
    return undefined;
  }

  const hash = await subtle.digest('SHA-256', new TextEncoder().encode(credentials));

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
    stored.meta.authorization === (await hashAuthorization(config))
  );
}

/** Hides credentials from debug messages. */
export function redactAuthorization(
  headers: Record<string, unknown> | undefined
): Record<string, unknown> | undefined {
  if (!headers) {
    return undefined;
  }

  const redacted = { ...headers };

  for (const name of Object.keys(redacted)) {
    if (redacted[name] && name.toLowerCase() === 'authorization') {
      redacted[name] = '[redacted]';
    }
  }

  return redacted;
}
