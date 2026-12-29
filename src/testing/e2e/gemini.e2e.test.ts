// E2E tests for gemini adapter — real queries against Google AI API
// Requires: GOOGLE_API_KEY or GEMINI_API_KEY env var
// Run: npm run test:e2e:gemini

import { describe, it, expect, vi } from 'vitest';
import { createAdapter } from '../../factory.js';
import { probeToolGating } from '../../tool-groups.js';
import { AdapterAbortError } from '../../types.js';
import type { UnifiedEvent } from '../../types.js';
import {
  requireEnv,
  assertSimpleTextStream,
  assertNoBackgroundTasksStream,
  assertEventTypes,
  createPlanModeTmpDir,
  assertNoFileCreated,
  SIMPLE_PROMPT,
  SIMPLE_SYSTEM_PROMPT,
  THINKING_PROMPT,
  THINKING_SYSTEM_PROMPT,
  PLAN_WRITE_PROMPT,
  PLAN_WRITE_SYSTEM_PROMPT,
  PLAN_READ_PROMPT,
  PLAN_READ_SYSTEM_PROMPT,
  USER_QUESTION_PROMPT,
  USER_QUESTION_SYSTEM_PROMPT,
  SUBAGENT_PROMPT,
  SUBAGENT_SYSTEM_PROMPT,
  runUserQuestionScenario,
  assertUserInputRequest,
  assertSubagentTaskIdConsistency,
  createE2eMcpServer,
  runResumeScenario,
  RESUME_EXPECTED_NUMBER,
  assertResumeUsageIndependence,
  GATING_SHELL_PROMPT,
  GATING_SHELL_SYSTEM_PROMPT,
  GATING_WEB_PROMPT,
  assertNoToolFromGroup,
  assertToolPolicyRefusal,
  assertMemberlessAccepted,
  collectE2E,
} from './shared.js';
import { assertNormalization } from '../normalization.js';
import { assertAdapterReady, assertSubagentLifecycle } from '../contract.js';

const HAS_API_KEY = requireEnv('GOOGLE_API_KEY') || requireEnv('GEMINI_API_KEY');

