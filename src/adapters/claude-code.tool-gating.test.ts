// Unit tests: claude-code maps M18 deny-groups onto the SDK Options — a residual
// ALLOW-LIST on `options.tools` with `options.disallowedTools` as backstop.
//
// These assert the SHAPE HANDED TO THE SDK, not merely today's tool-set
// behaviour: the residual-allow-list invariant is about what happens to a
// built-in nobody has heard of yet, which only the shape can express.
//
// Mocks @anthropic-ai/claude-agent-sdk's `query` to capture the built `options`.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { collectEvents } from '../utils.js';
import { createTestParams } from '../testing/helpers.js';
import { AdapterToolPolicyError } from '../types.js';
import type { UnifiedEvent } from '../types.js';
import { CLAUDE_CODE_ADAPTER_SUPPRESSED_TOOLS as SUPPRESSED } from './claude-code.js';
import { ALL_TOOL_GROUPS } from '../tool-groups.js';
import type { ToolGroup } from '../tool-groups.js';

let capturedOptions: Record<string, unknown> | null = null;
let queryCalls = 0;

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
      queryCalls += 1;
      return (async function* () {
        yield successResult();
      })();
    },
  };
});

beforeEach(() => {
  capturedOptions = null;
  queryCalls = 0;
});

async function run(params: Parameters<typeof createTestParams>[0]): Promise<UnifiedEvent[]> {
  const { ClaudeCodeAdapter } = await import('./claude-code.js');
  return collectEvents(new ClaudeCodeAdapter().execute(createTestParams(params)));
}

describe('claude-code tool gating — the shape sent to the SDK', () => {
  it('leaves tools unset when nothing is denied, but still suppresses the harness scheduling tools', async () => {
    await run({});
    expect(capturedOptions?.tools).toBeUndefined();
    expect(capturedOptions?.disallowedTools).toEqual(expect.arrayContaining(SUPPRESSED));
  });

  it('treats an explicit empty array the same way — the documented opt-out', async () => {
    await run({ disallowedToolGroups: [] });
    expect(capturedOptions?.tools).toBeUndefined();
    expect(capturedOptions?.disallowedTools).toEqual(expect.arrayContaining(SUPPRESSED));
  });

  it('sends a residual ALLOW-list, not just a deny enumeration', async () => {
    await run({ disallowedToolGroups: ['shell'] });
    const tools = capturedOptions?.tools as string[];
    expect(Array.isArray(tools)).toBe(true);
    expect(tools).toContain('Read');
    expect(tools).not.toContain('Bash');
    // The invariant: a built-in this library has never heard of is BLOCKED,
    // because it simply is not on the list.
    expect(tools).not.toContain('SomeFutureBuiltin');
  });

  it('sets disallowedTools as a backstop covering every alias of the denied group', async () => {
    await run({ disallowedToolGroups: ['shell'] });
    const deny = capturedOptions?.disallowedTools as string[];
    expect(deny).toEqual(expect.arrayContaining(['Bash', 'BashOutput', 'KillBash', 'KillShell']));
  });

  it('keeps task-tracking and delegation available under any deny', async () => {
    await run({ disallowedToolGroups: ['shell', 'file-read', 'file-write', 'web'] });
    const tools = capturedOptions?.tools as string[];
    expect(tools).toEqual(expect.arrayContaining(['TodoWrite', 'ToolSearch', 'Task', 'Agent']));
  });

  it('suppresses Skill when shell is denied — a skill is a shell-shaped instruction channel', async () => {
    await run({ disallowedToolGroups: ['shell'] });
    expect(capturedOptions?.tools as string[]).not.toContain('Skill');
  });

  it('keeps Skill when shell is not denied', async () => {
    await run({ disallowedToolGroups: ['file-write'] });
    expect(capturedOptions?.tools as string[]).toContain('Skill');
  });

  it('routes planMode through the deny-groups (no per-adapter plan-mode path left)', async () => {
    await run({ planMode: true });
    const tools = capturedOptions?.tools as string[];
    // file-write + shell denied; reads and web still available to research with.
    expect(tools).toEqual(expect.arrayContaining(['Read', 'Grep', 'WebFetch']));
    expect(tools).not.toContain('Write');
    expect(tools).not.toContain('Bash');
  });

  // AC `ac-in-plan-mode-the-claude-code-read-only-a`: the plan-mode allowlist names
  // every current alias of the task-tracking family and the ToolSearch discovery gate.
  it('in plan mode the allowlist names every task-tracking alias and ToolSearch', async () => {
    await run({ planMode: true });
    const tools = capturedOptions?.tools as string[];
    expect(tools).toEqual(
      expect.arrayContaining(['TodoWrite', 'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList', 'ToolSearch']),
    );
  });
});

describe('claude-code tool gating — a deny outranks everything else', () => {
  it('strips a denied tool from autoApproveTools rather than letting it re-widen', async () => {
    await run({ disallowedToolGroups: ['shell'], autoApproveTools: ['Bash', 'Read'] });
    expect(capturedOptions?.allowedTools).toEqual(['Read']);
  });

  it('generates no path-scope allow rule for a denied group', async () => {
    await run({
      cwd: '/work',
      allowedPaths: ['/work/a'],
      disallowedToolGroups: ['file-write'],
    });
    const settings = capturedOptions?.settings as { permissions: { allow: string[]; deny: string[] } };
    // Reads are still allowed within the ceiling...
    expect(settings.permissions.allow.some((r) => r.startsWith('Read('))).toBe(true);
    // ...but the M18 deny is applied last: no Edit/Write allow rule is emitted
    // at all, so path-scope cannot re-widen the denied group.
    expect(settings.permissions.allow.some((r) => r.startsWith('Edit('))).toBe(false);
    expect(settings.permissions.allow.some((r) => r.startsWith('Write('))).toBe(false);
    // No rule names `Write(` on the deny side either: `Edit(…)` bounds `Write`.
    expect(settings.permissions.deny.some((r) => r.startsWith('Write('))).toBe(false);
  });

  it('still denies path-scope carve-outs for groups that remain allowed', async () => {
    await run({
      cwd: '/work',
      allowedPaths: ['/work/a'],
      disallowedPaths: ['/work/a/secret'],
      disallowedToolGroups: ['file-write'],
    });
    const settings = capturedOptions?.settings as { permissions: { deny: string[] } };
    expect(settings.permissions.deny).toEqual(
      expect.arrayContaining(['Read(//work/a/secret/**)']),
    );
    expect(settings.permissions.deny.some((r) => r.startsWith('Write('))).toBe(false);
  });
});

