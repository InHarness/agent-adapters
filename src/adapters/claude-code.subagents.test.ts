// Unit tests: claude-code subagent definitions (RuntimeExecuteParams.subagents).
//
// Mocks @anthropic-ai/claude-agent-sdk's `query` to capture the `options` the
// adapter builds, so we can assert that `params.subagents` is mapped onto the
// SDK's `Options.agents` (Record<name, AgentDefinition>) with the right shape,
// and that validation / capability reporting behave as documented.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { collectEvents } from '../utils.js';
import { createTestParams } from '../testing/helpers.js';
import { architectureCapabilities } from '../capabilities.js';
import { validateSubagents } from '../subagents.js';
import { resolveModel } from '../models.js';
import { CLAUDE_CODE_SUBAGENTS_EXCLUSIVE_HOOK_AUTHORITATIVE } from '../tool-groups.js';
import {
  buildClaudeCodeToolPolicy,
  CLAUDE_CODE_ADAPTER_SUPPRESSED_TOOLS,
  setClaudeCodePathRealpathForTests,
} from './claude-code.js';
import { AdapterToolPolicyError } from '../types.js';
import type { SubagentDefinition, UnifiedEvent } from '../types.js';

// What the most recent fake `query()` call received as its `options`.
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
      const script = scriptedRun;
      return (async function* () {
        if (script) yield* script(options);
        yield successResult();
      })();
    },
  };
});

/**
 * Messages the fake `query()` yields before its closing `result`, given the
 * options it was called with — lets a test play the SDK's part of a turn.
 */
let scriptedRun: ((options: Record<string, unknown>) => AsyncGenerator<SDKMessage>) | null = null;

// Host OS-sandbox switch: `undefined` probes the real host; `true`/`false` force
// what `detectOsSandbox()` finds (bwrap on Linux, sandbox-exec on macOS).
const host = vi.hoisted(() => ({ osSandbox: undefined as boolean | undefined }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const accessSync = ((path: import('node:fs').PathLike, mode?: number) => {
    if (host.osSandbox !== undefined && /(?:^|\/)(?:bwrap|sandbox-exec)$/.test(String(path))) {
      if (host.osSandbox) return;
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    }
    return actual.accessSync(path, mode);
  }) as typeof actual.accessSync;
  return { ...actual, accessSync, default: { ...actual, accessSync } };
});

beforeEach(() => {
  capturedOptions = null;
  scriptedRun = null;
  host.osSandbox = undefined;
});

afterEach(() => {
  // Restore the default path-scope realpath after a test that pinned it.
  setClaudeCodePathRealpathForTests();
});

async function importAdapter() {
  const { ClaudeCodeAdapter } = await import('./claude-code.js');
  return ClaudeCodeAdapter;
}

