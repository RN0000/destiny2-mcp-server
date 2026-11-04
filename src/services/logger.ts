export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const levelOrder: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const currentLevel: LogLevel = (process.env.LOG_LEVEL as LogLevel) || 'info';

function shouldLog(level: LogLevel): boolean {
  return levelOrder[level] >= levelOrder[currentLevel];
}

const escapeRegex = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Removes secrets (API key, OAuth client secret, bearer/refresh tokens) from text.
 * Exported so error messages can be scrubbed before they reach the MCP client.
 */
export function redactSecrets(text: string, extraSecrets: Array<string | undefined> = []): string {
  let sanitized = text;

  // Replace actual secret values if present and long enough to be safe
  const secrets = [process.env.BUNGIE_API_KEY, process.env.BUNGIE_CLIENT_SECRET, ...extraSecrets];
  for (const secret of secrets) {
    if (secret && secret.length > 8) {
      sanitized = sanitized.replace(new RegExp(escapeRegex(secret), 'g'), '***REDACTED***');
    }
  }

  // Sanitize common patterns
  return sanitized
    .replace(/(BUNGIE_API_KEY=)[^\s&]+/g, '$1***') // env var
    .replace(/(BUNGIE_CLIENT_SECRET=)[^\s&]+/g, '$1***') // env var
    .replace(/(["']apiKey["']\s*:\s*["'])[^"']+(["'])/g, '$1***$2') // JSON key
    .replace(/(X-API-Key:\s*)[^\s,}]+/g, '$1***') // HTTP header
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***') // Authorization header
    .replace(/(Basic\s+)[A-Za-z0-9+/=]+/g, '$1***') // Basic auth header
    .replace(
      /((?<![A-Za-z])["']?(?:access_token|refresh_token|accessToken|refreshToken|client_secret|code)["']?\s*[:=]\s*["']?)[^"'&\s,}]+/g,
      '$1***'
    ) // token fields / OAuth code
    .replace(/([?&]api[_-]?key=)[^&\s]+/g, '$1***'); // URL param
}

function sanitize(msg: unknown): string {
  const text = typeof msg === 'string' ? msg : JSON.stringify(msg);
  return redactSecrets(text);
}

function log(level: LogLevel, msg: unknown, meta?: Record<string, unknown>) {
  if (!shouldLog(level)) return;
  const time = new Date().toISOString();
  const base = `[${time}] [${level.toUpperCase()}] ${sanitize(msg)}`;
  if (meta) {
    // Avoid large bodies
    const trimmed: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(meta)) {
      if (typeof v === 'string' && v.length > 500) trimmed[k] = v.slice(0, 500) + '…';
      else trimmed[k] = v;
    }
    process.stderr.write(base + ' ' + JSON.stringify(trimmed) + '\n');
  } else {
    process.stderr.write(base + '\n');
  }
}

export const logger = {
  debug: (m: unknown, meta?: Record<string, unknown>) => log('debug', m, meta),
  info: (m: unknown, meta?: Record<string, unknown>) => log('info', m, meta),
  warn: (m: unknown, meta?: Record<string, unknown>) => log('warn', m, meta),
  error: (m: unknown, meta?: Record<string, unknown>) => log('error', m, meta),
};

export default logger;
