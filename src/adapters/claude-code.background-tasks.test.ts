// Regression tests: in streaming-input mode the claude-code input channel must stay
// OPEN while a run still holds in-flight background work.
//
// Why this is load-bearing. Our prompt is an AsyncIterable; when it ends, the SDK's
// `Query.streamInput()` calls `transport.endInput()` → `processStdin.end()`, closing
// the CLI's stdin. The control protocol (`can_use_tool`, hooks, elicitation) is
// multiplexed over that SAME stdin, so once it is closed any control request the CLI
// issues afterwards can never be answered and dies with:
//
//   Tool permission request failed: AbortError: Stream closed
//
// And `result` is NOT the end of the session: while `SDKResultMessage.background_tasks`
// is non-empty the CLI holds the session open, pauses, and wakes the model on
// `task_notification` — which then goes on to call tools, `AskUserQuestion` included.
//
// The adapter used to close the channel on the first `result` unless a
// `pushMessage()` was pending (src/adapters/claude-code.ts, `case 'result'`). It now
// also holds it while it tracks unsettled `task_*` ids — bounded by a post-settlement
// grace window and a hard cap, both pinned below.
//
// Scope note — read before trusting this file. A mocked `query()` has no real stdin, so
// nothing here can reproduce a closed transport: the `AskUserQuestion` bridge (the
// matcher-less PreToolUse hook) is invoked directly and always resolves. What this file pins is the adapter's channel LIFECYCLE. The
// user-visible symptom (`Tool permission request failed: … Stream closed`, reproduced
// on every work shape and both prompt paths) is owned by the live e2e scenario in
// src/testing/e2e/claude-code.e2e.test.ts.
//
// See spec/modules/M17-background-tasks.md (the invariants) and spec/adapters/A01-claude-code.md
// (the measurements the bounds are sized from).

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { collectEvents } from '../utils.js';
import { BACKGROUND_WAKEUP_GRACE_MS, MAX_BACKGROUND_HOLD_MS } from './claude-code.js';
import { createTestParams } from '../testing/helpers.js';
import { AdapterAbortError, AdapterBackgroundHoldExpiredError } from '../types.js';
import type { UnifiedEvent, UserInputRequest } from '../types.js';

type QueryArgs = { prompt: AsyncIterable<unknown> | string; options: Record<string, unknown> };
type Script = (args: QueryArgs) => AsyncGenerator<unknown>;

let script: Script | null = null;

/**
 * Stands in for `Query.interrupt()`. The real `query()` returns an AsyncGenerator
 * with control methods bolted on; the bare generator below has none, which is
 * itself worth exercising — an SDK that drops the method must not break teardown.
 * Tests that care about the call opt in by assigning this.
 */
let interruptStub: (() => Promise<void>) | null = null;

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return {
    ...actual,
    query: (args: QueryArgs) => {
      const gen = script!(args);
      if (interruptStub) (gen as unknown as { interrupt: unknown }).interrupt = interruptStub;
      return gen;
    },
  };
});

beforeEach(() => {
  script = null;
  interruptStub = null;
});

function resultMessage(overrides: Record<string, unknown> = {}): SDKMessage {
  return {
    type: 'result',
    subtype: 'success',
    result: 'ok',
    usage: { input_tokens: 10, output_tokens: 5 },
    session_id: 'sess-1',
    ...overrides,
  } as unknown as SDKMessage;
}

type HookFn = (input: unknown, toolUseID: string | undefined, ctx: { signal: AbortSignal }) => Promise<unknown>;

/**
 * Ask an `AskUserQuestion` the way the engine does: through the matcher-less
 * PreToolUse hook, which carries the bridge (A01). `canUseTool` only enables the
 * tool in the catalog and fails closed, so it is not the path a question takes.
 */
function askViaHook(
  options: Record<string, unknown>,
  toolInput: Record<string, unknown>,
  toolUseId: string,
): Promise<unknown> {
  const entries = (options.hooks as { PreToolUse?: { matcher?: string; hooks: HookFn[] }[] } | undefined)?.PreToolUse ?? [];
  const bridge = entries.find((h) => h.matcher === undefined);
  if (!bridge) return Promise.reject(new Error('the matcher-less PreToolUse hook is not installed'));
  return bridge.hooks[0](
    { hook_event_name: 'PreToolUse', tool_name: 'AskUserQuestion', tool_input: toolInput, tool_use_id: toolUseId },
    toolUseId,
    { signal: new AbortController().signal },
  );
}

function taskStarted(taskId: string, taskType: string, description: string): SDKMessage {
  return { type: 'system', subtype: 'task_started', task_id: taskId, task_type: taskType, description } as unknown as SDKMessage;
}

function taskProgress(taskId: string, description: string): SDKMessage {
  return { type: 'system', subtype: 'task_progress', task_id: taskId, description } as unknown as SDKMessage;
}

function taskNotification(taskId: string, status = 'completed'): SDKMessage {
  return { type: 'system', subtype: 'task_notification', task_id: taskId, status } as unknown as SDKMessage;
}

/** One in-flight backgrounded shell task, as the SDK reports it (sdk.d.ts BackgroundTaskSummary). */
const BACKGROUND_TASK_RUNNING = [
  { id: 'bg-1', type: 'shell', status: 'running', description: 'sleep 12' },
];

const TICK = Symbol('tick');

/**
 * Did the adapter already close the channel? Race the pull against one macrotask
 * tick: a closed channel resolves `{done: true}` immediately, an open one stays
 * pending and the tick wins.
 */
async function pullIsDone(pull: Promise<IteratorResult<unknown>>): Promise<boolean> {
  const winner = await Promise.race([
    pull,
    new Promise<typeof TICK>((resolve) => setImmediate(() => resolve(TICK))),
  ]);
  return winner !== TICK && (winner as IteratorResult<unknown>).done === true;
}

interface ScenarioResult {
  events: UnifiedEvent[];
  /** Was the input channel already closed right after the first `result`? */
  inputDoneAfterResult: boolean | null;
  /** The pull retained across the measurement — must resolve `done` at teardown. */
  pendingPull: Promise<IteratorResult<unknown>> | null;
  askRequests: UserInputRequest[];
}

/**
 * Drive the adapter through: seed → `result` (optionally carrying in-flight
 * background work) → measure the channel → optionally the CLI's wake-up plus an
 * `AskUserQuestion` control request → final `result`.
 */
