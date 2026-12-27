// Unit tests: gemini maps M18 deny-groups onto `excludeTools`, which the SDK
// applies when the TOOL REGISTRY IS BUILT — before the approval policy runs. A
// denied tool is therefore never registered and an auto-approving `yolo` mode
// cannot bypass it.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { geminiExcludedTools, geminiPathScopeExcludedTools } from './gemini.js';
import {
  PLAN_MODE_DENY_GROUPS,
  ALL_TOOL_GROUPS,
  MEMBERLESS_ESCAPE_SURFACE,
  IMPLIED_NO_PRIMITIVE_ESCAPE_SURFACE,
  checkToolPolicy,
  probeToolGating,
  resolveDeniedGroups,
} from '../tool-groups.js';
import { probePathScope } from '../path-scope.js';
import { AdapterToolPolicyError } from '../types.js';
import type { RuntimeExecuteParams, UnifiedEvent } from '../types.js';
import { collectEvents } from '../utils.js';
import { createTestParams } from '../testing/helpers.js';

/** The params the adapter handed to the SDK's `Config` constructor, last run. */
let capturedConfig: Record<string, unknown> | null = null;

vi.mock('@google/gemini-cli-core', () => {
  class Config {
    storage = { getProjectTempDir: () => '/tmp/gemini-tool-gating-test' };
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
  return {
    Config,
    GeminiClient,
    LegacyAgentSession,
    AuthType: { USE_GEMINI: 'gemini-api-key' },
    MCPServerConfig: class {},
    MessageBusType: {},
    ToolConfirmationOutcome: {},
  };
});

beforeEach(() => {
  capturedConfig = null;
  process.env.GOOGLE_API_KEY ??= 'test-key';
});

async function runGemini(extra: Partial<RuntimeExecuteParams>): Promise<UnifiedEvent[]> {
  const { GeminiAdapter } = await import('./gemini.js');
  return collectEvents(
    new GeminiAdapter().execute(createTestParams({ model: 'gemini-2.5-pro', cwd: '/work', ...extra })),
    10_000,
  );
}

function excludedOf(config: Record<string, unknown> | null): string[] {
  return (config?.excludeTools as string[] | undefined) ?? [];
}

const SHELL_TRIO = ['run_shell_command', 'list_background_processes', 'read_background_output'];

const disallowedWarnings = (events: UnifiedEvent[]) =>
  events.filter(
    (e) => e.type === 'warning' && /disallowedPaths cannot be enforced/.test((e as { message: string }).message),
  );

describe('gemini path-scope (M15) — excludeTools, includeDirectories, warning', () => {
  it('hides the shell trio and withholds save_memory under allowedPaths; file-write stays offered', async () => {
    const events = await runGemini({ allowedPaths: ['/work/extra'] });
    expect(events.some((e) => e.type === 'adapter_ready')).toBe(true);
    const excluded = excludedOf(capturedConfig);
    for (const tool of [...SHELL_TRIO, 'save_memory']) expect(excluded, tool).toContain(tool);
    for (const tool of ['write_file', 'replace']) expect(excluded, tool).not.toContain(tool);
  });

  it('withholds save_memory and hides the shell trio under disallowedPaths alone', async () => {
    await runGemini({ disallowedPaths: ['/work/secret'] });
    const excluded = excludedOf(capturedConfig);
    for (const tool of [...SHELL_TRIO, 'save_memory']) expect(excluded, tool).toContain(tool);
    for (const tool of ['write_file', 'replace']) expect(excluded, tool).not.toContain(tool);
  });

  it('excludes none of them with no path-scope', async () => {
    await runGemini({});
    const excluded = excludedOf(capturedConfig);
    for (const tool of [...SHELL_TRIO, 'save_memory', 'write_file', 'replace']) {
      expect(excluded, tool).not.toContain(tool);
    }
  });

  it('maps allowedPaths onto includeDirectories with targetDir = cwd', async () => {
    await runGemini({ allowedPaths: ['/work/a', 'rel/b'] });
    expect(capturedConfig?.includeDirectories).toEqual(['/work/a', '/work/rel/b']);
    expect(capturedConfig?.targetDir).toBe('/work');
  });

  it('passes no includeDirectories without allowedPaths', async () => {
    await runGemini({ disallowedPaths: ['/work/secret'] });
    expect(capturedConfig?.includeDirectories).toBeUndefined();
    expect(capturedConfig?.targetDir).toBe('/work');
  });

  it('emits exactly one warning for disallowedPaths, naming every carve-out, and still runs', async () => {
    const events = await runGemini({ allowedPaths: ['/work/a'], disallowedPaths: ['/work/a/secret', '/work/b'] });
    const warnings = disallowedWarnings(events);
    expect(warnings).toHaveLength(1);
    const message = (warnings[0] as { message: string }).message;
    expect(message).toContain('/work/a/secret');
    expect(message).toContain('/work/b');
    expect(events.some((e) => e.type === 'adapter_ready')).toBe(true);
  });

  it('emits no disallowedPaths warning under allowedPaths alone', async () => {
    expect(disallowedWarnings(await runGemini({ allowedPaths: ['/work/a'] }))).toHaveLength(0);
  });

  it('reports disallowedPaths unenforceable (allow-only expressiveness limitation)', () => {
    const scope = probePathScope('gemini', { cwd: '/work', allowedPaths: ['/work/a'], disallowedPaths: ['/work/a/secret'] });
    expect(scope.strength).toBe('soft');
    expect(scope.unenforceable).toEqual(['/work/a/secret']);
  });

  // The probe runs before the tool policy, so rule 4 sees the soft strength: a
  // kept `shell` that path-scope hides refuses the run before the SDK is touched.
  it('refuses keeping shell under path-scope before dispatch (path-scope probed first)', async () => {
    const events = await runGemini({ allowedPaths: ['/work/a'], keepToolGroups: [...ALL_TOOL_GROUPS] });
    const error = events.find((e) => e.type === 'error') as { error: unknown; phase: string } | undefined;
    expect(error?.phase).toBe('init');
    expect(error?.error).toBeInstanceOf(AdapterToolPolicyError);
    expect((error?.error as Error).message).toContain('`shell`');
    expect(capturedConfig).toBeNull();
  });

  it('keeps every group without path-scope', async () => {
    const events = await runGemini({ keepToolGroups: [...ALL_TOOL_GROUPS] });
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(capturedConfig).not.toBeNull();
  });

  it('the helper excludes nothing without a requested scope and is deduplicated with a shell deny', () => {
    expect(geminiPathScopeExcludedTools({ requested: false, strength: 'none' })).toEqual([]);
    expect(geminiPathScopeExcludedTools({ requested: true, strength: 'soft' })).toEqual([
      ...SHELL_TRIO,
      'activate_skill',
      'save_memory',
    ]);
  });

  // Hiding is not a deny: the probe reports `shell` and `skills` hidden (impliedBy
  // the path field), and no `shell ⇒ skills` implication fires from it.
  it('the probe reports the hidden shell and skills groups by path field', () => {
    const reports = probeToolGating('gemini', [], { pathScope: 'soft', pathFields: ['disallowedPaths'] });
    expect(reports.map((r) => r.group)).toEqual(['shell', 'skills']);
    for (const r of reports) expect(r.impliedBy, r.group).toEqual(['disallowedPaths']);
  });

  it('hides activate_skill under allowedPaths', async () => {
    await runGemini({ allowedPaths: ['/work/extra'] });
    expect(excludedOf(capturedConfig)).toContain('activate_skill');
  });

  it('hides activate_skill under disallowedPaths alone', async () => {
    await runGemini({ disallowedPaths: ['/work/secret'] });
    expect(excludedOf(capturedConfig)).toContain('activate_skill');
  });

  // `shell` is kept, but the plan-mode preset denies it in layer 1 (and the
  // complement denies `skills`), so nothing is kept-but-hidden: the run proceeds
  // under soft path-scope with the shell trio and `activate_skill` excluded.
  it('keep-[shell] plus planMode under soft path-scope proceeds with activate_skill excluded', async () => {
    const events = await runGemini({ allowedPaths: ['/work/a'], keepToolGroups: ['shell'], planMode: true });
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(capturedConfig).not.toBeNull();
    const excluded = excludedOf(capturedConfig);
    for (const tool of [...SHELL_TRIO, 'activate_skill']) expect(excluded, tool).toContain(tool);
    expect(
      checkToolPolicy(
        'gemini',
        { allowedPaths: ['/work/a'], keepToolGroups: ['shell'], planMode: true },
        { pathScope: 'soft' },
      ),
    ).toBeUndefined();
  });
});

// The adapter passes no `experimentalMemoryManager` to the SDK `Config`. Any
// future pass-through of it must first classify the memory subagent it starts
// (`delegation`, reach `unconfinable`) before it may be wired.
describe('gemini memory manager — never passed to the SDK config', () => {
  it('carries no experimentalMemoryManager key in a plain run', async () => {
    await runGemini({});
    expect(capturedConfig).not.toBeNull();
    expect(capturedConfig).not.toHaveProperty('experimentalMemoryManager');
  });

  it('carries no experimentalMemoryManager key under path-scope', async () => {
    await runGemini({ allowedPaths: ['/work/a'], disallowedPaths: ['/work/a/secret'] });
    expect(capturedConfig).not.toBeNull();
    expect(capturedConfig).not.toHaveProperty('experimentalMemoryManager');
  });
});

const DELEGATION_TOOLS = ['codebase_investigator', 'cli_help', 'generalist', 'confucius'];
const CORE_TOOLS = ['ask_user', 'write_todos'];
const ALL_BUT_SKILLS = ALL_TOOL_GROUPS.filter((g) => g !== 'skills');

function initErrorOf(events: UnifiedEvent[]): { error: unknown; phase: string } | undefined {
  return events.find((e) => e.type === 'error') as { error: unknown; phase: string } | undefined;
}

// `skills` maps to `activate_skill` on gemini: a deny — named, through the
// `keepToolGroups` complement, or implied by `shell` — excludes it, reported soft.
describe('gemini skills (M18) — activate_skill excluded, soft', () => {
  it('a named skills deny excludes activate_skill and is not refused', async () => {
    const events = await runGemini({ disallowedToolGroups: ['skills'] });
    expect(initErrorOf(events)).toBeUndefined();
    expect(capturedConfig).not.toBeNull();
    expect(excludedOf(capturedConfig)).toContain('activate_skill');
  });

  it('a requested skills deny is reported soft with the deny-only surface', () => {
    expect(checkToolPolicy('gemini', { disallowedToolGroups: ['skills'] })).toBeUndefined();
    const [report] = probeToolGating('gemini', ['skills']);
    expect(report.group).toBe('skills');
    expect(report.enforceable).toBe(true);
    expect(report.strength).toBe('soft');
    expect(report.impliedBy).toBeUndefined();
    expect(report.escapeSurfaces).toHaveLength(1);
    expect(report.escapeSurfaces[0]).toMatch(/deny-only/);
    expect(report.escapeSurfaces).not.toContain(MEMBERLESS_ESCAPE_SURFACE);
    expect(report.escapeSurfaces).not.toContain(IMPLIED_NO_PRIMITIVE_ESCAPE_SURFACE);
  });

  it('keepToolGroups that omits skills excludes activate_skill', async () => {
    const events = await runGemini({ keepToolGroups: [...ALL_BUT_SKILLS] });
    expect(initErrorOf(events)).toBeUndefined();
    expect(excludedOf(capturedConfig)).toContain('activate_skill');
  });

  it('planMode excludes shell and activate_skill; skills reported soft impliedBy shell', async () => {
    const events = await runGemini({ planMode: true });
    expect(initErrorOf(events)).toBeUndefined();
    expect(capturedConfig).not.toBeNull();
    const excluded = excludedOf(capturedConfig);
    for (const tool of SHELL_TRIO) expect(excluded, tool).toContain(tool);
    expect(excluded).toContain('activate_skill');

    expect(checkToolPolicy('gemini', { planMode: true })).toBeUndefined();
    const reports = probeToolGating('gemini', resolveDeniedGroups({ planMode: true }).groups);
    const skills = reports.find((r) => r.group === 'skills');
    expect(skills).toBeDefined();
    expect(skills?.enforceable).toBe(true);
    expect(skills?.strength).toBe('soft');
    expect(skills?.impliedBy).toEqual(['shell']);
    expect(skills?.escapeSurfaces).not.toContain(IMPLIED_NO_PRIMITIVE_ESCAPE_SURFACE);
  });

  it('the group mapping names activate_skill', () => {
    expect(geminiExcludedTools(['skills'])).toEqual(['activate_skill']);
  });
});

// `ask_user` and `write_todos` are core: no group names them, so no deny removes
// them. (`ask_user` is still withheld when `onUserInput` is not wired — that is
// not a group deny, so the run below wires a handler.) A `skills` deny is
// included: it excludes `activate_skill` and nothing core.
describe('gemini core tools (M18) — survive every group deny', () => {
  it.each(ALL_TOOL_GROUPS)('a %s deny excludes neither ask_user nor write_todos', (group) => {
    const excluded = geminiExcludedTools([group]);
    for (const tool of CORE_TOOLS) expect(excluded, tool).not.toContain(tool);
  });

  it('every group denied leaves ask_user and write_todos registered', async () => {
    const events = await runGemini({
      disallowedToolGroups: [...ALL_TOOL_GROUPS],
      onUserInput: (async () => ({})) as unknown as RuntimeExecuteParams['onUserInput'],
    });
    expect(initErrorOf(events)).toBeUndefined();
    expect(capturedConfig).not.toBeNull();
    const excluded = excludedOf(capturedConfig);
    for (const tool of CORE_TOOLS) expect(excluded, tool).not.toContain(tool);
    for (const tool of [
      ...SHELL_TRIO,
      ...DELEGATION_TOOLS,
      'read_file',
      'write_file',
      'web_fetch',
      'activate_skill',
    ]) {
      expect(excluded, tool).toContain(tool);
    }
  });
});

// Denying delegation excludes the SDK's own subagent tools from the PARENT's
// registry, reported soft. Whether a spawned subagent builds its tool set from
// that filtered registry (and so inherits the exclusion) is unverified at the
// pin, so nothing here asserts it.
describe('gemini delegation (M18) — excluded, soft', () => {
  it('excludes the four delegation tools and runs', async () => {
    const events = await runGemini({ disallowedToolGroups: ['delegation'] });
    expect(initErrorOf(events)).toBeUndefined();
    const excluded = excludedOf(capturedConfig);
    for (const tool of DELEGATION_TOOLS) expect(excluded, tool).toContain(tool);
  });

  it('reports delegation enforceable and soft', () => {
    expect(checkToolPolicy('gemini', { disallowedToolGroups: ['delegation'] })).toBeUndefined();
    const [report] = probeToolGating('gemini', ['delegation']);
    expect(report.group).toBe('delegation');
    expect(report.enforceable).toBe(true);
    expect(report.strength).toBe('soft');
  });
});

describe('gemini excludeTools derivation', () => {
  it('excludes nothing when nothing is denied (byte-for-byte no-op)', () => {
    expect(geminiExcludedTools([])).toEqual([]);
  });

  it('excludes the shell tool for shell', () => {
    expect(geminiExcludedTools(['shell'])).toContain('run_shell_command');
  });

  // The background-process tools are registered OUTSIDE the enumerated built-in
  // set, so a shell deny naming only `run_shell_command` would leave the output
  // of already-started commands readable.
  it('also excludes the background-process tools for shell', () => {
    const excluded = geminiExcludedTools(['shell']);
    expect(excluded).toContain('list_background_processes');
    expect(excluded).toContain('read_background_output');
  });

  it('excludes the write family, including memory persistence, for file-write', () => {
    const excluded = geminiExcludedTools(['file-write']);
    for (const tool of ['write_file', 'replace', 'save_memory']) expect(excluded).toContain(tool);
  });

  it('excludes the read, listing and search tools for file-read', () => {
    const excluded = geminiExcludedTools(['file-read']);
    for (const tool of ['read_file', 'read_many_files', 'list_directory', 'glob']) {
      expect(excluded).toContain(tool);
    }
  });

  // `grep_search` is the current name and `search_file_content` its legacy
  // alias. The registry does expand aliases on the exclude set, but naming both
  // means the deny does not depend on that expansion surviving a peer bump.
  it('names both the current and legacy spelling of the renamed search tool', () => {
    const excluded = geminiExcludedTools(['file-read']);
    expect(excluded).toContain('grep_search');
    expect(excluded).toContain('search_file_content');
  });

  it('excludes both web tools for web', () => {
    const excluded = geminiExcludedTools(['web']);
    expect(excluded).toContain('web_fetch');
    expect(excluded).toContain('google_web_search');
  });

  it('subsumes the old hardcoded plan-mode list', () => {
    const excluded = geminiExcludedTools([...PLAN_MODE_DENY_GROUPS]);
    for (const tool of ['write_file', 'replace', 'run_shell_command', 'save_memory']) {
      expect(excluded).toContain(tool);
    }
  });

  it('leaves reads and web available under the plan-mode preset', () => {
    const excluded = geminiExcludedTools([...PLAN_MODE_DENY_GROUPS]);
    expect(excluded).not.toContain('read_file');
    expect(excluded).not.toContain('web_fetch');
  });

  // The SDK's own subagent tools sit outside the enumerated built-in set; until they
  // were named, a `file-read` deny was bypassable through a spawned helper.
  it('excludes the SDK\'s own subagent tools for delegation', () => {
    const excluded = geminiExcludedTools(['delegation']);
    for (const tool of ['codebase_investigator', 'cli_help', 'generalist', 'confucius']) {
      expect(excluded).toContain(tool);
    }
    expect(excluded).not.toContain('read_file');
  });

  it('leaves delegation available under the plan-mode preset', () => {
    expect(geminiExcludedTools([...PLAN_MODE_DENY_GROUPS])).not.toContain('codebase_investigator');
  });

  it.each(['orchestration', 'product-surface', 'product-files', 'mcp-resources'] as const)(
    'accepts a %s deny — no member at the pin, nothing excluded, probe soft',
    (group) => {
      expect(checkToolPolicy('gemini', { disallowedToolGroups: [group] })).toBeUndefined();
      expect(geminiExcludedTools([group])).toEqual([]);
      const [report] = probeToolGating('gemini', [group]);
      expect(report.strength).toBe('soft');
      expect(report.escapeSurfaces).toContain(MEMBERLESS_ESCAPE_SURFACE);
    },
  );

  it('a product-files deny is accepted, excludes nothing and is reported soft as memberless', async () => {
    const events = await runGemini({ disallowedToolGroups: ['product-files'], onUserInput: (async () => ({})) as unknown as RuntimeExecuteParams['onUserInput'] });
    expect(initErrorOf(events)).toBeUndefined();
    expect(capturedConfig).not.toBeNull();
    expect(excludedOf(capturedConfig)).toEqual([]);
    const [report] = probeToolGating('gemini', ['product-files']);
    expect(report.enforceable).toBe(true);
    expect(report.strength).toBe('soft');
    expect(report.escapeSurfaces).toContain(MEMBERLESS_ESCAPE_SURFACE);
  });

  it('covers every group in the vocabulary that has members at the pin', () => {
    for (const group of ALL_TOOL_GROUPS) {
      const [report] = probeToolGating('gemini', [group]);
      const memberless = report.escapeSurfaces.includes(MEMBERLESS_ESCAPE_SURFACE);
      // Every group with members is mapped on gemini (`skills` → `activate_skill`);
      // only a memberless group excludes nothing.
      if (memberless) expect(geminiExcludedTools([group]), group).toEqual([]);
      else expect(geminiExcludedTools([group]).length, group).toBeGreaterThan(0);
    }
  });
});
