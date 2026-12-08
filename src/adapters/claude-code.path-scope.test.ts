// Unit tests: claude-code maps RuntimeExecuteParams.allowedPaths/disallowedPaths
// onto the SDK Options, and surfaces the runtime gate strength on `adapter_ready`.
//
// Mocks @anthropic-ai/claude-agent-sdk's `query` to capture the built `options`.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { collectEvents } from '../utils.js';
import { createTestParams } from '../testing/helpers.js';
import { detectOsSandbox } from '../path-scope.js';

let capturedOptions: Record<string, unknown> | null = null;

function successResult(): SDKMessage {
  return {
    type: 'result',
    subtype: 'success',
    result: 'ok',
    usage: { input_tokens: 10, output_tokens: 5 },
    session_id: 'sess-1',
  } as unknown as SDKMessage;
}

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return {
    ...actual,
    query: ({ options }: { options: Record<string, unknown> }) => {
      capturedOptions = options;
      return (async function* () {
        yield successResult();
      })();
    },
  };
});

beforeEach(() => {
  capturedOptions = null;
});

async function importAdapter() {
  const { ClaudeCodeAdapter } = await import('./claude-code.js');
  return ClaudeCodeAdapter;
}

describe('claude-code path scoping', () => {
  it('under a soft gate: default-deny dontAsk + allow-confinement over cwd ∪ allowedPaths + Read/Edit/Write deny', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    const adapter = new ClaudeCodeAdapter();
    await collectEvents(
      adapter.execute(
        createTestParams({
          cwd: '/work',
          allowedPaths: ['/work/a'],
          disallowedPaths: ['/work/a/secret'],
        }),
      ),
    );

    // bypassPermissions is dropped for a default-deny mode — a bare deny under
    // bypassPermissions never fired (the bug this fixes).
    expect(capturedOptions?.permissionMode).toBe('dontAsk');
    expect(capturedOptions?.allowDangerouslySkipPermissions).toBeUndefined();

    // allowedPaths still widen reach so the ceiling dirs are addressable.
    expect(capturedOptions?.additionalDirectories).toEqual(['/work/a']);

    // Config-discovery containment: the global `~/.claude` ('user') tier is excluded.
    expect(capturedOptions?.settingSources).toEqual(['project', 'local']);

    const perms = (
      capturedOptions?.settings as { permissions?: { allow?: string[]; deny?: string[] } } | undefined
    )?.permissions;

    // Allow-confinement over cwd ∪ allowedPaths, covering Read/Edit/Write.
    expect(perms?.allow).toEqual([
      'Read(/work/**)',
      'Edit(/work/**)',
      'Write(/work/**)',
      'Read(/work/a/**)',
      'Edit(/work/a/**)',
      'Write(/work/a/**)',
    ]);

    // Deny for disallowedPaths now also covers Write (a new file could be created).
    expect(perms?.deny).toEqual([
      'Read(/work/a/secret/**)',
      'Edit(/work/a/secret/**)',
      'Write(/work/a/secret/**)',
    ]);
  });

  it('without path-scope: keeps bypassPermissions and sets no confinement settings', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    const adapter = new ClaudeCodeAdapter();
    await collectEvents(adapter.execute(createTestParams({ cwd: '/work' })));
    expect(capturedOptions?.permissionMode).toBe('bypassPermissions');
    expect(capturedOptions?.allowDangerouslySkipPermissions).toBe(true);
    // Only the cross-session pin (M14) — no confinement rules.
    expect(capturedOptions?.settings).toEqual({ crossSessionInbound: 'refuse' });
    expect(capturedOptions?.settingSources).toBeUndefined();
    expect(capturedOptions?.additionalDirectories).toBeUndefined();
  });

  it('surfaces the resolved gate on adapter_ready (soft by default, no OS sandbox opt-in)', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    const adapter = new ClaudeCodeAdapter();
    const events = await collectEvents(
      adapter.execute(createTestParams({ allowedPaths: ['/work/a'] })),
    );
    const ready = events.find((e) => e.type === 'adapter_ready') as
      | { pathScope?: { requested: boolean; strength: string } }
      | undefined;
    expect(ready?.pathScope?.requested).toBe(true);
    expect(ready?.pathScope?.strength).toBe('soft');
    // No opt-in sandbox config → the SDK sandbox is not engaged.
    expect(capturedOptions?.sandbox).toBeUndefined();
  });

  it('claude_sandbox.enabled engages the OS sandbox when available, else degrades hard→soft with a warning', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    const adapter = new ClaudeCodeAdapter();
    const events = await collectEvents(
      adapter.execute(
        createTestParams({
          allowedPaths: ['/work/a'],
          disallowedPaths: ['/work/a/secret'],
          architectureConfig: { claude_sandbox: { enabled: true } },
        }),
      ),
    );
    const ready = events.find((e) => e.type === 'adapter_ready') as
      | { pathScope?: { strength: string } }
      | undefined;
    const downgradeWarning = events.find(
      (e) => e.type === 'warning' && /degraded hard→soft/.test((e as { message: string }).message),
    );

    if (detectOsSandbox()) {
      expect(ready?.pathScope?.strength).toBe('hard');
      const fs = (capturedOptions?.sandbox as { filesystem?: { allowWrite?: string[] } } | undefined)
        ?.filesystem;
      expect(fs?.allowWrite).toContain('/work/a');
      expect(downgradeWarning).toBeUndefined();
    } else {
      expect(ready?.pathScope?.strength).toBe('soft');
      expect(capturedOptions?.sandbox).toBeUndefined();
      expect(downgradeWarning).toBeDefined();
    }
  });
  // M04/M15/A01 — soft path-scope must not withhold the consumer's MCP servers.
  // `dontAsk` refuses anything not pre-approved, so each supplied server gets one
  // per-server allow rule, named by the identifier the CLI gives its tools.
  describe('consumer MCP servers under soft path-scope', () => {
    const stdio = (command: string) => ({ type: 'stdio' as const, command });

    function allowRules(): string[] {
      return (
        (capturedOptions?.settings as { permissions?: { allow?: string[] } } | undefined)?.permissions
          ?.allow ?? []
      );
    }

    it('pre-approves every supplied server with a normalized per-server `mcp__<name>__*` rule', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({
            cwd: '/work',
            allowedPaths: ['/work/a'],
            mcpServers: { a: stdio('a'), 'my.server': stdio('b'), x__y: stdio('c') },
          }),
        ),
      );
      expect(capturedOptions?.permissionMode).toBe('dontAsk');
      const allow = allowRules();
      expect(allow).toContain('mcp__a__*');
      expect(allow).toContain('mcp__my_server__*');
      expect(allow).toContain('mcp__x__y__*');
      // The file rules are still there, unchanged.
      expect(allow).toContain('Read(/work/**)');
    });

    it('never emits a server-less wildcard rule', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({ allowedPaths: ['/work/a'], mcpServers: { a: stdio('a') } }),
        ),
      );
      expect(allowRules()).not.toContain('mcp__*');
      expect(allowRules().every((r) => r !== 'mcp__*' && !/^mcp__\*/.test(r))).toBe(true);
    });

    it('without path-scope: MCP servers get no permission rule — settings stay the cross-session pin only', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      await collectEvents(
        new ClaudeCodeAdapter().execute(createTestParams({ cwd: '/work', mcpServers: { a: stdio('a') } })),
      );
      expect(capturedOptions?.permissionMode).toBe('bypassPermissions');
      expect(capturedOptions?.settings).toEqual({ crossSessionInbound: 'refuse' });
    });

    it('leaves the disallowedPaths deny rules unchanged and keeps the cross-session pin merged in', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({
            cwd: '/work',
            allowedPaths: ['/work/a'],
            disallowedPaths: ['/work/a/secret'],
            mcpServers: { a: stdio('a') },
          }),
        ),
      );
      const settings = capturedOptions?.settings as
        | { permissions?: { allow?: string[]; deny?: string[] }; crossSessionInbound?: string }
        | undefined;
      expect(settings?.crossSessionInbound).toBe('refuse');
      expect(settings?.permissions?.allow).toEqual([
        'Read(/work/**)',
        'Edit(/work/**)',
        'Write(/work/**)',
        'Read(/work/a/**)',
        'Edit(/work/a/**)',
        'Write(/work/a/**)',
        'mcp__a__*',
      ]);
      expect(settings?.permissions?.deny).toEqual([
        'Read(/work/a/secret/**)',
        'Edit(/work/a/secret/**)',
        'Write(/work/a/secret/**)',
      ]);
      // Never the bare server name — the CLI splits on `__`.
      expect(settings?.permissions?.allow).not.toContain('mcp__a');
    });

    it('under the hard OS gate: keeps bypassPermissions and writes no MCP permission rule', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({
            allowedPaths: ['/work/a'],
            mcpServers: { a: stdio('a') },
            architectureConfig: { claude_sandbox: { enabled: true } },
          }),
        ),
      );
      if (detectOsSandbox()) {
        expect(capturedOptions?.permissionMode).toBe('bypassPermissions');
        expect(capturedOptions?.settings).toEqual({ crossSessionInbound: 'refuse' });
      } else {
        // No OS sandbox on this host → degraded to soft: the MCP rule is there.
        expect(capturedOptions?.permissionMode).toBe('dontAsk');
        expect(allowRules()).toContain('mcp__a__*');
      }
    });

    it('an M18 file-read deny drops the Read rule but keeps the MCP rules', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({
            cwd: '/work',
            allowedPaths: ['/work/a'],
            disallowedToolGroups: ['file-read'],
            mcpServers: { a: stdio('a') },
          }),
        ),
      );
      const allow = allowRules();
      expect(allow).toContain('mcp__a__*');
      expect(allow.some((r) => r.startsWith('Read('))).toBe(false);
      // Only the file-read group is gone: the file-write rules stay.
      expect(allow).toContain('Edit(/work/**)');
      expect(allow).toContain('Write(/work/a/**)');
    });

    // M18 × M15: the deny is applied last and is never re-widened — neither by a
    // path-scope allow rule nor by `autoApproveTools` — and an MCP filesystem
    // server stays fully usable under a file-read + file-write deny.
    it('file-read + file-write deny: no file rule, MCP rule kept, deny on tools/disallowedTools only', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({
            cwd: '/work',
            allowedPaths: ['/work/a'],
            disallowedToolGroups: ['file-read', 'file-write'],
            mcpServers: { fs: stdio('fs') },
            autoApproveTools: ['Read', 'Write', 'Edit', 'mcp__fs__read_file'],
          }),
        ),
      );
      expect(capturedOptions?.permissionMode).toBe('dontAsk');
      // The MCP filesystem server is registered and pre-approved; no file built-in
      // gets an allow rule, and the MCP rule names no built-in.
      expect(Object.keys((capturedOptions?.mcpServers as Record<string, unknown>) ?? {})).toEqual(['fs']);
      expect(allowRules()).toEqual(['mcp__fs__*']);

      // The deny rides `options.tools` + `options.disallowedTools`, never the
      // settings permission rules.
      const tools = capturedOptions?.tools as string[];
      const disallowed = capturedOptions?.disallowedTools as string[];
      for (const t of ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'MultiEdit']) {
        expect(tools).not.toContain(t);
        expect(disallowed).toContain(t);
      }
      expect(disallowed.some((t) => t.startsWith('mcp__'))).toBe(false);
      const deny =
        (capturedOptions?.settings as { permissions?: { deny?: string[] } } | undefined)?.permissions?.deny ??
        [];
      expect(deny).toEqual([]);

      // autoApproveTools cannot re-widen the deny; the MCP tool passes through.
      expect(capturedOptions?.allowedTools).toEqual(['mcp__fs__read_file']);
    });

    it('a server keyed `workspace` is not registered, warns once, and gets no rule', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      const events = await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({
            allowedPaths: ['/work/a'],
            mcpServers: { workspace: stdio('w'), a: stdio('a') },
          }),
        ),
      );
      expect(Object.keys((capturedOptions?.mcpServers as Record<string, unknown>) ?? {})).toEqual(['a']);
      const warnings = events.filter(
        (e) => e.type === 'warning' && /"workspace"/.test((e as { message: string }).message),
      );
      expect(warnings).toHaveLength(1);
      expect(allowRules()).not.toContain('mcp__workspace__*');
      expect(allowRules()).toContain('mcp__a__*');
    });

    it('the `workspace` reservation applies outside path-scope too', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      const events = await collectEvents(
        new ClaudeCodeAdapter().execute(createTestParams({ mcpServers: { workspace: stdio('w') } })),
      );
      expect(capturedOptions?.mcpServers).toBeUndefined();
      expect(events.filter((e) => e.type === 'warning' && /"workspace"/.test((e as { message: string }).message))).toHaveLength(1);
    });
  });
});
