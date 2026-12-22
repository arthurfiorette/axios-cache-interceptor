import { compare, parse } from 'http-vary';
import type { CacheRequestConfig, InternalCacheRequestConfig } from '../cache/axios.ts';
import type { CachedResponse } from '../storage/types.ts';
import { Header } from './headers.ts';

/**
 * Headers that axios may fill in after the request interceptors. They are missing when the
 * cache is read but present when the response is stored.
 */
const ADAPTER_HEADERS = ['accept-encoding', 'content-type', 'user-agent'];

/**
 * Returns the request headers a response varies by, `null` when its `Vary` header cannot be
 * parsed or `undefined` when there is nothing to check.
 */
export function getVary(
  headers: CachedResponse['headers'],
  cache: CacheRequestConfig['cache']
): string[] | '*' | null | undefined {
  if (!cache || cache.vary === false || !headers[Header.Vary]) {
    return undefined;
  }

  return Array.isArray(cache.vary)
    ? cache.vary
    : // The default limit silently drops the remaining names
      parse(headers[Header.Vary], Number.POSITIVE_INFINITY);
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
  const vary = getVary(responseHeaders, config.cache);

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
