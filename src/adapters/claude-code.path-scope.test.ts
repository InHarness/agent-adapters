// Unit tests: claude-code maps RuntimeExecuteParams.allowedPaths/disallowedPaths
// onto the SDK Options, and surfaces the runtime gate strength on `adapter_ready`.
//
// Mocks @anthropic-ai/claude-agent-sdk's `query` to capture the built `options`.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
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
  host.osSandbox = undefined;
});

async function importAdapter() {
  const { ClaudeCodeAdapter } = await import('./claude-code.js');
  return ClaudeCodeAdapter;
}

describe('claude-code path scoping', () => {
  it('under a soft gate: default-deny dontAsk + allow-confinement over cwd ∪ allowedPaths + Read/Edit deny', async () => {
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

    // Allow-confinement over cwd ∪ allowedPaths through Read/Edit only: `Edit(…)`
    // also bounds `Write`, so a Write of a new file inside cwd passes on
    // `Edit(//work/**)` (the by-name rules follow them and carry no path).
    expect(perms?.allow?.filter((r) => r.includes('('))).toEqual([
      'Read(//work/**)',
      'Edit(//work/**)',
      'Read(//work/a/**)',
      'Edit(//work/a/**)',
    ]);

    // Deny for disallowedPaths: an `Edit(…)` deny also refuses a Write there.
    expect(perms?.deny).toEqual(['Read(//work/a/secret/**)', 'Edit(//work/a/secret/**)']);
    expect(JSON.stringify(capturedOptions?.settings)).not.toContain('Write(');
  });

  it('under a soft gate: WebFetch is on options.tools with a by-name allow rule and no path rule', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    await collectEvents(
      new ClaudeCodeAdapter().execute(createTestParams({ cwd: '/work', allowedPaths: ['/work/a'] })),
    );
    expect(capturedOptions?.permissionMode).toBe('dontAsk');
    expect(capturedOptions?.tools as string[]).toContain('WebFetch');
    const allow =
      (capturedOptions?.settings as { permissions?: { allow?: string[] } } | undefined)?.permissions?.allow ?? [];
    expect(allow).toContain('WebFetch');
    // `WebFetch` is `none`-class: it writes no file, so it carries no path rule.
    expect(allow.some((r) => r.startsWith('WebFetch('))).toBe(false);
  });

  // M15 — confinement, not deny-only: the path rules bound reads and writes to the
  // ceiling `cwd ∪ allowedPaths` (relative inputs normalised against `cwd`), a path
  // outside it gets no rule at all, and `disallowedPaths` carve out from within it
  // through deny rules that outrank the allow. The by-name rules carry no path, so
  // they never widen the ceiling.
  it('the ceiling is cwd ∪ allowedPaths; disallowedPaths carve out by deny; by-name rules carry no path', async () => {
    const ClaudeCodeAdapter = await importAdapter();
    await collectEvents(
      new ClaudeCodeAdapter().execute(
        createTestParams({
          cwd: '/work',
          allowedPaths: ['/data', 'rel'],
          disallowedPaths: ['/data/private'],
        }),
      ),
    );
    expect(capturedOptions?.permissionMode).toBe('dontAsk');
    const perms = (
      capturedOptions?.settings as { permissions?: { allow?: string[]; deny?: string[] } } | undefined
    )?.permissions;
    const pathRules = perms?.allow?.filter((r) => r.includes('(')) ?? [];
    expect(pathRules).toEqual([
      'Read(//work/**)',
      'Edit(//work/**)',
      'Read(//data/**)',
      'Edit(//data/**)',
      'Read(//work/rel/**)',
      'Edit(//work/rel/**)',
    ]);
    // Nothing outside the ceiling is named — `/etc` stays unreachable although
    // it is not listed in disallowedPaths.
    expect(perms?.allow?.some((r) => r.includes('/etc'))).toBe(false);
    expect(perms?.deny).toEqual(['Read(//data/private/**)', 'Edit(//data/private/**)']);
    // The by-name rules follow the path rules, name a bare identifier, and never
    // a file built-in (those ride the path rules only).
    const nameRules = perms?.allow?.filter((r) => !r.includes('(') && !r.startsWith('mcp__')) ?? [];
    expect(nameRules.length).toBeGreaterThan(0);
    expect(perms?.allow?.slice(0, pathRules.length)).toEqual(pathRules);
    for (const t of ['Read', 'Edit', 'Write', 'Glob', 'Grep']) expect(nameRules).not.toContain(t);
    expect(capturedOptions?.settingSources).toEqual(['project', 'local']);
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

  it('the hard→soft degrade warning says the gate is not OS-enforced and subprocesses are no longer OS-bounded', async () => {
    host.osSandbox = false;
    const ClaudeCodeAdapter = await importAdapter();
    const events = await collectEvents(
      new ClaudeCodeAdapter().execute(
        createTestParams({
          cwd: '/work',
          allowedPaths: ['/work/a'],
          architectureConfig: { claude_sandbox: { enabled: true } },
        }),
      ),
    );
    const warning = events.find(
      (e) => e.type === 'warning' && /degraded hard→soft/.test((e as { message: string }).message),
    ) as { message: string } | undefined;
    expect(warning?.message).toContain(
      'The gate is model-visible permission rules only, NOT OS-syscall enforced, ' +
        'and its subprocesses are no longer OS-bounded.',
    );
  });
  // A01 — the residual tool list under path-scope: known built-ins minus the
  // layer-1 denied groups, minus the groups the hiding rule hides at the strength
  // after degradation, plus the identifiers `autoApproveTools` restores. Hiding is
  // an omission from `options.tools`, never a `disallowedTools` entry.
  describe('residual options.tools under path-scope', () => {
    const SOFT_HIDDEN = ['Bash', 'TaskOutput', 'BashOutput', 'TaskStop', 'KillShell', 'Monitor', 'REPL', 'Skill', 'Workflow', 'RemoteTrigger'];
    const tools = () => capturedOptions?.tools as string[] | undefined;
    const disallowed = () => capturedOptions?.disallowedTools as string[];

    it('is always set under soft path-scope, with no deny-group', async () => {
      const { ClaudeCodeAdapter, CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS } = await import('./claude-code.js');
      await collectEvents(new ClaudeCodeAdapter().execute(createTestParams({ cwd: '/work', allowedPaths: ['/work/a'] })));
      expect(tools()).toBeDefined();
      for (const t of SOFT_HIDDEN) expect(tools(), t).not.toContain(t);
      expect(tools()).toEqual(
        expect.arrayContaining(['Read', 'Write', 'Edit', 'WebFetch', 'Agent', 'SendMessage', 'ToolSearch', 'ExitPlanMode']),
      );
      // No hidden identifier in the deny backstop: only the suppressed harness tools.
      expect([...disallowed()].sort()).toEqual([...CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS].sort());
    });

    it('is not set without path-scope and without a deny', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      await collectEvents(new ClaudeCodeAdapter().execute(createTestParams({ cwd: '/work' })));
      expect(tools()).toBeUndefined();
    });

    it('a confirmed hard gate hides only orchestration: Bash present, Workflow absent, dontAsk with Read/Edit rules', async () => {
      host.osSandbox = true;
      const ClaudeCodeAdapter = await importAdapter();
      const events = await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({
            cwd: '/work',
            allowedPaths: ['/work/a'],
            disallowedPaths: ['/work/a/secret'],
            architectureConfig: { claude_sandbox: { enabled: true } },
          }),
        ),
      );
      const ready = events.find((e) => e.type === 'adapter_ready') as { pathScope?: { strength: string } } | undefined;
      expect(ready?.pathScope?.strength).toBe('hard');
      expect(capturedOptions?.permissionMode).toBe('dontAsk');
      expect(capturedOptions?.allowDangerouslySkipPermissions).toBeUndefined();
      const perms = (
        capturedOptions?.settings as { permissions?: { allow?: string[]; deny?: string[] } } | undefined
      )?.permissions;
      // An Edit outside cwd ∪ allowedPaths has no allow rule (refused by dontAsk);
      // a Read/Edit of a disallowed path is refused by a deny rule.
      expect(perms?.allow?.filter((r) => r.includes('('))).toEqual([
        'Read(//work/**)',
        'Edit(//work/**)',
        'Read(//work/a/**)',
        'Edit(//work/a/**)',
      ]);
      expect(perms?.deny).toEqual(['Read(//work/a/secret/**)', 'Edit(//work/a/secret/**)']);
      expect(tools()).toEqual(expect.arrayContaining(['Bash', 'Monitor', 'REPL', 'TaskOutput', 'Skill', 'Read']));
      expect(tools()).not.toContain('Workflow');
      expect(tools()).not.toContain('RemoteTrigger');
      expect(disallowed()).not.toContain('Workflow');
      expect(disallowed()).not.toContain('RemoteTrigger');
      // Managed allow-read confinement for subprocesses, next to the write mapping.
      expect(capturedOptions?.sandbox).toEqual({
        enabled: true,
        filesystem: {
          allowWrite: ['/work/a'],
          denyWrite: ['/work/a/secret'],
          denyRead: ['/work/a/secret'],
          allowManagedReadPathsOnly: true,
          allowRead: ['/work', '/work/a'],
        },
      });
    });

    it('a confirmed hard gate appends the consumer allowRead after cwd ∪ allowedPaths', async () => {
      host.osSandbox = true;
      const ClaudeCodeAdapter = await importAdapter();
      await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({
            cwd: '/work',
            allowedPaths: ['/work/a', '/data'],
            architectureConfig: { claude_sandbox: { enabled: true, filesystem: { allowRead: ['/opt/tools'] } } },
          }),
        ),
      );
      const fs = (capturedOptions?.sandbox as { filesystem?: Record<string, unknown> } | undefined)?.filesystem;
      expect(fs?.allowManagedReadPathsOnly).toBe(true);
      expect(fs?.allowRead).toEqual(['/work', '/work/a', '/data', '/opt/tools']);
    });

    it('a hard request degraded to soft takes the soft set of hidden groups', async () => {
      host.osSandbox = false;
      const ClaudeCodeAdapter = await importAdapter();
      const events = await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({
            cwd: '/work',
            allowedPaths: ['/work/a'],
            architectureConfig: { claude_sandbox: { enabled: true } },
          }),
        ),
      );
      expect(events.some((e) => e.type === 'warning' && /degraded hard→soft/.test((e as { message: string }).message))).toBe(true);
      expect(capturedOptions?.permissionMode).toBe('dontAsk');
      expect(capturedOptions?.sandbox).toBeUndefined();
      for (const t of SOFT_HIDDEN) {
        expect(tools(), t).not.toContain(t);
        expect(disallowed(), t).not.toContain(t);
      }
    });

    it('a hard request degraded to soft refuses keepToolGroups: [\'shell\'] like any soft run', async () => {
      host.osSandbox = false;
      const ClaudeCodeAdapter = await importAdapter();
      const events = await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({
            allowedPaths: ['/work/a'],
            keepToolGroups: ['shell', 'file-read'],
            architectureConfig: { claude_sandbox: { enabled: true } },
          }),
        ),
      );
      expect(events.some((e) => e.type === 'error')).toBe(true);
      expect(capturedOptions).toBeNull();
    });

    it('a confirmed hard gate accepts keepToolGroups: [\'shell\'] — shell is not hidden at hard (rule 4 on the post-degradation strength)', async () => {
      host.osSandbox = true;
      const ClaudeCodeAdapter = await importAdapter();
      const events = await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({
            allowedPaths: ['/work/a'],
            keepToolGroups: ['shell', 'skills', 'file-read', 'file-write', 'web', 'delegation', 'product-surface', 'mcp-resources'],
            architectureConfig: { claude_sandbox: { enabled: true } },
          }),
        ),
      );
      expect(events.some((e) => e.type === 'error')).toBe(false);
      expect(capturedOptions).not.toBeNull();
      expect(capturedOptions?.permissionMode).toBe('dontAsk');
      expect(tools()).toContain('Bash');
      expect(tools()).not.toContain('Workflow');
    });

    it('autoApproveTools: [\'Skill\'] restores Skill alone, and never through disallowedTools', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      await collectEvents(
        new ClaudeCodeAdapter().execute(createTestParams({ allowedPaths: ['/work/a'], autoApproveTools: ['Skill'] })),
      );
      expect(tools()).toContain('Skill');
      expect(tools()).not.toContain('Bash');
      expect(tools()).not.toContain('Workflow');
      expect(disallowed()).not.toContain('Skill');
    });

    it('autoApproveTools: [\'Bash\'] restores Bash but not its shell siblings', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      await collectEvents(
        new ClaudeCodeAdapter().execute(createTestParams({ allowedPaths: ['/work/a'], autoApproveTools: ['Bash'] })),
      );
      expect(tools()).toContain('Bash');
      for (const t of ['Monitor', 'REPL', 'TaskOutput', 'Skill']) expect(tools(), t).not.toContain(t);
    });

    it('keepToolGroups: [\'shell\'] with planMode under soft path-scope runs: shell is denied, not hidden', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      const events = await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({ allowedPaths: ['/work/a'], keepToolGroups: ['shell'], planMode: true }),
        ),
      );
      expect(events.some((e) => e.type === 'error')).toBe(false);
      expect(capturedOptions).not.toBeNull();
      // Layer 1 wins: the shell is denied, so it rides the backstop.
      expect(disallowed()).toContain('Bash');
      expect(tools()).not.toContain('Bash');
    });

    it('with a deny-group, disallowedTools carries the layer-1 deny and no hidden identifier', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      await collectEvents(
        new ClaudeCodeAdapter().execute(createTestParams({ allowedPaths: ['/work/a'], disallowedToolGroups: ['web'] })),
      );
      // `web` and the `orchestration` it implies are denied.
      expect(disallowed()).toEqual(expect.arrayContaining(['WebFetch', 'WebSearch', 'Workflow', 'RemoteTrigger']));
      // `shell` and `skills` are hidden, not denied.
      for (const t of ['Bash', 'Monitor', 'REPL', 'TaskOutput', 'Skill']) {
        expect(tools(), t).not.toContain(t);
        expect(disallowed(), t).not.toContain(t);
      }
    });

    it('a subagent inheriting the run\'s toolset gets the residual list', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({
            allowedPaths: ['/work/a'],
            subagents: [{ name: 'helper', description: 'd', prompt: 'p' }],
          }),
        ),
      );
      const agents = capturedOptions?.agents as Record<string, { tools?: string[] }>;
      expect(agents.helper.tools).toEqual(tools());
    });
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
      expect(allow).toContain('Read(//work/**)');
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
      expect(settings?.permissions?.allow?.filter((r) => r.includes('(') || r.startsWith('mcp__'))).toEqual([
        'Read(//work/**)',
        'Edit(//work/**)',
        'Read(//work/a/**)',
        'Edit(//work/a/**)',
        'mcp__a__*',
      ]);
      expect(settings?.permissions?.deny).toEqual(['Read(//work/a/secret/**)', 'Edit(//work/a/secret/**)']);
      // Never the bare server name — the CLI splits on `__`.
      expect(settings?.permissions?.allow).not.toContain('mcp__a');
    });

    it('under the hard OS gate: dontAsk with the same per-server MCP rule', async () => {
      host.osSandbox = true;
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
      expect(capturedOptions?.permissionMode).toBe('dontAsk');
      expect(capturedOptions?.allowDangerouslySkipPermissions).toBeUndefined();
      expect(allowRules()).toContain('mcp__a__*');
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
      expect(allow).toContain('Edit(//work/**)');
      expect(allow).toContain('Edit(//work/a/**)');
      expect(allow.some((r) => r.startsWith('Write('))).toBe(false);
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
      expect(allowRules().filter((r) => r.includes('(') || r.startsWith('mcp__'))).toEqual(['mcp__fs__*']);
      // No by-name rule re-admits a denied file built-in.
      for (const t of ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'EnterWorktree']) {
        expect(allowRules()).not.toContain(t);
      }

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

  // A01 — by-name `allow` rules make every visible built-in callable under the
  // soft gate: one rule per `none`-class identifier on the residual list, aliases
  // included, and one per restored identifier; none for `AskUserQuestion`.
  describe('by-name allow rules under soft path-scope', () => {
    function allowRules(): string[] {
      return (
        (capturedOptions?.settings as { permissions?: { allow?: string[] } } | undefined)?.permissions
          ?.allow ?? []
      );
    }
    const nameRules = () => allowRules().filter((r) => !r.includes('(') && !r.startsWith('mcp__'));

    it('names every none-class identifier on the residual list, aliases included, and not AskUserQuestion', async () => {
      const { ClaudeCodeAdapter, CLAUDE_CODE_REACH } = await import('./claude-code.js');
      await collectEvents(
        new ClaudeCodeAdapter().execute(createTestParams({ cwd: '/work', allowedPaths: ['/work/a'] })),
      );
      expect(capturedOptions?.permissionMode).toBe('dontAsk');
      const tools = capturedOptions?.tools as string[];
      const expected = tools.filter((t) => CLAUDE_CODE_REACH[t]?.soft === 'none' && t !== 'AskUserQuestion');
      expect(nameRules()).toEqual(expected);
      // Web by name, never a wildcard; the delegation and core aliases too.
      for (const t of ['WebFetch', 'WebSearch', 'Agent', 'Task', 'ListAgents', 'ListPeers', 'TodoWrite', 'TaskCreate', 'ToolSearch']) {
        expect(nameRules()).toContain(t);
      }
      expect(allowRules().some((r) => r.includes('*') && !r.startsWith('mcp__') && !r.includes('('))).toBe(false);
      expect(allowRules()).not.toContain('AskUserQuestion');
      // Path-ruled identifiers ride the path rules only; hidden ones get nothing.
      for (const t of ['Read', 'Grep', 'Write', 'Edit', 'Bash', 'Skill', 'Monitor', 'Workflow', 'RemoteTrigger', 'TaskOutput']) {
        expect(nameRules()).not.toContain(t);
      }
    });

    it('a layer-1 deny removes the by-name rules of the denied group', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({ cwd: '/work', allowedPaths: ['/work/a'], disallowedToolGroups: ['web', 'delegation'] }),
        ),
      );
      for (const t of ['WebFetch', 'WebSearch', 'Agent', 'Task', 'SendMessage', 'ListAgents', 'ListPeers']) {
        expect(nameRules()).not.toContain(t);
      }
      expect(nameRules()).toContain('TodoWrite');
    });

    it('autoApproveTools: ["Bash"] restores Bash on the residual list and gives it a by-name rule', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({ cwd: '/work', allowedPaths: ['/work/a'], autoApproveTools: ['Bash'] }),
        ),
      );
      expect(capturedOptions?.permissionMode).toBe('dontAsk');
      expect(capturedOptions?.tools as string[]).toContain('Bash');
      expect(nameRules()).toContain('Bash');
      expect(capturedOptions?.allowedTools).toEqual(['Bash']);
      // The rest of `shell` stays hidden and gets no rule.
      for (const t of ['TaskOutput', 'TaskStop', 'Monitor', 'REPL']) {
        expect(capturedOptions?.tools as string[]).not.toContain(t);
        expect(nameRules()).not.toContain(t);
      }
    });

    it('a restored identifier a deny removed gets neither the tool nor a rule', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({
            cwd: '/work',
            allowedPaths: ['/work/a'],
            disallowedToolGroups: ['web'],
            autoApproveTools: ['WebFetch'],
          }),
        ),
      );
      expect(capturedOptions?.tools as string[]).not.toContain('WebFetch');
      expect(allowRules()).not.toContain('WebFetch');
      expect(capturedOptions?.allowedTools ?? []).not.toContain('WebFetch');
    });

    it('a confirmed hard gate runs dontAsk with the soft rules plus by-name Bash/Monitor/REPL/Skill', async () => {
      host.osSandbox = true;
      const { ClaudeCodeAdapter, CLAUDE_CODE_REACH } = await import('./claude-code.js');
      await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({
            cwd: '/work',
            allowedPaths: ['/work/a'],
            disallowedPaths: ['/work/a/secret'],
            architectureConfig: { claude_sandbox: { enabled: true } },
          }),
        ),
      );
      expect(capturedOptions?.permissionMode).toBe('dontAsk');
      expect(capturedOptions?.allowDangerouslySkipPermissions).toBeUndefined();
      expect(capturedOptions?.settingSources).toEqual(['project', 'local']);
      const tools = capturedOptions?.tools as string[];
      expect(tools).toContain('Skill');
      for (const t of ['Bash', 'Monitor', 'REPL', 'Skill']) expect(nameRules(), t).toContain(t);
      const expected = tools.filter(
        (t) =>
          t !== 'AskUserQuestion' &&
          (CLAUDE_CODE_REACH[t]?.soft === 'none' || ['Bash', 'Monitor', 'REPL', 'Skill'].includes(t)),
      );
      expect(nameRules()).toEqual(expected);
      // AskUserQuestion is answered by the hook; file tools ride the path rules only.
      for (const t of ['AskUserQuestion', 'Read', 'Edit', 'Write', 'Grep', 'Glob']) expect(nameRules()).not.toContain(t);
      const deny =
        (capturedOptions?.settings as { permissions?: { deny?: string[] } } | undefined)?.permissions?.deny ?? [];
      expect(deny).toEqual(['Read(//work/a/secret/**)', 'Edit(//work/a/secret/**)']);
      expect(JSON.stringify(capturedOptions?.settings)).not.toContain('Write(');
    });

    it('a shell deny at a confirmed hard gate removes Bash, Monitor, REPL and Skill and their rules', async () => {
      host.osSandbox = true;
      const ClaudeCodeAdapter = await importAdapter();
      const events = await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({
            cwd: '/work',
            allowedPaths: ['/work/a'],
            disallowedToolGroups: ['shell'],
            architectureConfig: { claude_sandbox: { enabled: true } },
          }),
        ),
      );
      expect(events.some((e) => e.type === 'error')).toBe(false);
      expect(capturedOptions?.permissionMode).toBe('dontAsk');
      for (const t of ['Bash', 'Monitor', 'REPL', 'Skill']) {
        expect(capturedOptions?.tools as string[], t).not.toContain(t);
        expect(capturedOptions?.disallowedTools as string[], t).toContain(t);
        expect(nameRules(), t).not.toContain(t);
      }
    });

    it('a hard request degraded to soft takes the soft branch with its by-name rules', async () => {
      host.osSandbox = false;
      const ClaudeCodeAdapter = await importAdapter();
      await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({
            cwd: '/work',
            allowedPaths: ['/work/a'],
            architectureConfig: { claude_sandbox: { enabled: true } },
          }),
        ),
      );
      expect(capturedOptions?.permissionMode).toBe('dontAsk');
      expect(nameRules()).toContain('WebFetch');
      expect(nameRules()).not.toContain('Bash');
    });

    it('inline skills ride options.plugins while Skill stays off the residual list', async () => {
      const ClaudeCodeAdapter = await importAdapter();
      await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({
            cwd: '/work',
            allowedPaths: ['/work/a'],
            skills: [{ name: 'demo', description: 'demo skill', content: 'Do the demo.' }],
          } as Parameters<typeof createTestParams>[0]),
        ),
      );
      expect(capturedOptions?.settingSources).toEqual(['project', 'local']);
      expect((capturedOptions?.plugins as unknown[] | undefined)?.length ?? 0).toBeGreaterThan(0);
      expect(capturedOptions?.tools as string[]).not.toContain('Skill');
      expect(allowRules()).not.toContain('Skill');
    });
  });

  // A01 Edge cases — `claude_sandbox.enabled` with no path field requests no
  // path-scope: `permissionMode`, `settingSources` and the hidden groups stay as
  // they are. A supplied path field narrows `settingSources` to drop the `user`
  // (`~/.claude`) tier at both strengths; inline skills ride `options.plugins`.
  describe('claude_sandbox without a path field, and settingSources narrowing', () => {
    async function run(extra: Record<string, unknown>) {
      const { ClaudeCodeAdapter } = await import('./claude-code.js');
      const events = await collectEvents(
        new ClaudeCodeAdapter().execute(
          createTestParams({ cwd: '/work', ...extra } as Parameters<typeof createTestParams>[0]),
        ),
      );
      return { events, options: capturedOptions };
    }

    for (const available of [true, false]) {
      it(`claude_sandbox.enabled with no path field changes nothing (host sandbox ${available ? 'available' : 'unavailable'})`, async () => {
        host.osSandbox = available;
        const { CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS } = await import('./claude-code.js');
        const baseline = (await run({})).options;
        const { events, options } = await run({ architectureConfig: { claude_sandbox: { enabled: true } } });

        expect(options?.permissionMode).toBe('bypassPermissions');
        expect(options?.allowDangerouslySkipPermissions).toBe(true);
        // Not narrowed: identical to the run without claude_sandbox.
        expect(options?.settingSources).toEqual(baseline?.settingSources);
        expect(options?.settingSources).toBeUndefined();
        // No group hidden: no residual list, only the suppressed harness tools denied.
        expect(options?.tools).toBeUndefined();
        expect([...(options?.disallowedTools as string[])].sort()).toEqual(
          [...CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS].sort(),
        );
        // No permission rules, no path-scope sandbox, no ceiling directories.
        expect(options?.settings).toEqual({ crossSessionInbound: 'refuse' });
        expect(options?.sandbox).toBeUndefined();
        expect(options?.additionalDirectories).toBeUndefined();
        expect(events.some((e) => e.type === 'warning' && /degraded hard→soft/.test((e as { message: string }).message))).toBe(false);
        const ready = events.find((e) => e.type === 'adapter_ready') as
          | { pathScope?: { requested: boolean } }
          | undefined;
        expect(ready?.pathScope?.requested ?? false).toBe(false);
      });
    }

    const fields: Array<[string, Record<string, unknown>]> = [
      ['allowedPaths', { allowedPaths: ['/work/a'] }],
      ['disallowedPaths', { disallowedPaths: ['/work/secret'] }],
    ];
    for (const [name, pathField] of fields) {
      for (const strength of ['soft', 'hard'] as const) {
        it(`${name} at ${strength} narrows settingSources to project+local, dropping a consumer 'user' tier`, async () => {
          host.osSandbox = strength === 'hard';
          const { events, options } = await run({
            ...pathField,
            architectureConfig: {
              ...(strength === 'hard' ? { claude_sandbox: { enabled: true } } : {}),
              settingSources: ['user', 'project', 'local'],
            },
          });
          const ready = events.find((e) => e.type === 'adapter_ready') as
            | { pathScope?: { strength: string } }
            | undefined;
          expect(ready?.pathScope?.strength).toBe(strength);
          expect(options?.permissionMode).toBe('dontAsk');
          expect(options?.settingSources).toEqual(['project', 'local']);
          expect(options?.settingSources as string[]).not.toContain('user');
        });
      }
    }

    it('inline skills via options.plugins are unaffected by the narrowing', async () => {
      const skills = [{ name: 'demo', description: 'demo skill', content: 'Do the demo.' }];
      const unscoped = (await run({ skills })).options;
      const unscopedPlugins = ((unscoped?.plugins as unknown[] | undefined) ?? []).length;
      const scoped = (await run({ skills, disallowedPaths: ['/work/secret'] })).options;
      expect(scoped?.settingSources).toEqual(['project', 'local']);
      expect(unscopedPlugins).toBeGreaterThan(0);
      expect(((scoped?.plugins as unknown[] | undefined) ?? []).length).toBe(unscopedPlugins);
    });
  });
});

