// M06 × A01 re-entry `toolUseId` attribution for a QUEUED SendMessage (spec 0.17.10).
//
// When the model sends `SendMessage` to a backgrounded helper that is still running
// and has no tool turn left, the SDK queues the message and resumes the helper once
// per message, in send order, after the previous cycle ends. That resumption's
// `task_started` carries the SPAWN's `tool_use_id` (A01 L7, finding (w)) and the
// message text as `prompt`:
//
//   Agent (tool_use A, name N) → task_started(T, A)
//   SendMessage (tool_use S1, to = N)            ← while T is running
//   task_updated(completed) → task_notification
//   task_started(T, tool_use_id = A, prompt = S1's message)
//
// The adapter records every gate-admitted SendMessage to exactly one helper as a
// pending entry and emits, on the resumed `subagent_started`, the id of the OLDEST
// pending entry whose text is exactly `prompt` (no trimming, no normalization). No
// match → the spawn's id. Only the EMITTED id changes: deltas under the spawn id
// still resolve to T and a late `task_notification` is still recognised by its raw
// SDK id.
//
// `query()` is mocked, so each script drives the outbound PreToolUse gate itself:
// it yields the `assistant` frame with the top-level `Agent`/`SendMessage` tool_use,
// then calls the gate, then continues.
//
// Synthetic scenarios 1–8 of the brief's section 5. The settled-helper
// path whose raw id is a call the adapter never recorded stays in
// claude-code.subagent-reentry.test.ts. Scenario 3 (delivered mid-turn, then
// queued) is not in the measured files and stays synthetic. The replay of the
// measured frames (f8f682e) is the second describe below.
//
// See spec/adapters/A01-claude-code.md (Event mapping — Re-entry `toolUseId`
// attribution; Edge cases) and spec/modules/M06-subagents.md.

import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { collectEvents } from '../utils.js';
import { createTestParams } from '../testing/helpers.js';
import { assertSubagentLifecycle } from '../testing/contract.js';
import type { UnifiedEvent } from '../types.js';

type Hook = (input: unknown) => Promise<{
  continue?: boolean;
  hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
}>;
type QueryArgs = { prompt: AsyncIterable<unknown> | string; options: Record<string, unknown> };
type Script = (args: QueryArgs) => AsyncGenerator<unknown>;

let script: Script | null = null;

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return { ...actual, query: (args: QueryArgs) => script!(args) };
});

beforeEach(() => {
  script = null;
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
    session_id: 'sess-1',
  });
}

function taskStarted(taskId: string, toolUseId: string, extra: Record<string, unknown> = {}): SDKMessage {
  return sdk({
    type: 'system',
    subtype: 'task_started',
    task_id: taskId,
    task_type: 'local_agent',
    description: `work for ${taskId}`,
    tool_use_id: toolUseId,
    ...extra,
  });
}

function taskUpdatedCompleted(taskId: string): SDKMessage {
  return sdk({ type: 'system', subtype: 'task_updated', task_id: taskId, patch: { status: 'completed' } });
}

function taskNotification(taskId: string, extra: Record<string, unknown> = {}): SDKMessage {
  return sdk({
    type: 'system',
    subtype: 'task_notification',
    task_id: taskId,
    status: 'completed',
    summary: 'done',
    ...extra,
  });
}

function subagentDelta(parentToolUseId: string, text: string): SDKMessage {
  return sdk({
    type: 'stream_event',
    parent_tool_use_id: parentToolUseId,
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text } },
  });
}

function toolResult(toolUseId: string, content = 'ok'): SDKMessage {
  return sdk({
    type: 'user',
    parent_tool_use_id: null,
    session_id: 'sess-1',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUseId, content }] },
  });
}

/** A `tool_result` the engine flagged as an error (a refusal later than the gate, say). */
function erroredToolResult(toolUseId: string, content = 'refused'): SDKMessage {
  return sdk({
    type: 'user',
    parent_tool_use_id: null,
    session_id: 'sess-1',
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: toolUseId, is_error: true, content }],
    },
  });
}

/** The outbound gate — the one PreToolUse entry with no `matcher` (it sees every tool). */
function outboundGate(options: Record<string, unknown>): Hook {
  const entries = (options?.hooks as { PreToolUse?: { matcher?: string; hooks: Hook[] }[] })?.PreToolUse ?? [];
  const gate = entries.find((e) => e.matcher === undefined);
  expect(gate, 'the outbound SendMessage gate is installed on every run').toBeDefined();
  return gate!.hooks[0];
}

/** Gate decisions per call id, so a test can assert that nothing it relies on was denied. */
let decisions: Record<string, string | undefined> = {};
/** The deny reason per call id, when the gate gave one. */
let reasons: Record<string, string | undefined> = {};

/**
 * A top-level `tool_use` as the SDK runs it: the `assistant` frame first, then the
 * PreToolUse gate on that call, then the script continues.
 */
