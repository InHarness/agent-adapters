// OpenCode adapter — multi-provider via OpenRouter, SSE-based streaming
// SDK: @opencode-ai/sdk
// Auth: OPENROUTER_API_KEY env var
// Requires: opencode CLI in PATH

// SDK is an optional peer dependency — import only types at the top level
// (erased at compile time) and load the runtime values lazily inside execute().
import type { OpencodeClient } from '@opencode-ai/sdk';
import type {
  RuntimeAdapter,
  RuntimeExecuteParams,
  UnifiedEvent,
  NormalizedMessage,
  ContentBlock,
  UsageStats,
  TodoItem,
  UserInputRequest,
  UserInputResponse,
  UserInputQuestion,
  ImageInput,
} from '../types.js';
import { AdapterInitError, AdapterTimeoutError, AdapterIdleTimeoutError, AdapterAbortError } from '../types.js';
import { createIdleClock, createIdleHandle, observeIdle, type IdleHandle } from '../idle-clock.js';
import { createRunCaps, capExpiryError } from '../run-caps.js';
import { resolveModel } from '../models.js';
import { redactByOrigin, type OriginEntry } from '../redact.js';
import { checkPeerSdkVersion } from '../sdk-version.js';
import { materializeSkills, type MaterializedSkills, type MirroredSkills } from '../skills-tempdir.js';
import { createImageWorkspace, inferMediaType, type ImageWorkspace } from '../images-tempdir.js';
import { probePathScope } from '../path-scope.js';
import {
  checkToolPolicy,
  resolveDeniedGroups,
  isPorousCombination,
  porousCombinationWarning,
} from '../tool-groups.js';
import type { ToolGroup } from '../tool-groups.js';
import { execSync } from 'node:child_process';
import { basename, isAbsolute, resolve as resolvePath } from 'node:path';
import { pathToFileURL } from 'node:url';

type OpencodeFilePart = { type: 'file'; mime: string; filename?: string; url: string };

/**
 * Resolve `params.images` into OpenCode `file` parts. The SDK accepts a `file`
 * part with a `url` (the server runs locally, so `file://` paths resolve), so
 * `url` passes through, a local `file` becomes `file://<abs>`, and `base64` is
 * written to a temp file referenced as `file://…`. `mime` is required on every
 * part — inferred from the source when not supplied. `workspace` materializes
 * base64 lazily and is cleaned up by the caller's finally.
 */
export async function buildOpencodeFileParts(
  images: ImageInput[],
  workspace: ImageWorkspace,
): Promise<OpencodeFilePart[]> {
  const parts: OpencodeFilePart[] = [];
  for (const img of images) {
    if (img.type === 'url') {
      parts.push({ type: 'file', mime: inferMediaType(img.url), url: img.url });
    } else if (img.type === 'file') {
      const abs = isAbsolute(img.path) ? img.path : resolvePath(img.path);
      parts.push({
        type: 'file',
        mime: img.mediaType ?? inferMediaType(abs),
        filename: basename(abs),
        url: pathToFileURL(abs).href,
      });
    } else {
      const path = await workspace.writeBase64(img.data, img.mediaType);
      parts.push({
        type: 'file',
        mime: img.mediaType,
        filename: basename(path),
        url: pathToFileURL(path).href,
      });
    }
  }
  return parts;
}