// A fake `realpath` over an explicit map of existing paths → canonical spelling.
// Anything not in the map does not exist (ENOENT), unless listed in `failing`.
function fakeRealpath(
  existing: Record<string, string>,
  failing: Record<string, string> = {},
): (p: string) => string {
  return (p) => {
    if (p in failing) throw Object.assign(new Error(failing[p]), { code: failing[p] });
    if (p in existing) return existing[p];
    throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
  };
}

describe('claudeCodePathRuleSpellings / claudeCodePathRule (A01 spelling of a path rule, D26)', () => {
  it('(a) one spelling for a nonexistent path with no symlinked ancestor', async () => {
    const { claudeCodePathRuleSpellings } = await import('./claude-code.js');
    expect(claudeCodePathRuleSpellings('/work/a/secret', fakeRealpath({ '/': '/' }))).toEqual([
      '/work/a/secret',
    ]);
    expect(
      claudeCodePathRuleSpellings('/work/a/secret', fakeRealpath({ '/': '/', '/work': '/work' })),
    ).toEqual(['/work/a/secret']);
  });

  it('one spelling for an existing path whose realpath equals it', async () => {
    const { claudeCodePathRuleSpellings } = await import('./claude-code.js');
    expect(claudeCodePathRuleSpellings('/work', fakeRealpath({ '/work': '/work' }))).toEqual(['/work']);
  });

  it('(b) two spellings, given first, when realpath differs', async () => {
    const { claudeCodePathRuleSpellings } = await import('./claude-code.js');
    expect(
      claudeCodePathRuleSpellings('/var/folders/x', fakeRealpath({ '/var/folders/x': '/private/var/folders/x' })),
    ).toEqual(['/var/folders/x', '/private/var/folders/x']);
  });

  it('(c) D26: a nonexistent path under a symlinked ancestor gives realpath(ancestor) + rest', async () => {
    const { claudeCodePathRuleSpellings } = await import('./claude-code.js');
    const realpath = fakeRealpath({
      '/': '/',
      '/var': '/private/var',
      '/var/folders': '/private/var/folders',
      '/var/folders/x/T/scope': '/private/var/folders/x/T/scope',
    });
    expect(claudeCodePathRuleSpellings('/var/folders/x/T/scope/no-go', realpath)).toEqual([
      '/var/folders/x/T/scope/no-go',
      '/private/var/folders/x/T/scope/no-go',
    ]);
    // Several missing segments: all kept verbatim after the longest existing ancestor.
    expect(claudeCodePathRuleSpellings('/var/folders/new/deep/no-go', realpath)).toEqual([
      '/var/folders/new/deep/no-go',
      '/private/var/folders/new/deep/no-go',
    ]);
  });

  it('(c) D26 on the real filesystem: a missing path under a symlinked directory', async () => {
    const { claudeCodePathRuleSpellings } = await import('./claude-code.js');
    const { mkdtempSync, mkdirSync, symlinkSync, realpathSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cc-path-rule-')));
    try {
      mkdirSync(join(root, 'target'));
      symlinkSync(join(root, 'target'), join(root, 'link'), 'dir');
      const missing = join(root, 'link', 'no-go', 'deeper');
      expect(claudeCodePathRuleSpellings(missing)).toEqual([missing, join(root, 'target', 'no-go', 'deeper')]);
      // No symlinked ancestor: one spelling.
      const plain = join(root, 'target', 'no-go');
      expect(claudeCodePathRuleSpellings(plain)).toEqual([plain]);
      // Existing symlinked path: both spellings.
      expect(claudeCodePathRuleSpellings(join(root, 'link'))).toEqual([join(root, 'link'), join(root, 'target')]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a realpath error on an ancestor does not throw and leaves one spelling', async () => {
    const { claudeCodePathRuleSpellings } = await import('./claude-code.js');
    const realpath = fakeRealpath({ '/': '/' }, { '/var/locked': 'EACCES' });
    expect(() => claudeCodePathRuleSpellings('/var/locked/no-go', realpath)).not.toThrow();
    expect(claudeCodePathRuleSpellings('/var/locked/no-go', realpath)).toEqual(['/var/locked/no-go']);
    expect(claudeCodePathRuleSpellings('/var/locked', realpath)).toEqual(['/var/locked']);
  });

  it('claudeCodePathRule writes an absolute path with a doubled leading slash', async () => {
    const { claudeCodePathRule } = await import('./claude-code.js');
    expect(claudeCodePathRule('Read', '/work')).toBe('Read(//work/**)');
    expect(claudeCodePathRule('Edit', '/private/var/x')).toBe('Edit(//private/var/x/**)');
  });

  it('the realpath seam is exported from the adapter module and not from the package entry', async () => {
    const mod = await import('./claude-code.js');
    expect(typeof mod.setClaudeCodePathRealpathForTests).toBe('function');
    mod.setClaudeCodePathRealpathForTests((p) => p);
    mod.setClaudeCodePathRealpathForTests();
    const entry = (await import('../index.js')) as Record<string, unknown>;
    expect(entry.setClaudeCodePathRealpathForTests).toBeUndefined();
  });
});

// Adapter-level: the path-scope block emits its Read/Edit rules through
// claudeCodePathRuleSpellings + claudeCodePathRule, with the realpath injected
// through the module seam so the test is platform-independent.
describe('claude-code path-scope rules in both realpath spellings (A01, D26)', () => {
  // `/work` sits under a symlinked prefix `/real/work`; `/work/a/secret` does not
  // exist, so its second spelling comes from D26 (realpath of `/work/a` + rest).
  const symlinked = () =>
    fakeRealpath({ '/': '/', '/work': '/real/work', '/work/a': '/real/work/a' });

  afterEach(async () => {
    const { setClaudeCodePathRealpathForTests } = await import('./claude-code.js');
    setClaudeCodePathRealpathForTests();
  });

  async function runScoped(strength: 'soft' | 'hard', realpath: (p: string) => string) {
    const mod = await import('./claude-code.js');
    mod.setClaudeCodePathRealpathForTests(realpath);
    if (strength === 'hard') host.osSandbox = true;
    await collectEvents(
      new mod.ClaudeCodeAdapter().execute(
        createTestParams({
          cwd: '/work',
          allowedPaths: ['/work/a'],
          disallowedPaths: ['/work/a/secret'],
          ...(strength === 'hard' ? { architectureConfig: { claude_sandbox: { enabled: true } } } : {}),
        }),
      ),
    );
    if (strength === 'hard') expect(capturedOptions?.sandbox).toBeDefined();
    else expect(capturedOptions?.sandbox).toBeUndefined();
    expect(capturedOptions?.permissionMode).toBe('dontAsk');
    const perms = (
      capturedOptions?.settings as { permissions?: { allow?: string[]; deny?: string[] } } | undefined
    )?.permissions;
    return { allow: perms?.allow ?? [], deny: perms?.deny ?? [] };
  }

  for (const strength of ['soft', 'hard'] as const) {
    // Covers spec 0.17.2 AC 2: not-yet-existing disallowedPaths dir (/work/a/secret) under symlinked /work -> /real/work gets deny rules in both spellings, the realpath one from the longest existing ancestor.
    it(`(d) ${strength}: both spellings, given first, in allow AND deny`, async () => {
      const { allow, deny } = await runScoped(strength, symlinked());
      expect(allow.filter((r) => r.includes('('))).toEqual([
        'Read(//work/**)',
        'Edit(//work/**)',
        'Read(//real/work/**)',
        'Edit(//real/work/**)',
        'Read(//work/a/**)',
        'Edit(//work/a/**)',
        'Read(//real/work/a/**)',
        'Edit(//real/work/a/**)',
      ]);
      expect(deny).toEqual([
        'Read(//work/a/secret/**)',
        'Edit(//work/a/secret/**)',
        'Read(//real/work/a/secret/**)',
        'Edit(//real/work/a/secret/**)',
      ]);
    });

    it(`(d) ${strength}: one spelling when realpath equals the given path`, async () => {
      const { allow, deny } = await runScoped(strength, (p) => p);
      expect(allow.filter((r) => r.includes('('))).toEqual([
        'Read(//work/**)',
        'Edit(//work/**)',
        'Read(//work/a/**)',
        'Edit(//work/a/**)',
      ]);
      expect(deny).toEqual(['Read(//work/a/secret/**)', 'Edit(//work/a/secret/**)']);
    });

    it(`(e) ${strength}: no single-slash Read(/ or Edit(/ rule and no Write( rule`, async () => {
      for (const realpath of [symlinked(), (p: string) => p]) {
        const { allow, deny } = await runScoped(strength, realpath);
        for (const rule of [...allow, ...deny]) {
          expect(rule).not.toMatch(/^(?:Read|Edit)\(\/[^/]/);
          expect(rule).not.toContain('Write(');
        }
        expect(JSON.stringify(capturedOptions?.settings)).not.toContain('Write(');
      }
    });
  }

  it('a denied file group still skips its rule in every spelling', async () => {
    const mod = await import('./claude-code.js');
    mod.setClaudeCodePathRealpathForTests(symlinked());
    await collectEvents(
      new mod.ClaudeCodeAdapter().execute(
        createTestParams({
          cwd: '/work',
          disallowedPaths: ['/work/a/secret'],
          disallowedToolGroups: ['file-write'],
        }),
      ),
    );
    const perms = (
      capturedOptions?.settings as { permissions?: { allow?: string[]; deny?: string[] } } | undefined
    )?.permissions;
    expect(perms?.allow?.filter((r) => r.includes('('))).toEqual(['Read(//work/**)', 'Read(//real/work/**)']);
    expect(perms?.deny).toEqual([
      'Read(//work/a/secret/**)',
      'Edit(//work/a/secret/**)',
      'Read(//real/work/a/secret/**)',
      'Edit(//real/work/a/secret/**)',
    ]);
  });
});
