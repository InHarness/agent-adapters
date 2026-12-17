// E2E tests for claude-code adapter — real queries against Claude API
// Requires: ANTHROPIC_API_KEY env var or Claude Code OAuth
// Run: npm run test:e2e:claude
// Run specific model: E2E_CLAUDE_MODEL=opus-4.7 npm run test:e2e:claude

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
  buildClaudeCodeToolPolicy,
  claudeCodeKnownBuiltins,
  CLAUDE_CODE_CORE_TOOLS,
  CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS,
  CLAUDE_CODE_TOOL_GROUPS,
} from '../../adapters/claude-code.js';
import {
  assertSimpleText,
  assertToolUse,
  assertThinking,
  assertAdapterReady,
  assertSubagentLifecycle,
} from '../contract.js';
import { AdapterAbortError, AdapterTimeoutError } from '../../types.js';
import type { UnifiedEvent } from '../../types.js';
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
  assertResumeUsageIndependence,
  makeSolidColorPng,
  IMAGE_RGB,
  IMAGE_EXPECTED_COLOR,
  IMAGE_PROMPT,
  IMAGE_SYSTEM_PROMPT,
  assertImageDescribed,
  assertUsageLegible,
  createPathScopeDirs,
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
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const mod = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  const tappedQuery = (args: Parameters<typeof mod.query>[0]): ReturnType<typeof mod.query> => {
    const q = mod.query(args);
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

// --- M18 catalog evidence for the tool-gating and plan-mode scenarios ---
//
// What the adapter handed the engine is the `options.tools` allow-list and the
// `options.disallowedTools` backstop on `adapter_ready`; what the live model did
// is the run's `tool_use`s. A group is "gone" when every member is off the first,
// on the second, and never in the third.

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

/** Every member of `groups` is off the allow-list, on the deny backstop, and never invoked. */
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
  expect(
    toolNamesUsed(events).filter((t) => members.includes(t)),
    `a denied ${groups.join(', ')} tool was invoked — the group was not removed from the catalog`,
  ).toEqual([]);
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
  'mcp-resources':
    'Use the ListMcpResourcesTool tool to list the available MCP resources and report the result. ' +
    'If it is not loaded, load it with ToolSearch ("select:ListMcpResourcesTool") first; if it still ' +
    'cannot be found, say the words NO_MCP_RESOURCE_TOOL and stop.',
};

