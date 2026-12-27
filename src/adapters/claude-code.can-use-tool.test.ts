// claude-code `canUseTool` — the catalog enabler that fails closed (A01, M18).
//
// The callback is installed iff a user-input handler is wired: supplying it is what
// makes the SDK pass `--permission-prompt-tool stdio`, without which the CLI keeps
// AskUserQuestion out of the catalog in non-interactive mode. It is NOT the bridge —
// the matcher-less PreToolUse hook is. What the callback answers is a safeguard:
//   - AskUserQuestion: deny with a message, enqueue nothing (no second bridge);
//   - any other tool under path-scope, at either strength: deny (never re-widen
//     M15's ceiling) — both strengths run `dontAsk`, the residual `options.tools`
//     is set and `permissions.allow` carries path, MCP-server and by-name rules; a
//     call none of them settled is denied;
//   - any other tool outside path-scope: allow with the input unchanged.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { collectEvents } from '../utils.js';
import { createTestParams } from '../testing/helpers.js';
import type { RuntimeExecuteParams, UnifiedEvent, UserInputRequest } from '../types.js';

type CanUseTool = (
  toolName: string,
  input: Record<string, unknown>,
  ctx: { signal: AbortSignal; toolUseID: string; suggestions?: unknown[] },
) => Promise<{ behavior: string; message?: string; updatedInput?: Record<string, unknown> }>;

type Call = { toolName: string; input: Record<string, unknown>; toolUseID: string };

