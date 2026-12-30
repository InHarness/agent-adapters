// A01 × M01 rawMessages invariants for compaction frames, and a mid-run `system`
// `init` (spec 0.18.1).
//
// - A `user` frame with `isSynthetic: true` (the engine's compaction summary) or
//   `isReplay: true` (the replay of a local command's output, e.g. `/compact`'s
//   stdout) never enters `result.rawMessages`, whatever its content form, and emits
//   no event. Ordinary tool_result frames still enter `rawMessages`.
// - A second `system` `init` within one run (the engine re-announcing its session in
//   a `/compact` turn) emits no second `adapter_ready` and leaves `sessionId` as is.
//
// Frames are replayed from src/adapters/__fixtures__/claude-code-compaction/*.jsonl
// through the mocked `query()`.
//
// See spec/adapters/A01-claude-code.md (Event mapping; Edge cases),
// spec/modules/M01-unified-core.md (`result` payload invariants) and
// spec/modules/M14-audit-redaction.md (exactly one `adapter_ready`).

import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { collectEvents } from '../utils.js';
import { createTestParams } from '../testing/helpers.js';
import { assertCompactionOrdering } from '../testing/index.js';
import { AdapterAbortError, AdapterIdleTimeoutError } from '../types.js';
import type { RuntimeExecuteParams, UnifiedEvent } from '../types.js';

type QueryArgs = { prompt: AsyncIterable<unknown> | string; options: Record<string, unknown> };

let frames: Record<string, unknown>[] = [];
let capturedOptions: Record<string, unknown> | null = null;

type HookFn = (input: unknown, toolUseId: string | undefined, opts: { signal: AbortSignal }) => Promise<unknown>;

/**
 * A script entry that, instead of yielding a frame, invokes the adapter's hooks
 * registered for `event` with `input` — the way the SDK calls a hook callback while
 * the stream is open.
 */
function hookCall(event: string, input: Record<string, unknown>): Record<string, unknown> {
  return { __hook: event, input };
}

/**
 * A script entry at which the mocked SDK goes quiet: it yields nothing more until the
 * adapter closes its input channel (as `abort()` does), the way a CLI mid-compaction
 * sends nothing between two `compacting` reports.
 */
const HANG: Record<string, unknown> = { __hang: true };

vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return {
    ...actual,
    query: (args: QueryArgs) => {
      capturedOptions = args.options;
      return (async function* () {
        const input =
          typeof args.prompt !== 'string'
            ? (args.prompt[Symbol.asyncIterator]() as AsyncIterator<unknown>)
            : undefined;
        // The first user turn is consumed, as the SDK would.
        if (input) await input.next();
        for (const frame of frames) {
          if (frame.__hang === true) {
            // Resolves only when the adapter closes the channel or aborts the run.
            const signal = (args.options.abortController as AbortController | undefined)?.signal;
            await Promise.race([
              input ? input.next() : new Promise<never>(() => {}),
              new Promise<void>((resolve) => {
                if (signal?.aborted) resolve();
                signal?.addEventListener('abort', () => resolve(), { once: true });
              }),
            ]);
            return;
          }
          if (typeof frame.__hook === 'string') {
            const entries =
              (args.options.hooks as Record<string, { hooks: HookFn[] }[]> | undefined)?.[frame.__hook] ?? [];
            for (const entry of entries) {
              for (const hook of entry.hooks) {
                await hook(frame.input, undefined, { signal: new AbortController().signal });
              }
            }
            continue;
          }
          yield frame as unknown as SDKMessage;
        }
      })();
    },
  };
});

beforeEach(() => {
  frames = [];
  capturedOptions = null;
});

/** One wrapped record from src/adapters/__fixtures__/claude-code-compaction/*.jsonl. */
type FixtureRecord = {
  t: number;
  kind: string;
  frame?: Record<string, unknown>;
  event?: string;
  input?: Record<string, unknown>;
};

/**
 * The script of a fixture file, in order: its SDK frames and its `hook` records (a
 * hook the SDK invokes at that point of the stream, see `hookCall`).
 */
function readFixtureScript(file: string): Record<string, unknown>[] {
  return readFileSync(new URL(`./__fixtures__/claude-code-compaction/${file}`, import.meta.url), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as FixtureRecord)
    .flatMap((r) => {
      if (r.kind === 'frame' && r.frame !== undefined) return [r.frame];
      if (r.kind === 'hook' && r.event !== undefined) return [hookCall(r.event, r.input ?? {})];
      return [];
    });
}

/** The SDK frames of a fixture file, in order; `start` and other metadata records are skipped. */
function readFixtureFrames(file: string): Record<string, unknown>[] {
  return readFileSync(new URL(`./__fixtures__/claude-code-compaction/${file}`, import.meta.url), 'utf8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line) as FixtureRecord)
    .filter((r) => r.kind === 'frame' && r.frame !== undefined)
    .map((r) => r.frame!);
}

const isCompactionFrame = (f: Record<string, unknown>) =>
  f.type === 'user' && (f.isSynthetic === true || f.isReplay === true);

async function run(input: Record<string, unknown>[]): Promise<UnifiedEvent[]> {
  frames = input;
  const { ClaudeCodeAdapter } = await import('./claude-code.js');
  return collectEvents(new ClaudeCodeAdapter().execute(createTestParams({})), 10_000);
}

function resultOf(events: UnifiedEvent[]): Extract<UnifiedEvent, { type: 'result' }> {
  const results = events.filter((e): e is Extract<UnifiedEvent, { type: 'result' }> => e.type === 'result');
  expect(results, 'exactly one result').toHaveLength(1);
  return results[0];
}

/** The events of a run with `adapter_ready`'s payload left out, for comparing two runs. */
function shape(events: UnifiedEvent[]): unknown[] {
  return events.map((e) => {
    if (e.type === 'adapter_ready') return { type: e.type };
    if (e.type === 'result') return { ...e, rawMessages: e.rawMessages.length };
    if (e.type === 'assistant_message') return { type: e.type, content: e.message.content };
    // The synthetic frame feeds the compaction summary, so only the summary may differ.
    if (e.type === 'compact') {
      const { summary: _summary, ...rest } = e;
      return rest;
    }
    return e;
  });
}

/** The `native` frames that ended up in `rawMessages`. */
function nativeFrames(events: UnifiedEvent[]): Record<string, unknown>[] {
  return resultOf(events).rawMessages.map((m) => m.native as Record<string, unknown>);
}

function rawText(events: UnifiedEvent[]): string {
  return JSON.stringify(resultOf(events).rawMessages.map((m) => m.content));
}

describe('claude-code — compaction user frames never enter rawMessages', () => {
  it('an auto-compaction synthetic summary frame (array of text blocks) is absent from result.rawMessages', async () => {
    const input = readFixtureFrames('auto-compaction.jsonl');
    const synthetic = input.find((f) => f.isSynthetic === true)!;
    expect(Array.isArray((synthetic.message as Record<string, unknown>).content)).toBe(true);

    const events = await run(input);

    expect(nativeFrames(events)).not.toContain(synthetic);
    expect(nativeFrames(events).some((f) => f.isSynthetic === true)).toBe(false);
    expect(rawText(events)).not.toContain('This session is being continued');
    expect(rawText(events)).not.toContain('.claude/projects');
  });

  it('a manual-compaction synthetic frame (string content) is absent from result.rawMessages', async () => {
    const input = readFixtureFrames('manual-compact.jsonl');
    const synthetic = input.find((f) => f.isSynthetic === true)!;
    expect(typeof (synthetic.message as Record<string, unknown>).content).toBe('string');

    const events = await run(input);

    expect(nativeFrames(events).some((f) => f.isSynthetic === true)).toBe(false);
    expect(rawText(events)).not.toContain('This session is being continued');
  });

  it('a synthetic frame in array form is absent even when the turn has no other user frame', async () => {
    const events = await run([
      { type: 'system', subtype: 'init', session_id: 'sess-1' },
      {
        type: 'user',
        isSynthetic: true,
        session_id: 'sess-1',
        message: { role: 'user', content: [{ type: 'text', text: 'Summary: the earlier work.' }] },
      },
      { type: 'result', subtype: 'success', result: 'ok', session_id: 'sess-1', usage: { input_tokens: 1, output_tokens: 1 } },
    ]);
    expect(resultOf(events).rawMessages).toEqual([]);
  });

  it('an isReplay /compact stdout frame is absent from result.rawMessages', async () => {
    const input = readFixtureFrames('manual-compact.jsonl');
    const replay = input.find((f) => f.isReplay === true)!;
    expect(Array.isArray((replay.message as Record<string, unknown>).content)).toBe(true);

    const events = await run(input);

    expect(nativeFrames(events).some((f) => f.isReplay === true)).toBe(false);
    expect(rawText(events)).not.toContain('local-command-stdout');
    expect(resultOf(events).rawMessages).toEqual([]);
  });

  it('an isReplay frame in string form is absent as well', async () => {
    const events = await run([
      { type: 'system', subtype: 'init', session_id: 'sess-1' },
      {
        type: 'user',
        isReplay: true,
        session_id: 'sess-1',
        message: { role: 'user', content: '<local-command-stdout>Compacted.</local-command-stdout>' },
      },
      { type: 'result', subtype: 'success', result: '', session_id: 'sess-1', usage: { input_tokens: 0, output_tokens: 0 } },
    ]);
    expect(resultOf(events).rawMessages).toEqual([]);
  });

  it.each(['auto-compaction.jsonl', 'manual-compact.jsonl'])(
    'none of the compaction user frames in %s emits an event',
    async (file) => {
      const input = readFixtureFrames(file);
      expect(input.some(isCompactionFrame)).toBe(true);

      const withFrames = await run(input);
      const withoutFrames = await run(input.filter((f) => !isCompactionFrame(f)));

      expect(shape(withFrames)).toEqual(shape(withoutFrames));
      expect(withFrames.some((e) => e.type === 'user_message')).toBe(false);
    },
  );

  it('a compaction frame carrying tool_result blocks emits no tool_result and stays out of rawMessages', async () => {
    const events = await run([
      { type: 'system', subtype: 'init', session_id: 'sess-1' },
      {
        type: 'user',
        isReplay: true,
        session_id: 'sess-1',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_replayed', content: 'old' }] },
      },
      { type: 'result', subtype: 'success', result: 'ok', session_id: 'sess-1', usage: { input_tokens: 1, output_tokens: 1 } },
    ]);
    expect(events.some((e) => e.type === 'tool_result')).toBe(false);
    expect(resultOf(events).rawMessages).toEqual([]);
  });

  it('ordinary tool_result user frames still enter rawMessages and emit tool_result', async () => {
    const input = readFixtureFrames('auto-compaction.jsonl');
    const toolResultFrame = input.find(
      (f) => f.type === 'user' && !isCompactionFrame(f),
    )!;

    const events = await run(input);

    expect(nativeFrames(events)).toContainEqual(toolResultFrame);
    const userMessages = resultOf(events).rawMessages.filter((m) => m.role === 'user');
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0].content).toEqual([
      expect.objectContaining({ type: 'toolResult', toolUseId: 'toolu_01ReadBigFile' }),
    ]);
    expect(events.filter((e) => e.type === 'tool_result')).toEqual([
      expect.objectContaining({ type: 'tool_result', toolUseId: 'toolu_01ReadBigFile' }),
    ]);
    // The assistant frames the adapter projects on purpose are untouched.
    expect(resultOf(events).rawMessages.filter((m) => m.role === 'assistant')).toHaveLength(2);
  });
});

