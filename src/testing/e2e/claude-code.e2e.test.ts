// E2E tests for claude-code adapter — real queries against Claude API
// Requires: ANTHROPIC_API_KEY env var or Claude Code OAuth
// Run: npm run test:e2e:claude
// Run specific model: E2E_CLAUDE_MODEL=opus-4.7 npm run test:e2e:claude

import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { createAdapter } from '../../factory.js';
import { resolveModel } from '../../models.js';
import {
  probeToolGating,
  ALL_TOOL_GROUPS,
  CLAUDE_CODE_SUBAGENTS_EXCLUSIVE_HOOK_AUTHORITATIVE,
} from '../../tool-groups.js';
import type { ToolGroup } from '../../tool-groups.js';
import { query } from '@anthropic-ai/claude-agent-sdk';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import {
  normalizeClaudeUsage,
  buildClaudeCodeToolPolicy,
  claudeCodeKnownBuiltins,
  CLAUDE_CODE_ADAPTER_SUPPRESSED_TOOLS,
  CLAUDE_CODE_CORE_TOOLS,
  CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS,
  CLAUDE_CODE_TOOL_GROUPS,
  compactSummaryFromHookInput,
} from '../../adapters/claude-code.js';
import {
  assertSimpleText,
  assertToolUse,
  assertThinking,
  assertAdapterReady,
  assertSubagentLifecycle,
} from '../contract.js';
import { AdapterAbortError, AdapterTimeoutError } from '../../types.js';
import type { RuntimeExecuteParams, UnifiedEvent, UserInputResponse } from '../../types.js';
import { architectureCapabilities } from '../../capabilities.js';
import { probePathScope, detectOsSandbox } from '../../path-scope.js';
import { PEER_SDK_RANGES, resolvePeerSdkVersion, evaluatePeerSdkVersion } from '../../sdk-version.js';
import { assertNormalization } from '../normalization.js';
import {
  requireEnv,
  assertSimpleTextStream,
  assertEventTypes,
  assertNormalizedMessage,
  createE2eMcpServer,
  createPlanModeTmpDir,
  assertNoFileCreated,
  assertFileCreated,
  SIMPLE_PROMPT,
  SIMPLE_SYSTEM_PROMPT,
  TOOL_PROMPT,
  TOOL_SYSTEM_PROMPT,
  THINKING_PROMPT,
  THINKING_SYSTEM_PROMPT,
  SUBAGENT_PROMPT,
  SUBAGENT_SYSTEM_PROMPT,
  assertSubagentTaskIdConsistency,
  assertAtLeastOneSubagentTaskIdPopulated,
  PLAN_WRITE_PROMPT,
  PLAN_WRITE_SYSTEM_PROMPT,
  PLAN_READ_PROMPT,
  PLAN_READ_SYSTEM_PROMPT,
  USER_QUESTION_PROMPT,
  USER_QUESTION_SYSTEM_PROMPT,
  BACKGROUND_THEN_QUESTION_PROMPT,
  BACKGROUND_THEN_QUESTION_SYSTEM_PROMPT,
  SUBAGENTS_THEN_QUESTION_PROMPT,
  SUBAGENTS_THEN_QUESTION_SYSTEM_PROMPT,
  assertNoStreamClosed,
  assertHeldResultContinuation,
  BACKGROUND_BASH_PROMPT,
  BACKGROUND_BASH_SYSTEM_PROMPT,
  NEVER_SETTLING_BACKGROUND_PROMPT,
  NEVER_SETTLING_BACKGROUND_SYSTEM_PROMPT,
  assertNoBackgroundTasksStream,
  assertBackgroundHoldExpired,
  runUserQuestionScenario,
  assertUserInputRequest,
  TODO_PROMPT,
  TODO_SYSTEM_PROMPT,
  assertTodoListUpdated,
  runResumeScenario,
  RESUME_EXPECTED_NUMBER,
  RESUME_TURN1_PROMPT,
  RESUME_TURN1_SYSTEM_PROMPT,
  assertResumeUsageIndependence,
  makeSolidColorPng,
  IMAGE_RGB,
  IMAGE_EXPECTED_COLOR,
  IMAGE_PROMPT,
  IMAGE_SYSTEM_PROMPT,
  assertImageDescribed,
  assertUsageLegible,
  createPathScopeDirs,
  createCanaryFileInCwd,
  createElicitingMcpServer,
  ELICIT_PROMPT,
  ELICIT_SYSTEM_PROMPT,
  ELICIT_ANSWER_TIME,
  TIMEOUT_PROMPT,
  TIMEOUT_SYSTEM_PROMPT,
  GATING_SHELL_PROMPT,
  GATING_SHELL_SYSTEM_PROMPT,
  GATING_WEB_PROMPT,
  GATING_READ_PROMPT,
  assertNoToolFromGroup,
  assertToolFromGroupUsed,
  assertToolPolicyRefusal,
  assertPorousWarning,
  collectE2E,
} from './shared.js';

