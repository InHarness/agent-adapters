// @inharness-ai/agent-adapters — Core types
// Based on InHarness M04 spec (m04-orchestration.md)

import type { ArchitectureModelMap } from './models.js';
import type { ResolvedPathScope } from './path-scope.js';
import type { ToolGroup, ToolGatingStrength } from './tool-groups.js';

// --- Content & Messages ---

/**
 * A single todo-list item as surfaced by the unified layer.
 *
 * `id` is always populated by the adapter:
 *  - opencode passes through the stable ID from the SSE `todo.updated` event.
 *  - claude-code synthesizes it from the item's index in the TodoWrite call
 *    (the SDK does not expose stable IDs, but position is deterministic
 *    within a single tool invocation).
 *
 * `status` is an open union — concrete statuses from the known SDKs are
 * enumerated, but adapters may propagate unknown values from future SDKs
 * without breaking the type.
 */
export interface TodoItem {
  id: string;
  content: string;
  /** Present-continuous label for the active step (claude-code only; UI may fall back to `content`). */
  activeForm?: string;
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled' | (string & {});
  /** Priority bucket (opencode only). */
  priority?: 'low' | 'medium' | 'high';
}

export type ContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; text: string }
  | { type: 'toolUse'; toolUseId: string; toolName: string; input: Record<string, unknown> }
  | { type: 'toolResult'; toolUseId: string; content: string; isError?: boolean }
  | {
      type: 'image';
      source:
        | { type: 'base64'; mediaType: string; data: string }
        | { type: 'url'; url: string };
    }
  /**
   * Snapshot of the todo list at the moment this message was produced.
   *
   * Emitted in place of `toolUse` / `toolResult` pairs for TodoWrite-like tool
   * calls. Per-adapter origin:
   *   - claude-code: replaces `ContentBlock.toolUse` when `toolName === 'TodoWrite'`
   *     (and the matching `toolResult` is suppressed — its payload is redundant).
   *   - opencode:    synthesized from the SSE `todo.updated` session-state channel;
   *     wrapped in a `NormalizedMessage { role: 'assistant', native: undefined }` so
   *     consumers can filter `rawMessages` the same way across adapters.
   *   - codex, gemini: not emitted.
   */
  | { type: 'todoList'; items: TodoItem[] };

/**
 * An image attached to the initial prompt via {@link RuntimeExecuteParams.images}.
 *
 * The `base64` and `url` members are byte-identical to the image `source` shape
 * emitted on output ({@link ContentBlock} `type: 'image'`), so a consumer reuses
 * the same vocabulary on both sides. `file` is input-only — a path to a local
 * image, read (or referenced) by the adapter at execute time.
 *
 * Per-adapter delivery (all four adapters supported; conversions are transparent):
 * - **claude-code**: `base64`/`url` → native image content block; `file` is read
 *   and inlined as base64. `mediaType` for base64 must be one of
 *   `image/jpeg|png|gif|webp` (Anthropic constraint) or the call errors.
 * - **gemini**: mapped to a `media` content part (`base64`/`file` → inline data,
 *   `url` → uri).
 * - **codex**: the SDK only accepts a local image PATH. `base64` is written to a
 *   temp file and `url` is downloaded to one (both removed after the call); `file`
 *   is passed through.
 * - **opencode**: the SDK accepts a `file` part with a `url`. `base64` is written
 *   to a temp file referenced as `file://…`; `file` becomes `file://<path>`;
 *   `url` is passed through (the OpenCode server runs locally and fetches it).
 *
 * `mediaType` is optional for the `file` source — when omitted it is inferred from
 * the file extension (default `image/png`).
 */
export type ImageInput =
  | { type: 'base64'; mediaType: string; data: string }
  | { type: 'url'; url: string }
  | { type: 'file'; path: string; mediaType?: string };

export interface NormalizedMessage {
  role: 'user' | 'assistant';
  content: ContentBlock[];
  timestamp: string;
  subagentTaskId?: string;
  usage?: UsageStats;
  native?: unknown;
}

/**
 * Token counts for a single LLM turn / `execute()` call.
 *
 * Library-wide convention (OpenAI shape — applied uniformly across all
 * adapters by their normalization helpers):
 *   - `inputTokens` is the TOTAL input posted to the LLM on this turn,
 *     INCLUDING any tokens served from prompt cache and any tokens that
 *     wrote new cache entries.
 *   - `cacheReadInputTokens` is a SUBSET of `inputTokens` (overlap, not
 *     additive): tokens served from prompt cache, typically billed at a
 *     fraction of the full input rate.
 *   - `cacheCreationInputTokens` is a SUBSET of `inputTokens` (overlap, not
 *     additive): tokens that wrote new prompt-cache entries on this turn.
 *     Anthropic surfaces these; OpenAI does not.
 *   - "Fresh" input billed at the full rate:
 *       `inputTokens − (cacheReadInputTokens ?? 0) − (cacheCreationInputTokens ?? 0)`
 *
 * Per-adapter source of truth:
 *   - codex (OpenAI Responses API): `input_tokens` is already total; the
 *     `cached_input_tokens` sub-field maps to `cacheReadInputTokens`. The
 *     adapter additionally subtracts the prior cumulative on resumed turns
 *     (codex SDK reports session-cumulative usage; see `priorUsage` and the
 *     codex-sdk skill quirk #9).
 *   - claude-code (Anthropic): Anthropic's API exposes `input_tokens`,
 *     `cache_read_input_tokens`, and `cache_creation_input_tokens` as three
 *     additive buckets. The adapter rolls all three into a single
 *     `inputTokens` (and preserves the cache fields as subsets) so this
 *     contract holds.
 *   - gemini, opencode: SDKs do not currently surface a cache split; the
 *     reported `inputTokens` is whatever the underlying provider returns,
 *     and cache fields are absent.
 */
export interface UsageStats {
  inputTokens: number;
  outputTokens: number;
  /** Subset of `inputTokens` served from prompt cache. */
  cacheReadInputTokens?: number;
  /** Subset of `inputTokens` that wrote new prompt-cache entries (Anthropic). */
  cacheCreationInputTokens?: number;
}

// --- Unified Events ---

/**
 * Kind of engine-backgrounded work behind a `background_task_*` event:
 * `'shell'` (a backgrounded shell command), `'monitor'` (a watch task),
 * `'workflow'` (an orchestration run). Unknown kinds pass through by name
 * rather than being collapsed, so a new SDK task kind is observable instead
 * of silently mislabelled.
 */
export type BackgroundTaskType = 'shell' | 'monitor' | 'workflow' | (string & {});

/** In-flight background work reported on a `result` event (M17). */
export interface BackgroundTaskRef {
  taskId: string;
  taskType: BackgroundTaskType;
  description?: string;
}

/**
 * The declared vocabulary for {@link UnifiedEvent} `subagent_completed.status`
 * (M06). Exactly four values, with fixed meanings:
 *
 *   - `'completed'` — the subagent ran to its own end.
 *   - `'failed'`    — the subagent ended in error.
 *   - `'aborted'`   — the subagent was closed because a RUN-LEVEL termination
 *                     (`abort()`, `timeoutMs`, a background hold-cap expiry)
 *                     ended the run. A terminal `error` follows immediately.
 *   - `'stopped'`   — the subagent was ended INDIVIDUALLY while the run kept
 *                     producing events (the per-task stop lever M17 reserves).
 *
 * `'aborted'` and `'stopped'` are deliberately distinct: the first says the run
 * is over, the second says one delegation ended while the agent is still working.
 * Collapsing them would destroy the only signal a consumer has to tell them apart.
 *
 * Adapters MAP their SDK's own spelling onto these names and never forward it
 * raw — see {@link mapSubagentStatus}. Which adapter produces which:
 *
 *   - claude-code: all four
 *   - gemini:      `completed` / `failed` / `aborted`
 *   - opencode:    `completed` / `failed` / `aborted`
 *   - codex:       none — no subagent concept, no lifecycle events at all
 *
 * NOTE the field on the event stays typed `string`, deliberately. The vocabulary
 * is a specification obligation on what adapters PRODUCE, not a compile-time
 * constraint on consumers — the same discipline M17 applies to `taskType`. This
 * alias is exported for consumers who want to opt into the narrower type
 * themselves.
 */
export type SubagentStatus = 'completed' | 'failed' | 'aborted' | 'stopped';

/**
 * `subagentTaskId` on the delta-like variants (`text_delta`, `thinking`,
 * `tool_use`, `tool_result`) matches the `taskId` of the surrounding
 * `subagent_started` envelope. Required for grouping when multiple subagents
 * run concurrently — `isSubagent: true` alone is too coarse.
 *
 * Per-adapter support:
 *   - claude-code: ✅ mapped from `parent_tool_use_id` via local lookup
 *   - gemini:      ✅ direct pass-through of `event.threadId`
 *   - opencode:    ⚠️ inferred from SSE ordering (single active subagent only)
 *   - codex:       ❌ SDK has no subagent concept — always `undefined`
 *
 * Graceful degradation: when a delta carries `isSubagent: true` but no
 * `subagentTaskId` (e.g. claude-code race before `task_started`, or upstream
 * SDK doesn't expose the ID), consumers should treat the event as belonging
 * to an unknown subagent rather than the parent.
 */
