// Gemini adapter — uses @google/gemini-cli-core
// Auth: GOOGLE_API_KEY or GEMINI_API_KEY env var
//
// MCP: Full support via gemini-cli-core's Config.mcpServers (stdio, SSE, HTTP transports).
// The SDK handles tool discovery, transport management, and connection lifecycle internally.

import type {
  RuntimeAdapter,
  RuntimeExecuteParams,
  UnifiedEvent,
  NormalizedMessage,
  ContentBlock,
  UsageStats,
  McpServerConfig,
  UserInputRequest,
  UserInputResponse,
  UserInputQuestion,
  ImageInput,
  SubagentStatus,
} from '../types.js';
import { AdapterInitError, AdapterTimeoutError, AdapterIdleTimeoutError, AdapterAbortError } from '../types.js';
import { createIdleClock, createIdleHandle, observeIdle, type IdleHandle } from '../idle-clock.js';
import { createRunCaps, capExpiryError } from '../run-caps.js';
import { resolveModel } from '../models.js';
import { redactByOrigin, type OriginEntry } from '../redact.js';
import { checkPeerSdkVersion } from '../sdk-version.js';
import { materializeSkills, type MaterializedSkills } from '../skills-tempdir.js';
import { inferMediaType, readImageAsBase64 } from '../images-tempdir.js';
import { probePathScope, type ResolvedPathScope } from '../path-scope.js';
import {
  checkToolPolicy,
  pathScopeHiddenGroups,
  resolvePathScopeHiding,
  resolveDeniedGroups,
  isPorousCombination,
  porousCombinationWarning,
} from '../tool-groups.js';
import type { ToolGroup } from '../tool-groups.js';
import { mapSubagentStatus } from '../subagents.js';

// --- Subagent status (M06) ---
//
// The SDK's `StreamEndReason` union, mapped onto the unified
// `subagent_completed.status` vocabulary. Unlike claude-code's three-value status,
// this union is WIDE — `'completed' | 'failed' | 'aborted' | 'max_turns' |
// 'max_budget' | 'max_time' | 'refusal' | 'elicitation' | (string & {})` — which is
// exactly why routing it through `mapSubagentStatus` is not enough on its own: the
// mapper only knows the four unified literals, so every reason the SDK adds beyond
// them has to be declared HERE or it lands on the mapper's `'failed'` + drift-warning
// backstop.
//
// The `'failed'` / `'stopped'` axis used below: `'failed'` is the ERROR path (an
// exception, a tool blowing up), `'stopped'` is "ended by a boundary or a decision,
// without an error and without a result". So the three resource caps and a model's
// refusal are all `'stopped'` — nothing went wrong, the work simply was not done.
//
// Anything outside this table is handled by `mapSubagentStatus`, never here:
// cancellation-shaped spellings become `'aborted'`, and everything else becomes
// `'failed'` plus one drift warning per run. Never `'completed'` — see ../subagents.ts.
const SDK_STREAM_END_STATUS_MAP: Record<string, SubagentStatus> = {
  completed: 'completed',
  failed: 'failed',
  aborted: 'aborted',
  max_turns: 'stopped',
  max_budget: 'stopped',
  max_time: 'stopped',
  refusal: 'stopped',
  // NOTE: `'elicitation'` is deliberately ABSENT. It is a SUSPENSION, not a terminal
  // reason — `AgentEnd` carries `elicitationIds` and the SDK has an
  // `elicitation_response` event to resume from — so the adapter emits no
  // `subagent_completed` for it at all rather than mapping it to a status.
};

/**
 * Resolve `params.images` into gemini-cli-core `media` content parts — the same
 * symmetric shape the adapter normalizes on output ({ type: 'media', data?, uri?,
 * mimeType? }). `base64`/`file` become inline data (file is read into memory);
 * `url` becomes a uri. No temp files.
 */
export async function buildGeminiImageParts(
  images: ImageInput[],
): Promise<Array<{ type: 'media'; data?: string; uri?: string; mimeType: string }>> {
  const parts: Array<{ type: 'media'; data?: string; uri?: string; mimeType: string }> = [];
  for (const img of images) {
    if (img.type === 'base64') {
      parts.push({ type: 'media', data: img.data, mimeType: img.mediaType });
    } else if (img.type === 'url') {
      parts.push({ type: 'media', uri: img.url, mimeType: inferMediaType(img.url) });
    } else {
      const { mediaType, data } = await readImageAsBase64(img.path, img.mediaType);
      parts.push({ type: 'media', data, mimeType: mediaType });
    }
  }
  return parts;
}

// Dynamic type — SDK structure may change
type AgentEvent = {
  id: string;
  type: string;
  streamId: string;
  threadId?: string;
  timestamp: string;
  [key: string]: unknown;
};

/**
 * Map our McpServerConfig entries to gemini-cli-core MCPServerConfig instances.
 * Gemini supports stdio, SSE, and HTTP transports natively.
 */
function mapMcpServersToGemini(
  mcpServers: Record<string, McpServerConfig>,
  GeminiMCPServerConfig: new (...args: unknown[]) => unknown,
): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [name, config] of Object.entries(mcpServers)) {
    const type = config.type;
    if (type === 'sdk') {
      // In-process SDK servers are not supported by Gemini CLI — skip
      continue;
    }
    if (!type || type === 'stdio') {
      const stdio = config as { command: string; args?: string[]; env?: Record<string, string> };
      result[name] = new GeminiMCPServerConfig(
        stdio.command,  // command
        stdio.args,     // args
        stdio.env,      // env
      );
    } else if (type === 'sse') {
      const sse = config as { url: string; headers?: Record<string, string> };
      result[name] = new GeminiMCPServerConfig(
        undefined,      // command
        undefined,      // args
        undefined,      // env
        undefined,      // cwd
        sse.url,        // url
        undefined,      // httpUrl
        sse.headers,    // headers
      );
    } else if (type === 'http') {
      const http = config as { url: string; headers?: Record<string, string> };
      result[name] = new GeminiMCPServerConfig(
        undefined,      // command
        undefined,      // args
        undefined,      // env
        undefined,      // cwd
        undefined,      // url
        http.url,       // httpUrl
        http.headers,   // headers
        undefined,      // tcp
        'http',         // type
      );
    }
  }
  return result;
}

