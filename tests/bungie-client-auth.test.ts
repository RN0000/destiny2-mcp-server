/**
 * BungieApiClient OAuth behaviour: bearer header, missing provider, error hints, redaction
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { BungieApiClient } from '../src/api/bungie-client.js';
import { DestinyComponentType } from '../src/types/index.js';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const API_KEY = 'test1234567890abcdef1234567890ab';
const ACCESS_TOKEN = 'CMy+access/token=value.1234567890';

const ok = (Response: unknown) => ({
  ok: true,
  json: async () => ({ Response, ErrorCode: 1, ErrorStatus: 'Success', Message: 'Ok' }),
});

describe('BungieApiClient with OAuth', () => {
  const tokenProvider = { getAccessToken: vi.fn(async () => ACCESS_TOKEN) };
  let client: BungieApiClient;

  beforeEach(() => {
    vi.clearAllMocks();
    client = new BungieApiClient(API_KEY, { tokenProvider, maxRetries: 0, rateLimitMs: 50 });
  });

  it('sends both X-API-Key and Authorization: Bearer on authed calls', async () => {
    mockFetch.mockResolvedValueOnce(ok({ destinyMemberships: [] }));
    await client.getMembershipsForCurrentUser();

    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe('https://www.bungie.net/Platform/User/GetMembershipsForCurrentUser/');
    expect(init.headers['X-API-Key']).toBe(API_KEY);
    expect(init.headers.Authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
  });

  it('requests the given profile components', async () => {
    mockFetch.mockResolvedValueOnce(ok({}));
    await client.getProfileAuthed(3, '4611686018400000003', [
      DestinyComponentType.ProfileInventories,
      DestinyComponentType.ItemSockets,
    ]);
    expect(mockFetch.mock.calls[0][0]).toBe(
      'https://www.bungie.net/Platform/Destiny2/3/Profile/4611686018400000003/?components=102,305'
    );
  });

  it('does not send a bearer token on public calls', async () => {
    mockFetch.mockResolvedValueOnce(ok({ version: '1' }));
    await client.getManifest();
    expect(mockFetch.mock.calls[0][1].headers.Authorization).toBeUndefined();
    expect(tokenProvider.getAccessToken).not.toHaveBeenCalled();
  });

  it('fails clearly when OAuth is not configured', async () => {
    const plain = new BungieApiClient(API_KEY);
    expect(plain.hasAuth).toBe(false);
    await expect(plain.getMembershipsForCurrentUser()).rejects.toThrow(/BUNGIE_CLIENT_ID/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('surfaces login errors from the token provider without retrying', async () => {
    const failing = new BungieApiClient(API_KEY, {
      tokenProvider: { getAccessToken: async () => Promise.reject(new Error('Not logged in')) },
    });
    await expect(failing.getMembershipsForCurrentUser()).rejects.toThrow('Not logged in');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('adds a re-login hint on 401 and keeps the status code', async () => {
    mockFetch.mockResolvedValueOnce({ ok: false, status: 401, statusText: 'Unauthorized' });
    const err = await client.getMembershipsForCurrentUser().catch((e) => e);
    expect(err.message).toMatch(/npm run auth/);
    expect(err.statusCode).toBe(401);
  });

  it('adds a re-login hint on Bungie auth error codes', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        ErrorCode: 99,
        ErrorStatus: 'WebAuthRequired',
        Message: 'Login required',
      }),
    });
    await expect(client.getMembershipsForCurrentUser()).rejects.toThrow(
      /WebAuthRequired.*npm run auth/
    );
  });

  it('redacts the access token and API key from error messages', async () => {
    mockFetch.mockRejectedValueOnce(
      new Error(`socket hang up Bearer ${ACCESS_TOKEN} key=${API_KEY}`)
    );
    const err = await client.getMembershipsForCurrentUser().catch((e) => e);
    expect(err.message).not.toContain(ACCESS_TOKEN);
    expect(err.message).not.toContain(API_KEY);
  });
});