export type UnifiedEvent =
  /**
   * Snapshot of the SDK-native config object the adapter is about to hand to
   * its underlying library — emitted once per `run()`, right after config is
   * built and before the first SDK call.
   *
   * `sdkConfig` is intentionally adapter-specific (not unified): it is the
   * actual options/config object passed to e.g. `query({ options })` (claude-code),
   * `codex.startThread(opts)` (codex), `createOpencode({ config })` (opencode),
   * or `new Config(params)` (gemini). Consumers can diff this against their
   * `RuntimeExecuteParams` to see what the adapter kept, dropped, or overrode.
   *
   * Secrets are redacted by key name and value prefix (see `src/redact.ts`).
   * On claude-code, values are also redacted by origin (M14,
   * `redactByOrigin`): inherited host env, `custom_env`, MCP server env and
   * headers show as `'[REDACTED]'` with their keys still visible, whatever
   * the key or value prefix.
   *
   * `pathScope` (when path-scope was requested) is the runtime-resolved gate:
   * its `strength` ('hard' | 'soft' | 'none') is the enforcement this run
   * actually gets on this host — distinct from the static
   * `architectureCapabilities(adapter).pathScope` bool. Because `adapter_ready`
   * fires before the first SDK call, a consumer can confirm enforcement here
   * (or via {@link probePathScope} before calling `execute`) rather than relying
   * on a post-hoc warning.
   */
  | { type: 'adapter_ready'; adapter: Architecture; sdkConfig: Record<string, unknown>; pathScope?: ResolvedPathScope }
  | { type: 'text_delta'; text: string; isSubagent: boolean; subagentTaskId?: string }
  | { type: 'tool_use'; toolName: string; toolUseId: string; input: unknown; isSubagent: boolean; subagentTaskId?: string }
  | { type: 'tool_result'; toolUseId: string; summary: string; isSubagent: boolean; isError?: boolean; subagentTaskId?: string }
  | { type: 'thinking'; text: string; isSubagent: boolean; replace?: boolean; subagentTaskId?: string }
  | { type: 'assistant_message'; message: NormalizedMessage }
  /**
   * A subagent lifecycle cycle opened. `taskId` identifies the AGENT; `toolUseId`
   * identifies the INVOCATION. One `taskId` may carry several sequential
   * start/completed pairs: when the model re-enters a backgrounded helper
   * (claude-code `SendMessage`), a second `subagent_started` arrives with the SAME
   * `taskId`, the re-entering call's `toolUseId`, and `resumed: true`.
   *
   * `resumed` is absent on the first start for a `taskId` and `true` on every later
   * one. It is on the wire because it cannot be derived downstream: a re-entered
   * agent's deltas keep resolving `subagentTaskId` to the same `taskId`, so
   * attribution alone cannot tell the cycles apart. Pairs sequence, they never nest
   * — a resumed start never precedes the completion of the cycle it re-enters.
   *
   * Only agents THIS run spawned appear here: an agent-team teammate or a
   * cross-session peer emits nothing on the unified stream.
   */
  | { type: 'subagent_started'; taskId: string; description: string; toolUseId: string; resumed?: boolean }
  | { type: 'subagent_progress'; taskId: string; description: string; lastToolName?: string }
  /**
   * A subagent's lifecycle ended. `status` carries one of the four values of
   * {@link SubagentStatus} — see there for the vocabulary and its per-adapter
   * coverage. Typed `string` on purpose (the vocabulary is an obligation on
   * producers, not a compile-time constraint), so a consumer's exhaustive
   * `switch` gets no compiler warning when a value is added: read the CHANGELOG.
   *
   * Exactly ONE of these per `subagent_started` — per CYCLE, not per `taskId`: a
   * re-entered agent closes each cycle separately, so a consumer treating the first
   * completion for a `taskId` as final will see that agent's events after it. The
   * agent's terminator is the LAST completion for its `taskId`.
   *
   * Never zero: a run-level termination closes every cycle still open at that
   * moment with `status: 'aborted'` before the stream ends (at most once per
   * `taskId` per termination). A subagent that settled and had not been re-entered
   * gets nothing synthesized. The synthesized completion reports that THIS RUN
   * stopped tracking the subagent — not that the helper agent's own execution ended.
   */
  | { type: 'subagent_completed'; taskId: string; status: string; summary?: string; usage?: UsageStats }
  /**
   * Engine-backgrounded side work — a shell command the engine detached (e.g.
   * claude-code's `run_in_background` Bash parameter), a monitor, a workflow
   * run. **Never a subagent**: real spawned helper agents keep the
   * `subagent_*` family above. Adapters whose SDK multiplexes both kinds onto
   * one native channel split them by the SDK's task-kind discriminator.
   *
   * The agent itself is never backgrounded — only the process is.
   *
   * Semantics are owned by M17; the rule consumers must know is that a `result`
   * carrying a non-empty {@link UnifiedEvent} `backgroundTasks` list is NOT
   * end-of-run — iterate `execute()` to generator `done`.
   */
  | { type: 'background_task_started'; taskId: string; taskType: BackgroundTaskType; description: string }
  | {
      type: 'background_task_progress';
      taskId: string;
      taskType: BackgroundTaskType;
      description?: string;
      status?: string;
      /** Tail target: file the engine streams the process's output into. */
      outputFile?: string;
    }
  | {
      type: 'background_task_completed';
      taskId: string;
      taskType: BackgroundTaskType;
      status: string;
      outputFile?: string;
      summary?: string;
      usage?: UsageStats;
    }
  | {
      type: 'result';
      output: string;
      rawMessages: NormalizedMessage[];
      /**
       * USAGE BILLING TOKENS — token cost of THIS turn only (per-turn delta,
       * never a running total). On claude-code it is the SDK's per-turn sum
       * over the turn's model calls (billing), with the cache buckets inside
       * `inputTokens`. On a resumed
       * session (`resumeSessionId`), this does NOT include prior turns'
       * usage — every wrapped SDK reports per-turn cost only (not
       * session-cumulative). For Codex, where the underlying SDK reports
       * cumulative session usage in `turn.completed.usage`, the adapter
       * subtracts the prior cumulative to recover the per-turn delta (see
       * `RuntimeExecuteParams.priorUsage` and the codex-sdk skill quirk #9).
       *
       * Verified per @anthropic-ai/claude-agent-sdk cost-tracking docs
       * (https://code.claude.com/docs/en/agent-sdk/cost-tracking — "each
       * result only reflects the cost of that individual call… accumulate
       * the totals yourself") and per-adapter empirical resume tests.
       *
       * For session-level billing, sum `result.usage` across calls via
       * `sumUsage()` / `addUsage()` from the public API.
       *
       * NOT to be confused with USAGE CONTEXT WINDOW (`result.contextSize`):
       *   - billing (this field): how much you paid for THIS turn. Sum-of-
       *     billing across resumed turns can exceed the model's context
       *     window because replayed history is re-billed (at a cache-
       *     discounted rate where supported).
       *   - context window (`contextSize`): how full the model's context
       *     window is now. Bounded by the window — when full, the
       *     conversation must be compacted.
       *
       * For USD cost: claude-code's underlying SDK exposes `total_cost_usd`
       * natively (Anthropic price table); this library does not surface a
       * USD field — compute from token counts × the model's pricing if
       * needed.
       */
      usage: UsageStats;
      /**
       * USAGE CONTEXT WINDOW — total tokens occupying the model's context
       * window after this turn. Never a sum over model calls: only one call
       * fills the window at a time.
       *
       * How it is counted, per adapter:
       *   - claude-code (since 0.22.0): the prompt plus the final output of the
       *     turn's LAST MAIN-SESSION model call (`parent_tool_use_id == null`;
       *     subagent calls never set it). The input side (`inputTokens`, cache
       *     included) comes from that call's `assistant` frame; the output side
       *     (`outputTokens`) comes from that call's LAST `message_delta`. It is
       *     therefore NOT `usage.inputTokens + usage.outputTokens` when the turn
       *     made several calls, because `usage` is the turn's sum. After a
       *     mid-turn auto-compaction the last call is one made after the
       *     compaction, so the value shows the window as compacted at the end of
       *     the turn. The value is `undefined` (no reading) when either frame of
       *     that call is missing, and also when the turn has no main-session
       *     call after its last compaction — never `0` and never the turn sum
       *     `usage.inputTokens + usage.outputTokens`.
       *   - codex, opencode, gemini: still computed from the turn's `usage`
       *     (`usage.inputTokens + usage.outputTokens`, as `contextSize()` does).
       *
       * `undefined` means the adapter has no reading of the window for this
       * turn; it is not conflated with billed tokens and is not `0`.
       *
       * `0` marks only a `result` carrying `localCommand` and is NEVER a
       * reading (a model call always has a non-empty prompt) — see
       * `localCommand` below.
       *
       * Bounded by the model's window size (e.g. 400k for `gpt-5-codex`, 200k for
       * `claude-sonnet-4.5`); see `MODEL_CONTEXT_WINDOWS` / `getModelContextWindow()`
       * for the per-model limit. Use this to render an IDE-style "X / 400k"
       * utilization bar.
       *
       * RUN VALUE: the run's `contextSize` is the `contextSize` of the LAST
       * `result` WITHOUT `localCommand` — never a sum across turns. A `result`
       * carrying `localCommand`, of any value, leaves the run's `contextSize`
       * unchanged. A run whose last `result` without `localCommand` has
       * `contextSize` `undefined` has no window reading; it is not `0`. A
       * call's `inputTokens` already includes the full
       * conversation up to that call (replayed system + history posted to the
       * LLM); adding `outputTokens` (the response just appended) gives the
       * conversation size after it.
       *
       * Distinct from `usage` (USAGE BILLING TOKENS), which is the cost of
       * THIS turn (on claude-code a sum over its model calls) — see the
       * `usage` JSDoc above for the full distinction.
       */
      contextSize?: number;
      sessionId?: string;
      /**
       * Last known snapshot of the todo list at run end. `undefined` means the
       * adapter never observed a todo update during this run (either the model
       * didn't use TodoWrite, or the adapter doesn't support todo tracking —
       * see capability matrix in `.claude/skills/unified-architecture/SKILL.md`).
       */
      todoListSnapshot?: TodoItem[];
      /**
       * IN-FLIGHT BACKGROUND WORK — engine-backgrounded tasks still running when
       * this `result` was emitted (M17). When non-empty, **this `result` is not
       * end-of-run**: the engine holds the session open, wakes the model once the
       * work settles, and the stream yields the `background_task_completed`, the
       * continuation turn, and a further `result` before the generator is `done`.
       *
       * Consumers must iterate `execute()` to `done` rather than stopping at the
       * first `result` — stopping early is the classic bug this signal exists to
       * prevent (the completion is never observed and the caller waits out its own
       * timeout).
       *
       * Absent/empty on adapters whose SDK never backgrounds work — an absence,
       * not a failure.
       */
      backgroundTasks?: BackgroundTaskRef[];
      /**
       * LOCAL COMMAND TURN — present on the `result` of a turn that ran a local
       * command with no model generation (today only `/compact`). Read its
       * **presence**, never its value: whatever the value, such a `result` is
       * **not a context-window reading** — today its `usage` is all zeros and its
       * `contextSize` is `0`, so a consumer must not take it as the window's
       * current fill. The run's `contextSize` is that of the last `result`
       * WITHOUT `localCommand`, so such a `result` leaves it unchanged; it adds
       * nothing to the billed sum either. `'compact'` is the only value today;
       * the union may widen.
       */
      localCommand?: 'compact';
    }
  /**
   * Error surfaced from the adapter. `phase` distinguishes errors raised while
   * the adapter is still wiring up config/auth/SDK (`'init'`, emitted before
   * `adapter_ready`) from errors during live SDK execution (`'runtime'`,
   * emitted after). Consumers can use this to decide whether the run ever got
   * off the ground. Optional for backwards compatibility with hand-constructed
   * events (e.g. in tests).
   */
  | { type: 'error'; error: Error; phase?: 'init' | 'runtime' }
  | { type: 'warning'; message: string }
  | { type: 'user_input_request'; request: UserInputRequest }
  /**
   * A user message that was accepted into the live session mid-turn via
   * {@link RuntimeAdapter.pushMessage} (streaming-input mode). Emitted the
   * moment the push is accepted onto the open input channel — before the
   * model's response to it. Consumers persist this as a user message in the
   * conversation and forward it over their wire protocol so the rendered
   * order matches what the model saw.
   *
   * `images` echoes any images pushed alongside the text (same shape accepted by
   * {@link RuntimeExecuteParams.images}), so a consumer can render them in the
   * conversation history; absent when the push was text-only.
   *
   * Only emitted by adapters whose {@link architectureCapabilities} report
   * `midTurnPush: true` (currently claude-code) when run with
   * `RuntimeExecuteParams.streamingInput`.
   */
  | { type: 'user_message'; text: string; images?: ImageInput[]; timestamp: number }
  /**
   * Unified todo-list update. Snapshot of the full list, not a delta.
   *
   * Per-adapter support:
   *   - claude-code: ✅ emitted in place of `tool_use { toolName: 'TodoWrite' }`
   *     (source: 'model-tool'). The matching `tool_result` is suppressed.
   *   - opencode:    ✅ emitted from the SSE `todo.updated` session-state channel
   *     (source: 'session-state'). The adapter additionally pushes a synthetic
   *     `NormalizedMessage` with a `todoList` content block so `rawMessages`
   *     reflects the update.
   *   - codex, gemini: ❌ never emitted — no native todo/plan primitive.
   */
  | {
      type: 'todo_list_updated';
      items: TodoItem[];
      /** `'model-tool'` = replaces a model tool_use; `'session-state'` = separate state channel. */
      source: 'model-tool' | 'session-state';
      isSubagent: boolean;
      subagentTaskId?: string;
    }
  | {
      /** @deprecated Use `user_input_request` with `source: 'mcp-elicitation'`. */
      type: 'elicitation_request';
      elicitationId: string;
      source: string;
      message: string;
      requestedSchema?: Record<string, unknown>;
      mode?: 'form' | 'url';
      url?: string;
    }
  /**
   * COMPACTION EVENTS — the engine's own context compaction, reported.
   *
   * These are ordinary **ordered** events, **not side-band** (`warning` is the
   * only side-band event). They are **not a capability**: no
   * `architectureCapabilities` flag, and an adapter whose engine does not report
   * compaction emits none of them and no `warning`. Today only **claude-code**
   * emits them, and only for the **main session** — compaction inside a subagent
   * session is unmeasured.
   *
   * `compact_started` announces that a compaction is running. It carries no
   * payload and is **optional**: a consumer must accept a `compact` with no
   * `compact_started` before it.
   */
  | { type: 'compact_started' }
  /**
   * A completed compaction. Self-contained; one turn may carry several (an
   * automatic compaction can fall in the middle of a tool loop and land between
   * tool events). Optional fields: absent means **unknown**, not empty/zero.
   */
  | {
      type: 'compact';
      /** Every `/compact` is `'manual'` (including one sent in a technical turn); `'auto'` is the engine's automatic compaction. */
      trigger: 'manual' | 'auto';
      /** Tokens before compaction. Always present. */
      preTokens: number;
      /**
       * Tokens after compaction. **Not** the context size after compaction — it
       * leaves out the system prompt and the tools — and does not replace
       * `result.contextSize`.
       */
      postTokens?: number;
      /** Duration of the compaction in milliseconds. */
      durationMs?: number;
      /**
       * The model's summary, stripped of analysis scaffolding and summary markers.
       * It **never** contains a local transcript path. Absent means "unknown",
       * not "empty".
       */
      summary?: string;
    }
  /**
   * A failed compaction. Emitted **before the `result`** of its turn and
   * **never** as an `error` event; a failed compaction yields at most one
   * `compact_failed`. `error` is the engine's failure text when it reports one
   * (absent = unknown).
   */
  | { type: 'compact_failed'; error?: string };