describe('claude-code — a second system init within one run', () => {
  it('gives exactly one adapter_ready and leaves the result sessionId unchanged (fixture)', async () => {
    const input = readFixtureFrames('manual-compact.jsonl');
    expect(input.filter((f) => f.type === 'system' && f.subtype === 'init')).toHaveLength(2);

    const events = await run(input);

    expect(events.filter((e) => e.type === 'adapter_ready')).toHaveLength(1);
    expect(events.find((e) => e.type !== 'warning')?.type).toBe('adapter_ready');
    expect(resultOf(events).sessionId).toBe('0d6a9c41-3e2b-4f7a-8c55-91e0b7d2a6f3');
  });

  it('a late init naming another session id does not move sessionId', async () => {
    const events = await run([
      { type: 'system', subtype: 'init', session_id: 'sess-run' },
      {
        type: 'assistant',
        parent_tool_use_id: null,
        session_id: 'sess-run',
        message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
      },
      { type: 'system', subtype: 'init', session_id: 'sess-other' },
      // No session_id on the result, so only the late init could have changed it.
      { type: 'result', subtype: 'success', result: 'ok', usage: { input_tokens: 1, output_tokens: 1 } },
    ]);

    expect(events.filter((e) => e.type === 'adapter_ready')).toHaveLength(1);
    expect(resultOf(events).sessionId).toBe('sess-run');
  });

  it('a late init yields no event of its own', async () => {
    const base: Record<string, unknown>[] = [
      { type: 'system', subtype: 'init', session_id: 'sess-1' },
      {
        type: 'assistant',
        parent_tool_use_id: null,
        session_id: 'sess-1',
        message: { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
      },
      { type: 'result', subtype: 'success', result: 'ok', session_id: 'sess-1', usage: { input_tokens: 1, output_tokens: 1 } },
    ];
    const withLateInit = [...base.slice(0, 2), { type: 'system', subtype: 'init', session_id: 'sess-1' }, base[2]];

    expect(shape(await run(withLateInit))).toEqual(shape(await run(base)));
  });
});

describe('syntheticUserFrameText', () => {
  it('reads string content and array-of-text-block content, and nothing from a non-synthetic frame', async () => {
    const { syntheticUserFrameText } = await import('./claude-code.js');
    expect(
      syntheticUserFrameText({ isSynthetic: true, message: { role: 'user', content: 'manual summary' } }),
    ).toBe('manual summary');
    expect(
      syntheticUserFrameText({
        isSynthetic: true,
        message: { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] },
      }),
    ).toBe('a\nb');
    expect(syntheticUserFrameText({ isReplay: true, message: { role: 'user', content: 'stdout' } })).toBeUndefined();
    expect(syntheticUserFrameText({ message: { role: 'user', content: 'plain' } })).toBeUndefined();
  });
});

// ── Compaction mapping: compact_started / compact / compact_failed (A01 Event mapping) ──

type CompactEvent = Extract<UnifiedEvent, { type: 'compact' }>;

const SESSION = 'sess-c';
const init = { type: 'system', subtype: 'init', session_id: SESSION };
const compacting = { type: 'system', subtype: 'status', status: 'compacting', session_id: SESSION };
const boundary = (meta: Record<string, unknown>) => ({
  type: 'system',
  subtype: 'compact_boundary',
  session_id: SESSION,
  compact_metadata: meta,
});
const synthetic = (content: unknown) => ({
  type: 'user',
  isSynthetic: true,
  parent_tool_use_id: null,
  session_id: SESSION,
  message: { role: 'user', content },
});
const replay = {
  type: 'user',
  isReplay: true,
  parent_tool_use_id: null,
  session_id: SESSION,
  message: { role: 'user', content: [{ type: 'text', text: '<local-command-stdout>Compacted.</local-command-stdout>' }] },
};
const postCompact = (compactSummary: string) =>
  hookCall('PostCompact', { hook_event_name: 'PostCompact', trigger: 'manual', compact_summary: compactSummary });
const localResult = {
  type: 'result',
  subtype: 'success',
  result: '',
  local_command: 'compact',
  session_id: SESSION,
  usage: { input_tokens: 0, output_tokens: 0 },
};
const SYNTHETIC_TEXT =
  'This session is being continued from a previous conversation that ran out of context. The summary below covers the earlier portion of the conversation.\n\n' +
  'Summary:\nSynthetic summary of the work.\n\n' +
  'If you need specific details from before compaction (like exact code snippets, error messages, or content you generated), read the full transcript at: /home/u/.claude/projects/x/abc.jsonl';

function compacts(events: UnifiedEvent[]): CompactEvent[] {
  return events.filter((e): e is CompactEvent => e.type === 'compact');
}

function indexOfType(events: UnifiedEvent[], type: UnifiedEvent['type']): number {
  return events.findIndex((e) => e.type === type);
}

