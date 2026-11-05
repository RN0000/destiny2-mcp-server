/**
 * Configuration management with zod validation
 * Centralizes all environment variables and provides type-safe access
 */
import { z } from 'zod';

/**
 * Helper to create a numeric env var schema with string default
 */
const numericEnvVar = (min: number, max: number, defaultVal: string) =>
  z
    .string()
    .default(defaultVal)
    .transform((val) => parseInt(val, 10))
    .pipe(z.number().min(min).max(max));

/**
 * Environment variable schema with validation
 */
const EnvSchema = z
  .object({
    // Required
    BUNGIE_API_KEY: z
      .string()
      .min(1, 'BUNGIE_API_KEY is required')
      .regex(/^[a-f0-9]{32}$/i, 'BUNGIE_API_KEY must be a 32 character hex string')
      .describe('Bungie API key from https://www.bungie.net/en/Application'),

    // Optional with defaults
    LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info').describe('Logging level'),

    NODE_ENV: z
      .enum(['development', 'production', 'test'])
      .default('development')
      .describe('Node environment'),

    // Cache configuration
    CACHE_TTL_HOURS: numericEnvVar(1, 168, '24') // 1 hour to 1 week
      .describe('Manifest cache TTL in hours'),

    CACHE_MAX_SIZE_MB: numericEnvVar(50, 500, '100').describe('Maximum cache size in megabytes'),

    // API configuration
    API_RATE_LIMIT_MS: numericEnvVar(50, 1000, '150').describe(
      'Minimum milliseconds between API requests'
    ),

    API_MAX_RETRIES: numericEnvVar(0, 5, '3').describe('Maximum number of API retry attempts'),

    API_TIMEOUT_MS: numericEnvVar(5000, 60000, '30000').describe(
      'API request timeout in milliseconds'
    ),

    // RaidHub integration
    RAIDHUB_API_KEY: z
      .string()
      .optional()
      .describe('RaidHub API key (optional) - required if USE_RAIDHUB is true'),

    USE_RAIDHUB: z
      .string()
      .default('false')
      .transform((v) => (v ? v.toLowerCase() === 'true' : false))
      .pipe(z.boolean())
      .describe('Enable RaidHub integration (true/false)'),

    // OAuth (optional) - enables reading your own inventory, vault, and rolled perks
    BUNGIE_CLIENT_ID: z
      .string()
      .regex(/^\d+$/, 'BUNGIE_CLIENT_ID must be numeric (OAuth client_id from your Bungie app)')
      .optional()
      .describe('OAuth client_id from https://www.bungie.net/en/Application'),

    BUNGIE_CLIENT_SECRET: z
      .string()
      .min(1)
      .optional()
      .describe('OAuth client_secret (Confidential client type)'),

    BUNGIE_REDIRECT_URI: z
      .string()
      .url('BUNGIE_REDIRECT_URI must be a valid URL')
      .refine((v) => v.startsWith('https://'), 'BUNGIE_REDIRECT_URI must use https://')
      .default('https://localhost:7777/callback')
      .describe('OAuth redirect URL registered in your Bungie app'),

    BUNGIE_TOKEN_FILE: z
      .string()
      .optional()
      .describe('Where OAuth tokens are stored (default: ~/.destiny2-mcp/oauth-tokens.json)'),

    ENABLE_WRITE_TOOLS: z
      .string()
      .default('false')
      .transform((v) => (v ? v.toLowerCase() === 'true' : false))
      .pipe(z.boolean())
      .describe(
        'Register tools that change your account (move/equip/lock items, swap perks/mods/aspects/fragments, equip loadouts). Requires OAuth.'
      ),
  })
  .refine((data) => !(data.USE_RAIDHUB && !data.RAIDHUB_API_KEY), {
    message: 'RAIDHUB_API_KEY is required when USE_RAIDHUB is true',
    path: ['RAIDHUB_API_KEY'],
  })
  .refine((data) => !(data.BUNGIE_CLIENT_ID && !data.BUNGIE_CLIENT_SECRET), {
    message:
      'BUNGIE_CLIENT_SECRET is required when BUNGIE_CLIENT_ID is set (use a Confidential OAuth client)',
    path: ['BUNGIE_CLIENT_SECRET'],
  })
  .refine((data) => !(data.BUNGIE_CLIENT_SECRET && !data.BUNGIE_CLIENT_ID), {
    message: 'BUNGIE_CLIENT_ID is required when BUNGIE_CLIENT_SECRET is set',
    path: ['BUNGIE_CLIENT_ID'],
  });

