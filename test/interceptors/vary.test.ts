import assert from 'node:assert';
import { describe, it } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import Axios, { type AxiosAdapter, AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { Header } from '../../src/header/headers.ts';
import { buildKeyGenerator, buildMemoryStorage, setupCache } from '../../src/index.ts';
import { mockAxios } from '../mocks/axios.ts';

/** Responds with the authorization header it received */
function echoAdapter(
  vary: (config: InternalAxiosRequestConfig) => string,
  status: (user: unknown) => number = () => 200
): AxiosAdapter {
  return async (config) => {
    await setTimeout(5);

    const user = config.headers.get('authorization');
    const response = {
      data: user,
      status: status(user),
      statusText: '',
      headers: { [Header.Vary]: vary(config) },
      config
    };

    if (response.status >= 400) {
      throw new AxiosError('failed', undefined, config, undefined, response);
    }

    return response;
  };
}

describe('Vary Header Support', () => {
  it('caches when vary headers match (sequential)', async () => {
    const axios = mockAxios({}, { [Header.Vary]: 'Authorization' });

    const resp1 = await axios.get('url', { headers: { authorization: 'Bearer A' } });
    const resp2 = await axios.get('url', { headers: { authorization: 'Bearer A' } });

    assert.equal(resp1.cached, false);
    assert.ok(resp2.cached);
    assert.equal(resp1.data, resp2.data);
  });

  it('separates config.auth credentials when Vary is Authorization', async () => {
    let calls = 0;
    const axios = mockAxios({}, { [Header.Vary]: 'Authorization' }, undefined, () => ++calls);

    const alice = { auth: { username: 'alice', password: 'a' } };
    const bob = { auth: { username: 'bob', password: 'b' } };

    const first = await Promise.all([
      axios.get('url', alice),
      axios.get('url', bob),
      axios.get('url')
    ]);
    const second = [
      await axios.get('url', alice),
      await axios.get('url', bob),
      await axios.get('url')
    ];

    assert.equal(new Set(first.map((res) => res.data)).size, 3);
    assert.deepEqual(
      second.map((res) => res.data),
      first.map((res) => res.data)
    );
    assert.ok(second.every((res) => res.cached));
  });

  it('handles Vary: * by storing as stale', async () => {
    const axios = mockAxios({}, { [Header.Vary]: '*' });

    const resp1 = await axios.get('url');
    const cache1 = await axios.storage.get(resp1.id);

    assert.equal(cache1.state, 'stale');

    const resp2 = await axios.get('url');
    assert.equal(resp2.cached, false); // Always revalidates
  });

  it('does not deduplicate concurrent requests when Vary is *', async () => {
    let networkCallCount = 0;
    const axios = mockAxios({}, { [Header.Vary]: '*' }, undefined, () => ({
      call: ++networkCallCount
    }));

    const [respA, respB] = await Promise.all([
      axios.get('url', { headers: { authorization: 'Bearer A' } }),
      axios.get('url', { headers: { authorization: 'Bearer B' } })
    ]);

    assert.equal(networkCallCount, 2);
    assert.notEqual(respA.data.call, respB.data.call);
  });

  it('handles multiple vary headers', async () => {
    const axios = mockAxios({}, { [Header.Vary]: 'Authorization, Accept-Language' });

    const resp1 = await axios.get('url', {
      headers: { authorization: 'Bearer A', 'accept-language': 'en' }
    });

    const resp2 = await axios.get('url', {
      headers: { authorization: 'Bearer A', 'Accept-Language': 'en' }
    });

    const resp3 = await axios.get('url', {
      headers: { authorization: 'Bearer A', 'ACCEPT-LANGUAGE': 'fr' }
    });

    assert.equal(resp1.cached, false);
    assert.ok(resp2.cached); // Same vary = cache hit
    assert.equal(resp3.cached, false); // Different language = miss
  });

  it('9 concurrent: 3 variations x 3 requests = 3 network calls', async () => {
    let networkCallCount = 0;
    const callTimings: number[] = [];

    const storage = buildMemoryStorage();
    const axios = mockAxios({ storage }, { [Header.Vary]: 'Authorization' }, undefined, () => {
      networkCallCount++;
      callTimings.push(Date.now());
      return { user: Math.random(), call: networkCallCount, timestamp: Date.now() };
    });

    // 9 concurrent requests: 3 variations, 3 requests each (in different casing)
    const requests = [
      // 3 with Bearer A
      axios.get('url', { headers: { authorization: 'Bearer A' } }),
      axios.get('url', { headers: { auTHORIZAtion: 'Bearer A' } }),
      axios.get('url', { headers: { authorization: 'Bearer A' } }),

      // 3 with Bearer B
      axios.get('url', { headers: { Authorization: 'Bearer B' } }),
      axios.get('url', { headers: { AUTHORIZATION: 'Bearer B' } }),
      axios.get('url', { headers: { auTHOrization: 'Bearer B' } }),

      // 3 with Bearer C
      axios.get('url', { headers: { authOrization: 'Bearer C' } }),
      axios.get('url', { headers: { authorIZAtion: 'Bearer C' } }),
      axios.get('url', { headers: { authorizATion: 'Bearer C' } })
    ];

    const responses = await Promise.all(requests);

    // Only 3 network calls (one per variation)
    assert.equal(networkCallCount, 3, 'Should make exactly 3 network calls');

    // Each group shares data (proper deduplication)
    assert.equal(responses[0]!.data.call, responses[1]!.data.call, 'Bearer A deduplication');
    assert.equal(responses[1]!.data.call, responses[2]!.data.call, 'Bearer A deduplication');

    assert.equal(responses[3]!.data.call, responses[4]!.data.call, 'Bearer B deduplication');
    assert.equal(responses[4]!.data.call, responses[5]!.data.call, 'Bearer B deduplication');

    assert.equal(responses[6]!.data.call, responses[7]!.data.call, 'Bearer C deduplication');
    assert.equal(responses[7]!.data.call, responses[8]!.data.call, 'Bearer C deduplication');

    // Different variations have different data
    assert.notEqual(responses[0]!.data.call, responses[3]!.data.call, 'A != B');
    assert.notEqual(responses[3]!.data.call, responses[6]!.data.call, 'B != C');

    // Should have exactly 3 cache entries (one per variation)
    assert.equal(storage.data?.size, 3, 'Should have 3 separate cache entries');

    // Verify each response ID is cached
    for (const resp of responses) {
      const cache = await storage.get(resp.id);
      assert.equal(cache.state, 'cached', `Response ${resp.id} should be cached`);
    }
  });

  it('pre-configured vary prevents first-request wait', async () => {
    let networkCallCount = 0;

    const axios = mockAxios(
      { vary: ['authorization'] },
      { [Header.Vary]: 'Authorization' },
      undefined,
      () => {
        networkCallCount++;
        return { call: networkCallCount };
      }
    );

    // With pre-configured vary, all requests include vary in initial key
    // So they don't wait on wrong deferred
    const [respA1, respA2, respB1, respB2] = await Promise.all([
      axios.get('url', { headers: { authorization: 'Bearer A' } }),
      axios.get('url', { headers: { authorization: 'Bearer A' } }),
      axios.get('url', { headers: { authorization: 'Bearer B' } }),
      axios.get('url', { headers: { authorization: 'Bearer B' } })
    ]);

    // Only 2 network calls (one per variation, no waiting on wrong deferred)
    assert.equal(networkCallCount, 2);

    // Same auth deduplicated
    assert.equal(respA1.data.call, respA2.data.call);
    assert.equal(respB1.data.call, respB2.data.call);

    // Different auth have different data
    assert.notEqual(respA1.data.call, respB1.data.call);
  });

  describe('makes a new request on a Vary mismatch', () => {
    const manyNames = [...Array.from({ length: 16 }, (_, i) => `x-${i}`), 'authorization'].join();

    for (const vary of ['Authorization', '*', manyNames]) {
      it(`when another interceptor sets the header after the lookup (${vary})`, async () => {
        const instance = Axios.create({ adapter: echoAdapter(() => vary) });
        instance.interceptors.request.use((config) => {
          config.headers.set('authorization', config.params.user);
          return config;
        });
        const axios = setupCache(instance, {
          // Ignores params, so only the header tells the requests apart
          generateKey: buildKeyGenerator(({ url }, meta) => ({ url, ...meta }))
        });
        const get = async (user: string) => (await axios.get('url', { params: { user } })).data;
        const users = ['a', 'b', 'c', 'd'];

        assert.deepEqual(await Promise.all(users.map(get)), users);
        for (const user of users) {
          assert.equal(await get(user), user);
        }
      });
    }

    it('when variants of the same url have different Vary lists', async () => {
      const axios = setupCache(
        Axios.create({
          adapter: echoAdapter((config) =>
            config.headers.get('accept-language') === 'en'
              ? 'Accept-Language'
              : 'Accept-Language, Authorization'
          )
        })
      );
      const get = async (authorization: string, language: string) =>
        (await axios.get('url', { headers: { authorization, 'accept-language': language } })).data;

      await get('seed', 'en');
      assert.equal(await get('a', 'fr'), 'a');
      assert.equal(await get('b', 'fr'), 'b');
    });

    it('when a concurrent request fails', async () => {
      const axios = setupCache(
        Axios.create({
          adapter: echoAdapter(
            () => 'Authorization',
            (user) => (user === 'a' ? 403 : 200)
          )
        })
      );
      const get = (authorization: string) => axios.get('url', { headers: { authorization } });
      const [a, b] = await Promise.allSettled([get('a'), get('b')]);

      assert.equal(a.status, 'rejected');
      assert.ok(b.status === 'fulfilled');
      assert.equal(b.value.data, 'b');
    });

    it('when a concurrent request fails with another language', async () => {
      const axios = setupCache(
        Axios.create({
          adapter: async (config) => {
            await setTimeout(5);
            const data = config.headers.get('accept-language');
            const headers = { [Header.Vary]: 'Accept-Language' };
            const response = { data, status: 500, statusText: '', headers, config };
            throw new AxiosError('failed', undefined, config, undefined, response);
          }
        })
      );
      const get = (language: string) =>
        axios
          .get('url', { headers: { 'accept-language': language } })
          .catch((error: AxiosError) => error.response?.data);

      assert.deepEqual(await Promise.all([get('en'), get('fr')]), ['en', 'fr']);
    });

    it('without using hydrate or staleIfError for Vary: *', async () => {
      const axios = setupCache(
        Axios.create({
          adapter: echoAdapter(
            () => '*',
            (user) => (user === 'a' ? 200 : 500)
          )
        })
      );
      const hydrated: unknown[] = [];
      const get = (authorization: string) =>
        axios.get('url', {
          headers: { authorization },
          cache: { hydrate: (cache) => void hydrated.push(cache.data?.data) }
        });

      assert.equal((await get('a')).data, 'a');
      await assert.rejects(get('b'), (error: AxiosError) => error.response?.data === 'b');
      assert.deepEqual(hydrated, []);
    });
  });

  describe('Authorization not listed in Vary', () => {
    for (const { cacheControl, vary, location = 'server', option = true, shared } of [
      { shared: false },
      { cacheControl: 'max-age=60', shared: false },
      { cacheControl: 'max-age=60', vary: 'Accept-Language', shared: false },
      { cacheControl: 'max-age=60, public', shared: true },
      { cacheControl: 's-maxage=60', shared: true },
      { cacheControl: 'max-age=60, must-revalidate', shared: true },
      { cacheControl: 'max-age=60', location: 'client', shared: true },
      { cacheControl: 'max-age=60', option: false, shared: true }
    ] as {
      cacheControl?: string;
      vary?: string;
      location?: 'client' | 'server';
      option?: boolean;
      shared: boolean;
    }[]) {
      it(`${shared ? 'shares' : 'separates'} credentials: ${JSON.stringify({ cacheControl, vary, location, option })}`, async () => {
        const axios = setupCache(
          Axios.create({
            adapter: async (config) => {
              await setTimeout(5);
              return {
                data: config.headers.get('authorization'),
                status: 200,
                statusText: '',
                headers: {
                  ...(cacheControl && { [Header.CacheControl]: cacheControl }),
                  ...(vary && { [Header.Vary]: vary })
                },
                config
              };
            }
          }),
          { vary: option }
        );
        axios.location = location;

        const get = (authorization: string) => axios.get('url', { headers: { authorization } });
        const expected = shared ? ['a', 'a', 'a'] : ['a', 'b', 'c'];

        const concurrent = await Promise.all([get('a'), get('b'), get('c')]);
        assert.deepEqual(
          concurrent.map((res) => res.data),
          expected
        );

        // The same credentials are still cached
        const sequential = [await get('a'), await get('b'), await get('c')];
        assert.deepEqual(
          sequential.map((res) => [res.cached, res.data]),
          expected.map((data) => [true, data])
        );
      });
    }

    it('does not share errors, which expose the credentials', async () => {
      const axios = setupCache(
        Axios.create({
          adapter: async (config) => {
            await setTimeout(5);
            throw new AxiosError('network error', 'ECONNRESET', config);
          }
        })
      );
      axios.location = 'server';

      for (const vary of [true, false]) {
        const get = (authorization: string) =>
          axios
            .get('url', { headers: { authorization }, cache: { vary } })
            .catch((error: AxiosError) => error.config?.headers.get('authorization'));

        assert.deepEqual(await Promise.all([get('a'), get('b')]), ['a', 'b']);
      }
    });

    it('protects responses stored by requests with a custom list', async () => {
      const axios = setupCache(
        Axios.create({
          adapter: async (config) => ({
            data: config.headers.get('authorization'),
            status: 200,
            statusText: '',
            headers: { [Header.Vary]: 'Accept-Language' },
            config
          })
        })
      );
      axios.location = 'server';
      const get = (authorization: string, vary: string[] | true) =>
        axios.get('url', { id: 'same', headers: { authorization }, cache: { vary } });

      await get('a', ['accept-language', 'authorization']);
      assert.equal((await get('b', true)).data, 'b');
    });

    it('does not reuse a Vary: * body validated with other credentials', async () => {
      const axios = setupCache(
        Axios.create({
          adapter: async (config) => ({
            data: config.headers.get('authorization'),
            status: config.headers.has(Header.IfModifiedSince) ? 304 : 200,
            statusText: '',
            headers: { [Header.Vary]: '*' },
            config
          })
        }),
        { etag: false, modifiedSince: true }
      );
      axios.location = 'server';

      const get = (authorization: string) => axios.get('url', { headers: { authorization } });

      assert.equal((await get('a')).data, 'a');
      assert.equal((await get('b')).data, 'b');
    });

    it('shares the response after a 304 makes it public', async () => {
      const headers = { [Header.CacheControl]: 'max-age=0', [Header.ETag]: '"1"' };
      const axios = mockAxios({}, headers);
      axios.location = 'server';
      const get = (authorization: string) => axios.get('url', { headers: { authorization } });

      await get('a');
      assert.equal((await get('b')).cached, false);

      headers[Header.CacheControl] = 'public, max-age=60';
      const { id } = await get('a');
      const response = await get('b');

      assert.equal(response.id, id);
      assert.ok(response.cached);
    });

    /** Answers with the credentials and validates any conditional request */
    const validatingAdapter: AxiosAdapter = async (config) => ({
      data: config.headers.get('authorization'),
      status: config.headers.has(Header.IfNoneMatch) ? 304 : 200,
      statusText: '',
      headers: { [Header.CacheControl]: 'max-age=0', [Header.ETag]: '"1"' },
      config
    });

    /** Same as validatingAdapter, but with an explicit Vary */
    const varyingAdapter: AxiosAdapter = async (config) => {
      const response = await validatingAdapter(config);
      return { ...response, headers: { ...response.headers, [Header.Vary]: 'Authorization' } };
    };

    for (const adapter of [validatingAdapter, varyingAdapter]) {
      it(`does not revalidate with credentials changed by a later interceptor (${adapter === varyingAdapter ? 'with' : 'without'} Vary)`, async () => {
        const instance = Axios.create({ adapter });
        let user = 'a';
        instance.interceptors.request.use((config) => {
          config.headers.set('authorization', user);
          return config;
        });
        const axios = setupCache(instance);
        axios.location = 'server';
        const get = () => axios.get('url', { headers: { authorization: 'a' } });

        await get();
        assert.ok((await get()).cached);

        user = 'b';
        assert.equal((await get()).data, 'b');
      });

      it(`never returns the stored body for a 304 sent to other credentials (${adapter === varyingAdapter ? 'with' : 'without'} Vary)`, async () => {
        const instance = Axios.create({ adapter });
        let user = 'a';
        instance.interceptors.request.use((config) => {
          config.headers.set('authorization', user);
          // Keeps the conditional headers
          config.transformRequest = [];
          return config;
        });
        const axios = setupCache(instance);
        axios.location = 'server';
        const get = () => axios.get('url', { headers: { authorization: 'a' } });

        const { id } = await get();
        user = 'b';
        const response = await get();

        assert.equal(response.status, 304);
        assert.equal(response.cached, false);
        assert.equal((await axios.storage.get(id)).state, 'empty');
      });
    }

    it('keeps custom ids separate for each credential', async () => {
      const axios = setupCache(
        Axios.create({
          adapter: async (config) => {
            await setTimeout(5);
            const data = `${config.headers.get('x-tenant')}-${config.headers.get('authorization')}`;
            return { data, status: 200, statusText: '', headers: {}, config };
          }
        })
      );
      axios.location = 'server';
      const get = async (tenant: string, authorization: string) => {
        const headers = { 'x-tenant': tenant, authorization };
        return (await axios.get('url', { id: tenant, headers })).data;
      };

      const expected = ['x-a', 'x-b', 'y-a', 'y-b'];
      const getAll = () =>
        Promise.all([get('x', 'a'), get('x', 'b'), get('y', 'a'), get('y', 'b')]);

      assert.deepEqual(await getAll(), expected);
      assert.deepEqual(await getAll(), expected);
    });

    it('does not reuse responses when a later interceptor sets auth', async () => {
      const instance = Axios.create({
        adapter: async (config) => ({
          data: config.auth?.username,
          status: 200,
          statusText: '',
          headers: {},
          config
        })
      });
      instance.interceptors.request.use((config) => {
        config.auth = { username: config.headers.get('x-user') as string, password: '' };
        return config;
      });
      const axios = setupCache(instance);
      axios.location = 'server';
      const get = (user: string) => axios.get('url', { headers: { 'x-user': user } });

      assert.equal((await get('a')).data, 'a');
      assert.equal((await get('b')).data, 'b');
    });

    it('protects responses stored by requests that disabled the check', async () => {
      const axios = setupCache(Axios.create({ adapter: validatingAdapter }));
      axios.location = 'server';
      const get = (authorization: string | null, vary: boolean) =>
        axios.get('url', { headers: { authorization }, cache: { vary } });

      await get('a', false);
      // Validated without credentials, but the body still belongs to a
      assert.equal((await get(null, false)).data, 'a');
      assert.equal((await get('b', true)).data, 'b');
      assert.equal((await get('a', true)).data, 'a');
    });

    it('never stores or logs the credentials', async () => {
      const logs: unknown[] = [];
      const storage = buildMemoryStorage();
      const axios = mockAxios({ storage, debug: (log) => logs.push(log) });
      axios.location = 'server';

      await axios.get('url', { headers: { authorization: 'secret-a' } });
      await axios.get('url', { headers: { authorization: 'secret-b' } });

      assert.equal(storage.data.size, 2);
      assert.doesNotMatch(JSON.stringify([...storage.data]), /secret/);
      assert.doesNotMatch(JSON.stringify(logs), /secret/);
    });

    it('does not cache when the credentials cannot be hashed', async (t) => {
      const headers = { [Header.CacheControl]: 'public, max-age=0', [Header.ETag]: '"1"' };
      const axios = mockAxios({}, headers);
      axios.location = 'server';
      const get = () => axios.get('url', { headers: { authorization: 'a' } });

      // Shared at first, but the 304 below removes public
      const { id } = await get();
      headers[Header.CacheControl] = 'max-age=60';

      const crypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
      Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
      t.after(() => Object.defineProperty(globalThis, 'crypto', crypto));

      assert.equal((await get()).data, true);
      assert.equal((await axios.storage.get(id)).state, 'empty');

      assert.equal((await get()).cached, false);
      assert.equal((await get()).cached, false);

      // Not affected without credentials or when the check is disabled
      const anonymous = { url: 'anonymous', headers: { authorization: null } };
      await axios(anonymous);
      assert.ok((await axios(anonymous)).cached);

      const disabled = {
        url: 'disabled',
        headers: { authorization: 'a' },
        cache: { vary: false }
      };
      await axios(disabled);
      assert.ok((await axios(disabled)).cached);
      assert.equal((await axios({ ...disabled, cache: {} })).cached, false);
    });
  });

  it('still caches when the adapter fills in a header listed in Vary', async () => {
    const echo = echoAdapter(() => 'Accept-Encoding');
    let calls = 0;
    const axios = setupCache(
      Axios.create({
        // Same as the axios http adapter, which changes config.headers in place
        adapter: (config) => {
          calls++;
          config.headers.set('accept-encoding', 'gzip', false);
          return echo(config);
        }
      })
    );

    await axios.get('url');
    await axios.get('url');
    assert.ok((await axios.get('url')).cached);

    const before = calls;
    const concurrent = await Promise.all([axios.get('url'), axios.get('url')]);
    assert.ok(concurrent.every((res) => res.cached));
    assert.equal(calls, before);
  });

  it('disables vary checking when vary: false', async () => {
    const axios = mockAxios({ vary: false }, { [Header.Vary]: 'Authorization' }, undefined, () => ({
      user: Math.random()
    }));

    const respA = await axios.get('url', { headers: { authorization: 'Bearer A' } });
    const respB = await axios.get('url', { headers: { authorization: 'Bearer B' } });

    // Vary disabled - User B gets User A's cached data (cache poisoning accepted)
    assert.equal(respA.cached, false);
    assert.ok(respB.cached);
    assert.equal(respA.data.user, respB.data.user); // Same data!
  });

  it('stores meta.vary with request header values', async () => {
    const axios = mockAxios({}, { [Header.Vary]: 'Authorization' });

    const resp = await axios.get('url', { headers: { authorization: 'Bearer X' } });
    const cache = await axios.storage.get(resp.id);

    assert.equal(cache.state, 'cached');
    assert.ok(cache.data?.meta?.vary);
    assert.equal(cache.data.meta.vary.authorization, 'Bearer X');
  });
});