async function* topLevelToolUse(
  gate: Hook,
  id: string,
  name: 'Agent' | 'SendMessage',
  input: Record<string, unknown>,
): AsyncGenerator<SDKMessage> {
  yield sdk({
    type: 'assistant',
    parent_tool_use_id: null,
    session_id: 'sess-1',
    message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
  });
  const res = await gate({ hook_event_name: 'PreToolUse', tool_name: name, tool_input: input, tool_use_id: id });
  decisions[id] = res.hookSpecificOutput?.permissionDecision;
  reasons[id] = res.hookSpecificOutput?.permissionDecisionReason;
}

const spawn = (gate: Hook, id: string, name: string) =>
  topLevelToolUse(gate, id, 'Agent', { name, prompt: 'work', run_in_background: true });
const send = (gate: Hook, id: string, to: string, message: string) =>
  topLevelToolUse(gate, id, 'SendMessage', { to, message });

/** Opens the script the way the adapter expects: the first user turn is consumed. */
async function begin(prompt: QueryArgs['prompt']): Promise<void> {
  const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]() as AsyncIterator<unknown>;
  await input.next();
}

function starts(events: UnifiedEvent[]) {
  return events.filter(
    (e): e is Extract<UnifiedEvent, { type: 'subagent_started' }> => e.type === 'subagent_started',
  );
}
function completions(events: UnifiedEvent[]) {
  return events.filter(
    (e): e is Extract<UnifiedEvent, { type: 'subagent_completed' }> => e.type === 'subagent_completed',
  );
}
function subagentDeltas(events: UnifiedEvent[]) {
  return events
    .filter((e): e is Extract<UnifiedEvent, { type: 'text_delta' }> => e.type === 'text_delta' && e.isSubagent)
    .map((d) => [d.text, d.subagentTaskId]);
}

/** (a01) No SendMessage call's id on more than one resumed subagent_started. */
function expectNoCallIdReused(events: UnifiedEvent[], spawnId: string): void {
  const resumedIds = starts(events)
    .filter((s) => s.resumed === true && s.toolUseId !== spawnId)
    .map((s) => s.toolUseId);
  expect(new Set(resumedIds).size, `a SendMessage id appears on more than one resumed start: ${resumedIds}`).toBe(
    resumedIds.length,
  );
}

async function run(): Promise<UnifiedEvent[]> {
  const { ClaudeCodeAdapter } = await import('./claude-code.js');
  return collectEvents(new ClaudeCodeAdapter().execute(createTestParams({})), 10_000);
}

const S1_TEXT = 'When you are done, reply with exactly the word BETA.';
const S2_TEXT = 'Also reply with exactly the word GAMMA.';

beforeEach(() => {
  decisions = {};
  reasons = {};
});

