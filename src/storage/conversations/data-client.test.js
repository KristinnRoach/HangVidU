import { afterEach, describe, expect, it, vi } from 'vite-plus/test';
import { createConversationsClient } from './data-client.js';
import {
  reportApiReachable,
  reportApiUnreachable,
} from '../../infra/api-auth-failure.js';

vi.mock('../../infra/api-auth-failure.js', () => ({
  reportApiAuthFailure: vi.fn(),
  reportApiOutage: vi.fn(),
  reportApiReachable: vi.fn(),
  reportApiUnreachable: vi.fn(),
}));

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('createConversationsClient GET retry', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('retries an idempotent GET once on a network TypeError while online', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(jsonResponse({ messages: [{ id: 'm1' }] }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('navigator', { onLine: true });

    const client = createConversationsClient({
      baseUrl: 'https://api.example.com',
      getToken: async () => 'tok',
    });

    await expect(client.loadMessages('c1')).resolves.toEqual([{ id: 'm1' }]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(reportApiUnreachable).not.toHaveBeenCalled();
    expect(reportApiReachable).toHaveBeenCalledOnce();
  });

  it('stops after one GET retry and propagates the second error', async () => {
    const firstError = new TypeError('First failure');
    const secondError = new TypeError('Second failure');
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(firstError)
      .mockRejectedValueOnce(secondError);
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('navigator', { onLine: true });

    const client = createConversationsClient({
      baseUrl: 'https://api.example.com',
      getToken: async () => 'tok',
    });

    await expect(client.loadMessages('c1')).rejects.toBe(secondError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(reportApiUnreachable).toHaveBeenCalledExactlyOnceWith(
      'data:GET /conversations/c1/messages',
      secondError,
    );
  });

  it('does not retry a GET when the browser reports offline', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('navigator', { onLine: false });

    const client = createConversationsClient({
      baseUrl: 'https://api.example.com',
      getToken: async () => 'tok',
    });

    await expect(client.loadMessages('c1')).rejects.toThrow('Failed to fetch');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not retry non-GET mutations on a network TypeError', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValue(new TypeError('Failed to fetch'));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('navigator', { onLine: true });

    const client = createConversationsClient({
      baseUrl: 'https://api.example.com',
      getToken: async () => 'tok',
    });

    await expect(
      client.sendMessage('c1', { messageId: 'm1', kind: 'text', body: 'hi' }),
    ).rejects.toThrow('Failed to fetch');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