// --- Architecture ---

export type BuiltinArchitecture =
  | 'claude-code'
  | 'claude-code-ollama'
  | 'claude-code-minimax'
  | 'codex'
  | 'opencode'
  | 'opencode-openrouter'
  | 'gemini';
export type Architecture = BuiltinArchitecture | (string & {});

// --- Provider ---

/** Configuration for a custom API backend provider (e.g. MiniMax, Ollama, OpenRouter). */
export interface ProviderConfig {
  /** Provider name — used for preset resolution. */
  provider: string;
  /** API key for the provider. Falls back to provider-specific env vars if omitted. */
  apiKey?: string;
  /** Base URL override (provider presets have defaults). */
  baseUrl?: string;
  /** Model name override. */
  model?: string;
  /** Provider-specific options (e.g. region for MiniMax). */
  [key: string]: unknown;
}

/**
 * Provider preset — knows how to configure each adapter for a given backend.
 * Each provider resolves its config into adapter-specific `architectureConfig` keys.
 */
export interface ProviderPreset {
  name: string;
  /** Architectures this provider supports. */
  architectures: string[];
  /** Resolve provider config into architectureConfig entries for the given adapter. */
  resolve(architecture: string, config: ProviderConfig): Record<string, unknown>;
}

// --- MCP Server Config ---