describe('claude-code — a queued SendMessage resumption carries the call that caused it', () => {
  it('scenario 1: one queued message → the resumed start carries S1, routing stays on the spawn id', async () => {
    script = async function* ({ prompt, options }) {
      await begin(prompt);
      const gate = outboundGate(options);
      yield* spawn(gate, 'toolu_A', 'text');
      yield taskStarted('T', 'toolu_A');
      yield subagentDelta('toolu_A', 'first');
      // Sent while T is still running: the SDK queues it.
      yield* send(gate, 'toolu_S1', 'text', S1_TEXT);
      yield toolResult('toolu_S1');
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      // The SDK resumes T with the SPAWN's id and the message text as prompt.
      yield taskStarted('T', 'toolu_A', { is_backgrounded: true, prompt: S1_TEXT });
      yield subagentDelta('toolu_A', 'second');
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      yield resultMessage();
    };
    const events = await run();

    expect(decisions).toEqual({ toolu_A: undefined, toolu_S1: undefined });
    expect(starts(events).map((e) => [e.taskId, e.toolUseId, e.resumed])).toEqual([
      ['T', 'toolu_A', undefined],
      ['T', 'toolu_S1', true],
    ]);
    // (m06) An attributed resumed start never carries the spawn's id.
    expect(starts(events)[1].toolUseId).not.toBe(starts(events)[0].toolUseId);
    // Routing untouched: the resumed helper's deltas, under the spawn id, resolve to T.
    expect(subagentDeltas(events)).toEqual([
      ['first', 'T'],
      ['second', 'T'],
    ]);
    expect(completions(events).map((e) => [e.taskId, e.status])).toEqual([
      ['T', 'completed'],
      ['T', 'completed'],
    ]);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(assertSubagentLifecycle(events).assertions.filter((a) => !a.passed)).toEqual([]);
  });

  it('scenario 2: two queued messages → two resumed starts carrying S1 then S2; stale notifications still match the raw id', async () => {
    script = async function* ({ prompt, options }) {
      await begin(prompt);
      const gate = outboundGate(options);
      yield* spawn(gate, 'toolu_A', 'text');
      yield taskStarted('T', 'toolu_A');
      yield subagentDelta('toolu_A', 'first');
      yield* send(gate, 'toolu_S1', 'text', S1_TEXT);
      yield* send(gate, 'toolu_S2', 'text', S2_TEXT);
      yield toolResult('toolu_S1');
      yield toolResult('toolu_S2');
      // Cycle 1 patched finished but not yet notified when the first resumption lands:
      // cycle 1 is closed AT the resumption and its late notification is owed as stale.
      yield taskUpdatedCompleted('T');
      yield taskStarted('T', 'toolu_A', { is_backgrounded: true, prompt: S1_TEXT });
      yield taskNotification('T', { tool_use_id: 'toolu_A', summary: 'stale-1' });
      yield subagentDelta('toolu_A', 'second');
      // Cycle 2 (raw id = spawn id, emitted id = S1) likewise. Its late notification
      // carries the RAW id `toolu_A`: recognised as stale only if the owed id is raw.
      yield taskUpdatedCompleted('T');
      yield taskStarted('T', 'toolu_A', { is_backgrounded: true, prompt: S2_TEXT });
      yield taskNotification('T', { tool_use_id: 'toolu_A', summary: 'stale-2' });
      yield subagentDelta('toolu_A', 'third');
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A', summary: 'live' });
      yield resultMessage();
    };
    const events = await run();

    expect(decisions).toEqual({ toolu_A: undefined, toolu_S1: undefined, toolu_S2: undefined });
    // (m06) One resumed start per held message, in send order.
    expect(starts(events).map((e) => [e.taskId, e.toolUseId, e.resumed])).toEqual([
      ['T', 'toolu_A', undefined],
      ['T', 'toolu_S1', true],
      ['T', 'toolu_S2', true],
    ]);
    expectNoCallIdReused(events, 'toolu_A');
    expect(subagentDeltas(events)).toEqual([
      ['first', 'T'],
      ['second', 'T'],
      ['third', 'T'],
    ]);
    // One close per cycle: cycles 1 and 2 at the next resumption, cycle 3 from ITS
    // notification. A stale notification read as live would add a close or a summary.
    expect(completions(events).map((e) => [e.status, e.summary])).toEqual([
      ['completed', undefined],
      ['completed', undefined],
      ['completed', 'live'],
    ]);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(assertSubagentLifecycle(events).assertions.filter((a) => !a.passed)).toEqual([]);
  });

  it('scenario 3: S1 delivered mid-turn, S2 queued → the one resumed start carries S2; S1 is dropped for good', async () => {
    script = async function* ({ prompt, options }) {
      await begin(prompt);
      const gate = outboundGate(options);
      yield* spawn(gate, 'toolu_A', 'text');
      yield taskStarted('T', 'toolu_A');
      // Delivered mid-turn: the helper still had a tool turn, so no task_* frame follows.
      yield* send(gate, 'toolu_S1', 'text', S1_TEXT);
      yield toolResult('toolu_S1');
      yield subagentDelta('toolu_A', 'still working');
      // Queued: the helper has no tool turn left.
      yield* send(gate, 'toolu_S2', 'text', S2_TEXT);
      yield toolResult('toolu_S2');
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      yield taskStarted('T', 'toolu_A', { is_backgrounded: true, prompt: S2_TEXT });
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      // A later resumption whose prompt is S1's text: S1 was dropped with S2's match,
      // so it is never emitted — the spawn's id is.
      yield taskStarted('T', 'toolu_A', { is_backgrounded: true, prompt: S1_TEXT });
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      yield resultMessage();
    };
    const events = await run();

    expect(decisions).toEqual({ toolu_A: undefined, toolu_S1: undefined, toolu_S2: undefined });
    expect(starts(events).map((e) => [e.taskId, e.toolUseId, e.resumed])).toEqual([
      ['T', 'toolu_A', undefined],
      ['T', 'toolu_S2', true],
      ['T', 'toolu_A', true],
    ]);
    // (a01-edge) The mid-turn delivery emitted no lifecycle event of its own, and its
    // call id appears on no start at all.
    expect(starts(events).some((s) => s.toolUseId === 'toolu_S1')).toBe(false);
    expectNoCallIdReused(events, 'toolu_A');
    expect(subagentDeltas(events)).toEqual([['still working', 'T']]);
    expect(assertSubagentLifecycle(events).assertions.filter((a) => !a.passed)).toEqual([]);
  });

  it('scenario 4: prompt absent → the spawn id; the entry stays and the next matching resumption finds it', async () => {
    script = async function* ({ prompt, options }) {
      await begin(prompt);
      const gate = outboundGate(options);
      yield* spawn(gate, 'toolu_A', 'text');
      yield taskStarted('T', 'toolu_A');
      yield* send(gate, 'toolu_S1', 'text', S1_TEXT);
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      // No `prompt` on the frame: nothing to compare, so no attribution.
      yield taskStarted('T', 'toolu_A', { is_backgrounded: true });
      yield subagentDelta('toolu_A', 'unattributed');
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      // The entry was left in place: an exact match now still finds S1.
      yield taskStarted('T', 'toolu_A', { is_backgrounded: true, prompt: S1_TEXT });
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      yield resultMessage();
    };
    const events = await run();

    expect(starts(events).map((e) => [e.taskId, e.toolUseId, e.resumed])).toEqual([
      ['T', 'toolu_A', undefined],
      ['T', 'toolu_A', true],
      ['T', 'toolu_S1', true],
    ]);
    expectNoCallIdReused(events, 'toolu_A');
    expect(subagentDeltas(events)).toEqual([['unattributed', 'T']]);
    expect(assertSubagentLifecycle(events).assertions.filter((a) => !a.passed)).toEqual([]);
  });

  it.each([
    ['a trailing space', `${S1_TEXT} `],
    ['a trailing newline', `${S1_TEXT}\n`],
    ['a leading space', ` ${S1_TEXT}`],
    ['one character changed', S1_TEXT.replace('BETA', 'BETa')],
  ])('scenario 5: prompt differing by %s → the spawn id, no near match', async (_label, sdkPrompt) => {
    script = async function* ({ prompt, options }) {
      await begin(prompt);
      const gate = outboundGate(options);
      yield* spawn(gate, 'toolu_A', 'text');
      yield taskStarted('T', 'toolu_A');
      yield* send(gate, 'toolu_S1', 'text', S1_TEXT);
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      yield taskStarted('T', 'toolu_A', { is_backgrounded: true, prompt: sdkPrompt });
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      yield resultMessage();
    };
    const events = await run();

    expect(decisions.toolu_S1).toBeUndefined();
    expect(starts(events).map((e) => [e.taskId, e.toolUseId, e.resumed])).toEqual([
      ['T', 'toolu_A', undefined],
      ['T', 'toolu_A', true],
    ]);
    expect(assertSubagentLifecycle(events).assertions.filter((a) => !a.passed)).toEqual([]);
  });

  it('scenario 6: S1 ended in an errored tool_result → a later resumption with its text carries the spawn id', async () => {
    script = async function* ({ prompt, options }) {
      await begin(prompt);
      const gate = outboundGate(options);
      yield* spawn(gate, 'toolu_A', 'text');
      yield taskStarted('T', 'toolu_A');
      // Admitted by the gate (so recorded), then refused later: an errored tool_result.
      yield* send(gate, 'toolu_S1', 'text', S1_TEXT);
      yield erroredToolResult('toolu_S1');
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      yield taskStarted('T', 'toolu_A', { is_backgrounded: true, prompt: S1_TEXT });
      yield subagentDelta('toolu_A', 'unattributed');
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      yield resultMessage();
    };
    const events = await run();

    expect(decisions).toEqual({ toolu_A: undefined, toolu_S1: undefined });
    // The errored result itself still reaches the stream, flagged.
    expect(
      events.filter((e) => e.type === 'tool_result' && e.toolUseId === 'toolu_S1').map((e) => (e as { isError?: boolean }).isError),
    ).toEqual([true]);
    // (a01-edge) Never substituted for the spawn's id after its errored tool_result.
    expect(starts(events).map((e) => [e.taskId, e.toolUseId, e.resumed])).toEqual([
      ['T', 'toolu_A', undefined],
      ['T', 'toolu_A', true],
    ]);
    expect(subagentDeltas(events)).toEqual([['unattributed', 'T']]);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(assertSubagentLifecycle(events).assertions.filter((a) => !a.passed)).toEqual([]);
  });

  it('scenario 6b: an errored S1 removes only its own entry → a queued S2 is still attributed', async () => {
    script = async function* ({ prompt, options }) {
      await begin(prompt);
      const gate = outboundGate(options);
      yield* spawn(gate, 'toolu_A', 'text');
      yield taskStarted('T', 'toolu_A');
      yield* send(gate, 'toolu_S1', 'text', S1_TEXT);
      yield* send(gate, 'toolu_S2', 'text', S2_TEXT);
      yield erroredToolResult('toolu_S1');
      yield toolResult('toolu_S2');
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      yield taskStarted('T', 'toolu_A', { is_backgrounded: true, prompt: S1_TEXT });
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      yield taskStarted('T', 'toolu_A', { is_backgrounded: true, prompt: S2_TEXT });
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      yield resultMessage();
    };
    const events = await run();

    expect(starts(events).map((e) => [e.taskId, e.toolUseId, e.resumed])).toEqual([
      ['T', 'toolu_A', undefined],
      ['T', 'toolu_A', true],
      ['T', 'toolu_S2', true],
    ]);
    expect(starts(events).some((s) => s.toolUseId === 'toolu_S1')).toBe(false);
    expectNoCallIdReused(events, 'toolu_A');
    expect(assertSubagentLifecycle(events).assertions.filter((a) => !a.passed)).toEqual([]);
  });

  it('scenario 7: a name given to two helpers → SendMessage admitted but not recorded; the resumption carries the spawn id', async () => {
    script = async function* ({ prompt, options }) {
      await begin(prompt);
      const gate = outboundGate(options);
      yield* spawn(gate, 'toolu_A', 'text');
      yield taskStarted('T', 'toolu_A');
      yield* spawn(gate, 'toolu_B', 'text');
      yield taskStarted('U', 'toolu_B');
      // `text` names two helpers: the gate admits it, attribution records nothing.
      yield* send(gate, 'toolu_S1', 'text', S1_TEXT);
      yield toolResult('toolu_S1');
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      yield taskStarted('T', 'toolu_A', { is_backgrounded: true, prompt: S1_TEXT });
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      yield taskUpdatedCompleted('U');
      yield taskNotification('U', { tool_use_id: 'toolu_B' });
      yield taskStarted('U', 'toolu_B', { is_backgrounded: true, prompt: S1_TEXT });
      yield taskUpdatedCompleted('U');
      yield taskNotification('U', { tool_use_id: 'toolu_B' });
      yield resultMessage();
    };
    const events = await run();

    // Admitted by the gate: no deny for the ambiguous name.
    expect(decisions).toEqual({ toolu_A: undefined, toolu_B: undefined, toolu_S1: undefined });
    // (a01-edge) Never substituted for the spawn's id, on either helper.
    expect(starts(events).map((e) => [e.taskId, e.toolUseId, e.resumed])).toEqual([
      ['T', 'toolu_A', undefined],
      ['U', 'toolu_B', undefined],
      ['T', 'toolu_A', true],
      ['U', 'toolu_B', true],
    ]);
    expect(starts(events).some((s) => s.toolUseId === 'toolu_S1')).toBe(false);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(assertSubagentLifecycle(events).assertions.filter((a) => !a.passed)).toEqual([]);
  });

  it('scenario 7b: a name whose helper has not sent task_started yet → admitted, not recorded; the resumption carries the spawn id', async () => {
    script = async function* ({ prompt, options }) {
      await begin(prompt);
      const gate = outboundGate(options);
      yield* spawn(gate, 'toolu_A', 'text');
      // Before T's first task_started: `text` names a helper, but no taskId yet.
      yield* send(gate, 'toolu_S1', 'text', S1_TEXT);
      yield toolResult('toolu_S1');
      yield taskStarted('T', 'toolu_A');
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      yield taskStarted('T', 'toolu_A', { is_backgrounded: true, prompt: S1_TEXT });
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      yield resultMessage();
    };
    const events = await run();

    expect(decisions).toEqual({ toolu_A: undefined, toolu_S1: undefined });
    expect(starts(events).map((e) => [e.taskId, e.toolUseId, e.resumed])).toEqual([
      ['T', 'toolu_A', undefined],
      ['T', 'toolu_A', true],
    ]);
    expect(assertSubagentLifecycle(events).assertions.filter((a) => !a.passed)).toEqual([]);
  });

  it('scenario 8: helper settled before the SendMessage → S1 unchanged, its entry dropped and never reused', async () => {
    script = async function* ({ prompt, options }) {
      await begin(prompt);
      const gate = outboundGate(options);
      yield* spawn(gate, 'toolu_A', 'text');
      yield taskStarted('T', 'toolu_A');
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      // T has settled: the SDK resumes it with the SendMessage call's OWN id.
      yield* send(gate, 'toolu_S1', 'text', S1_TEXT);
      yield taskStarted('T', 'toolu_S1', { is_backgrounded: true, prompt: S1_TEXT });
      yield toolResult('toolu_S1');
      yield subagentDelta('toolu_A', 'resumed by S1');
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_S1' });
      // A later spawn-id resumption with the same text must not reuse S1.
      yield taskStarted('T', 'toolu_A', { is_backgrounded: true, prompt: S1_TEXT });
      yield taskUpdatedCompleted('T');
      yield taskNotification('T', { tool_use_id: 'toolu_A' });
      yield resultMessage();
    };
    const events = await run();

    expect(decisions).toEqual({ toolu_A: undefined, toolu_S1: undefined });
    expect(starts(events).map((e) => [e.taskId, e.toolUseId, e.resumed])).toEqual([
      ['T', 'toolu_A', undefined],
      ['T', 'toolu_S1', true],
      ['T', 'toolu_A', true],
    ]);
    expectNoCallIdReused(events, 'toolu_A');
    // The settled-helper resumption adds a second routing key; the spawn's still resolves.
    expect(subagentDeltas(events)).toEqual([['resumed by S1', 'T']]);
    expect(completions(events)).toHaveLength(3);
    expect(assertSubagentLifecycle(events).assertions.filter((a) => !a.passed)).toEqual([]);
  });
});