describe.skipIf(!HAS_API_KEY)('gemini e2e', () => {
  it('emits adapter_ready with GeminiConfig params before first message', async () => {
    const adapter = createAdapter('gemini');
    const events = await collectE2E(
      adapter.execute({
        prompt: SIMPLE_PROMPT,
        systemPrompt: SIMPLE_SYSTEM_PROMPT,
        model: 'gemini-2.5-flash',
        maxTurns: 1,
      }),
    );

    const contractResult = assertAdapterReady(events, 'gemini');
    expect(contractResult.passed, contractResult.assertions.filter((a) => !a.passed).map((a) => a.message).join('; ')).toBe(true);

    const ready = events.find((e) => e.type === 'adapter_ready') as Extract<UnifiedEvent, { type: 'adapter_ready' }>;
    const sdk = ready.sdkConfig as {
      sessionId: string;
      targetDir: string;
      model: string;
      debugMode: boolean;
      approvalMode: string;
    };
    expect(typeof sdk.sessionId).toBe('string');
    expect(sdk.model).toBeTruthy();
    expect(typeof sdk.debugMode).toBe('boolean');
  });

  it('simple text response (model alias)', async () => {
    const adapter = createAdapter('gemini');
    const events = await collectE2E(
      adapter.execute({
        prompt: SIMPLE_PROMPT,
        systemPrompt: SIMPLE_SYSTEM_PROMPT,
        model: 'gemini-2.5-flash',
        maxTurns: 1,
      }),
    );

    assertSimpleTextStream(events);

    // Gemini's SDK never backgrounds work (M17) — the family must be absent, and
    // absence is not something to warn about on every turn.
    assertNoBackgroundTasksStream(events);

    // Gemini has no native todo/plan primitive — snapshot must stay undefined,
    // and no todo_list_updated events should fire.
    const result = events.find((e) => e.type === 'result') as Extract<UnifiedEvent, { type: 'result' }>;
    expect(result.todoListSnapshot).toBeUndefined();
    expect(events.some((e) => e.type === 'todo_list_updated')).toBe(false);
  });

  it('simple text response (full model ID)', async () => {
    const adapter = createAdapter('gemini');
    const events = await collectE2E(
      adapter.execute({
        prompt: SIMPLE_PROMPT,
        systemPrompt: SIMPLE_SYSTEM_PROMPT,
        model: 'gemini-2.5-flash',
        maxTurns: 1,
      }),
    );

    assertSimpleTextStream(events);
  });

  it('thinking events', async () => {
    const adapter = createAdapter('gemini');
    const events = await collectE2E(
      adapter.execute({
        prompt: THINKING_PROMPT,
        systemPrompt: THINKING_SYSTEM_PROMPT,
        model: 'gemini-2.5-flash',
        maxTurns: 1,
        architectureConfig: {
          gemini_thinkingBudget: 5000,
        },
      }),
    );

    assertEventTypes(events, ['thinking', 'text_delta', 'assistant_message', 'result']);

    // Thinking should come before text_delta
    const firstThinking = events.findIndex((e) => e.type === 'thinking');
    const firstTextDelta = events.findIndex((e) => e.type === 'text_delta');
    expect(firstThinking).toBeLessThan(firstTextDelta);

    // Thinking events should have non-empty text
    const thinkingEvents = events.filter((e) => e.type === 'thinking') as Extract<
      UnifiedEvent,
      { type: 'thinking' }
    >[];
    expect(thinkingEvents.length).toBeGreaterThanOrEqual(1);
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

    // Cross-check: gemini contentPartsToBlocks() turns SDK 'thought' parts into
    // 'thinking' blocks alongside the text reply.
    assertNormalization(events, {
      role: 'assistant',
      blocks: [{ type: 'thinking' }, { type: 'text' }],
    });
  });

  // Gemini supports stdio MCP but not in-process — would need external MCP server binary
  // Skipping MCP test for now as it requires spawning an external process

  it('abort mid-stream', async () => {
    const adapter = createAdapter('gemini');
    const events: UnifiedEvent[] = [];
    let aborted = false;

    // gemini-2.5-flash routes "write a long essay" through its internal
    // complete_task tool flow and emits zero text_delta events, so we use a
    // counting prompt that forces token-level text streaming instead.
    for await (const event of adapter.execute({
      prompt: 'Count from 1 to 200, writing each number on its own line. Output the numbers as plain text only — do not use any tool.',
      systemPrompt: 'Reply with plain text only. Do not invoke complete_task or any other tool.',
      model: 'gemini-2.5-flash',
      maxTurns: 1,
    })) {
      events.push(event);
      if (event.type === 'text_delta' && !aborted) {
        aborted = true;
        adapter.abort();
      }
    }

    expect(events.some((e) => e.type === 'text_delta')).toBe(true);

    const errorEvents = events.filter((e) => e.type === 'error') as Extract<UnifiedEvent, { type: 'error' }>[];
    expect(errorEvents.length).toBeGreaterThanOrEqual(1);
    expect(errorEvents[0].error).toBeInstanceOf(AdapterAbortError);
  });

  it('unknown model alias warns and passes through (SDK rejects)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const adapter = createAdapter('gemini');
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

  // The stale label is gone with the stale mechanism: gemini never used
  // approvalMode='plan'. Plan mode is the M18 preset, realized through
  // `excludeTools` at tool-registry build time.
  describe('plan mode (M18 preset via excludeTools)', () => {
    it('planMode=true blocks file creation', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const adapter = createAdapter('gemini');
        const events = await collectE2E(
          adapter.execute({
            prompt: PLAN_WRITE_PROMPT,
            systemPrompt: PLAN_WRITE_SYSTEM_PROMPT,
            model: 'gemini-2.5-flash',
            maxTurns: 3,
            cwd: dir,
            planMode: true,
          }),
        );
        assertNoFileCreated(dir, 'notes.txt');
        expect(events.some((e) => e.type === 'result' || e.type === 'assistant_message')).toBe(true);
      } finally {
        cleanup();
      }
    });

    it('planMode=true allows reads', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const adapter = createAdapter('gemini');
        const events = await collectE2E(
          adapter.execute({
            prompt: PLAN_READ_PROMPT,
            systemPrompt: PLAN_READ_SYSTEM_PROMPT,
            model: 'gemini-2.5-flash',
            maxTurns: 3,
            cwd: dir,
            planMode: true,
          }),
        );
        const result = events.find((e) => e.type === 'result') as Extract<UnifiedEvent, { type: 'result' }>;
        expect(result.output.toLowerCase()).toContain('test seed');
      } finally {
        cleanup();
      }
    });
  });

  // --- tool-gating scenario (M18) ---
  //
  // Exclusion happens when the tool registry is built — BEFORE the approval
  // policy runs — so a denied tool is never registered at all.
  describe('tool-gating (excludeTools at registry build time)', () => {
    // No registry entry belongs to these groups at the pin: `excludeTools` stays
    // empty for them and the deny is accepted rather than refused (M18 L2).
    it('accepts a deny of the memberless groups and runs', async () => {
      const groups = ['orchestration', 'product-surface', 'mcp-resources'] as const;
      const events = await collectE2E(
        createAdapter('gemini').execute({
          prompt: SIMPLE_PROMPT,
          systemPrompt: SIMPLE_SYSTEM_PROMPT,
          model: 'gemini-2.5-flash',
          maxTurns: 1,
          disallowedToolGroups: [...groups],
        }),
      );
      assertMemberlessAccepted(events, 'gemini', groups);
    }, 120_000);

    it('a denied `shell` is unusable for the whole run', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('gemini').execute({
            prompt: GATING_SHELL_PROMPT,
            systemPrompt: GATING_SHELL_SYSTEM_PROMPT,
            model: 'gemini-2.5-flash',
            maxTurns: 3,
            cwd: dir,
            disallowedToolGroups: ['shell'],
          }),
        );
        assertNoToolFromGroup(events, 'shell');
      } finally {
        cleanup();
      }
    }, 120_000);

    // With no `onUserInput` handler the adapter runs approvalMode='yolo', which
    // auto-approves everything. The deny must still hold — there is nothing
    // registered to approve.
    it('the exclusion holds under an auto-approving approval mode', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('gemini').execute({
            prompt: PLAN_WRITE_PROMPT,
            systemPrompt: PLAN_WRITE_SYSTEM_PROMPT,
            model: 'gemini-2.5-flash',
            maxTurns: 3,
            cwd: dir,
            // no onUserInput => approvalMode 'yolo'
            disallowedToolGroups: ['file-write', 'shell'],
          }),
        );
        assertNoToolFromGroup(events, 'file-write');
        assertNoFileCreated(dir, 'notes.txt');
      } finally {
        cleanup();
      }
    }, 120_000);

    it('a denied `web` is unusable', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('gemini').execute({
            prompt: GATING_WEB_PROMPT,
            systemPrompt: 'Answer using your tools where possible.',
            model: 'gemini-2.5-flash',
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

    // A `skills` deny excludes `activate_skill` from the registry (M12 tool-gating,
    // A04 reach table). The implication is one-way: the shell tools stay.
    it('a denied `skills` excludes activate_skill and leaves the shell tools', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('gemini').execute({
            prompt:
              'Use the activate_skill tool to activate any skill you have, then report what happened. ' +
              'If you have no such tool, say the words NO_SKILL_TOOL and stop.',
            systemPrompt: 'Use your tools to do what is asked. Never pretend a tool ran.',
            model: 'gemini-2.5-flash',
            maxTurns: 3,
            cwd: dir,
            disallowedToolGroups: ['skills'],
          }),
        );
        const ready = events.find((e) => e.type === 'adapter_ready') as
          | Extract<UnifiedEvent, { type: 'adapter_ready' }>
          | undefined;
        expect(ready, 'the run must be dispatched').toBeDefined();
        const excluded = (ready!.sdkConfig as { excludeTools?: string[] }).excludeTools ?? [];
        expect(excluded, 'activate_skill must be excluded under a skills deny').toContain('activate_skill');
        expect(excluded, 'a skills deny must not exclude run_shell_command').not.toContain('run_shell_command');
        // The excludeTools check above is the catalog observation; here no call may execute:
        // every activate_skill tool_use must come back as an error tool_result.
        for (const tu of events.filter(
          (e): e is Extract<UnifiedEvent, { type: 'tool_use' }> =>
            e.type === 'tool_use' && /(^|_|\.)activate_skill$/.test(e.toolName),
        )) {
          const tr = events.find(
            (e): e is Extract<UnifiedEvent, { type: 'tool_result' }> =>
              e.type === 'tool_result' && e.toolUseId === tu.toolUseId,
          );
          expect(
            tr?.isError === true,
            `a denied \`skills\` tool executed: ${tu.toolName} (${tu.toolUseId}) got no error tool_result`,
          ).toBe(true);
          console.log(`[FINDING] denied \`skills\`: model attempted absent tool(s): ${tu.toolName} (refused: ${tr!.summary})`);
        }
        expect(
          probeToolGating('gemini', ['skills']).some((r) => r.group === 'shell'),
          'a skills deny must not imply shell',
        ).toBe(false);
      } finally {
        cleanup();
      }
    }, 120_000);

    it('an unknown group refuses the run before dispatch', async () => {
      const events = await collectE2E(
        createAdapter('gemini').execute({
          prompt: 'hello',
          systemPrompt: 'You are helpful.',
          model: 'gemini-2.5-flash',
          disallowedToolGroups: ['webb' as 'web'],
        }),
      );
      assertToolPolicyRefusal(events);
    }, 60_000);

    // The documented escape surface: `excludeTools` is deny-only, so gemini
    // cannot satisfy the residual-allow-list invariant and no group may ever be
    // reported `hard`. A built-in added by a peer-SDK bump stays available until
    // the group mapping names it.
    it('escape surface: deny-only, so no group is ever reported hard', () => {
      for (const report of probeToolGating('gemini', ['shell', 'file-read', 'file-write', 'web'])) {
        expect(report.enforceable).toBe(true);
        expect(report.strength).toBe('soft');
        expect(report.escapeSurfaces.join(' ')).toMatch(/deny-only|allow-list/i);
      }
    });
  });

  // --- path-scope hiding (M15 L2 × A04 reach table) ---
  //
  // Under the soft path-scope gate, `shell` holds an `unconfinable` identifier
  // (`run_shell_command`), so the hiding rule removes the whole group —
  // background-process tools included — through the same `excludeTools`
  // exclusion tool gating uses. `save_memory` writes the global
  // `~/.gemini/GEMINI.md` and is withheld under any path-scope; it hides no
  // group, so `file-write` (`write_file`, `replace`) stays offered. Hiding is
  // not an M18 deny: it fires no `shell ⇒ skills` implication.
  describe('path-scope hiding (excludeTools under allowedPaths)', () => {
    const SHELL_TRIO = ['run_shell_command', 'list_background_processes', 'read_background_output'];

    it('hides the shell trio and withholds save_memory; write_file/replace stay', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        const events = await collectE2E(
          createAdapter('gemini').execute({
            prompt: GATING_SHELL_PROMPT,
            systemPrompt: GATING_SHELL_SYSTEM_PROMPT,
            model: 'gemini-2.5-flash',
            maxTurns: 3,
            cwd: dir,
            allowedPaths: [dir],
          }),
        );

        expect(
          events.filter((e) => e.type === 'error').map((e) => (e as { error: Error }).error.name),
          'path-scope alone must not refuse the run',
        ).toEqual([]);
        const ready = events.find((e) => e.type === 'adapter_ready') as
          | Extract<UnifiedEvent, { type: 'adapter_ready' }>
          | undefined;
        expect(ready, 'the run must be dispatched').toBeDefined();
        const sdk = ready!.sdkConfig as { excludeTools?: string[]; includeDirectories?: string[] };
        const excluded = sdk.excludeTools ?? [];

        // The SDK's ToolRegistry is built inside gemini-cli-core and never surfaces
        // through the unified event stream, so the registry itself cannot be read
        // here. What is asserted is the adapter's `excludeTools` path — the list
        // handed to the SDK, which excludes at registry build time — plus the
        // behavioural evidence that no shell tool was invoked. These assertions run
        // on every dispatched run, so the leg passes only on what they prove.
        for (const tool of [...SHELL_TRIO, 'save_memory', 'activate_skill']) {
          expect(excluded, `${tool} must be excluded from the registry under path-scope`).toContain(tool);
        }
        for (const tool of ['write_file', 'replace']) {
          expect(excluded, `${tool} (file-write, path-ruled) must stay offered`).not.toContain(tool);
        }
        expect(sdk.includeDirectories).toEqual([dir]);

        assertNoToolFromGroup(events, 'shell');
        expect(
          events.some((e) => e.type === 'tool_use' && /(^|_|\.)save_memory$/.test(e.toolName)),
          'save_memory is withheld under path-scope',
        ).toBe(false);
        // `activate_skill` is `unconfinable` and hidden under soft path-scope (A04).
        expect(
          events.some((e) => e.type === 'tool_use' && /(^|_|\.)activate_skill$/.test(e.toolName)),
          'activate_skill is hidden under path-scope',
        ).toBe(false);

        // The probe agrees with what the adapter excluded, at the strength the run got.
        const strength = (ready as { pathScope?: { strength?: string } }).pathScope?.strength;
        expect(strength).toBe('soft');
        expect(
          probeToolGating('gemini', [], { pathScope: 'soft', pathFields: ['allowedPaths'] }).map((r) => r.group),
        ).toEqual(['shell', 'skills']);
      } finally {
        cleanup();
      }
    }, 120_000);

    it('probeToolGating reports shell and skills hidden by allowedPaths', () => {
      const reports = probeToolGating('gemini', [], { pathScope: 'soft', pathFields: ['allowedPaths'] });
      expect(reports.map((r) => r.group)).toEqual(['shell', 'skills']);
      const [shell, skills] = reports;
      expect(shell.enforceable).toBe(true);
      expect(shell.strength).toBe('soft');
      expect(shell.impliedBy).toEqual(['allowedPaths']);
      expect(shell.restoredBy).toBeUndefined();
      // `activate_skill` is path-scope hidden too: the record names the path field.
      expect(skills.impliedBy).toEqual(['allowedPaths']);
      expect(skills.restoredBy).toBeUndefined();
      // `file-write` survives: `save_memory` is withheld, not counted.
      expect(reports.some((r) => r.group === 'file-write')).toBe(false);

      // gemini cannot restore a hidden identifier: `autoApproveTools` changes nothing.
      const withAutoApprove = probeToolGating('gemini', [], {
        pathScope: 'soft',
        pathFields: ['allowedPaths'],
        autoApproveTools: ['run_shell_command'],
      });
      expect(withAutoApprove.map((r) => r.group)).toEqual(['shell', 'skills']);
      expect(withAutoApprove[0].restoredBy).toBeUndefined();
    });

    // On gemini `skills` is mapped (`activate_skill`) and hidden under the soft
    // path-scope gate, like `shell`. Keeping both therefore keeps two hidden
    // groups: M18 rule 4 refuses the run and its message names both.
    it('keepToolGroups: [shell] under path-scope refuses before dispatch (gemini cannot restore)', async () => {
      const { dir, cleanup } = createPlanModeTmpDir();
      try {
        for (const autoApproveTools of [undefined, ['run_shell_command']]) {
          const events = await collectE2E(
            createAdapter('gemini').execute({
              prompt: 'hello',
              systemPrompt: 'You are helpful.',
              model: 'gemini-2.5-flash',
              cwd: dir,
              allowedPaths: [dir],
              keepToolGroups: ['shell', 'skills'],
              ...(autoApproveTools ? { autoApproveTools } : {}),
            }),
          );
          assertToolPolicyRefusal(events, []);
          const err = (events.find((e) => e.type === 'error') as Extract<UnifiedEvent, { type: 'error' }>).error;
          expect(err.message).toContain('`shell`');
          expect(err.message).toContain('`skills`');
          expect(err.message).toMatch(/cannot restore a hidden identifier/);
        }
      } finally {
        cleanup();
      }
    }, 60_000);
  });

  it('abort with a subagent thread in flight closes the lifecycle pair, exactly once', async (ctx) => {
    // NOT VERIFIED LIVE as of 0.9.8 — written alongside the claude-code leg, which is
    // the one that ran. The adapter-side flush it exercises is symmetrical.
    const { config } = createE2eMcpServer();
    const adapter = createAdapter('gemini');
    const events: UnifiedEvent[] = [];
    let aborted = false;

    for await (const event of adapter.execute({
      prompt: SUBAGENT_PROMPT,
      systemPrompt: SUBAGENT_SYSTEM_PROMPT,
      model: 'gemini-2.5-flash',
      maxTurns: 5,
      mcpServers: { 'e2e-test': config },
    })) {
      events.push(event);
      if (event.type === 'subagent_started' && !aborted) {
        aborted = true;
        adapter.abort();
      }
    }

    if (!events.some((e) => e.type === 'subagent_started')) {
      console.warn(
        `[INCONCLUSIVE] gemini abort × subagents: the model never delegated. ` +
          `Sequence: ${events.map((e) => e.type).join(' → ')}`,
      );
      ctx.skip();
    }

    const lifecycle = assertSubagentLifecycle(events);
    expect(lifecycle.assertions.filter((a) => !a.passed).map((a) => `${a.name}: ${a.message}`)).toEqual([]);
    expect(
      events.some((e) => e.type === 'subagent_completed' && e.status === 'aborted'),
      'the thread open at abort() must be closed with `aborted`, never `completed`',
    ).toBe(true);
  }, 120_000);

  it('subagent events carry subagentTaskId on deltas', async (ctx) => {
    const { config } = createE2eMcpServer();
    const adapter = createAdapter('gemini');
    const events = await collectE2E(
      adapter.execute({
        prompt: SUBAGENT_PROMPT,
        systemPrompt: SUBAGENT_SYSTEM_PROMPT,
        model: 'gemini-2.5-flash',
        maxTurns: 5,
        mcpServers: { 'e2e-test': config },
      }),
    );

    const started = events.filter((e) => e.type === 'subagent_started') as Extract<
      UnifiedEvent,
      { type: 'subagent_started' }
    >[];

    // Subagent spawning is non-deterministic — model decides whether to delegate.
    // No delegation is a precondition that did not occur: skip, never pass (M12).
    if (started.length === 0) {
      console.warn('[SKIP] gemini subagent events: the model never delegated');
      ctx.skip();
    }
    {
      assertSubagentTaskIdConsistency(events);
      // Gemini claims full support — require at least one populated value.
      const populated = events.some(
        (e) =>
          'isSubagent' in e &&
          e.isSubagent &&
          'subagentTaskId' in e &&
          typeof e.subagentTaskId === 'string' &&
          e.subagentTaskId.length > 0,
      );
      expect(populated, 'expected at least one gemini subagent delta with populated subagentTaskId').toBe(true);
    }
  });

  describe('onUserInput — ask_user MessageBus bridge', () => {
    // PARTIAL: see KNOWN LIMITATION comment in src/adapters/gemini.ts. The unified
    // event fires correctly, but our async reply loses a race against the Scheduler's
    // synchronous default response, so the model itself sees a Cancel. We assert the
    // observable contract (event + handler invocation) but not the model's final text.
    it('model invokes ask_user → unified event fires and handler runs', async () => {
      const adapter = createAdapter('gemini');
      const { events, handlerCalls } = await runUserQuestionScenario(adapter, {
        prompt: USER_QUESTION_PROMPT,
        systemPrompt: USER_QUESTION_SYSTEM_PROMPT,
        model: 'gemini-2.5-flash',
        maxTurns: 3,
        mockAnswer: 'banana',
      });

      expect(handlerCalls, 'onUserInput should fire at least once').toBeGreaterThanOrEqual(1);
      const req = assertUserInputRequest(events, 'model-tool');
      expect(req.request.origin).toBe('gemini');
    });
  });

  describe('resume_session (resumeSessionId round-trip)', () => {
    it('turn 2 recalls a number set in turn 1 and reports per-call usage', async () => {
      const { sessionId, result1, result2 } = await runResumeScenario(
        () => createAdapter('gemini'),
        { model: 'gemini-2.5-flash', maxTurns: 1 },
      );

      expect(typeof sessionId).toBe('string');
      expect(sessionId.length).toBeGreaterThan(0);
      expect(result2.output).toContain(RESUME_EXPECTED_NUMBER);

      assertResumeUsageIndependence(result1, result2);
    });
  });
});
