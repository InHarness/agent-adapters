// Contract assertions — adapter-agnostic, operates only on AsyncIterable<UnifiedEvent>
// Exported for custom adapter validation

import type { Architecture, UnifiedEvent, ContractResult, ContractAssertion } from '../types.js';
import { collectEvents } from '../utils.js';

// Known secret prefixes that should never leak through redactSecrets.
// If any of these appear in the serialized sdkConfig, the redactor missed them.
const SECRET_LEAK_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9]/i,
  /ghp_[A-Za-z0-9]/,
  /gho_[A-Za-z0-9]/,
  /"Bearer\s+\S/,
  /xoxb-[A-Za-z0-9]/,
];

function assert(name: string, condition: boolean, message?: string): ContractAssertion {
  return { name, passed: condition, message: condition ? undefined : message };
}

/**
 * Compaction ordering assertions (M01, M12), shared by every stream validator.
 *
 * Compaction events are ORDERED, not side-band: unlike `warning`, their position
 * carries meaning. Two ordering obligations are asserted:
 *
 *   1. Every `compact_failed` precedes the `result` of its turn — a `compact_failed`
 *      is never left after the turn's `result` (and is never an `error` event). Each
 *      `compact_failed` is read as belonging to the turn whose `result` comes next;
 *      one with no later `result` is a violation, unless the run ended on a terminal
 *      `error` after it (a turn that ends on an error has no `result` to precede).
 *   2. At most one `compact_started` per open compaction. A `compact_started` opens a
 *      compaction; it stays open until its `compact`, its `compact_failed`, the turn's
 *      `result`, the terminal `error` (the LAST `error` of the run with no `result`
 *      after it — a non-terminal `error` closes nothing) or the end of the stream. A second `compact_started`
 *      while one is open is a violation. A `compact_started` after a close is accepted,
 *      including the continuation turn's after a held `result` (one carrying
 *      `backgroundTasks`).
 *
 * Compaction events never mark the end of a turn or of a run: the terminality checks
 * read the last non-`warning` event and do not consult them.
 *
 * Deliberately NOT asserted, because the contract permits them:
 *   - any number of `compact` events in one turn (an auto-compaction can fall in the
 *     middle of a tool loop, each one yielding its own `compact`);
 *   - a `compact` with no `compact_started` before it (`compact_started` is optional);
 *   - a `compact` or `compact_failed` for a compaction closed by the terminal `error`
 *     or by the end of the stream — such a compaction is closed silently.
 */
export function compactionOrderingAssertions(events: UnifiedEvent[]): ContractAssertion[] {
  const lastResultIdx = events.map((e) => e.type).lastIndexOf('result');
  const lastErrorIdx = events.map((e) => e.type).lastIndexOf('error');
  const stranded: number[] = [];
  events.forEach((e, i) => {
    if (e.type !== 'compact_failed') return;
    if (i < lastResultIdx) return;
    if (i < lastErrorIdx) return;
    stranded.push(i);
  });
  const message =
    lastResultIdx === -1
      ? `compact_failed at index ${stranded.join(', ')} has no result after it ` +
        `(stream has no result and does not end on an error) — a compact_failed must be ` +
        `emitted before its turn's result`
      : `compact_failed at index ${stranded.join(', ')} comes after the result of its turn ` +
        `(last result at index ${lastResultIdx}) — compaction events are ordered, not side-band, ` +
        `and a compact_failed must be emitted before its turn's result`;

  // Walk in order: one open compaction at a time, identified by the index of the
  // `compact_started` that opened it. The end of the stream closes it silently.
  let openIdx = -1;
  const reopened: Array<[number, number]> = [];
  events.forEach((e, i) => {
    if (e.type === 'compact_started') {
      if (openIdx !== -1) reopened.push([openIdx, i]);
      else openIdx = i;
      return;
    }
    if (e.type === 'compact' || e.type === 'compact_failed' || e.type === 'result') {
      openIdx = -1;
      return;
    }
    // The terminal error: the LAST `error`, same convention as `lastErrorIdx` above, and
    // only when no `result` follows it — an `error` the run continued past to a `result`
    // was not terminal and closes nothing.
    if (e.type === 'error' && i === lastErrorIdx && i > lastResultIdx) openIdx = -1;
  });
  const reopenMessage =
    reopened
      .map(([first, second]) => `compact_started at index ${second} while the compaction opened by compact_started at index ${first} was still open`)
      .join('; ') +
    ' — a compaction closes at its compact, its compact_failed, the turn\'s result, a terminal error ' +
    'or the end of the stream before another compact_started may open one';

  return [
    assert('compact_failed precedes the result of its turn', stranded.length === 0, message),
    assert('at most one compact_started per open compaction', reopened.length === 0, reopenMessage),
  ];
}

