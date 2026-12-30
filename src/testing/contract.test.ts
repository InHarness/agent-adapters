import { describe, it, expect } from 'vitest';
import { MockAdapter, createTestParams } from './helpers.js';
import {
  assertSimpleText,
  assertToolUse,
  assertThinking,
  assertMultiTurn,
  assertSubagentLifecycle,
  assertCompactionOrdering,
} from './contract.js';
import type { UnifiedEvent, NormalizedMessage } from '../types.js';

const assistantMsg: NormalizedMessage = {
  role: 'assistant',
  content: [{ type: 'text', text: 'Hello world' }],
  timestamp: new Date().toISOString(),
};

describe('contract assertions with MockAdapter', () => {
  it('assertSimpleText passes with valid events', async () => {
    const events: UnifiedEvent[] = [
      { type: 'text_delta', text: 'Hello', isSubagent: false },
      { type: 'text_delta', text: ' world', isSubagent: false },
      { type: 'assistant_message', message: assistantMsg },
      { type: 'result', output: 'Hello world', rawMessages: [assistantMsg], usage: { inputTokens: 10, outputTokens: 5 }, contextSize: 15 },
    ];

    const mock = new MockAdapter('test', events);
    const result = await assertSimpleText(mock.execute(createTestParams()));
    expect(result.passed).toBe(true);
    expect(result.assertions.every((a) => a.passed)).toBe(true);
  });

  it('assertSimpleText fails without text_delta', async () => {
    const events: UnifiedEvent[] = [
      { type: 'assistant_message', message: assistantMsg },
      { type: 'result', output: 'Hello', rawMessages: [assistantMsg], usage: { inputTokens: 10, outputTokens: 5 }, contextSize: 15 },
    ];

    const mock = new MockAdapter('test', events);
    const result = await assertSimpleText(mock.execute(createTestParams()));
    expect(result.passed).toBe(false);
  });

  it('assertSimpleText tolerates a warning trailing the terminal result', async () => {
    // `warning` is side-band and may legitimately follow the terminal `result`: the
    // background-task hold raises one from a timer callback, which by construction
    // fires after the last result of the run (M17). "Result is terminal" means last
    // non-`warning` event — `warning` is the only side-band event (M01).
    const events: UnifiedEvent[] = [
      { type: 'text_delta', text: 'Hello world', isSubagent: false },
      { type: 'assistant_message', message: assistantMsg },
      { type: 'result', output: 'Hello world', rawMessages: [assistantMsg], usage: { inputTokens: 10, outputTokens: 5 }, contextSize: 15 },
      { type: 'warning', message: 'claude-code: background work still in flight after 120000ms' },
    ];

    const mock = new MockAdapter('test', events);
    const result = await assertSimpleText(mock.execute(createTestParams()));
    expect(
      result.assertions.find((a) => a.name === 'result is terminal event')?.passed,
      'a trailing warning must not read as a non-terminal stream',
    ).toBe(true);
    expect(result.passed).toBe(true);
  });

  it('assertSimpleText still fails when a non-warning event follows the result', async () => {
    // Only `warning` is exempt: an ordered event after the `result` (here a compaction
    // event, which is ordered and not side-band) makes the stream non-terminal, even
    // when a warning trails it.
    const events: UnifiedEvent[] = [
      { type: 'text_delta', text: 'Hello world', isSubagent: false },
      { type: 'assistant_message', message: assistantMsg },
      { type: 'result', output: 'Hello world', rawMessages: [assistantMsg], usage: { inputTokens: 10, outputTokens: 5 }, contextSize: 15 },
      { type: 'compact', trigger: 'auto', preTokens: 1000 },
      { type: 'warning', message: 'trailing' },
    ];

    const mock = new MockAdapter('test', events);
    const result = await assertSimpleText(mock.execute(createTestParams()));
    const terminal = result.assertions.find((a) => a.name === 'result is terminal event');
    expect(terminal?.passed).toBe(false);
    expect(terminal?.message).toContain('Last non-warning event is compact, expected result');
    expect(result.passed).toBe(false);
  });

  it('assertToolUse passes with tool events', async () => {
    const events: UnifiedEvent[] = [
      { type: 'tool_use', toolName: 'Read', toolUseId: 'tu_1', input: { path: '/tmp' }, isSubagent: false },
      { type: 'tool_result', toolUseId: 'tu_1', summary: 'file contents' },
      { type: 'assistant_message', message: assistantMsg },
      { type: 'result', output: 'Done', rawMessages: [assistantMsg], usage: { inputTokens: 20, outputTokens: 10 }, contextSize: 30 },
    ];

    const mock = new MockAdapter('test', events);
    const result = await assertToolUse(mock.execute(createTestParams()));
    expect(result.passed).toBe(true);
  });

  it('assertThinking passes with thinking before text', async () => {
    const events: UnifiedEvent[] = [
      { type: 'thinking', text: 'Let me think...', isSubagent: false },
      { type: 'text_delta', text: 'Answer', isSubagent: false },
      { type: 'assistant_message', message: assistantMsg },
      { type: 'result', output: 'Answer', rawMessages: [assistantMsg], usage: { inputTokens: 15, outputTokens: 8 }, contextSize: 23 },
    ];

    const mock = new MockAdapter('test', events);
    const result = await assertThinking(mock.execute(createTestParams()));
    expect(result.passed).toBe(true);
  });

  it('assertMultiTurn passes with multiple turns', async () => {
    const msg2: NormalizedMessage = { ...assistantMsg, content: [{ type: 'text', text: 'Second' }] };
    const events: UnifiedEvent[] = [
      { type: 'tool_use', toolName: 'Read', toolUseId: 'tu_1', input: {}, isSubagent: false },
      { type: 'tool_result', toolUseId: 'tu_1', summary: 'file1' },
      { type: 'assistant_message', message: assistantMsg },
      { type: 'tool_use', toolName: 'Read', toolUseId: 'tu_2', input: {}, isSubagent: false },
      { type: 'tool_result', toolUseId: 'tu_2', summary: 'file2' },
      { type: 'assistant_message', message: msg2 },
      { type: 'result', output: 'Summary', rawMessages: [assistantMsg, msg2], usage: { inputTokens: 30, outputTokens: 15 }, contextSize: 45 },
    ];

    const mock = new MockAdapter('test', events);
    const result = await assertMultiTurn(mock.execute(createTestParams()));
    expect(result.passed).toBe(true);
  });
});