// --- Replay of the measured frames (brief section 5) ---

/** One wrapped probe record from src/adapters/__fixtures__/claude-code-reentry/*.jsonl. */
type ProbeRecord = { t: number; kind: string } & Record<string, unknown>;

/** The top-level tools whose `tool_use` the SDK runs through the PreToolUse gate in the replay. */
const GATED_TOOLS = new Set(['Agent', 'Task', 'SendMessage']);

function readProbeFile(file: string): string[] {
  return readFileSync(new URL(`./__fixtures__/claude-code-reentry/${file}`, import.meta.url), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '');
}

/**
 * Turns wrapped probe records into the synthetic `SDKMessage` stream the mocked
 * `query()` yields — the WHOLE stream, every `result` frame included. A top-level
 * `Agent`/`Task`/`SendMessage` `tool_use` calls the outbound gate right after its
 * frame is yielded and before the next record, as the SDK would.
 */
async function* probeRecordsToSdkMessages(lines: string[], gate: Hook): AsyncGenerator<SDKMessage> {
  const records = lines.map((line) => JSON.parse(line) as ProbeRecord);
  const init = records.find((r) => r.kind === 'init');
  expect(init, 'the probe file has an init record').toBeDefined();
  const session_id = init!.session_id as string;
  for (const r of records) {
    switch (r.kind) {
      case 'task':
        yield sdk(r.frame as Record<string, unknown>);
        break;
      case 'tool_use': {
        const { id, name, input, parent } = r as unknown as {
          id: string;
          name: string;
          input: Record<string, unknown>;
          parent: string | null;
        };
        yield sdk({
          type: 'assistant',
          parent_tool_use_id: parent,
          session_id,
          message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input }] },
        });
        if (parent === null && GATED_TOOLS.has(name)) {
          const res = await gate({ hook_event_name: 'PreToolUse', tool_name: name, tool_input: input, tool_use_id: id });
          decisions[id] = res.hookSpecificOutput?.permissionDecision;
          reasons[id] = res.hookSpecificOutput?.permissionDecisionReason;
        }
        break;
      }
      case 'sub_tool_use':
        // A tool call inside the helper: no input recorded, never gated.
        yield sdk({
          type: 'assistant',
          parent_tool_use_id: r.parent,
          session_id,
          message: { role: 'assistant', content: [{ type: 'tool_use', id: r.id, name: r.name, input: {} }] },
        });
        break;
      case 'tool_result':
        yield sdk({
          type: 'user',
          parent_tool_use_id: null,
          session_id,
          message: {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: r.tool_use_id, is_error: r.is_error, content: r.content }],
          },
        });
        break;
      case 'init':
        yield sdk({ type: 'system', subtype: 'init', session_id, model: r.model, cwd: r.cwd, tools: r.tools });
        break;
      case 'result':
        yield sdk({
          type: 'result',
          subtype: r.subtype,
          num_turns: r.num_turns,
          session_id,
          result: '',
          usage: { input_tokens: 0, output_tokens: 0 },
        });
        break;
      default:
        // `start`, `hold`, `summary`: probe metadata, not frames.
        break;
    }
  }
}