/**
 * Validate the compaction-event ordering of an already-collected run (M12).
 * See {@link compactionOrderingAssertions} for what is and is not asserted.
 */
export function assertCompactionOrdering(events: UnifiedEvent[]): ContractResult {
  return buildResult('compaction_ordering', events, compactionOrderingAssertions(events));
}

function buildResult(scenario: string, events: UnifiedEvent[], assertions: ContractAssertion[]): ContractResult {
  return {
    scenario,
    passed: assertions.every((a) => a.passed),
    events,
    assertions,
  };
}

/**
 * Validate a simple text response stream.
 * Checks: ≥1 text_delta, ≥1 assistant_message, 1 terminal result, non-empty output.
 */
export async function assertSimpleText(stream: AsyncIterable<UnifiedEvent>): Promise<ContractResult> {
  const events = await collectEvents(stream);
  const assertions: ContractAssertion[] = [];

  const textDeltas = events.filter((e) => e.type === 'text_delta');
  assertions.push(assert('has text_delta events', textDeltas.length >= 1, `Expected ≥1 text_delta, got ${textDeltas.length}`));

  const assistantMessages = events.filter((e) => e.type === 'assistant_message');
  assertions.push(
    assert('has assistant_message', assistantMessages.length >= 1, `Expected ≥1 assistant_message, got ${assistantMessages.length}`),
  );

  const results = events.filter((e) => e.type === 'result');
  assertions.push(assert('has result event', results.length === 1, `Expected 1 result, got ${results.length}`));

  if (results.length === 1) {
    const result = results[0] as Extract<UnifiedEvent, { type: 'result' }>;
    assertions.push(assert('result.output is non-empty', result.output.length > 0, 'result.output is empty'));
    assertions.push(
      assert(
        'result.rawMessages has assistant message',
        result.rawMessages.some((m) => m.role === 'assistant'),
        'No assistant message in rawMessages',
      ),
    );
  }

  // "Terminal" means last non-`warning` event (M01). `warning` is the only side-band
  // event: its position carries no meaning, so it may legitimately trail the terminal
  // `result` (the background-task hold raises one from a timer, after the last result
  // — M17). Compaction events are ordered, not side-band, and are not exempt.
  // Same precedent as the `adapter_ready is the first non-warning event` check below.
  const terminal = events.filter((e) => e.type !== 'warning');
  if (terminal.length > 0) {
    assertions.push(
      assert(
        'result is terminal event',
        terminal[terminal.length - 1].type === 'result',
        `Last non-warning event is ${terminal[terminal.length - 1].type}, expected result`,
      ),
    );
  }

  assertions.push(...compactionOrderingAssertions(events));

  return buildResult('simple_text', events, assertions);
}

/**
 * Validate a tool use stream.
 * Checks: ≥1 tool_use with toolName+toolUseId, matching tool_result, correct ordering.
 */
export async function assertToolUse(stream: AsyncIterable<UnifiedEvent>): Promise<ContractResult> {
  const events = await collectEvents(stream);
  const assertions: ContractAssertion[] = [];

  const toolUses = events.filter((e) => e.type === 'tool_use') as Extract<UnifiedEvent, { type: 'tool_use' }>[];
  assertions.push(assert('has tool_use event', toolUses.length >= 1, `Expected ≥1 tool_use, got ${toolUses.length}`));

  if (toolUses.length >= 1) {
    const tu = toolUses[0];
    assertions.push(assert('tool_use has toolName', typeof tu.toolName === 'string' && tu.toolName.length > 0, 'tool_use.toolName is empty'));
    assertions.push(assert('tool_use has toolUseId', typeof tu.toolUseId === 'string' && tu.toolUseId.length > 0, 'tool_use.toolUseId is empty'));
  }

  const toolResults = events.filter((e) => e.type === 'tool_result') as Extract<UnifiedEvent, { type: 'tool_result' }>[];
  assertions.push(assert('has tool_result event', toolResults.length >= 1, `Expected ≥1 tool_result, got ${toolResults.length}`));

  if (toolUses.length >= 1 && toolResults.length >= 1) {
    const tuIndex = events.indexOf(toolUses[0]);
    const trIndex = events.indexOf(toolResults[0]);
    assertions.push(assert('tool_result after tool_use', trIndex > tuIndex, `tool_result at ${trIndex} before tool_use at ${tuIndex}`));
  }

  const results = events.filter((e) => e.type === 'result');
  assertions.push(assert('has result event', results.length === 1, `Expected 1 result, got ${results.length}`));

  const assistantMessages = events.filter((e) => e.type === 'assistant_message');
  assertions.push(
    assert('has assistant_message', assistantMessages.length >= 1, `Expected ≥1 assistant_message, got ${assistantMessages.length}`),
  );

  assertions.push(...compactionOrderingAssertions(events));

  return buildResult('tool_use', events, assertions);
}