async function runScenario(opts: {
  backgroundTasks: unknown[];
  wakeAndAsk: boolean;
  /**
   * Emit the `task_started` that registers `bg-1` as in flight. This — not the
   * `background_tasks` list on `result`, which the pinned SDK does not send — is
   * what the adapter tracks; the list is carried alongside so a future SDK that
   * does send it stays covered.
   */
  startTask?: boolean;
}): Promise<ScenarioResult> {
  let inputDoneAfterResult: boolean | null = null;
  let pendingPull: Promise<IteratorResult<unknown>> | null = null;
  const askRequests: UserInputRequest[] = [];

  script = async function* ({ prompt, options }) {
    const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]() as AsyncIterator<unknown>;
    await input.next(); // the seeded prompt message

    if (opts.startTask) {
      yield {
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-1',
        task_type: 'shell',
        description: 'sleep 12',
      } as unknown as SDKMessage;
    }

    yield resultMessage({ background_tasks: opts.backgroundTasks });

    // The measurement. In production this pull is the SDK's own read of our
    // iterable, and `done` here means `stdin.end()` on the CLI process.
    //
    // Only ONE pull may be outstanding at a time: createInputChannel keeps a single
    // `resolveNext`, so a second concurrent next() would orphan this promise. We
    // retain it and never pull again.
    pendingPull = input.next();
    inputDoneAfterResult = await pullIsDone(pendingPull);

    if (!opts.wakeAndAsk) return;

    // The CLI's wake-up once the backgrounded task settles.
    yield {
      type: 'system',
      subtype: 'task_notification',
      task_id: 'bg-1',
      status: 'completed',
    } as unknown as SDKMessage;

    // Stand-in for the control request that dies in production. Deferred by a
    // macrotask deliberately: the real SDK issues hook callbacks from its own reader
    // task, never synchronously inside `sdkIterator.next()`. Calling it inline here
    // would fire the adapter's user-input waker before its loop has armed it for
    // this iteration, and the run would hang — an artifact of the mock, not a bug.
    await new Promise<void>((resolve) => {
      setImmediate(() => {
        void askViaHook(
          options,
          {
            questions: [
              {
                question: 'A or B?',
                header: 'Pick',
                options: [{ label: 'A' }, { label: 'B' }],
              },
            ],
          },
          'toolu_test',
        ).then(
          () => resolve(),
          () => resolve(),
        );
      });
    });

    yield resultMessage({ result: 'done', background_tasks: [] });
  };

  const { ClaudeCodeAdapter } = await import('./claude-code.js');
  const adapter = new ClaudeCodeAdapter();
  const events = await collectEvents(
    adapter.execute(
      createTestParams({
        streamingInput: true,
        onUserInput: async (req) => {
          askRequests.push(req);
          return { action: 'accept', answers: [['A']] };
        },
      }),
    ),
    // Short: a channel-lifecycle deadlock should fail fast, not stall CI.
    15_000,
  );

  return { events, inputDoneAfterResult, pendingPull, askRequests };
}

describe('claude-code streaming input — background-task session hold', () => {
  // THE invariant (M17). In production this pull is the SDK's own read of our
  // iterable and `done` means `stdin.end()` on the CLI process — which also ends
  // the control protocol multiplexed onto that stdin, so the woken model's
  // AskUserQuestion is denied inside the CLI with nothing but a `Stream closed`
  // tool result to show for it. Live evidence recorded in spec/adapters/A01-claude-code.md.
  it('keeps the input channel open at `result` while background work is in flight', async () => {
    const { inputDoneAfterResult } = await runScenario({
      backgroundTasks: BACKGROUND_TASK_RUNNING,
      wakeAndAsk: true,
      startTask: true,
    });

    expect(
      inputDoneAfterResult,
      'the channel must outlive a `result` that still has background work in flight — ' +
        'closing it kills the engine\'s control transport while the session is alive',
    ).toBe(false);
  });

  it('closes the input channel when no background work is in flight and no push is pending', async () => {
    const { inputDoneAfterResult, pendingPull, events } = await runScenario({
      backgroundTasks: [],
      wakeAndAsk: false,
    });

    // The one-shot contract: an empty channel is closed synchronously at `result`,
    // which is what makes a late pushMessage() return false. The fix must not widen
    // the keep-open condition beyond in-flight background work.
    expect(inputDoneAfterResult).toBe(true);
    await expect(pendingPull!).resolves.toMatchObject({ done: true });
    expect(events.some((e) => e.type === 'result')).toBe(true);
  });

  it('services a post-wake-up AskUserQuestion through the user-input waker', async () => {
    // Green in both worlds — the mock calls the bridge hook directly, bypassing the real
    // (closed) transport. This guards the loop's waker race: a control request that
    // arrives after a `task_notification` must still reach onUserInput.
    const { events, askRequests } = await runScenario({
      backgroundTasks: BACKGROUND_TASK_RUNNING,
      wakeAndAsk: true,
      startTask: true,
    });

    const requests = events.filter((e) => e.type === 'user_input_request');
    expect(requests).toHaveLength(1);
    expect(askRequests).toHaveLength(1);
    expect(askRequests[0].source).toBe('model-tool');
    expect(askRequests[0].questions[0].question).toBe('A or B?');

    // The wake-up is surfaced on the background-task family, not as a subagent
    // (routed by `task_type` — M17).
    expect(events.some((e) => e.type === 'background_task_completed')).toBe(true);
    expect(events.some((e) => e.type === 'subagent_completed')).toBe(false);
  });
});

// --- Subagents settle on their tool_result, background work on its notification ---

/**
 * A Task subagent, optionally reporting back inside the turn. Both shapes are real:
 * a subagent that finishes in-turn returns through its `tool_result` and never emits
 * `task_notification`, while one that outlives the turn settles the other way. The
 * adapter has to hold for the second without holding forever on the first.
 */
function subagentScript(opts: { finishBeforeResult: boolean }): Script {
  return async function* ({ prompt }) {
    const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]() as AsyncIterator<unknown>;
    await input.next();

    yield {
      type: 'system',
      subtype: 'task_started',
      task_id: 'sub-1',
      task_type: 'local_agent',
      tool_use_id: 'toolu_task',
      description: 'review the diff',
    } as unknown as SDKMessage;

    // The Agent tool's own tool_result lands at DISPATCH, not at completion — the
    // subagent runs on afterwards. Included because it must NOT be read as a settle.
    yield {
      type: 'user',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_task', content: 'launched' }],
      },
    } as unknown as SDKMessage;

    if (opts.finishBeforeResult) {
      yield {
        type: 'system',
        subtype: 'task_updated',
        task_id: 'sub-1',
        patch: { status: 'completed', end_time: 1 },
      } as unknown as SDKMessage;
    }

    yield resultMessage();

    const pull = input.next();
    if (!opts.finishBeforeResult) {
      // Settles late, then wakes the model — the shape the bug report showed.
      yield {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'sub-1',
        status: 'completed',
      } as unknown as SDKMessage;
      yield resultMessage();
    }
    await pull;
  };
}

describe('claude-code — subagent tasks and the hold', () => {
  // Fake timers: the run ends on the wake-up grace, and burning that in real time
  // would put BACKGROUND_WAKEUP_GRACE_MS of dead wall-clock into every CI run.
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('a subagent still outstanding at `result` holds the channel until it settles', async () => {
    script = subagentScript({ finishBeforeResult: false });
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const events = await drainWithClock(
      new ClaudeCodeAdapter().execute(createTestParams({ streamingInput: true })),
    );

    // A subagent is not background work: it holds the session (that is the hold's
    // job) but never appears on this signal, whose documented meaning is
    // "engine-backgrounded side work, never a subagent" (M17, types.ts).
    const first = events.find((e) => e.type === 'result');
    expect(first && 'backgroundTasks' in first ? first.backgroundTasks : undefined).toBeUndefined();
    // The continuation turn ran, which is only possible if the channel stayed open.
    expect(events.filter((e) => e.type === 'result')).toHaveLength(2);
    expect(events.some((e) => e.type === 'subagent_completed')).toBe(true);
  });
});

// --- The hold is bounded ---

/**
 * Hold the channel for one backgrounded task, then go quiet: either the task
 * settles and the engine never wakes the model (`settle: true` → the grace
 * window decides), or it never settles at all (`settle: false` → the hard cap
 * decides). Both are the shapes that would otherwise turn the hold into a hang.
 */
function holdThenGoQuietScript(opts: { settle: boolean }): Script {
  return async function* ({ prompt }) {
    const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]() as AsyncIterator<unknown>;
    await input.next();

    yield {
      type: 'system',
      subtype: 'task_started',
      task_id: 'bg-1',
      task_type: 'shell',
      description: 'sleep 3600',
    } as unknown as SDKMessage;
    yield resultMessage();

    // The SDK's read of our iterable. Stays pending while the adapter holds the
    // channel; resolves `done` the moment a bound expires and it closes — which
    // is `stdin.end()` in production, and ends this generator exactly as the real
    // SDK's `for await` would.
    const pull = input.next();

    if (opts.settle) {
      yield {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-1',
        status: 'completed',
      } as unknown as SDKMessage;
    }

    await pull;
  };
}