function expectNoTranscriptPath(summary: string | undefined): void {
  expect(summary).toBeDefined();
  expect(summary).not.toMatch(/\.claude[\\/]projects/);
  expect(summary).not.toMatch(/\.jsonl/);
  expect(summary).not.toMatch(/\/(home|Users)\//);
  expect(summary).not.toContain('transcript at');
}

describe('claude-code — manual /compact', () => {
  it('yields compact_started, then compact (manual, preTokens, summary, no path), then result', async () => {
    const events = await run(readFixtureScript('manual-compact.jsonl'));

    const started = indexOfType(events, 'compact_started');
    const compact = indexOfType(events, 'compact');
    const result = indexOfType(events, 'result');
    expect(started).toBeGreaterThanOrEqual(0);
    expect(started).toBeLessThan(compact);
    expect(compact).toBeLessThan(result);

    const [c] = compacts(events);
    expect(compacts(events)).toHaveLength(1);
    expect(c.trigger).toBe('manual');
    expect(c.preTokens).toBe(48211);
    expect(c.summary).toContain('the user asked for a haiku about the sea');
    expect(c.summary).not.toContain('This session is being continued');
    expect(c.summary).not.toContain('If you need specific details');
    expect(c.summary).not.toMatch(/^Summary:/);
    expectNoTranscriptPath(c.summary);
    // The frame carries neither, so neither is set.
    expect('postTokens' in c).toBe(false);
    expect('durationMs' in c).toBe(false);

    expect(events.filter((e) => e.type === 'compact_started')).toHaveLength(1);
    expect(events.some((e) => e.type === 'compact_failed' || e.type === 'error')).toBe(false);
  });
});

describe('claude-code — automatic compaction', () => {
  it('mid tool loop: the compact lands between the tool events, trigger auto, the turn continues', async () => {
    const events = await run(readFixtureScript('auto-mid-tool-loop.jsonl'));

    const firstResult = events.findIndex((e) => e.type === 'tool_result' && e.toolUseId === 'toolu_01BuildOnce');
    const nextToolUse = events.findIndex((e) => e.type === 'tool_use' && e.toolUseId === 'toolu_02ReadFile');
    const started = indexOfType(events, 'compact_started');
    const compact = indexOfType(events, 'compact');
    expect(firstResult).toBeGreaterThanOrEqual(0);
    expect(firstResult).toBeLessThan(started);
    expect(started).toBeLessThan(compact);
    expect(compact).toBeLessThan(nextToolUse);
    expect(nextToolUse).toBeLessThan(indexOfType(events, 'result'));

    const [c] = compacts(events);
    expect(compacts(events)).toHaveLength(1);
    expect(c.trigger).toBe('auto');
    expect(c.preTokens).toBe(171002);
  });

  it('sets postTokens and durationMs exactly when the boundary carries them', async () => {
    const events = await run(readFixtureScript('auto-mid-tool-loop.jsonl'));
    const [c] = compacts(events);
    expect(c.postTokens).toBe(9876);
    expect(c.durationMs).toBe(31544);

    const only = await run([
      init,
      boundary({ trigger: 'auto', pre_tokens: 100, post_tokens: 'many', duration_ms: null }),
      localResult,
    ]);
    const [d] = compacts(only);
    expect(d.preTokens).toBe(100);
    expect('postTokens' in d).toBe(false);
    expect('durationMs' in d).toBe(false);
  });

  it('preTokens is always a number, even when the frame carries none', async () => {
    const events = await run([init, { type: 'system', subtype: 'compact_boundary', session_id: SESSION }, localResult]);
    const [c] = compacts(events);
    expect(typeof c.preTokens).toBe('number');
    expect(c.trigger).toBe('manual');
  });

  it('two compactions in one turn yield two compact events, each with its own summary', async () => {
    const events = await run(readFixtureScript('two-compactions.jsonl'));
    const all = compacts(events);
    expect(all).toHaveLength(2);
    expect(all.map((c) => c.preTokens)).toEqual([160000, 158000]);
    expect(all.map((c) => c.trigger)).toEqual(['auto', 'auto']);
    expect(all[0].summary).toBe('First summary: one.txt was read.');
    expect(all[1].summary).toBe('Second summary: one.txt and two.txt were read.');
    expect('postTokens' in all[0]).toBe(false);
    expect(all[1].postTokens).toBe(12000);
    expect(events.filter((e) => e.type === 'compact_started')).toHaveLength(2);

    const firstCompact = events.indexOf(all[0]);
    const secondToolUse = events.findIndex((e) => e.type === 'tool_use' && e.toolUseId === 'toolu_02Second');
    const secondCompact = events.indexOf(all[1]);
    expect(firstCompact).toBeLessThan(secondToolUse);
    expect(secondToolUse).toBeLessThan(secondCompact);
    expect(secondCompact).toBeLessThan(indexOfType(events, 'result'));
  });
});

describe('claude-code — compaction summary sources', () => {
  it('prefers the PostCompact hook summary over the synthetic frame, with the scaffolding stripped', async () => {
    const events = await run(readFixtureScript('auto-mid-tool-loop.jsonl'));
    const [c] = compacts(events);
    expect(c.summary).toBe(
      '1. Primary Request and Intent: run the build and fix the failures.\n' +
        '2. Current Work: the build ran once and reported TS2322 in src/a.ts.',
    );
  });

  it('prefers the hook even when the synthetic frame arrives first', async () => {
    const events = await run([
      init,
      compacting,
      boundary({ trigger: 'manual', pre_tokens: 500 }),
      synthetic(SYNTHETIC_TEXT),
      postCompact('<summary>Hook summary.</summary>'),
      localResult,
    ]);
    expect(compacts(events).map((c) => c.summary)).toEqual(['Hook summary.']);
  });

  it('takes a hook summary that arrives before the boundary', async () => {
    const events = await run([
      init,
      compacting,
      postCompact('<summary>Early hook summary.</summary>'),
      boundary({ trigger: 'manual', pre_tokens: 500 }),
      synthetic(SYNTHETIC_TEXT),
      localResult,
    ]);
    expect(compacts(events).map((c) => c.summary)).toEqual(['Early hook summary.']);
  });

  it('a hook summary arriving after the boundary (other frames in between) still lands on the compact', async () => {
    const events = await run([
      init,
      compacting,
      boundary({ trigger: 'manual', pre_tokens: 500 }),
      replay,
      init,
      postCompact('<analysis>thinking</analysis>\n<summary>Late hook summary.</summary>'),
      localResult,
    ]);
    const [c] = compacts(events);
    expect(compacts(events)).toHaveLength(1);
    expect(c.summary).toBe('Late hook summary.');
    expect(indexOfType(events, 'compact_started')).toBeLessThan(indexOfType(events, 'compact'));
    expect(indexOfType(events, 'compact')).toBeLessThan(indexOfType(events, 'result'));
  });

  it('a synthetic summary arriving after the boundary (other frames in between) still lands on the compact', async () => {
    const events = await run([
      init,
      compacting,
      boundary({ trigger: 'manual', pre_tokens: 500 }),
      replay,
      init,
      synthetic(SYNTHETIC_TEXT),
      localResult,
    ]);
    const [c] = compacts(events);
    expect(compacts(events)).toHaveLength(1);
    expect(c.summary).toBe('Synthetic summary of the work.');
    expect(indexOfType(events, 'compact')).toBeLessThan(indexOfType(events, 'result'));
  });

  it('the synthetic frame in array form (automatic compaction) feeds the summary', async () => {
    const events = await run([
      init,
      compacting,
      boundary({ trigger: 'auto', pre_tokens: 500 }),
      synthetic([
        { type: 'text', text: SYNTHETIC_TEXT },
        { type: 'text', text: 'Please continue the conversation from where we left off without asking the user any further questions.' },
      ]),
      { type: 'result', subtype: 'success', result: 'ok', session_id: SESSION, usage: { input_tokens: 1, output_tokens: 1 } },
    ]);
    expect(compacts(events).map((c) => c.summary)).toEqual(['Synthetic summary of the work.']);
  });

  it('no summary at all: the compact is still emitted, without summary, before the result', async () => {
    const events = await run([init, compacting, boundary({ trigger: 'manual', pre_tokens: 700 }), replay, localResult]);
    const [c] = compacts(events);
    expect(compacts(events)).toHaveLength(1);
    expect('summary' in c).toBe(false);
    expect(c.preTokens).toBe(700);
    expect(indexOfType(events, 'compact')).toBeLessThan(indexOfType(events, 'result'));
  });

  it('a compact still held when the stream ends is emitted, never lost', async () => {
    const events = await run([init, boundary({ trigger: 'auto', pre_tokens: 1 })]);
    expect(compacts(events)).toHaveLength(1);
  });

  it('removes the local transcript path from a hook summary', async () => {
    const events = await run([
      init,
      boundary({ trigger: 'manual', pre_tokens: 500 }),
      postCompact(
        '<summary>Work summary. Full log: /home/u/.claude/projects/x/abc.jsonl and more.</summary>',
      ),
      localResult,
    ]);
    const [c] = compacts(events);
    expectNoTranscriptPath(c.summary);
    expect(c.summary).toContain('Work summary.');
    expect(c.summary).toContain('and more.');
  });

  it('removes the local transcript path from a synthetic summary', async () => {
    const events = await run([init, boundary({ trigger: 'manual', pre_tokens: 500 }), synthetic(SYNTHETIC_TEXT), localResult]);
    const [c] = compacts(events);
    expectNoTranscriptPath(c.summary);
    expect(c.summary).toBe('Synthetic summary of the work.');
  });
});

describe('claude-code — status frames', () => {
  it('status compact_result failed gives exactly one compact_failed with its error, and no error event', async () => {
    const failed = {
      type: 'system',
      subtype: 'status',
      status: null,
      compact_result: 'failed',
      compact_error: 'Conversation too long to compact',
      session_id: SESSION,
    };
    const events = await run([init, compacting, failed, failed, localResult]);
    const fails = events.filter((e) => e.type === 'compact_failed');
    expect(fails).toEqual([{ type: 'compact_failed', error: 'Conversation too long to compact' }]);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(compacts(events)).toHaveLength(0);
    expect(events.indexOf(fails[0])).toBeLessThan(indexOfType(events, 'result'));
  });

  it('a failure without compact_error gives compact_failed with no error field', async () => {
    const events = await run([
      init,
      { type: 'system', subtype: 'status', status: null, compact_result: 'failed', session_id: SESSION },
      localResult,
    ]);
    const fails = events.filter((e) => e.type === 'compact_failed');
    expect(fails).toHaveLength(1);
    expect('error' in fails[0]).toBe(false);
  });

  it('any other status yields nothing', async () => {
    const base = [init, { type: 'result', subtype: 'success', result: 'ok', session_id: SESSION, usage: { input_tokens: 1, output_tokens: 1 } }];
    const withStatus = [
      init,
      { type: 'system', subtype: 'status', status: null, session_id: SESSION },
      { type: 'system', subtype: 'status', status: 'something-else', compact_result: 'success', session_id: SESSION },
      base[1],
    ];
    expect(shape(await run(withStatus))).toEqual(shape(await run(base)));
  });
});

describe('claude-code — PostCompact hook registration', () => {
  type Entry = { matcher?: string; hooks: HookFn[] };

  it('appends PostCompact next to the existing hooks; Stop and PreToolUse stay intact; no PreCompact', async () => {
    await run([init, localResult]);
    const baseline = capturedOptions!.hooks as Record<string, Entry[]>;
    const baselinePreToolUse = baseline.PreToolUse.length;

    frames = [init, localResult];
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    await collectEvents(
      new ClaudeCodeAdapter().execute(
        createTestParams({ architectureConfig: { claude_disallowBackgroundBash: true } }),
      ),
      10_000,
    );
    const hooks = capturedOptions!.hooks as Record<string, Entry[]>;

    // The consumer-requested Bash lever and the unconditional gate are both still there.
    expect(hooks.PreToolUse).toHaveLength(baselinePreToolUse + 1);
    expect(hooks.PreToolUse.some((h) => h.matcher === 'Bash')).toBe(true);
    expect(hooks.PreToolUse.some((h) => h.matcher === undefined)).toBe(true);
    expect(hooks.Stop).toHaveLength(1);
    expect(hooks.PostCompact).toHaveLength(1);
    expect(Object.keys(hooks)).not.toContain('PreCompact');

    // The callback only observes.
    const out = await hooks.PostCompact[0].hooks[0](
      { hook_event_name: 'PostCompact', trigger: 'auto', compact_summary: 'x' },
      undefined,
      { signal: new AbortController().signal },
    );
    expect(out).toEqual({ continue: true });
  });
});

describe('claude-code — PostCompact summary and agent_id', () => {
  const subagentPostCompact = (compactSummary: string) =>
    hookCall('PostCompact', {
      hook_event_name: 'PostCompact',
      session_id: SESSION,
      agent_id: 'a1',
      agent_type: 'general-purpose',
      trigger: 'auto',
      compact_summary: compactSummary,
    });

  it('compactSummaryFromHookInput reads compact_summary, cleaned', async () => {
    const { compactSummaryFromHookInput } = await import('./claude-code.js');
    expect(
      compactSummaryFromHookInput({ hook_event_name: 'PostCompact', compact_summary: '<analysis>x</analysis>\n<summary>Main.</summary>' }),
    ).toBe('Main.');
    expect(compactSummaryFromHookInput({ hook_event_name: 'PostCompact' })).toBeUndefined();
  });

  it('test 8: a subagent PostCompact (agent_id) before the main boundary supplies no summary and takes no ordinal slot', async () => {
    const events = await run([
      init,
      compacting,
      subagentPostCompact('<summary>Subagent summary.</summary>'),
      boundary({ trigger: 'manual', pre_tokens: 500 }),
      postCompact('<summary>Main summary.</summary>'),
      localResult,
    ]);
    expectCompactionOrdering(events);
    expect(compacts(events).map((c) => c.summary)).toEqual(['Main summary.']);
  });

  it('test 8: a subagent PostCompact (agent_id) after the main boundary does not land on the held compact', async () => {
    const events = await run([
      init,
      compacting,
      boundary({ trigger: 'manual', pre_tokens: 500 }),
      subagentPostCompact('<summary>Subagent summary.</summary>'),
      postCompact('<summary>Main summary.</summary>'),
      localResult,
    ]);
    expectCompactionOrdering(events);
    expect(compacts(events).map((c) => c.summary)).toEqual(['Main summary.']);
  });

  it('test 8: with only a subagent PostCompact, the summary falls back to the synthetic frame, never the subagent\'s', async () => {
    const events = await run([
      init,
      compacting,
      subagentPostCompact('<summary>Subagent summary.</summary>'),
      boundary({ trigger: 'manual', pre_tokens: 500 }),
      subagentPostCompact('<summary>Another subagent summary.</summary>'),
      synthetic(SYNTHETIC_TEXT),
      localResult,
    ]);
    expectCompactionOrdering(events);
    const [c] = compacts(events);
    expect(compacts(events)).toHaveLength(1);
    expect(c.summary).toBe('Synthetic summary of the work.');
  });

  it('test 8: ordinal pairing over two compactions is unaffected by a subagent PostCompact in between', async () => {
    const events = await run([
      init,
      compacting,
      boundary({ trigger: 'auto', pre_tokens: 500 }),
      postCompact('<summary>First main summary.</summary>'),
      subagentPostCompact('<summary>Subagent summary.</summary>'),
      compacting,
      boundary({ trigger: 'auto', pre_tokens: 400 }),
      postCompact('<summary>Second main summary.</summary>'),
      localResult,
    ]);
    expectCompactionOrdering(events);
    expect(compacts(events).map((c) => c.summary)).toEqual(['First main summary.', 'Second main summary.']);
  });

  it('the subagent callback returns { continue: true }', async () => {
    await run([init, localResult]);
    const hooks = capturedOptions!.hooks as Record<string, { hooks: HookFn[] }[]>;
    const out = await hooks.PostCompact[0].hooks[0](
      { hook_event_name: 'PostCompact', agent_id: 'a1', compact_summary: 'x' },
      undefined,
      { signal: new AbortController().signal },
    );
    expect(out).toEqual({ continue: true });
  });
});

// ── The result of a local-command turn (A01 Event mapping, M01, M08) ──

/** The stream passes the conformance toolkit's compaction-ordering check (M12). */
function expectCompactionOrdering(events: UnifiedEvent[]): void {
  const check = assertCompactionOrdering(events);
  expect(check.assertions.filter((a) => !a.passed)).toEqual([]);
  expect(check.passed).toBe(true);
}

describe('claude-code — result of a /compact turn', () => {
  it('test 9: /compact on an empty session (measured failed order) gives compact_started, compact_failed { error } from compact_error, then result { localCommand }', async () => {
    const script = readFixtureScript('empty-session-compact.jsonl');
    // The measured failed order: the primary source (status compact_result failed) is present.
    expect(
      script.some((f) => f.type === 'system' && f.subtype === 'status' && f.compact_result === 'failed'),
    ).toBe(true);
    expect(script.some((f) => f.type === 'system' && f.subtype === 'compact_boundary')).toBe(false);

    const events = await run(script);
    expectCompactionOrdering(events);

    expect(
      events
        .map((e) => e.type)
        .filter((t) => t === 'compact_started' || t === 'compact' || t === 'compact_failed' || t === 'result'),
    ).toEqual(['compact_started', 'compact_failed', 'result']);
    const fails = events.filter((e) => e.type === 'compact_failed');
    expect(fails).toEqual([{ type: 'compact_failed', error: 'Not enough messages to compact.' }]);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    // The re-announced init yields no second adapter_ready.
    expect(events.filter((e) => e.type === 'adapter_ready')).toHaveLength(1);

    const r = resultOf(events);
    expect(r.localCommand).toBe('compact');
    expect(r.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(r.contextSize).toBe(0);
  });

  it('compaction disabled (no status frame, no boundary): the local-command fallback gives compact_failed, then result { localCommand } with zero usage and contextSize 0', async () => {
    const script = readFixtureScript('compaction-disabled-compact.jsonl');
    expect(script.some((f) => f.type === 'system' && f.subtype === 'status')).toBe(false);

    const events = await run(script);
    expectCompactionOrdering(events);

    const fails = events.filter((e) => e.type === 'compact_failed');
    expect(fails).toEqual([{ type: 'compact_failed' }]);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(events.some((e) => e.type === 'compact' || e.type === 'compact_started')).toBe(false);

    const r = resultOf(events);
    expect(events.indexOf(fails[0])).toBeLessThan(events.indexOf(r));
    expect(r.localCommand).toBe('compact');
    expect(r.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(r.contextSize).toBe(0);
    expect(r.rawMessages).toEqual([]);
  });

  it('a PreCompact-blocked compaction gives exactly one compact_failed { error } before the result', async () => {
    const events = await run(readFixtureScript('precompact-blocked.jsonl'));
    expectCompactionOrdering(events);

    const fails = events.filter((e) => e.type === 'compact_failed');
    expect(fails).toEqual([{ type: 'compact_failed', error: 'PreCompact hook blocked compaction' }]);
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(compacts(events)).toHaveLength(0);

    const r = resultOf(events);
    expect(indexOfType(events, 'compact_started')).toBeLessThan(events.indexOf(fails[0]));
    expect(events.indexOf(fails[0])).toBeLessThan(events.indexOf(r));
    expect(r.localCommand).toBe('compact');
    expect(r.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(r.contextSize).toBe(0);
  });

  it('a successful /compact gives compact_started, compact, result { localCommand } and no compact_failed', async () => {
    const events = await run(readFixtureScript('manual-compact.jsonl'));
    expectCompactionOrdering(events);

    const ordered = events
      .map((e) => e.type)
      .filter((t) => t === 'compact_started' || t === 'compact' || t === 'compact_failed' || t === 'result');
    expect(ordered).toEqual(['compact_started', 'compact', 'result']);
    expect(events.some((e) => e.type === 'error')).toBe(false);

    const r = resultOf(events);
    expect(r.localCommand).toBe('compact');
    expect(r.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(r.contextSize).toBe(0);
  });

  it('a held-back compact is flushed before the local-command result, with no compact_failed', async () => {
    const events = await run([init, compacting, boundary({ trigger: 'manual', pre_tokens: 900 }), replay, localResult]);
    expectCompactionOrdering(events);
    expect(events.map((e) => e.type).filter((t) => t.startsWith('compact') || t === 'result')).toEqual([
      'compact_started',
      'compact',
      'result',
    ]);
  });

  it('the fallback carries the error only when the result frame supplies one', async () => {
    const events = await run([init, { ...localResult, compact_error: 'Compaction is disabled' }]);
    expect(events.filter((e) => e.type === 'compact_failed')).toEqual([
      { type: 'compact_failed', error: 'Compaction is disabled' },
    ]);
  });

  it('the compaction record is per turn: a boundary in an earlier turn does not suppress the fallback', async () => {
    const normalResult = {
      type: 'result',
      subtype: 'success',
      result: 'ok',
      session_id: SESSION,
      usage: { input_tokens: 10, output_tokens: 5 },
    };
    const events = await run([init, boundary({ trigger: 'auto', pre_tokens: 1 }), normalResult, localResult]);
    expectCompactionOrdering(events);
    const types = events.map((e) => e.type).filter((t) => t.startsWith('compact') || t === 'result');
    expect(types).toEqual(['compact', 'result', 'compact_failed', 'result']);
  });

  it('an unknown local_command value is not mapped', async () => {
    const events = await run([init, { ...localResult, local_command: 'clear', usage: { input_tokens: 3, output_tokens: 2 } }]);
    const r = resultOf(events);
    expect('localCommand' in r).toBe(false);
    expect(events.some((e) => e.type === 'compact_failed')).toBe(false);
  });

  it('a normal result carries no localCommand and keeps its usage', async () => {
    const events = await run([
      init,
      ...mainCall('hi', { input_tokens: 10, output_tokens: 5 }),
      { type: 'result', subtype: 'success', result: 'hi', session_id: SESSION, usage: { input_tokens: 10, output_tokens: 5 } },
    ]);
    expectCompactionOrdering(events);
    const r = resultOf(events);
    expect('localCommand' in r).toBe(false);
    expect(r.usage).toEqual(expect.objectContaining({ inputTokens: 10, outputTokens: 5 }));
    expect(r.contextSize).toBe(15);
    expect(events.some((e) => e.type === 'compact_failed')).toBe(false);
  });
});

// ── usage vs contextSize (M08, A01 Per-capability consumption — Frames to calls) ──
//
// `result.usage` is the SDK's per-turn SUM over the turn's model calls; `contextSize`
// is the LAST main-session call's prompt (input + cache read + cache creation, from
// its `assistant` frame) plus its final output (the `output_tokens` of its last
// `message_delta`), reset at every result. A main-session call opens at a
// `message_start` stream event with `parent_tool_use_id` null. When the last call
// lacks either frame, or the turn has no main-session call after its last
// compaction, `contextSize` is undefined (key absent); 0 only on localCommand results.

type ResultEvent = Extract<UnifiedEvent, { type: 'result' }>;

function resultsOf(events: UnifiedEvent[]): ResultEvent[] {
  return events.filter((e): e is ResultEvent => e.type === 'result');
}

/** A `stream_event` `message_start`; `parent` set makes it a subagent's. */
const msgStart = (id: string, parent: string | null = null): Record<string, unknown> => ({
  type: 'stream_event',
  parent_tool_use_id: parent,
  session_id: SESSION,
  event: { type: 'message_start', message: { id, role: 'assistant' } },
});
/** A `stream_event` `message_delta` carrying the call's final `output_tokens`. */
const msgDelta = (outputTokens: unknown, parent: string | null = null): Record<string, unknown> => ({
  type: 'stream_event',
  parent_tool_use_id: parent,
  session_id: SESSION,
  event: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: outputTokens } },
});
/** A main-session `assistant` frame of the call `id`. */
const assistantFrame = (id: string, text: string, usage?: unknown): Record<string, unknown> => ({
  type: 'assistant',
  parent_tool_use_id: null,
  session_id: SESSION,
  message: { id, role: 'assistant', content: [{ type: 'text', text }], ...(usage !== undefined ? { usage } : {}) },
});
/**
 * One main-session call as the SDK streams it: `message_start` (id `msg_<text>`), its
 * `assistant` frame carrying the input side of `usage` and a deliberately small
 * `output_tokens` (1), then a `message_delta` whose `output_tokens` is the call's final
 * output — `finalOutput`, by default `usage.output_tokens`. No `usage` → the `assistant`
 * frame carries none; no final output → no `message_delta`.
 */
const mainCall = (
  text: string,
  usage?: Record<string, unknown>,
  finalOutput: unknown = usage?.output_tokens,
): Record<string, unknown>[] => {
  const id = `msg_${text}`;
  const out: Record<string, unknown>[] = [
    msgStart(id),
    assistantFrame(id, text, usage ? { ...usage, output_tokens: 1 } : undefined),
  ];
  if (finalOutput !== undefined) out.push(msgDelta(finalOutput));
  return out;
};
const subagentCall = (usage: Record<string, unknown>, id = 'msg_sub') => ({
  type: 'assistant',
  parent_tool_use_id: 'toolu_sub',
  session_id: SESSION,
  message: { id, role: 'assistant', content: [{ type: 'text', text: 'sub' }], usage },
});
const successResult = (usage: Record<string, unknown>) => ({
  type: 'result',
  subtype: 'success',
  result: 'ok',
  session_id: SESSION,
  usage,
});

describe('claude-code — usage is the turn sum, contextSize the last main-session call', () => {
  it('several main-session calls: usage equals their sum, contextSize the last call (cache included)', async () => {
    const r = resultOf(await run(readFixtureScript('usage-several-calls.jsonl')));
    expect(r.usage).toEqual({
      inputTokens: 3150 + 8300 + 1020,
      outputTokens: 430,
      cacheReadInputTokens: 8300,
      cacheCreationInputTokens: 1020,
    });
    // Input side from the last call's assistant frame, output side from its message_delta
    // (80), never the assistant frame's deliberately small output_tokens (2).
    expect(r.contextSize).toBe(50 + 4300 + 20 + 80);
    expect(r.contextSize).not.toBe(50 + 4300 + 20 + 2);
  });

  it('subagent frames with larger usage never set contextSize, even as the last frame of the turn', async () => {
    const events = await run([
      init,
      ...mainCall('a', { input_tokens: 400, cache_read_input_tokens: 600, output_tokens: 30 }),
      msgStart('msg_sub', 'toolu_sub'),
      subagentCall({ input_tokens: 80000, output_tokens: 9000 }),
      msgDelta(9000, 'toolu_sub'),
      successResult({ input_tokens: 400, cache_read_input_tokens: 600, output_tokens: 30 }),
    ]);
    expect(resultOf(events).contextSize).toBe(1030);

    const subagentOnly = await run([
      init,
      ...mainCall('a'),
      msgStart('msg_sub', 'toolu_sub'),
      subagentCall({ input_tokens: 80000, output_tokens: 9000 }),
      msgDelta(9000, 'toolu_sub'),
      successResult({ input_tokens: 10, output_tokens: 5 }),
    ]);
    // Missing-frame rule: the turn's last main-session call (`msg_a`) has neither an
    // assistant frame with a usage nor a message_delta, so there is no reading and
    // contextSize is undefined (key absent) — neither the subagent's call, nor the
    // turn sum, nor 0 (0 is reserved for localCommand results).
    const r = resultOf(subagentOnly);
    expect('contextSize' in r).toBe(false);
    expect(r.contextSize).toBeUndefined();
  });

  it('an auto-compaction mid turn: contextSize counts only the call made after compact_boundary', async () => {
    const r = resultOf(await run(readFixtureScript('auto-mid-tool-loop.jsonl')));
    // The turn sum still covers every call, the pre-compaction one included.
    expect(r.usage).toEqual({
      inputTokens: 152500 + 36100 + 300,
      outputTokens: 1000,
      cacheReadInputTokens: 36100,
      cacheCreationInputTokens: 300,
    });
    // The last call's message_delta (60), not its assistant frame's output_tokens (1).
    expect(r.contextSize).toBe(1300 + 8100 + 60);
  });

  it('two compactions in one turn: contextSize is the call opened after the second boundary', async () => {
    const r = resultOf(await run(readFixtureScript('two-compactions.jsonl')));
    expect(r.usage).toEqual({ inputTokens: 1800, outputTokens: 20 });
    expect(r.contextSize).toBe(650 + 8);
  });

  it('a turn whose only complete main-session call came before the compaction has contextSize undefined, never the turn sum', async () => {
    const events = await run([
      init,
      ...mainCall('before', { input_tokens: 150000, output_tokens: 900 }),
      boundary({ trigger: 'auto', pre_tokens: 150900 }),
      ...mainCall('after'),
      successResult({ input_tokens: 2000, output_tokens: 100 }),
    ]);
    const r = resultOf(events);
    expect(r.usage).toEqual({ inputTokens: 2000, outputTokens: 100 });
    // Missing-frame rule: the boundary discarded `before`; the last main-session call,
    // `after`, has neither an assistant usage nor a message_delta → undefined (key absent).
    expect('contextSize' in r).toBe(false);
    expect(r.contextSize).not.toBe(r.usage.inputTokens + r.usage.outputTokens);
  });

  it('a turn whose main-session calls carry no assistant usage has contextSize undefined, never the turn sum', async () => {
    const events = await run([
      init,
      ...mainCall('a', undefined, 9),
      ...mainCall('b', undefined, 9),
      successResult({ input_tokens: 900, output_tokens: 90 }),
    ]);
    const r = resultOf(events);
    expect(r.usage).toEqual({ inputTokens: 900, outputTokens: 90 });
    // Missing-frame rule: the last call has its message_delta but no assistant frame with
    // a usage, and the reading is never output-only → undefined (key absent).
    expect('contextSize' in r).toBe(false);
  });

  it('two consecutive turns: the second contextSize is not polluted by the first (reset at result)', async () => {
    const events = await run([
      init,
      ...mainCall('first', { input_tokens: 5000, cache_read_input_tokens: 1000, output_tokens: 300 }),
      successResult({ input_tokens: 5000, cache_read_input_tokens: 1000, output_tokens: 300 }),
      ...mainCall('second', { input_tokens: 70, output_tokens: 7 }),
      successResult({ input_tokens: 70, output_tokens: 7 }),
    ]);
    const results = resultsOf(events);
    expect(results).toHaveLength(2);
    expect(results[0].contextSize).toBe(6300);
    expect(results[1].contextSize).toBe(77);
    expect(results[1].usage).toEqual({ inputTokens: 70, outputTokens: 7 });
  });

  it('the call tracking is reset at a local-command result too', async () => {
    const events = await run([
      init,
      ...mainCall('x', { input_tokens: 5000, output_tokens: 300 }),
      localResult,
      ...mainCall('y', { input_tokens: 40, output_tokens: 2 }),
      successResult({ input_tokens: 40, output_tokens: 2 }),
    ]);
    const results = resultsOf(events);
    // The localCommand result keeps contextSize 0 and zero usage.
    expect(results.map((r) => r.contextSize)).toEqual([0, 42]);
    expect(results[0].usage).toEqual({ inputTokens: 0, outputTokens: 0 });
  });

  it('the call tracking is reset at an error result too', async () => {
    const events = await run([
      init,
      ...mainCall('x', { input_tokens: 5000, output_tokens: 300 }),
      { type: 'result', subtype: 'error_during_execution', result: 'boom', session_id: SESSION },
      ...mainCall('y', { input_tokens: 40, output_tokens: 2 }),
      successResult({ input_tokens: 40, output_tokens: 2 }),
    ]);
    expect(resultsOf(events).map((r) => r.contextSize)).toEqual([42]);
  });

  it('a malformed message.usage is ignored', async () => {
    const events = await run([
      init,
      msgStart('msg_ok'),
      assistantFrame('msg_ok', 'ok', { input_tokens: 100, output_tokens: 1 }),
      // A further content-block frame of the same call with an unreadable usage does
      // not erase the input side already read.
      assistantFrame('msg_ok', 'bad', 'n/a'),
      msgDelta(10),
      successResult({ input_tokens: 500, output_tokens: 50 }),
    ]);
    expect(resultOf(events).contextSize).toBe(110);
  });

  it('a non-number message_delta output_tokens leaves the output side unset', async () => {
    const events = await run([
      init,
      msgStart('msg_n'),
      assistantFrame('msg_n', 'n', { input_tokens: 100, output_tokens: 1 }),
      msgDelta('many'),
      successResult({ input_tokens: 100, output_tokens: 1 }),
    ]);
    expect('contextSize' in resultOf(events)).toBe(false);
  });
});

// §5 test 6: the merge of a call's two frames is order-independent.
describe('claude-code — contextSize merges a call\'s assistant frame and message_delta (A01 Frames to calls)', () => {
  const ID = 'msg_merge';
  const input = { input_tokens: 300, cache_read_input_tokens: 600, cache_creation_input_tokens: 100, output_tokens: 1 };
  const turnSum = { input_tokens: 300, cache_read_input_tokens: 600, cache_creation_input_tokens: 100, output_tokens: 50 };
  const expected = 300 + 600 + 100 + 50;

  it('assistant before message_delta and message_delta before assistant give the same contextSize', async () => {
    const assistantFirst = resultOf(
      await run([init, msgStart(ID), assistantFrame(ID, 'm', input), msgDelta(50), successResult(turnSum)]),
    );
    const deltaFirst = resultOf(
      await run([init, msgStart(ID), msgDelta(50), assistantFrame(ID, 'm', input), successResult(turnSum)]),
    );
    // Keyed by message.id: an assistant frame even before its message_start still merges.
    const assistantBeforeStart = resultOf(
      await run([init, assistantFrame(ID, 'm', input), msgStart(ID), msgDelta(50), successResult(turnSum)]),
    );
    expect(assistantFirst.contextSize).toBe(expected);
    expect(deltaFirst.contextSize).toBe(expected);
    expect(assistantBeforeStart.contextSize).toBe(expected);
  });

  it('several message_delta events in one call: the last one wins', async () => {
    const r = resultOf(
      await run([
        init,
        msgStart(ID),
        msgDelta(10),
        assistantFrame(ID, 'm', input),
        msgDelta(25),
        msgDelta(50),
        successResult(turnSum),
      ]),
    );
    expect(r.contextSize).toBe(expected);
  });

  it('a subagent message_start / message_delta between them changes nothing', async () => {
    const between = resultOf(
      await run([
        init,
        msgStart(ID),
        msgStart('msg_sub', 'toolu_sub'),
        subagentCall({ input_tokens: 90000, output_tokens: 7000 }),
        assistantFrame(ID, 'm', input),
        msgDelta(7000, 'toolu_sub'),
        msgDelta(50),
        successResult(turnSum),
      ]),
    );
    expect(between.contextSize).toBe(expected);

    // Subagent frames after the main call's message_delta, as the last frames of the turn.
    const after = resultOf(
      await run([
        init,
        msgStart(ID),
        assistantFrame(ID, 'm', input),
        msgDelta(50),
        msgStart('msg_sub', 'toolu_sub'),
        subagentCall({ input_tokens: 90000, output_tokens: 7000 }),
        msgDelta(7000, 'toolu_sub'),
        successResult(turnSum),
      ]),
    );
    expect(after.contextSize).toBe(expected);
  });
});

// §5 test 7: a last main-session call missing a frame has no reading.
describe('claude-code — contextSize is undefined when the last main-session call lacks a frame', () => {
  it('no message_delta: undefined, not the assistant frame\'s output_tokens; result.usage unchanged', async () => {
    const r = resultOf(
      await run([
        init,
        msgStart('msg_nodelta'),
        assistantFrame('msg_nodelta', 'x', { input_tokens: 1000, output_tokens: 40 }),
        successResult({ input_tokens: 1000, output_tokens: 40 }),
      ]),
    );
    expect('contextSize' in r).toBe(false);
    expect(r.contextSize).not.toBe(1040);
    expect(r.usage).toEqual({ inputTokens: 1000, outputTokens: 40 });
  });

  it('no assistant frame: undefined, never output-only; result.usage unchanged', async () => {
    const r = resultOf(
      await run([init, msgStart('msg_noassistant'), msgDelta(40), successResult({ input_tokens: 1000, output_tokens: 40 })]),
    );
    expect('contextSize' in r).toBe(false);
    expect(r.usage).toEqual({ inputTokens: 1000, outputTokens: 40 });
  });

  it('an earlier complete call does not stand in for a last call missing its message_delta', async () => {
    const r = resultOf(
      await run([
        init,
        ...mainCall('full', { input_tokens: 500, output_tokens: 30 }),
        msgStart('msg_last'),
        assistantFrame('msg_last', 'last', { input_tokens: 700, output_tokens: 20 }),
        successResult({ input_tokens: 1200, output_tokens: 50 }),
      ]),
    );
    expect('contextSize' in r).toBe(false);
    expect(r.usage).toEqual({ inputTokens: 1200, outputTokens: 50 });
  });
});

// §5 test 7a: no main-session call after the last compaction → undefined, not 0.
describe('claude-code — contextSize is undefined when no main-session call follows the last compaction', () => {
  it('complete main-session calls only before a mid-turn compact_boundary (subagent frames after it)', async () => {
    const r = resultOf(
      await run([
        init,
        ...mainCall('one', { input_tokens: 4000, output_tokens: 100 }),
        ...mainCall('two', { input_tokens: 5000, cache_read_input_tokens: 2000, output_tokens: 200 }),
        boundary({ trigger: 'auto', pre_tokens: 7200 }),
        msgStart('msg_sub', 'toolu_sub'),
        subagentCall({ input_tokens: 3000, output_tokens: 300 }),
        msgDelta(300, 'toolu_sub'),
        successResult({ input_tokens: 9000, cache_read_input_tokens: 2000, output_tokens: 300 }),
      ]),
    );
    // No-main-session-call rule: the boundary discarded both calls and none opened after it.
    expect('contextSize' in r).toBe(false);
    expect(r.contextSize).not.toBe(0);
    expect(r.usage).toEqual({ inputTokens: 11000, outputTokens: 300, cacheReadInputTokens: 2000 });
  });

  it('a turn with only subagent message_start / assistant / message_delta frames', async () => {
    const r = resultOf(
      await run([
        init,
        msgStart('msg_sub', 'toolu_sub'),
        subagentCall({ input_tokens: 3000, output_tokens: 300 }),
        msgDelta(300, 'toolu_sub'),
        successResult({ input_tokens: 3000, output_tokens: 300 }),
      ]),
    );
    // No-main-session-call rule.
    expect('contextSize' in r).toBe(false);
    expect(r.contextSize).not.toBe(0);
    expect(r.usage).toEqual({ inputTokens: 3000, outputTokens: 300 });
  });

  it('streaming run: after a turn with a reading, the run value is undefined — not 0, not the previous turn\'s', async () => {
    frames = [
      init,
      ...mainCall('first', { input_tokens: 800, cache_read_input_tokens: 1200, output_tokens: 70 }),
      successResult({ input_tokens: 800, cache_read_input_tokens: 1200, output_tokens: 70 }),
      // Second ordinary turn: only a subagent call.
      msgStart('msg_sub', 'toolu_sub'),
      subagentCall({ input_tokens: 3000, output_tokens: 300 }),
      msgDelta(300, 'toolu_sub'),
      successResult({ input_tokens: 3000, output_tokens: 300 }),
    ];
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const events = await collectEvents(
      new ClaudeCodeAdapter().execute(createTestParams({ streamingInput: true })),
      10_000,
    );
    const results = resultsOf(events);
    expect(results).toHaveLength(2);
    expect(results[0].contextSize).toBe(800 + 1200 + 70);
    expect(results[1].usage).toEqual({ inputTokens: 3000, outputTokens: 300 });

    // The run value: contextSize of the last result without localCommand.
    const readings = results.filter((r) => !r.localCommand);
    expect(readings.at(-1)).toBe(results[1]);
    const runContextSize = readings.at(-1)?.contextSize;
    expect(runContextSize).toBeUndefined();
    expect(runContextSize).not.toBe(0);
    expect(runContextSize).not.toBe(results[0].contextSize);
  });
});

describe('claude-code — the run contextSize skips results carrying localCommand (M08)', () => {
  it('a regular turn then a /compact turn in one streaming run: the run contextSize is the regular turn\'s', async () => {
    frames = [
      init,
      // Regular turn: two main-session calls, the last one is the window reading.
      ...mainCall('first', { input_tokens: 900, output_tokens: 40 }),
      ...mainCall('second', { input_tokens: 200, cache_read_input_tokens: 1800, output_tokens: 60 }),
      successResult({ input_tokens: 1100, cache_read_input_tokens: 1800, output_tokens: 100 }),
      // /compact turn: a local command, no model call.
      compacting,
      boundary({ trigger: 'manual', pre_tokens: 2060 }),
      replay,
      localResult,
    ];
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const events = await collectEvents(
      new ClaudeCodeAdapter().execute(createTestParams({ streamingInput: true })),
      10_000,
    );
    expectCompactionOrdering(events);

    const results = resultsOf(events);
    expect(results).toHaveLength(2);
    const [regular, compactTurn] = results;
    expect('localCommand' in regular).toBe(false);
    expect(regular.contextSize).toBe(200 + 1800 + 60);

    // The /compact result carries localCommand and a contextSize of 0, which is not a reading.
    expect(compactTurn.localCommand).toBe('compact');
    expect(compactTurn.contextSize).toBe(0);

    // The last result without localCommand still carries the regular turn's contextSize…
    const readings = results.filter((r) => !r.localCommand);
    expect(readings.at(-1)).toBe(regular);
    expect(readings.at(-1)!.contextSize).toBe(2060);
    // …so the run's contextSize is the regular turn's value, not the trailing 0 and never a sum.
    const runContextSize = readings.at(-1)?.contextSize;
    expect(runContextSize).toBe(2060);
    expect(runContextSize).not.toBe(results.at(-1)!.contextSize);
  });
});

describe('cleanCompactSummary', () => {
  it('strips the analysis block, summary markers, engine preamble/footer and transcript paths', async () => {
    const { cleanCompactSummary } = await import('./claude-code.js');
    expect(cleanCompactSummary('<analysis>a</analysis>\n\n<summary>\nThe summary.\n</summary>')).toBe('The summary.');
    expect(cleanCompactSummary('Analysis:\nstuff\n\nSummary:\nThe summary.')).toBe('The summary.');
    expect(cleanCompactSummary(SYNTHETIC_TEXT)).toBe('Synthetic summary of the work.');
    expect(cleanCompactSummary('See ~/.claude/projects/x/abc.jsonl for details.')).toBe('See for details.');
    expect(cleanCompactSummary('C:\\Users\\u\\.claude\\projects\\x\\abc.jsonl')).toBeUndefined();
    expect(cleanCompactSummary('<summary>   </summary>')).toBeUndefined();
  });

  it('removes only the transcript path, not other .jsonl paths the summary names', async () => {
    const { cleanCompactSummary } = await import('./claude-code.js');
    expect(cleanCompactSummary('Parsed /workspace/data/events.jsonl into a table.')).toBe(
      'Parsed /workspace/data/events.jsonl into a table.',
    );
    const relocated = cleanCompactSummary(
      'Parsed /workspace/data/events.jsonl. Log: /home/u/.config/claude/projects-x/5b1f0c2e-7a51-4d0e-9a8e-2f4c3a1d9e10.jsonl done.',
    );
    expect(relocated).toBe('Parsed /workspace/data/events.jsonl. Log: done.');
    expect(relocated).not.toMatch(/5b1f0c2e/);
  });
});

// ── At most one compact_started per compaction (M01 compaction events, A01 Event mapping) ──
//
// A compaction is open from its first `status` `compacting` until its `compact`, its
// `compact_failed`, the turn's `result`, a terminal `error` or the end of the stream.
// A `compacting` repeated while it is open yields nothing; one closed by the last three
// yields neither `compact` nor `compact_failed`. Every run below goes through the
// conformance toolkit's `assertCompactionOrdering` (M12).

type ErrorEvent = Extract<UnifiedEvent, { type: 'error' }>;

const isCompacting = (f: Record<string, unknown>): boolean =>
  f.type === 'system' && f.subtype === 'status' && f.status === 'compacting';

/** The compaction events and results of a run, in order. */
function compactionTypes(events: UnifiedEvent[]): string[] {
  return events.map((e) => e.type).filter((t) => t.startsWith('compact') || t === 'result');
}

async function runWith(input: Record<string, unknown>[], params: Partial<RuntimeExecuteParams>): Promise<UnifiedEvent[]> {
  frames = input;
  const { ClaudeCodeAdapter } = await import('./claude-code.js');
  return collectEvents(new ClaudeCodeAdapter().execute(createTestParams(params)), 10_000);
}

/** The last non-`warning` event, which must be the run's terminal `error`. */
function terminalError(events: UnifiedEvent[]): ErrorEvent {
  const last = events.filter((e) => e.type !== 'warning').at(-1)!;
  expect(last.type).toBe('error');
  return last as ErrorEvent;
}

describe('claude-code — one compact_started per compaction', () => {
  it('test 1: repeated status compacting yields exactly one compact_started, before the compact', async () => {
    const script = readFixtureScript('repeated-compacting.jsonl');
    expect(script.filter(isCompacting)).toHaveLength(3);

    const events = await run(script);
    expectCompactionOrdering(events);

    expect(compactionTypes(events)).toEqual(['compact_started', 'compact', 'result']);
    const [c] = compacts(events);
    expect(c.trigger).toBe('manual');
    expect(c.preTokens).toBe(152340);
    expect(c.postTokens).toBe(6120);
    expect(c.durationMs).toBe(73500);
    expect(events.some((e) => e.type === 'compact_failed' || e.type === 'error')).toBe(false);
    expect(resultOf(events).localCommand).toBe('compact');
  });

  it('test 2: two compactions in one turn still yield two compact_started, each before its own compact', async () => {
    const events = await run(readFixtureScript('two-compactions.jsonl'));
    expectCompactionOrdering(events);
    expect(compactionTypes(events)).toEqual(['compact_started', 'compact', 'compact_started', 'compact', 'result']);
  });

  it('test 2 (variant): a repeated compacting inside the second compaction yields nothing more', async () => {
    const script = readFixtureScript('two-compactions.jsonl');
    const statusIdx = script.flatMap((f, i) => (isCompacting(f) ? [i] : []));
    expect(statusIdx).toHaveLength(2);
    const second = statusIdx[1];
    const variant = [
      ...script.slice(0, second + 1),
      { ...script[second] },
      { ...script[second] },
      ...script.slice(second + 1),
    ];

    const events = await run(variant);
    expectCompactionOrdering(events);
    expect(compactionTypes(events)).toEqual(['compact_started', 'compact', 'compact_started', 'compact', 'result']);
    expect(compacts(events).map((c) => c.preTokens)).toEqual([160000, 158000]);
  });
});

describe('claude-code — a run that ends mid-compaction', () => {
  it('test 3: abort() after compacting, before any boundary or failure: compact_started, then the abort ending; no compact, no compact_failed', async () => {
    frames = [init, compacting, HANG];
    const { ClaudeCodeAdapter } = await import('./claude-code.js');
    const adapter = new ClaudeCodeAdapter();
    const events: UnifiedEvent[] = [];
    for await (const e of adapter.execute(createTestParams({}))) {
      events.push(e);
      if (e.type === 'compact_started') adapter.abort();
    }
    expectCompactionOrdering(events);

    expect(compactionTypes(events)).toEqual(['compact_started']);
    const error = terminalError(events);
    expect(error.error).toBeInstanceOf(AdapterAbortError);
    expect(error.phase).toBe('runtime');
    expect(indexOfType(events, 'compact_started')).toBeLessThan(events.indexOf(error));
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
  });

  it('test 3 (idle clock): an idle expiry mid-compaction yields no compact and no compact_failed', async () => {
    const events = await runWith([init, compacting, HANG], { idleTimeoutMs: 100 });
    expectCompactionOrdering(events);

    expect(compactionTypes(events)).toEqual(['compact_started']);
    const error = terminalError(events);
    expect(error.error).toBeInstanceOf(AdapterIdleTimeoutError);
    expect(indexOfType(events, 'compact_started')).toBeLessThan(events.indexOf(error));
  });
});

describe('claude-code — compaction in the continuation turn after a held result (M17)', () => {
  it('test 4: a compacting after the held result opens a new compaction, its repeat yields nothing, the continuation result closes it, a later compacting opens another', async () => {
    const script = readFixtureScript('continuation-turn.jsonl');
    const events = await run(script);
    expectCompactionOrdering(events);

    const results = resultsOf(events);
    expect(results).toHaveLength(2);
    expect(results[0].backgroundTasks).toEqual([expect.objectContaining({ taskId: 'bg-build' })]);
    expect(compactionTypes(events)).toEqual(['result', 'compact_started', 'result', 'compact_started']);
    expect(events.some((e) => e.type === 'compact' || e.type === 'compact_failed' || e.type === 'error')).toBe(false);
  });

  it('test 4 (variant): a compact may follow the held result, inside the continuation turn', async () => {
    const script = readFixtureScript('continuation-turn.jsonl');
    const statusIdx = script.flatMap((f, i) => (isCompacting(f) ? [i] : []));
    // After the repeated compacting of the continuation turn, before its result.
    const at = statusIdx[1] + 1;
    const sessionId = script[at].session_id;
    const variant = [
      ...script.slice(0, at),
      { type: 'system', subtype: 'compact_boundary', session_id: sessionId, compact_metadata: { trigger: 'auto', pre_tokens: 170000 } },
      ...script.slice(at),
    ];

    const events = await run(variant);
    expectCompactionOrdering(events);

    const results = resultsOf(events);
    expect(results).toHaveLength(2);
    expect(results[0].backgroundTasks?.length).toBeGreaterThan(0);
    expect(compactionTypes(events)).toEqual(['result', 'compact_started', 'compact', 'result', 'compact_started']);
    const [c] = compacts(events);
    expect(events.indexOf(c)).toBeGreaterThan(events.indexOf(results[0]));
    expect(events.indexOf(c)).toBeLessThan(events.indexOf(results[1]));
  });
});

describe('claude-code — measured manual /compact order', () => {
  function expectMeasuredOutput(events: UnifiedEvent[]): void {
    expectCompactionOrdering(events);
    expect(compactionTypes(events)).toEqual(['compact_started', 'compact', 'result']);
    // The second init yields no second adapter_ready.
    expect(events.filter((e) => e.type === 'adapter_ready')).toHaveLength(1);
    expect(events.some((e) => e.type === 'compact_failed' || e.type === 'error')).toBe(false);

    const [c] = compacts(events);
    expect(c.trigger).toBe('manual');
    expect(c.preTokens).toBe(41230);
    expect(c.postTokens).toBe(3870);
    expect(c.durationMs).toBe(23400);
    expect(c.summary).toBe('Measured summary: the user asked for a haiku about the sea and accepted it.');

    const r = resultOf(events);
    expect(r.localCommand).toBe('compact');
    expect(r.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(r.contextSize).toBe(0);
    expect(r.rawMessages).toEqual([]);
  }

  it('test 5: status null + success between compacting and the boundary neither closes nor emits', async () => {
    const events = await run(readFixtureScript('manual-compact-measured-order.jsonl'));
    expectMeasuredOutput(events);
  });

  it('test 5 (variant): a repeated compacting after status null + success still yields nothing', async () => {
    const script = readFixtureScript('manual-compact-measured-order.jsonl');
    const nullIdx = script.findIndex(
      (f) => f.type === 'system' && f.subtype === 'status' && f.status === null && f.compact_result === 'success',
    );
    expect(nullIdx).toBeGreaterThan(0);
    const repeat = { ...script.find(isCompacting)! };
    const variant = [...script.slice(0, nullIdx + 1), repeat, ...script.slice(nullIdx + 1)];

    expectMeasuredOutput(await run(variant));
  });
});