/**
 * Validate a thinking stream.
 * Checks: ≥1 thinking with non-empty text, thinking before text_delta.
 */
export async function assertThinking(stream: AsyncIterable<UnifiedEvent>): Promise<ContractResult> {
  const events = await collectEvents(stream);
  const assertions: ContractAssertion[] = [];

  const thinkingEvents = events.filter((e) => e.type === 'thinking') as Extract<UnifiedEvent, { type: 'thinking' }>[];
  assertions.push(assert('has thinking events', thinkingEvents.length >= 1, `Expected ≥1 thinking, got ${thinkingEvents.length}`));

  if (thinkingEvents.length >= 1) {
    assertions.push(
      assert('thinking has non-empty text', thinkingEvents[0].text.length > 0, 'thinking.text is empty'),
    );
  }

  const firstThinkingIdx = events.findIndex((e) => e.type === 'thinking');
  const firstTextDeltaIdx = events.findIndex((e) => e.type === 'text_delta');
  if (firstThinkingIdx >= 0 && firstTextDeltaIdx >= 0) {
    assertions.push(
      assert('thinking before text_delta', firstThinkingIdx < firstTextDeltaIdx, `thinking at ${firstThinkingIdx} after text_delta at ${firstTextDeltaIdx}`),
    );
  }

  const textDeltas = events.filter((e) => e.type === 'text_delta');
  assertions.push(assert('has text_delta events', textDeltas.length >= 1, `Expected ≥1 text_delta, got ${textDeltas.length}`));

  const results = events.filter((e) => e.type === 'result');
  assertions.push(assert('has result event', results.length === 1, `Expected 1 result, got ${results.length}`));

  assertions.push(...compactionOrderingAssertions(events));

  return buildResult('thinking', events, assertions);
}

/**
 * Validate an `adapter_ready` event in a collected stream.
 * Checks: event is present, `adapter` matches, `sdkConfig` is a non-empty
 * object, and no known secret patterns leak into the serialized payload.
 */
export function assertAdapterReady(
  events: UnifiedEvent[],
  expectedAdapter: Architecture,
): ContractResult {
  const assertions: ContractAssertion[] = [];
  const readyEvents = events.filter(
    (e): e is Extract<UnifiedEvent, { type: 'adapter_ready' }> => e.type === 'adapter_ready',
  );
  assertions.push(
    assert('has exactly one adapter_ready event', readyEvents.length === 1, `Expected 1 adapter_ready, got ${readyEvents.length}`),
  );

  if (readyEvents.length === 1) {
    const ready = readyEvents[0];
    assertions.push(assert('adapter matches', ready.adapter === expectedAdapter, `Expected adapter="${expectedAdapter}", got "${ready.adapter}"`));
    assertions.push(
      assert(
        'sdkConfig is a non-empty object',
        typeof ready.sdkConfig === 'object' && ready.sdkConfig != null && Object.keys(ready.sdkConfig).length > 0,
        'sdkConfig is empty or not an object',
      ),
    );
    const serialized = JSON.stringify(ready.sdkConfig);
    for (const pattern of SECRET_LEAK_PATTERNS) {
      assertions.push(
        assert(
          `sdkConfig does not leak ${pattern}`,
          !pattern.test(serialized),
          `sdkConfig contains a secret matching ${pattern}`,
        ),
      );
    }

    const nonWarning = events.filter((e) => e.type !== 'warning');
    const firstNonWarningIdx = events.indexOf(nonWarning[0]);
    const readyIdx = events.indexOf(ready);
    assertions.push(
      assert(
        'adapter_ready is the first non-warning event',
        readyIdx === firstNonWarningIdx,
        `adapter_ready at index ${readyIdx}, first non-warning at ${firstNonWarningIdx}`,
      ),
    );
  }

  return buildResult('adapter_ready', events, assertions);
}