/**
 * Drain under fake timers. Two reasons this is hand-rolled: `collectEvents` arms
 * its own `setTimeout`, which the fake clock would trip; and the clock may only
 * be advanced once the run is actually parked on a hold timer — advancing it up
 * front (before `execute()` has even imported the SDK) fires nothing and the run
 * then waits forever on a timer armed after the advance. So: pull, let the run
 * progress on its own, and only push the clock while the pull is still pending.
 */
async function drainWithClock(
  stream: AsyncIterable<UnifiedEvent>,
  ceilingMs = MAX_BACKGROUND_HOLD_MS + BACKGROUND_WAKEUP_GRACE_MS + 5_000,
): Promise<UnifiedEvent[]> {
  const STEP_MS = 1_000;
  const CEILING_MS = ceilingMs;
  const iterator = stream[Symbol.asyncIterator]();
  const events: UnifiedEvent[] = [];

  for (;;) {
    let settled = false;
    const pull = iterator.next().then((r) => {
      settled = true;
      return r;
    });
    for (let waited = 0; !settled && waited <= CEILING_MS; waited += STEP_MS) {
      await vi.advanceTimersByTimeAsync(STEP_MS);
    }
    const next = await pull;
    if (next.done) return events;
    events.push(next.value);
  }
}

/**
 * `drainWithClock` plus the one thing the bound-configuration tests need: HOW MUCH
 * virtual time the run actually consumed. Without it "the tail got shorter" can only
 * be tested by letting the run hang past a tight ceiling, which fails as a timeout
 * rather than as an assertion.
 *
 * COUNTED FROM THE FIRST `result`, deliberately. The tail these tests are about is
 * the dead time a task-touching run pays AFTER the consumer has its result — that is
 * what the bounds govern. Everything before it is startup, and startup here is real
 * async work (module resolution, the mocked dynamic import) that this loop can only
 * wait out in 500ms virtual steps. Counting those made the measurement a function of
 * how warm the module cache happened to be, which is a flake, not a bound.
 */
async function drainMeasuringClock(
  stream: AsyncIterable<UnifiedEvent>,
): Promise<{ events: UnifiedEvent[]; advancedMs: number }> {
  const STEP_MS = 500;
  const CEILING_MS = MAX_BACKGROUND_HOLD_MS + BACKGROUND_WAKEUP_GRACE_MS + 5_000;
  const iterator = stream[Symbol.asyncIterator]();
  const events: UnifiedEvent[] = [];
  let advancedMs = 0;
  let counting = false;

  for (;;) {
    let settled = false;
    const pull = iterator.next().then((r) => {
      settled = true;
      return r;
    });
    for (let waited = 0; !settled && waited <= CEILING_MS; waited += STEP_MS) {
      await vi.advanceTimersByTimeAsync(STEP_MS);
      // Counted even when this step is the one that ends the run: the bound elapsed
      // inside it, so dropping it would under-report every tail by exactly one step.
      if (counting) advancedMs += STEP_MS;
    }
    const next = await pull;
    if (next.done) return { events, advancedMs };
    events.push(next.value);
    if (next.value.type === 'result') counting = true;
  }
}

/**
 * Pull events until the run's first `result`, under the fake clock. The per-pull
 * budget is the same generous one the full drains use: everything before the result
 * is startup, and startup is real async work this loop can only wait out in virtual
 * steps — a tight budget here gives up on a cold module cache rather than on a bug.
 */
async function drainUntilResult(iterator: AsyncIterator<UnifiedEvent>): Promise<UnifiedEvent[]> {
  const STEP_MS = 500;
  const CEILING_MS = MAX_BACKGROUND_HOLD_MS + BACKGROUND_WAKEUP_GRACE_MS + 5_000;
  const seen: UnifiedEvent[] = [];
  for (;;) {
    let settled = false;
    const pull = iterator.next().then((r) => {
      settled = true;
      return r;
    });
    for (let waited = 0; !settled && waited <= CEILING_MS; waited += STEP_MS) {
      await vi.advanceTimersByTimeAsync(STEP_MS);
    }
    const next = await pull;
    if (next.done) return seen;
    seen.push(next.value);
    if (next.value.type === 'result') return seen;
  }
}