/** Stdio-based MCP server — spawns a subprocess. */
export interface McpStdioServerConfig {
  type?: 'stdio';
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

/** SSE-based MCP server — connects via Server-Sent Events. */
export interface McpSseServerConfig {
  type: 'sse';
  url: string;
  headers?: Record<string, string>;
}

/** HTTP streaming MCP server — connects via streamable HTTP. */
export interface McpHttpServerConfig {
  type: 'http';
  url: string;
  headers?: Record<string, string>;
}

/**
 * In-process MCP server — created via `createMcpServer()`.
 * The `instance` is an `McpServer` from `@modelcontextprotocol/sdk`.
 * Not serializable — contains a live server object.
 */
export interface McpSdkServerConfig {
  type: 'sdk';
  name: string;
  /**
   * A live in-process `McpServer`. ONE INSTANCE PER `execute()` CALL: the server is
   * bound to a single transport, so handing the same object to two overlapping runs
   * leaves it connected to the first and merely advertised to the second — every tool
   * call there then comes back empty. Adapters reject a concurrent reuse at init
   * rather than letting it surface that way. Sequential reuse is fine.
   */
  instance: unknown;
}

/** Union of all MCP server config types. */
export type McpServerConfig =
  | McpStdioServerConfig
  | McpSseServerConfig
  | McpHttpServerConfig
  | McpSdkServerConfig;

// --- User Input (unified: model-tool ask-user + MCP elicitation) ---

/**
 * Where the request originated.
 * - 'model-tool': model invoked a first-class ask-user tool (e.g. AskUserQuestion / ask_user / opencode question.asked)
 * - 'mcp-elicitation': an MCP server emitted an `elicitation/request` side-channel notification
 */
export type UserInputSource = 'model-tool' | 'mcp-elicitation';

export interface UserInputOption {
  label: string;
  description?: string;
}

export interface UserInputQuestion {
  question: string;
  header?: string;
  /** Absent = free-form text input. Present = selectable choice. */
  options?: UserInputOption[];
  multiSelect?: boolean;
  /** Allow typing a custom answer on top of options. */
  allowCustom?: boolean;
  placeholder?: string;
}

export interface UserInputRequest {
  /** Stable id for correlating request and response. */
  requestId: string;
  source: UserInputSource;
  /** Adapter name for model-tool, MCP server name for mcp-elicitation. */
  origin: string;
  questions: UserInputQuestion[];
  /** Raw SDK request for adapter-specific consumers. */
  native?: unknown;
}

export interface UserInputResponse {
  action: 'accept' | 'decline' | 'cancel';
  /**
   * Per-question array of selected/entered values. `answers[i]` is the list of
   * selections for `questions[i]` (single-element for non-multi-select questions).
   * Empty / absent when action !== 'accept'.
   */
  answers?: string[][];
}

export type UserInputHandler = (req: UserInputRequest) => Promise<UserInputResponse>;

// --- Elicitation (deprecated — prefer UserInput* above) ---

/**
 * @deprecated Use {@link UserInputRequest}. Kept as an alias for backwards compatibility.
 * When both `onElicitation` and `onUserInput` are provided on `RuntimeExecuteParams`,
 * `onUserInput` wins and `onElicitation` is ignored.
 */
export interface ElicitationRequest {
  elicitationId: string;
  source: string;
  message: string;
  requestedSchema?: Record<string, unknown>;
  mode?: 'form' | 'url';
  url?: string;
  native?: unknown;
}

/** @deprecated Use {@link UserInputResponse}. */
export interface ElicitationResponse {
  action: 'accept' | 'decline' | 'cancel';
  content?: Record<string, unknown>;
}

/** @deprecated Use {@link UserInputHandler}. */
export type ElicitationHandler = (req: ElicitationRequest) => Promise<ElicitationResponse>;

// --- Runtime Adapter ---

/**
 * Inline skill definition passed at execute() time. Materialized to a tmpdir for
 * the duration of the call and removed in finally — no persistent files.
 *
 * Per-adapter mapping:
 * - claude-code: tmpdir registered as a `local` plugin (Options.plugins).
 * - gemini: passed as `Config.skills` SkillDefinition[] with `body` inline.
 * - opencode: mirrored to `<cwd>/.opencode/skills/agent-adapters-<uuid>-<slug>/SKILL.md`.
 * - codex: mirrored to `<cwd>/.agents/skills/agent-adapters-<uuid>-<slug>/SKILL.md`.
 */
export interface InlineSkill {
  /** kebab-case identifier, must be unique within the call */
  name: string;
  /** one-line summary shown to the model in the skill listing */
  description: string;
  /** Markdown body without frontmatter — the helper prepends frontmatter */
  content: string;
  /**
   * Additional files placed alongside SKILL.md in the same skill directory.
   * Keyed by relative path (POSIX-style separators); values are file contents.
   * Models can reference them with Read/Glob just like assets in a real
   * `.claude/skills/<name>/` directory. Keys must be relative, must not contain
   * `..` segments, and must not equal `SKILL.md` (use `content` for that).
   *
   * Caveat: Gemini consumes skills via `SkillDefinition.body` (single string),
   * so the gemini adapter emits a `console.warn` when this field is non-empty —
   * the extra files are written to disk but the model only sees `content`.
   */
  files?: Record<string, string>;
  /** Optional extra string/number/boolean keys merged into frontmatter */
  metadata?: Record<string, string | number | boolean>;
}

/**
 * Programmatically-defined subagent the model can invoke via the native agent
 * tool (claude-code's Agent/Task). Adapter-agnostic subset of what the
 * underlying SDK exposes; see per-adapter mapping below.
 *
 * Only honored by adapters whose {@link architectureCapabilities} report
 * `subagentDefinition: true` (currently claude-code*). Other adapters ignore
 * the definitions and emit a one-shot `warning` event — observing subagents is
 * still supported everywhere, only *defining* them is gated.
 *
 * Per-adapter mapping:
 * - claude-code: mapped 1:1 onto SDK `Options.agents[name]` (AgentDefinition).
 */
export interface SubagentDefinition {
  /** Unique identifier — the agent type the model invokes (e.g. "code-explorer"). */
  name: string;
  /** Natural-language description of WHEN to use this agent; shown to the model. */
  description: string;
  /** The subagent's system prompt. */
  prompt: string;
  /** Tool allow-list for the subagent. Omitted → inherits the parent's tools. */
  tools?: string[];
  /** Tool names explicitly disallowed for the subagent. */
  disallowedTools?: string[];
  /**
   * Model alias ('sonnet' | 'opus' | 'haiku') or full model ID. Omitted →
   * inherits the main model. Passed through to the SDK verbatim (the SDK
   * resolves aliases), so unified model IDs are NOT re-resolved here.
   */
  model?: string;
  /** Skill names to preload into the subagent's context. */
  skills?: string[];
  /** Max agentic turns the subagent may take. */
  maxTurns?: number;
  /** Reasoning effort level for the subagent. */
  effort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
}

export interface RuntimeExecuteParams<A extends Architecture = Architecture> {
  prompt: string;
  /**
   * Images attached to the initial `prompt`. Each is delivered to the underlying
   * SDK in its native form — see {@link ImageInput} for per-adapter mapping.
   * Adapters that must materialize an image to disk (codex, opencode) write it to
   * a temp dir removed when the call ends. Omitted/empty → identical to a
   * text-only prompt. Mid-turn images are also supported via
   * {@link RuntimeAdapter.pushMessage}'s `images` argument (claude-code).
   */
  images?: ImageInput[];
  systemPrompt: string;
  model: A extends keyof ArchitectureModelMap ? ArchitectureModelMap[A] : string;

  /**
   * Tool names that may be used WITHOUT an approval prompt.
   *
   * **Auto-approves only — it never restricts.** Omitting a tool here does not
   * make it unavailable; it only means the tool goes through whatever approval
   * path the adapter normally uses. To remove capability, use
   * {@link disallowedToolGroups}.
   *
   * Renamed from `allowedTools` in 0.9.6: the old name read as a restriction,
   * was documented as nothing, and was silently ignored by three of four
   * adapters. There is no alias — the rename is deliberate and breaking.
   *
   * An adapter with **no auto-approval primitive** emits exactly one `warning`
   * event for the run when this field is supplied, instead of ignoring it in
   * silence. A tool in a group denied by {@link disallowedToolGroups} stays
   * denied even when named here — a deny always outranks auto-approval.
   *
   * **Restoration under path-scope (M15 L2, layer 3).** A group path-scope
   * hides (it has an identifier the gate cannot bound at the run's strength)
   * is removed whole; naming one of its identifiers here restores THAT
   * identifier only — visible and callable, with a reach the scope does not
   * bound, by your choice. Its siblings stay hidden, and nothing an M18 deny
   * removed (explicit, preset, `keepToolGroups` complement or implication) is
   * ever restored. The probe reports it as `restoredBy`. An adapter with no
   * auto-approval primitive (gemini) cannot restore.
   */
  autoApproveTools?: string[];