describe('claude-code tool gating — subagent propagation', () => {
  it('narrows a definition that names a denied tool, silently', async () => {
    const events = await run({
      disallowedToolGroups: ['shell'],
      subagents: [
        { name: 'helper', description: 'd', prompt: 'p', tools: ['Read', 'Bash'] },
      ],
    });
    const agents = capturedOptions?.agents as Record<string, { tools: string[]; disallowedTools: string[] }>;
    expect(agents.helper.tools).toEqual(['Read']);
    expect(agents.helper.disallowedTools).toEqual(expect.arrayContaining(['Bash']));
    // Silently: naming a denied tool is not an error and does not fail the run.
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('gives a definition with no toolset the run\'s residual allow-list', async () => {
    await run({
      disallowedToolGroups: ['shell'],
      subagents: [{ name: 'helper', description: 'd', prompt: 'p' }],
    });
    const agents = capturedOptions?.agents as Record<string, { tools: string[] }>;
    expect(agents.helper.tools).not.toContain('Bash');
    expect(agents.helper.tools).toContain('Read');
  });
});

describe('claude-code tool gating — the porous-combination warning', () => {
  it('warns exactly once when file-write is denied but the shell is live', async () => {
    const events = await run({ disallowedToolGroups: ['file-write'] });
    const warnings = events.filter(
      (e) => e.type === 'warning' && /not a filesystem boundary/i.test(e.message),
    );
    expect(warnings).toHaveLength(1);
  });

  it('does not warn once the shell is denied too', async () => {
    const events = await run({ disallowedToolGroups: ['file-write', 'shell'] });
    expect(
      events.filter((e) => e.type === 'warning' && /not a filesystem boundary/i.test(e.message)),
    ).toEqual([]);
  });

  it('does not block the run', async () => {
    const events = await run({ disallowedToolGroups: ['file-read'] });
    expect(events.some((e) => e.type === 'result')).toBe(true);
  });
});

describe('claude-code tool gating — refusal', () => {
  it('refuses an unknown group before dispatch, with nothing sent to the SDK', async () => {
    const events = await run({ disallowedToolGroups: ['shel' as 'shell'] });
    const errors = events.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].error).toBeInstanceOf(AdapterToolPolicyError);
    expect(errors[0].phase).toBe('init');
    // Nothing ran: no result, and the SDK was never called.
    expect(events.some((e) => e.type === 'result')).toBe(false);
    expect(queryCalls).toBe(0);
  });

  it('does not throw out of the iterator — the refusal is an event', async () => {
    await expect(run({ disallowedToolGroups: ['nope' as 'shell'] })).resolves.toBeDefined();
  });
});

describe('claude-code tool gating — the delegation group (0.9.12)', () => {
  const DELEGATION_CONTINUATION = ['SendMessage', 'ListAgents', 'ListPeers'];

  it('keeps the delegation family in the allow-list when another group is denied', async () => {
    // Without these the model can SPAWN a helper under a deny but never CONTINUE it —
    // measured at 0.3.263: `SendMessage: false` at system:init, and the model reports
    // the tool does not exist. They are deferred (discovery-gate only), so they must be
    // named explicitly rather than derived from any catalog.
    await run({ disallowedToolGroups: ['file-write'] });
    const tools = capturedOptions?.tools as string[];
    expect(tools).toEqual(expect.arrayContaining(['Agent', 'Task', ...DELEGATION_CONTINUATION]));
  });

  it('denying `delegation` removes spawn AND continuation, with a backstop naming every alias', async () => {
    await run({ disallowedToolGroups: ['delegation'] });
    const tools = capturedOptions?.tools as string[];
    for (const t of ['Agent', 'Task', ...DELEGATION_CONTINUATION]) expect(tools).not.toContain(t);
    expect(capturedOptions?.disallowedTools).toEqual(
      expect.arrayContaining(['Agent', 'Task', ...DELEGATION_CONTINUATION]),
    );
    // A deny removes a capability class, not unrelated tools: reads and planning stay.
    expect(tools).toEqual(expect.arrayContaining(['Read', 'Bash', 'TodoWrite', 'ExitPlanMode']));
  });

  it('planMode does not deny delegation — a plan-mode run may still delegate its research', async () => {
    await run({ planMode: true });
    const tools = capturedOptions?.tools as string[];
    expect(tools).toEqual(expect.arrayContaining(['Agent', ...DELEGATION_CONTINUATION]));
    expect(tools).not.toContain('Bash');
    expect(tools).not.toContain('Write');
  });

  it('classifies the task inspector/stopper as `shell`, under every alias the SDK canonicalises', async () => {
    await run({ disallowedToolGroups: ['shell'] });
    const deny = capturedOptions?.disallowedTools as string[];
    expect(deny).toEqual(
      expect.arrayContaining([
        'TaskOutput',
        'BashOutput',
        'AgentOutput',
        'BashOutputTool',
        'AgentOutputTool',
        'TaskStop',
        'KillBash',
        'KillShell',
      ]),
    );
    // ...and with shell allowed they are present — previously they were stripped by
    // any deny at all, because the inventory did not know their canonical names.
    await run({ disallowedToolGroups: ['web'] });
    expect(capturedOptions?.tools).toEqual(expect.arrayContaining(['TaskOutput', 'TaskStop']));
  });

  it('keeps every known built-in outside the denied and the implied groups in the residual allow-list', async () => {
    // Rewritten for 0.15.0: "no capability of a denied group ⇒ kept" is retired — on
    // claude-code a `web` deny also implies `orchestration` (M18/A01). What stays is
    // that nothing OUTSIDE the denied and implied groups is lost: core, every other
    // group, every alias.
    const { claudeCodeKnownBuiltins, CLAUDE_CODE_TOOL_GROUPS } = await import('./claude-code.js');
    await run({ disallowedToolGroups: ['web'] });
    const tools = new Set(capturedOptions?.tools as string[]);
    // The harness scheduling tools are known but hard-suppressed on every run (A01).
    const excluded = new Set([...CLAUDE_CODE_TOOL_GROUPS.web, ...CLAUDE_CODE_TOOL_GROUPS.orchestration, ...SUPPRESSED]);
    const missing = claudeCodeKnownBuiltins().filter((t) => !excluded.has(t) && !tools.has(t));
    expect(missing).toEqual([]);
  });

  // AC `ac-the-delegation-tools-are-present-in-t`.
  it('keeps the delegation tools whenever a group is denied and `delegation` is not among them', async () => {
    const { buildClaudeCodeToolPolicy, CLAUDE_CODE_TOOL_GROUPS } = await import('./claude-code.js');
    const others = ALL_TOOL_GROUPS.filter((g) => g !== 'delegation');
    const cases: ToolGroup[][] = [...others.map((g) => [g]), others];
    for (const groups of cases) {
      const allow = buildClaudeCodeToolPolicy(groups)!.allow;
      expect(allow, groups.join(',')).toEqual(expect.arrayContaining(CLAUDE_CODE_TOOL_GROUPS.delegation));
    }
    expect(CLAUDE_CODE_TOOL_GROUPS.delegation).toEqual(['Agent', 'Task', 'SendMessage', 'ListAgents', 'ListPeers']);
  });
});

