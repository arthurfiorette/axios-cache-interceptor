import type { Method } from 'axios';
import { hash } from 'object-code';
import type { CacheRequestConfig } from '../cache/axios.ts';
import type { CachedResponseMeta } from '../storage/types.ts';
import type { KeyGenerator } from './types.ts';

// Remove first and last '/' char, if present
const SLASHES_REGEX = /^\/|\/$/g;

/**
 * `hash()` cannot see inside `Blob`, `ArrayBuffer`, `DataView` or stream bodies, so
 * requests with different binary data would all share one cache key and could be
 * answered with each other's cached response. Buffers are keyed by their bytes;
 * blobs and streams cannot be read synchronously, so they are keyed by identity:
 * reusing the same instance still hits the cache, a different one never collides.
 */
const identityIds = new WeakMap<object, number>();
let nextIdentityId = 1;

function identityId(value: object): number {
  let id = identityIds.get(value);

  if (id === undefined) {
    id = nextIdentityId++;
    identityIds.set(value, id);
  }

  return id;
}

function isBinaryData(value: unknown): boolean {
  return (
    (typeof Blob !== 'undefined' && value instanceof Blob) ||
    value instanceof ArrayBuffer ||
    (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) ||
    value instanceof DataView ||
    (typeof ReadableStream !== 'undefined' && value instanceof ReadableStream)
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Whether `data` contains binary values `hash()` would not tell apart. */
function hasBinaryData(value: unknown, seen: WeakSet<object>): boolean {
  if (isBinaryData(value)) {
    return true;
  }

  if (typeof FormData !== 'undefined' && value instanceof FormData) {
    return Array.from(value.values()).some((entry) => isBinaryData(entry));
  }

  if (Array.isArray(value) || isPlainObject(value)) {
    if (seen.has(value)) {
      return false;
    }
    seen.add(value);
    return Object.values(value).some((entry) => hasBinaryData(entry, seen));
  }

  return false;
}

/** Replaces binary values with markers `hash()` can tell apart. */
function normalizeBinaryData(value: unknown, seen: WeakMap<object, unknown>): unknown {
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return {
      'axios-cache-blob': identityId(value),
      size: value.size,
      type: value.type,
      ...(typeof File !== 'undefined' &&
        value instanceof File && { name: value.name, lastModified: value.lastModified })
    };
  }

  if (value instanceof ArrayBuffer || value instanceof DataView) {
    const bytes =
      value instanceof DataView
        ? new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
        : new Uint8Array(value);
    return { 'axios-cache-bytes': Array.from(bytes) };
  }

  if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) {
    return { 'axios-cache-bytes': Array.from(new Uint8Array(value)) };
  }

  if (typeof ReadableStream !== 'undefined' && value instanceof ReadableStream) {
    return { 'axios-cache-stream': identityId(value) };
  }

  if (typeof FormData !== 'undefined' && value instanceof FormData) {
    return {
      'axios-cache-form-data': Array.from(value.entries()).map(([name, entry]) => [
        name,
        normalizeBinaryData(entry, seen)
      ])
    };
  }

  if (Array.isArray(value) || isPlainObject(value)) {
    let normalized = seen.get(value);

    if (!normalized) {
      normalized = Array.isArray(value) ? [] : {};
      seen.set(value, normalized);

      for (const [name, entry] of Object.entries(value)) {
        (normalized as Record<string, unknown>)[name] = normalizeBinaryData(entry, seen);
      }
    }

    return normalized;
  }

  return value;
}

/**
 * Builds a generator that receives a {@link CacheRequestConfig} and optional metadata,
 * and returns a value hashed by {@link hash}.
 *
 * The value is hashed into a signed integer when the returned value from the provided
 * generator is not a `string` or a `number`.
 *
 * You can return any type of data structure.
 *
 * @example
 *
 * ```js
 * // This generator will return a hash code.
 * // The code will only be the same if url, method and data are the same.
 * const generator = buildKeyGenerator(({ url, method, data }) => ({
 *   url,
 *   method,
 *   data
 * }));
 * ```
 */
export function buildKeyGenerator<R = unknown, D = unknown>(
  generator: (request: CacheRequestConfig<R, D>, meta?: CachedResponseMeta) => unknown
): KeyGenerator<R, D> {
  return (request, meta) => {
    if (request.id) {
      return request.id;
    }

    const key = generator(request, meta);

    if (typeof key === 'string' || typeof key === 'number') {
      return `${key}`;
    }

    return `${hash(key)}`;
  };
}

/**
 * @deprecated This function will be hidden in future versions. Please tell us why you need it at https://github.com/arthurfiorette/axios-cache-interceptor/issues/1158
 */
export const defaultKeyGenerator = buildKeyGenerator(
  ({ baseURL, url, method, params, data, auth }, meta) => {
    // Remove trailing slashes to avoid generating different keys for the "same" final url.
    if (baseURL !== undefined) {
      baseURL = baseURL.replace(SLASHES_REGEX, '');
    } else {
      // just to have a consistent hash
      baseURL = '';
    }

    if (url !== undefined) {
      url = url.replace(SLASHES_REGEX, '');
    } else {
      // just to have a consistent hash
      url = '';
    }

    if (method !== undefined) {
      method = method.toLowerCase() as Method;
    } else {
      // just to have a consistent hash
      method = 'get';
    }

    return {
      url: baseURL + (baseURL && url ? '/' : '') + url,
      params,
      method,
      // Only normalize when needed, so keys of already persisted entries stay valid.
      data: hasBinaryData(data, new WeakSet()) ? normalizeBinaryData(data, new WeakMap()) : data,
      // Adapters turn auth into a header after the interceptors, so Vary checks never see it.
      // Only added when present to keep the keys of already persisted entries.
      ...(auth && { auth }),
      ...meta
    };
  }
);
