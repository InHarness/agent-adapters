// Codex adapter — sandbox-based adapter for OpenAI models
// SDK: @openai/codex-sdk
// Auth: OPENAI_API_KEY env var OR local ChatGPT OAuth via `codex login`
//       (~/.codex/auth.json). When neither codex_apiKey nor OPENAI_API_KEY is
//       present, the adapter omits the apiKey field and lets the underlying
//       Codex CLI resolve auth from its local token store.
//
// MCP limitations: The Codex SDK does not support dynamic MCP server configuration.
// MCP servers must be pre-configured via `codex mcp add` CLI command or ~/.codex/config.toml.
// The Codex CLI has full MCP support (add/list/remove), but the SDK's ThreadOptions
// do not expose MCP configuration. Incoming mcp_tool_call events from pre-configured
// servers are normalized to UnifiedEvent.

// SDK is an optional peer dependency — import only types at the top level
// (erased at compile time) and load the runtime value lazily inside execute().
import type { Codex, ThreadItem, Input, UserInput } from '@openai/codex-sdk';
import type {
  RuntimeAdapter,
  RuntimeExecuteParams,
  UnifiedEvent,
  NormalizedMessage,
  ContentBlock,
  UsageStats,
  ImageInput,
} from '../types.js';
import { AdapterInitError, AdapterTimeoutError, AdapterIdleTimeoutError, AdapterAbortError } from '../types.js';
import { createIdleClock, createIdleHandle, observeIdle, type IdleHandle } from '../idle-clock.js';
import { createRunCaps, capExpiryError } from '../run-caps.js';
import { resolveModel } from '../models.js';
import { redactByOrigin, type OriginEntry } from '../redact.js';
import { checkPeerSdkVersion } from '../sdk-version.js';
import { subtractUsage } from '../usage.js';
import { materializeSkills, type MaterializedSkills, type MirroredSkills } from '../skills-tempdir.js';
import { createImageWorkspace, type ImageWorkspace } from '../images-tempdir.js';
import { probePathScope } from '../path-scope.js';
import {
  checkToolPolicy,
  resolveDeniedGroups,
  isPorousCombination,
  porousCombinationWarning,
} from '../tool-groups.js';

/**
 * Build the Codex `Input`. With no images this is just the prompt string (the
 * SDK's text-only fast path). With images it becomes a `UserInput[]` of one text
 * part plus one `local_image` per image — the SDK only accepts a local PATH, so
 * base64 is written to a temp file and url is downloaded to one (via `workspace`),
 * while a `file` source passes through. `workspace` is created lazily inside those
 * writes and removed by the caller's finally.
 */
export async function buildCodexInput(
  text: string,
  images: ImageInput[] | undefined,
  workspace: ImageWorkspace,
  signal?: AbortSignal,
): Promise<Input> {
  if (!images?.length) return text;
  const parts: UserInput[] = [{ type: 'text', text }];
  for (const img of images) {
    if (img.type === 'file') {
      parts.push({ type: 'local_image', path: img.path });
    } else if (img.type === 'base64') {
      parts.push({ type: 'local_image', path: await workspace.writeBase64(img.data, img.mediaType) });
    } else {
      const { path } = await workspace.download(img.url, signal);
      parts.push({ type: 'local_image', path });
    }
  }
  return parts;
}

// Codex CLI emits error events whose `message` is sometimes a JSON-stringified
// API response body (e.g. `{"type":"error","status":400,"error":{...}}`).
// Walk into nested `.error.message` / `.message` so consumers see the human-
// readable text, not the raw envelope.
function extractCodexErrorMessage(raw: unknown, fallback = 'Codex error'): string {
  if (raw == null) return fallback;
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    const nested = (obj.error as Record<string, unknown> | undefined)?.message;
    if (typeof nested === 'string' && nested.trim()) return nested;
    if (typeof obj.message === 'string') return extractCodexErrorMessage(obj.message, fallback);
    return fallback;
  }
  if (typeof raw !== 'string') return fallback;
  const trimmed = raw.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return extractCodexErrorMessage(JSON.parse(trimmed), trimmed);
    } catch {
      return trimmed;
    }
  }
  return trimmed || fallback;
}