// --- Normalization helpers ---

/** @internal Exported for unit tests. */
export function contentPartsToBlocks(parts: Array<Record<string, unknown>>): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  for (const part of parts) {
    switch (part.type) {
      case 'text':
        blocks.push({ type: 'text', text: part.text as string });
        break;
      case 'thought':
        // Gemini uses "thought" not "thinking"
        blocks.push({ type: 'thinking', text: part.thought as string });
        break;
      case 'media': {
        if (part.data) {
          blocks.push({
            type: 'image',
            source: {
              type: 'base64',
              mediaType: (part.mimeType as string) ?? 'image/png',
              data: part.data as string,
            },
          });
        } else if (part.uri) {
          blocks.push({
            type: 'image',
            source: { type: 'url', url: part.uri as string },
          });
        }
        break;
      }
    }
  }
  return blocks;
}

// --- Adapter ---

// --- Built-in tool gating (M18) ---
//
// Gemini excludes tools when the TOOL REGISTRY IS BUILT — before the approval
// policy ever runs. So a denied tool is never registered, never reaches the
// model, and an auto-approving `yolo` mode cannot bypass it: there is nothing
// registered to approve.
//
// But `excludeTools` is DENY-ONLY with no allow-list counterpart, so gemini
// cannot satisfy M18's residual-allow-list invariant: a built-in added by a
// peer-SDK bump stays available until this table names it. That is why every
// gemini group is capped at 'soft' in the strength matrix — the gate is real,
// its coverage is not future-proof.
//
// Names come from the SDK's own `*_TOOL_NAME` constants. Note `grep_search` is
// the current name and `search_file_content` its legacy alias; the registry does
// expand `TOOL_LEGACY_ALIASES` on the exclude set itself, but both spellings are
// listed so the deny does not depend on that expansion surviving a bump.
const GEMINI_TOOL_GROUPS: Record<ToolGroup, string[]> = {
  // The background-process tools are registered OUTSIDE the enumerated built-in
  // set, so a shell deny that names only `run_shell_command` leaves the output of
  // already-started commands readable.
  shell: ['run_shell_command', 'list_background_processes', 'read_background_output'],
  // The SDK's skill tool (M18 matrix: soft, deny-only). A `skills` deny — named,
  // left out of `keepToolGroups`, or implied by a `shell` deny (plan mode
  // included) — excludes it. Its reach is `unconfinable` (it can load skills
  // discovered outside `cwd`), so a soft path-scope hides it too.
  skills: ['activate_skill'],
  'file-read': [
    'read_file',
    'read_many_files',
    'list_directory',
    'grep_search',
    'search_file_content',
    'glob',
  ],
  // `replace` is the SDK's EDIT_TOOL_NAME; `save_memory` persists memory, which
  // M18 classes as a write.
  'file-write': ['write_file', 'replace', 'save_memory'],
  web: ['web_fetch', 'google_web_search'],
  // The SDK's own subagent tools, registered from its agent registry OUTSIDE the
  // enumerated built-in set (like the background-process tools above), so no
  // other group names them. `codebase_investigator` reads the codebase: until
  // these were named, a `file-read` deny was bypassable through a spawned helper
  // with no way to close it. Denying `delegation` closes it; denying `file-read`
  // alone still does not — see the file-read escape surface in src/tool-groups.ts.
  // Names verified against gemini-cli-core 0.38.2. The exclusion removes these
  // tools from the PARENT's registry only; whether a spawned subagent builds its
  // tool set from that filtered registry — and so inherits the exclusion of the
  // other groups — is UNVERIFIED at this pin and is not promised.
  //
  // Forward note: at `^0.38.0` `excludeTools` — the only gating primitive this
  // adapter uses — is DEPRECATED in favour of the Policy Engine (`coreTools`,
  // `mainAgentTools`, `allowedTools`, and its ALLOW / DENY / ASK_USER rules). Those
  // positive lists are the only route by which gemini's strength could rise from
  // 'soft' to 'hard'.
  delegation: ['codebase_investigator', 'cli_help', 'generalist', 'confucius'],
  // No member at the pin (M18 L2 `∅`): no registered tool launches workflows or
  // remote agents, addresses a human UI / the account / notifications / the
  // harness's own modes, or reads MCP resources. The `excludeTools` entry is
  // empty, a deny is accepted, and the probe reports `soft` with the memberless
  // escape surface. L7 pin-bump audit (A04): every `@google/gemini-cli-core` bump
  // checks that no member appeared in `orchestration`, `product-surface`,
  // `product-files` or `mcp-resources` — with a deny-only primitive, a new tool
  // there is reachable until this table names it.
  orchestration: [],
  'product-surface': [],
  'product-files': [],
  'mcp-resources': [],
};

/** Tool names to exclude for a set of denied groups. */
export function geminiExcludedTools(deniedGroups: readonly ToolGroup[]): string[] {
  return deniedGroups.flatMap((g) => GEMINI_TOOL_GROUPS[g]);
}

/**
 * Identifiers withheld under ANY path-scope (M15, A04 reach table): `save_memory`
 * writes outside `cwd` on both of its targets — the global `~/.gemini/GEMINI.md`,
 * or, with scope `project`, `~/.gemini/tmp/<id>/memory/GEMINI.md` (checked on the
 * installed 0.38.2) — so it is `unconfinable`. It is withheld rather than counted
 * by the hiding rule — it keeps its `file-write` group, which therefore survives
 * path-scope (`write_file` and `replace` are `path-ruled` and stay offered).
 *
 * `GEMINI_CLI_HOME` relocates every `~/.gemini` path the SDK uses — both memory
 * targets and the resume mapping included. The adapter neither sets nor reads it;
 * either way the targets stay outside every declared scope.
 */
export const GEMINI_PATH_SCOPE_WITHHELD_TOOLS: readonly string[] = ['save_memory'];