/** The probe's own `summary` record, for cross-checking the expected ids. */
function probeSummary(lines: string[]): {
  agents: { id: string; name: string }[];
  sends: { id: string; to: string }[];
  starts: { task_id: string; tool_use_id: string }[];
} {
  const summary = lines.map((line) => JSON.parse(line) as ProbeRecord).find((r) => r.kind === 'summary');
  expect(summary, 'the probe file has a summary record').toBeDefined();
  return summary as never;
}

async function replay(file: string): Promise<{ events: UnifiedEvent[]; lines: string[] }> {
  const lines = readProbeFile(file);
  script = async function* ({ prompt, options }) {
    await begin(prompt);
    yield* probeRecordsToSdkMessages(lines, outboundGate(options));
  };
  return { events: await run(), lines };
}

/**
 * The fixture's own shape: several `result` frames (the probe ran with streaming
 * input), and the helper's `task_*` frames — its end and every resumption — AFTER the
 * first one. Returns how many of the helper's `task_started` frames follow the first
 * `result`, i.e. how many resumed starts the adapter can only emit if it keeps
 * reading past that `result`.
 */
function helperStartsAfterFirstResult(lines: string[], taskId: string): number {
  const records = lines.map((line) => JSON.parse(line) as ProbeRecord);
  const resultAt = records.flatMap((r, i) => (r.kind === 'result' ? [i] : []));
  expect(resultAt.length, 'the streaming-input probe recorded several result frames').toBeGreaterThan(1);
  const after = records
    .slice(resultAt[0] + 1)
    .filter((r) => r.kind === 'task' && (r.frame as { task_id?: string }).task_id === taskId)
    .map((r) => (r.frame as { subtype: string }).subtype);
  expect(after, 'the helper ends after the first result').toContain('task_notification');
  return after.filter((s) => s === 'task_started').length;
}

