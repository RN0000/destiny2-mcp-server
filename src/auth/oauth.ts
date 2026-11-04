/**
 * Bungie OAuth 2.0 support (Confidential client).
 *
 * - Builds the authorize URL and exchanges authorization codes for tokens
 * - Persists tokens to a file outside the repo (default: ~/.destiny2-mcp/oauth-tokens.json)
 * - Refreshes the access token automatically shortly before it expires
 *
 * Tokens are never logged; all error messages pass through redactSecrets().
 */
import { readFile, writeFile, mkdir, rename } from 'fs/promises';
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { homedir } from 'os';
import { redactSecrets } from '../services/logger.js';

export const BUNGIE_AUTHORIZE_URL = 'https://www.bungie.net/en/OAuth/Authorize';
export const BUNGIE_TOKEN_URL = 'https://www.bungie.net/Platform/App/OAuth/Token/';
export const DEFAULT_TOKEN_FILE = join(homedir(), '.destiny2-mcp', 'oauth-tokens.json');

/**
 * Expands a leading "~" (as written in .env files) to the home directory.
 * Node does not do this itself, so "~/x" would otherwise become "<cwd>/~/x".
 */
export function expandHome(path: string, home: string = homedir()): string {
  if (path === '~') {
    return home;
  }
  if (path.startsWith('~/') || path.startsWith('~\\')) {
    return join(home, path.slice(2));
  }
  return path;
}

/** Refresh the access token when it expires within this window */
const REFRESH_SKEW_MS = 60_000;

export interface OAuthConfig {
  clientId: string;
  clientSecret: string;
  apiKey: string;
  tokenFile?: string;
  timeoutMs?: number;
}

/** Raw token endpoint response from Bungie */
export interface BungieTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token?: string;
  refresh_expires_in?: number;
  membership_id: string;
}

/** Token data as stored on disk */
export interface StoredTokens {
  accessToken: string;
  accessTokenExpiresAt: number;
  refreshToken?: string;
  refreshTokenExpiresAt?: number;
  bungieMembershipId: string;
  updatedAt: string;
}

/** Thrown when the user has to (re-)run the login flow */
export class OAuthLoginRequiredError extends Error {
  constructor(reason: string) {
    super(
      `${reason} Run \`npm run auth\` (or \`destiny2-mcp-auth\`) to log in with Bungie, then retry.`
    );
    this.name = 'OAuthLoginRequiredError';
  }
}

export class OAuthError extends Error {
  readonly status?: number;
  readonly oauthError?: string;
  constructor(message: string, options?: { status?: number; oauthError?: string }) {
    super(message);
    this.name = 'OAuthError';
    this.status = options?.status;
    this.oauthError = options?.oauthError;
  }
}

export function buildAuthorizeUrl(clientId: string, state: string): string {
  const params = new URLSearchParams({ client_id: clientId, response_type: 'code', state });
  return `${BUNGIE_AUTHORIZE_URL}?${params.toString()}`;
}

export function tokensFromResponse(
  res: BungieTokenResponse,
  now: number = Date.now()
): StoredTokens {
  return {
    accessToken: res.access_token,
    accessTokenExpiresAt: now + res.expires_in * 1000,
    refreshToken: res.refresh_token,
    refreshTokenExpiresAt: res.refresh_expires_in ? now + res.refresh_expires_in * 1000 : undefined,
    bungieMembershipId: res.membership_id,
    updatedAt: new Date(now).toISOString(),
  };
}

/**
 * Reads and writes the token file. Writes are atomic (temp file + rename)
 * and use mode 0600 where the OS supports it.
 */
export class TokenStore {
  readonly filePath: string;

  constructor(filePath: string = DEFAULT_TOKEN_FILE) {
    this.filePath = expandHome(filePath);
  }

  async load(): Promise<StoredTokens | null> {
    if (!existsSync(this.filePath)) {
      return null;
    }
    try {
      const parsed = JSON.parse(await readFile(this.filePath, 'utf-8')) as StoredTokens;
      if (!parsed.accessToken || !parsed.accessTokenExpiresAt) {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  async save(tokens: StoredTokens): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(tokens, null, 2), { encoding: 'utf-8', mode: 0o600 });
    await rename(tmp, this.filePath);
  }
}

export class BungieOAuth {
  readonly store: TokenStore;
  private readonly cfg: Required<Omit<OAuthConfig, 'tokenFile'>>;
  private cached: StoredTokens | null = null;
  private refreshing: Promise<StoredTokens> | null = null;

  constructor(config: OAuthConfig, store?: TokenStore) {
    this.cfg = {
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      apiKey: config.apiKey,
      timeoutMs: config.timeoutMs ?? 30000,
    };
    this.store = store ?? new TokenStore(config.tokenFile || DEFAULT_TOKEN_FILE);
  }

  get clientId(): string {
    return this.cfg.clientId;
  }

  private redact(msg: string): string {
    return redactSecrets(msg, [
      this.cfg.clientSecret,
      this.cached?.accessToken,
      this.cached?.refreshToken,
    ]);
  }

