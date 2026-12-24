import assert from 'node:assert';
import { afterEach, describe, it } from 'node:test';
import { buildWebStorage } from '../../src/storage/web-api.ts';
import { localStorage, sessionStorage } from '../dom.ts';
import { mockAxios } from '../mocks/axios.ts';
import { testStorageQuota } from './quota.ts';
import { testStorage } from './storages.ts';

describe('Web Storages', () => {
  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });

  testStorage('LocalStorage', buildWebStorage(localStorage));
  testStorage('SessionStorage', buildWebStorage(sessionStorage));

  testStorageQuota('LocalStorage', localStorage);
  testStorageQuota('SessionStorage', sessionStorage);

  it('Should use a key prefix by default', async () => {
    const storage = sessionStorage; // implementation details do not matter

    storage.setItem('test-key', '1');

    const axios = mockAxios({
      storage: buildWebStorage(storage)
    });

    await axios.get('url', {
      id: 'test-key'
    });

    assert.equal(storage.getItem('test-key'), '1');
    assert.notEqual(await axios.storage.get('test-key'), '1');
  });

  it('treats corrupted entries as a cache miss and removes them', async () => {
    const webStorage = buildWebStorage(localStorage);

    // Not JSON at all, e.g. written by other code sharing the prefix or
    // truncated by an interrupted write.
    localStorage.setItem('axios-cache-corrupted', 'not-json{');
    assert.equal((await webStorage.get('corrupted')).state, 'empty');
    assert.equal(localStorage.getItem('axios-cache-corrupted'), null);

    // Valid JSON, but not a storage value.
    localStorage.setItem('axios-cache-foreign', JSON.stringify({ theme: 'dark' }));
    assert.equal((await webStorage.get('foreign')).state, 'empty');
    assert.equal(localStorage.getItem('axios-cache-foreign'), null);

    // A cached state without the response data downstream code dereferences.
    localStorage.setItem('axios-cache-truncated', JSON.stringify({ state: 'cached' }));
    assert.equal((await webStorage.get('truncated')).state, 'empty');
    assert.equal(localStorage.getItem('axios-cache-truncated'), null);
  });

  it('does not throw on corrupted entries while freeing quota space', async () => {
    const webStorage = buildWebStorage(localStorage);

    localStorage.setItem('axios-cache-corrupted', 'x'.repeat(600_000));
    // Fill most of the quota so the next write has to evict entries.
    localStorage.setItem('filler', '0'.repeat(4_000_000));

    await webStorage.set('key', {
      state: 'cached',
      createdAt: Date.now(),
      ttl: 60_000,
      data: {
        status: 200,
        statusText: '200 OK',
        headers: {},
        data: '0'.repeat(900_000)
      }
    });

    assert.equal(localStorage.getItem('axios-cache-corrupted'), null);
    assert.equal((await webStorage.get('key')).state, 'cached');
  });
});