/**
 * Tool names path-scope removes from gemini's registry for a run (M15 L2 layer 2,
 * plus the adapter's withholding). Empty when no path-scope is requested (neither
 * `allowedPaths` nor `disallowedPaths` non-empty).
 *
 * - The groups {@link pathScopeHiddenGroups} hides at the run's strength — `shell`
 *   and `skills` under `soft`, background-process tools and `activate_skill`
 *   included. This is path-scope hiding,
 *   NOT an M18 deny: it fires no `shell ⇒ skills` implication, and the probe
 *   reports it through `probeToolGating`'s `pathScope` / `pathFields` options.
 *   gemini cannot restore a hidden identifier (`autoApproveTools` is ignored).
 * - {@link GEMINI_PATH_SCOPE_WITHHELD_TOOLS}, under any path-scope.
 */
export function geminiPathScopeExcludedTools(
  pathScope: Pick<ResolvedPathScope, 'requested' | 'strength'>,
): string[] {
  if (!pathScope.requested) return [];
  const hidden = pathScopeHiddenGroups('gemini', pathScope.strength).flatMap((g) => GEMINI_TOOL_GROUPS[g]);
  return [...new Set([...hidden, ...GEMINI_PATH_SCOPE_WITHHELD_TOOLS])];
}

export class GeminiAdapter implements RuntimeAdapter {
  architecture = 'gemini' as const;
  private abortFn: (() => Promise<void>) | null = null;
  private aborted = false;
  /** Per-run stop signal: what the loop races so a stop unparks every await (M13). */
  private runAbort: AbortController | null = null;

  abort(): void {
    this.stopRun();
  }

  /**
   * The one stop path shared by abort(), timeoutMs and idle expiry. The engine-side
   * `session.abort()` is fire-and-forget — never awaited on the teardown path — and
   * termination does not depend on it: the run's own signal unparks the loop.
   */
  private stopRun(): void {
    this.aborted = true;
    this.runAbort?.abort();
    this.abortFn?.().catch(() => {});
  }

  async *execute(params: RuntimeExecuteParams): AsyncIterable<UnifiedEvent> {
    // The idle clock (M01) is fed every event the session yields.
    const idle = createIdleHandle();
    yield* observeIdle(idle, this.runSession(params, idle));
  }

