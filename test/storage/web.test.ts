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

  it('Should treat corrupted entries as a cache miss and remove them', async () => {
    const storage = buildWebStorage(localStorage);

    for (const corrupted of [
      'not-json{',
      '1',
      '{"state":"bogus"}',
      '{"state":"cached"}',
      '{"state":"stale","data":{}}'
    ]) {
      localStorage.setItem('axios-cache-key', corrupted);

      assert.equal((await storage.get('key')).state, 'empty');
      assert.equal(localStorage.getItem('axios-cache-key'), null);
    }
  });
});