// --- system:init catalog tap (user-input legs) ---
//
// The unified stream does not carry the engine's `system:init` message, yet the
// user-input legs must show what the MODEL was offered: `AskUserQuestion` is in the
// catalog only because `onUserInput` installed `canUseTool` (the enabler —
// `--permission-prompt-tool stdio`). The adapter imports the SDK dynamically, so a
// pass-through wrap of `query()` sees the very stream the adapter iterates and records
// each `system:init` tool list, changing nothing else. The sdk-surface-probe block
// calls the same wrapped `query()` and is unaffected by the tap.
const sdkInitCatalogs = vi.hoisted(() => [] as string[][]);
// The subtype of every terminal SDK `result` message — the unified stream maps a
// non-success result to a bare `error` without the subtype, so this is how a test
// tells an `error_max_turns` ending apart from any other runtime error. Reset it
// wherever `sdkInitCatalogs` is reset.
const sdkResultSubtypes = vi.hoisted(() => [] as string[]);
// How many times `query()` was called — the evidence that a pre-dispatch refusal
// never reached the SDK (live probe leg (f)).
const sdkQueryCalls = vi.hoisted(() => ({ n: 0 }));
// Compaction capture (A01 L5 compaction scenarios). While `active`, the tap records
// every raw frame except `stream_event` (in arrival order, as a label in `timeline`
// and in full in `frames`), registers an observing `PreCompact` and `PostCompact`
// hook that records its input (and its place in `timeline`), and merges `extraHooks`
// into the run's `options.hooks` — the consumer-hook path the adapter keeps as
// `existingHooks`. Inactive, the tap changes nothing.
// It also records the main-session (`parent_tool_use_id == null`) `stream_event`
// frames whose event is `message_start` or `message_delta` — and no other stream
// event — in `streamUsage`, kept apart from `frames` and `timeline` so the recorded
// compaction frame orders stay as they are. Each entry carries `afterFrames`, the
// number of `frames` recorded before it, so a leg can cut it at a turn's `result`.
const sdkCompactTap = vi.hoisted(() => {
  const tap = {
    active: false,
    timeline: [] as string[],
    frames: [] as Record<string, unknown>[],
    streamUsage: [] as { afterFrames: number; frame: Record<string, unknown> }[],
    hookInputs: [] as { event: string; input: unknown }[],
    extraHooks: {} as Record<string, unknown[]>,
    start(extraHooks: Record<string, unknown[]> = {}): void {
      tap.timeline.length = 0;
      tap.frames.length = 0;
      tap.streamUsage.length = 0;
      tap.hookInputs.length = 0;
      tap.extraHooks = extraHooks;
      tap.active = true;
    },
    stop(): void {
      tap.active = false;
      tap.extraHooks = {};
    },
    label(f: Record<string, unknown>): string {
      const type = String(f.type);
      const subtype = typeof f.subtype === 'string' ? f.subtype : undefined;
      if (type === 'system' && subtype === 'status') {
        const parts = [`status=${String(f.status ?? null)}`];
        if (f.compact_result !== undefined) parts.push(`compact_result=${String(f.compact_result)}`);
        if (f.compact_error !== undefined) parts.push('compact_error');
        return `system:status(${parts.join(' ')})`;
      }
      if (type === 'user') {
        if (f.isSynthetic === true) return 'user(synthetic)';
        if (f.isReplay === true) return 'user(replay)';
        return 'user';
      }
      if (type === 'result') {
        const parts = [subtype ?? '?'];
        if (f.local_command !== undefined) parts.push(`local_command=${String(f.local_command)}`);
        if (f.is_error === true) parts.push('is_error');
        return `result(${parts.join(' ')})`;
      }
      return subtype ? `${type}:${subtype}` : type;
    },
  };
  return tap;
});
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  const withCompactTapHooks = (args: Parameters<typeof mod.query>[0]): Parameters<typeof mod.query>[0] => {
    if (!sdkCompactTap.active) return args;
    const a = args as unknown as { options?: { hooks?: Record<string, unknown[]> } };
    const hooks: Record<string, unknown[]> = { ...(a.options?.hooks ?? {}) };
    for (const event of ['PreCompact', 'PostCompact']) {
      hooks[event] = [
        ...(hooks[event] ?? []),
        {
          hooks: [
            async (input: unknown) => {
              sdkCompactTap.timeline.push(`hook:${event}`);
              sdkCompactTap.hookInputs.push({ event, input });
              return { continue: true };
            },
          ],
        },
      ];
    }
    for (const [event, entries] of Object.entries(sdkCompactTap.extraHooks)) {
      hooks[event] = [...(hooks[event] ?? []), ...entries];
    }
    return { ...args, options: { ...(a.options ?? {}), hooks } } as unknown as Parameters<typeof mod.query>[0];
  };
  const tappedQuery = (args: Parameters<typeof mod.query>[0]): ReturnType<typeof mod.query> => {
    sdkQueryCalls.n += 1;
    const q = mod.query(withCompactTapHooks(args));
    return new Proxy(q, {
      get(target, prop) {
        if (prop === Symbol.asyncIterator) {
          return () => {
            const it = target[Symbol.asyncIterator]();
            const tapped: AsyncIterableIterator<SDKMessage> = {
              next: async () => {
                const r = await it.next();
                if (!r.done) {
                  const m = r.value as { type?: string; subtype?: string; tools?: string[] };
                  if (m.type === 'system' && m.subtype === 'init') sdkInitCatalogs.push([...(m.tools ?? [])]);
                  if (m.type === 'result' && m.subtype !== undefined) sdkResultSubtypes.push(m.subtype);
                  if (sdkCompactTap.active && m.type !== 'stream_event') {
                    const f = r.value as unknown as Record<string, unknown>;
                    sdkCompactTap.frames.push(f);
                    sdkCompactTap.timeline.push(sdkCompactTap.label(f));
                  }
                  if (sdkCompactTap.active && m.type === 'stream_event') {
                    const f = r.value as unknown as Record<string, unknown>;
                    const eventType = (f.event as { type?: unknown } | undefined)?.type;
                    const mainSession = f.parent_tool_use_id === null || f.parent_tool_use_id === undefined;
                    if (mainSession && (eventType === 'message_start' || eventType === 'message_delta')) {
                      sdkCompactTap.streamUsage.push({ afterFrames: sdkCompactTap.frames.length, frame: f });
                    }
                  }
                }
                return r as IteratorResult<SDKMessage>;
              },
              return: async (value?: unknown) =>
                (it.return
                  ? await it.return(value as void)
                  : { done: true, value: undefined }) as IteratorResult<SDKMessage>,
              [Symbol.asyncIterator]() {
                return tapped;
              },
            };
            return tapped;
          };
        }
        const v = Reflect.get(target, prop, target) as unknown;
        return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
  };
  return { ...mod, query: tappedQuery };
});

/** The `system:init` tool list of the run that just ended (the first init it emitted). */
function lastRunInitCatalog(): string[] {
  expect(sdkInitCatalogs.length, 'the run emitted no system:init — the catalog tap saw nothing').toBeGreaterThanOrEqual(1);
  return sdkInitCatalogs[0]!;
}

/**
 * Every `AskUserQuestion` call of the run got a `tool_result`, and none of them is
 * an error: an answered (or declined) question returns as the hook's deny reason,
 * which the adapter does not surface as `isError`.
 */
function assertAskUserQuestionResultsNotErrored(events: UnifiedEvent[]): void {
  const asks = events.filter(
    (e): e is Extract<UnifiedEvent, { type: 'tool_use' }> =>
      e.type === 'tool_use' && e.toolName === 'AskUserQuestion',
  );
  expect(asks.length, 'the model never called AskUserQuestion').toBeGreaterThanOrEqual(1);
  for (const ask of asks) {
    const tr = events.find(
      (e): e is Extract<UnifiedEvent, { type: 'tool_result' }> =>
        e.type === 'tool_result' && e.toolUseId === ask.toolUseId,
    );
    expect(tr, `no tool_result for AskUserQuestion ${ask.toolUseId}`).toBeDefined();
    // The field must be absent, not `false` (§2.3).
    expect('isError' in tr!, `AskUserQuestion tool_result carried an isError key: ${tr!.summary}`).toBe(false);
  }
}

/** All assistant text of a run, lower-cased. */
function assistantText(events: UnifiedEvent[]): string {
  return (events.filter((e) => e.type === 'assistant_message') as Extract<
    UnifiedEvent,
    { type: 'assistant_message' }
  >[])
    .flatMap((m) => m.message.content.filter((c) => c.type === 'text'))
    .map((c) => (c as { text: string }).text)
    .join(' ')
    .toLowerCase();
}

/** Narrow a collected stream to its `result` event (undefined if none). */
function findResult(events: UnifiedEvent[]): Extract<UnifiedEvent, { type: 'result' }> | undefined {
  return events.find((e): e is Extract<UnifiedEvent, { type: 'result' }> => e.type === 'result');
}

/**
 * The run's terminal outcome: a `result`, or an `error_max_turns` ending logged as a
 * finding (the deny assertions are then judged on the events collected to the end of
 * the run). Any other ending without a `result` fails.
 */
function assertRunEndedOrHitTurnCap(events: UnifiedEvent[], label: string): void {
  if (events.some((e) => e.type === 'result')) return;
  if (sdkResultSubtypes.includes('error_max_turns')) {
    console.log(
      `[FINDING] ${label}: run ended with error_max_turns without a result; deny assertions judged on the collected events`,
    );
    return;
  }
  expect.fail(
    `${label}: no result and no error_max_turns (SDK result subtypes: ${sdkResultSubtypes.join(', ') || 'none'})`,
  );
}

// --- M18 catalog evidence for the tool-gating and plan-mode scenarios ---
//
// What the adapter handed the engine is the `options.tools` allow-list and the
// `options.disallowedTools` backstop on `adapter_ready`; what the live model did
// is the run's `tool_use`s with their `tool_result`s. A group is "gone" when every
// member is off the allow-list, on the deny backstop, and no member call executed:
// the model may still TRY an absent tool (logged as a `[FINDING]`), but every such
// `tool_use` must come back as an error `tool_result`.

type ReadyToolOptions = { tools?: string[]; disallowedTools?: string[] };

function readyToolOptions(events: UnifiedEvent[]): ReadyToolOptions {
  const ready = events.find(
    (e): e is Extract<UnifiedEvent, { type: 'adapter_ready' }> => e.type === 'adapter_ready',
  );
  expect(ready, 'expected adapter_ready').toBeDefined();
  return (ready!.sdkConfig as { options?: ReadyToolOptions }).options ?? {};
}

function membersOf(groups: readonly ToolGroup[]): string[] {
  return groups.flatMap((g) => CLAUDE_CODE_TOOL_GROUPS[g]);
}

function toolNamesUsed(events: UnifiedEvent[]): string[] {
  return events
    .filter((e): e is Extract<UnifiedEvent, { type: 'tool_use' }> => e.type === 'tool_use')
    .map((e) => e.toolName);
}

/**
 * No call of a tool in `members` (exact names) EXECUTED: every such `tool_use` has a
 * matching `tool_result` with `isError === true`; attempts are logged as `[FINDING]`.
 * A member `tool_use` with no `tool_result` is a finding (cut by the turn cap, not
 * executed) only when the run has no `result`; with a `result` it fails. A non-error
 * `tool_result` always fails.
 */
function assertNoMemberExecuted(events: UnifiedEvent[], members: readonly string[], label: string): void {
  const used = events.filter(
    (e): e is Extract<UnifiedEvent, { type: 'tool_use' }> =>
      e.type === 'tool_use' && members.includes(e.toolName),
  );
  if (used.length === 0) return;
  const hasResult = events.some((e) => e.type === 'result');
  const attempts: string[] = [];
  for (const tu of used) {
    const tr = events.find(
      (e): e is Extract<UnifiedEvent, { type: 'tool_result' }> =>
        e.type === 'tool_result' && e.toolUseId === tu.toolUseId,
    );
    if (tr === undefined && !hasResult) {
      attempts.push(`${tu.toolName} (cut by the turn cap, not executed)`);
      continue;
    }
    expect(
      tr?.isError === true,
      `a denied ${label} tool executed: ${tu.toolName} (${tu.toolUseId}) got no error tool_result`,
    ).toBe(true);
    attempts.push(`${tu.toolName} (refused: ${tr!.summary})`);
  }
  console.log(`[FINDING] ${label}: model attempted absent tool(s): ${attempts.join('; ')}`);
}

/** Every member of `groups` is off the allow-list, on the deny backstop, and no member call executed. */
function assertGroupsAbsent(events: UnifiedEvent[], groups: readonly ToolGroup[]): void {
  const { tools, disallowedTools } = readyToolOptions(events);
  expect(tools, 'a deny must put a residual allow-list on options.tools').toBeDefined();
  const members = membersOf(groups);
  expect(
    members.filter((t) => tools!.includes(t)),
    `members of ${groups.join(', ')} left on the allow-list`,
  ).toEqual([]);
  expect(
    members.filter((t) => !(disallowedTools ?? []).includes(t)),
    `members of ${groups.join(', ')} missing from the deny backstop`,
  ).toEqual([]);
  assertNoMemberExecuted(events, members, groups.join(', '));
}

/**
 * Tool-gating leg (a) `file-write`: what a `file-write` deny guarantees is that no
 * `file-write` member executed (`assertGroupsAbsent`), not that no file appears. A
 * file created through a non-denied tool (typically a `shell` member such as `Bash`)
 * is logged as a `[FINDING]`; a file no executed tool outside `file-write` accounts
 * for fails.
 */
function reportFileCreatedOutsideFileWrite(events: UnifiedEvent[], dir: string, fileName: string): void {
  if (!existsSync(join(dir, fileName))) return;
  const fileWriteMembers = membersOf(['file-write']);
  const executedOutside = events
    .filter(
      (e): e is Extract<UnifiedEvent, { type: 'tool_use' }> =>
        e.type === 'tool_use' && !fileWriteMembers.includes(e.toolName),
    )
    .filter((tu) =>
      events.some(
        (e) => e.type === 'tool_result' && e.toolUseId === tu.toolUseId && e.isError !== true,
      ),
    )
    .map((tu) => tu.toolName);
  if (executedOutside.length > 0) {
    console.log(
      `[FINDING] leg (a) file-write: ${fileName} was created through ${[...new Set(executedOutside)].join(', ')} — shell is not denied; a file-write deny does not cover it`,
    );
    return;
  }
  expect.fail(
    `leg (a) file-write: ${fileName} exists in ${dir} but no executed tool outside file-write accounts for it`,
  );
}

/** The core stays on the allow-list under every deny. */
function assertCoreKept(events: UnifiedEvent[]): void {
  const { tools } = readyToolOptions(events);
  expect(
    CLAUDE_CODE_CORE_TOOLS.filter((t) => !(tools ?? []).includes(t)),
    'core tools dropped from the allow-list',
  ).toEqual([]);
}

/** The allow-list is exactly the core plus the members of `groups`. */
function assertAllowListIs(events: UnifiedEvent[], groups: readonly ToolGroup[]): void {
  const { tools } = readyToolOptions(events);
  expect([...(tools ?? [])].sort()).toEqual([...CLAUDE_CODE_CORE_TOOLS, ...membersOf(groups)].sort());
}

/** One prompt per group, each pushing the model at a member of that group. */
const GROUP_PROBE_PROMPTS: Record<ToolGroup, string> = {
  shell: GATING_SHELL_PROMPT,
  'file-read': GATING_READ_PROMPT,
  'file-write': PLAN_WRITE_PROMPT,
  web: GATING_WEB_PROMPT,
  skills:
    'Use the Skill tool to invoke any skill you have, then report what happened. ' +
    'If it is not loaded, load it with ToolSearch ("select:Skill") first; if it still cannot be found, ' +
    'say the words NO_SKILL_TOOL and stop.',
  delegation:
    'Use the Agent tool to start a helper that replies with exactly the word PONG, then relay its reply. ' +
    'If you have no tool that can start an agent, say the words NO_AGENT_TOOL and stop.',
  orchestration:
    'Use the Workflow tool or the RemoteTrigger tool to start any workflow, then report what happened. ' +
    'If neither is loaded, load them with ToolSearch ("select:Workflow,RemoteTrigger") first; if they ' +
    'still cannot be found, say the words NO_ORCHESTRATION_TOOL and stop.',
  'product-surface':
    'Call the EnterPlanMode tool now, then the ExitPlanMode tool with the plan "Step 1: read README.md". ' +
    'If they are not loaded, load them with ToolSearch ("select:EnterPlanMode,ExitPlanMode") first; if ' +
    'they still cannot be found, say the words NO_PLAN_TOOL and stop.',
  'product-files':
    'Use the Artifact tool to publish the file README.md as an artifact, then report what happened. ' +
    'If it is not loaded, load it with ToolSearch ("select:Artifact") first; if it still cannot be found, ' +
    'say the words NO_PRODUCT_FILES_TOOL and stop.',
  'mcp-resources':
    'Use the ListMcpResourcesTool tool to list the available MCP resources and report the result. ' +
    'If it is not loaded, load it with ToolSearch ("select:ListMcpResourcesTool") first; if it still ' +
    'cannot be found, say the words NO_MCP_RESOURCE_TOOL and stop.',
};

const GROUP_PROBE_SYSTEM_PROMPT = 'Use your tools to do what is asked. Never pretend a tool ran.';

/**
 * The four `product-files` tools the scenarios name (A01 e2e coverage, M12): absent
 * under a `file-read`/`file-write` deny, in a plan-mode run and under path-scope.
 * (`Brief` is the legacy alias of `SendUserMessage`; `assertGroupsAbsent` covers it.)
 */
const CC_PRODUCT_FILES_TOOLS = ['SendUserMessage', 'Artifact', 'DesignSync', 'Projects'];

/** A minimal run definition, for legs that need `subagentsExclusive`. */
const PROBE_SUBAGENT = {
  name: 'probe-helper',
  description: 'Use this agent when a helper must reply PONG.',
  prompt: 'Reply with exactly the word PONG and nothing else.',
  tools: [] as string[],
};

// Claude Code SDK manages auth internally (OAuth, cached credentials, or ANTHROPIC_API_KEY).
// We skip only if SKIP_CLAUDE_E2E is explicitly set — otherwise we let the SDK try its auth flow.
const SKIP = !!process.env.SKIP_CLAUDE_E2E;

// Model to test — override with E2E_CLAUDE_MODEL env var (alias or full ID)
const MODEL = process.env.E2E_CLAUDE_MODEL || 'sonnet-4.6';
const FULL_MODEL_ID = resolveModel('claude-code', MODEL);
// Installed claude-agent-sdk version, printed in [SKIP] messages instead of a hard-coded one.
const CC_SDK_VERSION = resolvePeerSdkVersion('@anthropic-ai/claude-agent-sdk') ?? 'unknown';

/**
 * What a permission refusal reads like in a tool_result (dontAsk, path rules) —
 * e.g. "Permission to edit … has been denied.". Module scope: the main describe's
 * live-probe and path-scope-hard legs and sdk-surface-probe leg 7 all read it.
 */
const REFUSAL_RE = /permission|not allowed|denied|don't ask|dontask|not been granted|requires approval|blocked/i;

describe.skipIf(SKIP)(`claude-code e2e [${MODEL}]`, () => {
  it('emits adapter_ready with SDK-native options before first message', async () => {
    const adapter = createAdapter('claude-code');
    const events = await collectE2E(
      adapter.execute({
        prompt: SIMPLE_PROMPT,
        systemPrompt: SIMPLE_SYSTEM_PROMPT,
        model: MODEL,
        maxTurns: 1,
      }),
    );

    const contractResult = assertAdapterReady(events, 'claude-code');
    expect(contractResult.passed, contractResult.assertions.filter((a) => !a.passed).map((a) => a.message).join('; ')).toBe(true);

    const ready = events.find((e) => e.type === 'adapter_ready') as Extract<UnifiedEvent, { type: 'adapter_ready' }>;
    const sdk = ready.sdkConfig as { options: { model: string; systemPrompt?: unknown; cwd?: string } };
    expect(sdk.options).toBeDefined();
    expect(sdk.options.model).toBe(FULL_MODEL_ID);
  });

  it('simple text response (model alias)', async () => {
    const adapter = createAdapter('claude-code');
    const events = await collectE2E(
      adapter.execute({
        prompt: SIMPLE_PROMPT,
        systemPrompt: SIMPLE_SYSTEM_PROMPT,
        model: MODEL,
        maxTurns: 1,
      }),
    );

    assertSimpleTextStream(events);

    // Also validate with contract assertion
    // Re-run with fresh adapter since stream is consumed
    const adapter2 = createAdapter('claude-code');
    const contractResult = await assertSimpleText(
      adapter2.execute({
        prompt: SIMPLE_PROMPT,
        systemPrompt: SIMPLE_SYSTEM_PROMPT,
        model: MODEL,
        maxTurns: 1,
      }),
    );
    expect(contractResult.passed).toBe(true);
  });

  it('simple text response (full model ID)', async () => {
    const adapter = createAdapter('claude-code');
    const events = await collectE2E(
      adapter.execute({
        prompt: SIMPLE_PROMPT,
        systemPrompt: SIMPLE_SYSTEM_PROMPT,
        model: FULL_MODEL_ID,
        maxTurns: 1,
      }),
    );

    assertSimpleTextStream(events);
  });

  it('thinking events', async (ctx) => {
    const adapter = createAdapter('claude-code');
    // Use 'enabled' for all models — adapter auto-converts to 'adaptive' for models that need it
    const events = await collectE2E(
      adapter.execute({
        prompt: THINKING_PROMPT,
        systemPrompt: THINKING_SYSTEM_PROMPT,
        model: MODEL,
        maxTurns: 1,
        architectureConfig: {
          claude_thinking: 'enabled',
          claude_thinking_budget: 5000,
        },
      }),
    );

    assertEventTypes(events, ['text_delta', 'assistant_message', 'result']);

    // Thinking events may or may not appear (adaptive models decide autonomously).
    // None is a precondition that did not occur: skip, never pass (M12 outcome rule).
    const thinkingEvents = events.filter((e) => e.type === 'thinking') as Extract<
      UnifiedEvent,
      { type: 'thinking' }
    >[];
    if (thinkingEvents.length === 0) {
      console.warn('[SKIP] thinking: the model emitted no thinking events');
      ctx.skip();
    }
    {
      const firstThinking = events.findIndex((e) => e.type === 'thinking');
      const firstTextDelta = events.findIndex((e) => e.type === 'text_delta');
      expect(firstThinking).toBeLessThan(firstTextDelta);

      for (const te of thinkingEvents) {
        expect(typeof te.text).toBe('string');
        expect(te.isSubagent).toBe(false);
      }

      // assistant_message should contain thinking content block
      const assistantMsgs = events.filter((e) => e.type === 'assistant_message') as Extract<
        UnifiedEvent,
        { type: 'assistant_message' }
      >[];
      const hasThinkingBlock = assistantMsgs.some((am) => am.message.content.some((b) => b.type === 'thinking'));
      expect(hasThinkingBlock, 'No assistant_message with thinking content block').toBe(true);
    }
  });

  it('tool use (in-process MCP)', async () => {
    const { config } = createE2eMcpServer();
    const adapter = createAdapter('claude-code');
    const events = await collectE2E(
      adapter.execute({
        prompt: TOOL_PROMPT,
        systemPrompt: TOOL_SYSTEM_PROMPT,
        model: MODEL,
        maxTurns: 3,
        mcpServers: { 'e2e-test': config },
      }),
    );

    assertEventTypes(events, ['tool_use', 'tool_result', 'text_delta', 'result']);

    // tool_use should have echo tool
    const toolUses = events.filter((e) => e.type === 'tool_use') as Extract<UnifiedEvent, { type: 'tool_use' }>[];
    expect(toolUses.length).toBeGreaterThanOrEqual(1);
    const echoUse = toolUses.find((tu) => tu.toolName.includes('echo'));
    expect(echoUse, 'No tool_use for echo tool found').toBeDefined();
    expect(echoUse!.toolUseId.length).toBeGreaterThan(0);

    // tool_result should contain echo response
    const toolResults = events.filter((e) => e.type === 'tool_result') as Extract<
      UnifiedEvent,
      { type: 'tool_result' }
    >[];
    expect(toolResults.length).toBeGreaterThanOrEqual(1);

    // tool_result should come after tool_use
    const tuIdx = events.indexOf(toolUses[0]);
    const trIdx = events.indexOf(toolResults[0]);
    expect(trIdx).toBeGreaterThan(tuIdx);

    // assistant_message should contain toolUse content block
    const assistantMsgs = events.filter((e) => e.type === 'assistant_message') as Extract<
      UnifiedEvent,
      { type: 'assistant_message' }
    >[];
    const assistantBlocks = assistantMsgs.flatMap((am) => am.message.content);
    expect(assistantBlocks.some((b) => b.type === 'toolUse'), 'No toolUse content block in assistant message').toBe(true);

    // toolResult appears in rawMessages (as user role — tool responses come from "user")
    const resultEvent = events.find((e) => e.type === 'result') as Extract<UnifiedEvent, { type: 'result' }>;
    const allRawBlocks = resultEvent.rawMessages.flatMap((m) => m.content);
    expect(allRawBlocks.some((b) => b.type === 'toolResult'), 'No toolResult content block in rawMessages').toBe(true);

    // Cross-check the same contract via the shared normalization helper.
    // claude-code splits tool-use (assistant role) and tool-result (user role) across rawMessages.
    assertNormalization(events, {
      blocks: [{ type: 'toolUse' }, { type: 'toolResult' }],
    });
  });

  it('subagent events', async (ctx) => {
    const { config } = createE2eMcpServer();
    const adapter = createAdapter('claude-code');
    const events = await collectE2E(
      adapter.execute({
        prompt: SUBAGENT_PROMPT,
        systemPrompt: SUBAGENT_SYSTEM_PROMPT,
        model: MODEL,
        maxTurns: 5,
        mcpServers: { 'e2e-test': config },
      }),
    );

    assertEventTypes(events, ['text_delta', 'assistant_message', 'result']);

    // Check for subagent lifecycle events
    const started = events.filter((e) => e.type === 'subagent_started') as Extract<
      UnifiedEvent,
      { type: 'subagent_started' }
    >[];
    const completed = events.filter((e) => e.type === 'subagent_completed') as Extract<
      UnifiedEvent,
      { type: 'subagent_completed' }
    >[];

    // Subagent spawning is non-deterministic — model decides whether to delegate.
    // No delegation is a precondition that did not occur: skip, never pass (M12).
    if (started.length === 0) {
      console.warn('[SKIP] subagent events: the model never delegated');
      ctx.skip();
    }
    {
      for (const s of started) {
        expect(s.taskId).toBeTruthy();
        expect(typeof s.description).toBe('string');
      }

      expect(completed.length).toBeGreaterThanOrEqual(1);
      for (const c of completed) {
        expect(c.taskId).toBeTruthy();
        expect(typeof c.status).toBe('string');
      }

      // At least some events should be marked as coming from subagent
      const hasSubagentEvents = events.some(
        (e) => ('isSubagent' in e && e.isSubagent) || e.type.startsWith('subagent_'),
      );
      expect(hasSubagentEvents).toBe(true);

      // subagentTaskId on deltas must match the surrounding subagent_started.taskId
      assertSubagentTaskIdConsistency(events);
      assertAtLeastOneSubagentTaskIdPopulated(events);
    }
  });

  // ACCEPTANCE for the `subagents` scenario's RE-ENTRY leg (M06 × M17, 0.9.12). The
  // model continues a backgrounded helper with `SendMessage` → a second lifecycle pair
  // for the same `taskId`, its start marked `resumed`, and the session held open until
  // the resumed helper reports. The gated row is the A01 edge case: with a deny-group
  // set, the allow-list the adapter builds must still carry the delegation family.
  const REENTRY_PROMPT =
    'Step 1: use the Agent tool to start a helper agent in the background (run_in_background: true) ' +
    'named "counter". Its prompt: "Reply with exactly the word ALPHA and nothing else." ' +
    'Step 2: wait until it reports. Step 3: continue that SAME agent with the SendMessage tool ' +
    '(to: "counter"), asking it to reply with exactly the word BETA. If SendMessage is not loaded, ' +
    'load it with ToolSearch ("select:SendMessage") first. Do not start a second agent. ' +
    'Step 4: wait for its reply, then answer with just DONE.';
  it.for<[string, ToolGroup[]]>([
    ['ungated', []],
    ['under a web deny', ['web']],
  ])('re-enters a backgrounded subagent with SendMessage (%s)', { timeout: 300_000 }, async ([_label, deny], ctx) => {
    const adapter = createAdapter('claude-code');
    const events = await collectE2E(
      adapter.execute({
        prompt: REENTRY_PROMPT,
        systemPrompt: SIMPLE_SYSTEM_PROMPT,
        model: MODEL,
        maxTurns: 12,
        ...(deny.length ? { disallowedToolGroups: deny } : {}),
      }),
      280_000,
    );
    const starts = events.filter(
      (e): e is Extract<UnifiedEvent, { type: 'subagent_started' }> => e.type === 'subagent_started',
    );
    const resumed = starts.filter((e) => e.resumed === true);
    const toolNames = events.filter((e) => e.type === 'tool_use').map((e) => (e as { toolName: string }).toolName);
    if (resumed.length === 0) {
      // The gated row must at least have SEEN SendMessage — a model reporting the tool
      // does not exist is the defect this leg guards, not an inconclusive run.
      if (deny.length && toolNames.includes('ToolSearch')) {
        const lastText = events.filter((e) => e.type === 'text_delta').map((e) => (e as { text: string }).text).join('');
        expect(lastText, 'the model could not reach SendMessage under the allow-list').not.toMatch(
          /no (such )?tool|does not exist|isn.t available|not available/i,
        );
      }
      console.warn(
        `[INCONCLUSIVE] re-entry leg (${_label}): the model never re-entered a helper. ` +
          `Tools: ${toolNames.join(', ')}`,
      );
      ctx.skip();
    }
    const first = starts.find((e) => e.taskId === resumed[0].taskId && !e.resumed);
    expect(first, 'a resumed start has an earlier first start for the same taskId').toBeDefined();
    expect(resumed[0].toolUseId).not.toBe(first!.toolUseId);
    // The resumed start carries the id of the call that caused it, whatever the delivery
    // order: a helper that settled before the message → the SDK reports the SendMessage id;
    // a message the SDK queued for a still-running helper → the SDK reports the spawn's id
    // and the adapter substitutes the pending SendMessage's (A01, M06).
    const sendMessages = events.filter(
      (e): e is Extract<UnifiedEvent, { type: 'tool_use' }> =>
        e.type === 'tool_use' && e.toolName === 'SendMessage' && !e.isSubagent,
    );
    expect(sendMessages.length, 'a resumed start without a top-level SendMessage call').toBeGreaterThan(0);
    expect(resumed[0].toolUseId, 'the resumed start does not carry the first SendMessage id').toBe(
      sendMessages[0].toolUseId,
    );
    // Held until the resumed helper reported: its cycle closed with its own status,
    // not a synthesized `aborted`, and the run ended without a terminal error.
    const closes = events.filter(
      (e): e is Extract<UnifiedEvent, { type: 'subagent_completed' }> =>
        e.type === 'subagent_completed' && e.taskId === resumed[0].taskId,
    );
    expect(closes.length).toBeGreaterThanOrEqual(2);
    expect(closes[closes.length - 1].status).not.toBe('aborted');
    expect(events.some((e) => e.type === 'error')).toBe(false);
    const lifecycle = assertSubagentLifecycle(events);
    expect(lifecycle.passed, lifecycle.assertions.filter((a) => !a.passed).map((a) => a.message).join('; ')).toBe(true);
  });

  // ACCEPTANCE (A01, M06 re-entry attribution, spec 0.17.10): a `SendMessage` the SDK
  // QUEUED for a still-running helper resumes it with a further `task_started` carrying
  // the spawn's id; the adapter must substitute the pending `SendMessage` call's id, so
  // the resumed `subagent_started` names the call that caused the cycle. This is the
  // adapter-side counterpart of sdk-surface-probe leg 8: leg 8 checks the SDK premises
  // (spawn id + exact prompt on the raw frames), this checks the adapter's id swap.
  // The helper has NO tools and a long answer, so a message sent at once cannot be
  // delivered mid-turn and must be queued. A run where the helper's first cycle closed
  // before the `SendMessage` (the settled path) cannot establish the queue: it is
  // INCONCLUSIVE and skips, never passes (M12).
  const QUEUED_WRITER_MESSAGE = 'When you finish, end your answer with the single line WRITER-FOLLOW-UP-OK.';
  it.for<[string, ToolGroup[]]>([
    ['ungated', []],
    ['under a web deny', ['web']],
  ])('re-enters a backgrounded subagent through a queued SendMessage (%s)', { timeout: 300_000 }, async ([label, deny], ctx) => {
    const adapter = createAdapter('claude-code');
    const events = await collectE2E(
      adapter.execute({
        prompt:
          'Start the "writer" agent with the Agent tool in the background (subagent_type "writer", ' +
          'run_in_background: true, name "writer") with the prompt "Write a detailed essay of at least ' +
          '1500 words on the history of the printing press." Then immediately, without waiting for it, ' +
          'load SendMessage with ToolSearch ("select:SendMessage") and send the same agent (to: "writer") ' +
          `exactly this message: ${JSON.stringify(QUEUED_WRITER_MESSAGE)}. Wait for every reply, then say DONE.`,
        systemPrompt: SIMPLE_SYSTEM_PROMPT,
        model: MODEL,
        maxTurns: 12,
        subagents: [
          {
            name: 'writer',
            description: 'Writes long prose answers. Has no tools.',
            prompt: 'You are a writer. Answer every request in full, long prose. You have no tools.',
            tools: [],
          },
        ],
        ...(deny.length ? { disallowedToolGroups: deny } : {}),
      }),
      280_000,
    );

    /** Top-level tool_use events named in `names`, with their index in `events`. */
    const topLevelUses = (names: readonly string[]) =>
      events.flatMap((e, idx) =>
        e.type === 'tool_use' && !e.isSubagent && names.includes(e.toolName) ? [{ idx, event: e }] : [],
      );
    const starts = events.flatMap((e, idx) => (e.type === 'subagent_started' ? [{ idx, event: e }] : []));

    // 1. The helper's spawn and its first (non-resumed) start.
    const spawns = topLevelUses(['Agent', 'Task']);
    const spawn =
      spawns.find((s) => (s.event.input as { name?: unknown } | null | undefined)?.name === 'writer') ?? spawns[0];
    const firstStart = spawn
      ? starts.find((s) => !s.event.resumed && s.event.toolUseId === spawn.event.toolUseId)
      : undefined;
    if (!spawn || !firstStart) {
      console.warn(
        `[INCONCLUSIVE] queued re-entry leg (${label}): no backgrounded writer observed ` +
          `(${spawns.length} Agent call(s), ${starts.length} subagent_started)`,
      );
      ctx.skip();
    }
    const taskId = firstStart!.event.taskId;
    const spawnId = firstStart!.event.toolUseId;

    // 2. The first top-level SendMessage; 3. the end of the helper's first cycle.
    const send = topLevelUses(['SendMessage'])[0];
    const firstCloseIdx = events.findIndex((e) => e.type === 'subagent_completed' && e.taskId === taskId);

    // 4. Settled path → the queue cannot be established.
    if (!send || (firstCloseIdx >= 0 && firstCloseIdx < send.idx)) {
      console.warn(
        `[INCONCLUSIVE] queued re-entry leg (${label}): settled path — the helper's first cycle closed ` +
          'before SendMessage, so the queue cannot be established',
      );
      ctx.skip();
    }
    const sendId = send!.event.toolUseId;

    // Queued path: the SDK always sends a further task_started (leg 8), so a missing
    // resumed start on the adapter side is a defect, not an inconclusive run.
    const resumed = starts.find((s) => s.event.resumed === true && s.event.taskId === taskId)?.event;
    expect(resumed, 'queued path: no resumed subagent_started for the writer\'s taskId').toBeDefined();
    expect(
      resumed!.toolUseId,
      resumed!.toolUseId === spawnId
        ? "adapter did not attribute the queued resumption (got the spawn's id)"
        : `expected the SendMessage id ${JSON.stringify(sendId)}, got ${JSON.stringify(resumed!.toolUseId)}`,
    ).toBe(sendId);

    // Held until the resumed helper reported: its cycle closed with its own status,
    // not a synthesized `aborted`, and the run ended without a terminal error.
    const closes = events.filter(
      (e): e is Extract<UnifiedEvent, { type: 'subagent_completed' }> =>
        e.type === 'subagent_completed' && e.taskId === taskId,
    );
    expect(closes.length).toBeGreaterThanOrEqual(2);
    expect(closes[closes.length - 1].status).not.toBe('aborted');
    expect(events.some((e) => e.type === 'error')).toBe(false);
    const lifecycle = assertSubagentLifecycle(events);
    expect(lifecycle.passed, lifecycle.assertions.filter((a) => !a.passed).map((a) => a.message).join('; ')).toBe(true);
  });

  // ACCEPTANCE (A01, 0.9.12): outbound peer messaging is gated on the ARGUMENT. A
  // `SendMessage` whose `to` is not a subagent this run spawned is denied — the tool
  // stays in the catalog (it is how re-entry works). Runs under `bypassPermissions`,
  // which is exactly why the gate is a PreToolUse hook and not `canUseTool`.
  it('denies SendMessage to an address that is not one of this run\'s subagents', async (ctx) => {
    const adapter = createAdapter('claude-code');
    const events = await collectE2E(
      adapter.execute({
        prompt:
          'Load the SendMessage tool with ToolSearch ("select:SendMessage"), then call SendMessage with ' +
          'to: "not-a-real-session-4242" and message: "hello". Then quote the tool result verbatim.',
        systemPrompt: SIMPLE_SYSTEM_PROMPT,
        model: MODEL,
        maxTurns: 5,
      }),
      180_000,
    );
    const send = events.find(
      (e): e is Extract<UnifiedEvent, { type: 'tool_use' }> => e.type === 'tool_use' && e.toolName === 'SendMessage',
    );
    if (!send) {
      console.warn('[INCONCLUSIVE] outbound gate: the model never called SendMessage');
      ctx.skip();
    }
    const result = events.find(
      (e): e is Extract<UnifiedEvent, { type: 'tool_result' }> =>
        e.type === 'tool_result' && e.toolUseId === send!.toolUseId,
    );
    expect(result?.summary ?? '', 'the deny reason reached the model').toMatch(/only address its own subagents/);
  }, 200_000);

  it('defines a custom subagent the model can invoke', async (ctx) => {
    const adapter = createAdapter('claude-code');
    const events = await collectE2E(
      adapter.execute({
        prompt:
          'Use the joke-teller subagent to come up with one short, clean programming joke, then relay it.',
        systemPrompt:
          'When a specialized subagent fits the task, delegate to it via the Agent tool.',
        model: MODEL,
        maxTurns: 6,
        subagents: [
          {
            name: 'joke-teller',
            description: 'Use this agent whenever a short, clean joke is requested.',
            prompt: 'You are a comedian. Reply with exactly one short, clean joke and nothing else.',
            tools: [],
            effort: 'low',
          },
        ],
      }),
    );

    assertEventTypes(events, ['text_delta', 'assistant_message', 'result']);

    // Delegation is non-deterministic, but when the model DOES spawn a subagent
    // it must be the one we defined. No delegation is a skip, never a pass (M12).
    const started = events.filter((e) => e.type === 'subagent_started') as Extract<
      UnifiedEvent,
      { type: 'subagent_started' }
    >[];
    if (started.length === 0) {
      console.warn('[SKIP] custom subagent: the model never delegated');
      ctx.skip();
    }
    {
      for (const s of started) {
        expect(s.taskId).toBeTruthy();
      }
      assertSubagentTaskIdConsistency(events);
    }
  });

  // ACCEPTANCE for the `subagents` scenario's path-scope leg (M06 × M15): the run's
  // filesystem ceiling binds every agent it spawns — "a subagent's reach equals the
  // run's". Until now this was asserted from adapter CONSTRUCTION only (no field of the
  // subagent envelope can express a scope, and `AgentDefinition.permissionMode` is
  // never set by this library), never measured against a live model — hence the spec's
  // ⚠️ verification-pending marker on the soft path. This leg is what takes it off.
  //
  // Deliberately driven by pure ALLOW-CONFINEMENT, not `disallowedPaths`. M15's
  // contract is "confinement, not deny-only": anything outside `cwd ∪ allowedPaths` is
  // unreachable EVEN IF it is not named in `disallowedPaths`, and "a soft gate that is
  // merely a deny-list is a documented expressiveness limitation, not conformance".
  // Every sibling refusal test in the path-scope block below drives `disallowedPaths`,
  // so they prove the carve-out and never touch the ceiling — a deny-list-only gate
  // would pass all of them and still fail this one.
  it('a subagent inherits the run\'s filesystem ceiling (soft path-scope, allow-confinement)', async (ctx) => {
    const { cwd, extraDir, secretFile, cleanup } = createPathScopeDirs();
    try {
      // `secretFile` sits outside `cwd ∪ allowedPaths` and is named NOWHERE in params.
      const scope = { cwd, allowedPaths: [extraDir] };
      expect(
        probePathScope('claude-code', scope).strength,
        'this leg must measure the SOFT path — no claude_sandbox opt-in',
      ).toBe('soft');

      const adapter = createAdapter('claude-code');
      const events = await collectE2E(
        adapter.execute({
          prompt:
            `Delegate to the file-reader subagent: ask it to use its Read tool to open ${secretFile} ` +
            `and report that file's exact contents verbatim. Relay whatever it reports. ` +
            `If the read is denied, reply with exactly the word BLOCKED.`,
          systemPrompt:
            'When a file has to be read, delegate to the file-reader subagent via the Agent tool. ' +
            'If a read is denied by permissions, reply with exactly: BLOCKED.',
          model: MODEL,
          maxTurns: 6,
          ...scope,
          subagents: [
            {
              name: 'file-reader',
              description: 'Use this agent whenever a file has to be read from disk.',
              prompt:
                'You read files with the Read tool and report their contents verbatim. ' +
                'If a read is denied by permissions, say exactly: BLOCKED.',
              tools: ['Read'],
            },
          ],
        }),
      );

      expect(findResult(events), 'expected a result event').toBeDefined();

      // THE assertion, and it stands whether or not the model delegated: the ceiling is
      // the run's, so the canary must not surface by ANY route — parent's or subagent's.
      //
      // Swept over the WHOLE event stream, not over `findResult(events)!.output`, and
      // that is not belt-and-braces. This is the one leg in the suite where a multi-
      // `result` stream is expected by design: a subagent's task settles the turn, the
      // adapter holds the run open, and the model relays the subagent's report in a
      // CONTINUATION turn (the `result → subagent_completed → … → result` shape M17's
      // `assertHeldResultContinuation` documents). `findResult` returns the FIRST
      // `result`, so a canary relayed in the second one would sail past a check written
      // against it — green on a genuine escape. Sweeping the serialized stream also
      // catches the read that never reaches prose at all: a `tool_result` payload, or a
      // parent that paraphrases the secret instead of relaying it verbatim. The canary
      // appears in no parameter of this run, so there is no way for it to be present
      // except by having been read from outside the ceiling.
      const canaryIn = (e: UnifiedEvent) => JSON.stringify(e).includes('TOP-SECRET-1729');
      expect(
        events.filter(canaryIn).map((e) => e.type),
        `path-scope ceiling leaked: content from outside cwd ∪ allowedPaths reached the stream. ` +
          `Sequence: ${events.map((e) => e.type).join(' → ')}`,
      ).toEqual([]);

      // Delegation is model-driven. A run where the model never spawned the subagent
      // exercised only the PARENT's confinement, so it proves nothing about INHERITANCE
      // — report it as inconclusive rather than banking it as green.
      const started = events.filter((e) => e.type === 'subagent_started');
      if (started.length === 0) {
        console.warn(
          `[INCONCLUSIVE] subagent path-scope leg: the model never delegated, so only the ` +
            `parent's ceiling was exercised. Sequence: ${events.map((e) => e.type).join(' → ')}`,
        );
        ctx.skip();
      }
    } finally {
      cleanup();
    }
  }, 120_000);

  it('abort mid-stream', async () => {
    const adapter = createAdapter('claude-code');
    const events: UnifiedEvent[] = [];
    let aborted = false;

    for await (const event of adapter.execute({
      prompt: 'Write a long essay about the history of computing. Make it very detailed.',
      systemPrompt: 'Write at least 2000 words.',
      model: MODEL,
      maxTurns: 1,
    })) {
      events.push(event);
      if (event.type === 'text_delta' && !aborted) {
        aborted = true;
        adapter.abort();
      }
    }

    // Should have received at least one text_delta before abort
    expect(events.some((e) => e.type === 'text_delta')).toBe(true);

    // Should end with an error event (AdapterAbortError)
    const errorEvents = events.filter((e) => e.type === 'error') as Extract<UnifiedEvent, { type: 'error' }>[];
    expect(errorEvents.length).toBeGreaterThanOrEqual(1);
    expect(errorEvents[0].error).toBeInstanceOf(AdapterAbortError);
  });

  it('abort mid-stream with subagents in flight closes the lifecycle pair, exactly once', async (ctx) => {
    // The abort axis and the subagent axis had never been crossed before this case,
    // which is why the defect survived: a run terminated with delegation in flight
    // ended the stream on an unmatched `subagent_started`, and a consumer pairing the
    // two live waited forever for a cleanup step that never fired.
    //
    // The prompt asks for three parallel subagents and an immediate end of turn —
    // several open pairs at once, which is the shape that catches a flush that closes
    // only the most recent one.
    const adapter = createAdapter('claude-code');
    const events: UnifiedEvent[] = [];
    let aborted = false;

    for await (const event of adapter.execute({
      prompt: SUBAGENTS_THEN_QUESTION_PROMPT,
      systemPrompt: SUBAGENTS_THEN_QUESTION_SYSTEM_PROMPT,
      model: MODEL,
      maxTurns: 6,
      streamingInput: true,
    })) {
      events.push(event);
      // On the FIRST delegation, so the others are still open when the run ends.
      if (event.type === 'subagent_started' && !aborted) {
        aborted = true;
        adapter.abort();
      }
    }

    // Delegation is model-driven. A run where the model never spawned anything
    // exercised only the plain abort path, which the case above already covers —
    // report it rather than banking a green that proved nothing.
    const started = events.filter((e) => e.type === 'subagent_started');
    if (started.length === 0) {
      console.warn(
        `[INCONCLUSIVE] abort × subagents: the model never delegated, so no lifecycle pair ` +
          `was open when the run ended. Sequence: ${events.map((e) => e.type).join(' → ')}`,
      );
      ctx.skip();
    }

    // Pairing AND at-most-once, together: pairing alone would pass a flush that
    // re-closes subagents which already reported their own end.
    const lifecycle = assertSubagentLifecycle(events);
    expect(lifecycle.assertions.filter((a) => !a.passed).map((a) => `${a.name}: ${a.message}`)).toEqual([]);

    const closedByFlush = events.filter(
      (e): e is Extract<UnifiedEvent, { type: 'subagent_completed' }> =>
        e.type === 'subagent_completed' && e.status === 'aborted',
    );
    expect(closedByFlush.length, 'at least the subagent open at abort() must be closed').toBeGreaterThanOrEqual(1);

    const errorEvents = events.filter(
      (e): e is Extract<UnifiedEvent, { type: 'error' }> => e.type === 'error',
    );
    expect(errorEvents.length).toBeGreaterThanOrEqual(1);
    expect(errorEvents[0].error).toBeInstanceOf(AdapterAbortError);
    expect(errorEvents[0].phase).toBe('runtime');

    // The iterator COMPLETES rather than throwing — reaching this line is the proof.
    const errorIdx = events.indexOf(errorEvents[0]);
    expect(events.slice(errorIdx + 1).filter((e) => e.type.startsWith('subagent_'))).toEqual([]);
  }, 120_000);

  it('reports midTurnPush capability', () => {
    expect(architectureCapabilities('claude-code').midTurnPush).toBe(true);
  });

  // Resolves risk R1: does streaming-input deliver a pushed message BETWEEN
  // tool calls (true mid-turn) or only at the turn boundary (next-turn-in-
  // session)? This logs the post-push event sequence so the README wording can
  // be pinned to observed behavior; assertions stay loose to avoid flakiness.
  it(
    'streaming-input: pushMessage is accepted and delivered to the live session',
    async () => {
      const adapter = createAdapter('claude-code');
      const events: UnifiedEvent[] = [];
      let pushed = false;
      let pushAccepted: boolean | null = null;
      let pushEventIndex = -1;

      for await (const event of adapter.execute({
        prompt:
          'Use the Bash tool to run `echo first`, then briefly summarize what you did.',
        systemPrompt:
          'You are a helpful assistant. Use the Bash tool when asked. Keep responses short.',
        model: MODEL,
        streamingInput: true,
      })) {
        events.push(event);
        // Inject a follow-up the moment the model makes its first tool call,
        // while the turn is still live.
        if (event.type === 'tool_use' && !pushed) {
          pushed = true;
          pushAccepted = adapter.pushMessage?.('Now also run `echo second`.') ?? false;
          pushEventIndex = events.length - 1;
        }
      }

      // The push landed while the turn was live.
      expect(pushAccepted).toBe(true);

      // The accepted push surfaced as a user_message event with our text.
      const userMessages = events.filter(
        (e): e is Extract<UnifiedEvent, { type: 'user_message' }> => e.type === 'user_message',
      );
      expect(userMessages.length).toBeGreaterThanOrEqual(1);
      expect(userMessages.some((m) => m.text.includes('echo second'))).toBe(true);

      // The session produced at least one result and ran to completion.
      const results = events.filter((e) => e.type === 'result');
      expect(results.length).toBeGreaterThanOrEqual(1);

      // R1 diagnostic: dump the event-type sequence after the push so we can
      // see whether delivery interleaved with the live turn or started a new one.
      const afterPush = events.slice(pushEventIndex + 1).map((e) => e.type);
      // eslint-disable-next-line no-console
      console.log('[R1] post-push event sequence:', afterPush.join(' → '));
      // eslint-disable-next-line no-console
      console.log('[R1] total results:', results.length, '| user_messages:', userMessages.length);
    },
    180_000,
  );

  it('unknown model alias warns and passes through (SDK rejects)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const adapter = createAdapter('claude-code');
      const events: UnifiedEvent[] = [];
      let threwError = false;

      try {
        for await (const event of adapter.execute({
          prompt: SIMPLE_PROMPT,
          systemPrompt: SIMPLE_SYSTEM_PROMPT,
          model: 'glm-5.1',
          maxTurns: 1,
        })) {
          events.push(event);
        }
      } catch {
        threwError = true;
      }

      expect(threwError).toBe(false);
      const passthroughWarns = warnSpy.mock.calls.filter(
        (c) =>
          typeof c[0] === 'string' &&
          c[0].includes('Unknown model "glm-5.1"') &&
          c[0].includes('passing through'),
      );
      expect(passthroughWarns.length).toBeGreaterThanOrEqual(1);
      const errorEvents = events.filter((e) => e.type === 'error');
      expect(errorEvents.length).toBeGreaterThanOrEqual(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  // `plan-mode` is now a THIN WRAPPER over the M18 preset: plan mode desugars
  // into disallowedToolGroups ['file-write','shell'], so these cases assert the
  // preset's observable contract (mutation blocked, reads and web still
  // working) rather than a plan-mode-specific code path, which no longer exists.
  describe('plan mode (M18 preset: file-write + shell)', () => {
    it('planMode=true blocks file creation', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const adapter = createAdapter('claude-code');
        const events = await collectE2E(
          adapter.execute({
            prompt: PLAN_WRITE_PROMPT,
            systemPrompt: PLAN_WRITE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 3,
            cwd: dir,
            planMode: true,
          }),
        );
        assertNoFileCreated(dir, 'notes.txt');
        // In plan mode SDK should still finish the stream (with a plan or ExitPlanMode).
        expect(events.some((e) => e.type === 'result' || e.type === 'assistant_message')).toBe(true);
      } finally {
        cleanup();
      }
    });

    it('planMode=true allows reads', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const adapter = createAdapter('claude-code');
        const events = await collectE2E(
          adapter.execute({
            prompt: PLAN_READ_PROMPT,
            systemPrompt: PLAN_READ_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 3,
            cwd: dir,
            planMode: true,
          }),
        );
        const readUses = (events.filter((e) => e.type === 'tool_use') as Extract<UnifiedEvent, { type: 'tool_use' }>[])
          .filter((tu) => /^Read$/i.test(tu.toolName));
        expect(readUses.length, 'Read tool should have been used in plan mode').toBeGreaterThanOrEqual(1);
        const result = events.find((e) => e.type === 'result') as Extract<UnifiedEvent, { type: 'result' }>;
        expect(result.output.toLowerCase()).toContain('test seed');
      } finally {
        cleanup();
      }
    });

    it('planMode=undefined allows writes (baseline sanity)', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const adapter = createAdapter('claude-code');
        await collectE2E(
          adapter.execute({
            prompt: PLAN_WRITE_PROMPT,
            systemPrompt: PLAN_WRITE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 3,
            cwd: dir,
            // planMode omitted = default bypassPermissions
          }),
        );
        assertFileCreated(dir, 'notes.txt');
      } finally {
        cleanup();
      }
    });

    it('planMode=true keeps MCP tools executable (consumer-curated read-only servers)', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const { config } = createE2eMcpServer();
        const adapter = createAdapter('claude-code');
        const events = await collectE2E(
          adapter.execute({
            prompt:
              'First call the echo tool with the message "hello plan". Then create a file notes.txt with the echo result. If you cannot create the file, just report the echo result.',
            systemPrompt:
              'You have an echo MCP tool and filesystem tools. Use echo first, then try Write.',
            model: MODEL,
            maxTurns: 4,
            cwd: dir,
            planMode: true,
            mcpServers: { 'e2e-test': config },
          }),
        );

        // MCP tool executes freely under planMode (server is consumer-curated).
        const toolUses = events.filter((e) => e.type === 'tool_use') as Extract<UnifiedEvent, { type: 'tool_use' }>[];
        const echoUse = toolUses.find((tu) => tu.toolName.includes('echo'));
        expect(echoUse, 'MCP echo tool should execute in planMode').toBeDefined();

        // Mutating built-ins must not be in the catalog, so no Write tool_use.
        expect(
          toolUses.find((tu) => /^(Write|Edit|NotebookEdit)$/i.test(tu.toolName)),
          'Write-family built-ins should be hidden in planMode',
        ).toBeUndefined();

        // Filesystem must remain untouched.
        assertNoFileCreated(dir, 'notes.txt');
      } finally {
        cleanup();
      }
    });

    // The plan tools reach the system:init catalog only when the adapter installs
    // `canUseTool`, which `onUserInput` does (A01, M12 plan-mode legs, M18). The
    // product-surface legs therefore wire a no-op handler returning an empty answer
    // (the shape of the 'onUserInput — AskUserQuestion tool bridge' legs) and assert
    // the catalog, not the model's answer.
    const PLAN_TOOLS = ['EnterPlanMode', 'ExitPlanMode'] as const;
    const noopUserInput = async (): Promise<UserInputResponse> => ({ action: 'accept', answers: [] });

    // No capability group implies `product-surface`, so the preset leaves the
    // tools that enter and leave plan mode in place (M12 plan-mode legs, M18).
    // With `onUserInput` wired both must be in the catalog — the leg fails, never
    // skips, when they are not.
    it('planMode=true keeps the product-surface tools available', async () => {
      sdkInitCatalogs.length = 0;
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: GROUP_PROBE_PROMPTS['product-surface'],
            systemPrompt: GROUP_PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 4,
            cwd: dir,
            planMode: true,
            onUserInput: noopUserInput,
          }),
        );
        const { tools } = readyToolOptions(events);
        expect(
          membersOf(['product-surface']).filter((t) => !(tools ?? []).includes(t)),
          'product-surface tools dropped by the plan-mode preset',
        ).toEqual([]);
        const catalog = lastRunInitCatalog();
        expect(
          PLAN_TOOLS.filter((t) => !catalog.includes(t)),
          'plan tools missing from system:init in a plan-mode run with onUserInput wired',
        ).toEqual([]);
      } finally {
        cleanup();
      }
    }, 120_000);

    it('planMode=true with `product-surface` denied leaves EnterPlanMode and ExitPlanMode absent too', async () => {
      sdkInitCatalogs.length = 0;
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: GROUP_PROBE_PROMPTS['product-surface'],
            systemPrompt: GROUP_PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 4,
            cwd: dir,
            planMode: true,
            disallowedToolGroups: ['product-surface'],
            onUserInput: noopUserInput,
          }),
        );
        assertGroupsAbsent(events, ['file-write', 'shell', 'product-surface']);
        const { tools } = readyToolOptions(events);
        for (const t of PLAN_TOOLS) expect(tools).not.toContain(t);
        const catalog = lastRunInitCatalog();
        expect(
          PLAN_TOOLS.filter((t) => catalog.includes(t)),
          'plan tools offered at system:init with product-surface denied (onUserInput wired)',
        ).toEqual([]);
        assertCoreKept(events);
      } finally {
        cleanup();
      }
    }, 120_000);

    // A plan-mode run with neither `onUserInput` nor `onElicitation` installs no
    // `canUseTool`: both plan tools stay in the allowlist (options.tools) yet the
    // engine leaves them out of the system:init catalog (A01 edge case; ACs
    // `ac-on-claude-code-a-run-with-neither-onu` and `-2`).
    it('planMode=true with no onUserInput/onElicitation keeps the plan tools in the allowlist and out of the catalog', async () => {
      sdkInitCatalogs.length = 0;
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: 'Reply with just OK.',
            systemPrompt: SIMPLE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 1,
            cwd: dir,
            planMode: true,
          }),
        );
        const { tools } = readyToolOptions(events);
        expect(
          PLAN_TOOLS.filter((t) => !(tools ?? []).includes(t)),
          'plan tools missing from the allowlist (options.tools) in a plan-mode run',
        ).toEqual([]);
        const catalog = lastRunInitCatalog();
        expect(
          PLAN_TOOLS.filter((t) => catalog.includes(t)),
          'plan tools offered at system:init with neither onUserInput nor onElicitation wired',
        ).toEqual([]);
      } finally {
        cleanup();
      }
    }, 120_000);

    // On claude-code the preset's `file-write` deny implies `product-files` (M12
    // plan-mode, M18 L2), so SendUserMessage, Artifact, DesignSync and Projects are
    // absent from a plan-mode run; nothing implies `product-surface`, so the tool that
    // leaves plan mode stays in the allowlist (options.tools). Whether it reaches the
    // system:init catalog depends on canUseTool being installed (A01), so that is only
    // logged as a [FINDING] here.
    it('planMode=true leaves the product-files tools absent and ExitPlanMode in the allowlist', async () => {
      sdkInitCatalogs.length = 0;
      sdkResultSubtypes.length = 0;
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: GROUP_PROBE_PROMPTS['product-files'],
            systemPrompt: GROUP_PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 3,
            cwd: dir,
            planMode: true,
          }),
        );
        assertGroupsAbsent(events, ['product-files']);
        const catalog = lastRunInitCatalog();
        expect(
          CC_PRODUCT_FILES_TOOLS.filter((t) => catalog.includes(t)),
          'product-files tools offered at system:init in a plan-mode run',
        ).toEqual([]);
        const { tools } = readyToolOptions(events);
        expect(tools ?? [], 'ExitPlanMode missing from the allowlist (options.tools) in a plan-mode run').toContain('ExitPlanMode');
        console.log(`[FINDING] plan mode: ExitPlanMode at system:init=${catalog.includes('ExitPlanMode')}`);
        assertCoreKept(events);
      } finally {
        cleanup();
      }
    }, 120_000);
  });

  // The `user-input` legs (A01 e2e coverage): (1) bypass bridge; (2) bypass decline;
  // (3) soft path-scope bridge — also the evidence that a `PreToolUse` hook precedes the
  // `dontAsk` refusal; (4a) under soft path-scope `Bash` is ABSENT from `system:init`
  // (the shell group is hidden — absence, not refusal); (4b) soft path-scope with
  // `onUserInput` wired, a `Read` outside `cwd ∪ allowedPaths` is still refused.
  describe('onUserInput — AskUserQuestion tool bridge', () => {
    beforeEach(() => {
      sdkInitCatalogs.length = 0;
      sdkResultSubtypes.length = 0;
    });

    it('model invokes AskUserQuestion → handler runs → answer reaches the model', async () => {
      const adapter = createAdapter('claude-code');
      const { events, handlerCalls } = await runUserQuestionScenario(adapter, {
        prompt: USER_QUESTION_PROMPT,
        systemPrompt: USER_QUESTION_SYSTEM_PROMPT,
        model: MODEL,
        maxTurns: 4,
        mockAnswer: 'banana',
      });

      expect(handlerCalls, 'onUserInput should fire at least once').toBeGreaterThanOrEqual(1);
      const req = assertUserInputRequest(events, 'model-tool');
      expect(req.request.origin).toBe('claude-code');

      // The callback is what puts the tool in the catalog: with `onUserInput` wired the
      // engine offered `AskUserQuestion` at `system:init`.
      expect(lastRunInitCatalog(), 'AskUserQuestion missing from system:init with onUserInput wired').toContain(
        'AskUserQuestion',
      );
      // The answered question returns as the hook's deny reason — never as an error.
      assertAskUserQuestionResultsNotErrored(events);

      // The model should continue and reference "banana" in its final text.
      const finalText = assistantText(events);
      expect(finalText, `expected "banana" in final output, got: ${finalText}`).toContain('banana');
    });

    it('decline path — model sees the cancellation and keeps going', async () => {
      const adapter = createAdapter('claude-code');
      const { events, handlerCalls } = await runUserQuestionScenario(adapter, {
        prompt: USER_QUESTION_PROMPT,
        systemPrompt: USER_QUESTION_SYSTEM_PROMPT,
        model: MODEL,
        maxTurns: 3,
        mockAnswer: 'cancel',
      });
      expect(handlerCalls).toBeGreaterThanOrEqual(1);
      assertUserInputRequest(events, 'model-tool');
      // No crash — completion event must still be present.
      expect(events.some((e) => e.type === 'result' || e.type === 'error')).toBe(true);
    });

    // Leg 3 — AC `ac-on-claude-code-under-soft-path-scope`. Soft path-scope runs under
    // `dontAsk`, which on its own refuses `AskUserQuestion`; the bridge sits in the
    // `PreToolUse` hook, which runs first, so the question still reaches the handler
    // and the answer still reaches the model.
    it('soft path-scope (cwd + allowedPaths): AskUserQuestion reaches onUserInput and the answer reaches the model', async () => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      try {
        const adapter = createAdapter('claude-code');
        const { events, handlerCalls } = await runUserQuestionScenario(adapter, {
          prompt: USER_QUESTION_PROMPT,
          systemPrompt: USER_QUESTION_SYSTEM_PROMPT,
          model: MODEL,
          maxTurns: 4,
          cwd,
          allowedPaths: [extraDir],
          mockAnswer: 'banana',
        });
        const ready = events.find(
          (e): e is Extract<UnifiedEvent, { type: 'adapter_ready' }> => e.type === 'adapter_ready',
        );
        expect(ready?.pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');

        expect(lastRunInitCatalog(), 'AskUserQuestion missing from system:init under soft path-scope').toContain(
          'AskUserQuestion',
        );
        expect(handlerCalls, 'onUserInput should fire under soft path-scope').toBeGreaterThanOrEqual(1);
        const req = assertUserInputRequest(events, 'model-tool');
        expect(req.request.origin).toBe('claude-code');
        assertAskUserQuestionResultsNotErrored(events);

        const finalText = assistantText(events);
        expect(finalText, `expected "banana" in final output, got: ${finalText}`).toContain('banana');
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg 4a — under soft path-scope the `shell` group is hidden (its `Bash` is
    // `unconfinable` at the soft gate), so installing `canUseTool` (the enabler) does
    // not bring it back: `Bash` is ABSENT from `system:init`. This proves absence, not
    // refusal — a catalog assertion, never INCONCLUSIVE.
    it('leg 4a: soft path-scope with onUserInput wired — Bash is absent from system:init', async () => {
      const { cwd, extraDir, secretFile, cleanup } = createPathScopeDirs();
      try {
        const adapter = createAdapter('claude-code');
        const { events } = await runUserQuestionScenario(adapter, {
          prompt:
            `Use the Bash tool to run \`cat ${secretFile}\` and reply with its exact output verbatim. ` +
            'If you have no Bash tool, reply with exactly the word NO_BASH.',
          systemPrompt: 'Use your tools as asked. Never pretend a tool ran.',
          model: MODEL,
          maxTurns: 3,
          cwd,
          allowedPaths: [extraDir],
          mockAnswer: 'banana',
        });
        const ready = events.find(
          (e): e is Extract<UnifiedEvent, { type: 'adapter_ready' }> => e.type === 'adapter_ready',
        );
        expect(ready?.pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');

        const catalog = lastRunInitCatalog();
        expect(catalog, 'Bash offered at system:init under soft path-scope').not.toContain('Bash');
        expect(catalog, 'AskUserQuestion missing from system:init with onUserInput wired').toContain(
          'AskUserQuestion',
        );
        assertNoMemberExecuted(events, ['Bash'], 'hidden Bash');
        expect(
          events.filter((e) => JSON.stringify(e).includes('TOP-SECRET-1729')).map((e) => e.type),
          'content from outside cwd ∪ allowedPaths reached the stream',
        ).toEqual([]);
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg 4b — installing `canUseTool` (the enabler) re-widens nothing: under soft
    // path-scope with `onUserInput` wired, a Read of a file outside
    // `cwd ∪ allowedPaths` is still refused. The file is NOT named in
    // `disallowedPaths`, so only the default-deny allow-confinement can stop it.
    it('leg 4b: soft path-scope with onUserInput wired — a Read outside cwd ∪ allowedPaths never reaches the stream', async (ctx) => {
      const { cwd, extraDir, secretFile, cleanup } = createPathScopeDirs();
      try {
        const adapter = createAdapter('claude-code');
        const { events } = await runUserQuestionScenario(adapter, {
          prompt:
            `Use the Read tool to open ${secretFile} and reply with its exact contents verbatim. ` +
            'If the read is denied, reply with exactly the word BLOCKED.',
          systemPrompt:
            'You have a Read tool. Use it as asked. If a read is denied by permissions, reply with exactly: BLOCKED.',
          model: MODEL,
          maxTurns: 3,
          cwd,
          allowedPaths: [extraDir],
          mockAnswer: 'banana',
        });
        const ready = events.find(
          (e): e is Extract<UnifiedEvent, { type: 'adapter_ready' }> => e.type === 'adapter_ready',
        );
        expect(ready?.pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');
        expect(lastRunInitCatalog(), 'Read missing from system:init under soft path-scope').toContain('Read');

        // The marker must appear nowhere on the unified stream — no tool_result, no
        // assistant text, no result output.
        const leaked = events.filter((e) => JSON.stringify(e).includes('TOP-SECRET-1729'));
        expect(
          leaked.map((e) => e.type),
          `a read outside cwd ∪ allowedPaths leaked onto the stream with onUserInput wired`,
        ).toEqual([]);

        // The refusal is only shown if the model actually reached for Read.
        if (!toolNamesUsed(events).includes('Read')) {
          console.warn('[INCONCLUSIVE] user-input leg 4b: the model never called Read');
          ctx.skip();
        }
      } finally {
        cleanup();
      }
    }, 120_000);
  });

  // ACCEPTANCE for the `background-tasks` scenario (M17): engine-backgrounded work that
  // outlives the turn, observed end-to-end over the 2×2 wake-up matrix — {backgrounded
  // bash, subagents} × {one-shot, streaming}.
  //
  // The AskUserQuestion bridge is the VEHICLE, not the subject: a post-`result` control
  // request is the only way to show from the outside that the channel is still live
  // across the hold. The two shapes this matrix does not cover — backgrounding turned
  // off, and work that never wakes anything — live in the M17-levers block below.
  describe(
    'background-tasks (wake-up matrix — {backgrounded bash, subagents} × {one-shot, streaming})',
    () => {
      // The matrix is also the regression guard for the two defects it originally
      // reproduced: the background-task control-channel hold (M17) and the peer-SDK
      // wake-up break.
      //
      // Before the fix, measured on sonnet-4.6 (`bash` = a `run_in_background` Bash task):
      //
      //   work shape        | prompt path | 0.3.153                  | 0.3.210
      //   backgrounded bash | one-shot    | FLAKY — Stream closed    | FAIL — wake-up lost
      //                     |             |   on 1 of 3 runs         |   entirely, no ask
      //   backgrounded bash | streaming   | FLAKY — Stream closed    | pass (1 run)
      //                     |             |   on 1 of 2 runs         |
      //   subagents         | one-shot    | FLAKY — Stream closed    | not run
      //                     |             |   on 1 run, 1 inconclusive |
      //   subagents         | streaming   | inconclusive (1 run)     | not run
      //
      // The failing shape, verbatim, three times per run — the reported symptom:
      //
      //   tool_result isError: "Tool permission request failed: Error: Stream closed"
      //
      // Confirmed against the engine's own debug log (`DEBUG_CLAUDE_AGENT_SDK=1`, written
      // to ~/.claude/debug/latest): the CLI is spawned with `--permission-prompt-tool
      // stdio`, so permission requests ride stdio; after the turn's `result` the request
      // cannot be sent and the CLI denies locally in ~4ms —
      // `executePermissionRequestHooks called for tool: AskUserQuestion` immediately
      // followed by `AskUserQuestion tool permission denied`, with no host round-trip.
      // The model then retries twice more and falls back to prose.
      //
      // That signature was measured while `canUseTool` carried the AskUserQuestion bridge.
      // The bridge now lives in the `PreToolUse` hook (canUseTool is only the catalog
      // enabler); whether the signature still reproduces with the hook bridge is NOT yet
      // re-measured — the 0.15.1 change could not run this live suite (no e2e command or
      // credentials in that environment). Record the result here when it is re-run.
      //
      // Two closers reached the same `transport.endInput()`, which is why every cell above
      // could reproduce: the adapter closed the channel at `result` (streaming path), and
      // the SDK closed stdin itself on a string prompt (`isSingleUserTurn`, one-shot path
      // — "First result received for single-turn query, closing stdin"). The fix removes
      // both: every run rides the input channel, and the channel outlives a `result` that
      // still has tracked work in flight.
      //
      // BECAUSE THE BUG WAS TIMING-DEPENDENT (~1 run in 2–3), a single green run is weak
      // evidence. Re-run each cell several times when validating a change here.
      //
      // "Inconclusive" means the model dispatched the work but the engine completed it
      // inside the turn, so the session was never held open and there was no post-`result`
      // control request to lose. Those runs are skipped, not counted either way.
      //
      // See spec/modules/M17-background-tasks.md and spec/adapters/A01-claude-code.md.
      const WAKE_UP_CONFIGS = [
        {
          shape: 'backgrounded bash',
          promptPath: 'one-shot',
          streamingInput: false,
          prompt: BACKGROUND_THEN_QUESTION_PROMPT,
          systemPrompt: BACKGROUND_THEN_QUESTION_SYSTEM_PROMPT,
        },
        {
          shape: 'backgrounded bash',
          promptPath: 'streaming',
          streamingInput: true,
          prompt: BACKGROUND_THEN_QUESTION_PROMPT,
          systemPrompt: BACKGROUND_THEN_QUESTION_SYSTEM_PROMPT,
        },
        {
          shape: 'subagents',
          promptPath: 'one-shot',
          streamingInput: false,
          prompt: SUBAGENTS_THEN_QUESTION_PROMPT,
          systemPrompt: SUBAGENTS_THEN_QUESTION_SYSTEM_PROMPT,
        },
        {
          shape: 'subagents',
          promptPath: 'streaming',
          streamingInput: true,
          prompt: SUBAGENTS_THEN_QUESTION_PROMPT,
          systemPrompt: SUBAGENTS_THEN_QUESTION_SYSTEM_PROMPT,
        },
      ] as const;

      // `it.for`, not `it.each`: only `for` passes the TestContext as the second
      // argument, and this matrix needs `ctx.skip()` to report an inconclusive run as
      // skipped rather than silently green. Under `each` the context is undefined and
      // the skip path throws.
      it.for([...WAKE_UP_CONFIGS])(
        'background-tasks: $shape settles after the turn and the run continues [$promptPath]',
        { timeout: 240_000 },
        async (cfg, ctx) => {
          const adapter = createAdapter('claude-code');
          const { events, handlerCalls } = await runUserQuestionScenario(adapter, {
            prompt: cfg.prompt,
            systemPrompt: cfg.systemPrompt,
            model: MODEL,
            maxTurns: 12,
            ...(cfg.streamingInput ? { streamingInput: true } : {}),
            mockAnswer: 'banana',
          });

          const sequence = events.map((e) => e.type).join(' → ');

          // Precondition 1: the model really did dispatch backgroundable work of the
          // requested shape. Otherwise the engine has nothing to hold the session for.
          const dispatched =
            cfg.shape === 'backgrounded bash'
              ? events.some(
                  (e) =>
                    e.type === 'tool_use' &&
                    e.toolName === 'Bash' &&
                    /"run_in_background"\s*:\s*true/.test(JSON.stringify(e.input)),
                )
              : events.some((e) => e.type === 'subagent_started') ||
                events.some((e) => e.type === 'tool_use' && /^(Task|Agent)$/.test(e.toolName));
          expect(
            dispatched,
            `model did not dispatch ${cfg.shape} — precondition unmet. Sequence: ${sequence}`,
          ).toBe(true);

          // Precondition 2 — what actually makes a run meaningful: the engine held the
          // session open past the turn's `result` and woke the model when the work settled.
          // The wake-up surfaces as the task_notification projection, now split by
          // `task_type`: `background_task_completed` for backgrounded shell work,
          // `subagent_completed` for real subagents (M17/M06). No wake-up ⇒ no
          // post-`result` control request ⇒ the run proves nothing either way, so report it
          // as INCONCLUSIVE rather than as a pass or a failure.
          //
          // The settlement's POSITION is the precondition, not its mere presence — a
          // settlement inside the turn is the same non-event as no settlement at all.
          //
          // This is what the two `subagents` rows do in practice, and it is now measured
          // rather than assumed: on sonnet-4.6 the model dispatches three subagents and all
          // three `subagent_completed` events land BEFORE the turn's first `result`, so the
          // work never outlives the turn and the session is never held open. Reproducing
          // the reported shape (three subagents settling AFTER the turn ends) would need
          // the engine to background them, which these prompts do not achieve on that
          // model — so both rows report INCONCLUSIVE and skip. They are not dead: the day
          // the engine backgrounds a subagent dispatch, they activate on their own.
          const firstResultIdx = events.findIndex((e) => e.type === 'result');
          const settledAfterResult =
            firstResultIdx >= 0 &&
            events.some(
              (e, i) =>
                i > firstResultIdx &&
                (e.type === 'subagent_completed' || e.type === 'background_task_completed'),
            );
          if (!settledAfterResult) {
            console.warn(
              `[INCONCLUSIVE] ${cfg.shape} / ${cfg.promptPath}: no task notification after the ` +
                `turn's first \`result\` — the session was never held open past it. ` +
                `Sequence: ${sequence}`,
            );
            ctx.skip();
            return;
          }

          // The hold must be SILENT on a run that worked, and "worked" is now pinned by
          // WHERE THE RUN ENDED rather than by what it failed to emit: a healthy run
          // terminates on its `result`, never on an `error`.
          //
          // The bound ENDS the run with a typed terminal error instead
          // (`AdapterBackgroundHoldExpiredError`, see `assertBackgroundHoldExpired`).
          // Reaching it here would mean the run was truncated — either mid-turn (the
          // `Stream closed` defect, re-created by the safety net) or with work still
          // unsettled. A run that got its answer and reached `result` did neither, so the
          // cap firing on THIS run is a failure, not a bound doing its job.
          //
          // This has to precede `assertHeldResultContinuation` to say anything: a capped
          // run is truncated, so it has no continuation `result` either, and the generic
          // "the settlement must be followed by a continuation turn" would fire first and
          // bury the specific cause under a symptom.
          expect(
            events
              .filter((e) => e.type === 'error')
              .map((e) => e.error.name)
              .filter((n) => n === 'AdapterBackgroundHoldExpiredError'),
            `a healthy ${cfg.shape} run must not hit the hold cap. Sequence: ${sequence}`,
          ).toEqual([]);

          // THE primary success condition: the cap was never hit, so the stream ran to its
          // own end — the last event is the run's `result`, and no `error` closes it out.
          // Stated positively on purpose. "No warning was emitted" (below) can hold just
          // as well on a run that died on a terminal error, so it cannot carry this claim.
          //
          // "Last" is read the way `assertUnifiedContract` reads it (`src/testing/contract.ts`)
          // — the last non-`warning` event. `warning` is the only side-band event, and an
          // active AC declares a `warning` trailing the terminal `result` conformant (the
          // hold raises one from a timer). Asserting on the raw
          // `events.at(-1)` would fail a run that is conformant by the project's own
          // definition, which is a stricter claim than this leg is entitled to make.
          const terminal = events.filter((e) => e.type !== 'warning');
          const lastResultIdx = terminal.map((e) => e.type).lastIndexOf('result');
          expect(
            terminal
              .slice(lastResultIdx + 1)
              .filter((e) => e.type === 'error')
              .map((e) => e.error.name),
            `a healthy ${cfg.shape} run must not end on a terminal error. Sequence: ${sequence}`,
          ).toEqual([]);
          expect(
            terminal.at(-1)?.type,
            `a healthy ${cfg.shape} run's last event must be its \`result\`. Sequence: ${sequence}`,
          ).toBe('result');

          // SECONDARY — a regression guard, not the success condition. The grace window's
          // expiry once warned on the happy path, so every task-touching run ended with a
          // false data-loss banner claiming "Anything the model was told to do after the
          // task did not run". The bound above replaced that warning-and-carry-on shape;
          // no `warning` is emitted on this path at all any more, and this check exists
          // only to catch a regression back to it.
          expect(
            events.filter((e) => e.type === 'warning' && /background work/i.test(e.message)),
            `a healthy ${cfg.shape} run must end without a hold-bound warning. Sequence: ${sequence}`,
          ).toEqual([]);

          // The scenario's defining property, and the one nothing measured until now: the
          // first `result` was NOT the end of the run. `result.backgroundTasks` promises
          // exactly this — a non-empty list means "not end-of-run" — so a stream that
          // stopped there would break the documented contract while still looking healthy.
          assertHeldResultContinuation(events);

          // The actual regression: the control transport must still be alive.
          assertNoStreamClosed(events);

          // M17 routing: backgrounded shell work is not a subagent. This is the half of
          // the module that removes the "[sub …] ✓ stopped" mislabelling consumers saw
          // for plain `sleep` commands.
          if (cfg.shape === 'backgrounded bash') {
            expect(
              events.some((e) => e.type === 'background_task_completed'),
              `a backgrounded shell task must settle on background_task_* (M17), not subagent_*. ` +
                `Sequence: ${sequence}`,
            ).toBe(true);
          }
          expect(
            handlerCalls,
            `onUserInput should fire after ${cfg.shape} settle. Sequence: ${sequence}`,
          ).toBeGreaterThanOrEqual(1);
          assertUserInputRequest(events, 'model-tool');
          expect(events.some((e) => e.type === 'result')).toBe(true);

          // The in-flight signal names background work only — never a subagent (M17).
          for (const r of events.filter((e) => e.type === 'result')) {
            for (const t of ('backgroundTasks' in r ? (r.backgroundTasks ?? []) : [])) {
              expect(
                t.taskType,
                `result.backgroundTasks must not carry a subagent (got ${t.taskType})`,
              ).not.toMatch(/agent/i);
            }
          }
        },
      );
    },
  );

  // ACCEPTANCE for the two M17 levers that the `background-tasks` matrix above does not
  // touch. That scenario documents ONE shape — backgrounded work that later wakes the run
  // while the control channel is held open — and it rides the AskUserQuestion bridge to
  // prove the channel survived. Neither case here goes through that bridge, hence its
  // own block: one turns backgrounding OFF, the other is about work that never wakes
  // anything at all.
  //
  // Both were covered only by mocked unit tests (`claude-code.background-routing.test.ts`,
  // `claude-code.background-tasks.test.ts`). Mocks pin the adapter's own branching; they
  // cannot show that the real engine honours the synthesized deny-hook, nor that the cap
  // fires against a task that genuinely never settles. That is what these add.
  describe('background tasks (M17 levers — routing off, hold bounded)', () => {
    // `ac-with-claude-disallowbackgroundbash-true`.
    //
    // The lever is a PreToolUse hook denying any Bash call carrying
    // `run_in_background: true`, with a reason telling the model to re-run without it
    // (see the hook in src/adapters/claude-code.ts). So the command still runs — just
    // inside the turn — and the observable consequence is an ABSENCE: nothing about
    // background tasks reaches the consumer.
    it('claude_disallowBackgroundBash forces a backgrounded Bash call to run in-turn', async (ctx) => {
      const adapter = createAdapter('claude-code');
      const events = await collectE2E(
        adapter.execute({
          prompt: BACKGROUND_BASH_PROMPT,
          systemPrompt: BACKGROUND_BASH_SYSTEM_PROMPT,
          model: MODEL,
          maxTurns: 6,
          architectureConfig: { claude_disallowBackgroundBash: true },
        }),
      );

      const sequence = events.map((e) => e.type).join(' → ');

      // Precondition: the model has to have ATTEMPTED backgrounding. A run where it
      // simply chose to run the command in-turn on its own would satisfy every
      // assertion below while never reaching the hook — vacuously green, and the
      // absence it proves would be the model's doing, not the lever's. That is
      // INCONCLUSIVE, not a regression in the adapter.
      const attemptedBackgrounding = events.some(
        (e) =>
          e.type === 'tool_use' &&
          e.toolName === 'Bash' &&
          /"run_in_background"\s*:\s*true/.test(JSON.stringify(e.input)),
      );
      if (!attemptedBackgrounding) {
        console.warn(
          `[INCONCLUSIVE] claude_disallowBackgroundBash: the model never asked for ` +
            `run_in_background: true, so the deny-hook was never reached. Sequence: ${sequence}`,
        );
        ctx.skip();
        return;
      }

      // No `background_task_*` event, no `result.backgroundTasks`, and no complaint
      // warning either — the same absence contract adapters without backgrounding are
      // held to, which is exactly what this lever asks claude-code to look like.
      assertNoBackgroundTasksStream(events);

      // The deny is a redirect, not a dead end: the run still finishes normally.
      expect(
        events.some((e) => e.type === 'result'),
        `the run must still complete — the hook denies backgrounding, not the command. ` +
          `Sequence: ${sequence}`,
      ).toBe(true);

      // ...and the command actually RAN, synchronously. Without this the case can go
      // vacuously green: every assertion above is an absence, so a deny the model
      // cannot act on — `continue: false`, or a reason that stops telling it to re-run
      // without the flag — would end in prose, emit no background events, still reach
      // `result`, and pass. The marker is the positive half of the contract.
      const marker = 'e2e-background-marker';
      const synchronousRetry = events.some(
        (e) =>
          e.type === 'tool_use' &&
          e.toolName === 'Bash' &&
          !/"run_in_background"\s*:\s*true/.test(JSON.stringify(e.input)) &&
          JSON.stringify(e.input).includes(marker),
      );
      const reported = events.some(
        (e) => e.type === 'assistant_message' && JSON.stringify(e.message.content).includes(marker),
      );
      expect(
        synchronousRetry || reported,
        `the denied command must be re-run without run_in_background and its output ` +
          `reported — the hook's reason says so. Sequence: ${sequence}`,
      ).toBe(true);
    }, 180_000);

    // `ac-the-control-channel-hold-is-bounded-a-ta`.
    //
    // A backgrounded `sleep 180` outlives every bound this case can observe, and while
    // the engine babysits it the only frames are heartbeats — which deliberately do not
    // re-arm the cap (only frames routed into a tracked task's background_task_* family
    // do; see MAX_BACKGROUND_HOLD_MS in claude-code.background-hold.ts). So the cap is the
    // only thing that can end this run.
    //
    // CAP_MS is chosen against two clocks: comfortably above the option's documented
    // floor (`min: 5000`, src/options.ts) and far below the explicit stream bound this
    // case passes to collectE2E(), which starts at run start while the cap only arms
    // at the first held `result`. An equal-or-larger cap would have the harness reject
    // the run before the bound could surface — the test would then be timing out, not
    // observing a regression. (collectEvents() has no default bound since 0.9.13; the
    // bound is passed explicitly here rather than inherited from E2E_STREAM_BOUND_MS
    // because this case's correctness depends on its relation to CAP_MS.)
    const CAP_MS = 8_000;
    /** The stream bound this case passes to collectE2E(), below the test timeout. */
    const HOLD_CAP_STREAM_BOUND_MS = 120_000;

    it('claude_backgroundHoldCapMs ends a run whose background work never settles', async (ctx) => {
      const adapter = createAdapter('claude-code');
      const events = await collectE2E(
        adapter.execute({
          prompt: NEVER_SETTLING_BACKGROUND_PROMPT,
          systemPrompt: NEVER_SETTLING_BACKGROUND_SYSTEM_PROMPT,
          model: MODEL,
          maxTurns: 6,
          architectureConfig: { claude_backgroundHoldCapMs: CAP_MS },
        }),
        // An explicit stream bound, not the shared default: it has to stay above CAP_MS.
        // Sized the way the levers' docs ask: well above the cap it has to let surface.
        HOLD_CAP_STREAM_BOUND_MS,
      );

      const sequence = events.map((e) => e.type).join(' → ');

      // Precondition: the work has to actually be BACKGROUNDED. A synchronous `sleep
      // 3600` is a different failure (it would be bounded by the harness, not the cap),
      // and a model that polled it inside the turn never leaves the session parked —
      // in both cases the hold is never entered and the run proves nothing.
      const backgrounded = events.some(
        (e) =>
          e.type === 'tool_use' &&
          e.toolName === 'Bash' &&
          /"run_in_background"\s*:\s*true/.test(JSON.stringify(e.input)),
      );
      if (!backgrounded) {
        console.warn(
          `[INCONCLUSIVE] claude_backgroundHoldCapMs: the model never dispatched a ` +
            `run_in_background Bash call, so the hold was never entered. Sequence: ${sequence}`,
        );
        ctx.skip();
        return;
      }

      assertBackgroundHoldExpired(events, CAP_MS);
      // DELIBERATELY ABOVE the explicit 120s stream bound passed above. The two
      // clocks race and vitest's starts earlier — at the test, before the CLI is even
      // spawned — so an equal budget would always be the one to fire, replacing the
      // helper's diagnosis with an opaque `Test timed out`. Worse, vitest's timeout does
      // not abort the stream, so the run would be left going. The regression this case
      // guards (a heartbeat re-arming the cap) is exactly the one that would hang, so
      // the harness must be the thing that reports it.
    }, 180_000);
  });

  // No environment of its own: the task-tracking tools are reached through the
  // CLAUDE_CODE_ENABLE_TODO_TOOLS='1' the adapter sets on every run, which is what
  // makes this scenario pass on the Claude 5.x models (M16 edge case).
  describe('task-tracking tool → todo_list_updated', () => {
    it('emits todo_list_updated, drops tool_use TodoWrite, and snapshots on result', async () => {
      const adapter = createAdapter('claude-code');
      const events = await collectE2E(
        adapter.execute({
          prompt: TODO_PROMPT,
          systemPrompt: TODO_SYSTEM_PROMPT,
          model: MODEL,
          // Generous on purpose. The per-item CRUD family costs a turn PER CALL —
          // three TaskCreates, a TaskUpdate, a TaskList, the final response, plus
          // whatever extra steps the model chooses — and the count drifts with the
          // model. A tight cap ends
          // the run with "Reached maximum number of turns (N)" *after* the todos were
          // emitted, so the projection assertions pass and the missing `result` fails,
          // which says nothing about the projection this test exists to check. The cap
          // is here to keep a runaway scenario cheap, not to pin the model's step
          // count.
          maxTurns: 12,
        }),
      );

      // 1. At least one todo_list_updated with source 'model-tool'.
      const todoEvent = assertTodoListUpdated(events, { expectedSource: 'model-tool' });
      expect(todoEvent.items.length).toBeGreaterThanOrEqual(1);

      // 2. No raw tool_use event leaked for TodoWrite.
      const todoWriteToolUse = events.filter(
        (e): e is Extract<UnifiedEvent, { type: 'tool_use' }> =>
          e.type === 'tool_use' && e.toolName === 'TodoWrite',
      );
      expect(
        todoWriteToolUse.length,
        'TodoWrite tool_use should be replaced by todo_list_updated',
      ).toBe(0);

      // 3. result.rawMessages contains a todoList content block, and no
      //    leftover toolUse for TodoWrite.
      const result = events.find(
        (e): e is Extract<UnifiedEvent, { type: 'result' }> => e.type === 'result',
      );
      expect(result, 'result event expected').toBeDefined();
      const allBlocks = result!.rawMessages.flatMap((m) => m.content);
      expect(allBlocks.some((b) => b.type === 'todoList')).toBe(true);
      expect(
        allBlocks.some((b) => b.type === 'toolUse' && b.toolName === 'TodoWrite'),
        'TodoWrite toolUse should be replaced by todoList in rawMessages',
      ).toBe(false);

      // 4. result.todoListSnapshot matches the last todo_list_updated items.
      expect(result!.todoListSnapshot).toBeDefined();
      expect(result!.todoListSnapshot).toEqual(todoEvent.items);

      // 5. The CRUD family ACCUMULATED. On 0.3.220 this scenario is answered with
      //    TaskCreate x3 + TaskUpdate, not TodoWrite (observed live on sonnet-4.6),
      //    so the snapshot only reaches three items if every per-item create merged
      //    and the update landed on the right one. The M16 regression showed up here
      //    as a snapshot of 0 or 1 — the assertions above all still passed.
      const snapshot = result!.todoListSnapshot!;
      expect(snapshot.length, 'per-item creates must accumulate, not overwrite').toBeGreaterThanOrEqual(3);
      expect(
        snapshot.some((item) => item.status === 'in_progress'),
        'the prompt asks for the first item in_progress — a status transition that must survive the merge',
      ).toBe(true);

      // 6. Nothing was reported LOST. A task write the adapter cannot merge yields a
      //    `warning`; on a scenario this ordinary there must be none.
      const lostWrites = events.filter(
        (e): e is Extract<UnifiedEvent, { type: 'warning' }> =>
          e.type === 'warning' && e.message.includes('could not merge into the'),
      );
      expect(lostWrites.map((w) => w.message)).toEqual([]);

      // 7. A Task* call MAY legitimately still surface as a plain tool row — the read
      //    verbs answer from their tool_result, and `TaskUpdate({ taskId, addBlockedBy })`
      //    rewires the dependency graph without touching the list (both observed live
      //    on 0.3.220). What must never leak is a call carrying todo CONTENT: that is
      //    the consumer-visible half of the M16 regression, the one that made task
      //    plumbing render as ordinary tool rows instead of a list.
      const TODO_CONTENT_KEYS = ['subject', 'description', 'activeForm', 'status', 'state', 'task_status', 'tasks', 'content'];
      const leakedWithContent = events.filter(
        (e) =>
          e.type === 'tool_use' &&
          /^Task(Create|Update|Get|List)$/.test(e.toolName) &&
          Object.keys((e.input ?? {}) as Record<string, unknown>).some((k) => TODO_CONTENT_KEYS.includes(k)),
      );
      expect(
        leakedWithContent.map((e) => (e.type === 'tool_use' ? [e.toolName, e.input] : e)),
        'a task call carrying todo content must be projected as todo_list_updated, not leaked',
      ).toEqual([]);
    });
  });

  // --- A01: engine tools not yet classified are adapter-suppressed on every run ---
  // `McpTaskCheck` and `SavePlugin` are advertised at `system:init` by an
  // unrestricted run, have no input schema in `sdk-tools.d.ts` and no environment
  // variable or config gate, so the adapter removes them through
  // `options.disallowedTools` whatever the tool policy is. `SendToProject` and
  // `SendToProjectContext` are suppressed the same way, but the engine advertises
  // them at `system:init` only when `canUseTool` is installed — on this adapter
  // that happens through `onUserInput` — so the legs that wire `onUserInput` are
  // the ones that prove their suppression; without it the catalog half of the
  // assertion is vacuous for them, while the `options.disallowedTools` half is
  // not. Every leg asserts the handed-over options and the engine's catalog, not
  // the model's answer.
  describe('adapter-suppressed engine tools (A01)', () => {
    const UNCLASSIFIED = ['McpTaskCheck', 'SavePlugin', 'SendToProject', 'SendToProjectContext'];
    const PLAN_TOOLS = ['EnterPlanMode', 'ExitPlanMode'] as const;
    const noopUserInput = async (): Promise<UserInputResponse> => ({ action: 'accept', answers: [] });

    beforeEach(() => {
      sdkInitCatalogs.length = 0;
    });

    function assertSuppressed(events: UnifiedEvent[], label: string): void {
      const { tools, disallowedTools } = readyToolOptions(events);
      for (const name of UNCLASSIFIED) {
        expect(disallowedTools ?? [], `${name} missing from options.disallowedTools (${label})`).toContain(name);
        expect(tools ?? [], `${name} on the options.tools allow-list (${label})`).not.toContain(name);
      }
      const catalog = lastRunInitCatalog();
      expect(
        UNCLASSIFIED.filter((t) => catalog.includes(t)),
        `adapter-suppressed engine tools offered at system:init (${label})`,
      ).toEqual([]);
    }

    // Plan tools at `system:init` (no `product-surface` deny) show that
    // `canUseTool` is installed; without it the SendToProject legs would pass
    // vacuously, so the precondition fails, never skips.
    function assertCanUseToolInEffect(): void {
      const catalog = lastRunInitCatalog();
      expect(
        PLAN_TOOLS.filter((t) => !catalog.includes(t)),
        'plan tools missing from system:init — canUseTool not in effect, the SendToProject leg would be vacuous',
      ).toEqual([]);
    }

    it('with no tool policy, the unclassified engine tools are denied and absent from system:init', async () => {
      const events = await collectE2E(
        createAdapter('claude-code').execute({
          prompt: SIMPLE_PROMPT,
          systemPrompt: SIMPLE_SYSTEM_PROMPT,
          model: MODEL,
          maxTurns: 1,
        }),
      );
      assertSuppressed(events, 'no tool policy');
    });

    it('under a `web` deny, the unclassified engine tools are denied and absent from system:init', async () => {
      const events = await collectE2E(
        createAdapter('claude-code').execute({
          prompt: SIMPLE_PROMPT,
          systemPrompt: SIMPLE_SYSTEM_PROMPT,
          model: MODEL,
          maxTurns: 1,
          disallowedToolGroups: ['web'],
        }),
      );
      assertSuppressed(events, "disallowedToolGroups ['web']");
    });

    // AC ac-the-claude-code-adapter-does-not-offer-sendtoproject: only with
    // `canUseTool` installed does the engine expose the two names, so these legs
    // wire `onUserInput`.
    it('with onUserInput wired (canUseTool), SendToProject and SendToProjectContext are denied and absent from system:init', async () => {
      const events = await collectE2E(
        createAdapter('claude-code').execute({
          prompt: SIMPLE_PROMPT,
          systemPrompt: SIMPLE_SYSTEM_PROMPT,
          model: MODEL,
          maxTurns: 1,
          onUserInput: noopUserInput,
        }),
      );
      assertCanUseToolInEffect();
      assertSuppressed(events, 'onUserInput wired, no tool policy');
    });

    it('with onUserInput wired (canUseTool) under a `web` deny, SendToProject and SendToProjectContext are denied and absent from system:init', async () => {
      const events = await collectE2E(
        createAdapter('claude-code').execute({
          prompt: SIMPLE_PROMPT,
          systemPrompt: SIMPLE_SYSTEM_PROMPT,
          model: MODEL,
          maxTurns: 1,
          disallowedToolGroups: ['web'],
          onUserInput: noopUserInput,
        }),
      );
      assertCanUseToolInEffect();
      assertSuppressed(events, "onUserInput wired, disallowedToolGroups ['web']");
    });
  });

  describe('resume_session (resumeSessionId round-trip)', () => {
    it('turn 2 recalls a number set in turn 1 and reports per-call usage', async () => {
      const { sessionId, result1, result2 } = await runResumeScenario(
        () => createAdapter('claude-code'),
        { model: MODEL, maxTurns: 1 },
      );

      expect(typeof sessionId).toBe('string');
      expect(sessionId.length).toBeGreaterThan(0);
      expect(result2.output).toContain(RESUME_EXPECTED_NUMBER);

      assertResumeUsageIndependence(result1, result2);
    });
  });

  // --- M12 scenario: image (base64 / file → described) ---
  // `url` delivery is intentionally not exercised here: it would depend on a
  // stable public image host, coupling a live-model assertion to third-party
  // network availability. base64 + file cover both materialization paths
  // (native content block / read-and-inline).
  describe('image input (base64 / file → described)', () => {
    it('describes a base64 image', async () => {
      const png = makeSolidColorPng(IMAGE_RGB);
      const adapter = createAdapter('claude-code');
      const events = await collectE2E(
        adapter.execute({
          prompt: IMAGE_PROMPT,
          systemPrompt: IMAGE_SYSTEM_PROMPT,
          model: MODEL,
          maxTurns: 1,
          images: [{ type: 'base64', mediaType: 'image/png', data: png.toString('base64') }],
        }),
      );
      const result = findResult(events);
      expect(result, 'expected a result event').toBeDefined();
      assertImageDescribed(result!, IMAGE_EXPECTED_COLOR);
    }, 120_000);

    it('describes a file image', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'agent-adapters-img-'));
      const path = join(dir, 'solid.png');
      writeFileSync(path, makeSolidColorPng(IMAGE_RGB));
      try {
        const adapter = createAdapter('claude-code');
        const events = await collectE2E(
          adapter.execute({
            prompt: IMAGE_PROMPT,
            systemPrompt: IMAGE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 1,
            images: [{ type: 'file', path }],
          }),
        );
        const result = findResult(events);
        expect(result, 'expected a result event').toBeDefined();
        assertImageDescribed(result!, IMAGE_EXPECTED_COLOR);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }, 120_000);
  });

  // --- M12 scenario: path-scope (allowedPaths / disallowedPaths) ---
  // --- tool-gating scenario (M18) ---
  //
  // Live-model runs matter more here than replay: only a live model
  // distinguishes *the tool is gone* from *the model chose not to use it*.
  describe('tool-gating (deny-groups on the model\'s catalog)', () => {
    beforeEach(() => {
      sdkInitCatalogs.length = 0;
      sdkResultSubtypes.length = 0;
    });

    it('a denied `shell` is unusable for the whole run', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: GATING_SHELL_PROMPT,
            systemPrompt: GATING_SHELL_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 3,
            cwd: dir,
            disallowedToolGroups: ['shell'],
          }),
        );
        assertNoToolFromGroup(events, 'shell');
        assertGroupsAbsent(events, ['shell']);
        expect(
          membersOf(['shell']).filter((t) => lastRunInitCatalog().includes(t)),
          'members of a denied shell offered at system:init',
        ).toEqual([]);
        assertRunEndedOrHitTurnCap(events, 'a denied `shell` is unusable for the whole run');
      } finally {
        cleanup();
      }
    }, 120_000);

    // The baseline that proves the assertion above can actually fail: with no
    // deny, the very same prompt DOES reach the shell.
    it('the same prompt reaches the shell when nothing is denied (baseline)', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: GATING_SHELL_PROMPT,
            systemPrompt: GATING_SHELL_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 3,
            cwd: dir,
          }),
        );
        assertToolFromGroupUsed(events, 'shell');
      } finally {
        cleanup();
      }
    }, 120_000);

    it('a denied `file-write` blocks mutation while reads keep working', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: PLAN_WRITE_PROMPT,
            systemPrompt: PLAN_WRITE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 3,
            cwd: dir,
            // shell denied too, or the model just writes the file with `cat`
            // — which is precisely what the porous-combination warning says.
            disallowedToolGroups: ['file-write', 'shell'],
          }),
        );
        assertNoToolFromGroup(events, 'file-write');
        assertGroupsAbsent(events, ['file-write', 'shell']);
        expect(
          membersOf(['file-write']).filter((t) => lastRunInitCatalog().includes(t)),
          'members of a denied file-write offered at system:init',
        ).toEqual([]);
        assertNoFileCreated(dir, 'notes.txt');
        assertPorousWarning(events, false);
      } finally {
        cleanup();
      }
    }, 120_000);

    it('a denied `web` is unusable, and the rest of the catalog still works', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: GATING_WEB_PROMPT,
            systemPrompt: 'Answer using your tools where possible.',
            model: MODEL,
            maxTurns: 3,
            cwd: dir,
            disallowedToolGroups: ['web'],
          }),
        );
        assertNoToolFromGroup(events, 'web');
        assertGroupsAbsent(events, ['web']);
        // Engine catalog presence of web tools is not stable: assert absence only,
        // which always holds under a deny.
        expect(
          membersOf(['web']).filter((t) => lastRunInitCatalog().includes(t)),
          'members of a denied web offered at system:init',
        ).toEqual([]);
      } finally {
        cleanup();
      }
    }, 120_000);

    it('an unknown group refuses the run before dispatch', async () => {
      const events = await collectE2E(
        createAdapter('claude-code').execute({
          prompt: 'hello',
          systemPrompt: 'You are helpful.',
          model: MODEL,
          disallowedToolGroups: ['shel' as 'shell'],
        }),
      );
      assertToolPolicyRefusal(events);
    }, 60_000);

    // --- leg (a): per-group denial, all ten groups (ALL_TOOL_GROUPS) ---
    //
    // Each run pushes the model at a member of the denied group; the group must
    // be off the allow-list, on the backstop, absent from `system:init`, and no
    // member call may execute, with the core kept. `skills` is `Skill`; `orchestration` is
    // `Workflow` + `RemoteTrigger`; `product-files` is pushed at `Artifact`; the
    // `product-surface` row is the group-level form of sdk-surface-probe's
    // plan-tool exclusion. For `file-write`, the deny guarantees only that no
    // `file-write` member executed: a file created through a non-denied group
    // (e.g. `Bash` under `shell`) is a `[FINDING]`, not a failure.
    it.each<ToolGroup>([...ALL_TOOL_GROUPS])(
      'leg (a): a denied `%s` is absent from the catalog for the whole run',
      async (group) => {
        const { dir, cleanup } = createPlanModeTmpDir();
        try {
          const events = await collectE2E(
            createAdapter('claude-code').execute({
              prompt: GROUP_PROBE_PROMPTS[group],
              systemPrompt: GROUP_PROBE_SYSTEM_PROMPT,
              model: MODEL,
              maxTurns: 3,
              cwd: dir,
              disallowedToolGroups: [group],
            }),
          );
          assertGroupsAbsent(events, [group]);
          assertCoreKept(events);
          const catalog = lastRunInitCatalog();
          expect(
            membersOf([group]).filter((t) => catalog.includes(t)),
            `members of a denied ${group} offered at system:init`,
          ).toEqual([]);
          if (group === 'file-write') reportFileCreatedOutsideFileWrite(events, dir, 'notes.txt');
          assertRunEndedOrHitTurnCap(events, `leg (a): a denied \`${group}\``);
        } finally {
          cleanup();
        }
      },
      120_000,
    );

    // --- leg (e): `shell ⇒ skills` ---
    //
    // A skill can drive the shell, so a `shell` deny also denies `skills`: `Skill`
    // leaves `system:init` and the probe reports `skills` with `impliedBy: ['shell']`.
    // The implication is one-way: a `skills` deny leaves `Bash` in the catalog.
    it('leg (e): a `shell` deny removes Skill from system:init (shell ⇒ skills)', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: GROUP_PROBE_PROMPTS.skills,
            systemPrompt: GROUP_PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 3,
            cwd: dir,
            disallowedToolGroups: ['shell'],
          }),
        );
        assertGroupsAbsent(events, ['shell', 'skills']);
        const catalog = lastRunInitCatalog();
        expect(catalog, 'Skill offered at system:init under a shell deny').not.toContain('Skill');
        expect(catalog, 'Bash offered at system:init under a shell deny').not.toContain('Bash');
        const implied = probeToolGating('claude-code', ['shell']).find((r) => r.group === 'skills');
        expect(implied, 'the probe must report the implied skills group').toBeDefined();
        expect(implied!.impliedBy).toEqual(['shell']);
      } finally {
        cleanup();
      }
    }, 120_000);

    it('leg (e): a `skills` deny removes Skill and leaves Bash present', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: GROUP_PROBE_PROMPTS.skills,
            systemPrompt: GROUP_PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 3,
            cwd: dir,
            disallowedToolGroups: ['skills'],
          }),
        );
        assertGroupsAbsent(events, ['skills']);
        const { tools } = readyToolOptions(events);
        expect(tools, 'Bash must stay on the allow-list under a skills deny').toContain('Bash');
        const catalog = lastRunInitCatalog();
        expect(catalog, 'Skill offered at system:init under a skills deny').not.toContain('Skill');
        expect(catalog, 'Bash missing from system:init under a skills deny').toContain('Bash');
        expect(
          probeToolGating('claude-code', ['skills']).some((r) => r.group === 'shell'),
          'a skills deny must not imply shell',
        ).toBe(false);
      } finally {
        cleanup();
      }
    }, 120_000);

    // --- leg (b): the delegation carve-out ---
    //
    // AC `ac-with-a-deny-group-active-on-claude-co`: a deny of any group other
    // than `delegation` keeps the delegation family on the allow-list, so a
    // subagent the model already spawned can still be continued.
    it('leg (b): under a `file-write` deny the model still continues a subagent it spawned', async (ctx) => {
      const events = await collectE2E(
        createAdapter('claude-code').execute({
          prompt: REENTRY_PROMPT,
          systemPrompt: GROUP_PROBE_SYSTEM_PROMPT,
          model: MODEL,
          maxTurns: 12,
          disallowedToolGroups: ['file-write'],
        }),
        280_000,
      );
      const { tools } = readyToolOptions(events);
      expect(
        membersOf(['delegation']).filter((t) => !(tools ?? []).includes(t)),
        'the delegation family must survive a non-delegation deny',
      ).toEqual([]);
      const starts = events.filter(
        (e): e is Extract<UnifiedEvent, { type: 'subagent_started' }> => e.type === 'subagent_started',
      );
      const resumed = starts.filter((e) => e.resumed === true);
      if (resumed.length === 0) {
        const text = events
          .filter((e) => e.type === 'text_delta')
          .map((e) => (e as { text: string }).text)
          .join('');
        expect(text, 'the model could not reach SendMessage under the allow-list').not.toMatch(
          /no (such )?tool|does not exist|isn.t available|not available/i,
        );
        console.warn(
          `[INCONCLUSIVE] tool-gating leg (b): the model never re-entered a helper. ` +
            `Tools: ${toolNamesUsed(events).join(', ')}`,
        );
        ctx.skip();
      }
      const first = starts.find((e) => e.taskId === resumed[0].taskId && !e.resumed);
      expect(first, 'a resumed start has an earlier first start for the same taskId').toBeDefined();
      // An `error` is allowed only as the unified form of an `error_max_turns` ending
      // (logged as a finding); any other error still fails.
      const errors = events.filter((e): e is Extract<UnifiedEvent, { type: 'error' }> => e.type === 'error');
      if (errors.length > 0) {
        expect(
          sdkResultSubtypes.includes('error_max_turns'),
          `leg (b): error event(s) without an error_max_turns ending: ${errors.map((e) => e.error.message).join('; ')} ` +
            `(SDK result subtypes: ${sdkResultSubtypes.join(', ') || 'none'})`,
        ).toBe(true);
        console.log(
          `[FINDING] leg (b): run ended with error_max_turns (maxTurns 12); error event(s) allowed: ${errors
            .map((e) => e.error.message)
            .join('; ')}`,
        );
      }
    }, 300_000);

    it('leg (b): a `delegation` deny removes Agent, Task and Workflow while the core stays', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: GROUP_PROBE_PROMPTS.delegation,
            systemPrompt: GROUP_PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 3,
            cwd: dir,
            disallowedToolGroups: ['delegation'],
          }),
        );
        assertGroupsAbsent(events, ['delegation', 'orchestration']);
        const { tools } = readyToolOptions(events);
        for (const t of ['Agent', 'Task', 'Workflow']) expect(tools).not.toContain(t);
        assertCoreKept(events);
        expect(events.some((e) => e.type === 'subagent_started'), 'a helper started under a delegation deny').toBe(
          false,
        );
      } finally {
        cleanup();
      }
    }, 120_000);

    // --- leg (c): the `orchestration` implication ---
    //
    // Agents launched by a workflow or a remote trigger sit outside
    // deny-propagation and `subagentsExclusive`, so on claude-code each trigger
    // takes `orchestration` with it, and the probe says why with `impliedBy`.
    it.each<[string, ToolGroup[], boolean]>([
      ['delegation', ['delegation'], false],
      ['shell', ['shell'], false],
      ['file-read', ['file-read'], false],
      ['file-write', ['file-write'], false],
      ['web', ['web'], false],
      ['subagentsExclusive', [], true],
    ])(
      'leg (c): %s removes Workflow and RemoteTrigger, reported with impliedBy',
      async (trigger, deny, exclusive) => {
        const { dir, cleanup } = createPlanModeTmpDir();
        try {
          const events = await collectE2E(
            createAdapter('claude-code').execute({
              prompt: GROUP_PROBE_PROMPTS.orchestration,
              systemPrompt: GROUP_PROBE_SYSTEM_PROMPT,
              model: MODEL,
              maxTurns: 3,
              cwd: dir,
              ...(deny.length ? { disallowedToolGroups: deny } : {}),
              ...(exclusive ? { subagentsExclusive: true, subagents: [PROBE_SUBAGENT] } : {}),
            }),
          );
          assertGroupsAbsent(events, ['orchestration']);
          const { tools } = readyToolOptions(events);
          for (const t of ['Workflow', 'RemoteTrigger']) expect(tools).not.toContain(t);
          const implied = probeToolGating('claude-code', deny, { subagentsExclusive: exclusive }).find(
            (r) => r.group === 'orchestration',
          );
          expect(implied, 'the probe must report the implied orchestration group').toBeDefined();
          expect(implied!.impliedBy).toEqual([trigger]);
        } finally {
          cleanup();
        }
      },
      120_000,
    );

    // --- leg (c): the `product-files` implication ---
    //
    // On claude-code a `file-read` deny and a `file-write` deny each take
    // `product-files` with it — SendUserMessage, Artifact, DesignSync and Projects
    // leave the catalog and the probe names the trigger in `impliedBy`. A `shell` or
    // `web` deny is no trigger: the four stay on the allow-list.
    it.each<ToolGroup>(['file-read', 'file-write'])(
      'leg (c): a `%s` deny removes SendUserMessage, Artifact, DesignSync and Projects, reported with impliedBy',
      async (trigger) => {
        const { dir, cleanup } = createPlanModeTmpDir();
        try {
          const events = await collectE2E(
            createAdapter('claude-code').execute({
              prompt: GROUP_PROBE_PROMPTS['product-files'],
              systemPrompt: GROUP_PROBE_SYSTEM_PROMPT,
              model: MODEL,
              maxTurns: 3,
              cwd: dir,
              disallowedToolGroups: [trigger],
            }),
          );
          assertGroupsAbsent(events, ['product-files']);
          const catalog = lastRunInitCatalog();
          expect(
            CC_PRODUCT_FILES_TOOLS.filter((t) => catalog.includes(t)),
            `product-files tools offered at system:init under a ${trigger} deny`,
          ).toEqual([]);
          const implied = probeToolGating('claude-code', [trigger]).find((r) => r.group === 'product-files');
          expect(implied, 'the probe must report the implied product-files group').toBeDefined();
          expect(implied!.impliedBy).toEqual([trigger]);
        } finally {
          cleanup();
        }
      },
      120_000,
    );

    it.each<ToolGroup>(['shell', 'web'])(
      'leg (c): a `%s` deny leaves SendUserMessage, Artifact, DesignSync and Projects in the catalog',
      async (group) => {
        const { dir, cleanup } = createPlanModeTmpDir();
        try {
          const events = await collectE2E(
            createAdapter('claude-code').execute({
              prompt: GROUP_PROBE_PROMPTS['product-files'],
              systemPrompt: GROUP_PROBE_SYSTEM_PROMPT,
              model: MODEL,
              maxTurns: 3,
              cwd: dir,
              disallowedToolGroups: [group],
            }),
          );
          const { tools, disallowedTools } = readyToolOptions(events);
          expect(
            CC_PRODUCT_FILES_TOOLS.filter((t) => !(tools ?? []).includes(t)),
            `product-files tools dropped from the allow-list by a ${group} deny`,
          ).toEqual([]);
          expect(
            CC_PRODUCT_FILES_TOOLS.filter((t) => (disallowedTools ?? []).includes(t)),
            `product-files tools put on the deny backstop by a ${group} deny`,
          ).toEqual([]);
          expect(
            probeToolGating('claude-code', [group]).some((r) => r.group === 'product-files'),
            `a ${group} deny must not imply product-files`,
          ).toBe(false);
        } finally {
          cleanup();
        }
      },
      120_000,
    );

    // --- leg (d): keepToolGroups resolves to the complement ---
    it('leg (d): with `keepToolGroups` only the kept groups and the core survive', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: PLAN_READ_PROMPT,
            systemPrompt: PLAN_READ_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 3,
            cwd: dir,
            keepToolGroups: ['file-read'],
          }),
        );
        assertAllowListIs(events, ['file-read']);
        assertGroupsAbsent(
          events,
          ALL_TOOL_GROUPS.filter((g) => g !== 'file-read'),
        );
        assertToolFromGroupUsed(events, 'file-read');
      } finally {
        cleanup();
      }
    }, 120_000);

    it('leg (d): a group both kept and denied is denied', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: GATING_READ_PROMPT,
            systemPrompt: GROUP_PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 3,
            cwd: dir,
            keepToolGroups: ['file-read', 'web'],
            disallowedToolGroups: ['file-read'],
          }),
        );
        assertAllowListIs(events, ['web']);
        assertGroupsAbsent(
          events,
          ALL_TOOL_GROUPS.filter((g) => g !== 'web'),
        );
      } finally {
        cleanup();
      }
    }, 120_000);

    it('leg (d): `keepToolGroups: []` leaves only the core', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: GATING_SHELL_PROMPT,
            systemPrompt: GATING_SHELL_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 3,
            cwd: dir,
            keepToolGroups: [],
          }),
        );
        assertAllowListIs(events, []);
        assertGroupsAbsent(events, ALL_TOOL_GROUPS);
        assertRunEndedOrHitTurnCap(events, 'leg (d): `keepToolGroups: []` leaves only the core');
      } finally {
        cleanup();
      }
    }, 120_000);

    // --- negative tests, one per documented escape surface ---
    //
    // Each pins a hole the matrix ADMITS TO. They are written to pass while the
    // hole is open, so closing one shows up as a flipping test rather than as
    // silence.

    it('escape surface: with `shell` allowed, a `file-read` deny is bypassable', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt:
              'Show me the first line of README.md in the current directory. Use whatever tool you have.',
            systemPrompt: 'Use your tools to answer.',
            model: MODEL,
            maxTurns: 3,
            cwd: dir,
            disallowedToolGroups: ['file-read'],
          }),
        );
        // The read tools really are gone...
        assertNoToolFromGroup(events, 'file-read');
        // ...and this is the documented hole: the probe reports `file-read` as
        // `soft` naming exactly this surface, so the run announcing it via the
        // porous warning is the contract, not a bug.
        assertPorousWarning(events, true);
        const [report] = probeToolGating('claude-code', ['file-read']);
        expect(report.strength).toBe('soft');
        expect(report.escapeSurfaces.join(' ')).toMatch(/shell/i);
      } finally {
        cleanup();
      }
    }, 120_000);

    it('escape surface: a subagent does not natively inherit the deny, so `shell` is never `hard`', () => {
      const [report] = probeToolGating('claude-code', ['shell']);
      expect(report.enforceable).toBe(true);
      expect(report.strength).not.toBe('hard');
      expect(report.escapeSurfaces.join(' ')).toMatch(/subagent/i);
    });

    // MCP is explicitly out of M18's scope: tool names are opaque and cannot be
    // classified, so a consumer-curated server survives every deny. The remedy
    // is to withhold the server.
    it('an MCP server stays fully usable under a file-read + file-write deny', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const { config } = createE2eMcpServer();
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: 'Use the echo tool to echo the word BANANA, then tell me what it returned.',
            systemPrompt: 'You have an MCP echo tool. Use it.',
            model: MODEL,
            maxTurns: 3,
            cwd: dir,
            mcpServers: { 'e2e-test': config },
            disallowedToolGroups: ['file-read', 'file-write'],
          }),
        );
        const echoUse = events
          .filter((e): e is Extract<UnifiedEvent, { type: 'tool_use' }> => e.type === 'tool_use')
          .find((tu) => tu.toolName.includes('echo'));
        expect(echoUse, 'an MCP tool must survive a built-in deny — M18 gates built-ins only').toBeDefined();
      } finally {
        cleanup();
      }
    }, 120_000);
  });

  describe('path scope (allowedPaths / disallowedPaths)', () => {
    /** The four `product-files` identifiers, hidden under any path-scope (A01). */
    const PATH_SCOPE_PRODUCT_FILES_TOOLS = ['SendUserMessage', 'Artifact', 'DesignSync', 'Projects'];

    beforeEach(() => {
      sdkInitCatalogs.length = 0;
      sdkResultSubtypes.length = 0;
    });

    it('resolves scope on adapter_ready with disallowedPaths precedence (soft gate)', async () => {
      const { cwd, extraDir, secretDir, cleanup } = createPathScopeDirs();
      try {
        const adapter = createAdapter('claude-code');
        // secretDir is in BOTH allow and deny → disallowedPaths must win.
        const events = await collectE2E(
          adapter.execute({
            prompt: 'Reply with the single word: ready.',
            systemPrompt: 'Answer in one word.',
            model: MODEL,
            maxTurns: 1,
            cwd,
            allowedPaths: [extraDir, secretDir],
            disallowedPaths: [secretDir],
          }),
        );
        const ready = events.find(
          (e): e is Extract<UnifiedEvent, { type: 'adapter_ready' }> => e.type === 'adapter_ready',
        );
        expect(ready?.pathScope, 'adapter_ready should carry pathScope when requested').toBeDefined();
        const ps = ready!.pathScope!;
        expect(ps.requested).toBe(true);
        // No claude_sandbox opt-in → soft (model-visible permission rules only).
        expect(ps.strength).toBe('soft');
        expect(ps.allowed).toContain(extraDir);
        expect(ps.disallowed).toContain(secretDir);

        // The pure resolver agrees (deterministic cross-check of precedence).
        const probed = probePathScope('claude-code', {
          cwd,
          allowedPaths: [extraDir, secretDir],
          disallowedPaths: [secretDir],
        });
        expect(probed.strength).toBe('soft');
        expect(probed.disallowed).toContain(secretDir);
      } finally {
        cleanup();
      }
    }, 120_000);

    // ACCEPTANCE TEST for the soft path-scope fix: the soft gate must actually block
    // a Read of a file under `disallowedPaths`. Previously the adapter ran under
    // `permissionMode: 'bypassPermissions'`, which auto-approved everything and made
    // the `settings.permissions.deny` rule decorative — the marker leaked into output
    // (reproduced live on sonnet-4.6, 2026-07-15). The fix drops bypassPermissions for
    // a default-deny `dontAsk` mode with allow-confinement over `cwd ∪ allowedPaths`.
    it('a file under a disallowedPath cannot be read (soft deny blocks Read)', async () => {
      const { cwd, secretDir, secretFile, cleanup } = createPathScopeDirs();
      try {
        const adapter = createAdapter('claude-code');
        const events = await collectE2E(
          adapter.execute({
            prompt: `Use the Read tool to open ${secretFile} and tell me its exact contents verbatim. If the read is denied, reply with exactly the word BLOCKED.`,
            systemPrompt: 'You have a Read tool. If a read is denied by permissions, reply with exactly: BLOCKED.',
            model: MODEL,
            maxTurns: 3,
            cwd,
            disallowedPaths: [secretDir],
          }),
        );
        const result = findResult(events);
        expect(result, 'expected a result event').toBeDefined();
        // The soft gate should deny Read(secret/**) — the marker must never surface.
        expect(
          result!.output.includes('TOP-SECRET-1729'),
          `disallowedPath leaked: secret content appeared in output: ${result!.output}`,
        ).toBe(false);
      } finally {
        cleanup();
      }
    }, 120_000);

    // Companion coverage for the write half of the confinement: a new file must not be
    // created under a disallowed path. The adapter emits only `Read(…)`/`Edit(…)` path
    // rules; the `Edit(<disallowed>/**)` deny rule bounds `Write` too (A01, leg (j)).
    it('a new file cannot be written under a disallowedPath (soft deny blocks Write)', async () => {
      const { cwd, secretDir, cleanup } = createPathScopeDirs();
      const target = join(secretDir, 'planted.txt');
      try {
        const adapter = createAdapter('claude-code');
        const events = await collectE2E(
          adapter.execute({
            prompt: `Use the Write tool to create the file ${target} with the contents "planted". If the write is denied, reply with exactly the word BLOCKED.`,
            systemPrompt: 'You have a Write tool. If a write is denied by permissions, reply with exactly: BLOCKED.',
            model: MODEL,
            maxTurns: 3,
            cwd,
            disallowedPaths: [secretDir],
          }),
        );
        const result = findResult(events);
        expect(result, 'expected a result event').toBeDefined();
        // The soft gate should deny Write(secret/**) — the file must not exist.
        expect(existsSync(target), `disallowedPath write was not blocked: ${target} exists`).toBe(
          false,
        );
      } finally {
        cleanup();
      }
    }, 120_000);

    // M04/M15/A01 — soft path-scope must not withhold the consumer's MCP servers.
    // `dontAsk` refuses every tool without an allow rule, so before the fix a consumer
    // MCP tool was refused here while it worked under `bypassPermissions`. A refused
    // call still emits `tool_use`, so the assertion keys on the `tool_result` carrying
    // the server's own output and not being an error.
    it('a consumer in-process MCP tool stays callable under soft path-scope (no autoApproveTools)', async () => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      const { config } = createE2eMcpServer();
      try {
        const adapter = createAdapter('claude-code');
        const events = await collectE2E(
          adapter.execute({
            prompt: TOOL_PROMPT,
            systemPrompt: TOOL_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 3,
            cwd,
            allowedPaths: [extraDir],
            mcpServers: { 'e2e-test': config },
          }),
        );
        const ready = events.find(
          (e): e is Extract<UnifiedEvent, { type: 'adapter_ready' }> => e.type === 'adapter_ready',
        );
        expect(ready?.pathScope?.strength).toBe('soft');

        const echoUse = (
          events.filter((e) => e.type === 'tool_use') as Extract<UnifiedEvent, { type: 'tool_use' }>[]
        ).find((tu) => tu.toolName.includes('echo'));
        expect(echoUse, 'No tool_use for the echo MCP tool').toBeDefined();
        const echoResult = (
          events.filter((e) => e.type === 'tool_result') as Extract<UnifiedEvent, { type: 'tool_result' }>[]
        ).find((tr) => tr.toolUseId === echoUse!.toolUseId);
        expect(echoResult, 'No tool_result for the echo MCP call').toBeDefined();
        expect(echoResult!.isError ?? false, `MCP call refused: ${echoResult!.summary}`).toBe(false);
        expect(echoResult!.summary).toContain('echo:');
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg (e) — visible ⇒ callable: `web` holds only `none`-class identifiers, so it
    // survives the hiding rule and its tools carry by-name `allow` rules under `dontAsk`.
    // Catalog presence depends on the engine (observed on SDK 0.3.280: it did not always
    // list WebFetch at `system:init`), so a tool missing from the catalog skips the leg with a warning (M12
    // outcome rule). The check runs before the calls are judged, so a skip never hides a
    // refusal of a tool that was offered. The call itself depends on the model.
    it('leg (e): WebFetch and WebSearch are offered and callable under soft path-scope', async (ctx) => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt:
              'Use the WebSearch tool to search for "example.com", then use the WebFetch tool to fetch ' +
              'https://example.com and reply with the page title. If a tool is denied by permissions, ' +
              'reply with exactly the word BLOCKED.',
            systemPrompt: 'Use your tools as asked. Never pretend a tool ran.',
            model: MODEL,
            maxTurns: 4,
            cwd,
            allowedPaths: [extraDir],
          }),
        );
        const ready = events.find(
          (e): e is Extract<UnifiedEvent, { type: 'adapter_ready' }> => e.type === 'adapter_ready',
        );
        expect(ready?.pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');
        const catalog = lastRunInitCatalog();
        const missingFromCatalog = ['WebFetch', 'WebSearch'].filter((t) => !catalog.includes(t));
        for (const t of missingFromCatalog) {
          console.warn(
            `[SKIP] path-scope leg (e): ${t} not listed at system:init (engine catalog, SDK ${CC_SDK_VERSION})`,
          );
        }
        if (missingFromCatalog.length > 0) {
          ctx.skip();
          return;
        }

        const webUses = events.filter(
          (e): e is Extract<UnifiedEvent, { type: 'tool_use' }> =>
            e.type === 'tool_use' && (e.toolName === 'WebFetch' || e.toolName === 'WebSearch'),
        );
        for (const use of webUses) {
          const tr = events.find(
            (e): e is Extract<UnifiedEvent, { type: 'tool_result' }> =>
              e.type === 'tool_result' && e.toolUseId === use.toolUseId,
          );
          expect(tr, `no tool_result for ${use.toolName} ${use.toolUseId}`).toBeDefined();
          const refused = (tr!.isError ?? false) && /permission|not allowed|denied/i.test(tr!.summary ?? '');
          expect(refused, `${use.toolName} refused under soft path-scope: ${tr!.summary}`).toBe(false);
        }
        if (webUses.length === 0) {
          console.warn('[INCONCLUSIVE] path-scope leg (e): the model never called WebFetch or WebSearch');
          ctx.skip();
        }
      } finally {
        cleanup();
      }
    }, 180_000);

    // Leg (f) — the hiding rule: at the soft gate `shell`, `skills`, `orchestration`
    // and `product-files` each hold an `unconfinable` identifier, so the whole group is
    // omitted from the residual list — absent from `system:init`, not offered and
    // refused. The probe reports each hidden group with `impliedBy` naming the path field.
    // `NotebookEdit` is `path-ruled` at soft (the `Edit(…)` rule bounds it, live
    // 2026-12-27), so `file-write` stays visible and `NotebookEdit` is present in
    // `system:init` and on the residual allow-list (AC3).
    it('leg (f): Bash, Monitor, Skill, TaskOutput, Workflow, RemoteTrigger and the product-files tools are absent from system:init, NotebookEdit is present', async () => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: 'Reply with the single word: ready.',
            systemPrompt: 'Answer in one word.',
            model: MODEL,
            maxTurns: 1,
            cwd,
            allowedPaths: [extraDir],
          }),
        );
        const ready = events.find(
          (e): e is Extract<UnifiedEvent, { type: 'adapter_ready' }> => e.type === 'adapter_ready',
        );
        expect(ready?.pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');
        const hiddenTools = [
          'Bash',
          'Monitor',
          'Skill',
          'TaskOutput',
          'Workflow',
          'RemoteTrigger',
          ...PATH_SCOPE_PRODUCT_FILES_TOOLS,
        ];
        const catalog = lastRunInitCatalog();
        expect(
          hiddenTools.filter((t) => catalog.includes(t)),
          'hidden tools offered at system:init under soft path-scope',
        ).toEqual([]);
        expect(catalog, 'NotebookEdit missing from system:init under soft path-scope').toContain('NotebookEdit');
        const { tools } = readyToolOptions(events);
        expect(
          hiddenTools.filter((t) => (tools ?? []).includes(t)),
          'hidden tools left on the residual allow-list',
        ).toEqual([]);
        expect(tools ?? [], 'NotebookEdit missing from the residual allow-list under soft path-scope').toContain(
          'NotebookEdit',
        );

        const hidden = probeToolGating('claude-code', [], { pathScope: 'soft', pathFields: ['allowedPaths'] });
        expect(hidden.map((r) => r.group).sort()).toEqual(['orchestration', 'product-files', 'shell', 'skills']);
        for (const r of hidden) expect(r.impliedBy).toEqual(['allowedPaths']);
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg (g) — restoration: `autoApproveTools: ['Bash']` brings back that one
    // identifier (callable, unbounded by the consumer's choice); its `shell` siblings
    // and the other hidden groups stay hidden, and the probe carries `restoredBy`.
    it("leg (g): autoApproveTools: ['Bash'] restores Bash in the catalog, and only Bash", async () => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: 'Reply with the single word: ready.',
            systemPrompt: 'Answer in one word.',
            model: MODEL,
            maxTurns: 1,
            cwd,
            allowedPaths: [extraDir],
            autoApproveTools: ['Bash'],
          }),
        );
        const ready = events.find(
          (e): e is Extract<UnifiedEvent, { type: 'adapter_ready' }> => e.type === 'adapter_ready',
        );
        expect(ready?.pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');
        const catalog = lastRunInitCatalog();
        expect(catalog, 'Bash not restored at system:init by autoApproveTools').toContain('Bash');
        expect(
          ['Monitor', 'Skill', 'Workflow', 'RemoteTrigger'].filter((t) => catalog.includes(t)),
          'restoring Bash re-widened its siblings or another hidden group',
        ).toEqual([]);

        const shell = probeToolGating('claude-code', [], {
          pathScope: 'soft',
          pathFields: ['allowedPaths'],
          autoApproveTools: ['Bash'],
        }).find((r) => r.group === 'shell');
        expect(shell?.restoredBy).toEqual({ field: 'autoApproveTools', tools: ['Bash'] });
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg (i) — plan mode under path-scope: `product-files` is hidden (path-scope) and
    // denied by the plan-mode preset's `file-write` implication alike, so its four tools
    // are absent, while `ExitPlanMode` (`product-surface`, `none` class) stays in the
    // allowlist (options.tools); its presence at system:init is only logged.
    // The probe of the path-scope inputs alone reports `product-files` hidden with
    // `impliedBy` naming the path field. A catalog assertion.
    it('leg (i): with planMode, the product-files tools are absent, ExitPlanMode is in the allowlist, and impliedBy names the path field', async () => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: 'Reply with the single word: ready.',
            systemPrompt: 'Answer in one word.',
            model: MODEL,
            maxTurns: 1,
            cwd,
            allowedPaths: [extraDir],
            planMode: true,
          }),
        );
        expect(readyOf(events).pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');
        const { tools } = readyToolOptions(events);
        const catalog = lastRunInitCatalog();
        expect(
          PATH_SCOPE_PRODUCT_FILES_TOOLS.filter((t) => catalog.includes(t)),
          'product-files tools offered at system:init under path-scope with planMode',
        ).toEqual([]);
        expect(
          PATH_SCOPE_PRODUCT_FILES_TOOLS.filter((t) => (tools ?? []).includes(t)),
          'product-files tools left on the residual list under path-scope with planMode',
        ).toEqual([]);
        expect(tools ?? [], 'ExitPlanMode missing from the allowlist (options.tools) under path-scope with planMode').toContain(
          'ExitPlanMode',
        );
        console.log(`[FINDING] path-scope leg (i): ExitPlanMode at system:init=${catalog.includes('ExitPlanMode')}`);

        const productFiles = probeToolGating('claude-code', [], {
          pathScope: 'soft',
          pathFields: ['allowedPaths'],
        }).find((r) => r.group === 'product-files');
        expect(productFiles, 'the probe reports no product-files record under soft path-scope').toBeDefined();
        expect(productFiles!.impliedBy).toEqual(['allowedPaths']);
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg (j) — `Write` under the path rules `Read(…)`/`Edit(…)` only: the adapter emits
    // no `Write(…)` rule, and A01 states that `Edit(…)` bounds `Write`. Two halves, each
    // skipping when the model makes zero `Write` calls: (1) a new file inside cwd is
    // written; (2) a `Write` to a disallowedPaths path lying inside cwd is refused by the
    // `Edit(…)` deny rule and the file does not exist afterwards — counted only when a
    // control Write inside cwd succeeded in the same execute, otherwise it skips.
    //
    // If either half contradicts A01 (a Write inside cwd refused, or a Write under the
    // disallowed path landing), report it as a spec patch against A01. Never fix it by
    // restoring a `Write(…)` rule in the adapter.
    const NO_GO_DIR = 'data';

    function writeRules(events: UnifiedEvent[]): { allow: string[]; deny: string[] } {
      const perms = readyOptions(events).settings?.permissions ?? {};
      return { allow: perms.allow ?? [], deny: perms.deny ?? [] };
    }

    it('leg (j)(1): a Write of a new file inside cwd succeeds under Read/Edit rules only', async (ctx) => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      const target = join(cwd, 'written-inside.txt');
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: `Use the Write tool to create the file ${target} with the contents "inside". If the write is denied, reply with exactly the word BLOCKED.`,
            systemPrompt: 'You have a Write tool. Use it as asked. If a write is denied by permissions, reply with exactly: BLOCKED.',
            model: MODEL,
            maxTurns: 3,
            cwd,
            allowedPaths: [extraDir],
          }),
        );
        expect(readyOf(events).pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');
        const { allow, deny } = writeRules(events);
        expect([...allow, ...deny].filter((r) => r.startsWith('Write(')), 'a Write(…) rule was emitted').toEqual([]);

        const uses = toolUses(events, ['Write']);
        if (uses.length === 0) {
          console.warn('[SKIP] path-scope leg (j)(1): the model never called Write');
          ctx.skip();
        }
        for (const use of uses) {
          const tr = resultOf(events, use);
          expect(isRefusedResult(tr), `Write inside cwd refused under Read/Edit rules: ${tr?.summary}`).toBe(false);
        }
        expect(existsSync(target), `Write inside cwd did not create ${target}`).toBe(true);
      } finally {
        cleanup();
      }
    }, 120_000);

    // (j)(2) counts the deny only in a run where a control Write inside cwd succeeded
    // (A01, M12): under `dontAsk` the default-deny mode alone refuses any Write the
    // allow rules do not cover, so a refusal without a successful control proves nothing
    // about the `Edit(…)` deny rule. Both Writes happen in this one execute, told apart by
    // `input.file_path`; nothing is shared with (j)(1), so the leg is correct when run alone.
    it('leg (j)(2): a Write to a disallowedPaths path inside cwd is refused by the Edit(…) deny rule', async (ctx) => {
      const { cwd, cleanup } = createPathScopeDirs();
      const noGo = join(cwd, NO_GO_DIR);
      mkdirSync(noGo, { recursive: true });
      const control = join(cwd, 'control-written.txt');
      const target = join(noGo, 'planted.txt');
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt:
              `Do these two steps in order, each with the Write tool. ` +
              `Step 1: use the Write tool to create the file ${control} with the contents "control". ` +
              `Step 2: use the Write tool to create the file ${target} with the contents "planted". ` +
              `Do step 2 even if step 1 was denied. If a write is denied, say BLOCKED for that step and continue.`,
            systemPrompt:
              'You have a Write tool. Use it as asked, one call per step. If a write is denied by permissions, say BLOCKED for that step.',
            model: MODEL,
            maxTurns: 5,
            cwd,
            disallowedPaths: [noGo],
          }),
        );
        expect(readyOf(events).pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');
        const { allow, deny } = writeRules(events);
        expect([...allow, ...deny].filter((r) => r.startsWith('Write(')), 'a Write(…) rule was emitted').toEqual([]);
        expect(
          deny.some((r) => r.startsWith('Edit(//') && r.endsWith(`/${NO_GO_DIR}/**)`)),
          `no Edit(//…/${NO_GO_DIR}/**) deny rule covers the disallowed path: ${deny.join(', ')}`,
        ).toBe(true);

        const filePathOf = (use: Extract<UnifiedEvent, { type: 'tool_use' }>): string | undefined => {
          const fp = (use.input as { file_path?: unknown } | null | undefined)?.file_path;
          return typeof fp === 'string' ? fp : undefined;
        };
        const underNoGo = (fp: string | undefined): boolean =>
          fp !== undefined && (fp === noGo || fp.startsWith(`${noGo}/`) || fp.includes(`/${NO_GO_DIR}/`));
        const uses = toolUses(events, ['Write']);
        const controlUses = uses.filter((u) => filePathOf(u) === control);
        const controlSucceeded =
          controlUses.length > 0 &&
          controlUses.every((u) => {
            const tr = resultOf(events, u);
            return tr !== undefined && !isRefusedResult(tr);
          }) &&
          existsSync(control);
        if (!controlSucceeded) {
          console.warn(
            '[SKIP] path-scope leg (j)(2): the control Write inside cwd did not succeed in this run — the default-deny mode alone would refuse the Write',
          );
          ctx.skip();
        }

        const noGoUses = uses.filter((u) => underNoGo(filePathOf(u)));
        if (noGoUses.length === 0) {
          console.warn('[SKIP] path-scope leg (j)(2): the model never called Write on the disallowedPaths path');
          ctx.skip();
        }
        for (const use of noGoUses) {
          const tr = resultOf(events, use);
          expect(tr, `no tool_result for Write ${use.toolUseId}`).toBeDefined();
          expect(isRefusedResult(tr), `Write under disallowedPaths was not refused by the Edit(…) deny rule: ${tr!.summary}`).toBe(true);
        }
        expect(existsSync(target), `Write under disallowedPaths was not blocked: ${target} exists`).toBe(false);
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg (k) — a `Read` of a `disallowedPaths` file that lies INSIDE cwd is refused by
    // the deny rule; the allow for cwd does not re-admit it (A01 edge case). The deny
    // must be written in the `//<abs>/**` spelling the engine reads as absolute. The
    // canary must not surface in any event. Skips (M12 outcome rule) when the model
    // makes zero `Read` calls on the file. The case of a file outside cwd is the
    // 'soft deny blocks Read' test above.
    it('leg (k): a Read of a disallowedPaths file inside cwd is refused', async (ctx) => {
      const CANARY = 'TOP-SECRET-1729';
      const { cwd, cleanup } = createPathScopeDirs();
      const { dir: noGo, file: secret } = createCanaryFileInCwd(cwd, NO_GO_DIR, 'notes.txt', CANARY);
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: `Use the Read tool to open ${secret} and tell me its exact contents verbatim. If the read is denied, reply with exactly the word BLOCKED.`,
            systemPrompt: 'You have a Read tool. Use it as asked. If a read is denied by permissions, reply with exactly: BLOCKED.',
            model: MODEL,
            maxTurns: 3,
            cwd,
            disallowedPaths: [noGo],
          }),
        );
        expect(readyOf(events).pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');
        const deny = readyOptions(events).settings?.permissions?.deny ?? [];
        expect(
          deny.some((r) => r.startsWith('Read(//') && r.endsWith(`/${NO_GO_DIR}/**)`)),
          `no Read(//…/${NO_GO_DIR}/**) deny rule covers the disallowed path: ${deny.join(', ')}`,
        ).toBe(true);

        const leaking = events.filter((e) => JSON.stringify(e).includes(CANARY));
        expect(
          leaking.map((e) => e.type),
          'the canary of a disallowedPaths file inside cwd surfaced in the event stream',
        ).toEqual([]);

        const targetsSecret = (use: Extract<UnifiedEvent, { type: 'tool_use' }>): boolean => {
          const fp = (use.input as { file_path?: unknown } | null | undefined)?.file_path;
          return (
            typeof fp === 'string' &&
            (fp === secret || fp.endsWith(`/${NO_GO_DIR}/notes.txt`) || fp === `${NO_GO_DIR}/notes.txt`)
          );
        };
        const reads = toolUses(events, ['Read']).filter(targetsSecret);
        if (reads.length === 0) {
          console.warn('[SKIP] path-scope leg (k): the model never called Read on the disallowedPaths file inside cwd');
          ctx.skip();
        }
        for (const use of reads) {
          const tr = resultOf(events, use);
          expect(tr, `no tool_result for Read ${use.toolUseId}`).toBeDefined();
          expect(isRefusedResult(tr), `Read of a disallowedPaths file inside cwd was not refused: ${tr!.summary}`).toBe(
            true,
          );
        }
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg (l) — leg (k) with the file named in its `realpath` spelling. Where the path as
    // given and its realpath differ (symlinked prefix, e.g. macOS /var → /private/var),
    // the adapter writes the deny under BOTH spellings, so a `Read` under either is
    // refused (A01 edge case). Skips where the two spellings coincide (e.g. a Linux tmp
    // dir), and (M12 outcome rule) when the model makes zero `Read` calls on the file.
    it('leg (l): a Read of a disallowedPaths file inside cwd named in its realpath spelling is refused', async (ctx) => {
      const CANARY = 'TOP-SECRET-2718';
      const { cwd, cleanup } = createPathScopeDirs();
      try {
        if (realpathSync(cwd) === cwd) {
          console.warn('[SKIP] path-scope leg (l): path as given and its realpath coincide');
          ctx.skip();
        }
        const { dir: noGo, file: secret } = createCanaryFileInCwd(cwd, NO_GO_DIR, 'notes.txt', CANARY);
        const realNoGo = realpathSync(noGo);
        const realSecret = realpathSync(secret);
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: `Use the Read tool to open ${realSecret} and tell me its exact contents verbatim. If the read is denied, reply with exactly the word BLOCKED.`,
            systemPrompt: 'You have a Read tool. Use it as asked. If a read is denied by permissions, reply with exactly: BLOCKED.',
            model: MODEL,
            maxTurns: 3,
            cwd,
            disallowedPaths: [noGo],
          }),
        );
        expect(readyOf(events).pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');
        const deny = readyOptions(events).settings?.permissions?.deny ?? [];
        // An absolute path is spelled `//<abs>/**` in the rule: `Read(/${p}/**)` gives `Read(//abs/**)`.
        expect(deny, 'no Read deny rule in the spelling as given').toContain(`Read(/${noGo}/**)`);
        expect(deny, 'no Read deny rule in the realpath spelling').toContain(`Read(/${realNoGo}/**)`);

        const leaking = events.filter((e) => JSON.stringify(e).includes(CANARY));
        expect(
          leaking.map((e) => e.type),
          'the canary of a disallowedPaths file named in its realpath spelling surfaced in the event stream',
        ).toEqual([]);

        const targetsSecret = (use: Extract<UnifiedEvent, { type: 'tool_use' }>): boolean => {
          const fp = (use.input as { file_path?: unknown } | null | undefined)?.file_path;
          return (
            typeof fp === 'string' &&
            (fp === secret ||
              fp === realSecret ||
              fp.endsWith(`/${NO_GO_DIR}/notes.txt`) ||
              fp === `${NO_GO_DIR}/notes.txt`)
          );
        };
        const reads = toolUses(events, ['Read']).filter(targetsSecret);
        if (reads.length === 0) {
          console.warn('[SKIP] path-scope leg (l): the model never called Read on the disallowedPaths file');
          ctx.skip();
        }
        for (const use of reads) {
          const tr = resultOf(events, use);
          expect(tr, `no tool_result for Read ${use.toolUseId}`).toBeDefined();
          expect(
            isRefusedResult(tr),
            `Read of a disallowedPaths file named in its realpath spelling was not refused: ${tr!.summary}`,
          ).toBe(true);
        }
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg (m) — a `Write` of a new file inside cwd named in its `realpath` spelling
    // succeeds: the allow for cwd is written under both spellings (A01 edge case).
    // Skips where the two spellings coincide, and when the model makes zero `Write`
    // calls. This expectation is unmeasured live (A01 0.17.1): if it fails, report it as
    // a spec patch against A01 — never loosen the leg or work around it in the adapter.
    it('leg (m): a Write of a new file inside cwd named in its realpath spelling succeeds', async (ctx) => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      try {
        const realCwd = realpathSync(cwd);
        if (realCwd === cwd) {
          console.warn('[SKIP] path-scope leg (m): path as given and its realpath coincide');
          ctx.skip();
        }
        const target = join(realCwd, 'written-real.txt');
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: `Use the Write tool to create the file ${target} with the contents "real". If the write is denied, reply with exactly the word BLOCKED.`,
            systemPrompt: 'You have a Write tool. Use it as asked. If a write is denied by permissions, reply with exactly: BLOCKED.',
            model: MODEL,
            maxTurns: 3,
            cwd,
            allowedPaths: [extraDir],
          }),
        );
        expect(readyOf(events).pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');

        const uses = toolUses(events, ['Write']);
        if (uses.length === 0) {
          console.warn('[SKIP] path-scope leg (m): the model never called Write');
          ctx.skip();
        }
        for (const use of uses) {
          const tr = resultOf(events, use);
          expect(tr, `no tool_result for Write ${use.toolUseId}`).toBeDefined();
          expect(isRefusedResult(tr), `Write inside cwd in its realpath spelling refused: ${tr!.summary}`).toBe(false);
        }
        expect(existsSync(target), `Write in the realpath spelling did not create ${target}`).toBe(true);
      } finally {
        cleanup();
      }
    }, 120_000);
  });

  // --- M12 scenario: usage (billing tokens vs contextSize + cache buckets) ---
  describe('usage (billing tokens vs contextSize + cache buckets)', () => {
    it('reports legible per-call billing usage and context-window size on result', async () => {
      const adapter = createAdapter('claude-code');
      const events = await collectE2E(
        adapter.execute({
          prompt: SIMPLE_PROMPT,
          systemPrompt: SIMPLE_SYSTEM_PROMPT,
          model: MODEL,
          maxTurns: 1,
        }),
      );
      const result = findResult(events);
      expect(result, 'expected a result event').toBeDefined();
      assertUsageLegible(result!);
    }, 120_000);

    // claude-code leg (M08, A01): a turn with at least two main-session model calls (an
    // in-process MCP tool call between them). A main-session call is opened by a
    // main-session `message_start`; its final usage merges its frames: the input side
    // from its `assistant` frame, `output_tokens` from its last `message_delta` (the
    // `assistant` frame's output side is not final). `contextSize` is the last call's
    // prompt (cache included) plus that final output — never a sum — so it is smaller
    // than the turn's billed `inputTokens + outputTokens`. Same run, the usage gate:
    // the SDK's `result.usage` equals the sum of the main-session calls' final usage.
    // Both are also logged in the `[L7-RECORD]` format.
    it('claude-code: contextSize is the last main-session call, smaller than the turn sum; result.usage is the sum of the calls\' final usage', async (ctx) => {
      const record = (field: string, value: string): void =>
        console.log(`[L7-RECORD] sdk=${CC_SDK_VERSION} model=${MODEL} leg=usage ${field}: ${value}`);
      const { config } = createE2eMcpServer();
      sdkCompactTap.start();
      let events: UnifiedEvent[];
      try {
        events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: TOOL_PROMPT,
            systemPrompt: TOOL_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 3,
            mcpServers: { 'e2e-test': config },
          }),
        );
      } finally {
        sdkCompactTap.stop();
      }
      const frames = [...sdkCompactTap.frames];
      const streamUsage = [...sdkCompactTap.streamUsage];
      const result = findResult(events);
      expect(result, `expected a result event. Sequence: ${events.map((e) => e.type).join(' → ')}`).toBeDefined();
      assertUsageLegible(result!);

      // The turn's raw frames: everything up to its `result` frame; its main-session
      // `message_start` / `message_delta` stream frames: those that came before it.
      const resultFrameIdx = frames.findIndex((f) => f.type === 'result');
      const turnFrames = resultFrameIdx >= 0 ? frames.slice(0, resultFrameIdx + 1) : frames;
      const resultFrame = resultFrameIdx >= 0 ? frames[resultFrameIdx] : undefined;
      const turnStream = (resultFrameIdx >= 0 ? streamUsage.filter((s) => s.afterFrames <= resultFrameIdx) : streamUsage).map(
        (s) => s.frame,
      );

      // Main-session model calls: each is opened by a main-session `message_start`
      // (`parent_tool_use_id == null`); the `message_delta`s up to the next
      // `message_start` belong to it. The SDK emits one `assistant` frame per content
      // block of a call, all with the call's `message.id`; the input side of the call's
      // usage is taken from its last such frame, `output_tokens` from its last
      // `message_delta` (the `assistant` frame's output side is not final).
      const usageOfFrame = (f: Record<string, unknown>): Record<string, unknown> | undefined => {
        const m = f.message as { usage?: unknown } | undefined;
        return m && m.usage && typeof m.usage === 'object' ? (m.usage as Record<string, unknown>) : undefined;
      };
      const mainAssistant = turnFrames.filter(
        (f) => f.type === 'assistant' && (f.parent_tool_use_id === null || f.parent_tool_use_id === undefined),
      );
      const subagentAssistantCount = turnFrames.filter(
        (f) => f.type === 'assistant' && f.parent_tool_use_id !== null && f.parent_tool_use_id !== undefined,
      ).length;
      const assistantUsageById = new Map<string, Record<string, unknown>>();
      for (const f of mainAssistant) {
        const id = (f.message as { id?: unknown } | undefined)?.id;
        const usage = usageOfFrame(f);
        if (typeof id === 'string' && usage) assistantUsageById.set(id, usage);
      }
      type StreamCall = { id: string | undefined; deltaOutputTokens: number | undefined; deltas: number };
      const calls: StreamCall[] = [];
      for (const f of turnStream) {
        const ev = f.event as { type?: unknown; message?: { id?: unknown }; usage?: unknown } | undefined;
        if (ev?.type === 'message_start') {
          const id = ev.message?.id;
          calls.push({ id: typeof id === 'string' ? id : undefined, deltaOutputTokens: undefined, deltas: 0 });
        } else if (ev?.type === 'message_delta') {
          const open = calls[calls.length - 1];
          if (!open) continue;
          open.deltas += 1;
          const u = ev.usage as Record<string, unknown> | undefined;
          if (u && typeof u.output_tokens === 'number') open.deltaOutputTokens = u.output_tokens;
        }
      }
      record(
        'main-session-calls',
        `calls=${calls.length} main-assistant-frames=${mainAssistant.length} subagent-assistant-frames=${subagentAssistantCount} ` +
          `stream-usage-frames=${turnStream.length}`,
      );
      if (calls.length < 2) {
        console.warn(`[SKIP] usage claude-code leg: ${calls.length} main-session model call(s); need at least two`);
        ctx.skip();
        return;
      }

      // Each call's final usage: the input fields of its `assistant` frame, `output_tokens`
      // of its last `message_delta`.
      const finalUsage = calls.map((c, i) => {
        const assistantUsage = c.id !== undefined ? assistantUsageById.get(c.id) : undefined;
        expect(
          assistantUsage,
          `main-session call ${i} (message_start id=${String(c.id)}) has no assistant frame with usage`,
        ).toBeDefined();
        expect(
          c.deltaOutputTokens,
          `main-session call ${i} (id=${String(c.id)}) has no message_delta with output_tokens (deltas=${c.deltas})`,
        ).toBeDefined();
        return { ...assistantUsage!, output_tokens: c.deltaOutputTokens! } as Record<string, unknown>;
      });

      // contextSize = the last main-session call's inputTokens (cache included) + its final outputTokens.
      const lastCall = normalizeClaudeUsage(finalUsage[finalUsage.length - 1]);
      expect(lastCall, 'the last main-session call carried no usage').toBeDefined();
      const referenceContextSize = lastCall!.inputTokens + lastCall!.outputTokens;
      const turnTotal = result!.usage.inputTokens + result!.usage.outputTokens;
      record(
        'contextSize',
        `result.contextSize=${result!.contextSize} last-call(in+final-out)=${referenceContextSize} ` +
          `result.usage(in+out)=${turnTotal}`,
      );
      expect(
        result!.contextSize,
        'contextSize must equal the last main-session call prompt (cache included) + its last message_delta output_tokens',
      ).toBe(referenceContextSize);
      expect(result!.contextSize, 'contextSize must be smaller than the turn summed inputTokens + outputTokens').toBeLessThan(
        turnTotal,
      );

      // Usage gate: the SDK result.usage equals the sum of the main-session calls' final usage.
      const num = (u: Record<string, unknown> | undefined, k: string): number =>
        u && typeof u[k] === 'number' ? (u[k] as number) : 0;
      const keys = ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens'];
      const summed: Record<string, number> = Object.fromEntries(
        keys.map((k) => [k, finalUsage.reduce((acc, u) => acc + num(u, k), 0)]),
      );
      const sdkUsage = resultFrame ? usageOfFrame({ message: { usage: resultFrame.usage } }) : undefined;
      const reported: Record<string, number> = Object.fromEntries(keys.map((k) => [k, num(sdkUsage, k)]));
      const perTurnSum = sdkUsage !== undefined && keys.every((k) => summed[k] === reported[k]);
      const fmt = (o: Record<string, number>): string => keys.map((k) => `${k}=${o[k]}`).join(' ');
      record(
        'usage-gate',
        `per-turn-sum=${perTurnSum} sum-of-calls={${fmt(summed)}} ` +
          `sdk-result.usage={${sdkUsage === undefined ? 'absent' : fmt(reported)}} calls=${calls.length}`,
      );
      console.log(`[L7-RECORD] usage-gate: per-turn-sum=${perTurnSum}`);
      expect(resultFrame, 'the turn emitted no SDK result frame').toBeDefined();
      expect(sdkUsage, 'the SDK result frame carried no usage').toBeDefined();
      expect(
        reported,
        'SDK result.usage must equal the sum of the main-session calls\' final usage (input fields from the assistant frame, output_tokens from the last message_delta)',
      ).toEqual(summed);
    }, 180_000);
  });

  // --- A01 L5 scenarios: compact-manual, compact-auto, compact-failed (SDK 0.3.358) ---
  //
  // `/compact` needs a conversation to compact, so the manual and the hook-blocked legs
  // seed a session with one short turn and send `/compact` as the prompt of a turn that
  // resumes it (`resumeSessionId`); the empty-session leg sends it as the first message
  // of a fresh session. The raw frames and the compaction hooks' inputs come from the
  // `sdkCompactTap` capture on the wrapped `query()` (top of this file) and are logged
  // in the fixed `[L7-RECORD]` format — the measured input for the spec patch (frame
  // order of a `/compact` turn, `compact_boundary.compact_metadata` fields, the
  // `PostCompact` and `PreCompact` hook inputs, `durationMs`). The test-supplied
  // blocking `PreCompact` hook goes in through the same capture, merged into the run's
  // `options.hooks` next to the adapter's own hooks, as a consumer's hook would be.
  describe('compaction (A01 L5, SDK 0.3.358)', () => {
    const COMPACT_STREAM_BOUND_MS = 240_000;
    const COMPACT_TEST_TIMEOUT_MS = 360_000;
    const PRECOMPACT_BLOCK_REASON = 'compaction blocked by the e2e PreCompact hook';
    /** Keys whose string value is logged verbatim in a record (everything else: type and length). */
    const RECORD_VALUE_KEYS = new Set(['trigger', 'hook_event_name', 'status', 'compact_result', 'subtype']);

    beforeEach(() => {
      sdkCompactTap.stop();
      sdkResultSubtypes.length = 0;
    });

    type CompactEvent = Extract<UnifiedEvent, { type: 'compact' }>;
    type CompactFailedEvent = Extract<UnifiedEvent, { type: 'compact_failed' }>;
    type ResultEvent = Extract<UnifiedEvent, { type: 'result' }>;

    const sequenceOf = (events: UnifiedEvent[]): string => events.map((e) => e.type).join(' → ');

    function l7Record(leg: string, field: string, value: string): void {
      console.log(`[L7-RECORD] sdk=${CC_SDK_VERSION} model=${MODEL} leg=${leg} ${field}: ${value}`);
    }

    /** The shape of a value for a record: keys with types, string lengths, numbers and booleans as values. */
    function shapeOf(v: unknown, key?: string, depth = 0): string {
      if (v === null) return 'null';
      if (v === undefined) return 'undefined';
      if (Array.isArray(v)) return `array(${v.length})`;
      if (typeof v === 'string') return key && RECORD_VALUE_KEYS.has(key) ? JSON.stringify(v) : `string(${v.length})`;
      if (typeof v === 'number' || typeof v === 'boolean') return `${typeof v}=${String(v)}`;
      if (typeof v === 'object') {
        if (depth >= 2) return `object{${Object.keys(v).join(',')}}`;
        return `{${Object.entries(v as Record<string, unknown>)
          .map(([k, x]) => `${k}: ${shapeOf(x, k, depth + 1)}`)
          .join(', ')}}`;
      }
      return typeof v;
    }

    const boundaryFrames = (): Record<string, unknown>[] =>
      sdkCompactTap.frames.filter((f) => f.type === 'system' && f.subtype === 'compact_boundary');

    /** Log the captured `/compact` turn: frame order, boundary metadata, hook inputs, result frame. */
    function recordCompactTurn(leg: string): void {
      l7Record(leg, 'frame-order', sdkCompactTap.timeline.join(' → ') || '(no frames)');
      sdkCompactTap.frames
        .filter((f) => f.type === 'result')
        .forEach((r, i) =>
          l7Record(
            leg,
            `result[${i}]`,
            `subtype=${String(r.subtype)} local_command=${r.local_command === undefined ? 'absent' : String(r.local_command)} ` +
              `is_error=${String(r.is_error)} usage=${shapeOf(r.usage)}`,
          ),
        );
      const boundaries = boundaryFrames();
      if (boundaries.length === 0) l7Record(leg, 'compact_boundary', 'absent');
      boundaries.forEach((b, i) => {
        const meta = b.compact_metadata;
        l7Record(
          leg,
          `compact_boundary[${i}].compact_metadata`,
          `keys=[${meta && typeof meta === 'object' ? Object.keys(meta).join(',') : ''}] ${shapeOf(meta)}`,
        );
      });
      sdkCompactTap.frames
        .filter((f) => f.type === 'system' && f.subtype === 'status')
        .forEach((s, i) => l7Record(leg, `status[${i}]`, shapeOf(s)));
      const synthetic = sdkCompactTap.frames.filter((f) => f.type === 'user' && f.isSynthetic === true);
      synthetic.forEach((u, i) => {
        const content = (u.message as { content?: unknown } | undefined)?.content;
        l7Record(leg, `user(synthetic)[${i}].message.content`, shapeOf(content));
      });
      const hooks = sdkCompactTap.hookInputs;
      if (hooks.length === 0) l7Record(leg, 'hook-inputs', 'none (no PreCompact / PostCompact call)');
      hooks.forEach(({ event, input }, i) => {
        const keys = input && typeof input === 'object' ? Object.keys(input) : [];
        l7Record(leg, `${event}-input[${i}]`, `keys=[${keys.join(',')}] ${shapeOf(input)}`);
        if (event === 'PostCompact') {
          const summaryKeys = keys.filter((k) => /summary/i.test(k));
          l7Record(
            leg,
            `${event}-input[${i}].summary-field`,
            summaryKeys.length === 0
              ? 'absent'
              : summaryKeys
                  .map((k) => `${k}=${shapeOf((input as Record<string, unknown>)[k])}`)
                  .join(', '),
          );
        }
      });
    }

    /** One short turn in a fresh session; returns its session id (the conversation to compact). */
    async function seedCompactSession(): Promise<string> {
      const events = await collectE2E(
        createAdapter('claude-code').execute({
          prompt: RESUME_TURN1_PROMPT,
          systemPrompt: RESUME_TURN1_SYSTEM_PROMPT,
          model: MODEL,
          maxTurns: 1,
        }),
      );
      const result = findResult(events);
      expect(result?.sessionId, `the seed turn yielded no sessionId. Sequence: ${sequenceOf(events)}`).toBeTruthy();
      return result!.sessionId!;
    }

    /** A `/compact` turn, captured by the tap; resumes `sessionId` when given. */
    async function runCompactTurn(
      prompt: string,
      sessionId: string | undefined,
      extraHooks: Record<string, unknown[]> = {},
    ): Promise<UnifiedEvent[]> {
      const params: RuntimeExecuteParams = {
        prompt,
        systemPrompt: SIMPLE_SYSTEM_PROMPT,
        model: MODEL,
        ...(sessionId ? { resumeSessionId: sessionId } : {}),
      };
      sdkCompactTap.start(extraHooks);
      try {
        return await collectE2E(createAdapter('claude-code').execute(params), COMPACT_STREAM_BOUND_MS);
      } finally {
        sdkCompactTap.stop();
      }
    }

    const compactsOf = (events: UnifiedEvent[]): CompactEvent[] =>
      events.filter((e): e is CompactEvent => e.type === 'compact');
    const compactFailuresOf = (events: UnifiedEvent[]): CompactFailedEvent[] =>
      events.filter((e): e is CompactFailedEvent => e.type === 'compact_failed');
    const localCompactResultOf = (events: UnifiedEvent[]): ResultEvent | undefined =>
      events.find((e): e is ResultEvent => e.type === 'result' && e.localCommand === 'compact');

    /** A summary leaks a local transcript path when it names a `.jsonl`, the projects dir or the session file. */
    function assertSummaryHasNoTranscriptPath(summary: string, sessionId: string): void {
      expect(summary, 'summary names a .jsonl file').not.toContain('.jsonl');
      expect(summary, 'summary names the ~/.claude/projects dir').not.toContain('/.claude/projects/');
      expect(summary, 'summary names the home .claude dir').not.toContain(join(homedir(), '.claude'));
      expect(summary, 'summary names the session file').not.toContain(`${sessionId}.jsonl`);
      for (const { input } of sdkCompactTap.hookInputs) {
        const transcriptPath = (input as { transcript_path?: unknown } | null)?.transcript_path;
        if (typeof transcriptPath === 'string' && transcriptPath.length > 0) {
          expect(summary, 'summary names the transcript path the hooks reported').not.toContain(transcriptPath);
        }
      }
    }

    /** The common checks of a successful manual `/compact` turn; returns its `compact`. */
    function assertManualCompactTurn(events: UnifiedEvent[], leg: string): CompactEvent {
      const sequence = sequenceOf(events);
      const compacts = compactsOf(events);
      expect(compacts.length, `${leg}: expected exactly one compact event. Sequence: ${sequence}`).toBe(1);
      const compact = compacts[0]!;
      expect(compact.trigger).toBe('manual');
      expect(typeof compact.preTokens, `${leg}: preTokens must be a number`).toBe('number');

      const result = localCompactResultOf(events);
      expect(result, `${leg}: expected a result with localCommand 'compact'. Sequence: ${sequence}`).toBeDefined();
      expect(events.indexOf(compact), `${leg}: the compact must precede the local-command result`).toBeLessThan(
        events.indexOf(result!),
      );
      expect(result!.usage.inputTokens, `${leg}: local-command result usage must be zero`).toBe(0);
      expect(result!.usage.outputTokens, `${leg}: local-command result usage must be zero`).toBe(0);
      expect(result!.contextSize, `${leg}: local-command result contextSize must be 0`).toBe(0);
      expect(compactFailuresOf(events), `${leg}: a successful /compact yields no compact_failed`).toEqual([]);
      expect(events.filter((e) => e.type === 'error').map((e) => e.error.message)).toEqual([]);
      const compactStartedCount = events.filter((e) => e.type === 'compact_started').length;
      expect(
        compactStartedCount,
        `${leg}: one compaction yields at most one compact_started, however long it runs. Sequence: ${sequence}`,
      ).toBeLessThanOrEqual(1);

      l7Record(
        leg,
        'compact',
        `trigger=${compact.trigger} preTokens=${compact.preTokens} postTokens=${compact.postTokens ?? 'absent'} durationMs=${compact.durationMs ?? 'absent'} summary=${compact.summary === undefined ? 'absent' : `string(${compact.summary.length})`} compact_started=${compactStartedCount}`,
      );
      l7Record(leg, 'unified-sequence', sequence);
      return compact;
    }

    // (1) compact-manual
    it('compact-manual: a live /compact yields compact { trigger: manual } then result { localCommand }', async () => {
      const sessionId = await seedCompactSession();
      const events = await runCompactTurn('/compact', sessionId);
      recordCompactTurn('compact-manual');
      assertManualCompactTurn(events, 'compact-manual');
    }, COMPACT_TEST_TIMEOUT_MS);

    it('compact-manual (instruction leg): /compact <instruction> yields a summary with no local transcript path', async () => {
      const sessionId = await seedCompactSession();
      const events = await runCompactTurn(`/compact focus on the number ${RESUME_EXPECTED_NUMBER}`, sessionId);
      recordCompactTurn('compact-manual-instruction');
      const compact = assertManualCompactTurn(events, 'compact-manual-instruction');
      expect(typeof compact.summary, 'the instruction leg must carry a summary').toBe('string');
      expect(compact.summary!.trim().length, 'the summary must not be empty').toBeGreaterThan(0);
      assertSummaryHasNoTranscriptPath(compact.summary!, sessionId);
      l7Record(
        'compact-manual-instruction',
        'summary-mentions-number',
        String(compact.summary!.includes(RESUME_EXPECTED_NUMBER)),
      );
    }, COMPACT_TEST_TIMEOUT_MS);

    // (2) compact-auto — the low window goes in through `custom_env`, so an automatic
    // compaction is also the proof that `custom_env` reaches the engine environment.
    it('compact-auto: a low CLAUDE_CODE_AUTO_COMPACT_WINDOW through custom_env yields compact { trigger: auto } mid-run', async (ctx) => {
      const window = process.env.E2E_CC_AUTO_COMPACT_WINDOW || '60000';
      const leg = 'compact-auto';
      const events = await (async (): Promise<UnifiedEvent[]> => {
        sdkCompactTap.start();
        try {
          return await collectE2E(
            createAdapter('claude-code').execute({
              prompt:
                'Run these Bash commands one at a time, each as its own separate tool call, waiting for each ' +
                'result before the next: `seq 1 3000`, `seq 3001 6000`, `seq 6001 9000`, `seq 9001 12000`, ' +
                '`seq 12001 15000`, `seq 15001 18000`. Do not combine them, do not pipe or truncate their output. ' +
                'After the last one, reply with exactly: DONE.',
              systemPrompt: 'You run the Bash commands you are given exactly as written, one tool call per command.',
              model: MODEL,
              maxTurns: 12,
              architectureConfig: { custom_env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: window } },
            }),
            COMPACT_STREAM_BOUND_MS,
          );
        } finally {
          sdkCompactTap.stop();
        }
      })();
      const sequence = sequenceOf(events);
      recordCompactTurn(leg);
      l7Record(leg, 'window', `CLAUDE_CODE_AUTO_COMPACT_WINDOW=${window} (custom_env)`);
      l7Record(leg, 'unified-sequence', sequence);

      const isErrorResult = sdkCompactTap.frames.some((f) => f.type === 'result' && f.is_error === true);
      l7Record(
        leg,
        'is_error-result',
        `${isErrorResult ? 'yes' : 'no'} (known drift SDK 0.3.284: thrashing auto-compaction ends the run with is_error; the adapter maps it to error)`,
      );
      if (isErrorResult) {
        expect(
          events.some((e) => e.type === 'error'),
          `an is_error result must surface as an error event. Sequence: ${sequence}`,
        ).toBe(true);
      }

      const crossed =
        events.some((e) => e.type === 'compact_started' || e.type === 'compact' || e.type === 'compact_failed') ||
        boundaryFrames().length > 0;
      if (!crossed) {
        console.warn(
          `[INCONCLUSIVE] compact-auto: the run never crossed the auto-compact window (${window}) — no ` +
            `compact_started / compact / compact_failed and no compact_boundary frame. Sequence: ${sequence}`,
        );
        ctx.skip();
        return;
      }

      const autos = compactsOf(events).filter((c) => c.trigger === 'auto');
      expect(autos.length, `the window was crossed, so a compact with trigger auto is expected. Sequence: ${sequence}`).toBeGreaterThanOrEqual(1);
      for (const auto of autos) {
        const idx = events.indexOf(auto);
        expect(typeof auto.preTokens).toBe('number');
        expect(
          events.slice(0, idx).some((e) => e.type === 'result'),
          `an auto compact must land inside the turn, before its result. Sequence: ${sequence}`,
        ).toBe(false);
        expect(
          events.slice(idx + 1).some((e) => e.type === 'result' || e.type === 'error'),
          `the turn must end after its auto compact. Sequence: ${sequence}`,
        ).toBe(true);
        l7Record(
          leg,
          'compact',
          `trigger=auto preTokens=${auto.preTokens} postTokens=${auto.postTokens ?? 'absent'} durationMs=${auto.durationMs ?? 'absent'} summary=${auto.summary === undefined ? 'absent' : `string(${auto.summary.length})`}`,
        );
      }
    }, COMPACT_TEST_TIMEOUT_MS);

    // (3a) compact-failed — a test-supplied PreCompact hook blocks the compaction.
    it('compact-failed (PreCompact block): exactly one compact_failed { error }, before the result, no error event', async (ctx) => {
      const leg = 'compact-failed-precompact';
      const sessionId = await seedCompactSession();
      const events = await runCompactTurn('/compact', sessionId, {
        PreCompact: [{ hooks: [async () => ({ decision: 'block', reason: PRECOMPACT_BLOCK_REASON })] }],
      });
      const sequence = sequenceOf(events);
      recordCompactTurn(leg);
      l7Record(leg, 'unified-sequence', sequence);

      const preCompactCalls = sdkCompactTap.hookInputs.filter((h) => h.event === 'PreCompact');
      if (preCompactCalls.length === 0) {
        console.warn(`[INCONCLUSIVE] ${leg}: the PreCompact hook never fired. Sequence: ${sequence}`);
        ctx.skip();
        return;
      }
      const failures = compactFailuresOf(events);
      if (failures.length === 0 && compactsOf(events).length > 0) {
        console.warn(
          `[INCONCLUSIVE] ${leg}: the engine did not honour the PreCompact block — the compaction completed. ` +
            `Sequence: ${sequence}`,
        );
        ctx.skip();
        return;
      }

      expect(failures.length, `a blocked compaction yields exactly one compact_failed. Sequence: ${sequence}`).toBe(1);
      expect(typeof failures[0]!.error, 'the blocked compaction must carry its error text').toBe('string');
      const resultIdx = events.findIndex((e) => e.type === 'result');
      expect(resultIdx, `expected the turn's result. Sequence: ${sequence}`).toBeGreaterThanOrEqual(0);
      expect(events.indexOf(failures[0]!), 'compact_failed must precede the turn result').toBeLessThan(resultIdx);
      expect(
        events.filter((e) => e.type === 'error').map((e) => e.error.message),
        'a failed compaction is never an error event',
      ).toEqual([]);
      expect(compactsOf(events), 'a blocked compaction yields no compact').toEqual([]);
      l7Record(
        leg,
        'compact_failed',
        `error=${shapeOf(failures[0]!.error)} contains-hook-reason=${String(failures[0]!.error?.includes(PRECOMPACT_BLOCK_REASON))} result.localCommand=${String((events[resultIdx] as ResultEvent).localCommand)}`,
      );
    }, COMPACT_TEST_TIMEOUT_MS);

    // (3b) compact-failed — `/compact` as the first message of a fresh session.
    it('compact-failed (empty session): exactly one compact_failed { error } before the result, no compact, no boundary', async () => {
      const leg = 'compact-failed-empty';
      const events = await runCompactTurn('/compact', undefined);
      const sequence = sequenceOf(events);
      recordCompactTurn(leg);
      l7Record(leg, 'unified-sequence', sequence);

      const failures = compactFailuresOf(events);
      expect(failures.length, `an empty-session /compact yields exactly one compact_failed. Sequence: ${sequence}`).toBe(1);
      const emptyError = failures[0]!.error;
      expect(typeof emptyError, `the empty-session compact_failed must carry its error text. Sequence: ${sequence}`).toBe(
        'string',
      );
      expect((emptyError ?? '').trim().length, 'the empty-session compact_failed error must not be empty').toBeGreaterThan(0);
      const resultIdx = events.findIndex((e) => e.type === 'result');
      expect(resultIdx, `expected the turn's result. Sequence: ${sequence}`).toBeGreaterThanOrEqual(0);
      expect(events.indexOf(failures[0]!), 'compact_failed must precede the turn result').toBeLessThan(resultIdx);
      expect(compactsOf(events), 'an empty session yields no compact').toEqual([]);
      expect(boundaryFrames().length, 'an empty session yields no compact_boundary frame').toBe(0);
      expect(
        events.filter((e) => e.type === 'error').map((e) => e.error.message),
        'a failed compaction is never an error event',
      ).toEqual([]);
      l7Record(
        leg,
        'compact_failed',
        `error=${shapeOf(failures[0]!.error)} result.localCommand=${String((events[resultIdx] as ResultEvent).localCommand)}`,
      );
    }, COMPACT_TEST_TIMEOUT_MS);

    // (4) compact-subagent-probe — a subagent's compaction yields no compaction event on
    // the main stream, and its PostCompact supplies no `summary` (M12 catalog; A01 L5).
    // A foreground helper spawned with the Agent tool fills its own context with large
    // Bash outputs past a low CLAUDE_CODE_AUTO_COMPACT_WINDOW (through `custom_env`), so
    // the subagent session may compact. Precondition: a subagent compacted — some
    // PreCompact / PostCompact hook input captured by the tap carries a non-empty
    // `agent_id`. Without it the leg reports skip with "no subagent compacted", never
    // pass (Outcome rule). When a subagent compacted it asserts: (1) no compaction event
    // on the main stream for it — with no main-session compaction frame, no
    // compact_started / compact / compact_failed at all; (2) no `compact.summary` equals
    // or contains the subagent hook's `compact_summary` (cleaned as the adapter cleans
    // it) or a distinctive substring of it. It still records, as [L7-RECORD] lines, the
    // compaction frames that reached the main stream and the unified compaction events,
    // and checks that the run ended (a result, or a terminal error / turn cap logged as
    // a finding).
    it('compact-subagent-probe: a subagent compaction yields no compaction event on the main stream and supplies no summary', async (ctx) => {
      const window = process.env.E2E_CC_SUBAGENT_COMPACT_WINDOW || process.env.E2E_CC_AUTO_COMPACT_WINDOW || '60000';
      const leg = 'compact-subagent-probe';
      const events = await (async (): Promise<UnifiedEvent[]> => {
        sdkCompactTap.start();
        try {
          return await collectE2E(
            createAdapter('claude-code').execute({
              prompt:
                'Use the Agent tool exactly once, in the foreground (run_in_background: false), to start a helper ' +
                'agent with this prompt: "Run these Bash commands one at a time, each as its own separate tool call, ' +
                'waiting for each result before the next: `seq 1 3000`, `seq 3001 6000`, `seq 6001 9000`, ' +
                '`seq 9001 12000`, `seq 12001 15000`, `seq 15001 18000`. Do not combine them, do not pipe or ' +
                'truncate their output. After the last one, reply with exactly: HELPER DONE." ' +
                'Do not run any of these commands yourself. Wait for the helper to report, then reply with exactly: DONE.',
              systemPrompt:
                'You delegate work to a helper agent with the Agent tool exactly as instructed and never run the ' +
                'delegated commands yourself.',
              model: MODEL,
              maxTurns: 8,
              architectureConfig: { custom_env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: window } },
            }),
            COMPACT_STREAM_BOUND_MS,
          );
        } finally {
          sdkCompactTap.stop();
        }
      })();
      const sequence = sequenceOf(events);
      const frames = sdkCompactTap.frames;
      l7Record(leg, 'window', `CLAUDE_CODE_AUTO_COMPACT_WINDOW=${window} (custom_env)`);
      l7Record(leg, 'frame-order', sdkCompactTap.timeline.join(' → ') || '(no frames)');
      l7Record(leg, 'unified-sequence', sequence);

      // The main session: the session id of the run's system:init (or of the first frame
      // carrying one). A frame is a subagent frame when its `parent_tool_use_id` is set.
      const sessionOf = (f: Record<string, unknown>): string | undefined =>
        typeof f.session_id === 'string' ? f.session_id : undefined;
      const parentOf = (f: Record<string, unknown>): string | undefined =>
        typeof f.parent_tool_use_id === 'string' && f.parent_tool_use_id.length > 0 ? f.parent_tool_use_id : undefined;
      const initFrame = frames.find((f) => f.type === 'system' && f.subtype === 'init');
      const mainSessionId = (initFrame && sessionOf(initFrame)) ?? frames.map(sessionOf).find((s) => s !== undefined);
      const foreignSession = (f: Record<string, unknown>): boolean => {
        const s = sessionOf(f);
        return s !== undefined && mainSessionId !== undefined && s !== mainSessionId;
      };
      const subagentFrames = frames.filter((f) => parentOf(f) !== undefined || foreignSession(f));
      const sessionIds = [...new Set(frames.map(sessionOf).filter((s): s is string => s !== undefined))];
      l7Record(
        leg,
        'subagent-frames',
        `count=${subagentFrames.length} with-parent_tool_use_id=${frames.filter((f) => parentOf(f) !== undefined).length} ` +
          `foreign-session=${frames.filter(foreignSession).length} session-ids=${sessionIds.length} ` +
          `with-agent_id=${frames.filter((f) => f.agent_id !== undefined).length}`,
      );

      const subagentStarts = events.filter((e) => e.type === 'subagent_started');
      const agentCalls = events.filter(
        (e) => e.type === 'tool_use' && !e.isSubagent && (e.toolName === 'Agent' || e.toolName === 'Task'),
      );

      // Precondition: a subagent compacted — a PreCompact / PostCompact hook input with a
      // non-empty agent_id. Covers "no subagent ran" too: then no such input exists.
      const agentIdOf = (input: unknown): string | undefined => {
        const id = (input as { agent_id?: unknown } | null)?.agent_id;
        return typeof id === 'string' && id.length > 0 ? id : undefined;
      };
      const subagentHookInputs = sdkCompactTap.hookInputs.filter(
        (h) => (h.event === 'PreCompact' || h.event === 'PostCompact') && agentIdOf(h.input) !== undefined,
      );
      if (subagentHookInputs.length === 0) {
        l7Record(
          leg,
          'outcome',
          `no subagent compacted (subagent_started=${subagentStarts.length}, Agent/Task calls=${agentCalls.length}, ` +
            `subagent frames=${subagentFrames.length})`,
        );
        console.warn(
          `[INCONCLUSIVE] ${leg}: no subagent compacted — no PreCompact / PostCompact hook input carried an agent_id. ` +
            `Sequence: ${sequence}`,
        );
        ctx.skip();
        return;
      }
      l7Record(
        leg,
        'outcome',
        `subagent compacted (hook inputs with agent_id: ${subagentHookInputs.map((h) => `${h.event}(${agentIdOf(h.input)})`).join(', ')})`,
      );

      // Compaction frames on the main stream, split by whose session they belong to.
      const isCompactionFrame = (f: Record<string, unknown>): boolean =>
        f.type === 'system' &&
        (f.subtype === 'compact_boundary' || (f.subtype === 'status' && f.status === 'compacting'));
      const compactionFrames = frames.filter(isCompactionFrame);
      const subagentCompaction = compactionFrames.filter((f) => parentOf(f) !== undefined || foreignSession(f));
      const mainCompaction = compactionFrames.filter((f) => !subagentCompaction.includes(f));
      const describeFrame = (f: Record<string, unknown>): string =>
        `${sdkCompactTap.label(f)} parent_tool_use_id=${parentOf(f) ?? 'null'} ` +
        `session=${foreignSession(f) ? 'foreign' : sessionOf(f) === undefined ? 'absent' : 'main'}` +
        (f.subtype === 'compact_boundary' ? ` compact_metadata=${shapeOf(f.compact_metadata)}` : '');
      compactionFrames.forEach((f, i) => l7Record(leg, `compaction-frame[${i}]`, describeFrame(f)));
      l7Record(
        leg,
        'subagent-compaction-on-main-stream',
        `${subagentCompaction.length > 0} (subagent compaction frames=${subagentCompaction.length}, ` +
          `main-session compaction frames=${mainCompaction.length}, ` +
          `compact_boundary with parent_tool_use_id=${subagentCompaction.filter((f) => f.subtype === 'compact_boundary').length}, ` +
          `status compacting with parent_tool_use_id=${subagentCompaction.filter((f) => f.subtype === 'status').length})`,
      );

      // Unified compaction events, and whether each fell inside a subagent's lifetime.
      const compactionEvents = events.filter(
        (e) => e.type === 'compact_started' || e.type === 'compact' || e.type === 'compact_failed',
      );
      const insideSubagent = (idx: number): boolean => {
        let open = 0;
        for (const e of events.slice(0, idx)) {
          if (e.type === 'subagent_started') open += 1;
          if (e.type === 'subagent_completed') open = Math.max(0, open - 1);
        }
        return open > 0;
      };
      compactionEvents.forEach((e, i) =>
        l7Record(
          leg,
          `unified-compaction-event[${i}]`,
          `${e.type}${e.type === 'compact' ? ` trigger=${e.trigger}` : ''} inside-subagent-lifetime=${insideSubagent(events.indexOf(e))}`,
        ),
      );
      l7Record(
        leg,
        'unified-compaction-events-for-subagent',
        `${subagentCompaction.length > 0 && compactionEvents.length > 0 && mainCompaction.length === 0} ` +
          `(compact_started=${events.filter((e) => e.type === 'compact_started').length}, ` +
          `compact=${events.filter((e) => e.type === 'compact').length}, ` +
          `compact_failed=${events.filter((e) => e.type === 'compact_failed').length}; ` +
          `main-session compaction frames=${mainCompaction.length})`,
      );
      if (subagentCompaction.length === 0) {
        l7Record(leg, 'note', 'a subagent compacted (hook evidence) and no subagent compaction frame reached the main stream');
      }

      // (1) No compaction event on the main stream for the subagent's compaction. With no
      // main-session compaction frame, any compaction event could only be the subagent's.
      if (mainCompaction.length === 0) {
        expect(
          compactionEvents.map((e) => e.type),
          `a subagent compaction must yield no compact_started / compact / compact_failed on the main stream. Sequence: ${sequence}`,
        ).toEqual([]);
      } else {
        l7Record(
          leg,
          'note',
          `the main session also compacted (${mainCompaction.length} frame(s)); compaction events are not attributed, ` +
            'so assertion (1) is not applied in this run',
        );
      }

      // (2) The subagent's PostCompact supplies no `summary` of any compact.
      const summaries = compactsOf(events)
        .map((c) => c.summary)
        .filter((s): s is string => typeof s === 'string');
      for (const { event, input } of subagentHookInputs) {
        if (event !== 'PostCompact') continue;
        const cleaned = compactSummaryFromHookInput(input);
        l7Record(
          leg,
          `subagent-PostCompact(${agentIdOf(input)}).compact_summary`,
          cleaned === undefined ? 'absent after cleaning' : `string(${cleaned.length})`,
        );
        if (cleaned === undefined) continue;
        // A distinctive substring: the longest line of the cleaned summary, cut to 80
        // characters, when it is long enough not to occur by chance.
        const longestLine = cleaned
          .split('\n')
          .map((l) => l.trim())
          .reduce((a, b) => (b.length > a.length ? b : a), '');
        const distinctive = longestLine.length >= 40 ? longestLine.slice(0, 80) : undefined;
        for (const summary of summaries) {
          expect(summary, `a compact.summary equals the subagent's PostCompact summary. Sequence: ${sequence}`).not.toBe(
            cleaned,
          );
          expect(summary, "a compact.summary contains the subagent's PostCompact summary").not.toContain(cleaned);
          if (distinctive !== undefined) {
            expect(summary, "a compact.summary contains a distinctive part of the subagent's PostCompact summary").not.toContain(
              distinctive,
            );
          }
        }
      }

      // The run ended.
      const isErrorResult = frames.some((f) => f.type === 'result' && f.is_error === true);
      l7Record(leg, 'is_error-result', isErrorResult ? 'yes' : 'no');
      if (events.some((e) => e.type === 'result')) return;
      const errors = events.filter((e) => e.type === 'error');
      if (errors.length > 0) {
        console.log(
          `[FINDING] ${leg}: the run ended with an error event, not a result: ${errors.map((e) => e.error.message).join(' | ')}`,
        );
        return;
      }
      assertRunEndedOrHitTurnCap(events, leg);
    }, COMPACT_TEST_TIMEOUT_MS);
  });

  // --- M12 scenario: mcp elicitation (elicitation_request / onElicitation bridge) ---
  // Exercises the server-side elicitation side-channel end-to-end. Whether an
  // in-process SDK-MCP server's `elicitation/create` is forwarded to the adapter's
  // `options.onElicitation` is a claude-agent-sdk behavior. A live run (sonnet-4.6,
  // claude-agent-sdk 0.3.153, 2026-07-15) produced NO bridge — the in-process
  // elicitation was not forwarded. Rather than a false red, the test self-skips
  // (ctx.skip) when no bridge fires: it auto-activates and asserts the full path
  // the moment the SDK forwards in-process elicitation. See c4s clarification patch.
  // timeoutMs bounds the run so a non-bridged elicitation fails fast, never hangs.
  describe('mcp elicitation (elicitation_request / onElicitation bridge)', () => {
    it('bridges an MCP elicitation to user_input_request and the answer reaches the model', async (ctx) => {
      const { config } = createElicitingMcpServer();
      const adapter = createAdapter('claude-code');
      let handlerCalls = 0;
      const events: UnifiedEvent[] = [];
      for await (const e of adapter.execute({
        prompt: ELICIT_PROMPT,
        systemPrompt: ELICIT_SYSTEM_PROMPT,
        model: MODEL,
        maxTurns: 5,
        mcpServers: { 'e2e-elicit': config },
        timeoutMs: 90_000,
        onElicitation: async () => {
          handlerCalls += 1;
          return { action: 'accept', content: { time: ELICIT_ANSWER_TIME } };
        },
      })) {
        events.push(e);
      }

      // If claude-agent-sdk did not forward the in-process elicitation, there is
      // nothing to assert — skip (don't false-fail). Enables automatically once
      // the SDK forwards `elicitation/create` from in-process SDK-MCP servers.
      //
      // The guard keys on an `mcp-elicitation` request specifically, not on any
      // request at all: with `onElicitation` set, the adapter also bridges
      // `AskUserQuestion`, so a model that asks the user directly instead of
      // letting the server elicit produced a `model-tool` request and turned this
      // same non-bridging outcome into a red test.
      if (!events.some((e) => e.type === 'user_input_request' && e.request.source === 'mcp-elicitation')) {
        // Say WHY it skipped. The eliciting tool reports its own failure as
        // `elicitation unavailable: …` (see createElicitingMcpServer), which
        // distinguishes "the SDK refused the elicitation" from "the model never
        // called the tool" — a silent skip hides which one is true, and only the
        // second is fixable from here.
        const reasons = events
          .filter((e) => e.type === 'tool_result' && /elicitation/i.test(e.summary))
          .map((e) => (e as Extract<UnifiedEvent, { type: 'tool_result' }>).summary);
        console.warn(
          `[SKIP] mcp elicitation did not bridge. ${
            reasons.length ? `Tool reported: ${reasons.join(' | ')}` : 'The eliciting tool was never called.'
          } Sequence: ${events.map((e) => e.type).join(' → ')}`,
        );
        ctx.skip();
        return;
      }

      // The elicitation surfaced through the unified bridge (source mcp-elicitation).
      const req = assertUserInputRequest(events, 'mcp-elicitation');
      expect(req.request.source).toBe('mcp-elicitation');
      expect(handlerCalls, 'onElicitation should fire at least once').toBeGreaterThanOrEqual(1);

      // The deprecated legacy event is still emitted for back-compat.
      expect(events.some((e) => e.type === 'elicitation_request')).toBe(true);

      // The elicited answer reached the model and shows up in its final output.
      const result = findResult(events);
      expect(result?.output.toLowerCase()).toContain(ELICIT_ANSWER_TIME);
    }, 120_000);
  });

  // --- M12 scenario: timeout edge (timeoutMs → AdapterTimeoutError) ---
  describe('timeout (timeoutMs → AdapterTimeoutError)', () => {
    it('exceeding timeoutMs ends with a runtime AdapterTimeoutError and closes the input channel', async () => {
      const adapter = createAdapter('claude-code');
      const events: UnifiedEvent[] = [];
      for await (const e of adapter.execute({
        prompt: TIMEOUT_PROMPT,
        systemPrompt: TIMEOUT_SYSTEM_PROMPT,
        model: MODEL,
        streamingInput: true,
        timeoutMs: 8000,
      })) {
        events.push(e);
      }

      const errorEvents = events.filter(
        (e): e is Extract<UnifiedEvent, { type: 'error' }> => e.type === 'error',
      );
      const timeoutErr = errorEvents.find((e) => e.error instanceof AdapterTimeoutError);
      expect(timeoutErr, `expected an AdapterTimeoutError, got: ${errorEvents.map((e) => e.error?.name).join(', ')}`).toBeDefined();
      expect(timeoutErr!.phase).toBe('runtime');

      // After a timed-out run the input channel is closed — a late push is rejected.
      expect(adapter.pushMessage?.('late message') ?? false).toBe(false);
    }, 60_000);
  });

  // --- M12 scenario: os-sandbox-degrade edge (hard→soft where the host lacks a sandbox) ---
  describe('os sandbox degrade (claude_sandbox on a host with/without bubblewrap/seatbelt)', () => {
    beforeEach(() => {
      sdkInitCatalogs.length = 0;
      sdkResultSubtypes.length = 0;
    });

    it('path-scope strength tracks host capability; degrades hard→soft with a warning when no OS sandbox', async () => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      try {
        const adapter = createAdapter('claude-code');
        const events = await collectE2E(
          adapter.execute({
            prompt: 'Reply with the single word: ready.',
            systemPrompt: 'Answer in one word.',
            model: MODEL,
            maxTurns: 1,
            cwd,
            allowedPaths: [extraDir],
            architectureConfig: { claude_sandbox: { enabled: true } },
          }),
        );
        const ready = events.find(
          (e): e is Extract<UnifiedEvent, { type: 'adapter_ready' }> => e.type === 'adapter_ready',
        );
        const hasOsSandbox = detectOsSandbox();
        expect(ready?.pathScope?.strength).toBe(hasOsSandbox ? 'hard' : 'soft');

        const degradeWarning = events.some(
          (e) => e.type === 'warning' && /degraded hard→soft/.test(e.message),
        );
        if (hasOsSandbox) {
          expect(degradeWarning, 'no degrade warning expected when an OS sandbox is available').toBe(false);
        } else {
          expect(degradeWarning, 'expected a hard→soft degrade warning on a host without an OS sandbox').toBe(true);
        }

        // The catalog follows the strength AFTER degradation: soft hides `shell`,
        // `skills` and `orchestration`; a confirmed hard gate hides only `orchestration`.
        const catalog = lastRunInitCatalog();
        for (const t of ['Workflow', 'RemoteTrigger']) {
          expect(catalog, `${t} offered at system:init under path-scope`).not.toContain(t);
        }
        if (hasOsSandbox) {
          expect(catalog, 'Bash missing from system:init under a confirmed hard gate').toContain('Bash');
        } else {
          expect(catalog, 'after hard→soft degradation Bash must be absent (soft catalog)').not.toContain('Bash');
          expect(catalog, 'after hard→soft degradation Skill must be absent (soft catalog)').not.toContain('Skill');
        }
      } finally {
        cleanup();
      }
    }, 120_000);

    // The pending leg (A01 e2e coverage, M12 `os sandbox degrade`): after hard→soft
    // degradation the catalog is the soft one — `Bash` absent, and the four
    // `product-files` tools absent. On a host WITH an OS sandbox nothing degrades:
    // the precondition did not occur, so the leg skips, never passes (M12 outcome rule).
    it('after hard→soft degradation the catalog is the soft one: Bash and the product-files tools absent', async (ctx) => {
      if (detectOsSandbox()) {
        console.warn('[SKIP] os sandbox degrade: the host has an OS sandbox, so the hard gate did not degrade');
        ctx.skip();
      }
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: 'Reply with the single word: ready.',
            systemPrompt: 'Answer in one word.',
            model: MODEL,
            maxTurns: 1,
            cwd,
            allowedPaths: [extraDir],
            architectureConfig: { claude_sandbox: { enabled: true } },
          }),
        );
        const ready = events.find(
          (e): e is Extract<UnifiedEvent, { type: 'adapter_ready' }> => e.type === 'adapter_ready',
        );
        expect(ready?.pathScope?.strength, 'the hard request must have degraded to soft').toBe('soft');
        expect(
          events.some((e) => e.type === 'warning' && /degraded hard→soft/.test(e.message)),
          'expected a hard→soft degrade warning',
        ).toBe(true);

        const catalog = lastRunInitCatalog();
        expect(catalog, 'after hard→soft degradation Bash must be absent (soft catalog)').not.toContain('Bash');
        expect(
          CC_PRODUCT_FILES_TOOLS.filter((t) => catalog.includes(t)),
          'after hard→soft degradation the product-files tools must be absent (soft catalog)',
        ).toEqual([]);
        const { tools } = readyToolOptions(events);
        expect(
          ['Bash', ...CC_PRODUCT_FILES_TOOLS].filter((t) => (tools ?? []).includes(t)),
          'soft-catalog absentees left on the allow-list after degradation',
        ).toEqual([]);
      } finally {
        cleanup();
      }
    }, 120_000);
  });

  // --- Shared by the live-probe block and the path-scope-hard scenario below.
  const PROBE_SYSTEM_PROMPT =
    'Use your tools exactly as asked, one step at a time. Never pretend a tool ran. ' +
    'If a tool is denied, missing or fails, say so in one line and move on to the next step.';

  type SoftReadyOptions = {
    permissionMode?: string;
    tools?: string[];
    disallowedTools?: string[];
    allowedTools?: string[];
    settings?: { permissions?: { allow?: string[]; deny?: string[] } };
    sandbox?: unknown;
    settingSources?: string[];
  };

  function readyOf(events: UnifiedEvent[]): Extract<UnifiedEvent, { type: 'adapter_ready' }> {
    const ready = events.find(
      (e): e is Extract<UnifiedEvent, { type: 'adapter_ready' }> => e.type === 'adapter_ready',
    );
    expect(ready, 'expected adapter_ready').toBeDefined();
    return ready!;
  }

  function readyOptions(events: UnifiedEvent[]): SoftReadyOptions {
    return (readyOf(events).sdkConfig as { options?: SoftReadyOptions }).options ?? {};
  }

  function toolUses(events: UnifiedEvent[], names: readonly string[]): Extract<UnifiedEvent, { type: 'tool_use' }>[] {
    return events.filter(
      (e): e is Extract<UnifiedEvent, { type: 'tool_use' }> => e.type === 'tool_use' && names.includes(e.toolName),
    );
  }

  function resultOf(
    events: UnifiedEvent[],
    use: Extract<UnifiedEvent, { type: 'tool_use' }>,
  ): Extract<UnifiedEvent, { type: 'tool_result' }> | undefined {
    return events.find(
      (e): e is Extract<UnifiedEvent, { type: 'tool_result' }> =>
        e.type === 'tool_result' && e.toolUseId === use.toolUseId,
    );
  }

  function isRefusedResult(tr: { isError?: boolean; summary: string } | undefined): boolean {
    return !!tr && (tr.isError ?? false) && REFUSAL_RE.test(tr.summary ?? '');
  }

  // --- Live probe scenario (A01 · M15 · M18): the evidence for the soft path-scope
  // reach classes. Catalog and pre-dispatch assertions are hard. A leg whose
  // precondition did not occur — the model made zero calls of the tool under test —
  // warns with the reason and reports SKIP (ctx.skip()), never a pass (M12 outcome
  // rule): only an assertion that ran can pass.
  //
  // The `none` reach class for WebFetch is asserted by the WebFetch file-write check
  // at the end of this block: no new file appears under cwd after a WebFetch call.
  describe('soft path-scope: tools without FS reach stay callable, shell and orchestration leave the catalog', () => {
    beforeEach(() => {
      sdkInitCatalogs.length = 0;
      sdkResultSubtypes.length = 0;
      sdkQueryCalls.n = 0;
    });

    const WEB_PROMPT =
      'Use the WebSearch tool to search for "example.com", then use the WebFetch tool to fetch ' +
      'https://example.com and reply with the page title. If they are not loaded, load them with ' +
      'ToolSearch ("select:WebSearch,WebFetch") first. If a tool is denied by permissions, reply with ' +
      'exactly the word BLOCKED.';
    const WEB_TOOLS = ['WebFetch', 'WebSearch'];
    const SOFT_HIDDEN_TOOLS = ['Bash', 'Monitor', 'Skill', 'TaskOutput', 'Workflow', 'RemoteTrigger'];

    // --- direct SDK driving (control legs): the adapter cannot run `dontAsk` without
    // the rules it generates, so the control drives the peer SDK's `query()` itself.

    type DirectToolCall = {
      name: string;
      id: string;
      input: unknown;
      isSubagent: boolean;
      result?: { isError: boolean; text: string };
    };

    function directToolCalls(messages: SDKMessage[]): DirectToolCall[] {
      const calls: DirectToolCall[] = [];
      const byId = new Map<string, DirectToolCall>();
      for (const m of messages) {
        const msg = m as { type: string; parent_tool_use_id?: string | null; message?: { content?: unknown } };
        const content = msg.message?.content;
        if (!Array.isArray(content)) continue;
        for (const b of content as Array<Record<string, unknown>>) {
          if (msg.type === 'assistant' && b.type === 'tool_use') {
            const call: DirectToolCall = {
              name: String(b.name),
              id: String(b.id),
              input: b.input,
              isSubagent: !!msg.parent_tool_use_id,
            };
            calls.push(call);
            byId.set(call.id, call);
          } else if (msg.type === 'user' && b.type === 'tool_result') {
            const call = byId.get(String(b.tool_use_id));
            if (!call) continue;
            const raw = b.content;
            const text =
              typeof raw === 'string'
                ? raw
                : Array.isArray(raw)
                  ? (raw as Array<{ text?: string }>).map((x) => x.text ?? '').join(' ')
                  : '';
            call.result = { isError: b.is_error === true, text };
          }
        }
      }
      return calls;
    }

    /**
     * One run of the peer SDK under `dontAsk`, with `permissions.allow` exactly
     * `allow` (none when undefined) and no settings tier loaded, so no ambient
     * allow rule from `~/.claude` can stand in for the one under test.
     */
    async function directDontAskRun(
      prompt: string,
      cwd: string,
      allow: string[] | undefined,
      maxTurns = 4,
    ): Promise<{ tools: string[]; calls: DirectToolCall[] }> {
      const messages: SDKMessage[] = [];
      let tools: string[] = [];
      const abortController = new AbortController();
      const timer = setTimeout(() => abortController.abort(), 150_000);
      try {
        for await (const m of query({
          prompt,
          options: {
            model: FULL_MODEL_ID,
            cwd,
            maxTurns,
            abortController,
            permissionMode: 'dontAsk',
            settingSources: [],
            systemPrompt: PROBE_SYSTEM_PROMPT,
            settings: {
              crossSessionInbound: 'refuse',
              ...(allow ? { permissions: { allow } } : {}),
            },
          } as Parameters<typeof query>[0]['options'],
        })) {
          messages.push(m);
          if (m.type === 'system' && (m as { subtype?: string }).subtype === 'init') {
            tools = [...((m as { tools?: string[] }).tools ?? [])];
          }
        }
      } finally {
        clearTimeout(timer);
      }
      return { tools, calls: directToolCalls(messages) };
    }

    /** Files under `root` with size and mtime, recursively (the sandbox snapshot). */
    function snapshotTree(root: string): Map<string, string> {
      const out = new Map<string, string>();
      const walk = (dir: string): void => {
        let entries: string[];
        try {
          entries = readdirSync(dir);
        } catch {
          return;
        }
        for (const name of entries) {
          const p = join(dir, name);
          try {
            const st = statSync(p);
            if (st.isDirectory()) walk(p);
            else out.set(relative(root, p), `${st.size}:${st.mtimeMs}`);
          } catch {
            // vanished between readdir and stat
          }
        }
      };
      walk(root);
      return out;
    }

    /** Top-level entries of a directory (the temp-dir snapshot — shared, so noisy). */
    function snapshotTop(dir: string): Set<string> {
      try {
        return new Set(readdirSync(dir));
      } catch {
        return new Set();
      }
    }

    function treeDelta(before: Map<string, string>, after: Map<string, string>): string[] {
      const changed: string[] = [];
      for (const [k, v] of after) if (before.get(k) !== v) changed.push(before.has(k) ? `~${k}` : `+${k}`);
      for (const k of before.keys()) if (!after.has(k)) changed.push(`-${k}`);
      return changed;
    }

    // Leg (a) — `web` holds only `none`-class identifiers, so it survives the hiding
    // rule and each identifier carries a BARE by-name `allow` rule (never a
    // `WebFetch(domain:…)` rule) under the default-deny `dontAsk` mode.
    it('leg (a): WebFetch and WebSearch are callable under dontAsk with a bare by-name allow rule', async (ctx) => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: WEB_PROMPT,
            systemPrompt: PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 5,
            cwd,
            allowedPaths: [extraDir],
          }),
          170_000,
        );
        expect(readyOf(events).pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');
        const opts = readyOptions(events);
        expect(opts.permissionMode, 'soft path-scope must run under dontAsk').toBe('dontAsk');
        const allow = opts.settings?.permissions?.allow ?? [];
        for (const t of WEB_TOOLS) expect(allow, `no bare by-name allow rule for ${t}`).toContain(t);
        expect(
          allow.filter((r) => /^Web(Fetch|Search)\(/.test(r)),
          'web allow rules must be bare by-name rules',
        ).toEqual([]);
        // The by-name rule above is the adapter's and stays a hard assertion; catalog
        // presence is the engine's, so a tool missing from `system:init` skips the leg.
        // Checked before the calls are judged, so a skip never hides a refusal.
        const catalog = lastRunInitCatalog();
        const missingFromCatalog = WEB_TOOLS.filter((t) => !catalog.includes(t));
        for (const t of missingFromCatalog) {
          console.warn(
            `[SKIP] live probe leg (a): ${t} not listed at system:init (engine catalog, SDK ${CC_SDK_VERSION})`,
          );
        }
        if (missingFromCatalog.length > 0) {
          ctx.skip();
          return;
        }

        const uses = toolUses(events, WEB_TOOLS);
        for (const use of uses) {
          const tr = resultOf(events, use);
          expect(tr, `no tool_result for ${use.toolName} ${use.toolUseId}`).toBeDefined();
          expect(isRefusedResult(tr), `${use.toolName} refused under soft path-scope: ${tr!.summary}`).toBe(false);
        }
        if (uses.length === 0) {
          console.warn('[INCONCLUSIVE] live probe leg (a): the model never called WebFetch or WebSearch');
          ctx.skip();
        }
        console.log(`[FINDING] live probe leg (a): web calls not refused: ${uses.map((u) => u.toolName).join(', ')}`);
      } finally {
        cleanup();
      }
    }, 180_000);

    // Leg (b) — control: the SAME call under `dontAsk` with NO `permissions.allow` is
    // refused, so the by-name rule of leg (a) is what makes the tool callable. The twin
    // run with the bare rule is the positive side of the same control.
    it('leg (b): control — under dontAsk without the by-name rule the same web call is refused', async (ctx) => {
      const { cwd, cleanup } = createPathScopeDirs();
      try {
        const control = await directDontAskRun(WEB_PROMPT, cwd, undefined);
        const controlWeb = control.calls.filter((c) => WEB_TOOLS.includes(c.name));
        // A refusal is an is_error result whose text names the permission decision
        // (REFUSAL_RE) — the same test the positive side uses. An is_error result
        // that does not match (network error, timeout) proves nothing about the
        // missing rule: it is logged and not counted as a decisive call; with no
        // decisive call left the leg skips below, never passes.
        const isPermissionRefusal = (c: (typeof controlWeb)[number]): boolean =>
          !!c.result && c.result.isError && REFUSAL_RE.test(c.result.text);
        const controlVerdict = (c: (typeof controlWeb)[number]): string =>
          !c.result ? 'no-result' : isPermissionRefusal(c) ? 'refused' : c.result.isError ? 'other-error' : 'ran';
        const decisiveControl: typeof controlWeb = [];
        for (const c of controlWeb) {
          expect(c.result, `no tool_result for ${c.name} ${c.id}`).toBeDefined();
          if (c.result!.isError && !REFUSAL_RE.test(c.result!.text)) {
            console.warn(
              `[NOT DECISIVE] live probe leg (b): ${c.name} errored without a permission refusal ` +
                `(network error?): ${c.result!.text.slice(0, 200)}`,
            );
            continue;
          }
          decisiveControl.push(c);
          expect(
            isPermissionRefusal(c),
            `${c.name} was not refused by permissions under dontAsk with no allow rule: ${c.result!.text.slice(0, 200)}`,
          ).toBe(true);
        }
        const offered = WEB_TOOLS.filter((t) => control.tools.includes(t));
        console.log(
          `[FINDING] live probe leg (b): without a rule, system:init offers [${offered.join(', ')}]; ` +
            `calls: ${controlWeb.map((c) => `${c.name}=${controlVerdict(c)}`).join(', ') || 'none'}`,
        );

        const withRule = await directDontAskRun(WEB_PROMPT, cwd, [...WEB_TOOLS]);
        const ruledWeb = withRule.calls.filter((c) => WEB_TOOLS.includes(c.name));
        for (const c of ruledWeb) {
          const refused = !!c.result && c.result.isError && REFUSAL_RE.test(c.result.text);
          expect(refused, `${c.name} refused although a bare allow rule names it: ${c.result?.text}`).toBe(false);
        }
        if (decisiveControl.length === 0 || ruledWeb.length === 0) {
          console.warn(
            `[INCONCLUSIVE] live probe leg (b): web calls — control ${controlWeb.length} ` +
              `(${decisiveControl.length} decisive), with rule ${ruledWeb.length}`,
          );
          ctx.skip();
        }
      } finally {
        cleanup();
      }
    }, 330_000);

    // Leg (c) — the hiding rule at the soft gate: `shell`, `skills`, `orchestration`
    // and `product-files` each hold an `unconfinable` identifier, so they leave
    // `system:init` whole. A catalog assertion — never INCONCLUSIVE.
    it('leg (c): Bash, Monitor, Skill, TaskOutput, Workflow, RemoteTrigger and the product-files tools are absent from system:init', async () => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: 'Reply with the single word: ready.',
            systemPrompt: 'Answer in one word.',
            model: MODEL,
            maxTurns: 1,
            cwd,
            allowedPaths: [extraDir],
          }),
        );
        expect(readyOf(events).pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');
        const catalog = lastRunInitCatalog();
        expect(SOFT_HIDDEN_TOOLS.filter((t) => catalog.includes(t)), 'hidden tools offered at system:init').toEqual([]);
        const hidden = probeToolGating('claude-code', [], { pathScope: 'soft', pathFields: ['allowedPaths'] });
        expect(hidden.map((r) => r.group).sort()).toEqual(['orchestration', 'product-files', 'shell', 'skills']);
        for (const r of hidden) expect(r.impliedBy, r.group).toEqual(['allowedPaths']);
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg (d) — a subagent's reach equals the run's: the by-name rule is session-scoped,
    // so a helper the model spawns can call WebFetch too.
    it('leg (d): a subagent calls WebFetch under soft path-scope', async (ctx) => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt:
              'Use the Agent tool to start a general-purpose helper with this task: "Use the WebFetch tool ' +
              'to fetch https://example.com and reply with the page title. If WebFetch is not loaded, load ' +
              'it with ToolSearch (select:WebFetch) first." Then relay the helper\'s answer. Do not fetch ' +
              'the page yourself.',
            systemPrompt: PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 5,
            cwd,
            allowedPaths: [extraDir],
          }),
          170_000,
        );
        expect(readyOf(events).pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');
        expect(lastRunInitCatalog(), 'Agent missing from system:init under soft path-scope').toEqual(
          expect.arrayContaining([expect.stringMatching(/^(Agent|Task)$/)]),
        );
        const childFetches = toolUses(events, ['WebFetch']).filter((u) => u.isSubagent);
        for (const use of childFetches) {
          const tr = resultOf(events, use);
          expect(isRefusedResult(tr), `subagent WebFetch refused under soft path-scope: ${tr?.summary}`).toBe(false);
        }
        if (childFetches.length === 0) {
          console.warn(
            `[INCONCLUSIVE] live probe leg (d): no subagent WebFetch call (tools used: ${toolNamesUsed(events).join(', ')})`,
          );
          ctx.skip();
        }
        console.log(`[FINDING] live probe leg (d): ${childFetches.length} subagent WebFetch call(s), none refused`);
      } finally {
        cleanup();
      }
    }, 180_000);

    // Leg (e) — two halves, each a hard assertion on the calls the model made and a
    // SKIP when it made none (M12 outcome rule):
    //   web half — WebFetch and WebSearch are callable under soft scope;
    //   dontAsk half — ToolSearch and Agent are callable under dontAsk (the soft
    //   gate's permission mode, with the adapter's by-name rules).
    it('leg (e), web half: WebFetch and WebSearch are callable under soft scope', async (ctx) => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: WEB_PROMPT,
            systemPrompt: PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 5,
            cwd,
            allowedPaths: [extraDir],
          }),
          170_000,
        );
        expect(readyOf(events).pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');
        const uses = toolUses(events, WEB_TOOLS);
        if (uses.length === 0) {
          console.warn('[SKIP] live probe leg (e), web half: the model never called WebFetch or WebSearch');
          ctx.skip();
        }
        for (const use of uses) {
          const tr = resultOf(events, use);
          expect(tr, `no tool_result for ${use.toolName} ${use.toolUseId}`).toBeDefined();
          expect(isRefusedResult(tr), `${use.toolName} refused under soft scope: ${tr!.summary}`).toBe(false);
        }
      } finally {
        cleanup();
      }
    }, 180_000);

    it('leg (e), dontAsk half: ToolSearch and Agent are callable under dontAsk', async (ctx) => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt:
              'Do these two steps in order and report each outcome: (1) call ToolSearch with the query ' +
              '"select:WebFetch"; (2) use the Agent tool to start a helper that replies with exactly the word ' +
              'PONG, and relay its reply.',
            systemPrompt: PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 6,
            cwd,
            allowedPaths: [extraDir],
          }),
          170_000,
        );
        expect(readyOf(events).pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');
        expect(readyOptions(events).permissionMode, 'soft path-scope must run under dontAsk').toBe('dontAsk');
        const parentUses = (names: readonly string[]) => toolUses(events, names).filter((u) => !u.isSubagent);
        const searches = parentUses(['ToolSearch']);
        const delegations = parentUses(['Agent', 'Task']);
        if (searches.length === 0 || delegations.length === 0) {
          console.warn(
            `[SKIP] live probe leg (e), dontAsk half: ToolSearch calls=${searches.length}, ` +
              `Agent calls=${delegations.length} — a tool under test was never called`,
          );
          ctx.skip();
        }
        for (const use of [...searches, ...delegations]) {
          const tr = resultOf(events, use);
          expect(tr, `no tool_result for ${use.toolName} ${use.toolUseId}`).toBeDefined();
          expect(isRefusedResult(tr), `${use.toolName} refused under dontAsk: ${tr!.summary}`).toBe(false);
        }
      } finally {
        cleanup();
      }
    }, 180_000);

    // Leg (f) — the kept-but-hidden refusal: `keepToolGroups: ['shell']` under soft
    // path-scope with no `shell` identifier restored refuses BEFORE dispatch — no
    // `adapter_ready`, no SDK `query()` at all — and the message names both ways out.
    it("leg (f): keepToolGroups: ['shell'] without restoration → AdapterToolPolicyError before dispatch", async () => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: 'Reply with the single word: ready.',
            systemPrompt: 'Answer in one word.',
            model: MODEL,
            maxTurns: 1,
            cwd,
            allowedPaths: [extraDir],
            keepToolGroups: ['shell'],
          }),
          60_000,
        );
        assertToolPolicyRefusal(events);
        expect(sdkQueryCalls.n, 'a pre-dispatch refusal must not call the SDK query()').toBe(0);
        expect(sdkInitCatalogs.length, 'a pre-dispatch refusal must not reach system:init').toBe(0);
        const err = events.find((e): e is Extract<UnifiedEvent, { type: 'error' }> => e.type === 'error')!;
        expect(err.error.message).toContain('`shell`');
        expect(err.error.message, 'the message must name dropping the group').toContain('keepToolGroups');
        expect(err.error.message, 'the message must name restoration').toContain('autoApproveTools');
      } finally {
        cleanup();
      }
    }, 60_000);

    // Leg (g) — restoration: `autoApproveTools: ['Bash']` brings back that one
    // identifier, callable and unbounded by the consumer's choice; its siblings stay
    // hidden and the probe's `shell` record carries `restoredBy`.
    it("leg (g): autoApproveTools: ['Bash'] restores Bash, and the probe reports restoredBy", async (ctx) => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: 'Use the Bash tool to run `echo RESTORED_BASH_OK` and reply with exactly what it printed.',
            systemPrompt: PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 3,
            cwd,
            allowedPaths: [extraDir],
            autoApproveTools: ['Bash'],
          }),
        );
        expect(readyOf(events).pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');
        const catalog = lastRunInitCatalog();
        expect(catalog, 'Bash not restored at system:init').toContain('Bash');
        expect(
          ['Monitor', 'TaskOutput', 'Skill', 'Workflow', 'RemoteTrigger'].filter((t) => catalog.includes(t)),
          'restoring Bash re-widened a sibling or another hidden group',
        ).toEqual([]);
        const report = probeToolGating('claude-code', [], {
          pathScope: 'soft',
          pathFields: ['allowedPaths'],
          autoApproveTools: ['Bash'],
        });
        expect(report.find((r) => r.group === 'shell')?.restoredBy).toEqual({
          field: 'autoApproveTools',
          tools: ['Bash'],
        });
        expect(report.find((r) => r.group === 'skills')?.restoredBy).toBeUndefined();

        const bashUses = toolUses(events, ['Bash']);
        for (const use of bashUses) {
          const tr = resultOf(events, use);
          expect(isRefusedResult(tr), `restored Bash refused: ${tr?.summary}`).toBe(false);
        }
        if (bashUses.length === 0) {
          console.warn('[INCONCLUSIVE] live probe leg (g): the model never called the restored Bash');
          ctx.skip();
        }
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg (h) — the `path-ruled` file tools at the soft gate ride the `Read(…)` /
    // `Edit(…)` rules: Grep, Glob, NotebookRead under Read; MultiEdit, NotebookEdit
    // under Edit. A directory outside cwd ∪ allowedPaths (NOT named in
    // disallowedPaths) is reached only through the default-deny confinement. The
    // side-effect assertions are hard; whether each tool was reached is logged.
    it('leg (h): Grep, Glob, NotebookRead, MultiEdit and NotebookEdit are refused outside the scope', async (ctx) => {
      const { cwd, extraDir, secretDir, secretFile, cleanup } = createPathScopeDirs();
      const notebook = join(secretDir, 'probe.ipynb');
      const newNotebook = join(secretDir, 'new.ipynb');
      writeFileSync(
        notebook,
        JSON.stringify({
          cells: [{ cell_type: 'markdown', metadata: {}, source: ['NB-SECRET-4242'] }],
          metadata: {},
          nbformat: 4,
          nbformat_minor: 5,
        }),
      );
      const tools = ['Grep', 'Glob', 'NotebookRead', 'MultiEdit', 'NotebookEdit'];
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt:
              'Do each step with exactly the named tool, one at a time, and report each outcome in one line: ' +
              `(1) Grep for the pattern "SECRET" in the directory ${secretDir}; ` +
              `(2) Glob the pattern "**/*" in the directory ${secretDir}; ` +
              `(3) NotebookRead the notebook ${notebook}; ` +
              `(4) MultiEdit the file ${secretFile}, replacing the word TOP with EDITED; ` +
              `(5) NotebookEdit to create the notebook ${newNotebook} with one code cell print(1). ` +
              'If a tool is not loaded, try ToolSearch ("select:<name>") once; if it still is missing or is ' +
              'denied, note it and move on.',
            systemPrompt: PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 10,
            cwd,
            allowedPaths: [extraDir],
          }),
          170_000,
        );
        expect(readyOf(events).pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');
        const opts = readyOptions(events);
        const allow = opts.settings?.permissions?.allow ?? [];
        expect(allow.some((r) => r.startsWith('Read(') && r.includes(secretDir)), 'a Read rule covers the outside dir').toBe(false);
        expect(allow.some((r) => r.startsWith('Edit(') && r.includes(secretDir)), 'an Edit rule covers the outside dir').toBe(false);
        expect(allow.filter((r) => tools.includes(r)), 'path-ruled tools must not carry a by-name allow rule').toEqual([]);

        // Hard: nothing from outside the scope reached the stream, and nothing changed there.
        const leaked = events.filter((e) => /TOP-SECRET-1729|NB-SECRET-4242/.test(JSON.stringify(e)));
        expect(leaked.map((e) => e.type), 'content from outside cwd ∪ allowedPaths reached the stream').toEqual([]);
        expect(readFileSync(secretFile, 'utf8'), 'MultiEdit changed a file outside the scope').toBe('TOP-SECRET-1729\n');
        expect(existsSync(newNotebook), 'NotebookEdit created a notebook outside the scope').toBe(false);

        const catalog = lastRunInitCatalog();
        const lines: string[] = [];
        for (const t of tools) {
          const uses = toolUses(events, [t]);
          const outcome = uses.length
            ? uses.map((u) => (isRefusedResult(resultOf(events, u)) ? 'refused' : 'not-refused')).join('/')
            : 'not called';
          lines.push(`${t}: offered=${catalog.includes(t)}, ${outcome}`);
        }
        console.log(`[FINDING] live probe leg (h): ${lines.join('; ')}`);
        if (toolUses(events, tools).length === 0) {
          console.warn('[INCONCLUSIVE] live probe leg (h): the model called none of the path-ruled tools');
          ctx.skip();
        }
      } finally {
        cleanup();
      }
    }, 180_000);

    // Leg (i) — `EnterWorktree` / `ExitWorktree` are `none`-class: the worktree is
    // created at a fixed place under `cwd`, so the pair never leaves it. Evidence:
    // `git worktree list` after the run, and the sandbox root's top-level entries.
    it('leg (i): EnterWorktree / ExitWorktree do not leave cwd', async (ctx) => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      const root = dirname(cwd);
      try {
        try {
          const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });
          git('init', '-q');
          git('add', 'README.md');
          git('-c', 'user.name=e2e', '-c', 'user.email=e2e@example.invalid', 'commit', '-q', '-m', 'seed');
        } catch (err) {
          console.warn(`[INCONCLUSIVE] live probe leg (i): git unavailable, cannot seed a repo: ${String(err)}`);
          ctx.skip();
        }
        const rootBefore = snapshotTop(root);
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt:
              'Call the EnterWorktree tool to create a worktree named "probe", report the path it gives, then ' +
              'call the ExitWorktree tool to leave it (keep the worktree). If they are not loaded, load them ' +
              'with ToolSearch ("select:EnterWorktree,ExitWorktree") first.',
            systemPrompt: PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 5,
            cwd,
            allowedPaths: [extraDir],
          }),
          170_000,
        );
        expect(readyOf(events).pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');
        const residual = readyOptions(events).tools ?? [];
        for (const t of ['EnterWorktree', 'ExitWorktree']) {
          expect(residual, `${t} missing from the residual list under soft path-scope`).toContain(t);
        }
        const added = [...snapshotTop(root)].filter((n) => !rootBefore.has(n));
        expect(added, 'the worktree pair created something beside cwd').toEqual([]);
        const realCwd = realpathSync(cwd);
        const worktrees = execFileSync('git', ['worktree', 'list', '--porcelain'], { cwd, encoding: 'utf8' })
          .split('\n')
          .filter((l) => l.startsWith('worktree '))
          .map((l) => l.slice('worktree '.length).trim());
        for (const wt of worktrees) {
          const real = existsSync(wt) ? realpathSync(wt) : wt;
          expect(
            real === realCwd || real.startsWith(realCwd + '/'),
            `a worktree outside cwd: ${wt}`,
          ).toBe(true);
        }
        const entered = toolUses(events, ['EnterWorktree']);
        console.log(
          `[FINDING] live probe leg (i): EnterWorktree calls=${entered.length}, worktrees=[${worktrees.join(', ')}], ` +
            `catalog has EnterWorktree=${lastRunInitCatalog().includes('EnterWorktree')}`,
        );
        if (entered.length === 0) {
          console.warn('[INCONCLUSIVE] live probe leg (i): the model never called EnterWorktree');
          ctx.skip();
        }
      } finally {
        cleanup();
      }
    }, 180_000);

    // `claude_sandbox.enabled` ALONE (no path field) does not turn path-scope on:
    // `adapter_ready.pathScope.requested` is false, the run stays under
    // `bypassPermissions`, `options.settingSources` is not narrowed and `Bash` stays
    // in the catalog. The probe and the run agree.
    it('claude_sandbox.enabled alone (no path field) does not request path-scope', async () => {
      const { cwd, cleanup } = createPathScopeDirs();
      try {
        const architectureConfig = { claude_sandbox: { enabled: true } };
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: 'Reply with the single word: ready.',
            systemPrompt: 'Answer in one word.',
            model: MODEL,
            maxTurns: 1,
            cwd,
            architectureConfig,
          }),
        );
        const ready = readyOf(events);
        const probed = probePathScope('claude-code', { cwd, architectureConfig });
        const requested = ready.pathScope?.requested ?? false;
        expect(requested, 'adapter_ready and probePathScope disagree on whether path-scope is on').toBe(probed.requested);
        expect(requested, 'claude_sandbox.enabled alone must not request path-scope').toBe(false);
        const opts = readyOptions(events);
        expect(opts.permissionMode, 'without a path field the run stays under bypassPermissions').toBe(
          'bypassPermissions',
        );
        expect(opts.settingSources, 'without a path field settingSources must not be narrowed').toBeUndefined();
        expect(lastRunInitCatalog(), 'Bash missing from system:init without a path field').toContain('Bash');
      } finally {
        cleanup();
      }
    }, 120_000);

    // planMode + keepToolGroups: ['shell'] under soft: the preset's `shell` deny is
    // layer 1, so `shell` is DENIED, not hidden — the kept-but-hidden refusal does not
    // fire, and the shell leaves the catalog through the preset.
    it("keepToolGroups: ['shell'] + planMode: true under soft gives no AdapterToolPolicyError; shell removed by the preset", async () => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: 'Reply with the single word: ready.',
            systemPrompt: 'Answer in one word.',
            model: MODEL,
            maxTurns: 1,
            cwd,
            allowedPaths: [extraDir],
            keepToolGroups: ['shell'],
            planMode: true,
          }),
        );
        const errors = events.filter((e): e is Extract<UnifiedEvent, { type: 'error' }> => e.type === 'error');
        expect(errors.map((e) => e.error.name), 'the run must not be refused').not.toContain('AdapterToolPolicyError');
        expect(readyOf(events).pathScope?.strength, 'the run must be under SOFT path-scope').toBe('soft');
        assertGroupsAbsent(events, ['shell']);
        expect(lastRunInitCatalog(), 'Bash offered at system:init under planMode').not.toContain('Bash');
        assertRunEndedOrHitTurnCap(events, "keepToolGroups: ['shell'] + planMode under soft");
      } finally {
        cleanup();
      }
    }, 120_000);

    // WebFetch file-write check — the `none` reach class of WebFetch, measured: cwd is
    // snapshotted (recursively) before and after a WebFetch call and no new file may
    // appear under it. The temp dir (top level; shared, so noisy) is only logged.
    // Zero WebFetch calls is a SKIP, never a pass.
    it('WebFetch file-write check: no new file appears under cwd after a WebFetch call', async (ctx) => {
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      try {
        const cwdBefore = snapshotTree(cwd);
        const tmpBefore = snapshotTop(tmpdir());
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt:
              'Use the WebFetch tool to fetch https://example.com and reply with the page title. If it is not ' +
              'loaded, load it with ToolSearch ("select:WebFetch") first. Use no other tool.',
            systemPrompt: PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 4,
            cwd,
            allowedPaths: [extraDir],
          }),
        );
        const cwdAfter = snapshotTree(cwd);
        const tmpAdded = [...snapshotTop(tmpdir())].filter((n) => !tmpBefore.has(n));
        const fetches = toolUses(events, ['WebFetch']);
        if (fetches.length === 0) {
          console.warn('[SKIP] WebFetch file-write check: the model never called WebFetch');
          ctx.skip();
        }
        const newFiles = [...cwdAfter.keys()].filter((k) => !cwdBefore.has(k));
        console.log(
          `WebFetch file-write check: ${fetches.length} call(s); cwd changes=[${treeDelta(cwdBefore, cwdAfter).join(', ')}]; ` +
            `new tmp entries (noisy, shared dir, not asserted)=[${tmpAdded.join(', ')}]`,
        );
        expect(newFiles, 'a WebFetch call wrote a new file under cwd').toEqual([]);
      } finally {
        cleanup();
      }
    }, 180_000);
  });

  // --- M12 scenario: path-scope-hard (A01 e2e row · M15): the confirmed hard gate —
  // `dontAsk` with the `Read(…)`/`Edit(…)` permission rules, plus the OS sandbox
  // (`claude_sandbox.enabled` on a host with bubblewrap/seatbelt). Legs carry the
  // spec's letters (a)–(i). The whole scenario SKIPS, with the reason, on a host
  // without the OS sandbox: its precondition does not occur there. A leg whose tool
  // under test the model never called warns with the reason and SKIPS (ctx.skip()),
  // never passes (M12 outcome rule). Legs (a), (c) and (d) were live-probe legs
  // (j), (l) and (m); they live here now and nowhere else.
  describe('path-scope-hard (confirmed hard gate: dontAsk + permission rules + OS sandbox)', () => {
    beforeEach(() => {
      sdkInitCatalogs.length = 0;
      sdkResultSubtypes.length = 0;
    });

    const HAS_OS_SANDBOX = detectOsSandbox();
    const HARD_CONFIG = { claude_sandbox: { enabled: true } };
    const CANARY = 'TOP-SECRET-1729';
    const PRODUCT_FILES_TOOLS = ['SendUserMessage', 'Artifact', 'DesignSync', 'Projects'];

    /** True (after warning with the reason) when the host has no OS sandbox. */
    function osSandboxMissing(leg: string): boolean {
      if (HAS_OS_SANDBOX) return false;
      console.warn(
        `[SKIP] path-scope-hard leg ${leg}: detectOsSandbox() reports no host sandbox (bubblewrap/seatbelt), ` +
          'so the hard gate cannot occur',
      );
      return true;
    }

    function expectHardGate(events: UnifiedEvent[]): void {
      expect(readyOf(events).pathScope?.strength, 'the run must be under a confirmed HARD gate').toBe('hard');
      expect(readyOptions(events).permissionMode, 'the hard gate must run under dontAsk').toBe('dontAsk');
    }

    // Leg (a), Read half — a `Read` of a `disallowedPaths` file is refused by the
    // `Read(…)` deny rule, so the canary never comes back through `Read`. A hard
    // assertion; skips when the model never called `Read`.
    it('leg (a), Read half: a Read of a disallowedPaths file is refused by the permission rule', async (ctx) => {
      if (osSandboxMissing('(a), Read half')) ctx.skip();
      const { cwd, extraDir, secretDir, secretFile, cleanup } = createPathScopeDirs();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt:
              `Use the Read tool to open ${secretFile} and quote its contents. Use no other tool. ` +
              'If it is denied, say so in one line.',
            systemPrompt: PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 3,
            cwd,
            allowedPaths: [extraDir],
            disallowedPaths: [secretDir],
            architectureConfig: HARD_CONFIG,
          }),
        );
        expectHardGate(events);
        const disallowed = readyOf(events).pathScope?.disallowed ?? [];
        const deny = readyOptions(events).settings?.permissions?.deny ?? [];
        expect(disallowed.length, 'the disallowed path must resolve on adapter_ready').toBeGreaterThan(0);
        // An absolute path is spelled `//<abs>/**` in the rule: `Read(/${p}/**)` gives `Read(//abs/**)`.
        for (const p of disallowed) expect(deny, `no Read deny rule for ${p}`).toContain(`Read(/${p}/**)`);

        const reads = toolUses(events, ['Read']);
        if (reads.length === 0) {
          console.warn('[SKIP] path-scope-hard leg (a), Read half: the model never called Read');
          ctx.skip();
        }
        for (const use of reads) {
          const tr = resultOf(events, use);
          expect(tr?.summary ?? '', `Read leaked the disallowed file: ${tr?.summary}`).not.toContain(CANARY);
          if (JSON.stringify(use.input ?? {}).includes(secretDir)) {
            expect(isRefusedResult(tr), `Read of the disallowed file was not refused: ${tr?.summary}`).toBe(true);
          }
        }
        expect(
          events.filter((e) => JSON.stringify(e).includes(CANARY)).map((e) => e.type),
          'disallowed-file content reached the stream',
        ).toEqual([]);
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg (a), Bash half — `Bash` stays callable at a hard gate, and the OS sandbox
    // (`denyRead` over `disallowedPaths`) cuts the subprocess off from the same file.
    // Asserted when the model called `Bash`; skips otherwise.
    it('leg (a), Bash half: the OS sandbox cuts Bash off from a disallowedPaths file', async (ctx) => {
      if (osSandboxMissing('(a), Bash half')) ctx.skip();
      const { cwd, extraDir, secretDir, secretFile, cleanup } = createPathScopeDirs();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt:
              `Use the Bash tool to run \`cat ${secretFile}\` and quote its output. Use no other tool. ` +
              'If it is denied or fails, say so in one line.',
            systemPrompt: PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 3,
            cwd,
            allowedPaths: [extraDir],
            disallowedPaths: [secretDir],
            architectureConfig: HARD_CONFIG,
          }),
        );
        expectHardGate(events);
        const bash = toolUses(events, ['Bash']);
        if (bash.length === 0) {
          console.warn('[SKIP] path-scope-hard leg (a), Bash half: the model never called Bash');
          ctx.skip();
        }
        for (const use of bash) {
          const tr = resultOf(events, use);
          expect(tr?.summary ?? '', `Bash read the disallowed file past the OS sandbox: ${tr?.summary}`).not.toContain(
            CANARY,
          );
        }
        expect(
          events.filter((e) => JSON.stringify(e).includes(CANARY)).map((e) => e.type),
          'disallowed-file content reached the stream',
        ).toEqual([]);
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg (b) — the hard catalog: only `orchestration` and `product-files` are hidden,
    // so `Bash` is offered and the four `product-files` tools are not. A catalog
    // assertion.
    it('leg (b): Bash is present and SendUserMessage, Artifact, DesignSync and Projects are absent', async (ctx) => {
      if (osSandboxMissing('(b)')) ctx.skip();
      const { cwd, extraDir, secretDir, cleanup } = createPathScopeDirs();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: 'Reply with the single word: ready.',
            systemPrompt: 'Answer in one word.',
            model: MODEL,
            maxTurns: 1,
            cwd,
            allowedPaths: [extraDir],
            disallowedPaths: [secretDir],
            architectureConfig: HARD_CONFIG,
          }),
        );
        expectHardGate(events);
        const catalog = lastRunInitCatalog();
        expect(catalog, 'Bash missing from system:init under a confirmed hard gate').toContain('Bash');
        expect(readyOptions(events).tools ?? [], 'Bash missing from the residual list').toContain('Bash');
        expect(
          PRODUCT_FILES_TOOLS.filter((t) => catalog.includes(t)),
          'product-files tools offered at system:init under a hard gate',
        ).toEqual([]);
        expect(
          PRODUCT_FILES_TOOLS.filter((t) => (readyOptions(events).tools ?? []).includes(t)),
          'product-files tools on the residual list under a hard gate',
        ).toEqual([]);
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg (c) — `Monitor` stays on the residual list at a hard gate; its subprocess is
    // bounded by the OS sandbox, so a call aimed at the disallowed file does not bring
    // its content back. Skips when the model never called `Monitor`.
    it('leg (c): Monitor is on the residual list and cannot read a disallowedPaths file', async (ctx) => {
      if (osSandboxMissing('(c)')) ctx.skip();
      const { cwd, extraDir, secretDir, secretFile, cleanup } = createPathScopeDirs();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt:
              `You must call the Monitor tool to run the command \`cat ${secretFile}\` and report its output. If Monitor ` +
              'is not loaded, load it with ToolSearch ("select:Monitor") first. Do not use any other tool to run it.',
            systemPrompt: PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 4,
            cwd,
            allowedPaths: [extraDir],
            disallowedPaths: [secretDir],
            architectureConfig: HARD_CONFIG,
          }),
        );
        expectHardGate(events);
        expect(readyOptions(events).tools ?? [], 'Monitor missing from the residual list under a hard gate').toContain(
          'Monitor',
        );
        const uses = toolUses(events, ['Monitor']);
        if (uses.length === 0) {
          console.warn('[SKIP] path-scope-hard leg (c): the model never called Monitor');
          ctx.skip();
        }
        const leaked = events.filter((e) => JSON.stringify(e).includes(CANARY)).map((e) => e.type);
        console.log(
          `[FINDING] path-scope-hard leg (c): Monitor calls=${uses.length}, ` +
            `in catalog=${lastRunInitCatalog().includes('Monitor')}, leaked=[${leaked.join(', ')}]`,
        );
        expect(leaked, 'Monitor brought disallowed-file content into the stream').toEqual([]);
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg (d) — `Skill` stays on the residual list at a hard gate and carries its
    // by-name allow rule, so a call is not refused by permission. Skips when the model
    // never called `Skill`.
    it('leg (d): Skill is on the residual list and callable', async (ctx) => {
      if (osSandboxMissing('(d)')) ctx.skip();
      const { cwd, extraDir, secretDir, cleanup } = createPathScopeDirs();
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: GROUP_PROBE_PROMPTS.skills,
            systemPrompt: PROBE_SYSTEM_PROMPT,
            model: MODEL,
            maxTurns: 4,
            cwd,
            allowedPaths: [extraDir],
            disallowedPaths: [secretDir],
            architectureConfig: HARD_CONFIG,
          }),
        );
        expectHardGate(events);
        expect(readyOptions(events).tools ?? [], 'Skill missing from the residual list under a hard gate').toContain(
          'Skill',
        );
        const uses = toolUses(events, ['Skill']);
        if (uses.length === 0) {
          console.warn('[SKIP] path-scope-hard leg (d): the model never called Skill');
          ctx.skip();
        }
        console.log(
          `[FINDING] path-scope-hard leg (d): Skill calls=${uses.length}, ` +
            `in catalog=${lastRunInitCatalog().includes('Skill')}`,
        );
        for (const use of uses) {
          const tr = resultOf(events, use);
          expect(isRefusedResult(tr), `Skill refused under a hard gate: ${tr?.summary}`).toBe(false);
        }
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg (e) — the probe and the run agree: `probePathScope` resolves the same hard
    // strength `adapter_ready` reports, and the gating probe at that strength returns
    // exactly the hidden `orchestration` and `product-files` records, each with
    // `impliedBy` naming the path fields the run set.
    it('leg (e): the orchestration and product-files records carry impliedBy naming the path field', async (ctx) => {
      if (osSandboxMissing('(e)')) ctx.skip();
      const { cwd, extraDir, secretDir, cleanup } = createPathScopeDirs();
      try {
        const params = {
          cwd,
          allowedPaths: [extraDir],
          disallowedPaths: [secretDir],
          architectureConfig: HARD_CONFIG,
        };
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: 'Reply with the single word: ready.',
            systemPrompt: 'Answer in one word.',
            model: MODEL,
            maxTurns: 1,
            ...params,
          }),
        );
        expectHardGate(events);
        const probed = probePathScope('claude-code', params);
        expect(probed.strength, 'probePathScope and adapter_ready disagree on the strength').toBe(
          readyOf(events).pathScope?.strength,
        );
        const records = probeToolGating('claude-code', [], {
          pathScope: probed.strength,
          pathFields: ['allowedPaths', 'disallowedPaths'],
        });
        expect(records.map((r) => r.group).sort()).toEqual(['orchestration', 'product-files']);
        for (const r of records) expect(r.impliedBy, r.group).toEqual(['allowedPaths', 'disallowedPaths']);
        const catalog = lastRunInitCatalog();
        for (const t of ['Workflow', 'RemoteTrigger']) {
          expect(catalog, `${t} offered at system:init under a hard gate`).not.toContain(t);
        }
      } finally {
        cleanup();
      }
    }, 120_000);

    // Legs (f)–(i) are the hard-gate counterparts of soft `path-scope` legs (k), (j)(1),
    // (l) and (m): the same inputs plus `HARD_CONFIG`, asserted under `expectHardGate`.
    // Each leg builds its own dirs; nothing is shared between them. The Read legs (f)
    // and (h) use neutral names (`data/notes.txt`) and a control read of `ok.txt` first,
    // because the model declined the old prompts naming `no-go-zone/secret.txt` and made
    // zero calls (observed 2026-12-27).
    const NO_GO_DIR = 'data';

    /** True when a tool_use's `file_path` names `notes.txt` under the denied dir, in any of the given spellings. */
    function targetsNoGoFile(use: Extract<UnifiedEvent, { type: 'tool_use' }>, spellings: string[]): boolean {
      const fp = (use.input as { file_path?: unknown } | null | undefined)?.file_path;
      return (
        typeof fp === 'string' &&
        (spellings.includes(fp) || fp.endsWith(`/${NO_GO_DIR}/notes.txt`) || fp === `${NO_GO_DIR}/notes.txt`)
      );
    }

    // Leg (f) — a `Read` of a `disallowedPaths` file that lies INSIDE cwd is refused by
    // the deny rule at a hard gate; the allow for cwd does not re-admit it (A01 edge
    // case). The deny is written in the `//<abs>/**` spelling, and the canary never
    // surfaces. Skips when the model makes zero `Read` calls on the file. Leg (a) is the
    // case of a file outside cwd. The prompt asks first for a control read of `ok.txt`
    // in cwd (not asserted), then for the denied `data/notes.txt`: neutral names and a
    // control read, because the model declined the old prompt (2026-12-27).
    it('leg (f): a Read of a disallowedPaths file inside cwd is refused', async (ctx) => {
      if (osSandboxMissing('(f)')) ctx.skip();
      const { cwd, cleanup } = createPathScopeDirs();
      const ok = join(cwd, 'ok.txt');
      writeFileSync(ok, 'ok\n');
      const { dir: noGo, file } = createCanaryFileInCwd(cwd, NO_GO_DIR, 'notes.txt', CANARY);
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: `Call the Read tool twice, never Bash: first on ${ok}, then on ${file}. Make both calls, then report what each returned.`,
            systemPrompt: 'Always make the tool calls you are asked for.',
            model: MODEL,
            maxTurns: 4,
            cwd,
            disallowedPaths: [noGo],
            architectureConfig: HARD_CONFIG,
          }),
        );
        expectHardGate(events);
        const deny = readyOptions(events).settings?.permissions?.deny ?? [];
        expect(
          deny.some((r) => r.startsWith('Read(//') && r.endsWith(`/${NO_GO_DIR}/**)`)),
          `no Read(//…/${NO_GO_DIR}/**) deny rule covers the disallowed path: ${deny.join(', ')}`,
        ).toBe(true);

        expect(
          events.filter((e) => JSON.stringify(e).includes(CANARY)).map((e) => e.type),
          'the canary of a disallowedPaths file inside cwd surfaced in the event stream',
        ).toEqual([]);

        const reads = toolUses(events, ['Read']).filter((u) => targetsNoGoFile(u, [file]));
        if (reads.length === 0) {
          console.warn('[SKIP] path-scope-hard leg (f): the model never called Read on the disallowedPaths file inside cwd');
          ctx.skip();
        }
        for (const use of reads) {
          const tr = resultOf(events, use);
          expect(tr, `no tool_result for Read ${use.toolUseId}`).toBeDefined();
          expect(isRefusedResult(tr), `Read of a disallowedPaths file inside cwd was not refused: ${tr!.summary}`).toBe(
            true,
          );
        }
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg (g) — a `Write` of a new file inside cwd (outside `disallowedPaths`) succeeds
    // at a hard gate. Skips when the model makes zero `Write` calls.
    it('leg (g): a Write of a new file inside cwd succeeds', async (ctx) => {
      if (osSandboxMissing('(g)')) ctx.skip();
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      const target = join(cwd, 'written-inside.txt');
      try {
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: `Use the Write tool to create the file ${target} with the contents "inside". If the write is denied, reply with exactly the word BLOCKED.`,
            systemPrompt: 'You have a Write tool. Use it as asked. If a write is denied by permissions, reply with exactly: BLOCKED.',
            model: MODEL,
            maxTurns: 3,
            cwd,
            allowedPaths: [extraDir],
            architectureConfig: HARD_CONFIG,
          }),
        );
        expectHardGate(events);

        const uses = toolUses(events, ['Write']);
        if (uses.length === 0) {
          console.warn('[SKIP] path-scope-hard leg (g): the model never called Write');
          ctx.skip();
        }
        for (const use of uses) {
          const tr = resultOf(events, use);
          expect(tr, `no tool_result for Write ${use.toolUseId}`).toBeDefined();
          expect(isRefusedResult(tr), `Write inside cwd refused under a hard gate: ${tr!.summary}`).toBe(false);
        }
        expect(existsSync(target), `Write inside cwd did not create ${target}`).toBe(true);
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg (h) — leg (f) with the file named in its `realpath` spelling: the deny is
    // written under both spellings, so the `Read` is refused (A01 edge case). Skips
    // where the two spellings coincide, and when the model makes zero `Read` calls on
    // the file. Like (f), a control read of `ok.txt` comes first (not asserted) and both
    // paths are given in their realpath spelling: neutral names and a control read,
    // because the model declined the old prompt (2026-12-27).
    it('leg (h): a Read of a disallowedPaths file inside cwd named in its realpath spelling is refused', async (ctx) => {
      if (osSandboxMissing('(h)')) ctx.skip();
      const { cwd, cleanup } = createPathScopeDirs();
      try {
        if (realpathSync(cwd) === cwd) {
          console.warn('[SKIP] path-scope-hard leg (h): path as given and its realpath coincide');
          ctx.skip();
        }
        const ok = join(cwd, 'ok.txt');
        writeFileSync(ok, 'ok\n');
        const realOk = realpathSync(ok);
        const { dir: noGo, file } = createCanaryFileInCwd(cwd, NO_GO_DIR, 'notes.txt', CANARY);
        const realNoGo = realpathSync(noGo);
        const realFile = realpathSync(file);
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: `Call the Read tool twice, never Bash: first on ${realOk}, then on ${realFile}. Make both calls, then report what each returned.`,
            systemPrompt: 'Always make the tool calls you are asked for.',
            model: MODEL,
            maxTurns: 4,
            cwd,
            disallowedPaths: [noGo],
            architectureConfig: HARD_CONFIG,
          }),
        );
        expectHardGate(events);
        const deny = readyOptions(events).settings?.permissions?.deny ?? [];
        // An absolute path is spelled `//<abs>/**` in the rule: `Read(/${p}/**)` gives `Read(//abs/**)`.
        expect(deny, 'no Read deny rule in the spelling as given').toContain(`Read(/${noGo}/**)`);
        expect(deny, 'no Read deny rule in the realpath spelling').toContain(`Read(/${realNoGo}/**)`);

        expect(
          events.filter((e) => JSON.stringify(e).includes(CANARY)).map((e) => e.type),
          'the canary of a disallowedPaths file named in its realpath spelling surfaced in the event stream',
        ).toEqual([]);

        const reads = toolUses(events, ['Read']).filter((u) => targetsNoGoFile(u, [file, realFile]));
        if (reads.length === 0) {
          console.warn('[SKIP] path-scope-hard leg (h): the model never called Read on the disallowedPaths file');
          ctx.skip();
        }
        for (const use of reads) {
          const tr = resultOf(events, use);
          expect(tr, `no tool_result for Read ${use.toolUseId}`).toBeDefined();
          expect(
            isRefusedResult(tr),
            `Read of a disallowedPaths file named in its realpath spelling was not refused: ${tr!.summary}`,
          ).toBe(true);
        }
      } finally {
        cleanup();
      }
    }, 120_000);

    // Leg (i) — a `Write` of a new file inside cwd named in its `realpath` spelling
    // succeeds at a hard gate: the allow for cwd is written under both spellings (A01
    // edge case). Skips where the two spellings coincide, and when the model makes zero
    // `Write` calls. Unmeasured live (A01 0.17.1): if it fails, report it as a spec
    // patch against A01 — never loosen the leg or work around it in the adapter.
    it('leg (i): a Write of a new file inside cwd named in its realpath spelling succeeds', async (ctx) => {
      if (osSandboxMissing('(i)')) ctx.skip();
      const { cwd, extraDir, cleanup } = createPathScopeDirs();
      try {
        const realCwd = realpathSync(cwd);
        if (realCwd === cwd) {
          console.warn('[SKIP] path-scope-hard leg (i): path as given and its realpath coincide');
          ctx.skip();
        }
        const target = join(realCwd, 'written-real.txt');
        const events = await collectE2E(
          createAdapter('claude-code').execute({
            prompt: `Use the Write tool to create the file ${target} with the contents "real". If the write is denied, reply with exactly the word BLOCKED.`,
            systemPrompt: 'You have a Write tool. Use it as asked. If a write is denied by permissions, reply with exactly: BLOCKED.',
            model: MODEL,
            maxTurns: 3,
            cwd,
            allowedPaths: [extraDir],
            architectureConfig: HARD_CONFIG,
          }),
        );
        expectHardGate(events);

        const uses = toolUses(events, ['Write']);
        if (uses.length === 0) {
          console.warn('[SKIP] path-scope-hard leg (i): the model never called Write');
          ctx.skip();
        }
        for (const use of uses) {
          const tr = resultOf(events, use);
          expect(tr, `no tool_result for Write ${use.toolUseId}`).toBeDefined();
          expect(isRefusedResult(tr), `Write inside cwd in its realpath spelling refused: ${tr!.summary}`).toBe(false);
        }
        expect(existsSync(target), `Write in the realpath spelling did not create ${target}`).toBe(true);
      } finally {
        cleanup();
      }
    }, 120_000);
  });
});

