// M14 redaction by origin on gemini `adapter_ready.sdkConfig`.
//
// gemini's sdkConfig is the GeminiConfig params, whose `mcpServers` carries the
// MCPServerConfig instances built by mapMcpServersToGemini: stdio servers with
// their `env`, SSE/HTTP servers with their `headers`. Those values are
// consumer-supplied, so they are `[REDACTED]` whatever their key or value
// prefix, with their keys still visible. The params handed to `new Config(...)`
// are never touched: redaction works on a copy.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RuntimeExecuteParams, UnifiedEvent } from '../types.js';
import { collectEvents } from '../utils.js';
import { createTestParams } from '../testing/helpers.js';

/** The params the adapter handed to the SDK's `Config` constructor, last run. */
let capturedConfig: Record<string, unknown> | null = null;

vi.mock('@google/gemini-cli-core', () => {
  class Config {
    storage = { getProjectTempDir: () => '/tmp/gemini-adapter-ready-test' };
    constructor(params: Record<string, unknown>) {
      capturedConfig = params;
    }
    async initialize() {}
    async refreshAuth() {}
  }
  class GeminiClient {
    async initialize() {}
    async resumeChat() {}
  }
  class LegacyAgentSession {
    async *sendStream() {
      yield { id: 'evt-1', type: 'agent_end', streamId: 'stream-1', reason: 'completed' };
    }
    async abort() {}
  }
  // Same positional shape as gemini-cli-core's MCPServerConfig: constructor
  // parameter properties, so every field is an own property of the instance.
  class MCPServerConfig {
    constructor(
      readonly command?: string,
      readonly args?: string[],
      readonly env?: Record<string, string>,
      readonly cwd?: string,
      readonly url?: string,
      readonly httpUrl?: string,
      readonly headers?: Record<string, string>,
      readonly tcp?: string,
      readonly type?: string,
    ) {}
  }
  return {
    Config,
    GeminiClient,
    LegacyAgentSession,
    AuthType: { USE_GEMINI: 'gemini-api-key' },
    MCPServerConfig,
    MessageBusType: {},
    ToolConfirmationOutcome: {},
  };
});

beforeEach(() => {
  capturedConfig = null;
  process.env.GOOGLE_API_KEY ??= 'test-key';
});

type ServerView = {
  command?: string;
  url?: string;
  httpUrl?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
};
type ReadyConfig = { mcpServers?: Record<string, ServerView>; model?: string };

async function ready(extra: Partial<RuntimeExecuteParams>): Promise<ReadyConfig> {
  const { GeminiAdapter } = await import('./gemini.js');
  const events = await collectEvents(
    new GeminiAdapter().execute(createTestParams({ model: 'gemini-2.5-pro', cwd: '/work', ...extra })),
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
  events: { type: 'sse', url: 'https://sse.example', headers: { 'X-Custom': 'header-value' } },
  remote: { type: 'http', url: 'https://http.example', headers: { 'X-Tenant': 'tenant-42' } },
};

describe('gemini adapter_ready — sdkConfig redacted by origin (M14)', () => {
  it('redacts a stdio MCP server env value, whatever its key or prefix, and keeps its keys', async () => {
    const cfg = await ready({ mcpServers: MCP_SERVERS });
    expect(cfg.mcpServers?.tools.env).toEqual({ PLAIN_SETTING: '[REDACTED]', OTHER: '[REDACTED]' });
    expect(cfg.mcpServers?.tools.command).toBe('npx');
  });

  it('redacts SSE and HTTP MCP server header values and keeps their keys', async () => {
    const cfg = await ready({ mcpServers: MCP_SERVERS });
    expect(cfg.mcpServers?.events.headers).toEqual({ 'X-Custom': '[REDACTED]' });
    expect(cfg.mcpServers?.remote.headers).toEqual({ 'X-Tenant': '[REDACTED]' });
    expect(cfg.mcpServers?.events.url).toBe('https://sse.example');
    expect(cfg.mcpServers?.remote.httpUrl).toBe('https://http.example');
  });

  it('leaves adapter-set values in clear', async () => {
    const cfg = await ready({ mcpServers: MCP_SERVERS });
    expect(cfg.model).toBe('gemini-2.5-pro');
  });

  it('hands the SDK the unredacted MCPServerConfig instances and never mutates the input', async () => {
    const before = JSON.parse(JSON.stringify(MCP_SERVERS));
    const cfg = await ready({ mcpServers: MCP_SERVERS });
    const servers = capturedConfig?.mcpServers as Record<string, ServerView>;
    expect(servers.tools.env).toEqual({ PLAIN_SETTING: 'plain-value', OTHER: 'x' });
    expect(servers.events.headers).toEqual({ 'X-Custom': 'header-value' });
    expect(servers.remote.headers).toEqual({ 'X-Tenant': 'tenant-42' });
    expect(MCP_SERVERS).toEqual(before);
    expect(cfg.mcpServers?.tools.env?.PLAIN_SETTING).toBe('[REDACTED]');
  });

  it('redacts a server whose name looks like a secret key without touching the SDK copy', async () => {
    const cfg = await ready({
      mcpServers: { 'github-token': { command: 'gh-mcp', env: { PLAIN_SETTING: 'plain-value' } } },
    });
    expect(cfg.mcpServers?.['github-token'].env).toEqual({ PLAIN_SETTING: '[REDACTED]' });
    const servers = capturedConfig?.mcpServers as Record<string, ServerView>;
    expect(servers['github-token'].env).toEqual({ PLAIN_SETTING: 'plain-value' });
  });
});