// `codex exec --experimental-json` (which @openai/codex-sdk wraps) emits
// turn.completed.usage as CUMULATIVE session totals — `event_processor_with_
// jsonl_output.rs::usage_from_last_total` drops the rust core's per-request
// `ThreadTokenUsage.last` and only emits `.total`. See openai/codex#17539
// (open as of 2026-04-12). The unified contract requires per-execute() delta
// (see UnifiedEvent.result.usage in types.ts), so we track the last cumulative
// we saw per threadId and yield current_cumulative − prior. LRU-capped to
// bound long-running process growth.
/**
 * Codex items that are not tool calls. Every other item type (command execution,
 * file change, MCP tool call, web search) is outstanding work for the idle clock
 * between its `item.started` and `item.completed`.
 */
const NON_TOOL_ITEM_TYPES: ReadonlySet<ThreadItem['type']> = new Set(['agent_message', 'reasoning', 'todo_list', 'error']);

/**
 * The unified `toolName` an item surfaces as, or `undefined` for items that never
 * become a `tool_use`. Shared by `item.started` (which arms the tool-call cap — the
 * unified stream only shows the call once it has completed) and `item.completed`.
 */
function codexToolName(item: ThreadItem): string | undefined {
  switch (item.type) {
    case 'command_execution':
      return 'shell';
    case 'file_change':
      return 'file';
    case 'mcp_tool_call':
      return `mcp__${item.server}__${item.tool}`;
    default:
      return undefined;
  }
}

const CODEX_USAGE_LRU_CAP = 256;
const codexSessionLastUsage = new Map<string, UsageStats>();

function rememberCodexCumulative(threadId: string, cumulative: UsageStats): void {
  if (codexSessionLastUsage.has(threadId)) {
    codexSessionLastUsage.delete(threadId);
  } else if (codexSessionLastUsage.size >= CODEX_USAGE_LRU_CAP) {
    const oldest = codexSessionLastUsage.keys().next().value;
    if (oldest !== undefined) codexSessionLastUsage.delete(oldest);
  }
  codexSessionLastUsage.set(threadId, cumulative);
}

/** Test-only: clear the module-scoped usage LRU to simulate a process restart. */
export function _clearCodexUsageLruForTest(): void {
  codexSessionLastUsage.clear();
}

// Debug logging for cumulative-as-delta usage flow (issue #17539, quirk #9 in
// .claude/skills/codex-sdk/SKILL.md). Enable by setting any non-empty value:
//   AGENT_ADAPTERS_DEBUG_USAGE=1   ← any architecture
//   DEBUG=agent-adapters:codex     ← debug-style namespace
// Logs go to stderr so they don't pollute stdout streams.
function debugUsage(): boolean {
  const flag = process.env.AGENT_ADAPTERS_DEBUG_USAGE;
  if (flag && flag !== '0' && flag.toLowerCase() !== 'false') return true;
  const debug = process.env.DEBUG;
  if (debug && /(^|,)agent-adapters(:|,|$)|agent-adapters:codex/.test(debug)) return true;
  return false;
}

// --- Adapter ---

export class CodexAdapter implements RuntimeAdapter {
  architecture = 'codex' as const;
  private abortController: AbortController | null = null;
  /** Populated by factory when a provider is configured. */
  _providerConfig?: Record<string, unknown>;

  abort(): void {
    this.abortController?.abort();
  }

  async *execute(params: RuntimeExecuteParams): AsyncIterable<UnifiedEvent> {
    // The idle clock (M01) is fed every event the session yields.
    const idle = createIdleHandle();
    yield* observeIdle(idle, this.runSession(params, idle));
  }