/** Check if the opencode CLI is available in PATH */
export function isOpencodeAvailable(): boolean {
  try {
    execSync('which opencode', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function getAvailablePort(): number {
  return 49152 + Math.floor(Math.random() * 16383);
}

// --- Adapter ---

// --- Built-in tool gating (M18) ---
//
// OpenCode is the strongest of the four adapters here: `permission` buckets are
// evaluated SERVER-SIDE, so a denied tool is refused before it executes rather
// than merely hidden from the model. The adapter therefore stops asserting a
// blanket allow and derives the buckets from the run's deny-groups, defaulting
// the remainder through the '*' wildcard.
//
// BUCKET NAMES ARE VERIFIED AGAINST THE RUNNING SERVER, and that verification is
// load-bearing: the server's permission schema ends in a catch-all, so an
// unknown or mistyped bucket is ACCEPTED AND SILENTLY IGNORED with no validation
// error. A typo here would not fail — it would quietly enforce nothing. The SDK
// does not bundle the server, so the peer pin, the resolved SDK and the
// installed binary can be three different versions; `hard` strength may only be
// claimed for buckets confirmed against the binary actually running. The names
// below are confirmed against opencode 1.4.6, whose own read-only agent preset
// is `{"*":"deny", grep, glob, list, bash, webfetch, websearch, codesearch,
// read, external_directory}`.
//
// Note the SDK's TypeScript type for `permission` admits only a subset of these
// (edit / bash / webfetch / doom_loop / external_directory), so the derived map
// is cast on the way out. That gap between the typed surface and the server's
// real vocabulary IS the escape surface described above.
const OPENCODE_PERMISSION_BUCKETS: Record<ToolGroup, string[]> = {
  shell: ['bash'],
  // No confirmed bucket covers the native `skill` tool (M18 matrix: NONE). A
  // requested `skills` deny is refused before this table is read; the `skills`
  // a `shell` deny implies writes no bucket and the tool stays offered
  // (degradation rule 1).
  skills: [],
  'file-read': ['read', 'list', 'grep', 'glob', 'codesearch'],
  'file-write': ['edit', 'write', 'patch'],
  web: ['webfetch', 'websearch'],
  // `task` is the server's delegation bucket. See the fold below: a `file-read`
  // deny also denies it on this adapter.
  delegation: ['task'],
  // No member at the pin (M18 L2 `∅`): no permission bucket launches workflows
  // or remote agents, addresses a human UI / the account / notifications / the
  // harness's own modes, moves a local file to or from a path the run does not
  // bound, or reads MCP resources. A deny is accepted, writes no
  // bucket, and the probe reports `soft` with the memberless escape surface.
  // L7 pin-bump audit (A03): every bump of `@opencode-ai/sdk` OR the `opencode`
  // binary checks that no tool or bucket appeared in `orchestration`,
  // `product-surface`, `product-files` or `mcp-resources` — one that did is
  // ungated until this table names it.
  orchestration: [],
  'product-surface': [],
  'product-files': [],
  'mcp-resources': [],
};

/**
 * The effective deny set on opencode. ADAPTER-LOCAL on purpose: denying
 * `file-read` also denies `delegation`, because the server's permission model
 * folds delegation into the read permission — without it a subagent launders
 * exactly the reads the parent just denied. On opencode the groups are therefore
 * not strictly orthogonal. This is NOT lifted into shared logic: generalised, it
 * would cost every plan-mode run its research subagents.
 */
export function opencodeEffectiveDeniedGroups(deniedGroups: readonly ToolGroup[]): ToolGroup[] {
  if (deniedGroups.includes('file-read') && !deniedGroups.includes('delegation')) {
    return [...deniedGroups, 'delegation'];
  }
  return [...deniedGroups];
}

/**
 * Derive the server-side permission map for a run.
 *
 * Returns the pre-M18 blanket allow when nothing is denied, so an ungated run is
 * byte-for-byte what it was before. Otherwise: `'*': 'allow'` as the default,
 * with every bucket of every denied group set to `'deny'`.
 */
export function buildOpencodePermissions(
  deniedGroups: readonly ToolGroup[],
): Record<string, string> {
  if (deniedGroups.length === 0) return { edit: 'allow', bash: 'allow' };
  const permission: Record<string, string> = { '*': 'allow' };
  for (const group of opencodeEffectiveDeniedGroups(deniedGroups)) {
    for (const bucket of OPENCODE_PERMISSION_BUCKETS[group]) permission[bucket] = 'deny';
  }
  return permission;
}

export class OpencodeAdapter implements RuntimeAdapter {
  architecture = 'opencode' as const;
  private abortController: AbortController | null = null;
  private serverClose: (() => void) | null = null;
  /** Populated by factory when a provider is configured. */
  _providerConfig?: Record<string, unknown>;

  abort(): void {
    this.abortController?.abort();
    // abort() alone must kill the spawned server (M13 "no dangling SDK process"),
    // even if the consumer never pulls the stream again to reach the finally.
    this.closeServer();
  }

  /**
   * Shut the spawned OpenCode server down. Idempotent — the handle is cleared
   * before it is invoked, so abort(), the abort-signal listener and the finally can
   * all call it. Fire-and-forget: never await an engine-side round-trip on the
   * teardown path, and a throwing close must not stop teardown.
   */
  private closeServer(): void {
    const close = this.serverClose;
    this.serverClose = null;
    try {
      close?.();
    } catch {
      /* best-effort */
    }
  }

  async *execute(params: RuntimeExecuteParams): AsyncIterable<UnifiedEvent> {
    // The idle clock (M01) is fed every event the session yields.
    const idle = createIdleHandle();
    yield* observeIdle(idle, this.runSession(params, idle));
  }

  private async *runSession(params: RuntimeExecuteParams, idle: IdleHandle): AsyncIterable<UnifiedEvent> {
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    // timeoutMs and idle expiry stop the run by aborting the controller, not via
    // abort(); this makes every stop path kill the server too.
    signal.addEventListener('abort', () => this.closeServer(), { once: true });
    // Settles when this run is aborted (abort(), timeoutMs, idle expiry). Raced
    // against everything the loop can park on — the SSE stream and the consumer's
    // user-input handler — so a stop is enforceable even when the other side never
    // responds (M13). Never rejects.
    const abortPromise = new Promise<'abort'>((resolve) => {
      if (signal.aborted) resolve('abort');
      else signal.addEventListener('abort', () => resolve('abort'), { once: true });
    });

    // Merge provider-resolved config with user-supplied config
    const config = { ...this._providerConfig, ...params.architectureConfig };

    const apiKey = (config.opencode_apiKey as string) ?? process.env.OPENROUTER_API_KEY;
    // An apiKey inherited from the host environment is redacted by origin on the
    // adapter_ready copy (M14), whatever its value prefix; the server keeps it.
    const apiKeyFromEnv = config.opencode_apiKey == null;
    if (!apiKey) {
      yield {
        type: 'error',
        error: new AdapterInitError('opencode', new Error('OPENROUTER_API_KEY env var is required')),
        phase: 'init',
      };
      return;
    }

    // Built-in tool gating (M18). Plan mode is no longer a logged no-op here: it
    // desugars into deny-groups and is now genuinely enforced server-side.
    const policyError = checkToolPolicy(this.architecture, params);
    if (policyError) {
      yield { type: 'error', error: policyError, phase: 'init' };
      return;
    }
    const { groups: deniedGroups } = resolveDeniedGroups(params);

    if (isPorousCombination(deniedGroups)) {
      yield { type: 'warning', message: porousCombinationWarning(this.architecture, deniedGroups) };
    }

    // OpenCode's permission buckets are ask/allow/deny for a whole tool class —
    // there is no per-tool-NAME auto-approval primitive to map this onto.
    if (params.autoApproveTools?.length) {
      yield {
        type: 'warning',
        message:
          'opencode adapter: autoApproveTools is not supported — OpenCode permissions are per tool ' +
          'CLASS (bucket), not per tool name. The field is ignored; it only ever auto-approved, so ' +
          'nothing is left unrestricted by dropping it.',
      };
    }

    // OpenCode has a native markdown-based agent concept, but the SDK exposes no
    // way to define subagents programmatically per-call — surface once so callers
    // know the field is ignored. Potential future support via OpenCode agent config.
    if (params.subagents?.length) {
      yield {
        type: 'warning',
        message:
          'opencode adapter: subagents are not supported — the OpenCode SDK has no per-call subagent definition mechanism. The `subagents` field is ignored.',
      };
    }

    // Filesystem path scoping is not supported — the OpenCode SDK exposes no path
    // sandbox primitive. Surface once and run UNSCOPED (no silent pretense of a
    // sandbox); never throw for "unsupported".
    const pathScope = probePathScope('opencode', params);
    if (pathScope.requested) {
      yield {
        type: 'warning',
        message:
          'opencode adapter: allowedPaths/disallowedPaths are not supported — the OpenCode SDK has no filesystem path sandbox. The run proceeds UNSCOPED.',
      };
    }

    // Resolve model alias to full ID before splitting into provider/model
    const resolvedModel = resolveModel(this.architecture, params.model);

    // Provider ID and model can be overridden by provider config (e.g. MiniMax uses 'anthropic' provider).
    // When an override is set, the full resolved model is the modelID — the provider config key is
    // independent of the model namespace. OpenRouter is the canonical example: providerID='openrouter'
    // routes to the openrouter `provider:` config, while the API model is the full slug like
    // 'anthropic/claude-sonnet-4'. Stripping the prefix would mangle OpenRouter slugs.
    const overrideProviderID = config.opencode_providerID as string | undefined;
    let providerID: string;
    let modelID: string;
    if (overrideProviderID) {
      providerID = overrideProviderID;
      modelID = resolvedModel;
    } else {
      const modelParts = resolvedModel.split('/');
      if (modelParts.length > 1) {
        providerID = modelParts[0];
        modelID = modelParts.slice(1).join('/');
      } else {
        providerID = 'openrouter';
        modelID = resolvedModel;
      }
    }

    const port = getAvailablePort();

    // Build MCP config from params — OpenCode only supports stdio-based servers.
    // Each server's env is consumer-supplied, so its values are redacted by
    // origin on the adapter_ready copy (M14); the config handed to the server
    // keeps them.
    const mcpConfig: Record<string, unknown> = {};
    const sdkConfigOrigins: OriginEntry[] = [];
    if (params.mcpServers) {
      for (const [name, serverConfig] of Object.entries(params.mcpServers)) {
        if (serverConfig.type && serverConfig.type !== 'stdio') {
          // SSE, HTTP, and SDK server types are not supported by OpenCode
          continue;
        }
        const stdioConfig = serverConfig as { command: string; args?: string[]; env?: Record<string, string> };
        mcpConfig[name] = {
          command: stdioConfig.command,
          args: stdioConfig.args,
          env: stdioConfig.env,
        };
        sdkConfigOrigins.push({ path: ['config', 'mcp', name, 'env'], origin: 'mcp_env' });
      }
    }

    // Materialize inline skills BEFORE the server starts so opencode's first
    // skill scan picks them up. OpenCode has no server-level cwd override
    // (ServerOptions only takes hostname/port/signal/timeout/config), and the
    // server + v2 client both key by per-request `directory: cwd`. So we
    // mirror into <cwd>/.opencode/skills/agent-adapters-<uuid>-<slug>/SKILL.md
    // and remove only what we wrote in the finally below.
    const userCwd = params.cwd ?? process.cwd();
    let materialized: MaterializedSkills | undefined;
    let mirrored: MirroredSkills | undefined;
    if (params.skills?.length) {
      try {
        materialized = await materializeSkills(params.skills);
        mirrored = await materialized.mirrorTo(userCwd, '.opencode/skills');
      } catch (err) {
        await materialized?.cleanup().catch(() => {});
        yield { type: 'error', error: new AdapterInitError('opencode', err), phase: 'init' };
        return;
      }
    }

    let createOpencode: typeof import('@opencode-ai/sdk').createOpencode;
    let createOpencodeClientV2: typeof import('@opencode-ai/sdk/v2/client').createOpencodeClient;
    try {
      ({ createOpencode } = await import('@opencode-ai/sdk'));
      ({ createOpencodeClient: createOpencodeClientV2 } = await import('@opencode-ai/sdk/v2/client'));
      const versionCheck = checkPeerSdkVersion('@opencode-ai/sdk');
      if (versionCheck.status === 'mismatch') {
        await mirrored?.cleanupMirror().catch(() => {});
        await materialized?.cleanup().catch(() => {});
        yield {
          type: 'error',
          error: new AdapterInitError('opencode', new Error(versionCheck.message)),
          phase: 'init',
        };
        return;
      }
      if (versionCheck.status === 'undeterminable') {
        yield { type: 'warning', message: versionCheck.message! };
      }
    } catch (err) {
      await mirrored?.cleanupMirror().catch(() => {});
      await materialized?.cleanup().catch(() => {});
      yield { type: 'error', error: new AdapterInitError('opencode', err), phase: 'init' };
      return;
    }

    let client: OpencodeClient;
    try {
      // Build provider entry — may include baseURL for custom backends
      const providerEntry: Record<string, unknown> = { api: apiKey };
      if (config.opencode_baseUrl) {
        providerEntry.baseURL = config.opencode_baseUrl as string;
      }

      // Model string: use override from provider config or derive from params
      const modelString = (config.opencode_model as string) ?? `${providerID}/${modelID}`;

      const opencodeConfig: Record<string, unknown> = {
        provider: {
          [providerID]: providerEntry,
        },
        agent: {
          build: {
            model: modelString,
            temperature: config.opencode_temperature as number | undefined,
            top_p: config.opencode_topP as number | undefined,
            // Cast: the SDK's typed `permission` shape admits only a subset of
            // the buckets the server actually consumes (see the table above).
            permission: buildOpencodePermissions(deniedGroups) as Record<string, 'ask' | 'allow' | 'deny'>,
          },
        },
      };

      if (Object.keys(mcpConfig).length > 0) {
        opencodeConfig.mcp = mcpConfig;
      }

      if (apiKeyFromEnv) {
        sdkConfigOrigins.push({ path: ['config', 'provider', providerID, 'api'], origin: 'host_env' });
      }

      yield {
        type: 'adapter_ready',
        adapter: 'opencode',
        sdkConfig: redactByOrigin({ port, config: opencodeConfig }, sdkConfigOrigins),
        ...(pathScope.requested ? { pathScope } : {}),
      };

      const result = await createOpencode({
        signal,
        port,
        config: opencodeConfig,
      });
      client = result.client;
      this.serverClose = result.server.close;
      // An abort that landed while the server was starting found no handle to close.
      if (signal.aborted) this.closeServer();
    } catch (err) {
      await mirrored?.cleanupMirror().catch(() => {});
      await materialized?.cleanup().catch(() => {});
      yield { type: 'error', error: new AdapterInitError('opencode', err), phase: 'init' };
      return;
    }

    const rawMessages: NormalizedMessage[] = [];
    let totalUsage: UsageStats = { inputTokens: 0, outputTokens: 0 };
    let sessionId: string | undefined;
    let lastTodoSnapshot: TodoItem[] | undefined;

    // v2 client for the question API (reply/reject). v2 SDK is additive over v1 —
    // both clients talk to the same server on the same port.
    type PendingUserInput = {
      req: UserInputRequest;
      resolve: (res: UserInputResponse) => void;
    };
    const pendingUserInputs: PendingUserInput[] = [];
    // Meta events (warnings/errors) surfaced from background tasks like the v2
    // question subscription IIFE, which cannot yield directly. The main loop
    // drains this alongside pendingUserInputs.
    const pendingMetaEvents: UnifiedEvent[] = [];
    let userInputWaker: (() => void) | null = null;
    let v2Client: ReturnType<typeof createOpencodeClientV2> | undefined;
    let v2SubscriptionCancel: (() => void) | undefined;

    const maybeInitV2 = () => {
      if (!params.onUserInput || v2Client) return;
      v2Client = createOpencodeClientV2({ baseUrl: `http://127.0.0.1:${port}` } as unknown as Parameters<typeof createOpencodeClientV2>[0]);
      const cwd = params.cwd ?? process.cwd();
      // Parallel SSE subscription just for question events. Pushes pending entries
      // into the queue and wakes the main loop. Swallow errors — question flow is
      // an optional enhancement; the main v1 stream is authoritative.
      (async () => {
        try {
          const sub = await v2Client!.event.subscribe({ directory: cwd });
          v2SubscriptionCancel = () => {
            try {
              (sub as { stream?: { cancel?: () => void } }).stream?.cancel?.();
            } catch {
              /* noop */
            }
          };
          const stream = (sub as { stream?: AsyncIterable<unknown> }).stream;
          if (!stream) return;
          for await (const evt of stream) {
            if (signal.aborted) return;
            const e = evt as { type?: string; properties?: Record<string, unknown> };
            if (e.type !== 'question.asked') continue;
            const props = e.properties as {
              id: string;
              sessionID: string;
              questions: Array<{
                question: string;
                header?: string;
                options: Array<{ label: string; description: string }>;
                multiple?: boolean;
                custom?: boolean;
              }>;
              tool?: { messageID: string; callID: string };
            };
            if (sessionId && props.sessionID && props.sessionID !== sessionId) continue;
            const questions: UserInputQuestion[] = props.questions.map((q) => ({
              question: q.question,
              header: q.header,
              options: q.options.map((o) => ({ label: o.label, description: o.description })),
              multiSelect: q.multiple,
              allowCustom: q.custom,
            }));
            const req: UserInputRequest = {
              requestId: props.id,
              source: 'model-tool',
              origin: 'opencode',
              questions,
              native: props,
            };
            await new Promise<UserInputResponse>((resolve) => {
              pendingUserInputs.push({ req, resolve });
              userInputWaker?.();
              userInputWaker = null;
            }).then(async (res) => {
              if (!v2Client) return;
              try {
                if (res.action === 'accept' && res.answers) {
                  await v2Client.question.reply({ requestID: props.id, directory: cwd, answers: res.answers });
                } else {
                  await v2Client.question.reject({ requestID: props.id, directory: cwd });
                }
              } catch {
                /* best-effort */
              }
            });
          }
        } catch (err) {
          // SSE setup or iteration failed. The main v1 stream is authoritative,
          // so we don't error out the run — but we surface a warning so the
          // user-input feature's absence isn't invisible.
          pendingMetaEvents.push({
            type: 'warning',
            message: `opencode: v2 question subscription failed (${err instanceof Error ? err.message : String(err)}) — user-input flow disabled for this session`,
          });
          userInputWaker?.();
          userInputWaker = null;
        }
      })();
    };
    maybeInitV2();

    // Lazy temp dir for materializing base64 images into local files the OpenCode
    // server can read as file:// urls. Created on first write; removed in finally.
    const imageWorkspace = createImageWorkspace();

    // Timeout handling
    let timedOut = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    if (params.timeoutMs) {
      timeoutId = setTimeout(() => {
        timedOut = true;
        this.abortController?.abort();
      }, params.timeoutMs);
    }
    // The idle clock (M01): advances only while nothing is outstanding; expiry stops
    // the run down the same path as the backstop.
    idle.clock = createIdleClock({
      idleMs: params.idleTimeoutMs,
      onExpire: () => {
        idle.expired = true;
        this.abortController?.abort();
      },
    });
    // The per-unit caps (toolCallTimeoutMs, subagentTimeoutMs): expiry stops the run
    // down the same path; flushOpenSubagent() closes the subagent before the error.
    idle.caps = createRunCaps({
      toolCallMs: params.toolCallTimeoutMs,
      subagentMs: params.subagentTimeoutMs,
      onExpire: (expiry) => {
        // A run already stopping keeps the reason it is stopping for.
        if (signal.aborted) return;
        idle.capExpired = expiry;
        this.abortController?.abort();
      },
    });
    const terminalError = () =>
      timedOut
        ? new AdapterTimeoutError('opencode', params.timeoutMs!)
        : idle.expired
          ? new AdapterIdleTimeoutError('opencode', params.idleTimeoutMs!)
          : idle.capExpired
            ? capExpiryError('opencode', idle.capExpired, params)
            : new AdapterAbortError('opencode');

    // OpenCode's SSE does not attach a task/call ID to text/reasoning deltas.
    // We correlate by ordering: deltas observed between a task tool's
    // running → completed/error window are attributed to that task.
    // Assumes chronological SSE delivery and a single active subagent
    // (OpenCode doesn't ship nested tasks today — if it ever does, this
    // must become a stack).
    let activeSubagentTaskId: string | undefined;
    /** Tool parts already reported as running (callIds are unique per run). */
    const startedCallIds = new Set<string>();
    /**
     * Close the subagent this run still has open (M06). AT MOST ONE event, by
     * construction, not by omission: attribution here is ordering-based under a
     * single-active assumption (see the comment above), so a nested or concurrent
     * `task` was never opened as its own tracked pair and there is nothing to close
     * for it — claiming otherwise would invent a lifecycle the adapter never tracked.
     *
     * The two normal settle paths below (`completed` / `error`) clear the tracker as
     * they report, so a subagent that already got its own completion is absent here:
     * that is what keeps "at most one `subagent_completed` per `subagent_started`"
     * true on the abort path.
     */
    const flushOpenSubagent = function* (): Generator<UnifiedEvent> {
      // Every caller ends the run: no per-unit cap may fire while the consumer holds
      // a synthesized close and replace the reason the run is actually ending for.
      idle.caps.dispose();
      if (activeSubagentTaskId === undefined) return;
      const taskId = activeSubagentTaskId;
      activeSubagentTaskId = undefined;
      yield { type: 'subagent_completed', taskId, status: 'aborted' };
    };

    try {
      // 1. Create or resume session
      const cwd = params.cwd ?? process.cwd();
      let session: { id?: string } | undefined;
      if (params.resumeSessionId) {
        const got = await client.session.get({
          path: { id: params.resumeSessionId },
          query: { directory: cwd },
        });
        session = (got as { data?: { id?: string } }).data;
        if (!session?.id) {
          yield {
            type: 'error',
            error: new AdapterInitError(
              'opencode',
              new Error(`OpenCode session not found: ${params.resumeSessionId}`),
            ),
            phase: 'init',
          };
          return;
        }
      } else {
        const sessionResult = await client.session.create({
          query: { directory: cwd },
        });
        session = (sessionResult as { data?: { id?: string } }).data;
      }
      sessionId = session?.id;

      if (!sessionId) {
        yield { type: 'error', error: new Error('Failed to create OpenCode session'), phase: 'runtime' };
        return;
      }

      // 2. Subscribe to events BEFORE promptAsync (critical — race condition)
      const sseResult = await client.event.subscribe({
        query: { directory: cwd },
      });

      // 3. Send prompt
      const imageParts = params.images?.length
        ? await buildOpencodeFileParts(params.images, imageWorkspace)
        : [];
      await client.session.promptAsync({
        path: { id: sessionId },
        body: {
          system: params.systemPrompt,
          model: { providerID, modelID },
          parts: [{ type: 'text', text: params.prompt }, ...imageParts],
        },
      });

      // 4. Consume SSE events
      if (!sseResult.stream) {
        yield { type: 'error', error: new Error('SSE stream not available'), phase: 'runtime' };
        return;
      }

      const currentBlocks: ContentBlock[] = [];
      let lastMessageId: string | undefined;
      const messageRoleById = new Map<string, 'user' | 'assistant'>();

      const v1Iterator = sseResult.stream[Symbol.asyncIterator]();
      let pendingNext: Promise<IteratorResult<unknown>> | null = null;

      outer: while (true) {
        // Drain meta events (warnings/errors from background tasks) first.
        while (pendingMetaEvents.length > 0) {
          yield pendingMetaEvents.shift()!;
        }
        // Drain pending user-input requests before consuming the next v1 event.
        while (pendingUserInputs.length > 0) {
          const { req, resolve } = pendingUserInputs.shift()!;
          yield { type: 'user_input_request', request: req };
          if (!params.onUserInput) {
            resolve({ action: 'decline' });
            idle.clock.end(`uin:${req.requestId}`);
            idle.caps.inputAnswered(req.requestId);
            continue;
          }
          // An unanswered request is outstanding work: the idle clock stops until it
          // is answered.
          const inputKey = `uin:${req.requestId}`;
          idle.clock.begin(inputKey);
          try {
            // Race the consumer's handler against abort. A host that answers from a
            // UI resolves only when a human replies — which may be never — so awaiting
            // it bare parks the run, and the server it spawned, forever (M13).
            // Promise.resolve().then: a handler that throws synchronously or
            // returns a plain value behaves like an async one (as `await` did).
            const outcome = await Promise.race([
              Promise.resolve()
                .then(() => params.onUserInput!(req))
                .then((res) => ({ kind: 'answer' as const, res })),
              abortPromise.then(() => ({ kind: 'abort' as const })),
            ]);
            if (outcome.kind === 'abort') {
              // Answer `cancel` so the question subscription's promise settles (it
              // rejects the question best-effort, unawaited here), and everything
              // still queued behind it too.
              resolve({ action: 'cancel' });
              for (const p of pendingUserInputs.splice(0)) p.resolve({ action: 'cancel' });
              yield* flushOpenSubagent();
              yield { type: 'error', error: terminalError(), phase: 'runtime' };
              return;
            }
            resolve(outcome.res);
          } catch (err) {
            resolve({ action: 'cancel' });
            yield { type: 'error', error: err instanceof Error ? err : new Error(String(err)), phase: 'runtime' };
          } finally {
            idle.clock.end(inputKey);
            idle.caps.inputAnswered(req.requestId);
          }
        }

        if (!pendingNext) pendingNext = v1Iterator.next();
        const wake = new Promise<'wake'>((resolve) => {
          userInputWaker = () => resolve('wake');
        });
        // The abort arm matters when the SSE stream goes quiet instead of ending
        // once the run is stopped.
        const winner = await Promise.race([
          pendingNext.then((r) => ({ kind: 'sdk' as const, value: r })),
          wake.then(() => ({ kind: 'wake' as const })),
          abortPromise.then(() => ({ kind: 'abort' as const })),
        ]);
        userInputWaker = null;
        if (winner.kind === 'wake') continue;
        if (winner.kind === 'abort') {
          yield* flushOpenSubagent();
          yield { type: 'error', error: terminalError(), phase: 'runtime' };
          return;
        }
        pendingNext = null;
        // Checked before `done`: stopping the run kills the server, and an SSE stream
        // that then ends cleanly instead of throwing would otherwise fall through to
        // the ordinary "stream ended" exit — no result and no error for a run that a
        // timeout, an idle expiry or abort() ended.
        if (signal.aborted) {
          yield* flushOpenSubagent();
          yield { type: 'error', error: terminalError(), phase: 'runtime' };
          return;
        }
        if (winner.value.done) break outer;
        const event = winner.value.value;

        const evt = event as { type: string; properties?: Record<string, unknown> };

        switch (evt.type) {
          case 'message.updated': {
            const props = evt.properties as { info: { id: string; sessionID: string; role: 'user' | 'assistant' } };
            const info = props.info;
            if (info.sessionID !== sessionId) break;
            messageRoleById.set(info.id, info.role);
            break;
          }
          case 'message.part.updated': {
            const props = evt.properties as { part: Record<string, unknown>; delta?: string };
            const part = props.part;
            const partType = part.type as string;
            const partSessionId = part.sessionID as string;

            if (partSessionId !== sessionId) break;

            const messageId = part.messageID as string;
            if (messageRoleById.get(messageId) === 'user') break;
            if (messageId !== lastMessageId) {
              if (lastMessageId && currentBlocks.length > 0) {
                const msg: NormalizedMessage = {
                  role: 'assistant',
                  content: [...currentBlocks],
                  timestamp: new Date().toISOString(),
                  native: part,
                };
                rawMessages.push(msg);
                yield { type: 'assistant_message', message: msg };
                currentBlocks.length = 0;
              }
              lastMessageId = messageId;
            }

            if (partType === 'text') {
              const delta = props.delta ?? (part.text as string) ?? '';
              if (delta) {
                yield {
                  type: 'text_delta',
                  text: delta,
                  isSubagent: activeSubagentTaskId != null,
                  subagentTaskId: activeSubagentTaskId,
                };
              }
              const existingIdx = currentBlocks.findIndex(
                (b) => b.type === 'text' && (b as { _partId?: string })._partId === part.id,
              );
              if (existingIdx >= 0) {
                currentBlocks[existingIdx] = { type: 'text', text: part.text as string };
              } else {
                const block = { type: 'text' as const, text: part.text as string };
                Object.defineProperty(block, '_partId', { value: part.id, enumerable: false });
                currentBlocks.push(block);
              }
            } else if (partType === 'reasoning') {
              yield {
                type: 'thinking',
                text: props.delta ?? (part.text as string) ?? '',
                isSubagent: activeSubagentTaskId != null,
                subagentTaskId: activeSubagentTaskId,
              };
              currentBlocks.push({ type: 'thinking', text: part.text as string });
            } else if (partType === 'tool') {
              const state = part.state as Record<string, unknown>;
              const status = state.status as string;
              const toolName = part.tool as string;
              const callId = (part.callID as string) ?? (part.id as string);
              const isSubagent = toolName === 'task';

              // A running part is re-sent on every title/metadata update. Only the
              // FIRST one opens the call: a repeat would duplicate the start pair and
              // re-arm the subagent cap as if it were a heartbeat.
              if (status === 'running' && !startedCallIds.has(callId)) {
                startedCallIds.add(callId);
                if (isSubagent) activeSubagentTaskId = callId;
                yield {
                  type: 'tool_use',
                  toolName: isSubagent ? 'Agent' : toolName,
                  toolUseId: callId,
                  input: (state.input as unknown) ?? {},
                  isSubagent,
                  subagentTaskId: isSubagent ? callId : activeSubagentTaskId,
                };
                if (isSubagent) {
                  yield {
                    type: 'subagent_started',
                    taskId: callId,
                    description: (state.title as string) ?? toolName,
                    toolUseId: callId,
                  };
                }
              } else if (status === 'completed') {
                yield {
                  type: 'tool_result',
                  toolUseId: callId,
                  summary: (state.output as string) ?? '',
                  isSubagent,
                  subagentTaskId: isSubagent ? callId : activeSubagentTaskId,
                };
                if (isSubagent) {
                  // NOT routed through `mapSubagentStatus` (M06), deliberately. There is
                  // no wire value to map here: this branch is already discriminated by
                  // `status === 'completed'` on the SSE part, so the literal below is the
                  // branch's own meaning rather than an SDK spelling passed through. The
                  // mapper exists to stop an UNRECOGNIZED reason resolving to
                  // `'completed'`; where the vocabulary never reaches the status at all,
                  // it has nothing to guard. Same for the `'failed'` branch below.
                  yield {
                    type: 'subagent_completed',
                    taskId: callId,
                    status: 'completed',
                    summary: (state.output as string) ?? '',
                  };
                  if (activeSubagentTaskId === callId) activeSubagentTaskId = undefined;
                }
                currentBlocks.push({
                  type: 'toolUse',
                  toolUseId: callId,
                  toolName: isSubagent ? 'Agent' : toolName,
                  input: (state.input as Record<string, unknown>) ?? {},
                });
                currentBlocks.push({
                  type: 'toolResult',
                  toolUseId: callId,
                  content: (state.output as string) ?? '',
                });
              } else if (status === 'error') {
                yield {
                  type: 'tool_result',
                  toolUseId: callId,
                  summary: (state.error as string) ?? 'Tool error',
                  isSubagent,
                  isError: true,
                  subagentTaskId: isSubagent ? callId : activeSubagentTaskId,
                };
                if (isSubagent) {
                  yield {
                    type: 'subagent_completed',
                    taskId: callId,
                    status: 'failed',
                    summary: (state.error as string) ?? '',
                  };
                  if (activeSubagentTaskId === callId) activeSubagentTaskId = undefined;
                }
                currentBlocks.push({
                  type: 'toolResult',
                  toolUseId: callId,
                  content: (state.error as string) ?? 'Error',
                  isError: true,
                });
              }
            } else if (partType === 'step-finish') {
              const tokens = part.tokens as Record<string, number> | undefined;
              if (tokens) {
                totalUsage = {
                  inputTokens: totalUsage.inputTokens + (tokens.input ?? 0),
                  outputTokens: totalUsage.outputTokens + (tokens.output ?? 0),
                };
              }
            }
            break;
          }

          case 'todo.updated': {
            const props = evt.properties as {
              sessionID?: string;
              todos?: Array<{
                id?: string;
                content?: string;
                status?: string;
                priority?: string;
              }>;
            };
            if (props.sessionID && props.sessionID !== sessionId) break;
            const rawTodos = Array.isArray(props.todos) ? props.todos : [];
            const items: TodoItem[] = rawTodos.map((t, idx) => ({
              id: typeof t.id === 'string' ? t.id : String(idx),
              content: typeof t.content === 'string' ? t.content : '',
              status: (typeof t.status === 'string' ? t.status : 'pending') as TodoItem['status'],
              ...(t.priority === 'low' || t.priority === 'medium' || t.priority === 'high'
                ? { priority: t.priority }
                : {}),
            }));
            lastTodoSnapshot = items;
            yield {
              type: 'todo_list_updated',
              items,
              source: 'session-state',
              isSubagent: false,
            };
            // Synthesize an assistant message so rawMessages has a consistent
            // cross-adapter history of todo changes. `native: undefined`
            // signals that this message is a projection from the session-state
            // channel, not a passthrough of any SDK message.
            rawMessages.push({
              role: 'assistant',
              content: [{ type: 'todoList', items }],
              timestamp: new Date().toISOString(),
              native: undefined,
            });
            break;
          }

          case 'session.idle': {
            const props = evt.properties as { sessionID: string };
            if (props.sessionID !== sessionId) break;

            if (currentBlocks.length > 0) {
              const msg: NormalizedMessage = {
                role: 'assistant',
                content: [...currentBlocks],
                timestamp: new Date().toISOString(),
              };
              rawMessages.push(msg);
              yield { type: 'assistant_message', message: msg };
              currentBlocks.length = 0;
            }

            const output = rawMessages
              .filter((m) => m.role === 'assistant')
              .flatMap((m) => m.content.filter((c) => c.type === 'text').map((c) => (c as { text: string }).text))
              .join('\n');

            // The run ends on this `result`. A `task` tool still inside its
            // running → completed window can no longer be closed by anything
            // downstream, so it is closed here — same obligation as the abort paths.
            yield* flushOpenSubagent();
            yield {
              type: 'result',
              output,
              rawMessages,
              usage: totalUsage,
              contextSize: totalUsage.inputTokens + totalUsage.outputTokens,
              sessionId,
              ...(lastTodoSnapshot ? { todoListSnapshot: lastTodoSnapshot } : {}),
            };
            return;
          }

          case 'session.error': {
            const props = evt.properties as { sessionID?: string; error?: Record<string, unknown> };
            if (props.sessionID && props.sessionID !== sessionId) break;
            // OpenCode wraps upstream errors as { name, data: { message } }; fall back to a
            // top-level message for older shapes, then to a generic label.
            const errObj = props.error as Record<string, unknown> | undefined;
            const errData = errObj?.data as Record<string, unknown> | undefined;
            const errMsg =
              (errData?.message as string | undefined) ??
              (errObj?.message as string | undefined) ??
              'Session error';
            // Terminal for this run — flush BEFORE the error, never after it.
            yield* flushOpenSubagent();
            yield { type: 'error', error: new Error(errMsg), phase: 'runtime' };
            return;
          }

          default:
            break;
        }
      }

      // The SSE stream ended without a `session.idle`/`session.error` of its own —
      // backstop, for the same reason the branches above flush.
      yield* flushOpenSubagent();
    } catch (err) {
      v2SubscriptionCancel?.();
      if (signal.aborted) {
        yield* flushOpenSubagent();
        yield { type: 'error', error: terminalError(), phase: 'runtime' };
        return;
      }
      yield* flushOpenSubagent();
      yield { type: 'error', error: err instanceof Error ? err : new Error(String(err)), phase: 'runtime' };
    } finally {
      v2SubscriptionCancel?.();
      clearTimeout(timeoutId);
      this.closeServer();
      await mirrored?.cleanupMirror().catch((err) =>
        console.warn('[agent-adapters] opencode mirrored skill cleanup failed', err),
      );
      await materialized?.cleanup().catch((err) =>
        console.warn('[agent-adapters] opencode skill cleanup failed', err),
      );
      await imageWorkspace.cleanup().catch((err) =>
        console.warn('[agent-adapters] opencode image cleanup failed', err),
      );
    }
  }
}