describe('claude-code — the background-task hold is bounded', () => {
  beforeEach(() => {
    // Only timers: the harness leans on real setImmediate for its macrotask
    // deferrals, and faking those would deadlock the mock rather than test it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  // THE F1 REGRESSION. Settled work plus a quiet engine is how a healthy
  // task-touching run ENDS — it is where the pre-hold code closed the channel, at
  // `result`. Warning there told every such run that its work "did not run", which
  // is both false and alarming: a data-loss banner on the happy path.
  it('ends silently when the settled task never wakes the model', async () => {
    script = holdThenGoQuietScript({ settle: true });
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const adapter = new ClaudeCodeAdapter();

    const events = await drainWithClock(adapter.execute(createTestParams({ streamingInput: true })));

    expect(
      events.filter((e) => e.type === 'warning'),
      'settled work + a quiet engine is the normal end of the run, not a truncation',
    ).toEqual([]);
    expect(events.some((e) => e.type === 'background_task_completed')).toBe(true);
    expect(events.some((e) => e.type === 'result')).toBe(true);
  });

  // THE DEFECT THIS RELEASE FIXES. The cap used to close the input channel and let
  // the run carry on. That channel is the CLI's only host-side control transport, so
  // the session continued with MCP, canUseTool, hooks and elicitation all silently
  // dead — the consumer saw a warning, then dozens of `(<tool> completed with no
  // output)` results. Cap expiry must END the run, with an error a consumer can
  // branch on.
  it('ends the run with a typed error at the hard cap, instead of severing the channel', async () => {
    script = holdThenGoQuietScript({ settle: false });
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const adapter = new ClaudeCodeAdapter();

    // Nothing settles, so the grace window never arms — only the cap can end this.
    const events = await drainWithClock(adapter.execute(createTestParams({ streamingInput: true })));

    const terminal = events.find((e) => e.type === 'error');
    expect(terminal, 'a task that never settles must hit the cap and end the run').toBeDefined();
    expect((terminal as { error: Error }).error).toBeInstanceOf(AdapterBackgroundHoldExpiredError);
    expect((terminal as { error: AdapterBackgroundHoldExpiredError }).error.capMs).toBe(MAX_BACKGROUND_HOLD_MS);
    // Distinguishable from the consumer's own levers, which is the whole point of a
    // typed error over a warning string.
    expect((terminal as { error: Error }).error).not.toBeInstanceOf(AdapterAbortError);
    expect(events.filter((e) => e.type === 'warning')).toEqual([]);
    expect(events.indexOf(terminal!), 'and it is the last thing the run says').toBe(events.length - 1);
  });

  it('reports in-flight work on the held result so consumers know it is not terminal', async () => {
    script = holdThenGoQuietScript({ settle: false });
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const adapter = new ClaudeCodeAdapter();

    const events = await drainWithClock(adapter.execute(createTestParams({ streamingInput: true })));

    const result = events.find((e) => e.type === 'result');
    expect(result && 'backgroundTasks' in result ? result.backgroundTasks : undefined).toEqual([
      { taskId: 'bg-1', taskType: 'shell', description: 'sleep 3600' },
    ]);
  });

  it('a subagent that finished before the result ends on the short window, silently', async () => {
    // The common subagent shape: the helpers report themselves done (`task_updated`)
    // before the turn's result, and the engine then either wakes the model at once or
    // never. Waiting out the two-minute cap for that is dead time on every such run —
    // which is exactly what a first cut of this fix did. Ending on the short window is
    // the whole point, and no warning belongs on a run where nothing went wrong.
    script = subagentScript({ finishBeforeResult: true });
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const adapter = new ClaudeCodeAdapter();

    const events = await drainWithClock(adapter.execute(createTestParams({ streamingInput: true })));

    // The cap is the only bound that speaks; silence therefore proves the short one won.
    expect(events.filter((e) => e.type === 'warning')).toEqual([]);
    expect(events.some((e) => e.type === 'result')).toBe(true);
  });

  // THE F2 REGRESSION. The cap used to be armed once at the first held `result` and
  // never released, so an engine that DID take the wake-up got cut off two minutes
  // later mid-turn — closing the CLI's stdin, and with it the control protocol
  // multiplexed onto it. That is the `Stream closed` defect this release exists to
  // fix, re-created by its own safety net.
  it('never truncates a resumed run that stays busy past the hard cap', async () => {
    const BEAT_MS = 20_000;
    const BEATS = 8; // 160s of continuation turn — well past MAX_BACKGROUND_HOLD_MS
    script = async function* ({ prompt }) {
      const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]() as AsyncIterator<unknown>;
      await input.next();

      yield {
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-1',
        task_type: 'shell',
        description: 'sleep 200',
      } as unknown as SDKMessage;
      yield resultMessage();

      const pull = input.next();
      // The engine takes the wake-up and works, unhurriedly. Each beat is a real
      // `setTimeout` under the fake clock, so this is 160 simulated seconds of a
      // live turn — the exact stretch the old cap fired in the middle of.
      for (let i = 0; i < BEATS; i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, BEAT_MS));
        yield {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: `beat ${i}` }] },
        } as unknown as SDKMessage;
      }

      yield {
        type: 'system',
        subtype: 'task_updated',
        task_id: 'bg-1',
        patch: { status: 'completed', end_time: 1 },
      } as unknown as SDKMessage;
      yield resultMessage({ result: 'done' });
      await pull;
    };

    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const events = await drainWithClock(
      new ClaudeCodeAdapter().execute(createTestParams({ streamingInput: true })),
      BEAT_MS * BEATS + MAX_BACKGROUND_HOLD_MS + BACKGROUND_WAKEUP_GRACE_MS + 5_000,
    );

    expect(
      events.filter((e) => e.type === 'assistant_message'),
      'every beat of the continuation turn must survive — a bound firing mid-turn ' +
        'closes the control transport, which is the defect this release fixes',
    ).toHaveLength(BEATS);
    expect(events.filter((e) => e.type === 'result')).toHaveLength(2);
    expect(events.filter((e) => e.type === 'warning')).toEqual([]);
  });

  // F4. Every SDK message used to DISARM the grace while only `task_*` events re-armed
  // it, so a single unrelated frame left the short bound gone and the run waiting out
  // the two-minute cap instead. Both frames below are real: the engine emits
  // `system/status` and `system/background_tasks_changed` while it babysits work.
  it('a stray non-task frame during a settled hold still ends on the short window', async () => {
    script = async function* ({ prompt }) {
      const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]() as AsyncIterator<unknown>;
      await input.next();

      yield {
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-1',
        task_type: 'shell',
        description: 'sleep 3',
      } as unknown as SDKMessage;
      yield {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-1',
        status: 'completed',
      } as unknown as SDKMessage;
      yield resultMessage();

      const pull = input.next();
      await new Promise<void>((resolve) => setTimeout(resolve, 2_000));
      yield { type: 'system', subtype: 'background_tasks_changed' } as unknown as SDKMessage;
      await pull;
    };

    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const events = await drainWithClock(
      new ClaudeCodeAdapter().execute(createTestParams({ streamingInput: true })),
    );

    // The cap is the only bound that ends the run with an error, so its absence is
    // what proves the short bound decided this run.
    expect(
      events.filter((e) => e.type === 'warning' || e.type === 'error'),
      'a stray frame must RE-ARM the short bound, not disarm it and fall through to the cap',
    ).toEqual([]);
  });

  // THE CLOSED VOCABULARY (M17/A01, 0.9.14). The hold cap is re-armed ONLY by the
  // task_started / task_progress / task_notification frames the adapter routes into a
  // tracked unit's background_task_* or subagent_* family — "and by nothing else". A
  // build emitting progress for minutes is visibly working and survives the cap.
  it('a background task that keeps reporting progress is not truncated by the cap', async () => {
    const BEAT_MS = 20_000;
    const BEATS = 8; // 160s of work — well past MAX_BACKGROUND_HOLD_MS

    script = async function* ({ prompt }) {
      const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]() as AsyncIterator<unknown>;
      await input.next();

      yield {
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-build',
        task_type: 'local_bash',
        description: 'npm run build',
      } as unknown as SDKMessage;
      yield resultMessage();

      const pull = input.next();
      for (let i = 0; i < BEATS; i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, BEAT_MS));
        yield {
          type: 'system',
          subtype: 'task_progress',
          task_id: 'bg-build',
          description: `step ${i}`,
        } as unknown as SDKMessage;
      }

      yield {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'bg-build',
        status: 'completed',
      } as unknown as SDKMessage;
      await pull;
    };

    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const events = await drainWithClock(
      new ClaudeCodeAdapter().execute(createTestParams({ streamingInput: true })),
      BEAT_MS * BEATS + MAX_BACKGROUND_HOLD_MS + BACKGROUND_WAKEUP_GRACE_MS + 5_000,
    );

    expect(
      events.filter((e) => e.type === 'error'),
      'work that is visibly moving must not be called stalled',
    ).toEqual([]);
    expect(events.some((e) => e.type === 'background_task_completed')).toBe(true);
  });

  // AC (edge-case): "A parked stretch in which no subagent_* event arrives for a
  // tracked held subagent ends at the cap with AdapterBackgroundHoldExpiredError."
  // The other half of "and by nothing else": subagent token content (frames carrying
  // `parent_tool_use_id`) is not a subagent_* lifecycle event, so it does NOT re-arm
  // the cap. The cap still fires on genuine silence — it is no way to hold forever.
  it('a held subagent with no subagent_* event for the full cap ends at the cap — token output does not re-arm it', async () => {
    const BEAT_MS = 20_000;
    const BEATS = 8;

    script = async function* ({ prompt, options }) {
      const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]() as AsyncIterator<unknown>;
      await input.next();

      yield taskStarted('sub-1', 'subagent', 'research');
      yield resultMessage();

      const signal = (options.abortController as AbortController | undefined)?.signal;
      for (let i = 0; i < BEATS && !signal?.aborted; i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, BEAT_MS));
        yield {
          type: 'assistant',
          parent_tool_use_id: 'toolu_sub_1',
          message: { role: 'assistant', content: [{ type: 'text', text: `sub beat ${i}` }] },
        } as unknown as SDKMessage;
      }
    };

    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const events = await drainWithClock(
      new ClaudeCodeAdapter().execute(createTestParams({ streamingInput: true })),
      BEAT_MS * BEATS + MAX_BACKGROUND_HOLD_MS + BACKGROUND_WAKEUP_GRACE_MS + 5_000,
    );

    const terminal = events.at(-1)!;
    expect(terminal.type).toBe('error');
    expect((terminal as { error: Error }).error).toBeInstanceOf(AdapterBackgroundHoldExpiredError);
    // The open subagent is closed by the synthesized completion before the error.
    expect(events.filter((e) => e.type === 'subagent_completed')).toMatchObject([{ taskId: 'sub-1', status: 'aborted' }]);
  });

  // AC (requirement): "A held subagent emitting subagent_progress re-arms the hold cap
  // and is never cut short by it." 0.9.14 — before it, only background_task_* frames
  // moved the cap, so a subagent visibly working past its turn was killed at 90s.
  it('a held subagent emitting subagent_progress re-arms the cap and is never cut short by it', async () => {
    const BEAT_MS = 20_000;
    const BEATS = 8; // 160s of work — well past MAX_BACKGROUND_HOLD_MS

    script = async function* ({ prompt }) {
      const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]() as AsyncIterator<unknown>;
      await input.next();

      yield taskStarted('sub-1', 'subagent', 'research');
      yield resultMessage();

      const pull = input.next();
      for (let i = 0; i < BEATS; i += 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, BEAT_MS));
        yield taskProgress('sub-1', `step ${i}`);
      }
      yield taskNotification('sub-1');
      await pull;
    };

    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const events = await drainWithClock(
      new ClaudeCodeAdapter().execute(createTestParams({ streamingInput: true })),
      BEAT_MS * BEATS + MAX_BACKGROUND_HOLD_MS + BACKGROUND_WAKEUP_GRACE_MS + 5_000,
    );

    expect(events.filter((e) => e.type === 'error'), 'a subagent that keeps reporting is not stalled').toEqual([]);
    expect(events.filter((e) => e.type === 'subagent_progress')).toHaveLength(BEATS);
    expect(events.filter((e) => e.type === 'subagent_completed')).toMatchObject([{ taskId: 'sub-1', status: 'completed' }]);
  });

  // AC (edge-case): "A parked stretch in which one tracked unit stays silent while
  // another keeps reporting does not end at the cap." The cap is ONE timer shared by
  // the hold, re-armed by whichever unit spoke last — a per-unit timer would expire on
  // the silent one. Both directions: the reporting unit is a subagent, then a task.
  for (const [silent, reporting] of [
    [{ id: 'bg-sleep', type: 'local_bash' }, { id: 'sub-1', type: 'subagent' }],
    [{ id: 'sub-1', type: 'subagent' }, { id: 'bg-build', type: 'local_bash' }],
  ] as const) {
    it(`a silent ${silent.type} alongside a reporting ${reporting.type} does not end at the cap`, async () => {
      const BEAT_MS = 20_000;
      const BEATS = 8;

      script = async function* ({ prompt }) {
        const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]() as AsyncIterator<unknown>;
        await input.next();

        yield taskStarted(silent.id, silent.type, 'silent unit');
        yield taskStarted(reporting.id, reporting.type, 'reporting unit');
        yield resultMessage();

        const pull = input.next();
        for (let i = 0; i < BEATS; i += 1) {
          await new Promise<void>((resolve) => setTimeout(resolve, BEAT_MS));
          yield taskProgress(reporting.id, `step ${i}`);
        }
        yield taskNotification(reporting.id);
        yield taskNotification(silent.id);
        await pull;
      };

      const { ClaudeCodeAdapter } = await import('./claude-code.js');
      const events = await drainWithClock(
        new ClaudeCodeAdapter().execute(createTestParams({ streamingInput: true })),
        BEAT_MS * BEATS + MAX_BACKGROUND_HOLD_MS + BACKGROUND_WAKEUP_GRACE_MS + 5_000,
      );

      expect(events.filter((e) => e.type === 'error'), 'the silent unit must not expire the stretch').toEqual([]);
      expect(events.filter((e) => e.type === 'subagent_completed')).toMatchObject([{ taskId: 'sub-1', status: 'completed' }]);
      expect(events.some((e) => e.type === 'background_task_completed')).toBe(true);
    });
  }

  // The membership half of the closed vocabulary: a subagent_* frame re-arms the cap
  // only when it belongs to a unit the hold is waiting on. A teammate is never tracked
  // (M06), and a progress frame for an id never seen starting names no unit.
  for (const [label, chatterId, preamble] of [
    ['a teammate', 'mate-1', [taskStarted('mate-1', 'in_process_teammate', 'peer')]],
    ['an id never seen starting', 'ghost-1', []],
  ] as const) {
    it(`progress from ${label} does not re-arm the cap`, async () => {
      const BEAT_MS = 20_000;
      const BEATS = 8;

      script = async function* ({ prompt, options }) {
        const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]() as AsyncIterator<unknown>;
        await input.next();

        yield* preamble;
        yield taskStarted('sub-1', 'subagent', 'silent tracked subagent');
        yield resultMessage();

        const signal = (options.abortController as AbortController | undefined)?.signal;
        for (let i = 0; i < BEATS && !signal?.aborted; i += 1) {
          await new Promise<void>((resolve) => setTimeout(resolve, BEAT_MS));
          yield taskProgress(chatterId, `chatter ${i}`);
        }
      };

      const { ClaudeCodeAdapter } = await import('./claude-code.js');
      const events = await drainWithClock(
        new ClaudeCodeAdapter().execute(createTestParams({ streamingInput: true })),
        BEAT_MS * BEATS + MAX_BACKGROUND_HOLD_MS + BACKGROUND_WAKEUP_GRACE_MS + 5_000,
      );

      const terminal = events.at(-1)!;
      expect(terminal.type).toBe('error');
      expect((terminal as { error: Error }).error).toBeInstanceOf(AdapterBackgroundHoldExpiredError);
    });
  }

  // The cap now ABORTS the run, and an abort must not leave the SDK holding a promise
  // that never settles. Every exit path has to empty the pending map — only the
  // user-input drain did, so a question outstanding when any other path fired leaked
  // its callback and closure for the life of the process.
  it('settles an outstanding user-input request when the cap ends the run', async () => {
    let settledWith: unknown;
    script = async function* ({ prompt, options }) {
      const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]() as AsyncIterator<unknown>;
      await input.next();

      yield {
        type: 'system',
        subtype: 'task_started',
        task_id: 'bg-1',
        task_type: 'shell',
        description: 'sleep 3600',
      } as unknown as SDKMessage;
      yield resultMessage();

      const pull = input.next();
      // The woken model asks something the host never answers — the state a real
      // session sits in whenever a question is on screen. Deferred a macrotask so the
      // adapter's loop has armed its waker first (see the note in runScenario).
      await new Promise<void>((resolve) => setImmediate(resolve));
      void askViaHook(
        options,
        { questions: [{ question: 'now what?', header: 'x', options: [{ label: 'a' }, { label: 'b' }] }] },
        'toolu_held',
      ).then((r) => {
        settledWith = r;
      });
      await pull;
    };

    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const events = await drainWithClock(
      new ClaudeCodeAdapter().execute(
        createTestParams({ streamingInput: true, onUserInput: () => new Promise<never>(() => {}) }),
      ),
    );

    expect(events.some((e) => e.type === 'error' && e.error instanceof AdapterBackgroundHoldExpiredError)).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(settledWith, 'a promise the SDK awaits must never outlive the run').toBeDefined();
  });

  it('abort() releases a held run without waiting for the bounds', async () => {
    script = holdThenGoQuietScript({ settle: false });
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const adapter = new ClaudeCodeAdapter();

    const stream = adapter.execute(createTestParams({ streamingInput: true }));
    const events: UnifiedEvent[] = [];
    for await (const e of stream) {
      events.push(e);
      if (e.type === 'result') adapter.abort();
    }

    expect(events.some((e) => e.type === 'error' && e.error instanceof AdapterAbortError)).toBe(true);
    expect(events.some((e) => e.type === 'error' && e.error instanceof AdapterBackgroundHoldExpiredError)).toBe(false);
  });

  // A consumer that abandons the stream — `break` in its `for await`, or an explicit
  // `.return()` — unwinds the generator, which runs only the `finally` blocks it is
  // suspended INSIDE. Everything yielded before the run's own try (adapter_ready, the
  // sandbox and peer-SDK warnings) sits outside all of them, so teardown has to be
  // owned one level up. What leaks otherwise is not just memory: an abandoned run's
  // MCP claim is process-global, so it would fail every LATER run using the same server.
  it('abandoning the stream tears the run down, even from before the CLI is spawned', async () => {
    script = holdThenGoQuietScript({ settle: true });
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const adapter = new ClaudeCodeAdapter();
    const live = () => (adapter as unknown as { runs: Set<unknown> }).runs.size;

    const early = adapter.execute(createTestParams({ streamingInput: true }))[Symbol.asyncIterator]();
    const first = await early.next();
    expect(first.value?.type, 'adapter_ready is yielded well before the run’s own try').toBe('adapter_ready');
    expect(live(), 'registered from the first line, so an early abort can still reach it').toBe(1);

    await early.return?.(undefined as never);
    expect(live(), 'and deregistered however the consumer leaves').toBe(0);

    // The same holds once the run is well underway.
    const late = adapter.execute(createTestParams({ streamingInput: true }))[Symbol.asyncIterator]();
    await drainUntilResult(late);
    expect(live()).toBe(1);
    await late.return?.(undefined as never);
    expect(live()).toBe(0);
  });

  it('a consumer that stops the session after its result still gets a clean end', async () => {
    // `abort()` is how a consumer says "I have what I need" — commonly right after the
    // final `result`, from inside its own loop. The flag it sets is the same one a cap
    // expiry sets, so keying the run's outcome off `signal.aborted` alone would report
    // a perfectly successful run as a failed one.
    script = async function* ({ prompt }) {
      const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]() as AsyncIterator<unknown>;
      await input.next();
      yield resultMessage();
    };
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const adapter = new ClaudeCodeAdapter();

    const events: UnifiedEvent[] = [];
    for await (const event of adapter.execute(createTestParams({ streamingInput: true }))) {
      events.push(event);
      if (event.type === 'result') adapter.abort();
    }

    expect(events.some((e) => e.type === 'result')).toBe(true);
    expect(
      events.filter((e) => e.type === 'error'),
      'a completed run must not end in an error',
    ).toEqual([]);
  });

  // Run state used to be four fields on the adapter, each overwritten by the next
  // execute(). Two concurrent runs therefore clobbered each other's abort handles:
  // abort() reached only the newest, and the older run — plus its CLI subprocess —
  // could not be stopped at all.
  it('abort() reaches every run in flight, not just the most recent', async () => {
    script = holdThenGoQuietScript({ settle: false });
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const adapter = new ClaudeCodeAdapter();

    const first = adapter.execute(createTestParams({ streamingInput: true }))[Symbol.asyncIterator]();
    const second = adapter.execute(createTestParams({ streamingInput: true }))[Symbol.asyncIterator]();

    // Drive both to their held `result`, so each is parked with the channel open.
    expect((await drainUntilResult(first)).some((e) => e.type === 'result')).toBe(true);
    expect((await drainUntilResult(second)).some((e) => e.type === 'result')).toBe(true);

    adapter.abort();

    const nextError = async (it: AsyncIterator<UnifiedEvent>) => {
      for (;;) {
        const next = await it.next();
        if (next.done) return undefined;
        if (next.value.type === 'error') return next.value.error;
      }
    };
    expect(await nextError(first), 'the older run must be stoppable too').toBeInstanceOf(AdapterAbortError);
    expect(await nextError(second)).toBeInstanceOf(AdapterAbortError);
  });

  // `touchedATask()` used to be `kindById.size > 0` over a map that is never pruned,
  // so ONE subagent early in a run armed the hold at every later `result` for the rest
  // of the run — each one paying the grace tail, and each one arming the cap that
  // could then end the session. The signal has to decay once a turn has passed on it.
  it('a task that settled a turn ago no longer holds the session at a later result', async () => {
    script = async function* ({ prompt }) {
      const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]() as AsyncIterator<unknown>;
      await input.next();

      yield {
        type: 'system',
        subtype: 'task_started',
        task_id: 'sub-1',
        task_type: 'subagent',
        description: 'research',
      } as unknown as SDKMessage;
      yield {
        type: 'system',
        subtype: 'task_notification',
        task_id: 'sub-1',
        status: 'completed',
      } as unknown as SDKMessage;
      // Turn 1's result: the settlement is fresh, so holding here is correct — this is
      // the measured shape where the engine goes on to wake the model.
      yield resultMessage();

      const pull = input.next();
      // ...and it does. A continuation turn runs and ends. Nothing task-related
      // happens in it.
      yield {
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: 'continued' }] },
      } as unknown as SDKMessage;
      yield resultMessage({ result: 'done' });
      await pull;
    };

    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const { events, advancedMs } = await drainMeasuringClock(
      new ClaudeCodeAdapter().execute(createTestParams({ streamingInput: true })),
    );

    expect(events.filter((e) => e.type === 'result')).toHaveLength(2);
    expect(
      advancedMs,
      'the second result has no live reason to hold, so it must end the run at once',
    ).toBeLessThan(BACKGROUND_WAKEUP_GRACE_MS);
  });

  // The bounds are sized off measurements of ONE engine (see A01), and the grace is
  // paid as dead time at the end of EVERY task-touching run — including one whose
  // subagents all finished in-turn. A consumer on a tighter wall-clock budget has to
  // be able to buy that tail back, so both bounds are `architectureConfig` levers.
  it('claude_backgroundGraceMs shortens the tail a task-touching run pays', async () => {
    script = holdThenGoQuietScript({ settle: true });
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const adapter = new ClaudeCodeAdapter();

    const { events, advancedMs } = await drainMeasuringClock(
      adapter.execute(
        createTestParams({ streamingInput: true, architectureConfig: { claude_backgroundGraceMs: 1_000 } }),
      ),
    );

    expect(events.some((e) => e.type === 'result')).toBe(true);
    expect(advancedMs, 'the run must end on the configured window, not the 15s default').toBeLessThan(
      BACKGROUND_WAKEUP_GRACE_MS,
    );
  });

  it('falls back to the measured default when the lever is given a nonsense value', async () => {
    // A `0` or a negative would disarm a bound whose whole job is keeping the control
    // channel open, so a bad value must degrade to the default, never to "no bound".
    script = holdThenGoQuietScript({ settle: true });
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const adapter = new ClaudeCodeAdapter();

    const { events, advancedMs } = await drainMeasuringClock(
      adapter.execute(
        createTestParams({ streamingInput: true, architectureConfig: { claude_backgroundGraceMs: 0 } }),
      ),
    );

    expect(events.some((e) => e.type === 'result')).toBe(true);
    expect(advancedMs).toBeGreaterThanOrEqual(BACKGROUND_WAKEUP_GRACE_MS);
  });

  it('claude_backgroundHoldCapMs bounds work that never settles', async () => {
    script = holdThenGoQuietScript({ settle: false });
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const adapter = new ClaudeCodeAdapter();

    const { events, advancedMs } = await drainMeasuringClock(
      adapter.execute(
        createTestParams({ streamingInput: true, architectureConfig: { claude_backgroundHoldCapMs: 6_000 } }),
      ),
    );

    const terminal = events.find((e) => e.type === 'error');
    expect(terminal).toBeDefined();
    expect((terminal as { error: AdapterBackgroundHoldExpiredError }).error.capMs).toBe(6_000);
    expect(advancedMs).toBeLessThan(MAX_BACKGROUND_HOLD_MS);
  });

  it('a null cap disarms the bound rather than resetting it to the default', async () => {
    // Consumers had no escape hatch: every non-positive value was read as a typo and
    // replaced by the default, so a bound that can end their run could only be raised.
    // With it disarmed, `timeoutMs` is the only clock left — asserted here by the run
    // NOT ending on its own.
    script = holdThenGoQuietScript({ settle: false });
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const adapter = new ClaudeCodeAdapter();

    const stream = adapter.execute(
      createTestParams({ streamingInput: true, architectureConfig: { claude_backgroundHoldCapMs: null } }),
    );
    const iterator = stream[Symbol.asyncIterator]();
    // Drain up to the result, then prove nothing further arrives across ten caps'
    // worth of virtual time.
    const seen = await drainUntilResult(iterator);
    expect(seen.some((e) => e.type === 'result')).toBe(true);

    let ended = false;
    void iterator.next().then(() => {
      ended = true;
    });
    await vi.advanceTimersByTimeAsync(MAX_BACKGROUND_HOLD_MS * 10);
    expect(ended, 'a disarmed cap must not end the run').toBe(false);

    adapter.abort();
    await vi.advanceTimersByTimeAsync(100);
    await iterator.return?.();
  });
});

