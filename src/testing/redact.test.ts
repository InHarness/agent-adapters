import { describe, it, expect } from 'vitest';
import { redactByOrigin, redactSecrets, type OriginEntry } from '../redact.js';

describe('redactSecrets', () => {
  it('redacts flat apiKey', () => {
    const input = { apiKey: 'sk-xxx', model: 'gpt-5' };
    expect(redactSecrets(input)).toEqual({ apiKey: '[REDACTED]', model: 'gpt-5' });
  });

  it('matches case-insensitively and handles various naming conventions', () => {
    const input = {
      API_KEY: 'a',
      ApiKey: 'b',
      OPENAI_API_KEY: 'c',
      GITHUB_TOKEN: 'd',
      SLACK_BOT_TOKEN: 'e',
      Authorization: 'Bearer xxx',
      password: 'pw',
      my_secret: 'ss',
      credentials: 'cc',
    };
    const out = redactSecrets(input) as Record<string, string>;
    for (const v of Object.values(out)) expect(v).toBe('[REDACTED]');
  });

  it('recurses into nested objects (MCP env with GITHUB_TOKEN)', () => {
    const input = {
      mcp: {
        github: {
          command: 'npx',
          args: ['@github/mcp'],
          env: { GITHUB_TOKEN: 'ghp_xxx', NODE_ENV: 'production' },
        },
      },
    };
    const out = redactSecrets(input) as {
      mcp: { github: { command: string; args: string[]; env: Record<string, string> } };
    };
    expect(out.mcp.github.command).toBe('npx');
    expect(out.mcp.github.args).toEqual(['@github/mcp']);
    expect(out.mcp.github.env.GITHUB_TOKEN).toBe('[REDACTED]');
    expect(out.mcp.github.env.NODE_ENV).toBe('production');
  });

  it('recurses into arrays of objects', () => {
    const input = { headers: [{ Authorization: 'Bearer xxx' }, { 'X-Custom': 'ok' }] };
    const out = redactSecrets(input) as { headers: Array<Record<string, string>> };
    expect(out.headers[0].Authorization).toBe('[REDACTED]');
    expect(out.headers[1]['X-Custom']).toBe('ok');
  });

  it('preserves innocuous fields', () => {
    const input = {
      command: 'npx',
      args: ['a', 'b'],
      url: 'https://example.com',
      model: 'claude-opus-4-7',
      NODE_ENV: 'production',
      sessionId: 'abc-123',
    };
    expect(redactSecrets(input)).toEqual(input);
  });

  it('does not mutate input', () => {
    const input = { apiKey: 'sk-xxx', nested: { token: 't' } };
    const copy = JSON.parse(JSON.stringify(input));
    redactSecrets(input);
    expect(input).toEqual(copy);
  });

  it('passes through primitives and nullish values', () => {
    expect(redactSecrets('hello')).toBe('hello');
    expect(redactSecrets(42)).toBe(42);
    expect(redactSecrets(null)).toBe(null);
    expect(redactSecrets(undefined)).toBe(undefined);
  });

  it('leaves non-string redacted-key values alone', () => {
    const input = { token: 0, apiKey: null, secret: false };
    const out = redactSecrets(input) as Record<string, unknown>;
    expect(out.token).toBe(0);
    expect(out.apiKey).toBe(null);
    expect(out.secret).toBe(false);
  });

  it('leaves empty-string redacted-key values alone (nothing to redact)', () => {
    const input = { apiKey: '' };
    expect(redactSecrets(input)).toEqual({ apiKey: '' });
  });

  it('redacts secrets stashed under non-conventional field names by value prefix', () => {
    // OpenCode uses `api` (not `apiKey`); without value-side detection
    // the OpenRouter key would leak into adapter_ready.sdkConfig.
    const input = {
      port: 8080,
      config: {
        provider: { openrouter: { api: 'sk-or-v1-abcdef0123' } },
        model: 'anthropic/claude-sonnet-4',
      },
    };
    const out = redactSecrets(input) as {
      port: number;
      config: { provider: { openrouter: { api: string } }; model: string };
    };
    expect(out.config.provider.openrouter.api).toBe('[REDACTED]');
    expect(out.port).toBe(8080);
    expect(out.config.model).toBe('anthropic/claude-sonnet-4');
  });

  it('value-prefix detection covers common credential families', () => {
    const input = {
      openai: 'sk-abcdef0123',
      slack_bot: 'xoxb-12345-abcdef',
      gh_pat: 'ghp_abcdef0123',
      aws_key: 'AKIAIOSFODNN7EXAMPLE',
      google: 'AIzaSyDOCAbC123dEf456GhIJKL789MnoPQRsTUV',
    };
    const out = redactSecrets(input) as Record<string, string>;
    for (const v of Object.values(out)) expect(v).toBe('[REDACTED]');
  });

  it('does not false-positive on innocuous urls or substrings containing sk-', () => {
    // Anchored regex: `^sk-` only matches at string start, so URLs/text
    // that mention `sk-` mid-string pass through.
    const input = {
      docsUrl: 'https://platform.openai.com/docs/api-keys',
      note: 'use sk-... format for OpenAI keys',
      model: 'gpt-5',
    };
    expect(redactSecrets(input)).toEqual(input);
  });

  it('handles circular references without stack overflow', () => {
    const input: Record<string, unknown> = { name: 'server', apiKey: 'sk-xxx' };
    input.self = input;
    const out = redactSecrets(input) as Record<string, unknown>;
    expect(out.name).toBe('server');
    expect(out.apiKey).toBe('[REDACTED]');
    expect(out.self).toBe('[CIRCULAR]');
  });
});