describe('compaction ordering (M12)', () => {
  const result: UnifiedEvent = {
    type: 'result',
    output: 'Hello world',
    rawMessages: [assistantMsg],
    usage: { inputTokens: 10, outputTokens: 5 },
    contextSize: 15,
  };
  const head: UnifiedEvent[] = [
    { type: 'text_delta', text: 'Hello world', isSubagent: false },
    { type: 'assistant_message', message: assistantMsg },
  ];
  const orderingName = 'compact_failed precedes the result of its turn';

  it('fails a compact_failed that comes after the result of its turn, with a specific message', async () => {
    const events: UnifiedEvent[] = [...head, result, { type: 'compact_failed', error: 'boom' }];

    const direct = assertCompactionOrdering(events);
    expect(direct.passed).toBe(false);
    const a = direct.assertions.find((x) => x.name === orderingName);
    expect(a?.passed).toBe(false);
    expect(a?.message).toContain('compact_failed at index 3 comes after the result of its turn');

    const viaStream = await assertSimpleText(new MockAdapter('test', events).execute(createTestParams()));
    expect(viaStream.passed).toBe(false);
    expect(viaStream.assertions.find((x) => x.name === orderingName)?.passed).toBe(false);
  });

  it('fails a compact_failed with no result after it, saying the stream has no result', () => {
    const events: UnifiedEvent[] = [...head, { type: 'compact_failed', error: 'boom' }];

    const a = assertCompactionOrdering(events).assertions.find((x) => x.name === orderingName);
    expect(a?.passed).toBe(false);
    expect(a?.message).toContain('compact_failed at index 2 has no result after it');
    expect(a?.message).toContain('stream has no result and does not end on an error');
    expect(a?.message).not.toContain('index -1');
  });

  it('passes a compact_failed that precedes the result', async () => {
    const events: UnifiedEvent[] = [...head, { type: 'compact_started' }, { type: 'compact_failed' }, result];

    expect(assertCompactionOrdering(events).passed).toBe(true);
    const viaStream = await assertSimpleText(new MockAdapter('test', events).execute(createTestParams()));
    expect(viaStream.passed).toBe(true);
  });

  it('passes two compact events in one turn', async () => {
    const events: UnifiedEvent[] = [
      { type: 'tool_use', toolName: 'Read', toolUseId: 'tu_1', input: {}, isSubagent: false },
      { type: 'compact_started' },
      { type: 'compact', trigger: 'auto', preTokens: 150000, postTokens: 20000 },
      { type: 'tool_result', toolUseId: 'tu_1', summary: 'file' },
      { type: 'compact_started' },
      { type: 'compact', trigger: 'auto', preTokens: 140000 },
      ...head,
      result,
    ];

    expect(assertCompactionOrdering(events).passed).toBe(true);
    const viaStream = await assertSimpleText(new MockAdapter('test', events).execute(createTestParams()));
    expect(viaStream.passed).toBe(true);
  });

  it('passes a compact with no compact_started before it', async () => {
    const events: UnifiedEvent[] = [{ type: 'compact', trigger: 'manual', preTokens: 5000 }, ...head, result];

    expect(assertCompactionOrdering(events).passed).toBe(true);
    const viaStream = await assertSimpleText(new MockAdapter('test', events).execute(createTestParams()));
    expect(viaStream.passed).toBe(true);
  });

  const reopenName = 'at most one compact_started per open compaction';

  it('fails a second compact_started while the compaction is still open, naming both indices', async () => {
    const events: UnifiedEvent[] = [
      { type: 'compact_started' },
      { type: 'compact_started' },
      { type: 'compact', trigger: 'auto', preTokens: 150000 },
      ...head,
      result,
    ];

    const direct = assertCompactionOrdering(events);
    expect(direct.passed).toBe(false);
    const a = direct.assertions.find((x) => x.name === reopenName);
    expect(a?.passed).toBe(false);
    expect(a?.message).toContain('compact_started at index 1');
    expect(a?.message).toContain('compact_started at index 0 was still open');

    const viaStream = await assertSimpleText(new MockAdapter('test', events).execute(createTestParams()));
    expect(viaStream.passed).toBe(false);
    expect(viaStream.assertions.find((x) => x.name === reopenName)?.passed).toBe(false);
  });

  it('passes a compact_started after the previous compaction closed at its compact', async () => {
    const events: UnifiedEvent[] = [
      { type: 'compact_started' },
      { type: 'compact', trigger: 'auto', preTokens: 150000 },
      { type: 'compact_started' },
      { type: 'compact', trigger: 'auto', preTokens: 140000 },
      ...head,
      result,
    ];

    expect(assertCompactionOrdering(events).passed).toBe(true);
    const viaStream = await assertSimpleText(new MockAdapter('test', events).execute(createTestParams()));
    expect(viaStream.passed).toBe(true);
  });

  it('passes a continuation turn\'s compact_started after a held result closed the compaction', () => {
    const held: UnifiedEvent = {
      ...(result as Extract<UnifiedEvent, { type: 'result' }>),
      backgroundTasks: [{ taskId: 'bg-1', taskType: 'shell' }],
    };
    const events: UnifiedEvent[] = [
      { type: 'compact_started' },
      ...head,
      held,
      { type: 'compact_started' },
      { type: 'compact', trigger: 'auto', preTokens: 150000 },
      ...head,
      result,
    ];

    const direct = assertCompactionOrdering(events);
    expect(direct.assertions.filter((a) => !a.passed)).toEqual([]);
    expect(direct.passed).toBe(true);
  });

  it('passes a compaction closed by the terminal error with no compact', () => {
    const events: UnifiedEvent[] = [
      ...head,
      { type: 'compact_started' },
      { type: 'error', error: new Error('terminal'), phase: 'runtime' },
    ];

    const direct = assertCompactionOrdering(events);
    expect(direct.assertions.filter((a) => !a.passed)).toEqual([]);
    expect(direct.passed).toBe(true);
  });

  it('passes a stream that ends right after compact_started', () => {
    const events: UnifiedEvent[] = [...head, { type: 'compact_started' }];

    const direct = assertCompactionOrdering(events);
    expect(direct.assertions.filter((a) => !a.passed)).toEqual([]);
    expect(direct.passed).toBe(true);
  });

  it('fails a second compact_started after a non-terminal error, which closes nothing', () => {
    const events: UnifiedEvent[] = [
      { type: 'compact_started' },
      { type: 'error', error: new Error('non-fatal hiccup'), phase: 'runtime' },
      { type: 'compact_started' },
      { type: 'compact', trigger: 'auto', preTokens: 150000 },
      ...head,
      result,
    ];

    const a = assertCompactionOrdering(events).assertions.find((x) => x.name === reopenName);
    expect(a?.passed).toBe(false);
    expect(a?.message).toContain('compact_started at index 2');
    expect(a?.message).toContain('compact_started at index 0 was still open');
  });
});