// A01 "Tool inventory classification" (0.15.0): every built-in is a group member,
// `core` or adapter-suppressed.
describe('claude-code tool gating — the eight-group classification', () => {
  // AC `ac-on-claude-code-with-every-group-denie`.
  it('with every group denied offers exactly the seven core identifiers', async () => {
    const { CLAUDE_CODE_CORE_TOOLS } = await import('./claude-code.js');
    const CORE = ['TodoWrite', 'TaskCreate', 'TaskGet', 'TaskUpdate', 'TaskList', 'ToolSearch', 'AskUserQuestion'];
    expect([...CLAUDE_CODE_CORE_TOOLS].sort()).toEqual([...CORE].sort());
    await run({ disallowedToolGroups: [...ALL_TOOL_GROUPS] });
    expect([...(capturedOptions?.tools as string[])].sort()).toEqual([...CORE].sort());
  });

  // AC `ac-on-claude-code-denying-product-surfac`.
  it('denying `product-surface` leaves ExitPlanMode absent from the allowlist (options.tools)', async () => {
    await run({ disallowedToolGroups: ['product-surface'] });
    const tools = capturedOptions?.tools as string[];
    expect(tools).not.toContain('ExitPlanMode');
    expect(tools).not.toContain('EnterPlanMode');
    expect(capturedOptions?.disallowedTools).toEqual(expect.arrayContaining(['ExitPlanMode', 'EnterPlanMode']));
    // No capability group is touched: the run can still read, write, run and delegate.
    expect(tools).toEqual(expect.arrayContaining(['Read', 'Write', 'Bash', 'Agent', 'ReadMcpResource']));
  });

  it('a capability deny keeps product-surface — planMode keeps ExitPlanMode in the allowlist (options.tools)', async () => {
    await run({ planMode: true });
    expect(capturedOptions?.tools as string[]).toEqual(expect.arrayContaining(['ExitPlanMode', 'EnterPlanMode']));
  });

  // AC `ac-on-claude-code-denying-mcp-resources`.
  it('denying `mcp-resources` leaves ReadMcpResource absent under both spellings', async () => {
    await run({ disallowedToolGroups: ['mcp-resources'] });
    const tools = capturedOptions?.tools as string[];
    const deny = capturedOptions?.disallowedTools as string[];
    for (const t of ['ReadMcpResource', 'ReadMcpResourceTool']) {
      expect(tools).not.toContain(t);
      expect(deny).toContain(t);
    }
    for (const t of ['ListMcpResources', 'ListMcpResourcesTool', 'ReadMcpResourceDir', 'ReadMcpResourceDirTool', 'RefreshMcpTools']) {
      expect(tools).not.toContain(t);
    }
  });

  it('moves Workflow and RemoteTrigger out of `delegation` into `orchestration`', async () => {
    await run({ disallowedToolGroups: ['orchestration'] });
    const tools = capturedOptions?.tools as string[];
    expect(tools).not.toContain('Workflow');
    expect(tools).not.toContain('RemoteTrigger');
    expect(tools).toEqual(expect.arrayContaining(['Agent', 'Task', 'SendMessage', 'ListAgents', 'ListPeers']));
  });

  it('classifies Skill as the sole `skills` member, not a `shell` member', async () => {
    const { CLAUDE_CODE_TOOL_GROUPS } = await import('./claude-code.js');
    expect(CLAUDE_CODE_TOOL_GROUPS.skills).toEqual(['Skill']);
    for (const g of ALL_TOOL_GROUPS.filter((x) => x !== 'skills')) {
      expect(CLAUDE_CODE_TOOL_GROUPS[g], g).not.toContain('Skill');
    }
  });

  it('classifies every known name exactly once — 56 identifiers plus 12 aliases, 68 names', async () => {
    const { claudeCodeKnownBuiltins, CLAUDE_CODE_TOOL_GROUPS, CLAUDE_CODE_CORE_TOOLS } = await import('./claude-code.js');
    const all = claudeCodeKnownBuiltins();
    expect(new Set(all).size).toBe(all.length);
    expect(all).toHaveLength(68);
    expect(CLAUDE_CODE_CORE_TOOLS).toHaveLength(7);
    expect(SUPPRESSED).toHaveLength(8);
    // Names per group, aliases included (A01 counts identifiers: 5/1/4/6/2/3/2/10/4/4).
    const sizes = Object.fromEntries(ALL_TOOL_GROUPS.map((g) => [g, CLAUDE_CODE_TOOL_GROUPS[g].length]));
    expect(sizes).toEqual({
      shell: 11,
      skills: 1,
      'file-read': 4,
      'file-write': 6,
      web: 2,
      delegation: 5,
      orchestration: 2,
      'product-surface': 10,
      'product-files': 5,
      'mcp-resources': 7,
    });
    // Exactly the ten vocabulary groups, no more.
    expect(Object.keys(CLAUDE_CODE_TOOL_GROUPS).sort()).toEqual([...ALL_TOOL_GROUPS].sort());
  });

  it('blocks an unknown built-in under any single deny', async () => {
    const { buildClaudeCodeToolPolicy } = await import('./claude-code.js');
    for (const g of ALL_TOOL_GROUPS) {
      expect(buildClaudeCodeToolPolicy([g])!.allow, g).not.toContain('SomeFutureBuiltin');
    }
  });

  it('returns no policy when nothing is denied', async () => {
    const { buildClaudeCodeToolPolicy } = await import('./claude-code.js');
    expect(buildClaudeCodeToolPolicy([])).toBeUndefined();
  });

  // AC `ac-on-claude-code-denying-only-web-leave`.
  it('denying only `web` leaves Workflow absent — the implied `orchestration` deny', async () => {
    await run({ disallowedToolGroups: ['web'] });
    const tools = capturedOptions?.tools as string[];
    const deny = capturedOptions?.disallowedTools as string[];
    for (const t of ['Workflow', 'RemoteTrigger']) {
      expect(tools).not.toContain(t);
      expect(deny).toContain(t);
    }
    // Delegation is untouched: the run still spawns and continues helpers.
    expect(tools).toEqual(expect.arrayContaining(['Agent', 'Task', 'SendMessage', 'ListAgents', 'ListPeers']));
  });

  it('implies `orchestration` from each capability group and from `delegation`, never from the others', async () => {
    for (const g of ['shell', 'file-read', 'file-write', 'web', 'delegation'] as const) {
      await run({ disallowedToolGroups: [g] });
      expect(capturedOptions?.tools as string[], g).not.toContain('Workflow');
    }
    for (const g of ['product-surface', 'mcp-resources'] as const) {
      await run({ disallowedToolGroups: [g] });
      expect(capturedOptions?.tools as string[], g).toEqual(expect.arrayContaining(['Workflow', 'RemoteTrigger']));
    }
  });

  it('the plan-mode preset implies `orchestration` and `product-files` but keeps the plan-mode tools', async () => {
    await run({ planMode: true });
    const tools = capturedOptions?.tools as string[];
    expect(tools).not.toContain('Workflow');
    expect(tools).not.toContain('RemoteTrigger');
    expect(tools).toEqual(expect.arrayContaining(['EnterPlanMode', 'ExitPlanMode']));
    for (const t of ['SendUserMessage', 'Artifact', 'DesignSync', 'Projects']) {
      expect(tools, t).not.toContain(t);
    }
  });

  it('carries the implied `orchestration` deny into every subagent definition', async () => {
    await run({
      disallowedToolGroups: ['web'],
      subagents: [
        { name: 'pinned', description: 'd', prompt: 'p', tools: ['Read', 'Workflow'] },
        { name: 'inherits', description: 'd', prompt: 'p' },
      ],
    });
    const agents = capturedOptions?.agents as Record<string, { tools?: string[]; disallowedTools?: string[] }>;
    expect(agents.pinned.tools).toEqual(['Read']);
    expect(agents.inherits.tools).not.toContain('Workflow');
    for (const a of Object.values(agents)) {
      expect(a.disallowedTools).toEqual(expect.arrayContaining(['Workflow', 'RemoteTrigger']));
    }
  });
});