/**
 * Configuration type derived from schema
 */
export type Config = z.infer<typeof EnvSchema>;

/**
 * Validation result type
 */
export interface ConfigValidationResult {
  success: boolean;
  config?: Config;
  errors?: Array<{
    path: string;
    message: string;
  }>;
}

/**
 * Validates environment variables and returns typed config
 * @param env - Environment variables (defaults to process.env)
 * @returns Validation result with config or errors
 */
export function validateConfig(
  env: Record<string, string | undefined> = process.env
): ConfigValidationResult {
  const result = EnvSchema.safeParse(env);

  if (result.success) {
    return {
      success: true,
      config: result.data,
    };
  }

  return {
    success: false,
    errors: result.error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    })),
  };
}

/**
 * Loads and validates configuration, throwing on error
 * @param env - Environment variables (defaults to process.env)
 * @returns Validated configuration
 * @throws Error if validation fails
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const result = validateConfig(env);

  if (!result.success) {
    const errorMessages = result.errors!.map((e) => `  - ${e.path}: ${e.message}`).join('\n');
    throw new Error(`Configuration validation failed:\n${errorMessages}`);
  }

  return result.config!;
}

/**
 * Returns true when OAuth client credentials are configured
 */
export function isOAuthConfigured(config: Config): boolean {
  return Boolean(config.BUNGIE_CLIENT_ID && config.BUNGIE_CLIENT_SECRET);
}

/**
 * Checks if API key format is valid (more lenient for future format changes)
 */
export function isValidApiKeyFormat(key: string): boolean {
  // Standard format: 32 hex characters
  if (/^[a-f0-9]{32}$/i.test(key)) {
    return true;
  }
  // Allow other formats with warning (Bungie might change format)
  // At least 16 characters, alphanumeric
  if (/^[a-zA-Z0-9]{16,}$/.test(key)) {
    return true;
  }
  return false;
}

/**
 * Generates a help message for configuration
 */
export function getConfigHelp(): string {
  return `
Destiny 2 MCP Server Configuration
==================================

Required Environment Variables:
  BUNGIE_API_KEY    Your Bungie API key (32 hex characters)
                    Get one at: https://www.bungie.net/en/Application

Optional Environment Variables:
  LOG_LEVEL         Logging level: debug, info, warn, error (default: info)
  NODE_ENV          Environment: development, production, test (default: development)
  CACHE_TTL_HOURS   Manifest cache TTL in hours (default: 24, range: 1-168)
  CACHE_MAX_SIZE_MB Maximum cache size in MB (default: 100, range: 50-500)
  API_RATE_LIMIT_MS Minimum ms between API requests (default: 150, range: 50-1000)
  API_MAX_RETRIES   Max API retry attempts (default: 3, range: 0-5)
  API_TIMEOUT_MS    API request timeout in ms (default: 30000, range: 5000-60000)
  RAIDHUB_API_KEY   Optional RaidHub API key (required if USE_RAIDHUB=true)
  USE_RAIDHUB       Enable RaidHub integration: true or false (default: false)

Optional OAuth (enables get_my_profile, get_inventory, get_item_instance):
  BUNGIE_CLIENT_ID      OAuth client_id of your Bungie app (Confidential client type)
  BUNGIE_CLIENT_SECRET  OAuth client_secret
  BUNGIE_REDIRECT_URI   Redirect URL registered in the app (default: https://localhost:7777/callback)
  BUNGIE_TOKEN_FILE     Token storage path (default: ~/.destiny2-mcp/oauth-tokens.json)
  ENABLE_WRITE_TOOLS    true = also register tools that move/equip/lock items and swap
                        perks, mods, aspects, fragments and loadouts (default: false)
  Then run: npm run auth   (or: destiny2-mcp-auth)

Example .env file:
  BUNGIE_API_KEY=your32characterhexkeyhere12345678
  LOG_LEVEL=info
  CACHE_TTL_HOURS=24
`.trim();
}

// Cached config instance (singleton)
let cachedConfig: Config | null = null;

/**
 * Gets the current configuration (lazy loaded and cached)
 * @returns Validated configuration
 */
export function getConfig(): Config {
  if (!cachedConfig) {
    cachedConfig = loadConfig();
  }
  return cachedConfig;
}

/**
 * Clears the cached configuration (useful for testing)
 */
export function clearConfigCache(): void {
  cachedConfig = null;
}

export default { loadConfig, validateConfig, getConfig, getConfigHelp };
