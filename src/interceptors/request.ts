import { deferred } from 'fast-defer';
import type {
  AxiosCacheInstance,
  CacheAxiosResponse,
  InternalCacheRequestConfig
} from '../cache/axios.ts';
import {
  canShareError,
  hashAuthorization,
  matchesAuthorization,
  redactAuthorization
} from '../header/authorization.ts';
import { extractHeaders } from '../header/extract.ts';
import { Header } from '../header/headers.ts';
import { canReuse, getVary, matchesVary } from '../header/vary.ts';
import type { CachedResponse, LoadingStorageValue } from '../storage/types.ts';
import { regexOrStringMatch } from '../util/cache-predicate.ts';
import type { RequestInterceptor } from './build.ts';
import { createValidateStatus, isMethodIn, updateStaleRequest } from './util.ts';

/**
 * @deprecated This function will be hidden in future versions. Please tell us why you need it at https://github.com/arthurfiorette/axios-cache-interceptor/issues/1158
 */
export function defaultRequestInterceptor(axios: AxiosCacheInstance): RequestInterceptor {
  /** Generates the key of this request's own variant of a stored response. */
  const generateVariantKey = async (stored: CachedResponse, config: InternalCacheRequestConfig) => {
    const vary = getVary(stored.headers, config.cache);

    // Generate base key without id field (otherwise returns config.id)
    return axios.generateKey(
      { ...config, id: undefined },
      {
        vary: {
          ...(Array.isArray(vary) && extractHeaders(config.headers, vary)),
          ...(stored.meta?.authorization && {
            authorization: await hashAuthorization(config.headers)
          })
        }
      }
    );
  };

  const onFulfilled: RequestInterceptor['onFulfilled'] = async (config) => {
    config.id = axios.generateKey(config, {
      vary:
        config.cache && Array.isArray(config.cache.vary)
          ? extractHeaders(config.headers, config.cache.vary)
          : undefined
    });

    if (config.cache === false) {
      if (__ACI_DEV__) {
        axios.debug({
          id: config.id,
          msg: 'Cache disabled: config.cache === false'
        });
      }

      return config;
    }

    // merge defaults with per request configuration
    config.cache = { ...axios.defaults.cache, ...config.cache };

    // Check if cache is disabled via enabled flag
    if (config.cache.enabled === false) {
      if (__ACI_DEV__) {
        axios.debug({
          id: config.id,
          msg: 'Cache disabled: config.cache.enabled === false'
        });
      }

      return config;
    }

    // ignoreUrls (blacklist)
    if (
      typeof config.cache.cachePredicate === 'object' &&
      config.cache.cachePredicate.ignoreUrls &&
      config.url
    ) {
      for (const url of config.cache.cachePredicate.ignoreUrls) {
        if (regexOrStringMatch(url, config.url)) {
          if (__ACI_DEV__) {
            axios.debug({
              id: config.id,
              msg: `URL ignored: matches ignoreUrls pattern`,
              data: { url: config.url, pattern: url }
            });
          }

          return config;
        }
      }
    }

    // allowUrls
    if (
      typeof config.cache.cachePredicate === 'object' &&
      config.cache.cachePredicate.allowUrls &&
      config.url
    ) {
      let matched = false;

      for (const url of config.cache.cachePredicate.allowUrls) {
        if (regexOrStringMatch(url, config.url)) {
          matched = true;

          if (__ACI_DEV__) {
            axios.debug({
              id: config.id,
              msg: `URL allowed: matches allowUrls pattern`,
              data: { url: config.url, pattern: url }
            });
          }
          break;
        }
      }

      if (!matched) {
        if (__ACI_DEV__) {
          axios.debug({
            id: config.id,
            msg: `URL rejected: not in allowUrls`,
            data: { url: config.url, allowUrls: config.cache.cachePredicate.allowUrls }
          });
        }
        return config;
      }
    }

    // Applies sufficient headers to prevent other cache systems from working along with this one
    //
    // It's currently used before isMethodIn because if the isMethodIn returns false, the request
    // shouldn't be cached and therefore neither in the browser.
    // https://stackoverflow.com/a/2068407
    if (config.cache.cacheTakeover) {
      config.headers.set(
        Header.CacheControl,
        'no-cache, no-store, must-revalidate, max-age=0',
        false
      );
      config.headers.set(Header.Pragma, 'no-cache', false);
      config.headers.set(Header.Expires, '0', false);
    }

    if (!isMethodIn(config.method, config.cache.methods)) {
      if (__ACI_DEV__) {
        axios.debug({
          id: config.id,
          msg: `Method ${config.method} not cacheable (allowed: ${config.cache.methods})`
        });
      }

      return config;
    }

    // Assumes that the storage handled stale responses
    let cache = await axios.storage.get(config.id, config);
    const overrideCache = config.cache.override;

    // Checks for vary mismatches in cached responses before proceeding
    // If a vary mismatch is detected, it will generate a new key based on the
    // current request headers and re-fetch the cache.
    if (cache.data) {
      const vary = getVary(cache.data.headers, config.cache);

      // Compares current request headers with cached vary headers (meta.vary)
      if (
        (Array.isArray(vary) && !matchesVary(vary, cache.data.meta?.vary, config.headers)) ||
        !(await matchesAuthorization(cache.data, config))
      ) {
        const newKey = await generateVariantKey(cache.data, config);

        // If ends up being a new key, change the cache to the new one
        if (config.id !== newKey) {
          if (__ACI_DEV__) {
            axios.debug({
              id: config.id,
              msg: 'Vary mismatch, switching to vary-aware key',
              data: {
                cachedHeaders: redactAuthorization(cache.data.meta?.vary),
                currentHeaders: Array.isArray(vary)
                  ? redactAuthorization(extractHeaders(config.headers, vary))
                  : undefined,
                vary,
                newKey
              }
            });
          }

          config.id = newKey;
          cache = await axios.storage.get(newKey, config);
        }
      }
    }

    // The entry may still belong to a different variant, so request again and overwrite it.
    if (
      cache.data &&
      // Checked after the concurrent request completes
      cache.state !== 'loading' &&
      // Vary: * is kept because the server can still validate it with a 304
      (((cache.state === 'cached' || getVary(cache.data.headers, config.cache) !== '*') &&
        !canReuse(cache.data.headers, cache.data.meta?.vary, config)) ||
        // A 304 does not prove that the stored body belongs to these credentials
        !(await matchesAuthorization(cache.data, config)))
    ) {
      if (__ACI_DEV__) {
        axios.debug({
          id: config.id,
          msg: 'Vary mismatch, ignoring cached entry'
        });
      }

      cache = { state: 'empty' };
    }

    // Not cached, continue the request, and mark it as fetching
    // biome-ignore lint/suspicious/noConfusingLabels: required to break condition in simultaneous accesses
    ignoreAndRequest: if (
      cache.state === 'empty' ||
      cache.state === 'stale' ||
      cache.state === 'must-revalidate' ||
      overrideCache
    ) {
      // This checks for simultaneous access to a new key. The js event loop jumps on the
      // first await statement, so the second (asynchronous call) request may have already
      // started executing.
      if (axios.waiting.has(config.id) && !overrideCache) {
        cache = await axios.storage.get(config.id, config);

        // This check is required when a request's cache is removed manually, let's say by
        // an `axios.storage.remove(key)` call, while it has a concurrent loading request.
        // Because in this case, the cache will be empty and may still have a pending key
        // in the waiting map.
        if (cache.state !== 'empty' && cache.state !== 'must-revalidate') {
          if (__ACI_DEV__) {
            axios.debug({
              id: config.id,
              msg: 'Concurrent request found, reusing result'
            });
          }

          break ignoreAndRequest;
        }
      }

      // Create a deferred to resolve other requests for the same key when it's completed
      const def = deferred<void>();
      axios.waiting.set(config.id, def);

      // Adds a default reject handler to catch when the request gets aborted without
      // others waiting for it.
      def.catch(() => undefined);

      await axios.storage.set(
        config.id,
        {
          state: 'loading',
          previous: overrideCache
            ? // Simply determine if the request is stale or not
              // based on whether it had previous data
              cache.data
              ? 'stale'
              : 'empty'
            : // TypeScript doesn't know that cache.state here can only be 'empty' or 'stale'
              (cache.state as 'stale' | 'must-revalidate'),

          data: cache.data as any,

          // If the cache is empty and asked to override it, use the current timestamp
          createdAt: overrideCache && !cache.createdAt ? Date.now() : (cache.createdAt as any)
        },
        config
      );

      // Skip adding conditional headers (If-None-Match, If-Modified-Since) when override is true.
      // The override option is meant to bypass cache and get fresh data, not revalidate existing cache.
      // Adding conditional headers would cause the server to return 304 Not Modified instead of fresh data.
      if ((cache.state === 'stale' || cache.state === 'must-revalidate') && !overrideCache) {
        updateStaleRequest(cache, { ...config, cache: config.cache });

        if (cache.data.meta?.authorization) {
          const authorization = config.headers.get('authorization');

          // Interceptors that run after this one can still change the credentials, and a 304
          // would return a body that belongs to the previous ones. Axios only calls
          // transformRequest after all interceptors.
          config.transformRequest = [config.transformRequest || []]
            .flat()
            .concat((data, headers) => {
              if (headers.get('authorization') !== authorization) {
                headers.delete(Header.IfNoneMatch);
                headers.delete(Header.IfModifiedSince);
              }

              return data;
            });
        }

        if (__ACI_DEV__) {
          axios.debug({
            id: config.id,
            msg: 'Stale revalidation: added conditional headers (If-None-Match/If-Modified-Since)'
          });
        }
      }

      config.validateStatus = createValidateStatus(config.validateStatus);

      if (__ACI_DEV__) {
        axios.debug({
          id: config.id,
          msg: 'Making network request',
          data: { overrideCache, cacheState: cache.state }
        });
      }

      // Hydrates any UI temporarily, if cache is available
      if (
        cache.data &&
        cache.state !== 'must-revalidate' &&
        canReuse(cache.data.headers, cache.data.meta?.vary, config) &&
        (await matchesAuthorization(cache.data, config))
      ) {
        await config.cache.hydrate?.(cache);
      }

      return config;
    }

    let cachedResponse: CachedResponse;

    if (cache.state === 'loading') {
      const deferred = axios.waiting.get(config.id);

      // The deferred may not exist when the process is using a persistent
      // storage and is cancelled in the middle of a request, this would result in
      // a pending loading state in the storage but no current promises to resolve
      if (!deferred) {
        // Hydrates any UI temporarily, if cache is available
        if (
          cache.data &&
          canReuse(cache.data.headers, cache.data.meta?.vary, config) &&
          (await matchesAuthorization(cache.data, config))
        ) {
          await config.cache.hydrate?.(cache);
        }

        return config;
      }

      if (__ACI_DEV__) {
        axios.debug({
          id: config.id,
          msg: 'Concurrent request detected, waiting...'
        });
      }

      try {
        // Deferred can't reuse the value because the user's storage might clone
        // or mutate the value, so we need to ask it again.
        // For example with memoryStorage + cloneData
        await deferred;
        const state = await axios.storage.get(config.id, config);

        // This is a cache mismatch and should never happen, but in case it does,
        // we need to redo the request all over again.
        /* c8 ignore start */
        if (!state.data) {
          if (__ACI_DEV__) {
            axios.debug({
              id: config.id,
              msg: 'Concurrent request completed without data, retrying'
            });
          }

          return onFulfilled!(config);
        }
        /* c8 ignore end */

        // After waiting, check if this request's vary headers match the cached variant
        // If mismatch, don't use the cache - make own request to prevent cache poisoning
        const vary = getVary(state.data.headers, config.cache);
        const cachedVary = state.data.meta?.vary;

        // Vary: * cannot be compared, so every waiting caller must make its own request.
        if (
          vary === '*' ||
          (((Array.isArray(vary) && !matchesVary(vary, cachedVary, config.headers)) ||
            !(await matchesAuthorization(state.data, config))) &&
            // Running again with the same key would find this same entry
            config.id !== (await generateVariantKey(state.data, config)))
        ) {
          if (__ACI_DEV__) {
            axios.debug({
              id: config.id,
              msg: 'Vary mismatch after concurrent request, making own request',
              data: {
                cachedVary: redactAuthorization(cachedVary),
                currentVary: Array.isArray(vary)
                  ? redactAuthorization(extractHeaders(config.headers, vary))
                  : vary
              }
            });
          }

          // Don't use cached response - rerun interceptor logic but with new key
          return onFulfilled!(config);
        }

        cachedResponse = state.data;
      } catch (err: any) {
        // An error response is also specific to the headers of the request that received it
        const errorHeaders = err?.response?.headers;
        const errorVary = errorHeaders && getVary(errorHeaders, config.cache);

        if (
          !canShareError(err?.config?.headers, config, axios.location) ||
          (errorVary !== undefined &&
            !canReuse(
              errorHeaders,
              Array.isArray(errorVary) && err.config?.headers
                ? extractHeaders(err.config.headers, errorVary)
                : undefined,
              config
            ))
        ) {
          if (__ACI_DEV__) {
            axios.debug({
              id: config.id,
              msg: 'Concurrent request failed with a different Vary or Authorization, making own request'
            });
          }

          return config;
        }

        // The deferred was rejected by the first request that encountered an error.
        // All deduplicated requests waiting on this deferred should fail with the same error
        // to maintain consistency and prevent multiple network retries for the same resource.
        if (__ACI_DEV__) {
          axios.debug({
            id: config.id,
            msg: 'Concurrent request failed, propagating error',
            data: err
          });
        }

        throw err;
      }
    } else {
      cachedResponse = cache.data;
    }

    // Another request may have replaced the entry since the first check. The response of this
    // one is returned without being cached, as the storage is not in a loading state for it.
    if (
      !canReuse(cachedResponse.headers, cachedResponse.meta?.vary, config) ||
      !(await matchesAuthorization(cachedResponse, config))
    ) {
      if (__ACI_DEV__) {
        axios.debug({
          id: config.id,
          msg: 'Vary mismatch with no separate key, making an uncached request'
        });
      }

      return config;
    }

    // The cached data is already transformed after receiving the response from the server.
    // Reapplying the transformation on the transformed data will have an unintended effect.
    // Since the cached data is already in the desired format, there is no need to apply the transformation function again.
    config.transformResponse = undefined;

    // Even though the response interceptor receives this one from here,
    // it has been configured to ignore cached responses = true
    config.adapter = function cachedAdapter(): Promise<CacheAxiosResponse> {
      return Promise.resolve({
        config,
        data: cachedResponse.data,
        headers: cachedResponse.headers,
        status: cachedResponse.status,
        statusText: cachedResponse.statusText,
        cached: true,
        stale: (cache as LoadingStorageValue).previous === 'stale',
        id: config.id!
      });
    };

    if (__ACI_DEV__) {
      axios.debug({
        id: config.id,
        msg: 'Using cached response'
      });
    }

    return config;
  };

  return {
    onFulfilled
  };
}