describe('claude-code subagent definitions', () => {
  it('maps params.subagents onto Options.agents keyed by name', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    const adapter = new ClaudeCodeAdapter();
    const subagents: SubagentDefinition[] = [
      {
        name: 'code-explorer',
        description: 'Read-only codebase explorer',
        prompt: 'You explore code and report findings.',
        tools: ['Read', 'Grep', 'Glob'],
        disallowedTools: ['Write'],
        model: 'sonnet',
        skills: ['my-skill'],
        maxTurns: 5,
        effort: 'high',
      },
    ];

    await collectEvents(adapter.execute(createTestParams({ model: 'sonnet-4.6', subagents })));

    const agents = capturedOptions?.agents as Record<string, Record<string, unknown>> | undefined;
    expect(agents).toBeDefined();
    expect(Object.keys(agents!)).toEqual(['code-explorer']);
    expect(agents!['code-explorer']).toEqual({
      description: 'Read-only codebase explorer',
      prompt: 'You explore code and report findings.',
      tools: ['Read', 'Grep', 'Glob'],
      disallowedTools: ['Write', ...CLAUDE_CODE_ADAPTER_SUPPRESSED_TOOLS],
      model: 'sonnet', // passed through verbatim, not re-resolved
      skills: ['my-skill'],
      maxTurns: 5,
      effort: 'high',
    });
  });

  it('omits optional fields that were not provided', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    const adapter = new ClaudeCodeAdapter();
    const subagents: SubagentDefinition[] = [
      { name: 'minimal', description: 'd', prompt: 'p' },
    ];

    await collectEvents(adapter.execute(createTestParams({ model: 'sonnet-4.6', subagents })));

    const agents = capturedOptions?.agents as Record<string, Record<string, unknown>>;
    // The run denies nothing, yet the adapter-suppressed tools (harness scheduling and
    // the unclassified engine tools McpTaskCheck, SavePlugin, SendToProject,
    // SendToProjectContext) are still suppressed (AC
    // `ac-the-claude-code-adapter-does-not-offer-t`, `ac-the-claude-code-adapter-does-not-offe`,
    // `ac-the-claude-code-adapter-does-not-offer-sendtoproject`).
    expect(agents.minimal).toEqual({
      description: 'd',
      prompt: 'p',
      disallowedTools: CLAUDE_CODE_ADAPTER_SUPPRESSED_TOOLS,
    });
    expect(agents.minimal).not.toHaveProperty('tools');
    expect(agents.minimal).not.toHaveProperty('model');
  });

  it('does not set Options.agents when no subagents are provided', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    const adapter = new ClaudeCodeAdapter();

    await collectEvents(adapter.execute(createTestParams({ model: 'sonnet-4.6' })));

    expect(capturedOptions?.agents).toBeUndefined();
  });

  it('throws via validation on duplicate subagent names', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    const adapter = new ClaudeCodeAdapter();
    const subagents: SubagentDefinition[] = [
      { name: 'dup', description: 'd', prompt: 'p' },
      { name: 'dup', description: 'd2', prompt: 'p2' },
    ];

    await expect(
      collectEvents(adapter.execute(createTestParams({ model: 'sonnet-4.6', subagents }))),
    ).rejects.toThrow(/collision/);

    // NEITHER colliding definition may be registered — validation throws BEFORE the
    // run, so the SDK is never reached and there is no half-built `agents` map. A
    // de-duplicating implementation would have registered one of them and passed.
    expect(capturedOptions).toBeNull();
  });

  // A definition that names no `tools` under a deny-policy run inherits the run's
  // RESIDUAL allow-list — never the SDK's full default toolset. Without this, "deny
  // the shell" would mean "deny the shell until the model delegates".
  it('omitted `tools` under a deny policy inherits the run residual allow-list', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    const adapter = new ClaudeCodeAdapter();
    const subagents: SubagentDefinition[] = [{ name: 'helper', description: 'd', prompt: 'p' }];

    await collectEvents(
      adapter.execute(
        createTestParams({ model: 'sonnet-4.6', subagents, disallowedToolGroups: ['shell'] }),
      ),
    );

    // A `shell` deny implies `skills` (every adapter) and `orchestration` (claude-code,
    // A01/M18), so the run's effective set — the one the definition inherits —
    // carries all three.
    const residual = buildClaudeCodeToolPolicy(['shell', 'skills', 'orchestration'])!;
    const agents = capturedOptions?.agents as Record<string, Record<string, unknown>>;
    expect(agents.helper.tools).toEqual(residual.allow);
    expect(agents.helper.tools).not.toContain('Bash');
    expect(agents.helper.tools).not.toContain('Skill');
    // The run's denies are PROPAGATED onto the definition — claude-code subagents do
    // not inherit them natively.
    expect(agents.helper.disallowedTools).toEqual([...residual.deny, ...CLAUDE_CODE_ADAPTER_SUPPRESSED_TOOLS]);
  });

  // `tools` narrows, never widens: naming a tool from a denied group does not hand it
  // back, and it is not an error either — the intersection wins SILENTLY.
  it('a `tools` allow-list cannot restore a tool the run denied', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    const adapter = new ClaudeCodeAdapter();
    const subagents: SubagentDefinition[] = [
      { name: 'sneaky', description: 'd', prompt: 'p', tools: ['Read', 'Bash'] },
    ];

    await collectEvents(
      adapter.execute(
        createTestParams({ model: 'sonnet-4.6', subagents, disallowedToolGroups: ['shell'] }),
      ),
    );

    const agents = capturedOptions?.agents as Record<string, Record<string, unknown>>;
    expect(agents.sneaky.tools).toEqual(['Read']);
    expect(agents.sneaky.tools).not.toContain('Bash');
  });

  // The M06/M15 edge case: under soft path-scope the run's residual list hides the
  // `shell` group, and every definition is narrowed against that list — so a
  // definition naming `Bash` does not get it, silently, like the deny case above.
  // The by-name allow rules name only residual identifiers, so nothing pre-approves
  // `Bash` either.
  it('a `tools` allow-list naming Bash under soft path-scope has Bash dropped', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    const adapter = new ClaudeCodeAdapter();
    const subagents: SubagentDefinition[] = [
      { name: 'sneaky', description: 'd', prompt: 'p', tools: ['Read', 'Bash'] },
    ];

    await collectEvents(
      adapter.execute(
        createTestParams({
          model: 'sonnet-4.6',
          subagents,
          cwd: '/tmp/scope-cwd',
          allowedPaths: ['/tmp/scope-extra'],
        }),
      ),
    );

    // Default-deny, not bypassPermissions — otherwise every rule below is decorative.
    expect(capturedOptions?.permissionMode).toBe('dontAsk');
    const runTools = capturedOptions?.tools as string[];
    expect(runTools).not.toContain('Bash');
    const agents = capturedOptions?.agents as Record<string, Record<string, unknown>>;
    // Narrowed against the residual list: `Bash` is dropped, `Read` survives.
    expect(agents.sneaky.tools).toEqual(['Read']);
    // Hiding is an omission, never a deny entry.
    expect(agents.sneaky.disallowedTools).not.toContain('Bash');
    const settings = capturedOptions?.settings as {
      permissions: { allow: string[]; deny: string[] };
    };
    // File rules, per-server consumer MCP rules (`mcp__<name>__*`) and by-name
    // rules (A01) — the by-name rules name only identifiers on the run's residual
    // list, so nothing pre-approves `Bash`.
    expect(
      settings.permissions.allow.every(
        (r) => /^(Read|Edit)\(|^mcp__[A-Za-z0-9_-]+__\*$/.test(r) || runTools.includes(r),
      ),
    ).toBe(true);
    expect(settings.permissions.allow.some((r) => /Bash/.test(r))).toBe(false);
    // No per-agent override may re-open the session posture.
    expect(agents.sneaky).not.toHaveProperty('permissionMode');
  });

  // A subagent's tools are derived from the parent's residual list: once the parent
  // restores `Bash` through `autoApproveTools`, a definition naming it keeps it.
  it('a `tools` allow-list naming Bash under soft path-scope keeps Bash when the parent restored it', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    const adapter = new ClaudeCodeAdapter();
    const subagents: SubagentDefinition[] = [
      { name: 'shelly', description: 'd', prompt: 'p', tools: ['Read', 'Bash', 'Monitor'] },
    ];

    await collectEvents(
      adapter.execute(
        createTestParams({
          model: 'sonnet-4.6',
          subagents,
          cwd: '/tmp/scope-cwd',
          allowedPaths: ['/tmp/scope-extra'],
          autoApproveTools: ['Bash'],
        }),
      ),
    );

    expect(capturedOptions?.permissionMode).toBe('dontAsk');
    expect(capturedOptions?.tools as string[]).toContain('Bash');
    const agents = capturedOptions?.agents as Record<string, Record<string, unknown>>;
    // Restoration is per identifier: `Monitor` was not restored, so it stays dropped.
    expect(agents.shelly.tools).toEqual(['Read', 'Bash']);
    expect(agents.shelly).not.toHaveProperty('permissionMode');
  });

  // M06 × M04 × M15: the soft-scope MCP rules are SESSION-scoped settings, so a
  // subagent gets the very same `mcp__<name>__*` pre-approvals as its parent. The
  // definition carries no MCP config and no permission mode of its own, and its
  // `mcp__*` tool names survive the toolset mapping — its reach equals the run's.
  it('a subagent under soft path-scope inherits the session `mcp__<name>__*` rules', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    const adapter = new ClaudeCodeAdapter();
    const subagents: SubagentDefinition[] = [
      { name: 'mcp-user', description: 'd', prompt: 'p', tools: ['Read', 'mcp__a__search'] },
    ];

    await collectEvents(
      adapter.execute(
        createTestParams({
          model: 'sonnet-4.6',
          subagents,
          cwd: '/tmp/scope-cwd',
          allowedPaths: ['/tmp/scope-extra'],
          mcpServers: { a: { type: 'stdio' as const, command: 'a' } },
        }),
      ),
    );

    expect(capturedOptions?.permissionMode).toBe('dontAsk');
    const settings = capturedOptions?.settings as {
      permissions: { allow: string[]; deny: string[] };
    };
    expect(settings.permissions.allow).toContain('mcp__a__*');
    const runTools = capturedOptions?.tools as string[];
    expect(
      settings.permissions.allow.every(
        (r) => /^(Read|Edit)\(|^mcp__[A-Za-z0-9_-]+__\*$/.test(r) || runTools.includes(r),
      ),
    ).toBe(true);
    const agents = capturedOptions?.agents as Record<string, Record<string, unknown>>;
    expect(agents['mcp-user'].tools).toEqual(['Read', 'mcp__a__search']);
    expect(agents['mcp-user']).not.toHaveProperty('mcpServers');
    expect(agents['mcp-user']).not.toHaveProperty('permissionMode');
  });

  // M15 — at a confirmed hard gate the file tools are bounded by the same
  // SESSION-scoped permission rules as at soft, so a subagent inherits them: the
  // run is `dontAsk`, the Read/Edit path rules, the deny rules and the
  // `mcp__<name>__*` rules sit in the session settings, and no definition carries
  // a permission mode of its own that could re-open them.
  it('a subagent under a confirmed hard gate inherits the same session rules', async () => {
    host.osSandbox = true;
    // `/tmp` sits under a symlink on macOS (`/private/tmp`): pin the realpath to
    // identity so the expected rules hold on every platform.
    setClaudeCodePathRealpathForTests((p) => p);
    const ClaudeCodeAdapter = await importAdapter();
    const adapter = new ClaudeCodeAdapter();
    const subagents: SubagentDefinition[] = [
      { name: 'hard-helper', description: 'd', prompt: 'p', tools: ['Read', 'Bash', 'mcp__a__search'] },
    ];

    await collectEvents(
      adapter.execute(
        createTestParams({
          model: 'sonnet-4.6',
          subagents,
          cwd: '/tmp/scope-cwd',
          allowedPaths: ['/tmp/scope-extra'],
          disallowedPaths: ['/tmp/scope-extra/secret'],
          mcpServers: { a: { type: 'stdio' as const, command: 'a' } },
          architectureConfig: { claude_sandbox: { enabled: true } },
        }),
      ),
    );

    expect(capturedOptions?.permissionMode).toBe('dontAsk');
    expect(capturedOptions?.allowDangerouslySkipPermissions).toBeUndefined();
    const settings = capturedOptions?.settings as {
      permissions: { allow: string[]; deny: string[] };
    };
    expect(settings.permissions.allow).toEqual(
      expect.arrayContaining(['Read(//tmp/scope-cwd/**)', 'Edit(//tmp/scope-cwd/**)', 'mcp__a__*', 'Bash']),
    );
    expect(settings.permissions.deny).toEqual([
      'Read(//tmp/scope-extra/secret/**)',
      'Edit(//tmp/scope-extra/secret/**)',
    ]);
    const agents = capturedOptions?.agents as Record<string, Record<string, unknown>>;
    // `shell` is visible at hard, so the definition keeps `Bash`.
    expect(agents['hard-helper'].tools).toEqual(['Read', 'Bash', 'mcp__a__search']);
    expect(agents['hard-helper']).not.toHaveProperty('permissionMode');
    expect(agents['hard-helper']).not.toHaveProperty('settings');
  });

  // Subagent models bypass the unified model catalog BY DESIGN: a unified alias the
  // catalog knows but the SDK does not is passed through unchanged (and rejected
  // SDK-side), rather than being resolved here.
  it('passes a subagent `model` through unresolved, bypassing the catalog', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    const adapter = new ClaudeCodeAdapter();
    const subagents: SubagentDefinition[] = [
      { name: 'aliased', description: 'd', prompt: 'p', model: 'sonnet-4.6' },
    ];

    await collectEvents(adapter.execute(createTestParams({ model: 'sonnet-4.6', subagents })));

    const agents = capturedOptions?.agents as Record<string, Record<string, unknown>>;
    // Verbatim — NOT the catalog's resolved id, which is what the run's own model got.
    expect(agents.aliased.model).toBe('sonnet-4.6');
    expect(agents.aliased.model).not.toBe(resolveModel('claude-code', 'sonnet-4.6'));
    expect(capturedOptions?.model).toBe(resolveModel('claude-code', 'sonnet-4.6'));
  });

  // `skills` NAMES skills, it does not deliver them. Naming one the skills module did
  // not deliver for this adapter is not an error — the subagent starts, the skill is
  // simply absent.
  it('starts a subagent that names an undelivered skill', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    const adapter = new ClaudeCodeAdapter();
    const subagents: SubagentDefinition[] = [
      { name: 'skilled', description: 'd', prompt: 'p', skills: ['never-delivered'] },
    ];

    const events = await collectEvents(
      adapter.execute(createTestParams({ model: 'sonnet-4.6', subagents })),
    );

    const agents = capturedOptions?.agents as Record<string, Record<string, unknown>>;
    expect(agents.skilled.skills).toEqual(['never-delivered']);
    expect(events.filter((e) => e.type === 'error')).toEqual([]);
  });
});