  private async *runSession(params: RuntimeExecuteParams, idle: IdleHandle): AsyncIterable<UnifiedEvent> {
    // subagentTaskId on delta-like events is never populated — Codex SDK has
    // no subagent concept. See .claude/skills/codex-sdk/SKILL.md:73.
    this.abortController = new AbortController();

    // Built-in tool gating (M18) — the pre-dispatch gate, before anything
    // touches the SDK. Codex is the fail-closed exception to this adapter's
    // usual warn-and-degrade posture: `ThreadOptions` has no shell toggle and
    // no per-tool primitive, and the permission-profile family that could
    // express read-denial is incompatible with the sandbox posture and
    // unreachable through config passthrough (nested keys are flattened into
    // dotted paths by raw concatenation without quoting). So `shell` and
    // `file-read` REFUSE the run rather than run with a hole in the policy —
    // and `planMode: true`, which desugars into ['file-write','shell'],
    // therefore refuses here too instead of silently delivering a read-only
    // sandbox with a live shell.
    //
    // Codex keeps NO group→identifier table: `file-write` and `web` map onto
    // whole-run ThreadOptions below, and every other group is decided by
    // `checkToolPolicy` alone. `delegation`, `skills`, `orchestration`,
    // `product-surface`, `product-files` and `mcp-resources` have no member at
    // the pin (codex has no subagent concept, no skill-invoking tool — skills
    // reach it as mirrored files only — and no built-in in those classes;
    // `skills` conditionally on the A02 skills audit), so a deny of any of them is
    // ACCEPTED — the probe reports `soft` with the memberless escape surface —
    // while `shell` / `file-read` in the same request still refuse the whole run.
    // `keepToolGroups` resolves to a deny of every group it does not name, so a
    // keep-list that omits `shell` or `file-read` refuses exactly like a direct
    // deny. L7 pin-bump audit (A02): every `@openai/codex-sdk` bump checks that no
    // member appeared in the memberless groups — `delegation`, `skills`,
    // `orchestration`, `product-surface`, `product-files`, `mcp-resources` — a new built-in there is
    // ungated until the mapping names it, and naming it re-decides the group's
    // cell (a member with no primitive refuses the run).
    const policyError = checkToolPolicy('codex', params);
    if (policyError) {
      yield { type: 'error', error: policyError, phase: 'init' };
      return;
    }
    const { groups: deniedGroups } = resolveDeniedGroups(params);

    // Merge provider-resolved config with user-supplied config
    const config = { ...this._providerConfig, ...params.architectureConfig };

    const apiKey = (config.codex_apiKey as string) ?? process.env.OPENAI_API_KEY;
    // The key is inherited from the host environment when the config does not
    // name one (the `??` above fell through to OPENAI_API_KEY).
    const apiKeyFromEnv = config.codex_apiKey == null;
    // No api key? Fall through and let the Codex CLI resolve auth from
    // ~/.codex/auth.json (set by `codex login` for ChatGPT OAuth).

    // Warn if MCP servers are provided — Codex SDK does not support dynamic MCP configuration
    if (params.mcpServers && Object.keys(params.mcpServers).length > 0) {
      console.warn(
        '[agent-adapters] codex: mcpServers ignored — Codex SDK does not support dynamic MCP server configuration. ' +
        'Pre-configure servers via `codex mcp add` or ~/.codex/config.toml.',
      );
    }

    // Codex SDK has no ask-user / elicitation mechanism — surface once so callers know.
    if (params.onUserInput || params.onElicitation) {
      yield {
        type: 'warning',
        message:
          'codex adapter: onUserInput/onElicitation is not supported — the Codex SDK has no ask-user mechanism. The handler will never be invoked.',
      };
    }

    // Codex SDK has no concept of defining subagents — surface once so callers know.
    if (params.subagents?.length) {
      yield {
        type: 'warning',
        message:
          'codex adapter: subagents are not supported — the Codex SDK has no subagent definition mechanism. The `subagents` field is ignored.',
      };
    }

    // Three inputs land on this ONE field, so it is computed once and assigned
    // once — never assigned twice and then overwritten. They compose by
    // NARROWEST WINS: the M18 `file-write` deny (or a consumer's explicit
    // 'read-only') beats the default 'workspace-write'. `planMode` is no longer
    // read here at all; it desugars into deny-groups upstream, which is what
    // `deniedGroups` already carries. Only a `file-write` deny moves the
    // posture: a `skills` deny — requested, or implied by `shell` — is
    // memberless here and leaves `sandboxMode` untouched.
    //
    // 'read-only' is an OS sandbox posture, so it is HARD but COARSE: it blocks
    // writes even from the shell, but reads and the shell itself stay live.
    // That coarseness is what the porous-combination warning below announces.
    const requestedSandbox = (config.codex_sandboxMode as string) ?? 'workspace-write';
    const sandboxMode = deniedGroups.includes('file-write') ? 'read-only' : requestedSandbox;

    const codexOptions: Record<string, unknown> = {};
    if (apiKey) {
      codexOptions.apiKey = apiKey;
    }
    if (config.codex_baseUrl) {
      codexOptions.baseURL = config.codex_baseUrl as string;
    }

    let Codex: typeof import('@openai/codex-sdk').Codex;
    let codex: InstanceType<typeof Codex>;
    try {
      ({ Codex } = await import('@openai/codex-sdk'));
      const versionCheck = checkPeerSdkVersion('@openai/codex-sdk');
      if (versionCheck.status === 'mismatch') {
        yield { type: 'error', error: new AdapterInitError('codex', new Error(versionCheck.message)), phase: 'init' };
        return;
      }
      if (versionCheck.status === 'undeterminable') {
        yield { type: 'warning', message: versionCheck.message! };
      }
      codex = new Codex(codexOptions as ConstructorParameters<typeof Codex>[0]);
    } catch (err) {
      yield { type: 'error', error: new AdapterInitError('codex', err), phase: 'init' };
      return;
    }

    let resolvedModel: string;
    try {
      resolvedModel = resolveModel(this.architecture, params.model);
    } catch (err) {
      yield {
        type: 'error',
        error: err instanceof Error ? err : new AdapterInitError('codex', err),
        phase: 'init',
      };
      return;
    }

    const userCwd = params.cwd ?? process.cwd();

    // Filesystem path scoping. Codex's OS sandbox is allow-list-only: `allowedPaths`
    // extend the writable roots via `additionalDirectories` (only meaningful under
    // `workspace-write`; we never widen an existing read-only sandbox, whether a
    // consumer's or the one a `file-write` deny forces).
    // `disallowedPaths` CANNOT be enforced — there is no deny-list primitive — so we
    // surface it as an expressiveness limitation rather than silently dropping it.
    const pathScope = probePathScope('codex', params);
    const existingAdditionalDirs = Array.isArray(config.codex_additionalDirectories)
      ? (config.codex_additionalDirectories as string[])
      : [];
    const additionalDirectories = [...existingAdditionalDirs, ...pathScope.allowed];
    if (pathScope.unenforceable.length) {
      yield {
        type: 'warning',
        message:
          'codex adapter: disallowedPaths cannot be enforced — the Codex sandbox is allow-list-only ' +
          '(no deny carve-outs inside an allowed root). These paths are NOT blocked: ' +
          `${pathScope.unenforceable.join(', ')}.`,
      };
    }

    // `web` maps onto the SDK's web-search toggle. Both keys are set: the mode
    // is the current control and the boolean is the older one, and a run must
    // not depend on which of the two the resolved CLI honours.
    const webDenied = deniedGroups.includes('web');

    // Denying reads or writes while the shell stays live is not a filesystem
    // boundary. On codex a `file-write` deny is an OS posture rather than a
    // tool gate, but the shell is still there and the statement still holds.
    if (isPorousCombination(deniedGroups)) {
      yield { type: 'warning', message: porousCombinationWarning('codex', deniedGroups) };
    }

    // Codex has no auto-approval primitive (`approvalPolicy` is whole-run and
    // pinned to 'never'), so the field cannot be honoured — say so once rather
    // than ignoring it in silence.
    if (params.autoApproveTools?.length) {
      yield {
        type: 'warning',
        message:
          'codex adapter: autoApproveTools is not supported — the Codex SDK has no per-tool ' +
          'auto-approval primitive (approvalPolicy is whole-run). The field is ignored; note it ' +
          'only ever auto-approved, so nothing is left unrestricted by dropping it.',
      };
    }

    // Materialize inline skills BEFORE thread start so codex CLI's first scan
    // of <cwd>/.agents/skills/ picks them up. The Codex SDK has no programmatic
    // skills API; we mirror under uuid-prefixed dirs and remove only what we
    // wrote in the finally below.
    let materialized: MaterializedSkills | undefined;
    let mirrored: MirroredSkills | undefined;
    if (params.skills?.length) {
      try {
        materialized = await materializeSkills(params.skills);
        mirrored = await materialized.mirrorTo(userCwd, '.agents/skills');
      } catch (err) {
        await materialized?.cleanup().catch(() => {});
        yield { type: 'error', error: new AdapterInitError('codex', err), phase: 'init' };
        return;
      }
    }

    // Session resumption: resumeThread if sessionId provided
    const threadOptions = {
      model: resolvedModel,
      sandboxMode: sandboxMode as 'read-only' | 'workspace-write',
      workingDirectory: userCwd,
      approvalPolicy: 'never' as const,
      modelReasoningEffort: config.codex_reasoningEffort as
        | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh'
        | undefined,
      ...(additionalDirectories.length ? { additionalDirectories } : {}),
      ...(webDenied ? { webSearchMode: 'disabled' as const, webSearchEnabled: false } : {}),
    };

    yield {
      type: 'adapter_ready',
      adapter: 'codex',
      // M14: an apiKey inherited from host OPENAI_API_KEY is redacted by origin,
      // whatever its key or value prefix. codex carries no custom_env values and
      // no MCP env/headers (mcpServers is ignored above).
      sdkConfig: redactByOrigin(
        {
          codexOptions,
          threadOptions,
          ...(params.resumeSessionId ? { resumeSessionId: params.resumeSessionId } : {}),
        },
        apiKeyFromEnv
          ? ([{ path: ['codexOptions', 'apiKey'], origin: 'host_env' }] satisfies OriginEntry[])
          : [],
      ),
      ...(pathScope.requested ? { pathScope } : {}),
    };

    const thread = params.resumeSessionId
      ? codex.resumeThread(params.resumeSessionId, threadOptions)
      : codex.startThread(threadOptions);

    // System prompt baked into prompt (no native support)
    const fullPrompt = params.systemPrompt
      ? `${params.systemPrompt}\n\n${params.prompt}`
      : params.prompt;

    // Lazy temp dir for materializing images (base64/url → local file path, the
    // only image form Codex's SDK accepts). Created on first write; removed in
    // the finally below. No disk touched when there are no images.
    const imageWorkspace = createImageWorkspace();

    const rawMessages: NormalizedMessage[] = [];
    // Per-execute() delta = current cumulative (from turn.completed.usage) - prior
    // cumulative. Lookup priority:
    //   1. params.priorUsage  — caller-supplied (cross-process: LRU starts empty
    //      every turn, so the caller persists the prior cumulative themselves
    //      and passes it back; see RuntimeExecuteParams.priorUsage JSDoc)
    //   2. codexSessionLastUsage  — module-scoped LRU (single-process resume)
    //   3. {0,0}  — fresh thread, or first resume after process restart with
    //      no priorUsage supplied (yields cumulative-as-delta one-shot artifact)
    const lruPrior = params.resumeSessionId
      ? codexSessionLastUsage.get(params.resumeSessionId)
      : undefined;
    const priorSource: 'params' | 'lru' | 'zero-fallback' = params.priorUsage
      ? 'params'
      : lruPrior
        ? 'lru'
        : 'zero-fallback';
    const priorUsage: UsageStats =
      params.priorUsage ?? lruPrior ?? { inputTokens: 0, outputTokens: 0 };

    if (debugUsage()) {
      console.error('[agent-adapters codex] execute() priorUsage', {
        resumeSessionId: params.resumeSessionId,
        priorSource,
        priorUsage,
        paramsPriorUsageProvided: params.priorUsage !== undefined,
        lruSize: codexSessionLastUsage.size,
      });
    }
    let threadId: string | undefined;

    // Timeout handling
    let timedOut = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    if (params.timeoutMs) {
      timeoutId = setTimeout(() => {
        timedOut = true;
        this.abortController?.abort();
      }, params.timeoutMs);
    }
    // The idle clock (M01). Codex emits `tool_use` and `tool_result` together at
    // `item.completed`, so the unified stream never shows a tool call in flight; the
    // outstanding work is tracked from `item.started` instead. Codex has no subagents,
    // background tasks or user input, so that is the whole of it.
    idle.clock = createIdleClock({
      idleMs: params.idleTimeoutMs,
      onExpire: () => {
        idle.expired = true;
        this.abortController?.abort();
      },
    });
    const idleClock = idle.clock;
    // The per-unit caps. Codex has no subagents, so only toolCallTimeoutMs can apply;
    // a call is armed at `item.started` for the same reason the idle clock is.
    idle.caps = createRunCaps({
      toolCallMs: params.toolCallTimeoutMs,
      subagentMs: params.subagentTimeoutMs,
      onExpire: (expiry) => {
        // A run already stopping keeps the reason it is stopping for.
        if (this.abortController?.signal.aborted) return;
        idle.capExpired = expiry;
        this.abortController?.abort();
      },
    });
    const caps = idle.caps;
    const terminalError = () =>
      timedOut
        ? new AdapterTimeoutError('codex', params.timeoutMs!)
        : idle.expired
          ? new AdapterIdleTimeoutError('codex', params.idleTimeoutMs!)
          : idle.capExpired
            ? capExpiryError('codex', idle.capExpired, params)
            : new AdapterAbortError('codex');

    let lastErrorMessage: string | null = null;

    try {
      const input = await buildCodexInput(
        fullPrompt,
        params.images,
        imageWorkspace,
        this.abortController.signal,
      );
      const { events } = await thread.runStreamed(input, {
        signal: this.abortController.signal,
      });

      for await (const event of events) {
        if (this.abortController.signal.aborted) {
          yield { type: 'error', error: terminalError(), phase: 'runtime' };
          return;
        }

        switch (event.type) {
          case 'item.started': {
            if (!NON_TOOL_ITEM_TYPES.has(event.item.type)) idleClock.begin(`item:${event.item.id}`);
            const toolName = codexToolName(event.item);
            if (toolName) caps.beginToolCall(event.item.id, toolName);
            break;
          }

          case 'item.completed': {
            const item = event.item;
            idleClock.end(`item:${item.id}`);

            if (item.type === 'agent_message') {
              yield { type: 'text_delta', text: item.text, isSubagent: false };

              const message: NormalizedMessage = {
                role: 'assistant',
                content: [{ type: 'text', text: item.text }],
                timestamp: new Date().toISOString(),
                native: item,
              };
              rawMessages.push(message);
              yield { type: 'assistant_message', message };
            } else if (item.type === 'command_execution') {
              yield {
                type: 'tool_use',
                toolName: 'shell',
                toolUseId: item.id,
                input: { command: item.command },
                isSubagent: false,
              };
              yield {
                type: 'tool_result',
                toolUseId: item.id,
                summary: item.aggregated_output ?? `exit_code: ${item.exit_code}`,
                isSubagent: false,
                isError: item.status === 'failed' || (item.exit_code != null && item.exit_code !== 0),
              };
            } else if (item.type === 'file_change') {
              yield {
                type: 'tool_use',
                toolName: 'file',
                toolUseId: item.id,
                input: { changes: item.changes },
                isSubagent: false,
              };
              yield {
                type: 'tool_result',
                toolUseId: item.id,
                summary: item.changes.map((c) => `${c.kind}: ${c.path}`).join(', '),
                isSubagent: false,
                isError: item.status === 'failed',
              };
            } else if (item.type === 'mcp_tool_call') {
              yield {
                type: 'tool_use',
                toolName: codexToolName(item)!,
                toolUseId: item.id,
                input: item.arguments,
                isSubagent: false,
              };
              yield {
                type: 'tool_result',
                toolUseId: item.id,
                summary: item.error?.message ?? JSON.stringify(item.result ?? ''),
                isSubagent: false,
                isError: item.status === 'failed' || item.error != null,
              };
            } else if (item.type === 'reasoning') {
              yield { type: 'thinking', text: item.text, isSubagent: false };
            } else if (item.type === 'error') {
              const msg = extractCodexErrorMessage(item.message);
              if (msg !== lastErrorMessage) {
                lastErrorMessage = msg;
                yield { type: 'error', error: new Error(msg), phase: 'runtime' };
              }
            }
            break;
          }

          case 'thread.started': {
            threadId = (event as { thread_id?: string }).thread_id ?? threadId;
            break;
          }

          case 'turn.completed': {
            // event.usage is cumulative session usage from `codex exec` JSONL — compute
            // per-execute() delta against last-seen cumulative for this thread.
            // OpenAI convention: `cached_input_tokens` is a sub-field of
            // `input_tokens` (cache reads count toward `input_tokens`, just at a
            // discounted rate). Forward it as `cacheReadInputTokens` so callers
            // can compute "fresh" input as `inputTokens - (cacheReadInputTokens ?? 0)`.
            const currentCumulative: UsageStats = {
              inputTokens: event.usage?.input_tokens ?? 0,
              outputTokens: event.usage?.output_tokens ?? 0,
              ...(event.usage?.cached_input_tokens != null
                ? { cacheReadInputTokens: event.usage.cached_input_tokens }
                : {}),
            };
            const deltaUsage = subtractUsage(currentCumulative, priorUsage);

            if (debugUsage()) {
              console.error('[agent-adapters codex] turn.completed', {
                rawSdkUsage: event.usage,
                currentCumulative,
                priorUsage,
                emittedDelta: deltaUsage,
                threadId: threadId ?? thread.id ?? null,
              });
            }

            const lastText = rawMessages
              .filter((m) => m.role === 'assistant')
              .map((m) =>
                m.content
                  .filter((c) => c.type === 'text')
                  .map((c) => (c as { text: string }).text)
                  .join(''),
              )
              .join('\n');

            threadId = threadId ?? thread.id ?? undefined;
            if (threadId) {
              rememberCodexCumulative(threadId, currentCumulative);
            }

            yield {
              type: 'result',
              output: lastText,
              rawMessages,
              usage: deltaUsage,
              contextSize: deltaUsage.inputTokens + deltaUsage.outputTokens,
              sessionId: threadId,
            };
            break;
          }

          case 'turn.failed': {
            const msg = extractCodexErrorMessage(event.error);
            if (msg !== lastErrorMessage) {
              lastErrorMessage = msg;
              yield { type: 'error', error: new Error(msg), phase: 'runtime' };
            }
            break;
          }

          case 'error': {
            const msg = extractCodexErrorMessage(event.message);
            if (msg !== lastErrorMessage) {
              lastErrorMessage = msg;
              yield { type: 'error', error: new Error(msg), phase: 'runtime' };
            }
            break;
          }

          default:
            break;
        }
      }
    } catch (err) {
      if (this.abortController.signal.aborted) {
        yield { type: 'error', error: terminalError(), phase: 'runtime' };
        return;
      }
      // The codex-sdk rethrows `Codex Exec exited with <detail>: <stderr>`
      // after the subprocess exits non-zero, even when the underlying cause
      // (e.g. unsupported model) was already surfaced as a turn.failed/error
      // event. Suppress the duplicate so consumers see exactly one structured
      // error per failure.
      if (
        lastErrorMessage !== null &&
        err instanceof Error &&
        err.message.startsWith('Codex Exec exited with')
      ) {
        return;
      }
      yield { type: 'error', error: err instanceof Error ? err : new Error(String(err)), phase: 'runtime' };
    } finally {
      clearTimeout(timeoutId);
      await mirrored?.cleanupMirror().catch((err) =>
        console.warn('[agent-adapters] codex mirrored skill cleanup failed', err),
      );
      await materialized?.cleanup().catch((err) =>
        console.warn('[agent-adapters] codex skill cleanup failed', err),
      );
      await imageWorkspace.cleanup().catch((err) =>
        console.warn('[agent-adapters] codex image cleanup failed', err),
      );
    }
  }
}
