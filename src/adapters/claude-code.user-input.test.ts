// claude-code user input (M01/A01) — the AskUserQuestion bridge at unit level.
// The `canUseTool` catalog enabler and fail-closed safeguard are covered in
// claude-code.can-use-tool.test.ts.
//
//   - The bridge is a predicate in the matcher-less PreToolUse hook. Without a
//     handler that hook passes `AskUserQuestion` through with `{ continue: true }`.
//   - The unified `tool_result` of a bridged `AskUserQuestion` carries no `isError`
//     key, for an answer and for a decline alike (A01 L1).
//   - The matcher-less entry's `timeout` is the Node timer ceiling in seconds,
//     `Math.floor((2 ** 31 - 1) / 1000)` (A01 L7 fact 4).

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { collectEvents } from '../utils.js';
import { createTestParams } from '../testing/helpers.js';
import type { RuntimeExecuteParams, UnifiedEvent } from '../types.js';

type QueryArgs = { prompt: AsyncIterable<unknown> | string; options: Record<string, unknown> };
type Script = (args: QueryArgs) => AsyncGenerator<unknown>;

type HookFn = (input: unknown, toolUseID: string | undefined, ctx: { signal: AbortSignal }) => Promise<unknown>;
type HookEntry = { matcher?: string; hooks: HookFn[]; timeout?: number };

let script: Script | null = null;
let capturedOptions: Record<string, unknown> | null = null;

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return {
    ...actual,
    query: (args: QueryArgs) => {
      capturedOptions = args.options;
      return (script ?? defaultScript)(args);
    },
  };
});

beforeEach(() => {
  script = null;
  capturedOptions = null;
});

function sdk(msg: Record<string, unknown>): SDKMessage {
  return msg as unknown as SDKMessage;
}

function resultMessage(): SDKMessage {
  return sdk({
    type: 'result',
    subtype: 'success',
    result: 'ok',
    usage: { input_tokens: 1, output_tokens: 1 },
    session_id: 'sess-user-input',
  });
}

async function openInput(prompt: QueryArgs['prompt']): Promise<void> {
  if (typeof prompt === 'string') return;
  await prompt[Symbol.asyncIterator]().next();
}

const defaultScript: Script = async function* ({ prompt }) {
  await openInput(prompt);
  yield resultMessage();
};

async function run(params: Partial<RuntimeExecuteParams>): Promise<UnifiedEvent[]> {
  const { ClaudeCodeAdapter } = await import('./claude-code.js');
  return collectEvents(new ClaudeCodeAdapter().execute(createTestParams(params)), 10_000);
}

/** The unconditional PreToolUse entry — the one with no `matcher`. */
function matcherlessEntry(options: Record<string, unknown> | null): HookEntry {
  const entries = (options?.hooks as { PreToolUse?: HookEntry[] } | undefined)?.PreToolUse ?? [];
  const entry = entries.find((e) => e.matcher === undefined);
  expect(entry, 'the matcher-less PreToolUse hook is installed on every run').toBeDefined();
  return entry!;
}

function callHook(
  options: Record<string, unknown> | null,
  toolName: string,
  toolInput: Record<string, unknown>,
  toolUseId: string,
): Promise<unknown> {
  return matcherlessEntry(options).hooks[0](
    { hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput, tool_use_id: toolUseId },
    toolUseId,
    { signal: new AbortController().signal },
  );
}

const ASK_INPUT = { questions: [{ question: 'A or B?', header: 'Pick', options: [{ label: 'A' }, { label: 'B' }] }] };

describe('claude-code — the matcher-less PreToolUse hook', () => {
  it('without a user-input handler passes AskUserQuestion through with { continue: true }', async () => {
    await run({});
    const out = await callHook(capturedOptions, 'AskUserQuestion', ASK_INPUT, 'toolu_ask');
    expect(out).toEqual({ continue: true });
  });

  it('carries timeout === Math.floor((2 ** 31 - 1) / 1000) seconds (Node timer ceiling)', async () => {
    await run({});
    const entry = matcherlessEntry(capturedOptions);
    expect(entry.timeout).toBe(Math.floor((2 ** 31 - 1) / 1000));
    const { ASK_USER_QUESTION_HOOK_TIMEOUT_S } = await import('./claude-code.js');
    expect(ASK_USER_QUESTION_HOOK_TIMEOUT_S).toBe(Math.floor((2 ** 31 - 1) / 1000));
  });

  it('carries the same timeout when the bridge is active', async () => {
    await run({ onUserInput: async () => ({ action: 'accept', answers: [['A']] }) });
    expect(matcherlessEntry(capturedOptions).timeout).toBe(Math.floor((2 ** 31 - 1) / 1000));
  });
});

describe('claude-code — the unified tool_result of a bridged AskUserQuestion has no isError', () => {
  /**
   * Drive the engine's shape: the model calls AskUserQuestion, the matcher-less hook
   * bridges it, and the engine reports the call's tool_result flagged as an error
   * (the answer rides a hook deny). An unrelated errored tool_result follows as a
   * control: it keeps the engine's flag.
   */
  function bridgedScript(hookResults: unknown[]): Script {
    return async function* ({ prompt, options }) {
      await openInput(prompt);
      yield sdk({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_ask', name: 'AskUserQuestion', input: ASK_INPUT }],
        },
      });
      // Deferred a macrotask so the adapter's loop has armed its user-input waker.
      await new Promise<void>((resolve) => {
        setImmediate(() => {
          void callHook(options, 'AskUserQuestion', ASK_INPUT, 'toolu_ask').then(
            (r) => {
              hookResults.push(r);
              resolve();
            },
            () => resolve(),
          );
        });
      });
      yield sdk({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_ask', content: 'answer', is_error: true }],
        },
      });
      yield sdk({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: { command: 'false' } }],
        },
      });
      yield sdk({
        type: 'user',
        message: {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 'toolu_bash', content: 'exit 1', is_error: true }],
        },
      });
      yield resultMessage();
    };
  }

  function toolResult(events: UnifiedEvent[], toolUseId: string): Record<string, unknown> | undefined {
    return events.find(
      (e) => e.type === 'tool_result' && (e as { toolUseId?: string }).toolUseId === toolUseId,
    ) as Record<string, unknown> | undefined;
  }

  it('for an answer', async () => {
    const hookResults: unknown[] = [];
    script = bridgedScript(hookResults);
    const events = await run({ onUserInput: async () => ({ action: 'accept', answers: [['A']] }) });

    expect(events.some((e) => e.type === 'user_input_request')).toBe(true);
    expect(hookResults).toHaveLength(1);
    expect(hookResults[0]).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    });

    const bridged = toolResult(events, 'toolu_ask');
    expect(bridged).toBeDefined();
    expect('isError' in bridged!).toBe(false);

    const control = toolResult(events, 'toolu_bash');
    expect(control?.isError).toBe(true);
  });

  it('for a decline', async () => {
    const hookResults: unknown[] = [];
    script = bridgedScript(hookResults);
    const events = await run({ onUserInput: async () => ({ action: 'decline' }) });

    expect(events.some((e) => e.type === 'user_input_request')).toBe(true);
    expect(hookResults).toHaveLength(1);
    expect(hookResults[0]).toMatchObject({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' },
    });

    const bridged = toolResult(events, 'toolu_ask');
    expect(bridged).toBeDefined();
    expect('isError' in bridged!).toBe(false);

    const control = toolResult(events, 'toolu_bash');
    expect(control?.isError).toBe(true);
  });
});
