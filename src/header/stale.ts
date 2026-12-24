import { type CacheControl, parse } from 'cache-parser';
import type { CachedResponse } from '../storage/types.ts';
import type { InstanceLocation } from '../util/types.ts';
import { Header } from './headers.ts';

/**
 * Checks if a shared cache must revalidate the response once it expires. s-maxage implies
 * proxy-revalidate (RFC 9111 Section 5.2.2.10), and clients are private caches that ignore both.
 */
function sharedMustRevalidate(cc: CacheControl, location: InstanceLocation): boolean {
  return location === 'server' && (!!cc.proxyRevalidate || cc.sMaxAge !== undefined);
}

/**
 * Checks if the `Cache-Control` of a stored response forbids using it after it expires
 * without asking the server.
 */
export function forbidsStale(
  headers: CachedResponse['headers'],
  location: InstanceLocation
): boolean {
  const cc = parse(String(headers[Header.CacheControl] ?? ''));

  return !!cc.mustRevalidate || sharedMustRevalidate(cc, location);
}

/** Returns for how many milliseconds a response can be used after it expires. */
export function getStaleTtl(cc: CacheControl, location: InstanceLocation): number | undefined {
  if (sharedMustRevalidate(cc, location)) {
    return undefined;
  }

  // I couldn't find any documentation about which should be used, as they
  // are not meant to overlap each other. But, as we cannot request in the
  // background, as the stale-while-revalidate says, and we just increase
  // its staleTtl when it's present, max-stale is being preferred over
  // stale-while-revalidate.
  const seconds = cc.maxStale ?? cc.staleWhileRevalidate;

  return seconds === undefined ? undefined : seconds * 1000;
}
