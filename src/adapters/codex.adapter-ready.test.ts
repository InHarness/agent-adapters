// M14 redaction by origin on codex `adapter_ready.sdkConfig`.
//
// codex's sdkConfig is `{ codexOptions, threadOptions, resumeSessionId? }`.
// `codexOptions.apiKey` falls back to the host's OPENAI_API_KEY when the config
// names no `codex_apiKey`; that inherited value is `[REDACTED]` by origin,
// whatever its prefix. codex carries no custom_env values and no MCP env/headers
// (mcpServers is ignored). The options handed to `new Codex(...)` keep the key.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { UnifiedEvent } from '../types.js';
import { collectEvents } from '../utils.js';
import { createTestParams } from '../testing/helpers.js';

let capturedCodexOptions: Record<string, unknown> | null = null;

vi.mock('@openai/codex-sdk', () => {
  class FakeThread {
    async runStreamed(_prompt: string, _opts: unknown) {
      return { events: (async function* () {})() };
    }
  }
  class Codex {
    constructor(opts: Record<string, unknown>) {
      capturedCodexOptions = opts;
    }
    startThread(_opts: unknown) {
      return new FakeThread();
    }
    resumeThread(_id: string, _opts: unknown) {
      return new FakeThread();
    }
  }
  return { Codex };
});

let prevKey: string | undefined;

beforeEach(() => {
  capturedCodexOptions = null;
  prevKey = process.env.OPENAI_API_KEY;
  // No `sk-` prefix, so the value-prefix layer of redactSecrets does not fire.
  process.env.OPENAI_API_KEY = 'plain-host-value';
});

afterEach(() => {
  if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = prevKey;
});

type ReadyConfig = { codexOptions: { apiKey?: string; baseURL?: string }; threadOptions: Record<string, unknown> };

async function ready(architectureConfig?: Record<string, unknown>): Promise<ReadyConfig> {
  const { CodexAdapter } = await import('./codex.js');
  const events = await collectEvents(
    new CodexAdapter().execute(createTestParams(architectureConfig ? { architectureConfig } : {})),
  );
  const event = events.find(
    (e): e is Extract<UnifiedEvent, { type: 'adapter_ready' }> => e.type === 'adapter_ready',
  );
  expect(event, 'adapter_ready is emitted').toBeDefined();
  return event!.sdkConfig as unknown as ReadyConfig;
}

describe('codex adapter_ready — sdkConfig redacted by origin (M14)', () => {
  it('redacts an apiKey inherited from host OPENAI_API_KEY and keeps the key visible', async () => {
    const cfg = await ready();
    expect(cfg.codexOptions).toHaveProperty('apiKey');
    expect(cfg.codexOptions.apiKey).toBe('[REDACTED]');
  });

  it('hands the SDK the unredacted key', async () => {
    await ready();
    expect(capturedCodexOptions?.apiKey).toBe('plain-host-value');
  });

  it('leaves adapter-set values in clear', async () => {
    const cfg = await ready({ codex_baseUrl: 'https://example.test/v1' });
    expect(cfg.codexOptions.baseURL).toBe('https://example.test/v1');
    expect(cfg.threadOptions.approvalPolicy).toBe('never');
  });
});