  /**
   * Classes of built-in tool capability this run may not use (M18).
   *
   * - **Absent or `[]` → today's behaviour byte for byte.** Backward compatible
   *   no-op.
   * - **Deny-only and additive.** Groups derived from a preset (see
   *   {@link planMode}) and groups named here are UNIONED — a preset can never
   *   be weakened by omitting its groups. Duplicates collapse; order is
   *   insignificant.
   * - **Fail-closed.** A group with no primitive on the target adapter, or an
   *   unknown group string, refuses the run BEFORE dispatch with
   *   {@link AdapterToolPolicyError} — never mid-stream, and with no partial
   *   application of the remaining enforceable groups. Silently dropping an
   *   unrecognized entry from a security policy would enforce less than was
   *   asked for.
   * - **Four layers, in this order (M15 L2).** (1) This deny — with the preset,
   *   the {@link keepToolGroups} complement and every implication such as
   *   `shell ⇒ skills` — wins: neither {@link autoApproveTools} nor an M15
   *   path-scope allow rule re-admits a denied tool. (2) Path-scope hides the
   *   groups its gate cannot bound at the post-degradation strength; hiding is
   *   not a deny and fires no implication. (3) {@link autoApproveTools}
   *   restores single identifiers of a hidden group. (4) A group
   *   {@link keepToolGroups} names, hidden with nothing restored, refuses the
   *   run.
   * - **Built-ins only.** An MCP tool is never denied by group — MCP tool names
   *   are opaque and cannot be reliably classified. A filesystem MCP server
   *   survives a `file-read` + `file-write` deny; the remedy is to withhold the
   *   server.
   * - **Immutable on resume** — a capability gate must not shrink or grow
   *   mid-session (see {@link findResumeViolations}).
   *
   * Call `probeToolGating(architecture, groups)` BEFORE dispatch to learn each
   * group's enforcement strength and documented escape surfaces; a startup
   * event arrives too late to decline the run.
   */
  disallowedToolGroups?: ToolGroup[];

  /**
   * The allow-shaped input to M18: the classes of built-in capability this run
   * KEEPS. Every other group of the running library version's `ALL_TOOL_GROUPS`
   * is denied — the field desugars into a deny set, so the contract stays
   * deny-shaped.
   *
   * - **Upgrade safety.** The complement is taken against the `ALL_TOOL_GROUPS`
   *   of the library version that RUNS, so a group added by a later version is
   *   denied for every consumer of this field. A consumer using only
   *   {@link disallowedToolGroups} keeps the widening risk: a group it never
   *   named stays allowed after an upgrade.
   * - **Empty-array asymmetry.** `disallowedToolGroups: []` is a no-op;
   *   `keepToolGroups: []` is NOT — it keeps nothing, denying every group and
   *   leaving only the core (task tracking, deferred-tool search, the user-input
   *   request). Absent → no effect.
   * - **Deny wins.** A group named both here and in
   *   {@link disallowedToolGroups}, or in a preset such as {@link planMode}, is
   *   denied: this field can never re-admit a denied or preset group.
   * - **Validation.** An unknown group string refuses the run before dispatch
   *   with {@link AdapterToolPolicyError}, exactly like one in
   *   {@link disallowedToolGroups}; duplicates collapse; order is insignificant.
   *   The resolved deny set goes through the same fail-closed gate, so keeping
   *   too little on an adapter that cannot enforce the rest refuses the run.
   * - **Kept but hidden → refused (M18 rule 4).** Naming a group that
   *   path-scope ({@link allowedPaths} / {@link disallowedPaths}) hides at the
   *   strength the run gets after degradation — on claude-code soft: `shell`,
   *   `skills`, `orchestration`; hard: `orchestration`; on gemini: `shell` —
   *   refuses the run before dispatch with {@link AdapterToolPolicyError}
   *   unless {@link autoApproveTools} restores at least one of its identifiers.
   *   The ways out: leave the group out of this field, or restore the
   *   identifiers you want (on gemini, which cannot restore, only the first).
   *   A kept group a deny already removes — a preset such as `planMode`, or an
   *   implication such as `shell ⇒ skills` under `keepToolGroups: ['skills']` —
   *   is reported denied, not hidden, and does not refuse.
   * - **Immutable on resume**, like {@link disallowedToolGroups}.
   */
  keepToolGroups?: ToolGroup[];

  /**
   * Names of builtin MCP servers to instantiate.
   * Consumer (e.g. InHarness CLI) should resolve these into concrete `mcpServers`
   * entries before calling the adapter. Adapters do not read this field directly.
   */
  builtinMCPServers?: string[];

  /**
   * Final filtered list of allowed MCP tool names.
   * Consumer should use this to filter tools when building MCP servers.
   * Adapters do not read this field directly — they receive pre-built servers via `mcpServers`.
   */
  allowedMCPTools?: string[];

  /** MCP servers to connect — adapters read this field. */
  mcpServers?: Record<string, McpServerConfig>;

  /**
   * Inline skill definitions materialized to a tmpdir for this call only and
   * removed in `finally` (abort-safe). See {@link InlineSkill} for per-adapter wiring.
   */
  skills?: InlineSkill[];

  /**
   * Programmatically-defined subagents the model can invoke via the native
   * agent tool. Only honored by adapters whose {@link architectureCapabilities}
   * report `subagentDefinition: true` (currently claude-code*). Other adapters
   * ignore the field and emit a one-shot `warning` event.
   * See {@link SubagentDefinition} for the shape and per-adapter mapping.
   */
  subagents?: SubagentDefinition[];

  /**
   * Definitions-only delegation (M06). When `true`, an `Agent`/`Task` call is
   * refused before any helper starts unless its agent type names a definition
   * in {@link subagents} EXACTLY (case-sensitive); a call omitting the agent
   * type and a call naming an SDK built-in agent type are refused alike.
   * Addressing a helper this run already spawned (`SendMessage`) is not a spawn
   * and stays allowed. A refused call surfaces as that call's errored
   * `tool_result` (`isError: true`).
   *
   * Fail-closed, never warn-and-ignore — the run is refused before dispatch
   * with {@link AdapterToolPolicyError} when:
   * - `subagents` is absent or empty: a run that may spawn nothing is a
   *   `delegation` deny and must be written as one (`disallowedToolGroups`);
   * - the adapter cannot tell a definition from an SDK built-in at spawn time,
   *   i.e. `architectureCapabilities(arch).subagentDefinition` is `false`
   *   (codex, opencode, gemini);
   * - on claude-code, the call-time hook is not authoritative over the run's
   *   permission posture.
   *
   * On claude-code the flag also implies an `orchestration` deny (M18). On
   * resume the field and, while `true`, the set of definition names are
   * immutable. Absent or `false` → delegation behaves as before.
   */
  subagentsExclusive?: boolean;

