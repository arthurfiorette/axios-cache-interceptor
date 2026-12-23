import { parse } from 'cache-parser';
import { Header } from './headers.ts';
import type { HeaderInterpreter } from './types.ts';

/**
 * @deprecated This function will be hidden in future versions. Please tell us why you need it at https://github.com/arthurfiorette/axios-cache-interceptor/issues/1158
 */
export const defaultHeaderInterpreter: HeaderInterpreter = (headers, location) => {
  if (!headers) return 'not enough headers';

  const cacheControl: unknown = headers[Header.CacheControl];

  if (cacheControl) {
    const cc = parse(String(cacheControl));

    if (
      // The header indicates that this response should not be cached.
      cc.noCache ||
      cc.noStore ||
      // Server-side handling of private data
      (location === 'server' && cc.private)
    ) {
      return 'dont cache';
    }

    // s-maxage overrides max-age (and the freshness implied by immutable)
    // for shared caches. A server-side instance is the shared-cache case
    // here, just as it is for `private` above; clients ignore s-maxage.
    const maxAge = location === 'server' && cc.sMaxAge !== undefined ? cc.sMaxAge : cc.maxAge;

    if (cc.immutable && !(location === 'server' && cc.sMaxAge !== undefined)) {
      // 1 year is sufficient, as Infinity may cause problems with certain storages.
      // It might not be the best way, but a year is better than none. Facebook shows
      // that a browser session stays at the most 1 month.
      return {
        cache: 1000 * 60 * 60 * 24 * 365
      };
    }

    if (maxAge !== undefined) {
      const age = String(headers[Header.Age] ?? '')
        .split(',', 1)[0]!
        .trim();
      const ageSeconds = /^[0-9]+$/.test(age) ? Math.min(Number(age), Number.MAX_SAFE_INTEGER) : 0;

      // proxy-revalidate has the same meaning as must-revalidate for shared
      // caches (RFC 9111 Section 5.2.2.8), and s-maxage implies
      // proxy-revalidate (Section 5.2.2.10), so a server-side instance must
      // not serve the response stale once it expires. Clients are private
      // caches and ignore both directives.
      const sharedMustRevalidate =
        location === 'server' && (cc.proxyRevalidate || cc.sMaxAge !== undefined);

      return {
        cache: (maxAge - ageSeconds) * 1000,
        // Already out of date, must be requested again
        // I couldn't find any documentation about which should be used, as they
        // are not meant to overlap each other. But, as we cannot request in the
        // background, as the stale-while-revalidate says, and we just increase
        // its staleTtl when it's present, max-stale is being preferred over
        // stale-while-revalidate.
        stale: sharedMustRevalidate
          ? undefined
          : cc.maxStale !== undefined
            ? cc.maxStale * 1000
            : cc.staleWhileRevalidate !== undefined
              ? cc.staleWhileRevalidate * 1000
              : undefined
      };
    }
  }

  const expires: unknown = headers[Header.Expires];

  if (expires) {
    const milliseconds = Date.parse(String(expires)) - Date.now();
    return milliseconds >= 0 ? { cache: milliseconds } : 'dont cache';
  }

  return 'not enough headers';
};
