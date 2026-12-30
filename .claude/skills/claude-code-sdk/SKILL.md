---
name: claude-code-sdk
description: >-
  Use when editing src/adapters/claude-code.ts or
  src/testing/e2e/claude-code.e2e.test.ts, bumping
  @anthropic-ai/claude-agent-sdk in package.json, debugging missing/unexpected
  events from the Claude Code adapter (thinking, subagents, AskUserQuestion, MCP
  elicitation, resume), or extending UnifiedEvent and needing to know what
  claude-code can emit natively. Covers Opus 4.7 ADAPTIVE_THINKING_ONLY,
  claude_* architectureConfig keys, dual-channel user input, and preset system
  prompts.
---

<!-- anchor: 5i6ubzxc -->
# claude-code adapter — `@anthropic-ai/claude-agent-sdk`

This is the **reference adapter** — closest to the UnifiedEvent semantics, because the unified layer was originally designed around Claude Code's event model. Use it as the baseline when extending `src/types.ts` or sanity-checking other adapters.

<!-- anchor: mw4jf15k -->
## Official documentation & sources

- **Overview**: https://docs.claude.com/en/docs/claude-code/sdk
- **TypeScript SDK reference**: https://docs.claude.com/en/docs/claude-code/sdk/sdk-typescript
- **Repo (TypeScript SDK)**: https://github.com/anthropics/claude-agent-sdk-typescript
- **npm**: https://www.npmjs.com/package/@anthropic-ai/claude-agent-sdk
- **MCP docs (server setup, elicitation)**: https://docs.claude.com/en/docs/claude-code/mcp
- **Anthropic Messages API reference** (for thinking/effort parameters): https://docs.claude.com/en/api/messages

<!-- anchor: 0vsr6pry -->
## Pinned version & TODO