  private async *runSession(params: RuntimeExecuteParams, idle: IdleHandle): AsyncIterable<UnifiedEvent> {
    const runAbort = new AbortController();
    this.runAbort = runAbort;
    // Settles when this run is stopped. Raced against everything the loop can park
    // on — the SDK's next event and the consumer's user-input handler — so a stop is
    // enforceable even when the other side never responds (M13). Never rejects.
    const abortPromise = new Promise<'abort'>((resolve) => {
      runAbort.signal.addEventListener('abort', () => resolve('abort'), { once: true });
    });

    // Filesystem path scoping — SOFT gate (model-visible, NOT OS-enforced).
    // Probed BEFORE the tool policy: the kept-but-hidden refusal (M18 rule 4) is
    // judged on the post-degradation strength, because the strength decides which
    // groups path-scope hides. `allowedPaths` map to Config.includeDirectories so
    // those roots join the workspace gemini-cli's tools validate against
    // (WorkspaceContext). gemini is allow-only: it has no construct-time deny
    // primitive, so `disallowedPaths` carve-outs are surfaced as unenforceable
    // (one-shot warning below) rather than silently honored.
    const pathScope = probePathScope(this.architecture, params);

    // Built-in tool gating (M18) — the pre-dispatch gate, before any SDK import.
    const policyError = checkToolPolicy(this.architecture, params, { pathScope: pathScope.strength });
    if (policyError) {
      yield { type: 'error', error: policyError, phase: 'init' };
      return;
    }
    const { groups: deniedGroups } = resolveDeniedGroups(params);

    if (isPorousCombination(deniedGroups)) {
      yield { type: 'warning', message: porousCombinationWarning(this.architecture, deniedGroups) };
    }

    // gemini's approval policy is whole-run (`approvalMode`), with no per-tool
    // auto-approval primitive to map `autoApproveTools` onto.
    if (params.autoApproveTools?.length) {
      yield {
        type: 'warning',
        message:
          'gemini adapter: autoApproveTools is not supported — gemini-cli-core has a whole-run ' +
          'approvalMode, not a per-tool auto-approval list. The field is ignored; it only ever ' +
          'auto-approved, so nothing is left unrestricted by dropping it.',
      };
    }

    const resolvedModel = resolveModel(this.architecture, params.model);
    const apiKey = process.env.GOOGLE_API_KEY ?? process.env.GEMINI_API_KEY;
    if (!apiKey) {
      yield {
        type: 'error',
        error: new AdapterInitError('gemini', new Error('GOOGLE_API_KEY or GEMINI_API_KEY env var is required')),
        phase: 'init',
      };
      return;
    }

    // An ADAPTER limitation, not an SDK gap: gemini-cli-core ships an agent registry,
    // an agent-definition shape and named subagent tools of its own — this adapter
    // simply does not translate a consumer `SubagentDefinition` per call. Surface once.
    if (params.subagents?.length) {
      yield {
        type: 'warning',
        message:
          'gemini adapter: consumer-defined subagents are not supported — this adapter does not translate a ' +
          '`SubagentDefinition` into gemini-cli-core\'s agent registry. The `subagents` field is ignored.',
      };
    }

    let sdk: Record<string, unknown>;
    try {
      sdk = await import('@google/gemini-cli-core');
    } catch (err) {
      yield { type: 'error', error: new AdapterInitError('gemini', err), phase: 'init' };
      return;
    }

    const versionCheck = checkPeerSdkVersion('@google/gemini-cli-core');
    if (versionCheck.status === 'mismatch') {
      yield { type: 'error', error: new AdapterInitError('gemini', new Error(versionCheck.message)), phase: 'init' };
      return;
    }
    if (versionCheck.status === 'undeterminable') {
      yield { type: 'warning', message: versionCheck.message! };
    }

    const GeminiConfig = sdk.Config as
      | (new (params: Record<string, unknown>) => {
          initialize(): Promise<void>;
          refreshAuth(authType: string, apiKey?: string): Promise<void>;
          storage: { getProjectTempDir(): string };
        })
      | undefined;
    const GeminiClient = sdk.GeminiClient as
      | (new (ctx: unknown) => {
          initialize(): Promise<void>;
          resumeChat(
            history: Array<{ role: string; parts: unknown[] }>,
            resumedSessionData: { conversation: unknown; filePath: string },
          ): Promise<void>;
        })
      | undefined;
    const LegacyAgentSession = sdk.LegacyAgentSession as
      | (new (deps: Record<string, unknown>) => {
          sendStream(payload: Record<string, unknown>): AsyncIterable<AgentEvent>;
          abort(): Promise<void>;
        })
      | undefined;
    const GeminiMCPServerConfig = sdk.MCPServerConfig as (new (...args: unknown[]) => unknown) | undefined;
    const AuthType = sdk.AuthType as Record<string, string> | undefined;
    const MessageBusType = sdk.MessageBusType as Record<string, string> | undefined;
    const ToolConfirmationOutcome = sdk.ToolConfirmationOutcome as Record<string, string> | undefined;

    if (!GeminiConfig || !GeminiClient || !LegacyAgentSession || !AuthType) {
      yield {
        type: 'error',
        error: new AdapterInitError(
          'gemini',
          new Error('Gemini SDK missing required exports (Config/GeminiClient/LegacyAgentSession/AuthType).'),
        ),
        phase: 'init',
      };
      return;
    }

    const archConfig = params.architectureConfig ?? {};
    const debug = (archConfig.debug as boolean | undefined) ?? false;
    // approvalMode trade-offs:
    //   - 'yolo' : policy auto-allows every tool, never publishes
    //              TOOL_CONFIRMATION_REQUEST — fast path, but ask_user can't
    //              fire its question dialog because the confirmation bus is
    //              skipped entirely.
    //   - 'plan' : injects a "plan-first workflow" system prompt that makes
    //              the model defer all actions (including reads) until a plan
    //              is approved. Violates our planMode contract.
    //   - 'default' : reads are allowed without confirmation; writes/edits/
    //              exec + ask_user go through TOOL_CONFIRMATION_REQUEST. Good
    //              for ask_user (we win the race in our subscribe + publish
    //              monkey-patch below).
    // We pick 'default' when an onUserInput handler is wired (so ask_user
    // works) and 'yolo' otherwise. planMode is enforced via excludeTools (next
    // block) regardless of approvalMode, so mutating builtins are removed at
    // the tool-list level.
    const approvalMode =
      (archConfig.gemini_approvalMode as string | undefined) ?? (params.onUserInput ? 'default' : 'yolo');
    const cwd = params.cwd ?? process.cwd();

    // Path-scope was probed before the tool policy (top of runSession); surface the
    // allow-only expressiveness limitation once.
    if (pathScope.unenforceable.length) {
      yield {
        type: 'warning',
        message:
          'gemini adapter: disallowedPaths cannot be enforced — gemini-cli has no path deny primitive; ' +
          'the path gate is soft (model-visible workspace scoping only). These paths are NOT blocked: ' +
          `${pathScope.unenforceable.join(', ')}.`,
      };
    }

    const generateContentConfig: Record<string, unknown> = {};
    if (archConfig.gemini_temperature !== undefined) generateContentConfig.temperature = archConfig.gemini_temperature;
    if (archConfig.gemini_topP !== undefined) generateContentConfig.topP = archConfig.gemini_topP;
    if (archConfig.gemini_topK !== undefined) generateContentConfig.topK = archConfig.gemini_topK;
    if (archConfig.gemini_thinkingBudget) {
      generateContentConfig.thinkingConfig = { thinkingBudget: archConfig.gemini_thinkingBudget };
    } else if (archConfig.gemini_thinkingLevel) {
      generateContentConfig.thinkingConfig = { thinkingLevel: archConfig.gemini_thinkingLevel };
    }
    const hasModelParams = Object.keys(generateContentConfig).length > 0;

    const mappedMcpServers =
      params.mcpServers && GeminiMCPServerConfig ? mapMcpServersToGemini(params.mcpServers, GeminiMCPServerConfig) : {};

    let session: {
      sendStream(payload: Record<string, unknown>): AsyncIterable<AgentEvent>;
      abort(): Promise<void>;
    };
    let geminiConfigRef: {
      messageBus?: {
        subscribe(type: string, listener: (msg: Record<string, unknown>) => void): void;
        publish(msg: Record<string, unknown>): Promise<void>;
      };
    } | undefined;

    const { randomUUID } = await import('node:crypto');
    const effectiveSessionId = params.resumeSessionId ?? randomUUID();

    // ask_user is only allowed when the consumer wired a handler.
    // In planMode we additionally hide gemini-cli's mutating builtins so the
    // model can't even attempt to write/edit/exec — the plan-mode contract is
    // "reads allowed, writes blocked" enforced at the tool-list level (matches
    // the unified contract; see approvalMode comment above).
    // The old hardcoded plan-mode exclusion list is gone — plan mode desugars
    // into deny-groups and is subsumed by the group mapping above.
    // Under any path-scope the hidden `shell` group (background-process tools
    // included), the hidden `skills` group (`activate_skill`) and the withheld
    // `save_memory` ride the same exclusion; the `file-write` group
    // (`write_file`, `replace`) stays offered.
    // The groups an implication adds ride the same exclusion: `shell ⇒ skills`
    // (plan mode included) excludes `activate_skill`.
    const baseExcluded = params.onUserInput ? [] : ['ask_user'];
    // Requested ∪ implied — layer 1 of the shared path-scope decision, the same
    // implication hook the probe reads, without going through its report records.
    const gatedGroups = resolvePathScopeHiding(this.architecture, deniedGroups).denied;
    const merged = [
      ...baseExcluded,
      ...geminiExcludedTools(gatedGroups),
      ...geminiPathScopeExcludedTools(pathScope),
    ];
    const excludeTools = merged.length > 0 ? [...new Set(merged)] : undefined;

    // Materialize inline skills. Gemini consumes them programmatically via
    // Config.skills with `body` inline; `location` still has to be a real path
    // on disk because the SDK's loader reads it lazily. Cleanup runs in the
    // finally below.
    let materialized: MaterializedSkills | undefined;
    if (params.skills?.length) {
      try {
        materialized = await materializeSkills(params.skills);
      } catch (err) {
        yield { type: 'error', error: new AdapterInitError('gemini', err), phase: 'init' };
        return;
      }
      // Gemini consumes skills via SkillDefinition.body (a single string), so
      // any extra files in InlineSkill.files are written to disk for parity
      // but the model only sees `content`. Other adapters honor multi-file.
      const hasMultiFile = params.skills.some(
        (s) => s.files && Object.keys(s.files).length > 0,
      );
      if (hasMultiFile) {
        console.warn(
          '[agent-adapters] gemini: InlineSkill.files is not honored — Gemini consumes only ' +
            'SKILL.md body. Extra files are written to disk for parity but the model only sees `content`.',
        );
      }
    }

    const geminiConfigParams: Record<string, unknown> = {
      sessionId: effectiveSessionId,
      targetDir: cwd,
      cwd,
      debugMode: debug,
      model: resolvedModel,
      approvalMode,
      excludeTools,
      // interactive: required when ask_user is wired. gemini-cli's policy
      // engine (scheduler/policy.js:53) throws "Tool execution requires user
      // confirmation, which is not supported in non-interactive mode" when
      // approvalMode='default' resolves to ASK_USER for ask_user. Setting
      // interactive=true unblocks the confirmation flow so resolveConfirmation
      // runs, state moves to AwaitingApproval, and our TOOL_CALLS_UPDATE
      // subscriber (below) can pick up the correlationId.
      interactive: !!params.onUserInput,
      maxSessionTurns: params.maxTurns ?? -1,
      mcpServers: Object.keys(mappedMcpServers).length > 0 ? mappedMcpServers : undefined,
      modelConfigServiceConfig: hasModelParams
        ? { overrides: [{ match: { model: resolvedModel }, modelConfig: { generateContentConfig } }] }
        : undefined,
      ...(pathScope.allowed.length ? { includeDirectories: pathScope.allowed } : {}),
    };

    if (materialized && params.skills?.length) {
      geminiConfigParams.skills = params.skills.map((s, i) => ({
        name: s.name,
        description: s.description,
        body: s.content,
        location: materialized!.files[i],
      }));
      geminiConfigParams.skillsSupport = true;
    }

    yield {
      type: 'adapter_ready',
      adapter: 'gemini',
      // M14: every mapped MCP server's env and headers are consumer-supplied,
      // so their values are redacted by origin on this copy (keys stay
      // visible). geminiConfigParams handed to GeminiConfig below is untouched.
      sdkConfig: redactByOrigin(
        geminiConfigParams,
        Object.keys(mappedMcpServers).flatMap((name): OriginEntry[] => [
          { path: ['mcpServers', name, 'env'], origin: 'mcp_env' },
          { path: ['mcpServers', name, 'headers'], origin: 'mcp_headers' },
        ]),
      ),
      ...(pathScope.requested ? { pathScope } : {}),
    };

    // ask_user bridge state — declared early so the messageBus subscriber
    // (set up before LegacyAgentSession construction below) can push into it.
    type PendingUserInput = { req: UserInputRequest; correlationId: string };
    const pendingUserInputs: PendingUserInput[] = [];
    let userInputWaker: (() => void) | null = null;

    try {
      const geminiConfig = new GeminiConfig(geminiConfigParams);

      await geminiConfig.initialize();
      await geminiConfig.refreshAuth(AuthType.USE_GEMINI, apiKey);

      // Locate prior session file using the SDK's own project-identifier mapping
      // (~/.gemini/projects.json → slug-based temp dir). This must run after
      // geminiConfig.initialize() which populates storage.projectIdentifier.
      let resumedSessionData:
        | { conversation: { messages: Array<{ type: string; content: unknown }> }; filePath: string }
        | undefined;
      if (params.resumeSessionId) {
        const { join } = await import('node:path');
        const { readdir, readFile } = await import('node:fs/promises');
        const chatsDir = join(geminiConfig.storage.getProjectTempDir(), 'chats');
        const shortId = params.resumeSessionId.slice(0, 8);
        try {
          const files = await readdir(chatsDir);
          const match = files.find((f) => f.startsWith('session-') && f.endsWith(`-${shortId}.json`));
          if (match) {
            const filePath = join(chatsDir, match);
            const record = JSON.parse(await readFile(filePath, 'utf8'));
            resumedSessionData = { conversation: record, filePath };
          } else {
            yield {
              type: 'warning',
              message: `gemini: no prior session file for ${shortId} — starting fresh`,
            };
          }
        } catch (err) {
          // No prior session directory, unreadable file, or malformed JSON — start fresh.
          yield {
            type: 'warning',
            message: `gemini: could not read prior session (${err instanceof Error ? err.message : String(err)}) — starting fresh`,
          };
        }
      }

      const client = new GeminiClient(geminiConfig);
      // Avoid calling client.initialize() when resuming — initialize() calls
      // startChat() without resumedSessionData, which overwrites the existing
      // session file on disk (SDK's filename uses minute-precision timestamp +
      // shortId, so same-minute turns collide). resumeChat() alone sets up the
      // chat state and points ChatRecordingService at the existing file.
      if (resumedSessionData) {
        const history = resumedSessionData.conversation.messages
          .filter((m) => m.type === 'user' || m.type === 'gemini')
          .map((m) => ({
            role: m.type === 'gemini' ? 'model' : 'user',
            parts: Array.isArray(m.content) ? (m.content as unknown[]) : [m.content],
          }));
        await client.resumeChat(history, resumedSessionData);
      } else {
        await client.initialize();
      }

      // ask_user uses gemini-cli's internal scheduler flow, NOT
      // getMessageBusDecision: ask_user.shouldConfirmExecute returns details
      // directly to resolveConfirmation, which generates a fresh correlationId,
      // updates state to AwaitingApproval (firing a TOOL_CALLS_UPDATE message
      // with the snapshot — including correlationId + confirmationDetails),
      // and waits on messageBus for a TOOL_CONFIRMATION_RESPONSE with that
      // correlationId. The CLI normally publishes that response from its UI.
      // We don't have a UI, so we listen on TOOL_CALLS_UPDATE for ask_user
      // confirmations awaiting approval, run onUserInput, then publish the
      // response (in the main loop below). Subscribing before
      // LegacyAgentSession constructs is required because the scheduler — and
      // its emitUpdate calls — live inside the session.
      // Note: requires approvalMode='default' (set above when onUserInput is
      // provided) so the policy engine returns ASK_USER for ask_user; in
      // 'yolo' the policy auto-allows and the confirmation flow is skipped
      // entirely so no AwaitingApproval state ever fires.
      geminiConfigRef = geminiConfig as unknown as {
        messageBus?: {
          subscribe(type: string, listener: (msg: Record<string, unknown>) => void): void;
          publish(msg: Record<string, unknown>): Promise<void>;
        };
      };
      if (params.onUserInput && MessageBusType && ToolConfirmationOutcome && geminiConfigRef.messageBus) {
        const bus = geminiConfigRef.messageBus;
        const handledCorrelationIds = new Set<string>();
        bus.subscribe(MessageBusType.TOOL_CALLS_UPDATE, (rawMsg) => {
          const m = rawMsg as {
            toolCalls?: Array<{
              status?: string;
              correlationId?: string;
              confirmationDetails?: { type?: string; questions?: Array<Record<string, unknown>> };
            }>;
          };
          if (!m.toolCalls) return;
          for (const call of m.toolCalls) {
            if (call.status !== 'awaiting_approval') continue;
            if (!call.correlationId) continue;
            const details = call.confirmationDetails;
            if (!details || details.type !== 'ask_user') continue;
            if (handledCorrelationIds.has(call.correlationId)) continue;
            handledCorrelationIds.add(call.correlationId);
            const correlationId = call.correlationId;
            const rawQuestions = Array.isArray(details.questions) ? details.questions : [];
            const questions: UserInputQuestion[] = rawQuestions.map((q) => {
              const qType = q.type as 'choice' | 'text' | 'yesno' | undefined;
              if (qType === 'yesno') {
                return {
                  question: q.question as string,
                  header: q.header as string | undefined,
                  options: [{ label: 'Yes' }, { label: 'No' }],
                  allowCustom: true,
                  placeholder: q.placeholder as string | undefined,
                };
              }
              if (qType === 'text') {
                return {
                  question: q.question as string,
                  header: q.header as string | undefined,
                  options: [],
                  allowCustom: true,
                  placeholder: q.placeholder as string | undefined,
                };
              }
              // choice (default)
              const opts = Array.isArray(q.options) ? (q.options as Array<Record<string, unknown>>) : [];
              return {
                question: q.question as string,
                header: q.header as string | undefined,
                options: opts.map((o) => ({
                  label: o.label as string,
                  description: o.description as string | undefined,
                })),
                multiSelect: q.multiSelect as boolean | undefined,
                allowCustom: q.allowCustom as boolean | undefined,
                placeholder: q.placeholder as string | undefined,
              };
            });
            const req: UserInputRequest = {
              requestId: correlationId,
              source: 'model-tool',
              origin: 'gemini',
              questions,
              native: call,
            };
            pendingUserInputs.push({ req, correlationId });
            userInputWaker?.();
            userInputWaker = null;
          }
        });
      }

      session = new LegacyAgentSession({ config: geminiConfig, client });
      this.abortFn = () => session.abort();
    } catch (err) {
      await materialized?.cleanup().catch(() => {});
      yield {
        type: 'error',
        error: new AdapterInitError('gemini', err instanceof Error ? err : new Error(String(err))),
        phase: 'init',
      };
      return;
    }

    const rawMessages: NormalizedMessage[] = [];
    let totalUsage: UsageStats = { inputTokens: 0, outputTokens: 0 };

    // Timeout handling
    let timedOut = false;
    // Not a plain reset: a stop that landed during init must still count.
    this.aborted = runAbort.signal.aborted;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    if (params.timeoutMs) {
      timeoutId = setTimeout(() => {
        timedOut = true;
        this.stopRun();
      }, params.timeoutMs);
    }
    // The idle clock (M01): advances only while nothing is outstanding; expiry stops
    // the run down the same path as the backstop.
    idle.clock = createIdleClock({
      idleMs: params.idleTimeoutMs,
      onExpire: () => {
        idle.expired = true;
        this.stopRun();
      },
    });
    // The per-unit caps (toolCallTimeoutMs, subagentTimeoutMs): expiry stops the run
    // down the same path; flushOpenSubagents() closes open threads before the error.
    // Subagent lifecycle is synthesized from threadId here, so the subagent cap is
    // worth exactly what that synthesis is worth.
    idle.caps = createRunCaps({
      toolCallMs: params.toolCallTimeoutMs,
      subagentMs: params.subagentTimeoutMs,
      onExpire: (expiry) => {
        // A run already stopping keeps the reason it is stopping for.
        if (runAbort.signal.aborted) return;
        idle.capExpired = expiry;
        this.stopRun();
      },
    });
    const terminalError = () =>
      timedOut
        ? new AdapterTimeoutError('gemini', params.timeoutMs!)
        : idle.expired
          ? new AdapterIdleTimeoutError('gemini', params.idleTimeoutMs!)
          : idle.capExpired
            ? capExpiryError('gemini', idle.capExpired, params)
            : new AdapterAbortError('gemini');

    // Track subagent state via threadId
    const activeSubagents = new Set<string>();
    // At most ONE peer-SDK drift warning per run, however many unrecognized subagent
    // end reasons arrive during it — `mapSubagentStatus` reports the drift, the caller
    // owns the dedup.
    let unknownSubagentStatusWarned = false;
    /**
     * Close every subagent thread this run still has open (M06). A run-level
     * termination — `abort()` or `timeoutMs` — must not leave a `subagent_started`
     * without its counterpart, or a consumer pairing them live waits forever.
     *
     * A backstop, not the normal path: the `agent_end` handler below deletes a thread
     * from the set as it reports it, so a thread that already got its own completion is
     * absent here. That is what keeps "at most one `subagent_completed` per
     * `subagent_started`" true — the set the settle path empties is the set this walks.
     *
     * It reports on the ADAPTER'S TRACKING: this run stopped tracking that thread, not
     * that the helper agent's own execution ended.
     */
    const flushOpenSubagents = function* (): Generator<UnifiedEvent> {
      // Every caller ends the run: no per-unit cap may fire while the consumer holds
      // a synthesized close and replace the reason the run is actually ending for.
      idle.caps.dispose();
      for (const threadId of [...activeSubagents]) {
        activeSubagents.delete(threadId);
        yield { type: 'subagent_completed', taskId: threadId, status: 'aborted' };
      }
    };

    try {
      // A stop that landed during init reached no session (abortFn was unset or
      // pointed at a previous run's). Never start the turn: once sendStream is
      // pulled, the engine would run it — tools included — with nothing aborting it.
      if (runAbort.signal.aborted) {
        yield { type: 'error', error: terminalError(), phase: 'runtime' };
        return;
      }
      const imageParts = params.images?.length
        ? await buildGeminiImageParts(params.images)
        : [];
      if (runAbort.signal.aborted) {
        yield { type: 'error', error: terminalError(), phase: 'runtime' };
        return;
      }
      const eventStream = session.sendStream({
        message: {
          content: [{ type: 'text', text: params.prompt }, ...imageParts],
        },
      });

      const sdkIterator = eventStream[Symbol.asyncIterator]();
      let pendingNext: Promise<IteratorResult<AgentEvent>> | null = null;

      /**
       * Answer an ask_user confirmation on the TOOL_CONFIRMATION_RESPONSE channel
       * with payload.answers — this is what AskUserTool.shouldConfirmExecute.onConfirm
       * reads. Returns the publish so the normal path can await it; the stop path
       * must not (never await an engine round-trip on teardown).
       */
      const publishAnswer = (correlationId: string, res: UserInputResponse): Promise<void> => {
        const bus = geminiConfigRef?.messageBus;
        if (!bus || !MessageBusType || !ToolConfirmationOutcome) return Promise.resolve();
        const answersMap: Record<string, string> = {};
        if (res.action === 'accept' && res.answers) {
          res.answers.forEach((answer, idx) => {
            answersMap[String(idx)] = answer.join(', ');
          });
        }
        return bus.publish({
          type: MessageBusType.TOOL_CONFIRMATION_RESPONSE,
          correlationId,
          confirmed: res.action === 'accept',
          outcome:
            res.action === 'accept'
              ? ToolConfirmationOutcome.ProceedOnce
              : ToolConfirmationOutcome.Cancel,
          payload: res.action === 'accept' ? { answers: answersMap } : undefined,
        });
      };

      outer: while (true) {
        // Drain pending user-input requests first.
        while (pendingUserInputs.length > 0) {
          const { req, correlationId } = pendingUserInputs.shift()!;
          yield { type: 'user_input_request', request: req };
          let res: UserInputResponse;
          // An unanswered request is outstanding work: the idle clock stops until it
          // is answered.
          const inputKey = `uin:${req.requestId}`;
          idle.clock.begin(inputKey);
          try {
            if (params.onUserInput) {
              // Race the consumer's handler against the stop signal. A host that
              // answers from a UI resolves only when a human replies — which may be
              // never — so awaiting it bare parks the run forever (M13).
              const outcome = await Promise.race([
                // Promise.resolve().then: a handler that throws synchronously or
                // returns a plain value behaves like an async one (as `await` did).
                Promise.resolve()
                  .then(() => params.onUserInput!(req))
                  .then((r) => ({ kind: 'answer' as const, res: r })),
                abortPromise.then(() => ({ kind: 'abort' as const })),
              ]);
              if (outcome.kind === 'abort') {
                // Answer `cancel` so the tool parked on its confirmation settles
                // instead of leaking — this one and everything queued behind it.
                // Fire-and-forget: teardown must not wait on the engine.
                const cancel: UserInputResponse = { action: 'cancel' };
                publishAnswer(correlationId, cancel).catch(() => {});
                for (const p of pendingUserInputs.splice(0)) publishAnswer(p.correlationId, cancel).catch(() => {});
                yield* flushOpenSubagents();
                yield { type: 'error', error: terminalError(), phase: 'runtime' };
                return;
              }
              res = outcome.res;
            } else {
              res = { action: 'decline' };
            }
          } catch (err) {
            res = { action: 'cancel' };
            yield { type: 'error', error: err instanceof Error ? err : new Error(String(err)), phase: 'runtime' };
          } finally {
            idle.clock.end(inputKey);
            idle.caps.inputAnswered(req.requestId);
          }
          await publishAnswer(correlationId, res);
        }

        if (!pendingNext) pendingNext = sdkIterator.next();
        const wake = new Promise<'wake'>((resolve) => {
          userInputWaker = () => resolve('wake');
        });
        // The abort arm matters when the engine goes quiet instead of ending its
        // stream once the run is stopped.
        const winner = await Promise.race([
          pendingNext.then((r) => ({ kind: 'sdk' as const, value: r })),
          wake.then(() => ({ kind: 'wake' as const })),
          abortPromise.then(() => ({ kind: 'abort' as const })),
        ]);
        userInputWaker = null;
        if (winner.kind === 'wake') continue;
        if (winner.kind === 'abort') {
          yield* flushOpenSubagents();
          yield { type: 'error', error: terminalError(), phase: 'runtime' };
          return;
        }
        pendingNext = null;
        if (winner.value.done) break outer;
        const event = winner.value.value;

        switch (event.type) {
          case 'message': {
            const role = event.role as string;
            const content = event.content as Array<Record<string, unknown>>;
            if (!content) break;

            const isSubagent = !!event.threadId;
            const subagentTaskId = event.threadId as string | undefined;

            if (role === 'agent') {
              for (const part of content) {
                if (part.type === 'thought') {
                  // Gemini emits each thought as a complete summary (not a token delta),
                  // so each event must start a new block instead of concatenating.
                  yield { type: 'thinking', text: part.thought as string, isSubagent, replace: true, subagentTaskId };
                } else if (part.type === 'text') {
                  yield { type: 'text_delta', text: part.text as string, isSubagent, subagentTaskId };
                }
              }

              const normalized: NormalizedMessage = {
                role: 'assistant',
                content: contentPartsToBlocks(content),
                timestamp: event.timestamp,
                subagentTaskId: event.threadId,
                native: event,
              };
              rawMessages.push(normalized);
              yield { type: 'assistant_message', message: normalized };
            }
            break;
          }

          case 'tool_request': {
            const isSubagent = !!event.threadId;
            const subagentTaskId = event.threadId as string | undefined;
            yield {
              type: 'tool_use',
              toolName: event.name as string,
              toolUseId: event.requestId as string,
              input: event.args as unknown,
              isSubagent,
              subagentTaskId,
            };

            // Synthesize subagent_started from tool_request with threadId
            if (event.threadId && !activeSubagents.has(event.threadId)) {
              activeSubagents.add(event.threadId);
              // The delegating parent call is not named by the engine (the
              // synthesized toolUseId below is the thread's first INNER call), so the
              // tool cap is lifted from every parent-level call in flight.
              idle.caps.delegationOpened();
              yield {
                type: 'subagent_started',
                taskId: event.threadId,
                description: event.name as string,
                toolUseId: event.requestId as string,
              };
            }
            break;
          }

          case 'tool_response': {
            const content = event.content as Array<Record<string, unknown>> | undefined;
            const summary = content
              ?.filter((p) => p.type === 'text')
              .map((p) => p.text as string)
              .join('\n') ?? '';
            const isSubagent = !!event.threadId;
            const subagentTaskId = event.threadId as string | undefined;
            yield {
              type: 'tool_result',
              toolUseId: event.requestId as string,
              summary,
              isSubagent,
              isError: event.isError as boolean | undefined,
              subagentTaskId,
            };
            break;
          }

          case 'tool_update': {
            // Synthesize subagent_progress from tool_update with threadId
            if (event.threadId && activeSubagents.has(event.threadId)) {
              yield {
                type: 'subagent_progress',
                taskId: event.threadId,
                description: (event.status as string) ?? '',
                lastToolName: event.name as string | undefined,
              };
            }
            break;
          }

          case 'usage': {
            totalUsage = {
              inputTokens: totalUsage.inputTokens + ((event.inputTokens as number) ?? 0),
              outputTokens: totalUsage.outputTokens + ((event.outputTokens as number) ?? 0),
            };
            break;
          }

          case 'agent_end': {
            // Synthesize subagent_completed if this is a subagent thread ending
            if (event.threadId && activeSubagents.has(event.threadId)) {
              // A stream that ends for `elicitation` is SUSPENDED, not finished: the
              // SDK hands back `elicitationIds` and resumes the same thread once an
              // `elicitation_response` arrives. Closing the bracket here would risk a
              // SECOND `subagent_completed` for this taskId when the resumed stream
              // really ends, and M06 allows at most one. So emit nothing and leave the
              // taskId OPEN — the resumed terminal event closes it, or, if the run dies
              // first, `flushOpenSubagents()` closes it as `'aborted'`. Note the
              // `activeSubagents.delete` below is deliberately not reached on this path.
              if (event.reason === 'elicitation') break;

              activeSubagents.delete(event.threadId);
              // MAP by reason, never collapse, and never by hand: the SDK's
              // `StreamEndReason` is far wider than the four unified literals, so the
              // declared table (SDK_STREAM_END_STATUS_MAP) plus `mapSubagentStatus`'s
              // backstop is what keeps an unrecognized reason from being reported as
              // `'completed'` — claiming success is the one error a consumer would act
              // on irreversibly, and it is undetectable downstream.
              const mapped = mapSubagentStatus(event.reason, SDK_STREAM_END_STATUS_MAP);
              if (mapped.warn && !unknownSubagentStatusWarned) {
                // DRIFT, not degradation: a status arrived that nothing in the pinned
                // SDK range declares. One warning per run, however many arrive.
                unknownSubagentStatusWarned = true;
                yield {
                  type: 'warning',
                  message:
                    `gemini reported an unrecognized subagent end reason ` +
                    `${JSON.stringify(event.reason)}; reported as '${mapped.status}'. ` +
                    `This is peer-SDK drift — the pinned range never declared it.`,
                };
              }
              yield {
                type: 'subagent_completed',
                taskId: event.threadId,
                status: mapped.status,
              };
              break;
            }

            const endReason = event.reason as string | undefined;
            if (endReason === 'aborted') {
              yield* flushOpenSubagents();
              yield {
                type: 'error',
                error: terminalError(),
                phase: 'runtime',
              };
              return;
            }

            const output = rawMessages
              .filter((m) => m.role === 'assistant')
              .flatMap((m) => m.content.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text))
              .join('\n');

            // Fallback: Gemini 2.5 with implicit thinking sometimes omits candidatesTokenCount,
            // so outputTokens comes through as 0. Estimate from produced text length (~4 chars/token).
            if (totalUsage.outputTokens === 0) {
              const outputChars = rawMessages
                .filter((m) => m.role === 'assistant')
                .flatMap((m) => m.content.filter((c) => c.type === 'text' || c.type === 'thinking'))
                .reduce((sum, c) => sum + ((c as { text?: string }).text?.length ?? 0), 0);
              if (outputChars > 0) {
                totalUsage = { ...totalUsage, outputTokens: Math.max(1, Math.round(outputChars / 4)) };
              }
            }

            // The run ends on this `result`, so a thread whose own `agent_end` never
            // arrived can no longer be closed by anything downstream. Same obligation as
            // the abort branch above, on the ordinary path.
            yield* flushOpenSubagents();
            yield {
              type: 'result',
              output,
              rawMessages,
              usage: totalUsage,
              contextSize: totalUsage.inputTokens + totalUsage.outputTokens,
              sessionId: effectiveSessionId,
            };
            break;
          }

          case 'error': {
            const fatal = event.fatal as boolean;
            // Only a FATAL error ends the run — and then the flush belongs before it,
            // never after. A non-fatal one is just an event; the run keeps producing and
            // the threads keep their chance to close themselves.
            if (fatal) yield* flushOpenSubagents();
            yield { type: 'error', error: new Error((event.message as string) ?? 'Gemini error'), phase: 'runtime' };
            if (fatal) return;
            break;
          }

          default:
            // initialize, session_update, agent_start, elicitation_*, custom — ignored
            break;
        }
      }

      // The event stream ended without an `agent_end` of its own — a backstop for the
      // same reason the branches above flush: once this generator returns, nothing can
      // close an open pair.
      yield* flushOpenSubagents();
    } catch (err) {
      if (this.aborted) {
        yield* flushOpenSubagents();
        yield { type: 'error', error: terminalError(), phase: 'runtime' };
        return;
      }
      yield* flushOpenSubagents();
      yield { type: 'error', error: err instanceof Error ? err : new Error(String(err)), phase: 'runtime' };
    } finally {
      clearTimeout(timeoutId);
      await materialized?.cleanup().catch((err) =>
        console.warn('[agent-adapters] gemini skill cleanup failed', err),
      );
    }
  }
}