// --- Abort / cut-off contract while a user-input request is outstanding ---

/**
 * A control request the host has not answered yet. Nothing about the run advances
 * until `onUserInput` resolves — which, for a real host, means a human replying over
 * an HTTP round-trip. So this is the state a session sits in whenever a question is
 * on screen, and `abort()` is the only lever the host has left.
 */
function askOnceScript(): Script {
  return async function* ({ prompt, options }) {
    const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]() as AsyncIterator<unknown>;
    await input.next();

    // Deferred a macrotask so the adapter's loop has armed its waker (see the note
    // in runScenario).
    await new Promise<void>((resolve) => {
      setImmediate(() => {
        void askViaHook(
          options,
          { questions: [{ question: 'A or B?', header: 'Pick', options: [{ label: 'A' }] }] },
          'toolu_abort',
        ).then(
          () => resolve(),
          () => resolve(),
        );
      });
    });

    yield resultMessage();
  };
}

const PULL_TIMEOUT_MS = 2_000;
const HUNG = Symbol('hung');

/**
 * Pump the stream by hand rather than with `for await`, so a stall is a failed
 * assertion instead of a hung suite: `for await` owns the iterator and gives us no
 * way to walk away from a pull that never settles.
 *
 * `onEvent` runs for each event — that is where the test injects `abort()`.
 */
