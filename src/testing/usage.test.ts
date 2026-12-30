import { describe, it, expect } from 'vitest';
import { addUsage, contextSize, sumUsage, sumUsageFromEvents } from '../usage.js';
import type { UnifiedEvent, NormalizedMessage, UsageStats } from '../types.js';

const noCacheA: UsageStats = { inputTokens: 100, outputTokens: 50 };
const noCacheB: UsageStats = { inputTokens: 200, outputTokens: 75 };

const withCacheA: UsageStats = {
  inputTokens: 100,
  outputTokens: 50,
  cacheReadInputTokens: 30,
  cacheCreationInputTokens: 5,
};

const withCacheB: UsageStats = {
  inputTokens: 200,
  outputTokens: 75,
  cacheReadInputTokens: 60,
  cacheCreationInputTokens: 10,
};

const partialCache: UsageStats = {
  inputTokens: 10,
  outputTokens: 5,
  cacheReadInputTokens: 7,
  // no cacheCreationInputTokens
};

const ZERO: UsageStats = { inputTokens: 0, outputTokens: 0 };

const dummyMessages: NormalizedMessage[] = [
  { role: 'assistant', content: [{ type: 'text', text: 'ok' }], timestamp: '2026-05-09T00:00:00Z' },
];

function resultEvent(usage: UsageStats): UnifiedEvent {
  return {
    type: 'result',
    output: 'ok',
    rawMessages: dummyMessages,
    usage,
    contextSize: usage.inputTokens + usage.outputTokens,
  };
}

describe('addUsage', () => {
  it('sums input/output tokens when neither has cache fields', () => {
    expect(addUsage(noCacheA, noCacheB)).toEqual({
      inputTokens: 300,
      outputTokens: 125,
    });
  });

  it('preserves cache fields when only one operand has them', () => {
    expect(addUsage(noCacheA, withCacheB)).toEqual({
      inputTokens: 300,
      outputTokens: 125,
      cacheReadInputTokens: 60,
      cacheCreationInputTokens: 10,
    });
  });

  it('sums cache fields when both operands have them', () => {
    expect(addUsage(withCacheA, withCacheB)).toEqual({
      inputTokens: 300,
      outputTokens: 125,
      cacheReadInputTokens: 90,
      cacheCreationInputTokens: 15,
    });
  });

  it('handles asymmetric cache field presence', () => {
    expect(addUsage(partialCache, withCacheB)).toEqual({
      inputTokens: 210,
      outputTokens: 80,
      cacheReadInputTokens: 67,
      cacheCreationInputTokens: 10,
    });
  });

  it('is identity with zero usage', () => {
    expect(addUsage(withCacheA, ZERO)).toEqual(withCacheA);
    expect(addUsage(ZERO, withCacheA)).toEqual(withCacheA);
  });

  it('does not mutate operands', () => {
    const a = { ...withCacheA };
    const b = { ...withCacheB };
    addUsage(a, b);
    expect(a).toEqual(withCacheA);
    expect(b).toEqual(withCacheB);
  });

  it('is commutative', () => {
    expect(addUsage(withCacheA, withCacheB)).toEqual(addUsage(withCacheB, withCacheA));
  });
});

describe('sumUsage', () => {
  it('returns zero usage when called with no args', () => {
    expect(sumUsage()).toEqual(ZERO);
  });

  it('returns the single argument unchanged when called with one', () => {
    expect(sumUsage(withCacheA)).toEqual(withCacheA);
  });

  it('sums many UsageStats', () => {
    expect(sumUsage(noCacheA, noCacheB, withCacheA, withCacheB)).toEqual({
      inputTokens: 600,
      outputTokens: 250,
      cacheReadInputTokens: 90,
      cacheCreationInputTokens: 15,
    });
  });

  it('handles a mix of with and without cache fields', () => {
    expect(sumUsage(noCacheA, withCacheB, partialCache)).toEqual({
      inputTokens: 310,
      outputTokens: 130,
      cacheReadInputTokens: 67,
      cacheCreationInputTokens: 10,
    });
  });
});