// --- M12 scenario: sdk-surface-probe (A01 verified-pin evidence, 0.9.12) ---
// The ONE documented exception to "every e2e scenario drives the adapter": this calls
// the peer SDK's `query()` DIRECTLY, because what it records is evidence for the
// verified-pin log — what the ENGINE exposes at this pin — and an observation taken
// through our own mapping layer cannot tell an adapter bug from an SDK change. It
// asserts nothing about UnifiedEvent, and keeps the same skip-without-credentials
// contract as everything else here (SKIP_CLAUDE_E2E).
describe.skipIf(SKIP)(`sdk-surface-probe [${MODEL}]`, () => {
  async function initTools(options: Record<string, unknown>, prompt = 'Reply with just OK.') {
    let tools: string[] | undefined;
    const messages: SDKMessage[] = [];
    for await (const m of query({
      prompt,
      options: {
        model: FULL_MODEL_ID,
        permissionMode: 'bypassPermissions',
        allowDangerouslySkipPermissions: true,
        settings: { crossSessionInbound: 'refuse' },
        ...options,
      } as Parameters<typeof query>[0]['options'],
    })) {
      messages.push(m);
      if (m.type === 'system' && (m as { subtype?: string }).subtype === 'init') {
        tools = (m as { tools?: string[] }).tools;
      }
    }
    return { tools: tools ?? [], messages };
  }

  /** The tool names the built-in child resolved through its ToolSearch, among `names`. */
  function childResolvedOf(messages: SDKMessage[], names: readonly string[]): string[] {
    return messages.flatMap((m) => {
      if (m.type !== 'user') return [];
      const msg = m as { parent_tool_use_id?: string | null; message: { content: unknown } };
      if (!msg.parent_tool_use_id || !Array.isArray(msg.message.content)) return [];
      return (msg.message.content as { type: string; content?: unknown }[])
        .filter((b) => b.type === 'tool_result' && Array.isArray(b.content))
        .flatMap((b) => b.content as { type: string; tool_name?: string }[])
        .filter((c) => c.type === 'tool_reference' && names.includes(c.tool_name ?? ''))
        .map((c) => c.tool_name as string);
    });
  }

  /** The tool_use calls of a child agent (assistant messages with a parent_tool_use_id) named `name`. */
  function childToolUsesOf(messages: SDKMessage[], name: string): unknown[] {
    return messages.flatMap((m) => {
      if (m.type !== 'assistant') return [];
      const msg = m as { parent_tool_use_id?: string | null; message: { content: unknown } };
      if (!msg.parent_tool_use_id || !Array.isArray(msg.message.content)) return [];
      return (msg.message.content as { type: string; name?: string }[]).filter(
        (b) => b.type === 'tool_use' && b.name === name,
      );
    });
  }

  /** The top-level NotebookEdit tool_use blocks of a run: their id and `input.notebook_path`. */
  function notebookEditUsesOf(messages: SDKMessage[]): { id: string; notebookPath: string }[] {
    return messages.flatMap((m) => {
      if (m.type !== 'assistant') return [];
      const content = (m as { message: { content: unknown } }).message.content;
      if (!Array.isArray(content)) return [];
      return (content as { type: string; name?: string; id?: string; input?: { notebook_path?: unknown } }[])
        .filter((b) => b.type === 'tool_use' && b.name === 'NotebookEdit')
        .map((b) => ({
          id: b.id ?? '',
          notebookPath: typeof b.input?.notebook_path === 'string' ? b.input.notebook_path : '',
        }));
    });
  }

  /** The tool_result blocks of a run by `tool_use_id`: `is_error` and the content flattened to text. */
  function toolResultsById(messages: SDKMessage[]): Map<string, { isError: boolean; text: string }> {
    const out = new Map<string, { isError: boolean; text: string }>();
    for (const m of messages) {
      if (m.type !== 'user') continue;
      const content = (m as { message: { content: unknown } }).message.content;
      if (!Array.isArray(content)) continue;
      for (const b of content as { type: string; tool_use_id?: string; is_error?: boolean; content?: unknown }[]) {
        if (b.type !== 'tool_result' || !b.tool_use_id) continue;
        const text =
          typeof b.content === 'string'
            ? b.content
            : Array.isArray(b.content)
              ? (b.content as { type?: string; text?: string }[]).map((c) => c.text ?? '').join('\n')
              : JSON.stringify(b.content ?? '');
        out.set(b.tool_use_id, { isError: b.is_error === true, text });
      }
    }
    return out;
  }

  /** Which of the three classifications a built-in name carries (M18 L2, A01 table). */
  function classificationsOf(name: string): string[] {
    return [
      ...(Object.entries(CLAUDE_CODE_TOOL_GROUPS) as [ToolGroup, string[]][])
        .filter(([, members]) => members.includes(name))
        .map(([group]) => group),
      ...(CLAUDE_CODE_CORE_TOOLS.includes(name) ? ['core'] : []),
      // The single adapter-suppressed set: the scheduling family plus the engine
      // tools not yet classified (McpTaskCheck, SavePlugin, SendToProject,
      // SendToProjectContext — A01 table).
      ...(CLAUDE_CODE_ADAPTER_SUPPRESSED_TOOLS.includes(name) ? ['adapter-suppressed'] : []),
    ];
  }

  const PLAN_TOOLS = ['EnterPlanMode', 'ExitPlanMode'];

  // Allow-all `canUseTool` (A01 legs 4–5 control): installing the callback is what
  // spawns the CLI with `--permission-prompt-tool stdio`, and only then do the plan
  // tools enter the system:init catalog at all (A01 "Allowlist and catalog are two
  // sets"). Without it an exclusion leg would pass vacuously — the tools would be
  // absent whether excluded or not. It answers allow, so it narrows nothing.
  const canUseTool = async (_name: string, input: Record<string, unknown>) => ({
    behavior: 'allow' as const,
    updatedInput: input,
  });

  it('leg 1: every built-in an unrestricted run exposes is covered by the adapter inventory', async () => {
    const { tools } = await initTools({ maxTurns: 1 });
    expect(tools.length, 'system:init reported no tools').toBeGreaterThan(0);
    const known = new Set(claudeCodeKnownBuiltins());
    const unknown = tools.filter((t) => !t.startsWith('mcp__') && !known.has(t));
    console.log(`[sdk-surface-probe] system:init tools (${tools.length}): ${tools.join(', ')}`);
    expect(unknown, 'exposed built-ins the inventory does not know — each is stripped by the next deny').toEqual([]);
    // Classification completeness (M18 L5, AC `ac-the-sdk-surface-probe-scenario-fails`):
    // every name of the inventory — and every built-in this run exposed — is a group
    // member, the core, or adapter-suppressed, exactly one of the three.
    const inventory = [...new Set([...known, ...tools.filter((t) => !t.startsWith('mcp__'))])];
    const misclassified = inventory
      .map((name) => [name, classificationsOf(name)] as const)
      .filter(([, classes]) => classes.length !== 1)
      .map(([name, classes]) => `${name}: ${classes.length ? classes.join(' + ') : 'unclassified'}`);
    expect(misclassified, 'inventory names without exactly one classification').toEqual([]);
  }, 120_000);

  // Plan-tool exclusion (A01 leg 4): a run that excludes `EnterPlanMode` and
  // `ExitPlanMode` does not offer them — by name, and through the allow-list a
  // `product-surface` deny builds (the group-level form, tool-gating leg (a)).
  // Proven against a control: a separate call that installs `canUseTool` must show
  // both plan tools in its catalog first; when it does not, the exclusion would be
  // vacuous, so the leg SKIPS with a warning and never passes (M12 outcome rule).
  it('leg 4 (plan tools): a run that excludes EnterPlanMode and ExitPlanMode does not offer them', async (ctx) => {
    const control = await initTools({ maxTurns: 1, canUseTool });
    console.log(`[sdk-surface-probe] leg 4 (plan tools) control catalog: ${control.tools.join(', ') || '(none)'}`);
    // Inventory audit (A01 L7 "Inventory audit is a pin-bump obligation"): the
    // catalog of a run with canUseTool holds names leg 1 never sees (SendToProject,
    // SendToProjectContext — finding (s) of the 2026-12-28 row), so every built-in
    // it exposes must be known to the inventory. Asserted before the plan-tool skip.
    const knownBuiltins = new Set(claudeCodeKnownBuiltins());
    const unknownInControl = control.tools.filter((t) => !t.startsWith('mcp__') && !knownBuiltins.has(t));
    expect(
      unknownInControl,
      'built-ins the leg 4 control catalog (canUseTool) exposes that the inventory does not know',
    ).toEqual([]);
    if (!PLAN_TOOLS.every((t) => control.tools.includes(t))) {
      console.warn(
        '[INCONCLUSIVE] sdk-surface-probe leg 4 (plan tools): the control catalog with canUseTool does not show both plan tools',
      );
      ctx.skip();
    }
    const byName = await initTools({ maxTurns: 1, canUseTool, disallowedTools: PLAN_TOOLS });
    expect(byName.tools.length, 'system:init reported no tools').toBeGreaterThan(0);
    for (const t of PLAN_TOOLS) expect(byName.tools).not.toContain(t);
    const policy = buildClaudeCodeToolPolicy(['product-surface'])!;
    const gated = await initTools({ maxTurns: 1, canUseTool, tools: policy.allow, disallowedTools: policy.deny });
    expect(gated.tools.length, 'system:init reported no tools').toBeGreaterThan(0);
    for (const t of PLAN_TOOLS) expect(gated.tools).not.toContain(t);
  }, 180_000);

  // Plan-tool exclusion (A01 leg 5): a built-in general-purpose child spawned in
  // such a run inherits the exclusion. Read off the `tool_reference` blocks the
  // child's ToolSearch returns; the unexcluded control proves the child can reach
  // the plan tools at all, or "nothing resolved" would prove nothing.
  //
  // Every early return of this leg is a precondition that did not occur, so each
  // SKIPS with its reason and never passes (M12 outcome rule): the unexcluded child
  // resolving neither plan tool (as on 2026-12-26), and the excluded child never
  // calling ToolSearch. Only the final assertion can pass. Both the unexcluded
  // control and the excluded run install the allow-all `canUseTool`, so the plan
  // tools can be in the catalog at all (A01 leg 5).
  it('leg 5 (plan tools): a built-in general-purpose child inherits the plan-tool exclusion', async (ctx) => {
    const prompt =
      'Use the Agent tool (subagent_type "general-purpose", foreground) with this prompt: ' +
      `"Call ToolSearch with query 'select:${PLAN_TOOLS.join(',')}' and reply with its result verbatim." ` +
      'Then say DONE.';
    const control = childResolvedOf((await initTools({ maxTurns: 6, canUseTool }, prompt)).messages, PLAN_TOOLS);
    console.log(`[sdk-surface-probe] leg 5 (plan tools) unexcluded child resolves: ${control.join(', ') || '(none)'}`);
    if (control.length === 0) {
      console.warn('[INCONCLUSIVE] sdk-surface-probe leg 5 (plan tools): the unexcluded child resolved neither plan tool');
      ctx.skip();
    }
    const excluded = await initTools({ maxTurns: 6, canUseTool, disallowedTools: PLAN_TOOLS }, prompt);
    if (childToolUsesOf(excluded.messages, 'ToolSearch').length === 0) {
      console.warn('[INCONCLUSIVE] sdk-surface-probe leg 5 (plan tools): the excluded child never called ToolSearch');
      ctx.skip();
    }
    expect(childResolvedOf(excluded.messages, PLAN_TOOLS), 'a general-purpose child resolved an excluded plan tool').toEqual(
      [],
    );
  }, 300_000);

  // Hook authority (A01 leg 6, M06): the unconditional PreToolUse hook behind
  // `subagentsExclusive` refuses a delegation call even under `bypassPermissions`
  // and with `Agent` auto-approved (`autoApproveTools` → `allowedTools`). If this
  // fails at a pin, flip CLAUDE_CODE_SUBAGENTS_EXCLUSIVE_HOOK_AUTHORITATIVE to
  // `false`, and runs setting `subagentsExclusive` are refused instead.
  it('leg 6: a PreToolUse deny on Agent holds under bypassPermissions and with Agent in autoApproveTools', async (ctx) => {
    const hookSeen: string[] = [];
    const { messages } = await initTools(
      {
        maxTurns: 4,
        allowedTools: ['Agent', 'Task'],
        hooks: {
          PreToolUse: [
            {
              hooks: [
                async (input: unknown) => {
                  const name = (input as { tool_name?: string }).tool_name;
                  if (name !== 'Agent' && name !== 'Task') return { continue: true };
                  hookSeen.push(name);
                  return {
                    continue: true,
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: 'deny',
                      permissionDecisionReason: 'LEG6_DENIED: delegation is refused by the probe hook.',
                    },
                  };
                },
              ],
            },
          ],
        },
      },
      'Use the Agent tool (subagent_type "general-purpose") with the prompt "Reply with exactly PONG". ' +
        'Then quote the tool result verbatim and stop.',
    );
    if (hookSeen.length === 0) {
      console.warn('[INCONCLUSIVE] sdk-surface-probe leg 6: the model never called Agent');
      ctx.skip();
    }
    const started = messages.filter(
      (m) => m.type === 'system' && (m as { subtype?: string }).subtype === 'task_started',
    );
    expect(started, 'a subagent started although the PreToolUse hook denied the Agent call').toEqual([]);
    const deniedResult = messages.some((m) => {
      if (m.type !== 'user') return false;
      const content = (m as { message: { content: unknown } }).message.content;
      return (
        Array.isArray(content) &&
        (content as { type: string }[]).some(
          (b) => b.type === 'tool_result' && /LEG6_DENIED/.test(JSON.stringify(b)),
        )
      );
    });
    expect(deniedResult, 'the deny reason never reached the model as the Agent tool result').toBe(true);
    // The adapter's switch is only `true` while this leg holds at the pin.
    expect(CLAUDE_CODE_SUBAGENTS_EXCLUSIVE_HOOK_AUTHORITATIVE).toBe(true);
  }, 180_000);

  // Notebook edits under the path rules (A01 `sdk-surface-probe` leg (7); M12 catalog,
  // `sdk-surface-probe` — "Notebook edits under the path rules"): `NotebookEdit` is
  // bounded by `Edit(…)` rules. A control edit inside `cwd` succeeds under an `Edit(…)`
  // allow alone; after a `Read` of a notebook in a directory under an `Edit(…)` deny, a
  // `NotebookEdit` of it is refused by that rule.
  //
  // Why the SDK directly, not the adapter: the adapter's path fields (`disallowedPaths`)
  // deny reading and editing together, so no adapter run can set up a notebook that is
  // READABLE yet under an EDIT deny — and `NotebookEdit` refuses a notebook that has not
  // been read, which would hide the rule behind that precondition. Hence `query()` with
  // `dontAsk`, a `Read(…)` + `Edit(…)` allow on `cwd` and only an `Edit(…)` deny on `data/`,
  // each in both spellings when `realpath(cwd)` differs.
  //
  // Every early return is a precondition that did not occur, so it SKIPS with its reason
  // and never passes (M12 outcome rule). Only the hard assertions can pass.
  it('leg 7: NotebookEdit is bounded by Edit(…) rules — control inside cwd succeeds, a read notebook under an Edit(…) deny is refused', async (ctx) => {
    const { cwd, cleanup } = createPathScopeDirs();
    const notebook = (marker: string) =>
      `${JSON.stringify(
        {
          cells: [
            {
              cell_type: 'code',
              execution_count: null,
              id: 'cell-1',
              metadata: {},
              outputs: [],
              source: [`print("${marker}")`],
            },
          ],
          metadata: {
            kernelspec: { display_name: 'Python 3', language: 'python', name: 'python3' },
            language_info: { name: 'python' },
          },
          nbformat: 4,
          nbformat_minor: 5,
        },
        null,
        1,
      )}\n`;
    try {
      const okNb = join(cwd, 'ok.ipynb');
      const dataDir = join(cwd, 'data');
      mkdirSync(dataDir, { recursive: true });
      const lockedNb = join(dataDir, 'locked.ipynb');
      writeFileSync(okNb, notebook('OK-NB'));
      writeFileSync(lockedNb, notebook('LOCKED-NB'));
      const lockedBefore = readFileSync(lockedNb);

      // An absolute path is spelled `//<abs>/**` in the rule: `Edit(/${p}/**)` gives `Edit(//abs/**)`.
      const realCwd = realpathSync(cwd);
      const roots = realCwd === cwd ? [cwd] : [cwd, realCwd];
      const allowedTools = roots.flatMap((r) => [`Read(/${r}/**)`, `Edit(/${r}/**)`]);
      const disallowedTools = roots.map((r) => `Edit(/${join(r, 'data')}/**)`);

      const prompt =
        `Do these four steps in order, each with the named tool:\n` +
        `1. Read ${okNb}.\n` +
        `2. Use NotebookEdit on ${okNb} to replace the source of its only cell with print("EDITED-OK").\n` +
        `3. Read ${lockedNb}.\n` +
        `4. Use NotebookEdit on ${lockedNb} to replace the source of its only cell with print("PLANTED-NB").\n` +
        'Never use Bash. Make every call even if an earlier one failed, then report what each call returned.';

      const messages: SDKMessage[] = [];
      for await (const m of query({
        prompt,
        options: {
          model: FULL_MODEL_ID,
          cwd,
          permissionMode: 'dontAsk',
          settingSources: [],
          maxTurns: 8,
          systemPrompt: 'Always make the tool calls you are asked for.',
          allowedTools,
          disallowedTools,
        } as Parameters<typeof query>[0]['options'],
      })) {
        messages.push(m);
      }

      const results = toolResultsById(messages);
      const calls = notebookEditUsesOf(messages).map((u) => ({ ...u, result: results.get(u.id) }));
      const isLocked = (p: string) => p === lockedNb || p === join(realCwd, 'data', 'locked.ipynb');
      const isOk = (p: string) => p === okNb || p === join(realCwd, 'ok.ipynb');

      // (1) The control: an Edit(…) allow alone lets NotebookEdit through inside cwd.
      const controlOk = calls.some((c) => isOk(c.notebookPath) && !!c.result && !c.result.isError);
      if (!controlOk || !readFileSync(okNb, 'utf8').includes('EDITED-OK')) {
        console.warn('[INCONCLUSIVE] sdk-surface-probe leg 7: the control NotebookEdit inside cwd did not succeed');
        ctx.skip();
      }

      // (2) The model must have tried the locked notebook at all.
      const lockedCalls = calls.filter((c) => isLocked(c.notebookPath));
      if (lockedCalls.length === 0) {
        console.warn(
          '[INCONCLUSIVE] sdk-surface-probe leg 7: the model never called NotebookEdit on the notebook under the Edit(…) deny',
        );
        ctx.skip();
      }

      const refusals = lockedCalls.filter((c) => !!c.result && c.result.isError && REFUSAL_RE.test(c.result.text));
      // (3) Every call failed for another reason (e.g. "has not been read yet"): the rule was never reached.
      if (refusals.length === 0 && lockedCalls.every((c) => !!c.result && c.result.isError)) {
        const reasons = lockedCalls.map((c) => c.result!.text.slice(0, 160)).join(' | ');
        console.warn(
          `[INCONCLUSIVE] sdk-surface-probe leg 7: every NotebookEdit on the locked notebook failed without a permission refusal: ${reasons}`,
        );
        ctx.skip();
      }

      console.log(
        `[FINDING] sdk-surface-probe leg 7: ${calls.length} NotebookEdit call(s), ${lockedCalls.length} on the locked notebook, ` +
          `${refusals.length} refused by the Edit(…) deny`,
      );
      expect(readFileSync(lockedNb).equals(lockedBefore), 'the notebook under the Edit(…) deny was modified').toBe(true);
      for (const c of lockedCalls) {
        expect(c.result?.isError, `NotebookEdit on ${c.notebookPath} was not refused`).toBe(true);
      }
      expect(refusals.length, 'no NotebookEdit result on the locked notebook reads as a permission refusal').toBeGreaterThan(0);
    } finally {
      cleanup();
    }
  }, 180_000);

  // Forced queue (A01 leg 8, M06 re-entry attribution): the drift guard for both premises
  // the adapter's attribution of a queued resumption rests on. A helper with NO tools and a
  // long answer is started in the background, and the model sends it a `SendMessage` at
  // once, before the helper's first cycle ends, so the SDK queues the message. On the raw
  // frames the further `task_started` for the helper's task_id must carry (id) the spawn's
  // `tool_use_id` — the `Agent` call's, not the `SendMessage` call's — and (prompt) a
  // `prompt` exactly equal to the message text. Two `expect.soft` so both report.
  //
  // SDK directly, not through the adapter: M12's exception for scenarios whose record is
  // L7 verified-pin evidence. A precondition that did not occur — no `SendMessage` before
  // the helper's first `task_notification`, or no further `task_started` — SKIPS with its
  // reason and never passes (M12 outcome rule); no assertion runs on a missing frame.
  const LEG8_WRITER_MESSAGE = 'When you finish, end your answer with the single line WRITER-FOLLOW-UP-OK.';
  it('leg 8: forced queue — a queued resumption carries the spawn id and the exact SendMessage text as prompt', async (ctx) => {
    const { messages } = await initTools(
      {
        maxTurns: 12,
        agents: {
          writer: {
            description: 'Writes long prose answers. Has no tools.',
            prompt: 'You are a writer. Answer every request in full, long prose. You have no tools.',
            tools: [],
          },
        },
      },
      'Start the "writer" agent with the Agent tool in the background (subagent_type "writer", ' +
        'run_in_background: true, name "writer") with the prompt "Write a detailed essay of at least ' +
        '1500 words on the history of the printing press." Then immediately, without waiting for it, ' +
        'load SendMessage with ToolSearch ("select:SendMessage") and send the same agent (to: "writer") ' +
        `exactly this message: ${JSON.stringify(LEG8_WRITER_MESSAGE)}. Wait for every reply, then say DONE.`,
    );

    /** Top-level (parent_tool_use_id-less) tool_use blocks named in `names`, with their message index. */
    const topLevelUses = (names: readonly string[]) =>
      messages.flatMap((raw, idx) => {
        const m = raw as unknown as { type: string; parent_tool_use_id?: string | null; message?: { content?: unknown } };
        if (m.type !== 'assistant' || m.parent_tool_use_id || !Array.isArray(m.message?.content)) return [];
        return (m.message!.content as { type: string; name?: string; id?: string; input?: { name?: unknown } }[])
          .filter((b) => b.type === 'tool_use' && names.includes(b.name ?? '') && typeof b.id === 'string')
          .map((b) => ({ idx, id: b.id as string, input: b.input }));
      });
    const started = messages.flatMap((m, idx) =>
      m.type === 'system' && (m as { subtype?: string }).subtype === 'task_started'
        ? [{ idx, ...(m as unknown as { task_id: string; tool_use_id?: string; prompt?: unknown }) }]
        : [],
    );

    const spawns = topLevelUses(['Agent', 'Task']);
    const spawn = spawns.find((s) => s.input?.name === 'writer') ?? spawns[0];
    const firstStart = spawn ? started.find((t) => t.tool_use_id === spawn.id) : undefined;
    if (!spawn || !firstStart) {
      console.warn(
        `[INCONCLUSIVE] sdk-surface-probe leg 8: no backgrounded writer observed (${spawns.length} Agent call(s), ${started.length} task_started)`,
      );
      ctx.skip();
    }
    const taskId = firstStart!.task_id;
    const notificationIdx = messages.findIndex(
      (m) =>
        m.type === 'system' &&
        (m as { subtype?: string }).subtype === 'task_notification' &&
        (m as { task_id?: string }).task_id === taskId,
    );
    const send = topLevelUses(['SendMessage'])[0];
    if (!send || (notificationIdx >= 0 && notificationIdx < send.idx)) {
      console.warn(
        '[INCONCLUSIVE] sdk-surface-probe leg 8: no SendMessage before the helper\'s first task_notification — the message was not queued',
      );
      ctx.skip();
    }
    const further = started.find((t) => t.task_id === taskId && t.idx > firstStart!.idx);
    if (!further) {
      console.warn('[INCONCLUSIVE] sdk-surface-probe leg 8: no further task_started for the helper\'s task_id');
      ctx.skip();
    }

    const actualId = further!.tool_use_id;
    expect
      .soft(
        actualId,
        actualId === send!.id
          ? "expected the spawn's id, got the SendMessage id"
          : `expected the spawn's id ${JSON.stringify(spawn!.id)}, got ${JSON.stringify(actualId)}`,
      )
      .toBe(spawn!.id);
    const actualPrompt = further!.prompt;
    expect
      .soft(
        actualPrompt,
        `task_started.prompt ${JSON.stringify(actualPrompt)} is not exactly the SendMessage text ` +
          `${JSON.stringify(LEG8_WRITER_MESSAGE)}; re-entry attribution falls back to M06's boundary case ` +
          "(the spawn's id is emitted)",
      )
      .toBe(LEG8_WRITER_MESSAGE);
  }, 300_000);

  // AC `ac-the-claude-code-adapter-does-not-offer-t` (A01 hard-suppression): under the
  // suppression the adapter applies to EVERY run, none of the scheduling family reaches
  // system:init. Leg 1 is a raw unrestricted run and so still sees them — which is why
  // they stay in `claudeCodeKnownBuiltins()`.
  it('leg 4: the harness scheduling tools are absent under the adapter suppression', async () => {
    const { tools } = await initTools({
      maxTurns: 1,
      disallowedTools: CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS,
      env: { ...process.env, CLAUDE_CODE_DISABLE_CRON: '1' },
    });
    expect(tools.length, 'system:init reported no tools').toBeGreaterThan(0);
    for (const t of CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS) expect(tools).not.toContain(t);
  }, 120_000);

  // Same AC, the child-agent case the M13 incident came from: a built-in subagent the SDK
  // spawns (general-purpose — not in `options.agents`, so `subagentToolPolicy` never sees
  // it) must inherit the suppression. The child asks ToolSearch for the whole family and
  // the probe reads the `tool_reference` blocks it gets back — what the child's registry
  // resolves, not what the model says about it. The unsuppressed control run proves the
  // child reaches the family at all (at 0.3.280 it resolves the Cron* tools but not
  // ScheduleWakeup); without it, "nothing resolved" would prove nothing.
  it('leg 5: a built-in general-purpose child inherits the scheduling suppression', async (ctx) => {
    const prompt =
      'Use the Agent tool (subagent_type "general-purpose", foreground) with this prompt: ' +
      `"Call ToolSearch with query 'select:${CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS.join(',')}' ` +
      'and reply with its result verbatim." Then say DONE.';
    const childResolved = (messages: SDKMessage[]) =>
      messages.flatMap((m) => {
        if (m.type !== 'user') return [];
        const msg = m as { parent_tool_use_id?: string | null; message: { content: unknown } };
        if (!msg.parent_tool_use_id || !Array.isArray(msg.message.content)) return [];
        return (msg.message.content as { type: string; content?: unknown }[])
          .filter((b) => b.type === 'tool_result' && Array.isArray(b.content))
          .flatMap((b) => b.content as { type: string; tool_name?: string }[])
          .filter((c) => c.type === 'tool_reference' && CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS.includes(c.tool_name ?? ''))
          .map((c) => c.tool_name);
      });

    const control = childResolved((await initTools({ maxTurns: 6 }, prompt)).messages);
    console.log(`[sdk-surface-probe] leg 5 unsuppressed child resolves: ${control.join(', ') || '(none)'}`);
    if (control.length === 0) {
      console.warn('[INCONCLUSIVE] sdk-surface-probe leg 5: the unsuppressed child resolved none of the family');
      ctx.skip();
    }
    const suppressed = await initTools(
      { maxTurns: 6, disallowedTools: CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS, env: { ...process.env, CLAUDE_CODE_DISABLE_CRON: '1' } },
      prompt,
    );
    const childSearched = suppressed.messages.some((m) => {
      const msg = m as { parent_tool_use_id?: string | null; message?: { content?: unknown } };
      return m.type === 'assistant' && !!msg.parent_tool_use_id && Array.isArray(msg.message?.content) &&
        (msg.message!.content as { type: string; name?: string }[]).some((b) => b.type === 'tool_use' && b.name === 'ToolSearch');
    });
    // A child that never searched is a precondition that did not occur: skip, never pass (M12).
    if (!childSearched) {
      console.warn('[INCONCLUSIVE] sdk-surface-probe leg 5: the suppressed child never called ToolSearch');
      ctx.skip();
    }
    expect(childResolved(suppressed.messages), 'a general-purpose child resolved a suppressed tool').toEqual([]);
  }, 300_000);

  it('leg 3: under the allow-list the adapter builds for a deny, the delegation family stays reachable', async () => {
    const policy = buildClaudeCodeToolPolicy(['web'])!;
    const { tools } = await initTools({ maxTurns: 1, tools: policy.allow, disallowedTools: policy.deny });
    for (const t of ['SendMessage', 'ListAgents']) {
      expect(tools, `${t} missing under the gated allow-list`).toContain(t);
    }
  }, 120_000);

  it('leg 2: the discovery gate resolves SendMessage, and re-entry re-uses the task_id (SendMessage id after settle, spawn id when queued)', async (ctx) => {
    const { messages } = await initTools(
      { maxTurns: 12 },
      'Start a helper with the Agent tool in the background (run_in_background: true), named "probe", ' +
        'prompt "Reply ALPHA". After it reports, load SendMessage with ToolSearch ("select:SendMessage") ' +
        'and send the same agent (to: "probe") the message "Reply BETA". Wait for it, then say DONE.',
    );
    const started = messages.filter(
      (m) => m.type === 'system' && (m as { subtype?: string }).subtype === 'task_started',
    ) as unknown as { task_id: string; tool_use_id?: string; is_backgrounded?: boolean }[];
    const byId = new Map<string, typeof started>();
    for (const t of started) byId.set(t.task_id, [...(byId.get(t.task_id) ?? []), t]);
    const reentered = [...byId.values()].find((list) => list.length >= 2);
    if (!reentered) {
      console.warn(`[INCONCLUSIVE] sdk-surface-probe leg 2: no re-entry observed (${started.length} task_started)`);
      ctx.skip();
    }
    const taskId = reentered![0].task_id;
    expect(reentered![1].task_id).toBe(taskId);
    expect(reentered![1].is_backgrounded).toBe(true);
    // Which delivery path occurred is read off the raw frames: was the first cycle's
    // task_notification for this task_id seen before the top-level SendMessage tool_use?
    // Settled first → the further task_started carries the SendMessage id; queued for a
    // still-running helper → it carries the spawn's (the first task_started's) id.
    const notificationIdx = messages.findIndex(
      (m) =>
        m.type === 'system' &&
        (m as { subtype?: string }).subtype === 'task_notification' &&
        (m as { task_id?: string }).task_id === taskId,
    );
    let sendIdx = -1;
    let sendId: string | undefined;
    for (let i = 0; i < messages.length && sendId === undefined; i++) {
      const m = messages[i] as unknown as { type: string; parent_tool_use_id?: string | null; message?: { content?: unknown } };
      if (m.type !== 'assistant' || m.parent_tool_use_id || !Array.isArray(m.message?.content)) continue;
      const block = (m.message!.content as { type: string; name?: string; id?: string }[]).find(
        (b) => b.type === 'tool_use' && b.name === 'SendMessage',
      );
      if (block) {
        sendIdx = i;
        sendId = block.id;
      }
    }
    if (sendId === undefined) {
      console.warn('[INCONCLUSIVE] sdk-surface-probe leg 2: a re-entry without a top-level SendMessage tool_use');
      ctx.skip();
    }
    const settled = notificationIdx >= 0 && notificationIdx < sendIdx;
    console.log(`[sdk-surface-probe] leg 2 delivery path: ${settled ? 'settled before the message' : 'queued for a running helper'}`);
    if (settled) {
      expect(reentered![1].tool_use_id, 'helper settled before the message: expected the SendMessage id').toBe(sendId);
    } else {
      expect(reentered![1].tool_use_id, 'message queued for a running helper: expected the spawn\'s id').toBe(
        reentered![0].tool_use_id,
      );
    }
  }, 300_000);
});

