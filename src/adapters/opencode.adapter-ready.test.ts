// M14 redaction by origin on opencode `adapter_ready.sdkConfig`.
//
// opencode's sdkConfig is `{ port, config }`, where `config.mcp` carries the
// stdio MCP servers with their `env`. Those values are consumer-supplied, so
// they are `[REDACTED]` whatever their key or value prefix, with their keys
// still visible. The config handed to `createOpencode(...)` is never touched:
// redaction works on a copy.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RuntimeExecuteParams, UnifiedEvent } from '../types.js';
import { collectEvents } from '../utils.js';
import { createTestParams } from '../testing/helpers.js';

/** The config the adapter handed to `createOpencode`, last run. */
let capturedConfig: Record<string, unknown> | null = null;

vi.mock('@opencode-ai/sdk', () => ({
  // Capture the config, then fail the server start so the run ends right after
  // adapter_ready with an init error — no session machinery is needed here.
  createOpencode: async (opts: { config: Record<string, unknown> }) => {
    capturedConfig = opts.config;
    throw new Error('server start stubbed out');
  },
}));

vi.mock('@opencode-ai/sdk/v2/client', () => ({
  createOpencodeClient: () => ({}),
}));

beforeEach(() => {
  capturedConfig = null;
  process.env.OPENROUTER_API_KEY ??= 'test-key';
});

type McpView = { command?: string; args?: string[]; env?: Record<string, string> };
type ReadyConfig = {
  port: number;
  config: {
    mcp?: Record<string, McpView>;
    agent?: { build?: { model?: string } };
    provider?: Record<string, { api?: string; baseURL?: string }>;
  };
};

async function ready(extra: Partial<RuntimeExecuteParams>): Promise<ReadyConfig> {
  const { OpencodeAdapter } = await import('./opencode.js');
  const events = await collectEvents(
    new OpencodeAdapter().execute(createTestParams({ model: 'openrouter/test/model', ...extra })),
    10_000,
  );
  const event = events.find(
    (e): e is Extract<UnifiedEvent, { type: 'adapter_ready' }> => e.type === 'adapter_ready',
  );
  expect(event, 'adapter_ready is emitted').toBeDefined();
  return event!.sdkConfig as unknown as ReadyConfig;
}

const MCP_SERVERS: RuntimeExecuteParams['mcpServers'] = {
  tools: { command: 'npx', args: ['tools-server'], env: { PLAIN_SETTING: 'plain-value', OTHER: 'x' } },
};

describe('opencode adapter_ready — sdkConfig redacted by origin (M14)', () => {
  it('redacts a stdio MCP server env value, whatever its key or prefix, and keeps its keys', async () => {
    const cfg = await ready({ mcpServers: MCP_SERVERS });
    expect(cfg.config.mcp?.tools.env).toEqual({ PLAIN_SETTING: '[REDACTED]', OTHER: '[REDACTED]' });
    expect(cfg.config.mcp?.tools.command).toBe('npx');
    expect(cfg.config.mcp?.tools.args).toEqual(['tools-server']);
  });

  it('leaves adapter-set values in clear', async () => {
    const cfg = await ready({ mcpServers: MCP_SERVERS });
    expect(typeof cfg.port).toBe('number');
    expect(cfg.config.agent?.build?.model).toBe('openrouter/test/model');
  });

  it('hands the server the unredacted env and never mutates the input', async () => {
    const before = JSON.parse(JSON.stringify(MCP_SERVERS));
    const cfg = await ready({ mcpServers: MCP_SERVERS });
    const mcp = capturedConfig?.mcp as Record<string, McpView>;
    expect(mcp.tools.env).toEqual({ PLAIN_SETTING: 'plain-value', OTHER: 'x' });
    expect(MCP_SERVERS).toEqual(before);
    expect(cfg.config.mcp?.tools.env?.PLAIN_SETTING).toBe('[REDACTED]');
  });

  it('redacts a server whose name looks like a secret key without touching the server copy', async () => {
    const cfg = await ready({
      mcpServers: { 'github-token': { command: 'gh-mcp', env: { PLAIN_SETTING: 'plain-value' } } },
    });
    expect(cfg.config.mcp?.['github-token'].env).toEqual({ PLAIN_SETTING: '[REDACTED]' });
    const mcp = capturedConfig?.mcp as Record<string, McpView>;
    expect(mcp['github-token'].env).toEqual({ PLAIN_SETTING: 'plain-value' });
  });

  it('redacts an apiKey inherited from OPENROUTER_API_KEY, whatever its prefix, and keeps its key', async () => {
    const saved = process.env.OPENROUTER_API_KEY;
    process.env.OPENROUTER_API_KEY = 'plain-host-key-without-prefix';
    try {
      const cfg = await ready({});
      expect(cfg.config.provider?.openrouter).toHaveProperty('api', '[REDACTED]');
      const provider = capturedConfig?.provider as Record<string, { api?: string }>;
      expect(provider.openrouter.api).toBe('plain-host-key-without-prefix');
    } finally {
      if (saved === undefined) delete process.env.OPENROUTER_API_KEY;
      else process.env.OPENROUTER_API_KEY = saved;
    }
  });
});