/**
 * Validate that an adapter whose SDK never backgrounds work degrades by
 * **absence** (M17): no `background_task_*` event is ever emitted, and no
 * `result` carries a `backgroundTasks` in-flight signal.
 *
 * Absence is the whole contract — an adapter that instead reported the gap as an
 * `error`, or warned about it on every run, would be just as wrong as one that
 * emitted the events. So this also asserts nothing complained: a consumer that
 * treats warnings as actionable must not be handed one per turn for a capability
 * it never asked for.
 *
 * Operates on already-collected events rather than a stream, so it can be layered
 * onto an existing scenario's events without paying for a second run.
 */
export function assertNoBackgroundTasks(events: UnifiedEvent[]): ContractResult {
  const assertions: ContractAssertion[] = [];

  const emitted = events.filter((e) => e.type.startsWith('background_task_'));
  assertions.push(
    assert(
      'no background_task_* events',
      emitted.length === 0,
      `Expected none, got: ${emitted.map((e) => e.type).join(', ')}`,
    ),
  );

  const signalling = events
    .filter((e): e is Extract<UnifiedEvent, { type: 'result' }> => e.type === 'result')
    .filter((r) => r.backgroundTasks !== undefined);
  assertions.push(
    assert(
      'no result carries a backgroundTasks signal',
      signalling.length === 0,
      `${signalling.length} result event(s) carry backgroundTasks — a consumer would keep ` +
        `iterating for a background_task_completed that never arrives`,
    ),
  );

  const complaints = events.filter(
    (e) => e.type === 'warning' && /background|task/i.test(e.message),
  );
  assertions.push(
    assert(
      'the gap is silent, not warned about',
      complaints.length === 0,
      `Unsupported background tasks must degrade silently, got: ${complaints
        .map((e) => (e as Extract<UnifiedEvent, { type: 'warning' }>).message)
        .join(' | ')}`,
    ),
  );

  return buildResult('no_background_tasks', events, assertions);
}

/**
 * Validate the subagent lifecycle family (M06) over an already-collected run.
 *
 * TWO invariants, asserted TOGETHER on purpose:
 *
 *   1. PAIRING — every `subagent_started` is matched by a `subagent_completed`
 *      before the stream ends, on EVERY terminal path: normal completion, `abort()`,
 *      `timeoutMs`, a background hold-cap expiry. A run-level termination closes what
 *      the adapter opened; it never leaves a started event without its counterpart.
 *   2. AT MOST ONCE — no `subagent_started` is matched by two completions.
 *
 * Both are per CYCLE: one `taskId` may carry several sequential pairs when the
 * model re-enters a helper, each re-entry's start marked `resumed: true`. The
 * pairs must sequence (a resumed start never precedes the previous cycle's
 * completion) and the marker must be exact — absent on the first start, true on
 * every later one.
 *
 * Splitting them would let the exact defect this exists to catch through: pairing
 * alone passes a termination flush that re-closes subagents which already reported
 * their own completion, and at-most-once alone passes a flush that closes nothing.
 *
 * Also checks that no `subagent_*` event follows the terminal `error`, and that every
 * `status` is inside the declared vocabulary — an adapter that forwards its SDK's own
 * spelling instead of mapping it fails here.
 *
 * Operates on already-collected events rather than a stream, so it can be layered onto
 * an existing scenario's events without paying for a second run. A run with no
 * delegation at all passes vacuously — this asserts the shape of a lifecycle, not that
 * the model chose to delegate.
 */
