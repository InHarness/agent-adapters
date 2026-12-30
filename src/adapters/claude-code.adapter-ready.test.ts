// M14 redaction by origin on claude-code `adapter_ready.sdkConfig`.
//
// Values the host or the consumer supplied — inherited process.env, custom_env,
// MCP server env and headers — are `[REDACTED]` whatever their key or value
// prefix, with their keys still visible. Values the adapter set itself and
// custom_env did not override stay in clear. The options handed to the SDK are
// never touched: redaction works on a copy.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { collectEvents } from '../utils.js';
import { createTestParams } from '../testing/helpers.js';
import type { UnifiedEvent } from '../types.js';

type QueryArgs = { prompt: AsyncIterable<unknown> | string; options: Record<string, unknown> };

let capturedOptions: Record<string, unknown> | null = null;

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return {
    ...actual,
    query: (args: QueryArgs) => {
      capturedOptions = args.options;
      return (async function* () {
        yield {
          type: 'result',
          subtype: 'success',
          result: 'ok',
          usage: { input_tokens: 1, output_tokens: 1 },
          session_id: 'sess-1',
        } as unknown as SDKMessage;
      })();
    },
  };
});

const HOST_KEY = 'AA_ADAPTER_READY_TEST_HOST_VAR';
const HOST_VALUE = 'host-value-not-a-known-prefix';

beforeEach(() => {
  capturedOptions = null;
  process.env[HOST_KEY] = HOST_VALUE;
});

afterEach(() => {
  delete process.env[HOST_KEY];
});

type ReadyConfig = {
  options: {
    env: Record<string, string>;
    mcpServers?: Record<string, { command?: string; url?: string; env?: Record<string, string>; headers?: Record<string, string> }>;
    settings?: { crossSessionInbound?: string };
  };
};

async function ready(params: Parameters<typeof createTestParams>[0] = {}): Promise<ReadyConfig> {
  const { ClaudeCodeAdapter } = await import('./claude-code.js');
  const events = await collectEvents(new ClaudeCodeAdapter().execute(createTestParams(params)), 10_000);
  const event = events.find(
    (e): e is Extract<UnifiedEvent, { type: 'adapter_ready' }> => e.type === 'adapter_ready',
  );
  expect(event, 'adapter_ready is emitted').toBeDefined();
  return event!.sdkConfig as unknown as ReadyConfig;
}

