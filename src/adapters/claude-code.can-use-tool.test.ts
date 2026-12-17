// claude-code `canUseTool` — the catalog enabler that fails closed (A01, M18).
//
// The callback is installed iff a user-input handler is wired: supplying it is what
// makes the SDK pass `--permission-prompt-tool stdio`, without which the CLI keeps
// AskUserQuestion out of the catalog in non-interactive mode. It is NOT the bridge —
// the matcher-less PreToolUse hook is. What the callback answers is a safeguard:
//   - AskUserQuestion: deny with a message, enqueue nothing (no second bridge);
//   - any other tool under path-scope: deny (never re-widen M15's ceiling);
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

beforeEach(() => {
  calls = [];
  capturedOptions = null;
  decisions = [];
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
});
