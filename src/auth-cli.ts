#!/usr/bin/env node
/**
 * One-time Bungie OAuth login: `npm run auth` (or `destiny2-mcp-auth` when installed globally).
 *
 * 1. Opens https://www.bungie.net/en/OAuth/Authorize?client_id=...&response_type=code&state=...
 * 2. Catches the redirect on a tiny local HTTPS server (self-signed cert via openssl), or lets
 *    you paste the redirected URL if that is not possible
 * 3. Exchanges the code for tokens and stores them outside the repo
 *
 * Tokens are never printed.
 */
import { createServer, type Server } from 'https';
import { existsSync } from 'fs';
import { mkdir, readFile } from 'fs/promises';
import { execFileSync, spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { createInterface } from 'readline';
import { homedir } from 'os';
import { join } from 'path';
import dotenv from 'dotenv';
import { loadConfig, isOAuthConfigured } from './config.js';
import { BungieOAuth, buildAuthorizeUrl, parseCallbackInput } from './auth/oauth.js';
import { pickPrimaryMembership, formatBungieName } from './auth/membership.js';
import { BungieApiClient } from './api/index.js';
import { redactSecrets } from './services/logger.js';

const CERT_DIR = join(homedir(), '.destiny2-mcp');
const KEY_FILE = join(CERT_DIR, 'localhost-key.pem');
const CERT_FILE = join(CERT_DIR, 'localhost-cert.pem');
const LOGIN_TIMEOUT_MS = 10 * 60 * 1000;

function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    const child = spawn(cmd, args as string[], { detached: true, stdio: 'ignore' });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // User can open the printed URL manually
  }
}

/**
 * openssl executables to try, in order. On Windows, openssl is usually not on PATH in
 * PowerShell/cmd, but Git for Windows ships one.
 */
function opensslCandidates(env: Record<string, string | undefined> = process.env): string[] {
  const candidates: string[] = [];
  if (env.OPENSSL_PATH) {
    candidates.push(env.OPENSSL_PATH);
  }
  candidates.push('openssl');
  if (process.platform === 'win32') {
    const roots = [
      env.ProgramFiles,
      env['ProgramFiles(x86)'],
      env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs'),
    ];
    for (const root of roots) {
      if (root) {
        candidates.push(join(root, 'Git', 'mingw64', 'bin', 'openssl.exe'));
        candidates.push(join(root, 'Git', 'usr', 'bin', 'openssl.exe'));
      }
    }
  }
  return candidates;
}