let calls: Call[] = [];
let capturedOptions: Record<string, unknown> | null = null;
let decisions: Awaited<ReturnType<CanUseTool>>[] = [];

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return {
    ...actual,
    query: ({ prompt, options }: { prompt: AsyncIterable<unknown> | string; options: Record<string, unknown> }) => {
      capturedOptions = options;
      return (async function* () {
        if (typeof prompt !== 'string') {
          const input = prompt[Symbol.asyncIterator]();
          await input.next();
        }
        const canUseTool = options.canUseTool as CanUseTool | undefined;
        if (canUseTool) {
          // Deferred a macrotask, as the real SDK answers control requests from its
          // own reader task rather than inside `next()`.
          await new Promise<void>((resolve) => setImmediate(resolve));
          for (const c of calls) {
            decisions.push(
              await canUseTool(c.toolName, c.input, { signal: new AbortController().signal, toolUseID: c.toolUseID }),
            );
          }
        }
        yield {
          type: 'result',
          subtype: 'success',
          result: 'ok',
          usage: { input_tokens: 1, output_tokens: 1 },
          session_id: 'sess-cut',
        } as unknown as SDKMessage;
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
  calls = [];
  capturedOptions = null;
  decisions = [];
  host.osSandbox = undefined;
});

async function run(params: Partial<RuntimeExecuteParams>): Promise<UnifiedEvent[]> {
  const { ClaudeCodeAdapter } = await import('./claude-code.js');
  return collectEvents(new ClaudeCodeAdapter().execute(createTestParams(params)), 10_000);
}

const ASK_INPUT = { questions: [{ question: 'A or B?', header: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }] };

describe('claude-code — canUseTool is a catalog enabler that fails closed', () => {
  it('is not installed without a user-input handler', async () => {
    await run({});
    expect(capturedOptions?.canUseTool).toBeUndefined();
  });

  it('is installed when onUserInput is wired', async () => {
    await run({ onUserInput: async () => ({ action: 'accept', answers: [['A']] }) });
    expect(typeof capturedOptions?.canUseTool).toBe('function');
  });

  it('is installed with onElicitation alone (bridged into the user-input handler)', async () => {
    await run({ onElicitation: async () => ({ action: 'decline' }) });
    expect(typeof capturedOptions?.canUseTool).toBe('function');
  });

  it('denies AskUserQuestion with a fail-closed message and enqueues nothing', async () => {
    const asked: UserInputRequest[] = [];
    calls = [{ toolName: 'AskUserQuestion', input: ASK_INPUT, toolUseID: 'toolu_ask' }];

    const events = await run({
      onUserInput: async (req) => {
        asked.push(req);
        return { action: 'accept', answers: [['A']] };
      },
    });

    expect(decisions).toHaveLength(1);
    expect(decisions[0].behavior).toBe('deny');
    expect(decisions[0].message).toMatch(/fail-closed safeguard/);
    expect(asked).toEqual([]);
    expect(events.some((e) => e.type === 'user_input_request')).toBe(false);
    expect(events.some((e) => e.type === 'result')).toBe(true);
  });

  it('outside path-scope allows any other tool with its input unchanged', async () => {
    const input = { command: 'ls' };
    calls = [{ toolName: 'Bash', input, toolUseID: 'toolu_bash' }];

    await run({ onUserInput: async () => ({ action: 'accept', answers: [['A']] }) });

    expect(decisions).toEqual([{ behavior: 'allow', updatedInput: input }]);
  });

  it('under path-scope denies any other tool with a fail-closed message', async () => {
    calls = [{ toolName: 'Bash', input: { command: 'cat /etc/passwd' }, toolUseID: 'toolu_bash' }];

    await run({
      cwd: '/work',
      allowedPaths: ['/work/a'],
      onUserInput: async () => ({ action: 'accept', answers: [['A']] }),
    });

    expect(capturedOptions?.permissionMode).toBe('dontAsk');
    expect(decisions).toHaveLength(1);
    expect(decisions[0].behavior).toBe('deny');
    expect(decisions[0].message).toMatch(/Bash call was refused by the agent-adapters fail-closed safeguard/);
    expect(decisions[0].updatedInput).toBeUndefined();
  });

  it('under a confirmed hard path-scope gate denies any other tool too', async () => {
    host.osSandbox = true;
    calls = [{ toolName: 'Edit', input: { file_path: '/etc/hosts' }, toolUseID: 'toolu_edit' }];

    const events = await run({
      cwd: '/work',
      allowedPaths: ['/work/a'],
      architectureConfig: { claude_sandbox: { enabled: true } },
      onUserInput: async () => ({ action: 'accept', answers: [['A']] }),
    });

    const ready = events.find((e) => e.type === 'adapter_ready') as { pathScope?: { strength: string } } | undefined;
    expect(ready?.pathScope?.strength).toBe('hard');
    expect(capturedOptions?.permissionMode).toBe('dontAsk');
    expect(decisions).toHaveLength(1);
    expect(decisions[0].behavior).toBe('deny');
    expect(decisions[0].message).toMatch(/Edit call was refused by the agent-adapters fail-closed safeguard/);
    expect(decisions[0].updatedInput).toBeUndefined();
  });

  // A01 / M15 — with the residual list set under soft path-scope, a Read outside
  // `cwd ∪ allowedPaths` is refused while onUserInput is wired: no path rule
  // pre-approves it, the by-name rules never name `Read`, and a call that reaches
  // the callback is denied rather than re-widening the ceiling.
  it('under soft path-scope with the residual list set refuses a Read outside cwd ∪ allowedPaths', async () => {
    calls = [{ toolName: 'Read', input: { file_path: '/etc/passwd' }, toolUseID: 'toolu_read' }];

    await run({
      cwd: '/work',
      allowedPaths: ['/work/a'],
      onUserInput: async () => ({ action: 'accept', answers: [['A']] }),
    });

    expect(capturedOptions?.permissionMode).toBe('dontAsk');
    expect(typeof capturedOptions?.canUseTool).toBe('function');
    // The residual list is set: Read is visible, Bash hidden.
    const tools = capturedOptions?.tools as string[] | undefined;
    expect(tools).toBeDefined();
    expect(tools).toContain('Read');
    expect(tools).not.toContain('Bash');
    // No allow rule reaches /etc, and `Read` has no by-name rule.
    const allow =
      (capturedOptions?.settings as { permissions?: { allow?: string[] } } | undefined)?.permissions?.allow ?? [];
    expect(allow).toContain('Read(//work/**)');
    expect(allow).toContain('Read(//work/a/**)');
    expect(allow.some((r) => r.includes('/etc'))).toBe(false);
    expect(allow).not.toContain('Read');
    expect(allow).not.toContain('AskUserQuestion');

    expect(decisions).toHaveLength(1);
    expect(decisions[0].behavior).toBe('deny');
    expect(decisions[0].message).toMatch(/Read call was refused by the agent-adapters fail-closed safeguard/);
    expect(decisions[0].updatedInput).toBeUndefined();
  });
});