  cwd?: string;
  /**
   * Filesystem path scoping for the agent's tools — an engine-neutral way to say
   * "this run may only read/write under these paths". Each adapter maps the intent
   * onto its SDK's native sandbox primitive (or, where it has none, emits a one-shot
   * `warning` and runs unscoped). Both fields absent/empty is a no-op (identical to
   * the pre-scoping behavior).
   *
   * - **Precedence:** `disallowedPaths` > `allowedPaths` > the implicit base (`cwd`).
   *   A path matched by `disallowedPaths` is blocked even if it sits inside an
   *   `allowedPaths` root.
   * - **Scope:** read AND write combined (no separate read/write split yet).
   * - **Relative entries are normalized, not rejected** — resolved against `cwd`
   *   before mapping.
   * - Composes **additively** with {@link planMode}: both only ever narrow access.
   * - **Immutable on resume:** changing either field on a resumed session is a
   *   violation (see {@link findResumeViolations}) — a sandbox must not be re-scoped
   *   mid-session; fork a new session instead.
   *
   * Whether an adapter honors these at all is advertised by
   * `architectureCapabilities(arch).pathScope`. The actual enforcement *strength*
   * (hard OS-syscall vs soft model-visible) is a separate, runtime-confirmable
   * signal — see {@link probePathScope} and the `adapter_ready` event's `pathScope`.
   */
  allowedPaths?: string[];
  disallowedPaths?: string[];
  /**
   * Resume a prior session/thread so this turn continues the same conversation.
   *
   * **Invariant:** `model` and the reasoning/thinking configuration must stay
   * constant across all turns of a resumed session. Adapters are stateless and do
   * NOT enforce this — changing them is the consumer's responsibility to prevent.
   * On claude-code it fails hard (Anthropic rejects a resumed turn whose thinking
   * config differs from the prior assistant message's immutable thinking blocks:
   * `400 ... thinking blocks ... cannot be modified`); on other adapters switching
   * model/reasoning mid-thread is still incorrect.
   *
   * Use {@link getSessionResumeConstraints} to know which fields to lock in your UI
   * once a thread is active, and {@link findResumeViolations} to detect (before this
   * call) whether the consumer changed an immutable field — in which case start a
   * NEW session instead of resuming.
   */
  resumeSessionId?: string;
  /**
   * Upper bound on internal LLM turns the adapter will let the SDK take
   * before terminating. Per-adapter semantics differ — read carefully:
   *
   * - **claude-code**: maps to SDK `Options.maxTurns`, which counts
   *   CUMULATIVELY across the resumed session — prior turns loaded from
   *   `resumeSessionId` are included in the counter. Passing a low value
   *   (e.g. `maxTurns: 1`) on a resumed call will typically error with
   *   "Reached maximum number of turns (N)" before the model can respond.
   *   For resumed calls either omit `maxTurns` or set it generously above
   *   the prior turn count. See claude-code-sdk SKILL.md.
   * - **gemini**: maps to `Config.maxSessionTurns`. `undefined` resolves to
   *   `-1` (no limit). Per-session semantics; same caveat may apply on
   *   resumed sessions.
   * - **codex**: ignored. Codex's `runStreamed` is naturally one
   *   `execute()` = one turn; the SDK has no equivalent option.
   * - **opencode**: ignored. The OpenCode SDK does not expose a turn cap.
   */
  maxTurns?: number;
  /**
   * The absolute backstop: bounds the whole `execute()` call, measured from run
   * start. Armed exactly once and never re-armed — no event, frame, tool result
   * or progress notification moves it. Under `streamingInput: true` the one
   * timer spans the whole session; a `pushMessage()` buys no fresh budget.
   * Expiry ends the run with {@link AdapterTimeoutError} (runtime phase).
   *
   * Omitting it is a guarantee, not a default: no adapter arms a wall-clock
   * timer and no fallback value applies. Bounds armed on something other than
   * run start (M17's background hold cap) are unaffected.
   */
  timeoutMs?: number;
  /**
   * The idle clock: advances ONLY while nothing is outstanding, and stops
   * (without resetting — the budget is cumulative) while work is in flight.
   * It is not a "last sign of life" timer — ordinary events never move it.
   * Expiry ends the run with {@link AdapterIdleTimeoutError} (runtime phase).
   * Omitted → no idle clock at all.
   *
   * Outstanding work, each paired with the bound that does cover it:
   *
   * | outstanding work                            | bounded by                              |
   * | ------------------------------------------- | --------------------------------------- |
   * | a `tool_use` with no `tool_result` yet      | {@link toolCallTimeoutMs}               |
   * | an open subagent                            | {@link subagentTimeoutMs}               |
   * | an unsettled background task                | the hold cap (`claude_backgroundHoldCapMs`) |
   * | a subagent still open past its turn's `result` | the hold cap (silence shared across tracked units) and {@link subagentTimeoutMs} (its own silence) |
   * | a `streamingInput` channel open, waiting for the next push | the backstop {@link timeoutMs} |
   * | a nested turn started from inside the run   | the clocks of its own `execute()`       |
   * | an unanswered `user_input_request`          | nothing — `timeoutMs` / `abort()` only  |
   *
   * Under `streamingInput: true` only the backstop runs between pushes: a push
   * buys no fresh budget, and the idle clock does not advance while the channel
   * sits open waiting for the consumer's next message.
   */
  idleTimeoutMs?: number;
  /**
   * Cap on ONE tool call, in milliseconds. Armed when a `tool_use` is emitted and
   * disarmed by its matching `tool_result`; armed per call, not per run, so two
   * sequential calls each get the full value. Expiry ends the RUN — not just the
   * call — with {@link AdapterToolCallTimeoutError} (runtime phase), naming the
   * call it cut short: no adapter can hand the model a result for an abandoned
   * call, so a coarse whole-run stop is the contract.
   *
   * Exempt: a `tool_use` that opens a subagent (bounded by {@link subagentTimeoutMs}
   * alone), and a call with an unanswered `user_input_request` under it — a human
   * is slow, not the call. A request names no call, so every call in flight is
   * suspended while any request is unanswered and armed again with the FULL value
   * once none is left. A turn's `result` does not disarm a call; only its own
   * `tool_result` does.
   *
   * Omitting it is a guarantee, not a default: no adapter arms a per-call timer.
   */
  toolCallTimeoutMs?: number;
  /**
   * Cap on ONE open subagent, in milliseconds. A field of the run, not of the
   * subagent definition, so a subagent spawned with no definition is bounded too.
   * Armed when the subagent opens and returned to its full value ONLY by that
   * subagent's own lifecycle events — its `subagent_started` (a re-entry's
   * `resumed: true` start included) and every `subagent_progress` carrying its
   * `taskId`. Nothing else on the stream re-arms it.
   *
   * Expiry ends the run with {@link AdapterSubagentTimeoutError}; the open
   * subagent is closed by the synthesized `subagent_completed { status: 'aborted' }`
   * like any run-level termination. Where subagent lifecycle is synthesized rather
   * than native (opencode, gemini), the cap is worth exactly what the synthesis is.
   *
   * Omitted → no subagent carries a cap.
   */
  subagentTimeoutMs?: number;
  architectureConfig?: Record<string, unknown>;

  /**
   * Prior cumulative usage for this resumed thread, for cross-process scenarios.
   *
   * Codex SDK is the only wrapped SDK that reports session-level cumulative
   * usage in `turn.completed.usage` (openai/codex#17539); the codex adapter
   * converts it to per-`execute()` delta by subtracting the prior cumulative
   * tracked in a module-scoped LRU. In a single long-running process the LRU
   * works transparently. If your runtime spawns a new process per `execute()`
   * call (the LRU starts empty every turn), persist the previous turn's raw
   * cumulative on your side and pass it here so the per-call delta stays
   * accurate. Without `priorUsage` in a cross-process setup, the first
   * resumed-turn `result.usage` after each restart is the full session
   * cumulative — a known artifact of the LRU being in-memory only.
   *
   * Ignored by claude-code, gemini, opencode — those SDKs already report
   * per-`execute()` usage natively.
   */
  priorUsage?: UsageStats;

  /**
   * Opt into streaming-input mode. When true the adapter feeds the underlying
   * SDK an open `AsyncIterable` of user messages instead of a one-shot string
   * prompt, enabling {@link RuntimeAdapter.pushMessage} for mid-turn injection.
   * The initial `prompt` is seeded as the first message.
   *
   * In this mode `execute()` may yield MULTIPLE `result` events — one per
   * delivered turn — and the stream stays alive across turns until the input
   * channel drains (no pending pushes after a turn's `result`) or `abort()` is
   * called. With `streamingInput` absent/false the one-shot contract is
   * unchanged: a single `result` then the stream ends.
   *
   * Only honored by adapters whose {@link architectureCapabilities} report
   * `midTurnPush: true` (currently claude-code). Ignored elsewhere — those
   * adapters run the normal one-shot path and `pushMessage` returns false.
   */
  streamingInput?: boolean;

  /**
   * Plan-only mode: a **preset** that desugars into deny-groups (M18).
   *
   * ```
   * planMode: true   →   disallowedToolGroups: ['file-write', 'shell']
   * ```
   *
   * Reads and web stay available — plan mode must still be able to research.
   * The preset is **not a weaker mode**: it produces identical deny-groups and
   * inherits the fail-closed posture, so an adapter that cannot enforce them
   * **refuses the run** rather than warning. On codex that means `planMode:
   * true` now refuses outright (it has no `shell` primitive) instead of
   * silently delivering a read-only sandbox with a live shell.
   *
   * Preset-derived groups are UNIONED with {@link disallowedToolGroups}, so
   * plan mode can be widened but never weakened. The documented opt-out is an
   * explicit empty `disallowedToolGroups`.
   *
   * MCP servers listed in `mcpServers` remain executable — M18 gates built-ins
   * only, and the consumer is responsible for passing read-only servers.
   *
   * There are no per-adapter plan-mode special cases left; every adapter goes
   * through the deny-group path. See `PLAN_MODE_DENY_GROUPS`.
   */
  planMode?: boolean;

  /**
   * Unified callback invoked when:
   * (a) the model invokes a first-class ask-user tool (AskUserQuestion / ask_user / opencode question event), or
   * (b) an MCP server emits an `elicitation/request` side-channel notification.
   *
   * Supported per adapter:
   * - claude-code: AskUserQuestion tool + MCP elicitation
   * - opencode: native question events (question.asked/replied/rejected)
   * - gemini: AskUserTool via MessageBus — only activated when this callback is provided
   *   (otherwise `ask_user` remains excluded to preserve current behavior)
   * - codex: not supported; passing the callback emits a one-shot warning event
   *
   * When both `onUserInput` and the deprecated `onElicitation` are provided,
   * `onUserInput` takes precedence and `onElicitation` is ignored.
   */
  onUserInput?: UserInputHandler;

  /**
   * @deprecated Use {@link onUserInput}. Retained for backwards compatibility;
   * bridged internally to `onUserInput` when the new handler is not provided.
   */
  onElicitation?: ElicitationHandler;
}

export interface RuntimeAdapter {
  architecture: Architecture;
  execute(params: RuntimeExecuteParams): AsyncIterable<UnifiedEvent>;
  abort(): void;
  /**
   * Push a user message into the live session mid-turn (streaming-input mode).
   *
   * Returns `true` if the message was accepted onto the open input channel for
   * delivery, `false` if the channel is closed/closing (the turn ended) or the
   * adapter is not running with `RuntimeExecuteParams.streamingInput`. On
   * `false` the caller should re-dispatch the message after the turn as a fresh
   * `execute()` with `resumeSessionId` — there is no lost-message window, the
   * boolean tells you which path the message took.
   *
   * Optional `images` are normalized into the underlying SDK's image content the
   * same way {@link RuntimeExecuteParams.images} is for the initial prompt, and
   * echoed on the emitted `user_message` event. Resolution is synchronous (a
   * `file` source is read with `readFileSync`) so the boolean contract above is
   * preserved; an unsupported media type or unreadable file is thrown
   * synchronously — distinct from the `false` return (closed channel).
   *
   * Accepting a push emits a {@link UnifiedEvent} `{ type: 'user_message' }`.
   *
   * Optional: adapters without streaming-input support omit it. Check
   * {@link architectureCapabilities}`(arch).midTurnPush` before relying on it.
   */
  pushMessage?(text: string, images?: ImageInput[]): boolean;
}

export type AdapterFactory = () => RuntimeAdapter;

// --- Errors ---

export class AdapterError extends Error {
  /** OS error code (e.g. `EEXIST`) when the cause is a Node.js system error. */
  readonly code?: string;
  /** Negative OS errno when the cause is a Node.js system error. */
  readonly errno?: number;
  /** Failing syscall (e.g. `open`) when the cause is a Node.js system error. */
  readonly syscall?: string;
  /** Filesystem path involved, when the cause is a Node.js system error. */
  readonly path?: string;

