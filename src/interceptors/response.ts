import type { AxiosResponseHeaders } from 'axios';
import { parse } from 'cache-parser';
import type { AxiosCacheInstance, CacheAxiosResponse, CacheRequestConfig } from '../cache/axios.ts';
import type { CacheProperties } from '../cache/cache.ts';
import { bindAuthorization, redactAuthorization } from '../header/authorization.ts';
import { extractHeaders } from '../header/extract.ts';
import { Header } from '../header/headers.ts';
import { getVary } from '../header/vary.ts';
import type { CachedStorageValue } from '../storage/types.ts';
import { testCachePredicate } from '../util/cache-predicate.ts';
import { updateCache } from '../util/update-cache.ts';
import type { ResponseInterceptor } from './build.ts';
import { createCacheResponse, isMethodIn } from './util.ts';
import { canReuseStored, matchesStoredCredentials } from './variant.ts';

/**
 * @deprecated This function will be hidden in future versions. Please tell us why you need it at https://github.com/arthurfiorette/axios-cache-interceptor/issues/1158
 */
export function defaultResponseInterceptor(axios: AxiosCacheInstance): ResponseInterceptor {
  /**
   * Resolves or rejects a deferred stored in the axios waiting map. Use resolve to proceed
   * checking the previously updated cache or reject to abort deduplicated requests with an error.
   */
  const replyDeferred = (responseId: string, mode: 'reject' | 'resolve', error?: any) => {
    // Rejects the deferred, if present
    const deferred = axios.waiting.get(responseId);

    if (deferred) {
      deferred[mode](error);
      axios.waiting.delete(responseId);

      if (__ACI_DEV__) {
        axios.debug({
          id: responseId,
          msg: `Found waiting deferred(s) and ${mode} them`
        });
      }
    }
  };

  /** Removes an entry and wakes the requests waiting for it, so they make their own request. */
  const removeEntry = async (id: string, config: CacheRequestConfig) => {
    const deferred = axios.waiting.get(id);

    await axios.storage.remove(id, config);
    deferred?.resolve();

    // A new request may have replaced the deferred while an async storage removed the entry
    if (axios.waiting.get(id) === deferred) {
      axios.waiting.delete(id);
    }
  };

  const onFulfilled: ResponseInterceptor['onFulfilled'] = async (response) => {
    // When response.config is not present, the response is indeed an error.
    if (!response?.config) {
      if (__ACI_DEV__) {
        axios.debug({
          msg: 'Unknown response received (not an Axios response)',
          data: response
        });
      }

      // Re-throws the error
      throw response;
    }

    response.id = response.config.id!;
    response.cached ??= false;

    const config = response.config;
    // Request interceptor merges defaults with per request configuration
    const cacheConfig = config.cache as CacheProperties;

    // Response is already cached
    if (response.cached) {
      if (__ACI_DEV__) {
        axios.debug({
          id: response.id,
          msg: 'Returned cached response'
        });
      }

      return response;
    }

    // Skip cache: either false or weird behavior
    // config.cache should always exist, at least from global config merge.
    if (!cacheConfig) {
      if (__ACI_DEV__) {
        axios.debug({
          id: response.id,
          msg: 'Response received without cache config',
          data: response
        });
      }

      response.cached = false;
      return response;
    }

    // Update other entries before updating itself
    if (cacheConfig.update) {
      await updateCache(axios.storage, response, cacheConfig.update);
    }

    if (!isMethodIn(config.method, cacheConfig.methods)) {
      if (__ACI_DEV__) {
        axios.debug({
          id: response.id,
          msg: `Method ${config.method} not cacheable (allowed: ${cacheConfig.methods})`
        });
      }

      return response;
    }

    const cache = await axios.storage.get(response.id, config);

    if (
      // If the request interceptor had a problem or it wasn't cached
      cache.state !== 'loading'
    ) {
      if (__ACI_DEV__) {
        axios.debug({
          id: response.id,
          msg: 'Response received but storage not in loading state',
          data: { cacheState: cache.state }
        });
      }

      // The entry may have been evicted (#833) or updated by another cache instance
      // (#1240). Wake local followers so they re-read storage and retry when needed.
      // https://github.com/arthurfiorette/axios-cache-interceptor/issues/833
      // https://github.com/arthurfiorette/axios-cache-interceptor/issues/1240
      replyDeferred(response.id, 'resolve');
      return response;
    }

    // The config indicates that this response should not be cached.
    if (
      // For 'loading' values (previous: stale), this check already ran in the past.
      !cache.data &&
      !(await testCachePredicate(response, cacheConfig.cachePredicate))
    ) {
      replyDeferred(response.id, 'resolve');

      if (__ACI_DEV__) {
        axios.debug({
          id: response.id,
          msg: 'Cache predicate rejected this response'
        });
      }

      return response;
    }

    // Later interceptors can change the credentials and still send conditional headers. The
    // stored body belongs to someone else, so the 304 is returned as is.
    if (
      response.status === 304 &&
      cache.data &&
      !(await matchesStoredCredentials(cache.data, config))
    ) {
      if (__ACI_DEV__) {
        axios.debug({
          id: response.id,
          msg: 'Received a 304 for different credentials, ignoring the stored response'
        });
      }

      await removeEntry(response.id, config);
      return response;
    }

    // Prevent remnant headers from the remote server from breaking the implementation
    for (const header of Object.keys(response.headers)) {
      if (header.startsWith('x-axios-cache')) {
        delete response.headers[header];
      }
    }

    let ttl = cacheConfig.ttl || -1; // always set from global config
    let staleTtl: number | undefined;

    if (cacheConfig.interpretHeader) {
      const expirationTime = axios.headerInterpreter(response.headers, axios.location);

      // Cache should not be used
      if (expirationTime === 'dont cache') {
        replyDeferred(response.id, 'resolve');

        if (__ACI_DEV__) {
          axios.debug({
            id: response.id,
            msg: 'Cache-Control header indicates: do not cache'
          });
        }

        return response;
      }

      if (expirationTime !== 'not enough headers') {
        if (typeof expirationTime === 'number') {
          ttl = expirationTime;
        } else {
          ttl = expirationTime.cache;
          staleTtl = expirationTime.stale;
        }
      }
    }

    if (typeof ttl === 'function') {
      ttl = await ttl(response);
    }

    const data = createCacheResponse(response, cache.data);

    // Store revalidation metadata in meta.revalidation (single source of truth)
    if (cacheConfig.etag || cacheConfig.modifiedSince) {
      data.meta ??= {};
      data.meta.revalidation = {};

      // ETag: store response's ETag or custom value
      if (cacheConfig.etag) {
        const etag = cacheConfig.etag === true ? response.headers[Header.ETag] : cacheConfig.etag;
        if (etag) {
          data.meta.revalidation.etag = etag;
        }
      }

      // Last-Modified: store response's Last-Modified, cache timestamp (true), or custom date
      if (cacheConfig.modifiedSince) {
        data.meta.revalidation.lastModified =
          cacheConfig.modifiedSince === true
            ? response.headers[Header.LastModified] || true
            : cacheConfig.modifiedSince.toUTCString();
      }
    }

    const authorization = await bindAuthorization(
      response.headers,
      config,
      axios.location,
      // Only set at this point when a 304 validated the stored response
      response.cached ? data : undefined
    );

    // The credentials cannot be hashed in this runtime, and storing them is not safe
    if (authorization === undefined) {
      if (__ACI_DEV__) {
        axios.debug({
          id: response.id,
          msg: 'Response requires Authorization but crypto.subtle is not available: do not cache'
        });
      }

      if (cache.data) {
        await removeEntry(response.id, config);
      } else {
        replyDeferred(response.id, 'resolve');
      }

      return response;
    }

    // A 304 may have changed this. Uses a new object because the previous one can still be in
    // use by the storage.
    if (authorization || data.meta?.authorization) {
      data.meta = { ...data.meta, authorization: authorization || undefined };
    }

    // Either marks the response as stale (Vary *) or sets request Vary headers into metadata
    const vary = getVary(response.headers, cacheConfig);

    if (vary) {
      // For valid values, store the subset of request headers in the cache response
      if (Array.isArray(vary)) {
        data.meta ??= {};
        data.meta.vary = extractHeaders(config.headers, vary);

        if (__ACI_DEV__) {
          axios.debug({
            id: response.id,
            msg: 'Storing response with Vary metadata',
            data: { vary, extracted: redactAuthorization(data.meta.vary) }
          });
        }

        // The RFC states that * must revalidate every time per RFC 9110.
      } else if (vary === '*') {
        if (__ACI_DEV__) {
          axios.debug({
            id: response.id,
            msg: 'Vary: * detected, storing as stale'
          });
        }

        // Marks cache as stale immediately
        await axios.storage.set(
          response.id,
          {
            state: 'stale',
            createdAt: Date.now(),
            data,
            ttl
          },
          config
        );

        replyDeferred(response.id, 'resolve');
        return response;
      }
    }

    if (__ACI_DEV__) {
      axios.debug({
        id: response.id,
        msg: 'Caching response',
        data: { ttl, staleTtl, interpretHeader: cacheConfig.interpretHeader }
      });
    }

    const newCache: CachedStorageValue = {
      state: 'cached',
      ttl,
      staleTtl,
      createdAt: Date.now(),
      data
    };

    // Define this key as cached in the storage
    await axios.storage.set(response.id, newCache, config);
    replyDeferred(response.id, 'resolve');

    if (__ACI_DEV__) {
      axios.debug({
        id: response.id,
        msg: 'Response cached successfully',
        data: { state: newCache.state, ttl: newCache.ttl }
      });
    }

    // Return the response with cached as false, because it was not cached at all
    return response;
  };

  const onRejected: ResponseInterceptor['onRejected'] = async (error) => {
    // When response.config is not present, the response is indeed an error.
    if (!error.isAxiosError || !error.config) {
      if (__ACI_DEV__) {
        axios.debug({
          msg: 'A non-AxiosError was thrown and the cache interceptor could not identify the failing request. The deferred and loading cache entry cannot be cleaned up. Custom adapters must always throw an AxiosError. See https://axios-cache-interceptor.js.org/guide/interceptors#custom-adapters',
          data: error
        });
      }

      // We should probably re-request the response to avoid an infinite loading state here
      // but, since this is an unknown error, we cannot figure out what request ID to use.
      // And the only solution is to let the storage actively reject the current loading state.
      throw error;
    }

    const config = error.config as CacheRequestConfig & { headers: AxiosResponseHeaders };
    const id = config.id;
    const cacheConfig = config.cache as CacheProperties;
    const response = error.response as CacheAxiosResponse | undefined;

    // config.cache should always exist, at least from global config merge.
    if (!cacheConfig || !id) {
      if (__ACI_DEV__) {
        axios.debug({
          msg: 'Request failed without cache config',
          data: { error }
        });
      }

      throw error;
    }

    if (!isMethodIn(config.method, cacheConfig.methods)) {
      if (__ACI_DEV__) {
        axios.debug({
          id,
          msg: `Method ${config.method} not cacheable (allowed: ${cacheConfig.methods})`
        });
      }

      // Rejects all other requests waiting for this response
      await axios.storage.remove(id, config);
      replyDeferred(id, 'reject', error);

      throw error;
    }

    const cache = await axios.storage.get(id, config);

    if (
      // This will only not be loading if the interceptor broke
      cache.state !== 'loading' ||
      cache.previous !== 'stale'
    ) {
      if (__ACI_DEV__) {
        axios.debug({
          id,
          msg: 'Request error with unexpected cache state',
          data: {
            cacheState: cache.state,
            previous: cache.state === 'loading' ? cache.previous : undefined,
            errorCode: error.code
          }
        });
      }

      // Do not clear cache if this request is cached, but the request was cancelled before returning the cached response
      if (
        error.code !== 'ERR_CANCELED' ||
        (error.code === 'ERR_CANCELED' && cache.state !== 'cached')
      ) {
        await axios.storage.remove(id, config);
      }

      // Handle canceled requests differently from other errors
      // Canceled requests should not propagate the error to waiting deduplicated requests
      // Instead, resolve the deferred so waiting requests can make their own network call
      if (error.code === 'ERR_CANCELED') {
        replyDeferred(id, 'resolve');
      } else {
        // Rejects all other requests waiting for this response
        replyDeferred(id, 'reject', error);
      }

      throw error;
    }

    if (cacheConfig.staleIfError && (await canReuseStored(cache.data, config))) {
      const cacheControl = String(response?.headers[Header.CacheControl]);
      const staleHeader = cacheControl && parse(cacheControl).staleIfError;

      const staleIfError =
        typeof cacheConfig.staleIfError === 'function'
          ? await cacheConfig.staleIfError(response, cache, error)
          : cacheConfig.staleIfError === true && staleHeader
            ? staleHeader * 1000 // staleIfError is in seconds
            : cacheConfig.staleIfError;

      if (__ACI_DEV__) {
        axios.debug({
          id,
          msg: 'staleIfError config found for failed request',
          data: { staleIfError, createdAt: cache.createdAt }
        });
      }

      if (
        staleIfError === true ||
        // staleIfError is the number of milliseconds that stale is allowed to be used
        (typeof staleIfError === 'number' && cache.createdAt + staleIfError > Date.now())
      ) {
        // re-mark the cache as stale
        await axios.storage.set(
          id,
          {
            state: 'stale',
            createdAt: Date.now(),
            data: cache.data
          },
          config
        );
        // Resolve all other requests waiting for this response
        const waiting = axios.waiting.get(id);

        if (waiting) {
          waiting.resolve();
          axios.waiting.delete(id);

          if (__ACI_DEV__) {
            axios.debug({
              id,
              msg: 'Found waiting deferred(s) and resolved them'
            });
          }
        }

        if (__ACI_DEV__) {
          axios.debug({
            id,
            msg: 'staleIfError: returning stale cache for failed request'
          });
        }

        return {
          cached: true,
          stale: true,
          config,
          id,
          data: cache.data.data,
          headers: cache.data.headers,
          status: cache.data.status,
          statusText: cache.data.statusText
        };
      }
    }

    if (__ACI_DEV__) {
      axios.debug({
        id,
        msg: 'Unhandled error, cleaning up',
        data: { errorCode: error.code, errorMessage: error.message }
      });
    }

    // Rejects all other requests waiting for this response
    await axios.storage.remove(id, config);
    replyDeferred(id, 'reject', error);

    throw error;
  };

  return {
    onFulfilled,
    onRejected
  };
}
