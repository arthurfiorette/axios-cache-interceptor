import assert from 'node:assert';
import { describe, it } from 'node:test';
import type { CacheRequestConfig } from '../../src/cache/axios.ts';
import { Header } from '../../src/header/headers.ts';
import { mockAxios, XMockRandom } from '../mocks/axios.ts';
import { mockDateNow } from '../utils.ts';

describe('LastModified handling', () => {
  it('Last modified header handling', async () => {
    const axios = mockAxios(
      {},
      {
        'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT',
        'cache-control': 'max-age=1'
      }
    );

    const config: CacheRequestConfig = {
      id: 'same request',
      cache: { interpretHeader: true, modifiedSince: true }
    };

    await axios.get('url', config);

    const response = await axios.get('url', config);
    assert.ok(response.cached);
    assert.equal(response.stale, false);
    assert.ok(response.data);

    // Sleep entire max age time (using await to function as setImmediate)
    await mockDateNow(1);

    const response2 = await axios.get('url', config);
    // from revalidation
    assert.ok(response2.cached);
    assert.equal(response.stale, false);
    assert.equal(response2.status, 200);
  });

  it('Last modified header handling in global config', async () => {
    const axios = mockAxios(
      { interpretHeader: true, modifiedSince: true },
      {
        'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT',
        'cache-control': 'max-age=1'
      }
    );

    await axios.get('url');

    const response = await axios.get('url');
    assert.ok(response.cached);
    assert.equal(response.stale, false);
    assert.ok(response.data);

    // Sleep entire max age time (using await to function as setImmediate)
    await mockDateNow(1);

    const response2 = await axios.get('url');
    // from revalidation
    assert.ok(response2.cached);
    assert.equal(response.stale, false);
    assert.equal(response2.status, 200);
  });

  it('ModifiedSince as Date', async () => {
    const axios = mockAxios({ ttl: 0 });

    const config: CacheRequestConfig = {
      id: 'same request',
      cache: { modifiedSince: new Date(2014, 1, 1) }
    };

    const response = await axios.get('url', config);
    assert.equal(response.cached, false);
    assert.equal(response.stale, undefined);
    assert.ok(response.data);
    assert.equal(response.config.headers?.[Header.IfModifiedSince], undefined);

    // Check meta.revalidation instead of headers
    const cache = await axios.storage.get(response.id);
    assert.ok(cache.data?.meta?.revalidation?.lastModified);

    const response2 = await axios.get('url', config);
    assert.ok(response2.cached);
    assert.equal(!!response.stale, false);
    assert.ok(response2.data);
    assert.ok(response2.config.headers?.[Header.IfModifiedSince]);

    // Check meta.revalidation still present
    const cache2 = await axios.storage.get(response2.id);
    assert.ok(cache2.data?.meta?.revalidation?.lastModified);
  });

  it('ModifiedSince using cache timestamp', async () => {
    const axios = mockAxios(
      {},
      {
        [Header.CacheControl]: 'max-age=0',
        // ETag is a header that makes a response able to become stale
        [Header.ETag]: 'W/123'
      }
    );

    const config: CacheRequestConfig = {
      id: 'same request',
      cache: { interpretHeader: true, modifiedSince: true }
    };

    // Pre-caches
    await axios.get('url', config);

    const response = await axios.get('url', config);
    const modifiedSince = response.config.headers?.[Header.IfModifiedSince] as string;

    assert.ok(modifiedSince);

    const milliseconds = Date.parse(modifiedSince);

    assert.equal(typeof milliseconds, 'number');
    assert.ok(milliseconds < Date.now());
  });

  it('Header overriding with 304', async () => {
    const axios = mockAxios();

    // First request, return x-my-header. TTL of 1 to make the cache stale
    const firstResponse = await axios.get('url', { cache: { ttl: -1 } });
    const firstMyHeader: unknown = firstResponse.headers?.[XMockRandom];

    assert.ok(firstMyHeader);
    assert.notEqual(Number(firstMyHeader), Number.NaN);

    // Second request with 304 Not Modified
    const secondResponse = await axios.get('url', {
      cache: { modifiedSince: true }
    });
    const secondMyHeader: unknown = secondResponse.headers?.[XMockRandom];

    assert.ok(secondMyHeader);
    assert.notEqual(Number(secondMyHeader), Number.NaN);
    assert.notEqual(secondMyHeader, firstMyHeader);
  });

  it('Headers updated by a 304 are kept in the stored cache', async () => {
    const axios = mockAxios(
      {},
      {
        'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT',
        'cache-control': 'max-age=1'
      }
    );
    const config: CacheRequestConfig = {
      cache: { interpretHeader: true, modifiedSince: true }
    };

    const firstResponse = await axios.get('url', config);
    const firstMyHeader: unknown = firstResponse.headers?.[XMockRandom];

    // Expire the entry so the next request revalidates and gets a 304
    // carrying a new value for the random header
    mockDateNow(1000);

    const secondResponse = await axios.get('url', config);
    const secondMyHeader: unknown = secondResponse.headers?.[XMockRandom];

    assert.notEqual(secondMyHeader, firstMyHeader);

    // This request is served from the refreshed cache without revalidating,
    // so it must carry the header value sent with the 304, not the original one
    const thirdResponse = await axios.get('url', config);

    assert.ok(thirdResponse.cached);
    assert.equal(thirdResponse.headers?.[XMockRandom], secondMyHeader);
  });

  it('No If-Modified-Since header when override is true', async () => {
    const axios = mockAxios(
      {},
      {
        'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT',
        'cache-control': 'max-age=1'
      }
    );

    const config: CacheRequestConfig = {
      id: 'same request',
      cache: { interpretHeader: true, modifiedSince: true }
    };

    // Initial request to populate cache
    const response1 = await axios.get('url', config);
    assert.equal(response1.cached, false);
    assert.equal(response1.status, 200);

    // Sleep to make cache stale
    await mockDateNow(1000);

    // Request with override should not send If-Modified-Since and should get 200, not 304
    const response2 = await axios.get('url', {
      ...config,
      cache: { ...config.cache, override: true }
    });
    assert.equal(response2.cached, false);
    assert.equal(response2.stale, undefined);
    assert.equal(response2.status, 200); // Should be 200, not 304
    assert.equal(response2.config.headers?.[Header.IfModifiedSince], undefined);
  });

  it('ModifiedSince Date overrides the stored one', async () => {
    const axios = mockAxios({ ttl: 0 });
    const first = new Date(Date.UTC(2014, 1, 1));
    const second = new Date(Date.UTC(2020, 0, 2));

    // First request stores the first date
    await axios.get('url', { id: 'same request', cache: { modifiedSince: first } });

    // A later request with another static date must send that value instead
    const response = await axios.get('url', {
      id: 'same request',
      cache: { modifiedSince: second }
    });
    assert.equal(response.config.headers?.[Header.IfModifiedSince], second.toUTCString());
  });
});