describe('redactByOrigin', () => {
  const config = () => ({
    options: {
      model: 'm',
      env: {
        HOME_DIR: '/home/me',
        MY_DB_PASS_PLAIN: 'hunter2',
        PINNED: '1',
        UNMAPPED: 'visible',
      },
      mcpServers: {
        stdio: { command: 'npx', args: ['srv'], env: { WEIRD: 'plain-secret', NODE_ENV: 'production' } },
        http: { type: 'http', url: 'https://x.example', headers: { 'X-Custom': 'opaque-value' } },
      },
    },
  });
  const origins: OriginEntry[] = [
    { path: ['options', 'env', 'HOME_DIR'], origin: 'host_env' },
    { path: ['options', 'env', 'MY_DB_PASS_PLAIN'], origin: 'custom_env' },
    { path: ['options', 'env', 'PINNED'], origin: 'adapter' },
    { path: ['options', 'mcpServers', 'stdio', 'env'], origin: 'mcp_env' },
    { path: ['options', 'mcpServers', 'http', 'headers'], origin: 'mcp_headers' },
  ];

  it('redacts host env, custom_env, MCP env and MCP header values whatever key or prefix', () => {
    const out = redactByOrigin(config(), origins);
    expect(out.options.env.HOME_DIR).toBe('[REDACTED]');
    expect(out.options.env.MY_DB_PASS_PLAIN).toBe('[REDACTED]');
    expect(out.options.mcpServers.stdio.env).toEqual({ WEIRD: '[REDACTED]', NODE_ENV: '[REDACTED]' });
    expect(out.options.mcpServers.http.headers).toEqual({ 'X-Custom': '[REDACTED]' });
  });

  it('keeps every key and leaves adapter-origin and unmapped values in clear', () => {
    const out = redactByOrigin(config(), origins);
    expect(Object.keys(out.options.env)).toEqual(['HOME_DIR', 'MY_DB_PASS_PLAIN', 'PINNED', 'UNMAPPED']);
    expect(out.options.env.PINNED).toBe('1');
    expect(out.options.env.UNMAPPED).toBe('visible');
    expect(out.options.model).toBe('m');
    expect(out.options.mcpServers.stdio.command).toBe('npx');
    expect(out.options.mcpServers.http.url).toBe('https://x.example');
  });

  it('the last entry for a path wins (an adapter value overridden by custom_env is redacted)', () => {
    const out = redactByOrigin(config(), [
      { path: ['options', 'env', 'PINNED'], origin: 'adapter' },
      { path: ['options', 'env', 'PINNED'], origin: 'custom_env' },
    ]);
    expect(out.options.env.PINNED).toBe('[REDACTED]');
    const back = redactByOrigin(config(), [
      { path: ['options', 'env', 'PINNED'], origin: 'custom_env' },
      { path: ['options', 'env', 'PINNED'], origin: 'adapter' },
    ]);
    expect(back.options.env.PINNED).toBe('1');
  });

  it('still applies redactSecrets on top', () => {
    const out = redactByOrigin({ apiKey: 'abc', other: 'sk-abcdef', env: { GITHUB_TOKEN: 'x' } }, [
      { path: ['env', 'GITHUB_TOKEN'], origin: 'adapter' },
    ]);
    expect(out).toEqual({ apiKey: '[REDACTED]', other: '[REDACTED]', env: { GITHUB_TOKEN: '[REDACTED]' } });
  });

  it('works on a copy and ignores paths that do not exist', () => {
    const input = config();
    const snapshot = JSON.parse(JSON.stringify(input));
    const out = redactByOrigin(input, [
      ...origins,
      { path: ['options', 'env', 'MISSING'], origin: 'custom_env' },
      { path: ['nope', 'deeper', 'key'], origin: 'host_env' },
    ]);
    expect(input).toEqual(snapshot);
    expect(out).not.toBe(input);
    expect('MISSING' in out.options.env).toBe(false);
    expect('nope' in out).toBe(false);
  });

  it('never writes into objects redactSecrets passed through by reference (secret-looking MCP server name)', () => {
    const server = { command: 'npx', env: { PLAIN: 'mcp-env-value' }, headers: { 'X-Custom': 'mcp-header-value' } };
    const input = { options: { mcpServers: { 'my-token-srv': server } } };
    const out = redactByOrigin(input, [
      { path: ['options', 'mcpServers', 'my-token-srv', 'env'], origin: 'mcp_env' },
      { path: ['options', 'mcpServers', 'my-token-srv', 'headers'], origin: 'mcp_headers' },
    ]);
    expect(server.env).toEqual({ PLAIN: 'mcp-env-value' });
    expect(server.headers).toEqual({ 'X-Custom': 'mcp-header-value' });
    expect(input.options.mcpServers['my-token-srv']).toBe(server);
    expect(out.options.mcpServers['my-token-srv'].env).toEqual({ PLAIN: '[REDACTED]' });
    expect(out.options.mcpServers['my-token-srv'].headers).toEqual({ 'X-Custom': '[REDACTED]' });
    expect(out.options.mcpServers['my-token-srv'].command).toBe('npx');
  });

  it('leaves empty strings as they are (nothing to leak)', () => {
    const out = redactByOrigin({ env: { EMPTY: '' } }, [{ path: ['env', 'EMPTY'], origin: 'custom_env' }]);
    expect(out.env.EMPTY).toBe('');
  });
});