/** Creates (once) a self-signed localhost certificate using the openssl CLI */
async function ensureCertificate(): Promise<{ key: Buffer; cert: Buffer } | { error: string }> {
  if (!existsSync(KEY_FILE) || !existsSync(CERT_FILE)) {
    await mkdir(CERT_DIR, { recursive: true });
    const args = [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-sha256',
      '-days',
      '825',
      '-keyout',
      KEY_FILE,
      '-out',
      CERT_FILE,
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost,IP:127.0.0.1',
    ];
    const failures: string[] = [];
    let created = false;
    for (const bin of opensslCandidates()) {
      if (bin !== 'openssl' && !existsSync(bin)) {
        continue;
      }
      try {
        execFileSync(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
        created = true;
        break;
      } catch (err) {
        const e = err as Error & { code?: string; stderr?: Buffer };
        const reason =
          e.code === 'ENOENT'
            ? 'not found'
            : (e.stderr?.toString().trim().split('\n').pop() ?? e.message);
        failures.push(`${bin}: ${reason}`);
      }
    }
    if (!created) {
      return { error: failures.join('; ') || 'no openssl executable found' };
    }
  }
  try {
    return { key: await readFile(KEY_FILE), cert: await readFile(CERT_FILE) };
  } catch (err) {
    return { error: `could not read certificate files: ${(err as Error).message}` };
  }
}

function successPage(message: string): string {
  return `<!doctype html><html><body style="font-family:sans-serif;max-width:40em;margin:4em auto">
<h2>Destiny 2 MCP</h2><p>${message}</p></body></html>`;
}

async function main(): Promise<void> {
  dotenv.config({ quiet: true });
  const config = loadConfig();
  if (!isOAuthConfigured(config)) {
    console.error(
      [
        'OAuth is not configured. Add these to your .env (see README "Your own inventory"):',
        '  BUNGIE_CLIENT_ID=<OAuth client_id of your Bungie app>',
        '  BUNGIE_CLIENT_SECRET=<OAuth client_secret>',
        `  BUNGIE_REDIRECT_URI=${config.BUNGIE_REDIRECT_URI}   (must match the app's Redirect URL)`,
      ].join('\n')
    );
    process.exit(1);
  }

  const oauth = new BungieOAuth({
    clientId: config.BUNGIE_CLIENT_ID!,
    clientSecret: config.BUNGIE_CLIENT_SECRET!,
    apiKey: config.BUNGIE_API_KEY,
    tokenFile: config.BUNGIE_TOKEN_FILE,
    timeoutMs: config.API_TIMEOUT_MS,
  });

  const state = randomBytes(16).toString('hex');
  const authorizeUrl = buildAuthorizeUrl(config.BUNGIE_CLIENT_ID!, state);
  const redirect = new URL(config.BUNGIE_REDIRECT_URI);
  const isLocal = ['localhost', '127.0.0.1', '[::1]'].includes(redirect.hostname);

  let server: Server | undefined;
  let rl: ReturnType<typeof createInterface> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const code = await new Promise<string>((resolve, reject) => {
    const accept = (input: { code?: string; state?: string }, source: string) => {
      if (!input.code) {
        return false;
      }
      if (input.state !== undefined && input.state !== state) {
        console.error(
          `Ignoring ${source}: state parameter does not match (possible stale/forged redirect).`
        );
        return false;
      }
      resolve(input.code);
      return true;
    };

    timer = setTimeout(
      () => reject(new Error('Timed out waiting for the Bungie login.')),
      LOGIN_TIMEOUT_MS
    );

    // Local HTTPS callback server
    const startServer = async () => {
      if (!isLocal) {
        console.log(`Redirect URL is not local (${redirect.host}); use the paste option below.`);
        return;
      }
      const tls = await ensureCertificate();
      if ('error' in tls) {
        console.log(
          `Could not create a local HTTPS certificate (${tls.error}).\n` +
            'Install openssl or set OPENSSL_PATH to openssl.exe - or just use the paste option below.'
        );
        return;
      }
      const port = Number(redirect.port || 443);
      server = createServer(tls, (req, res) => {
        const url = new URL(req.url || '/', `https://${redirect.host}`);
        if (url.pathname !== redirect.pathname) {
          res.writeHead(404).end();
          return;
        }
        const ok = accept(
          {
            code: url.searchParams.get('code') ?? undefined,
            state: url.searchParams.get('state') ?? undefined,
          },
          'browser callback'
        );
        res.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(
          successPage(
            ok
              ? 'Login received. You can close this tab and return to the terminal.'
              : 'Login failed (missing code or state mismatch). Please run the auth command again.'
          )
        );
      });
      server.on('error', (err: Error & { code?: string }) => {
        console.log(
          `Local callback server unavailable on port ${port} (${err.code || err.message}); use the paste option below.`
        );
      });
      server.listen(port, redirect.hostname.replace(/^\[|\]$/g, ''), () => {
        console.log(`Waiting for Bungie to redirect to ${redirect.origin}${redirect.pathname} ...`);
        console.log(
          '(Your browser will warn about the self-signed certificate - choose "Advanced" -> "Proceed".)'
        );
      });
    };

    void startServer().then(() => {
      // Paste fallback (works even if the server is running)
      rl = createInterface({ input: process.stdin, output: process.stdout });
      const ask = () =>
        rl!.question(
          '\nOr paste the full URL you were redirected to (or just the code) and press Enter:\n> ',
          (answer) => {
            if (!accept(parseCallbackInput(answer), 'pasted URL')) {
              console.log('No valid code found in that input.');
              ask();
            }
          }
        );
      ask();
    });

    console.log(
      '\nOpen this URL to log in with Bungie (trying to open your browser automatically):\n'
    );
    console.log(`  ${authorizeUrl}\n`);
    openBrowser(authorizeUrl);
  }).finally(() => {
    if (timer) {
      clearTimeout(timer);
    }
    rl?.close();
    server?.close();
  });

  console.log('\nExchanging authorization code for tokens...');
  await oauth.exchangeCode(code);

  const client = new BungieApiClient(config.BUNGIE_API_KEY, { tokenProvider: oauth });
  const memberships = await client.getMembershipsForCurrentUser();
  const primary = pickPrimaryMembership(memberships);
  const status = await oauth.getStatus();

  console.log(`\nLogged in${primary ? ` as ${formatBungieName(primary)}` : ''}.`);
  if (primary) {
    console.log(
      `Destiny account: membershipType ${primary.membershipType}, membershipId ${primary.membershipId}`
    );
  } else {
    console.log('Warning: no Destiny 2 account is linked to this Bungie.net login.');
  }
  console.log(`Tokens saved to ${oauth.store.filePath}`);
  if (status.refreshTokenExpiresAt) {
    console.log(
      `Login stays valid until ${status.refreshTokenExpiresAt} (tokens auto-refresh until then).`
    );
  }
  console.log('Restart your MCP client, then try: "show my equipped weapons with perks".');
  process.exit(0);
}

main().catch((err) => {
  console.error(`\nLogin failed: ${redactSecrets(String(err?.message || err))}`);
  process.exit(1);
});
