import { describe, it, expect } from 'vitest';
import { validateConfig, isOAuthConfigured, type Config } from '../src/config.js';
import { redactSecrets } from '../src/services/logger.js';

const KEY = 'abcdef1234567890abcdef1234567890';

describe('OAuth config', () => {
  it('is optional: server config works without OAuth vars', () => {
    const r = validateConfig({ BUNGIE_API_KEY: KEY });
    expect(r.success).toBe(true);
    expect(isOAuthConfigured(r.config as Config)).toBe(false);
    expect(r.config!.BUNGIE_REDIRECT_URI).toBe('https://localhost:7777/callback');
  });

  it('accepts a complete OAuth config', () => {
    const r = validateConfig({
      BUNGIE_API_KEY: KEY,
      BUNGIE_CLIENT_ID: '49999',
      BUNGIE_CLIENT_SECRET: 'secret',
      BUNGIE_REDIRECT_URI: 'https://localhost:8443/cb',
    });
    expect(r.success).toBe(true);
    expect(isOAuthConfigured(r.config as Config)).toBe(true);
  });

  it('requires the secret when a client id is set (and vice versa)', () => {
    expect(
      validateConfig({ BUNGIE_API_KEY: KEY, BUNGIE_CLIENT_ID: '49999' }).errors?.[0].path
    ).toBe('BUNGIE_CLIENT_SECRET');
    expect(
      validateConfig({ BUNGIE_API_KEY: KEY, BUNGIE_CLIENT_SECRET: 's' }).errors?.[0].path
    ).toBe('BUNGIE_CLIENT_ID');
  });

  it('rejects non-numeric client ids and non-https redirect URLs', () => {
    expect(
      validateConfig({ BUNGIE_API_KEY: KEY, BUNGIE_CLIENT_ID: 'abc', BUNGIE_CLIENT_SECRET: 's' })
        .success
    ).toBe(false);
    expect(
      validateConfig({ BUNGIE_API_KEY: KEY, BUNGIE_REDIRECT_URI: 'http://localhost:7777/callback' })
        .success
    ).toBe(false);
  });
});

describe('redactSecrets', () => {
  it('removes bearer tokens, basic auth and token fields', () => {
    const out = redactSecrets(
      'Authorization: Bearer abc.DEF+ghi/jkl= Basic NDk5OTk6c2VjcmV0 {"access_token":"tok1","refresh_token":"tok2"} https://x/cb?code=c0de&state=s'
    );
    expect(out).not.toMatch(/abc\.DEF|NDk5OTk6c2VjcmV0|tok1|tok2|c0de/);
    expect(out).toContain('state=s');
  });

  it('removes explicitly provided secrets and does not touch ErrorCode fields', () => {
    const out = redactSecrets('value=my-long-secret-value ErrorCode: 99', ['my-long-secret-value']);
    expect(out).not.toContain('my-long-secret-value');
    expect(out).toContain('ErrorCode: 99');
  });
});
