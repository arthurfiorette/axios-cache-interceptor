import assert from 'node:assert';
import { describe, it } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import Axios, { AxiosError, type AxiosResponse } from 'axios';
import { setupCache } from '../../src/cache/create.ts';
import { Header } from '../../src/header/headers.ts';
import { buildStorage } from '../../src/storage/build.ts';
import type { StorageValue } from '../../src/storage/types.ts';
import type { InstanceLocation } from '../../src/util/types.ts';
import { mockDateNow } from '../utils.ts';

type Reply = [status: number, headers?: Record<string, string>, data?: unknown];

/** Answers each network request with the next reply */
function replyWith(location: InstanceLocation, ...replies: Reply[]) {
  const axios = setupCache(Axios.create());
  axios.location = location;

  axios.defaults.adapter = async (config) => {
    const [status, headers = {}, data] = replies.shift()!;
    const response: AxiosResponse = { status, statusText: '', headers, data, config };

    if (!config.validateStatus!(status)) {
      throw new AxiosError('request failed', 'ERR_BAD_RESPONSE', config, {}, response);
    }

    return response;
  };

  return axios;
}

describe('Revalidation of expired entries', () => {
  for (const { cacheControl, location, override, read, usesStale } of [
    { cacheControl: 'max-age=1, proxy-revalidate', location: 'server', usesStale: false },
    { cacheControl: 'max-age=1, proxy-revalidate', location: 'client', usesStale: true },
    { cacheControl: 's-maxage=1', location: 'server', usesStale: false },
    { cacheControl: 'max-age=1', location: 'server', usesStale: true },
    { cacheControl: 'max-age=1, Must-Revalidate', location: 'client', usesStale: false },
    {
      cacheControl: 'max-age=1, must-revalidate',
      location: 'client',
      override: true,
      usesStale: false
    },
    // Reading the storage already changes the entry to stale
    { cacheControl: 'max-age=1, must-revalidate', location: 'client', read: true, usesStale: false }
  ] as const) {
    const title = `${cacheControl} on ${location}${override ? ' with override' : ''}${read ? ' after a storage read' : ''}`;

    it(`${usesStale ? 'uses' : 'never uses'} stale data: ${title}`, async () => {
      const axios = replyWith(
        location,
        [200, { [Header.CacheControl]: cacheControl, [Header.ETag]: '"1"' }, 'old'],
        [500]
      );

      const { id } = await axios.get('url', { cache: { ttl: 1000 } });
      mockDateNow(1000 * 60 * 10);

      if (read) {
        await axios.storage.get(id);
      }

      let hydrated = false;
      const request = axios.get('url', {
        cache: {
          override,
          hydrate: () => {
            hydrated = true;
          }
        }
      });

      if (usesStale) {
        assert.equal((await request).data, 'old');
      } else {
        await assert.rejects(request, { message: 'request failed' });
      }

      assert.equal(hydrated, usesStale);
    });
  }

  it('never hydrates an entry that is being revalidated', async () => {
    const axios = replyWith(
      'server',
      [200, { [Header.CacheControl]: 'max-age=1, must-revalidate', [Header.ETag]: '"1"' }, 'old'],
      [200, {}, 'new'],
      [200, {}, 'new']
    );
    const hydrated: unknown[] = [];
    const cache = { hydrate: (entry: StorageValue) => void hydrated.push(entry.data?.data) };

    const { id } = await axios.get('url');
    mockDateNow(1000);

    await Promise.all([
      axios.get('url', { cache }),
      axios.get('url', { cache: { ...cache, override: true } })
    ]);
    assert.deepEqual(hydrated, []);

    // A persistent storage may keep the loading state of a process that stopped
    await axios.storage.set(id, {
      state: 'loading',
      previous: 'must-revalidate',
      createdAt: Date.now(),
      data: { data: 'old', headers: {}, status: 200, statusText: '' }
    });
    axios.defaults.adapter = async (config) => ({
      data: 'new',
      status: 200,
      statusText: '',
      headers: {},
      config
    });

    assert.equal((await axios.get('url', { cache })).data, 'new');
    assert.deepEqual(hydrated, []);
  });

  for (const cacheControl of ['s-maxage=0', 'max-age=0, must-revalidate']) {
    it(`concurrent requests share one revalidation with a slow storage: ${cacheControl}`, async () => {
      const values = new Map<string, StorageValue>();
      let calls = 0;

      const axios = setupCache(
        Axios.create({
          adapter: async (config) => {
            calls++;
            await setTimeout(30);
            return {
              data: calls,
              status: 200,
              statusText: '',
              headers: { [Header.CacheControl]: cacheControl, [Header.ETag]: '"1"' },
              config
            };
          }
        }),
        {
          storage: buildStorage({
            find: async (key) => {
              await setTimeout(1);
              return values.get(key);
            },
            // Slower than reads, so others still find the expired entry
            set: async (key, value) => {
              await setTimeout(10);
              values.set(key, value);
            },
            remove: (key) => void values.delete(key)
          })
        }
      );
      axios.location = 'server';

      await axios.get('url');
      // Leaves the entry already marked as stale
      await axios.storage.get((await axios.get('url')).id);
      calls = 0;

      const requests = [axios.get('url')];
      for (let i = 0; i < 4; i++) {
        await setTimeout(4);
        requests.push(axios.get('url'));
      }

      const responses = await Promise.all(requests);
      assert.deepEqual(
        responses.map((response) => response.data),
        [1, 1, 1, 1, 1]
      );
      assert.equal(calls, 1);
      assert.equal(axios.waiting.size, 0);
    });
  }

  it('override still falls back to an entry that has not expired', async () => {
    const axios = replyWith(
      'server',
      [200, { [Header.CacheControl]: 's-maxage=60' }, 'old'],
      [500]
    );

    await axios.get('url');
    const response = await axios.get('url', { cache: { override: true } });

    assert.equal(response.data, 'old');
  });

  it('a 304 that forbids caching returns the stored body and drops the entry', async () => {
    const axios = replyWith(
      'server',
      [200, { [Header.CacheControl]: 'max-age=1', [Header.ETag]: '"1"' }, 'old'],
      [304, { [Header.CacheControl]: 'private' }],
      [200, {}, 'new']
    );

    await axios.get('url');
    mockDateNow(1000);

    // The second one waits for the first and must not receive the dropped entry
    const [revalidated, waiting] = await Promise.all([axios.get('url'), axios.get('url')]);

    assert.equal(revalidated.status, 200);
    assert.equal(revalidated.data, 'old');
    assert.equal(waiting.data, 'new');
  });

  it('wakes waiting requests when a slow storage removes the entry', async () => {
    const values = new Map<string, StorageValue>();
    let calls = 0;

    const axios = setupCache(
      Axios.create({
        adapter: async (config) => {
          const call = ++calls;
          await setTimeout(10);
          return {
            data: call,
            status: 200,
            statusText: '',
            headers: { [Header.CacheControl]: call === 1 ? 'max-age=0' : 'no-store', etag: '"1"' },
            config
          };
        }
      }),
      {
        storage: buildStorage({
          find: (key) => values.get(key),
          set: (key, value) => void values.set(key, value),
          // The entry is gone before the promise resolves
          remove: async (key) => {
            values.delete(key);
            await setTimeout(20);
          }
        })
      }
    );

    await axios.get('url');
    const requests = [axios.get('url'), axios.get('url')];
    await setTimeout(20);
    requests.push(axios.get('url'));

    const result = await Promise.race([Promise.all(requests), setTimeout(1000, 'pending')]);
    assert.notEqual(result, 'pending');
  });

  it('a 304 keeps the stored Cache-Control lifetime and Content-Length', async () => {
    const axios = replyWith(
      'server',
      [
        200,
        {
          [Header.CacheControl]: 'max-age=60',
          [Header.ETag]: '"1"',
          [Header.Age]: '59',
          'content-length': '3'
        },
        'old'
      ],
      [304, { 'content-length': '0' }]
    );

    await axios.get('url');
    mockDateNow(1000);

    const { id } = await axios.get('url');
    const cache = await axios.storage.get(id);

    assert.equal(cache.state, 'cached');
    // The stored Age belongs to the first response
    assert.equal(cache.ttl, 60 * 1000);
    assert.equal(cache.data?.headers['content-length'], '3');
  });
});