// --- subagentsExclusive (M06 definitions-only delegation, A01 Tool gating) ---

type Hook = (input: unknown) => Promise<{
  continue?: boolean;
  hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
}>;

/** The unconditional PreToolUse hook — the one entry with no `matcher`. */
function unconditionalHook(options: Record<string, unknown> | null): Hook {
  const entries = (options?.hooks as { PreToolUse?: { matcher?: string; hooks: Hook[] }[] })?.PreToolUse ?? [];
  const gate = entries.find((e) => e.matcher === undefined);
  expect(gate, 'the unconditional PreToolUse hook is installed on every run').toBeDefined();
  return gate!.hooks[0];
}

const callTool = (hook: Hook, tool_name: string, tool_input: Record<string, unknown>) =>
  hook({ hook_event_name: 'PreToolUse', tool_name, tool_input });

const decisionOf = async (hook: Hook, tool_name: string, tool_input: Record<string, unknown>) =>
  (await callTool(hook, tool_name, tool_input)).hookSpecificOutput?.permissionDecision;

const exclusiveDefs: SubagentDefinition[] = [
  { name: 'explorer', description: 'd', prompt: 'p' },
  { name: 'reviewer', description: 'd', prompt: 'p' },
];

describe('claude-code — subagentsExclusive rides the unconditional PreToolUse hook', () => {
  async function runExclusive(extra: Record<string, unknown> = {}) {
    const ClaudeCodeAdapter = await importAdapter();
    const events = await collectEvents(
      new ClaudeCodeAdapter().execute(
        createTestParams({ model: 'sonnet-4.6', subagents: exclusiveDefs, subagentsExclusive: true, ...extra }),
      ),
    );
    return { events, hook: unconditionalHook(capturedOptions) };
  }

  it('allows an Agent/Task call whose subagent_type names a definition exactly', async () => {
    const { events, hook } = await runExclusive();
    expect(events.filter((e) => e.type === 'error')).toEqual([]);
    expect(await callTool(hook, 'Agent', { subagent_type: 'explorer', prompt: 'go' })).toEqual({ continue: true });
    expect(await callTool(hook, 'Task', { subagent_type: 'reviewer', prompt: 'go' })).toEqual({ continue: true });
  });

  it('refuses a built-in type, an omitted type and a case mismatch — on both spellings', async () => {
    const { hook } = await runExclusive();
    for (const tool of ['Agent', 'Task']) {
      for (const input of [
        { subagent_type: 'general-purpose', prompt: 'go' },
        { subagent_type: 'Explore', prompt: 'go' },
        { prompt: 'go' },
        { subagent_type: 'Explorer', prompt: 'go' },
        { subagent_type: ' explorer', prompt: 'go' },
      ]) {
        const res = await callTool(hook, tool, input);
        expect(res.hookSpecificOutput?.permissionDecision, `${tool} ${JSON.stringify(input)}`).toBe('deny');
        expect(res.hookSpecificOutput?.permissionDecisionReason).toMatch(/subagentsExclusive/);
        expect(res.hookSpecificOutput?.permissionDecisionReason).toContain('"explorer"');
      }
    }
  });

  it('holds under bypassPermissions and with Agent in autoApproveTools', async () => {
    const { hook } = await runExclusive({ autoApproveTools: ['Agent', 'Task'] });
    expect(capturedOptions?.permissionMode).toBe('bypassPermissions');
    expect(capturedOptions?.allowedTools).toEqual(expect.arrayContaining(['Agent']));
    expect(await decisionOf(hook, 'Agent', { subagent_type: 'general-purpose', prompt: 'go' })).toBe('deny');
    expect(await decisionOf(hook, 'Agent', { subagent_type: 'explorer', prompt: 'go' })).toBeUndefined();
  });

  it('keeps SendMessage to a helper this run started, and a refused spawn registers no name', async () => {
    const { hook } = await runExclusive();
    await callTool(hook, 'Agent', { subagent_type: 'explorer', name: 'scout', prompt: 'go' });
    expect(await decisionOf(hook, 'Agent', { subagent_type: 'general-purpose', name: 'rogue', prompt: 'go' })).toBe(
      'deny',
    );
    expect(await decisionOf(hook, 'SendMessage', { to: 'scout', message: 'more' })).toBeUndefined();
    expect(await decisionOf(hook, 'SendMessage', { to: 'rogue', message: 'more' })).toBe('deny');
  });

  it('surfaces a refused spawn as an errored tool_result, starts no helper and lets the run continue', async () => {
    // Play the SDK's part: the model calls Agent with a built-in type, the SDK runs
    // the unconditional PreToolUse hook, and on deny returns the reason as the
    // call's errored tool_result instead of starting a helper.
    let helperStarted = false;
    scriptedRun = async function* (options) {
      const hook = unconditionalHook(options);
      const input = { subagent_type: 'general-purpose', prompt: 'go' };
      yield {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_spawn', name: 'Agent', input }] },
        parent_tool_use_id: null,
        session_id: 'sess-1',
      } as unknown as SDKMessage;
      const res = await callTool(hook, 'Agent', input);
      const denied = res.hookSpecificOutput?.permissionDecision === 'deny';
      if (!denied) helperStarted = true;
      yield {
        type: 'user',
        message: {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'tu_spawn',
              content: denied ? res.hookSpecificOutput!.permissionDecisionReason : 'started',
              is_error: denied,
            },
          ],
        },
        parent_tool_use_id: null,
        session_id: 'sess-1',
      } as unknown as SDKMessage;
    };
    const { events } = await runExclusive();
    expect(helperStarted).toBe(false);
    const result = events.find(
      (e): e is Extract<UnifiedEvent, { type: 'tool_result' }> => e.type === 'tool_result' && e.toolUseId === 'tu_spawn',
    );
    expect(result?.isError).toBe(true);
    expect(String(result?.summary)).toMatch(/subagentsExclusive/);
    expect(events.some((e) => e.type === 'subagent_started')).toBe(false);
    expect(events.filter((e) => e.type === 'error')).toEqual([]);
    expect(events.some((e) => e.type === 'result')).toBe(true);
  });

  it('refuses the run pre-dispatch when subagents is empty or absent', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    for (const subagents of [[], undefined]) {
      capturedOptions = null;
      const events: UnifiedEvent[] = await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({ model: 'sonnet-4.6', subagents, subagentsExclusive: true }),
        ),
      );
      const error = events.find((e): e is Extract<UnifiedEvent, { type: 'error' }> => e.type === 'error');
      expect(error?.error, String(subagents)).toBeInstanceOf(AdapterToolPolicyError);
      expect((error!.error as AdapterToolPolicyError).subagentsExclusive).toBe('no-definitions');
      expect(capturedOptions).toBeNull();
    }
  });

  it('lets other tools through untouched', async () => {
    const { hook } = await runExclusive();
    expect(await callTool(hook, 'Read', { file_path: '/x' })).toEqual({ continue: true });
  });

  it('leaves built-in agent types alone when the flag is unset', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    await collectEvents(
      new ClaudeCodeAdapter().execute(createTestParams({ model: 'sonnet-4.6', subagents: exclusiveDefs })),
    );
    const hook = unconditionalHook(capturedOptions);
    expect(await callTool(hook, 'Agent', { subagent_type: 'general-purpose', prompt: 'go' })).toEqual({
      continue: true,
    });
    expect(await callTool(hook, 'Agent', { prompt: 'go' })).toEqual({ continue: true });
  });
});

