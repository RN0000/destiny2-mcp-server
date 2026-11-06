import type {
  BungieResponse,
  DestinyManifest,
  DestinyProfileResponse,
  DestinyCharacterComponent,
  DestinyActivityHistoryEntry,
  DestinyPostGameCarnageReportData,
  DestinyEntityDefinition,
  UserSearchResponse,
  DestinyItemComponent,
} from '../types/index.js';
import type { ItemComponentSets } from '../services/inventory.js';
import { DestinyComponentType, DestinyActivityModeType } from '../types/index.js';
import type { UserMembershipData } from '../auth/membership.js';
import { redactSecrets } from '../services/logger.js';
import { destinyErrorHint } from './error-codes.js';

const BUNGIE_API_BASE = 'https://www.bungie.net/Platform';
const BUNGIE_STATS_BASE = 'https://stats.bungie.net/Platform';

/**
 * Configuration options for BungieApiClient
 */
export interface BungieApiClientOptions {
  /** Minimum milliseconds between requests (default: 150) */
  rateLimitMs?: number;
  /** Maximum retry attempts for failed requests (default: 3) */
  maxRetries?: number;
  /** Request timeout in milliseconds (default: 30000) */
  timeoutMs?: number;
  /** Supplies OAuth access tokens for authenticated endpoints (optional) */
  tokenProvider?: AccessTokenProvider;
}

/**
 * Anything that can hand out a valid Bungie OAuth access token (see BungieOAuth)
 */
export interface AccessTokenProvider {
  getAccessToken(): Promise<string>;
}

/** Response of GET /Destiny2/{type}/Profile/{id}/Character/{characterId}/ */
export interface DestinyCharacterResponse {
  character?: { data?: DestinyCharacterComponent };
  equipment?: { data?: { items: DestinyItemComponent[] }; privacy?: number };
  itemComponents?: ItemComponentSets;
}

/** Bungie PlatformErrorCodes that mean the OAuth session is not usable */
const AUTH_ERROR_CODES = new Set([
  12, // NotAuthorized / AuthenticationInvalid
  99, // WebAuthRequired
  2106, // AuthorizationCodeInvalid / AuthorizationRecordRevoked
  2107, // AuthorizationRecordExpired
  2111, // AccessTokenHasExpired
  2112, // RefreshTokenHasExpired
]);

/**
 * Error class for Bungie API errors with retry information
 */
export class BungieApiError extends Error {
  readonly statusCode?: number;
  readonly errorCode?: number;
  readonly errorStatus?: string;
  readonly retryable: boolean;

  constructor(
    message: string,
    options?: { statusCode?: number; errorCode?: number; errorStatus?: string; retryable?: boolean }
  ) {
    super(message);
    this.name = 'BungieApiError';
    this.statusCode = options?.statusCode;
    this.errorCode = options?.errorCode;
    this.errorStatus = options?.errorStatus;
    this.retryable = options?.retryable ?? false;
  }
}

export class BungieApiClient {
  private apiKey: string;
  private options: Required<Omit<BungieApiClientOptions, 'tokenProvider'>>;
  private tokenProvider?: AccessTokenProvider;

  // Simple per-host rate limiter: max N requests per interval
  private static lastRequestTime = 0;
  private static rateLimitMutex: Promise<void> = Promise.resolve();

  constructor(apiKey: string, options: BungieApiClientOptions = {}) {
    if (!apiKey) {
      throw new Error('BUNGIE_API_KEY is required');
    }
    this.apiKey = apiKey;
    this.options = {
      rateLimitMs: options.rateLimitMs ?? 150,
      maxRetries: options.maxRetries ?? 3,
      timeoutMs: options.timeoutMs ?? 30000,
    };
    this.tokenProvider = options.tokenProvider;
  }

  /** True when an OAuth token provider is configured */
  get hasAuth(): boolean {
    return Boolean(this.tokenProvider);
  }

  /**
   * Calculates exponential backoff delay with jitter
   */
  private getBackoffDelay(attempt: number): number {
    // Base delay: 500ms, exponential: 500, 1000, 2000, 4000...
    const baseDelay = 500;
    const exponentialDelay = baseDelay * Math.pow(2, attempt);
    // Add jitter (0-25% of delay) to prevent thundering herd
    const jitter = exponentialDelay * Math.random() * 0.25;
    return Math.min(exponentialDelay + jitter, 30000); // Cap at 30 seconds
  }