- **Dev**: `^0.3.358` (`package.json`; resolved 0.3.358, bundled CLI 2.1.358 — bumped from `^0.3.280` in 0.21.1, unchanged in 0.22.0)
- **Peer**: `>=0.3.0 <0.4.0`
- **TODO / things to watch**:
  - New thinking modes (beyond ADAPTIVE_THINKING_ONLY). Keep `src/models.ts:ADAPTIVE_THINKING_ONLY` in sync when Anthropic ships a new adaptive-only model. **Claude Fable 5 (`claude-fable-5`) added 2026-06-09**, **Claude Opus 5 (`claude-opus-5`, 1M context) added 2026-07-28** and **Claude Fable 5.1 (`claude-fable-5-1`, 1M context) added 2026-09-07** — all adaptive-only, in the set. Watch for `claude-mythos-5` (restricted-access Mythos tier; no public model ID published yet — add the alias once Anthropic documents one).
  - Elicitation API stability — `options.onElicitation` is still relatively new; watch for signature changes.
  - `AskUserQuestion` plumbing — if the SDK adds a first-class ask-user tool type (or stops tying the tool's availability to `--permission-prompt-tool`), reduce our enabler/bridge split (see "User input — enabler vs bridge" below).
  - Preset expansion — currently only `'claude_code'`. If more presets ship, `claude_usePreset` should accept them.
  - Per-MCP-tool filtering at the options level — currently needs a `PreToolUse` hook matcher (see "Permission model"). If a first-class allow/deny list for MCP tool names lands in `Options`, revisit the `planMode` mapping and consider exposing `params.planModeAllowedTools`.

<!-- anchor: da7anbcx -->
## Native API surface

- **Entry**: `query({ prompt, options })` returns an async iterable of `SDKMessage` objects. `prompt` is `string | AsyncIterable<SDKUserMessage>` — passing an async iterable enables **streaming-input mode** (the adapter uses this for mid-turn `pushMessage()`; see the streaming-input section below). The returned `Query` also exposes `streamInput()` / `interrupt()` / `setModel()` etc., but the adapter drives input purely via the iterable channel and does not call those control methods.
- **Options** (key fields used by the adapter):
  - `model` — full model ID (resolved via `resolveModel`)
  - `systemPrompt: string | { type: 'preset'; preset: string }`
  - `maxTurns`, `permissionMode` (`'default' | 'plan' | ...`), `cwd`
  - `thinking: { type: 'enabled' | 'adaptive'; budget_tokens? }`
  - `effort: 'low' | 'medium' | 'high'`
  - `mcpServers` — `McpStdioServerConfig | McpSSEServerConfig | McpHttpServerConfig | McpSdkServerConfig`
  - `canUseTool(toolName, input) => Promise<...>` — permission-prompt callback. The adapter installs it **only when `onUserInput` is wired**, as the `AskUserQuestion` **catalog enabler** (supplying it makes the SDK spawn the CLI with `--permission-prompt-tool stdio`) plus a fail-closed safeguard. It is **not** the `AskUserQuestion` bridge — that lives in the unconditional `PreToolUse` hook
  - `onElicitation(request) => Promise<...>` — MCP server elicitation side-channel
  - `resume: sessionId` — native session resumption
  - `env` — pass-through env vars for the spawned process

- **Message types** (`SDKMessage`):
  - `stream_event` — sub-events `text_delta`, `thinking_delta`, etc.
  - `assistant`, `user` — complete messages
  - `system` — with `subtype`: `init`, `task_started`, `task_progress`, `task_notification`, `status` (`status: 'compacting'`, `compact_result`, `compact_error`), `compact_boundary`
  - `tool_use_summary` — accumulated tool-use summary
  - `result` — final with usage, session id

<!-- anchor: zmlptiyv -->
## Event mapping table

| Native (SDK) | UnifiedEvent | Notes |
|---|---|---|
| `stream_event` → `text_delta` | `text_delta` | 1:1, `isSubagent` from context; `subagentTaskId` resolved via `parent_tool_use_id → task_id` map |
| `stream_event` → `thinking_delta` | `thinking` | incremental, `replace` omitted/false; `subagentTaskId` resolved same way as `text_delta` |
| `assistant` | `assistant_message` | full `NormalizedMessage`, content blocks mapped |
| `user` (tool_result inside) | `assistant_message` (role user) + `tool_result` per block | each `tool_result` block's `is_error` is passed through to both `ContentBlock.toolResult.isError` and `UnifiedEvent.tool_result.isError` |
| `system` subtype=`task_started` | `subagent_started` | `taskId` from event, `toolUseId` from the spawning call. A repeat for a known `task_id` is a `SendMessage` re-entry → `resumed: true`, `toolUseId` = the SendMessage call (deltas keep the original `parent_tool_use_id`). `task_type: 'in_process_teammate'` → nothing emitted |
| `system` subtype=`task_progress` | `subagent_progress` | |
| `system` subtype=`task_notification` | `subagent_completed` | status mapped onto the unified vocabulary |
| `system` subtype=`status`, status=`compacting` | `compact_started` | first frame of a compaction only; repeats while it is open (the engine re-sends about every 30 s) yield nothing. Optional — consumers must accept a `compact` without it |
| `system` subtype=`compact_boundary` | `compact { trigger, preTokens, postTokens?, durationMs?, summary? }` | `trigger` from `compact_metadata` (`/compact` is always `manual`); one per compaction, a turn may carry several |
| `system` subtype=`status`, compact_result=`failed` | `compact_failed { error? }` | `error` from `compact_error`; before the turn's `result`, at most one per failed compaction, never an `error` event. The primary failure source |
| `system` subtype=`status` (other) | — | |
| hook `PostCompact` | — | preferred source of `compact.summary` (analysis block and summary markers stripped). Registered additively next to `Stop` and the `PreToolUse` gates; `PreCompact` is **not** registered (`trigger` comes from the boundary frame) |
| `user` with `isSynthetic: true` | — | skipped: fallback source of `summary` (engine preamble/footer removed; string after a manual compaction, array of text blocks after an auto one); never in `rawMessages` |
| `user` with `isReplay: true` | — | skipped (replay of a local command's output); never in `rawMessages` |
| `system` subtype=`init` mid-run | — | no second `adapter_ready`, no change to reported state (a compaction keeps the session id) |
| `result` with `local_command: 'compact'` | `result { localCommand: 'compact' }` | all-zero `usage`, `contextSize` 0 (not a reading). Preceded by a fallback `compact_failed` only when the turn carried neither a `compact_boundary` nor a `status` frame with `compact_result: 'failed'` |
| `tool_use_summary` | `tool_use` + synthetic `tool_result` | accumulated; `isSubagent` flagged |
| `PreToolUse` hook on `AskUserQuestion` (only with `onUserInput` wired) | `user_input_request` (source=`'model-tool'`) | the hook's bridge predicate calls `onUserInput` and returns a deny whose `permissionDecisionReason` carries the answer / decline / cancel; the matching `tool_result` carries **no** `isError` |
| `options.onElicitation(req)` | `user_input_request` (source=`'mcp-elicitation'`) | MCP side-channel |
| `tool_use { toolName: 'TodoWrite' }` inside assistant | `todo_list_updated` (source=`'model-tool'`) + `ContentBlock.todoList` | **replaces** both `tool_use` event and `ContentBlock.toolUse` in rawMessages. The matching `tool_result` is also suppressed — its `{ oldTodos, newTodos }` payload is redundant. `result.todoListSnapshot` carries the last seen items. See `src/adapters/claude-code.ts:todoItemsFromTodoWriteInput` for the mapping (id is synthesized from array index). |
| `result` | `result` | includes `sessionId` for resume, `todoListSnapshot` when TodoWrite was used. `usage` = SDK per-turn sum (billing); `contextSize` = the **last main-session call**'s prompt plus final output (calls with `parent_tool_use_id == null`, merged by the `stream_event` `message_start` that opens them, keyed by `message.id`): input side from that call's `assistant` frame + `output_tokens` of its last `message_delta`; never the usage sum. `undefined` (no reading) — not `0` — when that call lacks its `message_delta` or `assistant` frame, or when the turn has no main-session call after its last compaction (changed in 0.22.0; the type is `contextSize?: number`). In streaming-input mode **multiple** `result` events are emitted — one per delivered turn |
| `pushMessage(text)` (adapter API) | `user_message { text, timestamp }` | streaming-input only; emitted when a push is accepted onto the input channel, before the model responds |

<!-- anchor: pqk13bxx -->
## Streaming-input mode (mid-turn `pushMessage`)

Opt-in via `RuntimeExecuteParams.streamingInput: true`. claude-code is the only adapter with `architectureCapabilities().midTurnPush === true` because its SDK accepts `prompt: AsyncIterable<SDKUserMessage>`.

How the adapter wires it (`src/adapters/claude-code.ts`):

- `createInputChannel(seed)` builds a manually-driven `AsyncIterable<SDKUserMessage>` (queue + pending-resolver + `closed` flag), seeded with the prompt. It's passed as `query({ prompt: channel })` instead of the string prompt.
- `pushMessage(text)` enqueues an `SDKUserMessage` onto the channel, records a `user_message` to emit, and wakes the main loop (reuses the existing `userInputWaker`). Returns `false` if the channel is closed (turn ended) or not in streaming mode.
- The main loop drains pending `user_message` emits next to the `pendingUserInputs` drain, so a push surfaces promptly even mid-turn.
- **End-of-turn policy**: right after yielding a turn's `result` (no `await` in between, so it's atomic w.r.t. consumer pushes), the adapter checks `channel.hasPending()`. Non-empty → keep the channel open; the SDK consumes the next queued message as a new turn → another `result`. Empty → `channel.close()` synchronously; the SDK's next pull resolves `done` and `execute()` ends (one-shot behavior). This pins the race window shut — a push landing after close gets `false`, and the consumer re-dispatches after-turn. No lost-message window.
- `abort()` closes the channel too; the `finally` nulls `pushHandler`/`closeInputChannel` and closes the channel.

> **R1 (resolved in e2e):** the SDK delivers a pushed message **mid-turn, between tool calls**, within the *same* turn — not deferred to a turn boundary. Observed post-push sequence (sonnet-4.6): `assistant_message → user_message → tool_result → tool_use → … → result`, with a **single** `result` — i.e. the model issued a follow-up tool call for the pushed instruction before the turn's one result. The keep-channel-open / multiple-`result` path only triggers when a push lands exactly at the turn boundary. See the streaming-input e2e in `src/testing/e2e/claude-code.e2e.test.ts` (it logs the post-push event sequence). Contract wording stays "delivered as early as the runtime allows."

<!-- anchor: pqk13bxx2 -->
## Quirks & gotchas

1. **Opus 4.6+, Sonnet 5 and Fable 5 require adaptive thinking.** `src/models.ts:ADAPTIVE_THINKING_ONLY` lists model IDs that reject fixed-budget thinking (`claude-fable-5`, `claude-sonnet-5`, `claude-opus-4-6`, `claude-opus-4-7`, `claude-opus-4-8`, `claude-opus-5`). The adapter auto-converts `{ type: 'enabled', budget_tokens: N }` into `{ type: 'adaptive' }` for those models. The rule is documented in `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts` (L1176-1177: `'adaptive'` is for "Opus 4.6+" and is the default for models that support it). When a new Opus/Fable/Sonnet ships, add it to the set — and to the `claude_thinking.modelOverrides` view in `src/options.ts`, which `src/models.test.ts` pins against the set so the two cannot drift.
   - **Fable 5 extra constraint (informational):** Fable 5 additionally rejects an *explicit* `thinking: { type: 'disabled' }` with a 400 (it is accepted on Opus 4.7/4.8) — the param must simply be omitted. This adapter never emits `'disabled'` (the `claude_thinking` branch only produces `'adaptive'`/`'enabled'`, and omits `thinking` entirely when unset), so the constraint is unreachable here. No adapter code is needed unless a future change starts emitting `'disabled'`.
   - **Opus 5 effort ladder (not exposed yet):** `claude-opus-5` accepts `low|medium|high|xhigh|max` (default `high`), wider than the `claude_effort` knob's `low|medium|high`. Widening it is a deliberate open question in the spec (`spec/index.md`, open question #8), not an oversight — do not add `'xhigh'`/`'max'` to `src/options.ts` without a brief. Related watch item: on Opus 5, `thinking: { type: 'disabled' }` at effort `xhigh`/`max` is a 400. Unreachable today (the adapter never emits `'disabled'`), but it constrains any future disabled-thinking path.
2. **Dual-channel user input**:
   - **Model-tool channel**: the model calls `AskUserQuestion` — it is asking the user directly. Adapter builds `UserInputRequest` from the tool input. See "User input — enabler vs bridge" below: the bridge is the `PreToolUse` hook, `canUseTool` only makes the tool exist.
   - **MCP channel**: `options.onElicitation` — an MCP server sent `elicitation/request`. Adapter builds `UserInputRequest` with `source: 'mcp-elicitation'`.
   - Both converge on the single `onUserInput` handler from `RuntimeExecuteParams`.
3. **`architectureConfig` keys** (the `architectureConfig` read in `runSession`, `src/adapters/claude-code.ts`):
   - `claude_thinking: 'adaptive' | 'enabled'` — thinking mode (auto-converted to `'adaptive'` for Opus 4.6+)
   - `claude_thinking_budget: number` — budget tokens for `'enabled'` mode; ignored for adaptive
   - `claude_thinking_display: 'summarized' | 'omitted'` — controls whether thinking text is returned. Adapter defaults to `'summarized'` for models in `ADAPTIVE_THINKING_ONLY` to undo Opus 4.7's silent `'omitted'` default. (Currently a no-op on Opus 4.7 via SDK 0.2.109 — see troubleshooting recipe.)
   - `claude_effort: 'low' | 'medium' | 'high'`
   - `claude_usePreset: true | 'claude_code' | <string>` — use a system prompt preset; when truthy, replaces/prepends `systemPrompt`
   - `custom_env: Record<string, string>` — env passthrough
   - `ollama_baseUrl: string` — legacy shortcut, sets `ANTHROPIC_BASE_URL` (used by `claude-code-ollama` architecture)
4. **Session resumption is native.** Pass `resumeSessionId` → adapter sets `options.resume`. No file-munging. **Gotcha — thinking config is immutable on resume.** The SDK replays the stored transcript, including the prior assistant turn's `thinking`/`redacted_thinking` blocks; Anthropic requires those to come back byte-identical. So resuming with a *different* `model` or `claude_thinking`/`claude_thinking_budget`/`claude_effort`/`claude_thinking_display` than the session was created with fails with `400 ... thinking blocks ... cannot be modified` (the adapter never rebuilds messages, so this is API-side, not a serialization bug). The adapter is stateless and cannot detect it; the unified layer declares the immutable set via `src/session-resume.ts` (`getSessionResumeConstraints` / `findResumeViolations`) and the `resumeImmutable` flag in `src/options.ts` so consumers lock those controls or start a new session. To change model/thinking mid-conversation, start a NEW session.
5. **MCP server types supported**: stdio, SSE, HTTP, in-process SDK (via `@modelcontextprotocol/sdk`'s `McpServer`). The widest coverage of all four adapters.
6. **Subagent events are first-class.** Unlike other adapters, we don't synthesize — we map. `task_started/progress/notification` carry `taskId` directly.
7. **Compaction maps to the compaction events, not to a boundary hint.** The **first** `status: 'compacting'` of a compaction → `compact_started` (optional; the engine repeats `compacting` about every 30 s and repeats within an open compaction are ignored — a compaction is open until its `compact`, its `compact_failed`, the turn's `result`, a terminal `error` or the end of the stream; a later compaction, also in the continuation turn after a held `result`, gets its own `compact_started`; a `status: null` frame closes nothing by itself); `compact_boundary` → `compact` (`trigger`, `preTokens`, plus `postTokens` / `durationMs` / `summary` when known — `summary` never contains a local transcript path); `status` frame with `compact_result: 'failed'` → `compact_failed` (before the `result`, never an `error`). The `result` of a `/compact` turn carries `localCommand: 'compact'` (zero usage, `contextSize` 0 — not a window reading). These events are not a capability and cover the main session only. Added in 0.22.0, together with the removal of the old `flush` event / `onFlush` observer method. Do not confuse them with the internal `flushOpenSubagent(s)` generators, which close open subagents (M06).
8. **`subagentTaskId` on deltas requires a local lookup.** The SDK puts `parent_tool_use_id` on every `stream_event`, but the true subagent `taskId` only appears on the `task_started` system event. Adapter keeps a `Map<parent_tool_use_id, task_id>` per `execute()` call, populated on `task_started` and read on every delta / tool event. If a delta arrives before `task_started` (race), `isSubagent: true` is emitted with `subagentTaskId: undefined` — acceptable graceful degradation.
9. **`result.usage` on resume is per-call, not session-wide.** When `options.resume` is set, the SDK's `result.usage` reports only the tokens consumed by the new `query()` call — not the original session + resumed call combined. Confirmed in [Anthropic cost-tracking docs](https://code.claude.com/docs/en/agent-sdk/cost-tracking): *"each result only reflects the cost of that individual call"*. Consumers that aggregate across multiple `execute()` calls (one logical resumed session) must sum externally — use `sumUsage` / `addUsage` from `src/usage.ts`. The library-wide unified `result.usage` semantic is per-call delta; documented on `UnifiedEvent` in `src/types.ts`.

10. **Anthropic's three input buckets are rolled into a single `inputTokens`.** The Anthropic API exposes `input_tokens`, `cache_read_input_tokens`, and `cache_creation_input_tokens` as three **additive** counts. The library-wide `UsageStats` contract follows the OpenAI convention instead: `inputTokens` = TOTAL input posted to the LLM on this turn, with `cacheReadInputTokens` and `cacheCreationInputTokens` as **subsets** (overlap, not separate). `normalizeClaudeUsage` (`src/adapters/claude-code.ts`) sums all three Anthropic buckets into `inputTokens` and preserves the cache fields as informational subsets. This makes the `contextSize` formula (`inputTokens + outputTokens` of one call), the documented "fresh" formula (`inputTokens − cacheRead − cacheWrite`), and cross-adapter aggregation via `addUsage` / `sumUsage` work uniformly across codex, claude-code, gemini, and opencode. See the `UsageStats` JSDoc in `src/types.ts` for the canonical contract.

    **`contextSize` rule (changed in 0.22.0, M08).** `result.usage` is the sum over the turn's model calls (billing, subagent calls excluded), so `result.contextSize` is **not** `usage.inputTokens + usage.outputTokens` of the result: it is the prompt plus the final output of the turn's **last main-session model call** (`parent_tool_use_id == null`) — after a mid-turn auto-compaction, a call made after it. The adapter merges a call's frames by the `stream_event` `message_start` that opens it (`message.id`): `inputTokens` (cache included) from the call's `assistant` frame, `outputTokens` = `output_tokens` of the call's **last** `message_delta`. The `assistant` frame's own `output_tokens` is the start-of-response count and is never used, not even as a fallback. Never a sum over calls. `contextSize` is `undefined` when that call has no `message_delta` or no `assistant` frame, and when the turn has no main-session call after its last compaction — never `0` for a model turn. `0` appears only on a `localCommand` result, where it is not a reading (a model call always has a non-empty prompt); the run's value is that of the last `result` without `localCommand`. The `contextSize(usage)` helper stays a plain sum over the usage it is given.

    Practical consequence: if you compare `result.usage.inputTokens` from this adapter against a value you scraped from the raw Anthropic API or from `claude` CLI output, they will differ — the unified value is bigger because it includes cache reads/writes. To recover Anthropic's raw `input_tokens` (fresh-only): `usage.inputTokens − (usage.cacheReadInputTokens ?? 0) − (usage.cacheCreationInputTokens ?? 0)`.

11. **`maxTurns` is cumulative across resumed sessions, not per-`query()`.** SDK `Options.maxTurns` counts every turn that has happened in the loaded session, then continues counting new ones. So `query({ resume: sessionId, maxTurns: 1 })` typically errors with `Reached maximum number of turns (1)` before the model can answer — the prior turn from the original session is already at the cap. Two failure modes seen in practice:
    - **Reliable**: when the resumed session's turn history has been persisted to disk and the SDK loads it before the new query runs (the common case after the script that created the session has exited cleanly).
    - **Race-conditioned**: when the resume happens quickly after the original session's `result`, the on-disk session file may not yet reflect the prior turn — the cap looks fresh and the new query succeeds. Don't rely on this; treat it as a flake.

    Recommendation: for resumed calls, omit `maxTurns` or set it generously above the prior turn count. The unified `RuntimeExecuteParams.maxTurns` JSDoc spells out the per-adapter semantics. The adapter passes `params.maxTurns` straight through to `Options.maxTurns` (`src/adapters/claude-code.ts`, grep `maxTurns: params.maxTurns`); we deliberately do NOT translate it (e.g. by computing `maxTurns = sdkPriorTurnCount + paramsMaxTurns`) because there is no SDK API to read the loaded session's turn count, and best-effort guessing would silently break consumers who actually want a session-cumulative cap.

## User input — enabler vs bridge

With `onUserInput` wired, the model's `AskUserQuestion` reaches the consumer as `user_input_request` and the answer reaches the model — under `bypassPermissions` **and** under soft path-scope (`dontAsk`). Two mechanisms share the job; neither does the other's:

- **`canUseTool` is the catalog enabler**, installed iff `onUserInput` is wired. Supplying it is what makes the SDK pass `--permission-prompt-tool stdio`; without that flag the CLI disables `AskUserQuestion` in non-interactive mode and the tool never enters the catalog. It is not the bridge: under `dontAsk` the mode refuses `AskUserQuestion` before the callback is consulted.
- **The bridge is a predicate in the unconditional `PreToolUse` hook** (the same hook that gates outbound `SendMessage` and carries `subagentsExclusive`), active only with `onUserInput` wired. On `AskUserQuestion` it emits `user_input_request`, awaits the handler (raced with the abort signal), and returns a **deny** whose `permissionDecisionReason` carries the answer, the decline or the cancel. The hook precedes the permission stage, so it answers under `dontAsk` and `bypassPermissions` alike. The model gets the answer as the deny reason; the unified `tool_result` for an answered or declined question carries no `isError`.
- **What `canUseTool` answers is a fail-closed safeguard, not a path.** Any tool other than `AskUserQuestion`: **deny** under path-scope (a call reaching it was not pre-approved by the default-deny allow set — allowing it would re-widen the M15 ceiling), **allow** outside it. `AskUserQuestion` reaching the callback means the hook did not answer: **deny** with a message — never a second bridge.
- **Without `onUserInput`** neither the callback nor the predicate is installed and `AskUserQuestion` is absent from the catalog. Expected: there is no one to ask.

<!-- anchor: pm3x9k7q -->
## Permission model & read-only agents

Critical mental model for anyone wiring restrictions around `planMode` or MCP tools. The SDK evaluates every tool call in this order, short-circuiting on the first decision:

1. **Hooks** (`PreToolUse`) — can `allow` / `deny` / pass through
2. **Deny rules** — entries in `disallowedTools`
3. **Permission mode** — `permissionMode`
4. **Allow rules** — entries in `allowedTools` (auto-approve)
5. **`canUseTool`** callback — last-resort runtime gate (in this adapter: the `AskUserQuestion` catalog enabler + fail-closed safeguard, never a bridge — see "User input — enabler vs bridge")

This order is a mental model, not a measured single chain: under `dontAsk` (soft path-scope) the mode refuses `AskUserQuestion` before `canUseTool`, while a `PreToolUse` hook precedes that refusal — observed on the pinned binary, not stated by the types.

Implications:

- `permissionMode: 'plan'` blocks at step 3. `allowedTools` (step 4) and `canUseTool` (step 5) run **after** and cannot override it. Only a `PreToolUse` hook (step 1) can.
- `allowedTools` never controls which tools Claude *sees* — only whether they auto-approve. JSDoc on `Options.allowedTools` in `sdk.d.ts`: *"To restrict which tools are available, use the `tools` option instead."*
- MCP servers listed in `mcpServers` are **spawned and listed to the model even in `permissionMode: 'plan'`**. Plan mode only gates execution, not discovery.

<!-- anchor: 8vb4lq6e -->
### Options that actually shape Claude's tool catalog

Verified against `node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`:

- **`tools: string[] | { type: 'preset'; preset: 'claude_code' }`** — *"Specify the base set of available built-in tools. `[]` disables all built-in tools"*. Filters **built-ins only**; MCP tools are unaffected.
- **`disallowedTools: string[]`** — *"These tools will be removed from the model's context and cannot be used, even if they would otherwise be allowed."* Hides from the catalog, not just gates execution. Works for built-in names. Filtering MCP tool names (`mcp__server__tool`) via this list is not documented and should not be relied on.
- **`allowedTools: string[]`** — auto-approve list only. Does not hide anything.
- **`permissionMode`** values (`'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'dontAsk' | 'auto'`):
  - `'plan'` — blocks all tool execution; model can still see everything.
  - `'bypassPermissions'` — approves everything visible (requires `allowDangerouslySkipPermissions: true`). Our default for non-plan runs.
  - `'dontAsk'` — deny if not pre-approved (i.e. only `allowedTools` entries pass). Headless-safe alternative to `bypassPermissions` when you want a hard allow-list.

<!-- anchor: j7sdrh24 -->
### What the SDK can NOT do at the options level

- Filter `Bash` subcommands (`Bash(rm:*)` syntax belongs to Claude Code's hooks system, not the SDK's options).
- Whitelist individual MCP tools within a connected server. Per-tool MCP filtering requires a `PreToolUse` hook with a matcher, or server-side curation (pick which tools the MCP server exposes).

<!-- anchor: k9p2cxzl -->
### Read-only agent: two implementation options

**Option A — plan mode + `PreToolUse` hook to unblock selected tools**

```ts
options.permissionMode = 'plan';
options.hooks = {
  PreToolUse: [{
    matcher: 'mcp__readonly_server__.*',
    hooks: [async () => ({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow' },
    })],
  }],
};
```

- **When it fits**: a single MCP server exposes mixed read/write tools and you need to pick individual ones by name (e.g. allow `search_docs`, deny `delete_document` within the same server).
- **Cost**: the model sees the full catalog (all built-ins, all MCP tools) and may still attempt `Edit` / `Write` / blocked MCP tools — they fail at the gate and emit a `blocked`-style `tool_result`. Wasted turns, noisier event stream.

**Option B — restrict visibility: `tools` + `disallowedTools`** (the adapter does Option B through M18 tool groups — a residual allow-list of everything not denied — not through a fixed read-only tool list; see "Current adapter choice")

The block below illustrates the SDK mechanism; it is not the adapter's literal config.

```ts
options.permissionMode = 'bypassPermissions';
options.allowDangerouslySkipPermissions = true;
options.tools = ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'TodoWrite', 'AskUserQuestion'];
options.disallowedTools = ['Bash', 'Edit', 'Write', 'NotebookEdit', 'Task'];
// Consumer is responsible for passing only read-only MCP servers in params.mcpServers.
```

- **When it fits**: general "read-only agent" semantics. Read/write split is done per-MCP-server rather than per-MCP-tool — the consumer curates `params.mcpServers` to only include read-only servers.
- **Cost**: built-ins are binary (no `Bash` means no `git log`, since the SDK can't filter sub-commands). MCP filtering happens at the server boundary.

<!-- anchor: z6fr2p5x -->
### Current adapter choice

`src/adapters/claude-code.ts` maps `params.planMode: true` to **Option B**. `permissionMode: 'plan'` is intentionally **not** used — its "block everything" semantics contradict the `RuntimeExecuteParams.planMode` contract documented in `src/types.ts` (*"read-only tools allowed, writes/edits/shell-mutations blocked"*), which must leave consumer-curated MCP tools executable.

Where it lives:
- `PLAN_MODE_DENY_GROUPS` (`src/tool-groups.ts`) — the tool groups `planMode` denies; `resolveDeniedGroups` expands `planMode: true` into them, together with any consumer-denied groups.
- `buildClaudeCodeToolPolicy` (`src/adapters/claude-code.ts`) — turns the effective denied groups into the `options.tools` allow-list and the `options.disallowedTools` backstop.

The allow-list is residual: the core tools plus every built-in of each group that is not denied; the built-ins of the denied groups go to `disallowedTools` as belt-and-suspenders.

**If a future requirement needs individual MCP tool filtering** (one server exposing both read and write tools, and only the read ones should execute), switch to **Option A** or introduce a separate param (e.g. `planModeAllowedTools: string[]`) that the adapter turns into a synthesized `PreToolUse` hook. Don't reach for `canUseTool` — it runs after plan mode and cannot override it.

<!-- anchor: b46yqjzy -->
## Skills support

**Native support: first-class, fully dynamic.** Skills are a built-in Claude Code concept with the widest SDK surface of any adapter we wrap.

<!-- anchor: vr2bteuk -->
### SDK surface (`node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts`)

- `AgentInput.skills?: string[]` (line 67) — preload specific skill names into the agent's context at session start
- `SettingsSource` union includes `'skills'` (line 192) — settings can originate from a skills scope
- `SettingsBase.skillOverrides: Record<string, 'on' | 'name-only' | 'user-invocable-only' | 'off'>` (line 3198) — per-skill visibility control
- `skillListingMaxDescChars` (line 3107, default `1536`) and `skillListingBudgetFraction` (line 3111, default `0.01`) — cap how many tokens the skill listing may consume per turn
- `disableSkillShellExecution` (line 3406) — security switch that replaces inline shell in skills/slash commands with a placeholder
- `strictPluginOnlyCustomization: boolean | ('skills' | ...)[]` (line 3434) — restrict skills to plugin-scoped only
- `Query.supportedCommands(): Promise<SlashCommand[]>` (line 1765) — runtime skill/command discovery
- `SlashCommand { name, description, argumentHint }` (lines 4369-4381) — skill descriptor shape
- `ConfigChange` hook with `source: 'skills'` (line 192) — fires when skill files change on disk

<!-- anchor: rvzindrz -->
### Dynamic loading

**Progressive disclosure**: at init, the SDK ships only `{ name, description }` per skill into the model context (budgeted by `skillListingBudgetFraction`). The body of `SKILL.md` is loaded into context only when the model invokes the skill. No restart required — file changes trigger a `ConfigChange` hook.

<!-- anchor: cmgr1my5 -->
### Filesystem discovery

`.claude/skills/<name>/SKILL.md` (project), `~/.claude/skills/<name>/SKILL.md` (user), plus plugin-bundled skills via `options.plugins`.

<!-- anchor: w8l32dhd -->
### Our adapter status

`src/adapters/claude-code.ts` passes **none** of these fields today. A `grep -ri "skill" src/` returns zero matches. Gap to close when adding skills support:

- Surface `claude_skills: string[]`, `claude_skillOverrides: Record<string, ...>`, `claude_skillListingBudgetFraction: number`, `claude_disableSkillShellExecution: boolean` via `architectureConfig`
- Optionally expose `supportedCommands()` output as a pre-execute hook so consumers can pick skills programmatically
- Consider emitting a synthetic `skill_invoked` unified event when a skill is opened (today the invocation is not distinguishable from a regular text turn)

<!-- anchor: tzqm6r7w -->
## Troubleshooting recipes

- **"Thinking events aren't showing for Opus 4.6 / 4.7"**
  → Opus 4.6+ only accept `type: 'adaptive'`. If you passed `{ type: 'enabled', budget_tokens: X }`, the adapter converts it; but if you bypass `architectureConfig` and set `thinking` elsewhere, the SDK will silently disable thinking. Check `src/adapters/claude-code.ts` thinking branch.
  → **Opus 4.7 silently changed `thinking.display` default to `'omitted'`** ([Anthropic docs](https://platform.claude.com/docs/en/build-with-claude/adaptive-thinking#controlling-thinking-display)). The adapter now passes `display: 'summarized'` automatically for any model in `ADAPTIVE_THINKING_ONLY`. Override per-call via `architectureConfig.claude_thinking_display: 'summarized' | 'omitted'`. **Fable 5 (`claude-fable-5`) and Fable 5.1 (`claude-fable-5-1`) share this `'omitted'` default** and are members of `ADAPTIVE_THINKING_ONLY`, so they get the `'summarized'` restoration automatically — no Fable-specific handling required.
  → **Known SDK gap (observed against `@anthropic-ai/claude-agent-sdk@0.2.109`)**: even with `display: 'summarized'` explicitly set, Opus 4.7 emits zero `thinking` content blocks via this SDK — not even an empty placeholder, contrary to the Anthropic documentation. The same call against Opus 4.6 emits 10+ thinking blocks. Verified with `examples/claude-code/thinking.ts` (defaults to Opus 4.7 + the bear puzzle). Adapter-side fix is correct per docs; restoration likely needs an SDK bump or upstream issue. Use `MODEL=opus-4.6 npx tsx examples/claude-code/thinking.ts` to confirm thinking does work end-to-end through the adapter.

- **"`AskUserQuestion` invocations don't fire `onUserInput`"**
  → Confirm `onUserInput` (or deprecated `onElicitation`) is set on `RuntimeExecuteParams`. Without it the adapter installs neither `canUseTool` (so the CLI drops `AskUserQuestion` from the catalog — check `system:init` tools) nor the bridge predicate in the `PreToolUse` hook. Also: if the model calls a *different* ask-user tool, it won't bridge — name must be exactly `AskUserQuestion`. If the tool is in the catalog but the `tool_result` carries a `dontAsk` refusal, the hook bridge did not answer — the mode refused before `canUseTool` could (binary fact 2 below).

- **"MCP elicitation request arrives but no `user_input_request` event"**
  → `options.onElicitation` is only wired when the consumer provides `onUserInput`. Re-check the handler is present and that the MCP server actually emits `elicitation/request` (test with MCP inspector).

- **"Session doesn't resume"**
  → Ensure `resumeSessionId` is the `sessionId` from a previous `result` event, not from an external store. The SDK validates the ID exists on disk (`~/.claude/projects/*/`).

- **"System prompt preset doesn't apply"**
  → `claude_usePreset: true` resolves to `'claude_code'`. For another preset pass the name as a string. The adapter overrides `systemPrompt` when a preset is present.

- **"Adapter hangs on abort()"**
  → `abort()` must propagate to the SDK's internal signal. If you see a hang, verify the adapter's `AbortController.signal` is wired into `query({ options: { abortController } })`.

<!-- anchor: dywisvaa -->
## Key files

- `src/adapters/claude-code.ts` — implementation
- `src/testing/e2e/claude-code.e2e.test.ts` — expected event shape per scenario
- `src/models.ts:ADAPTIVE_THINKING_ONLY` — thinking-mode gate
- `package.json` — pinned `@anthropic-ai/claude-agent-sdk` version

## Delegation, re-entry and cross-session posture (0.9.12)

- `SendMessage` / `ListAgents` (alias `ListPeers`) are **deferred** built-ins — reachable only via `ToolSearch` (`select:SendMessage`), listed in no published SDK catalog. They sit in the `delegation` tool group with `Agent`/`Task`, so any *other* deny-group keeps them in `options.tools`.
- The built-in inventory — three lists in `src/adapters/claude-code.ts`: `CLAUDE_CODE_TOOL_GROUPS`, `CLAUDE_CODE_CORE_TOOLS` and `CLAUDE_CODE_SUPPRESSED_HARNESS_TOOLS`; `claudeCodeKnownBuiltins()` returns their union — is hand-kept. On every pin bump, run the unit drift guard (parses `sdk-tools.d.ts`) **and** the live `sdk-surface-probe` e2e leg 1 (`system:init` tools) — the latter found `DesignSync`, which has no published schema.
- Soft path-scope (`dontAsk`) pre-approves each consumer MCP server with `mcp__<key normalized to [A-Za-z0-9_-]>__*` in `settings.permissions.allow` — without it `dontAsk` refuses every MCP tool. Never `mcp__*` (CLI skips a server-less wildcard allow) or bare `mcp__<name>` (CLI splits on `__`). The key `workspace` is reserved by the CLI (built-in server with shell/web-fetch): skipped with a warning on every run. (0.10.0)
- `crossSessionInbound: 'refuse'` is pinned via `options.settings` (a `Settings` key, not a query option), merged with path-scope `permissions`. Visible in `adapter_ready.sdkConfig`.
- Outbound `SendMessage` is gated by an unconditional **PreToolUse hook** (not `canUseTool` — `bypassPermissions` does not consult it for a tool the mode auto-approves and `dontAsk` refuses before it): `to` must be a task id / ≥6-char unambiguous id prefix / spawn `name` of a subagent this run started. Verified live on 0.3.263. The same hook carries the `AskUserQuestion` bridge predicate when `onUserInput` is wired.
- **Pin-bump checklist — `AskUserQuestion` binary facts.** None of these is visible in the SDK's type surface; the enabler/bridge split rests on them, so re-check each live on every pin bump (last measured 2026-12-17, SDK `0.3.280` / CLI `2.1.280`; item 5 binary re-read 2026-12-28, SDK `0.3.358` / CLI `2.1.358`, string only, see item 5) and record the result in the spec's verified-pin log:
  1. The CLI's `isEnabled` gate disables `AskUserQuestion` in non-interactive mode unless a permission-prompt tool is configured — which the SDK passes (`--permission-prompt-tool stdio`) only when `canUseTool` is supplied.
  2. The same gate also disables it when allowed channels are configured in non-interactive mode.
  3. Under `dontAsk` the mode refuses `AskUserQuestion` before `canUseTool` is consulted (the `tool_result` carries the mode's refusal, the callback is never called), while a `PreToolUse` hook precedes that refusal.
  4. Under `bypassPermissions` `canUseTool` **is** consulted for `AskUserQuestion`.
  5. **Hook-callback timeout.** The CLI computes a callback hook's timeout as `matcher.timeout ? matcher.timeout * 1000 : 600000` — the matcher's `timeout` is in **seconds**; without it the default is **600 000 ms (10 min)**. On expiry the CLI logs `PreToolUse hook timed out (per-hook abort)` and **stops the turn** (it does not answer the model). Node clamps any timer above 2^31−1 ms to 1 ms, so the largest usable value is `Math.floor((2 ** 31 - 1) / 1000)` s = 2 147 483 s (≈ 24.8 days) — the value of `ASK_USER_QUESTION_HOOK_TIMEOUT_S` on the matcher-less `PreToolUse` entry that carries the bridge. Read from the CLI binary at the pin, not observed live (would need a >10-minute test); re-read the formula and default on every pin bump. **Last binary read 2026-12-28, SDK `0.3.358` / CLI `2.1.358`** (`node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64/claude`): only the string `PreToolUse hook timed out (per-hook abort)` (next to `tengu_sdk_hook_callback_timeout`) was found. From 2.1.358 the CLI is a Bun `@bytecode` build, so the formula `matcher.timeout ? matcher.timeout * 1000 : 600000` is not in the binary as text. It was last confirmed at 2.1.280; at 2.1.358 it is pending verification. A grep for the formula no longer works as the check.

  Items 1–2 are fact 1 (catalog gate), item 3 is fact 2 (`dontAsk` order), item 4 is fact 3 (`bypassPermissions` order), item 5 is fact 4 (hook-callback timeout) of the spec's binary facts. At SDK `0.3.358` / CLI `2.1.358`, items 1–4 and drift point 12 (whether the `canUseTool` bridge starts getting `Bash` prompts under `bypassPermissions`) are **pending live verification**: their last measurement is still 2026-12-17. The binary text at 2.1.358 only gives hints, not measurements. One is the SDK warning `canUseTool will not be invoked: permissionMode 'bypassPermissions' auto-approves every tool call (except explicit deny rules) before the callback is consulted. To gate every tool call, use a PreToolUse hook instead.`, which is general and does not single out `AskUserQuestion`. The other is the MCP `always_ask` text `under dontAsk the call is denied`.

  **Compaction frames (0.22.0 mapping).** Also re-check on every pin bump the frames the compaction mapping reads: `status` `compacting` / `compact_result: 'failed'` + `compact_error`, `compact_boundary` + `compact_metadata` (typed as only `trigger` and `pre_tokens`), the `PostCompact` hook's summary, the `isSynthetic` / `isReplay` `user` frames, and `result.local_command`. At SDK `0.3.358` / CLI `2.1.358` (the unchanged pin `^0.3.358`) the live-probe evidence is **pending**: it enters the 0.22.0 row of the spec's verified-pin log after the e2e run.

  e2e: the `onUserInput — AskUserQuestion tool bridge` block in `src/testing/e2e/claude-code.e2e.test.ts` covers the legs (bypass, soft path-scope, soft scope with an out-of-scope Bash read).
- Re-entry and the hold: `TaskRegistry.start()` clears the finished mark, and the adapter re-`touch`es the hold after `start` (the pre-switch touch parks against the stale registry).