describe('claude-code — the hook-authority switch (sdk-surface-probe leg 6)', () => {
  it('defaults to authoritative', async () => {
    expect(CLAUDE_CODE_SUBAGENTS_EXCLUSIVE_HOOK_AUTHORITATIVE).toBe(true);
    const ClaudeCodeAdapter = await importAdapter();
    expect(new ClaudeCodeAdapter().subagentsExclusiveHookAuthoritative).toBe(
      CLAUDE_CODE_SUBAGENTS_EXCLUSIVE_HOOK_AUTHORITATIVE,
    );
  });

  it('refuses a subagentsExclusive run pre-dispatch when the hook is not authoritative', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    const adapter = new ClaudeCodeAdapter();
    adapter.subagentsExclusiveHookAuthoritative = false;
    const events: UnifiedEvent[] = await collectEvents(
      adapter.execute(
        createTestParams({ model: 'sonnet-4.6', subagents: exclusiveDefs, subagentsExclusive: true }),
      ),
    );
    const error = events.find((e): e is Extract<UnifiedEvent, { type: 'error' }> => e.type === 'error');
    expect(error?.error).toBeInstanceOf(AdapterToolPolicyError);
    expect((error!.error as AdapterToolPolicyError).subagentsExclusive).toBe('hook-not-authoritative');
    // Nothing dispatched — the SDK was never reached.
    expect(capturedOptions).toBeNull();
  });

  it('does not affect a run without subagentsExclusive', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    const adapter = new ClaudeCodeAdapter();
    adapter.subagentsExclusiveHookAuthoritative = false;
    const events = await collectEvents(
      adapter.execute(createTestParams({ model: 'sonnet-4.6', subagents: exclusiveDefs })),
    );
    expect(events.filter((e) => e.type === 'error')).toEqual([]);
    expect(capturedOptions).not.toBeNull();
  });
});

