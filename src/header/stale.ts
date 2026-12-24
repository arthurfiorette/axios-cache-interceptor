import { parse } from 'cache-parser';
import type { CachedResponse } from '../storage/types.ts';
import type { InstanceLocation } from '../util/types.ts';
import { Header } from './headers.ts';

/**
 * Checks if the `Cache-Control` of a stored response forbids using it after it expires
 * without asking the server.
 */
export function forbidsStale(
  headers: CachedResponse['headers'],
  location: InstanceLocation
): boolean {
  const cc = parse(String(headers[Header.CacheControl] ?? ''));

  return (
    !!cc.mustRevalidate ||
    // Only shared caches follow these, and s-maxage implies proxy-revalidate (RFC 9111 5.2.2.10)
    (location === 'server' && (!!cc.proxyRevalidate || cc.sMaxAge !== undefined))
  );
}