  /** POSTs a form to the Bungie token endpoint using HTTP Basic client auth */
  private async requestToken(form: Record<string, string>): Promise<BungieTokenResponse> {
    const basic = Buffer.from(`${this.cfg.clientId}:${this.cfg.clientSecret}`).toString('base64');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.cfg.timeoutMs);
    try {
      const response = await fetch(BUNGIE_TOKEN_URL, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${basic}`,
          'X-API-Key': this.cfg.apiKey,
        },
        body: new URLSearchParams(form).toString(),
      });
      const body = (await response.json().catch(() => ({}))) as Partial<BungieTokenResponse> & {
        error?: string;
        error_description?: string;
      };
      if (!response.ok || !body.access_token) {
        const detail = body.error_description || body.error || response.statusText;
        throw new OAuthError(
          this.redact(`Bungie token endpoint error (${response.status}): ${detail}`),
          {
            status: response.status,
            oauthError: body.error,
          }
        );
      }
      return body as BungieTokenResponse;
    } catch (err) {
      if (err instanceof OAuthError) {
        throw err;
      }
      const msg =
        (err as Error)?.name === 'AbortError'
          ? 'request timed out'
          : String((err as Error)?.message || err);
      throw new OAuthError(this.redact(`Bungie token request failed: ${msg}`));
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Exchanges an authorization code (from the redirect) for tokens and saves them */
  async exchangeCode(code: string): Promise<StoredTokens> {
    const res = await this.requestToken({ grant_type: 'authorization_code', code });
    if (!res.refresh_token) {
      throw new OAuthError(
        'Bungie did not return a refresh token. Set "OAuth Client Type" to Confidential in your Bungie application.'
      );
    }
    const tokens = tokensFromResponse(res);
    await this.store.save(tokens);
    this.cached = tokens;
    return tokens;
  }

  private async doRefresh(current: StoredTokens): Promise<StoredTokens> {
    // Another server process may have refreshed already: prefer the newest token on disk
    const onDisk = await this.store.load();
    if (onDisk && onDisk.accessTokenExpiresAt - REFRESH_SKEW_MS > Date.now()) {
      return onDisk;
    }
    const base = onDisk ?? current;
    if (!base.refreshToken) {
      throw new OAuthLoginRequiredError('Access token expired and no refresh token is stored.');
    }
    if (base.refreshTokenExpiresAt && base.refreshTokenExpiresAt <= Date.now()) {
      throw new OAuthLoginRequiredError(
        'Your Bungie login expired (refresh tokens last ~90 days).'
      );
    }
    try {
      const res = await this.requestToken({
        grant_type: 'refresh_token',
        refresh_token: base.refreshToken,
      });
      const tokens = tokensFromResponse(res);
      // Bungie normally rotates the refresh token; keep the old one if it did not
      if (!tokens.refreshToken) {
        tokens.refreshToken = base.refreshToken;
        tokens.refreshTokenExpiresAt = base.refreshTokenExpiresAt;
      }
      await this.store.save(tokens);
      return tokens;
    } catch (err) {
      if (
        err instanceof OAuthError &&
        (err.oauthError === 'invalid_grant' || err.status === 400 || err.status === 401)
      ) {
        throw new OAuthLoginRequiredError('Bungie rejected the stored refresh token.');
      }
      throw err;
    }
  }

  /**
   * Returns a valid access token, refreshing it if it is expired or about to expire.
   * Concurrent callers share one refresh request.
   */
  async getAccessToken(): Promise<string> {
    if (!this.cached) {
      this.cached = await this.store.load();
    }
    if (!this.cached) {
      throw new OAuthLoginRequiredError('Not logged in with Bungie yet.');
    }
    if (this.cached.accessTokenExpiresAt - REFRESH_SKEW_MS > Date.now()) {
      return this.cached.accessToken;
    }
    if (!this.refreshing) {
      const current = this.cached;
      this.refreshing = this.doRefresh(current).finally(() => {
        this.refreshing = null;
      });
    }
    this.cached = await this.refreshing;
    return this.cached.accessToken;
  }

  /** Lightweight status for diagnostics (never includes tokens) */
  async getStatus(): Promise<{
    loggedIn: boolean;
    bungieMembershipId?: string;
    accessTokenExpiresAt?: string;
    refreshTokenExpiresAt?: string;
  }> {
    const tokens = this.cached ?? (await this.store.load());
    if (!tokens) {
      return { loggedIn: false };
    }
    return {
      loggedIn: true,
      bungieMembershipId: tokens.bungieMembershipId,
      accessTokenExpiresAt: new Date(tokens.accessTokenExpiresAt).toISOString(),
      refreshTokenExpiresAt: tokens.refreshTokenExpiresAt
        ? new Date(tokens.refreshTokenExpiresAt).toISOString()
        : undefined,
    };
  }
}

/** Extracts {code, state} from a pasted redirect URL or bare code */
export function parseCallbackInput(input: string): { code?: string; state?: string } {
  const trimmed = input.trim();
  if (!trimmed) {
    return {};
  }
  try {
    const url = new URL(trimmed);
    return {
      code: url.searchParams.get('code') ?? undefined,
      state: url.searchParams.get('state') ?? undefined,
    };
  } catch {
    // Not a URL: treat as the raw authorization code
    return /^[A-Za-z0-9._~-]+$/.test(trimmed) ? { code: trimmed } : {};
  }
}