export function assertSubagentLifecycle(events: UnifiedEvent[]): ContractResult {
  const assertions: ContractAssertion[] = [];

  const completed = events.filter(
    (e): e is Extract<UnifiedEvent, { type: 'subagent_completed' }> => e.type === 'subagent_completed',
  );

  // Walk the stream in order, one open/closed state per `taskId`. The unit is the
  // CYCLE, not the id: a re-entered subagent (`resumed: true`) legitimately carries a
  // second start/completed pair under the same `taskId`, so counting completions per
  // id would call a correct re-entry "closed twice". Pairs sequence, never nest.
  const open = new Set<string>();
  const everStarted = new Set<string>();
  const doubled: string[] = [];
  const orphanCompletions: string[] = [];
  const nested: string[] = [];
  const badResumed: string[] = [];
  for (const e of events) {
    if (e.type === 'subagent_started') {
      if (open.has(e.taskId)) nested.push(e.taskId);
      const seen = everStarted.has(e.taskId);
      if (seen !== (e.resumed === true)) badResumed.push(`${e.taskId}(resumed=${String(e.resumed)})`);
      open.add(e.taskId);
      everStarted.add(e.taskId);
    } else if (e.type === 'subagent_completed') {
      if (open.has(e.taskId)) open.delete(e.taskId);
      else if (everStarted.has(e.taskId)) doubled.push(e.taskId);
      else orphanCompletions.push(e.taskId);
    }
  }

  const unclosed = [...open];
  assertions.push(
    assert(
      'every subagent_started is closed before the stream ends',
      unclosed.length === 0,
      `${unclosed.length} subagent(s) left open: ${unclosed.join(', ')} — a consumer pairing ` +
        `started/completed live would wait forever`,
    ),
  );

  assertions.push(
    assert(
      'no subagent_started is closed twice',
      doubled.length === 0,
      `Duplicate completions: ${doubled.join(', ')} — the termination flush must skip ` +
        `subagents that already reported their own end`,
    ),
  );

  assertions.push(
    assert(
      'no subagent_completed without its subagent_started',
      orphanCompletions.length === 0,
      `Completions with no matching start: ${orphanCompletions.join(', ')}`,
    ),
  );

  assertions.push(
    assert(
      'lifecycle pairs for one taskId sequence, never nest',
      nested.length === 0,
      `A second subagent_started arrived while the previous cycle was still open: ${nested.join(', ')}`,
    ),
  );

  assertions.push(
    assert(
      '`resumed` is absent on a taskId\'s first start and true on every later one',
      badResumed.length === 0,
      `Mismarked starts: ${badResumed.join(', ')}`,
    ),
  );

  const declared = new Set(['completed', 'failed', 'aborted', 'stopped']);
  const offVocabulary = completed.filter((e) => !declared.has(e.status)).map((e) => e.status);
  assertions.push(
    assert(
      'every status is inside the declared vocabulary',
      offVocabulary.length === 0,
      `Got ${offVocabulary.map((v) => JSON.stringify(v)).join(', ')} — adapters must MAP their ` +
        `SDK's spelling onto 'completed' | 'failed' | 'aborted' | 'stopped', never forward it raw`,
    ),
  );

  // The LAST error, not the first: `error` is not always terminal. claude-code yields a
  // non-terminal `error` when a consumer's `onUserInput` callback throws and keeps
  // iterating; gemini yields non-fatal ones too. Anchoring on the first would fail a
  // perfectly conformant run whose delegation merely came after such an event.
  const terminalErrorIdx = events.map((e) => e.type).lastIndexOf('error');
  const afterError =
    terminalErrorIdx === -1
      ? []
      : events.slice(terminalErrorIdx + 1).filter((e) => e.type.startsWith('subagent_'));
  assertions.push(
    assert(
      'nothing in the subagent family follows the terminal error',
      afterError.length === 0,
      `Got: ${afterError.map((e) => e.type).join(', ')} — the flush belongs BEFORE the error`,
    ),
  );

  return buildResult('subagent_lifecycle', events, assertions);
}

/**
 * Validate a multi-turn stream.
 * Checks: ≥2 assistant_message events, ≥2 tool_use events, rawMessages.length ≥ 2.
 */
export async function assertMultiTurn(stream: AsyncIterable<UnifiedEvent>): Promise<ContractResult> {
  const events = await collectEvents(stream);
  const assertions: ContractAssertion[] = [];

  const assistantMessages = events.filter((e) => e.type === 'assistant_message');
  assertions.push(
    assert('has ≥2 assistant_message events', assistantMessages.length >= 2, `Expected ≥2 assistant_message, got ${assistantMessages.length}`),
  );

  const toolUses = events.filter((e) => e.type === 'tool_use');
  assertions.push(assert('has ≥2 tool_use events', toolUses.length >= 2, `Expected ≥2 tool_use, got ${toolUses.length}`));

  const results = events.filter((e) => e.type === 'result');
  assertions.push(assert('has result event', results.length === 1, `Expected 1 result, got ${results.length}`));

  if (results.length === 1) {
    const result = results[0] as Extract<UnifiedEvent, { type: 'result' }>;
    assertions.push(
      assert('result.rawMessages.length ≥ 2', result.rawMessages.length >= 2, `Expected ≥2 rawMessages, got ${result.rawMessages.length}`),
    );
  }

  assertions.push(...compactionOrderingAssertions(events));

  return buildResult('multi_turn', events, assertions);
}