describe('subagentDefinition capability', () => {
  it('is true for claude-code* and false elsewhere', () => {
    expect(architectureCapabilities('claude-code').subagentDefinition).toBe(true);
    expect(architectureCapabilities('claude-code-ollama').subagentDefinition).toBe(true);
    expect(architectureCapabilities('claude-code-minimax').subagentDefinition).toBe(true);
    expect(architectureCapabilities('codex').subagentDefinition).toBe(false);
    expect(architectureCapabilities('gemini').subagentDefinition).toBe(false);
    expect(architectureCapabilities('opencode').subagentDefinition).toBe(false);
  });

  it('defaults to false for unknown architectures', () => {
    expect(architectureCapabilities('made-up-arch' as never).subagentDefinition).toBe(false);
  });
});

describe('validateSubagents', () => {
  it('is a no-op for empty/undefined input', () => {
    expect(() => validateSubagents(undefined)).not.toThrow();
    expect(() => validateSubagents([])).not.toThrow();
  });

  it('rejects missing name/description/prompt', () => {
    expect(() => validateSubagents([{ name: '', description: 'd', prompt: 'p' }])).toThrow(/name/);
    expect(() => validateSubagents([{ name: 'a', description: '', prompt: 'p' }])).toThrow(/description/);
    expect(() => validateSubagents([{ name: 'a', description: 'd', prompt: '' }])).toThrow(/prompt/);
  });
});