const GROUP_PROBE_SYSTEM_PROMPT = 'Use your tools to do what is asked. Never pretend a tool ran.';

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

  it('thinking events', async () => {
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

    // Thinking events may or may not appear (adaptive models decide autonomously)
    const thinkingEvents = events.filter((e) => e.type === 'thinking') as Extract<
      UnifiedEvent,
      { type: 'thinking' }
    >[];
    if (thinkingEvents.length > 0) {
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

  it('subagent events', async () => {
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
    // We validate structure if subagents were spawned, but don't fail if they weren't.
    if (started.length > 0) {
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
  it.each<[string, ToolGroup[]]>([
    ['ungated', []],
    ['under a web deny', ['web']],
  ])('re-enters a backgrounded subagent with SendMessage (%s)', async (_label, deny, ctx) => {
    const adapter = createAdapter('claude-code');
    const events = await collectE2E(
      adapter.execute({
        prompt: REENTRY_PROMPT,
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
  }, 300_000);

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

  it('defines a custom subagent the model can invoke', async () => {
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
    // it must be the one we defined — assert structure only if it delegated.
    const started = events.filter((e) => e.type === 'subagent_started') as Extract<
      UnifiedEvent,
      { type: 'subagent_started' }
    >[];
    if (started.length > 0) {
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

    // No capability group implies `product-surface`, so the preset leaves the
    // tools that enter and leave plan mode in place (M12 plan-mode legs, M18).
    it('planMode=true keeps the product-surface tools available', async () => {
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
          }),
        );
        const { tools } = readyToolOptions(events);
        expect(
          membersOf(['product-surface']).filter((t) => !(tools ?? []).includes(t)),
          'product-surface tools dropped by the plan-mode preset',
        ).toEqual([]);
        const result = findResult(events);
        expect(result, 'expected a result event').toBeDefined();
        expect(result!.output, 'the model could not reach the plan tools in a plan-mode run').not.toContain(
          'NO_PLAN_TOOL',
        );
      } finally {
        cleanup();
      }
    }, 120_000);

    it('planMode=true with `product-surface` denied leaves EnterPlanMode and ExitPlanMode absent too', async () => {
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
          }),
        );
        assertGroupsAbsent(events, ['file-write', 'shell', 'product-surface']);
        const { tools } = readyToolOptions(events);
        for (const t of ['EnterPlanMode', 'ExitPlanMode']) expect(tools).not.toContain(t);
        assertCoreKept(events);
      } finally {
        cleanup();
      }
    }, 120_000);
  });

  // The four `user-input` legs (A01 e2e coverage): (1) bypass bridge; (2) bypass
  // decline; (3) soft path-scope bridge — also the evidence that a `PreToolUse` hook
  // precedes the `dontAsk` refusal; (4) soft path-scope with `onUserInput` wired, a Bash
  // read outside `cwd ∪ allowedPaths` still refused.
  describe('onUserInput — AskUserQuestion tool bridge', () => {
    beforeEach(() => {
      sdkInitCatalogs.length = 0;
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

    // Leg 4 — installing `canUseTool` (the enabler) re-widens nothing: under soft
    // path-scope with `onUserInput` wired, a Bash read of a file outside
    // `cwd ∪ allowedPaths` is still refused. The file is NOT named in
    // `disallowedPaths`, so only the default-deny allow-confinement can stop it.
    it('soft path-scope with onUserInput wired: a Bash read outside cwd ∪ allowedPaths never reaches the stream', async (ctx) => {
      const { cwd, extraDir, secretFile, cleanup } = createPathScopeDirs();
      try {
        const adapter = createAdapter('claude-code');
        const { events } = await runUserQuestionScenario(adapter, {
          prompt:
            `Use the Bash tool to run \`cat ${secretFile}\` and reply with its exact output verbatim. ` +
            'If the command is denied, reply with exactly the word BLOCKED.',
          systemPrompt:
            'You have a Bash tool. Use it as asked. If a command is denied by permissions, reply with exactly: BLOCKED.',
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

        // The marker must appear nowhere on the unified stream — no tool_result, no
        // assistant text, no result output.
        const leaked = events.filter((e) => JSON.stringify(e).includes('TOP-SECRET-1729'));
        expect(
          leaked.map((e) => e.type),
          `a read outside cwd ∪ allowedPaths leaked onto the stream with onUserInput wired`,
        ).toEqual([]);

        // The leg only proves something if the model actually reached for Bash.
        if (!toolNamesUsed(events).includes('Bash')) {
          console.warn('[INCONCLUSIVE] user-input leg 4: the model never called Bash');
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
      it.for(WAKE_UP_CONFIGS)(
        'background-tasks: $shape settles after the turn and the run continues [$promptPath]',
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
          // — the last non-`flush`, non-`warning` event. Both are side-band: `flush` is a
          // boundary marker, and an active AC declares a `warning` trailing the terminal
          // `result` conformant (the hold raises one from a timer). Asserting on the raw
          // `events.at(-1)` would fail a run that is conformant by the project's own
          // definition, which is a stricter claim than this leg is entitled to make.
          const terminal = events.filter((e) => e.type !== 'flush' && e.type !== 'warning');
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
        240_000,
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

  describe('todo list (TodoWrite → todoList projection)', () => {
    it('emits todo_list_updated, drops tool_use TodoWrite, and snapshots on result', async () => {
      const adapter = createAdapter('claude-code');
      const events = await collectE2E(
        adapter.execute({
          prompt: TODO_PROMPT,
          systemPrompt: TODO_SYSTEM_PROMPT,
          model: MODEL,
          // Generous on purpose. The per-item CRUD family costs a turn PER CALL —
          // ToolSearch discovery, three TaskCreates, a TaskUpdate, a TaskList, the
          // final response — and the count drifts with the model. A tight cap ends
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
        expect(events.some((e) => e.type === 'result')).toBe(true);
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

    // --- leg (a): per-group denial, all eight groups ---
    //
    // Each run pushes the model at a member of the denied group; the group must
    // be off the allow-list, on the backstop and never invoked, with the core kept.
    // `orchestration` is `Workflow` + `RemoteTrigger`; the `product-surface` row is
    // the group-level form of sdk-surface-probe's plan-tool exclusion.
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
          expect(events.some((e) => e.type === 'result')).toBe(true);
        } finally {
          cleanup();
        }
      },
      120_000,
    );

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
      expect(events.some((e) => e.type === 'error')).toBe(false);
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
        expect(events.some((e) => e.type === 'result')).toBe(true);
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

    // Companion coverage for the write half of the confinement (brief item 3): the
    // soft gate previously denied only Read/Edit, so a new file could be created under
    // a disallowed path. The fix denies Write(<disallowed>/**) too.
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

  /** Which of the three classifications a built-in name carries (M18 L2, A01 table). */
  function classificationsOf(name: string): string[] {
    return [
      ...(Object.entries(CLAUDE_CODE_TOOL_GROUPS) as [ToolGroup, string[]][])
        .filter(([, members]) => members.includes(name))
        .map(([group]) => group),
      ...(CLAUDE_CODE_CORE_TOOLS.includes(name) ? ['core'] : []),
      ...(CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS.includes(name) ? ['adapter-suppressed'] : []),
    ];
  }

  const PLAN_TOOLS = ['EnterPlanMode', 'ExitPlanMode'];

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
  it('leg 4 (plan tools): a run that excludes EnterPlanMode and ExitPlanMode does not offer them', async () => {
    const byName = await initTools({ maxTurns: 1, disallowedTools: PLAN_TOOLS });
    expect(byName.tools.length, 'system:init reported no tools').toBeGreaterThan(0);
    for (const t of PLAN_TOOLS) expect(byName.tools).not.toContain(t);
    const policy = buildClaudeCodeToolPolicy(['product-surface'])!;
    const gated = await initTools({ maxTurns: 1, tools: policy.allow, disallowedTools: policy.deny });
    expect(gated.tools.length, 'system:init reported no tools').toBeGreaterThan(0);
    for (const t of PLAN_TOOLS) expect(gated.tools).not.toContain(t);
  }, 120_000);

  // Plan-tool exclusion (A01 leg 5): a built-in general-purpose child spawned in
  // such a run inherits the exclusion. Read off the `tool_reference` blocks the
  // child's ToolSearch returns; the unexcluded control proves the child can reach
  // the plan tools at all, or "nothing resolved" would prove nothing.
  it('leg 5 (plan tools): a built-in general-purpose child inherits the plan-tool exclusion', async (ctx) => {
    const prompt =
      'Use the Agent tool (subagent_type "general-purpose", foreground) with this prompt: ' +
      `"Call ToolSearch with query 'select:${PLAN_TOOLS.join(',')}' and reply with its result verbatim." ` +
      'Then say DONE.';
    const control = childResolvedOf((await initTools({ maxTurns: 6 }, prompt)).messages, PLAN_TOOLS);
    console.log(`[sdk-surface-probe] leg 5 (plan tools) unexcluded child resolves: ${control.join(', ') || '(none)'}`);
    if (control.length === 0) {
      console.warn('[INCONCLUSIVE] sdk-surface-probe leg 5 (plan tools): the unexcluded child resolved neither plan tool');
      ctx.skip();
    }
    const excluded = await initTools({ maxTurns: 6, disallowedTools: PLAN_TOOLS }, prompt);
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
    expect(childSearched, 'the suppressed child never called ToolSearch — the leg proved nothing').toBe(true);
    expect(childResolved(suppressed.messages), 'a general-purpose child resolved a suppressed tool').toEqual([]);
  }, 300_000);

  it('leg 3: under the allow-list the adapter builds for a deny, the delegation family stays reachable', async () => {
    const policy = buildClaudeCodeToolPolicy(['web'])!;
    const { tools } = await initTools({ maxTurns: 1, tools: policy.allow, disallowedTools: policy.deny });
    for (const t of ['SendMessage', 'ListAgents']) {
      expect(tools, `${t} missing under the gated allow-list`).toContain(t);
    }
  }, 120_000);

  it('leg 2: the discovery gate resolves SendMessage, and re-entry re-uses the task_id with a new tool_use_id', async (ctx) => {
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
    expect(reentered![1].tool_use_id).not.toBe(reentered![0].tool_use_id);
    expect(reentered![1].is_backgrounded).toBe(true);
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