  constructor(
    message: string,
    public readonly adapter: string,
    public readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'AdapterError';
    // Hoist structured fields off the cause so they survive serialization.
    // `Error.message`/`.stack` are non-enumerable (dropped by JSON.stringify),
    // and a cause that crossed a worker/bridge boundary often arrives as a
    // bare `{ errno, code, syscall }` with its `path` and message gone. Lifting
    // these onto the instance (plus toJSON) makes the wire payload self-describing.
    const sys = extractSysError(cause);
    if (sys.code !== undefined) this.code = sys.code;
    if (sys.errno !== undefined) this.errno = sys.errno;
    if (sys.syscall !== undefined) this.syscall = sys.syscall;
    if (sys.path !== undefined) this.path = sys.path;
  }

  /** Serialization-safe shape: surfaces the human `message` and OS fields that
   *  a plain `JSON.stringify(error)` would otherwise drop. */
  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      message: this.message,
      adapter: this.adapter,
      ...(this.code !== undefined ? { code: this.code } : {}),
      ...(this.errno !== undefined ? { errno: this.errno } : {}),
      ...(this.syscall !== undefined ? { syscall: this.syscall } : {}),
      ...(this.path !== undefined ? { path: this.path } : {}),
    };
  }
}

export class AdapterInitError extends AdapterError {
  constructor(adapter: string, cause?: unknown) {
    const reason = causeToReason(cause);
    const sys = extractSysError(cause);
    const hint = sys.code ? initHint(sys) : undefined;
    const message =
      `Failed to initialize ${adapter} adapter` +
      (reason ? `: ${reason}` : '') +
      (hint ? ` — ${hint}` : '');
    super(message, adapter, cause);
    this.name = 'AdapterInitError';
  }
}

/** Fields lifted from a Node.js system error (or a plain object shaped like one
 *  after losing its Error prototype crossing a worker/bridge boundary). */
interface SysErrorFields {
  code?: string;
  errno?: number;
  syscall?: string;
  path?: string;
}

function extractSysError(cause: unknown): SysErrorFields {
  if (!cause || typeof cause !== 'object') return {};
  const c = cause as Record<string, unknown>;
  const out: SysErrorFields = {};
  if (typeof c.code === 'string') out.code = c.code;
  if (typeof c.errno === 'number') out.errno = c.errno;
  if (typeof c.syscall === 'string') out.syscall = c.syscall;
  if (typeof c.path === 'string') out.path = c.path;
  return out;
}

/** Actionable, code-specific guidance for init-phase OS failures. */
function initHint(sys: SysErrorFields): string | undefined {
  const target = sys.path ? `\`${sys.path}\`` : 'the target file';
  switch (sys.code) {
    case 'EEXIST':
      return (
        `a leftover file already exists (${target}) — likely a stale temp/lock from a ` +
        'previously crashed run; remove it or point CLAUDE_CODE_TMPDIR / CLAUDE_CONFIG_DIR at a clean path'
      );
    case 'EACCES':
    case 'EPERM':
      return `permission denied for ${target} — check filesystem permissions and ownership`;
    case 'EROFS':
      return `read-only filesystem for ${target} — point CLAUDE_CODE_TMPDIR / CLAUDE_CONFIG_DIR at a writable path`;
    case 'ENOSPC':
      return `no space left on device while writing ${target}`;
    case 'ENOENT':
      return `a path component is missing for ${target} — check cwd and CLAUDE_CONFIG_DIR`;
    default:
      return undefined;
  }
}

function causeToReason(cause: unknown): string | undefined {
  if (cause === undefined || cause === null) return undefined;
  if (typeof cause === 'string') return cause || undefined;

  // Build the reason from structured OS fields so it stays useful even when the
  // native message was lost (bare `{ errno, code, syscall }` from a bridge).
  const sys = extractSysError(cause);
  if (sys.code) {
    if (cause instanceof Error && cause.message) {
      // Native message is richest; keep it, but ensure the code is visible.
      return cause.message.includes(sys.code) ? cause.message : `${sys.code}: ${cause.message}`;
    }
    const where = sys.syscall ? ` (${sys.syscall})` : '';
    const at = sys.path ? ` at ${sys.path}` : '';
    return `${sys.code}${where}${at}`;
  }

  if (cause instanceof Error) return cause.message || undefined;
  try {
    return JSON.stringify(cause);
  } catch {
    return String(cause);
  }
}

/** `timeoutMs` exceeded — the absolute backstop, armed once at run start. */
export class AdapterTimeoutError extends AdapterError {
  constructor(adapter: string, timeoutMs: number) {
    super(`${adapter} adapter timed out after ${timeoutMs}ms`, adapter);
    this.name = 'AdapterTimeoutError';
  }
}

/**
 * `idleTimeoutMs` exceeded: the run went quiet while nothing was outstanding —
 * while it still owed the consumer something. A stall to diagnose rather than a
 * limit to raise, hence kept apart from {@link AdapterTimeoutError} by class and
 * by `name`.
 */
export class AdapterIdleTimeoutError extends AdapterError {
  constructor(
    adapter: string,
    readonly idleTimeoutMs: number,
  ) {
    super(`${adapter} adapter went idle for ${idleTimeoutMs}ms with nothing outstanding`, adapter);
    this.name = 'AdapterIdleTimeoutError';
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), idleTimeoutMs: this.idleTimeoutMs };
  }
}

/**
 * `toolCallTimeoutMs` exceeded: ONE tool call stood still while the run around it
 * was healthy — a tool or a server to look at, not a budget to raise. Carries the
 * call it cut short (`toolName`, `toolUseId`); both survive `toJSON()`.
 */
export class AdapterToolCallTimeoutError extends AdapterError {
  constructor(
    adapter: string,
    readonly toolCallTimeoutMs: number,
    readonly toolName: string,
    readonly toolUseId: string,
  ) {
    super(
      `${adapter} adapter ended the run: tool call \`${toolName}\` (${toolUseId}) ` +
        `did not return within ${toolCallTimeoutMs}ms (toolCallTimeoutMs)`,
      adapter,
    );
    this.name = 'AdapterToolCallTimeoutError';
  }

  override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      toolCallTimeoutMs: this.toolCallTimeoutMs,
      toolName: this.toolName,
      toolUseId: this.toolUseId,
    };
  }
}

/**
 * `subagentTimeoutMs` exceeded: one open subagent reported no lifecycle event of
 * its own (`subagent_started` / `subagent_progress`) for that long. Carries the
 * subagent's `taskId`; survives `toJSON()`.
 */
export class AdapterSubagentTimeoutError extends AdapterError {
  constructor(
    adapter: string,
    readonly subagentTimeoutMs: number,
    readonly taskId: string,
  ) {
    super(
      `${adapter} adapter ended the run: subagent ${taskId} reported no progress ` +
        `for ${subagentTimeoutMs}ms (subagentTimeoutMs)`,
      adapter,
    );
    this.name = 'AdapterSubagentTimeoutError';
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), subagentTimeoutMs: this.subagentTimeoutMs, taskId: this.taskId };
  }
}

export class AdapterAbortError extends AdapterError {
  constructor(adapter: string) {
    super(`${adapter} adapter was aborted`, adapter);
    this.name = 'AdapterAbortError';
  }
}

/**
 * The adapter held the session open for tracked work (M17) — a background task or a
 * held subagent — and that work stopped reporting for longer than the cap allows,
 * so the run was ended and whatever was still unsettled was abandoned unfinished.
 *
 * WHY THIS IS AN ERROR AND NOT A WARNING. The alternative — and what the adapter did
 * before — was to close its input channel and let the run continue. That channel is
 * the CLI's only host-side control transport: MCP tool calls, permission prompts,
 * hook callbacks and elicitation all ride it. Closing it under a live CLI produced a
 * session that kept talking while every one of those silently stopped working, and
 * the consumer's only clue was a warning string among dozens of successful-looking
 * empty tool results. A terminal, typed error is something a consumer can branch on;
 * a warning was not.
 *
 * Distinguishable from {@link AdapterAbortError} (the consumer called `abort()`) and
 * {@link AdapterTimeoutError} (the consumer's own `timeoutMs` elapsed) both by class
 * and by `name`, which survives serialization. `capMs` is the bound that was hit —
 * `claude_backgroundHoldCapMs`, or the built-in default.
 */