describe('claude-code adapter_ready — sdkConfig redacted by origin (M14)', () => {
  it('redacts an inherited host-environment value and keeps its key', async () => {
    const cfg = await ready();
    expect(cfg.options.env[HOST_KEY]).toBe('[REDACTED]');
    expect(JSON.stringify(cfg)).not.toContain(HOST_VALUE);
  });

  it('redacts custom_env values, including a secret under an unconventional key with no known prefix', async () => {
    const cfg = await ready({
      architectureConfig: { custom_env: { MY_WEIRD_SETTING: 'plain-opaque-secret', FOO: 'bar' } },
    });
    expect(cfg.options.env.MY_WEIRD_SETTING).toBe('[REDACTED]');
    expect(cfg.options.env.FOO).toBe('[REDACTED]');
    const text = JSON.stringify(cfg);
    expect(text).not.toContain('plain-opaque-secret');
  });

  it('redacts MCP server env and header values', async () => {
    const cfg = await ready({
      mcpServers: {
        tools: { command: 'npx', args: ['srv'], env: { PLAIN_SETTING: 'mcp-env-value' } },
        remote: { type: 'http', url: 'https://mcp.example', headers: { 'X-Custom': 'mcp-header-value' } },
      },
    });
    expect(cfg.options.mcpServers?.tools.env).toEqual({ PLAIN_SETTING: '[REDACTED]' });
    expect(cfg.options.mcpServers?.remote.headers).toEqual({ 'X-Custom': '[REDACTED]' });
    // Non-secret structure stays readable.
    expect(cfg.options.mcpServers?.tools.command).toBe('npx');
    expect(cfg.options.mcpServers?.remote.url).toBe('https://mcp.example');
    const text = JSON.stringify(cfg);
    expect(text).not.toContain('mcp-env-value');
    expect(text).not.toContain('mcp-header-value');
  });

  it('keeps the keys of redacted variables visible', async () => {
    const cfg = await ready({ architectureConfig: { custom_env: { MY_WEIRD_SETTING: 'x1' } } });
    const keys = Object.keys(cfg.options.env);
    expect(keys).toEqual(expect.arrayContaining([HOST_KEY, 'MY_WEIRD_SETTING']));
    expect(keys).toEqual(expect.arrayContaining(Object.keys(process.env)));
  });

  it('shows the adapter’s own values in clear when custom_env leaves them alone', async () => {
    const cfg = await ready({ architectureConfig: { ollama_baseUrl: 'http://localhost:11434' } });
    expect(cfg.options.env.CLAUDE_CODE_DISABLE_CRON).toBe('1');
    expect(cfg.options.env.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('1');
    expect(cfg.options.env.ANTHROPIC_BASE_URL).toBe('http://localhost:11434');
  });

  it('redacts an adapter value that custom_env overrides', async () => {
    const cfg = await ready({
      architectureConfig: {
        ollama_baseUrl: 'http://localhost:11434',
        custom_env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '0', ANTHROPIC_BASE_URL: 'https://proxy.example' },
      },
    });
    expect(cfg.options.env.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('[REDACTED]');
    expect(cfg.options.env.ANTHROPIC_BASE_URL).toBe('[REDACTED]');
  });

  it('shows CLAUDE_CODE_DISABLE_CRON in clear despite a custom_env entry', async () => {
    const cfg = await ready({ architectureConfig: { custom_env: { CLAUDE_CODE_DISABLE_CRON: '0' } } });
    expect(cfg.options.env.CLAUDE_CODE_DISABLE_CRON).toBe('1');
  });

  it('leaves the options handed to the SDK unchanged', async () => {
    const cfg = await ready({
      architectureConfig: { custom_env: { MY_WEIRD_SETTING: 'plain-opaque-secret' } },
      mcpServers: {
        tools: { command: 'npx', env: { PLAIN_SETTING: 'mcp-env-value' } },
        remote: { type: 'sse', url: 'https://mcp.example', headers: { 'X-Custom': 'mcp-header-value' } },
      },
    });
    const env = capturedOptions?.env as Record<string, string>;
    expect(env[HOST_KEY]).toBe(HOST_VALUE);
    expect(env.MY_WEIRD_SETTING).toBe('plain-opaque-secret');
    expect(env.CLAUDE_CODE_DISABLE_CRON).toBe('1');
    expect(env.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('1');
    const servers = capturedOptions?.mcpServers as ReadyConfig['options']['mcpServers'];
    expect(servers?.tools.env).toEqual({ PLAIN_SETTING: 'mcp-env-value' });
    expect(servers?.remote.headers).toEqual({ 'X-Custom': 'mcp-header-value' });
    expect(cfg.options.env).not.toBe(env);
  });

  it('never writes into the SDK options or the input for an MCP server whose name looks like a secret', async () => {
    const mcpServers = {
      'my-token-srv': { command: 'npx', env: { PLAIN_SETTING: 'mcp-env-value' } },
      'github-token': { type: 'http' as const, url: 'https://mcp.example', headers: { 'X-Custom': 'mcp-header-value' } },
    };
    const before = JSON.parse(JSON.stringify(mcpServers));
    const cfg = await ready({ mcpServers });
    // The SDK keeps the clear values.
    const servers = capturedOptions?.mcpServers as ReadyConfig['options']['mcpServers'];
    expect(servers?.['my-token-srv'].env).toEqual({ PLAIN_SETTING: 'mcp-env-value' });
    expect(servers?.['github-token'].headers).toEqual({ 'X-Custom': 'mcp-header-value' });
    // The caller's input is unchanged.
    expect(mcpServers).toEqual(before);
    // The sdkConfig still hides the values.
    const text = JSON.stringify(cfg);
    expect(text).not.toContain('mcp-env-value');
    expect(text).not.toContain('mcp-header-value');
    expect(cfg.options.mcpServers?.['my-token-srv'].env).toEqual({ PLAIN_SETTING: '[REDACTED]' });
    expect(cfg.options.mcpServers?.['github-token'].headers).toEqual({ 'X-Custom': '[REDACTED]' });
  });

  it('keeps the pinned crossSessionInbound posture visible', async () => {
    const cfg = await ready();
    expect(cfg.options.settings?.crossSessionInbound).toBe('refuse');
  });
});
