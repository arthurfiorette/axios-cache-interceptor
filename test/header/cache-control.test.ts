import assert from 'node:assert';
import { describe, it } from 'node:test';
import { Header } from '../../src/header/headers.ts';
import { defaultHeaderInterpreter } from '../../src/header/interpreter.ts';

describe('Cache-Control HTTP Header', () => {
  it('Cache preventing headers', () => {
    const noStore = defaultHeaderInterpreter(
      {
        [Header.CacheControl]: 'no-store'
      },
      'client'
    );

    assert.equal(noStore, 'dont cache');

    const noCache = defaultHeaderInterpreter(
      {
        [Header.CacheControl]: 'no-cache'
      },
      'client'
    );

    assert.equal(noCache, 'dont cache');

    const mustRevalidate = defaultHeaderInterpreter(
      {
        [Header.CacheControl]: 'must-revalidate'
      },
      'client'
    );

    assert.equal(mustRevalidate, 'not enough headers');
  });

  it('MaxAge header for 10 seconds', () => {
    const result = defaultHeaderInterpreter(
      {
        [Header.CacheControl]: 'max-age=10'
      },
      'client'
    );

    // 10 Seconds in milliseconds
    assert.deepEqual(result, { cache: 10 * 1000, stale: undefined });
  });

  it('MaxAge of 0', () => {
    const result = defaultHeaderInterpreter(
      {
        [Header.CacheControl]: 'max-age=0'
      },
      'client'
    );

    assert.deepEqual(result, { cache: 0, stale: undefined });
  });

  it('Stale values with Age', () => {
    const result = defaultHeaderInterpreter(
      {
        [Header.CacheControl]: 'max-age=10, stale-while-revalidate=5',
        [Header.Age]: '5'
      },
      'client'
    );

    assert.deepEqual(result, { cache: 5 * 1000, stale: 5 * 1000 });
  });

  it('s-maxage overrides max-age on the server and is ignored on the client', () => {
    const headers = {
      [Header.CacheControl]: 'max-age=3600, s-maxage=10'
    };

    assert.deepEqual(defaultHeaderInterpreter(headers, 'server'), {
      cache: 10 * 1000,
      stale: undefined
    });
    assert.deepEqual(defaultHeaderInterpreter(headers, 'client'), {
      cache: 3600 * 1000,
      stale: undefined
    });
  });

  it('s-maxage overrides immutable on the server only', () => {
    const headers = {
      [Header.CacheControl]: 'immutable, s-maxage=10'
    };

    assert.deepEqual(defaultHeaderInterpreter(headers, 'server'), {
      cache: 10 * 1000,
      stale: undefined
    });
    assert.deepEqual(defaultHeaderInterpreter(headers, 'client'), {
      cache: 1000 * 60 * 60 * 24 * 365
    });
  });

  it('max-age bounds immutable freshness', () => {
    const headers = {
      [Header.CacheControl]: 'max-age=60, immutable'
    };

    assert.deepEqual(defaultHeaderInterpreter(headers, 'client'), {
      cache: 60 * 1000,
      stale: undefined
    });
    assert.deepEqual(defaultHeaderInterpreter(headers, 'server'), {
      cache: 60 * 1000,
      stale: undefined
    });

    // Age and stale-while-revalidate apply as they do without immutable
    assert.deepEqual(
      defaultHeaderInterpreter(
        {
          [Header.CacheControl]: 'max-age=60, immutable, stale-while-revalidate=5',
          [Header.Age]: '10'
        },
        'client'
      ),
      { cache: 50 * 1000, stale: 5 * 1000 }
    );
  });

  it('s-maxage alone sets the server freshness lifetime', () => {
    assert.deepEqual(defaultHeaderInterpreter({ [Header.CacheControl]: 's-maxage=0' }, 'server'), {
      cache: 0,
      stale: undefined
    });
    assert.equal(
      defaultHeaderInterpreter({ [Header.CacheControl]: 's-maxage=0' }, 'client'),
      'not enough headers'
    );
  });

  it('proxy-revalidate grants no stale window on the server, but is ignored on the client', () => {
    const headers = {
      [Header.CacheControl]: 'max-age=60, proxy-revalidate, stale-while-revalidate=30'
    };

    assert.deepEqual(defaultHeaderInterpreter(headers, 'server'), {
      cache: 60 * 1000,
      stale: undefined
    });
    assert.deepEqual(defaultHeaderInterpreter(headers, 'client'), {
      cache: 60 * 1000,
      stale: 30 * 1000
    });
  });

  it('s-maxage implies proxy-revalidate, so it grants no stale window on the server', () => {
    const headers = {
      [Header.CacheControl]: 's-maxage=60, stale-while-revalidate=30'
    };

    assert.deepEqual(defaultHeaderInterpreter(headers, 'server'), {
      cache: 60 * 1000,
      stale: undefined
    });
  });
});