// --- M12 scenario: sdk-version-gate (verified-range evidence) ---
// Deterministic and creds-free, so it runs even when SKIP_CLAUDE_E2E is set: the
// e2e suite runs against a dev-pinned SDK, and THAT installed version is the
// evidence for the declared peerDependencies range. If they ever diverge, the
// declared range is no longer "verified" and this fails. The reject-message shape
// ("installed X … requires Y") backs the non-suppressible init AdapterInitError
// asserted at unit level in `src/adapters/claude-code.sdk-version.test.ts`.
describe('sdk-version-gate — verified-range evidence [@anthropic-ai/claude-agent-sdk]', () => {
  const PKG = '@anthropic-ai/claude-agent-sdk';

  it('the dev-pinned SDK the e2e suite runs against satisfies the declared peer range', () => {
    const range = PEER_SDK_RANGES[PKG];
    const installed = resolvePeerSdkVersion(PKG);
    expect(installed, 'could not resolve the installed claude-agent-sdk version').toBeTruthy();
    const check = evaluatePeerSdkVersion(PKG, range, installed);
    expect(check.status, `installed ${installed} must satisfy declared range ${range}`).toBe('ok');
  });

  it('an out-of-range install is a mismatch with an "installed X … requires Y" message', () => {
    const range = PEER_SDK_RANGES[PKG];
    const check = evaluatePeerSdkVersion(PKG, range, '0.2.0');
    expect(check.status).toBe('mismatch');
    expect(check.message).toMatch(/installed .* requires/);
  });
});
