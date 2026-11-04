/**
 * Unit tests for Bungie OAuth token handling (mocked token endpoint)
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm, readFile, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  BungieOAuth,
  TokenStore,
  OAuthLoginRequiredError,
  OAuthError,
  buildAuthorizeUrl,
  tokensFromResponse,
  parseCallbackInput,
  expandHome,
  BUNGIE_TOKEN_URL,
  type StoredTokens,
} from '../src/auth/oauth.js';

const mockFetch = vi.fn();
global.fetch = mockFetch;

const CLIENT_SECRET = 'super-secret-client-value-123';

function tokenResponse(overrides: Record<string, unknown> = {}) {
  return {
    ok: true,
    status: 200,
    statusText: 'OK',
    json: async () => ({
      access_token: 'new-access-token-abcdef',
      token_type: 'Bearer',
      expires_in: 3600,
      refresh_token: 'new-refresh-token-abcdef',
      refresh_expires_in: 7776000,
      membership_id: '1234',
      ...overrides,
    }),
  };
}

describe('OAuth helpers', () => {
  it('builds the Bungie authorize URL with client_id, response_type and state', () => {
    const url = new URL(buildAuthorizeUrl('49999', 'abc123'));
    expect(url.origin + url.pathname).toBe('https://www.bungie.net/en/OAuth/Authorize');
    expect(url.searchParams.get('client_id')).toBe('49999');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect(url.searchParams.get('state')).toBe('abc123');
  });

  it('converts token responses into absolute expiry timestamps', () => {
    const t = tokensFromResponse(
      {
        access_token: 'a',
        token_type: 'Bearer',
        expires_in: 3600,
        refresh_token: 'r',
        refresh_expires_in: 7776000,
        membership_id: 'm',
      },
      1_000_000
    );
    expect(t.accessTokenExpiresAt).toBe(1_000_000 + 3600 * 1000);
    expect(t.refreshTokenExpiresAt).toBe(1_000_000 + 7776000 * 1000);
    expect(t.bungieMembershipId).toBe('m');
  });

  it('expands ~ in token file paths (Node does not)', () => {
    const home = join(tmpdir(), 'home');
    expect(expandHome('~/.destiny2-mcp/oauth-tokens.json', home)).toBe(
      join(home, '.destiny2-mcp', 'oauth-tokens.json')
    );
    expect(expandHome('~\\tokens.json', home)).toBe(join(home, 'tokens.json'));
    expect(expandHome('~', home)).toBe(home);
    expect(expandHome('/abs/tokens.json', home)).toBe('/abs/tokens.json');
    expect(expandHome('relative/~file', home)).toBe('relative/~file');
    expect(new TokenStore('~/t.json').filePath).not.toContain('~');
  });

  it('parses pasted redirect URLs and bare codes', () => {
    expect(parseCallbackInput('https://localhost:7777/callback?code=xyz&state=s1')).toEqual({
      code: 'xyz',
      state: 's1',
    });
    expect(parseCallbackInput('  abcDEF123  ')).toEqual({ code: 'abcDEF123' });
    expect(parseCallbackInput('')).toEqual({});
    expect(parseCallbackInput('not a code!')).toEqual({});
  });
});

describe('BungieOAuth', () => {
  let dir: string;
  let store: TokenStore;
  let oauth: BungieOAuth;

  const save = (tokens: Partial<StoredTokens>) =>
    store.save({
      accessToken: 'old-access-token',
      accessTokenExpiresAt: Date.now() + 3600_000,
      refreshToken: 'old-refresh-token',
      refreshTokenExpiresAt: Date.now() + 80 * 86400_000,
      bungieMembershipId: '1234',
      updatedAt: new Date().toISOString(),
      ...tokens,
    });

  beforeEach(async () => {
    vi.clearAllMocks();
    dir = await mkdtemp(join(tmpdir(), 'd2mcp-oauth-'));
    store = new TokenStore(join(dir, 'tokens.json'));
    oauth = new BungieOAuth(
      {
        clientId: '49999',
        clientSecret: CLIENT_SECRET,
        apiKey: 'test1234567890abcdef1234567890ab',
      },
      store
    );
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('requires login when no token file exists', async () => {
    await expect(oauth.getAccessToken()).rejects.toBeInstanceOf(OAuthLoginRequiredError);
    await expect(oauth.getAccessToken()).rejects.toThrow(/npm run auth/);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('returns a valid stored access token without refreshing', async () => {
    await save({});
    expect(await oauth.getAccessToken()).toBe('old-access-token');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('refreshes an expiring token with Basic auth + form body and persists the rotated tokens', async () => {
    await save({ accessTokenExpiresAt: Date.now() + 10_000 }); // inside the 60s skew window
    mockFetch.mockResolvedValueOnce(tokenResponse());

    expect(await oauth.getAccessToken()).toBe('new-access-token-abcdef');

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(url).toBe(BUNGIE_TOKEN_URL);
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(init.headers.Authorization).toBe(
      `Basic ${Buffer.from(`49999:${CLIENT_SECRET}`).toString('base64')}`
    );
    const body = new URLSearchParams(init.body);
    expect(body.get('grant_type')).toBe('refresh_token');
    expect(body.get('refresh_token')).toBe('old-refresh-token');

    const onDisk = JSON.parse(await readFile(store.filePath, 'utf-8')) as StoredTokens;
    expect(onDisk.accessToken).toBe('new-access-token-abcdef');
    expect(onDisk.refreshToken).toBe('new-refresh-token-abcdef');
  });

  it('shares one refresh request between concurrent callers', async () => {
    await save({ accessTokenExpiresAt: Date.now() - 1000 });
    mockFetch.mockResolvedValueOnce(tokenResponse());

    const tokens = await Promise.all([
      oauth.getAccessToken(),
      oauth.getAccessToken(),
      oauth.getAccessToken(),
    ]);
    expect(tokens).toEqual(Array(3).fill('new-access-token-abcdef'));
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('uses a token another process already refreshed on disk instead of refreshing again', async () => {
    const start = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(start);
    await save({ accessTokenExpiresAt: start + 120_000 });
    expect(await oauth.getAccessToken()).toBe('old-access-token'); // cached in memory

    // Another MCP server process refreshes and writes a new token file
    await save({ accessToken: 'from-other-process', accessTokenExpiresAt: start + 3_600_000 });

    // Time passes: our in-memory token is now inside the refresh window
    nowSpy.mockReturnValue(start + 100_000);
    expect(await oauth.getAccessToken()).toBe('from-other-process');
    expect(mockFetch).not.toHaveBeenCalled();
    nowSpy.mockRestore();
  });

  it('asks for re-login when the refresh token has expired', async () => {
    await save({
      accessTokenExpiresAt: Date.now() - 1000,
      refreshTokenExpiresAt: Date.now() - 1000,
    });
    await expect(oauth.getAccessToken()).rejects.toThrow(/expired.*npm run auth/s);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('asks for re-login when Bungie rejects the refresh token (invalid_grant)', async () => {
    await save({ accessTokenExpiresAt: Date.now() - 1000 });
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 400,
      statusText: 'Bad Request',
      json: async () => ({
        error: 'invalid_grant',
        error_description: 'ApplicationTokenKeyIdDoesNotExist',
      }),
    });
    await expect(oauth.getAccessToken()).rejects.toBeInstanceOf(OAuthLoginRequiredError);
  });

  it('exchanges an authorization code and saves the tokens', async () => {
    mockFetch.mockResolvedValueOnce(tokenResponse());
    const tokens = await oauth.exchangeCode('auth-code-1');
    expect(tokens.accessToken).toBe('new-access-token-abcdef');
    const body = new URLSearchParams(mockFetch.mock.calls[0][1].body);
    expect(body.get('grant_type')).toBe('authorization_code');
    expect(body.get('code')).toBe('auth-code-1');
    expect((await store.load())?.refreshToken).toBe('new-refresh-token-abcdef');
  });

  it('rejects public clients that get no refresh token', async () => {
    mockFetch.mockResolvedValueOnce(tokenResponse({ refresh_token: undefined }));
    await expect(oauth.exchangeCode('c')).rejects.toThrow(/Confidential/);
  });

  it('never leaks the client secret in error messages', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 401,
      statusText: 'Unauthorized',
      json: async () => ({
        error: 'invalid_client',
        error_description: `bad secret ${CLIENT_SECRET}`,
      }),
    });
    const err = await oauth.exchangeCode('c').catch((e) => e);
    expect(err).toBeInstanceOf(OAuthError);
    expect(err.message).not.toContain(CLIENT_SECRET);
  });

  it('getStatus reports login state without tokens', async () => {
    expect(await oauth.getStatus()).toEqual({ loggedIn: false });
    await save({});
    const status = await oauth.getStatus();
    expect(status.loggedIn).toBe(true);
    expect(JSON.stringify(status)).not.toContain('old-access-token');
    expect(JSON.stringify(status)).not.toContain('old-refresh-token');
  });

  it('treats a corrupt token file as logged out', async () => {
    await writeFile(store.filePath, '{not json', 'utf-8');
    await expect(oauth.getAccessToken()).rejects.toBeInstanceOf(OAuthLoginRequiredError);
  });
});