// A01 Edge cases / M18 Edge cases: a file deny implies `product-files` (D18),
// shell and web denies leave it, and the plan-mode tools stay offered.
const PRODUCT_FILES = ['SendUserMessage', 'Brief', 'Artifact', 'DesignSync', 'Projects'];

describe('claude-code tool gating — the product-files implication and the plan-mode tools', () => {
  // AC: denying only `file-write` leaves `SendUserMessage` absent from the tools offered.
  it('denying only `file-write` removes the product-files tools, backstopped in disallowedTools', async () => {
    await run({ disallowedToolGroups: ['file-write'] });
    const tools = capturedOptions?.tools as string[];
    const deny = capturedOptions?.disallowedTools as string[];
    for (const t of PRODUCT_FILES) {
      expect(tools, t).not.toContain(t);
      expect(deny, t).toContain(t);
    }
    // The plan-mode tools are product-surface, untouched by a file deny.
    expect(tools).toContain('ExitPlanMode');
  });

  // AC: denying only `shell` leaves `SendUserMessage` in the tools offered.
  it('denying only `shell` keeps the product-files tools offered', async () => {
    await run({ disallowedToolGroups: ['shell'] });
    const tools = capturedOptions?.tools as string[];
    const deny = capturedOptions?.disallowedTools as string[];
    for (const t of PRODUCT_FILES) {
      expect(tools, t).toContain(t);
      expect(deny, t).not.toContain(t);
    }
  });

  it('denying only `web` keeps the product-files tools offered', async () => {
    await run({ disallowedToolGroups: ['web'] });
    const tools = capturedOptions?.tools as string[];
    const deny = capturedOptions?.disallowedTools as string[];
    for (const t of PRODUCT_FILES) {
      expect(tools, t).toContain(t);
      expect(deny, t).not.toContain(t);
    }
  });

  // AC `ac-on-claude-code-under-soft-path-scope-9` and `ac-on-claude-code-under-soft-path-scope-10`:
  // soft path-scope with `planMode: true` keeps ExitPlanMode and EnterPlanMode in the allowlist (options.tools).
  it('under soft path-scope with planMode, ExitPlanMode and EnterPlanMode are in the allowlist (options.tools)', async () => {
    await run({ cwd: '/work', allowedPaths: ['/work/a'], planMode: true });
    expect(capturedOptions?.permissionMode).toBe('dontAsk');
    const tools = capturedOptions?.tools as string[];
    expect(tools).toContain('ExitPlanMode');
    expect(tools).toContain('EnterPlanMode');
  });

  // AC: `planMode: true` and no path field keeps ExitPlanMode in the allowlist (options.tools).
  it('planMode with no path field keeps ExitPlanMode in the allowlist (options.tools), and the product-files tools are absent', async () => {
    await run({ planMode: true });
    expect(capturedOptions?.permissionMode).toBe('bypassPermissions');
    const tools = capturedOptions?.tools as string[];
    expect(tools).toContain('ExitPlanMode');
    expect(tools).toContain('EnterPlanMode');
    for (const t of PRODUCT_FILES) {
      expect(tools, t).not.toContain(t);
    }
  });

  it('file-read denied with autoApproveTools [SendUserMessage] leaves SendUserMessage absent', async () => {
    await run({ disallowedToolGroups: ['file-read'], autoApproveTools: ['SendUserMessage'] });
    expect(capturedOptions?.tools as string[]).not.toContain('SendUserMessage');
    expect(capturedOptions?.disallowedTools as string[]).toContain('SendUserMessage');
    expect((capturedOptions?.allowedTools as string[] | undefined) ?? []).not.toContain('SendUserMessage');
  });

  it('keepToolGroups without product-files, no path-scope, denies the four tools through the complement', async () => {
    await run({ keepToolGroups: ['shell', 'skills', 'file-read', 'file-write', 'web', 'delegation'] });
    expect(capturedOptions?.permissionMode).toBe('bypassPermissions');
    const tools = capturedOptions?.tools as string[];
    const deny = capturedOptions?.disallowedTools as string[];
    for (const t of PRODUCT_FILES) {
      expect(tools, t).not.toContain(t);
      expect(deny, t).toContain(t);
    }
    // The kept groups stay.
    expect(tools).toEqual(expect.arrayContaining(['Bash', 'Read', 'Write', 'WebFetch', 'Agent']));
  });

  it('under soft path-scope with file-write denied, product-files is reported denied by implication, not hidden', async () => {
    const { probeToolGating } = await import('../tool-groups.js');
    const reports = probeToolGating('claude-code', ['file-write'], {
      pathScope: 'soft',
      pathFields: ['allowedPaths'],
    });
    const pf = reports.filter((r) => r.group === 'product-files');
    expect(pf).toHaveLength(1);
    expect(pf[0].impliedBy).toEqual(['file-write']);
    expect(pf[0].restoredBy).toBeUndefined();

    await run({ cwd: '/work', allowedPaths: ['/work/a'], disallowedToolGroups: ['file-write'] });
    expect(capturedOptions?.permissionMode).toBe('dontAsk');
    const tools = capturedOptions?.tools as string[];
    const deny = capturedOptions?.disallowedTools as string[];
    for (const t of PRODUCT_FILES) {
      expect(tools, t).not.toContain(t);
      // Denied, not hidden: a hidden group never reaches disallowedTools.
      expect(deny, t).toContain(t);
    }
  });
});