async function pumpUntilDone(
  stream: AsyncIterable<UnifiedEvent>,
  onEvent: (e: UnifiedEvent) => void,
): Promise<{ events: UnifiedEvent[]; terminated: boolean }> {
  const iterator = stream[Symbol.asyncIterator]();
  const events: UnifiedEvent[] = [];

  for (;;) {
    const pull = iterator.next();
    const winner = await Promise.race([
      pull,
      new Promise<typeof HUNG>((r) => setTimeout(() => r(HUNG), PULL_TIMEOUT_MS)),
    ]);

    if (winner === HUNG) {
      // Deliberately NOT awaited: the generator is parked on an `await`, not a
      // `yield`, so `return()` cannot run its `finally` until that await settles —
      // awaiting it here would reproduce the very hang we are reporting.
      void iterator.return?.();
      return { events, terminated: false };
    }
    if (winner.done) return { events, terminated: true };

    events.push(winner.value);
    onEvent(winner.value);
  }
}

describe('claude-code — abort while a user-input request is outstanding', () => {
  // Was `it.fails` while the loop awaited the consumer's handler bare: nothing in
  // that await watched `abortController.signal`, and `abort()` only aborts the
  // controller and closes the input channel — neither settles the host's promise.
  // A host whose handler resolves on a human reply (the normal shape) had no way
  // to reclaim the session; it stayed parked forever, holding its adapter and its
  // SDK subprocess. That is also the one hypothesis that explains a symptom
  // healing on app restart. The handler is now raced against the abort signal
  // (M13), so this is a plain assertion.
  it('abort() terminates a run parked on an unanswered question', async () => {
    script = askOnceScript();
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const adapter = new ClaudeCodeAdapter();

    const stream = adapter.execute(
      createTestParams({
        streamingInput: true,
        // Never resolves — a question put on screen that the user never answers.
        onUserInput: () => new Promise<never>(() => {}),
      }),
    );

    let sawRequest = false;
    const { events, terminated } = await pumpUntilDone(stream, (e) => {
      if (e.type === 'user_input_request') {
        sawRequest = true;
        adapter.abort();
      }
    });

    expect(sawRequest, 'the question should have surfaced before aborting').toBe(true);
    expect(
      terminated,
      'abort() must end a run parked on an unanswered user-input request — otherwise the ' +
        'host can never reclaim the session and both the adapter and its SDK subprocess leak',
    ).toBe(true);
    expect(
      events.some((e) => e.type === 'error' && e.error instanceof AdapterAbortError),
      'aborting should surface AdapterAbortError',
    ).toBe(true);
  });

  // `Query.interrupt()` lets the CLI unwind its own turn instead of dying mid-write
  // when the transport goes. It is only reachable because M11 put *every* run on an
  // input channel — the SDK refuses to interrupt a plain string prompt. It is an
  // addition to teardown, never the thing teardown depends on: the two tests below
  // pin both halves of that.
  it('abort() asks the engine to interrupt the turn before tearing the transport down', async () => {
    const interrupted = vi.fn(async () => {});
    interruptStub = interrupted;
    script = askOnceScript();
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const adapter = new ClaudeCodeAdapter();

    const stream = adapter.execute(
      createTestParams({ streamingInput: true, onUserInput: () => new Promise<never>(() => {}) }),
    );

    const { terminated } = await pumpUntilDone(stream, (e) => {
      if (e.type === 'user_input_request') adapter.abort();
    });

    expect(interrupted, 'abort() should signal the engine, not just kill the transport').toHaveBeenCalled();
    expect(terminated).toBe(true);
  });

  it('still terminates when interrupt() rejects, throws, or is missing entirely', async () => {
    // Each of these is a plausible SDK state at abort time: a control round-trip
    // over a stdin that is about to close, a query already past its final turn,
    // and a version that never had the method. If any of them could block or
    // throw through `abort()`, the run it was supposed to end would leak.
    const broken: Array<[string, (() => Promise<void>) | null]> = [
      ['rejects', async () => { throw new Error('Stream closed'); }],
      ['throws synchronously', (() => { throw new Error('no active turn'); }) as () => Promise<void>],
      ['is absent', null],
    ];

    for (const [label, stub] of broken) {
      interruptStub = stub;
      script = askOnceScript();
      const { ClaudeCodeAdapter } = await import('./claude-code.js');
      const adapter = new ClaudeCodeAdapter();

      const stream = adapter.execute(
        createTestParams({ streamingInput: true, onUserInput: () => new Promise<never>(() => {}) }),
      );

      const { events, terminated } = await pumpUntilDone(stream, (e) => {
        if (e.type === 'user_input_request') adapter.abort();
      });

      expect(terminated, `abort() must end the run even when interrupt() ${label}`).toBe(true);
      expect(
        events.some((e) => e.type === 'error' && e.error instanceof AdapterAbortError),
        `AdapterAbortError must still surface when interrupt() ${label}`,
      ).toBe(true);
    }
  });

  it('a throwing onUserInput surfaces an error and the run still completes', async () => {
    script = askOnceScript();
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const adapter = new ClaudeCodeAdapter();

    const events = await collectEvents(
      adapter.execute(
        createTestParams({
          streamingInput: true,
          onUserInput: async () => {
            throw new Error('handler exploded');
          },
        }),
      ),
      10_000,
    );

    // The adapter resolves the SDK-side promise with `cancel` so the engine is never
    // left waiting on a decision, reports the throw, and still reaches the result.
    expect(
      events.some((e) => e.type === 'error' && /handler exploded/.test(e.error.message)),
      'the handler throw should surface as an error event',
    ).toBe(true);
    expect(events.some((e) => e.type === 'result')).toBe(true);
  });
});