  /**
   * Determines if an error is retryable
   */
  private isRetryableError(status: number): boolean {
    // Retry on: rate limit, server errors, gateway errors
    return status === 429 || (status >= 500 && status < 600);
  }

  private async fetch<T>(endpoint: string, options: RequestInit = {}, auth = false): Promise<T> {
    const url = endpoint.startsWith('http') ? endpoint : `${BUNGIE_API_BASE}${endpoint}`;
    let lastError: Error | null = null;

    // Resolve the bearer token once, outside the retry loop, so login errors surface directly
    let accessToken: string | undefined;
    if (auth) {
      if (!this.tokenProvider) {
        throw new BungieApiError(
          'This tool needs Bungie OAuth. Set BUNGIE_CLIENT_ID and BUNGIE_CLIENT_SECRET, then run `npm run auth`.'
        );
      }
      accessToken = await this.tokenProvider.getAccessToken();
    }

    for (let attempt = 0; attempt <= this.options.maxRetries; attempt++) {
      try {
        // Atomic rate limiting via mutex
        await (BungieApiClient.rateLimitMutex = BungieApiClient.rateLimitMutex.then(async () => {
          const now = Date.now();
          const elapsed = now - BungieApiClient.lastRequestTime;
          const waitMs = Math.max(0, this.options.rateLimitMs - elapsed);
          if (waitMs > 0) {
            await new Promise((r) => setTimeout(r, waitMs));
          }
          BungieApiClient.lastRequestTime = Date.now();
        }));

        // Create abort controller for timeout
        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), this.options.timeoutMs);

        try {
          const response = await fetch(url, {
            ...options,
            signal: controller.signal,
            headers: {
              'X-API-Key': this.apiKey,
              'Content-Type': 'application/json',
              ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
              ...options.headers,
            },
          });

          clearTimeout(timeoutId);

          // Bungie reports most failures (item not found, slot full, exotic conflict...) as
          // HTTP 500 with the real ErrorCode in a JSON body. Read it before deciding to retry,
          // otherwise a permanent error is retried and then reported as "500".
          let data: BungieResponse<T> | undefined;
          try {
            data = (await response.json()) as BungieResponse<T>;
          } catch {
            data = undefined;
          }
          const hasPlatformError = typeof data?.ErrorCode === 'number';

          if (!response.ok && !hasPlatformError) {
            if (this.isRetryableError(response.status) && attempt < this.options.maxRetries) {
              const delay = this.getBackoffDelay(attempt);
              await new Promise((r) => setTimeout(r, delay));
              continue;
            }
            const authHint =
              auth && response.status === 401
                ? ' - Bungie rejected the OAuth token; run `npm run auth` to log in again'
                : '';
            throw new BungieApiError(
              `Bungie API error: ${response.status} ${response.statusText}${authHint}`,
              { statusCode: response.status, retryable: this.isRetryableError(response.status) }
            );
          }

          if (!data) {
            throw new BungieApiError('Bungie API returned an invalid (non-JSON) response', {
              statusCode: response.status,
              retryable: true,
            });
          }
          if (data.ErrorCode !== 1) {
            // Some Bungie error codes are retryable
            const retryable =
              data.ErrorCode === 5 || // SystemDisabled
              data.ErrorCode === 35 || // ThrottleLimitExceededMinutes
              data.ErrorCode === 36 || // ThrottleLimitExceededMomentarily
              data.ErrorCode === 1672; // DestinyThrottledByGameServer

            if (retryable && attempt < this.options.maxRetries) {
              const delay = this.getBackoffDelay(attempt);
              await new Promise((r) => setTimeout(r, delay));
              continue;
            }
            const authHint =
              auth && AUTH_ERROR_CODES.has(data.ErrorCode)
                ? ' - run `npm run auth` to log in with Bungie again'
                : '';
            const hint = destinyErrorHint(data.ErrorCode);
            throw new BungieApiError(
              `Bungie API error: ${data.ErrorStatus} - ${data.Message}${hint ? ` (${hint})` : ''}${authHint}`,
              {
                statusCode: response.status,
                errorCode: data.ErrorCode,
                errorStatus: data.ErrorStatus,
                retryable,
              }
            );
          }
          return data.Response;
        } finally {
          clearTimeout(timeoutId);
        }
      } catch (err: any) {
        // Handle abort (timeout)
        if (err.name === 'AbortError') {
          lastError = new BungieApiError('Request timed out', { retryable: true });
          if (attempt < this.options.maxRetries) {
            const delay = this.getBackoffDelay(attempt);
            await new Promise((r) => setTimeout(r, delay));
            continue;
          }
        } else if (err instanceof BungieApiError) {
          lastError = err;
          if (!err.retryable || attempt >= this.options.maxRetries) {
            break;
          }
        } else {
          // Network or other error - may be retryable
          lastError = err;
          if (attempt < this.options.maxRetries) {
            const delay = this.getBackoffDelay(attempt);
            await new Promise((r) => setTimeout(r, delay));
            continue;
          }
        }
      }
    }

    // Sanitize possible leakage of API key / tokens in error messages
    const msg = String(lastError?.message || lastError || 'Unknown error');
    const redacted = redactSecrets(msg, [this.apiKey, accessToken]);
    if (lastError instanceof BungieApiError) {
      throw new BungieApiError(redacted, {
        statusCode: lastError.statusCode,
        errorCode: lastError.errorCode,
        errorStatus: lastError.errorStatus,
        retryable: lastError.retryable,
      });
    }
    throw new BungieApiError(redacted);
  }

  async searchPlayer(displayName: string, _displayNameCode: number): Promise<UserSearchResponse> {
    return this.fetch<UserSearchResponse>('/User/Search/GlobalName/0/', {
      method: 'POST',
      body: JSON.stringify({
        displayNamePrefix: displayName,
      }),
    });
  }

  async searchPlayerByExactName(
    displayName: string,
    displayNameCode: number,
    membershipType: number = -1
  ): Promise<{ membershipId: string; membershipType: number }[]> {
    const response = await this.fetch<Array<{ membershipId: string; membershipType: number }>>(
      `/Destiny2/SearchDestinyPlayerByBungieName/${membershipType}/`,
      {
        method: 'POST',
        body: JSON.stringify({
          displayName,
          displayNameCode,
        }),
      }
    );
    return response || [];
  }

  async getProfile(
    membershipType: number,
    membershipId: string,
    components: DestinyComponentType[] = [
      DestinyComponentType.Profiles,
      DestinyComponentType.Characters,
      DestinyComponentType.CharacterEquipment,
    ]
  ): Promise<DestinyProfileResponse> {
    const componentStr = components.join(',');
    return this.fetch<DestinyProfileResponse>(
      `/Destiny2/${membershipType}/Profile/${membershipId}/?components=${componentStr}`
    );
  }

  async getCharacter(
    membershipType: number,
    membershipId: string,
    characterId: string,
    components: DestinyComponentType[] = [
      DestinyComponentType.Characters,
      DestinyComponentType.CharacterEquipment,
      DestinyComponentType.CharacterProgressions,
      DestinyComponentType.ItemInstances,
      DestinyComponentType.ItemSockets,
    ]
  ): Promise<DestinyCharacterResponse> {
    const componentStr = components.join(',');
    return this.fetch<DestinyCharacterResponse>(
      `/Destiny2/${membershipType}/Profile/${membershipId}/Character/${characterId}/?components=${componentStr}`
    );
  }

  // ---------------------------------------------------------------------------
  // Authenticated (OAuth) endpoints
  // ---------------------------------------------------------------------------

  /** Destiny memberships of the logged-in Bungie.net user */
  async getMembershipsForCurrentUser(): Promise<UserMembershipData> {
    return this.fetch<UserMembershipData>('/User/GetMembershipsForCurrentUser/', {}, true);
  }

  /** Profile request with the user's access token (unlocks vault, inventories, etc.) */
  async getProfileAuthed<T = DestinyProfileResponse>(
    membershipType: number,
    membershipId: string,
    components: DestinyComponentType[]
  ): Promise<T> {
    return this.fetch<T>(
      `/Destiny2/${membershipType}/Profile/${membershipId}/?components=${components.join(',')}`,
      {},
      true
    );
  }

  /** All vendors for a character (no item components: Bungie omits them here) */
  async getVendorsAuthed<T = Record<string, unknown>>(
    membershipType: number,
    membershipId: string,
    characterId: string,
    components: DestinyComponentType[]
  ): Promise<T> {
    return this.fetch<T>(
      `/Destiny2/${membershipType}/Profile/${membershipId}/Character/${characterId}/Vendors/?components=${components.join(',')}`,
      {},
      true
    );
  }

  /** One vendor for a character, including item components (actual rolls) */
  async getVendorAuthed<T = Record<string, unknown>>(
    membershipType: number,
    membershipId: string,
    characterId: string,
    vendorHash: number,
    components: DestinyComponentType[]
  ): Promise<T> {
    return this.fetch<T>(
      `/Destiny2/${membershipType}/Profile/${membershipId}/Character/${characterId}/Vendors/${vendorHash}/?components=${components.join(',')}`,
      {},
      true
    );
  }

  /** Single item instance with the user's access token */
  async getItemAuthed<T = Record<string, unknown>>(
    membershipType: number,
    membershipId: string,
    itemInstanceId: string,
    components: DestinyComponentType[]
  ): Promise<T> {
    return this.fetch<T>(
      `/Destiny2/${membershipType}/Profile/${membershipId}/Item/${itemInstanceId}/?components=${components.join(',')}`,
      {},
      true
    );
  }

  // ---------------------------------------------------------------------------
  // Authenticated actions (write). Bungie only allows these on the logged-in account.
  // ---------------------------------------------------------------------------

  private async postAction<T>(endpoint: string, body: Record<string, unknown>): Promise<T> {
    return this.fetch<T>(endpoint, { method: 'POST', body: JSON.stringify(body) }, true);
  }

  /** Move an item between a character's inventory and the vault (one hop) */
  async transferItem(body: {
    itemReferenceHash: number;
    stackSize: number;
    transferToVault: boolean;
    itemId: string;
    characterId: string;
    membershipType: number;
  }): Promise<number> {
    return this.postAction<number>('/Destiny2/Actions/Items/TransferItem/', body);
  }

  /** Move an item from the character's postmaster into their inventory (or vault if full) */
  async pullFromPostmaster(body: {
    itemReferenceHash: number;
    stackSize: number;
    itemId: string;
    characterId: string;
    membershipType: number;
  }): Promise<number> {
    return this.postAction<number>('/Destiny2/Actions/Items/PullFromPostmaster/', body);
  }

  /** Equip items that are already in the character's inventory */
  async equipItems(body: {
    itemIds: string[];
    characterId: string;
    membershipType: number;
  }): Promise<{ equipResults?: Array<{ itemInstanceId: string; equipStatus: number }> }> {
    return this.postAction('/Destiny2/Actions/Items/EquipItems/', body);
  }

  async setItemLockState(body: {
    state: boolean;
    itemId: string;
    characterId: string;
    membershipType: number;
  }): Promise<number> {
    return this.postAction<number>('/Destiny2/Actions/Items/SetLockState/', body);
  }

  /**
   * Insert a "free and reversible" plug: weapon perks already unlocked on the item, armor mods,
   * shaders, ornaments, subclass abilities/aspects/fragments.
   */
  async insertSocketPlugFree<T = Record<string, unknown>>(body: {
    plug: { socketIndex: number; socketArrayType: number; plugItemHash: number };
    itemId: string;
    characterId: string;
    membershipType: number;
  }): Promise<T> {
    return this.postAction<T>('/Destiny2/Actions/Items/InsertSocketPlugFree/', body);
  }

  /** Equip one of the character's in-game loadouts */
  async equipLoadout(body: {
    loadoutIndex: number;
    characterId: string;
    membershipType: number;
  }): Promise<number> {
    return this.postAction<number>('/Destiny2/Actions/Loadouts/EquipLoadout/', body);
  }

  async getActivityHistory(
    membershipType: number,
    membershipId: string,
    characterId: string,
    mode: DestinyActivityModeType = DestinyActivityModeType.None,
    count: number = 25,
    page: number = 0
  ): Promise<{ activities?: DestinyActivityHistoryEntry[] }> {
    return this.fetch<{ activities?: DestinyActivityHistoryEntry[] }>(
      `/Destiny2/${membershipType}/Account/${membershipId}/Character/${characterId}/Stats/Activities/?mode=${mode}&count=${count}&page=${page}`
    );
  }

  async getPostGameCarnageReport(activityId: string): Promise<DestinyPostGameCarnageReportData> {
    return this.fetch<DestinyPostGameCarnageReportData>(
      `${BUNGIE_STATS_BASE}/Destiny2/Stats/PostGameCarnageReport/${activityId}/`
    );
  }

  async getManifest(): Promise<DestinyManifest> {
    return this.fetch<DestinyManifest>('/Destiny2/Manifest/');
  }

  async getEntityDefinition(
    entityType: string,
    hashIdentifier: number
  ): Promise<DestinyEntityDefinition> {
    return this.fetch<DestinyEntityDefinition>(
      `/Destiny2/Manifest/${entityType}/${hashIdentifier}/`
    );
  }

  async getHistoricalStats(
    membershipType: number,
    membershipId: string,
    characterId: string = '0'
  ): Promise<Record<string, unknown>> {
    return this.fetch<Record<string, unknown>>(
      `/Destiny2/${membershipType}/Account/${membershipId}/Character/${characterId}/Stats/`
    );
  }

  async getLinkedProfiles(
    membershipType: number,
    membershipId: string
  ): Promise<{
    bnetMembership?: {
      membershipId: string;
      displayName: string;
    };
    profiles: Array<{
      membershipType: number;
      membershipId: string;
      dateLastPlayed: string;
      displayName: string;
    }>;
  }> {
    return this.fetch(`/Destiny2/${membershipType}/Profile/${membershipId}/LinkedProfiles/`);
  }

  async searchDestinyEntities(
    searchTerm: string,
    type: string = 'DestinyInventoryItemDefinition',
    page: number = 0
  ): Promise<{
    suggestedWords: string[];
    results: {
      results: Array<{
        hash: number;
        displayProperties: { name: string; description: string; icon?: string };
      }>;
      totalResults: number;
      hasMore: boolean;
    };
  }> {
    return this.fetch(
      `/Destiny2/Armory/Search/${type}/${encodeURIComponent(searchTerm)}/?page=${page}`
    );
  }

  async getItemDefinitionFull(itemHash: number): Promise<Record<string, unknown>> {
    return this.fetch<Record<string, unknown>>(
      `/Destiny2/Manifest/DestinyInventoryItemDefinition/${itemHash}/`
    );
  }

  async getActivityDefinition(activityHash: number): Promise<Record<string, unknown>> {
    return this.fetch<Record<string, unknown>>(
      `/Destiny2/Manifest/DestinyActivityDefinition/${activityHash}/`
    );
  }

  async getPlugSetDefinition(plugSetHash: number): Promise<Record<string, unknown>> {
    return this.fetch<Record<string, unknown>>(
      `/Destiny2/Manifest/DestinyPlugSetDefinition/${plugSetHash}/`
    );
  }

  async getGroupsForMember(
    membershipType: number,
    membershipId: string
  ): Promise<{
    results: Array<{
      member: {
        memberType: number;
        groupId: string;
        joinDate: string;
        destinyUserInfo: {
          membershipId: string;
          membershipType: number;
          displayName: string;
          bungieGlobalDisplayName: string;
          bungieGlobalDisplayNameCode: number;
        };
      };
      group: {
        groupId: string;
        name: string;
        motto: string;
        memberCount: number;
        clanInfo?: {
          clanCallsign: string;
        };
      };
    }>;
  }> {
    return this.fetch(`/GroupV2/User/${membershipType}/${membershipId}/0/1/`);
  }

  async getBungieNetUser(bnetMembershipId: string): Promise<{
    membershipId: string;
    displayName: string;
    firstAccess: string;
    about?: string;
  }> {
    return this.fetch(`/User/GetBungieNetUserById/${bnetMembershipId}/`);
  }

  async searchGroups(
    groupName: string,
    groupType: number = 1 // 1 = Clan
  ): Promise<{
    results: Array<{
      groupId: string;
      name: string;
      motto: string;
      memberCount: number;
      clanInfo?: {
        clanCallsign: string;
      };
    }>;
    totalResults: number;
    hasMore: boolean;
  }> {
    return this.fetch(`/GroupV2/Name/${encodeURIComponent(groupName)}/${groupType}/`);
  }

  async getGroupMembers(
    groupId: string,
    currentPage: number = 1
  ): Promise<{
    results: Array<{
      memberType: number;
      isOnline: boolean;
      joinDate: string;
      destinyUserInfo: {
        membershipId: string;
        membershipType: number;
        displayName: string;
        bungieGlobalDisplayName: string;
        bungieGlobalDisplayNameCode: number;
      };
    }>;
    totalResults: number;
    hasMore: boolean;
  }> {
    return this.fetch(`/GroupV2/${groupId}/Members/?currentPage=${currentPage}`);
  }
}
