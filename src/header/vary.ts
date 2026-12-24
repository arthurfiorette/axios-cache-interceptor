import { parse as parseCacheControl } from 'cache-parser';
import { compare, parse } from 'http-vary';
import type { CacheRequestConfig, InternalCacheRequestConfig } from '../cache/axios.ts';
import type { CachedResponse } from '../storage/types.ts';
import type { InstanceLocation } from '../util/types.ts';
import { extractHeaders } from './extract.ts';
import { Header } from './headers.ts';

/**
 * Headers that axios may fill in after the request interceptors. They are missing when the
 * cache is read but present when the response is stored.
 */
const ADAPTER_HEADERS = ['accept-encoding', 'content-type', 'user-agent'];

/**
 * Returns the `Authorization` value a response is bound to, if any. Shared caches cannot reuse
 * these responses unless a directive allows it (RFC 9111 Section 3.5). Binding them to the
 * credentials instead keeps caching useful for servers that always send the same token.
 */
export function getBoundAuthorization(
  responseHeaders: CachedResponse['headers'],
  requestHeaders: InternalCacheRequestConfig['headers'],
  location: InstanceLocation
): Record<string, string | undefined> | undefined {
  if (location !== 'server' || !requestHeaders.has('authorization')) {
    return undefined;
  }

  const cc = parseCacheControl(String(responseHeaders[Header.CacheControl] ?? ''));

  if (cc.public || cc.mustRevalidate || cc.sMaxAge !== undefined) {
    return undefined;
  }

  return extractHeaders(requestHeaders, ['authorization']);
}

/**
 * Returns the request headers a response varies by, `null` when its `Vary` header cannot be
 * parsed or `undefined` when there is nothing to check.
 *
 * @param stored The request header values saved with the response. `authorization` is checked
 *   when present here, even if the `Vary` header does not list it.
 */
export function getVary(
  headers: CachedResponse['headers'],
  cache: CacheRequestConfig['cache'],
  stored: Record<string, unknown> | undefined
): string[] | '*' | null | undefined {
  if (!cache || cache.vary === false) {
    return undefined;
  }

  // A custom list replaces everything that would be detected
  if (Array.isArray(cache.vary)) {
    return headers[Header.Vary] ? cache.vary : undefined;
  }

  const vary = headers[Header.Vary]
    ? // The default limit silently drops the remaining names
      parse(headers[Header.Vary], Number.POSITIVE_INFINITY)
    : undefined;

  if (!stored || !('authorization' in stored) || vary === '*' || vary === null) {
    return vary;
  }

  return vary?.includes('authorization') ? vary : [...(vary || []), 'authorization'];
}

/** Checks if the request has the same values for all the provided header names. */
export function matchesVary(
  vary: string[],
  stored: Record<string, unknown> | undefined,
  headers: InternalCacheRequestConfig['headers']
): boolean {
  return (
    !!stored &&
    compare(
      vary.map((name) => name.toLowerCase()),
      stored as Record<string, string | undefined>,
      headers
    )
  );
}

/**
 * Checks if a response can be given to this request without asking the server. Must be called
 * before using any stored or shared response, because a key only selects a candidate.
 */
export function canReuse(
  responseHeaders: CachedResponse['headers'],
  stored: Record<string, unknown> | undefined,
  config: InternalCacheRequestConfig
): boolean {
  const vary = getVary(responseHeaders, config.cache, stored);

  if (vary === undefined) {
    return true;
  }

  return (
    Array.isArray(vary) &&
    matchesVary(
      vary.filter(
        (name) => config.headers.has(name) || !ADAPTER_HEADERS.includes(name.toLowerCase())
      ),
      stored,
      config.headers
    )
  );
}