// --- Background kinds suppressed per M18 group (M17 L2) ---

/**
 * One task of each background kind — a backgrounded Bash (`local_bash` → 'shell'),
 * a `Monitor` ('monitor') and a `Workflow` run (`local_workflow` → 'workflow') —
 * each starting, reporting progress and still in flight at the turn's `result`,
 * then settling while the engine stays quiet, so the grace window ends the run.
 */
function everyBackgroundKindScript(): Script {
  const kinds: Array<[string, string, string]> = [
    ['bg-shell', 'local_bash', 'sleep 5'],
    ['bg-monitor', 'monitor', 'watch the log'],
    ['bg-workflow', 'local_workflow', 'release workflow'],
  ];
  return async function* ({ prompt }) {
    const input = (prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]() as AsyncIterator<unknown>;
    await input.next();

    for (const [id, type, description] of kinds) yield taskStarted(id, type, description);
    for (const [id, , description] of kinds) yield taskProgress(id, description);
    yield resultMessage({
      background_tasks: [
        { id: 'bg-shell', type: 'shell', status: 'running', description: 'sleep 5' },
        { id: 'bg-monitor', type: 'monitor', status: 'running', description: 'watch the log' },
        { id: 'bg-workflow', type: 'workflow', status: 'running', description: 'release workflow' },
      ],
    });

    const pull = input.next();
    for (const [id] of kinds) yield taskNotification(id);
    await pull;
  };
}