/**
 * Every `subagent_started` for the helper is paired with a `subagent_completed`:
 * strictly start, completed, start, completed… and the run ends on a completed.
 */
function expectHelperLifecyclePaired(events: UnifiedEvent[], taskId: string): void {
  const seq = events
    .filter(
      (e): e is Extract<UnifiedEvent, { type: 'subagent_started' | 'subagent_completed' }> =>
        (e.type === 'subagent_started' || e.type === 'subagent_completed') && e.taskId === taskId,
    )
    .map((e) => e.type);
  expect(seq.length, 'the helper emitted a lifecycle').toBeGreaterThan(0);
  const paired = Array.from({ length: Math.ceil(seq.length / 2) }, () => [
    'subagent_started',
    'subagent_completed',
  ]).flat();
  expect(seq).toEqual(paired);
}

// Replay of the human's measured runs. The files are WRAPPED PROBE RECORDS from commit
// f8f682e ("test(agent-adapters): recorded SDK events for queued SendMessage re-entry"),
// not raw SDKMessages; probeRecordsToSdkMessages turns them into the stream the mocked
// query() yields. Delivery path each file shows:
//   - queued-text-a.jsonl — A: one SendMessage QUEUED for a running helper with no tool
//     turn left → one resumption, reported by the SDK with the spawn's id.
//   - queued-text-b.jsonl — B: two SendMessages QUEUED → two resumptions, in send order,
//     both reported with the spawn's id.
//   - queued-sleep.jsonl  — two SendMessages DELIVERED MID-TURN to a helper that still had
//     Bash tool turns → no resumption at all.
// Each file holds several `result` frames and the helper's task_* frames (its end and
// every resumption) come after the first one. The whole stream is replayed unchanged, so
// the resumed-start counts asserted below are the proof that the adapter does not end the
// run at the first `result`: a missing event fails the test, it is never skipped.
describe('claude-code — replay of the measured queued-SendMessage frames (f8f682e)', () => {
  it('queued-text-a: one queued message → exactly one resumed start, carrying the SendMessage id', async () => {
    const { events, lines } = await replay('queued-text-a.jsonl');
    const TASK = 'a1e4a4cfbd9e48f3d';
    const SPAWN = 'toolu_01EJUiHwRiy4q5GPXs3bW9SY';
    const SEND = 'toolu_01MjxLZwcumhGdXh7eTv6mhT';

    const summary = probeSummary(lines);
    expect(summary.agents.map((a) => [a.id, a.name])).toEqual([[SPAWN, 'sleeper']]);
    expect(summary.sends.map((s) => [s.id, s.to])).toEqual([[SEND, 'sleeper']]);
    expect(summary.starts.map((s) => [s.task_id, s.tool_use_id])).toEqual([
      [TASK, SPAWN],
      [TASK, SPAWN],
    ]);

    expect(decisions).toEqual({ [SPAWN]: undefined, [SEND]: undefined });
    const helperStarts = starts(events).filter((s) => s.taskId === TASK);
    expect(helperStarts.map((s) => [s.toolUseId, s.resumed])).toEqual([
      [SPAWN, undefined],
      [SEND, true],
    ]);
    const resumed = helperStarts.filter((s) => s.resumed === true);
    expect(resumed).toHaveLength(1);
    expect(resumed[0].toolUseId).toBe(SEND);
    expect(resumed[0].toolUseId).not.toBe(SPAWN);

    // The one resumption arrives after the first `result`; it was emitted, so the run went on.
    expect(helperStartsAfterFirstResult(lines, TASK)).toBe(1);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expectHelperLifecyclePaired(events, TASK);
    expect(completions(events).filter((c) => c.taskId === TASK)).toHaveLength(2);
  });

  it('queued-text-b: two queued messages → exactly two resumed starts, BETA then GAMMA', async () => {
    const { events, lines } = await replay('queued-text-b.jsonl');
    const TASK = 'a30d538788303ce67';
    const SPAWN = 'toolu_015NqDGt2oKnWpDbrCZgyjRS';
    const BETA = 'toolu_01TvaVdcWDYy3edWidTHRhy4';
    const GAMMA = 'toolu_01DcbDnvmjEv1R1YH6184wnH';

    const summary = probeSummary(lines);
    expect(summary.agents.map((a) => [a.id, a.name])).toEqual([[SPAWN, 'sleeper']]);
    expect(summary.sends.map((s) => [s.id, s.to])).toEqual([
      [BETA, 'sleeper'],
      [GAMMA, 'sleeper'],
    ]);
    expect(summary.starts.map((s) => [s.task_id, s.tool_use_id])).toEqual([
      [TASK, SPAWN],
      [TASK, SPAWN],
      [TASK, SPAWN],
    ]);

    expect(decisions).toEqual({ [SPAWN]: undefined, [BETA]: undefined, [GAMMA]: undefined });
    const helperStarts = starts(events).filter((s) => s.taskId === TASK);
    expect(helperStarts.map((s) => [s.toolUseId, s.resumed])).toEqual([
      [SPAWN, undefined],
      [BETA, true],
      [GAMMA, true],
    ]);
    const resumed = helperStarts.filter((s) => s.resumed === true);
    expect(resumed.map((s) => s.toolUseId)).toEqual([BETA, GAMMA]);
    expect(resumed.some((s) => s.toolUseId === SPAWN)).toBe(false);
    expectNoCallIdReused(events, SPAWN);

    // Both resumptions arrive after the first `result`; both were emitted.
    expect(helperStartsAfterFirstResult(lines, TASK)).toBe(2);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expectHelperLifecyclePaired(events, TASK);
    expect(completions(events).filter((c) => c.taskId === TASK)).toHaveLength(3);
  });

  it('queued-sleep: two messages delivered mid-turn → one start, no resumption, no SendMessage id on any start', async () => {
    const { events, lines } = await replay('queued-sleep.jsonl');
    const TASK = 'af95b3afb621d2178';
    const SPAWN = 'toolu_01AaEu8FYEqmNjCUVRg4CdUj';
    const SENDS = ['toolu_01GCjBdfgv338dS1FX5eyKzp', 'toolu_01C49HGHRrzbhiLjZf6e6FDJ'];

    const summary = probeSummary(lines);
    expect(summary.agents.map((a) => [a.id, a.name])).toEqual([[SPAWN, 'sleeper']]);
    expect(summary.sends.map((s) => [s.id, s.to])).toEqual(SENDS.map((id) => [id, 'sleeper']));
    expect(summary.starts.filter((s) => s.task_id === TASK).map((s) => s.tool_use_id)).toEqual([SPAWN]);

    expect(decisions).toEqual({ [SPAWN]: undefined, [SENDS[0]]: undefined, [SENDS[1]]: undefined });
    const helperStarts = starts(events).filter((s) => s.taskId === TASK);
    expect(helperStarts.map((s) => [s.toolUseId, s.resumed])).toEqual([[SPAWN, undefined]]);
    expect(starts(events).some((s) => s.resumed === true)).toBe(false);
    for (const id of SENDS) expect(starts(events).some((s) => s.toolUseId === id)).toBe(false);

    // No resumption here, but the helper's end still arrives after the first `result`.
    expect(helperStartsAfterFirstResult(lines, TASK)).toBe(0);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expectHelperLifecyclePaired(events, TASK);
    expect(completions(events).filter((c) => c.taskId === TASK)).toHaveLength(1);
  });
});