// The alias map A01's inventory attaches to its identifiers: 12 aliases.
const ALIASES: Record<string, string> = {
  BashOutput: 'TaskOutput',
  AgentOutput: 'TaskOutput',
  BashOutputTool: 'TaskOutput',
  AgentOutputTool: 'TaskOutput',
  KillBash: 'TaskStop',
  KillShell: 'TaskStop',
  Task: 'Agent',
  ListPeers: 'ListAgents',
  Brief: 'SendUserMessage',
  ListMcpResources: 'ListMcpResourcesTool',
  ReadMcpResource: 'ReadMcpResourceTool',
  ReadMcpResourceDir: 'ReadMcpResourceDirTool',
};

describe('claude-code built-in inventory — identifiers per group (A01 Tool inventory classification)', () => {
  it('counts 56 identifiers plus 12 aliases — shell 5, skills 1, 68 names', async () => {
    const { claudeCodeKnownBuiltins, CLAUDE_CODE_TOOL_GROUPS } = await import('./claude-code.js');
    const all = claudeCodeKnownBuiltins();
    expect(all).toHaveLength(68);
    expect(Object.keys(ALIASES)).toHaveLength(12);
    for (const [alias, id] of Object.entries(ALIASES)) {
      expect(all, alias).toContain(alias);
      expect(all, id).toContain(id);
    }
    const identifiers = (names: readonly string[]) => names.filter((n) => !(n in ALIASES));
    expect(identifiers(all)).toHaveLength(56);
    const sizes = Object.fromEntries(
      ALL_TOOL_GROUPS.map((g) => [g, identifiers(CLAUDE_CODE_TOOL_GROUPS[g]).length]),
    );
    expect(sizes).toEqual({
      shell: 5,
      skills: 1,
      'file-read': 4,
      'file-write': 6,
      web: 2,
      delegation: 3,
      orchestration: 2,
      'product-surface': 10,
      'product-files': 4,
      'mcp-resources': 4,
    });
    // An alias sits in its identifier's group.
    for (const [alias, id] of Object.entries(ALIASES)) {
      const groupOf = (n: string) => ALL_TOOL_GROUPS.find((g) => CLAUDE_CODE_TOOL_GROUPS[g].includes(n));
      expect(groupOf(alias), alias).toBe(groupOf(id));
    }
  });
});

