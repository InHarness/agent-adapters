// Cumulative-usage helpers — pure, stateless aggregation of UsageStats across
// multiple `result` events (e.g. resumed sessions). The unified contract is
// that `result.usage` carries per-execute() delta only, not cross-thread
// cumulative — see JSDoc on `UnifiedEvent`'s `result` variant in `./types.ts`.

import type { UsageStats, UnifiedEvent } from './types.js';

const ZERO: UsageStats = { inputTokens: 0, outputTokens: 0 };

/**
 * Sum two UsageStats. Cache fields (`cacheReadInputTokens`,
 * `cacheCreationInputTokens`) are preserved when present in either operand and
 * summed when present in both. Returns a fresh object — operands are not
 * mutated.
 */
export function addUsage(a: UsageStats, b: UsageStats): UsageStats {
  const out: UsageStats = {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
  if (a.cacheReadInputTokens !== undefined || b.cacheReadInputTokens !== undefined) {
    out.cacheReadInputTokens = (a.cacheReadInputTokens ?? 0) + (b.cacheReadInputTokens ?? 0);
  }
  if (a.cacheCreationInputTokens !== undefined || b.cacheCreationInputTokens !== undefined) {
    out.cacheCreationInputTokens = (a.cacheCreationInputTokens ?? 0) + (b.cacheCreationInputTokens ?? 0);
  }
  return out;
}

/**
 * Subtract `b` from `a`, flooring at zero per field. Used by adapters whose
 * underlying SDK reports cumulative thread usage to derive per-execute() delta
 * (`current_cumulative - prior_cumulative`). Cache fields preserved when
 * present in either operand, symmetrically with `addUsage`. Returns a fresh
 * object — operands are not mutated.
 */
export function subtractUsage(a: UsageStats, b: UsageStats): UsageStats {
  const out: UsageStats = {
    inputTokens: Math.max(0, a.inputTokens - b.inputTokens),
    outputTokens: Math.max(0, a.outputTokens - b.outputTokens),
  };
  if (a.cacheReadInputTokens !== undefined || b.cacheReadInputTokens !== undefined) {
    out.cacheReadInputTokens = Math.max(0, (a.cacheReadInputTokens ?? 0) - (b.cacheReadInputTokens ?? 0));
  }
  if (a.cacheCreationInputTokens !== undefined || b.cacheCreationInputTokens !== undefined) {
    out.cacheCreationInputTokens = Math.max(0, (a.cacheCreationInputTokens ?? 0) - (b.cacheCreationInputTokens ?? 0));
  }
  return out;
}

/** Sum any number of UsageStats. Empty input returns `{ inputTokens: 0, outputTokens: 0 }`. */
export function sumUsage(...stats: UsageStats[]): UsageStats {
  return stats.reduce<UsageStats>((acc, s) => addUsage(acc, s), { ...ZERO });
}

/**
 * `inputTokens + outputTokens` of the given `UsageStats` — a plain sum over
 * whatever usage you pass in, nothing more.
 *
 * It is an estimate of the context window only when the usage describes ONE
 * model call. It is NOT the same as `result.contextSize` on claude-code (since
 * 0.22.0): there `result.usage` is the sum over the turn's model calls, while
 * `result.contextSize` is `inputTokens + outputTokens` of the turn's last
 * main-session call. Read `result.contextSize` directly instead; for the run's
 * value take the last `result` WITHOUT `localCommand`. On codex, opencode and
 * gemini `result.contextSize` is still computed from the turn's usage, so this
 * helper gives the same number there.
 *
 * Never pass a sum across turns — that is billing, not a window size.
 *
 * IMPORTANT — this is distinct from USAGE BILLING TOKENS (the per-turn
 * billing cost in `result.usage`; on claude-code a sum over the turn's model
 * calls):
 *   - context window (this helper): grows by the size of each new exchange
 *     (user prompt + assistant response — typically tens to hundreds of
 *     tokens per turn). Bounded by the model's window — when full, the
 *     conversation must be compacted.
 *   - billing tokens (sum of per-turn `usage`): grows by the size of each
 *     replayed turn (system prompt + full history + new prompt + response).
 *     Unbounded — every resumed call re-bills the history (at a cache-
 *     discounted rate for OpenAI/Anthropic prompt caches).
 *
 * Why `inputTokens + outputTokens` of one call is its window size: every
 * wrapped SDK reports `inputTokens` as "context posted to the LLM" (cache
 * reads and writes are a sub-field, not separate — on claude-code they are
 * inside `inputTokens`). Adding `outputTokens` (the response just appended)
 * yields the conversation size after that call.
 */
export function contextSize(usage: UsageStats): number {
  return usage.inputTokens + usage.outputTokens;
}

/**
 * Sum every `result` event's `.usage` in a collected event stream — the run total
 * when a consumer keeps the raw event list per execute() call.
 *
 * SEVERAL RESULTS IN ONE RUN IS NORMAL, not an edge case: a mid-turn
 * `pushMessage()` runs as another turn, and claude-code's engine wakes the model
 * after background work settles and emits a further `result` (M17). Summing is
 * correct because every adapter emits `result.usage` as that turn's own cost — see
 * the `usage` JSDoc on `UnifiedEvent`'s `result` variant. Adapters whose SDK
 * reports cumulative session usage (codex) subtract to a per-call delta before
 * emitting, so the identity holds there too.
 *
 * Do NOT use this for context-window size — take the `contextSize` of the last
 * result without `localCommand` (a `localCommand` result's `0` is not a reading).
 */
export function sumUsageFromEvents(events: UnifiedEvent[]): UsageStats {
  return events.reduce<UsageStats>(
    (acc, e) => (e.type === 'result' ? addUsage(acc, e.usage) : acc),
    { ...ZERO },
  );
}