describe('assertSubagentLifecycle', () => {
  it('anchors "nothing after the terminal error" on the LAST error, not the first', () => {
    // `error` is not always terminal: claude-code yields one when a consumer's
    // `onUserInput` callback throws and keeps iterating, gemini yields non-fatal ones.
    // Anchoring on the first would fail a perfectly conformant run whose delegation
    // merely happened after such an event.
    const events: UnifiedEvent[] = [
      { type: 'error', error: new Error('non-fatal hiccup'), phase: 'runtime' },
      { type: 'subagent_started', taskId: 's-1', description: 'work' },
      { type: 'subagent_completed', taskId: 's-1', status: 'aborted' },
      { type: 'error', error: new Error('terminal'), phase: 'runtime' },
    ];
    const result = assertSubagentLifecycle(events);
    expect(result.assertions.filter((a) => !a.passed)).toEqual([]);
    expect(result.passed).toBe(true);
  });

  it('still fails a subagent_completed that lands after the terminal error', () => {
    const events: UnifiedEvent[] = [
      { type: 'subagent_started', taskId: 's-1', description: 'work' },
      { type: 'error', error: new Error('terminal'), phase: 'runtime' },
      { type: 'subagent_completed', taskId: 's-1', status: 'aborted' },
    ];
    expect(assertSubagentLifecycle(events).passed).toBe(false);
  });
});