describe('claude-code — the outbound SendMessage gate admits only this run\'s own helpers (A01 section 4)', () => {
  it('admits an exact task_id, a spawn name and a unique ≥6-char prefix; denies a 5-char prefix, an ambiguous prefix and an unknown name', async () => {
    // Three helpers. `a1b2c3d4e5` and `a1b2c3ffff` share the 6-char prefix `a1b2c3`;
    // `zyxwv12345` is the only task_id starting with `zyxwv`.
    const helpers = [
      ['toolu_A', 'researcher', 'a1b2c3d4e5'],
      ['toolu_B', 'writer', 'a1b2c3ffff'],
      ['toolu_C', 'checker', 'zyxwv12345'],
    ] as const;
    const admitted = [
      ['toolu_exact', 'zyxwv12345'],
      ['toolu_name', 'researcher'],
      ['toolu_prefix', 'a1b2c3d'],
      // Lower bound of the rule: a unique prefix of exactly 6 characters is admitted.
      ['toolu_prefix6', 'zyxwv1'],
    ] as const;
    const denied = [
      ['toolu_short', 'zyxwv'],
      ['toolu_ambiguous', 'a1b2c3'],
      ['toolu_unknown', 'someone-else'],
    ] as const;
    const cases = [...admitted, ...denied];
    script = async function* ({ prompt, options }) {
      await begin(prompt);
      const gate = outboundGate(options);
      for (const [callId, name, taskId] of helpers) {
        yield* spawn(gate, callId, name);
        yield taskStarted(taskId, callId);
      }
      for (const [callId, to] of cases) {
        yield* send(gate, callId, to, `hello ${to}`);
        yield decisions[callId] === 'deny' ? erroredToolResult(callId, reasons[callId]) : toolResult(callId);
      }
      for (const [callId, , taskId] of helpers) {
        yield taskUpdatedCompleted(taskId);
        yield taskNotification(taskId, { tool_use_id: callId });
      }
      yield resultMessage();
    };
    const events = await run();

    expect(decisions).toEqual({
      toolu_A: undefined,
      toolu_B: undefined,
      toolu_C: undefined,
      // (a01) Admitted: exact task_id, spawn name, prefix ≥6 chars matching one task_id.
      toolu_exact: undefined,
      toolu_name: undefined,
      toolu_prefix: undefined,
      toolu_prefix6: undefined,
      // Denied: prefix shorter than 6, prefix matching two task_ids, a name no helper has.
      toolu_short: 'deny',
      toolu_ambiguous: 'deny',
      toolu_unknown: 'deny',
    });
    // Denied with the existing message, naming the refused `to`.
    for (const [callId, to] of denied) {
      expect(reasons[callId]).toBe(
        `SendMessage to ${JSON.stringify(to)} is not allowed: this run may only address ` +
          'its own subagents (the agents it spawned with the Agent tool). Messaging other ' +
          'sessions, peers or teammates is disabled.',
      );
    }
    for (const [callId] of admitted) expect(reasons[callId]).toBeUndefined();
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });
});