export class AdapterBackgroundHoldExpiredError extends AdapterError {
  constructor(
    adapter: string,
    readonly capMs: number,
  ) {
    super(
      `${adapter} adapter ended the run: no tracked background task or subagent reported for ${capMs}ms ` +
        'while work was still unsettled. ' +
        'The session was terminated rather than left open with a closed control channel; ' +
        'any remaining tracked work is abandoned and its completion will not be reported. ' +
        'Raise or disarm the bound with the `claude_backgroundHoldCapMs` architecture option.',
      adapter,
    );
    this.name = 'AdapterBackgroundHoldExpiredError';
  }

  override toJSON(): Record<string, unknown> {
    return { ...super.toJSON(), capMs: this.capMs };
  }
}

/** Why `subagentsExclusive: true` refused a run — see {@link AdapterToolPolicyError.subagentsExclusive}. */
export type SubagentsExclusiveRefusal = 'unsupported' | 'no-definitions' | 'hook-not-authoritative';

const SUBAGENTS_EXCLUSIVE_CLAUSE: Record<SubagentsExclusiveRefusal, string> = {
  'no-definitions':
    'cannot honor `subagentsExclusive: true` with no `subagents` definitions — a run that may spawn ' +
    'nothing is a `delegation` deny; write it as `disallowedToolGroups: [\'delegation\']`',
  unsupported:
    'cannot enforce `subagentsExclusive` — it does not turn `subagents` into native agent types, so it ' +
    'cannot tell a definition from an SDK built-in agent type at spawn time',
  'hook-not-authoritative':
    'cannot enforce `subagentsExclusive` — the call-time hook that would refuse a non-matching ' +
    '`Agent`/`Task` call is not authoritative on this adapter',
};

const SUBAGENTS_EXCLUSIVE_REMEDY: Record<SubagentsExclusiveRefusal, string> = {
  'no-definitions':
    'Pass `subagents` definitions, or write the request as `disallowedToolGroups: [\'delegation\']`.',
  unsupported:
    'Use an adapter reporting `subagentDefinition: true` in `architectureCapabilities()`, or drop ' +
    '`subagentsExclusive`.',
  'hook-not-authoritative':
    'Use an adapter whose call-time hook is authoritative, or drop `subagentsExclusive`.',
};

/**
 * A requested {@link ToolGroup} cannot be enforced on the target adapter, an
 * unknown group string was supplied, `subagentsExclusive: true` cannot be
 * honored (M06), or `keepToolGroups` names a group path-scope hides with no
 * identifier of it restored through `autoApproveTools` (M18 rule 4, named in
 * the message with both ways out) — so the run was REFUSED before anything was
 * dispatched.
 *
 * WHY THIS IS A REFUSAL, NOT A FAILURE. Every other class in this hierarchy
 * ends a run that had already started. This one is raised before the adapter
 * touches its SDK: no process was spawned, no turn was billed, and none of the
 * enforceable groups were applied on their own. M18 is fail-closed on purpose —
 * running with a hole in the policy is worse than not running, so there is no
 * partial application and no silent downgrade to a weaker gate.
 *
 * DELIVERY. Like the rest of the hierarchy this arrives as
 * `{ type: 'error', error, phase: 'init' }` — the iterator never throws
 * (M01/M13). "Pre-dispatch" describes the moment of decision, not the channel.
 * A consumer that needs to decline BEFORE calling `execute()` calls the
 * synchronous `probeToolGating(architecture, groups)` instead. That probe sees
 * tool groups only and does not foresee a `subagentsExclusive` refusal. That
 * one is foreseen from `architectureCapabilities(architecture).subagentDefinition`
 * (`false` always refuses), and from the rule that `subagentsExclusive: true`
 * without `subagents` definitions is always refused.
 *
 * Carries the adapter id, the groups that could not be enforced, any unknown
 * group strings, and the groups that WOULD have been enforceable together with
 * their strength — so a consumer can tell "wrong adapter for this policy" from
 * "typo in the policy" without parsing the message. `toJSON` carries all of it
 * through, so a logged refusal is as actionable as a caught one.
 */
export class AdapterToolPolicyError extends AdapterError {
  /** Requested groups with no primitive on this adapter. */
  readonly unenforceable: ToolGroup[];
  /** Entries that are not a known group at all. */
  readonly unknownGroups: string[];
  /** Requested groups that could have been enforced, with their strength. */
  readonly enforceable: Array<{ group: ToolGroup; strength: ToolGatingStrength }>;
  /**
   * Why `subagentsExclusive: true` refused the run, when it did (M06):
   * `'no-definitions'` — no `subagents` were given, so the request is a
   * `delegation` deny and must be written as one; `'unsupported'` — the adapter
   * cannot tell a definition from an SDK built-in at spawn time;
   * `'hook-not-authoritative'` — the call-time hook that would enforce it is not
   * authoritative on this adapter. Absent when the flag played no part.
   */
  readonly subagentsExclusive?: SubagentsExclusiveRefusal;

  constructor(
    adapter: string,
    detail: {
      unenforceable: ToolGroup[];
      unknownGroups: string[];
      enforceable: Array<{ group: ToolGroup; strength: ToolGatingStrength }>;
      subagentsExclusive?: SubagentsExclusiveRefusal;
      /**
       * Kept-but-hidden groups (M18 rule 4): named in `keepToolGroups`, hidden
       * by path-scope at the post-degradation strength, with no identifier
       * restored through `autoApproveTools`. `restorableWith` lists the
       * identifiers that could restore the group on this adapter — empty where
       * the adapter cannot restore, so the message offers only dropping it.
       * Message input only: it is not kept as a structured field.
       */
      keptHidden?: Array<{ group: ToolGroup; restorableWith: string[] }>;
    },
  ) {
    const keptHidden = detail.keptHidden ?? [];
    const parts: string[] = [];
    if (detail.unenforceable.length > 0) {
      parts.push(
        `has no primitive for ${detail.unenforceable.map((g) => `\`${g}\``).join(', ')}`,
      );
    }
    if (detail.unknownGroups.length > 0) {
      parts.push(
        `does not recognize ${detail.unknownGroups.map((g) => `\`${g}\``).join(', ')} as a tool group`,
      );
    }
    if (detail.subagentsExclusive !== undefined) {
      parts.push(SUBAGENTS_EXCLUSIVE_CLAUSE[detail.subagentsExclusive]);
    }
    if (keptHidden.length > 0) {
      const names = keptHidden.map((k) => `\`${k.group}\``).join(', ');
      parts.push(
        `cannot keep ${names}: \`keepToolGroups\` names ${keptHidden.length > 1 ? 'groups' : 'a group'} ` +
          'that path-scope hides at the strength this run gets, and `autoApproveTools` restores no ' +
          `identifier of ${keptHidden.length > 1 ? 'them' : 'it'}`,
      );
    }
    const hasGroupProblem = detail.unenforceable.length > 0 || detail.unknownGroups.length > 0;
    let tail = 'Nothing was dispatched.';
    if (hasGroupProblem) {
      tail +=
        ' Tool gating is fail-closed — no other requested group was applied on its own, because ' +
        'running with a hole in the policy is worse than not running. Call `probeToolGating()` ' +
        'before dispatch to check enforceability, drop the unenforceable group, or pick an adapter ' +
        'that supports it.';
    }
    if (detail.subagentsExclusive !== undefined) {
      tail += ` ${SUBAGENTS_EXCLUSIVE_REMEDY[detail.subagentsExclusive]}`;
    }
    for (const { group, restorableWith } of keptHidden) {
      tail +=
        restorableWith.length > 0
          ? ` For \`${group}\`: leave it out of \`keepToolGroups\`, or restore the identifiers you want ` +
            `through \`autoApproveTools\` (one of ${restorableWith.map((t) => `\`${t}\``).join(', ')} ` +
            'suffices; a restored identifier is callable with a reach the path-scope does not bound, and ' +
            'the rest of the group stays hidden).'
          : ` For \`${group}\`: leave it out of \`keepToolGroups\` — this adapter cannot restore a hidden ` +
            'identifier through `autoApproveTools`, so dropping the group is the only way out.';
    }
    super(
      `${adapter} adapter refused the run before dispatch: it ${parts.join(' and ')}. ${tail}`,
      adapter,
    );
    this.name = 'AdapterToolPolicyError';
    this.unenforceable = detail.unenforceable;
    this.unknownGroups = detail.unknownGroups;
    this.enforceable = detail.enforceable;
    if (detail.subagentsExclusive !== undefined) this.subagentsExclusive = detail.subagentsExclusive;
  }

  override toJSON(): Record<string, unknown> {
    return {
      ...super.toJSON(),
      unenforceable: this.unenforceable,
      unknownGroups: this.unknownGroups,
      enforceable: this.enforceable,
      ...(this.subagentsExclusive !== undefined ? { subagentsExclusive: this.subagentsExclusive } : {}),
    };
  }
}

// --- Contract Testing ---

export interface ContractAssertion {
  name: string;
  passed: boolean;
  message?: string;
}

export interface ContractResult {
  scenario: string;
  passed: boolean;
  events: UnifiedEvent[];
  assertions: ContractAssertion[];
}
