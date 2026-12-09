import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, test } from 'bun:test';
import type { StoredSession } from '../src/config/store.ts';

const fakeSession = (): StoredSession => ({
  accessToken: 'token-a',
  refreshToken: 'refresh-a',
  accountKey: 'acct',
  accountName: 'acme',
  tokenExpires: Math.floor(Date.now() / 1000) + 3600,
  user: { email: 'test@test.com', name: 'Test', roles: [] },
});

// The real loadSession and saveSession read and write ~/.config/geins/session.json.
const realSession = { ...(await import('../src/auth/session.ts')) };
const saveSession = mock(async () => {});
mock.module('../src/auth/session.ts', () => ({ ...realSession, loadSession: async () => fakeSession(), saveSession }));

let request: typeof import('../src/api/client.ts').request;

// The session mock outlives this file in bun's shared process, so a fetch the stub misses goes nowhere.
const originalApiUrl = process.env['GEINS_API_URL'];

beforeAll(async () => {
  process.env['GEINS_API_URL'] = 'http://127.0.0.1:9/v2';
  const client = await import('../src/api/client.ts');
  request = client.request;
  client.resetSessionCache();
  (await import('../src/output/sink.ts')).setOutputDir(null);
});

const jwt = `h.${btoa(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 }))}.s`;
const realFetch = globalThis.fetch;
let calls: { url: string; init: RequestInit }[] = [];

function stubFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  globalThis.fetch = (async (input: string, init: RequestInit) => {
    calls.push({ url: String(input), init });
    return handler(String(input), init);
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  calls = [];
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

afterAll(() => {
  if (originalApiUrl === undefined) delete process.env['GEINS_API_URL'];
  else process.env['GEINS_API_URL'] = originalApiUrl;
});

describe('request()', () => {
  test('omitAccountKey sends no x-account-key', async () => {
    stubFetch(() => Response.json({}));
    await request('/a');
    await request('/b', { omitAccountKey: true });
    expect((calls[0]!.init.headers as Record<string, string>)['Authorization']).toBe('Bearer token-a');
    expect((calls[0]!.init.headers as Record<string, string>)['x-account-key']).toBe('acct');
    expect((calls[1]!.init.headers as Record<string, string>)['x-account-key']).toBeUndefined();
  });

  test('rawBody is sent unchanged, also on the retry after a 401', async () => {
    if (((await import('../src/auth/session.ts')).saveSession as unknown) !== saveSession) throw new Error('session.ts is not mocked');
    const raw = '{ "b": 1.0, "a": 2 }';
    stubFetch((url) => {
      if (url.endsWith('/auth/refresh')) return Response.json({ accessToken: jwt, refreshToken: 'refresh-b' });
      return calls.filter((c) => !c.url.endsWith('/auth/refresh')).length === 1 ? new Response('', { status: 401 }) : Response.json({});
    });
    await request('/doc', { method: 'PUT', body: JSON.parse(raw), rawBody: raw });
    const sent = calls.filter((c) => !c.url.endsWith('/auth/refresh'));
    expect(sent).toHaveLength(2);
    expect(sent[0]!.init.body).toBe(raw);
    expect(sent[1]!.init.body).toBe(raw);
    expect(saveSession).toHaveBeenCalled();
  });

  test('timeoutMs aborts the request', async () => {
    stubFetch((_url, init) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    }));
    // AbortSignal.timeout's timer is unref'd; with only a stub on the loop, bun test stalls without a ref'd one.
    const keepAlive = setTimeout(() => {}, 1000);
    await expect(request('/slow', { timeoutMs: 20 })).rejects.toHaveProperty('name', 'TimeoutError');
    clearTimeout(keepAlive);
  });
});