describe('claude-code reach table (A01 reach columns, M15 hiding rule)', () => {
  it('lists every grouped and core name, never an adapter-suppressed one', async () => {
    const { CLAUDE_CODE_REACH, claudeCodeKnownBuiltins } = await import('./claude-code.js');
    const expected = claudeCodeKnownBuiltins().filter((n) => !SUPPRESSED.includes(n));
    expect(Object.keys(CLAUDE_CODE_REACH).sort()).toEqual([...expected].sort());
    expect(Object.keys(CLAUDE_CODE_REACH)).toHaveLength(60);
  });

  it('an alias carries its identifier\'s classes', async () => {
    const { CLAUDE_CODE_REACH } = await import('./claude-code.js');
    for (const [alias, id] of Object.entries(ALIASES)) {
      expect(CLAUDE_CODE_REACH[alias], alias).toEqual(CLAUDE_CODE_REACH[id]);
    }
  });

  it('unconfinable at soft: Bash, Monitor, REPL, Skill, Workflow, RemoteTrigger and product-files; at hard: Workflow, RemoteTrigger and product-files', async () => {
    const { CLAUDE_CODE_REACH } = await import('./claude-code.js');
    const unconfinable = (s: 'soft' | 'hard') =>
      Object.entries(CLAUDE_CODE_REACH)
        .filter(([, r]) => r[s] === 'unconfinable')
        .map(([n]) => n)
        .sort();
    const productFiles = ['Artifact', 'Brief', 'DesignSync', 'Projects', 'SendUserMessage'];
    expect(unconfinable('soft')).toEqual(
      [...productFiles, 'Bash', 'Monitor', 'REPL', 'RemoteTrigger', 'Skill', 'Workflow'].sort(),
    );
    expect(unconfinable('hard')).toEqual([...productFiles, 'RemoteTrigger', 'Workflow'].sort());
    // The OS sandbox bounds what permission rules cannot.
    for (const n of ['Bash', 'Monitor', 'REPL', 'Skill']) {
      expect(CLAUDE_CODE_REACH[n], n).toEqual({ soft: 'unconfinable', hard: 'path-ruled' });
    }
  });

  it('the file tools are path-ruled at both strengths; the worktree tools are none', async () => {
    const { CLAUDE_CODE_REACH } = await import('./claude-code.js');
    for (const n of ['Read', 'Grep', 'Glob', 'NotebookRead', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit']) {
      expect(CLAUDE_CODE_REACH[n], n).toEqual({ soft: 'path-ruled', hard: 'path-ruled' });
    }
    for (const n of ['EnterWorktree', 'ExitWorktree', 'TaskOutput', 'TaskStop', 'WebFetch', 'Agent', 'SendMessage']) {
      expect(CLAUDE_CODE_REACH[n], n).toEqual({ soft: 'none', hard: 'none' });
    }
  });

  it('NotebookEdit is path-ruled at both strengths (Edit(…) bounds it, live 2026-12-27)', async () => {
    const { CLAUDE_CODE_REACH } = await import('./claude-code.js');
    expect(CLAUDE_CODE_REACH.NotebookEdit).toEqual({ soft: 'path-ruled', hard: 'path-ruled' });
  });

  it('under soft path-scope ClaudeDesign is offered and callable through a by-name allow rule', async () => {
    await run({ cwd: '/work', allowedPaths: ['/work/a'] });
    expect(capturedOptions?.permissionMode).toBe('dontAsk');
    expect(capturedOptions?.tools as string[]).toContain('ClaudeDesign');
    const settings = capturedOptions?.settings as { permissions: { allow: string[] } };
    expect(settings.permissions.allow).toContain('ClaudeDesign');
  });

  it('product-surface is none at both strengths; product-files is unconfinable at both', async () => {
    const { CLAUDE_CODE_REACH, CLAUDE_CODE_TOOL_GROUPS } = await import('./claude-code.js');
    expect(CLAUDE_CODE_REACH.ClaudeDesign).toEqual({ soft: 'none', hard: 'none' });
    for (const n of ['SendUserMessage', 'Brief', 'DesignSync', 'Projects', 'Artifact']) {
      expect(CLAUDE_CODE_REACH[n], n).toEqual({ soft: 'unconfinable', hard: 'unconfinable' });
    }
    for (const n of CLAUDE_CODE_TOOL_GROUPS['product-surface']) {
      expect(CLAUDE_CODE_REACH[n].soft, n).toBe('none');
    }
  });

  it('the groups holding an unconfinable identifier are exactly the groups pathScopeHiddenGroups hides', async () => {
    const { CLAUDE_CODE_REACH, CLAUDE_CODE_TOOL_GROUPS } = await import('./claude-code.js');
    const { pathScopeHiddenGroups, CLAUDE_CODE_RESTORABLE_IDENTIFIERS } = await import('../tool-groups.js');
    for (const s of ['soft', 'hard'] as const) {
      const fromTable = ALL_TOOL_GROUPS.filter((g) =>
        CLAUDE_CODE_TOOL_GROUPS[g].some((n) => CLAUDE_CODE_REACH[n][s] === 'unconfinable'),
      );
      expect(pathScopeHiddenGroups('claude-code', s), s).toEqual(fromTable);
      for (const g of fromTable) {
        expect(CLAUDE_CODE_RESTORABLE_IDENTIFIERS[g], g).toEqual(CLAUDE_CODE_TOOL_GROUPS[g]);
      }
    }
  });

  it('claudeCodeReachClass answers undefined for a name missing from the table', async () => {
    const { claudeCodeReachClass } = await import('./claude-code.js');
    expect(claudeCodeReachClass('Bash', 'soft')).toBe('unconfinable');
    expect(claudeCodeReachClass('Bash', 'hard')).toBe('path-ruled');
    expect(claudeCodeReachClass('SomeFutureBuiltin', 'soft')).toBeUndefined();
    expect(claudeCodeReachClass('ScheduleWakeup', 'soft')).toBeUndefined();
    expect(claudeCodeReachClass('constructor', 'soft')).toBeUndefined();
  });

  it('under path-scope the residual list is built with no deny, omits the hidden groups and blocks unknown names', async () => {
    const { buildClaudeCodeToolPolicy, CLAUDE_CODE_REACH } = await import('./claude-code.js');
    const soft = buildClaudeCodeToolPolicy([], { hiddenGroups: ['shell', 'skills', 'orchestration'], restored: [] })!;
    expect(soft).toBeDefined();
    expect(soft.deny).toEqual([]);
    for (const t of ['Bash', 'Monitor', 'REPL', 'TaskOutput', 'Skill', 'Workflow', 'RemoteTrigger']) {
      expect(soft.allow, t).not.toContain(t);
    }
    expect(soft.allow).toEqual(expect.arrayContaining(['Read', 'WebFetch', 'Agent', 'ToolSearch', 'ExitPlanMode']));
    expect(soft.allow.every((t) => t in CLAUDE_CODE_REACH)).toBe(true);
    expect(soft.allow).not.toContain('SomeFutureBuiltin');

    const hard = buildClaudeCodeToolPolicy([], { hiddenGroups: ['orchestration'], restored: [] })!;
    expect(hard.allow).toContain('Bash');
    expect(hard.allow).toContain('Skill');
    expect(hard.allow).not.toContain('Workflow');
    expect(hard.deny).toEqual([]);
  });

  it('restores only the named identifier of a hidden group, never a denied one', async () => {
    const { buildClaudeCodeToolPolicy } = await import('./claude-code.js');
    const p = buildClaudeCodeToolPolicy(['web', 'orchestration'], {
      hiddenGroups: ['shell', 'skills'],
      restored: ['Skill', 'WebFetch', 'Workflow'],
    })!;
    expect(p.allow).toContain('Skill');
    expect(p.allow).not.toContain('Bash');
    expect(p.allow).not.toContain('WebFetch');
    expect(p.allow).not.toContain('Workflow');
    // The deny carries the layer-1 groups only, never a hidden identifier.
    expect(p.deny).toEqual(expect.arrayContaining(['WebFetch', 'WebSearch', 'Workflow', 'RemoteTrigger']));
    expect(p.deny).not.toContain('Bash');
    expect(p.deny).not.toContain('Skill');
  });
});

describe('claude-code built-in inventory — drift guard against the pinned SDK', () => {
  it('knows every tool the SDK publishes an input schema for', async () => {
    // The residual allow-list is only correct against a COMPLETE inventory: a name the
    // inventory does not know is a gate that fails closed on it at the next deny.
    // At 0.9.11 the inventory knew 24 names against a catalog of 45. This guard fails
    // on the next pin bump that adds a tool, which is when the table must be audited.
    const { readFileSync } = await import('node:fs');
    // The package's `exports` map hides both package.json and sdk-tools.d.ts from
    // resolution, so read the installed copy by path.
    const dts = readFileSync(
      new URL('../../node_modules/@anthropic-ai/claude-agent-sdk/sdk-tools.d.ts', import.meta.url),
      'utf8',
    );
    const start = dts.indexOf('export type ToolInputSchemas');
    const union = dts.slice(start, dts.indexOf(';', start));
    const schemaNames = [...union.matchAll(/\|\s*(\w+)Input\b/g)].map((m) => m[1]);
    expect(schemaNames.length, 'parsed the ToolInputSchemas union').toBeGreaterThan(40);

    // Schema names that differ from the tool name the model sees.
    const TOOL_NAME: Record<string, string | null> = {
      FileRead: 'Read',
      FileEdit: 'Edit',
      FileWrite: 'Write',
      ListMcpResources: 'ListMcpResourcesTool',
      ReadMcpResource: 'ReadMcpResourceTool',
      ReadMcpResourceDir: 'ReadMcpResourceDirTool',
      // The generic MCP tool-call schema — every MCP tool is `mcp__*`, never gated by group.
      Mcp: null,
    };
    const { claudeCodeKnownBuiltins } = await import('./claude-code.js');
    const known = new Set(claudeCodeKnownBuiltins());
    const unknown = schemaNames
      .map((n) => (n in TOOL_NAME ? TOOL_NAME[n] : n))
      .filter((n): n is string => n !== null && !known.has(n));
    // A01 L7, verified-pin log row 2026-12-28, finding (b): `OfferChromeSetup` appears in
    // sdk-tools.d.ts at the 0.3.358 pin and is deliberately left unclassified until the live
    // sdk-surface-probe leg 1 shows whether the engine exposes it. Until then M18's
    // unknown-name rule blocks it under any deny. Any OTHER unknown name still fails here.
    // `McpTaskCheck` and `SavePlugin` never show up here: they have NO input schema in
    // sdk-tools.d.ts. They come from the system:init evidence of the same row (2026-12-28,
    // finding (b)) and sit in CLAUDE_CODE_UNCLASSIFIED_ENGINE_TOOLS (adapter-suppressed).
    // `SendToProject` and `SendToProjectContext` have no input schema in sdk-tools.d.ts
    // either: they come from the control catalog of sdk-surface-probe leg 4 (the call that
    // installs canUseTool; L7 row 2026-12-28, finding (s)) and sit in the same list.
    const PENDING_AUDIT = ['OfferChromeSetup'];
    expect(unknown, 'add these to CLAUDE_CODE_TOOL_GROUPS or CLAUDE_CODE_CORE_TOOLS').toEqual(PENDING_AUDIT);
  });

  it('assigns every known built-in to at most one place', async () => {
    const { claudeCodeKnownBuiltins } = await import('./claude-code.js');
    const all = claudeCodeKnownBuiltins();
    const dupes = all.filter((t, i) => all.indexOf(t) !== i);
    expect(dupes).toEqual([]);
  });
});

// A01 "Scheduling (harness) — hard-suppressed" / M13 inert-harness-tool.
// Verifies AC `ac-the-claude-code-adapter-does-not-offer-t`: the scheduling
// family is never offered to the model, with no config gate to re-enable it.
describe('claude-code hard-suppresses the harness scheduling tools', () => {
  it('with no denied groups: disallowedTools ⊇ the four, tools unset, CLAUDE_CODE_DISABLE_CRON=1', async () => {
    await run({});
    expect(capturedOptions?.tools).toBeUndefined();
    expect(capturedOptions?.disallowedTools).toEqual(expect.arrayContaining(SUPPRESSED));
    expect((capturedOptions?.env as Record<string, string>).CLAUDE_CODE_DISABLE_CRON).toBe('1');
  });

  it('with a denied group: the four are in disallowedTools and never in the allow-list', async () => {
    await run({ disallowedToolGroups: ['shell'] });
    const tools = capturedOptions?.tools as string[];
    const deny = capturedOptions?.disallowedTools as string[];
    expect(deny).toEqual(expect.arrayContaining([...SUPPRESSED, 'Bash']));
    for (const t of SUPPRESSED) expect(tools).not.toContain(t);
    expect(new Set(deny).size).toBe(deny.length);
  });

  it('strips the four from autoApproveTools', async () => {
    await run({ autoApproveTools: ['ScheduleWakeup', 'CronCreate', 'Read'] });
    expect(capturedOptions?.allowedTools).toEqual(['Read']);
  });

  it('custom_env cannot switch CLAUDE_CODE_DISABLE_CRON off', async () => {
    await run({
      architectureConfig: { custom_env: { CLAUDE_CODE_DISABLE_CRON: '0', FOO: 'bar' } },
    });
    const env = capturedOptions?.env as Record<string, string>;
    expect(env.CLAUDE_CODE_DISABLE_CRON).toBe('1');
    expect(env.FOO).toBe('bar');
  });

  // A01 "Task tracking (M16) — tools enabled on every run".
  // AC `ac-the-claude-code-adapter-sets-claude-c`.
  it('sets CLAUDE_CODE_ENABLE_TODO_TOOLS=1 with no tool policy', async () => {
    await run({});
    expect((capturedOptions?.env as Record<string, string>).CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('1');
  });

  it('sets CLAUDE_CODE_ENABLE_TODO_TOOLS=1 with a denied group', async () => {
    await run({ disallowedToolGroups: ['shell'] });
    expect((capturedOptions?.env as Record<string, string>).CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('1');
  });

  it('sets CLAUDE_CODE_ENABLE_TODO_TOOLS=1 in plan mode', async () => {
    await run({ planMode: true });
    expect((capturedOptions?.env as Record<string, string>).CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('1');
  });

  // AC `ac-a-claude-code-enable-todo-tools-entry`: layered below custom_env,
  // the opposite precedence of CLAUDE_CODE_DISABLE_CRON.
  it('a custom_env CLAUDE_CODE_ENABLE_TODO_TOOLS entry replaces the adapter value; DISABLE_CRON stays 1', async () => {
    await run({
      architectureConfig: { custom_env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: '0' } },
    });
    const env = capturedOptions?.env as Record<string, string>;
    expect(env.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('0');
    expect(env.CLAUDE_CODE_DISABLE_CRON).toBe('1');
  });

  it('suppresses the four in subagent definitions, with or without a denied group', async () => {
    const subagents = [{ name: 'helper', description: 'd', prompt: 'p', tools: ['Read', 'ScheduleWakeup'] }];
    for (const disallowedToolGroups of [[], ['shell']] as const) {
      await run({ subagents, disallowedToolGroups: [...disallowedToolGroups] });
      const agents = capturedOptions?.agents as Record<string, { tools: string[]; disallowedTools: string[] }>;
      expect(agents.helper.disallowedTools).toEqual(expect.arrayContaining(SUPPRESSED));
      expect(agents.helper.tools).toEqual(['Read']);
    }
  });

  it('leaves Monitor available when shell is not denied', async () => {
    await run({ disallowedToolGroups: ['web'] });
    expect(capturedOptions?.tools as string[]).toContain('Monitor');
    expect(capturedOptions?.disallowedTools as string[]).not.toContain('Monitor');
  });
});

// A01 "Engine tools the adapter has not yet classified — always removed".
// Verifies AC `ac-the-claude-code-adapter-does-not-offe` (`McpTaskCheck` and
// `SavePlugin`) and AC `ac-the-claude-code-adapter-does-not-offer-sendtoproject`
// (`SendToProject` and `SendToProjectContext`): none of the four is ever offered
// to the model, with or without a tool policy.
describe('claude-code removes the unclassified engine tools (McpTaskCheck, SavePlugin, SendToProject, SendToProjectContext)', () => {
  const ENGINE = ['McpTaskCheck', 'SavePlugin', 'SendToProject', 'SendToProjectContext'];

  it('exports the four names and folds them into the adapter-suppressed set', async () => {
    const { CLAUDE_CODE_UNCLASSIFIED_ENGINE_TOOLS, CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS } = await import(
      './claude-code.js'
    );
    expect(CLAUDE_CODE_UNCLASSIFIED_ENGINE_TOOLS).toEqual(ENGINE);
    expect(SUPPRESSED).toEqual([...CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS, ...ENGINE]);
    // The scheduling list keeps its own meaning.
    for (const t of ENGINE) expect(CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS).not.toContain(t);
  });

  it('with no tool policy: tools unset, disallowedTools carries all four', async () => {
    await run({});
    expect(capturedOptions?.tools).toBeUndefined();
    expect(capturedOptions?.disallowedTools).toEqual(expect.arrayContaining(ENGINE));
  });

  it('with a denied group: all four in disallowedTools and never in tools', async () => {
    await run({ disallowedToolGroups: ['shell'] });
    const tools = capturedOptions?.tools as string[];
    const deny = capturedOptions?.disallowedTools as string[];
    expect(deny).toEqual(expect.arrayContaining(ENGINE));
    for (const t of ENGINE) expect(tools).not.toContain(t);
    expect(new Set(deny).size).toBe(deny.length);
  });

  it('under path-scope: all four in disallowedTools and never in tools', async () => {
    await run({ cwd: '/work', allowedPaths: ['/work/a'] });
    const tools = capturedOptions?.tools as string[];
    expect(Array.isArray(tools)).toBe(true);
    expect(capturedOptions?.disallowedTools).toEqual(expect.arrayContaining(ENGINE));
    for (const t of ENGINE) expect(tools).not.toContain(t);
  });

  it('strips all four from autoApproveTools', async () => {
    await run({ autoApproveTools: ['McpTaskCheck', 'SavePlugin', 'SendToProject', 'SendToProjectContext', 'Read'] });
    expect(capturedOptions?.allowedTools).toEqual(['Read']);
  });

  it('carries all four in a subagent definition\'s disallowedTools', async () => {
    const subagents = [
      { name: 'helper', description: 'd', prompt: 'p', tools: ['Read', 'SavePlugin', 'SendToProject'] },
    ];
    for (const disallowedToolGroups of [[], ['shell']] as const) {
      await run({ subagents, disallowedToolGroups: [...disallowedToolGroups] });
      const agents = capturedOptions?.agents as Record<string, { tools: string[]; disallowedTools: string[] }>;
      expect(agents.helper.disallowedTools).toEqual(expect.arrayContaining(ENGINE));
      expect(agents.helper.tools).toEqual(['Read']);
    }
  });

  // AC `ac-the-claude-code-adapter-does-not-offer-sendtoproject`. The CLI advertises
  // both names only on a run that installs `canUseTool` — on this adapter a run with
  // `onUserInput` wired — so that configuration is covered alongside the others.
  it('never offers SendToProject or SendToProjectContext — no policy, group deny, path-scope, plan mode, onUserInput wired', async () => {
    const NAMES = ['SendToProject', 'SendToProjectContext'];
    const configs: Parameters<typeof createTestParams>[0][] = [
      {},
      { disallowedToolGroups: ['web'] },
      { cwd: '/work', allowedPaths: ['/work/a'] },
      { planMode: true },
      { onUserInput: async () => ({ action: 'accept', answers: [] }) },
    ];
    for (const config of configs) {
      capturedOptions = null;
      await run(config);
      const deny = capturedOptions?.disallowedTools as string[];
      expect(deny, JSON.stringify(Object.keys(config ?? {}))).toEqual(expect.arrayContaining(NAMES));
      const tools = capturedOptions?.tools;
      if (Array.isArray(tools)) {
        for (const t of NAMES) expect(tools, t).not.toContain(t);
      }
    }
  });
});