describe('contextSize(usage)', () => {
  it('is the plain inputTokens + outputTokens of the given usage', () => {
    expect(contextSize(noCacheA)).toBe(150);
    expect(contextSize(ZERO)).toBe(0);
  });

  it('never adds the cache breakdown again: cache is already inside inputTokens', () => {
    expect(contextSize(withCacheA)).toBe(100 + 50);
    expect(contextSize(partialCache)).toBe(10 + 5);
  });

  it('over a sum of calls it is the sum, which is why it is not result.contextSize on claude-code', () => {
    // Two calls of one turn: result.usage is their sum, while claude-code's
    // result.contextSize is the last call alone.
    const turnSum = sumUsage(noCacheA, noCacheB);
    expect(contextSize(turnSum)).toBe(150 + 275);
    expect(contextSize(turnSum)).not.toBe(contextSize(noCacheB));
  });
});

describe('sumUsageFromEvents', () => {
  it('returns zero for an empty stream', () => {
    expect(sumUsageFromEvents([])).toEqual(ZERO);
  });

  it('returns zero for a stream without result events', () => {
    const events: UnifiedEvent[] = [
      { type: 'text_delta', text: 'hi', isSubagent: false },
      { type: 'warning', message: 'something' },
    ];
    expect(sumUsageFromEvents(events)).toEqual(ZERO);
  });

  it('returns the single result.usage when stream contains one result', () => {
    const events: UnifiedEvent[] = [
      { type: 'text_delta', text: 'hi', isSubagent: false },
      resultEvent(withCacheA),
    ];
    expect(sumUsageFromEvents(events)).toEqual(withCacheA);
  });

  it('sums multiple result.usage entries (e.g. concatenated resume turns)', () => {
    const events: UnifiedEvent[] = [
      resultEvent(noCacheA),
      { type: 'warning', message: 'between turns' },
      resultEvent(withCacheB),
    ];
    expect(sumUsageFromEvents(events)).toEqual({
      inputTokens: 300,
      outputTokens: 125,
      cacheReadInputTokens: 60,
      cacheCreationInputTokens: 10,
    });
  });

  it('ignores error events that precede result', () => {
    const events: UnifiedEvent[] = [
      { type: 'error', error: new Error('boom'), phase: 'runtime' },
      resultEvent(noCacheA),
    ];
    expect(sumUsageFromEvents(events)).toEqual(noCacheA);
  });

  // The M17 shape: a held `result` while a backgrounded task runs, then the
  // continuation turn the wake-up produced. Both figures are verbatim from a live
  // 0.3.153 run (recorded in A01) — note the second turn is SMALLER in every field,
  // which is only possible if each result carries its own turn's cost rather than a
  // running total. Summing is therefore the run total, and reading either one alone
  // under-reports it.
  it('sums the held result and its continuation turn (M17 background wake-up)', () => {
    const heldTurn: UsageStats = {
      inputTokens: 15 + 12844 + 40290,
      outputTokens: 234,
      cacheReadInputTokens: 40290,
      cacheCreationInputTokens: 12844,
    };
    const continuationTurn: UsageStats = {
      inputTokens: 10 + 505 + 26541,
      outputTokens: 125,
      cacheReadInputTokens: 26541,
      cacheCreationInputTokens: 505,
    };
    const held = resultEvent(heldTurn) as Extract<UnifiedEvent, { type: 'result' }>;
    const events: UnifiedEvent[] = [
      { ...held, backgroundTasks: [{ taskId: 'bg-1', taskType: 'shell' }] },
      { type: 'background_task_completed', taskId: 'bg-1', taskType: 'shell', status: 'completed' },
      resultEvent(continuationTurn),
    ];

    expect(sumUsageFromEvents(events)).toEqual({
      inputTokens: heldTurn.inputTokens + continuationTurn.inputTokens,
      outputTokens: 359,
      cacheReadInputTokens: 66831,
      cacheCreationInputTokens: 13349,
    });
  });
});