function backgroundTaskTypesOf(events: UnifiedEvent[], type: UnifiedEvent['type']): string[] {
  return events
    .filter((e) => e.type === type)
    .map((e) => (e as { taskType: string }).taskType)
    .sort();
}

function heldResultTaskTypes(events: UnifiedEvent[]): string[] | undefined {
  const result = events.find((e) => e.type === 'result');
  const tasks = result && 'backgroundTasks' in result ? result.backgroundTasks : undefined;
  return tasks?.map((t) => t.taskType).sort();
}

describe('claude-code — background kinds suppressed per deny group (M17 L2)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  async function run(extra: Parameters<typeof createTestParams>[0]): Promise<UnifiedEvent[]> {
    script = everyBackgroundKindScript();
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const adapter = new ClaudeCodeAdapter();
    return drainWithClock(adapter.execute(createTestParams({ streamingInput: true, ...extra })));
  }

  it('emits every kind when nothing is denied', async () => {
    const events = await run({});
    expect(backgroundTaskTypesOf(events, 'background_task_started')).toEqual(['monitor', 'shell', 'workflow']);
    expect(backgroundTaskTypesOf(events, 'background_task_completed')).toEqual(['monitor', 'shell', 'workflow']);
    expect(heldResultTaskTypes(events)).toEqual(['monitor', 'shell', 'workflow']);
  });

  it('orchestration denied with shell kept: shell and monitor still emitted, workflow suppressed', async () => {
    const events = await run({ disallowedToolGroups: ['orchestration'] });
    expect(backgroundTaskTypesOf(events, 'background_task_started')).toEqual(['monitor', 'shell']);
    expect(backgroundTaskTypesOf(events, 'background_task_progress')).toEqual(['monitor', 'shell']);
    expect(backgroundTaskTypesOf(events, 'background_task_completed')).toEqual(['monitor', 'shell']);
    expect(heldResultTaskTypes(events)).toEqual(['monitor', 'shell']);
    // A skip, never a degradation to report — and never misrouted to subagent_*.
    expect(events.filter((e) => e.type === 'warning')).toEqual([]);
    expect(events.some((e) => e.type.startsWith('subagent_'))).toBe(false);
    expect(events.some((e) => e.type === 'error')).toBe(false);
  });

  it('orchestration implied by a delegation deny suppresses workflow the same way', async () => {
    const events = await run({ disallowedToolGroups: ['delegation'] });
    expect(backgroundTaskTypesOf(events, 'background_task_started')).toEqual(['monitor', 'shell']);
    expect(heldResultTaskTypes(events)).toEqual(['monitor', 'shell']);
    expect(events.filter((e) => e.type === 'warning')).toEqual([]);
  });

  it('shell denied (orchestration implied) leaves no background kind at all, silently', async () => {
    const events = await run({ disallowedToolGroups: ['shell'] });
    expect(events.some((e) => e.type.startsWith('background_task_'))).toBe(false);
    expect(events.some((e) => e.type.startsWith('subagent_'))).toBe(false);
    expect(heldResultTaskTypes(events)).toBeUndefined();
    expect(events.filter((e) => e.type === 'warning')).toEqual([]);
    expect(events.some((e) => e.type === 'result')).toBe(true);
  });
});

// --- Background kinds suppressed by path-scope hiding (M17 L2, M15) ---

describe('claude-code — background kinds under path-scope hiding and restoration (M17 L2)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  let options: Record<string, unknown> | null = null;

  async function run(extra: Parameters<typeof createTestParams>[0]): Promise<UnifiedEvent[]> {
    const inner = everyBackgroundKindScript();
    options = null;
    script = (args) => {
      options = args.options;
      return inner(args);
    };
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const adapter = new ClaudeCodeAdapter();
    return drainWithClock(adapter.execute(createTestParams({ streamingInput: true, ...extra })));
  }

  const SOFT_SCOPE = { cwd: '/tmp/scope-cwd', allowedPaths: ['/tmp/scope-extra'] };

  /** No report about a suppressed kind: the skip is the requested outcome. */
  function kindWarnings(events: UnifiedEvent[]): UnifiedEvent[] {
    return events.filter(
      (e) => e.type === 'warning' && /background|monitor|workflow/i.test((e as { message: string }).message),
    );
  }

  it('soft path-scope hides shell and orchestration: no background kind at all, silently', async () => {
    const events = await run({ ...SOFT_SCOPE });
    expect(options?.permissionMode).toBe('dontAsk');
    expect(events.some((e) => e.type.startsWith('background_task_'))).toBe(false);
    expect(events.some((e) => e.type.startsWith('subagent_'))).toBe(false);
    expect(heldResultTaskTypes(events)).toBeUndefined();
    expect(kindWarnings(events)).toEqual([]);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.some((e) => e.type === 'result')).toBe(true);
  });

  it('restoring Bash brings back the shell kind only — not monitor', async () => {
    const events = await run({ ...SOFT_SCOPE, autoApproveTools: ['Bash'] });
    expect(backgroundTaskTypesOf(events, 'background_task_started')).toEqual(['shell']);
    expect(backgroundTaskTypesOf(events, 'background_task_completed')).toEqual(['shell']);
    expect(heldResultTaskTypes(events)).toEqual(['shell']);
    expect(kindWarnings(events)).toEqual([]);
  });

  it('restoring Bash and Monitor brings back shell and monitor; workflow stays hidden', async () => {
    const events = await run({ ...SOFT_SCOPE, autoApproveTools: ['Bash', 'Monitor'] });
    expect(backgroundTaskTypesOf(events, 'background_task_started')).toEqual(['monitor', 'shell']);
    expect(heldResultTaskTypes(events)).toEqual(['monitor', 'shell']);
  });

  it('restoring Workflow brings back the workflow kind', async () => {
    const events = await run({ ...SOFT_SCOPE, autoApproveTools: ['Workflow'] });
    expect(backgroundTaskTypesOf(events, 'background_task_started')).toEqual(['workflow']);
    expect(heldResultTaskTypes(events)).toEqual(['workflow']);
  });

  it('outside soft path-scope Monitor stays available despite the scheduling suppression', async () => {
    const events = await run({});
    expect(options?.permissionMode).toBe('bypassPermissions');
    // The harness scheduling tools are suppressed; Monitor is not among them.
    const disallowed = options?.disallowedTools as string[];
    expect(disallowed).toContain('ScheduleWakeup');
    expect(disallowed).not.toContain('Monitor');
    const tools = options?.tools as string[] | undefined;
    if (tools !== undefined) expect(tools).toContain('Monitor');
    expect(backgroundTaskTypesOf(events, 'background_task_started')).toContain('monitor');
    expect(heldResultTaskTypes(events)).toContain('monitor');
  });
});
